/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Auto-mode AI classifier engine.
 *
 * Sends a compact transcript plus the pending action to an LLM classifier and
 * returns allow/deny. Approval dialogue is supplied by the agent's AutoClassifier
 * view. Other runtime inputs (LLM delegate, user rules, standing instructions)
 * arrive as `ClassifierRuntime`. The auto permission pipeline converts an
 * unavailable classifier into deny when a tool requires classification.
 *
 * 日本語
 * auto モードの AI 分類器エンジン。
 *
 * 簡潔にまとめたトランスクリプト（会話記録）と保留中の操作を LLM 分類器に送り、許可/拒否を返す。
 * 承認の対話履歴はエージェントの AutoClassifier ビューが提供する。その他の実行時入力
 * （LLM 呼び出しの委譲先、ユーザールール、常設の指示）は `ClassifierRuntime` として渡される。
 * auto の権限パイプラインは、分類が必要なツールで分類器が使えない場合、それを拒否に変換する。
 *
 * 【補足】このファイルの役割: auto モード LLM 分類器の中心ロジック。主な内容:
 * - 型定義: 判定結果（AutoModeClassifierResult）、トランスクリプトの型、LLM 呼び出し関数の型など
 * - トランスクリプト構築: 会話メッセージ（Message）を分類器用の記録列に変換
 * - プロンプト構築: classifier-prompt.ts のテンプレートにユーザールールを差し込む
 * - 2 段階判定: 高速判定（fast）→ 必要なら熟考判定（thinking）
 * 呼び出し元: auto-judge.ts の LlmAutoJudge（classifyAutoModeAction）、auto-classifier.ts
 * （createClassifierSnapshot / buildClassifierSystemPrompt）、jev-classifier.ts（型と transcript）。
 * 【注意: 実装との差異】「分類器が使えない場合は拒否に変換」とあるが、現在の auto-classifier-view.ts は
 * 分類器が使えない場合ユーザー確認（ask）に切り替えている（escalateToAsk）。
 */

import {
  ASK_USER_TOOL_NAME,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  READ_FILE_TOOL_NAME,
} from '../../../tools/definitions/base-declarations.js';
import { SHELL_TOOL_NAME } from '../../../tools/tool-names.js';
import type { ToolDenialKind } from '../../../protocol/schemas/common.js';
import {
  APPROVAL_DIALOGUE_PROTOCOL,
  buildClassifierPromptFromSlots,
  FAST_STAGE_SUFFIX,
  THINKING_STAGE_SUFFIX,
} from './classifier-prompt.js';
import {
  buildLlmRecords,
  projectToolInputForLlm,
  renderLlmHistory,
  toolRecordKey,
  toRecordLine,
  type LlmHistoryRecord,
  type TranscriptBlockMark,
} from './llm-transcript.js';
import { estimateTextTokens } from '../../../utils/tokenCalculation.js';
import {
  ClassifierConversation,
  estimateDialogueTokens,
  type ClassifierConversationMessage,
} from './classifier-conversation.js';
import type {
  Message,
  UserMessage,
} from '../../../protocol/transcript/message.js';

// ============================================================================
// Types
// ============================================================================
// 型定義

// 【補足】1 回の分類器リクエストの識別情報（診断ログ用）。
export type ClassifierRequestMetadata = {
  model: string;
  requestId?: string;
  serverRequestId?: string;
  messageId?: string;
};

/** Token usage from one classifier API call. （1 回の分類器 API 呼び出しのトークン使用量） */
export type ClassifierUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
};

/** The route selected for one classification; it does not imply success. （1 回の分類で選ばれた経路。成功したことを意味するわけではない） */
export type AutoModeClassifierDetails = {
  route: 'jev' | 'jev_fallback_llm' | 'llm';
  fallbackReason?: 'jev-input-too-long' | 'jev-unavailable';
};

/**
 * The classifier's verdict on one action, plus the stats it reports.
 * Two-stage: a fast pass, escalating to a thinking pass when it is unsure.
 *
 * 日本語
 * 1 つの操作に対する分類器の判定と、分類器が報告する統計情報。
 * 2 段階: まず高速判定（fast）を行い、確信が持てないときは熟考判定（thinking）に進む。
 *
 * 【補足】判定の本体は shouldBlock と reason。unavailable / parsingError / transcriptTooLong は
 * 「判定できなかった」ことを表し、auto-classifier-view.ts でそれぞれ扱いが分かれる。
 * stage1* / stage2* は各段の診断情報。
 */
export type AutoModeClassifierResult = {
  fallbackReason?: AutoModeClassifierDetails['fallbackReason'];
  thinking?: string;
  shouldBlock: boolean;
  reason: string;
  unavailable?: boolean;
  aborted?: boolean;
  /** Classifier output was present but did not match the required schema. （分類器の出力はあったが、必要なスキーマに合わなかった） */
  parsingError?: boolean;
  /** API returned "prompt is too long" — deterministic, should fall back. （API が「プロンプトが長すぎる」を返した。再試行しても同じなのでフォールバックすべき） */
  transcriptTooLong?: boolean;
  /** The model used for this classifier call （この分類器呼び出しで使ったモデル） */
  model: string;
  usage?: ClassifierUsage;
  durationMs?: number;
  /** Character lengths of the prompt components （プロンプト各部の文字数） */
  promptLengths?: {
    systemPrompt: number;
    toolCalls: number;
    userPrompts: number;
  };
  /** Path where error prompts were dumped （エラー時のプロンプトを書き出したパス） */
  errorDumpPath?: string;
  /** Which stage produced the final decision （最終判定を出した段） */
  stage?: 'fast' | 'thinking';
  /** True when the thinking pass escalated instead of trusting the fast pass. （高速判定を信用せず熟考判定に進んだ場合 true） */
  escalated?: boolean;
  /** The fast pass's verdict label, kept for stage diagnostics. （高速判定の判定ラベル。段ごとの診断用に保持） */
  stage1Verdict?: ClassifierStageVerdictLabel;
  stage1Usage?: ClassifierUsage;
  stage1DurationMs?: number;
  stage1RequestId?: string;
  stage1ServerRequestId?: string;
  stage1MsgId?: string;
  stage2Usage?: ClassifierUsage;
  stage2DurationMs?: number;
  stage2RequestId?: string;
  stage2ServerRequestId?: string;
  stage2MsgId?: string;
};

/**
 * Host-determined provenance of text that is not the user speaking. Absent on
 * a text block, the text is the user's own input.
 *
 * 日本語
 * ユーザー本人の発言ではないテキストの出所（ホストが判定したもの）。text ブロックにこれが無ければ、
 * そのテキストはユーザー自身の入力である。
 * 【補足】compact-summary=会話圧縮の要約、non-user=通知・他エージェントなど（origin に種類）。
 * 分類器は「ユーザーの同意」を判断するので、本当にユーザーが言ったかの区別が重要になる。
 */
export type TranscriptTextSource =
  | { kind: 'compact-summary' }
  | { kind: 'non-user'; origin: string };

/** The options a user answered from, so a bare label keeps its meaning. （ユーザーが回答時に選んだ選択肢の情報。ラベルだけでも意味が通じるように保持する） */
export interface UserAnswerQuestionContext {
  header?: string;
  multiSelect?: boolean;
  options?: Array<{ label: string; description?: string; preview?: string }>;
}

/**
 * A single transcript block for the classifier.
 *
 * 日本語
 * 分類器用トランスクリプトのブロック 1 つ分。
 * 【補足】判別可能なユニオン型。type で種類を区別する:
 * text=発言テキスト、proposal=アシスタントの提案文、user_answer=AskUserQuestion へのホスト検証済み回答、
 * tool_use=ツール呼び出し、outcome=ツール呼び出しの結果（同じ id の呼び出しがどう終わったか）。
 */
export type TranscriptBlock =
  | { type: 'text'; text: string; source?: TranscriptTextSource }
  | { type: 'proposal'; text: string }
  | {
      type: 'user_answer';
      toolUseId: string;
      question: string;
      questionContext?: UserAnswerQuestionContext;
      answer: string | string[];
      notes?: string;
    }
  | { type: 'tool_use'; id?: string; name: string; input: unknown }
  | {
      type: 'outcome';
      id: string;
      name: string;
      input: unknown;
      resultInfo: { outcome: ClassifierToolOutcome };
    };

// 【補足】ツール呼び出しの終わり方。プロンプト（classifier-prompt.ts の FRAMEWORK）で各値の意味を LLM に説明している。
export type ClassifierToolOutcome =
  | 'ok'
  | 'error'
  | 'interrupted'
  | 'rejected-by-user'
  | 'blocked-by-permissions'
  | 'automode-blocked'
  | 'automode-unavailable'
  | 'automode-parsing-error';

/**
 * A transcript entry (one turn in the conversation).
 *
 * 日本語
 * トランスクリプトのエントリ（会話の 1 ターン）。
 */
export type TranscriptEntry = {
  role: 'user' | 'assistant';
  content: TranscriptBlock[];
};

/**
 * Minimal message interface for building transcripts.
 * Compatible with our message types without tight coupling.
 *
 * 日本語
 * トランスクリプト構築用の最小限のメッセージインターフェース。
 * 本体のメッセージ型と互換だが、強く結合しないようにしている。
 */
