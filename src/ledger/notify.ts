/**
 * 通知文案与发送通道。
 *
 * 通道只有一条：把 Markdown 消息发到「与本人的钉钉单聊」——只有授权用户
 * 自己能看见，不进群、不打扰别人。发送由引擎里的 DwsClient 完成
 * （dws chat message send），这里负责把任务/会议渲染成文案。
 */
import type { TaskRow } from './types.ts';

export interface MarkdownMessage {
  title: string;
  text: string;
}

export interface NotifyResult {
  ok: boolean;
  error?: string;
}

const pad = (value: number): string => String(value).padStart(2, '0');

/** 通知落款时间，精确到分钟，用来区分同一天多次发送。 */
function stamp(now: Date = new Date()): string {
  return `${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

/** 通知落款：和真实应用通知一样带来源与时间。 */
function footer(note: string): string {
  return `\n\n---\n> WorkStudio 日清工作台 · ${stamp()}${note ? ` · ${note}` : ''}`;
}

function shortId(): string {
  return Math.random().toString(36).slice(2, 7);
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export function fmtWhen(iso: string | null): string {
  if (!iso) return '未识别到时间';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${WEEKDAYS[date.getDay()]} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function minutesUntil(iso: string): number {
  return Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 60_000));
}

/** 检测到会议邀请时的卡片。 */
export function meetingDetectedCard(task: TaskRow): MarkdownMessage {
  const when = fmtWhen(task.dueAt);
  const lines = [
    '### 📅 会议邀请',
    '',
    `**${task.title}**`,
    '',
    `时间：${when}  `,
    `来源：${task.fromName || task.fromAddr || '未知发件人'}  `,
  ];
  if (task.summary) {
    lines.push('', `内容简介：${task.summary}`);
  }
  lines.push(`\n已加入待办工作台，原文：${task.externalRef ?? '—'}`);
  lines.push(footer(`任务 ${task.id}`));
  return {
    title: `会议邀请：${task.title}`,
    text: lines.join('\n'),
  };
}

/** 会前提醒卡片。 */
export function meetingSoonCard(task: TaskRow): MarkdownMessage {
  const minutes = task.dueAt ? minutesUntil(task.dueAt) : 0;
  const lines = [
    `### ⏰ 会议${minutes > 0 ? ` ${minutes} 分钟后开始` : '即将开始'}`,
    '',
    `**${task.title}**`,
    '',
    `时间：${fmtWhen(task.dueAt)}  `,
    `来源：${task.fromName || task.fromAddr || '未知发件人'}  `,
  ];
  if (task.summary) {
    lines.push('', `内容简介：${task.summary}`);
  }
  lines.push(footer(`任务 ${task.id}`));
  return {
    title: `会议提醒：${task.title}`,
    text: lines.join('\n'),
  };
}

/** 测试消息：设置页「发测试消息」用。 */
export function testCard(): MarkdownMessage {
  return {
    title: '钉钉通知测试',
    text:
      '### 🔔 通知通道测试\n\n**WorkStudio 日清工作台** 已接通。\n\n' +
      '发送方式：钉钉单聊  \n' +
      '接收人：你自己（其他人看不到）\n\n' +
      '这是一条手动测试消息，重复点击会再发一条；每日日清与会议提醒会按设置自动发送。' +
      footer(`测试 ${shortId()}`),
  };
}

/** 发给其他参会人的会前提醒：以本人身份私聊，不经群。 */
export function attendeeMeetingNotice(
  task: TaskRow,
  minutes: number,
): MarkdownMessage {
  const when = fmtWhen(task.dueAt);
  const lines = [
    `### ⏰ ${minutes > 0 ? `${minutes} 分钟后开会` : '会议即将开始'}`,
    '',
    `**${task.title}**`,
    '',
    `时间：${when}  `,
  ];
  if (task.summary) lines.push('', `内容：${task.summary}`);
  lines.push(footer('会前提醒 · 参会人'));
  return {
    title: `会议提醒：${task.title}`,
    text: lines.join('\n'),
  };
}
