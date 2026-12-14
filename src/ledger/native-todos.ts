import { createHash } from 'node:crypto';
import { needsDingTalkReauthorization } from '../dingtalk-read-status.js';
import { object, type DingTalkReader } from '../dws.js';
import { currentApprovalAccount } from '../live-data.js';
import type { TodoCategory, todoCounts } from './todo-groups.js';

export type NativeTodo = {
  category: TodoCategory;
  canOpen?: boolean;
  key: string;
  title: string;
  dueAt: number | null;
  approvalRef?: string;
};
export type NativeList = { items: NativeTodo[]; warning: string; counts?: ReturnType<typeof todoCounts> };
type Card = Pick<NativeTodo, 'key' | 'title' | 'dueAt'> & { id: string };
type Source = Pick<NativeTodo, 'approvalRef' | 'category' | 'canOpen'> & { document?: string };
// 未开放的来源不参与列表和计数，详情入口同样拒绝。
const excludedApp = 'todo_open_suite0vlzk2isjaykbwrj';
const changed = '无法核实当前账号的待办，请刷新重试。';

function single(url: URL, name: string) {
  const values = url.searchParams.getAll(name);
  return values.length === 1 ? values[0] : undefined;
}

function only(url: URL, names: string[]) {
  return !url.hash && [...url.searchParams.keys()].every(key => names.includes(key) && single(url, key));
}

// 财务单据的 affairId 标识当前流程待办。只接受已核对的详情页，拒绝任意跳转参数。
function businessPage(app: URL, corp: string, tag: unknown) {
  if (single(app, 'corpId') !== corp) return;
  const url = 'https://applink.dingtalk.com/page/link?target=panel&url=' + encodeURIComponent(app.href);
  if (tag === 'todo_open_dingklxrikuxr6hk1s1c' && app.origin === 'https://yongyou.simbalink.cn' &&
      app.pathname === '/seeyon/wechat/dingding.do' && only(app, ['method', 'corpId', 'html', 'clientType']) &&
      single(app, 'method') === 'newIndex' && single(app, 'clientType') === 'pc') {
    const html = decodeURIComponent(single(app, 'html') ?? '');
    const match = /^\/seeyon\/collaboration\/collaboration\.do\?method=summary&affairId=(-?\d{1,22})&openFrom=listPending$/.exec(html);
    if (match) return { url, document: 'seeyon:' + match[1], source: 'seeyon' as const };
  }
  if (tag === 'todo_open_suite0bzcyzodvxiz5apv' && app.origin === 'https://atc.eapps.dingtalkcloud.com' &&
      app.pathname === '/dingtalk/mobile/index' && single(app, 'targetPage') === 'atcSheet' &&
      single(app, 'fromScene') === 'fromToDo' && /^[\w-]{1,160}$/.test(single(app, 'taskId') ?? '') &&
      only(app, ['corpId', 'taskId', 'targetPage', 'fromScene', 'dd_progress', 'dd_share', 'showmenu'])) {
    return { url, source: 'attendance' as const };
  }
}

// 仅接受钉钉返回的当前组织入口。
type Destination = { wrongOrg?: boolean; approvalRef?: string; url?: string; source?: 'attendance' | 'seeyon'; document?: string };
function destination(detail: Record<string, unknown>, corp: string): Destination | undefined {
  const pc = object(detail.detailUrl)?.pcUrl;
  if (typeof pc !== 'string') return;
  try {
    const outer = new URL(pc);
    if (outer.protocol !== 'dingtalk:' || outer.host !== 'dingtalkclient' || outer.pathname !== '/page/link') return;
    const app = new URL(single(outer, 'url') ?? '');
    if (app.username || app.password) return;
    const orgs = [...app.searchParams.getAll('corpId'), ...app.searchParams.getAll('corpid')];
    if (orgs.length && (orgs.length !== 1 || orgs[0] !== corp)) return { wrongOrg: true };
    if (app.protocol === 'dingtalk:' && app.host === 'dingtalkclient') {
      // 小程序与第三方应用只提供只读详情，内层组织冲突时也不展示。
      if (app.pathname === '/action/open_mini_app') {
        const query = single(app, 'query');
        if (app.searchParams.has('query') && (!query || query !== 'corpId=' + corp)) return { wrongOrg: true };
      }
      if (app.pathname === '/action/openapp' && app.searchParams.has('redirect_url')) {
        const page = new URL(single(app, 'redirect_url') ?? '');
        const nested = [...page.searchParams.getAll('corpId'), ...page.searchParams.getAll('corpid')];
        if (nested.length && (nested.length !== 1 || nested[0] !== corp)) return { wrongOrg: true };
      }
      return;
    }
    if (app.searchParams.has('corpId')) return businessPage(app, corp, detail.bizTag);
    if (single(app, 'corpid') !== corp) return;
    if (app.origin === 'https://aflow.dingtalk.com' && app.pathname === '/dingtalk/pc/query/pchomepage.htm') {
      const id = single(app, 'procInstId');
      if (id && /^[A-Za-z0-9_-]{1,160}$/.test(id)) return { approvalRef: 'dingtalk-oa://instances/' + id };
      return;
    }
  } catch { return; }
}

function classify(d: Record<string, unknown>, title: string, target?: Destination): Source {
  if (target?.approvalRef) return { category: 'approval', approvalRef: target.approvalRef, canOpen: true };
  if (target?.source === 'seeyon') {
    const finance = /^【表单】\s*(差旅费报销单|费用报销单|汇款申请单)/.test(title);
    return { category: finance ? 'finance' : 'other', document: target.document, canOpen: true };
  }
  if (d.bizTag === 'DingtalkAttendance' || target?.source === 'attendance') {
    return { category: 'attendance', canOpen: !!target?.url };
  }
  return { category: 'other' };
}

