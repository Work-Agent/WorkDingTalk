import type { ManualItem } from '../note.ts';
import type { DailyItem, Plan, Preferences } from '../workday.ts';
import { ROLE_LABELS } from '../role.ts';
import { overviewRef } from '../../approval.ts';
import { esc } from './native.ts';

const paths = {
  approval: 'M14 2H5v20h14V7l-5-5v5h5M8 14l3 3 5-6',
  email: 'M3 5h18v14H3zM3 6l9 7 9-7',
  finance: 'M5 3l2 2 2-2 3 2 3-2 2 2 2-2v18l-3-2-4 2-4-2-3 2zM9 9h6m-6 4h6',
  assessment: 'M2 6l2 2 4-4M2 15l2 2 4-4M11 6h10M11 15h10',
  attendance: 'M4 6h16v14H4zM8 3v5m8-5v5M4 11h16m-12 4h3',
  mention: 'M3 4h18v13H10l-5 4v-4H3zM8 9h8m-8 4h4',
  manual: 'M5 3h14v18H5zM9 9h6m-6 4h4',
  other: 'M4 4h16v16H4zM7 12l3 3 7-7',
};
const clock = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function itemRow(item: DailyItem, selected: string) {
  const { target, source } = item;
  const key = esc(item.key);
  const open = selected === item.key;
  const local =
    target.type === 'local' ? `data-local="${esc(target.row.id)}"` : '';
  const dest =
    target.type === 'approval'
      ? `data-oa="${esc(target.row.ref)}"`
      : target.type === 'native'
        ? `data-native="${esc(target.row.key)}"`
        : local;
  const act =
    target.type === 'approval' && item.group === 'follow'
      ? `data-remind="${esc(target.row.ref)}"`
      : target.type === 'native' && target.row.stage
        ? `data-assessment="${esc(target.row.key)}"`
        : source === 'email'
          ? `data-compose="${key}"`
          : dest;
  const detail =
    target.type === 'local' ? target.row.summary || item.meta : item.meta;
  const prompt =
    target.type === 'local'
      ? '任务详情'
      : target.type === 'native' && !target.row.canOpen
        ? '查看详情'
        : '查看原单';
  return `<article class="daily-row${open ? ' picked' : ''}">
    <button type="button" class="daily-main" data-work="${key}" aria-expanded="${open}">
      <span class="daily-icon ${source}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[source]}"/></svg></span>
      <span class="daily-label"><strong>${esc(item.title)}</strong><small>${esc(item.meta)}</small></span>
    </button>
    <span class="daily-time ${item.late ? 'late' : item.timing.endsWith(' 前') ? 'soon' : ''}">${esc(item.timing)}</span>
    <button type="button" class="daily-action" ${act}>${item.action}</button>
    ${
      open
        ? `<div class="daily-expanded">
      <strong>${esc(item.reason)}</strong>
      <p>${esc(detail)}</p>
      <button class="btn small" type="button" ${dest}>${prompt}</button>
      <button class="btn small" type="button" data-analyze="${key}">让助手梳理</button>
      <button type="button" class="daily-link" data-work="${key}">收起</button>
    </div>`
        : ''
    }
  </article>`;
}

