/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Phase 1 of docs/design/2026-11-16-managed-stateless-harness.md: the
// per-session idle-suspension gate and timer. This module owns the state
// machine only; the session file supplies eligibility, teardown and
// resident removal, so the races below stay unit-testable without the
// route surface. The gate lives in a registry keyed by Session id, not on
// the resident object: an uncertain teardown keeps refusing loads after
// the resident is gone, until the teardown is confirmed complete.
//
// 日本語
// docs/design/2026-11-16-managed-stateless-harness.md のフェーズ 1:
// セッション単位のアイドル停止（idle suspension）ゲートとタイマー。このモジュールは状態機械
// （state machine）だけを担当し、停止可否の判定・後始末（teardown）・常駐オブジェクト（resident）の
// 除去はセッション側ファイルが提供する。これにより下記の競合状態（race）をルート層（HTTP 等）無しで
// 単体テストできる。ゲートは常駐オブジェクト上ではなく Session ID をキーとするレジストリに置く:
// 後始末の成否が不確かな場合、常駐オブジェクトが消えた後も、後始末の完了が確認されるまで
// ロード要求を拒否し続けるため。
//
// 【補足】このファイルの役割（まとめ）:
// - 一定時間アイドルだった Hosted セッションをメモリから降ろし（suspend）、次回要求時に
//   永続ストアから「コールドオープン（cold open）」し直す仕組みの中核ロジック。
// - ゲート状態は 'open'（通常稼働）→ 'closing'（停止処理中、新規作業を拒否）→
//   成功なら 'open' に戻して resident を除去、失敗が上限に達したら 'blocked'（運用者による復旧待ち）。
// - 主な利用元: packages/cli/src/serve/hosted-harness-session/session-suspension.ts
//   （runSuspensionAttempt にコールバックを渡す）、session-open.ts（admitSuspensionWork、
//   HOSTED_COLD_OPEN_LIMIT）。
// - Java でいえば「ロジックだけの純粋なサービスクラス」と「依存を注入するインターフェース」に分けた構造。

/** Candidate idle period; measured before suspension is enabled. （アイドル期間の候補値。停止機能を有効化する前に実測で調整する。10 分） */
export const HOSTED_IDLE_SUSPEND_MS = 10 * 60 * 1000;
/** Candidate per-instance concurrent cold-open cap; measured likewise. （インスタンスあたりの同時コールドオープン数上限の候補値。同様に実測で調整する） */
export const HOSTED_COLD_OPEN_LIMIT = 8;
/** Bounded wait for admitted async work before the eligibility recheck. （停止可否の再確認前に、受け付け済み非同期作業の完了を待つ上限時間） */
export const HOSTED_SUSPEND_WORK_WAIT_MS = 30_000;
/** Teardown retries (backoff + jitter) before operator recovery. （運用者による復旧に切り替えるまでの後始末の再試行回数。バックオフ＋ジッター付き） */
export const HOSTED_SUSPEND_TEARDOWN_RETRY_CAP = 5;
/** The Store client's default request timeout, which bounds an in-flight call. （Store クライアントの既定リクエストタイムアウト。実行中の呼び出しの最大継続時間を規定する） */
const STORE_REQUEST_TIMEOUT_MS = 30_000;
const RECONCILE_MARGIN_MS = 10_000;
/**
 * The post-cap reconciliation wait for a Session's own writer lease: the
 * lease plus the Store request timeout plus a margin. The timeout term covers
 * both requests that may still be in flight when the cap is reached — a
 * renewal that lands late extends the lease by a full lease from its own
 * completion, and the capped attempt's seal must not still be in flight
 * either. After the bound the lease has expired and no old request remains,
 * so any acquire bumps the generation and fences the old seal: the next load
 * cold-opens safely without an operator (design open question 8).
 *
 * Derived from the lease rather than fixed, because the lease is
 * client-supplied up to `MAX_LEASE_MILLIS` (300s): a constant tuned for the
 * 60s default would clear the gate while a configured lease is still live.
 * The timeout term assumes the Store client's default; a deployment that
 * raises it must raise this margin too.
 *
 * 日本語
 * 再試行上限に達した後、Session 自身のライター・リース（writer lease）について待つ照合
 * （reconciliation）時間: リース期間 + Store のリクエストタイムアウト + 余裕分。
 * タイムアウト項は、上限到達時点でまだ実行中かもしれない 2 種類のリクエストをカバーする —
 * 遅れて届いたリース更新は、その完了時点から丸 1 リース分だけリースを延長してしまうし、
 * 上限に達した試行の封印（seal）もまだ実行中であってはならない。この時間を過ぎればリースは失効し
 * 古いリクエストも残っていないので、どの取得（acquire）も世代番号（generation）を進めて古い seal を
 * フェンシング（fencing、無効化）する: 次のロードは運用者の介入なしに安全にコールドオープンできる
 * （設計書の未解決課題 8）。
 *
 * 固定値ではなくリース期間から導出するのは、リース期間がクライアント指定で最大
 * `MAX_LEASE_MILLIS`（300 秒）まで取りうるため: 既定の 60 秒に合わせた定数だと、設定された
 * リースがまだ有効なうちにゲートを解除してしまう。タイムアウト項は Store クライアントの既定値を
 * 前提とするので、それを引き上げるデプロイではこの余裕分も引き上げる必要がある。
 *
 * 【補足】呼び出し元: hosted-harness-session/session-suspension.ts（blocked 状態からの自動解除判定）。
 */
