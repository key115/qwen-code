/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: execute-sandbox.ts の executeSandbox()（サンドボックス実行の振り分け役）のテスト。
// policy.effectiveBackend が 'bwrap' / 'landlock' のときにそれぞれの実装だけが呼ばれること、
// バックエンド未解決のときはどちらも起動せずにエラーになる（勝手にフォールバックしない）ことを確認する。
// 実際のプロセス起動は行わず、bwrap-execution.ts / landlock-execution.ts をモックに差し替えて呼び出し回数だけを見る。
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.hoisted() はモック関数をファイル先頭（import より前）に巻き上げて作る。
// vi.mock() のファクトリは import 評価前に実行されるため、普通の const では参照できず、この書き方が必要になる。
const executeBwrap = vi.hoisted(() => vi.fn());
const executeLandlock = vi.hoisted(() => vi.fn());
vi.mock('./bwrap-execution.js', () => ({ executeBwrap }));
vi.mock('./landlock-execution.js', () => ({ executeLandlock }));

import { executeSandbox } from './execute-sandbox.js';

// 【補足】テスト用の最小限のポリシーと起動内容。パスは実在しなくてよい（バックエンド実装はモックなので検証されない）。
// `as const` はリテラル型（'workspace-write' など）として扱わせるための指定。付けないと string 型に広がり、
// ポリシー型のユニオン型（'read-only' | 'workspace-write'）に代入できなくなる。

const policy = {
  workspace: '/workspace',
  installation: '/installation',
  state: '/state',
  filesystem: 'workspace-write' as const,
  network: 'open' as const,
};
const payload = {
  executable: '/bin/true',
  args: [],
  cwd: '/workspace',
  env: {},
};

// 【補足】バックエンド振り分け（dispatch）のテスト群。
describe('sandbox backend dispatch', () => {
  beforeEach(() => vi.clearAllMocks());

  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。%s にはバックエンド名が入る。
  // 解決済みのバックエンドの実装だけが 1 回呼ばれ、もう一方は呼ばれないことを確認する。
  // 両方呼ばれると二重にプロセスが起動してしまうため、排他的に振り分けられることが重要。
  it.each([
    ['bwrap', executeBwrap],
    ['landlock', executeLandlock],
  ] as const)(
    'dispatches only to the resolved %s backend',
    async (backend, run) => {
      run.mockResolvedValue({ pid: 1, result: Promise.resolve({}) });
      await executeSandbox(
        { ...policy, effectiveBackend: backend, enforcement: 'partial' },
        payload,
        () => {},
        new AbortController().signal,
      );
      expect(run).toHaveBeenCalledOnce();
      expect(
        backend === 'bwrap' ? executeLandlock : executeBwrap,
      ).not.toHaveBeenCalled();
    },
  );

  // 【補足】effectiveBackend が未設定（自動検出がまだ行われていない）ポリシーでは、どちらも起動せずに reject する。
  // 「とりあえず bwrap で動かす」等の暗黙のフォールバックをすると、意図しない隔離レベルでコマンドが動いてしまうため。
  it('rejects an unresolved policy without launching or falling back', async () => {
    await expect(
      executeSandbox(policy, payload, () => {}, new AbortController().signal),
    ).rejects.toThrow('backend was not resolved');
    expect(executeBwrap).not.toHaveBeenCalled();
    expect(executeLandlock).not.toHaveBeenCalled();
  });
});
