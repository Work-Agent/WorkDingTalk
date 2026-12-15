/**
 * 日清工作台页面：今日清单、收件箱、会议、已完成与设置。
 *
 * 页面只通过 `window.workStudio.command` 调插件自己的命令与 settings；
 * 不直接访问宿主、也不内联脚本（CSP 无 unsafe-inline）。
 */

import { reauthorizationRequired } from '../../dingtalk-read-status.js';
import type { ManualItem } from '../note.js';
import type { TodayFlows } from '../brief.js';
import { reviewDialog } from '../../review-dialog.js';
import type { NativeList } from '../native-todos.js';
import { categoryLabels, totalTodos } from '../todo-groups.js';
import {
  checkNativeDetail,
  confirmNativeDelete,
  dueLabel,
  filterTitle,
  esc,
  nativeRows,
  nativeView,
  showNativeDetail,
} from './native.js';
import { todosRef, overviewRef, pendingRef } from '../../approval.js';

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

interface TaskRow {
  id: string;
  externalRef: string | null;
  sourceType: 'email' | 'dingtalk' | 'manual';
  sourceName: string;
  channel: string;
  deepLink: string | null;
  eventId: string | null;
  account: string | null;
  folder: string | null;
  uid: number | null;
  fromName: string;
  fromAddr: string;
  subject: string;
  receivedAt: string | null;
  title: string;
  summary: string;
  taskType: string;
  typeLabel: string;
  kind: 'meeting' | 'todo';
  needsAction: boolean;
  priority: 'low' | 'normal' | 'high';
  status: 'open' | 'doing' | 'done' | 'ignored';
  dueAt: string | null;
  classification: 'llm' | 'heuristic' | 'manual';
  createdAt: string;
  updatedAt: string;
}

interface DingTalkState {
  authorized: boolean;
  profile: string;
  message: string;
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

interface Brief {
  day: string;
  flows?: TodayFlows;
  native?: NativeList;
  meetings: TaskRow[];
  tasks: TaskRow[];
  overdue: TaskRow[];
  done: TaskRow[];
}

interface TodayPayload {
  notes?: ManualItem[];
  brief: Brief;
  text: string;
}

interface TasksPayload {
  tasks: TaskRow[];
  counts: Record<string, number>;
  lastSyncAt: string | null;
}

type View = 'today' | 'inbox' | 'meetings' | 'done' | 'note' | 'settings';
type SourceFilter = 'all' | 'email' | 'dingtalk';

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
const preset = filterTitle(ref);
const nativePage = ref === todosRef || preset ? nativeView(preset) : null;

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
  if (hours < 24)
    return minutes % 60
      ? `${hours} 小时 ${minutes % 60} 分后`
      : `${hours} 小时后`;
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
  const result = await bridge.command<T>(
    'dingtalk-oa',
    'dingtalk-oa',
    action,
    input,
  );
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
  const path =
    task.kind === 'meeting'
      ? 'M4 6h16v14H4zM8 3v5m8-5v5M4 11h16m-12 4h3'
      : task.sourceType === 'dingtalk'
        ? 'M3 4h18v13H10l-5 4v-4H3zM8 9h8m-8 4h4'
        : task.sourceType === 'manual'
          ? 'M5 3h14v18H5zM9 9h6m-6 4h4'
          : 'M3 5h18v14H3zM3 6l9 7 9-7';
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
  const counts = state.counts;
  const open = (counts.open ?? 0) + (counts.doing ?? 0);
  const done = (counts.done ?? 0) + (counts.ignored ?? 0);
  const brief = state.brief;
  const todayTasks = new Set(
    [
      ...(brief?.meetings ?? []),
      ...(brief?.tasks ?? []),
      ...(brief?.overdue ?? []),
    ].map((task) => task.id),
  );
  const bucket: Record<View, number> = {
    today:
      todayTasks.size +
      (brief?.native?.items.length ?? 0) +
      state.notes.filter((item) => !item.done).length +
      (state.brief?.flows?.pending.length ?? 0) +
      (state.brief?.flows?.followUp.length ?? 0),
    inbox: open,
    meetings: openMeetings().length,
    done,
    settings: 0,
    note: 0,
  };
  for (const button of document.querySelectorAll<HTMLButtonElement>(
    '#views .view',
  )) {
    const view = button.dataset.view as View;
    button.classList.toggle('active', view === state.view);
    button.setAttribute('aria-pressed', String(view === state.view));
    const count = button.querySelector<HTMLElement>('.count');
    if (count) count.textContent = bucket[view] > 0 ? String(bucket[view]) : '';
  }
  document.body.dataset.view = state.view;
  const dateEl = document.getElementById('today-date');
  if (dateEl) {
    const now = new Date();
    const day = todayKey().replace(/^\d{4}-(\d+)-(\d+)$/, '$1 月 $2 日');
    const weekday = [
      '星期日',
      '星期一',
      '星期二',
      '星期三',
      '星期四',
      '星期五',
      '星期六',
    ][now.getDay()];
    dateEl.textContent = `${day} ${weekday}`;
  }
}