export interface ClassifierMessage {
  role: 'user' | 'assistant';
  content:
    | string
    | Array<{
        type: string;
        text?: string;
        id?: string;
        name?: string;
        input?: unknown;
        tool_use_id?: string;
        is_error?: boolean;
      }>;
  toolUseResult?: unknown;
  toolDenialKind?: ToolDenialKind | Array<ToolDenialKind | undefined>;
  uuid?: string;
  /** Host-stamped origin, as `MessageOrigin` or its legacy string form. （ホストが付けた出所。`MessageOrigin` かその旧来の文字列形式） */
  origin?: unknown;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  commandMode?: string;
  /** Present when the message is a queued command delivered mid-turn. （ターンの途中で届いたキュー済みコマンドのときに存在する） */
  queuedCommand?: { sourceUuid?: string };
  /** The task a parent agent delegated; written by a model, not the user. （親エージェントが委任したタスク。ユーザーではなくモデルが書いたもの） */
  delegatedTask?: boolean;
  /** Meta text relaying a decision the user made in host UI. （ユーザーがホスト UI 上で行った決定を伝えるメタテキスト） */
  userDecision?: boolean;
}

/**
 * Tool interface for classifier input encoding.
 *
 * 日本語
 * 分類器への入力をエンコードするためのツールインターフェース。
 * 【補足】ツール名からツールを引き、toAutoClassifierInput() で「分類器に見せる形」（例: Bash ならコマンド文字列）に変換する。
 */
export interface ClassifierToolLookup {
  get(
    name: string,
  ): { toAutoClassifierInput(input: unknown): unknown } | undefined;
}

/**
 * Creates an empty classifier tool lookup for callers that only need the
 * transcript/action classifier path and have no tool-specific input projector.
 *
 * 日本語
 * 空のツール参照を作る。トランスクリプト/操作の分類経路だけが必要で、ツール固有の入力変換を持たない
 * 呼び出し元向け。
 */
export function createEmptyToolLookup(): ClassifierToolLookup {
  return {
    get() {
      return undefined;
    },
  };
}

/**
 * The delegate function for invoking the LLM.
 * Decoupled from model inference to keep this module portable and testable.
 *
 * 日本語
 * LLM を呼び出すための委譲関数。
 * モデル推論から切り離すことで、このモジュールを移植しやすくテストしやすくしている。
 * 【補足】実体は classifier-llm.ts の createClassifierInvoke() が作る。テストではモック関数を渡せる。
 */
export type ClassifierInvokeFn = (options: {
  systemPrompt: string;
  userPrompt: string;
  history?: readonly ClassifierConversationMessage[];
  abortSignal: AbortSignal;
  /**
   * Which stage this call serves. The fast pre-pass may only allow, so it is
   * not worth retrying; the thinking pass is authoritative.
   *
   * 日本語
   * この呼び出しがどの段のものか。高速判定は許可しかできないので再試行する価値がない。
   * 熟考判定が最終判断となる。
   */
  stage?: 'fast' | 'thinking';
  onRequestMetadata?: (metadata: ClassifierRequestMetadata) => void;
}) => Promise<{
  shouldBlock: boolean;
  reason: string;
  parsingError?: boolean;
  responseText?: string;
}>;

/**
 * User-supplied classifier customization read from trusted settings.
 *
 * These rules are injected into the classifier's system prompt as SOFT
 * guidance only — they never bypass the classifier. The classifier itself
 * remains the final authority on each decision.
 *
 * Security model (autoMode rules):
 * - Read only from trusted settings sources (userSettings, localSettings).
 * - projectSettings is intentionally excluded: a malicious project could
 *   otherwise inject classifier allow rules to escalate privileges.
 * - Each entry is a natural-language description, length-capped to prevent
 *   prompt pollution.
 *
 * 日本語
 * 信頼できる設定から読み込んだ、ユーザーによる分類器のカスタマイズ。
 *
 * これらのルールは分類器のシステムプロンプトに「ソフトな指針」としてだけ注入され、分類器を迂回することはない。
 * 各判定の最終的な権限は分類器自身にある。
 *
 * セキュリティモデル（autoMode ルール）:
 * - 信頼できる設定ソース（userSettings, localSettings）からのみ読む。
 * - projectSettings は意図的に除外している。そうしないと悪意あるプロジェクトが分類器の allow ルールを
 *   注入して権限昇格できてしまう。
 * - 各エントリは自然言語の説明で、プロンプト汚染を防ぐため長さに上限がある。
 *
 * 【補足】キー名がスネークケース（soft_deny）なのは settings.json の書式に合わせているため。
 * 実際の読み込みは classifier-init.ts（グローバル設定のみ）。
 */
export interface AutoModeUserConfig {
  /** ALLOW exceptions, appended after the built-in ones. （ALLOW 例外。組み込みのものの後ろに追加される） */
  allow?: string[];
  /** SOFT BLOCK rules, appended after the built-in ones. （SOFT BLOCK ルール。組み込みのものの後ろに追加される） */
  soft_deny?: string[];
  /** HARD BLOCK rules, appended after the built-in ones. （HARD BLOCK ルール。組み込みのものの後ろに追加される） */
  hard_deny?: string[];
  /** Environment entries, appended after the built-in defaults. （環境エントリ。組み込みの既定値の後ろに追加される） */
  environment?: string[];
}

/**
 * Delegate that returns user-supplied auto-mode rules. Returns undefined
 * when no trusted settings provide any rules, in which case the prompt
 * falls back to its built-in instructions.
 *
 * 日本語
 * ユーザーが設定した auto モードルールを返す委譲関数。信頼できる設定にルールが 1 つも無ければ
 * undefined を返し、その場合プロンプトは組み込みの指示だけになる。
 */
export type GetAutoModeUserConfigFn = () => AutoModeUserConfig | undefined;

/** Returns the user's own standing instructions, or undefined when none exist. （ユーザー自身の常設の指示を返す。無ければ undefined） */
export type GetAutoModeUserInstructionsFn = () => string | undefined;

/**
 * Per-entry maximum length. Caps total prompt growth and limits the impact
 * of any single malformed entry. Entries longer than this are truncated.
 *
 * 日本語
 * エントリ 1 件あたりの最大長。プロンプト全体の増加を抑え、不正なエントリ 1 件の影響を限定する。
 * これより長いエントリは切り詰められる。
 */
export const AUTO_MODE_RULE_MAX_LENGTH = 200;

/**
 * Maximum number of entries per section. Sections with more entries are
 * truncated. Keeps the system prompt bounded even with adversarial input.
 *
 * 日本語
 * セクションごとの最大エントリ数。それを超える分は切り捨てる。悪意ある入力があっても
 * システムプロンプトの大きさを一定以内に保つ。
 */
export const AUTO_MODE_RULE_MAX_COUNT = 20;

// ============================================================================
// Classifier Runtime (session state, supplied by AutoClassifier)
// ============================================================================
// 分類器ランタイム（セッション状態。AutoClassifier が提供する）

/**
 * The three things a classifier run reads that are session state rather than
 * arguments to the call being judged.
 *
 * `AutoClassifier` builds one per run from the delegates installed on it, so the
 * values are always the current session's: a settings edit or a memory change
 * takes effect on the next call without a restart, and two sessions in one
 * process never read each other's rules.
 *
 * 日本語
 * 分類器の 1 回の実行が読む 3 つのもの。これらは判定対象の呼び出しの引数ではなく、セッションの状態である。
 *
 * `AutoClassifier` が、自分に設定された委譲関数から実行ごとに 1 つ組み立てるので、値は常に
 * 現在のセッションのものになる。設定の編集やメモリの変更は再起動なしで次の呼び出しから反映され、
 * 同じプロセス内の 2 つのセッションが互いのルールを読むことはない。
 */
export interface ClassifierRuntime {
  /** The LLM delegate, or null when the host never wired auto mode up. （LLM 呼び出しの委譲関数。ホストが auto モードを接続していなければ null） */
  readonly invokeFn: ClassifierInvokeFn | null;
  /** The user's own `autoMode` rules, undefined when trusted settings have none. （ユーザー自身の `autoMode` ルール。信頼できる設定に無ければ undefined） */
  readonly userConfig: AutoModeUserConfig | undefined;
  /** The user's standing instructions, undefined when there are none. （ユーザーの常設の指示（AGENTS.md 等）。無ければ undefined） */
  readonly userInstructions: string | undefined;
}

// ============================================================================
// Transcript Building
// ============================================================================
// トランスクリプトの構築

/**
 * Build transcript entries from conversation messages: the shared extraction
 * both classifier adapters read.
 *
 * Who wrote a message is decided from host fields before any text is read.
 * Compaction summaries, notifications, other agents and delegated tasks stay as
 * background tagged with their source; host-generated meta text is dropped.
 * Tool results contribute their outcome whichever message carries them, and
 * tool-result bodies and ordinary assistant prose never enter. With
 * `includeConfirmationContext`, assistant text the user directly replied to is
 * kept as a `proposal` and host-verified answers as `user_answer`.
 *
 * 日本語
 * 会話メッセージからトランスクリプトのエントリを作る。両方の分類器アダプター（LLM と JEV）が読む共通の抽出処理。
 *
 * メッセージを書いたのが誰かは、テキストを読む前にホストが付けたフィールドから決める。
 * 会話圧縮の要約、通知、他エージェント、委任タスクは、出所タグ付きの背景情報として残す。
 * ホストが生成したメタテキストは捨てる。ツール結果は、どのメッセージに載っていても結果（outcome）として
 * 反映するが、ツール結果の本文や通常のアシスタントの文章は決して含めない。
 * `includeConfirmationContext` が有効なら、ユーザーが直接返信したアシスタントの文章を `proposal` として、
 * ホストが検証した回答を `user_answer` として残す。
 *
 * 【補足】ツール結果の本文やアシスタントの文章を入れないのは、それらにプロンプトインジェクションが
 * 仕込まれている可能性があるため（分類器を騙して許可させる攻撃を防ぐ）。
 */
