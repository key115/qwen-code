/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Application } from 'express';
import { sanitizeLogText } from '@qwen-code/channel-base';
import {
  readSessionPrsDetailed,
  SESSION_PR_LIST_LIMIT,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { collectActivePrWatches, prWatchKey } from './session-pr-watches.js';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type { BridgeSessionSummary } from '@qwen-code/acp-bridge/bridgeTypes';
import { isHiddenCatalogSource } from '../../runtime/agent-session-source.js';
import { laterActivityTimestamp } from '../server/activity-timestamp.js';
import type { SendBridgeError } from '../server/error-response.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

/**
 * Process-global, read-only reverse lookup: every active session that has a
 * PR sidecar, across the workspaces that can serve sessions. Channel workers
 * use it to route GitHub events into the session that follows a PR instead
 * of a channel-owned session. Same ownership class as
 * `POST /sessions/backfill-prs`.
 *
 * The scan reads the `<chatsDir>/<sessionId>.pr.json` sidecars directly —
 * one `readdir` per workspace, the same enumeration the PR refresh timer
 * uses — instead of paginating the activity-ordered session list. A
 * directory listing is a snapshot, so the answer is complete unless
 * something could not be read: a registry entry without a runtime, a chats
 * directory that cannot be listed, a sidecar or transcript that cannot be
 * read, or a live session list that cannot be fetched. `partial` therefore
 * means an I/O failure, never "more sessions than one page". Bindings the
 * bridge holds in memory but that have not reached a sidecar yet (the window
 * between the bridge update and the sidecar write, or a failed write) are
 * merged in from the live session list.
 *
 * 日本語
 * プロセス全体（process-global）を対象とする読み取り専用の逆引き: セッションを提供できる
 * 全ワークスペースにわたり、PR サイドカーを持つすべてのアクティブなセッションを返す。
 * チャネルワーカーはこれを使い、GitHub イベントをチャネル所有のセッションではなく、
 * その PR を追跡しているセッションへルーティングする。所有権の分類は
 * `POST /sessions/backfill-prs` と同じ。
 *
 * スキャンはアクティビティ順のセッション一覧をページングする代わりに、
 * `<chatsDir>/<sessionId>.pr.json` サイドカーを直接読む——ワークスペースごとに
 * `readdir` を 1 回、PR 更新タイマーと同じ列挙方法である。ディレクトリ一覧は
 * スナップショットなので、何かが読めなかった場合を除き答えは完全である。読めない
 * ケースとは: ランタイムを持たないレジストリエントリ、一覧できない chats ディレクトリ、
 * 読めないサイドカーまたはトランスクリプト、取得できない生存中のセッション一覧。
 * したがって `partial` は I/O 失敗を意味し、「1 ページに収まらないほどセッションがある」
 * という意味には決してならない。ブリッジがメモリ上に保持しているがまだサイドカーに
 * 書き込まれていないバインディング（ブリッジ更新からサイドカー書き込みまでの隙間、
 * または書き込み失敗）は、生存中のセッション一覧からマージされる。
 *
 * 【補足】このファイルの役割: `GET /sessions/pr-bindings` ルートの登録と、その中核である
 * scanWorkspaceBindings() の実装。「どのセッションがどの PR に紐づいているか」を返す。
 * 呼び出し元: ../server.ts の registerSessionPrBindingsRoutes() 呼び出し、
 * ../../commands/channel/daemon-worker.ts（REST で /sessions/pr-bindings をポーリング）、
 * scanWorkspaceBindings() は ../server/session-pr-refresh.ts、../server/pr-watch-deps.ts、
 * ../server/pr-watch-observation.ts からプロセス内で直接呼ばれる。
 * 監視（watching）判定は ./session-pr-watches.ts に委譲している。
 */

// 【補足】1 つの PR バインディング（応答の 1 要素）。`state?:` の `?` は省略可能
// プロパティ（Java の Optional に近いが、未設定時はプロパティ自体が存在しない）。
// `'open' | 'merged' | 'closed'` は文字列リテラルのユニオン型で、Java の enum 相当。
export interface SessionPrBindingEntry {
  number: number;
  url: string;
  state?: 'open' | 'merged' | 'closed';
  role?: 'review' | 'verify' | 'fix';
  /**
   * Whether the session holds an active watch on this PR, derived at scan
   * time. Absent when watch detection failed for the workspace (fail-open:
   * the channel treats unknown as eligible).
   *
   * 日本語
   * このセッションがこの PR を有効に監視しているか。スキャン時に導出される。
   * ワークスペースの監視検出に失敗した場合は存在しない（フェイルオープン:
   * チャネルは「不明」を配信対象として扱う）。
   */
  watching?: boolean;
}

// 【補足】セッション 1 件分の行。`prs` が空配列の行は「スキャン済みでバインディングなし」
// を表すトゥームストーン（tombstone、削除済みの印）として意味を持つ（後述）。
export interface SessionPrBindingSummary {
  sessionId: string;
  workspaceCwd: string;
  sourceType?: string;
  updatedAt?: string;
  prs: SessionPrBindingEntry[];
}

export interface SessionPrBindingsRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  sendBridgeError: SendBridgeError;
}

