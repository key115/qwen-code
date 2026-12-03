#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - esbuild のバンドル結果のメタファイル（dist/esbuild.json: どの出力チャンクにどの入力ファイルが
//   含まれ、チャンク同士がどう import し合うかの記録）を解析し、起動時間を悪化させる
//   「静的 import の混入」を検出する CI ゲート。
// - `npm run check:serve-fast-path-bundle`（package.json。ビルド→バンドル→本スクリプト）として
//   実行され、.github/workflows/ci.yml や preflight からも呼ばれる。
// - 検査は 4 つ:
//   1. `qwen serve` の高速パス（HTTP サーバーが listen する前に読み込まれる範囲）に重い実行時モジュールが入っていないか。
//   2. ACP（Agent Client Protocol）エージェントの静的 import 範囲に UI（Ink/React）や重いテレメトリ・SDK が入っていないか。
//   3. テレメトリ sdk-impl の静的 import 範囲に OTLP 通信プロトコル（gRPC/HTTP）系が入っていないか。
//   4. エントリ dist/cli.js にエントリ本体 cli.ts が残っているか（コード分割で空のスタブになっていないか）。
// - 【補足】「静的 import」はモジュール読み込み時に必ず評価される import、「動的 import()」は
//   必要になったときに遅延読み込みされる import。重いライブラリは動的 import() の後ろに隠し、
//   起動時に読み込まないようにしている。
// - export された関数は scripts/tests/serve-fast-path-bundle-check.test.js でテストされる。
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 【補足】METAFILE_BUILD_COMMAND はメタファイルが無い・壊れているときにエラーメッセージで案内する再生成コマンド。
// ENTRY_OUTPUT / ENTRY_INPUT は検査 4 用、SERVE_PRE_LISTEN_ROOTS は検査 1 の起点モジュール。
// suffixes に src の .ts と dist の .js 両方を書くのは、バンドルが TS ソースから作られる場合と
// ビルド済み dist から作られる場合のどちらでも一致させるため。
const DEFAULT_METAFILE_PATH = resolve('dist/esbuild.json');
const METAFILE_BUILD_COMMAND =
  'node scripts/clean-package-build-artifacts.js && npm run build -- --cli-only && cross-env DEV=true npm run bundle';
const ENTRY_OUTPUT = 'dist/cli.js';
const ENTRY_INPUT = 'packages/cli/src/cli.ts';
const SERVE_PRE_LISTEN_ROOTS = [
  {
    label: 'serve fast path entry',
    suffixes: [
      'packages/cli/src/serve/fast-path.ts',
      'packages/cli/dist/src/serve/fast-path.js',
    ],
  },
  {
    label: 'serve fast path settings',
    suffixes: [
      'packages/cli/src/serve/fast-path-settings.ts',
      'packages/cli/dist/src/serve/fast-path-settings.js',
    ],
  },
  {
    label: 'run qwen serve entry',
    suffixes: [
      'packages/cli/src/serve/run-qwen-serve.ts',
      'packages/cli/dist/src/serve/run-qwen-serve.js',
    ],
  },
];

// 【補足】検査 2 の起点（ACP エージェント本体）。
const ACP_RUNTIME_ROOT = {
  label: 'ACP agent runtime',
  suffixes: [
    'packages/cli/src/acp-integration/acpAgent.ts',
    'packages/cli/dist/src/acp-integration/acpAgent.js',
  ],
};

// The telemetry protocol split (issue #7264) keeps the OTLP exporter chains
// behind dynamic import()s inside sdk-impl.ts itself. Its static closure may
// keep NodeSDK and the instrumentations, but must not reach the gRPC cluster
// or the shared OTLP serialization layer, which only the protocol modules
// (sdk-exporters-grpc.ts / sdk-exporters-http.ts) are allowed to load.
// 日本語: テレメトリのプロトコル分割（issue #7264）により、OTLP エクスポーターの依存チェーンは
// sdk-impl.ts 自身の中の動的 import() の後ろに置かれている。その静的な依存範囲（static closure）には
// NodeSDK や計装（instrumentation）が残ってもよいが、gRPC 関連群や共有の OTLP シリアライズ層に
// 到達してはならない。それらを読み込んでよいのはプロトコル別モジュール
// （sdk-exporters-grpc.ts / sdk-exporters-http.ts）だけである。
const SDK_IMPL_ROOT = {
  label: 'telemetry sdk-impl',
  suffixes: [
    'packages/core/src/telemetry/sdk-impl.ts',
    'packages/core/dist/src/telemetry/sdk-impl.js',
  ],
};

