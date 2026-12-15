import type { Item } from '@work-studio/sdk';

export const domain = 'dingtalk-oa';
export const assessmentsRef = 'dingtalk-oa://ledger/assessments';
export const todosRef = 'dingtalk-oa://ledger/todos';
export const pendingRef = 'dingtalk-oa://pending';
export const copiedRef = 'dingtalk-oa://cc';
export const submittedRef = 'dingtalk-oa://submitted';
export const overviewRef = 'dingtalk-oa://overview';
export const relatedRef = 'dingtalk-oa://related';
export const reviewRef = 'dingtalk-oa://review';
export const quoteRef = 'dingtalk-oa://fixtures/purchase-quote';
export const departments = ['研发部', '客户交付部', '项目管理部'] as const;
export const colleagues = [
  { id: 'chen-xiao', name: '陈晓', department: '财务部' },
  { id: 'lin-jia', name: '林佳', department: '客户交付部' },
  { id: 'zhou-yang', name: '周扬', department: '项目管理部' },
] as const;

export type ApprovalField = { label: string; value: string };
export type ApprovalStatus = '待我审批' | '部门审批中' | '已通过' | '已拒绝' | '已转交';

export type ApprovalDetails = {
  title: string;
  applicant: string;
  department: string;
  status: ApprovalStatus;
  amount: number;
  fields: ApprovalField[];
  decision?: { type: 'approve' | 'reject' | 'transfer'; reason?: string; recipient?: string };
};

export type Approval = Item & ApprovalDetails & { type: 'approval'; ref: string; id: string };

export type Attachment = Item & {
  type: 'attachment';
  name: string;
  amount: number;
  fields: ApprovalField[];
};

export type Draft = Item & {
  type: 'draft';
  ref: string;
  id: string;
  revision: number;
  item: string;
  amount: number | null;
  department: string;
  quoteRef?: string;
  submittedRef?: string;
  submittedId?: string;
};

export type Link = { ref: string; title: string; status: string; amount?: number };
export type Folder = Item & { type: 'folder'; title: string; items: Link[] };
export type Quote = Item & { type: 'quote'; ref: string; title: string; item: string; amount: number };
export type ApprovalItem = Approval | Attachment | Draft | Folder | Quote;

const cny = new Intl.NumberFormat('zh-CN', {
  style: 'currency',
  currency: 'CNY',
  maximumFractionDigits: 2,
  minimumFractionDigits: 0,
});

export function formatAmount(amount: number): string {
  return cny.format(amount);
}
