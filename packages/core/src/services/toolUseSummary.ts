/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tool Use Summary Generator
 *
 * Generates a short human-readable label (git-commit-subject style, ~30 chars)
 * describing what a batch of tool calls accomplished. Uses the configured fast
 * model so the call is cheap; runs in parallel with the next turn's API call so
 * its ~1s latency is hidden behind the 5-30s main-model streaming.
 *
 * Ported from Claude Code (`services/toolUseSummary/toolUseSummaryGenerator.ts`).
 * The system prompt is verbatim; the input/output shape and truncation rules
 * are preserved for behavioral parity with the SDK `tool_use_summary` message.
 *
 * 日本語
 * ツール使用サマリー生成器
 *
 * 一連のツール呼び出し（バッチ）が何を達成したかを表す、人間が読める短いラベル
 * （git のコミット件名のような形式、約 30 文字）を生成する。設定済みの高速モデル（fast model）を
 * 使うので呼び出しは安価。次ターンの API 呼び出しと並行して実行されるため、約 1 秒の遅延は
 * 5〜30 秒かかるメインモデルのストリーミングの裏に隠れる。
 *
 * Claude Code（`services/toolUseSummary/toolUseSummaryGenerator.ts`）から移植。
 * システムプロンプトは原文どおりで、入出力の形と切り詰めルールも SDK の `tool_use_summary`
 * メッセージと同じ挙動になるよう維持している。
 *
 * 【補足】このファイルの役割: 上記ラベル生成と、そのための入力整形（truncateJson）・
 * 出力の後処理（cleanSummary）を提供する。
 * - 呼び出し元: packages/cli/src/ui/hooks/use-llm-stream.ts（ツールバッチ完了後に
 *   `void generateToolUseSummary(...)` として結果を待たずに起動する）。
 * - LLM 呼び出しは packages/core/src/utils/sideQuery.ts の runSideQuery()（メイン会話とは別の
 *   単発問い合わせ）を使う。失敗しても null を返すだけで、メインの処理には影響させない。
 */

import { randomUUID } from 'node:crypto';
import type { Config } from '../config/config.js';
import { runSideQuery } from '../utils/sideQuery.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('TOOL_USE_SUMMARY');

/**
 * Message emitted into the stream after a tool batch completes with a
 * successful summary. Mirrors Claude Code's `ToolUseSummaryMessage` so SDK
 * clients consuming either stream see a compatible shape.
 *
 * 日本語
 * ツールバッチが完了し、サマリーの生成に成功した後にストリームへ流すメッセージ。
 * Claude Code の `ToolUseSummaryMessage` と同じ形にしているので、どちらのストリームを
 * 受け取る SDK クライアントでも互換性のある形で扱える。
 * 【補足】`type: 'tool_use_summary'` は文字列リテラル型で、判別可能なユニオン（discriminated union）の
 * 判別キーとして使われる（Java の instanceof の代わりに type フィールドで種類を見分ける）。
 */
export interface ToolUseSummaryMessage {
  type: 'tool_use_summary';
  summary: string;
  /** Tool-use call IDs this summary describes. （このサマリーが対象とするツール呼び出し ID の一覧。） */
  precedingToolUseIds: string[];
  uuid: string;
  timestamp: string;
}

/**
 * Creates a `tool_use_summary` message. The UUID and timestamp are generated
 * here so the message is immediately serializable for recording/SDK emission.
 *
 * 日本語
 * `tool_use_summary` メッセージを作成する。UUID とタイムスタンプをここで生成するので、
 * 記録や SDK への送出のためにすぐシリアライズできる。
 */
export function createToolUseSummaryMessage(
  summary: string,
  precedingToolUseIds: string[],
): ToolUseSummaryMessage {
  return {
    type: 'tool_use_summary',
    summary,
    precedingToolUseIds,
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
  };
}

// 【補足】サマリー生成用のシステムプロンプト（Claude Code の原文どおり）。要旨: 「ツール呼び出しが
// 達成したことを短いラベルで書け。モバイルアプリの 1 行に表示され約 30 文字で切れるので、文ではなく
// git コミット件名のように。動詞は過去形、最も特徴的な名詞を残し、冠詞や接続詞、長い場所の説明は削る」。
export const TOOL_USE_SUMMARY_SYSTEM_PROMPT = `Write a short summary label describing what these tool calls accomplished. It appears as a single-line row in a mobile app and truncates around 30 characters, so think git-commit-subject, not sentence.

Keep the verb in past tense and the most distinctive noun. Drop articles, connectors, and long location context first.

Examples:
- Searched in auth/
- Fixed NPE in UserService
- Created signup endpoint
- Read config.json
- Ran failing tests`;

