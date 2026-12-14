import type { PluginScope } from '@work-studio/sdk';
import { reminderJournal, mayRequireEdit } from './approval-followup.js';
import { readWorkNotify } from './ledger/work-notify.js';
import { allowedOperations, operationChoices, operationContext, planOperation, runOperation, checkOperation, type OperationReceipt } from './review-operations.js';
import { operationLabels, type Operation, type OperationInput, type ReviewOptions } from './single-review-contract.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DingTalkReader, object } from './dws.js';
import { resolveOrganizationPerson } from './dingtalk-people.js';
import { pendingRows } from './live-data.js';
import { normalizeTemplate, type BatchTarget, type BatchTargetGroup } from './batch.js';
import { batchTaskReservation } from './batch-attempts.js';
import type { BatchItem } from './batch-contract.js';
import { singleReviewLabels, type SingleReviewAction, type SingleReviewPreview, type SingleReviewResult } from './single-review-contract.js';

const instancePrefix = 'dingtalk-oa://instances/';

class ApprovalClient extends DingTalkReader {
  account() { return this.json(['auth', 'status', '--readonly']); }
  forms(profile: string, cursor: string) {
    return this.json(['oa', '+list-forms', '--cursor', cursor, '--limit', '100', '--profile', profile]);
  }
  pending(profile: string, code: string, page: number) {
    return this.json(['oa', 'approval', 'list-pending', '--process-code', code, '--page', String(page), '--limit', '20', '--profile', profile]);
  }
  instance(profile: string, id: string) {
    return this.json(['oa', 'approval', 'detail', '--instance-id', id, '--profile', profile]);
  }
  tasks(profile: string, id: string) {
    return this.json(['oa', 'approval', 'tasks', '--instance-id', id, '--profile', profile]);
  }
  approve(profile: string, instance: string, task: string, remark = '') {
    return this.review(profile, instance, task, 'approve', remark);
  }
  review(profile: string, instance: string, task: string, action: SingleReviewAction, remark: string, recipient?: string) {
    const args = action === 'transfer'
      ? ['redirect-task', '--task-id', task, '--to-actioner-id', recipient!]
      : [action, '--instance-id', instance, '--task-id', task];
    return this.json(['oa', 'approval', ...args, '--profile', profile, '--yes', ...(remark ? ['--remark', remark] : [])], true);
  }
  taskInfo(profile: string, command: 'revert-activities' | 'ding-info', task: string) {
    return this.json(['oa', 'approval', command, '--task-id', task, '--profile', profile]);
  }
  executeOperation(profile: string, args: string[]) {
    return this.json([...args, '--profile', profile, '--yes'], true);
  }
  searchPerson(profile: string, name: string, dimension = 'name') {
    return this.json(['aisearch', 'person', '--query', name, '--dimension', dimension, '--profile', profile]);
  }
  person(profile: string, id: string) {
    return this.json(['contact', 'user', 'get', '--ids', id, '--profile', profile]);
  }
}

type LiveApprovalClient = Pick<ApprovalClient, 'account' | 'forms' | 'pending' | 'instance' | 'tasks' | 'approve'>;
type SingleClient = Pick<ApprovalClient, 'account' | 'instance' | 'tasks' | 'review' | 'searchPerson' | 'person' | 'taskInfo' | 'executeOperation' | 'detail' | 'list'>;
type Owner = { profile: string; userId: string; corpId: string; corpName: string };
const validId = /^[A-Za-z0-9_-]{1,160}$/;

function rows(value: unknown) {
  return Array.isArray(value) ? value.map(object).filter((item) => item !== undefined) : [];
}

function idOf(value: unknown): string {
  if (typeof value === 'string') return value;
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : '';
}

async function account(client: Pick<ApprovalClient, 'account'>): Promise<Owner> {
  const info = await client.account();
  if (info.authenticated !== true || typeof info.corp_id !== 'string' || typeof info.user_id !== 'string'
    || !validId.test(info.corp_id) || !validId.test(info.user_id)) {
    throw new Error('请先选择组织并完成钉钉授权。');
  }
  return { profile: info.corp_id + ':' + info.user_id, userId: info.user_id, corpId: info.corp_id, corpName: typeof info.corp_name === 'string' ? info.corp_name : '' };
}

