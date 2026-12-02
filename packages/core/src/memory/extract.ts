/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話履歴から長期記憶に残すべき情報を抽出する「自動メモリ抽出（auto-memory extract）」の
// 1 回分の実行を司る。抽出そのものは extractionAgentPlanner.ts のサブエージェントが行い、このファイルは
// その前後処理（セッション一致確認、スキャフォールド作成、処理済み位置カーソルの読み書き、インデックス再構築、
// メタデータ更新、メモリ指示の再読み込み）を担当する。
// 主な呼び出し元: packages/core/src/memory/manager.ts の runExtract()（ターン終了ごとにスケジュールされる）。

import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { partToString } from '../utils/partUtils.js';
import { getAutoMemoryRoot, type ProjectMemoryOwner } from './paths.js';
import {
  ensureAutoMemoryScaffold,
  ensureUserAutoMemoryScaffold,
} from './store.js';
import { runAutoMemoryExtractionByAgent } from './extractionAgentPlanner.js';
import {
  rebuildProjectMemoryIndexLocked,
  rebuildManagedAutoMemoryIndex,
  rebuildUserAutoMemoryIndex,
} from './indexer.js';
import { getCacheSafeParamsSessionId } from '../agents/forkedAgent.js';
import { refreshMemoryInstruction } from './refresh.js';
import {
  readProjectMemoryCursor,
  readProjectMemoryCursorLocked,
  updateProjectMemoryMetadata,
  withProjectMemoryCommit,
  writeProjectMemoryCursorLocked,
} from './project-commit.js';
import { type AutoMemoryExtractCursor, type AutoMemoryType } from './types.js';
import { UnreadableProjectMemoryTopicError } from './structured-scan.js';

const debugLogger = createDebugLogger('AUTO_MEMORY_EXTRACT');

// 【補足】抽出 1 回の結果。touchedTopics は更新されたメモリ種別、skippedReason は実行しなかった理由
// （'already_running' | 'queued' | ... のように文字列リテラルのユニオン型で取り得る値を列挙している。Java の enum に近い）。
// cursor は「会話履歴のどこまで処理したか」を表し、次回の開始位置になる。
export interface AutoMemoryExtractResult {
  touchedTopics: AutoMemoryType[];
  touchedUserScope?: boolean;
  skippedReason?:
    | 'already_running'
    | 'queued'
    | 'memory_tool'
    | 'memory_pressure'
    | 'session_mismatch'
    | 'cadence';
  systemMessage?: string;
  cursor: AutoMemoryExtractCursor;
  /** The extractor ran and used a tool (read or wrote memory files). （抽出器が実行され、ツールを使った（メモリファイルを読んだ・書いた）こと。） */
  extractorEngaged?: boolean;
  /** Tool activity or a saved topic, independent of the replay cursor floor. （ツールの使用、または保存されたトピックがあったこと。再実行時のカーソル下限とは無関係です。） */
  madeGenuineProgress?: boolean;
}

// 【補足】抽出対象のセッションが、現在の設定のセッション ID およびフォーク用キャッシュ（cache-safe params）の
// セッション ID と一致するかを確認する。不一致なら（セッション切り替え後に古い抽出が走った等）
// 'session_mismatch' のスキップ結果を返し、一致すれば null を返す。別セッションの文脈で抽出しないための安全策。
function getSessionMismatchResult(
  sessionId: string,
  config: Config,
  now: Date,
): AutoMemoryExtractResult | null {
  const cachedSessionId = getCacheSafeParamsSessionId();
  if (
    config.getSessionId() === sessionId &&
    (cachedSessionId === undefined || cachedSessionId === sessionId)
  ) {
    return null;
  }
  debugLogger.debug('Skipping auto-memory extract: session_mismatch.');
  return {
    touchedTopics: [],
    skippedReason: 'session_mismatch',
    cursor: {
      sessionId,
      updatedAt: now.toISOString(),
    },
  };
}

