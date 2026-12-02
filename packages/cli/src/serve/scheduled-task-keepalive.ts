/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Keeps sessions bound to scheduled tasks resident against the bridge's idle
 * reaper.
 *
 * A durable task created through the Web Shell management page is bound to a
 * session and fires ONLY inside it (its transcript is the task's run
 * history). For that to keep happening the session must stay loaded so its
 * in-child scheduler ticks — but a session with no client / SSE subscriber is
 * closed by the bridge's idle reaper after the idle timeout, which would
 * silently stop the task.
 *
 * This is a periodic heartbeat: it reads the durable-tasks file, collects the
 * distinct bound session ids, and calls `bridge.recordHeartbeat` on each so the
 * reaper's "idle since" clock never crosses the timeout. When a heartbeat fails
 * because the session is no longer resident — the common case being a task that
 * was disabled/archived (its session let go by the reaper) and then re-enabled/
 * unarchived — it best-effort RELOADS the session so its in-child scheduler
 * resumes ticking. Without that, a re-enabled bound task would show enabled with
 * a live countdown yet never fire until the user opened it or the daemon
 * restarted. This revive covers the unarchive path and the PATCH false→true
 * path uniformly, and retries every interval; a slot missed during the revive
 * gap is caught up when the session loads.
 *
 * 日本語
 * スケジュールタスクに紐付いたセッションを、ブリッジのアイドル回収処理（idle reaper）に回収されないよう
 * 常駐させ続ける。
 *
 * Web Shell の管理画面から作られた永続（durable）タスクはセッションに紐付き、そのセッション内でのみ
 * 発火する（セッションのトランスクリプトがそのままタスクの実行履歴になる）。発火し続けるには、セッションが
 * ロードされたままで、子プロセス内のスケジューラーが時を刻み続ける必要がある。しかしクライアントも
 * SSE 購読者もいないセッションは、アイドルタイムアウト後にブリッジのアイドル回収処理によって閉じられ、
 * タスクが黙って止まってしまう。
 *
 * 本モジュールは定期的なハートビート（heartbeat）である: 永続タスクファイルを読み、紐付いたセッション ID を
 * 重複なく集め、それぞれに `bridge.recordHeartbeat` を呼ぶことで、回収処理の「アイドル開始時刻」が
 * タイムアウトを越えないようにする。セッションがもう常駐していないためにハートビートが失敗した場合 ――
 * よくあるのは、タスクが無効化／アーカイブされ（セッションが回収され）、その後再有効化／アーカイブ解除
 * されたケース ―― ベストエフォートでセッションを「再ロード」し、子プロセス内のスケジューラーを再開させる。
 * これが無いと、再有効化された紐付きタスクは「有効」と表示されカウントダウンも動くのに、ユーザーが開くか
 * デーモンが再起動するまで決して発火しない。この復帰（revive）処理はアーカイブ解除経路と PATCH による
 * false→true 経路を一様にカバーし、毎インターバル再試行する。復帰までの隙間で取りこぼした発火枠は、
 * セッションのロード時に追いかけて実行される。
 *
 * 【補足】主な公開 API と呼び出し元:
 * - startScheduledTaskKeepalive(): packages/cli/src/serve/server.ts でワークスペースのランタイムごとに起動
 * - rehydrateScheduledTaskSessions(): 同じく server.ts でデーモン起動時に fire-and-forget で実行
 * - collectBoundSessionIds(): 上記 2 つと packages/cli/src/serve/server/worktree-retention.ts が共用
 * 関連: タスクの読み書きは packages/core/src/services/cronTasksFile.ts、
 * セッションの紐付け／名前付けの元ネタは packages/cli/src/serve/routes/scheduled-tasks.ts。
 */

import * as fsSync from 'node:fs';
import * as path from 'node:path';
import {
  readCronTasks,
  updateCronTasks,
  getCronFilePath,
  createDebugLogger,
  SessionService,
  Storage,
  taskHasLegacyCondition,
  type DurableCronTask,
} from '@qwen-code/qwen-code-core';
import { MAX_SESSION_RESTORE_TIMEOUT_MS } from '@qwen-code/acp-bridge/sessionRestoreTimeout';
import { SystemOverloadedError } from '@qwen-code/acp-bridge/bridgeErrors';
import { scheduledTaskSessionName } from './routes/scheduled-tasks.js';

const log = createDebugLogger('SCHED_KEEPALIVE');

/** Distinct `sessionId`s of enabled, session-bound tasks, in first-seen order.
 * A task is skipped when it's disabled (its session may be let go by the reaper),
 * unbound, or a duplicate of one already collected. The heartbeat pass and the
 * boot rehydrate share this so the "which sessions to keep resident" filter lives
 * in exactly one place and can't drift between them.
 *
 * 日本語
 * 有効でセッションに紐付いたタスクの `sessionId` を、重複を除き最初に現れた順で返す。
 * 無効化されたタスク（そのセッションは回収されてよい）、紐付いていないタスク、既に集めた ID と重複する
 * タスクはスキップする。ハートビート処理と起動時の再水和（rehydrate）がこの関数を共有することで、
 * 「どのセッションを常駐させるか」のフィルターを一箇所に集約し、両者の判定がずれないようにしている。
 * 【補足】taskHasLegacyCondition() が true のタスク（旧形式の条件付きで発火し得ないもの）も除外する。
 */
export function collectBoundSessionIds(
  tasks: readonly DurableCronTask[],
): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const task of tasks) {
    const sessionId = task.sessionId;
    if (
      task.enabled === false || // disabled (e.g. archived) — let it be reaped （無効（アーカイブ等）— 回収させてよい）
      taskHasLegacyCondition(task) || // legacy guarded — can never fire, don't pin （旧形式の条件付き — 発火し得ないので常駐させない）
      typeof sessionId !== 'string' ||
      sessionId.length === 0 ||
      seen.has(sessionId)
    ) {
      continue;
    }
    seen.add(sessionId);
    ids.push(sessionId);
  }
  return ids;
}

