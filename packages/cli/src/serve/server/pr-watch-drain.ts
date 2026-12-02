/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import {
  DEFAULT_BOUND_ROLE_GUIDANCE_BY_LANGUAGE,
  resolveBoundActionTemplate,
  renderBoundActionTemplate,
  buildBoundEventPrompt,
  type BoundActionValues,
  type BoundPromptLanguage,
} from '@qwen-code/channel-base';
import type { SessionPrBindingSummary } from '../routes/session-pr-bindings.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import { prWatchIdentityFromUrl } from './pr-watch-observation.js';
import { DaemonDrainingError } from './session-archive.js';
import {
  claimPrWatchOwnershipSync,
  deletePrWatchStateSync,
  parsePrWatchState,
  PR_WATCH_DELIVERED_CAP,
  prWatchFilePath,
  readPrWatchStateSync,
  releaseOwnedPrWatchSync,
  writePrWatchStateSync,
  type PrWatchIdentity,
  type PrWatchPendingEntry,
  type PrWatchRoleGroup,
  type PrWatchState,
  type PrTransitionType,
} from './pr-watch-store.js';

// 【補足】このファイルの役割: PR ウォッチの「ドレイン（drain: 配信）」側。観測（pr-watch-observation.ts）が
// ウォッチファイルの `pending` に積んだ遷移を、その PR に紐付いたセッションへプロンプトとして配信する。
// 呼び出し元: packages/cli/src/serve/server/session-pr-refresh.ts（定期ティックとオンデマンドの
// runPrWatchDrainTick()、シャットダウン時の stopPrWatch()）。
// 主な概念:
// - 受信者（recipient）: PR に紐付いたセッション。新しく更新された順に候補とし、先頭（leader）に配信する。
// - ロールグループ（review/verify/fix/untyped）: actions（テンプレート）がある場合はロールごとに 1 回ずつ配信。
//   無い場合は従来の「単一勝者（single winner）」に 1 回だけ配信。
// - in-flight マーク: 受付中・記録書き込み失敗の配信を覚えておき、二重配信を防ぐ（master §5）。
// - 休眠（dormant）セッションは wakeSession() で復元してから配信する（同時実行数に上限あり）。
// - 部分スキャン（partial）時は「紐付けが無い」と断定せず、ファイル削除などの否定的判断を控える。

/** Pending entries older than this are dropped with a log line (master §5). （これより古い保留エントリはログを出して破棄する：7 日） */
export const PR_WATCH_PENDING_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** The deletion horizon matches the pending age limit (master §2). （ウォッチファイル削除の猶予期間は保留エントリの寿命と同じ） */
export const PR_WATCH_UNBOUND_AGE_MS = PR_WATCH_PENDING_AGE_MS;
/** Retained rows kept across partial scans, oldest dropped first (master §4). （部分スキャンをまたいで保持する行の上限。古いものから捨てる） */
export const PR_WATCH_MAX_PARTIAL_RETAINED = 1024;
/** Dormant restores started without waiting, at most this many at once. （待たずに開始する休眠セッション復元の同時実行上限） */
export const PR_WATCH_MAX_CONCURRENT_RESTORES = 4;
/** A Gone recipient is excluded for this long before it rejoins (master §4). （Gone（恒久的に不在）の受信者を除外しておく期間：1 時間。過ぎたら再び候補に戻る） */
export const PR_WATCH_GONE_REJOIN_MS = 60 * 60 * 1000;

const ROLE_GROUPS: readonly PrWatchRoleGroup[] = [
  'review',
  'verify',
  'fix',
  'untyped',
];

// 【補足】休眠セッションを起こした結果。判別可能なユニオン型（discriminated union）で、kind で分岐する
// （Java の sealed interface + record に近い）。restored の release() は後始末（クライアント切り離し）。
export type PrWatchWakeOutcome =
  | { kind: 'restored'; release: () => Promise<void> }
  | { kind: 'gone' }
  | { kind: 'unavailable' };

// 【補足】配信先 1 件。url は紐付けに記録された PR URL（表示用に大文字小文字を保持）。
export interface PrWatchRecipient {
  sessionId: string;
  workspaceCwd: string;
  role?: 'review' | 'verify' | 'fix';
  url: string;
}

/**
 * The provenance line, per language. The summary is not here: it was rendered
 * in the detection language by the observation and is passed through.
 *
 * 日本語
 * 言語ごとの出所（provenance）行。要約はここには無い: 観測が検出時の言語でレンダリング済みで、
 * そのまま渡されるため。
 */
const DRAIN_PROVENANCE: Readonly<Record<BoundPromptLanguage, string>> = {
  en: 'Detected by the daemon PR-state watch.',
  zh: '由 daemon PR 状态监视检测。',
};

// 【補足】ドレインの依存。pr-watch-deps.ts の createPrWatchDeps() が `drain` として組み立てる。
// scanBindings: ワークスペースの紐付け一覧取得、resolveRuntime: cwd からランタイム解決、
// isSessionLive: セッションが開いているか、wakeSession: 休眠セッションの復元、
// admitPrompt: プロンプト受付（配信本体）、readPushedHeads: 自分で push した SHA の台帳。
export interface PrWatchDrainDeps {
  watchDir: string;
  locks: PathMutexRegistry;
  scanBindings: (
    runtime: WorkspaceRuntime,
  ) => Promise<{ bindings: SessionPrBindingSummary[]; partial: boolean }>;
  resolveRuntime: (workspaceCwd: string) => WorkspaceRuntime | undefined;
  isSessionLive: (runtime: WorkspaceRuntime, sessionId: string) => boolean;
  wakeSession: (
    sessionId: string,
    workspaceCwd: string,
  ) => Promise<PrWatchWakeOutcome>;
  admitPrompt: (
    runtime: WorkspaceRuntime,
    sessionId: string,
    promptText: string,
    idempotencyKey: string,
  ) => Promise<{ deduplicated: boolean }>;
  readPushedHeads: (
    recipient: PrWatchRecipient,
  ) => Promise<ReadonlySet<string> | undefined>;
  /**
   * The templates for one entry's type on its PR's host. Undefined keeps the
   * legacy single winner; a map — possibly empty — selects role-aware
   * delivery. An empty map means no role subscribed that type.
   *
   * 日本語
   * エントリの種別と PR のホストに対するテンプレート群。undefined は従来の単一勝者方式を維持し、
   * マップ（空の場合もある）はロール対応配信を選ぶ。空マップは、その種別を購読するロールが無いことを意味する。
   */
  actionsForEvent?: (
    type: PrTransitionType,
    host: string,
  ) => ReadonlyMap<string, string> | undefined;
  wakeDormant?: boolean;
  /**
   * The language of the envelope, role guidance and provenance this drain
   * composes. Absent means English. The transition summary is unaffected: it
   * was persisted in the detection language by the observation.
   *
   * 日本語
   * このドレインが組み立てる外枠（envelope）・ロールの指針（role guidance）・出所の言語。未指定は英語。
   * 遷移の要約には影響しない: 観測が検出時の言語で永続化済みのため。
   */
  language?: BoundPromptLanguage;
  now?: () => number;
  log?: (message: string) => void;
}

