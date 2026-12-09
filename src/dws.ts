import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { prepareDwsRuntime } from './dws-runtime.js';
import { reauthorizationRequired } from './dingtalk-read-status.js';

const execute = promisify(execFile);

export type DingTalkProfile = { profile: string; userName: string; corpName: string };
export type LoginState = { type: 'idle' | 'waiting' | 'ready' | 'failed'; authorizationUrl?: string; message?: string; profile?: DingTalkProfile };
const profileId = /^[A-Za-z0-9_-]{1,160}:[A-Za-z0-9_-]{1,160}$/;
type ApprovalListOptions = { profile?: string; status?: 'RUNNING' | 'COMPLETED'; finishedFrom?: string; unread?: boolean };
class TemporaryDingTalkReadError extends Error {}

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

  constructor(private readonly directory: string) {}

  get authorizing(): boolean { return this.state.type === 'waiting'; }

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

  protected async json(args: string[], write = false, readDenial?: (response: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
    const env = await this.initialize();
    const binary = await prepareDwsRuntime(this.directory);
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
      if (response && readDenial?.(response)) return { stdout: JSON.stringify(response) };
      if (write) throw new Error('钉钉写入回执未确认' + (code ? '（' + code + '）' : '') + '。请先在钉钉核对，避免重复提交。');
      const detail = errorDetail(response);
      if (expiredAuthorization(detail)) throw new Error(reauthorizationRequired);
      if (failure.killed || temporaryRead([failure.code, detail].join(' '))) {
        throw new TemporaryDingTalkReadError('钉钉暂时无法连接，请稍后重试。');
      }
      throw new Error('钉钉读取失败' + (code ? '（' + code + '）' : '') + '。请稍后重试。');
    });

    const response = parse(stdout);
    if (!response || (!readDenial?.(response) && (response.ok === false || response.success === false))) {
      const detail = errorDetail(response);
      if (!write && expiredAuthorization(detail)) throw new Error(reauthorizationRequired);
      if (!write && temporaryRead(detail)) throw new TemporaryDingTalkReadError('钉钉暂时无法连接，请稍后重试。');
      throw new Error(write
        ? '钉钉没有返回成功回执。请核对单据状态后再决定是否重试。'
        : '钉钉返回读取失败，请核对访问权限。');
    }
    return response;
  }

  async connection(): Promise<LoginState> {
    if (this.state.type === 'waiting') return { ...this.state };
    const status = await this.json(['auth', 'status', '--readonly']);
    const profile = `${status.corp_id}:${status.user_id}`;
    if (status.authenticated === true && profileId.test(profile)) {
      return { type: 'ready', profile: { profile, userName: String(status.user_name ?? ''), corpName: String(status.corp_name ?? '') } };
    }
    if (this.state.type === 'ready') this.state = { type: 'idle' };
    return { ...this.state };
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
    const state = await this.connection();
    if (state.type !== 'ready' || state.profile?.profile !== profile) throw new Error('钉钉账号未切换，请重新授权后重试。');
    return state;
  }

  async authorize(onFinished?: () => void, profile?: string): Promise<LoginState> {
    const env = await this.initialize();
    const binary = await prepareDwsRuntime(this.directory);
    if (this.login) return { ...this.state };
    const process = spawn(binary, ['auth', 'login', '--device', '--no-browser', '--format', 'json',
      ...(profile ? ['--profile', profile] : [])], {
      env, cwd: this.directory, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    this.login = process;
    this.state = { type: 'waiting' };
    let output = '';
    const track = (chunk: string): void => {
      output = (output + chunk).slice(-8192);
      const url = output.match(/https:\/\/login\.dingtalk\.com\/oauth2\/device\/verify\.htm\?[^\s\x1b]+/g)
        ?.find((candidate) => new URL(candidate).searchParams.has('user_code'));
      if (url) this.state = { type: 'waiting', authorizationUrl: url };
    };
    process.stdout.setEncoding('utf8').on('data', track);
    process.stderr.setEncoding('utf8').on('data', track);
    process.once('error', () => { this.state = { type: 'failed', message: '无法启动钉钉授权。' }; });
    process.once('close', (code) => {
      this.login = undefined;
      this.state = code === 0 ? { type: 'ready' } : {
        type: 'failed', message: '钉钉授权未完成，请确认组织允许 DWS 访问后重试。',
      };
      onFinished?.();
    });
    return { ...this.state };
  }

  account(): Promise<Record<string, unknown>> {
    return this.json(['auth', 'status', '--readonly']);
  }

  async list(source: 'list-pending' | 'list-submitted' | 'list-cc' | 'list-executed', query: string, page: number,
    until?: string, options: ApprovalListOptions = {}): Promise<Record<string, unknown>> {
    const args = ['oa', 'approval', source, '--limit', '20', '--page', String(page),
      ...(query ? ['--query', query] : []), ...(until ? ['--create-time-to', until] : []),
      ...(options.profile ? ['--profile', options.profile] : []),
      ...(options.status ? ['--process-instance-status', options.status] : []),
      ...(options.finishedFrom ? ['--finish-time-from', options.finishedFrom] : []),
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

  approvalTemplate(profile: string, code: string): Promise<Record<string, unknown>> {
    return this.json(['oa', 'approval', 'template', 'detail', '--process-code', code, '--profile', profile]);
  }

  contacts(profile: string, ids: string[]): Promise<Record<string, unknown>> {
    return this.json(['contact', 'user', 'get', '--ids', ids.join(','), '--profile', profile]);
  }

  downloadLink(id: string, file: string): Promise<Record<string, unknown>> {
    return this.json(['oa', 'approval', 'attachment', 'download-url', '--instance-id', id, '--file-id', file]);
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