/** The slice of the bridge the keepalive needs — narrowed for testability.
 * `recordHeartbeat` keeps a live session resident; `resumeSession` revives one
 * the reaper already let go (a re-enabled task's session). `spawnOrAttach`
 * and `updateSessionMetadata` bind unbound durable tasks to dedicated
 * sessions — the same flow the POST /scheduled-tasks route uses for
 * UI-created tasks, applied retroactively to cron_create tool tasks.
 *
 * 日本語
 * キープアライブが必要とするブリッジ（AcpSessionBridge）の一部分だけを切り出したもの ―― テストしやすくするため。
 * `recordHeartbeat` はライブなセッションを常駐させ続け、`resumeSession` は回収処理が既に手放したセッション
 * （再有効化されたタスクのセッション）を復帰させる。`spawnOrAttach` と `updateSessionMetadata` は、
 * 紐付いていない永続タスクを専用セッションに紐付ける ―― UI から作られたタスクに対して
 * POST /scheduled-tasks ルートが行うのと同じ流れを、cron_create ツールで作られたタスクに後から適用する。
 * 【補足】TypeScript は構造的型付け（structural typing）なので、実ブリッジもテスト用フェイクも、
 * このメソッド群を持っていれば implements 宣言なしで代入できる（Java の名目的型付けとの違い）。
 */
export interface KeepaliveBridge {
  recordHeartbeat(sessionId: string): unknown;
  resumeSession(req: {
    sessionId: string;
    workspaceCwd: string;
    sourceType?: string;
    sourceId?: string;
  }): Promise<unknown>;
  spawnOrAttach(req: {
    workspaceCwd: string;
    sessionScope?: 'single' | 'thread';
    sourceType?: string;
    sourceId?: string;
  }): Promise<{ sessionId: string }>;
  closeSession(sessionId: string): Promise<unknown>;
  /** Advance the in-memory session-catalog revision after a successful
   * persisted removal driven by keepalive cleanup. Optional so existing
   * structural test fakes stay source-compatible; the production bridge
   * always provides it.
   *
   * 日本語
   * キープアライブの後片付けによる永続化済みセッションの削除が成功した後、メモリ上のセッションカタログの
   * リビジョンを進める。既存の構造的なテスト用フェイクがソース互換のまま通るよう省略可能にしているが、
   * 本番のブリッジは常に提供する。
   */
  markSessionCatalogChanged?(): void;
  updateSessionMetadata(
    sessionId: string,
    metadata: {
      displayName?: string;
      titleSource?: 'manual' | 'auto';
    },
  ): unknown;
}

// 【補足】セッション復帰（resume）要求。sourceType/sourceId はセッション作成時のメタデータ
// （SessionService.readCreationMetadata() で読み出す）を引き継ぐためのもの。
export interface KeepaliveSessionResumeRequest {
  sessionId: string;
  workspaceCwd: string;
  sourceType?: string;
  sourceId?: string;
}

// 【補足】resumeSession を開始し、2 つの Promise を返す。
// - completion: 復帰処理そのものの完了（タイムアウトに関係なく本当に決着したとき）
// - deadline: timeoutMs で打ち切る版。呼び出し元はこちらを await して待ち時間を制限する。
// resumeSession は中断（abort）できないため、タイムアウト後も completion は裏で走り続ける。
// 呼び出し元は completion の決着で「復帰中」フラグを解除し、重複起動を防ぐ。
export function beginKeepaliveSessionResume(
  bridge: Pick<KeepaliveBridge, 'resumeSession'>,
  request: KeepaliveSessionResumeRequest,
  timeoutMs: number,
): { completion: Promise<unknown>; deadline: Promise<unknown> } {
  const completion = bridge.resumeSession(request);
  return {
    completion,
    deadline: withTimeout(
      completion,
      timeoutMs,
      `resumeSession(${request.sessionId})`,
    ),
  };
}

/** Default caller headroom above the bridge's 60-second restore deadline. （ブリッジ側の 60 秒の復元期限より少し余裕を持たせた、呼び出し側の既定タイムアウト。） */
const KEEPALIVE_REVIVE_TIMEOUT_MS = 70_000;
/** Per-task spawn timeout: a hung spawnOrAttach must not stall the sweep. （タスクごとの spawn タイムアウト: 固まった spawnOrAttach が一巡処理全体を止めてはならない。） */
const KEEPALIVE_SPAWN_TIMEOUT_MS = 30_000;
/** Upper bound on the per-session revive backoff, so a permanently-gone session
 * (transcript deleted out-of-band) is retried at most this often rather than
 * every interval forever.
 *
 * 日本語
 * セッションごとの復帰バックオフの上限。永久に消えたセッション（トランスクリプトが外部で削除された等）を
 * 毎インターバル永遠に再試行するのではなく、最大でもこの間隔（30 分）に 1 回の再試行に抑える。
 */
const MAX_REVIVE_BACKOFF_MS = 30 * 60_000;