// 【補足】検査 1（serve の listen 前）に含まれてはいけない自前ソース。対話 UI 本体や ACP 実行系、
// シェルツールなどは listen 後に必要になってから読み込む設計のため。
const FORBIDDEN_SOURCE_INPUTS = [
  {
    label: 'Gemini runtime',
    suffixes: ['packages/cli/src/llm.tsx', 'packages/cli/dist/src/llm.js'],
  },
  {
    label: 'ACP agent runtime',
    suffixes: [
      'packages/cli/src/acp-integration/acpAgent.ts',
      'packages/cli/dist/src/acp-integration/acpAgent.js',
    ],
  },
  {
    label: 'ACP startup profiler',
    suffixes: [
      'packages/cli/src/utils/acp-startup-profiler.ts',
      'packages/cli/dist/src/utils/acp-startup-profiler.js',
    ],
  },
  {
    label: 'Serve ACP compatibility shim',
    suffixes: [
      'packages/cli/src/serve/acp-session-bridge.ts',
      'packages/cli/dist/src/serve/acp-session-bridge.js',
    ],
  },
  {
    label: 'ACP bridge runtime',
    suffixes: [
      'packages/acp-bridge/src/bridge.ts',
      'packages/acp-bridge/dist/bridge.js',
      'packages/acp-bridge/src/session-control-plane.ts',
      'packages/acp-bridge/dist/session-control-plane.js',
      'packages/acp-bridge/src/channel-harness.ts',
      'packages/acp-bridge/dist/channel-harness.js',
    ],
  },
  {
    label: 'ACP bridge client runtime',
    suffixes: [
      'packages/acp-bridge/src/bridgeClient.ts',
      'packages/acp-bridge/dist/bridgeClient.js',
    ],
  },
  {
    label: 'ACP spawnChannel runtime',
    suffixes: [
      'packages/acp-bridge/src/spawnChannel.ts',
      'packages/acp-bridge/dist/spawnChannel.js',
    ],
  },
  {
    label: 'ACP permission mediator runtime',
    suffixes: [
      'packages/acp-bridge/src/permissionMediator.ts',
      'packages/acp-bridge/dist/permissionMediator.js',
    ],
  },
  {
    label: 'ACP compaction engine runtime',
    suffixes: [
      'packages/acp-bridge/src/compactionEngine.ts',
      'packages/acp-bridge/dist/compactionEngine.js',
    ],
  },
  {
    label: 'Core shell tool runtime',
    suffixes: [
      'packages/core/src/tools/shell.ts',
      'packages/core/dist/src/tools/shell.js',
    ],
  },
];

// 【補足】検査 1 で禁止する外部パッケージ（node_modules 由来）。
const FORBIDDEN_VENDOR_PACKAGES = [
  { label: 'glob vendor package', packageName: 'glob' },
  { label: 'chokidar vendor package', packageName: 'chokidar' },
  { label: '@iarna/toml vendor package', packageName: '@iarna/toml' },
  { label: 'fzf vendor package', packageName: 'fzf' },
];

// 【補足】ACP モードは端末 UI を描画しないので、Ink（React ベースの CLI UI ライブラリ）や React 一式は不要。
const FORBIDDEN_ACP_UI_PACKAGES = [
  { label: 'Ink TUI runtime', packageName: 'ink' },
  { label: 'React runtime', packageName: 'react' },
  { label: 'React reconciler runtime', packageName: 'react-reconciler' },
  { label: 'Yoga layout runtime', packageName: 'yoga-layout' },
];

