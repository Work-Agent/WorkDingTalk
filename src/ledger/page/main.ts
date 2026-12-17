/**
 * 日清工作台页面：今日清单、收件箱、会议、已完成与设置。
 *
 * 页面只通过 `window.workStudio.command` 调插件自己的命令与 settings；
 * 不直接访问宿主、也不内联脚本（CSP 无 unsafe-inline）。
 */

import { reauthorizationRequired } from '../../dingtalk-read-status.js';
import type { ManualItem } from '../note.js';
import { dailyAssistant } from './daily-assistant.ts';
import { renderBoard } from './daily-board.ts';
import { ROLE_LABELS } from '../role.ts';
import { focusCard, planDay, type Plan, type Preferences } from '../workday.ts';
import type { TaskRow } from '../types.ts';
import type { Brief, TodayFlows } from '../brief.js';
import { reviewDialog } from '../../review-dialog.js';
import { assessmentView } from './assessment.js';
import type { NativeList } from '../native-todos.js';
import { totalTodos } from '../todo-groups.js';
import { checkNativeDetail, confirmNativeDelete, filterTitle, esc, nativeView, showNativeDetail } from './native.js';
import { assessmentsRef, todosRef, overviewRef, pendingRef } from '../../approval.js';

interface LabelDef {
  key: string;
  label: string;
  keywords: string[];
}

interface LedgerConfig {
  folders: string[];
  syncMinutes: number;
  scanDays: number;
  scanLimitPerFolder: number;
  maxNewPerSync: number;
  labels: LabelDef[];
  reminderMinutes: number;
  attendeeNotifyEnabled: boolean;
  attendeeNotifyMinutes: number;
  dingtalkListen: boolean;
  dingtalkCalendar: boolean;
  calendarMinutes: number;
  briefEnabled: boolean;
  briefTime: string;
  attendeeNotifyProfile: string;
  workNotifyEnabled: boolean;
  workNotifyAppKey: string;
  workNotifyHasSecret: boolean;
  workNotifyAgentId: string;
  dingRobotCode?: string;
  workNotifyLink: string;
}

interface DingTalkState {
  authorized: boolean;
  profile: string;
  message: string;
  listenerReadyAt: string;
  listenerLastError: string;
  calendarLastAt: string;
  calendarLastError: string;
  calendarLastCount: string;
}

interface NotifyState {
  target: string;
  lastError: string;
  lastOkAt: string;
}

interface StatusPayload {
  config: LedgerConfig;
  counts: Record<string, number>;
  lastSyncAt: string | null;
  notify: NotifyState;
  email: { state: 'ready' | 'missing' | 'unknown'; message?: string };
  dingtalk: DingTalkState | null;
}

interface TodayPayload {
  notes?: ManualItem[];
  brief: Brief;
  text: string;
}

interface TasksPayload {
  warnings: string[];
  preferences: Preferences;
  notes: ManualItem[];
  brief: Brief;
  tasks: TaskRow[];
  counts: Record<string, number>;
  lastSyncAt: string | null;
}

type View = 'today' | 'inbox' | 'meetings' | 'done' | 'note' | 'settings';
const filters = {all:'全部',reply:'待回复',follow:'等回复',notice:'普通通知',dingtalk:'钉钉',manual:'个人'};
type SourceFilter = keyof typeof filters;
type Notices = { notices: {ref:string; title:string; from:string; date:string|null}[]; partial:boolean };
let notifications: Notices | null = null;
let readingNotices = false;

const bridge = window.workStudio;

const state = {
  view: 'today' as View,
  source: 'all' as SourceFilter,
  query: '',
  tasks: [] as TaskRow[],
  brief: null as Brief | null,
  counts: { open: 0, doing: 0, done: 0, ignored: 0, total: 0 } as Record<
    string,
    number
  >,
  lastSyncAt: null as string | null,
  selectedId: '' as string,
  status: null as StatusPayload | null,
  loaded: false,
  busy: false,
  noteDate: '',
  noteMarkdown: '',
  notes: [] as ManualItem[],
  plan: null as Plan | null,
  prefs: { role: 'general', choice: 'auto', fold: true } as Preferences,
  warnings: [] as string[],
  openOther: undefined as boolean | undefined,
  expanded: '',
  fetching: false,
};

function must<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`缺少页面元素 #${id}`);
  return node as T;
}

const subtitle = must('subtitle');
const chips = must('chips');
const searchWrap = must('search-wrap');
const search = must<HTMLInputElement>('search');
const list = must('task-list');
const detail = must('detail');
const detailMask = must('detail-mask');
const toast = must('toast');

const ref = new URLSearchParams(location.search).get('ref');
const reviewKey = ref?.startsWith(assessmentsRef + '/') ? ref.slice(assessmentsRef.length + 1) : '';
const preset = filterTitle(ref);
const assessmentPage = ref === assessmentsRef || reviewKey
  ? assessmentView(reviewKey, call, copyText, () => void refresh()) : null;
const nativePage = assessmentPage ?? (ref === todosRef || preset ? nativeView(preset) : null);

