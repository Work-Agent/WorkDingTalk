import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { object, type DingTalkReader } from './dws.js';
import { approvalIdFromLink, currentApprovalAccount, readEmployeeApproval } from './live-data.js';
import { approvalTime, masked } from './approval-values.js';
import type { ReminderEntry } from './overview-contract.js';

type Row = Record<string, unknown>;
const eventTime = (row: Row) => approvalTime(row.date ?? row.operationTime) ?? 0;
const returned = new Set(['REVERT_TASK', 'EXECUTE_TASK_REVERT', 'REVERT_FOR_RESUBMIT', 'REVERT']);
const passive = new Set(['ADD_REMARK', 'ADD_COMMENT', 'COMMENT', 'PROCESS_CC', 'CC', 'PROCESS_COPY']);

// 发起人也可能是普通审批人。只有当前任务与最近一次流程动作都指向发起人补填时才走重提。
function classifyReturn(detail: Row, user: string, row?: Row) {
  if (detail.status !== 'RUNNING' || (detail.originatorUserid ?? detail.originatorUserId) !== user ||
    !Array.isArray(detail.tasks) || (row?.originatorId !== undefined && row.originatorId !== user)) return;
  const active = detail.tasks.map(object).filter(t => t?.taskStatus === 'RUNNING');
  const task = active[0];
  if (active.length !== 1 || !task || task.userId !== user || (task.taskResult && task.taskResult !== 'NONE')) return;
  const id = String(task.taskId ?? '');
  if (!/^\d+$/.test(id) || (typeof task.taskId === 'number' && !Number.isSafeInteger(task.taskId))) return;
  const events = Array.isArray(detail.operationRecords) ? detail.operationRecords.map(object)
    .filter((o): o is Row => !!o && !passive.has(String(o.type ?? o.operationType)))
    .sort((a,b) => eventTime(a) - eventTime(b)) : [];
  const last = events.at(-1);
  const type = String(last?.type ?? last?.operationType);
  const action = last?.revertAction ?? last?.action ?? last?.result ?? last?.operationResult;
  const node = task.activityId ?? (String(row?.taskId) === id ? row?.activityId : undefined);
  if (type === 'RESUBMIT' || type === 'RESUBMIT_PROCESS_INSTANCE') return;
  if (action === 'REVERT_FOR_APPROVAL' || (last?.targetActivityId && last.targetActivityId !== 'sid-startevent')) return;
  const forEdit = type === 'REVERT_FOR_RESUBMIT' || action === 'REVERT_FOR_RESUBMIT' || task.taskType === 'REVERT_FOR_RESUBMIT';
  const backToStart = last?.targetActivityId === 'sid-startevent' || node === 'sid-startevent';
  const fromReturn = returned.has(type) || action === 'REVERT';
  if (!forEdit && !(backToStart && fromReturn)) {
    if (backToStart || (fromReturn && !node && !last?.targetActivityId)) return 'uncertain';
    return;
  }
  const record = last && (fromReturn || action === 'REVERT_FOR_RESUBMIT') && !masked(last) ? last : undefined;
  const note = record?.remark ?? record?.comment;
  return { taskId: id, reason: typeof note === 'string' ? note.trim() : '', at: record ? eventTime(record) || undefined : undefined };
}

export function returnedApplication(detail: Row, user: string, row?: Row) {
  const status = classifyReturn(detail, user, row);
  return status === 'uncertain' ? undefined : status;
}

export function mayRequireEdit(detail: Row, user: string) {
  // 钉钉可能先更新流转记录，稍后才关闭补填任务。两者冲突时不能把补填任务当作普通审批。
  if (Array.isArray(detail.tasks) && detail.tasks.map(object).some(task =>
    task?.userId === user && task.taskStatus === 'RUNNING' &&
    (task.taskType === 'REVERT_FOR_RESUBMIT' || task.activityId === 'sid-startevent'))) return true;
  return Boolean(classifyReturn(detail, user));
}

export async function originalForEdit(client: Pick<DingTalkReader, 'account' | 'detail' | 'list'>, id: string, expected: string) {
  const owner = await currentApprovalAccount(client);
  const { row, detail } = await readEmployeeApproval(client, owner.profile, id);
  const current = returnedApplication(detail, owner.id, row);
  if (!current || current.taskId !== expected || row.status !== 'RUNNING' || row.originatorId !== owner.id) {
    throw new Error('原单已变化或不在退回待修改状态，请刷新原单。');
  }
  const url = typeof row.url === 'string' ? row.url : '';
  if (approvalIdFromLink(url) !== id) throw new Error('钉钉原单地址与单号不一致。');
  const source = new URL(url);
  const corp = owner.profile.split(':')[0]!;
  if (source.searchParams.getAll('corpid').length !== 1 || source.searchParams.get('corpid') !== corp ||
      (await currentApprovalAccount(client)).profile !== owner.profile) throw new Error('无法确认当前账号和原单组织，请刷新后重试。');
  // 不透传列表中的登录信息、跳转参数或表单内容。
  const destination = new URL('https://aflow.dingtalk.com/dingtalk/mobile/homepage.htm');
  destination.searchParams.set('corpid', corp);
  destination.searchParams.set('procInstId', id);
  destination.hash = 'approval';
  return { url: destination.href };
}

// 只记录本机发送尝试的时间、人数和回执状态，文件名不包含组织、账号或审批单号。
export function reminderJournal(dataDir: string) {
  const folder = join(dataDir, 'approval-reminders');
  const path = (profile: string, id: string) => join(folder,
    createHash('sha256').update(JSON.stringify([profile,id])).digest('hex') + '.jsonl');
  return {
    async begin(profile: string, id: string, at: number, count: number) {
      await mkdir(folder, {recursive:true, mode:0o700});
      const key = randomUUID();
      const add = (accepted: boolean) => appendFile(path(profile,id), JSON.stringify({key, at, count, accepted}) + '\n',
        {mode:0o600, encoding:'utf8'});
      await add(false);
      return () => add(true);
    },
    async read(profile: string, id: string): Promise<ReminderEntry[]> {
      const data = await readFile(path(profile,id), 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      const attempts = new Map<string, ReminderEntry>();
      for (const line of data.split('\n')) {
        if (!line) continue;
        let row: Row | undefined;
        try { row = object(JSON.parse(line)); } catch { continue; }
        if (typeof row?.key !== 'string' || typeof row.at !== 'number' || !/^\d{13}$/.test(String(row.at)) || typeof row.count !== 'number' ||
            !Number.isSafeInteger(row.count) || row.count < 1 || typeof row.accepted !== 'boolean') continue;
        attempts.set(row.key, { at: row.at, count: row.count, accepted: row.accepted });
      }
      return [...attempts.values()].sort((a,b) => b.at - a.at);
    },
  };
}
