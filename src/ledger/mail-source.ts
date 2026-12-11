/**
 * 邮件源：把邮件插件暴露的只读资源面（`email://`）翻成台账要的候选任务。
 *
 * 这里不碰 IMAP、不存密码：账号、文件夹、正文都从 `ctx.access` 读取，
 * 与助手、侧栏资源树用的是同一份实现。台账只维护「读到哪个 uid」的游标，
 * 避免重复判定。
 */
import type { Item, Log, ResourceAccess } from '@work-studio/sdk';

import {
  isNoiseMail,
  type ClassificationInput,
  type ClassificationOutcome,
} from './classifier.ts';
import { labelOf } from './types.ts';
import type { LedgerStore } from './store.ts';
import type { LedgerConfig, SyncResult } from './types.ts';
import { splitAddress, threadKey, toIso } from './types.ts';

export interface SyncDeps {
  access: ResourceAccess;
  store: LedgerStore;
  config: LedgerConfig;
  log: Log;
  classify: (input: ClassificationInput) => Promise<ClassificationOutcome>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function uidOf(ref: string): number {
  const tail = ref.slice(ref.lastIndexOf('/') + 1);
  const uid = Number(tail);
  return Number.isSafeInteger(uid) && uid > 0 ? uid : 0;
}

function folderNameOf(entryName: string): string {
  return entryName.trim() || 'INBOX';
}

function accountIdOf(ref: string): string {
  return ref.replace(/^email:\/\//, '').split('/')[0] ?? '';
}

/** 邮件插件是软依赖：它没装/没激活时返回可读的错误，而不是让同步崩掉。 */
export async function syncMail(deps: SyncDeps): Promise<SyncResult> {
  const result: SyncResult = {
    accounts: 0,
    scanned: 0,
    added: 0,
    skipped: 0,
    failed: 0,
    errors: [],
    newTaskIds: [],
    finishedAt: new Date().toISOString(),
  };

  let accounts: Awaited<ReturnType<ResourceAccess['ls']>> = [];
  try {
    accounts = await deps.access.ls('email://');
  } catch (error) {
    result.errors.push(
      `邮件插件未就绪（${error instanceof Error ? error.message : String(error)}）。请先在插件面板安装并启用「邮件」插件。`,
    );
    return result;
  }

  const merged = deps.store.collapseThreads();
  if (merged > 0) deps.log.info(`同一会话的重复待办已合并 ${merged} 条`);
  // 同一会话只落一条待办：已有的打开/已忽略线程不再重复建。
  const seenThreads = new Set(
    deps.store
      .list({ status: 'all', limit: 500 })
      .filter((task) => task.status !== 'done')
      .map((task) => threadKey(task.subject))
      .filter(Boolean),
  );
  const cutoff = Date.now() - deps.config.scanDays * 24 * 60 * 60 * 1000;
  const wanted = new Set(deps.config.folders.map((name) => name.toLowerCase()));
  wanted.add('inbox');

  outer: for (const account of accounts) {
    result.accounts += 1;
    const accountRef = account.ref;
    const accountId = accountIdOf(accountRef);
    if (!accountId) continue;

    let folders: Awaited<ReturnType<ResourceAccess['ls']>> = [];
    try {
      folders = await deps.access.ls(accountRef);
    } catch (error) {
      result.errors.push(
        `账号「${account.name}」读取文件夹失败：${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }

    for (const folder of folders) {
      const folderName = folderNameOf(folder.name);
      if (!wanted.has(folderName.toLowerCase())) continue;

      const folderRef = folder.ref;
      let items: Item[] = [];
      try {
        items = await deps.access.read(folderRef, {
          limit: deps.config.scanLimitPerFolder,
        });
      } catch (error) {
        result.errors.push(
          `文件夹「${folderName}」读取失败：${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }

      const ordered = items
        .map((item) => ({
          item,
          ref: text(item.ref) || String(item.locator ?? ''),
        }))
        .filter((entry) => uidOf(entry.ref) > 0)
        .map((entry) => ({ ...entry, uid: uidOf(entry.ref) }))
        .sort((a, b) => a.uid - b.uid);

      let lastUid = deps.store.cursor(accountId, folderName);

      for (const entry of ordered) {
        if (entry.uid <= lastUid) continue;

        const date = toIso(entry.item.date);
        // 首次同步只回看窗口内的邮件；更早的直接把游标推过去，不再判定。
        if (date && Date.parse(date) < cutoff) {
          lastUid = entry.uid;
          result.skipped += 1;
          continue;
        }

        result.scanned += 1;
        const subject = text(entry.item.title) || '(无主题)';
        const from = splitAddress(text(entry.item.from));
        const snippet = text(entry.item.text);

        if (isNoiseMail(from.addr, subject, snippet)) {
          lastUid = entry.uid;
          result.skipped += 1;
          continue;
        }

        let body = snippet;
        try {
          const full = await deps.access.read(entry.ref);
          const fetched = full.map((item) => text(item.text)).find(Boolean);
          if (fetched) body = fetched;
        } catch (error) {
          // 正文没读到就先停在这一封，下次同步重试，游标不越过它。
          result.failed += 1;
          result.errors.push(
            `读取正文失败（${subject}）：${error instanceof Error ? error.message : String(error)}`,
          );
          break;
        }

        if (result.added >= deps.config.maxNewPerSync) break outer;

        let decision: ClassificationOutcome;
        try {
          decision = await deps.classify({
            fromName: from.name,
            fromAddr: from.addr,
            subject,
            text: body.slice(0, 4000),
            date,
          });
        } catch (error) {
          deps.log.warn(`判定失败（${subject}）：${String(error)}`);
          result.failed += 1;
          lastUid = entry.uid;
          continue;
        }

        if (!decision.needsAction) {
          lastUid = entry.uid;
          result.skipped += 1;
          continue;
        }

        const key = threadKey(subject);
        if (seenThreads.has(key)) {
          lastUid = entry.uid;
          result.skipped += 1;
          continue;
        }

        const inserted = deps.store.insert({
          externalRef: entry.ref,
          sourceType: 'email',
          account: accountId,
          folder: folderName,
          uid: entry.uid,
          fromName: from.name,
          fromAddr: from.addr,
          subject,
          receivedAt: date,
          title: decision.title,
          summary: decision.summary,
          taskType: decision.taskType,
          typeLabel: labelOf(deps.config.labels, decision.taskType),
          kind: decision.kind,
          needsAction: true,
          confidence: decision.confidence,
          priority: decision.priority,
          dueAt: decision.dueAt,
          classification: decision.source,
        });
        if (inserted) {
          seenThreads.add(key);
          result.added += 1;
          result.newTaskIds.push(inserted);
        } else result.skipped += 1;

        lastUid = entry.uid;
        await sleep(120);
      }

      if (lastUid > 0) deps.store.setCursor(accountId, folderName, lastUid);
    }
  }

  return result;
}
