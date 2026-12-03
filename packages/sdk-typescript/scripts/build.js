/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// TypeScript SDK（npm パッケージ @qwen-code/sdk）のビルドスクリプト。package.json の build スクリプトから
// `node scripts/build.js` として実行される。処理の流れ:
//   1. dist/ を作り直し、tsc で型チェックと .d.ts 生成、dts-bundle-generator で型定義を 1 ファイルに束ねる。
//   2. esbuild で各エントリーポイント（サブパス）を ESM/CJS、Node/ブラウザ向けにバンドルする:
//      ルート（Node 用 SDK 本体）、daemon（ブラウザ兼用のデーモンクライアント）、daemon/ui、
//      daemon/transports、daemon/transcript、peer、serve-bridge の CLI 実行ファイル。
//   3. 各バンドルに「サイズ上限」「Node 組み込みモジュールを含まない（ブラウザで動く）」等の検査をかけ、
//      違反したらビルドを失敗させる（agent-web などブラウザ利用者のバンドル肥大・破損を防ぐため）。
//   4. リポジトリ直下の LICENSE を dist にコピーする。
// ESM なのでトップレベル await が使え、各 esbuild.build() を順番に実行している。
import { execFileSync, execSync } from 'node:child_process';
import {
  rmSync,
  mkdirSync,
  existsSync,
  cpSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { serveBridgeBinBuildOptions } from './serve-bridge-bin-build-options.js';
import {
  assertPeerBundle,
  assertPeerDeclarations,
} from './peer-build-assertions.js';

// 【補足】ESM には CommonJS の __filename / __dirname が無いため、import.meta.url から自前で求める定番の書き方。
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = join(__dirname, '..');
// Report unexpected growth without blocking normal additions to the public API.
// 予期しないサイズ増加は警告で知らせるが、公開 API への通常の追加でビルドを止めはしない。
// 【補足】daemon のブラウザ用バンドル（dist/daemon/index.js）の警告しきい値（216 KiB）。超えても警告のみ。
const DAEMON_BROWSER_BUNDLE_WARNING_BYTES = 216 * 1024;
// The opt-in `daemon/transports` browser bundle legitimately ships the concrete
// ACP transports (AcpHttpTransport/AcpWsTransport/AutoReconnect + negotiate), so
// it's larger than the default barrel — but still budgeted so a future PR can't
// silently bloat what browser consumers (agent-web) pull in. Current size ~29KB.
//
// 日本語
// オプトイン（明示的に import したときだけ使われる）の `daemon/transports` ブラウザ用バンドルは、
// 具体的な ACP トランスポート（AcpHttpTransport/AcpWsTransport/AutoReconnect と negotiate）を
// 含むため、既定のバレル（まとめ export 用の index）より大きくなるのは正当。それでも上限を設け、
// 将来の PR がブラウザ利用者（agent-web）の取り込むコードを気付かれずに肥大させないようにする。現在のサイズは約 29KB。
const MAX_TRANSPORTS_BROWSER_BUNDLE_BYTES = 48 * 1024;
// Measured with `npm run build && wc -c dist/daemon/transcript.js`.
// Baseline for the initial projection implementation is ~66 KiB.
// `npm run build && wc -c dist/daemon/transcript.js` で計測した値。
// 最初の投影（projection）実装時点の基準サイズは約 66 KiB。
// 【補足】超えるとビルドエラーになる上限（192 KiB）。
const MAX_TRANSCRIPT_BROWSER_BUNDLE_BYTES = 192 * 1024;

// 【補足】前回のビルド成果物が残らないよう dist/ を削除してから作り直す。
rmSync(join(rootDir, 'dist'), { recursive: true, force: true });
mkdirSync(join(rootDir, 'dist'), { recursive: true });

// 【補足】tsc（TypeScript コンパイラ）のプロジェクト参照ビルド。型エラーがあればここで例外となりビルドが止まる。
// stdio: 'inherit' で子プロセスの出力をそのまま端末に表示する。
execSync('tsc --build tsconfig.reference.json', {
  stdio: 'inherit',
  cwd: rootDir,
});

// 【補足】dts-bundle-generator で、ルートと daemon/transcript の型定義を 1 つの .d.ts に束ねる。
// 成功したら、束ねる前の個別の .d.ts が入ったディレクトリを削除する。失敗しても個別の .d.ts を残して続行する。
try {
  execSync(
    'npx dts-bundle-generator --project tsconfig.build.json -o dist/index.d.ts src/index.ts',
    {
      stdio: 'inherit',
      cwd: rootDir,
    },
  );
  execSync(
    'npx dts-bundle-generator --project tsconfig.build.json -o dist/daemon/transcript.d.ts src/daemon/transcript.ts',
    {
      stdio: 'inherit',
      cwd: rootDir,
    },
  );

  const dirsToRemove = ['mcp', 'query', 'transport', 'types', 'utils'];
  for (const dir of dirsToRemove) {
    const dirPath = join(rootDir, 'dist', dir);
    if (existsSync(dirPath)) {
      rmSync(dirPath, { recursive: true, force: true });
    }
  }
} catch (error) {
  console.warn(
    'Could not bundle type definitions, keeping separate .d.ts files',
    error.message,
  );
}

// 【補足】transcript の型定義に内部パッケージへの参照が漏れていないか検査する（下の関数定義を参照）。
assertTranscriptDeclaration(join(rootDir, 'dist', 'daemon', 'transcript.d.ts'));

// 【補足】ルートエントリー（`@qwen-code/sdk`、Node 用 SDK 本体）を ESM（index.mjs）と CJS（index.cjs）の 2 形式でバンドルする。
// 両形式を出すのは、import と require のどちらの利用者にも対応するため（package.json の exports で振り分け）。
// @modelcontextprotocol/sdk は external（バンドルに含めず、利用者側の依存として解決させる）。
// minify 系オプションで出力を最小化し、legalComments: 'none' でライセンスコメントも除く。
await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'index.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile: join(rootDir, 'dist', 'index.mjs'),
  external: ['@modelcontextprotocol/sdk'],
  sourcemap: false,
  minify: true,
  minifyWhitespace: true,
  minifyIdentifiers: true,
  minifySyntax: true,
  legalComments: 'none',
  keepNames: false,
  treeShaking: true,
});