/**
 * The in-flight mark. `admitted` distinguishes a restore/admission still
 * running (false) from an admission whose recording write failed (true): a
 * later drain retries only the write for an admitted mark, never re-resolving
 * or re-admitting the key (master §5).
 *
 * 日本語
 * 処理中（in-flight）マーク。`admitted` は、復元や受付がまだ実行中（false）なのか、
 * 受付は済んだが記録の書き込みに失敗した（true）のかを区別する: 後のドレインは admitted なマークについては
 * 書き込みだけを再試行し、そのキーを再解決したり再受付したりはしない（master §5）。
 */
export interface PrWatchInFlightMark {
  sessionId: string;
  admitted: boolean;
  group: PrWatchRoleGroup | null;
}

// 【補足】ティックをまたいでメモリ上に保持するドレインの状態。createPrWatchDrainState() で作る。
// retained: 部分スキャン時に保持する紐付け行（sessionId → 概要）、inFlight: 配信キー → 処理中マーク、
// restoring: 復元中のセッション ID 集合。
export interface PrWatchDrainState {
  retained: Map<string, SessionPrBindingSummary>;
  inFlight: Map<string, PrWatchInFlightMark>;
  restoring: Set<string>;
  /** Recipients with a permanent Gone outcome, sessionId -> excluded-at ms. （恒久的に Gone となった受信者。sessionId → 除外した時刻（ms）） */
  gone: Map<string, number>;
  /**
   * Resolves once no tick and no restore is in flight, so a shutting-down
   * owner can release its record without a successor overlapping it. An
   * admitted mark left by a failed recording write is NOT in-flight work — it
   * is a retry the next owner performs — so it never holds this open.
   * Unbounded on purpose: the caller bounds it, since only the caller knows
   * its shutdown deadline.
   *
   * 日本語
   * 実行中のティックも復元も無くなったときに解決（resolve）される Promise を返す。これにより、
   * シャットダウン中の所有者は、後継者と重ならずに自分のレコードを解放できる。記録書き込みの失敗で
   * 残った admitted マークは処理中の作業ではない — 次の所有者が行う再試行である — ので、これを保留させることはない。
   * 意図的に期限なし: 呼び出し側が期限を設ける。シャットダウンの期限を知っているのは呼び出し側だけだから。
   */
  idle: () => Promise<void>;
}

// 【補足】ドレインの稼働状況。activeTicks は実行中ティック数、waiters は idle() の待機者の resolve 関数。
interface PrWatchDrainLiveness {
  activeTicks: number;
  waiters: Set<() => void>;
}

/** Kept out of the public state so only this module can settle it. （公開状態の外に置き、このモジュールだけが解決できるようにする） */
// 【補足】WeakMap はキー（状態オブジェクト）がどこからも参照されなくなると、エントリごと GC される Map。
// Java の WeakHashMap に相当し、状態オブジェクトに隠しフィールドを付ける用途で使っている。
const drainLiveness = new WeakMap<PrWatchDrainState, PrWatchDrainLiveness>();

function livenessOf(state: PrWatchDrainState): PrWatchDrainLiveness {
  let liveness = drainLiveness.get(state);
  if (!liveness) {
    liveness = { activeTicks: 0, waiters: new Set() };
    drainLiveness.set(state, liveness);
  }
  return liveness;
}

// 【補足】ティックも復元も無くなっていれば、idle() の待機者を全員解決する。
function settleIfIdle(state: PrWatchDrainState): void {
  const liveness = drainLiveness.get(state);
  if (!liveness || liveness.activeTicks > 0 || state.restoring.size > 0) return;
  for (const resolve of liveness.waiters) resolve();
  liveness.waiters.clear();
}

// 【補足】空のドレイン状態を作る。session-pr-refresh.ts がタイマー開始時に 1 つ作り、全ティックで共有する。
export function createPrWatchDrainState(): PrWatchDrainState {
  const state: PrWatchDrainState = {
    retained: new Map(),
    inFlight: new Map(),
    restoring: new Set(),
    gone: new Map(),
    idle: () =>
      new Promise<void>((resolve) => {
        const liveness = livenessOf(state);
        if (liveness.activeTicks === 0 && state.restoring.size === 0) {
          resolve();
          return;
        }
        liveness.waiters.add(resolve);
      }),
  };
  livenessOf(state);
  return state;
}

// 【補足】ドレイン 1 ティックの結果。claimed: 所有権を得たか、delivered: 配信数、dropped: 期限切れ破棄数、deleted: 削除したファイル数。
export interface PrWatchDrainResult {
  claimed: boolean;
  delivered: number;
  dropped: number;
  deleted: number;
}

/**
 * Default bound on the shutdown wait. This is the only thing keeping `close()`
 * finite: `closeOnce` gives app drains no deadline of their own, and its
 * `DEFAULT_CLOSE_TIMEOUT_MS` bounds the listener close, which runs concurrently
 * with the drains. Kept equal to that 5s so shutdown stays ~5s rather than
 * becoming additive — raising it silently lengthens every daemon shutdown.
 *
 * 日本語
 * シャットダウン待機の既定の上限。`close()` を有限時間で終わらせているのはこれだけ: `closeOnce` は
 * アプリのドレインに独自の期限を与えず、その `DEFAULT_CLOSE_TIMEOUT_MS` が制限するのはドレインと並行して
 * 走るリスナーのクローズ。それと同じ 5 秒にしておくことで、シャットダウンは加算されず約 5 秒に収まる —
 * これを引き上げると、daemon のシャットダウンがすべて黙って長くなる。
 */
export const PR_WATCH_SHUTDOWN_WAIT_MS = 5_000;

