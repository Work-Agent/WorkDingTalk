/**
 * iframe 内的 bridge 垫片：把 `window.workStudio` 的调用转给父页面（页面路由），
 * 由父页面用宿主注入的真实 bridge 执行。
 *
 * 只在 iframe 内、且宿主没有注入 `window.workStudio` 时安装；普通插件页不受影响。
 */

interface CallMessage {
  id: number;
  method: string;
  args: unknown[];
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

type Listener = (update: unknown) => void;

function install(): void {
  const channel = new MessageChannel();
  const pending = new Map<number, Pending>();
  const listeners = new Set<Listener>();
  const visibility = new Set<(visible:boolean) => void>();
  let visible = !document.hidden;
  let sequence = 0;

  function call(method: string, args: unknown[]): Promise<unknown> {
    const id = ++sequence;
    return new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      channel.port1.postMessage({ id, method, args } satisfies CallMessage);
    });
  }

  channel.port1.onmessage = (event: MessageEvent<unknown>) => {
    const message = event.data as
      | { type: 'result'; id: number; ok: boolean; data?: unknown; error?: string }
      | { type: 'visibility'; visible:boolean }
      | { type: 'update'; update: unknown }
      | null;
    if (!message) return;
    if (message.type === 'visibility') {
      visible = message.visible;
      for (const listener of visibility) listener(visible);
      return;
    }
    if (message.type === 'update') {
      for (const listener of listeners) listener(message.update);
      return;
    }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.ok) entry.resolve(message.data);
    else entry.reject(new Error(message.error ?? '调用失败'));
  };

  const workspaceId = new URLSearchParams(location.search).get('wsid') ?? '';

  const bridge = {
    workspaceId,
    command(domain: string, resource: string, action: string, input?: unknown) {
      return call('command', [domain, resource, action, input]);
    },
    ls(ref: string, options?: unknown) {
      return call('ls', [ref, options]);
    },
    find(ref: string, query: string) {
      return call('find', [ref, query]);
    },
    read(ref: string, options?: unknown) {
      return call('read', [ref, options]);
    },
    grep(ref: string, query: string) {
      return call('grep', [ref, query]);
    },
    fileToken(file: File) {
      return call('fileToken', [file]);
    },
    localPathOf() {
      return '';
    },
    subscribe(domain: string, resource: string) {
      return call('subscribe', [domain, resource]);
    },
    unsubscribe(domain: string, resource: string) {
      void call('unsubscribe', [domain, resource]).catch(() => undefined);
    },
    notify(domain: string, resource: string, action: string, value?: unknown) {
      void call('notify', [domain, resource, action, value]).catch(() => undefined);
    },
    onVisibilityChange(listener: (visible:boolean) => void) {
      visibility.add(listener);
      listener(visible);
      return () => visibility.delete(listener);
    },
    onUpdate(listener: Listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  (window as unknown as { workStudio: unknown }).workStudio = bridge;
  window.parent.postMessage({ type: 'workstudio:hello' }, '*', [channel.port2]);
}

const existing = (window as unknown as { workStudio?: unknown }).workStudio;
if (!existing && window.parent !== window) install();
