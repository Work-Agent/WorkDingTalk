import { copiedRef, overviewRef, pendingRef, relatedRef, submittedRef } from './approval.js';
import { applicationPrefix } from './application-contract.js';
import { button, call, node, openResource, showDingTalkReauthorization, showList } from './live-page.js';
import { longestFlowWait, overviewRecordsRef, overviewRecordsView, relatedFlowQueue, timingDay,
  type ApprovalOverview, type ApprovalProgress, type ApprovalTimingRow, type FlowQueue, type FlowRole,
  type OverviewRecords } from './overview-contract.js';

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
  const current = ref === copiedRef || ref === pendingRef || records?.kind === 'handled' ? relatedRef
    : records ? submittedRef : ref;
  const nav = node('nav', undefined, 'oa-nav');
  nav.setAttribute('aria-label', '审批导航');
  const choices = [['流程总览', overviewRef], ['我发起的', submittedRef], ['与我相关', relatedRef]] as const;
  for (const [title, destination] of choices) {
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
      const rail = flowRail({ ref: '', title: '', status: 'RUNNING', progress }, 'related');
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

type FlowScope = 'related' | 'pending' | 'handled' | 'copied';
type FlowFilter = 'all' | 'active' | 'waiting' | 'closed';

const flowScopes = ['related', 'pending', 'handled', 'copied'] as const;
const flowLabels: Record<FlowScope, string> = { related: '全部', pending: '待我处理', handled: '我已处理', copied: '抄送给我' };
const roleLabels: Record<FlowRole, string> = { started: '我发起的', pending: flowLabels.pending, handled: flowLabels.handled };
const flowFilters: Record<FlowFilter, string> = { all: '全部状态', active: '进行中', waiting: '等待超 24 小时', closed: '已结束' };

function focusStep(row: ApprovalTimingRow) {
  return row.progress?.steps.reduce<ApprovalProgress['steps'][number] | undefined>((first, step) =>
    !first || (step.beganAt ?? Infinity) < (first.beganAt ?? Infinity) ? step : first, undefined);
}

function awaitingMe(row: ApprovalTimingRow, scope: FlowScope) {
  return scope === 'pending' || (scope === 'related' && row.roles?.includes('pending'));
}

function flowState(row: ApprovalTimingRow, scope: FlowScope) {
  if (awaitingMe(row, scope)) return '待我处理';
  switch (row.status) {
    case 'RUNNING': return '进行中';
    case 'COMPLETED': return '已办结';
    case 'TERMINATED': return '已终止';
    case 'CANCELED': return '已撤销';
    default: return row.finishedAt === undefined ? '状态暂不可见' : '已结束';
  }
}

function isRunning(row: ApprovalTimingRow, scope: FlowScope) {
  return awaitingMe(row, scope) || row.status === 'RUNNING';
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
    for (const current of all) step(current.node ?? '节点名称暂不可见', current.approver ?? (awaitingMe(row, scope) ? '由你处理' : '处理人暂不可见'), true);
    if (!all.length) step('当前节点暂不可见', undefined, true);
  } else step(flowState(row, scope), row.finishedAt === undefined ? undefined : localDate.format(row.finishedAt));
  return rail;
}

function flowFeature(row: ApprovalTimingRow | undefined, scope: FlowScope, data: FlowQueue | undefined, selected = false) {
  const feature = node('section', undefined, 'flow-feature');
  if (!row) {
    feature.classList.add('flow-idle');
    const title = scope === 'pending' ? '暂无待我处理的流程' : '暂无进行中的流程';
    feature.append(node('h2', data ? title : '钉钉流程暂不可见'),
      node('p', data ? '新流程的当前节点、处理人和等待时长会显示在这里。' : '点击刷新可重新读取钉钉数据。'));
    return feature;
  }

  const current = focusStep(row);
  const running = isRunning(row, scope);
  const wait = longestFlowWait(row);
  const largest = Math.max(-1, ...(data?.rows ?? []).map((item) => longestFlowWait(item) ?? -1));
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
    ? (current.node ?? '节点名称暂不可见') + ' · ' + (current.approver ? '等待 ' + current.approver + ' 处理' : awaitingMe(row, scope) ? '等待你处理' : '处理人暂不可见')
    : running ? '钉钉暂未返回当前节点详情。' : '查看原单可核对完整结果。';
  footer.append(node('p', summary), button('打开原单', () => openResource(row), 'flow-document-link'));
  detail.append(footer);
  feature.append(copy, detail);
  return feature;
}

