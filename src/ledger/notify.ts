/**
 * 通知文案与发送通道。
 *
 * 会议提醒走钉钉「待办」：给参会人建一条官方待办，到点由钉钉自己弹提醒，
 * 对方能在待办里查看、完成。Markdown 单聊只保留给「检测到会议邀请」这类
 * 信息性卡片和每日日清摘要，不再承载会前提醒。
 */
import type { TaskRow } from './types.ts';

export interface MarkdownMessage {
  title: string;
  text: string;
  /** 工作通知卡片按钮：只有 http(s) 链接才可点击。 */
  button?: NotifyButton;
}

export interface NotifyButton {
  title: string;
  url: string;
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
  return `\n\nWorkStudio 日清工作台 · ${stamp()}${note ? ` · ${note}` : ''}`;
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** 会前提醒用的口语化时间：今天/明天 + 时段，其余带星期。 */
export function fmtWhenLong(iso: string | null): string {
  if (!iso) return '未识别到时间';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value: number) => String(value).padStart(2, '0');
  const now = new Date();
  const startOf = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const dayDiff = Math.round(
    (startOf(date) - startOf(now)) / 86_400_000,
  );
  const day =
    dayDiff === 0
      ? '今天'
      : dayDiff === 1
        ? '明天'
        : dayDiff === 2
          ? '后天'
          : `${pad(date.getMonth() + 1)}月${pad(date.getDate())}日（${WEEKDAYS[date.getDay()]}）`;
  return `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function fmtWhen(iso: string | null): string {
  if (!iso) return '未识别到时间';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${WEEKDAYS[date.getDay()]} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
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
  lines.push('', '已加入待办工作台，可在工作台里查看并处理。');
  lines.push(footer(`任务 ${task.id}`));
  return {
    title: `会议邀请：${task.title}`,
    text: lines.join('\n'),
  };
}


/** 检测到「@我」时的卡片。 */
export function mentionCard(
  task: Pick<TaskRow, 'id' | 'title' | 'channel' | 'summary'>,
): MarkdownMessage {
  const lines = [
    '### 📩 收到「@我」',
    '',
    `**${task.title}**`,
    '',
    `来源：${task.channel || '钉钉消息'}  `,
  ];
  if (task.summary) lines.push('', `内容：${task.summary}`);
  lines.push('', '已加入待办工作台，可在工作台里查看并处理。');
  lines.push(footer(`任务 ${task.id}`));
  return { title: `@我：${task.title}`, text: lines.join('\n') };
}

/** 会前待办的标题：钉钉待办卡片上显示的就是这一行。 */
export function meetingReminderTitle(task: TaskRow): string {
  return `会议提醒：${task.title}`;
}

/** 日历任务是否有可跳转的详情/会议链接。 */
export function meetingCardButton(task: Pick<TaskRow, 'deepLink'>): NotifyButton | null {
  const url = task.deepLink?.trim() ?? '';
  const isClient = /^dingtalk:\/\//i.test(url);
  const isWeb = /^https?:\/\//i.test(url);
  if (!isClient && !isWeb) return null;
  return { title: isClient ? '加入会议' : '查看日程', url };
}

/** 会前提醒的工作通知正文（markdown 卡片）。 */
export function meetingReminderMarkdown(
  task: Pick<TaskRow, 'id' | 'title' | 'dueAt' | 'channel'>,
  options: { leadMinutes?: number } = {},
): string {
  const lead = options.leadMinutes ?? 15;
  const lines = [
    '### ⏰ 会前提醒',
    '',
    `**${task.title}**`,
    '',
    `🕒 时间：${fmtWhenLong(task.dueAt)}`,
  ];
  if (task.channel) lines.push(`📌 来源：${task.channel}`);
  lines.push('', `距会议开始约 ${lead} 分钟。`);
  lines.push(footer(`任务 ${task.id}`));
  return lines.join('\n');
}
