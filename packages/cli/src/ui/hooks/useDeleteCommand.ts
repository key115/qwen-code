/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 過去セッションの削除ダイアログ（/delete 相当）の開閉状態と、
// 単一削除（handleDelete）・一括削除（handleDeleteMany）の処理をまとめたフック。
// 削除はコアの SessionService（config.getSessionService()）に委譲し、成功したセッションについて
// ログ（↑キー履歴用 logs.json）からのプロンプト削除と、SessionDelete フック（hooks/session-delete-hook.ts）の発火を行う。
// 結果は addItem で INFO / ERROR メッセージとして会話履歴に表示する。
// 主な呼び出し元: ui/AppContainer.tsx、ui/opentui/dialogs-misc.tsx。
import { useCallback, useRef, useState } from 'react';
import type { Config, Logger } from '@qwen-code/qwen-code-core';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import { t } from '../../i18n/index.js';
import { fireSessionDeleteHook } from '../../hooks/session-delete-hook.js';

export interface UseDeleteCommandOptions {
  config: Config | null;
  addItem: UseHistoryManagerReturn['addItem'];
  /**
   * The session's live {@link Logger}, used to purge a deleted session's
   * prompts from the project-shared log history. Optional so callers that
   * only drive the dialog don't have to wire it up.
   *
   * 日本語
   * セッションで使用中の {@link Logger}。削除したセッションのプロンプトを、
   * プロジェクト共有のログ履歴から消すために使う。ダイアログを動かすだけの呼び出し側が
   * 配線しなくて済むよう省略可能にしている。
   */
  logger?: Logger | null;
}

export interface UseDeleteCommandResult {
  isDeleteDialogOpen: boolean;
  openDeleteDialog: () => void;
  closeDeleteDialog: () => void;
  handleDelete: (sessionId: string) => void;
  handleDeleteMany: (sessionIds: string[]) => void;
}

