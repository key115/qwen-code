/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Couples a scheduled task's lifecycle to its dedicated session.
 *
 * A task created through the Web Shell management page is bound to a session
 * (`task.sessionId`) and fires only inside it. So the session's archive/delete
 * state must drive the task:
 *  - archiving the session → disable the task (stop firing, keep it recoverable)
 *  - unarchiving the session → re-enable the task (resume from now)
 *  - deleting the session → remove the task
 *
 * These run from the shared session archive/delete choke points, so both the
 * REST and ACP surfaces are covered. Archive updates skip writes when no task
 * matches. Deletion also records session tombstones when a task file exists,
 * because an in-flight one-shot may be temporarily absent from that file.
 *
 * 日本語
 * スケジュールタスク（scheduled task）のライフサイクルを、その専用セッションに連動させる。
 *
 * Web Shell の管理画面から作成されたタスクはセッション（`task.sessionId`）に紐付けられ、
 * そのセッション内でのみ発火する。そのため、セッションのアーカイブ／削除状態がタスクを制御する必要がある:
 *  - セッションをアーカイブ → タスクを無効化（発火を止めるが、復元可能な状態で残す）
 *  - セッションのアーカイブ解除 → タスクを再有効化（現時点から再開）
 *  - セッションを削除 → タスクを削除
 *
 * これらはセッションのアーカイブ／削除の共通の関所（choke point）から実行されるため、REST と ACP の
 * 両方の経路がカバーされる。アーカイブ時の更新は、該当タスクが無ければ書き込みをスキップする。
 * 削除時は、タスクファイルが存在する場合にセッションの墓標（tombstone）も記録する。
 * 実行中のワンショット（一回限り）タスクが一時的にファイルから消えている可能性があるため。
 *
 * 【補足】呼び出し元: packages/cli/src/serve/server/session-archive.ts の
 * updateScheduledTaskForMaintenance()（action が archive / unarchive / delete で振り分け）。
 * 実際のファイル読み書きは packages/core/src/services/cronTasksFile.ts の updateCronTasks() が
 * ロック付きの read-modify-write で行う。mutate コールバックが入力配列を同一参照のまま返すと
 * 「変更なし」とみなされ書き込みがスキップされる（disable/enable の `changed ? next : tasks`、
 * remove の `next.length === tasks.length ? tasks : next` がそれ）。
 * options.assertCanCommit は、書き込み直前に「まだコミットしてよいか」を確認するフック
 * （デーモンのメンテナンス中断などで例外を投げて書き込みを止める）。【推測】
 */

import { access } from 'node:fs/promises';
import {
  cronTaskSessionDeletionId,
  getCronFilePath,
  updateCronTasks,
  type DurableCronTask,
} from '@qwen-code/qwen-code-core';

/** A task is session-bound when it carries a non-empty `sessionId`. Mirrors the
 * strict check the other scheduled-task modules use (`scheduled-tasks.ts`,
 * `scheduled-task-keepalive.ts`, the `cronTasksFile` validator) so the
 * "is this task bound?" test can't drift between them — and narrows the type so
 * callers can index `targets` with a plain `string`.
 *
 * 日本語
 * 空でない `sessionId` を持つタスクを「セッションに紐付いた（session-bound）」タスクとみなす。
 * 他のスケジュールタスク関連モジュール（`scheduled-tasks.ts`、`scheduled-task-keepalive.ts`、
 * `cronTasksFile` のバリデーター）と同じ厳密な判定に揃え、「このタスクは紐付いているか？」の判定が
 * モジュール間でずれないようにする。また型を絞り込むので、呼び出し側は `targets` を素の `string` で引ける。
 * 【補足】戻り値型 `task is ...` は TypeScript の「型ガード（type predicate）」。true を返した分岐では
 * task の型が `sessionId: string` を持つ型として扱われる（Java の instanceof 後の自動キャストに近い）。
 */
function isBoundTask(
  task: DurableCronTask,
): task is DurableCronTask & { sessionId: string } {
  return typeof task.sessionId === 'string' && task.sessionId.length > 0;
}

/**
 * Disables every ENABLED task bound to one of `sessionIds` (archived sessions),
 * marking it `disabledByArchive` so unarchive only re-enables tasks the archive
 * itself paused — a task the user deliberately disabled (already `enabled:false`,
 * no flag) is left untouched and stays disabled across the cycle.
 *
 * 日本語
 * `sessionIds`（アーカイブされたセッション）のいずれかに紐付いた、有効（ENABLED）なタスクをすべて無効化し、
 * `disabledByArchive` フラグを付ける。これによりアーカイブ解除時には、アーカイブ自身が停止させたタスクだけが
 * 再有効化される。ユーザーが意図的に無効化したタスク（既に `enabled:false` でフラグ無し）は触らず、
 * アーカイブ → 解除のサイクルを経ても無効のまま残る。
 * 【補足】`task.enabled !== false` としているのは、enabled が未定義（省略）のタスクも有効扱いだから。
 */
export async function disableTasksForSessions(
  projectRoot: string,
  sessionIds: string[],
  options: { assertCanCommit?: () => void } = {},
): Promise<void> {
  if (sessionIds.length === 0) return;
  const targets = new Set(sessionIds);
  await updateCronTasks(
    projectRoot,
    (tasks) => {
      let changed = false;
      const next = tasks.map((task) => {
        if (
          isBoundTask(task) &&
          targets.has(task.sessionId) &&
          task.enabled !== false
        ) {
          changed = true;
          return { ...task, enabled: false, disabledByArchive: true };
        }
        return task;
      });
      return changed ? next : tasks;
    },
    options,
  );
}

