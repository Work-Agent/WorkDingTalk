import { displayTimeZone } from '../display-time.js';
import type { NativeTodo } from './native-todos.js';

export const categoryLabels = {
  approval: '钉钉审批', finance: '财务报销', assessment: '智能考核', attendance: '考勤事项', other: '其他待办',
};
export type TodoCategory = keyof typeof categoryLabels;
export const categories = Object.keys(categoryLabels) as TodoCategory[];
const localDay = new Intl.DateTimeFormat('sv-SE', { timeZone: displayTimeZone, dateStyle: 'short' });

export function deadline(dueAt: number | null | undefined, now: number) {
  if (!dueAt) return '未设截止时间';
  if (dueAt < now) return '已逾期';
  return localDay.format(dueAt) === localDay.format(now) ? '今日截止' : '截止';
}

// 时间是筛选条件，同一项只计入一个业务类别。首页不接收任何原单信息。
export function todoCounts(items: NativeTodo[], now = Date.now()) {
  const counts = { approval: 0, finance: 0, assessment: 0, attendance: 0, other: 0, overdue: 0, today: 0 };
  for (const row of items) {
    counts[row.category]++;
    const status = deadline(row.dueAt, now);
    if (status === '已逾期') counts.overdue++;
    if (status === '今日截止') counts.today++;
  }
  return counts;
}

export function totalTodos(counts: ReturnType<typeof todoCounts>) {
  return categories.reduce((total, key) => total + counts[key], 0);
}
