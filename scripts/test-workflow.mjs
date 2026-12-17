import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

const directory = await mkdtemp(join(tmpdir(), 'dingtalk-oa-workflow-'));
after(() => rm(directory, { recursive: true, force: true }));
const outfile = join(directory, 'workflow.mjs');
await build({ entryPoints: ['src/test-workflow.ts'], outfile, bundle: true, format: 'esm', platform: 'node' });
const { makeTestWorkflow } = await import(pathToFileURL(outfile).href);
const reviewBundle = join(directory, 'review.mjs');
await build({ entryPoints: ['src/review.ts'], outfile: reviewBundle, bundle: true, format: 'esm', platform: 'node' });
const { reviewRow, reviewReport } = await import(pathToFileURL(reviewBundle).href);
const liveDataBundle = join(directory, 'live-data.mjs');
await build({ entryPoints: ['src/live-data.ts'], outfile: liveDataBundle, bundle: true, format: 'esm', platform: 'node' });
const { countApprovalPages, approvalPageAfterLimit, approvalDetail, approvalIdFromLink, pendingRows } = await import(pathToFileURL(liveDataBundle).href);
const batchBundle = join(directory, 'batch.mjs');
await build({ entryPoints: ['src/batch.ts'], outfile: batchBundle, bundle: true, format: 'esm', platform: 'node' });
const { makeApprovalBatch } = await import(pathToFileURL(batchBundle).href);
const liveBatchBundle = join(directory, 'live-batch.mjs');
await build({ entryPoints: ['src/live-batch.ts'], outfile: liveBatchBundle, bundle: true, format: 'esm', platform: 'node' });
const { makeLiveBatchBackend, makeSingleReview } = await import(pathToFileURL(liveBatchBundle).href);

const submitted = 'dingtalk-oa://submitted';
const ref = (id) => 'dingtalk-oa://instances/' + id;
const scope = {
  processCode: 'PROC-local', organizationId: 'test-org', accountId: 'reviewer',
  people: [{ id: 'backup', name: '测试接收人' }], instances: ['allowed-test-instance'],
};

test('approval overview verifies current tasks and preserves missing node times', async () => {
  const bundle = join(directory, 'approval-overview.mjs');
  await build({ entryPoints: ['src/approval-overview.ts'], outfile: bundle, bundle: true, format: 'esm', platform: 'node' });
  const { makeApprovalOverview } = await import(pathToFileURL(bundle).href);
  const { flowElapsed, relatedFlowQueue } = await import('../src/overview-contract.ts');
  const { reauthorizationRequired } = await import('../src/dingtalk-read-status.ts');
  const started = Date.now() - 3 * 86_400_000;
  const nodeStarted = Date.now() - 25 * 3_600_000;
  const completed = Date.now() - 86_400_000;
  const row = (id, fields = {}) => ({
    processInstanceId: id, title: id, processCreateTime: String(started), status: 'RUNNING', ...fields,
  });
  const live = {
    pending: { status: 'RUNNING', tasks: [{ taskId: 42, taskStatus: 'RUNNING', userId: 'me' }] },
    running: { status: 'RUNNING', tasks: [
      { taskId: 5, taskStatus: 'COMPLETED', userId: 'former', activityId: 'initial', createTime: started },
      { taskId: 6, taskStatus: 'RUNNING', userId: 'finance', activityId: 'finance-node', createTime: nodeStarted },
      { taskId: 7, taskStatus: 'RUNNING', userId: 'second', activityId: 'legal-node' },
    ] },
    handled: { status: 'RUNNING', originatorUserid: 'finance', tasks: [
      { taskId: 9, taskStatus: 'COMPLETED', userId: 'me', createTime: completed - 900_000, finishTime: completed },
      { taskId: 10, taskStatus: 'RUNNING', userId: 'finance', activityId: 'finance-node', createTime: nodeStarted },
    ] },
  };
  const sources = [];
  const client = {
    async account() { return { authenticated: true, corp_id: 'org', user_id: 'me' }; },
    async list(source, _, page, __, options) {
      assert.equal(options.profile, 'org:me');
      assert.equal(page, 1);
      sources.push(source);
      if (source === 'list-cc') return { success: true, result: { values: [] } };
      assert.ok(['list-pending', 'list-submitted', 'list-executed'].includes(source));
      if (source === 'list-executed') {
        const running = [row('running'), row('handled')];
        const values = options.status === 'RUNNING' ? running
          : [...running, row('handled-done', { status: 'COMPLETED', processEndTime: String(completed) })];
        return { result: { values, hasMore: false } };
      }
      const values = source === 'list-pending' ? [row('pending', { taskId: '42', activityId: 'manager-node' })]
        : options.status === 'RUNNING' ? [row('running')]
        : [row('running'), row('closed', { status: 'COMPLETED', processEndTime: String(completed) })];
      return { result: { values, hasMore: false } };
    },
    async detail(id, profile) {
      assert.equal(profile, 'org:me');
      return { result: { processCode: 'PROC-test', processInstanceId: id, createTime: started, ...live[id] } };
    },
    async approvalTemplate() {
      return { data: { templates: [{ processCode: 'PROC-test', processConfig: JSON.stringify({
        childNode: { nodeId: 'manager-node', name: '直属主管', childNode: {
          nodeId: 'finance-node', name: '财务复核', childNode: { nodeId: 'legal-node', name: '法务复核' },
        } },
      }) }] } };
    },
    async contacts(_, [id]) {
      return { result: [{ orgEmployeeModel: { orgId: 'org', orgUserId: id, orgUserName: '示例-' + id } }] };
    },
  };
  const overview = makeApprovalOverview(client);
  const direct = await overview.progress(ref('pending'));
  assert.deepEqual(direct.steps, [{ node: '直属主管', approver: '示例-me', beganAt: undefined }]);
  const result = await overview.overview();
  assert.equal(result.pending.unmeasured, 1);
  assert.equal(result.pending.long, 0);
  assert.equal(result.pending.rows[0].progress.submittedAt, started);
  assert.deepEqual(flowElapsed(result.pending.rows[0], result.readAt), { type: 'submitted', ms: result.readAt - started });
  assert.equal(result.started.long, 1);
  assert.deepEqual(result.started.rows[0].progress.steps, [
    { node: '财务复核', approver: '示例-finance', beganAt: nodeStarted },
    { node: '法务复核', approver: '示例-second', beganAt: undefined },
  ]);
  assert.deepEqual(flowElapsed(result.started.rows[0], result.readAt), { type: 'node', ms: result.readAt - nodeStarted });
  assert.deepEqual(new Set(sources), new Set(['list-submitted', 'list-pending', 'list-executed', 'list-cc']));
  assert.deepEqual(result.started.rows.map(({ ref }) => ref), [ref('running'), ref('closed')]);
  assert.equal(result.started.total, 1);
  assert.equal((await overview.list('active', 1)).rows[0].ref, ref('running'));
  const related = relatedFlowQueue(result);
  assert.equal(related.total, 3);
  assert.equal(related.long, 2);
  assert.deepEqual(related.rows[0].roles, ['pending']);
  assert.deepEqual(related.rows.find((item) => item.ref === ref('running')).roles, ['started', 'handled']);
  assert.deepEqual(related.rows.find((item) => item.ref === ref('handled')).progress.steps,
    [{ node: '财务复核', approver: '示例-finance', beganAt: nodeStarted, assigneeIsApplicant: true }]);
  assert.deepEqual(related.rows.find((item) => item.ref === ref('handled-done')).roles, ['handled']);

  const list = client.list;
  client.list = (...args) => (args[4].status === 'RUNNING' || args[0] === 'list-pending')
    ? { success: true, result: { values: [] } } : list(...args);
  assert.deepEqual(await overview.list('active', 1), { rows: [], hasMore: false, limited: false });
  const noPending = await overview.overview(true);
  assert.equal(noPending.pending.total, 0);
  assert.equal(noPending.started.unmeasured, 1);
  assert.equal(noPending.started.long, 0);

  client.list = async (source) => {
    if (source === 'list-pending') throw new Error(reauthorizationRequired);
    return { result: { values: [], hasMore: false } };
  };
  await assert.rejects(overview.overview(true), { message: reauthorizationRequired });
  client.list = async () => ({ result: { values: [], hasMore: false } });
  assert.equal((await overview.overview()).pending.total, 0);
});

test('direct details, links and progress follow the current employee lists after switching accounts', async (t) => {
  const bundle = join(directory, 'employee-approval-read.mjs');
  await build({ stdin: { contents: `export { workstudio } from './src/live-approval-engine.ts';
    export { DingTalkReader } from './src/dws.ts';`, resolveDir: process.cwd() },
  outfile: bundle, bundle: true, format: 'esm', platform: 'node' });
  const { workstudio, DingTalkReader } = await import(pathToFileURL(bundle).href);
  const id = 'example-approval';
  const url = 'https://aflow.dingtalk.com/dingtalk/mobile/homepage.htm?procInstId=' + id;
  const row = { processInstanceId: id, title: '采购申请', originatorId: 'applicant', status: 'RUNNING' };
  let user = 'reviewer';
  let accessSource = 'list-executed';
  let unreadable = false;
  DingTalkReader.prototype.json = async (args) => {
    const flag = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
    if (args[0] === 'auth') return { authenticated: true, corp_id: 'corp', user_id: user };
    if (args[0] === 'profile' && args[1] === 'list') {
      return { profiles: [{ profile: 'corp:reviewer' }, { profile: 'corp:employee' }] };
    }
    if (args[0] === 'profile' && args[1] === 'switch') {
      user = args[2].split(':')[1];
      return {};
    }
    if (args[0] === 'contact') return { result: [] };
    if (args[2] === 'detail') {
      assert.equal(flag('--profile'), 'corp:' + user);
      assert.equal(flag('--instance-id'), id);
      return { result: { ...row, originatorUserid: 'applicant', createTime: Date.parse('2025-08-11T13:21:00+08:00'),
        formValueVOS: [{ name: '事由', value: '示例' }], tasks: [{ taskId: 42, taskStatus: 'RUNNING', userId: 'applicant' }] } };
    }
    assert.ok(['list-pending', 'list-executed', 'list-submitted', 'list-cc'].includes(args[2]));
    if (!flag('--create-time-from')) return { result: { values: [], hasMore: false } };
    assert.equal(flag('--create-time-from'), '2025-08-11');
    assert.equal(flag('--create-time-to'), '2025-08-11');
    assert.equal(flag('--originator-user-id'), 'applicant');
    assert.equal(flag('--profile'), 'corp:' + user);
    if (unreadable && args[2] === 'list-executed') throw new Error('temporary failure');
    if (args[2] !== accessSource) {
      return { success: true, result: { values: [{ ...row, processInstanceId: 'different-instance', title: row.title }], hasMore: false } };
    }
    if (flag('--page') === '1') {
      return { result: { values: [{ ...row, processInstanceId: 'another-instance' }], hasMore: true } };
    }
    return { result: { values: [row], hasMore: false } };
  };
  const runtime = { dataDir: join(directory, 'employee-approval'), events: { emit() {} } };
  const command = (name, args) => workstudio.commands['dingtalk-oa.' + name].run(args, runtime);
  await workstudio.lifecycle.activate(runtime);
  t.after(() => workstudio.lifecycle.deactivate(runtime));
  const input = { ref: ref(id) };
  assert.equal((await command('snapshot', input))[0].title, row.title);
  assert.equal((await command('resolveApprovalLink', { url })).ref, ref(id));
  assert.equal((await command('approvalProgress', input)).steps[0].assigneeIsApplicant, true);
  accessSource = undefined;
  await command('switchProfile', { profile: 'corp:employee' });
  await assert.rejects(command('snapshot', input), /无法核验/);
  await assert.rejects(command('resolveApprovalLink', { url }), /无法核验/);
  await assert.rejects(command('approvalProgress', input), /无权查看/);
  await assert.rejects(workstudio.resources.approvals.read(ref(id)), /无法核验/);
  unreadable = true;
  await assert.rejects(command('snapshot', input), /无法核验/);
  unreadable = false;
  accessSource = 'list-cc';
  assert.equal((await command('snapshot', input))[0].title, row.title);
  assert.equal((await command('approvalProgress', input)).steps.length, 1);
});

