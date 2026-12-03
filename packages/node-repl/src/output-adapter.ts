/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: カーネルの実行結果（kernel-manager.ts の NodeReplExecOutcome）を、
// MCP の CallToolResult（text / image のコンテンツブロック列）に変換する。
// mcp-server.ts の `js` ツールハンドラから convertOutcomeToMcpResult() として呼ばれる。
// 主な責務: (1) LLM のコンテキストウィンドウを守るためのテキストのトークン予算（約 1 万トークン）、
// (2) 画像の検証（base64 形式・MIME とマジックバイトの一致）と枚数/総バイト数の上限、
// (3) 実行ステータス（ok 以外）の先頭表示と isError への反映。
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createDebugLogger } from './debug-log.js';
import {
  estimateTextTokenUnits,
  TOKEN_ESTIMATE_UNITS_PER_TOKEN,
} from './tokenizer.js';
import type {
  NodeReplExecOutcome,
  NodeReplImageEvent,
  NodeReplTextEvent,
} from './kernel-manager.js';

// 【補足】モデルに返すテキストの推定トークン上限と、エラーメッセージの最大文字数。
export const MAX_MODEL_TEXT_TOKENS = 10_000;
export const MAX_ERROR_CHARS = 16 * 1024;
/** Per-image decoded-byte ceiling. （画像 1 枚あたりのデコード後バイト数の上限） */
export const MAX_MODEL_IMAGE_BYTES = 4 * 1024 * 1024;
/** Aggregate ceilings so one result cannot be tens of MB of JSON on stdout. （1 つの結果が stdout 上で数十 MB の JSON にならないための合計上限） */
export const MAX_MODEL_IMAGES = 8;
export const MAX_MODEL_IMAGE_TOTAL_BYTES = 8 * 1024 * 1024;
// 【補足】tokenizer.ts の推定は「単位（unit）」で数え、TOKEN_ESTIMATE_UNITS_PER_TOKEN 単位 ≒ 1 トークン。
// 整数演算で予算管理するため、トークン上限を単位に換算しておく。
const MAX_MODEL_TEXT_UNITS =
  MAX_MODEL_TEXT_TOKENS * TOKEN_ESTIMATE_UNITS_PER_TOKEN;

const debugLogger = createDebugLogger('NODE_REPL');

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

/** MCP content block union we produce (text + image). （このモジュールが生成する MCP コンテンツブロックのユニオン型: テキスト + 画像） */
type TextBlock = { type: 'text'; text: string };
type ImageBlock = { type: 'image'; data: string; mimeType: string };
type OutputBlock = TextBlock | ImageBlock;

// 【補足】先頭のマジックバイトから実際の画像形式を判定する（PNG: 89 50 4E 47 0D 0A 1A 0A、
// JPEG: FF D8 FF、WebP: "RIFF" + 4 バイトのサイズ + "WEBP"）。宣言された MIME と中身が一致するかの検証に使う。
function sniffMime(bytes: Buffer): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 12 &&
    bytes.toString('latin1', 0, 4) === 'RIFF' &&
    bytes.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

// 【補足】画像イベントの検証。戻り値は ok で判別するユニオン型（成功時はデコード後のバイト数を返す）。
// 許可 MIME か → base64 として妥当か → サイズ上限内か → マジックバイトが宣言 MIME と一致するか、の順に確認。
function validateImage(
  image: NodeReplImageEvent,
): { ok: true; byteLength: number } | { ok: false; reason: string } {
  if (!ALLOWED_IMAGE_MIMES.has(image.mimeType)) {
    return { ok: false, reason: `unsupported image MIME ${image.mimeType}` };
  }
  if (
    image.data.length === 0 ||
    image.data.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(image.data)
  ) {
    return { ok: false, reason: 'invalid base64 image payload' };
  }
  const bytes = Buffer.from(image.data, 'base64');
  if (bytes.length === 0) return { ok: false, reason: 'empty image payload' };
  if (bytes.length > MAX_MODEL_IMAGE_BYTES) {
    return {
      ok: false,
      reason: `image exceeds ${MAX_MODEL_IMAGE_BYTES} bytes`,
    };
  }
  const sniffed = sniffMime(bytes);
  if (sniffed !== image.mimeType) {
    return {
      ok: false,
      reason: `image bytes are ${sniffed ?? 'unknown'} but declared ${image.mimeType}`,
    };
  }
  return { ok: true, byteLength: bytes.length };
}