/**
 * Bind unbound durable tasks to dedicated sessions, and rename bound
 * task-owned sessions that have not yet been named. The cron_create tool leaves
 * durable tasks unbound so they stay pickable by any lock owner (CLI/ACP
 * /headless). In daemon mode this keepalive mints a dedicated session per
 * task and names it — binding is a daemon-only concern.
 *
 * For unbound tasks: mints a dedicated session, names it after the prompt,
 * writes sessionId to disk.
 * For task-owned bound tasks not yet named: renames the session after the prompt.
 *
 * A Set tracks renamed sessions so we don't call updateSessionMetadata
 * every tick. Best-effort — failures are logged and retried next tick.
 *
 * 日本語
 * 紐付いていない永続タスクを専用セッションに紐付け、まだ名前の付いていない「タスク所有」の紐付きセッションに
 * 名前を付ける。cron_create ツールは永続タスクを紐付けないまま残すので、どのロック所有者（CLI/ACP/headless）
 * でも拾える状態になっている。デーモンモードではこのキープアライブがタスクごとに専用セッションを作って
 * 名前を付ける ―― 紐付けはデーモンだけが担う関心事である。
 *
 * 紐付いていないタスクの場合: 専用セッションを作り、プロンプトから名前を付け、sessionId をディスクに書く。
 * 名前未設定のタスク所有の紐付きタスクの場合: プロンプトに基づいてセッション名を変更する。
 *
 * 名前を付けたセッションを Set で追跡し、毎 tick で updateSessionMetadata を呼ばないようにする。
 * ベストエフォート ―― 失敗はログに残し、次の tick で再試行する。
 *
 * 【補足】引数:
 * - renamed: 命名済みセッション ID の集合（呼び出し元 startScheduledTaskKeepalive が保持し tick 間で共有）
 * - binding: 紐付け処理中のタスク ID の集合（タイムアウト後も裏で spawn が走っている間の重複防止）
 * - cleanupSession: 孤児（orphan）になったセッションを閉じて削除する関数
 * 【補足】紐付けの手順:
 * 1. spawnOrAttach で専用セッションを作成（タイムアウト付き）
 * 2. セッション表示名を設定（失敗しても致命的ではない）
 * 3. updateCronTasks でロック下に sessionId を書き込む（他プロセスが先に紐付け／無効化していたら書かない）
 * 4. 書けなかった・途中で失敗した場合は作ったセッションを片付ける（ロールバック）
 */
async function bindAndNameSessions(
  bridge: KeepaliveBridge,
  boundWorkspace: string,
  tasks: readonly DurableCronTask[],
  renamed: Set<string>,
  spawnTimeoutMs: number,
  binding: Set<string>,
  cleanupSession: (sessionId: string) => Promise<unknown>,
): Promise<void> {
  const unbound = tasks.filter(
    (t) =>
      !t.sessionId &&
      t.enabled !== false &&
      !taskHasLegacyCondition(t) &&
      !binding.has(t.id),
  );
  const needsName = tasks.filter(
    (t) =>
      t.sessionId &&
      t.sessionOwnedByTask !== false &&
      t.enabled !== false &&
      !taskHasLegacyCondition(t) &&
      !renamed.has(t.sessionId),
  );

  for (const task of unbound) {
    let spawnedSessionId: string | undefined;
    try {
      binding.add(task.id);
      const rawSpawn = bridge.spawnOrAttach({
        workspaceCwd: boundWorkspace,
        sessionScope: 'thread',
        sourceType: 'scheduled_task',
        sourceId: task.id,
      });
      // spawnOrAttach is not abortable — if the timeout fires first, the
      // raw promise may still resolve later with a live session. Attach a
      // background handler to clean up that orphan immediately. Clear the
      // binding guard on TRUE settlement so retries are possible.
      //
      // 日本語
      // spawnOrAttach は中断できない ―― 先にタイムアウトが発火しても、生の Promise は後からライブな
      // セッション付きで解決するかもしれない。その孤児をすぐ片付けるバックグラウンドハンドラーを付けておく。
      // 紐付けガード（binding）は本当に決着したときに解除し、再試行できるようにする。
      let timedOut = false;
      rawSpawn
        .then(async ({ sessionId }) => {
          if (timedOut) {
            log.debug(
              'keepalive: late spawn resolved, cleaning up',
              task.id,
              sessionId,
            );
            await cleanupSession(sessionId).catch(() => {});
          }
        })
        .catch(() => {})
        .finally(() => {
          binding.delete(task.id);
        });
      const { sessionId } = await withTimeout(
        rawSpawn,
        spawnTimeoutMs,
        `spawnOrAttach(${task.id})`,
      ).catch((err) => {
        timedOut = true; // raw spawn may still resolve — background handler will clean up （生の spawn は後で解決し得る — 後片付けはバックグラウンドハンドラーが行う）
        throw err;
      });
      spawnedSessionId = sessionId;
      try {
        bridge.updateSessionMetadata(sessionId, {
          displayName: scheduledTaskSessionName(task.prompt),
          titleSource: 'auto',
        });
        renamed.add(sessionId);
      } catch {
        // naming is non-critical — the session still fires correctly
        // 名前付けは必須ではない ―― 名前が無くてもセッションは正しく発火する
      }
      let matched = false;
      await updateCronTasks(boundWorkspace, (list) => {
        // Another process may have bound or disabled this task between our
        // read and this write-lock acquisition — only attach when the task is
        // still unbound and enabled. Otherwise return unchanged so the
        // orphan spawn is rolled back below.
        //
        // 日本語
        // 読み込みからこの書き込みロック取得までの間に、別プロセスがこのタスクを紐付けたり無効化したり
        // しているかもしれない ―― タスクがまだ未紐付けかつ有効な場合のみ紐付ける。そうでなければ変更なしで
        // 返し、下の処理で孤児の spawn をロールバックさせる。
        // 【補足】入力配列 list をそのまま返すと updateCronTasks は書き込みをスキップする。
        if (
          !list.some(
            (t) => t.id === task.id && !t.sessionId && t.enabled !== false,
          )
        ) {
          return list;
        }
        const result = list.map((t) =>
          t.id === task.id && !t.sessionId && t.enabled !== false
            ? { ...t, sessionId }
            : t,
        );
        matched = true;
        return result;
      });
      if (!matched) {
        // Task was deleted between read and write — roll back the orphan.
        // 読み込みと書き込みの間にタスクが削除された ―― 孤児をロールバックする。
        // 【補足】実際には、他プロセスに紐付け／無効化された場合も matched は false のままここに来る。
        throw new Error(`task ${task.id} no longer on disk`);
      }
      log.debug(
        'keepalive: bound task',
        task.id,
        'to dedicated session',
        sessionId,
      );
    } catch (err) {
      log.debug('keepalive: failed to bind task', task.id, err);
      if (spawnedSessionId !== undefined) {
        await cleanupSession(spawnedSessionId).catch(() => {});
      }
    }
  }

  for (const task of needsName) {
    const sessionId = task.sessionId!;
    try {
      bridge.updateSessionMetadata(sessionId, {
        displayName: scheduledTaskSessionName(task.prompt),
        titleSource: 'auto',
      });
      renamed.add(sessionId);
    } catch (err) {
      log.debug('keepalive: failed to name session', sessionId, err);
    }
  }
}

