/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as platform from '../platform.js';
import {
  getPowerShellRuntime,
  _resetPowerShellRuntimeForTest,
} from './powerShell.js';

// 【補足】このファイルの役割: powerShell.ts の getPowerShellRuntime()（使用する PowerShell 実行ファイルの検出）のテスト。
// 検出は「PATH 上 → PowerShell 7（pwsh.exe, edition 'core'）の既定インストール先 →
// SYSTEMROOT 配下の Windows PowerShell 5.1（powershell.exe, edition 'desktop'）」の順に試す。
// getPlatform をスパイして Windows として振る舞わせ、関連する環境変数を空にしたうえで
// 一時ディレクトリに空の実行ファイルを置いて候補を再現している。
// 結果はキャッシュされるため、_resetPowerShellRuntimeForTest() で消してから再検出する。

describe('PowerShell runtime fallback', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    _resetPowerShellRuntimeForTest();
  });
  // 【補足】手順: (1) SYSTEMROOT 配下の powershell.exe だけがある状態では desktop 版が選ばれる。
  // (2) キャッシュを消し、ProgramFiles 配下に pwsh.exe を追加すると、そちら（core 版）が優先される。
  it('uses SYSTEMROOT only after PATH and PowerShell 7 candidates fail', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'test-ps-detect-'));
    try {
      vi.spyOn(platform, 'getPlatform').mockReturnValue('windows');
      for (const key of ['PATH', 'ProgramFiles', 'LOCALAPPDATA', 'USERPROFILE'])
        vi.stubEnv(key, '');
      vi.stubEnv('SYSTEMROOT', root);
      const executable = path.join(
        root,
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      );
      await mkdir(path.dirname(executable), { recursive: true });
      await writeFile(executable, '', { mode: 0o755 });
      expect(await getPowerShellRuntime()).toEqual({
        executable,
        edition: 'desktop',
      });
      _resetPowerShellRuntimeForTest();
      const programFiles = path.join(root, 'Programs');
      const pwsh = path.join(programFiles, 'PowerShell', '7', 'pwsh.exe');
      await mkdir(path.dirname(pwsh), { recursive: true });
      await writeFile(pwsh, '', { mode: 0o755 });
      vi.stubEnv('ProgramFiles', programFiles);
      expect(await getPowerShellRuntime()).toEqual({
        executable: pwsh,
        edition: 'core',
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  // 【補足】SYSTEMROOT が無いときに C:\Windows のような既定パスを勝手に仮定せず、null（見つからない）を返す。
  it('does not invent a Windows system path when SYSTEMROOT is missing', async () => {
    vi.spyOn(platform, 'getPlatform').mockReturnValue('windows');
    for (const key of [
      'PATH',
      'ProgramFiles',
      'LOCALAPPDATA',
      'USERPROFILE',
      'SYSTEMROOT',
    ])
      vi.stubEnv(key, '');
    expect(await getPowerShellRuntime()).toBeNull();
  });
});
