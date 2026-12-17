import '@work-studio/sdk/global';
import { copiedRef, domain, overviewRef, pendingRef, relatedRef, reviewRef, submittedRef } from './approval.js';
import type { DingTalkProfile, LoginState } from './dws.js';
import type { ApprovalHistory } from './approval-history.js';
import type { Field, Pending } from './live-data.js';
import type { ReviewReport, ReviewRow } from './review.js';
import { batchPrefix, type BatchView } from './batch-contract.js';
import { renderBatch } from './batch-page.js';
import { columnName } from './attachment-sheet.js';
import { parseAttachmentPosition, splitAttachmentView, type AttachmentPosition } from './attachment-position.js';
import { overviewRecordsView } from './overview-contract.js';
import { approvalReadDenied, approvalReadUnconfirmed, needsDingTalkReauthorization, reauthorizationRequired } from './dingtalk-read-status.js';
import { displayTimeZone } from './display-time.js';

type PendingItem = Pending & { ref: string };
type Document = { returned?: { taskId: string; reason: string; at?: number }; type: 'document'; title: string; status: string; fields: Field[] };
type FileItem = { type: 'file'; locator: string; name: string; size?: number };
type ApprovalList = { type: 'list'; items: PendingItem[]; page: number; query: string; hasMore: boolean };
type FilePayload = { name: string; length: number; mime: string; attachmentSecret: string };

const bridge = window.workStudio;
const params = new URLSearchParams(location.search);
const viewResource = splitAttachmentView(params.get('ref') || pendingRef);
let ref = viewResource.ref;
const locator = params.get('locator') ?? viewResource.locator ?? null;
const target = document.querySelector<HTMLElement>('#approval')!;
const status = document.querySelector<HTMLElement>('#page-status')!;
let authorizationTimer: number | undefined;
let filterTimer: number | undefined;
let stopApprovalUpdates: (() => void) | undefined;
let accountButton: HTMLButtonElement | undefined;
let refreshPendingPage: (() => void) | undefined;
type View = 'pending' | 'submitted' | 'copied' | 'document';
let afterRender: ((view: View, mount: HTMLElement) => Promise<void>) | undefined;
let batchEnabled = false;
let renderSpecial: ((ref: string, target: HTMLElement) => Promise<boolean>) | undefined;
let workspace: {
  navigate(ref: string): void;
  render(ref: string, target: HTMLElement): Promise<boolean>;
  progress(target: HTMLElement): void;
} | undefined;

export function node<K extends keyof HTMLElementTagNameMap>(tag: K, value?: string, style?: string): HTMLElementTagNameMap[K] {
  const item = document.createElement(tag);
  if (value !== undefined) item.textContent = value;
  if (style) item.className = style;
  return item;
}

export async function call<T>(action: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await bridge.command<T>(domain, domain, action, { ref, ...args });
  if (!result.ok) throw new Error(result.error.message);
  return result.data;
}

function fail(error: unknown): void {
  if (showDingTalkReauthorization(error)) return;
  const message = error instanceof Error ? error.message : '读取失败。';
  if (message === approvalReadDenied || message === approvalReadUnconfirmed) target.replaceChildren();
  status.textContent = message;
}

export function showDingTalkReauthorization(error: unknown): boolean {
  if (!needsDingTalkReauthorization(error)) return false;
  window.clearTimeout(filterTimer);
  status.textContent = '';
  const panel = node('section', undefined, 'oa-reauth');
  const controls = node('div', undefined, 'actions');
  controls.append(button('重新授权当前账号', reauthorizeCurrent, 'primary'), button('切换钉钉账号', showAccountDialog));
  panel.append(node('h1', '钉钉授权需要更新'), node('p', reauthorizationRequired, 'muted'), controls);
  target.replaceChildren(panel);
  return true;
}

export function button(label: string, action: () => Promise<void>, style?: string): HTMLButtonElement {
  const control = node('button', label, style);
  control.type = 'button';
  control.addEventListener('click', async () => {
    if (control.disabled) return;
    control.disabled = true;
    status.textContent = '';
    try { await action(); } catch (error) { fail(error); }
    finally { control.disabled = false; }
  });
  return control;
}

function renderActions(view: View, container = target): void {
  if (!afterRender) return;
  const mount = node('div');
  container.append(mount);
  void afterRender(view, mount).catch(fail);
}

