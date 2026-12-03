/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 開発用ランチャー scripts/dev.js（`npm run dev` で起動）の単体テスト。
// dev.js は tsx を使って packages/cli/index.ts を TypeScript のまま子プロセスで起動し、
// さらに Node のカスタムローダー（loader.mjs）を一時ディレクトリに生成して、
// `@qwen-code/qwen-code-core` の import を dist/ ではなく packages/core/src の .ts へ振り向ける。
// テストでは child_process / fs / os をモックし、実際にプロセスを起動せずに
// 「どのコマンド・引数・オプションで spawn したか」「生成したローダーの解決結果」を検証する。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 【補足】vi.hoisted() は、vi.mock() のファクトリ（ファイル先頭へ巻き上げられて先に実行される）から
// 参照できるよう、モック関数自体も巻き上げて先に作るための仕組み。通常の const だと未初期化で参照エラーになる。
const {
  spawnMock,
  execSyncMock,
  platformMock,
  existsSyncMock,
  readFileSyncMock,
  writeFileSyncMock,
  copyBrowserUseAssetsMock,
} = vi.hoisted(() => ({
  spawnMock: vi.fn(() => ({ on: vi.fn() })),
  execSyncMock: vi.fn(),
  platformMock: vi.fn(() => 'darwin'),
  existsSyncMock: vi.fn(() => false),
  readFileSyncMock: vi.fn(() => JSON.stringify({ version: '0.0.0-test' })),
  writeFileSyncMock: vi.fn(),
  copyBrowserUseAssetsMock: vi.fn(),
}));

vi.mock('../copy-browser-use-assets.js', () => ({
  copyBrowserUseAssets: copyBrowserUseAssetsMock,
}));

vi.mock('node:child_process', () => ({
  spawn: spawnMock,
  execSync: execSyncMock,
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    platform: platformMock,
    tmpdir: vi.fn(() => '/tmp'),
  };
});

// 【補足】node:fs は丸ごと差し替える。dev.js が一時ディレクトリにローダーを書き込む処理（writeFileSync）を
// 捕まえ、その中身を後のテストで実際に import して検証するため。
vi.mock('node:fs', () => ({
  writeFileSync: writeFileSyncMock,
  mkdtempSync: vi.fn(() => '/tmp/qwen-dev-test'),
  rmSync: vi.fn(),
  existsSync: existsSyncMock,
  symlinkSync: vi.fn(),
  mkdirSync: vi.fn(),
  readFileSync: readFileSyncMock,
  readdirSync: vi.fn(() => []),
}));

// 【補足】Windows 形式のパス区切り（\）を / に揃え、OS に依存せず比較できるようにする。
const normalizePath = (path) => String(path).replaceAll('\\', '/');

