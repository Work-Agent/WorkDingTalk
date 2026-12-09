export const reauthorizationRequired = '当前钉钉授权已失效，请重新授权。';
export const approvalReadDenied = '当前钉钉账号无权查看这张审批单。';
export const approvalReadUnconfirmed = '暂时无法核验这张审批单的查看权限，请重试。';

export function needsDingTalkReauthorization(error: unknown): boolean {
  return error instanceof Error && error.message === reauthorizationRequired;
}
