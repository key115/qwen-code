/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TranscriptEntry } from '../entry/transcript-entry.js';
import type { TranscriptMessageEntry } from '../entry/transcript-message-entry.js';
import type { DecodedTranscriptLine } from './decoded-line.js';
import type { EncodedTranscriptEntry } from './encoded-entry.js';

// 【補足】このファイルの役割: トランスクリプトエントリー ⇔ JSONL 1 行 の変換（コーデック）。
// - encodeTranscriptEntry(): 書き込み側（infra/writer/append-channel.ts）が使う。
// - decodeTranscriptLine(): 読み込み側（infra/reader/file-system-reader.ts, file-system-state-reader.ts、
//   domain/impl/manager/standard-session-manager.ts）が使う。
// 読み込みでは 1 行ずつ「JSON 解析 → type 判定 → 形（必須フィールド）の検証 → 正規化」を行い、
// 壊れた行や未知の行があってもファイル全体の読み込みを失敗させない（DecodedTranscriptLine で結果を返す）。

// 【補足】このコーデックが知っている type の一覧。ここに無い type の行は 'unknown' として扱われる。
const KNOWN_ENTRY_TYPES = new Set([
  'user',
  'assistant',
  'system',
  'attachment',
  'summary',
  'custom-title',
  'ai-title',
  'last-prompt',
  'tag',
  'workspace-directories',
  'runtime-config',
  'mode',
  'content-replacement',
  'file-history-snapshot',
  'token-stats',
  'active-leaf',
  'relocated',
  'worktree-state',
]);

/**
 * Encodes exactly one complete JSONL record, including its trailing LF.
 *
 * Mirrors the legacy `encodeTranscriptEntry` behaviour.
 *
 * 日本語
 * 完全な JSONL レコードをちょうど 1 つ、末尾の LF（改行）込みでエンコードする。
 *
 * 旧実装の `encodeTranscriptEntry` と同じ挙動。
 * 【補足】1 レコードを 1 回の書き込みで丸ごと出すことで、行の途中で別の書き込みが混ざるのを防ぐ。
 */
export function encodeTranscriptEntry(
  entry: TranscriptEntry,
): EncodedTranscriptEntry {
  return {
    entry,
    bytes: Buffer.from(`${JSON.stringify(entry)}\n`, 'utf8'),
  };
}

/** Decodes one JSONL record without applying graph or resume semantics. （JSONL レコードを 1 つデコードする。グラフ構築や再開のための意味づけはここでは行わない） */
// 【補足】判定の順序:
// 1. 空行 → 'unknown'。
// 2. JSON.parse に失敗 → 'malformed'（SyntaxError 以外の例外も SyntaxError に包んで返す）。
// 3. type が無い/未知 → 'unknown'（type があれば一緒に返す）。
// 4. 既知 type だが必須フィールドが不正 → 'invalid-shape'。
// 5. それ以外 → 欠けたチェーン項目を補った上で 'entry'。
export function decodeTranscriptLine(
  line: Buffer | string,
): DecodedTranscriptLine {
  const text = typeof line === 'string' ? line : line.toString('utf8');
  if (text.length === 0) {
    return { kind: 'unknown', value: '' };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return {
      kind: 'malformed',
      error:
        error instanceof SyntaxError
          ? error
          : new SyntaxError(
              error instanceof Error ? error.message : String(error),
            ),
    };
  }

  const type = getEntryType(value);
  if (!type || !KNOWN_ENTRY_TYPES.has(type)) {
    return { kind: 'unknown', value, ...(type ? { type } : {}) };
  }
  if (!hasValidKnownEntryShape(value, type)) {
    return { kind: 'invalid-shape', value, type };
  }
  return {
    kind: 'entry',
    entry: normalizeDecodedEntry(value as TranscriptEntry),
  };
}

export function isKnownTranscriptEntryType(type: string): boolean {
  return KNOWN_ENTRY_TYPES.has(type);
}

function getEntryType(value: unknown): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return isString(value['type']) ? value['type'] : undefined;
}