test('the node service validates the scanned account and checks employee lists before using the app token',
  { skip: process.platform === 'win32' }, async (t) => {
  const bundle = join(directory, 'approval-node-server.mjs');
  await build({ entryPoints: ['src/approval-node-server.ts'], outfile: bundle, bundle: true, format: 'esm', platform: 'node' });
  const { approvalNodeServer } = await import(pathToFileURL(bundle).href);
  const state = await mkdtemp(join(directory, 'node-sessions-'));
  const binary = join(state, 'test-dws');
  await writeFile(binary, '#!' + process.execPath + '\n' + `
    const fs = require('node:fs');
    const identity = process.env.DWS_CONFIG_DIR + '/test-account';
    const args = process.argv.slice(2);
    if (args[0] === 'auth' && args[1] === 'login') fs.writeFileSync(identity, process.env.TEST_NODE_SCAN_USER);
    const user_id = fs.readFileSync(identity, 'utf8');
    const account = { success: true, authenticated: true, token_valid: true, corp_id: 'corp', user_id };
    const row = { processInstanceId: 'same-order', originatorUserid: 'applicant', createTime: '1754889696000' };
    const response = args[0] === 'auth' ? account : args[2] === 'detail' ? { result: row }
      : { success: true, result: { hasMore: false, values: user_id === 'reviewer' && args[2] === 'list-executed' ? [row] : [] } };
    console.log(JSON.stringify(response));
  `, { mode: 0o700 });
  const server = approvalNodeServer({ directory: state, binary, corpId: 'corp', app: { appKey: 'app', appSecret: 'stub' } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;
  const originalFetch = globalThis.fetch;
  const upstream = [];
  t.after(() => { globalThis.fetch = originalFetch; delete process.env.TEST_NODE_SCAN_USER; });
  globalThis.fetch = async (address, options) => {
    const parsed = new URL(address);
    assert.equal(parsed.hostname, 'api.dingtalk.com');
    upstream.push(parsed.pathname);
    if (parsed.pathname.endsWith('/accessToken')) return Response.json({ accessToken: 'test-token', expireIn: 7200 });
    assert.equal(parsed.searchParams.get('processInstanceId'), 'same-order');
    assert.equal(options.headers['x-acs-dingtalk-access-token'], 'test-token');
    return Response.json({ result: { status: 'RUNNING', formComponentValues: ['never returned'], tasks: [
      { taskId: 42, status: 'RUNNING', userId: 'applicant', activityId: 'starter', createTime: '2025-10-15T10:14Z' },
      { taskId: 41, status: 'COMPLETED', userId: 'reviewer', createTime: '2025-08-11T05:21Z' },
      { taskId: 40, status: 'RUNNING', userId: 'applicant', processInstanceId: 'another-order' },
    ] } });
  };
  const request = (path, token) => originalFetch(url + path, token ? { headers: { Authorization: 'Bearer ' + token } } : {});
  async function bind(expected, scanned) {
    process.env.TEST_NODE_SCAN_USER = scanned;
    const response = await originalFetch(url + '/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile: 'corp:' + expected }) });
    assert.equal(response.status, 202);
    const { token } = await response.json();
    for (let i = 0; i < 50; i++) {
      const state = await (await request('/session', token)).json();
      if (state.type && state.type !== 'waiting') return { ...state, token };
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    throw new Error('login did not finish');
  }
  assert.equal((await request('/tasks/same-order')).status, 401);
  const wrong = await bind('reviewer', 'employee');
  assert.equal(wrong.type, 'failed');
  assert.equal(wrong.reason, 'account-mismatch');
  assert.equal((await request('/tasks/same-order', wrong.token)).status, 401);
  const employee = await bind('employee', 'employee');
  assert.equal(employee.type, 'ready');
  assert.equal((await request('/tasks/same-order', employee.token)).status, 403);
  assert.deepEqual(upstream, []);
  const reviewer = await bind('reviewer', 'reviewer');
  assert.equal(reviewer.type, 'ready');
  const result = await request('/tasks/same-order', reviewer.token);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { tasks: [{ taskId: '42', userId: 'applicant', activityId: 'starter',
    beganAt: Date.parse('2025-10-15T10:14Z') }] });
  assert.deepEqual(upstream, ['/v1.0/oauth2/accessToken', '/v1.0/workflow/processInstances']);
});

test('approval reads retry temporary failures and account recovery verifies the authorized identity', async (t) => {
  const bundle = join(directory, 'dws-read-errors.mjs');
  await build({
    entryPoints: ['src/dws.ts'], outfile: bundle, bundle: true, format: 'esm', platform: 'node',
    plugins: [{
      name: 'stub-approval-cli',
      setup(esbuild) {
        esbuild.onResolve({ filter: /^(node:child_process|\.\/dws-runtime\.js)$/ }, ({ path }) => ({ path, namespace: 'cli-stub' }));
        esbuild.onLoad({ filter: /.*/, namespace: 'cli-stub' }, ({ path }) => ({ contents: path === 'node:child_process' ? `
          import { EventEmitter } from 'node:events';
          import { readFileSync, writeFileSync } from 'node:fs';
          import { PassThrough } from 'node:stream';
          export function spawn(_file, args, { cwd }) {
            const { receipt } = JSON.parse(readFileSync(cwd + '/login-fixture.json', 'utf8'));
            const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
            writeFileSync(cwd + '/login-args.json', JSON.stringify(args));
            setImmediate(() => {
              child.stdout.end(JSON.stringify(receipt));
              child.stderr.end();
              child.emit('close', 0);
            });
            return child;
          }
          export function execFile(_file, _args, { cwd }, callback) {
            const file = cwd + '/cli-fixture.json';
            const [response, ...remaining] = JSON.parse(readFileSync(file, 'utf8'));
            writeFileSync(file, JSON.stringify(remaining));
            if (response.stderr) {
              callback(Object.assign(new Error('CLI read failed'), { stdout: '', stderr: JSON.stringify(response.stderr) }));
            } else {
              callback(null, { stdout: JSON.stringify(response.stdout) });
            }
          }
        ` : 'export async function prepareDwsRuntime() { return "cli-fixture"; }' }));
      },
    }],
  });
  const { DingTalkReader } = await import(pathToFileURL(bundle).href);
  const { reauthorizationRequired } = await import('../src/dingtalk-read-status.ts');
  const reader = new DingTalkReader(directory);
  const path = join(directory, 'cli-fixture.json');
  const success = { stdout: { success: true, result: { values: [], hasMore: false } } };
  const timeout = { stderr: { error: { message: 'network timed out' } } };
  await writeFile(path, JSON.stringify([timeout, success]));
  assert.deepEqual(await reader.list('list-submitted', '', 1), success.stdout);
  assert.equal(await readFile(path, 'utf8'), '[]');

  const stale = { stderr: { error: { message: '旧版登录态已无法由当前认证服务刷新；invalidParameter.authCode.notFound' } } };
  await writeFile(path, JSON.stringify([stale, success]));
  await assert.rejects(reader.list('list-submitted', '', 1), { message: reauthorizationRequired });
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), [success]);

  const expected = { profile: 'company:original', userName: '原账号', corpName: '组织' };
  const received = { success: true, token_valid: true, corp_id: 'company', corp_name: '组织', user_id: 'other', user_name: '另一账号' };
  const fixture = join(directory, 'login-fixture.json');
  async function finishLogin(receipt, saved) {
    await writeFile(fixture, JSON.stringify({ receipt }));
    await writeFile(path, JSON.stringify(saved ? [{ stdout: saved }] : []));
    const { promise, resolve } = Promise.withResolvers();
    assert.equal((await reader.authorize(resolve, expected)).type, 'waiting');
    await promise;
    return reader.connection();
  }
  await t.test('another account stays a choice until the user explicitly selects it', async () => {
    const mismatch = await finishLogin(received);
    const other = { profile: 'company:other', userName: '另一账号', corpName: '组织' };
    assert.deepEqual(mismatch, { type: 'mismatch', profile: expected, authorizedProfile: other });
    assert.deepEqual(JSON.parse(await readFile(join(directory, 'login-args.json'), 'utf8')).slice(-2), ['--profile', expected.profile]);
    assert.equal(reader.requiresAccountChoice, true);
    assert.deepEqual(await reader.connection(), mismatch);
    await writeFile(path, JSON.stringify([
      { stdout: { profiles: [other] } },
      { stdout: { success: true } },
      { stdout: { ...received, authenticated: true } },
    ]));
    assert.deepEqual(await reader.switchProfile(other.profile), { type: 'ready', profile: other });
    assert.equal(reader.requiresAccountChoice, false);
  });
  await t.test('the matching account only becomes ready with fresh saved credentials', async () => {
    const receipt = { ...received, user_id: 'original', user_name: '原账号' };
    const status = { ...receipt, authenticated: true };
    const stale = await finishLogin(receipt, { ...status, token_valid: false });
    assert.equal(stale.type, 'failed');
    assert.equal(stale.profile.profile, expected.profile);
    assert.deepEqual(await reader.connection(), stale);
    await writeFile(fixture, JSON.stringify({ receipt }));
    await writeFile(path, JSON.stringify([{ stdout: status }, { stdout: status }]));
    const { promise, resolve } = Promise.withResolvers();
    await reader.authorize(resolve, expected);
    await promise;
    assert.deepEqual(await reader.connection(), { type: 'ready', profile: expected });
  });
});

test('attachment evidence keeps the file locator, exact source text and page or sheet location', async () => {
  const bundle = join(directory, 'attachment-position.mjs');
  await build({ entryPoints: ['src/attachment-position.ts'], outfile: bundle, bundle: true, format: 'esm', platform: 'node' });
  const { attachmentPosition, attachmentViewRef, parseAttachmentPosition, splitAttachmentView, findQuotedPassage } =
    await import(pathToFileURL(bundle).href);
  const attachment = 'dingtalk-oa:attachment:file%3Fid';
  const pdf = { attachment, page: 2, sheet: undefined, row: undefined, evidence: 'test-evidence' };
  const workbook = { attachment, page: undefined, sheet: '交接 & 报价', row: 42, evidence: undefined };
  assert.deepEqual(parseAttachmentPosition(attachmentPosition(pdf)), pdf);
  assert.deepEqual(parseAttachmentPosition(attachmentPosition(workbook)), workbook);
  const locator = attachmentPosition(workbook);
  const source = ref('evidence-order');
  assert.deepEqual(splitAttachmentView(attachmentViewRef(source, locator)), { ref: source, locator });
  assert.equal(parseAttachmentPosition(attachment).attachment, attachment);
  assert.equal(parseAttachmentPosition(attachment + '?page=-2&row=1.5').page, undefined);
  assert.equal(parseAttachmentPosition(attachment + '?page=-2&row=1.5').row, undefined);
  assert.equal(findQuotedPassage('邀请函：会 议\n定于 周五。', '会议定于周五').quote, '会 议\n定于 周五');
  assert.throws(() => findQuotedPassage('会议定于周五', '会议定于周四'), /原文不符/);
});

test('groups by template metadata or DingTalk titles and extracts plain summary fields', () => {
  const rows = pendingRows({ result: { hasMore: false, values: [
    { processInstanceId: 'a', title: '第一张', processName: '自定义流程', formMassage: '项目名称：<b>项目 A &amp; B</b><br/>发起部门:研发<br />开始时间：08:30' },
    { processInstanceId: 'b', title: '王同事提交的调休申请', originatorName: '王同事' },
    { processInstanceId: 'c', title: '王同事提交的机器人甲的配置变更审批', originatorName: '王同事' },
    { processInstanceId: 'd', title: '机器人乙的配置变更审批', originatorName: '王同事' },
  ] } });
  assert.deepEqual(rows.map(({ template }) => template), ['自定义流程', '调休申请', '配置变更审批', '配置变更审批']);
  assert.deepEqual(rows[0].summaryFields, [
    { label: '项目名称', value: '项目 A & B' }, { label: '发起部门', value: '研发' }, { label: '开始时间', value: '08:30' },
  ]);
});

test('grouped lists show three, expand across source pages, and remove only processed pending items', async (t) => {
  const domain = 'dingtalk-oa';
  const pending = domain + '://pending';
  const engine = join(directory, 'refresh-engine.mjs');
  const [, page] = await Promise.all([
    build({ stdin: { contents: `export { workstudio } from './src/live-approval-engine.ts';
      export { DingTalkReader } from './src/dws.ts';`, resolveDir: process.cwd() },
    outfile: engine, bundle: true, format: 'esm', platform: 'node' }),
    build({ entryPoints: ['src/live-approval-page.ts'], write: false, bundle: true,
      format: 'iife', platform: 'browser', external: ['./attachment-preview.js'] }),
  ]);
  const { workstudio, DingTalkReader } = await import(pathToFileURL(engine).href);
  const approvals = ['single-approve', 'single-reject', 'batch-first', 'batch-second', 'keep-pending'].map((id, index) => ({
    processInstanceId: id, title: id, taskId: index + 1, taskResult: 'NONE',
    processCode: id === 'batch-first' ? 'PROC-batch' : id === 'batch-second' ? 'PROC-overtime' : 'PROC-other',
  }));
  DingTalkReader.prototype.json = async (args) => {
    const flag = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
    if (args[0] === 'auth') return { authenticated: true, corp_id: 'corp', user_id: 'reviewer' };
    if (args[1] === '+list-forms') return { data: { complete: true, forms: [
      { name: '补卡申请', processCode: 'PROC-batch' }, { name: '加班', processCode: 'PROC-overtime' },
      { name: '外出', processCode: 'PROC-outing' },
    ] } };
    const action = args[2];
    if (action === 'list-pending' || action === 'list-submitted') {
      const values = approvals.filter((item) => (action === 'list-submitted' || item.taskResult === 'NONE')
        && (!flag('--process-code') || item.processCode === flag('--process-code')));
      if (action === 'list-submitted') {
        const end = Number(flag('--page')) * 2;
        return { result: { values: values.slice(end - 2, end), hasMore: end < values.length } };
      }
      if (flag('--process-code') === 'PROC-outing') return { success: true, errorCode: 0, result: { values: [] } };
      return { result: { values, hasMore: false } };
    }
    const item = approvals.find(({ processInstanceId }) => processInstanceId === flag('--instance-id'));
    assert(item, 'unrecognized fixture or command: ' + action);
    if (action === 'detail') return { result: { ...item, status: 'RUNNING', tasks: [{ ...item,
      userId: 'reviewer', taskStatus: item.taskResult === 'NONE' ? 'RUNNING' : 'COMPLETED' }] } };
    if (action === 'tasks') return { result: { taskIdList: [{ taskId: item.taskId }] } };
    assert(['approve', 'reject'].includes(action), 'unexpected write: ' + action);
    item.taskResult = action === 'approve' ? 'AGREE' : 'REFUSE';
    return { success: true };
  };

  const listeners = new Set();
  const runtime = { dataDir: join(directory, 'refresh-data'), events: { emit(event, data) {
    for (const listener of listeners) listener({ type: 'event', domain, resource: 'events', event, data });
  } } };
  await workstudio.lifecycle.activate(runtime);
  t.after(() => workstudio.lifecycle.deactivate(runtime));
  const command = (action, input) => workstudio.commands[domain + '.' + action].run(input, runtime);
  class Element extends EventTarget {
    children = [];
    value = '';
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    setAttribute() {}
  }
  const batchConfirmations = [];
  function openList(listRef) {
    const target = new Element();
    const status = new Element();
    const window = new EventTarget();
    window.clearTimeout = clearTimeout;
    window.workStudio = {
      async command(_, __, action, input) {
        const result = command(action, input);
        if (action === 'confirmBatchApproval') batchConfirmations.push(result);
        return { ok: true, data: await result };
      },
      async subscribe() {}, unsubscribe() {},
      onUpdate(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    };
    runInNewContext(page.outputFiles[0].text, { window, location: { search: '?ref=' + encodeURIComponent(listRef) },
      URLSearchParams, document: { querySelector: (selector) => selector === '#approval' ? target : selector === '#page-status' ? status : null,
        createElement: (tag) => Object.assign(new Element(), { tag }) } });
    t.after(() => window.dispatchEvent(new Event('pagehide')));
    const groups = () => target.children.find((child) => child.className?.split(' ').includes('folder-list'))?.children;
    return {
      rows: () => groups()?.flatMap((group) => group.children.find((child) => child.className === 'inbox-group-rows')
        ?.children.map((row) => row.children[0]?.children[0]?.textContent) ?? []),
      more: () => groups()?.[0]?.children.find((child) => child.className === 'inbox-more'),
      batchGroups: () => target.children.filter((child) => child.tag === 'section')
        .map((section) => section.children[0].textContent),
      batchConfirm: () => target.children.find((child) => child.className === 'actions')?.children[0],
    };
  }
  const pendingRows = openList(pending);
  const submittedRows = openList(submitted);
  const titles = approvals.map(({ title }) => title);
  const badges = workstudio.resourceGroups[0].source.provider;
  assert.deepEqual((await badges()).map(({ title }) => title), ['流程总览', '我发起的', '与我相关']);
  const pendingBadge = async () => (await badges()).find((item) => item.key === domain + '://related')?.badge;
  async function expectLists(expected, expanded = false) {
    const visiblePending = expanded ? expected : expected.slice(0, 3);
    const visibleSubmitted = expanded ? titles : titles.slice(0, 3);
    for (let attempt = 0; attempt < 30; attempt++) {
      if (JSON.stringify(pendingRows.rows()) === JSON.stringify(visiblePending)
        && JSON.stringify(submittedRows.rows()) === JSON.stringify(visibleSubmitted)
        && await pendingBadge() === String(expected.length)) break;
      await setImmediate();
    }
    assert.deepEqual(pendingRows.rows(), visiblePending);
    assert.deepEqual(submittedRows.rows(), visibleSubmitted);
    assert.equal(await pendingBadge(), String(expected.length));
  }
  await expectLists(titles);
  assert.equal(submittedRows.more().textContent, '查看剩余 2 张');
  pendingRows.more().dispatchEvent(new Event('click'));
  submittedRows.more().dispatchEvent(new Event('click'));
  await expectLists(titles, true);
  for (const action of ['approve', 'reject']) {
    const input = { ref: ref('single-' + action), action, remark: '联调测试' };
    const { confirmationSecret } = await command('prepareSingleReview', input);
    assert.equal((await command('confirmSingleReview', { ref: input.ref, confirmationSecret })).confirmed, true);
    await expectLists(titles.slice(action === 'approve' ? 1 : 2), true);
  }
  await assert.rejects(command('prepareBatchApproval', { ref: pending, templates: '{"template":"补卡申请"}' }), /JSON 字符串数组/);
  const batch = await command('prepareBatchApproval', { ref: pending, templates: JSON.stringify(['补卡申请', '外出', '加班']) });
  await expectLists(titles.slice(2), true);
  const review = openList(batch.ref);
  for (let attempt = 0; attempt < 30 && !review.batchConfirm(); attempt++) await setImmediate();
  assert.deepEqual(review.batchGroups(), ['补卡申请 · 1 张', '外出 · 0 张', '加班 · 1 张']);
  assert.equal(review.batchConfirm()?.textContent, '确认通过 2 张');
  review.batchConfirm().dispatchEvent(new Event('click'));
  assert.equal(batchConfirmations.length, 1);
  await batchConfirmations[0];
  await expectLists(['keep-pending'], true);
  const result = await command('batchApprovalStatus', { ref: batch.ref });
  assert.deepEqual(result.items.map(({ status }) => status), ['approved', 'approved']);
  const history = await command('groupedList', { ref: submitted });
  assert.deepEqual(history.items.map(({ title }) => title), titles);
});

test('sidebar totals count complete, unfiltered pages and reject overlapping pages', async () => {
  const responses = [Array.from({ length: 20 }, (_, index) => 'oa-' + index), ['oa-20', 'oa-21']];
  const get = (ids, hasMore) => ({ result: { values: ids.map((processInstanceId) => ({ processInstanceId })), hasMore } });
  assert.equal(await countApprovalPages(async (page) => get(responses[page - 1], page < responses.length)), 22);
  assert.equal(await countApprovalPages(async () => get([], false)), 0);
  await assert.rejects(countApprovalPages(async (page) => get(['oa-0'], page === 1)), /分页期间变化/);
});

test('initiated total continues at the inclusive date boundary beyond the OA page limit', async () => {
  const start = Date.parse('2026-12-04T00:00:00Z');
  const records = Array.from({ length: 201 }, (_, index) => ({ processInstanceId: 'oa-' + index,
    processCreateTime: String(start - index * 60_000) }));
  const fetch = async (page, until) => {
    if (until) {
      assert.equal(page, 1);
      assert.equal(until, '2026-12-04');
      return { result: { values: records.slice(199), hasMore: false } };
    }
    if (page === 11) throw new Error('server page limit');
    return { result: { values: records.slice((page - 1) * 20, page * 20), hasMore: true } };
  };
  assert.equal(await countApprovalPages(fetch), 201);
  const page = await approvalPageAfterLimit(fetch, 11);
  assert.deepEqual(page.entries.map((row) => row.id), ['oa-200']);
  assert.equal(page.hasMore, false);
});

test('batch locks the reviewed selection and retains each result without retrying an uncertain task', async () => {
  const issued = [];
  const targets = ['approved', 'changed', 'unknown', 'excluded'].map((id) => ({ ref: ref(id), identity: id, title: id }));
  const draft = makeApprovalBatch({
    async collect([template]) { return [{ template, targets }]; },
    async approve(target) {
      issued.push(target.identity);
      if (target.identity === 'unknown') throw new Error('connection closed');
      return { status: target.identity === 'changed' ? 'skipped' : 'approved' };
    },
  }, '演示数据', () => {});
  const view = await draft.prepare('请假');
  assert.equal(issued.length, 0);
  await assert.rejects(draft.confirm(view.ref, [ref('other')]), /确认单以外/);
  const selected = targets.slice(0, 3).map((target) => target.ref);
  const finished = await draft.confirm(view.ref, selected);
  assert.deepEqual(finished.items.map((item) => item.status), ['approved', 'skipped', 'uncertain', 'excluded']);
  await assert.rejects(draft.confirm(view.ref, selected), /已执行/);
  assert.deepEqual(issued, ['approved', 'changed', 'unknown']);
  const next = await draft.prepare('请假');
  assert(!draft.view(next.ref).items.some((row) => row.ref === ref('unknown')));
});

test('multiple templates share one confirmation and preserve each selected task and its template', async () => {
  const requests = [];
  const writes = [];
  const templates = ['请假申请', '外出', '出差申请', '加班'];
  const backend = {
    async collect(names) {
      requests.push(names);
      return names.map((template, index) => ({
        template,
        targets: index === 1 ? [] : [{ ref: ref('task-' + index), identity: String(index), title: template + '待办' }],
      }));
    },
    async approve(target) { writes.push(target.identity); return { status: 'approved' }; },
  };
  const batch = makeApprovalBatch(backend, '真实钉钉', () => {});
  await assert.rejects(batch.prepare(['请假', '请假申请']), /模板重复/);
  assert.deepEqual(requests, []);
  const prepared = await batch.prepare(templates);
  assert.deepEqual(requests, [templates]);
  assert.deepEqual(prepared.groups, templates.map((template, index) => ({ template, count: index === 1 ? 0 : 1 })));
  assert.deepEqual(batch.view(prepared.ref).items.map(({ template }) => template), ['请假申请', '出差申请', '加班']);
  await assert.rejects(batch.confirm(prepared.ref, [ref('unlisted')]), /确认单以外/);
  assert.deepEqual(writes, []);
  const result = await batch.confirm(prepared.ref, [ref('task-0'), ref('task-3')]);
  assert.deepEqual(writes, ['0', '3']);
  assert.deepEqual(result.items.map(({ status }) => status), ['approved', 'excluded', 'approved']);
});

test('real batch uses the exact template and owner, then writes only after explicit confirmation', async () => {
  const calls = [];
  let owner = 'user-a';
  let completed = false;
  let code = 'PROC-repair';
  const client = {
    async account() { return { authenticated: true, corp_id: 'company', user_id: owner }; },
    async forms() { return { data: { forms: [{ name: '补卡申请', processCode: 'PROC-repair' }], complete: true } }; },
    async pending(profile, process) {
      assert.equal(profile, 'company:user-a');
      assert.equal(process, 'PROC-repair');
      return { result: { values: [{ processInstanceId: 'repair-1', title: '测试补卡' }], hasMore: false } };
    },
    async instance(profile, instance) {
      assert.equal(profile, 'company:user-a');
      return { result: { processInstanceId: instance, processCode: code, status: completed ? 'COMPLETED' : 'RUNNING',
        tasks: [{ userId: 'user-a', taskId: 100, taskStatus: completed ? 'COMPLETED' : 'RUNNING', taskResult: completed ? 'AGREE' : 'NONE' }] } };
    },
    async tasks() { return { result: { taskIdList: [{ taskId: '100' }] } }; },
    async approve(...args) { calls.push(args); completed = true; return { success: true }; },
  };
  const backend = makeLiveBatchBackend(client, async () => true);
  await assert.rejects(backend.collect(['补卡其他']), /找不到同名/);
  code = 'PROC-unrelated';
  await assert.rejects(backend.collect(['补卡']), /无法核验/);
  code = 'PROC-repair';
  const batch = makeApprovalBatch(backend, '真实钉钉', () => {});
  const before = await batch.prepare('补卡');
  assert.equal(calls.length, 0);
  owner = 'user-b';
  assert.equal((await batch.confirm(before.ref, [ref('repair-1')])).items[0].status, 'skipped');
  assert.equal(calls.length, 0);
  owner = 'user-a';
  const current = await batch.prepare('补卡');
  assert.equal((await batch.confirm(current.ref, [ref('repair-1')])).items[0].status, 'approved');
  assert.deepEqual(calls, [['company:user-a', 'repair-1', '100']]);
});

test('reads the approval title from the pending list when detail uses the instance id as its title', () => {
  const now = Date.parse('2026-12-04T00:00:00Z');
  const rules = { olderThanDays: 10 };
  const entries = ['补卡申请', '加班', '请假申请', '出差申请'].map((label, index) => {
    const id = 'test-' + index;
    return reviewRow({ id, ref: ref(id), title: '测试员工提交的' + label,
      createdAt: now - (index === 0 ? 10 : 1) * 86_400_000 },
    { title: id, status: 'RUNNING', attachments: [], fields: [] }, rules, now);
  });
  const result = reviewReport(entries, true, rules, now);
  assert.deepEqual(result.groups.map(({ category }) => category), ['补卡', '加班', '请假', '出差']);
  assert.equal(result.attention, 1);
  assert.equal(result.groups[0].entries[0].title, '测试员工提交的补卡申请');
});

function setup() {
  const state = {
    user: scope.accountId, route: scope.accountId, process: scope.processCode,
    task: 43, status: 'RUNNING', receiverName: scope.people[0].name,
  };
  const calls = [];
  const client = {
    async account() { return { authenticated: true, corp_id: scope.organizationId, corp_name: '联调组织', user_id: state.user }; },
    async departments() { return { result: [{ orgEmployeeModel: { userId: state.user, corpId: scope.organizationId,
      depts: [{ deptId: 9, deptName: '测试部' }] } }] }; },
    async person(id, profile) {
      assert.equal(profile, scope.organizationId + ':' + scope.accountId);
      return { result: [{ orgEmployeeModel: { orgId: null, orgName: '联调组织', orgUserId: id, orgUserName: state.receiverName } }] };
    },
    async schema() {
      return { result: { processCode: scope.processCode, processName: '测试流程', content: JSON.stringify({ items: [
        { componentName: 'TextField', props: { label: '事由', required: true } },
      ] }) } };
    },
    async forecast() {
      if (state.rules) return { result: { forecastSuccess: true, workflowActivityRuleVOs: state.rules } };
      return { result: { forecastSuccess: true, workflowActivityRuleVOs: [
        { activityId: 'node-1', activityName: '审批', activityType: 'approval', activityActioners: [{ emplId: state.route, name: '测试审批人' }] },
      ] } };
    },
    async reviewDetail(id) {
      return { result: { processInstanceId: id, processCode: state.process, status: 'RUNNING', processInstanceTitle: '联调单', tasks: [
        { taskId: 40, userId: 'colleague', taskStatus: 'COMPLETED', taskResult: 'AGREE' },
        { taskId: state.task, userId: state.user, taskStatus: state.status, taskResult: 'NONE' },
      ] } };
    },
    async tasks() { return { result: { taskIdList: [{ taskId: '40' }, { taskId: String(state.task) }] } }; },
    async create(process, body, profile) { calls.push({ process, body, profile }); return { result: 'new-test-instance' }; },
    async review(input, taskId, profile) { calls.push({ input, taskId, profile }); return { success: true }; },
  };
  return { client, workflow: makeTestWorkflow(client, scope), calls, state };
}

test('requires scope, verifies recipients, and creates only after the bound confirmation', async () => {
  const { client, workflow, calls, state } = setup();
  const values = JSON.stringify({ 事由: '联调' });
  await assert.rejects(makeTestWorkflow(client, null).prepareCreate(submitted, '9', values, '{}'), /尚未配置/);
  await assert.rejects(workflow.prepareCreate(submitted, '90', values, '{}'), /部门/);
  await assert.rejects(workflow.prepareCreate(submitted, '9', '{}', '{}'), /事由/);
  state.route = 'other-employee';
  await assert.rejects(workflow.prepareCreate(submitted, '9', values, '{}'), /未指定/);
  state.route = scope.accountId;
  const previous = await workflow.prepareCreate(submitted, '9', values, '{}');
  assert.equal(calls.length, 0);
  state.route = 'backup';
  await assert.rejects(workflow.confirm(submitted, previous.confirmationSecret), /已变化/);
  const next = await workflow.prepareCreate(submitted, '9', values, '{}');
  await assert.rejects(workflow.confirm(ref('new-test-instance'), next.confirmationSecret), /确认无效/);
  assert.deepEqual(await workflow.confirm(submitted, next.confirmationSecret), { title: '测试申请已提交', instance: 'new-test-instance' });
  await assert.rejects(workflow.confirm(submitted, next.confirmationSecret), /确认无效/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].profile, 'test-org:reviewer');
  assert.equal(calls[0].process, scope.processCode);
  assert.equal((await workflow.options(ref('new-test-instance'))).enabled, true);
});

test('generic approval requires an approver and preserves a blank optional CC', async () => {
  const { workflow, calls, state } = setup();
  state.rules = [
    { activityId: 'approver', activityName: '审批人', activityType: 'target_select', targetSelect: true,
      workflowActor: { actorKey: 'approver-key', required: true } },
    { activityId: 'cc', activityName: '抄送人', activityType: 'target_select', targetSelect: true,
      workflowActor: { actorKey: 'cc-key', required: false } },
  ];
  const values = JSON.stringify({ 事由: '联调' });
  const next = await workflow.prepareCreate(submitted, '9', values, '{}');
  assert.deepEqual(next.selections, [{ key: 'approver-key', name: '审批人', required: true },
    { key: 'cc-key', name: '抄送人', required: false }]);
  assert.equal(next.confirmationSecret, undefined);
  assert.equal(calls.length, 0);
  const plan = await workflow.prepareCreate(submitted, '9', values, JSON.stringify({ 'approver-key': 'backup', 'cc-key': '' }));
  assert(plan.lines.includes('审批人 · 测试接收人'));
  assert(plan.lines.includes('抄送人 · 不设置'));
  await workflow.confirm(submitted, plan.confirmationSecret);
  assert.deepEqual(Object.entries(calls[0].body.selections), [['approver-key', 'backup']]);
});

for (const action of ['approve', 'reject', 'transfer']) {
  test(action + ' requires a scoped, current task and consumes the confirmation on use', async () => {
    const { workflow, calls, state } = setup();
    const target = ref('allowed-test-instance');
    const to = action === 'transfer' ? 'backup' : '';
    await assert.rejects(workflow.prepareReview(ref('another-instance'), action, '联调', to), /联调范围/);
    state.process = 'PROC-other';
    await assert.rejects(workflow.prepareReview(target, action, '联调', to), /不属于/);
    state.process = scope.processCode;
    if (action === 'transfer') await assert.rejects(workflow.prepareReview(target, action, '联调', 'other'), /指定的测试人员/);
    state.status = 'COMPLETED';
    await assert.rejects(workflow.prepareReview(target, action, '联调', to), /无法确认/);
    state.status = 'RUNNING';
    const previous = await workflow.prepareReview(target, action, '联调', to);
    state.task = 45;
    await assert.rejects(workflow.confirm(target, previous.confirmationSecret), /任务已变化/);
    const next = await workflow.prepareReview(target, action, '联调', to);
    assert.equal(calls.length, 0);
    const wrongAccount = await workflow.prepareReview(target, action, '联调', to);
    state.user = 'different-user';
    await assert.rejects(workflow.confirm(target, wrongAccount.confirmationSecret), /指定账号/);
    state.user = scope.accountId;
    const latest = await workflow.prepareReview(target, action, '联调', to);
    await assert.rejects(workflow.confirm(target, next.confirmationSecret), /确认无效/);
    await workflow.confirm(target, latest.confirmationSecret);
    await assert.rejects(workflow.confirm(target, latest.confirmationSecret), /确认无效/);
    assert.deepEqual(calls, [{ input: { action, instance: 'allowed-test-instance', remark: '联调', ...(to ? { recipient: to } : {}) },
      taskId: '45', profile: 'test-org:reviewer' }]);
  });
}

test('live batch checks template, allowlisted instances, and the same task before approving', async () => {
  const { workflow, client, calls, state } = setup();
  await assert.rejects(workflow.batchTargets('另一个流程'), /仅允许/);
  const targets = await workflow.batchTargets('测试流程');
  assert.deepEqual(targets.map((target) => target.ref), [ref('allowed-test-instance')]);
  assert.equal(calls.length, 0);
  const attempted = makeTestWorkflow(client, scope, async () => false);
  assert.match((await attempted.approveBatchTarget(targets[0])).message, /已有批量写入尝试/);
  assert.equal(calls.length, 0);
  state.task++;
  assert.equal((await workflow.approveBatchTarget(targets[0])).status, 'skipped');
  assert.equal((await workflow.approveBatchTarget({ ...targets[0], ref: ref('outside') })).status, 'skipped');
  assert.equal(calls.length, 0);
  const latest = (await workflow.batchTargets('测试流程'))[0];
  const originalReview = client.review;
  client.review = async (...args) => {
    const reply = await originalReview(...args);
    const originalDetail = client.reviewDetail;
    client.reviewDetail = async (instance) => {
      const detail = await originalDetail(instance);
      const task = detail.result.tasks.find((entry) => entry.userId === scope.accountId);
      task.taskStatus = 'COMPLETED';
      task.taskResult = 'AGREE';
      return detail;
    };
    return reply;
  };
  assert.equal((await workflow.approveBatchTarget(latest)).status, 'approved');
  assert.equal(calls.length, 1);
});

const appBundle = join(directory, 'application.mjs');
await build({ entryPoints: ['src/application.ts'], outfile: appBundle, bundle: true, format: 'esm', platform: 'node' });
const { makeApplications } = await import(pathToFileURL(appBundle).href);

test('application form follows a new template from the second page and refetches changed field definitions', async () => {
  let required = false;
  let customerFieldsChanged = false;
  let created = 0;
  const client = {
    async account() { return { authenticated: true, corp_id: 'test-org', user_id: 'test-user' }; },
    async forms(_, cursor) {
      return { result: cursor === '0' ? { processCodeList: [
        { processCode: 'PROC-expense', processName: '日常报销' },
      ], hasMore: true, nextCursor: 100 } : {
        processCodeList: [{ processCode: 'PROC-new', processName: '新客户培训申请', dirName: '客户服务' }], hasMore: false,
      } };
    },
    async self() {
      return [{ corpId: 'test-org', userId: 'test-user', orgUserName: '申请人甲', depts: [{ deptId: 10, deptName: '开发' }] }];
    },
    async schema() {
      return { result: { processCode: 'PROC-new', content: JSON.stringify({ items: [
        { componentName: 'TextField', props: { label: '申请人', required: true } },
        { componentName: 'DepartmentField', props: { label: '所属部门', required: true } },
        { componentName: 'MoneyField', props: { label: '费用', required } },
        { componentName: 'TextField', props: { label: customerFieldsChanged ? '客户编号' : '客户名称' } },
        { componentName: 'DDMultiSelectField', props: { label: '方式', options: [{ value: '线上' }, { value: '线下' }] } },
        { componentName: 'TableField', props: { label: '培训明细' }, children: [
          { componentName: 'TextField', props: { label: '课程', required: true } },
        ] },
      ] }) } };
    },
    async forecast(_, request) {
      assert.deepEqual(request.formComponentValues.find(({ name }) => name === '费用'), { name: '费用', value: '182.51' });
      assert.deepEqual(request.formComponentValues.find(({ name }) => name === '所属部门'), { name: '所属部门', value: '10' });
      assert.deepEqual(request.formComponentValues.find(({ name }) => name === '方式'), { name: '方式', value: '["线上"]' });
      assert.equal(request.formComponentValues.find(({ name }) => name === '培训明细').value, '[[{"name":"课程","value":"演示"}]]');
      return { result: { forecastSuccess: true, workflowActivityRuleVOs: [
        { activityName: '选择复核同事', targetSelect: true, workflowActor: { actorKey: 'review', actorType: 'approver', required: true } },
      ] } };
    },
    async create(_, request) {
      assert.deepEqual(request.targetSelectActioners, [{ actionerKey: 'review', actionerStaffIds: ['test-user'] }]);
      created++;
      return { success: true, result: 'test-application' };
    },
    async instance() { return { result: { processInstanceId: 'test-application', processCode: 'PROC-new' } }; },
  };
  const applications = makeApplications(client, () => {});
  assert.equal((await applications.list('客户培训')).templates[0].code, 'PROC-new');
  assert.equal((await applications.list('报销')).templates.length, 0);
  const values = { 费用: 182.51, 客户名称: '测试', 方式: ['线上'], 培训明细: [{ 课程: '演示' }] };
  const old = await applications.prepare('PROC-new', values, '', { 审批人: ['本人'] });
  assert.equal(old.departmentNeeded, false);
  assert.equal((await applications.view(old.ref)).values.申请人, '申请人甲');
  const first = await applications.view(old.ref);
  const preview = await applications.preview(old.ref, first.revision, first.values, first.department, {});
  assert.equal(preview.phase, 'ready');
  assert.equal(created, 0);
  required = true;
  customerFieldsChanged = true;
  const stale = await applications.confirm(old.ref, preview.revision);
  assert.equal(stale.phase, 'editing');
  assert.equal(created, 0);
  await applications.cancel(old.ref, stale.revision);
  await assert.rejects(applications.view(old.ref), /已取消/);
  const { 客户名称, ...rest } = values;
  const current = await applications.prepare('PROC-new', { ...rest, 客户编号: 'NEW-01' }, '', { 审批人: ['本人'] });
  const draft = await applications.view(current.ref);
  assert.equal(draft.values.客户编号, 'NEW-01');
  const ready = await applications.preview(current.ref, draft.revision, draft.values, draft.department, {});
  const outcomes = await Promise.allSettled([
    applications.confirm(current.ref, ready.revision),
    applications.confirm(current.ref, ready.revision),
  ]);
  assert.equal(created, 1);
  assert.equal(outcomes.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.equal((await applications.view(current.ref)).instance.id, 'test-application');
});

test('a template with an unavailable required control keeps its other prefilled fields, but cannot submit', async () => {
  const client = {
    async account() { return { authenticated: true, corp_id: 'test-org', user_id: 'test-user' }; },
    async forms() { return { result: { hasMore: false, processCodeList: [{ processCode: 'PROC-travel', processName: '出行申请' }] } }; },
    async self() {
      return [{ corpId: 'test-org', userId: 'test-user', orgUserName: '测试人', depts: [
        { deptId: 10, deptName: '开发' }, { deptId: 11, deptName: '测试' },
      ] }];
    },
    async schema() { return { result: { processCode: 'PROC-travel', content: { items: [
      { componentName: 'TextField', props: { label: '事由', required: true } },
      { componentName: 'DDBizSuite', props: { label: '考勤' } },
    ] } } }; },
    async forecast() { assert.fail('不支持的必填字段不能进入预测'); },
    async create() { assert.fail('不能提交缺少必填字段的申请'); },
  };
  const applications = makeApplications(client, () => {});
  const draft = await applications.prepare('PROC-travel', { 事由: '客户现场' }, '');
  const view = await applications.view(draft.ref);
  assert.deepEqual(draft.blocked, ['考勤']);
  assert.equal(draft.departmentNeeded, true);
  assert.equal(view.values.事由, '客户现场');
  await assert.rejects(applications.preview(draft.ref, view.revision, view.values, '10', {}), /必填字段/);
  await applications.cancel(draft.ref, view.revision);
});

test('a native DingTalk approval link is parsed without visiting its URL', () => {
  assert.equal(approvalIdFromLink('https://aflow.dingtalk.com/dingtalk/mobile/homepage.htm?procInstId=demo_1#approval'), 'demo_1');
  assert.throws(() => approvalIdFromLink('https://aflow.dingtalk.com.example.org/dingtalk/mobile/homepage.htm?procInstId=demo_1'), /原单链接/);
  assert.throws(() => approvalIdFromLink('https://aflow.dingtalk.com/dingtalk/mobile/homepage.htm?procInstId=demo_1&procInstId=demo_2'), /有效/);
});

test('existing leave details show each verified time, unit and leave category', () => {
  const entry = { id: 'leave-case', title: '请假申请' };
  const details = { result: { processInstanceId: entry.id, status: 'RUNNING', formComponentValues: [
    { componentType: 'DDHolidayField', name: '["开始时间","结束时间"]', value: '["2026-12-07","2026-12-08",2,"day","事假","考勤类型"]' },
    { name: '请假事由', value: '测试' },
  ] } };
  assert.deepEqual(approvalDetail(details, entry).fields, [
    { label: '开始时间', value: '2026-12-07' }, { label: '结束时间', value: '2026-12-08' },
    { label: '请假类型', value: '事假' }, { label: '请假时长', value: '2 天' }, { label: '请假事由', value: '测试' },
  ]);
  assert.throws(() => approvalDetail(details, { ...entry, id: 'other' }), /不一致/);
});

test('single approval actions remain bound to the current owner, task and confirmation', async () => {
  const calls = [];
  const reservations = new Set();
  let status = 'RUNNING';
  let currentUser = 'user-a';
  let taskOwner = 'user-a';
  let taskResult = 'NONE';
  const client = {
    async account() { return { authenticated: true, corp_id: 'corp-a', corp_name: '测试组织', user_id: currentUser }; },
    async instance(_, id) {
      return { result: { processInstanceId: id, title: '通用审批', status,
        tasks: [{ userId: taskOwner, taskId: 123, taskStatus: status, taskResult }] } };
    },
    async tasks() { return { result: { taskIdList: [{ taskId: 123 }] } }; },
    async searchPerson() { return { result: [{ title: '测试同事', userId: 'user-b' }] }; },
    async person() { return { result: { orgUserId: 'user-b', orgId: 10, orgName: '测试组织', orgUserName: '测试同事' } }; },
    async review(...args) { calls.push(args); status = 'COMPLETED'; taskResult = 'AGREE'; return { success: true }; },
  };
  const review = makeSingleReview(client, async (profile, task) => {
    const key = profile + ':' + task;
    if (reservations.has(key)) return false;
    reservations.add(key);
    return true;
  }, () => {});
  const original = ref('original');
  assert.deepEqual(await review.options(original), { available: true, operations: ['revert', 'append', 'comment', 'cc'] });
  await assert.rejects(review.prepare(original, 'reject', '', ''), /需要填写理由/);
  const transfer = await review.prepare(original, 'transfer', '', '测试同事');
  assert.equal(transfer.recipient, '测试同事');
  await review.cancel(original, transfer.confirmationSecret);
  await assert.rejects(review.confirm(original, transfer.confirmationSecret), /已失效/);
  const stale = await review.prepare(original, 'reject', '测试', '');
  taskOwner = 'user-b';
  await assert.rejects(review.confirm(original, stale.confirmationSecret), /状态已变化/);
  assert.equal(calls.length, 0);
  taskOwner = 'user-a';
  const ready = await review.prepare(original, 'approve', '同意', '');
  currentUser = 'user-b';
  assert.deepEqual(await review.options(original), { available: false });
  await assert.rejects(review.prepare(original, 'approve', '', ''), /没有分配给你的有效待办/);
  await review.cancel(original, ready.confirmationSecret);
  await assert.rejects(review.confirm(original, ready.confirmationSecret), /账号或待办状态已变化/);
  assert.equal(calls.length, 0);
  currentUser = 'user-a';
  assert.equal((await review.confirm(original, ready.confirmationSecret)).confirmed, true);
  assert.equal(calls.length, 1);
  await assert.rejects(review.confirm(original, ready.confirmationSecret), /已失效/);
  assert.deepEqual(await review.options(original), { available: false });
});

test('an employee confirms overtime duration and the approval route before any write', async () => {
  const user = 'employee';
  let loggedInUser = user;
  const processCode = 'PROC-overtime';
  const control = (componentName, bizAlias, label, extra = {}, children) => ({
    componentName, props: { id: 'ctrl-' + bizAlias, bizAlias, label, ...extra }, children,
  });
  const schema = [
    control('DDBizSuite', 'overtime', '加班', {
      bizType: 'attendance.batchovertime', unit: 'hour', childFieldVisible: { partner: false },
    }, [
      control('InnerContactField', 'partner', '加班人'),
      control('DDDateField', 'startTime', '开始时间'),
      control('DDDateField', 'finishTime', '结束时间'),
      control('TableField', 'everyDayDuration', '明细', { hidden: true }, [
        control('DDDateField', 'overtimeDate', '加班时间'),
        control('NumberField', 'overtimeDuration', ''),
      ]),
      control('NumberField', 'duration', '时长'),
      control('DDSelectField', 'compensation', '加班补偿'),
    ]),
    control('TextField', 'reason', '加班原因', { required: true }),
  ];
  let policy = 'regular';
  let calculated = 0;
  let forecasted = 0;
  let created = 0;
  const client = {
    async account() { return { authenticated: true, corp_id: 'org', user_id: loggedInUser }; },
    async attendanceForms() {
      return { data: { templates: [{ processCode, formName: '加班' }, { processCode: 'PROC-holiday', formName: '法定节假日加班' }] } };
    },
    async forms() { return { result: { hasMore: false, processCodeList: [{ processCode, processName: '加班' }, { processCode: 'PROC-holiday', processName: '法定节假日加班' }] } }; },
    async self() {
      return [{ corpId: 'org', userId: user, orgUserName: '测试员工', depts: [{ deptId: 42, deptName: '测试部门' }] }];
    },
    async schema() { return { result: { processCode, content: { items: schema } } }; },
    async overtimeRule(profile, person, date) {
      assert.equal(profile, 'org:employee');
      assert.equal(person, user);
      assert.equal(date, '2026-12-09');
      return { data: { value: { interactMode: 3, overtimeSettingVO: { policy } } } };
    },
    async calculateAttendanceDuration(profile, args) {
      assert.equal(profile, 'org:employee');
      assert.ok(args.includes('2026-12-09 20:00:00'));
      if (++calculated === 2) assert.equal(args[args.indexOf('--duration-in-hour') + 1], '2');
      return { data: { value: {
        overtimeDurationStatus: 0, durationInHour: 2, durationInDay: 0.25, durationUnit: 'HOUR', compressedValue: 'server-proof',
        detailList: [{ workDate: Date.parse('2026-12-09T00:00:00+08:00'), approveInfo: {
          overtimeDurationStatus: 0, durationInHour: 2, durationInDay: 0.25,
        } }],
      } } };
    },
    async forecast(profile, request) {
      assert.equal(profile, 'org:employee');
      assert.ok(request.formComponentValues.some(({ name, value }) => name === '加班原因' && value === '联调'));
      const suite = request.formComponentValues.find(({ name }) => name === '加班');
      const fields = JSON.parse(suite.value);
      assert.equal(suite.id, 'ctrl-overtime');
      assert.ok(!fields.some(({ bizAlias }) => bizAlias === 'partner'));
      assert.equal(fields.find(({ bizAlias }) => bizAlias === 'duration').extendValue.compressedValue, 'server-proof');
      forecasted++;
      return { result: { forecastSuccess: true, workflowActivityRuleVOs: [{
        activityId: 'supervisor', activityName: '部门负责人', activityType: 'approver',
        activityActioners: [{ emplId: 'supervisor', name: '测试主管' }],
      }, {
        activityId: 'cc', activityName: '抄送人事', activityType: 'target_select', targetSelect: true,
        workflowActor: { actorType: 'notifier', required: false },
        activityActioners: [{ emplId: 'hr', name: '测试人事' }],
      }] } };
    },
    async create(profile) {
      assert.equal(profile, 'org:employee');
      created++;
      return { success: true, result: 'overtime-receipt' };
    },
    async instance() { return { result: { processCode, processInstanceId: 'overtime-receipt' } }; },
  };
  const app = makeApplications(client, () => {});
  assert.deepEqual((await app.list('加班申请')).templates.map(({title}) => title), ['加班', '法定节假日加班']);
  const { ref } = await app.prepare(processCode, {}, '');
  let draft = await app.view(ref);
  assert.equal(draft.applicant, '测试员工');
  assert.deepEqual(draft.fields.map(({ input }) => input), ['overtime', 'text']);
  const values = { 加班: ['2026-12-09T20:00', '2026-12-09T22:00'], 加班原因: '联调' };
  // A supplied selection on the first call cannot bypass the review shown to the employee.
  draft = await app.preview(ref, draft.revision, values, '42', {}, { confirmed: true });
  assert.equal(draft.overtimePreview.amount, 2);
  assert.equal(draft.overtimePreview.confirmed, false);
  assert.equal(forecasted, 0);
  await assert.rejects(app.confirm(ref, draft.revision), /状态已更新/);
  draft = await app.preview(ref, draft.revision, values, '42', {}, { confirmed: true });
  assert.equal(draft.phase, 'ready');
  assert.deepEqual(draft.review.lines, ['部门负责人 · 测试主管', '抄送人事 · 测试人事']);
  assert.equal(created, 0);
  loggedInUser = 'other-employee';
  await assert.rejects(app.view(ref), /钉钉账号已切换/);
  await assert.rejects(app.cancel(ref, draft.revision), /钉钉账号已切换/);
  await assert.rejects(app.confirm(ref, draft.revision), /钉钉账号已切换/);
  assert.equal(created, 0);
  loggedInUser = user;
  policy = 'updated';
  draft = await app.confirm(ref, draft.revision);
  assert.equal(draft.phase, 'editing');
  assert.equal(created, 0);
  draft = await app.preview(ref, draft.revision, values, '42', {});
  draft = await app.preview(ref, draft.revision, values, '42', {}, { confirmed: true });
  draft = await app.confirm(ref, draft.revision);
  assert.equal(draft.phase, 'submitted');
  assert.equal(draft.instance.id, 'overtime-receipt');
  assert.equal(created, 1);
});

test('leave preview checks the employee leave type, half-day duration and approval path without submitting', async () => {
  const processCode = 'PROC-leave';
  const employee = 'employee';
  const deptId = '42';
  let calculated = 0;
  let forecasted = 0;
  let templateReview = false;
  let upperBoundEqual = 5;
  const client = {
    async account() { return { authenticated: true, corp_id: 'org', user_id: employee }; },
    async attendanceForms(profile, type) {
      assert.equal(profile, 'org:employee');
      assert.equal(type, 'leave');
      return { data: { templates: [{ processCode, formName: '请假申请' }] } };
    },
    async forms() { return { result: { hasMore: false, processCodeList: [{ processCode, processName: '请假申请' }] } }; },
    async self() {
      return [{ corpId: 'org', userId: employee, orgUserName: '测试员工', labels: [], depts: [{ deptId: 42, deptName: '测试部门' }] }];
    },
    async schema() {
      return { result: { processCode, content: { items: [
        { componentName: 'DDHolidayField', props: { id: 'holiday', label: ['开始时间', '结束时间'], required: true,
          attendTypeLabel: '请假类型', options: [{ leaveCode: 'annual' }, { leaveCode: 'sick' }] } },
        { componentName: 'TextareaField', props: { label: '请假事由', required: true } },
      ] } } };
    },
    async leaveTypes() {
      return { success: true, leaveTypes: [
        { leaveCode: 'annual', leaveName: '年假', leaveViewUnit: 'halfDay', balance: { remainQuota: 3, quotaUnit: 'day' } },
        { leaveCode: 'sick', leaveName: '病假', leaveViewUnit: 'halfDay',
          balanceHidden: true, balance: { remainQuota: 5, quotaUnit: 'day' },
          leaveCertificate: { enable: true, duration: 0.5, unit: 'day' } },
        { leaveCode: 'unlisted', leaveName: '未列入模板的假种', leaveViewUnit: 'hour' },
      ] };
    },
    async calculateLeave(profile, code, from, to) {
      assert.equal(profile, 'org:employee');
      assert.ok(['annual', 'sick'].includes(code));
      assert.deepEqual([from, to], ['2026-12-09 下午', '2026-12-09 下午']);
      calculated++;
      return { success: true, corpId: 'org', durationInDay: 0.5, durationInHour: 4, detailList: [{}], compressedValue: 'proof' };
    },
    async checkLeave(profile, template, type, from, to, days, hours) {
      assert.deepEqual([profile, template, type, from, to, days, hours],
        ['org:employee', processCode, 'annual', '2026-12-09 12:00', '2026-12-09 23:59', 0.5, 4]);
      return { success: true };
    },
    async forecast(profile, request) {
      assert.equal(profile, 'org:employee');
      const [holiday, reason] = request.formComponentValues;
      assert.equal(holiday.id, 'holiday');
      assert.deepEqual(JSON.parse(holiday.name), ['开始时间', '结束时间']);
      assert.deepEqual(JSON.parse(holiday.value), ['2026-12-09 下午', '2026-12-09 下午', 0.5, 'halfDay', '年假', '请假类型']);
      assert.deepEqual(JSON.parse(holiday.extValue).leaveParams, ['org', 'annual', '2026-12-09 下午', '2026-12-09 下午', null]);
      assert.deepEqual(reason, { name: '请假事由', value: '联调测试' });
      forecasted++;
      if (templateReview) return { result: { forecastSuccess: false, userId: employee, processCode, processId: 19 } };
      return { result: { forecastSuccess: true, workflowActivityRuleVOs: [{
        activityId: 'approver', activityName: '审批人', activityType: 'target_approval',
        activityActioners: [{ emplId: 'manager', name: '测试主管' }],
      }] } };
    },
    async leaveProcess(profile, template) {
      assert.deepEqual([profile, template], ['org:employee', processCode]);
      const approver = (name, rule) => ({ type: 'approver', name, properties: { actionerRules: [rule] } });
      const config = { type: 'start', nodeId: 'sid-startevent', childNode: {
        type: 'route', conditionNodes: [
          { type: 'condition', properties: { conditions: [[{ type: 'dingtalk_actioner_range_condition',
            paramKey: 'holiday__duration', upperBoundEqual }]] },
            childNode: approver('人力行政部', { type: 'target_label', labels: 70 }) },
          { type: 'condition', isdefault: true, childNode: approver('审批人', { type: 'target_approval',
            approvals: [{ workNo: 'manager' }] }) },
        ],
      }};
      return { data: { templates: [{ processCode, processId: 19, processConfig: JSON.stringify(config) }] } };
    },
    async labelMembers(profile, id) {
      assert.deepEqual([profile, id], ['org:employee', '70']);
      return { result: { success: true, labelUserList: [{ userId: 'hr', name: '测试人事' }] } };
    },
    async create() { assert.fail('验收不提交真实审批'); },
  };
  const app = makeApplications(client, () => {});
  assert.equal((await app.list('请假申请')).templates[0].code, processCode);
  const form = await app.form(processCode);
  assert.deepEqual(form.leaveTypes.map(({ id }) => id), ['annual', 'sick']);
  assert.equal(form.leaveTypes[1].balance, undefined);
  const { ref } = await app.prepare(processCode, {}, '');
  const draft = await app.view(ref);
  const values = (code) => ({ 请假: [code, '2026-12-09 下午', '2026-12-09 下午'], 请假事由: '联调测试' });
  await assert.rejects(app.preview(ref, draft.revision, values('unlisted'), deptId, {}), /可用的假种/);
  await assert.rejects(app.preview(ref, draft.revision, values('sick'), deptId, {}), /需要上传证明/);
  assert.equal(forecasted, 0);
  const ready = await app.preview(ref, draft.revision, values('annual'), deptId, {});
  assert.equal(calculated, 2);
  assert.equal(ready.phase, 'ready');
  assert.deepEqual(ready.leavePreview, { name: '年假', from: '2026-12-09 下午', to: '2026-12-09 下午', amount: 0.5, unit: '天' });
  assert.deepEqual(ready.review.lines, ['审批人 · 测试主管']);
  assert.deepEqual(await app.cancel(ref, ready.revision), { cancelled: true });
  templateReview = true;
  const second = await app.prepare(processCode, {}, '');
  const basedOnTemplate = await app.preview(second.ref, 0, values('annual'), deptId, {});
  assert.deepEqual(basedOnTemplate.review.lines, ['人力行政部 · 测试人事']);
  assert.equal(basedOnTemplate.review.source, 'template');
  assert.equal(basedOnTemplate.phase, 'editing');
  await assert.rejects(app.confirm(second.ref, basedOnTemplate.revision), /状态已更新/);
  upperBoundEqual = 1;
  const ambiguous = await app.preview(second.ref, basedOnTemplate.revision, values('annual'), deptId, {});
  assert.equal(ambiguous.review, undefined);
  assert.match(ambiguous.message, /不同条件/);
  assert.deepEqual(await app.cancel(second.ref, ambiguous.revision), { cancelled: true });
});

test('outside and time correction use the current employee attendance rules and preview without creating requests', async () => {
  const bundle = join(directory, 'application-attendance-endtoend.mjs');
  await build({ entryPoints: ['src/application.ts'], outfile: bundle, bundle: true, format: 'esm', platform: 'node' });
  const { makeApplications } = await import(pathToFileURL(bundle).href);
  const field = (componentName, label, extra = {}) => ({ componentName, props: { label, id: extra.bizAlias ?? label, required: true, ...extra } });
  const schemas = {
    'PROC-outside': [
      { componentName: 'DDBizSuite', props: { bizType: 'attendance.goout', label: '外出', extract: true, unit: 'hour', childFieldVisible: { type: false } },
        children: [field('DDDateField', '开始时间', { bizAlias: 'startTime' }), field('DDDateField', '结束时间', { bizAlias: 'finishTime' }),
          field('NumberField', '时长', { bizAlias: 'duration' })] },
      field('TextareaField', '外出事由'),
    ],
    'PROC-repair': [
      { componentName: 'DDBizSuite', props: { bizType: 'attendance.supply', extract: true },
        children: [field('DDDateField', '补卡时间', { bizAlias: 'userCheckTime' })] }, field('TextareaField', '补卡理由'),
    ],
  };
  const forms = [{ processCode: 'PROC-outside', processName: '外出' }, { processCode: 'PROC-repair', processName: '补卡申请' }];
  const time = Date.parse('2026-12-08T18:00:00+08:00');
  const workDate = Date.parse('2026-12-08T00:00:00+08:00');
  let qualify = false;
  let forecasts = 0;
  const app = makeApplications({
    async account() { return { authenticated: true, corp_id: 'org', user_id: 'employee' }; },
    async forms() { return { result: { hasMore: false, processCodeList: forms } }; },
    async attendanceForms(profile, type) {
      assert.equal(profile, 'org:employee');
      assert(['travel', 'repair-check'].includes(type));
      const index = type === 'travel' ? 0 : 1;
      return { data: { templates: [{ processCode: forms[index].processCode, formName: forms[index].processName }] } };
    },
    async self() { return [{ corpId: 'org', userId: 'employee', orgUserName: '员工', depts: [{ deptId: 42, deptName: '产品部' }] }]; },
    async schema(_, processCode) { return { result: { processCode, content: schemas[processCode] } }; },
    async calculateAttendanceDuration(profile, args) {
      assert.equal(profile, 'org:employee');
      assert.deepEqual(args, ['--biz-type', '2', '--approve-biz-type', 'attendance.goout', '--duration-mode', '3', '--start', '2026-12-10 14:00:00', '--end', '2026-12-10 15:00:00']);
      return { data: { value: { durationInDay: 0.11, durationInHour: 1, durationUnit: 'HOUR', compressedValue: 'dingtalk-proof',
        detailList: [{ workDate, approveInfo: { durationInHour: 1 }, classInfo: { sections: [] } }] } } };
    },
    async supplyPlans(profile, value) {
      assert.equal(profile, 'org:employee');
      assert.equal(value, '2026-12-08 18:00');
      return { success: true, plans: [{ planId: 36, planTip: '周二下班', planText: '下班时段', checkType: 'OffDuty', workDate,
        supplyDate: time, timeRange: [time - 120000, time + 120000] }] };
    },
    async checkSupply(profile, submitted) {
      assert.equal(profile, 'org:employee');
      assert.equal(submitted, time);
      return { qualify, title: '钉钉资格校验未通过' };
    },
    async forecast(profile, request) {
      assert.equal(profile, 'org:employee');
      forecasts++;
      if (request.processCode === 'PROC-outside') {
        const duration = request.formComponentValues.find(({ id }) => id === 'duration');
        assert.equal(duration.value, 1);
        assert.equal(JSON.parse(duration.extValue).compressedValue, 'dingtalk-proof');
      } else {
        const repair = request.formComponentValues.find(({ id }) => id === 'userCheckTime');
        assert.equal(repair.value, '2026-12-08 18:00');
        assert.equal(JSON.parse(repair.extValue).planId, 36);
      }
      return { result: { forecastSuccess: true, workflowActivityRuleVOs: [{ activityType: 'approver', activityName: '主管审批', activityActioners: [{ name: '主管', emplId: 'manager' }] }] } };
    },
    async create() { assert.fail('验收到核对页'); },
  }, () => {});
  const { templates } = await app.list('外出');
  const outside = await app.prepare(templates[0].code, {}, '');
  const outsideValues = { 外出: ['', '2026-12-10 14:00', '2026-12-10 15:00'], 外出事由: '联调' };
  const checkedOutside = await app.preview(outside.ref, 0, outsideValues, '42', {});
  assert.equal(checkedOutside.phase, 'ready');
  assert.deepEqual(checkedOutside.attendanceReview, { type: 'goout', amount: 1, unit: '小时' });
  await app.cancel(outside.ref, checkedOutside.revision);
  const repair = await app.prepare((await app.list('补卡')).templates[0].code, {}, '');
  const values = (key) => ({ 补卡时间: ['2026-12-08T18:00', key], 补卡理由: '联调' });
  const options = await app.preview(repair.ref, 0, values(''), '42', {});
  assert.equal(options.phase, 'editing');
  assert.equal(forecasts, 1);
  const key = options.attendanceReview.plans[0].key;
  const denied = await app.preview(repair.ref, options.revision, values(key), '42', {});
  assert.equal(denied.message, '钉钉资格校验未通过');
  assert.equal(forecasts, 1);
  qualify = true;
  const ready = await app.preview(repair.ref, denied.revision, values(key), '42', {});
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.attendanceReview.selected.label, '周二下班');
  assert.equal(forecasts, 2);
  await app.cancel(repair.ref, ready.revision);
});

test('application files are staged locally and cleared when removed, cancelled, or submitted', async () => {
  const bundle = join(directory, 'application-files.mjs');
  await build({ entryPoints: ['src/application.ts'], outfile: bundle, bundle: true, format: 'esm', platform: 'node' });
  const { makeApplications } = await import(pathToFileURL(bundle).href);
  const tempDir = await mkdtemp(join(directory, 'staged-files-'));
  const tokenFile = join(directory, 'selected-image-token');
  await writeFile(tokenFile, 'image bytes');
  const code = 'PROC-files';
  const attachment = { fileId: 'id', spaceId: 'space', fileName: '证据.pdf', fileSize: '13', fileType: 'pdf' };
  const operations = [];
  const forecasts = [];
  const uploadedPaths = [];
  let imageFails = true;
  let routedManager = '主管';
  const app = makeApplications({
    async account() { return { authenticated: true, corp_id: 'org', user_id: 'employee' }; },
    async forms() { return { result: { hasMore: false, processCodeList: [{ processCode: code, processName: '附件审批' }] } }; },
    async self() { return [{ corpId: 'org', userId: 'employee', orgUserName: '员工', depts: [{ deptId: 42, deptName: '产品部' }] }]; },
    async schema() { return { result: { processCode: code, content: [
      { componentName: 'DDAttachment', props: { label: '材料', required: true, maxUpload: 2 } },
      { componentName: 'DDPhotoField', props: { label: '图片' } },
    ] } }; },
    async forecast(_, request) {
      const fields = request.formComponentValues.map(({name,value}) => [name,JSON.parse(value)]);
      forecasts.push(fields);
      const manager = fields.some(([field]) => field === '图片') ? '材料主管' : routedManager;
      return { result: { forecastSuccess: true, workflowActivityRuleVOs: [
        { activityType: 'approver', activityName: '主管审批', activityActioners: [{ name: manager, emplId: manager === '主管' ? 'first' : 'second' }] },
      ] } };
    },
    async create(_, request) {
      operations.push('create');
      assert.deepEqual(request.formComponentValues.map(({name,value}) => [name,JSON.parse(value)]),
        [['材料',[attachment]],['图片',['dingtalk-media']]]);
      return { success: true, result: 'created-instance' };
    },
    async instance() { return { result: { processInstanceId: 'created-instance', processCode: code } }; },
  }, () => {}, {
    tempDir,
    resolveInput(token) { assert.equal(token, 'in:fixture-image'); return tokenFile; },
    async upload(profile, type, path, name) {
      assert.equal(profile, 'org:employee');
      assert.equal(basename(path), name);
      assert.equal(await readFile(path, 'utf8'), type === 'attachment' ? 'document bytes' : 'image bytes');
      operations.push(type);
      uploadedPaths.push(path);
      if (type === 'attachment') return { data: attachment };
      if (imageFails) throw new Error('upload failed');
      return { data: { mediaIdV2: 'dingtalk-media' } };
    },
  });
  async function prepare() {
    const { ref, missing } = await app.prepare(code, {}, '', undefined, {
      refs: ['materials/证据.pdf'],
      async read(ref) { assert.equal(ref, 'materials/证据.pdf'); return Buffer.from('document bytes'); },
    });
    assert.deepEqual(missing, []);
    return app.view(ref);
  }

  const draft = await prepare();
  const { ref } = draft;
  const [doc] = draft.values.材料;
  assert.equal(draft.fileNames[doc], '证据.pdf');
  const image = await app.addFile(ref, 0, '图片', 'in:fixture-image', '图片.png');
  const other = await app.prepare(code, {}, '');
  await assert.rejects(app.preview(other.ref, 0, { 材料: [doc] }, '42', {}), /重新添加/);
  await assert.rejects(app.preview(ref, 0, { 材料: [image.id] }, '42', {}), /重新添加/);
  const values = { 材料: [doc], 图片: [image.id] };
  const preview = await app.preview(ref, 0, values, '42', {});
  assert.equal(preview.phase, 'ready');
  assert.equal(preview.fileNames[image.id], '图片.png');
  assert.deepEqual(forecasts, [[]]);
  assert.deepEqual(operations, []);

  routedManager = '新主管';
  const stale = await app.confirm(ref, preview.revision);
  assert.match(stale.message, /审批路径已变化/);
  assert.deepEqual(operations, []);
  routedManager = '主管';
  const refresh = await app.preview(ref, stale.revision, values, '42', {});
  const failed = await app.confirm(ref, refresh.revision);
  assert.equal(failed.phase, 'editing');
  assert.match(failed.message, /图片.png/);
  assert.deepEqual(failed.values, values);
  assert.deepEqual(operations, ['attachment', 'image']);

  imageFails = false;
  const retry = await app.preview(ref, failed.revision, values, '42', {});
  assert.deepEqual(forecasts.at(-1), [['材料', [attachment]]]);
  const changed = await app.confirm(ref, retry.revision);
  assert.equal(changed.phase, 'ready');
  assert.match(changed.message, /重新核对并确认/);
  assert.deepEqual(changed.review.lines, ['主管审批 · 材料主管']);
  assert.deepEqual(operations, ['attachment', 'image', 'image']);
  const submitted = await app.confirm(ref, changed.revision);
  assert.equal(submitted.phase, 'submitted');
  assert.deepEqual(operations, ['attachment', 'image', 'image', 'create']);
  await Promise.all(uploadedPaths.map((path) => assert.rejects(readFile(path), { code: 'ENOENT' })));

  await app.cancel(other.ref, 0);
  const discard = await prepare();
  const discardId = discard.values.材料[0];
  const discarded = await app.addFile(discard.ref, 0, '图片', 'in:fixture-image', '取消.png');
  await app.removeFile(discard.ref, 0, discardId);
  const pending = await app.view(discard.ref);
  assert.deepEqual(pending.values.材料, []);
  assert.equal(pending.fileNames[discardId], undefined);
  assert.equal(pending.fileNames[discarded.id], '取消.png');
  await app.cancel(discard.ref, 0);
  assert.deepEqual(await readdir(tempDir), []);
  assert.deepEqual(operations, ['attachment', 'image', 'image', 'create']);
});

test('ambiguous application files stay in the draft and can be assigned or moved', async () => {
  const bundle = join(directory, 'application-file-routing.mjs');
  await build({ stdin: { contents: `export { makeApplications } from './src/application.ts';
    export { applicationCommands } from './src/application-commands.ts';`, resolveDir: process.cwd() },
    outfile: bundle, bundle: true, format: 'esm', platform: 'node' });
  const { makeApplications, applicationCommands } = await import(pathToFileURL(bundle).href);
  const tempDir = await mkdtemp(join(directory, 'routed-files-'));
  const code = 'PROC-routing';
  const operations = [];
  let failUpload = true;
  const attachment = (name) => ({ spaceId: 'space', fileId: name, fileName: name, fileSize: '10', fileType: 'pdf' });
  const app = makeApplications({
    async account() { return { authenticated: true, corp_id: 'org', user_id: 'employee' }; },
    async forms() { return { result: { hasMore: false, processCodeList: [{ processCode: code, processName: '附件审批' }] } }; },
    async self() { return [{ corpId: 'org', userId: 'employee', orgUserName: '员工', depts: [{ deptId: 42, deptName: '产品部' }] }]; },
    async schema() { return { result: { processCode: code, content: [
      { componentName: 'DDAttachment', props: { label: '材料甲', maxUpload: 1 } },
      { componentName: 'DDAttachment', props: { label: '材料乙' } },
      { componentName: 'DDPhotoField', props: { label: '图片' } },
    ] } }; },
    async forecast() {
      return { result: { forecastSuccess: true, workflowActivityRuleVOs: [
        { activityType: 'approver', activityName: '主管审批', activityActioners: [{ name: '主管', emplId: 'first' }] },
      ] } };
    },
    async create(_, request) {
      assert.deepEqual(request.formComponentValues.map(({ name, value }) => [name, JSON.parse(value)]), [
        ['材料甲', [attachment('证明.pdf')]], ['材料乙', [attachment('补充.pdf')]], ['图片', ['image-receipt']],
      ]);
      operations.push('create');
      return { success: true, result: 'created-instance' };
    },
    async instance() { return { result: { processInstanceId: 'created-instance', processCode: code } }; },
  }, () => {}, {
    tempDir,
    async upload(_, type, path, name) {
      assert.equal(await readFile(path, 'utf8'), name);
      operations.push(type + ':' + name);
      if (name === '补充.pdf' && failUpload) throw new Error('upload failed');
      return type === 'image' ? { data: { mediaIdV2: 'image-receipt' } } : { data: attachment(name) };
    },
  });
  const { ref } = await app.prepare(code, {}, '', undefined, {
    refs: ['证明.pdf', '不随单.pdf', { ref: '截图.png', field: '材料乙' }, { ref: '补充.pdf', field: '材料乙' }],
    async read(name) { return Buffer.from(name); },
  });
  const move = (revision, id, field) => applicationCommands(() => app)['dingtalk-oa.moveApplicationFile'].run({ ref, revision, id, field });
  const draft = await app.view(ref);
  const [pending, unwanted] = draft.pendingFileIds;
  const [image, extra] = draft.values.材料乙;
  assert.equal(draft.fileNames[pending], '证明.pdf');
  assert.deepEqual(draft.fileTargets[pending], ['材料甲', '材料乙']);
  assert.deepEqual(draft.fileTargets[image], ['材料甲', '材料乙', '图片']);
  await assert.rejects(app.preview(ref, 0, draft.values, '42', {}), /待分配/);
  await assert.rejects(move(0, pending, '图片'), /兼容/);
  await move(0, pending, '材料甲');
  await assert.rejects(move(0, image, '材料甲'), /最多可添加 1 个/);
  await app.removeFile(ref, 0, unwanted);
  const assigned = await app.view(ref);
  assert.deepEqual(assigned.pendingFileIds, []);
  assert.deepEqual(assigned.values.材料甲, [pending]);
  assert.equal(assigned.fileNames[unwanted], undefined);
  const ready = await app.preview(ref, 0, assigned.values, '42', {});
  assert.equal(ready.phase, 'ready');
  assert.deepEqual(operations, []);
  const failed = await app.confirm(ref, ready.revision);
  assert.equal(failed.phase, 'editing');
  assert.match(failed.message, /补充\.pdf/);
  await move(failed.revision, image, '图片');
  const moved = await app.view(ref);
  assert.deepEqual(moved.values.材料乙, [extra]);
  assert.deepEqual(moved.values.图片, [image]);
  assert.equal(moved.fileNames[image], '截图.png');
  failUpload = false;
  const retry = await app.preview(ref, moved.revision, moved.values, '42', {});
  assert.equal((await app.confirm(ref, retry.revision)).phase, 'submitted');
  assert.deepEqual(operations, [
    'attachment:证明.pdf', 'attachment:截图.png', 'attachment:补充.pdf',
    'attachment:补充.pdf', 'image:截图.png', 'create',
  ]);
  assert.deepEqual(await readdir(tempDir), []);
});

test('trip timing reminders follow the current neighboring periods and leave the draft untouched', async () => {
  const bundle = join(directory, 'application-trip-reminders.mjs');
  await build({ entryPoints: ['src/application-trip-reminders.ts'], outfile: bundle, bundle: true, format: 'esm', platform: 'browser' });
  const { tripTimingReminders } = await import(pathToFileURL(bundle).href);
  const suite = { from: { name: '出发时段' }, to: { name: '到达时段' } };
  const first = Object.freeze({ 出发时段: '2026-12-14 上午', 到达时段: '2026-12-15 下午' });
  const second = Object.freeze({ 出发时段: '2026-12-15 下午', 到达时段: '2026-12-16 下午' });
  const same = tripTimingReminders(suite, Object.freeze([first, second]));
  assert.equal(same[0].index, 1);
  assert.equal(same[0].title, '两段行程使用了同一时段');
  assert.match(same[0].detail, /2026-12-15 下午/);
  const overlapping = tripTimingReminders(suite, [first, { ...second, 出发时段: '2026-12-15 上午' }]);
  assert.match(overlapping[0].detail, /早于/);
  for (const start of ['2026-12-16 上午', '2026-12-17 上午', '2026-12-15', '', '2026-02-30 上午']) {
    assert.deepEqual(tripTimingReminders(suite, [first, { ...second, 出发时段: start }]), []);
  }
  assert.deepEqual(tripTimingReminders(suite, [first, {}, second]), []);
});

test('merchant trip forecasts use the employee’s template and cannot submit an itinerary preview', async () => {
  const bundle = join(directory, 'application-trip-preview.mjs');
  await build({ entryPoints: ['src/application.ts'], outfile: bundle, bundle: true, format: 'esm', platform: 'node' });
  const { makeApplications } = await import(pathToFileURL(bundle).href);
  const field = (componentName, bizAlias, label, props = {}) => ({ componentName, props: { id: bizAlias, bizAlias, label, ...props } });
  const code = 'PROC-trip';
  const schema = [
    field('DDSelectField', 'mode', '交通工具', { required: true, options: ['飞机', '火车'] }),
    {
      ...field('DDBizSuite', 'tripSuite', '商旅出差', { bizType: 'alitrip.business', unit: 'halfDay',
        childFieldVisible: { partner: false, invoiceTitle: false, costCenter: false } }),
      children: [
        field('TextField', 'reason', '出差事由'),
        { ...field('TableField', 'itinerary', '行程'), children: [
          field('DDSelectField', 'vehicle', '交通工具'), field('DDSelectField', 'singleOrReturn', '单程往返'),
          field('TextField', 'departure', '出发城市'), field('TextField', 'arrival', '目的城市'),
          field('DDDateField', 'startTime', '开始时间', { format: 'yyyy-MM-dd A' }),
          field('DDDateField', 'endTime', '结束时间', { format: 'yyyy-MM-dd A' }), field('NumberField', 'duration', '时长'),
        ] },
        field('NumberField', 'days', '出差天数'), field('TextareaField', 'memo', '出差备注'),
        field('DDSelectField', 'costCenter', '成本中心'), field('DDSelectField', 'invoiceTitle', '发票抬头'),
        field('InnerContactField', 'partner', '同行人'),
      ],
    },
  ];
  let responseUser = 'employee';
  const target = 'https://aflow.dingtalk.com/dingtalk/mobile/homepage.htm?appUuid=org&corpid=org#/custom?pcredirect=self&processCode=' + code;
  const link = (url) => 'dingtalk://dingtalkclient/action/openapp?corpid=org&redirect_url=' + encodeURIComponent(url);
  let submitUrl = link(target);
  const durations = [];
  const app = makeApplications({
    async account() { return { authenticated: true, corp_id: 'org', user_id: 'employee' }; },
    async forms() { return { result: { hasMore: false, processCodeList: [{ processCode: code, processName: '出差申请' }] } }; },
    async self() { return [{ corpId: 'org', userId: 'employee', orgUserName: '员工', depts: [{ deptId: 42, deptName: '产品部' }] }]; },
    async schema() { return { result: { processCode: code, content: schema } }; },
    async attendanceForms(profile, type) {
      assert.equal(profile, 'org:employee');
      assert.equal(type, 'out');
      return { data: { templates: [{ processCode: code, formName: '出差申请', submitUrl }] } };
    },
    async calculateAttendanceDuration(profile, args) {
      assert.equal(profile, 'org:employee');
      assert.deepEqual(args.slice(0, 6), ['--biz-type', '2', '--approve-biz-type', 'alitrip.business', '--duration-mode', '2']);
      const amount = args[9] === '2026-12-15' ? 2 : 1;
      durations.push(amount);
      return { data: { value: { durationInDay: amount } } };
    },
    async forecast(profile, request) {
      assert.equal(profile, 'org:employee');
      assert.equal(request.deptId, 42);
      assert.equal(request.processCode, code);
      const values = request.formComponentValues;
      assert.deepEqual(values.map(({ name }) => name), ['交通工具', '出差事由', '行程', '出差天数']);
      assert.equal(values.find(({ id }) => id === 'days').value, 2);
      const table = JSON.parse(values.find(({ id }) => id === 'itinerary').value);
      assert.deepEqual(table[0].rowValue.map(({ key }) => key),
        ['vehicle', 'singleOrReturn', 'departure', 'arrival', 'startTime', 'endTime', 'duration']);
      assert.equal(table[1].rowValue.find(({ key }) => key === 'arrival').value, '南京');
      assert.equal(table[0].rowValue.find(({ key }) => key === 'duration').value, 2);
      return { result: { userId: responseUser, processCode: code, forecastSuccess: true, workflowActivityRuleVOs: [
        { activityType: 'target_label', activityName: '部门主管审批', workflowActor: { actorType: 'approver' },
          activityActioners: [{ name: '审批人甲', emplId: 'manager' }] },
      ] } };
    },
    async create() { assert.fail('商旅行程预览不能写入审批'); },
  }, () => {});
  const leg = { 交通工具: '飞机', 单程往返: '单程', 出发城市: '深圳', 目的城市: '上海',
    开始时间: '2026-12-14 上午', 结束时间: '2026-12-15 下午' };
  const values = { 交通工具: '飞机', 出差事由: '商旅联调', 行程: [leg, {
    ...leg, 交通工具: '火车', 出发城市: '上海', 目的城市: '南京', 结束时间: '2026-12-14 下午',
  }] };
  const draft = await app.prepare(code, {}, '');
  const invalid = { ...values, 行程: [{ ...leg, 开始时间: '2026-12-16 上午' }] };
  await assert.rejects(app.preview(draft.ref, 0, invalid, '42', {}), /第 1 段行程/);
  assert.equal(durations.length, 0);
  const checked = await app.preview(draft.ref, 0, values, '42', {});
  assert.deepEqual(checked.tripReview, { field: '行程', days: 2, durations: [2, 1] });
  for (const bad of [target.replace('appUuid=org', 'appUuid=other'), target.replace('corpid=org','corpid=other'),
      target.replace(code,'PROC-other'), target.replace('aflow.dingtalk.com','example.org'), target + '&processCode=' + code]) {
    submitUrl = link(bad);
    await assert.rejects(app.nativeForm(draft.ref, checked.revision), /商旅模板/);
  }
  submitUrl = link(target);
  const opened = await app.nativeForm(draft.ref, checked.revision);
  assert.equal(opened.url, 'https://aflow.dingtalk.com/dingtalk/pc/query/pchomepage.htm?corpid=org#/custom/?processCode=PROC-trip&selectKey=');
  assert.equal(opened.paused.phase, 'external');
  assert.deepEqual(opened.paused.tripReview, checked.tripReview);
  await assert.rejects(app.preview(draft.ref, opened.paused.revision, values, '42', {}), /申请状态/);
  assert.deepEqual(checked.review.lines, ['部门主管审批 · 审批人甲']);
  assert.deepEqual(durations, [2, 1]);
  await assert.rejects(app.confirm(draft.ref, checked.revision), /申请状态/);
  responseUser = 'another-employee';
  const resumed = await app.resume(draft.ref, opened.paused.revision);
  assert.equal(resumed.tripReview, undefined);
  const mismatched = await app.preview(draft.ref, resumed.revision, values, '42', {});
  assert.equal(mismatched.review, undefined);
  assert.match(mismatched.message, /审批路径尚未核对/);
  await app.cancel(draft.ref, mismatched.revision);
});

test('daily workbench shares OA identity, isolates events and refreshes approvals even without mail', async (t) => {
  const bundle = join(directory, 'daily.mjs');
  await build({ stdin: { contents: `export { workstudio } from './src/merge-engine.ts';
    export { DingTalkReader } from './src/dws.ts';
    export { DwsClient } from './src/ledger/dws.ts';
    export { todayFlows } from './src/ledger/brief.ts';
    export { resolveConfig } from './src/ledger/types.ts';`, resolveDir: process.cwd() },
    outfile: bundle, bundle: true, format: 'esm', platform: 'node' });
  const { workstudio, DingTalkReader, DwsClient, todayFlows, resolveConfig } = await import(pathToFileURL(bundle).href);
  const dataDir = join(directory, 'daily');
  const settings = { briefEnabled: false, dingtalkCalendar: false, attendeeNotifyEnabled: true };
  const runtime = { dataDir, events: { emit() {} }, log: { info() {}, warn() {}, error() {} },
    settings: { get: (key, fallback) => settings[key] ?? fallback, watch() {} } };
  const ctx = { log: runtime.log, settings: { get: () => settings }, access: { async ls() { throw Error('offline'); } } };
  const run = (name, args = {}) => workstudio.commands['dingtalk-oa.' + name].run(args, ctx);
  for (const name of ['dws.login', 'dws.cancelLogin', 'dws.setPath']) assert.ok(!workstudio.commands['dingtalk-oa.' + name]);
  const listeners = [];
  const sent = [];
  let corp = 'first';
  let pending = true;
  let calendar;
  const order = { processInstanceId: 'order', title: '采购申请', status: 'RUNNING', taskId: '1' };
  DingTalkReader.prototype.runtime = async () => 'shared-runtime';
  DingTalkReader.prototype.json = async ([group, action, name]) => {
    if (group === 'auth') {
      assert.equal(action, 'status');
      return { authenticated: true, corp_id: corp, user_id: 'same', user_name: '员工', corp_name: corp };
    }
    if (group === 'profile' && action === 'list') return { profiles: [{ profile: 'first:same' }, { profile: 'second:same' }] };
    if (group === 'profile' && action === 'switch') { corp = name.split(':')[0]; return {}; }
    if (name === 'detail') return { result: { ...order, tasks: [] } };
    return { result: { values: name === 'list-pending' && pending ? [order] : [], hasMore: false } };
  };
  DwsClient.prototype.startListener = function (handlers) {
    assert.equal(this.binary, 'shared-runtime');
    for (const dir of ['config', 'cache', 'keychain']) {
      assert.equal(this.env['DWS_' + dir.toUpperCase() + '_DIR'], join(dataDir, 'dws', dir));
    }
    const handle = { handlers, profile: this.account.profile, stop() { this.stopped = true; } };
    listeners.push(handle);
    return handle;
  };
  DwsClient.prototype.contact = async () => ({ result: [{orgEmployeeModel:{orgTitle:'项目经理',userId:'same'}}] });
  DwsClient.prototype.calendarWeek = async () => calendar ?? { ok: true, events: [], error: '' };
  DwsClient.prototype.sendSelf = async function () { sent.push(this.account.profile); return { ok: true }; };
  const todos = [];
  DwsClient.prototype.createTodo = async function (id, title, due) {
    todos.push([this.account.profile, id, title, due]);
    return { ok: true };
  };
  const vault = new Map();
  runtime.secrets = { availability: () => ({ available: true }),
    get: async key => vault.get(key), set: async (key, value) => vault.set(key, value) };
  await workstudio.lifecycle.activate(runtime);
  t.after(() => workstudio.lifecycle.deactivate(runtime));
  const status = await run('status');
  assert.equal(status.dingtalk.profile, '员工 · first');
  assert.equal(status.config.attendeeNotifyEnabled, false);
  assert.equal(resolveConfig({ ...settings, attendeeNotifyProfile: 'first:same' }, 'first:same').attendeeNotifyEnabled, true);
  assert.equal(resolveConfig({ ...settings, attendeeNotifyProfile: 'first:same' }, 'second:same').attendeeNotifyEnabled, false);
  const event = (index, content) => listeners[index].handlers.event({ message_id: 'shared', content });
  event(0, '组织一');
  await run('note.add', { text: '本地便签' });
  assert.deepEqual((await run('today', { localOnly: true })).notes, [{ text: '本地便签', done: false }]);
  await run('note.toggleManual', { text: '本地便签', done: true });
  assert.equal((await run('today', { localOnly: true })).notes[0].done, true);
  const originalRead = DingTalkReader.prototype.json;
  let assigned = true;
  let deleted = false;
  const nativeReads = [];
  DingTalkReader.prototype.json = async (args, write) => {
    if (args[0] !== 'todo') return originalRead(args);
    nativeReads.push(args);
    const rows = [{ taskId: '81', subject: '本人工作提醒', finalStatusStage: 0 },
      { taskId: '83', subject: '个人绩效指标确认', finalStatusStage: 0 },
      { taskId: '82', subject: '采购申请', finalStatusStage: 0, dueTime: 1234567890000 }];
    if (args[1] === '+get-my-tasks') {
      const todos = assigned ? rows.filter(row => row.taskId !== '81' || !deleted) : [];
      return { ok: true, data: { complete: true, count: todos.length, todos } };
    }
    if (args[2] === 'delete') {
      assert.deepEqual(args, ['todo', 'task', 'delete', '--task-id', '81', '--yes', '--profile', 'first:same']);
      assert.equal(write, true);
      deleted = true;
      return { success: true, result: true };
    }
    const row = rows.find(row => row.taskId === args[args.indexOf('--task-id') + 1]);
    const target = 'https://aflow.dingtalk.com/dingtalk/pc/query/pchomepage.htm?corpid=first&procInstId=order';
    return { success: true, result: { todoDetailModel: { ...row, isDone: false, orgId: 11, tenantId: '11', tenantType: 'org',
      ...(row.taskId === '81' ? { creatorId: '101', executorIds: ['101'], participantIds: ['101'] } : {}),
      bizTag: row.taskId === '83' ? 'todo_open_suite0vlzk2isjaykbwrj' : 'oa',
      detailUrl: row.taskId === '82' ? { pcUrl: 'dingtalk://dingtalkclient/page/link?url=' + encodeURIComponent(target) } : {} } } };
  };
  const initial = await run('today');
  assert.doesNotMatch(initial.text, /本地便签|本人工作提醒/);
  assert.equal(initial.brief.native.items.length, 2);
  assert.equal(initial.brief.flows.pending[0].dueAt, 1234567890000);
  const counts = { approval: 1, assessment: 1, finance: 0, attendance: 0, other: 1, overdue: 1, today: 0 };
  assert.deepEqual(initial.brief.native.counts, counts);
  assert.deepEqual(await run('todoSummary'), { state: 'ready', counts });
  assert.equal(workstudio.commands['dingtalk-oa.todoSummary'].expose.agent, false);
  const reminder = initial.brief.native.items.find(row => row.category === 'other');
  const assessment = initial.brief.native.items.find(row => row.category === 'assessment');
  assert.equal(assessment.stage, '指标确认');
  assert.equal(reminder.category, 'other');
  assert.doesNotMatch(initial.text, /个人绩效指标确认/);
  for (const name of ['assessmentReview','saveAssessmentDraft','connectPerformance','disconnectPerformance',
    'assessmentStatus','startAssessment','assessmentFocus','requestAssessment','assessmentStep','assessmentProposal']) {
    assert.equal(workstudio.commands['dingtalk-oa.'+name].expose.agent, false);
  }
  await assert.rejects(run('prepareNativeTodoDelete', { key: assessment.key }));
  assert.equal((await run('nativeTodos')).items.length, 3);
  assert.ok(nativeReads.every(args => args.at(-1) === 'first:same' && !args.includes('--query-all')));
  assert.deepEqual(nativeReads[0], ['todo', '+get-my-tasks', '--status', 'false', '--role-types', 'executor',
    '--all', '--max-pages', '40', '--profile', 'first:same']);
  assert.ok(nativeReads.filter(args => args[1] === 'task').every(args => args[2] === 'get'));
  assert.equal(workstudio.commands['dingtalk-oa.openNativeTodo'].expose.agent, false);
  assert.equal(workstudio.commands['dingtalk-oa.nativeTodos'].expose.agent, false);
  assigned = false;
  assert.deepEqual((await run('nativeTodos')).items, []);
  await assert.rejects(run('openNativeTodo', { key: reminder.key }), /执行人/);
  assigned = true;
  assert.equal(initial.brief.flows.pending[0].ref, ref('order'));
  assert.match(initial.text, /采购申请/);
  assert.equal(initial.brief.mentions[0].title, '组织一');
  const original = initial.brief.mentions[0].id;
  assert.equal((await run('workspaceRows')).preferences.role,'project');
  for(const cmd of ['workspaceRows','dailyContext','dailyPreferences','sharePreview','sendPreview','inboxNotices'])
    assert.equal(workstudio.commands['dingtalk-oa.'+cmd].expose.agent,false);
  const prefs = await run('dailyPreferences',{profile:'first:same',role:'finance',fold:false});
  assert.equal(prefs.role,'finance');
  assert.equal(prefs.fold,false);
  const shared = await run('sharePreview');
  assert.doesNotMatch(shared.text,/组织一|本人工作提醒|本地便签/);
  pending = false;
  const synced = await run('sync');
  assert.match(synced.errors[0], /offline/);
  assert.equal(synced.calendar.ok, true);
  assert.deepEqual(synced.flows.pending, []);
  assert.equal(synced.native.items.length, 3);
  assert.doesNotMatch((await run('note.today')).markdown, /本人工作提醒/);
  let finish;
  calendar = new Promise((resolve) => { finish = resolve; });
  const oldDelete = await run('prepareNativeTodoDelete', { key: reminder.key });
  const oldSync = run('dws.sync');
  await setImmediate();
  await run('switchProfile', { profile: 'second:same' });
  assert.equal((await run('dws.status')).profile, '员工 · second');
  assert.equal(listeners[0].stopped, true);
  assert.equal((await run('workspaceRows')).preferences.choice,'auto');
  await assert.rejects(run('sendPreview',{token:shared.token}),/预览已过期|账号已切换/);
  await assert.rejects(run('dailyPreferences',{profile:'first:same',role:'project',fold:true}),/账号已切换/);
  await assert.rejects(run('openNativeTodo', { key: reminder.key }), /执行人/);
  assert.notEqual((await run('nativeTodos')).items[0].key, reminder.key);
  await assert.rejects(run('confirmNativeTodoDelete', { key: reminder.key, ...oldDelete }), /失效/);
  assert.equal(deleted, false);
  event(0, '延迟的消息');
  listeners[0].handlers.exit(1, 'old');
  finish({ ok: true, events: [{ eventId: 'old', title: '旧会议', startAt: new Date().toISOString() }] });
  assert.equal((await oldSync).ok, false);
  assert.equal((await run('tasks.list')).tasks.length, 0);
  assert.equal((await run('tasks.list')).counts.open, 0);
  await assert.rejects(run('tasks.setStatus', { id: original, status: 'done' }), /任务不存在/);
  event(1, '组织二');
  assert.equal((await run('tasks.list')).tasks[0].title, '组织二');
  assert.doesNotMatch((await run('note.today')).markdown, /组织一|旧会议/);
  assert.equal((await run('notify.test')).channel, 'todo');
  assert.deepEqual(todos.shift().slice(0, 2), ['second:same', 'same']);
  const robot = { profile: 'second:same', enabled: true, appKey: 'demo', agentId: '32', appSecret: 'test-only-secret' };
  await assert.rejects(run('notify.configure', { ...robot, profile: 'first:same' }), /当前钉钉账号/);
  await assert.rejects(run('notify.configure', { ...robot, dingRobotCode:'invalid code' }), /催办机器人/);
  await run('notify.configure', { ...robot, dingRobotCode:'test-robot' });
  await run('notify.configure', robot);
  const saved = await run('status');
  assert.equal(saved.config.workNotifyHasSecret, true);
  assert.equal(saved.config.dingRobotCode, 'test-robot');
  assert.doesNotMatch(JSON.stringify([saved, settings]), /test-only-secret/);
  await assert.rejects(run('notify.configure', { ...robot, appKey: 'other', appSecret: '' }), /重新填写/);
  const cards = [];
  let rejectCard = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.includes('/gettoken?')) return Response.json({ errcode: 0, access_token: 'mock' });
    cards.push(JSON.parse(options.body));
    return Response.json({ errcode: rejectCard ? 40014 : 0, task_id: 23 });
  });
  assert.equal((await run('notify.test')).channel, 'work');
  assert.equal(cards[0].userid_list, 'same');
  assert.equal(todos.length, 0);
  rejectCard = true;
  settings.attendeeNotifyProfile = 'second:same';
  const due = new Date(Date.now() + 120000).toISOString();
  calendar = { ok: true, events: [{ eventId: 'meeting', title: '测试会议', startAt: due }], error: '' };
  DwsClient.prototype.attendees = async () => ({ ok: true, list: [
    { userId: 'same' }, { userId: 'host' }, { userId: 'skip', status: 'DECLINED' },
    { userId: 'invitee' }, { userId: 'invitee' },
  ] });
  DwsClient.prototype.eventOrganizer = async () => ({ userId: 'host' });
  await run('dws.sync');
  await setImmediate();
  assert.deepEqual(todos.map(item => item[1]).sort(), ['invitee', 'same']);
  assert.ok(todos.every(item => item[0] === 'second:same' && item[3] === due));
  assert.deepEqual(cards.slice(1).map(item => item.userid_list).sort(), ['invitee', 'same', 'same']);
  // @我 推送与会议邀请都走单聊回退：first 期间 1 条 @我，second 期间 @我 + 会议邀请 2 条。
  assert.deepEqual([...sent].sort(), ['first:same', 'second:same', 'second:same']);
  calendar = null;
  await run('switchProfile', { profile: 'first:same' });
  await run('dws.status');
  assert.equal((await run('tasks.list')).tasks[0].id, original);

  assert.equal((await run('status')).config.workNotifyEnabled, false);
  assert.equal((await run('status')).config.dingRobotCode, '');
  assert.equal((await run('notify.test')).channel, 'todo');
  assert.equal(todos.at(-1)[0], 'first:same');
  // 真实过期场景中，本地快照仍会报告 authenticated=true。
  const { reauthorizationRequired } = await import('../src/dingtalk-read-status.ts');
  const originalJson = DingTalkReader.prototype.json;
  DingTalkReader.prototype.json = async (args) => {
    if (args[2] === 'list-pending') throw Error(reauthorizationRequired);
    return originalJson(args);
  };
  calendar = { ok: true, events: [], error: '' };
  const expired = await run('sync');
  assert.equal(expired.flows.warning, reauthorizationRequired);
  assert.deepEqual(expired.native.items, []);
  assert.deepEqual(await run('todoSummary'), { state: 'disconnected' });
  assert.deepEqual((await run('nativeTodos')).items, []);
  assert.equal((await run('status')).dingtalk.authorized, false);
  assert.equal((await run('dws.status')).message, reauthorizationRequired);
  assert.equal(listeners.at(-1).stopped, true);
  assert.equal((await run('brief.send')).sent, false);
  // 通知只随当前账号（second），切换后不回补已发记录。
  assert.deepEqual([...sent].sort(), ['first:same', 'second:same', 'second:same']);
  DingTalkReader.prototype.json = originalJson;
  await run('switchProfile', { profile: 'first:same' });
  assert.equal((await run('status')).dingtalk.authorized, true);
  assert.equal((await run('tasks.list')).tasks[0].id, original);

  for (const action of ['prepareNativeTodoDelete', 'confirmNativeTodoDelete']) {
    assert.equal(workstudio.commands['dingtalk-oa.' + action].expose.agent, false);
  }
  const visible = await run('nativeTodos');
  assert.deepEqual(visible.items.filter(row => row.canDelete).map(row => row.key), [reminder.key]);
  assert.ok(nativeReads.some(args => args.includes('creator')));
  const preview = await run('prepareNativeTodoDelete', { key: reminder.key });
  assert.equal(preview.account, '员工 · first');
  assert.equal(deleted, false);
  const confirm = () => run('confirmNativeTodoDelete', { key: reminder.key, confirmationSecret: preview.confirmationSecret });
  assert.deepEqual(await confirm(), { deleted: true });
  await assert.rejects(confirm(), /失效/);
  assert.equal(nativeReads.filter(args => args[2] === 'delete').length, 1);
  assert.equal((await run('todoSummary')).counts.other, 0);
  assert.equal((await run('today')).brief.native.items.some(row => row.key === reminder.key), false);
  assert.deepEqual((await run('nativeTodos')).items.map(r=>r.category).sort(), ['approval','assessment']);

  const day = 86400000;
  const row = (id, wait, status = 'RUNNING') => ({ ref: ref(id), title: id, status,
    progress: { readAt: 3 * day, steps: [{ beganAt: 3 * day - wait }] } });
  const flows = todayFlows({ pending: { rows: [row('mine', 2 * day)] }, started: { rows: [
    row('mine', 2 * day), row('waiting', day + 1), row('boundary', day), row('done', 2 * day, 'COMPLETED'),
    { title: 'unknown', status: 'RUNNING', submittedAt: 1 },
  ], unmeasured: 1 } });
  assert.deepEqual(flows.followUp.map((item) => item.title), ['waiting']);
  assert.match(flows.warning, /等待时间/);
});