async function showConnection(state: LoginState): Promise<void> {
  window.clearTimeout(authorizationTimer);
  status.textContent = '';
  if (state.type === 'ready') {
    if (await workspace?.render(ref, target)) {
      status.textContent = '';
      return;
    }
    await showList();
    return;
  }

  if (state.type === 'mismatch' && state.profile && state.authorizedProfile) {
    const authorized = state.authorizedProfile;
    const differentOrganization = state.profile.corpName !== authorized.corpName;
    const current = [state.profile.userName, differentOrganization ? state.profile.corpName : ''].filter(Boolean).join(' · ') || '当前账号';
    const scanned = [authorized.userName, differentOrganization ? authorized.corpName : ''].filter(Boolean).join(' · ') || '刚才扫码的账号';
    const panel = node('section', undefined, 'oa-reauth');
    const controls = node('div', undefined, 'actions');
    controls.append(button('继续授权' + current, reauthorizeCurrent, 'primary'), button('切换到' + scanned, async () => {
      await call('switchProfile', { profile: authorized.profile });
    }));
    panel.append(node('h1', '扫码账号与当前账号不同'),
      node('p', '当前使用 ' + current + '，刚才授权的是 ' + scanned + '。请选择要使用的钉钉账号。', 'muted'), controls);
    target.replaceChildren(panel);
    return;
  }

  const header = node('h1', '连接钉钉');
  const guidance = node('p', state.message ?? (state.type === 'waiting'
    ? (state.profile?.userName ? '请用「' + state.profile.userName + '」扫码，并选择' + (state.profile.corpName ? '「' + state.profile.corpName + '」。' : '原来的组织。') : '在钉钉授权页选择要读取的组织。')
    : '授权后可读取本人待办和选中单据的附件。'), 'muted');
  const controls = node('div', undefined, 'actions');
  if (state.authorizationUrl) controls.append(button('打开钉钉授权页', async () => {
    const result = await bridge.command('shell', 'native', 'openExternal', { url: state.authorizationUrl });
    if (!result.ok) throw new Error(result.error.message);
  }, 'primary'));
  else if (state.type !== 'waiting') controls.append(button('获取授权链接', async () => {
    await showConnection(await call<LoginState>('authorize', state.profile ? { current: true } : {}));
  }, 'primary'));
  target.replaceChildren(header, guidance, controls);

  if (state.type === 'waiting') {
    authorizationTimer = window.setTimeout(() => {
      void call<LoginState>('connection').then(showConnection).catch(fail);
    }, 1200);
  }
}

async function reauthorizeCurrent() {
  await showConnection(await call<LoginState>('authorize', { current: true }));
}

async function showAccountDialog(): Promise<void> {
  const [state, profiles] = await Promise.all([call<LoginState>('connection'), call<DingTalkProfile[]>('profiles')]);
  const dialog = node('dialog');
  const accounts = node('div', undefined, 'draft-form');
  for (const profile of profiles) {
    const selected = state.profile?.profile === profile.profile;
    const control = button([profile.userName, profile.corpName, selected ? '当前账号' : ''].filter(Boolean).join(' · '), async () => {
      await call('switchProfile', { profile: profile.profile });
    });
    control.disabled = selected;
    accounts.append(control);
  }
  dialog.append(node('h2', '切换钉钉账号'), accounts);
  if (state.profile) dialog.append(button('重新授权当前账号', async () => {
    dialog.close();
    await reauthorizeCurrent();
  }));
  dialog.append(button('授权其他钉钉账号', async () => {
    await call<LoginState>('authorize');
  }), button('关闭', async () => { dialog.close(); }));
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  target.append(dialog);
  dialog.showModal();
}

function openRow(title: string, rowRef: string) {
  return button(title, () => openResource({ title, ref: rowRef }), 'folder-row');
}

export async function openResource(item: { ref: string; title: string }): Promise<void> {
  const result = await bridge.command('workspace', bridge.workspaceId + '/resources', 'action', {
    action: 'open', node: { key: item.ref, type: 'item', title: item.title, meta: { ref: item.ref } },
  });
  if (!result.ok) throw new Error(result.error.message);
}

const listDate = new Intl.DateTimeFormat('zh-CN', {
  timeZone: displayTimeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});

