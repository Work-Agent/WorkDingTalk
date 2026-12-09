import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { DingTalkReader, object } from './dws.js';
import { readEmployeeApproval } from './live-data.js';
import { approvalReadDenied, needsDingTalkReauthorization } from './dingtalk-read-status.js';

const idPattern = /^[A-Za-z0-9_-]{1,160}$/;
const sessionKey = /^[A-Za-z0-9_-]{43}$/;
const day = 86_400_000;
const idleLifetime = 30 * day;
const scanLifetime = 6 * 60_000;
const api = 'https://api.dingtalk.com/v1.0/';
type App = { appKey: string; appSecret: string };
type WorkflowTask = { taskId: string; userId: string; activityId?: string; beganAt?: number };
type Session = { profile: string; expiresAt: number };
type Scan = { client: DingTalkReader; profile: string; expiresAt: number };

function reply(res: ServerResponse, code: number, data: unknown) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function body(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') return;
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    if (data.length > 2048) return;
  }
  try { return object(JSON.parse(data)); } catch { return; }
}

function tokenDigest(req: IncomingMessage) {
  const token = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/)?.[1];
  if (token && sessionKey.test(token)) return createHash('sha256').update(token).digest('hex');
}

function workflowTasks(value: unknown, instance: string): WorkflowTask[] {
  const result = object(object(value)?.result);
  if (result?.status !== 'RUNNING' || !Array.isArray(result.tasks)) return [];
  return result.tasks.flatMap((raw) => {
    const row = object(raw);
    if (!row || row.status !== 'RUNNING' || (row.processInstanceId && row.processInstanceId !== instance)) return [];
    const taskId = typeof row.taskId === 'number' && Number.isSafeInteger(row.taskId) ? String(row.taskId) : row.taskId;
    const { userId, activityId, createTime } = row;
    if (typeof taskId !== 'string' || !idPattern.test(taskId) || typeof userId !== 'string' || !idPattern.test(userId)) return [];
    const beganAt = typeof createTime === 'string' && /T.*(?:Z|[+-]\d\d:\d\d)$/.test(createTime) ? Date.parse(createTime) : NaN;
    return [{ taskId, userId, ...(typeof activityId === 'string' && idPattern.test(activityId) ? { activityId } : {}),
      ...(Number.isFinite(beganAt) && beganAt > 0 && beganAt <= Date.now() ? { beganAt } : {}) }];
  });
}

