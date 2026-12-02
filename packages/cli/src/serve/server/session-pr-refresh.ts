/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// This module must stay OUT of the serve pre-listen static closure: it
// pulls the SessionService chain (glob et al.) via the core barrel, which
// the fast-path bundle closure check forbids before listen. `run-qwen-serve`
// therefore loads it through a dynamic import(); keep every import here
// static — a dynamic import() of the barrel from inside would make the
// barrel's full namespace live and poison the shared chunk for every
// static barrel importer (ACP agent included).
//
// 日本語
// このモジュールは serve の listen 前の静的クロージャ（起動直後に静的に読み込まれる依存の範囲）に
// 含めてはならない: core のバレル（index 再エクスポート）経由で SessionService の依存チェーン
// （glob など）を引き込むが、高速起動パスのバンドルクロージャ検査は listen 前にそれを禁止している。
// そのため `run-qwen-serve` は動的 import() でこのモジュールを読み込む。ここの import はすべて静的に
// 保つこと — 内部からバレルを動的 import() すると、バレルの名前空間全体が有効化され、静的にバレルを
// import する全モジュール（ACP エージェントを含む）が共有するチャンクを汚染してしまう。
//
// 【補足】このファイルの役割: セッションにバインドされた PR（GitHub Pull Request / Aone Merge Request）の
// 状態（open/closed/merged）と、PR が閉じる Issue の情報を定期的に更新するデーモンのタイマー処理。
// - startSessionPrRefreshTimer(): serve/run-qwen-serve.ts から起動される定期タイマー（既定 5 分）。
// - refreshWorkspaceSessionPrStates(): ワークスペース単位の 1 回分の更新（巡回 = sweep）。
// - PR 状態ウォッチ（pr-watch-*.ts）が有効な場合、同じタイマーの tick 内で「観測（observation）」と
//   「配信ドレイン（drain）」も実行し、PR の状態遷移をセッションへ通知する。
// - 状態は各セッションの PR サイドカーファイル（core の readSessionPrs / updateSessionPrStates）に保存される。
import type { BoundPromptLanguage } from '@qwen-code/channel-base';
import { existsSync } from 'node:fs';
import {
  fetchGitHubPullRequestIssues,
  fetchGitHubPullRequests,
  readSessionPrs,
  updateSessionPrStates,
  type SessionPrIssue,
  type SessionPrState,
} from '@qwen-code/qwen-code-core';
import {
  AONE_MAX_MR_VIEW_CALLS_PER_RUN,
  defaultAoneMrBackend,
  isAoneDetailUrlForRepo,
  resolveAoneWorkspaceRepo,
  type AoneMrBackend,
} from './aone-mrs.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  DaemonDrainingError,
  type SessionArchiveCoordinator,
} from './session-archive.js';
import { invalidateWorkspaceSessionListCache } from './session-list.js';
import { pullRequestKey, samePullRequest } from './session-pr-url.js';
import {
  claimPrWatchOwnershipSync,
  prWatchFileKey,
  prWatchFilePath,
  readPrWatchStateSync,
  writePrWatchStateSync,
  PR_WATCH_PENDING_CAP,
  type PrTransitionType,
  type PrWatchIdentity,
} from './pr-watch-store.js';
import type { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import {
  runPrWatchObservationTick,
  type PrWatchObservationTickDeps,
  prWatchIdentityFromUrl,
  detectPrTransitions,
  normalizeWatchHost,
  type PrWatchViewFailureStreak,
} from './pr-watch-observation.js';
import {
  scanWorkspaceBindings,
  type SessionPrBindingSummary,
} from '../routes/session-pr-bindings.js';
import {
  createPrWatchDrainState,
  runPrWatchDrainTick,
  stopPrWatch,
  type PrWatchDrainDeps,
} from './pr-watch-drain.js';

// 【補足】既定の更新間隔（5 分）と、デーモン起動直後の初回実行までの遅延（60 秒、起動処理の邪魔をしないため）。
export const DEFAULT_SESSION_PR_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 60_000;

/**
 * Aggregate deadline for one workspace's capped `mr view` loop. The
 * per-call timeout bounds a single view; this bounds the loop — worst case
 * 25 sequential views x 20s would outrun the sweep interval, and the
 * timer's re-entrancy guard would then pause EVERY workspace's refresh for
 * the whole stall. Once past the deadline the loop stops starting views;
 * the remainder degrades exactly like a per-number failure and the
 * rotating window retries it on later sweeps.
 *
 * 日本語
 * 1 つのワークスペースで上限付きの `mr view` ループ全体に掛ける合計の期限。呼び出し 1 回ごとの
 * タイムアウトは個々の view を制限し、こちらはループ全体を制限する — 最悪の場合 25 回の逐次 view ×
 * 20 秒は巡回間隔を超え、タイマーの再入防止ガードによって「全ワークスペース」の更新が停滞の間ずっと
 * 止まってしまう。期限を過ぎたらループは新しい view を開始しない。残りは番号ごとの失敗と全く同じ扱いに
 * なり、回転するウィンドウが後続の巡回で再試行する。
 */
export const AONE_SWEEP_VIEW_BUDGET_MS = 60_000;

/**
 * The slice of {@link SessionArchiveCoordinator} the sweep needs: the
 * per-session shared lane that archive/delete take exclusively, so a sidecar
 * commit and an archive move of the same session never interleave.
 *
 * 日本語
 * 巡回処理が必要とする {@link SessionArchiveCoordinator} の一部: セッションごとの「共有レーン」。
 * アーカイブ／削除はこのレーンを排他的に取るため、同じセッションのサイドカー書き込みとアーカイブの
 * 移動が交互に入り混じることはない。
 * 【補足】`Pick<T, K>` は型 T からプロパティ K だけを抜き出した型を作る TypeScript のユーティリティ型。
 * テストで最小限の偽実装を渡しやすくする狙い。
 */
export type SessionPrArchiveLane = Pick<
  SessionArchiveCoordinator,
  'runSharedMany'
>;

// 【補足】refreshWorkspaceSessionPrStates() のオプション。省略可能なフィールドの多くはテスト用の差し替え口（seam）。
export interface SessionPrRefreshOptions {
  /**
   * Serialises each sidecar commit with archive/delete of the same session.
   * Omitted only by callers that own no coordinator (tests); the daemon
   * always passes the app-wide one.
   *
   * 日本語
   * 各サイドカー書き込みを、同じセッションのアーカイブ／削除と直列化する。コーディネーターを持たない
   * 呼び出し元（テスト）のみ省略する。デーモンは常にアプリ全体で共有するものを渡す。
   */
  archiveCoordinator?: SessionPrArchiveLane;
  /**
   * The a1 read backend for Aone workspaces. Tests substitute fakes; the
   * daemon uses {@link defaultAoneMrBackend}.
   *
   * 日本語
   * Aone ワークスペース用の a1（Aone CLI）読み取りバックエンド。テストでは偽物に差し替え、デーモンは
   * {@link defaultAoneMrBackend} を使う。
   */
  aoneBackend?: AoneMrBackend;
  /**
   * Start offset of the capped Aone view window into the pending set. The
   * timer advances it per workspace per sweep, so a pending set larger
   * than the cap is refreshed in consecutive windows instead of starving a
   * fixed prefix. Defaults to 0.
   *
   * 日本語
   * 未確定集合の中で、上限付き Aone view ウィンドウを開始する位置（オフセット）。タイマーが巡回ごと・
   * ワークスペースごとに進めるため、上限より大きい未確定集合でも連続するウィンドウで順に更新され、
   * 固定の先頭部分だけが更新され続けて残りが放置される（starvation）ことがない。既定は 0。
   */
  sweepStart?: number;
  /** Injectable clock for the aggregate view budget (tests substitute). （合計 view 予算の判定に使う差し替え可能な時計。テストで置き換える。） */
  now?: () => number;
  /**
   * The PR watch's storage seam. Present only when the watch is enabled, so
   * the listing records each listed PR's state in its watch file and returns
   * the keys it covered. Omitted by every other caller, which keeps the
   * refresh's own behaviour unchanged.
   *
   * 日本語
   * PR ウォッチのストレージへの差し込み口。ウォッチが有効な場合のみ存在し、一覧取得で得た各 PR の状態を
   * ウォッチファイルに記録して、対象にしたキー集合を返す。それ以外の呼び出し元は省略し、更新処理本来の
   * 振る舞いは変わらない。
   */
  prWatch?: {
    watchDir: string;
    locks: PathMutexRegistry;
    /**
     * The same set the observation gates views on. The listing write needs it
     * too: it now records transitions, and the drain delivers `pending`
     * without any host check of its own.
     *
     * 日本語
     * 観測処理が view を許可する判定に使うのと同じホスト集合。一覧由来の書き込みも状態遷移を記録するように
     * なったため必要になる。ドレインは `pending` を自前のホスト検査なしで配信してしまうため。
     */
    allowedHosts: ReadonlySet<string>;
    /**
     * The same subscription the observation filters on. The listing write is
     * the second producer of transitions, so it must filter identically —
     * otherwise an operator who did not subscribe `state_change` would still
     * receive it from a closure the listing observed first.
     *
     * 日本語
     * 観測処理がフィルタに使うのと同じ購読設定。一覧由来の書き込みは状態遷移の 2 つ目の生成元なので、
     * 同一のフィルタをかける必要がある — さもないと `state_change` を購読していない運用者でも、一覧が
     * 先に観測したクローズからその通知を受け取ってしまう。
     */
    events?: ReadonlySet<PrTransitionType>;
    /** Per-host subscription when the deprecated channel alias is in effect. （非推奨のチャンネルエイリアスが有効な場合の、ホストごとの購読イベント集合。） */
    eventsForHost?: (host: string) => ReadonlySet<PrTransitionType>;
    /** The language the listing write persists its summaries in. （一覧由来の書き込みで要約文を保存する言語。） */
    language?: BoundPromptLanguage;
    log?: (message: string) => void;
  };
}

/**
 * `QWEN_SESSION_PR_REFRESH_MINUTES`: refresh interval in minutes; `0`
 * disables the sweep. Missing, blank, invalid, sub-minute, and
 * timer-overflowing values fall back to the default.
 *
 * 日本語
 * `QWEN_SESSION_PR_REFRESH_MINUTES`: 更新間隔（分）。`0` で巡回を無効化する。未設定・空白・不正値・
 * 1 分未満・タイマーの上限を超える値は既定値に戻す。
 * 【補足】戻り値はミリ秒、無効化時は undefined。
 */
export function resolveSessionPrRefreshIntervalMs(
  env: Readonly<Record<string, string | undefined>>,
): number | undefined {
  const raw = env['QWEN_SESSION_PR_REFRESH_MINUTES'];
  // Blank means "unset" in templated env files; Number('') is 0 and would
  // silently disable the sweep.
  //
  // 日本語
  // テンプレート化された env ファイルでは空白は「未設定」を意味する。Number('') は 0 になり、
  // 黙って巡回を無効化してしまうため、ここで既定値扱いにする。
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_SESSION_PR_REFRESH_INTERVAL_MS;
  }
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes < 0) {
    return DEFAULT_SESSION_PR_REFRESH_INTERVAL_MS;
  }
  if (minutes === 0) return undefined;
  // Sub-minute values degenerate into a near-continuous sweep, and once the
  // converted ms exceeds setInterval's 32-bit max Node clamps the delay to
  // 1 ms — turning a "longer" interval into a hot loop.
  //
  // 日本語
  // 1 分未満の値はほぼ連続した巡回になってしまう。また ms に換算した値が setInterval の 32 ビット上限を
  // 超えると Node は遅延を 1 ms に切り詰めるため、「より長い」間隔のつもりが高速ループになってしまう。
  if (minutes < 1) return DEFAULT_SESSION_PR_REFRESH_INTERVAL_MS;
  const ms = minutes * 60_000;
  return ms <= 2 ** 31 - 1 ? ms : DEFAULT_SESSION_PR_REFRESH_INTERVAL_MS;
}

