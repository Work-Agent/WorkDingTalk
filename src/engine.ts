import {
  definePlugin,
  type Entry,
  type PluginCommandInput,
  type PluginResourceGroup,
  type PluginScope,
  type ResourceAdapter,
} from '@work-studio/sdk';
import {
  colleagues, departments, domain, pendingRef, quoteRef, submittedRef,
  type Approval, type ApprovalItem, type Attachment, type Draft, type Link,
} from './approval.js';
import { initialApprovals, makeApproval, quote, quoteAttachment } from './demo-data.js';
import { makeApprovalBatch, normalizeTemplate } from './batch.js';
import { batchPrefix, type BatchView } from './batch-contract.js';
import { batchCommands } from './batch-commands.js';

type StoredApproval = { approval: Approval; attachments: Attachment[] };

let scope: PluginScope | undefined;
const approvals = new Map<string, StoredApproval>();
const drafts = new Map<string, Draft>();
let nextDraft = 1;
let nextApproval = 1042;
let batch = createBatch();

function createBatch() {
  return makeApprovalBatch({
    async collect(templates) {
      const pending = [...approvals.values()].map((entry) => entry.approval).filter((row) => row.status === '待我审批');
      return templates.map((template) => ({
        template,
        targets: pending.filter((row) => normalizeTemplate(row.title) === normalizeTemplate(template))
          .map((row) => ({ ref: row.ref, identity: row.id, title: titleOf(row) + ' · ' + row.id })),
      }));
    },
    async approve(target) {
      const row = approvals.get(target.ref)?.approval;
      if (!row || row.status !== '待我审批' || row.id !== target.identity) return { status: 'skipped', message: '待办已变化。' };
      decide({ ref: target.ref }, 'approve');
      return { status: 'approved' };
    },
  }, '演示数据', (ref) => emitChange([ref]));
}

function titleOf(approval: Approval): string {
  return approval.applicant + ' · ' + approval.title;
}

function linksOf(folder: string): Link[] {
  if (folder === pendingRef) {
    return [...approvals.values()].filter(({ approval }) => approval.status === '待我审批').map(({ approval }) => ({
      ref: approval.ref, title: titleOf(approval), status: approval.status, amount: approval.amount,
    }));
  }

  return [
    ...[...drafts.values()].filter((draft) => !draft.submittedRef).map((draft) => ({
      ref: draft.ref, title: '采购申请草稿 · ' + draft.id, status: '草稿',
      ...(draft.amount === null ? {} : { amount: draft.amount }),
    })),
    ...[...approvals.values()].filter(({ approval }) => approval.applicant === '我')
      .map(({ approval }) => ({
        ref: approval.ref, title: approval.title + ' · ' + approval.id, status: approval.status, amount: approval.amount,
      })),
  ];
}

function snapshot(target: string): Array<ApprovalItem | BatchView> {
  if (target.startsWith(batchPrefix)) return [batch.view(target)];
  if (target === pendingRef || target === submittedRef) {
    const title = target === pendingRef ? '待我审批' : '我发起的';
    return [{ type: 'folder', locator: 'dingtalk-oa:folder', title, items: linksOf(target) }];
  }
  if (target === quoteRef) return [quote];
  const draft = drafts.get(target);
  if (draft) return [draft];
  const entry = approvals.get(target);
  return entry ? [entry.approval, ...entry.attachments] : [];
}

function entries(target: string): Entry[] {
  if (target !== pendingRef && target !== submittedRef) return [];
  return linksOf(target).map((item) => ({ type: 'file', ref: item.ref, name: item.title }));
}

