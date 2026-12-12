import type { reminderJournal } from './approval-followup.js';
import { type DingTalkReader, object } from './dws.js';
import { needsDingTalkReauthorization } from './dingtalk-read-status.js';
import { currentApprovalAccount, pendingRows, readEmployeeApproval, records } from './live-data.js';
import { summarizeDurations, type DurationSample, longestFlowWait, overviewPageLimit, timingDay, type ApprovalOverview, type ApprovalProgress, type ApprovalStep,
  type ApprovalTimingRow, type FlowQueue, type OverviewKind, type OverviewPeriod, type OverviewRecords,
  type TrackedFlowQueue } from './overview-contract.js';

type ReadClient = Pick<DingTalkReader, 'account' | 'list' | 'detail' | 'approvalTemplate' | 'contacts'>;
type Kind = OverviewKind | 'pending' | 'submitted' | 'handled-active';
type Entry = ApprovalTimingRow & { id: string; corpId?: string; activity?: string; taskId?: string; applicantId?: string };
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
  if (response?.success === false || response?.ok === false) throw new Error('钉钉未确认列表。');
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
    if (((kind === 'active' || kind === 'handled-active') && parsed.status !== 'RUNNING')
      || (kind === 'finished' && parsed.status !== 'COMPLETED')) continue;
    const fields = parsed.summaryFields ?? [];
    const timeField = fields.find(({ label }) => /^(开始时间|开始日期|出发时间)$/.test(label));
    const subject = fields.find(({ label }) => /^(项目名称|申请内容|申请事项|目的地|出差地点)$/.test(label))?.value
      ?? (timeField ? timeField.label + ' ' + timeField.value : undefined);
    if (kind === 'finished' && row.processInstanceId !== parsed.id) throw new Error('审批单号无法核实。');
    entries.push({ id: parsed.id, corpId: text(row.corpId), ref: instancePrefix + parsed.id, title: parsed.title, template: parsed.template,
      subject: subject?.replace(/\s+/g, ' ').slice(0, 110),
      status: parsed.status, applicant: parsed.applicant, submittedAt: timestamp(row.processCreateTime ?? row.createTime),
      finishedAt: timestamp(row.processEndTime ?? row.finishTime), activity: text(row.activityId), taskId: text(row.taskId),
      applicantId: text(row.originatorId) });
  }
  return { entries, hasMore: envelope.hasMore };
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

