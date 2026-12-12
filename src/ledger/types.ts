/**
 * 台账插件自己的数据类型与配置解析。
 *
 * 这里只放插件内部契约：任务行、设置解析、同步结果。
 * 与宿主交换的形状（命令、资源 ref）由清单与 SDK 声明，不在这里重复。
 */

export type TaskStatus = 'open' | 'doing' | 'done' | 'ignored';
/** 任务来源：邮件插件、钉钉（@我 / 日程）、手动添加。 */
export type TaskSource = 'email' | 'dingtalk' | 'manual';
export type TaskPriority = 'low' | 'normal' | 'high';
/** 待办的两类：会议（有时间，会前提醒）与普通任务。 */
export type TaskKind = 'meeting' | 'todo';
export type Classification = 'llm' | 'heuristic' | 'manual';

export const TASK_STATUSES: readonly TaskStatus[] = [
  'open',
  'doing',
  'done',
  'ignored',
];

/** 常见任务类型的中文标签；业务标签命不中时退回类型本身。 */
export const TYPE_LABELS: Record<string, string> = {
  MEETING: '会议',
  RESPOND: '回复邮件',
  SCHEDULE: '安排日程',
  REQUEST: '跟进材料',
  PAY: '处理付款',
  REPORT: '整理汇报',
  MENTION: '@我消息',
  OTHER: '其他',
};

export function typeLabelOf(taskType: string): string {
  return TYPE_LABELS[taskType] ?? taskType;
}

const REPLY_PREFIX = /^(?:(?:回复|答复|转发|Re|RE|Fw|FW|FWD)\s*[:：]\s*)/;

/** 去掉回复/转发前缀与多余空白，作为列表标题。 */
export function cleanSubject(subject: string): string {
  let value = subject.trim();
  for (let index = 0; index < 5 && REPLY_PREFIX.test(value); index += 1) {
    value = value.replace(REPLY_PREFIX, '').trim();
  }
  return value.replace(/\s+/g, ' ') || '(无主题)';
}

/** 同一会话（回复链）的归一化键：同主题视为同一条待办。 */
export function threadKey(subject: string): string {
  return cleanSubject(subject).toLowerCase();
}

/** 可配置的业务标签：录卡、配套餐等，由用户在设置里增删。 */
export interface LabelDef {
  key: string;
  label: string;
  keywords: string[];
}

export const DEFAULT_LABELS: LabelDef[] = [
  {
    key: 'RECORD_CARD',
    label: '录卡',
    keywords: ['录卡', '开卡', '卡号', '录单', '登记'],
  },
  {
    key: 'MEAL_PLAN',
    label: '配套餐',
    keywords: ['配套餐', '套餐', '配餐', '订餐', '餐标'],
  },
];

/** 类型 → 中文标签：优先用户配置，其次内置通用类型。 */
export function labelOf(labels: readonly LabelDef[], taskType: string): string {
  const def = labels.find((item) => item.key === taskType);
  return def ? def.label : typeLabelOf(taskType);
}

