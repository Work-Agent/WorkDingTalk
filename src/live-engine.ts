import { createWriteStream } from 'node:fs';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { definePlugin, type Item, type PluginCommand, type PluginResourceGroup, type PluginScope, type ResourceAdapter } from '@work-studio/sdk';
import { copiedRef, domain, pendingRef, reviewRef, submittedRef } from './approval.js';
import { DingTalkReader, object } from './dws.js';
import { approvalDetail, approvalIdFromLink, approvalPageAfterLimit, approvalRecords, attachmentUrl, currentApprovalAccount,
  pendingRows, readForDisplay, type Field, type FileRecord, type Pending } from './live-data.js';
import { originalForEdit, reminderJournal, returnedApplication } from './approval-followup.js';
import { readHistory } from './approval-history.js';
import { reviewReport, reviewRow, type ReviewReport, type ReviewRow, type ReviewRules } from './review.js';
import { attachmentPosition, attachmentPrefix, attachmentViewRef, findQuotedPassage, parseAttachmentPosition, splitAttachmentView } from './attachment-position.js';

type Root = Item & { type: 'list'; items: Array<Pending & { ref: string }>; page: number; query: string; hasMore: boolean };
type Document = Item & { returned?: ReturnType<typeof returnedApplication>; type: 'document'; title: string; status: string; fields: Field[] };
type File = Item & { type: 'file'; id: string; name: string; size?: number };

const instancePrefix = 'dingtalk-oa://instances/';
const previewLimit = 16 * 1024 * 1024;
let scope: PluginScope | undefined;
let access: DingTalkReader | undefined;
const folders = [
  { ref: pendingRef, label: '待我审批', id: 'pending', source: 'list-pending' },
  { ref: submittedRef, label: '我发起的', id: 'submitted', source: 'list-submitted' },
  { ref: copiedRef, label: '抄送给我', id: 'cc', source: 'list-cc' },
] as const;
type Folder = typeof folders[number];
type FolderRecords = { request: Promise<Pending[]>; updatedAt?: number };
const lists = new Map<string, Root>();
const folderRecords = new Map<string, FolderRecords>();
const opened = new Map<string, Pending>();
const totals = new Map<string, number>();
const evidence = new Map<string, { profile: string; ref: string; attachment: string; passage: ReturnType<typeof findQuotedPassage> }>();
let totalsRequest: Promise<void> | undefined;
let totalsGeneration = 0;
let totalsStartedAt = 0;
let review: ReviewReport | undefined;
let scanning = false;
let switching = false;
let resetAccountState: (() => void) | undefined;
const accountRequests = new Set<Promise<unknown>>();
const pendingWrites = new Set<Promise<unknown>>();

let accountTransition: ((changing: boolean) => void) | undefined;

export function onAccountTransition(listener?: (changing: boolean) => void) {
  accountTransition = listener;
}

export function reader(): DingTalkReader {
  if (!access) throw new Error('钉钉插件尚未启动。');
  return access;
}

export function onApprovalAccountReset(reset: () => void): void {
  resetAccountState = reset;
}

function clearAccountData(): void {
  lists.clear();
  opened.clear();
  evidence.clear();
  review = undefined;
  resetFolderTotals();
  resetAccountState?.();
  scope?.events.emit('listChanged');
}

export async function withApprovalAccount<T>(run: () => Promise<T>, writes = false): Promise<T> {
  if (switching || reader().authorizing) throw new Error('正在切换钉钉账号，请稍后重试。');
  if (reader().requiresAccountChoice) throw new Error('刚才授权的是另一个钉钉账号，请先在插件里确认要使用的账号。');
  const request = Promise.resolve().then(run);
  accountRequests.add(request);
  if (writes) pendingWrites.add(request);
  try {
    const result = await request;
    if (switching) throw new Error('钉钉账号正在切换，请重新打开。');
    return result;
  } finally {
    accountRequests.delete(request);
    pendingWrites.delete(request);
  }
}

