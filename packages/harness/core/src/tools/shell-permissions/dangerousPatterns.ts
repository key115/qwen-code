/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「広い許可ルール（allow rule）を与えると任意コード実行と同等になってしまう」
// コマンド名の一覧を定義する。主な利用先は permissions/permission-modes/auto/dangerous-rules.ts で、
// auto（自動承認）モードに入る際、ユーザー設定の許可ルールのうち `python:*` のような危険な広いルールを
// 検出・無効化するために使われる。これがないと、例えば `python:*` を許可しただけで
// `python -c "import os; os.system('rm -rf ~')"` のような任意コードも安全分類器を通らずに実行されてしまう。

// ============================================================================
// Cross-Platform Code Execution Entry Points
// （Unix / Windows 共通のコード実行の入口）
// ============================================================================

/**
 * Cross-platform code-execution entry points present on both Unix and Windows.
 * Shared to prevent the two lists drifting apart on interpreter additions.
 *
 * These are command prefixes that, when granted as broad allow rules,
 * effectively give the model arbitrary code execution capability.
 *
 * 日本語
 * Unix と Windows の両方に存在する、クロスプラットフォームなコード実行の入口となるコマンド。
 * インタプリタを追加したときに 2 つのリスト（bash 用・PowerShell 用）がずれないよう共通化している。
 *
 * これらは、広い許可ルールとして与えると、実質的にモデルへ任意コード実行能力を与えてしまうコマンドの接頭辞である。
 * 【補足】`as const` を付けると配列が readonly のタプル型になり、要素の型も string ではなく
 * 'python' | 'node' | ... のリテラル型として扱われる（Java の enum 定数に近い使い方ができる）。
 */
export const CROSS_PLATFORM_CODE_EXEC = [
  // Interpreters
  // インタプリタ
  'python',
  'python3',
  'python2',
  'node',
  'deno',
  'tsx',
  'ruby',
  'perl',
  'php',
  'lua',
  // Package runners
  // パッケージ実行ツール（任意のパッケージや package.json のスクリプトを実行できる）
  'npx',
  'bunx',
  'npm run',
  'yarn run',
  'pnpm run',
  'bun run',
  // Shells reachable from both (Git Bash / WSL on Windows, native on Unix)
  // 両方から使えるシェル（Windows では Git Bash / WSL、Unix ではネイティブ）
  'bash',
  'sh',
  // Remote arbitrary-command wrapper (native OpenSSH on Win10+)
  // リモートで任意のコマンドを実行できるラッパー（Windows 10 以降は OpenSSH が標準搭載）
  'ssh',
] as const;

// ============================================================================
// Bash/Unix-Specific Dangerous Patterns
// （bash / Unix 固有の危険パターン）
// ============================================================================

/**
 * Dangerous bash/shell command patterns.
 * Extends the cross-platform list with Unix-shell-specific entries.
 *
 * Commands in this list are considered "dangerous" because broad allow rules
 * for them (e.g., `python:*`, `eval *`) let the model execute arbitrary code,
 * bypassing the safety classifier.
 *
 * 日本語
 * 危険な bash/シェルコマンドのパターン。クロスプラットフォームのリストに Unix シェル固有の項目を追加したもの。
 *
 * このリストのコマンドが「危険」とされるのは、それらに対する広い許可ルール（例: `python:*`, `eval *`）が
 * あると、モデルが安全分類器（safety classifier）を迂回して任意のコードを実行できてしまうため。
 */
export const DANGEROUS_BASH_PATTERNS: readonly string[] = [
  ...CROSS_PLATFORM_CODE_EXEC,
  // Additional Unix shells
  // 追加の Unix シェル
  'zsh',
  'fish',
  // Code execution primitives
  // コード実行のプリミティブ（引数として渡したコマンドをそのまま実行できる）
  'eval',
  'exec',
  'env',
  'xargs',
  // Privilege escalation
  // 権限の昇格
  'sudo',
];