// 【補足】type ごとの最小限の形チェック（必須フィールドの有無と型）。
// 戻り値型 `value is Record<string, unknown>` は型ガードで、true のときに value をオブジェクトとして扱える。
// 例: active-leaf の compactBoundaryUuid は「自動記録（explicit === false）のときだけ」許される。
function hasValidKnownEntryShape(
  value: unknown,
  type: string,
): value is Record<string, unknown> {
  if (!isRecord(value)) {
    return false;
  }

  switch (type) {
    case 'user':
    case 'assistant':
      return (
        hasString(value, 'uuid') &&
        hasString(value, 'timestamp') &&
        isRecord(value['message'])
      );
    case 'system':
      return (
        hasString(value, 'uuid') &&
        hasString(value, 'timestamp') &&
        (value['requiresActiveLeafCommit'] === undefined ||
          isBoolean(value['requiresActiveLeafCommit']))
      );
    case 'attachment':
      return (
        hasString(value, 'uuid') &&
        hasNullableString(value, 'parentUuid') &&
        isBoolean(value['isSidechain']) &&
        hasString(value, 'timestamp') &&
        hasString(value, 'cwd') &&
        hasString(value, 'sessionId') &&
        hasString(value, 'userType') &&
        hasString(value, 'version')
      );
    case 'summary':
      return hasString(value, 'leafUuid') && hasString(value, 'summary');
    case 'custom-title':
      return hasString(value, 'sessionId') && hasString(value, 'customTitle');
    case 'ai-title':
      return hasString(value, 'sessionId') && hasString(value, 'aiTitle');
    case 'last-prompt':
      return hasString(value, 'sessionId') && hasString(value, 'lastPrompt');
    case 'tag':
      return hasString(value, 'sessionId') && hasString(value, 'tag');
    case 'workspace-directories':
      return (
        hasString(value, 'sessionId') &&
        Array.isArray(value['directories']) &&
        value['directories'].every(isString)
      );
    case 'runtime-config':
      return hasString(value, 'sessionId') && isNumber(value['timestamp']);
    case 'mode':
      return (
        hasString(value, 'sessionId') &&
        (value['mode'] === 'normal' || value['mode'] === 'coordinator')
      );
    case 'content-replacement':
      return (
        hasString(value, 'sessionId') && Array.isArray(value['replacements'])
      );
    case 'file-history-snapshot':
      return (
        hasString(value, 'messageId') &&
        isRecord(value['snapshot']) &&
        isBoolean(value['isSnapshotUpdate'])
      );
    case 'token-stats':
      return (
        hasString(value, 'sessionId') &&
        isNumber(value['promptTokenCount']) &&
        isNumber(value['timestamp'])
      );
    case 'active-leaf':
      return (
        hasString(value, 'sessionId') &&
        hasNullableString(value, 'leafUuid') &&
        isBoolean(value['explicit']) &&
        (value['rewound'] === undefined || isBoolean(value['rewound'])) &&
        (value['compactBoundaryUuid'] === undefined ||
          (isString(value['compactBoundaryUuid']) &&
            value['explicit'] === false)) &&
        isNumber(value['timestamp'])
      );
    case 'relocated':
      return hasString(value, 'sessionId') && hasString(value, 'relocatedCwd');
    case 'worktree-state':
      return (
        hasString(value, 'sessionId') &&
        (value['worktreeSession'] === null ||
          hasValidWorktreeSession(value['worktreeSession']))
      );
    default:
      return false;
  }
}

// 【補足】worktree-state エントリー内の worktreeSession の形チェック（任意項目は undefined か正しい型を許容）。
function hasValidWorktreeSession(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  return (
    hasString(value, 'originalCwd') &&
    (value['preEnterOriginalCwd'] === undefined ||
      isString(value['preEnterOriginalCwd'])) &&
    hasString(value, 'worktreePath') &&
    hasString(value, 'worktreeName') &&
    hasString(value, 'sessionId') &&
    (value['worktreeBranch'] === undefined ||
      isString(value['worktreeBranch'])) &&
    (value['originalBranch'] === undefined ||
      isString(value['originalBranch'])) &&
    (value['originalHeadCommit'] === undefined ||
      isString(value['originalHeadCommit'])) &&
    (value['lifecycle'] === undefined ||
      value['lifecycle'] === 'owner' ||
      value['lifecycle'] === 'attached') &&
    (value['hookBased'] === undefined || isBoolean(value['hookBased'])) &&
    (value['enteredExisting'] === undefined ||
      isBoolean(value['enteredExisting']))
  );
}

/**
 * Older transcripts may omit chain fields; the reader normalizes them to the
 * current shape without rewriting the file.
 *
 * 日本語
 * 古いトランスクリプトではチェーン項目が省略されていることがある。読み込み側はファイルを書き換えずに、
 * 現在の形へ正規化する（parentUuid が無ければ null、isSidechain が無ければ false）。
 * 【補足】メッセージ系（user/assistant/system/attachment）以外のエントリーはそのまま返す。
 */
function normalizeDecodedEntry(entry: TranscriptEntry): TranscriptEntry {
  if (
    entry.type !== 'user' &&
    entry.type !== 'assistant' &&
    entry.type !== 'system' &&
    entry.type !== 'attachment'
  ) {
    return entry;
  }
  const message = entry as TranscriptMessageEntry & {
    parentUuid?: string | null;
    isSidechain?: boolean;
  };
  return {
    ...message,
    parentUuid: message.parentUuid ?? null,
    isSidechain: message.isSidechain ?? false,
  } as TranscriptEntry;
}

// 【補足】以下は小さな型ガード群。JSON.parse の結果は unknown 型なので、プロパティに触る前にこれらで型を確かめる。
// isRecord は「null でも配列でもないオブジェクト」を判定する（JS では typeof null === 'object' のため null を除外）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function hasString(
  record: Record<string, unknown>,
  key: string,
): boolean {
  return isString(record[key]);
}

function hasNullableString(
  record: Record<string, unknown>,
  key: string,
): boolean {
  const value = record[key];
  return value === null || isString(value);
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number';
}
