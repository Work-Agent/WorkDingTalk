/**
 * 台账本地存储：`<插件 dataDir>/ledger.db`（node:sqlite，Electron 44 自带）。
 *
 * 业务表：tasks（任务行）、cursors（每个账号/文件夹已处理到的 uid）、meta（运行状态）。
 * 邮件正文不落这里——原文留在邮件插件里，台账只存判定结果和入口 ref。
 */
import { DatabaseSync } from 'node:sqlite';

import type {
  TaskFilter,
  TaskKind,
  TaskRow,
  TaskSource,
  TaskStatus,
} from './types.ts';
import { nextTaskId, threadKey, typeLabelOf } from './types.ts';

interface TaskRecord {
  id: string;
  external_ref: string | null;
  source_type: string;
  source_name: string | null;
  channel: string | null;
  deep_link: string | null;
  event_id: string | null;
  account: string | null;
  folder: string | null;
  uid: number | null;
  from_name: string;
  from_addr: string;
  subject: string;
  received_at: string | null;
  title: string;
  summary: string;
  task_type: string;
  type_label: string;
  kind: string;
  needs_action: number;
  confidence: number;
  priority: string;
  status: string;
  due_at: string | null;
  classification: string;
  created_at: string;
  updated_at: string;
}

function toTask(record: TaskRecord): TaskRow {
  return {
    id: record.id,
    externalRef: record.source_type === 'dingtalk' && record.external_ref?.startsWith('[')
      ? JSON.parse(record.external_ref)[1] : record.external_ref,
    sourceType: sourceOf(record.source_type),
    sourceName:
      record.source_name || defaultSourceName(sourceOf(record.source_type)),
    channel: record.channel,
    deepLink: record.deep_link,
    eventId: record.event_id,
    account: record.account,
    folder: record.folder,
    uid: record.uid,
    fromName: record.from_name,
    fromAddr: record.from_addr,
    subject: record.subject,
    receivedAt: record.received_at,
    title: record.title,
    summary: record.summary,
    taskType: record.task_type,
    typeLabel: record.type_label,
    kind: record.kind === 'meeting' ? 'meeting' : 'todo',
    needsAction: record.needs_action === 1,
    confidence: record.confidence,
    priority:
      record.priority === 'high' || record.priority === 'low'
        ? record.priority
        : 'normal',
    status: record.status as TaskStatus,
    dueAt: record.due_at,
    classification:
      record.classification === 'llm' || record.classification === 'heuristic'
        ? record.classification
        : 'manual',
    createdAt: record.created_at,
    updatedAt: record.updated_at,
  };
}

function sourceOf(raw: string): TaskSource {
  return raw === 'dingtalk' || raw === 'manual' ? raw : 'email';
}

function defaultSourceName(source: TaskSource): string {
  return source === 'dingtalk' ? '钉钉' : source === 'manual' ? '手动' : '邮件';
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  external_ref TEXT,
  source_type TEXT NOT NULL DEFAULT 'email',
  source_name TEXT NOT NULL DEFAULT '',
  channel TEXT,
  deep_link TEXT,
  event_id TEXT,
  account TEXT,
  folder TEXT,
  uid INTEGER,
  from_name TEXT NOT NULL DEFAULT '',
  from_addr TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  received_at TEXT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  task_type TEXT NOT NULL DEFAULT 'OTHER',
  type_label TEXT NOT NULL DEFAULT '其他',
  kind TEXT NOT NULL DEFAULT 'todo',
  needs_action INTEGER NOT NULL DEFAULT 1,
  confidence REAL NOT NULL DEFAULT 0,
  priority TEXT NOT NULL DEFAULT 'normal',
  status TEXT NOT NULL DEFAULT 'open',
  due_at TEXT,
  classification TEXT NOT NULL DEFAULT 'manual',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_external
  ON tasks(external_ref) WHERE external_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, updated_at DESC);
