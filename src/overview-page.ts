import { copiedRef, overviewRef, pendingRef, relatedRef, submittedRef } from './approval.js';
import { applicationPrefix } from './application-contract.js';
import { approvalStatsTime, displayTimeZone } from './display-time.js';
import { button, call, node, openResource, showDingTalkReauthorization, showList } from './live-page.js';
import { flowElapsed, longestFlowWait, overviewRecordsRef, overviewRecordsView, relatedFlowQueue, timingDay,
  type ApprovalDurations, type OverviewPeriod, type ApprovalOverview, type ApprovalProgress, type ApprovalTimingRow, type FlowRole,
  type OverviewRecords } from './overview-contract.js';

const localDate = new Intl.DateTimeFormat('zh-CN', {
  timeZone: displayTimeZone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const overviewRefreshAfter = 60_000;
const newPendingWindow = 60 * 60_000;
const newPendingPreviewLimit = 3;
let overviewLifetime: AbortController | undefined;

function nodeLabel(step?: ApprovalProgress['steps'][number]) {
  return step?.node ?? (step?.assigneeIsApplicant ? '待发起人处理' : '钉钉未返回节点名称');
}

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
  home.querySelector('.page-context')?.after(nav);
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
    line.append(node('strong', nodeLabel(step)),
      node('span', step.approver ? '等 ' + step.approver + ' 处理' : '钉钉未返回处理人姓名', 'muted'));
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
const flowFilters: Record<FlowFilter, string> = { all: '全部状态', active: '进行中', waiting: '节点等待超 24 小时', closed: '已结束' };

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
    for (const current of all) step(nodeLabel(current), current.approver ?? (awaitingMe(row, scope) ? '由你处理' : '处理人暂不可见'), true);
    if (!all.length) step('当前节点暂不可见', undefined, true);
  } else step(flowState(row, scope), row.finishedAt === undefined ? undefined : localDate.format(row.finishedAt));
  return rail;
}

function flowTitle(row: ApprovalTimingRow) {
  return row.applicant && row.template ? row.applicant + ' · ' + row.template : row.title;
}

function newPendingRows(rows: ApprovalTimingRow[], readAt: number, firstSeen: ReadonlyMap<string, number>) {
  return rows.flatMap((row) => {
    const starts = (row.progress?.steps ?? []).flatMap(({ beganAt }) => beganAt === undefined ? [] : [beganAt]);
    const assignedAt = starts.length ? Math.max(...starts) : undefined;
    const detectedAt = firstSeen.get(row.ref);
    const submittedAt = row.progress?.submittedAt ?? row.submittedAt;
    const at = assignedAt ?? detectedAt ?? submittedAt;
    if (at === undefined || at > readAt || readAt - at >= newPendingWindow) return [];
    const label = assignedAt !== undefined ? '到达你的环节' : detectedAt !== undefined ? '发现于' : '提交于';
    return [{ row, at, label }];
  }).sort((left, right) => right.at - left.at);
}

