/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import type {
  Entry,
  TranscriptMessage,
  TranscriptWorktreeSession,
} from '../../protocol/transcript/entry.js';
import type { Message } from '../../protocol/transcript/message.js';
import {
  getDisplayablePromptText,
  getRealUserPromptText,
  getUserPromptFallbackText,
  getUserTextBlocks,
  isHiddenUserMessageInDefaultHistory,
  parseBashInputPromptText,
} from '../../protocol/transcript/message-utils.js';
import { decodeTranscriptLine } from './entry-codec.js';

// 【補足】このファイルの役割: セッション一覧（/resume のピッカー等）に表示する「カタログ情報」
// （表示名、最初のユーザー発言、開始時刻、ブランチ、作業ディレクトリ、再開可能かどうか等）を、
// トランスクリプトファイル全体を読まずに安く取り出す。
// 仕組み: ファイルが 128KiB 以下なら全部、それより大きければ先頭 64KiB と末尾 64KiB だけを読む。
// 先頭の途中で切れた行からは、最初のユーザー発言だけを文字列走査で部分的に取り出す（extractPartialHeadPrompt）。
// 呼び出し元: packages/harness/core/src/services/transcriptSessionService.ts の一覧作成処理。

// 【補足】先頭・末尾それぞれで読むバイト数（64KiB）と、全部読む場合の上限（128KiB）。
export const SESSION_CATALOG_CHUNK_BYTES = 64 * 1024;
export const SESSION_CATALOG_MAX_READ_BYTES = SESSION_CATALOG_CHUNK_BYTES * 2;

// 【補足】再開可能か: yes=再開できるメッセージを見つけた / no=全体を読んだが無かった /
// unknown=一部しか読んでいないので判断できない（選択時に完全検証される）
export type CatalogResumability = 'yes' | 'no' | 'unknown';

export interface TranscriptSessionCatalogMetadata {
  startTime?: string;
  displayName: string;
  firstUserMessage: string;
  summary?: string;
  customTitle?: string;
  aiTitle?: string;
  lastPrompt?: string;
  directories?: string[];
  forkedFrom?: {
    sessionId: string;
    messageUuid: string;
  };
  gitBranch?: string;
  cwd?: string;
  worktreeSession?: TranscriptWorktreeSession | null;
  resumability: CatalogResumability;
  bytesRead: number;
}

// 【補足】行を順に読みながら情報を溜めていく作業用オブジェクト。最初の値だけ採るもの（startTime や
// firstRealPrompt。`??=` で未設定時のみ代入）と、後勝ちで上書きするもの（タイトル、ブランチ等）がある。
interface CatalogAccumulator {
  startTime?: string;
  firstRealPrompt?: string;
  firstFallbackPrompt?: string;
  summary?: string;
  customTitle?: string;
  aiTitle?: string;
  lastPrompt?: string;
  directories?: string[];
  forkedFrom?: {
    sessionId: string;
    messageUuid: string;
  };
  gitBranch?: string;
  messageCwd?: string;
  relocatedCwd?: string;
  worktreeSession?: TranscriptWorktreeSession | null;
  hasWorktreeState: boolean;
  hasResumableMessage: boolean;
}

// 【補足】部分読み込みの結果。head=先頭チャンクの生テキスト（最終行が途中で切れている可能性あり）、
// completeText=head のうち改行で完結している部分、tailText=末尾チャンクの最初の改行以降（途中から始まる行を除く）。
interface BoundedTranscriptRead {
  head: string;
  completeText: string;
  tailText: string;
  isCompleteFile: boolean;
  bytesRead: number;
}

function createAccumulator(): CatalogAccumulator {
  return {
    hasWorktreeState: false,
    hasResumableMessage: false,
  };
}

// 【補足】表示用ラベルの正規化: 連続空白・改行を 1 つの空白にまとめ、空なら undefined、
// 400 コードポイントを超えたら切り詰めて「…」を付ける。Array.from で分割するのは、
// サロゲートペア（絵文字など）を途中で切らないため（string.length は UTF-16 単位なので）。
function normalizeCatalogLabel(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return undefined;
  }
  const codePoints = Array.from(normalized);
  return codePoints.length <= 400
    ? normalized
    : `${codePoints.slice(0, 400).join('')}…`;
}