function renderChips(): void {
  const dws = state.status?.dingtalk;
  const chipsHtml: string[] = [];
  chipsHtml.push(
    `<button type="button" class="chip account ${dws?.authorized ? 'ok' : 'warn'}" data-oa="${overviewRef}"
        title="在流程总览管理钉钉账号"><i class="dot"></i>${esc(dws?.profile || dws?.message || '正在检查钉钉连接')}</button>`,
  );
  if (state.lastSyncAt) {
    chipsHtml.push(
      `<span class="chip muted">邮件同步 ${esc(fmtClock(state.lastSyncAt))}</span>`,
    );
  }
  chips.innerHTML = chipsHtml.join('');
}

function taskCard(task: TaskRow, compact = false): string {
  const meeting = task.kind === 'meeting';
  const time = task.dueAt
    ? `<span class="task-time ${meeting ? 'meeting' : ''}">${esc(fmtShort(task.dueAt))}${
        meeting ? ` · ${esc(countdownOf(task.dueAt))}` : ''
      }</span>`
    : '';
  const badge =
    task.typeLabel === '待办' && task.status !== 'open'
      ? ''
      : `<span class="badge kind-${task.kind}">${esc(task.typeLabel || '待办')}</span>`;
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

const DAY_MS = 86_400_000;
const OLD_OVERDUE_DAYS = 30;

function dayStartMs(now: number): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function moduleHead(
  title: string,
  count: number,
  hint: string,
  more: string,
): string {
  return `<div class="module-head">
    <h3 class="module-title">${esc(title)}<span class="section-count">${count}</span></h3>
    ${hint ? `<span class="module-hint">${esc(hint)}</span>` : ''}
    ${more}
  </div>`;
}

function moreLink(label: string, attr: string): string {
  return `<button class="module-more" type="button" ${attr}>${esc(label)} ›</button>`;
}

function approvalRow(
  row: TodayFlows['pending'][number],
  remind: boolean,
): string {
  const open = `<button class="task oa-row" type="button" data-oa="${esc(row.ref)}">
     <span class="body"><span class="task-title">${esc(row.title)}</span>
     ${row.detail ? `<span class="task-meta">${esc(row.detail)}</span>` : ''}
     ${row.dueAt ? `<span class="task-meta">${dueLabel(row.dueAt, Date.now())}</span>` : ''}</span>
     <span class="oa-open">查看原单 ›</span>
   </button>`;
  if (!remind) return open;
  return `<div class="follow-up-row">${open}<button class="btn small" type="button" data-remind="${esc(row.ref)}">催办</button></div>`;
}

type FocusItem = {
  key: string;
  source: string;
  tone: 'blue' | 'green' | 'gray' | 'orange';
  title: string;
  meta: string;
  due: string;
  late: boolean;
  reason: string;
  action: string;
  attr: string;
  score: number;
  dueAt: number | null;
};

function overdueText(due: number, now: number): string {
  return `已逾期 ${Math.max(1, Math.floor((now - due) / DAY_MS))} 天`;
}

function dueText(due: number | null, now: number): string {
  if (due === null) return '';
  if (due < now) return overdueText(due, now);
  const today = dayStartMs(now);
  const tomorrow = today + DAY_MS;
  if (due < today + DAY_MS)
    return `今天 ${fmtClock(new Date(due).toISOString())}`;
  if (due < tomorrow + DAY_MS)
    return `明天 ${fmtClock(new Date(due).toISOString())}`;
  return fmtShort(new Date(due).toISOString());
}

function buildFocus(brief: Brief, now: number): FocusItem[] {
  const items: FocusItem[] = [];
  const todayEnd = dayStartMs(now) + DAY_MS;
  const addOverdue = (due: number) => Math.floor((now - due) / DAY_MS);
  for (const row of brief.flows?.pending ?? []) {
    const due = row.dueAt ?? null;
    if (due !== null && due < now) {
      const days = addOverdue(due);
      if (days > OLD_OVERDUE_DAYS) continue;
      items.push({
        key: `a:${row.ref}`,
        source: '钉钉审批',
        tone: 'orange',
        title: row.title,
        meta: row.detail,
        due: overdueText(due, now),
        late: true,
        reason: `已逾期 ${Math.max(1, days)} 天，等待你的审批`,
        action: '去审批',
        attr: `data-oa="${esc(row.ref)}"`,
        score: 100 - Math.max(1, days) * 2,
        dueAt: due,
      });
    } else if (due !== null && due < todayEnd) {
      items.push({
        key: `a:${row.ref}`,
        source: '钉钉审批',
        tone: 'orange',
        title: row.title,
        meta: row.detail,
        due: dueText(due, now),
        late: false,
        reason: '今日截止，等待你的审批',
        action: '去审批',
        attr: `data-oa="${esc(row.ref)}"`,
        score: 92,
        dueAt: due,
      });
    } else {
      items.push({
        key: `a:${row.ref}`,
        source: '钉钉审批',
        tone: 'orange',
        title: row.title,
        meta: row.detail,
        due: dueText(due, now),
        late: false,
        reason: '等待你的审批',
        action: '去审批',
        attr: `data-oa="${esc(row.ref)}"`,
        score: 70,
        dueAt: due,
      });
    }
  }
  for (const task of brief.meetings) {
    const due = task.dueAt ? Date.parse(task.dueAt) : null;
    if (due === null || Number.isNaN(due) || due < now) continue;
    const soon = due - now <= 2 * 60 * 60 * 1000;
    items.push({
      key: `m:${task.id}`,
      source: '会议',
      tone: 'green',
      title: task.title,
      meta: [task.typeLabel, task.fromName].filter(Boolean).join(' · '),
      due: `今天 ${fmtClock(task.dueAt)}`,
      late: false,
      reason: `今天 ${fmtClock(task.dueAt)} 开始，需确认参会`,
      action: '查看日程',
      attr: `data-id="${esc(task.id)}"`,
      score: soon ? 98 : 88,
      dueAt: due,
    });
  }
  const seen = new Set<string>();
  const considerTask = (task: Brief['tasks'][number]) => {
    if (seen.has(task.id)) return;
    seen.add(task.id);
    const parsed = task.dueAt ? Date.parse(task.dueAt) : null;
    const due = parsed !== null && !Number.isNaN(parsed) ? parsed : null;
    const common = {
      key: `t:${task.id}`,
      source: task.typeLabel || task.sourceName || '待办',
      tone: 'blue' as const,
      title: task.title,
      meta: task.fromName,
      late: false,
      attr: `data-id="${esc(task.id)}"`,
      dueAt: due,
    };
    if (due !== null && due < now) {
      const days = addOverdue(due);
      if (days > OLD_OVERDUE_DAYS) return;
      items.push({
        ...common,
        due: overdueText(due, now),
        late: true,
        reason: `已逾期 ${Math.max(1, days)} 天，待处理`,
        action: '查看详情',
        score: 94 - Math.max(1, days) * 2,
      });
    } else if (due !== null && due < todayEnd) {
      items.push({
        ...common,
        due: dueText(due, now),
        reason: '今日截止，待处理',
        action: '查看详情',
        score: 90,
      });
    } else {
      items.push({
        ...common,
        due: dueText(due, now),
        reason:
          due === null
            ? '近期收到，需跟进'
            : `截止 ${dueText(due, now)}，待处理`,
        action: '查看详情',
        score: 62,
      });
    }
  };
  for (const task of brief.overdue) considerTask(task);
  for (const task of brief.tasks) considerTask(task);
  for (const row of brief.native?.items ?? []) {
    const due = row.dueAt ?? null;
    const common = {
      key: `n:${row.key}`,
      source: categoryLabels[row.category] || '钉钉待办',
      tone: 'blue' as const,
      title: row.title,
      meta: categoryLabels[row.category],
      attr: `data-native="${esc(row.key)}"`,
      dueAt: due,
    };
    if (due !== null && due < now) {
      const days = addOverdue(due);
      if (days > OLD_OVERDUE_DAYS) continue;
      items.push({
        ...common,
        due: overdueText(due, now),
        late: true,
        reason: `已逾期 ${Math.max(1, days)} 天，待处理`,
        action: '查看详情',
        score: 95 - Math.max(1, days),
      });
    } else if (due !== null && due < todayEnd) {
      items.push({
        ...common,
        due: dueText(due, now),
        late: false,
        reason: '今日截止，待处理',
        action: '查看详情',
        score: 89,
      });
    } else {
      items.push({
        ...common,
        due: dueText(due, now),
        late: false,
        reason: '待处理',
        action: '查看详情',
        score: 55,
      });
    }
  }
  return items
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) ||
        a.title.localeCompare(b.title),
    )
    .slice(0, 3);
}