// Heavy telemetry SDK packages must stay behind the dynamic import() in
// packages/core/src/telemetry/sdk.ts (issue #4748). Cheap packages that are
// legitimately eager (@opentelemetry/api, semantic-conventions, core,
// resources, api-logs) are intentionally NOT listed.
//
// The protocol-chain subset is additionally forbidden from the sdk-impl
// static closure (issue #7264). Both the gRPC and HTTP exporter packages are
// listed explicitly so the guard is self-describing and survives upstream
// dependency restructuring; @opentelemetry/otlp-transformer (the serialization
// layer both chains share) and @opentelemetry/otlp-exporter-base stay listed as
// belt-and-suspenders for a static re-import of either protocol module.
//
// 日本語
// 重いテレメトリ SDK のパッケージは packages/core/src/telemetry/sdk.ts の動的 import() の後ろに
// 留めておかなければならない（issue #4748）。正当に即時読み込みされる軽いパッケージ
// （@opentelemetry/api, semantic-conventions, core, resources, api-logs）は意図的に列挙していない。
//
// このうちプロトコルチェーンの部分集合は、さらに sdk-impl の静的な依存範囲からも禁止する（issue #7264）。
// gRPC と HTTP の両エクスポーターパッケージを明示的に列挙しているのは、ガードの意図が一目で分かり、
// 上流の依存構造が変わっても有効であり続けるようにするため。@opentelemetry/otlp-transformer
// （両チェーンが共有するシリアライズ層）と @opentelemetry/otlp-exporter-base は、どちらかの
// プロトコルモジュールが静的に再 import された場合に備えた念のための保険（belt-and-suspenders）として残している。
const FORBIDDEN_OTLP_PROTOCOL_PACKAGES = [
  { label: 'gRPC runtime', packageName: '@grpc/grpc-js' },
  { label: 'gRPC proto loader', packageName: '@grpc/proto-loader' },
  { label: 'protobufjs runtime', packageName: 'protobufjs' },
  {
    label: 'OTLP transformer',
    packageName: '@opentelemetry/otlp-transformer',
  },
  {
    label: 'OTLP exporter base',
    packageName: '@opentelemetry/otlp-exporter-base',
  },
  {
    label: 'OTLP gRPC trace exporter',
    packageName: '@opentelemetry/exporter-trace-otlp-grpc',
  },
  {
    label: 'OTLP gRPC log exporter',
    packageName: '@opentelemetry/exporter-logs-otlp-grpc',
  },
  {
    label: 'OTLP gRPC metric exporter',
    packageName: '@opentelemetry/exporter-metrics-otlp-grpc',
  },
  {
    label: 'OTLP HTTP trace exporter',
    packageName: '@opentelemetry/exporter-trace-otlp-http',
  },
  {
    label: 'OTLP HTTP log exporter',
    packageName: '@opentelemetry/exporter-logs-otlp-http',
  },
  {
    label: 'OTLP HTTP metric exporter',
    packageName: '@opentelemetry/exporter-metrics-otlp-http',
  },
];

// 【補足】ACP の起動範囲では、プロトコル系に加えて NodeSDK 本体や HTTP/undici の計装も禁止する。
const FORBIDDEN_ACP_TELEMETRY_PACKAGES = [
  ...FORBIDDEN_OTLP_PROTOCOL_PACKAGES,
  { label: 'OTel NodeSDK', packageName: '@opentelemetry/sdk-node' },
  {
    label: 'OTel HTTP instrumentation',
    packageName: '@opentelemetry/instrumentation-http',
  },
  {
    label: 'OTel undici instrumentation',
    packageName: '@opentelemetry/instrumentation-undici',
  },
];

