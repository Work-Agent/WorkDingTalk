import { copiedRef, overviewRef, pendingRef, submittedRef } from './approval.js';
import { button, call, node, openResource } from './live-page.js';
import { overviewRecordsRef, overviewRecordsView, timingDay, type ApprovalOverview, type ApprovalProgress, type ApprovalTimingRow,
  type OverviewPeriod, type OverviewRecords, type TimingMetric } from './overview-contract.js';

const localDate = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
let overviewPeriod: OverviewPeriod = 30;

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
  const home = document.querySelector('main');
  if (!home) return;
  const records = overviewRecordsView(ref);
  const current = ref === copiedRef ? overviewRef : records ? (records.kind === 'handled' ? pendingRef : submittedRef) : ref;
  const nav = node('nav', undefined, 'oa-nav');
  nav.setAttribute('aria-label', '审批导航');
  for (const [title, destination] of [['总览', overviewRef], ['审批', pendingRef], ['我发起的', submittedRef]] as const) {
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

function waitingPanel(title: string, kind: 'pending' | 'active', data: ApprovalOverview) {
  const part = data[kind];
  const panel = node('section', undefined, 'oa-panel');
  const head = node('header', undefined, 'oa-panel-heading');
  head.append(node('h2', title), kind === 'pending'
    ? link('查看待办', pendingRef, 'oa-text-button')
    : link('查看进行中', overviewRecordsRef('active'), 'oa-text-button'));
  panel.append(head);
  if (!part) {
    panel.append(node('p', '暂时无法读取钉钉记录。', 'muted'));
    return panel;
  }
  const count = (part.partial ? '已读取 ' : '') + part.total + (kind === 'pending' ? ' 张待办' : ' 张审批中');
  const notes = part.measured ? ' · ' + part.long + ' 张在当前节点已等超过 24 小时' : '';
  panel.append(node('p', count + notes, 'muted'));
  if (part.inspected < part.total) panel.append(node('p', '已核对前 ' + part.inspected + ' 张单据的节点详情。', 'muted'));
  if (part.measured < part.inspected) panel.append(node('p', (part.inspected - part.measured) + ' 张的节点等待时间暂不可见。', 'muted'));
  if (!part.rows.length) return panel;
  const list = node('ul', undefined, 'oa-records');
  list.append(...part.rows.map((row) => timingRow(row, true, data.readAt)));
  panel.append(list);
  return panel;
}

function metricPanel(title: string, explanation: string, info: TimingMetric | undefined, action: HTMLButtonElement) {
  const part = node('div', undefined, 'oa-metric');
  part.append(node('h3', title), node('p', info?.median === undefined ? '暂无可计算数据' : duration(info.median), 'oa-metric-value'),
    node('p', explanation, 'muted'));
  if (info) {
    const inspected = info.inspected < info.total ? ' · 核对前 ' + info.inspected + ' 条' : '';
    part.append(node('p', (info.partial ? '已读取 ' : '共 ') + info.total + ' 条记录' + inspected
      + ' · ' + info.measured + ' 条有完整时间', 'muted'));
  } else part.append(node('p', '暂时无法读取钉钉记录。', 'muted'));
  part.append(action);
  return part;
}

async function showOverview(mount: HTMLElement): Promise<void> {
  let latest = 0;
  const display = node('div', undefined, 'oa-dashboard');
  const notice = node('p', undefined, 'muted oa-notice');
  notice.setAttribute('role', 'status');
  const refresh = button('刷新', () => load(true));
  const header = node('header', undefined, 'oa-overview-heading');
  header.append(node('h1', '审批总览'), refresh);
  mount.replaceChildren(header, notice, display);

  async function load(force = false) {
    const request = ++latest;
    display.setAttribute('aria-busy', 'true');
    notice.textContent = '正在读取钉钉审批…';
    try {
      const data = await call<ApprovalOverview>('approvalOverview', { days: overviewPeriod, ...(force ? { refresh: 'true' } : {}) });
      if (request !== latest) return;
      notice.textContent = '读取于 ' + localDate.format(data.readAt);
      const focus = document.activeElement instanceof HTMLButtonElement ? document.activeElement.dataset.period : undefined;
      const queues = node('div', undefined, 'oa-queues');
      queues.append(waitingPanel('待我处理', 'pending', data), waitingPanel('发起跟进', 'active', data));
      const cc = node('div', undefined, 'oa-panel oa-cc');
      const stats = data.unread;
      cc.append(node('span', stats ? '未读抄送 ' + (stats.partial ? '至少 ' : '') + stats.total + ' 张' : '抄送动态'),
        link('查看抄送', copiedRef, 'oa-text-button'));
      queues.append(cc);
      const history = node('section', undefined, 'oa-panel oa-history');
      const head = node('header', undefined, 'oa-panel-heading');
      const periods = node('div', undefined, 'oa-periods');
      periods.setAttribute('role', 'group');
      periods.setAttribute('aria-label', '近期统计时间范围');
      for (const days of [7, 30] as const) {
        const control = button('近 ' + days + ' 天', async () => { overviewPeriod = days; await load(); });
        control.dataset.period = String(days);
        control.setAttribute('aria-pressed', String(days === overviewPeriod));
        periods.append(control);
      }
      head.append(node('h2', '近期耗时'), periods);
      history.append(head,
        metricPanel('我处理审批的用时中位数', '到达我的节点 → 我处理完成', data.handled,
          link('查看这段时间的已处理记录', overviewRecordsRef('handled', overviewPeriod), 'oa-text-button')),
        metricPanel('我发起流程的办结用时中位数', '我提交 → 流程办结', data.finished,
          link('查看这段时间的办结记录', overviewRecordsRef('finished', overviewPeriod), 'oa-text-button')));
      display.replaceChildren(queues, history);
      if (focus) periods.querySelector<HTMLButtonElement>('[data-period="' + focus + '"]')?.focus();
    } catch (error) {
      if (request === latest) notice.textContent = error instanceof Error ? error.message : '审批总览读取失败，请刷新。';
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
