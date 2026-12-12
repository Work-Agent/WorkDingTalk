import type { PluginCommand } from '@work-studio/sdk';
import type { makeSingleReview } from './live-batch.js';

export function singleReviewCommands(active: () => ReturnType<typeof makeSingleReview>): Record<string, PluginCommand> {
  return {
    'dingtalk-oa.singleReviewOptions': {
      expose: { agent: false },
      summary: '核实当前员工在这张审批单上的操作范围', args: {},
      async run({ ref }) { return active().options(ref); },
    },
    'dingtalk-oa.reviewChoices': {
      expose: { agent: false },
      summary: '查询钉钉允许的退回节点或当前组织的联系人',
      args: { action: { type: 'string', required: true }, query: { type: 'string' } },
      async run({ ref, action, query }) { return active().choices(ref, String(action), String(query ?? '')); },
    },
    'dingtalk-oa.prepareSingleReview': {
      expose: { agent: false },
      summary: '为单笔处理生成用户确认内容',
      args: { action: { type: 'string', required: true }, remark: { type: 'string' }, recipient: { type: 'string' }, selection: { type: 'string' } },
      async run({ ref, action, remark, recipient, selection }) {
        const input = selection === undefined ? {} : JSON.parse(String(selection));
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('请选择有效选项。');
        return active().prepare(ref, String(action), String(remark ?? ''), String(recipient ?? ''), input);
      },
    },
    'dingtalk-oa.cancelSingleReview': {
      expose: { agent: false },
      summary: '丢弃单笔处理的确认内容', args: { confirmationSecret: { type: 'string', required: true } },
      async run({ ref, confirmationSecret }) { return active().cancel(ref, String(confirmationSecret)); },
    },
    'dingtalk-oa.recheckSingleReview': {
      summary: '只读核验本次操作在钉钉原单上的记录', args: { confirmationSecret: { type: 'string', required: true } },
      expose: { agent: false },
      async run({ ref, confirmationSecret }) { return active().recheck(ref, String(confirmationSecret)); },
    },
    'dingtalk-oa.confirmSingleReview': {
      summary: '执行用户在原单上确认的单笔审批', args: { confirmationSecret: { type: 'string', required: true } },
      expose: { agent: false },
      async run({ ref, confirmationSecret }) { return active().confirm(ref, String(confirmationSecret)); },
    },
  };
}
