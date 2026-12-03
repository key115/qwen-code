/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { runLogger } from '../utils/runLogger.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import {
  readBrandEnv,
  ENV_MAX_MCP_OUTPUT_TOKENS,
  BRAND_CLI_SLUG,
} from '../config/brand.js';
import { READ_FILE_TOOL_NAME } from '../tools/tool-names.js';

// 【補足】このファイルの役割: MCP ツールの出力が大きすぎて LLM のコンテキストウィンドウを圧迫しないよう、
// トークン数の上限（既定 25,000）を超えたテキスト出力を切り詰める。全文はディスクに保存し、モデルには
// 先頭のプレビューと保存先パス、「Read ツールで offset/limit を指定して読め」という指示だけを返す。
// 呼び出し元は mcp/tools/mcp-tool.ts（MCP ツール実行後の結果処理）。

/**
 * Default maximum token count for MCP tool output.
 * Can be overridden via ENV_MAX_MCP_OUTPUT_TOKENS env var.
 *
 * 日本語
 * MCP ツール出力の既定の最大トークン数。環境変数 ENV_MAX_MCP_OUTPUT_TOKENS
 * （ブランド接頭辞付きの `..._CLI_MAX_MCP_OUTPUT_TOKENS`）で上書きできる。
 */
const DEFAULT_MAX_MCP_OUTPUT_TOKENS = 25000;

/**
 * Approximate ratio of characters to tokens for estimation.
 * Used for the fast "skip" heuristic: if estimated tokens are below
 * 50% of the threshold, we skip the more expensive precise count.
 *
 * Conservative estimate: ~4 chars per token for English/code,
 * ~1.5 chars per token for CJK/compressed text. We use 3 as a
 * balanced middle ground.
 *
 * 日本語
 * トークン数を見積もるための「文字数 ÷ トークン数」のおおよその比率。
 * 高速な「スキップ」判定に使う: 見積もりトークン数が閾値の 50% 未満なら、より高コストな精密計測を省略する。
 *
 * 保守的な見積もり: 英語/コードでは 1 トークンあたり約 4 文字、CJK（日中韓）や圧縮されたテキストでは
 * 約 1.5 文字。その中間として 3 を使う。
 *
 * 【注意: 実装との差異】「精密計測を省略する」とあるが、このファイルには精密なトークン計測処理はなく、
 * 見積もりが上限以下なら常にそのまま返し、超えたら切り詰める（下の validateAndTruncate... 参照）。
 */
const CHARS_PER_TOKEN_ESTIMATE = 3;

/**
 * Threshold multiplier for the fast skip heuristic.
 * If estimated tokens < maxTokens * SKIP_THRESHOLD_RATIO, skip precise counting.
 *
 * 日本語
 * 高速スキップ判定の閾値倍率。見積もりトークン数 < maxTokens × SKIP_THRESHOLD_RATIO なら精密計測を省略する。
 */
const SKIP_THRESHOLD_RATIO = 0.5;

/**
 * Maximum size of the preview snippet sent to the model when output is truncated.
 * The model receives this preview plus a file path to read the full content.
 *
 * 日本語
 * 出力を切り詰めたときにモデルへ送るプレビューの最大サイズ。モデルはこのプレビューと、
 * 全文を読むためのファイルパスを受け取る。
 * 【補足】名前は BYTES だが、実際には文字列の slice（UTF-16 の文字単位）で切っている。
 */
const PREVIEW_BYTES = 2000;

/**
 * Above this size, reflowing costs a full parse plus an inflated copy while the
 * model could never read the result line by line anyway.
 *
 * 日本語
 * このサイズを超えると、整形し直す（reflow）には全体のパースと膨らんだコピーのコストがかかるうえ、
 * どのみちモデルが結果を行単位で読み切ることはできない。
 */
const REFLOW_MAX_CHARS = 4 * 1024 * 1024;

// 【補足】検証結果: 処理後の Part 配列と、切り詰めが発生したかどうか。
// Part は @google/genai の型で、テキスト・画像などのコンテンツ片を表す（このプロジェクトは内部表現として
// Gemini の型を流用している）。
export interface McpTextOutputValidationResult {
  parts: Part[];
  truncated: boolean;
}

