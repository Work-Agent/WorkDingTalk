export type RecordNote = { role: string; step: string; score: string; note: string };
export type Scale = { min: number; max: number | null; cap: number | null; precision: number };
export type Indicator = {
  id: string;
  name: string;
  dimension: string;
  standard: string;
  unit: string;
  weight: number | null;
  rawWeight?: string;
  target: string;
  actual: string;
  records: RecordNote[];
  group?: string;
  dimensionWeight?: number | null;
  scale?: Scale;
};

export type ScoreRow = {
  id: string;
  name: string;
  weight: number | null;
  source: string;
  standard: string;
  formula: string;
  calculated: number | null;
  score: number | null;
  comment: string;
  dimension: string;
  group: string;
  dimensionWeight: number | null;
  scale: Scale;
  type: 'formula' | 'rubric' | 'manual';
  confirmed: boolean;
  basis: string;
};
export type Calculation = { rows: ScoreRow[]; weighted: boolean };

export function textField(value: unknown, max = 2000) {
  if (value == null) return '';
  if (typeof value !== 'string' || value.length > max) throw new Error(`请输入不超过 ${max} 字的文本。`);
  return value.trim();
}

export function entries(raw: unknown) {
  if (typeof raw !== 'string' || raw.length > 1_000_000) throw new Error('请传入指标数组。');
  let rows: unknown;
  try {
    rows = JSON.parse(raw);
  } catch {
    throw new Error('指标必须是 JSON 数组。');
  }
  if (
    !Array.isArray(rows) ||
    rows.length > 200 ||
    rows.some((row) => !row || typeof row !== 'object' || Array.isArray(row))
  ) {
    throw new Error('一次最多处理 200 项指标。');
  }
  return rows as Record<string, unknown>[];
}

function number(value: unknown, max = 1e12): number | null {
  if (value == null || value === '') return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) {
    throw new Error(`数值须在 0 至 ${max} 之间，无法核实的值请留空。`);
  }
  return value;
}

function numeric(value: unknown) {
  const s = String(value ?? '').trim();
  return /^\d+(?:\.\d+)?$/.test(s) && Number(s) <= 1e12 ? Number(s) : null;
}

export function percent(value: unknown) {
  const n = numeric(
    String(value ?? '')
      .trim()
      .replace(/[%％]$/, ''),
  );
  return n != null && n <= 100 ? n : null;
}

const round = (n: number, precision = 2) => Math.round((n + Number.EPSILON) * 10 ** precision) / 10 ** precision;
const tierPattern = /^(?:得分\s*)?(\d+(?:\.\d+)?)\s*分\s*[：:·]\s*\S.*$/u;

// 说明中出现的目标值、单档分数、每次扣分都不代表量表上限。
export function scaleFor(standard: string, raw: Record<string, unknown> = {}): Scale {
  const s = standard.normalize('NFKC');
  const ranges = [
    ...s.matchAll(/(?:^|[^\d.])(\d+(?:\.\d+)?)\s*(?:-|—|–|~|至|到)\s*(\d+(?:\.\d+)?)\s*分(?!\s*[:·])/g),
  ];
  const range = ranges.length === 1 ? ranges[0] : undefined;
  const min = numeric(raw.minScore ?? range?.[1] ?? s.match(/最低(?:分)?[为: ]*(\d+(?:\.\d+)?)/)?.[1]) ?? 0;
  const upper = numeric(raw.capScore ?? s.match(/(?:封顶|最高)(?:分)?[为: ]*(\d+(?:\.\d+)?)(?![\d.]|\s*%)/)?.[1]);
  const precision =
    numeric(raw.scorePrecision ?? s.match(/保留\s*(\d+)\s*位小数/)?.[1]) ?? (/整数|取整/.test(s) ? 0 : 2);
  const maxima = [
    raw.fullScore,
    raw.maxScore,
    range?.[2],
    ...[...s.matchAll(/满分[为: ]*(\d+(?:\.\d+)?)/g)].map((m) => m[1]),
    s.match(/(\d+(?:\.\d+)?)\s*分制/)?.[1],
    /百分制/.test(s) ? 100 : undefined,
  ]
    .filter((x) => x != null && x !== '')
    .map(numeric);
  // 一组明确的分档可以约束该项允许的最高档，不能把单个档位反推为百分制。
  const tiers = standard
    .split(/\r?\n/)
    .map((line) => numeric(line.trim().match(tierPattern)?.[1]))
    .filter((n) => n != null);
  const max = maxima.length ? maxima[0]! : (upper ?? (tiers.length > 1 ? Math.max(...tiers) : null));
  if (
    max == null ||
    max <= min ||
    maxima.some((n) => n !== max) ||
    (upper != null && upper < min) ||
    !Number.isInteger(precision) ||
    precision > 6
  ) {
    return { min, max: null, cap: null, precision: 2 };
  }
  return { min, max, cap: upper ?? max, precision };
}