function followUpPanel(mine: ApprovalTimingRow[], waiting: ApprovalTimingRow[], readAt: number,
  arrivals: ReturnType<typeof newPendingRows>): HTMLElement | undefined {
  const list = node('ul', undefined, 'flow-advice-list');
  if (arrivals.length) {
    const tip = node('li');
    const details = node('div', undefined, 'flow-new-pending');
    for (const { row, at, label } of arrivals.slice(0, newPendingPreviewLimit)) {
      const line = node('div');
      line.append(button(flowTitle(row), () => openResource(row), 'flow-title-button'),
        node('span', label + ' ' + localDate.format(at), 'muted'));
      details.append(line);
    }
    if (arrivals.length > newPendingPreviewLimit) details.append(link('查看待办', pendingRef, 'oa-text-button'));
    tip.append(node('strong', '新到待办' + (arrivals.length > 1 ? ' ' + arrivals.length + ' 件' : '')), details);
    list.append(tip);
  }
  const priority = mine[0];
  const elapsed = priority && flowElapsed(priority, readAt);
  if (priority && elapsed) {
    const elapsedLabel = elapsed.type === 'node' ? '本节点已等 ' : '提交至今 ';
    const tip = node('li');
    tip.append(node('strong', '优先核对'), button(flowTitle(priority), () => openResource(priority), 'flow-title-button'),
      node('span', elapsedLabel + duration(elapsed.ms) + '，当前由你处理。', 'muted'));
    list.append(tip);
  }
  const followUp = waiting.find((row) => focusStep(row)?.assigneeIsApplicant);
  if (followUp) {
    const tip = node('li');
    tip.append(node('strong', '找发起人跟进'), button(flowTitle(followUp), () => openResource(followUp), 'flow-title-button'),
      node('span', '当前任务由发起人处理，可打开原单核对是否仍需跟进。', 'muted'));
    list.append(tip);
  }
  if (!list.childElementCount) return;
  const panel = node('section', undefined, 'flow-advice');
  panel.append(node('h2', '跟进提示'), list);
  return panel;
}

function flowTable(rows: ApprovalTimingRow[], scope: FlowScope, label: string, readAt: number, inOverview = false) {
  const table = node('table', undefined, 'flow-table' + (inOverview ? ' flow-table-overview' : ''));
  table.setAttribute('aria-label', label);
  const headers = table.createTHead().insertRow();
  const columns = inOverview ? ['流程', '当前环节', '等谁处理', '已等多久'] : ['流程', '状态', '当前节点与处理人', '等待时间'];
  for (const text of columns) {
    const cell = node('th', text);
    cell.scope = 'col';
    headers.append(cell);
  }
  const body = table.createTBody();
  for (const row of rows) {
    const line = body.insertRow();
    const current = focusStep(row);
    const running = isRunning(row, scope);
    const title = flowTitle(row);
    const name = line.insertCell();
    name.append(button(title, () => openResource(row), 'flow-title-button'));
    if (row.subject && row.subject !== title) name.append(node('small', row.subject, 'muted'));
    if (!inOverview && row.roles?.length) name.append(node('small', row.roles.map((role) => roleLabels[role]).join(' · '), 'muted'));
    if (!inOverview) line.insertCell().append(node('span', flowState(row, scope), 'flow-pill' + (running ? '' : ' flow-pill-closed')));
    const detail = line.insertCell();
    if (inOverview) {
      detail.textContent = current?.node ?? '钉钉未返回环节';
      const handler = line.insertCell();
      handler.textContent = awaitingMe(row, scope) ? '你' : current?.approver
        ?? (current?.assigneeIsApplicant ? '发起人' : '钉钉未返回');
    } else {
      detail.append(node('span', running ? nodeLabel(current) : row.finishedAt === undefined ? '—' : '结束于 ' + localDate.format(row.finishedAt)));
    }
    if (running && !inOverview) {
      const handler = awaitingMe(row, scope) ? '由你处理' : current?.approver ? '等 ' + current.approver + ' 处理'
        : current?.assigneeIsApplicant ? undefined : '钉钉未返回处理人';
      if (handler) detail.append(node('small', handler, 'muted'));
    }
    if (running && row.lastReminder) detail.append(node('small', '本机催办 ' + localDate.format(row.lastReminder.at)
      + (row.lastReminder.accepted ? ' · 已受理' : ' · 待核对'), 'muted'));
    const timing = line.insertCell();
    for (const cell of line.cells) cell.dataset.label = columns[cell.cellIndex]!;
    const elapsed = running ? flowElapsed(row, readAt) : undefined;
    if (elapsed) {
      timing.append(node('strong', duration(elapsed.ms), elapsed.type === 'node' && elapsed.ms > timingDay ? 'flow-late' : undefined),
        node('small', elapsed.type === 'node' ? '本节点已等' : '提交至今', 'muted'));
    } else timing.append(node('span', running ? '钉钉未返回时间' : '—', 'muted'));
  }
  return table;
}

