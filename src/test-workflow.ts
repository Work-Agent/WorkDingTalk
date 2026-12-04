import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { batchTaskReservation } from './batch-attempts.js';
import { normalizeTemplate, type BatchTarget } from './batch.js';
import type { BatchItem } from './batch-contract.js';
import { submittedRef } from './approval.js';
import { DingTalkReader, object } from './dws.js';
import { records } from './live-data.js';
import type { Confirmation, TestAction, TestField, TestForm, TestPerson, TestScope } from './test-contract.js';

const instancePrefix = 'dingtalk-oa://instances/';
const confirmLifetime = 3 * 60_000;
const actions = { create: '发起申请', approve: '通过', reject: '拒绝', transfer: '转交' } as const;
const widgets: Record<string, TestField['input']> = {
  TextField: 'text', TextareaField: 'textarea', NumberField: 'number',
  MoneyField: 'number', DDDateField: 'date', DDSelectField: 'select',
};

type FormValues = Record<string, string>;
type CreateInput = { department: string; values: FormValues; selections: FormValues };
type ReviewInput = { action: Exclude<TestAction, 'create'>; instance: string; remark: string; recipient?: string };
type Route = { lines: string[]; nodes: NonNullable<Confirmation['selections']>; identity: string };
type VerifiedScope = TestScope & { organizationName: string; profile: string };
type Write = { type: 'create'; input: CreateInput; route: string }
  | { type: 'review'; input: ReviewInput; taskId: string };

class TestClient extends DingTalkReader {
  account() { return this.json(['auth', 'status', '--readonly']); }
  departments(profile: string) { return this.json(['contact', 'user', 'get-self', '--profile', profile]); }
  person(id: string, profile: string) { return this.json(['contact', 'user', 'get', '--ids', id, '--profile', profile]); }
  schema(code: string, profile: string) { return this.json(['oa', 'approval', 'form-schema', '--process-code', code, '--profile', profile]); }
  tasks(id: string, profile: string) { return this.json(['oa', 'approval', 'tasks', '--instance-id', id, '--profile', profile]); }
  reviewDetail(id: string, profile: string) { return this.json(['oa', 'approval', 'detail', '--instance-id', id, '--profile', profile]); }
  forecast(code: string, department: string, values: FormValues, profile: string) {
    return this.json(['oa', 'approval', 'forecast-process', '--process-code', code,
      '--dept-id', department, '--form-values', JSON.stringify(values), '--profile', profile]);
  }
  create(code: string, input: CreateInput, profile: string) {
    if (!Object.keys(input.selections).length) {
      return this.json(['oa', 'approval', 'create-instance', '--yes', '--profile', profile,
        '--process-code', code, '--dept-id', input.department, '--form-values', JSON.stringify(input.values)],
      true);
    }
    return this.json(['oa', 'approval', 'create-instance', '--yes', '--profile', profile, '--request', JSON.stringify({
      processCode: code,
      deptId: Number(input.department),
      formComponentValues: Object.entries(input.values).map(([name, value]) => ({ name, value })),
      targetSelectActioners: Object.entries(input.selections).map(([actionerKey, id]) => ({
        actionerKey, actionerStaffIds: [id],
      })),
    })], true);
  }
  review(input: ReviewInput, taskId: string, profile: string) {
    const remark = input.remark ? ['--remark', input.remark] : [];
    const args = input.action === 'transfer'
      ? ['redirect-task', '--task-id', taskId, '--to-actioner-id', input.recipient!, ...remark]
      : [input.action, '--instance-id', input.instance, '--task-id', taskId, ...remark];
    return this.json(['oa', 'approval', ...args, '--yes', '--profile', profile], true);
  }
}

function value(row: Record<string, unknown> | undefined, ...keys: string[]): string {
  for (const key of keys) {
    const cell = row?.[key];
    if (typeof cell === 'string' && cell.trim()) return cell.trim();
    if (typeof cell === 'number' && Number.isSafeInteger(cell)) return String(cell);
  }
  return '';
}

function stringMap(raw: string): FormValues {
  let values: Record<string, unknown> | undefined;
  try { values = object(JSON.parse(raw || '{}')); } catch { /* invalid JSON */ }
  if (!values || Object.values(values).some((entry) => typeof entry !== 'string')) {
    throw new Error('表单值格式不正确。');
  }
  return values as FormValues;
}