function focusCard(item: FocusItem): string {
  const inner = `<span class="focus-top">
      <span class="badge tone-${item.tone}">${esc(item.source)}</span>
      <span class="badge focus-tag">今日焦点</span>
      ${item.due ? `<span class="focus-due ${item.late ? 'late' : ''}">${esc(item.due)}</span>` : ''}
    </span>
    <span class="focus-title">${esc(item.title)}</span>
    ${item.meta ? `<span class="focus-meta">${esc(item.meta)}</span>` : ''}
    <span class="focus-reason">建议原因：${esc(item.reason)}</span>
    <span class="focus-action">${esc(item.action)} ›</span>`;
  if (item.attr.startsWith('data-id=')) {
    return `<article class="task focus-card" ${item.attr} role="button" tabindex="0">${inner}</article>`;
  }
  return `<button class="task focus-card" type="button" ${item.attr}>${inner}</button>`;
}

function renderToday(): void {
  const brief = state.brief;
  if (!state.loaded) {
    list.innerHTML = '<p class="empty">正在读取今日清单…</p>';
    return;
  }
  if (!brief) {
    list.innerHTML =
      '<p class="empty">还没有今日清单，点右上角「同步」获取。</p>';
    return;
  }
  const now = Date.now();
  const flows = brief.flows;
  const counts = brief.native?.counts;
  const lateIds = new Set(brief.overdue.map((task) => task.id));
  const remaining = brief.tasks.filter((task) => !lateIds.has(task.id));
  const localTasks = [...brief.overdue, ...remaining];
  const parts: string[] = [
    `<div class="today-stats">
       <span><b>${brief.meetings.length}</b> 场会议</span>
       ${counts ? `<button class="btn small stat-chip" type="button" data-oa="${todosRef}">钉钉待办 ${totalTodos(counts)}${brief.native?.warning ? '（部分）' : ''}</button>` : ''}
       ${counts?.overdue ? `<button class="btn small stat-chip overdue" type="button" data-oa="${todosRef}/overdue">钉钉逾期 ${counts.overdue}</button>` : ''}
       <span><b>${localTasks.length}</b> 本地待办</span>
     </div>`,
  ];

  const focus = buildFocus(brief, now);
  if (focus.length) {
    parts.push(
      `<div class="module-head"><h3 class="module-title">今日焦点</h3><span class="module-hint">按优先级取 3 条</span></div>` +
        `<div class="focus-grid">${focus.map(focusCard).join('')}</div>`,
    );
  }

  if (flows?.pending.length) {
    parts.push(
      moduleHead(
        '待你审批',
        flows.pending.length,
        '',
        moreLink('查看全部', `data-oa="${pendingRef}"`),
      ),
      `<div class="today-list">${flows.pending
        .slice(0, 3)
        .map((row) => approvalRow(row, false))
        .join('')}</div>`,
    );
  }
  if (flows?.followUp.length) {
    parts.push(
      moduleHead(
        '需要我跟进',
        flows.followUp.length,
        '我发起的 · 当前节点超过 24 小时',
        moreLink('查看全部', `data-oa="${overviewRef}"`),
      ),
      `<div class="today-list">${flows.followUp
        .slice(0, 3)
        .map((row) => approvalRow(row, true))
        .join('')}</div>`,
    );
  }

  const todayMeetingIds = new Set(brief.meetings.map((task) => task.id));
  const todayStart = dayStartMs(now);
  const invitations = state.tasks
    .filter(
      (task) =>
        task.kind === 'meeting' &&
        (task.status === 'open' || task.status === 'doing'),
    )
    .filter((task) => !todayMeetingIds.has(task.id))
    .filter((task) => task.dueAt && Date.parse(task.dueAt) >= todayStart)
    .sort((a, b) => (a.dueAt ?? '').localeCompare(b.dueAt ?? ''));
  const replies = localTasks.filter(
    (task) => task.kind !== 'meeting' && task.sourceType === 'email',
  );
  const invitesTotal = invitations.length + replies.length;
  if (invitesTotal > 0) {
    const rows = [...invitations, ...replies].slice(0, 3);
    parts.push(
      moduleHead(
        '待回复与会议邀请',
        invitesTotal,
        '',
        `${moreLink('收件箱', 'data-view-link="inbox"')}${
          invitations.length > 0 || brief.meetings.length > 0
            ? moreLink('会议', 'data-view-link="meetings"')
            : ''
        }`,
      ),
      `<div class="today-list">${rows.map((task) => taskCard(task)).join('')}</div>`,
    );
  }

  if (brief.meetings.length) {
    parts.push(
      moduleHead(
        '今日日程',
        brief.meetings.length,
        '',
        moreLink('查看全部', 'data-view-link="meetings"'),
      ),
      `<div class="today-list">${brief.meetings
        .slice(0, 3)
        .map((task) => taskCard(task))
        .join('')}</div>`,
    );
  }

  const nativeItems = [...(brief.native?.items ?? [])].sort((a, b) => {
    const aDue = a.dueAt ?? Infinity;
    const bDue = b.dueAt ?? Infinity;
    const aLate = a.dueAt != null && a.dueAt < now ? 0 : 1;
    const bLate = b.dueAt != null && b.dueAt < now ? 0 : 1;
    return aLate - bLate || aDue - bDue;
  });
  if (nativeItems.length) {
    parts.push(
      moduleHead(
        '钉钉待办',
        counts ? totalTodos(counts) : nativeItems.length,
        '含审批 · 财务报销 · 考勤事项 · 其他待办',
        moreLink('查看全部', `data-oa="${todosRef}"`),
      ),
      nativeRows(nativeItems.slice(0, 3), now),
    );
  }

  if (localTasks.length) {
    parts.push(
      moduleHead(
        '其他待办',
        localTasks.length,
        '本地待办 · 含逾期',
        moreLink('查看全部', 'data-view-link="inbox"'),
      ),
      `<div class="today-list">${localTasks
        .slice(0, 3)
        .map((task) => taskCard(task))
        .join('')}</div>`,
    );
  }

  if (parts.length === 1) {
    parts.push(
      '<p class="empty">今天没有必须处理的事。点「同步」检查新消息，或到「收件箱」手动添加待办。</p>',
    );
  }
  list.innerHTML = parts.join('');
}

