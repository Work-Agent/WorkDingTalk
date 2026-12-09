import { copiedRef, overviewRef, pendingRef, submittedRef } from './approval.js';
import { applicationPrefix } from './application-contract.js';
import { button, call, node, openResource } from './live-page.js';
import { overviewRecordsRef, overviewRecordsView, timingDay, type ApprovalOverview, type ApprovalProgress, type ApprovalTimingRow,
  type FlowQueue, type OverviewRecords } from './overview-contract.js';

const localDate = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function duration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (!minutes) return '不足 1 分钟';
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  return days ? days + ' 天' + (hours % 24 ? ' ' + hours % 24 + ' 小时' : '') :
    [hours ? hours + ' 小时' : '', minutes % 60 ? minutes % 60 + ' 分钟' : ''].filter(Boolean).join(' ');
}

function link(label: string, ref: string, style?: string) {
  return button(label, () => openResource({ ref, title: label }), style);
}

export function approvalNavigation(ref: string): void {
  if (ref.startsWith(applicationPrefix)) return;
  const home = document.querySelector('main');
  if (!home) return;
  const records = overviewRecordsView(ref);
  const current = ref === copiedRef ? overviewRef : records ? (records.kind === 'handled' ? pendingRef : submittedRef) : ref;
  const nav = node('nav', undefined, 'oa-nav');
  nav.setAttribute('aria-label', '审批导航');
  const choices = current === pendingRef
    ? [['流程总览', overviewRef], ['待我处理', pendingRef], ['我发起的', submittedRef]]
    : [['流程总览', overviewRef], ['我发起的', submittedRef]];
  for (const [title, destination] of choices as Array<[string, string]>) {
    const control = link(title, destination);
    if (destination === current) control.setAttribute('aria-current', destination === ref ? 'page' : 'location');
    nav.append(control);
  }
  home.append(nav);
}

export function approvalSubNavigation(ref: string, mount: HTMLElement): void {
  const records = overviewRecordsView(ref);
  const isApprover = ref === pendingRef || records?.kind === 'handled';
  const choices = isApprover
    ? [['待我审批', pendingRef], ['我已处理', overviewRecordsRef('handled')]]
    : [['全部', submittedRef], ['审批中', overviewRecordsRef('active')], ['已办结', overviewRecordsRef('finished')]];
  const group = node('div', undefined, 'oa-subnav');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', '审批分类');
  for (const [label, destination] of choices as Array<[string, string]>) {
    const control = link(label, destination);
    if (destination === ref || (records?.period && destination === overviewRecordsRef(records.kind))) {
      control.setAttribute('aria-current', 'page');
    }
    group.append(control);
  }
  mount.append(group);
}

function renderProgress(mount: HTMLElement, progress: ApprovalProgress, detailed = false): void {
  if (!progress.steps.length) {
    mount.append(node('p', '钉钉未返回当前待处理节点。', 'muted'));
  }
  for (const step of progress.steps) {
    const line = node('div', undefined, 'oa-step');
    line.append(node('strong', step.node ?? '节点名称暂不可见'),
      node('span', step.approver ? '等 ' + step.approver + ' 审批' : '审批人姓名暂不可见', 'muted'));
    if (step.beganAt === undefined) line.append(node('span', '节点停留时间暂不可见', 'muted'));
    else {
      const wait = progress.readAt - step.beganAt;
      line.append(node('span', '本节点已等 ' + duration(wait), wait > timingDay ? 'oa-wait' : 'muted'));
      if (detailed) line.append(node('span', '到达时间 ' + localDate.format(step.beganAt), 'muted'));
    }
    mount.append(line);
  }
  if (progress.submittedAt !== undefined && progress.submittedAt <= progress.readAt) {
    mount.append(node('p', '提交至今 ' + duration(progress.readAt - progress.submittedAt), 'muted'));
  }
}

export function showApprovalProgress(mount: HTMLElement): void {
  const section = node('div', undefined, 'oa-document-progress');
  const results = node('div', undefined, 'oa-progress');
  section.append(node('h2', '当前审批进度'), results);
  mount.append(section);
  const load = async () => {
    results.replaceChildren(node('p', '正在读取待审批节点…', 'muted'));
    try {
      const progress = await call<ApprovalProgress>('approvalProgress');
      results.replaceChildren();
      const rail = flowRail({ ref: '', title: '', status: 'RUNNING', progress }, 'started');
      rail.classList.add('flow-rail-document');
      if (progress.steps.length) results.append(rail);
      renderProgress(results, progress, true);
    } catch {
      results.replaceChildren(node('p', '当前审批进度读取失败。', 'muted'), button('重试', load));
    }
  };
  void load();
}

