/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  DEFAULT_WRITER_IDLE_TIMEOUT_MS,
  resolveWriterIdleBudgetMs,
} from './sse-events.js';

// 【補足】このファイルの役割: SSE（Server-Sent Events）ストリームの「書き込み停滞（writer stall）」回収
// 処理（reaper）が使う時間予算の解決ロジックを検証する単体テスト。
// - 対象: `resolveWriterIdleBudgetMs()` と `DEFAULT_WRITER_IDLE_TIMEOUT_MS`
//   （実体は packages/cli/src/serve/daemon-status.ts に定義され、./sse-events.ts から再エクスポートされる）。
// - 本番での呼び出し元: ./sse-events.ts の SSE 書き込み処理と、../run-qwen-serve.ts / ../daemon-status.ts
//   のステータス報告（`--writer-idle-timeout-ms` フラグの値を渡す）。
// - 受信側が読まなくなり `drain` 待ちで詰まった writer を何秒で強制的に追い出すかを決める値なので、
//   既定値が「無効」に戻ると停滞した接続が溜まり続けてデーモン全体が応答不能になる回帰を防ぐ目的がある。

describe('SSE writer-stall budget resolution', () => {
  // 【補足】フラグ未指定（undefined）のとき、reaper が既定で有効（60 秒）になることを検証する。
  // `60_000` は数値リテラルの区切り記法（Java の `60_000` と同じ）で値は 60000。
  it('defaults the reaper ON at 60s when the flag is unset', () => {
    // The production incident accumulated stalled writers for hours
    // because the reaper was opt-in. The default must be a positive
    // budget — a regression back to "unset = disabled" fails here.
    //
    // 日本語
    // 本番の障害では、reaper がオプトイン（明示的に有効化しない限り無効）だったため、停滞した writer が
    // 何時間も溜まり続けた。既定値は正の予算でなければならず、「未設定 = 無効」へ戻る回帰はここで失敗する。
    expect(DEFAULT_WRITER_IDLE_TIMEOUT_MS).toBe(60_000);
    expect(resolveWriterIdleBudgetMs(undefined)).toBe(60_000);
  });

  // 【補足】明示的に正の値が渡された場合は既定値より優先され、そのまま返ることを検証する。
  it('lets an explicit positive flag value win', () => {
    expect(resolveWriterIdleBudgetMs(200)).toBe(200);
    expect(resolveWriterIdleBudgetMs(300_000)).toBe(300_000);
  });

  // 【補足】0 以下の値は「reaper 無効」を意味する 0 に正規化されることを検証する。CLI フラグは正の整数しか
  // 受け付けないため、この経路はデーモンをコードから直接組み込む（direct embed）場合にのみ使われる。
  it('treats non-positive values as disabled (direct embeds only)', () => {
    expect(resolveWriterIdleBudgetMs(0)).toBe(0);
    expect(resolveWriterIdleBudgetMs(-5)).toBe(0);
  });
});