function flowTable(rows: ApprovalTimingRow[], scope: FlowScope, label: string, select?: (row: ApprovalTimingRow) => void, focused?: string) {
  const table = node('table', undefined, 'flow-table');
  table.setAttribute('aria-label', label);
  const headers = table.createTHead().insertRow();
  for (const text of ['流程', '状态', '当前节点与处理人', '节点已等']) {
    const cell = node('th', text);
    cell.scope = 'col';
    headers.append(cell);
  }
  const body = table.createTBody();
  for (const row of rows) {
    const line = body.insertRow();
    line.classList.toggle('flow-selected', row.ref === focused);
    const current = focusStep(row);
    const running = isRunning(row, scope);
    const wait = longestFlowWait(row);
    const title = button(row.subject ?? row.title, async () => {
      if (select) select(row);
      else await openResource(row);
    }, 'flow-title-button');
    if (select) title.setAttribute('aria-pressed', String(row.ref === focused));
    const name = line.insertCell();
    name.append(title);
    if (row.template && (row.subject || !row.title.includes(row.template))) name.append(node('small', row.template, 'muted'));
    if (!select && row.roles?.length) name.append(node('small', row.roles.map((role) => roleLabels[role]).join(' · '), 'muted'));
    line.insertCell().append(node('span', flowState(row, scope), 'flow-pill' + (running ? '' : ' flow-pill-closed')));
    const detail = line.insertCell();
    detail.append(node('span', running ? current?.node ?? '节点名称暂不可见' : row.finishedAt === undefined ? '—' : '结束于 ' + localDate.format(row.finishedAt)));
    if (running) detail.append(node('small', current?.approver ? '等 ' + current.approver + ' 处理'
      : awaitingMe(row, scope) ? '等待你处理' : '处理人暂不可见', 'muted'));
    line.insertCell().append(node('span', running ? wait === undefined ? '暂无时间' : duration(wait) : '—',
      wait !== undefined && wait > timingDay ? 'flow-late' : undefined));
  }
  return table;
}

function dashboard(mount: HTMLElement, data: ApprovalOverview) {
  const queue = relatedFlowQueue(data);
  if (!queue) {
    mount.replaceChildren(flowFeature(undefined, 'related', undefined));
    return;
  }
  const active = queue.rows.filter((row) => isRunning(row, 'related'));
  const mine = active.filter((row) => awaitingMe(row, 'related'));
  const waiting = active.filter((row) => !awaitingMe(row, 'related'));
  const featured = node('div');
  const sections = node('div', undefined, 'flow-attention');
  const queues = [
    { title: '需要我处理', rows: mine, empty: data.pending ? '暂无待处理流程。' : '待办暂时无法读取。',
      link: '查看待办', ref: pendingRef },
    { title: '等他人处理', rows: waiting, empty: queue.partial ? '当前已读数据中暂无等待他人的流程。' : '暂无等待他人的流程。',
      link: '查看相关流程', ref: relatedRef },
  ];

  function show(focus = active[0], selected = false) {
    featured.replaceChildren(flowFeature(focus, 'related', queue, selected));
    sections.replaceChildren(...queues.map(({ title, rows, empty, link: label, ref }) => {
      const panel = node('section', undefined, 'flow-list flow-lane');
      const header = node('header', undefined, 'flow-list-header');
      const titleGroup = node('div', undefined, 'flow-lane-title');
      titleGroup.append(node('h2', title));
      if (rows.length) titleGroup.append(node('span', String(rows.length) + ' 件', 'flow-lane-count'));
      header.append(titleGroup);
      if (rows.length) header.append(link(label, ref, 'oa-text-button'));
      panel.append(header);
      if (!rows.length) panel.append(node('p', empty, 'flow-empty muted'));
      else panel.append(flowTable(rows.slice(0, 3), 'related', title, (row) => {
        show(row, true);
        featured.querySelector('h2')?.focus({ preventScroll: true });
        featured.scrollIntoView({ block: 'nearest' });
      }, focus?.ref));
      return panel;
    }));
  }
  show();
  mount.replaceChildren(featured, sections);
}

