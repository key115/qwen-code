/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared report primitives for daemon performance test suites (baseline,
 * benchmark, loadtest). Each suite owns its own SnapshotShape and
 * renderMarkdown; this module provides the common building blocks.
 *
 * 日本語
 * デーモン（`qwen serve`）の性能テスト群（ベースライン、ベンチマーク、負荷試験）で共有する
 * レポート用の基本部品。各テストスイートは独自の SnapshotShape（スナップショットの型）と
 * renderMarkdown（Markdown 生成）を持ち、このモジュールは共通の構成要素を提供する。
 */

// 【補足】このファイルの役割: 性能テストの結果を JSON と Markdown の成果物（artifact）として
// 書き出すための小さなユーティリティ集。主な利用元:
//   - integration-tests/cli/qwen-serve-baseline.test.ts（全関数を使用）
//   - integration-tests/cli/qwen-daemon-first-output-benchmark.test.ts（writeSnapshotArtifacts）
// Percentiles 型は _daemon-harness.ts で定義されたパーセンタイル集計結果。
// `import type` は型だけの import で、コンパイル後の JS からは消える（実行時の依存を作らない）。

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Percentiles } from './_daemon-harness.js';

// ---------------------------------------------------------------------------
// Platform info
// ---------------------------------------------------------------------------
// プラットフォーム情報

// 【補足】スナップショットに記録する実行環境の情報。OS・CPU アーキテクチャ・Node.js の
// バージョンが違うと計測値を単純比較できないため、結果と一緒に保存する。

export interface PlatformInfo {
  os: string;
  arch: string;
  nodeVersion: string;
}

export function collectPlatformInfo(): PlatformInfo {
  return {
    os: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
  };
}

// ---------------------------------------------------------------------------
// Output directory resolution
// ---------------------------------------------------------------------------
// 出力ディレクトリの解決

// 【補足】成果物の出力先ディレクトリを決める。
// INTEGRATION_TEST_FILE_DIR（integration-tests/globalSetup.ts が設定する、今回の
// テスト実行用ディレクトリ）があればそれを使い、無ければ
// `<cwd>/.integration-tests/<label>-<タイムスタンプ>` を使う。
// タイムスタンプは ISO 8601 文字列から ':' と '.' と末尾の 'Z' を除いてパスに安全な形にしたもの。
// `??` は左辺が null/undefined のときだけ右辺を使う演算子（空文字はそのまま使われる）。

export function resolveOutputDir(label: string): string {
  const ts = new Date().toISOString().replace(/[:.]/g, '').replace(/Z$/, '');
  return (
    process.env['INTEGRATION_TEST_FILE_DIR'] ??
    path.join(process.cwd(), '.integration-tests', `${label}-${ts}`)
  );
}

// ---------------------------------------------------------------------------
// Percentile formatting
// ---------------------------------------------------------------------------
// パーセンタイルの整形

// 【補足】パーセンタイル集計（p50/p90/p99/平均/件数）を 1 行の文字列にする。
// 集計が無い、またはサンプル数 0 のときは 'n/a' を返す。数値はミリ秒を整数に丸めて表示する。

export function formatPercentiles(p: Percentiles | null | undefined): string {
  return p && p.count > 0
    ? `p50=${p.p50.toFixed(0)} p90=${p.p90.toFixed(0)} p99=${p.p99.toFixed(0)} mean=${p.mean.toFixed(0)} (n=${p.count})`
    : 'n/a';
}

// ---------------------------------------------------------------------------
// Snapshot artifact writer
// ---------------------------------------------------------------------------
// スナップショット成果物の書き出し

// 【補足】outputDir に `<baseName>.json`（snapshot を整形 JSON 化）と
// `<baseName>.md`（markdown 文字列）を同期的に書き出し、ログに JSON のパスを出す。
// snapshot が `unknown` 型なのは、スイートごとに異なる型を受け付けるため（Java の Object に近いが、
// unknown は使う前に型の絞り込みが必要な安全な型）。logTag はログ行の接頭辞。

export function writeSnapshotArtifacts(
  outputDir: string,
  baseName: string,
  snapshot: unknown,
  markdown: string,
  logTag: string,
): void {
  fs.mkdirSync(outputDir, { recursive: true });
  const jsonPath = path.join(outputDir, `${baseName}.json`);
  fs.writeFileSync(jsonPath, JSON.stringify(snapshot, null, 2));
  fs.writeFileSync(path.join(outputDir, `${baseName}.md`), markdown);
  console.log(`[${logTag}] ${baseName}.json written to ${jsonPath}`);
}