/**
 * Directory for persisting full MCP output when truncation occurs. Callers pass
 * the session-scoped spill dir so the persisted path stays inside the project
 * temp dir that tool path validation allows; the tmpdir fallback only serves
 * contexts without a session.
 *
 * 日本語
 * 切り詰めが発生したときに全出力を保存するディレクトリ。呼び出し側はセッション単位の退避先（spill dir）を渡すので、
 * 保存先パスは、ツールのパス検証が許可するプロジェクトの一時ディレクトリ内に収まる。OS の一時ディレクトリへの
 * フォールバックは、セッションを持たない文脈のためだけにある。
 * 【補足】パス検証で許可されない場所に保存すると、モデルが Read ツールで読もうとしても拒否されてしまう。
 */
function ensureOutputDir(baseDir?: string): string {
  const dir = baseDir ?? path.join(os.tmpdir(), `${BRAND_CLI_SLUG.split('-')[0]}-mcp-outputs`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Reflow a single-line JSON payload into indented, line-readable form.
 *
 * Read slices by line and truncates any line past its per-line cap, so a
 * one-line blob loses everything after that cap. Skipped above
 * REFLOW_MAX_CHARS, where parsing costs more than line reads can repay.
 *
 * 日本語
 * 1 行の JSON を、インデント付きで行単位に読める形に整形し直す。
 *
 * Read ツールは行単位で切り出し、1 行あたりの上限を超えた部分を切り捨てる。そのため 1 行の巨大な JSON は
 * その上限より後ろがすべて失われてしまう。REFLOW_MAX_CHARS を超える場合は、パースのコストが行単位で
 * 読めることの利点に見合わないのでスキップする。
 * 【補足】既に改行を含む・JSON らしくない（`{` / `[` で始まらない）・パースに失敗した場合は元の文字列を返す。
 */
function reflowJsonForLineReads(text: string): string {
  const trimmed = text.trim();
  if (trimmed.includes('\n') || trimmed.length > REFLOW_MAX_CHARS) {
    return text;
  }
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return text;
  }
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return text;
  }
}

/**
 * Persists the full text content to disk so the model can read it later.
 * Returns the file path where content was saved.
 *
 * 日本語
 * モデルが後で読めるよう、テキスト全文をディスクに保存する。保存したファイルのパスを返す。
 * 【補足】ファイル名は「サーバー名_ツール名（安全な文字に置換）_内容ハッシュ12桁.txt」。
 * 書き込みに失敗しても警告ログを出すだけで例外は投げず、パスを返す（モデルには読めないパスが渡る可能性がある）。
 */
function persistFullOutput(
  fullText: string,
  serverName: string,
  toolName: string,
  baseDir?: string,
): string {
  const hash = crypto
    .createHash('sha256')
    .update(fullText)
    .digest('hex')
    .slice(0, 12);
  const safeName = `${serverName}_${toolName}`.replace(/[^a-zA-Z0-9_-]/g, '_');
  const filename = `${safeName}_${hash}.txt`;
  const filePath = path.join(ensureOutputDir(baseDir), filename);

  try {
    fs.writeFileSync(filePath, fullText, 'utf-8');
    runLogger.debug(`Persisted full MCP output to: ${filePath}`);
  } catch (err) {
    runLogger.warn(`Failed to persist MCP output: ${String(err)}`);
  }

  return filePath;
}

/**
 * Gets the configured maximum MCP output token limit.
 *
 * 日本語
 * 設定されている MCP 出力の最大トークン数を返す。環境変数が正の整数でなければ既定値を使う。
 */
