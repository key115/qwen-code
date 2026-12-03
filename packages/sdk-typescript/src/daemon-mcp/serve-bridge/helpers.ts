/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared utility functions for serve-bridge tool handlers.
 */
/**
 * 日本語
 * serve-bridge のツールハンドラーで共有するユーティリティ関数。
 *
 * 【補足】このファイルの役割: tools/*.ts の各ツールが使う
 * セッション ID の解決（resolveSessionId）と、例外を MCP のエラー結果に変換するラッパー（handler）を提供する。
 */

import type { BridgeState } from './types.js';

/**
 * Resolve the session ID from explicit arg or default state.
 * Returns the session ID or throws a descriptive error.
 *
 * 日本語
 * 明示された引数、なければ状態に保存された既定値からセッション ID を決める。
 * 見つかったセッション ID を返し、なければ分かりやすいエラーを投げる。
 * 【補足】エラー文は LLM が読む前提なので「次に何をすべきか」（session_create を呼ぶ等）を含めている。
 */
export function resolveSessionId(
  state: BridgeState,
  explicitSessionId?: string,
): string {
  const sessionId = explicitSessionId ?? state.defaultSessionId;
  if (!sessionId) {
    throw new Error(
      'No session active. Call session_create first, or pass an explicit session_id.',
    );
  }
  // Bump activity timestamp so workspace operations reset the idle TTL
  // 活動時刻を更新し、ワークスペース操作でもアイドル TTL（idle TTL）がリセットされるようにする
  // 【補足】sse.ts の startSessionCleanup() は lastActivityMs が古い SSE 接続を閉じる。
  // プロンプトを送らずファイル操作だけしていても接続を切られないようにするための処理。
  const stream = state.eventStreams.get(sessionId);
  if (stream) {
    stream.lastActivityMs = Date.now();
  }
  return sessionId;
}

/**
 * Create an MCP tool handler that catches errors and returns them as
 * isError responses. Logs error details to stderr for debugging.
 *
 * 日本語
 * 例外を捕まえて isError レスポンスとして返す MCP ツールハンドラーを作る。
 * デバッグ用にエラー詳細を stderr に出力する。
 * 【補足】ツール内で throw されたエラーを MCP プロトコルエラーにせず「ツール結果としての失敗」に
 * 変換することで、LLM がエラー文を見て対処できる。戻り値は (args, extra) を受ける高階関数。
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
export function handler<T>(
  fn: (args: T) => Promise<any>,
): (args: T, extra: unknown) => Promise<any> {
  return async (args: T, _extra: unknown) => {
    try {
      return await fn(args);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Log full error with stack for debugging
      // デバッグ用に、スタック付きの完全なエラーを出力する
      if (err instanceof Error && err.stack) {
        process.stderr.write(`[serve-bridge] Tool error: ${err.stack}\n`);
      } else {
        process.stderr.write(`[serve-bridge] Tool error: ${message}\n`);
      }
      return {
        content: [{ type: 'text', text: message }],
        isError: true,
      };
    }
  };
}