function timingRow(row: ApprovalTimingRow, showProgress: boolean, readAt: number): HTMLElement {
  const card = node('li', undefined, 'oa-record');
  card.append(button(row.title, () => openResource(row), 'oa-open-record'));
  if (row.applicant) card.append(node('p', row.applicant, 'muted'));
  if (showProgress) {
    const info = node('div', undefined, 'oa-progress');
    if (row.progress) renderProgress(info, row.progress);
    else {
      info.append(node('p', '当前节点和审批人暂不可见。', 'muted'));
      if (row.submittedAt !== undefined && row.submittedAt <= readAt) {
        info.append(node('p', '提交至今 ' + duration(readAt - row.submittedAt), 'muted'));
      }
    }
    card.append(info);
  } else {
    const date = row.finishedAt ?? row.submittedAt;
    if (date !== undefined) card.append(node('p', (row.finishedAt !== undefined ? '流程办结 ' : '提交 ') + localDate.format(date), 'muted'));
  }
  return card;
}

type FlowScope = 'started' | 'pending';
type FlowFilter = 'all' | 'active' | 'waiting' | 'closed';

const flowLabels: Record<FlowScope, string> = { started: '我发起的', pending: '待我处理' };
const flowFilters: Record<FlowFilter, string> = { all: '全部状态', active: '进行中', waiting: '等待超 24 小时', closed: '已结束' };

function focusStep(row: ApprovalTimingRow) {
  return row.progress?.steps.reduce<ApprovalProgress['steps'][number] | undefined>((first, step) =>
    !first || (step.beganAt ?? Infinity) < (first.beganAt ?? Infinity) ? step : first, undefined);
}

function nodeWait(row: ApprovalTimingRow) {
  const beganAt = focusStep(row)?.beganAt;
  return beganAt === undefined ? undefined : row.progress!.readAt - beganAt;
}

function flowState(row: ApprovalTimingRow, scope: FlowScope) {
  if (scope === 'pending') return '待我处理';
  switch (row.status) {
    case 'RUNNING': return '进行中';
    case 'COMPLETED': return '已办结';
    case 'TERMINATED': return '已终止';
    case 'CANCELED': return '已撤销';
    default: return row.finishedAt === undefined ? '状态暂不可见' : '已结束';
  }
}

function isRunning(row: ApprovalTimingRow, scope: FlowScope) {
  return scope === 'pending' || row.status === 'RUNNING';
}

function flowRail(row: ApprovalTimingRow, scope: FlowScope) {
  const running = isRunning(row, scope);
  const rail = node('ol', undefined, 'flow-rail');
  rail.setAttribute('aria-label', '钉钉流程进度');
  function step(title: string, subtitle?: string, current = false) {
    const item = node('li', undefined, current ? 'flow-current' : undefined);
    if (current) item.setAttribute('aria-current', 'step');
    item.append(node('strong', title));
    if (subtitle) item.append(node('span', subtitle));
    rail.append(item);
  }
  const submittedAt = row.progress?.submittedAt ?? row.submittedAt;
  if (submittedAt !== undefined) step('已提交', localDate.format(submittedAt));
  for (const event of row.progress?.completed ?? []) {
    step(event.node ?? '已处理节点', localDate.format(event.completedAt));
  }
  if (running) {
    const all = row.progress?.steps ?? [];
    for (const current of all) step(current.node ?? '节点名称暂不可见', current.approver ?? (scope === 'pending' ? '由你处理' : '处理人暂不可见'), true);
    if (!all.length) step('当前节点暂不可见', undefined, true);
  } else step(flowState(row, scope), row.finishedAt === undefined ? undefined : localDate.format(row.finishedAt));
  return rail;
}

