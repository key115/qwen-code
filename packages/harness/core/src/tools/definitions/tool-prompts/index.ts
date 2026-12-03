/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// tool-prompts ディレクトリ内の各「ツール説明文生成関数」をまとめて再エクスポートするバレル（窓口）ファイル。
// model-family-sets/core-tool-set.ts や dynamic-declaration-helpers.ts はここから import する。
// ここで公開される関数はどれも、LLM に渡すツール description（= プロンプト文字列）を返す。
export { getReadFileDescription } from './read-file.js';
export { getWriteFileDescription } from './write-file.js';
export { getReplaceDescription } from './edit.js';
export { getGlobDescription } from './glob.js';
export { getGrepRipgrepDescription } from './grep-ripgrep.js';
export { getGrepLegacyDescription } from './grep-legacy.js';
export { getWebFetchDescription } from './web-fetch.js';
export {
  getAskUserDescription,
  getAskUserPlanPreferenceNote,
  getAskUserAsyncDescription,
  getAskUserAsyncPlanNote,
  getSleepDescription,
} from './ask-user.js';
export { getEnterPlanModeDescription } from './enter-plan-mode.js';
export { getExitPlanModeDescription } from './exit-plan-mode.js';
export { getActivateSkillDescription } from './skill.js';