// 【補足】プロジェクトメモリのロック（withProjectMemoryCommit）内で、最新のカーソルを読み直してから書き込む。
// - 旧形式（単一 sessionId）のカーソルを sessions マップへ移す
// - flushReplay のときは既存の処理済み位置より後退させない
// - 対象セッションを削除→再追加して Map の末尾（最新）に移し、直近 64 セッション分だけ保持する
// - インデックス再構築待ちフラグ（projectIndexRebuildPending）は引き継ぐ
async function writeExtractCursor(
  root: string,
  cursor: AutoMemoryExtractCursor,
  flushReplay = false,
  owner?: ProjectMemoryOwner,
): Promise<void> {
  await withProjectMemoryCommit(
    root,
    async () => {
      const latest = (await readProjectMemoryCursorLocked(root, owner)) ?? {
        updatedAt: cursor.updatedAt,
      };
      const sessions = new Map(Object.entries(latest.sessions ?? {}));
      if (latest.sessionId && !sessions.has(latest.sessionId)) {
        sessions.set(latest.sessionId, {
          processedOffset: latest.processedOffset,
          updatedAt: latest.updatedAt,
        });
      }
      const sessionId = cursor.sessionId!;
      const previous = sessions.get(sessionId);
      if (flushReplay && previous) {
        cursor.processedOffset = Math.max(
          cursor.processedOffset ?? 0,
          previous.processedOffset ?? 0,
        );
      }
      sessions.delete(sessionId);
      sessions.set(sessionId, {
        processedOffset: cursor.processedOffset,
        updatedAt: cursor.updatedAt,
      });
      await writeProjectMemoryCursorLocked(root, {
        ...cursor,
        sessions: Object.fromEntries([...sessions].slice(-64)),
        projectIndexRebuildPending: latest.projectIndexRebuildPending,
      });
    },
    owner,
  );
}

// 【補足】メタデータに最終抽出時刻・セッション・更新トピック・状態（updated/noop）を記録する。
// 既により新しい時刻が記録されていれば上書きしない（並行実行で古い結果が新しい結果を上書きしないため）。
async function bumpMetadata(
  projectRoot: string,
  now: Date,
  sessionId: string,
  touchedTopics: AutoMemoryType[],
  owner?: ProjectMemoryOwner,
): Promise<void> {
  try {
    await updateProjectMemoryMetadata(
      projectRoot,
      now,
      (metadata) => {
        const iso = now.toISOString();
        if (metadata.lastExtractionAt && metadata.lastExtractionAt > iso)
          return;
        metadata.lastExtractionAt = iso;
        metadata.lastExtractionSessionId = sessionId;
        metadata.lastExtractionTouchedTopics = touchedTopics;
        metadata.lastExtractionStatus =
          touchedTopics.length > 0 ? 'updated' : 'noop';
      },
      owner,
    );
  } catch {
    // Scaffold creation already writes metadata; ignore non-critical update errors.
    // スキャフォールド作成時にメタデータは書き込まれているので、致命的でない更新エラーは無視します。
  }
}

interface ExtractParameters {
  projectRoot: string;
  projectMemoryOwner?: ProjectMemoryOwner;
  sessionId: string;
  history: Content[];
  now?: Date;
  config?: Config;
  skippedHistory?: Content[];
  // Only the close-time cadence flush (#13004) sets this: an abandoned flush
  // run aborts here instead of keeping a fork alive past its boundary.
  //
  // 日本語
  // これを設定するのは、終了時の間隔調整フラッシュ（#13004）だけです。放棄されたフラッシュ実行は、
  // 境界を越えてフォークを生かし続けるのではなく、ここで中断します。
  abortSignal?: AbortSignal;
  // Only the close-time cadence flush (#13004) sets this: the replayed
  // snapshot's history can be shorter than the cursor a later run already
  // persisted, so this run's write must not move that cursor backwards.
  //
  // 日本語
  // これを設定するのは、終了時の間隔調整フラッシュ（#13004）だけです。再実行するスナップショットの履歴は、
  // 後の実行がすでに保存したカーソルより短いことがあるため、この実行の書き込みでそのカーソルを後退させてはいけません。
  flushReplay?: boolean;
}