function dashboard(mount: HTMLElement, data: ApprovalOverview, firstSeen: ReadonlyMap<string, number>) {
  const queue = relatedFlowQueue(data);
  if (!queue) {
    mount.replaceChildren(node('p', '钉钉流程暂时无法读取。', 'flow-empty muted'));
    return;
  }
  const active = queue.rows.filter((row) => isRunning(row, 'related'));
  const byWait = (left: ApprovalTimingRow, right: ApprovalTimingRow) => {
    const a = flowElapsed(left, data.readAt);
    const b = flowElapsed(right, data.readAt);
    const bySource = Number(b?.type === 'node') - Number(a?.type === 'node');
    return bySource || (b?.ms ?? -1) - (a?.ms ?? -1);
  };
  const mine = active.filter((row) => awaitingMe(row, 'related')).sort(byWait);
  const canIdentifyWaiting = data.pending && !data.pending.partial;
  const waiting = canIdentifyWaiting ? active.filter((row) => !awaitingMe(row, 'related')).sort(byWait) : [];
  const queues = [
    { title: '需要我处理', rows: mine, empty: data.pending ? '暂无待处理流程。' : '待办暂时无法读取。',
      link: '查看待办', ref: pendingRef },
    { title: '等他人处理', rows: waiting, empty: !canIdentifyWaiting ? '待办未完整读取，暂时无法确认哪些流程在等他人。'
      : queue.partial ? '已读取的记录里暂无等待他人的流程。' : '暂无等待他人的流程。',
      link: '查看相关流程', ref: relatedRef },
  ];

  const sections = node('div', undefined, 'flow-attention');
  for (const { title, rows, empty, link: label, ref } of queues) {
    const panel = node('section', undefined, 'flow-list flow-lane');
    const header = node('header', undefined, 'flow-list-header');
    const titleGroup = node('div', undefined, 'flow-lane-title');
    titleGroup.append(node('h2', title));
    if (rows.length) {
      titleGroup.append(node('span', String(rows.length) + ' 件', 'flow-lane-count'));
      header.append(titleGroup, link(label, ref, 'oa-text-button'));
    } else header.append(titleGroup);
    panel.append(header, rows.length
      ? flowTable(rows, 'related', title, data.readAt, true)
      : node('p', empty, 'flow-empty muted'));
    sections.append(panel);
  }
  if ([...mine, ...waiting].some((row) => flowElapsed(row, data.readAt)?.type === 'submitted')) {
    sections.append(node('p', '钉钉未返回节点开始时间的单据，显示「提交至今」。', 'flow-time-note muted'));
  }
  const arrivals = newPendingRows(data.pending?.rows ?? [], data.readAt, firstSeen);
  const advice = followUpPanel(mine, waiting, data.readAt, arrivals);
  mount.replaceChildren(...(advice ? [advice, sections] : [sections]));
}

