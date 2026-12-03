/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkPowerShellPermission,
  isPowerShellReadOnly,
} from './powerShellPermissions.js';
import {
  _setPowerShellRuntimeForTest,
  _resetPowerShellRuntimeForTest,
} from '../../utils/shell/powerShell.js';
import type { PathPermissionContext } from '../tool-checkers/checker-reasons.js';
import { interpretPowerShellExitStatus } from '../powerShell.js';

// 【補足】このファイルの役割: コードレビューで指摘された PowerShell 権限まわりの不具合が再発しないことを確かめる
// 回帰テスト（regression test）集。対象は powerShellPermissions.ts と、tools/powerShell.ts の
// interpretPowerShellExitStatus()（終了コードの解釈）。
// 実 pwsh で解析するため、環境変数 CLI_TEST_PWSH_EXE が設定されているときだけ実行される。
// 多くのテストの末尾にある 15000 は、そのテストのタイムアウト（ミリ秒）。pwsh の起動が遅いため長めにしている。

const executable = process.env['CLI_TEST_PWSH_EXE'];
describe.skipIf(!executable)('PowerShell review permission regressions', () => {
  beforeAll(() =>
    _setPowerShellRuntimeForTest({ executable: executable!, edition: 'core' }),
  );
  afterAll(() => _resetPowerShellRuntimeForTest());
  // 【補足】終了コード 1 が「エラー」ではなく「差分あり／見つからない」を意味するコマンドの解釈。
  // git diff --exit-code（-C や -c のグローバルオプション付きでも）、where.exe / fc.exe / diff.exe は、
  // 出力があれば returnCodeInterpretation（「Files differ」等の説明）を返し、モデルに失敗と誤解させない。
  it.each([
    'git -C . diff --exit-code',
    "& '/usr/bin/git' -c color.ui=false diff --exit-code",
    'where.exe missing',
    'fc.exe a b',
    'diff.exe a b',
  ])(
    'interprets special successful exit codes: %s',
    async (command) => {
      expect(
        await interpretPowerShellExitStatus(command, 1, null, 'result'),
      ).toHaveProperty('returnCodeInterpretation');
    },
    15000,
  );
  // 【補足】一方、出力が空なら本当の失敗として isError: true。また拡張子なしの where / fc は
  // PowerShell のエイリアス（Where-Object / Format-Custom）であって外部 exe ではないので、特別扱いしない。
  it.each([
    'where.exe missing',
    'fc.exe a b',
    'diff.exe a b',
    'where missing',
    'fc a b',
  ])(
    'requires native exe identity and output: %s',
    async (command) => {
      expect(await interpretPowerShellExitStatus(command, 1, null)).toEqual({
        isError: true,
      });
    },
    15000,
  );
  // 【補足】カレントディレクトリをワークスペースとして checkPowerShellPermission を呼ぶ短縮ヘルパー。
  // PathPermissionContext['rules'] は「型 PathPermissionContext の rules プロパティの型」を取り出す TypeScript の構文。
  const check = (
    command: string,
    rules: PathPermissionContext['rules'] = { allow: {}, deny: {}, ask: {} },
  ) =>
    checkPowerShellPermission(
      { command, executionCwd: process.cwd(), permissionCwd: process.cwd() },
      { rules, additionalDirectories: [] },
      'PowerShell',
    );

  // 【補足】外部コマンド findstr が読むファイル（位置引数や /g:ファイル）にも Read(...) の deny ルールが適用されること。
  it.each([
    'findstr pattern secret.txt',
    'findstr.exe pattern secret.txt',
    'findstr /g:secret.txt pattern.txt',
  ])(
    'honors file deny for native paths: %s',
    async (command) => {
      expect(
        await check(command, {
          allow: {},
          ask: {},
          deny: { session: ['Read(secret.txt)'] },
        }),
      ).toMatchObject({ kind: 'deny' });
    },
    15000,
  );
  // 【補足】再帰的にディレクトリを読む外部コマンド（tree、where /r、findstr /s など）は、
  // 読む範囲を静的に確定できないので自動許可しない（deny 対象ファイルを巻き込む恐れがある）。
  it.each([
    'tree secret-dir',
    'where.exe /r secret-dir file',
    'findstr /s pattern secret.txt',
    'findstr /d:secret-dir pattern secret.txt',
  ])(
    'does not auto-allow recursive native file reads: %s',
    async (command) => {
      expect(await check(command)).toMatchObject({ kind: 'ask' });
    },
    15000,
  );
  // 【補足】普通のワークスペース内読み取りは allow、ただし Read(visible.txt) の ask ルールがあれば ask。
  it('checks native file ask rules and permits ordinary workspace reads', async () => {
    expect(await check('findstr pattern visible.txt')).toMatchObject({
      kind: 'allow',
    });
    expect(
      await check('findstr pattern visible.txt', {
        allow: {},
        deny: {},
        ask: { session: ['Read(visible.txt)'] },
      }),
    ).toMatchObject({ kind: 'ask' });
  }, 15000);

  // 【補足】`git.exe`、呼び出し演算子 `&` 付き、引用符付きなど、同じ git を指す書き方すべてに
  // `PowerShell(git:*)` の deny ルールが効くこと（表記ゆれによるルール回避の防止）。
  it.each([
    'git.exe status',
    '& git status',
    '& "git" status',
    "& 'git' status",
  ])(
    'honors content deny for equivalent command identity: %s',
    async (command) => {
      expect(
        await check(command, {
          deny: { session: ['PowerShell(git:*)'] },
          ask: {},
          allow: {},
        }),
      ).toMatchObject({ kind: 'deny' });
    },
    15000,
  );
  // 【補足】ルール側の表記（git.exe）も正規化して照合し、ユーザーが書いた ask ルール（attribution.type: 'rule'）を尊重する。
  it('normalizes the rule side and retains explicit ask', async () => {
    expect(
      await check('git status', {
        deny: {},
        ask: { session: ['PowerShell(git.exe:*)'] },
        allow: {},
      }),
    ).toMatchObject({ kind: 'ask', reason: { attribution: { type: 'rule' } } });
  });
  // 【補足】`PowerShell(git:*)` の allow は、任意のパスにある「git という名前の実行ファイル」には適用しない。
  it('does not grant arbitrary paths the bare command allow', async () => {
    expect(
      await check("& '/untrusted/git' status", {
        deny: {},
        ask: {},
        allow: { session: ['PowerShell(git:*)'] },
      }),
    ).toMatchObject({ kind: 'ask' });
  });
  // 【補足】'example other' はスペースを含む 1 つの実行ファイル名。先頭の example だけ見て allow ルールを当てはめないこと。
  it('keeps spaces inside the executable identity', async () => {
    expect(
      await check("& 'example other' status", {
        deny: {},
        ask: {},
        allow: { session: ['PowerShell(example:*)'] },
      }),
    ).toMatchObject({ kind: 'ask' });
  });
  // 【補足】プロセスの Kill（ForEach-Object のメンバー呼び出し）、スケジュールタスク操作、bitsadmin でのダウンロード、
  // 環境変数の変更・削除などは、コマンド全文の allow ルールがあっても安全チェックの ask を優先する。
  it.each([
    'Get-Process notepad | ForEach-Object -M Kill',
    'Get-Process notepad | ForEach-Object Kill',
    'Get-Process notepad | ForEach-Object -MemberName Kill',
    'Set-ScheduledTask -TaskName example -User example',
    'New-ScheduledTaskAction -Execute example.exe',
    'bitsadmin.exe /transfer job https://example.invalid/a.exe C:\\Temp\\a.exe',
    'Clear-Item Env:QWEN_REVIEW',
    "Clear-Item -Path:'Env:QWEN_REVIEW'",
    'Set-Item Env:QWEN_REVIEW value',
  ])(
    'keeps safety objections ahead of content allow: %s',
    async (command) => {
      expect(
        await check(command, {
          deny: {},
          ask: {},
          allow: { session: [`PowerShell(${command})`] },
        }),
      ).toMatchObject({
        kind: 'ask',
        reason: { attribution: { type: 'safetyCheck' } },
      });
    },
    15000,
  );
  // 【補足】確認ダイアログで「今後このコマンドを許可」として提案するルール（suggestions）について。
  // `*` を含むコマンドや複数行コマンドをそのままルール化すると、ワイルドカードとして意図より広く許可されてしまうため提案しない。
  it.each(["npm run '*'", 'npm run build\nnpm run test'])(
    'does not suggest broadening a literal command: %s',
    async (command) => {
      const result = await check(command);
      expect(result.kind).toBe('ask');
      if (result.kind === 'ask') expect(result.suggestions ?? []).toEqual([]);
    },
  );
  // 【補足】普通の単一コマンドなら、そのコマンド文字列そのものを許可ルールとして提案する。
  it('retains an exact suggestion for a single ordinary command', async () => {
    const result = await check('npm run build');
    expect(result).toMatchObject({
      kind: 'ask',
      suggestions: [
        {
          type: 'addRules',
          rules: [{ toolName: 'PowerShell', ruleContent: 'npm run build' }],
        },
      ],
    });
  });
  // 【補足】引数なしの docker（ヘルプ表示）や dotnet の一覧表示は安全な問い合わせとして読み取り専用と判定する。
  it.each(['docker', 'dotnet --list-sdks --list-runtimes'])(
    'recognizes safe native query boundaries: %s',
    async (command) => {
      expect(await isPowerShellReadOnly(command, { cwd: process.cwd() })).toBe(
        true,
      );
    },
    15000,
  );
  // 【補足】リモート docker への接続や、一覧フラグの後ろにビルド等のサブコマンドが続く場合は読み取り専用ではない。
  it.each(['docker --host example ps', 'dotnet --list-sdks build'])(
    'retains native argument restrictions: %s',
    async (command) => {
      expect(await isPowerShellReadOnly(command, { cwd: process.cwd() })).toBe(
        false,
      );
    },
    15000,
  );
});