function renderListRow(entry: PendingItem): HTMLButtonElement {
  const row = openRow(entry.title, entry.ref);
  const label = node('span', undefined, 'inbox-label');
  const fields = entry.summaryFields ?? [];
  const useful = (pattern: RegExp) => fields.find(({ label }) => pattern.test(label));
  const start = useful(/^(开始时间|开始日期|出发时间)$/);
  const end = useful(/^(结束时间|结束日期|返回时间)$/);
  const period = start && end ? `${start.value} 至 ${end.value}` : start?.value ?? end?.value;
  const name = useful(/^(项目名称|申请内容|申请事项|出差地点|目的地)$/);
  const title = name?.value ?? period ??
    (entry.applicant && entry.title.startsWith(entry.applicant + '提交的')
      ? entry.title.slice(entry.applicant.length + 3) : entry.title);
  const heading = node('strong', title.trim().slice(0, 110), 'inbox-title-text');
  label.append(heading);
  const candidates = [
    useful(/^(发起部门|申请部门|所属部门)$/), useful(/^(时长|加班时长|请假时长|天数)$/),
    useful(/^(报销金额|申请金额|金额|总金额)$/), useful(/^(请假类型|加班类型)$/),
    useful(/^(加班原因|请假事由|出差事由|事由|申请原因|项目概述|审批详情)$/),
    ...fields,
  ];
  const seenFields = new Set(name ? [name.label] : [start?.label, end?.label]);
  const keyFields: string[] = [];
  for (const field of candidates) {
    if (!field || seenFields.has(field.label) || field.value === title || /附件|链接|网址/.test(field.label)) continue;
    seenFields.add(field.label);
    const text = /^(发起部门|申请部门|所属部门)$/.test(field.label) ? field.value : `${field.label} ${field.value}`;
    keyFields.push(text.replace(/\s+/g, ' ').slice(0, 74));
    if (keyFields.length === 2) break;
  }
  const metadata = ref === submittedRef || !entry.applicant ? keyFields : [entry.applicant, ...keyFields];
  if (metadata.length) label.append(node('span', metadata.join(' · '), 'muted inbox-subtitle'));
  const aside = node('span', undefined, 'inbox-meta');
  if (entry.createdAt) {
    const time = node('time', listDate.format(entry.createdAt));
    time.dateTime = new Date(entry.createdAt).toISOString();
    aside.append(time);
  }
  const age = entry.createdAt ? Math.floor((Date.now() - entry.createdAt) / 86_400_000) : 0;
  if (ref === pendingRef && age >= 10) aside.append(node('span', '已待 ' + age + ' 天', 'evidence-chip is-attention'));
  if (ref !== pendingRef && entry.status) aside.append(node('span', approvalStatus(entry.status), 'evidence-chip'));
  const arrow = node('span', '›', 'inbox-arrow');
  arrow.setAttribute('aria-hidden', 'true');
  row.replaceChildren(label, aside, arrow);
  row.setAttribute('aria-label', entry.title);
  return row;
}

function renderGroupedRows(list: HTMLElement, entries: PendingItem[], expanded: Set<string>, collapsed: Set<string>): void {
  const groups = new Map<string, PendingItem[]>();
  const sorted = [...entries].sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0));
  for (const entry of sorted) {
    const name = entry.template || '其他审批';
    let rows = groups.get(name);
    if (!rows) groups.set(name, rows = []);
    rows.push(entry);
  }
  list.replaceChildren(...[...groups].map(([name, rows]) => {
    const section = node('details', undefined, 'inbox-group');
    section.open = !collapsed.has(name);
    section.addEventListener('toggle', () => { if (section.open) collapsed.delete(name); else collapsed.add(name); });
    const heading = node('summary');
    heading.append(node('span', name, 'inbox-group-title'), node('span', `${rows.length} 张`, 'inbox-group-count'));
    const content = node('div', undefined, 'inbox-group-rows');
    section.append(heading, content);
    const limit = 3;
    const more = node('button', undefined, 'inbox-more');
    more.type = 'button';
    function render() {
      const all = expanded.has(name);
      content.replaceChildren(...rows.slice(0, all ? rows.length : limit).map(renderListRow));
      more.textContent = all ? '收起其余记录' : `查看剩余 ${rows.length - limit} 张`;
      more.setAttribute('aria-expanded', String(all));
    }
    if (rows.length > limit) {
      more.addEventListener('click', () => {
        if (expanded.has(name)) expanded.delete(name); else expanded.add(name);
        render();
      });
      section.append(more);
    }
    render();
    return section;
  }));
}

