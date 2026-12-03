/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type { FileHistorySnapshot } from '../../file-history/file-history.js';
import type {
  ContentReplacementEntry,
  TranscriptMessage,
} from '../../protocol/transcript/entry.js';
import { transcriptToMessage } from '../../protocol/transcript/conversions.js';
import type { Message } from '../../protocol/transcript/message.js';
import {
  getAssistantTextBlocks,
  isWellFormedAttachmentPayload,
} from '../../protocol/transcript/message-utils.js';
import {
  formatApiErrorDisplayMessage,
  resolvePersistedApiErrorDisplay,
} from '../../utils/errorParsing.js';
import { runLogger } from '../../utils/runLogger.js';
import {
  hasReplacementTarget,
  isRecord,
  normalizeSelectedMessage,
} from './read-compatibility.js';
import type { CompatibleTranscriptView } from './compatibility.js';
import type { ResolvedTranscriptChain } from './graph-resolver.js';
import type { TranscriptIndex } from './index.js';

// 【補足】このファイルの役割: 解決済みの会話チェーン（トランスクリプト上の生レコード）を、
// セッション再開時に使う「実行時の状態」へ変換（射影: projection）する。
// - messages: LLM への送信や画面表示に使う Message 配列（transcriptToMessage で変換）
// - fileHistorySnapshots: ファイル編集の巻き戻し（ロールバック）用スナップショット
// - contentReplacements: 大きなツール出力などを要約スタブに置き換えた記録
// 射影時に、壊れた添付の除去、重複したエラー表示の除去、結果の無いツール呼び出しの除去も行う。
// 主な呼び出し元: repository.ts（projectTranscriptSession）、historical-lineage.ts（projectTranscriptMessages）。

// 【補足】射影結果。chain は生レコード（壊れた添付を除去済み）、messages は実行時メッセージ。
// contentReplacements は sessionId → 置換情報の配列。
export interface ProjectedTranscriptSession {
  readonly resolved: ResolvedTranscriptChain;
  readonly index: TranscriptIndex;
  readonly compatible: CompatibleTranscriptView;
  readonly chain: readonly TranscriptMessage[];
  readonly messages: readonly Message[];
  readonly leafUuid?: string;
  readonly fileHistorySnapshots: readonly FileHistorySnapshot[];
  readonly contentReplacements: ReadonlyMap<
    string,
    ReadonlyArray<ContentReplacementEntry['replacements'][number]>
  >;
}

// 【補足】'runtime' = 最後の圧縮境界以降だけ（LLM に送る用）、'historical' = 全体から圧縮内部メッセージを除いたもの（表示・fork 用）。
export type TranscriptProjectionView = 'runtime' | 'historical';

/** Converts an immutable index and resolved chain into runtime resume state. （不変のインデックスと解決済みチェーンを、実行時のレジューム状態に変換する。） */
export function projectTranscriptSession(
  index: TranscriptIndex,
  compatible: CompatibleTranscriptView,
  resolved: ResolvedTranscriptChain,
  projection: TranscriptProjectionView = 'runtime',
): ProjectedTranscriptSession {
  const chain = dropMalformedAttachments(resolved.messages);
  return {
    index,
    resolved,
    compatible,
    chain,
    messages: projectNormalizedTranscriptMessages(chain, projection),
    ...(resolved.leafUuid ? { leafUuid: resolved.leafUuid } : {}),
    fileHistorySnapshots: buildFileHistorySnapshotChain(index, chain),
    contentReplacements: projectContentReplacements(index, chain),
  };
}

/** Projects a complete lineage into runtime or visible historical messages. （完全な系列を、実行時メッセージまたは表示用の過去メッセージに射影する。） */
export function projectTranscriptMessages(
  chain: readonly TranscriptMessage[],
  projection: TranscriptProjectionView,
): readonly Message[] {
  return projectNormalizedTranscriptMessages(
    dropMalformedAttachments(chain),
    projection,
  );
}

// 【補足】射影の本体。runtime なら最後の圧縮境界以降に絞り、各メッセージを検証・正規化してから
// Message に変換する。historical なら圧縮要約と境界を除く。最後に結果の無いツール呼び出しを取り除く。
function projectNormalizedTranscriptMessages(
  chain: readonly TranscriptMessage[],
  projection: TranscriptProjectionView,
): readonly Message[] {
  const selectedChain =
    projection === 'runtime' ? selectLatestRuntimeChain(chain) : chain;
  const messages = projectRuntimeMessages(
    selectedChain.map(normalizeSelectedMessage),
  );
  const projected =
    projection === 'historical'
      ? messages.filter((message) => !isCompactInternalMessage(message))
      : messages;
  return filterUnresolvedToolUses(projected);
}