export function validateScore(scale: Scale, score: number | null) {
  if (score === null) return;
  if (!scale.max || scale.cap === null) throw new Error('请先核对原单满分。');
  if (
    !Number.isFinite(score) ||
    score < scale.min ||
    score > scale.cap ||
    round(score, scale.precision) !== score
  ) {
    throw new Error(
      `本项限 ${scale.min} 至 ${scale.cap} 分，${scale.precision ? '最多保留 ' + scale.precision + ' 位小数' : '仅限整数'}。`,
    );
  }
}

function metric(value: string, unit: string) {
  const s = value.trim().normalize('NFKC');
  const suffix = unit.trim().normalize('NFKC');
  return numeric(suffix && s.endsWith(suffix) ? s.slice(0, -suffix.length) : s);
}

// 只匹配可复算的明确规则，多个条件、分档或复合扣分交给人工核实。
export function originalRule(standard: string) {
  const s = standard.normalize('NFKC');
  const rates = [...s.matchAll(/每(?:次|项|个|件)\s*扣(?:除)?\s*(\d+(?:\.\d+)?)\s*分/g)];
  const inverse = /反向达成率|目标[量值]?\s*[÷/]\s*实际(?:完成量|值)?/.test(s);
  const ratio =
    /按(?:实际)?(?:完成率|达成率)(?:计分|评分)|实际(?:完成量|值)?\s*[÷/]\s*目标[量值]?|^(?:验收|完成|达成)率[，, ]+封顶/.test(
      s,
    );
  if (Number(inverse) + Number(ratio) + rates.length !== 1 || /(?:若|否则|低于|高于|超过|加分|分\s*[:·])/.test(s))
    return { rule: 'manual' };
  if (rates.length) return { rule: 'deduct', deduction: Number(rates[0]![1]) };
  return { rule: inverse ? 'inverse' : 'ratio' };
}

function calculate(row: Record<string, unknown>, field?: Indicator): ScoreRow {
  const name = field?.name ?? textField(row.name, 200);
  if (!name) throw new Error('缺少指标名称。');
  const source = textField(row.source, 500);
  const standard = field ? field.standard : textField(row.standard);
  const scale = field?.scale ?? scaleFor(standard);
  const { min, max, cap, precision } = scale;
  const rule = row.rule ?? 'manual';
  const weight = field ? field.weight : number(row.weight, 100);
  const actual = field ? metric(field.actual, field.unit) : number(row.actual);
  const target = field ? metric(field.target, field.unit) : number(row.target);
  const rate = number(row.deduction);
  if ('score' in row || 'calculated' in row) throw new Error('评分请由公式计算或在确认页人工填写。');
  if (!field && row.id != null) throw new Error('材料模式不可引用其他考核表的指标。');
  if (
    field &&
    ['weight', 'name', 'target', 'actual', 'standard', 'scale', 'max', 'dimensionWeight'].some(
      (k) => row[k] != null,
    )
  ) {
    throw new Error('不能覆盖原单已有的指标内容。');
  }
  if (!['manual', 'ratio', 'inverse', 'deduct', 'rubric'].includes(String(rule)))
    throw new Error('不支持该评分公式。');
  let formula = '规则未核实，请由主管确认评分标准';
  let calculated: number | null = null;
  let type: ScoreRow['type'] = 'manual';
  if (!standard || (field && !field.actual)) {
    formula = '原单缺少标准或完成情况，请补充依据';
  } else if (!max || cap === null) {
    formula = '未核实分制，请对照原单确认满分';
  } else if (rule === 'rubric') {
    const tier = textField(row.tier, 500);
    const evidence = textField(row.evidence, 500);
    const points = numeric(tier.match(tierPattern)?.[1]);
    if (
      points !== null &&
      points >= min &&
      points <= cap &&
      round(points, precision) === points &&
      source &&
      evidence &&
      field?.actual.includes(evidence) &&
      standard.split(/\r?\n/).some((line) => line.trim() === tier) &&
      textField(row.comment)
    ) {
      formula = tier + '\n完成情况摘录 · ' + evidence;
      calculated = points;
      type = 'rubric';
    } else formula = '缺少原单明确分档、完成情况摘录或评语，请人工判断';
  } else if (rule !== 'manual') {
    if (!source || actual === null) formula = '缺少来源或结构化完成值，待核实';
    else if (field && originalRule(standard).rule !== rule) formula = '未匹配到唯一明确的原单公式，请人工核定';
    else if (
      rule === 'deduct' &&
      rate !== null &&
      rate > 0 &&
      (!field || originalRule(standard).deduction === rate)
    ) {
      formula = `${max} − ${actual} × ${rate}（${min}～${cap} 分）`;
      calculated = round(Math.max(min, Math.min(cap, max - actual * rate)), precision);
    } else if (
      (rule === 'ratio' || rule === 'inverse') &&
      target !== null &&
      target > 0 &&
      (rule !== 'inverse' || actual > 0)
    ) {
      const [a, b] = rule === 'ratio' ? [actual, target] : [target, actual];
      formula = `${a} ÷ ${b} × ${max}（${min}～${cap} 分）`;
      calculated = round(Math.max(min, Math.min(cap, (a / b) * max)), precision);
    } else formula = '请核实目标、分母或原单扣分标准';
    if (calculated !== null) type = 'formula';
  }
  validateScore(scale, calculated);
  return {
    id: field?.id ?? '',
    name,
    weight,
    source,
    standard,
    formula,
    scale,
    type,
    basis: '',
    dimension: field?.dimension ?? '',
    group: field?.group ?? '',
    dimensionWeight: field?.dimensionWeight ?? null,
    calculated,
    score: calculated,
    confirmed: false,
    comment: textField(row.comment),
  };
}

