/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションに溜まった「wake 入力」（Monitor の観測通知、子エージェントの結果、
// チャネル入力、オートメーション、ループ発火など）を 1 件ずつターンとして実行させる組み込みスケジューラ
// （ポンプ）HostedMonitorWakeScheduler を実装する。保留中の入力はメモリに持たず毎回ジャーナルから読み直すので、
// 再起動しても同じ保留集合を再導出できる。
// - kick(): 新しい入力が来た/セッションが開いたときにポンプを 1 回走らせる（同時に 1 本だけ）
// - exclusive(): ポンプが走っていない間だけ処理を実行する排他区間（クラッシュ修復ルートなどで使用）
// - settlePendingMonitorInputs(): セッションのクローズ時に、未実行の通知入力をモデルを使わずキャンセル確定する
// 主な呼び出し元: hosted-harness-session/wake-scheduler.ts（new HostedMonitorWakeScheduler(...)）、
// hosted-harness-session/lifecycle-routes.ts・interaction-routes.ts（settlePendingMonitorInputs()、exclusive()）、
// hosted-harness-session/automation-routes.ts。実際のターン実行は hosted-monitor-wake-turn.ts が担う。
import { randomUUID } from 'node:crypto';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import type { ManagedSessionRecordSink } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-record-sink.js';
import { CHILD_NOTIFICATION_SOURCES } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { pendingSessionInputs } from './hosted-wake-intake.js';

// H3 of #12827: the embedded scheduler that makes a Monitor wake
// effective. A monitor observation commits its notification input and its
// `wake.requested` in one transaction; this pump turns that pending input
// into a runnable activation. A busy Session queues the input in the
// journal exactly like a channel or Goal input — the pump re-reads the
// journal, so nothing is held in memory and a restart re-derives the
// pending set. A Session that is blocked keeps its reminders pending and
// reports them accurately; a closing Session settles its notifications
// model-free on the close path. See
// docs/design/2026-10-03-managed-shell-monitor-runtime.md.
//
// 日本語
// #12827 の H3: Monitor の wake を実際に機能させる組み込みスケジューラ。モニターの観測は、通知入力と
// `wake.requested` を 1 つのトランザクションでコミットする。このポンプはその保留中の入力を実行可能な
// アクティベーションに変える。ビジーなセッションは、チャネルや Goal の入力とまったく同じように入力を
// ジャーナル上で待たせる — ポンプはジャーナルを読み直すので、メモリには何も保持せず、再起動しても
// 保留集合を再導出できる。ブロックされたセッションはリマインダーを保留したまま正確に報告し、
// クローズ中のセッションはクローズ経路で通知をモデルを使わずに確定させる。
// docs/design/2026-10-03-managed-shell-monitor-runtime.md を参照。

/** One pending notification, ready to be delivered to its turn. （保留中の通知 1 件。対応するターンに届ける準備ができたもの） */
export interface HostedMonitorWakeTurn {
  readonly turnId: string;
  readonly text: string;
  /** Original notification consumed by a successful crash continuation. （クラッシュ後の継続が成功したときに消費される、元の通知） */
  readonly notificationTurnId?: string;
  /**
   * The committed input's source (`monitor`, H6's `automation`, H5's
   * `channel`, or H4b's `child_agent`): an automation run settles from
   * its turn, and a child acceptance's evidence gets consumed after the
   * turn settles, which a monitor notification never owes. It also lets
   * a settle hook tell a channel turn apart.
   *
   * 日本語
   * コミットされた入力の発生元（`monitor`、H6 の `automation`、H5 の `channel`、H4b の `child_agent`）:
   * オートメーションの実行はそのターンから確定し、子の受理の証跡はターン確定後に消費される
   * （モニター通知にはその義務は無い）。また確定フックがチャネルのターンを区別するのにも使う。
   */
  readonly source?: string;
}

// 【補足】セッションの状態。idle: 実行可、busy: 別のターンが実行中（後で再試行）、blocked: 復旧待ち等で凍結中。
export type HostedMonitorWakeState = 'idle' | 'busy' | 'blocked';