describe('scripts/dev.js launcher', () => {
  const originalArgv = process.argv;
  const execPathDescriptor = Object.getOwnPropertyDescriptor(
    process,
    'execPath',
  );

  // 【補足】dev.js は import された瞬間に処理を実行するスクリプトなので、各テストでモジュールキャッシュを
  // リセットし、`../dev.js?xxx` のようにクエリ文字列を変えて毎回新しいモジュールとして読み込ませている。
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.argv = ['node', 'scripts/dev.js'];
  });

  afterEach(() => {
    process.argv = originalArgv;
    if (execPathDescriptor) {
      Object.defineProperty(process, 'execPath', execPathDescriptor);
    }
  });

  // 【補足】Windows で tsx の cli.mjs が見つかる場合は、shell を介さず node.exe で直接起動することを確認する。
  // shell: true だとパスの空白（C:\Program Files など）や引数のクォートで問題が起きやすいため。
  it('spawns Node without a shell on Windows when local tsx cli.mjs exists', async () => {
    platformMock.mockReturnValue('win32');
    existsSyncMock.mockImplementation((filePath) =>
      normalizePath(filePath).endsWith('node_modules/tsx/dist/cli.mjs'),
    );
    Object.defineProperty(process, 'execPath', {
      configurable: true,
      value: 'C:\\Program Files\\nodejs\\node.exe',
    });
    process.argv = ['node', 'scripts/dev.js', '--help'];

    await import('../dev.js?direct-node');

    const [command, args, options] = spawnMock.mock.calls[0];
    expect(command).toBe('C:\\Program Files\\nodejs\\node.exe');
    expect(args.map(normalizePath)).toEqual([
      expect.stringContaining('node_modules/tsx/dist/cli.mjs'),
      '--tsconfig',
      expect.stringContaining('packages/cli/tsconfig.json'),
      expect.stringContaining('packages/cli/index.ts'),
      '--help',
    ]);
    expect(options).toEqual(expect.objectContaining({ shell: false }));
  });

  // 【補足】--version / --help / -p（非対話実行）では、ビルドや廃止済みスキルアセットのコピーをせずに
  // そのまま CLI を起動する（起動を速くするため）ことを確認する。it.each は同じテストを引数違いで繰り返す。
  it.each(['--version', '--help', '-p'])(
    'launches %s without building or staging retired skill assets',
    async (flag) => {
      process.argv = ['node', 'scripts/dev.js', flag];

      await import('../dev.js?browser-use');

      expect(execSyncMock).not.toHaveBeenCalled();
      expect(copyBrowserUseAssetsMock).not.toHaveBeenCalled();
      expect(spawnMock).toHaveBeenCalledOnce();
      expect(spawnMock.mock.calls[0][1]).toContain(flag);
    },
  );

  // 【補足】cli.mjs が無く tsx.cmd しか無い場合は、.cmd の実行に shell が必要なので shell: true にフォールバックする。
  it('keeps shell fallback for Windows tsx.cmd resolution', async () => {
    platformMock.mockReturnValue('win32');
    existsSyncMock.mockImplementation((filePath) =>
      normalizePath(filePath).endsWith('node_modules/.bin/tsx.cmd'),
    );

    await import('../dev.js?cmd-fallback');

    const [command, args, options] = spawnMock.mock.calls[0];
    expect(normalizePath(command)).toContain('tsx.cmd');
    expect(args.map(normalizePath)).toEqual([
      '--tsconfig',
      expect.stringContaining('packages/cli/tsconfig.json'),
      expect.stringContaining('packages/cli/index.ts'),
    ]);
    expect(options).toEqual(expect.objectContaining({ shell: true }));
  });

  it('re-raises a child signal instead of exiting 0 — close(null, SIGKILL) is not success', async () => {
    // `code ?? 0` read a signal-killed child as green. This launcher is a
    // QWEN_CODE_CLI entry now: an OOM-killed review gate command must not come
    // back as a passing exit.
    // `code ?? 0` は、シグナルで殺された子プロセス（code が null）を成功扱いしていた。
    // このランチャーは今や QWEN_CODE_CLI のエントリとしても使われるため、OOM で殺された
    // レビューゲートのコマンドが「成功の終了」として返ってきてはならない。
    // 【補足】そこで子プロセスの close(null, 'SIGKILL') を受けたら、自分自身に同じシグナルを送り直す
    // （process.kill(process.pid, 'SIGKILL')）ことを、process.exit / process.kill をスパイして確認する。
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      await import('../dev.js?signal-close');
      const child = spawnMock.mock.results[0].value;
      const close = child.on.mock.calls.find(([ev]) => ev === 'close')[1];
      close(null, 'SIGKILL');
      expect(killSpy).toHaveBeenCalledWith(process.pid, 'SIGKILL');
      expect(exitSpy).not.toHaveBeenCalledWith(0);
    } finally {
      exitSpy.mockRestore();
      killSpy.mockRestore();
    }
  });

  it('stamps QWEN_CODE_CLI with its own path, overriding an inherited one', async () => {
    // A dev CLI started from inside another qwen session's shell inherits that
    // session's QWEN_CODE_CLI. Honouring it points every `qwen …` subprocess of
    // THIS session at the OUTER session's build — the exact version skew the
    // variable exists to prevent, one level up and silent. Each entry stamps
    // itself; nested sessions each call their own build.
    // 別の qwen セッションのシェル内から起動された開発版 CLI は、そのセッションの QWEN_CODE_CLI を継承する。
    // それを尊重すると、このセッションのすべての `qwen …` サブプロセスが外側のセッションのビルドを指してしまう。
    // これはまさにこの変数が防ぐためにあるバージョンのずれ（version skew）が、1 段上で静かに起きる状態である。
    // 各エントリは自分自身のパスを刻み込み、入れ子のセッションはそれぞれ自分のビルドを呼ぶ。
    const inherited = process.env.QWEN_CODE_CLI;
    process.env.QWEN_CODE_CLI = '/somewhere/else/entirely/qwen';
    try {
      await import('../dev.js?stamps-own-cli');

      const [, , options] = spawnMock.mock.calls[0];
      expect(normalizePath(options.env.QWEN_CODE_CLI)).toMatch(
        /scripts\/dev\.js$/,
      );
    } finally {
      if (inherited === undefined) delete process.env.QWEN_CODE_CLI;
      else process.env.QWEN_CODE_CLI = inherited;
    }
  });

  // 【補足】QWEN_CODE_CLI として直接実行されるため、dev.js に実行権限（X_OK）が付いていることを実ファイルで確認する。
  // vi.importActual でモックしていない本物の node:fs を取得している。
  it.skipIf(process.platform === 'win32')(
    'keeps the dev entry executable for QWEN_CODE_CLI subprocesses',
    async () => {
      const fs = await vi.importActual('node:fs');
      expect(() =>
        fs.accessSync(new URL('../dev.js', import.meta.url), fs.constants.X_OK),
      ).not.toThrow();
    },
  );

  it('resolves core subpaths to packages/core/src, not the exports map dist', async () => {
    // Intercepting only the package root leaves a named subpath to Node's
    // `exports` map, which resolves into packages/core/dist while the root
    // loads packages/core/src — one dev process holding two instances of the
    // same module. Config binds the debug session on the src copy, so the dist
    // copy's REMOTE_INPUT logger reads an empty session and every
    // debugLogger(...) call in RemoteInputWatcher silently no-ops.
    // パッケージのルートだけを横取りすると、名前付きサブパス（例: .../debugLogger）は Node の
    // `exports` マップに任され packages/core/dist に解決される。一方ルートは packages/core/src を読むため、
    // 1 つの開発プロセスが同じモジュールのインスタンスを 2 つ持つことになる。Config はデバッグセッションを
    // src 側のコピーに結び付けるので、dist 側コピーの REMOTE_INPUT ロガーは空のセッションを読み、
    // RemoteInputWatcher の debugLogger(...) 呼び出しがすべて黙って何もしなくなる。
    // 【補足】Java でいえば同じクラスが別のクラスローダーから 2 回読み込まれ、static 状態が共有されない問題に近い。
    const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
    const coreDir = join(repoRoot, 'packages', 'core');
    const corePackageJson = await readFile(
      join(coreDir, 'package.json'),
      'utf-8',
    );
    const existsOnDisk = async (p) => {
      try {
        await stat(p);
        return true;
      } catch {
        return false;
      }
    };

    // Ground truth independent of the implementation's derivation rule.
    // 実装側の導出ルールに依存しない「正解」の対応表（import 指定子 → 期待するソースファイル）。
    const expectedSources = {
      '@qwen-code/qwen-code-core': 'packages/core/index.ts',
      '@qwen-code/qwen-code-core/debugLogger':
        'packages/core/src/utils/debugLogger.ts',
      '@qwen-code/qwen-code-core/storage':
        'packages/core/src/config/storage.ts',
      '@qwen-code/qwen-code-core/atomicFileWrite':
        'packages/core/src/utils/atomicFileWrite.ts',
      '@qwen-code/qwen-code-core/utils/debugLogger.js':
        'packages/core/src/utils/debugLogger.ts',
    };

    // Every named subpath the exports map publishes, so the interception
    // cannot silently fall behind as subpaths are added.
    // exports マップが公開している名前付きサブパスをすべて集める。サブパスが追加されたときに
    // 横取り処理が気付かれないまま取り残されないようにするため。
    // 【補足】exports の各エントリの import 条件（./dist/xxx.js）から対応する .ts ソースのパスを求め、
    // 実在するものだけを対象にしている。
    const namedSubpaths = [];
    for (const [subpath, conditions] of Object.entries(
      JSON.parse(corePackageJson).exports ?? {},
    )) {
      const distEntry = conditions?.import;
      if (subpath === '.' || typeof distEntry !== 'string') continue;
      if (!distEntry.startsWith('./dist/')) continue;
      const sourcePath = join(
        coreDir,
        distEntry.slice('./dist/'.length).replace(/\.js$/, '.ts'),
      );
      if (await existsOnDisk(sourcePath)) {
        namedSubpaths.push(`@qwen-code/qwen-code-core/${subpath.slice(2)}`);
      }
    }
    expect(namedSubpaths.length).toBeGreaterThan(0);

    const defaultRead = readFileSyncMock.getMockImplementation();
    const defaultExists = existsSyncMock.getMockImplementation();
    try {
      readFileSyncMock.mockImplementation((filePath, ...rest) =>
        normalizePath(filePath).endsWith('packages/core/package.json')
          ? corePackageJson
          : defaultRead(filePath, ...rest),
      );
      // The launcher only probes the source files it is about to map, so answer
      // from the real tree: a mapping whose source is missing must be dropped
      // rather than emitted.
      // ランチャーはこれから対応付けるソースファイルの存在だけを確認するので、実際のファイルツリーに基づいて答える:
      // ソースが存在しない対応付けは出力せずに捨てられなければならない。
      existsSyncMock.mockImplementation((filePath) => {
        const normalized = normalizePath(filePath);
        return (
          normalized.includes('/packages/core/') &&
          (Object.values(expectedSources).some((s) => normalized.endsWith(s)) ||
            namedSubpaths.some((specifier) => {
              const sub = specifier.slice('@qwen-code/qwen-code-core/'.length);
              const distEntry =
                JSON.parse(corePackageJson).exports[`./${sub}`]?.import;
              return normalized.endsWith(
                distEntry.slice('./dist/'.length).replace(/\.js$/, '.ts'),
              );
            }))
        );
      });

      await import('../dev.js?subpath-source-map');

      const loaderCall = writeFileSyncMock.mock.calls.find(([filePath]) =>
        normalizePath(filePath).endsWith('loader.mjs'),
      );
      expect(loaderCall).toBeDefined();
      // Execute the hook the launcher actually generates instead of asserting
      // on its source text.
      // ソースの文字列にアサーションするのではなく、ランチャーが実際に生成したフック（resolve 関数）を実行する。
      // 【補足】生成された loader.mjs の中身を base64 の data: URL にして動的 import している。
      // nextResolve は「Node 標準の解決に回った」ことを示すダミー（url が fallthrough: で始まる）。
      const loader = await import(
        `data:text/javascript;base64,${Buffer.from(loaderCall[1]).toString('base64')}`
      );
      const nextResolve = (specifier) => ({
        url: `fallthrough:${specifier}`,
        format: 'module',
        shortCircuit: false,
      });

      for (const [specifier, expected] of Object.entries(expectedSources)) {
        const resolved = loader.resolve(specifier, {}, nextResolve);
        expect(resolved.shortCircuit, specifier).toBe(true);
        const resolvedPath = normalizePath(fileURLToPath(resolved.url));
        expect(resolvedPath, specifier).toContain(expected);
        expect(resolvedPath, specifier).not.toContain('/dist/');
      }

      // Completeness: no published named subpath may fall through to Node,
      // which is the lane that reaches dist.
      // 網羅性: 公開されている名前付きサブパスのどれも Node 側（＝ dist に行き着く経路）に流れてはならない。
      for (const specifier of namedSubpaths) {
        const resolved = loader.resolve(specifier, {}, nextResolve);
        expect(resolved.shortCircuit, specifier).toBe(true);
        expect(resolved.url, specifier).not.toContain('fallthrough:');
        expect(normalizePath(fileURLToPath(resolved.url)), specifier).toContain(
          '/packages/core/src/',
        );
      }

      // Unrelated specifiers still reach Node's resolver.
      // 無関係な指定子（node:fs など）は従来どおり Node のリゾルバーに渡される。
      expect(loader.resolve('node:fs', {}, nextResolve).url).toBe(
        'fallthrough:node:fs',
      );
    } finally {
      readFileSyncMock.mockImplementation(defaultRead);
      existsSyncMock.mockImplementation(defaultExists);
    }
  });
});
