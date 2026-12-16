/**
 * 任务判定：纯本地规则，不依赖任何模型配置。
 *
 * 顺序：
 *   1. 噪音过滤（广告、订阅、系统通知、回执）；
 *   2. 业务标签关键词命中（录卡、配套餐…），命中即建待办；
 *   3. 通用动作词（请、确认、回复、安排、付款…）判断是否要办事并给类型；
 *   4. 都不命中则不进台账。
 * 标签与关键词都由用户在设置里维护，改完下一次同步即生效。
 */
import { extractMeeting } from './meeting.ts';
import type { LabelDef, RoleType, TaskRow } from './types.ts';
import { cleanSubject } from './types.ts';

export interface ClassificationInput {
  fromName: string;
  fromAddr: string;
  subject: string;
  text: string;
  date: string | null;
}

export type TaskPriority = 'low' | 'normal' | 'high';

export interface ClassificationOutcome {
  needsAction: boolean;
  taskType: string;
  kind: 'meeting' | 'todo';
  title: string;
  summary: string;
  priority: TaskPriority;
  dueAt: string | null;
  confidence: number;
  source: 'llm' | 'heuristic';
}

const NOISE_FROM =
  /(no-?reply|do-?not-?reply|notifications?@|newsletter|mailer-daemon|postmaster|marketing|promo)/i;
const NOISE_SUBJECT =
  /(unsubscribe|退订|订阅通知|新版本发布|发布公告|营销|优惠|促销|折扣|每周精选|newsletter)/i;

/** 普通通知类邮件：只提醒/告知结果，不要求邮件接收人办理。 */
const NOTIFICATION_SUBJECT =
  /(通知|公告|周报|日报|月报|审批结果|审批通知|审批通过|审批拒绝|已通过|已拒绝|已撤销|系统消息|系统提醒|订阅|推送|简报)/;
const NOTIFICATION_TEXT =
  /(此邮件为系统自动发送|自动发送，?请勿回复|请勿直接回复|无需回复|无需处理|仅供参考|审批结果|审批已完成|审批已通过|审批已拒绝|流程已结束)/;

export const ROLE_LABELS: Record<RoleType, string> = {
  general: '通用',
  leader: '领导层',
  project: '项目管理',
  marketing: '市场部',
  business: '商务部',
  finance: '财务部',
};

/** 从钉钉通讯录的岗位名称/部门路径推断工作台岗位。 */
export function inferRoleType(info: { title?: string; departments?: readonly string[] }): RoleType {
  const haystack = [info.title ?? '', ...(info.departments ?? [])].join(' ');
  if (!haystack.trim()) return 'general';
  if (/(总经理|副总|总裁|董事|CEO|CTO|CFO|COO|总监|负责人|主管|部长)/i.test(haystack)) return 'leader';
  if (/(财务|会计|出纳|税务|审计|财务部|资金|报销)/.test(haystack)) return 'finance';
  if (/(市场|品牌|运营|推广|营销|活动|新媒体|公关|商务拓展)/.test(haystack)) return 'marketing';
  if (/(商务|销售|采购|招投标|渠道|客户经理|业务拓展|回款)/.test(haystack)) return 'business';
  if (/(项目|产品|研发|技术|测试|开发|交付|实施|运维|设计|架构|AI智能体)/.test(haystack)) return 'project';
  return 'general';
}

export const ROLE_KEYWORDS: Record<RoleType, string[]> = {
  general: ['待办', '处理', '回复', '确认', '跟进', '材料', '资料', '会议', '安排', '项目', '客户'],
  leader: ['审批', '决策', '合同', '预算', '汇报', '战略', '风险', '经营', '终审'],
  project: ['项目', '里程碑', '交付', '上线', '发布', '排期', '验收', '需求', '延期', '风险', '阻塞', '提测'],
  marketing: ['活动', '投放', '发布', '物料', '方案', '线索', '品牌', '展会', '推广'],
  business: ['合同', '报价', '订单', '客户', '回款', '供应商', '投标', '采购', '签约'],
  finance: ['报销', '付款', '发票', '预算', '对账', '开票', '结算', '月结', '财务', '收款'],
};

const URGENT_WORDS =
  /(紧急|加急|急需|尽快|立即|马上|今天|今日|今日内|今天内|截止|deadline|asap|逾期|超时|优先处理|特急)/i;
const ROLE_REQUEST_WORDS =
  /(请|麻烦|需要|待您|待你|请您|请你|确认|回复|审批|处理|提供|安排|跟进|参加|出席|答复|反馈|提交|签字|审核)/;

/** 普通通知邮件：每周周报、系统通知、审批结果等，按用户要求不进入待办邮件。 */
export function isNotificationMail(input: Pick<ClassificationInput, 'subject' | 'text'>): boolean {
  return NOTIFICATION_SUBJECT.test(input.subject) || NOTIFICATION_TEXT.test(input.text);
}

/** 按岗位判断邮件是否为「需要办理的紧急邮件」。会议邀请在调用前单独保留。 */
export function isUrgentEmailForRole(
  input: Pick<ClassificationInput, 'subject' | 'text'>,
  roleType: RoleType,
): boolean {
  if (isNotificationMail(input)) return false;
  const haystack = `${input.subject}\n${input.text}`;
  const roleHit = ROLE_KEYWORDS[roleType].some((word) => word && haystack.includes(word));
  const request = ROLE_REQUEST_WORDS.test(haystack);
  const urgent = URGENT_WORDS.test(haystack);
  return request && urgent && (roleType === 'general' || roleHit);
}

