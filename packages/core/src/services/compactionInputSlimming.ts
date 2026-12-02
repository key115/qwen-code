/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話履歴の圧縮（compaction）で要約モデルへ送る入力を「軽量化（slimming）」する
// ユーティリティと、圧縮関連の設定値（環境変数 > settings > 既定値）の解決、文字数（≒トークン数）の概算を提供する。
// - slimCompactionInput(): 画像・PDF などのインラインメディアをプレースホルダー文字列に置き換え、
//   必要に応じて署名なし思考（thought）の削除や、HTTP 413 対策の長文切り詰めを行う。
//   chatCompressionService.ts の圧縮処理から呼ばれる。
// - estimatePartChars() / estimateContentChars(): tokenEstimation.ts、microcompaction/microcompact.ts、
//   tools/tool-output-size.ts、cli の contextCommand.ts などから、履歴サイズの見積もりに使われる。
// - resolveCompactionTuning() / resolveSlimmingConfig(): 圧縮後に復元するファイル数・画像数や
//   スクリーンショット起因の自動圧縮しきい値を決める（chatCompressionService.ts、core/llm-chat.ts などが利用）。
// - 切り詰め時に <system-reminder> などの「封筒（envelope）」タグが閉じられないまま残ると、
//   後続のすべてが封筒の中身と誤解されるため、閉じタグを補う処理（truncateKeepingEnvelopes）を持つ。
import type { Content, Part } from '@google/genai';
import type { ChatCompressionSettings } from '../config/config.js';
import type { InputModalities } from '../core/contentGenerator.js';
import { ToolNames } from '../tools/tool-names.js';
import {
  SYSTEM_REMINDER_CLOSE,
  SYSTEM_REMINDER_OPEN,
  TASK_NOTIFICATION_CLOSE,
  TASK_NOTIFICATION_OPEN,
} from '../core/environmentContext.js';
import {
  USER_PROMPT_SUBMIT_CONTEXT_CLOSE,
  USER_PROMPT_SUBMIT_CONTEXT_OPEN,
} from '../utils/transcript-records.js';

/**
 * Prepares `historyToCompress` for the side-query summary model by
 * stripping inline media. `inlineData` / `fileData` parts are replaced
 * with a short `[image: <mime>]` / `[document: <mime>]` placeholder —
 * the summary model usually cannot interpret raw base64 anyway, and
 * shipping the bytes inflates the side-query payload.
 *
 * The function never mutates the input; it returns a fresh `Content[]`
 * (or the identity-equal input when no changes were made).
 *
 * 日本語
 * 要約用のサイドクエリ（side-query、本筋の会話とは別に投げる補助的な LLM 呼び出し）へ渡す
 * `historyToCompress` を、インラインメディアを取り除いて準備する。`inlineData` / `fileData` の part は
 * 短い `[image: <mime>]` / `[document: <mime>]` プレースホルダーに置き換えられる —
 * 要約モデルはどのみち生の base64 を解釈できないことが多く、バイト列を送るとサイドクエリの
 * ペイロードが膨らむだけである。
 *
 * この関数は入力を決して書き換えない（mutate しない）。新しい `Content[]` を返す
 * （変更が無かった場合は、入力と同一参照のものを返す）。
 * 【補足】この JSDoc は直下の定数の説明ではなく、内容上は下の slimCompactionInput() の説明（定義から離れた位置に置かれている）。
 */

// 【補足】画像 1 枚あたりの推定トークン数の既定値。環境変数 QWEN_IMAGE_TOKEN_ESTIMATE や
// settings の imageTokenEstimate で上書きできる（resolveSlimmingConfig 参照）。
export const DEFAULT_IMAGE_TOKEN_ESTIMATE = 1600;

/**
 * Generic char/token conversion factor (claude-code's canonical heuristic).
 * Exported so adjacent estimators (`tokenEstimation.ts`'s `CHARS_PER_TOKEN`)
 * stay programmatically linked — if this ever moves, both sites move
 * together rather than drifting silently.
 *
 * 日本語
 * 汎用的な「文字数／トークン数」換算係数（claude-code で標準的に使われている経験則: 1 トークン ≒ 4 文字）。
 * 隣接する見積もり処理（`tokenEstimation.ts` の `CHARS_PER_TOKEN`）とプログラム上で連動させるために
 * export している — 値を変えるときは両方が一緒に変わり、気づかないうちにずれることがない。
 */
export const TOKEN_TO_CHAR_RATIO = 4;
const DEFAULT_MIME = 'application/octet-stream';

/**
 * Strip characters that could break out of the placeholder envelope or
 * inject prompt-shaped content into the summary side-query. MCP tools
 * surface `mimeType` from arbitrary servers; an adversarial server
 * could craft something like `image/png]\n\n[SYSTEM: …` and have it
 * appear verbatim in the slimmed prompt.
 *
 * 日本語
 * プレースホルダーの枠から抜け出したり、要約サイドクエリにプロンプト風の内容を注入したりできる
 * 文字を取り除く。MCP ツールは任意のサーバーから受け取った `mimeType` をそのまま表に出すため、
 * 悪意あるサーバーが `image/png]\n\n[SYSTEM: …` のような値を作ると、軽量化後のプロンプトに
 * そのまま現れてしまう。
 * 【補足】改行・タブを空白に、角括弧を削除し、最大 128 文字に制限する（プロンプトインジェクション対策）。
 */
export function sanitizeMimeForPlaceholder(mime: string): string {
  return mime
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[[\]]/g, '')
    .trim()
    .slice(0, 128);
}

