export const timingDay = 86_400_000;
export const overviewPageLimit = 10;
const recordsRoot = 'dingtalk-oa://overview/';

export type OverviewPeriod = 7 | 30;
export type OverviewKind = 'handled' | 'active' | 'finished';
export type ApprovalTimingRow = {
  ref: string;
  title: string;
  subject?: string;
  status?: string;
  applicant?: string;
  template?: string;
  submittedAt?: number;
  finishedAt?: number;
  progress?: ApprovalProgress;
};
export type ApprovalStep = { node?: string; approver?: string; beganAt?: number };
export type ApprovalProgress = { readAt: number; submittedAt?: number; steps: ApprovalStep[];
  completed?: Array<{ node?: string; completedAt: number }> };
export type FlowQueue = { total: number; long: number; unmeasured: number; partial: boolean; rows: ApprovalTimingRow[] };
export type ApprovalOverview = {
  readAt: number;
  pending?: FlowQueue;
  started?: FlowQueue & { hasHistory: boolean };
};
export type OverviewRecords = { rows: ApprovalTimingRow[]; hasMore: boolean; limited: boolean };

export function overviewRecordsRef(kind: OverviewKind, period?: OverviewPeriod): string {
  return recordsRoot + kind + (period ? '/' + period : '');
}

export function overviewRecordsView(ref: string): { kind: OverviewKind; period?: OverviewPeriod } | undefined {
  if (!ref.startsWith(recordsRoot)) return;
  const [kind, days, extra] = ref.slice(recordsRoot.length).split('/');
  if (extra !== undefined || (kind !== 'handled' && kind !== 'active' && kind !== 'finished')) return;
  if (days === undefined) return { kind };
  if (kind !== 'active' && (days === '7' || days === '30')) return { kind, period: days === '7' ? 7 : 30 };
}
