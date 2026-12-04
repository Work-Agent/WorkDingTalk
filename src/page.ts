import '@work-studio/sdk/global';
import {
  colleagues, departments, domain, formatAmount, submittedRef,
  type Approval, type ApprovalField, type ApprovalItem, type Attachment, type Draft, type Folder, type Link, type Quote,
} from './approval.js';
import type { BatchView } from './batch-contract.js';
import { renderBatch } from './batch-page.js';

const params = new URLSearchParams(location.search);
const ref = params.get('ref') ?? '';
const locator = params.get('locator');
const bridge = window.workStudio;
const target = document.querySelector<HTMLElement>('#approval')!;
const status = document.querySelector<HTMLElement>('#page-status')!;
const dialog = document.querySelector<HTMLDialogElement>('#confirmation')!;
const dialogForm = dialog.querySelector<HTMLFormElement>('form')!;
const dialogTitle = dialog.querySelector<HTMLElement>('h2')!;
const dialogBody = dialog.querySelector<HTMLElement>('#dialog-body')!;
const dialogError = dialog.querySelector<HTMLElement>('#dialog-error')!;
const confirmButton = dialog.querySelector<HTMLButtonElement>('button[type=submit]')!;
let reloadId = 0;
let hasSnapshot = false;
let commandRunning = false;
let draftSnapshot: Draft | undefined;
let confirmAction: (() => Promise<void>) | undefined;
let focusedLocator = false;

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  className?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

async function call<T>(action: string, input: Record<string, unknown> = {}): Promise<T> {
  const result = await bridge.command<T>(domain, domain, action, { ref, ...input });
  if (!result.ok) throw new Error(result.error.message);
  return result.data;
}

async function open(link: Pick<Link, 'ref' | 'title'>): Promise<void> {
  const result = await bridge.command('workspace', bridge.workspaceId + '/resources', 'action', {
    action: 'open',
    node: { key: link.ref, type: 'item', title: link.title, meta: { ref: link.ref } },
  });
  if (!result.ok) throw new Error(result.error.message);
}

async function run(action: () => Promise<void>): Promise<void> {
  if (commandRunning) return;
  commandRunning = true;
  target.setAttribute('aria-busy', 'true');
  status.textContent = '';
  try {
    await action();
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : '操作失败。';
  } finally {
    commandRunning = false;
    target.removeAttribute('aria-busy');
  }
}

function button(label: string, action: () => void, tone = ''): HTMLButtonElement {
  const node = element('button', label, tone);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function showConfirmation(
  title: string,
  content: Node[],
  label: string,
  action: () => Promise<void>,
): void {
  dialogTitle.textContent = title;
  dialogBody.replaceChildren(...content);
  dialogError.textContent = '';
  confirmButton.textContent = label;
  confirmAction = action;
  dialog.showModal();
}

dialogForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!confirmAction || confirmButton.disabled) return;
  confirmButton.disabled = true;
  dialogError.textContent = '';
  try {
    await confirmAction();
    dialog.close();
    await refresh();
  } catch (error) {
    dialogError.textContent = error instanceof Error ? error.message : '操作失败。';
  } finally {
    confirmButton.disabled = false;
  }
});
dialog.querySelector<HTMLButtonElement>('#cancel')!.addEventListener('click', () => {
  if (!confirmButton.disabled) dialog.close();
});
dialog.addEventListener('cancel', (event) => {
  if (confirmButton.disabled) event.preventDefault();
});
dialog.addEventListener('close', () => { confirmAction = undefined; });

function definitionList(fields: readonly ApprovalField[]): HTMLDListElement {
  const list = element('dl');
  for (const field of fields) {
    const row = element('div');
    row.append(element('dt', field.label), element('dd', field.value));
    list.append(row);
  }
  return list;
}

function actions(...buttons: HTMLButtonElement[]): HTMLDivElement {
  const row = element('div', undefined, 'actions');
  row.append(...buttons);
  return row;
}

function renderFolder(folder: Folder): void {
  const header = element('header', undefined, 'list-heading');
  header.append(element('h1', folder.title));
  if (ref === submittedRef) {
    header.append(button('发起申请', () => {
      void run(async () => {
        const draft = await call<Draft>('createDraft');
        await open({ ref: draft.ref, title: '采购申请草稿 · ' + draft.id });
      });
    }, 'primary'));
  }
  const list = element('div', undefined, 'folder-list');
  for (const item of folder.items) {
    const row = button('', () => { void run(() => open(item)); }, 'folder-row');
    const details = element('span', undefined, 'folder-details');
    details.append(element('strong', item.title), element('small', item.status, 'muted'));
    row.append(details);
    if (item.amount !== undefined) row.append(element('span', formatAmount(item.amount)));
    list.append(row);
  }
  if (folder.items.length === 0) list.append(element('p', '暂无记录。', 'muted'));
  target.replaceChildren(header, list);
}

