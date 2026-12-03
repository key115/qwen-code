/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, access, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ENV_PWSH_PARSE_TIMEOUT_MS,
  _setPowerShellParserRunnerForTest,
  parsePowerShellCommand,
  canonicalizePowerShellCommandName,
  getAllParsedPowerShellCommands,
} from './powerShellParser.js';
import {
  _setPowerShellRuntimeForTest,
  _resetPowerShellRuntimeForTest,
} from '../../utils/shell/powerShell.js';

import {
  checkPowerShellPermission,
  isPowerShellReadOnly,
} from './powerShellPermissions.js';

// 【補足】このファイルの役割: powerShellParser.ts（PowerShell コマンドの静的構文解析）のテスト。
// PowerShell の構文は複雑なので、実装は実際の pwsh プロセスを起動し、PowerShell 自身のパーサー（AST）で
// コマンドを解析して JSON で受け取る（コマンドを「実行」はしない）。その結果は powerShellPermissions.ts で
// 「読み取り専用か」「deny ルールに触れるか」の判定に使われる。
// テストは 3 つのグループに分かれる:
// 1. 実 AST パーサー: 環境変数 CLI_TEST_PWSH_EXE で pwsh の場所が指定されたときだけ実行（未指定ならスキップ）
// 2. コマンド名の正規化: パス付き実行ファイル名を cmdlet 名に変換しないこと
// 3. リソース上限: パーサー実行部をモック（_setPowerShellParserRunnerForTest）に差し替え、リトライ・タイムアウト・
//    バイト数上限・キャッシュの挙動を pwsh なしで検証する