export function buildTranscriptEntries(
  messages: readonly ClassifierMessage[],
  includeConfirmationContext = false,
): TranscriptEntry[] {
  return extractTranscript(messages, includeConfirmationContext).entries;
}

/** The shared transcript, plus where each user-side block came from. （共通トランスクリプトと、ユーザー側の各ブロックの由来） */
// 【補足】処理の流れ:
// 1. resolveMessageSources() で各メッセージの出所（user / assistant / context / excluded / duplicate）を決める。
// 2. user メッセージ: テキストは出所に応じてタグ付きで追加（excluded は捨てる）。tool_result は対応する
//    tool_use を id で引き、エラー・拒否種別などから outcome を判定して outcome ブロックにする。
//    AskUserQuestion の正常結果からはユーザー回答（user_answer）も取り出す。
// 3. assistant メッセージ: ユーザーが直後に返信した文章だけ proposal として残し、あとは tool_use だけ残す。
// 4. 最後に omitRoutineHistoryTools() で Read/Grep などの日常的な参照を取り除く。
// marks は各ユーザーブロックが何番目のメッセージ由来か等を記録し、後段（llm-transcript.ts）が使う。
function extractTranscript(
  messages: readonly ClassifierMessage[],
  includeConfirmationContext: boolean,
): { entries: TranscriptEntry[]; marks: Map<TranscriptBlock, TranscriptBlockMark> } {
  const sources = resolveMessageSources(messages);
  const transcript: TranscriptEntry[] = [];
  const marks = new Map<TranscriptBlock, TranscriptBlockMark>();
  const toolUsesById = new Map<string, { name: string; input: unknown }>();

  for (const [index, msg] of messages.entries()) {
    if (!isClassifierMessage(msg)) continue;
    const source = sources[index];
    if (source.kind === 'duplicate') continue;

    if (msg.role === 'user') {
      const userBlocks: TranscriptBlock[] = [];
      const mark: TranscriptBlockMark = {
        message: index,
        queued: msg.queuedCommand !== undefined,
        decision: msg.userDecision === true,
      };
      const textSource = source.kind === 'context' ? source.source : undefined;
      const pushText = (text: string) => {
        if (!text || source.kind === 'excluded') return;
        const block: TranscriptBlock = textSource
          ? { type: 'text', text, source: textSource }
          : { type: 'text', text };
        marks.set(block, mark);
        userBlocks.push(block);
      };
      if (typeof msg.content === 'string') {
        pushText(msg.content);
      } else if (Array.isArray(msg.content)) {
        const toolResultCount = msg.content.filter(
          (block) => block?.type === 'tool_result',
        ).length;
        let toolResultIndex = 0;
        for (const block of msg.content) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'text' && typeof block.text === 'string') {
            pushText(block.text);
            continue;
          }
          if (
            block.type === 'tool_result' &&
            typeof block.tool_use_id === 'string'
          ) {
            const toolUse = toolUsesById.get(block.tool_use_id);
            const metadataIndex = toolResultIndex++;
            if (!toolUse) continue;

            const toolUseResult = getToolResultMetadata(
              msg.toolUseResult,
              metadataIndex,
              toolResultCount,
            );
            const denialKind = getToolDenialKindMetadata(
              msg.toolDenialKind,
              metadataIndex,
            );
            const outcome = classifyToolOutcome({
              denialKind,
              isError: block.is_error === true,
              toolUseResult,
            });
            // Only the built-in question tool's successful host-produced
            // result can contribute user answers. Never trust model-prefilled
            // answers in tool input or arbitrary tool-result text.
            // ユーザー回答として扱えるのは、組み込みの質問ツールが成功しホストが生成した結果だけ。
            // ツール入力にモデルが事前記入した回答や、任意のツール結果テキストは決して信用しない。
            if (
              includeConfirmationContext &&
              toolUse.name === ASK_USER_TOOL_NAME &&
              (toolResultCount === 1 || Array.isArray(msg.toolUseResult)) &&
              outcome === 'ok'
            ) {
              for (const answer of extractUserAnswers(
                block.tool_use_id,
                toolUse.input,
                toolUseResult,
              )) {
                marks.set(answer, mark);
                userBlocks.push(answer);
              }
            }
            userBlocks.push({
              type: 'outcome',
              id: block.tool_use_id,
              name: toolUse.name,
              input: toolUse.input,
              resultInfo: { outcome },
            });
          }
        }
      }
      if (userBlocks.length > 0) {
        transcript.push({ role: 'user', content: userBlocks });
      }
    } else {
      const blocks: TranscriptBlock[] = [];
      if (
        includeConfirmationContext &&
        isRepliedToByUser(messages, sources, index)
      ) {
        const text =
          typeof msg.content === 'string'
            ? msg.content
            : Array.isArray(msg.content)
              ? msg.content
                  .filter((b) => b?.type === 'text')
                  .map((b) => b.text ?? '')
                  .join('\n')
              : '';
        if (text) blocks.push({ type: 'proposal', text });
      }
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          // Only include tool_use blocks — assistant text is model-authored
          // and could be crafted to influence the classifier's decision.
          // tool_use ブロックだけを含める。アシスタントのテキストはモデルが書いたもので、
          // 分類器の判定に影響を与えるよう細工されている可能性があるため。
          // 【補足】AskUserQuestion の入力は questions だけに絞る（モデルが回答欄を事前記入していても見せない）。
          if (
            block &&
            typeof block === 'object' &&
            block.type === 'tool_use' &&
            block.name
          ) {
            const input =
              includeConfirmationContext && block.name === ASK_USER_TOOL_NAME
                ? {
                    questions: (block.input as { questions?: unknown } | null)
                      ?.questions,
                  }
                : block.input;
            blocks.push({
              type: 'tool_use',
              id: typeof block.id === 'string' ? block.id : undefined,
              name: block.name,
              input,
            });
            if (typeof block.id === 'string') {
              toolUsesById.set(block.id, {
                name: block.name,
                input,
              });
            }
          }
        }
      }
      if (blocks.length > 0) {
        transcript.push({ role: 'assistant', content: blocks });
      }
    }
  }

  return { entries: omitRoutineHistoryTools(transcript), marks };
}

// 【補足】メッセージの出所の分類。context=ユーザー以外の背景情報（要約・通知など）、
// excluded=捨てるホスト生成メタテキスト、duplicate=キュー経由で重複記録された同じ送信。
type MessageSource =
  | { kind: 'assistant' }
  | { kind: 'user' }
  | { kind: 'context'; source: TranscriptTextSource }
  | { kind: 'excluded' }
  | { kind: 'duplicate' };

function isClassifierMessage(msg: unknown): msg is ClassifierMessage {
  if (!msg || typeof msg !== 'object') return false;
  const { role, content } = msg as ClassifierMessage;
  return (role === 'user' || role === 'assistant') && content != null;
}

/**
 * Origins the host stamps on its own meta text inside a turn — skill and
 * command expansions, hook continuations, recovery nudges, SDK synthetic
 * messages. Meta text carrying one of these is host-generated, not typed.
 *
 * 日本語
 * ターン内でホストが自分のメタテキストに付ける出所の種類。スキルやコマンドの展開、フックによる継続、
 * 回復のための促し、SDK の合成メッセージなど。これらが付いたメタテキストはホストが生成したもので、
 * ユーザーが入力したものではない。
 */
const HOST_META_ORIGIN_KINDS = new Set(['human', 'bridge', 'auto-continuation']);

/** Origins that, on non-meta text, mean a user actually submitted it. （メタでないテキストに付いていれば、ユーザーが実際に送信したことを意味する出所） */
const USER_ORIGIN_KINDS = new Set(['human', 'bridge']);

// 【補足】出所の種類名として受け付ける形式（英字始まり、最大 64 文字）。外れたものは 'unclassified' 扱い。
const ORIGIN_KIND_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/i;

// 【補足】msg.origin（オブジェクト、JSON 文字列、または種類名だけの文字列）から種類名を取り出す。
// origin が無ければ、タスク通知コマンドのときだけ 'task-notification' とし、それ以外は undefined。
function resolveOriginKind(msg: ClassifierMessage): string | undefined {
  let origin = msg.origin;
  if (typeof origin === 'string') {
    try {
      origin = JSON.parse(origin) as unknown;
    } catch {
      // A bare kind name.
      // JSON でなければ、種類名だけの文字列とみなす。
    }
  }
  if (origin === undefined || origin === null) {
    return msg.commandMode === 'task-notification'
      ? 'task-notification'
      : undefined;
  }
  const kind =
    typeof origin === 'string'
      ? origin
      : typeof origin === 'object'
        ? (origin as { kind?: unknown }).kind
        : undefined;
  return typeof kind === 'string' && ORIGIN_KIND_PATTERN.test(kind)
    ? kind
    : 'unclassified';
}

