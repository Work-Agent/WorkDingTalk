import { setTimeout as delay } from 'node:timers/promises';
import { object, TemporaryDingTalkReadError, type DingTalkReader } from './dws.js';
import { approvalReadDenied, approvalReadUnconfirmed, needsDingTalkReauthorization } from './dingtalk-read-status.js';
import { displayField, masked, visibleFiles, type Field } from './approval-values.js';

export type { Field };
export type Pending = {
  id: string; title: string; createdAt?: number; applicant?: string; status?: string;
  template?: string; summaryFields?: Field[];
};
export type FileRecord = { id: string; name: string; size?: number };
export type Detail = { title: string; status: string; fields: Field[]; attachments: FileRecord[] };

function valueAt(item: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = item[key];
    if (typeof value === 'string' && value.trim()) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

export function records(value: unknown, depth = 0): Record<string, unknown>[] {
  if (depth > 8 || value == null) return [];
  if (typeof value === 'string' && /^[\s]*[{\[]/.test(value)) {
    try { return records(JSON.parse(value), depth + 1); } catch { return []; }
  }
  if (Array.isArray(value)) return value.flatMap((row) => records(row, depth + 1));
  const row = object(value);
  return row ? [row, ...Object.values(row).flatMap((cell) => records(cell, depth + 1))] : [];
}

const instanceKeys = ['processInstanceId', 'process_instance_id', 'instanceId', 'processInstanceIdStr'];
const accountPart = /^[A-Za-z0-9_-]{1,160}$/;
const shanghaiDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' });
export const employeeApprovalSources = ['list-pending', 'list-submitted', 'list-executed', 'list-cc'] as const;

export async function currentApprovalAccount(client: Pick<DingTalkReader, 'account'>) {
  const { authenticated, corp_id, user_id, corp_name } = await client.account();
  if (authenticated !== true || typeof corp_id !== 'string' || typeof user_id !== 'string'
    || !accountPart.test(corp_id) || !accountPart.test(user_id)) {
    throw new Error('请先连接钉钉并选择组织。');
  }
  return { profile: corp_id + ':' + user_id, id: user_id, corpName: typeof corp_name === 'string' ? corp_name : '' };
}

class IncompleteEmployeeRead extends Error {}

// 仅合并同一客户端、账号和原单正在进行的展示查询。完成后不缓存权限或附件。
const verifying = new WeakMap<DingTalkReader, Map<string, ReturnType<typeof verifyDisplay>>>();

export function readForDisplay(client: DingTalkReader, profile: string, id: string) {
  let requests = verifying.get(client);
  if (!requests) verifying.set(client, requests = new Map());
  const key = JSON.stringify([profile, id]);
  const pending = requests.get(key);
  if (pending) return pending;
  const request = verifyDisplay(client, profile, id).finally(() => requests.delete(key));
  requests.set(key, request);
  return request;
}

async function verifyDisplay(client: DingTalkReader, profile: string, id: string) {
  const checkAccount = async () => {
    if ((await currentApprovalAccount(client)).profile !== profile) throw new Error('账号已切换，请重新打开原单。');
  };
  for (let attempt = 0; ; attempt++) {
    try {
      const verified = await readEmployeeApproval(client, profile, id);
      await checkAccount();
      return verified;
    } catch (error) {
      if (!(error instanceof IncompleteEmployeeRead || error instanceof TemporaryDingTalkReadError)) throw error;
      if (attempt) throw new Error(approvalReadUnconfirmed);
      await delay(300);
      await checkAccount();
    }
  }
}

export async function readEmployeeApproval(client: Pick<DingTalkReader, 'detail' | 'list'>, profile: string, id: string) {
  // The per-user detail lookup can return unrelated orders. Use its metadata only to narrow the employee-list queries.
  const payload = await client.detail(id, profile);
  const detail = object(payload.result);
  if (payload.ok === false || payload.success === false) throw new Error(approvalReadDenied);
  if (!detail?.processInstanceId) throw new IncompleteEmployeeRead(approvalReadUnconfirmed);
  if (detail.processInstanceId !== id ||
      (detail.corpId !== undefined && detail.corpId !== profile.split(':')[0])) throw new Error(approvalReadDenied);
  const created = valueAt(detail, ['createTime']);
  const timestamp = created && /^\d{13}$/.test(created) ? Number(created) : Date.parse(created ?? '');
  const day = Number.isFinite(timestamp) ? shanghaiDate.format(timestamp) : undefined;
  const originatorId = valueAt(detail, ['originatorUserid', 'originatorUserId']);
  const options = { profile, createdFrom: day, originatorId };

  const results = await Promise.allSettled(employeeApprovalSources.map(async (source) => {
    // DingTalk caps each list query at 200 results. A direct link narrows the search to its applicant and date.
    for (let page = 1; page <= 10; page++) {
      const response = await client.list(source, '', page, day, options);
      const result = object(response.result);
      if (response.success === false || response.ok === false) throw new Error(approvalReadUnconfirmed);
      if (!Array.isArray(result?.values)) break;
      for (const value of result.values) {
        const row = object(value);
        if (row && valueAt(row, instanceKeys) === id && (row.corpId === undefined || row.corpId === profile.split(':')[0])) return row;
      }
      if (result.hasMore === false || (response.success === true && result.hasMore === undefined && !result.values.length)) return;
      if (result.hasMore !== true || !result.values.length) break;
    }
    throw new IncompleteEmployeeRead(approvalReadUnconfirmed);
  }));
  for (const result of results) {
    if (result.status === 'fulfilled' && result.value) return { payload, detail, row: result.value };
  }
  for (const result of results) {
    if (result.status === 'rejected' && needsDingTalkReauthorization(result.reason)) throw result.reason;
  }
  // list 已在传输层重试过网络故障，不再重复整组请求。
  for (const result of results) {
    if (result.status === 'rejected' && !(result.reason instanceof IncompleteEmployeeRead)) throw new Error(approvalReadUnconfirmed);
  }
  if (results.some(result => result.status === 'rejected')) throw new IncompleteEmployeeRead(approvalReadUnconfirmed);
  // 列表查无此单时仍然拒绝访问。展示路径区分无法核实与钉钉明确拒绝。
  throw new IncompleteEmployeeRead(approvalReadDenied);
}

const summaryEntities: Record<string, string> = {
  '&amp;': '&', '&nbsp;': ' ', '&quot;': '"', '&#39;': "'", '&apos;': "'", '&lt;': '<', '&gt;': '>',
};

function summaryFields(value: string | undefined): Field[] {
  if (!value) return [];
  const fields = new Map<string, string>();
  for (const line of value.slice(0, 8_000).replace(/<br\s*\/?>|<\/(?:p|div|li)>/gi, '\n').split(/\r?\n/)) {
    const text = line.replace(/<[^>]*>/g, '').replace(/&(amp|nbsp|quot|#39|apos|lt|gt);/gi,
      (entity) => summaryEntities[entity.toLowerCase()] ?? entity).trim();
    const match = /^([^:：]{1,32})[:：]\s*(.+)$/.exec(text);
    const label = match?.[1]?.trim();
    const content = match?.[2]?.trim();
    if (label && content && !fields.has(label)) fields.set(label, content);
  }
  return [...fields].map(([label, value]) => ({ label, value }));
}

function templateName(row: Record<string, unknown>, title: string | undefined, applicant: string | undefined) {
  const named = valueAt(row, ['processName', 'templateName', 'processDefinitionName']);
  if (named) return named.trim();
  if (!title) return undefined;
  const prefix = applicant ? applicant + '提交的' : '';
  const fromTitle = prefix && title.startsWith(prefix) ? title.slice(prefix.length).trim()
    : title.match(/^.+?提交的(.+)$/)?.[1]?.trim();
  const displayName = fromTitle ?? title.trim();
  // DingTalk titles for the same bot configuration workflow contain the name of the bot.
  if (displayName.endsWith('的配置变更审批')) return '配置变更审批';
  return fromTitle ?? (/(审批|申请|报销单|加班|补卡)$/.test(displayName) ? displayName : undefined);
}

export function pendingRows(payload: unknown): Pending[] {
  const found = new Map<string, Pending>();
  const list = records(payload);
  for (const row of list) {
    const id = valueAt(row, instanceKeys);
    if (!id) continue;
    const title = valueAt(row, ['title', 'processInstanceTitle', 'instanceTitle', 'processTitle', 'subject', 'processName']);
    const timestamp = valueAt(row, ['processCreateTime', 'createTime']);
    const createdAt = timestamp && /^\d{13}$/.test(timestamp) ? Number(timestamp) : undefined;
    const applicant = valueAt(row, ['originatorName']);
    if (!found.has(id) || title) found.set(id, { id, title: title ?? '审批单 · ' + id, createdAt,
      applicant, status: valueAt(row, ['status', 'processInstanceStatus']), template: templateName(row, title, applicant),
      summaryFields: summaryFields(valueAt(row, ['formMassage', 'formMessage'])) });
  }
  if (found.size || Array.isArray(payload) || list.some((row) =>
    ['result', 'data', 'values', 'items', 'list', 'tasks', 'records', 'processInstances', 'listData']
      .some((key) => Array.isArray(row[key]) && (row[key] as unknown[]).length === 0))) {
    return [...found.values()];
  }
  throw new Error('暂不识别钉钉返回的待办格式。');
}

type ReadApprovalPage = (page: number, until?: string) => Promise<Record<string, unknown>>;

export async function* approvalRecords(fetchPage: ReadApprovalPage): AsyncGenerator<Pending> {
  const ids = new Set<string>();
  const windowIds = new Set<string>();
  let until: string | undefined;
  let oldest = Infinity;
  let dateOrderKnown = true;
  for (let page = 1; ; page++) {
    let payload: Record<string, unknown>;
    try { payload = await fetchPage(page, until); }
    catch (error) {
      if (page !== 11 || windowIds.size !== 200 || !dateOrderKnown || !Number.isFinite(oldest)) throw error;
      // DingTalk's date filter includes the whole day. Deduplicate the overlap across windows.
      const boundary = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' }).format(oldest);
      if (until && boundary >= until) throw error;
      until = boundary;
      windowIds.clear();
      oldest = Infinity;
      page = 0;
      continue;
    }
    const result = object(payload.result);
    if (!Array.isArray(result?.values) || typeof result.hasMore !== 'boolean') throw new Error('审批分页结果无法确认。');
    const entries = pendingRows(payload);
    if (entries.length !== result.values.length || entries.some(({ id }) => windowIds.has(id))) {
      throw new Error('审批列表在分页期间变化，请重新读取。');
    }
    for (const entry of entries) {
      const { id, createdAt } = entry;
      windowIds.add(id);
      if (createdAt === undefined || createdAt > oldest) dateOrderKnown = false;
      else oldest = createdAt;
      if (!ids.has(id)) {
        ids.add(id);
        yield entry;
      }
    }
    if (!result.hasMore) return;
    if (!entries.length) throw new Error('审批列表没有返回后续页面。');
  }
}

export async function countApprovalPages(fetchPage: ReadApprovalPage): Promise<number> {
  let count = 0;
  for await (const _ of approvalRecords(fetchPage)) count++;
  return count;
}

export async function approvalPageAfterLimit(fetchPage: ReadApprovalPage, page: number) {
  const offset = (page - 1) * 20;
  let index = 0;
  const entries: Pending[] = [];
  for await (const entry of approvalRecords(fetchPage)) {
    if (index++ < offset) continue;
    if (entries.length === 20) return { entries, hasMore: true };
    entries.push(entry);
  }
  return { entries, hasMore: false };
}

const instanceIdPattern = /^[A-Za-z0-9_-]{1,160}$/;

export function approvalIdFromLink(raw: string): string {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new Error('请粘贴钉钉审批原单链接。'); }
  if (url.origin !== 'https://aflow.dingtalk.com' || url.username || url.password
    || url.pathname !== '/dingtalk/mobile/homepage.htm') throw new Error('请粘贴钉钉审批原单链接。');
  const ids = url.searchParams.getAll('procInstId');
  if (ids.length !== 1 || !instanceIdPattern.test(ids[0]!)) throw new Error('钉钉链接缺少有效的审批实例。');
  return ids[0]!;
}

function parseArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const value: unknown = JSON.parse(raw);
      if (Array.isArray(value)) return value;
    } catch { /* ordinary label or value */ }
  }
  return [];
}