const resources: ResourceAdapter = {
  describe: () => [
    {
      root: pendingRef,
      label: '钉钉审批 · 待我审批',
      summary: '演示待办。用户要求批量通过时，用 prepareBatchApproval 生成一张待确认清单。单类传 template，多类用 templates 一次传所有明确指定的模板名（JSON 字符串数组），再用 open 打开返回的 ref。用户确认后，用 batchApprovalStatus 查询逐条结果。',
      examples: ['ws dingtalk-oa/dingtalk-oa prepareBatchApproval dingtalk-oa://pending --template 请假',
        'ws dingtalk-oa/dingtalk-oa batchApprovalStatus <确认单ref>'],
    },
    {
      root: submittedRef,
      label: '钉钉审批 · 我发起的',
      summary: '演示申请和草稿。可用 Agent 命令 createDraft、updateDraft 准备草稿，用户在中间页面提交。',
      examples: [
        'ws dingtalk-oa/dingtalk-oa createDraft dingtalk-oa://submitted',
        'ws dingtalk-oa/dingtalk-oa updateDraft <草稿ref> --item <采购内容> --amount <金额> --department <成本中心> --quoteRef dingtalk-oa://fixtures/purchase-quote',
      ],
    },
    { root: quoteRef, label: '配件报价单（演示）', summary: '用 read 读取采购内容和报价金额。' },
  ],
  async ls(target, options) {
    const result = entries(target);
    return result.slice(0, options?.limit ?? result.length);
  },
  async find(target, query) {
    return entries(target).filter((entry) => entry.name.includes(query.trim()));
  },
  async read(target, options) {
    const result = snapshot(target);
    const start = Math.max(0, options?.offset ?? 0);
    return result.slice(start, start + Math.max(0, options?.limit ?? result.length));
  },
  async grep(target, query) {
    const refs = target === pendingRef || target === submittedRef
      ? linksOf(target).map((item) => item.ref)
      : [target];
    return refs.flatMap((ref) => snapshot(ref)
      .filter((item) => JSON.stringify(item).includes(query.trim()))
      .map((item) => ({ ...item, ref })));
  },
};

function emitChange(refs: string[]): void {
  scope?.events.emit('approvalChanged', { refs });
}

function activeDraft(ref: string): Draft {
  const draft = drafts.get(ref);
  if (!draft) throw new Error('找不到采购申请草稿。');
  if (draft.submittedRef) throw new Error('该草稿已提交。');
  return draft;
}

function checkRevision(draft: Draft, revision: unknown): void {
  if (revision !== undefined && revision !== draft.revision) {
    throw new Error('草稿已更新。请核对最新字段后再提交。');
  }
}

function draftWithUpdate(input: PluginCommandInput): Draft {
  const current = activeDraft(input.ref);
  checkRevision(current, input.revision);
  const next: Draft = { ...current, revision: current.revision + 1 };
  if (input.item !== undefined) {
    const item = String(input.item).trim();
    if (!item || item.length > 120) throw new Error('请填写 1 至 120 字的采购内容。');
    next.item = item;
  }
  if (input.amount !== undefined) {
    const amount = Number(input.amount);
    const cents = Math.round(amount * 100);
    if (!Number.isSafeInteger(cents) || cents < 1) throw new Error('请填写有效的金额。');
    next.amount = cents / 100;
  }
  if (input.department !== undefined) {
    const department = String(input.department);
    if (!departments.some((name) => name === department)) throw new Error('请选择有效的成本中心。');
    next.department = department;
  }
  if (input.quoteRef !== undefined) {
    if (input.quoteRef !== quoteRef) throw new Error('找不到该演示报价单。');
    next.quoteRef = quoteRef;
  }
  return next;
}

function decide(input: PluginCommandInput, type: 'approve' | 'reject' | 'transfer'): Approval {
  const entry = approvals.get(input.ref);
  if (!entry || entry.approval.status !== '待我审批') throw new Error('这张单已不在待我审批中。');
  const approval = { ...entry.approval };
  if (type === 'reject') {
    const reason = String(input.reason ?? '').trim();
    if (!reason) throw new Error('请填写拒绝理由。');
    approval.status = '已拒绝';
    approval.decision = { type, reason };
  } else if (type === 'transfer') {
    const target = colleagues.find((person) => person.id === input.recipient);
    if (!target) throw new Error('请选择接手审批的同事。');
    approval.status = '已转交';
    approval.decision = { type, recipient: target.name };
  } else {
    approval.status = '已通过';
    approval.decision = { type };
  }
  approvals.set(input.ref, { ...entry, approval });
  emitChange([input.ref, pendingRef]);
  return approval;
}