await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'index.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  outfile: join(rootDir, 'dist', 'index.cjs'),
  external: ['@modelcontextprotocol/sdk'],
  sourcemap: false,
  minify: true,
  minifyWhitespace: true,
  minifyIdentifiers: true,
  minifySyntax: true,
  legalComments: 'none',
  keepNames: false,
  treeShaking: true,
});

// 【補足】daemon サブパス（`@qwen-code/sdk/daemon`、qwen のデーモンに HTTP 等で接続するクライアント）。
// ESM 版は platform: 'browser' でビルドし、ブラウザでも動くことを assertBrowserSafeBundle で検査する。
await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'daemon', 'index.ts')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  outfile: join(rootDir, 'dist', 'daemon', 'index.js'),
  sourcemap: false,
  minify: true,
  minifyWhitespace: true,
  minifyIdentifiers: true,
  minifySyntax: true,
  legalComments: 'none',
  keepNames: false,
  treeShaking: true,
});

assertBrowserSafeBundle(join(rootDir, 'dist', 'daemon', 'index.js'));

// 【補足】daemon サブパスの Node 向け CJS 版。
await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'daemon', 'index.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  outfile: join(rootDir, 'dist', 'daemon', 'index.cjs'),
  sourcemap: false,
  minify: true,
  minifyWhitespace: true,
  minifyIdentifiers: true,
  minifySyntax: true,
  legalComments: 'none',
  keepNames: false,
  treeShaking: true,
});

// UI event normalizer subpath (`@qwen-code/sdk/daemon/ui`). Kept out of the
// default daemon barrel so browser consumers that never render normalized UI
// events do not pay for the normalizer.
//
// 日本語
// UI イベント正規化（normalizer）用のサブパス（`@qwen-code/sdk/daemon/ui`）。既定の daemon バレルから
// 切り離しておくことで、正規化した UI イベントを描画しないブラウザ利用者が normalizer の分のサイズを負担せずに済む。
// 【補足】配列の各要素 [形式, プラットフォーム, ターゲット, 出力先] ごとにループして ESM（ブラウザ）/ CJS（Node）を作る。
for (const [format, platform, target, outfile] of [
  [
    'esm',
    'browser',
    'es2022',
    join(rootDir, 'dist', 'daemon', 'ui', 'index.js'),
  ],
  ['cjs', 'node', 'node22', join(rootDir, 'dist', 'daemon', 'ui', 'index.cjs')],
]) {
  await esbuild.build({
    entryPoints: [join(rootDir, 'src', 'daemon', 'ui', 'index.ts')],
    bundle: true,
    format,
    platform,
    target,
    outfile,
    sourcemap: false,
    minify: true,
    minifyWhitespace: true,
    minifyIdentifiers: true,
    minifySyntax: true,
    legalComments: 'none',
    keepNames: false,
    treeShaking: true,
  });
}

