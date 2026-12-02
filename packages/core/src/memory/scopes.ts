/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Valid project-memory partitioning modes. Exported so CLI yargs choices,
 * type declarations, and runtime guards share one source of truth.
 *
 * This module intentionally has NO imports of its own so it can be
 * subpath-imported (`@qwen-code/qwen-code-core/memoryScopes`) without
 * pulling the core barrel — and its 5 MB+ settings/TOML/glob transitive
 * closure — into bundle-critical paths such as the serve pre-listen root.
 *
 * 日本語
 * プロジェクトメモリの分割（パーティション）モードとして有効な値。CLI の yargs の choices、
 * 型宣言、実行時のガードが同じ唯一の定義（single source of truth）を共有できるよう export している。
 *
 * このモジュールは意図的に自前の import を一切持たない。そのためサブパス import
 * （`@qwen-code/qwen-code-core/memoryScopes`）で読み込んでも、core のバレル（barrel）と、
 * その 5 MB 超の推移的依存（settings / TOML / glob 関連）を、serve の listen 前ルートのような
 * バンドル上クリティカルな経路に引き込まずに済む。
 *
 * 【補足】このファイルの役割: メモリのプロジェクトスコープ値の定義のみを置く依存ゼロのモジュール。
 * 主な利用箇所: packages/cli/src/commands/serve.ts、packages/cli/src/serve/run-qwen-serve.ts、
 * packages/core/src/memory/paths.ts。'git-root' は git リポジトリのルート単位、
 * 'workspace' は作業ディレクトリ単位でプロジェクトメモリを分ける。
 */
// 【補足】`as const` で配列を readonly のリテラル型タプルにし、
// `(typeof X)[number]` でその要素型のユニオン 'git-root' | 'workspace' を導出している。
// Java の enum に相当するものを「値の配列」と「型」の両方から 1 か所で定義するイディオム。
export const MEMORY_PROJECT_SCOPES = ['git-root', 'workspace'] as const;
export type MemoryProjectScope = (typeof MEMORY_PROJECT_SCOPES)[number];