function completedOperations(detail: Record<string, unknown>, readAt: number) {
  if (!Array.isArray(detail.tasks) || !Array.isArray(detail.operationRecords)) return [];
  const completed = new Set(detail.tasks.map(object).flatMap((task) => {
    const id = text(task?.taskId);
    return (task?.taskStatus ?? task?.status) === 'COMPLETED' && id ? [id] : [];
  }));
  const events = new Map<string, { activity?: string; node?: string; completedAt: number }>();
  for (const raw of detail.operationRecords) {
    const row = object(raw);
    const id = text(row?.taskId);
    const completedAt = timestamp(row?.date);
    if (id && completed.has(id) && row?.type === 'EXECUTE_TASK_NORMAL' && completedAt !== undefined && completedAt <= readAt) {
      const current = events.get(id);
      if (!current || current.completedAt < completedAt) {
        events.set(id, { activity: text(row.activityId), node: text(row.activityName), completedAt });
      }
    }
  }
  return [...events.values()].sort((a, b) => a.completedAt - b.completedAt).slice(-3);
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

function publicRow(entry: Entry, progress?: ApprovalProgress): ApprovalTimingRow {
  const { ref, title, subject, status, applicant, template, submittedAt, finishedAt } = entry;
  return { ref, title, subject, status, applicant, template, submittedAt, finishedAt, progress };
}

export function makeApprovalOverview(client: ReadClient, journal?: ReturnType<typeof reminderJournal>) {
  type CachedOverview = { profile: string; until?: number; request: Promise<ApprovalOverview> };
  let last: CachedOverview | undefined;

  async function page(owner: Account, kind: Kind, offset: number, from?: string) {
    const source = kind === 'pending' ? 'list-pending'
      : kind === 'handled' || kind === 'handled-active' ? 'list-executed' : 'list-submitted';
    const status = kind === 'active' || kind === 'handled-active' ? 'RUNNING' : kind === 'finished' ? 'COMPLETED' : undefined;
    return listEntries(await client.list(source, '', offset, undefined, {
      profile: owner.profile, status, finishedFrom: from,
    }), kind);
  }

  async function collect(owner: Account, kind: Kind, from?: string) {
    const entries = new Map<string, Entry>();
    for (let index = 1; index <= overviewPageLimit; index++) {
      let result;
      try { result = await page(owner, kind, index, from); }
      catch (error) {
        if (index === 1 || needsDingTalkReauthorization(error)) throw error;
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
      async progress(entry: Entry, pending = false, checkedDetail?: Record<string, unknown>): Promise<ApprovalProgress> {
        const data = checkedDetail ?? await detail(entry.id);
        const tasks = unresolvedTasks(data, entry, pending ? owner : undefined);
        const completed = completedOperations(data, readAt);
        const code = text(data.processCode);
        const applicantId = text(data.originatorUserid ?? data.originatorUserId) ?? entry.applicantId;
        const names = code && validId.test(code) && [...tasks, ...completed].some((task) => task.activity && !task.node)
          ? await template(code) : undefined;
        const steps = await mapBounded(tasks, async ({ node, beganAt, activity, user }) => {
          const assigneeIsApplicant = user !== undefined && user === applicantId;
          const approver = user && validId.test(user) ? await contact(user) : undefined;
          return {
            node: node ?? (activity ? names?.get(activity) : undefined),
            beganAt: elapsed(beganAt, readAt) === undefined ? undefined : beganAt,
            approver: approver ?? (assigneeIsApplicant ? entry.applicant : undefined),
            ...(assigneeIsApplicant ? { assigneeIsApplicant } : {}),
          };
        });
        return { readAt, submittedAt: timestamp(data.createTime) ?? entry.submittedAt, steps,
          ...(completed.length ? { completed: completed.map(({ activity, node, completedAt }) => ({
            node: node ?? (activity ? names?.get(activity) : undefined), completedAt,
          })) } : {}) };
      },
    };
  }

  function windowStart(period: OverviewPeriod, now: number) {
    return shanghaiDay.format(now - (period - 1) * timingDay);
  }

  async function readOverview(owner: Account, readAt: number): Promise<ApprovalOverview> {
    const reader = dataReader(owner, readAt);
    async function waiting(kind: 'pending' | 'active' | 'handled-active'): Promise<FlowQueue> {
      const { entries, partial } = await collect(owner, kind);
      const sample = entries.slice(0, 20);
      const rows = await mapBounded(sample, async (entry) => {
        const progress = await reader.progress(entry, kind === 'pending').catch((error: unknown) => {
          if (needsDingTalkReauthorization(error)) throw error;
          return undefined;
        });
        const row = publicRow(entry, progress);
        if (journal && kind === 'active' && entry.applicantId === owner.id) {
          row.lastReminder = (await journal.read(owner.profile, entry.id).catch(() => []))[0];
        }
        return { row, wait: longestFlowWait(row) };
      });
      const measured = rows.filter(({ wait }) => wait !== undefined).length;
      const long = rows.filter(({ wait }) => wait !== undefined && wait > timingDay).length;
      rows.sort((a, b) => (b.wait ?? -1) - (a.wait ?? -1));
      return { total: entries.length, unmeasured: entries.length - measured, long, partial,
        rows: [...rows.map(({ row }) => row), ...entries.slice(sample.length).map((entry) => publicRow(entry))] };
    }
    function loaded<T>(result: PromiseSettledResult<T>): T | undefined {
      if (result.status === 'fulfilled') return result.value;
      if (needsDingTalkReauthorization(result.reason)) throw result.reason;
    }
    async function tracked(active: 'active' | 'handled-active', recentKind: 'submitted' | 'handled'): Promise<TrackedFlowQueue | undefined> {
      const [activeResult, recentResult] = await Promise.allSettled([waiting(active), page(owner, recentKind, 1)]);
      const current = loaded(activeResult);
      const recentPage = loaded(recentResult);
      if (!current && !recentPage) return;
      const known = new Map((current?.rows ?? []).map((row) => [row.ref, row]));
      for (const entry of recentPage?.entries ?? []) {
        if (!known.has(entry.ref)) known.set(entry.ref, publicRow(entry));
      }
      const rows = [...known.values()];
      const total = rows.filter((row) => row.status === 'RUNNING').length;
      return { rows, total, long: current?.long ?? 0, partial: !current || current.partial || !recentPage,
        unmeasured: (current?.unmeasured ?? 0) + Math.max(0, total - (current?.total ?? 0)),
        hasHistory: recentPage?.hasMore === true || !recentPage };
    }
    const [pending, started, handled] = await Promise.allSettled([
      waiting('pending'), tracked('active', 'submitted'), tracked('handled-active', 'handled'),
    ]);
    return { readAt, pending: loaded(pending), started: loaded(started), handled: loaded(handled) };
  }

  return {
    invalidate() { last = undefined; },
    async overview(force = false, expectedProfile?: string): Promise<ApprovalOverview> {
      const owner = await currentApprovalAccount(client);
      if (expectedProfile && owner.profile !== expectedProfile) throw new Error('钉钉账号已切换，请刷新');
      const now = Date.now();
      if (last?.profile === owner.profile && (last.until === undefined || (!force && last.until > now))) return last.request;
      const entry: CachedOverview = { profile: owner.profile, request: readOverview(owner, now) };
      last = entry;
      try {
        const result = await entry.request;
        if ([result.started, result.pending, result.handled].every((queue) => queue && !queue.partial)) {
          entry.until = Date.now() + 45_000;
        } else if (last === entry) last = undefined;
        return result;
      } catch (error) {
        if (last === entry) last = undefined;
        throw error;
      }
    },
    async durations(period: OverviewPeriod) {
      if (period !== 7 && period !== 30) throw new Error('请选择近 7 天或近 30 天。');
      const owner = await currentApprovalAccount(client);
      const readAt = Date.now();
      const from = windowStart(period, readAt);
      const beginning = Date.parse(from + 'T00:00:00+08:00');
      const samples = new Map<string, DurationSample>();
      const invalid = new Set<string>();
      let partial = false;
      for (let index = 1; index <= overviewPageLimit; index++) {
        let result;
        try {
          const payload = await client.list('list-submitted', '', index, undefined, {
            profile: owner.profile, originatorId: owner.id, status: 'COMPLETED', finishedFrom: from,
          });
          result = listEntries(payload, 'finished');
        } catch (error) {
          if (index === 1 || needsDingTalkReauthorization(error)) throw error;
          partial = true;
          break;
        }
        for (const entry of result.entries) {
          if (entry.applicantId !== owner.id || (entry.corpId !== undefined && entry.corpId !== owner.profile.split(':')[0])) {
            partial = true;
            continue;
          }
          if (samples.has(entry.id)) continue;
          const { submittedAt, finishedAt } = entry;
          if (finishedAt !== undefined && finishedAt < beginning) continue;
          if (!submittedAt || !finishedAt || submittedAt > finishedAt || finishedAt > readAt) {
            invalid.add(entry.id);
            continue;
          }
          invalid.delete(entry.id);
          samples.set(entry.id, { ref: entry.ref, title: entry.title, template: entry.template || '未识别类型',
            elapsed: finishedAt - submittedAt, finishedAt });
        }
        if (!result.hasMore) break;
        if (index === overviewPageLimit || result.entries.length === 0) { partial = true; break; }
      }
      if ((await currentApprovalAccount(client)).profile !== owner.profile) throw new Error('钉钉账号已切换，请刷新。');
      return summarizeDurations([...samples.values()], from, readAt, partial, invalid.size);
    },
    async list(kind: OverviewKind, index: number, period?: OverviewPeriod): Promise<OverviewRecords> {
      const owner = await currentApprovalAccount(client);
      const now = Date.now();
      const { entries, hasMore } = await page(owner, kind, index, period ? windowStart(period, now) : undefined);
      if (kind !== 'active') return { rows: entries.map((entry) => publicRow(entry)), hasMore, limited: index === overviewPageLimit };
      const reader = dataReader(owner, now);
      const rows = await mapBounded(entries, async (entry) =>
        publicRow(entry, await reader.progress(entry).catch(() => undefined)));
      return { rows, hasMore, limited: index === overviewPageLimit };
    },
    async progress(ref: string): Promise<ApprovalProgress> {
      const id = ref.startsWith(instancePrefix) ? ref.slice(instancePrefix.length) : '';
      if (!validId.test(id)) throw new Error('请从审批列表打开单据。');
      const owner = await currentApprovalAccount(client);
      const { detail, row } = await readEmployeeApproval(client, owner.profile, id);
      const [entry] = listEntries({ result: { values: [row], hasMore: false } }, 'submitted').entries;
      if (!entry) throw new Error('钉钉未返回可核验的审批记录。');
      const reader = dataReader(owner, Date.now());
      return reader.progress(entry, false, detail);
    },
  };
}