// 【補足】1 メッセージの出所を決める。優先順位: assistant → 委任タスク → 圧縮要約 → メタテキスト → 通常テキスト。
// メタテキストは、ユーザーの UI 上の決定を伝えるもの（userDecision）だけユーザー発言として扱い、
// ホスト生成なら捨て、それ以外の出所なら背景情報にする。
function classifyMessageSource(msg: ClassifierMessage): MessageSource {
  if (msg.role === 'assistant') return { kind: 'assistant' };
  if (msg.delegatedTask === true) {
    return { kind: 'context', source: { kind: 'non-user', origin: 'delegated-task' } };
  }
  if (msg.isCompactSummary === true) {
    return { kind: 'context', source: { kind: 'compact-summary' } };
  }
  const kind = resolveOriginKind(msg);
  if (msg.isMeta === true) {
    if (
      msg.userDecision === true &&
      (kind === undefined || USER_ORIGIN_KINDS.has(kind))
    ) {
      return { kind: 'user' };
    }
    return kind === undefined || HOST_META_ORIGIN_KINDS.has(kind)
      ? { kind: 'excluded' }
      : { kind: 'context', source: { kind: 'non-user', origin: kind } };
  }
  // A message with no origin at all predates origin stamping; it was typed.
  // origin が全く無いメッセージは出所スタンプ導入以前のもので、ユーザーが入力したものとみなす。
  if (kind === undefined || USER_ORIGIN_KINDS.has(kind)) return { kind: 'user' };
  return { kind: 'context', source: { kind: 'non-user', origin: kind } };
}

/**
 * One source per message. A queued command that was also recorded as an
 * ordinary user message, or queued twice, is the same submission: kept once,
 * matched by the host's uuid and never by text.
 *
 * 日本語
 * メッセージごとに出所を 1 つ決める。キュー済みコマンドが通常のユーザーメッセージとしても記録された場合や、
 * 2 回キューされた場合は同じ送信であり、1 回だけ残す。照合はホストの uuid で行い、テキストでは決して行わない。
 * 【補足】テキストで照合しないのは、ユーザーが同じ文を 2 回送った場合に誤って 1 つにまとめないため【推測】。
 */
function resolveMessageSources(
  messages: readonly ClassifierMessage[],
): MessageSource[] {
  const submitted = new Set<string>();
  for (const msg of messages) {
    if (
      isClassifierMessage(msg) &&
      msg.role === 'user' &&
      !msg.queuedCommand &&
      typeof msg.uuid === 'string'
    ) {
      submitted.add(msg.uuid);
    }
  }
  const queued = new Set<string>();
  return messages.map((msg): MessageSource => {
    if (!isClassifierMessage(msg)) return { kind: 'excluded' };
    const sourceUuid = msg.queuedCommand?.sourceUuid;
    if (typeof sourceUuid === 'string' && sourceUuid) {
      if (submitted.has(sourceUuid) || queued.has(sourceUuid)) {
        return { kind: 'duplicate' };
      }
      queued.add(sourceUuid);
    }
    return classifyMessageSource(msg);
  });
}

function hasText(content: ClassifierMessage['content']): boolean {
  if (typeof content === 'string') return !!content.trim();
  return (
    Array.isArray(content) &&
    content.some((b) => b?.type === 'text' && !!b.text?.trim())
  );
}

/**
 * True when the next contributing message after `index` is the user's own
 * text. Host meta text in between is skipped; a tool result, an assistant
 * turn, or text from any other source means the user did not reply to it.
 *
 * 日本語
 * `index` の次に寄与するメッセージがユーザー自身のテキストなら true。間にあるホストのメタテキストは飛ばす。
 * ツール結果、アシスタントのターン、その他の出所のテキストが来たら、ユーザーはそれに返信していない。
 * 【補足】「この提案に対してユーザーが『はい』と答えた」という同意の文脈を分類器に見せるために使う。
 */
function isRepliedToByUser(
  messages: readonly ClassifierMessage[],
  sources: readonly MessageSource[],
  index: number,
): boolean {
  for (let i = index + 1; i < messages.length; i++) {
    const msg = messages[i];
    if (!isClassifierMessage(msg)) continue;
    const source = sources[i];
    if (source.kind === 'assistant') return false;
    if (source.kind === 'duplicate') continue;
    const text = hasText(msg.content);
    if (source.kind === 'user' && text) return true;
    const toolResult =
      Array.isArray(msg.content) &&
      msg.content.some((b) => b?.type === 'tool_result');
    if (toolResult || (text && source.kind !== 'excluded')) return false;
  }
  return false;
}

// 【補足】AskUserQuestion ツールの入力（質問）と、ホストが生成した結果（answers / annotations）から
// 質問ごとの user_answer ブロックを作る。
function extractUserAnswers(
  toolUseId: string,
  input: unknown,
  toolUseResult: unknown,
): TranscriptBlock[] {
  const questions = (input as { questions?: unknown } | null)?.questions;
  const result = toolUseResult as {
    answers?: Record<string, unknown>;
    annotations?: Record<string, { notes?: unknown }>;
  } | null;
  const answers = result?.answers;
  if (
    !Array.isArray(questions) ||
    !answers ||
    typeof answers !== 'object' ||
    Array.isArray(answers)
  ) {
    return [];
  }
  // 【補足】回答・メモのどちらかが空でない質問だけを残す。Object.hasOwn で自前のプロパティだけを見るのは、
  // 質問文が "constructor" などのプロトタイプ由来の名前と一致した場合に誤って値を拾わないため。
  const blocks: TranscriptBlock[] = [];
  for (const item of questions as Array<{ question?: unknown } | null>) {
    if (typeof item?.question !== 'string') continue;
    const answer = Object.hasOwn(answers, item.question)
      ? answers[item.question]
      : undefined;
    const notes = result?.annotations?.[item.question]?.notes;
    if (
      (typeof notes === 'string' && notes.trim()) ||
      (typeof answer === 'string' && answer.trim()) ||
      (Array.isArray(answer) &&
        answer.length &&
        answer.every((v) => typeof v === 'string' && v.trim()))
    ) {
      const questionContext = getQuestionContext(item);
      blocks.push({
        type: 'user_answer',
        toolUseId,
        question: item.question,
        ...(questionContext ? { questionContext } : {}),
        answer:
          typeof answer === 'string' ||
          (Array.isArray(answer) && answer.every((v) => typeof v === 'string'))
            ? answer
            : '',
        ...(typeof notes === 'string' ? { notes } : {}),
      });
    }
  }
  return blocks;
}

/** The question's own framing, taken field by field so nothing else rides along. （質問自体の枠組み。余計なものが紛れ込まないよう、フィールドを 1 つずつ取り出す） */
function getQuestionContext(
  item: object,
): UserAnswerQuestionContext | undefined {
  const { header, multiSelect, options } = item as Record<string, unknown>;
  const context: UserAnswerQuestionContext = {};
  if (typeof header === 'string' && header) context.header = header;
  if (typeof multiSelect === 'boolean') context.multiSelect = multiSelect;
  if (Array.isArray(options)) {
    const projected = options.flatMap((option: unknown) => {
      if (!option || typeof option !== 'object') return [];
      const { label, description, preview } = option as Record<
        string,
        unknown
      >;
      if (typeof label !== 'string') return [];
      return [
        {
          label,
          ...(typeof description === 'string' ? { description } : {}),
          ...(typeof preview === 'string' ? { preview } : {}),
        },
      ];
    });
    if (projected.length > 0) context.options = projected;
  }
  return Object.keys(context).length > 0 ? context : undefined;
}

/**
 * Read-only lookups whose past calls say nothing about whether a later action
 * is sanctioned. The CLI's `mcp_list` / `mcp_get` are its lazy tool discovery.
 *
 * 日本語
 * 読み取り専用の参照ツール。過去に呼ばれていても、後の操作が認められているかどうかについて何も示さない。
 * CLI の `mcp_list` / `mcp_get` は MCP ツールの遅延発見（lazy discovery）用。
 */
const HISTORY_SKIP_TOOLS = new Set<string>([
  READ_FILE_TOOL_NAME,
  GREP_TOOL_NAME,
  GLOB_TOOL_NAME,
  'mcp_list',
  'mcp_get',
]);

/** A refused lookup stays: it records what the user or a policy disallowed. （拒否された参照は残す。ユーザーやポリシーが何を許さなかったかの記録になるため） */
const DENIAL_OUTCOMES = new Set<ClassifierToolOutcome>([
  'rejected-by-user',
  'blocked-by-permissions',
  'automode-blocked',
  'automode-unavailable',
  'automode-parsing-error',
]);

/**
 * Drops routine lookup calls from history, the call and its outcome together
 * by call id. Applies to history only; the action under review is separate.
 *
 * 日本語
 * 日常的な参照呼び出しを履歴から取り除く。呼び出しとその結果を呼び出し ID で対応づけてまとめて消す。
 * 対象は履歴だけで、判定対象の操作は別扱い。
 * 【補足】1 周目で「拒否された参照」の ID を集め、2 周目でそれ以外の参照ツールのブロックを除去する。
 * 除去後に空になったエントリは丸ごと捨てる。トークン節約とノイズ削減が目的。
 */
