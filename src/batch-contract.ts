export const batchPrefix = 'dingtalk-oa://batch/';

export type BatchStatus = 'ready' | 'approved' | 'skipped' | 'excluded' | 'uncertain';
export type BatchItem = { ref: string; title: string; template: string; status: BatchStatus; message?: string };
export type BatchGroup = { template: string; count: number };
export type BatchView = {
  type: 'batch'; locator: string; ref: string; template: string; scope: '演示数据' | '真实钉钉联调' | '真实钉钉';
  phase: 'ready' | 'running' | 'finished'; expiresAt: number; groups: BatchGroup[]; items: BatchItem[];
};