// 【補足】このメッセージがあれば「再開する意味のあるセッション」とみなせるかを判定する。
// assistant の応答、compact 要約、既定の履歴で非表示でない実際のユーザー入力（人間が入力したもの、
// または `!` で始まる bash 入力）が対象。システムが自動で差し込んだ非表示ユーザーメッセージだけのセッションは対象外。
function isResumableMessage(message: Message): boolean {
  if (message.type === 'assistant') {
    return true;
  }
  if (message.type === 'system') {
    return message.isCompactSummary === true;
  }
  if (message.type !== 'user') {
    return false;
  }
  if (message.isCompactSummary === true) {
    return true;
  }
  if (isHiddenUserMessageInDefaultHistory(message)) {
    return false;
  }
  if (
    getRealUserPromptText(message) !== null ||
    (message.origin?.kind === 'human' && message.message !== undefined)
  ) {
    return true;
  }
  return getUserTextBlocks(message).some(
    (text) => parseBashInputPromptText(text) !== null,
  );
}

// 【補足】会話メッセージ 1 件を集計に反映する。サイドチェーン（サブエージェント等の脇道の会話）は無視する。
function consumeMessage(
  accumulator: CatalogAccumulator,
  message: TranscriptMessage,
): void {
  if (message.isSidechain) {
    return;
  }

  accumulator.startTime ??= message.timestamp;
  if (message.gitBranch) {
    accumulator.gitBranch = message.gitBranch;
  }
  if (message.cwd) {
    accumulator.messageCwd = message.cwd;
  }
  if (message.forkedFrom) {
    accumulator.forkedFrom = message.forkedFrom;
  }
  if (isResumableMessage(message)) {
    accumulator.hasResumableMessage = true;
  }

  if (message.type !== 'user') {
    return;
  }
  accumulator.firstRealPrompt ??= normalizeCatalogLabel(
    getRealUserPromptText(message) ?? undefined,
  );
  accumulator.firstFallbackPrompt ??= normalizeCatalogLabel(
    getUserPromptFallbackText(message) ?? undefined,
  );
}

// 【補足】エントリ 1 件を種類ごとに集計へ反映する。タイトル等のメタデータは、同じファイルに
// 他セッション（fork 元など）のレコードが混ざっていることがあるため、sessionId が一致するものだけ採用する。
// active-leaf で explicit かつ leafUuid=null は「明示的に空の状態へ巻き戻した」ことを表し、
// メッセージが無くても再開可能とみなす【推測】。
function consumeEntry(
  accumulator: CatalogAccumulator,
  entry: Entry,
  sessionId: string,
): void {
  if (
    entry.type === 'user' ||
    entry.type === 'assistant' ||
    entry.type === 'system'
  ) {
    consumeMessage(accumulator, entry);
    return;
  }

  switch (entry.type) {
    case 'active-leaf':
      if (
        entry.sessionId === sessionId &&
        entry.explicit &&
        entry.leafUuid === null
      ) {
        accumulator.hasResumableMessage = true;
      }
      break;
    case 'summary':
      accumulator.summary = normalizeCatalogLabel(entry.summary);
      break;
    case 'custom-title':
      if (entry.sessionId === sessionId) {
        accumulator.customTitle = normalizeCatalogLabel(entry.customTitle);
      }
      break;
    case 'ai-title':
      if (entry.sessionId === sessionId) {
        accumulator.aiTitle = normalizeCatalogLabel(entry.aiTitle);
      }
      break;
    case 'last-prompt':
      if (entry.sessionId === sessionId) {
        accumulator.lastPrompt = normalizeCatalogLabel(
          getDisplayablePromptText(entry.lastPrompt),
        );
      }
      break;
    case 'workspace-directories':
      if (entry.sessionId === sessionId) {
        accumulator.directories = [...entry.directories];
      }
      break;
    case 'relocated':
      if (entry.sessionId === sessionId) {
        accumulator.relocatedCwd = entry.relocatedCwd;
      }
      break;
    case 'worktree-state':
      if (entry.sessionId === sessionId) {
        accumulator.hasWorktreeState = true;
        accumulator.worktreeSession = entry.worktreeSession;
      }
      break;
    default:
      break;
  }
}

function consumeLines(
  accumulator: CatalogAccumulator,
  text: string,
  sessionId: string,
): void {
  for (const line of text.split('\n')) {
    if (!line.trim()) {
      continue;
    }
    const decoded = decodeTranscriptLine(line);
    if (decoded.kind === 'entry') {
      consumeEntry(accumulator, decoded.entry, sessionId);
    }
  }
}

