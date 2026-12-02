/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: src/agents/runtime/terminate-reason.ts の単体テスト。
// エージェントの終了理由（AgentTerminateMode: 最大ターン到達・時間切れ・エラー・ループ検出など）を、
// ユーザー向けの文言に変換する処理を検証する。
// 本体の主な利用元: src/agents/runtime/agent-interactive.ts（describeAgentTerminateReason）、
// src/memory/extractionAgentPlanner.ts・src/memory/metadata-migration.ts（terminateReasonMessage）。
import { describe, it, expect } from 'vitest';
import {
  describeAgentTerminateReason,
  terminateReasonMessage,
} from './terminate-reason.js';
import { AgentTerminateMode } from './agent-types.js';
import { LoopType } from '../../telemetry/types.js';

// 【補足】終了モードごとの固定文言を返すこと、ループ検出時は検出器の種類（LoopType）を括弧で付けること、
// キャンセル・シャットダウン・目標達成（GOAL）は呼び出し側が文言を決めるため undefined を返すことを確認する。
describe('describeAgentTerminateReason', () => {
  it.each([
    [AgentTerminateMode.MAX_TURNS, 'Agent stopped: maximum turns reached.'],
    [AgentTerminateMode.TIMEOUT, 'Agent stopped: time limit reached.'],
    [AgentTerminateMode.ERROR, 'Agent stopped due to an error.'],
    [AgentTerminateMode.LOOP_DETECTED, 'Agent stopped: loop detected.'],
  ])('words %s', (mode, expected) => {
    expect(describeAgentTerminateReason(mode)).toBe(expected);
  });

  it('names the detector when the loop type is known', () => {
    expect(
      describeAgentTerminateReason(
        AgentTerminateMode.LOOP_DETECTED,
        LoopType.TURN_TOOL_CALL_CAP,
      ),
    ).toBe('Agent stopped: loop detected (turn_tool_call_cap).');
  });

  it.each([
    AgentTerminateMode.CANCELLED,
    AgentTerminateMode.SHUTDOWN,
    AgentTerminateMode.GOAL,
  ])('leaves %s to the caller', (mode) => {
    expect(describeAgentTerminateReason(mode)).toBeUndefined();
  });
});

// 【補足】終了理由の文字列を表示用メッセージに変換する関数の検証。既知のモード名なら文言に置き換え、
// それ以外の自由文はそのまま通し、空や未指定なら呼び出し側の代替テキスト（第 2 引数）を使う。
// どの場合でも内部トークン（'MAX_TURNS' などのモード名そのもの）がユーザーに表示されないことが重要。
describe('terminateReasonMessage', () => {
  it('replaces a known mode with its wording', () => {
    expect(
      terminateReasonMessage(
        AgentTerminateMode.MAX_TURNS,
        'Dream agent failed',
      ),
    ).toBe('Agent stopped: maximum turns reached.');
  });

  it('passes an unrecognized reason through unchanged', () => {
    expect(
      terminateReasonMessage('Model timed out', 'Dream agent failed'),
    ).toBe('Model timed out');
  });

  // 【補足】'toString' などは Object.prototype から継承されたキー。判定に `in` 演算子を使うと
  // これらをモード名と誤認するため、Object.hasOwn で判定していることを確認する。
  it.each(['toString', 'constructor', 'valueOf'])(
    'passes %s through instead of mistaking it for a mode',
    (reason) => {
      // Inherited keys answer `in` but not `hasOwn`; only the latter
      // matches what the token check claims to test.
      //
      // 日本語
      // 継承したキーは in で検出されますが、hasOwn では検出されません。
      // 内部トークンの判定が意図する挙動を確認できるのは後者です。
      expect(terminateReasonMessage(reason, 'Dream agent failed')).toBe(reason);
    },
  );

  it('falls back to the caller text when there is no reason', () => {
    expect(terminateReasonMessage(undefined, 'Dream agent failed')).toBe(
      'Dream agent failed',
    );
  });

  it('falls back rather than reporting an empty reason', () => {
    expect(terminateReasonMessage('', 'Dream agent failed')).toBe(
      'Dream agent failed',
    );
  });

  // 【補足】enum の全値について、モード名そのものがメッセージとして返らないことを網羅的に確認する。
  it.each(Object.values(AgentTerminateMode))(
    'never reports %s as the message',
    (mode) => {
      expect(terminateReasonMessage(mode, 'Dream agent failed')).not.toBe(mode);
    },
  );

  it.each([AgentTerminateMode.CANCELLED, AgentTerminateMode.SHUTDOWN])(
    'uses the caller text for %s',
    (mode) => {
      expect(terminateReasonMessage(mode, 'Dream agent cancelled')).toBe(
        'Dream agent cancelled',
      );
    },
  );
});