export class NativeTodos {
  // 仅在一次连接中记住来源分类。每次展示都从钉钉重新取得执行人列表。
  private sources = new Map<string, Source | null>();
  private pending?: Promise<NativeList>;

  constructor(private client: DingTalkReader, private profile: string, private active: () => boolean) {}

  private async verify() {
    if (!this.active()) throw new Error(changed);
    const current = await currentApprovalAccount(this.client);
    if (!this.active() || current.profile !== this.profile) throw new Error(changed);
  }

  private async cards() {
    await this.verify();
    const response = await this.client.executorTodos(this.profile);
    const data = object(response.data);
    if (response.ok !== true || !Array.isArray(data?.todos) || typeof data.complete !== 'boolean') throw new Error(changed);
    const cards = new Map<string, Card>();
    let partial = !data.complete || data.count !== data.todos.length;
    for (const value of data.todos) {
      const row = object(value);
      const id = row?.taskId;
      const title = row?.subject;
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(id) ||
          typeof title !== 'string' || !title.trim() || row?.finalStatusStage !== 0) {
        partial = true;
        continue;
      }
      const key = createHash('sha256').update(JSON.stringify([this.profile, id, title])).digest('hex');
      const due = row.dueTime;
      const dueAt = typeof due === 'number' && due > 0 && Number.isFinite(new Date(due).getTime()) ? due : null;
      const previous = cards.get(id);
      if (previous && (previous.dueAt ?? Infinity) <= (dueAt ?? Infinity)) continue;
      cards.set(id, { key, title, dueAt, id });
    }
    return { cards: [...cards.values()], partial };
  }

  private async detail(card: Card) {
    const result = await this.client.todoDetail(this.profile, card.id);
    const d = object(object(result.result)?.todoDetailModel);
    if (result.success !== true || !d || d.taskId !== card.id || d.subject !== card.title ||
        d.isDone !== false || d.tenantType !== 'org' || !d.orgId || String(d.orgId) !== d.tenantId) throw new Error(changed);
    return d;
  }

  list(): Promise<NativeList> {
    return this.pending ??= this.load().finally(() => { this.pending = undefined; });
  }

  private async load(): Promise<NativeList> {
    let { cards, partial } = await this.cards();
    const sources = new Map<string, Source | null>();
    const missing = cards.filter(card => {
      const source = this.sources.get(card.key);
      if (source === undefined) return true;
      sources.set(card.key, source);
      return false;
    });
    // 每轮限制详情请求数量，长列表在后续刷新时继续核实。
    const deadline = Date.now() + 20_000;
    for (let i = 0; i < Math.min(48, missing.length) && Date.now() < deadline; i += 4) {
      if (!this.active()) throw new Error(changed);
      await Promise.all(missing.slice(i, i + 4).map(async card => {
        try {
          const d = await this.detail(card);
          if (d.bizTag === excludedApp) {
            sources.set(card.key, null);
            return;
          }
          const target = destination(d, this.profile.split(':')[0]!);
          if (target?.wrongOrg) return;
          sources.set(card.key, classify(d, card.title, target));
        } catch (error) {
          if (needsDingTalkReauthorization(error)) throw error;
        }
      }));
    }
    // 首次核对来源可能较慢，期间已转交或已完成的任务不能留在结果里。
    if (missing.length) {
      const latest = await this.cards();
      cards = latest.cards;
      partial ||= latest.partial;
      const current = new Set(cards.map(card => card.key));
      for (const key of sources.keys()) if (!current.has(key)) sources.delete(key);
    }
    await this.verify();
    this.sources = sources;
    const distinct = new Map<string, NativeTodo>();
    for (const { key, title, dueAt } of cards) {
      const source = sources.get(key);
      if (!source) continue;
      const { document, ...fields } = source;
      const id = document ?? fields.approvalRef ?? key;
      const previous = distinct.get(id);
      if (!previous || (dueAt ?? Infinity) < (previous.dueAt ?? Infinity)) {
        distinct.set(id, { key, title, dueAt, ...fields });
      }
    }
    const items = [...distinct.values()].sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity));
    const warning = [partial ? '钉钉只返回了部分待办' : '',
      cards.length > sources.size ? `${cards.length - sources.size} 项来源待核实，暂未显示，请刷新` : '']
      .filter(Boolean).join('。');
    return { items, warning };
  }

  private async verified(key: string) {
    const find = async () => (await this.cards()).cards.find(card => card.key === key);
    const card = await find();
    if (!card) throw new Error(changed);
    const d = await this.detail(card);
    const target = destination(d, this.profile.split(':')[0]!);
    if (target?.wrongOrg) {
      this.sources.delete(key);
      throw new Error(changed);
    }
    const previous = this.sources.get(key);
    if (previous === null || d.bizTag === excludedApp) throw new Error(changed);
    const current = classify(d, card.title, target);
    if (previous && (previous.category !== current.category || previous.document !== current.document ||
        previous.approvalRef !== current.approvalRef)) {
      this.sources.delete(key);
      throw new Error(changed);
    }
    // 详情也可能对参与者可见，打开前重新核对执行人身份。
    if (!await find()) throw new Error(changed);
    await this.verify();
    return { card, d, target };
  }

  async open(key: string) {
    const { d, target } = await this.verified(key);
    if (target?.approvalRef) return { approvalRef: target.approvalRef };
    if (target?.url) return { url: target.url };
    return { description: typeof d.description === 'string' ? d.description : '' };
  }
}
