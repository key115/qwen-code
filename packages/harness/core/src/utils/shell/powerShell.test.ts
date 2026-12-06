/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createPowerShellProvider,
  getPowerShellCommonArgs,
  powerShellRequiresLeadingPosition,
  quotePowerShellSingleQuotedLiteral,
} from './powerShell.js';

// 【補足】このファイルの役割: powerShell.ts の createPowerShellProvider()（Windows 等で使う
// PowerShell 用シェルプロバイダー）と補助関数のテスト。
// プロバイダーはユーザーコマンドの前に UTF-8 出力設定を足し、後ろに
// 「終了コードの算出（$LASTEXITCODE / $?）→ 現在ディレクトリを一時ファイルへ書き出し → 終了コードで終了」
// という後処理を付けた 1 つのスクリプトを作り、`pwsh -Command` で実行する。
// 前半は文字列レベルの単体テスト、後半（describe.skipIf）は環境変数 CLI_TEST_PWSH_EXE で
// pwsh の実行ファイルが指定されたときだけ動く実プロセステスト。

describe('PowerShell provider', () => {
  afterEach(() => vi.unstubAllEnvs());
  // 【補足】PowerShell では `param()`・`using namespace`・`begin {}` 等の宣言や `[CmdletBinding()]` 属性は
  // スクリプトの先頭にしか書けない。プロバイダーが前に設定コードを足すと構文エラーになるため、
  // そうしたコマンドを検出して `& { ... }` で別スクリプトブロックに包む必要がある。
  // 先頭のコメント（`#` 行コメントや入れ子の `<# #>` ブロックコメント）を読み飛ばして判定できることを確認する。
  it.each([
    'param()',
    '# comment\nusing namespace System',
    '<# outer <# nested #> #> begin {}',
    '[CmdletBinding()] param()',
  ])('recognizes declarations after comments: %s', (command) => {
    expect(powerShellRequiresLeadingPosition(command)).toBe(true);
  });
  // 【補足】`[System.Math]::Abs(-1)` は型の静的メソッド呼び出しで、属性 `[CmdletBinding()]` とは別物。
  // 先頭に置く必要はないので false になるべき。
  it('does not confuse a static member call with a script attribute', () => {
    expect(powerShellRequiresLeadingPosition('[System.Math]::Abs(-1)')).toBe(
      false,
    );
  });
  // 【補足】子プロセス向けの環境変数の既定値: Python の出力を UTF-8 にし（文字化け防止）、
  // NO_COLOR=1 で色付けの制御コードを抑止する（出力を LLM に渡すため）。
  // ただしユーザーが明示的に設定済みの値や、FORCE_COLOR が指定されている場合は上書きしない。
  // vi.stubEnv(name, undefined) は環境変数を「未定義」にする指定。
  it('adds environment defaults without replacing explicit settings or FORCE_COLOR', async () => {
    const provider = await createPowerShellProvider({
      executable: 'pwsh',
      edition: 'core',
    });
    vi.stubEnv('PYTHONIOENCODING', undefined);
    vi.stubEnv('NO_COLOR', undefined);
    vi.stubEnv('FORCE_COLOR', undefined);
    expect(await provider.getEnvironmentOverrides('')).toEqual({
      PYTHONIOENCODING: 'utf-8:surrogateescape',
      NO_COLOR: '1',
    });
    vi.stubEnv('FORCE_COLOR', '1');
    vi.stubEnv('PYTHONIOENCODING', 'ascii');
    expect(await provider.getEnvironmentOverrides('')).toEqual({});
    vi.stubEnv('NO_COLOR', '0');
    expect(await provider.getEnvironmentOverrides('')).toEqual({});
  });
  // 【補足】既定の起動引数: プロファイル（ユーザーの初期化スクリプト）を読まず、対話入力を禁止し、
  // 実行ポリシー（スクリプト実行の制限）を Bypass にする。環境変数
  // QWEN_POWERSHELL_RESPECT_EXECUTION_POLICY=true のときは組織の実行ポリシーを尊重して Bypass を付けない。
  it('uses a non-interactive profile-free execution-policy bypass by default', () => {
    expect(getPowerShellCommonArgs({})).toEqual([
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
    ]);
  });

  it('respects the configured execution policy', () => {
    expect(
      getPowerShellCommonArgs({
        QWEN_POWERSHELL_RESPECT_EXECUTION_POLICY: 'true',
      }),
    ).toEqual(['-NoProfile', '-NonInteractive']);
  });

  // 【補足】PowerShell はスマートクォート（U+2018〜U+201B の ‘ ’ など）も ' と同じ引用符として扱う。
  // これらを含む文字列は安全にクォートしきれずインジェクションの原因になるため、例外で拒否する。
  // 通常の ' は '' に二重化してエスケープする。
  it('quotes apostrophes and rejects PowerShell Unicode quote variants', () => {
    expect(quotePowerShellSingleQuotedLiteral("C:\\A'B")).toBe("'C:\\A''B'");
    expect(() => quotePowerShellSingleQuotedLiteral('C:\\A\u2019B')).toThrow(
      'U+2019',
    );
  });

  // 【補足】bash 版と違い、PowerShell 版は呼び出しごとに mkdtemp で一意な一時ディレクトリを作る。
  // 同じ id で並行に呼ばれても cwd ファイルが衝突しないこと、cleanup() でディレクトリが消えることを確認する。
  it('isolates temporary paths even with identical caller IDs and removes the directory', async () => {
    const { existsSync } = await import('node:fs');
    const { basename, dirname } = await import('node:path');
    const slug = process.env['BRAND_TEMP_PATH_SLUG'] || 'qwen-code';
    const provider = await createPowerShellProvider({
      executable: 'pwsh',
      edition: 'core',
    });
    const results = await Promise.all([
      provider.buildExecCommand('Get-Location', { id: 'same' }),
      provider.buildExecCommand('Get-Location', { id: 'same' }),
    ]);
    try {
      expect(dirname(results[0].cwdFilePath)).not.toBe(
        dirname(results[1].cwdFilePath),
      );
      for (const result of results) {
        const directory = dirname(result.cwdFilePath);
        expect(basename(directory).startsWith(`${slug}-powershell-`)).toBe(true);
        expect(existsSync(directory)).toBe(true);
      }
    } finally {
      for (const result of results) result.cleanup?.();
    }
    for (const result of results)
      expect(existsSync(dirname(result.cwdFilePath))).toBe(false);
  });

  // 【補足】PowerShell では外部コマンドの終了コードが $LASTEXITCODE、直前のコマンドレットの成否が $? に入る。
  // 後処理でこれらから終了コードを決めて伝搬させる。cwd ファイルの内容はネイティブ形式（C:\...）のパス。
  it('uses -Command and appends exit-code and CWD propagation', async () => {
    const provider = await createPowerShellProvider({
      executable: 'pwsh',
      edition: 'core',
    });
    const built = await provider.buildExecCommand('Get-Location', {
      id: 'test',
    });
    expect(built.commandString).toContain('$LASTEXITCODE');
    expect(built.commandString).toContain('$?');
    expect(built.commandString).toContain('Get-Location');
    expect(provider.getSpawnArgs(built.commandString)).toContain('-Command');
    expect(provider.cwdFileContentPathStyle).toBe('native');
    built.cleanup?.();
  });
});