export function suspensionReconcileMs(leaseDurationMs: number): number {
  return leaseDurationMs + STORE_REQUEST_TIMEOUT_MS + RECONCILE_MARGIN_MS;
}
const JITTER_FRACTION = 0.1;
const WORK_POLL_MS = 25;

// 【補足】ゲート状態のユニオン型（文字列リテラル型の列挙。Java の enum に相当する用途）。
// - open: 通常稼働。新規作業を受け付ける
// - closing: 停止処理中。新規作業は 'hosted_session_closing' で拒否
// - blocked: 後始末が上限回数失敗。'hosted_session_teardown_blocked' で拒否し続ける
export type SuspensionGate = 'open' | 'closing' | 'blocked';

// 【補足】Session ごとの停止状態（可変オブジェクト）。各関数はこれを直接書き換える。
export interface SessionSuspension {
  gate: SuspensionGate;
  /** Admitted async work, counted until the work's own finally. （受け付け済みの非同期作業数。作業自身の finally で減算されるまで数える） */
  admittedWork: number;
  /** The first teardown call latches this; no revert past it. （最初の後始末呼び出しで true に固定され、以降は元に戻せない） */
  teardownStarted: boolean;
  // 【補足】最終アクティビティ時刻（epoch ミリ秒）。
  lastActivity: number;
  // 【補足】ReturnType<typeof setTimeout> は「setTimeout の戻り値の型」。Node.js では Timeout
  // オブジェクト、ブラウザでは number と環境で異なるため、このように型を導出する。
  idleTimer?: ReturnType<typeof setTimeout>;
  teardownAttempts: number;
  /** Re-arms the idle timer; installed by the route surface at load. （アイドルタイマーを再設定する関数。ロード時にルート層が設定する） */
  rearm?: () => void;
}

// 【補足】初期状態（open、作業 0 件）の停止状態を作る。
export function createSuspension(now: number): SessionSuspension {
  return {
    gate: 'open',
    admittedWork: 0,
    teardownStarted: false,
    lastActivity: now,
    teardownAttempts: 0,
  };
}

/** The refusal a gated caller receives, or undefined while open. （ゲートで拒否された呼び出し元が受け取る拒否コード。open の間は undefined） */
export function suspensionRefusalCode(
  suspension: SessionSuspension,
): 'hosted_session_closing' | 'hosted_session_teardown_blocked' | undefined {
  if (suspension.gate === 'closing') return 'hosted_session_closing';
  if (suspension.gate === 'blocked') return 'hosted_session_teardown_blocked';
  return undefined;
}

/**
 * Admits one unit of async work. False means the gate refused it and the
 * caller must answer the refusal code; the work never starts.
 *
 * 日本語
 * 非同期作業を 1 単位受け付ける。false はゲートが拒否したことを意味し、呼び出し元は拒否コードで
 * 応答しなければならない（作業は開始されない）。
 * 【補足】受け付けた作業は必ず releaseSuspensionWork() で解放すること（try/finally で対にする）。
 */