export function useDeleteCommand(
  options?: UseDeleteCommandOptions,
): UseDeleteCommandResult {
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);

  const openDeleteDialog = useCallback(() => {
    setIsDeleteDialogOpen(true);
  }, []);

  const closeDeleteDialog = useCallback(() => {
    setIsDeleteDialogOpen(false);
  }, []);

  const { config, addItem, logger } = options ?? {};

  // 【補足】一括削除の実行中フラグ。useRef なので更新しても再レンダリングされない。
  // 一括削除の途中で別の削除要求が来たら「処理中なので待って」と表示して弾くために使う。
  const isDeletingManyRef = useRef(false);

  // Deleting a session removes its transcript, but its prompts also live in
  // the project-shared `<tmp>/<project-hash>/logs.json` that backs
  // cross-session ↑-history. Without this they keep coming back via
  // `getPreviousUserMessages()`, which reads every session's rows by design.
  // Fire-and-forget: the Logger drops the rows from its in-memory cache
  // synchronously, so the ↑-history list the "Session deleted" history item
  // re-renders is already correct, and the delete flow never blocks on disk.
  //
  // 日本語
  // セッションを削除するとトランスクリプトは消えるが、そのプロンプトはセッションをまたいだ ↑キー履歴を支える
  // プロジェクト共有の `<tmp>/<project-hash>/logs.json` にも残っている。この処理がないと、
  // 設計上すべてのセッションの行を読む `getPreviousUserMessages()` 経由で再び現れてしまう。
  // 投げっぱなし（fire-and-forget）で実行する: Logger はメモリ上のキャッシュから行を同期的に取り除くので、
  // 「Session deleted」の履歴項目が再描画する ↑キー履歴は既に正しく、削除処理がディスク I/O で止まることもない。
  const purgeSessionLogs = useCallback(
    (sessionIds: readonly string[]) => {
      if (sessionIds.length === 0) return;
      // One call for the whole batch: per-id purges would each rewrite the
      // entire project-shared `logs.json` and queue behind one another.
      //
      // 日本語
      // 一括で 1 回だけ呼ぶ。ID ごとに削除すると、そのたびにプロジェクト共有の `logs.json` 全体を
      // 書き直すことになり、書き込みが順番待ちで積み重なってしまう。
      // 【補足】`void` は Promise を待たないことを明示する演算子（未処理 Promise の lint 警告を避ける）。
      // 失敗は .catch でログ出力のみ行う。
      void logger
        ?.removeSessionsMessages(sessionIds)
        .catch((error: unknown) => {
          // eslint-disable-next-line no-console
          console.error('Failed to purge deleted sessions from log:', error);
        });
    },
    [logger],
  );

  const handleDelete = useCallback(
    async (sessionId: string) => {
      if (!config) {
        return;
      }
      if (isDeletingManyRef.current) {
        addItem?.(
          {
            type: 'info',
            text: t('A batch delete is already in progress. Please wait.'),
          },
          Date.now(),
        );
        return;
      }

      // Close dialog immediately.
      // ダイアログはすぐに閉じる。
      closeDeleteDialog();

      // Prevent deleting the current session.
      // 現在使用中のセッションは削除させない。
      if (sessionId === config.getSessionId()) {
        addItem?.(
          {
            type: 'info',
            text: t('Cannot delete the current active session.'),
          },
          Date.now(),
        );
        return;
      }

      try {
        const sessionService = config.getSessionService();
        const success = await sessionService.removeSession(sessionId);

        if (success) {
          purgeSessionLogs([sessionId]);
          fireSessionDeleteHook(config, sessionId);
          addItem?.(
            {
              type: 'info',
              text: t('Session deleted successfully.'),
            },
            Date.now(),
          );
        } else {
          addItem?.(
            {
              type: 'error',
              text: t('Failed to delete session. Session not found.'),
            },
            Date.now(),
          );
        }
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error('handleDelete failed:', error);
        addItem?.(
          {
            type: 'error',
            text: t('Failed to delete session.'),
          },
          Date.now(),
        );
      }
    },
    [closeDeleteDialog, config, addItem, purgeSessionLogs],
  );

  const handleDeleteMany = useCallback(
    async (sessionIds: string[]) => {
      if (!config) {
        return;
      }
      if (isDeletingManyRef.current) {
        addItem?.(
          {
            type: 'info',
            text: t('A batch delete is already in progress. Please wait.'),
          },
          Date.now(),
        );
        return;
      }
      try {
        closeDeleteDialog();
        isDeletingManyRef.current = true;

        const currentId = config.getSessionId();
        const filtered = sessionIds.filter((id) => id !== currentId);

        if (filtered.length === 0) {
          addItem?.(
            {
              type: 'info',
              text: t('Cannot delete the current active session.'),
            },
            Date.now(),
          );
          return;
        }

        if (filtered.length < sessionIds.length) {
          addItem?.(
            {
              type: 'info',
              text: t('Current active session skipped.'),
            },
            Date.now(),
          );
        }

        addItem?.(
          {
            type: 'info',
            text: t('Deleting {{count}} session(s)...', {
              count: String(filtered.length),
            }),
          },
          Date.now(),
        );

        // 【補足】removeSessions は { removed, notFound, errors } を返す。
        // 削除できた分だけログ削除とフック発火を行い、失敗分は先頭 3 件の ID（先頭 8 文字）と
        // 最初のエラー理由をまとめて表示する。全成功／一部失敗／全失敗でメッセージを出し分ける。
        const sessionService = config.getSessionService();
        const result = await sessionService.removeSessions(filtered);

        purgeSessionLogs(result.removed);
        for (const sessionId of result.removed) {
          fireSessionDeleteHook(config, sessionId);
        }

        const removedCount = result.removed.length;
        const failedIds = [
          ...result.notFound,
          ...result.errors.map((e) => e.sessionId),
        ];
        const failedCount = failedIds.length;

        const sampleIds = failedIds
          .slice(0, 3)
          .map((id) => id.slice(0, 8))
          .join(', ');
        const overflow = failedCount > 3 ? `, +${failedCount - 3} more` : '';
        const firstError = result.errors[0]?.error.message;
        const reason = firstError ? ` — ${firstError}` : '';

        if (removedCount > 0 && failedCount === 0) {
          addItem?.(
            {
              type: 'info',
              text: t('Deleted {{count}} session(s).', {
                count: String(removedCount),
              }),
            },
            Date.now(),
          );
        } else if (removedCount > 0 && failedCount > 0) {
          addItem?.(
            {
              type: 'error',
              text: t(
                'Deleted {{removed}} session(s); {{failed}} could not be deleted ({{ids}}{{overflow}}){{reason}}.',
                {
                  removed: String(removedCount),
                  failed: String(failedCount),
                  ids: sampleIds,
                  overflow,
                  reason,
                },
              ),
            },
            Date.now(),
          );
        } else {
          addItem?.(
            {
              type: 'error',
              text: t(
                'Failed to delete {{failed}} session(s) ({{ids}}{{overflow}}){{reason}}.',
                {
                  failed: String(failedCount),
                  ids: sampleIds,
                  overflow,
                  reason,
                },
              ),
            },
            Date.now(),
          );
        }
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error('handleDeleteMany failed:', error);
        const detail = error instanceof Error ? error.message : String(error);
        addItem?.(
          {
            type: 'error',
            text: t('Failed to delete sessions: {{error}}', { error: detail }),
          },
          Date.now(),
        );
      } finally {
        // 【補足】成功・失敗・早期 return のいずれでも必ず実行中フラグを戻す。
        isDeletingManyRef.current = false;
      }
    },
    [closeDeleteDialog, config, addItem, purgeSessionLogs],
  );

  return {
    isDeleteDialogOpen,
    openDeleteDialog,
    closeDeleteDialog,
    handleDelete,
    handleDeleteMany,
  };
}
