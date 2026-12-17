/**
 * 日清工作台 ↔ 钉钉审批 的页面路由。
 *
 * 合并后的插件只有一个 content 页面：宿主按 ref 打开 `plugin://dingtalk-oa/content?ref=...`，
 * 这里再按 ref 前缀把审批页或日清页放进 iframe，并把主 frame 的 `window.workStudio`
 * 通过 MessageChannel 代理给 iframe（preload 只注入主 frame）。
 */

import type { WorkStudioBridge } from '@work-studio/sdk';

interface CallMessage {
  type: 'call';
  id: number;
  method: string;
  args: unknown[];
}

const bridge: WorkStudioBridge | undefined = window.workStudio;
const frame = document.querySelector<HTMLIFrameElement>('#page-frame');
const status = document.querySelector<HTMLElement>('#page-status');

if (!bridge || !frame) {
  if (status) status.textContent = '页面未在 WorkStudio 中运行。';
} else {
  const params = new URLSearchParams(location.search);
  const ref = params.get('ref') ?? '';
  const mode = ref.startsWith('dingtalk-oa://ledger') ? 'ledger' : 'approval';
  const query = new URLSearchParams(params);
  query.set('wsid', bridge.workspaceId ?? '');
  frame.src = `./${mode}/index.html?${query.toString()}`;
  document.title = mode === 'ledger' ? '日清工作台 · 钉钉审批' : '钉钉审批';
  if (status) {
    status.textContent = '';
    status.hidden = true;
  }

  const ports = new Set<MessagePort>();
  let visible = !document.hidden;
  let dailyId = '';
  if (ref === 'dingtalk-oa://ledger/today') {
    const lifecycle = bridge as WorkStudioBridge & {
      onVisibilityChange?: (handler: (visible:boolean) => void) => void;
      onClose?: (handler: () => Promise<void>) => void;
    };
    lifecycle.onVisibilityChange?.(value => {
      visible = value;
      for (const port of ports) port.postMessage({type:'visibility',visible});
    });
    lifecycle.onClose?.(async () => {
      if (dailyId) await bridge.command('dingtalk-oa','dingtalk-oa','dailyContext',
        {workspaceId:bridge.workspaceId, id:dailyId, operation:'hide'}).catch(() => undefined);
    });
  }

  async function handle(port: MessagePort, message: CallMessage): Promise<void> {
    const [a, b, c, d] = message.args;
    try {
      let data: unknown;
      switch (message.method) {
        case 'command':
          if (c === 'dailyContext' && d && typeof d === 'object' && 'operation' in d && 'id' in d &&
              d.operation === 'show' && typeof d.id === 'string') dailyId = d.id;
          data = await bridge!.command(a as string, b as string, c as string, d);
          break;
        case 'ls':
          data = await bridge!.ls(a as string, b as never);
          break;
        case 'find':
          data = await bridge!.find(a as string, b as string);
          break;
        case 'read':
          data = await bridge!.read(a as string, b as never);
          break;
        case 'grep':
          data = await bridge!.grep(a as string, b as string);
          break;
        case 'fileToken':
          data = await bridge!.fileToken(a as File);
          break;
        case 'subscribe':
          data = await bridge!.subscribe(a as string, b as string);
          break;
        case 'unsubscribe':
          bridge!.unsubscribe(a as string, b as string);
          data = undefined;
          break;
        case 'notify':
          bridge!.notify(a as string, b as string, c as string, d);
          data = undefined;
          break;
        default:
          throw new Error(`未知页面调用：${message.method}`);
      }
      port.postMessage({ type: 'result', id: message.id, ok: true, data });
    } catch (error) {
      port.postMessage({
        type: 'result',
        id: message.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  window.addEventListener('message', (event: MessageEvent<unknown>) => {
    const message = event.data as { type?: string } | null;
    if (event.source !== frame.contentWindow || !message || message.type !== 'workstudio:hello') return;
    const port = event.ports[0];
    if (!port) return;
    ports.add(port);
    port.postMessage({type:'visibility',visible});
    port.onmessage = (incoming: MessageEvent<CallMessage>) => {
      void handle(port, incoming.data);
    };
  });

  bridge.onUpdate((update) => {
    for (const port of ports) port.postMessage({ type: 'update', update });
  });
}
