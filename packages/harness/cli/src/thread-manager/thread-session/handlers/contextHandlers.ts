/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 上下文 / 回退能力组：`addDirectories` / `seedReadState` / `rewind` / `rewindFiles` /
 * `getContextUsage`。
 *
 * 入参是宿主归一后的产品语义值，返回产品语义结果，失败抛 `ThreadCapabilityError`（不带 code）。
 * `rewind` 的 rejected/partial 与 `rewindFiles` 的 canRewind:false 属于能力结果，不是异常。
 *
 * 日本語
 * コンテキスト / 巻き戻しの機能グループ: `addDirectories` / `seedReadState` / `rewind` / `rewindFiles` /
 * `getContextUsage`。
 *
 * 引数はホストが正規化したプロダクト上の値で、戻り値もプロダクト上の結果。失敗時は
 * `ThreadCapabilityError`（code 無し）を投げる。`rewind` の rejected/partial や `rewindFiles` の
 * canRewind:false は機能の結果であって例外ではない。
 *
 * 【補足】このファイルの役割: ThreadSession（threadSession.ts）から委譲される。addWorkspaceDirectories() は
 * resume 時のディレクトリ復元でも threadSession.ts から直接呼ばれる。
 * - 「可信目录（信頼済みディレクトリ）」= ツールがファイル操作を許可されるワークスペースの範囲
 * - 「file-read state」= モデルが既に Read したファイルの記録。編集ツールが「未読ファイルの編集」を
 *   拒否するための判定や、変更検知に使われる【推測】
 * - 「rewind」= 会話を過去のユーザーメッセージ時点まで巻き戻す / ファイルをチェックポイントへ戻す
 */

import path from 'node:path';
import {
  formatFileHistoryRewindFailure,
  getCommandQueueRevision,
  systemPromptToText,
  sessionStatsService,
  type Config,
  type ConversationRewindPlan,
  type FileHistoryDiffStats,
} from '@qwen-code/core';
import { collectContextUsage } from '../../../services/contextUsage/contextUsageCollector.js';
import { projectContextUsageForSdk } from '../../../services/contextUsage/contextUsageProjection.js';
import type { ThreadCallContext } from '../contract/hostContext.js';
import type {
  ThreadAddDirectoriesResult,
  ThreadRewindResult,
} from '../contract/threadSessionTypes.js';
import {
  ThreadCapabilityError,
  type ThreadSessionInternals,
} from '../contract/handlerContract.js';

/**
 * 追加可信目录，并同步 permission 的 additionalDirectories。
 *
 * `added` 取调用前后 WorkspaceContext 的目录差集，比 result.added 更贴近最终事实。
 * 目录为空或含空白项抛 `missing or invalid directories`，其余错误取 `err.message`。
 *
 * 日本語
 * 信頼済みディレクトリを追加し、permission の additionalDirectories も同期する。
 *
 * `added` は呼び出し前後の WorkspaceContext のディレクトリの差集合から求め、result.added よりも最終的な
 * 事実に近い。ディレクトリが空、または空白の項目を含む場合は `missing or invalid directories` を投げ、
 * それ以外のエラーは `err.message` を使う。
 */
export async function addDirectories(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
  directories: readonly string[],
): Promise<ThreadAddDirectoriesResult> {
  const config = session.requireConfig();
  if (
    directories.length === 0 ||
    !directories.every(
      (directory) => typeof directory === 'string' && directory.trim(),
    )
  ) {
    throw new ThreadCapabilityError('missing or invalid directories');
  }

  try {
    return addWorkspaceDirectories(config, directories);
  } catch (err) {
    throw new ThreadCapabilityError(
      err instanceof Error ? err.message : 'add_directories failed',
    );
  }
}

/**
 * 把目录写进会话 WorkspaceContext，并同步 permission 的 additionalDirectories。
 *
 * 调用方负责目录校验；resume 恢复历史目录时复用同一份副作用，避免两处各自维护目录落地逻辑。
 *
 * 日本語
 * ディレクトリをセッションの WorkspaceContext に書き込み、permission の additionalDirectories も同期する。
 *
 * ディレクトリの検証は呼び出し側の責任。resume で過去のディレクトリを復元するときも同じ副作用を
 * 再利用し、ディレクトリ反映のロジックを 2 か所で別々に保守しないようにする。
 */