// 【補足】テキストイベントを文字列化する。console.log/info はそのまま、warn/error 等は `[level]` を前置。
// stdout/stderr への直接出力は `[stdout]` 等を前置。nodeRepl.write() の出力（kind='write'）は加工しない。
function renderText(event: NodeReplTextEvent): string {
  if (event.kind === 'console') {
    const level = event.level ?? 'log';
    const text =
      level === 'log' || level === 'info'
        ? event.text
        : `[${level}] ${event.text}`;
    return text.endsWith('\n') ? text : `${text}\n`;
  }
  if (event.kind === 'stdout' || event.kind === 'stderr') {
    const text = `[${event.kind}] ${event.text}`;
    return text.endsWith('\n') ? text : `${text}\n`;
  }
  return event.text;
}

function capChars(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit;
  // Never split a surrogate pair.
  // サロゲートペア（絵文字などの 2 コード単位で表される文字）を決して分断しない。
  const code = text.charCodeAt(end - 1);
  if (end > 0 && code >= 0xd800 && code <= 0xdbff) end--;
  return `${text.slice(0, end)}…`;
}

// 【補足】予算（maxUnits）に収まる最長の先頭部分を二分探索で求める。
// complete=true なら全文が収まった。境界でサロゲートペアを分断しそうなら 1 文字戻す。
function takeTextWithinTokenUnits(
  text: string,
  maxUnits: number,
): { text: string; units: number; complete: boolean } {
  if (maxUnits <= 0 || text.length === 0) {
    return { text: '', units: 0, complete: text.length === 0 };
  }
  const totalUnits = estimateTextTokenUnits(text);
  if (totalUnits <= maxUnits) {
    return { text, units: totalUnits, complete: true };
  }

  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (estimateTextTokenUnits(text.slice(0, middle)) <= maxUnits) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  if (
    low > 0 &&
    low < text.length &&
    text.charCodeAt(low - 1) >= 0xd800 &&
    text.charCodeAt(low - 1) <= 0xdbff &&
    text.charCodeAt(low) >= 0xdc00 &&
    text.charCodeAt(low) <= 0xdfff
  ) {
    low--;
  }
  const prefix = text.slice(0, low);
  return {
    text: prefix,
    units: estimateTextTokenUnits(prefix),
    complete: false,
  };
}

// 【補足】予算に収まるよう切り詰め、切り詰めた場合は末尾に省略記号「…」を付ける（その分の予算も確保する）。
function capTextToTokenUnits(
  text: string,
  maxUnits: number,
): { text: string; truncated: boolean } {
  const taken = takeTextWithinTokenUnits(text, maxUnits);
  if (taken.complete) return { text: taken.text, truncated: false };
  const ellipsis = '…';
  const ellipsisUnits = estimateTextTokenUnits(ellipsis);
  if (maxUnits < ellipsisUnits) return { text: taken.text, truncated: true };
  const withRoom = takeTextWithinTokenUnits(text, maxUnits - ellipsisUnits);
  return { text: `${withRoom.text}${ellipsis}`, truncated: true };
}

/** Append text to the trailing text block, coalescing consecutive text. （末尾のテキストブロックに追記し、連続するテキストを 1 ブロックにまとめる） */
function pushText(blocks: OutputBlock[], text: string): void {
  if (text.length === 0) return;
  const previous = blocks.at(-1);
  if (previous && previous.type === 'text') {
    previous.text += text;
  } else {
    blocks.push({ type: 'text', text });
  }
}