// 【補足】startScheduledTaskKeepalive() の戻り値。activeWork は tick 実行中・復帰中・紐付け中のいずれかが
// あれば true で、server.ts がワークスペースランタイムの削除時に「スケジュール関連の処理が進行中か」を
// 判定する（scheduledWorkActive）のに使う。
export interface ScheduledTaskKeepalive {
  readonly activeWork: boolean;
  /** Stops the periodic heartbeat. Idempotent. （定期ハートビートを止める。冪等。） */
  stop(): void;
  /** Runs one heartbeat pass immediately. Exposed for tests / eager warm-up. （ハートビート処理を即座に 1 回実行する。テストや事前ウォームアップ用に公開。） */
  tick(): Promise<void>;
}

// 【補足】startScheduledTaskKeepalive() のオプション。
// - restoreSession: セッション復帰の実処理（server.ts では restoreScheduledSession を渡す）。省略時は bridge.resumeSession。
// - boundWorkspace: タスクファイルを読むワークスペースのルート。
// - runtimeBaseDir: セッション保存先の基底ディレクトリ。指定時は Storage のコンテキストを切り替えて処理する。
// - getWorktreeRoot: git worktree のルート（セッションメタデータ読み出し時に使用）。
// - cleanupSession: 孤児セッションの後片付け。省略時は closeSession ＋ SessionService.removeSession。
// - onTasksRead: タスク読み込みのたびに呼ばれるフック（server.ts ではタスクの権限登録に使用）。
export interface StartScheduledTaskKeepaliveOptions {
  bridge: KeepaliveBridge;
  restoreSession?: (request: KeepaliveSessionResumeRequest) => Promise<unknown>;
  boundWorkspace: string;
  runtimeBaseDir?: string;
  getWorktreeRoot?: () => string | undefined;
  cleanupSession?: (sessionId: string) => Promise<unknown>;
  /** How often to heartbeat; must be comfortably under the reaper timeout. （ハートビート間隔。回収処理のタイムアウトより十分短くなければならない。） */
  intervalMs: number;
  /** Per-session revive timeout; values above the JS timer limit disable it. （セッションごとの復帰タイムアウト。JS タイマーの上限値を超える値を指定すると無効になる。） */
  reviveTimeoutMs?: number;
  /** Per-task spawn timeout; defaults to KEEPALIVE_SPAWN_TIMEOUT_MS. （タスクごとの spawn タイムアウト。既定は KEEPALIVE_SPAWN_TIMEOUT_MS。） */
  spawnTimeoutMs?: number;
  onTasksRead?: (tasks: readonly DurableCronTask[]) => void;
}

