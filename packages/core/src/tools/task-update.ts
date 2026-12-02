/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * task_update tool — update an existing task's fields.
 *
 * 日本語
 * task_update ツール — 既存タスクの各フィールドを更新する。
 */

// 【補足】このファイルの役割: エージェントチーム（実験機能）のタスクの状態・担当者・タイトル・説明・
// 依存関係（blocks / blockedBy）を更新するツール。status='deleted' なら削除する。
// packages/core/src/config/config.ts でチーム機能有効時に遅延登録される。永続化は
// packages/core/src/agents/team/tasks.ts の updateTask() / deleteTask()（タスク単位のロック付き）。
// 主な検証と副作用:
//   - 不正な ID・自己参照・存在しないタスクへの依存・依存の循環を書き込み前に拒否する
//   - 担当者を明示的に割り当てたら teamManager.dispatchAssignedTask() で担当チームメイトへ指示を届ける
//   - 依存関係は双方向（A.blocks=[B] なら B.blockedBy=[A]）に反映（ミラー）する

import type {
  ToolCallConfirmationDetails,
  ToolInfoConfirmationDetails,
  ToolInvocation,
  ToolResult,
} from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import type { Config } from '../config/config.js';
import type { PermissionDecision } from '../permissions/types.js';
import {
  getAgentName,
  isTeammate,
  resolveActiveTeamName,
} from '../agents/team/identity.js';
import { sanitizeName } from '../agents/team/teamHelpers.js';
import {
  getPlanRequiredTeammatePreApprovalMessage,
  isPlanRequiredTeammatePreApprovalAllowedTool,
  isPlanRequiredTeammateAwaitingApproval,
} from '../agents/runtime/subagent-plan-tool-policy.js';
import {
  updateTask,
  deleteTask,
  assertValidTaskId,
  getTask,
  listTasks,
  TaskOwnershipError,
  TaskSnapshotChangedError,
  RECIPROCAL_CALLER,
} from '../agents/team/tasks.js';
import { LEADER_NAME, type SwarmTask } from '../agents/team/types.js';
import { truncateForConfirmation } from './task-create.js';

// 【補足】taskId 以外はすべて省略可能。指定したフィールドだけが更新される（部分更新）。
// addBlocks = このタスクがブロックする（後続の）タスク ID、addBlockedBy = このタスクをブロックする（先行の）タスク ID。
export interface TaskUpdateParams {
  taskId: string;
  status?: 'pending' | 'in_progress' | 'completed' | 'deleted';
  owner?: string;
  subject?: string;
  description?: string;
  activeForm?: string;
  metadata?: Record<string, unknown>;
  addBlocks?: string[];
  addBlockedBy?: string[];
}

/**
 * Detect whether adding the given edges to task `taskId` closes a
 * dependency cycle. Builds the adjacency from both `blocks` and
 * `blockedBy` (mirrored on disk, but a half-mirrored write window
 * must not hide an edge) plus the proposed edges, then walks the
 * "blocks" direction from `taskId`. Any new cycle necessarily passes
 * through `taskId`, so re-reaching it proves the cycle; the returned
 * path starts and ends at `taskId` for the error message.
 *
 * 日本語
 * タスク `taskId` に指定のエッジを追加すると依存関係の循環（cycle）が閉じるかを判定する。
 * `blocks` と `blockedBy` の両方（ディスク上では相互にミラーされるが、片側だけ書き込まれた
 * 瞬間があってもエッジを見落としてはならない）と、追加予定のエッジから隣接リストを作り、
 * `taskId` から「blocks」方向へ辿る。新しい循環は必ず `taskId` を通るので、再び `taskId` に
 * 到達すれば循環の証明になる。返す経路はエラーメッセージ用に `taskId` で始まり `taskId` で終わる。
 * 【補足】循環が無ければ null を返す。例: 既存 2→3、3→1 があり、1 の addBlocks=['2'] を足すと
 * 1→2→3→1 となり ['1','2','3','1'] が返る。
 */
