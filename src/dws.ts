import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { prepareDwsRuntime } from './dws-runtime.js';
import { reauthorizationRequired } from './dingtalk-read-status.js';

const execute = promisify(execFile);

export type DingTalkProfile = { profile: string; userName: string; corpName: string };
export type LoginState = {
  type: 'idle' | 'waiting' | 'ready' | 'failed' | 'mismatch';
  authorizationUrl?: string;
  message?: string;
  profile?: DingTalkProfile;
  authorizedProfile?: DingTalkProfile;
};
const profileId = /^[A-Za-z0-9_-]{1,160}:[A-Za-z0-9_-]{1,160}$/;
type ApprovalListOptions = { profile?: string; status?: 'RUNNING' | 'COMPLETED'; finishedFrom?: string; unread?: boolean;
  createdFrom?: string; processCode?: string; originatorId?: string };
export class TemporaryDingTalkReadError extends Error {}

function responseProfile(response: Record<string, unknown>): DingTalkProfile | undefined {
  const profile = `${response.corp_id}:${response.user_id}`;
  if (typeof response.corp_id !== 'string' || typeof response.user_id !== 'string' || !profileId.test(profile)) return;
  return { profile, userName: String(response.user_name ?? ''), corpName: String(response.corp_name ?? '') };
}

function errorDetail(response: Record<string, unknown> | undefined) {
  const error = object(response?.error);
  return [error?.code, error?.message, response?.errorCode, response?.errorMessage, response?.errorMsg, response?.message]
    .filter((value) => typeof value === 'string' || typeof value === 'number').join(' ');
}

function expiredAuthorization(detail: string) {
  return /invalidParameter\.authCode\.notFound|旧版登录态已无法由当前认证服务刷新/i.test(detail);
}

function temporaryRead(detail: string) {
  return /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|deadline exceeded|(?:request|network|connection) (?:timed out|timeout|reset|temporarily unavailable)|HTTP(?: status)?[ :=]+50[234]|连接超时|读取超时|暂时不可用/i.test(detail);
}

export class DingTalkReader {
  private env?: NodeJS.ProcessEnv;
  private login?: ChildProcess;
  private state: LoginState = { type: 'idle' };

  constructor(private readonly directory: string, private readonly serverBinary?: string) {}

  get authorizing(): boolean { return this.state.type === 'waiting'; }
  get requiresAccountChoice(): boolean { return this.state.type === 'mismatch'; }