CREATE TABLE IF NOT EXISTS cursors (
  account TEXT NOT NULL,
  folder TEXT NOT NULL,
  last_uid INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (account, folder)
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export interface NewTask {
  externalRef: string | null;
  sourceType: TaskSource;
  sourceName?: string;
  channel?: string | null;
  deepLink?: string | null;
  eventId?: string | null;
  account?: string | null;
  folder?: string | null;
  uid?: number | null;
  fromName?: string;
  fromAddr?: string;
  subject?: string;
  receivedAt?: string | null;
  title: string;
  summary?: string;
  taskType: string;
  kind?: TaskKind;
  needsAction?: boolean;
  confidence?: number;
  priority?: 'low' | 'normal' | 'high';
  dueAt?: string | null;
  typeLabel?: string;
  classification?: 'llm' | 'heuristic' | 'manual';
}

export class LedgerStore {
  private closed = false;
  private profile: string | null = null;

  // 邮件和个人事项属于本地工作台。无法确认归属的旧钉钉记录保留在原库，不自动认领。
  selectProfile(profile: string | null) {
    this.profile = profile;
  }

  private metaKey(key: string) {
    return /^(dailyRole|dailyFold|listener|calendar|brief|notify|attendee|soon:|detected:)/.test(key)
      ? JSON.stringify([this.profile, key]) : key;
  }

  private readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA busy_timeout = 3000');
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** 旧库补列：kind 与来源字段是后加的，老数据按邮件来源回填。 */
  private migrate(): void {
    const columns = this.db
      .prepare('PRAGMA table_info(tasks)')
      .all() as unknown as Array<{ name: string }>;
    const have = new Set(columns.map((column) => column.name));
    if (!have.has('kind')) {
      this.db.exec(
        "ALTER TABLE tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'todo'",
      );
    }
    if (!have.has('source_name')) {
      this.db.exec(
        "ALTER TABLE tasks ADD COLUMN source_name TEXT NOT NULL DEFAULT ''",
      );
      this.db.exec(
        "UPDATE tasks SET source_name = CASE source_type WHEN 'dingtalk' THEN '钉钉' WHEN 'manual' THEN '手动' ELSE '邮件' END",
      );
    }
    if (!have.has('channel')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN channel TEXT');
    }
    if (!have.has('deep_link')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN deep_link TEXT');
    }
    if (!have.has('event_id')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN event_id TEXT');
    }
  }

  close(): void {
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // 已关闭时忽略：deactivate 可能被重复调用。
    }
  }

  list(filter: TaskFilter = {}): TaskRow[] {
    const where = ["(source_type != 'dingtalk' OR account = ?)"];
    const params: Array<string | number | null> = [this.profile];
    if (filter.status && filter.status !== 'all') {
      where.push('status = ?');
      params.push(filter.status);
    }
    if (filter.taskType) {
      where.push('task_type = ?');
      params.push(filter.taskType);
    }
    if (filter.source && filter.source !== 'all') {
      where.push('source_type = ?');
      params.push(filter.source);
    }
    if (filter.kind && filter.kind !== 'all') {
      where.push('kind = ?');
      params.push(filter.kind);
    }
    if (filter.query) {
      where.push(
        '(title LIKE ? OR summary LIKE ? OR from_addr LIKE ? OR subject LIKE ?)',
      );
      const like = `%${filter.query}%`;
      params.push(like, like, like, like);
    }
    const limit = Math.min(500, Math.max(1, filter.limit ?? 200));
    const sql = `SELECT * FROM tasks${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY CASE WHEN due_at IS NULL THEN 1 ELSE 0 END, due_at, updated_at DESC LIMIT ${limit}`;
    const rows = this.db.prepare(sql).all(...params) as unknown as TaskRecord[];
    return rows.map(toTask);
  }

  // 页面展示全部未结事项。历史记录不能抢占当前工作的位置。
  workspaceRows(now = new Date()): TaskRow[] {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
    const rows = this.db.prepare(`SELECT * FROM tasks
      WHERE (source_type != 'dingtalk' OR account = ?) AND (
        status IN ('open', 'doing') OR updated_at >= ? OR id IN (
          SELECT id FROM tasks WHERE (source_type != 'dingtalk' OR account = ?)
          AND status IN ('done', 'ignored') AND updated_at < ?
          ORDER BY updated_at DESC LIMIT 200
        )
      ) ORDER BY updated_at DESC`).all(this.profile, start, this.profile, start);
    return (rows as unknown as TaskRecord[]).map(toTask);
  }

  get(id: string): TaskRow | null {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ? AND (source_type != 'dingtalk' OR account = ?)").get(id, this.profile) as
      | TaskRecord
      | undefined;
    return row ? toTask(row) : null;
  }

  private scopedRef(ref: string) {
    return ref.startsWith('dingtalk:') ? JSON.stringify([this.profile, ref]) : ref;
  }

  findByRef(externalRef: string): TaskRow | null {
    const row = this.db
      .prepare('SELECT * FROM tasks WHERE external_ref = ?')
      .get(this.scopedRef(externalRef)) as TaskRecord | undefined;
    return row ? toTask(row) : null;
  }

  /** 幂等写入：同一封邮件只保留一条任务。返回新建的 id，冲突返回 null。 */
  insert(task: NewTask): string | null {
    const now = new Date().toISOString();
    if (task.sourceType === 'dingtalk' && !this.profile) return null;
    const id = nextTaskId();
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO tasks (
          id, external_ref, source_type, source_name, channel, deep_link, event_id,
          account, folder, uid, from_name, from_addr, subject, received_at,
          title, summary, task_type, type_label, kind, needs_action, confidence,
          priority, status, due_at, classification, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
      )
      .run(
        id,
        task.externalRef ? this.scopedRef(task.externalRef) : null,
        task.sourceType,
        task.sourceName ?? defaultSourceName(task.sourceType),
        task.channel ?? null,
        task.deepLink ?? null,
        task.eventId ?? null,
        task.sourceType === 'dingtalk' ? this.profile : task.account ?? null,
        task.folder ?? null,
        task.uid ?? null,
        task.fromName ?? '',
        task.fromAddr ?? '',
        task.subject ?? '',
        task.receivedAt ?? null,
        task.title,
        task.summary ?? '',
        task.taskType,
        task.typeLabel ?? typeLabelOf(task.taskType),
        task.kind ?? 'todo',
        task.needsAction === false ? 0 : 1,
        task.confidence ?? 0,
        task.priority ?? 'normal',
        task.dueAt ?? null,
        task.classification ?? 'manual',
        now,
        now,
      ) as { changes: number };
    return Number(result.changes) > 0 ? id : null;
  }

  /** 日程变更：只更新标题/时间/摘要，不覆盖用户状态。 */
  updateByRef(
    externalRef: string,
    patch: {
      title?: string;
      summary?: string;
      dueAt?: string | null;
      deepLink?: string | null;
    },
  ): TaskRow | null {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE tasks SET
           title = COALESCE(?, title),
           summary = COALESCE(?, summary),
           due_at = COALESCE(?, due_at),
           deep_link = COALESCE(?, deep_link),
           updated_at = ?
         WHERE external_ref = ?`,
      )
      .run(
        patch.title ?? null,
        patch.summary ?? null,
        patch.dueAt ?? null,
        patch.deepLink ?? null,
        now,
        this.scopedRef(externalRef),
      ) as { changes: number };
    return Number(result.changes) > 0 ? this.findByRef(externalRef) : null;
  }

  /** 同会话先落成待办、后续邮件确认为会议时升级类型与时间（不覆盖用户状态）。 */
  promoteMeeting(
    id: string,
    patch: { dueAt?: string | null; title?: string; summary?: string },
  ): TaskRow | null {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE tasks SET
           kind = 'meeting',
           type_label = '会议',
           title = COALESCE(?, title),
           summary = COALESCE(?, summary),
           due_at = COALESCE(?, due_at),
           updated_at = ?
         WHERE id = ? AND status = 'open'`,
      )
      .run(
        patch.title ?? null,
        patch.summary ?? null,
        patch.dueAt ?? null,
        now,
        id,
      ) as { changes: number };
    return Number(result.changes) > 0 ? this.get(id) : null;
  }

  /** 人工改类型：同时更新展示标签。 */
  setType(id: string, taskType: string, typeLabel: string): TaskRow | null {
    if (!this.get(id)) return null;
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE tasks SET task_type = ?, type_label = ?, classification = 'manual',
         updated_at = ? WHERE id = ?`,
      )
      .run(taskType, typeLabel, now, id) as { changes: number };
    return Number(result.changes) > 0 ? this.get(id) : null;
  }

  setStatus(id: string, status: TaskStatus): TaskRow | null {
    if (!this.get(id)) return null;
    const now = new Date().toISOString();
    const result = this.db
      .prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, now, id) as { changes: number };
    return Number(result.changes) > 0 ? this.get(id) : null;
  }

  remove(id: string): boolean {
    if (!this.get(id)) return false;
    const result = this.db
      .prepare('DELETE FROM tasks WHERE id = ?')
      .run(id) as {
      changes: number;
    };
    return Number(result.changes) > 0;
  }

  counts(): Record<TaskStatus, number> {
    const rows = this.db
      .prepare("SELECT status, COUNT(*) AS count FROM tasks WHERE source_type != 'dingtalk' OR account = ? GROUP BY status")
      .all(this.profile) as unknown as Array<{ status: string; count: number }>;
    const counts: Record<TaskStatus, number> = {
      open: 0,
      doing: 0,
      done: 0,
      ignored: 0,
    };
    for (const row of rows) {
      if (row.status in counts) counts[row.status as TaskStatus] = row.count;
    }
    return counts;
  }

  /**
   * 待提醒的会议：未完成、有时间、开始时间还没过去太久（5 分钟内）。
   * 调用方按 dueAt 升序逐个排定时器。
   */
  listUpcoming(nowIso: string = new Date().toISOString()): TaskRow[] {
    const floor = new Date(Date.parse(nowIso) - 5 * 60 * 1000).toISOString();
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks
         WHERE kind = 'meeting' AND due_at IS NOT NULL AND (source_type != 'dingtalk' OR account = ?)
           AND status IN ('open', 'doing') AND due_at >= ?
         ORDER BY due_at ASC LIMIT 200`,
      )
      .all(this.profile, floor) as unknown as TaskRecord[];
    return rows.map(toTask);
  }

  /**
   * 同一会话（去掉回复/转向前缀后同主题）只保留最新一条待办，
   * 其余标记为忽略；返回被合并的条数。同步开始时调用，历史重复也一并收敛。
   */
  collapseThreads(): number {
    const rows = this.db
      .prepare(
        "SELECT * FROM tasks WHERE status = 'open' AND source_type = 'email' ORDER BY received_at DESC, updated_at DESC",
      )
      .all() as unknown as TaskRecord[];
    const seen = new Set<string>();
    const stale: string[] = [];
    for (const row of rows) {
      const key = threadKey(row.subject || row.title);
      if (seen.has(key)) stale.push(row.id);
      else seen.add(key);
    }
    if (stale.length === 0) return 0;
    const now = new Date().toISOString();
    const update = this.db.prepare(
      "UPDATE tasks SET status = 'ignored', updated_at = ? WHERE id = ?",
    );
    this.db.exec('BEGIN');
    try {
      for (const id of stale) update.run(now, id);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return stale.length;
  }

  cursor(account: string, folder: string): number {
    const row = this.db
      .prepare('SELECT last_uid FROM cursors WHERE account = ? AND folder = ?')
      .get(account, folder) as { last_uid: number } | undefined;
    return row?.last_uid ?? 0;
  }

  setCursor(account: string, folder: string, uid: number): void {
    this.db
      .prepare(
        `INSERT INTO cursors (account, folder, last_uid, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(account, folder) DO UPDATE SET
           last_uid = MAX(last_uid, excluded.last_uid),
           updated_at = excluded.updated_at`,
      )
      .run(account, folder, uid, new Date().toISOString());
  }

  meta(key: string): string | null {
    if (this.closed) return null;
    const row = this.db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get(this.metaKey(key)) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    if (this.closed) return;
    this.db
      .prepare(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(this.metaKey(key), value);
  }
}