async function findDependencyCycle(
  teamName: string,
  taskId: string,
  addBlocks: string[],
  addBlockedBy: string[],
): Promise<string[] | null> {
  const tasks = await listTasks(teamName);
  const adjacency = new Map<string, Set<string>>();
  const edge = (from: string, to: string) => {
    let set = adjacency.get(from);
    if (!set) {
      set = new Set();
      adjacency.set(from, set);
    }
    set.add(to);
  };
  for (const task of tasks as SwarmTask[]) {
    for (const id of task.blocks) edge(task.id, id);
    for (const id of task.blockedBy) edge(id, task.id);
  }
  for (const id of addBlocks) edge(taskId, id);
  for (const id of addBlockedBy) edge(id, taskId);

  // Iterative DFS from taskId along "blocks" edges.
  // taskId から「blocks」エッジに沿って深さ優先探索（DFS）を行う。
  // 【注意: 実装との差異】コメントは「Iterative（反復的）」だが、実装は walk() が自身を呼ぶ再帰的な DFS になっている。
  const path: string[] = [];
  const visited = new Set<string>();
  const walk = (node: string): string[] | null => {
    path.push(node);
    for (const next of adjacency.get(node) ?? []) {
      if (next === taskId) return [...path, taskId];
      if (visited.has(next)) continue;
      visited.add(next);
      const found = walk(next);
      if (found) return found;
    }
    path.pop();
    return null;
  };
  visited.add(taskId);
  return walk(taskId);
}

class TaskUpdateInvocation extends BaseToolInvocation<
  TaskUpdateParams,
  ToolResult
