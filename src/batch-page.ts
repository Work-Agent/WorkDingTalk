import type { BatchItem, BatchStatus, BatchView } from './batch-contract.js';

const labels: Record<BatchStatus, string> = {
  ready: '待确认', approved: '已通过', skipped: '已跳过', excluded: '未选择', uncertain: '待核对',
};

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  return element;
}

export function renderBatch(
  target: HTMLElement,
  view: BatchView,
  confirm: (selected: string[]) => Promise<BatchView>,
  open: (item: { ref: string; title: string }) => Promise<void>,
): void {
  const grouped = view.groups.length > 1;
  const heading = node('h1', grouped ? '批量通过' : '批量通过 · ' + view.template);
  const description = node('p', view.scope + ' · ' + view.items.length + ' 张' + (view.phase === 'ready' && view.scope === '真实钉钉'
    ? ' · 确认后提交至钉钉' : ''));
  description.className = 'muted';
  const notice = node('p');
  notice.setAttribute('role', 'status');
  const editable = view.phase === 'ready';
  const choices = new Map<string, HTMLInputElement>();
  function renderRow(item: BatchItem) {
    const row = node('li');
    const summary = node('div');
    summary.className = 'batch-row';
    const caption = node('label');
    const title = node('span', item.title);
    if (editable) {
      const checkbox = node('input');
      checkbox.type = 'checkbox';
      checkbox.checked = true;
      choices.set(item.ref, checkbox);
      caption.append(checkbox);
    }
    caption.append(title);
    const original = node('button', '看原单');
    original.type = 'button';
    original.setAttribute('aria-label', '看原单 ' + item.title);
    original.addEventListener('click', () => { void open(item).catch((error: Error) => { notice.textContent = error.message; }); });
    summary.append(caption, original);
    row.append(summary);
    if (!editable) {
      const outcome = node('p', labels[item.status] + (item.message ? ' · ' + item.message : ''));
      outcome.className = 'muted';
      row.append(outcome);
    }
    return row;
  }
  function renderList(items: BatchItem[]) {
    const rows = node('ul');
    rows.className = 'batch-list';
    rows.append(...items.map(renderRow));
    return rows;
  }
  const lists = grouped ? view.groups.map(({ template, count }) => {
    const section = node('section');
    section.append(node('h2', `${template} · ${count} 张`));
    if (count) section.append(renderList(view.items.filter((item) => item.template === template)));
    else {
      const empty = node('p', '没有可审批的待办');
      empty.className = 'muted';
      section.append(empty);
    }
    return section;
  }) : [renderList(view.items)];
  target.replaceChildren(heading, description, ...lists, notice);
  if (!editable) {
    const count = (status: BatchStatus) => view.items.filter((item) => item.status === status).length;
    if (view.phase === 'finished') notice.textContent = `已通过 ${count('approved')} 张，跳过 ${count('skipped')} 张，未选择 ${count('excluded')} 张，待核对 ${count('uncertain')} 张。`;
    else notice.textContent = '正在处理本批单据…';
    return;
  }

  const submit = node('button');
  submit.className = 'primary';
  submit.type = 'button';
  const selected = () => [...choices].filter(([, checkbox]) => checkbox.checked).map(([ref]) => ref);
  const refresh = () => {
    const count = selected().length;
    submit.textContent = `确认通过 ${count} 张`;
    submit.disabled = count === 0 || view.expiresAt <= Date.now();
    if (view.expiresAt <= Date.now()) notice.textContent = '确认单已过期，请在右侧重新生成。';
  };
  for (const checkbox of choices.values()) checkbox.addEventListener('change', refresh);
  const footer = node('div');
  footer.className = 'actions';
  footer.append(submit);
  target.append(footer);
  refresh();
  submit.addEventListener('click', async () => {
    const refs = selected();
    submit.disabled = true;
    for (const checkbox of choices.values()) checkbox.disabled = true;
    notice.textContent = '正在处理 ' + refs.length + ' 张单据…';
    try { renderBatch(target, await confirm(refs), confirm, open); }
    catch (error) {
      for (const checkbox of choices.values()) checkbox.disabled = false;
      refresh();
      notice.textContent = error instanceof Error ? error.message : '审批结果读取失败，请核对后再决定如何处理。';
    }
  });
}
