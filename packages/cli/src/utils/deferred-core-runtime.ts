/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: core パッケージ（@qwen-code/qwen-code-core）から、起動直後には不要な
// 一部の値（FatalError / Storage / atomicWriteFile / getGitRepoName）だけを再エクスポートする。
// 呼び出し側は `await import('./utils/deferred-core-runtime.js')` のように動的 import（dynamic import）で
// 必要になった時点で読み込む（cli.ts の handleCriticalError()、utils/cleanup.ts、serve/workspace-registration-store.ts、
// ui/utils/export/collect.ts など）。core のルート import は core 全体を評価して起動・テストが遅くなるため、
// 静的 import を避けて評価を遅延（deferred）させるのが目的。
export {
  FatalError,
  Storage,
  atomicWriteFile,
  getGitRepoName,
} from '@qwen-code/qwen-code-core';