/**
 * Converts a kernel execution outcome into an MCP CallToolResult:
 * text + image content blocks, with a ~10k-token prose budget, image metadata
 * outside that budget, and base64/MIME image validation. Status is folded
 * into `isError` plus a leading status text block
 * (MCP has no first-class error-type or display/model split).
 *
 * 日本語
 * カーネルの実行結果を MCP の CallToolResult に変換する: テキスト＋画像のコンテンツブロックで、
 * 文章部分には約 1 万トークンの予算を設け、画像メタデータはその予算の外で扱い、画像は base64/MIME を
 * 検証する。ステータスは `isError` と先頭のステータステキストブロックに畳み込む
 * （MCP にはエラー種別や「表示用/モデル用」の区別を表す第一級の仕組みが無いため）。
 *
 * 【補足】処理の流れ:
 * 1. ok 以外ならエラー情報（name/message/code/details/stack）から statusNotice を作る
 * 2. 固定の通知文（切り詰め/画像破棄/画像省略）とステータス分の予算を先に確保し、残りを本文に割り当てる
 * 3. イベントを順に処理: テキストは予算内で追加、画像は検証と合計上限を満たせば追加
 * 4. 末尾に切り詰め・破棄・省略の通知を付け、何も出力が無ければ nodeRepl.write() の使い方を案内する
 */