function applicationFixture(items) {
  const code = 'PROC-check';
  const writes = [];
  const client = {
    async account() { return { authenticated: true, corp_id: 'org', user_id: 'employee' }; },
    async forms() { return { result: { hasMore: false, processCodeList: [{ processCode: code, processName: '核验申请' }] } }; },
    async self() { return [{ corpId: 'org', userId: 'employee', orgUserName: '员工', depts: [{ deptId: 42, deptName: '产品部' }] }]; },
    async schema() { return { result: { processCode: code, content: items } }; },
    async forecast(profile, request) {
      assert.equal(profile, 'org:employee');
      return { result: { userId: 'employee', processCode: request.processCode, forecastSuccess: true,
        workflowActivityRuleVOs: [{ activityName: '主管', activityType: 'approver', activityActioners: [{ userId: 'manager', name: '主管' }] }] } };
    },
    async instance(_, id) { return { result: { processInstanceId: id, processCode: code } }; },
    async create(profile, request) { writes.push({ profile, request }); return { success: true, result: 'submitted' }; },
  };
  return { client, code, writes };
}

test('related approvals require employee visibility in every row before forecast and again before submission', async () => {
  const relation = { componentName: 'RelateField', props: { label: '原单', required: true } };
  const { client, code, writes } = applicationFixture([relation,
    { componentName: 'TableField', props: { label: '明细', required: true }, children: [relation] }]);
  let allowed = ['own'];
  let forecasts = 0;
  const forecast = client.forecast;
  client.forecast = (...args) => { forecasts++; return forecast(...args); };
  client.detail = (id, profile) => client.instance(profile, id);
  client.list = async (source, query, page, until, options) => {
    assert.equal(options.profile, 'org:employee');
    if (source === 'list-cc' && allowed === null) throw Error('offline');
    return { result: { values: source === 'list-cc' ? allowed.map(processInstanceId => ({ processInstanceId })) : [], hasMore: false } };
  };
  const app = makeApplications(client, () => {});
  const values = { 原单: 'own', 明细: [{ 原单: 'other' }] };
  const draft = await app.prepare(code, values, '');
  await assert.rejects(app.preview(draft.ref, 0, values, '42', {}), /无权查看/);
  allowed = null;
  await assert.rejects(app.preview(draft.ref, 0, values, '42', {}), /无法核验/);
  assert.equal(forecasts, 0);
  allowed = ['own', 'other'];
  const ready = await app.preview(draft.ref, 0, values, '42', {});
  assert.equal(ready.phase, 'ready');
  allowed = ['own'];
  const denied = await app.confirm(draft.ref, ready.revision);
  assert.equal(denied.phase, 'editing');
  assert.match(denied.message, /无权查看/);
  assert.equal(forecasts, 1);
  assert.equal(writes.length, 0);
  await app.cancel(draft.ref, denied.revision);
});