// 【補足】途中で切れているかもしれない JSON テキストの中から、文字列値の先頭部分だけを手書きでデコードする。
// valueStart は開き引用符の直後の位置。閉じ引用符・最大文字数・テキスト終端・不正なエスケープのいずれかで止まる。
// JSON.parse は行全体が揃っていないと使えないため、このような部分デコーダーが必要になる。
function decodeJsonStringPrefix(
  text: string,
  valueStart: number,
  maxCodePoints = 400,
): string | undefined {
  let result = '';
  let cursor = valueStart;
  let codePoints = 0;

  while (cursor < text.length && codePoints < maxCodePoints) {
    const character = text[cursor]!;
    if (character === '"') {
      break;
    }
    if (character !== '\\') {
      result += character;
      cursor++;
      codePoints++;
      continue;
    }

    const escape = text[cursor + 1];
    if (escape === undefined) {
      break;
    }
    const simpleEscapes: Record<string, string> = {
      '"': '"',
      '\\': '\\',
      '/': '/',
      b: '\b',
      f: '\f',
      n: '\n',
      r: '\r',
      t: '\t',
    };
    if (escape in simpleEscapes) {
      result += simpleEscapes[escape];
      cursor += 2;
      codePoints++;
      continue;
    }
    if (escape === 'u') {
      const hex = text.slice(cursor + 2, cursor + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
        break;
      }
      result += String.fromCharCode(Number.parseInt(hex, 16));
      cursor += 6;
      codePoints++;
      continue;
    }
    break;
  }

  return normalizeCatalogLabel(result);
}

// 【補足】from 以降で `"content"` / `"text"` キーを探し、`: "` の後ろ（文字列値の中身の開始位置）を返す。
// 値が文字列でない（配列など）場合は undefined。
function findStringValueStart(
  text: string,
  key: 'content' | 'text',
  from: number,
): number | undefined {
  const marker = `"${key}"`;
  const markerIndex = text.indexOf(marker, from);
  if (markerIndex < 0) {
    return undefined;
  }
  let cursor = markerIndex + marker.length;
  while (cursor < text.length && /\s/.test(text[cursor]!)) cursor++;
  if (text[cursor] !== ':') return undefined;
  cursor++;
  while (cursor < text.length && /\s/.test(text[cursor]!)) cursor++;
  return text[cursor] === '"' ? cursor + 1 : undefined;
}

function extractPartialHeadPrompt(head: string): string | undefined {
  // Writer-produced JSONL records place `type` first. Non-canonical legacy
  // records with another key order deliberately skip partial extraction; a
  // large inconclusive session stays visible and is fully validated on select.
  // Writer が出力する JSONL レコードは `type` を先頭に置く。キー順の異なる非標準な旧形式レコードは
  // 意図的に部分抽出の対象外にする。判断のつかない大きなセッションも一覧には表示され、
  // 選択されたときに完全に検証される。
  // 【補足】手順: 最初の user レコードの開始位置を探す → その後の "message" → "content" を探す →
  // content が文字列ならそれを、配列なら最初の "text" の値を部分デコードして返す。
  const markers = ['{"type":"user"', '\n{"type":"user"'];
  let lineStart = -1;
  for (const marker of markers) {
    const index = head.indexOf(marker);
    if (index >= 0 && (lineStart < 0 || index < lineStart)) {
      lineStart = index + (marker.startsWith('\n') ? 1 : 0);
    }
  }
  if (lineStart < 0) {
    return undefined;
  }

  const messageIndex = head.indexOf('"message"', lineStart);
  if (messageIndex < 0) {
    return undefined;
  }
  const contentMarker = head.indexOf('"content"', messageIndex);
  if (contentMarker < 0) {
    return undefined;
  }
  const contentValueStart = findStringValueStart(
    head,
    'content',
    contentMarker,
  );
  if (contentValueStart !== undefined) {
    return decodeJsonStringPrefix(head, contentValueStart);
  }
  const textValueStart = findStringValueStart(head, 'text', contentMarker);
  return textValueStart === undefined
    ? undefined
    : decodeJsonStringPrefix(head, textValueStart);
}

// 【補足】先頭チャンクの途中で切れた行から抜き出したプロンプトで、仮のユーザーメッセージ（syntheticMessage）を作り、
// 通常のメッセージと同じ判定関数に通して最初の発言・再開可能性を補う。
// `as Message` は型アサーション（Java のキャストに近いが実行時チェックは無い）。
function consumePartialHead(
  accumulator: CatalogAccumulator,
  head: string,
): void {
  const prompt = extractPartialHeadPrompt(head);
  if (!prompt) {
    return;
  }
  const syntheticMessage = {
    type: 'user',
    uuid: 'catalog-partial-user',
    timestamp: '',
    message: { role: 'user', content: prompt },
  } as Message;
  accumulator.firstRealPrompt ??= normalizeCatalogLabel(
    getRealUserPromptText(syntheticMessage) ?? undefined,
  );
  accumulator.firstFallbackPrompt ??= normalizeCatalogLabel(
    getUserPromptFallbackText(syntheticMessage) ?? undefined,
  );
  if (isResumableMessage(syntheticMessage)) {
    accumulator.hasResumableMessage = true;
  }
}