// 【補足】1 回の巡回結果。タイマー側はここから Aone のオフセットや一覧取得済みキーを次回へ引き継ぐ。
export interface SessionPrRefreshResult {
  /** Sidecars read (sessions with at least one binding). （読み込んだサイドカー数＝PR バインドを 1 件以上持つセッション数。） */
  scanned: number;
  /** Bindings whose state or issue snapshot was rewritten. （状態または Issue スナップショットが書き換えられたバインド数。） */
  updated: number;
  /**
   * Aone only: how many unique numbers the view loop actually started this
   * sweep. The timer advances the rotating window by THIS, not the fixed
   * cap — when the aggregate budget truncates the sweep, the next window
   * must pick up where this one stopped, or the truncated tail falls in the
   * gap between consecutive windows and is never revisited. Absent on the
   * GitHub path.
   *
   * 日本語
   * Aone のみ: 今回の巡回で view ループが実際に開始した一意な番号の数。タイマーは固定の上限値ではなく
   * 「この値」だけ回転ウィンドウを進める — 合計予算で巡回が途中打ち切りになった場合、次のウィンドウは
   * 止まった所から再開しなければならない。さもないと打ち切られた末尾が連続するウィンドウの隙間に落ち、
   * 二度と再訪されない。GitHub 経路では存在しない。
   */
  aoneConsumed?: number;
  /**
   * PR keys the slim listing returned this sweep. The timer carries them into
   * the next tick's observation so a closed PR the listing covered leaves the
   * view rotation, while a closed PR outside the listing stays to catch a
   * reopen. Absent on the Aone path and when the listing did not run or failed.
   *
   * 日本語
   * 今回の巡回で簡易一覧（slim listing）が返した PR キー。タイマーはこれを次の tick の観測処理へ渡し、
   * 一覧がカバーしたクローズ済み PR は view の巡回対象から外す一方、一覧の範囲外のクローズ済み PR は
   * 再オープンを捉えるため対象に残す。Aone 経路や、一覧が実行されなかった／失敗した場合は存在しない。
   */
  listedKeys?: ReadonlySet<string>;
}

/**
 * Records what the slim listing already observed, and returns the keys it
 * covered. The listing is an observation of every PR it returns, so its state
 * is recorded without spending a `gh pr view`; the returned keys are what lets
 * the observation drop a closed PR from the view rotation while keeping one the
 * listing did not cover. Only PRs with an active binding get a file — the keys
 * still cover the whole listing.
 *
 * Writes only while this daemon holds the owner record — a non-owner records
 * nothing, exactly as it views nothing — and each write takes the same per-PR
 * lock the observation uses, so a listing write and a view write of one PR
 * cannot interleave. A PR whose file cannot be read is skipped rather than
 * overwritten: the same fail-closed rule the observation applies before it
 * spends a view.
 *
 * 日本語
 * 簡易一覧が既に観測した内容を記録し、カバーしたキー集合を返す。一覧は返した各 PR の観測そのもので
 * あるため、`gh pr view` を消費せずに状態を記録できる。返したキー集合によって、観測処理は一覧が
 * カバーしたクローズ済み PR を view の巡回から外し、カバーしていないものは残せる。ファイルを作るのは
 * 有効なバインドを持つ PR だけ — ただしキーは一覧全体をカバーする。
 *
 * このデーモンがオーナーレコードを保持している間だけ書き込む — 非オーナーは何も view しないのと同様に
 * 何も記録しない。各書き込みは観測処理と同じ PR ごとのロックを取るため、一覧由来の書き込みと view 由来の
 * 書き込みが同じ PR で交錯することはない。読めないファイルの PR は上書きせずスキップする: 観測処理が
 * view を消費する前に適用するのと同じ「安全側に倒す（fail-closed）」規則である。
 */