async function verifyTask(client: Pick<ApprovalClient, 'instance' | 'tasks'>, owner: Owner, instance: string,
  code?: string, taskId?: string, known?: Record<string, unknown>) {
  const detail = known ?? object((await client.instance(owner.profile, instance)).result);
  if (!detail || (detail.corpId !== undefined && detail.corpId !== owner.corpId) || detail.processInstanceId !== instance || detail.status !== 'RUNNING'
    || (code !== undefined && detail.processCode !== code)) return;
  if (mayRequireEdit(detail, owner.userId)) return;
  const candidates = rows(detail.tasks).filter((task) => task.userId === owner.userId && task.taskStatus === 'RUNNING' && task.taskResult === 'NONE');
  const id = idOf(candidates[0]?.taskId);
  if (candidates.length !== 1 || !/^\d+$/.test(id) || (taskId !== undefined && id !== taskId)) return;
  const response = await client.tasks(owner.profile, instance);
  if (response.success === false || response.ok === false) return;
  const list = rows(object(response.result)?.taskIdList);
  if (!list.some((item) => idOf(item.taskId) === id)) return;
  const title = detail.processInstanceTitle ?? detail.title;
  return { taskId: id, title: typeof title === 'string' && title !== instance ? title : '钉钉审批单' };
}

export function makeLiveBatchBackend(client: LiveApprovalClient, reserve: ReturnType<typeof batchTaskReservation>) {
  async function processCodes(templates: string[], profile: string): Promise<string[]> {
    const matches = new Map(templates.map((template) => [normalizeTemplate(template), new Set<string>()]));
    const seen = new Set<string>();
    let cursor = '0';
    while (seen.size < 50 && !seen.has(cursor)) {
      seen.add(cursor);
      const response = await client.forms(profile, cursor);
      const data = object(response.data);
      if (!Array.isArray(data?.forms)) throw new Error('钉钉没有返回模板列表。');
      for (const row of rows(data.forms)) {
        if (typeof row.name === 'string' && typeof row.processCode === 'string' && /^PROC-[A-Za-z0-9_-]+$/.test(row.processCode)) {
          matches.get(normalizeTemplate(row.name))?.add(row.processCode);
        }
      }
      if (data.complete === true) {
        return templates.map((template) => {
          const codes = matches.get(normalizeTemplate(template))!;
          if (codes.size !== 1) {
            throw new Error(codes.size ? `「${template}」存在同名审批模板，请核对后再选择。` : `找不到同名审批模板「${template}」，请核对钉钉里的模板名称。`);
          }
          return [...codes][0]!;
        });
      }
      cursor = idOf(object(object(response.meta)?.pagination)?.next_token);
      if (!/^\d+$/.test(cursor)) break;
    }
    throw new Error('钉钉模板列表未读完，无法确认模板。');
  }

  async function collectTargets(owner: Owner, code: string): Promise<BatchTarget[]> {
    const drafts = new Map<string, BatchTarget>();
    for (let page = 1; page <= 100; page++) {
      const response = await client.pending(owner.profile, code, page);
      const result = object(response.result);
      if (!Array.isArray(result?.values)) throw new Error('待办分页格式无法核验。');
      // DingTalk omits hasMore for a successful empty page.
      if (result.hasMore === undefined && !result.values.length) return [...drafts.values()];
      if (typeof result.hasMore !== 'boolean') throw new Error('待办分页格式无法核验。');
      const entries = pendingRows(response);
      if (entries.length !== result.values.length) throw new Error('待办批次存在重复或缺少单号，请重新读取。');
      for (const entry of entries) {
        if (!validId.test(entry.id) || drafts.has(entry.id)) throw new Error('待办在分页中发生变化，请重新生成确认单。');
        const taskId = (await verifyTask(client, owner, entry.id, code))?.taskId;
        if (!taskId) throw new Error('有待办无法核验为当前账号、当前模板的唯一任务，请刷新后再确认。');
        drafts.set(entry.id, { ref: instancePrefix + entry.id, title: entry.title, identity: JSON.stringify([owner.profile, code, taskId]) });
      }
      if (result.hasMore === false) return [...drafts.values()];
      if (!entries.length) break;
    }
    throw new Error('匹配模板的待办未读完，请核对列表后重试。');
  }

  return {
    async collect(templates: string[]): Promise<BatchTargetGroup[]> {
      const owner = await account(client);
      const codes = await processCodes(templates, owner.profile);
      const groups: BatchTargetGroup[] = [];
      for (const [index, template] of templates.entries()) {
        try {
          groups.push({ template, targets: await collectTargets(owner, codes[index]!) });
        } catch (error) {
          throw new Error(`「${template}」待办读取失败。` + (error instanceof Error ? error.message : ''), { cause: error });
        }
      }
      return groups;
    },

    async approve(target: BatchTarget): Promise<Pick<BatchItem, 'status' | 'message'>> {
      const [profile, code, taskId] = JSON.parse(target.identity) as [string, string, string];
      const owner = await account(client).catch(() => undefined);
      const instance = target.ref.slice(instancePrefix.length);
      if (!owner || owner.profile !== profile || !await verifyTask(client, owner, instance, code, taskId).catch(() => undefined)) {
        return { status: 'skipped', message: '登录账号或待办任务已变化，或暂时无法核实。' };
      }
      if (!await reserve(profile, taskId)) return { status: 'skipped', message: '该任务已有批量写入尝试，请先查看钉钉原单。' };
      const answer = await client.approve(profile, instance, taskId);
      if ((answer.success !== true && answer.ok !== true) || answer.result === false || answer.data === false) {
        return { status: 'uncertain', message: '钉钉回执未确认，请检查原单。' };
      }
      const detail = object((await client.instance(profile, instance)).result);
      const confirmed = rows(detail?.tasks).some((task) => idOf(task.taskId) === taskId && task.userId === owner.userId
        && task.taskStatus === 'COMPLETED' && task.taskResult === 'AGREE');
      return confirmed ? { status: 'approved' } : { status: 'uncertain', message: '钉钉已返回回执，任务状态尚未核实为通过。' };
    },
  };
}

