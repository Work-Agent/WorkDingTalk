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
import type { LabelDef } from './types.ts';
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
}

/** 组装判定器：纯规则，无网络、无 Key、离线可用。 */
export function createClassifier(deps: ClassifierDeps): Classifier {
  const labels = deps.labels;
  return async (input) => heuristic(input, labels);
}