export function getMaxMcpOutputTokens(): number {
  const envValue = readBrandEnv(ENV_MAX_MCP_OUTPUT_TOKENS);
  if (envValue) {
    const parsed = parseInt(envValue, 10);
    if (!isNaN(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_MAX_MCP_OUTPUT_TOKENS;
}

/**
 * Estimates the token count for a string using character-based heuristic.
 * This is intentionally conservative (overestimates) to avoid missing
 * cases that need truncation.
 *
 * 日本語
 * 文字数ベースの簡易計算で文字列のトークン数を見積もる。切り詰めが必要なケースを見逃さないよう、
 * 意図的に保守的（多めに見積もる）にしている。
 */
function estimateTokenCount(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN_ESTIMATE);
}

/**
 * Estimates total token count across all text Parts.
 *
 * 日本語
 * すべてのテキスト Part の合計トークン数を見積もる（画像などテキスト以外の Part は数えない）。
 */
function estimateTextPartsTokens(parts: Part[]): number {
  let total = 0;
  for (const part of parts) {
    if (typeof part.text === 'string') {
      total += estimateTokenCount(part.text);
    }
  }
  return total;
}

/**
 * Validates and optionally truncates MCP output Parts to stay within the
 * configured text token budget. Non-text Parts do not count toward the text
 * budget and remain in their original positions.
 *
 * Strategy:
 * 1. Fast path: estimate total tokens; if well below threshold, return as-is.
 * 2. If over budget, persist full text to disk and return a small preview
 *    with the file path and reading instructions so the model can access
 *    the full content via Read. Mixed text/media results retain their original
 *    interleaving while text is reduced to the preview budget.
 *
 * Design: persist full output → return file path + preview + instructions
 * for chunked reading. The model uses Read with offset/limit to
 * access specific portions of the saved file.
 *
 * 日本語
 * MCP の出力 Part を検証し、設定されたテキストのトークン予算に収まるよう必要に応じて切り詰める。
 * テキスト以外の Part はテキスト予算に数えず、元の位置に残す。
 *
 * 方針:
 * 1. 高速パス: 合計トークン数を見積もり、閾値を十分下回っていればそのまま返す。
 * 2. 予算を超えていれば、テキスト全文をディスクに保存し、ファイルパスと読み方の指示を添えた小さなプレビューを
 *    返す。モデルは Read ツールで全文にアクセスできる。テキストとメディアが混在する結果では、元の並び順を保ったまま
 *    テキストだけをプレビュー予算まで削る。
 *
 * 設計: 全出力を保存 → ファイルパス＋プレビュー＋分割読みの指示を返す。モデルは Read ツールの offset/limit で
 * 保存ファイルの必要な部分を読む。
 *
 * 引数: parts = MCP ツール出力から変換したテキスト・画像の Part、serverName = MCP サーバー名（ログ用）、
 * toolName = ツール名（ログ用）、spillDir = 全文の保存先（省略時は OS の一時ディレクトリ）。
 * 戻り値: （切り詰められたかもしれない）Part 配列と truncated フラグ。
 *
 * 【補足】これがないと、例えばデータベース検索ツールが数 MB の JSON を返したときにそのまま会話履歴に入り、
 * コンテキストウィンドウを使い切ってしまう。
 *
 * @param parts The transformed text and image Parts from MCP tool output.
 * @param serverName The MCP server name (for logging).
 * @param toolName The tool name (for logging).
 * @returns The (possibly truncated) Parts array.
 */
export function validateAndTruncateMcpTextOutputWithResult(
  parts: Part[],
  serverName: string,
  toolName: string,
  spillDir?: string,
): McpTextOutputValidationResult {
  if (parts.length === 0) {
    return { parts, truncated: false };
  }

  const maxTokens = getMaxMcpOutputTokens();
  const estimatedTokens = estimateTextPartsTokens(parts);

  // Fast path: if estimated tokens are well below threshold, skip truncation
  // （高速パス: 見積もりトークン数が閾値を十分下回っていれば切り詰めを省略する）
  if (estimatedTokens < maxTokens * SKIP_THRESHOLD_RATIO) {
    return { parts, truncated: false };
  }

  // If estimated tokens are within budget, return as-is
  // （見積もりトークン数が予算内ならそのまま返す）
  // 【補足】実質的に上の高速パスと同じ結果になる（どちらも何もせず返す）。
  if (estimatedTokens <= maxTokens) {
    return { parts, truncated: false };
  }

  // Over budget — need to truncate
  // （予算超過 — 切り詰めが必要）
  runLogger.log(
    `MCP output from '${serverName}/${toolName}' exceeds token budget ` +
      `(estimated ${estimatedTokens} > ${maxTokens}). Truncating.`,
  );

  // 1. Collect all text from Parts for persistence
  // （1. 保存用に全 Part のテキストを集める。1 行 JSON は行単位で読めるよう整形し直す）
  const fullTextPieces: string[] = [];
  for (const part of parts) {
    if (typeof part.text === 'string') {
      fullTextPieces.push(reflowJsonForLineReads(part.text));
    }
  }
  const fullText = fullTextPieces.join('\n');

  // 2. Persist full output to disk so the model can read it via Read
  // （2. モデルが Read ツールで読めるよう、全出力をディスクに保存する）
  const outputFile = persistFullOutput(
    fullText,
    serverName,
    toolName,
    spillDir,
  );

  // 3. Build preview + instructions for the model
  // （3. モデル向けのプレビューと指示文を組み立てる）
  const preview = fullText.slice(0, PREVIEW_BYTES);
  const previewTruncated = preview.length < fullText.length;
  // Describe the persisted file the model will read, not the pre-reflow text.
  // （整形前のテキストではなく、モデルが実際に読む保存ファイルの内容に基づいてトークン数を示す）
  const persistedTokens = estimateTokenCount(fullText);
  const truncationNotice =
    `[OUTPUT TRUNCATED - MCP tool '${toolName}' from server '${serverName}' ` +
    `produced ~${persistedTokens} tokens (${fullText.length.toLocaleString()} characters), ` +
    `exceeding the ${maxTokens} token limit]\n\n` +
    `Full output has been saved to: ${outputFile}\n\n` +
    `Use the ${READ_FILE_TOOL_NAME} tool with offset and limit parameters to read ` +
    `specific portions of the file. If the MCP server provides pagination ` +
    `or filtering tools, prefer using those to retrieve targeted data.\n\n`;

  const instructions =
    truncationNotice +
    `Preview (first ${PREVIEW_BYTES.toLocaleString()} bytes):\n` +
    `${preview}` +
    (previewTruncated ? '\n...' : '');

  const containsNonTextParts = parts.some(
    (part) => typeof part.text !== 'string',
  );
  // 【補足】画像などテキスト以外の Part が混ざっている場合: 画像はそのまま残し、テキスト Part は
  // 合計 PREVIEW_BYTES 文字に達するまで先頭から切り出して元の位置に置き、最後に切り詰めの通知を追加する。
  // テキストだけの場合は、通知＋プレビューを 1 つのテキスト Part にまとめて返す（関数末尾）。
  if (containsNonTextParts) {
    const interleavedPreview: Part[] = [];
    let remainingPreviewChars = PREVIEW_BYTES;

    for (const part of parts) {
      if (typeof part.text !== 'string') {
        interleavedPreview.push(part);
        continue;
      }
      if (remainingPreviewChars <= 0 || part.text.length === 0) {
        continue;
      }

      const previewText = part.text.slice(0, remainingPreviewChars);
      interleavedPreview.push({ ...part, text: previewText });
      remainingPreviewChars -= previewText.length;
    }

    interleavedPreview.push({
      text:
        truncationNotice +
        `The text blocks above contain the first ${PREVIEW_BYTES.toLocaleString()} characters ` +
        `in their original positions; image positions are preserved.`,
    });
    return { parts: interleavedPreview, truncated: true };
  }

  return { parts: [{ text: instructions }], truncated: true };
}

// 【補足】truncated フラグが不要な呼び出し元向けに、Part 配列だけを返す簡易版。
export function validateAndTruncateMcpTextOutput(
  parts: Part[],
  serverName: string,
  toolName: string,
  spillDir?: string,
): Part[] {
  return validateAndTruncateMcpTextOutputWithResult(
    parts,
    serverName,
    toolName,
    spillDir,
  ).parts;
}
