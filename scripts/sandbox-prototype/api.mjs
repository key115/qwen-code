/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: bwrap（bubblewrap）サンドボックス試作の検証用に、core パッケージの
// TypeScript ソースから必要な API だけを再エクスポート（re-export）する「入口」ファイル。
// scripts/sandbox-prototype/build.mjs が esbuild のエントリーポイントとしてこのファイルを指定し、
// 依存関係ごと 1 つの shell-service.mjs にバンドルする。バンドル結果は同じディレクトリに
// コピーされる verify.mjs から import され、ビルド済みの実コードを使って実機検証される。
// 【補足】`.ts` を直接 import しているが、実行時に Node が読むのではなく esbuild がバンドル時に
// TypeScript を変換するため問題ない（Java でいえばビルド時に依存ソースをまとめて 1 jar にするイメージ）。
export { ShellExecutionService } from '../../packages/core/src/services/shellExecutionService.ts';
export {
  executeBwrap,
  sandboxAsset,
} from '../../packages/core/src/sandbox/bwrap-execution.ts';
export { writeSandboxFile } from '../../packages/core/src/sandbox/file-worker-client.ts';
export { getSandboxFileVersion } from '../../packages/core/src/sandbox/file-version.ts';
export { encodeSandboxWriteRequest } from '../../packages/core/src/sandbox/file-worker-protocol.ts';
