import type { FocusCard } from '../workday.ts';

type Call = <T>(action: string, input?: unknown) => Promise<T>;
export function dailyAssistant(call: Call, locate: (index: number) => void) {
  // 0.3.6 SDK 未声明新宿主的标签生命周期，旧宿主仍可依赖页面可见性。
  const bridge = window.workStudio as typeof window.workStudio & {
    onVisibilityChange?: (handler: (visible: boolean) => void) => void;
  };
  const workspaceId = bridge?.workspaceId;
  let id = '';
  let attached = false;
  let visible = true;
  let card: FocusCard | undefined;
  let revision = '';
  const send = (operation: string, payload?: string) =>
    call('dailyContext', {
      operation,
      workspaceId,
      id,
      ...(payload ? { payload } : {}),
    });
  function showFallback(fallback: boolean) {
    attached = !fallback;
    const bar = document.getElementById('mini-focus');
    if (bar) bar.hidden = attached;
  }
  function hide() {
    if (id) void send('hide').catch(() => undefined);
    id = '';
    showFallback(true);
  }
  function publish() {
    if (!visible || document.hidden || !card || !workspaceId) return hide();
    if (!id) id = crypto.randomUUID();
    const current = id;
    void send('show', JSON.stringify(card)).catch(() => {
      if (id === current) showFallback(true);
    });
  }
  bridge?.onVisibilityChange?.((value) => {
    visible = value;
    if (visible) publish();
    else hide();
  });
  document.addEventListener('visibilitychange', publish);
  window.addEventListener('pagehide', hide);
  return {
    set(next?: FocusCard, keys: string[] = []) {
      if (!next) {
        hide();
        card = undefined;
        revision = '';
        return;
      }
      const fingerprint = JSON.stringify([next, keys]);
      if (revision !== fingerprint) {
        revision = fingerprint;
        id = '';
      }
      card = next;
      showFallback(!attached);
      if (next) publish();
    },
    clear() {
      hide();
      card = undefined;
      revision = '';
    },
    update(event: string, data: unknown) {
      const marker = data as {
        workspaceId?: string;
        id?: string;
        index?: number;
      } | null;
      if (!workspaceId || marker?.workspaceId !== workspaceId) return;
      if (event === 'dailyRequest') {
        publish();
        return;
      }
      if (!id || marker.id !== id || !visible || document.hidden) return;
      if (event === 'dailyAttached') showFallback(false);
      if (event === 'dailyDetached') showFallback(true);
      if (event === 'dailyLocate' && typeof marker.index === 'number')
        locate(marker.index);
    },
    async draft(prompt: string) {
      if (!id || !attached) return false;
      await send('draft', prompt);
      return true;
    },
  };
}
