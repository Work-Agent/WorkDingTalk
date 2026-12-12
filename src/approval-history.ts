import { object, type DingTalkReader } from './dws.js';
import type { reminderJournal } from './approval-followup.js';
import { verifiedPeople } from './dingtalk-people.js';
import { currentApprovalAccount, readEmployeeApproval } from './live-data.js';
import { approvalTime, masked } from './approval-values.js';

type Row = Record<string, unknown>;
const validId = /^[A-Za-z0-9_-]{1,160}$/;
const text = (v: unknown) => typeof v === 'string' ? v.trim() : '';
const identifier = (v: unknown) => Number.isSafeInteger(v) ? String(v) : validId.test(text(v)) ? text(v) : '';
const labels = new Map(Object.entries({
  REVERT_FOR_RESUBMIT: '退回修改', RESUBMIT: '重新提交', RESUBMIT_PROCESS_INSTANCE: '重新提交',
  START_PROCESS_INSTANCE: '发起申请', EXECUTE_TASK_NORMAL: '处理审批', PROCESS_CC: '抄送',
  ADD_REMARK: '评论', ADD_COMMENT: '评论', COMMENT: '评论', REDIRECT_TASK: '转交',
  EXECUTE_TASK_REDIRECT: '转交', EXECUTE_TASK_TRANSFER: '转交', TRANSFER_TASK: '转交',
  TERMINATE_PROCESS_INSTANCE: '终止流程', REVOKE_PROCESS_INSTANCE: '撤销申请',
  FINISH_PROCESS_INSTANCE: '流程结束', REVERT_TASK: '退回', EXECUTE_TASK_REVERT: '退回',
  ADD_SIGN: '加签', APPEND_TASK: '加签', EXECUTE_TASK_ADD_SIGN: '加签', ADD_APPROVER: '加签',
  PROCESS_ADD_SIGN: '加签', ADD_SIGN_BEFORE: '前加签', ADD_SIGN_AFTER: '后加签',
  ADD_SIGN_PARALLEL: '并加签', PROCESS_COPY: '抄送', CC: '抄送',
}));
const outcomes = new Map(Object.entries({
  AGREE: '同意', REFUSE: '拒绝', REJECT: '拒绝', REJECTED: '拒绝', REVERT: '退回', TRANSFER: '转交',
  CANCEL: '撤销', TERMINATED: '已终止', FINISH: '已完成',
}));
function ids(raw: unknown) {
  const items = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  return [...new Set(items.map(v => identifier(object(v)?.userId ?? v)).filter(Boolean))].sort();
}

function event(raw: unknown) {
  const row = object(raw);
  if (!row || masked(row)) return;
  const type = text(row.type ?? row.operationType);
  const result = text(row.result ?? row.operationResult);
  const name = labels.get(type);
  const comment = name === '评论';
  const append = name?.endsWith('加签') === true;
  const cc = name === '抄送';
  const recipientIds = cc ? ids(row.ccUserIds) : append
    ? ids(row.appenderUserIds ?? row.appendUserIds ?? row.addSignUserIds ?? row.actionerUserIds)
    : ids(row.toActionerId ?? row.toUserId);
  return {
    type, result, comment, append, cc, recipientIds, actorId: identifier(row.userId),
    task: identifier(row.taskId), at: approvalTime(row.date ?? row.operationTime),
    node: text(row.activityName) || text(row.showName), note: text(row.remark ?? row.comment),
    actor: text(row.userName), label: name || '流程操作',
    files: Array.isArray(row.attachments) ? row.attachments.flatMap(item => {
      const file = object(item);
      const filename = file && !masked(file) ? text(file.fileName ?? file.name) : '';
      return filename ? [filename] : [];
    }) : [],
  };
}
type Event = NonNullable<ReturnType<typeof event>>;
function events(raw: unknown[]) {
  return raw.map(event).filter((item): item is Event => !!item);
}

export type HistoryItem = {
  label: string; actor: string; node: string; at?: number; note: string; comment: boolean;
  recipients: string[]; files: string[]; active?: boolean;
};
export type ApprovalHistory = { items: HistoryItem[]; warning?: string };
type HistoryClient = Pick<DingTalkReader, 'account' | 'list' | 'detail' | 'contacts' | 'operationRecords'>;

