/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 自動メモリ生成の「実行戦略」を選ぶ処理（./strategy-selection.ts）のテスト。
// 戦略は判別共用体（kind フィールドで種類を区別するユニオン型）で表される:
//   - existing: SDK 利用時。呼び出し側（SDK）が独自にメモリ生成を制御する
//   - fork_full_context: 既定。親エージェントの会話コンテキスト全体を引き継いだフォークで生成する
//   - independent_model_incremental: 別モデルで増分処理する（このテストでは選ばれない）
// 機能の有効/無効や実行頻度は呼び出し元の AutoMemoryExtractionService が先に判定する。
import { describe, expect, it } from 'vitest';
import {
  AutoMemoryGenerationStrategySession,
  resolveAutoMemoryGenerationSelection,
} from './strategy-selection.js';

describe('auto-memory generation strategy selection', () => {
  it('keeps SDK-controlled generation on the caller-provided path', () => {
    expect(resolveAutoMemoryGenerationSelection(true)).toEqual({
      kind: 'existing',
    });
  });

  it('generates in the parent context by default', () => {
    expect(resolveAutoMemoryGenerationSelection(false)).toEqual({
      kind: 'fork_full_context',
    });
  });

  // 【補足】AutoMemoryGenerationStrategySession は最初の判定結果を CLI セッションの間ずっと固定する。
  // 2 回目に引数（true）を変えても、1 回目と同じオブジェクト（toBe = 同一参照）が返ることを確認する。
  // 途中で戦略が変わると増分処理の状態と整合しなくなるのを防ぐため。
  it('freezes the selection for the session', () => {
    const session = new AutoMemoryGenerationStrategySession();

    expect(session.resolve(false)).toEqual({ kind: 'fork_full_context' });
    expect(session.resolve(true)).toBe(session.resolve(false));
  });
});