export function calculateRows(fields: Indicator[], raw: unknown, weighted: boolean): Calculation {
  const input = entries(raw);
  if (!fields.length && !input.length) throw new Error('请提供当前考核的指标和对应材料。');
  let rows: ScoreRow[];
  if (fields.length) {
    const byId = new Map(input.map((row) => [row.id, row]));
    if (byId.size !== input.length || input.some((row) => !fields.some((field) => field.id === row.id))) {
      throw new Error('指标不属于本张考核表或出现重复。');
    }
    rows = fields.map((field) => calculate(byId.get(field.id) ?? {}, field));
  } else {
    rows = input.map((row, i) => {
      const result = calculate(row);
      if (!result.source) throw new Error('原单未提供指标时，每项都需注明当前员工的材料来源。');
      return { ...result, id: String(i + 1) };
    });
    if (new Set(rows.map((row) => row.name)).size !== rows.length)
      throw new Error('指标同名，请在名称中注明维度。');
  }
  return { rows, weighted };
}

export function totalFor({ rows, weighted }: Calculation, confirmedOnly = false) {
  const pending = rows.filter((row) => row.score === null || (confirmedOnly && !row.confirmed)).length;
  const grouped = rows.some((r) => r.group);
  const map = new Map<string, ScoreRow[]>();
  for (const r of rows) {
    const set = map.get(r.group) ?? [];
    set.push(r);
    map.set(r.group, set);
  }
  const groups = [...map.values()].map((set) => {
    const first = set[0]!;
    const weight = !grouped
      ? 100
      : first.group && set.every((r) => r.dimensionWeight === first.dimensionWeight)
        ? first.dimensionWeight
        : null;
    const filled =
      set.every((r) => r.weight !== null) && Math.abs(set.reduce((a, r) => a + (r.weight ?? 0), 0) - 100) < 1e-7;
    const value =
      filled && set.every((r) => r.scale.max && r.score !== null && (!confirmedOnly || r.confirmed))
        ? set.reduce((a, r) => a + (r.score! / r.scale.max!) * r.weight!, 0)
        : null;
    return { name: grouped ? first.dimension : '全部指标', weight, filled, value };
  });
  const reason = !weighted
    ? '原单未明确加权方式，暂不汇总'
    : groups.some((g) => g.weight === null || !g.filled) ||
        Math.abs(groups.reduce((s, g) => s + (g.weight ?? 0), 0) - 100) > 1e-7
      ? '维度或组内权重缺失、合计不等于 100%，请核实原单'
      : pending
        ? `还有 ${pending} 项待核定`
        : groups.some((g) => g.value === null)
          ? '请核实分制'
          : '';
  return {
    pending,
    groups,
    reason,
    total: reason ? null : round(groups.reduce((sum, g) => sum + (g.value! * g.weight!) / 100, 0)),
  };
}

export function editScores(calc: Calculation, raw: unknown): Calculation {
  const input = entries(raw);
  if (input.length !== calc.rows.length) throw new Error('请重新核对全部指标。');
  const rows = calc.rows.map((row, i) => {
    const edit = input[i]!;
    if (edit.id !== row.id) throw new Error('考核指标已变化，请重新核对。');
    const basis = textField(edit.basis ?? row.basis, 1000);
    let scale = row.scale;
    if (!scale.max && edit.max != null && edit.max !== '') {
      const max = number(edit.max);
      if (!max || max <= scale.min || !basis) throw Error('请填写经主管确认的满分和评分依据。');
      scale = { ...scale, max, cap: max };
    }
    const score = number(edit.score);
    validateScore(scale, score);
    const confirmed = score !== null && edit.confirmed === true;
    if (confirmed && row.type === 'manual' && !basis) throw Error('请补充人工核定依据。');
    return { ...row, score, scale, basis, confirmed, comment: textField(edit.comment) };
  });
  return { ...calc, rows };
}
