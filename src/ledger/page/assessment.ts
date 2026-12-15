import { overviewRef } from '../../approval.js';
import type { AssessmentStatus, Review } from '../assessment.js';
import { totalFor } from '../assessment-score.js';
import type { NativeList, NativeTodo } from '../native-todos.js';
import { checkNativeDetail, esc } from './native.js';
import {
  action,
  advance,
  confirmItem,
  editorFor,
  draftState,
  original,
  reviewContent,
  toSave,
  type Editor,
  type Proposal,
} from './assessment-review.js';

type Call = <T>(action: string, input?: unknown) => Promise<T>;
type Intent = 'draft' | 'explain' | 'rewrite' | 'evaluate';
type Batch = {
  id: string;
  intent: Intent;
  keys: string[];
  revision: string;
  index: number;
  done: number;
  expires: number;
};
const stages = ['待评分', '待自评', '指标确认', '考核审批', '待确认', '其他考核'];
const scoring = (row: NativeTodo) => row.stage === '待评分' || row.stage === '待自评';
const errorText = (error: unknown) => (error instanceof Error ? error.message : '读取失败，请重试。');

export function assessmentView(
  initial: string,
  call: Call,
  copy: (text: string) => Promise<boolean>,
  refresh: () => void,
) {
  const workspaceId = window.workStudio?.workspaceId;
  document.body.dataset.view = 'assessment';
  document.title = '智能考核';
  const root = document.createElement('main');
  root.className = 'as-work';
  document.body.append(root);

  let epoch = 0;
  let view = 0;
  let account = '';
  let task = '';
  let tab: 'list' | 'review' | 'drafts' = 'list';
  let stage = '待评分';
  let query = '';
  let rows: NativeTodo[] = [];
  let message = '正在核实钉钉待办…';
  let warning = '';
  let connection: Review['connection'];
  let link = '';
  let busy = false;
  let batch: Batch | undefined;
  let focusId = '';
  let focusedItem = '';
  let scope: string[] = [];
  const status = new Map<string, AssessmentStatus>();
  const editors = new Map<string, Editor>();
  const errors = new Map<string, string>();
  const failed = new Set<string>();
  const selected = new Set<string>();

  const eligible = (key: string) => {
    const s = status.get(key);
    return !!s?.canDraft && !s.draft && !errors.has(key);
  };
  const picked = () => [...selected].filter(eligible);
  const filterRows = () =>
    rows.filter(
      (r) =>
        (tab === 'drafts' ? status.get(r.key)?.draft?.saved : stage === '全部' || r.stage === stage) &&
        [r.title, status.get(r.key)?.member, status.get(r.key)?.period].join(' ').includes(query.trim()),
    );
  function clear(note: string) {
    epoch++;
    view++;
    rows = [];
    account = task = warning = query = link = '';
    stage = '待评分';
    tab = 'list';
    scope = [];
    busy = false;
    batch = undefined;
    connection = undefined;
    status.clear();
    errors.clear();
    failed.clear();
    selected.clear();
    editors.clear();
    message = note;
    render();
  }
  function forget(key: string) {
    status.delete(key);
    editors.delete(key);
    selected.delete(key);
  }
  function record(key: string, next: AssessmentStatus) {
    const old = status.get(key);
    if (old && (old.revision !== next.revision || !next.canDraft)) forget(key);
    if (next.connection) connection = next.connection;
    status.set(key, next);
    errors.delete(key);
    if (!eligible(key)) selected.delete(key);
    if (next.draft) failed.delete(key);
  }
  async function inspect(key: string, version = epoch) {
    try {
      const data = await call<AssessmentStatus>('assessmentStatus', { key });
      if (version === epoch) record(key, data);
    } catch (error) {
      if (version !== epoch) return;
      forget(key);
      errors.set(key, errorText(error));
    }
    if (version === epoch && tab !== 'review') render();
  }
  async function load(read: () => Promise<NativeList & { account: string }>, current: () => boolean) {
    try {
      const next = await read();
      if (!current()) return;
      checkNativeDetail(next);
      if (account && account !== next.account) {
        clear('');
        initial = '';
      }
      account = next.account;
      warning = next.warning;
      rows = next.items.filter((r) => r.category === 'assessment');
      for (const key of [...status.keys(), ...editors.keys()]) {
        if (!rows.some((r) => r.key === key)) forget(key);
      }
      if (busy && task && rows.some((row) => row.key === task)) return;
      const version = ++epoch;
      message = '';
      if (initial) {
        task = initial;
        initial = '';
        tab = 'review';
        stage = rows.find((r) => r.key === task)?.stage ?? stage;
      }
      if (task && !rows.some((r) => r.key === task)) {
        task = '';
        tab = 'list';
        message = '这份考核已不在当前待办，请核实账号或原单。';
      }
      if (tab === 'review' && task && !busy) {
        await open(task);
      } else if (!busy) render();
      if (busy || version !== epoch) return;
      for (const row of rows.filter(scoring)) {
        if (!current() || version !== epoch) return;
        if (tab === 'review' && task === row.key) continue;
        await inspect(row.key, version);
      }
    } catch (error) {
      if (current()) clear(errorText(error));
    }
  }

  async function open(key: string, manual = false) {
    const version = ++view;
    const session = epoch;
    if (tab !== 'review' || !scope.includes(key)) {
      scope = filterRows()
        .filter((r) => (scoring(r) && status.get(r.key)?.canDraft) || r.key === key)
        .map((r) => r.key);
      if (!scope.includes(key)) scope = [key];
    }
    task = key;
    tab = 'review';
    busy = true;
    message = '正在核实原单和本机草稿…';
    render();
    try {
      if (manual) await call('startAssessment', { key, revision: status.get(key)?.revision });
      if (version !== view || session !== epoch) return;
      const review = await call<Review>('assessmentReview', { key });
      if (version !== view || session !== epoch) return;
      const { sheet, draft } = review;
      const { member, period, revision, source, notice, canDraft } = sheet;
      record(key, {
        member,
        period,
        revision,
        source,
        notice,
        canDraft,
        size: sheet.indicators.length,
        connection: review.connection,
        draft: draft && {
          pending: draft.rows.filter((r) => !r.confirmed).length,
          saved: !!draft.savedAt,
          total: totalFor(draft, true).total,
          expires: draft.savedAt ? undefined : review.expires,
        },
      });
      editors.set(key, editorFor(review, editors.get(key)));
      message = '';
    } catch (error) {
      if (version !== view || session !== epoch) return;
      forget(key);
      errors.set(key, errorText(error));
      message = errorText(error);
    } finally {
      if (version === view) {
        busy = false;
        render();
      }
    }
  }

  function auth() {
    if (!connection || connection.connected) return '';
    return `<section class="as-box"><b>连接蓝凌后可核验员工指标</b>
      <p>${esc(connection.message || '使用当前钉钉账号和组织，在本机浏览器无痕窗口打开授权链接。链接 5 分钟内有效，请勿转发。')}</p>
      ${link ? `<input class="input" readonly aria-label="蓝凌授权链接" value="${esc(link)}">` : ''}
      ${
        connection.waiting
          ? action('reload', '已授权，重新读取', 'btn') + '　' + action('disconnect', '取消授权')
          : action('connect', '复制蓝凌授权链接', 'btn primary')
      }</section>`;
  }

  function listRow(row: NativeTodo) {
    const { key } = row;
    const info = status.get(key);
    const draft = info?.draft;
    const ready = eligible(key);
    const title = info?.member || row.title;
    const label = errors.has(key)
      ? '核验失败'
      : draft?.saved
        ? '已存本机'
        : draft
          ? draft.pending
            ? '待核定 ' + draft.pending + ' 项'
            : '已核定'
          : !scoring(row)
            ? row.stage
            : info?.source === 'restricted'
              ? '权限受限'
              : info?.source === 'connect'
                ? '待连接'
                : failed.has(key)
                  ? '起草失败'
                  : ready
                    ? '待起草'
                    : '核验中';
    const state =
      errors.has(key) || failed.has(key) || info?.source === 'restricted'
        ? 'warn'
        : draft?.saved
          ? 'good'
          : draft
            ? 'blue'
            : '';
    const cta = draft ? '继续核对' : ready ? '核对' : errors.has(key) ? '重试' : '查看';
    const saved = tab === 'drafts' && info && draft?.saved;
    return `<section class="as-row ${selected.has(key) ? 'selected' : ''}">
      <input type="checkbox" data-pick="${esc(key)}" aria-label="选择 ${esc(title)}" ${selected.has(key) ? 'checked' : ''} ${ready && !batch ? '' : 'disabled'}>
      <div class="as-bar"><span class="as-avatar">${esc(Array.from(title)[0])}</span>
        <div class="as-title"><b>${esc(title)}</b><small>${esc(info?.period || row.stage)}${editors.get(key)?.dirty ? ' · 有修改' : ''}</small></div></div>
      <small>${saved ? info.size - draft.pending + ' / ' + info.size : info?.size ? info.size + ' 项' : '—'}</small>
      <span class="${state}">${saved ? (draft.total == null ? '暂不计算' : draft.total + ' 分') : esc(label)}</span>
      <div class="as-actions">${action(errors.has(key) ? 'retry' : 'open', cta, 'link', false, key)}
      ${ready ? action('draft', failed.has(key) ? '重试起草' : '起草', 'link', !!batch, key) : original(key)}</div>
      ${errors.has(key) ? `<small class="as-error">${esc(errors.get(key))}</small>` : ''}</section>`;
  }

  function listContent() {
    const list = filterRows();
    const keys = picked();
    const ready = list.filter((r) => eligible(r.key));
    const visible = list.filter((r) => status.get(r.key)?.canDraft);
    const restricted = list.filter((r) => status.get(r.key)?.source === 'restricted').length;
    const filters = stages
      .concat('全部')
      .map((s) => {
        const n = s === '全部' ? rows.length : rows.filter((row) => row.stage === s).length;
        return n || s === stage
          ? `<option ${stage === s ? 'selected' : ''} value="${s}">${s}（${n}）</option>`
          : '';
      })
      .join('');
    const progress = list.filter((r) => scoring(r) && !status.has(r.key) && !errors.has(r.key)).length;
    return `<div class="as-bar as-filter">
        ${tab === 'list' ? `<select class="input" aria-label="考核阶段" data-stage>${filters}</select>` : '<b>本机草稿</b>'}
        <input class="input" aria-label="查找被考核人" type="search" data-search placeholder="查找被考核人" value="${esc(query)}">
        ${action('reload', '重新核验', 'btn small')}</div>
      <p class="as-meta">共 ${list.length} 份${visible.length ? ' · ' + visible.length + ' 份可读 · ' + visible.reduce((n, r) => n + status.get(r.key)!.size, 0) + ' 项指标' : ''}${restricted ? ' · ' + restricted + ' 份受限' : ''}${progress ? ' · ' + progress + ' 份核验中' : ''}</p>
      ${
        list.length
          ? `<div class="as-row as-head">
        <input type="checkbox" data-all aria-label="选择可起草的考核" ${ready.length && ready.every((r) => selected.has(r.key)) ? 'checked' : ''} ${ready.length && !batch ? '' : 'disabled'}>
        <span>被考核人 / 任务</span>${tab === 'drafts' ? '<span>分项核定</span><span>本机总分</span>' : '<span>可见指标</span><span>草稿状态</span>'}<span>操作</span></div>
        ${list.map(listRow).join('')}`
          : `<div class="as-box">${tab === 'drafts' ? '当前待办中暂无已核验的本机草稿。' : '此筛选条件下暂无考核任务。'}</div>`
      }
      ${tab === 'drafts' ? '<p class="as-box">仅显示已保存的版本，未提交蓝凌。再次打开会核验当前账号、待办和原单版本。</p>' : ''}
      ${
        tab === 'list' && list.some(scoring)
          ? `<p class="as-box">仅起草勾选的可读表。已有草稿保留，受限任务请在原单核对。</p>
        <footer class="as-bar"><span class="as-help">选中 ${keys.length} 份 · ${keys.reduce((n, k) => n + status.get(k)!.size, 0)} 项指标</span>
        ${action('drafts', '查看草稿', 'btn')}${action('draft', '批量起草 ' + keys.length + ' 份', 'btn primary', !!batch || !keys.length)}</footer>`
          : ''
      }`;
  }

  function focusItem() {
    const editor = editors.get(task);
    const item =
      !busy && !document.hidden && tab === 'review' && editor?.mode === 'item' && editor.review.draft
        ? editor.review.sheet.indicators[editor.index]
        : undefined;
    const next = item ? task + item.id : '';
    if (!workspaceId || next === focusedItem) return;
    focusedItem = next;
    const previous = focusId;
    focusId = next ? crypto.randomUUID() : '';
    const label =
      item && [editor!.review.sheet.member || editor!.review.sheet.title, item.name].join(' · ').slice(0, 240);
    void call('assessmentFocus', {
      workspaceId,
      id: focusId || previous,
      operation: next ? 'show' : 'hide',
      label,
    }).catch(() => undefined);
  }

  function render() {
    focusItem();
    const focus = root.querySelector<HTMLInputElement>('[data-search]:focus');
    const y = focus?.selectionStart;
    const editor = editors.get(task);
    const saved = [...status.values()].filter((s) => s.draft?.saved).length;
    const tabs = (['list', 'review', 'drafts'] as const)
      .map((id, i) =>
        action(
          id,
          ['考核列表', '逐项核对', '本机草稿 ' + saved][i]!,
          'view' + (tab === id ? ' active' : ''),
          busy,
        ),
      )
      .join('');
    root.innerHTML = `<header class="as-bar"><h1>智能考核</h1>
      <button class="link as-account" type="button" data-oa="${overviewRef}">${esc(account || '钉钉账号')}</button>
      <div class="as-end">${connection?.connected ? '<span class="good">蓝凌已连接</span>　' + action('disconnect', '断开', 'link', busy) : ''}</div></header>
      <nav class="views" aria-label="智能考核">${tabs}</nav>
      <div role="status" class="as-message ${/^(已加密|处理完成|建议已返回|已复制)/.test(message) ? 'info' : ''}">${esc(message)}</div>
      ${warning ? `<p class="warn">${esc(warning)}</p>` : ''}
      ${batch ? `<div class="as-bar as-box"><span>常驻助手 · ${batch.index ? '已处理 ' + batch.index + ' / ' + batch.keys.length : '请在助手中确认范围并开始'} </span>${action('stop', '停止后续处理')}</div>` : ''}
      ${connection?.connected ? '' : auth()}
      ${
        tab !== 'review'
          ? listContent()
          : busy
            ? ''
            : editor
              ? reviewContent(editor, task, scope, !!batch)
              : `<p>${original(task)}　${action('reload', '重新读取')}</p>`
      }`;
    if (focus) {
      const next = root.querySelector<HTMLInputElement>('[data-search]')!;
      next.focus();
      next.setSelectionRange(y ?? 0, y ?? 0);
    }
  }

  async function request(intent: Intent, keys: string[], editor?: Editor) {
    if (!workspaceId || !keys.length || batch) throw Error('请先核验并选择可起草的考核。');
    const indicator = editor?.mode === 'item' ? editor.edits[editor.index] : undefined;
    const supplement =
      intent === 'evaluate'
        ? indicator?.basis.trim()
        : intent === 'rewrite'
          ? indicator
            ? indicator.comment
            : editor?.summary
          : undefined;
    if (intent === 'evaluate' && !supplement) throw Error('请先补充已核实的依据。');
    const items = keys.map((key) => {
      const info = status.get(key)!;
      const metric = indicator ? editor?.review.sheet.indicators[editor.index]?.name : editor && '综合评语';
      const label = [info.member || rows.find((row) => row.key === key)?.title, info.period, metric]
        .filter(Boolean)
        .join(' · ')
        .slice(0, 240);
      return { key, revision: info.revision, indicator: indicator?.id, supplement, label };
    });
    const session = epoch;
    const { id } = await call<{ id: string }>('requestAssessment', {
      workspaceId,
      intent,
      items: JSON.stringify(items),
    });
    if (session !== epoch) return;
    batch = {
      id,
      intent,
      keys,
      revision: items[0]!.revision,
      index: 0,
      done: 0,
      expires: Date.now() + 20 * 60_000,
    };
    message = '';
    render();
  }

  async function stop() {
    const id = batch?.id;
    if (!id) return;
    await call('assessmentStep', { workspaceId, id, operation: 'stop' }).catch(() => undefined);
    if (batch?.id === id) {
      batch = undefined;
      message = '请求已停止。';
      render();
    }
  }

  async function update(event: string, data: unknown) {
    if (event === 'assessmentDisconnected') {
      clear('蓝凌连接已断开，临时考核内容已清除。');
      refresh();
      return;
    }
    const notice = data as
      | {
          id?: string;
          workspaceId?: string;
          intent?: string;
          key?: string;
          index?: number;
          completed?: boolean;
          done?: boolean;
        }
      | undefined;
    if (
      event === 'assessmentQuery' &&
      notice?.workspaceId === workspaceId &&
      focusId &&
      notice?.id === focusId &&
      !document.hidden &&
      !batch &&
      (notice.intent === 'explain' || notice.intent === 'rewrite')
    ) {
      await act(notice.intent, '').catch((error) => {
        message = errorText(error);
        render();
      });
      return;
    }
    if (event === 'assessmentPrepared' && notice?.key && rows.some((r) => r.key === notice.key)) {
      if (task === notice.key && tab === 'review') await open(task);
      else await inspect(notice.key);
      return;
    }
    const job = batch;
    if (!job || notice?.workspaceId !== workspaceId || notice?.id !== job.id) return;
    if (event === 'assessmentStopped') {
      batch = undefined;
      message = '请求已停止，已生成的草稿保留。';
      render();
      return;
    }
    if (event !== 'assessmentProgress' || notice.index !== job.index) return;
    const key = job.keys[job.index++]!;
    if (notice.completed) job.done++;
    if (notice.done) batch = undefined;
    message = notice.done
      ? `处理完成 ${job.done} / ${job.keys.length}。${job.done < job.keys.length ? '未完成的考核可以单独重试。' : job.intent === 'explain' ? '请查看助手说明。' : '请核对建议。'}`
      : '';
    if (job.intent === 'draft') {
      if (!notice.completed) failed.add(key);
      selected.delete(key);
      render();
      if (task === key && tab === 'review' && notice.completed) await open(key);
      else await inspect(key);
    } else if (job.intent !== 'explain' && notice.completed) {
      try {
        const result = await call<Proposal>('assessmentProposal', {
          workspaceId,
          id: job.id,
          key,
          revision: job.revision,
        });
        const editor = editors.get(key);
        if (!editor || editor.review.sheet.revision !== job.revision) return;
        editor.proposal = result;
        message = '建议已返回，请在对应分项或综合评语中确认是否采用。';
      } catch {
        message = '建议已失效，请重新核对。';
      }
    }
    render();
  }

  async function save(editor: Editor) {
    const input = toSave(editor);
    const version = ++view;
    busy = true;
    message = '正在重新核验原单并加密保存…';
    render();
    try {
      await call('saveAssessmentDraft', { key: task, ...input });
      if (version !== view) return;
      const key = task;
      editors.delete(key);
      await open(key);
      if (task === key && editors.has(key)) {
        const saved = editors.get(key)!;
        saved.index = editor.index;
        saved.mode = editor.mode;
        message = '已加密保存至本机。请到蓝凌原单填写和提交。';
      }
    } catch (error) {
      if (version !== view) return;
      await open(task);
      if (editors.has(task)) message = errorText(error);
    }
    render();
  }

  async function act(id: string, value: string) {
    const editor = editors.get(task);
    const session = epoch;
    if (id === 'stop') return stop();
    if (busy) return;
    message = '';
    if (id === 'list' || id === 'drafts') {
      tab = id;
      query = '';
      selected.clear();
    } else if (id === 'review') {
      const key = task || filterRows().find((r) => status.get(r.key)?.draft)?.key || filterRows()[0]?.key;
      if (key) return open(key);
      message = '请先从列表中选择考核。';
    } else if (id === 'open' || id === 'manual') return open(value, id === 'manual');
    else if (id === 'reload') {
      link = '';
      message = '正在重新核验…';
      render();
      return refresh();
    } else if (id === 'retry') return inspect(value);
    else if (id === 'connect') {
      const key = rows.find((r) => r.stage === '待评分')?.key;
      const { url } = await call<{ url: string }>('connectPerformance', { key });
      if (session !== epoch) return;
      const copied = await copy(url).catch(() => false);
      if (session !== epoch) return;
      link = copied ? '' : url;
      connection = { connected: false, waiting: true, message: '请在本机无痕窗口完成授权后重新读取。' };
      message = copied ? '已复制蓝凌授权链接。' : '请手动复制下方链接。';
    } else if (id === 'disconnect') {
      await call('disconnectPerformance');
      if (session === epoch) {
        clear('已断开蓝凌。');
        refresh();
      }
      return;
    } else if (id === 'draft') return request('draft', value ? [value] : picked());
    else if (editor) {
      if (id === 'save') return save(editor);
      if (id === 'prev' || id === 'next') return open(scope[scope.indexOf(task) + (id === 'prev' ? -1 : 1)]!);
      if (id === 'explain' || id === 'rewrite' || id === 'evaluate') return request(id, [task], editor);
      const edit = editor.edits[editor.index];
      if (id === 'weights' || id === 'total' || id === 'item') editor.mode = id;
      else if (id === 'filter-pending') editor.onlyPending = !editor.onlyPending;
      else if (id === 'jump' || id === 'pending') {
        editor.index =
          id === 'jump'
            ? Number(value)
            : Math.max(
                0,
                editor.edits.findIndex((e) => !e.confirmed),
              );
        editor.mode = 'item';
      } else if (id === 'confirm' || id === 'skip') {
        if (id === 'confirm') confirmItem(editor);
        advance(editor, id === 'skip');
      } else if (id === 'dismiss') editor.proposal = undefined;
      else if (id === 'apply' && editor.proposal) {
        const p = editor.proposal;
        if (p.indicator && edit?.id === p.indicator) {
          edit.comment = p.comment;
          if (p.suggestion != null) edit.score = String(p.suggestion);
          edit.confirmed = false;
        } else if (!p.indicator) editor.summary = p.comment;
        editor.proposal = undefined;
        editor.dirty = true;
      } else if (id.startsWith('copy-')) {
        const text = id === 'copy-summary' ? editor.summary : id === 'copy-score' ? edit?.score : edit?.comment;
        if (!text?.trim()) throw Error('暂无可复制的内容。');
        message = (await copy(text)) ? '已复制。' : '复制失败，请手动选择内容。';
      }
    }
    if (session === epoch) render();
  }

  root.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-do]');
    if (!button || button.disabled) return;
    button.disabled = true;
    const version = epoch;
    void act(button.dataset.do!, button.dataset.value ?? '')
      .catch((error) => {
        if (version === epoch) {
          message = errorText(error);
          render();
          root.querySelector('[role=status]')?.scrollIntoView({ block: 'nearest' });
        }
      })
      .finally(() => {
        if (button.isConnected) button.disabled = false;
      });
  });
  root.addEventListener('change', (event) => {
    const input = event.target as HTMLInputElement;
    if (input.hasAttribute('data-stage')) {
      stage = input.value;
      selected.clear();
      query = '';
    } else if (input.hasAttribute('data-all') || input.dataset.pick) {
      for (const { key } of filterRows()) {
        if (input.dataset.pick && key !== input.dataset.pick) continue;
        if (input.checked && eligible(key)) selected.add(key);
        else selected.delete(key);
      }
    } else return;
    render();
  });
  root.addEventListener('input', (event) => {
    const input = event.target as HTMLInputElement;
    if (input.hasAttribute('data-search')) {
      query = input.value;
      selected.clear();
      render();
      return;
    }
    const field = input.dataset.edit;
    const editor = editors.get(task);
    if (!editor || !field) return;
    editor.dirty = true;
    const state = root.querySelector('[data-as-state]');
    if (state) state.textContent = draftState(editor);
    if (field === 'summary') editor.summary = input.value;
    else if (field === 'score' || field === 'max' || field === 'basis' || field === 'comment') {
      const edit = editor.edits[editor.index]!;
      edit[field] = input.value;
      edit.confirmed = false;
      const done = editor.edits.filter((e) => e.confirmed).length;
      root.querySelector('progress')!.value = done;
      root.querySelector('[data-count]')!.textContent = `已核定 ${done}/${editor.edits.length}`;
      root.querySelector('[data-confirmed]')!.textContent = '此项有修改，请重新核定';
    }
  });
  document.addEventListener('visibilitychange', focusItem);
  window.addEventListener('pagehide', () => {
    task = '';
    focusItem();
    void stop();
  });
  window.setInterval(() => {
    const now = Date.now();
    if (batch && batch.expires <= now) void stop();
    for (const [key, s] of status) {
      const expires = editors.get(key)?.review.expires ?? s.draft?.expires;
      if (!expires || expires > now || busy) continue;
      editors.delete(key);
      if (!s.draft?.saved) s.draft = undefined;
      if (key === task) {
        tab = 'list';
        task = '';
      }
      message = '临时核对已到期。已加密保存的草稿可重新打开。';
      render();
    }
  }, 5000);
  render();
  return { clear, load, update };
}
