/**
 * 每日便签：把 db 里的任务投影成一份 markdown（`notes/YYYY-MM-DD.md`）。
 *
 * 规则（来自「消息待办」方案）：
 * - db 是真相源，便签是投影；每条任务带 `^t-<id>` 锚点，勾选可回写 db。
 * - 用户手写的、不带锚点的行保留在「手记」区，重写时原样带回。
 * - 跨天不搬运任务：新一天只把昨日未完成且有截止的标成「逾期」，不自动改归属。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { TaskRow } from './types.ts';

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

/** 便签里手动添加的一条（不是任务，不写 db）。 */
export type ManualItem = { done: boolean; text: string };

export function localDateKey(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function dateKeyOf(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return localDateKey(date);
}

function timeOf(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${String(date.getHours()).padStart(2, '0')}:${String(
    date.getMinutes(),
  ).padStart(2, '0')}`;
}

function headingOf(dateKey: string): string {
  const date = new Date(`${dateKey}T00:00:00`);
  return `${dateKey} 周${WEEKDAYS[date.getDay()]}`;
}

function lineOf(task: TaskRow): string {
  const done = task.status === 'done';
  const anchor = ` ^t-${task.id}`;
  if (task.kind === 'meeting') {
    return `- [${done ? 'x' : ' '}] ${timeOf(task.dueAt)} ${task.title}${anchor}`;
  }
  const time = timeOf(task.dueAt);
  return `- [${done ? 'x' : ' '}] ${time ? `${time} ` : ''}${task.title}${anchor}`;
}

function isTodoOpen(task: TaskRow): boolean {
  return task.status === 'open' || task.status === 'doing';
}

export function buildNote(
  tasks: TaskRow[],
  dateKey: string,
  handNotes: string[] = [],
  manual: ManualItem[] = [],
): string {
  const today = `${dateKey}`;
  const tomorrowDate = new Date(`${dateKey}T00:00:00`);
  tomorrowDate.setDate(tomorrowDate.getDate() + 1);
  const tomorrow = localDateKey(tomorrowDate);

  const bucket = (predicate: (task: TaskRow) => boolean) =>
    tasks.filter(predicate).sort((a, b) => {
      const at = a.dueAt ? Date.parse(a.dueAt) : Number.MAX_SAFE_INTEGER;
      const bt = b.dueAt ? Date.parse(b.dueAt) : Number.MAX_SAFE_INTEGER;
      return at - bt;
    });

  // 今天要做：没有截止（待安排也先放今天）或截止不晚于今天；明天/以后单独放。
  const scheduledToday = (task: TaskRow) => {
    const key = dateKeyOf(task.dueAt);
    return !key || key <= today;
  };

  const overdue = bucket((task) => {
    const key = dateKeyOf(task.dueAt);
    return isTodoOpen(task) && Boolean(key) && key < today;
  });
  const todayItems = bucket(
    (task) => isTodoOpen(task) && scheduledToday(task) && !overdue.includes(task),
  );
  const tomorrowItems = bucket(
    (task) => isTodoOpen(task) && dateKeyOf(task.dueAt) === tomorrow,
  );
  const doneToday = bucket(
    (task) => task.status === 'done' && dateKeyOf(task.updatedAt) === today,
  );

  const lines: string[] = [`# ${headingOf(dateKey)}`, ''];
  const pushSection = (title: string, items: TaskRow[], hint = '') => {
    if (items.length === 0) return;
    lines.push(`## ${title}`, '');
    if (hint) lines.push(hint, '');
    for (const task of items) lines.push(lineOf(task));
    lines.push('');
  };

  pushSection('今日', todayItems);
  pushSection('逾期', overdue, '过了截止时间还没划掉，处理或改期。');
  pushSection('明天', tomorrowItems);
  pushSection('今日完成', doneToday);
  if (manual.length > 0) {
    lines.push('## 便签', '');
    for (const item of manual) {
      lines.push(`- [${item.done ? 'x' : ' '}] ${item.text}`);
    }
    lines.push('');
  }
  if (handNotes.length > 0) {
    lines.push('## 手记', '', ...handNotes, '');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

/** 读取旧便签里的「手记」区（不带任务锚点的行）。 */
export function readHandNotes(notesDir: string, dateKey: string): string[] {
  const path = join(notesDir, `${dateKey}.md`);
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf8').split('\n');
  const start = lines.findIndex((line) => line.trim() === '## 手记');
  if (start < 0) return [];
  return lines
    .slice(start + 1)
    .filter((line) => !line.includes('^t-'))
    .map((line) => line.trim())
    .filter(Boolean);
}

/** 读取旧便签「便签」区里手动加的行（不含任务锚点）。 */
export function readManualItems(notesDir: string, dateKey: string): ManualItem[] {
  const path = join(notesDir, `${dateKey}.md`);
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf8').split('\n');
  const start = lines.findIndex((line) => line.trim() === '## 便签');
  if (start < 0) return [];
  const items: ManualItem[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('## ')) break;
    const match = line.match(/^- \[( |x)\] (.*)$/);
    if (!match) continue;
    const text = match[2]!.trim();
    if (!text || text.includes('^t-')) continue;
    items.push({ done: match[1] === 'x', text });
  }
  return items;
}

function sectionRange(
  lines: string[],
  heading: string,
): { start: number; end: number } | null {
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start < 0) return null;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index]!.startsWith('## ')) {
      end = index;
      break;
    }
  }
  return { start, end };
}

/** 在「便签」区追加一条，保留其他内容与顺序。 */
export function addManualItem(markdown: string, text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) throw new Error('便签内容不能为空');
  const lines = markdown.split('\n');
  let range = sectionRange(lines, '## 便签');
  if (!range) {
    const hand = sectionRange(lines, '## 手记');
    const at = hand ? hand.start : lines.length;
    lines.splice(at, 0, '## 便签', '');
    range = { start: at, end: at + 2 };
  }
  let insertAt = range.end;
  while (insertAt > range.start + 1 && lines[insertAt - 1]!.trim() === '') {
    insertAt -= 1;
  }
  lines.splice(insertAt, 0, `- [ ] ${clean}`);
  return lines.join('\n');
}

/** 勾选/取消勾选手动便签（只改这一行）。 */
export function toggleManualItem(
  markdown: string,
  text: string,
  done: boolean,
): string {
  const target = text.trim();
  const lines = markdown.split('\n').map((line) => {
    const match = line.match(/^- \[( |x)\] (.*)$/);
    if (!match) return line;
    if (match[2]!.trim() !== target) return line;
    return `- [${done ? 'x' : ' '}] ${match[2]!}`;
  });
  return lines.join('\n');
}

export function writeNote(
  notesDir: string,
  dateKey: string,
  markdown: string,
): string {
  mkdirSync(notesDir, { recursive: true });
  const path = join(notesDir, `${dateKey}.md`);
  writeFileSync(path, markdown, 'utf8');
  return path;
}