async function recordListedPrStates(
  listed: ReadonlyArray<{
    number: number;
    state: 'open' | 'closed' | 'merged' | 'draft';
    url: string;
  }>,
  prWatch: NonNullable<SessionPrRefreshOptions['prWatch']>,
  boundKeys: ReadonlySet<string>,
  assertGenerationOpen: () => void,
  now: () => number,
): Promise<Set<string>> {
  const keys = new Set<string>();
  const rows: Array<{
    identity: PrWatchIdentity;
    state: 'open' | 'merged' | 'closed';
    events?: ReadonlySet<PrTransitionType>;
  }> = [];
  for (const pr of listed) {
    const identity = prWatchIdentityFromUrl(pr.url);
    if (!identity) continue;
    const key = prWatchFileKey(identity);
    keys.add(key);
    // Only bound PRs get a watch file. The drain deletes unbound ones on a
    // complete scan, so writing them would create and delete the same files
    // every tick — and log a deletion for each.
    //
    // 日本語
    // バインドされた PR にのみウォッチファイルを作る。ドレインは完全な走査の際にバインドのないファイルを
    // 削除するため、それらを書くと毎 tick 同じファイルを作っては消し、そのたびに削除ログが出てしまう。
    if (!boundKeys.has(key)) continue;
    // The observation refuses to view a non-allowed host, and the drain
    // delivers `pending` with no host check of its own — so writing a
    // transition for one would deliver an event the watch may not observe.
    //
    // 日本語
    // 観測処理は許可されていないホストを view しないが、ドレインは自前のホスト検査なしで `pending` を
    // 配信する — そのため、そのホストの遷移を書けば、ウォッチが観測してはならないイベントを配信してしまう。
    if (!prWatch.allowedHosts.has(normalizeWatchHost(identity.host))) continue;
    const events =
      prWatch.eventsForHost?.(normalizeWatchHost(identity.host)) ??
      prWatch.events;
    // Under the alias, a host no channel covers subscribes nothing: record
    // no baseline at all rather than advancing one for an unwatched PR.
    //
    // 日本語
    // エイリアス使用時、どのチャンネルもカバーしないホストは何も購読しない: 監視していない PR の
    // 基準値（baseline）を進めるのではなく、基準値自体を記録しない。
    if (events !== undefined && events.size === 0) continue;
    // The watch snapshot has no 'draft' variant — a draft is still open.
    // ウォッチのスナップショットには 'draft' がない — ドラフトも open として扱う。
    const state = pr.state === 'draft' ? 'open' : pr.state;
    rows.push({ identity, state, events });
  }
  if (rows.length === 0) return keys;
  const log = prWatch.log ?? (() => {});
  if (claimPrWatchOwnershipSync(prWatch.watchDir, log).kind === 'blocked') {
    return keys;
  }
  // This advances the same baseline the observation's slow-view guard reads.
  // Safe because the listing runs after the observation within a tick and
  // ticks never overlap, so it is always the newer observation of the two.
  //
  // 日本語
  // これは観測処理の「遅い view ガード」が読むのと同じ基準値を進める。tick 内で一覧は観測の後に走り、
  // tick 同士は重ならないので、常に二者のうち新しい方の観測になるため安全である。
  const observedAt = new Date(now()).toISOString();
  for (const { identity, state, events } of rows) {
    try {
      assertGenerationOpen();
      // This ladder mirrors the one in observeWorkspacePrBindings, which owns
      // the protocol: lock on the watch FILE PATH (not the logical key — that
      // would take a different mutex entry and serialize with nothing), read,
      // skip on a read error, log an invalid file, detect, log a pending
      // overflow, write. Keep those steps in sync with it. The final write
      // deliberately differs: the view path persists the detector's whole
      // state, while a listing is a partial observation and must carry the
      // fields it cannot see (title, headSha, checks) forward from the file.
      //
      // 日本語
      // この一連の手順は observeWorkspacePrBindings（プロトコルの持ち主）と同じ形にしている: ウォッチ
      // ファイルのパスでロックし（論理キーではない — それだと別の mutex エントリになり何とも直列化されない）、
      // 読み、読み取りエラーならスキップ、不正ファイルはログ、遷移を検出、pending の溢れをログ、書き込み。
      // これらの手順は同期させておくこと。最後の書き込みだけは意図的に異なる: view 経路は検出器の状態全体を
      // 保存するが、一覧は部分的な観測なので、見えないフィールド（title, headSha, checks）はファイルから
      // 引き継がなければならない。
      await prWatch.locks.runExclusive(
        prWatchFilePath(prWatch.watchDir, identity),
        async () => {
          const existing = readPrWatchStateSync(prWatch.watchDir, identity);
          if (existing.kind === 'error') {
            log(
              `PR watch: read error for ${existing.filePath}; listing write skipped: ${String(existing.error)}`,
            );
            return;
          }
          if (existing.kind === 'invalid') {
            // Same reason the observation logs it: a lost baseline must stay
            // distinguishable from a PR that simply had no transitions.
            //
            // 日本語
            // 観測処理がログを出すのと同じ理由: 基準値の喪失は、単に遷移がなかった PR と区別できなければならない。
            log(
              `PR watch: invalid watch file ${existing.filePath}; listing write re-initialising it`,
            );
          }
          const base =
            existing.kind === 'state' ? existing.state : { pr: identity };
          // The listing is an observation too. When it is the first to see a
          // baselined PR leave open, it must fire the state_change the view
          // would have fired: the write below makes the observation skip that
          // view, and the view is the only other producer of transitions, so
          // without this the closure is recorded as a fait accompli and never
          // delivered. Reuse the detector so the two producers cannot drift.
          // Carrying the previous head/checks forward is what keeps it to
          // state_change alone — no head_change, ci_failure or merge_conflict.
          // A file with no headSha is not baselined and initialises silently,
          // exactly as it does on the view path.
          //
          // 日本語
          // 一覧も観測の一つである。基準値のある PR が open でなくなったことを一覧が最初に見た場合、view が
          // 出したはずの state_change を一覧が発火しなければならない: 下の書き込みにより観測処理はその view を
          // スキップし、view は遷移のもう一つの唯一の生成元なので、これが無いとクローズが既成事実として記録される
          // だけで通知が配信されない。2 つの生成元がずれないよう検出器を再利用する。以前の head/checks を引き継ぐ
          // ことで state_change のみに限定される — head_change、ci_failure、merge_conflict は出ない。headSha を
          // 持たないファイルは基準値がないものとして、view 経路と同様に通知なしで初期化される。
          const detection =
            base.headSha !== undefined
              ? detectPrTransitions(
                  identity,
                  base,
                  {
                    state,
                    headSha: base.headSha,
                    checks: base.checks ?? 'none',
                  },
                  observedAt,
                  events,
                  prWatch.language,
                )
              : undefined;
          // Same diagnostic the view path emits: an evicted entry is a lost
          // notification, and without this an operator cannot tell it apart
          // from a transition that never happened.
          //
          // 日本語
          // view 経路と同じ診断ログ: 追い出されたエントリは失われた通知であり、これが無いと運用者は
          // 遷移が起きなかった場合と区別できない。
          if (
            detection &&
            (base.pending?.length ?? 0) + detection.transitions.length >
              PR_WATCH_PENDING_CAP
          ) {
            log(
              `PR watch: pending overflow for ${identity.repo}#${identity.number}; dropping the oldest entries (cap ${PR_WATCH_PENDING_CAP})`,
            );
          }
          writePrWatchStateSync(prWatch.watchDir, identity, {
            ...base,
            state,
            observedAt,
            ...(detection?.state.pending !== undefined
              ? { pending: detection.state.pending }
              : {}),
          });
        },
      );
    } catch (error) {
      log(
        `PR watch: listing write failed for ${identity.repo}#${identity.number}: ${String(error)}`,
      );
    }
  }
  return keys;
}

/**
 * Refreshes the persisted `state` snapshot of one workspace's PR bindings,
 * and on GitHub the `issues` snapshot (the closing references) too. Only
 * merged is terminal (closed PRs can reopen), so workspaces whose bindings
 * are all merged — with an issue snapshot in place — cost no platform call
 * at all. GitHub workspaces pay one slim `gh pr list --state all` per sweep
 * for states plus one by-number GraphQL lookup for the closing issues
 * (which can change while the PR is open, and which legacy bindings lack);
 * Aone workspaces pay one `a1 repo mr view` per unique pending number (list
 * output carries no state+URL pair, and closed MRs are not listable — a
 * reopen reappears as opened and self-heals). Rewritten in place (order and
 * createdAt preserved).
 *
 * 日本語
 * 1 つのワークスペースの PR バインドについて、保存済みの `state` スナップショットを更新し、GitHub では
 * `issues` スナップショット（PR がクローズする Issue への参照）も更新する。終端状態は merged のみ
 * （closed は再オープンし得る）なので、全バインドが merged で Issue スナップショットもあるワークスペースは
 * プラットフォーム呼び出しを一切行わない。GitHub ワークスペースは巡回ごとに状態取得用の簡易な
 * `gh pr list --state all` を 1 回と、クローズ Issue 取得用の番号指定 GraphQL 検索を 1 回行う（Issue 参照は
 * PR が open の間に変わり得るし、古いバインドは持っていない）。Aone ワークスペースは未確定の一意な番号ごとに
 * `a1 repo mr view` を 1 回行う（一覧出力には状態と URL の組が含まれず、クローズ済み MR は一覧できない —
 * 再オープンは opened として再出現し自然に回復する）。ファイルはその場で書き換える（順序と createdAt は保持）。
 *
 * 【補足】処理の流れ:
 * 1. active / archived の両方のセッションから PR サイドカーを列挙し、未確定（merged 以外）や Issue 未取得の
 *    バインドを pendingNumbers に集める。
 * 2. Aone なら番号ごとに view、GitHub なら一覧 + Issue 検索で numberToFetch（番号 → 最新状態）を作る。
 * 3. セッションごとに該当する状態をまとめ、アーカイブの共有レーン内でサイドカーを更新する。
 * 4. 1 件でも更新があればセッション一覧キャッシュを無効化し、カタログ変更をブリッジへ通知する。
 */