export function admitSuspensionWork(suspension: SessionSuspension): boolean {
  if (suspension.gate !== 'open') return false;
  suspension.admittedWork += 1;
  return true;
}

/** Releases one unit in the work's own finally, disconnect or not. （作業自身の finally で 1 単位解放する。クライアント切断の有無に関わらず） */
export function releaseSuspensionWork(suspension: SessionSuspension): void {
  if (suspension.admittedWork > 0) suspension.admittedWork -= 1;
}

// 【補足】最終アクティビティ時刻を更新する（アイドル判定の基準）。
export function recordSuspensionActivity(
  suspension: SessionSuspension,
  now: number,
): void {
  suspension.lastActivity = now;
}

/** Up to 10% jitter so co-idle Sessions do not suspend in lockstep. （同時にアイドルになった Session が一斉に停止しないよう、最大 10% のジッターを加える） */
export function idleSuspensionDelay(
  idleMs: number,
  random: () => number = Math.random,
): number {
  return Math.round(idleMs * (1 + random() * JITTER_FRACTION));
}

// 【補足】アイドルタイマーを解除する（未設定なら何もしない）。
export function disarmIdleSuspension(suspension: SessionSuspension): void {
  if (suspension.idleTimer !== undefined) {
    clearTimeout(suspension.idleTimer);
    suspension.idleTimer = undefined;
  }
}

// 【補足】アイドルタイマーを（再）設定する。既存タイマーは解除してから設定し、ゲートが open で
// なければ設定しない。unref() は「このタイマーだけでは Node.js プロセスを生かし続けない」指定で、
// サーバー終了を妨げないため。`?.()` は unref が存在する場合だけ呼ぶオプショナル呼び出し。
export function armIdleSuspension(
  suspension: SessionSuspension,
  options: {
    readonly idleMs: number;
    readonly onTimeout: () => void;
    readonly random?: () => number;
  },
): void {
  disarmIdleSuspension(suspension);
  if (suspension.gate !== 'open') return;
  suspension.idleTimer = setTimeout(
    options.onTimeout,
    idleSuspensionDelay(options.idleMs, options.random),
  );
  suspension.idleTimer.unref?.();
}

/** Synchronous open→closing mark; the caller rechecks eligibility first. （open→closing への同期的な遷移。呼び出し元は先に停止可否を再確認する） */
export function beginSuspensionClose(suspension: SessionSuspension): boolean {
  if (suspension.gate !== 'open') return false;
  suspension.gate = 'closing';
  disarmIdleSuspension(suspension);
  return true;
}

/**
 * Clears a closing gate only while teardown has not started. An abandoned
 * revertible attempt is itself activity: the Session earns a full period.
 *
 * 日本語
 * 後始末がまだ始まっていない間に限り、closing ゲートを open に戻す。取りやめになった
 * （まだ戻せる）停止試行はそれ自体をアクティビティとみなす: Session はアイドル期間を丸ごと
 * やり直せる（lastActivity を現在時刻にする）。
 */
export function revertSuspension(
  suspension: SessionSuspension,
  now: number,
): boolean {
  if (suspension.gate !== 'closing' || suspension.teardownStarted) return false;
  suspension.gate = 'open';
  suspension.lastActivity = now;
  return true;
}

/** The irreversible boundary: the first teardown call, not the seal. （不可逆の境界は seal ではなく、最初の後始末呼び出しの時点） */
export function markSuspensionTeardown(suspension: SessionSuspension): void {
  suspension.teardownStarted = true;
}

// 【補足】後始末が上限回数失敗したときに blocked へ遷移させ、タイマーを止める
// （以降は運用者の復旧、または suspensionReconcileMs 経過後の照合まで拒否し続ける）。
export function escalateSuspension(suspension: SessionSuspension): void {
  suspension.gate = 'blocked';
  disarmIdleSuspension(suspension);
}

