/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Resolution guards for the core subpath scheme.
//
// cli sources import individual core modules through subpath specifiers
// (e.g. `@qwen-code/qwen-code-core/storage`). Typecheck resolves them via
// tsconfig `paths`, unit tests via the vitest alias list, and the bundle via
// esbuild's paths reading — none of which consults `exports`. Two failure
// modes stay invisible to all of those gates:
//
// 1. The built-but-unbundled CLI (`npm start`, `npm run build-and-start`)
//    resolves subpaths through `packages/core/package.json` `exports` alone,
//    so a specifier with no exports entry — or an entry whose import target
//    is typo'd or redirected — crashes or misloads at module load. The
//    plain-Node guard below resolves every specifier in a real child `node`
//    process (no vitest aliases, no tsconfig paths), pins the resolved URL
//    to the expected dist target, and asserts that target exists.
// 2. The bundle chain reads `packages/cli/tsconfig.json` `paths`; a subpath
//    without a named entry falls through the wildcard to a nonexistent file
//    and then back to the `exports` map, bundling a `packages/core/dist/**`
//    copy while every package-root import loads `packages/core/src/**` —
//    two instances of barrel-exported, stateful modules in one process, the
//    module-identity failure #10908's Known risks name. The esbuild guard
//    below bundles every core subpath statically imported from
//    packages/cli/src — plus the subpaths the bundle reaches through
//    @qwen-code/acp-bridge and @qwen-code/sdk — under the tsconfig each
//    route's importing file discovers, and asserts every input lands under
//    packages/core/src, never packages/core/dist.
//
// The pinned-target check makes a built core `dist` a prerequisite of the
// plain-Node guard (`import.meta.resolve` alone deliberately does not need
// one). This lane's vitest config does not wire
// `scripts/vitest-global-setup.js` (that guard is a globalSetup only in the
// packages/core and packages/cli configs, and its DIST_PREREQUISITES has no
// key covering this lane), so a missing dist surfaces as the existence
// assertion below naming the absent file — run `npm run build` from the
// repository root to produce it (#9149).
//
// 日本語
// core のサブパス方式に対する「解決（resolution）のガード」。
//
// cli のソースは core の個々のモジュールをサブパス指定子（例: `@qwen-code/qwen-code-core/storage`）で
// import する。型チェックは tsconfig の `paths`、ユニットテストは vitest のエイリアス一覧、
// バンドルは esbuild による paths の読み取りで、それぞれこれを解決するが、どれも package.json の
// `exports` を参照しない。そのため、次の 2 つの失敗パターンはそれらの検査すべてをすり抜ける:
//
// 1. ビルド済みだがバンドルしていない CLI（`npm start`, `npm run build-and-start`）は、
//    サブパスを `packages/core/package.json` の `exports` だけで解決する。exports に項目が無い指定子、
//    あるいは import 先が誤記・別ファイルを指している項目は、モジュール読み込み時にクラッシュするか
//    誤ったモジュールを読む。下の素の Node（plain-Node）ガードは、各指定子を本物の子 `node` プロセス
//    （vitest エイリアスも tsconfig paths も無し）で解決し、解決 URL が期待する dist の
//    ファイルであることを固定し、そのファイルが存在することを確認する。
// 2. バンドル処理は `packages/cli/tsconfig.json` の `paths` を読む。名前付きの項目が無いサブパスは
//    ワイルドカード経由で存在しないファイルに落ち、さらに `exports` マップへ戻って
//    `packages/core/dist/**` 側のコピーをバンドルしてしまう。一方でパッケージルートからの import は
//    すべて `packages/core/src/**` を読むので、1 プロセス内にバレル経由で公開された状態を持つ
//    モジュールが 2 つ存在することになる。これは #10908 の Known risks に挙げられた
//    「モジュールの同一性（module identity）」の不具合である。下の esbuild ガードは、
//    packages/cli/src から静的 import される core サブパスすべて（加えて @qwen-code/acp-bridge と
//    @qwen-code/sdk 経由でバンドルが到達するサブパス）を、各経路の import 元ファイルが見つける
//    tsconfig のもとでバンドルし、すべての入力が packages/core/dist ではなく packages/core/src
//    配下に収まることを確認する。
//
// 解決先の固定チェックがあるため、素の Node ガードにはビルド済みの core `dist` が前提として必要になる
// （`import.meta.resolve` 単体はあえて dist を必要としない）。このテスト群（lane）の vitest 設定は
// `scripts/vitest-global-setup.js` を組み込んでいない（そのガードは packages/core と packages/cli の
// 設定でのみ globalSetup であり、その DIST_PREREQUISITES にはこの lane を対象とするキーが無い）。
// そのため dist が無い場合は、下の存在確認アサーションが欠けたファイル名を示して失敗する。
// リポジトリルートで `npm run build` を実行して生成すること（#9149）。
//
// 【補足】Java で例えると「同じクラスが 2 つのクラスローダーから読み込まれ、static な状態が
// 二重化する」問題に近い。シングルトンや設定キャッシュが分裂し、不可解なバグになる。

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildSync } from 'esbuild';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');