/**
 * A durable-resource read that faulted after the Store's own retry: the
 * committed input is still owed, so the pump retries the read on its
 * cadence instead of parking the resident Session as terminally broken.
 *
 * 日本語
 * ストア自身の再試行の後でも失敗した永続リソースの読み取り: コミット済みの入力はまだ借りが残っているので、
 * ポンプは常駐セッションを終端的に壊れたものとして保留する代わりに、自分の周期で読み取りを再試行する。
 */
export class MonitorWakeTransientReadError extends Error {}

/**
 * Whether the wake turn's id already carries durable history. A previous
 * attempt that reached the transcript and died there left work behind —
 * exactly what its recovery paths own — while a fresh text re-drive would
 * mint a second user record and hand the model a transcript whose first
 * attempt's call was never answered.
 *
 * 日本語
 * wake ターンの ID が既に永続的な履歴を持っているかどうか。会話記録（transcript）まで到達して
 * そこで死んだ前回の試行は作業を残している — それはまさに復旧経路が受け持つものである — 一方で、
 * テキストで新たに再駆動すると 2 つ目のユーザー記録を作り、最初の試行の呼び出しに回答の無い
 * 会話記録をモデルに渡してしまう。
 */
export function wakeHasPriorAttempt(
  entries: ReadonlyArray<{ readonly daemonPromptId?: string }>,
  turnId: string,
): boolean {
  return entries.some((entry) => entry.daemonPromptId === turnId);
}

// 【補足】スケジューラが依存する操作の集合（依存性注入）。実装は hosted-harness-session/wake-scheduler.ts にある。
export interface HostedMonitorWakeDeps {
  /**
   * The oldest pending monitor notification with its envelope text, or
   * undefined when the Session owes none. Read failures must throw; a
   * durable resource fault throws as {@link MonitorWakeTransientReadError}
   * and the pump retries it on its cadence, while anything else reports
   * through {@link failed}.
   *
   * 日本語
   * 最も古い保留中のモニター通知とその封筒テキスト。セッションに借りが無ければ undefined。
   * 読み取りの失敗は例外を投げなければならない。永続リソースの障害は {@link MonitorWakeTransientReadError} として
   * 投げ、ポンプが自分の周期で再試行する。それ以外は {@link failed} を通じて報告される。
   */
  next(): Promise<HostedMonitorWakeTurn | undefined>;
  /**
   * The earliest future `notBefore` (epoch ms) among the pending wake
   * inputs that {@link next} skipped as not yet due, or undefined when
   * none is deferred. Read from the same journal pass as the last
   * {@link next} call, so the pump arms exactly one timer at that instant
   * instead of polling on its retry cadence. Optional: a Session with no
   * delayed-delivery producer omits it and the pump keeps its old
   * behavior. A kick (a new arm, a cancel, a load) re-evaluates.
   *
   * 日本語
   * {@link next} がまだ期限前としてスキップした保留中の wake 入力のうち、最も早い将来の `notBefore`（エポックミリ秒）。
   * 遅延されたものが無ければ undefined。直前の {@link next} 呼び出しと同じジャーナル読み取りから読むので、
   * ポンプは再試行周期でポーリングする代わりに、その時刻にタイマーをちょうど 1 つ張る。省略可能:
   * 遅延配信の生産者が無いセッションはこれを省略し、ポンプは従来どおりに振る舞う。
   * キック（新しいアーム、キャンセル、ロード）で再評価される。
   */
  deferUntil?(): number | undefined;
  /** Busy Sessions queue; blocked Sessions report their remainder. （ビジーなセッションは待ち行列に入れ、ブロックされたセッションは残りを報告する） */
  state(): HostedMonitorWakeState;
  /**
   * Runs the notification's text turn and settles the input's turnId, or
   * marks the owner blocked when the turn cannot settle. Returns 'busy'
   * when the owner took a turn synchronously between the pump's state
   * check and this call — the pump retries; 'held' when a durable owner
   * (a pending approval) holds the wait — the pump re-derives on its slow
   * cadence without blocking, leaving the resolve route usable and
   * observing the final Action itself; anything else must consume the
   * input (the pump verifies the settle before taking the next one).
   * 'recovery' says the turn stopped in a way the journal cannot prove
   * either way — its trackers settle it for cause, never re-run it. The
   * busy claim must be checked and taken synchronously at the top of the
   * call so a prompt route admission cannot interleave.
   *
   * 日本語
   * 通知のテキストターンを実行して入力の turnId を確定させるか、ターンが確定できなければ所有者をブロック状態にする。
   * ポンプの状態確認からこの呼び出しまでの間に所有者が同期的にターンを取った場合は 'busy' を返す — ポンプは再試行する。
   * 永続的な所有者（保留中の承認）が待機を保持している場合は 'held' — ポンプはブロックせずに遅い周期で再導出し、
   * 解決ルートを使える状態に保ちつつ最終的な Action を自ら観測する。それ以外は入力を消費しなければならない
   * （ポンプは次を取る前に確定を検証する）。'recovery' は、ターンがジャーナルでどちらとも証明できない形で止まったことを
   * 示す — その追跡者が理由付きで確定させ、決して再実行しない。ビジーの確保は、プロンプトルートの受付が
   * 割り込めないように、呼び出しの先頭で同期的に確認して取らなければならない。
   */
  runTurn(
    turn: HostedMonitorWakeTurn,
  ): Promise<'settled' | 'busy' | 'recovery' | 'held' | 'settled_incomplete'>;
  /** A failure the pump itself cannot recover: the owner decides. （ポンプ自身では回復できない失敗。所有者が判断する） */
  failed(cause: unknown): void;
  /**
   * A Session blocked on a crash whose settle could not finish — its
   * parked Runtime executions, the wake session's lease, the consume
   * write — re-arms forever with no other kick source. While present,
   * each blocked pump pass lets the owner retry that settle once, before
   * re-arming: the state is re-read after it, so a settle that landed
   * lets this very pass run the inputs it freed. Must not throw; a
   * failure leaves the state blocked and the retry falls to the next
   * pass (or to a load, which runs the same settle from the journal).
   *
   * 日本語
   * 確定を完了できなかったクラッシュでブロックされたセッション — 保留されたランタイム実行、wake セッションのリース、
   * 消費の書き込み — は、他にキックの発生源が無いまま永遠に再アームし続ける。これが存在する間、ブロックされた
   * ポンプの各パスは再アームの前に所有者にその確定を 1 回再試行させる: 状態はその後に読み直されるので、
   * 確定が成功すればまさにそのパスで解放された入力を実行できる。例外を投げてはならない。失敗すると状態は
   * ブロックのままで、再試行は次のパス（または同じ確定をジャーナルから実行するロード）に回る。
   */
  recoverBlocked?(): Promise<void>;
}

