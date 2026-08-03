/**
 * 驾驶舱系组件的两个装配 hook（React 层，规则全在 dashboard-logic.ts）。
 *
 * 数据流形态与检查器一致：REST 拿快照，WS 事件只当"刷新铃"（version 变化即
 * 重拉），不做乐观更新、事件只存 hub 一份。
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { ApiClient, ApiErrorShape, TimelineHub } from '../api/contract.js';
import { toErrorShape } from '../api/client.js';
import type { KernelEvent } from '../../../src/kernel/events/types.js';
import type { OpenInput } from './dashboard-logic.js';

const NO_EVENTS: readonly KernelEvent[] = [];

/**
 * 事件突发的合并窗口：version 在窗口内连跳多次只触发一次重拉（尾沿去抖）。
 * 初次加载（version=0）不等待。
 */
const REFRESH_DEBOUNCE_MS = 400;

export interface ApiGetState<T> {
  data: T | null;
  error: ApiErrorShape | null;
  loading: boolean;
}

/**
 * REST GET + 事件驱动重拉。
 *
 * - version 变化即重取（尾沿去抖合并突发）；
 * - 重拉失败时**旧数据保留**、错误并排展示——刷新失败不该把用户正看着的
 *   快照整个抹成错误页；
 * - path 变化由调用方用组件 key 重挂承担（MainView 已按选中对象加 key）。
 */
export function useApiGet<T>(api: ApiClient, path: string, version = 0): ApiGetState<T> {
  const [state, setState] = useState<ApiGetState<T>>({ data: null, error: null, loading: true });
  useEffect(() => {
    let cancelled = false;
    const run = (): void => {
      void api.get<T>(path).then(
        (data) => {
          if (!cancelled) setState({ data, error: null, loading: false });
        },
        (error: unknown) => {
          if (!cancelled) {
            setState((prev) => ({ data: prev.data, error: toErrorShape(error), loading: false }));
          }
        },
      );
    };
    const timer = setTimeout(run, version === 0 ? 0 : REFRESH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api, path, version]);
  return state;
}

/**
 * 打开一条 hub 订阅并返回它的事件流；卸载时 close。
 * StrictMode 的 mount→cleanup→mount 由 open/close 配对吸收。
 */
export function useLiveEvents(hub: TimelineHub, input: OpenInput): readonly KernelEvent[] {
  useEffect(() => {
    hub.open(input);
    return () => hub.close(input.id);
    // 订阅身份由 id 完整刻画（projectId/agentId 已拼进 id 串），filter 对象逐 render 新建不重开
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hub, input.id]);
  const state = useSyncExternalStore(hub.subscribe, hub.getState);
  return state.subscriptions[input.id]?.events ?? NO_EVENTS;
}
