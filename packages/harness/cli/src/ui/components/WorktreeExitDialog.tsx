/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { Box, Text } from 'ink';
import { useEffect, useMemo, useState } from 'react';
import { existsSync } from 'node:fs';
import { CliSpinner } from './CliSpinner.js';
import {
  RadioButtonSelect,
  type RadioSelectItem,
} from './shared/RadioButtonSelect.js';
import { BaseTabDialog } from './shared/BaseTabDialog.js';
import {
  useRegisterActionHandlers,
  type ActionHandler,
} from '../contexts/ActionHandlerRegistry.js';
import { SHORTCUT_HINTS } from '../constants/shortcuts.js';
import { theme } from '../semantic-colors.js';
import { BRAND_CLI_NAME } from '@qwen-code/core';
import {
  type WorktreeSettings,
  executeWorktreeRemoveHookWithStatus,
  worktreeSessionService,
} from '@qwen-code/core';
import { useConfig } from '../contexts/ConfigContext.js';

// 【補足】このファイルの役割: ワークツリー（git worktree）セッションを終了するときに表示する確認ダイアログ。
// ワークツリー = 同じリポジトリの別ブランチを別ディレクトリにチェックアウトした作業場所。
// エージェントがメインの作業ツリーを汚さずに作業するために使われる。
// 1. 表示直後に core の worktreeSessionService.finalize({action:'inspect'}) で未コミット変更数とコミット数を調べる
// 2. ユーザーに「保持（keep）」か「削除（remove）」かを選ばせる（Esc は安全側の keep）
// 3. 選択に応じて finalize({action:'keep'|'remove'}) を呼び、結果メッセージを onDone で返す
// 呼び出し元: DialogManager.tsx が描画し、onDone は AppContainer.tsx の closeWorktreeExitDialog（終了フック実行→プロセス終了）。

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
// 型

export type WorktreeExitChoice = 'keep' | 'remove';

