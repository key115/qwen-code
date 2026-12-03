/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

// 【補足】このファイルの役割: managed-loop/ 配下の統合テスト（daemon.test.ts / hosted.test.ts）が
// 共有するヘルパー。次の 3 つを提供する。
//   1. mode / loopEnv: どちらのエージェントループ実装でテストするかを環境変数で切り替える設定。
//   2. debugLog(): 起動した CLI が書き出したデバッグログ（*.txt）を読み集める。
//   3. saveEvidence(): テスト中に観測した結果（証跡 = evidence）を JSON ファイルとして保存する。
// CI では .github/workflows/managed-agent-loop.yml がマトリクスで MANAGED_LOOP_MODE を切り替えて
// 同じテストを 2 回走らせ、MANAGED_LOOP_REPORT_DIR に証跡を集める。
// テスト実行設定は integration-tests/vitest.managed-loop.config.ts。

// 【補足】テスト対象のループ実装モード。
//   - 'shared': 統合エージェントループ（unified agent loop）のみ有効
//   - 'kernel': さらにイベントバス版エージェントループ（event bus agent loop）も有効
// `??` は左辺が null/undefined のときだけ右辺を使う演算子（未設定なら 'shared'）。
// 想定外の値はタイプミスとみなし、テストが黙って別モードで走らないようにモジュール読み込み時点で例外にする。

export const mode = process.env['MANAGED_LOOP_MODE'] ?? 'shared';
if (mode !== 'shared' && mode !== 'kernel') {
  throw new Error(`Unknown MANAGED_LOOP_MODE: ${mode}`);
}

// 【補足】テスト対象の CLI プロセスに渡す環境変数。これらの機能フラグは
// packages/cli/src/config/shared-env-keys.ts などで定義・参照される。
// QWEN_DEBUG_LOG_FILE=1 でデバッグログをファイル出力させ、後で debugLog() で読めるようにする。
export const loopEnv = {
  QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP: '1',
  QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP: mode === 'kernel' ? '1' : '0',
  QWEN_DEBUG_LOG_FILE: '1',
};

// 【補足】runtimeDir/debug/ 直下の .txt ファイルを全て読み、改行で連結した 1 つの文字列を返す。
// ディレクトリがまだ無い場合は readdir の失敗を catch して空配列扱いにし、空文字列を返す
// （テストがログ出力前にポーリングしても例外にならないようにするため）。
// Promise.all で複数ファイルを並行して読み込んでいる。
export async function debugLog(runtimeDir: string): Promise<string> {
  const dir = path.join(runtimeDir, 'debug');
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return (
    await Promise.all(
      entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.txt'))
        .map((entry) => readFile(path.join(dir, entry.name), 'utf8')),
    )
  ).join('\n');
}

// 【補足】テストの観測結果を <レポートディレクトリ>/<mode>/<surface>.json に保存する。
// surface は検査対象の入り口（例: 'daemon-acp'、'hosted-agent-core'）を表す名前。
// MANAGED_LOOP_REPORT_DIR 未指定時は '../.qwen/managed-loop-reports'（テストの作業ディレクトリ基準の相対パス）に出す。
// CI ではこの JSON をアーティファクトとして残し、モード間の挙動比較に使う【推測】。
export async function saveEvidence(surface: string, evidence: unknown) {
  const dir = path.resolve(
    process.env['MANAGED_LOOP_REPORT_DIR'] ?? '../.qwen/managed-loop-reports',
    mode,
  );
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, `${surface}.json`),
    JSON.stringify({ mode, surface, evidence }, null, 2),
  );
}