function inboxTasks(): TaskRow[] {
  return state.tasks
    .filter((task) => task.status === 'open' || task.status === 'doing')
    .filter(
      (task) => state.source === 'all' || task.sourceType === state.source,
    )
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

function renderInbox(): void {
  const tasks = inboxTasks();
  const filter = `<div class="filter-bar">
    ${(['all', 'email', 'dingtalk'] as SourceFilter[])
      .map(
        (source) =>
          `<button class="filter ${state.source === source ? 'active' : ''}" data-source="${source}" type="button">${
            source === 'all' ? '全部' : source === 'email' ? '邮件' : '钉钉'
          }</button>`,
      )
      .join('')}
  </div>`;
  if (!state.loaded) {
    list.innerHTML = '<p class="empty">正在读取…</p>';
    return;
  }
  if (tasks.length === 0) {
    list.innerHTML = `${filter}<p class="empty">${
      state.query
        ? '没有匹配的待办。'
        : '收件箱是空的。点「同步」从邮件里抽取，或在流程总览连接钉钉同步日程。'
    }</p>`;
    return;
  }
  list.innerHTML = `${filter}<div class="today-list">${tasks.map((task) => taskCard(task)).join('')}</div>`;
}

function openMeetings(): TaskRow[] {
  const now = Date.now();
  return state.tasks
    .filter((task) => task.kind === 'meeting')
    .filter((task) => task.status !== 'done' && task.status !== 'ignored')
    .filter(
      (task) => !task.dueAt || Date.parse(task.dueAt) > now - 7 * 86_400_000,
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
      ? `<div class="today-list">${tasks.map((task) => taskCard(task, true)).join('')}</div>`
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
      <h2 class="section-head">钉钉同步<span class="section-hint">与审批共用当前账号</span></h2>
      <div class="dws-card ${dws?.authorized ? 'ok' : 'warn'}">
        <div class="dws-line"><i class="dot"></i><b>${esc(dws?.profile || dws?.message)}</b>
          <button class="btn small" type="button" data-oa="${overviewRef}">在流程总览管理账号</button></div>
        <div class="dws-line muted">日程同步 · ${esc(dws?.calendarLastError || (dws?.calendarLastAt ? `${fmtShort(dws.calendarLastAt)} · ${dws.calendarLastCount} 条` : '未同步'))}</div>
      </div>
      ${toggleField('config-dingtalk-calendar', '自动同步日程', '从钉钉主日历读取本周会议并提醒', config.dingtalkCalendar)}
      ${configField(
        '日程同步间隔（分钟）',
        `<input id="config-calendar-minutes" class="input narrow" type="number" min="5" max="240" value="${config.calendarMinutes}" />`,
        '5–240',
      )}
    </section>

    <section class="settings-section">
      <h2 class="section-head">每日日清与提醒<span class="section-hint">默认只提醒本人</span></h2>
      ${toggleField('config-brief-enabled', '每日推送日清', '到点后把审批、跟进、日程和待办发给本人', config.briefEnabled)}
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
  for (const element of document.querySelectorAll<HTMLElement>(
    '.topbar, .views-row, #task-list',
  )) {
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
  const focused =
    document.activeElement instanceof HTMLElement &&
    detail.contains(document.activeElement)
      ? document.activeElement.dataset.action
      : undefined;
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
  const focus = editingType
    ? detail.querySelector('#detail-type')
    : [...detail.querySelectorAll('button[data-action]')].find(
        (element) => element.getAttribute('data-action') === focused,
      );
  (focus instanceof HTMLElement
    ? focus
    : detail.querySelector<HTMLElement>('.detail-close')
  )?.focus({ preventScroll: true });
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
    renderNote();
    toastMessage('已加到今天的便签');
  } catch (error) {
    toastMessage(error instanceof Error ? error.message : String(error), 'err');
  }
}

async function toggleManualNote(text: string, done: boolean): Promise<void> {
  try {
    await call('note.toggleManual', { text, done });
    state.noteMarkdown = '';
    if (state.view === 'today')
      await refresh(true, state.brief?.flows, state.brief?.native);
    else if (state.view === 'note') renderNote();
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
  if (!listView || list.querySelector('.task') === null || !selected) {
    closeDetail();
  } else {
    renderDetail(selected);
  }
  const isList =
    state.view === 'today' ||
    state.view === 'inbox' ||
    state.view === 'meetings' ||
    state.view === 'done';
  subtitle.classList.toggle(
    'compact',
    state.view !== 'settings' && state.view !== 'note',
  );
  if (isList) {
    subtitle.hidden = true;
    subtitle.textContent = '';
    return;
  }
  subtitle.hidden = false;
  if (state.view === 'settings') {
    subtitle.textContent =
      state.status?.email.state === 'missing'
        ? '邮件插件未启用，可在设置里查看数据源状态'
        : '数据源：邮件、钉钉';
  } else {
    subtitle.textContent = '写下今天的手记，勾选即回写任务';
  }
}

/* ---------- 加载 ---------- */

let refreshVersion = 0;

function applyTasks(payload: TasksPayload): void {
  state.tasks = payload.tasks;
  state.counts = payload.counts;
  state.lastSyncAt = payload.lastSyncAt;
  if (!state.tasks.some((task) => task.id === state.selectedId))
    state.selectedId = '';
  state.loaded = true;
}

async function loadStatus(): Promise<void> {
  state.status = await call<StatusPayload>('status', {});
}

function visibleTasks(): TaskRow[] {
  if (state.view === 'inbox') return inboxTasks();
  if (state.view === 'meetings') return meetingsTasks();
  if (state.view === 'done')
    return state.tasks.filter(
      (task) => task.status === 'done' || task.status === 'ignored',
    );
  if (state.view === 'today') return state.brief?.meetings ?? [];
  return [];
}

async function refresh(
  quiet = true,
  syncedFlows?: TodayFlows,
  syncedNative?: NativeList,
): Promise<void> {
  const version = ++refreshVersion;
  if (nativePage)
    return nativePage.load(
      () => call('nativeTodos'),
      () => version === refreshVersion,
    );
  try {
    // 今日视图在未拿到同步结果时直接取全量数据，避免先渲染本地数据再补钉钉数据的闪烁。
    const fullInPlace =
      state.view === 'today' && !syncedFlows && !syncedNative;
    const [status, tasks, today] = await Promise.all([
      call<StatusPayload>('status'),
      call<TasksPayload>('tasks.list', { status: 'all', limit: 200 }),
      call<TodayPayload>('today', fullInPlace ? {} : { localOnly: true }),
    ]);
    if (version !== refreshVersion) return;
    applyTasks(tasks);
    if (!fullInPlace) {
      today.brief.flows =
        status.dingtalk?.message === reauthorizationRequired
          ? { pending: [], followUp: [], warning: reauthorizationRequired }
          : syncedFlows;
      // 只使用本次同步的结果。组织和员工的显示名称可能相同。
      today.brief.native = status.dingtalk?.authorized
        ? syncedNative
        : {
            items: [],
            warning: status.dingtalk?.message || '请在流程总览连接钉钉',
          };
    }
    state.status = status;
    state.brief = today.brief;
    state.notes = today.notes ?? [];
    state.noteMarkdown = '';
    renderAll();
    if (fullInPlace || syncedFlows || state.view !== 'today') return;
    const full = await call<TodayPayload>('today');
    if (version !== refreshVersion) return;
    state.brief = full.brief;
    checkNativeDetail(full.brief.native);
    if (
      full.brief.flows?.warning === reauthorizationRequired &&
      state.status?.dingtalk
    ) {
      Object.assign(state.status.dingtalk, {
        authorized: false,
        profile: '',
        message: reauthorizationRequired,
      });
    }
    if (state.view === 'today') renderAll();
  } catch (error) {
    if (version !== refreshVersion) return;
    const message = error instanceof Error ? error.message : String(error);
    if (state.brief) {
      state.brief.flows = { pending: [], followUp: [], warning: message };
      state.brief.native = { items: [], warning: message };
      checkNativeDetail();
      if (state.view === 'today') renderToday();
    }
    if (!quiet || state.loaded) toastMessage(message, 'err');
    else list.innerHTML = `<p class="empty">读取失败：${esc(message)}</p>`;
  }
}

async function syncNow(): Promise<void> {
  if (state.busy) return;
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
      result.native.warning ||
        `钉钉待办 ${result.native.counts ? totalTodos(result.native.counts) : result.native.items.length} 项（含关联审批）`,
      result.flows.warning || `待审批 ${result.flows.pending.length} 项`,
      result.calendar.ok
        ? `日程 ${result.calendar.events} 条`
        : result.calendar.error,
      result.errors[0] || `邮件新增 ${result.added} 项`,
    ];
    toastMessage(
      [...new Set(sources)].join(' · '),
      result.errors.length ||
        result.native.warning ||
        result.flows.warning ||
        !result.calendar.ok
        ? 'err'
        : 'ok',
    );
  } catch (error) {
    toastMessage(error instanceof Error ? error.message : String(error), 'err');
  } finally {
    state.busy = false;
    button.disabled = false;
    button.textContent = '同步';
  }
}

async function copyToday(): Promise<void> {
  try {
    const version = refreshVersion;
    const today = await call<TodayPayload>('today');
    if (version !== refreshVersion) return;
    const copied = await copyText(today.text);
    toastMessage(copied ? '今日清单已复制，可直接粘贴' : '已生成今日清单');
  } catch (error) {
    toastMessage(error instanceof Error ? error.message : String(error), 'err');
  }
}

async function sendToday(): Promise<void> {
  try {
    const result = await call<{ sent: boolean }>('brief.send', {});
    if (result.sent) toastMessage('已发到你的钉钉');
    else toastMessage('没发出去：检查钉钉授权与上方的错误信息', 'err');
  } catch (error) {
    toastMessage(error instanceof Error ? error.message : String(error), 'err');
  }
}

async function openApproval(ref: string, title: string) {
  try {
    const result = await bridge.command(
      'workspace',
      `${bridge.workspaceId}/resources`,
      'action',
      {
        action: 'open',
        node: { key: ref, type: 'item', title, meta: { ref } },
      },
    );
    if (!result.ok) throw new Error(result.error.message);
  } catch (error) {
    toastMessage(
      error instanceof Error ? error.message : '打开审批失败',
      'err',
    );
  }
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
    if (
      secret ||
      robot.enabled !== !!current?.workNotifyEnabled ||
      robot.appKey !== (current?.workNotifyAppKey ?? '') ||
      robot.dingRobotCode !== (current?.dingRobotCode ?? '') ||
      robot.agentId !== (current?.workNotifyAgentId ?? '') ||
      robot.link !== (current?.workNotifyLink ?? '')
    ) {
      await call('notify.configure', {
        ...robot,
        profile: patch.attendeeNotifyProfile,
      });
      must<HTMLInputElement>('config-wn-secret').value = '';
    }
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
async function openOriginal(): Promise<void> {
  const task = state.tasks.find((item) => item.id === state.selectedId);
  const ref = task?.externalRef ?? '';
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
          title: task?.subject || task?.title || '邮件',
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
  const title = button.querySelector('.task-title')?.textContent || '钉钉待办';
  try {
    const result = await call<{
      url?: string;
      approvalRef?: string;
      description?: string;
    }>('openNativeTodo', { key: button.dataset.native });
    if (version !== refreshVersion || !button.isConnected) {
      if (button.isConnected)
        toastMessage('待办列表已更新，请重新选择。', 'err');
      return;
    }
    if (result.approvalRef) await openApproval(result.approvalRef, title);
    else if (result.url) {
      const opened = await bridge.command('shell', 'native', 'openExternal', {
        url: result.url,
      });
      if (!opened.ok) throw new Error('请在当前组织的钉钉待办中打开原单。');
    } else
      showNativeDetail(button.dataset.native!, title, result.description ?? '');
  } catch (error) {
    if (version !== refreshVersion) return;
    toastMessage(
      error instanceof Error ? error.message : '请刷新后重试',
      'err',
    );
    void refresh();
  } finally {
    button.disabled = false;
  }
}

function bindEvents(): void {
  document.addEventListener('click', (event) => {
    const remove = (event.target as HTMLElement).closest<HTMLButtonElement>(
      '[data-native-delete]',
    );
    if (nativePage && remove?.dataset.nativeDelete) {
      void confirmNativeDelete(
        remove.dataset.nativeDelete,
        call,
        () => void refresh(),
      );
      return;
    }
    const native = (event.target as HTMLElement).closest<HTMLButtonElement>(
      '[data-native]',
    );
    if (native) {
      void openNative(native);
      return;
    }
    const reminder = (event.target as HTMLElement).closest<HTMLElement>(
      '[data-remind]',
    );
    if (reminder) {
      const row = state.brief?.flows?.followUp.find(
        (item) => item.ref === reminder.dataset.remind,
      );
      if (row)
        reviewDialog(
          document.body,
          'remind',
          row.title,
          (action, args) => call(action, { ...args, ref: row.ref }),
          () => void refresh(),
        );
      return;
    }
    const button = (event.target as HTMLElement).closest<HTMLElement>(
      '[data-oa]',
    );
    const ref = button?.dataset.oa;
    if (!ref) return;
    const title =
      filterTitle(ref) ||
      (ref === todosRef
        ? '钉钉原生待办'
        : ref === overviewRef
          ? '流程总览'
          : ref === pendingRef
            ? '待我审批'
            : button.querySelector('.task-title')?.textContent || '审批原单');
    void openApproval(ref, title);
  });
  document.addEventListener('visibilitychange', () => {
    if (
      !document.hidden &&
      (nativePage || state.view === 'today') &&
      !state.busy &&
      !document.querySelector(
        'dialog[open], [data-native]:disabled, #sync-button:disabled',
      )
    )
      void refresh();
  });
  if (nativePage) {
    must('sync-button').addEventListener('click', () => void refresh());
    window.setInterval(() => {
      if (
        !document.hidden &&
        !document.querySelector(
          '.native-delete[open], [data-native]:disabled, #sync-button:disabled',
        )
      )
        void refresh();
    }, 60_000);
    return;
  }
  must('sync-button').addEventListener('click', () => void syncNow());
  must('copy-today').addEventListener('click', () => void copyToday());
  must('send-today').addEventListener('click', () => void sendToday());

  for (const button of document.querySelectorAll<HTMLButtonElement>(
    '#views .view',
  )) {
    button.addEventListener('click', () => {
      state.view = (button.dataset.view as View) ?? 'today';
      state.selectedId = '';
      renderAll();
      if (state.view !== 'settings' || !state.status) void refresh();
    });
  }

  document.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (
      (event.key === 'Enter' || event.key === ' ') &&
      event.target instanceof HTMLElement &&
      event.target.matches('.task[data-id]')
    ) {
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
    const jump = target.closest<HTMLElement>('[data-view-link]');
    if (jump?.dataset.viewLink) {
      state.view = jump.dataset.viewLink as View;
      state.selectedId = '';
      renderAll();
      if (state.view !== 'settings' || !state.status) void refresh();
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
      const controls = detail.querySelectorAll<HTMLElement>(
        'button:enabled, select:enabled',
      );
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
    if (
      document.hidden ||
      state.busy ||
      state.view === 'settings' ||
      state.view === 'note' ||
      document.querySelector('[data-native]:disabled')
    )
      return;
    void refresh();
  }, 30_000);
}

async function boot(): Promise<void> {
  bindEvents();
  if (!nativePage) list.innerHTML = '<p class="empty">正在读取今日清单…</p>';
  try {
    if (bridge) {
      bridge.onUpdate?.((update) => {
        if (
          update.type !== 'event' ||
          update.domain !== 'dingtalk-oa' ||
          update.resource !== 'events'
        )
          return;
        if (
          ['accountChanging', 'nativeSwitching', 'nativeReset'].includes(
            update.event,
          )
        ) {
          toast.hidden = true;
          toast.textContent = '';
          checkNativeDetail();
          document
            .querySelector<HTMLDialogElement>('.review-dialog[open]')
            ?.close();
          refreshVersion++;
          if (nativePage) {
            nativePage.clear(
              update.event === 'nativeReset'
                ? reauthorizationRequired
                : '正在切换钉钉账号…',
            );
            return;
          }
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
          list.textContent =
            update.event === 'nativeReset'
              ? reauthorizationRequired
              : '正在切换钉钉账号…';
        } else if (
          update.event === 'accountChanged' ||
          update.event === 'nativeConnected'
        ) {
          void refresh();
        } else if (
          update.event === 'nativeTodosChanged' &&
          !document.querySelector('.native-delete[aria-busy="true"]') &&
          (nativePage || state.view === 'today')
        ) {
          void refresh();
        } else if (
          !nativePage &&
          ['changed', 'overviewChanged', 'synced'].includes(update.event) &&
          !state.busy &&
          state.view !== 'settings' &&
          state.view !== 'note'
        ) {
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
