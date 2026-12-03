/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: shellAstParser.ts（tree-sitter でシェルコマンドを構文解析し、読み取り専用か
// 書き込みを伴うかを判定するモジュール）の「遅延読み込み（lazy loading）」とエラー時の振る舞いを検証する。
// tree-sitter は WASM（WebAssembly）バイナリを使うため読み込みが重く、CLI 起動を遅くしないよう
// 初回使用時に動的 import する設計になっている。ここでは次を確認する:
// - web-tree-sitter が最初の利用時まで読み込まれず、同時に呼ばれても初期化が 1 回で済むこと
// - 初期化やパースの失敗が「恒久的な失敗」として記録され、正規表現ベースの旧判定にフォールバックすること
// - パース結果の Tree（WASM 側のメモリ）が必ず 1 回だけ解放されること
// - esbuild でバンドルした成果物でも WASM が別チャンクに分離され、実際にパースできること
// 判定結果は packages/core/src/permissions/permission-manager.ts や tools/shell.ts で
// シェルコマンドの自動許可判定に使われるため、ここが壊れると権限確認の挙動が変わる。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { build, type Metafile, type Plugin } from 'esbuild';
import { afterEach, describe, expect, it, vi } from 'vitest';
// Keep Vite's one-time transform outside the individual test timeout.
// （訳）Vite による初回のモジュール変換（transform）を、個々のテストのタイムアウト計測の外で済ませておく。
import './shellAstParser.js';

// 【補足】shellAstParser はモジュールスコープにシングルトン（parserInstance 等）を持つため、
// テストごとに vi.resetModules() でモジュールキャッシュを破棄し、新しい状態で import し直す。
vi.resetModules();

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const tempDirs: string[] = [];

// 【補足】各テスト後にスパイ・doMock を戻し、モジュールキャッシュを破棄し、作成した一時ディレクトリを削除する。
// splice(0) は配列の全要素を取り出しつつ配列自体を空にする書き方。
afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('web-tree-sitter');
  vi.resetModules();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 【補足】.wasm ファイルの読み込みだけを 1 バイトのダミー Buffer に差し替え、それ以外は本物の readFileSync に委ねる。
// web-tree-sitter 自体もモックするので WASM の中身は使われないが、ファイル読み込みは発生するためその部分を軽くする。
// process.getBuiltinModule('fs') は ESM の import 結果ではなく Node 本体の fs オブジェクトを取得する API で、
// 実装側の読み込みにもスパイが効くようにしている。
function mockWasmReads(): void {
  const nativeFs = process.getBuiltinModule('fs');
  const readFile = nativeFs.readFileSync;
  vi.spyOn(nativeFs, 'readFileSync').mockImplementation(((
    ...args: Parameters<typeof readFile>
  ) =>
    String(args[0]).endsWith('.wasm')
      ? Buffer.from([0])
      : Reflect.apply(readFile, nativeFs, args)) as typeof readFile);
}

// 【補足】esbuild プラグイン: `xxx.wasm?binary` 形式の import を解決し、WASM ファイルを
// バイナリ（Uint8Array）として埋め込むチャンクにする。本番のビルド（scripts の esbuild 設定）と同様の扱いを
// テスト用に再現するためのもの。
// - onResolve: `?binary` を取り除いて node_modules 内の実ファイルパスに解決する
// - onLoad: そのファイルを読み込み、loader: 'binary' でバンドルに含める
function wasmBinaryPlugin(): Plugin {
  return {
    name: 'wasm-binary-test',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /\.wasm\?binary$/ }, (args) => {
        const specifier = args.path.replace(/\?binary$/, '');
        const localRequire = createRequire(
          path.resolve(args.resolveDir || repoRoot, '_dummy_.js'),
        );
        return {
          path: localRequire.resolve(specifier),
          namespace: 'wasm-binary',
        };
      });
      pluginBuild.onLoad(
        { filter: /.*/, namespace: 'wasm-binary' },
        (args) => ({
          contents: readFileSync(args.path),
          loader: 'binary',
        }),
      );
    },
  };
}