/**
 * Placeholder templates. Centralized so the slimming module, the
 * char-counter, and any future consumer agree on the exact wire format
 * the summary model will see.
 *
 * 日本語
 * プレースホルダーのテンプレート。軽量化モジュール、文字数カウンター、将来の利用者が、
 * 要約モデルに見える正確な形式（wire format）について一致するよう 1 か所にまとめている。
 */
const imagePlaceholder = (mime: string): string =>
  `[image: ${sanitizeMimeForPlaceholder(mime)}]`;
const documentPlaceholder = (mime: string): string =>
  `[document: ${sanitizeMimeForPlaceholder(mime)}]`;

export interface ResolvedSlimmingConfig {
  imageTokenEstimate: number;
}

/**
 * Resolves slimming-related knobs in priority order: env > settings >
 * default. Invalid (non-finite or out-of-range) values fall through to
 * the next source.
 *
 * 日本語
 * 軽量化関連の調整値（knob）を「環境変数 > settings > 既定値」の優先順で解決する。
 * 不正な値（有限でない、または範囲外）の場合は次の候補に回される。
 */
export function resolveSlimmingConfig(
  settings: ChatCompressionSettings | undefined,
): ResolvedSlimmingConfig {
  return {
    imageTokenEstimate: resolveNumber(
      process.env['QWEN_IMAGE_TOKEN_ESTIMATE'],
      settings?.imageTokenEstimate,
      DEFAULT_IMAGE_TOKEN_ESTIMATE,
      { minInclusive: 1 },
    ),
  };
}

// 【補足】数値設定の共通解決関数。第 4 引数はオブジェクトの分割代入（destructuring）で受け取り、
// integer の既定値を false にしている（Java の名前付き引数に近い書き方）。
// integer=true のとき環境変数は数字のみ（/^\d+$/）を受け付け、それ以外は環境変数を無視して settings → 既定値へ。
function resolveNumber(
  envValue: string | undefined,
  settingsValue: number | undefined,
  defaultValue: number,
  {
    integer = false,
    minInclusive,
  }: { integer?: boolean; minInclusive: number },
): number {
  const isValid = (value: number) =>
    Number.isFinite(value) &&
    (!integer || Number.isSafeInteger(value)) &&
    value >= minInclusive;

  if (envValue !== undefined && envValue !== '') {
    const trimmed = envValue.trim();
    if (integer && !/^\d+$/.test(trimmed)) {
      return settingsValue !== undefined && isValid(settingsValue)
        ? settingsValue
        : defaultValue;
    }
    const parsed = Number(trimmed);
    if (isValid(parsed)) {
      return parsed;
    }
  }
  if (settingsValue !== undefined && isValid(settingsValue)) {
    return settingsValue;
  }
  return defaultValue;
}

export const DEFAULT_MAX_RECENT_FILES = 5;
export const DEFAULT_MAX_RECENT_IMAGES = 3;
export const DEFAULT_SCREENSHOT_TRIGGER_ENABLED = true;
export const DEFAULT_SCREENSHOT_TRIGGER_THRESHOLD = 20;
export const DEFAULT_IMAGE_PAYLOAD_THRESHOLD = 20;

// 【補足】圧縮後の復元とスクリーンショット起因の自動圧縮に関する調整値（解決済み）。
export interface ResolvedCompactionTuning {
  /** Recent files restored after compaction (0 = restore none). （圧縮後に復元する最近のファイル数。0 なら復元しない。） */
  maxRecentFiles: number;
  /** Recent images restored after compaction (0 = restore none). （圧縮後に復元する最近の画像数。0 なら復元しない。） */
  maxRecentImages: number;
  /** Whether tool-image accumulation can trigger auto-compaction. （ツール結果の画像が溜まったことで自動圧縮を発動させるかどうか。） */
  enableScreenshotTrigger: boolean;
  /** Tool-image count at or above which the trigger fires (≥ 1). （この枚数以上のツール画像で発動する。1 以上。） */
  screenshotTriggerThreshold: number;
  /**
   * Inline image count at or above which historical image payloads
   * are replaced with text references and only recent images are
   * reattached. Below this threshold images stay in-place untouched.
   *
   * 日本語
   * インライン画像がこの枚数以上になると、過去の画像ペイロードはテキストの参照に置き換えられ、
   * 最近の画像だけが再添付される。しきい値未満なら画像はその場にそのまま残る。
   */
  imagePayloadThreshold: number;
}

/**
 * Resolves the post-compact retention + screenshot-trigger knobs in
 * priority order env > settings > default. Count-like fields require
 * integer values because downstream collectors compare against integer
 * lengths.
 *
 * The screenshot trigger counts only images nested in
 * `functionResponse.parts` (tool results). Compaction replaces those with
 * the summary, and the surviving images are re-embedded as TOP-LEVEL parts
 * in the restoration block — which the counter ignores. So compaction
 * always resets the tool-image count to ~0 and the trigger cannot
 * immediately re-fire, independent of `maxRecentImages`.
 *
 * 日本語
 * 圧縮後の保持数とスクリーンショットトリガーの調整値を「環境変数 > settings > 既定値」の優先順で解決する。
 * 下流の収集処理が整数の長さと比較するため、個数系のフィールドは整数値を必須とする。
 *
 * スクリーンショットトリガーが数えるのは `functionResponse.parts`（ツール結果）にネストされた画像だけである。
 * 圧縮はそれらを要約に置き換え、残された画像は復元ブロック内に*トップレベル*の part として埋め込み直される —
 * これはカウンターの対象外。したがって圧縮すれば常にツール画像数はほぼ 0 にリセットされ、
 * `maxRecentImages` の値に関係なく、トリガーが直後に再発動することはない。
 */
