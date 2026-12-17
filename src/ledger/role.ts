import type { RoleType } from './types.ts';

export const ROLE_LABELS: Record<RoleType, string> = {
  general: '通用',
  leader: '领导层',
  project: '项目管理',
  marketing: '市场部',
  business: '商务部',
  finance: '财务管理',
};

/** 从钉钉通讯录的岗位名称/部门路径推断工作台岗位。 */
export function inferRoleType(info: {
  title?: string;
  departments?: readonly string[];
}): RoleType {
  const haystack = [info.title ?? '', ...(info.departments ?? [])].join(' ');
  if (!haystack.trim()) return 'general';
  if (
    /(总经理|副总|总裁|董事|CEO|CTO|CFO|COO|总监|负责人|主管|部长)/i.test(
      haystack,
    )
  )
    return 'leader';
  if (/(财务|会计|出纳|税务|审计|财务部|资金|报销)/.test(haystack))
    return 'finance';
  if (/(市场|品牌|运营|推广|营销|活动|新媒体|公关|商务拓展)/.test(haystack))
    return 'marketing';
  if (/(商务|销售|采购|招投标|渠道|客户经理|业务拓展|回款)/.test(haystack))
    return 'business';
  if (
    /(项目|产品|研发|技术|测试|开发|交付|实施|运维|设计|架构|AI智能体)/.test(
      haystack,
    )
  )
    return 'project';
  return 'general';
}

export const ROLE_KEYWORDS: Record<RoleType, string[]> = {
  general: [
    '待办',
    '处理',
    '回复',
    '确认',
    '跟进',
    '材料',
    '资料',
    '会议',
    '安排',
    '项目',
    '客户',
  ],
  leader: [
    '审批',
    '决策',
    '合同',
    '预算',
    '汇报',
    '战略',
    '风险',
    '经营',
    '终审',
  ],
  project: [
    '项目',
    '里程碑',
    '交付',
    '上线',
    '发布',
    '排期',
    '验收',
    '需求',
    '延期',
    '风险',
    '阻塞',
    '提测',
  ],
  marketing: [
    '活动',
    '投放',
    '发布',
    '物料',
    '方案',
    '线索',
    '品牌',
    '展会',
    '推广',
  ],
  business: [
    '合同',
    '报价',
    '订单',
    '客户',
    '回款',
    '供应商',
    '投标',
    '采购',
    '签约',
  ],
  finance: [
    '报销',
    '付款',
    '发票',
    '预算',
    '对账',
    '开票',
    '结算',
    '月结',
    '财务',
    '收款',
  ],
};

export function validRole(value: unknown): value is RoleType {
  return typeof value === 'string' && Object.hasOwn(ROLE_LABELS, value);
}
