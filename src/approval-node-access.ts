import type { PluginSecrets } from '@work-studio/sdk';
import type { WorkflowTask } from './approval-overview.js';
import { object } from './dws.js';

const endpoint = 'https://titan-token.simbalink.cn/workstudio/approval-nodes/';
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

export type WorkflowBinding = { type: 'idle' | 'waiting' | 'ready' | 'failed'; authorizationUrl?: string; message?: string };

export class WorkflowAccess {
  constructor(private readonly secrets: PluginSecrets) {}

  private key(profile: string) { return 'approval-node-session:' + profile; }

  private async token(profile: string) {
    const value = await this.secrets?.get(this.key(profile));
    return value && tokenPattern.test(value) ? value : undefined;
  }

  private request(path: string, token?: string, data?: unknown) {
    return fetch(new URL(path, endpoint), {
      method: data ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(data ? 12_000 : 20_000),
      headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(data ? { 'Content-Type': 'application/json' } : {}) },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
  }

  private async forget(profile: string, token: string) {
    if (await this.token(profile) === token) await this.secrets.set(this.key(profile), null);
  }

  async status(profile: string): Promise<WorkflowBinding> {
    const token = await this.token(profile);
    if (!token) return { type: 'idle' };
    const result = await this.request('session', token);
    if (result.status === 401) { await this.forget(profile, token); return { type: 'idle' }; }
    if (!result.ok) throw new Error('暂时无法确认实时节点授权。');
    const state = object(await result.json());
    if (state?.type === 'failed') {
      await this.forget(profile, token);
      return { type: 'failed', message: state.reason === 'account-mismatch'
        ? '扫码账号或组织与 WorkStudio 当前选择不一致。' : '钉钉未返回有效授权，请重新扫码。' };
    }
    if (state?.profile !== profile) { await this.forget(profile, token); return { type: 'failed' }; }
    if (state.type === 'ready') return { type: 'ready' };
    if (state.type !== 'waiting') throw new Error('暂时无法确认实时节点授权。');
    const url = typeof state.authorizationUrl === 'string' ? new URL(state.authorizationUrl) : undefined;
    const authorizationUrl = url?.origin === 'https://login.dingtalk.com' && url.pathname === '/oauth2/device/verify.htm'
      && !url.username && !url.password && url.searchParams.has('user_code') ? url.toString() : undefined;
    return { type: 'waiting', authorizationUrl };
  }

  async bind(profile: string): Promise<WorkflowBinding> {
    if (!this.secrets?.availability().available) throw new Error('本机安全存储不可用，暂时无法保存实时节点授权。');
    const state = await this.status(profile);
    if (state.type === 'ready' || state.type === 'waiting') return state;
    const response = await this.request('sessions', undefined, { profile });
    if (response.status === 403) throw new Error('当前钉钉组织未开通实时节点。');
    if (response.status === 429) throw new Error('钉钉授权较繁忙，请稍后重试。');
    if (response.status !== 202) throw new Error('暂时无法发起实时节点授权，请重试。');
    const token = object(await response.json())?.token;
    if (typeof token !== 'string' || !tokenPattern.test(token)) throw new Error('未收到有效的授权会话。');
    await this.secrets.set(this.key(profile), token);
    return this.status(profile);
  }

  async tasks(profile: string, instance: string): Promise<WorkflowTask[]> {
    const token = await this.token(profile);
    if (!token) return [];
    const response = await this.request('tasks/' + encodeURIComponent(instance), token);
    if (response.status === 401) await this.forget(profile, token);
    if (!response.ok) return [];
    const tasks = object(await response.json())?.tasks;
    if (!Array.isArray(tasks)) return [];
    return tasks.flatMap((raw) => {
      const row = object(raw);
      if (!row || typeof row.taskId !== 'string' || typeof row.userId !== 'string') return [];
      return [{ taskId: row.taskId, userId: row.userId, activityId: typeof row.activityId === 'string' ? row.activityId : undefined,
        beganAt: typeof row.beganAt === 'number' && Number.isFinite(row.beganAt) ? row.beganAt : undefined }];
    });
  }
}
