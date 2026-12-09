import type { PluginCommand } from '@work-studio/sdk';
import { pendingRef } from './approval.js';
import type { makeApprovalBatch } from './batch.js';

export function batchCommands(batch: () => ReturnType<typeof makeApprovalBatch>, agent: boolean): Record<string, PluginCommand> {
  return {
    'dingtalk-oa.prepareBatchApproval': {
      summary: '按明确模板生成一张批量通过确认单。单类传 template，多类一次用 templates 传模板名称的 JSON 字符串数组，用 open 打开返回的 ref',
      args: { template: { type: 'string' }, templates: { type: 'string' } }, expose: { agent },
      async run({ ref, template, templates }) {
        if (ref !== pendingRef) throw new Error('请选择待我审批入口。');
        if (templates === undefined) return batch().prepare(String(template ?? ''));
        if (template !== undefined) throw new Error('请只提供 template 或 templates 其中一个参数。');
        let names: unknown;
        try { names = JSON.parse(String(templates)); } catch { throw new Error('templates 必须是模板名称的 JSON 字符串数组。'); }
        if (!Array.isArray(names) || names.some((name) => typeof name !== 'string')) {
          throw new Error('templates 必须是模板名称的 JSON 字符串数组。');
        }
        return batch().prepare(names);
      },
    },
    'dingtalk-oa.batchApprovalStatus': {
      summary: '查询批量审批确认单和逐单结果', args: {}, expose: { agent },
      async run({ ref }) { return batch().view(ref); },
    },
    'dingtalk-oa.confirmBatchApproval': {
      summary: '执行用户在确认页勾选的单据', args: { selected: { type: 'string', required: true } },
      expose: { agent: false },
      async run({ ref, selected }) { return batch().confirm(ref, JSON.parse(String(selected))); },
    },
  };
}