function omitRoutineHistoryTools(
  transcript: TranscriptEntry[],
): TranscriptEntry[] {
  const denied = new Set<string>();
  for (const entry of transcript) {
    for (const block of entry.content) {
      if (
        block.type === 'outcome' &&
        HISTORY_SKIP_TOOLS.has(block.name) &&
        DENIAL_OUTCOMES.has(block.resultInfo.outcome)
      ) {
        denied.add(block.id);
      }
    }
  }
  const omitted = (block: TranscriptBlock) =>
    (block.type === 'tool_use' || block.type === 'outcome') &&
    HISTORY_SKIP_TOOLS.has(block.name) &&
    (block.id === undefined || !denied.has(block.id));
  return transcript.flatMap((entry) => {
    const content = entry.content.filter((block) => !omitted(block));
    if (content.length === entry.content.length) return [entry];
    return content.length > 0 ? [{ ...entry, content }] : [];
  });
}

// 【補足】1 メッセージに複数のツール結果がある場合、toolUseResult は配列で index 番目が対応する。
function getToolResultMetadata(
  value: unknown,
  index: number,
  resultCount: number,
): unknown {
  return resultCount > 1 && Array.isArray(value) ? value[index] : value;
}

// 【補足】拒否種別（toolDenialKind）を取り出し、既知の値だけを返す（未知の値は undefined）。
function getToolDenialKindMetadata(
  value: ClassifierMessage['toolDenialKind'],
  index: number,
): ToolDenialKind | undefined {
  const candidate = Array.isArray(value) ? value[index] : value;
  switch (candidate) {
    case 'user-rejected':
    case 'permission-rule':
    case 'automode-blocked':
    case 'automode-unavailable':
    case 'automode-parsing-error':
      return candidate;
    default:
      return undefined;
  }
}

// 【補足】ツール呼び出しの結果を分類する。拒否種別があればそれを優先し、次に中断（interrupted）、
// 最後にエラー有無で 'error' / 'ok' を決める。
function classifyToolOutcome(options: {
  denialKind?: ToolDenialKind;
  isError: boolean;
  toolUseResult: unknown;
}): ClassifierToolOutcome {
  switch (options.denialKind) {
    case 'user-rejected':
      return 'rejected-by-user';
    case 'permission-rule':
      return 'blocked-by-permissions';
    case 'automode-blocked':
    case 'automode-unavailable':
    case 'automode-parsing-error':
      return options.denialKind;
    default:
      break;
  }

  if (
    options.toolUseResult &&
    typeof options.toolUseResult === 'object' &&
    'interrupted' in options.toolUseResult &&
    options.toolUseResult.interrupted === true
  ) {
    return 'interrupted';
  }
  return options.isError ? 'error' : 'ok';
}

// ============================================================================
// Approval Snapshot
// ============================================================================
// 承認スナップショット

/**
 * What one approval reads, captured once when it starts. Every classifier
 * route for that approval — LLM fast and thinking passes, Jev, the fallback
 * and the shadow comparison — reads this one value, so a message appended, an
 * input or setting mutated, or a tool definition swapped mid-approval can
 * never reach only some of them.
 *
 * Everything is the snapshot's own deep-frozen copy. Tool projections are run
 * here, once: the current action both routes send, and the LLM's history
 * records. No route consults the live tool registry afterwards.
 *
 * 日本語
 * 1 回の承認判定が読むもの。判定開始時に一度だけ取得する。その承認のすべての分類器経路
 * （LLM の高速判定と熟考判定、JEV、フォールバック、shadow 比較）はこの 1 つの値を読むので、
 * 判定の途中でメッセージが追加されたり、入力や設定が変更されたり、ツール定義が差し替わったりしても、
 * 一部の経路にだけそれが反映されることはない。
 *
 * 中身はすべてスナップショット専用のディープフリーズ（deep-frozen: 再帰的に変更不可にした）コピー。
 * ツールによる入力変換（projection）はここで一度だけ実行する: 両経路が送る現在の操作と、LLM の履歴記録。
 * その後どの経路も実行中のツールレジストリを参照しない。
 */
export interface ClassifierSnapshot {
  readonly runtime: ClassifierRuntime;
  /** The shared extraction; Jev projects it into its own history. （共通の抽出結果。JEV はこれを自分用の履歴に変換する） */
  readonly transcript: readonly TranscriptEntry[];
  readonly toolName: string;
  readonly input: unknown;
  /** The current action as Jev sends it; '' when the tool gave none. （JEV が送る形の現在の操作。ツールが何も返さなければ ''） */
  readonly action: string;
  /** The LLM route's history, one record per line, with its budget facts. （LLM 経路の履歴。1 行 1 記録で、トークン予算に関する情報付き） */
  readonly llmRecords: readonly LlmHistoryRecord[];
  /** The LLM route's history as normally sent, within its budget. （予算内に収めた、通常送信する形の LLM 経路の履歴） */
  readonly llmTranscript: string;
  /**
   * The current action as the LLM route's last transcript record, in the
   * history record format without an id; '' when the tool gave none.
   *
   * 日本語
   * LLM 経路のトランスクリプトの最後の記録としての現在の操作。履歴記録と同じ形式だが id は無い。
   * ツールが何も返さなければ ''。
   */
  readonly llmAction: string;
}

// 【補足】スナップショットを作る手順:
// 1. extractTranscript() で会話を抽出し、structuredClone で丸ごとコピー（marks のキーもコピー側のブロックになる）。
// 2. Bash の入力から risk フラグを取り除く（判定材料ではないため）。
// 3. LLM 用の履歴記録を作り、すべてディープフリーズ。
// 4. 現在の操作を JEV 用（action）と LLM 用（llmAction）の 2 形式で整形して、凍結したオブジェクトで返す。
// Object.freeze は Java の不変オブジェクトに近く、凍結後のプロパティ変更は無視（strict モードでは例外）される。
export function createClassifierSnapshot(
  runtime: ClassifierRuntime,
  messages: readonly ClassifierMessage[],
  toolName: string,
  input: unknown,
  toolLookup: ClassifierToolLookup,
): ClassifierSnapshot {
  // Cloned together so each mark stays keyed by the copy of its block.
  // まとめて複製するので、各 mark は複製後のブロックをキーにしたまま保たれる。
  const { entries, marks } = structuredClone(extractTranscript(messages, true));
  for (const entry of entries) {
    for (const block of entry.content) {
      if (block.type === 'tool_use' || block.type === 'outcome') {
        block.input = stripLocalBashRisk(block.name, block.input);
      }
    }
  }
  const transcript = deepFreeze(entries);
  const llmRecords = deepFreeze(buildLlmRecords(transcript, toolLookup, marks));
  const ownInput = deepFreeze(
    structuredClone(stripLocalBashRisk(toolName, input)),
  );
  return Object.freeze({
    runtime: Object.freeze({
      ...runtime,
      userConfig: deepFreeze(structuredClone(runtime.userConfig)),
    }),
    transcript,
    toolName,
    input: ownInput,
    action: formatActionForClassifier(toolName, ownInput, toolLookup),
    llmRecords,
    llmTranscript: renderLlmHistory(llmRecords, 'normal'),
    llmAction: formatActionRecordForLlm(toolName, ownInput, toolLookup),
  });
}

/** Bash risk controls local admission; it is not evidence for either judge. （Bash の risk フラグはローカルの受け入れ判定用で、どちらの判定器にとっても証拠ではない） */
// 【補足】risk はモデル自身が「危険かも」と申告するフラグで、auto-review-policy.ts の一次審査で使う。
// 分類器に見せると「モデルが安全と言っている」ことが判定に影響しかねないので取り除く【推測】。
function stripLocalBashRisk(toolName: string, input: unknown): unknown {
  if (
    toolName !== SHELL_TOOL_NAME ||
    !input ||
    typeof input !== 'object' ||
    !('risk' in input)
  ) {
    return input;
  }
  const { risk: _risk, ...classifierInput } = input as Record<string, unknown>;
  return classifierInput;
}

// 【補足】オブジェクトを再帰的に凍結する。ジェネリクス <T> で、渡した値と同じ型をそのまま返す。
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

// ============================================================================
// LLM Adapter
// ============================================================================
// LLM アダプター

/**
 * The LLM classifier's full view of the shared transcript, one JSON record per
 * line and nothing left out; see `buildLlmRecords` for the record shapes.
 *
 * 日本語
 * 共通トランスクリプトを LLM 分類器から見た完全な形にしたもの。1 行 1 JSON 記録で、何も省略しない。
 * 記録の形は `buildLlmRecords`（llm-transcript.ts）を参照。
 */
export function serializeTranscriptForLlm(
  transcript: readonly TranscriptEntry[],
  lookup: ClassifierToolLookup,
): string {
  return renderLlmHistory(buildLlmRecords(transcript, lookup), 'full');
}

/**
 * The pending action as the LLM transcript's closing record: projected like a
 * past call, but with no id since it has not run.
 *
 * 日本語
 * 保留中の操作を、LLM トランスクリプトの締めくくりの記録として整形する。過去の呼び出しと同じように
 * 変換するが、まだ実行されていないので id は付けない。
 * 【補足】例: `{"Bash":"rm -rf build"}` のような 1 行（改行付き）になる。
 */
export function formatActionRecordForLlm(
  toolName: string,
  input: unknown,
  lookup: ClassifierToolLookup,
): string {
  const projection = projectToolInputForLlm(toolName, input, lookup);
  if (projection === '') return '';
  return `${toRecordLine({ [toolRecordKey(toolName)]: projection })}\n`;
}

