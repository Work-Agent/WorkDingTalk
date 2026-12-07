import { definePlugin, type PluginResourceGroup } from '@work-studio/sdk';
import { copiedRef, pendingRef, submittedRef } from './approval.js';
import { makeApprovalBatch } from './batch.js';
import { batchCommands } from './batch-commands.js';
import { batchPrefix } from './batch-contract.js';
import { applicationPrefix } from './application-contract.js';
import { applicationCommands } from './application-commands.js';
import { activateApplications } from './application.js';
import { singleReviewCommands } from './single-review-commands.js';
import { activateLiveBatch, activateSingleReview } from './live-batch.js';
import { approvalFolderBadge, refreshFolderTotals, registerOpenedApproval, workstudio as base } from './live-engine.js';

let batch: ReturnType<typeof makeApprovalBatch> | undefined;
const resources = base.resources.approvals!;
let singleReview: ReturnType<typeof activateSingleReview> | undefined;
let resolveApplicationInput: ((token: string) => string) | undefined;
let applications: ReturnType<typeof activateApplications> | undefined;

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
    { key: pendingRef, type: 'item', title: '待我审批', badge: approvalFolderBadge(pendingRef), meta: { ref: pendingRef }, actions: ['open'] },
    { key: submittedRef, type: 'item', title: '我发起的', badge: approvalFolderBadge(submittedRef), meta: { ref: submittedRef }, actions: ['open'] },
    { key: copiedRef, type: 'item', title: '抄送给我', badge: approvalFolderBadge(copiedRef), meta: { ref: copiedRef }, actions: ['open'] },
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
          summary: '用户要求整类待办通过时，用 prepareBatchApproval 按真实钉钉模板生成确认单，接着用 open 打开返回的 ref。实际提交由用户在中间确认。问结果时用 batchApprovalStatus。查具体申请人用 find 钉钉待办，查询结果独立于界面筛选。单笔通过、拒绝或转交时使用 open 打开原单，由用户在中间选择并确认。有钉钉审批链接时用 resolveApprovalLink。查看附件先 read 原单取得附件 locator，再用 readAttachmentText 读取正文。要给出并定位依据时，把已经读到的一段逐字原文作为 quote、用相同页或工作表段再次调用 readAttachmentText，再用 open 工具把返回的 openTarget.ref 和 openTarget.locator 原样传入。回复时标明文件名和页码或工作表行号。分类和注意事项可用 reviewPending。',
          examples: ['ws dingtalk-oa/dingtalk-oa prepareBatchApproval dingtalk-oa://pending --template 补卡申请',
            'ws dingtalk-oa/dingtalk-oa batchApprovalStatus <确认单ref>'],
        } : root.root === submittedRef ? {
          ...root, label: '钉钉 · 发起申请和记录',
          summary: '用户要发起、申请或填写钉钉表单时，先调用 listApplicationForms 搜真实模板；同名或相近模板无法唯一确定时请用户选择。然后用 applicationForm 读取当前字段。按字段名和类型从用户消息和其提供的材料提取已知值，缺失或不确定的留空。用户在对话提供本次申请的原文件时，从对话 [附件] 提示取原文件引用，通过 prepareApplication 的 attachments 参数传 JSON 数组。相对路径按资源地图中的当前工作区文件根转换成 file:// 地址；绝对路径可原样传入。插件按模板归类，用户指定目标栏时传对象 {ref,field}。对话中只有视觉图片而没有 [附件] 文件引用时，请用户在表单图片栏补选原图。即使用原文件内容预填文字字段，也要保留指定随单提交的原件引用。用户明确指定发起部门时传 --department；明确指定审批人或抄送人时，无论它是否出现在表单字段里，都通过 --people 传入姓名数组，如 {"审批人":["本人"],"抄送人":["实际姓名"]}，钉钉预测流程后会按实际节点匹配。用 prepareApplication 生成临时表单，再立刻用 open 打开返回的 ref，让用户在中间补填、核对并确认。不得填造组织、日期、金额或人员。模板里有未接入的专用控件时，仍打开可填写的部分。公司报销走用友OA协同，不能套用通用审批或钉钉报销模板。',
          examples: [
            'ws dingtalk-oa/dingtalk-oa listApplicationForms dingtalk-oa://submitted --query 通用审批',
            'ws dingtalk-oa/dingtalk-oa applicationForm dingtalk-oa://submitted --processCode <流程编码>',
            `ws dingtalk-oa/dingtalk-oa prepareApplication dingtalk-oa://submitted --processCode <流程编码> --values '{"申请内容":"采购申请","审批详情":"用户提供的申请说明"}' --department 开发 --people '{"审批人":["本人"]}'`,
          ],
        } : root);
      },
      async read(ref, options) {
        if (ref.startsWith(batchPrefix)) return [activeBatch().view(ref)];
        if (ref.startsWith(applicationPrefix)) {
          const { template, phase, values } = await activeApplications().view(ref);
          return [{ type: 'application', locator: ref, title: template.title, phase, values }];
        }
        return resources.read(ref, options);
      },
    },
  },
  lifecycle: {
    async activate(scope) {
      await base.lifecycle?.activate?.(scope);
      function refreshPending() {
        refreshFolderTotals(true);
        scope.events.emit('pendingChanged');
      }
      resolveApplicationInput = (token) => scope.files.resolveInput(token);
      applications = activateApplications(scope.dataDir, (item) => {
        registerOpenedApproval(item.ref, item.title);
        refreshFolderTotals(true);
      });
      singleReview = activateSingleReview(scope.dataDir, refreshPending);
      const backend = activateLiveBatch(scope.dataDir);
      batch = makeApprovalBatch({
        async collect(template) {
          const targets = await backend.collect(template);
          for (const item of targets) registerOpenedApproval(item.ref, item.title);
          return targets;
        },
        approve: backend.approve,
      }, '真实钉钉', (ref) => {
        scope.events.emit('batchChanged', { ref });
        if (batch?.view(ref).phase === 'finished') refreshPending();
      });
    },
    async deactivate(scope) {
      batch = undefined;
      resolveApplicationInput = undefined;
      applications = undefined;
      singleReview = undefined;
      await base.lifecycle?.deactivate?.(scope);
    },
  },
  commands: { ...base.commands, ...batchCommands(activeBatch), ...applicationCommands(activeApplications, (token) => {
    if (!resolveApplicationInput) throw new Error('钉钉插件尚未启动。');
    return resolveApplicationInput(token);
  }), ...singleReviewCommands(activeSingleReview) },
});
