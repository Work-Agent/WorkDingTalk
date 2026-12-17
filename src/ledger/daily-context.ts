import type { FocusCard } from './workday.ts';

type Input = { [key: string]: unknown };
type Emit = (
  name: string,
  marker: { workspaceId: string; id: string; index?: number },
) => void;
const key = /^[a-f0-9-]{36}$/;

// 只在可见的日清页和同一工作区助手间短暂传递焦点。事件不携带任务、账号或正文。
export class DailyContext {
  private cards = new Map<
    string,
    { id: string; expires: number; card: FocusCard; draft?: string }
  >();

  clear() {
    this.cards.clear();
  }

  run(input: Input, emit: Emit, now = Date.now()) {
    const { operation, workspaceId, id } = input;
    if (
      typeof workspaceId !== 'string' ||
      !workspaceId ||
      workspaceId.length > 256
    )
      throw Error('缺少工作区');
    for (const [ws, entry] of this.cards)
      if (entry.expires <= now) this.cards.delete(ws);
    if (operation === 'request') {
      emit('dailyRequest', { workspaceId, id: '' });
      return {};
    }
    if (typeof id !== 'string' || !key.test(id)) throw Error('无效的日清标记');
    const marker = { workspaceId, id };
    if (operation === 'show') {
      if (typeof input.payload !== 'string' || input.payload.length > 4096)
        throw Error('焦点信息无效');
      const card: FocusCard = JSON.parse(input.payload);
      if (
        !Array.isArray(card?.picks) ||
        card.picks.length > 3 ||
        !card.picks.every(
          (p) => typeof p?.title === 'string' && typeof p.reason === 'string',
        ) ||
        typeof card.role !== 'string' ||
        typeof card.next !== 'string' ||
        typeof card.partial !== 'boolean' ||
        ![card.count, card.meetings, card.late].every(
          (n) => Number.isSafeInteger(n) && n >= 0,
        )
      )
        throw Error('焦点信息无效');
      this.cards.set(workspaceId, { id, card, expires: now + 95_000 });
      emit('dailyFocus', marker);
      return {};
    }
    const entry = this.cards.get(workspaceId);
    if (!entry || entry.id !== id) throw Error('今日工作台已更新，请重新选择');
    if (operation === 'hide') {
      this.cards.delete(workspaceId);
      emit('dailyBlur', marker);
    } else if (operation === 'read') {
      emit('dailyAttached', marker);
      return entry.card;
    } else if (operation === 'detach') {
      emit('dailyDetached', marker);
    } else if (operation === 'locate') {
      const index = input.index;
      if (
        typeof index !== 'number' ||
        !Number.isInteger(index) ||
        index < -1 ||
        index >= entry.card.picks.length
      )
        throw Error('焦点不存在');
      emit('dailyLocate', { ...marker, index });
    } else if (operation === 'draft') {
      if (
        typeof input.payload !== 'string' ||
        !input.payload ||
        input.payload.length > 600
      )
        throw Error('草稿无效');
      entry.draft = input.payload;
      emit('dailyDraft', marker);
    } else if (operation === 'takeDraft') {
      const prompt = entry.draft;
      delete entry.draft;
      return { prompt };
    } else throw Error('未知的工作台操作');
    return {};
  }
}
