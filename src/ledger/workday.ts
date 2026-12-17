import type { Brief, BriefTask, TodayApproval } from './brief.ts';
import type { NativeTodo } from './native-todos.ts';
import { ROLE_KEYWORDS, ROLE_LABELS } from './role.ts';
import { categoryLabels, deadline } from './todo-groups.ts';
import type { RoleType } from './types.ts';

export type Preferences = {
  role: RoleType;
  choice: RoleType | 'auto';
  fold: boolean;
};
export type DailyItem = {
  key: string;
  title: string;
  meta: string;
  due: number | null;
  timing: string;
  late: boolean;
  reason: string;
  action: string;
  group: 'must' | 'follow' | 'other';
  source:
    | 'approval'
    | 'finance'
    | 'assessment'
    | 'attendance'
    | 'other'
    | 'email'
    | 'manual'
    | 'mention';
  target:
    | { type: 'approval'; row: TodayApproval }
    | { type: 'native'; row: NativeTodo }
    | { type: 'local'; row: BriefTask };
};

function dayNumber(time: number) {
  const d = new Date(time);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000;
}
const clock = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const date = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
});
export function timing(due: number | null, now: number) {
  if (!due) return '未设截止';
  const days = dayNumber(now) - dayNumber(due);
  if (days > 0) return `逾期 ${days} 天`;
  if (days === 0)
    return (
      (due < now ? '已逾期 · ' : '') +
      clock.format(due) +
      (due < now ? '' : ' 前')
    );
  return date.format(due) + ' ' + clock.format(due);
}

// 所有未办项只分到一个组。岗位只参与排序，临期与逾期优先。
export function planDay(brief: Brief, role: RoleType, now = Date.now()) {
  const ranked: { item: DailyItem; score: number }[] = [];
  function add(
    raw: Omit<DailyItem, 'late' | 'timing' | 'reason'>,
    reason: string,
    high = false,
  ) {
    const status = deadline(raw.due, now);
    const late = status === '已逾期';
    const today = status === '今日截止';
    const dueText = timing(raw.due, now);
    const hit =
      role !== 'general' &&
      ROLE_KEYWORDS[role].find((word) => (raw.title + raw.meta).includes(word));
    const group =
      raw.group === 'other' && (late || today || high) ? 'must' : raw.group;
    const imminent = today && raw.due! - now <= 2 * 3600000;
    const priority = late ? 100 : imminent ? 70 : today ? 12 : 0;
    const weight = group === 'must' ? 20 : group === 'follow' ? 10 : 0;
    const score =
      priority +
      weight +
      (high ? 5 : 0) +
      (hit ? (group === 'must' ? 14 : 4) : 0);
    const why =
      late || today
        ? dueText + '，' + reason
        : hit
          ? ROLE_LABELS[role] + '关注的' + hit + '事项，' + reason
          : reason;
    ranked.push({
      item: { ...raw, group, late, timing: dueText, reason: why },
      score,
    });
  }
  for (const [group, rows] of [
    ['must', brief.flows?.pending],
    ['follow', brief.flows?.followUp],
  ] as const) {
    for (const row of rows ?? []) {
      const follow = group === 'follow';
      const days = row.submittedAt
        ? dayNumber(now) - dayNumber(row.submittedAt)
        : 0;
      add(
        {
          key: 'oa:' + row.ref,
          title: row.title,
          group,
          source: 'approval',
          due: row.dueAt || null,
          meta: [
            follow ? '我发起的审批' : '钉钉审批',
            row.detail,
            days > 0 ? days + ' 天前发起' : '',
          ]
            .filter(Boolean)
            .join(' · '),
          action: follow ? '预览催办' : '核对原单',
          target: { type: 'approval', row },
        },
        follow ? '当前节点已等待超过 24 小时' : '流程正在等你审批',
      );
    }
  }
  for (const row of brief.native?.items ?? []) {
    const must = ['finance', 'assessment', 'approval'].includes(row.category);
    const label = categoryLabels[row.category];
    const days = row.createdAt ? dayNumber(now) - dayNumber(row.createdAt) : 0;
    add(
      {
        key: 'native:' + row.key,
        title: row.title,
        group: must ? 'must' : 'other',
        source: row.category,
        due: row.dueAt,
        meta: [label, row.stage, days > 0 ? days + ' 天前创建' : '']
          .filter(Boolean)
          .join(' · '),
        action: row.stage ? '核对指标' : row.canOpen ? '查看原单' : '查看待办',
        target: { type: 'native', row },
      },
      row.stage ? '智能考核' + row.stage : label + '待你处理',
    );
  }
  const seen = new Set<string>();
  for (const row of [...brief.tasks, ...brief.mentions, ...brief.overdue]) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    const source = row.sourceType === 'dingtalk' ? 'mention' : row.sourceType;
    const follow =
      row.status === 'doing' ||
      (source === 'email' &&
        /^(sent( items)?|已发送|已发邮件)$/i.test(row.channel ?? ''));
    const due = row.dueAt ? Date.parse(row.dueAt) || null : null;
    const high =
      row.priority === 'high' ||
      /紧急|加急|尽快|务必|今天.{0,12}前/.test(row.title + row.summary);
    const label =
      source === 'mention' ? '@我' : source === 'email' ? '邮件' : '个人待办';
    add(
      {
        key: 'task:' + row.id,
        title: row.title,
        group: follow
          ? 'follow'
          : source === 'mention' || (due && dayNumber(due) > dayNumber(now))
            ? 'other'
            : 'must',
        source,
        due,
        meta: [
          label,
          row.fromName,
          source === 'mention' ? row.channel : row.typeLabel,
          follow ? '进行中' : '',
        ]
          .filter(Boolean)
          .join(' · '),
        action:
          source === 'email'
            ? follow
              ? '写跟进信'
              : '起草回复'
            : source === 'mention'
              ? '查看消息'
              : '查看待办',
        target: { type: 'local', row },
      },
      follow
        ? '正在跟进，需核实处理进展'
        : source === 'email'
          ? '邮件需要办理或回复'
          : source === 'mention'
            ? '有人在钉钉提到了你'
            : '个人待办尚未完成',
      high,
    );
  }
  ranked.sort(
    (a, b) =>
      b.score - a.score || (a.item.due ?? Infinity) - (b.item.due ?? Infinity),
  );
  const items = ranked.map((r) => r.item);
  const meetings = brief.meetings.filter(
    (m) => m.dueAt && Date.parse(m.dueAt) >= now,
  );
  return {
    items,
    meetings,
    focus: items.slice(0, 3),
    must: items.filter((i) => i.group === 'must'),
    follow: items.filter((i) => i.group === 'follow'),
    other: items.filter((i) => i.group === 'other'),
    late: items.filter((i) => i.late).length,
  };
}

export type Plan = ReturnType<typeof planDay>;
export type FocusCard = {
  role: string;
  count: number;
  partial: boolean;
  late: number;
  meetings: number;
  next: string;
  picks: { title: string; reason: string }[];
};
export function focusCard(
  plan: Plan,
  role: RoleType,
  partial: boolean,
): FocusCard {
  const next = plan.meetings[0];
  return {
    role: ROLE_LABELS[role],
    count: plan.items.length,
    partial,
    late: plan.late,
    meetings: plan.meetings.length,
    next: next?.dueAt
      ? clock.format(Date.parse(next.dueAt)) + ' ' + next.title.slice(0, 120)
      : '',
    picks: plan.focus.map((row) => ({
      title: row.title.slice(0, 160),
      reason: row.reason.slice(0, 120),
    })),
  };
}
