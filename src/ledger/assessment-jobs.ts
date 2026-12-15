import { randomUUID } from 'node:crypto';
import { entries, textField } from './assessment-score.js';

type Step = { key: string; revision: string; indicator: string; supplement: string; label: string };
type Job = {
  id: string;
  workspaceId: string;
  type: 'draft' | 'explain' | 'rewrite' | 'evaluate';
  steps: Step[];
  index: number;
  expires: number;
  ticket?: string;
  read?: boolean;
  result?: { comment: string; suggestion?: number };
};
const stale = '这次考核请求已取消、过期或已切换，请重新发起。';

// 一个登录会话同时只接受一批。广播不携带人员、分数、评语或主管补充材料。
export class AssessmentJobs {
  private job?: Job;
  private focus = new Map<string, { id: string; label: string; expires: number }>();
  constructor(private emit: (name: string, data: unknown) => void) {}

  // 只有可见的核对页响应快捷操作。广播只含定位符，名称由同工作区助手另取。
  context(input: Record<string, unknown>) {
    const workspaceId = textField(input.workspaceId, 256);
    const id = textField(input.id, 64);
    if (!workspaceId || !id) throw Error(stale);
    const current = this.focus.get(workspaceId);
    if (input.operation === 'show') {
      const label = textField(input.label, 240);
      if (!label) throw Error(stale);
      this.focus.set(workspaceId, { id, label, expires: Date.now() + 20 * 60_000 });
      this.emit('assessmentFocus', { workspaceId, id });
    } else if (input.operation === 'hide') {
      if (current?.id === id) {
        this.focus.delete(workspaceId);
        this.emit('assessmentBlur', { workspaceId, id });
      }
    } else {
      if (current?.id !== id || current.expires <= Date.now()) throw Error(stale);
      if (input.operation === 'get') return { label: current.label };
      if (input.operation !== 'explain' && input.operation !== 'rewrite') throw Error(stale);
      this.emit('assessmentQuery', { workspaceId, id, intent: input.operation });
    }
    return {};
  }

  reset() {
    this.focus.clear();
    this.clear();
  }

  clear() {
    const job = this.job;
    this.job = undefined;
    if (job) this.emit('assessmentStopped', { id: job.id, workspaceId: job.workspaceId });
  }

  request(input: Record<string, unknown>) {
    const workspaceId = textField(input.workspaceId, 256);
    const type = input.intent;
    if (!workspaceId || (type !== 'draft' && type !== 'rewrite' && type !== 'explain' && type !== 'evaluate'))
      throw Error(stale);
    const steps = entries(input.items).map((row) => ({
      key: textField(row.key),
      revision: textField(row.revision),
      indicator: textField(row.indicator),
      label: textField(row.label, 240),
      supplement: textField(row.supplement, type === 'rewrite' ? 4000 : 1000),
    }));
    if (
      !steps.length ||
      new Set(steps.map((s) => s.key)).size !== steps.length ||
      (type !== 'draft' && steps.length !== 1) ||
      steps.some(
        (step) =>
          !/^[a-f0-9]{64}$/.test(step.key) ||
          !/^[a-f0-9]{64}$/.test(step.revision) ||
          (step.indicator && !/^[a-f0-9]{16}$/.test(step.indicator)) ||
          (type === 'evaluate' && (!step.indicator || !step.supplement)) ||
          (type === 'draft' && step.indicator) ||
          (type !== 'evaluate' && type !== 'rewrite' && step.supplement),
      )
    )
      throw Error('请重新选择考核表或指标。');
    if (this.job && this.job.expires > Date.now()) throw Error('已有考核请求，请先完成或停止该批次。');
    this.clear();
    const id = randomUUID();
    this.job = { id, workspaceId, type, steps, index: 0, expires: Date.now() + 20 * 60_000 };
    const notice = { id, workspaceId, type, count: steps.length };
    this.emit('assessmentRequest', notice);
    return notice;
  }

  private current(id: unknown) {
    const job = this.job;
    if (job && job.expires <= Date.now()) this.clear();
    if (!job || this.job !== job || job.id !== id) throw Error(stale);
    return job;
  }

  // 由宿主助手确认后逐人领取，上一张的凭证不能访问下一张。
  step(input: Record<string, unknown>) {
    const job = this.current(input.id);
    if (job.workspaceId !== input.workspaceId) throw Error(stale);
    if (input.operation === 'preview') return { labels: job.steps.map((s) => s.label) };
    if (input.operation === 'stop') {
      this.clear();
      return { stopped: true };
    }
    const step = job.steps[job.index]!;
    if (input.operation === 'next' && !job.ticket && step) {
      job.ticket = randomUUID();
      return { key: step.key, request: job.ticket, type: job.type };
    }
    if (input.operation !== 'finish' || !job.ticket || input.request !== job.ticket) throw Error(stale);
    const completed = !!job.result || (job.type === 'explain' && job.read === true && input.success === true);
    const next = ++job.index;
    const done = next >= job.steps.length;
    this.emit('assessmentProgress', {
      id: job.id,
      workspaceId: job.workspaceId,
      index: next - 1,
      completed,
      done,
    });
    job.ticket = undefined;
    job.read = false;
    if (!done) job.result = undefined;
    if (done && (job.type === 'draft' || !job.result)) this.job = undefined;
    return { completed, done };
  }

  guard(key: string, request: unknown, type?: Job['type']) {
    const job = this.job;
    if (job && job.expires <= Date.now()) this.clear();
    if (!request && !this.job) return;
    const step = job?.steps[job.index];
    if (
      !job ||
      this.job !== job ||
      !request ||
      request !== job.ticket ||
      step?.key !== key ||
      (type && job.type !== type) ||
      job.result
    )
      throw Error(stale);
    return { job, step };
  }

  complete(key: string, request: unknown, comment = '', suggestion?: number) {
    const current = this.guard(key, request);
    if (current) current.job.result = { comment, suggestion };
  }

  proposal(input: Record<string, unknown>) {
    const job = this.current(input.id);
    if (
      job.workspaceId !== input.workspaceId ||
      job.index !== 1 ||
      !job.result ||
      job.type === 'draft' ||
      job.steps[0]?.key !== input.key ||
      job.steps[0]?.revision !== input.revision
    )
      throw Error(stale);
    this.job = undefined;
    return { ...job.result, indicator: job.steps[0]!.indicator };
  }
}