interface WorktreeExitDialogProps {
  /** Current worktree session settings from config. */
  // 設定から取得した、現在のワークツリーセッションの設定。
  worktreeSettings: WorktreeSettings;
  /** Called when the dialog finishes (after cleanup is done). */
  // 後始末が終わり、ダイアログの処理を完了したときに呼ぶ。
  onDone: (choice: WorktreeExitChoice, message: string) => void;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------
// コンポーネント

export function WorktreeExitDialog({
  worktreeSettings,
  onDone,
}: WorktreeExitDialogProps) {
  const config = useConfig();
  const [status, setStatus] = useState<
    'loading' | 'asking' | 'removing' | 'keeping' | 'done'
  >('loading');
  const [changedFileCount, setChangedFileCount] = useState<number>(0);
  const [commitCount, setCommitCount] = useState<number>(0);
  const [changeSummaryKnown, setChangeSummaryKnown] = useState(true);

  const { path: worktreePath, baseSha, originalHeadCommit } = worktreeSettings;

  // 【補足】core の worktreeSessionService.finalize() に渡すコンテキストを作る。
  // セッション ID や状態記録関数、（フックシステムがあれば）WorktreeRemove フックの実行アダプタを束ねる。
  // `as const` は 'runtime' を string ではなくリテラル型として扱わせるための TypeScript 構文。
  // `Parameters<typeof fn>` は関数の引数型をタプルで取り出すユーティリティ型（Java にはない仕組み）。

  function createServiceContext() {
    const hookSystem = config.getHookSystem();
    return {
      config,
      sessionId: config.getSessionId(),
      phase: 'runtime' as const,
      recordWorktreeState: (
        ...args: Parameters<typeof config.recordWorktreeState>
      ) => config.recordWorktreeState(...args),
      removeHookAdapter: hookSystem
        ? {
            executeWorktreeRemoveHook: (wtPath: string) =>
              executeWorktreeRemoveHookWithStatus(hookSystem, wtPath),
          }
        : undefined,
    };
  }

  // ── Load change counts on mount ──
  // 初回表示時に変更件数を取得する。
  // 【補足】useEffect は描画後に副作用を実行する React のフック。戻り値の関数はアンマウント時の後始末。
  // cancelled フラグは、非同期処理の完了前にダイアログが閉じられた場合に state 更新や onDone を
  // 二重に呼ばないための典型的なガード（AbortController を使わない簡易版）。
  // 判定の流れ: inspect 失敗 → 安全側で keep / 所有者でない（attached）→ keep / 変更数不明 → フック管理なら選択させ、
  // Git 管理なら keep / それ以外 → 変更数を表示して選択させる。
  useEffect(() => {
    let cancelled = false;

    async function loadChanges() {
      let inspection;
      try {
        inspection = await worktreeSessionService.finalize(
          createServiceContext(),
          { action: 'inspect' },
        );
      } catch {
        if (!cancelled) {
          setStatus('keeping');
          onDone(
            'keep',
            `Could not verify worktree state; left untouched at ${worktreePath}`,
          );
        }
        return;
      }

      if (cancelled) return;

      if (inspection.action !== 'inspect') {
        setStatus('keeping');
        onDone(
          'keep',
          `Could not verify worktree state; left untouched at ${worktreePath}`,
        );
        return;
      }

      if (!inspection.owner) {
        setStatus('keeping');
        try {
          // attached Worktree 也可能携带尚待释放的旧 owner 交接；在结束
          // 会话前结算它，避免删除 transcript 后丢失唯一的重试依据。
          // （訳）attached（他セッションが所有する既存ワークツリーに接続しただけ）の場合でも、
          // 解放待ちの旧 owner の引き継ぎ情報を持っていることがある。セッション終了前にそれを確定させ、
          // transcript（会話記録）削除後に唯一の再試行の手がかりを失わないようにする。
          await worktreeSessionService.finalize(createServiceContext(), {
            action: 'keep',
          });
        } catch {
          // 保持既有“附着 Worktree 不做清理”的退出语义；失败时 transcript
          // 仍保留交接标记，删除路径会再次阻止不可恢复的丢失。
          // （訳）「attached ワークツリーは後始末しない」という従来の終了時の意味を保つ。失敗しても
          // transcript には引き継ぎマークが残り、削除処理の側で再度ブロックされるので復旧不能な損失は起きない。
        }
        onDone('keep', `Worktree left untouched at ${worktreePath}`);
        return;
      }

      if (inspection.changedFiles === null || inspection.commits === null) {
        // A hook-based worktree may be backed by a non-Git VCS, so the built-in
        // Git probe cannot establish a change summary. The owner still gets an
        // explicit Keep/Remove choice; the configured WorktreeRemove hook owns
        // the final safety policy. Git-managed worktrees remain fail-closed.
        // フックが管理するワークツリーは Git 以外のバージョン管理システムを使う場合があり、組み込みの Git による確認では変更内容を確定できない。
        // 所有者には保持と削除の選択肢を明示し、最終的な削除可否は設定済みの WorktreeRemove フックに委ねる。
        // Git が管理するワークツリーは安全を確認できなければ削除しない。
        if (worktreeSettings.hookBased) {
          setChangeSummaryKnown(false);
          setStatus('asking');
          return;
        }
        setStatus('keeping');
        onDone(
          'keep',
          `Could not verify worktree state; left untouched at ${worktreePath}`,
        );
        return;
      }

      setChangedFileCount(inspection.changedFiles);
      setCommitCount(inspection.commits);
      // Owner sessions are prompted even when clean. Process exit is not an
      // automatic lifecycle cleanup trigger.
      // 所有者のセッションでは変更のないワークツリーでも確認する。
      // プロセスが終了しただけでは自動で後始末を始めない。
      setStatus('asking');
    }

    void loadChanges();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [worktreePath, baseSha, originalHeadCommit]);

  // ── Escape handler ──
  // Esc キーの処理
  const escapeHandlers = useMemo(
    (): Record<string, ActionHandler> => ({
      'dialog:escape': () => {
        // ESC defaults to "keep"
        // Esc を押した場合は、既定でワークツリーを保持する。
        void doKeep();
        return true;
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [worktreePath],
  );

  useRegisterActionHandlers('Dialog', escapeHandlers, true);

  // ── Keep handler ──
  // ワークツリーを保持する処理
  async function doKeep() {
    setStatus('keeping');
    try {
      await worktreeSessionService.finalize(createServiceContext(), {
        action: 'keep',
      });
      onDone(
        'keep',
        `Worktree kept at ${worktreePath} on branch ${worktreeSettings.worktreeBranch ?? 'unknown'}`,
      );
    } catch {
      onDone('keep', `Worktree kept at ${worktreePath}`);
    }
  }

  // ── Remove handler ──
  // ワークツリーを削除する処理
  async function doRemove() {
    setStatus('removing');
    let result: Awaited<ReturnType<typeof worktreeSessionService.finalize>>;

    try {
      result = await worktreeSessionService.finalize(
        createServiceContext(),
        {
          action: 'remove',
          // 【補足】変更がある（または不明な）場合は force で強制削除する。ユーザーは警告文を見たうえで
          // 削除を選んでいるので、ここでの force は「確認済み」の意味。
          force:
            !changeSummaryKnown || changedFileCount > 0 || commitCount > 0,
        },
      );
    } catch (error) {
      // 【補足】削除処理が例外になっても、ディレクトリ自体がもう無ければ「削除扱い」で報告し、
      // まだ存在するなら keep 扱いで原因メッセージを返す。
      if (!existsSync(worktreePath)) {
        onDone(
          'remove',
          `Worktree cleanup failed after ${worktreePath} became unavailable: ${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }
      onDone(
        'keep',
        `Worktree left untouched at ${worktreePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }

    if (result.action === 'remove' && result.cleanup?.status === 'partial') {
      const cleanupMessage = result.cleanup.message
        ? ` ${result.cleanup.message}`
        : '';
      onDone(
        'remove',
        `Exited worktree. Cleanup incomplete; the checkout may remain at ${worktreePath}.${cleanupMessage}`,
      );
      return;
    }

    const parts: string[] = [];
    if (commitCount > 0)
      parts.push(`${commitCount} ${commitCount === 1 ? 'commit' : 'commits'}`);
    if (changedFileCount > 0)
      parts.push(
        `${changedFileCount} uncommitted ${changedFileCount === 1 ? 'file' : 'files'}`,
      );
    const discarded =
      parts.length > 0 ? ` ${parts.join(' and ')} discarded.` : '';
    onDone('remove', `Worktree removed.${discarded}`);
  }

  // ── Select handler ──
  // 選択結果を処理する。
  function handleSelect(choice: WorktreeExitChoice) {
    if (choice === 'remove') {
      void doRemove();
    } else {
      void doKeep();
    }
  }

  // ── Render ──
  // ── 描画（ここから下で画面を組み立てる） ──

  if (status === 'loading' || status === 'removing' || status === 'keeping') {
    const label =
      status === 'loading'
        ? 'Checking worktree changes…'
        : status === 'removing'
          ? 'Removing worktree…'
          : 'Keeping worktree…';
    return (
      <Box flexDirection="row" marginY={1} marginLeft={1}>
        <CliSpinner />
        <Text>{label}</Text>
      </Box>
    );
  }

  // status === 'asking'
  // 確認待ちの状態

  // Build subtitle
  // サブタイトル（ダイアログ上部の説明文）を組み立てる。
  // 【補足】未コミット変更・コミットの有無で、削除時に何が失われるかを具体的に警告する文面を選ぶ。
  const branchName = worktreeSettings.worktreeBranch ?? 'unknown';
  const hasUncommitted = changedFileCount > 0;
  const hasCommits = commitCount > 0;

  let subtitle: string;
  if (!changeSummaryKnown) {
    subtitle = `${BRAND_CLI_NAME} could not verify changes for this hook-managed worktree. Keep it, or explicitly run the configured remove hook.`;
  } else if (hasUncommitted && hasCommits) {
    subtitle = `You have ${changedFileCount} uncommitted ${changedFileCount === 1 ? 'file' : 'files'} and ${commitCount} ${commitCount === 1 ? 'commit' : 'commits'} on ${branchName}. All will be lost if you remove.`;
  } else if (hasUncommitted) {
    subtitle = `You have ${changedFileCount} uncommitted ${changedFileCount === 1 ? 'file' : 'files'}. These will be lost if you remove the worktree.`;
  } else if (hasCommits) {
    subtitle = `You have ${commitCount} ${commitCount === 1 ? 'commit' : 'commits'} on ${branchName}. The branch will be deleted if you remove the worktree.`;
  } else {
    subtitle = 'This worktree is clean. Keep it for later, or explicitly remove it.';
  }

  const removeDescription = !changeSummaryKnown
    ? 'Run the configured WorktreeRemove hook.'
    : hasUncommitted || hasCommits
      ? 'All changes and commits will be lost.'
      : 'Clean up the worktree directory.';

  const options: Array<RadioSelectItem<WorktreeExitChoice>> = [
    {
      label: 'Keep worktree',
      value: 'keep',
      key: 'keep',
      sublabel: `Stays at ${worktreePath}`,
    },
    {
      label: 'Remove worktree',
      value: 'remove',
      key: 'remove',
      sublabel: removeDescription,
    },
  ];

  const extraHints = [
    { label: SHORTCUT_HINTS.CLOSE, order: 100 },
    { label: SHORTCUT_HINTS.NAVIGATE, order: 20 },
    { label: SHORTCUT_HINTS.SELECT, order: 30 },
  ];

  return (
    <BaseTabDialog
      title="Exiting worktree session"
      extraHints={extraHints}
      onClose={() => {
        void doKeep();
      }}
    >
      <Box marginBottom={1}>
        <Text color={theme.text.secondary}>{subtitle}</Text>
      </Box>
      <RadioButtonSelect items={options} onSelect={handleSelect} isFocused />
    </BaseTabDialog>
  );
}
