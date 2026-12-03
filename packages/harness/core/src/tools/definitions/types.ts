/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { type FunctionDeclaration } from '@google/genai';

/**
 * Explicit mapping of all core tools.
 *
 * 日本語
 * すべてのコアツールを明示的に列挙した対応表の型。
 * 【補足】model-family-sets/core-tool-set.ts の CORE_TOOL_SET がこの型を満たす必要があるため、
 * ここにキーを追加すると実装側の追加漏れがコンパイルエラーで分かる。
 * 値が関数型のもの（Bash / ExitPlanMode / Skill）は、呼び出し時に宣言を生成・取得する。
 * Bash の引数 enableBashPtyTools は対話端末（PTY）用ツールを説明に含めるかどうか。
 */
export interface CoreToolSet {
  Read: FunctionDeclaration;
  Write: FunctionDeclaration;
  Grep: FunctionDeclaration;
  GrepRipgrep: FunctionDeclaration;
  Glob: FunctionDeclaration;
  Bash: (enableBashPtyTools?: boolean) => FunctionDeclaration;
  Edit: FunctionDeclaration;
  WebFetch: FunctionDeclaration;
  TodoWrite: FunctionDeclaration;
  AskUserQuestion: FunctionDeclaration;
  AskUserQuestionAsync: FunctionDeclaration;
  Sleep: FunctionDeclaration;
  EnterPlanMode: FunctionDeclaration;
  ExitPlanMode: () => FunctionDeclaration;
  Skill: () => FunctionDeclaration;
}
