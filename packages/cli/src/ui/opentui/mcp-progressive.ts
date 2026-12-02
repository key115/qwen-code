/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Progressive MCP tool availability for the OpenTUI backend (ink parity).
 *
 * As each MCP server completes discovery, `McpClientManager` emits
 * `mcp-client-update`. The ink tree coalesces those events into at most one
 * `GeminiClient.setTools()` call per ~16ms window
 * (`AppContainer.tsx:1044-1175`), so the model sees one consolidated tool
 * refresh instead of N back-to-back ones. The OpenTUI tree had NO
 * subscriber, so MCP tools discovered after startup never reached the model
 * tool table for the whole session. This module replicates the batch-flush.
 *
 * Events arrive on the shared `appEvents` emitter (the same instance the
 * registry's MCP manager emits on), so this works regardless of when
 * `config.initialize()` runs.
 *
 * 日本語
 * OpenTUI バックエンドで MCP ツールを段階的に利用可能にする仕組み（Ink と同等）。
 *
 * 各 MCP サーバーのツール探索（discovery）が完了するたびに、`McpClientManager` は
 * `mcp-client-update` イベントを発行する。Ink 側のツリーはこれらのイベントをまとめ、約 16ms の
 * ウィンドウにつき最大 1 回だけ `GeminiClient.setTools()` を呼ぶ（`AppContainer.tsx:1044-1175`）。
 * これによりモデルは N 回連続のツール更新ではなく、1 回にまとめられた更新を受け取る。
 * OpenTUI 側のツリーには購読者がいなかったため、起動後に発見された MCP ツールはセッション中ずっと
 * モデルのツール表に届かなかった。このモジュールはそのバッチフラッシュを再現する。
 *
 * イベントは共有の `appEvents` エミッター（レジストリの MCP マネージャーが発行するのと同じ
 * インスタンス）に届くため、`config.initialize()` がいつ実行されても動作する。
 */
// 【補足】このファイルの役割: 上記のとおり MCP ツール更新を LLM に伝える橋渡し。
// 「setTools()」はモデルへ送るツール定義（Tool Calling 用の関数宣言一覧）を作り直す処理。
// 【注意】現時点のリポジトリでは startMcpProgressiveDiscovery の呼び出し元は mcp-progressive.test.ts
// のみで、OpenTUI 本体（start-opentui-ui.tsx 等）からの呼び出しは見当たらない。
// Ink 側で同じイベントを購読している例: ui/hooks/useConfigInitMessage.ts。

import type { Config } from '@qwen-code/qwen-code-core';
import { appEvents } from '../../utils/events.js';

/**
 * Coalescing window for `mcp-client-update` → `setTools()`. Matches ink's
 * `MCP_BATCH_FLUSH_MS` (16 ≈ one 60Hz frame).
 *
 * 日本語
 * `mcp-client-update` → `setTools()` をまとめる時間幅。Ink の `MCP_BATCH_FLUSH_MS` と同じ
 * （16ms ≒ 60Hz の 1 フレーム）。
 */
export const MCP_BATCH_FLUSH_MS = 16;

/**
 * Subscribes to `mcp-client-update` and batch-flushes `setTools()`. Returns
 * a disposer that removes the listener and cancels any pending flush. The
 * client is read lazily at flush time so a not-yet-initialised config still
 * wires up correctly.
 *
 * 日本語
 * `mcp-client-update` を購読し、`setTools()` をまとめて実行（バッチフラッシュ）する。
 * リスナー解除と保留中フラッシュの取り消しを行う破棄関数（disposer）を返す。
 * クライアントはフラッシュ時点で遅延取得するため、まだ初期化されていない config でも正しく接続できる。
 * 【補足】opts の setTimeoutFn / clearTimeoutFn はテストで偽タイマーを差し込むための注入口
 * （依存性注入）。onError は setTools() の失敗を受け取るエラーシンク。
 * 処理の流れ: イベント受信 → scheduleFlush（タイマー未設定なら 16ms 後に予約、設定済みなら何もしない）
 * → タイマー発火で flushNow → client.setTools()。窓内の複数イベントは 1 回の setTools() にまとまる。
 */
export function startMcpProgressiveDiscovery(
  config: Config | undefined,
  opts: {
    setTimeoutFn?: (fn: () => void, ms: number) => unknown;
    clearTimeoutFn?: (handle: unknown) => void;
    onError?: (err: unknown) => void;
  } = {},
): () => void {
  if (!config) return () => {};
  const setTimeoutFn =
    opts.setTimeoutFn ??
    ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  const clearTimeoutFn =
    opts.clearTimeoutFn ??
    ((handle: unknown): void =>
      clearTimeout(handle as ReturnType<typeof setTimeout>));
  const onError = opts.onError ?? (() => {});

  let flushTimer: unknown = null;

  const flushNow = (): Promise<void> => {
    if (flushTimer !== null) {
      clearTimeoutFn(flushTimer);
      flushTimer = null;
    }
    const client = config.getGeminiClient?.();
    if (!client) return Promise.resolve();
    // GeminiClient.setTools() has no internal try/catch; route failures to
    // the error sink instead of dropping them on the floor.
    // GeminiClient.setTools() は内部に try/catch を持たないため、失敗を握りつぶさず
    // エラーシンク（onError）に流す。
    // 【補足】Promise.resolve(...) で包むのは、setTools() が同期値を返しても Promise として扱えるようにするため。
    return Promise.resolve(client.setTools()).catch((err) => {
      onError(err);
    });
  };

  const scheduleFlush = () => {
    if (flushTimer !== null) return;
    flushTimer = setTimeoutFn(() => {
      flushTimer = null;
      void flushNow();
    }, MCP_BATCH_FLUSH_MS);
  };

  const onMcpUpdate = () => {
    scheduleFlush();
  };

  appEvents.on('mcp-client-update', onMcpUpdate);

  return () => {
    appEvents.off('mcp-client-update', onMcpUpdate);
    if (flushTimer !== null) {
      clearTimeoutFn(flushTimer);
      flushTimer = null;
    }
  };
}
