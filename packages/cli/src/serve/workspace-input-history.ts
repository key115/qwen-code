/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンで、ワークスペースごとの入力履歴
// （プロンプト履歴 'prompt' とシェルコマンド履歴 'shell'）をディスクに永続化・読み出しする。
// - 読み出し/追記の HTTP API: packages/cli/src/serve/routes/workspace-input-history.ts
// - プロンプト送信やシェル実行時の自動追記: packages/cli/src/serve/routes/session.ts
//   （extractPromptHistoryText で本文を取り出し、appendWorkspaceInputHistory で追記）
// - 保存先: prompt は ~/.qwen 配下のプロジェクト一時ディレクトリの input_history.json（JSON 配列）、
//   shell は Storage.getHistoryFilePath()（../utils/shell-history-file.ts の形式）。
// - revision は履歴内容の SHA-256 の先頭 16 桁で、クライアントが変更検知（楽観的な差分確認）に使う。
// 同じファイルへの同時書き込みは serializeByPath() でパス単位に直列化する。

import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { atomicWriteFile } from '@qwen-code/qwen-code-core/atomicFileWrite';
import {
  MAX_INPUT_HISTORY_ENTRIES,
  MAX_INPUT_HISTORY_ENTRY_CHARS,
} from '@qwen-code/qwen-code-core/utils/input-history.js';
import {
  appendShellHistoryFile,
  readShellHistoryFile,
} from '../utils/shell-history-file.js';

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列 'prompt' か 'shell'。
export type WorkspaceInputHistoryKind = 'prompt' | 'shell';

export const MAX_WORKSPACE_INPUT_HISTORY_ENTRIES = MAX_INPUT_HISTORY_ENTRIES;
export const MAX_WORKSPACE_INPUT_HISTORY_ENTRY_CHARS =
  MAX_INPUT_HISTORY_ENTRY_CHARS;

const PROMPT_HISTORY_FILENAME = 'input_history.json';

export interface WorkspaceInputHistorySnapshot {
  kind: WorkspaceInputHistoryKind;
  entries: string[];
  revision: string;
}

// 【補足】ファイルパス → そのファイルへの最後の書き込みタスクの Promise。
// モジュールスコープ（プロセス内で 1 つ）の書き込みキューで、serializeByPath() が使う。
const writeQueueByPath = new Map<string, Promise<unknown>>();

// 【補足】型ガード（戻り値型 `value is X`）。true を返した分岐では value が WorkspaceInputHistoryKind 型に絞り込まれる。
// HTTP リクエストの `kind` パラメータ検証に使う（routes/workspace-input-history.ts）。
export function isWorkspaceInputHistoryKind(
  value: unknown,
): value is WorkspaceInputHistoryKind {
  return value === 'prompt' || value === 'shell';
}

export function getWorkspaceInputHistoryFilePath(
  workspaceCwd: string,
  kind: WorkspaceInputHistoryKind,
): string {
  const storage = new Storage(workspaceCwd);
  if (kind === 'shell') {
    return storage.getHistoryFilePath();
  }
  return path.join(storage.getProjectTempDir(), PROMPT_HISTORY_FILENAME);
}

// 【補足】履歴配列の内容から短いハッシュ（revision）を作る。内容が同じなら同じ値になるので、
// クライアントは revision を比べるだけで履歴が変わったか判定できる。
function computeRevision(entries: readonly string[]): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(entries))
    .digest('hex')
    .slice(0, 16);
}

/**
 * Normalizes entries into oldest-to-newest order, deduplicating while keeping
 * each entry at its newest position, and bounding to `maxEntries`.
 *
 * 日本語
 * エントリを古い順に正規化する。重複は除去し、各エントリは最も新しい位置に残す。件数は `maxEntries` までに制限する。
 * 【補足】末尾（最新）から走査して Set で重複を除き、最後に reverse() で古い順へ戻す。
 * 文字列以外・空文字・長すぎるエントリは捨てる。
 * 例: ['a', 'b', 'a'] → ['b', 'a']
 */
