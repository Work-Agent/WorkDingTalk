/**
 * 日清工作台：把邮件、钉钉「@我」与钉钉日程汇成一份待办，并给出每日清单。
 *
 * 设计要点：
 * - 邮件内容通过宿主资源面（`email://`，由邮件插件提供）读取，本插件不碰 IMAP 与密码。
 * - 消息、日程、审批和通知使用同一钉钉组织账号。
 * - 判定是纯本地规则（噪音过滤 + 会议识别 + 业务标签关键词 + 动作词），离线可用。
 * - 默认仅提醒本人，给参会人发提醒需在当前账号主动启用。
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

import { onAccountTransition, reader, withApprovalAccount } from '../live-engine.js';
import { needsDingTalkReauthorization, reauthorizationRequired } from '../dingtalk-read-status.js';
import { activeOverview } from '../live-approval-engine.js';
import { briefMarkdown, buildBrief, mergeToday, todayFlows, type TodayFlows } from './brief.ts';
import { randomUUID } from 'node:crypto';
import { DailyContext } from './daily-context.ts';
import { inferRoleType, validRole } from './role.ts';
import { focusCard, planDay, type Preferences } from './workday.ts';
import { createClassifier } from './classifier.ts';
import { ingestCalendar, ingestMessage } from './dingtalk-source.ts';
import { DwsClient, parseJsonOutput } from './dws.ts';
import { Assessments } from './assessment.js';
import { todoCounts } from './todo-groups.js';
import { NativeTodos, type NativeList } from './native-todos.js';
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
import { syncMail, inboxNotices } from './mail-source.ts';
import {
  meetingCardButton,
  meetingDetectedCard,
  meetingReminderMarkdown,
  meetingReminderTitle,
  mentionCard,
} from './notify.ts';
import type { NotifyButton } from './notify.ts';
import { readWorkNotify, saveWorkNotify, sendWorkNotify } from './work-notify.ts';
import { LedgerStore } from './store.ts';
import {
  labelOf,
  resolveConfig,
  TASK_STATUSES,
  toIso,
  WRITABLE_SETTING_KEYS,
  type LedgerConfig,
  type RoleType,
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
/** 会前给其他参会人发提醒的定时器，key 与 reminderTimers 相同。 */
let attendeeTimers = new Map<string, ReturnType<typeof setTimeout>>();

let dws: DwsClient | null = null;
let nativeTodos: NativeTodos | undefined;
let assessments: Assessments | undefined;
let calendarTimer: ReturnType<typeof setInterval> | null = null;
let briefTimer: ReturnType<typeof setInterval> | null = null;
let listener: { stop(): void } | null = null;
let listenerRetry: ReturnType<typeof setTimeout> | null = null;
let listenerRetryDelay = 5_000;
let stopping = false;
let generation = 0;
let connectionMessage = '正在检查钉钉连接';
let connecting: Promise<void> | undefined;
let calendarRequest: Promise<CalendarSyncResult> | undefined;
let sendingBrief = false;
let switchingAccount = false;
let detectedRole: RoleType = 'general';
const dailyContext = new DailyContext();
let sharePreview: { token: string; title: string; text: string; expires: number } | undefined;
function preferences(): Preferences {
  const ledger = requireStore();
  const saved = ledger.meta('dailyRole');
  return {
    choice: validRole(saved) ? saved : 'auto',
    role: validRole(saved) ? saved : detectedRole,
    fold: ledger.meta('dailyFold') !== 'open',
  };
}
let expiredProfile: string | undefined;
const sendingReminders = new Set<string>();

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
    const tasks = store.workspaceRows();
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
  return resolveConfig(rawSettingsOf(ctx), dws?.account.profile);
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

async function tryWorkNotice(
  active: PluginScope,
  client: DwsClient,
  ids: string[],
  message: { title: string; text: string; button?: NotifyButton },
  stillActive: () => boolean,
) {
  const robot = await readWorkNotify(active, client.account.profile).catch(() => null);
  if (!robot?.enabled || !stillActive()) return null;
  return sendWorkNotify(
    robot,
    ids,
    message.title,
    message.text,
    stillActive,
    message.button,
  );
}

// 会前提醒创建待办，日清和会议邀请保留完整正文。
async function notify(
  active: PluginScope,
  message: { title: string; text: string; button?: NotifyButton },
  mode: 'summary' | 'meeting' | 'test' = 'summary',
  dueAt?: string,
) {
  const client = dws;
  if (!client) return { ok: false, error: connectionMessage };
  const userId = client.account.profile.split(':')[1]!;
  const work = await tryWorkNotice(active, client, [userId], message, () => client === dws);
  if (client !== dws) return { ok: false, error: '钉钉账号已切换' };
  const channel = work?.ok ? 'work' : mode === 'summary' ? 'chat' : 'todo';
  const result = work && (work.ok || mode === 'test') ? work
    : mode === 'summary' ? await client.sendSelf(message.title, message.text)
    : await client.createTodo(userId, message.title, dueAt);
  if (client !== dws) return { ok: false, error: '钉钉账号已切换' };
  if (result.error === reauthorizationRequired) expireSession(client);
  if (result.ok) {
    store?.setMeta('notifyLastOkAt', new Date().toISOString());
    store?.setMeta('notifyLastError', '');
    store?.setMeta('notifyTarget', `${client.account.userName}（${{ work: '工作通知', chat: '单聊', todo: '待办' }[channel]}）`);
  } else {
    store?.setMeta('notifyLastError', result.error ?? '发送失败');
  }
  return { ok: result.ok, error: result.error, channel };
}

/** 新会议被发现：发一次「检测到邀请」。 */
async function announceMeeting(task: TaskRow): Promise<void> {
  const active = scope;
  const client = dws;
  if (!active || !client) return;
  const marker = `detected:${task.id}`;
  const sent = store?.meta(marker);
  if (sent === task.dueAt || sent === '1') return;
  const result = await notify(active, {
    ...meetingDetectedCard(task),
    button: meetingCardButton(task) ?? undefined,
  });
  if (client !== dws) return;
  if (result.ok) store?.setMeta(marker, task.dueAt ?? '1');
}

// 同步、切换设置都可能重新排程。上一条提醒仍在发送时，不能再发一次。
async function sendReminder(active: PluginScope, task: TaskRow, type: 'self' | 'attendees') {
  if (!dws) return;
  const key = JSON.stringify([dws.account.profile, task.id, task.dueAt, type]);
  if (sendingReminders.has(key)) return;
  sendingReminders.add(key);
  try {
    if (type === 'self') await sendSoon(active, task);
    else await sendAttendees(active, task);
  } finally {
    sendingReminders.delete(key);
  }
}