test('approval submission rejects revoked template access and changed forecast identity', async () => {
  const { client, code, writes } = applicationFixture([{ componentName: 'TextField', props: { label: '事由' } }]);
  const app = makeApplications(client, () => {});
  const draft = await app.prepare(code, {}, '');
  const forecast = client.forecast;
  client.forecast = async (...args) => {
    const response = await forecast(...args);
    response.result.userId = 'someone-else';
    return response;
  };
  await assert.rejects(app.preview(draft.ref, 0, {}, '42', {}), /账号|发起人/);
  client.forecast = forecast;
  const ready = await app.preview(draft.ref, 0, {}, '42', {});
  client.forms = async () => ({ result: { processCodeList: [], hasMore: false } });
  const denied = await app.confirm(draft.ref, ready.revision);
  assert.equal(denied.phase, 'editing');
  assert.match(denied.message, /发起列表|无权发起/);
  assert.deepEqual(writes, []);
  await app.cancel(draft.ref, denied.revision);
});

test('repeated money and upload labels keep separate control IDs through confirmation', async () => {
  const items = ['cash1', 'cash2', 'file1', 'file2'].map(id => ({ componentName: id.startsWith('cash') ? 'MoneyField' : 'DDAttachment',
    props: { id, label: id.startsWith('cash') ? '现汇金额' : '附件', required: id.startsWith('cash') } }));
  const { client, code, writes } = applicationFixture(items);
  const tempDir = await mkdtemp(join(directory, 'same-label-'));
  const app = makeApplications(client, () => {}, {
    tempDir, async upload(profile, type, path, name) {
      assert.equal(profile, 'org:employee');
      return { data: { spaceId: 'space', fileId: 'receipt', fileName: name, fileSize: '7', fileType: 'pdf' } };
    },
  });
  const form = await app.form(code);
  const [a, b, fileA, fileB] = form.fields.map(f => f.name);
  assert.equal(new Set([a,b,fileA,fileB]).size, 4);
  await assert.rejects(app.prepare(code, { 现汇金额: '1' }, ''), /模板没有/);
  const draft = await app.prepare(code, { [a]: '1.00', [b]: '25.72' }, '', undefined,
    { refs: ['资料.pdf'], read: async () => Buffer.from('fixture') });
  const pending = await app.view(draft.ref);
  const [id] = pending.pendingFileIds;
  assert.deepEqual(pending.fileTargets[id], [fileA, fileB]);
  await app.moveFile(draft.ref, 0, id, fileB);
  const { values } = await app.view(draft.ref);
  const ready = await app.preview(draft.ref, 0, values, '42', {});
  assert.equal((await app.confirm(draft.ref, ready.revision)).phase, 'submitted');
  const rows = writes[0].request.formComponentValues;
  assert.deepEqual(rows.slice(0, 2), [{ id: 'cash1', name: '现汇金额', value: '1.00' }, { id: 'cash2', name: '现汇金额', value: '25.72' }]);
  assert.equal(rows.length, 3);
  assert.equal(rows[2].id, 'file2');
  assert.equal(rows[2].name, '附件');
  assert.equal(JSON.parse(rows[2].value)[0].fileName, '资料.pdf');
  items[1].props.id = items[0].props.id;
  const broken = await app.form(code);
  assert.ok(broken.fields.slice(0,2).every(field => field.input === 'unavailable'));
});