export function addWorkspaceDirectories(
  config: Config,
  directories: readonly string[],
): ThreadAddDirectoriesResult {
  const workspaceContext = config.getWorkspaceContext();
  const beforeDirectories = new Set(workspaceContext.getDirectories());
  // core 的 addDirectories 收可变 string[]，声明入参是 readonly，故展开一份。
  // core の addDirectories は可変な string[] を受け取るが、こちらの引数は readonly と宣言しているので、展開してコピーを渡す。
  const result = workspaceContext.addDirectories([...directories]);
  const workspaceDirectories = [...workspaceContext.getDirectories()];
  const addedDirectories = workspaceDirectories.filter(
    (directory) => !beforeDirectories.has(directory),
  );
  // 【補足】差集合が空（既に登録済みなど）の場合は core が返した result.added を権限側に渡す。
  const trustedDirectories =
    addedDirectories.length > 0 ? addedDirectories : result.added;

  if (config.permission && result.added.length > 0) {
    config.permission.setAdditionalDirectories([
      ...config.permission.getAdditionalDirectories(),
      ...trustedDirectories,
    ]);
  }

  return {
    added: addedDirectories,
    failed: result.failed.map((failure) => ({
      path: failure.path,
      error: failure.error.message,
    })),
    directories: workspaceDirectories,
  };
}

/**
 * 预置文件读取状态，避免宿主已读文件被再次要求 Read。
 *
 * 状态写入 per-config 的 file-read state（按会话隔离），路径按 targetDir 解析为绝对路径，
 * 并标记 contentNotInModelContext。缺 path / mtime 非有限数分别抛 `missing path` /
 * `missing or invalid mtime`；写入异常取 `err.message`，均不带 code。
 *
 * 日本語
 * ファイルの読み取り状態を事前に登録し、ホストが既に読んだファイルについて再度 Read を求められないようにする。
 *
 * 状態は Config 単位の file-read state（セッションごとに分離）に書き込み、パスは targetDir を基準に絶対パスへ
 * 解決し、contentNotInModelContext（内容はモデルのコンテキストに無い）の印を付ける。path が無ければ
 * `missing path`、mtime が有限の数値でなければ `missing or invalid mtime` を投げ、書き込み時の例外は
 * `err.message` を使う。いずれも code は付けない。
 */
export async function seedReadState(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
  entries: ReadonlyArray<{ path: string; mtime: number }>,
): Promise<void> {
  const config = session.requireConfig();
  const fileStateCache =
    session.peekQueryRunner()?.getFileReadState() ?? config.fileReadState;
  const targetDir = config.getTargetDir();
  for (const entry of entries) {
    const filePath = entry.path;
    if (typeof filePath !== 'string' || filePath.trim().length === 0) {
      throw new ThreadCapabilityError('missing path');
    }
    const mtime = entry.mtime;
    if (typeof mtime !== 'number' || !Number.isFinite(mtime)) {
      throw new ThreadCapabilityError('missing or invalid mtime');
    }
    try {
      fileStateCache.set(path.resolve(targetDir, filePath), {
        contentNotInModelContext: true,
        content: '',
        timestamp: Math.floor(mtime),
        offset: undefined,
        limit: undefined,
      });
    } catch (err) {
      throw new ThreadCapabilityError(
        err instanceof Error ? err.message : 'seed_read_state failed',
      );
    }
  }
}

type RewindScope = 'conversation' | 'files' | 'both';

/** 缺省 `both`；非三值之一按 invalid 处理（抛 error，不是 reject）。 （既定値は `both`。3 つの値のいずれでもなければ invalid として扱う（reject ではなく error を投げる）） */
function parseRewindScope(value: unknown): RewindScope | undefined {
  const scope = value ?? 'both';
  return scope === 'conversation' || scope === 'files' || scope === 'both'
    ? scope
    : undefined;
}

