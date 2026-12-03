/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Portions derived from vybestack/llxprt-code (Apache-2.0),
 * Copyright 2025 Vybestack LLC. See NOTICE for attribution details.
 */

import { InternalStdinContext } from 'ink';
import type { InputEvent } from '../../ink/events/input-event.js';
import type React from 'react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
} from 'react';
import {
  parseMouseEvent,
  type MouseEvent,
  type MouseEventName,
  type MouseHandler,
} from '../utils/mouse.js';

// 【補足】このファイルの役割: 端末のマウスイベント（主にホイールスクロールやクリック）を、
// 購読（subscribe）方式で UI コンポーネントに配る Context。
// Provider は interactiveCli.tsx で `<MouseProvider mouseEventsEnabled={...}>` として配置される。
// 購読側の例: contexts/ScrollProvider.tsx が useMouse() でホイール操作を受け取り、スクロールに使う。
// 端末はマウス操作をエスケープシーケンス（文字列）で送ってくるので、utils/mouse.ts の parseMouseEvent で解析する。

// 【補足】型だけを再エクスポートする（`export type { ... }`）。利用側は utils/mouse.ts を直接 import しなくて済む。
export type { MouseEvent, MouseEventName, MouseHandler };

interface MouseContextValue {
  subscribe: (handler: MouseHandler) => void;
  unsubscribe: (handler: MouseHandler) => void;
}

const MouseContext = createContext<MouseContextValue | undefined>(undefined);

export function useMouseContext() {
  const context = useContext(MouseContext);
  if (!context) {
    throw new Error('useMouseContext must be used within a MouseProvider');
  }
  return context;
}

// 【補足】マウスイベントを受け取るためのフック。isActive が false の間は購読しない。
// handler は useCallback などで安定させておかないと、描画のたびに購読の解除・登録が繰り返される。
// 第 2 引数 `{ isActive = true } = {}` は、分割代入とデフォルト値を組み合わせた「名前付き省略可能引数」の書き方。
export function useMouse(handler: MouseHandler, { isActive = true } = {}) {
  const { subscribe, unsubscribe } = useMouseContext();

  useEffect(() => {
    if (!isActive) {
      return;
    }

    subscribe(handler);
    return () => unsubscribe(handler);
  }, [isActive, handler, subscribe, unsubscribe]);
}

export function MouseProvider({
  children,
  mouseEventsEnabled,
}: {
  children: React.ReactNode;
  mouseEventsEnabled?: boolean;
}) {
  const { internal_eventEmitter } = useContext(InternalStdinContext);
  const subscribers = useRef<Set<MouseHandler>>(new Set()).current;

  const subscribe = useCallback(
    (handler: MouseHandler) => {
      subscribers.add(handler);
    },
    [subscribers],
  );

  const unsubscribe = useCallback(
    (handler: MouseHandler) => {
      subscribers.delete(handler);
    },
    [subscribers],
  );

  useEffect(() => {
    if (!mouseEventsEnabled) {
      return;
    }

    // Ink emits wheel reports as input events after joining split sequences.
    // A separate stdin reader would compete with Ink's readable handler.
    // Ink は分割されたシーケンスを結合した後、ホイール操作の通知を入力イベントとして送る。
    // 標準入力を別に読み取ると、Ink の readable ハンドラーと競合する。
    // 【補足】handleInput の流れ:
    // 1. 入力イベントの生シーケンスをマウスイベントとして解析する（マウス以外なら何もしない）。
    // 2. 登録順に購読者へ渡し、いずれかが true を返すか event.handled を立てたら、そこで配信を打ち切る
    //    （ネストしたスクロール領域で、内側が処理したら外側には伝えない、といった制御のため）。
    const handleInput = (input: InputEvent) => {
      const event = parseMouseEvent(input.keypress.sequence ?? '')?.event;
      if (!event) return;
      for (const handler of subscribers) {
        if (handler(event) || event.handled) break;
      }
    };
    internal_eventEmitter.on('input', handleInput);
    return () => {
      internal_eventEmitter.removeListener('input', handleInput);
    };
  }, [internal_eventEmitter, mouseEventsEnabled, subscribers]);

  const contextValue = useMemo(
    () => ({ subscribe, unsubscribe }),
    [subscribe, unsubscribe],
  );

  return (
    <MouseContext.Provider value={contextValue}>
      {children}
    </MouseContext.Provider>
  );
}