function flowFeature(row: ApprovalTimingRow | undefined, scope: FlowScope, data: FlowQueue | undefined, selected = false) {
  const feature = node('section', undefined, 'flow-feature');
  if (!row) {
    feature.classList.add('flow-idle');
    const title = scope === 'pending' ? '暂无待我处理的流程' : '暂无进行中的流程';
    feature.append(node('p', flowLabels[scope], 'flow-kicker'), node('h2', data ? title : '钉钉流程暂不可见'),
      node('p', data ? '新流程的当前节点、处理人和等待时长会显示在这里。' : '点击刷新可重新读取钉钉数据。'));
    return feature;
  }

  const current = focusStep(row);
  const running = isRunning(row, scope);
  const wait = nodeWait(row);
  const largest = Math.max(-1, ...(data?.rows ?? []).map((item) => nodeWait(item) ?? -1));
  const caption = !running ? '流程记录' : wait !== undefined && wait === largest && !selected && !data?.unmeasured && !data?.partial
    ? '当前等待最久' : '当前跟进';
  const copy = node('div', undefined, 'flow-feature-copy');
  const title = node('h2', row.subject ? [row.template, row.subject].filter(Boolean).join(' · ') : row.title);
  title.tabIndex = -1;
  copy.append(node('p', caption, 'flow-kicker'), title);
  if (running) {
    copy.append(node('p', wait === undefined ? '等待时长暂不可见' : duration(wait), 'flow-wait-value'));
    if (current?.beganAt !== undefined) copy.append(node('p', '进入当前节点 · ' + localDate.format(current.beganAt), 'flow-feature-detail'));
  } else {
    copy.append(node('p', flowState(row, scope), 'flow-wait-value'));
    if (row.finishedAt !== undefined) copy.append(node('p', '结束于 ' + localDate.format(row.finishedAt), 'flow-feature-detail'));
  }

  const detail = node('div', undefined, 'flow-feature-route');
  const header = node('div', undefined, 'flow-route-header');
  header.append(node('strong', '流程进度'), node('span', flowState(row, scope)));
  detail.append(header, flowRail(row, scope));
  const footer = node('div', undefined, 'flow-feature-footer');
  const summary = current
    ? (current.node ?? '节点名称暂不可见') + ' · ' + (current.approver ? '等待 ' + current.approver + ' 处理' : scope === 'pending' ? '等待你处理' : '处理人暂不可见')
    : running ? '钉钉暂未返回当前节点详情。' : '查看原单可核对完整结果。';
  footer.append(node('p', summary), button('打开原单', () => openResource(row), 'flow-document-link'));
  detail.append(footer);
  feature.append(copy, detail);
  return feature;
}