// 【補足】自動メモリ抽出 1 回分の本体。手順:
// 1. セッション不一致なら即スキップ（earlyMismatch）
// 2. プロジェクトのスキャフォールド（必須）とユーザーレベルのスキャフォールド（失敗しても続行）を用意
// 3. カーソルを読み、インデックス再構築待ちなら修復してメモリ指示を再読み込み
// 4. 処理済み位置以降に新しいユーザー発言が無ければ、カーソルだけ進めて終了（サブエージェントは起動しない）
// 5. 再度セッション一致を確認し（ここまでの await 中に切り替わった可能性があるため）、抽出エージェントを実行
// 6. 更新されたスコープ（プロジェクト/ユーザー）のインデックスを並行して再構築し、メモリ指示を再読み込み
// 7. 失敗があれば例外、更新があればメタデータ更新、最後にカーソルを書き込んで結果を返す
export async function runAutoMemoryExtract(
  params: ExtractParameters,
): Promise<AutoMemoryExtractResult> {
  const now = params.now ?? new Date();
  const { config } = params;
  if (!config) {
    throw new Error(
      'Managed auto-memory extraction requires config for forked-agent execution.',
    );
  }
  params.abortSignal?.throwIfAborted();
  const earlyMismatch = getSessionMismatchResult(params.sessionId, config, now);
  if (earlyMismatch) return earlyMismatch;

  const owner = params.projectMemoryOwner ?? config.getProjectMemoryOwner?.();
  const memoryRoot = getAutoMemoryRoot(params.projectRoot, owner);
  // Per-project scaffold is required (extraction cursor + metadata live
  // there). User-level scaffold is optional — a brand-new user without
  // write access to `~/.qwen/memories/` should still be able to use
  // project-level memory, so swallow the failure and continue.
  //
  // 日本語
  // プロジェクトごとのスキャフォールドは必須です（抽出カーソルとメタデータがそこに置かれるため）。
  // ユーザーレベルのスキャフォールドは任意です。`~/.qwen/memories/` に書き込み権限の無い新規ユーザーでも
  // プロジェクトレベルのメモリは使えるべきなので、失敗は握りつぶして続行します。
  await ensureAutoMemoryScaffold(params.projectRoot, now, owner);
  try {
    await ensureUserAutoMemoryScaffold();
  } catch (error) {
    debugLogger.warn(
      `User-level auto-memory scaffold failed (non-critical, will skip user-level writes this run): ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // Read the cursor first, then scan only the unprocessed slice. The old
  // code ran partToString().replace() over EVERY message but the resulting
  // text was never read — fork agent context comes from the session-scoped
  // cache-safe params lookup.
  //
  // 日本語
  // まずカーソルを読み、未処理の部分だけを走査します。以前のコードはすべてのメッセージに
  // partToString().replace() を実行していましたが、その結果のテキストは一度も読まれていませんでした。
  // フォークしたエージェントの文脈は、セッション単位のキャッシュ用パラメーター（cache-safe params）から得られます。
  // 【補足】`const { a, ...rest } = obj` は分割代入と残余（rest）構文。projectIndexRebuildPending だけ取り出し、
  // 残りのプロパティを currentCursor にまとめている。
  const { projectIndexRebuildPending, ...currentCursor } =
    (await readProjectMemoryCursor(memoryRoot, owner)) ?? {
      updatedAt: now.toISOString(),
    };
  if (projectIndexRebuildPending) {
    const repaired = await withProjectMemoryCommit(
      memoryRoot,
      async () => {
        if (
          (await readProjectMemoryCursor(memoryRoot, owner))
            ?.projectIndexRebuildPending
        ) {
          await rebuildProjectMemoryIndexLocked(memoryRoot, owner);
        }
        return true;
      },
      owner,
    ).catch((error) => {
      debugLogger.warn('Failed to repair the project memory index:', error);
      return false;
    });
    if (repaired) {
      await refreshMemoryInstruction(config, {
        logContext: 'managed auto-memory index repair',
      });
    }
  }
  const rawOffset =
    currentCursor.sessions?.[params.sessionId]?.processedOffset ??
    (currentCursor.sessionId === params.sessionId
      ? currentCursor.processedOffset
      : 0) ??
    0;
  // History may shrink between extract calls (compression). Clamp to length
  // so new messages after compression are not permanently skipped.
  //
  // 日本語
  // 抽出の呼び出しの間に履歴が短くなることがあります（圧縮）。圧縮後の新しいメッセージが
  // 永久にスキップされないよう、履歴の長さを超えるオフセットは 0 に戻します。
  const startOffset = rawOffset > params.history.length ? 0 : rawOffset;

  // Skip if there are no new, non-empty user messages in the unprocessed
  // slice. partToString runs only on this small slice and without the
  // global whitespace regex — the .trim().length check preserves the old
  // behaviour of ignoring empty-text user turns. A parked supplement
  // (#13004) counts as new content on its own: the turns it holds are owed
  // to the extractor, and an image-only live tail must not let this run
  // advance the cursor past them without a fork.
  //
  // 日本語
  // 未処理部分に空でない新しいユーザーメッセージが無ければスキップします。partToString はこの小さな範囲にだけ、
  // しかも全体に対する空白の正規表現なしで実行します。.trim().length の確認で、空テキストのユーザーターンを
  // 無視する従来の動作を保ちます。保留中の補足分（parked supplement、#13004）はそれ自体が新しい内容として数えます。
  // そこに含まれるターンは抽出器が処理すべきものであり、画像だけの最新部分（live tail）があっても、
  // フォークせずにカーソルがそれらを追い越してはいけないためです。
  const hasNewUserMessages =
    (params.skippedHistory?.length ?? 0) > 0 ||
    params.history
      .slice(startOffset)
      .some(
        (m) =>
          m.role === 'user' && partToString(m.parts ?? []).trim().length > 0,
      );
  if (!hasNewUserMessages) {
    const cursor: AutoMemoryExtractCursor = {
      sessionId: params.sessionId,
      processedOffset: params.history.length,
      updatedAt: now.toISOString(),
    };
    await writeExtractCursor(memoryRoot, cursor, params.flushReplay, owner);
    return { touchedTopics: [], cursor };
  }

  const lateMismatch = getSessionMismatchResult(params.sessionId, config, now);
  if (lateMismatch) return lateMismatch;

  const agentResult = await runAutoMemoryExtractionByAgent(
    config,
    params.projectRoot,
    params.skippedHistory,
    params.abortSignal,
    owner,
  );

  const { failure, touchedTopics, touchedProjectScope, touchedUserScope } =
    agentResult;
  // 【補足】インデックス再構築の要否。失敗時に全体の整合を取り直す必要がある（reconcileAll）場合、
  // またはプロジェクトスコープが更新された（スコープ不明でもトピック更新がありユーザースコープでない）場合に
  // プロジェクトのインデックスを再構築する。Promise.allSettled は両方の完了を待ち、失敗しても reject しない。
  const rebuildProject =
    failure?.reconcileAll ||
    touchedProjectScope ||
    (touchedTopics.length > 0 && !touchedUserScope);
  const rebuildUser = failure?.reconcileAll || touchedUserScope;
  if (rebuildProject || rebuildUser) {
    const [projectResult] = await Promise.allSettled([
      rebuildProject
        ? rebuildManagedAutoMemoryIndex(params.projectRoot, owner)
        : Promise.resolve(),
      rebuildUser
        ? rebuildUserAutoMemoryIndex().catch((error: unknown) => {
            debugLogger.warn(`Auto-memory user index rebuild failed: ${error}`);
          })
        : Promise.resolve(),
    ]);

    if (projectResult.status === 'rejected') {
      if (
        !failure &&
        !(projectResult.reason instanceof UnreadableProjectMemoryTopicError)
      ) {
        throw projectResult.reason;
      }
      debugLogger.warn(
        `Auto-memory project index repair failed: ${projectResult.reason}`,
      );
    }
    await refreshMemoryInstruction(config, {
      logContext: 'managed auto-memory extraction',
    });
  }
  if (failure) throw failure.error;

  if (touchedTopics.length > 0) {
    await bumpMetadata(
      params.projectRoot,
      now,
      params.sessionId,
      touchedTopics,
      owner,
    );
  }

  const madeGenuineProgress =
    agentResult.touchedTopics.length > 0 || agentResult.hasToolActivity;

  const cursor: AutoMemoryExtractCursor = {
    sessionId: params.sessionId,
    // A flush replay runs a parked snapshot whose history a later non-forking
    // run may have already advanced the cursor past, so writing the snapshot's
    // own offset would move that project cursor backwards and make the next run
    // re-scan everything after it. Only the replay is floored: a genuine
    // post-compaction run must still be able to move the cursor down.
    //
    // 日本語
    // フラッシュの再実行は保留されていたスナップショットを処理します。その履歴は、フォークしない後続の実行が
    // すでにカーソルを先へ進めている可能性があります。そのためスナップショット自身のオフセットを書くと
    // プロジェクトのカーソルが後退し、次の実行がそれ以降を全部走査し直すことになります。下限を設けるのは
    // 再実行のときだけです。本当の圧縮後の実行では、カーソルを小さくできる必要があります。
    // 【補足】進展があれば履歴の末尾まで処理済みとし、無ければ開始位置のまま（次回も同じ範囲を対象にする）。
    processedOffset: Math.max(
      params.flushReplay ? rawOffset : 0,
      madeGenuineProgress ? params.history.length : startOffset,
    ),
    updatedAt: now.toISOString(),
  };
  await writeExtractCursor(memoryRoot, cursor, params.flushReplay, owner);

  debugLogger.debug(
    `Managed auto-memory extract completed with ${agentResult.touchedTopics.length} touched topic(s).`,
  );

  return {
    touchedTopics: agentResult.touchedTopics,
    touchedUserScope: agentResult.touchedUserScope,
    cursor,
    systemMessage: agentResult.systemMessage,
    extractorEngaged: agentResult.extractorEngaged === true,
    madeGenuineProgress,
  };
}