export async function showList(mount = target, listRef = ref): Promise<void> {
  const submitted = listRef === submittedRef;
  const copied = listRef === copiedRef;
  const grouped = listRef === pendingRef || submitted;
  const embedded = mount !== target;
  const listStatus = embedded ? node('p', undefined, 'muted oa-notice') : status;
  listStatus.setAttribute('role', 'status');
  const filter = node('input');
  filter.type = 'search';
  filter.placeholder = '搜索审批标题或粘贴钉钉审批链接';
  filter.setAttribute('aria-label', '审批关键词');
  filter.className = 'approval-search';
  const list = node('div', undefined, grouped ? 'folder-list approval-inbox is-grouped' : 'folder-list approval-inbox');
  const expanded = new Set<string>();
  const collapsed = new Set<string>();
  const pageLabel = node('span', undefined, 'muted');
  let current: ApprovalList | undefined;
  let requested = { keyword: '', page: 1 };
  let request = 0;
  const count = node('span', undefined, 'muted inbox-subtitle');
  const query = async (keyword: string, page: number) => {
    if (embedded && !mount.isConnected) return;
    requested = { keyword, page };
    const id = ++request;
    listStatus.textContent = '正在加载…';
    list.setAttribute('aria-busy', 'true');
    previous.disabled = next.disabled = true;
    retry.hidden = true;
    let finished = false;
    let showingRecent = false;
    if (submitted && !current && !keyword) {
      // Large histories can take several requests before the full grouping is ready.
      void call<ApprovalList>('refreshList', { ref: listRef, page: 1 }).then((recent) => {
        if (finished || id !== request || !recent.items.length) return;
        showingRecent = true;
        renderGroupedRows(list, recent.items, expanded, collapsed);
        count.textContent = '近期 ' + recent.items.length + ' 张';
        listStatus.textContent = '正在读取完整的发起记录…';
      }).catch(() => {});
    }
    try {
      const result = await call<ApprovalList>(grouped ? 'groupedList' : 'refreshList', { ref: listRef, query: keyword, page });
      if (id !== request || (embedded && !list.isConnected)) return;
      if (listRef === pendingRef && result.page > 1 && !result.items.length && !result.hasMore) {
        await query(keyword, 1);
        return;
      }
      current = result;
      if (grouped) renderGroupedRows(list, result.items, expanded, collapsed);
      else list.replaceChildren(...result.items.map(renderListRow));
      count.textContent = result.hasMore || result.page > 1
        ? '本页 ' + result.items.length + ' 张' : result.items.length + ' 张';
      if (!result.items.length) list.append(node('p', '没有符合条件的记录。', 'muted'));
      pageLabel.textContent = !grouped && (result.hasMore || result.page > 1) ? '第 ' + result.page + ' 页' : '';
      previous.hidden = result.page <= 1;
      next.hidden = !result.hasMore;
      listStatus.textContent = '';
    } catch (error) {
      if (id !== request || (embedded && !list.isConnected)) return;
      if (showDingTalkReauthorization(error)) return;
      listStatus.textContent = showingRecent ? '已显示近期记录。完整列表读取失败，可以重试。'
        : error instanceof Error ? error.message : '读取失败。';
      retry.onclick = () => { void query(keyword, page); };
      retry.hidden = false;
    } finally {
      finished = true;
      if (id === request) {
        previous.disabled = next.disabled = false;
        list.setAttribute('aria-busy', 'false');
      }
    }
  };
  const previous = node('button', '上一页');
  const next = node('button', '下一页');
  previous.type = next.type = 'button';
  previous.onclick = () => { if (current) void query(current.query, current.page - 1); };
  next.onclick = () => { if (current) void query(current.query, current.page + 1); };
  const retry = node('button', '重试');
  retry.type = 'button';
  previous.hidden = next.hidden = retry.hidden = true;
  const footer = node('div', undefined, 'actions');
  footer.append(pageLabel, previous, next, retry);
  filter.addEventListener('input', (event) => {
    if (event instanceof InputEvent && event.isComposing) return;
    window.clearTimeout(filterTimer);
    const isLink = /^https?:\/\//i.test(filter.value.trim());
    openLink.hidden = !isLink;
    if (!isLink) filterTimer = window.setTimeout(() => { void query(filter.value, 1); }, 300);
  });
  const openLink = button('打开钉钉原单', async () => {
    await openResource(await call('resolveApprovalLink', { url: filter.value }));
  });
  openLink.hidden = true;
  const header = node('header', undefined, grouped ? 'inbox-toolbar' : 'list-heading');
  const heading = node('div', undefined, 'inbox-heading');
  heading.append(node('h1', submitted ? '我发起的' : copied ? '抄送给我' : '待我审批'), count);
  header.append(heading);
  if (grouped) {
    const search = node('div', undefined, 'inbox-search-tools');
    search.append(filter, openLink);
    header.append(search);
    renderActions(submitted ? 'submitted' : 'pending', header);
    mount.replaceChildren(header, list, footer);
  } else if (embedded) {
    const controls = node('div', undefined, 'flow-copied-search');
    controls.append(filter, openLink);
    mount.replaceChildren(controls, listStatus, list, footer);
  } else {
    mount.replaceChildren(header, filter, openLink, list, footer);
    renderActions('copied');
  }
  refreshPendingPage = listRef === pendingRef ? () => {
    window.clearTimeout(filterTimer);
    const keyword = openLink.hidden ? filter.value.trim() : requested.keyword;
    void query(keyword, keyword === requested.keyword ? requested.page : 1);
  } : undefined;
  await query('', 1);
}