// 【補足】状態の意味:
// - inFlight: パス（pump）または exclusive の処理が実行中
// - pendingKick: 実行中にキックが来たことの記憶（終了後にもう 1 回走らせる）
// - retry: busy/blocked 時の再試行タイマー、deferTimer: 遅延入力の期限用タイマー
// - waiting/holds/outlasted: exclusive() の待ち手と、保持（hold）の通し番号、待ち切れなかった保持の番号
export class HostedMonitorWakeScheduler {
  private inFlight = false;
  private closed = false;
  private pendingKick = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  /**
   * The single deferral timer armed at the earliest future `notBefore`.
   * Separate from the busy/blocked retry so a due input's short retry is
   * never held behind a far-future wakeup; cleared at the top of every
   * pass (a kick re-derives) and on close.
   *
   * 日本語
   * 最も早い将来の `notBefore` に張る唯一の遅延タイマー。busy/blocked の再試行とは別にしているので、
   * 期限の来た入力の短い再試行が遠い将来の起床の後ろで待たされることはない。各パスの先頭（キックが再導出する）と
   * クローズ時にクリアされる。
   */
  private deferTimer: ReturnType<typeof setTimeout> | undefined;
  /** Callers of {@link exclusive} waiting for the pass in flight. （パス実行中の完了を待っている {@link exclusive} の呼び出し元） */
  private readonly waiting: Array<(granted: boolean) => void> = [];
  /** Counts every hold of the pump: a pass, or exclusive work. （ポンプの保持（パスまたは排他処理）の回数を数える） */
  private holds = 0;
  /** The hold in flight when a waiter's wait last ran out. （待ち手の待機が最後に時間切れになったときに実行中だった保持） */
  private outlasted = -1;