const FORBIDDEN_ACP_PACKAGES = [
  ...FORBIDDEN_ACP_UI_PACKAGES,
  ...FORBIDDEN_ACP_TELEMETRY_PACKAGES,
  // undici loads behind dynamic import()s at its use sites (issue #7264
  // candidate 4); a static re-import anywhere in the ACP closure would pull
  // ~1 MiB per bundled copy back into every cold start.
  // 日本語: undici は使用箇所の動的 import() の後ろで読み込まれる（issue #7264 の候補 4）。
  // ACP の依存範囲のどこかで静的に再 import すると、バンドル内コピー 1 つあたり約 1 MiB が
  // 毎回のコールドスタートに戻ってきてしまう。
  { label: 'undici vendor package', packageName: 'undici' },
  // Provider implementations and MCP discovery load the Google GenAI SDK on
  // first use (issue #7264 candidate 3). Keep the SDK out of the ACP bootstrap
  // closure.
  // 日本語: プロバイダー実装と MCP のサーバー探索は Google GenAI SDK を初回使用時に読み込む
  // （issue #7264 の候補 3）。SDK を ACP の起動時依存範囲に入れないこと。
  { label: 'Google GenAI SDK', packageName: '@google/genai' },
  // The MCP client loads its Google credential providers only for servers
  // configured with them (issue #16234).
  // 日本語: MCP クライアントは、Google の認証情報プロバイダーを、それを設定したサーバーに
  // 対してだけ読み込む（issue #16234）。
  { label: 'Google auth library', packageName: 'google-auth-library' },
  // Encoding tables, terminal emulation, and git orchestration load at their
  // first real use (issue #7264 candidate 5).
  // 日本語: 文字コード表、端末エミュレーション、git 操作は、実際に初めて使うときに読み込む（issue #7264 の候補 5）。
  { label: 'iconv-lite encoding tables', packageName: 'iconv-lite' },
  { label: 'xterm headless runtime', packageName: '@xterm/headless' },
  { label: 'simple-git runtime', packageName: 'simple-git' },
  { label: 'comment-json parser', packageName: 'comment-json' },
  { label: 'esprima parser', packageName: 'esprima' },
  {
    label: 'jsonc-parser UMD build',
    packageName: 'jsonc-parser/lib/umd',
  },
];