function yes(value: unknown): boolean {
  return value === true || value === 'true';
}

function list(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(object).filter((entry) => entry !== undefined) : [];
}

export function formOf(payload: unknown, scope: TestScope): Pick<TestForm, 'title' | 'fields'> {
  const schema = records(payload).find((row) => row.content !== undefined &&
    (row.processCode === undefined || row.processCode === scope.processCode));
  if (!schema) throw new Error('钉钉没有返回指定测试流程的表单。');
  let content = schema.content;
  if (typeof content === 'string') {
    try { content = JSON.parse(content); } catch { throw new Error('钉钉表单结构无法识别。'); }
  }
  const components = Array.isArray(content) ? content : object(content)?.items;
  if (!Array.isArray(components)) throw new Error('钉钉表单控件清单无法识别。');
  const fields: TestField[] = [];
  for (const row of list(components)) {
    const props = object(row.props);
    const type = value(row, 'componentName', 'componentType');
    const name = value(props, 'label');
    const required = yes(props?.required) || list(props?.validate).some((entry) => yes(entry.required) || entry.type === 'required');
    if (type === 'TextNote' || type === 'CalculateField' || type === 'SeqNumberField') continue;
    const input = widgets[type];
    if (!input || !name) {
      if (required) throw new Error('测试表单含未支持的必填控件' + (name ? '「' + name + '」' : '') + '。');
      continue;
    }
    if (fields.some((field) => field.name === name)) throw new Error('表单含同名控件，请选用标签唯一的测试流程。');
    const options = input === 'select'
      ? (Array.isArray(props?.options) ? props.options : []).map((option) => typeof option === 'string'
        ? option : value(object(option), 'value', 'label')).filter(Boolean)
      : undefined;
    if (input === 'select' && !options?.length) {
      if (required) throw new Error('无法读取必填选项「' + name + '」。');
      continue;
    }
    fields.push({ name, input, required, ...(options ? { options } : {}) });
  }
  return { title: value(schema, 'processName', 'name', 'title') || scope.processCode, fields };
}

function validatedValues(fields: TestField[], input: FormValues): FormValues {
  const known = new Set(fields.map((field) => field.name));
  if (Object.keys(input).some((key) => !known.has(key))) throw new Error('表单控件已变化，请重新加载。');
  const values: Array<[string, string]> = [];
  for (const field of fields) {
    const entry = (input[field.name] ?? '').trim();
    if (!entry) {
      if (field.required) throw new Error('请填写「' + field.name + '」。');
      continue;
    }
    if (entry.length > 65_535) throw new Error('「' + field.name + '」过长。');
    if (field.input === 'number' && !/^-?(?:\d+)(?:\.\d+)?$/.test(entry)) throw new Error('「' + field.name + '」须填写数字。');
    if (field.input === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(entry)) throw new Error('「' + field.name + '」日期格式无效。');
    if (field.options && !field.options.includes(entry)) throw new Error('「' + field.name + '」选项已变化。');
    values.push([field.name, entry]);
  }
  return Object.fromEntries(values);
}

function routeOf(payload: unknown, config: TestScope): Route {
  const forecast = records(payload).find((row) => row.forecastSuccess === true && Array.isArray(row.workflowActivityRuleVOs));
  if (!forecast) throw new Error('钉钉没有返回成功的流程预测，无法提交。');
  const rules = list(forecast.workflowActivityRuleVOs);
  const lines: string[] = [];
  const nodes: Route['nodes'] = [];
  const fingerprints: string[][] = [];
  const allowed = new Set([config.accountId, ...config.people.map((person) => person.id)]);
  for (const row of rules) {
    const actor = object(row.workflowActor);
    const type = value(row, 'activityType') || value(actor, 'actorType');
    const name = value(row, 'activityName') || type;
    const participants = list(row.activityActioners);
    const identities = participants.map((record) => value(record, 'emplId', 'userId', 'user_id'));
    const names = participants.map((record) => value(record, 'name', 'userName') || value(record, 'emplId', 'userId'));
    if (identities.some((id) => !allowed.has(id))) throw new Error('流程预测含未指定的审批人或抄送人，不能发起测试。');
    if (yes(row.targetSelect) || type === 'target_select') {
      const key = value(actor, 'actorKey');
      if (!key || nodes.some((node) => node.key === key)) throw new Error('钉钉返回的自选节点无法确认。');
      const required = actor?.required !== false && actor?.required !== 'false';
      nodes.push({ key, name: name || '自选节点', required });
      fingerprints.push([value(row, 'activityId'), type, key, String(required)]);
      continue;
    }
    if (/approv|notif/i.test(type) && (!participants.length || identities.some((id) => !id))) {
      throw new Error('流程预测中的审批人或抄送人无法确认。');
    }
    if (name) lines.push(name + (names.length ? ' · ' + names.join('、') : ''));
    fingerprints.push([value(row, 'activityId'), type, ...identities]);
  }
  if (!rules.length || (!lines.length && !nodes.length)) throw new Error('流程预测未返回可确认的节点。');
  return { lines, nodes, identity: JSON.stringify(fingerprints) };
}

