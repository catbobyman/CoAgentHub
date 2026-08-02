/**
 * 应用装配：ApiClient + TimelineHub（ws-manager）各一个单例，外壳消费。
 *
 * - 401 → 会话失效全屏态（内核 401 中文 message 原样直显，里面已指路 coagent gui）；
 * - WS 生命周期跟随 App：mount 时 start，unmount 时 dispose（StrictMode 的
 *   mount→cleanup→mount 由 start/dispose 幂等配对吸收）。
 */
import { useEffect, useRef, useState } from 'react';
import type { ApiClient } from './api/contract.js';
import { createApiClient } from './api/client.js';
import { createWsManager, type WsManager } from './api/ws-manager.js';
import { SessionExpired } from './shell/SessionExpired.js';
import { Shell } from './shell/Shell.js';

export function App() {
  const [sessionMessage, setSessionMessage] = useState<string | null>(null);

  const apiRef = useRef<ApiClient | null>(null);
  apiRef.current ??= createApiClient({
    onUnauthorized: (error) => setSessionMessage(error.message),
  });

  const hubRef = useRef<WsManager | null>(null);
  hubRef.current ??= createWsManager();

  useEffect(() => {
    const hub = hubRef.current;
    if (hub === null) return;
    hub.start();
    return () => hub.dispose();
  }, []);

  if (sessionMessage !== null) {
    return <SessionExpired message={sessionMessage} />;
  }
  return <Shell api={apiRef.current} hub={hubRef.current} />;
}