// Real child processes verify wrapper syntax and status propagation, not just strings.
// 文字列の検査だけでなく、実際の子プロセスでラッパーの構文と終了ステータスの伝搬を検証する。
// 【補足】各ケースは [コマンド, 期待する終了コード, stdout に含まれるべき文字列]。
// 宣言（param / using / begin-end ブロック）の各組み合わせ、CJK・絵文字、ヒアストリング（@'...'@）、
// Write-Error（終了コード 1）、exit 7、外部コマンドの終了コード、制約付き言語モード
// （ConstrainedLanguage: 一部機能が使えない安全モード）での動作を網羅している。
// 「executes once」は、宣言を含むコマンドが二重実行されないことを意味する。
// exit で終わるコマンド以外は、cwd ファイルにカレントディレクトリが書かれることも確認する
// （PowerShell の Out-File は BOM を付けることがあるため、先頭の ﻿ を除去して比較）。
describe.skipIf(!process.env['CLI_TEST_PWSH_EXE'])(
  'PowerShell provider real execution',
  () => {
    it.each([
      ['Write-Output "中文😀"', 0, '中文😀'],
      ['param()\nWrite-Output $OutputEncoding.WebName', 0, 'utf-8'],
      [
        'using namespace System\nparam()\nWrite-Output $OutputEncoding.WebName',
        0,
        'utf-8',
      ],
      [
        '[CmdletBinding()] param()\nWrite-Output $OutputEncoding.WebName',
        0,
        'utf-8',
      ],
      ["Write-Output @'\r\n中文😀\r\n'@", 0, '中文😀'],
      ['Write-Error "expected failure"', 1, ''],
      ['exit 7', 7, ''],
      ['# initial comment\nparam()\nWrite-Output hello', 0, 'hello'],
      ['using namespace System\nWrite-Output hello', 0, 'hello'],
      [
        'using namespace System\nbegin { Write-Output begin } end { Write-Output end }',
        0,
        'end',
      ],
      [
        'using namespace System; using namespace System.Text\nparam()\nWrite-Output hello',
        0,
        'hello',
      ],
      [
        "using module @{ ModuleName = 'Microsoft.PowerShell.Management'; ModuleVersion = '7.0' }\nbegin { Write-Output begin } end { Write-Output end }",
        0,
        'end',
      ],
      [
        '<# initial #> using namespace System # trailing comment\n<# between #> using namespace System.Text; [CmdletBinding()] param()\nWrite-Output hello',
        0,
        'hello',
      ],
      ['param()\n/bin/sh -c "exit 7"', 7, ''],
      ['begin { /bin/sh -c "exit 7" } end { Write-Output end }', 7, 'end'],
      [
        "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'; Write-Output restricted",
        0,
        'restricted',
      ],
      [
        "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'; Write-Error expected",
        1,
        '',
      ],
      ['begin { Write-Output begin } end { Write-Output end }', 0, 'end'],
    ])(
      'executes once and preserves status: %s',
      async (command, code, output) => {
        const { execFile } = await import('node:child_process');
        const { promisify } = await import('node:util');
        const { readFile, realpath } = await import('node:fs/promises');
        const provider = await createPowerShellProvider({
          executable: process.env['CLI_TEST_PWSH_EXE']!,
          edition: 'core',
        });
        const built = await provider.buildExecCommand(command, {
          id: crypto.randomUUID(),
        });
        try {
          let actualCode = 0;
          let stdout = '';
          try {
            stdout = (
              await promisify(execFile)(
                provider.shellPath,
                provider.getSpawnArgs(built.commandString),
                { timeout: 10000 },
              )
            ).stdout;
          } catch (error) {
            const failure = error as { code: number; stdout: string };
            actualCode = failure.code;
            stdout = failure.stdout;
          }
          expect(actualCode).toBe(code);
          if (output) expect(stdout).toContain(output);
          if (!command.startsWith('exit ')) {
            expect(
              (await readFile(built.cwdFilePath, 'utf8')).replace(
                /^\uFEFF/u,
                '',
              ),
            ).toBe(await realpath(process.cwd()));
          }
        } finally {
          built.cleanup?.();
        }
      },
    );
  },
);