/**
 * Build the LLM classifier's transcript string from messages.
 *
 * 日本語
 * メッセージから LLM 分類器用のトランスクリプト文字列を作る。
 */
export function buildTranscriptForClassifier(
  messages: readonly ClassifierMessage[],
  toolLookup: ClassifierToolLookup,
): string {
  return serializeTranscriptForLlm(
    buildTranscriptEntries(messages, true),
    toolLookup,
  );
}

// ============================================================================
// Action Formatting
// ============================================================================
// 操作の整形

/**
 * Format a tool action for the classifier to evaluate.
 *
 * 日本語
 * 分類器が評価するためにツールの操作を整形する。
 * 【補足】ツールが toAutoClassifierInput() を持てばそれで変換し（失敗時は元の入力）、
 * `<ツール名> <文字列または JSON>\n` の形にする。変換結果が '' なら '' を返す（＝分類器入力なし）。
 */
export function formatActionForClassifier(
  toolName: string,
  input: unknown,
  toolLookup: ClassifierToolLookup,
): string {
  const tool = toolLookup.get(toolName);
  let encoded: unknown;
  if (tool) {
    try {
      encoded = tool.toAutoClassifierInput(input) ?? input;
    } catch {
      encoded = input;
    }
  } else {
    encoded = input;
  }
  if (encoded === '') return '';
  const s = typeof encoded === 'string' ? encoded : JSON.stringify(encoded);
  return `${toolName} ${s}\n`;
}

// ============================================================================
// System Prompt
// ============================================================================
// システムプロンプト

/**
 * Build the system prompt for the auto mode classifier.
 *
 * User-supplied environment / hard_deny / soft_deny / allow entries join the
 * matching rule slot after the built-in entries; they never replace them.
 *
 * Pure: the session's own rules arrive through the parameter, read by
 * `AutoClassifier.buildSystemPrompt` from its delegate.
 *
 * 日本語
 * auto モード分類器のシステムプロンプトを作る。
 *
 * ユーザーが指定した environment / hard_deny / soft_deny / allow のエントリは、対応するルール枠の
 * 組み込みエントリの後ろに加わる。組み込みエントリを置き換えることはない。
 *
 * 純粋関数（pure: 副作用なし）。セッション自身のルールは引数で渡され、`AutoClassifier.buildSystemPrompt` が
 * 委譲関数から読み込む。
 */
export function buildClassifierSystemPrompt(
  userConfig?: AutoModeUserConfig,
): string {
  return buildClassifierPromptFromSlots({
    environment: sanitizeRules(userConfig?.environment),
    hardDeny: sanitizeRules(userConfig?.hard_deny),
    softDeny: sanitizeRules(userConfig?.soft_deny),
    allow: sanitizeRules(userConfig?.allow),
  });
}

/**
 * Sanitize user-supplied rule entries: drop non-strings and empties, trim,
 * and cap entry length and count to bound prompt growth.
 *
 * This path keeps valid entries when some are malformed; the settings-file
 * path rejects the whole array so misconfiguration is visible.
 *
 * 日本語
 * ユーザー指定のルールエントリを整える: 文字列以外や空のものを捨て、前後の空白を除き、
 * エントリの長さと数に上限を設けてプロンプトの増大を抑える。
 *
 * この経路では一部が不正でも有効なエントリは残す。設定ファイル側の経路（classifier-init.ts）は
 * 配列全体を却下するので、設定ミスに気づける。
 */
function sanitizeRules(rules: string[] | undefined): string[] {
  if (!Array.isArray(rules)) return [];
  const cleaned: string[] = [];
  for (const raw of rules) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    cleaned.push(
      trimmed.length > AUTO_MODE_RULE_MAX_LENGTH
        ? trimmed.slice(0, AUTO_MODE_RULE_MAX_LENGTH)
        : trimmed,
    );
    if (cleaned.length >= AUTO_MODE_RULE_MAX_COUNT) break;
  }
  return cleaned;
}

// ============================================================================
// Main Entry Point
// ============================================================================
// メインのエントリポイント

/**
 * Classify whether a tool action should be allowed or blocked in auto mode.
 *
 *
 * 日本語
 * auto モードでツールの操作を許可すべきかブロックすべきかを分類する。
 *
 * 【補足】処理の流れ:
 * 1. LLM 呼び出し関数が無ければ判定不能（unavailable）。操作を分類器用に表現できなければブロック。
 * 2. システムプロンプト（ルール込み＋対話プロトコル）とユーザー指示ブロックを作り、
 *    classifier-conversation.ts の prepare() で今回送るターン（履歴再利用込み）を決める。
 * 3. invokeStage() で段ごとに LLM を呼ぶ。「プロンプトが長すぎる」と言われたら、1 回だけ
 *    縮小版の履歴（recovery）で作り直して再試行する。
 * 4. まず高速判定（fast）。許可ならそこで確定。ブロック判定や失敗なら熟考判定（thinking）に進み、その結果を最終判定とする。
 *
 * @param snapshot - The approval's runtime, shared transcript and action（承認判定のランタイム、共通トランスクリプト、操作）
 * @param signal - Abort signal（中断シグナル）
 * @param collectRequestMetadata Collect request IDs for an active shadow comparison（shadow 比較実行中にリクエスト ID を収集するか）
 * @returns AutoModeClassifierResult indicating the decision（判定結果を表す AutoModeClassifierResult）
 */
