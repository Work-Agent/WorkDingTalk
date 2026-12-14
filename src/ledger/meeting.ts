/**
 * 会议邀请识别与时间解析（纯本地正则）。
 *
 * 正文是纯文本；.ics 只在两种情况可见：正文里粘贴的 iCalendar 文本，
 * 或用户已保存到附件的 .ics 文件（有可读 ref）。未保存的附件字节拿不到。
 * 识别到邀请但没有解析出时间时，依然算会议待办，只是不排「会前提醒」。
 */
export interface MeetingInfo {
  isInvite: boolean;
  /** 会议开始时间（ISO）；识别不到时为 null。 */
  startAt: string | null;
  /** 会议标题：优先 .ics SUMMARY，其次正文「会议主题/主题」，最后回退邮件主题。 */
  title: string | null;
}

export interface IcsMeeting {
  title: string | null;
  startAt: string | null;
  location: string | null;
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
  const wall = Date.UTC(year, month - 1, day, hour, minute, 0);
  const probe = new Date(wall);
  if (Number.isNaN(probe.getTime())) return null;
  // 日期不存在的（如 2 月 30 日）会在构造时进位，这里挡掉。
  if (probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;
  return new Date(fromWall(wall, SHANGHAI)).toISOString();
}

function shiftYear(iso: string, receivedIso: string | null): string {
  const date = new Date(iso);
  const received = receivedIso ? new Date(receivedIso) : new Date();
  if (Number.isNaN(received.getTime())) return iso;
  // 「6 月 5 日」这类不带年份的写法：早于收件时间一天以上，视为下一年。
  if (date.getTime() < received.getTime() - 24 * 60 * 60 * 1000) {
    const wall = new Date(wallClockMs(date.getTime(), SHANGHAI));
    wall.setUTCFullYear(wall.getUTCFullYear() + 1);
    date.setTime(fromWall(wall.getTime(), SHANGHAI));
  }
  return date.toISOString();
}

function parseStart(text: string, receivedIso: string | null): string | null {
  const receivedYear = zonedDate(receivedIso).year;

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
    const base = zonedDate(receivedIso);
    const offset =
      dayish[1] === '后天'
        ? 2
        : dayish[1] === '明天' || dayish[1] === '明日'
          ? 1
          : 0;
    let hour = Number(dayish[3]);
    if (dayish[2] === '下午' || dayish[2] === '晚上')
      hour += hour < 12 ? 12 : 0;
    if (hour <= 23) {
      const wall = Date.UTC(
        base.year,
        base.month - 1,
        base.day + offset,
        hour,
        Number(dayish[4]),
      );
      return new Date(fromWall(wall, SHANGHAI)).toISOString();
    }
  }

  // For Monday from 11:00 to 12:00 AM KSA / tomorrow 11:00 AM
  const weekday =
    /\b(?:(?:on|for)\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow)\b[^\n]{0,80}?\b(\d{1,2}):(\d{2})\s*(?:(?:to|-|–)\s*\d{1,2}:\d{2}\s*)?(am|pm)?/i.exec(
      text,
    );
  if (weekday) {
    const base = zonedDate(receivedIso);
    const parsedReceived = receivedIso ? Date.parse(receivedIso) : Number.NaN;
    const receivedMs = Number.isNaN(parsedReceived) ? Date.now() : parsedReceived;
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
      dayOffset = (names.indexOf(label) - base.weekday + 7) % 7;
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
        base.year,
        base.month - 1,
        base.day + dayOffset,
        hour - 3,
        Number(weekday[3]),
        0,
      );
      iso = new Date(utc).toISOString();
    } else {
      iso = makeDate(
        base.year,
        base.month,
        base.day + dayOffset,
        hour,
        Number(weekday[3]),
      );
    }
    if (iso) {
      // 当天但时刻已过：按下一周同一时间处理。
      if (new Date(iso).getTime() - receivedMs < -60 * 60 * 1000) {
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


const ICS_HINT = /BEGIN:(?:VCALENDAR|VEVENT)/i;

/** 把 .ics 的带参数属性行折叠成一行：`DTSTART;TZID=Asia/Shanghai:20261215T143000`。 */
function icsProperty(
  lines: string[],
  name: string,
): { value: string; params: string } | null {
  const prefix = name.toUpperCase();
  for (const line of lines) {
    const upper = line.toUpperCase();
    if (!upper.startsWith(prefix)) continue;
    const next = upper[prefix.length];
    if (next !== ':' && next !== ';') continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    return { value: line.slice(colon + 1), params: line.slice(prefix.length, colon) };
  }
  return null;
}

function unescapeIcs(value: string): string {
  return value
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim();
}

function wallClockMs(ms: number, zone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(ms));
  const value = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value ?? 0);
  return Date.UTC(
    value('year'),
    value('month') - 1,
    value('day'),
    value('hour'),
    value('minute'),
    value('second'),
  );
}

/** 业务时区：没有时区信息的墙上时间一律按上海时间解释，与宿主机时区无关。 */
const SHANGHAI = 'Asia/Shanghai';

/** 把某时区的墙上时间换算成绝对时刻。 */
function fromWall(wall: number, zone: string): number {
  let guess = wall;
  for (let i = 0; i < 2; i += 1) {
    guess = wall - (wallClockMs(guess, zone) - guess);
  }
  return guess;
}