export async function refreshWorkspaceSessionPrStates(
  runtime: WorkspaceRuntime,
  fetchPullRequests: typeof fetchGitHubPullRequests = fetchGitHubPullRequests,
  options: SessionPrRefreshOptions = {},
): Promise<SessionPrRefreshResult> {
  // The runtime was snapshotted from the registry before this sweep awaited
  // anything; a trust/env replacement or removal closes its generation
  // guard while the sweep is in flight, and a retired generation must not
  // run `gh` with its stale env, commit sidecars, or notify its obsolete
  // bridge — the same guard every REST/ACP binding writer asserts.
  //
  // 日本語
  // ランタイムはこの巡回が何かを await する前にレジストリから取得したスナップショットである。巡回の実行中に
  // 信頼設定／環境の差し替えや削除が起きると世代ガード（generation guard）が閉じる。退役した世代は、古い
  // 環境変数で `gh` を実行したり、サイドカーを書き込んだり、廃止済みのブリッジに通知したりしてはならない —
  // REST/ACP のあらゆるバインド書き込み処理が検査しているのと同じガードである。
  const assertGenerationOpen = (): void =>
    runtime.generationGuard?.assertOpen();
  const sessionService = createWorkspaceRuntimeSessionService(runtime);
  const pendingNumbers: Array<{
    sessionId: string;
    prPath: string;
    numbers: number[];
    /** Every stored URL per pending number — the Aone refreshability filter. （未確定の PR 番号ごとに保存されている全 URL。Aone で更新可能かの判定に使う。） */
    urls: Map<number, string[]>;
    /** GitHub only: bindings whose issue snapshot is refreshed this sweep. （GitHub のみ: 今回の巡回で Issue スナップショットを更新するバインド。） */
    issueEntries: Array<{ number: number; url: string; merged: boolean }>;
  }> = [];
  let scanned = 0;
  for (const archiveState of ['active', 'archived'] as const) {
    // Sidecar-driven, not transcript-driven: a binding persisted before the
    // session's first flush has no transcript yet, and its state must not
    // stay frozen at bind time.
    //
    // 日本語
    // トランスクリプトではなくサイドカーを起点に列挙する: セッションの初回フラッシュ前に保存されたバインドには
    // まだトランスクリプトがなく、その状態がバインド時点で固まったままになってはならないため。
    for (const sessionId of sessionService.listSessionIdsWithPrSidecar(
      archiveState,
    )) {
      // The sidecar enumeration (unlike listSessions) sees foreign sessions
      // whose sanitized cwds collide onto this chats dir — never rewrite
      // another project's bindings.
      //
      // 日本語
      // サイドカーの列挙は（listSessions と異なり）、サニタイズ後の cwd が衝突して同じ chats ディレクトリに
      // 入った他プロジェクトのセッションも拾ってしまう — 他プロジェクトのバインドは決して書き換えない。
      if (
        !(await sessionService.sessionPrSidecarBelongsToCurrentProject(
          sessionId,
          archiveState,
        ))
      ) {
        continue;
      }
      const prPath = sessionService.getPrSessionPathForArchiveState(
        sessionId,
        archiveState,
      );
      let prs: Awaited<ReturnType<typeof readSessionPrs>>;
      try {
        prs = await readSessionPrs(prPath);
      } catch {
        continue;
      }
      if (!prs) continue;
      scanned += 1;
      const pending = prs.filter(
        // Only merged is terminal: closed PRs can be reopened, so they
        // keep participating in the sweep.
        //
        // 日本語
        // 終端状態は merged のみ: closed の PR は再オープンし得るので、巡回の対象に残る。
        (p) => p.state !== 'merged',
      );
      // Closing references change while a PR is open; a merged binding
      // still needs one lookup when it predates the issue snapshot.
      //
      // 日本語
      // クローズ Issue の参照は PR が open の間に変わる。merged のバインドでも、Issue スナップショット導入前の
      // ものは 1 回だけ検索が必要。
      const issueEntries = prs
        .filter((p) => p.state !== 'merged' || p.issues === undefined)
        .map(({ number, url, state }) => ({
          number,
          url,
          merged: state === 'merged',
        }));
      if (pending.length > 0 || issueEntries.length > 0) {
        const urls = new Map<number, string[]>();
        for (const entry of pending) {
          const known = urls.get(entry.number);
          if (known) known.push(entry.url);
          else urls.set(entry.number, [entry.url]);
        }
        pendingNumbers.push({
          sessionId,
          prPath,
          numbers: pending.map((p) => p.number),
          urls,
          issueEntries,
        });
      }
    }
  }
  if (pendingNumbers.length === 0) return { scanned, updated: 0 };

  assertGenerationOpen();
  // The url rides along with the snapshot: the map is keyed by number, but a
  // binding may point at another repository whose same-numbered PR must
  // never supply this workspace's state or issues.
  //
  // 日本語
  // URL もスナップショットと一緒に持ち運ぶ: マップは番号がキーだが、バインドが別リポジトリを指している
  // 場合もあり、その同じ番号の PR がこのワークスペースの状態や Issue を提供してはならないため。
  const numberToFetch = new Map<
    number,
    { state?: SessionPrState; url: string; issues?: SessionPrIssue[] }
  >();
  // Once true, a merged binding lacking a snapshot that no lookup resolved
  // gets a converging empty one, so it leaves the sweep instead of
  // re-entering the lookup forever: the lookup succeeded (the repository
  // does not know the number), it is structurally impossible (no gh, no
  // git root), or the platform has no closing references at all (Aone).
  // A transient failure never converges — the PR may well have references.
  //
  // 日本語
  // これが true になると、どの検索でも解決しなかったスナップショットのない merged バインドに空の
  // スナップショットを与えて収束させ、検索に永遠に戻ってくるのではなく巡回から外す。true になるのは、
  // 検索自体は成功した（リポジトリがその番号を知らない）、構造的に不可能（gh がない、git ルートがない）、
  // またはプラットフォームにクローズ参照の概念がない（Aone）場合。一時的な失敗では収束させない —
  // その PR には参照があるかもしれないため。
  let convergeMerged = false;
  // The repository the list query resolved, as a `host/owner/repo` key. A
  // binding outside it (another repository's same-numbered PR) can never
  // resolve here, so it stays out of the lookup — the GitHub twin of the
  // Aone refreshability filter. Unknown (no list result) fails open into
  // the lookup, whose per-alias NOT_FOUND then converges it.
  //
  // 日本語
  // 一覧クエリが解決したリポジトリの `host/owner/repo` キー。それ以外（別リポジトリの同番号 PR）のバインドは
  // ここでは決して解決できないので、検索から除外する — Aone の更新可能性フィルタの GitHub 版。不明
  // （一覧結果がない）場合は安全側ではなく検索に含める側に倒し（fail open）、エイリアスごとの NOT_FOUND に
  // よって収束させる。
  let repoKey: string | undefined;
  const isForeign = (url: string): boolean =>
    repoKey !== undefined && pullRequestKey(url)?.repo !== repoKey;
  const aoneRepo = await resolveAoneWorkspaceRepo(
    runtime.workspaceCwd,
    runtime.env.effectiveEnv,
  );
  let aoneConsumed: number | undefined;
  let listedKeys: Set<string> | undefined;
  if (aoneRepo) {
    // A number whose every stored URL misses the detailUrl shape of THIS
    // repo — a foreign manual binding, a legacy fabricated entry awaiting
    // backfill repair, another repo's same-numbered MR — can never match
    // an attested detailUrl in updateSessionPrStates; viewing it would
    // only burn a capped slot, every sweep, forever.
    //
    // 日本語
    // 保存された全 URL がこのリポジトリの detailUrl 形式に一致しない番号 — 他所の手動バインド、
    // バックフィル修復待ちの古い捏造エントリ、別リポジトリの同番号 MR — は、updateSessionPrStates で検証済み
    // detailUrl と一致し得ない。それを view しても上限付きの枠を巡回ごとに永遠に浪費するだけなので除外する。
    const refreshable = new Set<number>();
    for (const target of pendingNumbers) {
      for (const [number, urls] of target.urls) {
        if (refreshable.has(number)) continue;
        if (
          urls.some((url) =>
            isAoneDetailUrlForRepo(aoneRepo.repoPath, number, url),
          )
        ) {
          refreshable.add(number);
        }
      }
    }
    // Aone's global ids are platform-unique, so a number bound by several
    // sessions costs one mr view. The cap bounds one sweep's fan-out, and
    // the window ROTATES: the timer advances sweepStart per workspace per
    // sweep, so a refreshable set larger than the cap is fully refreshed
    // in ceil(size/cap) sweeps instead of starving a fixed prefix. A
    // per-number failure (403/404/timeout) leaves that entry at its last
    // state; the rotation retries it on a later sweep.
    //
    // 日本語
    // Aone のグローバル ID はプラットフォーム全体で一意なので、複数セッションがバインドした番号でも mr view は
    // 1 回で済む。上限は 1 回の巡回の呼び出し数を制限し、ウィンドウは「回転」する: タイマーが巡回ごと・
    // ワークスペースごとに sweepStart を進めるため、上限より大きい更新可能集合も ceil(件数/上限) 回の巡回で
    // すべて更新され、固定の先頭部分だけが処理される状態にならない。番号ごとの失敗（403/404/タイムアウト）は
    // そのエントリを最後の状態のまま残し、回転によって後の巡回で再試行される。
    // 【補足】例: 未確定 30 件・上限 25・sweepStart=25 なら、[25..29, 0..19] の順に最大 25 件を処理する。
    const backend = options.aoneBackend ?? defaultAoneMrBackend;
    const all = [
      ...new Set(pendingNumbers.flatMap((target) => target.numbers)),
    ].filter((number) => refreshable.has(number));
    const start = all.length === 0 ? 0 : (options.sweepStart ?? 0) % all.length;
    const unique = [...all.slice(start), ...all.slice(0, start)].slice(
      0,
      AONE_MAX_MR_VIEW_CALLS_PER_RUN,
    );
    const now = options.now ?? Date.now;
    const deadline = now() + AONE_SWEEP_VIEW_BUDGET_MS;
    let consumed = 0;
    for (const number of unique) {
      // Aggregate budget: stop STARTING views once spent (the view in
      // flight may still finish out its own per-call timeout); the
      // remainder degrades like a per-number failure.
      //
      // 日本語
      // 合計予算: 予算を使い切ったら新しい view を「開始」しない（実行中の view はそれ自身のタイムアウトまで
      // 続き得る）。残りは番号ごとの失敗と同様に扱われる。
      if (now() > deadline) break;
      consumed += 1;
      try {
        const view = await backend.view(aoneRepo.repoPath, number);
        numberToFetch.set(view.number, { state: view.state, url: view.url });
      } catch {
        // Skip this entry; the rotation retries it on a later sweep.
        // このエントリはスキップする。回転によって後の巡回で再試行される。
      }
    }
    // Report how far the window got: the timer advances the rotation by
    // this, so a budget-truncated sweep's tail is picked up next sweep
    // instead of falling in the gap between fixed-cap windows.
    //
    // 日本語
    // ウィンドウがどこまで進んだかを報告する: タイマーはこの値で回転を進めるので、予算で打ち切られた巡回の
    // 末尾は、固定上限のウィンドウ間の隙間に落ちずに次の巡回で拾われる。
    aoneConsumed = consumed;
    // Closing references are a GitHub notion; without this a merged Aone
    // binding would keep the workspace pending (one origin resolution per
    // sweep) forever.
    //
    // 日本語
    // クローズ Issue の参照は GitHub の概念である。これが無いと merged の Aone バインドがワークスペースを
    // 永遠に未確定のままにしてしまう（巡回ごとに origin の解決が 1 回発生する）。
    convergeMerged = true;
  } else {
    if (pendingNumbers.some((target) => target.numbers.length > 0)) {
      const result = await fetchPullRequests(
        runtime.workspaceCwd,
        runtime.env.effectiveEnv,
        { state: 'all', limit: 500, slim: true },
      );
      if (result.kind === 'ok') {
        for (const pr of result.pullRequests) {
          // The sidecar snapshot has no 'draft' variant — a draft is still
          // open.
          //
          // 日本語
          // サイドカーのスナップショットには 'draft' がない — ドラフトも open として扱う。
          numberToFetch.set(pr.number, {
            state: pr.state === 'draft' ? 'open' : pr.state,
            url: pr.url,
          });
        }
        const sample = result.pullRequests[0]?.url;
        if (sample !== undefined) repoKey = pullRequestKey(sample)?.repo;
        // Only the watch consumes these keys, so a caller without the seam
        // keeps the exact result shape it had before the watch existed.
        //
        // 日本語
        // これらのキーを使うのはウォッチだけなので、差し込み口を持たない呼び出し元は、ウォッチ導入前と全く同じ
        // 結果の形を保つ。
        if (options.prWatch) {
          // Scanned here rather than at the top of the sweep: only this branch
          // has a listing to record, so an Aone workspace or an empty pending
          // list must not pay for a session-directory scan it discards.
          // The binder set is the shared scan's own answer, not a re-derivation
          // of it: that scan excludes archived, hidden-catalog and unreadable
          // sessions, and the drain deletes a watch file it does not list.
          //
          // 日本語
          // 巡回の冒頭ではなくここで走査する: 記録すべき一覧があるのはこの分岐だけなので、Aone ワークスペースや
          // 未確定が空のリストのために、捨てるだけのセッションディレクトリ走査のコストを払うべきではない。
          // バインド元の集合は共有走査そのものの答えであり、独自に導出し直したものではない: その走査はアーカイブ済み、
          // 非表示カタログ、読めないセッションを除外し、ドレインは一覧にないウォッチファイルを削除するため。
          const watchLog = options.prWatch.log ?? (() => {});
          const bindings: SessionPrBindingSummary[] = [];
          try {
            await scanWorkspaceBindings(runtime, bindings);
          } catch (error) {
            // Unknown binders, not absent ones: write nothing rather than guess.
            // バインド元が「無い」のではなく「不明」: 推測せず何も書かない（bindings が空のまま → boundKeys も空）。
            watchLog(
              `PR watch: bindings scan failed for ${runtime.workspaceCwd}; listing write skipped: ${String(error)}`,
            );
          }
          const boundKeys = new Set<string>();
          for (const summary of bindings) {
            for (const entry of summary.prs) {
              const identity = prWatchIdentityFromUrl(entry.url);
              if (identity) boundKeys.add(prWatchFileKey(identity));
            }
          }
          listedKeys = await recordListedPrStates(
            result.pullRequests,
            options.prWatch,
            boundKeys,
            assertGenerationOpen,
            options.now ?? Date.now,
          );
        }
      }
    }
    const issueNumbers = [
      ...new Set(
        pendingNumbers.flatMap((target) =>
          target.issueEntries
            .filter((entry) => !isForeign(entry.url))
            .map((entry) => entry.number),
        ),
      ),
    ];
    if (issueNumbers.length > 0) {
      assertGenerationOpen();
      const issuesResult = await fetchGitHubPullRequestIssues(
        runtime.workspaceCwd,
        runtime.env.effectiveEnv,
        issueNumbers,
      );
      if (issuesResult.kind === 'ok') {
        convergeMerged = true;
        for (const [number, { url, issues }] of issuesResult.pullRequests) {
          // Both queries resolve the same repository, so a number present
          // in both names one PR; the state (if any) stays from the list
          // query.
          //
          // 日本語
          // 両クエリは同じリポジトリを解決するので、両方に現れる番号は同一の PR を指す。状態（あれば）は一覧
          // クエリのものを残し、issues だけを追加する。
          numberToFetch.set(number, {
            ...(numberToFetch.get(number) ?? { url }),
            issues,
          });
        }
      } else if (
        issuesResult.kind === 'cli_unavailable' ||
        issuesResult.kind === 'not_a_repo' ||
        issuesResult.kind === 'repo_unresolved'
      ) {
        convergeMerged = true;
      }
    }
  }

  let updated = 0;
  for (const target of pendingNumbers) {
    const states = new Map<
      number,
      { state?: SessionPrState; url: string; issues?: SessionPrIssue[] }
    >();
    for (const number of target.numbers) {
      const fetched = numberToFetch.get(number);
      // Only a number ABSENT from the fetched set is skipped (out of gh's
      // limit window, or beyond this a1 sweep's view cap); a present one
      // is authoritative — including an 'open' that supersedes a stale
      // 'closed' after a reopen.
      //
      // 日本語
      // 取得結果に「存在しない」番号だけをスキップする（gh の件数上限ウィンドウ外、または今回の a1 巡回の
      // view 上限外）。存在する番号は権威ある値として扱う — 再オープン後に古い 'closed' を上書きする 'open' も含む。
      if (fetched !== undefined) states.set(number, fetched);
    }
    for (const entry of target.issueEntries) {
      const fetched = numberToFetch.get(entry.number);
      if (fetched !== undefined && samePullRequest(fetched.url, entry.url)) {
        // Written under the entry's own url: the sidecar's canonical gate
        // would drop a `/files`-spelled binding's state or snapshot
        // otherwise — the state too, so a lookup outage never leaves such
        // a binding's badge stale.
        //
        // 日本語
        // エントリ自身の URL の下で書き込む: そうしないとサイドカーの正規化ゲートが `/files` 表記のバインドの
        // 状態やスナップショットを捨ててしまう — 状態も同様に書くので、検索が失敗してもそうしたバインドの
        // バッジが古いまま残ることはない。
        states.set(entry.number, { ...fetched, url: entry.url });
      } else if (entry.merged && (convergeMerged || isForeign(entry.url))) {
        // No lookup will ever snapshot this merged binding; an empty
        // snapshot (renders as none) retires it from the sweep. Open ones
        // stay pending for their state anyway.
        //
        // 日本語
        // どの検索もこの merged バインドのスナップショットを作ることはない。空のスナップショット（「なし」と
        // 表示される）を与えて巡回から退役させる。open のものはいずれにせよ状態取得のために未確定のまま残る。
        states.set(entry.number, { url: entry.url, issues: [] });
      }
    }
    if (states.size === 0) continue;
    const commit = (): Promise<number> =>
      updateSessionPrStates(target.prPath, states, {
        assertCanCommit: () => {
          assertGenerationOpen();
          // Belt and braces under the archive lane: a sidecar that vanished
          // between the queued read and this commit step (a delete that
          // took no lane) must not be resurrected by the write.
          //
          // 日本語
          // アーカイブレーンの下での念のための二重チェック: キューに入った読み取りからこの書き込みまでの間に
          // 消えたサイドカー（レーンを取らない削除による）を、書き込みで復活させてはならない。
          if (!existsSync(target.prPath)) {
            throw new Error(
              `session PR sidecar vanished during refresh: ${target.prPath}`,
            );
          }
        },
      });
    try {
      // The archive lane is what makes the existence check above sufficient:
      // archive/delete hold the session's exclusive lane across their
      // renames, so while this commit holds the shared lane neither can
      // move the transcript or sidecar out from under the atomic write.
      //
      // 日本語
      // 上の存在チェックで十分なのはアーカイブレーンのおかげである: アーカイブ／削除はリネームの間ずっと
      // そのセッションの排他レーンを保持するので、この書き込みが共有レーンを保持している間は、どちらも
      // アトミック書き込みの最中にトランスクリプトやサイドカーを移動できない。
      updated += await (options.archiveCoordinator
        ? options.archiveCoordinator.runSharedMany([target.sessionId], commit)
        : commit());
    } catch (error) {
      // A draining daemon accepts no further session maintenance — stop the
      // sweep instead of failing every remaining target one by one.
      //
      // 日本語
      // ドレイン中（終了処理中）のデーモンはこれ以上のセッション保守を受け付けない — 残りの対象を 1 件ずつ
      // 失敗させるのではなく、巡回自体を止める。
      if (error instanceof DaemonDrainingError) throw error;
      // One unwritable (or archiving) sidecar must not starve the rest of
      // the sweep; the next tick picks it up.
      //
      // 日本語
      // 書き込めない（またはアーカイブ中の）サイドカー 1 つが巡回の残りを妨げてはならない。次の tick で拾われる。
    }
  }
  if (updated > 0) {
    // Same pairing as every other binding write in this feature: the
    // sidebar refetch is catalog-version-gated and the live-state payload
    // carries no `prs`, so a silent sidecar rewrite would leave stale
    // badges until an unrelated catalog change or a reload. Never notify a
    // retired generation's bridge: its successor owns the catalog now.
    //
    // 日本語
    // この機能の他のすべてのバインド書き込みと同じ組み合わせ: サイドバーの再取得はカタログバージョンで
    // 制御され、ライブ状態のペイロードには `prs` が含まれないため、黙ってサイドカーを書き換えるだけでは
    // 無関係なカタログ変更かリロードまでバッジが古いまま残る。退役した世代のブリッジには決して通知しない:
    // 今は後継の世代がカタログを所有しているため。
    assertGenerationOpen();
    invalidateWorkspaceSessionListCache({
      runtimeBaseDir: runtime.sessionRuntimeBaseDir,
      workspaceCwd: runtime.workspaceCwd,
      archiveStates: ['active', 'archived'],
    });
    runtime.bridge.markSessionCatalogChanged();
  }
  return {
    scanned,
    updated,
    aoneConsumed,
    ...(listedKeys !== undefined ? { listedKeys } : {}),
  };
}