// 【補足】組み立て済みスクリプトの前で言語モードを ConstrainedLanguage に落として実行し、
// 制約付きモードでも後処理（終了コード・cwd 書き出し）が正しく動くこと、
// 成功時に stderr へ余計なエラーが出ないことを確認する。
describe.skipIf(!process.env['CLI_TEST_PWSH_EXE'])(
  'PowerShell constrained-language wrapper',
  () => {
    it.each([
      ['Write-Output "中文😀"', 0, '中文😀'],
      ['param()\nWrite-Output $OutputEncoding.WebName', 0, 'utf-8'],
      [
        '[CmdletBinding()] param()\nWrite-Output $OutputEncoding.WebName',
        0,
        'utf-8',
      ],
      ['Write-Error expected', 1, ''],
      ['param()\nWrite-Output declaration', 0, 'declaration'],
      ['begin { Write-Output begin } end { Write-Output end }', 0, 'end'],
    ])(
      'preserves output, status and cwd: %s',
      async (command, code, output) => {
        const { execFile } = await import('node:child_process');
        const { promisify } = await import('node:util');
        const { readFile, realpath } = await import('node:fs/promises');
        const provider = await createPowerShellProvider({
          executable: process.env['CLI_TEST_PWSH_EXE']!,
          edition: 'core',
        });
        const built = await provider.buildExecCommand(command, {
          id: crypto.randomUUID(),
        });
        let actualCode = 0;
        let stdout = '';
        let stderr = '';
        try {
          try {
            ({ stdout, stderr } = await promisify(execFile)(
              provider.shellPath,
              provider.getSpawnArgs(
                "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage';\n" +
                  built.commandString,
              ),
              { timeout: 10000 },
            ));
          } catch (error) {
            const failure = error as {
              code: number;
              stdout: string;
              stderr: string;
            };
            actualCode = failure.code;
            stdout = failure.stdout;
            stderr = failure.stderr;
          }
          expect(actualCode).toBe(code);
          if (output) expect(stdout).toContain(output);
          if (code === 0) expect(stderr).toBe('');
          expect(
            (await readFile(built.cwdFilePath, 'utf8')).replace(/^\uFEFF/u, ''),
          ).toBe(await realpath(process.cwd()));
        } finally {
          built.cleanup?.();
        }
      },
    );
  },
);