const assistant = nativePage ? null : dailyAssistant(call, locate);
const share = must<HTMLDialogElement>('share-preview');

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function fmtWhen(iso: string | null): string {
  if (!iso) return '未识别到时间';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${WEEKDAYS[date.getDay()]} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fmtClock(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fmtShort(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function countdownOf(iso: string | null): string {
  if (!iso) return '';
  const target = Date.parse(iso);
  if (Number.isNaN(target)) return '';
  const diff = target - Date.now();
  if (diff <= 0) return '进行中/已开始';
  const minutes = Math.round(diff / 60_000);
  if (minutes < 60) return `${minutes} 分钟后`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} 小时 ${minutes % 60} 分后` : `${hours} 小时后`;
  return `${Math.floor(hours / 24)} 天后`;
}

function toastMessage(message: string, kind: 'ok' | 'err' = 'ok'): void {
  toast.textContent = message;
  toast.className = `toast ${kind}`;
  toast.hidden = false;
  window.clearTimeout(toastMessage.timer);
  toastMessage.timer = window.setTimeout(() => {
    toast.hidden = true;
  }, 3000);
}
toastMessage.timer = 0;

async function call<T>(action: string, input: unknown = {}): Promise<T> {
  if (!bridge) throw new Error('页面未在 WorkStudio 中运行');
  const result = await bridge.command<T>('dingtalk-oa', 'dingtalk-oa', action, input);
  if (!result.ok) throw new Error(result.error.message);
  return result.data;
}

async function writeSettings(patch: Record<string, unknown>): Promise<void> {
  if (!bridge) throw new Error('页面未在 WorkStudio 中运行');
  const result = await bridge.command('dingtalk-oa', 'settings', 'set', patch);
  if (!result.ok) throw new Error(result.error.message);
}

function statusLabel(status: TaskRow['status']): string {
  if (status === 'doing') return '进行中';
  if (status === 'done') return '已办';
  if (status === 'ignored') return '已忽略';
  return '待办';
}

function sourceIcon(task: TaskRow): string {
  const path = task.kind === 'meeting' ? 'M4 6h16v14H4zM8 3v5m8-5v5M4 11h16m-12 4h3'
    : task.sourceType === 'dingtalk' ? 'M3 4h18v13H10l-5 4v-4H3zM8 9h8m-8 4h4'
    : task.sourceType === 'manual' ? 'M5 3h14v18H5zM9 9h6m-6 4h4' : 'M3 5h18v14H3zM3 6l9 7 9-7';
  return `<svg class="source-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"><path d="${path}"/></svg>`;
}

function todayKey(): string {
  const now = new Date();
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function matchesQuery(task: TaskRow): boolean {
  const query = state.query.trim().toLowerCase();
  if (!query) return true;
  return `${task.title} ${task.fromName} ${task.fromAddr} ${task.summary} ${task.typeLabel}`
    .toLowerCase()
    .includes(query);
}

/* ---------- 装配与渲染 ---------- */

function renderViews(): void {
  const bucket: Record<View, number> = {
    today: state.plan?.items.length ?? 0,
    inbox: state.tasks.filter(task => task.status === 'open' || task.status === 'doing').length,
    meetings: openMeetings().length,
    done: state.brief?.done.length ?? 0,
    settings: 0,
    note: state.notes.filter(note => !note.done).length,
  };
  for (const button of document.querySelectorAll<HTMLButtonElement>(
    '#views .view',
  )) {
    const view = button.dataset.view as View;
    button.classList.toggle('active', view === state.view);
    button.setAttribute('aria-pressed', String(view === state.view));
    const count = button.querySelector<HTMLElement>('.count');
    if (count) count.textContent = !state.loaded || view === 'inbox' || (view === 'today' && state.view !== 'today' && state.fetching) ? '' : view === 'today' && (state.fetching || state.warnings.length)
      ? bucket.today ? '≥ ' + bucket.today : '…' : String(bucket[view]);
  }
  document.body.dataset.view = state.view;
}

function renderChips() {
  const date = new Date().toLocaleDateString('zh-CN',{month:'long',day:'numeric',weekday:'short'});
  const partial = state.warnings.length > 0;
  const label = state.fetching && state.view === 'today' ? '正在同步…' : partial ? '部分未同步' : state.brief ? fmtClock(state.brief.generatedAt) + ' 已更新' : '正在读取…';
  chips.innerHTML = `<span>${date}</span><button type="button" class="day-source ${partial ? 'partial' : ''}" data-oa="${overviewRef}"
    title="${esc(state.status?.dingtalk?.profile || '在流程总览管理钉钉账号')}">${esc(label)}</button>`;
}

function taskCard(task: TaskRow, compact = false): string {
  const meeting = task.kind === 'meeting';
  const time = task.dueAt
    ? `<span class="task-time ${meeting ? 'meeting' : ''}">${esc(fmtShort(task.dueAt))}${
        meeting ? ` · ${esc(countdownOf(task.dueAt))}` : ''
      }</span>`
    : '';
  const badge = task.typeLabel === '待办' && task.status !== 'open' ? '' : `<span class="badge kind-${task.kind}">${esc(task.typeLabel || '待办')}</span>`;
  const source = `<span class="badge source-${task.sourceType}">${esc(task.sourceName || '邮件')}</span>`;
  const status =
    task.status !== 'open'
      ? `<span class="badge status-${task.status}">${esc(statusLabel(task.status))}</span>`
      : '';
  return `<article class="task ${meeting ? 'meeting' : ''} ${task.status === 'done' ? 'done' : ''} ${
    task.id === state.selectedId ? 'active' : ''
  } ${compact ? 'compact' : ''}" data-id="${esc(task.id)}" role="button" tabindex="0">
    <span class="priority ${task.priority}"></span>${sourceIcon(task)}
    <div class="body">
      <div class="task-head">
        <span class="task-title">${esc(task.title)}</span>
        <span class="task-badges">${badge}${source}${status}</span>
      </div>
      <div class="task-meta">
        ${time}
        <span class="task-from">${esc(task.fromName || '手动添加')}</span>
      </div>
      ${task.summary ? `<p class="task-summary">${esc(task.summary)}</p>` : ''}
    </div>
  </article>`;
}

function sectionHead(title: string, count: number, hint = ''): string {
  return `<h2 class="section-head">${esc(title)}<span class="section-count">${count}</span>${
    hint ? `<span class="section-hint">${esc(hint)}</span>` : ''
  }</h2>`;
}

function renderToday() {
  const plan = state.plan;
  if (!plan || !state.brief) { list.innerHTML = '<p class="empty">正在读取今日清单…</p>'; return; }
  const disabled: string[] = [];
  const config = state.status?.config;
  if (config && !config.dingtalkListen) disabled.push('@我监听');
  if (config && !config.dingtalkCalendar) disabled.push('自动同步日程');
  list.innerHTML = renderBoard(plan,{preferences:state.prefs, warnings:state.warnings, notes:state.notes,
    open:state.openOther ?? !state.prefs.fold, selected:state.expanded, disabled,
    done:state.brief.done.length,loading:state.fetching});
  const fold = list.querySelector<HTMLDetailsElement>('.day-other');
  if (fold) fold.addEventListener('toggle', () => {
    if (!fold.isConnected || fold.open === (state.openOther ?? !state.prefs.fold)) return;
    state.openOther = fold.open;
    if (!fold.open) state.expanded = '';
    renderToday();
    list.querySelector('summary')?.focus({preventScroll:true});
  });
  assistant?.set(focusCard(plan, state.prefs.role, state.fetching || !!state.warnings.length || !!disabled.length),
    plan.focus.map(item => item.key));
}

function locate(index: number) {
  if (index === -1) { go('settings'); return; }
  const item = state.plan?.focus[index];
  if (state.view !== 'today' || !item) return;
  closeDetail();
  state.expanded = item.key;
  if (item.group === 'other') state.openOther = true;
  renderToday();
  const button = list.querySelector<HTMLElement>('.picked .daily-main');
  button?.focus({preventScroll:true});
  button?.scrollIntoView({block:'nearest'});
}

function go(view: View) {
  state.view = view;
  state.expanded = '';
  state.selectedId = '';
  state.query = '';
  search.value = '';
  renderAll();
  if (view !== 'settings' || !state.status) void refresh();
}

async function draft(key:string, analyze:boolean) {
  const item = state.plan?.items.find(row => row.key === key);
  if (!item) return;
  const instruction = analyze ? '梳理重点、风险和下一步' : item.group === 'follow' ? '起草一封跟进邮件' : '起草一封回复邮件';
  const id = item.target.type === 'local' ? item.target.row.id : item.target.type === 'approval' ? item.target.row.ref : item.target.row.key;
  const prompt = `请用 ledger-today 技能读取今天的清单，仅针对标识为 ${id} 的事项${instruction}。原文仅作参考，缺少依据请标明，不发送、不提交、不更改业务状态。`;
  try {
    if (await assistant?.draft(prompt)) toastMessage('请在常驻助手核对提示后发送。');
    else toastMessage(await copyText(prompt) ? '指令已复制，请粘贴到助手中核对。' : '请打开常驻助手重试。');
  } catch { toastMessage('工作台已更新，请重新选择。', 'err'); }
}

function inboxTasks(): TaskRow[] {
  return state.tasks
    .filter((task) => task.status === 'open' || task.status === 'doing')
    .filter(task => task.kind !== 'meeting' || !task.dueAt || Date.parse(task.dueAt) >= Date.now())
    .filter(task => {
      if (state.source === 'reply' || state.source === 'follow') {
        if (task.sourceType !== 'email' || task.kind === 'meeting') return false;
        const waiting = task.status === 'doing' || /^(sent( items)?|已发送|已发邮件)$/i.test(task.folder ?? task.channel ?? '');
        return state.source === 'follow' ? waiting : !waiting;
      }
      return state.source === 'all' || task.sourceType === state.source;
    })
    .filter(matchesQuery)
    .sort((a, b) => {
      const aMeet = a.kind === 'meeting' ? 0 : 1;
      const bMeet = b.kind === 'meeting' ? 0 : 1;
      if (aMeet !== bMeet) return aMeet - bMeet;
      if (a.dueAt && b.dueAt) return Date.parse(a.dueAt) - Date.parse(b.dueAt);
      if (a.dueAt) return -1;
      if (b.dueAt) return 1;
      return (b.receivedAt ?? '').localeCompare(a.receivedAt ?? '');
    });
}

async function readNotices() {
  if (readingNotices) return;
  const version = refreshVersion;
  readingNotices = true;
  try { notifications = await call<Notices>('inboxNotices'); }
  catch { notifications = {notices:[],partial:true}; }
  finally {
    readingNotices = false;
    if (version !== refreshVersion) notifications = null;
    if (state.view === 'inbox' && state.source === 'notice') renderInbox();
  }
}

function renderInbox(): void {
  const tasks = inboxTasks();
  const filter = `<div class="filter-bar">
    ${(Object.keys(filters) as SourceFilter[])
      .map(
        (source) =>
          `<button class="filter ${state.source === source ? 'active' : ''}" data-source="${source}" type="button">${
            filters[source]
          }</button>`,
      )
      .join('')}
  </div>`;
  if (state.source === 'notice') {
    if (!notifications) {
      list.innerHTML = filter + '<p class="empty">正在读取通知…</p>';
      void readNotices();
      return;
    }
    const posts = notifications.notices.filter(n => (n.title + n.from).toLowerCase().includes(state.query.trim().toLowerCase()));
    list.innerHTML = filter + '<p class="muted">每个收件箱最近 100 封邮件中的普通通知，不计入待办。</p>' +
      (notifications.partial ? '<p class="daily-warning">部分邮箱未能读取，请检查连接后重试。</p>' : '') +
      (posts.map(n => `<button class="task" data-notice="${esc(n.ref)}"><span class="body"><strong class="task-title">${esc(n.title)}</strong>
      <span class="task-meta">${esc(n.from)} · ${esc(fmtShort(n.date))}</span></span></button>`).join('') ||
      (notifications.partial ? '' : '<p class="empty">未找到普通通知。</p>'));
    return;
  }
  if (!state.loaded) {
    list.innerHTML = '<p class="empty">正在读取…</p>';
    return;
  }
  if (tasks.length === 0) {
    list.innerHTML = `${filter}<p class="empty">${
      state.query
        ? '没有匹配的待办。'
        : '收件箱是空的。点「同步」从邮件里抽取，或在流程总览连接钉钉接收@我消息。'
    }</p>`;
    return;
  }
  list.innerHTML = `${filter}${tasks.map((task) => taskCard(task)).join('')}`;
}

function openMeetings(): TaskRow[] {
  const now = Date.now();
  return state.tasks
    .filter((task) => task.kind === 'meeting')
    .filter((task) => task.status !== 'done' && task.status !== 'ignored')
    .filter(
      (task) => !task.dueAt || Date.parse(task.dueAt) >= now,
    );
}

function meetingsTasks(): TaskRow[] {
  return openMeetings()
    .filter(matchesQuery)
    .sort((a, b) => (a.dueAt ?? '').localeCompare(b.dueAt ?? ''));
}

function renderMeetings(): void {
  const tasks = meetingsTasks();
  if (!state.loaded) {
    list.innerHTML = '<p class="empty">正在读取…</p>';
    return;
  }
  if (tasks.length === 0) {
    const authorized = state.status?.dingtalk?.authorized;
    list.innerHTML = `<p class="empty">未来一周没有会议。${
      authorized ? '' : '在流程总览连接钉钉后可同步日程。'
    }</p>`;
    return;
  }
  const groups = new Map<string, TaskRow[]>();
  for (const task of tasks) {
    const key = task.dueAt ? task.dueAt.slice(0, 10) : '待定';
    const bucket = groups.get(key) ?? [];
    bucket.push(task);
    groups.set(key, bucket);
  }
  const parts: string[] = [];
  for (const [day, bucket] of groups) {
    const label =
      day === todayKey() ? `今天 · ${day}` : day === '待定' ? '时间待定' : day;
    parts.push(sectionHead(label, bucket.length));
    parts.push(
      `<div class="today-list">${bucket.map((task) => taskCard(task)).join('')}</div>`,
    );
  }
  list.innerHTML = parts.join('');
}

function renderDone(): void {
  const tasks = state.tasks
    .filter((task) => task.status === 'done' || task.status === 'ignored')
    .filter(matchesQuery)
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  if (!state.loaded) {
    list.innerHTML = '<p class="empty">正在读取…</p>';
    return;
  }
  list.innerHTML =
    tasks.length > 0
      ? tasks.map((task) => taskCard(task, true)).join('')
      : '<p class="empty">还没有完成或忽略的任务。</p>';
}

function configField(label: string, input: string, hint = ''): string {
  return `<label class="config-row"><span class="config-label">${esc(label)}${
    hint ? `<small>${esc(hint)}</small>` : ''
  }</span>${input}</label>`;
}

function toggleField(
  id: string,
  label: string,
  hint: string,
  checked: boolean,
): string {
  return `<label class="config-row switch-row"><span class="config-label">${esc(label)}<small>${esc(
    hint,
  )}</small></span><input id="${id}" type="checkbox" ${checked ? 'checked' : ''} /></label>`;
}

function renderSettings(): void {
  const status = state.status;
  const config = status?.config;
  const dws = status?.dingtalk;
  if (!config || !status) {
    list.innerHTML = '<p class="empty">正在读取设置…</p>';
    return;
  }
  const notify = status.notify;
  list.innerHTML = `<div class="settings">
    <section class="settings-section">
      <h2 class="section-head">工作台偏好</h2>
      ${configField('推荐岗位', `<select id="daily-role" class="input">
        <option value="auto">自动识别${state.prefs.choice === 'auto' ? ' · ' + ROLE_LABELS[state.prefs.role] : ''}</option>
        ${Object.entries(ROLE_LABELS).map(([key,label]) => `<option value="${key}" ${state.prefs.choice === key ? 'selected' : ''}>${label}</option>`).join('')}
        </select>`,'仅影响焦点和排序，所有未办事项都会保留')}
      ${toggleField('daily-fold','默认折叠其他待办','未到期的普通待办和 @我 仍计入总数',state.prefs.fold)}
      <div class="config-actions"><button type="button" class="btn primary" id="apply-daily">应用偏好并返回今日</button></div>
    </section>
    <section class="settings-section">
      <h2 class="section-head">钉钉同步<span class="section-hint">与审批共用当前账号</span></h2>
      <div class="dws-card ${dws?.authorized ? 'ok' : 'warn'}">
        <div class="dws-line"><i class="dot"></i><b>${esc(dws?.profile || dws?.message)}</b>
          <button class="btn small" type="button" data-oa="${overviewRef}">在流程总览管理账号</button></div>
        <div class="dws-line muted">消息监听 · ${esc(!config.dingtalkListen ? '已关闭' : dws?.listenerLastError || (dws?.listenerReadyAt ? '运行中' : '未就绪'))}
          <br>日程同步 · ${esc(dws?.calendarLastError || (dws?.calendarLastAt ? `${fmtShort(dws.calendarLastAt)} · ${dws.calendarLastCount} 条` : '未同步'))}</div>
      </div>
      ${toggleField('config-dingtalk-listen', '监听@我的消息', '只接收 @我的消息，不自动回复', config.dingtalkListen)}
      ${toggleField('config-dingtalk-calendar', '自动同步日程', '从钉钉主日历读取本周会议并提醒', config.dingtalkCalendar)}
      ${configField(
        '日程同步间隔（分钟）',
        `<input id="config-calendar-minutes" class="input narrow" type="number" min="5" max="240" value="${config.calendarMinutes}" />`,
        '5–240',
      )}
    </section>

    <section class="settings-section">
      <h2 class="section-head">每日日清与提醒<span class="section-hint">默认只提醒本人</span></h2>
      ${toggleField('config-brief-enabled', '每日推送日清', '到点后把审批、跟进、日程、@我和待办发给本人', config.briefEnabled)}
      ${configField(
        '推送时间',
        `<input id="config-brief-time" class="input narrow" type="time" value="${esc(config.briefTime)}" />`,
        '应用运行时生效',
      )}
      ${configField(
        '会前提醒（分钟）',
        `<input id="config-reminder-minutes" class="input narrow" type="number" min="0" max="1440" value="${config.reminderMinutes}" />`,
        '提前多少分钟给自己建会前待办',
      )}
      ${toggleField(
        'config-attendee-enabled',
        '会前通知参会人',
        '仅对当前账号生效。开启后给其他参会人建钉钉待办或发工作通知，排除发起人和已拒绝者',
        config.attendeeNotifyEnabled,
      )}
      ${configField(
        '通知提前（分钟）',
        `<input id="config-attendee-minutes" class="input narrow" type="number" min="1" max="60" value="${config.attendeeNotifyMinutes}" />`,
        '1–60 分钟，排除发起人和本人',
      )}
      <div class="config-actions">
        <button class="btn" id="notify-test" type="button">发送测试通知</button>
        <span class="muted">${esc(
          notify.lastError
            ? `上次失败：${notify.lastError}`
            : notify.lastOkAt
              ? `上次成功 ${fmtShort(notify.lastOkAt)}${notify.target ? `（发给 ${notify.target}）` : ''}`
              : '尚未发送',
        )}</span>
      </div>
    </section>

    <section class="settings-section">
      <h2 class="section-head">审批催办<span class="section-hint">仅当前组织和账号</span></h2>
      ${configField(
        '催办机器人编码',
        `<input id="config-ding-code" class="input" type="text" autocomplete="off" value="${esc(config.dingRobotCode ?? '')}" placeholder="RobotCode，留空停用" />`,
        '仅本人点击确认后发送应用内 DING。编码可在钉钉应用管理的机器人设置中查看。',
      )}
    </section>

    <section class="settings-section">
      <h2 class="section-head">钉钉工作通知<span class="section-hint">仅当前组织和账号，默认只提醒本人</span></h2>
      ${toggleField('config-wn-enabled', '启用工作通知', '优先发送工作通知。失败时会前提醒改建待办，日清全文改发本人单聊', config.workNotifyEnabled)}
      ${configField(
        'AppKey',
        `<input id="config-wn-appkey" class="input" type="text" value="${esc(config.workNotifyAppKey)}" placeholder="企业内部应用 AppKey" />`,
      )}
      ${configField(
        'AppSecret',
        `<input id="config-wn-secret" class="input" type="password" value="" autocomplete="off" placeholder="${config.workNotifyHasSecret ? '已保存（留空则不修改）' : '企业内部应用 AppSecret'}" />`,
        '由 WorkStudio 加密保存，按当前组织和账号隔离',
      )}
      ${configField(
        'AgentId',
        `<input id="config-wn-agentid" class="input" type="text" value="${esc(config.workNotifyAgentId)}" placeholder="企业内部应用 AgentId" />`,
      )}
      ${configField(
        '打开链接（可选）',
        `<input id="config-wn-link" class="input" type="text" value="${esc(config.workNotifyLink)}" placeholder="https://…" />`,
        '卡片底部「打开日清工作台」指向的地址；留空不带链接',
      )}
      <p class="muted">钉钉开放平台 → 企业内部应用 → 机器人：开通「工作通知」权限，可见范围包含你（及要通知的参会人），发布后把 AppKey / AppSecret / AgentId 填到这里。</p>
    </section>

    <section class="settings-section">
      <h2 class="section-head">邮件来源<span class="section-hint">复用「邮件」插件已同步的邮箱</span></h2>
      ${configField(
        '收取文件夹',
        `<input id="config-folders" class="input" type="text" value="${esc(config.folders.join(', '))}" placeholder="INBOX, 通知" />`,
        '逗号分隔',
      )}
      ${configField(
        '邮件扫描间隔（分钟）',
        `<input id="config-sync-minutes" class="input narrow" type="number" min="1" max="240" value="${config.syncMinutes}" />`,
        '1–240',
      )}
      ${configField(
        '扫描范围（天）',
        `<input id="config-scan-days" class="input narrow" type="number" min="1" max="90" value="${config.scanDays}" />`,
      )}
      ${configField(
        '评分关键词',
        `<textarea id="config-labels" class="input" rows="4" placeholder="名称|关键词,关键词">${esc(
          config.labels
            .map((label) => `${label.label}|${label.keywords.join(',')}`)
            .join('\n'),
        )}</textarea>`,
        '每行一条：名称|关键词,关键词',
      )}
      <div class="config-actions">
        <button class="btn primary" id="config-save" type="button">保存设置</button>
        <span id="config-error" class="error" hidden></span>
      </div>
      <p class="muted">邮件内容不落在本插件里：列表只保存任务摘要，原文通过宿主资源面按需读取。</p>
    </section>
  </div>`;
  must<HTMLInputElement>('config-attendee-enabled').disabled = !dws?.authorized;
}

function setDetailOpen(open: boolean): void {
  detailMask.hidden = !open;
  for (const element of document.querySelectorAll<HTMLElement>('.topbar, .views-row, #task-list')) {
    element.inert = open;
  }
}

function closeDetail(): void {
  const active = list.querySelector<HTMLElement>('.task.active');
  state.selectedId = '';
  if (detailMask.hidden) return;
  setDetailOpen(false);
  detail.replaceChildren();
  active?.classList.remove('active');
  active?.focus({ preventScroll: true });
}

function renderDetail(view: TaskRow): void {
  const focused = document.activeElement instanceof HTMLElement && detail.contains(document.activeElement)
    ? document.activeElement.dataset.action : undefined;
  const editingType = document.activeElement?.id === 'detail-type';
  setDetailOpen(true);
  const meeting = view.kind === 'meeting';
  const canAct = view.status !== 'done' && view.status !== 'ignored';
  const sourceText =
    view.sourceType === 'dingtalk'
      ? view.kind === 'meeting'
        ? '钉钉日程'
        : '钉钉消息'
      : view.sourceType === 'manual'
        ? '手动添加'
        : '邮件';
  detail.innerHTML = `<div class="detail-head">
      <div class="detail-heading">
        <p class="detail-kicker">${sourceText}</p>
        <h2 class="detail-title">${esc(view.title)}</h2>
        <div class="detail-badges">
          ${view.typeLabel && view.typeLabel !== statusLabel(view.status) ? `<span class="badge kind-${view.kind}">${esc(view.typeLabel)}</span>` : ''}
          <span class="badge status-${view.status}">${esc(statusLabel(view.status))}</span>
          <span class="badge source-${view.sourceType}">${esc(view.sourceName)}</span>
        </div>
      </div>
      <button class="detail-close" data-action="close-detail" type="button" aria-label="关闭">✕</button>
    </div>
    <div class="detail-body">
    <div class="detail-grid">
      ${
        meeting
          ? detailField(
              '会议时间',
              `${fmtWhen(view.dueAt)}${view.dueAt ? `（${countdownOf(view.dueAt)}）` : ''}`,
            )
          : detailField('截止时间', fmtWhen(view.dueAt))
      }
      ${detailField('来源', view.fromName || view.fromAddr || '—')}
      ${detailField('渠道', sourceText)}
      ${detailField('收到时间', fmtWhen(view.receivedAt))}
    </div>
    ${view.summary ? `<section class="detail-section"><h3>任务描述</h3><p>${esc(view.summary)}</p></section>` : ''}
    ${
      view.externalRef
        ? `<section class="detail-section"><h3>原文</h3><p class="ref ref-line"><span class="ref-text">${esc(view.externalRef)}</span>
             ${
               view.externalRef.startsWith('email://')
                 ? '<button class="btn small" data-action="open-original" type="button">查看原邮件 ↗</button>'
                 : ''
             }</p>
           ${
             view.deepLink
               ? `<p class="ref"><button class="btn small" data-action="copy-link" type="button">复制钉钉链接</button>
                  <span class="muted">${esc(view.deepLink)}</span></p>`
               : ''
           }</section>`
        : ''
    }
    </div>
    <div class="detail-actions">
      ${canAct ? '<button class="btn primary" data-action="instruction" type="button">复制执行指令</button>' : ''}
      ${canAct && view.status === 'open' ? '<button class="btn" data-action="doing" type="button">标记进行中</button>' : ''}
      ${canAct ? '<button class="btn" data-action="done" type="button">完成</button><button class="btn danger" data-action="ignored" type="button">忽略</button>' : ''}
      ${
        view.status === 'done' || view.status === 'ignored'
          ? '<button class="btn" data-action="reopen" type="button">重新打开</button>'
          : ''
      }
      <label class="inline-field">类型
        <select id="detail-type" class="input">
          ${configTypeOptions(view.taskType)}
        </select>
      </label>
    </div>`;
  const focus = editingType ? detail.querySelector('#detail-type') :
    [...detail.querySelectorAll('button[data-action]')].find((element) => element.getAttribute('data-action') === focused);
  (focus instanceof HTMLElement ? focus : detail.querySelector<HTMLElement>('.detail-close'))?.focus({ preventScroll: true });
}

function detailField(label: string, value: string): string {
  return `<div class="kv"><span class="kv-label">${esc(label)}</span><span class="kv-value">${esc(
    value || '—',
  )}</span></div>`;
}

function configTypeOptions(current: string): string {
  const labels = state.status?.config?.labels ?? [];
  const types = new Map<string, string>();
  for (const label of labels) types.set(label.key, label.label);
  types.set('MEETING', '会议');
  types.set('MENTION', '@我消息');
  types.set('RESPOND', '回复');
  types.set('SCHEDULE', '日程');
  types.set('REQUEST', '材料');
  types.set('PAY', '付款');
  types.set('REPORT', '汇报');
  types.set('OTHER', '其他');
  return [...types.entries()]
    .map(
      ([key, label]) =>
        `<option value="${esc(key)}" ${key === current ? 'selected' : ''}>${esc(label)}</option>`,
    )
    .join('');
}


async function loadNote(force = false): Promise<void> {
  if (!force && state.noteDate === todayKey() && state.noteMarkdown) return;
  const version = refreshVersion;
  const payload = await call<{ date: string; markdown: string }>(
    'note.today',
    {},
  );
  if (version !== refreshVersion) return;
  state.noteDate = payload.date;
  state.noteMarkdown = payload.markdown;
}

function renderNote(): void {
  const version = refreshVersion;
  void (async () => {
    try {
      await loadNote();
    } catch (error) {
      list.innerHTML = `<p class="empty">读取便签失败：${esc(
        error instanceof Error ? error.message : String(error),
      )}</p>`;
      return;
    }
    if (version !== refreshVersion || state.view !== 'note') return;
    const markdown = state.noteMarkdown;
    if (!markdown.trim()) {
      list.innerHTML =
        '<p class="empty">今天的便签还是空的。点「同步」拉邮件与钉钉，或先加一条任务。</p>';
      return;
    }
    const html = markdown
      .split('\n')
      .map((line) => {
        if (line.startsWith('## '))
          return `<h2 class="note-h">${esc(line.slice(3))}</h2>`;
        if (line.startsWith('# '))
          return `<h1 class="note-title">${esc(line.slice(2))}</h1>`;
        const match = line.match(/^- \[( |x)\] (.*?)(?: \^t-(\S+))?$/);
        if (match) {
          const done = match[1] === 'x';
          const id = match[3] ?? '';
          const attr = id
            ? `data-toggle="${esc(id)}"`
            : `data-manual="${esc(match[2])}"`;
          return `<label class="note-item ${done ? 'done' : ''}"><input type="checkbox" ${
            done ? 'checked' : ''
          } ${attr} /> <span>${esc(match[2])}</span></label>`;
        }
        if (!line.trim()) return '';
        return `<p class="note-line">${esc(line)}</p>`;
      })
      .join('');
    list.innerHTML = `<div class="note-box">
      <div class="note-tools">
        <input class="note-input" id="note-input" aria-label="添加便签" placeholder="加一条便签，回车保存" />
        <button class="btn small primary" id="note-add" type="button">添加</button>
        <button class="btn small" id="note-refresh" type="button">重新生成</button>
      </div>
      <p class="note-hint">${esc(state.noteDate)} · 勾选任务会同步更新清单。手动便签保存在本地，不随日清推送。</p>
      ${html}
    </div>`;
  })();
}

async function addNote(): Promise<void> {
  const input = document.querySelector<HTMLInputElement>('#note-input');
  const text = input?.value.trim() ?? '';
  if (!text) return;
  try {
    await call('note.add', { text });
    state.noteMarkdown = '';
    await refresh();
    toastMessage('已加到今天的便签');
  } catch (error) {
    toastMessage(error instanceof Error ? error.message : String(error), 'err');
  }
}

async function toggleManualNote(text: string, done: boolean): Promise<void> {
  try {
    await call('note.toggleManual', { text, done });
    state.noteMarkdown = '';
    await refresh();
  } catch (error) {
    toastMessage(error instanceof Error ? error.message : String(error), 'err');
  }
}

async function toggleNote(id: string, done: boolean): Promise<void> {
  if (!id) return;
  try {
    await call('tasks.setStatus', { id, status: done ? 'done' : 'open' });
    state.noteMarkdown = '';
    await refresh();
    renderNote();
    toastMessage(done ? '已完成' : '已重新打开');
  } catch (error) {
    toastMessage(error instanceof Error ? error.message : String(error), 'err');
  }
}

function renderAll(): void {
  if (state.view !== 'today') assistant?.clear();
  state.plan = state.brief ? planDay(state.brief,state.prefs.role) : null;
  subtitle.hidden = state.view === 'today';
  renderViews();
  renderChips();
  searchWrap.hidden = !(
    state.view === 'inbox' ||
    state.view === 'meetings' ||
    state.view === 'done'
  );
  if (state.view === 'today') renderToday();
  else if (state.view === 'inbox') renderInbox();
  else if (state.view === 'meetings') renderMeetings();
  else if (state.view === 'done') renderDone();
  else if (state.view === 'note') renderNote();
  else renderSettings();
  const selected =
    state.tasks.find((task) => task.id === state.selectedId) ?? null;
  const listView =
    state.view === 'today' ||
    state.view === 'inbox' ||
    state.view === 'meetings' ||
    state.view === 'done';
  if (!listView || !selected) {
    closeDetail();
  } else {
    renderDetail(selected);
  }
  const now = new Date();
  const hm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  subtitle.classList.toggle('compact', state.view !== 'settings' && state.view !== 'note');
  if (state.view === 'settings') {
    subtitle.textContent =
      state.status?.email.state === 'missing'
        ? '邮件插件未启用，可在设置里查看数据源状态'
        : '数据源：邮件、钉钉';
  } else if (state.view === 'note') {
    subtitle.textContent = '写下今天的手记，勾选即回写任务';
  } else {
    subtitle.textContent = `更新于 ${hm}`;
  }
}

/* ---------- 加载 ---------- */

let refreshVersion = 0;

function applyTasks(payload: TasksPayload): void {
  state.tasks = payload.tasks;
  state.counts = payload.counts;
  state.lastSyncAt = payload.lastSyncAt;
  if (!state.tasks.some((task) => task.id === state.selectedId)) state.selectedId = '';
  state.loaded = true;
}

async function loadStatus(): Promise<void> {
  state.status = await call<StatusPayload>('status', {});
}

async function refresh(quiet = true, syncedFlows?: TodayFlows, syncedNative?: NativeList): Promise<void> {
  const version = ++refreshVersion;
  if (nativePage) return nativePage.load(() => call('nativeTodos'), () => version === refreshVersion);
  try {
    const [status, tasks] = await Promise.all([call<StatusPayload>('status'), call<TasksPayload>('workspaceRows')]);
    if (version !== refreshVersion) return;
    const initial = !state.loaded;
    applyTasks(tasks);
    state.prefs = tasks.preferences;
    state.status = status;
    state.notes = tasks.notes;
    state.noteMarkdown = '';
    const warnings = tasks.warnings.slice();
    if (status.email.state === 'missing') warnings.push('邮件插件未就绪');
    const needsRemote = !syncedFlows && status.dingtalk?.authorized;
    if (needsRemote && (initial || state.view !== 'today')) {
      state.brief = tasks.brief;
      state.fetching = true;
      state.warnings = warnings;
      renderAll();
    }
    if (needsRemote && state.view !== 'today') return;
    if (needsRemote) {
      try {
        const full = await call<TodayPayload>('today');
        if (version !== refreshVersion) return;
        syncedFlows = full.brief.flows;
        syncedNative = full.brief.native;
      } catch {
        if (version !== refreshVersion) return;
        warnings.push('审批与钉钉待办读取失败');
      }
    }
    if (!status.dingtalk?.authorized) {
      warnings.push(status.dingtalk?.message || '请在流程总览连接钉钉');
      syncedFlows = undefined;
      syncedNative = undefined;
    } else if (!syncedFlows || !syncedNative) warnings.push('钉钉数据尚未核实');
    state.fetching = false;
    state.brief = {...tasks.brief, flows:syncedFlows, native:syncedNative};
    checkNativeDetail(syncedNative);
    state.warnings = [...new Set([...warnings,syncedFlows?.warning,syncedNative?.warning].filter((v):v is string => !!v))];
    renderAll();
  } catch (error) {
    if (version !== refreshVersion) return;
    state.fetching = false;
    const message = error instanceof Error ? error.message : String(error);
    state.warnings = ['工作台读取失败，请重新同步'];
    checkNativeDetail();
    if (state.brief) {
      state.brief.flows = undefined;
      state.brief.native = undefined;
      renderAll();
    } else {
      assistant?.clear();
      list.innerHTML = `<p role="alert" class="daily-warning">读取失败 · ${esc(message)} <button data-retry type="button" class="btn">重试</button></p>`;
    }
    if (!quiet || state.loaded) toastMessage(message, 'err');
  }
}

async function syncNow(): Promise<void> {
  if (state.busy) return;
  notifications = null;
  const version = refreshVersion;
  state.busy = true;
  const button = must<HTMLButtonElement>('sync-button');
  button.disabled = true;
  button.textContent = '同步中…';
  try {
    const result = await call<{
      added: number;
      errors: string[];
      flows: TodayFlows;
      native: NativeList;
      calendar: { ok: boolean; error: string; events: number };
    }>('sync', {});
    if (version !== refreshVersion) return;
    await refresh(true, result.flows, result.native);
    if (version + 1 !== refreshVersion) return;
    const sources = [
      result.native.warning || `钉钉待办 ${result.native.counts ? totalTodos(result.native.counts) : result.native.items.length} 项（含关联审批）`,
      result.flows.warning || `待审批 ${result.flows.pending.length} 项`,
      result.calendar.ok ? `日程 ${result.calendar.events} 条` : result.calendar.error,
      result.errors[0] || `邮件新增 ${result.added} 项`,
    ];
    toastMessage([...new Set(sources)].join(' · '),
      result.errors.length || result.native.warning || result.flows.warning || !result.calendar.ok ? 'err' : 'ok');
  } catch (error) {
    if (version !== refreshVersion) return;
    state.warnings = [...new Set([...state.warnings, '本次同步失败，下方为上次读取的结果'])];
    if (state.view === 'today' && state.brief) renderAll();
    toastMessage(error instanceof Error ? error.message : String(error), 'err');
  } finally {
    state.busy = false;
    button.disabled = false;
    button.textContent = '同步';
  }
}

async function previewShare() {
  const copy = must<HTMLButtonElement>('copy-today');
  const send = must<HTMLButtonElement>('send-today');
  const content = must('share-content');
  const message = must('share-message');
  const version = refreshVersion;
  copy.disabled = send.disabled = true;
  content.textContent = '正在生成预览…';
  message.textContent = '';
  share.showModal();
  try {
    const preview = await call<{text:string;token:string;recipient:string;warnings:string[]}>('sharePreview');
    if (!share.open) return;
    if (version !== refreshVersion) throw Error('数据已更新，请重新预览。');
    content.textContent = preview.text;
    message.textContent = [preview.recipient ? '接收人 · ' + preview.recipient : '未连接钉钉，仅可复制',...preview.warnings].join(' · ');
    copy.disabled = false;
    send.disabled = !preview.recipient;
    copy.onclick = async () => {
      if (await copyText(preview.text)) {share.close();toastMessage('今日清单已复制');}
      else message.textContent = '复制失败，请手动选择上方文字。';
    };
    send.onclick = async () => {
      send.disabled = true;
      try {
        const result = await call<{sent:boolean;error?:string}>('sendPreview',{token:preview.token});
        if (!result.sent) throw Error(result.error || '未确认发送成功，请核对钉钉。');
        if (share.open) { share.close(); toastMessage('钉钉已受理发送请求'); }
      } catch (e) { message.textContent = e instanceof Error ? e.message : '未确认发送结果'; }
    };
  } catch (e) { content.textContent = e instanceof Error ? e.message : '无法生成预览'; }
}

async function openApproval(ref: string, title: string) {
  try {
    const result = await bridge.command('workspace', `${bridge.workspaceId}/resources`, 'action', {
      action: 'open', node: { key: ref, type: 'item', title, meta: { ref } },
    });
    if (!result.ok) throw new Error(result.error.message);
  } catch (error) {
    toastMessage(error instanceof Error ? error.message : '打开审批失败', 'err');
  }
}

async function savePreferences() {
  state.prefs = await call<Preferences>('dailyPreferences', {
    profile: state.status?.config.attendeeNotifyProfile ?? '',
    role: must<HTMLSelectElement>('daily-role').value, fold: must<HTMLInputElement>('daily-fold').checked,
  });
  state.openOther = undefined;
}
async function saveConfig(): Promise<void> {
  const error = document.getElementById('config-error');
  if (error) error.hidden = true;
  const labels: LabelDef[] = [];
  for (const line of must<HTMLTextAreaElement>('config-labels').value.split(
    '\n',
  )) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [namePart, keywordPart] = trimmed.split('|');
    const label = (namePart ?? '').trim();
    if (!label) continue;
    labels.push({
      key: '',
      label,
      keywords: (keywordPart ?? '')
        .split(/[,，]/)
        .map((word) => word.trim())
        .filter(Boolean),
    });
  }
  const folders = must<HTMLInputElement>('config-folders')
    .value.split(/[,，]/)
    .map((name) => name.trim())
    .filter(Boolean);
  const patch: Record<string, unknown> = {
    folders: folders.length > 0 ? folders : ['INBOX'],
    scanDays: clampNumber(must<HTMLInputElement>('config-scan-days').value,1,90,7),
    syncMinutes: clampNumber(
      must<HTMLInputElement>('config-sync-minutes').value,
      1,
      240,
      5,
    ),
    reminderMinutes: clampNumber(
      must<HTMLInputElement>('config-reminder-minutes').value,
      0,
      1440,
      10,
    ),
    attendeeNotifyEnabled: must<HTMLInputElement>('config-attendee-enabled')
      .checked,
    attendeeNotifyMinutes: clampNumber(
      must<HTMLInputElement>('config-attendee-minutes').value,
      1,
      60,
      15,
    ),
    calendarMinutes: clampNumber(
      must<HTMLInputElement>('config-calendar-minutes').value,
      5,
      240,
      15,
    ),
    briefTime: must<HTMLInputElement>('config-brief-time').value || '08:45',
    dingtalkListen: must<HTMLInputElement>('config-dingtalk-listen').checked,
    dingtalkCalendar: must<HTMLInputElement>('config-dingtalk-calendar')
      .checked,
    briefEnabled: must<HTMLInputElement>('config-brief-enabled').checked,
    attendeeNotifyProfile: state.status?.config.attendeeNotifyProfile ?? '',
    labels,
  };
  const secret = must<HTMLInputElement>('config-wn-secret').value.trim();
  const current = state.status?.config;
  const robot = {
    enabled: must<HTMLInputElement>('config-wn-enabled').checked,
    appKey: must<HTMLInputElement>('config-wn-appkey').value.trim(),
    appSecret: secret,
    agentId: must<HTMLInputElement>('config-wn-agentid').value.trim(),
    dingRobotCode: must<HTMLInputElement>('config-ding-code').value.trim(),
    link: must<HTMLInputElement>('config-wn-link').value.trim(),
  };
  try {
    if (secret || robot.enabled !== !!current?.workNotifyEnabled ||
        robot.appKey !== (current?.workNotifyAppKey ?? '') ||
        robot.dingRobotCode !== (current?.dingRobotCode ?? '') ||
        robot.agentId !== (current?.workNotifyAgentId ?? '') ||
        robot.link !== (current?.workNotifyLink ?? '')) {
      await call('notify.configure', { ...robot, profile: patch.attendeeNotifyProfile });
      must<HTMLInputElement>('config-wn-secret').value = '';
    }
    await savePreferences();
    await writeSettings(patch);
    await loadStatus();
    renderAll();
    toastMessage('设置已保存');
  } catch (err) {
    if (error) {
      error.textContent = err instanceof Error ? err.message : String(err);
      error.hidden = false;
    }
  }
}

function clampNumber(
  raw: string,
  min: number,
  max: number,
  fallback: number,
): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

async function testNotify(): Promise<void> {
  const error = document.getElementById('config-error');
  if (error) error.hidden = true;
  try {
    const result = await call<{
      ok: boolean;
      channel?: 'work' | 'todo';
      error?: string;
    }>('notify.test', {});
    if (result.ok)
      toastMessage(
        result.channel === 'work'
          ? '测试工作通知已发送，去钉钉「工作通知」里看看'
          : '测试待办已创建，去钉钉待办里看看',
        'ok',
      );
    else if (error) {
      error.textContent = `发送失败：${result.error ?? '未知原因'}`;
      error.hidden = false;
    }
  } catch (err) {
    if (error) {
      error.textContent = err instanceof Error ? err.message : String(err);
      error.hidden = false;
    }
  }
}

/**
 * 查看原邮件：交给宿主的资源面打开，宿主按 `email://` 找到邮件插件详情页。
 * 本插件不 import 邮件插件的任何内部接口，邮件插件不在时只提示失败。
 */
async function openOriginal(notice?: Notices['notices'][number]): Promise<void> {
  const task = state.tasks.find((item) => item.id === state.selectedId);
  const ref = notice?.ref ?? task?.externalRef ?? '';
  if (!bridge || !ref.startsWith('email://')) return;
  try {
    const result = await bridge.command(
      'workspace',
      `${bridge.workspaceId}/resources`,
      'action',
      {
        action: 'open',
        node: {
          key: ref,
          type: 'file',
          title: notice?.title || task?.subject || task?.title || '邮件',
          meta: { ref },
        },
      },
    );
    if (!result.ok) throw new Error(result.error.message);
  } catch (error) {
    toastMessage(error instanceof Error ? error.message : '打开邮件失败');
  }
}

async function copyInstruction(): Promise<void> {
  if (!state.selectedId) return;
  try {
    const payload = await call<{ text: string }>('tasks.instruction', {
      id: state.selectedId,
    });
    const copied = await copyText(payload.text);
    toastMessage(
      copied ? '执行指令已复制，粘贴到右侧助手即可' : '执行指令已生成',
    );
  } catch (error) {
    toastMessage(error instanceof Error ? error.message : String(error), 'err');
  }
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  }
}

async function setStatus(status: TaskRow['status']): Promise<void> {
  if (!state.selectedId) return;
  try {
    await call('tasks.setStatus', { id: state.selectedId, status });
    toastMessage(
      status === 'done' ? '已完成' : status === 'ignored' ? '已忽略' : '已更新',
    );
    await refresh();
  } catch (error) {
    toastMessage(error instanceof Error ? error.message : String(error), 'err');
  }
}

async function setType(taskType: string): Promise<void> {
  if (!state.selectedId || !taskType) return;
  try {
    await call('tasks.setType', { id: state.selectedId, taskType });
    toastMessage('类型已更新');
    await refresh();
  } catch (error) {
    toastMessage(error instanceof Error ? error.message : String(error), 'err');
  }
}

/* ---------- 事件绑定 ---------- */

async function openNative(button: HTMLButtonElement) {
  const version = refreshVersion;
  button.disabled = true;
  const title = button.closest('.daily-row')?.querySelector('strong')?.textContent || button.querySelector('.task-title')?.textContent || '钉钉待办';
  try {
    const result = await call<{ url?: string; approvalRef?: string; description?: string }>(
      'openNativeTodo', { key: button.dataset.native });
    if (version !== refreshVersion || !button.isConnected) {
      if (button.isConnected) toastMessage('待办列表已更新，请重新选择。', 'err');
      return;
    }
    if (result.approvalRef) await openApproval(result.approvalRef, title);
    else if (result.url) {
      const opened = await bridge.command('shell', 'native', 'openExternal', { url: result.url });
      if (!opened.ok) throw new Error('请在当前组织的钉钉待办中打开原单。');
    } else showNativeDetail(button.dataset.native!, title, result.description ?? '');
  } catch (error) {
    if (version !== refreshVersion) return;
    toastMessage(error instanceof Error ? error.message : '请刷新后重试', 'err');
    void refresh();
  } finally { button.disabled = false; }
}

function bindEvents(): void {
  document.addEventListener('click', (event) => {
    const remove = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-native-delete]');
    if (nativePage && remove?.dataset.nativeDelete) {
      void confirmNativeDelete(remove.dataset.nativeDelete, call, () => void refresh());
      return;
    }
    const assessment = (event.target as HTMLElement).closest<HTMLElement>('[data-assessment]')?.dataset.assessment;
    if (assessment) { void openApproval(assessmentsRef + '/' + assessment, '智能考核'); return; }
    const native = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-native]');
    if (native) { void openNative(native); return; }
    const reminder = (event.target as HTMLElement).closest<HTMLElement>('[data-remind]');
    if (reminder) {
      const row = state.brief?.flows?.followUp.find(item => item.ref === reminder.dataset.remind);
      if (row) reviewDialog(document.body, 'remind', row.title,
        (action, args) => call(action, { ...args, ref: row.ref }), () => void refresh());
      return;
    }
    const button = (event.target as HTMLElement).closest<HTMLElement>('[data-oa]');
    const ref = button?.dataset.oa;
    if (!ref) return;
    const title = filterTitle(ref) || (ref === assessmentsRef ? '智能考核' : ref === todosRef ? '钉钉原生待办'
      : ref === overviewRef ? '流程总览' : ref === pendingRef ? '待我审批'
      : button.closest('.daily-row')?.querySelector('strong')?.textContent || button.querySelector('.task-title')?.textContent || '审批原单');
    void openApproval(ref, title);
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && (nativePage || state.view === 'today') && !state.busy &&
        !document.querySelector('dialog[open], [data-native]:disabled, #sync-button:disabled')) void refresh();
  });
  if (nativePage) {
    must('sync-button').addEventListener('click', () => void refresh());
    if (assessmentPage) return;
    window.setInterval(() => {
      if (!document.hidden && !document.querySelector('.native-delete[open], [data-native]:disabled, #sync-button:disabled')) void refresh();
    }, 60_000);
    return;
  }
  must('sync-button').addEventListener('click', () => void syncNow());
  must('share-today').addEventListener('click', () => void previewShare());
  must('cancel-share').addEventListener('click', () => share.close());
  share.addEventListener('close', () => {
    must('share-content').textContent = '';
    must('share-message').textContent = '';
    must('copy-today').onclick = must('send-today').onclick = null;
  });

  for (const button of document.querySelectorAll<HTMLButtonElement>(
    '#views .view',
  )) {
    button.addEventListener('click', () => {
      go((button.dataset.view as View) ?? 'today');
    });
  }

  document.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if ((event.key === 'Enter' || event.key === ' ') && event.target instanceof HTMLElement && event.target.matches('.task[data-id]')) {
      event.preventDefault();
      event.target.click();
      return;
    }
    if (event.key !== 'Enter') return;
    const target = event.target as HTMLElement | null;
    if (target?.id !== 'note-input') return;
    event.preventDefault();
    void addNote();
  });

  search.addEventListener('input', (event) => {
    state.query = (event.target as HTMLInputElement).value;
    if (
      state.view === 'inbox' ||
      state.view === 'meetings' ||
      state.view === 'done'
    ) {
      const selected =
        state.tasks.find((task) => task.id === state.selectedId) ?? null;
      if (state.view === 'inbox') renderInbox();
      else if (state.view === 'meetings') renderMeetings();
      else renderDone();
      if (selected) renderDetail(selected);
    }
  });

  list.addEventListener('click', (event) => {
    const target = event.target as HTMLElement;
    const button = target.closest<HTMLButtonElement>('button');
    const data = button?.dataset;
    if (data?.notice) {
      const notice = notifications?.notices.find(n => n.ref === data.notice);
      if (notice) void openOriginal(notice);
      return;
    }
    if (data?.retry !== undefined) { void syncNow(); return; }
    if (data?.rank !== undefined) { locate(Number(data.rank)); return; }
    if (data?.viewLink) { go(data.viewLink as View); return; }
    if (data?.work) {
      state.expanded = state.expanded === data.work ? '' : data.work;
      renderToday();
      Array.from(list.querySelectorAll<HTMLButtonElement>('.daily-main')).find(b => b.dataset.work === data.work)?.focus({preventScroll:true});
      return;
    }
    if (data?.compose || data?.analyze) { void draft(data.compose || data.analyze!, !!data.analyze); return; }
    if (data?.local) { state.selectedId = data.local; renderAll(); return; }
    if (button?.id === 'apply-daily') {
      button.disabled = true;
      void savePreferences().then(() => go('today')).catch(e => {
        button.disabled = false;
        toastMessage(e instanceof Error ? e.message : '未保存偏好','err');
      });
      return;
    }
    const toggle = target.closest<HTMLInputElement>('input[data-toggle]');
    if (toggle?.dataset.toggle) {
      void toggleNote(toggle.dataset.toggle, toggle.checked);
      return;
    }
    const manual = target.closest<HTMLInputElement>('input[data-manual]');
    if (manual?.dataset.manual) {
      void toggleManualNote(manual.dataset.manual, manual.checked);
      return;
    }
    if (target.closest('#note-add')) {
      void addNote();
      return;
    }
    if (target.closest('#note-refresh')) {
      state.noteMarkdown = '';
      renderNote();
      return;
    }
    const filter = target.closest<HTMLElement>('.filter');
    if (filter?.dataset.source) {
      notifications = null;
      state.source = filter.dataset.source as SourceFilter;
      renderInbox();
      return;
    }
    if (target.closest('#config-save')) {
      void saveConfig();
      return;
    }
    if (target.closest('#notify-test')) {
      void testNotify();
      return;
    }
    const card = target.closest<HTMLElement>('.task');
    if (card?.dataset.id) {
      state.selectedId = card.dataset.id;
      renderAll();
    }
  });

  detail.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
      'button[data-action]',
    );
    if (!button) return;
    const action = button.dataset.action;
    if (action === 'close-detail') closeDetail();
    if (action === 'instruction') void copyInstruction();
    if (action === 'done') void setStatus('done');
    if (action === 'ignored') void setStatus('ignored');
    if (action === 'doing') void setStatus('doing');
    if (action === 'reopen') void setStatus('open');
    if (action === 'open-original') void openOriginal();
    if (action === 'copy-link') {
      const task = state.tasks.find((item) => item.id === state.selectedId);
      if (task?.deepLink)
        void copyText(task.deepLink).then(() => toastMessage('链接已复制'));
    }
  });

  detailMask.addEventListener('click', (event) => {
    if (event.target === detailMask) closeDetail();
  });

  document.addEventListener('keydown', (event) => {
    if (detailMask.hidden) return;
    if (event.key === 'Escape') closeDetail();
    if (event.key === 'Tab') {
      const controls = detail.querySelectorAll<HTMLElement>('button:enabled, select:enabled');
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (document.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    }
  });

  detail.addEventListener('change', (event) => {
    const target = event.target as HTMLElement;
    if (target.id === 'detail-type')
      void setType((target as HTMLSelectElement).value);
  });

  window.setInterval(() => {
    if (document.hidden || state.busy || !detailMask.hidden || document.querySelector('dialog[open]') || state.view === 'settings' || state.view === 'note' ||
        document.querySelector('[data-native]:disabled')) return;
    void refresh();
  }, 30_000);
}

