/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: クライアント（SDK・Web UI）へ送るイベントから、スキル詳細
// （`_meta.availableSkillDetails`、利用可能なスキルの詳細情報）を取り除く（redaction）。
// 実処理は packages/acp-bridge/src/available-commands-retention.ts の omitAvailableSkillDetails で、
// ここでは別名 omitSkillDetailsForSdkSurface として再エクスポートする（`import { a as b }` は別名インポート）。
// 呼び出し元: routes/sse-events.ts（SSE 送信時）、routes/session.ts、routes/standalone-sessions.ts
// （セッションのロード応答）。

import {
  omitAvailableSkillDetails as omitSkillDetailsForSdkSurface,
  type BridgeEvent,
} from '@qwen-code/acp-bridge/eventBus';

export { omitSkillDetailsForSdkSurface };

/**
 * `POST /session/:id/load` embeds the replay snapshot (compacted turns plus
 * the in-flight journal) directly in the response body; apply the same
 * redaction to those frames as the SSE egress does.
 *
 * 日本語
 * `POST /session/:id/load` はリプレイ用スナップショット（圧縮済みのターンと実行中のジャーナル）を
 * レスポンスボディに直接埋め込むので、それらのフレームにも SSE 送出時と同じ秘匿処理を適用する。
 *
 * 【補足】ジェネリクス `<T extends {...}>` により、呼び出し元の具体的な型を保ったまま返す。
 * 3 つの配列がどれも無ければ同じオブジェクトをそのまま返し、ある配列だけ map で変換した
 * 新しいオブジェクトを作る（元のオブジェクトは変更しない）。
 */
export function omitSkillDetailsFromReplayArrays<
  T extends {
    compactedReplay?: BridgeEvent[];
    liveJournal?: BridgeEvent[];
    lifecycleReplay?: BridgeEvent[];
  },
>(session: T): T {
  if (
    !session.compactedReplay &&
    !session.liveJournal &&
    !session.lifecycleReplay
  )
    return session;
  return {
    ...session,
    ...(session.compactedReplay
      ? {
          compactedReplay: session.compactedReplay.map(
            omitSkillDetailsForSdkSurface,
          ),
        }
      : {}),
    ...(session.lifecycleReplay
      ? {
          lifecycleReplay: session.lifecycleReplay.map(
            omitSkillDetailsForSdkSurface,
          ),
        }
      : {}),
    ...(session.liveJournal
      ? {
          liveJournal: session.liveJournal.map(omitSkillDetailsForSdkSurface),
        }
      : {}),
  };
}
