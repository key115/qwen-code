/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  traceStartupStep,
  StartupDiagnostics,
  resolveLatestSameRepoTranscriptSession,
  resolveSameRepoTranscriptSession,
  isHeadlessMode,
} from '@qwen-code/core';
import type { CliArgs } from '../config/config.js';
import {
  resolveWorktreeStartupRequest,
  type WorktreeStartupRequest,
} from '../utils/worktreeStartupRequest.js';
import { createSessionBootstrap } from './startupContext.js';
import { homedir } from 'node:os';
import { isMultiSessionHost } from './determineStartupMode.js';

// 【補足】このファイルの役割: プロジェクトの .env や settings を読み込む「前」に、
// どのディレクトリをリソースの基準（resourceRoot）とするかを決める。git worktree から
// 引き継いだ起動や、--continue / --resume で再開するセッションの元プロジェクトがあれば
// そのディレクトリを優先する。
// 呼び出し元: packages/harness/cli/src/startup/rootCommandHandler.ts と
// packages/harness/cli/src/commands/index.ts の resolveStartupWorkspace()。

// 【補足】`Partial<Pick<...>>` は「CliArgs の一部プロパティだけを、すべて省略可能にした型」。
export type StartupWorkspaceArgs = Partial<
  Pick<
    CliArgs,
    | 'continue'
    | 'resume'
    | 'sessionId'
    | 'acp'
    | 'sdk'
    | 'listExtensions'
    | 'listSessions'
    | 'listModels'
    | 'deleteSession'
    | 'print'
    | 'prompt'
    | 'inputFormat'
  >
>;

export interface StartupWorkspace {
  resourceRoot: string;
  /** 复用加载项目环境前解析的继承信息；显式名称留到正式 argv 归一化后处理。 */
  // （上の中国語コメントの訳）プロジェクト環境を読み込む前に解析した引き継ぎ情報を再利用する。
  // 明示的に指定された名前は、正式な argv の正規化の後で処理する。
  // 【補足】resumeSelection は再開セッション検索の結果。PromiseSettledResult は
  // { status: 'fulfilled', value } か { status: 'rejected', reason } のどちらかで、
  // 失敗も値として持ち運び、エラー表示は後段（本来の Resume 処理）に任せる。
  inheritedWorktreeRequest?: WorktreeStartupRequest;
  resumeSelection?: PromiseSettledResult<
    Awaited<ReturnType<typeof resolveSameRepoTranscriptSession>>
  >;
}

// 在加载会话项目 .env/Settings 前确定归属；后续 Resume 复用精确选择。
// （上の中国語コメントの訳）セッションのプロジェクトの .env/Settings を読み込む前に、
// どのプロジェクトに属するかを確定する。後続の Resume はここでの正確な選択を再利用する。
export async function resolveStartupWorkspace(
  argv: StartupWorkspaceArgs,
  launchCwd?: string,
): Promise<StartupWorkspace> {
  // Host 的 cwd 由后续开会话请求提供。此时不解析继承 Worktree 或发现历史会话。
  // （上の中国語コメントの訳）ホストの cwd は後でセッション開始要求から渡される。ここでは
  // 引き継ぎ Worktree の解析も過去セッションの検出も行わない。
  if (isMultiSessionHost(argv)) {
    return { resourceRoot: homedir() };
  }
  const cwd = launchCwd ?? process.cwd();
  // 与根命令的早退顺序一致：ACP 优先于列表等选项。
  // （上の中国語コメントの訳）ルートコマンドの早期終了の順序と合わせる。ACP は一覧表示などの
  // オプションより優先される。
  // 【補足】optionExit が true（短命コマンド）のときは worktree 解析を strict にしない
  // （解析に失敗しても一覧表示などを妨げないため【推測】）。
  const optionExit = !argv.acp && (
    argv.listExtensions === true ||
    argv.listSessions === true ||
    argv.listModels === true ||
    argv.deleteSession !== undefined
  );
  const inherited = traceStartupStep('workspace.inherited_worktree', () => resolveWorktreeStartupRequest({
    requestedName: undefined,
    originalCwd: cwd,
    strict: !optionExit,
  }));
  const resourceRoot =
    inherited?.kind === 'restore-inherited'
      ? inherited.state.originalCwd
      : cwd;
  // 普通新会话、选择器与外部运行入口不额外发现历史 Worktree。
  // （上の中国語コメントの訳）通常の新規セッション、セッション選択画面、外部実行の入口では、
  // 過去の Worktree を追加で検出しない。
  // 【補足】ここを通過するのは --continue か --resume <id> が指定された場合だけ。
  if (
    optionExit ||
    argv.acp ||
    argv.sdk ||
    !(argv.continue || argv.resume?.trim())
  ) {
    return { resourceRoot, inheritedWorktreeRequest: inherited };
  }
  const { initialSessionId } = createSessionBootstrap(argv);
  const diagnostics = new StartupDiagnostics(initialSessionId, resourceRoot);
  try {
    const value = await diagnostics.phase(
      argv.continue ? 'workspace.continue_lookup' : 'workspace.resume_lookup',
      () =>
        argv.continue
          ? resolveLatestSameRepoTranscriptSession(resourceRoot, initialSessionId)
          : resolveSameRepoTranscriptSession(
              resourceRoot,
              argv.resume!.trim(),
              initialSessionId,
            ),
    );
    // 【補足】再開対象セッションの記録から、元のディレクトリを優先順位付きで選ぶ
    // （worktree 元の cwd → セッション開始時の cwd → 記録上のプロジェクトルート → 現在値）。
    const resolvedResourceRoot =
      value.sessionInfo.worktreeSession?.originalCwd ??
      value.sessionInfo.originalCwd ??
      value.sessionInfo.transcriptProjectRoot ??
      resourceRoot;
    // HeadlessSession owns a fresh resume read. Discovery must not retain its
    // admission lease or replay payload while that session is running.
    // 再開情報は HeadlessSession が改めて読み込む。
    // セッションの動作中、検出処理は利用許可のリースや再生用データを保持しない。
    if (isHeadlessMode(argv)) {
      value.resumeAttempt?.finish();
      return {
        inheritedWorktreeRequest: inherited,
        resourceRoot: resolvedResourceRoot,
      };
    }
    return {
      inheritedWorktreeRequest: inherited,
      resourceRoot: resolvedResourceRoot,
      resumeSelection: { status: 'fulfilled', value },
    };
  } catch (reason) {
    // 保留原有 Resume 错误展示与退出路径，不在预解析阶段重复报错。
    // （上の中国語コメントの訳）本来の Resume のエラー表示と終了経路を維持し、この事前解析の
    // 段階ではエラーを重複して報告しない。
    return {
      resourceRoot,
      inheritedWorktreeRequest: inherited,
      resumeSelection: { status: 'rejected', reason },
    };
  }
}
