/**
 * 日清工作台：把邮件、钉钉「@我」与钉钉日程汇成一份待办，并给出每日清单。
 *
 * 设计要点：
 * - 邮件内容通过宿主资源面（`email://`，由邮件插件提供）读取，本插件不碰 IMAP 与密码。
 * - 钉钉走随插件分发的 dws 运行时，使用插件自己的配置目录（一次设备授权），
 *   只读消息与日程；回复消息仍交给助手按执行指令完成。
 * - 判定是纯本地规则（噪音过滤 + 会议识别 + 业务标签关键词 + 动作词），离线可用。
 * - 通知优先走企业内部应用机器人「工作通知」，未配置时退回钉钉待办/本人单聊。
 * - 后台轮询、消息监听与早报只在应用运行期间生效。
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  definePlugin,
  type PluginContext,
  type PluginScope,
  type ResourceAccess,
} from '@work-studio/sdk';

import { briefMarkdown, buildBrief, type Brief } from './brief.ts';
import { createClassifier } from './classifier.ts';
import { ingestCalendar, ingestMessage } from './dingtalk-source.ts';
import {
  DwsClient,
  packageDirOf,
  parseJsonOutput,
  type LoginHandle,
} from './dws.ts';
import { instructionFor } from './handoff.ts';
import {
  addManualItem,
  buildNote,
  localDateKey,
  readHandNotes,
  readManualItems,
  toggleManualItem,
  writeNote,
} from './note.ts';
import { syncMail } from './mail-source.ts';
import {
  fmtWhen,
  meetingDetectedCard,
  meetingReminderMarkdown,
  meetingReminderTitle,
} from './notify.ts';
import {
  sendWorkNotify,
  type WorkNotifyConfig,
} from './work-notify.ts';
import { LedgerStore } from './store.ts';
import {
  labelOf,
  resolveConfig,
  TASK_STATUSES,
  toIso,
  WRITABLE_SETTING_KEYS,
  type LedgerConfig,
  type SyncResult,
  type TaskKind,
  type TaskRow,
  type TaskSource,
  type TaskStatus,
} from './types.ts';

let scope: PluginScope | null = null;
let store: LedgerStore | null = null;
let access: ResourceAccess | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let running = false;
let reminderTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** 会前给其他参会人发单聊提醒的定时器，key 与 reminderTimers 相同。 */
let attendeeTimers = new Map<string, ReturnType<typeof setTimeout>>();

let dws: DwsClient | null = null;
let calendarTimer: ReturnType<typeof setInterval> | null = null;
let briefTimer: ReturnType<typeof setInterval> | null = null;
let listener: { stop(): void } | null = null;
let listenerRetry: ReturnType<typeof setTimeout> | null = null;
let listenerRetryDelay = 5_000;
let login: LoginHandle | null = null;
let authLines: string[] = [];
let authRunning = false;
let stopping = false;

interface AuthSnapshot {
  running: boolean;
  lines: string[];
  url: string;
  code: string;
  error: string;
}


let noteRefreshing = false;
let noteLastAttempt = 0;

