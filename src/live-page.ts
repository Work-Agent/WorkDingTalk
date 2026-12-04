import '@work-studio/sdk/global';
import { copiedRef, domain, pendingRef, reviewRef, submittedRef } from './approval.js';
import type { LoginState } from './dws.js';
import type { Field, Pending } from './live-data.js';
import type { ReviewReport, ReviewRow } from './review.js';
import { batchPrefix, type BatchView } from './batch-contract.js';
import { renderBatch } from './batch-page.js';

type PendingItem = Pending & { ref: string };
type Document = { type: 'document'; title: string; status: string; fields: Field[] };
type FileItem = { type: 'file'; locator: string; name: string; size?: number };
type ApprovalList = { type: 'list'; items: PendingItem[]; page: number; query: string; hasMore: boolean };
type FilePayload = { name: string; length: number; mime: string; attachmentSecret: string };

const bridge = window.workStudio;
const params = new URLSearchParams(location.search);
const ref = params.get('ref') || pendingRef;
const locator = params.get('locator');
const submitted = ref === submittedRef;
const copied = ref === copiedRef;
const target = document.querySelector<HTMLElement>('#approval')!;
const status = document.querySelector<HTMLElement>('#page-status')!;
let authorizationTimer: number | undefined;
let filterTimer: number | undefined;
let stopApprovalUpdates: (() => void) | undefined;
type View = 'pending' | 'submitted' | 'copied' | 'document';
let afterRender: ((view: View, mount: HTMLElement) => Promise<void>) | undefined;
let batchEnabled = false;
let renderSpecial: ((ref: string, target: HTMLElement) => Promise<boolean>) | undefined;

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
  status.textContent = error instanceof Error ? error.message : '读取失败。';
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
  if (state.type === 'ready') {
    await showList();
    return;
  }

  const header = node('h1', '连接钉钉');
  const guidance = node('p', state.message ?? (state.type === 'waiting'
    ? '在钉钉授权页选择要读取的组织。'
    : '授权后可读取本人待办和选中单据的附件。'), 'muted');
  const controls = node('div', undefined, 'actions');
  if (state.authorizationUrl) controls.append(button('打开钉钉授权页', async () => {
    const result = await bridge.command('shell', 'native', 'openExternal', { url: state.authorizationUrl });
    if (!result.ok) throw new Error(result.error.message);
  }, 'primary'));
  else if (state.type !== 'waiting') controls.append(button('获取授权链接', async () => {
    await showConnection(await call<LoginState>('authorize'));
  }, 'primary'));
  target.replaceChildren(header, guidance, controls);

  if (state.type === 'waiting') {
    authorizationTimer = window.setTimeout(() => {
      void call<LoginState>('connection').then(showConnection).catch(fail);
    }, 1200);
  }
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

function appendRows(list: HTMLElement, entries: PendingItem[]): void {
  list.replaceChildren();
  list.append(...entries.map((entry) => openRow(entry.title, entry.ref)));
}

