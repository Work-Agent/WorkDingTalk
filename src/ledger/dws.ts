import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { reauthorizationRequired } from '../dingtalk-read-status.js';
import type { DingTalkProfile } from '../dws.js';

const execute = promisify(execFile);

export interface DwsLog {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface CalendarEvent {
  eventId: string;
  title: string;
  summary: string;
  startAt: string | null;
  endAt: string | null;
  /** 钉钉日历详情页链接（extendedProperties.privateProperties.dingtalkDetailUrl）。 */
  detailUrl: string | null;
  /** 线上会议地址（onlineMeetingInfo.url）。 */
  meetingUrl: string | null;
}

/** 日程参会人：dws calendar +attendee-list 的字段。 */
export interface MeetingAttendee {
  userId: string;
  name: string;
  status: string;
  self: boolean;
}

export interface ListenerHandlers {
  ready(): void;
  event(raw: Record<string, unknown>): void;
  exit(code: number | null, stderr: string): void;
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
    if (/^\d{10}(?:\d{3})?$/.test(value)) return normTime(Number(value));
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
    return null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1e11 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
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

function isJumpLink(value: string): boolean {
  return /^https?:\/\//i.test(value) || /^dingtalk:\/\//i.test(value);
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
        const extended = asRecord(record['extendedProperties']);
        const privateProps = extended
          ? asRecord(extended['privateProperties'])
          : null;
        const detail = pickString(privateProps, [
          'dingtalkDetailUrl',
          'detailUrl',
        ]);
        const online = asRecord(record['onlineMeetingInfo']);
        const meeting = pickString(online, ['url', 'meetingUrl']);
        events.push({
          eventId: id,
          title,
          summary: pickString(record, ['description', 'summary']).slice(0, 300),
          startAt: start,
          endAt:
            normTime(record['end']) ??
            normTime(record['endTime']) ??
            normTime(record['end_time']),
          detailUrl: isJumpLink(detail) ? detail : null,
          meetingUrl: isJumpLink(meeting) ? meeting : null,
        });
      }
    }
    for (const value of Object.values(record)) visit(value);
  };
  visit(payload);
  return events.slice(0, 200);
}

/** 运行程序、配置、账号均由审批连接提供，所有请求固定到该组织和用户。 */
export class DwsClient {
  constructor(
    private readonly binary: string,
    private readonly env: NodeJS.ProcessEnv,
    readonly account: DingTalkProfile,
    private readonly log: DwsLog,
  ) {}