async function showOverview(mount: HTMLElement): Promise<void> {
  let latest = 0;
  let scope: FlowScope = 'started';
  let filter: FlowFilter = 'all';
  let query = '';
  let page = 0;
  let selected: string | undefined;
  let data: ApprovalOverview | undefined;
  const pageSize = 7;

  const display = node('div', undefined, 'flow-dashboard');
  const notice = node('p', undefined, 'muted oa-notice');
  notice.setAttribute('role', 'status');
  const refresh = button('刷新', () => load(true));
  const heading = node('header', undefined, 'flow-heading');
  const titles = node('div');
  const description = node('p', '跟进我发起的流程，查看当前节点、处理人和等待时长。', 'muted');
  titles.append(node('h1', '流程总览'), description);
  heading.append(titles, refresh);
  const featured = node('div');
  const list = node('section', undefined, 'flow-list');
  const listHeader = node('header', undefined, 'flow-list-header');
  const counts = node('div');
  const listTitle = node('h2', '我发起的流程');
  listTitle.id = 'flow-list-title';
  list.setAttribute('aria-labelledby', listTitle.id);
  const summary = node('p', undefined, 'muted');
  counts.append(listTitle, summary);
  const tools = node('div', undefined, 'flow-tools');
  const search = node('input');
  search.type = 'search';
  search.name = 'flow-search';
  search.placeholder = '搜索流程、节点或处理人…';
  search.setAttribute('aria-label', '搜索流程');
  const state = node('select');
  state.name = 'flow-state';
  state.setAttribute('aria-label', '筛选流程状态');
  for (const [value, title] of Object.entries(flowFilters)) state.append(new Option(title, value));
  tools.append(search, state);
  listHeader.append(counts, tools);
  const scopeBar = node('div', undefined, 'flow-scopes');
  scopeBar.setAttribute('role', 'group');
  scopeBar.setAttribute('aria-label', '流程范围');
  const scopeButtons = (['started', 'pending'] as const).map((value) => button(flowLabels[value], async () => {
    scope = value;
    filter = 'all';
    state.value = filter;
    changed();
  }));
  scopeBar.append(...scopeButtons);
  const rows = node('div');
  const pager = node('div', undefined, 'flow-pager');
  const previous = button('上一页', async () => { page--; render(); });
  const pagination = node('span', undefined, 'muted');
  const next = button('下一页', async () => { page++; render(); });
  const history = link('全部发起记录', submittedRef, 'oa-text-button');
  const handled = link('查看已处理', overviewRecordsRef('handled'), 'oa-text-button');
  pager.append(previous, pagination, next, history, handled);
  scopeBar.hidden = pager.hidden = true;
  list.append(listHeader, scopeBar, rows, pager);
  display.append(featured, list);
  mount.replaceChildren(heading, notice, display);

  function changed() {
    selected = undefined;
    page = 0;
    render();
  }
  search.addEventListener('input', () => { query = search.value.trim().toLocaleLowerCase(); changed(); });
  state.addEventListener('change', () => { filter = state.value as FlowFilter; changed(); });

  function render() {
    if (!data) return;
    const hasPending = Boolean(data.pending?.total);
    if (scope === 'pending' && !hasPending) scope = 'started';
    const queue = data[scope];
    scopeBar.hidden = !hasPending;
    for (const [index, value] of (['started', 'pending'] as const).entries()) {
      scopeButtons[index]!.textContent = flowLabels[value] + (value === 'pending' ? ' ' + data.pending?.total : '');
      scopeButtons[index]!.setAttribute('aria-pressed', String(value === scope));
    }
    description.textContent = hasPending ? '跟进我发起的流程，也可查看钉钉分配给我的待办。' : '跟进我发起的流程，查看当前节点、处理人和等待时长。';
    listTitle.textContent = scope === 'pending' ? '待我处理的流程' : '我发起的流程';
    summary.textContent = queue ? [((queue.partial ? '已读 ' : '') + (scope === 'pending' ? '待我处理 ' : '进行中 ') + queue.total + ' 件'),
      '等待超 24 小时 ' + queue.long + ' 件', queue.unmeasured ? queue.unmeasured + ' 件等待时长暂不可见' : ''].filter(Boolean).join(' · ')
      : '钉钉暂时未返回列表。';
    const source = queue?.rows ?? [];
    const focus = source.find((row) => row.ref === selected) ?? source.find((row) => isRunning(row, scope));
    featured.replaceChildren(flowFeature(focus, scope, queue, selected !== undefined));
    const matches = source.filter((row) => {
      const active = isRunning(row, scope);
      if (filter === 'active' && !active || filter === 'closed' && (active || row.finishedAt === undefined && row.status !== 'COMPLETED' && row.status !== 'TERMINATED' && row.status !== 'CANCELED')
        || filter === 'waiting' && (!active || (nodeWait(row) ?? -1) <= timingDay)) return false;
      return !query || [row.title, row.subject, row.template, row.applicant, ...row.progress?.steps.flatMap((step) => [step.node, step.approver]) ?? []]
        .filter(Boolean).join(' ').toLocaleLowerCase().includes(query);
    });
    const pageCount = Math.ceil(matches.length / pageSize);
    page = Math.min(page, Math.max(0, pageCount - 1));
    previous.hidden = page === 0;
    next.hidden = page + 1 >= pageCount;
    pagination.textContent = pageCount > 1 ? '第 ' + (page + 1) + ' / ' + pageCount + ' 页' : '';
    history.hidden = scope !== 'started' || !data.started?.hasHistory;
    handled.hidden = scope !== 'pending';
    pager.hidden = previous.hidden && next.hidden && history.hidden && handled.hidden;
    if (!matches.length) {
      rows.replaceChildren(node('p', query || filter !== 'all' ? '没有符合条件的流程。' : queue ? '暂无流程记录。' : '流程列表读取失败，可点击刷新。', 'flow-empty muted'));
      return;
    }

    const table = node('table', undefined, 'flow-table');
    table.setAttribute('aria-labelledby', listTitle.id);
    const headers = table.createTHead().insertRow();
    for (const title of ['流程', '状态', '当前节点与处理人', '节点已等']) {
      const cell = node('th', title);
      cell.scope = 'col';
      headers.append(cell);
    }
    const body = table.createTBody();
    for (const row of matches.slice(page * pageSize, (page + 1) * pageSize)) {
      const line = body.insertRow();
      line.classList.toggle('flow-selected', row.ref === focus?.ref);
      const current = focusStep(row);
      const running = isRunning(row, scope);
      const wait = nodeWait(row);
      const title = button(row.subject ?? row.title, async () => {
        selected = row.ref;
        render();
        featured.querySelector('h2')?.focus({ preventScroll: true });
        featured.scrollIntoView({ block: 'nearest' });
      }, 'flow-title-button');
      title.setAttribute('aria-pressed', String(row.ref === focus?.ref));
      line.insertCell().append(title);
      if (row.template && (row.subject || !row.title.includes(row.template))) line.cells[0]!.append(node('small', row.template, 'muted'));
      line.insertCell().append(node('span', flowState(row, scope), 'flow-pill' + (running ? '' : ' flow-pill-closed')));
      const detail = line.insertCell();
      detail.append(node('span', running ? current?.node ?? '节点名称暂不可见' : row.finishedAt === undefined ? '—' : '结束于 ' + localDate.format(row.finishedAt)));
      if (running) detail.append(node('small', current?.approver ? '等 ' + current.approver + ' 处理'
        : scope === 'pending' ? '等待你处理' : '处理人暂不可见', 'muted'));
      line.insertCell().append(node('span', running ? wait === undefined ? '暂无时间' : duration(wait) : '—',
        wait !== undefined && wait > timingDay ? 'flow-late' : undefined));
    }
    rows.replaceChildren(table);
  }

  async function load(force = false) {
    const request = ++latest;
    display.setAttribute('aria-busy', 'true');
    notice.textContent = '正在读取钉钉流程…';
    try {
      const incoming = await call<ApprovalOverview>('approvalOverview', force ? { refresh: 'true' } : {});
      if (request !== latest) return;
      data = incoming;
      notice.textContent = '读取于 ' + localDate.format(incoming.readAt);
      render();
    } catch (error) {
      if (request === latest) notice.textContent = error instanceof Error ? error.message : '流程总览读取失败，请刷新。';
    } finally {
      if (request === latest) display.removeAttribute('aria-busy');
    }
  }
  await load();
}

