/**
 * 日清：把邮件、钉钉 @我、钉钉日程汇成一天的清单。
 *
 * 页面「今日」页签、助手命令 `ledger.today`、钉钉早报共用同一份结构，
 * 保证三处看到的是同一天、同一批任务。
 */
import { displayTimeZone } from '../display-time.js';
import { longestFlowWait, timingDay, type ApprovalOverview, type ApprovalTimingRow } from '../overview-contract.js';
import { todoCounts } from './todo-groups.js';
import type { NativeList } from './native-todos.js';
import type { TaskRow } from './types.ts';

export interface BriefTask {
  id: string;
  title: string;
  typeLabel: string;
  sourceType: TaskRow['sourceType'];
  taskType: string;
  priority: TaskRow['priority'];
  sourceName: string;
  status: string;
  dueAt: string | null;
  receivedAt: string | null;
  fromName: string;
  channel: string | null;
  summary: string;
}

export type TodayApproval = { dueAt?: number; submittedAt?: number; template?: string; ref: string; title: string; detail: string };
export type TodayFlows = { pending: TodayApproval[]; followUp: TodayApproval[]; warning: string };

const reminderDate = new Intl.DateTimeFormat('zh-CN', { timeZone: displayTimeZone, month: 'numeric', day: 'numeric', hour:'2-digit', minute:'2-digit' });

export function todayFlows(data: ApprovalOverview): TodayFlows {
  const pending = data.pending?.rows ?? [];
  const mine = new Set(pending.map((row) => row.ref));
  const followUp = (data.started?.rows ?? []).filter((row) =>
    row.status === 'RUNNING' && !mine.has(row.ref) && (longestFlowWait(row) ?? 0) > timingDay);
  function item(row: ApprovalTimingRow): TodayApproval {
    const wait = longestFlowWait(row);
    const assignees = row.progress?.steps.map((step) => step.approver).filter(Boolean).join('、');
    const detail = [mine.has(row.ref) ? row.applicant : assignees, row.progress?.steps[0]?.node,
      wait === undefined ? '' : wait < 3600000 ? '本节点不足 1 小时' : `本节点已等 ${Math.floor(wait / 3600000)} 小时`]
      .filter(Boolean).join(' · ');
    const last = row.lastReminder;
    const reminder = last ? '本机催办 ' + reminderDate.format(last.at) + (last.accepted ? ' 已受理' : ' 待核对') : '';
    return { submittedAt: row.progress?.submittedAt ?? row.submittedAt, template: row.template, ref: row.ref, title: row.subject || row.title, detail: [detail, reminder].filter(Boolean).join(' · ') };
  }
  const warning = [
    !data.pending ? '待审批读取失败' : data.pending.partial ? '待审批只读取了部分记录' : '',
    !data.started ? '发起记录读取失败' : data.started.partial || data.started.unmeasured
      ? '部分申请未能核实等待时间' : '',
  ].filter(Boolean).join('，');
  return { pending: pending.map(item), followUp: followUp.map(item), warning };
}

// 同一审批在日清只渲染一次。保留原生待办的最早截止时间，避免逾期提示随去重丢失。
export function mergeToday(flows: TodayFlows, list: NativeList) {
  const deadlines = new Map<string, number>();
  for (const item of list.items) {
    if (item.approvalRef && item.dueAt) deadlines.set(item.approvalRef, Math.min(item.dueAt, deadlines.get(item.approvalRef) ?? Infinity));
  }
  const shown = new Set<string>();
  const unique = (rows: TodayApproval[]) => rows.flatMap(row => {
    if (shown.has(row.ref)) return [];
    shown.add(row.ref);
    const dueAt = Math.min(deadlines.get(row.ref) ?? Infinity, row.dueAt ?? Infinity);
    return [Number.isFinite(dueAt) ? { ...row, dueAt } : row];
  }).sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity));
  const pending = unique(flows.pending);
  const followUp = unique(flows.followUp);
  const items = list.items.filter(row => !row.approvalRef || !shown.has(row.approvalRef));
  const counts = list.warning && !list.items.length ? undefined : todoCounts(list.items);
  return { flows: { ...flows, pending, followUp }, native: { ...list, items, counts } };
}

export interface Brief {
  flows?: TodayFlows;
  native?: NativeList;
  day: string;
  timeZone: string;
  generatedAt: string;
  meetings: BriefTask[];
  mentions: BriefTask[];
  tasks: BriefTask[];
  overdue: BriefTask[];
  done: BriefTask[];
  counts: {
    open: number;
    doing: number;
    meetings: number;
    mentions: number;
    doneToday: number;
  };
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function startOfDay(date: Date, offset = 0): number {
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate() + offset,
  ).getTime();
}

function toBriefTask(task: TaskRow): BriefTask {
  return {
    id: task.id,
    title: task.title,
    typeLabel: task.typeLabel,
    sourceType: task.sourceType,
    taskType: task.taskType,
    priority: task.priority,
    sourceName: task.sourceName,
    status: task.status,
    dueAt: task.dueAt,
    receivedAt: task.receivedAt,
    fromName: task.fromName,
    channel: task.channel || (task.sourceType === 'email' ? task.folder : null),
    summary: task.summary,
  };
}