function durationPanel() {
  const panel = node('details', undefined, 'duration-panel');
  const summary = node('summary');
  summary.append(node('strong', '审批耗时统计'), node('span', '我发起的 · 按办结日期', 'muted'));
  const toolbar = node('div', undefined, 'duration-tools');
  const results = node('div', undefined, 'duration-results');
  const note = node('p', undefined, 'muted');
  note.setAttribute('role','status');
  let selected: OverviewPeriod = 7;
  let version = 0;
  const periods = [7,30] as const;
  const controls = periods.map(days => button('近 ' + days + ' 天', () => load(days)));
  toolbar.append(...controls, button('刷新统计', () => load(selected), 'oa-text-button'));
  panel.append(summary, toolbar, note, results);

  async function load(period: OverviewPeriod) {
    selected = period;
    const request = ++version;
    controls.forEach((control,i) => control.setAttribute('aria-pressed', String(periods[i] === selected)));
    results.replaceChildren();
    note.textContent = '正在核对本人办结记录…';
    try {
      const data = await call<ApprovalDurations>('approvalDurations', { period });
      if (!panel.isConnected || request !== version) return;
      note.textContent = [data.from + ' 至 ' + approvalStatsTime.format(data.readAt) + '（北京时间）',
        '按提交到办结的自然耗时计算', data.partial ? '仅统计已成功核验的部分记录' : '',
        data.unmeasured ? data.unmeasured + ' 件时间缺失或异常，未计入' : ''].filter(Boolean).join(' · ');
      if (!data.count || data.average === undefined || data.median === undefined) {
        results.append(node('p', '所选时间内暂无可统计的办结申请。', 'flow-empty muted'));
        return;
      }
      const metrics = node('div', undefined, 'duration-metrics');
      for (const [name, value] of [['有效办结',data.count + ' 件'],['平均耗时',duration(data.average)],
        ['中位耗时',duration(data.median)],['超过 24 小时',data.overDay + ' 件']] as const) {
        const cell = node('div');
        cell.append(node('span', name, 'muted'), node('strong',value));
        metrics.append(cell);
      }
      const types = node('div');
      types.append(node('h2','各类平均耗时'));
      const maximum = data.groups[0]?.average || 1;
      for (const group of data.groups) {
        const line = node('div', undefined, 'duration-group');
        const bar = node('progress');
        bar.max = maximum;
        bar.value = group.average;
        bar.setAttribute('aria-label',group.template + '平均耗时');
        bar.setAttribute('aria-valuetext',duration(group.average));
        line.append(node('span',group.template + ' · ' + group.count + ' 件'), bar, node('strong',duration(group.average)));
        types.append(line);
      }
      const slow = node('div');
      slow.append(node('h2','耗时最长的申请'));
      for (const order of data.longest) {
        const open = link(order.title,order.ref,'duration-link');
        open.append(node('small', approvalStatsTime.format(order.finishedAt) + ' 办结 · ' + duration(order.elapsed), 'muted'));
        slow.append(open);
      }
      const split = node('div', undefined, 'duration-columns');
      split.append(types,slow);
      results.append(metrics,split);
    } catch (error) {
      if (request !== version || !panel.isConnected || showDingTalkReauthorization(error)) return;
      note.textContent = error instanceof Error ? error.message : '读取统计失败，请刷新重试。';
    }
  }
  panel.ontoggle = () => {
    if (panel.open) void load(selected);
    else { version++; results.replaceChildren(); }
  };
  return panel;
}