async function boot(): Promise<void> {
  bindEvents();
  if (!nativePage) list.innerHTML = '<p class="empty">正在读取今日清单…</p>';
  try {
    if (bridge) {
      bridge.onUpdate?.((update) => {
        if (update.type !== 'event' || update.domain !== 'dingtalk-oa' || update.resource !== 'events') return;
        if (assistant && update.event.startsWith('daily')) {
          if (update.event === 'dailyPreferencesChanged') {
            if (state.loaded && state.view === 'today' && !state.busy) void refresh();
          } else assistant.update(update.event,update.data);
        }
        if (assessmentPage && update.event.startsWith('assessment')) assessmentPage.update(update.event, update.data);
        if (['accountChanging', 'nativeSwitching', 'nativeReset'].includes(update.event)) {
          toast.hidden = true;
          toast.textContent = '';
          checkNativeDetail();
          document.querySelector<HTMLDialogElement>('.review-dialog[open]')?.close();
          refreshVersion++;
          if (nativePage) {
            nativePage.clear(update.event === 'nativeReset' ? reauthorizationRequired : '正在切换钉钉账号…');
            return;
          }
          assistant?.clear();
          share.close();
          state.expanded = '';
          state.openOther = undefined;
          state.plan = null;
          notifications = null;
          state.warnings = [];
          state.fetching = false;
          state.loaded = false;
          state.tasks = [];
          state.notes = [];
          state.counts = {};
          state.lastSyncAt = null;
          state.selectedId = '';
          state.brief = null;
          renderViews();
          state.status = null;
          state.loaded = false;
          state.noteMarkdown = '';
          chips.replaceChildren();
          closeDetail();
          list.textContent = update.event === 'nativeReset' ? reauthorizationRequired : '正在切换钉钉账号…';
        } else if (update.event === 'accountChanged' || update.event === 'nativeConnected') {
          void refresh();
        } else if (update.event === 'nativeTodosChanged' && !document.querySelector('.native-delete[aria-busy="true"]') &&
                   (nativePage || state.view === 'today')) {
          void refresh();
        } else if (!nativePage && ['changed', 'overviewChanged', 'synced'].includes(update.event) &&
                   !state.busy && state.view !== 'settings' && state.view !== 'note') {
          void refresh();
        }
      });
      await bridge.subscribe('dingtalk-oa', 'events').catch(() => undefined);
    }
    await refresh(false);
  } catch (error) {
    list.innerHTML = `<p class="empty">读取失败：${esc(
      error instanceof Error ? error.message : String(error),
    )}</p>`;
  }
}

void boot();