  constructor(
    private readonly deps: HostedMonitorWakeDeps,
    private readonly retryMs = 500,
    // A held wait's owner decides on a human timescale: re-derive on a slow
    // cadence rather than the busy retry's, so the pump observes the final
    // Action without hammering the Store behind an approval.
    // 【補足】（上の 3 行の訳）保持された待機の所有者は人間の時間尺度で判断する: ビジー再試行ではなく遅い周期で
    // 再導出することで、承認の裏でストアを叩き続けることなく、ポンプが最終的な Action を観測できる。
    // 【補足】デフォルト引数で前の引数 retryMs を参照できる（retryMs * 30 = 既定で 15 秒）。
    private readonly holdRetryMs = retryMs * 30,
  ) {}

  /**
   * An observation notification landed (or a Session just opened): try to
   * deliver what's pending. Idempotent — one pump per Session at a time,
   * and a kick that lands mid-pump is remembered for the one after it, so
   * a notification committed while this pump's last read ran is never
   * swallowed with it.
   *
   * 日本語
   * 観測の通知が届いた（またはセッションが開いた）: 保留中のものを配信しようとする。冪等 — セッションごとに
   * 同時に 1 つのポンプだけで、ポンプの途中に来たキックは次の回のために記憶されるので、このポンプの最後の読み取りの
   * 最中にコミットされた通知がそれと一緒に飲み込まれることはない。
   * 【補足】`void this.pump()` は Promise を待たずに投げっぱなしにする書き方（fire-and-forget）。
   * エラーは .catch で deps.failed() に渡し、.finally で release() する。
   */
  kick(): void {
    if (this.closed) return;
    if (this.inFlight) {
      this.pendingKick = true;
      return;
    }
    this.inFlight = true;
    this.holds += 1;
    void this.pump()
      .catch((cause: unknown) => {
        this.deps.failed(cause);
        // A pass that dies while its owner is blocked — a crash residue's
        // settle meeting a transient fault — must not take the reminders
        // with it: the blocked cycle re-arms itself, or only a reload
        // would ever run the same settle again.
        // 【補足】（上の 4 行の訳）所有者がブロック中に死んだパス — クラッシュの残骸の確定が一時的な障害に遭った —
        // はリマインダーを道連れにしてはならない: ブロックのサイクルは自身を再アームする。さもなければ、
        // 同じ確定を再び実行するのはリロードだけになってしまう。
        if (!this.closed && this.deps.state() === 'blocked') {
          this.armRetry();
        }
      })
      .finally(() => this.release());
  }

  /**
   * Runs `work` while no pass is in flight and none can start. A caller
   * that settles the inputs a pass reads (the reconcile route's crash
   * repair) would otherwise finish inside one of the pass's awaits, and
   * the pass would act on an input already consumed (#14538). A pass in
   * flight hands over to the first waiter when it returns, before any
   * remembered kick starts another; one that outlasts `waitMs` (a live
   * turn, a slow Store or Broker call) keeps the pump, and `work` never
   * runs. Kicks that land meanwhile are remembered for the pass after it.
   * Once a waiter's wait runs out, the hold in flight at that moment is not
   * waited for again: a stalled pass costs its callers one wait, not one
   * each. Closing the pump lets its waiters go without their work, and a
   * closed pump's pass in flight is waited for by nobody: its Session is
   * going away. With no pass in flight none can start, so the work still
   * runs.
   *
   * 日本語
   * パスが実行中でなく、かつ開始もできない間に `work` を実行する。パスが読む入力を確定させる呼び出し元
   * （reconcile ルートのクラッシュ修復）は、そうしないとパスの await の途中で完了してしまい、パスが既に消費された
   * 入力に対して動いてしまう（#14538）。実行中のパスは、戻ったとき、記憶されたキックが次を開始するより前に
   * 最初の待ち手へ引き渡す。`waitMs` を超えて続くパス（実行中のターン、遅いストアやブローカー呼び出し）は
   * ポンプを保持し続け、`work` は実行されない。その間に来たキックは次のパスのために記憶される。
   * 待ち手の待機が一度時間切れになると、その時点で実行中だった保持は二度と待たれない: 止まったパスは
   * 呼び出し元たちに 1 回ずつではなく合計 1 回の待機しか課さない。ポンプをクローズすると待ち手は work なしで解放され、
   * クローズ済みのポンプの実行中のパスは誰にも待たれない: そのセッションは消えていくところだからである。
   * 実行中のパスが無ければ新たに開始もできないので、work はそのまま実行される。
   */
  async exclusive(work: () => Promise<void>, waitMs: number): Promise<void> {
    if (this.inFlight) {
      if (this.closed || this.outlasted === this.holds) return;
      const granted = await new Promise<boolean>((resolve) => {
        const take = (granted: boolean) => {
          clearTimeout(timer);
          resolve(granted);
        };
        const timer = setTimeout(() => {
          const at = this.waiting.indexOf(take);
          if (at !== -1) this.waiting.splice(at, 1);
          this.outlasted = this.holds;
          resolve(false);
        }, waitMs);
        timer.unref();
        this.waiting.push(take);
      });
      if (!granted) return;
    } else {
      this.inFlight = true;
      this.holds += 1;
    }
    try {
      await work();
    } finally {
      this.release();
    }
  }

