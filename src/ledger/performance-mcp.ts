import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { object } from '../dws.js';

const host = 'https://mcp.dingteam.com';
const resource = host + '/endpoint/perf';
const random = () => randomBytes(32).toString('base64url');
const unavailable = '蓝凌接口暂时无法核验指标，请稍后重试或打开钉钉原单。';
const expired = '蓝凌连接已失效，请重新连接。';
const mismatch = '蓝凌账号或企业与当前钉钉不符，请在无痕窗口使用同一账号和企业授权。';
const request = (url: string, init: RequestInit) =>
  fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(12_000) });

async function responseData(response: Response, id: number) {
  const reader = response.body?.getReader();
  if (!reader) throw Error(unavailable);
  const stream = response.headers.get('content-type')?.includes('event-stream');
  const decoder = new TextDecoder();
  let buffer = '';
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      size += value?.length ?? 0;
      if (size > 4_000_000) throw Error(unavailable);
      buffer += decoder.decode(value, { stream: !done });
      const lines = stream ? buffer.split('\n') : [buffer];
      buffer = done ? '' : lines.pop()!;
      for (const line of lines) {
        if (stream && !line.startsWith('data:')) continue;
        const data = object(JSON.parse(stream ? line.slice(5) : line));
        if (data?.id === id && !data.error && object(data.result)) return object(data.result)!;
      }
      if (done) throw Error(unavailable);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

type Tool = 'org_get_current_user_profile' | 'perf_target_list' | 'perf_target_detail';
type Grant = { client: string; access: string; refresh?: string; version?: string; session?: string };

async function revoke(grant: Grant) {
  await Promise.allSettled(
    [
      ['refresh_token', grant.refresh],
      ['access_token', grant.access],
    ].map(async ([hint, token]) => {
      if (token)
        await request(host + '/oauth/revoke', {
          method: 'POST',
          body: new URLSearchParams({ client_id: grant.client, token, token_type_hint: hint! }),
        });
    }),
  );
}

// 每个钉钉连接独享一个会话。令牌只留在主进程内存，不续期，不交给页面或助手。
export class PerformanceConnection {
  private grant?: Grant;
  private server?: Server;
  private timer?: NodeJS.Timeout;
  private sequence = 0;
  private message = '';
  private ready = false;

  constructor(
    private profile: string,
    private active: () => boolean,
    private onClose: () => void,
  ) {}

  status() {
    return { connected: this.ready, waiting: !!this.server, message: this.message };
  }

  async close(message = '') {
    const previous = this.grant;
    this.ready = false;
    this.message = message;
    clearTimeout(this.timer);
    this.server?.close();
    this.server = undefined;
    this.grant = undefined;
    if (previous || message) this.onClose();
    if (previous) await revoke(previous);
  }

  async begin() {
    if (this.server || this.grant || !this.active()) throw Error('已连接或正在授权，请先断开后再试。');
    const state = random();
    const verifier = random();
    const start = '/start/' + random();
    const server = (this.server = createServer());
    const current = () => this.active() && this.server === server;
    this.message = '';
    this.timer = setTimeout(() => void this.close('蓝凌授权已超时，请重试。'), 5 * 60_000);
    try {
      await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string' || !current()) throw Error();
      const origin = 'http://127.0.0.1:' + address.port;
      const callback = origin + '/callback';
      const registration = await request(host + '/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'WorkDingTalk 智能考核',
          redirect_uris: [callback],
          scope: 'mcp',
          grant_types: ['authorization_code'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
      });
      const reg = await registration.json();
      if (
        !current() ||
        !registration.ok ||
        typeof reg.client_id !== 'string' ||
        !reg.client_id ||
        reg.token_endpoint_auth_method !== 'none'
      )
        throw Error();
      const client = reg.client_id;
      const authorize =
        host +
        '/oauth/authorize?' +
        new URLSearchParams({
          client_id: client,
          redirect_uri: callback,
          scope: 'mcp',
          resource,
          response_type: 'code',
          state,
          code_challenge_method: 'S256',
          code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        });
      let consumed = false;
      server.on('request', async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        if (!current() || consumed || req.method !== 'GET' || 'http://' + req.headers.host !== origin) {
          res.writeHead(403).end();
          return;
        }
        if (req.url === start) {
          res.writeHead(302, { Location: authorize }).end();
          return;
        }
        const params = new URLSearchParams(req.url?.slice('/callback?'.length));
        if (
          !req.url?.startsWith('/callback?') ||
          params.getAll('state').length !== 1 ||
          params.get('state') !== state
        ) {
          res.writeHead(400).end('授权链接无效。');
          return;
        }
        consumed = true;
        try {
          const code = params.get('code');
          if (!code || params.getAll('code').length !== 1 || params.has('error')) throw Error();
          const exchange = await request(host + '/oauth/token', {
            method: 'POST',
            body: new URLSearchParams({
              client_id: client,
              redirect_uri: callback,
              grant_type: 'authorization_code',
              code,
              code_verifier: verifier,
              resource,
            }),
          });
          const token = await exchange.json();
          if (!exchange.ok || typeof token.access_token !== 'string' || !token.access_token) throw Error();
          const grant: Grant = { client, access: token.access_token, refresh: token.refresh_token };
          if (!current()) {
            void revoke(grant);
            throw Error();
          }
          this.grant = grant;
          const init = await this.rpc(grant, 'initialize', {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'WorkDingTalk', version: '1.0' },
          });
          if (typeof init.protocolVersion !== 'string' || !object(init.capabilities)?.tools) throw Error();
          grant.version = init.protocolVersion;
          await this.rpc(grant, 'notifications/initialized', {});
          await this.verify(grant);
          if (!current()) throw Error();
          this.ready = true;
          clearTimeout(this.timer);
          this.timer = setTimeout(
            () => void this.close(expired),
            1000 * Math.min(3600, Number(token.expires_in) || 3600),
          );
          this.server = undefined;
          server.close();
          res.end('账号和企业已核对。请返回智能考核，点击“已授权，重新读取”。');
        } catch (error) {
          const message =
            error instanceof Error && error.message === mismatch
              ? mismatch
              : '未能完成蓝凌授权，请返回插件重试。';
          if (current()) void this.close(message);
          res.end(message);
        }
      });
      return { url: origin + start };
    } catch {
      if (this.server === server) void this.close();
      throw Error('无法启动蓝凌授权，请稍后重试。');
    }
  }

  private async rpc(grant: Grant, method: string, params: object): Promise<Record<string, unknown>> {
    if (!this.active() || this.grant !== grant) throw Error(expired);
    const headers = new Headers({
      Authorization: 'Bearer ' + grant.access,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    });
    if (grant.version) headers.set('MCP-Protocol-Version', grant.version);
    if (grant.session) headers.set('MCP-Session-Id', grant.session);
    const id = method.startsWith('notifications/') ? undefined : ++this.sequence;
    const response = await request(resource, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', method, params, id }),
    });
    if (response.status === 401 && this.grant === grant) {
      void this.close(expired);
      throw Error(expired);
    }
    if (!response.ok) throw Error(unavailable);
    grant.session = response.headers.get('mcp-session-id') ?? grant.session;
    if (!id) {
      await response.body?.cancel();
      return {};
    }
    const data = await responseData(response, id);
    if (!this.active() || this.grant !== grant) throw Error(expired);
    return data;
  }

  private async call(grant: Grant, name: Tool, args: object) {
    try {
      const result = await this.rpc(grant, 'tools/call', { name, arguments: args });
      if (result.isError) throw Error();
      const raw =
        result.structuredContent ?? JSON.parse(Array.isArray(result.content) && result.content[0]?.text);
      const body = object(raw?.Body ?? raw);
      if (!body || (body.code != null && Number(body.code) !== 0)) throw Error();
      const data = object(body.data ?? body);
      if (!data) throw Error();
      return data;
    } catch {
      throw Error(this.grant === grant ? unavailable : expired);
    }
  }

  private async verify(grant: Grant) {
    const identity = await this.call(grant, 'org_get_current_user_profile', {});
    const [corp, user] = this.profile.split(':');
    if (object(identity.organization)?.corpId !== corp || object(identity.user)?.userId !== user)
      throw Error(mismatch);
  }

  async reader() {
    const grant = this.grant;
    if (!grant || !this.ready) throw Error(expired);
    try {
      await this.verify(grant);
    } catch (error) {
      if (this.grant === grant && error instanceof Error && error.message === mismatch) void this.close(mismatch);
      throw error;
    }
    return {
      list: (queryId: string, userId: string) => this.call(grant, 'perf_target_list', { queryId, userId }),
      detail: (targetId: string) => this.call(grant, 'perf_target_detail', { targetId }),
      active: () => this.active() && this.grant === grant && this.ready,
    };
  }
}
