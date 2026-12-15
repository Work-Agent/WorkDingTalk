import type { Review } from '../assessment.js';
import { editScores, totalFor, type Indicator, type RecordNote, type ScoreRow } from '../assessment-score.js';
import { esc } from './native.js';

type Edit = { id: string; score: string; max: string; comment: string; confirmed: boolean; basis: string };
export type Proposal = { indicator: string; comment: string; suggestion?: number };
export type Editor = {
  review: Review;
  edits: Edit[];
  summary: string;
  dirty: boolean;
  index: number;
  mode: 'item' | 'weights' | 'total';
  onlyPending?: boolean;
  proposal?: Proposal;
};

export function editorFor(review: Review, previous?: Editor): Editor {
  const { draft } = review;
  if (
    draft &&
    previous?.review.draft &&
    previous.review.expires === review.expires &&
    previous.review.sheet.revision === review.sheet.revision &&
    previous.review.draft.savedAt === draft.savedAt
  ) {
    return { ...previous, review };
  }
  const edits =
    draft?.rows.map((row) => ({
      id: row.id,
      score: String(row.score ?? ''),
      max: '',
      comment: row.comment,
      basis: row.basis,
      confirmed: row.confirmed,
    })) ?? [];
  const index =
    draft?.rows.reduce((best, row, i, rows) => {
      const rank = (r: ScoreRow) => (r.confirmed ? 3 : ['manual', 'rubric', 'formula'].indexOf(r.type));
      return rank(row) < rank(rows[best]!) ? i : best;
    }, 0) ?? 0;
  return { review, edits, index, summary: draft?.summary ?? '', mode: 'item', dirty: false };
}

function numeric(value: string) {
  if (!value.trim()) return null;
  if (!/^\d+(\.\d+)?$/.test(value.trim())) throw Error('请填写有效分数。');
  return Number(value);
}

function payload(e: Edit) {
  return { ...e, score: numeric(e.score), max: numeric(e.max) };
}

export function toSave(editor: Editor) {
  const rows = JSON.stringify(editor.edits.map(payload));
  editScores(editor.review.draft!, rows);
  return { rows, summary: editor.summary, confirmation: editor.review.confirmation };
}

export function confirmItem(editor: Editor) {
  const edit = editor.edits[editor.index]!;
  if (!edit.score.trim()) throw Error('请填写核定分或稍后核对。');
  const draft = editor.review.draft!;
  editScores(
    { ...draft, rows: [draft.rows[editor.index]!] },
    JSON.stringify([{ ...payload(edit), confirmed: true }]),
  );
  edit.confirmed = true;
  editor.dirty = true;
}

export function advance(editor: Editor, skipped: boolean) {
  const order = ['manual', 'rubric', 'formula'];
  const next = editor.review
    .draft!.rows.map((row, i) => ({ i, rank: order.indexOf(row.type) }))
    .filter(({ i }) => !editor.edits[i]!.confirmed && i !== editor.index)
    .sort(
      (a, b) =>
        (skipped ? 0 : a.rank - b.rank) || Number(a.i <= editor.index) - Number(b.i <= editor.index) || a.i - b.i,
    )[0];
  if (next) editor.index = next.i;
  else editor.mode = 'total';
}

export const action = (id: string, label: string, style = 'link', disabled = false, value = '') =>
  `<button type="button" class="${style}" data-do="${esc(id)}" data-value="${esc(value)}" ${disabled ? 'disabled' : ''}>${esc(label)}</button>`;
export const original = (key: string) =>
  `<button class="link" type="button" data-native="${esc(key)}">打开原单</button>`;
const weight = (value?: number | null) => (value == null ? '待核实' : value + '%');
const typeText = { manual: '人工判断', rubric: '定性分档', formula: '公式试算' };
const notes = (items: RecordNote[]) =>
  items
    .map(
      (item) =>
        `<p>${esc([item.step, item.role, item.score && item.score + ' 分', item.note].filter(Boolean).join(' · '))}</p>`,
    )
    .join('');

function facts(item: Indicator) {
  return `<dl class="as-facts">
    <dt>原单标准</dt><dd>${esc(item.standard || '未提供')}</dd>
    ${item.target ? `<dt>目标值</dt><dd>${esc(item.target)} ${esc(item.unit)}</dd>` : ''}
    <dt>完成情况</dt><dd>${esc(item.actual || '未提供')} ${esc(item.unit)}</dd>
    ${item.records.length ? `<dt>评分记录</dt><dd>${notes(item.records)}</dd>` : ''}
  </dl>`;
}

function proposal(editor: Editor, id: string) {
  const p = editor.proposal;
  if (!p || p.indicator !== id) return '';
  return `<section class="as-suggestion"><b>助手建议${p.suggestion != null ? ' · ' + esc(p.suggestion) + ' 分' : ''}</b>
    <p>${esc(p.comment)}</p><div class="as-bar">${action('apply', '采用建议', 'btn small')}${action('dismiss', '保留原文')}</div></section>`;
}

