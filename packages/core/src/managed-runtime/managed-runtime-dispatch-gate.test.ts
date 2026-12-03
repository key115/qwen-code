/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  MANAGED_RUNTIME_DISPATCH_SETTLED_LIMIT,
  managedRuntimeDispatchGate,
  resetManagedRuntimeDispatchGatesForTest,
} from './managed-runtime-dispatch-gate.js';
import { ManagedSessionConflictError } from './managed-session-authority.js';

// 【補足】このファイルの役割: managed-runtime-dispatch-gate.ts のディスパッチゲートの単体テスト。
// ゲートはプロセス内で「同じ executionCallId（ツール等の実行呼び出し ID）を 2 回ディスパッチしない」
// ことを保証する仕組みで、状態は 'dispatch'（実行中）→ 'handed_off'（Harness 切り離し後も元の呼び出しを継続）
// → 'settled'（完了）と進む。managed-harness-factory.ts から managedRuntimeDispatchGate() で
// セッションキーごとのゲートを取得して使う。settled は最新 MANAGED_RUNTIME_DISPATCH_SETTLED_LIMIT 件だけ
// 保持され、古いものから捨てられる（実行中・引き渡し済みは捨てない）。

const sessionKey = {
  tenantId: 't1',
  workspaceId: 'w1',
  sessionId: 's1',
};

// 【補足】ゲートはモジュール内のグローバル Map にセッションキー単位で保持されるため、
// テスト間で状態が漏れないよう毎回リセットする。
afterEach(() => {
  resetManagedRuntimeDispatchGatesForTest();
});

describe('managed runtime dispatch gate', () => {
  // 【補足】同じ ID の二重 claim は ManagedSessionConflictError になり、unclaim（ディスパッチ取り消し）後は再 claim できること。
  it('dispatches an executionCallId at most once', () => {
    const gate = managedRuntimeDispatchGate(sessionKey);
    gate.claim('ex-1');
    expect(gate.state('ex-1')).toBe('dispatch');
    expect(() => gate.claim('ex-1')).toThrow(ManagedSessionConflictError);
    gate.unclaim('ex-1');
    gate.claim('ex-1');
    expect(gate.state('ex-1')).toBe('dispatch');
  });

  // 【補足】handoff 後は再 claim できないこと、さらに claim していない「コールド」なゲート
  // （例: プロセス再起動後に復旧した呼び出し）でも handoff → settle でき、settle は冪等（2 回呼んでも同じ）で、
  // settled 後の claim も拒否されることを検証する。
  it('hands off and settles without requiring a live in-memory claim', () => {
    const gate = managedRuntimeDispatchGate(sessionKey);
    gate.claim('ex-1');
    gate.handoff('ex-1');
    expect(gate.isHandedOff('ex-1')).toBe(true);
    expect(() => gate.claim('ex-1')).toThrow(/already dispatched/);

    const cold = managedRuntimeDispatchGate({
      ...sessionKey,
      sessionId: 's2',
    });
    cold.handoff('ex-2');
    expect(cold.isHandedOff('ex-2')).toBe(true);
    cold.settle('ex-2');
    expect(cold.state('ex-2')).toBe('settled');
    cold.settle('ex-2');
    expect(cold.state('ex-2')).toBe('settled');
    expect(() => cold.claim('ex-2')).toThrow(/already dispatched/);
  });

  // 【補足】同じセッションキーなら同じゲートインスタンスが返り（状態を共有）、テスト用リセットで消えること。
  it('returns the same gate for the same session key', () => {
    const first = managedRuntimeDispatchGate(sessionKey);
    first.claim('ex-1');
    expect(managedRuntimeDispatchGate(sessionKey).state('ex-1')).toBe(
      'dispatch',
    );
    resetManagedRuntimeDispatchGatesForTest();
    expect(
      managedRuntimeDispatchGate(sessionKey).state('ex-1'),
    ).toBeUndefined();
  });

  // 【補足】上限 + 1 件を settle すると最古の 'ex-0' が捨てられ、それ以外は保持されること。
  // 保持中の settled ID は引き続き claim を拒否する（再ディスパッチ防止）。
  it('keeps only the most recent settled entries', () => {
    const gate = managedRuntimeDispatchGate(sessionKey);
    for (
      let index = 0;
      index < MANAGED_RUNTIME_DISPATCH_SETTLED_LIMIT;
      index++
    ) {
      gate.settle(`ex-${index}`);
    }
    gate.settle('ex-last');

    expect(gate.state('ex-0')).toBeUndefined();
    expect(gate.state('ex-1')).toBe('settled');
    expect(gate.state('ex-last')).toBe('settled');
    expect(() => gate.claim('ex-last')).toThrow(ManagedSessionConflictError);
  });

  // 【補足】保持ウィンドウは「claim した順」ではなく「settle した順」で測ること。
  // 最初に claim されたが最後に settle された 'slow' は最新扱いで残り、代わりに 'ex-0' が捨てられる
  // （実装は settle 時に Map から一度削除して末尾へ再挿入している）。
  it('measures the retained window by settle recency', () => {
    const gate = managedRuntimeDispatchGate(sessionKey);
    gate.claim('slow');
    for (
      let index = 0;
      index < MANAGED_RUNTIME_DISPATCH_SETTLED_LIMIT - 1;
      index++
    ) {
      gate.settle(`ex-${index}`);
    }
    gate.claim('live');
    gate.settle('slow');

    expect(gate.state('slow')).toBe('settled');
    expect(gate.state('ex-0')).toBeUndefined();
    expect(() => gate.claim('slow')).toThrow(ManagedSessionConflictError);
  });

  // 【補足】上限を超えても実行中（dispatch）と引き渡し済み（handed_off）のエントリは削除されないこと。
  // これらは永続チェックポイントに記録される前の二重ディスパッチを防ぐ唯一の手段のため。
  it('never prunes an in-flight or handed-off entry', () => {
    const gate = managedRuntimeDispatchGate(sessionKey);
    gate.claim('live');
    gate.handoff('handed');

    for (
      let index = 0;
      index < MANAGED_RUNTIME_DISPATCH_SETTLED_LIMIT + 4;
      index++
    ) {
      gate.settle(`ex-${index}`);
    }

    expect(gate.state('live')).toBe('dispatch');
    expect(gate.isHandedOff('handed')).toBe(true);
    expect(gate.state('ex-0')).toBeUndefined();
    expect(gate.state(`ex-${MANAGED_RUNTIME_DISPATCH_SETTLED_LIMIT + 3}`)).toBe(
      'settled',
    );
  });
});