/** Only a confirmed-complete teardown clears the gate for a cold open. （完了が確認された後始末だけが、コールドオープンのためにゲートを解除できる） */
export function clearSuspension(suspension: SessionSuspension): void {
  suspension.gate = 'open';
  suspension.teardownStarted = false;
  suspension.teardownAttempts = 0;
  disarmIdleSuspension(suspension);
}

// 【補足】runSuspensionAttempt() に注入する依存（コールバック群）。実装は
// hosted-harness-session/session-suspension.ts にある。now / sleep / random 等はテスト用の差し替え口。
export interface SuspensionAttemptDeps {
  /** Pending journal inputs, including future-notBefore wakes. （ジャーナルに保留中の入力があるか。notBefore が未来の起床予約も含む） */
  readonly pendingInputs: () => Promise<boolean>;
  /**
   * Synchronous recheck of live work and activity freshness plus the gate
   * mark, in one section: false keeps the Session serving normally.
   *
   * 日本語
   * 実行中の作業とアクティビティの新しさの同期的な再確認と、ゲートの closing マークを
   * 1 つの区間で行う: false なら Session は通常どおり稼働を続ける。
   * 【補足】同期処理にするのは、確認とマークの間に別のイベントが割り込まないようにするため
   * （JavaScript はシングルスレッドなので await を挟まなければ原子的に実行される）。
   */
  readonly markClosing: (attemptStart: number) => boolean;
  /** Synchronous live-work recheck after the bounded wait. （上限付き待機の後に行う、実行中作業の同期的な再確認） */
  readonly liveWork: () => boolean;
  /**
   * Last reversible step before the irreversible teardown boundary. False
   * is a routine refusal that reverts like any other abandoned exit.
   *
   * 日本語
   * 不可逆な後始末の境界の直前にある、最後の取り消し可能なステップ。false は通常の拒否であり、
   * ほかの取りやめと同様に元に戻す（revert）。
   */
  readonly beforeTeardown?: () => boolean | Promise<boolean>;
  /** Teardown steps 2-7; throws on failure or uncertain outcome. （後始末の手順 2〜7。失敗時や結果が不確かな場合は例外を投げる） */
  readonly teardown: () => Promise<void>;
  /** Drops the resident; the gate registry entry outlives it if blocked. （常駐オブジェクトを破棄する。blocked の場合、ゲートのレジストリ項目はそれより長く残る） */
  readonly removeResident: () => void;
  readonly rearm: () => void;
  readonly now?: () => number;
  readonly waitMs?: number;
  readonly retryCap?: number;
  /** Test seam: the backoff base, one second in production. （テスト用の差し替え口: バックオフの基準時間。本番では 1 秒） */
  readonly retryBaseMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
}

// 【補足】停止試行の結果: suspended（停止完了）/ reverted（取りやめて稼働継続）/ blocked（復旧待ち）。
export type SuspensionAttemptOutcome = 'suspended' | 'reverted' | 'blocked';

// 【補足】既定の待機関数。setTimeout を Promise でラップし await できるようにしたもの
// （Java の Thread.sleep と違いスレッドをブロックしない）。unref でプロセス終了を妨げない。
const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

/**
 * One idle-timeout attempt: eligibility, gate, bounded work wait, recheck,
 * then the irreversible teardown with capped precise retries. Every exit
 * before the first teardown call reverts and rearms; every exit after it
 * keeps the gate closed, escalating to operator recovery at the cap.
 *
 * 日本語
 * アイドルタイムアウト 1 回分の停止試行: 停止可否の判定、ゲート、上限付きの作業待ち、再確認、
 * そして回数上限付きで同じ操作を正確に再試行する不可逆な後始末。最初の後始末呼び出しより前の
 * 終了はすべて元に戻して（revert）タイマーを再設定する。それ以降の終了はゲートを閉じたままにし、
 * 上限に達したら運用者による復旧へエスカレーションする。
 *
 * 【補足】処理の流れ:
 * 1. ゲートが open でなければ何もしない
 * 2. 保留入力があれば revert
 * 3. markClosing() で停止可否を同期的に再確認しつつ closing にする（false なら revert）
 * 4. 受け付け済み作業が 0 になるまで最大 waitMs ポーリングで待つ
 * 5. 作業・実行中処理・保留入力が残っていれば revert
 * 6. ゲートが外部要因で変わっていないか確認し、beforeTeardown() が false なら revert
 * 7. （ここまでに例外が出たら revert してから再 throw）
 * 8. markSuspensionTeardown() で不可逆境界を越え、teardown() を指数バックオフで再試行
 *    成功 → resident 除去・ゲート解除で 'suspended'、上限到達 → resident 除去・blocked で 'blocked'
 * 呼び出し元: hosted-harness-session/session-suspension.ts（アイドルタイマー満了時）。
 */