// Every core subpath specifier statically imported from packages/cli/src
// (storage, atomicFileWrite, debugLogger, noFollowOpen, envVarResolver,
// toolWriteOrigin, memoryScopes, conversationsRuntimeMarker), plus the
// subpaths `npm start` reaches through @qwen-code/acp-bridge
// (subSessionConstants, goalWire, transcriptRecords, telemetryConstants).
// Values are the dist
// targets pinned by the exports map in packages/core/package.json. Probes
// run from packages/cli; acp-bridge is a `file:` dependency there, so
// acp-bridge-routed specifiers resolve identically from that cwd.
//
// 日本語
// packages/cli/src から静的 import されるすべての core サブパス指定子（storage, atomicFileWrite,
// debugLogger, noFollowOpen, envVarResolver, toolWriteOrigin, memoryScopes,
// conversationsRuntimeMarker）と、`npm start` が @qwen-code/acp-bridge 経由で到達するサブパス
// （subSessionConstants, goalWire, transcriptRecords, telemetryConstants）。
// 値は packages/core/package.json の exports マップが固定する dist 側の解決先。
// 調査（probe）は packages/cli から実行する。acp-bridge はそこでは `file:` 依存なので、
// acp-bridge 経由の指定子もその cwd から同じように解決される。
const expectedDistTargets = {
  '@qwen-code/qwen-code-core/omniPolicyCollection':
    'packages/core/dist/src/omni/policy/model-call-collection.js',
  '@qwen-code/qwen-code-core/storage':
    'packages/core/dist/src/config/storage.js',
  '@qwen-code/qwen-code-core/atomicFileWrite':
    'packages/core/dist/src/utils/atomicFileWrite.js',
  '@qwen-code/qwen-code-core/debugLogger':
    'packages/core/dist/src/utils/debugLogger.js',
  '@qwen-code/qwen-code-core/noFollowOpen':
    'packages/core/dist/src/utils/no-follow-open.js',
  '@qwen-code/qwen-code-core/envVarResolver':
    'packages/core/dist/src/utils/envVarResolver.js',
  '@qwen-code/qwen-code-core/toolWriteOrigin':
    'packages/core/dist/src/services/tool-write-origin.js',
  '@qwen-code/qwen-code-core/memoryScopes':
    'packages/core/dist/src/memory/scopes.js',
  '@qwen-code/qwen-code-core/conversationsRuntimeMarker':
    'packages/core/dist/src/utils/conversations-runtime-marker.js',
  '@qwen-code/qwen-code-core/subSessionConstants':
    'packages/core/dist/src/tools/sub-session-constants.js',
  '@qwen-code/qwen-code-core/goalWire':
    'packages/core/dist/src/goals/goal-wire.js',
  '@qwen-code/qwen-code-core/transcriptRecords':
    'packages/core/dist/src/utils/transcript-records.js',
  '@qwen-code/qwen-code-core/telemetryConstants':
    'packages/core/dist/src/telemetry/constants.js',
};

