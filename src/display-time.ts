/**
 * 界面显示与「今日」判断使用的时区：取本机时区，取不到时回退北京时间。
 * 钉钉接口契约（提交、查询用的日期字符串与 .ics 墙上时间）仍固定北京时间，不走这里。
 */
function resolveDisplayTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (zone && zone !== 'Etc/Unknown') return zone;
  } catch {
    // 取不到时区就用北京时间。
  }
  return 'Asia/Shanghai';
}

export const displayTimeZone = resolveDisplayTimeZone();

// 统计区间与办结样本共用查询端的北京时间，避免跨日时首尾落在不同日期。
export const approvalStatsTime = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short',
});
