export const reauthorizationRequired = '当前钉钉授权已失效，请重新授权。';

export function needsDingTalkReauthorization(error: unknown): boolean {
  return error instanceof Error && error.message === reauthorizationRequired;
}