/**
 * 会话分支回退与文件检查点回退，支持 dry_run 与部分失败。
 *
 * 拒绝也走 success 返回（`status:'rejected'` + error），调用方按 status 分支，抛异常会走进错误路径。
 * 空闲门禁须在 `assertReady` 回调里现读，并核对命令队列 revision：准备期间有输入进出就拒绝，
 * 否则回退会吞掉新输入。文件回退成功后删除涉及文件的读取状态，失败时整份 clear。
 *
 * 日本語
 * 会話ブランチの巻き戻しとファイルチェックポイントの巻き戻し。dry_run と部分的な失敗に対応する。
 *
 * 拒否も success として返す（`status:'rejected'` + error）。呼び出し側は status で分岐し、例外を投げると
 * エラー経路に入ってしまう。アイドル判定は `assertReady` コールバック内でその場で読み直し、コマンドキューの
 * revision も照合する: 準備中に入力の出入りがあれば拒否する。さもないと巻き戻しが新しい入力を飲み込んでしまう。
 * ファイルの巻き戻しに成功したら関係するファイルの読み取り状態を削除し、失敗したら全体を clear する。
 *
 * 【補足】処理手順:
 * 1. 引数検証（user_message_id、scope = conversation / files / both）とアイドル確認。
 * 2. 会話の巻き戻し計画（previewConversationRewind）と、ファイル差分の統計（getDiffStats）を取得。
 * 3. dryRun ならここで status:'ready' を返す。
 * 4. 会話を巻き戻す（assertReady でキューの revision が変わっていないか最終確認）。
 * 5. ファイルを巻き戻し、読み取り状態を更新。一部失敗なら status:'partial'。
 */