  async initialize(): Promise<NodeJS.ProcessEnv> {
    if (this.env) return this.env;
    const config = join(this.directory, 'config');
    const keychain = join(this.directory, 'keychain');
    const cache = join(this.directory, 'cache');
    const dirs = [config, keychain, cache];
    await Promise.all(dirs.map((path) => mkdir(path, { recursive: true, mode: 0o700 })));
    const ambient = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('DWS_')));
    this.env = {
      ...ambient,
      DWS_CONFIG_DIR: config,
      DWS_KEYCHAIN_DIR: keychain,
      DWS_CACHE_DIR: cache,
      DWS_DISABLE_KEYCHAIN: '1',
      DWS_NO_SKILLS: '1',
      DWS_LANG: 'zh',
    };
    return this.env;
  }

  async runtime(): Promise<string> {
    return this.serverBinary ?? prepareDwsRuntime(this.directory);
  }

  protected async json(args: string[], write = false, handledResponse?: (response: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
    const env = await this.initialize();
    const binary = await this.runtime();
    const { stdout } = await execute(binary, [...args, '--format', 'json'], {
      env,
      windowsHide: true,
      cwd: this.directory,
      timeout: 45_000,
      maxBuffer: 4 * 1024 * 1024,
    }).catch((error: unknown) => {
      const failure = error as { stdout?: string; stderr?: string; killed?: boolean; code?: string };
      const response = parse(failure.stdout ?? '') ?? parse(failure.stderr ?? '');
      const nested = object(response?.error);
      const serviceCode = typeof nested?.message === 'string'
        ? nested.message.match(/"errorCode"\s*:\s*(\d+)/)?.[1]
        : undefined;
      const code = [serviceCode, nested?.subtype, nested?.type, response?.code]
        .find((value): value is string => typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,64}$/.test(value));
      if (response && handledResponse?.(response)) return { stdout: JSON.stringify(response) };
      if (write) throw new Error('钉钉写入回执未确认' + (code ? '（' + code + '）' : '') + '。请先在钉钉核对，避免重复提交。');
      const detail = errorDetail(response);
      if (expiredAuthorization(detail)) throw new Error(reauthorizationRequired);
      if (failure.killed || temporaryRead([failure.code, detail].join(' '))) {
        throw new TemporaryDingTalkReadError('钉钉暂时无法连接，请稍后重试。');
      }
      throw new Error('钉钉读取失败' + (code ? '（' + code + '）' : '') + '。请稍后重试。');
    });

    const response = parse(stdout);
    if (!response || (!handledResponse?.(response) && (response.ok === false || response.success === false))) {
      const detail = errorDetail(response);
      if (!write && expiredAuthorization(detail)) throw new Error(reauthorizationRequired);
      if (!write && temporaryRead(detail)) throw new TemporaryDingTalkReadError('钉钉暂时无法连接，请稍后重试。');
      throw new Error(write
        ? '钉钉没有返回成功回执。请核对单据状态后再决定是否重试。'
        : '钉钉未返回有效的查询结果，请刷新重试。');
    }
    return response;
  }

  async connection(): Promise<LoginState> {
    if (this.state.type !== 'idle' && this.state.type !== 'ready') return { ...this.state };
    const status = await this.account();
    const profile = responseProfile(status);
    return status.authenticated === true && profile ? { type: 'ready', profile } : { type: 'idle' };
  }

  async profiles(): Promise<DingTalkProfile[]> {
    const { profiles } = await this.json(['profile', 'list']);
    if (!Array.isArray(profiles)) throw new Error('钉钉没有返回本机授权账号。');
    return profiles.flatMap((entry) => {
      const row = object(entry);
      return row && typeof row.profile === 'string' && profileId.test(row.profile)
        ? [{ profile: row.profile, userName: String(row.userName ?? ''), corpName: String(row.corpName ?? '') }]
        : [];
    });
  }

  async switchProfile(profile: string): Promise<LoginState> {
    if (!(await this.profiles()).some((entry) => entry.profile === profile)) throw new Error('请选择本机已授权的钉钉账号。');
    await this.json(['profile', 'switch', profile]);
    this.state = { type: 'idle' };
    const state = await this.connection();
    if (state.type !== 'ready' || state.profile?.profile !== profile) throw new Error('钉钉账号未切换，请重新授权后重试。');
    return state;
  }

  private async verifyLogin(output: string, expected?: DingTalkProfile): Promise<LoginState> {
    const start = output.lastIndexOf('\n{');
    const response = parse(output.trim()) ?? (start < 0 ? undefined : parse(output.slice(start).trim()));
    const authorizedProfile = response?.success === true && response.token_valid === true ? responseProfile(response) : undefined;
    if (!authorizedProfile) return { type: 'failed', profile: expected, message: '钉钉未返回可核对的授权结果，请重新获取授权链接。' };
    if (expected && expected.profile !== authorizedProfile.profile) {
      return { type: 'mismatch', profile: expected, authorizedProfile };
    }
    const saved = await this.account();
    const selected = responseProfile(saved);
    if (!expected && selected && selected.profile !== authorizedProfile.profile) {
      return { type: 'mismatch', profile: selected, authorizedProfile };
    }
    if (saved.authenticated === true && saved.token_valid === true && selected?.profile === authorizedProfile.profile) {
      return { type: 'ready', profile: selected };
    }
    return { type: 'failed', profile: expected, message: '钉钉返回了授权结果，但本机未能核对新凭证。请重新获取授权链接。' };
  }

  async authorize(onFinished?: () => void, profile?: DingTalkProfile): Promise<LoginState> {
    const env = await this.initialize();
    const binary = await this.runtime();
    if (this.login) return { ...this.state };
    const process = spawn(binary, ['auth', 'login', '--device', '--no-browser', '--format', 'json',
      ...(profile ? ['--profile', profile.profile] : [])], {
      env, cwd: this.directory, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    this.login = process;
    this.state = { type: 'waiting', profile };
    let output = '';
    let receipt = '';
    let launchFailed = false;
    const track = (chunk: string): void => {
      output = (output + chunk).slice(-8192);
      const url = output.match(/https:\/\/login\.dingtalk\.com\/oauth2\/device\/verify\.htm\?[^\s\x1b]+/g)
        ?.find((candidate) => new URL(candidate).searchParams.has('user_code'));
      if (url) this.state = { type: 'waiting', authorizationUrl: url, profile };
    };
    process.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      receipt = (receipt + chunk).slice(-8192);
      track(chunk);
    });
    process.stderr.setEncoding('utf8').on('data', track);
    process.once('error', () => { launchFailed = true; });
    process.once('close', (code) => {
      const failed: LoginState = { type: 'failed', profile, message: launchFailed
        ? '无法启动钉钉授权。' : '钉钉授权未完成，请重新获取授权链接。' };
      const result = code === 0 ? this.verifyLogin(receipt, profile).catch(() => ({
        type: 'failed' as const, profile, message: '钉钉授权结果暂时无法核对，请重试。',
      })) : Promise.resolve(failed);
      void result.then((state) => {
        this.login = undefined;
        this.state = state;
        onFinished?.();
      });
    });
    return { ...this.state };
  }

  account(): Promise<Record<string, unknown>> {
    return this.json(['auth', 'status', '--readonly']);
  }

  // 只允许已核对的蓝凌只读操作。命令名和实例参数都不从助手透传。
  async performance(profile: string, request: { type: 'periods' } |
    { type: 'targets' | 'scores'; queryId: string; checkRsId: string }) {
    const tool = { periods: 'perf_query_check_periods', targets: 'perf_query_check_targets',
      scores: 'perf_query_check_scores' }[request.type];
    const params = request.type === 'periods' ? {} : { queryId: request.queryId, checkRsId: request.checkRsId };
    const response = await this.json(['mcp', 'published', 'invoke', '10311', tool,
      '--params', JSON.stringify(params), '--profile', profile, '--yes']);
    const result = object(response.result);
    const body = object(object(result?.structuredContent)?.Body);
    const data = object(body?.data);
    if (response.mcpId !== '10311' || response.tool !== tool || result?.isError !== false || body?.code !== 0 || !data ||
      (request.type !== 'periods' && (data.queryId !== request.queryId || data.checkRsId !== request.checkRsId))) {
      throw new Error('无法核实蓝凌绩效返回的考核内容。');
    }
    return data;
  }

  pendingTodos(profile: string, role: 'executor' | 'creator' = 'executor') {
    return this.json(['todo', '+get-my-tasks', '--status', 'false', '--role-types', role,
      '--all', '--max-pages', '40', '--profile', profile]);
  }

  async deleteTodo(profile: string, taskId: string) {
    const denied = (reply: Record<string, unknown>) =>
      /无权|没有权限|权限不足|不允许删除|forbidden|access[._ ]?denied|permission[._ ]?denied/i.test(errorDetail(reply));
    const reply = await this.json(['todo', 'task', 'delete', '--task-id', taskId, '--yes', '--profile', profile], true, denied);
    if (denied(reply)) return 'denied';
    if (reply.success !== true || reply.result === false || object(reply.result)?.success === false ||
        reply.ok === false || reply.data === false || reply._mock || reply.dry_run) return 'unknown';
    return 'accepted';
  }

  todoDetail(profile: string, taskId: string) {
    return this.json(['todo', 'task', 'get', '--task-id', taskId, '--profile', profile]);
  }

  async list(source: 'list-pending' | 'list-submitted' | 'list-cc' | 'list-executed', query: string, page: number,
    until?: string, options: ApprovalListOptions = {}): Promise<Record<string, unknown>> {
    const args = ['oa', 'approval', source, '--limit', '20', '--page', String(page),
      ...(query ? ['--query', query] : []), ...(until ? ['--create-time-to', until] : []),
      ...(options.profile ? ['--profile', options.profile] : []),
      ...(options.status ? ['--process-instance-status', options.status] : []),
      ...(options.finishedFrom ? ['--finish-time-from', options.finishedFrom] : []),
      ...(options.createdFrom ? ['--create-time-from', options.createdFrom] : []),
      ...(options.processCode ? ['--process-code', options.processCode] : []),
      ...(options.originatorId ? ['--originator-user-id', options.originatorId] : []),
      ...(options.unread ? ['--unread-only'] : [])];
    try {
      return await this.json(args);
    } catch (error) {
      if (!(error instanceof TemporaryDingTalkReadError)) throw error;
      await delay(650);
      return this.json(args);
    }
  }

  detail(id: string, profile?: string): Promise<Record<string, unknown>> {
    return this.json(['oa', 'approval', 'detail', '--instance-id', id, ...(profile ? ['--profile', profile] : [])]);
  }

  operationRecords(profile: string, id: string) {
    return this.json(['oa', 'approval', 'records', '--instance-id', id, '--profile', profile]);
  }

  approvalTemplate(profile: string, code: string): Promise<Record<string, unknown>> {
    return this.json(['oa', 'approval', 'template', 'detail', '--process-code', code, '--profile', profile]);
  }

  contacts(profile: string, ids: string[]): Promise<Record<string, unknown>> {
    return this.json(['contact', 'user', 'get', '--ids', ids.join(','), '--profile', profile]);
  }

  downloadLink(id: string, file: string, profile: string): Promise<Record<string, unknown>> {
    return this.json(['oa', 'approval', 'attachment', 'download-url', '--instance-id', id, '--file-id', file, '--profile', profile]);
  }

  dispose(): void {
    this.login?.kill();
  }
}

export function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function parse(text: string): Record<string, unknown> | undefined {
  try { return object(JSON.parse(text)); } catch { return undefined; }
}
