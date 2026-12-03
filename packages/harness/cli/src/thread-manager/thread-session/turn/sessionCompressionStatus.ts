/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 自动压缩的瞬时状态桥：把 `CompressionProgress` 通知成压缩中 / 清除状态。
 * 只处理本会话、`target: 'main'` 的非 manual 压缩；manual 归命令链，避免两套状态源。
 *
 * 日本語
 * 自動圧縮の一時的な状態をつなぐブリッジ：`CompressionProgress` イベントを「圧縮中」/「状態クリア」の
 * 通知に変換する。対象は自セッションかつ `target: 'main'` の手動（manual）以外の圧縮だけ。
 * manual は /compact コマンド側（sessionCompactCommand.ts）が status を出すので、状態の発生源が
 * 二重にならないよう除外する。
 */

// 【補足】このファイルの役割:
// - 会話が長くなりコンテキストウィンドウが逼迫すると、core が自動で履歴圧縮を行う。その間ホスト UI に
//   「compacting」を表示し、終われば消すための status フレームを送る。
// - 併せて、圧縮のために消費したトークン使用量（CompressionUsage）も status フレームで送る。
// - 呼び出し元: thread-manager/thread-session/threadSession.ts が installSessionCompressionStatusBridge
//   で設置し、ターン終了時に clear()、セッション終了時に dispose() を呼ぶ。

import { randomUUID } from 'node:crypto';
import {
  CoreEvent,
  coreEvents,
  projectCompactUsageForSdk,
  type CompressionProgressPayload,
  type SDKMessage,
  type SDKStatus,
} from '@qwen-code/core';
import { buildCompactionStatusMessage } from './compactWireFrames.js';

export interface SessionCompressionStatusBridge {
  /** Clear a running status when a turn terminates without a terminal progress event. */
  // 進捗の終端イベントなしにターンが終わった場合、実行中の状態表示を消す。
  clear(): void;
  dispose(): void;
}

export function installSessionCompressionStatusBridge(options: {
  readonly sessionId: string;
  readonly emit: (message: SDKMessage) => void;
}): SessionCompressionStatusBridge {
  let running = false;

  const emitStatus = (status: SDKStatus): void => {
    options.emit(buildCompactionStatusMessage(options.sessionId, status));
  };

  const clear = (): void => {
    if (!running) return;
    running = false;
    emitStatus(null);
  };

  // 【補足】running フラグで「圧縮中」を二重送信しない。starting で 'compacting' を送り、
  // done/failed で null（クリア）を送る。CompressionProgress はプロセス全体のイベントなので
  // sessionId で自セッション分に絞っている。
  const handleProgress = (payload: CompressionProgressPayload): void => {
    if (
      payload.sessionId !== options.sessionId ||
      payload.target !== 'main' ||
      payload.trigger === 'manual'
    ) {
      return;
    }

    if (payload.stage === 'starting') {
      if (running) return;
      running = true;
      emitStatus('compacting');
      return;
    }

    if (payload.stage === 'done' || payload.stage === 'failed') {
      clear();
    }
  };

  coreEvents.on(CoreEvent.CompressionProgress, handleProgress);
  // Failed compression usage also covers manual and subagent requests.
  // 圧縮失敗時の使用量には、手動とサブエージェントの要求も含める。
  const unsubscribeUsage = coreEvents.onSessionEvent(
    CoreEvent.CompressionUsage,
    options.sessionId,
    (payload) =>
      options.emit({
        type: 'system',
        subtype: 'status',
        status: null,
        usage: projectCompactUsageForSdk(payload.usage),
        modelRequestIds: payload.modelRequestIds,
        ...(payload.agentId ? { agent_id: payload.agentId } : {}),
        uuid: randomUUID(),
        session_id: options.sessionId,
      }),
  );

  return {
    clear,
    dispose: () => {
      unsubscribeUsage();
      coreEvents.off(CoreEvent.CompressionProgress, handleProgress);
      clear();
    },
  };
}