function itemView(editor: Editor, busy: boolean) {
  const { review, index } = editor;
  const item = review.sheet.indicators[index]!;
  const row = review.draft!.rows[index]!;
  const edit = editor.edits[index]!;
  const { scale } = row;
  const full = scale.max ?? edit.max;
  const unit = scale.max
    ? `满分 ${scale.max} 分${scale.cap !== scale.max ? ' · 封顶 ' + scale.cap + ' 分' : ''}`
    : '分制待核实';
  const dimension = [
    item.dimension,
    row.group && '维度权重 ' + weight(row.dimensionWeight),
    (row.group ? '组内权重 ' : '权重 ') + weight(row.weight),
    row.weight == null && item.rawWeight && '原值 ' + item.rawWeight,
  ].filter(Boolean);
  const breakdown = totalFor(review.draft!, true);
  const portion =
    review.draft!.weighted &&
    row.weight != null &&
    breakdown.groups.every((g) => g.filled && g.weight != null) &&
    Math.abs(breakdown.groups.reduce((sum, g) => sum + (g.weight ?? 0), 0) - 100) < 1e-7
      ? (row.weight * (row.group ? row.dimensionWeight! : 100)) / 100
      : null;
  if (portion != null) dimension.push('占总分 ' + Number(portion.toFixed(4)) + '%');
  return `<div class="as-meta">${index + 1} / ${editor.edits.length}　${esc(dimension.join('　·　'))}</div>
    <div class="as-bar"><h2>${esc(item.name)}</h2><span class="as-pill ${row.type}">${typeText[row.type]}</span><small class="as-end">${unit}</small></div>
    ${facts(item)}
    <div class="as-grading">
      <div class="as-reason"><strong>${row.calculated == null ? '待主管核定' : (row.type === 'rubric' ? 'AI 建议 ' : '试算 ') + row.calculated + ' 分'}</strong>
        <p>${esc(row.formula)}</p>${row.source ? `<small>${esc(row.source)}</small>` : ''}
        <div>${action('explain', '问助手评分依据', 'link', busy)}</div>
      </div>
      <label>${review.sheet.stage === '待自评' ? '自评' : '主管核定'}分
        <span class="as-number"><input aria-label="核定分" inputmode="decimal" maxlength="16" data-edit="score" value="${esc(edit.score)}" placeholder="—">
        <small>/ ${esc(full || '?')}</small></span></label>
    </div>
    ${!scale.max ? `<label>核实原单满分<input class="input" data-edit="max" inputmode="decimal" maxlength="16" value="${esc(edit.max)}" placeholder="请对照原单填写"></label>` : ''}
    <details ${row.type === 'manual' || edit.basis ? 'open' : ''}><summary>${row.type === 'manual' ? '人工核定依据（必填）' : '补充核定依据'}</summary>
      <textarea class="input" data-edit="basis" aria-label="核定依据" rows="2" maxlength="1000" placeholder="已核实的评分标准、依据或完成事实">${esc(edit.basis)}</textarea>
      ${action('evaluate', '发送补充依据给助手复评', 'link', busy)}
    </details>
    <div class="as-bar"><label for="as-comment">分项评语</label><div class="as-end">${action('copy-score', '复制分数')}　${action('copy-comment', '复制评语')}　${action('rewrite', '润色建议', 'link', busy)}</div></div>
    <textarea id="as-comment" class="input" data-edit="comment" maxlength="2000" rows="3" placeholder="填写本项评语">${esc(edit.comment)}</textarea>
    ${proposal(editor, row.id)}
    <div class="as-bar"><small data-confirmed>${edit.confirmed ? '本项已核定' : '核定后计入汇总'}</small>
      <div class="as-end">${action('skip', '稍后核对')}</div></div>`;
}

