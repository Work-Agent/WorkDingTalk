import { object, type DingTalkReader } from './dws.js';
import { organizationChoices, verifiedPeople, type OrganizationPerson } from './dingtalk-people.js';
import { operationBaseline, operationEvidence } from './approval-history.js';
import { currentApprovalAccount, readEmployeeApproval } from './live-data.js';
import { operationLabels, positions, rules, type Operation, type OperationChoice, type OperationInput } from './single-review-contract.js';

type Owner = { profile: string; userId: string; corpId: string; corpName: string };
type Client = Pick<DingTalkReader, 'detail' | 'list'> & {
  searchPerson(profile: string, query: string, dimension?: string): Promise<Record<string, unknown>>;
  person(profile: string, id: string): Promise<Record<string, unknown>>;
  taskInfo(profile: string, command: 'revert-activities' | 'ding-info', task: string): Promise<Record<string, unknown>>;
};
type Row = Record<string, unknown>;
const validId = /^[A-Za-z0-9_-]{1,160}$/;
function activeTasks(detail: Row) {
  if (!Array.isArray(detail.tasks)) return [];
  return detail.tasks.flatMap(raw => {
    const row = object(raw);
    if (row?.taskStatus !== 'RUNNING') return [];
    if (row.taskResult !== 'NONE') return [{ id: '', user: '' }];
    const id = typeof row.taskId === 'string' || Number.isSafeInteger(row.taskId) ? String(row.taskId) : '';
    return [{ id, user: typeof row.userId === 'string' ? row.userId : '' }];
  });
}

export function allowedOperations(detail: Row, owner: Owner, task?: string): Operation[] {
  if (detail.status !== 'RUNNING' || (detail.corpId !== undefined && detail.corpId !== owner.corpId)) return [];
  const mine = (detail.originatorUserid ?? detail.originatorUserId) === owner.userId;
  const actions: Operation[] = [];
  if (task) actions.push('revert', 'append');
  if (mine) actions.push('revoke');
  if (task || mine) actions.push('comment', 'cc');
  const active = activeTasks(detail);
  if (mine && active.length && active.every(t => t.user !== owner.userId && validId.test(t.user) && /^\d+$/.test(t.id))) actions.push('remind');
  return actions;
}

function personLabel(person: OrganizationPerson) {
  return [person.name, ...person.departments, '员工 ID 尾号 ' + person.id.slice(-4)].join(' · ');
}

async function targets(client: Client, profile: string, taskId: string) {
  const response = await client.taskInfo(profile, 'revert-activities', taskId);
  const list = object(response.result)?.instRevertActivities;
  if (response.success === false || response.ok === false || Number(response.dingOpenErrcode ?? 0) !== 0 || !Array.isArray(list)) throw new Error('无法核实可退回节点。');
  return list.flatMap(raw => {
    const node = object(raw);
    const id = node?.activityId;
    const action = node?.revertAction;
    if (typeof id !== 'string' || !validId.test(id) ||
      (id === 'sid-startevent' ? action !== 'REVERT_FOR_RESUBMIT' : action !== 'REVERT_FOR_APPROVAL')) return [];
    const name = id === 'sid-startevent' ? '发起人（补充后重提）' : node?.activityName;
    if (typeof name !== 'string' || !name.trim()) return [];
    const contacts = Array.isArray(node?.actualActioners) && node.actualActioners.length ? node.actualActioners : node?.activityActioners;
    const people = Array.isArray(contacts) ? contacts.flatMap(raw => {
      const person = object(raw);
      return typeof person?.name === 'string' ? [person.name + (typeof person.emplId === 'string' ? '（尾号 ' + person.emplId.slice(-4) + '）' : '')] : [];
    }) : [];
    return [{ id, action: String(action), label: [name, ...people].join(' · ') }];
  });
}

export async function operationContext(client: Client, owner: Owner, id: string, action: Operation,
  verify: (detail: Row) => Promise<{taskId: string} | undefined>) {
  const { detail, payload, row } = await readEmployeeApproval(client, owner.profile, id);
  const originator = detail.originatorUserid ?? detail.originatorUserId;
  if ((row.originatorId !== undefined && row.originatorId !== originator) ||
      payload.success === false || payload.ok === false || (row.corpId !== undefined && row.corpId !== owner.corpId) ||
      (row.status !== undefined && row.status !== 'RUNNING')) throw new Error('无法核实当前组织的审批状态。');
  const task = action === 'revoke' || action === 'remind' ? undefined : await verify(detail);
  if (!allowedOperations(detail, owner, task?.taskId).includes(action)) throw new Error('当前账号无此操作权限或审批节点已变化。');
  const title = detail.processInstanceTitle ?? detail.title ?? row.title;
  const tasks = activeTasks(detail).sort((a,b) => a.id.localeCompare(b.id));
  return { task: task?.taskId, title: typeof title === 'string' ? title : '钉钉审批单', tasks,
    originator, code: detail.processCode,
    baseline: ['comment', 'cc', 'append'].includes(action) ? operationBaseline(detail) : undefined };
}