// 【補足】最後の圧縮境界（compact_boundary）から後ろだけを返す。境界の後には要約メッセージが続くため、
// それ以前の生の会話は LLM に送らなくてよい（コンテキストウィンドウの節約）。
function selectLatestRuntimeChain(
  chain: readonly TranscriptMessage[],
): readonly TranscriptMessage[] {
  const boundaryIndex = chain.findLastIndex(
    (message) =>
      message.type === 'system' && message.subtype === 'compact_boundary',
  );
  return boundaryIndex >= 0 ? chain.slice(boundaryIndex) : chain;
}

// 【補足】圧縮処理の内部メッセージ（要約・境界）か。履歴表示ではユーザーに見せない。
function isCompactInternalMessage(message: Message): boolean {
  return (
    message.isCompactSummary === true ||
    (message.type === 'system' && message.subtype === 'compact_boundary')
  );
}

/**
 * Drops malformed attachment payloads after graph resolution so a bad node
 * cannot truncate its valid ancestors. Descendants are reparented around each
 * removed node, preserving a continuous chain for resume and fork.
 *
 * 日本語
 * グラフ解決の後で、壊れた添付（attachment）のペイロードを取り除く。こうすることで、不正なノード 1 つが
 * その有効な祖先まで切り捨ててしまうことを防ぐ。取り除いたノードの子孫は、そのノードを飛ばして親に
 * つなぎ直す（reparent）ので、resume や fork で使うチェーンは連続したまま保たれる。
 *
 * 【補足】例: A → X（壊れた添付）→ B なら、結果は A → B（B の parentUuid を A に書き換えた新オブジェクト）。
 */
export function dropMalformedAttachments(
  chain: readonly TranscriptMessage[],
): TranscriptMessage[] {
  const droppedParents = new Map<string, string | null>();
  const result: TranscriptMessage[] = [];

  // Values stored in droppedParents are already resolved to a retained uuid
  // (or null), so a single lookup is enough — no ancestor walk needed.
  // droppedParents に格納される値は、既に「残っている UUID（または null）」に解決済み。
  // そのため 1 回引くだけで十分で、祖先を遡る必要はない。
  const nearestRetainedParent = (uuid: string | null): string | null =>
    uuid !== null && droppedParents.has(uuid)
      ? (droppedParents.get(uuid) ?? null)
      : uuid;

  for (const entry of chain) {
    if (
      entry.type === 'attachment' &&
      !isWellFormedAttachmentPayload(entry.attachment)
    ) {
      droppedParents.set(entry.uuid, nearestRetainedParent(entry.parentUuid));
      continue;
    }
    if (droppedParents.size === 0) {
      result.push(entry);
      continue;
    }

    const parentUuid = nearestRetainedParent(entry.parentUuid);
    const logicalParentUuid =
      entry.logicalParentUuid === undefined
        ? undefined
        : nearestRetainedParent(entry.logicalParentUuid);
    if (
      parentUuid === entry.parentUuid &&
      logicalParentUuid === entry.logicalParentUuid
    ) {
      result.push(entry);
      continue;
    }
    result.push({
      ...entry,
      parentUuid,
      ...(logicalParentUuid !== undefined ? { logicalParentUuid } : {}),
    });
  }

  if (droppedParents.size > 0) {
    runLogger.warn(
      'transcript.resume.malformed_attachments_dropped',
      `count=${droppedParents.size}`,
    );
  }
  return result;
}