export async function readHistory(client: HistoryClient, id: string, journal?: ReturnType<typeof reminderJournal>): Promise<ApprovalHistory> {
  const owner = await currentApprovalAccount(client);
  const { detail, row } = await readEmployeeApproval(client, owner.profile, id);
  const corpId = owner.profile.split(':')[0]!;
  const warnings: string[] = [];
  // 原单详情保留评论和抄送对象，独立记录接口有时仅返回审批节点。
  let data = detail.operationRecords;
  if (!Array.isArray(data) || !data.length) {
    const response = await client.operationRecords(owner.profile, id);
    const source = object(response.result);
    if (response.success === false || response.ok === false || Number(response.errorCode ?? 0) !== 0 ||
        source?.processInstanceId !== id || (source.corpId !== undefined && source.corpId !== corpId) ||
        !Array.isArray(source.operationRecords)) throw new Error('无法核实此单的流转记录，请稍后重试。');
    data = source.operationRecords;
    warnings.push('原单未返回完整历史，当前仅显示操作记录接口提供的内容，评论可能不全。');
  }
  const raw = data as unknown[];
  const history = events(raw);
  if (history.length !== raw.length) warnings.push('部分记录未提供可显示内容。');
  const current = detail.status === 'RUNNING' && Array.isArray(detail.tasks)
    ? detail.tasks.map(object).filter((t): t is Row => t?.taskStatus === 'RUNNING' && !masked(t)) : [];
  const names = new Map<string, string>([[owner.id, '我']]);
  const applicant = identifier(detail.originatorUserid ?? detail.originatorUserId);
  if (applicant && applicant !== owner.id && applicant === row.originatorId && text(row.originatorName)) names.set(applicant, text(row.originatorName));
  const users = new Set([...history.flatMap(e => [e.actorId, ...e.recipientIds]), ...current.map(t => identifier(t.userId))]);
  const lookup = [...users].filter(user => user && !names.has(user));
  for (let i = 0; i < lookup.length; i += 16) {
    const people = await verifiedPeople({ person: (profile, ids) => client.contacts(profile, ids.split(',')) },
      { profile: owner.profile, corpId, corpName: owner.corpName }, lookup.slice(i, i + 16)).catch(() => []);
    for (const person of people) names.set(person.id, person.name);
  }
  const reminders = journal && applicant === owner.id && row.originatorId === owner.id
    ? await journal.read(owner.profile, id).catch(() => { warnings.push('本机催办记录读取失败。'); return []; }) : [];
  if ((await currentApprovalAccount(client)).profile !== owner.profile) throw new Error('账号已变化，请重新打开原单。');
  const who = (id: string) => names.get(id) || (id ? '员工 ID 尾号 ' + id.slice(-4) : '未提供操作人');
  const items: HistoryItem[] = history.sort((a,b) => (a.at ?? Infinity) - (b.at ?? Infinity)).map(e => {
    const outcome = outcomes.get(e.result);
    const label = outcome && e.type === 'EXECUTE_TASK_NORMAL' ? outcome : e.label;
    return { label, at: e.at, actor: names.get(e.actorId) || e.actor || who(e.actorId), comment: e.comment,
      node: e.node === label ? '' : e.node, note: e.note, recipients: e.recipientIds.map(who), files: e.files };
  });
  for (const reminder of reminders) {
    items.push({ label: '催办', actor: '我', node: '本机应用内 DING · ' + reminder.count + ' 人 · ' +
      (reminder.accepted ? '钉钉已受理，送达情况请在钉钉查看' : '回执待核对，勿重复发送'),
      at: reminder.at, note: '', comment: false, recipients: [], files: [] });
  }
  if (reminders.length) items.sort((a,b) => (a.at ?? Infinity) - (b.at ?? Infinity));
  for (const task of current) {
    items.push({ label:'待处理', actor:who(identifier(task.userId)), node:text(task.activityName ?? task.nodeName),
      at: approvalTime(task.createTime ?? task.taskCreateTime ?? task.startTime), active:true, note:'', comment:false, recipients:[], files:[] });
  }
  return { items, ...(warnings.length ? { warning: warnings.join(' ') } : {}) };
}

// 写前只保留可比对的事件标识。缺少写前证据时不能把旧评论或旧抄送判作刚才的操作。
function key(e: Event) {
  return JSON.stringify([e.type, e.at, e.actorId, e.task, e.recipientIds, e.note]);
}
export function operationBaseline(detail: Row) {
  return Array.isArray(detail.operationRecords) ? events(detail.operationRecords).map(key).sort() : undefined;
}

export function operationEvidence(before: string[] | undefined, after: Row, action: 'comment' | 'append' | 'cc',
  actor: string, task: string | undefined, note: string, people: string[], sentAt: number) {
  if (!before || !Array.isArray(after.operationRecords)) return false;
  const known = new Set(before);
  const covered = new Set<string>();
  for (const item of events(after.operationRecords)) {
    // 钉钉有秒级时间，允许整秒舍入，拒绝历史补录和未来记录。
    if (['FAILED', 'FAIL', 'REFUSE', 'REJECT', 'REJECTED', 'CANCEL', 'CANCELED'].includes(item.result)) continue;
    if (!item.at || item.at < Math.floor(sentAt / 1000) * 1000 || item.at > Date.now() + 1000 ||
        item.actorId !== actor || known.has(key(item)) || (task && item.task && item.task !== task)) continue;
    if (action === 'comment' && item.comment && item.note === note) return true;
    if (!((action === 'cc' && item.cc) || (action === 'append' && item.append))) continue;
    if (item.recipientIds.some(id => !people.includes(id))) continue;
    for (const id of item.recipientIds) covered.add(id);
  }
  return people.length > 0 && people.every(id => covered.has(id));
}