export function renderBoard(
  plan: Plan,
  opts: {
    preferences: Preferences;
    warnings: string[];
    open: boolean;
    selected: string;
    notes: ManualItem[];
    done: number;
    disabled: string[];
    loading: boolean;
  },
) {
  const { must, follow, other, meetings, focus } = plan;
  const rows = (group: DailyItem[]) =>
    group.map((row) => itemRow(row, opts.selected)).join('');
  const section = (
    title: string,
    count: number,
    body: string,
    hint = '',
    urgent = false,
  ) =>
    `<section class="day-group"><h2>${title} <small>${count}</small><span class="${urgent ? 'late' : ''}">${esc(hint)}</span></h2>${body}</section>`;
  const group = (title: string, items: DailyItem[]) => {
    const overdue = items.filter((r) => r.late).length;
    return items.length
      ? section(
          title,
          items.length,
          `<div class="today-list">${rows(items)}</div>`,
          overdue ? `${overdue} 项逾期` : '',
          !!overdue,
        )
      : '';
  };
  const pending = opts.warnings.length > 0;
  const warning = pending
    ? `<div role="status" class="daily-warning"><span>
    <strong>部分数据未同步</strong> · ${esc(opts.warnings.join('，'))}<br>以下仅列出已读取的事项。</span>
    <button type="button" class="daily-link" data-retry>重新同步</button>
    <button type="button" class="daily-link" data-oa="${overviewRef}">管理账号</button></div>`
    : '';
  const fallback = `<div class="mini-focus" id="mini-focus">
    <div><b>今日焦点</b><button type="button" data-view-link="settings" class="daily-link">${ROLE_LABELS[opts.preferences.role]} ﹀</button></div>
    ${focus.map((item, i) => `<button type="button" class="mini-pick" data-rank="${i}"><em>${i + 1}</em><span>${esc(item.title)}<small>${esc(item.reason)}</small></span></button>`).join('')}
  </div>`;
  const mins = meetings.length
    ? Math.max(
        1,
        Math.ceil((Date.parse(meetings[0]!.dueAt!) - Date.now()) / 60000),
      )
    : 0;
  const agenda = meetings.length
    ? section(
        '今日日程',
        meetings.length,
        `<div class="day-meetings">${meetings
          .map(
            (row) =>
              `<button type="button" class="day-meeting" data-local="${esc(row.id)}"><b>${clock.format(Date.parse(row.dueAt!))}</b>
    <span class="daily-label"><strong>${esc(row.title)}</strong><small>${esc([row.sourceName, row.fromName].filter(Boolean).join(' · '))}</small></span></button>`,
          )
          .join('')}</div>`,
        mins <= 60 ? `${mins} 分钟后开会` : '本机时间',
      )
    : '';
  const mentions = other.filter((r) => r.source === 'mention').length;
  const native = other.filter((r) => r.target.type === 'native').length;
  const later = other.length - mentions - native;
  const summary = [
    native ? '钉钉待办 ' + native : '',
    mentions ? '@我 ' + mentions : '',
    later ? '稍后处理 ' + later : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const fold = other.length
    ? `<details class="day-other today-list" ${opts.open ? 'open' : ''}>
    <summary>其他待办　${other.length}<small>${summary}</small></summary>${opts.open ? rows(other) : ''}</details>`
    : '';
  const notes = section(
    '今日便签',
    opts.notes.filter((note) => !note.done).length,
    `<div class="today-list local-notes">${opts.notes
      .map(
        (note) =>
          `<label class="note-item ${note.done ? 'done' : ''}"><input type="checkbox" data-manual="${esc(note.text)}" ${note.done ? 'checked' : ''}><span>${esc(note.text)}</span></label>`,
      )
      .join(
        '',
      )}<button type="button" class="daily-link" data-view-link="note">＋ 添加便签</button></div>`,
    '仅本机',
  );
  const clear =
    !opts.loading && !pending && !plan.items.length && !meetings.length
      ? `<div class="daily-clear today-list"><strong>${opts.disabled.length ? '已启用的来源暂无待办' : '今天的业务待办已清'}</strong>
      <p>今天已办结 ${opts.done} 项本地任务，没有剩余会议。</p>
      <button type="button" class="btn primary" data-view-link="done">回顾已完成</button></div>`
      : '';
  return (
    (opts.loading
      ? '<p class="muted" role="status">正在核实审批与钉钉待办…</p>'
      : '') +
    warning +
    (opts.disabled.length
      ? `<button type="button" class="daily-link" data-view-link="settings">${esc(opts.disabled.join('、'))}已关闭 · 查看设置</button>`
      : '') +
    (focus.length ? fallback : '') +
    clear +
    group('必须处理', must) +
    agenda +
    group('需要跟进', follow) +
    fold +
    notes
  );
}