test('native contracts use the current employee catalog and a matching corporate link only', async () => {
  const { client, code, writes } = applicationFixture([
    { componentName: 'TextField', props: { label: '事由' } },
    { componentName: 'DDBizSuite', props: { bizType: 'open.com.dd.suite.seal' } },
  ]);
  const url = 'https://aflow.dingtalk.com/dingtalk/pc/query/pchomepage.htm?corpid=org#/custom/?processCode=PROC-check&selectKey=';
  let pcUrl = url;
  client.contractForms = async profile => {
    assert.equal(profile, 'org:employee');
    return { result: [{ processCode: code, pcUrl }] };
  };
  const app = makeApplications(client, () => {});
  const draft = await app.prepare(code, { 事由: '私有草稿' }, '');
  const opened = await app.nativeForm(draft.ref, 0);
  assert.equal(opened.url, url);
  assert.equal(opened.paused.phase, 'external');
  const resumed = await app.resume(draft.ref, opened.paused.revision);
  await assert.rejects(app.preview(draft.ref, resumed.revision, {}, '42', {}), /必填字段/);
  for (const bad of [url.replace('org', 'other'), url.replace('aflow.dingtalk.com', 'example.org'), url.replace(code, 'PROC-other')]) {
    pcUrl = bad;
    await assert.rejects(app.nativeForm(draft.ref, resumed.revision), /核对权限/);
  }
  pcUrl = url;
  const account = client.account;
  client.account = async () => ({ ...await account(), corp_id: 'other' });
  await assert.rejects(app.nativeForm(draft.ref, resumed.revision), /账号已切换/);
  client.account = account;
  client.forms = async () => ({ result: { hasMore: false, processCodeList: [] } });
  await assert.rejects(app.nativeForm(draft.ref, resumed.revision), /发起权限/);
  assert.deepEqual(writes, []);
  await app.cancel(draft.ref, resumed.revision);
});

test('draft submission stops when employee identity changes during verification', async () => {
  const { client, code, writes } = applicationFixture([{ componentName: 'TextField', props: { label: '事项' } }]);
  const app = makeApplications(client, () => {});
  const draft = await app.prepare(code, {}, '');
  const ready = await app.preview(draft.ref, 0, {}, '42', {});
  const forecast = client.forecast;
  const account = client.account;
  client.forecast = async (...args) => {
    client.account = async () => ({ ...await account(), corp_id: 'another-org' });
    return forecast(...args);
  };
  const failed = await app.confirm(draft.ref, ready.revision);
  assert.equal(failed.phase, 'editing');
  assert.match(failed.message, /账号已切换/);
  assert.equal(writes.length, 0);
  await app.clearDrafts();
});

test('opening a form after a list read always checks current access', async () => {
  const { client, code } = applicationFixture([{ componentName: 'TextField', props: { label: '业务' } }]);
  const app = makeApplications(client, () => {});
  assert.equal((await app.list('')).templates.length, 1);
  await app.form(code);
  client.forms = async () => ({ result: { processCodeList: [], hasMore: false } });
  await assert.rejects(app.form(code), /发起权限/);
  await assert.rejects(app.prepare(code, {}, ''), /发起权限/);
  assert.equal((await app.list('')).templates.length, 0);
});

test('opening an optional native control pauses editing or ready drafts until explicit recheck', async () => {
  const { client, code, writes } = applicationFixture([
    { componentName: 'TextField', props: { label: '事由' } },
    { componentName: 'CustomField', props: { label: '补充' } },
  ]);
  const app = makeApplications(client, () => {});
  const values = { 事由: '草稿' };
  const { ref } = await app.prepare(code, values, '');
  const first = await app.nativeForm(ref, 0);
  assert.equal(first.paused.phase, 'external');
  await assert.rejects(app.preview(ref, first.paused.revision, values, '42', {}), /状态已更新/);
  const editing = await app.resume(ref, first.paused.revision);
  const ready = await app.preview(ref, editing.revision, values, '42', {});
  assert.equal(ready.phase, 'ready');
  const { paused, url } = await app.nativeForm(ref, ready.revision);
  assert.equal(paused.phase, 'external');
  assert.equal(decodeURI(url).includes('草稿'), false);
  await assert.rejects(app.confirm(ref, ready.revision), /状态已更新/);
  await assert.rejects(app.confirm(ref, paused.revision), /状态已更新/);
  const restored = await app.resume(ref, paused.revision);
  assert.equal(restored.phase, 'editing');
  assert.deepEqual(restored.values, values);
  await assert.rejects(app.confirm(ref, restored.revision), /状态已更新/);
  assert.equal((await app.preview(ref, restored.revision, values, '42', {})).phase, 'ready');
  assert.equal(writes.length, 0);
  await app.clearDrafts();
});

test('employee picker distinguishes the applicant from namesakes, pins staff identity and rechecks departments', async () => {
  const { client, code, writes } = applicationFixture([
    { componentName: 'InnerContactField', props: { label: '申请人', required: true } },
    { componentName: 'InnerContactField', props: { label: '联系人', required: true } },
  ]);
  let department = '业务部';
  client.searchPerson = async (profile, name, dimension) => {
    assert.equal(profile, 'org:employee');
    assert.equal(dimension, 'name,department');
    return { result: ['employee', 'namesake', 'outsider'].map(staffId => ({ title: '员工', meta: { staffId } })) };
  };
  client.person = async (profile, ids) => {
    assert.equal(profile, 'org:employee');
    return ids.split(',').map(orgUserId => ({ orgUserId, orgUserName: '员工', orgId: 'org',
      corpId: orgUserId === 'outsider' ? 'other' : 'org', depts: [{ deptName: orgUserId === 'employee' ? '产品部' : department }] }));
  };
  client.forecast = async () => ({ result: { forecastSuccess: true, workflowActivityRuleVOs: [
    { activityName: '复核', targetSelect: true, workflowActor: { actorKey: 'approve', actorType: 'approver' } },
    { activityName: '抄送', targetSelect: true, workflowActor: { actorKey: 'cc', actorType: 'notifier' } },
  ] } });
  const app = makeApplications(client, () => {});
  const { ref } = await app.prepare(code, {}, '');
  assert.deepEqual((await app.view(ref)).values.申请人, ['本人']);
  await assert.rejects(app.preview(ref, 0, { 申请人: ['我'], 联系人: ['员工'] }, '42', {}), /同名/);
  const { choices } = await app.lookup(ref, 'person', '业务');
  assert.equal(choices.length, 2);
  const value = choices.find(item => item.label.includes('业务部')).value;
  const values = { 申请人: ['我'], 联系人: [value] };
  const other = await app.prepare(code, {}, '');
  await assert.rejects(app.preview(other.ref, 0, values, '42', {}), /选人/);
  const bad = await app.preview(ref, 0, values, '42', { approve: ['员工'], cc: ['我'] });
  assert.equal(bad.phase, 'editing');
  assert.match(bad.message, /同名/);
  const people = { approve: [value], cc: ['本人'] };
  const ready = await app.preview(ref, bad.revision, values, '42', people);
  assert.equal(ready.phase, 'ready');
  department = '其他部';
  const changed = await app.confirm(ref, ready.revision);
  assert.match(changed.message, /人员或部门已变化/);
  assert.equal(writes.length, 0);
  department = '业务部';
  const reviewed = await app.preview(ref, changed.revision, values, '42', people);
  await app.confirm(ref, reviewed.revision);
  assert.deepEqual(writes[0].request.formComponentValues.map(item => JSON.parse(item.value)), [['employee'], ['namesake']]);
  assert.deepEqual(writes[0].request.targetSelectActioners.map(item => item.actionerStaffIds), [['namesake'], ['employee']]);
  await app.clearDrafts();
});

test('related picker only returns distinct top-level employee rows and rejects account switches', async () => {
  const { client, code } = applicationFixture([{ componentName: 'RelateField', props: { label: '关联' } }]);
  const app = makeApplications(client, () => {});
  const { ref } = await app.prepare(code, {}, '');
  const calls = [];
  client.list = async (source, query, page, until, options) => {
    calls.push([source, query, page, options.profile]);
    if (source === 'list-cc') throw Error('unavailable');
    return { result: { values: [{ processInstanceId: 'own', title: '审批', child: { processInstanceId: 'hidden' } }] } };
  };
  const page = await app.lookup(ref, 'related', '审批');
  assert.deepEqual(page.choices.map(item => item.value), ['own']);
  assert.match(page.message, /部分/);
  assert.equal(calls.length, 4);
  assert(calls.every(([, query, index, profile]) => query === '审批' && index === 1 && profile === 'org:employee'));
  client.list = async () => {
    client.account = async () => ({ authenticated: true, corp_id: 'other', user_id: 'employee' });
    return { result: { values: [] } };
  };
  await assert.rejects(app.lookup(ref, 'related', '审批'), /账号已切换/);
  await app.clearDrafts();
});

test('uncertain creation only reads recent employee submissions and never retries or infers success', async () => {
  for (const mode of ['candidate', 'empty', 'failure']) {
    const { client, code, writes } = applicationFixture([{ componentName: 'TextField', props: { label: '事项' } }]);
    let reads = 0;
    client.create = async () => { writes.push('attempt'); throw Error('timeout'); };
    client.list = async (source, query, page, until, options) => {
      reads++;
      assert.equal(source, 'list-submitted');
      assert.deepEqual(options, { profile: 'org:employee', processCode: code, originatorId: 'employee' });
      if (mode === 'failure') throw Error('offline');
      const row = { originatorId: 'employee', processInstanceId: 'recent', processCreateTime: Date.now(), title: '核验申请' };
      return { result: { values: mode === 'empty' ? [] : [row, { ...row, originatorId: 'other' },
        { ...row, processCreateTime: Date.now() - 86400000 }, { ...row, processCode: 'PROC-other' }] } };
    };
    const notifications = [];
    const app = makeApplications(client, item => notifications.push(item));
    const { ref } = await app.prepare(code, {}, '');
    const ready = await app.preview(ref, 0, {}, '42', {});
    const result = await app.confirm(ref, ready.revision);
    assert.equal(result.phase, 'uncertain');
    assert.equal(result.instance, undefined);
    assert.equal(reads, 1);
    assert.deepEqual(result.candidates?.map(item => item.id), mode === 'failure' ? undefined : mode === 'empty' ? [] : ['recent']);
    await assert.rejects(app.confirm(ref, result.revision), /状态已更新/);
    await assert.rejects(app.resume(ref, result.revision), /状态已更新/);
    assert.equal(writes.length, 1);
    assert.deepEqual(notifications, []);
    await app.clearDrafts();
  }
});

test('native preparation only describes visible material and never accepts a typed archive or signature', async () => {
  const field = (componentName, label, bizAlias, options) => ({ componentName, props: { label, bizAlias, ...options } });
  const suite = (bizType, children) => ({ componentName: 'DDBizSuite', props: { bizType, childFieldVisible: { supplier: false } }, children });
  const { client, code, writes } = applicationFixture([
    suite('dingtalk.businessFinance.payment', [
      field('MoneyField', '支付总额', 'paymentMoney', { required: true }),
      field('InvoiceField', '电子发票', 'electronicInvoice'), field('TextField', '供应商', 'supplier'),
      field('TextField', '内部值', 'token'), field('TextField', '内部值', 'paymentAccount', { hidden: true }),
    ]),
    suite('hrm.hire', [field('TextField', '手机号', 'mobileNumber'), field('DDDateField', '入职日期', 'entryDate')]),
    suite('hrm.termination', [field('DDDateField', '最后工作日', 'lastDay'), field('TextField', '原因', 'reasonmemo', { readOnly: true })]),
    suite('open.com.dd.suite.icontract', [field('DDSelectField', '签署方式', 'contract_sign_mode', { options: [{value:'线下'}] })]),
    field('FormRelateField', '关联供应商', '', { fields: [field('TextField', '供应商名称')], dataSource: { appUuid: 'private-app' } }),
    field('CRMCustomerField', '客户'), field('SignatureField', '本人签字'),
  ]);
  const app = makeApplications(client, () => {});
  const { ref } = await app.prepare(code, {}, '');
  const draft = await app.view(ref);
  assert.deepEqual(draft.fields.map(f => f.materials.map(m => [m.name, m.input])), [
    [['支付总额','money'], ['电子发票','native']], [['手机号','native'], ['入职日期','date']],
    [['最后工作日','date']], [['签署方式','select']], [['供应商名称','lookup']], [['客户名称','lookup']], [],
  ]);
  assert.equal(draft.fields[0].materials[0].required, true);
  assert.deepEqual(draft.fields[3].materials[0].options, ['线下']);
  assert.doesNotMatch(JSON.stringify(draft), /private-app|内部值/);
  for (const key of ['关联供应商', '客户', '本人签字']) {
    await assert.rejects(app.nativeForm(ref, 0, { [key]: '不可信文本' }), /钉钉/);
  }
  await assert.rejects(app.preview(ref, 0, {}, '42', {}), /必填字段/);
  assert.deepEqual(writes, []);
});

test('native receipts require fresh employee ownership, exact detail and a deliberate choice even when multiple rows match', async () => {
  const { client, code, writes } = applicationFixture([
    { componentName:'TextField', props:{label:'备注'} },
    { componentName:'DDBizSuite', props:{bizType:'hrm.termination'} },
  ]);
  const linked = [];
  const app = makeApplications(client, instance => linked.push(instance.id));
  const { ref } = await app.prepare(code, {}, '');
  const { paused } = await app.nativeForm(ref, 0, { 备注: '暂存' }, '42');
  assert.equal(paused.values.备注, '暂存');
  const rev = paused.revision;
  const row = { originatorId:'employee', processCreateTime: Date.now() };
  let rows = [
    { ...row, processInstanceId:'old', processCreateTime: Date.now() - 90000 },
    { ...row, processInstanceId:'other', originatorId:'someone' },
    { ...row, processInstanceId:'elsewhere', corpId:'other' },
    { ...row, processInstanceId:'different', processCode:'PROC-other' },
    ...['unrelated','one','two'].map(processInstanceId => ({ ...row, processInstanceId })),
  ];
  client.list = async (source, _, page, until, options) => {
    assert.equal(source,'list-submitted');
    assert.deepEqual(options,{profile:'org:employee', processCode:code, originatorId:'employee'});
    return { result:{values:rows} };
  };
  let detail = {};
  client.instance = async (profile, id) => {
    assert.equal(profile,'org:employee');
    assert(['unrelated','one','two'].includes(id));
    return {result:{ processInstanceId:id, originatorUserid:'employee', processCode:id === 'unrelated' ? 'PROC-other' : code, ...detail }};
  };
  const verify = id => app.checkNative(ref, rev, id);
  await assert.rejects(verify('two'), /请重新查询/);
  const found = await verify();
  assert.equal(found.phase, 'external');
  assert.deepEqual(found.candidates.map(c=>c.id), ['one','two']);
  for (detail of [{corpId:'elsewhere'}, {originatorUserid:'other'}, {processCode:'wrong'}, {processInstanceId:'one'}]) {
    await assert.rejects(verify('two'), /未关联/);
  }
  detail = {};
  const original = rows;
  rows = [];
  await assert.rejects(verify('two'), /请重新查询/);
  rows = original;
  assert.deepEqual(linked, []);
  const results = await Promise.allSettled([verify('two'), verify('two')]);
  assert.equal(results.filter(r=>r.status === 'fulfilled').length, 1);
  assert.deepEqual(linked, ['two']);
  assert.equal((await app.view(ref)).phase,'linked');
  await assert.rejects(app.resume(ref, rev), /申请状态/);
  assert.deepEqual(writes, []);
});

test('native receipt lookups stop on profile switch or a resumed draft', async () => {
  const { client, code, writes } = applicationFixture([{ componentName:'CRMCustomerField', props:{label:'客户'} }]);
  const app = makeApplications(client, () => assert.fail('unexpected association'));
  const { ref } = await app.prepare(code, {}, '');
  const { paused } = await app.nativeForm(ref, 0);
  const original = client.account;
  client.list = async () => {
    client.account = async () => ({ ...await original(), corp_id:'other' });
    return {result:{values:[]}};
  };
  await assert.rejects(app.checkNative(ref, paused.revision), /切换/);
  client.account = original;
  client.list = async () => {
    await app.resume(ref, paused.revision);
    return {result:{values:[]}};
  };
  await assert.rejects(app.checkNative(ref, paused.revision), /申请状态/);
  assert.equal((await app.view(ref)).phase, 'editing');
  assert.deepEqual(writes, []);
});