function appendFields(container: HTMLElement, fields: Field[], compact = false): void {
  let list: HTMLDListElement | undefined;
  for (const field of fields) {
    if (field.rows?.length && !compact) {
      list = undefined;
      const group = node('div', undefined, 'approval-table');
      group.append(node('h2', field.label + ' · ' + field.value));
      const cards = node('ol');
      for (const [index, cells] of field.rows.entries()) {
        const card = node('li');
        card.append(node('strong', '第 ' + (index + 1) + ' 行'));
        if (cells.length) appendFields(card, cells);
        else card.append(node('p', '此行未提供可显示的字段。', 'muted'));
        cards.append(card);
      }
      group.append(cards);
      container.append(group);
      continue;
    }
    if (!list) { list = node('dl'); container.append(list); }
    const row = node('div');
    row.append(node('dt', field.label), node('dd', field.value, field.incomplete ? 'approval-incomplete' : ''));
    list.append(row);
  }
}

const historyTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: displayTimeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

function historyPanels() {
  const timeline = node('div', undefined, 'approval-panel');
  const comments = node('div', undefined, 'approval-panel');
  let loading = false;
  let loaded = false;

  function show(panel: HTMLElement, data: ApprovalHistory) {
    const notes = panel === comments;
    const items = notes ? data.items.filter(item => item.comment || item.note) : data.items;
    const head = node('div', undefined, 'approval-history-head');
    head.append(node('strong', (notes ? '评论与审批意见' : '流转记录') + ' · ' + items.length),
      button('刷新记录', load));
    panel.replaceChildren(head);
    if (data.warning) panel.append(node('p', data.warning, 'approval-incomplete'));
    if (!items.length) {
      panel.append(node('p', notes ? '暂无可显示的评论或审批意见。' : '暂无可显示的流转记录。', 'muted'));
      return;
    }
    const list = node('ol', undefined, 'approval-history');
    for (const item of items) {
      const row = node('li', undefined, item.active ? 'current' : item.comment ? 'comment' : '');
      const title = node('div', undefined, 'history-line');
      title.append(node('strong', item.actor), node('span', item.label),
        node('time', item.at ? historyTime.format(item.at) : '时间未提供', 'muted'));
      row.append(title);
      if (item.node) row.append(node('p', item.node, 'muted'));
      if (item.recipients.length) row.append(node('p', '涉及人员 · ' + item.recipients.join('、')));
      if (item.note) row.append(node('p', item.note, 'history-note'));
      if (item.files.length) row.append(node('p', '附件 · ' + item.files.join('、'), 'muted'));
      list.append(row);
    }
    panel.append(list);
  }

  async function load() {
    if (loading) return;
    loading = true;
    loaded = false;
    const panels = [timeline, comments];
    for (const panel of panels) panel.replaceChildren(node('p', '正在核对原单和流转记录…', 'muted'));
    try {
      const result = await call<ApprovalHistory>('approvalHistory');
      if (!timeline.isConnected) return;
      for (const panel of panels) show(panel, result);
      loaded = true;
    } catch (error) {
      if (!timeline.isConnected) return;
      if (needsDingTalkReauthorization(error) || (error instanceof Error &&
         [approvalReadDenied, approvalReadUnconfirmed].includes(error.message))) { fail(error); return; }
      for (const panel of panels) panel.replaceChildren(node('p', error instanceof Error ? error.message : '读取记录失败。'),
        button('重试', load));
    } finally { loading = false; }
  }

  return { timeline, comments, activate(panel: HTMLElement) {
    if (!loaded && (panel === timeline || panel === comments)) void load();
  } };
}