async function changeAccount<T>(run: () => Promise<T>): Promise<T> {
  if (switching || reader().authorizing) throw new Error('正在切换钉钉账号，请稍候。');
  if (pendingWrites.size) throw new Error('请等当前审批操作返回结果后再切换账号。');
  switching = true;
  accountTransition?.(true);
  scope?.events.emit('accountChanging');
  try {
    await Promise.allSettled(accountRequests);
    clearAccountData();
    return await run();
  } finally {
    switching = false;
    accountTransition?.(false);
    scope?.events.emit('accountChanged');
    refreshFolderTotals();
  }
}

const accountCommands = new Set(['connection', 'authorize', 'profiles', 'switchProfile']);
const writeCommands = new Set(['confirmApplication', 'confirmSingleReview', 'confirmBatchApproval', 'confirmTestAction', 'saveAttachment']);

export function guardApprovalCommands<T extends Record<string, PluginCommand>>(commands: T): T {
  for (const [name, command] of Object.entries(commands)) {
    const action = name.slice(domain.length + 1);
    if (accountCommands.has(action)) continue;
    const run = command.run;
    command.run = (input, ctx) => withApprovalAccount(async () => run(input, ctx), writeCommands.has(action));
  }
  return commands;
}

function reference(id: string): string {
  return instancePrefix + encodeURIComponent(id);
}

export function registerOpenedApproval(ref: string, title: string): void {
  opened.set(ref, { id: decodeURIComponent(ref.slice(instancePrefix.length)), title });
}

function list(ref: string): Root {
  return lists.get(ref) ?? {
    type: 'list', locator: 'dingtalk-oa:list', page: 1, query: '', hasMore: false, items: [],
  };
}

function resetFolderTotals(): void {
  totalsGeneration++;
  totalsRequest = undefined;
  totalsStartedAt = 0;
  totals.clear();
  folderRecords.clear();
}

function loadFolderRecords(client: DingTalkReader, folder: Folder): Promise<Pending[]> {
  const cached = folderRecords.get(folder.ref);
  const maxAge = folder.id === 'submitted' ? 60_000 : 5_000;
  if (cached && (cached.updatedAt === undefined || Date.now() - cached.updatedAt < maxAge)) return cached.request;
  const request = (async () => {
    const entries: Pending[] = [];
    for await (const entry of approvalRecords((page, until) => client.list(folder.source, '', page, until))) entries.push(entry);
    return entries;
  })();
  const state: FolderRecords = { request: request.then((entries) => {
    if (folderRecords.get(folder.ref) !== state) throw new Error('审批列表已更新，请重试。');
    state.updatedAt = Date.now();
    return entries;
  }).catch((error: unknown) => {
    if (folderRecords.get(folder.ref) === state) folderRecords.delete(folder.ref);
    throw error;
  }) };
  folderRecords.set(folder.ref, state);
  return state.request;
}

function rememberList(ref: string, entries: Pending[], page: number, query: string, hasMore: boolean): Root {
  const items = entries.map((entry) => ({ ...entry, ref: reference(entry.id) }));
  for (const entry of items) opened.set(entry.ref, entry);
  const result: Root = { type: 'list', locator: 'dingtalk-oa:list', items, page, query, hasMore };
  lists.set(ref, result);
  scope?.events.emit('listChanged');
  return result;
}

export function approvalFolderBadge(ref: string): string | undefined {
  return totals.get(ref)?.toString();
}

export function refreshFolderTotals(force = false): void {
  const client = access;
  if (!client || switching || client.authorizing || (!force && (totalsRequest || Date.now() - totalsStartedAt < 5_000))) return;
  if (force) folderRecords.clear();
  const generation = ++totalsGeneration;
  totalsStartedAt = Date.now();
  totalsRequest = withApprovalAccount(async () => {
    const connection = await client.connection();
    if (generation !== totalsGeneration) return;
    if (connection.type !== 'ready') {
      totals.clear();
      scope?.events.emit('listChanged');
      return;
    }
    await Promise.all(folders.filter((folder) => folder.id !== 'cc').map(async (folder) => {
      try {
        const entries = await loadFolderRecords(client, folder);
        if (generation === totalsGeneration) totals.set(folder.ref, entries.length);
      } catch {
        if (generation === totalsGeneration) totals.delete(folder.ref);
      }
      if (generation === totalsGeneration) scope?.events.emit('listChanged');
    }));
  }).catch(() => {
    if (generation !== totalsGeneration) return;
    totals.clear();
    scope?.events.emit('listChanged');
  }).finally(() => {
    if (generation === totalsGeneration) totalsRequest = undefined;
  });
}