  /**
   * The owner is going away: stop every future pump, so nothing starts a
   * turn while the Session drains and closes.
   *
   * 日本語
   * 所有者が消えようとしている: 以後のポンプをすべて止め、セッションが排出・クローズする間にターンを開始させない。
   */
  close(): void {
    this.closed = true;
    if (this.retry !== undefined) clearTimeout(this.retry);
    this.retry = undefined;
    this.clearDeferral();
    for (const take of this.waiting.splice(0)) take(false);
  }

  // 【補足】ポンプ本体。保留中の入力が無くなるか、ビジー・ブロック・期限待ちで止まるまで、
  // 「状態確認 → next() で最古の入力を読む → runTurn() で実行 → next() を読み直して消費を検証」を繰り返す。
  private async pump(): Promise<void> {
    // A pass re-derives the pending set, so any deferral armed by the
    // previous pass is stale until this one decides anew.
    // 【補足】（上の 2 行の訳）パスは保留集合を再導出するので、前のパスが張った遅延は、このパスが改めて決めるまで古い。
    this.clearDeferral();
    for (;;) {
      if (this.closed) return;
      const state = this.deps.state();
      // A transiently blocked Session — an MCP or Hook operation in
      // flight, or an activation that has not come up yet — has no other
      // kick source, so the reminder arms its own retry here too. A
      // crash-blocked one gets its settle retried first: when it lands,
      // this same pass runs what it freed instead of waiting a cycle.
      // 【補足】（上の 5 行の訳）一時的にブロックされたセッション — MCP やフックの操作が実行中、またはアクティベーションが
      // まだ立ち上がっていない — には他のキック発生源が無いので、ここでもリマインダーが自身の再試行を張る。
      // クラッシュでブロックされたものはまず確定を再試行する: それが成功すれば、1 サイクル待たずにこのパスで解放分を実行する。
      if (state === 'blocked') {
        if (this.deps.recoverBlocked === undefined) {
          this.armRetry();
          return;
        }
        await this.deps.recoverBlocked();
        if (this.deps.state() === 'blocked') {
          this.armRetry();
          return;
        }
      }
      let next: HostedMonitorWakeTurn | undefined;
      try {
        next = await this.deps.next();
      } catch (cause) {
        // A faulting envelope read is owed the same retry cadence as a
        // busy Session: the durable input stays pending, and everything
        // the pump would have parked on heals without a detach.
        // 【補足】（上の 3 行の訳）封筒の読み取り障害には、ビジーなセッションと同じ再試行周期を与える: 永続的な入力は
        // 保留のまま残り、ポンプが保留させたであろうものはすべてデタッチなしで回復する。
        if (cause instanceof MonitorWakeTransientReadError) {
          this.armRetry();
          return;
        }
        throw cause;
      }
      if (next === undefined) {
        this.deferIfPending();
        return;
      }
      if (state === 'busy' || this.deps.state() === 'busy') {
        this.armRetry();
        return;
      }
      const outcome = await this.deps.runTurn(next);
      if (outcome === 'busy') {
        this.armRetry();
        return;
      }
      // A held wait belongs to its durable owner (a pending approval): no
      // busy retry and no settle-verify — but the durable Action decides
      // in this process, so the pump re-derives on the slow cadence and
      // settles the ended wait itself instead of waiting for a new input.
      // 【補足】（上の 4 行の訳）保持された待機は永続的な所有者（保留中の承認）のもの: ビジー再試行も確定の検証もしない —
      // しかし永続的な Action はこのプロセス内で決まるので、ポンプは遅い周期で再導出し、新しい入力を待つ代わりに
      // 終わった待機を自ら確定させる。
      if (outcome === 'held') {
        this.armRetry(this.holdRetryMs);
        return;
      }
      // runTurn must have consumed the input: re-reading the journal is
      // the only honest check, and consuming is what lets the next
      // notification's turn begin. When the owner's own settle path went
      // blocked meanwhile — a crash residue its consume write could not
      // finish — that accurate blocked is where this pump stops: it keeps
      // its own reminder armed, so the settle is retried instead of
      // waiting for a reload or another caller to kick. Anything else
      // that leaves the input in place is a programming error and is
      // thrown.
      // 【補足】（上の 9 行の訳）runTurn は入力を消費していなければならない: ジャーナルを読み直すのが唯一の正直な確認であり、
      // 消費こそが次の通知のターンを開始させる。その間に所有者自身の確定経路がブロックに転じた場合
      // — 消費の書き込みを完了できなかったクラッシュの残骸 — その正確なブロック状態でこのポンプは止まる:
      // 自身のリマインダーを張ったままにするので、リロードや他の呼び出し元のキックを待たずに確定が再試行される。
      // それ以外で入力が残っているのはプログラミングエラーであり、例外を投げる。
      let again: HostedMonitorWakeTurn | undefined;
      try {
        again = await this.deps.next();
      } catch (cause) {
        // The settle-verify read walks the same durable path as the intake
        // read: a transient fault there owes the retry cadence too, or the
        // Session latches blocked behind a verified settle (R10 P2).
        // 【補足】（上の 3 行の訳）確定検証の読み取りは受付時の読み取りと同じ永続経路を辿る: そこでの一時的な障害にも
        // 再試行周期を与えなければ、検証済みの確定の裏でセッションがブロックに固定されてしまう（R10 P2）。
        if (cause instanceof MonitorWakeTransientReadError) {
          this.armRetry();
          return;
        }
        throw cause;
      }
      if (again?.turnId === next.turnId) {
        if (this.deps.state() === 'blocked') {
          this.armRetry();
          return;
        }
        throw new Error(
          `Monitor wake turn ${next.turnId} did not consume its input.`,
        );
      }
      if (again === undefined) {
        // A pass that ended blocked over an input its read no longer
        // returns (a stopped Session's message turn) owes the same
        // reminder, or only an unrelated kick retries that settle.
        // 【補足】（上の 3 行の訳）読み取りがもう返さない入力（停止したセッションのメッセージターン）を巡ってブロックで終わった
        // パスも同じリマインダーを負う。さもないと無関係なキックだけがその確定を再試行することになる。
        if (this.deps.state() === 'blocked') this.armRetry();
        else this.deferIfPending();
        return;
      }
    }
  }