function operationFixture(initiator = false, journal) {
  const original = ref('test-order');
  const state = { profile:'org:me', visible:true, hasTask:true, robot:'app-robot', receiver:'reviewer',
    destination:'sid-startevent', department:'测试部', error:false, response:{success:true, result:true} };
  const task = { userId:initiator ? 'reviewer' : 'me', taskId:101, taskStatus:'RUNNING', taskResult:'NONE' };
  const detail = { processInstanceId:'test-order', status:'RUNNING', corpId:'org', title:'测试申请',
    originatorUserid:initiator ? 'me' : 'other', tasks:[task], processCode:'PROC-test', operationRecords:[] };
  const calls = [];
  const locks = new Set();
  const client = {
    async account() { const [corp_id,user_id] = state.profile.split(':'); return { authenticated:true, corp_id, user_id }; },
    async instance(p,id) { assert.equal(id,'test-order'); return {result:structuredClone(detail)}; },
    async detail(id,p) { return this.instance(p,id); },
    async list(source, query, page, day, options) {
      assert.equal(options.profile,'org:me');
      const show = state.visible && source === (initiator ? 'list-submitted' : 'list-pending');
      return {result:{values:show ? [{processInstanceId:detail.processInstanceId,status:detail.status}] : [],hasMore:false}};
    },
    async tasks() { return { result:{ taskIdList:state.hasTask ? [{taskId:task.taskId}] : [] } }; },
    async searchPerson(p,query,dimension) {
      assert.equal(dimension,'name,department');
      return {result:[{userId:'worker'},{userId:'foreign'}]};
    },
    async person(p,ids) {
      return {result:ids.split(',').map(id=>({orgUserId:id,orgUserName:'同事',corpId:id==='foreign'?'elsewhere':'org',
        depts:[{deptName:state.department,deptId:25}]}))};
    },
    async taskInfo(p,command,id) {
      assert.equal(p,'org:me');
      assert.equal(id,String(task.taskId));
      if(command==='ding-info') return {result:{userId:state.receiver}};
      assert.equal(command,'revert-activities');
      return {result:{instRevertActivities:[
        {activityId:state.destination,revertAction:'REVERT_FOR_RESUBMIT',activityName:'发起人'},
        {activityId:'sid-previous',revertAction:'REVERT_FOR_APPROVAL',activityName:'经理'},
        {activityId:'sid-invalid',revertAction:'unsupported',activityName:'不可选'},
      ]}};
    },
    async executeOperation(profile,args) {
      calls.push([profile,args]);
      if(state.error) throw Error('timeout');
      if(args[2]==='revert-task') task.taskStatus = 'COMPLETED';
      if(args[2]==='revoke') detail.status = 'TERMINATED';
      if (!state.delay && !state.response.dingOpenErrcode && state.response.result === true) {
        const flag = key => args[args.indexOf(key)+1];
        const operation = { date:Date.now(), userId:'me' };
        if(args[2]==='oa-comments') detail.operationRecords.push({ ...operation, type:'ADD_REMARK', remark:flag('--content') });
        if(args[2]==='oa-cc-noticer') detail.operationRecords.push({ ...operation, type:'PROCESS_CC', ccUserIds:flag('--users').split(',') });
        if(args[2]==='append-task') detail.operationRecords.push({ ...operation, type:'APPEND_TASK',
          taskId:flag('--task-id'), appenderUserIds:flag('--appender-user-ids').split(',') });
      }
      return state.response;
    },
  };
  const review = makeSingleReview(client, async (profile,lock)=>{
    assert.equal(profile,'org:me');
    if(locks.has(lock)) return false;
    locks.add(lock); return true;
  },()=>{},async p=>{assert.equal(p,'org:me');return state.robot;},journal);
  const prepare = (action,note='',input) => review.prepare(original,action,note,'',input);
  const confirm = draft => review.confirm(original,draft.confirmationSecret);
  const choices = action => review.choices(original,action,'同事');
  return { original,state,task,detail,calls,locks,review,prepare,confirm,choices,client };
}

test('return uses current DingTalk targets, shares the original task reservation and rejects stale choices',async()=>{
  const {prepare,confirm,choices,calls,state,locks} = operationFixture();
  assert.deepEqual((await choices('revert')).map(x=>x.id),['sid-startevent','sid-previous']);
  await assert.rejects(prepare('revert','',{target:'not-listed'}),/退回的节点/);
  const stale = await prepare('revert','',{target:'sid-startevent'});
  state.destination='other';
  await assert.rejects(confirm(stale),/退回的节点/);
  const draft = await prepare('revert','补充说明',{target:'sid-previous'});
  assert.equal(calls.length,0);
  assert.equal((await confirm(draft)).confirmed,true);
  assert.deepEqual(calls,[['org:me',['oa','approval','revert-task','--instance-id','test-order','--task-id','101',
    '--target-activity-id','sid-previous','--action','REVERT_FOR_APPROVAL','--remark','补充说明']]]);
  assert(locks.has('101'));
  await assert.rejects(confirm(draft),/失效/);
});

test('only current originator can revoke a running employee-visible order',async()=>{
  const {original,review,prepare,confirm,detail,calls,state} = operationFixture(true);
  assert.deepEqual((await review.options(original)).operations,['revoke','comment','cc','remind']);
  await assert.rejects(prepare('append'),/权限/);
  await assert.rejects(operationFixture().prepare('revoke'),/权限/);
  const draft = await prepare('revoke','需更新');
  detail.originatorUserid='other';
  await assert.rejects(confirm(draft),/权限/);
  detail.originatorUserid='me';
  state.visible=false;
  await assert.rejects(prepare('revoke'));
  state.visible=true;
  assert.equal(calls.length,0);
  assert.equal((await confirm(await prepare('revoke','需更新'))).confirmed,true);
  assert.deepEqual(calls[0][1],['oa','approval','revoke','--instance-id','test-order','--remark','需更新']);
  await assert.rejects(prepare('revoke'));
});

test('comments require employee visibility, stable organization and task, cannot replay or consume the approval task',async()=>{
  const {review,original,prepare,confirm,state,task,calls,locks,detail} = operationFixture();
  await assert.rejects(prepare('comment',' '),/评论内容/);
  const cancel = await prepare('comment','草稿');
  await review.cancel(original,cancel.confirmationSecret);
  await assert.rejects(confirm(cancel),/失效/);
  const other = await prepare('comment','评论');
  state.profile = 'other:me';
  await assert.rejects(confirm(other),/账号或组织/);
  state.profile='org:me';
  state.hasTask=false;
  await assert.rejects(confirm(other),/权限/);
  state.hasTask=true;
  const changed=await prepare('comment','评论');
  task.taskId=202;
  await assert.rejects(confirm(changed),/变化/);
  detail.corpId='foreign';
  await assert.rejects(prepare('comment','评论'),/无权查看/);
  detail.corpId='org';
  assert.equal(calls.length,0);
  const ok=await prepare('comment','请补充明细');
  const answers=await Promise.allSettled([confirm(ok),confirm(ok)]);
  assert.equal(answers.filter(a=>a.status==='fulfilled' && a.value.confirmed).length,1);
  assert.deepEqual(calls,[['org:me',['oa','approval','oa-comments','--instance-id','test-order','--content','请补充明细']]]);
  assert(!locks.has('202'));
});

test('append and additional CC confirm current staff, department, position and rule',async()=>{
  const {prepare,confirm,state,choices,calls,locks} = operationFixture();
  const people = await choices('append');
  assert.deepEqual(people.map(p=>p.id),['worker']);
  const input={people,position:'Parallel',rule:'sequential'};
  await assert.rejects(prepare('append','',{...input,position:'invalid'}),/加签位置/);
  await assert.rejects(prepare('cc','',{people:[{id:'foreign',label:'同事'}]}),/人员/);
  await assert.rejects(prepare('cc','',{people:[...people,...people]}),/重复/);
  const change = await prepare('append','',input);
  state.department='变更部门';
  await assert.rejects(confirm(change),/人员/);
  state.department='测试部';
  const append=await prepare('append','',input);
  assert.match(append.details.join(' '),/并加签.*依次审批/);
  assert((await confirm(append)).confirmed);
  assert((await confirm(await prepare('cc','',{people}))).confirmed);
  assert.deepEqual(calls.map(x=>x[1]),[
    ['oa','approval','append-task','--instance-id','test-order','--task-id','101','--type','Parallel',
      '--appender-user-ids','worker','--activate-type','ONE_BY_ONE','--agree-all','true'],
    ['oa','approval','oa-cc-noticer','--instance-id','test-order','--users','worker'],
  ]);
  assert(!locks.has('101'));
});

test('DING uses verified active recipients and current robot only, never SMS, phone or automatic resend',async()=>{
  const {prepare,confirm,state,calls,task} = operationFixture(true);
  const remind = ()=>prepare('remind','请查阅审批');
  state.robot='';
  await assert.rejects(remind(),/机器人编码/);
  state.robot='app-robot';
  const draft=await remind();
  assert.doesNotMatch(JSON.stringify(draft),/app-robot/);
  state.robot='different';
  await assert.rejects(confirm(draft),/配置已变化/);
  state.robot='app-robot';
  const changed=await remind();
  state.receiver='other';
  await assert.rejects(confirm(changed),/不一致/);
  task.userId='me';
  await assert.rejects(remind(),/权限/);
  task.userId=state.receiver='reviewer';
  assert.equal(calls.length,0);
  const send=await remind();
  assert.match(send.details.join(' '),/应用内 DING.*同事/);
  assert((await confirm(send)).confirmed);
  await assert.rejects(confirm(await remind()),/已有催办/);
  assert.deepEqual(calls,[['org:me',['ding','message','send','--type','app','--robot-code','app-robot',
    '--users','reviewer','--content','请查阅审批']]]);
});

test('failed or uncertain operation receipts do not trigger retries or success',async()=>{
  for(const response of [null,{ok:true,result:false},{success:true,dingOpenErrcode:40014},{success:false,ok:true}]){
    const {prepare,confirm,state,calls}=operationFixture();
    state.error=!response;
    state.response=response;
    assert.equal((await confirm(await prepare('comment','补充说明'))).confirmed,false);
    await assert.rejects(confirm(await prepare('comment','补充说明')),/已有提交尝试/);
    assert.equal(calls.length,1);
  }
});

test('approval values retain table rows, duplicate labels, dates, lists and masks without internal metadata', () => {
  const rows = [
    {rowNumber:'internal', rowValue:[{label:'品名',value:'主机'}, {label:'金额',value:0}, {label:'金额',value:12.5},
      {label:'附件',value:JSON.stringify([{fileId:'f1',fileName:'清单.pdf',downloadUrl:'private-url'}])}]},
    {rowValue:[{label:'品名',value:'配件'}, {label:'涉密',mask:true,value:[{fileId:'secret-id',fileName:'secret.pdf'}]},
      {label:'是否交付',value:false}, {label:'规格',value:['蓝色','标准版']}]},
  ];
  const result = approvalDetail({result:{processInstanceId:'one',status:'RUNNING',formValueVOS:[
    {componentType:'TableField',name:'采购明细',value:JSON.stringify(rows)},
    {componentType:'DDDateRangeField',name:'["开始日期","结束日期"]',value:'["2026-12-01","2026-12-02","2天"]'},
    {name:'部门',value:[{name:'产品部',id:'internal'}]},
    {name:'地址',value:{address:'上海',detailAddress:'一楼'}},
    {name:'费用',value:{amount:120,currency:'CNY'}},
    {name:'未知控件',value:{internal:'secret-value'}},
    {name:'材料',hidden:true,value:'secret-text'},
    {name:'未解析',componentType:'TableField',value:'not-rows'},
  ]}},{id:'one',title:'采购'});
  assert.deepEqual(result.fields[0].rows[0].map(f=>f.value),['主机','0','12.5','清单.pdf']);
  assert.deepEqual(result.fields[0].rows[1].map(f=>f.value),['配件','已隐藏','否','蓝色、标准版']);
  assert.deepEqual(result.fields.slice(1,5).map(f=>f.value),['2026-12-01 至 2026-12-02 · 2天','产品部','上海 一楼','120 CNY']);
  assert.equal(result.fields.filter(f=>f.incomplete).length,2);
  assert.deepEqual(result.attachments,[{id:'f1',name:'清单.pdf'}]);
  assert.doesNotMatch(JSON.stringify(result),/secret|internal|private-url/);
});

test('history uses the whole authorized order, maps remarks and CC, supports completed orders and rejects a switched account', async () => {
  const file = join(directory,'history.mjs');
  await build({entryPoints:['src/approval-history.ts'],outfile:file,bundle:true,format:'esm',platform:'node'});
  const {readHistory} = await import(pathToFileURL(file).href);
  let user='self', fallback=0, visible=true, swapped=false;
  const start=Date.now()-100000;
  const detail={processInstanceId:'one',status:'RUNNING',corpId:'org',originatorUserid:'self',
    tasks:[{userId:'staff',taskStatus:'RUNNING',activityName:'归档'}],
    operationRecords:[
      {type:'ADD_REMARK',userId:'staff',date:start+4500,remark:'请确认',attachments:[{fileName:'核对.pdf'}]},
      {type:'START_PROCESS_INSTANCE',date:start,userId:'self'},
      ...Array.from({length:4},(_,i)=>({date:start+1000*(i+1),type:'EXECUTE_TASK_NORMAL',result:'AGREE',userId:'staff',remark:'意见'+i})),
      {type:'PROCESS_CC',userId:'self',date:start+6000,ccUserIds:['staff']},
      {type:'ADD_REMARK',date:start+7000,userId:'staff',mask:true,remark:'hidden'},
    ]};
  const client={
    async account(){return {authenticated:true,corp_id:'org',user_id:user}},
    async detail(id,p){assert.equal(p,'org:self');return {result:detail}},
    async list(source,q,page,day,opts){assert.equal(opts.profile,'org:self');return {result:{hasMore:false,values:visible&&source==='list-cc'?[{processInstanceId:'one'}]:[]}}},
    async contacts(p,ids){
      assert.equal(p,'org:self');assert.deepEqual(ids,['staff']);
      if(swapped)user='another';
      return {result:[{corpId:'org',orgUserId:'staff',orgUserName:'李明'}]};
    },
    async operationRecords(p,id){fallback++;return {success:true,result:{processInstanceId:id,
      operationRecords:[{operationTime:start,operationType:'START_PROCESS_INSTANCE',userId:'self'}]}}},
  };
  const history=await readHistory(client,'one');
  assert.equal(fallback,0);
  assert.deepEqual(history.items.map(x=>x.label),['发起申请','同意','同意','同意','同意','评论','抄送','待处理']);
  assert.equal(history.items[5].actor,'李明');
  assert.equal(history.items[5].comment,true);
  assert.deepEqual(history.items[5].files,['核对.pdf']);
  assert.deepEqual(history.items[6].recipients,['李明']);
  assert.doesNotMatch(JSON.stringify(history),/hidden/);
  detail.status='COMPLETED';
  assert.equal((await readHistory(client,'one')).items.length,7);
  visible=false;
  await assert.rejects(readHistory(client,'one'),/无权/);
  visible=true;swapped=true;
  await assert.rejects(readHistory(client,'one'),/账号/);
  user='self';swapped=false;delete detail.operationRecords;
  const reduced=await readHistory(client,'one');
  assert.equal(reduced.items[0].actor,'我');
  assert.match(reduced.warning,/不全/);
  client.operationRecords=async()=>({result:{processInstanceId:'another',operationRecords:[]}});
  await assert.rejects(readHistory(client,'one'),/无法核实/);
});

test('delayed comments require a fresh event by the current user, read-only retries never resend',async()=>{
  const {review,original,prepare,confirm,detail,state,calls}=operationFixture();
  state.delay=true;
  const old={date:Date.now(),userId:'me',type:'ADD_REMARK',remark:'已收到'};
  detail.operationRecords.push(old);
  const draft=await prepare('comment','已收到');
  const check=()=>review.recheck(original,draft.confirmationSecret);
  const outcome=await confirm(draft);
  assert(!outcome.confirmed && outcome.recheck);
  await assert.rejects(confirm(draft),/失效/);
  await assert.rejects(review.recheck(ref('other'),draft.confirmationSecret),/过期/);
  detail.operationRecords.push({...old,userId:'other'}, {...old,date:Date.now()-90000},
    {...old,type:'EXECUTE_TASK_NORMAL'}, {...old,remark:'其他评论'});
  assert.equal((await check()).confirmed,false);
  state.visible=false;
  await assert.rejects(check(),/无权/);
  state.visible=true;state.profile='another:me';
  await assert.rejects(check(),/账号/);
  state.profile='org:me';
  detail.operationRecords.push({...old,date:Date.now()+1});
  assert.equal((await check()).confirmed,true);
  await assert.rejects(check(),/过期/);
  assert.equal(calls.length,1);
});

test('approval receipts verify every intended employee and do not treat an unrelated task or CC as proof',async()=>{
  for(const action of ['append','cc']){
    const {review,original,prepare,confirm,state,calls,detail}=operationFixture();
    state.delay=true;
    const people=[{id:'one',label:'同事 · 测试部 · 员工 ID 尾号 one'},{id:'two',label:'同事 · 测试部 · 员工 ID 尾号 two'}];
    const draft=await prepare(action,'',{people,position:'before',rule:'all'});
    const outcome=await confirm(draft);
    assert(!outcome.confirmed && outcome.recheck);
    const check=()=>review.recheck(original,draft.confirmationSecret);
    const ids=action==='append'?'appenderUserIds':'ccUserIds';
    const record={date:Date.now(),userId:'me',taskId:'101',type:action==='append'?'APPEND_TASK':'PROCESS_CC'};
    detail.operationRecords.push({...record,[ids]:['one']},{...record,[ids]:['two'],taskId:'999'},
      {...record,[ids]:['two'],userId:'someone-else'}, {...record,[ids]:['one','two','another']});
    assert.equal((await check()).confirmed,false);
    detail.operationRecords.push({...record,[ids]:['two']});
    assert.equal((await check()).confirmed,true);
    assert.equal(calls.length,1);
  }
});

const followupModule = join(directory,'followup.mjs');
await build({stdin:{contents:`
  export { reminderJournal, returnedApplication, originalForEdit } from './src/approval-followup.ts';
  export { readHistory } from './src/approval-history.ts';
  export { makeApprovalOverview } from './src/approval-overview.ts';
  export { todayFlows } from './src/ledger/brief.ts';`,resolveDir:process.cwd()},
  outfile:followupModule,bundle:true,platform:'node',format:'esm'});
const { reminderJournal, returnedApplication, originalForEdit, readHistory, makeApprovalOverview,
  todayFlows } = await import(pathToFileURL(followupModule).href);

test('returned orders open only the same employee instance, excluding ordinary self approvals and stale tasks',async()=>{
  const { client, review, original, detail, task, prepare, calls, state } = operationFixture(true);
  task.userId='me';
  const url='https://aflow.dingtalk.com/dingtalk/mobile/homepage.htm?corpid=org&procInstId=test-order';
  const row={processInstanceId:'test-order',originatorId:'me',status:'RUNNING',taskId:'101',
    activityId:'sid-startevent',url:url+'&dinghash=sensitive&redirect_url=https://example.org#approval'};
  client.list=async source=>({result:{hasMore:false,values:source==='list-submitted'?[row]:[]}});
  assert.equal(returnedApplication(detail,'me',row),undefined);
  assert((await review.options(original)).available);
  const at=Date.now()-1000;
  const event={type:'REVERT_TASK',revertAction:'REVERT_FOR_RESUBMIT',targetActivityId:'sid-startevent',date:at,remark:'补充材料'};
  detail.operationRecords.push(event,{type:'ADD_REMARK',remark:'另一条评论',date:at+1});
  assert.deepEqual(returnedApplication(detail,'me',row),{taskId:'101',reason:'补充材料',at});
  assert.equal(returnedApplication(detail,'other',row),undefined);
  assert(!(await review.options(original)).available);
  await assert.rejects(prepare('approve'),/有效待办/);
  assert.deepEqual(await originalForEdit(client,'test-order','101'),{url:url+'#approval'});
  await assert.rejects(originalForEdit(client,'test-order','102'),/变化/);
  for(const bad of [url.replace('org','elsewhere'),url.replace('test-order','other'),url.replace('aflow.dingtalk.com','example.org'),
    url+'&corpid=org',url+'&procInstId=wrong']){
    row.url=bad;
    await assert.rejects(originalForEdit(client,'test-order','101'));
  }
  row.url=url;
  event.mask=true;
  assert.equal(returnedApplication(detail,'me',row).reason,'');
  event.revertAction='REVERT_FOR_APPROVAL';
  assert.equal(returnedApplication(detail,'me',row),undefined);
  event.revertAction='REVERT_FOR_RESUBMIT';
  detail.operationRecords.push({type:'RESUBMIT',date:at+2});
  await assert.rejects(originalForEdit(client,'test-order','101'),/变化/);
  detail.operationRecords.pop();
  task.userId='other';
  await assert.rejects(originalForEdit(client,'test-order','101'),/变化/);
  task.userId='me';
  client.list=async()=>{state.profile='next:me';return {result:{hasMore:false,values:[row]}}};
  await assert.rejects(originalForEdit(client,'test-order','101'),/账号/);
  assert.deepEqual(calls,[]);
});

test('a later resubmission wins across date formats and an unclear start task cannot be approved',async()=>{
  const {task,detail,original,review,prepare,calls} = operationFixture(true);
  task.userId='me';
  task.activityId='sid-startevent';
  assert.equal(returnedApplication(detail,'me'),undefined);
  assert(!(await review.options(original)).available);
  await assert.rejects(prepare('approve'),/有效待办/);
  const at=1700000000000;
  detail.operationRecords=[{type:'EXECUTE_TASK_NORMAL',operationResult:'REVERT',date:at,comment:'补材料'}];
  assert.deepEqual(returnedApplication(detail,'me'),{taskId:'101',reason:'补材料',at});
  task.taskType='REVERT_FOR_RESUBMIT';
  for(const operationTime of [at/1000+1, new Date(at+1000).toISOString()]){
    detail.operationRecords.unshift({operationType:'RESUBMIT_PROCESS_INSTANCE',operationTime});
    assert.equal(returnedApplication(detail,'me'),undefined);
    assert(!(await review.options(original)).available);
    detail.operationRecords.shift();
  }
  assert.deepEqual(calls,[]);
});

test('reminder receipts persist by account and instance without recipients or text, and surface on the order and daily follow-up',async()=>{
  const dir=join(directory,'journal');
  const journal=reminderJournal(dir);
  const { prepare, confirm, calls, client, state, task, original, detail }=operationFixture(true,journal);
  detail.operationRecords=[{type:'START_PROCESS_INSTANCE',date:Date.now()-100000,userId:'me'}];
  const row={processInstanceId:'test-order',status:'RUNNING',originatorId:'me',title:'测试审批'};
  task.createTime=Date.now()-2*86400000;
  client.list=async source=>({result:{values:source==='list-submitted'?[row]:[],hasMore:false}});
  client.contacts=async()=>({result:[]});
  const draft=await prepare('remind','私密催办消息');
  assert.deepEqual(await journal.read('org:me','test-order'),[]);
  assert.equal((await confirm(draft)).confirmed,true);
  assert.equal(calls.length,1);
  const history=await reminderJournal(dir).read('org:me','test-order');
  assert.equal(history.length,1);
  assert.equal(history[0].accepted,true);
  assert.equal(history[0].count,1);
  for(const profile of ['other:me','org:other'])assert.deepEqual(await journal.read(profile,'test-order'),[]);
  assert.deepEqual(await journal.read('org:me','other-order'),[]);
  const [name]=await readdir(join(dir,'approval-reminders'));
  assert.doesNotMatch(name+await readFile(join(dir,'approval-reminders',name),'utf8'),/私密|reviewer|app-robot|org:me|test-order/);
  const events=await readHistory(client,'test-order',journal);
  assert.match(events.items.find(e=>e.label==='催办').node,/已受理/);
  const flows=todayFlows(await makeApprovalOverview(client,journal).overview(true));
  assert.equal(flows.followUp[0].ref,original);
  assert.match(flows.followUp[0].detail,/本机催办.*已受理/);
  state.error=true;
  task.taskId=102;
  const failed=await confirm(await prepare('remind','请查收'));
  assert(!failed.confirmed);
  const attempts=await journal.read('org:me','test-order');
  assert.equal(attempts.length,2);
  assert.equal(attempts.filter(entry=>!entry.accepted).length,1);
  await assert.rejects(confirm(await prepare('remind','再发一次')),/今天已有催办/);
  assert.equal(calls.length,2);
  const closed=operationFixture(true,{begin:async()=>{throw Error('full')}});
  await assert.rejects(closed.confirm(await closed.prepare('remind','提醒')),/未发送/);
  assert.equal(closed.calls.length,0);
});

test('duration statistics use my completed instances, Shanghai dates, unique samples, median and explicit coverage',async()=>{
  const hour=3600000, now=Date.now()-1000;
  let profile='org', failure=false, switchAccount=false;
  const order=(id,h,extra={})=>({processInstanceId:id,originatorId:'me',status:'COMPLETED',processName:'采购单',
    processCreateTime:String(now-h*hour),processEndTime:String(now),...extra});
  const client={
    async account(){return {authenticated:true,corp_id:profile,user_id:'me'}},
    async list(source,q,page,until,options){
      assert.equal(source,'list-submitted');
      assert.deepEqual([options.profile,options.originatorId,options.status],['org:me','me','COMPLETED']);
      const start=Date.parse(options.finishedFrom+'T00:00:00+08:00');
      assert(start<=now-6*24*hour && start>now-7*24*hour);
      if(switchAccount)profile='other';
      if(page===1)return {result:{hasMore:true,values:[order('a',1),order('b',24),order('old',40,{processEndTime:String(start-1)}),
        order('pending',4,{status:'RUNNING'}),order('invalid',-10),order('wrong',1,{originatorId:'other'})]}};
      if(failure)throw Error('offline');
      return {result:{hasMore:false,values:[order('a',1),order('c',6),order('d',41,{processName:'合同审批'}),
        order('wrongcorp',55,{corpId:'other'}),order('no-start',0,{processCreateTime:null})]}};
    },
  };
  const overview=makeApprovalOverview(client);
  const stats=await overview.durations(7);
  assert.equal(stats.count,4);
  assert.equal(stats.unmeasured,2);
  assert.equal(stats.partial,true);
  assert.equal(stats.average,18*hour);
  assert.equal(stats.median,15*hour);
  assert.equal(stats.overDay,1);
  assert.deepEqual(stats.longest.map(item=>item.ref),[ref('d'),ref('b'),ref('c')]);
  assert.deepEqual(stats.groups.map(item=>item.count),[1,3]);
  await assert.rejects(overview.durations(90),/请选择/);
  failure=true;
  const partial=await overview.durations(7);
  assert(partial.partial);
  assert.equal(partial.count,2);
  switchAccount=true;
  await assert.rejects(overview.durations(7),/切换/);
});

const attachmentBundle = join(directory, 'attachment-checks.mjs');
await build({ stdin: { contents: [
  "export { readForDisplay } from './src/live-data.ts'",
  "export { TemporaryDingTalkReadError } from './src/dws.ts'",
  "export { openSlides } from './src/attachment-slides.ts'",
  "export { sheetPart } from './src/attachment-sheet.ts'",
  "export { attachmentPosition, parseAttachmentPosition } from './src/attachment-position.ts'",
].join('\n'), resolveDir: process.cwd() }, outfile: attachmentBundle, bundle: true, format: 'esm', platform: 'node' });
const { readForDisplay, TemporaryDingTalkReadError, openSlides, sheetPart, attachmentPosition, parseAttachmentPosition } =
  await import(pathToFileURL(attachmentBundle).href);

function attachmentReader() {
  const row = { processInstanceId: 'order', corpId: 'org', status: 'RUNNING' };
  const state = { user: 'owner', reads: 0, visible: true };
  const client = {
    async account() { return { authenticated: true, corp_id: 'org', user_id: state.user }; },
    async detail(id, profile) {
      assert.equal(profile, 'org:owner');
      state.reads++;
      return { result: { ...row, processInstanceId: id } };
    },
    async list(source, query, page, day, options) {
      assert.equal(options.profile, 'org:owner');
      return { result: { hasMore: false, values: state.visible && source === 'list-pending' ? [row] : [] } };
    },
  };
  return { client, state, read: () => readForDisplay(client, 'org:owner', 'order') };
}