export function activateLiveBatch(dataDir: string) {
  return makeLiveBatchBackend(new ApprovalClient(join(dataDir, 'dws')), batchTaskReservation(dataDir));
}

export function makeSingleReview(client: SingleClient, reserve: ReturnType<typeof batchTaskReservation>, changed: () => void,
  robot: (profile: string) => Promise<string | undefined> = async () => undefined,
  journal?: ReturnType<typeof reminderJournal>) {
  type Extra = { action: Operation; input: OperationInput; plan: Awaited<ReturnType<typeof planOperation>> };
  const receipts = new Map<string, { profile: string; id: string; expires: number; action: Operation; proof: OperationReceipt }>();
  const pending = new Map<string, { owner: Owner; expires: number; id: string; taskId: string; recipientId?: string; extra?: Extra; view: SingleReviewPreview }>();

  function instance(ref: string) {
    const id = ref.startsWith(instancePrefix) ? ref.slice(instancePrefix.length) : '';
    if (!validId.test(id)) throw new Error('请选择一张钉钉审批单。');
    return id;
  }

  function sweep() {
    for (const [secret, receipt] of receipts) if (receipt.expires <= Date.now()) receipts.delete(secret);
    for (const [secret, intent] of pending) {
      if (intent.expires <= Date.now()) pending.delete(secret);
    }
  }

  async function verifyRecipient(owner: Owner, name: string) {
    if (!name || name.length > 80) throw new Error('请填写转交对象在钉钉通讯录中的姓名。');
    const id = await resolveOrganizationPerson(client, owner, name);
    if (id === owner.userId) throw new Error('请选择另一位处理人。');
    return id;
  }

  function context(owner: Owner, id: string, action: Operation) {
    return operationContext(client, owner, id, action, detail => verifyTask(client, owner, id, undefined, undefined, detail));
  }

  async function prepareExtra(owner: Owner, id: string, action: Operation, input: OperationInput, note: string) {
    const current = await context(owner, id, action);
    const plan = await planOperation(client, owner, id, action, note, input, current, () => robot(owner.profile));
    if ((await account(client)).profile !== owner.profile) throw new Error('账号已切换，请重新打开。');
    return plan;
  }

  return {
    clear() { pending.clear(); receipts.clear(); },
    async recheck(ref: string, secret: string): Promise<SingleReviewResult> {
      sweep();
      const receipt = receipts.get(secret);
      if (!receipt || receipt.id !== instance(ref)) throw new Error('核验已过期，请在原单中查看流转记录。');
      const result = await checkOperation(client, receipt.profile, receipt.id, receipt.action, receipt.proof);
      if (result.confirmed) receipts.delete(secret);
      return result;
    },
    async options(ref: string): Promise<ReviewOptions> {
      if (!ref.startsWith(instancePrefix)) return { available: false };
      const owner = await account(client);
      const id = instance(ref);
      const response = await client.instance(owner.profile, id);
      const detail = object(response.result);
      if (!detail || response.success === false || response.ok === false || detail.processInstanceId !== id) return { available: false };
      const task = await verifyTask(client, owner, id, undefined, undefined, detail);
      const operations = allowedOperations(detail, owner, task?.taskId);
      if ((await account(client)).profile !== owner.profile) throw new Error('账号已切换，请重新打开。');
      return { available: Boolean(task), ...(operations.length ? { operations } : {}) };
    },
    async choices(ref: string, action: string, query: string) {
      if (action !== 'revert' && action !== 'append' && action !== 'cc') throw new Error('审批动作无效。');
      const owner = await account(client);
      const current = await context(owner, instance(ref), action);
      const list = await operationChoices(client, owner, action, current.task, query.trim());
      if ((await account(client)).profile !== owner.profile) throw new Error('账号已切换，请重新打开。');
      return list;
    },
    async prepare(ref: string, action: string, remark: string, recipient: string, input: OperationInput = {}): Promise<SingleReviewPreview> {
      sweep();
      if (Object.hasOwn(operationLabels, action)) {
        const operation = action as Operation;
        const note = remark.trim();
        if (note.length > 500 || note.includes('\0') || (note && ['append','cc'].includes(action))) throw new Error('请核对操作内容，文字最多 500 字。');
        const id = instance(ref);
        const owner = await account(client);
        const plan = await prepareExtra(owner, id, operation, input, note);
        const confirmationSecret = randomUUID();
        const view = { confirmationSecret, title: plan.context.title, action: operation, remark: note, details: plan.details };
        pending.set(confirmationSecret, { owner, id, taskId: plan.context.task ?? '', view, expires: Date.now() + 180000,
          extra: { action: operation, input: structuredClone(input), plan } });
        return view;
      }
      if (action !== 'approve' && action !== 'reject' && action !== 'transfer') throw new Error('审批动作无效。');
      const note = remark.trim();
      if (note.length > 500 || (action === 'reject' && !note)) throw new Error('拒绝需要填写理由，意见最多 500 字。');
      const id = instance(ref);
      const owner = await account(client);
      const task = await verifyTask(client, owner, id);
      if (!task) throw new Error('这张单当前没有分配给你的有效待办。');
      const name = action === 'transfer' ? recipient.trim() : '';
      const recipientId = name || action === 'transfer' ? await verifyRecipient(owner, name) : undefined;
      const confirmationSecret = randomUUID();
      const view: SingleReviewPreview = { confirmationSecret, title: task.title, action, remark: note, ...(name ? { recipient: name } : {}) };
      pending.set(confirmationSecret, { owner, id, taskId: task.taskId, recipientId, view, expires: Date.now() + 3 * 60_000 });
      return view;
    },
    async cancel(ref: string, secret: string) {
      const intent = pending.get(secret);
      if (intent?.id === instance(ref) && intent.owner.profile === (await account(client)).profile) pending.delete(secret);
      return { cancelled: true };
    },
    async confirm(ref: string, secret: string): Promise<SingleReviewResult> {
      sweep();
      const intent = pending.get(secret);
      if (!intent || intent.id !== instance(ref)) throw new Error('确认页已失效，请重新核对。');
      const owner = await account(client);
      if (intent.extra) {
        if (owner.profile !== intent.owner.profile) throw new Error('账号或组织已变化，请重新核对。');
        if (pending.get(secret) !== intent) throw new Error('确认页已失效，请重新核对。');
        const { action, input, plan } = intent.extra;
        pending.delete(secret);
        const fresh = await prepareExtra(owner, intent.id, action, input, intent.view.remark);
        if (intent.expires <= Date.now() || JSON.stringify(plan) !== JSON.stringify(fresh)) {
          throw new Error('审批、对象或配置已变化，请重新核对。');
        }
        if (!await reserve(owner.profile, plan.lock)) throw new Error(action === 'remind'
          ? '此节点今天已有催办尝试，请先核对钉钉消息。' : '该操作已有提交尝试，请先核对原单。');
        if ((await account(client)).profile !== owner.profile) throw new Error('账号已切换，请核对原单。');
        try {
          const proof = { plan: fresh, sentAt: Date.now() };
          let accepted: (() => Promise<void>) | undefined;
          if (action === 'remind' && journal) {
            try { accepted = await journal.begin(owner.profile, intent.id, proof.sentAt, fresh.identities.length); }
            catch { throw new Error('无法保存催办记录，本次未发送。请检查本地存储。'); }
          }
          const result: SingleReviewResult = await runOperation(client, owner.profile, intent.id, action, proof);
          if (result.confirmed && accepted) {
            try { await accepted(); }
            catch { result.message += '本地记录未能更新，请以钉钉为准。'; }
          }
          if (result.recheck) receipts.set(secret, { profile: owner.profile, id: intent.id, action, proof, expires: Date.now() + 180000 });
          return result;
        } finally { changed(); }
      }
      if (owner.profile !== intent.owner.profile || !await verifyTask(client, owner, intent.id, undefined, intent.taskId)) {
        throw new Error('当前账号或待办状态已变化，请重新打开原单。');
      }
      if (pending.get(secret) !== intent) throw new Error('确认页已失效，请重新核对。');
      pending.delete(secret);
      const action = intent.view.action as SingleReviewAction;
      if (intent.view.recipient && await verifyRecipient(owner, intent.view.recipient) !== intent.recipientId) {
        throw new Error('转交对象已变化，请重新核对。');
      }
      if (!await reserve(owner.profile, intent.taskId)) {
        throw new Error('这条任务已有提交尝试，请先核对钉钉原单。');
      }
      try {
        const result = await client.review(owner.profile, intent.id, intent.taskId, action, intent.view.remark, intent.recipientId);
        if ((result.success !== true && result.ok !== true) || result.result === false || result.data === false) {
          return { confirmed: false, message: '钉钉回执未确认，请先核对原单。' };
        }
        const detail = object((await client.instance(owner.profile, intent.id)).result);
        const tasks = rows(detail?.tasks);
        const original = tasks.find((task) => idOf(task.taskId) === intent.taskId && task.userId === owner.userId);
        const confirmed = detail?.processInstanceId === intent.id && (action === 'transfer'
          ? original?.taskStatus !== 'RUNNING' && tasks.some((task) => task.userId === intent.recipientId && task.taskStatus === 'RUNNING')
          : original?.taskStatus === 'COMPLETED' && (action === 'approve' ? original.taskResult === 'AGREE'
            : ['REFUSE', 'REJECT', 'REFUSED', 'REJECTED'].includes(String(original.taskResult))));
        return { confirmed, message: confirmed ? '钉钉已确认' + singleReviewLabels[action] + '。'
          : '钉钉已返回回执，原单状态还需核对。' };
      } finally {
        changed();
      }
    },
  };
}

export function activateSingleReview(scope: PluginScope, changed: () => void) {
  return makeSingleReview(new ApprovalClient(join(scope.dataDir, 'dws')), batchTaskReservation(scope.dataDir), changed,
    async profile => (await readWorkNotify(scope, profile))?.dingRobotCode, reminderJournal(scope.dataDir));
}