// 【補足】生レコードを Message に変換する。古い形式で二重に保存された API エラー表示
// （assistant の合成エラー + それを表示用に変換した system/error）は、system 側を捨てて 1 つにする。
function projectRuntimeMessages(
  chain: readonly TranscriptMessage[],
): Message[] {
  const messagesByUuid = new Map(
    chain.map((message) => [message.uuid, message]),
  );
  return chain.flatMap((entry): Message[] => {
    if (entry.type === 'system' && entry.subtype === 'error') {
      const parent = entry.parentUuid
        ? messagesByUuid.get(entry.parentUuid)
        : undefined;
      if (
        parent?.type === 'assistant' &&
        parent.isApiErrorMessage &&
        !parent.modelError &&
        isMatchingLegacyApiErrorDisplay(entry.content, parent)
      ) {
        // Older local TUI transcripts persisted both the technical synthetic
        // assistant error and a derived system/error display record. Keep the
        // structured synthetic record as the single canonical resume item.
        // 古いローカル TUI のトランスクリプトは、技術的な合成 assistant エラーと、そこから派生した
        // system/error 表示レコードの両方を保存していた。構造化された合成レコードを、
        // レジューム時の唯一の正規の項目として残す。
        return [];
      }
    }
    return [transcriptToMessage(entry)];
  });
}

// 【補足】system/error の本文が、親 assistant エラーから生成される表示文言（コード付き/なし）と一致するか。
// 一致したときだけ重複とみなす（無関係なエラー表示を誤って消さないため）。
function isMatchingLegacyApiErrorDisplay(
  systemContent: string,
  parent: Extract<TranscriptMessage, { type: 'assistant' }>,
): boolean {
  const rawError = getAssistantTextBlocks(parent).join('').trim();
  const { displayErrorCode, fallbackMessage } = resolvePersistedApiErrorDisplay(
    parent,
    rawError,
  );
  const candidates = [fallbackMessage];
  if (displayErrorCode !== undefined && fallbackMessage !== undefined) {
    candidates.push(
      formatApiErrorDisplayMessage(displayErrorCode, fallbackMessage),
    );
  }
  const normalizedContent = systemContent.trim();
  return candidates.some(
    (candidate) => candidate?.trim() === normalizedContent,
  );
}

// 【補足】対応する tool_result が存在しない tool_use ブロックを assistant メッセージから取り除く。
// 中断などで結果が保存されなかったツール呼び出しが残ると、多くの LLM API は
// 「tool_use には tool_result が続かなければならない」としてリクエストを拒否するため。
// ブロックが全て消えた assistant メッセージ自体も除外する。
export function filterUnresolvedToolUses(
  messages: readonly Message[],
): readonly Message[] {
  const toolUseIds = new Set<string>();
  const toolResultIds = new Set<string>();
  for (const message of messages) {
    if (message.type === 'assistant') {
      message.message.content.forEach((block) => {
        if (block.type === 'tool_use') toolUseIds.add(block.id);
      });
    } else if (
      message.type === 'user' &&
      typeof message.message.content !== 'string'
    ) {
      for (const block of message.message.content) {
        if (block.type === 'tool_result') toolResultIds.add(block.tool_use_id);
      }
    }
  }
  const unresolvedIds = new Set(
    [...toolUseIds].filter((id) => !toolResultIds.has(id)),
  );
  if (unresolvedIds.size === 0) {
    return [...messages];
  }

  return messages.flatMap<Message>((message): Message[] => {
    if (message.type !== 'assistant') {
      return [message];
    }
    const filteredContent = message.message.content.filter(
      (block) => block.type !== 'tool_use' || !unresolvedIds.has(block.id),
    );
    if (filteredContent.length === 0) {
      return [];
    }
    if (filteredContent.length === message.message.content.length) {
      return [message];
    }
    return [
      {
        ...message,
        message: { ...message.message, content: filteredContent },
      },
    ];
  });
}

