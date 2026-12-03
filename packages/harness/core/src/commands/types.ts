/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PartListUnion } from '@google/genai';
import type { Message } from '../protocol/transcript/message.js';
import type { DirectSkillActivation } from '../skills/selectedSkillActivation.js';

// 【補足】このファイルの役割: スラッシュコマンドの action が返す「次に何をするか」の型定義。
// CLI 側（packages/harness/cli/src/ui/hooks/slashCommandProcessor.ts、
// nonInteractiveCliCommands.ts など）がこの戻り値の `type` で分岐し、
// ツール実行 / メッセージ表示 / 履歴の差し替え / プロンプト送信のいずれかを行う。
// init.ts・review.ts もここの SubmitPromptActionReturn を返す。
/**
 * The return type for a command action that results in scheduling a tool call.
 * （ツール呼び出しのスケジュールをもたらすコマンドアクションの戻り値型。）
 */
export interface ToolActionReturn {
  type: 'tool';
  toolName: string;
  toolArgs: Record<string, unknown>;
  /**
   * Optional content to be submitted as a prompt to the Gemini model
   * after the tool call completes.
   *
   * 日本語
   * ツール呼び出しの完了後に、プロンプトとしてモデル（元は Gemini 向けの記述）へ送る任意の内容。
   */
  postSubmitPrompt?: PartListUnion;
}

/**
 * The return type for a command action that results in a simple message
 * being displayed to the user.
 *
 * 日本語
 * ユーザーに単純なメッセージを表示するだけのコマンドアクションの戻り値型。
 */
export interface MessageActionReturn {
  type: 'message';
  messageType: 'info' | 'warning' | 'error';
  content: string;
}

/**
 * The return type for a command action that results in replacing
 * the entire conversation history.
 *
 * 日本語
 * 会話履歴全体を差し替えるコマンドアクションの戻り値型（/resume 等）。
 * 【補足】HistoryType はジェネリクスの型パラメータで、既定値 unknown を持つ（Java の <T> と違い既定型を指定できる）。
 * history は UI 表示用、clientHistory はモデルに送る実際の履歴で、両者は別物。
 */
export interface LoadHistoryActionReturn<HistoryType = unknown> {
  type: 'load_history';
  history: HistoryType;
  /** 会话所有者持有的真实历史，独立于 UI 展示历史。 （セッション所有者が保持する実際の履歴。UI 表示用の履歴とは独立している。） */
  clientHistory: readonly Message[];
}

/**
 * The return type for a command action that should immediately submit
 * content as a prompt to the Gemini model.
 *
 * 日本語
 * 内容をただちにプロンプトとしてモデル（元は Gemini 向けの記述）へ送信するコマンドアクションの戻り値型。
 */
export interface SubmitPromptActionReturn {
  type: 'submit_prompt';
  content: PartListUnion;
  /**
   * When true, the submitted prompt is treated as a synthetic/meta message
   * (not real user input). It will be recorded in the transcript but hidden
   * from the default conversation view and from resume history rendering.
   *
   * 日本語
   * true のとき、送信されるプロンプトは合成された／メタなメッセージ（実際のユーザー入力ではない）として扱われる。
   * トランスクリプトには記録されるが、既定の会話表示や resume 時の履歴描画には表示されない。
   */
  isMeta?: boolean;
  /**
   * Meta content that is the user's own words, entered in host UI. Auto-mode
   * review reads it as the user, unlike other meta text.
   *
   * 日本語
   * ホスト UI でユーザー自身が入力した言葉であるメタ内容。他のメタテキストと違い、
   * auto モードのレビューはこれをユーザーの発言として読む。
   */
  isUserDecision?: boolean;
  /** Query-scoped tool allowlist (e.g. from plugin command `allowed-tools` frontmatter). （このクエリに限ったツール許可リスト。例: プラグインコマンドの frontmatter の `allowed-tools`。） */
  allowedTools?: string[];
  /** Model override for this query (e.g. from plugin command `model` frontmatter). （このクエリ用のモデル上書き。例: frontmatter の `model`。） */
  model?: string;
  /** Effort level override for this query (e.g. from plugin command `effort` frontmatter). （このクエリ用の effort レベル上書き。例: frontmatter の `effort`。） */
  effort?: string;
  /** Optional attribution for a skill activated directly by a slash command. （スラッシュコマンドで直接起動された skill の帰属情報。任意。） */
  // 【補足】`A & { ... }` は交差型（intersection type）。DirectSkillActivation の全プロパティに加え、
  // activationSource が 'slash_command' 固定であることを要求する。
  skillActivation?: DirectSkillActivation & {
    activationSource: 'slash_command';
  };
}

// 【補足】コマンドアクションの戻り値全体のユニオン型。呼び出し側は `type` で switch して処理を分ける。
export type CommandActionReturn<HistoryType = unknown> =
  | ToolActionReturn
  | MessageActionReturn
  | LoadHistoryActionReturn<HistoryType>
  | SubmitPromptActionReturn;

/**
 * Picks the query-scoped overrides (allowedTools / model / effort) from any
 * object that exposes them, returning only fields that are actually set.
 *
 * Centralises the conditional-spread pattern used by every slash-command
 * call-site that forwards plugin/skill frontmatter to the agent loop.
 *
 * 日本語
 * クエリ単位の上書き設定（allowedTools / model / effort）を、それらを持つ任意のオブジェクトから取り出し、
 * 実際に値が設定されているフィールドだけを返す。
 *
 * プラグイン／skill の frontmatter をエージェントループへ渡すすべてのスラッシュコマンド呼び出し箇所で
 * 使われる「条件付きスプレッド」パターンを一か所にまとめたもの。
 * 【補足】呼び出し元: packages/harness/cli/src/ui/hooks/slashCommandProcessor.ts、
 * useLocalTuiSessionOrchestrator.ts（`...pickQueryOverrides(result)` の形で展開）。
 * 空配列・空文字は「未設定」とみなして除外するので、上書きしたつもりで既定値を潰すことがない。
 */
export function pickQueryOverrides(src: {
  allowedTools?: string[];
  model?: string;
  effort?: string;
}): { allowedTools?: string[]; model?: string; effort?: string } {
  const out: { allowedTools?: string[]; model?: string; effort?: string } = {};
  if (src.allowedTools?.length) out.allowedTools = src.allowedTools;
  if (src.model) out.model = src.model;
  if (src.effort !== undefined && src.effort !== '') out.effort = src.effort;
  return out;
}
