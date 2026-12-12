export const timingDay = 86_400_000;
export const overviewPageLimit = 10;
const recordsRoot = 'dingtalk-oa://overview/';

export type OverviewPeriod = 7 | 30;
export type OverviewKind = 'handled' | 'active' | 'finished';
export type FlowRole = 'started' | 'pending' | 'handled';
export type ReminderEntry = { at: number; count: number; accepted: boolean };
export type ApprovalTimingRow = {
  lastReminder?: ReminderEntry;
  ref: string;
  title: string;
  subject?: string;
  status?: string;
  applicant?: string;
  template?: string;
  submittedAt?: number;
  finishedAt?: number;
  progress?: ApprovalProgress;
  roles?: FlowRole[];
};
export type ApprovalStep = { node?: string; approver?: string; beganAt?: number; assigneeIsApplicant?: boolean };
export type ApprovalProgress = { readAt: number; submittedAt?: number; steps: ApprovalStep[];
  completed?: Array<{ node?: string; completedAt: number }> };
export type FlowQueue = { total: number; long: number; unmeasured: number; partial: boolean; rows: ApprovalTimingRow[] };
export type TrackedFlowQueue = FlowQueue & { hasHistory: boolean };
export type ApprovalOverview = {
  readAt: number;
  pending?: FlowQueue;
  started?: TrackedFlowQueue;
  handled?: TrackedFlowQueue;
};
export type OverviewRecords = { rows: ApprovalTimingRow[]; hasMore: boolean; limited: boolean };

export function longestFlowWait(row: ApprovalTimingRow): number | undefined {
  const progress = row.progress;
  if (!progress) return;
  const waits = progress.steps.flatMap(({ beganAt }) => beganAt === undefined ? [] : [progress.readAt - beganAt]);
  if (waits.length) return Math.max(...waits);
}

export function flowElapsed(row: ApprovalTimingRow, readAt: number): { type: 'node' | 'submitted'; ms: number } | undefined {
  const nodeWait = longestFlowWait(row);
  if (nodeWait !== undefined) return { type: 'node', ms: nodeWait };
  const submittedAt = row.progress?.submittedAt ?? row.submittedAt;
  if (submittedAt !== undefined && submittedAt <= readAt) return { type: 'submitted', ms: readAt - submittedAt };
}

export function relatedFlowQueue(data: ApprovalOverview): FlowQueue | undefined {
  const roles = ['started', 'handled', 'pending'] as const;
  if (!roles.some((role) => data[role])) return;
  const byRef = new Map<string, ApprovalTimingRow>();
  for (const role of roles) {
    for (const row of data[role]?.rows ?? []) {
      const previous = byRef.get(row.ref);
      byRef.set(row.ref, { ...previous, ...row, submittedAt: row.submittedAt ?? previous?.submittedAt,
        progress: row.progress ?? previous?.progress,
        roles: [...new Set([...(previous?.roles ?? []), role])] });
    }
  }
  const running = (row: ApprovalTimingRow) => row.status === 'RUNNING' || row.roles?.includes('pending');
  const date = (row: ApprovalTimingRow) => row.finishedAt ?? row.submittedAt ?? 0;
  const rows = [...byRef.values()].sort((left, right) => {
    const byPending = Number(right.roles?.includes('pending')) - Number(left.roles?.includes('pending'));
    const byRunning = Number(running(right)) - Number(running(left));
    const byWait = (longestFlowWait(right) ?? -1) - (longestFlowWait(left) ?? -1);
    return byPending || byRunning || byWait || date(right) - date(left);
  });
  const active = rows.filter(running);
  return { rows, total: active.length, partial: roles.some((role) => !data[role] || data[role]?.partial),
    long: active.filter((row) => (longestFlowWait(row) ?? -1) > timingDay).length,
    unmeasured: active.filter((row) => longestFlowWait(row) === undefined).length };
}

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

export type DurationSample = { ref: string; title: string; template: string; elapsed: number; finishedAt: number };
export type ApprovalDurations = {
  from: string; readAt: number; partial: boolean; unmeasured: number;
  count: number; average?: number; median?: number; overDay: number;
  groups: Array<{ template: string; count: number; average: number }>;
  longest: DurationSample[];
};

export function summarizeDurations(rows: DurationSample[], from: string, readAt: number, partial: boolean, unmeasured: number): ApprovalDurations {
  const sorted = [...rows].sort((a,b) => b.elapsed - a.elapsed);
  const count = sorted.length;
  const grouped = new Map<string, { count: number; total: number }>();
  let total = 0;
  for (const { template, elapsed } of sorted) {
    total += elapsed;
    const entry = grouped.get(template) ?? { count: 0, total: 0 };
    entry.count++;
    entry.total += elapsed;
    grouped.set(template, entry);
  }
  const groups = [...grouped].map(([template, item]) => ({ template, count: item.count, average: item.total / item.count }))
    .sort((a,b) => b.average - a.average);
  const median = count ? (sorted[Math.floor((count-1)/2)]!.elapsed + sorted[Math.floor(count/2)]!.elapsed) / 2 : undefined;
  return { from, readAt, partial, unmeasured, count, average: count ? total / count : undefined, median,
    overDay: sorted.filter(row => row.elapsed > timingDay).length, groups, longest: sorted.slice(0,3) };
}
