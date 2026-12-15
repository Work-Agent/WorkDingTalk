import { createHash, randomUUID } from 'node:crypto';
import type { PluginSecrets } from '@work-studio/sdk';
import { assessmentsRef } from '../approval.js';
import { object, type DingTalkReader } from '../dws.js';
import { PerformanceConnection } from './performance-mcp.js';
import { AssessmentJobs } from './assessment-jobs.js';
import type { NativeTodos } from './native-todos.js';
import {
  calculateRows,
  editScores,
  originalRule,
  scaleFor,
  percent,
  textField,
  totalFor,
  validateScore,
  type Calculation,
  type Indicator,
} from './assessment-score.js';

const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const changed = '考核任务、指标或草稿已变化，请重新读取后核对。';
const invalid = '无法核实蓝凌考核内容，请在原单中查看。';
const label = (value: unknown) =>
  typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
function rows(value: unknown) {
  if (!Array.isArray(value)) throw new Error(invalid);
  return value.map((item) => {
    const row = object(item);
    if (!row) throw new Error(invalid);
    return row;
  });
}

// 保持多次评分独立。只取可见的角色和说明，不返回评分人姓名、工号或内部标识。
function records(value: unknown) {
  return rows(value ?? []).map((row) => ({
    role: row.anonymous === true ? '匿名' : label(row.scorerRole),
    step: label(row.stepName),
    score: label(row.score),
    note: label(row.illustration),
  }));
}

type Task = Awaited<ReturnType<NativeTodos['assessment']>>;
type Form = {
  source: 'connect' | 'restricted' | 'direct' | 'dingtalk';
  notice: string;
  period?: string;
  member?: string;
  nodes?: string[];
  indicators: Indicator[];
  records: ReturnType<typeof records>;
};
export type Sheet = Form & { title: string; stage: string; revision: string; canDraft: boolean };
type Draft = Calculation & { revision: string; summary: string; savedAt?: number };
type Work = { draft: Draft; ticket: string; expires: number; prepared: boolean; previous: string };
export type Review = {
  sheet: Sheet;
  connection?: ReturnType<PerformanceConnection['status']>;
  draft?: Draft;
  confirmation?: string;
  canSave: boolean;
  expires?: number;
};

export type AssessmentStatus = Pick<
  Sheet,
  'member' | 'period' | 'revision' | 'source' | 'notice' | 'canDraft'
> & {
  size: number;
  draft?: { pending: number; saved: boolean; total: number | null; expires?: number };
  connection?: Review['connection'];
};

export class Assessments {
  private pending = new Map<string, Work>();
  private reviews = new Map<string, string>();
  private saving = new Set<string>();
  private snapshots = new Map<string, { sheet: Sheet; slot: string; expires: number; binding: string }>();

  readonly connection: PerformanceConnection;
  readonly jobs: AssessmentJobs;

  constructor(
    private tasks: Pick<NativeTodos, 'assessment'>,
    private client: Pick<DingTalkReader, 'performance'>,
    private profile: string,
    private secrets: PluginSecrets,
    private active: () => boolean,
    private emit: (name: string, data: unknown) => void = () => {},
  ) {
    this.connection = new PerformanceConnection(profile, active, () => {
      this.reset();
      if (this.active()) this.emit('assessmentDisconnected', {});
    });
    this.jobs = new AssessmentJobs(emit);
  }

  async connect(key: string) {
    const task = await this.tasks.assessment(key);
    this.ensure();
    if (task.self || task.stage !== '待评分') throw Error(changed);
    return this.connection.begin();
  }

  private reset() {
    this.jobs.reset();
    this.snapshots.clear();
    this.pending.clear();
    this.reviews.clear();
  }

  async disconnect() {
    this.reset();
    await this.connection.close();
  }