// 【補足】子プロセスで `node --input-type=module -e <script>` を実行し、
// import.meta.resolve() で指定子を解決させる（実際の読み込みはしない）。
// 成功なら "OK <file URL>"、失敗なら "FAIL <エラーコード>" を標準出力から受け取る。
// 子プロセスにするのは、vitest のエイリアス等の影響を受けない「素の Node」の解決結果を得るため。
function probe(specifier) {
  const script = `
    try {
      console.log('OK ' + import.meta.resolve(${JSON.stringify(specifier)}));
    } catch (error) {
      console.log('FAIL ' + (error.code ?? error.name));
    }
  `;
  return execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: join(root, 'packages', 'cli'),
    encoding: 'utf8',
  }).trim();
}

// 【補足】失敗パターン 1 のガード: 各指定子が OK になり、期待する dist ファイルに解決され、
// そのファイルが実在することを確認する。
describe('core subpath specifiers resolve under plain Node', () => {
  it.each(Object.entries(expectedDistTargets))(
    '%s resolves to its pinned exports target',
    (specifier, expectedTarget) => {
      const output = probe(specifier);
      expect(output).toMatch(/^OK /);
      const url = output.slice('OK '.length);
      expect(url).toBe(pathToFileURL(join(root, expectedTarget)).href);
      expect(existsSync(fileURLToPath(url))).toBe(true);
    },
  );
});

// The core subpath specifiers the cli bundle resolves under
// packages/cli/tsconfig.json `paths` — everything statically imported from
// packages/cli/src, plus goalWire, which the bundle reaches through
// @qwen-code/acp-bridge's transcript-replay — each mapped to the core source
// file the matching named `paths` entry must resolve it to.
//
// 日本語
// cli バンドルが packages/cli/tsconfig.json の `paths` のもとで解決する core サブパス指定子。
// packages/cli/src から静的 import されるものすべてと、@qwen-code/acp-bridge の transcript-replay
// 経由でバンドルが到達する goalWire。それぞれを、対応する名前付き `paths` 項目が解決すべき
// core のソースファイルに対応付けている。
const expectedSrcTargets = {
  '@qwen-code/qwen-code-core/omniPolicyCollection':
    'packages/core/src/omni/policy/model-call-collection.ts',
  '@qwen-code/qwen-code-core/storage': 'packages/core/src/config/storage.ts',
  '@qwen-code/qwen-code-core/atomicFileWrite':
    'packages/core/src/utils/atomicFileWrite.ts',
  '@qwen-code/qwen-code-core/debugLogger':
    'packages/core/src/utils/debugLogger.ts',
  '@qwen-code/qwen-code-core/noFollowOpen':
    'packages/core/src/utils/no-follow-open.ts',
  '@qwen-code/qwen-code-core/envVarResolver':
    'packages/core/src/utils/envVarResolver.ts',
  '@qwen-code/qwen-code-core/toolWriteOrigin':
    'packages/core/src/services/tool-write-origin.ts',
  '@qwen-code/qwen-code-core/memoryScopes':
    'packages/core/src/memory/scopes.ts',
  '@qwen-code/qwen-code-core/conversationsRuntimeMarker':
    'packages/core/src/utils/conversations-runtime-marker.ts',
  '@qwen-code/qwen-code-core/goalWire': 'packages/core/src/goals/goal-wire.ts',
};