function renderFile(file: FileItem, position?: AttachmentPosition): HTMLDetailsElement {
  const details = node('details');
  details.dataset.locator = file.locator;
  const heading = node('summary');
  heading.append(node('span', file.name));
  if (position) {
    const location = position.page ? '第 ' + position.page + ' 页'
      : position.row && position.column ? columnName(position.column) + position.row
      : position.row ? '第 ' + position.row + ' 行' : '已定位';
    heading.append(node('span', location, 'evidence-chip attachment-location'));
  }
  details.append(heading);
  const output = node('div', undefined, 'live-file');
  const preview = node('div', undefined, 'attachment-preview');
  const excerpt = node('div', undefined, 'attachment-excerpt');
  excerpt.hidden = true;
  const notice = node('p', undefined, 'muted');
  notice.setAttribute('role', 'status');
  const controls = node('div', undefined, 'actions attachment-pager');
  const save = button('保存原文件', async () => {
    const choice = await bridge.command<{ cancelled: boolean; token?: string }>('shell', 'native', 'saveFile', { name: file.name });
    if (!choice.ok) throw new Error(choice.error.message);
    if (choice.data.cancelled || !choice.data.token) return;
    notice.textContent = '正在下载原文件…';
    try {
      await call('saveAttachment', { attachment: file.locator, saveToken: choice.data.token });
      notice.textContent = '已保存原文件。';
    } catch (error) { notice.textContent = error instanceof Error ? error.message : '下载失败，请重试。'; }
  });
  controls.append(save);
  output.append(notice, excerpt, preview, controls);
  details.append(output);

  let loaded = false;
  let loading = false;
  const load = async () => {
    if (!details.open || loaded || loading) return;
    loading = true;
    try {
      if (file.size !== undefined && file.size > 16 * 1024 * 1024) {
        notice.textContent = '附件较大，可保存原文件查看。';
        loaded = true;
        return;
      }
      const renderer = await import('./attachment-preview.js');
      if (!renderer.previewType(file.name)) {
        notice.textContent = '该格式可保存原文件查看。';
        loaded = true;
        return;
      }
      notice.textContent = '正在预览…';
      const payload = await call<FilePayload>('readAttachment', { attachment: file.locator });
      const bytes = Uint8Array.from(atob(payload.attachmentSecret), (character) => character.charCodeAt(0));
      await renderer.showAttachmentPreview(preview, payload.name, payload.mime, bytes, position);
      loaded = true;
      notice.textContent = '';
    } catch (error) {
      preview.replaceChildren();
      excerpt.hidden = true;
      if (needsDingTalkReauthorization(error) || (error instanceof Error &&
        [approvalReadDenied, approvalReadUnconfirmed].includes(error.message))) { fail(error); return; }
      notice.textContent = error instanceof Error ? error.message : '预览失败，可以保存原文件查看。';
    } finally { loading = false; }
  };
  details.addEventListener('toggle', () => { void load(); });
  if (position) {
    details.open = true;
    details.dataset.located = 'true';
    requestAnimationFrame(() => details.scrollIntoView({ block: 'nearest' }));
    if (position.evidence) {
      void call<{ before: string; quote: string; after: string } | null>('attachmentEvidence', {
        attachment: file.locator, evidence: position.evidence,
      }).then((passage) => {
        const title = node('strong', '引用原文');
        const paragraph = node('p');
        if (passage) paragraph.append(passage.before, node('mark', passage.quote), passage.after);
        else paragraph.textContent = '引用片段已失效，仍可查看定位的文件。';
        excerpt.replaceChildren(title, paragraph);
        excerpt.hidden = false;
      }).catch(() => {});
    }
  }
  return details;
}

function approvalStatus(status: string): string {
  return ({ RUNNING: '审批中', COMPLETED: '已结束', TERMINATED: '已终止', CANCELED: '已撤回', CANCELLED: '已撤回',
    AGREE: '已同意', REFUSE: '已拒绝', REJECT: '已拒绝' } as Record<string, string>)[status] ?? status;
}

function editReturned(order: NonNullable<Document['returned']>) {
  const panel = node('div', undefined, 'returned-approval');
  const heading = node('h2', '待我修改并重新提交');
  const note = node('p', order.reason ? '退回意见 · ' + order.reason : '请查看流转记录，核对需要补充的内容。');
  const hint = node('p', '请核对浏览器中的钉钉账号，在同一张原单上修改并重新提交。', 'muted');
  const controls = node('div', undefined, 'actions');
  const feedback = node('p', undefined, 'muted');
  feedback.setAttribute('role', 'status');
  const open = button('去钉钉修改原单', async () => {
    feedback.textContent = '正在核验原单和当前待办…';
    try {
      const { url } = await call<{ url: string }>('originalForEdit', { taskId: order.taskId });
      if (!panel.isConnected) return;
      if (new URL(url).origin !== 'https://aflow.dingtalk.com') throw new Error('无法核验原单链接。');
      const result = await bridge.command('shell', 'native', 'openExternal', { url });
      if (!result.ok) throw new Error(result.error.message);
      feedback.textContent = '已请求打开原单。完成后请刷新进度，打开页面不会提交申请。';
    } catch (error) {
      feedback.textContent = error instanceof Error ? error.message : '无法打开原单，请在钉钉查看。';
      if (needsDingTalkReauthorization(error) || (error instanceof Error &&
        [approvalReadDenied, approvalReadUnconfirmed].includes(error.message))) fail(error);
    }
  }, 'primary');
  const refresh = button('刷新原单进度', async () => {
    feedback.textContent = '正在重新读取钉钉原单…';
    try {
      const items = await call<Array<Document | FileItem>>('snapshot');
      if (!panel.isConnected) return;
      const updated = items.find((item): item is Document => item.type === 'document');
      if (!updated) throw new Error('暂时无法核实原单状态。');
      showDocument(updated, items.filter((item): item is FileItem => item.type === 'file'));
      status.textContent = updated.returned ? '原单仍待你修改，请核对钉钉中的操作结果。'
        : '已刷新原单 · ' + approvalStatus(updated.status) + '。请在流转记录中核对重提结果。';
    } catch (error) { feedback.textContent = ''; fail(error); }
  });
  controls.append(open, refresh);
  panel.append(heading);
  if (order.at) panel.append(node('time', historyTime.format(order.at), 'muted'));
  panel.append(note, hint, controls, feedback);
  return panel;
}