  private async employee(task: Task): Promise<Form> {
    const empty = { indicators: [], records: [] };
    if (task.stage !== '待评分') return { ...empty, source: 'restricted', notice: '请在钉钉原单办理当前节点。' };
    if (!this.connection.status().connected)
      return { ...empty, source: 'connect', notice: '请在智能考核页面连接蓝凌，读取当前评分任务的指标。' };
    const { userId, queryId, checkRsId } = task;
    const reader = await this.connection.reader();
    const list = await reader.list(queryId, userId);
    const targets = rows(list.targets);
    const matches = (row: Record<string, unknown>) =>
      row.userId === userId && row.queryId === queryId && row.checkRsId === checkRsId;
    if (
      list.userId !== userId ||
      list.queryId !== queryId ||
      targets.length !== list.total ||
      targets.length > 200 ||
      !targets.every(matches)
    )
      throw Error(invalid);
    const restricted: Form = {
      ...empty,
      source: 'restricted',
      notice: '蓝凌接口未完整开放这张表的指标，已停止试算。仍可打开钉钉原单核对和评分。',
    };
    if (!targets.length || targets.some((t) => t.visible !== true)) return restricted;
    const ids = targets.map((t) => t.targetId);
    if (new Set(ids).size !== ids.length || ids.some((id) => typeof id !== 'string' || !id)) throw Error(invalid);
    const indicators: Indicator[] = [];
    for (let i = 0; i < targets.length; i += 4) {
      const batch = targets.slice(i, i + 4);
      const details = await Promise.all(
        batch.map(async (row) => {
          const detail = object((await reader.detail(row.targetId as string)).target);
          if (!detail || !matches(detail) || detail.targetId !== row.targetId) throw Error(invalid);
          if (detail.visible !== true) return null;
          const name = label(detail.name);
          if (!name || name !== label(row.name) || row.scoreWeight !== detail.scoreWeight) throw Error(changed);
          // 只有返回明确的维度权重时才能解释组内权重。
          const dimensionWeight = percent(detail.dimensionWeight ?? detail.typeWeight);
          const dimension = label(detail.typeId) || label(detail.typeName);
          const standard = label(detail.scoreStandard) || label(detail.remark);
          return {
            id: hash([task.binding, detail.targetId]).slice(0, 16),
            name,
            dimension: label(detail.typeName),
            weight: dimensionWeight == null || !dimension ? null : percent(detail.scoreWeight),
            group: dimension ? hash([task.binding, dimension]).slice(0, 16) : '',
            dimensionWeight,
            rawWeight: label(detail.scoreWeight),
            standard,
            scale: scaleFor(standard, detail),
            unit: label(detail.unit),
            target: label(detail.itemTarget),
            actual: label(detail.itemResult),
            records: [],
          };
        }),
      );
      for (const detail of details) {
        if (!detail) return restricted;
        indicators.push(detail);
      }
    }
    if (!reader.active()) throw Error(changed);
    return {
      source: 'direct',
      member: label(list.userName),
      period: label(list.queryName),
      indicators,
      records: [],
      notice: '仅展示可见指标。请对照原单核实说明、完成情况及分组权重。',
    };
  }

  private async form(task: Task): Promise<Form> {
    if (!task.self) return this.employee(task);
    const periods = await this.client.performance(this.profile, { type: 'periods' });
    const matches = rows(periods.periods)
      .filter((p) => p.queryId === task.queryId)
      .flatMap((period) =>
        rows(period.assessments)
          .filter((a) => a.checkRsId === task.checkRsId && a.memberType === 'USER')
          .map((assessment) => ({ period, assessment })),
      );
    if (matches.length !== 1) throw new Error(invalid);
    const { period, assessment } = matches[0]!;
    const ids = { queryId: task.queryId, checkRsId: task.checkRsId };
    const [targets, scores] = await Promise.all([
      this.client.performance(this.profile, { type: 'targets', ...ids }),
      this.client.performance(this.profile, { type: 'scores', ...ids }),
    ]);
    const dimensions = rows(targets.dimensions);
    const grouped = dimensions.some((d) => d.weight != null);
    const indicators = dimensions.flatMap((dimension, index) =>
      rows(dimension.targets).map((target) => {
        const name = label(target.targetName);
        if (!name || !target.targetId) throw new Error(invalid);
        const w = target.weight;
        return {
          id: hash([task.binding, dimension.dimensionId, target.targetId]).slice(0, 16),
          name,
          dimension: label(dimension.dimensionName),
          standard: label(target.standard),
          unit: label(target.unit),
          weight: percent(w),
          scale: scaleFor(label(target.standard), target),
          group: grouped ? String(index + 1) : '',
          dimensionWeight: percent(dimension.weight),
          target: label(target.targetValue),
          actual: label(target.resultValue),
          records: records(target.scores),
        };
      }),
    );
    if (new Set(indicators.map((i) => i.id)).size !== indicators.length) throw new Error(invalid);
    return {
      source: 'dingtalk',
      notice: '仅显示蓝凌返回的可见字段。多次评分分别列出。',
      member: label(assessment.memberName),
      period: label(period.periodName),
      nodes: rows(assessment.currentNodes ?? []).map((node) => label(node.stateName)),
      indicators,
      records: records(scores.records),
    };
  }