// 【補足】キープアライブを開始する。構成要素:
// 1. setInterval による定期 tick（重複実行防止フラグ running 付き）
// 2. タスクファイルのディレクトリ監視（fs.watch）＋ 500ms のデバウンスで、新規タスクを即座に紐付け
// 3. tick ごとに: タスク読み込み → 紐付きセッションへハートビート（失敗時は復帰）→ 不要な状態の掃除
//    → 未紐付けタスクの紐付けと命名
// 戻り値の stop() でタイマーと監視を止める。
export function startScheduledTaskKeepalive(
  opts: StartScheduledTaskKeepaliveOptions,
): ScheduledTaskKeepalive {
  const { bridge, boundWorkspace, intervalMs } = opts;
  const restoreSession: KeepaliveBridge['resumeSession'] =
    opts.restoreSession ?? ((request) => bridge.resumeSession(request));
  const reviveTimeoutMs = opts.reviveTimeoutMs ?? KEEPALIVE_REVIVE_TIMEOUT_MS;
  const spawnTimeoutMs = opts.spawnTimeoutMs ?? KEEPALIVE_SPAWN_TIMEOUT_MS;
  const cleanupSession =
    opts.cleanupSession ??
    (async (sessionId: string) => {
      await bridge.closeSession(sessionId);
      const worktreeRoot = opts.getWorktreeRoot?.();
      const removed = await new SessionService(boundWorkspace, {
        runtimeBaseDir: opts.runtimeBaseDir,
        ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
      }).removeSession(sessionId);
      if (removed) bridge.markSessionCatalogChanged?.();
    });

  // Per-session revive state: `nextAttemptAt` gates retries after failures so a
  // permanently-gone session isn't reloaded every interval; cleared on success.
  // セッションごとの復帰状態: `nextAttemptAt` は失敗後の再試行を制限し、永久に消えたセッションが
  // 毎インターバル再ロードされないようにする。成功時にクリアされる。
  const reviveState = new Map<
    string,
    { failures: number; nextAttemptAt: number }
  >();
  // Sessions with a revive in flight. resumeSession isn't abortable, so a
  // timed-out revive keeps running in the background; without this guard a later
  // tick would spawn a SECOND resumeSession (a duplicate child) for it. Cleared on
  // the load's TRUE settlement, not the timeout.
  //
  // 日本語
  // 復帰処理が進行中のセッション。resumeSession は中断できないので、タイムアウトした復帰も裏で走り続ける。
  // このガードが無いと、後の tick が同じセッションに 2 回目の resumeSession（重複した子プロセス）を
  // 起動してしまう。タイムアウト時ではなく、ロードが本当に決着したときにクリアする。
  const reviving = new Set<string>();

  // Tasks with a spawn in flight. After withTimeout rejects, the raw
  // spawnOrAttach may still be running — skip the task in subsequent ticks
  // until the raw spawn settles.
  // spawn が進行中のタスク。withTimeout が reject した後も生の spawnOrAttach はまだ走っているかもしれない ――
  // 生の spawn が決着するまで、以降の tick ではそのタスクをスキップする。
  const binding = new Set<string>();

  // Tracks sessions the keepalive has already named,
  // so updateSessionMetadata isn't called every tick.
  // キープアライブが既に名前を付けたセッションを追跡し、毎 tick で updateSessionMetadata を呼ばないようにする。
  const renamed = new Set<string>();

  const tickInRuntime = async (): Promise<void> => {
    let tasks;
    try {
      tasks = await readCronTasks(boundWorkspace);
    } catch (err) {
      // A read failure (missing file already maps to [], so this is a real
      // EACCES/corruption) just skips this pass; the next one retries. The
      // interval must never throw. Logged so a persistently-failing keepalive
      // is diagnosable rather than silent.
      //
      // 日本語
      // 読み込み失敗（ファイルが無い場合は既に [] になるので、これは本物の EACCES や破損）は、この回の処理を
      // スキップするだけで次の回に再試行する。インターバル処理は決して例外を投げてはならない。
      // 失敗し続けるキープアライブを黙らせず診断できるよう、ログには残す。
      log.debug('keepalive: readCronTasks failed, skipping this pass', err);
      return;
    }
    try {
      opts.onTasksRead?.(tasks);
    } catch (err) {
      log.debug('keepalive: onTasksRead failed', err);
    }
    for (const sessionId of collectBoundSessionIds(tasks)) {
      try {
        bridge.recordHeartbeat(sessionId);
        reviveState.delete(sessionId); // resident again — reset any backoff （再び常駐 — バックオフをリセット）
      } catch (err) {
        // Heartbeat failed → the session isn't resident. For an ENABLED bound
        // task that means the reaper let it go while the task was disabled/
        // archived and it's now re-enabled: revive it so its in-child scheduler
        // resumes. Best-effort and debug-only (an expected, recoverable case).
        //
        // 日本語
        // ハートビート失敗 → セッションが常駐していない。有効な紐付きタスクの場合、それはタスクが
        // 無効化／アーカイブされている間に回収処理がセッションを手放し、今は再有効化されていることを意味する:
        // 子プロセス内のスケジューラーが再開するよう復帰させる。ベストエフォートでログは debug のみ
        // （想定内で回復可能なケースのため）。
        // 【補足】復帰の手順: 重複・バックオフ中なら skip → reviving に登録 → 作成時メタデータを読む
        // → beginKeepaliveSessionResume で復帰開始 → deadline を await（このループは逐次実行）。
        const state = reviveState.get(sessionId);
        if (reviving.has(sessionId)) {
          continue; // a prior revive is still running — don't spawn a duplicate （前回の復帰がまだ実行中 — 重複起動しない）
        }
        if (state && Date.now() < state.nextAttemptAt) {
          continue; // still backing off from prior revive failures （過去の復帰失敗によるバックオフ中）
        }
        log.debug('keepalive: recordHeartbeat failed for', sessionId, err);
        reviving.add(sessionId);
        const worktreeRoot = opts.getWorktreeRoot?.();
        const metadata = await new SessionService(boundWorkspace, {
          ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
        }).readCreationMetadata(sessionId);
        const { completion: resume, deadline } = beginKeepaliveSessionResume(
          { resumeSession: restoreSession },
          {
            sessionId,
            workspaceCwd: boundWorkspace,
            ...metadata,
          },
          reviveTimeoutMs,
        );
        // Clear the in-flight guard on the resume's TRUE settlement (not the
        // timeout below) so a still-running load keeps blocking a duplicate.
        // 進行中ガードは（下のタイムアウトではなく）resume が本当に決着したときに解除する。
        // まだ実行中のロードが重複起動を引き続きブロックするように。
        void resume
          .catch(() => {})
          .finally(() => {
            reviving.delete(sessionId);
          });
        try {
          await deadline;
          log.debug('keepalive: revived non-resident session', sessionId);
          reviveState.delete(sessionId);
        } catch (loadErr) {
          if (loadErr instanceof SystemOverloadedError) {
            // Load backpressure drains on its own; exponential backoff would
            // park bound cron tasks for up to 30 min after the host recovers.
            // Keep the failure count and retry at the next interval.
            //
            // 日本語
            // 負荷による受付拒否（backpressure）は自然に解消する。ここで指数バックオフすると、ホスト回復後も
            // 最大 30 分間、紐付きの cron タスクが止まったままになってしまう。失敗回数は据え置き、
            // 次のインターバルで再試行する。
            // 【補足】SystemOverloadedError は acp-bridge（bridgeErrors.ts）のエラーで、CPU 負荷やイベントループ遅延が
            // 高いときにセッションのロード受付（load admission）を拒否した場合に投げられる。
            reviveState.set(sessionId, {
              failures: state?.failures ?? 0,
              // Arm for the NEXT tick, not one interval after the refusal
              // settles: the tick already spent awaited work before the
              // admission threw, so +intervalMs would skip a whole cadence.
              // 拒否が決着した時点から 1 インターバル後ではなく、「次の tick」で再試行できるようにする:
              // この tick は受付拒否が発生する前に既に待ち時間を消費しているので、+intervalMs だと
              // 丸々 1 周期飛ばしてしまう。
              nextAttemptAt: Date.now(),
            });
            log.debug(
              'keepalive: revive refused by load admission, retry next interval',
              sessionId,
            );
          } else {
            // Back off exponentially so a permanently-gone transcript isn't
            // retried every interval for the daemon's lifetime.
            // 指数バックオフし、永久に消えたトランスクリプトがデーモン稼働中ずっと毎インターバル再試行されないようにする。
            // 【補足】待ち時間 = intervalMs × 2^(失敗回数-1)（指数は最大 6 で頭打ち）、さらに MAX_REVIVE_BACKOFF_MS で上限。
            const failures = (state?.failures ?? 0) + 1;
            const backoff = Math.min(
              intervalMs * 2 ** Math.min(failures - 1, 6),
              MAX_REVIVE_BACKOFF_MS,
            );
            reviveState.set(sessionId, {
              failures,
              nextAttemptAt: Date.now() + backoff,
            });
            log.debug(
              'keepalive: failed to revive session',
              sessionId,
              `(failure ${failures}, next retry in ${backoff}ms)`,
              loadErr,
            );
          }
        }
      }
    }
    // Drop backoff state and renamed entries for sessions no longer bound to any task.
    // どのタスクにも紐付かなくなったセッションのバックオフ状態と命名済みエントリを破棄する（メモリリーク防止）。
    if (reviveState.size > 0 || renamed.size > 0) {
      const live = new Set(tasks.map((t) => t.sessionId));
      for (const id of reviveState.keys()) {
        if (!live.has(id)) reviveState.delete(id);
      }
      for (const id of renamed) {
        if (!live.has(id)) renamed.delete(id);
      }
    }

    await bindAndNameSessions(
      bridge,
      boundWorkspace,
      tasks,
      renamed,
      spawnTimeoutMs,
      binding,
      cleanupSession,
    );
  };
  // 【補足】tick は tickInRuntime を実行するラッパー。runtimeBaseDir 指定時は
  // Storage.runWithResolvedRuntimeBaseDir で「このワークスペースのセッション保存先」を
  // 非同期コンテキスト（AsyncLocalStorage）に設定した状態で実行する。
  // activeTicks は実行中の tick 数で、activeWork の判定に使う。
  let activeTicks = 0;
  const tick = async (): Promise<void> => {
    activeTicks++;
    try {
      await (opts.runtimeBaseDir === undefined
        ? tickInRuntime()
        : Storage.runWithResolvedRuntimeBaseDir(
            opts.runtimeBaseDir,
            tickInRuntime,
          ));
    } finally {
      activeTicks--;
    }
  };

  // In-flight guard: a pass can outlast the interval (each revive awaits up to
  // the revive timeout), so skip a tick while the previous is still running —
  // overlapping passes would issue duplicate concurrent resumeSession spawns for
  // the same dead sessions.
  //
  // 日本語
  // 進行中ガード: 1 回の処理がインターバルより長引くことがある（各復帰は最大で復帰タイムアウトまで待つ）ので、
  // 前回の処理がまだ走っている間は tick をスキップする ―― 処理が重なると、同じ死んだセッションに対して
  // 重複した resumeSession の spawn が同時に発行されてしまう。
  let running = false;
  const timer: ReturnType<typeof setInterval> = setInterval(() => {
    if (running) return;
    running = true;
    void tick().finally(() => {
      running = false;
    });
  }, intervalMs);
  // The heartbeat alone must never hold the daemon process open.
  // ハートビートだけがデーモンプロセスを生かし続けることがあってはならない（unref でイベントループの終了を妨げない）。
  timer.unref?.();

  // Watch the tasks file so a newly created cron_create task is bound to a
  // dedicated session immediately, not after the next interval. Same
  // directory-watch + debounce pattern the scheduler uses.
  //
  // 日本語
  // タスクファイルを監視し、新しく作られた cron_create タスクを次のインターバルを待たずに即座に
  // 専用セッションへ紐付ける。スケジューラーと同じ「ディレクトリ監視＋デバウンス」パターン。
  // 【補足】ファイル単体ではなくディレクトリを監視するのは、アトミック書き込み（一時ファイル→rename）で
  // ファイルが置き換わっても監視が切れないようにするため。【推測】
  let bindDebounce: ReturnType<typeof setTimeout> | undefined;
  const cronFilePath =
    opts.runtimeBaseDir === undefined
      ? getCronFilePath(boundWorkspace)
      : Storage.runWithResolvedRuntimeBaseDir(opts.runtimeBaseDir, () =>
          getCronFilePath(boundWorkspace),
        );
  const cronDir = path.dirname(cronFilePath);
  const cronFileName = path.basename(cronFilePath);
  let fileWatcher: ReturnType<typeof fsSync.watch> | undefined;
  try {
    fsSync.mkdirSync(cronDir, { recursive: true });
    fileWatcher = fsSync.watch(
      cronDir,
      { persistent: false },
      (_event, filename) => {
        // On Linux fs.watch delivers null as filename — treat it as a match
        // (could be our file); non-matching filenames are skipped.
        // Linux では fs.watch が filename に null を渡すことがある ―― その場合は一致扱い
        // （対象ファイルかもしれない）。一致しないファイル名はスキップする。
        if (filename !== null && filename !== cronFileName) return;
        if (bindDebounce) clearTimeout(bindDebounce);
        bindDebounce = setTimeout(() => {
          if (running) return;
          running = true;
          void tick().finally(() => {
            running = false;
          });
        }, 500);
        bindDebounce.unref?.();
      },
    );
    fileWatcher.on('error', () => {
      // Watch errors are non-fatal — the interval timer still ticks.
      // 監視エラーは致命的ではない ―― インターバルタイマーは引き続き動く。
    });
  } catch {
    // Directory doesn't exist or can't be watched — interval timer still runs.
    // ディレクトリが存在しない、または監視できない ―― インターバルタイマーは引き続き動く。
  }

  // 【補足】`get activeWork()` は getter（アクセサプロパティ）。参照するたびに最新の状態を計算して返す。
  let stopped = false;
  return {
    get activeWork() {
      return activeTicks > 0 || reviving.size > 0 || binding.size > 0;
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      if (bindDebounce) clearTimeout(bindDebounce);
      fileWatcher?.close();
    },
    tick,
  };
}

