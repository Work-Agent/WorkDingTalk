import { type DingTalkReader, object } from './dws.js';
import { pendingRows, records } from './live-data.js';
import { overviewPageLimit, timingDay, type ApprovalOverview, type ApprovalProgress, type ApprovalStep,
  type ApprovalTimingRow, type OverviewKind, type OverviewPeriod, type OverviewRecords, type TimingMetric } from './overview-contract.js';

type ReadClient = Pick<DingTalkReader, 'account' | 'list' | 'detail' | 'approvalTemplate' | 'contacts'>;
type Kind = OverviewKind | 'pending' | 'unread';
type Entry = ApprovalTimingRow & { id: string; activity?: string; taskId?: string };
type Account = { profile: string; id: string };
type Task = ApprovalStep & { activity?: string; user?: string };
const validId = /^[A-Za-z0-9_-]{1,160}$/;
const instancePrefix = 'dingtalk-oa://instances/';
const shanghaiDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' });

function text(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
}

function timestamp(value: unknown): number | undefined {
  const raw = text(value);
  if (!raw) return;
  const time = /^\d{13}$/.test(raw) ? Number(raw) : /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(raw) ? Date.parse(raw) : NaN;
  if (Number.isFinite(time) && time > 0) return time;
}

function elapsed(start?: number, end?: number): number | undefined {
  if (start !== undefined && end !== undefined && end >= start) return end - start;
}

function listEntries(payload: unknown, kind: Kind) {
  const response = object(payload);
  const envelope = object(response?.result);
  if (response?.success === true && Array.isArray(envelope?.values) && !envelope.values.length && envelope.hasMore === undefined) {
    return { entries: [], hasMore: false };
  }
  if (!Array.isArray(envelope?.values) || typeof envelope.hasMore !== 'boolean') throw new Error('无法核对钉钉列表。');
  const entries: Entry[] = [];
  for (const raw of envelope.values) {
    const row = object(raw);
    if (!row) throw new Error('钉钉列表包含无法识别的记录。');
    const [parsed] = pendingRows([row]);
    if (!parsed || !validId.test(parsed.id)) throw new Error('钉钉列表缺少有效的审批单号。');
    if ((kind === 'active' && parsed.status !== 'RUNNING') || (kind === 'finished' && parsed.status !== 'COMPLETED')) continue;
    entries.push({ id: parsed.id, ref: instancePrefix + parsed.id, title: parsed.title,
      status: parsed.status, applicant: parsed.applicant, submittedAt: timestamp(row.processCreateTime ?? row.createTime),
      finishedAt: timestamp(row.processEndTime ?? row.finishTime), activity: text(row.activityId), taskId: text(row.taskId) });
  }
  return { entries, hasMore: envelope.hasMore };
}

function ownTask(detail: Record<string, unknown>, id: string, taskId?: string) {
  return (Array.isArray(detail.tasks) ? detail.tasks : []).map(object).find((task) =>
    task && text(task.userId) === id && text(task.taskId) === taskId);
}

function startedAt(task?: Record<string, unknown>) {
  return timestamp(task?.createTime ?? task?.taskCreateTime ?? task?.startTime);
}

function stepName(detail: Record<string, unknown>, activity?: string) {
  if (!activity || !Array.isArray(detail.operationRecords)) return;
  const names = new Set(detail.operationRecords.map(object).flatMap((row) => {
    const name = text(row?.activityName ?? row?.showName);
    return row?.activityId === activity && name && /^EXECUTE_TASK/.test(text(row?.type) ?? '') ? [name] : [];
  }));
  if (names.size === 1) return [...names][0];
}

function unresolvedTasks(detail: Record<string, unknown>, entry?: Entry, owner?: Account): Task[] {
  if (detail.status !== 'RUNNING' || !Array.isArray(detail.tasks)) return [];
  return detail.tasks.flatMap((raw) => {
    const task = object(raw);
    if (!task || (task.taskStatus ?? task.status) !== 'RUNNING') return [];
    const id = text(task.taskId);
    const user = text(task.userId);
    if (owner && user !== owner.id) return [];
    const activity = text(task.activityId) ?? (id && id === entry?.taskId ? entry.activity : undefined);
    return [{ user, activity, node: text(task.activityName ?? task.nodeName) ?? stepName(detail, activity), beganAt: startedAt(task) }];
  });
}

async function mapBounded<T, R>(list: T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, list.length) }, async () => {
    while (next < list.length) {
      const index = next++;
      results[index] = await read(list[index]!);
    }
  }));
  return results;
}

function metric(durations: Array<number | undefined>, partial: boolean): TimingMetric {
  const known = durations.filter((item): item is number => item !== undefined).sort((a, b) => a - b);
  const middle = Math.floor(known.length / 2);
  const median = !known.length ? undefined : known.length % 2 ? known[middle] : (known[middle - 1]! + known[middle]!) / 2;
  return { total: durations.length, inspected: durations.length, measured: known.length, median, partial };
}

