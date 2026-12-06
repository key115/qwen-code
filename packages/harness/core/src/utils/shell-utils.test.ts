/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: shell-utils.ts（シェルコマンドの解析・シェル解決ユーティリティ）の単体テスト。
// 対象は主に次の 4 系統。
//   1. コマンド文字列の解析（getCommandRoots / splitCommands / hasRedirection）。
//      tree-sitter（WASM 版 bash パーサー）で構文木を作り、実行されるコマンド名を取り出す。
//      tools/shell.ts や tools/shell-permissions/shellCommandAnalysis.ts が
//      「このコマンドを実行してよいか」の権限判定に使うため、取りこぼしはセキュリティ問題になる。
//   2. 実行シェルの決定（getShellConfiguration / resolveBashPath / resolveUnixCommandShell）。
//   3. 引数のエスケープ（escapeShellArg）とシェルラッパー除去（stripShellWrapper）。
//   4. 実行ファイルの PATH 解決（resolveExecutable）。
// OS 依存の処理を決定的にテストするため、os / node:fs / child_process をモックしている。
import {
  expect,
  describe,
  it,
  beforeEach,
  beforeAll,
  vi,
  afterEach,
} from 'vitest';
import {
  escapeShellArg,
  getCommandName,
  getCommandRoots,
  getShellConfiguration,
  initializeShellParsers,
  parseCommandDetails,
  splitCommands,
  stripShellWrapper,
  normalizeCommand,
  hasRedirection,
  resolveExecutable,
  resolveBashPath,
  resolveUnixCommandShell,
  _resetShellResolutionCacheForTests,
} from './shell-utils.js';
import path from 'node:path';

// 【補足】vi.hoisted() はモック関数を vi.mock() より先に生成するための仕組み。
// vi.mock() はファイル先頭に巻き上げ（hoist）されて import より前に実行されるため、
// 普通の const で作った変数はファクトリー内から参照できない。
// os モジュールは platform（OS 判定）/ homedir / totalmem を差し替え、テストごとに
// 「Linux として」「Windows として」振る舞わせる。default export と名前付き export の
// 両方を差し替えているのは、`import os from 'os'` と `import { platform } from 'os'` の
// どちらの書き方で読まれても同じモックが効くようにするため。
const mockPlatform = vi.hoisted(() => vi.fn());
const mockHomedir = vi.hoisted(() => vi.fn());
const mockTotalmem = vi.hoisted(() => vi.fn(() => 16 * 1024 * 1024 * 1024));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return {
    ...actual,
    default: {
      ...actual,
      platform: mockPlatform,
      homedir: mockHomedir,
      totalmem: mockTotalmem,
    },
    platform: mockPlatform,
    homedir: mockHomedir,
    totalmem: mockTotalmem,
  };
});

const mockAccess = vi.hoisted(() => vi.fn());
const mockStatSync = vi.hoisted(() => vi.fn());
const mockAccessSync = vi.hoisted(() => vi.fn());
// 【補足】node:fs のモック。bash の PATH 探索（statSync で通常ファイルか確認 → accessSync で
// 実行権限 X_OK を確認）と resolveExecutable（fs.promises.access）を実ファイルシステムに
// 依存せず再現するため。
vi.mock('node:fs', () => ({
  default: {
    promises: {
      access: mockAccess,
    },
    statSync: mockStatSync,
    accessSync: mockAccessSync,
    constants: { X_OK: 1 },
  },
  promises: {
    access: mockAccess,
  },
  statSync: mockStatSync,
  accessSync: mockAccessSync,
  constants: { X_OK: 1 },
}));

// 【補足】spawnSync のモック。Windows では PowerShell 自身に AST 解析スクリプトを実行させて
// コマンドを解析するため、その子プロセス呼び出しを偽の JSON 出力に置き換える
// （下の mockPowerShellResult を参照）。
const mockSpawnSync = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawnSync: mockSpawnSync,
    spawn: vi.fn(),
  };
});

const mockQuote = vi.hoisted(() => vi.fn());
vi.mock('shell-quote', () => ({
  quote: mockQuote,
}));