/** The slice of the bridge rehydration needs — narrowed for testability. （再水和に必要なブリッジの一部分 — テストしやすくするため絞り込んだもの。） */
export interface RehydrateBridge {
  resumeSession(req: {
    sessionId: string;
    workspaceCwd: string;
    sourceType?: string;
    sourceId?: string;
  }): Promise<unknown>;
}

// 【補足】再水和の結果。loaded はロード成功、failed はタイムアウト／失敗したセッション ID。
// 負荷による受付拒否（SystemOverloadedError）のセッションはどちらにも入らない（キープアライブ側が後で復帰させる）。
export interface RehydrateResult {
  loaded: string[];
  failed: string[];
}

/**
 * Reloads every scheduled-task-bound session at daemon startup so its in-child
 * scheduler re-arms after a restart — nothing rehydrates sessions on boot
 * otherwise, so a bound task would sit dormant (its bound session dead, and the
 * lock owner deliberately never fires a bound task) until something loaded it.
 *
 * Best-effort: a session whose transcript is gone (deleted out-of-band) fails
 * its `resumeSession` and is skipped rather than aborting the sweep. Distinct
 * session ids only; unbound tasks are ignored (they fire via the lock owner).
 *
 * 日本語
 * デーモン起動時に、スケジュールタスクに紐付いたすべてのセッションを再ロードし、再起動後に子プロセス内の
 * スケジューラーが再始動するようにする ―― 起動時にセッションを再水和するものは他に無いので、これが無いと
 * 紐付きタスクは誰かがロードするまで休眠したままになる（紐付いたセッションは死んでおり、ロック所有者は
 * 意図的に紐付きタスクを発火しないため）。
 *
 * ベストエフォート: トランスクリプトが（外部で削除されて）無いセッションは `resumeSession` が失敗し、
 * 一巡処理全体を中断せずにスキップされる。セッション ID は重複なし。紐付いていないタスクは無視する
 * （それらはロック所有者経由で発火する）。
 * 【補足】このコメントは本来 rehydrateScheduledTaskSessions() の説明だが、間に定数が挟まっているため
 * 関数の JSDoc としてはエディターに表示されない。
 */
