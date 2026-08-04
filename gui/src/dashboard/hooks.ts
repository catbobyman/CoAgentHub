/**
 * 驾驶舱系组件的两个装配 hook（React 层，规则全在 dashboard-logic.ts）。
 *
 * 数据流形态与检查器一致：REST 拿快照，WS 事件只当"刷新铃"（version 变化即
 * 重拉），不做乐观更新、事件只存 hub 一份。
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ApiClient, ApiErrorShape, TimelineHub } from '../api/contract.js';
import { toErrorShape } from '../api/client.js';
import type { KernelEvent } from '../../../src/kernel/events/types.js';
import { shouldDebounceFetch, type FetchKey, type OpenInput } from './dashboard-logic.js';

const NO_EVENTS: readonly KernelEvent[] = [];

/**
 * 事件突发的合并窗口：version 在窗口内连跳多次只触发一次重拉（尾沿去抖）。
 * 只对"同一路径重拉"生效；初次加载与换路径都不等待
 * （判据在 dashboard-logic.shouldDebounceFetch，那边直测）。
 */
const REFRESH_DEBOUNCE_MS = 400;

export interface ApiGetState<T> {
  data: T | null;
  error: ApiErrorShape | null;
  loading: boolean;
}

/** 内部态：额外记住 data/error 属于哪个 path，用来判定"换了对象"。 */
interface ApiGetSlot<T> extends ApiGetState<T> {
  path: string;
}

function pending<T>(path: string): ApiGetSlot<T> {
  return { data: null, error: null, loading: true, path };
}

/**
 * REST GET + 事件驱动重拉。
 *
 * 两种"要重取"分得很清，别混：
 * - **version 变化＝同一路径重拉**：旧数据留着不闪白，重拉失败时旧快照保留、
 *   错误并排展示——刷新失败不该把用户正看着的快照整个抹成错误页；
 * - **path 变化＝换了对象**：上一个对象的 data/error 立刻作废（在 render 期同步
 *   清，不能等 effect——否则这一帧仍会把上一个对象的数据渲染出去），新请求也
 *   不压去抖窗口直接发。这条是 hook 自己的保证，调用方不必再靠组件 key 重挂
 *   来兜底（MainView 的 key 仍保留，那是给别的局部状态用的）。
 */
export function useApiGet<T>(api: ApiClient, path: string, version = 0): ApiGetState<T> {
  const [state, setState] = useState<ApiGetSlot<T>>(() => pending<T>(path));
  const lastFetch = useRef<FetchKey | null>(null);
  // render 期的"派生自 props 的 state"重置：React 会丢弃本轮输出立刻重渲，
  // 不会有一帧把旧 path 的数据交出去。
  let current = state;
  if (state.path !== path) {
    current = pending<T>(path);
    setState(current);
  }
  useEffect(() => {
    const debounced = shouldDebounceFetch(lastFetch.current, path, version);
    lastFetch.current = { path, version };
    let cancelled = false;
    const run = (): void => {
      void api.get<T>(path).then(
        (data) => {
          if (!cancelled) setState({ data, error: null, loading: false, path });
        },
        (error: unknown) => {
          if (!cancelled) {
            // prev 必属当前 path（换 path 时 cleanup 已 cancel 上一发），故 data 直接沿用
            setState((prev) => ({
              data: prev.data,
              error: toErrorShape(error),
              loading: false,
              path,
            }));
          }
        },
      );
    };
    const timer = setTimeout(run, debounced ? REFRESH_DEBOUNCE_MS : 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api, path, version]);
  return current;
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