  private ensure() {
    if (!this.active()) throw new Error(changed);
  }

  // 只在同一张员工表的试算和起草步骤复用已授权快照。重新打开和保存始终重新读取。
  private async load(key: string, revision?: string) {
    this.ensure();
    const task = await this.tasks.assessment(key);
    this.ensure();
    const cached = this.snapshots.get(key);
    if (
      revision &&
      cached?.binding === task.binding &&
      cached.sheet.revision === revision &&
      cached.expires > Date.now() &&
      this.connection.status().connected
    )
      return cached;
    this.snapshots.delete(key);
    const form = await this.form(task);
    if (
      (await this.tasks.assessment(key)).binding !== task.binding ||
      (form.source === 'direct' && !this.connection.status().connected)
    )
      throw new Error(changed);
    this.ensure();
    if (!form.indicators.length || !['待评分', '待自评'].includes(task.stage)) {
      this.pending.delete(key);
      this.reviews.delete(key);
    }
    const sheet: Sheet = {
      ...form,
      title: task.title,
      stage: task.stage,
      revision: hash([task.binding, form]),
      canDraft: ['待评分', '待自评'].includes(task.stage) && form.indicators.length > 0,
    };
    if (this.pending.get(key)?.draft.revision !== sheet.revision) {
      this.pending.delete(key);
      this.reviews.delete(key);
    }
    const loaded = {
      sheet,
      slot: 'assessment:' + task.binding,
      expires: Date.now() + 90_000,
      binding: task.binding,
    };
    if (sheet.source === 'direct' && sheet.canDraft) this.snapshots.set(key, loaded);
    return loaded;
  }

  async read(key: string, request?: unknown) {
    this.jobs.guard(key, request);
    const { sheet, slot } = await this.load(key);
    const busy = this.work(key)?.prepared || (sheet.canDraft && !!(await this.saved(slot)));
    const current = this.jobs.guard(key, request);
    const step = current?.step;
    if (step && step.revision !== sheet.revision) throw Error(changed);
    const indicators = step?.indicator
      ? sheet.indicators.filter((i) => i.id === step.indicator)
      : sheet.indicators;
    if (step?.indicator && !indicators.length) throw Error(changed);
    if (current) current.job.read = sheet.canDraft;
    return {
      ...sheet,
      indicators,
      records: step?.indicator ? [] : sheet.records,
      hasDraft: !!busy,
      supplement: step?.supplement || undefined,
    };
  }

  async feedback(key: string, input: Record<string, unknown>) {
    const { request } = input;
    const item = this.jobs.guard(key, request);
    if (!item?.job.read || !['rewrite', 'evaluate'].includes(item.job.type)) throw Error(changed);
    const { sheet } = await this.load(key);
    if (!sheet.canDraft || sheet.revision !== item.step.revision) throw Error(changed);
    const field = sheet.indicators.find((i) => i.id === item.step.indicator);
    const comment = textField(input.comment, field ? 2000 : 4000);
    if (!comment || (item.step.indicator && !field)) throw Error(changed);
    const suggestion = input.suggestion;
    if (suggestion != null) {
      if (
        typeof suggestion !== 'number' ||
        item.job.type !== 'evaluate' ||
        !field?.scale ||
        !item.step.supplement
      )
        throw Error(changed);
      validateScore(field.scale, suggestion);
    }
    this.jobs.complete(key, request, comment, suggestion ?? undefined);
    return { message: '仅供主管核对，未改动草稿。' };
  }