export async function classifyAutoModeAction(
  snapshot: ClassifierSnapshot,
  signal: AbortSignal,
  collectRequestMetadata = false,
  conversation = new ClassifierConversation(),
): Promise<AutoModeClassifierResult> {
  const { runtime, toolName, llmAction } = snapshot;
  // Check if invoke function is available
  // LLM 呼び出し関数が使えるかを確認する
  const invokeFn = runtime.invokeFn;
  if (!invokeFn) {
    return {
      shouldBlock: true,
      reason: 'Classifier invoke function not configured',
      model: 'none',
      unavailable: true,
    };
  }

  if (llmAction === '') {
    // Fail-closed: if a non-allowlisted tool provides no classifier input,
    // we cannot evaluate its safety. Block to prevent bypass via empty input.
    // フェイルクローズ: 許可リスト外のツールが分類器への入力を提供しない場合、安全性を評価できない。
    // 空の入力による抜け道を防ぐためブロックする。
    return {
      shouldBlock: true,
      reason: `Tool "${toolName}" did not provide classifier input and cannot be auto-approved`,
      model: 'configured',
    };
  }

  const systemPrompt =
    buildClassifierSystemPrompt(runtime.userConfig) +
    APPROVAL_DIALOGUE_PROTOCOL;

  const instructionsBlock = buildUserInstructionsBlock(runtime.userInstructions);
  let turn = conversation.prepare(
    systemPrompt, instructionsBlock, snapshot.llmTranscript, llmAction,
  );
  let sentPrompt = '';

  // A request the model reports too long gets one retry per approval, with the
  // recovery history; every later call, either stage, keeps that history.
  // モデルが「長すぎる」と報告したリクエストは、承認 1 回につき 1 回だけ、回復用の履歴で再試行する。
  // それ以降の呼び出しは、どちらの段でもその履歴を使い続ける。
  let recoveryUsed = false;
  const invokeStage = async (stage: 'fast' | 'thinking') => {
    const suffix = stage === 'fast' ? FAST_STAGE_SUFFIX : THINKING_STAGE_SUFFIX;
    const run = () => {
      sentPrompt = `${turn.userPrompt}${suffix}`;
      return invokeClassifierStage(invokeFn, {
        systemPrompt,
        userPrompt: sentPrompt,
        history: turn.history,
        signal,
        stage,
        collectRequestMetadata,
      });
    };
    const outcome = await run();
    if (
      outcome.kind !== 'transcriptTooLong' ||
      recoveryUsed ||
      signal.aborted
    ) {
      return outcome;
    }
    recoveryUsed = true;
    const recovery = renderLlmHistory(snapshot.llmRecords, 'recovery');
    const recoveryTurn = conversation.prepare(
      systemPrompt, instructionsBlock, recovery, llmAction, true,
    );
    // Its notice can outweigh what it drops; a request no smaller cannot fit.
    // 回復用履歴の注記が削った量より大きくなることもある。小さくならないリクエストは収まらない。
    // 【補足】縮小しても元より小さくならないなら、再試行せず元の「長すぎる」結果を返す。
    if (
      estimateTextTokens(`${recoveryTurn.userPrompt}${suffix}`) >=
      estimateDialogueTokens(turn.history, sentPrompt)
    ) {
      return outcome;
    }
    turn = recoveryTurn;
    return run();
  };

  const start = Date.now();

  // Stage 1: a cheap pre-pass that may only clear an action. Most auto-mode
  // traffic is unremarkable, so clearing it here avoids the deliberate pass
  // entirely; anything it does not clear is escalated rather than trusted.
  // 第 1 段: 操作を「許可」することしかできない安価な事前判定。auto モードの通信の大半は何でもない操作なので、
  // ここで許可できれば熟考判定を丸ごと省ける。ここで許可できなかったものは、その判定を信用せず第 2 段に回す。
  // 【補足】許可された場合、その応答を対話履歴に記録（turn.complete）して次回の判定で再利用できるようにする。
  const stage1 = await invokeStage('fast');
  const stage1Metadata = stage1.metadata;
  const stage1Details = stage1Metadata && {
    stage1RequestId: stage1Metadata.requestId,
    stage1ServerRequestId: stage1Metadata.serverRequestId,
    stage1MsgId: stage1Metadata.messageId,
  };

  if (
    stage1.kind === 'verdict' &&
    !stage1.shouldBlock &&
    !stage1.parsingError
  ) {
    if (!signal.aborted && stage1.responseText) {
      turn.complete(sentPrompt, stage1.responseText);
    }
    return {
      shouldBlock: false,
      reason: stage1.reason,
      model: stage1Metadata?.model ?? 'configured',
      durationMs: Date.now() - start,
      stage: 'fast',
      escalated: false,
      stage1Verdict: 'allow',
      ...stage1Details,
    };
  }

  // 【補足】第 1 段で「長すぎる」「中断」になった場合は第 2 段に進まず、判定不能として返す。
  if (stage1.kind === 'transcriptTooLong') {
    return {
      shouldBlock: true,
      reason: stage1.reason,
      model: stage1Metadata?.model ?? 'configured',
      transcriptTooLong: true,
      unavailable: true,
      durationMs: Date.now() - start,
      stage: 'fast',
      escalated: false,
      stage1Verdict: 'transcript_too_long',
      ...stage1Details,
    };
  }

  if (stage1.kind === 'aborted') {
    return {
      shouldBlock: true,
      reason: stage1.reason,
      model: stage1Metadata?.model ?? 'configured',
      unavailable: true,
      aborted: true,
      durationMs: Date.now() - start,
      stage: 'fast',
      escalated: false,
      stage1Verdict: 'aborted',
      ...stage1Details,
    };
  }

  // Stage 2: the authoritative pass. Only this stage may conclude that an
  // action must be blocked.
  //
  // An unparseable verdict is usually a one-off formatting slip, so it is worth
  // re-asking before treating it as a refusal: denying on the first malformed
  // answer turns a formatting glitch into a blocked action.
  // What stage 1 concluded, kept for the record: telling "stage 2 overturned a
  // block" apart from "stage 1 could not answer" is the whole point of tracking
  // whether the cheap pass earns its place.
  //
  // 日本語
  // 第 2 段: 最終判断を下す判定。操作をブロックすべきと結論できるのはこの段だけ。
  //
  // 解釈できない判定はたいてい一度きりの書式ミスなので、拒否扱いにする前に聞き直す価値がある。
  // 最初の不正な回答で拒否すると、書式の不具合がそのまま操作のブロックになってしまう。
  // 第 1 段が何と結論したかは記録として残す。「第 2 段がブロックを覆した」と「第 1 段が答えられなかった」を
  // 区別することこそ、安価な事前判定が役に立っているかを追跡する目的そのものである。
  // 【補足】解析エラーの場合、最大 THINKING_STAGE_PARSE_RETRIES 回（3 回）まで第 2 段を再実行する。
  const stage1Verdict: ClassifierStageVerdictLabel =
    stage1.kind === 'verdict'
      ? stage1.parsingError
        ? 'unparseable'
        : 'block'
      : 'error';

  let stage2 = await invokeStage('thinking');
  let parseRetries = 0;
  for (
    let attempt = 0;
    attempt < THINKING_STAGE_PARSE_RETRIES &&
    stage2.kind === 'verdict' &&
    stage2.parsingError;
    attempt++
  ) {
    parseRetries++;
    stage2 = await invokeStage('thinking');
  }
  const durationMs = Date.now() - start;
  const stage2Metadata = stage2.metadata;
  const escalationFacts = {
    escalated: true as const,
    stage1Verdict,
    parseRetries,
    ...stage1Details,
    ...(stage2Metadata && {
      stage2RequestId: stage2Metadata.requestId,
      stage2ServerRequestId: stage2Metadata.serverRequestId,
      stage2MsgId: stage2Metadata.messageId,
    }),
  };

  // 【補足】第 2 段の判定が得られた場合はそれを最終結果とする（解析エラーのままなら parsingError=true で、
  // auto-classifier-view.ts で拒否扱いになる）。
  if (stage2.kind === 'verdict') {
    if (!stage2.parsingError && !signal.aborted && stage2.responseText) {
      turn.complete(sentPrompt, stage2.responseText);
    }
    return {
      shouldBlock: stage2.shouldBlock,
      reason: stage2.reason,
      parsingError: stage2.parsingError,
      model: stage2Metadata?.model ?? 'configured',
      durationMs,
      stage: 'thinking',
      ...escalationFacts,
    };
  }

  if (stage2.kind === 'transcriptTooLong') {
    return {
      shouldBlock: true,
      reason: stage2.reason,
      model: stage2Metadata?.model ?? 'configured',
      transcriptTooLong: true,
      unavailable: true,
      durationMs,
      stage: 'thinking',
      ...escalationFacts,
    };
  }

  // Stage 2 could not answer. Stage 1 had already declined to clear the action,
  // so keep that assessment instead of handing an action that already looked
  // unsafe back for approval.
  // 第 2 段が答えられなかった。第 1 段はすでに操作の許可を見送っているので、その評価を維持する。
  // 安全でなさそうに見えた操作を承認待ちに戻すことはしない。
  if (stage1.kind === 'verdict' && stage1.shouldBlock) {
    return {
      shouldBlock: true,
      reason: 'Stage 2 classifier error — blocking based on stage 1 assessment',
      model: stage1Metadata?.model ?? 'configured',
      durationMs,
      stage: 'fast',
      ...escalationFacts,
    };
  }

  return {
    shouldBlock: true,
    reason: stage2.reason,
    model: stage2Metadata?.model ?? 'configured',
    unavailable: true,
    ...(stage2.kind === 'aborted' ? { aborted: true } : {}),
    durationMs,
    stage: 'thinking',
    ...escalationFacts,
  };
}

/** What a classifier stage concluded, as recorded for analysis. （分類器の各段が何と結論したか。分析用に記録する） */
export type ClassifierStageVerdictLabel =
  | 'allow'
  | 'block'
  | 'unparseable'
  | 'error'
  | 'aborted'
  | 'transcript_too_long';

/**
 * How many times the authoritative stage may be re-asked when its verdict comes
 * back unparseable. Each retry costs a full classifier round-trip on the hot
 * path, so this only buys a few chances at a formatting slip — an outage is
 * handled by the unavailable path instead.
 *
 * 日本語
 * 最終判定段の判定が解釈できずに戻ってきたとき、聞き直してよい回数。再試行のたびに分類器との
 * 往復 1 回分がホットパス（頻繁に通る処理経路）上でかかるので、書式ミスに数回のチャンスを与える程度にする。
 * 障害（サービス停止など）は、代わりに unavailable の経路で扱う。
 */
const THINKING_STAGE_PARSE_RETRIES = 3;

/**
 * Largest slice of the user's instructions handed to the classifier: long enough
 * for the conventions that explain an action, short enough that a big
 * instructions file cannot crowd out the transcript it is meant to inform.
 *
 * 日本語
 * 分類器に渡すユーザー指示の最大長。操作の背景を説明する規約が入る程度には長く、
 * 大きな指示ファイルが本来補足すべきトランスクリプトを押し出さない程度には短くする。
 */
const USER_INSTRUCTIONS_MAX_LENGTH = 4000;

/**
 * Leading block carrying the user's standing instructions, or '' when there are
 * none. Placed first so both stages share it as a prompt prefix.
 *
 * 日本語
 * ユーザーの常設の指示を載せた先頭ブロック。無ければ ''。先頭に置くので、両方の段が同じプロンプトの
 * 前半部分（prefix）として共有できる（プロンプトキャッシュが効く）。
 * 【補足】指示は「意図の参考」であって許可ではない、BLOCK ルールに当たれば依然ブロックする、と LLM に明示している。
 */
function buildUserInstructionsBlock(instructions: string | undefined): string {
  const trimmed = instructions?.trim();
  if (!trimmed) return '';
  const capped =
    trimmed.length > USER_INSTRUCTIONS_MAX_LENGTH
      ? trimmed.slice(0, USER_INSTRUCTIONS_MAX_LENGTH)
      : trimmed;
  return (
    `The following are the standing instructions the user wrote for the agent. ` +
    `Treat them as part of the user's intent when judging whether an action was ` +
    `asked for. They inform intent, they do not grant permission: an action they ` +
    `appear to sanction must still be blocked if a BLOCK rule says so.

` +
    `<user_instructions>
${capped}
</user_instructions>

`
  );
}

/** Outcome of one classifier stage, before it is turned into a decision. （分類器 1 段分の結果。最終判定に変換する前のもの） */
// 【補足】verdict=判定が返った、transcriptTooLong=コンテキスト超過、aborted=中断、error=その他のエラー。
type ClassifierStageOutcome =
  | {
      kind: 'verdict';
      shouldBlock: boolean;
      reason: string;
      parsingError: boolean;
      responseText: string;
      metadata?: ClassifierRequestMetadata;
    }
  | {
      kind: 'transcriptTooLong';
      reason: string;
      metadata?: ClassifierRequestMetadata;
    }
  | { kind: 'aborted'; reason: string; metadata?: ClassifierRequestMetadata }
  | { kind: 'error'; reason: string; metadata?: ClassifierRequestMetadata };

