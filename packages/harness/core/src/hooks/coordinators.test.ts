/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { HookSystem } from './hookSystem.js';
import { DefaultHookCoordinator, SubagentHookCoordinator } from './coordinators.js';

// 【補足】このファイルの役割:
// - coordinators.ts の DefaultHookCoordinator（メインエージェント用）と
//   SubagentHookCoordinator（サブエージェント用）が、エラー停止時に呼ばれる
//   fireStopFailure() を HookSystem.fireStopFailureEvent() へ正しく委譲するかを検証する。
// - StopFailure フックは「レート制限やサーバーエラーで応答が止まった」ことを
//   ユーザー定義のフックに知らせる仕組み。委譲が漏れると、どちらの種類のエージェントでも
//   エラー通知フックが黙って発火しなくなるため、両方のクラスを個別にテストしている。

// 【補足】HookSystem のテスト用スタブを作る。
// - fireStopFailureEvent だけを vi.fn()（Mockito の mock に相当する呼び出し記録付き関数）にし、
//   呼ばれた回数と引数を後で検証できるようにする。
// - getConfig / drainPendingAsyncContext はコーディネーター内部で触られても落ちないための最小実装。
// - `as unknown as HookSystem` は、必要なメソッドだけ持つオブジェクトを本物の型として扱わせる
//   TypeScript の二段キャスト（Java のような実行時チェックは行われない）。

function makeHookSystem() {
  const fireStopFailureEvent = vi.fn(async () => ({}) as never);
  const hookSystem = {
    getConfig: () => undefined,
    fireStopFailureEvent,
    drainPendingAsyncContext: () => undefined,
  } as unknown as HookSystem;
  return { hookSystem, fireStopFailureEvent };
}

describe('StopFailure hooks', () => {
  // 【補足】メインエージェント用コーディネーターが、エラー種別（'rate_limit'）とオプション
  // （errorDetails）をそのまま渡すことを確認する。末尾 2 つの undefined は signal（中断シグナル）と
  // model で、今回は指定していないので undefined のまま渡ることを期待している。
  it('fires the StopFailure event from the default coordinator', async () => {
    const { hookSystem, fireStopFailureEvent } = makeHookSystem();
    const coordinator = new DefaultHookCoordinator(hookSystem);

    await coordinator.fireStopFailure('rate_limit', { errorDetails: 'boom' });

    expect(fireStopFailureEvent).toHaveBeenCalledTimes(1);
    expect(fireStopFailureEvent).toHaveBeenCalledWith(
      'rate_limit',
      { errorDetails: 'boom' },
      undefined,
      undefined,
    );
  });

  // 【補足】サブエージェント用コーディネーター（エージェント ID 'agent-1'、種別 'general-purpose'）でも
  // 同じく StopFailure イベントが 1 回だけ発火することを確認する。オプション省略時は undefined が渡る。
  it('fires the StopFailure event from the subagent coordinator', async () => {
    const { hookSystem, fireStopFailureEvent } = makeHookSystem();
    const coordinator = new SubagentHookCoordinator(
      hookSystem,
      'agent-1',
      'general-purpose',
    );

    await coordinator.fireStopFailure('server_error');

    expect(fireStopFailureEvent).toHaveBeenCalledTimes(1);
    expect(fireStopFailureEvent).toHaveBeenCalledWith(
      'server_error',
      undefined,
      undefined,
      undefined,
    );
  });
});