function totals(editor: Editor, busy: boolean) {
  const draft = editor.review.draft!;
  const rows = draft.rows.map((row, i) => {
    const edit = editor.edits[i]!;
    if (!edit.confirmed) return { ...row, confirmed: false };
    return editScores({ rows: [row], weighted: false }, JSON.stringify([payload(edit)])).rows[0]!;
  });
  const result = totalFor({ rows, weighted: draft.weighted }, true);
  const total = editor.mode === 'total';
  const pendingOnly = !total && editor.onlyPending && result.pending > 0;
  let group = 0;
  const dimensions = [...new Set(rows.map((row) => row.group))]
    .map((id) => {
      const g = result.groups[group++]!;
      const list = rows.map((row, i) => ({ row, i })).filter((x) => x.row.group === id);
      const detail = list
        .filter(({ row }) => !pendingOnly || !row.confirmed)
        .map(
          ({ row, i }) => `<button class="as-weight" data-do="jump" data-value="${i}">
      <span>${esc(row.name)}<small>${typeText[row.type]}</small></span>
      <span>${weight(row.weight)}</span><b class="${row.confirmed ? 'good' : ''}">${row.confirmed ? row.score + ' / ' + row.scale.max : '待核定'} ›</b></button>`,
        )
        .join('');
      if (!detail) return '';
      return `<details class="as-group" ${!total ? 'open' : ''}><summary>${esc(g.name || '未命名维度')} · ${weight(g.weight)}
      <span>${!g.filled ? '组内权重待核实' : g.value == null ? list.filter((x) => x.row.confirmed).length + '/' + list.length + ' 已核定' : Number(g.value.toFixed(2)) + ' 分'}</span></summary>${detail}</details>`;
    })
    .join('');
  return `<div class="as-bar"><h2>${total ? '总分与评语' : '指标与权重'}</h2>
    ${!total && result.pending ? action('filter-pending', pendingOnly ? '显示全部指标' : '仅看待核定 ' + result.pending + ' 项', 'link as-end') : ''}</div>
    <section class="as-total"><small>加权总分 · 百分制</small><strong>${result.total ?? '暂不计算'}</strong>
    <p>${esc(result.reason || result.groups.map((g) => Number(g.value!.toFixed(2)) + ' × ' + weight(g.weight)).join(' ＋ '))}</p></section>
    ${dimensions}
    <p class="as-meta">按各项满分换算后，再按原单权重汇总。未核定项不计为零分。</p>
    ${
      total
        ? `<div class="as-bar"><label for="as-summary">综合评语</label><div class="as-end">${action('copy-summary', '复制评语')}　${action('rewrite', '起草建议', 'link', busy)}</div></div>
    <textarea id="as-summary" class="input" data-edit="summary" maxlength="4000" rows="5" placeholder="填写综合评语">${esc(editor.summary)}</textarea>${proposal(editor, '')}`
        : ''
    }`;
}

export function draftState({ review, dirty }: Editor) {
  if (!dirty && review.draft?.savedAt) return '已存本机';
  const label = dirty ? '修改未保存' : '临时草稿';
  if (!review.expires) return label;
  const expiration = new Date(review.expires).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return label + ' · ' + expiration + ' 到期';
}

export function reviewContent(editor: Editor, key: string, keys: string[], busy: boolean) {
  const { review, edits, mode } = editor;
  const { sheet, draft, canSave } = review;
  const pos = keys.indexOf(key);
  const done = edits.filter((e) => e.confirmed).length;
  const heading = `<header class="as-bar">
    <span class="as-avatar">${esc(Array.from(sheet.member || '考')[0])}</span>
    <div class="as-title"><b>${esc(sheet.member || sheet.title)}</b>
      <small>${esc([sheet.period, sheet.stage].filter(Boolean).join(' · '))}${draft ? ` · <span data-as-state>${esc(draftState(editor))}</span>` : ''}</small></div>
    <div class="as-bar as-end">${action('prev', '上一份', 'btn small', pos <= 0)}${pos + 1} / ${keys.length}${action('next', '下一份', 'btn small', pos < 0 || pos === keys.length - 1)}</div>
    </header>`;
  if (!draft)
    return (
      heading +
      `<div class="as-box"><p>${esc(sheet.notice)}</p>${original(key)}
    ${sheet.canDraft ? `<div class="as-bar">${action('manual', '按原单规则核对', 'btn', busy, key)}${action('draft', '助手起草', 'btn primary', busy, key)}</div>` : ''}
    ${sheet.indicators.map((item) => `<h3>${esc(item.name)}</h3>${facts(item)}`).join('')}${notes(sheet.records)}</div>`
    );
  return (
    heading +
    `<div class="as-bar as-progress"><span data-count>已核定 ${done}/${edits.length}</span>
    <progress value="${done}" max="${edits.length}"></progress>
    <div class="as-end">${action(mode === 'item' ? 'weights' : 'item', mode === 'item' ? '指标与权重' : '逐项核对')}　${action(mode === 'total' ? 'weights' : 'total', mode === 'total' ? '指标与权重' : '总分与评语')}</div></div>
    ${mode === 'item' ? itemView(editor, busy) : totals(editor, busy)}
    ${sheet.records.length ? `<details><summary>可见评分记录</summary>${notes(sheet.records)}</details>` : ''}
    <footer class="as-bar"><div class="as-help">${original(key)} · ${canSave ? '仅存本机' : '加密存储不可用'}</div>
      ${action('save', '保存草稿', 'btn', !canSave || !review.confirmation)}
      ${mode === 'item' ? action('confirm', '核定并继续', 'btn primary') : action('pending', done < edits.length ? '继续核定' : '返回分项', 'btn primary')}</footer>`
  );
}
