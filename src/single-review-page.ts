import { button, call, node, reloadApprovalPage } from './live-page.js';
import { operationLabels, singleReviewLabels, type ReviewOptions, type SingleReviewAction } from './single-review-contract.js';
import { reviewDialog } from './review-dialog.js';

export async function showSingleReview(mount: HTMLElement): Promise<void> {
  const { available, operations = [] } = await call<ReviewOptions>('singleReviewOptions');
  if (!available && !operations.length) {
    mount.append(node('p', '可查看原单。钉钉当前未确认此账号有可处理的待办。', 'muted'));
    return;
  }
  const actions = node('div', undefined, 'actions approval-actions');
  const labels = { ...singleReviewLabels, ...operationLabels };
  const basic = available ? Object.keys(singleReviewLabels) as SingleReviewAction[] : [];
  for (const action of [...basic, ...operations]) {
    const appearance = action === 'approve' ? 'primary' : action === 'reject' || action === 'revoke' ? 'danger' : undefined;
    actions.append(button(labels[action], async () => {
      const title = mount.closest('article')?.querySelector('h1')?.textContent ?? '钉钉审批单';
      reviewDialog(mount, action, title, call, reloadApprovalPage);
    }, appearance));
  }
  mount.append(actions);
}