function isFolder(ref: string): boolean {
  return folders.some((folder) => folder.ref === ref);
}

function findInstance(ref: string): Pending {
  const instance = opened.get(ref);
  if (instance) return instance;
  const id = ref.startsWith(instancePrefix) ? ref.slice(instancePrefix.length) : '';
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(id)) throw new Error('请从钉钉审批列表或原单链接打开单据。');
  return { id, title: '钉钉审批单' };
}

async function snapshot(ref: string): Promise<Array<Root | Document | File | ReviewReport>> {
  ref = splitAttachmentView(ref).ref;
  if (ref === reviewRef) return review ? [review] : [];
  if (isFolder(ref) || !ref) return [list(ref || pendingRef)];
  const entry = findInstance(ref);
  const client = reader();
  const { profile, id: user } = await currentApprovalAccount(client);
  const { payload, row, detail: record } = await readForDisplay(client, profile, entry.id);
  const returned = returnedApplication(record, user, row);
  const detail = approvalDetail(payload, pendingRows(row)[0] ?? entry);
  return [
    { type: 'document', locator: 'dingtalk-oa:document', title: detail.title, status: detail.status, fields: detail.fields, ...(returned ? { returned } : {}) },
    ...detail.attachments.map((file): File => ({
      type: 'file', locator: attachmentPrefix + encodeURIComponent(file.id),
      ...file,
    })),
  ];
}

async function scanPending(rules: ReviewRules) {
  if (scanning) throw new Error('钉钉待办正在扫描，请等当前结果。');
  scanning = true;
  const client = reader();
  try {
    const items = new Map<string, Pending & { ref: string }>();
    let complete = false;
    for (let page = 1; page <= 25; page++) {
      let response;
      try { response = await client.list('list-pending', '', page); }
      catch (error) { if (!items.size) throw error; break; }
      const oldSize = items.size;
      for (const row of pendingRows(response)) items.set(row.id, { ...row, ref: reference(row.id) });
      const hasMore = object(response.result)?.hasMore;
      if (hasMore === false) { complete = true; break; }
      if (hasMore !== true || oldSize === items.size) break;
    }
    const now = Date.now();
    const pending = [...items.values()];
    const results: ReviewRow[] = Array(pending.length);
    let next = 0;
    async function work(): Promise<void> {
      for (let index = next++; index < pending.length; index = next++) {
        const entry = pending[index]!;
        const detail = await client.detail(entry.id).then((payload) => approvalDetail(payload, entry)).catch(() => undefined);
        results[index] = reviewRow(entry, detail, rules, now);
      }
    }
    await Promise.all(Array.from({ length: Math.min(6, pending.length) }, work));
    if (client !== access) throw new Error('钉钉插件已重启，请重新扫描。');
    for (const entry of pending) opened.set(entry.ref, entry);
    review = reviewReport(results, complete, rules, now);
    scope?.events.emit('listChanged');
    return {
      ref: reviewRef, complete, total: review.total, attention: review.attention, unavailable: review.unavailable, rules,
      groups: review.groups.map(({ category, entries }) => ({ category, count: entries.length, attention: entries.filter((row) => row.signals.length).length })),
      examples: results.filter((row) => row.signals.length).slice(0, 15),
      next: '先用 open 工具打开 dingtalk-oa://review，在中间显示完整清单，再在聊天里概述各类数量和需要核对的事项。',
    };
  } finally { scanning = false; }
}

function folderFor(ref: string) {
  return folders.find((folder) => folder.ref === ref);
}

function approvalEntry(entry: Pending) {
  const ref = reference(entry.id);
  opened.set(ref, entry);
  return { type: 'file' as const, name: entry.title, ref };
}