// 【補足】esbuild の metafile（出力ファイル間の依存関係情報）から、entry から「静的 import だけ」で
// 到達できる出力ファイルの集合（閉包）を求める。動的 import（dynamic-import）は辿らない。
// これにより「起動時に必ず読み込まれるファイル」が分かる。深さ優先探索を pending スタックで行っている。
function staticClosure(metafile: Metafile, entry: string): Set<string> {
  const closure = new Set<string>();
  const pending = [entry];
  while (pending.length > 0) {
    const outputPath = pending.pop()!;
    if (closure.has(outputPath)) continue;
    const output = metafile.outputs[outputPath];
    if (!output) throw new Error(`Missing metafile output: ${outputPath}`);
    closure.add(outputPath);
    for (const imported of output.imports) {
      if (!imported.external && imported.kind !== 'dynamic-import') {
        pending.push(imported.path);
      }
    }
  }
  return closure;
}

// 【補足】指定した入力ファイル（例: tree-sitter.wasm）を含む出力チャンクが存在し、かつそのどれもが
// 静的閉包に含まれない（＝動的 import でしか読み込まれない）ことを確認する。遅延読み込みが保たれている証拠になる。
function expectDeferredInput(
  metafile: Metafile,
  closure: Set<string>,
  inputFragment: string,
): void {
  const owningOutputs = Object.entries(metafile.outputs).filter(([, output]) =>
    Object.keys(output.inputs).some((input) =>
      input.replaceAll('\\', '/').includes(inputFragment),
    ),
  );
  expect(owningOutputs.length).toBeGreaterThan(0);
  expect(owningOutputs.every(([outputPath]) => !closure.has(outputPath))).toBe(
    true,
  );
}

