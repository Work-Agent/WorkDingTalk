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
  await assert.rejects(command('snapshot', input), /无权查看/);
  await assert.rejects(command('resolveApprovalLink', { url }), /无权查看/);
  await assert.rejects(command('approvalProgress', input), /无权查看/);
  await assert.rejects(workstudio.resources.approvals.read(ref(id)), /无权查看/);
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
  assert.deepEqual(await review.options(original), { available: true });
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
    async forms() { return { result: { hasMore: false, processCodeList: [{ processCode, processName: '加班' }] } }; },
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
  const durations = [];
  const app = makeApplications({
    async account() { return { authenticated: true, corp_id: 'org', user_id: 'employee' }; },
    async forms() { return { result: { hasMore: false, processCodeList: [{ processCode: code, processName: '出差申请' }] } }; },
    async self() { return [{ corpId: 'org', userId: 'employee', orgUserName: '员工', depts: [{ deptId: 42, deptName: '产品部' }] }]; },
    async schema() { return { result: { processCode: code, content: schema } }; },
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
  assert.deepEqual(checked.review.lines, ['部门主管审批 · 审批人甲']);
  assert.deepEqual(durations, [2, 1]);
  await assert.rejects(app.confirm(draft.ref, checked.revision), /申请状态/);
  responseUser = 'another-employee';
  const mismatched = await app.preview(draft.ref, checked.revision, values, '42', {});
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
  const initial = await run('today');
  assert.doesNotMatch(initial.text, /本地便签/);
  assert.equal(initial.brief.flows.pending[0].ref, ref('order'));
  assert.match(initial.text, /采购申请/);
  assert.equal(initial.brief.mentions[0].title, '组织一');
  const original = initial.brief.mentions[0].id;
  pending = false;
  const synced = await run('sync');
  assert.match(synced.errors[0], /offline/);
  assert.equal(synced.calendar.ok, true);
  assert.deepEqual(synced.flows.pending, []);
  let finish;
  calendar = new Promise((resolve) => { finish = resolve; });
  const oldSync = run('dws.sync');
  await setImmediate();
  await run('switchProfile', { profile: 'second:same' });
  assert.equal((await run('dws.status')).profile, '员工 · second');
  assert.equal(listeners[0].stopped, true);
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
  await run('notify.configure', robot);
  const saved = await run('status');
  assert.equal(saved.config.workNotifyHasSecret, true);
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