export function convertOutcomeToMcpResult(
  outcome: NodeReplExecOutcome,
): CallToolResult {
  const blocks: OutputBlock[] = [];
  const truncationNotice = `[node_repl text truncated near ${MAX_MODEL_TEXT_TOKENS} estimated tokens]\n`;
  const droppedImagesNotice =
    outcome.imagesDropped > 0
      ? `[${outcome.imagesDropped} image(s) dropped by the raw sanity limit]\n`
      : '';

  let errorText: string | undefined;
  let statusNotice = '';
  if (outcome.status !== 'ok') {
    const error = outcome.error ?? {
      name: 'Error',
      message: `node_repl execution ${outcome.status}`,
    };
    errorText = `${capChars(error.name, 1024)}: ${capChars(error.message, MAX_ERROR_CHARS)}`;
    if (error.code || error.details) {
      errorText = capChars(errorText, 4096);
      if (error.code) errorText += `\nCode: ${capChars(error.code, 256)}`;
      if (error.details)
        errorText += `\nDetails: ${capChars(error.details, 4096)}`;
    }
    if (outcome.status === 'error' && error.stack) {
      errorText += `\n${capChars(error.stack, 2048)}`;
    }
    // Preserve the 5-way status that MCP's boolean isError would otherwise lose.
    // MCP の真偽値 isError だけでは失われてしまう 5 通りのステータスを、テキストとして保持する。
    statusNotice = `[node_repl ${outcome.status}] ${errorText}\n`;
  }

  const noticeSeparators = '\n\n\n';
  // Reserve for a worst-case "images omitted" notice too, so emitting it cannot
  // push the result past the token budget (notices bypass addBudgetedText).
  // 最悪ケースの「画像省略」通知の分も予約しておき、それを出力しても結果がトークン予算を
  // 超えないようにする（通知は addBudgetedText を経由しないため）。
  const imagesOmittedNoticeReserve =
    '[999 image(s) omitted: model image budget exceeded]\n';
  const fixedNoticeUnits = estimateTextTokenUnits(
    truncationNotice +
      droppedImagesNotice +
      imagesOmittedNoticeReserve +
      noticeSeparators,
  );
  const cappedStatusNotice = capTextToTokenUnits(
    statusNotice,
    Math.max(0, MAX_MODEL_TEXT_UNITS - fixedNoticeUnits),
  );
  const reservedTextUnits =
    fixedNoticeUnits + estimateTextTokenUnits(cappedStatusNotice.text);
  let remainingTextUnits = Math.max(
    0,
    MAX_MODEL_TEXT_UNITS - reservedTextUnits,
  );
  let textWasTruncated = cappedStatusNotice.truncated;
  let validImages = 0;

  const addBudgetedText = (text: string) => {
    if (text.length === 0) return;
    if (remainingTextUnits <= 0) {
      textWasTruncated = true;
      return;
    }
    const taken = takeTextWithinTokenUnits(text, remainingTextUnits);
    pushText(blocks, taken.text);
    if (taken.complete) {
      remainingTextUnits -= taken.units;
    } else {
      // Budget is spent: saturate so later events hit the fast path instead of
      // re-running a binary search that can only yield an empty prefix.
      // 予算を使い切った: 残量を 0 に飽和させ、以降のイベントが空の先頭部分しか得られない
      // 二分探索を再実行せず、高速パス（即 return）に入るようにする。
      remainingTextUnits = 0;
      textWasTruncated = true;
    }
  };

  // 【補足】通知文の追加（予算を消費しない）。直前のテキストが改行で終わっていなければ改行を挟む。
  const pushNotice = (notice: string) => {
    if (notice.length === 0) return;
    const previous = blocks.at(-1);
    if (previous && previous.type === 'text' && !previous.text.endsWith('\n')) {
      pushText(blocks, '\n');
    }
    pushText(blocks, notice);
  };

  // The status notice leads the output so the model sees the failure first.
  // モデルが最初に失敗を目にするよう、ステータス通知を出力の先頭に置く。
  pushNotice(cappedStatusNotice.text);

  let imageBytesEmitted = 0;
  let imagesOverBudget = 0;

  for (const event of outcome.events) {
    if (event.type === 'text') {
      addBudgetedText(renderText(event));
      continue;
    }
    const verdict = validateImage(event);
    if (!verdict.ok) {
      addBudgetedText(`[image rejected: ${verdict.reason}]`);
      continue;
    }
    // Aggregate budget: one tool result must not become tens of MB of JSON.
    // 合計予算: 1 つのツール結果が数十 MB の JSON になってはならない。
    if (
      validImages >= MAX_MODEL_IMAGES ||
      imageBytesEmitted + verdict.byteLength > MAX_MODEL_IMAGE_TOTAL_BYTES
    ) {
      imagesOverBudget++;
      continue;
    }
    validImages++;
    imageBytesEmitted += verdict.byteLength;
    // 【補足】画像メタデータは直前にテキストブロックとして置く（テキスト予算の対象外）。
    if (event.metadata !== undefined) {
      blocks.push({
        type: 'text',
        text: `[image metadata] ${event.metadata}\n`,
      });
    }
    blocks.push({ type: 'image', data: event.data, mimeType: event.mimeType });
  }

  if (textWasTruncated || outcome.rawTextTruncated) {
    debugLogger.debug(
      `[node-repl] model text truncated (generation=${outcome.stats.generation}, pid=${outcome.stats.pid ?? 'none'}, modelBudgetTokens=${MAX_MODEL_TEXT_TOKENS}, rawTextTruncated=${outcome.rawTextTruncated})`,
    );
    pushNotice(truncationNotice);
  }
  pushNotice(droppedImagesNotice);
  if (imagesOverBudget > 0) {
    pushNotice(
      `[${imagesOverBudget} image(s) omitted: model image budget exceeded]\n`,
    );
  }

  const content: OutputBlock[] =
    blocks.length > 0
      ? blocks
      : [
          {
            type: 'text',
            text: '[node_repl ok — no output; use nodeRepl.write(value) to return a value]',
          },
        ];
  const result: CallToolResult = {
    content: content as CallToolResult['content'],
  };
  if (outcome.status !== 'ok') {
    result.isError = true;
  }
  return result;
}