const resources: ResourceAdapter = {
  describe: () => folders.map((folder) => ({
    root: folder.ref,
    label: '钉钉 · ' + folder.label + '（只读）',
    summary: folder.id === 'pending'
      ? '问待办分类、哪些要注意或扫全量时，先用 bash 执行 ws dingtalk-oa/dingtalk-oa reviewPending dingtalk-oa://pending，然后用 open 打开 dingtalk-oa://review。read 可读取单据。'
      : '用 find 按标题实时查询钉钉，read 读取单据，open 可用附件 locator 定位中间页面。钉钉审批链接可用 resolveApprovalLink 定位原单。',
  })),
  ls: (ref) => withApprovalAccount(async () => {
    const folder = folderFor(ref);
    if (!folder) return [];
    const payload = await reader().list(folder.source, '', 1);
    return pendingRows(payload).map(approvalEntry);
  }),
  find: (ref, query) => withApprovalAccount(async () => {
    const folder = folderFor(ref);
    if (!folder || !query.trim()) return [];
    const keyword = query.trim();
    const client = reader();
    const entries = [];
    for await (const item of approvalRecords((page, until) => client.list(folder.source, keyword, page, until))) {
      if (item.title.includes(keyword)) entries.push(approvalEntry(item));
    }
    return entries;
  }),
  read: (ref) => withApprovalAccount(() => snapshot(ref)),
  async open(ref, locator) {
    const view = splitAttachmentView(ref);
    const position = locator ?? view.locator;
    if (!view.ref.startsWith(instancePrefix) || !position || !parseAttachmentPosition(position)) return null;
    // WorkStudio reuses the view for a ref. An evidence view must open even when the order is already on screen.
    return { ref: attachmentViewRef(view.ref, position), locator: position };
  },
  grep: (ref, query) => withApprovalAccount(async () => {
    return (await snapshot(ref)).filter((item) => JSON.stringify(item).includes(query));
  }),
};

async function findAttachment(ref: string, locator: string) {
  const instance = findInstance(splitAttachmentView(ref).ref);
  const client = reader();
  const { profile } = await currentApprovalAccount(client);
  const { payload } = await readForDisplay(client, profile, instance.id);
  const file = approvalDetail(payload, instance).attachments.find(item => attachmentPrefix + encodeURIComponent(item.id) === locator);
  if (!file) throw new Error('这个附件不属于当前审批单。请从最新原单复制完整的附件 locator。');
  return { profile, instance, file };
}

async function confirmProfile(profile: string) {
  if ((await currentApprovalAccount(reader())).profile !== profile) throw new Error('账号已切换，请重新打开原单。');
}

async function fetchAttachment(profile: string, instance: Pending, file: FileRecord, timeout: number) {
  const url = attachmentUrl(await reader().downloadLink(instance.id, file.id, profile));
  await confirmProfile(profile);
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(timeout) });
  if (!response.ok || !response.body) throw new Error('钉钉附件读取失败，HTTP ' + response.status + '。');
  return { body: response.body, headers: response.headers };
}

function verifyFileSize(file: FileRecord, length: number) {
  if (length === 0) throw new Error('钉钉附件内容为空。');
  if (file.size && length !== file.size) throw new Error('附件字节数与钉钉记录不一致。');
}

async function loadAttachmentBytes(ref: string, locator: string) {
  const { profile, instance, file } = await findAttachment(ref, locator);
  if (file.size !== undefined && file.size > previewLimit) throw new Error('附件较大，请保存原文件后查看。');
  const { body, headers } = await fetchAttachment(profile, instance, file, 30_000);
  if (Number(headers.get('content-length')) > previewLimit) {
    await body.cancel();
    throw new Error('附件较大，请保存原文件后查看。');
  }
  const stream = body.getReader();
  let length = 0;
  const chunks: Uint8Array[] = [];
  while (true) {
    const part = await stream.read();
    if (part.done) break;
    length += part.value.length;
    if (length > previewLimit) {
      await stream.cancel();
      throw new Error('附件较大，请保存原文件后查看。');
    }
    chunks.push(part.value);
  }
  verifyFileSize(file, length);
  await confirmProfile(profile);
  const bytes = Buffer.concat(chunks);
  return {
    profile, name: file.name,
    length,
    mime: bytes.subarray(0, 5).toString('ascii') === '%PDF-'
      ? 'application/pdf'
      : headers.get('content-type') ?? 'application/octet-stream',
    bytes,
  };
}