  private async saved(slot: string) {
    if (!this.secrets?.availability().available) return null;
    const raw = await this.secrets.get(slot);
    this.ensure();
    if (!raw) return null;
    try {
      const draft = JSON.parse(raw) as Draft;
      if (!draft?.rows?.every((r) => r.scale && typeof r.confirmed === 'boolean')) throw Error();
      return draft;
    } catch {
      throw new Error('本机草稿无法读取，已停止覆盖。');
    }
  }

  private work(key: string) {
    const now = Date.now();
    for (const [id, snapshot] of this.snapshots) if (snapshot.expires <= now) this.snapshots.delete(id);
    for (const [id, work] of this.pending) {
      if (work.expires <= now) {
        this.pending.delete(id);
        this.reviews.delete(id);
      }
    }
    return this.pending.get(key);
  }

  async score(key: string, input: Record<string, unknown>) {
    const current = this.jobs.guard(key, input.request, 'draft');
    if (current && !current.job.read) throw Error(changed);
    const { sheet, slot } = await this.load(key, String(input.revision));
    if (!sheet.canDraft)
      throw new Error(
        sheet.source === 'connect' || sheet.source === 'restricted'
          ? sheet.notice
          : '当前任务不处于可起草的评分阶段。',
      );
    if (input.revision !== sheet.revision || (current && current.step.revision !== sheet.revision))
      throw new Error(changed);
    const calculation = calculateRows(
      sheet.indicators,
      input.rows,
      this.weighted(sheet, input.weighted === true),
    );
    const existing = await this.saved(slot);
    this.jobs.guard(key, input.request, 'draft');
    if (existing || this.work(key)?.prepared) throw Error('已有草稿，请在核对页继续，不能自动覆盖。');
    const previous = hash(existing);
    if (this.saving.has(key)) throw new Error('请等待本机草稿保存完成。');
    const ticket = randomUUID();
    this.pending.set(key, {
      ticket,
      draft: { ...calculation, revision: sheet.revision, summary: '' },
      prepared: false,
      previous,
      expires: Date.now() + 20 * 60_000,
    });
    this.reviews.delete(key);
    return { calculation: ticket, source: sheet.source, ...calculation, ...totalFor(calculation, true) };
  }

  async prepare(key: string, input: Record<string, unknown>) {
    const current = this.jobs.guard(key, input.request, 'draft');
    if (current && !current.job.read) throw Error(changed);
    const { sheet } = await this.load(key, this.work(key)?.draft.revision);
    const work = this.work(key);
    if (
      !sheet.canDraft ||
      !work ||
      work.prepared ||
      work.ticket !== input.calculation ||
      work.draft.revision !== sheet.revision
    ) {
      throw new Error(changed);
    }
    const summary = textField(input.summary, 4000);
    this.jobs.complete(key, input.request);
    work.draft.summary = summary;
    work.prepared = true;
    this.reviews.delete(key);
    if (!input.request) this.emit('assessmentPrepared', { key });
    return {
      ref: assessmentsRef + '/' + key,
      title: sheet.title,
      ...totalFor(work.draft, true),
      message: '仅生成临时草稿，请打开核对。未保存至蓝凌，未提交。',
    };
  }

  private weighted(sheet: Sheet, confirmed: boolean) {
    if (sheet.indicators.some((i) => i.group)) return true;
    return sheet.source !== 'direct' && confirmed;
  }

  async inspect(key: string): Promise<AssessmentStatus> {
    const { sheet, slot } = await this.load(key);
    const { source, notice, member, period, revision, canDraft } = sheet;
    const connection = source === 'dingtalk' ? undefined : this.connection.status();
    const result: AssessmentStatus = {
      source,
      notice,
      member,
      period,
      revision,
      canDraft,
      connection,
      size: sheet.indicators.length,
    };
    if (!canDraft) return result;
    const work = this.work(key);
    const saved = await this.saved(slot);
    const draft = work?.prepared ? work.draft : saved;
    if (draft && draft.revision !== revision) throw new Error(changed);
    if (draft) {
      const { pending, total } = totalFor(draft, true);
      result.draft = {
        pending,
        total,
        saved: !!draft.savedAt,
        expires: draft.savedAt ? undefined : work?.expires,
      };
    }
    return result;
  }

