/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Update-notice wiring (ink AppContainer parity): registers the shared
 * handler so notices deferred while a turn streams queue up, and drains the
 * queue the moment the turn returns to idle — flush is the only drain of
 * pendingNotifications, so a deferred notice would otherwise never reach the
 * transcript.
 *
 * 日本語
 * 更新通知の配線（Ink の AppContainer と同等）: 共有ハンドラーを登録し、ターンのストリーミング中に
 * 保留された通知がキューに溜まるようにし、ターンがアイドルに戻った瞬間にキューを吐き出す（drain）。
 * flush が pendingNotifications を吐き出す唯一の手段なので、これがないと保留された通知は
 * トランスクリプトに永遠に届かない。
 */

// 【補足】このファイルの役割: OpenTUI 版 UI で、CLI の自動更新（新バージョン通知・インストール結果）
// メッセージを履歴に追加するためのカスタムフック（React Hook）。
// 呼び出し元: ./start-opentui-ui.tsx（useUpdateNoticeFlush(addUpdateItem, setUpdateInfo, isIdleRef, live.streaming)）。
// 実際の通知処理は ../handleAutoUpdate.ts の setUpdateHandler()。isIdleRef.current が false
// （応答ストリーミング中）の間は通知を pendingNotifications に溜め、会話表示を乱さないようにする。

import { useEffect, useRef } from 'react';
import { setUpdateHandler } from '../handleAutoUpdate.js';
import type { HistoryItemWithoutId } from '../types.js';
import type { UpdateObject } from '../utils/updateCheck.js';

export function useUpdateNoticeFlush(
  addItem: (item: HistoryItemWithoutId, timestamp: number) => void,
  setUpdateInfo: (info: UpdateObject | null) => void,
  isIdleRef: { current: boolean },
  streaming: boolean,
): void {
  // 【補足】ReturnType<typeof setUpdateHandler> は「setUpdateHandler の戻り値の型」を
  // 関数定義から自動で取り出す TypeScript のユーティリティ型。useRef は再描画をまたいで値を保持する箱。
  const updateHandlerRef = useRef<ReturnType<typeof setUpdateHandler> | null>(
    null,
  );
  // 【補足】1 つ目の effect: ハンドラーを登録し、アンマウント（または依存値の変化）時に
  // handler.cleanup で登録解除する（useEffect の戻り値がクリーンアップ関数）。
  // 2 つ目の effect: streaming が false（アイドル）になるたびに flush で保留通知を履歴へ流す。
  useEffect(() => {
    const handler = setUpdateHandler(addItem, setUpdateInfo, isIdleRef);
    updateHandlerRef.current = handler;
    return handler.cleanup;
  }, [addItem, setUpdateInfo, isIdleRef]);
  useEffect(() => {
    if (!streaming) updateHandlerRef.current?.flush();
  }, [streaming]);
}
