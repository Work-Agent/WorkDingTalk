export const timingDay = 86_400_000;
export const overviewPageLimit = 10;
const recordsRoot = 'dingtalk-oa://overview/';

export type OverviewPeriod = 7 | 30;
export type OverviewKind = 'handled' | 'active' | 'finished';
export type ApprovalTimingRow = {
  ref: string;
  title: string;
  status?: string;
  applicant?: string;
  submittedAt?: number;
  finishedAt?: number;
  progress?: ApprovalProgress;
};
export type ApprovalStep = { node?: string; approver?: string; beganAt?: number };
export type ApprovalProgress = { readAt: number; submittedAt?: number; steps: ApprovalStep[] };
export type TimingMetric = { total: number; inspected: number; measured: number; median?: number; partial: boolean };
type WaitingSummary = { total: number; inspected: number; measured: number; long: number; partial: boolean; rows: ApprovalTimingRow[] };
export type ApprovalOverview = {
  readAt: number;
  pending?: WaitingSummary;
  active?: WaitingSummary;
  handled?: TimingMetric;
  finished?: TimingMetric;
  unread?: { total: number; partial: boolean };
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
