/**
 * 钉钉来源：@我消息与日程落成台账任务。
 *
 * 只做映射与去重，不发起任何写操作；回复消息仍由助手按执行指令完成。
 */
import type { LedgerStore } from './store.ts';
import type { DwsLog } from './dws.ts';
import type { CalendarEvent } from './dws.ts';
import { toIso } from './types.ts';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  return '';
}

/** 正文可能是字符串，也可能是 {text} / 富文本 JSON 字符串。 */
function contentOf(raw: Record<string, unknown>): string {
  const direct = text(raw['content']);
  if (direct) {
    if (direct.startsWith('{')) {
      try {
        const parsed = asRecord(JSON.parse(direct));
        return text(parsed?.['text']) || text(parsed?.['content']) || direct;
      } catch {
        return direct;
      }
    }
    return direct;
  }
  const payload = asRecord(raw['payload']);
  return text(payload?.['text']) || text(payload?.['content']);
}

function oneLine(value: string, max: number): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

export interface MessageIngest {
  added: boolean;
  id: string | null;
  title: string;
}

/**
 * 事件可能被包在 `{type,event_key,data}` 信封里（不同 dws 版本行为一致但
 * 字段层级不同），统一解到扁平 payload 再读字段。
 */
function unwrapEvent(raw: Record<string, unknown>): Record<string, unknown> {
  const data = raw['data'];
  if (typeof data === 'string' && data.trim().startsWith('{')) {
    try {
      return asRecord(JSON.parse(data)) ?? raw;
    } catch {
      return raw;
    }
  }
  const record = asRecord(data);
  return record ?? raw;
}

/** 一条「@我」消息 → 一条待办；按 message_id 幂等。 */
export function ingestMessage(
  store: LedgerStore,
  input: Record<string, unknown>,
  log: DwsLog,
): MessageIngest {
  const raw = unwrapEvent(input);
  const content = contentOf(raw);
  if (!content) return { added: false, id: null, title: '' };
  const messageId =
    text(raw['message_id']) ||
    text(raw['event_id']) ||
    text(raw['biz_id']) ||
    '';
  if (!messageId) {
    log.warn('[dws] 消息事件缺少 message_id/event_id，跳过');
    return { added: false, id: null, title: '' };
  }
  const externalRef = `dingtalk:msg:${messageId}`;
  if (store.findByRef(externalRef))
    return { added: false, id: null, title: '' };
  const sender = text(raw['sender']) || text(raw['sender_name']) || '钉钉';
  const senderId =
    text(raw['sender_open_dingtalk_id']) || text(raw['sender_user_id']);
  const when =
    toIso(raw['event_time']) ??
    toIso(raw['timestamp']) ??
    toIso(raw['create_time']) ??
    new Date().toISOString();
  const title = oneLine(content, 60) || '钉钉 @我';
  const id = store.insert({
    externalRef,
    sourceType: 'dingtalk',
    sourceName: '钉钉@我',
    channel: text(raw['conversation_id']) || null,
    deepLink: null,
    eventId: null,
    fromName: sender,
    fromAddr: senderId,
    subject: title,
    receivedAt: when,
    title,
    summary: oneLine(content, 500),
    taskType: 'MENTION',
    typeLabel: '@我消息',
    kind: 'todo',
    needsAction: true,
    confidence: 1,
    priority: 'normal',
    dueAt: null,
    classification: 'heuristic',
  });
  return { added: id !== null, id, title };
}

export interface CalendarIngest {
  added: number;
  updated: number;
  newTaskIds: string[];
}

/** 日程 → 会议任务：新日程插入，时间/标题变化的更新，已取消的忽略。 */
export function ingestCalendar(
  store: LedgerStore,
  events: CalendarEvent[],
  now: Date,
  log: DwsLog,
): CalendarIngest {
  const floor = now.getTime() - 60 * 60 * 1000;
  const result: CalendarIngest = { added: 0, updated: 0, newTaskIds: [] };
  for (const event of events) {
    const start = event.startAt ? Date.parse(event.startAt) : Number.NaN;
    if (!Number.isFinite(start) || start < floor) continue;
    const externalRef = `dingtalk:event:${event.eventId}`;
    const existing = store.findByRef(externalRef);
    if (existing) {
      const deepLink = event.detailUrl ?? event.meetingUrl;
      if (
        existing.dueAt !== event.startAt ||
        existing.title !== event.title ||
        existing.deepLink !== deepLink
      ) {
        store.updateByRef(externalRef, {
          title: event.title,
          dueAt: event.startAt,
          summary: event.summary || existing.summary,
          deepLink,
        });
        result.updated += 1;
      }
      continue;
    }
    const id = store.insert({
      externalRef,
      sourceType: 'dingtalk',
      sourceName: '钉钉日程',
      channel: null,
      deepLink: event.detailUrl ?? event.meetingUrl,
      eventId: event.eventId,
      fromName: '钉钉日程',
      fromAddr: '',
      subject: event.title,
      receivedAt: now.toISOString(),
      title: event.title,
      summary: event.summary || '来自钉钉日历',
      taskType: 'MEETING',
      typeLabel: '会议',
      kind: 'meeting',
      needsAction: true,
      confidence: 1,
      priority: 'normal',
      dueAt: event.startAt,
      classification: 'heuristic',
    });
    if (id) {
      result.added += 1;
      result.newTaskIds.push(id);
    } else {
      log.warn(`[dws] 日程 ${event.eventId} 写入冲突，已跳过`);
    }
  }
  return result;
}