/** Max characters per input/output field fed to the summarizer. （サマリー生成モデルに渡す入力/出力フィールド 1 つあたりの最大文字数。） */
const INPUT_TRUNCATE_LENGTH = 300;
/** Max characters of the last assistant text included as user-intent prefix. （ユーザーの意図を示す前置きとして含める、直前のアシスタント発話の最大文字数。） */
const LAST_ASSISTANT_TEXT_LENGTH = 200;
/** Output length cap. Matches mobile UI truncation behavior. （出力長の上限。モバイル UI の切り詰め挙動に合わせたもの。） */
const MAX_SUMMARY_LENGTH = 100;

// 【補足】サマリー対象のツール 1 件分の情報。input はツール引数、output はツール結果
// （functionResponse の内容）で、型が決まらないため unknown（Java の Object に近いが、使う前に型の絞り込みが必須）。
export interface ToolInfo {
  name: string;
  input: unknown;
  output: unknown;
}

export interface GenerateToolUseSummaryParams {
  config: Config;
  tools: ToolInfo[];
  signal: AbortSignal;
  /**
   * Trailing text from the assistant's last message, used as intent prefix
   * so the summarizer knows what the user was trying to accomplish.
   *
   * 日本語
   * アシスタントの直前メッセージの末尾テキスト。サマリー生成モデルがユーザーの目的を
   * 把握できるよう、意図を示す前置きとして使う。
   */
  lastAssistantText?: string;
}

/**
 * Generates a short label for a completed tool batch.
 *
 * @returns The summary string, or null when skipped (no tools, no fast model,
 * aborted, or model failure). Non-critical: callers should not surface errors.
 *
 * 日本語
 * 完了したツールバッチの短いラベルを生成する。
 * （@returns の訳）サマリー文字列。スキップした場合（ツールが無い、高速モデルが無い、中断された、
 * モデルが失敗した）は null。重要度の低い処理なので、呼び出し元はエラーを表に出すべきではない。
 *
 * 【補足】処理の流れ:
 * 1. ツールが 0 件・fast model 未設定・中断済み（AbortSignal.aborted）なら即 null。
 * 2. 各ツールの名前・入力・出力を 300 文字に切り詰めて連結し、ユーザープロンプトを作る
 *    （lastAssistantText があれば先頭 200 文字を「ユーザーの意図」として前置きする）。
 *    LLM クライアント（config.getLlmClient()）が無ければここで null。
 * 3. runSideQuery() で高速モデルに 1 回だけ問い合わせる（maxOutputTokens 60、temperature 0.3）。
 * 4. 応答を cleanSummary() で整形し、空なら null。
 * 例外はすべて捕捉して null にする（中断時はログも出さない）。
 */
