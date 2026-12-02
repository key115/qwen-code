/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * team_delete tool — deletes the current team and cleans up.
 *
 * 日本語
 * team_delete ツール — 現在のチームを削除して後始末をする。
 */

// 【補足】このファイルの役割: team-create.ts で作ったチームを解体するリーダー専用ツール。
// packages/core/src/config/config.ts でチーム機能有効時に遅延登録される。手順:
//   1. TeamManager.cleanup() で全チームメイトを停止（失敗してもログだけ残して続行）
//   2. ~/.qwen/teams/{team} と ~/.qwen/tasks/{team} を削除（競合対策として 250ms 後にもう一度）
//   3. 受信箱のロックを破棄し、Config の TeamManager / TeamContext を null に戻し、リーダー登録を解除
// どの段階で失敗しても「チーム有効」状態に取り残されないよう、状態のリセットは必ず実行される設計。

import type { ToolInvocation, ToolResult, TeamResultDisplay } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import type { Config } from '../config/config.js';
import { deleteTeamDirs } from '../agents/team/teamHelpers.js';
import { disposeInboxLocks } from '../agents/team/mailbox.js';
import { unregisterLeader } from '../agents/team/leaderPermissionBridge.js';
import { isTeammate } from '../agents/team/identity.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debug = createDebugLogger('TEAM_DELETE');

// 【補足】Record<string, never> は「プロパティを一切持たないオブジェクト」を表す型（引数なしのツール）。
export type TeamDeleteParams = Record<string, never>;

class TeamDeleteInvocation extends BaseToolInvocation<
  TeamDeleteParams,
  ToolResult
