/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { runMacOsGroup } from '../run-macos-ci-group.js';

// 【補足】このファイルの役割: scripts/run-macos-ci-group.js の runMacOsGroup(group, shard, spawn) の単体テスト。
// macOS の CI ではテストを cli / core / scripts / rest のグループに分けて別ジョブで実行する。
//   - cli, core: 重いので --shard=N/M で分割し、ヒープ上限（NODE_OPTIONS）を付ける
//   - scripts: スタンドアロンのランタイムテストと scripts のユニットテストを両方実行する
//   - rest: npm pkg get で test:ci を持つ全ワークスペースを列挙し、cli/core 以外をまとめて実行する
// 【補足】第 3 引数 spawn は依存性注入（DI）用で、本番では child_process.spawnSync。テストでは vi.fn() の
// モックを渡し、実プロセスを起動せずに「どんな引数で npm が呼ばれたか」を検査する。
// mockReturnValueOnce は呼び出し 1 回ごとに返す値を順に指定する Vitest の機能（Mockito の thenReturn の連鎖に近い）。
// spawn.mock.calls[i][1] は i 回目の呼び出しの第 2 引数（npm に渡す引数配列）、[2] はオプション（env など）。

describe('macOS CI groups', () => {
  // 【補足】rest グループ: 1 回目の spawn（npm pkg get）が返したワークスペースのうち、
  //   - 専用グループがある @qwen-code/qwen-code（cli）と @qwen-code/qwen-code-core は除外（二重実行防止）
  //   - test:ci が文字列でない（スクリプト未定義 = {}）ワークスペースも除外
  // 新しく追加されたパッケージ（new-package）が自動で含まれること、2 回目の実行の終了コード 7 がそのまま返ることを確認する。
  it('includes newly added workspace suites without duplicating heavy groups', () => {
    const spawn = vi
      .fn()
      .mockReturnValueOnce({
        status: 0,
        stdout: JSON.stringify({
          '@qwen-code/qwen-code': 'vitest run',
          '@qwen-code/qwen-code-core': 'vitest run',
          '@qwen-code/new-package': 'vitest run',
          '@qwen-code/sdk': 'npm run typecheck && vitest run',
          '@qwen-code/no-tests': {},
        }),
      })
      .mockReturnValueOnce({ status: 7 });

    expect(runMacOsGroup('rest', '', spawn)).toBe(7);
    expect(spawn.mock.calls[1][1]).toEqual([
      'run',
      'test:ci',
      '--workspace=@qwen-code/new-package',
      '--workspace=@qwen-code/sdk',
    ]);
  });

  it('shards both heavy groups by workspace path and keeps their heap cap', () => {
    for (const [group, shard] of [
      ['cli', '2/3'],
      ['core', '1/2'],
    ]) {
      const spawn = vi.fn().mockReturnValue({ status: 0 });
      expect(runMacOsGroup(group, shard, spawn)).toBe(0);
      // Without the bare '--', npm consumes --shard itself and every leg
      // re-runs the whole workspace suite — the overrun this split removes.
      // 単独の '--' が無いと npm が --shard を自分のオプションとして消費してしまい、各分割ジョブが
      // ワークスペースのテスト全体を再実行することになる — この分割で解消したかった実行時間超過そのもの。
      // 【補足】'--' 以降の引数は npm ではなく、test:ci スクリプト（vitest）にそのまま渡される。
      expect(spawn.mock.calls[0][1]).toEqual([
        'run',
        'test:ci',
        `--workspace=packages/${group}`,
        '--',
        `--shard=${shard}`,
      ]);
      expect(spawn.mock.calls[0][2].env.NODE_OPTIONS).toBe(
        '--max-old-space-size=3072',
      );
    }
  });

  // 【補足】scripts グループではヒープ上限を付けず、process.env をそのまま（同一オブジェクトとして）渡すことを確認する。
  it('leaves the scripts group on the ambient environment', () => {
    const spawn = vi.fn().mockReturnValue({ status: 0 });
    expect(runMacOsGroup('scripts', '', spawn)).toBe(0);
    expect(spawn.mock.calls[0][2].env).toBe(process.env);
  });

  // 【補足】scripts グループでは、1 つ目（standalone）が失敗しても 2 つ目（scripts unit）を必ず実行し、
  // どちらか一方でも失敗すれば非 0 を返すことを、3 通りの失敗パターンで確認する。
  // 1 つ目の失敗で打ち切ると、2 つ目の失敗が隠れて修正の往復が増えるため。
  it('runs helper tests after standalone failure and preserves either failure', () => {
    for (const [standalone, scripts] of [
      [3, 0],
      [0, 5],
      [3, 5],
    ]) {
      const spawn = vi
        .fn()
        .mockReturnValueOnce({ status: standalone })
        .mockReturnValueOnce({ status: scripts });
      expect(runMacOsGroup('scripts', '', spawn)).not.toBe(0);
      expect(spawn.mock.calls.map((call) => call[1])).toEqual([
        ['run', 'test:standalone:runtimes:ci'],
        ['run', 'test:scripts:unit'],
      ]);
    }
  });

  // 【補足】fail closed（異常時は安全側＝失敗扱いにする）の確認:
  //   - ワークスペース列挙のプロセスが status: null（シグナルで終了など）なら終了コード 1
  //   - 列挙結果が空なら例外を投げる（「何も実行せずに成功」という見落としを防ぐ）
  it('fails closed when workspace discovery fails or yields no suites', () => {
    expect(
      runMacOsGroup('rest', '', vi.fn().mockReturnValue({ status: null })),
    ).toBe(1);
    expect(() =>
      runMacOsGroup(
        'rest',
        '',
        vi.fn().mockReturnValue({ status: 0, stdout: '{}' }),
      ),
    ).toThrow('No remaining workspace');
  });
});
