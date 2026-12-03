/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Entry point for programmatically registered built-in skills.
 *
 * Unlike static SKILL.md files in `builtin/`, skills registered here can
 * have dynamic body generators (`getBody`) and runtime enable/disable
 * callbacks (`isEnabled`).
 *
 * Call `initBundledSkills(skillManager)` after `discoverBuiltinSkills()`
 * during initialization. Programmatic skills have the lowest precedence
 * and can be overridden by user/project skills.
 *
 * 日本語
 * プログラムから登録する組み込みスキル（bundled skill）のエントリポイント。
 *
 * `builtin/` 配下の静的な SKILL.md ファイルと違い、ここで登録するスキルは本文を動的に生成する関数
 * （`getBody`）や、実行時に有効/無効を切り替えるコールバック（`isEnabled`）を持てる。
 *
 * 初期化時に `discoverBuiltinSkills()` の後で `initBundledSkills(skillManager)` を呼ぶこと。
 * プログラム登録のスキルは優先度が最も低く、ユーザー/プロジェクトのスキルで上書きできる。
 */

// 【補足】このファイルの役割: /simplify・/debug・/loop などの組み込みスキルをまとめて登録する。
// 呼び出し元: skills/skillManager.ts のスキル探索処理（initBundledSkills(...) で builder.registerBundledSkill へ渡す）。
// 「スキル」とは、ユーザーが /名前 で呼ぶ（またはモデルが自発的に読み込む）プロンプト本文のこと。
// 各 register*Skill() は名前・説明・本文生成関数などを登録するだけで、実行はスキル呼び出し時に行われる。

import type { Config } from '../../config/config.js';
import type { SkillDefinition } from '@qwen-code/resource';
import { registerSimplifySkill } from './simplify.js';
import { registerDebugSkill } from './debug.js';
import { registerQuestSkill } from './quest.js';
import { registerMemoryTypesSkill } from './memory-types.js';
import { registerRememberSkill } from './remember.js';
import { registerBatchSkill } from './batch.js';
import { registerLoopSkill } from './loop.js';
import { registerMcpConfigSkill } from './mcp-config.js';
import { registerRunSkill } from './run.js';
import { registerVerifySkill } from './verify.js';
import { registerRunSkillGeneratorSkill } from './run-skill-generator.js';
import { registerWorkflowAuthoringSkill } from './workflow-authoring.js';
import { resolveWorktreeEnabled } from '../../config/feature-flags.js';

// 【補足】Omit<T, K> は型 T から指定プロパティを除いた型を作るユーティリティ型。
// skillRoot / isBuiltin / source は登録側（SkillManager）が埋めるので、各スキルは指定しなくてよい。
export type BundledSkillRegistration = Omit<
  SkillDefinition,
  'skillRoot' | 'isBuiltin' | 'source'
>;

/**
 * Minimal interface for registering bundled skills into a discovery snapshot.
 *
 * 日本語
 * バンドルスキルを探索結果のスナップショット（discovery snapshot）へ登録するための最小限のインターフェース。
 * 【補足】SkillManager 本体に依存せず、テストでは偽の registrar を渡して登録内容を検証できる。
 */
export interface BundledSkillRegistrar {
  registerBundledSkill(definition: BundledSkillRegistration): void;
}

/**
 * Register all programmatic built-in skills.
 *
 * 日本語
 * プログラム登録する組み込みスキルをすべて登録する。
 *
 * 【補足】条件付きで登録されるもの:
 * - batch: worktree 機能が有効なとき（resolveWorktreeEnabled()）だけ。並列ワーカーが git worktree を前提にするため。
 * - remember / memory-types: config が渡されたときだけ（自動メモリ設定を参照する必要があるため）。
 * config?.getDefaultShellToolName() は、プロンプト内で案内するシェルツール名（環境により異なる）を渡している。
 * `?.` はオプショナルチェーンで、config が undefined なら呼び出さず undefined を返す。
 */
export function initBundledSkills(
  registrar: BundledSkillRegistrar,
  config?: Config,
): void {
  registerSimplifySkill(registrar);
  registerDebugSkill(registrar);
  registerQuestSkill(registrar);
  if (resolveWorktreeEnabled()) {
    registerBatchSkill(registrar);
  }
  registerMcpConfigSkill(registrar, config?.getDefaultShellToolName());
  if (config) {
    registerRememberSkill(registrar, config);
    registerMemoryTypesSkill(registrar, config);
  }
  registerLoopSkill(registrar);
  registerRunSkill(registrar, config?.getDefaultShellToolName());
  registerVerifySkill(registrar, config?.getDefaultShellToolName());
  registerRunSkillGeneratorSkill(registrar, config?.getDefaultShellToolName());
  registerWorkflowAuthoringSkill(registrar);
}
