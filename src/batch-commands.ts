import type { PluginCommand } from '@work-studio/sdk';
import { pendingRef } from './approval.js';
import type { makeApprovalBatch } from './batch.js';

export function batchCommands(batch: () => ReturnType<typeof makeApprovalBatch>): Record<string, PluginCommand> {
  return {
    'dingtalk-oa.prepareBatchApproval': {
      summary: '按明确模板生成待确认的批量通过清单，用 open 打开返回的 ref',
      args: { template: { type: 'string', required: true } }, expose: { agent: true },
      async run({ ref, template }) {
        if (ref !== pendingRef) throw new Error('请选择待我审批入口。');
        return batch().prepare(String(template ?? ''));
      },
    },
    'dingtalk-oa.batchApprovalStatus': {
      summary: '查询批量审批确认单和逐单结果', args: {}, expose: { agent: true },
      async run({ ref }) { return batch().view(ref); },
    },
    'dingtalk-oa.confirmBatchApproval': {
      summary: '执行用户在确认页勾选的单据', args: { selected: { type: 'string', required: true } },
      expose: { agent: false },
      async run({ ref, selected }) { return batch().confirm(ref, JSON.parse(String(selected))); },
    },
  };
}