  private async run(args: string[], timeout = 30_000) {
    try {
      return await execute(this.binary, [...args, '--profile', this.account.profile], {
        env: this.env, windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024,
      });
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string; killed?: boolean };
      return { stdout: '', stderr: commandError(failure.stdout || failure.stderr || '', failure.killed) };
    }
  }

  async sendSelf(title: string, content: string) {
    const userId = this.account.profile.split(':')[1]!;
    const result = await this.run(
      [
        'chat',
        'message',
        'send',
        '--user',
        userId,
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
    const error = result.stderr || commandError(result.stdout);
    this.log.warn(`[dws] 私聊通知发送失败：${error}`);
    return { ok: false, error };
  }

  /** 读取通讯录人员信息（含岗位/部门），用于按当前登录人自动判断工作台岗位。 */
  async contact(ids: string[]): Promise<Record<string, unknown> | null> {
    const result = await this.run(['contact', 'user', 'get', '--ids', ids.join(','), '-f', 'json'], 5000);
    const data = asRecord(parseJsonOutput(result.stdout));
    if (!data) this.log.warn('[dws] 读取通讯录岗位失败');
    return data;
  }

  /** 读取日程参会人；日程不存在或没有权限时返回空列表。 */
  async attendees(eventId: string): Promise<{
    ok: boolean;
    list: MeetingAttendee[];
    error?: string;
  }> {
    const result = await this.run(
      ['calendar', '+attendee-list', '--event', eventId, '-f', 'json'],
      30_000,
    );
    const data = asRecord(parseJsonOutput(result.stdout));
    const payload = asRecord(data?.['data']);
    const rows = Array.isArray(payload?.['attendees'])
      ? payload['attendees']
      : [];
    if (data?.['ok'] !== true) {
      const error = result.stderr || commandError(result.stdout);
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
  async eventOrganizer(eventId: string) {
    const result = await this.run(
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

  /** 钉钉待办只能指定单个执行人，所有写入固定在当前审批账号下。 */
  async createTodo(userId: string, title: string, dueAt?: string) {
    if (!userId || /[,\s]/.test(userId)) return { ok: false, error: '无效的待办执行人' };
    const args = ['todo', '+create', '--title', title, '--executors', userId, '-y', '-f', 'json'];
    if (dueAt) args.push('--due', dueAt);
    const result = await this.run(args);
    const data = asRecord(parseJsonOutput(result.stdout));
    const taskId = pickString(asRecord(data?.['data']), ['taskId']);
    const outcome = pickString(data, ['outcome']);
    if (data?.['ok'] === true && ['success', 'pending'].includes(outcome) && taskId) {
      return { ok: true, taskId };
    }
    return { ok: false, error: result.stderr || commandError(result.stdout) };
  }

  /** 监听「@我」的消息；事件以 NDJSON 逐行返回。 */
  startListener(handlers: ListenerHandlers): { stop(): void } {
    const child = spawn(
      this.binary,
      [
        'event',
        '+listen-im',
        '--kind',
        'at-me',
        '--duration',
        '0',
        '-f',
        'ndjson',
        '--profile', this.account.profile,
      ],
      { env: this.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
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
    child.once('error', () => { stderr = '钉钉消息监听程序启动失败'; });
    child.on('close', (code) => {
      handlers.exit(code, commandError(stderr));
    });
    return {
      stop: () => {
        child.kill('SIGTERM');
      },
    };
  }

  /** 读取单个日程的完整链接（+week 不返回线上会议与详情地址）。 */
  async eventLinks(eventId: string): Promise<{ detailUrl: string | null; meetingUrl: string | null }> {
    const result = await this.run(['calendar', '+get', '--event', eventId, '-f', 'json'], 30_000);
    if (!result.stdout) return { detailUrl: null, meetingUrl: null };
    const found = collectCalendarEvents(parseJsonOutput(result.stdout)).find(
      (event) => event.eventId === eventId,
    );
    return { detailUrl: found?.detailUrl ?? null, meetingUrl: found?.meetingUrl ?? null };
  }

  /** 拉取本周（含今天）的主日历日程。 */
  async calendarWeek() {
    const result = await this.run(['calendar', '+week', '-f', 'json'], 60_000);
    const payload = parseJsonOutput(result.stdout);
    if (payload === null) {
      return {
        ok: false,
        events: [],
        error: (result.stdout ? commandError(result.stdout) : result.stderr) || '日程命令没有返回 JSON',
      };
    }
    const record = asRecord(payload);
    const failed = !record || record['ok'] === false || !!record['error'] || record['success'] === false;
    if (failed) {
      return {
        ok: false,
        events: [],
        error: commandError(result.stdout),
      };
    }
    return { ok: true, events: collectCalendarEvents(payload), error: '' };
  }
}

function commandError(detail: string, timeout = false): string {
  if (timeout) return '钉钉请求超时，请稍后重试';
  if (/invalidParameter\.authCode\.notFound|旧版登录态已无法由当前认证服务刷新|token.*(invalid|expired)|未登录|授权失效|登录态已失效|unauthenticated/i.test(detail))
    return reauthorizationRequired;
  if (/forbidden|permission|denied|scope|无权|权限|403/i.test(detail))
    return '当前账号权限不足，请核对钉钉应用权限';
  return '钉钉调用失败，请检查连接后重试';
}