// 【補足】失敗パターン 2 のガード（cli 経路）: 手順は
//   1. 各指定子を import するだけの仮想ファイル（stdin）を作る
//   2. esbuild の buildSync でメモリ上にバンドル（write: false）し、metafile（入力ファイル一覧）を得る
//   3. 入力に packages/core/dist/ が 1 つも無く、期待する src ファイルがすべて含まれることを確認する
describe('core subpath specifiers bundle from the core src tree', () => {
  it('resolves every bundled core subpath under packages/core/src', () => {
    const result = buildSync({
      absWorkingDir: root,
      stdin: {
        contents: Object.keys(expectedSrcTargets)
          .map((specifier) => `import ${JSON.stringify(specifier)};`)
          .join('\n'),
        resolveDir: join(root, 'packages', 'cli'),
        sourcefile: 'core-subpath-bundle-probe.ts',
        loader: 'ts',
      },
      bundle: true,
      write: false,
      metafile: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'silent',
      loader: { '.wasm': 'binary' },
      tsconfig: join(root, 'packages', 'cli', 'tsconfig.json'),
    });
    // esbuild emits metafile input keys with the platform path separator
    // (backslash on Windows); normalize to forward slashes so the target
    // literals above and the leak filter below compare identically on every
    // runner.
    // esbuild は metafile の入力キーをプラットフォームの区切り文字（Windows ではバックスラッシュ）で
    // 出力する。上の期待パス文字列や下の混入フィルタがどのランナーでも同じように比較できるよう、
    // スラッシュに正規化する。
    const inputs = Object.keys(result.metafile.inputs).map((input) =>
      input.replace(/\\/g, '/'),
    );
    expect(
      inputs.filter((input) => input.includes('packages/core/dist/')),
    ).toEqual([]);
    for (const target of Object.values(expectedSrcTargets)) {
      expect(inputs).toContain(target);
    }
  });
});

// The core subpath specifiers the bundle reaches through @qwen-code/acp-bridge
// — goalWire, transcriptRecords and telemetryConstants from
// transcript-replay.ts,
// subSessionConstants from bridgeOptions.ts, noFollowOpen from
// sessionArtifacts.ts — each mapped to the core source file the matching
// named `paths` entry in packages/acp-bridge/tsconfig.json must resolve it
// to. esbuild.config.js's mainBuild passes no `tsconfig` option, so the
// shipped bundle resolves these by discovering packages/acp-bridge/tsconfig.json
// per importing file, not the cli tsconfig pinned above — a guard arm that
// only probes the cli route is blind to mutations of these entries.
//
// 日本語
// バンドルが @qwen-code/acp-bridge 経由で到達する core サブパス指定子 — transcript-replay.ts からの
// goalWire, transcriptRecords, telemetryConstants、bridgeOptions.ts からの subSessionConstants、
// sessionArtifacts.ts からの noFollowOpen — を、packages/acp-bridge/tsconfig.json の対応する名前付き
// `paths` 項目が解決すべき core のソースファイルに対応付けたもの。esbuild.config.js の mainBuild は
// `tsconfig` オプションを渡さないので、出荷されるバンドルはこれらを上で固定した cli の tsconfig ではなく、
// import 元ファイルごとに packages/acp-bridge/tsconfig.json を見つけて解決する。cli 経路だけを
// 調べるガードでは、これらの項目の変更（破壊）を検出できない。
const expectedAcpBridgeSrcTargets = {
  '@qwen-code/qwen-code-core/goalWire': 'packages/core/src/goals/goal-wire.ts',
  '@qwen-code/qwen-code-core/transcriptRecords':
    'packages/core/src/utils/transcript-records.ts',
  '@qwen-code/qwen-code-core/subSessionConstants':
    'packages/core/src/tools/sub-session-constants.ts',
  '@qwen-code/qwen-code-core/telemetryConstants':
    'packages/core/src/telemetry/constants.ts',
  '@qwen-code/qwen-code-core/noFollowOpen':
    'packages/core/src/utils/no-follow-open.ts',
};