// Opt-in transports subpath (`@qwen-code/sdk/daemon/transports`): the concrete
// ACP transports + negotiateTransport. Kept out of the default daemon barrel
// (and its byte budget) so REST-only consumers stay tree-shaken; consumers who
// want resumable ACP-over-HTTP import this entry explicitly. Built as its own
// bundle for both browser (esm) and node (cjs) targets.
//
// 日本語
// オプトインの transports サブパス（`@qwen-code/sdk/daemon/transports`）: 具体的な ACP トランスポートと
// negotiateTransport を含む。既定の daemon バレル（とそのサイズ予算）から外しておくことで、REST だけを使う
// 利用者はツリーシェイキングで不要コードを除ける。再開可能な ACP-over-HTTP を使いたい利用者は、
// このエントリーを明示的に import する。ブラウザ（esm）と Node（cjs）の両方向けに独立したバンドルとしてビルドする。
await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'daemon', 'transports.ts')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  outfile: join(rootDir, 'dist', 'daemon', 'transports.js'),
  sourcemap: false,
  minify: true,
  minifyWhitespace: true,
  minifyIdentifiers: true,
  minifySyntax: true,
  legalComments: 'none',
  keepNames: false,
  treeShaking: true,
});

// 【補足】transcript サブパス（`@qwen-code/sdk/daemon/transcript`、会話履歴の投影処理）のブラウザ用 ESM 版。
// ビルド後に assertTranscriptBundle でサイズ上限と Node 組み込みの混入を検査する。
await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'daemon', 'transcript.ts')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  outfile: join(rootDir, 'dist', 'daemon', 'transcript.js'),
  sourcemap: false,
  minify: true,
  minifyWhitespace: true,
  minifyIdentifiers: true,
  minifySyntax: true,
  legalComments: 'none',
  keepNames: false,
  treeShaking: true,
});

assertTranscriptBundle(join(rootDir, 'dist', 'daemon', 'transcript.js'));

await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'daemon', 'transcript.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  outfile: join(rootDir, 'dist', 'daemon', 'transcript.cjs'),
  sourcemap: false,
  minify: true,
  minifyWhitespace: true,
  minifyIdentifiers: true,
  minifySyntax: true,
  legalComments: 'none',
  keepNames: false,
  treeShaking: true,
});

// 【補足】上で作った transports のブラウザ用バンドルを検査する（CJS 版は直後でビルド）。
assertTransportsBundle(join(rootDir, 'dist', 'daemon', 'transports.js'));