// 全局单例：`getCommandQueueRevision` 读的是 core 模块级命令队列，别的会话入队也会让它变，
// 本会话回退可能被无关输入误判为「队列变了」；误判方向保守（只拒绝、不回退错）。
//
// 日本語
// グローバルシングルトン: `getCommandQueueRevision` が読むのは core のモジュール単位のコマンドキューで、
// 他のセッションがキューに追加しても値が変わる。そのためこのセッションの巻き戻しが、無関係な入力によって
// 「キューが変わった」と誤判定されることがある。誤判定の方向は保守的（拒否するだけで、誤って巻き戻すことはない）。
export async function rewind(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
  request: { userMessageId: string; scope?: string; dryRun?: boolean },
): Promise<ThreadRewindResult> {
  const config = session.requireConfig();
  // 回退要求 idle，期间不会重新装配 runner，取一次即可。
  // 巻き戻しはアイドルが前提で、その間 runner が組み立て直されることはないので、1 回取得すれば十分。
  const runner = session.peekQueryRunner();
  const targetUserMessageId = request.userMessageId;
  if (typeof targetUserMessageId !== 'string') {
    throw new ThreadCapabilityError('missing user_message_id');
  }

  const scope = parseRewindScope(request.scope);
  if (!scope) {
    throw new ThreadCapabilityError('invalid rewind scope');
  }
  const dryRun = request.dryRun === true;
  const includesConversation = scope === 'conversation' || scope === 'both';
  const includesFiles = scope === 'files' || scope === 'both';
  const rejected = (error: string): ThreadRewindResult => ({
    status: 'rejected',
    targetUserMessageId,
    scope,
    error,
  });

  if (session.isTurnRunning() || session.queuedCommandUuids().length > 0) {
    return rejected(
      'Conversation rewind requires an idle session with no queued input.',
    );
  }
  if (!runner) {
    return rejected(
      'Conversation rewind requires an active local CLI session.',
    );
  }

  let conversationPlan: ConversationRewindPlan | undefined;
  let removedMessageIds: string[] | undefined;
  if (includesConversation) {
    try {
      conversationPlan =
        await runner.previewConversationRewind(targetUserMessageId);
      removedMessageIds = [...(conversationPlan.removedMessageIds ?? [])];
    } catch (error) {
      return rejected(
        error instanceof Error
          ? error.message
          : 'Conversation rewind target is not valid.',
      );
    }
  }

  const fileHistoryManager = includesFiles
    ? config.getFileHistoryManager()
    : undefined;
  let diffStats: FileHistoryDiffStats | undefined;
  if (includesFiles) {
    if (!fileHistoryManager) {
      return rejected('File checkpointing is not enabled.');
    }
    if (!fileHistoryManager.canRewind(targetUserMessageId)) {
      return rejected(
        `No file checkpoint found for user message ${targetUserMessageId}.`,
      );
    }
    try {
      diffStats = (await fileHistoryManager.getDiffStats(
        targetUserMessageId,
      )) ?? { filesChanged: [], insertions: 0, deletions: 0 };
    } catch (error) {
      return rejected(
        error instanceof Error
          ? error.message
          : 'Failed to inspect the file checkpoint.',
      );
    }
  }

  const baseResponse = {
    targetUserMessageId,
    scope,
    ...(conversationPlan
      ? {
          retainedLeafId: conversationPlan.retainedLeafUuid,
          removedMessageIds,
        }
      : {}),
    ...(diffStats
      ? {
          filesChanged: diffStats.filesChanged,
          insertions: diffStats.insertions,
          deletions: diffStats.deletions,
          ...(diffStats.failedFiles?.length
            ? { failedFiles: diffStats.failedFiles }
            : {}),
        }
      : {}),
  };

  if (dryRun) {
    return { status: 'ready', ...baseResponse };
  }

  if (includesConversation) {
    const rewindRevision = getCommandQueueRevision();
    try {
      conversationPlan = await runner.rewindConversation(targetUserMessageId, {
        getRevision: () => getCommandQueueRevision(),
        assertReady: () => {
          if (
            session.isTurnRunning() ||
            session.queuedCommandUuids().length > 0
          ) {
            throw new Error(
              'Conversation rewind requires an idle session with no queued input.',
            );
          }
          if (getCommandQueueRevision() !== rewindRevision) {
            throw new Error(
              'Conversation input changed while rewind was being prepared.',
            );
          }
        },
      });
    } catch (error) {
      return rejected(
        error instanceof Error
          ? error.message
          : 'Failed to rewind the conversation branch.',
      );
    }
  }

  let filesChanged = diffStats?.filesChanged ?? [];
  let failedFiles: Array<{ path: string; error: string }> = [];
  if (fileHistoryManager) {
    const readState = runner.getFileReadState() ?? config.fileReadState;
    try {
      const fileResult =
        await fileHistoryManager.rewindDetailed(targetUserMessageId);
      filesChanged = fileResult.filesChanged;
      failedFiles = fileResult.failedFiles;
      for (const file of [...filesChanged, ...failedFiles.map((f) => f.path)]) {
        readState.delete(path.resolve(config.getTargetDir(), file));
      }
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : 'Failed to rewind the file checkpoint.';
      readState.clear();
      if (!includesConversation) {
        return rejected(message);
      }
      return {
        status: 'partial',
        ...baseResponse,
        filesChanged: [],
        failedFiles: [],
        error: `Conversation was rewound, but file restoration failed: ${message}`,
      };
    }
  }

  const status = failedFiles.length > 0 ? 'partial' : 'success';
  return {
    status,
    ...baseResponse,
    ...(includesFiles ? { filesChanged, failedFiles } : {}),
    ...(failedFiles.length > 0
      ? {
          error: `${failedFiles.length} file(s) could not be restored.`,
        }
      : {}),
  };
}

/**
 * 只回退文件检查点，不触碰会话分支。
 *
 * 非 dry_run 回退后删除涉及文件（含失败文件）的读取状态；异常路径整份 clear()，宁可让模型重新 Read。
 * canRewind:false 只表示无法完整恢复（未启用 / 无快照 / 部分失败），仍会列出已恢复文件；
 * `missing user_message_id` 抛异常，其余错误取 `err.message`。
 *
 * 日本語
 * ファイルチェックポイントだけを巻き戻し、会話ブランチには触れない。
 *
 * dry_run でない場合、巻き戻し後に関係するファイル（失敗したファイルも含む）の読み取り状態を削除する。
 * 例外経路では全体を clear() し、モデルに再度 Read させる方を選ぶ。canRewind:false は完全には復元できない
 * （無効 / スナップショット無し / 一部失敗）ことを表すだけで、復元できたファイルは引き続き列挙する。
 * `missing user_message_id` は例外を投げ、それ以外のエラーは `err.message` を使う。
 */
