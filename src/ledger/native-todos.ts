import { createHash, randomUUID } from 'node:crypto';
import { needsDingTalkReauthorization } from '../dingtalk-read-status.js';
import { object, type DingTalkReader } from '../dws.js';
import { currentApprovalAccount } from '../live-data.js';
import type { TodoCategory, todoCounts } from './todo-groups.js';

export type NativeTodo = {
  category: TodoCategory;
  canOpen?: boolean;
  canDelete?: boolean;
  key: string;
  title: string;
  dueAt: number | null;
  stage?: string;
  createdAt?: number | null;
  approvalRef?: string;
};
export type NativeList = { items: NativeTodo[]; warning: string; counts?: ReturnType<typeof todoCounts> };
type Card = Pick<NativeTodo, 'key' | 'title' | 'dueAt'> & { id: string };
type Source = Pick<NativeTodo, 'stage' | 'approvalRef' | 'category' | 'canOpen'> & { document?: string; solo?: boolean; createdAt?: number | null };
export type DeletePreview = {
  confirmationSecret: string;
  title: string;
  createdAt: number | null;
  dueAt: number | null;
  account: string;
};
const cannotDelete = '仅能删除本人创建、本人执行且没有其他参与人的未完成待办，请刷新核对。';
const denied = '钉钉未允许删除这条待办，请在钉钉中查看处理方式。';
const unconfirmed = '删除结果未确认，请先在钉钉中核对，避免重复删除。';

// 待办内部 ID 和组织工号不同。创建人身份由当前组织的 creator 查询核实，详情只比较同一套待办 ID。
function onlyCreator(d: Record<string, unknown>) {
  const owner = d.creatorId;
  if (typeof owner !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(owner)) return false;
  const samePerson = (info: unknown) => {
    const id = object(info)?.userId;
    return id === owner || (Number.isSafeInteger(id) && String(id) === owner);
  };
  const alone = (ids: unknown, infos: unknown, required: boolean) =>
    Array.isArray(ids) && ids.length <= 1 && (!required || ids.length === 1) &&
    ids.every(id => id === owner) && (infos === undefined || (Array.isArray(infos) &&
      infos.every(samePerson)));
  return (d.creatorInfo === undefined || samePerson(d.creatorInfo)) &&
    alone(d.executorIds, d.executorInfos, true) && alone(d.participantIds, d.participantInfos, false);
}

const assessmentApp = 'todo_open_suite0vlzk2isjaykbwrj';
const changed = '无法核实当前账号的待办，请刷新重试。';

function stage(title: string) {
  if (/审批/.test(title)) return '考核审批';
  if (/指标/.test(title) && /确认/.test(title)) return '指标确认';
  if (/自评/.test(title)) return '待自评';
  if (/评分|打分/.test(title)) return '待评分';
  if (/确认/.test(title)) return '待确认';
  return '其他考核';
}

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

// 仅接受钉钉返回的当前组织入口。考核目标员工的 userId 并非执行人的身份凭据。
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
    if (app.searchParams.has('corpId')) return businessPage(app, corp, detail.bizTag);
    if (single(app, 'corpid') !== corp) return;
    if (app.origin === 'https://aflow.dingtalk.com' && app.pathname === '/dingtalk/pc/query/pchomepage.htm') {
      const id = single(app, 'procInstId');
      if (id && /^[A-Za-z0-9_-]{1,160}$/.test(id)) return { approvalRef: 'dingtalk-oa://instances/' + id };
      return;
    }
    if (app.protocol !== 'dingtalk:' || app.host !== 'dingtalkclient' ||
        app.pathname !== '/action/openapp') return;
    const page = new URL(single(app, 'redirect_url') ?? '');
    if (page.searchParams.has('corpid') && single(page, 'corpid') !== corp) return { wrongOrg: true };
    if (detail.bizTag !== assessmentApp || page.origin !== 'https://app3769.eapps.dingtalkcloud.com' || page.username || page.password ||
        page.pathname !== '/yw/project/performance/pc/index.html' || single(page, 'corpid') !== corp ||
        !page.hash.startsWith('#/handle?')) return;
    const params = new URLSearchParams(page.hash.slice('#/handle?'.length));
    if (!params.get('newsId') || [...params.keys()].some(key =>
      !['newsId', 'fromType', 'checkRsId', 'processId', 'userName', 'userId', 'queryId'].includes(key) ||
      params.getAll(key).length !== 1) || [...page.searchParams.keys()].some(key =>
      !['corpid', 'appid', 'suiteid', 'isNotice'].includes(key) || !single(page, key))) return;
    return { url: page.href };
  } catch { return; }
}