  /** The pass or exclusive caller in flight is done: hand over, or idle. （実行中のパスまたは排他処理の呼び出し元が終わった: 次の待ち手に引き渡すか、アイドルに戻る） */
  private release(): void {
    const next = this.waiting.shift();
    if (next !== undefined) {
      this.holds += 1;
      next(true);
      return;
    }
    this.inFlight = false;
    if (this.pendingKick && !this.closed) {
      this.pendingKick = false;
      this.kick();
    }
  }

  // 【補足】再試行タイマーを（まだ張られていなければ）張る。unref() でこのタイマーだけではプロセスを生かし続けない。
  private armRetry(delayMs = this.retryMs): void {
    if (this.retry !== undefined) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.kick();
    }, delayMs);
    this.retry.unref();
  }

  /**
   * Nothing is due: if a pending input is deferred to a future instant,
   * arm exactly one timer there instead of polling. An overdue or absent
   * deferral arms nothing — the next kick re-derives. The timer shares no
   * slot with the busy/blocked retry, so a due input is never held behind
   * a far-future wakeup.
   *
   * 日本語
   * 期限の来たものが無い: 保留中の入力が将来の時刻まで遅延されていれば、ポーリングする代わりにそこへタイマーを
   * ちょうど 1 つ張る。期限切れ、または遅延が無ければ何も張らない — 次のキックが再導出する。このタイマーは
   * busy/blocked の再試行と枠を共有しないので、期限の来た入力が遠い将来の起床の後ろで待たされることはない。
   */
  private deferIfPending(): void {
    // A close that lands mid-pass must not leave a timer armed behind it.
    // （上の行の訳）パスの途中で来たクローズの後ろにタイマーを張ったままにしてはならない。
    if (this.closed) return;
    const until = this.deps.deferUntil?.();
    if (until === undefined) return;
    const delay = Math.max(0, until - Date.now());
    this.clearDeferral();
    this.deferTimer = setTimeout(() => {
      this.deferTimer = undefined;
      this.kick();
    }, delay);
    this.deferTimer.unref();
  }

  private clearDeferral(): void {
    if (this.deferTimer !== undefined) clearTimeout(this.deferTimer);
    this.deferTimer = undefined;
  }
}

