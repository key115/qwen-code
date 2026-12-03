/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ENV_CONFIG_DIR } from '@qwen-code/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

// 【補足】このファイルの役割: deferredStartupTasks.ts（CLI 起動の数秒後に古いファイルの後片付けを行う処理。
// startup/startupCoordinator.ts から呼ばれる）のテスト。検証する主な仕様:
//   - global（設定ディレクトリ全体）と project（プロジェクトの一時ディレクトリ）の 2 グループで実行する
//   - 各ディレクトリの .last-cleanup（センチネル）ファイルで「24 時間に 1 回」に制限する
//   - .cleanup.lock で複数プロセスの同時実行を防ぎ、終了後はロックを消す
//   - 失敗が 1 件でもあればセンチネルを更新しない（次回起動で再試行させる）
// 個々の削除処理（セッション、ツール出力、診断ログ等）はモックにし、呼ばれたかどうかだけを見る。
// ただし WebFetch キャッシュの削除（cleanupWebFetchSources）は importActual で本物を残し、実ファイルで検証する。

// 【補足】vi.hoisted() で作ったモックは vi.mock() のファクトリ（ファイル先頭に巻き上げられる）から参照できる。

const cleanupMocks = vi.hoisted(() => ({
  cleanupExpiredSessions: vi.fn().mockResolvedValue({ failed: 0 }),
  cleanupToolOutputFiles: vi.fn().mockResolvedValue({ failed: 0 }),
  cleanupDiagnosticLogs: vi.fn().mockResolvedValue({ failed: 0 }),
  cleanupBackgroundLogs: vi.fn().mockResolvedValue({ failed: 0 }),
  cleanupOldSessionEnvDirs: vi.fn().mockReturnValue(true),
}));

vi.mock('./sessionCleanup.js', async (importActual) => {
  const actual = await importActual<typeof import('./sessionCleanup.js')>();
  return {
    ...actual,
    cleanupExpiredSessions: cleanupMocks.cleanupExpiredSessions,
    cleanupToolOutputFiles: cleanupMocks.cleanupToolOutputFiles,
  };
});

vi.mock('./diagnosticLogCleanup.js', () => ({
  cleanupDiagnosticLogs: cleanupMocks.cleanupDiagnosticLogs,
}));

vi.mock('./logCleanup.js', () => ({
  cleanupBackgroundLogs: cleanupMocks.cleanupBackgroundLogs,
}));

vi.mock('@qwen-code/core', async (importActual) => {
  const actual =
    await importActual<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    cleanupOldSessionEnvDirs: cleanupMocks.cleanupOldSessionEnvDirs,
  };
});

import {
  _resetConfigHomeDirCache,
  type Config,
} from '@qwen-code/core';
import type { Settings } from '../config/settings.js';
import {
  cancelDeferredStartupCleanup,
  runStartupCleanupNow,
  startDeferredStartupCleanup,
} from './deferredStartupTasks.js';

