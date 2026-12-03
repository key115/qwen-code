/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Checks that a compiled cli can still reach core by module path.
 *
 * The cli's own sources — and the workspace packages its runtime graph pulls in
 * (acp-bridge, sdk-typescript) — say
 * `@qwen-code/qwen-code-core/config/storage.js` and the like. Inside the repo
 * those resolve through tsconfig `paths` (for tsc and esbuild) or through
 * vitest aliases (for the suites) — three mechanisms, none of which the
 * published package has. There, the emitted JS keeps the specifier verbatim
 * and Node resolves it against core's `exports` map.
 *
 * Nothing else exercises that entry. Remove it, rename the `dist/src` root, or
 * add a pattern that shadows it, and every suite stays green while `qwen` dies
 * on its first core subpath import. This runs Node's real resolver against the
 * built package so that failure lands in CI instead. It also rejects targets
 * outside core's published `dist/`, so a specifier the `./src/*` exports entry
 * routes to an in-repo file that never ships cannot pass the gate either.
 *
 * 日本語
 * コンパイル済みの cli が、core にモジュールパス（サブパス）で到達できることを確認する。
 *
 * cli 自身のソース、およびその実行時の依存グラフに含まれるワークスペースパッケージ（acp-bridge、
 * sdk-typescript）は、`@qwen-code/qwen-code-core/config/storage.js` のような書き方で core を import している。
 * リポジトリ内ではこれらは tsconfig の `paths`（tsc と esbuild 用）か vitest のエイリアス（テスト用）で解決されるが、
 * この 3 つの仕組みはどれも公開パッケージには無い。公開パッケージでは、出力された JS は指定子をそのまま保持し、
 * Node が core の `exports` マップに従って解決する。
 *
 * その経路を実際に通すものは他に何も無い。エントリーを消したり、`dist/src` ルートの名前を変えたり、
 * それを覆い隠すパターンを追加したりしても、全テストは緑のまま、`qwen` は最初の core サブパス import で落ちる。
 * このスクリプトはビルド済みパッケージに対して Node の本物の解決処理を走らせ、その失敗を CI で検出させる。
 * また、core の公開対象 `dist/` の外を指す解決先も拒否するので、`./src/*` の exports エントリー経由で
 * 出荷されないリポジトリ内ファイルに解決される指定子もゲートを通過できない。
 *
 * 【補足】このファイルの役割: `npm run check:core-subpath-exports` で実行される CI 用チェック。
 * 「exports マップ」は package.json の "exports" フィールドで、Java でいえばモジュール（module-info.java）の
 * exports 宣言に近く、外部から import できるパスを限定・対応付けする仕組み。
 * 処理の流れ:
 * 1. 既知の重要な指定子（EXPORT_PROBES）と、cli・acp-bridge・sdk-typescript のソース中の
 *    `@qwen-code/qwen-code-core/...` 指定子をすべて集める
 * 2. 各指定子を import.meta.resolve() で解決し、実在すること・dist/ 配下（または package.json）であることを確認
 * 3. EXPORT_PROBES の指定子は実際に import し、期待する関数が export されているかも確認
 */

