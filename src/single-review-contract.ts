export const singleReviewLabels = { approve: '通过', reject: '拒绝', transfer: '转交' } as const;
export type SingleReviewAction = keyof typeof singleReviewLabels;
export type SingleReviewPreview = {
  confirmationSecret: string;
  title: string;
  action: SingleReviewAction;
  remark: string;
  recipient?: string;
};
export type SingleReviewResult = { confirmed: boolean; message: string };
