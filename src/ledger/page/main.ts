/**
 * 日清工作台页面：今日清单、收件箱、会议、已完成与设置。
 *
 * 页面只通过 `window.workStudio.command` 调插件自己的命令与 settings；
 * 不直接访问宿主、也不内联脚本（CSP 无 unsafe-inline）。
 */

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
  dwsPath: string;
  workNotifyEnabled: boolean;
  workNotifyAppKey: string;
  workNotifyAppSecret: string;
  workNotifyAgentId: string;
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

interface DwsAuth {
  running: boolean;
  lines: string[];
  url: string;
  code: string;
  error: string;
}

interface DingTalkState {
  installed: boolean;
  authorized: boolean;
  profile: string;
  message: string;
  runtime: string;
  listenerReadyAt: string;
  listenerLastError: string;
  calendarLastAt: string;
  calendarLastError: string;
  calendarLastCount: string;
  auth: DwsAuth;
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
  meetings: TaskRow[];
  mentions: TaskRow[];
  tasks: TaskRow[];
  overdue: TaskRow[];
  done: TaskRow[];
}

interface TodayPayload {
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
  todayText: '',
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

function esc(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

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
  if (hours < 24) return `${hours} 小时 ${minutes % 60} 分后`;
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
  if (task.sourceType === 'dingtalk')
    return task.kind === 'meeting' ? '📅' : '💬';
  if (task.sourceType === 'manual') return '✍️';
  return task.kind === 'meeting' ? '📅' : '✉️';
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
  const todayMeetings = state.brief?.meetings.length ?? 0;
  const bucket: Record<View, number> = {
    today: todayMeetings,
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
    const count = button.querySelector<HTMLElement>('.count');
    if (count) count.textContent = bucket[view] > 0 ? String(bucket[view]) : '';
  }
  document.body.dataset.view = state.view;
}

function renderChips(): void {
  const counts = state.counts;
  const status = state.status;
  const dws = status?.dingtalk;
  const chipsHtml: string[] = [];
  chipsHtml.push(
    `<span class="chip">待办 <b>${(counts.open ?? 0) + (counts.doing ?? 0)}</b></span>`,
  );
  chipsHtml.push(
    `<span class="chip">会议 <b>${openMeetings().length}</b></span>`,
  );
  if (state.brief)
    chipsHtml.push(
      `<span class="chip">@我 <b>${state.brief.mentions.length}</b></span>`,
    );
  chipsHtml.push(
    `<span class="chip ${dws?.authorized ? 'ok' : 'warn'}"><i class="dot"></i>钉钉 ${
      dws?.authorized ? '已连接' : '未授权'
    }</span>`,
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
  const badge = `<span class="badge kind-${task.kind}">${esc(task.typeLabel || '待办')}</span>`;
  const source = `<span class="badge source-${task.sourceType}">${esc(task.sourceName || '邮件')}</span>`;
  const status =
    task.status !== 'open'
      ? `<span class="badge status-${task.status}">${esc(statusLabel(task.status))}</span>`
      : '';
  return `<article class="task ${meeting ? 'meeting' : ''} ${task.status === 'done' ? 'done' : ''} ${
    task.id === state.selectedId ? 'active' : ''
  } ${compact ? 'compact' : ''}" data-id="${esc(task.id)}" tabindex="0">
    <span class="priority ${task.priority}"></span>
    <div class="body">
      <div class="task-head">
        <span class="task-title">${sourceIcon(task)} ${esc(task.title)}</span>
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

function renderToday(): void {
  const brief = state.brief;
  if (!state.loaded) {
    list.innerHTML = '<p class="empty">正在读取今日清单…</p>';
    return;
  }
  if (!brief) {
    list.innerHTML =
      '<p class="empty">还没有今日清单，点右上角「同步」或先完成钉钉授权。</p>';
    return;
  }
  const parts: string[] = [];
  parts.push(
    `<div class="today-head"><div><p class="today-day">${esc(brief.day)}</p><h1 class="today-title">今日日清</h1></div>
     <div class="today-stats">
       <span><b>${brief.meetings.length}</b> 场会议</span>
       <span><b>${brief.mentions.length}</b> 条@我</span>
       <span><b>${brief.tasks.length}</b> 件待办</span>
       <span class="warn"><b>${brief.overdue.length}</b> 件逾期</span>
     </div></div>`,
  );
  if (brief.meetings.length > 0) {
    parts.push(sectionHead('今日日程', brief.meetings.length, '会前会提醒'));
    parts.push(
      `<div class="today-list">${brief.meetings.map((task) => taskCard(task)).join('')}</div>`,
    );
  }
  if (brief.overdue.length > 0) {
    parts.push(sectionHead('逾期待办', brief.overdue.length, '过了截止时间'));
    parts.push(
      `<div class="today-list">${brief.overdue.map((task) => taskCard(task)).join('')}</div>`,
    );
  }
  if (brief.mentions.length > 0) {
    parts.push(sectionHead('@我的消息', brief.mentions.length, '来自钉钉'));
    parts.push(
      `<div class="today-list">${brief.mentions.map((task) => taskCard(task)).join('')}</div>`,
    );
  }
  if (brief.tasks.length > 0) {
    parts.push(sectionHead('待办', brief.tasks.length, ''));
    parts.push(
      `<div class="today-list">${brief.tasks.map((task) => taskCard(task)).join('')}</div>`,
    );
  }
  if (brief.done.length > 0) {
    parts.push(sectionHead('今天已完成', brief.done.length, ''));
    parts.push(
      `<div class="today-list done-list">${brief.done.map((task) => taskCard(task, true)).join('')}</div>`,
    );
  }
  if (parts.length === 1) {
    parts.push(
      '<p class="empty">今天没有安排。点「收件箱」看看有什么新消息，或手动加一条待办。</p>',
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
        : '收件箱是空的。点「同步」从邮件里抽取，或授权钉钉接收@我消息。'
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
      authorized ? '' : '授权钉钉后会自动同步日程。'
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
  const auth = dws?.auth;
  const authBox = auth?.running
    ? `<div class="auth-box">
        <p class="auth-title">在钉钉里完成授权</p>
        <div class="auth-code-row"><code>${esc(auth.code || '等待授权码…')}</code>
          <button class="btn small" id="auth-copy-code" type="button">复制授权码</button></div>
        ${
          auth.url
            ? `<p class="auth-link"><a href="${esc(auth.url)}" target="_blank" rel="noreferrer">打开授权页面</a>
               <button class="btn small" id="auth-copy-link" type="button">复制链接</button></p>`
            : '<p class="muted">正在向钉钉申请授权码…</p>'
        }
        <p class="muted">完成授权后请回此页，状态会自动刷新。</p>
        <button class="btn" id="dws-cancel-login" type="button">取消授权</button>
      </div>`
    : '';

  list.innerHTML = `<div class="settings">
    <section class="settings-section">
      <h2 class="section-head">钉钉接入<span class="section-hint">一次授权，之后自动监听与同步日程</span></h2>
      <div class="dws-card ${dws?.authorized ? 'ok' : 'warn'}">
        <div class="dws-line"><i class="dot"></i><b>${dws?.authorized ? '已授权' : '未授权'}</b>
          <span class="muted">${esc(dws?.profile ? `账号 ${dws.profile}` : (dws?.message ?? ''))}</span></div>
        <div class="dws-line muted">运行时：${esc(dws?.runtime ? dws.runtime.split('/').slice(-1)[0] : '未找到')}
          · 消息监听：${esc(dws?.listenerReadyAt ? `运行中（${fmtShort(dws.listenerReadyAt)} 启动）` : dws?.listenerLastError || '未启动')}
          · 日程：${esc(dws?.calendarLastAt ? `${fmtShort(dws.calendarLastAt)} 同步${dws.calendarLastCount ? `，${dws.calendarLastCount} 条` : ''}` : dws?.calendarLastError || '未同步')}</div>
        <div class="dws-actions">
          <button class="btn primary" id="dws-login" type="button" ${auth?.running ? 'disabled' : ''}>
            ${dws?.authorized ? '重新授权' : '授权钉钉'}
          </button>
          <button class="btn" id="dws-sync" type="button" ${dws?.authorized ? '' : 'disabled'}>立即同步日程</button>
          <span class="muted">${esc(auth?.error ?? '')}</span>
        </div>
        ${authBox}
      </div>
      ${toggleField('config-dingtalk-listen', '监听@我的消息', '需要钉钉授权；只读消息，回复仍由助手完成', config.dingtalkListen)}
      ${toggleField('config-dingtalk-calendar', '自动同步日程', '从钉钉日历拉取未来一周的会议并提醒', config.dingtalkCalendar)}
      ${configField(
        '日程同步间隔（分钟）',
        `<input id="config-calendar-minutes" class="input narrow" type="number" min="5" max="240" value="${config.calendarMinutes}" />`,
        '5–240',
      )}
    </section>

    <section class="settings-section">
      <h2 class="section-head">每日日清与提醒<span class="section-hint">配置工作通知后优先走机器人，否则走钉钉待办/单聊</span></h2>
      ${toggleField('config-brief-enabled', '每日推送日清', '到点后把今日日程、@我、待办发给你自己', config.briefEnabled)}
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
        '用官方钉钉待办提醒除发起人外的参会人，到点由钉钉弹提醒',
        config.attendeeNotifyEnabled,
      )}
      ${configField(
        '通知提前（分钟）',
        `<input id="config-attendee-minutes" class="input narrow" type="number" min="1" max="60" value="${config.attendeeNotifyMinutes}" />`,
        '1–60；发起人和本人不重复建',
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
      <h2 class="section-head">钉钉工作通知<span class="section-hint">企业内部应用机器人，发给自己和参会人</span></h2>
      ${toggleField('config-wn-enabled', '启用工作通知', '开启后会前提醒与日清优先走「工作通知」，失败自动退回钉钉待办', config.workNotifyEnabled)}
      ${configField(
        'AppKey',
        `<input id="config-wn-appkey" class="input" type="text" value="${esc(config.workNotifyAppKey)}" placeholder="企业内部应用 AppKey" />`,
      )}
      ${configField(
        'AppSecret',
        `<input id="config-wn-secret" class="input" type="password" value="" autocomplete="off" placeholder="${config.workNotifyAppSecret ? '已保存（留空则不修改）' : '企业内部应用 AppSecret'}" />`,
        '只保存在本机插件数据目录，不会写进任务库',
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
      ${configField(
        'dws 路径（可选）',
        `<input id="config-dws-path" class="input" type="text" value="${esc(config.dwsPath)}" placeholder="留空使用插件自带的 dws" />`,
        '开发调试用，留空即可',
      )}
      <div class="config-actions">
        <button class="btn primary" id="config-save" type="button">保存设置</button>
        <span id="config-error" class="error" hidden></span>
      </div>
      <p class="muted">邮件内容不落在本插件里：列表只保存任务摘要，原文通过宿主资源面按需读取。</p>
    </section>
  </div>`;
}

function closeDetail(): void {
  detailMask.hidden = true;
  detail.innerHTML = '';
}

function renderDetail(view: TaskRow): void {
  detailMask.hidden = false;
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
        <p class="detail-kicker">${sourceText} · ${esc(view.typeLabel)}</p>
        <h2 class="detail-title">${esc(view.title)}</h2>
        <div class="detail-badges">
          <span class="badge kind-${view.kind}">${esc(view.typeLabel)}</span>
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
  const payload = await call<{ date: string; markdown: string }>(
    'note.today',
    {},
  );
  state.noteDate = payload.date;
  state.noteMarkdown = payload.markdown;
}

function renderNote(): void {
  void (async () => {
    try {
      await loadNote();
    } catch (error) {
      list.innerHTML = `<p class="empty">读取便签失败：${esc(
        error instanceof Error ? error.message : String(error),
      )}</p>`;
      return;
    }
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
        <input class="note-input" id="note-input" placeholder="加一条便签，回车保存" />
        <button class="btn small primary" id="note-add" type="button">添加</button>
        <button class="btn small" id="note-refresh" type="button">重新生成</button>
      </div>
      <p class="note-hint">db 是真相源，便签是 ${esc(
        state.noteDate,
      )}.md 的投影；任务勾选回写 db，手动加的行只留在这份便签里。</p>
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
    renderNote();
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
  const now = new Date();
  const hm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  if (state.view === 'settings') {
    subtitle.textContent =
      state.status?.email.state === 'missing'
        ? '邮件插件未启用，可在设置里查看数据源状态'
        : '数据源：邮件、钉钉';
  } else if (state.view === 'note') {
    subtitle.textContent = '写下今天的手记，勾选即回写任务';
  } else {
    subtitle.textContent = `更新于 ${hm} · ${
      state.status?.dingtalk?.authorized ? '钉钉已连接' : '钉钉待授权'
    }`;
  }
}

/* ---------- 加载 ---------- */

async function loadTasks(): Promise<void> {
  const payload = await call<TasksPayload>('tasks.list', {
    status: 'all',
    limit: 300,
  });
  state.tasks = payload.tasks;
  state.counts = payload.counts as Record<string, number>;
  state.lastSyncAt = payload.lastSyncAt;
  if (
    state.selectedId &&
    !state.tasks.some((task) => task.id === state.selectedId)
  ) {
    state.selectedId = '';
  }
  state.loaded = true;
}

async function loadToday(): Promise<void> {
  const payload = await call<TodayPayload>('today', {});
  state.brief = payload.brief;
  state.todayText = payload.text;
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

async function refresh(quiet = true): Promise<void> {
  try {
    await Promise.all([loadStatus(), loadTasks(), loadToday()]);
    renderAll();
  } catch (error) {
    if (!quiet)
      toastMessage(
        error instanceof Error ? error.message : String(error),
        'err',
      );
    else {
      list.innerHTML = `<p class="empty">读取失败：${esc(
        error instanceof Error ? error.message : String(error),
      )}</p>`;
    }
  }
}

/* ---------- 操作 ---------- */

async function syncNow(): Promise<void> {
  if (state.busy) return;
  state.busy = true;
  const button = must<HTMLButtonElement>('sync-button');
  button.disabled = true;
  button.textContent = '同步中…';
  try {
    const result = await call<{
      added: number;
      scanned: number;
      errors: string[];
    }>('sync', {});
    await refresh();
    toastMessage(
      result.errors.length > 0
        ? `同步完成，新增 ${result.added} 条；${result.errors[0]}`
        : result.added > 0
          ? `同步完成，新增 ${result.added} 条`
          : `同步完成，没有新内容（扫描 ${result.scanned} 封）`,
      result.errors.length > 0 ? 'err' : 'ok',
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
    await loadToday();
    const copied = await copyText(state.todayText);
    toastMessage(copied ? '今日清单已复制，可直接粘贴' : '已生成今日清单');
  } catch (error) {
    toastMessage(error instanceof Error ? error.message : String(error), 'err');
  }
}

async function sendToday(): Promise<void> {
  try {
    const result = await call<{ sent: boolean }>('brief.send', {});
    if (result.sent) toastMessage('已发到你的钉钉单聊');
    else toastMessage('没发出去：检查钉钉授权与上方的错误信息', 'err');
  } catch (error) {
    toastMessage(error instanceof Error ? error.message : String(error), 'err');
  }
}

async function startLogin(): Promise<void> {
  try {
    await call('dws.login', {});
    await loadStatus();
    renderAll();
    toastMessage('请按页面提示在钉钉完成授权');
  } catch (error) {
    toastMessage(error instanceof Error ? error.message : String(error), 'err');
  }
}

async function cancelLogin(): Promise<void> {
  try {
    await call('dws.cancelLogin', {});
    await loadStatus();
    renderAll();
  } catch (error) {
    toastMessage(error instanceof Error ? error.message : String(error), 'err');
  }
}

async function syncCalendar(): Promise<void> {
  try {
    const result = await call<{
      ok: boolean;
      added: number;
      updated: number;
      error: string;
    }>('dws.sync', {});
    await refresh();
    toastMessage(
      result.ok
        ? `日程已同步：新增 ${result.added} 条`
        : `同步失败：${result.error}`,
      result.ok ? 'ok' : 'err',
    );
  } catch (error) {
    toastMessage(error instanceof Error ? error.message : String(error), 'err');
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
    dingtalkListen: must<HTMLInputElement>('config-dingtalk-listen').checked,
    dingtalkCalendar: must<HTMLInputElement>('config-dingtalk-calendar')
      .checked,
    briefEnabled: must<HTMLInputElement>('config-brief-enabled').checked,
    dwsPath: must<HTMLInputElement>('config-dws-path').value.trim(),
    workNotifyEnabled: must<HTMLInputElement>('config-wn-enabled').checked,
    workNotifyAppKey: must<HTMLInputElement>('config-wn-appkey').value.trim(),
    workNotifyAgentId: must<HTMLInputElement>('config-wn-agentid').value.trim(),
    workNotifyLink: must<HTMLInputElement>('config-wn-link').value.trim(),
    labels,
  };
  const secret = must<HTMLInputElement>('config-wn-secret').value.trim();
  if (secret) patch.workNotifyAppSecret = secret;
  const currentSecret = state.status?.config?.workNotifyAppSecret ?? '';
  if (
    patch.workNotifyEnabled === true &&
    (!String(patch.workNotifyAppKey ?? '').trim() ||
      !String(patch.workNotifyAgentId ?? '').trim() ||
      (!secret && !currentSecret))
  ) {
    if (error) {
      error.textContent = '启用工作通知需要填写 AppKey、AppSecret、AgentId';
      error.hidden = false;
    }
    return;
  }
  try {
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

function bindEvents(): void {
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
      void (async () => {
        try {
          await Promise.all([loadTasks(), loadToday()]);
          renderAll();
        } catch (error) {
          toastMessage(
            error instanceof Error ? error.message : String(error),
            'err',
          );
        }
      })();
    });
  }

  document.addEventListener('keydown', (event) => {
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
    const authCopyCode = target.closest<HTMLElement>('#auth-copy-code');
    if (authCopyCode) {
      const code = state.status?.dingtalk?.auth.code ?? '';
      void copyText(code).then(() => toastMessage('授权码已复制'));
      return;
    }
    const authCopyLink = target.closest<HTMLElement>('#auth-copy-link');
    if (authCopyLink) {
      const url = state.status?.dingtalk?.auth.url ?? '';
      void copyText(url).then(() => toastMessage('授权链接已复制'));
      return;
    }
    if (target.closest('#dws-login')) {
      void startLogin();
      return;
    }
    if (target.closest('#dws-cancel-login')) {
      void cancelLogin();
      return;
    }
    if (target.closest('#dws-sync')) {
      void syncCalendar();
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
      const task =
        state.tasks.find((item) => item.id === state.selectedId) ?? null;
      renderAll();
      if (task) renderDetail(task);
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
    if (event.key === 'Escape' && !detailMask.hidden) closeDetail();
  });

  detail.addEventListener('change', (event) => {
    const target = event.target as HTMLElement;
    if (target.id === 'detail-type')
      void setType((target as HTMLSelectElement).value);
  });

  // 授权期间轮询状态，直到用户完成或取消。
  window.setInterval(() => {
    if (!state.status?.dingtalk?.auth.running) return;
    void (async () => {
      await loadStatus();
      renderAll();
    })();
  }, 3000);

  // 列表刷新：30 秒一次，避免与后台同步互相等待。
  window.setInterval(() => {
    if (document.hidden) return;
    void (async () => {
      try {
        await Promise.all([loadTasks(), loadToday(), loadStatus()]);
        renderAll();
      } catch {
        /* 轮询失败静默，保留上一屏 */
      }
    })();
  }, 30_000);
}

async function boot(): Promise<void> {
  bindEvents();
  list.innerHTML = '<p class="empty">正在读取今日清单…</p>';
  try {
    await refresh(false);
    if (bridge) {
      void bridge.subscribe('dingtalk-oa', 'events').catch(() => undefined);
      bridge.onUpdate?.((update) => {
        if (update.type === 'event' || update.type === 'snapshot') {
          void (async () => {
            await refresh();
          })();
        }
      });
    }
  } catch (error) {
    list.innerHTML = `<p class="empty">读取失败：${esc(
      error instanceof Error ? error.message : String(error),
    )}</p>`;
  }
}

void boot();
