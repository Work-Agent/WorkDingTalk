/**
 * 日清：把邮件、钉钉 @我、钉钉日程汇成一天的清单。
 *
 * 页面「今日」页签、助手命令 `ledger.today`、钉钉早报共用同一份结构，
 * 保证三处看到的是同一天、同一批任务。
 */
import type { TaskRow } from './types.ts';

export interface BriefTask {
  id: string;
  title: string;
  typeLabel: string;
  sourceName: string;
  status: string;
  dueAt: string | null;
  receivedAt: string | null;
  fromName: string;
  channel: string | null;
  summary: string;
}

export interface Brief {
  day: string;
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

function startOfDay(date: Date): number {
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  ).getTime();
}

function toBriefTask(task: TaskRow): BriefTask {
  return {
    id: task.id,
    title: task.title,
    typeLabel: task.typeLabel,
    sourceName: task.sourceName,
    status: task.status,
    dueAt: task.dueAt,
    receivedAt: task.receivedAt,
    fromName: task.fromName,
    channel: task.channel,
    summary: task.summary,
  };
}

export function dayLabel(now: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${WEEKDAYS[now.getDay()]}`;
}

export function buildBrief(tasks: TaskRow[], now: Date = new Date()): Brief {
  const dayStart = startOfDay(now);
  const dayEnd = dayStart + 24 * 60 * 60 * 1000;
  const time = (iso: string | null): number => (iso ? Date.parse(iso) : 0);
  const active = tasks.filter(
    (task) => task.status === 'open' || task.status === 'doing',
  );

  const meetings = active
    .filter(
      (task) =>
        task.kind === 'meeting' &&
        task.dueAt &&
        time(task.dueAt) >= dayStart &&
        time(task.dueAt) < dayEnd,
    )
    .sort((a, b) => time(a.dueAt) - time(b.dueAt));

  const mentions = active
    .filter(
      (task) =>
        task.sourceType === 'dingtalk' &&
        task.taskType === 'MENTION' &&
        (!task.receivedAt || time(task.receivedAt) >= dayStart),
    )
    .sort((a, b) => time(b.receivedAt) - time(a.receivedAt));

  const overdue = active
    .filter(
      (task) =>
        task.kind !== 'meeting' && task.dueAt && time(task.dueAt) < dayStart,
    )
    .sort((a, b) => time(a.dueAt) - time(b.dueAt));

  const tasksToday = active
    .filter((task) => task.kind !== 'meeting' && task.sourceType !== 'dingtalk')
    .filter((task) =>
      task.dueAt
        ? time(task.dueAt) < dayEnd
        : time(task.receivedAt) + 7 * 24 * 60 * 60 * 1000 >= dayStart,
    )
    .sort((a, b) => {
      const aDue = a.dueAt ? time(a.dueAt) : Number.MAX_SAFE_INTEGER;
      const bDue = b.dueAt ? time(b.dueAt) : Number.MAX_SAFE_INTEGER;
      return aDue - bDue || time(b.receivedAt) - time(a.receivedAt);
    })
    .slice(0, 12);

  const done = tasks
    .filter(
      (task) => task.status === 'done' && time(task.updatedAt) >= dayStart,
    )
    .sort((a, b) => time(b.updatedAt) - time(a.updatedAt));

  return {
    day: dayLabel(now),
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
export function briefMarkdown(brief: Brief): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  const now = new Date();
  const lines: string[] = [
    `## 今日日清 · ${brief.day}`,
    '',
    `日程 ${brief.meetings.length} · @我 ${brief.mentions.length} · ` +
      `待办 ${brief.tasks.length} · 逾期 ${brief.overdue.length} · ` +
      `已完成 ${brief.done.length}`,
  ];
  const push = (title: string, items: string[]): void => {
    if (items.length === 0) return;
    lines.push('', `**${title}**`);
    for (const item of items) lines.push(`- ${item}`);
  };
  push(
    `日程（${brief.meetings.length}）`,
    brief.meetings.map((task) => `${hhmm(task.dueAt)} ${task.title}`),
  );
  push(
    `@我未回（${brief.mentions.length}）`,
    brief.mentions.map(
      (task) =>
        `${task.fromName || '钉钉'}${task.channel ? ` · ${task.channel}` : ''}：${task.title}`,
    ),
  );
  push(
    `待办（${brief.tasks.length}）`,
    brief.tasks.map(
      (task) => `${task.dueAt ? `${hhmm(task.dueAt)} ` : ''}${task.title}`,
    ),
  );
  push(
    '已逾期',
    brief.overdue.map((task) => `${hhmm(task.dueAt)} ${task.title}`),
  );
  push(
    `今日已完成（${brief.done.length}）`,
    brief.done.map((task) => task.title),
  );
  if (lines.length === 2) lines.push('', '今天没有需要跟进的事项。');
  lines.push(
    '',
    '---',
    `> WorkStudio 日清工作台 · ${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
      `${pad(now.getHours())}:${pad(now.getMinutes())} 发送`,
  );
  return lines.join('\n').slice(0, 3500);
}
