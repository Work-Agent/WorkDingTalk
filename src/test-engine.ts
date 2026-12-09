import { join } from 'node:path';
import { definePlugin } from '@work-studio/sdk';
import { registerOpenedApproval, workstudio as readonly } from './live-engine.js';
import { activateTestWorkflow } from './test-workflow.js';
import type { TestScope } from './test-contract.js';
import { pendingRef } from './approval.js';
import { makeApprovalBatch } from './batch.js';
import { batchPrefix } from './batch-contract.js';
import { batchCommands } from './batch-commands.js';

declare const __DINGTALK_TEST_SCOPE__: TestScope | null;

let workflow: ReturnType<typeof activateTestWorkflow> | undefined;
let batch: ReturnType<typeof makeApprovalBatch> | undefined;

function active() {
  if (!workflow) throw new Error('钉钉插件尚未启动。');
  return workflow;
}

function activeBatch() {
  if (!batch) throw new Error('钉钉插件尚未启动。');
  return batch;
}

export const workstudio = definePlugin({
  ...readonly,
  resources: {
    approvals: {
      ...readonly.resources.approvals!,
      describe() {
        const known = readonly.resources.approvals!.describe?.();
        const roots = known ? ('root' in known ? [known] : known) : [];
        return roots.map((root) => root.root === pendingRef ? { ...root, examples: [
          ...(root.examples ?? []), '指定测试流程批量通过命令：ws dingtalk-oa/dingtalk-oa prepareBatchApproval dingtalk-oa://pending --template 通用审批；用 open 打开返回的 ref。',
        ] } : root);
      },
      async read(ref, options) {
        if (ref.startsWith(batchPrefix)) return [activeBatch().view(ref)];
        return readonly.resources.approvals!.read(ref, options);
      },
    },
  },
  lifecycle: {
    async activate(scope) {
      await readonly.lifecycle?.activate?.(scope);
      workflow = activateTestWorkflow(join(scope.dataDir, 'dws'), __DINGTALK_TEST_SCOPE__);
      const current = workflow;
      batch = makeApprovalBatch({
        async collect(templates) {
          if (templates.length !== 1) throw new Error('联调包仅允许配置的测试流程。');
          const template = templates[0]!;
          const targets = await current.batchTargets(template);
          for (const target of targets) registerOpenedApproval(target.ref, target.title);
          return [{ template, targets }];
        },
        approve: (target) => current.approveBatchTarget(target),
      }, '真实钉钉联调', (ref) => scope.events.emit('batchChanged', { ref }));
    },
    async deactivate(scope) {
      workflow = undefined;
      batch = undefined;
      await readonly.lifecycle?.deactivate?.(scope);
    },
  },
  commands: {
    ...readonly.commands,
    ...batchCommands(activeBatch, false),
    'dingtalk-oa.testOptions': {
      expose: { agent: false },
      summary: '查询已指定的测试流程和待办是否允许操作', args: {},
      async run({ ref }) {
        return { configured: __DINGTALK_TEST_SCOPE__ !== null, ...await active().options(ref) };
      },
    },
    'dingtalk-oa.testForm': {
      expose: { agent: false },
      summary: '读取指定测试模板的表单和本人发起部门', args: {},
      async run() { return active().form(); },
    },
    'dingtalk-oa.prepareTestCreate': {
      expose: { agent: false },
      summary: '只读预测测试申请，生成核对内容',
      args: { department: { type: 'string', required: true }, values: { type: 'string', required: true }, selections: { type: 'string' } },
      async run({ ref, department, values, selections }) {
        return active().prepareCreate(ref, String(department), String(values), String(selections ?? '{}'));
      },
    },
    'dingtalk-oa.prepareTestReview': {
      expose: { agent: false },
      summary: '核验测试单和待办，生成核对内容',
      args: { action: { type: 'string', required: true }, remark: { type: 'string' }, recipient: { type: 'string' } },
      async run({ ref, action, remark, recipient }) {
        if (action !== 'approve' && action !== 'reject' && action !== 'transfer') throw new Error('审批动作无效。');
        return active().prepareReview(ref, action, String(remark ?? ''), String(recipient ?? ''));
      },
    },
    'dingtalk-oa.confirmTestAction': {
      expose: { agent: false },
      summary: '执行用户刚刚核对并确认的指定钉钉测试操作',
      args: { confirmationSecret: { type: 'string', required: true } },
      async run({ ref, confirmationSecret }) { return active().confirm(ref, String(confirmationSecret)); },
    },
  },
});