describe('shellAstParser lazy runtime', () => {
  // 【補足】1. import しただけでは web-tree-sitter が読み込まれないこと（runtimeLoaded 未呼び出し）、
  // 2. initParser() を同時に 2 回呼んでも、ランタイム読み込み・init・言語ロード・Parser 生成がそれぞれ 1 回だけ
  // であること（初期化中の Promise を共有して二重初期化を防ぐ仕組み）を確認する。
  it('loads web-tree-sitter on first use and deduplicates initialization', async () => {
    mockWasmReads();
    const runtimeLoaded = vi.fn();
    const init = vi.fn(async () => undefined);
    const constructed = vi.fn();
    const loadLanguage = vi.fn(async () => ({}));

    class ParserMock {
      static init = init;
      static Language = { load: loadLanguage };

      constructor() {
        constructed();
      }

      setLanguage = vi.fn();
    }

    // 【補足】vi.doMock は vi.mock と違い巻き上げ（hoisting）されないので、この後の動的 import にだけ効く。
    // ファクトリが実行された＝モジュールが読み込まれた、として runtimeLoaded で記録する。
    vi.doMock('web-tree-sitter', () => {
      runtimeLoaded();
      return { default: ParserMock };
    });

    const parser = await import('./shellAstParser.js');
    expect(runtimeLoaded).not.toHaveBeenCalled();
    const first = parser.initParser();
    const second = parser.initParser();
    await Promise.all([first, second]);
    expect(runtimeLoaded).toHaveBeenCalledTimes(1);
    expect(init).toHaveBeenCalledTimes(1);
    expect(loadLanguage).toHaveBeenCalledTimes(1);
    expect(constructed).toHaveBeenCalledTimes(1);
  });

  // 【補足】bash 言語の WASM ロードに失敗した場合、その失敗が「ラッチ（一度立ったら戻らない状態）」として記録される。
  // - classifyShellCommandSafety は 'unknown' を返す
  // - isShellCommandReadOnlyAST は正規表現版の旧判定にフォールバックし、git status は true、rm は false
  // - 以後の initParser() は再試行せずすぐ例外を投げ、言語ロードは 1 回しか試みられない
  // 再試行を繰り返すとエージェントがハングしうるため、この挙動が重要。
  it('latches a language load failure', async () => {
    mockWasmReads();
    const languageLoads = vi.fn(async () => {
      throw new Error('bash language unavailable');
    });

    class ParserMock {
      static init = vi.fn(async () => undefined);
      static Language = { load: languageLoads };

      setLanguage = vi.fn();
    }

    vi.doMock('web-tree-sitter', () => ({ default: ParserMock }));
    const parser = await import('./shellAstParser.js');

    expect(await parser.classifyShellCommandSafety('git status')).toBe(
      'unknown',
    );
    expect(await parser.isShellCommandReadOnlyAST('git status')).toBe(true);
    expect(await parser.isShellCommandReadOnlyAST('rm -rf temp')).toBe(false);
    await expect(parser.initParser()).rejects.toThrow(
      'tree-sitter WASM failed to initialise',
    );
    expect(languageLoads).toHaveBeenCalledTimes(1);
  });

  // 【補足】パース中に例外が出たときの復旧処理を検証する（parseShellCommand の実装）:
  // 1. 1 回目の parse 失敗 → 壊れた可能性のあるパーサーを delete し、新しい Parser を生成して差し替え（成功）
  // 2. 2 回目の parse 失敗 → 再び差し替えを試みるが setLanguage が例外 → 恒久的失敗としてラッチ
  // 結果として init 1 回、parse 2 回、Parser 生成 3 回（初回 + 差し替え 2 回）、setLanguage 3 回、
  // delete 3 回（失敗したパーサー 2 つ + 設定できなかった差し替え 1 つ）になる。
  // 外部から見た結果（'unknown' / 旧判定による true）は言語ロード失敗時と同じ＝フォールバックが変わらないこと。
  it('maps parser runtime exceptions without changing the legacy fallback', async () => {
    mockWasmReads();
    const init = vi.fn(async () => undefined);
    const deleteParser = vi.fn();
    const parse = vi.fn(() => {
      throw new Error('parser runtime failure');
    });
    // 【補足】setLanguage は 1・2 回目は成功、3 回目（2 回目の差し替え時）だけ例外を投げるよう設定している。
    const setLanguage = vi
      .fn()
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        throw new Error('cannot configure replacement');
      });
    const constructed = vi.fn();

    class ParserMock {
      static init = init;
      static Language = { load: vi.fn(async () => ({})) };

      constructor() {
        constructed();
      }

      delete = deleteParser;
      parse = parse;
      setLanguage = setLanguage;
    }

    vi.doMock('web-tree-sitter', () => ({ default: ParserMock }));
    const parser = await import('./shellAstParser.js');

    expect(await parser.classifyShellCommandSafety('git status')).toBe(
      'unknown',
    );
    expect(await parser.isShellCommandReadOnlyAST('git status')).toBe(true);
    await expect(parser.initParser()).rejects.toThrow(
      'tree-sitter WASM failed to initialise',
    );
    expect(init).toHaveBeenCalledTimes(1);
    expect(parse).toHaveBeenCalledTimes(2);
    expect(constructed).toHaveBeenCalledTimes(3);
    expect(setLanguage).toHaveBeenCalledTimes(3);
    expect(deleteParser).toHaveBeenCalledTimes(3);
  });

  // 【補足】パース結果の Tree は WASM 側のメモリを使うため delete() で明示的に解放する必要がある。
  // 正常な Tree の場合も、rootNode 参照が例外を投げる場合も、delete がちょうど 1 回ずつ（合計 2 回）呼ばれることを確認する。
  // 解放漏れはメモリリーク、二重解放は WASM のクラッシュにつながる。
  it('releases each parsed tree exactly once', async () => {
    mockWasmReads();
    const deleteTree = vi.fn();
    const parse = vi
      .fn()
      .mockReturnValueOnce({
        rootNode: { namedChildCount: 0, hasError: false, namedChildren: [] },
        delete: deleteTree,
      })
      .mockReturnValueOnce({
        // 【補足】getter で rootNode を参照した瞬間に例外を投げる Tree を作り、木の評価中の失敗を再現する。
        get rootNode() {
          throw new Error('tree evaluation failure');
        },
        delete: deleteTree,
      });

    class ParserMock {
      static init = vi.fn(async () => undefined);
      static Language = { load: vi.fn(async () => ({})) };

      parse = parse;
      setLanguage = vi.fn();
    }

    vi.doMock('web-tree-sitter', () => ({ default: ParserMock }));
    const parser = await import('./shellAstParser.js');

    expect(await parser.classifyShellCommandSafety('git status')).toBe(
      'unknown',
    );
    expect(await parser.classifyShellCommandSafety('git status')).toBe(
      'unknown',
    );
    expect(deleteTree).toHaveBeenCalledTimes(2);
  });

  // 【補足】本番に近い形で esbuild バンドルを作り、次を確認する統合寄りのテスト（実際の WASM を使用、タイムアウト 20 秒）:
  // 1. 一時ディレクトリに shellAstParser.ts を再 export する entry.ts を作る
  // 2. コード分割（splitting）有効で ESM バンドルを生成し、metafile を得る
  // 3. web-tree-sitter 本体・tree-sitter.wasm・bash 用 WASM が、静的閉包の外（動的チャンク）にあることを確認
  // 4. 生成物を import し、並行パース・読み取り専用判定・書き込み判定が正しく動くことを確認
  // 5. _resetParser() でシングルトンを破棄した後も再初期化してパースできることを確認
  it('keeps the packaged runtime deferred and parses from emitted chunks', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'qwen-shell-ast-parser-'));
    tempDirs.push(tempDir);
    const entryPath = path.join(tempDir, 'entry.ts');
    writeFileSync(
      entryPath,
      `export { _resetParser, classifyShellCommandSafety, isShellCommandReadOnlyAST, parseShellCommand } from ${JSON.stringify(
        path.join(repoRoot, 'packages/core/src/utils/shellAstParser.ts'),
      )};\n`,
    );

    const result = await build({
      absWorkingDir: tempDir,
      entryPoints: { entry: entryPath },
      bundle: true,
      outdir: 'dist',
      entryNames: '[name]',
      chunkNames: 'chunks/[name]-[hash]',
      splitting: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      metafile: true,
      // 【補足】本番ビルドと同じ shim と define（__dirname 等の置き換え）を使い、ESM 出力でも動くようにする。
      inject: [path.join(repoRoot, 'scripts/esbuild-shims.js')],
      define: {
        __dirname: '__qwen_dirname',
        __filename: '__qwen_filename',
        global: 'globalThis',
      },
      plugins: [wasmBinaryPlugin()],
      logLevel: 'silent',
    });
    // 【補足】出力ディレクトリを ESM として扱わせるため package.json に type: module を置く。
    writeFileSync(
      path.join(tempDir, 'dist/package.json'),
      JSON.stringify({ type: 'module' }),
    );

    const closure = staticClosure(result.metafile, 'dist/entry.js');
    for (const inputFragment of [
      'node_modules/web-tree-sitter/tree-sitter.js',
      'node_modules/web-tree-sitter/tree-sitter.wasm',
      'node_modules/tree-sitter-wasms/out/tree-sitter-bash.wasm',
    ]) {
      expectDeferredInput(result.metafile, closure, inputFragment);
    }

    // 【補足】クエリ文字列 `?test=時刻` を付けて import キャッシュを回避し、毎回新しいモジュールとして読み込む。
    // 戻り値は型情報が無いので、使う関数だけを持つ型に `as` でキャストしている。
    // 下の `/* @vite-ignore */` は「この動的 import のパスを Vite に解析させない」という指示コメント
    // （実行時に決まるパスなので警告を抑止する）。指示として機能するため中身は変更しない。
    const packagedParser = (await import(
      /* @vite-ignore */ `${
        pathToFileURL(path.join(tempDir, 'dist/entry.js')).href
      }?test=${Date.now()}`
    )) as {
      _resetParser(): void;
      classifyShellCommandSafety(
        command: string,
      ): Promise<'read-only' | 'write' | 'unknown'>;
      isShellCommandReadOnlyAST(command: string): Promise<boolean>;
      parseShellCommand(command: string): Promise<{
        rootNode: { type: string };
        delete(): void;
      }>;
    };
    const [treeA, treeB] = await Promise.all([
      packagedParser.parseShellCommand('git status --short'),
      packagedParser.parseShellCommand('echo ready | grep ready'),
    ]);
    expect(treeA.rootNode.type).toBe('program');
    expect(treeB.rootNode.type).toBe('program');
    treeA.delete();
    treeB.delete();
    expect(await packagedParser.isShellCommandReadOnlyAST('git status')).toBe(
      true,
    );
    expect(await packagedParser.isShellCommandReadOnlyAST('rm -rf temp')).toBe(
      false,
    );
    expect(await packagedParser.classifyShellCommandSafety('rm -rf temp')).toBe(
      'write',
    );
    // 【補足】case 文の中の rm のような複雑な構文を一度判定させても、パーサーの状態が壊れず
    // 次の git status を正しく 'read-only' と判定できることを確認する。
    await packagedParser.classifyShellCommandSafety(
      'case x in x) rm target;; esac',
    );
    expect(await packagedParser.classifyShellCommandSafety('git status')).toBe(
      'read-only',
    );

    packagedParser._resetParser();
    const recoveredTree = await packagedParser.parseShellCommand('pwd');
    expect(recoveredTree.rootNode.type).toBe('program');
    recoveredTree.delete();
  }, 20_000);
});