import { existsSync, globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 【補足】EXPORT_PROBES: 「指定子 → その中に関数として存在すべき export 名」。解決先を実際に読み込んで中身まで確かめる。
const EXPORT_PROBES = new Map([
  ['@qwen-code/qwen-code-core/config/storage.js', 'Storage'],
  ['@qwen-code/qwen-code-core/utils/debugLogger.js', 'createDebugLogger'],
  ['@qwen-code/qwen-code-core/utils/errors.js', 'getErrorMessage'],
  ['@qwen-code/qwen-code-core/noFollowOpen', 'openSyncNoFollow'],
]);
const specifiers = new Set(EXPORT_PROBES.keys());
// acp-bridge and sdk-typescript are runtime dependencies of the cli, and their
// compiled dist keeps core subpath specifiers verbatim just like the cli's own
// dist. Scanning them too gates entries that only a dependency names (e.g.
// ./goalWire, ./transcriptRecords, ./subSessionConstants); without this, those
// exports entries could be deleted while every gate stays green.
// acp-bridge と sdk-typescript は cli の実行時依存で、そのコンパイル済み dist も cli 自身の dist と同じく
// core のサブパス指定子をそのまま保持している。これらも走査することで、依存パッケージだけが参照するエントリー
// （例: ./goalWire、./transcriptRecords、./subSessionConstants）もゲートの対象になる。これが無いと、
// それらの exports エントリーが削除されても全ゲートが緑のままになりうる。
// 【補足】ソースを正規表現で単純走査し、引用符で囲まれた `@qwen-code/qwen-code-core/...` を集める。
const scannedSources = [
  path.join(root, 'packages', 'cli', 'src'),
  path.join(root, 'packages', 'acp-bridge', 'src'),
  path.join(root, 'packages', 'sdk-typescript', 'src'),
];
const coreSpecifier = /['"](@qwen-code\/qwen-code-core\/[^'"]+)['"]/g;
for (const sourceDir of scannedSources) {
  for (const relativePath of globSync('**/*.{ts,tsx}', { cwd: sourceDir })) {
    const source = readFileSync(path.join(sourceDir, relativePath), 'utf8');
    for (const match of source.matchAll(coreSpecifier)) {
      specifiers.add(match[1]);
    }
  }
}

const coreDist = path.join(root, 'packages', 'core', 'dist', 'src');
if (!existsSync(coreDist)) {
  console.error(
    `core is not built (${path.relative(root, coreDist)} is missing) — run "npm run build" first`,
  );
  process.exit(1);
}

// core's package.json publishes only dist, vendor and scripts/postinstall.js
// ("files"), but its exports map also carries "./src/*": "./src/*". A
// specifier routed through that entry resolves to a real in-repo
// packages/core/src/... file, so a bare existsSync passes while the published
// artifact ships nothing and the installed CLI dies with ERR_MODULE_NOT_FOUND.
// Legitimate runtime specifiers all resolve under dist/, so require exactly
// that instead of trusting the repo tree. The one exception is core's own
// package.json, which the exports map deliberately publishes
// ("./package.json": "./package.json") and npm ships regardless of "files".
// core の package.json は dist、vendor、scripts/postinstall.js だけを公開する（"files"）が、exports マップには
// "./src/*": "./src/*" も含まれている。そのエントリー経由の指定子はリポジトリ内に実在する packages/core/src/... に
// 解決されるので、単純な existsSync は通るのに、公開成果物には何も含まれず、インストールした CLI は
// ERR_MODULE_NOT_FOUND で落ちる。正当な実行時の指定子はすべて dist/ 配下に解決されるので、リポジトリの中身を
// 信用せず、そのことを厳密に要求する。唯一の例外は core 自身の package.json で、exports マップが意図的に
// 公開しており（"./package.json": "./package.json"）、npm は "files" に関係なく常に同梱する。
const publishedDist = path.join(root, 'packages', 'core', 'dist') + path.sep;
const corePackageJson = path.join(root, 'packages', 'core', 'package.json');

// 【補足】各指定子を検査し、失敗を数える。import.meta.resolve() はこのスクリプトの位置から
// Node 標準の解決規則（node_modules → exports マップ）で指定子を解決する。トップレベル await で import も行う。
let failed = 0;
for (const specifier of specifiers) {
  const exportName = EXPORT_PROBES.get(specifier);
  let resolved;
  try {
    resolved = fileURLToPath(import.meta.resolve(specifier));
  } catch (error) {
    console.error(`✗ ${specifier}\n    ${error.code ?? ''} ${error.message}`);
    failed++;
    continue;
  }
  if (!existsSync(resolved)) {
    console.error(
      `✗ ${specifier}\n    resolved target does not exist: ${resolved}`,
    );
    failed++;
    continue;
  }
  if (!resolved.startsWith(publishedDist) && resolved !== corePackageJson) {
    console.error(
      `✗ ${specifier}\n    resolved target is not published: ${resolved} lies outside ${path.relative(root, publishedDist)} (core ships "files": dist, vendor, scripts/postinstall.js)`,
    );
    failed++;
    continue;
  }
  const mod = exportName && (await import(pathToFileURL(resolved).href));
  if (exportName && typeof mod[exportName] !== 'function') {
    console.error(
      `✗ ${specifier}\n    resolved to ${path.relative(root, resolved)} but ${exportName} is ${typeof mod[exportName]}`,
    );
    failed++;
    continue;
  }
  console.log(`✓ ${specifier} → ${path.relative(root, resolved)}`);
}

if (failed) {
  console.error(
    `\n${failed} of ${specifiers.size} core subpath specifiers do not resolve through the package exports map.\n` +
      'The published CLI resolves them this way and nothing else does, so this breaks `qwen` at startup\n' +
      'while every in-repo suite stays green. Check the exports map in packages/core/package.json.',
  );
  process.exit(1);
}
console.log(
  `\nAll ${specifiers.size} core subpath specifiers resolve through the package exports map.`,
);
