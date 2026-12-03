/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { managedCommandId } from './managed-command-id.js';

// 【補足】このファイルの役割: managed-command-id.ts の managedCommandId() の単体テスト。
// コマンド ID を最大 128 文字（UTF-16 コード単位）に収める規則を検証する:
// - 128 文字以下はそのまま返す（冪等性キーとしてそのまま使えること）
// - 超過時は「先頭（最大 56 文字）+ ':sha256:' + 全体の SHA-256」に決定的に縮めること
// - 切断位置でサロゲートペア（絵文字など）を分断しないこと

describe('managedCommandId', () => {
  // 【補足】1 つの it で 4 つの観点をまとめて検証している:
  // 1) 短い ID は不変 2) 長い ID は 128 文字・同じ入力で同じ出力・1 文字違えば別出力
  // 3) 切断位置にサロゲートペアがあっても UTF-8 往復で壊れない（孤立サロゲートを含まない）
  // 4) 128 文字以下ならサロゲートを含んでいてもそのまま返る
  it('preserves short identities and deterministically bounds long identities', () => {
    const short = 'assistant-delta:turn:message:0';
    expect(managedCommandId(short)).toBe(short);
    const long = `harness:await_runtime:${'a'.repeat(36)}:${'b'.repeat(128)},${'c'.repeat(128)}:42`;
    const bounded = managedCommandId(long);
    expect(bounded).toHaveLength(128);
    expect(bounded).toMatch(/^harness:await_runtime:.*:sha256:[0-9a-f]{64}$/);
    expect(managedCommandId(long)).toBe(bounded);
    expect(managedCommandId(`${long}x`)).not.toBe(bounded);

    // 【補足】'assistant-delta:'（16 文字）+ 'z'×39 で 55 文字目（index 55）が絵文字の前半サロゲートになる。
    // そのため 55 文字で切られ、全長は 55 + 8 + 64 = 127 になる。
    // Buffer で UTF-8 に往復させて値が変わらない = 孤立サロゲートが無いことの確認。
    const surrogateBoundary = `assistant-delta:${'z'.repeat(39)}😀${'q'.repeat(90)}:0`;
    const surrogateBounded = managedCommandId(surrogateBoundary);
    expect(surrogateBounded).toHaveLength(127);
    expect(Buffer.from(surrogateBounded, 'utf8').toString('utf8')).toBe(
      surrogateBounded,
    );

    // 【補足】ID 種別のプレフィックスが無い場合でも同様に index 55 の絵文字の手前で切られることを確認する。
    const splitSurrogate = `${'a'.repeat(55)}😀${'b'.repeat(72)}`;
    const splitBounded = managedCommandId(splitSurrogate);
    expect(splitBounded).toHaveLength(127);
    expect(splitBounded).toBe(
      `${'a'.repeat(55)}:sha256:${splitBounded.slice(-64)}`,
    );

    // 【補足】絵文字を含んでも 128 単位以下（94 単位）なので、縮められずそのまま返る。
    const shortWake = `wake-recovery:${'z'.repeat(39)}😀${'q'.repeat(39)}`;
    expect(managedCommandId(shortWake)).toBe(shortWake);
  });
});