export async function generateToolUseSummary(
  params: GenerateToolUseSummaryParams,
): Promise<string | null> {
  const { config, tools, signal, lastAssistantText } = params;

  if (tools.length === 0) {
    return null;
  }

  const model = config.getFastModel();
  if (!model) {
    debugLogger.debug('No fast model configured — skipping summary generation');
    return null;
  }

  if (signal.aborted) {
    return null;
  }

  try {
    const toolSummaries = tools
      .map((tool) => {
        const inputStr = truncateJson(tool.input, INPUT_TRUNCATE_LENGTH);
        const outputStr = truncateJson(tool.output, INPUT_TRUNCATE_LENGTH);
        return `Tool: ${tool.name}\nInput: ${inputStr}\nOutput: ${outputStr}`;
      })
      .join('\n\n');

    const contextPrefix = lastAssistantText
      ? `User's intent (from assistant's last message): ${lastAssistantText.slice(0, LAST_ASSISTANT_TEXT_LENGTH)}\n\n`
      : '';

    const userPrompt = `${contextPrefix}Tools completed:\n\n${toolSummaries}\n\nLabel:`;

    if (!config.getLlmClient()) {
      debugLogger.debug('No gemini client available — skipping');
      return null;
    }

    const result = await runSideQuery(config, {
      purpose: 'tool-use-summary',
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      systemInstruction: TOOL_USE_SUMMARY_SYSTEM_PROMPT,
      config: {
        maxOutputTokens: 60,
        temperature: 0.3,
      },
      abortSignal: signal,
      model,
      // Tool-use labels are best-effort cosmetic; firing once per turn means
      // 7 retries on a transient outage would spike traffic for no benefit.
      // ツール使用ラベルはベストエフォートの見た目上の機能。ターンごとに 1 回発火するので、
      // 一時的な障害時に 7 回再試行すると、何の利益もなくトラフィックが急増してしまう。
      maxAttempts: 1,
    });

    // 【補足】await の間に中断された場合は、結果があっても捨てる。
    if (signal.aborted) return null;

    if (!result.text) {
      debugLogger.debug('Summary generation returned empty result');
      return null;
    }

    const cleaned = cleanSummary(result.text);
    if (!cleaned) {
      debugLogger.debug(`Summary cleaned to empty: raw="${result.text}"`);
      return null;
    }

    debugLogger.debug(`Summary generated: "${cleaned}"`);
    return cleaned;
  } catch (err) {
    if (signal.aborted) return null;
    debugLogger.warn(
      `Summary generation failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/**
 * Truncates a JSON value to a maximum length for the prompt. Mirrors
 * Claude Code's `truncateJson` behavior (including the `...` suffix).
 *
 * For large string inputs, pre-truncates BEFORE serialization to avoid
 * allocating the full JSON representation on the interactive turn path —
 * a 10MB ReadFile result would otherwise be fully stringified just to be
 * sliced down to 300 chars and discarded.
 *
 * For object/array inputs, recursively pre-truncates string fields one
 * level deep before serialization. Tool inputs (`args`) and outputs
 * (functionResponse content) are typically shallow objects with the
 * dominant cost in a small number of long string fields.
 *
 * 日本語
 * プロンプト用に JSON 値を最大長まで切り詰める。Claude Code の `truncateJson` の挙動
 * （末尾の `...` を含む）を再現している。
 *
 * 大きな文字列入力では、シリアライズの「前に」切り詰めておくことで、対話ターンの処理経路で
 * JSON 表現全体を確保しないようにする。そうしないと 10MB の ReadFile 結果を 300 文字に切って
 * 捨てるためだけに丸ごと文字列化することになる。
 *
 * オブジェクト/配列の入力では、シリアライズ前に文字列フィールドを再帰的に事前切り詰めする。
 * ツールの入力（`args`）や出力（functionResponse の内容）は通常浅いオブジェクトで、
 * コストの大半は少数の長い文字列フィールドにある。
 * 【補足】【注意: 実装との差異】説明では「one level deep（1 階層）」とあるが、実際の preTruncate() は
 * 深さ 4 まで再帰する（下の JSDoc の記述が正しい）。
 * JSON.stringify は undefined や関数を渡すと undefined を返すため '[undefined]' とし、
 * 循環参照や BigInt で例外になった場合は '[unable to serialize]' を返す。
 */
export function truncateJson(value: unknown, maxLength: number): string {
  try {
    const pre = preTruncate(value, maxLength);
    const str = JSON.stringify(pre);
    if (str == null) return '[undefined]';
    return str.length <= maxLength ? str : str.slice(0, maxLength - 3) + '...';
  } catch {
    return '[unable to serialize]';
  }
}

/**
 * Walks an arbitrary value and pre-truncates string leaves that exceed
 * `maxLength`. Bounded to depth 4 to keep the cost predictable on deeply
 * nested objects (rare in tool args/outputs but possible).
 *
 * 日本語
 * 任意の値をたどり、`maxLength` を超える文字列の葉（leaf）を事前に切り詰める。
 * 深くネストしたオブジェクト（ツールの引数/出力では稀だがあり得る）でもコストが予測可能に
 * なるよう、深さ 4 までに制限している（それより深い部分はそのまま返す）。
 */
function preTruncate(value: unknown, maxLength: number, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.length > maxLength ? value.slice(0, maxLength) : value;
  }
  if (depth >= 4) return value;
  if (Array.isArray(value)) {
    return value.map((v) => preTruncate(v, maxLength, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = preTruncate(v, maxLength, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Strips markdown, quotes, and common prefix noise from the model's raw
 * response. Enforces `MAX_SUMMARY_LENGTH` as a hard cap — the mobile UI
 * truncates around 30 chars, but we allow some slack so unusual-but-useful
 * labels (e.g. CJK phrases) survive. Returns empty string if the result is
 * unusable (error message, prefixed label, etc.).
 *
 * 日本語
 * モデルの生の応答から Markdown、引用符、よくある前置きのノイズを取り除く。`MAX_SUMMARY_LENGTH`
 * を厳格な上限として適用する。モバイル UI は約 30 文字で切り詰めるが、珍しいが有用なラベル
 * （CJK のフレーズなど）が残るよう多少の余裕を持たせている。結果が使えない場合
 * （エラーメッセージ、前置き付きラベル等）は空文字列を返す。
 * 【補足】この JSDoc は下の cleanSummary() の説明だが、間に定数宣言が挟まっているため
 * エディタ上では cleanSummary に紐付かない（動作への影響はない）。
 */
/**
 * Character class covering ASCII and common Unicode quote / bracket-quote
 * pairs. Chinese-instruct models frequently emit U+2018/U+2019 (curly single),
 * U+201C/U+201D (curly double), U+300C-F (CJK corner brackets). Bounded
 * quantifier keeps the regex linear (js/polynomial-redos).
 *
 * 日本語
 * ASCII と、よく使われる Unicode の引用符・かぎ括弧のペアをまとめた文字クラス。
 * 中国語の instruct モデルは U+2018/U+2019（曲がった一重引用符）、U+201C/U+201D（曲がった二重引用符）、
 * U+300C〜F（CJK のかぎ括弧「」『』）をよく出力する。量指定子に上限（{1,10}）を設けることで
 * 正規表現の処理時間を線形に保つ（多項式時間の ReDoS 対策、js/polynomial-redos）。
 */
const QUOTE_CHARS = '"\'`‘’“”「」『』';
const LEADING_QUOTES_RE = new RegExp(`^[${QUOTE_CHARS}]{1,10}`);
const TRAILING_QUOTES_RE = new RegExp(`[${QUOTE_CHARS}]{1,10}$`);

/**
 * Error/refusal-like response markers, matched case-insensitively anywhere
 * the label should not produce. Covers English and Chinese refusals common
 * in mixed-provider deployments.
 *
 * 日本語
 * エラー/拒否のような応答を示すマーカー。ラベルとして出すべきでないものを大文字小文字を区別せずに
 * 照合する。複数プロバイダー混在の環境でよく見られる英語と中国語の拒否表現を網羅する。
 * 【注意: 実装との差異】「anywhere」は位置を問わない照合とも読めるが、実際の正規表現はすべて `^` で
 * 先頭に固定されており、文頭のみを照合する。また中国語のパターンには /i フラグが付いていない
 * （大文字小文字の概念が無いので実害はない）。
 */
const REFUSAL_PREFIXES = [
  /^api error\b/i,
  /^error[:：]/i,
  // Match "I can't" (ASCII U+0027 apostrophe), "I can’t" (curly U+2019),
  // and "I cannot" as a single pattern.
  // "I can't"（ASCII のアポストロフィ U+0027）、"I can’t"（曲がった U+2019）、
  // "I cannot" を 1 つのパターンで照合する。
  /^i can(?:['’]t|not)\b/i,
  /^unable to\b/i,
  /^failed to\b/i,
  /^sorry[,，]/i,
  /^request failed\b/i,
  /^我无法/,
  /^我不能/,
  /^抱歉[,，]?/,
  /^无法/,
];

// 【補足】整形手順: 1 行目のみ → 箇条書き記号除去 → Markdown 強調除去 → 引用符除去 →
// "Label:" 等の前置き除去 → 拒否/エラー表現なら '' → 100 文字で切り詰め。
// 例: '- **"Searched auth/"**' → 'Searched auth/'。
export function cleanSummary(raw: string): string {
  // Take first line only
  // 1 行目だけを使う
  let text = raw.split('\n')[0]?.trim() ?? '';

  // Strip leading bullet/dash first — otherwise a bulleted quoted label like
  // `- "Searched auth/"` would keep its leading quote after the trailing one
  // is stripped.
  // 先頭の箇条書き記号/ダッシュを最初に取り除く。そうしないと `- "Searched auth/"` のような
  // 箇条書きで引用されたラベルは、末尾の引用符が除去された後も先頭の引用符が残ってしまう。
  text = text.replace(/^[-*•]\s+/, '').trim();

  // Strip markdown emphasis (`**bold**`, `__bold__`, `_italic_`). Bounded
  // quantifiers keep the regex linear.
  // Markdown の強調（`**太字**`、`__太字__`、`_斜体_`）を取り除く。量指定子に上限を設けて
  // 正規表現の処理を線形に保つ。
  text = text
    .replace(/^[*_]{1,3}/, '')
    .replace(/[*_]{1,3}$/, '')
    .trim();

  // Strip surrounding ASCII + Unicode quotes/backticks.
  // 前後を囲む ASCII および Unicode の引用符/バッククォートを取り除く。
  text = text
    .replace(LEADING_QUOTES_RE, '')
    .replace(TRAILING_QUOTES_RE, '')
    .trim();

  // Strip common prefix labels like "Label:" "Summary:"
  // "Label:" や "Summary:" のようなよくある前置きラベルを取り除く（全角コロン「：」にも対応）
  text = text.replace(/^(label|summary|result|output)\s*[:：]\s*/i, '').trim();

  if (!text) return '';

  // Reject error/refusal-like responses (English + Chinese variants).
  // エラーや拒否のような応答（英語と中国語の表現）は不採用にする。
  for (const re of REFUSAL_PREFIXES) {
    if (re.test(text)) return '';
  }

  // Hard cap length
  // 長さの厳格な上限
  if (text.length > MAX_SUMMARY_LENGTH) {
    text = text.slice(0, MAX_SUMMARY_LENGTH).trim();
  }

  return text;
}