function workflowReader(app: App) {
  let token: Promise<string> | undefined;
  let expiresAt = 0;
  async function acquire() {
    if (token && expiresAt > Date.now()) return token;
    expiresAt = Date.now() + 20_000;
    token = (async () => {
      const response = await fetch(api + 'oauth2/accessToken', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(app),
        redirect: 'error', signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error('DingTalk app authentication failed');
      const payload = object(await response.json());
      const seconds = payload?.expireIn;
      if (typeof payload?.accessToken !== 'string' || typeof seconds !== 'number' || seconds <= 60) {
        throw new Error('Invalid DingTalk app token receipt');
      }
      expiresAt = Date.now() + (seconds - 60) * 1000;
      return payload.accessToken;
    })().catch((error: unknown) => { expiresAt = 0; token = undefined; throw error; });
    return token;
  }

  return async (instance: string) => {
    const url = new URL(api + 'workflow/processInstances');
    url.searchParams.set('processInstanceId', instance);
    const response = await fetch(url, { headers: { 'x-acs-dingtalk-access-token': await acquire() },
      redirect: 'error', signal: AbortSignal.timeout(8000) });
    if (!response.ok) {
      if (response.status === 401) expiresAt = 0;
      throw new Error('DingTalk workflow read failed');
    }
    return workflowTasks(await response.json(), instance);
  };
}

export function approvalNodeServer({ directory, binary, corpId, app }: { directory: string; binary: string; corpId: string; app: App }) {
  const scans = new Map<string, Scan>();
  const failed = new Map<string, { until: number; reason: 'account-mismatch' | 'not-verified' }>();
  const ipAttempts = new Map<string, { count: number; until: number }>();
  const activeReads = new Map<string, number>();
  const readTasks = workflowReader(app);
  const path = (key: string) => join(directory, key);
  const marker = (key: string) => join(path(key), 'session.json');
  let reading = 0;

  async function session(key: string): Promise<Session | undefined> {
    try {
      const file = marker(key);
      const [text, info] = await Promise.all([readFile(file, 'utf8'), stat(file)]);
      const value = object(JSON.parse(text));
      const expiresAt = info.mtimeMs + idleLifetime;
      if (typeof value?.profile === 'string' && expiresAt > Date.now()) {
        return { profile: value.profile, expiresAt };
      }
    } catch { /* unauthenticated or expired session */ }
  }

  async function remove(key: string) {
    scans.get(key)?.client.dispose();
    scans.delete(key);
    await rm(path(key), { recursive: true, force: true });
  }

  async function finish(key: string, scan: Scan) {
    let reason: 'account-mismatch' | 'not-verified' = 'not-verified';
    try {
      const receipt = await scan.client.connection();
      if (scans.get(key) !== scan) return;
      if (receipt.type === 'mismatch' || (receipt.type === 'ready' && receipt.profile?.profile !== scan.profile)) {
        reason = 'account-mismatch';
      }
      if (receipt.type === 'ready' && receipt.profile?.profile === scan.profile && Date.now() < scan.expiresAt) {
        await writeFile(marker(key), JSON.stringify({ profile: scan.profile }), { mode: 0o600, flag: 'wx' });
        scans.delete(key);
        return;
      }
    } catch { /* invalid or expired authorization */ }
    failed.set(key, { until: Date.now() + scanLifetime, reason });
    await remove(key);
  }

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, scan] of scans) if (scan.expiresAt < now) void remove(key).catch(() => {});
    for (const [key, result] of failed) if (result.until < now) failed.delete(key);
    for (const [ip, value] of ipAttempts) if (value.until < now) ipAttempts.delete(ip);
    void readdir(directory).then(async (entries) => {
      for (const key of entries) {
        if (/^[a-f0-9]{64}$/.test(key) && !scans.has(key) && !activeReads.has(key) && !await session(key)) await remove(key);
      }
    }).catch(() => {});
  }, 60_000);
  cleanup.unref();

  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/health') return reply(res, 200, { ok: true });
      if (req.method === 'POST' && req.url === '/sessions') {
        const profile = (await body(req))?.profile;
        if (typeof profile !== 'string' || !profile.startsWith(corpId + ':') || !idPattern.test(profile.slice(corpId.length + 1))) {
          return reply(res, 403, {});
        }
        const ip = String(req.headers['x-workstudio-client'] ?? req.socket.remoteAddress);
        const attempt = ipAttempts.get(ip);
        const now = Date.now();
        if (scans.size >= 12 || (attempt && attempt.until > now && attempt.count >= 4)) return reply(res, 429, {});
        ipAttempts.set(ip, attempt && attempt.until > now ? { ...attempt, count: attempt.count + 1 } : { count: 1, until: now + 60_000 });
        const token = randomBytes(32).toString('base64url');
        const key = createHash('sha256').update(token).digest('hex');
        const client = new DingTalkReader(path(key), binary);
        const scan = { client, profile, expiresAt: now + scanLifetime };
        scans.set(key, scan);
        try {
          await mkdir(path(key), { mode: 0o700 });
          await client.authorize(() => { void finish(key, scan).catch(() => {}); });
          return reply(res, 202, { token });
        } catch (error) {
          await remove(key);
          throw error;
        }
      }

      const key = tokenDigest(req);
      if (!key) return reply(res, 401, {});
      const bound = await session(key);
      if (req.method === 'GET' && req.url === '/session') {
        if (bound) return reply(res, 200, { type: 'ready', profile: bound.profile });
        const scan = scans.get(key);
        if (scan) {
          const login = await scan.client.connection();
          return reply(res, 200, { type: 'waiting', profile: scan.profile, authorizationUrl: login.authorizationUrl });
        }
        const failure = failed.get(key);
        if (failure) return reply(res, 200, { type: 'failed', reason: failure.reason });
        return reply(res, 401, {});
      }
      if (req.method === 'DELETE' && req.url === '/session') {
        if (activeReads.has(key)) return reply(res, 409, {});
        await remove(key);
        return reply(res, 200, {});
      }
      const instance = req.url?.match(/^\/tasks\/([A-Za-z0-9_-]{1,160})$/)?.[1];
      if (req.method !== 'GET' || !instance) return reply(res, 404, {});
      if (!bound) return reply(res, 401, {});
      const concurrent = activeReads.get(key) ?? 0;
      if (reading >= 24 || concurrent >= 12) return reply(res, 429, {});
      reading++;
      activeReads.set(key, concurrent + 1);
      try {
        const client = new DingTalkReader(path(key), binary);
        const account = await client.account();
        if (account.authenticated !== true || `${account.corp_id}:${account.user_id}` !== bound.profile) return reply(res, 401, {});
        await readEmployeeApproval(client, bound.profile, instance);
        const tasks = await readTasks(instance);
        if (bound.expiresAt < Date.now() + idleLifetime - day) {
          const now = new Date();
          await utimes(marker(key), now, now);
        }
        return reply(res, 200, { tasks });
      } catch (error) {
        if (error instanceof Error && error.message === approvalReadDenied) return reply(res, 403, {});
        if (needsDingTalkReauthorization(error)) return reply(res, 401, {});
        return reply(res, 502, {});
      } finally {
        reading--;
        const pendingRead = (activeReads.get(key) ?? 1) - 1;
        if (pendingRead) activeReads.set(key, pendingRead);
        else activeReads.delete(key);
      }
    } catch {
      if (!res.headersSent) reply(res, 503, {});
    }
  });
  server.once('close', () => { clearInterval(cleanup); scans.forEach(({ client }) => client.dispose()); });
  return server;
}

const configuration = process.env.WORKSTUDIO_APPROVAL_STATE;
if (configuration) {
  const { DWS_BINARY, DINGTALK_APPROVAL_CORP_ID: corpId, CREDENTIALS_DIRECTORY, NODE_PORT } = process.env;
  if (!DWS_BINARY || !corpId || !idPattern.test(corpId) || !CREDENTIALS_DIRECTORY) throw new Error('Incomplete service configuration');
  const app = object(JSON.parse(await readFile(join(CREDENTIALS_DIRECTORY, 'app.json'), 'utf8')));
  if (typeof app?.appKey !== 'string' || !app.appKey || typeof app.appSecret !== 'string' || !app.appSecret) throw new Error('Missing app credentials');
  await mkdir(configuration, { recursive: true, mode: 0o700 });
  approvalNodeServer({ directory: configuration, binary: DWS_BINARY, corpId, app: { appKey: app.appKey, appSecret: app.appSecret } })
    .listen(Number(NODE_PORT || 3081), '127.0.0.1');
}