/** 把当前任务投影成今日便签；60 秒内重复调用直接跳过（force 除外）。 */
async function refreshNote(force = false): Promise<void> {
  const active = scope;
  if (!active || !store || noteRefreshing) return;
  const now = Date.now();
  if (!force && now - noteLastAttempt < 60_000) return;
  noteRefreshing = true;
  noteLastAttempt = now;
  try {
    const dateKey = localDateKey();
    const notesDir = join(active.dataDir, 'notes');
    const tasks = store.list({});
    const markdown = buildNote(
      tasks,
      dateKey,
      readHandNotes(notesDir, dateKey),
      readManualItems(notesDir, dateKey),
    );
    const path = writeNote(notesDir, dateKey, markdown);
    store.setMeta('notePath', path);
    store.setMeta('noteLastAt', new Date().toISOString());
    store.setMeta('noteError', '');
  } catch (error) {
    store.setMeta(
      'noteError',
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    noteRefreshing = false;
  }
}

function requireStore(): LedgerStore {
  if (!store) throw new Error('待办工作台尚未激活，请重新加载插件');
  return store;
}

function rawSettingsOf(ctx: PluginContext): Record<string, unknown> {
  return ctx.settings.get<Record<string, unknown>>() ?? {};
}

function configOf(ctx: PluginContext): LedgerConfig {
  return resolveConfig(rawSettingsOf(ctx));
}

function buildClassifier(config: LedgerConfig) {
  return createClassifier({ labels: config.labels });
}

function labelOrBuiltin(config: LedgerConfig, taskType: string): string {
  return labelOf(config.labels, taskType);
}

function rawSettingsFromScope(active: PluginScope): Record<string, unknown> {
  const raw: Record<string, unknown> = {};
  for (const key of WRITABLE_SETTING_KEYS) {
    const value = active.settings.get<unknown>(key, undefined);
    if (value !== undefined) raw[key] = value;
  }
  return raw;
}

function asNumber(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function stopTimer(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

function stopReminderTimers(): void {
  for (const handle of reminderTimers.values()) clearTimeout(handle);
  reminderTimers = new Map();
  for (const handle of attendeeTimers.values()) clearTimeout(handle);
  attendeeTimers = new Map();
}

function schedule(active: PluginScope): void {
  stopTimer();
  const minutes = Math.min(
    240,
    Math.max(1, Math.round(active.settings.get<number>('syncMinutes', 5))),
  );
  timer = setInterval(() => {
    void backgroundSync();
  }, minutes * 60_000);
  timer.unref?.();
}

/** 通知只发到与本人的钉钉单聊，不进群、不打扰别人。 */
async function notify(
  active: PluginScope,
  message: { title: string; text: string },
): Promise<{ ok: boolean; error?: string }> {
  const config = resolveConfig(rawSettingsFromScope(active));
  const channel = workNotifyOf(config);
  if (channel) {
    const account = dws?.selfAccount();
    if (account) {
      const work = await sendWorkNotice(
        active,
        channel,
        [account.userId],
        message.title,
        message.text,
      );
      if (work.ok) {
        store?.setMeta('notifyLastOkAt', new Date().toISOString());
        store?.setMeta('notifyLastError', '');
        store?.setMeta('notifyTarget', `${account.userName}（工作通知）`);
        return { ok: true };
      }
      store?.setMeta('notifyLastError', work.error ?? '发送工作通知失败');
    }
  }
  if (!dws) {
    store?.setMeta('notifyLastError', 'dws 尚未就绪');
    return { ok: false, error: 'dws 尚未就绪' };
  }
  const result = dws.sendSelf(message.title, message.text);
  if (result.ok) {
    store?.setMeta('notifyLastOkAt', new Date().toISOString());
    store?.setMeta('notifyLastError', '');
    const account = dws.selfAccount();
    if (account) store?.setMeta('notifyTarget', account.userName);
  } else {
    store?.setMeta('notifyLastError', result.error ?? '发送失败');
  }
  return result;
}

/** 工作通知通道：只有开关打开且三项凭据齐全才可用。 */
function workNotifyOf(config: LedgerConfig): WorkNotifyConfig | null {
  if (!config.workNotifyEnabled) return null;
  if (
    !config.workNotifyAppKey ||
    !config.workNotifyAppSecret ||
    !config.workNotifyAgentId
  ) {
    return null;
  }
  return {
    appKey: config.workNotifyAppKey,
    appSecret: config.workNotifyAppSecret,
    agentId: config.workNotifyAgentId,
    link: config.workNotifyLink,
  };
}

async function sendWorkNotice(
  active: PluginScope,
  channel: WorkNotifyConfig,
  userIds: string[],
  title: string,
  text: string,
): Promise<{ ok: boolean; error?: string }> {
  const result = await sendWorkNotify(channel, userIds, title, text);
  if (!result.ok && result.unauthorized) {
    store?.setMeta('notifyLastError', `${result.error ?? ''}（请检查 AppKey/AppSecret）`);
  }
  void active;
  return result;
}

/** 新会议被发现：发一次「检测到邀请」，并排好会前提醒。 */
async function announceMeeting(task: TaskRow): Promise<void> {
  const active = scope;
  if (!active) return;
  const marker = `detected:${task.id}`;
  const sent = store?.meta(marker);
  if (sent === task.dueAt || sent === '1') return;
  const result = await notify(active, meetingDetectedCard(task));
  if (result.ok) store?.setMeta(marker, task.dueAt ?? '1');
  scheduleSoon(active, task);
  scheduleAttendees(active, task);
}

/** 排会前提醒；已经有了就不再排。 */
function scheduleSoon(active: PluginScope, task: TaskRow): void {
  if (!task.dueAt) return;
  const start = Date.parse(task.dueAt);
  if (Number.isNaN(start)) return;
  const config = resolveConfig(rawSettingsFromScope(active));
  const remindAt = start - config.reminderMinutes * 60_000;
  const now = Date.now();
  if (start <= now) return;
  restoreTimer(active, task, remindAt, start);
}

function restoreTimer(
  active: PluginScope,
  task: TaskRow,
  remindAt: number,
  start: number,
): void {
  const key = `${task.id}:${task.dueAt}`;
  if (reminderTimers.has(key)) return;
  const now = Date.now();
  if (remindAt <= now) {
    // 已过提醒时间但会还没开始：立刻补发一次。
    void sendSoon(active, task);
    return;
  }
  const handle = setTimeout(
    () => {
      reminderTimers.delete(key);
      void sendSoon(active, task);
    },
    Math.min(remindAt - now, 2 ** 31 - 1),
  );
  handle.unref?.();
  reminderTimers.set(key, handle);
  void start;
}

async function sendSoon(active: PluginScope, task: TaskRow): Promise<void> {
  const marker = `soon:${task.id}`;
  if (store?.meta(marker) === task.dueAt) return;
  if (!task.dueAt) return;
  if (Date.parse(task.dueAt) <= Date.now()) return;
  if (!dws) {
    store?.setMeta('notifyLastError', 'dws 尚未就绪');
    return;
  }
  const account = dws.selfAccount();
  if (!account) {
    store?.setMeta('notifyLastError', '未找到当前钉钉账号');
    return;
  }
  const config = resolveConfig(rawSettingsFromScope(active));
  const title = meetingReminderTitle(task);
  const markdown = meetingReminderMarkdown(task, {
    leadMinutes: Math.round(config.reminderMinutes),
  });
  // 配置了工作通知就先发工作通知（有角标、像官方提醒）；失败再退回钉钉待办。
  const channel = workNotifyOf(config);
  if (channel) {
    const work = await sendWorkNotice(
      active,
      channel,
      [account.userId],
      title,
      markdown,
    );
    if (work.ok) {
      store?.setMeta(marker, task.dueAt);
      store?.setMeta('notifyLastOkAt', new Date().toISOString());
      store?.setMeta('notifyLastError', '');
      store?.setMeta('notifyTarget', `${account.userName}（工作通知）`);
      active.log.info(`[reminder] ${task.id} 会前工作通知：成功`);
      return;
    }
    store?.setMeta('notifyLastError', work.error ?? '发送工作通知失败');
    active.log.warn(`[reminder] ${task.id} 工作通知失败，改发待办：${work.error ?? ''}`);
  }
  const result = dws.createTodo(account.userId, title, task.dueAt);
  if (result.ok) {
    store?.setMeta(marker, task.dueAt);
    store?.setMeta('notifyLastOkAt', new Date().toISOString());
    store?.setMeta('notifyLastError', '');
    store?.setMeta('notifyTarget', account.userName);
  } else {
    store?.setMeta('notifyLastError', result.error ?? '创建待办失败');
  }
  active.log.info(`[reminder] ${task.id} 会前待办：${result.ok ? '成功' : result.error ?? '失败'}`);
}

/** 会前给参会人（不含发起人与本人）排钉钉待办提醒。 */
function scheduleAttendees(active: PluginScope, task: TaskRow): void {
  const config = resolveConfig(rawSettingsFromScope(active));
  if (!config.attendeeNotifyEnabled) return;
  if (!task.eventId || !task.dueAt) return;
  const start = Date.parse(task.dueAt);
  if (Number.isNaN(start) || start <= Date.now()) return;
  const key = `${task.id}:${task.dueAt}`;
  if (attendeeTimers.has(key)) return;
  const notifyAt = start - config.attendeeNotifyMinutes * 60_000;
  if (notifyAt <= Date.now()) {
    void sendAttendees(active, task);
    return;
  }
  const handle = setTimeout(
    () => {
      attendeeTimers.delete(key);
      void sendAttendees(active, task);
    },
    Math.min(notifyAt - Date.now(), 2 ** 31 - 1),
  );
  handle.unref?.();
  attendeeTimers.set(key, handle);
}

/** 以本人身份给参会人建钉钉待办：排除发起人和本人（本人走自己的会前待办）。 */
async function sendAttendees(active: PluginScope, task: TaskRow): Promise<void> {
  if (!dws || !task.eventId || !task.dueAt) return;
  const config = resolveConfig(rawSettingsFromScope(active));
  if (!config.attendeeNotifyEnabled) return;
  const start = Date.parse(task.dueAt);
  if (Number.isNaN(start) || start <= Date.now()) return;
  const marker = `attendees:${task.id}`;
  if (store?.meta(marker) === task.dueAt) return;
  const list = dws.attendees(task.eventId);
  if (!list.ok) {
    store?.setMeta('attendeeLastError', list.error ?? '读取参会人失败');
    active.log.warn(`[attendee] ${task.id} 读取参会人失败：${list.error ?? '未知错误'}`);
    return;
  }
  const organizer = dws.eventOrganizer(task.eventId);
  const recipients = list.list.filter((attendee) => {
    if (attendee.status === 'declined' || attendee.status === 'refused') {
      return false;
    }
    // 本人已经由 sendSoon 给自己建待办，这里跳过，避免重复。
    if (attendee.self === true) return false;
    // 发起人不通知。
    if (organizer?.self === true) return true;
    if (organizer?.userId && attendee.userId === organizer.userId) return false;
    if (organizer?.name && attendee.name === organizer.name) return false;
    return true;
  });
  if (recipients.length === 0) {
    store?.setMeta(marker, task.dueAt);
    return;
  }
  const title = meetingReminderTitle(task);
  const markdown = meetingReminderMarkdown(task, {
    leadMinutes: Math.round(config.attendeeNotifyMinutes),
  });
  const channel = workNotifyOf(config);
  if (channel) {
    const work = await sendWorkNotice(
      active,
      channel,
      recipients.map((attendee) => attendee.userId),
      title,
      markdown,
    );
    if (work.ok) {
      for (const attendee of recipients) {
        store?.setMeta(`attendeeTodo:${task.eventId}:${attendee.userId}:${start}`, '1');
      }
      store?.setMeta('attendeeLastOkAt', new Date().toISOString());
      store?.setMeta(marker, task.dueAt);
      store?.setMeta('attendeeLastError', '');
      active.log.info(`[attendee] ${task.id} 工作通知：成功 ${recipients.length}`);
      return;
    }
    store?.setMeta('attendeeLastError', work.error ?? '发送工作通知失败');
    active.log.warn(`[attendee] ${task.id} 工作通知失败，改发待办：${work.error ?? ''}`);
  }
  let failed = 0;
  let sent = 0;
  for (const attendee of recipients) {
    const doneMarker = `attendeeTodo:${task.eventId}:${attendee.userId}:${start}`;
    if (store?.meta(doneMarker) === '1') {
      sent += 1;
      continue;
    }
    const result = dws.createTodo(attendee.userId, title, task.dueAt);
    if (result.ok) {
      sent += 1;
      store?.setMeta(doneMarker, '1');
    } else {
      failed += 1;
      store?.setMeta('attendeeLastError', result.error ?? '发送失败');
      active.log.warn(
        `[attendee] 给 ${attendee.name || attendee.userId} 建待办失败：${result.error ?? '未知错误'}`,
      );
    }
  }
  if (sent > 0) store?.setMeta('attendeeLastOkAt', new Date().toISOString());
  if (failed === 0) store?.setMeta(marker, task.dueAt);
  active.log.info(`[attendee] ${task.id} 会前通知：成功 ${sent}，失败 ${failed}`);
}

/** 重建全部提醒：激活、同步、改设置、改状态后调用。 */
function scheduleReminders(): void {
  const active = scope;
  const ledger = store;
  if (!active || !ledger) return;
  stopReminderTimers();
  const upcoming = ledger.listUpcoming();
  for (const task of upcoming) {
    if (!task.dueAt) continue;
    const start = Date.parse(task.dueAt);
    if (Number.isNaN(start)) continue;
    const config = resolveConfig(rawSettingsFromScope(active));
    restoreTimer(active, task, start - config.reminderMinutes * 60_000, start);
    if (task.kind === 'meeting' && task.eventId) {
      scheduleAttendees(active, task);
    }
  }
}

function cancelReminder(id: string): void {
  for (const timers of [reminderTimers, attendeeTimers]) {
    for (const [key, handle] of timers) {
      if (key.startsWith(`${id}:`)) {
        clearTimeout(handle);
        timers.delete(key);
      }
    }
  }
}

/* ---------- 钉钉：运行时、授权、监听、日程 ---------- */

function ensureDws(active: PluginScope): DwsClient {
  if (dws) return dws;
  const config = resolveConfig(rawSettingsFromScope(active));
  dws = new DwsClient({
    dataDir: active.dataDir,
    packageDir: packageDirOf(import.meta.url),
    pathOverride: config.dwsPath,
    log: active.log,
  });
  return dws;
}

function stopCalendar(): void {
  if (calendarTimer) {
    clearInterval(calendarTimer);
    calendarTimer = null;
  }
}

function stopBrief(): void {
  if (briefTimer) {
    clearInterval(briefTimer);
    briefTimer = null;
  }
}

function stopListener(): void {
  if (listenerRetry) {
    clearTimeout(listenerRetry);
    listenerRetry = null;
  }
  if (listener) {
    listener.stop();
    listener = null;
  }
}

function emitChanged(payload: Record<string, unknown>): void {
  scope?.events.emit('changed', payload);
}

interface CalendarSyncResult {
  ok: boolean;
  added: number;
  updated: number;
  events: number;
  error: string;
}

async function refreshCalendar(
  active: PluginScope,
): Promise<CalendarSyncResult> {
  const ledger = requireStore();
  const client = ensureDws(active);
  const result = client.calendarWeek();
  if (!result.ok) {
    ledger.setMeta('calendarLastError', result.error);
    active.log.warn(`[dws] 日程同步失败：${result.error}`);
    return { ok: false, added: 0, updated: 0, events: 0, error: result.error };
  }
  const ingested = ingestCalendar(
    ledger,
    result.events,
    new Date(),
    active.log,
  );
  ledger.setMeta('calendarLastAt', new Date().toISOString());
  ledger.setMeta('calendarLastError', '');
  ledger.setMeta('calendarLastCount', String(result.events.length));
  for (const id of ingested.newTaskIds) {
    const task = ledger.get(id);
    if (task) await announceMeeting(task);
  }
  if (ingested.added > 0 || ingested.updated > 0) {
    emitChanged({
      source: 'calendar',
      added: ingested.added,
      updated: ingested.updated,
    });
  }
  return {
    ok: true,
    added: ingested.added,
    updated: ingested.updated,
    events: result.events.length,
    error: '',
  };
}

function scheduleCalendar(active: PluginScope): void {
  stopCalendar();
  const config = resolveConfig(rawSettingsFromScope(active));
  if (!config.dingtalkCalendar) return;
  calendarTimer = setInterval(() => {
    void refreshCalendar(active);
  }, config.calendarMinutes * 60_000);
  calendarTimer.unref?.();
}

/** 早报：到点后发一次（当天已有记录则跳过）。 */
async function maybeSendBrief(
  active: PluginScope,
  force = false,
): Promise<boolean> {
  const ledger = requireStore();
  const config = resolveConfig(rawSettingsFromScope(active));
  if (!force && !config.briefEnabled) return false;
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  if (!force && ledger.meta('briefDate') === day) return false;
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  if (!force && hhmm < config.briefTime) return false;
  const brief = buildBrief(ledger.list({ status: 'all', limit: 500 }), now);
  const result = await notify(active, {
    title: `今日日清 · ${brief.day}`,
    text: briefMarkdown(brief),
  });
  ledger.setMeta('briefDate', day);
  ledger.setMeta('briefLastAt', now.toISOString());
  ledger.setMeta('briefLastOk', result.ok ? '1' : (result.error ?? '0'));
  active.events.emit('brief', { day, sent: result.ok });
  return result.ok;
}

function scheduleBrief(active: PluginScope): void {
  stopBrief();
  briefTimer = setInterval(() => {
    void maybeSendBrief(active);
  }, 60_000);
  briefTimer.unref?.();
}

function scheduleListenerRetry(active: PluginScope): void {
  if (stopping) return;
  if (listenerRetry) clearTimeout(listenerRetry);
  const delay = listenerRetryDelay;
  listenerRetryDelay = Math.min(60_000, listenerRetryDelay * 2);
  listenerRetry = setTimeout(() => {
    listenerRetry = null;
    startListener(active);
  }, delay);
  listenerRetry.unref?.();
}

function startListener(active: PluginScope): void {
  const config = resolveConfig(rawSettingsFromScope(active));
  if (!config.dingtalkListen || stopping) return;
  const ledger = requireStore();
  const client = ensureDws(active);
  const status = client.status();
  if (!status.authorized) {
    ledger.setMeta('listenerLastError', '钉钉未授权');
    return;
  }
  stopListener();
  listenerRetryDelay = 5_000;
  listener = client.startListener({
    ready: () => {
      ledger.setMeta('listenerReadyAt', new Date().toISOString());
      ledger.setMeta('listenerLastError', '');
      active.log.info('[dws] 已开始监听钉钉 @ 我的消息');
    },
    event: (raw) => {
      const result = ingestMessage(ledger, raw, active.log);
      if (result.added) {
        active.log.info(`[dws] 新增 @我 待办：${result.title}`);
        emitChanged({ source: 'dingtalk', id: result.id });
      }
    },
    exit: (code, stderr) => {
      listener = null;
      // 插件停用/应用退出时，监听子进程也会退出：此时数据库可能已关闭，不再写状态。
      if (stopping) return;
      ledger.setMeta(
        'listenerLastError',
        stderr.slice(-300) || `监听进程退出码 ${code}`,
      );
      active.log.warn(`[dws] 消息监听退出（${code}），准备重试`);
      scheduleListenerRetry(active);
    },
  });
}

function startSources(active: PluginScope): void {
  scheduleCalendar(active);
  scheduleBrief(active);
  startListener(active);
}

/* ---------- 同步与状态 ---------- */

/** 同步完成后：新会议发通知、重排提醒、发事件。 */
async function afterSync(result: SyncResult): Promise<void> {
  const active = scope;
  const ledger = store;
  if (!active || !ledger) return;
  for (const id of result.newTaskIds) {
    const task = ledger.get(id);
    if (task && task.kind === 'meeting' && task.dueAt) {
      await announceMeeting(task);
    }
  }
  scheduleReminders();
  active.events.emit('synced', {
    added: result.added,
    scanned: result.scanned,
    finishedAt: result.finishedAt,
  });
}

/**
 * 后台轮询：只有拿到过 ResourceAccess 才有意义（激活时还没有）。
 * 失败只记日志——用户下次打开工作台会看到时间戳与错误。
 */
async function backgroundSync(): Promise<void> {
  const active = scope;
  if (!active || !store || !access || running) return;
  const config = resolveConfig(rawSettingsFromScope(active));
  running = true;
  try {
    const result = await syncMail({
      access,
      store,
      config,
      log: active.log,
      classify: buildClassifier(config),
    });
    store.setMeta('lastSyncAt', result.finishedAt);
    store.setMeta('lastSyncResult', JSON.stringify(result));
    if (result.errors.length > 0) {
      active.log.warn(
        `后台同步完成，但有 ${result.errors.length} 个问题：${result.errors.join('；')}`,
      );
    }
    await afterSync(result);
    await refreshNote(true);
  } catch (error) {
    active.log.warn(
      `后台同步失败：${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    running = false;
  }
}

async function runSync(
  ctx: PluginContext,
  overrideMaxNew?: number,
): Promise<SyncResult> {
  if (running) throw new Error('正在同步中，请稍后再试');
  const ledger = requireStore();
  const config = configOf(ctx);
  const effective =
    overrideMaxNew && overrideMaxNew > 0
      ? { ...config, maxNewPerSync: Math.min(overrideMaxNew, 200) }
      : config;
  running = true;
  try {
    const result = await syncMail({
      access: ctx.access,
      store: ledger,
      config: effective,
      log: ctx.log,
      classify: buildClassifier(effective),
    });
    ledger.setMeta('lastSyncAt', result.finishedAt);
    ledger.setMeta('lastSyncResult', JSON.stringify(result));
    if (result.errors.length > 0) {
      ctx.log.warn(
        `同步完成，但有 ${result.errors.length} 个问题：${result.errors.join('；')}`,
      );
    }
    await afterSync(result);
    await refreshNote(true);
    return result;
  } finally {
    running = false;
  }
}

async function emailProbe(): Promise<Record<string, unknown>> {
  if (!access) return { state: 'unknown', message: '尚未完成首次数据访问' };
  try {
    await access.ls('email://');
    return { state: 'ready' };
  } catch (error) {
    return {
      state: 'missing',
      message: `读不到邮件：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function authSnapshot(): AuthSnapshot {
  const url = authLines.find((line) => /^https?:\/\//.test(line)) ?? '';
  const codeLine = authLines.find((line) => /授权码[:：]/.test(line)) ?? '';
  const code = /授权码[:：]\s*([A-Za-z0-9-]+)/.exec(codeLine)?.[1] ?? '';
  return {
    running: authRunning,
    lines: authLines.slice(-12),
    url,
    code,
    error: asString(store?.meta('dwsAuthError')) || '',
  };
}

function dingtalkStatus(active: PluginScope): Record<string, unknown> {
  const ledger = requireStore();
  const client = ensureDws(active);
  const status = client.status();
  return {
    installed: status.installed,
    authorized: status.authorized,
    profile: status.profile,
    message: status.message,
    runtime: status.binary,
    listenerReadyAt: ledger.meta('listenerReadyAt'),
    listenerLastError: ledger.meta('listenerLastError'),
    calendarLastAt: ledger.meta('calendarLastAt'),
    calendarLastError: ledger.meta('calendarLastError'),
    calendarLastCount: ledger.meta('calendarLastCount'),
    auth: authSnapshot(),
  };
}

function startLogin(active: PluginScope): AuthSnapshot {
  if (authRunning) return authSnapshot();
  const client = ensureDws(active);
  authRunning = true;
  authLines = [];
  store?.setMeta('dwsAuthError', '');
  login = client.loginDevice(
    (line) => {
      authLines.push(line);
      if (authLines.length > 60) authLines = authLines.slice(-60);
      active.events.emit('dwsAuth', { line });
    },
    (ok, message) => {
      authRunning = false;
      login = null;
      if (!ok) store?.setMeta('dwsAuthError', message);
      active.events.emit('dwsAuth', { done: true, ok, message });
      if (ok) {
        active.log.info('[dws] 设备授权成功，开始监听与日程同步');
        startListener(active);
        scheduleCalendar(active);
        void refreshCalendar(active);
      }
    },
  );
  return authSnapshot();
}

const plugin = definePlugin({
  resources: {},
  events: true,
  commands: {
    'ledger.tasks.list': {
      summary: '列出日清工作台中的任务',
      args: {
        status: { type: 'string' },
        taskType: { type: 'string' },
        source: { type: 'string' },
        kind: { type: 'string' },
        q: { type: 'string' },
        limit: { type: 'number', default: 50 },
      },
      expose: { agent: true },
      run: async (input, ctx) => {
        access = ctx.access;
        const ledger = requireStore();
        const status = asString(input.status);
        if (
          status &&
          status !== 'all' &&
          !TASK_STATUSES.includes(status as TaskStatus)
        ) {
          throw new Error(`未知状态：${status}`);
        }
        const taskType = asString(input.taskType);
        const source = asString(input.source);
        if (
          source &&
          !['all', 'email', 'dingtalk', 'manual'].includes(source)
        ) {
          throw new Error(`未知来源：${source}`);
        }
        const kind = asString(input.kind);
        if (kind && !['all', 'meeting', 'todo'].includes(kind)) {
          throw new Error(`未知类型：${kind}`);
        }
        return {
          tasks: ledger.list({
            status:
              status && status !== 'all' ? (status as TaskStatus) : undefined,
            taskType: taskType && taskType !== 'all' ? taskType : undefined,
            source:
              source && source !== 'all' ? (source as TaskSource) : undefined,
            kind: kind && kind !== 'all' ? (kind as TaskKind) : undefined,
            query: asString(input.q),
            limit: Math.min(200, Math.max(1, asNumber(input.limit, 50))),
          }),
          counts: ledger.counts(),
          lastSyncAt: ledger.meta('lastSyncAt'),
        };
      },
    },
    'ledger.tasks.add': {
      summary: '手动加一条待办（可指定截止时间）',
      args: {
        title: { type: 'string', required: true },
        summary: { type: 'string' },
        taskType: { type: 'string' },
        priority: { type: 'string' },
        dueAt: { type: 'string' },
        kind: { type: 'string' },
      },
      expose: { agent: true },
      run: async (input, ctx) => {
        access = ctx.access;
        const ledger = requireStore();
        const title = asString(input.title);
        if (!title) throw new Error('缺少任务标题');
        const priority: TaskRow['priority'] = [
          'low',
          'normal',
          'high',
        ].includes(asString(input.priority))
          ? (asString(input.priority) as TaskRow['priority'])
          : 'normal';
        const dueAt = toIso(input.dueAt ?? null);
        const kind: TaskRow['kind'] =
          asString(input.kind) === 'meeting' || (!input.kind && dueAt)
            ? 'meeting'
            : 'todo';
        const id = ledger.insert({
          externalRef: null,
          sourceType: 'manual',
          sourceName: '手动',
          fromName: '手动添加',
          subject: title,
          receivedAt: new Date().toISOString(),
          title,
          summary: asString(input.summary),
          taskType:
            asString(input.taskType).toUpperCase() ||
            (kind === 'meeting' ? 'MEETING' : 'OTHER'),
          kind,
          needsAction: true,
          confidence: 1,
          priority: kind === 'meeting' ? 'high' : priority,
          dueAt,
          classification: 'manual',
        });
        if (!id) throw new Error('任务写入失败');
        return { task: ledger.get(id) };
      },
    },
    'ledger.tasks.setStatus': {
      summary: '更新任务状态（open / doing / done / ignored）',
      args: {
        id: { type: 'string', required: true },
        status: { type: 'string', required: true },
      },
      expose: { agent: true },
      run: async (input, ctx) => {
        access = ctx.access;
        const ledger = requireStore();
        const id = asString(input.id);
        const status = asString(input.status) as TaskStatus;
        if (!TASK_STATUSES.includes(status))
          throw new Error(`未知状态：${status}`);
        if (!ledger.setStatus(id, status)) throw new Error(`任务不存在：${id}`);
        if (status === 'done' || status === 'ignored') cancelReminder(id);
        scope?.events.emit('changed', { id, status });
        void refreshNote(true);
        return { task: ledger.get(id) };
      },
    },
    'ledger.tasks.setType': {
      summary: '人工修正任务类型',
      args: {
        id: { type: 'string', required: true },
        taskType: { type: 'string', required: true },
      },
      expose: { agent: true },
      run: async (input, ctx) => {
        access = ctx.access;
        const ledger = requireStore();
        const config = configOf(ctx);
        const id = asString(input.id);
        const taskType = asString(input.taskType);
        const known =
          config.labels.some((label) => label.key === taskType) ||
          [
            'RESPOND',
            'SCHEDULE',
            'REQUEST',
            'PAY',
            'REPORT',
            'MEETING',
            'MENTION',
            'OTHER',
          ].includes(taskType);
        if (!known) throw new Error(`未知类型：${taskType}`);
        const next = ledger.setType(
          id,
          taskType,
          labelOrBuiltin(config, taskType),
        );
        if (!next) throw new Error(`任务不存在：${id}`);
        scope?.events.emit('changed', { id, taskType });
        return { task: next };
      },
    },
    'ledger.tasks.instruction': {
      summary: '把一条任务整理成交给助手的执行指令',
      args: { id: { type: 'string', required: true } },
      expose: { agent: true },
      run: async (input, ctx) => {
        access = ctx.access;
        const ledger = requireStore();
        const task = ledger.get(asString(input.id));
        if (!task) throw new Error(`任务不存在：${asString(input.id)}`);
        return { task, text: instructionFor(task) };
      },
    },
    'ledger.today': {
      summary: '今天的日清：日程、@我、待办与已完成，附可直接发的文本',
      args: {},
      expose: { agent: true },
      run: async (_input, ctx) => {
        access = ctx.access;
        const ledger = requireStore();
        const tasks = ledger.list({ status: 'all', limit: 500 });
        const brief: Brief = buildBrief(tasks);
        return { brief, text: briefMarkdown(brief) };
      },
    },
    'ledger.brief.send': {
      summary: '立刻把今天的日清发到自己钉钉',
      args: {},
      expose: { agent: false },
      run: async () => {
        const active = scope;
        if (!active) throw new Error('插件尚未激活');
        const ok = await maybeSendBrief(active, true);
        return { sent: ok };
      },
    },
    'ledger.dws.status': {
      summary: '查看钉钉运行时/授权/监听/日程状态',
      args: {},
      expose: { agent: true },
      run: async (_input, ctx) => {
        access = ctx.access;
        const active = scope;
        if (!active) throw new Error('插件尚未激活');
        return dingtalkStatus(active);
      },
    },
    'ledger.dws.login': {
      summary: '开始钉钉设备码授权（返回授权码与链接）',
      args: {},
      expose: { agent: false },
      run: async (_input, ctx) => {
        access = ctx.access;
        const active = scope;
        if (!active) throw new Error('插件尚未激活');
        const snapshot = startLogin(active);
        if (!snapshot.running && snapshot.error)
          throw new Error(snapshot.error);
        return snapshot;
      },
    },
    'ledger.dws.cancelLogin': {
      summary: '取消进行中的钉钉授权',
      args: {},
      expose: { agent: false },
      run: async () => {
        login?.stop();
        login = null;
        authRunning = false;
        return { cancelled: true };
      },
    },
    'ledger.dws.sync': {
      summary: '立即同步钉钉日程',
      args: {},
      expose: { agent: true },
      run: async (_input, ctx) => {
        const active = scope;
        if (!active) throw new Error('插件尚未激活');
        access = ctx.access;
        return refreshCalendar(active);
      },
    },
    'ledger.dws.setPath': {
      summary: '设置 dws 可执行文件路径（留空使用插件副本）',
      args: { path: { type: 'string' } },
      expose: { agent: false },
      run: async (input) => {
        const active = scope;
        if (!active) throw new Error('插件尚未激活');
        const value = asString(input.path);
        active.settings.set({ dwsPath: value });
        dws = null;
        return { saved: true };
      },
    },
    'ledger.note.today': {
      summary: '读取今天的每日便签（markdown 投影，可给助手写日报）',
      args: { date: { type: 'string' } },
      expose: { agent: true },
      run: async (input) => {
        const active = scope;
        if (!active) throw new Error('插件尚未激活');
        const dateKey = asString(input.date) || localDateKey();
        if (dateKey === localDateKey()) await refreshNote(true);
        const path = join(active.dataDir, 'notes', `${dateKey}.md`);
        const markdown = existsSync(path)
          ? readFileSync(path, 'utf8')
          : '';
        return { date: dateKey, path, markdown };
      },
    },
    'ledger.note.add': {
      summary: '往今天的便签里手动加一条（只写便签，不进任务库）',
      args: { text: { type: 'string' } },
      expose: { agent: true },
      run: async (input) => {
        const active = scope;
        if (!active) throw new Error('插件尚未激活');
        const text = asString(input.text).trim();
        if (!text) throw new Error('便签内容不能为空');
        const dateKey = localDateKey();
        const notesDir = join(active.dataDir, 'notes');
        const path = join(notesDir, `${dateKey}.md`);
        const markdown = existsSync(path)
          ? readFileSync(path, 'utf8')
          : buildNote(requireStore().list({}), dateKey, [], []);
        writeNote(notesDir, dateKey, addManualItem(markdown, text));
        return { date: dateKey, path };
      },
    },
    'ledger.note.toggleManual': {
      summary: '勾选/取消便签里手动加的一条',
      args: { text: { type: 'string' }, done: { type: 'boolean' } },
      expose: { agent: true },
      run: async (input) => {
        const active = scope;
        if (!active) throw new Error('插件尚未激活');
        const dateKey = localDateKey();
        const notesDir = join(active.dataDir, 'notes');
        const path = join(notesDir, `${dateKey}.md`);
        if (!existsSync(path)) throw new Error('今天的便签还没生成');
        const markdown = toggleManualItem(
          readFileSync(path, 'utf8'),
          asString(input.text),
          input.done !== false,
        );
        writeNote(notesDir, dateKey, markdown);
        return { date: dateKey, path };
      },
    },
    'ledger.note.write': {
      summary: '把今天的任务重新投影到便签文件（notes/YYYY-MM-DD.md）',
      args: { date: { type: 'string' } },
      expose: { agent: true },
      run: async (input) => {
        const active = scope;
        if (!active) throw new Error('插件尚未激活');
        await refreshNote(true);
        const dateKey = asString(input.date) || localDateKey();
        return {
          date: dateKey,
          path: join(active.dataDir, 'notes', `${dateKey}.md`),
        };
      },
    },
    'ledger.sync': {
      summary: '立即从邮件同步一轮，识别需要办理的任务与会议',
      args: { maxNewPerSync: { type: 'number' } },
      expose: { agent: true },
      run: async (input, ctx) => {
        access = ctx.access;
        const override = asNumber(input.maxNewPerSync, 0);
        return runSync(ctx, override);
      },
    },
    'ledger.status': {
      summary: '查看日清工作台运行状态',
      args: {},
      expose: { agent: true },
      run: async (_input, ctx) => {
        access = ctx.access;
        const ledger = requireStore();
        await refreshNote();
        const config = configOf(ctx);
        const active = scope;
        const dingtalk = active ? dingtalkStatus(active) : null;
        return {
          activated: true,
          running,
          lastSyncAt: ledger.meta('lastSyncAt'),
          lastSyncResult: ledger.meta('lastSyncResult'),
          counts: ledger.counts(),
          email: await emailProbe(),
          dingtalk,
          notify: {
            target: ledger.meta('notifyTarget'),
            lastError: ledger.meta('notifyLastError'),
            lastOkAt: ledger.meta('notifyLastOkAt'),
          },
          labels: config.labels,
          note: {
            path: ledger.meta('notePath'),
            lastAt: ledger.meta('noteLastAt'),
            error: ledger.meta('noteError'),
          },
          config,
        };
      },
    },
    'ledger.notify.test': {
      summary: '发送一条钉钉测试消息',
      args: {},
      expose: { agent: true },
      run: async (_input, ctx) => {
        access = ctx.access;
        const active = scope;
        if (!active) throw new Error('插件尚未激活');
        if (!dws) throw new Error('dws 尚未就绪');
        const account = dws.selfAccount();
        if (!account) throw new Error('未找到当前钉钉账号');
        const config = resolveConfig(rawSettingsFromScope(active));
        const channel = workNotifyOf(config);
        if (channel) {
          const sample = {
            id: 'sample',
            title: '产品周会',
            dueAt: new Date(Date.now() + 90 * 60_000).toISOString(),
            channel: '钉钉日历',
          } as TaskRow;
          const work = await sendWorkNotice(
            active,
            channel,
            [account.userId],
            meetingReminderTitle(sample),
            meetingReminderMarkdown(sample, { leadMinutes: 15 }),
          );
          if (!work.ok) throw new Error(work.error ?? '发送工作通知失败');
          return { channel: 'work', ok: true };
        }
        const result = dws.createTodo(
          account.userId,
          '【测试】WorkStudio 日清工作台已接通',
        );
        if (!result.ok) throw new Error(result.error ?? '发送失败');
        return { ...result, channel: 'todo' };
      },
    },
  },
  lifecycle: {
    activate: (next) => {
      scope = next;
      access = null;
      stopping = false;
      const dir = next.dataDir || join(tmpdir(), 'ws-task-ledger');
      mkdirSync(dir, { recursive: true });
      store = new LedgerStore(join(dir, 'ledger.db'));
      ensureDws(next).killStaleListeners();
      schedule(next);
      scheduleReminders();
      startSources(next);
      void refreshNote(true);
      void maybeSendBrief(next);
      const restart = (): void => {
        if (scope !== next) return;
        startSources(next);
      };
      for (const key of [
        'syncMinutes',
        'reminderMinutes',
        'attendeeNotifyEnabled',
        'attendeeNotifyMinutes',
        'dingtalkListen',
        'dingtalkCalendar',
        'calendarMinutes',
        'briefTime',
        'briefEnabled',
        'dwsPath',
      ] as const) {
        next.settings.watch(key, () => {
          if (scope !== next) return;
          if (key === 'syncMinutes') {
            schedule(next);
            return;
          }
          if (
            key === 'reminderMinutes' ||
            key === 'attendeeNotifyEnabled' ||
            key === 'attendeeNotifyMinutes'
          ) {
            scheduleReminders();
            return;
          }
          if (key === 'dwsPath') {
            stopListener();
            dws = null;
          }
          restart();
        });
      }
      next.log.info(`日清工作台已激活，数据目录：${dir}`);
    },
    deactivate: () => {
      stopping = true;
      stopTimer();
      stopReminderTimers();
      stopCalendar();
      stopBrief();
      stopListener();
      login?.stop();
      login = null;
      authRunning = false;
      try {
        store?.close();
      } catch {
        /* 关闭失败不影响停用 */
      }
      store = null;
      scope = null;
      access = null;
      dws = null;
      running = false;
    },
  },
});

/** 仅供测试/调试：把 dws 的纯函数解析暴露出来。 */
export { parseJsonOutput };

export const workstudio = plugin;
