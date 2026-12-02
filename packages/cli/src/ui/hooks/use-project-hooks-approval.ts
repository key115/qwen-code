/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import {
  getProjectHooksApprovalState,
  getProjectHooksForApproval,
  hashProjectHooks,
  loadHookApprovals,
  summarizeProjectHooks,
  type ProjectHooksApproval,
} from '../../config/hook-approvals.js';
import { ProjectHooksApprovalChoice } from '../components/hooks/ProjectHooksApprovalDialog.js';
import { appEvents, AppEvent } from '../../utils/events.js';
import { getErrorMessage } from '@qwen-code/qwen-code-core/utils/errors.js';
import { MessageType } from '../types.js';

// 【補足】このファイルの役割: ワークスペースの `.qwen/settings.json` に書かれた「プロジェクトフック」
// （ツール実行前後などに任意のシェルコマンドを走らせる仕組み）を、起動時にユーザーが承認するための
// ダイアログを制御するフック。clone しただけのリポジトリが勝手にコマンドを実行できないようにする
// セキュリティ上の関門（MCP サーバー承認の useMcpApproval と同じ考え方）。
// 呼び出し元: packages/cli/src/ui/AppContainer.tsx、packages/cli/src/ui/opentui/opentui-app-shell.tsx。
// 承認状態の永続化・ハッシュ計算は packages/cli/src/config/hook-approvals.ts、
// 「承認待ち」フラグは core の Config（isProjectHooksPendingApproval / setProjectHooksPendingApproval）が持つ。

// 【補足】addNotice で呼び出し側へ渡す通知（履歴に INFO/WARNING として表示される）。
type ApprovalNotice = {
  type: MessageType.INFO | MessageType.WARNING;
  text: string;
};

export interface PendingProjectHooks {
  approval: ProjectHooksApproval;
  /** One sanitized display line per configured hook. （設定されたフック 1 件につき 1 行の、無害化済み表示用テキスト） */
  lines: string[];
}

/**
 * Drives the startup approval dialog for the workspace's project hooks, the
 * hook counterpart of `useMcpApproval`: a cloned repository's
 * `.qwen/settings.json` can declare arbitrary commands, so they load only
 * after the user approves this exact configuration. Approving persists the
 * hash-bound decision, un-gates the hooks for this session and reloads the
 * registry; rejecting persists the rejection; dismissing (Esc) leaves the
 * decision open until the next start or until the block changes, and says so
 * via `addNotice`.
 *
 * 日本語
 * ワークスペースのプロジェクトフック用の、起動時承認ダイアログを制御する（`useMcpApproval` のフック版）。
 * clone したリポジトリの `.qwen/settings.json` は任意のコマンドを宣言できるため、
 * ユーザーが「この構成そのもの」を承認した後にだけ読み込む。
 * 承認すると、ハッシュに結び付いた決定を保存し、このセッションでフックのゲートを外し、レジストリを再読み込みする。
 * 却下すると、却下を保存する。閉じる（Esc）と、次回起動までまたはブロックが変わるまで決定を保留し、
 * その旨を `addNotice` で伝える。
 *
 * 【補足】「ハッシュに結び付いた」とは、フック定義の内容からハッシュを計算して承認と紐付けること。
 * 誰かが後からフック内容を書き換えるとハッシュが変わり、承認は無効（再承認が必要）になる。
 */