export async function operationChoices(client: Client, owner: Owner, action: Operation, task: string | undefined, query: string): Promise<OperationChoice[]> {
  if (action === 'revert' && task) {
    const list = await targets(client, owner.profile, task);
    if (!list.length) throw new Error('钉钉当前没有可退回的节点。');
    return list.map(({ id, label }) => ({ id, label }));
  }
  if (!['cc','append'].includes(action) || !query || query.length > 80 || /[\u0000-\u001f]/.test(query)) throw new Error('请填写姓名或部门。');
  return (await organizationChoices(client, owner, query)).filter(p => p.id !== owner.userId)
    .map(person => ({ id: person.id, label: personLabel(person) }));
}

export async function planOperation(client: Client, owner: Owner, id: string, action: Operation, note: string,
  input: OperationInput, context: Awaited<ReturnType<typeof operationContext>>, robot: () => Promise<string | undefined>) {
  const { task, tasks } = context;
  const details = [owner.corpName || owner.corpId, '单号 · ' + id];
  const instance = ['--instance-id', id];
  const remark = note ? ['--remark', note] : [];
  let args: string[];
  let lock: string;
  const identities: OrganizationPerson[] = [];
  if (action === 'revert') {
    const nodes = (await targets(client, owner.profile, task!)).filter(t => t.id === input.target);
    if (nodes.length !== 1) throw new Error('请重新选择钉钉允许退回的节点。');
    const target = nodes[0]!;
    details.push('退回至 · ' + target.label);
    args = ['revert-task', ...instance, '--task-id', task!, '--target-activity-id', target.id, '--action', target.action, ...remark];
    lock = task!;
  } else if (action === 'revoke') {
    details.push('撤销后当前申请将停止流转。');
    args = ['revoke', ...instance, ...remark];
    lock = 'revoke/' + id;
  } else if (action === 'comment') {
    if (!note) throw new Error('请填写评论内容。');
    args = ['oa-comments', ...instance, '--content', note];
    lock = JSON.stringify([action, id, tasks, note]);
  } else if (action === 'remind') {
    const code = await robot();
    if (!code || !validId.test(code)) throw new Error('请在今日日清设置中为当前组织和账号填写催办机器人编码。');
    if (!note) throw new Error('请填写催办消息。');
    const ids = new Set<string>();
    for (const t of tasks) {
      const answer = await client.taskInfo(owner.profile, 'ding-info', t.id);
      if (answer.ok === false || answer.success === false || Number(answer.dingOpenErrcode ?? 0) !== 0 || object(answer.result)?.userId !== t.user) {
        throw new Error('钉钉返回的催办对象与当前审批人不一致。');
      }
      ids.add(t.user);
    }
    identities.push(...await verifiedPeople(client, owner, [...ids]));
    if (!ids.size || identities.length !== ids.size) throw new Error('未能核实当前审批人的组织和身份。');
    details.push('应用内 DING · ' + identities.map(personLabel).join('、'), '仅发送下方消息，请核对是否包含敏感内容。');
    args = ['ding','message','send','--type','app','--robot-code',code,'--users',[...ids].join(','),'--content',note];
    lock = JSON.stringify([action, id, tasks, Math.floor((Date.now() + 8 * 3600000) / 86400000)]);
  } else {
    const choices = input.people;
    if (!Array.isArray(choices) || !choices.length || choices.some(p => typeof p?.id !== 'string' ||
        !validId.test(p.id) || p.id === owner.userId) || new Set(choices.map(p => p.id)).size !== choices.length) {
      throw new Error('请从本组织通讯录选择其他同事，不能重复选人。');
    }
    const ids = choices.map(p => p.id);
    identities.push(...await verifiedPeople(client, owner, ids));
    if (identities.length !== ids.length || identities.some((p,i) => personLabel(p) !== choices[i]?.label)) {
      throw new Error('人员或所属部门已变化，请重新选人。');
    }
    details.push(operationLabels[action] + '给 · ' + identities.map(personLabel).join('、'));
    if (action === 'append') {
      const position = input.position as keyof typeof positions;
      const rule = input.rule as keyof typeof rules;
      if (typeof position !== 'string' || typeof rule !== 'string' || !Object.hasOwn(positions, position) || !Object.hasOwn(rules, rule)) throw new Error('请选择加签位置和审批规则。');
      details.push(positions[position] + ' · ' + rules[rule]);
      args = ['append-task', ...instance, '--task-id', task!, '--type', position, '--appender-user-ids', ids.join(','),
        '--activate-type', rule === 'sequential' ? 'ONE_BY_ONE' : 'ALL', '--agree-all', String(rule !== 'any')];
    } else {
      details.push('抄送人将能查看审批内容，请核对范围。');
      args = ['oa-cc-noticer', ...instance, '--users', ids.join(',')];
    }
    lock = JSON.stringify([action, id, task, [...ids].sort()]);
  }
  return { args: action === 'remind' ? args : ['oa','approval',...args], details, lock, context, identities, note };
}

