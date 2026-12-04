import type { Detail, Pending } from './live-data.js';

const categories = [
  ['补卡', /补卡/], ['加班', /加班/], ['请假', /请假|休假/], ['出差', /出差/], ['外出', /外出/],
  ['采购', /采购|供应商|订购|招标|询议价/],
  ['合同与用印', /合同|用印|保密协议/], ['报销与费用', /报销|差旅|招待/],
  ['财务', /付款|收款|资金|借款|开票|转账|应收|应付|汇款|核销/], ['人事', /入职|离职|招聘|人事|offer/i],
  ['资产', /资产|设备|耗材/],
] as const;

export type ReviewRules = { amountOver?: number; attachmentFor?: string; olderThanDays: number };
export type ReviewRow = { ref: string; title: string; category: string; template: string; signals: string[]; unavailable: boolean };
export type ReviewReport = {
  type: 'review'; locator: string; scannedAt: string; complete: boolean; rules: ReviewRules;
  groups: Array<{ category: string; entries: ReviewRow[] }>; total: number; attention: number; unavailable: number;
};

export function reviewRow(entry: Pending & { ref: string }, detail: Detail | undefined, rules: ReviewRules, now: number): ReviewRow {
  const title = entry.title === '审批单 · ' + entry.id && detail?.title && detail.title !== entry.id
    ? detail.title : entry.title;
  const template = title.match(/提交的[「『“]?([^」』”]+)$/)?.[1]?.trim() || '待识别模板';
  const category = categories.find(([, pattern]) => pattern.test(template === '待识别模板' ? title : template))?.[0]
    ?? (template === '待识别模板' ? '其他' : template);
  const signals: string[] = [];
  if (!detail) signals.push('详情读取失败，需要打开原单核对');
  if (entry.createdAt && rules.olderThanDays > 0) {
    const days = Math.floor((now - entry.createdAt) / 86_400_000);
    if (days >= rules.olderThanDays) signals.push('发起已满 ' + days + ' 天');
  }
  if (detail && rules.amountOver !== undefined) {
    for (const { label, value } of detail.fields) {
      if (!/金额|合计|总价|总额|预算|费用/.test(label)) continue;
      const raw = value.trim();
      if (!/^(?:[¥￥]\s*)?(?:\d+|\d{1,3}(?:[,，]\d{3})+)(?:\.\d+)?\s*(?:元|CNY)?$/i.test(raw)) continue;
      const amount = Number(raw.replace(/[^\d.]/g, ''));
      if (Number.isFinite(amount) && amount > rules.amountOver) signals.push(label + ' ' + raw + '，超过 ' + rules.amountOver + ' 元');
    }
  }
  if (detail && rules.attachmentFor && (category.includes(rules.attachmentFor) || template.includes(rules.attachmentFor))
    && detail.attachments.length === 0) signals.push('按本次附件检查要求，未读取到附件记录');
  return { ref: entry.ref, title, category, template, signals, unavailable: !detail };
}

export function reviewReport(entries: ReviewRow[], complete: boolean, rules: ReviewRules, now: number): ReviewReport {
  const groups = new Map<string, ReviewRow[]>();
  for (const row of entries) {
    const group = groups.get(row.category) ?? [];
    group.push(row);
    groups.set(row.category, group);
  }
  return {
    type: 'review', locator: 'dingtalk-oa:review', scannedAt: new Date(now).toISOString(), complete, rules,
    groups: [...groups].map(([category, entries]) => ({ category, entries })).sort((a, b) => b.entries.length - a.entries.length),
    total: entries.length, attention: entries.filter((entry) => entry.signals.length).length,
    unavailable: entries.filter((entry) => entry.unavailable).length,
  };
}