function publicRow(entry: Entry, progress?: ApprovalProgress): ApprovalTimingRow {
  const { ref, title, status, applicant, submittedAt, finishedAt } = entry;
  return { ref, title, status, applicant, submittedAt, finishedAt, progress };
}

export function makeApprovalOverview(client: ReadClient) {
  let last: { profile: string; period: OverviewPeriod; until: number; request: Promise<ApprovalOverview> } | undefined;
  const recent = new Map<string, Entry>();

  async function account(): Promise<Account> {
    const response = await client.account();
    const org = text(response.corp_id);
    const id = text(response.user_id);
    if (response.authenticated !== true || !org || !id || !validId.test(org) || !validId.test(id)) {
      throw new Error('请先连接钉钉并选择组织。');
    }
    return { profile: org + ':' + id, id };
  }

  async function page(owner: Account, kind: Kind, offset: number, from?: string) {
    const source = kind === 'pending' ? 'list-pending' : kind === 'unread' ? 'list-cc'
      : kind === 'handled' ? 'list-executed' : 'list-submitted';
    const status = kind === 'active' ? 'RUNNING' : kind === 'finished' ? 'COMPLETED' : undefined;
    return listEntries(await client.list(source, '', offset, undefined, {
      profile: owner.profile, status, finishedFrom: from, unread: kind === 'unread',
    }), kind);
  }

  async function collect(owner: Account, kind: Kind, from?: string) {
    const entries = new Map<string, Entry>();
    for (let index = 1; index <= overviewPageLimit; index++) {
      let result;
      try { result = await page(owner, kind, index, from); }
      catch (error) {
        if (index === 1) throw error;
        return { entries: [...entries.values()], partial: true };
      }
      for (const item of result.entries) entries.set(kind === 'handled' ? item.id + ':' + item.taskId : item.id, item);
      if (!result.hasMore) return { entries: [...entries.values()], partial: false };
    }
    return { entries: [...entries.values()], partial: true };
  }

  async function verifiedDetail(owner: Account, id: string) {
    const detail = object((await client.detail(id, owner.profile)).result);
    if (!detail || detail.processInstanceId !== id) throw new Error('钉钉没有返回可核验的审批详情。');
    return detail;
  }

  function dataReader(owner: Account, readAt: number) {
    const templates = new Map<string, Promise<Map<string, string>>>();
    const contacts = new Map<string, Promise<string | undefined>>();
    const details = new Map<string, Promise<Record<string, unknown>>>();
    function detail(id: string) {
      let request = details.get(id);
      if (!request) {
        request = verifiedDetail(owner, id);
        details.set(id, request);
      }
      return request;
    }
    function template(code: string) {
      let request = templates.get(code);
      if (!request) {
        request = client.approvalTemplate(owner.profile, code).then((response) => {
          const data = object(response.data);
          const entry = (Array.isArray(data?.templates) ? data.templates : []).map(object)
            .find((item) => item?.processCode === code);
          const names = new Map<string, string>();
          for (const item of records(entry?.processConfig)) {
            const id = text(item.nodeId);
            const name = text(item.name);
            if (id && name) names.set(id, name);
          }
          return names;
        }).catch(() => new Map<string, string>());
        templates.set(code, request);
      }
      return request;
    }
    function contact(id: string) {
      let request = contacts.get(id);
      if (!request) {
        request = client.contacts(owner.profile, [id]).then((response) => {
          const result = Array.isArray(response.result) ? response.result : [];
          return result.map((row) => object(object(row)?.orgEmployeeModel))
            .find((person) => person?.orgUserId === id && (!person.orgId || owner.profile.startsWith(person.orgId + ':')))
            ?.orgUserName;
        }).then(text).catch(() => undefined);
        contacts.set(id, request);
      }
      return request;
    }
    return {
      detail,
      async progress(entry: Entry, pending = false): Promise<ApprovalProgress> {
        const data = await detail(entry.id);
        const tasks = unresolvedTasks(data, entry, pending ? owner : undefined);
        const code = text(data.processCode);
        const names = code && validId.test(code) && tasks.some((task) => task.activity && !task.node)
          ? await template(code) : undefined;
        const steps = await mapBounded(tasks, async ({ node, beganAt, activity, user }) => ({
          node: node ?? (activity ? names?.get(activity) : undefined),
          beganAt: elapsed(beganAt, readAt) === undefined ? undefined : beganAt,
          approver: user && validId.test(user) ? await contact(user) : undefined,
        }));
        return { readAt, submittedAt: timestamp(data.createTime) ?? entry.submittedAt, steps };
      },
      async handled(entry: Entry, from: number) {
        const data = await detail(entry.id);
        const task = entry.taskId ? ownTask(data, owner.id, entry.taskId) : undefined;
        const end = timestamp(task?.finishTime ?? task?.taskFinishTime);
        if (end !== undefined && end >= from && end <= readAt) return elapsed(startedAt(task), end);
      },
    };
  }

  function remember(owner: Account, entry: Entry) {
    const key = owner.profile + '/' + entry.id;
    const previous = recent.get(key);
    recent.set(key, entry.taskId || !previous ? entry : { ...entry, taskId: previous.taskId, activity: previous.activity });
    if (recent.size > 400) recent.delete(recent.keys().next().value!);
  }

  function windowStart(period: OverviewPeriod, now: number) {
    return shanghaiDay.format(now - (period - 1) * timingDay);
  }

  async function readOverview(owner: Account, period: OverviewPeriod, readAt: number): Promise<ApprovalOverview> {
    const reader = dataReader(owner, readAt);
    const from = windowStart(period, readAt);
    const periodStart = Date.parse(from + 'T00:00:00+08:00');
    async function waiting(kind: 'pending' | 'active') {
      const { entries, partial } = await collect(owner, kind);
      const sample = entries.slice(0, 20);
      const rows = await mapBounded(sample, async (entry) => {
        remember(owner, entry);
        const progress = await reader.progress(entry, kind === 'pending').catch(() => undefined);
        const waits = progress?.steps.flatMap(({ beganAt }) => beganAt === undefined ? [] : [readAt - beganAt]) ?? [];
        const wait = waits.length ? Math.max(...waits) : undefined;
        return { row: publicRow(entry, progress), wait };
      });
      const measured = rows.filter(({ wait }) => wait !== undefined).length;
      const long = rows.filter(({ wait }) => wait !== undefined && wait > timingDay).length;
      rows.sort((a, b) => (b.wait ?? -1) - (a.wait ?? -1));
      return { total: entries.length, inspected: sample.length, measured, long, partial, rows: rows.slice(0, 3).map(({ row }) => row) };
    }
    async function handled() {
      const { entries, partial } = await collect(owner, 'handled', from);
      const sample = entries.slice(0, 20);
      const durations = await mapBounded(sample, (entry) => reader.handled(entry, periodStart).catch(() => undefined));
      return { ...metric(durations, partial || sample.length !== entries.length), total: entries.length };
    }
    async function finished() {
      const { entries, partial } = await collect(owner, 'finished', from);
      return metric(entries.map(({ submittedAt, finishedAt }) => finishedAt !== undefined && finishedAt >= periodStart && finishedAt <= readAt
        ? elapsed(submittedAt, finishedAt) : undefined), partial);
    }
    const [pending, active, handledResult, finishedResult, unread] = await Promise.allSettled([
      waiting('pending'), waiting('active'), handled(), finished(), collect(owner, 'unread'),
    ]);
    return {
      readAt, pending: pending.status === 'fulfilled' ? pending.value : undefined,
      active: active.status === 'fulfilled' ? active.value : undefined,
      handled: handledResult.status === 'fulfilled' ? handledResult.value : undefined,
      finished: finishedResult.status === 'fulfilled' ? finishedResult.value : undefined,
      unread: unread.status === 'fulfilled' ? { total: unread.value.entries.length, partial: unread.value.partial } : undefined,
    };
  }

  return {
    invalidate() { last = undefined; recent.clear(); },
    async overview(period: OverviewPeriod, force = false): Promise<ApprovalOverview> {
      const owner = await account();
      const now = Date.now();
      if (!force && last?.profile === owner.profile && last.period === period && last.until > now) return last.request;
      const request = readOverview(owner, period, now);
      last = { profile: owner.profile, period, until: now + 45_000, request };
      return request;
    },
    async list(kind: OverviewKind, index: number, period?: OverviewPeriod): Promise<OverviewRecords> {
      const owner = await account();
      const now = Date.now();
      const { entries, hasMore } = await page(owner, kind, index, period ? windowStart(period, now) : undefined);
      if (kind !== 'active') return { rows: entries.map((entry) => publicRow(entry)), hasMore, limited: index === overviewPageLimit };
      const reader = dataReader(owner, now);
      const rows = await mapBounded(entries, async (entry) => {
        remember(owner, entry);
        return publicRow(entry, await reader.progress(entry).catch(() => undefined));
      });
      return { rows, hasMore, limited: index === overviewPageLimit };
    },
    async progress(ref: string): Promise<ApprovalProgress> {
      const id = ref.startsWith(instancePrefix) ? ref.slice(instancePrefix.length) : '';
      if (!validId.test(id)) throw new Error('请从审批列表打开单据。');
      const owner = await account();
      const reader = dataReader(owner, Date.now());
      let entry = recent.get(owner.profile + '/' + id) ?? { id, ref, title: '钉钉审批单' };
      const detail = await reader.detail(id);
      if (unresolvedTasks(detail, entry, owner).some((task) => !task.activity)) {
        const list = await collect(owner, 'pending').catch(() => undefined);
        entry = list?.entries.find((item) => item.id === id) ?? entry;
        remember(owner, entry);
      }
      return reader.progress(entry);
    },
  };
}