function showDocument(approval: Document, files: FileItem[]): void {
  const position = parseAttachmentPosition(locator);
  const selected = files.find((file) => file.locator === position?.attachment);
  const header = node('header', undefined, 'approval-heading');
  header.append(node('h1', approval.title), node('span', approvalStatus(approval.status), 'evidence-chip'));
  const overview = node('div', undefined, 'approval-panel approval-overview');
  if (approval.status === 'RUNNING') workspace?.progress(overview);
  const keyFields = approval.fields.filter(({ label }) => /时间|日期|时长|天数|金额|合计|事由|原因|申请内容|审批详情|部门|地点/.test(label));
  const important = (keyFields.length ? keyFields : approval.fields).slice(0, 6);
  if (important.length) appendFields(overview, important, true);
  else overview.append(node('p', '钉钉没有返回可展示的摘要字段。', 'muted'));
  const fields = node('div', undefined, 'approval-panel');
  if (approval.fields.some(f => f.incomplete)) overview.append(node('p', '部分明细无法完整显示，请在钉钉核对后再处理。', 'approval-incomplete'));
  if (approval.fields.length) appendFields(fields, approval.fields);
  else fields.append(node('p', '原单未返回可显示的字段。', 'muted'));
  const attachments = node('div', undefined, 'approval-panel approval-attachments');
  if (!files.length) attachments.append(node('p', '未发现可读取的附件。', 'muted'));
  else attachments.append(...files.map((file) => renderFile(file, file === selected ? position : undefined)));
  const tabs = node('div', undefined, 'approval-tabs');
  tabs.setAttribute('role', 'group');
  tabs.setAttribute('aria-label', '查看审批内容');
  const history = historyPanels();
  const panels = [{ label: '摘要', panel: overview }, { label: '原单', panel: fields },
    { label: '流转记录', panel: history.timeline }, { label: '评论与意见', panel: history.comments },
    { label: '附件 ' + files.length, panel: attachments }];
  const controls = panels.map(({ label, panel }) => button(label, async () => activate(panel)));
  function activate(current: HTMLElement) {
    history.activate(current);
    for (const [index, { panel }] of panels.entries()) {
      panel.hidden = panel !== current;
      controls[index]!.setAttribute('aria-pressed', String(panel === current));
    }
  }
  tabs.append(...controls);
  const actions = node('div', undefined, 'approval-footer');
  target.replaceChildren(header, ...(approval.returned ? [editReturned(approval.returned)] : []), tabs, ...panels.map(({ panel }) => panel), actions);
  activate(position ? attachments : overview);
  status.textContent = '';
  if (position && !selected) status.textContent = '当前审批详情里找不到被引用的附件。';
  if (!approval.returned) renderActions('document', actions);
}

function reviewItem(entry: ReviewRow): HTMLElement {
  const row = node('li');
  row.append(openRow(entry.title, entry.ref));
  if (entry.signals.length) row.append(node('p', entry.signals.join('。'), 'review-note'));
  return row;
}

async function showReview(): Promise<void> {
  const [report] = await call<ReviewReport[]>('snapshot');
  const header = node('header', undefined, 'list-heading');
  header.append(node('h1', '审批分类'));
  status.textContent = '';
  if (!report) {
    target.replaceChildren(header, node('p', '在右侧问「把我待审批的单按类型分组，告诉我哪些需要先看」。', 'muted'));
    return;
  }
  const count = node('p', '扫描 ' + report.total + ' 张 · ' + report.groups.length + ' 类 · ' + report.attention + ' 张需核对', 'review-count');
  const labels = [report.rules.olderThanDays > 0 ? '发起满 ' + report.rules.olderThanDays + ' 天' : '',
    report.rules.amountOver === undefined ? '' : '金额超过 ' + report.rules.amountOver + ' 元',
    report.rules.attachmentFor ? report.rules.attachmentFor + '的附件记录' : ''].filter(Boolean);
  const rules = node('p', labels.length ? '本次检查 · ' + labels.join('、') : '本次按审批类型归组。', 'muted');
  const attention = node('section');
  attention.append(node('h2', '需要核对'));
  const flagged = report.groups.flatMap((group) => group.entries.filter((row) => row.signals.length));
  const flaggedList = node('ul', undefined, 'review-list');
  flaggedList.append(...flagged.map(reviewItem));
  attention.append(flagged.length ? flaggedList : node('p', '未触发本次检查规则。', 'muted'));
  const groups = node('section');
  groups.append(node('h2', '按类型查看'));
  for (const group of report.groups) {
    const section = node('details');
    const list = node('ul', undefined, 'review-list');
    list.append(...group.entries.map(reviewItem));
    section.append(node('summary', group.category + ' · ' + group.entries.length + ' 张'), list);
    groups.append(section);
  }
  const notes = [report.complete ? '' : '钉钉分页未读完，清单仅包含已读取的记录。',
    report.unavailable ? report.unavailable + ' 张详情需要手动核对。' : ''].filter(Boolean);
  target.replaceChildren(header, count, rules, ...notes.map((line) => node('p', line, 'receipt')), attention, groups);
}

