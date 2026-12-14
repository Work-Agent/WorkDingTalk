import { operationLabels, positions, rules, singleReviewLabels, type OperationChoice, type OperationInput,
  type SingleReviewPreview, type SingleReviewResult } from './single-review-contract.js';

type Request = <T>(action: string, args: Record<string, unknown>) => Promise<T>;
function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, style?: string) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (style) el.className = style;
  return el;
}

export function reviewDialog(mount: HTMLElement, action: SingleReviewPreview['action'], title: string, request: Request, reload: () => void) {
  const name = { ...singleReviewLabels, ...operationLabels }[action];
  const dialog = element('dialog', '', 'review-dialog');
  const heading = element('h2', name);
  const subject = element('p', title, 'muted');
  const body = element('div', '', 'review-fields');
  const notice = element('p', '', 'review-error');
  notice.setAttribute('role', 'alert');
  const footer = element('div', '', 'review-controls');
  dialog.setAttribute('aria-label', name);
  let busy = false;
  let refresh = false;
  let preview: SingleReviewPreview | undefined;
  function button(caption: string, act: () => void | Promise<void>, style = '') {
    const control = element('button', caption, 'btn ' + style);
    control.type = 'button';
    control.onclick = () => { if (!busy) void act(); };
    return control;
  }
  async function guard(act: () => Promise<void>) {
    if (busy) return;
    busy = true;
    dialog.setAttribute('aria-busy', 'true');
    body.inert = footer.inert = true;
    notice.textContent = '正在核对…';
    try { await act(); notice.textContent = ''; }
    catch (error) {
      notice.textContent = error instanceof Error ? error.message : '操作未确认，请核对钉钉原单。';
      if (refresh && footer.contains(primary)) footer.replaceChildren(close);
    } finally {
      busy = false;
      dialog.removeAttribute('aria-busy');
      body.inert = footer.inert = false;
    }
  }
  function field<T extends HTMLElement>(label: string, input: T) {
    const wrap = element('label');
    wrap.append(element('span', label), input);
    body.append(wrap);
    return input;
  }
  function select(label: string, choices: Record<string, string>) {
    const control = field(label, element('select'));
    control.add(new Option('请选择', ''));
    for (const [key, text] of Object.entries(choices)) control.add(new Option(text, key));
    return control;
  }

  const recipient = action === 'transfer' ? field('转交给（钉钉姓名）', element('input')) : undefined;
  const target = action === 'revert' ? select('退回至', {}) : undefined;
  const position = action === 'append' ? select('加签位置', positions) : undefined;
  const rule = action === 'append' ? select('审批规则', rules) : undefined;
  const selected = new Map<string, OperationChoice>();
  if (action === 'cc' || action === 'append') {
    const row = element('div', '', 'review-search');
    const query = element('input');
    query.placeholder = '姓名或部门';
    query.maxLength = 80;
    query.setAttribute('aria-label', '姓名或部门');
    const results = element('div', '', 'review-results');
    const picks = element('div', '', 'review-picked');
    const render = () => picks.replaceChildren(...[...selected.values()].map(item =>
      button(item.label + ' ×', () => { selected.delete(item.id); render(); })));
    const search = button('搜索', () => guard(async () => {
      results.replaceChildren();
      const list = await request<OperationChoice[]>('reviewChoices', { action, query: query.value });
      if (!list.length) results.append(element('p', '未找到可选同事。', 'muted'));
      for (const item of list) results.append(button(item.label, () => {
        selected.set(item.id, item);
        render();
        results.replaceChildren();
        query.value = '';
        query.focus();
      }));
    }));
    query.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); search.click(); } };
    query.oninput = () => results.replaceChildren();
    row.append(query, search);
    body.append(element('span', action === 'append' ? '加签人（可多选）' : '抄送人（可多选）'), row, results, picks);
  }
  const note = element('textarea');
  note.maxLength = 500;
  note.rows = 3;
  if (action === 'remind') {
    body.append(element('p', '仅发送应用内 DING。下一步将核对当前审批人和消息内容。', 'muted'));
    note.value = '请查看钉钉待审批中的「' + title.slice(0, 120) + '」，谢谢。';
  }
  if (action !== 'append' && action !== 'cc') {
    field(action === 'comment' ? '评论内容（必填）' : action === 'remind' ? '催办消息（必填）'
      : action === 'reject' ? '拒绝理由（必填）' : action === 'revoke' || action === 'revert' ? name + '说明（选填）' : '审批意见（选填）', note);
  }
  const close = button('关闭', () => dialog.close());
  function showResult(result: SingleReviewResult) {
    heading.textContent = result.confirmed
      ? (['cc','comment','append'].includes(action) ? '原单已核实' : '钉钉已受理') : '结果待核对';
    body.replaceChildren(element('p', result.message));
    footer.replaceChildren(close);
    if (result.recheck) footer.append(button('重新核验', () => guard(async () => {
      showResult(await request<SingleReviewResult>('recheckSingleReview', { confirmationSecret: preview!.confirmationSecret }));
    }), 'primary'));
  }
  const cancel = button('取消', () => dialog.close());
  const primary = button('核对' + name, () => guard(async () => {
    if (!preview) {
      const selection: OperationInput = { target: target?.value, position: position?.value, rule: rule?.value, people: [...selected.values()] };
      preview = await request<SingleReviewPreview>('prepareSingleReview', { action, remark: note.value,
        ...(recipient ? { recipient: recipient.value } : {}), selection: JSON.stringify(selection) });
      if (!dialog.open) { await request('cancelSingleReview', { confirmationSecret: preview.confirmationSecret }); return; }
      subject.textContent = preview.title;
      heading.textContent = primary.textContent = '确认' + name;
      const details = [...(preview.details ?? []), preview.recipient ? '转交给 · ' + preview.recipient : '',
        action === 'transfer' ? '钉钉将在提交时核验当前节点能否转交。' : ''];
      body.replaceChildren(...details.filter(Boolean).map(text => element('p', text)));
      if (preview.remark) body.append(element('p', preview.remark, 'review-message'));
      const back = button('返回修改', () => guard(async () => {
        await request('cancelSingleReview', { confirmationSecret: preview!.confirmationSecret });
        preview = undefined;
        heading.textContent = name;
        primary.textContent = '核对' + name;
        body.replaceChildren(...inputs);
        footer.replaceChildren(cancel, primary);
      }));
      footer.replaceChildren(cancel, back, primary);
      return;
    }
    refresh = true;
    notice.textContent = '正在提交…';
    const result = await request<SingleReviewResult>('confirmSingleReview', { confirmationSecret: preview.confirmationSecret });
    showResult(result);
  }), action === 'reject' || action === 'revoke' ? 'danger' : 'primary');
  const inputs = Array.from(body.childNodes);
  footer.append(cancel, primary);
  dialog.append(heading, subject, body, notice, footer);
  dialog.oncancel = event => { if (busy) event.preventDefault(); };
  dialog.onclose = () => {
    if (preview && !refresh) void request('cancelSingleReview', { confirmationSecret: preview.confirmationSecret }).catch(() => {});
    dialog.remove();
    if (refresh) reload();
  };
  mount.append(dialog);
  dialog.showModal();
  if (target) void guard(async () => {
    const list = await request<OperationChoice[]>('reviewChoices', { action });
    for (const item of list) target.add(new Option(item.label, item.id));
    if (list.length === 1) target.selectedIndex = 1;
  });
}
