/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import {
  isToolHiddenBehindToolSearch,
  toolSearchBridgeSentence,
} from '../skills/bundled-reference.js';
import {
  resolveWorkflowAuthoringSurface,
  WORKFLOW_AUTHORING_SKILL_NAME,
  type WorkflowAuthoringSurface,
} from '../skills/workflow-authoring-skill.js';
import { ToolDisplayNames, ToolNames } from '../tools/tool-names.js';
import type { WorkflowTool } from '../tools/workflow/workflow.js';
import { subagentNameContext } from '../utils/subagentNameContext.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('WORKFLOW_INTENT');

// 【補足】このファイルの役割: ユーザーのメッセージに「workflow」や「ultracode」というキーワードが含まれていたら、
// モデルに Workflow ツール（複数ステップ・サブエージェントをスクリプトで編成する仕組み）の利用を促す
// システムリマインダー（<system-reminder>…</system-reminder>）を生成する。
// 主な呼び出し元:
//   - resolveWorkflowIntent(): packages/core/src/core/client.ts（送信前にリマインダーを付加）、
//     packages/cli/src/ui/AppContainer.tsx、packages/cli/src/acp-integration/session/Session.ts
//   - resolveWorkflowContext(): packages/core/src/config/config.ts
//   - buildWorkflowSteeringNotice(): packages/core/src/core/workflow-mode.ts（ワークフローモード用の文面にも流用）
// 設定でワークフロー機能やキーワード起動が無効なとき、サブエージェント内の実行のときは何もしない。

// 【補足】人間（ユーザー）が入力したプロンプトのテキスト。
export interface HumanPromptInput {
  readonly text: string;
}

// 【補足】どちらのキーワードでリマインダーが発動したか。
export type WorkflowIntentTrigger = 'workflow' | 'ultracode';

// 【補足】resolveWorkflowIntent() の結果。reminder はプロンプトに付け加えるシステムリマインダー全文。
export interface WorkflowIntent {
  readonly trigger: WorkflowIntentTrigger;
  readonly reminder: string;
}