export const useProjectHooksApproval = (
  config: Config,
  settings: LoadedSettings,
  addNotice?: (notice: ApprovalNotice) => void,
) => {
  const [pending, setPending] = useState<PendingProjectHooks | undefined>();
  // Latest caller callback without making the select handler unstable.
  // 選択ハンドラの参照を不安定にせずに、呼び出し側の最新コールバックを使うための ref。
  const addNoticeRef = useRef(addNotice);
  addNoticeRef.current = addNotice;
  // A dismissed block stays dismissed this session, so `/hooks` can show it.
  // 閉じられた（dismiss）ブロックはこのセッション中は閉じたまま扱う。`/hooks` で表示できるようにするため。
  // 【補足】閉じたブロックのハッシュを覚えておき、同じ内容なら再びダイアログを出さない。
  const dismissedHashRef = useRef<string | undefined>(undefined);

  // 【補足】ダイアログに出すべき承認待ちフックを算出する。以下のいずれかなら undefined（表示しない）:
  // Config 上で承認待ちでない／承認対象が無い／保存済み状態が pending でない／このセッションで閉じた内容と同一。
  const computePending = useCallback((): PendingProjectHooks | undefined => {
    if (!config.isProjectHooksPendingApproval()) return undefined;
    const approval = getProjectHooksForApproval(settings);
    if (
      !approval ||
      getProjectHooksApprovalState(approval) !== 'pending' ||
      hashProjectHooks(approval) === dismissedHashRef.current
    ) {
      return undefined;
    }
    return {
      approval,
      lines: summarizeProjectHooks(approval.resolved, approval.hooks),
    };
  }, [config, settings]);

  useEffect(() => {
    setPending(computePending());
  }, [computePending]);

  // A `/hooks` reload can edit the gated block mid-session (a changed hash
  // invalidates its decision); re-evaluate so the dialog pops right away.
  // `/hooks` による再読み込みで、セッション途中にゲート対象のブロックが編集されることがある
  // （ハッシュが変わると決定は無効になる）。再評価して、すぐにダイアログが出るようにする。
  // 【補足】appEvents はアプリ全体のイベントバス（Node の EventEmitter）。
  useEffect(() => {
    const onPendingChanged = () => {
      setPending(computePending());
    };
    appEvents.on(AppEvent.ProjectHooksPendingApprovalChanged, onPendingChanged);
    return () => {
      appEvents.off(
        AppEvent.ProjectHooksPendingApprovalChanged,
        onPendingChanged,
      );
    };
  }, [computePending]);

  const handleProjectHooksApprovalSelect = useCallback(
    async (choice: ProjectHooksApprovalChoice) => {
      // 【補足】選択肢は 3 つ: DISMISS（Esc で閉じる・決定保留）、APPROVE（承認）、それ以外＝却下。
      // まずダイアログを閉じ、承認／却下の場合は決定をディスクへ保存してから Config に反映する。
      if (!pending) return;
      setPending(undefined);
      if (choice === ProjectHooksApprovalChoice.DISMISS) {
        dismissedHashRef.current = hashProjectHooks(pending.approval);
        addNoticeRef.current?.({
          type: MessageType.INFO,
          text: 'Project hooks in .qwen/settings.json were not loaded. Restart Qwen Code to decide in the approval dialog; /hooks shows them as not approved.',
        });
        return;
      }
      const approve = choice === ProjectHooksApprovalChoice.APPROVE;
      try {
        await loadHookApprovals().setState(
          pending.approval,
          approve ? 'approved' : 'rejected',
        );
      } catch (error) {
        // Nothing was saved: keep the hooks withheld and say so.
        // 何も保存されなかった: フックは読み込まないままにし、その旨を伝える。
        addNoticeRef.current?.({
          type: MessageType.INFO,
          text: `Project hooks were not loaded: the decision could not be saved (${getErrorMessage(error)}).`,
        });
        return;
      }
      // 【補足】承認時: ゲートを外してフックシステムを再読み込みし、再読み込みで新たに出た設定警告だけを
      // WARNING として通知する（既存の警告は Set で除外）。却下時: 承認待ち＋却下済みのフラグを立てる。
      if (approve) {
        config.setProjectHooksPendingApproval(false);
        const hookSystem = config.getHookSystem();
        if (hookSystem) {
          const previousWarnings = new Set(hookSystem.getConfigWarnings());
          await hookSystem.reload();
          for (const warning of hookSystem.getConfigWarnings()) {
            if (!previousWarnings.has(warning)) {
              addNoticeRef.current?.({
                type: MessageType.WARNING,
                text: warning,
              });
            }
          }
        }
      } else {
        config.setProjectHooksPendingApproval(true, true);
      }
    },
    [config, pending],
  );

  return {
    isProjectHooksApprovalDialogOpen: pending !== undefined,
    pendingProjectHooks: pending,
    handleProjectHooksApprovalSelect,
  };
};
