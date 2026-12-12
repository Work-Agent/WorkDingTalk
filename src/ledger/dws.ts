/**
 * 钉钉本地 CLI（dws）的运行时封装。
 *
 * 授权、事件监听、日程查询都走插件自己的配置目录，不读也不改
 * 其他插件或全局 CLI 的登录态：`DWS_CONFIG_DIR` 指向插件 dataDir 下的
 * `dws/config`，因此第一次使用需要一次设备授权。
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  statSync,
} from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface DwsLog {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface DwsStatus {
  /** 已找到可执行的 dws。 */
  installed: boolean;
  /** 已登录。 */
  authorized: boolean;
  binary: string;
  /** 登录账号展示名，未登录为空。 */
  profile: string;
  message: string;
}

export interface CalendarEvent {
  eventId: string;
  title: string;
  summary: string;
  startAt: string | null;
  endAt: string | null;
}

/** 日程参会人：dws calendar +attendee-list 的字段。 */
export interface MeetingAttendee {
  userId: string;
  name: string;
  status: string;
  self: boolean;
}

export interface LoginHandle {
  stop(): void;
}

export interface ListenerHandlers {
  ready(): void;
  event(raw: Record<string, unknown>): void;
  exit(code: number | null, stderr: string): void;
}

export const DWS_ENV = {
  DWS_DISABLE_KEYCHAIN: '1',
  DWS_LANG: 'zh',
  DWS_NO_SKILLS: '1',
} as const;

function platformKey(): string {
  return `${process.platform}-${process.arch}`;
}

/** Windows 的独立可执行文件带 .exe；其他平台没有后缀。 */
function binaryName(): string {
  return process.platform === 'win32' ? 'dws.exe' : 'dws';
}

export function parseJsonOutput(text: string): unknown {
  const start = text.indexOf('{');
  if (start < 0) return null;
  for (let end = text.length; end > start; end -= 1) {
    const candidate = text.slice(start, end).trim();
    if (!candidate.endsWith('}')) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // 继续向前收缩，直到截到完整 JSON。
    }
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : null;
}

function pickString(
  record: Record<string, unknown> | null,
  keys: string[],
): string {
  if (!record) return '';
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number') return String(value);
  }
  return '';
}

function normTime(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
    return null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1e11 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  const record = asRecord(value);
  if (!record) return null;
  return (
    normTime(record['dateTime']) ??
    normTime(record['date']) ??
    normTime(record['timestamp']) ??
    normTime(record['value']) ??
    null
  );
}

/** 从 +week/agenda 的返回里挑出「有 id、有标题、有开始时间」的日程。 */
export function collectCalendarEvents(payload: unknown): CalendarEvent[] {
  const events: CalendarEvent[] = [];
  const seen = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const record = asRecord(node);
    if (!record) return;
    const id = pickString(record, ['eventId', 'event_id', 'id']);
    const title = pickString(record, ['summary', 'title', 'subject']);
    const start =
      normTime(record['start']) ??
      normTime(record['startTime']) ??
      normTime(record['start_time']);
    if (id && title && start) {
      const status = pickString(record, [
        'state',
        'status',
        'changeType',
      ]).toLowerCase();
      if (!seen.has(id) && !/cancel|delete|remove/.test(status)) {
        seen.add(id);
        events.push({
          eventId: id,
          title,
          summary: pickString(record, ['description', 'summary']).slice(0, 300),
          startAt: start,
          endAt:
            normTime(record['end']) ??
            normTime(record['endTime']) ??
            normTime(record['end_time']),
        });
      }
    }
    for (const value of Object.values(record)) visit(value);
  };
  visit(payload);
  return events.slice(0, 200);
}

export class DwsClient {
  private readonly log: DwsLog;
  private readonly dataDir: string;
  private readonly packageDir: string;
  private readonly pathOverride: string;
  private resolved: string | null = null;

  constructor(options: {
    dataDir: string;
    packageDir: string;
    pathOverride: string;
    log: DwsLog;
  }) {
    this.dataDir = options.dataDir;
    this.packageDir = options.packageDir;
    this.pathOverride = options.pathOverride.trim();
    this.log = options.log;
  }

  private selfCache: {
    userId: string;
    userName: string;
    openId: string;
  } | null = null;

  /** 当前登录账号（userId / 展示名）；读不到返回 null。 */
  selfAccount(): { userId: string; userName: string } | null {
    const result = this.run(['profile', 'list', '-f', 'json'], 20_000);
    const data = asRecord(parseJsonOutput(result.stdout));
    const rows = Array.isArray(data?.['profiles']) ? data['profiles'] : [];
    const records = rows
      .map(asRecord)
      .filter((row): row is Record<string, unknown> => row !== null);
    const current =
      records.find((row) => row['isCurrent'] === true) ?? records[0] ?? null;
    const userId = pickString(current, ['userId']);
    const userName = pickString(current, ['userName', 'nickname', 'nick']);
    return userId ? { userId, userName } : null;
  }