describe('acp-bridge-routed core subpaths bundle from the core src tree', () => {
  it('resolves every acp-bridge-routed subpath under packages/core/src', () => {
    const result = buildSync({
      absWorkingDir: root,
      stdin: {
        contents: Object.keys(expectedAcpBridgeSrcTargets)
          .map((specifier) => `import ${JSON.stringify(specifier)};`)
          .join('\n'),
        resolveDir: join(root, 'packages', 'acp-bridge', 'src'),
        sourcefile: 'core-subpath-bundle-probe-acp-bridge.ts',
        loader: 'ts',
      },
      bundle: true,
      write: false,
      metafile: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'silent',
      // Deliberately no `tsconfig` option: mainBuild carries none, so esbuild
      // discovers packages/acp-bridge/tsconfig.json per importing file — the
      // resolution route the shipped bundle actually uses for these imports.
      // 意図的に `tsconfig` オプションを付けない: mainBuild も付けていないため、esbuild は import 元
      // ファイルごとに packages/acp-bridge/tsconfig.json を見つける。これが出荷バンドルで実際に
      // 使われる解決経路である。
    });
    // Same backslash normalization as the cli-routed arm above.
    // 上の cli 経路と同じバックスラッシュの正規化。
    const inputs = Object.keys(result.metafile.inputs).map((input) =>
      input.replace(/\\/g, '/'),
    );
    expect(
      inputs.filter((input) => input.includes('packages/core/dist/')),
    ).toEqual([]);
    for (const target of Object.values(expectedAcpBridgeSrcTargets)) {
      expect(inputs).toContain(target);
    }
  });
});

// The core subpath specifiers the bundle reaches through @qwen-code/sdk —
// transcriptRecords from daemon/ui/chat-record-transcript.ts, pulled in via
// the cli tsconfig `@qwen-code/sdk/*` mapping (cli sources such as
// ui/utils/export/export-transcript-document.ts import
// `@qwen-code/sdk/daemon/transcript`). mainBuild passes no `tsconfig`
// option, so the shipped bundle resolves these by discovering
// packages/sdk-typescript/tsconfig.json per importing file — a guard arm
// that only probes the cli and acp-bridge routes is blind to mutations of
// the named entry there.
//
// 日本語
// バンドルが @qwen-code/sdk 経由で到達する core サブパス指定子 — daemon/ui/chat-record-transcript.ts
// からの transcriptRecords。これは cli の tsconfig の `@qwen-code/sdk/*` マッピング経由で取り込まれる
// （ui/utils/export/export-transcript-document.ts などの cli ソースが `@qwen-code/sdk/daemon/transcript`
// を import している）。mainBuild は `tsconfig` オプションを渡さないので、出荷バンドルはこれらを
// import 元ファイルごとに packages/sdk-typescript/tsconfig.json を見つけて解決する。cli と acp-bridge の
// 経路だけを調べるガードでは、そちらの名前付き項目の変更を検出できない。
const expectedSdkSrcTargets = {
  '@qwen-code/qwen-code-core/transcriptRecords':
    'packages/core/src/utils/transcript-records.ts',
};

describe('sdk-routed core subpaths bundle from the core src tree', () => {
  it('resolves every sdk-routed subpath under packages/core/src', () => {
    const result = buildSync({
      absWorkingDir: root,
      stdin: {
        contents: Object.keys(expectedSdkSrcTargets)
          .map((specifier) => `import ${JSON.stringify(specifier)};`)
          .join('\n'),
        resolveDir: join(root, 'packages', 'sdk-typescript', 'src'),
        sourcefile: 'core-subpath-bundle-probe-sdk.ts',
        loader: 'ts',
      },
      bundle: true,
      write: false,
      metafile: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'silent',
      // Deliberately no `tsconfig` option: mainBuild carries none, so esbuild
      // discovers packages/sdk-typescript/tsconfig.json per importing file —
      // the resolution route the shipped bundle actually uses for these
      // imports.
      // 意図的に `tsconfig` オプションを付けない: mainBuild も付けていないため、esbuild は import 元
      // ファイルごとに packages/sdk-typescript/tsconfig.json を見つける。これが出荷バンドルで実際に
      // 使われる解決経路である。
    });
    // Same backslash normalization as the cli-routed arm above.
    // 上の cli 経路と同じバックスラッシュの正規化。
    const inputs = Object.keys(result.metafile.inputs).map((input) =>
      input.replace(/\\/g, '/'),
    );
    expect(
      inputs.filter((input) => input.includes('packages/core/dist/')),
    ).toEqual([]);
    for (const target of Object.values(expectedSdkSrcTargets)) {
      expect(inputs).toContain(target);
    }
  });
});