// 【補足】実 pwsh のパス。CI など pwsh がある環境でだけ設定される想定。
const executable = process.env['CLI_TEST_PWSH_EXE'];
// Explicit runtime makes the real-process gate reproducible on Mac and Windows.
// 実行ファイル（ランタイム）を明示指定することで、実プロセスを使うこのテスト群を Mac でも Windows でも再現可能にしている。
// 【補足】describe.skipIf(条件) は条件が真のとき describe 全体をスキップする vitest の機能。
describe.skipIf(!executable)('PowerShell real AST parser', () => {
  afterEach(() => {
    _setPowerShellParserRunnerForTest();
    _resetPowerShellRuntimeForTest();
  });
  // 【補足】実 pwsh で解析し、構文エラーが無いことを前提として確認してから結果を返すヘルパー。
  async function parse(command: string) {
    _setPowerShellRuntimeForTest({ executable: executable!, edition: 'core' });
    const parsed = await parsePowerShellCommand(command);
    expect(parsed.errors).toEqual([]);
    expect(parsed.valid).toBe(true);
    return parsed;
  }
  // 【補足】`$( ... )`（サブ式）の中の Set-Content は「ネストされたコマンド」として別管理されること、
  // そして解析しただけでは実行されない（ファイル must-not-exist が作られない）ことを確認する安全性テスト。
  // replaceAll("'", "''") は PowerShell の単一引用符文字列内でのエスケープ。
  it('keeps top-level and nested commands separate without executing the input', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'test-ps-ast-'));
    const target = path.join(directory, 'must-not-exist');
    try {
      const parsed = await parse(
        `Write-Output $(Set-Content '${target.replaceAll("'", "''")}' 'x')`,
      );
      expect(parsed.statements[0].commands.map((c) => c.name)).toEqual([
        'Write-Output',
      ]);
      expect(parsed.statements[0].nestedCommands?.map((c) => c.name)).toEqual([
        'Set-Content',
      ]);
      expect(getAllParsedPowerShellCommands(parsed).map((c) => c.name)).toEqual(
        ['Write-Output', 'Set-Content'],
      );
      await expect(access(target)).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  // 【補足】begin/process/end ブロック、trap 文、if 文などの制御構造を解析結果に保持すること。
  // if の中の Remove-Item はトップレベルの commands ではなく nestedCommands に入る。
  it('retains named blocks, traps and control flow', async () => {
    const parsed = await parse(
      'begin { Write-Output a } process { if ($true) { Remove-Item x } } end { trap { Write-Output failed }; Get-Location }',
    );
    expect(parsed.statements.map((s) => s.blockType)).toContain('BeginBlock');
    expect(parsed.statements.map((s) => s.blockType)).toContain('ProcessBlock');
    expect(
      parsed.statements.some((s) => s.statementType === 'TrapStatementAst'),
    ).toBe(true);
    const condition = parsed.statements.find(
      (s) => s.statementType === 'IfStatementAst',
    );
    expect(condition?.commands).toEqual([]);
    expect(condition?.nestedCommands?.map((c) => c.name)).toEqual([
      'Remove-Item',
    ]);
  });
  // 【補足】`-LiteralPath:"値"` 形式の引数、`@options`（スプラッティング: ハッシュテーブルを引数として展開する構文）、
  // `2>&1`（エラーストリームを出力へ合流）や `>>`（追記リダイレクト）の情報が正しく取れること。
  // これらはパス検証（どのファイルに書くか）に使われる。
  it('preserves static values, colon parameters, splatting and redirection semantics', async () => {
    const parsed = await parse(
      'Get-Content -LiteralPath:"a b.txt" @options 2>&1 >> "out file.txt"',
    );
    expect(parsed.splattedVariables).toEqual(['options']);
    const command = parsed.statements[0].commands[0];
    const parameter = command.elements[1];
    expect(parameter.parameterName).toBe('LiteralPath');
    expect(parameter.children[0].staticValue).toBe('a b.txt');
    expect(command.redirectionDetails).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'merge',
          fromStream: 'Error',
          toStream: 'Output',
        }),
        expect.objectContaining({
          kind: 'file',
          append: true,
          target: expect.objectContaining({ staticValue: 'out file.txt' }),
        }),
      ]),
    );
  });
  // 【補足】ヒアストリング（@'...'@ の複数行文字列）内の改行や日本語・絵文字が壊れずに受け渡されること。
  it('preserves literal here-string newlines and Unicode', async () => {
    const parsed = await parse("Write-Output @'\r\n中文😀\r\nline two\r\n'@");
    expect(parsed.statements[0].commands[0].elements[1].staticValue).toBe(
      '中文😀\r\nline two',
    );
  });
  // 【補足】構文的には正しいが、制御構造・サブ式・場所移動・書き込み引数（git log --output=）を含むコマンドは
  // 読み取り専用と自動許可せず、ユーザー確認（ask）にすること。
  it.each([
    'if ($true) { Get-Location }',
    'Write-Output $(Get-Location)',
    'Set-Location /tmp; Get-Content secret.txt',
    'git log --output=example.txt',
  ])(
    'does not auto-allow unverified structure or writing native args: %s',
    async (command) => {
      await parse(command);
      expect(await isPowerShellReadOnly(command, { cwd: process.cwd() })).toBe(
        false,
      );
      expect(
        (
          await checkPowerShellPermission(
            {
              command,
              executionCwd: process.cwd(),
              permissionCwd: process.cwd(),
            },
            {
              rules: { allow: {}, ask: {}, deny: {} },
              additionalDirectories: [],
            },
            'PowerShell',
          )
        ).kind,
      ).toBe('ask');
    },
  );

  // 【補足】param() の既定値式や ValidateScript 属性の中でも実際にコマンドが実行されうる。
  // そこにある Get-Content も解析結果に含め、`Read(*.secret)` の deny ルールで拒否できることを確認する。
  it.each([
    'param($value = (Get-Content blocked.secret)) Write-Output hello',
    'param([ValidateScript({ Get-Content blocked.secret })] $value) Write-Output hello',
  ])(
    'retains parameter execution for safety and deny checks: %s',
    async (command) => {
      const parsed = await parse(command);
      expect(
        getAllParsedPowerShellCommands(parsed).map((entry) => entry.name),
      ).toContain('Get-Content');
      expect(await isPowerShellReadOnly(command, { cwd: process.cwd() })).toBe(
        false,
      );
      expect(
        (
          await checkPowerShellPermission(
            {
              command,
              executionCwd: process.cwd(),
              permissionCwd: process.cwd(),
            },
            {
              rules: {
                allow: {},
                ask: {},
                deny: { session: ['Read(*.secret)'] },
              },
              additionalDirectories: [],
            },
            'PowerShell',
          )
        ).kind,
      ).toBe('deny');
    },
  );
  // 【補足】using 文、#requires、バックグラウンド実行 `&`、解析停止記号 `--%` などのメタ情報をフラグとして保持し、
  // いずれかがあれば読み取り専用扱いしないこと。`--%` 以降は PowerShell が解析しないため静的検証できない。
  it.each([
    ['using namespace System; Write-Output hello', 'hasUsingStatements'],
    ['#requires -Version 7.0\nWrite-Output hello', 'hasScriptRequirements'],
    ['Write-Output hello &', 'hasBackgroundJob'],
    ['cmd --% /c echo literal', 'hasStopParsing'],
  ] as const)('retains script safety metadata: %s', async (command, field) => {
    const parsed = await parse(command);
    expect(parsed[field]).toBe(true);
    expect(await isPowerShellReadOnly(command, { cwd: process.cwd() })).toBe(
      false,
    );
  });
  // 【補足】引用符内やコメント内の `--%` は本物の解析停止記号ではないので、誤ってフラグを立てないこと。
  it.each(["Write-Output '--%'", '# --%\nWrite-Output literal'])(
    'does not interpret quoted or commented stop-parsing text: %s',
    async (command) => {
      expect((await parse(command)).hasStopParsing).toBe(false);
    },
  );
  // 【補足】閉じていない引用符など構文エラー時は valid=false と、エラー ID 付きの構造化エラーを返すこと。
  it('returns structured parse errors', async () => {
    _setPowerShellRuntimeForTest({ executable: executable!, edition: 'core' });
    const parsed = await parsePowerShellCommand('Get-Content "unfinished');
    expect(parsed.valid).toBe(false);
    expect(parsed.structuredErrors?.[0].errorId).toBeTruthy();
  });
});