function restoreTimer(
  active: PluginScope,
  task: TaskRow,
  remindAt: number,
): void {
  const key = `${task.id}:${task.dueAt}`;
  if (reminderTimers.has(key)) return;
  const now = Date.now();
  if (remindAt <= now) {
    // 已过提醒时间但会还没开始：立刻补发一次。
    void sendReminder(active, task, 'self');
    return;
  }
  const handle = setTimeout(
    () => {
      reminderTimers.delete(key);
      void sendReminder(active, task, 'self');
    },
    Math.min(remindAt - now, 2 ** 31 - 1),
  );
  handle.unref?.();
  reminderTimers.set(key, handle);
}

async function sendSoon(active: PluginScope, task: TaskRow): Promise<void> {
  const marker = `soon:${task.id}`;
  if (store?.meta(marker) === task.dueAt) return;
  if (!task.dueAt) return;
  if (Date.parse(task.dueAt) <= Date.now()) return;
  const client = dws;
  const leadMinutes = Math.round((Date.parse(task.dueAt) - Date.now()) / 60_000);
  const result = await notify(
    active,
    {
      title: meetingReminderTitle(task),
      text: meetingReminderMarkdown(task, { leadMinutes }),
      button: meetingCardButton(task) ?? undefined,
    },
    'meeting',
    task.dueAt,
  );
  if (client !== dws) return;
  if (result.ok) store?.setMeta(marker, task.dueAt);
}

/** 仅在当前账号开启后给其他参会人排提醒。 */