/** Default caller headroom above the bridge's 60-second restore deadline. （ブリッジ側の 60 秒の復元期限より少し余裕を持たせた、呼び出し側の既定タイムアウト。） */
const REHYDRATE_RESUME_TIMEOUT_MS = 70_000;
/** Max sessions rehydrated at once. Each `resumeSession` forks a real agent
 * child, so loading all of them (up to MAX_JOBS = 50) in one shot would spike
 * CPU/memory on boot and, on constrained hosts, hit spawn failures
 * (EAGAIN/ENOMEM) that strand healthy tasks. Load in small batches instead.
 *
 * 日本語
 * 同時に再水和するセッション数の上限。各 `resumeSession` は実際のエージェント子プロセスを fork するので、
 * すべて（最大 MAX_JOBS = 50 個）を一度にロードすると起動時に CPU/メモリが急増し、リソースの乏しいホストでは
 * spawn 失敗（EAGAIN/ENOMEM）で正常なタスクが取り残される。代わりに少しずつロードする。
 */
const REHYDRATE_MAX_CONCURRENCY = 4;

// 【補足】呼び出し元: packages/cli/src/serve/server.ts の rehydrateWorkspace()（起動時、await しない）。
// 処理手順:
// 1. タスクファイルを読む（失敗なら空の結果で終了）
// 2. collectBoundSessionIds() で対象セッションを抽出
// 3. 最大 REHYDRATE_MAX_CONCURRENCY 個のワーカーが共有キューから 1 件ずつ取り出してロード
// 4. 全ワーカー終了後に loaded / failed を返す
export async function rehydrateScheduledTaskSessions(deps: {
  bridge: RehydrateBridge;
  restoreSession?: (request: KeepaliveSessionResumeRequest) => Promise<unknown>;
  boundWorkspace: string;
  getWorktreeRoot?: () => string | undefined;
  onError?: (sessionId: string, err: unknown) => void;
  /** Values above the JS timer limit disable the caller-side watchdog. （JS タイマーの上限値を超える値を指定すると、呼び出し側の監視タイムアウトが無効になる。） */
  loadTimeoutMs?: number;
  onTasksRead?: (tasks: readonly DurableCronTask[]) => void;
}): Promise<RehydrateResult> {
  const { bridge, boundWorkspace } = deps;
  const restoreSession: RehydrateBridge['resumeSession'] =
    deps.restoreSession ?? ((request) => bridge.resumeSession(request));
  const timeoutMs = deps.loadTimeoutMs ?? REHYDRATE_RESUME_TIMEOUT_MS;
  let tasks;
  try {
    tasks = await readCronTasks(boundWorkspace);
  } catch (err) {
    log.debug('rehydrate: readCronTasks failed', err);
    return { loaded: [], failed: [] };
  }
  try {
    deps.onTasksRead?.(tasks);
  } catch (err) {
    log.debug('rehydrate: onTasksRead failed', err);
  }

  // Distinct sessions of enabled bound tasks — same filter the heartbeat uses.
  // 有効な紐付きタスクのセッション（重複なし）―― ハートビートと同じフィルターを使う。
  const sessionIds = collectBoundSessionIds(tasks);

  const loaded: string[] = [];
  const failed: string[] = [];
  const loadOne = async (sessionId: string) => {
    const worktreeRoot = deps.getWorktreeRoot?.();
    const metadata = await new SessionService(boundWorkspace, {
      ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
    }).readCreationMetadata(sessionId);
    const resume = restoreSession({
      sessionId,
      workspaceCwd: boundWorkspace,
      ...metadata,
    });
    // resumeSession isn't abortable, so a timed-out resume keeps running
    // in the background. Swallow its eventual settlement up front so it can't
    // raise an unhandled rejection once we've stopped awaiting it below.
    // resumeSession は中断できないので、タイムアウトした resume は裏で走り続ける。下で await をやめた後に
    // 未処理の Promise 拒否（unhandled rejection）を起こさないよう、最終的な決着を最初に握りつぶしておく。
    void resume.catch(() => {});
    try {
      await withTimeout(resume, timeoutMs, `resumeSession(${sessionId})`);
      loaded.push(sessionId);
    } catch (err) {
      if (err instanceof SystemOverloadedError) {
        // Load backpressure, not a restore defect: leave this session
        // non-resident for the keepalive revive loop instead of reporting a
        // failure and alarming on a saturated boot.
        // 負荷による受付拒否であり、復元処理の欠陥ではない: 失敗として報告して混雑した起動時に警報を出すのではなく、
        // このセッションは非常駐のまま残し、キープアライブの復帰ループに任せる。
        log.debug('rehydrate: load admission refused', sessionId);
        return;
      }
      // Timed out (or the load rejected). Do NOT await the raw `load` here: a
      // genuinely hung, non-abortable load would pin this worker forever and, if
      // enough loads hang, the whole boot sweep never completes (`Promise.all`
      // never settles) — later task sessions would then never rehydrate. Record
      // it as failed and free the worker to pull the next queued session; the
      // background resume, if it ever settles, just warms that session late.
      //
      // 日本語
      // タイムアウトした（またはロードが reject した）。ここで生の `load` を await してはならない: 本当に固まった
      // 中断不能なロードはこのワーカーを永遠に拘束し、固まるロードが十分多ければ起動時の一巡処理全体が
      // 完了しなくなる（`Promise.all` が決着しない）―― そうなると後続のタスクセッションは決して再水和されない。
      // 失敗として記録し、ワーカーを解放して次のキュー内セッションを取りに行かせる。裏で走る resume は、
      // もし決着すれば、そのセッションを遅れて温める（ロード済みにする）だけである。
      // 【補足】ここでいう `load` は変数 `resume`（restoreSession の戻り値）のこと。
      failed.push(sessionId);
      // The onError callback must never abort the sweep: if it throws (e.g. a
      // stderr EPIPE during log rotation) the rejection would escape loadOne,
      // fail its worker, and short-circuit the `Promise.all` below — stranding
      // every other queued session. Swallow the callback's own failure.
      //
      // 日本語
      // onError コールバックが一巡処理を中断させてはならない: それが例外を投げると（例: ログローテーション中の
      // stderr の EPIPE）、拒否が loadOne の外に漏れてワーカーを失敗させ、下の `Promise.all` を短絡させてしまう
      // ―― キュー内の他のセッションすべてが取り残される。コールバック自身の失敗は握りつぶす。
      try {
        deps.onError?.(sessionId, err);
      } catch {
        /* a broken error sink must not strand the rest of the sweep */
        // 壊れたエラー出力先のせいで残りの一巡処理を取り残してはならない
      }
    }
  };
  // Bounded worker pool: REHYDRATE_MAX_CONCURRENCY workers pull from a shared
  // queue, each awaiting one load at a time — which bounds concurrent child
  // spawns to the pool size in the common case. A load that exceeds the timeout
  // is left running in the background (see loadOne) so a hang can't wedge the
  // sweep, at the cost of a transient over-shoot only while such loads linger.
  //
  // 日本語
  // 上限付きワーカープール: REHYDRATE_MAX_CONCURRENCY 個のワーカーが共有キューから取り出し、それぞれ
  // 一度に 1 件ずつロードを待つ ―― 通常は同時の子プロセス起動数がプールサイズに収まる。タイムアウトを超えた
  // ロードは裏で走らせたまま放置する（loadOne 参照）ので、固まったロードが一巡処理を詰まらせることはない。
  // その代償として、そうしたロードが残っている間だけ一時的に上限を超えることがある。
  // 【補足】JavaScript はシングルスレッドなので queue.shift() は競合せず、ロックは不要
  // （Java のスレッドプールと違い、ワーカーは await で交互に動く協調的な非同期タスク）。
  const queue = sessionIds.slice();
  const worker = async () => {
    for (
      let sessionId = queue.shift();
      sessionId !== undefined;
      sessionId = queue.shift()
    ) {
      await loadOne(sessionId);
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(REHYDRATE_MAX_CONCURRENCY, queue.length) },
      () => worker(),
    ),
  );
  return { loaded, failed };
}

/** Rejects with a clear error if `p` doesn't settle within `ms`. （`p` が `ms` 以内に決着しなければ、分かりやすいエラーで reject する。） */
// 【補足】ms が MAX_SESSION_RESTORE_TIMEOUT_MS（setTimeout が扱える最大値 2^31-1 ミリ秒）を超える場合は
// タイムアウトを付けず p をそのまま返す（＝監視タイムアウト無効化の指定として使われる）。
// 元の Promise p 自体は止まらない点に注意（JavaScript の Promise はキャンセルできない）。
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  if (ms > MAX_SESSION_RESTORE_TIMEOUT_MS) return p;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