> {
  constructor(
    private config: Config,
    params: TaskUpdateParams,
  ) {
    super(params);
  }

  getDescription(): string {
    const parts: string[] = [`Task #${this.params.taskId}`];
    if (this.params.status) {
      parts.push(`→ ${this.params.status}`);
    }
    if (this.params.owner) {
      parts.push(`owner: ${this.params.owner}`);
    }
    return parts.join(' ');
  }

  /**
   * Mutating a task's `subject`/`description` rewrites the prompt an idle
   * teammate will auto-claim and execute with full tool access — the same
   * privileged-sink shape as `send_message` and `task_create`. The base
   * default `'allow'` short-circuits the classifier in AUTO mode, so
   * override to `'ask'` to keep that injection path under the classifier /
   * human-in-the-loop.
   *
   * 日本語
   * タスクの `subject`/`description` を変更すると、アイドル中のチームメイトが自動で引き受けて
   * 全ツール権限で実行するプロンプトが書き換わる — `send_message` や `task_create` と同じ
   * 「特権的な出力先（privileged sink）」の形である。基底の既定値 `'allow'` では AUTO モードで
   * 分類器の判定が省略されるため、`'ask'` に上書きしてこのインジェクション経路を
   * 分類器 / 人間による確認（human-in-the-loop）の管理下に置く。
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    return 'ask';
  }

  /**
   * Surface the rewritten instruction text at approval time: an updated
   * `description` is what a claiming teammate will execute, so the
   * dialog must show it — getDescription()'s one-liner only carries
   * status/owner. See task-create.ts for the same rationale.
   *
   * 日本語
   * 承認時に、書き換え後の指示テキストを表示する。更新後の `description` は引き受けた
   * チームメイトが実行する内容なので、ダイアログに表示しなければならない — getDescription() の
   * 1 行表示は status/owner しか含まない。同じ理由付けは task-create.ts を参照。
   */
  override getConfirmationDetails(
    _abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    const lines = [this.getDescription()];
    if (this.params.subject !== undefined) {
      lines.push(`subject: ${this.params.subject}`);
    }
    if (this.params.addBlocks?.length) {
      lines.push(`blocks: ${this.params.addBlocks.join(', ')}`);
    }
    if (this.params.addBlockedBy?.length) {
      lines.push(`blocked by: ${this.params.addBlockedBy.join(', ')}`);
    }
    if (this.params.description !== undefined) {
      lines.push('', truncateForConfirmation(this.params.description));
    }
    const details: ToolInfoConfirmationDetails = {
      type: 'info',
      title: 'Confirm TaskUpdate',
      prompt: lines.join('\n'),
      onConfirm: async () => {
        // No-op: persistence is handled by coreToolScheduler via PM rules
        // 何もしない: （「常に許可」等の）永続化は coreToolScheduler が権限管理（PM）ルール経由で扱う
      },
    };
    return Promise.resolve(details);
  }

  // 【補足】実行の大まかな流れ:
  //  1. 計画承認待ちのチームメイトなら、許可された操作（未割り当て pending タスクの引き受け）以外を拒否
  //  2. アクティブなチーム名を解決（無ければエラー）
  //  3. すべての ID を検証 → status='deleted' なら削除して終了
  //  4. 自己参照・存在しない参照・循環を拒否
  //  5. 担当者（owner）の決定と検証、割り当ての配信可否の事前チェック
  //  6. updateTask() で本体を更新（楽観的な前提条件 expectedOwner/expectedStatus 付き）
  //  7. 必要なら担当チームメイトへ割り当てを配信し、依存エッジを相手側タスクにもミラーする
  async execute(): Promise<ToolResult> {
    const awaitingPlanApproval = isPlanRequiredTeammateAwaitingApproval(
      this.config,
    );
    if (
      awaitingPlanApproval &&
      !isPlanRequiredTeammatePreApprovalAllowedTool(
        ToolNames.TASK_UPDATE,
        this.params,
      )
    ) {
      const msg = getPlanRequiredTeammatePreApprovalMessage(
        ToolNames.TASK_UPDATE,
      );
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    const teamName = resolveActiveTeamName(
      this.config.getTeamContext()?.teamName,
    );
    if (!teamName) {
      const msg = 'No active team. Create a team first.';
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    const { taskId } = this.params;

    // Validate every referenced ID up-front so an invalid id in
    // addBlocks / addBlockedBy rejects the whole call before we
    // mutate the primary task. Without this, a half-mirrored
    // dependency graph would be persisted (the primary update
    // succeeds, then the reciprocal updateTask throws on the bad
    // id) — exactly what the comment below the reciprocal block
    // says must not happen.
    //
    // 日本語
    // 参照されるすべての ID を最初に検証し、addBlocks / addBlockedBy に不正な ID が 1 つでもあれば、
    // 主タスクを変更する前に呼び出し全体を拒否する。これがないと、片側だけミラーされた依存グラフが
    // 永続化されてしまう（主タスクの更新は成功し、その後の相手側 updateTask が不正 ID で例外を投げる）—
    // まさに、相手側更新ブロックの下のコメントが「起きてはならない」と述べている状態である。
    try {
      assertValidTaskId(taskId);
      for (const id of this.params.addBlocks ?? []) {
        assertValidTaskId(id);
      }
      for (const id of this.params.addBlockedBy ?? []) {
        assertValidTaskId(id);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    // 【補足】計画承認待ちのチームメイトは「担当者のいない pending タスクの引き受け」だけ許される。
    // 既に担当者がいる、または pending 以外のタスクに触ろうとした場合は拒否する。
    if (awaitingPlanApproval) {
      const existing = await getTask(teamName, taskId);
      if (existing && (existing.status !== 'pending' || existing.owner)) {
        const msg =
          'task_update can only claim an unowned pending task while this ' +
          'plan-required teammate is waiting for leader approval.';
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
    }

    // Ownership guard for non-leader callers is now enforced inside
    // `updateTask` under the per-task lock. Doing it pre-lock used to
    // race: two teammates could both observe an unowned task and pass,
    // then the second writer would silently overwrite the first one's
    // claim. We compute the caller name here and pass it through so
    // the in-lock check has the identity it needs.
    //
    // 日本語
    // リーダー以外の呼び出し元に対する所有者ガードは、現在は `updateTask` 内でタスク単位のロックを
    // 取った状態で適用される。以前はロック取得前にチェックしていたため競合（race）があった:
    // 2 人のチームメイトが同時に「担当者なし」を観測して両方とも通過し、後から書いた方が先の引き受けを
    // 黙って上書きしてしまう。ここでは呼び出し元の名前を計算して渡し、ロック内のチェックに必要な識別情報を与える。
    // 【補足】リーダーから呼ばれた場合は undefined（所有者ガードの対象外）。
    const teammateCallerName = isTeammate() ? getAgentName() : undefined;

    // status: 'deleted' → delete the task file.
    // status: 'deleted' の場合 → タスクファイルを削除する。
    // 【補足】他人の担当タスクを削除しようとすると TaskOwnershipError が投げられ、それはエラー結果に変換する。
    // それ以外の例外は想定外なので再スローする。
    if (this.params.status === 'deleted') {
      let ok: boolean;
      try {
        ok = await deleteTask(
          teamName,
          taskId,
          teammateCallerName !== undefined
            ? { callerName: teammateCallerName }
            : undefined,
        );
      } catch (err) {
        if (err instanceof TaskOwnershipError) {
          return {
            llmContent: err.message,
            returnDisplay: err.message,
            error: { message: err.message },
          };
        }
        throw err;
      }
      if (!ok) {
        const msg = `Task #${taskId} not found.`;
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
      const msg = `Task #${taskId} deleted.`;
      return { llmContent: msg, returnDisplay: msg };
    }

    // Reject self-edges. They pass the existence check below (the
    // task plainly exists) and the reciprocal loops skip them, but
    // the primary `updateTask` would merge `taskId` into its own
    // `blockedBy` — and `tryAutoClaimTask` skips any task with a
    // non-empty `blockedBy`, so the task silently becomes
    // unclaimable forever (it can never complete to unblock itself).
    //
    // 日本語
    // 自己エッジ（自分自身への依存）を拒否する。自己エッジは下の存在チェックを通過し（タスクは明らかに
    // 存在する）、相手側更新のループでもスキップされるが、主タスクの `updateTask` は `taskId` を自分の
    // `blockedBy` にマージしてしまう。`tryAutoClaimTask` は `blockedBy` が空でないタスクをスキップするので、
    // そのタスクは黙って永遠に引き受け不能になる（自分を解除するために完了することが決してできない）。
    if (
      this.params.addBlocks?.includes(taskId) ||
      this.params.addBlockedBy?.includes(taskId)
    ) {
      const msg =
        `Cannot update task #${taskId}: a task cannot block ` +
        `or be blocked by itself.`;
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    // Reject dependency edges that point at tasks which don't
    // exist yet. Without this the primary `updateTask` happily
    // persists the bad id into `blocks` / `blockedBy`, while the
    // reciprocal `updateTask` returns undefined silently — so
    // the tool reports success but the task is now permanently
    // blocked by a phantom id and auto-claim will never unblock
    // it.
    //
    // 日本語
    // まだ存在しないタスクを指す依存エッジを拒否する。これがないと、主タスクの `updateTask` は不正な ID を
    // `blocks` / `blockedBy` にそのまま永続化し、相手側の `updateTask` は黙って undefined を返す —
    // その結果ツールは成功を報告するが、タスクは存在しない幻の ID に永久にブロックされ、
    // 自動引き受け（auto-claim）が解除することもない。
    // 【補足】存在確認は Promise.all で並列に行う（各 getTask はファイル読み込み）。
    const referencedIds = new Set<string>();
    for (const id of this.params.addBlocks ?? []) {
      if (id !== taskId) referencedIds.add(id);
    }
    for (const id of this.params.addBlockedBy ?? []) {
      if (id !== taskId) referencedIds.add(id);
    }
    if (referencedIds.size > 0) {
      const missing: string[] = [];
      await Promise.all(
        Array.from(referencedIds).map(async (id) => {
          const t = await getTask(teamName, id);
          if (!t) missing.push(id);
        }),
      );
      if (missing.length > 0) {
        const ids = missing
          .sort()
          .map((id) => `#${id}`)
          .join(', ');
        const msg =
          `Cannot update task #${taskId}: ` +
          `referenced task${missing.length === 1 ? '' : 's'} ` +
          `${ids} not found.`;
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }

      // Reject edges that would close a dependency cycle. Every task
      // on a cycle has a non-empty `blockedBy` that no completion can
      // ever clear, so auto-claim skips the whole ring forever with no
      // error surfaced anywhere. Best-effort (a concurrent task_update
      // could race in a conflicting edge between this check and the
      // write), but it catches the realistic case: one agent wiring up
      // a graph one call at a time.
      //
      // 日本語
      // 依存関係の循環を閉じてしまうエッジを拒否する。循環上のすべてのタスクは、どの完了によっても
      // 解除されない空でない `blockedBy` を持つため、自動引き受けはその輪全体を永遠にスキップし、
      // どこにもエラーが表示されない。ベストエフォート（このチェックと書き込みの間に、並行する
      // task_update が矛盾するエッジを割り込ませる可能性はある）だが、現実的なケース —
      // 1 つのエージェントが 1 回ずつ呼び出してグラフを組み立てる — は捕捉できる。
      const cycle = await findDependencyCycle(
        teamName,
        taskId,
        this.params.addBlocks ?? [],
        this.params.addBlockedBy ?? [],
      );
      if (cycle) {
        const msg =
          `Cannot update task #${taskId}: this would create a ` +
          `dependency cycle (${cycle.map((id) => `#${id}`).join(' → ')}).`;
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
    }

    // Auto-assign owner on in_progress if caller doesn't
    // specify one. In the leader context getAgentName() is
    // undefined, so require an explicit owner to avoid
    // orphaning the task.
    //
    // 日本語
    // 呼び出し元が担当者を指定せずに in_progress にした場合は、担当者を自動で割り当てる。
    // リーダーのコンテキストでは getAgentName() が undefined なので、タスクが孤立（担当者不在）しないよう
    // 明示的な担当者の指定を必須にする。
    // 【補足】owner に空文字を渡すと「担当解除」を意味する（スキーマの説明参照）。sanitizeName() の結果が
    // 空になるのに空文字でもない（記号だけ等）場合は不正な担当者名としてエラーにする。
    const autoOwner =
      this.params.status === 'in_progress' && this.params.owner === undefined
        ? getAgentName()
        : undefined;
    const explicitOwner =
      this.params.owner === undefined
        ? undefined
        : sanitizeName(this.params.owner);
    if (
      this.params.owner !== undefined &&
      this.params.owner !== '' &&
      !explicitOwner
    ) {
      const msg =
        `Cannot assign task #${taskId}: owner must include at least one ` +
        `letter, number, or hyphen.`;
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    if (
      this.params.status === 'in_progress' &&
      !this.params.owner &&
      !autoOwner
    ) {
      const msg =
        `Cannot move task #${taskId} to in_progress without ` +
        `an owner. Specify the "owner" parameter.`;
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    // The pre-update snapshot feeds the assignment checks below (#9282):
    // what matters is whether THIS call changed the owner or moved the
    // task into in_progress, not the post-update state alone.
    //
    // 日本語
    // 更新前のスナップショットは下の割り当てチェックに使う（#9282）。重要なのは、更新後の状態だけでなく
    // 「この呼び出しが担当者を変えたか、タスクを in_progress に移したか」である。
    const existing = await getTask(teamName, taskId);
    if (!existing) {
      // Answer existence BEFORE the assignment gates below, so a call on
      // a missing task reports "not found" instead of a wrong reason
      // derived from the empty snapshot (e.g. a phantom blocked-by
      // refusal built from this same call's addBlockedBy).
      //
      // 日本語
      // 下の割り当てゲートより「前に」存在有無を回答する。そうすれば、存在しないタスクへの呼び出しは
      // 空のスナップショットから導いた誤った理由（例: この呼び出し自身の addBlockedBy から作られた
      // 幻の blocked-by 拒否）ではなく「見つからない」と報告される。
      const msg = `Task #${taskId} not found.`;
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    // A manual owner assignment can only be delivered to an existing,
    // non-shutting-down teammate (#9282): auto-claim consumes pending,
    // UNOWNED tasks only, so an owned in_progress task has no delivery
    // path other than the direct dispatch. Validate before the write —
    // persisting any other assignment would report success for a task
    // that can never arrive.
    //
    // 日本語
    // 手動の担当者割り当ては、存在していてシャットダウン中でないチームメイトにしか届けられない（#9282）。
    // 自動引き受けは担当者のいない pending タスクしか取り込まないので、担当者付きの in_progress タスクには
    // 直接の配信（dispatch）以外に届く経路がない。書き込み前に検証する — それ以外の割り当てを
    // 永続化すると、決して届かないタスクについて成功を報告してしまう。
    // 【補足】shouldDispatchAssignment は「この呼び出しで、自分以外の担当者に in_progress タスクを
    // 新たに割り当てたか」を表す。ブロック中のタスクは割り当てても着手できないので拒否する。
    // `getTeamManager?.()` はメソッド自体が無い場合も考慮したオプショナル呼び出し。
    const teamManager = this.config.getTeamManager?.() ?? null;
    const existingOwner = existing?.owner
      ? sanitizeName(existing.owner)
      : undefined;
    const nextOwner = explicitOwner ?? autoOwner ?? existing?.owner;
    const nextStatus = this.params.status ?? existing?.status;
    const statusBecameInProgress =
      this.params.status === 'in_progress' &&
      existing?.status !== 'in_progress';
    const ownerChanged =
      explicitOwner !== undefined && explicitOwner !== existingOwner;
    const nextBlockedBy = new Set(existing?.blockedBy ?? []);
    for (const blockedBy of this.params.addBlockedBy ?? []) {
      nextBlockedBy.add(blockedBy);
    }
    const shouldDispatchAssignment =
      nextStatus === 'in_progress' &&
      !!nextOwner &&
      nextOwner !== teammateCallerName &&
      (ownerChanged || statusBecameInProgress);
    if (shouldDispatchAssignment && nextBlockedBy.size > 0) {
      const msg =
        `Cannot assign task #${taskId} to "${nextOwner}" while it is ` +
        `blocked by ${Array.from(nextBlockedBy)
          .map((id) => `#${id}`)
          .join(', ')}. Complete or remove the blocker first.`;
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }
    if (explicitOwner && teamManager && shouldDispatchAssignment) {
      const refusal = teamManager.validateTaskOwner(explicitOwner);
      if (refusal) {
        return {
          llmContent: refusal,
          returnDisplay: refusal,
          error: { message: refusal },
        };
      }
    }

    // 【補足】updateOptions の決め方（ネストした三項演算子）:
    //  - チームメイトからの呼び出し → callerName を渡し、ロック内で所有者ガードを効かせる
    //  - リーダーが owner/status を変える → expectedOwner/expectedStatus（更新前スナップショット）を渡し、
    //    ロック内で値が変わっていたら TaskSnapshotChangedError にする（楽観的並行制御のような仕組み）
    //  - それ以外（内容だけの更新）→ 条件なし
    let task;
    try {
      const updateOptions =
        teammateCallerName !== undefined
          ? { callerName: teammateCallerName }
          : explicitOwner !== undefined || this.params.status !== undefined
            ? {
                expectedOwner: existingOwner ?? null,
                expectedStatus: existing.status,
              }
            : undefined;
      task = await updateTask(
        teamName,
        taskId,
        {
          status: this.params.status,
          owner: explicitOwner ?? autoOwner,
          subject: this.params.subject,
          description: this.params.description,
          activeForm: this.params.activeForm,
          metadata: this.params.metadata,
          addBlocks: this.params.addBlocks,
          addBlockedBy: this.params.addBlockedBy,
        },
        updateOptions,
      );
    } catch (err) {
      if (
        err instanceof TaskOwnershipError ||
        err instanceof TaskSnapshotChangedError
      ) {
        const dispatchHint =
          err instanceof TaskSnapshotChangedError && explicitOwner !== undefined
            ? ' A content-only task_update persists changes without ' +
              're-delivering the assignment.'
            : '';
        const message = err.message + dispatchHint;
        return {
          llmContent: message,
          returnDisplay: message,
          error: { message },
        };
      }
      throw err;
    }

    if (!task) {
      const msg = `Task #${taskId} not found.`;
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    // Dispatch the manual assignment (#9282). Auto-claim only consumes
    // pending, unowned tasks, so an owned in_progress task has exactly
    // one delivery path: this prompt. Fire it when THIS call assigned
    // the work — the owner changed, or the task moved into in_progress
    // under its owner — and never for a self-claim (the caller already
    // knows; it just made the call). Re-asserting an unchanged
    // owner+status dispatches nothing, so a retried task_update cannot
    // double-deliver the same assignment.
    //
    // 日本語
    // 手動割り当てを配信する（#9282）。自動引き受けは担当者のいない pending タスクしか取り込まないため、
    // 担当者付きの in_progress タスクに届く経路はこのプロンプトただ 1 つ。この呼び出しが作業を割り当てた
    // とき — 担当者が変わった、または担当者のもとでタスクが in_progress に移った — に発火し、
    // 自分自身での引き受け（呼び出し元は既に知っている。自分で呼んだのだから）では決して発火しない。
    // 変更のない担当者 + 状態を再設定しても何も配信しないので、task_update を再試行しても
    // 同じ割り当てが二重に届くことはない。
    // 【補足】配信に失敗しても更新自体は済んでいるので、エラー結果を dispatchFailure に保持しておき、
    // 依存エッジのミラーを終えてから返す。
    let dispatchFailure:
      | {
          llmContent: string;
          returnDisplay: string;
          error: { message: string };
        }
      | undefined;
    // Compare on the sanitized owner: tasks persisted before the
    // canonicalization above landed keep their raw spelling, and a
    // raw-vs-sanitized comparison would fire a fresh assignment prompt
    // on every innocent touch of such a task.
    //
    // 日本語
    // 正規化（sanitize）した担当者名で比較する。上記の正規化が導入される前に永続化されたタスクは
    // 元の表記のままなので、生の名前と正規化後の名前を比較すると、そうしたタスクに無害な変更を加える
    // たびに新たな割り当てプロンプトが発火してしまう。
    const persistedOwner = task.owner ? sanitizeName(task.owner) : undefined;
    if (
      teamManager &&
      task.status === 'in_progress' &&
      persistedOwner &&
      // Leader-owned tasks need no delivery: the leader has no backend
      // agent handle to receive a dispatch prompt, so nothing can be
      // delivered; the exclusion keeps a leader's self-assignment from
      // surfacing a dispatch failure. When a teammate assigns to the
      // leader the update persists with a plain success and the leader
      // sees the task on its next task_list (no notification path).
      // （日本語: リーダー担当のタスクは配信不要。リーダーには配信プロンプトを受け取るバックエンドの
      // エージェントハンドルがなく、何も届けられないため。この除外により、リーダーの自己割り当てで配信失敗が
      // 表示されるのを防ぐ。チームメイトがリーダーに割り当てた場合は、更新は普通の成功として永続化され、
      // リーダーは次の task_list でタスクを目にする（通知経路はない）。）
      persistedOwner !== LEADER_NAME &&
      persistedOwner !== teammateCallerName &&
      (explicitOwner !== undefined || this.params.status !== undefined) &&
      (persistedOwner !== existingOwner || statusBecameInProgress)
    ) {
      const dispatched = await teamManager.dispatchAssignedTask(task);
      if (!dispatched) {
        const msg =
          `Task #${taskId} was updated (status: ${task.status}, ` +
          `owner: ${task.owner}), but the assignment prompt could not ` +
          `be delivered. Reassign the task to a different active ` +
          `teammate to retry delivery.`;
        dispatchFailure = {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
    }

    // Mirror dependency edges so auto-claim and completion-unblock
    // see a consistent graph: A.blocks=[B] implies B.blockedBy=[A]
    // and vice versa. Updating only one side leaves dependents either
    // permanently blocked or runnable too early.
    //
    // Exception: when this same call also completes the task, do NOT
    // mirror addBlocks into the dependents' blockedBy. A completed task
    // can't block anything, and the primary updateTask's
    // completion-unblock already ran (before this reciprocal), so it
    // couldn't clear an edge that didn't exist yet — adding it here
    // would leave the dependent permanently blocked by an already-
    // completed task (verified repro: task_update({status:'completed',
    // addBlocks:['X']}) left X blockedBy the just-completed task).
    // The reciprocal mirror must bypass the ownership guard (a teammate
    // editing its own task's edges has to touch the neighbor it points
    // at, which it may not own). Pass the RECIPROCAL_CALLER sentinel
    // rather than an empty callerName so the intentional bypass is
    // greppable in logs; it can never collide with a real teammate
    // identity (agent names are sanitized to [a-z0-9-]).
    //
    // 日本語
    // 依存エッジを双方向にミラーし、自動引き受けと完了時のブロック解除が一貫したグラフを見られるようにする:
    // A.blocks=[B] は B.blockedBy=[A] を意味し、その逆も同じ。片側だけ更新すると、依存先が永久に
    // ブロックされたままになるか、早すぎるタイミングで実行可能になってしまう。
    //
    // 例外: 同じ呼び出しでタスクを完了させる場合は、addBlocks を依存先の blockedBy にミラーしない。
    // 完了したタスクは何もブロックできないし、主タスクの updateTask での完了時ブロック解除は（この相手側更新より
    // 前に）既に走っているので、まだ存在しなかったエッジを解除できない — ここで追加すると、依存先が既に完了した
    // タスクによって永久にブロックされてしまう（確認済みの再現例: task_update({status:'completed',
    // addBlocks:['X']}) で X が完了直後のタスクに blockedBy されたままになった）。
    // 相手側へのミラーは所有者ガードを迂回しなければならない（自分のタスクのエッジを編集するチームメイトは、
    // 自分が担当していないかもしれない相手タスクにも触れる必要がある）。空の callerName ではなく
    // RECIPROCAL_CALLER という番兵値を渡し、意図的な迂回をログで grep できるようにする。
    // これは実在のチームメイト名と衝突しない（エージェント名は [a-z0-9-] に正規化されるため）。
    const reciprocalUpdates: Array<Promise<unknown>> = [];
    if (this.params.addBlocks?.length && this.params.status !== 'completed') {
      for (const blockedId of this.params.addBlocks) {
        if (blockedId === taskId) continue;
        reciprocalUpdates.push(
          updateTask(
            teamName,
            blockedId,
            { addBlockedBy: [taskId] },
            { callerName: RECIPROCAL_CALLER },
          ),
        );
      }
    }
    if (this.params.addBlockedBy?.length) {
      for (const blockerId of this.params.addBlockedBy) {
        if (blockerId === taskId) continue;
        reciprocalUpdates.push(
          updateTask(
            teamName,
            blockerId,
            { addBlocks: [taskId] },
            { callerName: RECIPROCAL_CALLER },
          ),
        );
      }
    }
    if (reciprocalUpdates.length > 0) {
      await Promise.all(reciprocalUpdates);
    }
    if (dispatchFailure) return dispatchFailure;

    const llmContent =
      `Task #${taskId} updated (status: ${task.status}` +
      (task.owner ? `, owner: ${task.owner}` : '') +
      ').';
    return { llmContent, returnDisplay: llmContent };
  }
}

export class TaskUpdateTool extends BaseDeclarativeTool<
  TaskUpdateParams,
  ToolResult
> {
  static readonly Name = ToolNames.TASK_UPDATE;

  constructor(private config: Config) {
    super(
      TaskUpdateTool.Name,
      ToolDisplayNames.TASK_UPDATE,
      'Update an existing task. Can change status, owner, ' +
        'subject, description, and blocking relationships. ' +
        'Set status to "deleted" to remove a task. ' +
        'Setting status to "in_progress" auto-assigns you ' +
        'as owner if no owner is set.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          taskId: {
            type: 'string',
            description: 'ID of the task to update.',
          },
          status: {
            type: 'string',
            enum: ['pending', 'in_progress', 'completed', 'deleted'],
            description: 'New task status.',
          },
          owner: {
            type: 'string',
            description:
              'New owner agent name. ' + 'Set to empty string to unassign.',
          },
          subject: {
            type: 'string',
            maxLength: 200,
            description: 'Updated task title.',
          },
          description: {
            type: 'string',
            maxLength: 10000,
            description: 'Updated task description.',
          },
          activeForm: {
            type: 'string',
            maxLength: 200,
            description: 'Present tense label for UI.',
          },
          metadata: {
            type: 'object',
            description:
              'Metadata to merge. Set a key to null ' + 'to delete it.',
          },
          addBlocks: {
            type: 'array',
            items: { type: 'string' },
            description: 'Task IDs that this task blocks.',
          },
          addBlockedBy: {
            type: 'array',
            items: { type: 'string' },
            description: 'Task IDs that block this task.',
          },
        },
        required: ['taskId'],
        additionalProperties: false,
      },
    );
  }

  protected createInvocation(
    params: TaskUpdateParams,
  ): ToolInvocation<TaskUpdateParams, ToolResult> {
    return new TaskUpdateInvocation(this.config, params);
  }

  /**
   * Forward the mutating fields to the classifier. Without this the
   * base `''` sentinel projects to `task_update({})` and the AUTO
   * classifier rules on an empty call — the rewritten instruction
   * text and ownership/edge changes that `'ask'` exists to inspect
   * would be invisible to it. See task-create.ts / send-message.ts.
   *
   * 日本語
   * 変更系のフィールドを分類器へ転送する。これがないと基底の番兵値 `''` が `task_update({})` に射影され、
   * AUTO 分類器は空の呼び出しに対して判定することになる — `'ask'` が検査するために存在する、
   * 書き換えられた指示テキストや担当者 / エッジの変更が分類器から見えなくなる。
   * task-create.ts / send-message.ts を参照。
   */
  override toAutoClassifierInput(
    params: TaskUpdateParams,
  ): Record<string, unknown> {
    return {
      taskId: params.taskId,
      status: params.status,
      owner: params.owner,
      subject: params.subject,
      description: params.description,
      addBlocks: params.addBlocks,
      addBlockedBy: params.addBlockedBy,
    };
  }
}