/** 绝对时刻在上海日历里的年月日与星期。 */
function zonedDate(iso: string | null): {
  year: number;
  month: number;
  day: number;
  weekday: number;
} {
  const parsed = iso ? Date.parse(iso) : Number.NaN;
  const wall = wallClockMs(Number.isNaN(parsed) ? Date.now() : parsed, SHANGHAI);
  const date = new Date(wall);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    weekday: date.getUTCDay(),
  };
}

/** 把 `20261215T143000` 这类墙上时间按 TZID 换算成绝对时刻。 */
function icsInstant(raw: string, tzid: string | null): string | null {
  const match =
    /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?)?(Z)?$/i.exec(raw.trim());
  if (!match) return null;
  // 全天事件（没有 T 时刻）不参与会前提醒。
  if (!match[4]) return null;
  const wall = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    0,
  );
  if (match[7]) return new Date(wall).toISOString();
  // 无 TZID 的 floating time 按业务时区（上海）解释，不能跟着宿主机时区走。
  const zone = tzid?.trim() || SHANGHAI;
  try {
    return new Date(fromWall(wall, zone)).toISOString();
  } catch {
    return new Date(fromWall(wall, SHANGHAI)).toISOString();
  }
}

/**
 * 解析邮件里夹带的 iCalendar 文本（正文粘贴的 .ics 或已保存附件的文本）。
 * 邮件插件只给正文纯文本，未保存的 .ics 附件拿不到内容，这里只覆盖文本形态。
 */
export function parseIcs(text: string): IcsMeeting | null {
  if (!ICS_HINT.test(text)) return null;
  const unfolded = text.replace(/\r?\n[ \t]/g, '').replace(/\r?\n/g, '\n');
  // 邮件插件的纯文本会把换行折成空格：在属性名前补回换行。
  const repaired = unfolded.replace(
    /\s+(?=(?:BEGIN|END|SUMMARY|DTSTART|DTEND|LOCATION|DESCRIPTION|UID|ORGANIZER|ATTENDEE|RECURRENCE-ID|RRULE|EXDATE)[;:=])/gi,
    '\n',
  );
  const lines = repaired.split('\n').map((line) => line.trim());
  const start = icsProperty(lines, 'DTSTART');
  const summary = icsProperty(lines, 'SUMMARY');
  const location = icsProperty(lines, 'LOCATION');
  const tzid = start?.params.match(/TZID=([^;]+)/i)?.[1] ?? null;
  return {
    title: summary ? unescapeIcs(summary.value) || null : null,
    startAt: start ? icsInstant(start.value, tzid) : null,
    location: location ? unescapeIcs(location.value) || null : null,
  };
}

const FORWARD_PREFIX =
  /^(?:(?:回复|答复|转发|转寄|回覆|Re|RE|Fwd|FWD|FW|Aw|SV)\s*[:：]\s*)+/;

/** 去掉转发/回复前缀，得到干净的邮件主题。 */
export function cleanMailSubject(subject: string): string {
  return subject.replace(FORWARD_PREFIX, '').trim();
}

function tidyTitle(value: string): string | null {
  const title = value
    .replace(/^[「“"'《【\[]+/, '')
    .replace(/[」”"'》】\]]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!title) return null;
  if (title.length > 80) return null;
  if (/https?:\/\//i.test(title)) return null;
  if (/^(?:会议|meeting|invitation|invite|邀请)$/i.test(title)) return null;
  return title;
}

/** 从正文抓会议标题；抓不到由调用方回退邮件主题。 */
export function extractMeetingTitle(
  body: string,
  ics: IcsMeeting | null,
): string | null {
  if (ics?.title) return ics.title;
  const lines = body.split(/\r?\n/).slice(0, 60);
  const patterns: RegExp[] = [
    /^\s*(?:会议主题|会议名称|会议标题|主题|标题)\s*[:：]\s*(.+?)\s*$/,
    /^\s*(?:SUMMARY|Subject|Meeting|Title)\s*[:：]\s*(.+?)\s*$/i,
    /邀请你(?:参加|出席|加入)\s*[「“"《【]?([^」”"》】\n]{2,80})/,
    /邀请参加\s*[「“"《【]?([^」”"》】\n]{2,80})/,
    /invite(?:s|d)?\s+you\s+to\s+(?:join\s+)?([^,\n]{2,80}?)(?:\s+(?:on|at|for)\b|$)/i,
  ];
  for (const pattern of patterns) {
    for (const line of lines) {
      const match = pattern.exec(line);
      if (!match) continue;
      const title = tidyTitle(match[1] ?? '');
      if (title) return title;
    }
  }
  return null;
}

export function extractMeeting(
  subject: string,
  text: string,
  receivedAt: string | null,
): MeetingInfo {
  if (!subject && !text) return { isInvite: false, startAt: null, title: null };
  const body = stripMailHeaders(text);
  const ics = parseIcs(text);
  if (EXCLUDE.test(subject) && !INVITE.test(subject) && !ics) {
    return { isInvite: false, startAt: null, title: null };
  }
  const haystack = `${subject}\n${body}`;
  const invite =
    INVITE.test(haystack) ||
    CONFERENCE.test(haystack) ||
    Boolean(ics) ||
    (/(邀请|出席|参加)/.test(haystack) && MEETING.test(haystack));
  if (!invite) return { isInvite: false, startAt: null, title: null };
  const title =
    extractMeetingTitle(body, ics) ?? (cleanMailSubject(subject) || null);
  return {
    isInvite: true,
    startAt: ics?.startAt ?? parseStart(haystack, receivedAt),
    title,
  };
}
