/**
 * 企业机器人「工作通知」通道。
 *
 * 企业内部应用用 AppKey/AppSecret 换 access_token，再调 asyncsend_v2 给
 * 指定 userid 发工作通知——就是钉钉里「工作通知」服务号那种卡片。
 * 只依赖全局 fetch（Electron 主进程 Node 22），不引第三方依赖。
 */

export interface WorkNotifyConfig {
  appKey: string;
  appSecret: string;
  agentId: string;
  /** 卡片底部「打开」按钮的链接，可不填。 */
  link: string;
}

export interface WorkNotifyResult {
  ok: boolean;
  error?: string;
  taskId?: string;
  /** access_token 失效时置 true，便于上层提示重配。 */
  unauthorized?: boolean;
}

const TOKEN_URL = 'https://oapi.dingtalk.com/gettoken';
const SEND_URL =
  'https://oapi.dingtalk.com/topapi/message/corpconversation/asyncsend_v2';

let tokenCache: { key: string; token: string; expiresAt: number } | null = null;

function tokenKey(config: WorkNotifyConfig): string {
  return `${config.appKey}:${config.agentId}`;
}

async function fetchAccessToken(config: WorkNotifyConfig): Promise<string> {
  const key = tokenKey(config);
  if (tokenCache && tokenCache.key === key && Date.now() < tokenCache.expiresAt) {
    return tokenCache.token;
  }
  const url = `${TOKEN_URL}?appkey=${encodeURIComponent(config.appKey)}&appsecret=${encodeURIComponent(config.appSecret)}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  const data = (await response.json().catch(() => null)) as {
    errcode?: number;
    errmsg?: string;
    access_token?: string;
    expires_in?: number;
  } | null;
  if (!data || data.errcode !== 0 || !data.access_token) {
    throw new Error(
      data?.errmsg
        ? `获取 access_token 失败：${data.errmsg}（errcode ${data.errcode}）`
        : `获取 access_token 失败：HTTP ${response.status}`,
    );
  }
  tokenCache = {
    key,
    token: data.access_token,
    expiresAt: Date.now() + Math.max(60, (data.expires_in ?? 7200) - 120) * 1000,
  };
  return data.access_token;
}

function cleanUserIds(userIds: string[]): string[] {
  return [...new Set(userIds.map((id) => id.trim()).filter(Boolean))];
}

/**
 * 发一条工作通知。markdown 卡片便于排版；有 link 时追加一行可点击链接
 * （钉钉客户端会打开系统浏览器）。
 */
export async function sendWorkNotify(
  config: WorkNotifyConfig,
  userIds: string[],
  title: string,
  markdown: string,
): Promise<WorkNotifyResult> {
  const users = cleanUserIds(userIds);
  if (users.length === 0) return { ok: false, error: '没有可通知的 userid' };
  if (!config.appKey || !config.appSecret || !config.agentId) {
    return { ok: false, error: 'AppKey/AppSecret/AgentId 未配置完整' };
  }
  const link = config.link.trim();
  const text = link ? `${markdown}\n\n[打开日清工作台](${link})` : markdown;
  try {
    const token = await fetchAccessToken(config);
    const body = {
      agent_id: Number(config.agentId),
      userid_list: users.join(','),
      msg: {
        msgtype: 'markdown',
        markdown: { title, text },
      },
    };
    const url = `${SEND_URL}?access_token=${encodeURIComponent(token)}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await response.json().catch(() => null)) as {
      errcode?: number;
      errmsg?: string;
      task_id?: number;
    } | null;
    if (!data || data.errcode !== 0) {
      const message = data?.errmsg ?? `HTTP ${response.status}`;
      tokenCache = null;
      return {
        ok: false,
        error: `发送工作通知失败：${message}（errcode ${data?.errcode ?? '未知'}）`,
        unauthorized: data?.errcode === 88 || data?.errcode === 40014,
      };
    }
    return { ok: true, taskId: data.task_id ? String(data.task_id) : undefined };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** 设置页「验证」按钮用：只换 token，不发送。 */
export async function verifyWorkNotify(
  config: WorkNotifyConfig,
): Promise<WorkNotifyResult> {
  try {
    await fetchAccessToken(config);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
