/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * ファイルを使うサブエージェントの設定層です。
 * エージェントランタイムの上にファイルベースの設定を実装し、サブエージェント機能の土台を提供します。
 * @fileoverview Subagents — file-based configuration layer.
 *
 * This module provides the foundation for the subagents feature by implementing
 * a file-based configuration system that builds on the agent runtime.
 *
 */

// Core types and interfaces
//
// 日本語
// 中核となる型とインターフェースです。
export type {
  SubagentConfig,
  SubagentLevel,
  SubagentRuntimeConfig,
  ValidationResult,
  ListSubagentsOptions,
  CreateSubagentOptions,
} from './types.js';

// `SubagentErrorCode` is both a value (the const enum-like object used
// at runtime) and a type. Re-export both shapes so callers like the
// `qwen serve` workspace-agents route can use it as a value without
// reaching into `./types.js` directly.
//
// 日本語
// SubagentErrorCode は実行時に定数列挙型のように使うオブジェクトであり、型としても使います。
// 両方の形を再エクスポートすると、
// qwen serve のワークスペース内エージェント用ルートなどが値として使う際に、
// ./types.js を直接参照する必要がありません。
export { SubagentError, SubagentErrorCode } from './types.js';

// Built-in agents registry
//
// 日本語
// 組み込みエージェントのレジストリです。
export {
  BuiltinAgentRegistry,
  DEFAULT_BUILTIN_SUBAGENT_TYPE,
  REVIEW_BUILTIN_SUBAGENT_TYPE,
} from './builtin-agents.js';

// Validation system
//
// 日本語
// 検証機能です。
export { SubagentValidator } from './validation.js';

// NOTE: declarative-agent schema helpers (e.g.
// claudePermissionModeToApprovalMode, parseMaxTurns, isPermissionMode)
// live in `agent-frontmatter-schema.ts` and are intentionally NOT
// re-exported here — they are internal to the `SubagentManager` /
// `claude-converter` parse paths and locking their names in the
// package's public API would constrain follow-up schema changes.
// Re-introduce specific exports here when a cross-package caller actually
// needs them.
//
// 日本語
// 宣言型エージェントのスキーマ用ヘルパーについての注意です。
// claudePermissionModeToApprovalMode、parseMaxTurns、isPermissionMode などは、
// agent-frontmatter-schema.ts で定義し、ここでは意図的に再エクスポートしていません。
// SubagentManager と claude-converter の解析処理の内部で使うためです。
// パッケージの公開 API に含めて名前を固定すると、
// 今後のスキーマ変更が制約されます。
// 別パッケージの呼び出し側で必要になったときに、
// 必要なエクスポートだけをここへ追加します。

// Main management class
//
// 日本語
// 主要な管理クラスです。
export { SubagentManager } from './subagent-manager.js';