function attachmentRow(attachment: Attachment): HTMLDetailsElement {
  const details = element('details');
  details.dataset.locator = attachment.locator;
  const summary = element('summary');
  summary.append(element('span', attachment.name), element('span', formatAmount(attachment.amount), 'attachment-amount'));
  details.append(summary, definitionList(attachment.fields));
  return details;
}

function approvalAction(approval: Approval, action: 'approve' | 'reject' | 'transfer'): void {
  const description = element('p', approval.applicant + ' · ' + approval.title + ' · ' + formatAmount(approval.amount));
  if (action === 'approve') {
    showConfirmation('通过审批', [description], '通过并提交', async () => { await call('approve'); });
    return;
  }
  if (action === 'reject') {
    const label = element('label', '拒绝理由');
    const reason = element('textarea');
    reason.required = true;
    reason.rows = 3;
    reason.placeholder = '填写反馈给发起人的理由';
    label.append(reason);
    showConfirmation('拒绝审批', [description, label], '确认拒绝', async () => {
      await call('reject', { reason: reason.value });
    });
    return;
  }
  const label = element('label', '转交给');
  const recipient = element('select');
  recipient.required = true;
  const empty = element('option', '选择同事');
  empty.value = '';
  recipient.append(empty);
  for (const person of colleagues) {
    const option = element('option', person.name + ' · ' + person.department);
    option.value = person.id;
    recipient.append(option);
  }
  label.append(recipient);
  showConfirmation('转交审批', [description, label], '确认转交', async () => {
    await call('transfer', { recipient: recipient.value });
  });
}

function renderApproval(approval: Approval, items: ApprovalItem[]): void {
  const heading = element('header', undefined, 'order-heading');
  const identity = element('div');
  identity.append(
    element('p', approval.id, 'order-id'),
    element('h1', approval.title),
    element('p', approval.applicant + ' · ' + approval.department, 'muted'),
  );
  const total = element('div', undefined, 'total');
  total.append(element('span', '申请金额', 'muted'), element('strong', formatAmount(approval.amount)));
  heading.append(identity, total);

  const overview = element('section');
  overview.append(element('h2', '申请内容'), definitionList(approval.fields));
  const attachments = element('section');
  attachments.append(element('h2', '原始附件'));

  const previouslyOpen = new Set(Array.from(target.querySelectorAll<HTMLDetailsElement>('details[open]'),
    (detail) => detail.dataset.locator));
  let located: HTMLDetailsElement | undefined;
  let attachmentName: string | undefined;
  for (const item of items) {
    if (item.type !== 'attachment') continue;
    const row = attachmentRow(item);
    row.open = previouslyOpen.has(item.locator);
    if (locator === item.locator) {
      row.open = true;
      row.dataset.located = 'true';
      located = row;
      attachmentName = item.name;
    }
    attachments.append(row);
  }

  const badge = element('p', approval.status, 'order-status');
  const contents: Node[] = [heading, badge, overview, attachments];
  const decision = approval.decision;
  if (decision?.reason) contents.push(element('p', '拒绝理由 · ' + decision.reason, 'receipt'));
  if (decision?.recipient) contents.push(element('p', '接手人 · ' + decision.recipient, 'receipt'));
  if (approval.status === '待我审批') {
    contents.push(actions(
      button('转交', () => approvalAction(approval, 'transfer')),
      button('拒绝', () => approvalAction(approval, 'reject'), 'danger'),
      button('通过', () => approvalAction(approval, 'approve'), 'primary'),
    ));
  }

  target.replaceChildren(...contents);
  if (locator) status.textContent = attachmentName ? '已定位附件 · ' + attachmentName : '未找到指定附件。';
  if (located && !focusedLocator) {
    focusedLocator = true;
    requestAnimationFrame(() => {
      located.scrollIntoView({ block: 'nearest' });
      located.querySelector('summary')?.focus({ preventScroll: true });
    });
  }
}

function inputField(
  label: string,
  name: string,
  field: HTMLInputElement | HTMLSelectElement,
): HTMLLabelElement {
  const wrapper = element('label', label);
  field.name = name;
  field.required = true;
  field.addEventListener('input', () => { field.dataset.edited = 'true'; });
  wrapper.append(field);
  return wrapper;
}

async function saveDraft(form: HTMLFormElement): Promise<Draft> {
  const current = draftSnapshot!;
  const fields = new FormData(form);
  const patch: Record<string, unknown> = { revision: current.revision };
  const item = String(fields.get('item')).trim();
  const amount = Number(fields.get('amount'));
  const department = String(fields.get('department'));
  if (!item || !Number.isFinite(amount) || amount <= 0 || !department) {
    throw new Error('请填写采购内容、有效金额和成本中心。');
  }
  if (item !== current.item) patch.item = item;
  if (amount !== current.amount) patch.amount = amount;
  if (department !== current.department) patch.department = department;
  if (Object.keys(patch).length === 1) return current;
  const saved = await call<Draft>('updateDraft', patch);
  form.querySelectorAll<HTMLElement>('[data-edited]').forEach((field) => delete field.dataset.edited);
  renderDraft(saved);
  return saved;
}