function normalizeOldestFirst(
  rawEntries: readonly unknown[],
  maxEntries: number,
): string[] {
  const seen = new Set<string>();
  const newestFirst: string[] = [];
  for (let i = rawEntries.length - 1; i >= 0; i--) {
    const raw = rawEntries[i];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > MAX_WORKSPACE_INPUT_HISTORY_ENTRY_CHARS ||
      seen.has(trimmed)
    ) {
      continue;
    }
    seen.add(trimmed);
    newestFirst.push(trimmed);
    if (newestFirst.length >= maxEntries) break;
  }
  newestFirst.reverse();
  return newestFirst;
}

// 【補足】履歴ファイルを読み、古い順の配列で返す。ファイルが無い（ENOENT）場合は空配列＋fileExists:false。
// shell 履歴は専用フォーマットのため readShellHistoryFile に任せ、prompt 履歴は JSON 配列として検証する。
// JSON が不正な場合は例外を投げる（呼び出し元のルートがエラー応答にする）。
async function readRawEntriesOldestFirst(
  filePath: string,
  kind: WorkspaceInputHistoryKind,
): Promise<{ entries: string[]; fileExists: boolean }> {
  let content: string;
  try {
    content = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    // 【補足】catch の error は unknown 型なので、'code' in error などで段階的に型を絞り込んでから参照する。
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      return { entries: [], fileExists: false };
    }
    throw error;
  }

  if (kind === 'shell') {
    return { entries: await readShellHistoryFile(filePath), fileExists: true };
  }

  const parsed = JSON.parse(content) as unknown;
  if (
    !Array.isArray(parsed) ||
    !parsed.every((entry) => typeof entry === 'string')
  ) {
    throw new Error(`Invalid workspace input history file: ${filePath}`);
  }
  return {
    entries: normalizeOldestFirst(parsed, MAX_WORKSPACE_INPUT_HISTORY_ENTRIES),
    fileExists: true,
  };
}

// 【補足】JSON をアトミックに書き込む（一時ファイルに書いてからリネーム。書き込み途中のクラッシュで壊れない）。
// ディレクトリは 0o700、ファイルは 0o600（所有者のみ読み書き可）で作成し、履歴の盗み見を防ぐ。
async function writeAtomicJson(
  filePath: string,
  payload: readonly string[],
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await atomicWriteFile(filePath, JSON.stringify(payload, null, 2), {
    mode: 0o600,
    forceMode: true,
  });
}

// 【補足】同じファイルパスへのタスクを Promise チェーンで直列化する（Java でいうファイル単位のロックに相当）。
// 1. 前回タスクの Promise を取得（無ければ解決済み Promise）。
// 2. 前回の失敗は無視（catch）してから今回の task を連結する。
// 3. 完了後、自分が最後のタスクのままなら Map から削除してメモリを解放する。
// 読み出し→追記→書き込みの間に別リクエストが割り込んで更新が失われる（lost update）のを防ぐ。
function serializeByPath<T>(
  filePath: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = writeQueueByPath.get(filePath) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  writeQueueByPath.set(filePath, next);
  void next.then(
    () => {
      if (writeQueueByPath.get(filePath) === next) {
        writeQueueByPath.delete(filePath);
      }
    },
    () => {
      if (writeQueueByPath.get(filePath) === next) {
        writeQueueByPath.delete(filePath);
      }
    },
  );
  return next;
}