/**
 * The unadmittable path: a monitor or child-agent notification that never
 * ran a turn settles cancelled without a model turn, under the turn-result
 * record's own idempotency key. Called on the close path so no wedged
 * notification parks the Session as `hosted_turn_recovery_required` at its
 * next open. A notification whose wake turn already started belongs to the
 * recovery fleet, never to a `cancelled` line on top of a turn that ran.
 *
 * 日本語
 * 受付不可能な経路: ターンを一度も実行しなかったモニターや子エージェントの通知を、ターン結果レコード自身の
 * 冪等キーの下で、モデルのターンなしにキャンセルとして確定させる。クローズ経路で呼ばれるので、
 * 詰まった通知が次のオープン時にセッションを `hosted_turn_recovery_required` として保留させることはない。
 * wake ターンが既に開始した通知は復旧側の担当であり、実行されたターンの上に `cancelled` の行を重ねることは決してない。
 * 【補足】戻り値はキャンセル確定させた入力の件数。
 */
export async function settlePendingMonitorInputs(params: {
  readonly authority: LocalManagedSessionAuthority;
  readonly sink: ManagedSessionRecordSink;
  readonly sessionId: string;
  readonly cwd: string;
  /** The notification sources to settle; H5 adds `channel`, H6 adds
   * `automation`, and #13803 adds `workflow` to the monitor family. （確定させる通知の発生元。H5 が `channel` を、H6 が `automation` を、#13803 が `workflow` をモニター系に追加する） */
  readonly sources?: readonly string[];
  /** Why the inputs never ran; a close by default. （入力が実行されなかった理由。既定はクローズ） */
  readonly stopReason?: string;
}): Promise<number> {
  const sources = params.sources ?? ['monitor', ...CHILD_NOTIFICATION_SOURCES];
  // The whole committed prefix, not a bounded page: a notification input
  // lands late in the log, and `readEvents()` alone would stop at the
  // default page and leave the Session's owed inputs unsettled — which is
  // exactly the wedge this close-path settle exists to prevent.
  // 【補足】（上の 4 行の訳）上限付きのページではなく、コミット済みの先頭からすべてを読む: 通知入力はログの後ろの方に
  // 届くので、`readEvents()` だけでは既定のページで止まり、セッションが負う入力を未確定のまま残してしまう —
  // それこそが、このクローズ経路の確定が防ぐために存在する詰まりである。
  const authority = params.authority;
  const queued = pendingSessionInputs(
    authority.eventsInSequenceRange(1, authority.committedSequence),
  ).filter((input) => sources.includes(input.source));
  // A close over no such input pays no transcript projection at all: every
  // close path induced by an attached Session would otherwise page the
  // whole committed prefix.
  // 【補足】（上の 3 行の訳）該当する入力が無いクローズは会話記録の投影の費用を一切払わない: さもないと、
  // 接続されたセッションが引き起こすすべてのクローズ経路が、コミット済みの先頭全体をページングすることになる。
  if (queued.length === 0) {
    return 0;
  }
  const attempted = await params.sink.project();
  const pending = queued.filter(
    (input) => !wakeHasPriorAttempt(attempted, input.turnId),
  );
  for (const input of pending) {
    const settle: ChatRecord = {
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: params.sessionId,
      timestamp: new Date().toISOString(),
      type: 'system',
      cwd: params.cwd,
      version: 'hosted-harness/1',
      subtype: 'turn_result',
      systemPayload: {
        promptId: input.turnId,
        state: 'cancelled',
        stopReason: params.stopReason ?? 'session_closing',
        endedAt: Date.now(),
      },
    };
    await params.sink.write(settle);
  }
  return pending.length;
}