test('parallel attachment checks retry one empty list once and never reuse a completed permission check', async () => {
  const { client, state, read } = attachmentReader();
  const list = client.list;
  client.list = (...args) => state.reads === 1 ? { result: { values: [], hasMore: false } } : list(...args);
  const [first, second] = await Promise.all([read(), read()]);
  assert.equal(first.detail.processInstanceId, 'order');
  assert.equal(first, second);
  assert.equal(state.reads, 2);
  state.visible = false;
  await assert.rejects(read(), /无法核验/);
  assert.equal(state.reads, 4);
});

test('a temporary lookup can recover but denial, wrong identity and account switch never grant access', async () => {
  const { client, state, read } = attachmentReader();
  const detail = client.detail;
  client.detail = async (...args) => {
    if (!state.reads) { state.reads++; throw new TemporaryDingTalkReadError(); }
    return detail(...args);
  };
  assert.equal((await read()).row.processInstanceId, 'order');
  assert.equal(state.reads, 2);
  for (const answer of [{ success: false }, { result: { processInstanceId: 'different' } },
    { result: { processInstanceId: 'order', corpId: 'wrong' } }]) {
    let count = 0;
    client.detail = async () => { count++; return answer; };
    await assert.rejects(read(), /无权查看/);
    assert.equal(count, 1);
  }
  client.detail = async () => { state.user = 'other'; return { result: {} }; };
  await assert.rejects(read(), /账号已切换/);
});

test('Excel parts cover all row and column blocks, long values and exact citation coordinates', () => {
  const data = Array.from({length: 41}, (_, r) => Array.from({length: 47}, (_, c) => r * 47 + c));
  const sheet = { sheet: '测试', data };
  const all = [1,2,3,4].map(part => sheetPart(sheet, part, 16000));
  assert.deepEqual(all.map(p => p.range), ['A1:X40','Y1:AU40','A41:X41','Y41:AU41']);
  assert.equal(all.at(-1).more, false);
  for (const part of all) {
    const lines = part.text.split('\n');
    for (const line of lines) {
      const [n,...cells] = line.split('\t').map(Number);
      assert.deepEqual(cells, data[n-1].slice(part.firstColumn-1, part.lastColumn));
    }
  }
  const long = '甲'.repeat(15997) + '📎' + '乙'.repeat(500);
  const input = { sheet: '大单元格', data: [[long, false, 0]] };
  const blocks = Array.from({ length: sheetPart(input,1,16000).parts }, (_,i) => sheetPart(input,i+1,16000));
  assert(blocks.every(b => b.text.length <= 16000));
  assert.equal(blocks.filter(b => b.firstColumn === 1).map(b => b.text.slice(2)).join(''),long);
  assert.equal(blocks.at(-1).text, '1\t0');
  assert.equal(sheetPart({ sheet: '空表', data: [] }, 1, 16000).text, '');
  assert.throws(() => sheetPart(sheet, 5, 16000), /段/);
  const locator = attachmentPosition({ attachment:'dingtalk-oa:attachment:1', sheet:'测试', column:47, row:41 });
  assert.equal(parseAttachmentPosition(locator).column,47);
});

test('PPTX uses slide order and joins runs without notes, skipped images or external resources becoming text', async () => {
  const { zipSync, strToU8 } = await import('fflate');
  const fixture = {
    'ppt/presentation.xml': strToU8('<p:presentation xmlns:p="p" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="44" r:id="b"/><p:sldId id="45" r:id="a"/></p:sldIdLst></p:presentation>'),
    'ppt/_rels/presentation.xml.rels': strToU8('<Relationships><Relationship Type="doc/slide" Id="a" Target="slides/slide1.xml"/><Relationship Type="doc/slide" Id="b" Target="/ppt/slides/slide2.xml"/></Relationships>'),
    'ppt/slides/slide1.xml': strToU8('<slide/>'),
    'ppt/slides/slide2.xml': strToU8('<slide xmlns:x="http://schemas.openxmlformats.org/drawingml/2006/main"><x:p><x:r><x:t>第一</x:t></x:r><x:r><x:t>页</x:t></x:r></x:p><x:p><x:fld><x:t>123</x:t></x:fld></x:p></slide>'),
    'ppt/notesSlides/notesSlide1.xml': strToU8('<notes>不应展示</notes>'),
  };
  const deck = openSlides(zipSync(fixture));
  assert.equal(deck.pages, 2);
  assert.equal(deck.read(1).text,'第一页\n123');
  assert.equal(deck.read(2).text,'');
  assert.match(deck.read(2).message,/未提取/);
  assert.throws(() => deck.read(3), /页码/);
  assert.throws(() => openSlides(zipSync({ ...fixture, 'ppt/presentation.xml': strToU8('<!DOCTYPE x><x/>') })), /异常/);
  assert.throws(() => openSlides(zipSync({ ...fixture, 'ppt/_rels/presentation.xml.rels':strToU8('<Relationships><Relationship Id="b" Type="doc/slide" TargetMode="External" Target="https://example.com/slide2.xml"/></Relationships>') })), /不一致/);
});

test('meeting invites parse .ics text and prefer the real meeting title', async () => {
  const bundle = join(directory, 'meeting.mjs');
  await build({ entryPoints: ['src/ledger/meeting.ts'], outfile: bundle, bundle: true, format: 'esm', platform: 'node' });
  const { extractMeeting, parseIcs } = await import(pathToFileURL(bundle).href);
  const ics = [
    'BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'SUMMARY:飞书项目同步会',
    'DTSTART;TZID=Asia/Shanghai:20261215T143000', 'DTEND;TZID=Asia/Shanghai:20261215T153000',
    'END:VEVENT', 'END:VCALENDAR',
  ].join('\r\n');
  const fromIcs = extractMeeting('转发：会议邀请', ics, '2026-12-14T03:00:00.000Z');
  assert.equal(fromIcs.isInvite, true);
  assert.equal(fromIcs.startAt, '2026-12-15T06:30:00.000Z');
  assert.equal(fromIcs.title, '飞书项目同步会');
  assert.equal(parseIcs('普通邮件') , null);
  // 邮件插件把换行折成空格：单行 ICS 仍要能解析。
  const collapsed = 'BEGIN:VCALENDAR BEGIN:VEVENT SUMMARY:飞书周会（ICS 解析测试） DTSTART;TZID=Asia/Shanghai:20261216T100000 DTEND;TZID=Asia/Shanghai:20261216T110000 LOCATION:线上 END:VEVENT END:VCALENDAR';
  const fromCollapsed = parseIcs(collapsed);
  assert.equal(fromCollapsed?.title, '飞书周会（ICS 解析测试）');
  assert.equal(fromCollapsed?.startAt, '2026-12-16T02:00:00.000Z');
  assert.equal(fromCollapsed?.location, '线上');
  // 正文标题优先于邮件主题；发送时间头不当作会议时间。
  const body = ['发件人：张三', '发送时间：2026年12月13日(周日) 13:22', '', '会议主题：产品周会评审', '会议时间：12月15日 14:30'].join('\n');
  const fromBody = extractMeeting('Fwd: 产品周会评审邀请', body, '2026-12-14T03:00:00.000Z');
  assert.equal(fromBody.title, '产品周会评审');
  assert.equal(fromBody.startAt, '2026-12-15T06:30:00.000Z');
  // 飞书转发句式。
  const feishu = extractMeeting('Fwd: 张三 邀请你参加会议', '张三 邀请你参加「季度复盘」\n时间：明天 10:00', '2026-12-14T03:00:00.000Z');
  assert.equal(feishu.title, '季度复盘');
  assert.equal(feishu.startAt, '2026-12-15T02:00:00.000Z');
});

test('native tasks revalidate the executor and tenant, never trust a title or a caller-provided link', async () => {
  const bundle = join(directory, 'native.mjs');
  await build({ entryPoints: ['src/ledger/native-todos.ts'], outfile: bundle, bundle: true, format: 'esm', platform: 'node' });
  const { NativeTodos } = await import(pathToFileURL(bundle).href);
  const card = { taskId: '41', subject: '绩效评分审批', finalStatusStage: 0, dueTime: 1800000000000 };
  let rows = [card, card, { ...card, taskId: '42', dueTime: null }];
  let user = 'me';
  let active = true;
  let partial = true;
  let mutate = () => {};
  const base = 'https://app3769.eapps.dingtalkcloud.com/yw/project/performance/pc/index.html?corpid=org';
  const tail = '#/handle?newsId=123&userId=target';
  let target = base + tail;
  let flags = {};
  const client = {
    account: async () => ({ authenticated: true, corp_id: 'org', user_id: user }),
    pendingTodos: async () => ({ ok: true, data: { todos: rows, count: rows.length, complete: !partial } }),
    todoDetail: async (_, taskId) => {
      mutate();
      const inner = 'dingtalk://dingtalkclient/action/openapp?corpid=org&redirect_url=' + encodeURIComponent(target);
      return { success: true, result: { todoDetailModel: {
        ...card, taskId, orgId: 2, tenantId: '2', tenantType: 'org', isDone: false,
        bizTag: taskId === '41' ? 'todo_open_suite0vlzk2isjaykbwrj' : 'other',
        detailUrl: { pcUrl: 'dingtalk://dingtalkclient/page/link?url=' + encodeURIComponent(inner) },
        description: '仅详情可见', ...flags,
      } } };
    },
  };
  const session = () => new NativeTodos(client, 'org:me', () => active);
  const first = session();
  const list = await first.list();
  assert.match(list.warning, /部分/);
  assert.deepEqual(list.items.map(row => [row.stage, row.dueAt]), [['考核审批', card.dueTime], [undefined, null]]);
  assert.doesNotMatch(JSON.stringify(list), /仅详情可见|detailUrl|taskId|newsId|tenant/);
  const key = list.items[0].key;
  partial = false;
  assert.equal((await first.open(key)).url, target);
  assert.equal((await first.open(list.items[1].key)).url, undefined);
  for (target of [base + '&corpid=other' + tail, base.replace('org', 'other') + tail]) {
    await assert.rejects(first.open(key), /无法核实/);
    assert.deepEqual((await session().list()).items, []);
  }
  for (target of [base.replace('.com/', '.com.invalid/') + tail, base + '&redirect_url=bad' + tail,
    base + tail + '&url=bad', 'javascript:alert(1)']) {
    assert.equal((await first.open(key)).url, undefined);
  }
  for (flags of [{ isDone: true }, { tenantId: '9' }, { taskId: 'another' }, { tenantType: 'personal' }]) {
    await assert.rejects(first.open(key));
  }
  flags = {};
  await assert.rejects(first.open('41'));
  mutate = () => { rows = []; };
  assert.deepEqual((await session().list()).items, []);
  rows = [card];
  await assert.rejects(first.open(key));
  rows = [card];
  mutate = () => { user = 'other'; };
  await assert.rejects(session().list());
  await assert.rejects(new NativeTodos(client, 'org:other', () => true).open(key));
  user = 'me';
  mutate = () => { active = false; };
  await assert.rejects(session().list());
  active = true;
  mutate = () => { throw Error('当前钉钉授权已失效，请重新授权。'); };
  await assert.rejects(session().list(), /授权已失效/);
});

const assessmentBundle = join(directory, 'assessments.mjs');
await build({ stdin: { contents: `export { Assessments } from './src/ledger/assessment.ts';
  export { calculateRows, editScores, totalFor, scaleFor } from './src/ledger/assessment-score.ts';
  export { DingTalkReader } from './src/dws.ts';`, resolveDir: process.cwd() },
  outfile: assessmentBundle, bundle: true, format: 'esm', platform: 'node' });
const { Assessments, calculateRows, editScores, totalFor, scaleFor, DingTalkReader: AssessmentReader } =
  await import(pathToFileURL(assessmentBundle).href);

const metric = { name: '质量', source: '本月验收清单', standard: '验收率，封顶100', actual: 9, target: 10, rule: 'ratio', weight: 60 };
const judgment = { name: '协作', standard: '满分100', source: '复盘纪要', rule: 'manual', weight: 40 };
const material = JSON.stringify([metric, judgment]);

test('assessment arithmetic only applies supported explicit rules and leaves missing evidence unscored', () => {
  const calculate = patch => calculateRows([], JSON.stringify([{ ...metric, ...patch }]), false).rows[0].score;
  assert.equal(calculate({}), 90);
  assert.equal(calculate({ actual: 15 }), 100);
  assert.equal(calculate({ actual: 0 }), 0);
  assert.equal(calculate({ rule: 'inverse', actual: 12 }), 83.33);
  assert.equal(calculate({ rule: 'inverse', actual: 0 }), null);
  assert.equal(calculate({ rule: 'deduct', actual: 3, deduction: 1.5 }), 95.5);
  assert.equal(calculate({ rule: 'deduct', actual: 3, deduction: 50 }), 0);
  for (const patch of [{ rule: 'manual' }, { target: 0 }, { actual: null }, { standard: '' }]) {
    assert.equal(calculate(patch), null);
  }
  for (const patch of [{ rule: 'eval' }, { score: 80 }, { weight: -1 }, { actual: '9人' }, { source: '' }]) {
    assert.throws(() => calculate(patch));
  }
  const trial = calculateRows([], material, true);
  assert.equal(totalFor(trial).total, null);
  assert.equal(totalFor(trial).pending, 1);
  const edited = editScores(trial, JSON.stringify([{ id: '1', score: 90 }, { id: '2', score: 80 }]));
  assert.equal(totalFor(edited).total, 86);
  assert.equal(totalFor({ ...edited, weighted: false }).total, null);
  assert.equal(totalFor({ ...edited, rows: edited.rows.slice(0, 1) }).total, null);
  assert.throws(() => editScores(trial, JSON.stringify([{ id: '1', score: 101 }, { id: '2', score: 80 }])));
  assert.throws(() => editScores(trial, JSON.stringify([{ id: '2', score: 90 }, { id: '1', score: 80 }])));
});

test('assessment applies the original scale, precision and cap without inferring scores from unsupported rules', () => {
  const field = { name: '预警', id: 'a', standard: '满分10分，整数\n10分：跨组复用\n8分：及时预警',
    actual: '提前两天及时预警', target: '', unit: '', weight: 100 };
  const suggestion = { id: 'a', rule:'rubric', tier: '8分：及时预警', source:'本月', evidence:'及时预警', comment:'已提前预警' };
  const trial = calculateRows([field],JSON.stringify([suggestion]),true);
  const row = trial.rows[0];
  assert.equal(row.calculated,8);
  assert.equal(row.confirmed,false);
  assert.equal(totalFor(trial,true).total,null);
  const edit = patch => editScores(trial,JSON.stringify([{id:'a',confirmed:true,...patch}]));
  for (const score of [95,8.5,11,-1]) assert.throws(()=>edit({score,max:100}));
  assert.equal(edit({score:9}).rows[0].calculated,8);
  assert.equal(totalFor(edit({score:9}),true).total,90);
  assert.equal(scaleFor('每次扣 2 分').max,null);
  assert.equal(scaleFor('0–10 分，最高 100%').cap,10);
  assert.equal(scaleFor('8分：按期验收').max,null);
  assert.equal(scaleFor('满分10分',{fullScore:100}).max,null);
  assert.deepEqual(scaleFor('1~10分，封顶9分，保留1位小数'),{min:1,max:10,cap:9,precision:1});
  const manual = calculateRows([{...field,standard:'达标后由主管酌情评分'}],'[]',true);
  const supply = patch => editScores(manual,JSON.stringify([{id:'a',score:8,confirmed:true,...patch}]));
  assert.throws(()=>supply({}));
  assert.throws(()=>supply({max:10}));
  assert.equal(supply({max:10,basis:'主管已核实 10 分制'}).rows[0].confirmed,true);
  const numeric = {...field,actual:'2',target:'4',standard:'满分10分，结合验收情况定性评分'};
  const calc = standard => calculateRows([{...numeric,standard}],JSON.stringify([{id:'a',rule:'ratio',source:'验收单'}]),false);
  assert.equal(calc(numeric.standard).rows[0].score,null);
  assert.equal(calc('满分10分，按完成率评分').rows[0].score,5);
  assert.equal(calc('实际完成量 ÷ 目标量 × 100，最高 100 分。').rows[0].score,50);
});

test('assessment totals normalize mixed scales only for verified dimension and intra-group weights',()=>{
  const item = (id,group,dimensionWeight,weight,score,max)=>({
    id, name:id, group, dimension:group, dimensionWeight, weight, score, confirmed:true, scale:{max},
  });
  const rows = [item('a','项目',70,100,92,100),item('b','行为',30,80,8,10),item('c','行为',30,20,10,10)];
  const result = patch=>totalFor({rows:[rows[0],{...rows[1],...patch},rows[2]],weighted:true},true);
  assert.equal(result({}).total,89.6);
  assert.deepEqual(result({}).groups.map(g=>g.value),[92,84]);
  for(const patch of [{weight:null},{weight:79},{dimensionWeight:20},{dimensionWeight:null},
      {group:''},{scale:{max:null}},{confirmed:false},{score:null}]) assert.equal(result(patch).total,null);
  assert.equal(result({score:0}).total,70.4);
});

function assessmentFixture() {
  const calls = [];
  const task = { title: '测试考核', stage: '待评分', binding: 'binding', self: true, queryId: 'period', checkRsId: 'instance' };
  const self = { memberName: '本人', memberType: 'USER', checkRsId: 'instance', currentNodes: [{ stateName: '自评' }] };
  const anonymous = { scorerName: '隐藏身份', scorerUserId: 'hidden_user', anonymous: true, scorerRole: '不可见角色', score: 0 };
  const target = { targetName: '验收率', targetId: 'hidden_target', actual: 42, targetValue: '10', resultValue: '9',
    standard: '验收率，封顶100', weight: 100, scores: [anonymous, { ...anonymous, score: 85 }] };
  const data = {
    periods: { periods: [{ queryId: 'period', assessments: [{ ...self, memberName: '其他人', checkRsId: 'other' }, self] }] },
    targets: { dimensions: [{ dimensionName: '交付', targets: [target] }] },
    scores: { records: [{ ...anonymous, illustration: '可见说明' }] },
  };
  const vault = new Map();
  const state = { active: true, authorized: true, encrypted: true };
  const secrets = { availability: () => ({ available: state.encrypted }), get: async k => vault.get(k) ?? null,
    set: async (k, v) => vault.set(k, v) };
  const tasks = { assessment: async key => {
    if (!state.authorized || key !== 'key') throw Error('无权限');
    return { ...task };
  } };
  const client = { performance: async (profile, request) => {
    assert.equal(profile, 'corp:user');
    calls.push(request.type);
    if (request.type !== 'periods') assert.equal(request.checkRsId, 'instance');
    return data[request.type];
  } };
  const create = () => new Assessments(tasks, client, 'corp:user', secrets, () => state.active);
  return { create, service: create(), state, task, vault, target, data, calls, client };
}

test('performance read only joins exact visible instances and filters identifiers and anonymous identities', async () => {
  const { service, calls, data, target, task } = assessmentFixture();
  const snapshot = await service.read('key');
  assert.deepEqual(calls, ['periods', 'targets', 'scores']);
  assert.doesNotMatch(JSON.stringify(snapshot), /隐藏身份|不可见角色|hidden_|其他人|checkRsId/);
  assert.equal(snapshot.records[0].note, '可见说明');
  assert.deepEqual(snapshot.indicators[0].records.map(row => row.score), ['0', '85']);
  const id = snapshot.indicators[0].id;
  const run = row => service.score('key', { revision: snapshot.revision, rows: JSON.stringify([row]), weighted: true });
  const calculation = await run({ id, source: '验收表', rule: 'ratio' });
  assert.equal(calculation.rows[0].calculated,90);
  assert.equal(calculation.total,null);
  await assert.rejects(run({ id: 'other', rule: 'manual' }));
  await assert.rejects(run({ id, rule: 'ratio', actual: 100 }));
  target.resultValue = '8';
  await assert.rejects(run({ id, rule: 'manual' }), /变化/);
  task.stage = '指标确认';
  assert.equal((await service.read('key')).canDraft, false);
  await assert.rejects(run({ id, rule: 'manual' }), /评分阶段/);
  data.periods.periods[0].assessments.pop();
  await assert.rejects(service.read('key'), /蓝凌/);
  assert.equal(calls.at(-1), 'periods');
});

test('assessment confirmation binds task, calculation and session, saves only locally and cannot replay', async () => {
  const { service, create, task, vault, calls, state } = assessmentFixture();
  const sheet = await service.read('key');
  const inputRows = JSON.stringify([{ id: sheet.indicators[0].id, source: '测试依据', rule: 'ratio' }]);
  assert.equal(sheet.source, 'dingtalk');
  const score = await service.score('key', { revision: sheet.revision, weighted: true, rows: inputRows });
  assert.equal((await service.review('key')).draft, undefined);
  await assert.rejects(service.prepare('key', { calculation: 'forged' }));
  const prepared = await service.prepare('key', { calculation: score.calculation, summary: '待确认' });
  assert.ok(prepared.ref.startsWith('dingtalk-oa://ledger/assessments/'));
  assert.equal(vault.size, 0);
  const review = await service.review('key');
  const input = { rows: JSON.stringify([{ id: sheet.indicators[0].id, score: 86, confirmed: true }]), summary: '本机核定' };
  await assert.rejects(service.save('key', input));
  await assert.rejects(create().save('key', { ...input, confirmation: review.confirmation }));
  const save = async () => service.save('key', { ...input, confirmation: (await service.review('key')).confirmation });
  state.authorized = false;
  await assert.rejects(service.save('key', { ...input, confirmation: review.confirmation }));
  state.authorized = true;
  state.encrypted = false;
  await assert.rejects(save(), /加密/);
  assert.equal(vault.size, 0);
  state.encrypted = true;
  const result = await save();
  assert.equal(result.localSaved, true);
  assert.equal(result.total, 86);
  assert.equal(result.remoteSaved, false);
  assert.equal(result.submitted, false);
  assert.equal(vault.size, 1);
  await assert.rejects(service.save('key', { ...input, confirmation: review.confirmation }));
  assert.equal((await create().review('key')).draft.summary, '本机核定');
  assert.doesNotMatch(JSON.stringify(await service.read('key')), /本机核定/);
  assert.ok(calls.length > 0);
  task.binding = 'different-employee';
  assert.equal((await create().review('key')).draft, undefined);
  state.active = false;
  await assert.rejects(service.read('key'));
});

test('assessment read drops late responses and the DWS adapter rejects a different returned instance', async () => {
  const { service, client, state } = assessmentFixture();
  const read = client.performance;
  client.performance = async (...args) => {
    if (args[1].type === 'targets') state.authorized = false;
    return read(...args);
  };
  await assert.rejects(service.read('key'));
  const dws = new AssessmentReader(directory);
  dws.json = async args => {
    assert.deepEqual(args.slice(0, 5), ['mcp', 'published', 'invoke', '10311', 'perf_query_check_targets']);
    assert.deepEqual(args.slice(-3), ['--profile', 'corp:me', '--yes']);
    return { mcpId: '10311', tool: args[4], result: { isError: false,
      structuredContent: { Body: { code: 0, data: { queryId: 'period', checkRsId: 'other' } } } } };
  };
  await assert.rejects(dws.performance('corp:me', { type: 'targets', queryId: 'period', checkRsId: 'instance' }), /蓝凌/);
});

test('a scoring ticket is single use and an expired confirmation cannot save', async (t) => {
  const { service, task, vault } = assessmentFixture();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const sheet = await service.read('key');
  const inputRows = JSON.stringify([{ id: sheet.indicators[0].id, source: '测试依据', rule: 'ratio' }]);
  const { calculation } = await service.score('key', { revision: sheet.revision, rows: inputRows });
  await service.prepare('key', { calculation, summary: '初稿' });
  await assert.rejects(service.prepare('key', { calculation, summary: '覆盖' }));
  const { confirmation } = await service.review('key');
  now += 20 * 60_000;
  await assert.rejects(service.save('key', { confirmation, rows: '[]' }), /重新打开/);
  assert.equal((await service.review('key')).draft, undefined);
  assert.equal(vault.size, 0);
});

test('replacing a tab or changing the employee invalidates confirmation and preserves existing drafts', async () => {
  const { service, task, vault } = assessmentFixture();
  const sheet = await service.read('key');
  const inputRows = JSON.stringify([{ id: sheet.indicators[0].id, source: '测试依据', rule: 'ratio' }]);
  const { calculation } = await service.score('key', { revision: sheet.revision, rows: inputRows });
  await service.prepare('key', { calculation });
  const stale = await service.review('key');
  const fresh = await service.review('key');
  const rows = JSON.stringify(fresh.draft.rows.map(({ id, score }) => ({ id, score })));
  await assert.rejects(service.save('key', { confirmation: stale.confirmation, rows }));
  task.binding = 'another-person';
  await assert.rejects(service.save('key', { confirmation: fresh.confirmation, rows }));
  assert.equal(vault.size, 0);
});

test('assessment focus follows only the current item and workspace, and an unread form cannot count as explained', t=>{
  const {service}=assessmentFixture();
  const {jobs}=service;
  const emitted=[];
  t.mock.method(jobs,'emit',(name,value)=>emitted.push({name,value}));
  const focus={workspaceId:'one',id:'item1',operation:'show',label:'员工 · 指标'};
  jobs.context(focus);
  assert.throws(()=>jobs.context({...focus,operation:'get',workspaceId:'other'}));
  assert.equal(jobs.context({...focus,operation:'get'}).label,focus.label);
  jobs.context({...focus,id:'item2'});
  jobs.context({...focus,operation:'hide'});
  assert.throws(()=>jobs.context({...focus,operation:'explain'}));
  jobs.context({...focus,id:'item2',operation:'explain'});
  assert.equal(emitted.at(-1).name,'assessmentQuery');
  assert.doesNotMatch(JSON.stringify(emitted),/员工|指标/);
  const items=JSON.stringify([{key:'a'.repeat(64),revision:'b'.repeat(64),indicator:'c'.repeat(16)}]);
  const job=jobs.request({workspaceId:'one',intent:'explain',items});
  const {request}=jobs.step({...job,operation:'next'});
  assert.equal(jobs.step({...job,operation:'finish',request,success:true}).completed,false);
  jobs.reset();
  assert.throws(()=>jobs.context({...focus,operation:'get',id:'item2'}));
});

test('assessment queue isolates steps, reports failure, rejects late results and does not broadcast employee details', async t=>{
  const {service}=assessmentFixture();
  const {jobs}=service;
  const emitted=[];
  t.mock.method(jobs,'emit',(name,value)=>emitted.push({name,value}));
  const items=JSON.stringify(['a','b','c'].map(x=>({key:x.repeat(64),label:'某员工',revision:'f'.repeat(64)})));
  const begin=()=>jobs.request({workspaceId:'one',intent:'draft',items});
  const job=begin();
  assert.throws(begin);
  const run=(operation,extra={})=>jobs.step({...job,operation,...extra});
  assert.deepEqual(run('preview').labels,['某员工','某员工','某员工']);
  assert.throws(()=>run('next',{workspaceId:'two'}));
  const first=run('next');
  assert.throws(()=>run('next'));
  assert.throws(()=>jobs.guard('b'.repeat(64),first.request));
  assert.throws(()=>jobs.guard(first.key,first.request,'rewrite'));
  jobs.complete(first.key,first.request);
  assert.deepEqual(run('finish',{request:first.request,success:true}),{completed:true,done:false});
  const second=run('next');
  assert.throws(()=>jobs.guard(first.key,first.request));
  assert.equal(jobs.guard(second.key,second.request).step.key,second.key);
  assert.deepEqual(run('finish',{request:second.request,success:true}),{completed:false,done:false});
  const third=run('next');
  run('stop');
  assert.throws(()=>jobs.complete(third.key,third.request));
  assert.doesNotMatch(JSON.stringify(emitted),/某员工|aaaaaa|bbbbbb|ffffff/);
  begin();
  await service.disconnect();
  assert.throws(()=>run('next'));
});