export function dayLabel(now: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${WEEKDAYS[now.getDay()]}`;
}

export function buildBrief(tasks: TaskRow[], now: Date = new Date()): Brief {
  const dayStart = startOfDay(now);
  // 夏令时切换日可能只有 23 小时或长达 25 小时。
  const dayEnd = startOfDay(now, 1);
  const time = (iso: string | null): number => (iso ? Date.parse(iso) : 0);
  const isToday = (iso: string | null) => {
    const at = time(iso);
    return at >= dayStart && at < dayEnd;
  };
  const active = tasks.filter(
    (task) => task.status === 'open' || task.status === 'doing',
  );

  const meetings = active
    .filter(
      (task) =>
        task.kind === 'meeting' &&
        isToday(task.dueAt),
    )
    .sort((a, b) => time(a.dueAt) - time(b.dueAt));

  const mentions = active
    .filter(
      (task) =>
        task.sourceType === 'dingtalk' &&
        task.taskType === 'MENTION',
    )
    .sort((a, b) => time(b.receivedAt) - time(a.receivedAt));

  const overdue = active
    .filter(
      (task) =>
        task.kind !== 'meeting' && task.dueAt && time(task.dueAt) < now.getTime(),
    )
    .sort((a, b) => time(a.dueAt) - time(b.dueAt));

  const tasksToday = active
    .filter((task) => task.kind !== 'meeting' && !(task.sourceType === 'dingtalk' && task.taskType === 'MENTION'))
    .sort((a, b) => {
      const aDue = a.dueAt ? time(a.dueAt) : Number.MAX_SAFE_INTEGER;
      const bDue = b.dueAt ? time(b.dueAt) : Number.MAX_SAFE_INTEGER;
      return aDue - bDue || time(b.receivedAt) - time(a.receivedAt);
    });

  const done = tasks
    .filter(
      (task) => task.status === 'done' && isToday(task.updatedAt),
    )
    .sort((a, b) => time(b.updatedAt) - time(a.updatedAt));

  return {
    day: dayLabel(now),
    timeZone: displayTimeZone,
    generatedAt: now.toISOString(),
    meetings: meetings.map(toBriefTask),
    mentions: mentions.map(toBriefTask),
    tasks: tasksToday.map(toBriefTask),
    overdue: overdue.map(toBriefTask),
    done: done.map(toBriefTask),
    counts: {
      open: active.length,
      doing: tasks.filter((task) => task.status === 'doing').length,
      meetings: meetings.length,
      mentions: mentions.length,
      doneToday: done.length,
    },
  };
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function hhmm(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 钉钉 markdown：控制长度，单条消息上限 20KB。 */
export function briefMarkdown(brief: Brief, share = false): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  const now = new Date();
  const overdue = brief.overdue.filter(row => row.taskType !== 'MENTION');
  const late = new Set(overdue.map(row => row.id));
  const pendingTasks = brief.tasks.filter(row => !late.has(row.id));
  const done = brief.done.filter(row => !share || row.taskType !== 'MENTION');
  const lines: string[] = [
    `## 今日日清 · ${brief.day}`,
    '',
    `日程 ${brief.meetings.length} · ` + (share ? '' : `@我 ${brief.mentions.length} · `) +
      `待办 ${brief.tasks.length} · 逾期 ${overdue.length} · ` +
      `已完成 ${done.length}`,
  ];
  const push = (title: string, items: string[]): void => {
    if (items.length === 0) return;
    lines.push('', `**${title}**`);
    for (const item of items) lines.push(`- ${item}`);
  };
  if (brief.flows) {
    const { pending, followUp, warning } = brief.flows;
    const line = (item: TodayApproval) => [item.title, item.detail].filter(Boolean).join(' · ');
    if (warning) lines.push('', '审批提示 ' + warning);
    push(`待我审批（${pending.length}）`, pending.slice(0, 8).map(line));
    push(`需要我跟进（${followUp.length}）`, followUp.slice(0, 5).map(line));
    if (pending.length > 8 || followUp.length > 5) lines.push('更多单据请在流程总览查看。');
  }
  push(
    `日程（${brief.meetings.length}）`,
    brief.meetings.map((task) => `${hhmm(task.dueAt)} ${task.title}`),
  );
  if (!share) push(
    `@我未回（${brief.mentions.length}）`,
    brief.mentions.map(
      (task) =>
        `${task.fromName || '钉钉'}${task.channel ? ` · ${task.channel}` : ''}：${task.title}`,
    ),
  );
  push(
    `待办（${pendingTasks.length}）`,
    pendingTasks.map(
      (task) => `${task.dueAt ? `${hhmm(task.dueAt)} ` : ''}${task.title}`,
    ),
  );
  push(
    '已逾期',
    overdue.map((task) => `${hhmm(task.dueAt)} ${task.title}`),
  );
  push(
    `今日已完成（${done.length}）`,
    done.map((task) => task.title),
  );
  if (lines.length === 2) lines.push('', '今天没有需要跟进的事项。');
  lines.push(
    '',
    `WorkStudio 日清工作台 · ${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
      `${pad(now.getHours())}:${pad(now.getMinutes())} 生成`,
  );
  const text = lines.join('\n');
  return text.length <= 3500 ? text : text.slice(0, 3460) + '\n…其余事项请在今日工作台查看。';
}