/**
 * Re-enables tasks bound to one of `sessionIds` (unarchived sessions) that were
 * disabled BY the archive (`disabledByArchive`) — NOT tasks the user disabled
 * themselves. Clears the flag and resets a recurring task's anchor to `now` so
 * it resumes from now rather than catching up fires it "missed" while archived.
 * (The bound session becomes live again on the next session load / daemon
 * rehydration; until then the re-enabled task simply won't fire.)
 *
 * 日本語
 * `sessionIds`（アーカイブ解除されたセッション）のいずれかに紐付き、アーカイブによって無効化された
 * （`disabledByArchive`）タスクを再有効化する ―― ユーザー自身が無効化したタスクは対象外。
 * フラグを消し、繰り返し（recurring）タスクの基準時刻（anchor）を `now` にリセットすることで、
 * アーカイブ中に「取りこぼした」発火を追いかけて実行するのではなく、現時点から再開させる。
 * （紐付いたセッションは、次のセッションロードまたはデーモンの再水和（rehydration）で再びライブになる。
 * それまでは再有効化されたタスクは単に発火しない。）
 * 【補足】now は引数化されておりテストで固定時刻を渡せる。`now - (now % 60_000)` は分単位への切り捨て
 * （cron の最小粒度が 1 分のため）。
 */
export async function enableTasksForSessions(
  projectRoot: string,
  sessionIds: string[],
  now: number = Date.now(),
  options: { assertCanCommit?: () => void } = {},
): Promise<void> {
  if (sessionIds.length === 0) return;
  const targets = new Set(sessionIds);
  await updateCronTasks(
    projectRoot,
    (tasks) => {
      let changed = false;
      const next = tasks.map((task) => {
        if (
          isBoundTask(task) &&
          targets.has(task.sessionId) &&
          task.enabled === false &&
          task.disabledByArchive === true
        ) {
          changed = true;
          const resumed: DurableCronTask = { ...task, enabled: true };
          delete resumed.disabledByArchive;
          const minute = now - (now % 60_000);
          if (resumed.recurring) {
            // Recurring anchor is lastFiredAt: resume from now, not catching up
            // fires missed while archived.
            // 繰り返しタスクの基準は lastFiredAt: アーカイブ中に取りこぼした発火を追いかけず、現在から再開する。
            resumed.lastFiredAt = minute;
          } else {
            // A one-shot anchors on createdAt: without re-seating it, the
            // scheduler reads the original long-past slot as a MISSED one-shot on
            // reload and fires + permanently deletes the task. (Reachable: archive
            // a task, PATCH it to recurring:false while disabled — the route
            // re-seat only touches recurring anchors — then unarchive.)
            //
            // 日本語
            // ワンショットタスクは createdAt を基準にする。これを付け直さないと、スケジューラーは
            // リロード時に遠い過去の元の発火枠を「取りこぼしたワンショット」と解釈し、発火したうえで
            // タスクを永久に削除してしまう。（実際に起こり得る: タスクをアーカイブし、無効のまま
            // recurring:false に PATCH し ―― そのルートの基準付け直しは繰り返しタスクの基準しか触らない ――
            // その後アーカイブ解除する。）
            resumed.createdAt = now;
            resumed.lastFiredAt = minute;
          }
          return resumed;
        }
        return task;
      });
      return changed ? next : tasks;
    },
    options,
  );
}

/** Removes every task bound to one of `sessionIds` (deleted sessions). （`sessionIds`（削除されたセッション）のいずれかに紐付いたタスクをすべて削除する。） */
// 【補足】処理の流れ:
// 1. タスクファイル（getCronFilePath）が存在しなければ何もしない（ENOENT のみ握りつぶし、他のエラーは再送出）。
//    存在しないファイルに墓標だけ書き込まないための早期 return。
// 2. セッション ID を cronTaskSessionDeletionId() で正規化（`session:<id>`、UUID は小文字化）して比較する。
// 3. 削除したタスクごとに `[sessionId, taskId]` の JSON をタスク単位の削除 ID として記録する。
// 4. deletionIds に「タスク単位の ID ＋ セッション単位の ID」を渡し、updateCronTasks に墓標（削除世代）を
//    進めさせる。関数形式にしているのは、mutate 実行後に removedDeletionIds が確定してから読むため。
//    セッション単位の墓標により、実行中でファイルから一時的に消えているワンショットが後で書き戻されても
//    復活しないようにする。【推測】
export async function removeTasksForSessions(
  projectRoot: string,
  sessionIds: string[],
  options: { assertCanCommit?: () => void } = {},
): Promise<void> {
  if (sessionIds.length === 0) return;
  try {
    await access(getCronFilePath(projectRoot));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const targets = new Set(sessionIds.map(cronTaskSessionDeletionId));
  const removedDeletionIds: string[] = [];
  await updateCronTasks(
    projectRoot,
    (tasks) => {
      const next = tasks.filter((task) => {
        if (
          !isBoundTask(task) ||
          !targets.has(cronTaskSessionDeletionId(task.sessionId))
        )
          return true;
        removedDeletionIds.push(JSON.stringify([task.sessionId, task.id]));
        return false;
      });
      return next.length === tasks.length ? tasks : next;
    },
    { ...options, deletionIds: () => [...removedDeletionIds, ...targets] },
  );
}