// 【補足】Date.parse で解釈できるタイムスタンプ文字列だけを通し、それ以外は undefined。
function validTimestamp(value: string | undefined): string | undefined {
  return value !== undefined && !Number.isNaN(Date.parse(value))
    ? value
    : undefined;
}

// 【補足】サイドカー/ブリッジの PR レコードを、応答に載せるフィールドだけに射影（projection）する。
// `...(cond ? { state } : {})` は「値があるときだけプロパティを付ける」TypeScript/JS の
// 定番イディオム（スプレッド構文）。undefined のプロパティを JSON に残さないため。
function projectPrs(
  prs: ReadonlyArray<{
    number: number;
    url: string;
    state?: 'open' | 'merged' | 'closed';
    role?: 'review' | 'verify' | 'fix';
  }>,
): SessionPrBindingEntry[] {
  return prs.map((pr) => ({
    number: pr.number,
    url: pr.url,
    ...(pr.state !== undefined ? { state: pr.state } : {}),
    ...(pr.role !== undefined ? { role: pr.role } : {}),
  }));
}

// 【補足】セッションの帰属（attribution）判定結果。`kind` で区別する判別共用体。
// ok のときだけ sourceType（セッションの発生源）と updatedAt（最終アクティビティ）を持つ。
type Attribution =
  | { kind: 'ok'; sourceType?: string; updatedAt?: string }
  /** Machine-owned task session: never a delivery target. （機械所有のタスクセッション: 配信先には決してならない） */
  | { kind: 'hidden' }
  /** The transcript is archived; the active sidecar is a leftover. （トランスクリプトはアーカイブ済みで、アクティブ側のサイドカーは残骸） */
  | { kind: 'archived' }
  /** The transcript exists but could not be read: attribution unknown. （トランスクリプトはあるが読めない: 帰属は不明） */
  | { kind: 'unreadable' };

/**
 * Attribution comes from the persisted record, refined by the live session
 * when there is one. A session with neither has a binding written before
 * its first transcript flush (kept, unattributed) unless the transcript is
 * present but unreadable, or lives in the archive.
 *
 * 日本語
 * 帰属情報は永続化されたレコードから得て、生存中のセッションがあればそれで補正する。
 * どちらも無いセッションは、最初のトランスクリプト書き出し（flush）より前に
 * バインディングが書かれたもの（保持し、帰属なしとする）。ただしトランスクリプトが
 * 存在するのに読めない場合や、アーカイブ側にある場合は除く。
 *
 * 【補足】判定順:
 *  1. sourceType が隠しカタログ由来（エージェントのタスクセッション等）→ hidden。
 *  2. 永続レコードが無い場合、`<sessionId>.jsonl` を stat して、中身があるのに
 *     レコードが無い → unreadable、ファイルも生存セッションも無くアーカイブにある → archived。
 *  3. それ以外は ok とし、生存/永続の新しい方のタイムスタンプを updatedAt にする。
 */
