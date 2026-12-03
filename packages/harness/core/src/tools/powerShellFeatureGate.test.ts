/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ENV_USE_POWERSHELL_TOOL,
  parsePowerShellToolOverride,
  resolveShellCapabilityDecision,
  resolveShellCapabilitySnapshot,
} from './powerShellFeatureGate.js';

import * as qcs from '../config-service/features/powerShellTool.js';
import * as platform from '../utils/platform.js';
import * as windowsPaths from '../utils/windowsPaths.js';

// 【補足】このファイルの役割: 「Bash ツールと PowerShell ツールのどちらを LLM に公開し、
// どちらを既定シェルにするか」を決める powerShellFeatureGate.ts のテスト。
// 判定材料は次の 4 つ:
//   1. OS（platform）: PowerShell の自動有効化は Windows のときだけ
//   2. Git Bash の有無（hasGitBash）: Windows で Bash を動かすには Git Bash が必要
//   3. 環境変数 <接頭辞>USE_POWERSHELL_TOOL（override）: true/false で明示的に上書き、未設定や不正値は auto
//   4. QCS（リモート設定サービスの機能ゲート 'powershell_tool'）の値（qcsEnabled）
// 結果は config/config.ts の Config が resolveShellCapabilitySnapshot() を 1 回だけ呼んで保持し、
// ツール登録（どのシェルツールがモデルに見えるか）に使われる。
// 前半 describe は純粋関数（入力を直接渡す）、後半 describe は実環境を読む関数を
// vi.spyOn / vi.stubEnv で差し替えて検証している。

describe('PowerShell tool capability selection', () => {
  it.each(['1', 'true', 'TRUE', 'yes', 'on'])(
    'parses %s as an explicit enable',
    (value) => {
      expect(parsePowerShellToolOverride(value)).toBe(true);
    },
  );

  it.each(['0', 'false', 'FALSE', 'no', 'off'])(
    'parses %s as an explicit disable',
    (value) => {
      expect(parsePowerShellToolOverride(value)).toBe(false);
    },
  );

  it.each([undefined, '', 'auto', 'invalid'])('treats %s as auto', (value) => {
    expect(parsePowerShellToolOverride(value)).toBeUndefined();
  });

  // 【補足】ここから resolveShellCapabilityDecision（判定ロジック本体）のケース。
  // 戻り値の exposeBash / exposePowerShell はそれぞれのツールをモデルに公開するか、
  // defaultShell は既定で使うシェル。Git Bash があれば Bash が常に主役で、
  // PowerShell は「追加」で公開されるだけ、という方針を確かめる。
  it('keeps Bash primary when Git Bash exists', () => {
    expect(
      resolveShellCapabilityDecision({
        platform: 'windows',
        hasGitBash: true,
        override: undefined,
        qcsEnabled: false,
      }),
    ).toEqual({
      exposeBash: true,
      exposePowerShell: false,
      defaultShell: 'bash',
    });
  });

  it('adds PowerShell next to Bash when QCS enables it', () => {
    expect(
      resolveShellCapabilityDecision({
        platform: 'windows',
        hasGitBash: true,
        override: undefined,
        qcsEnabled: true,
      }),
    ).toEqual({
      exposeBash: true,
      exposePowerShell: true,
      defaultShell: 'bash',
    });
  });

  it('uses PowerShell when enabled and Git Bash is unavailable', () => {
    expect(
      resolveShellCapabilityDecision({
        platform: 'windows',
        hasGitBash: false,
        override: undefined,
        qcsEnabled: true,
      }),
    ).toEqual({
      exposeBash: false,
      exposePowerShell: true,
      defaultShell: 'powershell',
    });
  });

  // 【補足】環境変数で明示的に無効化（override: false）した場合は、QCS が有効でも
  // Git Bash が無くても従来どおり Bash ツールだけを公開する（ユーザー設定が QCS より優先）。
  it('keeps the original Bash path when explicitly disabled', () => {
    expect(
      resolveShellCapabilityDecision({
        platform: 'windows',
        hasGitBash: false,
        override: false,
        qcsEnabled: true,
      }),
    ).toEqual({
      exposeBash: true,
      exposePowerShell: false,
      defaultShell: 'bash',
    });
  });

  // 【補足】macOS/Linux では QCS による自動有効化は行わず、環境変数で明示的に有効化したときだけ
  // PowerShell（pwsh）を追加公開する。既定シェルは Bash のまま。
  it('only enables PowerShell explicitly on non-Windows platforms', () => {
    expect(
      resolveShellCapabilityDecision({
        platform: 'macos',
        hasGitBash: true,
        override: true,
        qcsEnabled: false,
      }),
    ).toEqual({
      exposeBash: true,
      exposePowerShell: true,
      defaultShell: 'bash',
    });
  });
});