// 【補足】Windows の `\` を `/` に揃え、先頭の `./` を取り除いてパス比較を安定させる。
export function normalizeMetafilePath(filePath) {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function inputMatchesSuffix(input, suffix) {
  const normalizedInput = normalizeMetafilePath(input);
  return normalizedInput === suffix || normalizedInput.endsWith(`/${suffix}`);
}

function inputMatchesAnySuffix(input, suffixes) {
  return suffixes.some((suffix) => inputMatchesSuffix(input, suffix));
}

// 【補足】入力パスが node_modules/<packageName>/ 配下か（ネストした node_modules も含む）を判定する。
function inputMatchesPackage(input, packageName) {
  const normalizedInput = normalizeMetafilePath(input);
  const marker = `node_modules/${packageName}/`;
  return (
    normalizedInput === `node_modules/${packageName}` ||
    normalizedInput.includes(marker)
  );
}

function normalizeOutputs(metafile) {
  return new Map(
    Object.entries(metafile.outputs ?? {}).map(([outputPath, output]) => [
      normalizeMetafilePath(outputPath),
      output,
    ]),
  );
}

// 【補足】SERVE_PRE_LISTEN_ROOTS の各起点モジュールが、どの出力チャンクに入ったかを探す。
// 1 つでも見つからなければ（ファイル移動やメタファイルの古さが原因）、案内付きで例外にする。
function findServePreListenRootOutputs(outputs) {
  const rootOutputs = [];
  const missingRoots = [];

  for (const root of SERVE_PRE_LISTEN_ROOTS) {
    let matchedOutput;
    for (const [outputPath, output] of outputs) {
      for (const input of Object.keys(output.inputs ?? {})) {
        if (inputMatchesAnySuffix(input, root.suffixes)) {
          matchedOutput = outputPath;
          break;
        }
      }
      if (matchedOutput) break;
    }

    if (matchedOutput) {
      rootOutputs.push(matchedOutput);
    } else {
      missingRoots.push(`${root.label} (${root.suffixes.join(' or ')})`);
    }
  }

  if (missingRoots.length > 0) {
    throw new Error(
      'Could not find bundled outputs for serve pre-listen roots:\n' +
        missingRoots.map((root) => `- ${root}`).join('\n') +
        `\nRun \`${METAFILE_BUILD_COMMAND}\` to produce the metafile.`,
    );
  }

  return [...new Set(rootOutputs)];
}

// 【補足】起点チャンクから「静的 import だけ」を辿って到達できるチャンク集合（closure）を
// 幅優先探索（BFS）で求める。外部モジュールと動的 import() は辿らない＝遅延読み込みなので許容。
// parent は各チャンクを最初に発見した親チャンクで、エラー時に import 経路を復元するのに使う。
function collectStaticClosure(outputs, entryOutputs) {
  const queue = [...entryOutputs];
  const closure = new Set(queue);
  const parent = new Map();

  for (let i = 0; i < queue.length; i++) {
    const outputPath = queue[i];
    const output = outputs.get(outputPath);
    for (const bundledImport of output?.imports ?? []) {
      if (bundledImport.external) continue;
      if (bundledImport.kind === 'dynamic-import') continue;

      const importedOutput = normalizeMetafilePath(bundledImport.path);
      if (!outputs.has(importedOutput) || closure.has(importedOutput)) {
        continue;
      }

      closure.add(importedOutput);
      parent.set(importedOutput, outputPath);
      queue.push(importedOutput);
    }
  }

  return { closure, parent };
}

// 【補足】parent を逆に辿り、起点 → … → 問題チャンク の import 経路を配列で返す（エラー表示用）。
function buildImportPath(entryOutputs, outputPath, parent) {
  const roots = new Set(entryOutputs);
  const reversed = [outputPath];
  let current = outputPath;
  while (!roots.has(current)) {
    current = parent.get(current);
    if (!current) break;
    reversed.push(current);
  }
  return reversed.reverse();
}

export function findAcpImportBoundaryOffenders(metafile) {
  return findRootClosureOffenders(
    metafile,
    ACP_RUNTIME_ROOT,
    FORBIDDEN_ACP_PACKAGES,
  );
}

export function findSdkImplProtocolOffenders(metafile) {
  return findRootClosureOffenders(
    metafile,
    SDK_IMPL_ROOT,
    FORBIDDEN_OTLP_PROTOCOL_PACKAGES,
  );
}

// 【補足】検査 2・3 の共通処理: 起点モジュールを含むチャンクを探し、その静的依存範囲の中で
// 禁止パッケージを含むチャンクを列挙する（同じラベル×チャンクは 1 回だけ報告）。
function findRootClosureOffenders(metafile, root, forbiddenPackages) {
  const outputs = normalizeOutputs(metafile);
  let entryOutput;

  for (const [outputPath, output] of outputs) {
    const inputs = Object.keys(output.inputs ?? {});
    if (inputs.some((input) => inputMatchesAnySuffix(input, root.suffixes))) {
      entryOutput = outputPath;
      break;
    }
  }

  if (!entryOutput) {
    throw new Error(
      `Could not find bundled output for ${root.label} ` +
        `(${root.suffixes.join(' or ')}).\n` +
        `Run \`${METAFILE_BUILD_COMMAND}\` to produce the metafile.`,
    );
  }

  const entryOutputs = [entryOutput];
  const { closure, parent } = collectStaticClosure(outputs, entryOutputs);
  const offenders = [];
  const seen = new Set();

  for (const outputPath of closure) {
    const output = outputs.get(outputPath);
    for (const input of Object.keys(output?.inputs ?? {})) {
      const match = forbiddenPackages.find(({ packageName }) =>
        inputMatchesPackage(input, packageName),
      );
      if (!match) continue;
      const key = `${match.label}\0${outputPath}`;
      if (seen.has(key)) continue;
      seen.add(key);

      offenders.push({
        label: match.label,
        matchedInput: normalizeMetafilePath(input),
        outputPath,
        bytes: output?.bytes ?? 0,
        importPath: buildImportPath(entryOutputs, outputPath, parent),
      });
    }
  }

  return offenders;
}

// 【補足】検査 1: serve の listen 前の起点群から辿れる範囲に、禁止ソースまたは禁止 vendor パッケージが
// 含まれていないかを調べ、違反（offender）の一覧を返す。
export function findServeFastPathBundleOffenders(metafile) {
  const outputs = normalizeOutputs(metafile);
  const entryOutputs = findServePreListenRootOutputs(outputs);
  const { closure, parent } = collectStaticClosure(outputs, entryOutputs);
  const offenders = [];
  const seen = new Set();

  for (const outputPath of closure) {
    const output = outputs.get(outputPath);
    const inputs = Object.keys(output?.inputs ?? {});

    for (const input of inputs) {
      const sourceMatch = FORBIDDEN_SOURCE_INPUTS.find(({ suffixes }) =>
        inputMatchesAnySuffix(input, suffixes),
      );
      if (sourceMatch) {
        addOffender(
          sourceMatch.label,
          normalizeMetafilePath(input),
          outputPath,
        );
      }

      const vendorMatch = FORBIDDEN_VENDOR_PACKAGES.find(({ packageName }) =>
        inputMatchesPackage(input, packageName),
      );
      if (vendorMatch) {
        addOffender(
          vendorMatch.label,
          normalizeMetafilePath(input),
          outputPath,
        );
      }
    }
  }

  return offenders;

  function addOffender(label, matchedInput, outputPath) {
    const key = `${label}\0${matchedInput}\0${outputPath}`;
    if (seen.has(key)) return;
    seen.add(key);
    offenders.push({
      label,
      matchedInput,
      outputPath,
      bytes: outputs.get(outputPath)?.bytes ?? 0,
      importPath: buildImportPath(entryOutputs, outputPath, parent),
    });
  }
}

// 【補足】違反一覧を「ラベル / 入力 / 出力チャンクとサイズ / 静的 import 経路」の人が読める形に整形する。
export function formatServeFastPathBundleOffenders(offenders) {
  return offenders
    .map((offender) => {
      const importPath = offender.importPath.join(' -> ');
      return [
        `- ${offender.label}`,
        `  input: ${offender.matchedInput}`,
        `  output: ${offender.outputPath} (${offender.bytes} bytes)`,
        `  static path: ${importPath}`,
      ].join('\n');
    })
    .join('\n');
}

function readMetafile(metafilePath) {
  if (!existsSync(metafilePath)) {
    throw new Error(
      `Missing esbuild metafile at ${metafilePath}. ` +
        `Run \`${METAFILE_BUILD_COMMAND}\` to produce it.`,
    );
  }

  try {
    return JSON.parse(readFileSync(metafilePath, 'utf8'));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Invalid esbuild metafile at ${metafilePath}: ${reason}. ` +
        `Run \`${METAFILE_BUILD_COMMAND}\` to regenerate it.`,
    );
  }
}