  /** 本人 openDingTalkId：私聊通知的目标；解析失败返回空串。 */
  selfOpenDingTalkId(): string {
    if (this.selfCache) return this.selfCache.openId;
    const account = this.selfAccount();
    if (!account) return '';
    const result = this.run(
      [
        'contact',
        'user',
        'search',
        '--keyword',
        account.userName,
        '-f',
        'json',
      ],
      20_000,
    );
    const data = asRecord(parseJsonOutput(result.stdout));
    const rows = Array.isArray(data?.['result']) ? data['result'] : [];
    const records = rows
      .map(asRecord)
      .filter((row): row is Record<string, unknown> => row !== null);
    const hit =
      records.find((row) => pickString(row, ['userId']) === account.userId) ??
      records.find((row) => pickString(row, ['name']) === account.userName) ??
      null;
    const openId = pickString(hit, ['openDingTalkId']);
    if (openId) {
      this.selfCache = { ...account, openId };
      this.log.info(`[dws] 本人通知目标已解析：${account.userName}`);
    }
    return openId;
  }

  /** 清理上次未正常退出遗留的监听进程；只清本插件数据目录下的。 */
  killStaleListeners(): void {
    if (process.platform === 'win32') {
      // Windows 没有 pkill；按命令行匹配会误杀其他 dws 进程，
      // 这里不清理，监听进程仍由 stop() 正常结束。
      return;
    }
    try {
      spawnSync('pkill', ['-f', `${join(this.dataDir, 'dws')}.*dws event`], {
        stdio: 'ignore',
      });
    } catch {
      // pkill 不存在或没有匹配进程都不影响启动。
    }
  }

  /** 以当前用户身份把 Markdown 消息发到与本人的钉钉单聊。 */
  sendSelf(title: string, content: string): { ok: boolean; error?: string } {
    const openId = this.selfOpenDingTalkId();
    if (!openId) {
      return { ok: false, error: '读不到本人 openDingTalkId，请重新授权钉钉' };
    }
    const result = this.run(
      [
        'chat',
        'message',
        'send',
        '--open-dingtalk-id',
        openId,
        '--title',
        title,
        '--content',
        content,
        '-f',
        'json',
      ],
      30_000,
    );
    const data = asRecord(parseJsonOutput(result.stdout));
    const outcome = pickString(data, ['outcome']);
    if (
      data?.['ok'] === true &&
      (outcome === 'success' || outcome === 'pending')
    ) {
      return { ok: true };
    }
    const errorRecord = asRecord(data?.['error']);
    const error =
      pickString(errorRecord, ['message']) ||
      result.stderr.trim().slice(-300) ||
      `dws 退出码 ${result.code ?? '未知'}`;
    this.log.warn(`[dws] 私聊通知发送失败：${error}`);
    return { ok: false, error };
  }

  /** 读取日程参会人；日程不存在或没有权限时返回空列表。 */
  attendees(eventId: string): {
    ok: boolean;
    list: MeetingAttendee[];
    error?: string;
  } {
    const result = this.run(
      ['calendar', '+attendee-list', '--event', eventId, '-f', 'json'],
      30_000,
    );
    const data = asRecord(parseJsonOutput(result.stdout));
    const payload = asRecord(data?.['data']);
    const rows = Array.isArray(payload?.['attendees'])
      ? payload['attendees']
      : [];
    if (data?.['ok'] !== true) {
      const errorRecord = asRecord(data?.['error']);
      const error =
        pickString(errorRecord, ['message']) ||
        result.stderr.trim().slice(-300) ||
        `dws 退出码 ${result.code ?? '未知'}`;
      return { ok: false, list: [], error };
    }
    const list: MeetingAttendee[] = [];
    for (const row of rows) {
      const record = asRecord(row);
      if (!record) continue;
      const userId = pickString(record, ['userId']);
      if (!userId) continue;
      list.push({
        userId,
        name: pickString(record, ['displayName', 'name', 'nickName']),
        status: pickString(record, ['responseStatus', 'status']),
        self: record['self'] === true,
      });
    }
    return { ok: true, list };
  }

