/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import * as platform from '../../utils/platform.js';
import {
  parsePowerShellCommand,
  _setPowerShellParserRunnerForTest,
} from './powerShellParser.js';
import {
  isPowerShellReadOnly,
  checkPowerShellPermission,
} from './powerShellPermissions.js';
import {
  _setPowerShellRuntimeForTest,
  _resetPowerShellRuntimeForTest,
} from '../../utils/shell/powerShell.js';

// 【補足】このファイルの役割: powerShellReadOnlyValidation.ts（PowerShell コマンドが読み取り専用かの判定）のテスト。
// 読み取り専用と判定されたコマンドはユーザー確認なしで自動許可されるため、誤判定はそのまま安全性の穴になる。
// ここでは実 pwsh の解析結果を使って、以下を検証する:
// 1. コマンドの正体（cmdlet か外部 exe か、モジュール修飾）と、許可済みフラグかどうか
// 2. OS ごとに異なる外部コマンドのフラグ解釈（macOS の `-` と Windows の `/`）
// 3. 「書き込み → Git / 外部プログラム実行」のような組み合わせの危険を、完全一致の allow ルールより優先して確認すること
// 環境変数 CLI_TEST_PWSH_EXE（実 pwsh のパス）が無い環境ではテスト群ごとスキップされる。
// 呼び出し元: powerShellPermissions.ts の isPowerShellReadOnly() / checkPowerShellPermission()。