// 【補足】resolveShellCapabilitySnapshot() は OS 判定・Git Bash の探索・QCS・環境変数を実際に読む。
// テストでは各モジュールの関数を vi.spyOn で差し替え（import * as で受け取った名前空間の
// プロパティを置き換える）、環境変数は vi.stubEnv で一時的に設定する。
// afterEach で spy と環境変数を元に戻し、テスト間の汚染を防ぐ。
// %j はケースのオブジェクトを JSON 文字列としてテスト名に埋め込む書式。
describe('PowerShell Windows capability snapshot', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  it.each([
    { override: '', qcsEnabled: false, enabled: false },
    { override: '', qcsEnabled: true, enabled: true },
    { override: 'false', qcsEnabled: true, enabled: false },
    { override: 'true', qcsEnabled: false, enabled: true },
  ])(
    'applies QCS and overrides without Git Bash: %j',
    async ({ override, qcsEnabled, enabled }) => {
      vi.spyOn(platform, 'getPlatform').mockReturnValue('windows');
      vi.spyOn(windowsPaths, 'probeGitBashPathSync').mockReturnValue(null);
      vi.spyOn(qcs, 'isPowerShellToolQcsEnabled').mockReturnValue(qcsEnabled);
      vi.stubEnv(ENV_USE_POWERSHELL_TOOL, override);
      expect(await resolveShellCapabilitySnapshot()).toMatchObject({
        exposeBash: !enabled,
        exposePowerShell: enabled,
        defaultShell: enabled ? 'powershell' : 'bash',
      });
    },
  );
  it.each([
    { override: '', qcsEnabled: true, enabled: true },
    { override: '', qcsEnabled: false, enabled: false },
    { override: '0', qcsEnabled: true, enabled: false },
    { override: '1', qcsEnabled: false, enabled: true },
  ])(
    'applies QCS and overrides with Git Bash: %j',
    async ({ override, qcsEnabled, enabled }) => {
      vi.spyOn(platform, 'getPlatform').mockReturnValue('windows');
      vi.spyOn(windowsPaths, 'probeGitBashPathSync').mockReturnValue(
        'C:/Git/bin/bash.exe',
      );
      vi.spyOn(qcs, 'isPowerShellToolQcsEnabled').mockReturnValue(qcsEnabled);
      vi.stubEnv(ENV_USE_POWERSHELL_TOOL, override);
      expect(await resolveShellCapabilitySnapshot()).toMatchObject({
        exposeBash: true,
        exposePowerShell: enabled,
        defaultShell: 'bash',
      });
    },
  );
  // 【補足】スナップショットは「呼んだ時点の判定結果」を表す不変の値であることの確認。
  // 後から Git Bash が見つかっても、既に返したオブジェクトは書き換わらず、
  // 再度呼ぶと別の新しいオブジェクトが返る。セッション途中で公開ツールが変わると
  // モデルとの会話の前提が崩れるため、Config 側はこの値を 1 回だけ取得して使い続ける。
  it('does not change an existing snapshot when Git Bash becomes available', async () => {
    vi.spyOn(platform, 'getPlatform').mockReturnValue('windows');
    const probe = vi
      .spyOn(windowsPaths, 'probeGitBashPathSync')
      .mockReturnValue(null);
    vi.stubEnv(ENV_USE_POWERSHELL_TOOL, '1');
    const snapshot = await resolveShellCapabilitySnapshot();
    expect(snapshot.defaultShell).toBe('powershell');
    probe.mockReturnValue('C:/Git/bin/bash.exe');
    const second = await resolveShellCapabilitySnapshot();
    expect(second.defaultShell).toBe('bash');
    expect(second).not.toBe(snapshot);
    expect(snapshot.defaultShell).toBe('powershell');
  });
});