describe('deferred startup cleanup', () => {
  let configDir: string;
  let projectTempDir: string;
  let config: Config;

  beforeEach(async () => {
    // 【補足】一時ディレクトリを設定ディレクトリ（ENV_CONFIG_DIR）として使い、本物の ~/.qwen を汚さない。
    // _resetConfigHomeDirCache() は core 側でキャッシュされた設定ディレクトリのパスを捨て、環境変数を再読込させる。
    configDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'deferred-startup-cleanup-'),
    );
    projectTempDir = path.join(configDir, 'projects', 'current-project');
    vi.stubEnv(ENV_CONFIG_DIR, configDir);
    _resetConfigHomeDirCache();
    config = {
      storage: { getProjectTempDir: () => projectTempDir },
      getDebugMode: () => false,
    } as Config;
    cleanupMocks.cleanupExpiredSessions.mockReset().mockResolvedValue({
      failed: 0,
    });
    cleanupMocks.cleanupToolOutputFiles.mockReset().mockResolvedValue({
      failed: 0,
    });
    cleanupMocks.cleanupDiagnosticLogs.mockReset().mockResolvedValue({
      failed: 0,
    });
    cleanupMocks.cleanupBackgroundLogs.mockReset().mockResolvedValue({
      failed: 0,
    });
    cleanupMocks.cleanupOldSessionEnvDirs.mockReset().mockReturnValue(true);
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    _resetConfigHomeDirCache();
    await fs.rm(configDir, { recursive: true, force: true });
  });

  // 【補足】WebFetch で取得したページのキャッシュ（8 日前の古いファイル）は、セッション保持設定
  // （sessionRetention）が無効でも削除対象になる。ただし global の .last-cleanup が最近の日付なら
  // （recent=true）グループごとスキップされ、ファイルも残り、診断ログの削除も呼ばれない。
  // 削除後もディレクトリ自体（outputs）は残ることも確認している。
  it.each([false, true])(
    'cleans WebFetch independently of retention and shares the global daily marker (recent=%s)',
    async (recent) => {
      const outputs = path.join(
        configDir,
        'tmp',
        'another-project',
        'tool-outputs',
        'session-old',
      );
      await fs.mkdir(outputs, { recursive: true });
      const file = path.join(
        outputs,
        'webfetch-11111111-1111-4111-8111-111111111111.md',
      );
      await fs.writeFile(file, 'old page');
      const old = new Date(Date.now() - 8 * 86400000);
      await fs.utimes(file, old, old);
      if (recent)
        await fs.writeFile(
          path.join(configDir, '.last-cleanup'),
          'already ran',
        );
      const settings = {
        general: { sessionRetention: { enabled: false } },
      } as Settings;
      await runStartupCleanupNow(settings, undefined);
      if (recent) await expect(fs.stat(file)).resolves.toBeDefined();
      else
        await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.stat(outputs)).toBeDefined();
      expect(cleanupMocks.cleanupDiagnosticLogs).toHaveBeenCalledTimes(
        recent ? 0 : 1,
      );
    },
  );

  it('runs all cleanup operations and records successful completion', async () => {
    // 【補足】すべての後片付けが呼ばれ、成功後は両方のディレクトリにセンチネルが作られ、ロックファイルは消えている。
    const settings = {} as Settings;

    await runStartupCleanupNow(settings, config);

    expect(cleanupMocks.cleanupExpiredSessions).toHaveBeenCalledWith(
      config,
      settings,
    );
    expect(cleanupMocks.cleanupToolOutputFiles).toHaveBeenCalledWith(
      settings,
      false,
      projectTempDir,
    );
    expect(cleanupMocks.cleanupDiagnosticLogs).toHaveBeenCalledWith();
    expect(cleanupMocks.cleanupBackgroundLogs).toHaveBeenCalledOnce();
    expect(cleanupMocks.cleanupOldSessionEnvDirs).toHaveBeenCalledOnce();
    await expect(fs.stat(path.join(configDir, '.last-cleanup'))).resolves.toBeDefined();
    await expect(
      fs.stat(path.join(projectTempDir, '.last-cleanup')),
    ).resolves.toBeDefined();
    await expect(fs.stat(path.join(configDir, '.cleanup.lock'))).rejects.toMatchObject(
      { code: 'ENOENT' },
    );
    await expect(
      fs.stat(path.join(projectTempDir, '.cleanup.lock')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('only stats the markers when cleanup completed within the last day', async () => {
    // 【補足】両方のセンチネルが新しければ、センチネルの更新時刻を見るだけで後片付けは 1 つも呼ばない。
    await fs.mkdir(projectTempDir, { recursive: true });
    await fs.writeFile(path.join(configDir, '.last-cleanup'), 'recent\n');
    await fs.writeFile(path.join(projectTempDir, '.last-cleanup'), 'recent\n');

    await runStartupCleanupNow({} as Settings, config);

    for (const cleanup of Object.values(cleanupMocks)) {
      expect(cleanup).not.toHaveBeenCalled();
    }
  });

  it('allows only one settings instance to clean the same config directory', async () => {
    // 【補足】1 回目の実行を、resolve を外に持ち出した Promise で「実行中のまま」止めておき、その間に
    // 2 回目を呼んでも cleanupExpiredSessions が 2 回目には呼ばれない（ロックで弾かれる）ことを確認する。
    // vi.waitFor は条件が満たされるまで繰り返し待つユーティリティ。
    let releaseCleanup: (() => void) | undefined;
    cleanupMocks.cleanupExpiredSessions.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseCleanup = resolve;
        }),
    );

    const first = runStartupCleanupNow({} as Settings, config);
    await vi.waitFor(() => {
      expect(cleanupMocks.cleanupExpiredSessions).toHaveBeenCalledOnce();
    });

    await runStartupCleanupNow({} as Settings, config);
    expect(cleanupMocks.cleanupExpiredSessions).toHaveBeenCalledOnce();

    releaseCleanup?.();
    await first;
  });

  it('does not record project completion when project cleanup rejects', async () => {
    // 【補足】project グループが例外で失敗したら project のセンチネルは作らないが、
    // 独立した global グループは成功しているのでセンチネルが作られる。
    cleanupMocks.cleanupExpiredSessions.mockRejectedValueOnce(
      new Error('cleanup failed'),
    );

    await runStartupCleanupNow({} as Settings, config);

    await expect(
      fs.stat(path.join(projectTempDir, '.last-cleanup')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(path.join(configDir, '.last-cleanup'))).resolves.toBeDefined();
  });

  it('does not record completion when cleanup reports partial failures', async () => {
    // 【補足】例外ではなく「failed: 1」の部分失敗でも、そのグループのセンチネルは更新しない。
    cleanupMocks.cleanupExpiredSessions.mockResolvedValueOnce({ failed: 1 });
    cleanupMocks.cleanupDiagnosticLogs.mockResolvedValueOnce({ failed: 1 });

    await runStartupCleanupNow({} as Settings, config);

    await expect(
      fs.stat(path.join(projectTempDir, '.last-cleanup')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      fs.stat(path.join(configDir, '.last-cleanup')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('skips project cleanup without recording its sentinel', async () => {
    // 【補足】includeProjectCleanup: false なら project グループを実行せず、そのセンチネルも作らない。
    await runStartupCleanupNow({} as Settings, config, {
      includeProjectCleanup: false,
    });

    expect(cleanupMocks.cleanupExpiredSessions).not.toHaveBeenCalled();
    expect(cleanupMocks.cleanupToolOutputFiles).not.toHaveBeenCalled();
    expect(cleanupMocks.cleanupDiagnosticLogs).toHaveBeenCalledOnce();
    await expect(fs.stat(path.join(configDir, '.last-cleanup'))).resolves.toBeDefined();
    await expect(
      fs.stat(path.join(projectTempDir, '.last-cleanup')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('cancels cleanup that has not reached its delay', async () => {
    // 【補足】偽タイマー（vi.useFakeTimers）で時間を進め、遅延時間（5 秒）が経つ前にキャンセルされた予約は
    // 時間が来ても実行されないことを確認する。すぐ終わるコマンドで無駄な後片付けをしないための仕組み。
    vi.useFakeTimers();
    const settings = {} as Settings;
    startDeferredStartupCleanup(settings, config, {
      delayMs: 5000,
      ref: false,
    });

    cancelDeferredStartupCleanup(settings);
    await vi.advanceTimersByTimeAsync(5000);

    for (const cleanup of Object.values(cleanupMocks)) {
      expect(cleanup).not.toHaveBeenCalled();
    }
  });
});
