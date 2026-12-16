import { overviewRef, assessmentsRef, todosRef } from '../../approval.js';
import { displayTimeZone } from '../../display-time.js';
import { categories, categoryLabels, deadline } from '../todo-groups.js';
import type { DeletePreview, NativeList, NativeTodo } from '../native-todos.js';

export function esc(value: unknown): string {
  return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

const dateTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: displayTimeZone, year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
});

const filterLabels = { ...categoryLabels, overdue: '已逾期', today: '今日截止' };
export function filterTitle(ref: string | null) {
  if (!ref?.startsWith(todosRef + '/')) return '';
  const key = ref.slice(todosRef.length + 1);
  return Object.hasOwn(filterLabels, key) ? filterLabels[key as keyof typeof filterLabels] : '';
}

export function dueLabel(dueAt: number, now: number) {
  const due = deadline(dueAt, now);
  return `<span class="${due === '已逾期' ? 'native-late' : ''}">${due} ${dateTime.format(dueAt)}</span>`;
}

export function nativeRows(rows: NativeTodo[], now: number) {
  return '<div class="today-list">' + rows.map(row => {
    const label = row.stage || categoryLabels[row.category];
    const open = `<button class="task oa-row" type="button" data-native="${esc(row.key)}">
      <span class="body"><span class="task-title">${esc(row.title)}</span>
      <span class="task-meta"><span>${esc(label)}</span>
      ${row.dueAt ? dueLabel(row.dueAt, now) : '<span>未设截止时间</span>'}</span></span>
      <span class="oa-open">${row.canOpen ? '查看原单' : '查看详情'} ›</span>
    </button>`;
    if (row.stage) {
      const action = ['待评分', '待自评'].includes(row.stage) ? '评分草稿' : '核对指标';
      return `<div class="follow-up-row">${open}<button class="btn small" type="button" data-assessment="${esc(row.key)}">${action}</button></div>`;
    }
    if (!row.canDelete) return open;
    return `<div class="native-manage">${open}
      <button type="button" class="btn small danger" data-native-delete="${esc(row.key)}"
        aria-label="删除待办：${esc(row.title)}">删除</button></div>`;
  }).join('') + '</div>';
}

export function nativeSections(data: NativeList | undefined) {
  if (!data) return '<p class="muted" role="status">正在核实钉钉待办与智能考核…</p>';
  const html = data.warning ? `<p class="oa-warning" role="status">${esc(data.warning)}</p>` : '';
  const groups = categories.map(category => ({
    category, rows: data.items.filter(row => row.category === category),
  })).filter(group => group.rows.length).sort((a, b) =>
    (a.rows[0]?.dueAt ?? Infinity) - (b.rows[0]?.dueAt ?? Infinity));
  return html + groups.map(({ category, rows }) => {
    const ref = category === 'assessment' ? assessmentsRef : todosRef + '/' + category;
    return `<h2 class="section-head">${categoryLabels[category]}<span class="section-count">${rows.length}</span>
      <button type="button" class="btn small native-more" data-oa="${ref}">查看全部 ›</button></h2>` +
      nativeRows(rows.slice(0, 3), Date.now());
  }).join('');
}

export function checkNativeDetail(data?: NativeList) {
  for (const dialog of document.querySelectorAll<HTMLDialogElement>('.native-detail')) {
    if (!data?.items.some(row => row.key === dialog.dataset.key)) dialog.remove();
  }
}