export interface PrWatchShutdownOptions {
  state: PrWatchDrainState;
  watchDir: string;
  /** Stops the refresh timer so no new tick can start. （リフレッシュタイマーを止め、新しいティックが始まらないようにする） */
  stopTimer: () => void;
  /**
   * Settles the refresh tick that holds the owner record. The observation
   * claims it for the whole tick but is not drain work, so `state.idle()`
   * cannot see it — releasing without this would let a successor claim and
   * deliver while this daemon is still viewing.
   *
   * 日本語
   * 所有者レコードを保持しているリフレッシュティックの完了を待つ。観測はティック全体にわたって
   * レコードを主張するがドレインの作業ではないので、`state.idle()` からは見えない — これ無しに解放すると、
   * この daemon がまだ view している間に後継者が所有権を取得して配信できてしまう。
   */
  waitForTick?: () => Promise<void>;
  timeoutMs?: number;
  log?: (message: string) => void;
}

/**
 * Stop the watch, let in-flight work settle, then release the owner record —
 * in that order, so a successor never overlaps this daemon's observation,
 * restores and admissions (master §2).
 *
 * On timeout the record is deliberately KEPT. Releasing it while a restore is
 * still admitting would let a successor claim and deliver the same transition
 * twice; leaving it is safe because the claim sweeps a record whose process is
 * provably gone, so the successor takes over once this process exits.
 *
 * 日本語
 * ウォッチを止め、処理中の作業が落ち着くのを待ち、それから所有者レコードを解放する — この順序で行うので、
 * 後継者がこの daemon の観測・復元・受付と重なることはない（master §2）。
 *
 * タイムアウトした場合、レコードは意図的に「残す」。復元がまだ受付中なのに解放すると、後継者が
 * 所有権を取って同じ遷移を二重に配信しうる。残しておくのは安全: 所有権の取得処理は、プロセスが
 * 確実に終了しているレコードを掃除するので、このプロセスが終了すれば後継者が引き継ぐ。
 *
 * 【補足】Promise.race で「作業完了」と「タイムアウト」を競わせる。timer.unref() は、
 * このタイマーだけが残ってもプロセス終了を妨げないようにする Node.js の機能。
 */