// 【補足】単語の前後に付いた句読点・引用符・括弧を取り除くための正規表現（例: "(workflow)," → "workflow"）。
const EDGE_PUNCTUATION = /^[.,!?;:'"()[\]{}<>]+|[.,!?;:'"()[\]{}<>]+$/g;

// 【補足】空白で区切った単語のいずれかが、前後の記号を除いて（大文字小文字を無視して）"workflow" と
// 完全一致するか。"workflows" や "my-workflow" のような語は一致しない。
export function detectWorkflowKeyword(text: string): boolean {
  return text
    .toLowerCase()
    .split(/\s+/)
    .some((token) => token.replace(EDGE_PUNCTUATION, '') === 'workflow');
}

// 【補足】引用・括弧の開始文字 → 対応する終了文字。この範囲内に書かれた ultracode は（引用・コード・タグとして
// 言及しているだけとみなして）キーワード扱いしない。
const CLOSING_DELIMITERS: Readonly<Record<string, string>> = {
  '`': '`',
  '"': '"',
  "'": "'",
  '(': ')',
  '[': ']',
  '{': '}',
  '<': '>',
};

// 【補足】文字が「単語の構成文字」（任意言語の文字・数字・アンダースコア）か。`\p{L}` / `\p{N}` は
// Unicode プロパティエスケープで、`u` フラグが必要。日本語の文字も \p{L} に含まれる。
const isWordCharacter = (character: string | undefined): boolean =>
  character !== undefined && /[\p{L}\p{N}_]/u.test(character);

// 【補足】ユーザーが "ultracode" をキーワードとして使ったかを判定する。誤検出を避けるため次を除外する:
//   - スラッシュコマンド（先頭が '/'）
//   - 引用符・バッククォート・括弧・HTML 風タグの内側にあるもの（1 回目のループで範囲を集める）
//     ※ アポストロフィ（'）は単語の途中（don't 等）なら引用の開始・終了とみなさない
//   - パスや URL・オプションの一部（直前が / \ -、直後が / \ ? -）
//   - ファイル名の一部（直後が '.' に続く単語文字、例: ultracode.ts）
// 処理は 2 段階: 1) 引用範囲 quotedRanges を左から収集、2) 単語境界 \b で囲まれた ultracode の各出現について、
// 引用範囲内か・周囲の文字が除外条件に当たるかを調べ、どの除外条件にも当たらない出現が 1 つでもあれば true。
export function detectUltracodeKeyword(text: string): boolean {
  if (text.startsWith('/') || !/ultracode/i.test(text)) return false;
  const quotedRanges: Array<readonly [number, number]> = [];
  let opener: string | undefined;
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    // 【補足】引用・括弧の内側にいる間は、対応する終了文字を探す。'[' の中で再び '[' が来たら開始位置を
    // 内側に付け替える（ネストは追跡せず、最も内側の範囲だけを記録する）。
    if (opener !== undefined) {
      if (opener === '[' && character === '[') {
        start = index;
      } else if (
        character === CLOSING_DELIMITERS[opener] &&
        !(opener === "'" && isWordCharacter(text[index + 1]))
      ) {
        quotedRanges.push([start, index]);
        opener = undefined;
      }
      // 【補足】引用の外では開始文字を探す。'<' は直後が英字か '/' のとき（タグらしいとき）だけ、
      // "'" は直前が単語文字でないときだけ開始とみなす（"a < b" や "it's" を誤認しないため）。
    } else if (
      (character === '<' && /[a-z/]/i.test(text[index + 1] ?? '')) ||
      (character === "'" && !isWordCharacter(text[index - 1])) ||
      (character !== '<' &&
        character !== "'" &&
        Object.hasOwn(CLOSING_DELIMITERS, character))
    ) {
      opener = character;
      start = index;
    }
  }

  // 【補足】引用範囲も出現位置も左から順に並んでいるので、範囲のインデックスを進めるだけで照合できる
  // （二重ループにしない、マージ処理と同じ考え方）。
  let quotedRangeIndex = 0;
  for (const match of text.matchAll(/\bultracode\b/gi)) {
    const index = match.index;
    while (
      quotedRangeIndex < quotedRanges.length &&
      quotedRanges[quotedRangeIndex][1] < index
    ) {
      quotedRangeIndex++;
    }
    if (
      quotedRangeIndex < quotedRanges.length &&
      quotedRanges[quotedRangeIndex][0] <= index
    ) {
      continue;
    }
    const end = index + match[0].length;
    if (['/', '\\', '-'].includes(text[index - 1] ?? '')) continue;
    if (['/', '\\', '?', '-'].includes(text[end] ?? '')) continue;
    if (text[end] === '.' && isWordCharacter(text[end + 1])) continue;
    return true;
  }
  return false;
}

// 【補足】モデルへ Workflow ツールの利用を促す案内文（英語のプロンプト文字列）を組み立てる。
// options:
//   trigger           : 冒頭の「ユーザーのメッセージに "…" キーワードが含まれる」に入れる語
//   bridgeWorkflowTool: Workflow ツールが ToolSearch の背後に隠れている場合、その呼び出し方の説明を足す
//   nameOnly          : 名前付き（保存済み・拡張機能の）ワークフローの実行のみ許可するモード。スクリプト作成を促さない
//   introduction      : 冒頭文の差し替え（workflow-mode.ts などが使う）
// surface（ワークフロー作成スキルの提示方法）が 'pointer' 系なら「スクリプトを書く前にスキルを読み込め」と足し、
// 'pointer-via-tool-search' ならスキルツール自体が ToolSearch の背後にあることも説明する。
export function buildWorkflowSteeringNotice(
  surface?: WorkflowAuthoringSurface,
  options: {
    trigger?: WorkflowIntentTrigger;
    bridgeWorkflowTool?: boolean;
    nameOnly?: boolean;
    introduction?: string;
  } = {},
): string {
  const introduction =
    options.introduction ??
    `The user's message includes the "${options.trigger ?? 'workflow'}" keyword. `;
  const parts = [
    introduction +
      (options.nameOnly
        ? 'This session runs named workflows only: if a saved or extension workflow fits ' +
          'this request, run it with the Workflow tool as { name, args }, and ' +
          'do not write a workflow script. If none fits, proceed normally.'
        : 'If this request benefits from orchestrating multiple steps or subagents, strongly prefer ' +
          'the Workflow tool — author a script using phase(), log(), agent(), and ' +
          'parallel()/pipeline() — over ad-hoc sequential tool calls. If a workflow ' +
          'is not a good fit for this request, proceed normally.'),
  ];
  if (options.bridgeWorkflowTool) {
    parts.push(toolSearchBridgeSentence(ToolDisplayNames.WORKFLOW));
  }
  if (options.nameOnly) return parts.join(' ');
  if (surface === 'pointer' || surface === 'pointer-via-tool-search') {
    parts.push(
      `Before writing a script, load the \`${WORKFLOW_AUTHORING_SKILL_NAME}\` ` +
        'skill unless it is already in this conversation.',
    );
  }
  if (surface === 'pointer-via-tool-search') {
    parts.push(toolSearchBridgeSentence(ToolDisplayNames.SKILL));
  }
  return parts.join(' ');
}

