/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /goal pause で一時停止したときの「停止理由」文字列が、
// core（packages/core/src/goals/goal-protocol.ts の GOAL_PAUSE_REASON_COMMAND）と
// SDK（@qwen-code/sdk/daemon 側の複製定義）で一致していることを固定する契約テスト（contract test）。
// SDK は core に依存できないため、両方を import できる cli パッケージにこのテストを置いている。
import { describe, expect, it } from 'vitest';
import {
  GOAL_PAUSE_REASON_COMMAND,
  validateGoalPauseReason,
} from '@qwen-code/qwen-code-core';
import { GOAL_PAUSE_REASON_COMMAND as SDK_GOAL_PAUSE_REASON_COMMAND } from '@qwen-code/sdk/daemon';

// The Web Shell pauses through the SDK's hand-duplicated wire types, which
// carry their own copy of this reason so the SDK stays independent of Core.
// The daemon validates what arrives against Core's rules, so the two copies
// have to agree -- and the SDK has no dependency path to Core, so pin the
// contract here, where both packages are importable.
// 日本語
// Web Shell は SDK 側で手書き複製したワイヤ型（wire types）を通じて一時停止を行う。SDK を core から
// 独立させるため、この停止理由の文字列も SDK が独自にコピーを持っている。
// 一方デーモン（daemon）は受け取った値を core のルールで検証するので、2 つのコピーは一致していなければならない。
// SDK から core への依存経路は無いため、両パッケージを import できるこの場所で契約を固定する。
describe('goal pause reason wire contract', () => {
  // SDK 側と core 側の定数が完全に同じ文字列であること（どちらかだけ変更されると検出できる）。
  it('is identical across core and the SDK', () => {
    expect(SDK_GOAL_PAUSE_REASON_COMMAND).toBe(GOAL_PAUSE_REASON_COMMAND);
  });

  // SDK 側の値が、デーモンで適用されるバリデータ validateGoalPauseReason() を通る（null = エラーなし）こと。
  it('passes the validator the daemon applies to it', () => {
    expect(validateGoalPauseReason(SDK_GOAL_PAUSE_REASON_COMMAND)).toBeNull();
  });
});
