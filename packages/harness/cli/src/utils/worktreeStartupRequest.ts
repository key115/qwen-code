/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ENV_WORKTREE_HANDLED,
  ENV_WORKTREE_INFO,
  parsePRReference,
  readBrandEnv,
  type Config,
  type TranscriptWorktreeSession,
  type WorktreeEnterResult,
  coreEvents,
} from '@qwen-code/core';

// 【補足】このファイルの役割: 起動時の git worktree（同じリポジトリの別作業ディレクトリ）への移動要求を
// 解釈し（resolveWorktreeStartupRequest）、実際に worktree に入る（applyWorktreeStartupRequest）。
// 2 つの経路がある:
//   - 'create': CLI の worktree 指定フラグ（requestedName）で新しい worktree を作成して入る。
//   - 'restore-inherited': 親プロセスが既に worktree を処理済みで、その情報を環境変数
//     （ENV_WORKTREE_HANDLED / ENV_WORKTREE_INFO）で子プロセスに引き継いだ場合に、その状態を復元する。
// 主な呼び出し元: startup/startupWorkspace.ts、headless/headlessSession.ts、acp/acpServer.ts、
// thread-manager/threadManager.ts、thread-manager/thread-session/threadSession.ts、ui/hooks/useSessionResume.ts。

// 【補足】起動時の worktree 要求（kind で種類を区別する判別可能ユニオン型）。
export type WorktreeStartupRequest =
  | {
      kind: 'create';
      name: string;
      originalCwd: string;
    }
  | {
      kind: 'restore-inherited';
      state: TranscriptWorktreeSession;
    };

export function resolveWorktreeStartupRequest(options: {
  requestedName: string | undefined;
  originalCwd: string;
  /** 非运行入口仍可读取有效 originalCwd，但不因损坏的继承状态阻断命令。 */
  // セッションを実行しない入口でも有効な originalCwd は読めるが、壊れた継承状態のせいでコマンドを止めない
  // （strict: false なら不正な継承情報は無視して undefined を返す）。
  strict?: boolean;
}): WorktreeStartupRequest | undefined {
  // 【補足】判定順: 1) 親から引き継いだ worktree 情報があればそれを優先して復元、
  // 2) 無ければ CLI で名前が指定されたときだけ作成要求を返す、3) どちらも無ければ undefined（worktree を使わない）。
  // readBrandEnv はブランド名の接頭辞付き環境変数を読むヘルパー。
  if (readBrandEnv(ENV_WORKTREE_HANDLED) === '1') {
    const inherited = parseInheritedWorktreeState(
      readBrandEnv(ENV_WORKTREE_INFO),
      options.originalCwd,
    );
    if (!inherited) {
      if (options.strict === false) return undefined;
      throw new Error(
        'Invalid inherited worktree information. Clear the worktree environment variables or repair the launch configuration before retrying.',
      );
    }
    return { kind: 'restore-inherited', state: inherited };
  }
  if (options.requestedName === undefined) {
    return undefined;
  }
  return {
    kind: 'create',
    name: options.requestedName,
    originalCwd: options.originalCwd,
  };
}

// 【補足】解釈済みの要求を Config に適用し、worktree に入る。worktree の状態はトランスクリプトに記録されるため、
// セッションの永続化が無効だとエラーにする。options.record は状態記録処理の差し替え用（既定は Config の記録処理）。
export async function applyWorktreeStartupRequest(
  config: Config,
  request: WorktreeStartupRequest,
  options: {
    record?: Config['recordWorktreeState'];
  } = {},
): Promise<WorktreeEnterResult | undefined> {
  if (!config.getSessionPersistence()) {
    throw new Error('Worktree entry requires session persistence.');
  }
  // 兼容变量只用于跨启动阶段传递请求；运行中的状态以 Config/JSONL 为准，
  // 不向后续子进程发布一个会在切换或退出后过期的全局副本。
  // 日本語
  // 互換用の環境変数は起動段階をまたいで要求を渡すためだけに使う。実行中の状態は Config/JSONL を正とし、
  // 切り替えや終了後に古くなるグローバルな複製を後続の子プロセスへ公開しない（そのためここで削除する）。
  delete process.env[ENV_WORKTREE_HANDLED];
  delete process.env[ENV_WORKTREE_INFO];
  if (request.kind === 'restore-inherited') {
    const restored = await config.restoreWorktree(
      {
        ...request.state,
        sessionId: config.getSessionId(),
        lifecycle: 'attached',
      },
      options.record,
    );
    if (restored.status === 'failed') {
      throw new Error(restored.message);
    }
    if (restored.status === 'restored') {
      return restored.settings;
    }
    return undefined;
  }

  // 【補足】名前が PR 参照（例: `#123` や PR の URL）なら `pr-123` という worktree 名にし、PR 番号をオプションで渡す。
  const name = request.name.trim();
  const prNumber = parsePRReference(name);
  const settings = await config.enterWorktree(
    {
      kind: 'create',
      name: prNumber === null ? name : `pr-${prNumber}`,
      ...(prNumber !== null ? { options: { prNumber } } : {}),
    },
    options.record,
  );
  if (settings.entryWarning) {
    coreEvents.emitFeedback('warning', settings.entryWarning);
  }
  return settings;
}

// 【補足】環境変数で引き継がれた JSON 文字列を TranscriptWorktreeSession に変換する。
// name と path が必須で、どちらかが無い・JSON が壊れている場合は undefined。
// 旧形式との互換のため、originalHeadCommit が無ければ baseSha を使うなど、欠けた項目を補う。
function parseInheritedWorktreeState(
  serialized: string | undefined,
  fallbackOriginalCwd: string,
): TranscriptWorktreeSession | undefined {
  if (!serialized) {
    return undefined;
  }
  try {
    const value = JSON.parse(serialized) as Record<string, unknown>;
    const stringValue = (key: string): string | undefined => {
      const candidate = value[key];
      return typeof candidate === 'string' ? candidate : undefined;
    };
    const worktreeName = stringValue('name');
    const worktreePath = stringValue('path');
    if (!worktreeName || !worktreePath) {
      return undefined;
    }
    const originalCwd = stringValue('originalCwd') ?? fallbackOriginalCwd;
    const hookBased = value['hookBased'];
    return {
      originalCwd,
      worktreePath,
      // 旧启动契约没有此字段，由 restore 按原项目子目录统一推导。
      // 旧い起動仕様にはこのフィールドが無いため、restore 側で元プロジェクトのサブディレクトリから統一的に導出する。
      worktreeCwd: stringValue('worktreeCwd'),
      worktreeName,
      worktreeBranch: stringValue('worktreeBranch'),
      originalBranch: stringValue('originalBranch'),
      originalHeadCommit:
        stringValue('originalHeadCommit') ?? stringValue('baseSha'),
      sessionId: stringValue('sessionId') ?? 'inherited',
      lifecycle: 'attached',
      hookBased:
        hookBased === true || hookBased === false ? hookBased : undefined,
      enteredExisting: true,
    };
  } catch {
    return undefined;
  }
}