function classify(d: Record<string, unknown>, title: string, target?: Destination): Source {
  if (d.bizTag === assessmentApp) return { category: 'assessment', stage: stage(title), canOpen: !!target?.url };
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
  private sources = new Map<string, Source>();
  private pending?: Promise<NativeList>;
  private confirmations = new Map<string, { secret: string; revision: string; expires: number }>();
  private deleting = new Set<string>();

  constructor(private client: DingTalkReader, private profile: string, private active: () => boolean) {}

  private async verify() {
    if (!this.active()) throw new Error(changed);
    const current = await currentApprovalAccount(this.client);
    if (!this.active() || current.profile !== this.profile) throw new Error(changed);
  }

  private async cards(role: 'executor' | 'creator' = 'executor') {
    await this.verify();
    const response = await this.client.pendingTodos(this.profile, role);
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
    if (!this.pending) {
      const request = this.load().finally(() => { if (this.pending === request) this.pending = undefined; });
      this.pending = request;
    }
    return this.pending;
  }

  private async load(): Promise<NativeList> {
    let { cards, partial } = await this.cards();
    const sources = new Map<string, Source>();
    const missing = cards.filter(card => {
      const source = this.sources.get(card.key);
      if (source) sources.set(card.key, source);
      return !source;
    });
    // 标题只影响核实顺序。每轮限制详情请求数量，长列表在后续刷新时继续核实。
    const priority = (card: Card) => Number(/考核|绩效|评分|指标/.test(card.title));
    missing.sort((a, b) => priority(b) - priority(a));
    const deadline = Date.now() + 20_000;
    for (let i = 0; i < Math.min(48, missing.length) && Date.now() < deadline; i += 4) {
      if (!this.active()) throw new Error(changed);
      await Promise.all(missing.slice(i, i + 4).map(async card => {
        try {
          const d = await this.detail(card);
          const target = destination(d, this.profile.split(':')[0]!);
          if (target?.wrongOrg) return;
          const createdTime = typeof d.createdTime === 'number' && d.createdTime > 0 ? d.createdTime : null;
          sources.set(card.key, { ...classify(d, card.title, target), solo: d.bizTag !== assessmentApp && onlyCreator(d), createdAt: createdTime });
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
      const { document, solo, ...fields } = source;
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

  // 首页和日清无需读取创建人清单。无法核实删除资格时仍允许查看原有列表。
  async page(): Promise<NativeList> {
    const list = await this.list();
    if (!list.items.some(row => this.sources.get(row.key)?.solo)) return list;
    try {
      const { cards, partial } = await this.cards('creator');
      await this.verify();
      const created = new Set(cards.map(card => card.key));
      const warning = [list.warning, partial ? '创建人清单不完整，部分待办暂不提供删除' : ''].filter(Boolean).join('。');
      return { warning, items: list.items.map(row => created.has(row.key) && this.sources.get(row.key)?.solo
        ? { ...row, canDelete: true } : row) };
    } catch (error) {
      if (needsDingTalkReauthorization(error)) throw error;
      await this.verify();
      return { ...list, warning: [list.warning, '暂时无法核实删除权限，请刷新重试'].filter(Boolean).join('。') };
    }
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
    const current = classify(d, card.title, target);
    if (previous && (previous.category !== current.category || previous.document !== current.document ||
        previous.approvalRef !== current.approvalRef)) {
      this.sources.delete(key);
      throw new Error(changed);
    }
    // 详情也可能对参与者可见，打开前重新核对执行人身份。
    if ((await find())?.dueAt !== card.dueAt) throw new Error(changed);
    await this.verify();
    return { card, d, target };
  }

  private async deletionTarget(key: string) {
    if (!this.sources.get(key)?.solo) throw new Error(cannotDelete);
    const owner = (await this.cards('creator')).cards.find(row => row.key === key);
    if (!owner) throw new Error(cannotDelete);
    const { card, d } = await this.verified(key);
    if (d.bizTag === assessmentApp || !onlyCreator(d)) {
      this.sources.delete(key);
      throw new Error(cannotDelete);
    }
    const revision = createHash('sha256').update(JSON.stringify([key, card.dueAt, d.orgId, d.creatorId,
      d.createdTime, d.modifiedTime, d.dueTime, d.bizTag, d.sourceId, d.description])).digest('hex');
    return { card, revision, createdAt: typeof d.createdTime === 'number' && d.createdTime > 0 ? d.createdTime : null };
  }

  async prepareDelete(key: string) {
    const { card, revision, createdAt } = await this.deletionTarget(key);
    if (this.deleting.has(key)) throw new Error('该待办正在删除，请稍候。');
    const secret = randomUUID();
    for (const [id, item] of this.confirmations) if (item.expires <= Date.now()) this.confirmations.delete(id);
    this.confirmations.set(key, { secret, revision, expires: Date.now() + 120_000 });
    return { confirmationSecret: secret, title: card.title, dueAt: card.dueAt, createdAt };
  }

  async confirmDelete(key: string, secret: string) {
    const preview = this.confirmations.get(key);
    if (!preview || preview.secret !== secret || this.deleting.has(key)) throw new Error('删除确认已失效，请重新选择。');
    this.confirmations.delete(key);
    this.deleting.add(key);
    try {
      const { card, revision } = await this.deletionTarget(key);
      if (revision !== preview.revision || preview.expires <= Date.now() || !this.active()) {
        throw new Error('待办已变化或确认超时，请刷新后重新核对。');
      }
      const reply = await this.client.deleteTodo(this.profile, card.id).catch(() => 'unknown');
      if (reply === 'denied') throw new Error(denied);
      if (reply !== 'accepted') throw new Error(unconfirmed);
      try {
        // 单凭列表消失不能区分完成、转交和删除。成功回执和完整回查都要成立。
        const after = await this.cards();
        await this.verify();
        if (after.partial || after.cards.some(row => row.id === card.id)) throw new Error(unconfirmed);
        this.sources.delete(key);
        return { deleted: true };
      } catch (error) {
        if (needsDingTalkReauthorization(error)) throw error;
        throw new Error(unconfirmed);
      }
    } finally {
      this.pending = undefined;
      this.deleting.delete(key);
    }
  }

  async open(key: string) {
    const { d, target } = await this.verified(key);
    if (target?.approvalRef) return { approvalRef: target.approvalRef };
    if (target?.url) return { url: target.url };
    return { description: typeof d.description === 'string' ? d.description : '' };
  }

  async assessment(key: string) {
    const { card, d, target } = await this.verified(key);
    if (!target?.url || d.bizTag !== assessmentApp) throw new Error('无法核实当前组织的智能考核原单。');
    const params = new URLSearchParams(new URL(target.url).hash.slice('#/handle?'.length));
    const id = (field: string) => {
      const value = params.get(field);
      if (!value || !/^[A-Za-z0-9_-]{1,160}$/.test(value)) throw new Error('原单缺少可核实的考核身份。');
      return value;
    };
    const queryId = id('queryId');
    const checkRsId = id('checkRsId');
    const userId = id('userId');
    const binding = createHash('sha256').update(JSON.stringify([this.profile, key, queryId, checkRsId, userId,
      id('newsId'), id('processId'), d.modifiedTime])).digest('hex');
    return { title: card.title, stage: stage(card.title), binding, queryId, checkRsId, userId,
      self: userId === this.profile.split(':')[1] };
  }
}