function stopWatchingApprovals(): void {
  if (!stopApprovalUpdates) return;
  stopApprovalUpdates();
  stopApprovalUpdates = undefined;
  bridge.unsubscribe(domain, 'events');
}

async function watchApprovalEvents(): Promise<void> {
  stopWatchingApprovals();
  const stop = bridge.onUpdate((update) => {
    if (update.type !== 'event' || update.domain !== domain || update.resource !== 'events') return;
    if (update.event === 'accountChanging') {
      window.clearTimeout(authorizationTimer);
      window.clearTimeout(filterTimer);
      target.querySelectorAll('dialog[open]').forEach((dialog) => (dialog as HTMLDialogElement).close());
      target.hidden = true;
      target.replaceChildren();
      status.textContent = '正在切换钉钉账号…';
    } else if (update.event === 'accountChanged') {
      window.location.reload();
    } else if (ref === reviewRef && update.event === 'listChanged' && !target.hidden) {
      void showReview().catch(fail);
    } else if ((ref === overviewRef || ref === relatedRef) && update.event === 'overviewChanged' && !target.hidden) {
      reloadApprovalPage();
    } else if (update.event === 'pendingChanged' && !target.hidden) {
      refreshPendingPage?.();
    }
  });
  stopApprovalUpdates = stop;
  try { await bridge.subscribe(domain, 'events'); }
  catch (error) {
    if (stopApprovalUpdates === stop) stopWatchingApprovals();
    throw error;
  }
}

async function start(): Promise<void> {
  if (accountButton) {
    const state = await call<LoginState>('connection');
    accountButton.textContent = state.profile?.userName ? '钉钉 · ' + state.profile.userName : '切换钉钉账号';
    accountButton.hidden = state.type !== 'ready';
    if (state.type !== 'ready') {
      await showConnection(state);
      return;
    }
  }
  if (await renderSpecial?.(ref, target)) {
    status.textContent = '';
    return;
  }
  if (batchEnabled && ref.startsWith(batchPrefix)) {
    renderBatch(target, await call<BatchView>('batchApprovalStatus'),
      (selected) => call('confirmBatchApproval', { selected: JSON.stringify(selected) }), openResource);
    status.textContent = '';
    return;
  }
  if (ref === reviewRef) {
    await showReview();
    return;
  }
  if (ref === pendingRef || ref === submittedRef || ref === copiedRef ||
    (workspace && (ref === overviewRef || ref === relatedRef || overviewRecordsView(ref)))) {
    await showConnection(await call<LoginState>('connection'));
    return;
  }
  const items = await call<Array<Document | FileItem>>('snapshot');
  const document = items.find((item): item is Document => item.type === 'document');
  if (!document) throw new Error('审批详情为空。');
  showDocument(document, items.filter((item): item is FileItem => item.type === 'file'));
}

window.addEventListener('pagehide', () => {
  window.clearTimeout(authorizationTimer);
  window.clearTimeout(filterTimer);
  stopWatchingApprovals();
}, { once: true });
export function reloadApprovalPage(): void { void start().catch(fail); }

export function startLivePage(actions?: typeof afterRender, enableBatch = false, special?: typeof renderSpecial,
  approvalWorkspace?: typeof workspace): void {
  afterRender = actions;
  batchEnabled = enableBatch;
  renderSpecial = special;
  workspace = approvalWorkspace;
  if (workspace && !params.get('ref')) ref = overviewRef;
  workspace?.navigate(ref);
  const header = workspace ? document.querySelector('.page-context') : null;
  if (header) {
    accountButton = button('切换钉钉账号', showAccountDialog);
    accountButton.classList.add('oa-account');
    accountButton.setAttribute('aria-label', '切换钉钉账号');
    accountButton.hidden = true;
    header.append(accountButton);
  }
  void watchApprovalEvents().then(start).catch(fail);
}