// 【補足】履歴を読み出して直近 limit 件（1〜最大件数に丸める）を返す。
// waitForPendingWrite が true なら、実行中の書き込みを待ってから読む（追記直後の読み出しで古い内容を返さないため）。
// 呼び出し元: routes/workspace-input-history.ts の GET ルート。
export async function readWorkspaceInputHistory(
  workspaceCwd: string,
  kind: WorkspaceInputHistoryKind,
  limit = MAX_WORKSPACE_INPUT_HISTORY_ENTRIES,
  waitForPendingWrite = false,
): Promise<WorkspaceInputHistorySnapshot> {
  const effectiveLimit = Math.max(
    1,
    Math.min(MAX_WORKSPACE_INPUT_HISTORY_ENTRIES, Math.floor(limit)),
  );
  const filePath = getWorkspaceInputHistoryFilePath(workspaceCwd, kind);
  if (waitForPendingWrite) {
    const pendingWrite = writeQueueByPath.get(filePath);
    await pendingWrite?.catch(() => {});
  }
  const { entries } = await readRawEntriesOldestFirst(filePath, kind);
  const bounded =
    entries.length > effectiveLimit
      ? entries.slice(entries.length - effectiveLimit)
      : entries;
  return {
    kind,
    entries: bounded,
    revision: computeRevision(bounded),
  };
}

// 【補足】履歴に 1 件追記し、追記後のスナップショットを返す。空・長すぎる入力は何もせず null。
// 処理の流れ（パス単位で直列化される）:
//   - shell: appendShellHistoryFile に委譲。
//   - prompt: 直前と同じ入力なら書き込まずにそのまま返す。そうでなければ既存の同一エントリを除いて末尾に追加し、
//     最大件数を超えた古いものを切り捨ててアトミックに保存する。
// 呼び出し元: routes/session.ts（プロンプト送信・シェル実行時）と routes/workspace-input-history.ts（POST）。
export async function appendWorkspaceInputHistory(
  workspaceCwd: string,
  kind: WorkspaceInputHistoryKind,
  rawEntry: string,
): Promise<WorkspaceInputHistorySnapshot | null> {
  const trimmed = rawEntry.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_WORKSPACE_INPUT_HISTORY_ENTRY_CHARS
  ) {
    return null;
  }

  const filePath = getWorkspaceInputHistoryFilePath(workspaceCwd, kind);
  return serializeByPath(filePath, async () => {
    if (kind === 'shell') {
      const entries = await appendShellHistoryFile(filePath, trimmed);
      return { kind, entries, revision: computeRevision(entries) };
    }
    const { entries, fileExists } = await readRawEntriesOldestFirst(
      filePath,
      kind,
    );
    if (fileExists && entries[entries.length - 1] === trimmed) {
      return {
        kind,
        entries,
        revision: computeRevision(entries),
      };
    }
    const nextEntries = entries.filter((item) => item !== trimmed);
    nextEntries.push(trimmed);
    const bounded =
      nextEntries.length > MAX_WORKSPACE_INPUT_HISTORY_ENTRIES
        ? nextEntries.slice(
            nextEntries.length - MAX_WORKSPACE_INPUT_HISTORY_ENTRIES,
          )
        : nextEntries;
    await writeAtomicJson(filePath, bounded);
    return {
      kind,
      entries: bounded,
      revision: computeRevision(bounded),
    };
  });
}

// 【補足】履歴に保存するプロンプト本文を決める。
// submittedPrompt（ユーザーが実際に入力した文字列）があればそれを優先し、
// 無ければ ACP のプロンプトブロック配列から type === 'text' のブロックだけを改行で連結する
// （画像やリソース参照などのブロックは履歴に入れない）。何も無ければ undefined。
// 呼び出し元: routes/session.ts のプロンプト送信処理。
export function extractPromptHistoryText(
  prompt: readonly unknown[],
  submittedPrompt?: string,
): string | undefined {
  if (typeof submittedPrompt === 'string') {
    const trimmedSubmitted = submittedPrompt.trim();
    if (trimmedSubmitted.length > 0) {
      return trimmedSubmitted;
    }
  }
  const textParts: string[] = [];
  for (const block of prompt) {
    if (
      block &&
      typeof block === 'object' &&
      !Array.isArray(block) &&
      (block as Record<string, unknown>)['type'] === 'text' &&
      typeof (block as Record<string, unknown>)['text'] === 'string'
    ) {
      const part = (
        (block as Record<string, unknown>)['text'] as string
      ).trim();
      if (part.length > 0) {
        textParts.push(part);
      }
    }
  }
  const joined = textParts.join('\n').trim();
  return joined.length > 0 ? joined : undefined;
}