type OperationPlan = Awaited<ReturnType<typeof planOperation>>;
export type OperationReceipt = { plan: OperationPlan; sentAt: number };
type CheckClient = Pick<DingTalkReader, 'detail' | 'list' | 'account'>;
const uncertain = { confirmed: false, message: '结果尚未核实，请先在钉钉核对，勿重复提交。' };
export async function checkOperation(client: CheckClient, profile: string, id: string, action: Operation, { plan, sentAt }: OperationReceipt) {
  if (action !== 'comment' && action !== 'append' && action !== 'cc') return uncertain;
  const owner = await currentApprovalAccount(client);
  if (owner.profile !== profile) throw new Error('钉钉账号已切换，请重新打开。');
  const { detail, row } = await readEmployeeApproval(client, profile, id);
  const same = detail.processCode === plan.context.code && (detail.originatorUserid ?? detail.originatorUserId) === plan.context.originator
    && (row.originatorId === undefined || row.originatorId === plan.context.originator);
  if (!same || (await currentApprovalAccount(client)).profile !== profile) return uncertain;
  const verified = operationEvidence(plan.context.baseline, detail, action, owner.id, plan.context.task,
    plan.note, plan.identities.map(person => person.id), sentAt);
  if (!verified) return { confirmed: false, recheck: true, message: '尚未找到与本次操作一致的新记录。可稍后重新核验，不会再次提交。' };
  return { confirmed: true, message: '已在钉钉原单核实本次' + operationLabels[action] + '记录。' };
}

export async function runOperation(client: CheckClient & {
  executeOperation(profile: string, args: string[]): Promise<Row>;
}, profile: string, id: string, action: Operation, receipt: OperationReceipt) {
  const { plan } = receipt;
  try {
    const result = await client.executeOperation(profile, plan.args);
    if ((result.success !== true && result.ok !== true) || result.success === false || result.ok === false ||
      result.result === false || result.data === false || result.error || Number(result.dingOpenErrcode ?? 0) !== 0 ||
      object(result.result)?.success === false || object(result.data)?.success === false ||
      Number(result.errcode ?? 0) !== 0 || Number(result.errorCode ?? 0) !== 0) return uncertain;
    if (action === 'remind') return { confirmed: true, message: '钉钉已受理应用内催办，送达情况请在钉钉查看。' };
    if (action === 'append' || action === 'cc' || action === 'comment') {
      return await checkOperation(client, profile, id, action, receipt);
    }
    const response = await client.detail(id, profile);
    const after = object(response.result);
    if (response.success === false || response.ok === false || after?.processInstanceId !== id) return uncertain;
    if (action === 'revoke' && !['TERMINATED','CANCELED','CANCELLED','REVOKED'].includes(String(after.status))) return uncertain;
    if (action === 'revert' && (!Array.isArray(after.tasks) || !after.tasks.some(raw => {
      const t = object(raw);
      return t && String(t.taskId) === plan.context.task && ['COMPLETED','CANCELED','TERMINATED','CANCELLED'].includes(String(t.taskStatus));
    }))) return uncertain;
    return { confirmed: true, message: '钉钉已受理' + operationLabels[action] + '，以钉钉原单记录为准。' };
  } catch {
    return { ...uncertain, recheck: ['comment','cc','append'].includes(action) };
  }
}