async function announceMention(task: TaskRow): Promise<void> {
  const active = scope;
  if (!active) return;
  const marker = `mention:${task.id}`;
  if (store?.meta(marker)) return;
  try {
    const result = await notify(active, mentionCard(task));
    if (!result.ok) {
      active.log.warn(`@我 通知发送失败：${result.error ?? '未知错误'}`);
      return;
    }
    store?.setMeta(marker, '1');
  } catch (error) {
    active.log.warn(
      `@我 通知发送失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function scheduleAttendees(active: PluginScope, task: TaskRow): void {
  const config = resolveConfig(rawSettingsFromScope(active), dws?.account.profile);
  if (!config.attendeeNotifyEnabled) return;
  if (!task.eventId || !task.dueAt) return;
  const start = Date.parse(task.dueAt);
  if (Number.isNaN(start) || start <= Date.now()) return;
  const key = `${task.id}:${task.dueAt}`;
  if (attendeeTimers.has(key)) return;
  const notifyAt = start - config.attendeeNotifyMinutes * 60_000;
  if (notifyAt <= Date.now()) {
    void sendReminder(active, task, 'attendees');
    return;
  }
  const handle = setTimeout(
    () => {
      attendeeTimers.delete(key);
      void sendReminder(active, task, 'attendees');
    },
    Math.min(notifyAt - Date.now(), 2 ** 31 - 1),
  );
  handle.unref?.();
  attendeeTimers.set(key, handle);
}

/** 给其他参会人发工作通知或创建待办：排除发起人和本人。 */
async function sendAttendees(active: PluginScope, task: TaskRow): Promise<void> {
  if (!dws || !task.eventId || !task.dueAt) return;
  const config = resolveConfig(rawSettingsFromScope(active), dws?.account.profile);
  if (!config.attendeeNotifyEnabled) return;
  const start = Date.parse(task.dueAt);
  if (Number.isNaN(start) || start <= Date.now()) return;
  const marker = `attendees:${task.id}`;
  if (store?.meta(marker) === task.dueAt) return;
  const client = dws;
  const list = await client.attendees(task.eventId);
  if (client !== dws) return;
  if (!list.ok) {
    if (list.error === reauthorizationRequired) expireSession(client);
    store?.setMeta('attendeeLastError', list.error ?? '读取参会人失败');
    active.log.warn(`[attendee] ${task.id} 读取参会人失败：${list.error ?? '未知错误'}`);
    return;
  }
  const organizer = await client.eventOrganizer(task.eventId);
  if (client !== dws || !organizer || (!organizer.self && !organizer.userId && !organizer.name)) return;
  const doneMarker = (id: string) => `attendeeTodo:${task.eventId}:${id}:${start}`;
  const seen = new Set<string>();
  const recipients = list.list.filter((attendee) => {
    if (seen.has(attendee.userId) || store?.meta(doneMarker(attendee.userId)) === '1') return false;
    seen.add(attendee.userId);
    if (/^(declined|refused)$/i.test(attendee.status)) {
      return false;
    }
    // 本人走个人提醒，参会人通知只发给其他人。
    if (attendee.self || attendee.userId === client.account.profile.split(':')[1]) return false;
    if (organizer?.userId && attendee.userId === organizer.userId) return false;
    if (organizer?.name && attendee.name === organizer.name) return false;
    return true;
  });
  if (recipients.length === 0) {
    store?.setMeta(marker, task.dueAt);
    return;
  }
  const minutes = Math.max(0, Math.round((start - Date.now()) / 60_000));
  const title = meetingReminderTitle(task);
  const stillActive = () => client === dws && Date.now() < start &&
    resolveConfig(rawSettingsFromScope(active), client.account.profile).attendeeNotifyEnabled;
  const work = await tryWorkNotice(
    active,
    client,
    recipients.map((item) => item.userId),
    {
      title,
      text: meetingReminderMarkdown(task, { leadMinutes: minutes }),
      button: meetingCardButton(task) ?? undefined,
    },
    stillActive,
  );
  if (client !== dws) return;
  let failed = 0;
  let sent = 0;
  for (const attendee of recipients) {
    if (!work?.ok && !stillActive()) return;
    const result = work?.ok ? work : await client.createTodo(attendee.userId, title, task.dueAt);
    if (client !== dws) return;
    if (result.error === reauthorizationRequired) { expireSession(client); return; }
    if (result.ok) {
      store?.setMeta(doneMarker(attendee.userId), '1');
      sent += 1;
    } else {
      failed += 1;
      store?.setMeta('attendeeLastError', result.error ?? '发送失败');
      active.log.warn(
        `[attendee] 通知 ${attendee.name || attendee.userId} 失败：${result.error ?? '未知错误'}`,
      );
    }
  }
  if (sent > 0) store?.setMeta('attendeeLastOkAt', new Date().toISOString());
  if (failed === 0) {
    store?.setMeta(marker, task.dueAt);
    store?.setMeta('attendeeLastError', '');
  }
  active.log.info(`[attendee] ${task.id} 会前通知：成功 ${sent}，失败 ${failed}`);
}

/** 重建全部提醒：激活、同步、改设置、改状态后调用。 */
function scheduleReminders(): void {
  const active = scope;
  const ledger = store;
  if (!active || !ledger || !dws) return;
  stopReminderTimers();
  const upcoming = ledger.listUpcoming();
  const config = resolveConfig(rawSettingsFromScope(active), dws.account.profile);
  for (const task of upcoming) {
    if (!task.dueAt) continue;
    const start = Date.parse(task.dueAt);
    if (Number.isNaN(start)) continue;
    restoreTimer(active, task, start - config.reminderMinutes * 60_000);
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

function disconnect() {
  generation++;
  stopListener();
  stopCalendar();
  stopBrief();
  stopReminderTimers();
  calendarRequest = undefined;
  connecting = undefined;
  dws = null;
  nativeTodos = undefined;
  void assessments?.disconnect();
  assessments = undefined;
  store?.selectProfile(null);
  detectedRole = 'general';
  dailyContext.clear();
  sharePreview = undefined;
  connectionMessage = '正在切换钉钉账号';
}

/** 按当前登录人（钉钉通讯录姓名对应的岗位/部门）自动决定工作台岗位。 */
async function loadCurrentRole(client: DwsClient): Promise<void> {
  const profile = client.account.profile;
  const userId = profile.split(':')[1] ?? '';
  let role: RoleType = 'general';
  try {
    if (userId) {
      const response = await client.contact([userId]);
      const rows = Array.isArray(response?.result) ? response.result : [];
      let title = '';
      const departments: string[] = [];
      for (const raw of rows) {
        const row = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
        const model = row.orgEmployeeModel && typeof row.orgEmployeeModel === 'object'
          ? (row.orgEmployeeModel as Record<string, unknown>)
          : row;
        if (model.userId && model.userId !== userId) continue;
        if (model.corpId && model.corpId !== profile.split(':')[0]) continue;
        if (!title && typeof model.orgTitle === 'string') title = model.orgTitle;
        if (Array.isArray(model.depts)) {
          for (const dept of model.depts) {
            if (!dept || typeof dept !== 'object') continue;
            const entry = dept as Record<string, unknown>;
            for (const key of ['deptName', 'deptPathName']) {
              if (typeof entry[key] === 'string' && entry[key]) departments.push(entry[key] as string);
            }
          }
        }
      }
      role = inferRoleType({ title, departments });
    }
  } catch {
    role = 'general';
  }
  if (dws === client) {
    detectedRole = role;
    if (role !== 'general') scope?.events.emit('dailyPreferencesChanged');
  }
}

async function connect(active: PluginScope, version: number) {
  try {
    const oa = reader();
    const state = await oa.connection();
    if (version !== generation) return;
    if (state.type !== 'ready' || !state.profile) {
      connectionMessage = state.message || (state.type === 'waiting' ? '等待钉钉授权' :
        state.type === 'mismatch' ? '请在流程总览确认账号' : '请在流程总览连接钉钉');
      return;
    }
    const [binary, env] = await Promise.all([oa.runtime(), oa.initialize()]);
    if (version !== generation) return;
    dws = new DwsClient(binary, env, state.profile, active.log);
    const session = dws;
    nativeTodos = new NativeTodos(oa, session.account.profile, () => session === dws);
    assessments = new Assessments(nativeTodos, oa, session.account.profile, active.secrets, () => session === dws,
      (event, data) => active.events.emit(event, data));
    store?.selectProfile(state.profile.profile);
    void loadCurrentRole(session);
    connectionMessage = '已连接';
    listenerRetryDelay = 5000;
    startSources(active);
    scheduleReminders();
    if (resolveConfig(rawSettingsFromScope(active)).dingtalkCalendar) {
      void refreshCalendar(active).then(() => {
        if (version === generation) void maybeSendBrief(active);
      });
    } else void maybeSendBrief(active);
  } catch (error) {
    if (version !== generation) return;
    stopListener();
    stopCalendar();
    stopBrief();
    stopReminderTimers();
    dws = null;
    nativeTodos = undefined;
    void assessments?.disconnect();
    assessments = undefined;
    store?.selectProfile(null);
    detectedRole = 'general';
    dailyContext.clear();
    sharePreview = undefined;
    connectionMessage = error instanceof Error && /授权|连接|权限/.test(error.message)
      ? error.message : '钉钉运行程序异常，请检查插件安装';
  }
}

// 本地 auth status 仍可能显示已登录，服务端的明确续期拒绝优先。
function expireSession(client: DwsClient) {
  if (dws !== client) return;
  expiredProfile = client.account.profile;
  stopListener();
  stopCalendar();
  stopBrief();
  stopReminderTimers();
  calendarRequest = undefined;
  dws = null;
  nativeTodos = undefined;
  void assessments?.disconnect();
  assessments = undefined;
  store?.selectProfile(null);
  detectedRole = 'general';
  dailyContext.clear();
  sharePreview = undefined;
  connectionMessage = reauthorizationRequired;
  activeOverview().invalidate();
  scope?.events.emit('nativeReset');
  void refreshNote(true);
  emitChanged({ source: 'account' });
}

function accountTransition(changing: boolean) {
  const active = scope;
  if (!active || stopping) return;
  expiredProfile = undefined;
  switchingAccount = changing;
  disconnect();
  void refreshNote(true);
  if (changing) return;
  const version = generation;
  connecting = connect(active, version).then(() => {
    if (version !== generation) return;
    connecting = undefined;
    void refreshNote(true);
    if (dws) emitChanged({ source: 'account' });
  });
}

async function checkConnection() {
  if (connecting) return connecting;
  if (!scope || switchingAccount || stopping) return;
  const version = generation;
  try {
    const state = await reader().connection();
    if (version !== generation) return connecting;
    if (state.type === 'ready' && state.profile &&
        (state.profile.profile === dws?.account.profile || state.profile.profile === expiredProfile)) return;
    if (!dws && state.type !== 'ready') return;
  } catch {
    if (version !== generation || !dws) return;
  }
  scope.events.emit('nativeSwitching');
  accountTransition(false);
  await connecting;
  scope?.events.emit('nativeConnected');
}

async function readFlows(force = false): Promise<TodayFlows> {
  const empty = { pending: [], followUp: [] };
  const client = dws;
  if (!client) return { ...empty, warning: connectionMessage };
  try {
    const data = await withApprovalAccount(() => activeOverview().overview(force, client.account.profile));
    if (dws !== client) return { ...empty, warning: connectionMessage };
    return todayFlows(data);
  } catch (error) {
    if (needsDingTalkReauthorization(error)) expireSession(client);
    return { ...empty, warning: error instanceof Error ? error.message : '审批读取失败，请重试' };
  }
}

async function withAssessment<T>(run: (service: Assessments) => Promise<T>, writing = false) {
  await checkConnection();
  const session = dws;
  const service = assessments;
  if (!session || !service) throw new Error(connectionMessage);
  try {
    const result = await withApprovalAccount(() => run(service), writing);
    if (session !== dws) throw new Error('钉钉账号已切换，请刷新。');
    return result;
  } catch (error) {
    if (needsDingTalkReauthorization(error)) expireSession(session);
    throw error;
  }
}

async function readNative(forPage = false): Promise<NativeList> {
  const session = dws;
  const tasks = nativeTodos;
  if (session && tasks) {
    try {
      const list = await withApprovalAccount(() => forPage ? tasks.page() : tasks.list());
      if (session === dws) return list;
    } catch (error) {
      if (needsDingTalkReauthorization(error)) expireSession(session);
      if (session === dws) return { items: [], warning: '钉钉原生待办暂时无法核实，请刷新重试。' };
    }
  }
  return { items: [], warning: connectionMessage };
}

async function todaySources(force = false) {
  const session = dws;
  const [flows, native] = await Promise.all([readFlows(force), readNative()]);
  if (session !== dws || expiredProfile) return {
    flows: { pending: [], followUp: [], warning: connectionMessage },
    native: { items: [], warning: connectionMessage },
  };
  return mergeToday(flows, native);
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
    const previous = listener;
    listener = null;
    previous.stop();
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

function refreshCalendar(active: PluginScope): Promise<CalendarSyncResult> {
  if (calendarRequest) return calendarRequest;
  const request = syncCalendar(active).finally(() => {
    if (calendarRequest === request) calendarRequest = undefined;
  });
  calendarRequest = request;
  return request;
}

async function syncCalendar(
  active: PluginScope,
): Promise<CalendarSyncResult> {
  const ledger = requireStore();
  const client = dws;
  const failed = { ok: false, added: 0, updated: 0, events: 0 };
  if (!client) return { ...failed, error: connectionMessage };
  const result = await client.calendarWeek().catch(() => ({
    ok: false, events: [], error: '日程读取失败，请重试',
  }));
  if (client !== dws) return { ...failed, error: '钉钉账号已切换' };
  if (!result.ok) {
    ledger.setMeta('calendarLastError', result.error);
    if (result.error === reauthorizationRequired) expireSession(client);
    active.log.warn(`[dws] 日程同步失败：${result.error}`);
    return { ok: false, added: 0, updated: 0, events: 0, error: result.error };
  }
  // +week 只返回标题/起止；临近日程补一次详情，拿到线上会议与详情链接。
  const horizon = Date.now() + 12 * 60 * 60 * 1000;
  await Promise.all(
    result.events.map(async (event) => {
      if (!event.startAt) return;
      const start = Date.parse(event.startAt);
      if (Number.isNaN(start) || start > horizon) return;
      const links = await client.eventLinks(event.eventId).catch(() => null);
      if (!links) return;
      event.detailUrl = event.detailUrl ?? links.detailUrl;
      event.meetingUrl = event.meetingUrl ?? links.meetingUrl;
    }),
  );
  if (client !== dws) return { ...failed, error: '钉钉账号已切换' };
  const ingested = ingestCalendar(
    ledger,
    result.events,
    new Date(),
    active.log,
  );
  ledger.setMeta('calendarLastAt', new Date().toISOString());
  ledger.setMeta('calendarLastError', '');
  ledger.setMeta('calendarLastCount', String(result.events.length));
  if (ingested.added || ingested.updated) scheduleReminders();
  void refreshNote(true);
  for (const id of ingested.newTaskIds) {
    const task = ledger.get(id);
    if (task) void announceMeeting(task);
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
  const config = resolveConfig(rawSettingsFromScope(active), dws?.account.profile);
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
  const config = resolveConfig(rawSettingsFromScope(active), dws?.account.profile);
  if (!force && !config.briefEnabled) return false;
  const now = new Date();
  const day = localDateKey(now);
  if (!force && ledger.meta('briefDate') === day) return false;
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  if (!force && hhmm < config.briefTime) return false;
  const client = dws;
  if (!client || sendingBrief) return false;
  sendingBrief = true;
  try {
    const flows = await readFlows();
    if (client !== dws) return false;
    if (flows.warning) {
      await checkConnection();
      if (client !== dws) return false;
    }
    // 主动推送沿用原有近期摘要范围。页面可查全部未处理事项，不扩大自动外发内容。
    const brief = buildBrief(ledger.workspaceRows(now), now);
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate()+1);
    const since = new Date(now.getFullYear(), now.getMonth(), now.getDate()-7);
    brief.mentions = brief.mentions.filter(row => !row.receivedAt || localDateKey(new Date(row.receivedAt)) === day);
    brief.tasks = brief.tasks.filter(row => row.dueAt ? Date.parse(row.dueAt) < tomorrow.getTime()
      : row.receivedAt && Date.parse(row.receivedAt) >= since.getTime()).slice(0, 12);
    brief.overdue = brief.overdue.filter(row => row.dueAt && Date.parse(row.dueAt) < midnight.getTime());
    brief.flows = flows;
    const result = await notify(active, {
      title: `今日日清 · ${brief.day}`,
      text: briefMarkdown(brief),
    });
    if (client !== dws) return false;
    ledger.setMeta('briefDate', day);
    ledger.setMeta('briefLastAt', now.toISOString());
    ledger.setMeta('briefLastOk', result.ok ? '1' : (result.error ?? '0'));
    active.events.emit('brief', { day, sent: result.ok });
    return result.ok;
  } finally {
    sendingBrief = false;
  }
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
  const config = resolveConfig(rawSettingsFromScope(active), dws?.account.profile);
  stopListener();
  const client = dws;
  if (!client || stopping) return;
  const ledger = requireStore();
  ledger.setMeta('listenerReadyAt', '');
  ledger.setMeta('listenerLastError', '');
  if (!config.dingtalkListen) return;
  const handle = client.startListener({
    ready: () => {
      if (listener !== handle) return;
      listenerRetryDelay = 5000;
      ledger.setMeta('listenerReadyAt', new Date().toISOString());
      ledger.setMeta('listenerLastError', '');
      active.log.info('[dws] 已开始监听钉钉 @ 我的消息');
    },
    event: (raw) => {
      if (listener !== handle) return;
      const result = ingestMessage(ledger, raw, active.log);
      if (result.added) {
        active.log.info(`[dws] 新增 @我 待办：${result.title}`);
        emitChanged({ source: 'dingtalk', id: result.id });
        const task = result.id ? ledger.get(result.id) : null;
        if (task) void announceMention(task);
      }
    },
    exit: (code, stderr) => {
      if (listener !== handle) return;
      listener = null;
      ledger.setMeta('listenerReadyAt', '');
      // 插件停用/应用退出时，监听子进程也会退出：此时数据库可能已关闭，不再写状态。
      if (stopping) return;
      ledger.setMeta(
        'listenerLastError',
        stderr.slice(-300) || `监听进程退出码 ${code}`,
      );
      active.log.warn(`[dws] 消息监听退出（${code}），准备重试`);
      if (stderr === reauthorizationRequired) expireSession(client);
      else scheduleListenerRetry(active);
    },
  });
  listener = handle;
}

function startSources(active: PluginScope): void {
  if (!dws) return;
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
  const version = generation;
  for (const id of result.newTaskIds) {
    if (version !== generation) return;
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
  const config = resolveConfig(rawSettingsFromScope(active), dws?.account.profile);
  const version = generation;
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
    if (version === generation) await afterSync(result);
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
  const version = generation;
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
    if (version === generation) await afterSync(result);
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

// 每个来源独立报告覆盖范围，失败或首次同步前不能宣称已清。
function dailyWarnings(config: LedgerConfig) {
  const ledger = requireStore();
  const warnings: string[] = [];
  const last = ledger.meta('lastSyncResult');
  const mail = last ? parseJsonOutput(last) as Partial<SyncResult> | null : null;
  if (!last || !mail?.accounts) warnings.push('邮件尚未同步或没有可用邮箱');
  else if (mail.errors?.length || mail.failed) warnings.push('部分邮件未能同步');
  else if (!mail.finishedAt || localDateKey(new Date(mail.finishedAt)) !== localDateKey()) warnings.push('邮件尚未同步到今天');
  if (!dws) warnings.push(connectionMessage || '钉钉未连接');
  else {
    if (config.dingtalkCalendar && (localDateKey(new Date(ledger.meta('calendarLastAt') || 0)) !== localDateKey() || ledger.meta('calendarLastError')))
      warnings.push('钉钉日程未同步');
    if (config.dingtalkListen && (!ledger.meta('listenerReadyAt') || ledger.meta('listenerLastError')))
      warnings.push('@我监听未就绪');
  }
  return warnings;
}

function dingtalkStatus() {
  const ledger = requireStore();
  const account = dws?.account;
  return {
    authorized: !!account,
    profile: account ? [account.userName, account.corpName].filter(Boolean).join(' · ') || account.profile : '',
    message: connectionMessage,
    listenerReadyAt: ledger.meta('listenerReadyAt'),
    listenerLastError: ledger.meta('listenerLastError'),
    calendarLastAt: ledger.meta('calendarLastAt'),
    calendarLastError: ledger.meta('calendarLastError'),
    calendarLastCount: ledger.meta('calendarLastCount'),
  };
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
        await connecting;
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
    'ledger.connectPerformance': {
      summary: '为当前评分任务生成蓝凌无痕授权链接',
      args: { key: { type: 'string', required: true } },
      expose: { agent: false },
      run: input => withAssessment(service => service.connect(String(input.key))),
    },
    'ledger.disconnectPerformance': {
      summary: '断开蓝凌连接，清除临时试算',
      args: {},
      expose: { agent: false },
      run: () => withAssessment(async service => { await service.disconnect(); return { disconnected: true }; }),
    },
    'ledger.assessmentStatus': {
      summary: '核对单份考核的可见性与本机草稿状态',
      args: { key: { type: 'string', required: true } },
      expose: { agent: false },
      run: input => withAssessment(service => service.inspect(String(input.key))),
    },
    'ledger.startAssessment': {
      summary: '依据原单规则创建临时核对表',
      args: { key: { type: 'string', required: true }, revision: { type: 'string', required: true } },
      expose: { agent: false },
      run: input => withAssessment(service => service.start(String(input.key),String(input.revision))),
    },
    'ledger.assessmentFocus': {
      summary: '同步当前核对分项给同一工作区的常驻助手',
      args: { workspaceId: { type: 'string', required: true }, id: { type: 'string', required: true },
        operation: { type: 'string', required: true }, label: { type: 'string', display: 'secret' } },
      expose: { agent: false },
      run: input => withAssessment(async service => service.jobs.context(input)),
    },
    'ledger.requestAssessment': {
      summary: '仅向本工作区助手发送待确认的考核请求',
      args: { workspaceId: { type: 'string', required: true }, intent: { type: 'string', required: true },
        items: { type: 'string', required: true, display: 'secret' } },
      expose: { agent: false },
      run: input => withAssessment(async service => service.jobs.request(input)),
    },
    'ledger.assessmentStep': {
      summary: '确认、推进或停止当前考核请求，逐人隔离上下文',
      args: { workspaceId: { type: 'string', required: true }, id: { type: 'string', required: true },
        operation: { type: 'string', required: true }, request: { type: 'string', display: 'secret' }, success: { type: 'boolean' } },
      expose: { agent: false },
      run: input => withAssessment(async service => service.jobs.step(input)),
    },
    'ledger.assessmentProposal': {
      summary: '读取人工核对所需的建议，保留已编辑的原文',
      args: { workspaceId: { type: 'string', required: true }, id: { type: 'string', required: true },
        key: { type: 'string', required: true }, revision: { type: 'string', required: true } },
      expose: { agent: false },
      run: input => withAssessment(async service => service.jobs.proposal(input)),
    },
    'ledger.suggestAssessment': {
      summary: '只回应主管发起的考核评语润色或补充依据后的复评。建议分须有主管确认的依据。不会覆盖草稿。',
      args: { key: { type: 'string', required: true }, request: { type: 'string', required: true, display: 'secret' },
        comment: { type: 'string', required: true, display: 'secret' }, suggestion: { type: 'number' } },
      expose: { agent: true },
      run: input => withAssessment(service => service.feedback(String(input.key),input)),
    },
    'ledger.readAssessment': {
      summary: '按 today 返回的 key 核验智能考核，读取可见指标及评分记录。connect 需在评分草稿页连接蓝凌，restricted 仅可打开原单。',
      args: { key: { type: 'string', required: true }, request: { type: 'string', display: 'secret' } },
      expose: { agent: true },
      run: input => withAssessment(service => service.read(String(input.key),input.request)),
    },
    'ledger.scoreAssessment': {
      summary: '按原单分制试算。rows 为 JSON 数组，rule 可用 ratio、inverse、deduct、rubric 或 manual。rubric 仅选原单明确分档，附 tier 原行、evidence 原文及 comment。',
      args: { key: { type: 'string', required: true }, revision: { type: 'string', required: true },
        request: { type: 'string', display: 'secret' },
        rows: { type: 'string', required: true, display: 'secret' }, weighted: { type: 'boolean' } },
      expose: { agent: true },
      run: input => withAssessment(service => service.score(String(input.key), input)),
    },
    'ledger.prepareAssessment': {
      summary: '根据试算凭证和评语生成临时考核草稿，用 open 打开返回的 ref 供用户逐项确认。不会写入蓝凌。',
      args: { key: { type: 'string', required: true }, calculation: { type: 'string', required: true },
        request: { type: 'string', display: 'secret' },
        summary: { type: 'string', display: 'secret' } },
      expose: { agent: true },
      run: input => withAssessment(service => service.prepare(String(input.key), input)),
    },
    'ledger.assessmentReview': {
      summary: '在核对页查看指标和本机评分草稿',
      args: { key: { type: 'string', required: true } },
      expose: { agent: false },
      run: input => withAssessment(service => service.review(String(input.key))),
    },
    'ledger.saveAssessmentDraft': {
      summary: '人工确认后加密保存本机评分草稿，不提交到蓝凌',
      args: { key: { type: 'string', required: true }, confirmation: { type: 'string', required: true, display: 'secret' },
        rows: { type: 'string', required: true, display: 'secret' }, summary: { type: 'string', display: 'secret' } },
      expose: { agent: false },
      run: input => withAssessment(service => service.save(String(input.key), input), true),
    },
    'ledger.todoSummary': {
      summary: '首页只读取当前执行人的待办分类数和截止时间统计',
      args: {},
      expose: { agent: false },
      run: async () => {
        await checkConnection();
        const session = dws;
        if (!session) return { state: 'disconnected' };
        const list = await readNative();
        if (session !== dws) return { state: 'disconnected' };
        if (list.warning && !list.items.length) return { state: 'unavailable' };
        return { state: list.warning ? 'partial' : 'ready', counts: todoCounts(list.items) };
      },
    },
    'ledger.nativeTodos': {
      summary: '读取当前组织分配给我的未完成钉钉待办与智能考核',
      args: {},
      expose: { agent: false },
      run: async () => {
        await checkConnection();
        const session = dws;
        const result = await readNative(true);
        if (session !== dws) throw new Error(connectionMessage);
        const account = session?.account;
        return { ...result, account: account ? [account.userName, account.corpName].filter(Boolean).join(' · ') : '' };
      },
    },
    'ledger.prepareNativeTodoDelete': {
      summary: '核对当前账号是否独自创建和参与此待办，供本人确认删除',
      args: { key: { type: 'string', required: true } },
      expose: { agent: false },
      run: async (input) => {
        await checkConnection();
        const session = dws;
        const tasks = nativeTodos;
        if (!session || !tasks) throw new Error(connectionMessage);
        try {
          const preview = await withApprovalAccount(() => tasks.prepareDelete(String(input.key)));
          if (session !== dws) throw new Error(connectionMessage);
          const account = [session.account.userName, session.account.corpName].filter(Boolean).join(' · ');
          return { ...preview, account };
        } catch (error) {
          if (needsDingTalkReauthorization(error)) expireSession(session);
          throw error;
        }
      },
    },
    'ledger.confirmNativeTodoDelete': {
      summary: '本人在原生待办页确认后，从钉钉删除单条待办并回查',
      args: { key: { type: 'string', required: true }, confirmationSecret: { type: 'string', required: true } },
      expose: { agent: false },
      run: async (input) => {
        await checkConnection();
        const session = dws;
        const tasks = nativeTodos;
        if (!session || !tasks) throw new Error(connectionMessage);
        try {
          return await withApprovalAccount(() => tasks.confirmDelete(String(input.key), String(input.confirmationSecret)), true);
        } catch (error) {
          if (needsDingTalkReauthorization(error)) expireSession(session);
          throw error;
        } finally {
          if (session === dws) scope?.events.emit('nativeTodosChanged');
        }
      },
    },
    'ledger.openNativeTodo': {
      summary: '重新核实当前执行人并读取待办详情或原单入口',
      args: { key: { type: 'string', required: true } },
      expose: { agent: false },
      run: async (input) => {
        await checkConnection();
        const session = dws;
        const tasks = nativeTodos;
        if (!session || !tasks) throw new Error(connectionMessage);
        try {
          const result = await withApprovalAccount(() => tasks.open(String(input.key)));
          if (session === dws) return result;
        } catch (error) {
          if (needsDingTalkReauthorization(error)) expireSession(session);
        }
        throw new Error(expiredProfile ? reauthorizationRequired : '无法核实当前账号仍是待办执行人，请刷新后重试。');
      },
    },
    'ledger.inboxNotices': {
      summary: '只读查看最近的普通通知，不计为待办',
      args: {},
      expose: { agent: false },
      run: async (_,ctx) => inboxNotices(ctx.access,requireStore()),
    },
    'ledger.workspaceRows': {
      summary: '读取当前工作台未完成事项、近期处理记录和本机便签',
      args: {},
      expose: { agent: false },
      run: async (_input, ctx) => {
        await checkConnection();
        const ledger = requireStore();
        const now = new Date();
        const tasks = ledger.workspaceRows(now);
        return { tasks, brief: buildBrief(tasks, now), counts: ledger.counts(),
          lastSyncAt: ledger.meta('lastSyncAt'), preferences: preferences(), warnings: dailyWarnings(configOf(ctx)),
          notes: scope ? readManualItems(join(scope.dataDir, 'notes'), localDateKey(now)) : [] };
      },
    },
    'ledger.dailyPreferences': {
      summary: '仅为当前组织和账号保存工作台排序与折叠偏好',
      args: { role: {type:'string',required:true}, fold: {type:'boolean',required:true},
        profile: {type:'string',required:true} },
      expose: { agent: false },
      run: async input => {
        await checkConnection();
        if (input.profile !== (dws?.account.profile ?? '')) throw Error('账号已切换，请刷新');
        if ((input.role !== 'auto' && !validRole(input.role)) || typeof input.fold !== 'boolean')
          throw Error('工作台偏好无效');
        requireStore().setMeta('dailyRole', input.role);
        requireStore().setMeta('dailyFold', input.fold ? 'fold' : 'open');
        scope?.events.emit('dailyPreferencesChanged');
        return preferences();
      },
    },
    'ledger.dailyContext': {
      summary: '在当前日清和同一工作区助手之间定位事项，草稿须本人发送',
      args: { workspaceId: {type:'string',required:true}, id:{type:'string'}, operation:{type:'string',required:true},
        index: {type:'number'}, payload:{type:'string',display:'secret'} },
      expose: { agent: false },
      run: async input => {
        if (switchingAccount) throw Error('正在切换账号');
        return dailyContext.run(input, (name, marker) => scope?.events.emit(name, marker));
      },
    },
    'ledger.sharePreview': {
      summary: '预览可复制或发送给本人的日清，不传出便签、群消息和原生待办',
      args: {},
      expose: { agent:false },
      run: async (_input, ctx) => {
        await checkConnection();
        const version = generation;
        const flows = await readFlows();
        if (version !== generation) throw Error('账号已切换，请重试');
        const brief = buildBrief(requireStore().workspaceRows());
        brief.flows = flows;
        const token = randomUUID();
        const text = briefMarkdown(brief, true);
        sharePreview = { token, text, title: `今日日清 · ${brief.day}`, expires: Date.now() + 120_000 };
        return { token, text, recipient: dws ? dingtalkStatus().profile : '', warnings: dailyWarnings(configOf(ctx)) };
      },
    },
    'ledger.sendPreview': {
      summary: '按刚刚确认的清单原文发送至本人钉钉',
      args: {token:{type:'string',required:true,display:'secret'}},
      expose: {agent:false},
      run: async input => {
        await checkConnection();
        const preview = sharePreview;
        if (!scope || !dws || !preview || preview.token !== input.token || Date.now() > preview.expires)
          throw Error('预览已过期或账号已切换，请重新核对。');
        sharePreview = undefined;
        const result = await notify(scope, {title:preview.title,text:preview.text});
        return {sent:result.ok, error:result.error};
      },
    },
    'ledger.today': {
      summary: '今天的待审批、跟进、智能考核、钉钉原生待办、日程、@我、待办与已完成',
      args: { localOnly: { type: 'boolean' } },
      expose: { agent: true },
      run: async (input, ctx) => {
        access = ctx.access;
        if (input.localOnly === true) await connecting;
        else await checkConnection();
        const version = generation;
        const sources = input.localOnly === true ? undefined : await todaySources();
        if (version !== generation) throw new Error('钉钉账号已切换，请刷新');
        const brief = buildBrief(requireStore().workspaceRows());
        if (sources) Object.assign(brief, sources);
        // 首页显示手动便签，复制清单和钉钉推送只使用工作清单。
        const notes = input.localOnly === true && scope
          ? readManualItems(join(scope.dataDir, 'notes'), localDateKey()) : undefined;
        const { role } = preferences();
        const config = configOf(ctx);
        const warnings = dailyWarnings(config);
        if (!config.dingtalkCalendar) warnings.push('日程自动同步关闭');
        if (!config.dingtalkListen) warnings.push('@我监听关闭');
        if (brief.native?.warning) warnings.push(brief.native.warning);
        if (brief.flows?.warning) warnings.push(brief.flows.warning);
        return { brief, text: briefMarkdown(brief), notes, warnings,
          focus: focusCard(planDay(brief, role), role, !sources || warnings.length > 0) };
      },
    },
    'ledger.brief.send': {
      summary: '立刻把今天的日清发到自己钉钉',
      args: {},
      expose: { agent: false },
      run: async () => {
        const active = scope;
        if (!active) throw new Error('插件尚未激活');
        await checkConnection();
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
        await checkConnection();
        return dingtalkStatus();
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
        await checkConnection();
        return refreshCalendar(active);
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
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) throw new Error('日期格式应为 YYYY-MM-DD');
        if (dateKey === localDateKey()) await refreshNote(true);
        const path = join(active.dataDir, 'notes', `${dateKey}.md`);
        const markdown = existsSync(path)
          ? readFileSync(path, 'utf8').split('\n').filter((line) => {
              const id = /\^t-(\S+)$/.exec(line)?.[1];
              return !id || requireStore().get(id) !== null;
            }).join('\n')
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
          : buildNote(requireStore().workspaceRows(), dateKey, [], []);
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
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) throw new Error('日期格式应为 YYYY-MM-DD');
        return {
          date: dateKey,
          path: join(active.dataDir, 'notes', `${dateKey}.md`),
        };
      },
    },
    'ledger.sync': {
      summary: '同步钉钉审批、智能考核、原生待办、日程和邮件，分别返回各来源状态',
      args: { maxNewPerSync: { type: 'number' } },
      expose: { agent: true },
      run: async (input, ctx) => {
        access = ctx.access;
        const override = asNumber(input.maxNewPerSync, 0);
        const active = scope;
        if (!active) throw new Error('插件尚未激活');
        await checkConnection();
        const version = generation;
        const [mail, calendar, sources] = await Promise.all([
          runSync(ctx, override).catch((error) => ({
            added: 0, scanned: 0, errors: [error instanceof Error ? error.message : '邮件同步失败'],
          })),
          refreshCalendar(active), todaySources(true),
        ]);
        if (version !== generation) throw new Error('钉钉账号已切换，请刷新');
        if (expiredProfile) return {
          ...mail, calendar, flows: { pending: [], followUp: [], warning: connectionMessage },
          native: { items: [], warning: connectionMessage },
        };
        return { ...mail, calendar, ...sources };
      },
    },
    'ledger.status': {
      summary: '查看日清工作台运行状态',
      args: {},
      expose: { agent: true },
      run: async (_input, ctx) => {
        access = ctx.access;
        await checkConnection();
        const version = generation;
        const email = await emailProbe();
        if (version !== generation) throw new Error('钉钉账号已切换，请刷新');
        const ledger = requireStore();
        await refreshNote();
        const config = configOf(ctx);
        const active = scope;
        const robot = active ? await readWorkNotify(active, config.attendeeNotifyProfile).catch(() => null) : null;
        if (version !== generation) throw new Error('钉钉账号已切换，请刷新');
        const dingtalk = active ? dingtalkStatus() : null;
        return {
          activated: true,
          running,
          lastSyncAt: ledger.meta('lastSyncAt'),
          lastSyncResult: ledger.meta('lastSyncResult'),
          counts: ledger.counts(),
          email,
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
          config: {
            ...config,
            workNotifyEnabled: !!robot?.enabled,
            workNotifyHasSecret: !!robot?.appSecret,
            workNotifyAppKey: robot?.appKey ?? '',
            workNotifyAgentId: robot?.agentId ?? '',
            dingRobotCode: robot?.dingRobotCode ?? '',
            workNotifyLink: robot?.link ?? '',
          },
        };
      },
    },
    'ledger.notify.configure': {
      summary: '保存当前组织账号的工作通知配置',
      args: {
        profile: { type: 'string', required: true }, enabled: { type: 'boolean', required: true },
        appKey: { type: 'string' }, appSecret: { type: 'string' },
        agentId: { type: 'string' }, link: { type: 'string' }, dingRobotCode: { type: 'string' },
      },
      expose: { agent: false },
      run: async (input) => {
        await checkConnection();
        if (!scope || !dws || input.profile !== dws.account.profile) throw new Error('请刷新并确认当前钉钉账号');
        await saveWorkNotify(scope, dws.account.profile, {
          enabled: input.enabled === true, appKey: asString(input.appKey), appSecret: asString(input.appSecret),
          agentId: asString(input.agentId), link: asString(input.link),
          dingRobotCode: input.dingRobotCode === undefined ? undefined : asString(input.dingRobotCode),
        });
        return { ok: true };
      },
    },
    'ledger.notify.test': {
      summary: '给当前账号发送测试工作通知或创建测试待办',
      args: {},
      expose: { agent: true },
      run: async (_input, ctx) => {
        access = ctx.access;
        const active = scope;
        if (!active) throw new Error('插件尚未激活');
        await checkConnection();
        const client = dws;
        const link = client
          ? (await readWorkNotify(active, client.account.profile).catch(() => null))?.link.trim()
          : '';
        const result = await notify(active, {
          title: '【测试】WorkStudio 日清工作台',
          text: '### 工作通知测试\n\nWorkStudio 日清工作台已接通。',
          button:
            link && /^https:\/\/[^/]*dingtalk(apps)?\.com(\/|$)/i.test(link)
              ? { title: '查看今日日程', url: link }
              : undefined,
        }, 'test');
        if (!result.ok) throw new Error(result.error ?? '发送失败');
        return result;
      },
    },
    'ledger.notify.preview': {
      summary: '发送示例卡片（email-invite / meeting-reminder / mention）',
      args: { scenario: { type: 'string', required: true } },
      expose: { agent: true },
      run: async (input) => {
        const active = scope;
        if (!active) throw new Error('插件尚未激活');
        const scenario = String(input.scenario ?? '');
        const now = Date.now();
        const leadMinutes = 10;
        const dueAt = new Date(now + 2 * 60 * 60 * 1000).toISOString();
        const t = { id: `preview-${scenario}`, dueAt } as unknown as TaskRow;
        if (scenario === 'email-invite') {
          const card = meetingDetectedCard({
            ...t,
            title: '飞书项目同步会（邮件邀请）',
            fromName: 'meeting-demo@outlook.com',
            summary: '来自邮件：For Monday 11:00-12:00 KSA，线上会议链接。',
          } as unknown as TaskRow);
          const result = await notify(active, card, 'test');
          if (!result.ok) throw new Error(result.error ?? '发送失败');
          return result;
        }
        if (scenario === 'meeting-reminder') {
          const reminder = {
            ...t,
            title: '飞书项目同步会（会前提醒）',
            channel: '邮件邀请',
          } as unknown as TaskRow;
          const result = await notify(
            active,
            { title: meetingReminderTitle(reminder), text: meetingReminderMarkdown(reminder, { leadMinutes }) },
            'test',
          );
          if (!result.ok) throw new Error(result.error ?? '发送失败');
          return result;
        }
        if (scenario === 'mention') {
          const card = mentionCard({
            id: 'preview-mention',
            title: '把方案文档发我一下',
            channel: '产品讨论群',
            summary: '@你：方案文档发我一下，我下午同步一下进度。',
          });
          const result = await notify(active, card, 'test');
          if (!result.ok) throw new Error(result.error ?? '发送失败');
          return result;
        }
        throw new Error('未知场景，可用：email-invite / meeting-reminder / mention');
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
      schedule(next);
      onAccountTransition(accountTransition);
      accountTransition(false);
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
        'attendeeNotifyProfile',
      ] as const) {
        next.settings.watch(key, () => {
          if (scope !== next) return;
          if (key === 'syncMinutes') {
            schedule(next);
            return;
          }
          if (
            key === 'reminderMinutes' ||
            key === 'attendeeNotifyProfile' ||
            key === 'attendeeNotifyEnabled' ||
            key === 'attendeeNotifyMinutes'
          ) {
            scheduleReminders();
            return;
          }
          if (!dws) return;
          if (key === 'dingtalkListen') startListener(next);
          if (key === 'dingtalkCalendar' || key === 'calendarMinutes') {
            scheduleCalendar(next);
            if (key === 'dingtalkCalendar' && next.settings.get(key, true)) void refreshCalendar(next);
          }
        });
      }
      next.log.info(`日清工作台已激活，数据目录：${dir}`);
    },
    deactivate: () => {
      stopping = true;
      stopTimer();
      onAccountTransition(undefined);
      disconnect();
      try {
        store?.close();
      } catch {
        /* 关闭失败不影响停用 */
      }
      store = null;
      scope = null;
      access = null;
      running = false;
    },
  },
});

/** 仅供测试/调试：把 dws 的纯函数解析暴露出来。 */
export { parseJsonOutput };

export const workstudio = plugin;