  /** 日程发起人；名称与 self 标记用于排除发起人。 */
  eventOrganizer(eventId: string): {
    name: string;
    userId: string;
    self: boolean;
  } | null {
    const result = this.run(
      ['calendar', '+get', '--event', eventId, '-f', 'json'],
      30_000,
    );
    const data = asRecord(parseJsonOutput(result.stdout));
    const event = asRecord(asRecord(data?.['data'])?.['event']);
    const organizer = asRecord(event?.['organizer']);
    if (!organizer) return null;
    return {
      name: pickString(organizer, ['displayName', 'name', 'nickName']),
      userId: pickString(organizer, ['userId', 'openDingTalkId']),
      self: organizer['self'] === true,
    };
  }

  /**
   * 给指定 userId 建一条钉钉待办：以官方「待办」提醒对方（creator 是当前登录用户）。
   * 返回稳定 taskId；失败时给出错误文案。
   */
  createTodo(
    userId: string,
    title: string,
    dueAt?: string,
  ): { ok: boolean; taskId?: string; error?: string } {
    const args = [
      'todo',
      '+create',
      '--title',
      title,
      '--executors',
      userId,
      '-y',
      '-f',
      'json',
    ];
    if (dueAt) args.splice(6, 0, '--due', dueAt);
    const result = this.run(args, 30_000);
    const data = asRecord(parseJsonOutput(result.stdout));
    const taskId = pickString(asRecord(data?.['data']), ['taskId']);
    const outcome = pickString(data, ['outcome']);
    const accepted =
      data?.['ok'] === true &&
      (outcome === 'success' || outcome === 'pending') &&
      taskId !== '';
    if (accepted) return { ok: true, taskId };
    const errorRecord = asRecord(data?.['error']) ?? asRecord(data?.['errors']);
    const error =
      pickString(errorRecord, ['message']) ||
      result.stderr.trim().slice(-300) ||
      `dws 退出码 ${result.code ?? '未知'}`;
    return { ok: false, error };
  }

  /** 以本人身份给指定 userId 发钉钉单聊 Markdown。 */
  sendUser(
    userId: string,
    markdown: string,
    idempotencyKey: string,
  ): { ok: boolean; error?: string } {
    const result = this.run(
      [
        'chat',
        '+messages-send',
        '--as',
        'user',
        '--user',
        userId,
        '--markdown',
        markdown,
        '--idempotency-key',
        idempotencyKey,
        '-f',
        'json',
      ],
      30_000,
    );
    const data = asRecord(parseJsonOutput(result.stdout));
    const outcome = pickString(data, ['outcome']);
    const accepted =
      data?.['ok'] === true &&
      (outcome === 'success' ||
        outcome === 'pending' ||
        data?.['failedCount'] === 0);
    if (accepted) return { ok: true };
    const errorRecord = asRecord(data?.['error']) ?? asRecord(data?.['errors']);
    const error =
      pickString(errorRecord, ['message']) ||
      result.stderr.trim().slice(-300) ||
      `dws 退出码 ${result.code ?? '未知'}`;
    return { ok: false, error };
  }