async function resolveAttribution(
  sessionService: SessionService,
  sessionId: string,
  prPath: string,
  liveSummary: BridgeSessionSummary | undefined,
): Promise<Attribution> {
  const item = await sessionService.getSessionListItem(sessionId, 'active');
  // Ownership first, from whichever record states it: a machine-owned
  // session is skipped before any read that could fail and degrade the
  // answer on its behalf.
  //
  // 日本語
  // まず所有権を、それを示しているどちらかのレコードから判定する: 機械所有の
  // セッションは、失敗して答えを（そのセッションのせいで）劣化させうる読み取りを
  // 行う前にスキップする。
  const sourceType = item?.sourceType ?? liveSummary?.sourceType;
  if (isHiddenCatalogSource(sourceType)) return { kind: 'hidden' };
  if (item === undefined) {
    let stats: Awaited<ReturnType<typeof stat>> | undefined;
    try {
      stats = await stat(join(dirname(prPath), `${sessionId}.jsonl`));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    // getSessionListItem swallows read errors into "no records"; a
    // non-empty (or non-file) transcript that produced none is unreadable,
    // live or not. An absent transcript is a binding before the first
    // flush (kept), unless the session is archived.
    //
    // 日本語
    // getSessionListItem は読み取りエラーを「レコードなし」として握りつぶす。
    // 空でない（またはファイルでない）トランスクリプトがレコードを 1 件も生まなかったなら、
    // 生存中かどうかに関係なく「読めない」とみなす。トランスクリプトが存在しないなら、
    // 最初の flush 前のバインディング（保持する）。ただしセッションがアーカイブ済みなら除く。
    // 【補足】ENOENT（ファイルなし）以外の stat エラーは上で再 throw され、
    // 呼び出し側（scanWorkspaceBindings の catch）で失敗として数えられる。
    if (stats !== undefined && (!stats.isFile() || stats.size > 0)) {
      return { kind: 'unreadable' };
    }
    if (
      stats === undefined &&
      liveSummary === undefined &&
      (await sessionService.getSessionListItem(sessionId, 'archived')) !==
        undefined
    ) {
      return { kind: 'archived' };
    }
  }
  // The shared recency rule: the later valid value wins, an unparseable live
  // value never displaces the persisted one, and the comparison is
  // chronological, not lexicographic. The live createdAt stands in for
  // activity only when there is no persisted record (a binding before the
  // first transcript flush): the bridge stamps a fresh createdAt on restore
  // too, so for a persisted session it would turn a mere restore into
  // activity and hand the PR's events to an idle follower.
  //
  // 日本語
  // 共通の「新しさ」ルール: 有効な値のうち新しい方が勝ち、解析できない生存側の値が
  // 永続側の値を押しのけることはなく、比較は辞書順ではなく時系列で行う。生存側の
  // createdAt をアクティビティの代わりに使うのは、永続レコードが無い場合（最初の
  // トランスクリプト flush 前のバインディング）だけ: ブリッジは復元時にも新しい createdAt を
  // 付けるため、永続化済みセッションでそれを使うと、単なる復元をアクティビティとみなし、
  // PR のイベントをアイドル状態の追跡者に渡してしまう。
  const liveActivity =
    validTimestamp(liveSummary?.updatedAt) ??
    (item === undefined ? validTimestamp(liveSummary?.createdAt) : undefined);
  const updatedAt = laterActivityTimestamp(
    liveActivity,
    item ? new Date(item.mtime).toISOString() : undefined,
  );
  return {
    kind: 'ok',
    ...(sourceType !== undefined ? { sourceType } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

/**
 * Appends one row per readable sidecar of the workspace, merges in the
 * bindings the bridge holds in memory, and returns true when anything could
 * not be read (a sidecar, a transcript, or the live session list), so the
 * caller flags the answer partial; such bindings are UNKNOWN, not absent.
 * Shared in-process by the bindings route and the daemon PR-watch refresh.
 *
 * 日本語
 * ワークスペースの読めるサイドカー 1 つにつき 1 行を `out` に追加し、ブリッジが
 * メモリ上に保持しているバインディングをマージする。何か（サイドカー、トランスクリプト、
 * 生存セッション一覧）が読めなかった場合は true を返し、呼び出し側が答えを partial と
 * マークする。そうしたバインディングは「存在しない」のではなく「不明」である。
 * バインディングルートとデーモンの PR 監視更新処理がプロセス内で共有している。
 *
 * 【補足】処理の流れ:
 *  1. 生存セッション一覧（ブリッジのメモリ上）を Map 化。失敗なら liveReadFailed。
 *  2. サイドカーを持つセッションを 1 件ずつ: 別プロジェクトの衝突を除外 → 帰属判定 →
 *     サイドカー読み取り → 行を作成（空なら tombstone）。失敗は unknown/failures に記録。
 *  3. ブリッジにしか無いバインディングをマージ（既存行への PR 追加、または新規行）。
 *  4. 監視検出（collectActivePrWatches）で各 PR に watching を付与。
 *  5. 行を out に追加し、失敗があれば 1 行だけ stderr に要約ログを出す。
 * 戻り値は「partial かどうか」で、行そのものは引数 `out` 配列に破壊的に追加される
 * （Java の出力引数パターン）。
 */
export async function scanWorkspaceBindings(
  runtime: WorkspaceRuntime,
  out: SessionPrBindingSummary[],
): Promise<boolean> {
  const sessionService = createWorkspaceRuntimeSessionService(runtime);
  const sessionIds = sessionService.listSessionIdsWithPrSidecar('active');
  // The live list is the only source for a binding that has not reached a
  // sidecar, so a failed read makes the answer incomplete.
  // 生存セッション一覧は、まだサイドカーに届いていないバインディングの唯一の情報源なので、
  // その読み取りに失敗すると答えは不完全になる。
  let live = new Map<string, BridgeSessionSummary>();
  let liveReadFailed = false;
  try {
    live = new Map(
      runtime.bridge
        .listWorkspaceSessions(runtime.workspaceCwd)
        .map((summary) => [summary.sessionId, summary]),
    );
  } catch (err) {
    liveReadFailed = true;
    process.stderr.write(
      `[serve] PR bindings scan: live session list unavailable in workspace ${runtime.workspaceCwd}, live-only bindings may be missing from this answer (partial): ${sanitizeLogText(
        err instanceof Error ? err.message : String(err),
        200,
      )}\n`,
    );
  }
  const rows = new Map<string, SessionPrBindingSummary>();
  const failures: Array<{ sessionId: string; cause: string }> = [];
  let examined = sessionIds.length;
  // Sessions whose persisted bindings are UNKNOWN this scan. The merge below
  // must not re-list them from the bridge's live subset: a listed row makes
  // the session look enumerated, and the adapter would drop the row it was
  // retaining with the persisted PR numbers.
  //
  // 日本語
  // 今回のスキャンで永続バインディングが「不明」になったセッション。下のマージ処理で
  // これらをブリッジの生存側サブセットから再掲してはならない: 行が載るとそのセッションは
  // 列挙済みに見え、アダプター（チャネル側）は永続 PR 番号で保持していた行を捨ててしまう。
  const unknown = new Set<string>();
  for (const sessionId of sessionIds) {
    try {
      // The sidecar enumeration also sees sessions of other projects whose
      // sanitized cwds collide onto this chats dir.
      // サイドカーの列挙には、サニタイズ後の cwd がこの chats ディレクトリに衝突した
      // 別プロジェクトのセッションも含まれる（それを除外する）。
      if (
        !(await sessionService.sessionPrSidecarBelongsToCurrentProject(
          sessionId,
          'active',
        ))
      ) {
        continue;
      }
      const prPath = sessionService.getPrSessionPathForArchiveState(
        sessionId,
        'active',
      );
      // Non-targets are decided before the sidecar is read, so a
      // machine-owned session's corrupt or unreadable sidecar cannot make
      // the answer partial — and an empty sidecar of such a session is no
      // tombstone.
      //
      // 日本語
      // 配信対象外かどうかはサイドカーを読む前に決める。こうすれば、機械所有セッションの
      // 壊れた/読めないサイドカーが答えを partial にすることはなく、そうしたセッションの
      // 空のサイドカーも tombstone にはならない。
      const attribution = await resolveAttribution(
        sessionService,
        sessionId,
        prPath,
        live.get(sessionId),
      );
      if (attribution.kind === 'hidden' || attribution.kind === 'archived') {
        continue;
      }
      if (attribution.kind === 'unreadable') {
        unknown.add(sessionId);
        failures.push({ sessionId, cause: 'transcript could not be read' });
        continue;
      }
      const sidecar = await readSessionPrsDetailed(prPath);
      // Absent: unbound or archived between the listing and the read.
      // absent: 一覧取得から読み取りまでの間にバインド解除またはアーカイブされた。
      if (sidecar.status === 'absent') continue;
      if (sidecar.status === 'invalid') {
        unknown.add(sessionId);
        failures.push({
          sessionId,
          cause: 'sidecar is invalid JSON or failed the shape check',
        });
        continue;
      }
      if (sidecar.prs.length === 0) {
        // Tombstone: "scanned, no bindings" (an observed unbind) must stay
        // distinguishable from "not enumerated" for callers that retain
        // state across answers. It names no delivery target, so it carries
        // no attribution.
        //
        // 日本語
        // tombstone: 状態を回答間で保持する呼び出し側のために、「スキャンした結果
        // バインディングなし」（バインド解除を観測した）を「列挙されなかった」と区別できる
        // ようにしておく必要がある。配信先を示さないので帰属情報は付けない。
        rows.set(sessionId, {
          sessionId,
          workspaceCwd: runtime.workspaceCwd,
          prs: [],
        });
        continue;
      }
      rows.set(sessionId, {
        sessionId,
        workspaceCwd: runtime.workspaceCwd,
        ...(attribution.sourceType !== undefined
          ? { sourceType: attribution.sourceType }
          : {}),
        ...(attribution.updatedAt !== undefined
          ? { updatedAt: attribution.updatedAt }
          : {}),
        prs: projectPrs(sidecar.prs),
      });
    } catch (err) {
      unknown.add(sessionId);
      failures.push({
        sessionId,
        cause: err instanceof Error ? err.message : String(err),
      });
    }
  }
  // Bindings the bridge holds but no sidecar has yet (the metadata route
  // updates the bridge before persisting the sidecar; the write can fail)
  // are still bindings: a session without a row gets one from the live
  // summary, and a non-empty row gains the PR numbers it lacks under the
  // same cap rule as the session list's merge — only while the persisted
  // list is below SESSION_PR_LIST_LIMIT, then trimmed to the newest. An
  // empty row is an observed unbind and stays a tombstone.
  //
  // 日本語
  // ブリッジは保持しているがまだサイドカーに無いバインディング（メタデータルートは
  // サイドカーを永続化する前にブリッジを更新し、その書き込みは失敗しうる）も
  // バインディングである: 行の無いセッションには生存側サマリーから行を作り、空でない行には
  // 欠けている PR 番号を、セッション一覧のマージと同じ上限ルールで追加する——永続側の
  // 一覧が SESSION_PR_LIST_LIMIT 未満の間だけ追加し、その後新しいものだけに切り詰める。
  // 空の行はバインド解除を観測したものなので tombstone のまま残す。
  for (const [sessionId, summary] of live) {
    if (unknown.has(sessionId) || !summary.prs?.length) continue;
    const row = rows.get(sessionId);
    if (row !== undefined) {
      if (row.prs.length === 0 || row.prs.length >= SESSION_PR_LIST_LIMIT) {
        continue;
      }
      // Keyed by PR number alone, like the session list's merge: the sidecar
      // writers replace an entry by number when it is re-bound to another
      // repository, so a bridge-held entry whose number the sidecar already
      // carries is either the same PR or the one that rebind replaced (the
      // bridge keeps the stale entry) — never a second binding to append.
      //
      // 日本語
      // セッション一覧のマージと同様に PR 番号だけをキーにする: サイドカーの書き込み側は、
      // 別リポジトリに再バインドされたときにエントリを番号で置き換えるので、サイドカーが
      // すでに持つ番号のブリッジ側エントリは、同じ PR か、再バインドで置き換えられた方
      // （ブリッジは古いエントリを持ち続ける）のどちらかであり、追加すべき 2 つ目の
      // バインディングでは決してない。
      const known = new Set(row.prs.map((pr) => pr.number));
      row.prs.push(
        ...projectPrs(summary.prs.filter((pr) => !known.has(pr.number))),
      );
      row.prs = row.prs.slice(-SESSION_PR_LIST_LIMIT);
      continue;
    }
    examined += 1;
    try {
      // Same attribution as a sidecar row: the persisted record decides
      // ownership first (a restored agent task session carries no
      // sourceType on its bridge entry), and an unreadable transcript makes
      // the session unknown.
      //
      // 日本語
      // サイドカー由来の行と同じ帰属判定: 永続レコードが先に所有権を決め（復元された
      // エージェントのタスクセッションは、ブリッジ側エントリに sourceType を持たない）、
      // 読めないトランスクリプトはそのセッションを不明にする。
      const attribution = await resolveAttribution(
        sessionService,
        sessionId,
        sessionService.getPrSessionPathForArchiveState(sessionId, 'active'),
        summary,
      );
      if (attribution.kind === 'hidden' || attribution.kind === 'archived') {
        continue;
      }
      if (attribution.kind === 'unreadable') {
        failures.push({ sessionId, cause: 'transcript could not be read' });
        continue;
      }
      rows.set(sessionId, {
        sessionId,
        workspaceCwd: runtime.workspaceCwd,
        ...(attribution.sourceType !== undefined
          ? { sourceType: attribution.sourceType }
          : {}),
        ...(attribution.updatedAt !== undefined
          ? { updatedAt: attribution.updatedAt }
          : {}),
        prs: projectPrs(summary.prs).slice(-SESSION_PR_LIST_LIMIT),
      });
    } catch (err) {
      failures.push({
        sessionId,
        cause: err instanceof Error ? err.message : String(err),
      });
    }
  }
  // Watch detection is a per-workspace scan of the artifacts the watch
  // flows write (autofix-pr state files, verify-pr --watch cron tasks). A
  // failure leaves `watching` absent — unknown, not false — so the channel
  // keeps delivering as before the gate existed; it does not make the
  // snapshot partial, whose retention semantics are about binding absence.
  //
  // 日本語
  // 監視検出は、監視フローが書き出す成果物（autofix-pr の状態ファイル、
  // verify-pr --watch の cron タスク）をワークスペース単位でスキャンするもの。失敗時は
  // `watching` を付けない（false ではなく不明）ので、チャネルはこのゲートが存在する前と
  // 同じく配信を続ける。また失敗してもスナップショットを partial にはしない
  // （partial の保持セマンティクスはバインディングの欠落に関するものだから）。
  // 【補足】`sessionWatches?.has(key) ?? false` は、そのセッションに監視が 1 つも無ければ
  // false（監視なしと確定）にする。`??` は null/undefined のときだけ右辺を使う演算子。
  const watches = await collectActivePrWatches(runtime.workspaceCwd);
  if (watches === undefined) {
    process.stderr.write(
      `[serve] PR bindings scan: watch detection unavailable in workspace ${runtime.workspaceCwd}, entries carry no watching flag (fail-open)\n`,
    );
  } else {
    for (const row of rows.values()) {
      const sessionWatches = watches.get(row.sessionId);
      for (const pr of row.prs) {
        const key = prWatchKey(pr.url, pr.number);
        if (key === undefined) continue;
        pr.watching = sessionWatches?.has(key) ?? false;
      }
    }
  }
  out.push(...rows.values());
  if (failures.length > 0) {
    // One line per workspace scan, not one per failing session per poll:
    // the route is polled every channel cycle.
    // ポーリングごと・失敗セッションごとに 1 行ではなく、ワークスペースのスキャンごとに 1 行だけ
    // ログを出す: このルートはチャネルのサイクルごとにポーリングされるため。
    const first = failures[0]!;
    process.stderr.write(
      `[serve] PR bindings scan: ${failures.length} of ${examined} sessions could not be read in workspace ${runtime.workspaceCwd}, answer partial (first: ${sanitizeLogText(first.sessionId, 64)}: ${sanitizeLogText(first.cause, 200)})\n`,
    );
  }
  return liveReadFailed || failures.length > 0;
}

// 【補足】`GET /sessions/pr-bindings` を Express アプリに登録する。全ワークスペース
// （listAllEntries）を順に走査し、各ワークスペースの結果を連結して
// `{ bindings, partial }` を 200 で返す。1 つのワークスペースの失敗は partial=true に
// するだけで、他のワークスペースの結果は返す（部分的成功を許す設計）。
// 呼び出し元: ../server.ts のルート登録処理。利用者: チャネルワーカー
// （../../commands/channel/daemon-worker.ts）が GitHub イベントの配信先決定に使う。
export function registerSessionPrBindingsRoutes(
  app: Application,
  deps: SessionPrBindingsRouteDeps,
): void {
  app.get('/sessions/pr-bindings', async (_req, res) => {
    const route = 'GET /sessions/pr-bindings';
    try {
      const bindings: SessionPrBindingSummary[] = [];
      let partial = false;
      for (const entry of deps.workspaceRegistry.listAllEntries()) {
        const runtime = entry.current?.runtime;
        if (!runtime) {
          // Without a runtime the workspace's session storage cannot be
          // located; its bindings are unknown, not absent. listAllEntries()
          // already excludes removed entries (legitimate absence).
          //
          // 日本語
          // ランタイムが無いとワークスペースのセッション保存先を特定できないので、その
          // バインディングは「存在しない」のではなく「不明」。listAllEntries() は
          // 削除済みエントリ（正当な不在）をすでに除外している。
          process.stderr.write(
            `[serve] PR bindings scan: workspace ${entry.workspaceCwd} has no runtime (state ${entry.state}), answer partial\n`,
          );
          partial = true;
          continue;
        }
        // Untrusted non-primary workspaces cannot create or restore
        // sessions, so they hold no deliverable binding. Primary is exempt
        // from the trust gate and still serves bound sessions, so it is
        // scanned like a trusted workspace. The entry state does not gate a
        // read-only file scan: a draining or transitioning workspace still
        // serves its sessions.
        //
        // 日本語
        // 信頼されていない非プライマリのワークスペースはセッションを作成も復元もできない
        // ので、配信可能なバインディングを持たない。プライマリは信頼ゲートの対象外で、
        // バインドされたセッションを提供し続けるので、信頼済みワークスペースと同様に
        // スキャンする。エントリの状態は読み取り専用のファイルスキャンを妨げない:
        // ドレイン中や遷移中のワークスペースもそのセッションを提供し続けているため。
        if (!runtime.trusted && !runtime.primary) continue;
        try {
          if (await scanWorkspaceBindings(runtime, bindings)) partial = true;
        } catch (err) {
          // One unreadable workspace must not hide the others' bindings.
          // 1 つのワークスペースが読めなくても、他のワークスペースのバインディングを隠してはならない。
          process.stderr.write(
            `[serve] PR bindings scan failed for workspace ${runtime.workspaceCwd}, answer partial: ${sanitizeLogText(
              err instanceof Error ? err.message : String(err),
              200,
            )}\n`,
          );
          partial = true;
        }
      }
      res.status(200).json({ bindings, partial });
    } catch (err) {
      deps.sendBridgeError(res, err, { route });
    }
  });
}
