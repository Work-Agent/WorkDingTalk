import { randomUUID } from 'node:crypto';
import { batchPrefix, type BatchItem, type BatchView } from './batch-contract.js';

export type BatchTarget = { ref: string; title: string; identity: string };
type BatchBackend = {
  collect(template: string): Promise<BatchTarget[]>;
  approve(target: BatchTarget): Promise<Pick<BatchItem, 'status' | 'message'>>;
};

const lifetime = 5 * 60_000;

export function normalizeTemplate(value: string): string {
  return value.trim().replace(/申请$/, '');
}

export function makeApprovalBatch(backend: BatchBackend, scope: BatchView['scope'], changed: (ref: string) => void) {
  let draft: { view: BatchView; targets: BatchTarget[] } | undefined;
  let preparing = false;
  const uncertain = new Set<string>();

  function get(ref: string) {
    if (!draft || ref !== draft.view.ref) throw new Error('这份批量确认单已失效，请在聊天中重新生成。');
    return draft;
  }

  return {
    async prepare(template: string) {
      const name = template.trim();
      if (!normalizeTemplate(name) || name.length > 80) throw new Error('请选择一个具体的审批模板。');
      if (preparing || draft?.view.phase === 'running') throw new Error('已有一批审批在处理中。');
      preparing = true;
      try {
        const candidates = await backend.collect(name);
        const targets = [...new Map(candidates.map((row) => [row.ref, row])).values()]
          .filter((row) => !uncertain.has(row.identity));
        if (!targets.length) throw new Error('没有匹配且可操作的待办。已有不确定回执的任务需要先在钉钉核对。');
        const ref = batchPrefix + randomUUID();
        const view: BatchView = {
          type: 'batch', locator: 'dingtalk-oa:batch', ref, scope, template: name, phase: 'ready',
          expiresAt: Date.now() + lifetime,
          items: targets.map(({ ref, title }) => ({ ref, title, status: 'ready' })),
        };
        draft = { view, targets };
        changed(ref);
        return { ref, template: name, count: targets.length, scope,
          next: '用 open 打开这个 ref 给用户核对。确认只能由用户在页面完成，完成后用 batchApprovalStatus 查结果。' };
      } finally { preparing = false; }
    },

    view(ref: string): BatchView { return get(ref).view; },

    async confirm(ref: string, selected: unknown) {
      const { view, targets } = get(ref);
      if (preparing || view.phase !== 'ready' || view.expiresAt <= Date.now()) throw new Error('这份批量确认单已失效或已执行。');
      if (!Array.isArray(selected) || !selected.length || selected.some((value) => typeof value !== 'string')) {
        throw new Error('至少勾选一张确认单中的原单。');
      }
      const refs = new Set(selected);
      if (refs.size !== selected.length || [...refs].some((value) => !targets.some((target) => target.ref === value))) {
        throw new Error('勾选包含重复或确认单以外的单据。');
      }
      view.phase = 'running';
      changed(ref);
      try {
        for (const [index, target] of targets.entries()) {
          const item = view.items[index]!;
          if (!refs.has(target.ref)) { item.status = 'excluded'; continue; }
          try { Object.assign(item, await backend.approve(target)); }
          catch { Object.assign(item, { status: 'uncertain', message: '回执未确认，请核对钉钉状态后决定如何处理。' }); }
          if (item.status === 'uncertain') uncertain.add(target.identity);
        }
      } finally {
        view.phase = 'finished';
        changed(ref);
      }
      return view;
    },
  };
}
