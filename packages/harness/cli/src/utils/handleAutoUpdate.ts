/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { UpdateObject } from '../ui/utils/updateCheck.js';
import { updateEventEmitter } from './updateEventEmitter.js';
import { MessageType, type HistoryItem } from '../ui/types.js';
import {
  appEvents,
  AppEvent,
  LONG_TRANSIENT_MESSAGE_DURATION_MS,
  TransientMessageType,
} from './events.js';

// 【補足】このファイルの役割: CLI の新バージョン確認・自動更新の進捗イベント（updateEventEmitter）を、
// TUI の表示状態に結び付ける。主な呼び出し元: ui/AppContainer.tsx（React の useEffect 内で登録し、
// 戻り値の解除関数をクリーンアップで呼ぶ想定）。
// - update-received: 更新情報を受信 → 更新中ならスピナー表示用に status='updating' を設定。
// - update-failed  : 失敗 → 直前の情報に失敗状態とメッセージを書き込む。
// - update-success : 成功 → 更新情報を消し、成功の一時メッセージを 10 秒表示。
// - update-info    : 情報メッセージ → 会話履歴に INFO 行として追加。
// setUpdateInfo は React の state setter で、値そのもの、または「前の値を受け取って新しい値を返す関数」を渡せる。
export function setUpdateHandler(
  addItem: (item: Omit<HistoryItem, 'id'>, timestamp: number) => void,
  setUpdateInfo: (
    info:
      | UpdateObject
      | null
      | ((prev: UpdateObject | null) => UpdateObject | null),
  ) => void,
) {
  const handleUpdateReceived = (info: UpdateObject) => {
    if (info.isUpdating) {
      setUpdateInfo({ ...info, status: 'updating' });
    } else {
      // No auto-update — store info but don't show updating spinner
      // 自動更新はないので、情報は保存しても更新中のスピナーは出さない。
      setUpdateInfo({ ...info });
    }
  };

  const handleUpdateFailed = (data: { message: string }) => {
    setUpdateInfo((prev) => {
      if (!prev) return null;
      return {
        ...prev,
        status: 'failed' as const,
        message: data.message,
        isUpdating: false,
      };
    });
  };

  const handleUpdateSuccess = (data: { message: string }) => {
    setUpdateInfo(null);
    appEvents.emit(AppEvent.TransientMessage, {
      id: 'auto-update-success',
      message: data.message,
      type: TransientMessageType.Success,
      durationMs: LONG_TRANSIENT_MESSAGE_DURATION_MS,
    });
  };

  const handleUpdateInfo = (data: { message: string }) => {
    addItem(
      {
        type: MessageType.INFO,
        text: data.message,
      },
      Date.now(),
    );
  };

  updateEventEmitter.on('update-received', handleUpdateReceived);
  updateEventEmitter.on('update-failed', handleUpdateFailed);
  updateEventEmitter.on('update-success', handleUpdateSuccess);
  updateEventEmitter.on('update-info', handleUpdateInfo);

  return () => {
    updateEventEmitter.off('update-received', handleUpdateReceived);
    updateEventEmitter.off('update-failed', handleUpdateFailed);
    updateEventEmitter.off('update-success', handleUpdateSuccess);
    updateEventEmitter.off('update-info', handleUpdateInfo);
  };
}
