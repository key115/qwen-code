/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { evaluateToolInvocationGuard } from './tool-invocation-guard.js';

// 【補足】このファイルの役割: tool-invocation-guard.ts の evaluateToolInvocationGuard() を検証するユニットテスト。
// この関数は、ホスト（SDK 利用側など）が設定した「ツール呼び出しガード」関数で、実行前のツール呼び出しを
// 許可/拒否する。主な呼び出し元は packages/core/src/core/coreToolScheduler.ts、followup/speculation.ts、
// agents/workspace-agents/capability.ts。
// 重要な設計は「フェイルクローズ（fail closed）」: 例外・不正な戻り値・中断・引数の複製失敗のいずれでも
// 実行を許可せず拒否に倒す。セキュリティ境界なので、異常時に実行へフォールバックしないことを多くのケースで確認している。
// `vi.fn().mockResolvedValue(x)` は「呼ぶと x で解決する Promise を返すモック関数」（Mockito の when().thenReturn() に近い）。

// 【補足】各テスト用の新しい呼び出しコンテキストを作るファクトリ（テスト間で状態を共有しないよう毎回生成）。
const context = () => ({
  callId: 'call-1',
  toolName: 'read_file',
  args: { path: '/tmp/input.txt', nested: { value: 'original' } },
  signal: new AbortController().signal,
});

describe('evaluateToolInvocationGuard', () => {
  // 【補足】ガードが { allowed: true } を返せば許可されること。
  // `await expect(promise).resolves.toEqual(...)` は Promise の解決値を検証する vitest の書き方。
  it('allows calls when the guard permits them', async () => {
    await expect(
      evaluateToolInvocationGuard(
        vi.fn().mockResolvedValue({ allowed: true }),
        context(),
      ),
    ).resolves.toEqual({ allowed: true });
  });

  // 【補足】ガードが理由付きで拒否した場合、その理由がそのまま返ること（LLM へのツール結果に使われる）。
  it('returns the configured denial reason', async () => {
    await expect(
      evaluateToolInvocationGuard(
        vi.fn().mockResolvedValue({ allowed: false, reason: 'blocked' }),
        context(),
      ),
    ).resolves.toEqual({ allowed: false, reason: 'blocked' });
  });

  // 【補足】以下 3 ケース: 拒否理由が無い・空白のみ・文字列以外の場合は、固定の既定メッセージ
  // 'Tool invocation denied by host policy' に置き換えること。
  it('uses a stable reason when the guard denies without one', async () => {
    await expect(
      evaluateToolInvocationGuard(
        vi.fn().mockResolvedValue({ allowed: false }),
        context(),
      ),
    ).resolves.toEqual({
      allowed: false,
      reason: 'Tool invocation denied by host policy',
    });
  });

  it('uses a stable reason when the guard denies with a blank reason', async () => {
    await expect(
      evaluateToolInvocationGuard(
        vi.fn().mockResolvedValue({ allowed: false, reason: ' ' }),
        context(),
      ),
    ).resolves.toEqual({
      allowed: false,
      reason: 'Tool invocation denied by host policy',
    });
  });

  it('uses a stable reason when the guard denies with a non-string reason', async () => {
    await expect(
      evaluateToolInvocationGuard(
        vi.fn().mockResolvedValue({ allowed: false, reason: 42 }),
        context(),
      ),
    ).resolves.toEqual({
      allowed: false,
      reason: 'Tool invocation denied by host policy',
    });
  });

  // 【補足】ガードが例外を投げたら拒否し、理由は固定の 'Tool invocation guard failed' にすること。
  // 例外メッセージ（'sensitive provider error'）を外に漏らさない点も確認している。
  it('fails closed when the guard throws', async () => {
    await expect(
      evaluateToolInvocationGuard(
        vi.fn().mockRejectedValue(new Error('sensitive provider error')),
        context(),
      ),
    ).resolves.toEqual({
      allowed: false,
      reason: 'Tool invocation guard failed',
    });
  });

  // 【補足】allowed プロパティを持たない不正な戻り値は、許可とみなさず拒否すること。
  it('fails closed when the guard returns a malformed decision', async () => {
    await expect(
      evaluateToolInvocationGuard(
        vi.fn().mockResolvedValue({ result: 'allow' }),
        context(),
      ),
    ).resolves.toEqual({
      allowed: false,
      reason: 'Tool invocation guard failed',
    });
  });

  // 【補足】引数に関数が含まれるなど structuredClone() で複製できない場合は、ガードを呼ばずに拒否すること。
  // （実装はガードへ引数の複製を渡すため、複製失敗＝安全に判定できない）
  it('fails closed when invocation arguments cannot be cloned', async () => {
    const guard = vi.fn();

    await expect(
      evaluateToolInvocationGuard(guard, {
        ...context(),
        args: { callback: () => undefined },
      }),
    ).resolves.toEqual({
      allowed: false,
      reason: 'Tool invocation guard failed',
    });
    expect(guard).not.toHaveBeenCalled();
  });

  // 【補足】呼び出し前に中断シグナル（AbortSignal）が中断済みなら、ガードを呼ばずに拒否すること。
  it('does not call the guard for an already-aborted invocation', async () => {
    const controller = new AbortController();
    const guard = vi.fn();
    controller.abort();

    await expect(
      evaluateToolInvocationGuard(guard, {
        ...context(),
        signal: controller.signal,
      }),
    ).resolves.toEqual({
      allowed: false,
      reason: 'Tool invocation guard failed',
    });
    expect(guard).not.toHaveBeenCalled();
  });

  // 【補足】ガードの判定を待っている間に中断された場合、その後ガードが許可を返しても拒否になること。
  // 手順: 1. 解決を外から制御できる Promise を返すガードを用意 → 2. ガードが呼ばれるまで vi.waitFor で待つ
  // → 3. 中断してから許可で解決 → 4. 結果が拒否であることを確認。
  // `let resolveGuard!:` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
  it('fails closed when the invocation is aborted while awaiting the guard', async () => {
    const controller = new AbortController();
    let resolveGuard!: (decision: { allowed: true }) => void;
    const guard = vi.fn(
      () =>
        new Promise<{ allowed: true }>((resolve) => {
          resolveGuard = resolve;
        }),
    );
    const evaluation = evaluateToolInvocationGuard(guard, {
      ...context(),
      signal: controller.signal,
    });

    await vi.waitFor(() => expect(guard).toHaveBeenCalledOnce());
    controller.abort();
    resolveGuard({ allowed: true });

    await expect(evaluation).resolves.toEqual({
      allowed: false,
      reason: 'Tool invocation guard failed',
    });
  });

  // 【補足】ガードが受け取った引数（入れ子のオブジェクト）を書き換えても、元の引数には影響しないこと。
  // ガードには structuredClone() による深いコピーが渡されるため。
  it('does not let the guard mutate invocation arguments', async () => {
    const original = context();
    await evaluateToolInvocationGuard((received) => {
      (received.args['nested'] as { value: string }).value = 'changed';
      return { allowed: true };
    }, original);

    expect(original.args['nested'].value).toBe('original');
  });
});