// 【補足】`\Get-Content` や `C:\Get-Content` のようなパス指定は、同名の cmdlet ではなく実行ファイルを指す。
// これを cmdlet 名に正規化してしまうと、偽の実行ファイルが読み取り専用 cmdlet として自動許可されてしまう。
describe('PowerShell command identity', () => {
  it.each([
    '\\Get-Content',
    '.\\Get-Content',
    'C:\\Get-Content',
    '/Get-Content',
  ])('does not turn an executable path into a cmdlet: %s', (name) => {
    expect(canonicalizePowerShellCommandName(name)).toBe(name);
  });
});

// 【補足】パーサーの資源（時間・入力サイズ・キャッシュ容量）の上限を検証するテスト群。
// ここでは実 pwsh を使わず、パーサー実行関数をモックに差し替えて結果を自由に制御する。
describe('PowerShell parser resource bounds', () => {
  // 【補足】成功時のランナー結果（pwsh の標準出力に解析結果 JSON が出た状態）を模したもの。
  const success = {
    stdout: JSON.stringify({ valid: true, statements: [] }),
    stderr: '',
    exitCode: 0,
    timedOut: false,
  };
  beforeEach(() => {
    _setPowerShellRuntimeForTest({
      executable: 'test-runtime',
      edition: 'core',
    });
  });
  afterEach(() => {
    _setPowerShellParserRunnerForTest();
    _resetPowerShellRuntimeForTest();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  // 【補足】空出力・不正 JSON・異常終了・タイムアウトなどの一時的な失敗は 2 回まで試して valid=false を返し、
  // 失敗結果はキャッシュしない（次回成功すれば valid=true が得られる）ことを確認する。
  // 失敗をキャッシュすると、pwsh の起動が一度遅れただけで同じコマンドがずっと判定不能になってしまう。
  it.each([
    { ...success, stdout: '' },
    { ...success, stdout: 'invalid JSON' },
    { ...success, exitCode: 1, stderr: 'startup error' },
    { ...success, timedOut: true },
  ])(
    'retries transient failures twice without caching them: %j',
    async (failure) => {
      const runner = vi.fn().mockResolvedValue(failure);
      _setPowerShellParserRunnerForTest(runner);
      expect((await parsePowerShellCommand('Get-Date')).valid).toBe(false);
      expect(runner).toHaveBeenCalledTimes(2);
      runner.mockResolvedValue(success);
      expect((await parsePowerShellCommand('Get-Date')).valid).toBe(true);
      expect(runner).toHaveBeenCalledTimes(3);
    },
  );
  // 【補足】永遠に終わらないランナー（解決しない Promise）でも、タイムアウト（環境変数で 20ms に設定）で打ち切ること。
  // vi.useFakeTimers() で時間を偽装し、advanceTimersByTimeAsync で一気に時間を進めている。
  it('bounds a runner that never settles', async () => {
    vi.useFakeTimers();
    vi.stubEnv(ENV_PWSH_PARSE_TIMEOUT_MS, '20');
    const runner = vi.fn(() => new Promise<never>(() => {}));
    _setPowerShellParserRunnerForTest(runner);
    const result = parsePowerShellCommand('Get-Date');
    await vi.advanceTimersByTimeAsync(81);
    expect((await result).valid).toBe(false);
    expect(runner).toHaveBeenCalledTimes(2);
  });
  // 【補足】入力の UTF-8 バイト数上限（MAX_POWERSHELL_PARSE_BYTES = 4500）を超えたら pwsh を起動せずに無効とする。
  // '中' は UTF-8 で 3 バイトなので 1501 文字 = 4503 バイトで上限超過になる。
  it('applies the byte limit before invoking the parser', async () => {
    const runner = vi.fn().mockResolvedValue(success);
    _setPowerShellParserRunnerForTest(runner);
    expect((await parsePowerShellCommand('中'.repeat(1501))).valid).toBe(false);
    expect(runner).not.toHaveBeenCalled();
  });
  // 【補足】同じコマンドの解析が実行中なら同じ Promise を共有し（重複起動しない）、完了後は結果をキャッシュすること。
  // pwsh の起動は重いので、ランナー呼び出しが 1 回で済むことを確認する。
  it('shares an in-flight parse and caches its syntax result', async () => {
    const runner = vi.fn().mockResolvedValue(success);
    _setPowerShellParserRunnerForTest(runner);
    const first = parsePowerShellCommand('Get-Date');
    const second = parsePowerShellCommand('Get-Date');
    expect(first).toBe(second);
    await first;
    await parsePowerShellCommand('Get-Date');
    expect(runner).toHaveBeenCalledTimes(1);
  });
  // 【補足】キャッシュは最大 256 件。257 件入れると最も古い 'Write-Output 0' が追い出される（LRU 的な挙動）。
  // 'Write-Output 1' はまだキャッシュにあるので呼び出し回数は増えず、'Write-Output 0' は再解析されて増える。
  it('evicts old syntax results beyond the 256-entry bound', async () => {
    const runner = vi.fn().mockResolvedValue(success);
    _setPowerShellParserRunnerForTest(runner);
    for (let index = 0; index < 257; index++)
      await parsePowerShellCommand(`Write-Output ${index}`);
    await parsePowerShellCommand('Write-Output 1');
    expect(runner).toHaveBeenCalledTimes(257);
    await parsePowerShellCommand('Write-Output 0');
    expect(runner).toHaveBeenCalledTimes(258);
  });
});