// 【補足】案内文の組み立てに必要な、現在の設定から導いた状況（buildWorkflowSteeringNotice の引数になる）。
export interface WorkflowContext {
  surface?: WorkflowAuthoringSurface;
  bridgeWorkflowTool: boolean;
  nameOnly: boolean;
}

// 【補足】Workflow ツールが実際に使える状況かを調べ、使えるならその文脈を返す。使えなければ null。
// null になる条件: ワークフロー機能が無効／ツールレジストリに Workflow ツールが無い／
// Workflow ツールが ToolSearch の背後に隠れているのに ToolSearch か ToolCall ツールのどちらかが無い（呼び出す手段が無い）。
// nameOnly モードではスクリプト作成をさせないので surface は求めない。
export function resolveWorkflowContext(config: Config): WorkflowContext | null {
  if (!config.isWorkflowsEnabled()) return null;
  const registry = config.getToolRegistry();
  const names = registry.getAllToolNames();
  if (!names.includes(ToolNames.WORKFLOW)) return null;
  const bridgeWorkflowTool = isToolHiddenBehindToolSearch(
    config,
    ToolNames.WORKFLOW,
  );
  if (
    bridgeWorkflowTool &&
    (!names.includes(ToolNames.TOOL_SEARCH) ||
      !names.includes(ToolNames.TOOL_CALL))
  ) {
    return null;
  }
  const nameOnly = config.isWorkflowNameOnly();
  const tool = registry.getTool(ToolNames.WORKFLOW) as WorkflowTool | undefined;
  const surface = nameOnly
    ? undefined
    : (tool?.authoringSurface ?? resolveWorkflowAuthoringSurface(config));
  return { surface, bridgeWorkflowTool, nameOnly };
}

// 【補足】ユーザー入力からワークフローの意図を判定し、プロンプトに付け加えるリマインダーを返す入口。
// 手順:
//   1. 入力が空、またはサブエージェント内の実行（subagentNameContext は AsyncLocalStorage で、
//      サブエージェント実行中だけ値を持つ）なら何もしない
//   2. ワークフロー機能とキーワード起動が設定で有効か確認
//   3. ultracode を優先し、次に workflow のキーワードを検出
//   4. resolveWorkflowContext() で Workflow ツールが使えるか確認し、案内文を <system-reminder> で包んで返す
// 設定の読み取り等で例外が起きても、ユーザーの送信を妨げないようデバッグログを出して null を返す。
// 呼び出し元: packages/core/src/core/client.ts、packages/cli/src/ui/AppContainer.tsx、
// packages/cli/src/acp-integration/session/Session.ts。
export function resolveWorkflowIntent(
  config: Config,
  humanInput: HumanPromptInput | undefined,
): WorkflowIntent | null {
  if (!humanInput?.text?.trim() || subagentNameContext.getStore()) return null;
  try {
    if (
      !config.isWorkflowsEnabled() ||
      !config.getWorkflowKeywordTriggerEnabled()
    ) {
      return null;
    }
    const trigger = detectUltracodeKeyword(humanInput.text)
      ? 'ultracode'
      : detectWorkflowKeyword(humanInput.text)
        ? 'workflow'
        : undefined;
    if (!trigger) return null;
    const context = resolveWorkflowContext(config);
    if (!context) return null;
    const { surface, bridgeWorkflowTool, nameOnly } = context;
    return {
      trigger,
      reminder: `<system-reminder>\n${buildWorkflowSteeringNotice(surface, { trigger, bridgeWorkflowTool, nameOnly })}\n</system-reminder>`,
    };
  } catch (error) {
    debugLogger.debug('Workflow keyword intent unavailable:', error);
    return null;
  }
}
