/**
 * 企业机器人「工作通知」通道。
 *
 * 企业内部应用用 AppKey/AppSecret 换 access_token，再调 asyncsend_v2 给
 * 指定 userid 发工作通知——就是钉钉里「工作通知」服务号那种卡片。
 * 只依赖全局 fetch（Electron 主进程 Node 22），不引第三方依赖。
 */

import { createHash } from 'node:crypto';
import type { PluginScope } from '@work-studio/sdk';
import type { NotifyButton } from './notify.ts';

export interface WorkNotifyConfig {
  enabled: boolean;
  appKey: string;
  appSecret: string;
  agentId: string;
  dingRobotCode?: string;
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
  return createHash('sha256').update(JSON.stringify([config.appKey, config.agentId, config.appSecret])).digest('hex');
}

async function fetchAccessToken(config: WorkNotifyConfig): Promise<string> {
  const key = tokenKey(config);
  if (tokenCache && tokenCache.key === key && Date.now() < tokenCache.expiresAt) {
    return tokenCache.token;
  }
  const url = `${TOKEN_URL}?appkey=${encodeURIComponent(config.appKey)}&appsecret=${encodeURIComponent(config.appSecret)}`;
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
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
  stillActive: () => boolean,
  button?: NotifyButton | null,
): Promise<WorkNotifyResult> {
  const users = cleanUserIds(userIds);
  if (!users.length || users.some((id) => /[,\s]/.test(id))) return { ok: false, error: '没有可通知的 userid' };
  if (!config.appKey || !config.appSecret || !config.agentId) {
    return { ok: false, error: 'AppKey/AppSecret/AgentId 未配置完整' };
  }
  try {
    const token = await fetchAccessToken(config);
    if (!stillActive()) return { ok: false, error: '账号或提醒设置已变更' };
    // action_card 带按钮，点击打开日程详情；没有可跳转链接时退回 markdown。
    const msg =
      button && /^(?:https?|dingtalk):\/\//i.test(button.url)
        ? {
            msgtype: 'action_card',
            action_card: {
              title: title.slice(0, 60),
              markdown,
              single_title: button.title.slice(0, 24),
              single_url: button.url,
            },
          }
        : { msgtype: 'markdown', markdown: { title, text: markdown } };
    const body = {
      agent_id: Number(config.agentId),
      userid_list: users.join(','),
      msg,
    };
    const url = `${SEND_URL}?access_token=${encodeURIComponent(token)}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    const data = (await response.json().catch(() => null)) as {
      errcode?: number;
      errmsg?: string;
      task_id?: number;
    } | null;
    if (!data || data.errcode !== 0) {
      tokenCache = null;
      return {
        ok: false,
        error: `发送工作通知失败（errcode ${data?.errcode ?? '未知'}）`,
        unauthorized: data?.errcode === 88 || data?.errcode === 40014,
      };
    }
    return { ok: true, taskId: data.task_id ? String(data.task_id) : undefined };
  } catch {
    return { ok: false, error: '工作通知请求失败，请检查网络和应用凭据' };
  }
}

// 机器人凭据与开关整体保存在宿主密钥库中，按组织和账号隔离。
export async function readWorkNotify(active: PluginScope, profile: string): Promise<WorkNotifyConfig | null> {
  if (!profile || !active.secrets?.availability().available) return null;
  const value = await active.secrets.get(`workNotify:${profile}`);
  return value ? JSON.parse(value) : null;
}

export async function saveWorkNotify(active: PluginScope, profile: string, config: WorkNotifyConfig) {
  const previous = await readWorkNotify(active, profile);
  if (!config.appSecret && config.appKey === previous?.appKey) config.appSecret = previous.appSecret;
  if (config.enabled && (!config.appKey || !config.appSecret || !/^[1-9]\d*$/.test(config.agentId) ||
    !Number.isSafeInteger(Number(config.agentId)))) {
    throw new Error('请填写 AppKey、AppSecret 和有效的数字 AgentId。更换 AppKey 需重新填写密钥。');
  }
  if (config.link && (!/^https:\/\/[^\s()]+$/i.test(config.link) || !URL.canParse(config.link))) {
    throw new Error('请填写有效的 HTTPS 链接');
  }
  config.dingRobotCode ??= previous?.dingRobotCode ?? '';
  if (config.dingRobotCode && !/^[A-Za-z0-9_-]{1,160}$/.test(config.dingRobotCode)) throw new Error('请核对催办机器人编码。');
  const remove = !config.enabled && !config.appKey && !config.agentId && !config.dingRobotCode;
  await active.secrets.set(`workNotify:${profile}`, remove ? null : JSON.stringify(config));
  tokenCache = null;
}
