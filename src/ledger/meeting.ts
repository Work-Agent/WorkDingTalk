/**
 * 会议邀请识别与时间解析（纯本地正则）。
 *
 * 邮件插件只给正文纯文本，拿不到 .ics 内容，所以时间只能从正文里读。
 * 识别到邀请但没有解析出时间时，依然算会议待办，只是不排「会前提醒」。
 */
export interface MeetingInfo {
  isInvite: boolean;
  /** 会议开始时间（ISO）；识别不到时为 null。 */
  startAt: string | null;
}

const INVITE =
  /(会议邀请|邀请您参加|邀请您出席|邀请函|日程邀请|日历邀请|敬请出席|请出席|meeting invitation|calendar invitation|meeting invite|invite you|you are invited|you'?re invited)/i;
/** 会议系统链接：转发/国际邀请里没有「会议邀请」字样，但带加入链接，同样按邀请处理。 */
const CONFERENCE =
  /https?:\/\/(?:teams\.microsoft\.com\/(?:meet|meeting|_)|[\w.-]*zoom\.us\/(?:j|my|wc)\/|meet\.google\.com\/[\w-]+|[\w.-]*webex\.com\/(?:meet|join)|[\w.-]*voovmeeting\.com\/|meeting\.tencent\.com\/)/i;
const MEETING =
  /(会议|会晤|meeting|webex|zoom|teams|腾讯会议|钉钉会议|飞书会议|日程邀请)/i;
const EXCLUDE = /(纪要|记录|回顾|minutes|recap)/i;

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

function makeDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  const date = new Date(year, month - 1, day, hour, minute, 0);
  if (Number.isNaN(date.getTime())) return null;
  // 日期不存在的（如 2 月 30 日）会在构造时进位，这里挡掉。
  if (date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date.toISOString();
}

function shiftYear(iso: string, receivedIso: string | null): string {
  const date = new Date(iso);
  const received = receivedIso ? new Date(receivedIso) : new Date();
  if (Number.isNaN(received.getTime())) return iso;
  // 「6 月 5 日」这类不带年份的写法：早于收件时间一天以上，视为下一年。
  if (date.getTime() < received.getTime() - 24 * 60 * 60 * 1000) {
    date.setFullYear(date.getFullYear() + 1);
  }
  return date.toISOString();
}

function parseStart(text: string, receivedIso: string | null): string | null {
  const received = receivedIso ? new Date(receivedIso) : new Date();
  const receivedYear = Number.isNaN(received.getTime())
    ? new Date().getFullYear()
    : received.getFullYear();

  // 2026年6月5日 14:00 / 2026-06-05 14:00 / 2026/6/5 14:00
  const full =
    /(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?[T\s，,]*(\d{1,2})\s*[:：]\s*(\d{2})/.exec(
      text,
    );
  if (full) {
    const iso = makeDate(
      Number(full[1]),
      Number(full[2]),
      Number(full[3]),
      Number(full[4]),
      Number(full[5]),
    );
    if (iso) return iso;
  }

  // 6月5日（周五）14:00 / 6 月 5 日 下午 2:00
  const cn =
    /(\d{1,2})\s*月\s*(\d{1,2})\s*日(?:\s*[（(]?\s*(?:星期|周)[一二三四五六日天]\s*[)）]?)?\s*(上午|下午|晚上|中午)?\s*(\d{1,2})\s*[:：]\s*(\d{2})/.exec(
      text,
    );
  if (cn) {
    let hour = Number(cn[4]);
    if (cn[3] === '下午' || cn[3] === '晚上') hour += hour < 12 ? 12 : 0;
    if (cn[3] === '中午' && hour < 11) hour += 12;
    const iso = makeDate(
      receivedYear,
      Number(cn[1]),
      Number(cn[2]),
      hour,
      Number(cn[5]),
    );
    if (iso) return shiftYear(iso, receivedIso);
  }

  // 今天/明天/后天 14:00
  const dayish =
    /(今天|今日|明天|明日|后天)\s*(上午|下午|晚上|中午)?\s*(\d{1,2})\s*[:：]\s*(\d{2})/.exec(
      text,
    );
  if (dayish) {
    const base = new Date(received);
    if (Number.isNaN(base.getTime())) base.setTime(Date.now());
    const offset =
      dayish[1] === '后天'
        ? 2
        : dayish[1] === '明天' || dayish[1] === '明日'
          ? 1
          : 0;
    let hour = Number(dayish[3]);
    if (dayish[2] === '下午' || dayish[2] === '晚上')
      hour += hour < 12 ? 12 : 0;
    const iso = makeDate(
      base.getFullYear(),
      base.getMonth() + 1,
      base.getDate() + offset,
      hour,
      Number(dayish[4]),
    );
    if (iso) return iso;
  }

  // For Monday from 11:00 to 12:00 AM KSA / tomorrow 11:00 AM
  const weekday =
    /\b(?:(?:on|for)\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow)\b[^\n]{0,80}?\b(\d{1,2}):(\d{2})\s*(?:(?:to|-|–)\s*\d{1,2}:\d{2}\s*)?(am|pm)?/i.exec(
      text,
    );
  if (weekday) {
    const base = new Date(received);
    if (Number.isNaN(base.getTime())) base.setTime(Date.now());
    const label = weekday[1]!.toLowerCase();
    let dayOffset = 0;
    if (label === 'tomorrow') dayOffset = 1;
    else if (label !== 'today') {
      const names = [
        'sunday',
        'monday',
        'tuesday',
        'wednesday',
        'thursday',
        'friday',
        'saturday',
      ];
      dayOffset = (names.indexOf(label) - base.getDay() + 7) % 7;
    }
    let hour = Number(weekday[2]);
    const period = (weekday[4] ?? '').toUpperCase();
    if (period === 'PM' && hour < 12) hour += 12;
    if (period === 'AM' && hour === 12) hour = 0;
    const tail = text.slice(
      weekday.index + weekday[0].length,
      weekday.index + weekday[0].length + 24,
    );
    let iso: string | null = null;
    if (/(KSA|Riyadh|UTC\+?3)/i.test(tail)) {
      // 沙特时间（UTC+3）换算成绝对时刻。
      const utc = Date.UTC(
        base.getFullYear(),
        base.getMonth(),
        base.getDate() + dayOffset,
        hour - 3,
        Number(weekday[3]),
        0,
      );
      iso = new Date(utc).toISOString();
    } else {
      iso = makeDate(
        base.getFullYear(),
        base.getMonth() + 1,
        base.getDate() + dayOffset,
        hour,
        Number(weekday[3]),
      );
    }
    if (iso) {
      // 当天但时刻已过：按下一周同一时间处理。
      if (new Date(iso).getTime() - base.getTime() < -60 * 60 * 1000) {
        iso = new Date(new Date(iso).getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
      }
      return iso;
    }
  }

  // June 5, 2026 2:00 PM / Jun 5 at 14:00
  const en =
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\s*(?:at\s+)?(\d{1,2}):(\d{2})\s*(AM|PM)?/i.exec(
      text,
    );
  if (en) {
    const month = MONTHS[en[1]!.slice(0, 3).toLowerCase()] ?? 0;
    let hour = Number(en[4]);
    const period = (en[6] ?? '').toUpperCase();
    if (period === 'PM' && hour < 12) hour += 12;
    if (period === 'AM' && hour === 12) hour = 0;
    const iso = makeDate(
      en[3] ? Number(en[3]) : receivedYear,
      month,
      Number(en[2]),
      hour,
      Number(en[5]),
    );
    if (iso) return en[3] ? iso : shiftYear(iso, receivedIso);
  }

  // 6/5/2026 14:00（月/日/年）
  const us = /(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})/.exec(text);
  if (us) {
    const iso = makeDate(
      Number(us[3]),
      Number(us[1]),
      Number(us[2]),
      Number(us[4]),
      Number(us[5]),
    );
    if (iso) return iso;
  }

  return null;
}

/** 判断是否会议邀请，并尽量解析开始时间。 */
/** 去掉邮件头/转发头里的时间行，避免把「发送时间：12月13日 13:22」当成会议时间。 */
function stripMailHeaders(text: string): string {
  return text
    .split('\n')
    .filter(
      (line) =>
        !/^\s*>?\s*(发件人|发送时间|收件人|抄送|密送|主题|日期|From|Sent|To|Cc|Bcc|Subject|Date)\s*[:：]/i.test(
          line,
        ),
    )
    .filter((line) => !/^\s*>?\s*-{6,}\s*$/.test(line))
    .join('\n');
}

export function extractMeeting(
  subject: string,
  text: string,
  receivedAt: string | null,
): MeetingInfo {
  if (!subject && !text) return { isInvite: false, startAt: null };
  if (EXCLUDE.test(subject) && !INVITE.test(subject)) {
    return { isInvite: false, startAt: null };
  }
  const haystack = `${subject}\n${stripMailHeaders(text)}`;
  const invite =
    INVITE.test(haystack) ||
    CONFERENCE.test(haystack) ||
    (/(邀请|出席|参加)/.test(haystack) && MEETING.test(haystack));
  if (!invite) return { isInvite: false, startAt: null };
  return { isInvite: true, startAt: parseStart(haystack, receivedAt) };
}