export function resolveCompactionTuning(
  settings: ChatCompressionSettings | undefined,
): ResolvedCompactionTuning {
  return {
    maxRecentFiles: resolveNumber(
      process.env['QWEN_COMPACT_MAX_RECENT_FILES'],
      settings?.maxRecentFilesToRetain,
      DEFAULT_MAX_RECENT_FILES,
      { integer: true, minInclusive: 0 },
    ),
    maxRecentImages: resolveNumber(
      process.env['QWEN_COMPACT_MAX_RECENT_IMAGES'],
      settings?.maxRecentImagesToRetain,
      DEFAULT_MAX_RECENT_IMAGES,
      { integer: true, minInclusive: 0 },
    ),
    enableScreenshotTrigger: resolveBoolean(
      process.env['QWEN_COMPACT_SCREENSHOT_TRIGGER'],
      settings?.enableScreenshotTrigger,
      DEFAULT_SCREENSHOT_TRIGGER_ENABLED,
    ),
    screenshotTriggerThreshold: resolveNumber(
      process.env['QWEN_COMPACT_SCREENSHOT_THRESHOLD'],
      settings?.screenshotTriggerThreshold,
      DEFAULT_SCREENSHOT_TRIGGER_THRESHOLD,
      { integer: true, minInclusive: 1 },
    ),
    imagePayloadThreshold: resolveNumber(
      process.env['QWEN_IMAGE_PAYLOAD_THRESHOLD'],
      settings?.imagePayloadThreshold,
      DEFAULT_IMAGE_PAYLOAD_THRESHOLD,
      { integer: true, minInclusive: 1 },
    ),
  };
}

/**
 * Resolves a boolean knob in priority order env > settings > default.
 * Accepts `1`/`true` and `0`/`false` (case-sensitive, matching the
 * existing `getEmitToolUseSummaries` convention); any other env string
 * is ignored so a typo falls through rather than silently flipping the
 * flag.
 *
 * 日本語
 * 真偽値の調整値を「環境変数 > settings > 既定値」の優先順で解決する。
 * `1`/`true` と `0`/`false` を受け付ける（大文字小文字は区別。既存の `getEmitToolUseSummaries` の
 * 慣例に合わせている）。それ以外の環境変数文字列は無視するので、打ち間違いがあっても
 * フラグが黙って反転することはなく、次の候補に回される。
 */
function resolveBoolean(
  envValue: string | undefined,
  settingsValue: boolean | undefined,
  defaultValue: boolean,
): boolean {
  if (envValue === '1' || envValue === 'true') return true;
  if (envValue === '0' || envValue === 'false') return false;
  if (typeof settingsValue === 'boolean') return settingsValue;
  return defaultValue;
}

/**
 * Approximate char count for a single `Part`, used by
 * `estimateContentChars` and by the slimming module's own budget
 * accounting. Binary parts get a fixed budget (in chars) derived from
 * the configured token estimate; this keeps base64 payloads from
 * skewing compression size estimation or token-budget math.
 *
 * 日本語
 * 1 つの `Part` のおおよその文字数。`estimateContentChars` と、軽量化モジュール自身の予算計算で使われる。
 * バイナリの part には、設定された画像トークン推定値から導いた固定の予算（文字数換算）を割り当てる。
 * これにより base64 ペイロードが圧縮サイズの見積もりやトークン予算の計算を歪めないようにする。
 * 【補足】Part は Gemini API（@google/genai）のメッセージ構成要素で、text / inlineData / fileData /
 * functionCall / functionResponse などのいずれかを持つ「タグなしユニオン」のような構造。
 */
export function estimatePartChars(
  part: Part,
  imageTokenEstimate: number,
): number {
  if (part.inlineData || part.fileData) {
    return imageTokenEstimate * TOKEN_TO_CHAR_RATIO;
  }
  if (typeof part.text === 'string') {
    // A thought's signature is replayed beside its text, so it takes room in
    // the request too (#9455). Other parts reach `JSON.stringify` below,
    // which already counts it.
    // 思考（thought）の署名はテキストと一緒に再送されるので、リクエスト内でも場所を取る（#9455）。
    // その他の part は下の `JSON.stringify` に到達し、そこで署名もすでに数えられる。
    return part.text.length + (part.thoughtSignature?.length ?? 0);
  }
  // Tool results in qwen-code carry media on `functionResponse.parts`
  // (an extension to the @google/genai schema; see
  // `coreToolScheduler.createFunctionResponsePart`). Walk into those
  // nested parts so a base64 image attached to a `read_file` result
  // isn't billed as ~350K chars by `JSON.stringify`.
  // qwen-code のツール結果は、メディアを `functionResponse.parts` に載せる（@google/genai のスキーマに対する
  // 独自拡張。`coreToolScheduler.createFunctionResponsePart` 参照）。そのネストされた part の中まで辿り、
  // `read_file` の結果に付いた base64 画像が `JSON.stringify` で約 35 万文字と見積もられないようにする。
  if (part.functionResponse) {
    let total = 0;
    const output = part.functionResponse.response?.['output'];
    const error = part.functionResponse.response?.['error'];
    if (typeof output === 'string') {
      total += output.length;
    } else if (typeof error === 'string') {
      total += error.length;
    }
    const nested = getFunctionResponseParts(part);
    if (nested) {
      for (const inner of nested) {
        total += estimatePartChars(inner, imageTokenEstimate);
      }
    }
    // Add a small fixed floor for the wrapper metadata (id, name) so a
    // pure media-only response isn't reported as just the image budget.
    // ラッパーのメタデータ（id, name）の分として小さな固定の下限値を足し、メディアだけの応答が
    // 画像予算分だけと報告されないようにする。
    return total + 64;
  }
  return JSON.stringify(part ?? {}).length;
}