const executable = process.env['CLI_TEST_PWSH_EXE'];
describe.skipIf(!executable)('PowerShell native read-only analysis', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    _setPowerShellParserRunnerForTest();
    _resetPowerShellRuntimeForTest();
  });
  // 【補足】実 pwsh で一度解析して結果をキャッシュに載せておく（prime = 下準備）ヘルパー。
  // 以降の isPowerShellReadOnly() などは、このキャッシュ済みの解析結果を使う。
  async function prime(command: string) {
    _setPowerShellRuntimeForTest({ executable: executable!, edition: 'core' });
    expect((await parsePowerShellCommand(command)).valid).toBe(true);
  }
  // 【補足】コマンドの正体とフラグの検証。要点:
  // - docker は ps / logs と既知フラグだけ許可。未知フラグ、リモートホスト指定（--host）、prune は不可
  // - `Get-Content.exe` は cmdlet ではなく同名の外部 exe なので不可（cmdlet になりすました実行ファイル対策）
  // - 正規のモジュール修飾（Microsoft.PowerShell.Management\）は可、未知モジュールは不可
  // - 未知フラグや曖昧な省略形（Select-Object -S）は不可
  it.each([
    ['docker ps --format json', true],
    ['docker logs --tail 10 container', true],
    ['docker ps --unknown-switch', false],
    ['docker --host remote ps', false],
    ['docker system prune', false],
    ['Get-Content.exe file.txt', false],
    ['Get-Item.exe file.txt', false],
    ['Get-Content -LiteralPath file.txt', true],
    [
      'Microsoft.PowerShell.Management\\Get-Content -LiteralPath file.txt',
      true,
    ],
    ['UnknownModule\\Get-Content -LiteralPath file.txt', false],
    ['Get-Host -UnknownFlag', false],
    ['Format-Table -AutoSize', true],
    ['Format-Table -UnknownFlag', false],
    ['Select-Object -Skip 1', true],
    ['Select-Object -S 1', false],
    ['Where-Object Name -EQ hello', true],
    ['Where-Object -UnknownFlag hello', false],
    ['Out-String -Width 80', true],
    ['Out-String -UnknownFlag', false],
  ])('checks command identity and flags: %s', async (command, expected) => {
    await prime(command);
    expect(await isPowerShellReadOnly(command, { cwd: process.cwd() })).toBe(
      expected,
    );
  });
  // 【補足】同じ外部コマンドでも OS によりフラグの書式・意味が違う。getPlatform をモックして OS を切り替え、
  // 例えば macOS の `hostname -F=ファイル`（ホスト名をファイルから設定＝書き込み）や、
  // Windows の `ipconfig /a`（/all の省略形とは限らない曖昧指定）を読み取り専用と見なさないことを確認する。
  it.each([
    ['macos', 'hostname -s', true],
    ['macos', 'hostname -F=hostname-file', false],
    ['macos', 'hostname /a', false],
    ['macos', 'hostname --a', false],
    ['windows', 'whoami /ALL', true],
    ['windows', 'ipconfig /all', true],
    ['windows', 'ipconfig /a', false],
    ['windows', 'hostname -F:hostname-file', false],
  ] as const)(
    'keeps native flag semantics on %s: %s',
    async (osName, command, expected) => {
      await prime(command);
      vi.spyOn(platform, 'getPlatform').mockReturnValue(osName);
      expect(await isPowerShellReadOnly(command, { cwd: process.cwd() })).toBe(
        expected,
      );
    },
  );
  // 【補足】コマンド全文と完全一致する allow ルールがあっても、組み合わせとして危険なパターンは
  // 安全チェック由来の ask（classifierApprovable: false = 分類器でも自動承認不可）にすることを確認する。主な例:
  // - Git 実行前のファイル変更（.git/config を書き換えてから git を走らせると任意コード実行になりうる）
  // - 実行するプログラム自体を置き換えうる書き込み・展開（rg.exe を上書きしてから rg を実行）
  // - スクリプト実行、タスク登録、エンコード済みコマンド、Invoke-Expression、COM オブジェクト、管理者権限での起動、
  //   WMI/CIM 経由のプロセス生成、モジュールのインポート／インストール、リモートセッション、環境変数の変更など
  // - 検証できないモジュール修飾名やダウンロード先（BITS / certutil）
  // 期待するメッセージの断片（reason）が判定理由に含まれることも確認している。
  it.each([
    ['Set-Content .git/config x; git status', 'Filesystem changes before Git'],
    [
      'Copy-Item source destination; git status',
      'Filesystem changes before Git',
    ],
    ['Set-Content rg.exe x; rg hello', 'may replace the program'],
    ['Expand-Archive archive.zip; rg hello', 'may replace the program'],
    ['tar xf archive.tar; rg hello', 'may replace the program'],
    ['& C:/Tools/7z.exe x archive.zip; rg hello', 'may replace the program'],
    [
      '& C:/Tools/robocopy.exe source target; git status',
      'Filesystem changes before Git',
    ],
    ['./script.ps1', 'Shell script invocation'],
    [
      'schtasks.exe /Create /TN example /TR example.exe /SC DAILY',
      'requires confirmation',
    ],
    [
      '& C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -EncodedCommand WA==',
      'requires confirmation',
    ],
    ['Invoke-Expression "Write-Output hello"', 'requires confirmation'],
    ['Write-Output $(Get-Content file.txt)', 'require confirmation'],
    ['Write-Output @values', 'require confirmation'],
    ['[System.IO.File]::ReadAllText("file.txt")', 'require confirmation'],
    ['New-Object -ComObject WScript.Shell', 'requires confirmation'],
    ['Start-Process example.exe -Verb RunAs', 'requires confirmation'],
    [
      'Invoke-CimMethod -ClassName Win32_Process -MethodName Create',
      'requires confirmation',
    ],
    ['Import-Module example', 'requires confirmation'],
    ['Install-Module example', 'requires confirmation'],
    ['Save-Script example -Path target', 'requires confirmation'],
    [
      '& C:/Windows/System32/wbem/wmic.exe process call create example.exe',
      'requires confirmation',
    ],
    [
      'icim -ClassName Win32_Process -MethodName Create',
      'requires confirmation',
    ],
    ['iwmi -Class Win32_Process -Name Create', 'requires confirmation'],
    ['bash -c echo', 'requires confirmation'],
    ['Start-Job -FilePath script.ps1', 'requires confirmation'],
    ['Enter-PSSession remote-host', 'requires confirmation'],
    ['$env:EXAMPLE = "value"', 'require confirmation'],
    ['Write-Output hello -OutVariable capture', 'require confirmation'],
    ['Write-Output hello -ErrorAction Inquire', 'require confirmation'],
    ['Set-Location child; Get-Content file.txt', 'requires confirmation'],

    ['UnknownModule\\Get-Content file.txt', 'unverified module-qualified'],
    [
      'Start-BitsTransfer https://example.invalid/tool.exe tool.exe',
      'unverified file targets',
    ],
    [
      'certutil -urlcache -split -f https://example.invalid/tool.exe tool.exe',
      'unverified file targets',
    ],
  ])(
    'keeps combination safety ahead of exact allow: %s',
    async (command, reason) => {
      const cwd = mkdtempSync(path.join(os.tmpdir(), 'test-ps-combination-'));
      try {
        await prime(command);
        const result = await checkPowerShellPermission(
          { command, executionCwd: cwd, permissionCwd: cwd },
          {
            rules: {
              allow: { session: [`PowerShell(${command})`] },
              ask: {},
              deny: {},
            },
            additionalDirectories: [],
          },
          'PowerShell',
        );
        expect(result).toMatchObject({
          kind: 'ask',
          reason: {
            attribution: { type: 'safetyCheck', classifierApprovable: false },
          },
        });
        if (result.kind === 'ask')
          expect(result.reason.message).toContain(reason);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  );
  // 【補足】一方、無関係なファイルへの書き込み＋読み取り専用コマンドの組み合わせは危険ではないので、
  // 完全一致の allow ルールどおり allow になること（過剰な確認を出さない）。
  it('allows an approved unrelated write followed by a read-only command', async () => {
    const command = 'Set-Content notes.txt hello; Write-Output done';
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'test-ps-combination-'));
    try {
      await prime(command);
      expect(
        await checkPowerShellPermission(
          { command, executionCwd: cwd, permissionCwd: cwd },
          {
            rules: {
              allow: { session: [`PowerShell(${command})`] },
              ask: {},
              deny: {},
            },
            additionalDirectories: [],
          },
          'PowerShell',
        ),
      ).toMatchObject({ kind: 'allow' });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  // 【補足】Windows の PowerShell は条件によってカレントディレクトリの git.exe を拾う可能性がある。
  // そこに偽の git.exe が置かれている場合、`PowerShell(git:*)` の allow ルールがあっても
  // 本物の git とは限らないので安全チェックの ask にすることを確認する（プログラムのすり替え対策）。
  it('does not allow a cwd executable to inherit a native allow rule on Windows', async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'test-ps-shadow-'));
    try {
      await prime('git status');
      writeFileSync(path.join(cwd, 'git.exe'), 'not executed');
      vi.spyOn(platform, 'getPlatform').mockReturnValue('windows');
      expect(await isPowerShellReadOnly('git status', { cwd })).toBe(false);
      const result = await checkPowerShellPermission(
        { command: 'git status', executionCwd: cwd, permissionCwd: cwd },
        {
          rules: {
            allow: { session: ['PowerShell(git:*)'] },
            ask: {},
            deny: {},
          },
          additionalDirectories: [],
        },
        'PowerShell',
      );
      expect(result).toMatchObject({
        kind: 'ask',
        reason: { attribution: { type: 'safetyCheck' } },
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