// 【補足】以下の check* 関数はメタファイルを読んで各検査を実行し、{ ok, offenders } を返す公開 API。
// 引数は分割代入＋既定値で、テストからは metafilePath だけ差し替えられる。
export function checkServeFastPathBundle({
  metafilePath = DEFAULT_METAFILE_PATH,
} = {}) {
  const offenders = findServeFastPathBundleOffenders(
    readMetafile(metafilePath),
  );
  return { ok: offenders.length === 0, offenders };
}

export function checkAcpImportBoundary({
  metafilePath = DEFAULT_METAFILE_PATH,
} = {}) {
  const offenders = findAcpImportBoundaryOffenders(readMetafile(metafilePath));
  return { ok: offenders.length === 0, offenders };
}

export function checkSdkImplProtocolBoundary({
  metafilePath = DEFAULT_METAFILE_PATH,
} = {}) {
  const offenders = findSdkImplProtocolOffenders(readMetafile(metafilePath));
  return { ok: offenders.length === 0, offenders };
}

/**
 * `cli.ts` bootstraps only when it is the main module, comparing
 * `import.meta.url` against `process.argv[1]`. The bundle is built with
 * `splitting: true`, so a *static* `import ... from './cli.js'` in any module
 * the entry loads lazily (e.g. `llm.tsx`) makes esbuild move the entry's
 * body into a shared chunk and leave `dist/cli.js` as a re-export stub. Inside
 * a chunk that comparison can never hold, so the bundled CLI exits 0 without
 * running anything — with `tsc`, eslint and every src-based unit test still
 * green. Assert the entry module still compiles into the entry output.
 *
 * 日本語
 * `cli.ts` は自身がメインモジュールのときだけ起動処理を行い、その判定は `import.meta.url` と
 * `process.argv[1]` の比較で行う。バンドルは `splitting: true`（コード分割）でビルドされるので、
 * エントリが遅延読み込みするモジュール（例: `llm.tsx`）のどれかが `import ... from './cli.js'` を
 * 「静的に」書くと、esbuild はエントリ本体を共有チャンクへ移し、`dist/cli.js` を再 export だけの
 * スタブにしてしまう。チャンクの中ではその比較は決して成立しないので、バンドルされた CLI は
 * 何も実行せずに終了コード 0 で終わる — しかも `tsc`、eslint、src ベースの単体テストはすべて緑のまま。
 * そこで、エントリモジュールがまだエントリ出力の中にコンパイルされていることをアサートする。
 */
