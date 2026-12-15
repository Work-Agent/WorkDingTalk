import { definePlugin, type PluginCommand, type PluginResourceGroup } from '@work-studio/sdk';
import { assessmentsRef, todosRef, overviewRef, pendingRef, relatedRef, submittedRef } from './approval.js';
import { approvalFolderBadge } from './live-engine.js';
import { workstudio as approval } from './live-approval-engine.js';
import { workstudio as ledger } from './ledger/engine.js';

export const ledgerEntryRef = 'dingtalk-oa://ledger/today';

/** SDK 要求命令名以插件 id 开头；日清命令原为 `ledger.*`，合并后改名，action 部分保持不变。 */
function renameLedgerCommands(commands: Record<string, PluginCommand>): Record<string, PluginCommand> {
  const renamed: Record<string, PluginCommand> = {};
  for (const [name, command] of Object.entries(commands)) {
    renamed[name.startsWith('ledger.') ? `dingtalk-oa.${name.slice('ledger.'.length)}` : name] = command;
  }
  return renamed;
}

/**
 * 侧栏统一入口：一个「今日待办」分组，日清、原生待办、智能考核与审批视图并列。
 * 审批文件夹是 `dingtalk-oa://folder/...`，日清占用 `dingtalk-oa://ledger/...`，都交给页面路由分流。
 */
const todayGroup: PluginResourceGroup = {
  definition: {
    id: 'dingtalk-oa-today',
    label: '今日待办',
    sourceScope: 'app',
    itemType: 'item',
    countLabel: '',
    deps: [
      { domain: 'dingtalk-oa', resource: 'events', event: 'changed' },
      { domain: 'dingtalk-oa', resource: 'events', event: 'listChanged' },
    ],
    fields: [{ key: 'title', type: 'text' }, { key: 'badge', type: 'count' }],
    actions: [{ id: 'open', label: '打开', scope: 'ui', action: 'open' }],
  },
  source: {
    type: 'custom',
    provider: () => [
      {
        key: ledgerEntryRef,
        type: 'item',
        title: '今日日清',
        subtitle: '审批 · 考核 · 待办 · 会议 · @我 · 邮件',
        meta: { ref: ledgerEntryRef },
        actions: ['open'],
      },
      { key: assessmentsRef, type: 'item', title: '智能考核', meta: { ref: assessmentsRef }, actions: ['open'] },
      { key: todosRef, type: 'item', title: '钉钉原生待办', meta: { ref: todosRef, todoSummary: true }, actions: ['open'] },
      { key: overviewRef, type: 'item', title: '流程总览', meta: { ref: overviewRef }, actions: ['open'] },
      { key: submittedRef, type: 'item', title: '我发起的', badge: approvalFolderBadge(submittedRef), meta: { ref: submittedRef }, actions: ['open'] },
      { key: relatedRef, type: 'item', title: '与我相关', badge: approvalFolderBadge(pendingRef), meta: { ref: relatedRef }, actions: ['open'] },
    ],
  },
};

/**
 * 合并后的插件：审批与日清共用同一个插件 id、设置存储、dataDir 与钉钉授权。
 * 两套引擎的 commands/resources 键互不相同，合并时不会互相覆盖。
 */
export const workstudio = definePlugin({
  resources: { ...approval.resources, ...ledger.resources },
  commands: { ...approval.commands, ...renameLedgerCommands(ledger.commands) },
  resourceGroups: [todayGroup],
  events: true,
  lifecycle: {
    async activate(scope) {
      await approval.lifecycle?.activate?.(scope);
      await ledger.lifecycle?.activate?.(scope);
    },
    async deactivate(scope) {
      await ledger.lifecycle?.deactivate?.(scope);
      await approval.lifecycle?.deactivate?.(scope);
    },
  },
});

export { parseJsonOutput } from './ledger/dws.js';