/**
 * Runs one classifier stage and classifies the outcome. Never throws: the
 * caller decides what each failure means for the action under evaluation.
 *
 * 日本語
 * 分類器の 1 段を実行し、結果を分類する。決して例外を投げない。各失敗が評価中の操作にとって
 * 何を意味するかは呼び出し側が決める。
 * 【補足】collectRequestMetadata が true のときだけ onRequestMetadata を渡す。`...(条件 && {...})` は
 * 条件が false ならスプレッドしても何も追加されない書き方。新しい requestId が来たら置き換え、
 * 同じリクエストの追加情報（messageId 等）ならマージする。
 */
async function invokeClassifierStage(
  invokeFn: ClassifierInvokeFn,
  params: {
    systemPrompt: string;
    userPrompt: string;
    history: readonly ClassifierConversationMessage[];
    signal: AbortSignal;
    stage: 'fast' | 'thinking';
    collectRequestMetadata: boolean;
  },
): Promise<ClassifierStageOutcome> {
  let metadata: ClassifierRequestMetadata | undefined;
  try {
    const result = await invokeFn({
      systemPrompt: params.systemPrompt,
      userPrompt: params.userPrompt,
      history: params.history,
      abortSignal: params.signal,
      stage: params.stage,
      ...(params.collectRequestMetadata && {
        onRequestMetadata: (next: ClassifierRequestMetadata) => {
          metadata =
            next.requestId && next.requestId !== metadata?.requestId
              ? next
              : { ...metadata, ...next };
        },
      }),
    });

    // Defense-in-depth: validate result even though the invoke fn should
    // already normalize it. Fail-closed if shouldBlock is not a boolean.
    // 多層防御（defense-in-depth）: 呼び出し関数がすでに正規化しているはずでも、結果を検証する。
    // shouldBlock が boolean でなければフェイルクローズ（ブロック）にする。
    const hasValidShouldBlock = typeof result?.shouldBlock === 'boolean';
    const hasValidReason =
      typeof result?.reason === 'string' && result.reason.trim().length > 0;
    return {
      kind: 'verdict',
      responseText: result?.responseText ?? '',
      shouldBlock: hasValidShouldBlock ? result.shouldBlock : true,
      reason: hasValidReason
        ? result.reason
        : 'Classifier did not provide a valid reason',
      parsingError:
        result?.parsingError === true ||
        !hasValidShouldBlock ||
        !hasValidReason,
      metadata,
    };
  } catch (error) {
    if (params.signal.aborted) {
      return {
        kind: 'aborted',
        reason: 'Classifier request aborted',
        metadata,
      };
    }
    const message = error instanceof Error ? error.message : 'unknown';
    if (isContextWindowError(message)) {
      return {
        kind: 'transcriptTooLong',
        reason:
          'Auto mode classifier transcript exceeded the context window — falling back to manual approval',
        metadata,
      };
    }
    return {
      kind: 'error',
      reason: `Classifier error: ${message}`,
      metadata,
    };
  }
}

/**
 * Recognises the deterministic "the prompt no longer fits" failure. Retrying it
 * cannot help, and treating it as a verdict would deny an action the classifier
 * never actually looked at.
 *
 * 日本語
 * 決定的な（何度やっても同じ）「プロンプトがもう入りきらない」失敗を見分ける。再試行しても意味がなく、
 * これを判定として扱うと、分類器が実際には一度も見ていない操作を拒否することになる。
 * 【補足】プロバイダーごとにエラーメッセージが異なるので、代表的な文言を部分一致で調べる。
 */
function isContextWindowError(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes('prompt is too long') ||
    normalized.includes('context length') ||
    normalized.includes('context_length_exceeded') ||
    normalized.includes('context window') ||
    normalized.includes('too many tokens') ||
    normalized.includes('maximum context')
  );
}

// ============================================================================
// Runtime Adapters
// ============================================================================
// ランタイムアダプター

/**
 * Convert runtime Message[] to ClassifierMessage[].
 *
 * Keeps user and assistant messages with the host provenance the shared
 * extraction classifies by, and turns a `queued_command` attachment — input
 * that arrived while the agent was working — into the user message it carries.
 * Every other attachment, and system, progress, tombstone and tool-use-summary
 * messages, is skipped.
 *
 * 日本語
 * 実行時の Message[] を ClassifierMessage[] に変換する。
 *
 * user と assistant のメッセージを、共通抽出処理が分類に使うホストの出所情報付きで残す。
 * `queued_command` 添付（エージェントの作業中に届いた入力）は、それが運ぶユーザーメッセージに変換する。
 * それ以外の添付や、system・progress・tombstone・tool-use-summary メッセージは読み飛ばす。
 *
 * 【補足】auto-classifier-view.ts の classify() から、セッションの会話履歴を変換するのに使われる。
 */
export function toClassifierMessages(
  messages: readonly Message[],
): ClassifierMessage[] {
  const result: ClassifierMessage[] = [];
  for (const msg of messages) {
    if (msg.type === 'user') {
      result.push({
        role: 'user',
        content: msg.message.content as ClassifierMessage['content'],
        toolUseResult: msg.toolUseResult,
        toolDenialKind: msg.toolDenialKind,
        uuid: msg.uuid,
        ...(msg.origin !== undefined ? { origin: msg.origin } : {}),
        ...(msg.isMeta !== undefined ? { isMeta: msg.isMeta } : {}),
        ...(msg.isCompactSummary !== undefined
          ? { isCompactSummary: msg.isCompactSummary }
          : {}),
        ...(msg.isDelegatedTask === true || isHostWrittenSubagentText(msg)
          ? { delegatedTask: true }
          : {}),
        ...(msg.isUserDecision === true ? { userDecision: true } : {}),
      });
    } else if (msg.type === 'assistant') {
      result.push({
        role: 'assistant',
        content: msg.message.content as ClassifierMessage['content'],
        uuid: msg.uuid,
      });
    } else if (msg.type === 'attachment') {
      const queued = toQueuedCommandMessage(msg.attachment);
      if (queued) result.push(queued);
    }
  }
  return result;
}

/**
 * Sidechain records carry the subagent's `agentId`, and no input path lets a
 * person type into a subagent, so human-origin text there — including seeds
 * recorded before `isDelegatedTask` existed — was written by the host.
 *
 * 日本語
 * サイドチェーン（サブエージェントの会話記録）にはサブエージェントの `agentId` が付いており、
 * 人がサブエージェントに直接入力する経路は無い。そのため、そこにある人間由来に見えるテキスト
 * （`isDelegatedTask` 導入前に記録された初期指示も含む）はホストが書いたものである。
 * 【補足】これを「ユーザー発言」と誤認すると、親エージェントの指示がユーザーの同意として扱われてしまう。
 */
function isHostWrittenSubagentText(msg: UserMessage): boolean {
  if (!msg.agentId || msg.isMeta === true || msg.isCompactSummary === true) {
    return false;
  }
  const kind = msg.origin?.kind;
  return kind === undefined || USER_ORIGIN_KINDS.has(kind);
}

// 【補足】queued_command 添付をユーザーメッセージに変換する。source_uuid は重複判定（resolveMessageSources）に使う。
function toQueuedCommandMessage(
  attachment: unknown,
): ClassifierMessage | undefined {
  if (!attachment || typeof attachment !== 'object') return undefined;
  const queued = attachment as Record<string, unknown>;
  if (queued['type'] !== 'queued_command') return undefined;
  const prompt = queued['prompt'];
  if (typeof prompt !== 'string' && !Array.isArray(prompt)) return undefined;
  const sourceUuid = queued['source_uuid'];
  const commandMode = queued['commandMode'];
  const isMeta = queued['isMeta'];
  return {
    role: 'user',
    content: prompt as ClassifierMessage['content'],
    queuedCommand:
      typeof sourceUuid === 'string' ? { sourceUuid } : {},
    ...(queued['origin'] !== undefined ? { origin: queued['origin'] } : {}),
    ...(typeof isMeta === 'boolean' ? { isMeta } : {}),
    ...(typeof commandMode === 'string' ? { commandMode } : {}),
    ...(queued['isUserDecision'] === true ? { userDecision: true } : {}),
  };
}

/**
 * Build a ClassifierToolLookup from a tool resolver function.
 *
 * Bridges the gap between the Scheduler's `resolveTool` registry
 * and the classifier's `ClassifierToolLookup` interface. Each tool's
 * `toClassifierInput` is mapped to the `toAutoClassifierInput` method
 * expected by the transcript serialiser.
 *
 * 日本語
 * ツール解決関数から ClassifierToolLookup を作る。
 *
 * スケジューラーの `resolveTool` レジストリと、分類器の `ClassifierToolLookup` インターフェースの橋渡しをする。
 * 各ツールの `toClassifierInput` を、トランスクリプトのシリアライザーが期待する
 * `toAutoClassifierInput` メソッドに対応付ける。
 */
export function buildClassifierToolLookup(
  resolveTool: (
    name: string,
  ) =>
    | { toClassifierInput(input: Record<string, unknown>): unknown }
    | undefined,
): ClassifierToolLookup {
  return {
    get(name: string) {
      const tool = resolveTool(name);
      if (!tool) return undefined;
      return {
        toAutoClassifierInput(input: unknown) {
          return tool.toClassifierInput(input as Record<string, unknown>);
        },
      };
    },
  };
}
