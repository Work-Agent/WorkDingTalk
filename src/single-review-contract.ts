export const singleReviewLabels = { approve: '通过', reject: '拒绝', transfer: '转交' } as const;
export type SingleReviewAction = keyof typeof singleReviewLabels;
export type SingleReviewPreview = {
  confirmationSecret: string;
  title: string;
  action: SingleReviewAction | Operation;
  details?: string[];
  remark: string;
  recipient?: string;
};
export type SingleReviewResult = { confirmed: boolean; message: string; recheck?: boolean };

export const operationLabels = {
  revert: '退回', revoke: '撤销申请', comment: '评论', append: '加签', cc: '追加抄送', remind: '催办',
} as const;
export type Operation = keyof typeof operationLabels;
export type OperationChoice = { id: string; label: string };
export type OperationInput = {
  target?: string;
  people?: OperationChoice[];
  position?: string;
  rule?: string;
};
export type ReviewOptions = { available: boolean; operations?: Operation[] };
export const positions = { before: '前加签', after: '后加签', Parallel: '并加签' } as const;
export const rules = { all: '全部同意', any: '任一人同意', sequential: '依次审批，全部同意' } as const;