export function makeTestWorkflow(
  client: TestClient,
  scope: TestScope | null,
  reserveBatchTask?: (profile: string, taskId: string) => Promise<boolean>,
) {
  let prepared: { token: string; ref: string; expires: number; write: Write } | undefined;
  let writing = false;
  const testInstances = new Set(scope?.instances ?? []);

  async function account(): Promise<VerifiedScope> {
    if (!scope) throw new Error('尚未配置测试流程，写入已关闭。');
    const status = await client.account();
    if (status.authenticated !== true || status.corp_id !== scope.organizationId || status.user_id !== scope.accountId) {
      throw new Error('当前钉钉账号与测试包指定账号不一致。');
    }
    return { ...scope, organizationName: value(status, 'corp_name'), profile: scope.organizationId + ':' + scope.accountId };
  }

  async function form(): Promise<TestForm> {
    const config = await account();
    const [response, employee] = await Promise.all([client.schema(config.processCode, config.profile), client.departments(config.profile)]);
    const info = records(employee).find((row) => Array.isArray(row.depts) && value(row, 'orgUserId', 'userId') === config.accountId
      && value(row, 'corpId', 'orgId') === config.organizationId);
    const departments = list(info?.depts).map((dept) => ({ id: value(dept, 'deptId', 'id'), name: value(dept, 'deptName', 'name') }))
      .filter((dept) => /^\d+$/.test(dept.id) && dept.name);
    if (!departments.length) throw new Error('无法核验当前账号的发起部门。');
    return { ...formOf(response, config), departments, people: config.people };
  }

  async function verifyPerson(id: string, config: VerifiedScope): Promise<TestPerson> {
    const target = config.people.find((person) => person.id === id);
    if (!target) throw new Error('请选用已明确指定的测试人员。');
    const details = await client.person(id, config.profile);
    const employee = records(details).find((row) => {
      if (value(row, 'orgUserId', 'userId') !== id) return false;
      const organizationId = value(row, 'orgId', 'corpId');
      return organizationId ? organizationId === config.organizationId
        : Boolean(config.organizationName && value(row, 'orgName') === config.organizationName);
    });
    const verifiedName = value(employee, 'orgUserName', 'userName', 'name');
    if (!verifiedName || verifiedName !== target.name) throw new Error('测试人员的身份与钉钉通讯录不一致。');
    return target;
  }

  async function creation(input: CreateInput, config: VerifiedScope) {
    const schema = await form();
    const department = schema.departments.find((item) => item.id === input.department);
    if (!department) throw new Error('请选择已核验的发起部门。');
    const values = validatedValues(schema.fields, input.values);
    const route = routeOf(await client.forecast(config.processCode, input.department, values, config.profile), config);
    const unexpected = Object.keys(input.selections).some((key) => !route.nodes.some((node) => node.key === key));
    if (unexpected) throw new Error('流程自选节点有变化，请重新预测。');
    const choices: string[] = [];
    const selected: FormValues = Object.create(null);
    let missing = false;
    for (const node of route.nodes) {
      const id = input.selections[node.key];
      if (id) {
        const person = await verifyPerson(id, config);
        selected[node.key] = person.id;
        choices.push(node.name + ' · ' + person.name);
      } else {
        if (node.required) missing = true;
        choices.push(node.name + (node.required ? ' · 需选测试人员' : ' · 不设置'));
      }
    }
    return { schema, department, values, route, choices, selected, missing };
  }

  function stage(ref: string, write: Write, title: string, lines: string[]): Confirmation {
    if (writing) throw new Error('已有一次审批操作正在执行。');
    const token = randomUUID();
    prepared = { token, ref, write, expires: Date.now() + confirmLifetime };
    return { confirmationSecret: token, title, lines };
  }

  function instanceId(ref: string): string {
    if (!ref.startsWith(instancePrefix)) throw new Error('请打开要联调的测试单。');
    const id = decodeURIComponent(ref.slice(instancePrefix.length));
    if (!/^[a-zA-Z0-9_-]{1,160}$/.test(id)) throw new Error('钉钉实例 ID 无效。');
    return id;
  }

  async function reviewTarget(instance: string, config: VerifiedScope): Promise<{ title: string; taskId: string }> {
    if (!testInstances.has(instance)) throw new Error('该单据未列入本次联调范围。');
    const detail = object((await client.reviewDetail(instance, config.profile)).result);
    if (!detail || detail.processInstanceId !== instance || detail.processCode !== config.processCode) {
      throw new Error('该单据不属于指定的钉钉测试流程。');
    }
    if (value(detail, 'status') !== 'RUNNING') throw new Error('这张测试单已结束或已不可操作。');
    const tasks = await client.tasks(instance, config.profile);
    const knownIds = new Set(list(object(tasks.result)?.taskIdList).map((row) => value(row, 'taskId')));
    const matching = list(detail.tasks).filter((task) => task.userId === config.accountId
      && task.taskStatus === 'RUNNING' && task.taskResult === 'NONE');
    const taskId = value(matching[0], 'taskId');
    if (matching.length !== 1 || !/^\d+$/.test(taskId) || !knownIds.has(taskId)) {
      throw new Error('无法确认一个属于当前账号的唯一待审批任务。');
    }
    return { title: value(detail, 'processInstanceTitle', 'title') || instance, taskId };
  }

  return {
    async batchTargets(template: string): Promise<BatchTarget[]> {
      const config = await account();
      const schema = object((await client.schema(config.processCode, config.profile)).result);
      const name = value(schema, 'processName', 'name', 'title');
      if (!name || schema?.processCode !== config.processCode) throw new Error('无法核验指定测试流程。');
      if (normalizeTemplate(template) !== normalizeTemplate(name)) {
        throw new Error('本安装包仅允许联调「' + name + '」。');
      }
      const targets: BatchTarget[] = [];
      for (const instance of testInstances) {
        try {
          const target = await reviewTarget(instance, config);
          const title = target.title === instance ? name : target.title;
          targets.push({ ref: instancePrefix + encodeURIComponent(instance), title: title + ' · ' + instance, identity: target.taskId });
        } catch { /* 当前不可核验的单据不会进入确认单 */ }
      }
      return targets;
    },

    async approveBatchTarget(target: BatchTarget): Promise<Pick<BatchItem, 'status' | 'message'>> {
      if (writing) return { status: 'skipped', message: '已有审批命令正在执行。' };
      writing = true;
      try {
        const instance = instanceId(target.ref);
        const config = await account();
        const current = await reviewTarget(instance, config).catch(() => undefined);
        if (current?.taskId !== target.identity) return { status: 'skipped', message: '待办状态已变化或无法核验。' };
        if (reserveBatchTask && !await reserveBatchTask(config.profile, current.taskId)) {
          return { status: 'skipped', message: '这条任务已有批量写入尝试，请核对原单状态。' };
        }
        const reply = await client.review({ action: 'approve', instance, remark: '' }, current.taskId, config.profile);
        if ((reply.success !== true && reply.ok !== true) || reply.result === false || reply.data === false) {
          return { status: 'uncertain', message: '钉钉回执未确认，请核对原单。' };
        }
        const detail = object((await client.reviewDetail(instance, config.profile)).result);
        const processed = list(detail?.tasks).some((task) => value(task, 'taskId') === current.taskId
          && task.userId === config.accountId && task.taskStatus === 'COMPLETED' && task.taskResult === 'AGREE');
        return processed ? { status: 'approved' } : { status: 'uncertain', message: '已收到回执，钉钉详情尚未确认通过。' };
      } finally { writing = false; }
    },

    async options(ref: string) {
      if (!scope) return { enabled: false, people: [] };
      try {
        const config = await account();
        await reviewTarget(instanceId(ref), config);
        return { enabled: true, people: config.people.filter((person) => person.id !== config.accountId) };
      } catch { return { enabled: false, people: [] }; }
    },

    form,

    async prepareCreate(ref: string, department: string, values: string, selections: string): Promise<Confirmation> {
      prepared = undefined;
      if (ref !== submittedRef) throw new Error('请从「我发起的」打开测试申请表单。');
      const config = await account();
      const input = { department, values: stringMap(values), selections: stringMap(selections) };
      const { schema, department: verified, route, values: clean, choices, selected, missing } = await creation(input, config);
      const lines = ['测试流程 · ' + schema.title, '发起部门 · ' + verified.name,
        ...Object.entries(clean).map(([key, cell]) => key + ' · ' + cell), ...route.lines, ...choices];
      if (missing) {
        return { title: '请选择测试流程的处理人', lines, selections: route.nodes, people: config.people };
      }
      return stage(ref, { type: 'create', input: { ...input, values: clean, selections: selected }, route: route.identity },
        '确认发起真实测试申请', lines);
    },

    async prepareReview(ref: string, action: Exclude<TestAction, 'create'>, remark: string, recipient: string) {
      prepared = undefined;
      if (!['approve', 'reject', 'transfer'].includes(action)) throw new Error('审批动作无效。');
      const config = await account();
      const instance = instanceId(ref);
      const target = await reviewTarget(instance, config);
      const reason = remark.trim();
      if (reason.length > 500 || (action === 'reject' && !reason)) throw new Error('请填写 1 至 500 字的拒绝理由。');
      if (action === 'transfer' && recipient === config.accountId) throw new Error('请选择另一位已指定的测试人员接收转交。');
      const person = action === 'transfer' ? await verifyPerson(recipient, config) : undefined;
      const input: ReviewInput = { action, instance, remark: reason, ...(person ? { recipient: person.id } : {}) };
      return stage(ref, { type: 'review', input, taskId: target.taskId }, '确认' + actions[action] + '测试单', [
        target.title, '实例 · ' + instance, '任务 · ' + target.taskId,
        ...(reason ? ['说明 · ' + reason] : []), ...(person ? ['转交给 · ' + person.name] : []),
      ]);
    },

    async confirm(ref: string, token: string) {
      const intent = prepared;
      if (!intent || intent.ref !== ref || intent.token !== token || intent.expires < Date.now() || writing) {
        throw new Error('确认无效或已过期，请重新核对。');
      }
      prepared = undefined;
      writing = true;
      try {
        const config = await account();
        const write = intent.write;
        if (write.type === 'create') {
          const { route, missing, values } = await creation(write.input, config);
          if (route.identity !== write.route || missing
            || JSON.stringify(values) !== JSON.stringify(write.input.values)) {
            throw new Error('表单或流程走向已变化，请重新确认。');
          }
          const result = await client.create(config.processCode, write.input, config.profile);
          const id = value(result, 'result') || records(result).map((row) => value(row, 'processInstanceId', 'instanceId')).find(Boolean);
          if (!id || !/^[a-zA-Z0-9_-]{1,160}$/.test(id)) throw new Error('钉钉未返回审批实例 ID，请先在钉钉核对，避免重复发起。');
          testInstances.add(id);
          return { title: '测试申请已提交', instance: id };
        }

        const target = await reviewTarget(write.input.instance, config);
        if (target.taskId !== write.taskId) throw new Error('待审批任务已变化，请重新确认。');
        if (write.input.recipient) await verifyPerson(write.input.recipient, config);
        const response = await client.review(write.input, write.taskId, config.profile);
        if ((response.success !== true && response.ok !== true) || response.result === false || response.data === false) {
          throw new Error('钉钉未确认操作成功，请先核对单据状态。');
        }
        return { title: '钉钉已返回' + actions[write.input.action] + '回执', instance: write.input.instance };
      } finally {
        writing = false;
      }
    },
  };
}

export function activateTestWorkflow(directory: string, scope: TestScope | null) {
  return makeTestWorkflow(new TestClient(directory), scope, batchTaskReservation(join(directory, '..')));
}