export function checkEntryBootstrapIntact({
  metafilePath = DEFAULT_METAFILE_PATH,
} = {}) {
  const metafile = readMetafile(metafilePath);
  const output = metafile?.outputs?.[ENTRY_OUTPUT];
  if (!output) {
    throw new Error(
      `Missing ${ENTRY_OUTPUT} in the esbuild metafile at ${metafilePath}. ` +
        `Run \`${METAFILE_BUILD_COMMAND}\` to regenerate it.`,
    );
  }

  const inputs = Object.keys(output.inputs ?? {});
  return { ok: inputs.includes(ENTRY_INPUT), inputs };
}

// 【補足】CLI エントリポイント。4 つの検査をすべて実行し（途中で止めない）、1 つでも失敗すれば
// 終了コード 1 にする。メタファイルの欠落などの例外もメッセージを出して 1 で終わる。
function main() {
  try {
    const serveResult = checkServeFastPathBundle();
    if (!serveResult.ok) {
      console.error(
        'Serve fast-path bundle closure includes pre-listen runtime modules:\n' +
          formatServeFastPathBundleOffenders(serveResult.offenders),
      );
      process.exitCode = 1;
    }

    const acpResult = checkAcpImportBoundary();
    if (!acpResult.ok) {
      console.error(
        'ACP static import closure includes forbidden runtime modules:\n' +
          formatServeFastPathBundleOffenders(acpResult.offenders),
      );
      process.exitCode = 1;
    }

    const sdkImplResult = checkSdkImplProtocolBoundary();
    if (!sdkImplResult.ok) {
      console.error(
        'Telemetry sdk-impl static closure includes OTLP protocol chain modules:\n' +
          formatServeFastPathBundleOffenders(sdkImplResult.offenders),
      );
      process.exitCode = 1;
    }

    const entryResult = checkEntryBootstrapIntact();
    if (!entryResult.ok) {
      console.error(
        `${ENTRY_OUTPUT} no longer contains ${ENTRY_INPUT} — esbuild code ` +
          'splitting hoisted the entry into a shared chunk, so its\n' +
          '`import.meta.url === pathToFileURL(process.argv[1]).href` guard ' +
          'can never match and the bundled CLI\nwould exit 0 without running. ' +
          'Cause: a module the entry loads lazily now statically imports ' +
          "'./cli.js'.\nMove the shared helper into a leaf module and import " +
          `that from both sides instead.\nCurrent ${ENTRY_OUTPUT} inputs: ` +
          `${entryResult.inputs.length === 0 ? '(none)' : entryResult.inputs.join(', ')}`,
      );
      process.exitCode = 1;
    }

    if (serveResult.ok && acpResult.ok && sdkImplResult.ok && entryResult.ok) {
      console.log('Startup bundle closure checks passed.');
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

// 【補足】直接実行されたときだけ main() を呼ぶ（テストからの import では実行しない）。
if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  main();
}
