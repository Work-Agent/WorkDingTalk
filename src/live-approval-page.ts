import { showApplication, showApplicationCatalog } from './application-page.js';
import { startLivePage } from './live-page.js';
import { showSingleReview } from './single-review-page.js';

startLivePage(async (view, mount) => {
  if (view === 'document') await showSingleReview(mount);
  else await showApplicationCatalog(view, mount);
}, true, showApplication);