async function showList(): Promise<void> {
  const filter = node('input');
  filter.type = 'search';
  filter.placeholder = '搜索审批标题或粘贴钉钉审批链接';
  filter.setAttribute('aria-label', '审批关键词');
  filter.className = 'approval-search';
  const list = node('div', undefined, 'folder-list');
  const pageLabel = node('span', undefined, 'muted');
  let current: ApprovalList | undefined;
  let requested = { keyword: '', page: 1 };
  let request = 0;
  const query = async (keyword: string, page: number) => {
    requested = { keyword, page };
    const id = ++request;
    status.textContent = '正在加载…';
    list.setAttribute('aria-busy', 'true');
    previous.disabled = next.disabled = true;
    retry.hidden = true;
    try {
      const result = await call<ApprovalList>('refreshList', { query: keyword, page });
      if (id !== request) return;
      if (ref === pendingRef && result.page > 1 && !result.items.length && !result.hasMore) {
        await query(keyword, 1);
        return;
      }
      current = result;
      appendRows(list, result.items);
      if (!result.items.length) list.append(node('p', '没有符合条件的记录。', 'muted'));
      pageLabel.textContent = result.items.length || result.page > 1 ? '第 ' + result.page + ' 页' : '';
      previous.hidden = result.page <= 1;
      next.hidden = !result.hasMore;
      status.textContent = '';
    } catch (error) {
      if (id !== request) return;
      fail(error);
      retry.onclick = () => { void query(keyword, page); };
      retry.hidden = false;
    } finally {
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
  const header = node('header', undefined, 'list-heading');
  header.append(node('h1', submitted ? '我发起的' : copied ? '抄送给我' : '待我审批'));
  target.replaceChildren(header, filter, openLink, list, footer);
  renderActions(submitted ? 'submitted' : copied ? 'copied' : 'pending');
  const updates = ref === pendingRef ? watchApprovalEvent('pendingChanged', () => {
    window.clearTimeout(filterTimer);
    const keyword = openLink.hidden ? filter.value.trim() : requested.keyword;
    void query(keyword, keyword === requested.keyword ? requested.page : 1);
  }) : undefined;
  await Promise.all([query('', 1), updates]);
}

function appendFields(container: HTMLElement, fields: Field[]): void {
  const list = node('dl');
  for (const field of fields) {
    const row = node('div');
    row.append(node('dt', field.label), node('dd', field.value));
    list.append(row);
  }
  container.append(list);
}

function renderFile(file: FileItem): HTMLDetailsElement {
  const details = node('details');
  details.dataset.locator = file.locator;
  details.append(node('summary', file.name));
  const output = node('div', undefined, 'live-file');
  const preview = node('div', undefined, 'attachment-preview');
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
  output.append(notice, preview, controls);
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
      await renderer.showAttachmentPreview(preview, payload.name, payload.mime, bytes);
      loaded = true;
      notice.textContent = '';
    } catch (error) {
      preview.replaceChildren();
      notice.textContent = error instanceof Error ? error.message : '预览失败，可以保存原文件查看。';
    } finally { loading = false; }
  };
  details.addEventListener('toggle', () => { void load(); });
  if (locator === file.locator) {
    details.open = true;
    details.dataset.located = 'true';
    requestAnimationFrame(() => details.scrollIntoView({ block: 'nearest' }));
  }
  return details;
}

function showDocument(document: Document, files: FileItem[]): void {
  const fields = node('section');
  fields.append(node('h2', '审批字段'));
  appendFields(fields, document.fields);
  const attachments = node('section');
  attachments.append(node('h2', '审批附件'));
  if (!files.length) attachments.append(node('p', '未发现可读取的附件。', 'muted'));
  else attachments.append(...files.map(renderFile));
  const actions = node('div');
  target.replaceChildren(node('h1', document.title), node('p', document.status, 'order-status'), actions, fields, attachments);
  status.textContent = '';
  renderActions('document', actions);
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

async function watchApprovalEvent(event: string, refresh: () => void): Promise<void> {
  stopWatchingApprovals();
  const stop = bridge.onUpdate((update) => {
    if (update.type === 'event' && update.domain === domain && update.resource === 'events' && update.event === event) refresh();
  });
  stopApprovalUpdates = stop;
  try { await bridge.subscribe(domain, 'events'); }
  catch (error) {
    if (stopApprovalUpdates === stop) stopWatchingApprovals();
    throw error;
  }
}

async function start(): Promise<void> {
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
    await watchApprovalEvent('listChanged', () => { void showReview().catch(fail); });
    await showReview();
    return;
  }
  if (ref === pendingRef || ref === submittedRef || ref === copiedRef) {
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

export function startLivePage(actions?: typeof afterRender, enableBatch = false, special?: typeof renderSpecial): void {
  afterRender = actions;
  batchEnabled = enableBatch;
  renderSpecial = special;
  void start().catch(fail);
}
