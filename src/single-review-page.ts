import { button, call, node, reloadApprovalPage } from './live-page.js';
import { singleReviewLabels, type SingleReviewAction, type SingleReviewPreview, type SingleReviewResult } from './single-review-contract.js';

function labelled(name: string, input: HTMLElement) {
  const label = node('label');
  label.append(node('span', name), input);
  return label;
}

function showDialog(mount: HTMLElement, action: SingleReviewAction): void {
  const name = singleReviewLabels[action];
  const dialog = node('dialog');
  const heading = node('h2', name + '审批');
  const title = mount.closest('article')?.querySelector('h1')?.textContent ?? '钉钉审批单';
  const body = node('div', undefined, 'draft-form');
  const notice = node('p', undefined, 'test-dialog-error');
  notice.setAttribute('role', 'alert');
  const controls = node('div', undefined, 'actions');
  const note = node('textarea');
  note.maxLength = 500;
  note.rows = 3;
  const recipient = action === 'transfer' ? node('input') : undefined;
  if (recipient) body.append(labelled('转交给（钉钉姓名）', recipient));
  body.append(labelled(action === 'reject' ? '拒绝理由（必填）' : '审批意见（选填）', note));
  let preview: SingleReviewPreview | undefined;
  let busy = false;
  let refresh = false;

  const cancel = button('取消', async () => { dialog.close(); });
  const primary = button('核对' + name, async () => {
    busy = true;
    cancel.disabled = true;
    notice.textContent = '';
    try {
      if (!preview) {
        preview = await call<SingleReviewPreview>('prepareSingleReview', { action, remark: note.value, recipient: recipient?.value });
        heading.textContent = '确认' + name;
        const details = [preview.recipient ? '转交给 · ' + preview.recipient : '',
          preview.remark ? '意见 · ' + preview.remark : '',
          action === 'transfer' ? '钉钉将在提交时核验当前节点能否转交。' : ''].filter(Boolean).map((text) => node('p', text));
        body.replaceChildren(...details);
        primary.textContent = '确认' + name;
        return;
      }
      const result = await call<SingleReviewResult>('confirmSingleReview', { confirmationSecret: preview.confirmationSecret });
      refresh = true;
      heading.textContent = result.confirmed ? '已' + name : '结果待核对';
      body.replaceChildren(node('p', result.message));
      controls.replaceChildren(button('关闭', async () => { dialog.close(); }));
    } catch (error) {
      notice.textContent = error instanceof Error ? error.message : '钉钉未能确认操作。';
      if (preview) {
        refresh = true;
        controls.replaceChildren(button('关闭', async () => { dialog.close(); }));
      }
    } finally {
      busy = false;
      cancel.disabled = false;
    }
  }, action === 'reject' ? 'danger' : 'primary');

  controls.append(cancel, primary);
  dialog.append(heading, node('p', title, 'muted'), body, notice, controls);
  dialog.addEventListener('cancel', (event) => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', () => {
    if (preview && !refresh) void call('cancelSingleReview', { confirmationSecret: preview.confirmationSecret }).catch(() => {});
    dialog.remove();
    if (refresh) reloadApprovalPage();
  }, { once: true });
  mount.append(dialog);
  dialog.showModal();
}

export async function showSingleReview(mount: HTMLElement): Promise<void> {
  const { available } = await call<{ available: boolean }>('singleReviewOptions');
  if (!available) {
    mount.append(node('p', '可查看原单。钉钉当前未确认此账号有可处理的待办。', 'muted'));
    return;
  }
  const actions = node('div', undefined, 'actions approval-actions');
  for (const action of Object.keys(singleReviewLabels) as SingleReviewAction[]) {
    const appearance = action === 'approve' ? 'primary' : action === 'reject' ? 'danger' : undefined;
    actions.append(button(singleReviewLabels[action], async () => showDialog(mount, action), appearance));
  }
  mount.append(actions);
}