function resourceGroup(id: string, ref: string, label: string): PluginResourceGroup {
  return {
    definition: {
      id, label, sourceScope: 'app', itemType: 'item', countLabel: '',
      deps: [{ domain, resource: 'events', event: 'approvalChanged' }],
      fields: [{ key: 'title', type: 'text' }],
      actions: [{ id: 'open', label: '打开', scope: 'ui', action: 'open' }],
    },
    source: {
      type: 'custom',
      provider: () => {
        const links = linksOf(ref);
        return [
          { key: ref, type: 'item', title: ref === pendingRef ? '待办列表 · ' + links.length + ' 条' : '发起与记录', meta: { ref }, actions: ['open'] },
          ...links.map((item) => ({
            key: item.ref, type: 'item' as const, title: item.title, meta: { ref: item.ref }, actions: ['open'],
          })),
        ];
      },
    },
  };
}

export const workstudio = definePlugin({
  resources: { approvals: resources },
  events: true,
  lifecycle: {
    activate(pluginScope) {
      scope = pluginScope;
      approvals.clear();
      drafts.clear();
      batch = createBatch();
      nextDraft = 1;
      nextApproval = 1042;
      for (const entry of initialApprovals()) approvals.set(entry.approval.ref, entry);
    },
    deactivate() {
      scope = undefined;
    },
  },
  resourceGroups: [
    resourceGroup('dingtalk-oa-pending', pendingRef, '钉钉审批 · 待我审批'),
    resourceGroup('dingtalk-oa-submitted', submittedRef, '钉钉审批 · 我发起的'),
  ],
  commands: {
    ...batchCommands(() => batch, false),
    'dingtalk-oa.snapshot': {
      expose: { agent: false },
      summary: '读取当前插件页面的数据',
      args: {},
      async run({ ref }) { return snapshot(ref); },
    },
    'dingtalk-oa.createDraft': {
      summary: '创建一份未提交的采购申请草稿',
      args: {},
      expose: { agent: false },
      async run() {
        const id = 'DRAFT-' + String(nextDraft++).padStart(4, '0');
        const ref = 'dingtalk-oa://drafts/' + id;
        const draft: Draft = { type: 'draft', ref, id, locator: 'dingtalk-oa:draft:' + id, revision: 0, item: '', amount: null, department: '' };
        drafts.set(ref, draft);
        emitChange([submittedRef]);
        return draft;
      },
    },
    'dingtalk-oa.updateDraft': {
      summary: '更新采购草稿字段。草稿可由用户核对及提交。',
      args: {
        item: { type: 'string' },
        amount: { type: 'number' },
        department: { enum: departments },
        quoteRef: { type: 'string' },
        revision: { type: 'number' },
      },
      expose: { agent: false },
      async run(input) {
        const draft = draftWithUpdate(input);
        drafts.set(draft.ref, draft);
        emitChange([draft.ref, submittedRef]);
        return draft;
      },
    },
    'dingtalk-oa.submit': {
      expose: { agent: false },
      summary: '中间页面确认后提交演示采购申请',
      args: { revision: { type: 'number', required: true } },
      async run(input) {
        const draft = activeDraft(input.ref);
        checkRevision(draft, input.revision);
        if (!draft.item || draft.amount === null || !draft.department) throw new Error('请把采购内容、金额和成本中心填完整。');
        const approval = makeApproval('OA-' + nextApproval++, {
          title: '采购申请',
          applicant: '我',
          department: draft.department,
          status: '部门审批中',
          amount: draft.amount,
          fields: [{ label: '采购内容', value: draft.item }, { label: '成本中心', value: draft.department }],
        });
        approvals.set(approval.ref, { approval, attachments: draft.quoteRef ? [quoteAttachment()] : [] });
        drafts.set(draft.ref, { ...draft, submittedRef: approval.ref, submittedId: approval.id });
        emitChange([draft.ref, approval.ref, submittedRef]);
        return approval;
      },
    },
    'dingtalk-oa.approve': {
      expose: { agent: false },
      summary: '通过当前演示审批',
      args: {},
      async run(input) { return decide(input, 'approve'); },
    },
    'dingtalk-oa.reject': {
      expose: { agent: false },
      summary: '拒绝当前演示审批',
      args: { reason: { type: 'string', required: true } },
      async run(input) { return decide(input, 'reject'); },
    },
    'dingtalk-oa.transfer': {
      expose: { agent: false },
      summary: '转交当前演示审批',
      args: { recipient: { type: 'string', required: true } },
      async run(input) { return decide(input, 'transfer'); },
    },
  },
});
