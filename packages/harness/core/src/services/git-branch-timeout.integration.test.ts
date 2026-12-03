/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { readCurrentGitBranch } from './worktreeService.js';

// 【補足】このファイルの役割: worktreeService.ts の readCurrentGitBranch()
// （現在のブランチ名を読む関数）が、応答しない子プロセスに当たっても
// タイムアウトで打ち切り、途中まで出力された中途半端な値を返さないことを検証する統合テスト。
// 実プロセスを起動して約 5 秒待つため遅く、vitest.config.ts の slowTests に登録されており、
// CI=true または QWEN_RUN_SLOW_TESTS=1 のときだけ実行される。
// 【推測】現在の readCurrentGitBranch() は utils/gitUtils.ts の resolveGitRepositoryLayout() /
// readGitHead() で .git 配下のファイルを直接読み、git コマンドを起動しない実装になっている。
// そのため下の execFile モックが実際に呼ばれるかは実装の変遷に依存する（古い実装向けのテストの可能性）。

// 【補足】node:child_process のうち execFile だけを vi.fn() に差し替え、他は本物を残す。
// importOriginal で元モジュールを取得し、スプレッド構文 { ...actual } で中身をコピーしてから上書きしている。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn() };
});

describe('Git branch metadata timeout', () => {
  it('terminates a real stuck child and resolves without partial metadata', async () => {
    const actual =
      await vi.importActual<typeof import('node:child_process')>(
        'node:child_process',
      );
    let child: ReturnType<typeof execFile> | undefined;
    // Exercise the production timeout/kill options with a portable child,
    // without replacing Git on PATH or relying on a shell script.
    //
    // 日本語
    // 本番コードが渡す timeout / kill オプションを、移植性のある子プロセスで実際に試す。
    // PATH 上の git を差し替えたりシェルスクリプトに頼ったりはしない。
    // 【補足】git の代わりに Node 自身（process.execPath）を起動し、
    // 1) SIGTERM を無視する、2) 'partial-branch' を途中まで出力する、3) setInterval で永遠に終わらない、
    // という「固まった git」を再現する。本番の options（timeout / killSignal）はそのまま渡す。
    vi.mocked(execFile).mockImplementationOnce(
      (_command, _args, options, callback) => {
        child = actual.execFile(
          process.execPath,
          [
            '-e',
            `
        process.on('SIGTERM', () => {});
        process.stdout.write('partial-branch');
        setInterval(() => {}, 1000);
      `,
          ],
          options,
          callback,
        );
        return child;
      },
    );
    // 【補足】検証内容:
    // - 戻り値が undefined（途中出力 'partial-branch' をブランチ名として採用しない）
    // - 経過時間が約 5 秒（4.8〜8 秒）＝タイムアウトで打ち切られたこと
    // - 子プロセスに kill が送られ、実際に終了（exitCode か signalCode が設定）していること
    // finally で SIGKILL を送り、テスト失敗時もプロセスを残さない。
    const startedAt = performance.now();
    try {
      await expect(
        readCurrentGitBranch(process.cwd()),
      ).resolves.toBeUndefined();
      expect(performance.now() - startedAt).toBeGreaterThanOrEqual(4800);
      expect(performance.now() - startedAt).toBeLessThan(8000);
      expect(child?.killed).toBe(true);
      expect(child?.exitCode !== null || child?.signalCode !== null).toBe(true);
    } finally {
      child?.kill('SIGKILL');
    }
  }, 10000);
});
