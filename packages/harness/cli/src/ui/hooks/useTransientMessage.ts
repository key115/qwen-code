/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  appEvents,
  AppEvent,
  type TransientMessagePayload,
} from '../../utils/events.js';

// 【補足】このファイルの役割: 入力欄の下のステータス行（StatusRow）に数秒だけ出す一時メッセージ
// （例: 「クリップボードから画像を貼り付けた」などの通知）を管理するフック。
// 呼び出し元: ui/AppContainer.tsx の useTransientMessage(...)。
// メッセージは 2 通りの経路で届く: (1) 戻り値の showMessage を直接呼ぶ、
// (2) アプリ全体のイベントバス appEvents に AppEvent.TransientMessage を emit する
// （ui/components/InputPrompt.tsx、ui/hooks/useClipboardPaste.ts など、AppContainer の外から通知したい箇所が使う）。

// 【補足】現在表示中のメッセージ。id は「自分が出したメッセージだけを消したい」ときの識別子。
// TransientMessagePayload['type'] は、別の型のプロパティの型を参照する書き方（インデックスアクセス型）。
export interface ActiveTransientMessage {
  id?: string;
  text: string;
  type: TransientMessagePayload['type'];
}

/**
 * Owns the single transient message shown in the StatusRow hint slot.
 *
 * Messages may override the default duration, remain visible until replaced,
 * or be cleared by id without disturbing a newer unrelated message. App events
 * and direct callers share the same state and timer.
 */
// StatusRow のヒント欄に一つだけ表示する一時メッセージを管理する。
// 既定の表示時間の変更、別のメッセージに置き換えるまでの常時表示、ID を指定した消去に対応する。
// ID で消去すれば、後から届いた別のメッセージには影響しない。
// アプリのイベントと直接の呼び出しで同じ状態とタイマーを共有する。
export function useTransientMessage(defaultDurationMs: number) {
  const [message, setMessage] = useState<ActiveTransientMessage | null>(null);
  // 【補足】state の message と同じ内容を ref にも持つ。タイマーのコールバックや ID 比較では、
  // 古い描画時点の state ではなく、常に最新の値を読む必要があるため。
  const currentRef = useRef<ActiveTransientMessage | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  // 【補足】payload の内容による分岐:
  // 1. payload が null → 表示中のメッセージを無条件に消す。
  // 2. message が空 → 消去要求。id 指定があれば、表示中のメッセージの id が一致するときだけ消す
  //    （後から別の処理が出した新しいメッセージを誤って消さないため）。
  // 3. それ以外 → 新しいメッセージを表示する。persist でなければ、指定時間（未指定・0 以下なら既定時間）後に消す。
  //    タイマーでは「まだ自分が表示中か」（currentRef.current === next）を確認してから消す。
  const showMessage = useCallback(
    (payload: TransientMessagePayload | null) => {
      if (!payload) {
        clearTimer();
        currentRef.current = null;
        setMessage(null);
        return;
      }

      if (!payload.message) {
        if (!payload.id || currentRef.current?.id === payload.id) {
          clearTimer();
          currentRef.current = null;
          setMessage(null);
        }
        return;
      }

      clearTimer();
      const next: ActiveTransientMessage = {
        ...(payload.id ? { id: payload.id } : {}),
        text: payload.message,
        type: payload.type,
      };
      currentRef.current = next;
      setMessage(next);

      if (!payload.persist) {
        const durationMs =
          payload.durationMs && payload.durationMs > 0
            ? payload.durationMs
            : defaultDurationMs;
        timeoutRef.current = setTimeout(() => {
          if (currentRef.current === next) {
            currentRef.current = null;
            setMessage(null);
          }
          timeoutRef.current = null;
        }, durationMs);
      }
    },
    [clearTimer, defaultDurationMs],
  );

  // 【補足】イベントバスを購読し、アンマウント時に購読解除とタイマーの解除を行う。
  useEffect(() => {
    appEvents.on(AppEvent.TransientMessage, showMessage);
    return () => {
      appEvents.off(AppEvent.TransientMessage, showMessage);
      clearTimer();
    };
  }, [clearTimer, showMessage]);

  return [message, showMessage] as const;
}
