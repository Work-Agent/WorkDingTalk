import { definePlugin, type PluginResourceGroup } from '@work-studio/sdk';
import { overviewRef, pendingRef, relatedRef, submittedRef } from './approval.js';
import { makeApprovalBatch } from './batch.js';
import { batchCommands } from './batch-commands.js';
import { batchPrefix } from './batch-contract.js';
import { applicationPrefix } from './application-contract.js';
import { applicationCommands } from './application-commands.js';
import { activateApplications } from './application.js';
import { singleReviewCommands } from './single-review-commands.js';
import { activateLiveBatch, activateSingleReview } from './live-batch.js';
import { approvalFolderBadge, guardApprovalCommands, onApprovalAccountReset, refreshFolderTotals, registerOpenedApproval,
  withApprovalAccount, workstudio as base } from './live-engine.js';
import { join } from 'node:path';
import { DingTalkReader } from './dws.js';
import { reminderJournal } from './approval-followup.js';
import { makeApprovalOverview } from './approval-overview.js';
import { overviewPageLimit, overviewRecordsView } from './overview-contract.js';

let batch: ReturnType<typeof makeApprovalBatch> | undefined;
const resources = base.resources.approvals!;
let singleReview: ReturnType<typeof activateSingleReview> | undefined;
let applications: ReturnType<typeof activateApplications> | undefined;
let overview: ReturnType<typeof makeApprovalOverview> | undefined;

export function activeOverview() {
  if (!overview) throw new Error('钉钉插件尚未启动。');
  return overview;
}

function activeSingleReview() {
  if (!singleReview) throw new Error('钉钉插件尚未启动。');
  return singleReview;
}

function activeApplications() {
  if (!applications) throw new Error('钉钉插件尚未启动。');
  return applications;
}

function activeBatch() {
  if (!batch) throw new Error('钉钉插件尚未启动。');
  return batch;
}

const approvalsGroup: PluginResourceGroup = {
  definition: { ...base.resourceGroups![0]!.definition, label: '钉钉审批',
    fields: [{ key: 'title', type: 'text' }, { key: 'badge', type: 'count' }] },
  source: { type: 'custom', provider: () => [
    { key: overviewRef, type: 'item', title: '流程总览', meta: { ref: overviewRef }, actions: ['open'] },
    { key: submittedRef, type: 'item', title: '我发起的', badge: approvalFolderBadge(submittedRef), meta: { ref: submittedRef }, actions: ['open'] },
    { key: relatedRef, type: 'item', title: '与我相关', badge: approvalFolderBadge(pendingRef), meta: { ref: relatedRef }, actions: ['open'] },
  ] },
};