await esbuild.build({
  entryPoints: [join(rootDir, 'src', 'daemon', 'transports.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  outfile: join(rootDir, 'dist', 'daemon', 'transports.cjs'),
  sourcemap: false,
  minify: true,
  minifyWhitespace: true,
  minifyIdentifiers: true,
  minifySyntax: true,
  legalComments: 'none',
  keepNames: false,
  treeShaking: true,
});

// Opt-in peer subpath (`@qwen-code/sdk/peer`): the cross-session protocol for
// a program that is not a Qwen Code session. Node-only, so it never joins a
// browser bundle, and it must stay free of every runtime dependency.
//
// 日本語
// オプトインの peer サブパス（`@qwen-code/sdk/peer`）: Qwen Code のセッションではないプログラムが使う、
// セッション間通信のプロトコル。Node 専用なのでブラウザ用バンドルには入らず、実行時の依存を一切持ってはならない。
// 【補足】依存ゼロの検査は peer-build-assertions.js の assertPeerBundle / assertPeerDeclarations が行う。
for (const [format, outfile] of [
  ['esm', join(rootDir, 'dist', 'peer', 'index.js')],
  ['cjs', join(rootDir, 'dist', 'peer', 'index.cjs')],
]) {
  await esbuild.build({
    entryPoints: [join(rootDir, 'src', 'peer', 'index.ts')],
    bundle: true,
    format,
    platform: 'node',
    target: 'node22',
    outfile,
    sourcemap: false,
    minify: true,
    minifyWhitespace: true,
    minifyIdentifiers: true,
    minifySyntax: true,
    legalComments: 'none',
    keepNames: false,
    treeShaking: true,
  });
  assertPeerBundle(outfile);
}
assertPeerDeclarations(join(rootDir, 'dist', 'peer'));

// Build serve-bridge CLI bin entry. The options — including the absence of a
// hashbang `banner`, see `serveBridgeBinBuildOptions` — are shared with the
// test that pins the emitted bytes.
//
// 日本語
// serve-bridge CLI の実行ファイル（bin）エントリーをビルドする。オプション（hashbang の `banner` を
// 付けないことも含む。`serveBridgeBinBuildOptions` を参照）は、出力バイト列を固定検証するテストと共有している。
const serveBridgeBinPath = join(
  rootDir,
  'dist',
  'daemon-mcp',
  'serve-bridge',
  'bin.js',
);
await esbuild.build(serveBridgeBinBuildOptions(rootDir, serveBridgeBinPath));
assertExecutableBin(serveBridgeBinPath);

// Copy LICENSE from root directory to dist
// リポジトリ直下の LICENSE を dist にコピーする
// 【補足】npm に公開するパッケージにライセンス文書を同梱するため。失敗しても警告のみでビルドは続ける。
const licenseSource = join(rootDir, '..', '..', 'LICENSE');
const licenseTarget = join(rootDir, 'dist', 'LICENSE');
if (existsSync(licenseSource)) {
  try {
    cpSync(licenseSource, licenseTarget);
  } catch (error) {
    console.warn('Could not copy LICENSE:', error.message);
  }
}

/**
 * A published `bin` must be startable. Assert the built entry begins with a
 * hashbang and that node can actually parse it: a duplicated hashbang (from a
 * `banner` stacked on the entry point's own) leaves line 2 as `#!/usr/bin/env
 * node`, which is a `SyntaxError` through both `node <file>` and the shebang —
 * a break the type checker, the unit tests and the byte budgets all miss.
 *
 * 日本語
 * 公開する `bin` は起動できなければならない。ビルドされたエントリーが hashbang（`#!`）で始まり、
 * node が実際に構文解析できることを確認する。hashbang が重複すると（エントリーポイント自身の
 * hashbang に `banner` が重ねられた場合）、2 行目が `#!/usr/bin/env node` のまま残り、`node <file>` でも
 * shebang 経由でも `SyntaxError` になる。これは型チェッカーも単体テストもサイズ予算も見逃す壊れ方である。
 */
function assertExecutableBin(filePath) {
  const firstLine = readFileSync(filePath, 'utf8').split('\n', 1)[0];
  if (!firstLine.startsWith('#!')) {
    throw new Error(`Bin ${filePath} must start with a hashbang line`);
  }
  try {
    // argv form, not a command string: `execSync` would run this through
    // `/bin/sh -c`, where a checkout path containing `$(…)`, a backtick or
    // `$VAR` still expands — `JSON.stringify` is JSON quoting, not shell
    // quoting.
    // 日本語
    // コマンド文字列ではなく引数配列（argv）形式で呼ぶ。`execSync` だと `/bin/sh -c` を経由するため、
    // チェックアウト先のパスに `$(…)`、バッククォート、`$VAR` が含まれると展開されてしまう。
    // `JSON.stringify` は JSON の引用であってシェルの引用ではない（安全なエスケープにならない）。
    // 【補足】`node --check` はファイルを実行せず構文チェックだけを行う。
    execFileSync('node', ['--check', filePath], { stdio: 'pipe' });
  } catch (error) {
    throw new Error(
      `Bin ${filePath} does not parse: ${String(error.stderr ?? error.message).trim()}`,
    );
  }
}

// 【補足】daemon の既定ブラウザ用バンドルを検査する。サイズは警告しきい値を超えたら警告のみ（エラーにはしない）、
// Node 組み込みモジュールの混入はエラーにする。
function assertBrowserSafeBundle(filePath) {
  const size = statSync(filePath).size;
  console.log(`Browser daemon SDK bundle is ${size} bytes`);
  if (size > DAEMON_BROWSER_BUNDLE_WARNING_BYTES) {
    console.warn(
      `Browser daemon SDK bundle exceeds the ${DAEMON_BROWSER_BUNDLE_WARNING_BYTES}-byte warning threshold`,
    );
  }
  assertNoNodeBuiltins(filePath, 'Browser daemon SDK bundle');
}

// Browser-safety + size budget for the opt-in `daemon/transports` bundle.
// Larger budget than the default barrel (it ships the concrete transports), but
// still bounded so a future PR can't silently bloat what browser consumers pull.
// 日本語
// オプトインの `daemon/transports` バンドルのブラウザ安全性とサイズ予算の検査。
// 具体的なトランスポートを含むので既定バレルより予算は大きいが、将来の PR がブラウザ利用者の取り込むコードを
// 気付かれずに肥大させないよう上限を設けている。
function assertTransportsBundle(filePath) {
  const size = statSync(filePath).size;
  if (size > MAX_TRANSPORTS_BROWSER_BUNDLE_BYTES) {
    throw new Error(
      `Browser daemon transports bundle is ${size} bytes; expected <= ${MAX_TRANSPORTS_BROWSER_BUNDLE_BYTES}`,
    );
  }
  assertNoNodeBuiltins(filePath, 'Browser daemon transports bundle');
}

// 【補足】transcript のブラウザ用バンドルを検査する。上限超過はエラー、Node 組み込みの混入もエラー。
function assertTranscriptBundle(filePath) {
  const size = statSync(filePath).size;
  if (size > MAX_TRANSCRIPT_BROWSER_BUNDLE_BYTES) {
    throw new Error(
      `Browser daemon transcript bundle is ${size} bytes; expected <= ${MAX_TRANSCRIPT_BROWSER_BUNDLE_BYTES}`,
    );
  }
  assertNoNodeBuiltins(filePath, 'Browser daemon transcript bundle');
}

// 【補足】transcript の型定義（.d.ts）に、非公開の内部パッケージ（qwen-code-core、acp-bridge）や
// Node の型（reference types="node"）への参照が漏れていないか検査する。
// 漏れていると、それらを持たない利用者（ブラウザ向けプロジェクト）で型解決エラーになるため。
function assertTranscriptDeclaration(filePath) {
  const contents = readFileSync(filePath, 'utf8');
  const forbiddenReferences = [
    '@qwen-code/qwen-code-core',
    '@qwen-code/acp-bridge',
    'reference types="node"',
  ];
  const found = forbiddenReferences.find((token) => contents.includes(token));
  if (found) {
    throw new Error(
      `Daemon transcript declaration leaks an internal dependency: ${found}`,
    );
  }
}

// Node-builtin guard, shared by the budget-checked default daemon barrel and
// the opt-in `daemon/transports` bundle. The transports bundle is allowed to
// be larger (it ships the concrete ACP transports), but must still be
// browser-safe — agent-web consumes it in the browser.
//
// 日本語
// Node 組み込みモジュールの混入を検出するガード。サイズ検査付きの既定 daemon バレルと、オプトインの
// `daemon/transports` バンドルで共用する。transports バンドルは（具体的な ACP トランスポートを含むので）
// 大きくてもよいが、ブラウザ安全でなければならない。agent-web がブラウザで利用するため。
// 【補足】検出方法: 1. 文字列 "node:" が含まれればエラー（`node:fs` のような import）。
// 2. `require("fs")` や `require('path/posix')` のような組み込みモジュールの require を正規表現で探す。
// 正規表現の \\1 は、開きと同じ種類の引用符で閉じていることを要求する後方参照。
function assertNoNodeBuiltins(filePath, label) {
  const contents = readFileSync(filePath, 'utf8');
  if (contents.includes('node:')) {
    throw new Error(`${label} contains Node-only token node:`);
  }
  const forbiddenBuiltins = [
    'assert',
    'buffer',
    'child_process',
    'cluster',
    'crypto',
    'fs',
    'http',
    'https',
    'module',
    'net',
    'os',
    'path',
    'perf_hooks',
    'process',
    'readline',
    'stream',
    'tls',
    'tty',
    'url',
    'util',
    'worker_threads',
    'zlib',
  ];
  const requirePattern = new RegExp(
    `require\\((["'])(${forbiddenBuiltins.join('|')})(?:/[^"']*)?\\1\\)`,
  );
  const found = contents.match(requirePattern);
  if (found) {
    throw new Error(`${label} contains Node-only token ${found[0]}`);
  }
}
