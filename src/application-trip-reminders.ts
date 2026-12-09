import type { ApplicationValue, TripSuite } from './application-contract.js';
import { attendanceTime } from './application-time.js';

type TripReminder = { index: number; title: string; detail: string };

export function tripTimingReminders(suite: Pick<TripSuite, 'from' | 'to'>, value: ApplicationValue | undefined): TripReminder[] {
  if (!Array.isArray(value)) return [];
  const intervals = value.map((leg) => {
    if (typeof leg === 'string') return;
    const start = leg[suite.from.name];
    const end = leg[suite.to.name];
    const from = typeof start === 'string' ? attendanceTime(start) : undefined;
    const to = typeof end === 'string' ? attendanceTime(end) : undefined;
    if (from?.unit === 'halfDay' && to?.unit === 'halfDay' && from.ms <= to.ms) return { from, to };
  });
  return intervals.flatMap((current, index) => {
    const previous = intervals[index - 1];
    if (!current || !previous || current.from.ms > previous.to.ms) return [];

    const samePeriod = current.from.ms === previous.to.ms;
    const previousLeg = '第 ' + index + ' 段行程';
    const currentLeg = '第 ' + (index + 1) + ' 段行程';
    return [{
      index,
      title: samePeriod ? '两段行程使用了同一时段' : currentLeg + '的开始时间需核对',
      detail: samePeriod
        ? previousLeg + '结束和' + currentLeg + '开始都在 ' + current.from.value + '。请确认是否预留了转场时间。'
        : currentLeg + '的开始时间早于' + previousLeg + '的结束时间。请核对行程顺序和转场时间。',
    }];
  });
}