  /** 优先用户指定路径，其次插件数据目录里的副本，最后从安装包里复制一份。 */
  runtime(): string | null {
    if (this.resolved && existsSync(this.resolved)) return this.resolved;
    const key = platformKey();
    const executable = binaryName();
    const target = join(this.dataDir, 'dws', key, executable);
    const bundled = join(this.packageDir, 'dws', key, executable);
    const candidates = [this.pathOverride, target, bundled].filter(
      (value) => value.length > 0,
    );
    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue;
      try {
        if (candidate !== this.pathOverride)
          mkdirSync(dirname(target), { recursive: true });
        const size = statSync(candidate).size;
        if (
          candidate === bundled &&
          (!existsSync(target) || statSync(target).size !== size)
        ) {
          copyFileSync(candidate, target);
          if (process.platform !== 'win32') chmodSync(target, 0o755);
          this.log.info(`[dws] 已把运行时复制到插件数据目录（${size} 字节）`);
        }
        const binary = candidate === bundled ? target : candidate;
        if (process.platform !== 'win32') chmodSync(binary, 0o755);
        this.resolved = binary;
        return binary;
      } catch (error) {
        this.log.warn(`[dws] 无法准备运行时 ${candidate}: ${String(error)}`);
      }
    }
    return null;
  }

  private env(binary: string): NodeJS.ProcessEnv {
    return {
      ...process.env,
      ...DWS_ENV,
      DWS_CONFIG_DIR: join(this.dataDir, 'dws', 'config'),
      PATH: `${dirname(binary)}${delimiter}${process.env['PATH'] ?? ''}`,
    };
  }

  run(
    args: string[],
    timeoutMs = 30_000,
  ): { code: number | null; stdout: string; stderr: string } {
    const binary = this.runtime();
    if (!binary)
      return { code: null, stdout: '', stderr: '未找到 dws 可执行文件' };
    const result = spawnSync(binary, args, {
      env: this.env(binary),
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
    return {
      code: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    };
  }

  status(): DwsStatus {
    const binary = this.runtime();
    if (!binary) {
      return {
        installed: false,
        authorized: false,
        binary: '',
        profile: '',
        message:
          `未找到 dws 运行时（${platformKey()}）：` +
          '当前包内置 darwin-arm64 / win32-x64 / linux-x64；' +
          '可在设置里填写本机 dws 路径，或重新安装匹配平台的插件包',
      };
    }
    const result = this.run(['auth', 'status', '-f', 'json'], 20_000);
    const data = asRecord(parseJsonOutput(result.stdout));
    const authorized = data?.['authenticated'] === true;
    const profileRecord =
      asRecord(data?.['profile']) ?? asRecord(data?.['user']);
    const profile = pickString(profileRecord, [
      'nickname',
      'nick',
      'name',
      'user_name',
      'userId',
    ]);
    return {
      installed: true,
      authorized,
      binary,
      profile,
      message:
        pickString(data, ['message']) || (authorized ? '已登录' : '未登录'),
    };
  }

  /**
   * 设备码授权：把 dws 输出的授权码与链接逐行回调给页面，
   * 进程退出码 0 表示用户已在手机上确认。
   */
  loginDevice(
    onLine: (line: string) => void,
    onDone: (ok: boolean, message: string) => void,
  ): LoginHandle {
    const binary = this.runtime();
    if (!binary) {
      onDone(false, '未找到 dws 运行时');
      return { stop: () => undefined };
    }
    const child = spawn(binary, ['auth', 'login', '--device'], {
      env: this.env(binary),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    const feed = (chunk: string): void => {
      stderr += chunk;
      for (const line of chunk.split('\n')) {
        const trimmed = line.trim();
        if (trimmed) onLine(trimmed);
      }
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    const timer = setTimeout(
      () => {
        this.log.warn('[dws] 设备授权超时，结束登录进程');
        child.kill('SIGTERM');
      },
      15 * 60 * 1000,
    );
    timer.unref?.();
    child.on('close', (code) => {
      clearTimeout(timer);
      onDone(
        code === 0,
        code === 0
          ? '授权成功'
          : stderr.trim().slice(-300) || `授权进程退出码 ${code}`,
      );
    });
    return {
      stop: () => {
        clearTimeout(timer);
        child.kill('SIGTERM');
      },
    };
  }

  /** 监听「@我」的消息；事件以 NDJSON 逐行返回。 */
  startListener(handlers: ListenerHandlers): { stop(): void } {
    const binary = this.runtime();
    if (!binary) {
      handlers.exit(null, '未找到 dws 运行时');
      return { stop: () => undefined };
    }
    const child = spawn(
      binary,
      [
        'event',
        '+listen-im',
        '--kind',
        'at-me',
        '--duration',
        '0',
        '-f',
        'ndjson',
      ],
      { env: this.env(binary), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    let ready = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      const lines = stdout.split('\n');
      stdout = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const parsed = asRecord(JSON.parse(trimmed));
          if (parsed) handlers.event(parsed);
        } catch (error) {
          this.log.warn(`[dws] 监听事件解析失败: ${String(error)}`);
        }
      }
    });
    child.stderr.on('data', (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-4000);
      if (!ready && /ready/i.test(chunk)) {
        ready = true;
        handlers.ready();
      }
    });
    child.on('close', (code) => {
      handlers.exit(code, stderr.trim());
    });
    return {
      stop: () => {
        child.kill('SIGTERM');
      },
    };
  }

  /** 拉取本周（含今天）的主日历日程。 */
  calendarWeek(): { ok: boolean; events: CalendarEvent[]; error: string } {
    const result = this.run(['calendar', '+week', '-f', 'json'], 60_000);
    const payload = parseJsonOutput(result.stdout);
    if (payload === null) {
      return {
        ok: false,
        events: [],
        error: result.stderr.trim().slice(-300) || '日程命令没有返回 JSON',
      };
    }
    const record = asRecord(payload);
    const failed =
      record?.['error'] !== undefined || record?.['success'] === false;
    if (failed) {
      const error = asRecord(record?.['error']);
      return {
        ok: false,
        events: [],
        error: pickString(error, ['message']) || '日程查询失败',
      };
    }
    return { ok: true, events: collectCalendarEvents(payload), error: '' };
  }
}

/** 包目录：engine.js 位于 `<包>/dist/engine.js`。 */
export function packageDirOf(moduleUrl: string): string {
  return dirname(fileURLToPath(moduleUrl));
}