  // 无模型时也能逐项核对。只识别明确的达成率和按次扣分标准，不补造评语。
  async start(key: string, revision: string) {
    this.jobs.guard(key, undefined);
    const { sheet, slot } = await this.load(key);
    if (!sheet.canDraft || revision !== sheet.revision) throw Error(changed);
    const saved = await this.saved(slot);
    this.jobs.guard(key, undefined);
    if (saved || this.work(key)?.prepared || this.saving.has(key))
      throw Error('已有草稿或正在起草，请重新打开核对。');
    const rows = sheet.indicators.map(({ id, standard }) => ({
      id,
      source: '原单标准及完成情况',
      ...originalRule(standard),
    }));
    const draft = {
      ...calculateRows(sheet.indicators, JSON.stringify(rows), this.weighted(sheet, false)),
      revision,
      summary: '',
    };
    this.pending.set(key, {
      draft,
      ticket: randomUUID(),
      previous: hash(null),
      prepared: true,
      expires: Date.now() + 20 * 60_000,
    });
    return { key };
  }

  // 只有插件页面能取得一次性确认凭证，助手侧不能读取人工修改或执行保存。
  async review(key: string): Promise<Review> {
    const { sheet, slot } = await this.load(key);
    const connection =
      sheet.source !== 'dingtalk' && sheet.stage === '待评分' ? this.connection.status() : undefined;
    if (!sheet.canDraft) return { sheet, connection, canSave: false };
    const saved = await this.saved(slot);
    let work = this.work(key);
    if (saved && saved.revision !== sheet.revision)
      throw Error('原单已变更，旧版本的本机草稿不会被覆盖，请在蓝凌原单核对。');
    if (!work && saved && saved.revision === sheet.revision) {
      work = {
        ticket: randomUUID(),
        draft: saved,
        previous: hash(saved),
        prepared: true,
        expires: Date.now() + 20 * 60_000,
      };
      this.pending.set(key, work);
    }
    const canSave = !!this.secrets?.availability().available;
    if (!work?.prepared) return { sheet, connection, canSave };
    if (work.draft.revision !== sheet.revision || work.previous !== hash(saved)) throw new Error(changed);
    const confirmation = randomUUID();
    this.reviews.set(key, confirmation);
    return {
      sheet,
      connection,
      confirmation,
      draft: structuredClone(work.draft),
      canSave,
      expires: work.expires,
    };
  }

  async save(key: string, input: Record<string, unknown>) {
    const work = this.work(key);
    if (
      !work?.prepared ||
      this.saving.has(key) ||
      typeof input.confirmation !== 'string' ||
      this.reviews.get(key) !== input.confirmation
    )
      throw new Error('请重新打开评分草稿并确认。');
    this.reviews.delete(key);
    this.saving.add(key);
    try {
      if (!this.secrets?.availability().available) throw new Error('系统加密存储不可用，未保存草稿。');
      const edited = editScores(work.draft, input.rows);
      const summary = textField(input.summary, 4000);
      const { sheet, slot } = await this.load(key);
      if (
        !sheet.canDraft ||
        sheet.revision !== work.draft.revision ||
        hash(await this.saved(slot)) !== work.previous ||
        this.work(key) !== work
      )
        throw new Error(changed);
      const draft: Draft = { ...edited, summary, revision: sheet.revision, savedAt: Date.now() };
      this.ensure();
      await this.secrets.set(slot, JSON.stringify(draft));
      if (hash(await this.saved(slot)) !== hash(draft)) throw new Error('未能核实本机保存结果，请重新打开核对。');
      if (this.work(key) === work) this.pending.delete(key);
      return { localSaved: true, remoteSaved: false, submitted: false, ...totalFor(draft, true) };
    } finally {
      this.saving.delete(key);
    }
  }
}