const mockRunLogger = vi.hoisted(() => ({
  error: vi.fn(),
  debug: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('./runLogger.js', () => ({
  runLogger: mockRunLogger,
}));

// 【補足】os.platform() はモックできても、path モジュールの区切り文字などは実際の実行 OS に
// 依存する。そのため実 OS（process.platform）で分岐し、片方の OS でしか意味を持たない
// テストは describe.skip で丸ごとスキップする。
const isWindowsRuntime = process.platform === 'win32';
const describeWindowsOnly = isWindowsRuntime ? describe : describe.skip;
const describeUnixOnly = isWindowsRuntime ? describe.skip : describe;

/**
 * Configure the fs mocks so that only `executablePaths` exist as executable
 * regular files; every other path throws ENOENT from statSync.
 *
 * 日本語
 * fs のモックを設定し、`executablePaths` に列挙したパスだけが「実行可能な通常ファイル」として
 * 存在するようにする。それ以外のパスでは statSync が ENOENT（ファイルなし）を投げる。
 */
function stubBashLookup(executablePaths: string[]): void {
  const set = new Set(executablePaths);
  mockStatSync.mockImplementation((p: string) => {
    if (set.has(p)) return { isFile: () => true };
    throw new Error('ENOENT');
  });
  mockAccessSync.mockReturnValue(undefined);
}

// 【補足】tree-sitter パーサー（WASM）の読み込みは非同期で重いため、全テストの前に 1 回だけ行う。
// 各テスト前には Linux 扱いに戻し、shell-quote の quote は「各引数を '...' で囲む」単純実装、
// spawnSync は空の成功結果を返すように初期化する。
beforeAll(async () => {
  mockPlatform.mockReturnValue('linux');
  await initializeShellParsers();
});

beforeEach(() => {
  mockPlatform.mockReturnValue('linux');
  mockQuote.mockImplementation((args: string[]) =>
    args.map((arg) => `'${arg}'`).join(' '),
  );
  mockSpawnSync.mockReturnValue({
    stdout: Buffer.from(''),
    stderr: Buffer.from(''),
    status: 0,
    error: undefined,
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

// 【補足】PowerShell の AST 解析結果（子プロセスが stdout に出す JSON）を偽装するヘルパー。
// commands は検出されたコマンド一覧、hasRedirection はリダイレクトの有無。
const mockPowerShellResult = (
  commands: Array<{ name: string; text: string }>,
  hasRedirection: boolean,
) => {
  mockSpawnSync.mockReturnValue({
    stdout: Buffer.from(
      JSON.stringify({
        success: true,
        commands,
        hasRedirection,
      }),
    ),
    stderr: Buffer.from(''),
    status: 0,
    error: undefined,
  });
};

// 【補足】normalizeCommand: コマンド名を比較用に正規化する（小文字化・.exe 除去・パス除去）。
// 許可リスト照合で「NPM」「npm.exe」「/usr/bin/npm」を同じ npm として扱うために必要。
describe('normalizeCommand', () => {
  it('should lowercase the command', () => {
    expect(normalizeCommand('NPM')).toBe('npm');
  });

  it('should remove .exe extension', () => {
    expect(normalizeCommand('node.exe')).toBe('node');
  });

  it('should handle absolute paths', () => {
    expect(normalizeCommand('/usr/bin/npm')).toBe('npm');
    expect(normalizeCommand('C:\\Program Files\\nodejs\\node.exe')).toBe(
      'node',
    );
  });
});

// 【補足】getCommandRoots: コマンド文字列から「実際に実行されるコマンド名」を全部取り出す。
// `a && b`、パイプ、$(...)・バッククォート・<(...) の中に隠れたコマンドまで拾う必要がある。
// 1 つでも見落とすと、許可済みの `echo` に紛れて危険なコマンドが確認なしで実行されうる。
// 解析できない・危険な構文の場合は空配列を返し、呼び出し側で「要確認」扱いにさせる。
describe('getCommandRoots', () => {
  // 【補足】Windows 上でも第 2 引数で 'bash' 文法を明示すれば、PowerShell の子プロセスを
  // 起動せずに tree-sitter の bash パーサーで解析されることを確認する（spawnSync 未呼び出し）。
  it('uses Bash grammar explicitly on Windows without spawning PowerShell', () => {
    const originalComSpec = process.env['ComSpec'];
    mockPlatform.mockReturnValue('win32');
    process.env['ComSpec'] = 'powershell.exe';

    try {
      expect(getCommandRoots('echo hello && git status', 'bash')).toEqual([
        'echo',
        'git',
      ]);
      expect(splitCommands('echo hello && git status', 'bash')).toEqual([
        'echo hello',
        'git status',
      ]);
      expect(mockSpawnSync).not.toHaveBeenCalled();
    } finally {
      if (originalComSpec === undefined) {
        delete process.env['ComSpec'];
      } else {
        process.env['ComSpec'] = originalComSpec;
      }
    }
  });

  it('should return a single command', () => {
    expect(getCommandRoots('ls -l')).toEqual(['ls']);
  });

  it('should handle paths and return the full path', () => {
    expect(getCommandRoots('/usr/local/bin/node script.js')).toEqual([
      '/usr/local/bin/node',
    ]);
  });

  it('should return an empty array for an empty string', () => {
    expect(getCommandRoots('')).toEqual([]);
  });

  it('should handle a mix of operators', () => {
    const result = getCommandRoots('a;b|c&&d||e&f');
    expect(result).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });

  it('should correctly parse a chained command with quotes', () => {
    const result = getCommandRoots('echo "hello" && git commit -m "feat"');
    expect(result).toEqual(['echo', 'git']);
  });

  it('should include nested command substitutions', () => {
    const result = getCommandRoots('echo $(badCommand --danger)');
    expect(result).toEqual(['echo', 'badCommand']);
  });

  it('should include process substitutions', () => {
    const result = getCommandRoots('diff <(ls) <(ls -a)');
    expect(result).toEqual(['diff', 'ls', 'ls']);
  });

  it('should include backtick substitutions', () => {
    const result = getCommandRoots('echo `badCommand --danger`');
    expect(result).toEqual(['echo', 'badCommand']);
  });

  // 【補足】bash の ${var@P}（プロンプト展開）は変数の中身を「プロンプト文字列」として評価し、
  // その中のコマンド置換まで実行できてしまう。下の例では \140（バッククォートの 8 進表記）で
  // コマンドを隠している。静的解析では中身を特定できないので、ルートを返さず（空配列）
  // 安全側に倒すことを検証している。
  it('should treat parameter expansions with prompt transformations as unsafe', () => {
    const roots = getCommandRoots(
      'echo "${var1=aa\\140 env| ls -l\\140}${var1@P}"',
    );
    expect(roots).toEqual([]);
  });

  it('should not return roots for prompt transformation expansions', () => {
    const roots = getCommandRoots('echo ${foo@P}');
    expect(roots).toEqual([]);
  });

  it('should include nested command substitutions in redirected statements', () => {
    const result = getCommandRoots('echo $(cat secret) > output.txt');
    expect(result).toEqual(['echo', 'cat']);
  });

  it('should correctly identify input redirection with explicit file descriptor', () => {
    const result = parseCommandDetails('ls 2< input.txt');
    const redirection = result?.details.find((d) =>
      d.name.startsWith('redirection'),
    );
    expect(redirection?.name).toBe('redirection (<)');
  });

  it('should filter out all redirections from getCommandRoots', () => {
    expect(getCommandRoots('cat < input.txt')).toEqual(['cat']);
    expect(getCommandRoots('ls 2> error.log')).toEqual(['ls']);
    expect(getCommandRoots('exec 3<&0')).toEqual(['exec']);
  });

  // 【補足】WASM パーサーの読み込みに失敗しても例外で落ちず、かつ「解析不能 = 空配列」という
  // 安全側の結果になることを確認する。vi.doMock は vi.mock と違い巻き上げされないため、
  // resetModules → doMock → 動的 import の順で、このテスト内だけ依存を差し替えられる。
  it('should handle parser initialization failures gracefully', async () => {
    // Reset modules to clear singleton state
    // モジュールキャッシュをリセットし、シングルトン（読み込み済みパーサー）の状態を消す
    vi.resetModules();

    // Mock fileUtils to fail Wasm loading
    // fileUtils をモックし、WASM の読み込みを失敗させる
    vi.doMock('./fileUtils.js', () => ({
      loadWasmBinary: vi.fn().mockRejectedValue(new Error('Wasm load failed')),
    }));

    // Re-import shell-utils with mocked dependencies
    // モックした依存で shell-utils を読み込み直す
    const shellUtils = await import('./shell-utils.js');

    // Should catch the error and not throw
    // エラーは内部で捕捉され、例外を投げないはず
    await expect(shellUtils.initializeShellParsers()).resolves.not.toThrow();

    // Fallback: splitting commands depends on parser, so if parser fails, it returns empty
    // フォールバック: コマンド分割はパーサーに依存するため、パーサーが無ければ空配列を返す
    const roots = shellUtils.getCommandRoots('ls -la');
    expect(roots).toEqual([]);
  });

  // 【補足】巨大・悪意あるコマンドで解析が長時間ブロックしないよう、パーサーには制限時間がある。
  // 時間切れ時は空配列（= 安全側）を返し、runLogger.error にログが出ることを確認する。
  it('should handle bash parser timeouts', () => {
    const nowSpy = vi.spyOn(performance, 'now');
    // Mock performance.now() to trigger timeout:
    // First two calls cover diagnostics start and parser deadline. The third
    // and later calls happen inside progressCallback and exceed the deadline.
    //
    // 日本語
    // performance.now() をモックしてタイムアウトを発生させる:
    // 最初の 2 回は診断の開始時刻と解析期限の計算に使われる（どちらも 0）。
    // 3 回目以降は progressCallback（解析中に定期的に呼ばれる）内の呼び出しで、
    // 2000ms を返すため期限を超えたと判定される。
    nowSpy.mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(2000);

    // Use a very complex command to ensure progressCallback is triggered at least once
    // progressCallback が最低 1 回は呼ばれるよう、十分に長く複雑なコマンドを使う
    const complexCommand =
      'ls -la && ' + Array(100).fill('echo "hello"').join(' && ');
    const roots = getCommandRoots(complexCommand);
    expect(roots).toEqual([]);
    expect(nowSpy).toHaveBeenCalled();

    expect(mockRunLogger.error).toHaveBeenCalledWith(
      'Bash command parsing timed out for command:',
      complexCommand,
    );

    nowSpy.mockRestore();
  });
});

// 【補足】hasRedirection: コマンドにリダイレクト（>, <, >>, 2>, ヒアドキュメント等）が含まれるか。
// リダイレクトはファイルの上書き・読み出しを伴うため、読み取り専用コマンドの自動許可などで
// 「安全とは言えない」判断材料に使われる【推測】。
describe('hasRedirection', () => {
  it('should detect output redirection', () => {
    expect(hasRedirection('echo hello > world')).toBe(true);
  });

  it('should detect input redirection', () => {
    expect(hasRedirection('cat < input')).toBe(true);
  });

  it('should detect redirection with explicit file descriptor', () => {
    expect(hasRedirection('ls 2> error.log')).toBe(true);
    expect(hasRedirection('exec 3<&0')).toBe(true);
  });

  it('should detect append redirection', () => {
    expect(hasRedirection('echo hello >> world')).toBe(true);
  });

  it('should detect heredoc', () => {
    expect(hasRedirection('cat <<EOF\nhello\nEOF')).toBe(true);
  });

  it('should detect herestring', () => {
    expect(hasRedirection('cat <<< "hello"')).toBe(true);
  });

  it('should return false for simple commands', () => {
    expect(hasRedirection('ls -la')).toBe(false);
  });

  it('should return false for pipes (pipes are not redirections in this context)', () => {
    // Note: pipes are often handled separately by splitCommands, but checking here confirms they don't trigger "redirection" flag if we don't want them to.
    // However, the current implementation checks for 'redirected_statement' nodes.
    // A pipe is a 'pipeline' node.
    //
    // 日本語
    // 注: パイプは通常 splitCommands で別途扱われるが、ここではパイプがリダイレクト扱いに
    // ならないことを確認している。現在の実装は構文木の 'redirected_statement' ノードを探しており、
    // パイプは 'pipeline' という別種のノードになる。
    expect(hasRedirection('echo hello | cat')).toBe(false);
  });

  it('should return false when redirection characters are inside quotes in bash', () => {
    mockPlatform.mockReturnValue('linux');
    expect(hasRedirection('echo "a > b"')).toBe(false);
  });
});

// 【補足】Windows 実機でのみ実行: ComSpec を PowerShell に向けた状態で、PowerShell の
// AST 解析結果（モック）からコマンドルートが得られることを確認する。
describeWindowsOnly('PowerShell integration', () => {
  const originalComSpec = process.env['ComSpec'];

  beforeEach(() => {
    mockPlatform.mockReturnValue('win32');
    const systemRoot = process.env['SystemRoot'] || 'C:\\\\Windows';
    process.env['ComSpec'] =
      `${systemRoot}\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe`;
  });

  afterEach(() => {
    if (originalComSpec === undefined) {
      delete process.env['ComSpec'];
    } else {
      process.env['ComSpec'] = originalComSpec;
    }
  });

  it('should return command roots using PowerShell AST output', () => {
    mockPowerShellResult(
      [
        { name: 'Get-ChildItem', text: 'Get-ChildItem' },
        { name: 'Select-Object', text: 'Select-Object Name' },
      ],
      false,
    );

    const roots = getCommandRoots('Get-ChildItem | Select-Object Name');
    expect(roots.length).toBeGreaterThan(0);
    expect(roots).toContain('Get-ChildItem');
  });
});

// 【補足】splitCommands: 連結されたコマンド文字列を個々のコマンド文字列に分割する。
// 権限確認では分割後の各コマンドを個別にチェックするため、リダイレクト部分は除き、
// プロセス置換の中のコマンドは別要素として取り出す必要がある。
describe('splitCommands', () => {
  it('should split chained commands', () => {
    expect(splitCommands('ls -l && git status')).toEqual([
      'ls -l',
      'git status',
    ]);
  });

  it('should filter out redirection tokens but keep command parts', () => {
    // Standard redirection
    // 通常のリダイレクト
    expect(splitCommands('echo "hello" > file.txt')).toEqual(['echo "hello"']);
    expect(splitCommands('printf "test" >> log.txt')).toEqual([
      'printf "test"',
    ]);
    expect(splitCommands('cat < input.txt')).toEqual(['cat']);

    // Heredoc/Herestring
    // ヒアドキュメント / ヒアストリング
    expect(splitCommands('cat << EOF\nhello\nEOF')).toEqual(['cat']);
    // Note: The Tree-sitter bash parser includes the herestring in the main
    // command node's text, unlike standard redirections which are siblings.
    //
    // 日本語
    // 注: Tree-sitter の bash パーサーでは、ヒアストリング（<<<）はコマンドノード本体の
    // テキストに含まれる。通常のリダイレクトはコマンドノードの兄弟ノードになるのと異なるため、
    // ここでは `<<< "foobar"` が残ったままになる。
    expect(splitCommands('grep "foo" <<< "foobar"')).toEqual([
      'grep "foo" <<< "foobar"',
    ]);
  });

  it('should extract nested commands from process substitution while filtering the redirection operator', () => {
    // This is the key security test: we want cat to be checked, but not the > >(...) wrapper part
    // 重要なセキュリティテスト: 中の cat は権限チェック対象にしたいが、外側の `> >(...)` 部分は含めない
    const parts = splitCommands('echo "foo" > >(cat)');
    expect(parts).toContain('echo "foo"');
    expect(parts).toContain('cat');
    expect(parts.some((p) => p.includes('>'))).toBe(false);
  });
});

// 【補足】stripShellWrapper: `bash -c "ls -l"` のような POSIX シェルのラッパーを外し、
// 中身のコマンド（ls -l）を権限判定の対象にする。cmd.exe や PowerShell のラッパーは
// 外さず（trim のみ）そのまま残す仕様であることも it.each で確認している。
describe('stripShellWrapper', () => {
  it('should strip sh -c with quotes', () => {
    expect(stripShellWrapper('sh -c "ls -l"')).toEqual('ls -l');
  });

  it('should strip bash -c with extra whitespace', () => {
    expect(stripShellWrapper('  bash  -c  "ls -l"  ')).toEqual('ls -l');
  });

  it('should strip zsh -c without quotes', () => {
    expect(stripShellWrapper('zsh -c ls -l')).toEqual('ls -l');
  });

  it.each([
    'cmd.exe /c "dir"',
    'cmd.exe /c dir /w',
    'powershell -Command "Get-ChildItem"',
    'powershell.exe -Command "Get-ChildItem"',
    'powershell.exe -NoProfile -Command "Get-ChildItem"',
    'pwsh -Command "Get-ChildItem"',
    'pwsh.exe -Command "Get-ChildItem"',
    'pwsh -NoProfile -Command "Get-ChildItem"',
    '  powershell.exe -Command "Get-ChildItem"  ',
    'POWERSHELL.EXE -Command "Get-ChildItem"',
  ])('should preserve non-bash wrapper: %s', (input) => {
    expect(stripShellWrapper(input)).toEqual(input.trim());
  });

  it('should not strip anything if no wrapper is present', () => {
    expect(stripShellWrapper('ls -l')).toEqual('ls -l');
  });
});

describe('getCommandName', () => {
  it('should preserve powershell wrapper as the command name', async () => {
    await expect(
      getCommandName('powershell.exe', ['-Command', '"Get-ChildItem"']),
    ).resolves.toEqual('powershell.exe');
  });
});

// 【補足】escapeShellArg: ユーザー入力などをシェル引数として安全に埋め込むためのエスケープ。
// シェルごとに規則が違う: bash は shell-quote ライブラリ、cmd は "..." で囲み " を "" に、
// PowerShell は '...' で囲み ' を '' に二重化する。エスケープ漏れはコマンドインジェクションにつながる。
describe('escapeShellArg', () => {
  describe('POSIX (bash)', () => {
    it('should use shell-quote for escaping', () => {
      mockQuote.mockReturnValueOnce("'escaped value'");
      const result = escapeShellArg('raw value', 'bash');
      expect(mockQuote).toHaveBeenCalledWith(['raw value']);
      expect(result).toBe("'escaped value'");
    });

    it('should handle empty strings', () => {
      const result = escapeShellArg('', 'bash');
      expect(result).toBe('');
      expect(mockQuote).not.toHaveBeenCalled();
    });
  });

  describe('Windows', () => {
    describe('when shell is cmd.exe', () => {
      it('should wrap simple arguments in double quotes', () => {
        const result = escapeShellArg('search term', 'cmd');
        expect(result).toBe('"search term"');
      });

      it('should escape internal double quotes by doubling them', () => {
        const result = escapeShellArg('He said "Hello"', 'cmd');
        expect(result).toBe('"He said ""Hello"""');
      });

      it('should handle empty strings', () => {
        const result = escapeShellArg('', 'cmd');
        expect(result).toBe('');
      });
    });

    describe('when shell is PowerShell', () => {
      it('should wrap simple arguments in single quotes', () => {
        const result = escapeShellArg('search term', 'powershell');
        expect(result).toBe("'search term'");
      });

      it('should escape internal single quotes by doubling them', () => {
        const result = escapeShellArg("It's a test", 'powershell');
        expect(result).toBe("'It''s a test'");
      });

      it('should handle double quotes without escaping them', () => {
        const result = escapeShellArg('He said "Hello"', 'powershell');
        expect(result).toBe('\'He said "Hello"\'');
      });

      it('should handle empty strings', () => {
        const result = escapeShellArg('', 'powershell');
        expect(result).toBe('');
      });
    });
  });
});

// 【補足】getShellConfiguration: シェルツールが子プロセスを起動するときの
// 実行ファイル・前置引数（-c など）・シェル種別を決める。
//   - Unix: PATH 上の bash の絶対パス。見つからなければ /bin/sh にフォールバックし警告を 1 回出す
//     （shell 種別は 'bash' のまま。コマンド解析は bash 文法で行うため）。
//   - Windows: 既定は powershell.exe。ComSpec が PowerShell/pwsh を指すときだけそれを使い、
//     cmd.exe を指していても無視して PowerShell を使う。
// 結果はキャッシュされるので、各テスト前に _resetShellResolutionCacheForTests() で消している。
describe('getShellConfiguration', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    _resetShellResolutionCacheForTests();
    mockStatSync.mockReset();
    mockAccessSync.mockReset();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describeUnixOnly('on Unix', () => {
    it('should return resolved bash path on Linux', () => {
      mockPlatform.mockReturnValue('linux');
      process.env['PATH'] = '/usr/bin:/bin';
      stubBashLookup(['/usr/bin/bash']);

      const config = getShellConfiguration();
      expect(config.executable).toBe('/usr/bin/bash');
      expect(config.argsPrefix).toEqual(['-c']);
      expect(config.shell).toBe('bash');
    });

    it('should return resolved bash path on macOS (darwin)', () => {
      mockPlatform.mockReturnValue('darwin');
      process.env['PATH'] = '/bin:/usr/bin';
      stubBashLookup(['/bin/bash']);

      const config = getShellConfiguration();
      expect(config.executable).toBe('/bin/bash');
      expect(config.argsPrefix).toEqual(['-c']);
      expect(config.shell).toBe('bash');
    });

    it('should fall back to /bin/sh when bash is not found on Unix', () => {
      mockPlatform.mockReturnValue('linux');
      process.env['PATH'] = '/usr/bin:/bin';
      mockStatSync.mockImplementation(() => {
        throw new Error('ENOENT');
      });

      const config = getShellConfiguration();
      expect(config.executable).toBe('/bin/sh');
      expect(config.argsPrefix).toEqual(['-c']);
      expect(config.shell).toBe('bash');
      expect(mockRunLogger.warn).toHaveBeenCalledTimes(1);
    });
  });

  describe('on Windows', () => {
    beforeEach(() => {
      mockPlatform.mockReturnValue('win32');
    });

    it('should return PowerShell configuration by default', () => {
      delete process.env['ComSpec'];
      const config = getShellConfiguration();
      expect(config.executable).toBe('powershell.exe');
      expect(config.argsPrefix).toEqual(['-NoProfile', '-Command']);
      expect(config.shell).toBe('powershell');
    });

    it('should ignore ComSpec when pointing to cmd.exe', () => {
      const cmdPath = 'C:\\WINDOWS\\system32\\cmd.exe';
      process.env['ComSpec'] = cmdPath;
      const config = getShellConfiguration();
      expect(config.executable).toBe('powershell.exe');
      expect(config.argsPrefix).toEqual(['-NoProfile', '-Command']);
      expect(config.shell).toBe('powershell');
    });

    it('should return PowerShell configuration if ComSpec points to powershell.exe', () => {
      const psPath =
        'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
      process.env['ComSpec'] = psPath;
      const config = getShellConfiguration();
      expect(config.executable).toBe(psPath);
      expect(config.argsPrefix).toEqual(['-NoProfile', '-Command']);
      expect(config.shell).toBe('powershell');
    });

    it('should return PowerShell configuration if ComSpec points to pwsh.exe', () => {
      const pwshPath = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
      process.env['ComSpec'] = pwshPath;
      const config = getShellConfiguration();
      expect(config.executable).toBe(pwshPath);
      expect(config.argsPrefix).toEqual(['-NoProfile', '-Command']);
      expect(config.shell).toBe('powershell');
    });

    it('should be case-insensitive when checking ComSpec', () => {
      process.env['ComSpec'] = 'C:\\Path\\To\\POWERSHELL.EXE';
      const config = getShellConfiguration();
      expect(config.executable).toBe('C:\\Path\\To\\POWERSHELL.EXE');
      expect(config.argsPrefix).toEqual(['-NoProfile', '-Command']);
      expect(config.shell).toBe('powershell');
    });
  });
});

// 【補足】resolveBashPath: PATH を先頭から走査し、最初に見つかった「実行可能な通常ファイル」の
// bash の絶対パスを返す。相対パスのエントリ（. など）は、カレントディレクトリに置かれた
// 偽の bash を拾う危険があるため必ずスキップする。結果はメモ化（初回のみ探索）される。
describeUnixOnly('resolveBashPath', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    _resetShellResolutionCacheForTests();
    mockStatSync.mockReset();
    mockAccessSync.mockReset();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('returns the absolute path of the first executable bash in PATH', () => {
    process.env['PATH'] = '/usr/local/bin:/usr/bin:/bin';
    stubBashLookup(['/usr/bin/bash']);

    expect(resolveBashPath()).toBe('/usr/bin/bash');
  });

  it('skips relative PATH entries', () => {
    process.env['PATH'] = '.:relative/bin:/usr/bin';
    stubBashLookup(['/usr/bin/bash']);

    expect(resolveBashPath()).toBe('/usr/bin/bash');
    // Relative entries must never be stat'd.
    // 相対パスのエントリは stat すら行ってはならない。
    expect(mockStatSync).not.toHaveBeenCalledWith('bash');
    expect(mockStatSync).not.toHaveBeenCalledWith('relative/bin/bash');
  });

  it('skips candidates that are not regular files', () => {
    process.env['PATH'] = '/opt/bin:/usr/bin';
    mockStatSync.mockImplementation((p: string) => {
      if (p === '/opt/bin/bash') return { isFile: () => false };
      if (p === '/usr/bin/bash') return { isFile: () => true };
      throw new Error('ENOENT');
    });
    mockAccessSync.mockReturnValue(undefined);

    expect(resolveBashPath()).toBe('/usr/bin/bash');
  });

  it('skips candidates that are not executable by the current user', () => {
    process.env['PATH'] = '/opt/bin:/usr/bin';
    mockStatSync.mockImplementation((p: string) =>
      p === '/opt/bin/bash' || p === '/usr/bin/bash'
        ? { isFile: () => true }
        : (() => {
            throw new Error('ENOENT');
          })(),
    );
    mockAccessSync.mockImplementation((p: string) => {
      if (p === '/opt/bin/bash') throw new Error('EACCES');
    });

    expect(resolveBashPath()).toBe('/usr/bin/bash');
  });

  it('returns null when bash is not found in PATH', () => {
    process.env['PATH'] = '/usr/bin:/bin';
    mockStatSync.mockImplementation(() => {
      throw new Error('ENOENT');
    });

    expect(resolveBashPath()).toBeNull();
  });

  it('memoizes the result across calls', () => {
    process.env['PATH'] = '/usr/bin';
    stubBashLookup(['/usr/bin/bash']);

    expect(resolveBashPath()).toBe('/usr/bin/bash');
    const callsAfterFirst = mockStatSync.mock.calls.length;
    expect(resolveBashPath()).toBe('/usr/bin/bash');
    expect(mockStatSync.mock.calls.length).toBe(callsAfterFirst);
  });
});

// 【補足】resolveUnixCommandShell: bash があればそのパス、無ければ /bin/sh を返す。
// 警告ログは何度呼ばれても 1 回だけ（ログの洪水を防ぐ）であることを確認する。
describeUnixOnly('resolveUnixCommandShell', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    _resetShellResolutionCacheForTests();
    mockStatSync.mockReset();
    mockAccessSync.mockReset();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('returns the resolved bash path when bash is available', () => {
    process.env['PATH'] = '/usr/bin';
    stubBashLookup(['/usr/bin/bash']);

    expect(resolveUnixCommandShell()).toBe('/usr/bin/bash');
    expect(mockRunLogger.warn).not.toHaveBeenCalled();
  });

  it('falls back to /bin/sh and warns exactly once when bash is missing', () => {
    process.env['PATH'] = '/usr/bin';
    mockStatSync.mockImplementation(() => {
      throw new Error('ENOENT');
    });

    expect(resolveUnixCommandShell()).toBe('/bin/sh');
    expect(resolveUnixCommandShell()).toBe('/bin/sh');
    expect(mockRunLogger.warn).toHaveBeenCalledTimes(1);
  });
});

// 【補足】Windows（PowerShell）での hasRedirection。PowerShell の AST 解析結果を信頼し、
// 解析に失敗した（JSON が壊れている）場合は正規表現による保守的な判定にフォールバックする。
// フォールバックは引用符内の '>' も検出してしまうが、見落とすより安全側に倒す設計。
describe('hasRedirection (PowerShell via mock)', () => {
  beforeEach(() => {
    mockPlatform.mockReturnValue('win32');
    process.env['ComSpec'] = 'powershell.exe';
  });

  it('should return true when PowerShell parser detects redirection', () => {
    mockPowerShellResult([{ name: 'echo', text: 'echo hello' }], true);
    expect(hasRedirection('echo hello > file.txt')).toBe(true);
  });

  it('should return false when PowerShell parser does not detect redirection', () => {
    mockPowerShellResult([{ name: 'echo', text: 'echo hello' }], false);
    expect(hasRedirection('echo hello')).toBe(false);
  });

  it('should return false when quoted redirection chars are used but not actual redirection', () => {
    mockPowerShellResult(
      [{ name: 'echo', text: 'echo "-> arrow"' }],
      false, // Parser says NO redirection （パーサーは「リダイレクトなし」と判定）
    );
    expect(hasRedirection('echo "-> arrow"')).toBe(false);
  });

  it('should fallback to regex if parsing fails (simulating safety)', () => {
    mockSpawnSync.mockReturnValue({
      stdout: Buffer.from('invalid json'),
      status: 0,
    });
    // Fallback regex sees '>' in arrow
    // フォールバックの正規表現は矢印 "->" の '>' をリダイレクトとみなす
    expect(hasRedirection('echo "-> arrow"')).toBe(true);
  });
});

// 【補足】resolveExecutable: コマンド名を PATH から探して実行可能ファイルの絶対パスを返す
// （Unix の `which` 相当）。絶対パスならその存在と実行権限（access の第 2 引数 1 = X_OK）だけを
// 確認し、Windows では .exe などの拡張子を補って探す。見つからなければ undefined。
describe('resolveExecutable', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    mockAccess.mockReset();
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('should return the absolute path if it exists and is executable', async () => {
    const absPath = path.resolve('/usr/bin/git');
    mockAccess.mockResolvedValue(undefined); // success （成功）
    expect(await resolveExecutable(absPath)).toBe(absPath);
    expect(mockAccess).toHaveBeenCalledWith(absPath, 1);
  });

  it('should return undefined for absolute path if it does not exist', async () => {
    const absPath = path.resolve('/usr/bin/nonexistent');
    mockAccess.mockRejectedValue(new Error('ENOENT'));
    expect(await resolveExecutable(absPath)).toBeUndefined();
  });

  it('should resolve executable in PATH', async () => {
    const binDir = path.resolve('/bin');
    const usrBinDir = path.resolve('/usr/bin');
    process.env['PATH'] = `${binDir}${path.delimiter}${usrBinDir}`;
    mockPlatform.mockReturnValue('linux');

    const targetPath = path.join(usrBinDir, 'ls');
    mockAccess.mockImplementation(async (p: string) => {
      if (p === targetPath) return undefined;
      throw new Error('ENOENT');
    });

    expect(await resolveExecutable('ls')).toBe(targetPath);
  });

  it('should try extensions on Windows', async () => {
    const sys32 = path.resolve('C:\\Windows\\System32');
    process.env['PATH'] = sys32;
    mockPlatform.mockReturnValue('win32');
    mockAccess.mockImplementation(async (p: string) => {
      // Use includes because on Windows path separators might differ
      // Windows ではパス区切り文字が異なりうるため、完全一致ではなく includes で判定する
      if (p.includes('cmd.exe')) return undefined;
      throw new Error('ENOENT');
    });

    expect(await resolveExecutable('cmd')).toContain('cmd.exe');
  });

  it('should return undefined if not found in PATH', async () => {
    process.env['PATH'] = path.resolve('/bin');
    mockPlatform.mockReturnValue('linux');
    mockAccess.mockRejectedValue(new Error('ENOENT'));

    expect(await resolveExecutable('unknown')).toBeUndefined();
  });
});