/** 设置里保存的标签定义：容错解析，非法项丢弃，空则用默认。 */
export function resolveLabels(raw: unknown): LabelDef[] {
  const list = Array.isArray(raw) ? raw : [];
  const labels: LabelDef[] = [];
  for (const item of list) {
    if (typeof item === 'string') {
      const [label, keywords] = item.split('|');
      const name = label?.trim();
      if (!name) continue;
      labels.push({
        key: keyFromLabel(name, labels),
        label: name,
        keywords: splitKeywords(keywords),
      });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const value = item as Record<string, unknown>;
    const label =
      typeof value['label'] === 'string' ? value['label'].trim() : '';
    if (!label) continue;
    const key =
      typeof value['key'] === 'string' &&
      /^[A-Za-z][A-Za-z0-9_]{1,23}$/.test(value['key'])
        ? value['key']
        : keyFromLabel(label, labels);
    labels.push({
      key,
      label,
      keywords: splitKeywords(value['keywords']),
    });
  }
  return labels.length > 0 ? labels : DEFAULT_LABELS;
}

function splitKeywords(raw: unknown): string[] {
  const text = Array.isArray(raw) ? raw.join(' ') : String(raw ?? '');
  return text
    .split(/[,，;；\s]+/)
    .map((word) => word.trim())
    .filter(Boolean)
    .slice(0, 12);
}

function keyFromLabel(label: string, existing: readonly LabelDef[]): string {
  const used = new Set(existing.map((item) => item.key));
  const ascii = label
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  let key =
    ascii && /[A-Z]/.test(ascii) ? ascii : `LABEL_${existing.length + 1}`;
  let n = 2;
  const base = key;
  while (used.has(key)) key = `${base}_${n++}`;
  return key;
}

export interface TaskRow {
  id: string;
  externalRef: string | null;
  sourceType: TaskSource;
  /** 给人看的来源名：邮件 / 钉钉@我 / 钉钉日程 / 手动。 */
  sourceName: string;
  /** 会话名（群聊、单聊）或邮箱文件夹。 */
  channel: string | null;
  /** 打开原文的链接（钉钉消息/日程），没有则为空。 */
  deepLink: string | null;
  /** 钉钉日程 id，用于会议变更与去重。 */
  eventId: string | null;
  account: string | null;
  folder: string | null;
  uid: number | null;
  fromName: string;
  fromAddr: string;
  subject: string;
  receivedAt: string | null;
  title: string;
  summary: string;
  taskType: string;
  typeLabel: string;
  kind: TaskKind;
  needsAction: boolean;
  confidence: number;
  priority: TaskPriority;
  status: TaskStatus;
  dueAt: string | null;
  classification: Classification;
  createdAt: string;
  updatedAt: string;
}

export interface TaskFilter {
  status?: TaskStatus | 'all';
  taskType?: string;
  query?: string;
  source?: TaskSource | 'all';
  kind?: TaskKind | 'all';
  limit?: number;
}

export interface SyncResult {
  accounts: number;
  scanned: number;
  added: number;
  skipped: number;
  failed: number;
  errors: string[];
  /** 本轮新写入的任务 id，引擎据此给会议任务发提醒。 */
  newTaskIds: string[];
  finishedAt: string;
}

/** 设置页可写的键；邮件内容通过宿主资源面读取，不在本地另配账号密码。 */
export interface LedgerConfig {
  folders: string[];
  syncMinutes: number;
  scanDays: number;
  scanLimitPerFolder: number;
  maxNewPerSync: number;
  labels: LabelDef[];
  /** 会议开始前多少分钟提醒；0 表示只在检测到邀请时提醒。 */
  reminderMinutes: number;
  /** 会前用本人钉钉单聊通知其他参会人。 */
  attendeeNotifyEnabled: boolean;
  /** 会前多少分钟通知参会人。 */
  attendeeNotifyMinutes: number;
  /** 监听钉钉「@我」的消息，落成待办。 */
  dingtalkListen: boolean;
  /** 同步钉钉日程，落成会议。 */
  dingtalkCalendar: boolean;
  /** 日程轮询间隔（分钟）。 */
  calendarMinutes: number;
  /** 每天早报（今日日程 + @我 + 待办）是否发送。 */
  briefEnabled: boolean;
  /** 早报时间 HH:MM。 */
  briefTime: string;
  /** dws 可执行文件路径；留空用插件数据目录里的副本。 */
  dwsPath: string;
  /** 用企业内部应用机器人发「工作通知」；默认关闭。 */
  workNotifyEnabled: boolean;
  /** 企业内部应用 AppKey。 */
  workNotifyAppKey: string;
  /** 企业内部应用 AppSecret。 */
  workNotifyAppSecret: string;
  /** 企业内部应用 AgentId。 */
  workNotifyAgentId: string;
  /** 工作通知卡片里「打开日清工作台」的链接，可留空。 */
  workNotifyLink: string;
}

export const DEFAULT_CONFIG: LedgerConfig = {
  folders: ['INBOX'],
  syncMinutes: 5,
  scanDays: 7,
  scanLimitPerFolder: 40,
  maxNewPerSync: 30,
  labels: DEFAULT_LABELS,
  reminderMinutes: 10,
  attendeeNotifyEnabled: true,
  attendeeNotifyMinutes: 15,
  dingtalkListen: true,
  dingtalkCalendar: true,
  calendarMinutes: 15,
  briefEnabled: true,
  briefTime: '08:45',
  dwsPath: '',
  workNotifyEnabled: false,
  workNotifyAppKey: '',
  workNotifyAppSecret: '',
  workNotifyAgentId: '',
  workNotifyLink: '',
};

/** HH:MM 归一化；非法输入退回默认值。 */
export function resolveBriefTime(raw: unknown): string {
  const text = String(raw ?? '').trim();
  const match = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (!match) return DEFAULT_CONFIG.briefTime;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return DEFAULT_CONFIG.briefTime;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function int(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

export function resolveConfig(raw: Record<string, unknown>): LedgerConfig {
  const folders = String(raw['folders'] ?? '')
    .split(/[,，;；\s]+/)
    .map((name) => name.trim())
    .filter(Boolean);
  return {
    folders: folders.length > 0 ? folders : DEFAULT_CONFIG.folders,
    syncMinutes: int(raw['syncMinutes'], DEFAULT_CONFIG.syncMinutes, 1, 240),
    scanDays: int(raw['scanDays'], DEFAULT_CONFIG.scanDays, 1, 90),
    scanLimitPerFolder: int(
      raw['scanLimitPerFolder'],
      DEFAULT_CONFIG.scanLimitPerFolder,
      5,
      100,
    ),
    maxNewPerSync: int(
      raw['maxNewPerSync'],
      DEFAULT_CONFIG.maxNewPerSync,
      1,
      100,
    ),
    labels: resolveLabels(raw['labels']),
    reminderMinutes: int(
      raw['reminderMinutes'],
      DEFAULT_CONFIG.reminderMinutes,
      0,
      120,
    ),
    attendeeNotifyEnabled: raw['attendeeNotifyEnabled'] !== false,
    attendeeNotifyMinutes: int(
      raw['attendeeNotifyMinutes'],
      DEFAULT_CONFIG.attendeeNotifyMinutes,
      1,
      60,
    ),
    dingtalkListen: raw['dingtalkListen'] !== false,
    dingtalkCalendar: raw['dingtalkCalendar'] !== false,
    calendarMinutes: int(
      raw['calendarMinutes'],
      DEFAULT_CONFIG.calendarMinutes,
      5,
      240,
    ),
    briefEnabled: raw['briefEnabled'] !== false,
    briefTime: resolveBriefTime(raw['briefTime']),
    dwsPath: String(raw['dwsPath'] ?? '').trim(),
    workNotifyEnabled: raw['workNotifyEnabled'] === true,
    workNotifyAppKey: String(raw['workNotifyAppKey'] ?? '').trim(),
    workNotifyAppSecret: String(raw['workNotifyAppSecret'] ?? '').trim(),
    workNotifyAgentId: String(raw['workNotifyAgentId'] ?? '').trim(),
    workNotifyLink: String(raw['workNotifyLink'] ?? '').trim(),
  };
}

/** 设置页写回时的键集合：只接受这些键，避免把任意字段写进设置文件。 */
export const WRITABLE_SETTING_KEYS = [
  'folders',
  'syncMinutes',
  'scanDays',
  'scanLimitPerFolder',
  'maxNewPerSync',
  'labels',
  'reminderMinutes',
  'attendeeNotifyEnabled',
  'attendeeNotifyMinutes',
  'dingtalkListen',
  'dingtalkCalendar',
  'calendarMinutes',
  'briefEnabled',
  'briefTime',
  'dwsPath',
  'workNotifyEnabled',
  'workNotifyAppKey',
  'workNotifyAppSecret',
  'workNotifyAgentId',
  'workNotifyLink',
] as const;

export function pickWritableSettings(
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const key of WRITABLE_SETTING_KEYS) {
    if (key in patch) next[key] = patch[key];
  }
  return next;
}

let sequence = 0;

/** 任务 id：时间前缀 + 进程内自增，足够本地台账去重与排序。 */
export function nextTaskId(): string {
  sequence = (sequence + 1) % 1000;
  const stamp = Date.now().toString(36);
  const tail = sequence.toString(36).padStart(2, '0');
  return `t${stamp}${tail}`;
}

/** 把任意来源的时间值归一成 ISO 字符串。 */
export function toIso(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  }
  return null;
}

/** "张三 <zhang@example.com>" → 名字与地址分开存，方便按人过滤。 */
export function splitAddress(raw: string): { name: string; addr: string } {
  const text = String(raw ?? '').trim();
  const match = /^(.*?)<([^<>@\s]+@[^<>\s]+)>\s*$/.exec(text);
  if (match) {
    const name = (match[1] ?? '').trim().replace(/^"|"$/g, '');
    return { name: name || match[2] || text, addr: match[2] ?? text };
  }
  return { name: text, addr: text };
}