/**
 * Low-frequency daemon sweep that keeps bound PR states fresh. Runs off the
 * session-list polling path (its own timer), unref'd so it never keeps the
 * process alive, and the first run is delayed to stay out of boot's way.
 * Returns undefined when disabled via `QWEN_SESSION_PR_REFRESH_MINUTES=0`.
 *
 * 日本語
 * バインドされた PR の状態を新鮮に保つ低頻度のデーモン巡回。セッション一覧のポーリング経路とは別の
 * 専用タイマーで動き、unref してプロセスを生かし続けないようにし、初回実行は起動処理の邪魔にならないよう
 * 遅延させる。`QWEN_SESSION_PR_REFRESH_MINUTES=0` で無効化されている場合は undefined を返す。
 *
 * 【補足】serve/run-qwen-serve.ts から動的 import 経由で呼ばれる。戻り値:
 * - dispose(): タイマーを止める。
 * - stopWatch(): PR ウォッチを規定の順序で停止する（シャットダウン時）。
 * - drainNow(): セッション復元直後に、次の tick を待たず保留中の遷移を配信する。
 * `unref()` は Node.js のタイマーをイベントループの生存判定から外す（他に処理がなければプロセスが終了できる）。
 */
export function startSessionPrRefreshTimer(deps: {
  workspaceRegistry: WorkspaceRegistry;
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * Resolved per tick (not at start) because the daemon parks the
   * coordinator on the serve app, which is built after this timer starts.
   *
   * 日本語
   * 開始時ではなく tick ごとに解決する。デーモンはコーディネーターを serve アプリに置くが、そのアプリは
   * このタイマーの開始後に構築されるため。
   */
  getArchiveCoordinator?: () => SessionPrArchiveLane | undefined;
  /**
   * Test seam: the a1 backend handed to each sweep. The daemon omits it
   * (the sweep then uses {@link defaultAoneMrBackend}); tests substitute a
   * fake to observe the rotating view window without a live a1.
   *
   * 日本語
   * テスト用の差し込み口: 各巡回に渡す a1 バックエンド。デーモンは省略する（巡回は
   * {@link defaultAoneMrBackend} を使う）。テストは偽物を渡し、実際の a1 なしで回転ウィンドウを観察する。
   */
  aoneBackend?: AoneMrBackend;
  /**
   * Test seam: the clock handed to each sweep's aggregate-budget deadline.
   * The daemon omits it (the sweep then uses Date.now); tests substitute a
   * controllable clock to drive budget truncation at the timer level.
   *
   * 日本語
   * テスト用の差し込み口: 各巡回の合計予算の期限判定に渡す時計。デーモンは省略する（Date.now を使う）。
   * テストは制御可能な時計を渡し、タイマーレベルで予算による打ち切りを起こす。
   */
  now?: () => number;
  /**
   * Resolved per tick for the daemon PR-state watch observation. The daemon
   * parks the watch dir, lock registry, allowed hosts and the operator's
   * subscription on the serve app, and returns nothing when no event is
   * subscribed — so deps presence IS the enablement gate (master §6).
   *
   * 日本語
   * デーモンの PR 状態ウォッチ観測用に tick ごとに解決する。デーモンはウォッチディレクトリ、ロック
   * レジストリ、許可ホスト、運用者の購読設定を serve アプリに置き、購読イベントが 1 つもなければ何も
   * 返さない — つまり deps が存在すること自体が有効化のゲートである（master 設計 §6）。
   */
  getPrWatchDeps?: () => PrWatchObservationTickDeps | undefined;
  /**
   * Resolved per tick for the daemon PR-state watch delivery drain (master
   * §4/§5). The daemon parks the admission, restore, bindings-scan and
   * self-push access on the serve app. Unpopulated, the drain is inert.
   *
   * 日本語
   * デーモンの PR 状態ウォッチの配信ドレイン用に tick ごとに解決する（master §4/§5）。デーモンは受け入れ
   * （admission）、復元、バインド走査、自己プッシュへのアクセスを serve アプリに置く。未設定ならドレインは何もしない。
   */
  getPrDrainDeps?: () => PrWatchDrainDeps | undefined;
  /**
   * Test seam forcing the watch off (`false`). Absent or `true` leaves
   * enablement to deps presence, which the daemon derives from the operator's
   * subscription: an empty subscription builds no deps, so the watch stays
   * inert without a second gate that could drift from the first.
   *
   * 日本語
   * ウォッチを強制的に無効化する（`false`）テスト用の差し込み口。未指定または `true` なら有効化は deps の
   * 有無に任せる。デーモンは deps の有無を運用者の購読設定から導く: 購読が空なら deps を作らないので、
   * 最初のゲートとずれる可能性のある 2 つ目のゲートなしでウォッチは無効のままになる。
   */
  observationEnabled?: boolean;
}):
  | {
      dispose(): void;
      stopWatch(): Promise<void>;
      drainNow(workspaceCwd: string, sessionId?: string): Promise<void>;
    }
  | undefined {
  const intervalMs = resolveSessionPrRefreshIntervalMs(deps.env ?? process.env);
  if (intervalMs === undefined) return undefined;
  // Rotating Aone view-window offset per workspace: each sweep advances the
  // start by however many views the sweep actually STARTED (not the fixed
  // cap), so a pending set larger than the cap is fully refreshed over
  // consecutive sweeps, and a budget-truncated sweep's tail is picked up by
  // the next window instead of falling in the gap between fixed-cap
  // windows. Kept monotonic (not mod'd here) — the sweep reduces it modulo
  // the live set size itself, so a shrinking set never skews the rotation.
  //
  // 日本語
  // ワークスペースごとの Aone view ウィンドウの回転オフセット: 各巡回は固定の上限ではなく、実際に「開始」した
  // view の数だけ開始位置を進める。これにより上限より大きい未確定集合も連続する巡回で全て更新され、予算で
  // 打ち切られた巡回の末尾も固定上限のウィンドウ間の隙間に落ちずに次のウィンドウで拾われる。ここでは剰余を
  // 取らず単調増加のまま保持する — 巡回側が実際の集合サイズで剰余を取るので、集合が縮んでも回転が偏らない。
  const aoneSweepOffsets = new Map<string, number>();
  // Rotating GitHub view-window offset per workspace for the PR-state watch
  // observation, and a tick counter that rotates the workspace order so a
  // persistent deadline overrun starves no workspace (master design §1).
  //
  // 日本語
  // PR 状態ウォッチの観測用の、ワークスペースごとの GitHub view ウィンドウの回転オフセットと、ワークスペースの
  // 順序を回転させる tick カウンター。期限超過が続いても特定のワークスペースが処理されなくなることはない
  // （master 設計 §1）。
  const githubSweepOffsets = new Map<string, number>();
  // The observation runs before the refresh, so the keys one tick's listing
  // produced are consumed by the next tick's observation. Kept per workspace
  // for the same reason the view offsets are.
  //
  // 日本語
  // 観測は更新より前に走るので、ある tick の一覧が生成したキーは次の tick の観測で消費される。view
  // オフセットと同じ理由でワークスペースごとに保持する。
  const listedKeysByWorkspace = new Map<string, ReadonlySet<string>>();
  // Consecutive failed-view streaks, kept across ticks so a PR the daemon's
  // gh cannot read warns once after two failures and again only after a
  // successful view resets the streak.
  //
  // 日本語
  // view の連続失敗回数。tick をまたいで保持し、デーモンの gh が読めない PR については 2 回失敗した時点で
  // 1 度警告し、view が成功して連続回数がリセットされるまで再警告しない。
  const prWatchViewFailures = new Map<string, PrWatchViewFailureStreak>();
  let watchSeam: NonNullable<SessionPrRefreshOptions['prWatch']> | undefined;
  let watchTickCount = 0;
  // Retained binding rows, in-flight marks and restore slots for the delivery
  // drain, kept across ticks (master §4/§5).
  //
  // 日本語
  // 配信ドレイン用に保持するバインド行、処理中マーク、復元スロット。tick をまたいで保持する（master §4/§5）。
  const prDrainState = createPrWatchDrainState();
  // Set only once a gated path actually claimed the watch — the tick's
  // observation block or an on-demand drain — so shutdown never reads a watch
  // seam while no deps are provisioned (unprovisioned parity).
  //
  // 日本語
  // ゲート付きの経路（tick の観測ブロックまたはオンデマンドのドレイン）が実際にウォッチを確保した時点で
  // のみ設定する。これにより deps が用意されていない間は、シャットダウン時にウォッチの差し込み口を読まない
  // （未設定時と同じ振る舞いを保つ）。
  let activeWatchDir: string | undefined;
  let running = false;
  // Latched by stopWatch so an on-demand drain cannot claim the watch
  // directory after the owner record has been handed back.
  //
  // 日本語
  // stopWatch がラッチ（一度立てたら戻さないフラグ）として立てる。オーナーレコードを返却した後に、
  // オンデマンドのドレインがウォッチディレクトリを確保できないようにする。
  let stopped = false;
  // The observation holds the owner record for the whole tick, and the drain
  // state cannot see that phase, so shutdown waits on the tick itself too.
  //
  // 日本語
  // 観測処理は tick の間ずっとオーナーレコードを保持し、ドレインの状態からはその段階が見えないため、
  // シャットダウンは tick 自体の完了も待つ。
  // 【補足】tickIdle() は tick 実行中なら完了時に resolve される Promise を返す（finally で tickWaiters を全て解決）。
  const tickWaiters = new Set<() => void>();
  const tickIdle = (): Promise<void> =>
    new Promise<void>((resolve) => {
      if (!running) {
        resolve();
        return;
      }
      tickWaiters.add(resolve);
    });
  // 【補足】1 回の tick の処理。running フラグで再入を防ぎ（前回の tick が終わっていなければ今回はスキップ）、
  // 1. ウォッチ観測（有効時）→ 2. 配信ドレイン（有効時）→ 3. 信頼済みワークスペースごとの PR 状態更新
  // の順に実行する。DaemonDrainingError（デーモン終了処理中）なら即座に tick を終える。
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      // Anchor the watch deadline at the tick start (master §1).
      // ウォッチの期限は tick の開始時刻を基準にする（master §1）。
      const tickStart = (deps.now ?? Date.now)();
      // Resolved per tick, not carried: a tick whose watch deps have gone away
      // must not keep writing watch files through the previous tick's seam.
      //
      // 日本語
      // 持ち越さず tick ごとに解決する: ウォッチの deps が無くなった tick が、前回の tick の差し込み口を通して
      // ウォッチファイルを書き続けてはならない。
      watchSeam = undefined;
      const archiveCoordinator = deps.getArchiveCoordinator?.();
      const live = deps.workspaceRegistry.listAll();
      const liveCwds = new Set(live.map((r) => r.workspaceCwd));
      // Daemon PR-state watch observation (master design §1). It runs BEFORE
      // the state refresh so the observation gets the tick-start deadline
      // window even when the refresh is slow: a refresh that outruns half the
      // interval would otherwise leave the observation no time and starve
      // every workspace's views. Enablement is deps presence: the daemon
      // builds no deps when the operator subscribes no event, so this block
      // is then inert — no gh pr view, no watch-file write, no ownership
      // claim — and the refresh below is unchanged. The workspace order
      // rotates per tick so a persistent deadline overrun starves no
      // workspace; the untrusted primary is included for views only (its env
      // resolver runs no gh in the checkout).
      //
      // 日本語
      // デーモンの PR 状態ウォッチ観測（master 設計 §1）。状態更新より「前」に実行し、更新が遅くても観測が
      // tick 開始基準の期限ウィンドウを確保できるようにする: 更新が間隔の半分を超えると、そうしなければ観測の
      // 時間がなくなり全ワークスペースの view が止まってしまう。有効化は deps の有無: 運用者が何も購読していなければ
      // デーモンは deps を作らないので、このブロックは何もしない — gh pr view も、ウォッチファイルの書き込みも、
      // 所有権の確保もせず、下の更新処理も変わらない。ワークスペースの順序は tick ごとに回転し、期限超過が続いても
      // 特定のワークスペースが処理されなくなることはない。信頼されていないプライマリは view のためだけに含める
      // （その環境リゾルバーはチェックアウト内で gh を実行しない）。
      if (deps.observationEnabled !== false) {
        const watchDeps = deps.getPrWatchDeps?.();
        if (watchDeps) {
          activeWatchDir = watchDeps.watchDir;
          watchSeam = {
            watchDir: watchDeps.watchDir,
            locks: watchDeps.locks,
            allowedHosts: watchDeps.allowedHosts,
            eventsForHost: watchDeps.eventsForHost,
            ...(watchDeps.language ? { language: watchDeps.language } : {}),
            // Without this the seam's `log` is a declared-and-read field with
            // no setter, and every listing-write refusal stays silent — the
            // claim's contract is that a blocked outcome is always logged.
            //
            // 日本語
            // これが無いと差し込み口の `log` は「宣言され読まれるが設定されない」フィールドになり、一覧由来の書き込みの
            // 拒否がすべて無言になる — 所有権確保の契約では、blocked の結果は常にログに出すことになっている。
            ...(watchDeps.log ? { log: watchDeps.log } : {}),
          };
          const watchWorkspaces = live.filter((r) => r.trusted || r.primary);
          const rotation = watchTickCount % Math.max(watchWorkspaces.length, 1);
          const ordered = [
            ...watchWorkspaces.slice(rotation),
            ...watchWorkspaces.slice(0, rotation),
          ];
          watchTickCount += 1;
          try {
            await runPrWatchObservationTick(ordered, watchDeps, {
              intervalMs,
              sweepOffsets: githubSweepOffsets,
              listedKeysByWorkspace,
              viewFailures: prWatchViewFailures,
              deadline: tickStart + intervalMs / 2,
            });
          } catch (error) {
            if (error instanceof DaemonDrainingError) return;
            // A failed observation tick must not starve the state refresh,
            // but log it: every other failure path in the watch logs, and a
            // tick that throws every tick would otherwise be invisible while
            // the watch is enabled.
            //
            // 日本語
            // 観測 tick の失敗で状態更新が止まってはならないが、ログは出す: ウォッチの他の失敗経路はすべてログを出しており、
            // 毎 tick 例外を投げる状態がウォッチ有効中に見えなくなってしまうため。
            process.stderr.write(
              `[serve] PR watch observation tick failed: ${String(error)}\n`,
            );
          }
          for (const cwd of [...githubSweepOffsets.keys()]) {
            if (!liveCwds.has(cwd)) githubSweepOffsets.delete(cwd);
          }
          for (const cwd of [...listedKeysByWorkspace.keys()]) {
            if (!liveCwds.has(cwd)) listedKeysByWorkspace.delete(cwd);
          }
          // Delivery drain (master §4/§5): runs after the observation so it
          // can deliver the transitions this tick detected. Behind the same
          // deps-presence gate as the observation, so with no subscription it
          // is inert. Restores run off-tick inside the drain.
          //
          // 日本語
          // 配信ドレイン（master §4/§5）: 観測の後に実行し、この tick で検出した遷移を配信できるようにする。観測と同じ
          // deps 有無のゲートの下にあるので、購読がなければ何もしない。復元処理はドレイン内で tick の外で実行される。
          const drainDeps = deps.getPrDrainDeps?.();
          if (drainDeps) {
            // `listAll()` omits every non-active entry, so a draining or
            // transitioning workspace's bindings are unknown, not absent.
            // Tell the drain before it makes a complete-scan deletion.
            //
            // 日本語
            // `listAll()` は active でないエントリをすべて省くので、ドレイン中や遷移中のワークスペースのバインドは
            // 「無い」のではなく「不明」である。完全走査を前提とした削除を行う前に、そのことをドレインに伝える
            // （coveragePartial=true）。
            const coveragePartial = deps.workspaceRegistry
              .listAllEntries()
              .some(
                (entry) => entry.state !== 'active' || !entry.current?.runtime,
              );
            try {
              await runPrWatchDrainTick(
                ordered,
                drainDeps,
                prDrainState,
                coveragePartial,
              );
            } catch (error) {
              if (error instanceof DaemonDrainingError) return;
              process.stderr.write(
                `[serve] PR watch drain tick failed: ${String(error)}\n`,
              );
            }
          }
        }
      }
      for (const runtime of live) {
        if (!runtime.trusted) continue;
        const sweepStart = aoneSweepOffsets.get(runtime.workspaceCwd) ?? 0;
        try {
          const result = await refreshWorkspaceSessionPrStates(
            runtime,
            undefined,
            {
              archiveCoordinator,
              sweepStart,
              aoneBackend: deps.aoneBackend,
              now: deps.now,
              ...(watchSeam ? { prWatch: watchSeam } : {}),
            },
          );
          // Only trusted workspaces are refreshed, so the untrusted primary
          // never contributes keys. Its closed PRs therefore stay in the view
          // rotation — more views, never a missed reopen.
          //
          // 日本語
          // 更新するのは信頼済みワークスペースだけなので、信頼されていないプライマリがキーを提供することはない。
          // そのためそのクローズ済み PR は view の巡回に残る — view は増えるが、再オープンを見逃すことはない。
          if (result.listedKeys !== undefined) {
            listedKeysByWorkspace.set(runtime.workspaceCwd, result.listedKeys);
          } else {
            listedKeysByWorkspace.delete(runtime.workspaceCwd);
          }
          // Only the Aone path reports a consumed window — the GitHub path
          // never reads the offset, so don't write one for it.
          //
          // 日本語
          // 消費したウィンドウを報告するのは Aone 経路だけ — GitHub 経路はオフセットを読まないので書かない。
          if (result.aoneConsumed !== undefined) {
            aoneSweepOffsets.set(
              runtime.workspaceCwd,
              sweepStart + result.aoneConsumed,
            );
          }
        } catch (error) {
          // A draining daemon rejects every workspace the same way.
          // ドレイン中のデーモンはどのワークスペースも同じように拒否するので、tick を打ち切る。
          if (error instanceof DaemonDrainingError) return;
          // A single workspace's failure (including a generation retired
          // mid-sweep) must not starve the rest. Leave its offset unmoved
          // so the next tick retries the same window.
          //
          // 日本語
          // 単一ワークスペースの失敗（巡回途中で世代が退役した場合を含む）で残りが止まってはならない。オフセットは
          // 動かさず、次の tick で同じウィンドウを再試行する。
        }
      }
      // Prune offsets for workspaces no longer in the registry (removed or
      // never Aone): the daemon runs indefinitely, so an entry per
      // ever-seen cwd would grow without bound.
      //
      // 日本語
      // レジストリから消えた（削除された、または Aone でない）ワークスペースのオフセットを掃除する: デーモンは
      // 無期限に動き続けるため、一度でも見た cwd ごとにエントリを残すと際限なく増えてしまう。
      for (const cwd of [...aoneSweepOffsets.keys()]) {
        if (!liveCwds.has(cwd)) aoneSweepOffsets.delete(cwd);
      }
    } finally {
      running = false;
      for (const resolve of tickWaiters) resolve();
      tickWaiters.clear();
    }
  };
  const first = setTimeout(() => void tick(), FIRST_RUN_DELAY_MS);
  first.unref();
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
  const dispose = (): void => {
    clearTimeout(first);
    clearInterval(timer);
  };
  return {
    dispose,
    /**
     * Stop the PR watch in the order master §2 requires: stop the timer, let
     * the in-flight observation, restores and admissions settle, then release
     * the owner record. A daemon that never ran the gated block has nothing to
     * stop and reads no seam, so the off state stays inert through shutdown too.
     *
     * 日本語
     * master §2 が要求する順序で PR ウォッチを停止する: タイマーを止め、実行中の観測・復元・受け入れ処理の完了を
     * 待ち、それからオーナーレコードを解放する。ゲート付きブロックを一度も実行しなかったデーモンには止めるものが
     * なく差し込み口も読まないので、無効状態はシャットダウン中も何もしないまま保たれる。
     */
    async stopWatch(): Promise<void> {
      stopped = true;
      if (activeWatchDir === undefined) {
        dispose();
        return;
      }
      await stopPrWatch({
        state: prDrainState,
        watchDir: activeWatchDir,
        stopTimer: dispose,
        waitForTick: tickIdle,
        log: (message) => process.stderr.write(`[serve] ${message}\n`),
      });
    },
    /**
     * Deliver a just-restored session's pending transitions without waiting for
     * the next tick (design §2). Runs on this timer's own drain state: a second
     * state would not see the in-flight marks and could deliver twice.
     *
     * Coverage is declared partial on purpose. Every watched workspace the
     * registry lists is scanned, but `listAll()` omits non-active entries, so a
     * draining or transitioning workspace's bindings are unknown rather than
     * absent — a complete-looking scan would delete the watch file of a PR
     * whose only binder lives there. Partial suppresses that unbound-delete
     * branch only: the stale age-out still runs, but its window is seven days
     * while the full tick refreshes `lastBoundAt` every interval, so it cannot
     * fire for a workspace the tick still sees.
     *
     * 日本語
     * 復元直後のセッションの保留中の遷移を、次の tick を待たずに配信する（設計 §2）。このタイマー自身の
     * ドレイン状態で実行する: 別の状態を使うと処理中マークが見えず、二重配信し得るため。
     *
     * カバー範囲は意図的に「部分的」と宣言する。レジストリが列挙する監視対象ワークスペースはすべて走査するが、
     * `listAll()` は active でないエントリを省くため、ドレイン中や遷移中のワークスペースのバインドは「無い」のでは
     * なく「不明」である — 完全に見える走査は、唯一のバインド元がそこにある PR のウォッチファイルを削除してしまう。
     * 部分的宣言が抑止するのはバインドなし削除の分岐だけ: 古いエントリの期限切れ削除は動くが、その期間は 7 日で、
     * 通常の tick は毎回 `lastBoundAt` を更新するので、tick がまだ見ているワークスペースで発火することはない。
     */
    async drainNow(workspaceCwd: string, sessionId?: string): Promise<void> {
      // Same gate as the tick: enablement is deps presence, so with no
      // subscription the watch is inert and a resume must not deliver from
      // watch files a previous owner left behind.
      //
      // 日本語
      // tick と同じゲート: 有効化は deps の有無なので、購読がなければウォッチは何もせず、再開時に前のオーナーが
      // 残したウォッチファイルから配信してはならない。
      if (deps.observationEnabled === false) return;
      const drainDeps = deps.getPrDrainDeps?.();
      if (!drainDeps) return;
      const runtime = deps.workspaceRegistry
        .listAll()
        .find((candidate) => candidate.workspaceCwd === workspaceCwd);
      // Same trust filter as the tick's watch workspaces: an untrusted
      // non-primary is never observed, so it must not be drained on demand
      // either — the ledger would run git in its checkout.
      //
      // 日本語
      // tick の監視対象ワークスペースと同じ信頼フィルタ: 信頼されていない非プライマリは観測されないので、
      // オンデマンドでドレインしてもならない — 台帳（ledger）処理がそのチェックアウト内で git を実行してしまうため。
      if (!runtime || !(runtime.trusted || runtime.primary)) return;
      // This drain claims the owner record too, and the first tick is a minute
      // away, so shutdown has to learn about the claim here as well. Otherwise
      // stopWatch takes its "nothing to stop" return, never waits for the
      // restores dispatched below, and leaves a record a successor reads as
      // held by a live pid — its whole watch stays inert until this process
      // dies. No await separates the latch check from the assignment.
      //
      // 日本語
      // このドレインもオーナーレコードを確保し、最初の tick は 1 分後なので、シャットダウンはここでの確保についても
      // 知る必要がある。さもないと stopWatch は「止めるものがない」として即座に戻り、下で発行した復元を待たず、
      // 後継のデーモンが「生きている pid が保持中」と読むレコードを残してしまう — このプロセスが死ぬまで後継のウォッチ
      // 全体が動かなくなる。ラッチの確認と代入の間に await は挟まない（JavaScript はシングルスレッドなので、await が
      // なければ間に他の処理が割り込まない）。
      if (stopped) return;
      activeWatchDir = drainDeps.watchDir;
      // This session was just restored, so a Gone mark an earlier archive or
      // worktree loss left for it is stale. Without clearing it the drain keeps
      // filtering the recipient out until the rejoin horizon expires, and the
      // resume this hook exists for delivers nothing.
      //
      // 日本語
      // このセッションは復元されたばかりなので、以前のアーカイブや worktree 消失で残された Gone マークは古い。
      // これを消さないと、ドレインは再参加の猶予期間が切れるまで受信者を除外し続け、このフックが存在する目的である
      // 再開時の配信が何も行われない。
      if (sessionId !== undefined) prDrainState.gone.delete(sessionId);
      // Recipient selection and the persisted `delivered` ring are global across
      // workspaces, and coveragePartial gates only the delete/drop branches —
      // never the delivery decision. Driving this with the resumed workspace
      // alone would hide a more recent binder in another workspace, deliver to
      // a lower-priority one, and record the key as delivered, permanently
      // consuming the transition the leader is owed. So the rows must be as
      // complete as the periodic tick's, while the trust gate above still
      // decides whether this resume may drain at all.
      //
      // 日本語
      // 受信者の選択と永続化された `delivered` リングはワークスペース横断のグローバルなもので、coveragePartial が
      // 制御するのは削除／破棄の分岐だけ — 配信の判断には影響しない。再開したワークスペースだけでドレインすると、
      // 別のワークスペースにあるより新しいバインド元が見えず、優先度の低い方に配信し、そのキーを配信済みとして
      // 記録してしまい、本来のリーダーが受け取るべき遷移を永久に消費してしまう。したがって行は定期 tick と同じだけ
      // 完全でなければならず、この再開がそもそもドレインしてよいかは上の信頼ゲートが決める。
      const watched = deps.workspaceRegistry
        .listAll()
        .filter((candidate) => candidate.trusted || candidate.primary);
      await runPrWatchDrainTick(watched, drainDeps, prDrainState, true);
    },
  };
}
