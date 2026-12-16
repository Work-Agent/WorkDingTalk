/**
 * 钉钉来源：日程落成台账任务。
 *
 * 只做映射与去重，不发起任何写操作；回复消息仍由助手按执行指令完成。
 */
import type { LedgerStore } from './store.ts';
import type { DwsLog } from './dws.ts';
import type { CalendarEvent } from './dws.ts';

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