/**
 * Returns the nested-parts array from a `functionResponse`, if present.
 * qwen-code attaches media here (see
 * `coreToolScheduler.createFunctionResponsePart`); the standard
 * `@google/genai` FunctionResponse type does not declare it.
 *
 * Exported so post-compact image extraction/counting walks the SAME
 * carrier the slimmer strips — otherwise the two disagree on where tool
 * media lives and screenshots silently vanish from restoration.
 *
 * 日本語
 * `functionResponse` にネストされた parts 配列があれば返す。qwen-code はメディアをここに付ける
 * （`coreToolScheduler.createFunctionResponsePart` 参照）が、標準の `@google/genai` の
 * FunctionResponse 型にはこのフィールドが宣言されていない。
 *
 * 圧縮後の画像抽出・カウントが、軽量化処理が取り除くのと*同じ*入れ物を辿るように export している —
 * そうしないと両者でツールのメディアの置き場所の認識がずれ、スクリーンショットが復元時に黙って消えてしまう。
 * 【補足】型に無いフィールドを読むため `as { parts?: unknown }` で型を緩め、Array.isArray で実行時に確認している
 * （TypeScript の型アサーションはコンパイル時のみで実行時チェックはしないため）。
 */
export function getFunctionResponseParts(part: Part): Part[] | undefined {
  const fr = part.functionResponse as { parts?: unknown } | undefined;
  return Array.isArray(fr?.parts) ? (fr.parts as Part[]) : undefined;
}

export function estimateContentChars(
  content: Content,
  imageTokenEstimate: number,
): number {
  if (!content.parts) return 0;
  let total = 0;
  for (const part of content.parts) {
    total += estimatePartChars(part, imageTokenEstimate);
  }
  return total;
}

interface SlimResult {
  slimmedHistory: Content[];
  stats: SlimStats;
}

/** Appended to text payloads truncated by `maxTextChars`. （`maxTextChars` で切り詰められたテキストの末尾に付ける目印。） */
export const SLIM_TEXT_TRUNCATION_MARKER = '\n[...truncated for compaction]';

// 【補足】署名なし思考を削除した結果 parts が空になった Content に入れる代替テキスト
// （parts が空の Content は API でエラーになり得るため）。
const OMITTED_THOUGHT_PLACEHOLDER = '[thought omitted]';

export interface SlimOptions {
  /**
   * When set, text payloads larger than this (top-level `text` parts,
   * tool-result `output`/`error` strings, and `functionCall` string args)
   * are truncated to this many characters plus an elision marker. Used when
   * a compaction is triggered by an HTTP 413 request-body overflow: the
   * side-query must fit under the same gateway byte limit as the request
   * that was rejected (#10380). Regular (token-driven) compactions pass
   * nothing and keep text intact.
   *
   * 日本語
   * 設定されている場合、これより大きいテキストペイロード（トップレベルの `text` part、ツール結果の
   * `output`/`error` 文字列、`functionCall` の文字列引数）を、この文字数＋省略マーカーに切り詰める。
   * HTTP 413（リクエストボディ過大）によって圧縮が発動したときに使う: サイドクエリも、拒否された
   * リクエストと同じゲートウェイのバイト数上限に収まらなければならない（#10380）。
   * 通常の（トークン数起因の）圧縮では何も渡さず、テキストはそのまま保つ。
   */
  maxTextChars?: number;
  /**
   * When true, strip historical `thought: true` parts that do not carry a
   * `thoughtSignature`. Cold compression side-queries do not share prompt
   * cache and do not need prior unsigned reasoning transcripts, which can
   * otherwise crowd out the compaction output budget. Signed thought parts
   * stay intact for providers that validate replayed signatures.
   *
   * 日本語
   * true の場合、`thoughtSignature` を持たない過去の `thought: true` の part を取り除く。
   * キャッシュの効かない（cold な）圧縮サイドクエリはプロンプトキャッシュを共有せず、過去の署名なし
   * 推論ログも必要としない。残しておくと圧縮の出力予算を圧迫しかねない。
   * 署名付きの思考 part は、再送された署名を検証するプロバイダーのためにそのまま残す。
   */
  stripUnsignedThoughts?: boolean;
}

interface SlimStats {
  imagesStripped: number;
  documentsStripped: number;
  textPartsTruncated: number;
  thoughtsStripped: number;
}

/**
 * Strip inline media from compaction input. The returned array has the
 * same length and ordering as the input; identity-equal when nothing
 * changed.
 *
 * 日本語
 * 圧縮の入力からインラインメディアを取り除く。返す配列は入力と同じ長さ・同じ順序で、
 * 何も変わらなければ入力と同一参照になる。
 * 【補足】処理の流れ（Content ごと、その中の Part ごと）:
 *   1. stripUnsignedThoughts 指定時、署名なしの純粋な思考 part を捨てる。
 *   2. それ以外は transformPart() でメディア置換・長文切り詰めを行う。
 *   3. 1 つでも変化があった Content だけ新しいオブジェクトにする（スプレッド構文 `...content` でコピー）。
 * supportedModalities（要約モデルが受け付ける入力種別）で画像等を扱えるなら、メディアはそのまま残す。
 * 呼び出し元: chatCompressionService.ts の圧縮処理。
 */