export function showNativeDetail(key: string, title: string, description: string) {
  const dialog = document.createElement('dialog');
  dialog.dataset.key = key;
  dialog.className = 'review-dialog native-detail';
  dialog.innerHTML = `<h2>${esc(title)}</h2>${description && description !== title ? `<p>${esc(description)}</p>` : ''}
    <p class="muted">请在当前组织的钉钉「待办」中搜索此标题，打开原单办理。</p>
    <form method="dialog"><button class="btn primary" type="submit">关闭</button></form>`;
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

export async function confirmNativeDelete(key: string,
  call: <T>(action: string, input: unknown) => Promise<T>, reload: () => void) {
  const dialog = document.createElement('dialog');
  dialog.className = 'review-dialog native-delete';
  dialog.setAttribute('aria-label', '从钉钉删除待办');
  dialog.innerHTML = `<h2>从钉钉删除待办？</h2>
    <div class="native-preview"></div>
    <p class="review-error" role="status">正在核对创建人、执行人和参与人…</p>
    <div class="review-controls">
      <button class="btn" type="button" autofocus>取消</button>
      <button class="btn danger" type="button" disabled>确认删除</button>
    </div>`;
  const cancel = dialog.querySelector<HTMLButtonElement>('button')!;
  const confirm = dialog.querySelector<HTMLButtonElement>('.danger')!;
  const status = dialog.querySelector<HTMLElement>('[role=status]')!;
  cancel.onclick = () => dialog.close();
  dialog.oncancel = event => { if (cancel.disabled) event.preventDefault(); };
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
  function finish(message: string, success = false) {
    if (!dialog.open) return;
    status.textContent = message;
    if (success) status.className = 'native-success';
    dialog.removeAttribute('aria-busy');
    confirm.remove();
    cancel.disabled = false;
    cancel.textContent = '关闭';
    cancel.focus();
    reload();
  }
  dialog.setAttribute('aria-busy', 'true');
  try {
    const item = await call<DeletePreview>('prepareNativeTodoDelete', { key });
    if (!dialog.open) return;
    dialog.querySelector('.native-preview')!.innerHTML = `<strong>${esc(item.title)}</strong>
      <p class="muted">${esc(item.account)}</p>
      <p class="muted">${item.createdAt ? '创建于 ' + dateTime.format(item.createdAt) + ' · ' : ''}
      ${item.dueAt ? dueLabel(item.dueAt, Date.now()) : '未设截止时间'}</p>
      <p>这条待办将从钉钉删除，无法在 Titan 恢复。相关审批、报销或考勤仍需在原系统办理。</p>`;
    dialog.removeAttribute('aria-busy');
    status.textContent = '';
    confirm.disabled = false;
    confirm.onclick = async () => {
      if (confirm.disabled) return;
      cancel.disabled = confirm.disabled = true;
      dialog.setAttribute('aria-busy', 'true');
      status.textContent = '正在删除并回查钉钉…';
      try {
        const result = await call<{ deleted: boolean }>('confirmNativeTodoDelete',
          { key, confirmationSecret: item.confirmationSecret });
        if (result.deleted !== true) throw new Error('删除结果未确认，请先在钉钉核对。');
        finish('已从钉钉删除此待办。', true);
      } catch (error) {
        finish(error instanceof Error ? error.message : '删除结果未确认，请先在钉钉核对。');
      }
    };
  } catch (error) {
    finish(error instanceof Error ? error.message : '无法核实待办，请刷新重试。');
  }
}

export function nativeView(preset: string) {
  const title = preset || '钉钉原生待办';
  document.body.dataset.view = 'native';
  document.title = title;
  document.querySelector('.brand-title')!.textContent = title;
  for (const id of ['copy-today', 'send-today']) document.getElementById(id)!.hidden = true;
  const refresh = document.querySelector<HTMLButtonElement>('#sync-button')!;
  const chips = document.getElementById('chips')!;
  const search = document.querySelector<HTMLInputElement>('#search')!;
  const views = document.getElementById('views')!;
  const list = document.getElementById('task-list')!;
  const subtitle = document.getElementById('subtitle')!;
  document.getElementById('search-wrap')!.hidden = false;
  search.placeholder = '搜索任务标题';
  search.setAttribute('aria-label', search.placeholder);
  views.setAttribute('aria-label', '筛选' + title);
  let filter = '全部';
  let data: (NativeList & { account: string }) | undefined;

  function clear(message: string) {
    checkNativeDetail();
    data = undefined;
    filter = '全部';
    search.value = '';
    chips.replaceChildren();
    list.replaceChildren();
    views.replaceChildren();
    subtitle.textContent = message;
    refresh.disabled = false;
    refresh.textContent = '刷新';
  }

  function render() {
    if (!data) return;
    const now = Date.now();
    const match = (row: NativeTodo, key: string) => key === deadline(row.dueAt, now) ||
      key === row.stage || key === categoryLabels[row.category];
    const rows = data.items.filter(row => (!preset || match(row, preset)) &&
      row.title.toLowerCase().includes(search.value.trim().toLowerCase()));
    const byTime = preset === '已逾期' || preset === '今日截止';
    const selections = ['全部', ...(byTime ? [] : ['已逾期', '今日截止']),
      ...(preset && !byTime ? [] : categories.map(key => categoryLabels[key]))];
    if (!selections.includes(filter)) filter = '全部';
    const matches = (key: string) => rows.filter(row => key === '全部' || match(row, key));
    views.innerHTML = selections.map(key => `<button class="view ${filter === key ? 'active' : ''}" type="button"
      data-filter="${esc(key)}" aria-pressed="${filter === key}">${esc(key)}<span class="count">${matches(key).length}</span></button>`).join('');
    chips.innerHTML = `<button class="chip account" type="button" data-oa="${overviewRef}">${esc(data.account || '管理钉钉账号')}</button>`;
    subtitle.textContent = '仅显示当前组织由我执行的未完成任务 · ' +
      '仅本人创建且无其他参与人的待办可尝试删除';
    const results = matches(filter);
    list.innerHTML = (data.warning ? `<p class="oa-warning" role="status">${esc(data.warning)}</p>` : '') +
      (results.length ? nativeRows(results, now) : data.warning ? '' :
        `<p class="empty">${filter === '全部' && !search.value ? '暂无待处理的' + title : '没有符合条件的任务'}</p>`);
  }

  views.addEventListener('click', event => {
    const key = (event.target as HTMLElement).closest<HTMLElement>('[data-filter]')?.dataset.filter;
    if (key) { filter = key; render(); views.querySelector<HTMLElement>('.active')?.focus(); }
  });
  search.addEventListener('input', render);
  clear('正在核实当前组织的待办…');
  return {
    clear,
    async load(read: () => Promise<NativeList & { account: string }>, current: () => boolean) {
      refresh.disabled = true;
      refresh.textContent = '刷新中…';
      try {
        const next = await read();
        if (!current()) return;
        if (data?.account !== next.account) clear('');
        checkNativeDetail(next);
        data = next;
        render();
      } catch {
        if (current()) clear('无法核实待办，请在流程总览检查账号后刷新。');
      } finally {
        if (current()) { refresh.disabled = false; refresh.textContent = '刷新'; }
      }
    },
  };
}