export async function showOverviewPage(ref: string, mount: HTMLElement): Promise<boolean> {
  if (ref === overviewRef) {
    await showOverview(mount);
    return true;
  }
  const view = overviewRecordsView(ref);
  if (!view) return false;
  const title = { handled: '我已处理', active: '审批中', finished: '已办结' }[view.kind];
  const list = node('ul', undefined, 'oa-panel oa-records oa-list');
  const status = node('p', view.period ? '近 ' + view.period + ' 天' : '', 'muted');
  status.setAttribute('role', 'status');
  const pager = node('div', undefined, 'actions');
  const previous = button('上一页', () => load(index - 1));
  const next = button('下一页', () => load(index + 1));
  const retry = button('重试', () => load(requested));
  let index = 1;
  let requested = 1;
  previous.hidden = next.hidden = retry.hidden = true;
  pager.append(previous, next, retry);
  const heading = node('header', undefined, 'oa-page-heading');
  heading.append(node('h1', title));
  approvalSubNavigation(ref, heading);
  if (view.period) heading.append(link('查看全部时间', overviewRecordsRef(view.kind), 'oa-text-button'));
  mount.replaceChildren(heading, status, list, pager);

  async function load(page: number) {
    requested = page;
    status.textContent = '正在读取…';
    previous.disabled = next.disabled = true;
    retry.hidden = true;
    try {
      const result = await call<OverviewRecords>('overviewRecords', { page });
      index = page;
      list.replaceChildren(...result.rows.map((row) => timingRow(row, view!.kind === 'active', Date.now())));
      if (!result.rows.length) list.append(node('li', '这个范围内暂时没有记录。', 'muted'));
      status.textContent = [view!.period ? '近 ' + view!.period + ' 天' : '', '第 ' + page + ' 页',
        result.hasMore && result.limited ? '钉钉返回分页上限' : ''].filter(Boolean).join(' · ');
      previous.hidden = page <= 1;
      next.hidden = !result.hasMore || result.limited;
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : '审批记录读取失败，请重试。';
      retry.hidden = false;
    } finally { previous.disabled = next.disabled = false; }
  }
  await load(1);
  return true;
}