export function slimCompactionInput(
  history: Content[],
  supportedModalities?: InputModalities,
  options?: SlimOptions,
): SlimResult {
  const stats: SlimStats = {
    imagesStripped: 0,
    documentsStripped: 0,
    textPartsTruncated: 0,
    thoughtsStripped: 0,
  };
  let anyChange = false;

  const slimmed = history.map((content) => {
    if (!content.parts || content.parts.length === 0) return content;

    let touched = false;
    const newParts: Part[] = [];
    for (const part of content.parts) {
      if (
        options?.stripUnsignedThoughts &&
        part.thought === true &&
        // Only a pure thought part is dropped: one that also carries a tool
        // call or result must stay so tool_call/tool_response pairing survives.
        // 捨てるのは純粋な思考 part だけ。ツール呼び出しや結果も持つ part は、
        // tool_call と tool_response の対応関係が壊れないよう残す必要がある。
        !part.functionCall &&
        !part.functionResponse &&
        !(
          typeof part.thoughtSignature === 'string' &&
          part.thoughtSignature.length > 0
        )
      ) {
        stats.thoughtsStripped++;
        touched = true;
        continue;
      }
      const replacement = transformPart(
        part,
        stats,
        supportedModalities,
        options,
      );
      if (replacement !== part) {
        touched = true;
      }
      newParts.push(replacement);
    }

    if (!touched) return content;
    anyChange = true;
    return {
      ...content,
      parts:
        newParts.length > 0
          ? newParts
          : [{ text: OMITTED_THOUGHT_PLACEHOLDER }],
    };
  });

  return {
    slimmedHistory: anyChange ? slimmed : history,
    stats,
  };
}