function makeDraftForm(draft: Draft): HTMLFormElement {
  const form = element('form', undefined, 'draft-form');
  form.dataset.draftForm = '';
  const item = element('input');
  item.maxLength = 120;
  const amount = element('input');
  amount.type = 'number';
  amount.min = '0.01';
  amount.step = '0.01';
  const department = element('select');
  const empty = element('option', '请选择');
  empty.value = '';
  department.append(empty, ...departments.map((name) => element('option', name)));
  const quote = element('p', undefined, 'muted');
  quote.dataset.quoteLabel = '';
  const submit = element('button', '提交申请', 'primary');
  submit.type = 'submit';
  form.append(
    inputField('采购内容', 'item', item),
    inputField('预计金额（元）', 'amount', amount),
    inputField('成本中心', 'department', department),
    quote,
    actions(button('保存草稿', () => {
      if (form.reportValidity()) void run(async () => {
        await saveDraft(form);
        status.textContent = '草稿已保存。';
      });
    }), submit),
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void run(async () => {
      const saved = await saveDraft(form);
      const fields = [
        { label: '采购内容', value: saved.item },
        { label: '预计金额', value: formatAmount(saved.amount!) },
        { label: '成本中心', value: saved.department },
      ];
      if (saved.quoteRef) fields.push({ label: '附件', value: '配件报价单' });
      showConfirmation('确认提交采购申请', [definitionList(fields)], '确认提交', async () => {
        await call('submit', { revision: saved.revision });
      });
    });
  });
  const context = element('p', '右侧可说「读取演示报价单，填写 ' + draft.id + ' 的采购内容、金额和成本中心」。', 'agent-hint');
  target.replaceChildren(element('p', draft.id, 'order-id'), element('h1', '发起采购申请'), context, form);
  return form;
}

function renderDraft(draft: Draft): void {
  if (draftSnapshot && draft.revision < draftSnapshot.revision) return;
  draftSnapshot = draft;
  if (draft.submittedRef) {
    const link = { ref: draft.submittedRef, title: '采购申请 · ' + draft.submittedId };
    target.replaceChildren(
      element('h1', '采购申请已提交'),
      element('p', draft.submittedId + ' · 部门审批中', 'receipt'),
      actions(button('查看已提交申请', () => { void run(() => open(link)); }, 'primary')),
    );
    return;
  }

  const form = target.querySelector<HTMLFormElement>('[data-draft-form]') ?? makeDraftForm(draft);
  const values = { item: draft.item, amount: draft.amount?.toString() ?? '', department: draft.department };
  for (const [name, value] of Object.entries(values)) {
    const field = form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement;
    if (!field.dataset.edited) field.value = value;
  }
  form.querySelector<HTMLElement>('[data-quote-label]')!.textContent = draft.quoteRef
    ? '附件 · 配件报价单（演示）'
    : '可让右侧 Agent 读取并附上演示报价单。';
}

function renderQuote(quote: Quote): void {
  target.replaceChildren(
    element('h1', quote.title),
    definitionList([
      { label: '采购内容', value: quote.item },
      { label: '报价金额', value: formatAmount(quote.amount) },
    ]),
  );
}

function render(items: Array<ApprovalItem | BatchView>): void {
  const first = items[0];
  if (first?.type === 'batch') renderBatch(target, first, (selected) => call('confirmBatchApproval', { selected: JSON.stringify(selected) }), open);
  else if (first?.type === 'folder') renderFolder(first);
  else if (first?.type === 'draft') renderDraft(first);
  else if (first?.type === 'approval') renderApproval(first, items.filter((item): item is ApprovalItem => item.type !== 'batch'));
  else if (first?.type === 'quote') renderQuote(first);
  else {
    target.replaceChildren();
    status.textContent = '找不到该演示资源。';
  }
}

async function refresh(): Promise<void> {
  const id = ++reloadId;
  const items = await call<Array<ApprovalItem | BatchView>>('snapshot');
  if (id !== reloadId) return;
  if (!hasSnapshot) status.textContent = '';
  hasSnapshot = true;
  render(items);
}

async function start(): Promise<void> {
  if (!ref) {
    status.textContent = '请从左侧「钉钉审批」打开待办或发起申请。';
    return;
  }
  const off = bridge.onUpdate((event) => {
    if (event.domain !== domain || event.resource !== 'events' || event.type !== 'event') return;
    const data = event.data as { refs?: string[] };
    if (data.refs?.includes(ref)) void refresh().catch(showError);
  });
  window.addEventListener('pagehide', () => {
    off();
    bridge.unsubscribe(domain, 'events');
  }, { once: true });
  await bridge.subscribe(domain, 'events');
  await refresh();
}

function showError(error: unknown): void {
  status.textContent = error instanceof Error ? error.message : '审批数据加载失败。';
}

start().catch(showError);