async function showOverview(mount: HTMLElement, initialScope?: FlowScope): Promise<void> {
  overviewLifetime?.abort();
  const lifetime = new AbortController();
  overviewLifetime = lifetime;
  const related = initialScope !== undefined;
  let latest = 0;
  let lastLoadAt = 0;
  let returnRefreshTimer: number | undefined;
  let scope = initialScope ?? 'related';
  let filter: FlowFilter = 'all';
  let page = 0;
  let data: ApprovalOverview | undefined;
  let previousPending: Set<string> | undefined;
  const firstSeen = new Map<string, number>();
  const pageSize = 7;

  const heading = node('header', undefined, 'flow-heading');
  heading.append(node('h1', related ? '与我相关' : '流程总览'));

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
  heading.append(notice);
  mount.replaceChildren(heading, ...(related ? [] : [durationPanel()]), display);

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
      if (!data || Date.now() - lastLoadAt >= overviewRefreshAfter) await load();
      else notice.textContent = '读取于 ' + localDate.format(data.readAt);
    }
  }

  function render() {
    if (!data || scope === 'copied') return;
    if (!related) {
      dashboard(display, data, firstSeen);
      return;
    }
    updateTabs();
    const queue = scope === 'related' ? relatedFlowQueue(data) : data[scope];
    summary.textContent = queue ? [
      (queue.partial ? '已读取 ' : '') + (scope === 'pending' ? '待我处理 ' : '进行中 ') + queue.total + ' 件',
      queue.long ? '节点等待超 24 小时 ' + queue.long + ' 件' : '',
      queue.unmeasured ? queue.unmeasured + ' 件缺少节点开始时间' : '',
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
      ? flowTable(matches.slice(page * pageSize, (page + 1) * pageSize), scope, flowLabels[scope] + '流程', data.readAt)
      : node('p', query || filter !== 'all' ? '没有符合条件的流程。' : queue ? '暂无流程记录。' : '流程列表暂时无法读取。', 'flow-empty muted'));
  }

  function readFailed(request: number, message: string, retry: boolean) {
    if (scope === 'copied') return;
    if (!retry) {
      notice.replaceChildren(node('span', message), button('重试', () => load(true), 'oa-text-button'));
      return;
    }
    notice.textContent = '钉钉流程暂时无法读取，正在重试…';
    window.setTimeout(() => {
      if (request === latest && display.isConnected && !lifetime.signal.aborted && scope !== 'copied') {
        void load(true, false);
      }
    }, 1000);
  }

  async function load(force = false, retry = true) {
    const request = ++latest;
    lastLoadAt = Date.now();
    display.setAttribute('aria-busy', 'true');
    notice.textContent = '正在读取钉钉流程…';
    try {
      const incoming = await call<ApprovalOverview>('approvalOverview', force ? { refresh: 'true' } : {});
      if (request !== latest || !display.isConnected || lifetime.signal.aborted) return;
      const hasData = incoming.started || incoming.pending || incoming.handled;
      if (!hasData) {
        readFailed(request, '钉钉暂时未返回流程数据。', retry);
        return;
      }
      if (scope !== 'copied') notice.textContent = '读取于 ' + localDate.format(incoming.readAt);
      if (!related && incoming.pending && !incoming.pending.partial) {
        const currentPending = new Set(incoming.pending.rows.map(({ ref }) => ref));
        for (const [ref, at] of firstSeen) {
          if (!currentPending.has(ref) || incoming.readAt - at >= newPendingWindow) firstSeen.delete(ref);
        }
        if (previousPending) {
          for (const ref of currentPending) {
            if (!previousPending.has(ref)) firstSeen.set(ref, incoming.readAt);
          }
        }
        previousPending = currentPending;
      }
      data = incoming;
      render();
    } catch (error) {
      if (request !== latest || !display.isConnected || lifetime.signal.aborted || showDingTalkReauthorization(error)) return;
      readFailed(request, error instanceof Error ? error.message : '流程读取失败。', retry);
    } finally {
      if (request === latest) {
        display.removeAttribute('aria-busy');
        if (!related) {
          lastLoadAt = Date.now();
          refreshOnReturn();
        }
      }
    }
  }

  const refreshOnReturn = () => {
    window.clearTimeout(returnRefreshTimer);
    if (!display.isConnected || document.hidden || scope === 'copied' || lifetime.signal.aborted
      || display.hasAttribute('aria-busy')) return;
    const delay = Math.max(0, lastLoadAt + overviewRefreshAfter - Date.now());
    returnRefreshTimer = window.setTimeout(() => {
      if (!display.isConnected || document.hidden || scope === 'copied' || lifetime.signal.aborted
        || display.hasAttribute('aria-busy') || Date.now() - lastLoadAt < overviewRefreshAfter) return;
      void load(true);
    }, delay);
  };
  lifetime.signal.addEventListener('abort', () => window.clearTimeout(returnRefreshTimer), { once: true });
  window.addEventListener('pagehide', () => lifetime.abort(), { once: true, signal: lifetime.signal });
  window.addEventListener('focus', refreshOnReturn, { signal: lifetime.signal });
  document.addEventListener('visibilitychange', refreshOnReturn, { signal: lifetime.signal });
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