export async function rewindFiles(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
  request: { userMessageId: string; dryRun?: boolean },
): Promise<ThreadRewindResult> {
  const config = session.requireConfig();
  const userMessageId = request.userMessageId;
  const dryRun = request.dryRun === true;
  if (typeof userMessageId !== 'string') {
    throw new ThreadCapabilityError('missing user_message_id');
  }
  try {
    const fileHistoryManager = config.getFileHistoryManager();
    if (!fileHistoryManager) {
      return {
        canRewind: false,
        error: 'file checkpointing is not enabled',
      };
    }

    if (!fileHistoryManager.canRewind(userMessageId)) {
      return {
        canRewind: false,
        error: `no snapshot found for message ${userMessageId}`,
      };
    }

    if (dryRun) {
      const diffStats = await fileHistoryManager.getDiffStats(userMessageId);
      return {
        canRewind: !diffStats?.failedFiles?.length,
        ...(diffStats?.failedFiles?.length
          ? {
              error:
                'Some files have no usable checkpoint backup: ' +
                diffStats.failedFiles.map((f) => f.path).join(', '),
            }
          : {}),
        filesChanged: diffStats?.filesChanged ?? [],
        insertions: diffStats?.insertions ?? 0,
        deletions: diffStats?.deletions ?? 0,
      };
    }

    const rewindResult = await fileHistoryManager.rewindDetailed(userMessageId);
    const filesChanged = rewindResult.filesChanged;
    const readState =
      session.peekQueryRunner()?.getFileReadState() ?? config.fileReadState;
    for (const file of [
      ...filesChanged,
      ...rewindResult.failedFiles.map((f) => f.path),
    ]) {
      readState.delete(path.resolve(config.getTargetDir(), file));
    }
    return {
      canRewind: rewindResult.failedFiles.length === 0,
      ...(rewindResult.failedFiles.length
        ? { error: formatFileHistoryRewindFailure(rewindResult) }
        : {}),
      filesChanged,
      insertions: 0,
      deletions: 0,
    };
  } catch (err) {
    if (!dryRun) {
      (
        session.peekQueryRunner()?.getFileReadState() ?? config.fileReadState
      ).clear();
    }
    throw new ThreadCapabilityError(
      err instanceof Error ? err.message : 'rewind_files failed',
    );
  }
}

/**
 * 汇总当前上下文占用并投影为 SDK 形状。
 *
 * 消息取本会话 runner；token 计数来自进程级 `sessionStatsService`，同进程多会话并发时读数可能串，
 * 属已知缺口。异常抛 `<err.message 或 'get_context_usage failed'>`，不带 code。
 *
 * 日本語
 * 現在のコンテキスト使用量を集計し、SDK 向けの形に投影する。
 *
 * メッセージはこのセッションの runner から取る。トークン数はプロセス単位の `sessionStatsService` 由来なので、
 * 同じプロセスで複数セッションが並行すると値が混ざり得る — これは既知の欠落。例外時は
 * `<err.message または 'get_context_usage failed'>` を投げ、code は付けない。
 * 【補足】システムプロンプトやツールスキーマも含めて「コンテキストウィンドウのうち何がどれだけ占めているか」を
 * 算出する（services/contextUsage/ 配下）。
 */
export async function getContextUsage(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
): Promise<Record<string, unknown>> {
  const config = session.requireConfig();
  try {
    const messages = session.peekQueryRunner()?.getMessages() ?? [];
    const requestSnapshot = config.getCacheSafeQuerySnapshot?.() ?? null;
    const systemPrompt = config.getSystemPrompt?.();
    const snapshot = await collectContextUsage({
      config,
      messages,
      requestSnapshot,
      cachedSystemPrompt: systemPrompt,
      cachedRenderedSystemPrompt: systemPrompt
        ? systemPromptToText(systemPrompt)
        : undefined,
      cachedParentToolSchemas: config.getParentToolSchemas?.(),
      session: {
        stats: sessionStatsService.getStats(),
      },
    });

    return projectContextUsageForSdk(snapshot);
  } catch (err) {
    throw new ThreadCapabilityError(
      err instanceof Error ? err.message : 'get_context_usage failed',
    );
  }
}