export const workstudio = definePlugin({
  ...base,
  resourceGroups: [approvalsGroup],
  resources: {
    approvals: {
      ...resources,
      describe() {
        const declared = resources.describe?.();
        const roots = declared ? ('root' in declared ? [declared] : declared) : [];
        return roots.map((root) => root.root === pendingRef ? {
          ...root, label: '钉钉 · 待我审批',
          summary: '用户要求整类待办通过时，用 prepareBatchApproval 生成一张确认单。单类传 template，多类用 templates 一次传所有明确指定的真实钉钉模板名（JSON 字符串数组），接着用 open 打开返回的 ref。实际提交由用户在中间确认。问结果时用 batchApprovalStatus。查具体申请人用 find 钉钉待办，查询结果独立于界面筛选。通过、拒绝、转交、退回、加签、撤销、评论、追加抄送和催办均用 open 打开原单，由用户按当前权限选择并确认。有钉钉审批链接时用 resolveApprovalLink。审核附件先 read 原单，逐份把完整 locator（不能只传文件 ID）传给 readAttachmentText。按 next 继续，核对工作表列区间、页码及段号。未读完、提取失败、图片和图表未核实须明确列出，禁止把部分读取说成完整审核。要给出并定位依据时，把已经读到的一段逐字原文作为 quote、用相同页、工作表和段号再次调用 readAttachmentText，再用 open 工具把返回的 openTarget.ref 和 openTarget.locator 原样传入。回复时标明文件名和页码或工作表行号。分类和注意事项可用 reviewPending。',
          examples: [
            'ws dingtalk-oa/dingtalk-oa prepareBatchApproval dingtalk-oa://pending --template 补卡申请',
            `ws dingtalk-oa/dingtalk-oa prepareBatchApproval dingtalk-oa://pending --templates '["请假申请","外出","出差申请","加班"]'`,
            'ws dingtalk-oa/dingtalk-oa batchApprovalStatus <确认单ref>'],
        } : root.root === submittedRef ? {
          ...root, label: '钉钉 · 发起申请和记录',
          summary: '用户要发起、申请或填写钉钉表单时，先调用 listApplicationForms 搜真实模板；同名或相近模板无法唯一确定时请用户选择。然后用 applicationForm 读取当前字段。按字段名和类型从用户消息和其提供的材料提取已知值，缺失或不确定的留空。用户明确指定发起部门时传 --department；明确指定审批人或抄送人时，无论它是否出现在表单字段里，都通过 --people 传入姓名数组，如 {"审批人":["本人"],"抄送人":["实际姓名"]}，钉钉预测流程后会按实际节点匹配。用户明确指定文件随单提交时，通过 --attachments 传入 JSON 数组，保留原样的对话附件引用，已确定对应栏名时使用 {ref,field}。没有原文件引用的对话内联图片请用户在表单中补选。用 prepareApplication 生成临时表单，再立刻用 open 打开返回的 ref，让用户在中间补填、核对并确认。不得填造组织、日期、金额或人员。模板里有未接入的专用控件时，仍打开可填写的部分。公司报销走用友OA协同，不能套用通用审批或钉钉报销模板。',
          examples: [
            'ws dingtalk-oa/dingtalk-oa listApplicationForms dingtalk-oa://submitted --query 通用审批',
            'ws dingtalk-oa/dingtalk-oa applicationForm dingtalk-oa://submitted --processCode <流程编码>',
            `ws dingtalk-oa/dingtalk-oa prepareApplication dingtalk-oa://submitted --processCode <流程编码> --values '{"申请内容":"采购申请","审批详情":"用户提供的申请说明"}' --department 开发 --people '{"审批人":["本人"]}'`,
          ],
        } : root);
      },
      async read(ref, options) {
        if (ref === overviewRef || ref === relatedRef || overviewRecordsView(ref)) return [];
        if (ref.startsWith(batchPrefix)) return withApprovalAccount(async () => [activeBatch().view(ref)]);
        if (ref.startsWith(applicationPrefix)) {
          return withApprovalAccount(async () => {
            const { template, phase, values, fields, fileNames } = await activeApplications().view(ref);
            const displayValues = { ...values };
            for (const field of fields.filter(({ input }) => input === 'attachment' || input === 'image')) {
              const selected = values[field.name];
              if (Array.isArray(selected)) displayValues[field.name] = (selected as string[]).flatMap((id) => fileNames?.[id] ?? []);
            }
            return [{ type: 'application', locator: ref, title: template.title, phase, values: displayValues }];
          });
        }
        return resources.read(ref, options);
      },
    },
  },
  lifecycle: {
    async activate(scope) {
      await base.lifecycle?.activate?.(scope);
      overview = makeApprovalOverview(new DingTalkReader(join(scope.dataDir, 'dws')), reminderJournal(scope.dataDir));
      function refreshPending() {
        overview?.invalidate();
        refreshFolderTotals(true);
        scope.events.emit('pendingChanged');
        scope.events.emit('overviewChanged');
      }
      applications = activateApplications(scope, (item) => {
        overview?.invalidate();
        registerOpenedApproval(item.ref, item.title);
        refreshFolderTotals(true);
        scope.events.emit('overviewChanged');
      });
      singleReview = activateSingleReview(scope, refreshPending);
      const backend = activateLiveBatch(scope.dataDir);
      const newBatch = () => makeApprovalBatch({
        async collect(templates) {
          const groups = await backend.collect(templates);
          for (const { targets } of groups) {
            for (const item of targets) registerOpenedApproval(item.ref, item.title);
          }
          return groups;
        },
        approve: backend.approve,
      }, '真实钉钉', (ref) => {
        scope.events.emit('batchChanged', { ref });
        if (batch?.view(ref).phase === 'finished') refreshPending();
      });
      batch = newBatch();
      onApprovalAccountReset(() => {
        singleReview?.clear();
        void applications?.clearDrafts();
        overview?.invalidate();
        batch = newBatch();
      });
    },
    async deactivate(scope) {
      batch = undefined;
      overview?.invalidate();
      overview = undefined;
      await applications?.clearDrafts();
      applications = undefined;
      singleReview = undefined;
      await base.lifecycle?.deactivate?.(scope);
    },
  },
  commands: {
    ...base.commands,
    'dingtalk-oa.resolveApprovalLink': { ...base.commands['dingtalk-oa.resolveApprovalLink']!, expose: { agent: true } },
    'dingtalk-oa.reviewPending': { ...base.commands['dingtalk-oa.reviewPending']!, expose: { agent: true } },
    'dingtalk-oa.readAttachmentText': { ...base.commands['dingtalk-oa.readAttachmentText']!, expose: { agent: true } },
    ...guardApprovalCommands({
      ...batchCommands(activeBatch, true),
      ...applicationCommands(activeApplications),
      ...singleReviewCommands(activeSingleReview),
      'dingtalk-oa.approvalOverview': {
        expose: { agent: false },
        summary: '读取本人发起、待处理和已处理的流程',
        args: { refresh: { type: 'string' } },
        async run({ refresh }) { return activeOverview().overview(refresh === 'true'); },
      },
      'dingtalk-oa.approvalDurations': {
        expose: { agent: false }, summary: '按办结日期统计本人发起的申请从提交到办结的耗时',
        args: { period: { type: 'number', required: true } },
        async run({ period }) {
          if (period !== 7 && period !== 30) throw new Error('请选择近 7 天或近 30 天。');
          return activeOverview().durations(period);
        },
      },
      'dingtalk-oa.overviewRecords': {
        expose: { agent: false },
        summary: '查看总览对应的审批中、已办结或我已处理记录',
        args: { page: { type: 'number' } },
        async run({ ref, page }) {
          const view = overviewRecordsView(ref);
          const index = Number(page ?? 1);
          if (!view || !Number.isInteger(index) || index < 1 || index > overviewPageLimit) throw new Error('审批分类或页码无效。');
          return activeOverview().list(view.kind, index, view.period);
        },
      },
      'dingtalk-oa.approvalProgress': {
        expose: { agent: false },
        summary: '读取当前审批单仍在处理的节点、审批人和任务开始时间',
        args: {},
        async run({ ref }) { return activeOverview().progress(ref); },
      },
    }),
  },
});