// 【補足】1 つの Part を変換する（必要がなければ同じ参照をそのまま返す）。順に:
//   1. inlineData / fileData: 要約モデルが対応する MIME 型ならそのまま、非対応ならプレースホルダーへ置換。
//   2. functionResponse.parts（ネストされたメディア）: 再帰的に transformPart を適用。
//   3. maxTextChars 指定時: ツール結果の output/error、functionCall の文字列引数
//      （tool_call ブリッジの arguments 内も含む）、通常テキストを封筒タグを保ったまま切り詰める。
// stats（集計オブジェクト）は参照渡しで、各処理がカウンタを加算する。
function transformPart(
  part: Part,
  stats: SlimStats,
  supportedModalities?: InputModalities,
  options?: SlimOptions,
): Part {
  if (part.inlineData) {
    if (
      supportsMimeType(part.inlineData.mimeType, supportedModalities) === true
    ) {
      return part;
    }
    return mediaPlaceholderPart(part.inlineData.mimeType, stats);
  }
  if (part.fileData) {
    if (
      supportsMimeType(part.fileData.mimeType, supportedModalities) === true
    ) {
      return part;
    }
    return mediaPlaceholderPart(part.fileData.mimeType, stats);
  }
  // Walk into functionResponse.parts (qwen-code's nested-media carrier
  // for tool results — see `coreToolScheduler.createFunctionResponsePart`).
  // Without this, base64 images returned by read_file et al. leak into
  // the side-query payload.
  // functionResponse.parts（ツール結果用の qwen-code 独自のネストされたメディアの入れ物。
  // `coreToolScheduler.createFunctionResponsePart` 参照）の中まで辿る。これが無いと、
  // read_file などが返した base64 画像がサイドクエリのペイロードに漏れ出す。
  let nextPart: Part = part;
  const nested = getFunctionResponseParts(part);
  if (nested) {
    let touched = false;
    const newNested = nested.map((inner) => {
      const replacement = transformPart(
        inner,
        stats,
        supportedModalities,
        options,
      );
      if (replacement !== inner) {
        touched = true;
      }
      return replacement;
    });
    if (touched) {
      nextPart = {
        ...part,
        functionResponse: {
          ...part.functionResponse!,
          parts: newNested,
        } as Part['functionResponse'],
      };
    }
  }
  // Truncate oversized tool-result text on the payload-overflow compaction
  // path so the side-query itself fits under the gateway byte limit that
  // rejected the main request (#10380). Mirrors `estimatePartChars`, which
  // bills exactly these carriers for tool results. The scheduler appends
  // reminders after a tool's own text, so a cut can land inside one.
  // ペイロード超過による圧縮経路では、大きすぎるツール結果テキストを切り詰め、サイドクエリ自体が
  // 本来のリクエストを拒否したゲートウェイのバイト上限に収まるようにする（#10380）。
  // `estimatePartChars` がツール結果で数えている入れ物とまったく同じものを対象にしている。
  // スケジューラーはツール自身のテキストの後にリマインダーを付け足すので、切れ目がその中に入ることがある。
  const maxTextChars = options?.maxTextChars;
  const fr = nextPart.functionResponse;
  if (maxTextChars !== undefined && fr?.response) {
    const response = fr.response;
    let touched = false;
    const newResponse: Record<string, unknown> = { ...response };
    for (const key of ['output', 'error'] as const) {
      const value = response[key];
      if (typeof value !== 'string' || value.length <= maxTextChars) continue;
      const cut = truncateKeepingEnvelopes(value, maxTextChars);
      if (cut !== value) {
        newResponse[key] = cut;
        stats.textPartsTruncated++;
        touched = true;
      }
    }
    if (touched) {
      nextPart = {
        ...nextPart,
        functionResponse: {
          ...fr,
          response: newResponse,
        } as Part['functionResponse'],
      };
    }
  }
  // Truncate oversized string args on the payload-overflow path as well:
  // `write_file`/`edit` carry entire file contents in
  // `functionCall.args.content`, and `estimatePartChars` bills them through
  // the JSON.stringify fallthrough — left untouched they ride into the
  // side-query at full size (#10380). Bridge calls carry those same args one
  // level deeper under `tool_call.arguments`, so walk that envelope too. A
  // file's contents can quote a block, so the cut closes it as it does in
  // text (#15936 R8-1).
  // ペイロード超過経路では、大きすぎる文字列引数も切り詰める: `write_file`/`edit` はファイル内容全体を
  // `functionCall.args.content` に持っており、`estimatePartChars` はそれを JSON.stringify のフォールバックで
  // 数えている — 手を付けなければ、サイドクエリにそのままのサイズで乗ってしまう（#10380）。
  // ブリッジ呼び出し（tool_call）は同じ引数を 1 段深い `tool_call.arguments` に持つので、その封筒の中も辿る。
  // ファイル内容がブロックを引用していることがあるので、テキストと同様に切れ目でブロックを閉じる（#15936 R8-1）。
  const fc = nextPart.functionCall;
  if (maxTextChars !== undefined && fc?.args) {
    const args = fc.args;
    let argsTouched = false;
    const newArgs: Record<string, unknown> = { ...args };
    for (const [key, value] of Object.entries(args)) {
      if (typeof value !== 'string' || value.length <= maxTextChars) continue;
      const cut = truncateKeepingEnvelopes(value, maxTextChars);
      if (cut !== value) {
        newArgs[key] = cut;
        stats.textPartsTruncated++;
        argsTouched = true;
      }
    }
    const bridgedArgs = args['arguments'];
    if (
      fc.name === ToolNames.TOOL_CALL &&
      typeof bridgedArgs === 'object' &&
      bridgedArgs !== null &&
      !Array.isArray(bridgedArgs)
    ) {
      let bridgedArgsTouched = false;
      const newBridgedArgs: Record<string, unknown> = { ...bridgedArgs };
      for (const [key, value] of Object.entries(bridgedArgs)) {
        if (typeof value !== 'string' || value.length <= maxTextChars) continue;
        const cut = truncateKeepingEnvelopes(value, maxTextChars);
        if (cut !== value) {
          newBridgedArgs[key] = cut;
          stats.textPartsTruncated++;
          bridgedArgsTouched = true;
        }
      }
      if (bridgedArgsTouched) {
        newArgs['arguments'] = newBridgedArgs;
        argsTouched = true;
      }
    }
    if (argsTouched) {
      nextPart = {
        ...nextPart,
        functionCall: { ...fc, args: newArgs },
      };
    }
  }
  if (
    maxTextChars !== undefined &&
    // A signed thought is a replay unit: providers validate the signature
    // against the exact text, so truncating the text while keeping the
    // signature would silently relabel a mutated unit as intact. Keep signed
    // units byte-exact; the unsigned cap still applies to everything else.
    // 署名付きの思考は再送の単位: プロバイダーは正確なテキストに対して署名を検証するため、
    // 署名を残したままテキストを切り詰めると、改変された単位を「無傷」と偽って伝えることになる。
    // 署名付きの単位はバイト単位で厳密に保ち、それ以外には引き続き上限を適用する。
    !(
      typeof nextPart.thoughtSignature === 'string' &&
      nextPart.thoughtSignature.length > 0
    ) &&
    typeof nextPart.text === 'string' &&
    nextPart.text.length > maxTextChars
  ) {
    const text = truncateKeepingEnvelopes(nextPart.text, maxTextChars);
    if (text !== nextPart.text) {
      stats.textPartsTruncated++;
      // Spread rather than rebuilding a bare `{ text }` so sibling properties
      // (`thought`, `thoughtSignature`, ...) survive truncation — the
      // converter pipeline keys reasoning parts off those flags (#10380).
      // 素の `{ text }` を作り直すのではなくスプレッドでコピーし、兄弟プロパティ（`thought`、
      // `thoughtSignature` など）が切り詰め後も残るようにする — 変換パイプラインはこれらのフラグで
      // 推論（reasoning）part を判別するため（#10380）。
      return { ...nextPart, text };
    }
  }
  return nextPart;
}

/**
 * Blocks the writers wrap whole. One opens a text part (the IDE context before
 * the prompt, hook context, a task notification) or ends a tool result (the
 * reminders appended after its output). Left open by a cut, one reads as open
 * over every part after it.
 *
 * 日本語
 * 書き手が丸ごと包むブロック（封筒、envelope）。テキスト part の先頭に置かれるもの（プロンプト前の
 * IDE コンテキスト、フックのコンテキスト、タスク通知）や、ツール結果の末尾に置かれるもの（出力の後に
 * 付け足されるリマインダー）がある。切り詰めで開いたまま残されると、それ以降のすべての part が
 * 封筒の中身として読まれてしまう。
 * 【補足】`as const` は配列・オブジェクトを読み取り専用かつリテラル型として推論させる指定（Java の
 * 不変リスト＋定数に近い）。
 */
const ENVELOPES = [
  { open: SYSTEM_REMINDER_OPEN, close: SYSTEM_REMINDER_CLOSE },
  {
    open: USER_PROMPT_SUBMIT_CONTEXT_OPEN,
    close: USER_PROMPT_SUBMIT_CONTEXT_CLOSE,
  },
  { open: TASK_NOTIFICATION_OPEN, close: TASK_NOTIFICATION_CLOSE },
] as const;

/** Where an envelope's body starts and where its closing tag starts. （封筒の本文が始まる位置と、閉じタグが始まる位置。） */
interface EnvelopeSpan {
  bodyAt: number;
  closeAt: number;
  close: string;
}