> {
  constructor(
    private config: Config,
    params: TeamDeleteParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return 'Delete current team';
  }

  async execute(): Promise<ToolResult> {
    if (isTeammate()) {
      const msg = 'Only the team leader can delete the team.';
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    const manager = this.config.getTeamManager();
    if (!manager) {
      const msg = 'No active team to delete.';
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    const teamFile = manager.getTeamFile();
    const teamName = teamFile.name;

    // Clean up: stop all agents, remove files. If cleanup throws (e.g. a
    // backend times out waiting for an agent to settle), swallow it and
    // still tear down the on-disk artifacts and reset Config state below —
    // otherwise the session is left permanently in a "team active" state
    // that blocks every future team_create with no recovery short of a
    // restart.
    //
    // 日本語
    // 後始末: 全エージェントを停止し、ファイルを削除する。cleanup が例外を投げても（例: バックエンドが
    // エージェントの終了待ちでタイムアウトした場合）、それを握りつぶし、下のディスク上の成果物の削除と
    // Config 状態のリセットは実行する — そうしないとセッションが永久に「チーム有効」状態に取り残され、
    // 再起動以外に回復手段のないまま、以後のすべての team_create がブロックされてしまう。
    try {
      await manager.cleanup();
    } catch (err) {
      debug.warn('Team cleanup failed; resetting team state anyway:', err);
    }

    // Clean up file system artifacts.
    // deleteTeamDirs removes both the team dir (containing inboxes)
    // and the tasks dir, so no separate clearAllInboxes/resetTaskList needed.
    //
    // Belt-and-suspenders: a teammate's tool call that didn't
    // settle inside `manager.cleanup()`'s wait window can still
    // call `writeMessage`, which `mkdir(recursive)`s the inboxes
    // directory and recreates `~/.qwen/teams/{name}/...` *after*
    // we delete it — leaving an orphan dir that wedges the team
    // name on the next `team_create`. Sweep once more after a
    // short delay to catch the race.
    //
    // Filesystem errors (EACCES, EIO, etc.) must NOT prevent the
    // state-reset tail below — otherwise the session is left
    // permanently in a "team active" state with no recovery. Each
    // sweep is wrapped separately so a first-sweep failure cannot
    // skip the delayed second sweep (the race-catcher above). A
    // failure is surfaced only if the FINAL sweep still fails: if
    // the retry succeeds the directories are gone and deletion
    // genuinely completed.
    //
    // 日本語
    // ファイルシステム上の成果物を削除する。
    // deleteTeamDirs はチームディレクトリ（受信箱を含む）とタスクディレクトリの両方を削除するので、
    // clearAllInboxes / resetTaskList を別途呼ぶ必要はない。
    //
    // 念には念を（belt-and-suspenders）: `manager.cleanup()` の待機時間内に終わらなかったチームメイトの
    // ツール呼び出しが、まだ `writeMessage` を呼ぶ可能性がある。これは受信箱ディレクトリを
    // `mkdir(recursive)` で作るため、削除した「後に」`~/.qwen/teams/{name}/...` を再作成し、次の
    // `team_create` でチーム名を塞ぐ孤立ディレクトリを残してしまう。少し待ってからもう一度掃除して、
    // この競合を捕まえる。
    //
    // ファイルシステムのエラー（EACCES、EIO など）が下の状態リセット処理を妨げてはならない — そうしないと
    // セッションが回復手段のないまま永久に「チーム有効」状態に取り残される。各掃除は個別に try で囲み、
    // 1 回目の失敗で遅延後の 2 回目（上で述べた競合対策）がスキップされないようにする。失敗を報告するのは
    // 最後の掃除も失敗した場合だけ: 再試行が成功すればディレクトリは消えており、削除は本当に完了している。
    // 【補足】`await new Promise((r) => setTimeout(r, 250))` は 250ms 待つ定番の書き方（Java の Thread.sleep に相当するが、
    // スレッドをブロックせずイベントループに制御を返す）。
    let fsCleanupError: unknown;
    try {
      await deleteTeamDirs(teamName);
    } catch (err) {
      debug.warn('First cleanup sweep failed; retrying after delay:', err);
    }
    await new Promise((r) => setTimeout(r, 250));
    try {
      await deleteTeamDirs(teamName);
    } catch (err) {
      fsCleanupError = err;
      debug.warn(
        'Filesystem cleanup failed; resetting team state anyway:',
        err,
      );
    }

    // Drop this team's in-process inbox locks now that its inboxes are
    // gone, so the lock map doesn't retain a dead Mutex per inbox for
    // the process lifetime. After the final dir sweep so a late
    // writeMessage can't immediately re-create an entry.
    //
    // 日本語
    // 受信箱が消えたので、このチームのプロセス内の受信箱ロックを破棄する。こうしないとロックマップが
    // プロセスの存続期間中ずっと受信箱ごとの使われない Mutex を保持し続ける。最後のディレクトリ掃除の後に
    // 行うことで、遅れてきた writeMessage がすぐにエントリを再作成することを防ぐ。
    disposeInboxLocks(teamName);

    // 【補足】ここで Config 上のチーム状態を必ずリセットする。これにより次の team_create が可能になる。

    this.config.setTeamManager(null);
    this.config.setTeamContext(null);
    unregisterLeader();

    if (fsCleanupError) {
      // State was reset so the session is not wedged, but the cleanup
      // failure must NOT be converted into a complete-success claim —
      // directories may remain on disk (issue #10210).
      //
      // 日本語
      // 状態はリセットしたのでセッションが塞がることはないが、後始末の失敗を「完全な成功」として
      // 報告してはならない — ディレクトリがディスク上に残っている可能性がある（issue #10210）。
      const detail =
        fsCleanupError instanceof Error
          ? fsCleanupError.message
          : String(fsCleanupError);
      const msg =
        `Team "${teamName}" was torn down, but filesystem cleanup ` +
        `failed: ${detail}. Team directories may remain on disk.`;
      return { llmContent: msg, returnDisplay: msg, error: { message: msg } };
    }

    const display: TeamResultDisplay = {
      type: 'team_result',
      teamName,
      action: 'deleted',
    };
    const msg = `Team "${teamName}" deleted.`;
    return { llmContent: msg, returnDisplay: display };
  }
}

export class TeamDeleteTool extends BaseDeclarativeTool<
  TeamDeleteParams,
  ToolResult
> {
  static readonly Name = ToolNames.TEAM_DELETE;

  constructor(private config: Config) {
    super(
      TeamDeleteTool.Name,
      ToolDisplayNames.TEAM_DELETE,
      'Delete the current team. Stops all teammates, ' +
        'cleans up team files, tasks, and inboxes. ' +
        'Only the team leader can use this.',
      Kind.Delete,
      {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    );
  }

  protected createInvocation(
    params: TeamDeleteParams,
  ): ToolInvocation<TeamDeleteParams, ToolResult> {
    return new TeamDeleteInvocation(this.config, params);
  }
}
