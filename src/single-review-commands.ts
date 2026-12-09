import type { PluginCommand } from '@work-studio/sdk';
import type { makeSingleReview } from './live-batch.js';

export function singleReviewCommands(active: () => ReturnType<typeof makeSingleReview>): Record<string, PluginCommand> {
  return {
    'dingtalk-oa.singleReviewOptions': {
      expose: { agent: false },
      summary: '核实当前单据是否为本人待办', args: {},
      async run({ ref }) { return active().options(ref); },
    },
    'dingtalk-oa.prepareSingleReview': {
      expose: { agent: false },
      summary: '为单笔处理生成用户确认内容',
      args: { action: { type: 'string', required: true }, remark: { type: 'string' }, recipient: { type: 'string' } },
      async run({ ref, action, remark, recipient }) {
        return active().prepare(ref, String(action), String(remark ?? ''), String(recipient ?? ''));
      },
    },
    'dingtalk-oa.cancelSingleReview': {
      expose: { agent: false },
      summary: '丢弃单笔处理的确认内容', args: { confirmationSecret: { type: 'string', required: true } },
      async run({ ref, confirmationSecret }) { return active().cancel(ref, String(confirmationSecret)); },
    },
    'dingtalk-oa.confirmSingleReview': {
      summary: '执行用户在原单上确认的单笔审批', args: { confirmationSecret: { type: 'string', required: true } },
      expose: { agent: false },
      async run({ ref, confirmationSecret }) { return active().confirm(ref, String(confirmationSecret)); },
    },
  };
}