describe.skipIf(!process.env['CLI_TEST_PWSH_EXE'])(
  'PowerShell cwd and encoding',
  () => {
    // 【補足】日本語・空白・' を含むディレクトリへ移動した後、その cwd が正しく記録されること、
    // Out-File が UTF-8 で書くこと、Add-Content が 1 回だけ実行される（counter.txt が 'x\n'）
    // = コマンドが二重実行されていないことを確認する。
    it('persists a quoted Unicode cwd and writes UTF-8 without executing twice', async () => {
      const fs = await import('node:fs/promises');
      const os = await import('node:os');
      const path = await import('node:path');
      const { promisify } = await import('node:util');
      const { execFile } = await import('node:child_process');
      const root = await fs.mkdtemp(
        path.join(await fs.realpath(os.tmpdir()), 'qwen-ps-provider-'),
      );
      const cwd = path.join(root, "中文 space's");
      await fs.mkdir(cwd);
      const provider = await createPowerShellProvider({
        executable: process.env['CLI_TEST_PWSH_EXE']!,
        edition: 'core',
      });
      const built = await provider.buildExecCommand(
        `Set-Location -LiteralPath ${quotePowerShellSingleQuotedLiteral(cwd)}; '中文😀' | Out-File -FilePath output.txt; Add-Content counter.txt x`,
        { id: crypto.randomUUID() },
      );
      try {
        await promisify(execFile)(
          provider.shellPath,
          provider.getSpawnArgs(built.commandString),
          { timeout: 10000 },
        );
        expect(
          (await fs.readFile(built.cwdFilePath, 'utf8')).replace(
            /^\uFEFF/u,
            '',
          ),
        ).toBe(await fs.realpath(cwd));
        expect(await fs.readFile(path.join(cwd, 'output.txt'), 'utf8')).toBe(
          '中文😀\n',
        );
        expect(await fs.readFile(path.join(cwd, 'counter.txt'), 'utf8')).toBe(
          'x\n',
        );
      } finally {
        await fs.rm(root, { recursive: true, force: true });
        built.cleanup?.();
      }
    });
  },
);
