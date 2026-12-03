/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { LlmEventType, type ServerLlmStreamEvent } from '../core/turn.js';
import { logLoopDetected } from '../telemetry/loggers.js';
import { LoopReason, LoopType } from '../telemetry/types.js';
import { TurnToolCallCap } from './turn-tool-call-cap.js';

// 【補足】このファイルの役割: turn-tool-call-cap.ts の TurnToolCallCap（1 ターンのツール呼び出し数の
// 上限 `model.maxToolCallsPerTurn` を数えるクラス）の単体テスト。
// 本番では packages/core/src/core/client.ts のストリーム処理がイベントごとに check() を呼び、
// true になったらターンを打ち切る。ここではストリームイベントを手で作って直接渡し、
// 上限超過・再試行（Retry）時の巻き戻し・reset による再カウントを確認する。

// 【補足】テレメトリ送信（logLoopDetected）をモック化し、実際には何も送らずに
// 「呼ばれたか・どんな引数か」だけを検証できるようにする。
vi.mock('../telemetry/loggers.js', () => ({ logLoopDetected: vi.fn() }));

// 【補足】テスト用のストリームイベント生成ヘルパー。
// call(id): ツール呼び出し要求（ToolCallRequest）、finished: モデル応答 1 回分の完了、
// retry: 失敗した試行のやり直し。`as ServerLlmStreamEvent` は必要なフィールドだけ持つ
// オブジェクトを型に合わせるための型アサーション（実行時の変換は行わない）。

const call = (id: string) =>
  ({
    type: LlmEventType.ToolCallRequest,
    value: { callId: id, name: 'read_file', args: {} },
  }) as ServerLlmStreamEvent;
const finished = { type: LlmEventType.Finished } as ServerLlmStreamEvent;
const retry = { type: LlmEventType.Retry } as ServerLlmStreamEvent;

// 【補足】上限 limit を返すだけの最小限の Config スタブで TurnToolCallCap を作り、
// reset() でターンを開始した状態にして返す。`as unknown as Config` は本物の Config の
// 他のメソッドを実装せずに済ませるための二段階の型キャスト。
function cap(limit: number) {
  const config = {
    getMaxToolCallsPerTurn: () => limit,
  } as unknown as Config;
  const counter = new TurnToolCallCap(config);
  counter.reset('prompt');
  return counter;
}

describe('TurnToolCallCap', () => {
  // 【補足】上限なし（Infinity）なら 2000 回呼んでも停止しないこと。
  it('never stops without a cap', () => {
    const counter = cap(Number.POSITIVE_INFINITY);
    for (let i = 0; i < 2000; i++) {
      expect(counter.check(call(`c${i}`))).toBe(false);
    }
    expect(counter.getStop()).toBeUndefined();
  });

  // 【補足】上限 2 で 3 回目の呼び出しで初めて true になり、その後は Finished など無関係な
  // イベントでも true のまま（停止状態が解除されない）こと。停止情報の内容と、テレメトリに
  // TURN_TOOL_CALL_CAP 種別のループ検出イベントが記録されることも確認する。
  it('stops on the first call past the cap and stays stopped', () => {
    const counter = cap(2);
    expect(counter.check(call('a'))).toBe(false);
    expect(counter.check(call('b'))).toBe(false);
    expect(counter.check(call('c'))).toBe(true);
    expect(counter.check(finished)).toBe(true);
    expect(counter.getStop()).toEqual({
      loopReason: LoopReason.EXPLICIT_CAP,
      toolCallCount: 3,
      toolCallLimit: 2,
    });
    expect(vi.mocked(logLoopDetected)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ loop_type: LoopType.TURN_TOOL_CALL_CAP }),
    );
  });

  // 【補足】再試行時の巻き戻しの検証。手順:
  // 1. a → Finished で確定数 1
  // 2. b, c（未確定で累計 3）→ Retry で確定数 1 に戻る
  // 3. 再ストリームされた b, c は累計 2, 3 で上限 3 以内（false）、d で 4 となり超過（true）
  // 巻き戻しがないと、失敗した試行の呼び出しが二重に数えられ、早すぎる停止になる。
  it('rolls a retry back to the last finished response', () => {
    const counter = cap(3);
    counter.check(call('a'));
    counter.check(finished);
    counter.check(call('b'));
    counter.check(call('c'));
    counter.check(retry);
    expect(counter.check(call('b'))).toBe(false);
    expect(counter.check(call('c'))).toBe(false);
    expect(counter.check(call('d'))).toBe(true);
  });

  // 【補足】一度停止しても reset()（次のターン開始）でカウントと停止状態がクリアされること。
  it('starts a fresh count on reset', () => {
    const counter = cap(1);
    counter.check(call('a'));
    expect(counter.check(call('b'))).toBe(true);
    counter.reset('next');
    expect(counter.check(call('c'))).toBe(false);
    expect(counter.getStop()).toBeUndefined();
  });
});