/** 页面与命令层过滤历史邮件任务：普通通知邮件隐藏，会议、钉钉与手动待办保留。 */
export function filterTasksForRole(tasks: readonly TaskRow[], roleType: RoleType): TaskRow[] {
  return tasks.filter((task) => {
    if (task.sourceType !== 'email' || task.kind === 'meeting') return true;
    return isUrgentEmailForRole(
      { subject: `${task.title} ${task.subject}`, text: task.summary },
      roleType,
    );
  });
}

/** 发件人与主题层面的噪音过滤，不读正文，先省掉一次正文拉取。 */
export function isNoiseMail(
  from: string,
  subject: string,
  text: string,
): boolean {
  if (NOISE_FROM.test(from)) return true;
  if (NOISE_SUBJECT.test(subject)) return true;
  // 纯转发/系统回执类：正文极短且没有请求痕迹。
  const body = text.trim();
  if (body.length > 0 && body.length < 12) return true;
  return false;
}

const ACTION_WORDS =
  /(请|麻烦|麻烦您|能否|是否|是否可以|邀请|确认|回复|答复|报名|尽快|截止|deadline|approve|confirm|reply|回复我|跟进|处理一?下)/i;
const SCHEDULE_WORDS =
  /(会议|邀请|日程|meeting|invite|calendar|约个时间|安排时间)/i;
const REQUEST_WORDS =
  /(材料|资料|附件|文件|提供|发送|document|attach|send me|发我)/i;
const PAY_WORDS = /(付款|发票|账单|invoice|payment|转账|报销|合同)/i;

function collapse(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

function matchLabel(
  labels: readonly LabelDef[],
  haystack: string,
): LabelDef | null {
  for (const label of labels) {
    if (label.keywords.some((word) => word && haystack.includes(word))) {
      return label;
    }
  }
  return null;
}

function baseOutcome(input: ClassificationInput) {
  return {
    title: collapse(
      cleanSubject(input.subject || input.text.split('\n')[0] || '(无主题)'),
      120,
    ),
    summary: collapse(input.text, 180),
  };
}

function heuristic(
  input: ClassificationInput,
  labels: readonly LabelDef[],
  roleType: RoleType,
): ClassificationOutcome {
  const haystack = `${input.subject}\n${input.text}`;
  const { title, summary } = baseOutcome(input);

  if (isNoiseMail(input.fromAddr, input.subject, input.text)) {
    return {
      needsAction: false,
      taskType: 'OTHER',
      kind: 'todo',
      title,
      summary,
      priority: 'normal',
      dueAt: null,
      confidence: 0.2,
      source: 'heuristic',
    };
  }

  // 会议邀请：先于业务标签，会议要进「待办」并带时间。
  const meeting = extractMeeting(input.subject, input.text, input.date);
  if (meeting.isInvite) {
    return {
      needsAction: true,
      taskType: 'MEETING',
      kind: 'meeting',
      title: meeting.title ?? title,
      summary,
      priority: 'high',
      dueAt: meeting.startAt,
      confidence: 0.6,
      source: 'heuristic',
    };
  }

  // 普通通知邮件（周报、审批结果、系统公告等）不再进入邮件待办。
  if (isNotificationMail(input)) {
    return {
      needsAction: false,
      taskType: 'OTHER',
      kind: 'todo',
      title,
      summary,
      priority: 'normal',
      dueAt: null,
      confidence: 0.15,
      source: 'heuristic',
    };
  }

  // 非会议邮件必须符合当前岗位的紧急待办规则，普通往来邮件不展示。
  if (!isUrgentEmailForRole(input, roleType)) {
    return {
      needsAction: false,
      taskType: 'OTHER',
      kind: 'todo',
      title,
      summary,
      priority: 'normal',
      dueAt: null,
      confidence: 0.2,
      source: 'heuristic',
    };
  }

  // 业务标签的关键词命中：这类邮件（录卡、配套餐）本身就是待办。
  const label = matchLabel(labels, haystack);
  if (label) {
    return {
      needsAction: true,
      taskType: label.key,
      kind: 'todo',
      title,
      summary,
      priority: 'normal',
      dueAt: null,
      confidence: 0.55,
      source: 'heuristic',
    };
  }

  if (!ACTION_WORDS.test(haystack)) {
    return {
      needsAction: false,
      taskType: 'OTHER',
      kind: 'todo',
      title,
      summary,
      priority: 'normal',
      dueAt: null,
      confidence: 0.2,
      source: 'heuristic',
    };
  }

  const taskType = SCHEDULE_WORDS.test(haystack)
    ? 'SCHEDULE'
    : PAY_WORDS.test(haystack)
      ? 'PAY'
      : REQUEST_WORDS.test(haystack)
        ? 'REQUEST'
        : 'RESPOND';

  return {
    needsAction: true,
    taskType,
    kind: 'todo',
    title,
    summary,
    priority: 'normal',
    dueAt: null,
    confidence: 0.35,
    source: 'heuristic',
  };
}

export type Classifier = (
  input: ClassificationInput,
) => Promise<ClassificationOutcome>;

export interface ClassifierDeps {
  labels: readonly LabelDef[];
  roleType?: RoleType;
}

/** 组装判定器：纯规则，无网络、无 Key、离线可用。 */
export function createClassifier(deps: ClassifierDeps): Classifier {
  const labels = deps.labels;
  const roleType = deps.roleType ?? 'general';
  return async (input) => heuristic(input, labels, roleType);
}