// 【補足】チェーン上のメッセージに対応するファイル履歴スナップショット（編集前のファイルのバックアップ情報）を、
// チェーン順に集める。isSnapshotUpdate のエントリは同じメッセージの既存スナップショットを上書きする。
// 巻き戻し時に、どのファイルをどの状態に戻すかの判断に使われる。
export function buildFileHistorySnapshotChain(
  index: TranscriptIndex,
  chain: readonly TranscriptMessage[],
): FileHistorySnapshot[] {
  const entriesByMessageId = new Map(
    index.snapshots.map((entry) => [entry.messageId, entry]),
  );
  const snapshots: FileHistorySnapshot[] = [];
  // 有过 Worktree 的会话不能在退出或缺失回退后重新接受来源不明的历史快照。
  // Worktree を使ったことのあるセッションでは、worktree から抜けた後や worktree が失われてフォールバックした後に、
  // 出所の分からない（cwd を持たない）古いスナップショットを再び受け入れてはならない。
  // 【補足】cwd の無い旧スナップショットは、どのディレクトリ基準のパスか判別できず、誤ったファイルを書き戻す恐れがある。
  const discardLegacySnapshots =
    index.snapshots.length > 0 &&
    index.entriesInFileOrder.some(
      ({ entry }) =>
        entry.type === 'worktree-state' &&
        (entry.worktreeSession !== null ||
          entry.discardLegacyFileHistorySnapshots === true),
    );
  const indexByMessageId = new Map<string, number>();
  for (const message of chain) {
    const entry = entriesByMessageId.get(message.uuid);
    if (!entry) {
      continue;
    }
    const snapshot = normalizeSnapshot(entry.snapshot, entry.messageId);
    if (!snapshot) continue;
    if (discardLegacySnapshots && !snapshot.cwd) {
      continue;
    }
    const existingIndex = entry.isSnapshotUpdate
      ? indexByMessageId.get(snapshot.messageId)
      : undefined;
    if (existingIndex === undefined) {
      indexByMessageId.set(snapshot.messageId, snapshots.length);
      snapshots.push(snapshot);
    } else {
      snapshots[existingIndex] = snapshot;
    }
  }
  return snapshots;
}

// 【補足】コンテンツ置換記録（大きなブロックをスタブに置き換えた記録）のうち、チェーン上に残っている
// メッセージを対象とするものだけを sessionId ごとに集める。形の壊れた項目は数えて警告ログに出し、スキップする。
export function projectContentReplacements(
  index: TranscriptIndex,
  chain: readonly TranscriptMessage[],
): ReadonlyMap<
  string,
  ReadonlyArray<ContentReplacementEntry['replacements'][number]>
> {
  const liveUuids = new Set(chain.map((message) => message.uuid));
  const replacementsBySession = new Map<
    string,
    ContentReplacementEntry['replacements']
  >();
  for (const entry of index.contentReplacements) {
    const replacements = replacementsBySession.get(entry.sessionId) ?? [];
    let skipped = 0;
    // 替换子项可能很多，逐项追加避免参数展开先触发调用栈上限。
    // 置換項目は非常に多くなりうるため、1 件ずつ追加する。push(...array) のようなスプレッド引数展開だと、
    // 引数の数が多すぎてコールスタックの上限に先に達する恐れがある。
    for (const replacement of entry.replacements) {
      if (!hasReplacementTarget(replacement)) {
        skipped++;
        continue;
      }
      if (liveUuids.has(replacement.messageUuid)) {
        replacements.push(replacement);
      }
    }
    if (skipped > 0) {
      runLogger.warn('transcript.resume.invalid_replacements_skipped', {
        sessionId: entry.sessionId,
        count: skipped,
      });
    }
    if (replacements.length > 0) {
      replacementsBySession.set(entry.sessionId, replacements);
    }
  }
  return replacementsBySession;
}

function normalizeSnapshot(
  snapshot: FileHistorySnapshot,
  messageId: string,
): FileHistorySnapshot | undefined {
  // A broken optional rollback snapshot must not prevent conversation recovery.
  // Drop the whole snapshot rather than inventing an empty, apparently valid one.
  // 任意機能であるロールバック用スナップショットが壊れていても、会話の復元を妨げてはならない。
  // 空の、一見有効なスナップショットをでっち上げるのではなく、スナップショット全体を捨てる。
  // 【補足】正常なら、JSON では文字列だった timestamp/backupTime を Date に戻し、cwd を絶対パスに正規化して返す。
  if (
    !isRecord(snapshot.trackedFileBackups) ||
    Object.values(snapshot.trackedFileBackups).some(
      (backup) => !isRecord(backup),
    ) ||
    (snapshot.cwd !== undefined && typeof snapshot.cwd !== 'string')
  ) {
    runLogger.warn('transcript.resume.invalid_file_snapshot_skipped', {
      messageId,
    });
    return undefined;
  }
  return {
    ...snapshot,
    messageId,
    ...(snapshot.cwd ? { cwd: path.resolve(snapshot.cwd) } : {}),
    timestamp: new Date(snapshot.timestamp),
    trackedFileBackups: Object.fromEntries(
      Object.entries(snapshot.trackedFileBackups).map(([filePath, backup]) => [
        filePath,
        { ...backup, backupTime: new Date(backup.backupTime) },
      ]),
    ),
  };
}