/**
 * The envelopes at the start and at the end of `value`, the two places a
 * writer puts one. Writers stack them there: the CLI prepends one reminder
 * over another, and a tool result can end with more than one, so each end
 * holds a run of envelopes apart only by whitespace (#15936 R3-3). The
 * writers escape tags inside an envelope's body, so the first closing tag
 * after a leading opening, and the last opening tag before a trailing closing
 * tag, are the envelope's own. The text around them, such as a file a tool
 * read or what the user typed, is not escaped, so a tag inside it is never
 * taken for an envelope.
 *
 * 日本語
 * `value` の先頭と末尾 — 書き手が封筒を置く 2 か所 — にある封筒を列挙する。書き手はそこに封筒を
 * 積み重ねる: CLI はリマインダーの上にさらにリマインダーを前置し、ツール結果は複数の封筒で終わることがある。
 * そのため両端にはそれぞれ、空白だけで区切られた封筒の連なりがある（#15936 R3-3）。
 * 書き手は封筒の本文内のタグをエスケープするので、先頭の開きタグの後に最初に現れる閉じタグ、
 * および末尾の閉じタグの前に最後に現れる開きタグが、その封筒自身のものである。
 * 周囲のテキスト（ツールが読んだファイルやユーザーの入力など）はエスケープされないため、
 * その中のタグを封筒と誤認することはない。
 * 【補足】前半のループは先頭から、後半のループは末尾から、封筒を 1 つずつ剥がすように走査する。
 */
function envelopesAtEnds(value: string): EnvelopeSpan[] {
  const spans: EnvelopeSpan[] = [];
  let openAt = 0;
  for (;;) {
    const leading = ENVELOPES.find(({ open }) =>
      value.startsWith(open, openAt),
    );
    if (!leading) break;
    const closeAt = value.indexOf(leading.close, openAt + leading.open.length);
    if (closeAt === -1) break;
    spans.push({
      bodyAt: openAt + leading.open.length,
      closeAt,
      close: leading.close,
    });
    const next = closeAt + leading.close.length;
    openAt =
      next + (value.length - next - value.slice(next).trimStart().length);
  }
  let end = value.trimEnd().length;
  for (;;) {
    const text = value.slice(0, end);
    const trailing = ENVELOPES.find(({ close }) => text.endsWith(close));
    if (!trailing) break;
    const closeAt = end - trailing.close.length;
    const lastOpenAt = text.lastIndexOf(trailing.open, closeAt);
    if (lastOpenAt === -1) break;
    spans.push({
      bodyAt: lastOpenAt + trailing.open.length,
      closeAt,
      close: trailing.close,
    });
    end = value.slice(0, lastOpenAt).trimEnd().length;
  }
  return spans;
}

/**
 * The closing tags of the blocks that are open at `cutAt`, the inner one
 * first, read from the whole of `value`. Text that is not an envelope's body,
 * such as a file a tool read, can quote a block anywhere, so this pairs every
 * opening tag with its closing tag and keeps the pairs the cut falls between.
 * An opening tag with no closing tag after it has no pair, so a tag quoted
 * alone gets no close (#15936 R7-1).
 *
 * 日本語
 * `cutAt` の位置で開いているブロックの閉じタグを、内側のものから順に、`value` 全体を読んで返す。
 * 封筒の本文でないテキスト（ツールが読んだファイルなど）はどこにでもブロックを引用し得るので、
 * すべての開きタグを閉じタグと対応付け、切れ目がその間に入るペアだけを残す。
 * 後ろに閉じタグの無い開きタグはペアにならないので、単独で引用されたタグには閉じタグを付けない（#15936 R7-1）。
 * 【補足】括弧の対応付けと同じくスタック（openAt 配列の push/pop）で開きタグと閉じタグをペアにしている。
 * 最後に開き位置の降順（＝内側が先）に並べ替えて閉じタグ文字列だけを返す。
 */
function closesOfBlocksOpenAt(value: string, cutAt: number): string[] {
  return ENVELOPES.flatMap(({ open, close }) => {
    const openAt: number[] = [];
    const cutBlocks: Array<{ openAt: number; close: string }> = [];
    let at = 0;
    let nextOpen = value.indexOf(open);
    let nextClose = value.indexOf(close);
    while (nextClose !== -1) {
      if (nextOpen !== -1 && nextOpen < nextClose) {
        openAt.push(nextOpen);
        at = nextOpen + open.length;
        nextOpen = value.indexOf(open, at);
        continue;
      }
      const pairedOpenAt = openAt.pop();
      if (
        pairedOpenAt !== undefined &&
        pairedOpenAt + open.length <= cutAt &&
        nextClose + close.length > cutAt
      ) {
        cutBlocks.push({ openAt: pairedOpenAt, close });
      }
      at = nextClose + close.length;
      nextClose = value.indexOf(close, at);
    }
    return cutBlocks;
  })
    .sort((a, b) => b.openAt - a.openAt)
    .map(({ close }) => close);
}

