/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Skills feature implementation
 *
 * This module provides the foundation for the skills feature, which allows
 * users to define reusable skill configurations that can be loaded by the
 * model via a dedicated Skills tool.
 *
 * Skills are stored as directories containing a SKILL.md file with YAML
 * frontmatter for metadata. They can be loaded from four levels
 * (precedence: project > user > extension > bundled):
 * - Project-level: `.qwen/skills/`
 * - User-level: `~/.qwen/skills/`
 * - Extension-level: provided by installed extensions
 * - Bundled: built-in skills shipped with qwen-code
 *
 * 日本語
 * スキル機能の実装。
 *
 * このモジュールはスキル機能の土台を提供する。スキルとは、ユーザーが定義できる再利用可能な
 * スキル設定で、専用の Skills ツールを通じてモデルがロードできるものである。
 *
 * スキルは、メタデータ用の YAML フロントマターを持つ SKILL.md を含むディレクトリとして保存される。
 * 4 つのレベルから読み込める（優先順位: project > user > extension > bundled）:
 * - プロジェクトレベル: `.qwen/skills/`
 * - ユーザーレベル: `~/.qwen/skills/`
 * - 拡張機能レベル: インストール済みの拡張機能が提供する
 * - 同梱（bundled）: qwen-code に組み込まれて出荷されるスキル
 */

// 【補足】このファイルの役割: skills ディレクトリの公開 API をまとめるバレル（barrel）ファイル。
// packages/core/src/index.ts が `export * from './skills/index.js'` で再エクスポートし、
// 他パッケージ（packages/cli など）は @qwen-code/qwen-code-core 経由でここに挙がったものを使う。
// ここに無いもの（loop 関連など）は packages/core/src/index.ts で個別に再エクスポートされている。
// `export type { ... }` は型だけの再エクスポートで、コンパイル後の JavaScript からは消える
// （verbatimModuleSyntax 設定下では型と値の export を明示的に分ける必要がある）。

// Core types and interfaces
// 中核となる型とインターフェース
export type {
  SkillConfig,
  SkillLevel,
  SkillValidationResult,
  ListSkillsOptions,
  SkillErrorCode,
} from './types.js';

export {
  SkillError,
  validateSkillName,
  qualifySkillName,
  skillRestrictionNames,
  authoredSkillName,
} from './types.js';

// Main management class
// スキル管理の中心クラス
export { SkillManager } from './skill-manager.js';

// Priority normalization, shared with the `/skills` display sort
// 優先度の正規化。`/skills` の表示順ソートと共有する
export { normalizeSkillPriority } from './skill-load.js';

// Path-based conditional skill activation
// パスに基づく条件付きスキル有効化
export {
  SkillActivationRegistry,
  splitConditionalSkills,
} from './skill-activation.js';

// Project auto-skill lifecycle maintenance
// プロジェクトの自動生成スキルのライフサイクル保守
export * from './skill-curator.js';

// The bundled authoring reference for the Workflow tool, and the decision of
// how it reaches the model: pointed at, inlined in the tool description, or
// withheld because the user turned it off.
// 日本語
// Workflow ツール用の同梱オーサリングリファレンスと、それをモデルへどう届けるかの判定:
// 案内する（ポインター）、ツール説明文にインライン展開する、ユーザーが無効化したので載せない、のいずれか。
export {
  isToolHiddenBehindToolSearch,
  readWorkflowAuthoringReference,
  resolveWorkflowAuthoringRoute,
  resolveWorkflowAuthoringSurface,
  toolSearchBridgeSentence,
  WORKFLOW_AUTHORING_SKILL_NAME,
} from './workflow-authoring-skill.js';
export type {
  WorkflowAuthoringReference,
  WorkflowAuthoringRoute,
  WorkflowAuthoringSurface,
} from './workflow-authoring-skill.js';