test('assessment suggestion uses only the chosen item and explicitly shared text and cannot update the draft',async()=>{
  const {client,task,vault}=assessmentFixture();
  const key='a'.repeat(64);
  const service=new Assessments({assessment:async()=>task},client,'corp:user',
    {availability:()=>({available:true}),get:async k=>vault.get(k)},()=>true);
  const {revision,indicators}=await service.read(key);
  const indicator=indicators[0].id;
  await service.start(key,revision);
  const previous=await service.review(key);
  await assert.rejects(service.start(key,revision),/已有草稿/);
  const job=service.jobs.request({workspaceId:'one',intent:'evaluate',
    items:JSON.stringify([{key,revision,indicator,supplement:'已核对实际交付记录'}])});
  const {request}=service.jobs.step({...job,operation:'next'});
  const current=await service.read(key,request);
  assert.equal(current.indicators.length,1);
  assert.deepEqual(current.records,[]);
  assert.equal(current.supplement,'已核对实际交付记录');
  await assert.rejects(service.score(key,{request,revision,rows:'[]'}));
  await assert.rejects(service.feedback(key,{request,comment:'评语',suggestion:101}));
  await service.feedback(key,{request,comment:'评语',suggestion:83});
  const read=()=>service.jobs.proposal({...job,key,revision});
  assert.throws(read);
  assert.deepEqual(service.jobs.step({...job,operation:'finish',request}),{completed:true,done:true});
  assert.deepEqual(read(),{comment:'评语',suggestion:83,indicator});
  assert.throws(read);
  assert.equal((await service.read(key)).supplement,undefined);
  assert.deepEqual((await service.review(key)).draft,previous.draft);
  assert.equal(vault.size,0);
});

test('assessment status and local draft recheck enforce no overwrite on revision or permission change',async()=>{
  const {service,create,vault,target,state}=assessmentFixture();
  const {revision}=await service.inspect('key');
  await service.start('key',revision);
  const review=await service.review('key');
  assert.equal((await service.inspect('key')).draft.pending,1);
  await service.save('key',{confirmation:review.confirmation,rows:JSON.stringify(review.draft.rows)});
  const persisted=[...vault.values()][0];
  const other=create();
  assert.equal((await other.inspect('key')).draft.saved,true);
  await assert.rejects(other.score('key',{revision,rows:'[]'}),/已有草稿/);
  target.resultValue='7';
  await assert.rejects(other.review('key'),/原单已变更/);
  state.authorized=false;
  await assert.rejects(other.inspect('key'));
  assert.equal([...vault.values()][0],persisted);
});

function employeeFixture(t) {
  const f = assessmentFixture();
  Object.assign(f.task, { self: false, userId: 'target_user' });
  const target = { userId: f.task.userId, queryId: f.task.queryId, checkRsId: f.task.checkRsId,
    targetId: 'hidden_target', visible: true, name: '交付', typeName: '项目', scoreWeight: 60,
    remark: '100分：交付全部里程碑\n80分：完成首期验收', itemResult: '已完成首期验收', score: 89 };
  const list = { userId: target.userId, queryId: target.queryId, targets: [{ ...target }], total: 1 };
  const identity = { user: { userId: 'user' }, organization: { corpId: 'corp' } };
  const ops = [];
  const revoked = [];
  const local = fetch;
  const host = 'https://mcp.dingteam.com';
  let challenge;
  t.after(() => f.service.disconnect());
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url).startsWith('http://127.0.0.1:')) return local(url, init);
    assert.equal(init.redirect, 'error');
    if (url === host + '/oauth/register') {
      assert.equal(JSON.parse(init.body).token_endpoint_auth_method, 'none');
      return Response.json({ client_id: 'test-client', token_endpoint_auth_method: 'none' });
    }
    if (url === host + '/oauth/token') {
      const { createHash } = await import('node:crypto');
      assert.equal(createHash('sha256').update(init.body.get('code_verifier')).digest('base64url'), challenge);
      return Response.json({ access_token: 'test-access', refresh_token: 'test-refresh', expires_in: 3600 });
    }
    if (url === host + '/oauth/revoke') {
      revoked.push(init.body.get('token_type_hint'));
      return Response.json({});
    }
    assert.equal(url, host + '/endpoint/perf');
    assert.equal(init.headers.get('Authorization'), 'Bearer test-access');
    const { id, method, params } = JSON.parse(init.body);
    if (method === 'initialize') return Response.json({ id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } });
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    assert.equal(method, 'tools/call');
    ops.push(params.name);
    if (params.name === 'org_get_current_user_profile') {
      assert.deepEqual(params.arguments, {});
      return Response.json({ id, result: { structuredContent: identity } });
    }
    if (params.name === 'perf_target_list') {
      assert.deepEqual(params.arguments, { userId: 'target_user', queryId: 'period' });
      return new Response('data: ' + JSON.stringify({ id, result: { content: [{ type: 'text', text: JSON.stringify(list) }] } }) + '\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    }
    assert.equal(params.name, 'perf_target_detail');
    assert.deepEqual(params.arguments, { targetId: 'hidden_target' });
    return Response.json({ id, result: { structuredContent: { target } } });
  });
  async function connect() {
    const { url } = await f.service.connect('key');
    const response = await fetch(url, { redirect: 'manual' });
    const auth = new URL(response.headers.get('location'));
    assert.equal(auth.origin, host);
    assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
    challenge = auth.searchParams.get('code_challenge');
    const cb = new URL(auth.searchParams.get('redirect_uri'));
    cb.searchParams.set('code', 'local-test');
    cb.searchParams.set('state', 'wrong');
    assert.equal((await fetch(cb)).status, 400);
    assert.equal(f.service.connection.status().connected, false);
    cb.searchParams.set('state', auth.searchParams.get('state'));
    return (await fetch(cb)).text();
  }
  return { ...f, target, list, identity, ops, revoked, connect };
}

test('employee scoring connects only the same account, sends fixed read calls, and verifies rubric evidence', async t => {
  const { service, calls, vault, connect, ops, revoked, target } = employeeFixture(t);
  const before = await service.read('key');
  assert.equal(before.source, 'connect');
  assert.equal(before.canDraft, false);
  await assert.rejects(service.score('key', { rows: material, revision: before.revision }));
  assert.match(await connect(), /账号和企业已核对/);
  const sheet = await service.read('key');
  assert.equal(sheet.source, 'direct');
  assert.equal(sheet.indicators[0].rawWeight, '60');
  assert.equal(sheet.indicators[0].weight, null);
  assert.doesNotMatch(JSON.stringify(sheet), /target_user|hidden_target|test-access|test-refresh|checkRsId|"score":89/);
  assert.deepEqual(ops, ['org_get_current_user_profile', 'org_get_current_user_profile', 'perf_target_list', 'perf_target_detail']);
  assert.deepEqual(calls, []);
  const id = sheet.indicators[0].id;
  const input = { id, source: '原单完成情况', rule: 'rubric', evidence: '完成首期验收', tier: '80分：完成首期验收', comment: '首期已验收' };
  const trial = patch => service.score('key', { revision: sheet.revision, weighted: true, rows: JSON.stringify([{ ...input, ...patch }]) });
  for (const patch of [{ tier: '95分：自定' }, { evidence: '不存在' }, { comment: '' }]) {
    assert.equal((await trial(patch)).rows[0].score, null);
  }
  const calculated = await trial({});
  assert.equal(calculated.rows[0].score, 80);
  assert.equal(calculated.total, null);
  await service.prepare('key', { calculation: calculated.calculation, summary: '核对交付' });
  assert.equal(ops.filter(op=>op==='perf_target_list').length,1);
  const review = await service.review('key');
  assert.equal(ops.filter(op=>op==='perf_target_list').length,2);
  assert.equal(review.draft.summary, '核对交付');
  target.visible = false;
  await assert.rejects(service.save('key', { rows: JSON.stringify([{ id, score: 80 }]), confirmation: review.confirmation }));
  assert.equal(vault.size, 0);
  assert.equal((await service.review('key')).draft, undefined);
  await service.disconnect();
  assert.deepEqual(revoked.sort(), ['access_token', 'refresh_token']);
});

test('employee reads suppress a whole sheet on partial visibility and reject mismatched employees, instances or transfers', async t => {
  const { service, connect, ops, list, target, identity, task } = employeeFixture(t);
  await connect();
  list.targets.push({ ...target, targetId: 'other', visible: false });
  list.total++;
  const blocked = await service.read('key');
  assert.equal(blocked.source, 'restricted');
  assert.equal(blocked.canDraft, false);
  assert.doesNotMatch(JSON.stringify(blocked), /首期验收|hidden_target/);
  assert.ok(!ops.includes('perf_target_detail'));
  list.targets.pop();
  await assert.rejects(service.read('key'), /核实/);
  list.total--;
  target.checkRsId = 'unrelated';
  await assert.rejects(service.read('key'), /核实/);
  target.checkRsId = task.checkRsId;
  list.targets[0].userId = 'another';
  await assert.rejects(service.read('key'), /核实/);
  list.targets[0].userId = task.userId;
  Object.defineProperty(target, 'remark', { enumerable: true, get() { task.binding = 'transferred'; return '测试'; } });
  await assert.rejects(service.read('key'), /变化/);
  identity.organization.corpId = 'other';
  await assert.rejects(service.read('key'), /不符/);
  assert.equal(service.connection.status().connected, false);
});

test('wrong OAuth identity is rejected before any employee read and temporary grants are discarded', async t => {
  const { service, connect, ops, identity, revoked } = employeeFixture(t);
  identity.user.userId = 'another';
  assert.match(await connect(), /不符/);
  assert.equal((await service.read('key')).source, 'connect');
  assert.deepEqual(ops, ['org_get_current_user_profile']);
  assert.equal(revoked.length, 2);
});

test('local deadlines and daily briefs share the device day while statistics and attendance stay on Beijing time', async () => {
  const bundle = join(directory, 'display-time.mjs');
  await build({ stdin: { contents: `export { approvalStatsTime } from './src/display-time.ts';
    export { attendanceTime } from './src/application-time.ts';
    export { buildBrief } from './src/ledger/brief.ts';
    export { dueLabel } from './src/ledger/page/native.ts';
    export { todoCounts } from './src/ledger/todo-groups.ts';`, resolveDir: process.cwd() },
    outfile: bundle, bundle: true, format: 'esm', platform: 'node' });
  const originalZone = process.env.TZ;
  const at = Date.parse('2026-12-17T16:05Z');
  const meeting = dueAt => ({ id: 'meeting', status: 'open', kind: 'meeting', dueAt: new Date(dueAt).toISOString() });
  try {
    for (const [zone, localDay, localClock, today] of [
      ['Asia/Shanghai', '12-18', '00:05', false],
      ['Asia/Tokyo', '12-18', '01:05', true],
      ['America/Los_Angeles', '12-17', '08:05', true],
    ]) {
      process.env.TZ = zone;
      // Load fresh formatters in each zone, including both the page and the command.
      const { approvalStatsTime, attendanceTime, buildBrief, dueLabel, todoCounts } =
        await import(pathToFileURL(bundle).href + '?tz=' + encodeURIComponent(zone));
      const now = Date.parse('2026-12-17T15:30Z');
      const task = { category: 'approval', dueAt: at };
      const counts = todoCounts([task, { ...task, dueAt: now - 1 }], now);
      assert.equal(counts.today, Number(today), zone);
      assert.equal(counts.overdue, 1);
      const label = dueLabel(at, now);
      assert.equal(label.includes('今日截止'), today);
      assert.ok(label.includes(localClock), label);
      const brief = buildBrief([meeting(at)], new Date(now));
      assert.equal(brief.timeZone, zone);
      assert.equal(brief.meetings.length, Number(today));
      assert.equal(buildBrief([], new Date(at)).day.slice(0, 5), localDay);
      assert.equal(approvalStatsTime.format(at), '2026-12-18 00:05');
      assert.equal(attendanceTime('2026-12-18 00:05').ms, at);
      if (zone === 'America/Los_Angeles') {
        for (const day of ['2026-03-08', '2026-11-01']) {
          const midnight = new Date(day + 'T00:00:00');
          const next = new Date(midnight);
          next.setDate(midnight.getDate() + 1);
          const late = meeting(next.getTime() - 1);
          const events = [late, meeting(next.getTime())];
          assert.deepEqual(buildBrief(events, midnight).meetings.map(item => item.dueAt), [late.dueAt]);
        }
      }
    }
  } finally {
    if (originalZone === undefined) delete process.env.TZ;
    else process.env.TZ = originalZone;
  }
});

test('today and home count verified tasks once per document, with exclusive local-timezone deadline filters', async () => {
  const bundle = join(directory, 'today-todos.mjs');
  await build({ stdin: { contents: `export { NativeTodos } from './src/ledger/native-todos.ts';
    export { todoCounts } from './src/ledger/todo-groups.ts';
    export { mergeToday } from './src/ledger/brief.ts';`, resolveDir: process.cwd() },
    outfile: bundle, bundle: true, format: 'esm', platform: 'node' });
  const { NativeTodos, todoCounts, mergeToday } = await import(pathToFileURL(bundle).href);
  const now = new Date(2026, 11, 14, 23, 58).getTime();
  const rows = ['1','2','3','4','5','6','7','8','9'].map((taskId, index) => ({
    taskId, subject: '【表单】差旅费报销单', finalStatusStage: 0,
    dueTime: [now + 500, now - 10, now + 120000, null, now + 60000][index] ?? null,
  }));
  const client = {
    account: async () => ({ authenticated: true, corp_id: 'org', user_id: 'me' }),
    pendingTodos: async () => ({ ok: true, data: { todos: rows, count: rows.length, complete: true } }),
    todoDetail: async (_, taskId) => {
      const doc = taskId === '2' ? '1' : taskId;
      const app = new URL('https://yongyou.simbalink.cn/seeyon/wechat/dingding.do');
      app.search = new URLSearchParams({
        method: 'newIndex', clientType: 'pc', corpId: taskId === '6' ? 'other' : 'org',
        html: encodeURIComponent('/seeyon/collaboration/collaboration.do?method=summary&affairId=-' + doc +
          '&openFrom=listPending' + (taskId === '7' ? '&url=evil' : '')),
      });
      const url = ['8','9'].includes(taskId)
        ? 'https://aflow.dingtalk.com/dingtalk/pc/query/pchomepage.htm?corpid=org&procInstId=one' : app.href;
      const pcUrl = 'dingtalk://dingtalkclient/page/link?url=' + encodeURIComponent(url);
      return { success: true, result: { todoDetailModel: {
        ...rows.find(row => row.taskId === taskId), orgId: 1, tenantId: '1', tenantType: 'org', isDone: false,
        bizTag: taskId === '4' ? 'other' : taskId === '5' ? 'DingtalkAttendance' : 'todo_open_dingklxrikuxr6hk1s1c',
        detailUrl: { pcUrl },
      } } };
    },
  };
  const native = new NativeTodos(client, 'org:me', () => true);
  const list = await native.list();
  assert.match(list.warning, /1 项来源待核实/);
  assert.equal(list.items.length, 6);
  assert.deepEqual(todoCounts(list.items, now), {
    approval: 1, assessment: 0, finance: 2, attendance: 1, other: 2, overdue: 1, today: 1,
  });
  assert.equal(list.items[0].dueAt, now - 10);
  assert.doesNotMatch(JSON.stringify(list), /affairId|seeyon|simbalink/);
  const opened = await native.open(list.items[0].key);
  assert.equal(new URL(opened.url).origin, 'https://applink.dingtalk.com');
  for (const row of list.items.filter(item => item.category === 'other')) {
    assert.equal((await native.open(row.key)).url, undefined);
  }
  const order = { ref: 'dingtalk-oa://instances/one', title: '审批', detail: '' };
  const merged = mergeToday({pending:[order,order],followUp:[order],warning:''},list);
  assert.equal(merged.flows.pending.length, 1);
  assert.equal(merged.flows.followUp.length, 0);
  assert.equal(merged.native.items.length, 5);
  assert.equal(merged.native.counts.approval, 1);
  assert.equal(mergeToday(merged.flows, { items: [], warning: 'offline' }).native.counts, undefined);
});

test('native deletion binds one confirmation to the current creator, sole executor, task and revision', async () => {
  const bundle = join(directory, 'native-delete.mjs');
  await build({ entryPoints: ['src/ledger/native-todos.ts'], outfile: bundle, bundle: true, format: 'esm', platform: 'node' });
  const { NativeTodos } = await import(pathToFileURL(bundle).href);
  const row = { taskId: '11', subject: '缺卡提醒', finalStatusStage: 0 };
  const solo = { ...row, creatorId: '24', executorIds: ['24'], participantIds: ['24'], creatorInfo: { userId: 24 },
    executorInfos: [{ userId: 24 }], participantInfos: [{ userId: 24 }], isDone: false, modifiedTime: 123,
    tenantType: 'org', tenantId: '4', orgId: 4, bizTag: 'DingtalkAttendance' };
  let detail, account, creator, executor, complete, receipt, writes;
  const setup = async () => {
    detail = { ...solo };
    account = 'current';
    creator = executor = complete = true;
    writes = 0;
    receipt = () => 'accepted';
    const tasks = new NativeTodos({
      account: async () => ({ authenticated: true, corp_id: 'org', user_id: account }),
      pendingTodos: async (profile, role) => {
        assert.equal(profile, 'org:current');
        const todos = (role === 'creator' ? creator : executor) ? [row] : [];
        return { ok: true, data: { todos, count: todos.length, complete } };
      },
      todoDetail: async () => ({ success: true, result: { todoDetailModel: detail } }),
      deleteTodo: async (profile, id) => {
        assert.deepEqual([profile, id], ['org:current', '11']);
        writes++;
        return receipt();
      },
    }, 'org:current', () => true);
    const [shown] = (await tasks.page()).items;
    assert.equal(shown.canDelete, true);
    const { key } = shown;
    const { confirmationSecret } = await tasks.prepareDelete(key);
    assert.equal(writes, 0);
    return { tasks, key, confirm: () => tasks.confirmDelete(key, confirmationSecret) };
  };
  for (const change of [
    () => { account = 'other'; }, () => { creator = false; }, () => { executor = false; },
    () => { detail.creatorId = '99'; }, () => { detail.executorIds = ['24', '99']; },
    () => { detail.participantIds = ['99']; }, () => { detail.participantInfos = [{ userId: 99 }]; },
    () => { delete detail.participantIds; }, () => { detail.modifiedTime++; },
    () => { detail.isDone = true; }, () => { detail.bizTag = 'todo_open_suite0vlzk2isjaykbwrj'; },
  ]) {
    const { confirm } = await setup();
    change();
    await assert.rejects(confirm());
    await assert.rejects(confirm(), /失效/);
    assert.equal(writes, 0);
  }
  const outdated = await setup();
  const now = Date.now;
  try {
    Date.now = () => now() + 121_000;
    await assert.rejects(outdated.confirm(), /超时/);
    assert.equal(writes, 0);
  } finally { Date.now = now; }
  for (const reply of [() => 'unknown', () => 'denied', () => { throw Error('timeout'); },
    () => 'accepted', () => { executor = complete = false; return 'accepted'; }]) {
    const { tasks, key, confirm } = await setup();
    receipt = reply;
    await assert.rejects(tasks.confirmDelete(key, 'forged'), /失效/);
    const attempt = confirm();
    await assert.rejects(confirm(), /失效/);
    await assert.rejects(attempt, /未确认|未允许/);
    assert.equal(writes, 1);
    if (executor) assert.equal((await tasks.page()).items.length, 1);
  }
});

test('workday keeps all open items, including old and undated ones, across roles and source failures', async () => {
  const bundle = join(directory, 'workday.mjs');
  await build({ stdin: {contents: `
    export { LedgerStore } from './src/ledger/store.ts';
    export { buildBrief, briefMarkdown, mergeToday } from './src/ledger/brief.ts';
    export { planDay, focusCard } from './src/ledger/workday.ts';
    export { renderBoard } from './src/ledger/page/daily-board.ts';
    export { createClassifier } from './src/ledger/classifier.ts';
    export { inboxNotices } from './src/ledger/mail-source.ts';
  `, resolveDir:process.cwd()}, outfile:bundle, bundle:true,format:'esm',platform:'node'});
  const {LedgerStore, buildBrief, briefMarkdown, mergeToday, planDay, focusCard, renderBoard, createClassifier, inboxNotices} = await import(pathToFileURL(bundle).href);
  const store = new LedgerStore(':memory:');
  const now = new Date(2026,11,17,10,20);
  const at = minutes => new Date(now.getTime() + minutes * 60000).toISOString();
  try {
    store.selectProfile('first:same');
    for(let n = 1; n <= 510; n++) store.insert({title:'任务' + n, sourceType:'manual', taskType:'OTHER', dueAt:at(n+100)});
    const old = store.insert({sourceType:'email',taskType:'RESPOND',title:'一个月前客户发来的邮件',receivedAt:at(-45000)});
    const undated = store.insert({sourceType:'email',taskType:'RESPOND',title:'没有时间戳的邮件'});
    const mention = store.insert({sourceType:'dingtalk',taskType:'MENTION',title:'私有群消息',receivedAt:at(-7000)});
    store.insert({sourceType:'dingtalk',kind:'meeting',taskType:'MEETING',title:'已开始',dueAt:at(-2)});
    store.insert({sourceType:'dingtalk',kind:'meeting',taskType:'MEETING',title:'下一场',dueAt:at(5)});
    const brief = buildBrief(store.workspaceRows(now),now);
    const pending = {ref:'oa',title:'六天前发起的合同',detail:'采购',submittedAt:now.getTime()-6*86400000};
    Object.assign(brief,mergeToday({pending:[pending,pending],followUp:[pending],warning:''},{
      items:[
        {key:'x',title:'同一审批',category:'approval',approvalRef:'oa',dueAt:now.getTime()-8000},
        {key:'y',title:'同一审批',category:'approval',approvalRef:'oa',dueAt:now.getTime()-1000},
        {key:'g',title:'补卡核对',category:'attendance',dueAt:null},
        {key:'f',title:'报销 <b>测试</b>',category:'finance',dueAt:null},
        {key:'p',title:'项目交付',category:'approval',dueAt:null},
      ],warning:''}));
    const plan = planDay(brief,'project',now.getTime());
    assert.equal(plan.items.length,517);
    assert.equal(plan.meetings.length,1);
    assert.equal(plan.meetings[0].title,'下一场');
    assert.equal(plan.focus.length,3);
    assert.equal(plan.focus[0].due,now.getTime()-8000);
    assert.equal(plan.late,1);
    for (const id of [old,undated,mention]) assert(plan.items.some(i => i.key==='task:'+id));
    assert.equal(plan.other.some(i=>i.source==='attendance'), true);
    const keys = p=>p.items.map(item=>item.key).sort();
    const finance = planDay(brief,'finance',now.getTime());
    assert.deepEqual(keys(plan),keys(finance));
    assert.equal(new Set(keys(plan)).size,517);
    assert(plan.items.findIndex(i=>i.key==='native:p') < plan.items.findIndex(i=>i.key==='native:f'));
    assert(finance.items.findIndex(i=>i.key==='native:p') > finance.items.findIndex(i=>i.key==='native:f'));
    assert.equal(focusCard(plan,'project',true).partial,true);
    const opts={preferences:{role:'general',fold:true},warnings:[],open:false,selected:'',notes:[],done:0,disabled:[],loading:false};
    assert.doesNotMatch(renderBoard(plan,opts), /<b>测试<\/b>/);
    const empty = planDay(buildBrief([],now),'general',now.getTime());
    assert.match(renderBoard(empty,opts),/业务待办已清/);
    const partial = renderBoard(empty,{...opts,warnings:['审批读取失败']});
    assert.match(partial,/重新同步/);
    assert.doesNotMatch(partial,/待办已清/);
    assert.doesNotMatch(renderBoard(empty,{...opts,loading:true}),/待办已清/);
    assert.doesNotMatch(briefMarkdown(brief,true),/私有群消息|补卡核对/);
    store.selectProfile('other:same');
    assert(!store.workspaceRows(now).some(t=>t.id===mention));
    const classify = createClassifier({labels:[{key:'OPS',label:'业务',keywords:['录卡']}]});
    const email = (subject,text,fromAddr='notice@example.com')=>classify({subject,text,fromAddr,fromName:'test',date:now.toISOString()});
    const response = await email('验收通知','烦请于今天 11:30 前回复确认结果。此邮件为系统自动发送。','no-reply@example.com');
    assert.equal(response.needsAction,true);
    assert.equal(response.dueAt,at(70));
    assert.equal((await email('周报通知','仅供参考，无需回复')).needsAction,false);
    assert.equal((await email('资料','请回复')).needsAction,true);
    assert.equal((await email('录卡','本周第二批')).taskType,'OPS');
    const access = {ls:async ref=>ref==='email://'? [{ref:'email://a'}]:[{ref:'email://a/inbox',name:'INBOX'}],
      read:async()=>[{ref:'email://a/inbox/1',title:'园区通知',text:'仅供参考，无需回复'},
        {ref:'email://a/inbox/2',title:'验收通知',text:'请核对验收结果并回复'}]};
    const inbox = await inboxNotices(access,store);
    assert.deepEqual(inbox.notices.map(n=>n.title),['园区通知']);
  } finally {store.close();}
});

test('daily focus relays identifiers only and invalidates stale cards on workspace and account changes', async () => {
  const bundle=join(directory,'daily-context.mjs');
  await build({entryPoints:['src/ledger/daily-context.ts'],outfile:bundle,bundle:true,format:'esm',platform:'node'});
  const {DailyContext}=await import(pathToFileURL(bundle).href);
  const context=new DailyContext();
  const events=[];
  const id=crypto.randomUUID();
  const run=(operation, input={}, now=1000)=>context.run({operation,id,workspaceId:'ws',...input},(name,data)=>events.push({name,data}),now);
  const card={role:'项目管理',count:1,meetings:0,late:0,partial:false,next:'',picks:[{title:'私密标题',reason:'待审批'}]};
  run('show',{payload:JSON.stringify(card)});
  assert.throws(()=>run('read',{workspaceId:'other'}),/已更新/);
  assert.deepEqual(run('read'),card);
  assert.throws(()=>run('locate',{index:3}),/不存在/);
  run('locate',{index:0});
  assert.equal(events.at(-1).data.index,0);
  run('draft',{payload:'私密草稿'});
  assert.doesNotMatch(JSON.stringify(events),/私密/);
  assert.equal(run('takeDraft').prompt,'私密草稿');
  assert.equal(run('takeDraft').prompt,undefined);
  assert.throws(()=>run('read',{},100000),/已更新/);
  run('show',{payload:JSON.stringify(card)});
  context.clear();
  assert.throws(()=>run('read'),/已更新/);
});