/**
 * Cuts text like other text, except where the cut lands in an envelope at its
 * start or its end: a cut inside the body closes the envelope again after the
 * marker, and a cut that would remove only the closing tag keeps the envelope
 * whole. An envelope can open a part without ending it, as the IDE context
 * does before the prompt, or end a tool result without opening it. A cut
 * before an envelope's body leaves nothing of it to close. A cut inside a
 * block that sits at neither end, as one quoted in a tool's output does,
 * closes that block after the marker too. Wherever the text ends, every block
 * open there is closed, the inner one first: an envelope can hold another
 * block, and a file's contents carried in a tool call's arguments are not
 * escaped the way an envelope's body is (#15936 R8-1).
 *
 * 日本語
 * 基本的には普通のテキストと同じように切り詰めるが、切れ目が先頭または末尾の封筒の中に入る場合は特別扱いする:
 * 本文の途中で切れる場合はマーカーの後で封筒を閉じ直し、閉じタグだけが削られる場合は封筒を丸ごと残す。
 * 封筒はパートを開くだけで終わらないこと（プロンプト前の IDE コンテキストなど）も、開かずにツール結果を
 * 終えることもある。封筒の本文より前で切れた場合は、閉じるべきものは何も残らない。
 * どちらの端にも無いブロック（ツール出力内で引用されたものなど）の中で切れた場合も、マーカーの後で
 * そのブロックを閉じる。テキストがどこで終わっても、そこで開いているすべてのブロックを内側から順に閉じる:
 * 封筒が別のブロックを含むことがあり、また tool call の引数で運ばれるファイル内容は封筒の本文のように
 * エスケープされていないため（#15936 R8-1）。
 * 【補足】分岐は 3 通り:
 *   (a) 切れ目にかかる端の封筒が無い → 普通に切ってから開いているブロックを閉じる。
 *   (b) 切れ目が封筒の本文中 → 普通に切り、開いているブロックと（未対応なら）その封筒自身を閉じる。
 *   (c) 切れ目が閉じタグの中 → 閉じタグまで丸ごと残し、その後ろに何かあればマーカーを付ける。
 */
function truncateKeepingEnvelopes(value: string, maxTextChars: number): string {
  const span = envelopesAtEnds(value).find(
    ({ bodyAt, closeAt, close }) =>
      bodyAt <= maxTextChars && closeAt + close.length > maxTextChars,
  );
  if (!span) {
    const cut = truncateTextForSlimming(value, maxTextChars);
    return [cut, ...closesOfBlocksOpenAt(value, maxTextChars)].join('\n');
  }
  if (span.closeAt > maxTextChars) {
    const cut = truncateTextForSlimming(value, maxTextChars);
    const closes = closesOfBlocksOpenAt(value, maxTextChars);
    // The pairing gives a closing tag to the nearest opening tag before it,
    // so an opening tag of the same kind later in the text takes this
    // envelope's own. The envelope is still open at the cut, so its closing
    // tag is added unless the pairing already closes a block of that kind or
    // the kept text closed it (#15936 R11-1).
    // 対応付けでは閉じタグを、その手前で最も近い開きタグに割り当てるため、テキスト中でこの封筒より後に
    // ある同種の開きタグが、この封筒自身の閉じタグを持っていってしまう。切れ目の時点で封筒はまだ開いているので、
    // 対応付けがすでに同種のブロックを閉じている場合か、残したテキスト内で閉じられている場合を除き、
    // その閉じタグを付け足す（#15936 R11-1）。
    const ownCloseMissing =
      !closes.includes(span.close) &&
      !value.slice(span.bodyAt, maxTextChars).includes(span.close);
    return [cut, ...closes, ...(ownCloseMissing ? [span.close] : [])].join(
      '\n',
    );
  }
  const closedAt = span.closeAt + span.close.length;
  if (value.slice(closedAt).trim() === '') return value;
  const kept = value.slice(0, closedAt) + SLIM_TEXT_TRUNCATION_MARKER;
  return [kept, ...closesOfBlocksOpenAt(value, closedAt)].join('\n');
}

// 【補足】単純な切り詰め。JavaScript の文字列は UTF-16 なので、絵文字などのサロゲートペアの
// 前半（上位サロゲート 0xD800〜0xDBFF）で切ると壊れた文字になる。その場合は 1 文字手前で切る。
function truncateTextForSlimming(value: string, maxTextChars: number): string {
  let end = maxTextChars;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end--;
  }
  return value.slice(0, end) + SLIM_TEXT_TRUNCATION_MARKER;
}

// 【補足】要約モデルが MIME 型を入力として受け付けるかを返す。modalities 不明なら undefined（呼び出し側は
// `=== true` で判定するため、不明時は「非対応」と同じくプレースホルダーに置換される）。
function supportsMimeType(
  mimeType: string | undefined,
  modalities: InputModalities | undefined,
): boolean | undefined {
  if (!modalities) return undefined;
  const mime = mimeType ?? DEFAULT_MIME;
  if (mime.startsWith('image/')) return modalities.image;
  if (mime === 'application/pdf') return modalities.pdf;
  if (mime.startsWith('audio/')) return modalities.audio;
  if (mime.startsWith('video/')) return modalities.video;
  return false;
}

function mediaPlaceholderPart(
  mimeType: string | undefined,
  stats: SlimStats,
): Part {
  const mime = mimeType ?? DEFAULT_MIME;
  if (isNonImageMime(mime)) {
    stats.documentsStripped++;
    return { text: documentPlaceholder(mime) };
  }
  stats.imagesStripped++;
  return { text: imagePlaceholder(mime) };
}

function isNonImageMime(mime: string): boolean {
  // Anything outside image/* is rendered with the `[document: ...]`
  // placeholder. audio/video are rare on qwen-code's tool surface and
  // the placeholder is purely informational, so the conservative
  // grouping is acceptable.
  // image/* 以外はすべて `[document: ...]` プレースホルダーで表す。音声・動画は qwen-code の
  // ツールではまれで、プレースホルダーは情報提供のためだけなので、この大まかな分類で問題ない。
  return !mime.startsWith('image/');
}