const leaveUnits: Record<string, string> = { day: '天', halfDay: '天', hour: '小时', halfHour: '小时', limitHour: '小时' };

function leaveFields(row: Record<string, unknown>): Field[] {
  const [start, end, duration, unit, type] = parseArray(row.value);
  const [startLabel, endLabel] = parseArray(row.name ?? row.label);
  const fields: Field[] = [];
  if (typeof start === 'string' && start) fields.push({ label: typeof startLabel === 'string' ? startLabel : '开始时间', value: start });
  if (typeof end === 'string' && end) fields.push({ label: typeof endLabel === 'string' ? endLabel : '结束时间', value: end });
  if (typeof type === 'string' && type) fields.push({ label: '请假类型', value: type });
  if ((typeof duration === 'number' || typeof duration === 'string') && String(duration).trim()) {
    fields.push({ label: '请假时长', value: String(duration) + (typeof unit === 'string' ? ' ' + (leaveUnits[unit] ?? unit) : '') });
  }
  return fields;
}

export function approvalDetail(payload: unknown, pending: Pending): Detail {
  const root = object(object(payload)?.result) ?? object(payload);
  const list = root?.processInstanceId ? [root] : records(payload);
  const own = list.find((row) => Array.isArray(row.formValueVOS) || Array.isArray(row.formComponentValues) || Array.isArray(row.formValues))
    ?? list.find((row) => valueAt(row, instanceKeys) === pending.id && valueAt(row, ['title', 'status']));
  if (!own) throw new Error('暂不识别钉钉返回的审批详情格式。');
  const returnedId = valueAt(own, instanceKeys);
  if (returnedId && returnedId !== pending.id) throw new Error('钉钉返回的详情与所选单据不一致。');

  const fields: Field[] = [];
  const components = own.formValueVOS ?? own.formComponentValues ?? own.formValues;
  if (Array.isArray(components)) {
    for (const component of components) {
      const row = object(component);
      if (!row) continue;
      const type = row.componentType ?? row.componentName;
      if (type === 'TextNote') continue;
      if (type === 'DDHolidayField' && !masked(row)) {
        const leave = leaveFields(row);
        if (leave.length) { fields.push(...leave); continue; }
      }
      const field = displayField(row);
      if (field) fields.push(field);
    }
  }
  const attachments = new Map<string, FileRecord>();
  for (const row of visibleFiles(own)) {
    const id = valueAt(row, ['fileId', 'file_id', 'fileIdStr']);
    const name = valueAt(row, ['fileName', 'file_name', 'name']);
    if (!id || !name || attachments.has(id)) continue;
    const size = Number(valueAt(row, ['fileSize', 'size']));
    attachments.set(id, { id, name, ...(Number.isFinite(size) && size >= 0 ? { size } : {}) });
  }
  const detailTitle = valueAt(own, ['title', 'processInstanceTitle']);
  return {
    title: detailTitle && detailTitle !== pending.id ? detailTitle : pending.title,
    status: valueAt(own, ['status', 'processInstanceStatus']) ?? '待我审批',
    fields,
    attachments: [...attachments.values()],
  };
}

export function attachmentUrl(payload: unknown): string {
  for (const row of records(payload)) {
    const raw = valueAt(row, ['downloadUri', 'downloadUrl', 'downloadURL', 'download_url', 'url']);
    if (!raw) continue;
    try {
      const url = new URL(raw);
      const host = url.hostname;
      if (url.username || url.password || url.port) continue;
      const oss = /^[a-z0-9-]+\.oss-[a-z0-9-]+\.aliyuncs\.com$/.test(host);
      if (url.protocol === 'http:' && oss) url.protocol = 'https:';
      if (url.protocol === 'https:' && (oss || host === 'dingtalk.com' || host.endsWith('.dingtalk.com'))) return url.href;
    } catch { /* 继续查找受支持的附件地址 */ }
  }
  throw new Error('钉钉没有返回可读取的官方 HTTPS 附件地址。');
}