async function showOverview(mount: HTMLElement, initialScope?: FlowScope): Promise<void> {
  const related = initialScope !== undefined;
  let latest = 0;
  let scope = initialScope ?? 'related';
  let filter: FlowFilter = 'all';
  let page = 0;
  let data: ApprovalOverview | undefined;
  const pageSize = 7;

  const heading = node('header', undefined, 'flow-heading');
  const titles = node('div');
  titles.append(node('h1', related ? '与我相关' : '流程总览'));
  if (!related) titles.append(node('p', '查看进行中的流程、当前节点和等待时长。', 'muted'));
  heading.append(titles, button('刷新', async () => {
    if (scope === 'copied') await showList(copied, copiedRef);
    else await load(true);
  }));

  const notice = node('p', undefined, 'muted oa-notice');
  notice.setAttribute('role', 'status');
  const display = node('div', undefined, 'flow-dashboard');
  const scopeBar = node('div', undefined, 'flow-scopes');
  scopeBar.setAttribute('role', 'group');
  scopeBar.setAttribute('aria-label', '流程范围');
  const scopeButtons = flowScopes.map((value) => button(flowLabels[value], () => selectScope(value)));
  scopeBar.append(...scopeButtons);

  const list = node('section', undefined, 'flow-list');
  const header = node('header', undefined, 'flow-list-header');
  const summary = node('p', undefined, 'muted');
  summary.setAttribute('role', 'status');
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
  header.append(summary, tools);
  const rows = node('div');
  const pager = node('div', undefined, 'flow-pager');
  const previous = button('上一页', async () => { page--; render(); });
  const pagination = node('span', undefined, 'muted');
  const next = button('下一页', async () => { page++; render(); });
  const history = link('全部发起记录', submittedRef, 'oa-text-button');
  const handled = link('全部已处理记录', overviewRecordsRef('handled'), 'oa-text-button');
  pager.append(previous, pagination, next, history, handled);
  const copied = node('div', undefined, 'flow-copied');
  pager.hidden = true;
  list.append(header, rows, pager);
  const relatedPanel = node('section', undefined, 'flow-related');
  relatedPanel.append(scopeBar, list);
  if (related) display.append(relatedPanel);
  mount.replaceChildren(heading, notice, display);

  function changed() {
    page = 0;
    render();
  }
  search.addEventListener('input', changed);
  state.addEventListener('change', () => { filter = state.value as FlowFilter; changed(); });

  function updateTabs() {
    for (const [index, value] of flowScopes.entries()) {
      const control = scopeButtons[index]!;
      control.textContent = flowLabels[value] + (value === 'pending' && data?.pending?.total ? ' ' + data.pending.total : '');
      control.setAttribute('aria-pressed', String(value === scope));
    }
  }

  async function selectScope(value: FlowScope) {
    scope = value;
    filter = 'all';
    state.value = filter;
    page = 0;
    updateTabs();
    if (value === 'copied') {
      notice.textContent = '';
      list.remove();
      relatedPanel.append(copied);
      await showList(copied, copiedRef);
    } else {
      copied.remove();
      relatedPanel.append(list);
      render();
      if (!data) await load();
    }
  }

  function render() {
    if (!data || scope === 'copied') return;
    if (!related) {
      dashboard(display, data);
      return;
    }
    updateTabs();
    const queue = scope === 'related' ? relatedFlowQueue(data) : data[scope];
    summary.textContent = queue ? [
      (queue.partial ? '已读取 ' : '') + (scope === 'pending' ? '待我处理 ' : '进行中 ') + queue.total + ' 件',
      queue.long ? '等待超 24 小时 ' + queue.long + ' 件' : '',
      queue.unmeasured ? queue.unmeasured + ' 件等待时长暂不可见' : '',
    ].filter(Boolean).join(' · ') : '钉钉暂时未返回列表。';
    const query = search.value.trim().toLocaleLowerCase();
    const matches = (queue?.rows ?? []).filter((row) => {
      const active = isRunning(row, scope);
      if (filter === 'active' && !active || filter === 'closed' && (active || row.finishedAt === undefined && row.status !== 'COMPLETED' && row.status !== 'TERMINATED' && row.status !== 'CANCELED')
        || filter === 'waiting' && (!active || (longestFlowWait(row) ?? -1) <= timingDay)) return false;
      return !query || [row.title, row.subject, row.template, row.applicant, ...row.progress?.steps.flatMap((step) => [step.node, step.approver]) ?? []]
        .filter(Boolean).join(' ').toLocaleLowerCase().includes(query);
    });
    const pageCount = Math.ceil(matches.length / pageSize);
    page = Math.min(page, Math.max(0, pageCount - 1));
    previous.hidden = page === 0;
    next.hidden = page + 1 >= pageCount;
    pagination.textContent = pageCount > 1 ? '第 ' + (page + 1) + ' / ' + pageCount + ' 页' : '';
    history.hidden = scope !== 'related' || !data.started?.hasHistory;
    handled.hidden = scope === 'pending' || !data.handled?.hasHistory;
    pager.hidden = previous.hidden && next.hidden && history.hidden && handled.hidden;
    rows.replaceChildren(matches.length
      ? flowTable(matches.slice(page * pageSize, (page + 1) * pageSize), scope, flowLabels[scope] + '流程')
      : node('p', query || filter !== 'all' ? '没有符合条件的流程。' : queue ? '暂无流程记录。' : '流程列表读取失败，可点击刷新。', 'flow-empty muted'));
  }

  async function load(force = false) {
    const request = ++latest;
    display.setAttribute('aria-busy', 'true');
    notice.textContent = '正在读取钉钉流程…';
    try {
      const incoming = await call<ApprovalOverview>('approvalOverview', force ? { refresh: 'true' } : {});
      if (request !== latest || !display.isConnected) return;
      const hasData = incoming.started || incoming.pending || incoming.handled;
      if (scope !== 'copied') notice.textContent = hasData ? '读取于 ' + localDate.format(incoming.readAt) : '钉钉暂时未返回流程数据。';
      if (!hasData && data) return;
      data = incoming;
      render();
    } catch (error) {
      if (request !== latest || !display.isConnected || showDingTalkReauthorization(error)) return;
      if (scope !== 'copied') notice.textContent = error instanceof Error ? error.message : '流程读取失败，请刷新。';
    } finally {
      if (request === latest) display.removeAttribute('aria-busy');
    }
  }
  if (related) await selectScope(scope);
  else await load();
}

export async function showOverviewPage(ref: string, mount: HTMLElement): Promise<boolean> {
  if (ref === overviewRef || ref === relatedRef || ref === copiedRef) {
    await showOverview(mount, ref === overviewRef ? undefined : ref === copiedRef ? 'copied' : 'related');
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
      if (showDingTalkReauthorization(error)) return;
      status.textContent = error instanceof Error ? error.message : '审批记录读取失败，请重试。';
      retry.hidden = false;
    } finally { previous.disabled = next.disabled = false; }
  }
  await load(1);
  return true;
}