export async function stopPrWatch(
  options: PrWatchShutdownOptions,
): Promise<void> {
  const log = options.log ?? (() => {});
  const timeoutMs = options.timeoutMs ?? PR_WATCH_SHUTDOWN_WAIT_MS;
  options.stopTimer();
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  // Sequential, not parallel: a tick that is still observing has not entered a
  // drain tick yet, so sampling drain-idle alongside it resolves immediately —
  // and that tick then dispatches a restore which outlives it. Drain-idle has
  // to be sampled after the tick ends. Both arms share one timeout budget.
  // 並列ではなく順次に待つ: まだ観測中のティックはドレインティックに入っていないので、それと並行して
  // ドレインの idle を取ると即座に解決してしまう — そしてそのティックは後で、自分より長生きする復元を
  // 発行する。ドレインの idle はティック終了後に取らなければならない。両方で 1 つのタイムアウト予算を共有する。
  const settled = (async () => {
    await options.waitForTick?.();
    await options.state.idle();
  })();
  try {
    await Promise.race([
      settled,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (timedOut) {
    log(
      `PR watch: shutdown wait exceeded ${timeoutMs}ms with work still in flight; keeping the owner record for the successor to sweep`,
    );
    return;
  }
  const outcome = releaseOwnedPrWatchSync(options.watchDir);
  if (outcome === 'released') {
    log('PR watch: released the owner record on shutdown');
  } else if (outcome !== 'absent') {
    // 'absent' is the ordinary never-claimed case and stays silent. Every
    // other refusal kept a record this daemon expected to hand back, which an
    // operator cannot otherwise distinguish from a clean release.
    // 'absent' は一度も所有権を取らなかった通常のケースなので黙っておく。それ以外の拒否はすべて、
    // この daemon が返すつもりだったレコードを残しており、オペレーターはログが無いと
    // 正常な解放と区別できない。
    log(`PR watch: shutdown finished but kept the owner record (${outcome})`);
  }
}

// 【補足】以下 3 つは小さなヘルパー:
// roleGroupOf: ロール未指定を 'untyped' グループに寄せる。
// groupKey: 遷移キーにグループ接尾辞を付けた配信キーを作る（単一勝者方式なら接尾辞なし）。
// sameWatchIdentity: ウォッチ識別子（host/repo/number）の等価比較。
function roleGroupOf(role: PrWatchRecipient['role']): PrWatchRoleGroup {
  return role ?? 'untyped';
}

function groupKey(key: string, group: PrWatchRoleGroup | null): string {
  return group === null ? key : `${key}:${group}`;
}

function sameWatchIdentity(a: PrWatchIdentity, b: PrWatchIdentity): boolean {
  return a.host === b.host && a.repo === b.repo && a.number === b.number;
}

/**
 * Merge the aggregated scan rows with the retained rows. On a partial scan,
 * sessions the scan does not list keep their last row (bounded, oldest
 * dropped first); on a complete scan a retained row the scan omits is dropped.
 * Channel-owned rows are kept: the observation watches their PRs too, so
 * dropping them here would make a complete scan delete a file the observation
 * keeps rewriting. They are excluded from recipients, not from coverage.
 *
 * 日本語
 * 集約したスキャン行と保持中の行をマージする。部分スキャンでは、スキャンが列挙しなかったセッションは
 * 最後の行を保持する（上限あり、古いものから捨てる）。完全なスキャンでは、スキャンが省いた保持行は捨てる。
 * チャネル所有の行は残す: 観測はそれらの PR もウォッチしているので、ここで捨てると、観測が
 * 書き直し続けるファイルを完全スキャンが削除してしまう。チャネル所有の行は受信者からは除外するが、
 * カバレッジ（紐付けの有無判定）からは除外しない。
 */
export function mergeBindingRows(
  scanned: readonly SessionPrBindingSummary[],
  partial: boolean,
  state: PrWatchDrainState,
  log: (message: string) => void,
): Map<string, SessionPrBindingSummary> {
  const rows = new Map<string, SessionPrBindingSummary>();
  for (const summary of scanned) {
    rows.set(summary.sessionId, summary);
  }
  if (partial) {
    for (const [sessionId, summary] of state.retained) {
      if (!rows.has(sessionId)) rows.set(sessionId, summary);
    }
    if (rows.size > PR_WATCH_MAX_PARTIAL_RETAINED) {
      const ordered = [...rows.values()].sort(
        (a, b) => recencyOf(b) - recencyOf(a),
      );
      rows.clear();
      for (const summary of ordered.slice(0, PR_WATCH_MAX_PARTIAL_RETAINED)) {
        rows.set(summary.sessionId, summary);
      }
      log(
        `PR watch drain: partial-scan retention exceeded ${PR_WATCH_MAX_PARTIAL_RETAINED}; dropped the oldest rows`,
      );
    }
  }
  state.retained = new Map(rows);
  return rows;
}

// 【補足】行の新しさ（updatedAt のエポックミリ秒）。解析できなければ 0（最も古い扱い）。
function recencyOf(summary: SessionPrBindingSummary): number {
  const parsed = summary.updatedAt ? Date.parse(summary.updatedAt) : NaN;
  return Number.isNaN(parsed) ? 0 : parsed;
}

// 【補足】Binder: ある PR に紐付いているセッション 1 件分（行と、その紐付け URL・ロール）。
// bindersOf() は行の中から指定 PR に紐付いたものを集め、新しい順に並べる。
interface Binder {
  summary: SessionPrBindingSummary;
  url: string;
  role?: 'review' | 'verify' | 'fix';
}

function bindersOf(
  rows: ReadonlyMap<string, SessionPrBindingSummary>,
  identity: PrWatchIdentity,
): Binder[] {
  const binders: Binder[] = [];
  for (const summary of rows.values()) {
    for (const entry of summary.prs) {
      const entryIdentity = prWatchIdentityFromUrl(entry.url);
      if (!entryIdentity || !sameWatchIdentity(entryIdentity, identity)) {
        continue;
      }
      binders.push({
        summary,
        url: entry.url,
        ...(entry.role !== undefined ? { role: entry.role } : {}),
      });
    }
  }
  binders.sort((a, b) => recencyOf(b.summary) - recencyOf(a.summary));
  return binders;
}

function toRecipient(binder: Binder): PrWatchRecipient {
  return {
    sessionId: binder.summary.sessionId,
    workspaceCwd: binder.summary.workspaceCwd,
    ...(binder.role !== undefined ? { role: binder.role } : {}),
    url: binder.url,
  };
}

/**
 * Resolve the recipients of one PR for one transition type: every candidate
 * of each matched role group in recency order (one group without actions), so
 * the drain can re-resolve past an excluded leader. Channel-owned sessions are
 * never recipients. `matchedGroups` lists the groups whose template chain
 * resolves, so the drain knows when every group has been served.
 *
 * 日本語
 * ある PR のある遷移種別について受信者を解決する: マッチした各ロールグループのすべての候補を
 * 新しい順に返す（actions が無ければグループは 1 つ）。これにより、ドレインは除外された先頭（leader）の
 * 次へ再解決できる。チャネル所有のセッションは決して受信者にならない。`matchedGroups` は
 * テンプレートチェーンが解決できるグループの一覧で、ドレインはこれで全グループに配信し終えたかを判断する。
 */
export function resolvePrRecipients(
  rows: ReadonlyMap<string, SessionPrBindingSummary>,
  identity: PrWatchIdentity,
  actions: ReadonlyMap<string, string> | undefined,
  eventType: string,
): { recipients: PrWatchRecipient[]; matchedGroups: PrWatchRoleGroup[] } {
  const binders = bindersOf(rows, identity).filter(
    (b) => b.summary.sourceType !== 'channel',
  );
  // Candidates are returned in recency order so the drain can re-resolve to
  // the next binder when the leader is excluded (self-push or Gone); the
  // single winner is the first eligible candidate it delivers to.
  // 候補は新しい順に返すので、先頭が除外された（自分の push、または Gone）場合、ドレインは次の
  // 紐付け者に再解決できる。単一勝者とは、ドレインが配信する最初の適格な候補のこと。
  if (actions === undefined) {
    return { recipients: binders.map(toRecipient), matchedGroups: [] };
  }
  const matchedGroups = ROLE_GROUPS.filter(
    (group) =>
      resolveBoundActionTemplate(
        actions,
        group === 'untyped' ? undefined : group,
        eventType,
      ) !== undefined,
  );
  const recipients = binders
    .filter((b) => matchedGroups.includes(roleGroupOf(b.role)))
    .map(toRecipient);
  return { recipients, matchedGroups };
}

/**
 * The owner/repo as the winner's bound URL spells it. The watch identity is
 * lowercased for matching and file naming, so it must not drive display
 * (master §4: `%repo%` keeps the binding URL's case).
 *
 * 日本語
 * 勝者の紐付け URL に書かれている綴りのままの owner/repo。ウォッチ識別子は照合とファイル名のために
 * 小文字化されているので、表示に使ってはならない（master §4: `%repo%` は紐付け URL の大文字小文字を保つ）。
 */
function displayRepo(bindingUrl: string, identity: PrWatchIdentity): string {
  try {
    const segments = new URL(bindingUrl).pathname.split('/').filter(Boolean);
    if (segments.length >= 2) return `${segments[0]}/${segments[1]}`;
  } catch {
    // An unparsable binding URL falls back to the watch identity below.
    // 解析できない紐付け URL は、下のウォッチ識別子にフォールバックする。
  }
  return identity.repo;
}

// 【補足】表示用の PR URL を組み立てる（www. を除去、ポートは保持）。解析できなければ github.com の URL にする。
function displayUrl(
  bindingUrl: string,
  identity: PrWatchIdentity,
  repo: string,
): string {
  try {
    const parsed = new URL(bindingUrl);
    const host = parsed.hostname.replace(/^www\./, '');
    const port = parsed.port ? `:${parsed.port}` : '';
    return `${parsed.protocol}//${host}${port}/${repo}/pull/${identity.number}`;
  } catch {
    return `https://github.com/${repo}/pull/${identity.number}`;
  }
}

// 【補足】セッションに送るプロンプト本文を作る。channel-base の buildBoundEventPrompt() に、
// データ行（Repo/PR/Title/URL/Event/Summary）、出所、オペレーターのテンプレートから作った指示（あれば）、
// ロール別の指針（ロールがあれば）を渡して組み立てる。テンプレートの変数（%repo% 等）は values で置換される。
// 外部（GitHub）由来の文字列はプロンプトインジェクション対策として channel-base 側（sanitizePromptText）でサニタイズされる。
export function buildDrainPrompt(
  state: PrWatchState,
  entry: PrWatchPendingEntry,
  recipient: PrWatchRecipient,
  actions: ReadonlyMap<string, string> | undefined,
  language?: BoundPromptLanguage,
): string {
  const lang = language ?? 'en';
  const identity = state.pr;
  const repo = displayRepo(recipient.url, identity);
  const url = displayUrl(recipient.url, identity, repo);
  const values: BoundActionValues = {
    repo,
    pr: `${identity.number}`,
    url,
    title: state.title ?? '',
    event: entry.type,
    sender: 'GitHub',
    role: recipient.role ?? '',
  };
  const template =
    actions !== undefined
      ? resolveBoundActionTemplate(actions, recipient.role, entry.type)
      : undefined;
  const dataLines = [
    `Repo: ${repo}`,
    `PR: #${identity.number}`,
    ...(state.title ? [`Title: ${state.title}`] : []),
    `URL: ${url}`,
    `Event: ${entry.type}`,
    `Summary: ${entry.summary}`,
  ];
  return buildBoundEventPrompt({
    platform: 'GitHub',
    language: lang,
    provenance: DRAIN_PROVENANCE[lang],
    ...(template !== undefined
      ? {
          instruction: {
            source: 'sessionPrWatch.actions',
            text: renderBoundActionTemplate(template, values),
          },
        }
      : {}),
    dataLines,
    // Inert once an operator instruction resolved; without actions it keeps a
    // reviewer from being told to "handle the event with your normal workflow"
    // and pushing to the PR branch (master §4).
    // オペレーターの指示が解決できた場合は効果を持たない。actions が無い場合は、レビュー担当が
    // 「通常のワークフローでイベントを処理せよ」と指示されて PR ブランチに push してしまうのを防ぐ（master §4）。
    ...(recipient.role !== undefined
      ? {
          role: recipient.role,
          roleGuidance:
            DEFAULT_BOUND_ROLE_GUIDANCE_BY_LANGUAGE[lang][recipient.role],
        }
      : {}),
    body: entry.summary,
  });
}

interface WatchedFile {
  identity: PrWatchIdentity;
}

/** Enumerate watch files, recovering each identity from its validated content. （ウォッチファイルを列挙し、検証済みの内容から各識別子を復元する） */
// 【補足】ファイル名からではなく中身（pr フィールド）から識別子を得る。通常ファイル以外・不正な内容はスキップする。
function listWatchedFiles(
  watchDir: string,
  log: (message: string) => void,
): WatchedFile[] {
  let names: string[];
  try {
    names = readdirSync(watchDir);
  } catch {
    return [];
  }
  const out: WatchedFile[] = [];
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const filePath = path.join(watchDir, name);
    try {
      const stats = lstatSync(filePath);
      if (!stats.isFile()) {
        log(`PR watch drain: ${filePath} is not a regular file; skipping`);
        continue;
      }
      const parsed = parsePrWatchState(
        JSON.parse(readFileSync(filePath, 'utf-8')),
      );
      if (!parsed) {
        log(`PR watch drain: invalid watch file ${filePath}; skipping`);
        continue;
      }
      out.push({ identity: parsed.pr });
    } catch (error) {
      log(
        `PR watch drain: read error for ${filePath}; skipping this tick: ${String(error)}`,
      );
    }
  }
  return out;
}

/**
 * One delivery drain tick. `coveragePartial` carries the caller's knowledge
 * that the workspace list itself is incomplete: the registry's `listAll()`
 * omits every non-active entry, so a draining or transitioning workspace's
 * bindings are unknown, not absent. Without it a complete-looking scan would
 * delete the watch file of a PR whose only binder lives there.
 *
 * 日本語
 * 配信ドレインのティック 1 回分。`coveragePartial` は、ワークスペース一覧自体が不完全だという
 * 呼び出し側の知識を伝える: レジストリの `listAll()` はアクティブでないエントリをすべて省くので、
 * ドレイン中や移行中のワークスペースの紐付けは「無い」のではなく「不明」である。これが無いと、
 * 一見完全なスキャンが、唯一の紐付け者がそこにいる PR のウォッチファイルを削除してしまう。
 *
 * 【補足】activeTicks を増減して idle() の判定に使う。finally で必ず減らし、待機者を解決する。
 * 本体（drainTick）の手順:
 *   1. 所有権を取得（取れなければ何もしない）。期限切れの Gone 除外を掃除。
 *   2. 全ワークスペースの紐付けをスキャンし、保持行とマージ（部分スキャンかどうかを判定）。
 *   3. ウォッチファイルを列挙し、PR ごとに drainOnePr() で配信・削除を行う。
 */
export async function runPrWatchDrainTick(
  workspaces: readonly WorkspaceRuntime[],
  deps: PrWatchDrainDeps,
  state: PrWatchDrainState,
  coveragePartial = false,
): Promise<PrWatchDrainResult> {
  const liveness = livenessOf(state);
  liveness.activeTicks += 1;
  try {
    return await drainTick(workspaces, deps, state, coveragePartial);
  } finally {
    liveness.activeTicks -= 1;
    settleIfIdle(state);
  }
}

async function drainTick(
  workspaces: readonly WorkspaceRuntime[],
  deps: PrWatchDrainDeps,
  state: PrWatchDrainState,
  coveragePartial: boolean,
): Promise<PrWatchDrainResult> {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? Date.now;
  const claim = claimPrWatchOwnershipSync(deps.watchDir, log);
  if (claim.kind === 'blocked') {
    return { claimed: false, delivered: 0, dropped: 0, deleted: 0 };
  }

  // Drop Gone exclusions past the rejoin horizon so the map stays bounded and
  // a recipient that comes back is eligible again (master §4).
  // 再参加の期限を過ぎた Gone の除外を捨て、マップを有界に保ち、戻ってきた受信者が
  // 再び適格になるようにする（master §4）。
  for (const [sessionId, at] of state.gone) {
    if (now() - at >= PR_WATCH_GONE_REJOIN_MS) state.gone.delete(sessionId);
  }

  // Aggregate every covered workspace's scan, then merge retention once. An
  // empty list is a degenerate coverage signal (a primary replacement leaves
  // it momentarily empty), never evidence that every PR is unbound.
  // カバーされた全ワークスペースのスキャンを集約してから、保持行のマージを 1 回だけ行う。空のリストは
  // 縮退したカバレッジのシグナル（primary の差し替えで一瞬空になる）であり、すべての PR の紐付けが
  // 外れた証拠では決してない。
  const scanned: SessionPrBindingSummary[] = [];
  let partial = coveragePartial || workspaces.length === 0;
  for (const runtime of workspaces) {
    try {
      const result = await deps.scanBindings(runtime);
      scanned.push(...result.bindings);
      partial = partial || result.partial;
    } catch (error) {
      partial = true;
      log(
        `PR watch drain: bindings scan failed for ${runtime.workspaceCwd}: ${String(error)}`,
      );
    }
  }
  const rows = mergeBindingRows(scanned, partial, state, log);

  let delivered = 0;
  let dropped = 0;
  let deleted = 0;
  for (const file of listWatchedFiles(deps.watchDir, log)) {
    try {
      const outcome = await drainOnePr(
        file.identity,
        rows,
        partial,
        deps,
        state,
        now,
        log,
      );
      delivered += outcome.delivered;
      dropped += outcome.dropped;
      if (outcome.deleted) deleted += 1;
    } catch (error) {
      // A draining daemon aborts the whole tick; any other failure (an
      // EACCES delete, a dependency throw) is contained per PR so one bad
      // file cannot starve every PR after it in readdir order.
      // ドレイン中（終了処理中）の daemon はティック全体を中止する。それ以外の失敗（EACCES での削除失敗、
      // 依存の例外）は PR 単位で封じ込め、1 つの壊れたファイルが readdir 順で後ろにある全 PR を
      // 処理できなくすることがないようにする。
      if (error instanceof DaemonDrainingError) throw error;
      log(
        `PR watch drain: ${file.identity.repo}#${file.identity.number} failed; continuing with the next PR: ${String(error)}`,
      );
    }
  }
  return { claimed: true, delivered, dropped, deleted };
}

// 【補足】1 つの PR のウォッチファイルを、ファイルパス単位の排他ロック下で処理する:
//   1. 紐付け者がいれば lastBoundAt を更新。いなければ、完全スキャンなら即削除、
//      部分スキャンなら最後に紐付いていた時刻から猶予期間（7 日）を過ぎたら削除。
//   2. pending の各エントリについて、期限切れなら破棄、そうでなければ drainEntry() で配信を試みる。
//   3. 残ったエントリと配信記録（delivered）を書き戻す。書き込み成功時のみ in-flight マークを消す。
async function drainOnePr(
  identity: PrWatchIdentity,
  rows: ReadonlyMap<string, SessionPrBindingSummary>,
  partial: boolean,
  deps: PrWatchDrainDeps,
  state: PrWatchDrainState,
  now: () => number,
  log: (message: string) => void,
): Promise<{ delivered: number; dropped: number; deleted: boolean }> {
  const filePath = prWatchFilePath(deps.watchDir, identity);
  let delivered = 0;
  let dropped = 0;
  let deleted = false;
  await deps.locks.runExclusive(filePath, async () => {
    const read = readPrWatchStateSync(deps.watchDir, identity);
    if (read.kind === 'error') {
      log(`PR watch drain: read error for ${filePath}; skipping this tick`);
      return;
    }
    if (read.kind !== 'state') return;
    let current = read.state;

    const hasBinder = bindersOf(rows, identity).length > 0;
    if (hasBinder) {
      current = { ...current, lastBoundAt: new Date(now()).toISOString() };
    } else if (!partial) {
      deletePrWatchStateSync(deps.watchDir, identity);
      log(
        `PR watch drain: deleted unbound watch file for ${identity.repo}#${identity.number}`,
      );
      deleted = true;
      return;
    } else if (
      current.lastBoundAt !== undefined &&
      now() - Date.parse(current.lastBoundAt) > PR_WATCH_UNBOUND_AGE_MS
    ) {
      deletePrWatchStateSync(deps.watchDir, identity);
      log(
        `PR watch drain: deleted stale watch file for ${identity.repo}#${identity.number}`,
      );
      deleted = true;
      return;
    }

    const pending = current.pending ?? [];
    const remaining: PrWatchPendingEntry[] = [];
    for (const entry of pending) {
      if (now() - Date.parse(entry.detectedAt) > PR_WATCH_PENDING_AGE_MS) {
        log(`PR watch drain: dropping aged pending ${entry.key}`);
        dropped += 1;
        continue;
      }
      const outcome = await drainEntry(
        current,
        entry,
        rows,
        partial,
        deps,
        state,
        now,
        log,
      );
      delivered += outcome.delivered;
      if (!outcome.done) remaining.push(outcome.entry);
    }
    current = { ...current };
    if (remaining.length > 0) current.pending = remaining;
    else delete current.pending;
    try {
      writePrWatchStateSync(deps.watchDir, identity, current);
      // The write landed: every key now in `delivered` is persisted, so its
      // in-flight mark is no longer needed (master §5 clears the mark after
      // the recording write). A failed write below keeps the marks instead.
      // 書き込みが成功した: `delivered` にあるキーはすべて永続化されたので、その処理中マークはもう要らない
      // （master §5 は記録書き込みの後にマークを消す）。下で書き込みが失敗した場合はマークを残す。
      for (const key of current.delivered ?? []) state.inFlight.delete(key);
    } catch (error) {
      // Keep the admitted marks; a later drain retries only the write.
      // admitted マークは残す。後のドレインが書き込みだけを再試行する。
      log(
        `PR watch drain: recording write failed for ${identity.repo}#${identity.number}: ${String(error)}`,
      );
    }
  });
  return { delivered, dropped, deleted };
}

// 【補足】保留エントリ 1 件を配信する。戻り値 done=true ならエントリを pending から外してよい。
// グループ（ロール対応なら matchedGroups、そうでなければ [null]）ごとに:
//   - 既に配信済み（delivered にキーあり / served にグループあり）ならスキップ。
//   - in-flight マークがあれば、admitted なら記録だけ行い、そうでなければ待ち（pendingInFlight）。
//   - 候補を新しい順に試す: head_change で自分の push なら除外、ランタイム無し・世代退役ならスキップ、
//     休眠中なら（許可されていれば）非同期に restoreAndAdmit() を発行して待ち、
//     ライブならその場で admitPrompt() して記録する。
//   - 完全スキャンで適格候補が 0 なら、グループはスキップ扱い、単一勝者方式ならエントリ破棄。
async function drainEntry(
  current: PrWatchState,
  entry: PrWatchPendingEntry,
  rows: ReadonlyMap<string, SessionPrBindingSummary>,
  partial: boolean,
  deps: PrWatchDrainDeps,
  state: PrWatchDrainState,
  now: () => number,
  log: (message: string) => void,
): Promise<{ delivered: number; done: boolean; entry: PrWatchPendingEntry }> {
  const identity = current.pr;
  // The subscription decides per type: undefined keeps the legacy single
  // winner, while a map — possibly empty — selects role-aware delivery. The
  // alias uses the empty map to mean "no role subscribed", which must not
  // fall back to the single winner.
  // 購読が種別ごとに決める: undefined は従来の単一勝者方式を維持し、マップ（空の場合もある）は
  // ロール対応配信を選ぶ。エイリアスは空マップを「購読しているロールが無い」の意味で使うので、
  // 単一勝者方式にフォールバックしてはならない。
  const actions = deps.actionsForEvent?.(entry.type, identity.host);
  const roleAware = actions !== undefined;
  const deliveredKeys = new Set(current.delivered ?? []);
  const isGone = (sessionId: string): boolean => {
    const at = state.gone.get(sessionId);
    return at !== undefined && now() - at < PR_WATCH_GONE_REJOIN_MS;
  };
  const { recipients, matchedGroups } = resolvePrRecipients(
    rows,
    identity,
    actions,
    entry.type,
  );
  if (roleAware && matchedGroups.length === 0) {
    // No template resolves for this event type, so no group can ever be
    // served. The template map is config, not scan coverage, so this drop
    // does not wait for a complete scan; without it the entry would be
    // rewritten every tick until it ages out, with no log line.
    // この種別に対して解決できるテンプレートが無いので、どのグループにも配信できない。テンプレート
    // マップは設定でありスキャンのカバレッジではないので、この破棄は完全スキャンを待たない。
    // これが無いと、エントリは期限切れになるまで毎ティック書き直され、ログも出ない。
    log(`PR watch drain: no template for ${entry.key}; dropping`);
    return { delivered: 0, done: true, entry };
  }
  const served = new Set<PrWatchRoleGroup>(entry.served ?? []);
  let delivered = 0;
  let pendingInFlight = false;

  const groups: Array<PrWatchRoleGroup | null> = roleAware
    ? matchedGroups
    : [null];
  for (const group of groups) {
    if (group !== null && served.has(group)) continue;
    const key = groupKey(entry.key, group);
    if (deliveredKeys.has(key)) {
      if (group !== null) served.add(group);
      continue;
    }
    const mark = state.inFlight.get(key);
    if (mark) {
      if (mark.admitted) {
        // Admission landed but the recording write failed: record it now and
        // keep the mark — the caller clears it only after the write lands, so
        // a repeated write failure still retries the write, never re-admits.
        // 受付は済んだが記録の書き込みに失敗していた: 今記録し、マークは残す — 呼び出し側は書き込みが
        // 成功した後にだけマークを消すので、書き込みが繰り返し失敗しても書き込みを再試行するだけで、
        // 再受付することはない。
        recordKey(current, key);
        if (group !== null) served.add(group);
      } else {
        pendingInFlight = true;
      }
      continue;
    }

    const candidates = (
      group === null
        ? recipients
        : recipients.filter((r) => roleGroupOf(r.role) === group)
    ).filter((r) => !isGone(r.sessionId));
    let handled = false;
    // Candidates left after the self-push exclusion (Gone is already filtered
    // out of `candidates`). Self-push is permanent for this head, so an entry
    // whose only binder pushed it reaches the no-candidate drop instead of
    // being rewritten every tick for the whole age horizon. An unregistered or
    // retired workspace is transient by contrast: it stays a candidate and the
    // entry waits, so a transition is not lost while the workspace comes back.
    // 自分の push による除外の後に残った候補数（Gone は既に `candidates` から除外済み）。自分の push は
    // その head について恒久的なので、唯一の紐付け者が自分で push したエントリは、期限いっぱい毎ティック
    // 書き直される代わりに「候補なし」の破棄に至る。対照的に、未登録または退役したワークスペースは一時的な
    // ものなので、候補のまま残りエントリは待機する。これにより、ワークスペースが戻るまでの間に遷移が失われない。
    let eligible = candidates.length;
    for (const recipient of candidates) {
      if (entry.type === 'head_change') {
        // Judge against the head this entry was detected for: a later
        // observation may have moved the file's head on, and that newer head
        // says nothing about who pushed this one.
        // このエントリが検出された時点の head で判断する: 後の観測でファイルの head が先に進んでいる
        // ことがあり、その新しい head はこの head を誰が push したかについて何も語らない。
        const head = entry.headSha ?? current.headSha;
        if (head) {
          const ledger = await deps.readPushedHeads(recipient);
          if (ledger?.has(head)) {
            log(
              `PR watch drain: self-pushed head suppressed for ${recipient.sessionId}`,
            );
            eligible -= 1;
            continue;
          }
        }
      }
      const runtime = deps.resolveRuntime(recipient.workspaceCwd);
      if (!runtime) {
        log(
          `PR watch drain: workspace not registered for ${recipient.sessionId}`,
        );
        continue;
      }
      try {
        runtime.generationGuard?.assertOpen();
      } catch {
        log(`PR watch drain: generation retired for ${recipient.sessionId}`);
        continue;
      }
      if (!deps.isSessionLive(runtime, recipient.sessionId)) {
        // A dormant leader waits for its own restore (or its next live turn
        // with wakeDormant off). Falling through to a lower-priority binder
        // would consume the transition the leader is owed.
        // 休眠中の先頭（leader）は自分の復元（または wakeDormant が off なら次のライブなターン）を待つ。
        // 優先度の低い紐付け者に流すと、先頭が受け取るべき遷移を消費してしまう。
        if (deps.wakeDormant === false) {
          pendingInFlight = true;
          break;
        }
        if (state.restoring.has(recipient.sessionId)) {
          pendingInFlight = true;
          break;
        }
        if (state.restoring.size >= PR_WATCH_MAX_CONCURRENT_RESTORES) {
          pendingInFlight = true;
          break;
        }
        state.restoring.add(recipient.sessionId);
        state.inFlight.set(key, {
          sessionId: recipient.sessionId,
          admitted: false,
          group,
        });
        pendingInFlight = true;
        handled = true;
        // 【補足】`void` は Promise を待たずに投げっぱなし（fire-and-forget）にすることを明示する書き方。
        // 完了時（成否問わず）に .finally() で restoring から外し、idle 判定を更新する。
        void restoreAndAdmit(
          deps,
          state,
          identity,
          entry,
          key,
          group,
          recipient,
          log,
        ).finally(() => {
          state.restoring.delete(recipient.sessionId);
          settleIfIdle(state);
        });
        break;
      }
      const promptText = buildDrainPrompt(
        current,
        entry,
        recipient,
        actions,
        deps.language,
      );
      state.inFlight.set(key, {
        sessionId: recipient.sessionId,
        admitted: false,
        group,
      });
      try {
        await deps.admitPrompt(runtime, recipient.sessionId, promptText, key);
      } catch (error) {
        state.inFlight.delete(key);
        log(
          `PR watch drain: admission failed for ${recipient.sessionId}: ${String(error)}`,
        );
        handled = true;
        break;
      }
      // Admitted: mark admitted, then record. The caller's write persists it;
      // if that write fails the mark stays admitted for a write-only retry.
      // 受付済み: admitted を付け、それから記録する。呼び出し側の書き込みがそれを永続化する。
      // その書き込みが失敗したら、マークは admitted のまま残り、書き込みだけが再試行される。
      state.inFlight.set(key, {
        sessionId: recipient.sessionId,
        admitted: true,
        group,
      });
      recordKey(current, key);
      if (group !== null) served.add(group);
      delivered += 1;
      handled = true;
      break;
    }
    if (!handled && !pendingInFlight && !partial && eligible === 0) {
      if (group !== null) {
        // Matched group with no eligible binder on a complete scan: skip it.
        // 完全スキャンで、マッチしたグループに適格な紐付け者がいない: そのグループはスキップする。
        served.add(group);
      } else {
        // No candidate at all on a complete scan: drop the transition.
        // 完全スキャンで候補が 1 つも無い: 遷移を破棄する。
        log(
          `PR watch drain: no candidate for ${entry.key}; dropping on complete scan`,
        );
        return { delivered, done: true, entry };
      }
    }
  }

  // 【補足】全グループ（単一勝者方式なら唯一の配信）が済み、かつ待ち中の配信が無ければ done。
  const servedAll = roleAware
    ? matchedGroups.length > 0 && matchedGroups.every((g) => served.has(g))
    : deliveredKeys.has(entry.key) ||
      (current.delivered ?? []).includes(entry.key);
  const done = servedAll && !pendingInFlight;
  const updatedEntry: PrWatchPendingEntry = {
    ...entry,
    ...(served.size > 0 ? { served: [...served] } : {}),
  };
  return { delivered, done, entry: updatedEntry };
}

// 【補足】配信済みキーを delivered に追記する（直近 PR_WATCH_DELIVERED_CAP 件だけ保持）。
function recordKey(current: PrWatchState, key: string): void {
  current.delivered = [...(current.delivered ?? []), key].slice(
    -PR_WATCH_DELIVERED_CAP,
  );
}

// 【補足】休眠セッションを復元してから配信する非同期処理（drainEntry から fire-and-forget で呼ばれる）。
//   1. wakeSession() で復元。gone なら Gone 除外に登録、unavailable なら何もせず次のティックで再試行。
//   2. ファイルロック下で最新状態を読み直し、既に配信済みなら何もしない。
//   3. プロンプトを作って admitPrompt()、配信キーを記録し、全グループ配信済みならエントリを pending から外す。
//   4. 最後に必ず release()（クライアント切り離し）を呼ぶ。
async function restoreAndAdmit(
  deps: PrWatchDrainDeps,
  state: PrWatchDrainState,
  identity: PrWatchIdentity,
  entry: PrWatchPendingEntry,
  key: string,
  group: PrWatchRoleGroup | null,
  recipient: PrWatchRecipient,
  log: (message: string) => void,
): Promise<void> {
  try {
    const outcome = await deps.wakeSession(
      recipient.sessionId,
      recipient.workspaceCwd,
    );
    if (outcome.kind !== 'restored') {
      state.inFlight.delete(key);
      if (outcome.kind === 'gone') {
        // Exclude the Gone recipient so the next drain re-resolves to the next
        // binder instead of restoring it again; it rejoins after the horizon.
        // Gone の受信者を除外し、次のドレインがそれを再び復元するのではなく次の紐付け者に再解決するようにする。
        // 期限を過ぎれば再び候補に戻る。
        state.gone.set(recipient.sessionId, (deps.now ?? Date.now)());
        log(
          `PR watch drain: recipient gone ${recipient.sessionId}; will re-resolve`,
        );
      }
      return;
    }
    try {
      const runtime = deps.resolveRuntime(recipient.workspaceCwd);
      if (!runtime) {
        state.inFlight.delete(key);
        return;
      }
      const filePath = prWatchFilePath(deps.watchDir, identity);
      await deps.locks.runExclusive(filePath, async () => {
        const read = readPrWatchStateSync(deps.watchDir, identity);
        if (read.kind !== 'state') {
          state.inFlight.delete(key);
          return;
        }
        const current = read.state;
        if ((current.delivered ?? []).includes(key)) {
          state.inFlight.delete(key);
          return;
        }
        // A later tick may have served a sibling group and written its marks
        // after this restore was dispatched. Merge from the entry on disk, not
        // from the dispatch-time snapshot, or those marks are lost; an entry
        // that completed meanwhile must not be resurrected either.
        // この復元を発行した後で、後のティックが兄弟グループに配信してマークを書き込んでいることがある。
        // 発行時点のスナップショットではなくディスク上のエントリからマージすること。さもないとそれらの
        // マークが失われる。また、その間に完了したエントリを復活させてもならない。
        const liveEntry = (current.pending ?? []).find(
          (p) => p.key === entry.key,
        );
        const actions = deps.actionsForEvent?.(entry.type, identity.host);
        const promptText = buildDrainPrompt(
          current,
          liveEntry ?? entry,
          recipient,
          actions,
          deps.language,
        );
        try {
          await deps.admitPrompt(runtime, recipient.sessionId, promptText, key);
        } catch (error) {
          state.inFlight.delete(key);
          log(
            `PR watch drain: restored admission failed for ${recipient.sessionId}: ${String(error)}`,
          );
          return;
        }
        state.inFlight.set(key, {
          sessionId: recipient.sessionId,
          admitted: true,
          group,
        });
        recordKey(current, groupKey(entry.key, group));
        const served = new Set<PrWatchRoleGroup>(liveEntry?.served ?? []);
        if (group !== null) served.add(group);
        const { matchedGroups } = resolvePrRecipients(
          state.retained,
          identity,
          actions,
          entry.type,
        );
        const servedAll =
          liveEntry === undefined ||
          (actions === undefined
            ? true
            : matchedGroups.every((g) => served.has(g)));
        const others = (current.pending ?? []).filter(
          (p) => p.key !== entry.key,
        );
        const next: PrWatchState = { ...current };
        if (servedAll) {
          if (others.length > 0) next.pending = others;
          else delete next.pending;
        } else {
          next.pending = [
            ...others,
            {
              ...(liveEntry ?? entry),
              ...(served.size > 0 ? { served: [...served] } : {}),
            },
          ];
        }
        try {
          writePrWatchStateSync(deps.watchDir, identity, next);
          state.inFlight.delete(key);
        } catch (error) {
          log(
            `PR watch drain: restored recording write failed for ${identity.repo}#${identity.number}: ${String(error)}`,
          );
        }
      });
    } finally {
      await outcome.release();
    }
  } catch (error) {
    state.inFlight.delete(key);
    log(
      `PR watch drain: restore failed for ${recipient.sessionId}: ${String(error)}`,
    );
  }
}