export async function runSuspensionAttempt(
  suspension: SessionSuspension,
  deps: SuspensionAttemptDeps,
): Promise<SuspensionAttemptOutcome> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const waitMs = deps.waitMs ?? HOSTED_SUSPEND_WORK_WAIT_MS;
  const retryCap = deps.retryCap ?? HOSTED_SUSPEND_TEARDOWN_RETRY_CAP;
  const retryBaseMs = deps.retryBaseMs ?? 1000;
  const random = deps.random ?? Math.random;
  const attemptStart = now();
  const revert = (): SuspensionAttemptOutcome => {
    revertSuspension(suspension, now());
    deps.rearm();
    return 'reverted';
  };
  if (suspension.gate !== 'open') return 'reverted';
  try {
    if (await deps.pendingInputs()) return revert();
    if (suspension.gate !== 'open') return 'reverted';
    if (!deps.markClosing(attemptStart)) return revert();
    // Admitted work finishes on its own clock, including work whose HTTP
    // caller already disconnected; the response count proves nothing.
    // 受け付け済みの作業は自分のペースで終わる（HTTP 呼び出し元がすでに切断した作業も含む）。
    // レスポンスの数を数えても何の証明にもならない。
    const deadline = now() + waitMs;
    while (suspension.admittedWork > 0 && now() < deadline) {
      await sleep(WORK_POLL_MS);
    }
    if (suspension.admittedWork > 0 || deps.liveWork()) return revert();
    if (await deps.pendingInputs()) return revert();
    // Read through the refusal helper: the mark and any external
    // escalation happened inside calls TypeScript cannot narrow through.
    // 拒否コードのヘルパー経由で読む: マーク設定や外部からのエスカレーションは、TypeScript が
    // 型の絞り込み（narrowing）を追跡できない関数呼び出しの中で起きているため。
    // 【補足】直接 `suspension.gate !== 'closing'` と書くと、上の行で 'open' と比較済みのため
    // TypeScript が「gate は 'open' のまま」と誤推論して型エラーになる。
    if (suspensionRefusalCode(suspension) !== 'hosted_session_closing')
      return 'reverted';
    if ((await deps.beforeTeardown?.()) === false) return revert();
  } catch (cause) {
    // A failed eligibility dep must not strand the closing mark: before
    // the irreversible boundary the attempt reverts and rearms like any
    // other abandoned exit. The caller logs the rethrown cause.
    // 停止可否判定の依存関数が失敗しても closing マークを放置してはならない: 不可逆境界より前
    // なので、ほかの取りやめと同様に revert してタイマーを再設定する。再 throw した原因は
    // 呼び出し元がログに出す。
    revert();
    throw cause;
  }
  markSuspensionTeardown(suspension);
  for (;;) {
    try {
      await deps.teardown();
      deps.removeResident();
      clearSuspension(suspension);
      return 'suspended';
    } catch {
      suspension.teardownAttempts += 1;
      if (suspension.teardownAttempts >= retryCap) {
        deps.removeResident();
        escalateSuspension(suspension);
        return 'blocked';
      }
      // Precise retries of the same operations, backoff with jitter; the
      // cap bounds the wait, never proves the teardown did not happen.
      // 同じ操作を正確に再試行し、ジッター付きバックオフで待つ。上限は待ち時間を制限するだけで、
      // 後始末が起きなかったことを証明するものではない。
      // 【補足】待ち時間 = base × 2^(試行回数-1) × (1〜2 倍のランダム係数)。
      await sleep(
        Math.round(
          retryBaseMs * 2 ** (suspension.teardownAttempts - 1) * (1 + random()),
        ),
      );
    }
  }
}