async function readAt(
  handle: fs.FileHandle,
  length: number,
  position: number,
): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

// 【補足】ファイルを最大 128KiB だけ読む。小さければ全部、大きければ先頭と末尾の 64KiB ずつ。
// 末尾チャンクは最初の改行までを捨て、途中から始まる不完全な行をデコードしないようにする。
// 注意: resume-reader.ts にも同名の readBoundedTranscript があるが、こちらはモジュール内部専用の別関数。
async function readBoundedTranscript(
  filePath: string,
  fileSize: number,
): Promise<BoundedTranscriptRead> {
  const handle = await fs.open(filePath, 'r');
  try {
    if (fileSize <= SESSION_CATALOG_MAX_READ_BYTES) {
      const buffer = await readAt(handle, fileSize, 0);
      const text = buffer.toString('utf8');
      return {
        head: text,
        completeText: text,
        tailText: '',
        isCompleteFile: true,
        bytesRead: buffer.length,
      };
    }

    const headBuffer = await readAt(handle, SESSION_CATALOG_CHUNK_BYTES, 0);
    const tailStart = Math.max(0, fileSize - SESSION_CATALOG_CHUNK_BYTES);
    const tailBuffer = await readAt(
      handle,
      SESSION_CATALOG_CHUNK_BYTES,
      tailStart,
    );
    const head = headBuffer.toString('utf8');
    const tail = tailBuffer.toString('utf8');
    const headBoundary = head.lastIndexOf('\n');
    const tailBoundary = tail.indexOf('\n');

    return {
      head,
      completeText: headBoundary < 0 ? '' : head.slice(0, headBoundary + 1),
      tailText: tailBoundary < 0 ? '' : tail.slice(tailBoundary + 1),
      isCompleteFile: false,
      bytesRead: headBuffer.length + tailBuffer.length,
    };
  } finally {
    await handle.close();
  }
}

// 【補足】公開 API。1 セッション分のカタログ情報を返す。
// 1. 部分読み込み → 2. 先頭の完結行を集計 → 3. 途中で切れていれば先頭の部分行から最初の発言を補う →
// 4. 末尾の行を集計（後勝ちのタイトル等は末尾の値が優先される）
// 表示名の優先順位: ユーザーが付けたタイトル > AI 生成タイトル > 最後のプロンプト > 要約 > 最初の発言。
// cwd は worktree のパス > 移動（relocated）後のパス > メッセージに記録された cwd の順。
// `...(cond ? {...} : {})` は条件付きでプロパティを追加するスプレッドのイディオム。
export async function readTranscriptSessionCatalogMetadata(
  filePath: string,
  sessionId: string,
  fileSize: number,
): Promise<TranscriptSessionCatalogMetadata> {
  const bounded = await readBoundedTranscript(filePath, fileSize);
  const accumulator = createAccumulator();
  consumeLines(accumulator, bounded.completeText, sessionId);
  if (!bounded.isCompleteFile) {
    consumePartialHead(accumulator, bounded.head);
  }
  consumeLines(accumulator, bounded.tailText, sessionId);

  const firstUserMessage =
    accumulator.firstRealPrompt ??
    accumulator.firstFallbackPrompt ??
    'Empty conversation';
  const displayName =
    accumulator.customTitle ??
    accumulator.aiTitle ??
    accumulator.lastPrompt ??
    accumulator.summary ??
    firstUserMessage;
  const resumability: CatalogResumability = accumulator.hasResumableMessage
    ? 'yes'
    : bounded.isCompleteFile
      ? 'no'
      : 'unknown';

  return {
    startTime: accumulator.startTime,
    displayName,
    firstUserMessage,
    summary: accumulator.summary,
    customTitle: accumulator.customTitle,
    aiTitle: accumulator.aiTitle,
    lastPrompt: accumulator.lastPrompt,
    directories: accumulator.directories,
    forkedFrom: accumulator.forkedFrom,
    gitBranch:
      accumulator.worktreeSession?.worktreeBranch ?? accumulator.gitBranch,
    cwd:
      accumulator.worktreeSession?.worktreePath ??
      accumulator.relocatedCwd ??
      accumulator.messageCwd,
    ...(accumulator.hasWorktreeState
      ? { worktreeSession: accumulator.worktreeSession ?? null }
      : {}),
    resumability,
    bytesRead: bounded.bytesRead,
  };
}