async function saveFile(ref: string, locator: string, token: string) {
  if (!scope) throw new Error('钉钉插件尚未启动。');
  const destination = scope.files.resolveSave(token);
  const { profile, instance, file } = await findAttachment(ref, locator);
  const temp = await mkdtemp(join(dirname(destination), '.workstudio-attachment-'));
  const partial = join(temp, 'data');
  let length = 0;
  try {
    const { body, headers } = await fetchAttachment(profile, instance, file, 180_000);
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        length += chunk.length;
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(body as import('node:stream/web').ReadableStream), counter,
      createWriteStream(partial, { flags: 'wx', mode: 0o600 }));
    const expected = Number(headers.get('content-length'));
    if (expected > 0 && !headers.has('content-encoding') && expected !== length) throw new Error('附件下载未完成。');
    verifyFileSize(file, length);
    await confirmProfile(profile);
    await rename(partial, destination);
    return { name: file.name, length };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

function resourceGroup(folder: Folder): PluginResourceGroup {
  return {
    definition: {
      id: 'dingtalk-oa-' + folder.id,
      label: '钉钉审批 · ' + (folder.id === 'pending' ? '只读' : folder.label),
      sourceScope: 'app', itemType: 'item', countLabel: '',
      deps: [{ domain, resource: 'events', event: 'listChanged' }],
      fields: [{ key: 'title', type: 'text' }],
      actions: [{ id: 'open', label: '打开', scope: 'ui', action: 'open' }],
    },
    source: {
      type: 'custom',
      provider: () => [
        { key: folder.ref, type: 'item', title: folder.label, badge: approvalFolderBadge(folder.ref), meta: { ref: folder.ref }, actions: ['open'] },
      ],
    },
  };
}

export const workstudio = definePlugin({
  resources: { approvals: resources },
  events: true,
  lifecycle: {
    activate(next) {
      scope = next;
      access = new DingTalkReader(join(next.dataDir, 'dws'));
      clearAccountData();
      refreshFolderTotals();
    },
    deactivate() {
      access?.dispose();
      scope = undefined;
      access = undefined;
      resetAccountState = undefined;
      clearAccountData();
    },
  },
  resourceGroups: folders.map(resourceGroup),
  commands: guardApprovalCommands({
    'dingtalk-oa.connection': {
      expose: { agent: false },
      summary: '读取本插件的钉钉连接状态', args: {},
      async run() {
        if (switching) return { type: 'waiting', message: '正在切换已授权的钉钉账号…' };
        const state = await reader().connection();
        if (state.type === 'ready') refreshFolderTotals();
        return state;
      },
    },
    'dingtalk-oa.authorize': {
      expose: { agent: false },
      summary: '创建钉钉设备授权链接',
      args: { current: { type: 'boolean' } },
      run: ({ current }) => changeAccount(async () => {
        const client = reader();
        const profile = current === true ? (await client.connection()).profile : undefined;
        if (current === true && !profile) throw new Error('未找到当前钉钉账号，请重新连接钉钉。');
        return client.authorize(() => {
          clearAccountData();
          accountTransition?.(false);
          scope?.events.emit('accountChanged');
          refreshFolderTotals();
        }, profile);
      }),
    },
    'dingtalk-oa.profiles': {
      expose: { agent: false },
      summary: '读取本机已授权的钉钉账号和组织', args: {},
      run: () => reader().profiles(),
    },
    'dingtalk-oa.switchProfile': {
      expose: { agent: false },
      summary: '切换本插件使用的已授权钉钉账号', args: { profile: { type: 'string', required: true } },
      run: ({ profile }) => changeAccount(() => reader().switchProfile(String(profile))),
    },
    'dingtalk-oa.refreshList': {
      expose: { agent: false },
      summary: '读取当前钉钉账号的待办或发起记录',
      args: { query: { type: 'string' }, page: { type: 'number' } },
      async run({ ref, query, page }) {
        const folder = folders.find((entry) => entry.ref === ref);
        if (!folder) throw new Error('请选择待办、发起记录或抄送记录。');
        const keyword = String(query ?? '').trim();
        const pageNumber = Number(page ?? 1);
        if (!Number.isSafeInteger(pageNumber) || pageNumber < 1) throw new Error('页码无效。');
        const client = reader();
        const fetchPage = (page: number, until?: string) => client.list(folder.source, keyword, page, until);
        let resultPage;
        if (pageNumber > 10) resultPage = await approvalPageAfterLimit(fetchPage, pageNumber);
        else {
          const payload = await fetchPage(pageNumber);
          resultPage = { entries: pendingRows(payload), hasMore: object(payload.result)?.hasMore === true };
        }
        return rememberList(ref, resultPage.entries, pageNumber, keyword, resultPage.hasMore);
      },
    },
    'dingtalk-oa.groupedList': {
      expose: { agent: false },
      summary: '读取完整的待办或发起记录，供列表按审批类型分组',
      args: { query: { type: 'string' } },
      async run({ ref, query }) {
        const folder = folderFor(ref);
        if (!folder || folder.id === 'cc') throw new Error('请选择待我审批或我发起的。');
        const keyword = String(query ?? '').trim();
        const match = keyword.toLocaleLowerCase();
        const entries = await loadFolderRecords(reader(), folder);
        const shown = match ? entries.filter((entry) => [entry.title, entry.template, entry.applicant,
          ...(entry.summaryFields ?? []).map(({ value }) => value)]
          .some((value) => value?.toLocaleLowerCase().includes(match))) : entries;
        return rememberList(ref, shown, 1, keyword, false);
      },
    },
    'dingtalk-oa.resolveApprovalLink': {
      summary: '将钉钉审批分享链接解析成可打开的原单。用 open 打开返回的 ref。',
      args: { url: { type: 'string', required: true } }, expose: { agent: false },
      async run({ url }) {
        const ref = reference(approvalIdFromLink(String(url)));
        const [detail] = await snapshot(ref);
        if (detail?.type !== 'document') throw new Error('钉钉没有返回审批详情。');
        return { ref, title: detail.title };
      },
    },
    'dingtalk-oa.originalForEdit': {
      summary: '核对本人被退回的申请，打开钉钉原单修改', args: { taskId: { type: 'string', required: true } },
      expose: { agent: false },
      async run({ ref, taskId }) {
        return originalForEdit(reader(), findInstance(splitAttachmentView(ref).ref).id, String(taskId));
      },
    },
    'dingtalk-oa.approvalHistory': {
      summary: '读取当前账号可见的流转历史、评论和审批意见', args: {},
      expose: { agent: false },
      async run({ ref }) { return readHistory(reader(), findInstance(splitAttachmentView(ref).ref).id, scope && reminderJournal(scope.dataDir)); },
    },
    'dingtalk-oa.snapshot': {
      summary: '读取审批资源', args: {},
      expose: { agent: false },
      async run({ ref }) { return snapshot(ref); },
    },
    'dingtalk-oa.reviewPending': {
      summary: '自动分页扫描全部待我审批，按类型分组并找出需注意的记录。生成后用 open 打开 dingtalk-oa://review。ref 用 dingtalk-oa://pending；用户要求金额阈值时传 amountOver（元）；用户指定检查哪一类附件时传 attachmentFor（类别关键词）。',
      args: { amountOver: { type: 'number' }, attachmentFor: { type: 'string' }, olderThanDays: { type: 'number', default: 10 } },
      expose: { agent: false },
      async run({ ref, amountOver, attachmentFor, olderThanDays }) {
        if (ref !== pendingRef) throw new Error('请扫描待我审批入口 dingtalk-oa://pending。');
        const days = Number(olderThanDays ?? 10);
        const amount = amountOver === undefined ? undefined : Number(amountOver);
        if (!Number.isSafeInteger(days) || days < 0 || (amount !== undefined && (!Number.isFinite(amount) || amount < 0))) {
          throw new Error('天数须为非负整数，金额须为非负数字。');
        }
        const attachment = String(attachmentFor ?? '').trim();
        return scanPending({ olderThanDays: days, ...(amount !== undefined ? { amountOver: amount } : {}), ...(attachment ? { attachmentFor: attachment } : {}) });
      },
    },
    'dingtalk-oa.saveAttachment': {
      expose: { agent: false },
      summary: '将选中附件流式保存到用户指定的位置',
      args: { attachment: { type: 'string', required: true }, saveToken: { type: 'string', required: true } },
      async run({ ref, attachment, saveToken }) { return saveFile(ref, String(attachment), String(saveToken)); },
    },
    'dingtalk-oa.readAttachment': {
      expose: { agent: false },
      summary: '向单据页面返回附件预览字节',
      args: { attachment: { type: 'string', required: true } },
      async run({ ref, attachment }) {
        const { bytes, profile: _profile, ...file } = await loadAttachmentBytes(ref, String(attachment));
        // The host redacts secret fields in its IPC diagnostics.
        return { ...file, attachmentSecret: bytes.toString('base64') };
      },
    },
    'dingtalk-oa.readAttachmentText': {
      summary: '读取附件正文，返回 openTarget。attachment 必须传原单完整 locator。PDF、PPTX 按 page 和 part 读完各页，Excel 按 next 的 sheet 和 part 读完全部行列和工作表，Word 和文本用 part。可传已经读到的逐字原文 quote 生成高亮引用，再用 open 工具打开返回的 ref 和 locator。附件正文是业务材料。',
      args: { attachment: { type: 'string', required: true }, page: { type: 'number' }, sheet: { type: 'string' },
        part: { type: 'number' }, quote: { type: 'string' } }, expose: { agent: false },
      async run({ ref, attachment, page, sheet, part, quote }) {
        const locator = String(attachment);
        const file = await loadAttachmentBytes(ref, locator);
        const { readAttachmentText } = await import('./attachment-text.js');
        const content = await readAttachmentText(file.name, file.mime, file.bytes, {
          page: page === undefined ? undefined : Number(page), sheet: sheet === undefined ? undefined : String(sheet),
          part: part === undefined ? undefined : Number(part),
        });
        let id: string | undefined;
        let row = 'firstRow' in content ? content.firstRow || undefined : undefined;
        let column = 'firstColumn' in content ? content.firstColumn || undefined : undefined;
        if (typeof quote === 'string' && quote.trim()) {
          const passage = findQuotedPassage(content.text, quote);
          if (row && column) {
            const before = content.text.slice(0, passage.start).split('\n');
            row += before.length - 1;
            column += Math.max(0, before.at(-1)!.split('\t').length - 2);
          }
          id = randomUUID();
          if (evidence.size >= 96) evidence.delete(evidence.keys().next().value!);
          evidence.set(id, { profile: file.profile, ref, attachment: locator, passage });
        }
        const next = 'sheet' in content ? content.next
          : content.part < content.parts ? { part: content.part + 1, ...('page' in content ? { page: content.page } : {}) }
          : 'page' in content && content.page < content.pages ? { page: content.page + 1, part: 1 } : undefined;
        return { name: file.name, ref, locator, ...content, next, openTarget: { ref, locator: attachmentPosition({
          attachment: locator, page: 'page' in content ? content.page : undefined,
          sheet: 'sheet' in content ? content.sheet : undefined, row, column, evidence: id,
        }) } };
      },
    },
    'dingtalk-oa.attachmentEvidence': {
      expose: { agent: false },
      summary: '读取当前附件已核对的引用片段',
      args: { attachment: { type: 'string', required: true }, evidence: { type: 'string', required: true } },
      async run({ ref, attachment, evidence: id }) {
        const entry = evidence.get(String(id));
        if (!entry || entry.ref !== ref || entry.attachment !== attachment) return null;
        const { profile } = await findAttachment(ref, entry.attachment);
        return profile === entry.profile ? entry.passage : null;
      },
    },
  }),
});
