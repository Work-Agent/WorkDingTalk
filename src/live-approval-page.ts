import { showApplication, showApplicationCatalog } from './application-page.js';
import { node, startLivePage } from './live-page.js';
import { showSingleReview } from './single-review-page.js';
import { pendingRef, submittedRef } from './approval.js';
import { approvalNavigation, approvalSubNavigation, showApprovalProgress, showOverviewPage } from './overview-page.js';

startLivePage(async (view, mount) => {
  if (view === 'document') await showSingleReview(mount);
  if (view === 'pending' || view === 'submitted') approvalSubNavigation(view === 'pending' ? pendingRef : submittedRef, mount);
}, true, showApplication, {
  navigate(ref) {
    const header = document.querySelector('.page-context');
    if (header) {
      const create = node('div', undefined, 'oa-create');
      showApplicationCatalog(create);
      header.querySelector('.muted')?.replaceWith(create);
    }
    approvalNavigation(ref);
  },
  render: showOverviewPage,
  progress: showApprovalProgress,
});
