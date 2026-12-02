/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed セッションを 1 つの単位として開く（openManagedSession）。
// ジャーナル（書き込み権を持つ writer）、イベント本文を置くリソースストア、レコーダーが書き込む sink を組み立て、
// アクティベーション（このワーカーがセッションを進めているという宣言）をインストールし、リースを定期更新する。
// 返す ManagedSession は、アクティベーションの解放・置き換え・クローズ（writer の封印 seal）を提供する。
// 主な呼び出し元: packages/core/src/config/config.ts（ローカルの managed セッション）、
// packages/cli/src/serve/hosted-harness-session/session-open.ts（ホスト型セッション）。
import { randomUUID } from 'node:crypto';
import {
  LocalManagedSessionAuthority,
  activationAlreadyInstalledError,
} from './managed-session-authority.js';
import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import { ManagedSessionRecordSink } from './managed-session-record-sink.js';
import type { SessionWriterLease } from '../services/session-writer-lease.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import {
  ManagedSessionCommitRejectedError,
  type ManagedSessionCommitProof,
  type ManagedSessionJournalStore,
  type ManagedSessionResourceStore,
} from './managed-session-storage.js';
import type {
  ManagedSessionDurableRef,
  ManagedSessionKey,
  ManagedSessionSubject,
} from './managed-session-records.js';
import {
  ManagedSessionAppendUnsettledError,
  ManagedSessionRecordError,
} from './managed-session-records.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('MANAGED_SESSION_ASSEMBLY');

/**
 * Keeps the installed activation's horizon ahead of a reader while the worker
 * is alive. The install stamps a fixed expiry, so without renewal a session
 * that outlives its lease reads as abandoned behind a live writer lock.
 * Renewal failures are retried on the next tick; a durable write failure
 * already fences new appends. A renewal that is still in flight owns the next
 * attempt: queueing another one behind a stalled Store call would grow the
 * backlog for the whole outage.
 *
 * A stopped writer cannot renew again, and a persistent non-recoverable
 * failure repeats the same rejection every interval for the rest of the
 * process's life, so both end the loop. Two refusals are recoverable and keep
 * retrying instead: an unsettled append (the store may settle it later) and a
 * rejected commit (the store rolled the attempt back and the authority does
 * not latch a write failure behind it). Both clear the count, so the cap
 * measures consecutive refusals; three of them span one full lease
 * (`leaseDurationMs / 3` per attempt), past which the activation cannot be
 * kept ahead of a reader anyway.
 *
 * 日本語
 * ワーカーが生きている間、インストール済みアクティベーションの有効期限（horizon）を読み手より先に保つ。
 * インストール時に固定の有効期限が刻まれるので、更新しなければ、リースより長く生きたセッションは、書き込みロックが
 * 生きているにもかかわらず「放棄された」と読まれてしまう。更新失敗は次のティックで再試行する。永続書き込みの失敗は
 * 既に新しい追記をフェンスしている。実行中の更新があれば、それが次の試行を担う: 停滞したストア呼び出しの後ろに
 * もう 1 つキューイングすると、障害の間ずっとバックログが増えてしまう。
 *
 * 停止した writer は二度と更新できず、回復不能な失敗が続く場合はプロセスの残りの生存期間中ずっと同じ拒否が
 * 毎回繰り返されるので、どちらもループを終了させる。2 種類の拒否は回復可能として再試行を続ける: 未確定の追記
 * （ストアが後で確定させる可能性がある）と、拒否されたコミット（ストアが試行をロールバックし、authority は
 * その背後で書き込み失敗をラッチしない）。どちらもカウントをクリアするので、上限は連続した拒否を数える。
 * 3 回で 1 リース期間全体（1 試行あたり `leaseDurationMs / 3`）に及び、それを過ぎるとどのみちアクティベーションを
 * 読み手より先に保てない。
 */
const MAX_RENEWAL_FAILURES = 3;

// 【補足】リース期間の 1/3 ごとに setInterval で renewActivation を呼ぶ。同時実行は 1 件まで（inFlight）。
// timer.unref() により、このタイマーだけが残ってもプロセス終了を妨げない。stop() は実行中の更新の完了を待てる Promise を返す。
function startActivationRenewal(
  authority: LocalManagedSessionAuthority,
  leaseDurationMs: number,
): { stop: () => Promise<void> } {
  const intervalMs = Math.max(Math.floor(leaseDurationMs / 3), 1);
  let inFlight: Promise<void> | undefined;
  let failures = 0;
  let stopped = false;
  const timer = setInterval(() => {
    if (inFlight || stopped) return;
    inFlight = authority
      .renewActivation({ leaseDurationMs })
      .then(() => {
        if (!stopped) failures = 0;
      })
      .catch((error: unknown) => {
        if (stopped) return;
        if (
          error instanceof ManagedSessionAppendUnsettledError ||
          error instanceof ManagedSessionCommitRejectedError
        ) {
          // Both are recoverable: the store may still settle the append, and a
          // rollbackable commit rejection leaves the writer writable (the
          // authority rethrows it before latching a write failure). A later
          // tick can renew once the store recovers, so neither may count
          // toward the permanent stop. Clearing the count keeps the cap
          // measuring consecutive refusals rather than a process lifetime.
          // どちらも回復可能: ストアはまだ追記を確定させる可能性があり、ロールバック可能なコミット拒否は
          // writer を書き込み可能なまま残す（authority は書き込み失敗をラッチする前にそれを再送出する）。
          // ストアが回復すれば後のティックで更新できるので、どちらも恒久停止のカウントに含めてはならない。
          // カウントをクリアすることで、上限はプロセス生存期間の累計ではなく連続した拒否を数え続ける。
          failures = 0;
          debugLogger.debug(
            'Managed Session activation renewal deferred',
            describeRenewalError(error),
          );
          return;
        }
        debugLogger.debug(
          'Managed Session activation renewal failed',
          describeRenewalError(error),
        );
        failures += 1;
        if (authority.writesStopped || failures >= MAX_RENEWAL_FAILURES) {
          debugLogger.warn(
            'Managed Session activation renewal stopped',
            authority.writesStopped
              ? 'the writer stopped accepting appends'
              : `${failures} consecutive failures`,
          );
          stopped = true;
          clearInterval(timer);
        }
      })
      .finally(() => {
        inFlight = undefined;
      });
  }, intervalMs);
  timer.unref();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
      return inFlight ?? Promise.resolve();
    },
  };
}

function describeRenewalError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Rejects a close whose activation release and writer seal both failed.
 *
 * `errors` keeps both failures. The seal failure is the one that says what
 * state the writer was left in, so a caller that classifies a close failure
 * (a writer conflict, a lost writer) reads `sealError` rather than this
 * wrapper, whose own class names neither.
 *
 * 日本語
 * アクティベーションの解放と writer の封印（seal）の両方が失敗したクローズを拒否する。
 *
 * `errors` は両方の失敗を保持する。writer がどの状態で残されたかを示すのは封印の失敗の方なので、クローズの失敗を
 * 分類する呼び出し側（writer の競合、writer の喪失）は、どちらのクラス名も表さないこのラッパーではなく
 * `sealError` を読む。
 */
export class ManagedSessionCloseError extends AggregateError {
  constructor(
    readonly sealError: unknown,
    readonly releaseError: unknown,
  ) {
    super(
      [sealError, releaseError],
      `Managed Session close failed to seal the writer (${describeRenewalError(sealError)}) after releasing the activation failed (${describeRenewalError(releaseError)})`,
    );
    this.name = 'ManagedSessionCloseError';
  }
}

// 【補足】openManagedSession のオプション。runtimeBaseDir/sessionId/transcriptPath はローカル保存先、
// sessionKey はテナント・ワークスペース・セッションの識別、cwd/version はレコードの共通情報。
export interface OpenManagedSessionOptions {
  readonly runtimeBaseDir: string;
  readonly sessionId: string;
  readonly transcriptPath: string;
  readonly sessionKey: ManagedSessionKey;
  readonly cwd: string;
  readonly version: string;
  /** Supplied when creating a session; omitted when reopening one. （セッション作成時に指定し、再オープン時は省略する。） */
  readonly create?: {
    readonly definitionRef: ManagedSessionDurableRef;
    readonly rootSnapshotRef: ManagedSessionDurableRef;
    readonly createdBy: string;
  };
  /** Create requests fail when the durable authority already exists. （永続 authority が既に存在する場合、作成要求を失敗させる。） */
  readonly requireNew?: boolean;
  /**
   * Keeps the Stage H resources that opening verified for the caller to take;
   * see `LocalManagedSessionAuthority.takeVerifiedExtensionResources`.
   *
   * 日本語
   * オープン時に検証した Stage H のリソースを、呼び出し側が取り出せるよう保持する。
   * `LocalManagedSessionAuthority.takeVerifiedExtensionResources` を参照。
   */
  readonly retainVerifiedResources?: boolean;
  /**
   * Identifies the worker advancing the session. Opening installs an activation
   * under this identity, because a writer that opens the log is by definition
   * the party advancing it, and only an activation lets a Harness append.
   *
   * 日本語
   * セッションを進めるワーカーを識別する。オープン時にこの識別でアクティベーションをインストールする。
   * ログを開く writer は定義上それを進める当事者であり、Harness が追記できるのはアクティベーションがある場合だけだから。
   */
  readonly workerId: string;
  /**
   * How long the installed activation claims to stay live. Required because the
   * format records a horizon and the policy belongs to the caller: nothing here
   * knows how long that worker is supervised for.
   *
   * 日本語
   * インストールするアクティベーションが生存を主張する期間。必須なのは、形式が有効期限を記録し、その方針は
   * 呼び出し側に属するため: ここではそのワーカーがどれだけの期間監督されるかを知り得ない。
   */
  readonly activationLeaseDurationMs: number;
  /** Overrides local JSONL persistence for hosted deployments. （ホスト型デプロイ用に、ローカル JSONL による永続化を置き換える。） */
  readonly journalStore?: ManagedSessionJournalStore;
  /** Overrides local resource files for hosted deployments. （ホスト型デプロイ用に、ローカルのリソースファイルを置き換える。） */
  readonly resourceStore?: ManagedSessionResourceStore;
  /**
   * An already-held writer to adopt instead of acquiring one.
   *
   * Two writers for one session cannot coexist, so a caller that already owns
   * the session's writer hands it in. Its owner keeps the lifecycle: `close()`
   * then leaves the lease alone rather than sealing it.
   *
   * 日本語
   * 取得する代わりに引き継ぐ、既に保持されている writer。
   *
   * 1 つのセッションに 2 つの writer は共存できないので、既にセッションの writer を所有する呼び出し側はそれを渡す。
   * ライフサイクルは所有者が持ち続ける: `close()` はリースを封印せずにそのまま残す。
   */
  readonly lease?: SessionWriterLease;
}

// 【補足】開いたセッションのハンドル。authority（ジャーナルへの唯一の書き込み窓口）、resources、sink、
// 現在のアクティベーションと、ライフサイクル操作を持つ。
export interface ManagedSession {
  readonly authority: LocalManagedSessionAuthority;
  readonly resources: ManagedSessionResourceStore;
  readonly sink: ManagedSessionRecordSink;
  /** The activation currently advancing this session. （現在このセッションを進めているアクティベーション。） */
  readonly activation: {
    readonly activationId: string;
    readonly epoch: number;
  };
  /**
   * Records that this activation stopped advancing the session.
   *
   * Separate from `close()` because it must land after the last record and
   * before the writer is sealed: a record naming a released activation is
   * refused by the fence.
   *
   * 日本語
   * このアクティベーションがセッションを進めるのを止めたことを記録する。
   *
   * `close()` と分かれているのは、最後のレコードの後かつ writer の封印前に書く必要があるため: 解放済みの
   * アクティベーションを名指すレコードはフェンスに拒否される。
   */
  releaseActivation(): Promise<void>;
  /**
   * Stops the activation renewal and resolves once the in-flight renewal
   * settles. Await it OUTSIDE the authority's serial queue: the renewal
   * itself runs inside that queue, so waiting from within would deadlock.
   * Suspension uses this to end renewal before releasing the activation
   * and sealing, without `close()`'s all-or-nothing error aggregation.
   *
   * 日本語
   * アクティベーションの更新を停止し、実行中の更新が確定したら解決する。authority の直列キューの「外側」で
   * await すること: 更新自体がそのキュー内で動くので、内側から待つとデッドロックする。サスペンドはこれを使って、
   * `close()` のすべてか無かのエラー集約なしに、アクティベーション解放と封印の前に更新を終わらせる。
   */
  stopRenewal(): Promise<void>;
  // 【補足】所有権の受け渡し準備: 更新を止め、アクティベーションを解放し、コミット位置の証明を返す
  // （次の writer が引き継ぎ時に検証する）。引き継いだ（adopted）writer では不可。
  prepareOwnershipRelease(): Promise<ManagedSessionCommitProof>;
  /**
   * Releases the current activation and installs a successor. The next Harness
   * handle must present the returned identity; the sink names it automatically.
   * The successor's ID is random unless `activationId` names it. Hosted Hook
   * release reads a random successor as a load that may own a Hook Runtime,
   * so a successor that never acquires one carries a `hook_operation` subject
   * or the ID `managedHookRestoreActivationId` derives. A named ID must be new
   * to the log; a repeat is refused before the current activation is released.
   *
   * 日本語
   * 現在のアクティベーションを解放し、後継をインストールする。次の Harness ハンドルは返された識別を提示しなければ
   * ならない。sink は自動的にそれを名指す。後継の ID は `activationId` で指定しない限りランダム。ホスト型 Hook の
   * 解放処理はランダムな後継を「Hook ランタイムを所有しうるロード」と読むので、ランタイムを一度も取得しない後継は
   * `hook_operation` サブジェクトか、`managedHookRestoreActivationId` が導出する ID を持つ。指定 ID はログにとって
   * 新規でなければならず、重複は現在のアクティベーションを解放する前に拒否される。
   */
  replaceActivation(
    subject?: ManagedSessionSubject,
    activationId?: string,
  ): Promise<{
    readonly activationId: string;
    readonly epoch: number;
  }>;
  /**
   * Seals the writer, leaving the at-rest barrier in place. Omit activation
   * release only when an external permanent lifecycle fence forbids appends.
   * When both the release and the seal fail, the close rejects with a
   * `ManagedSessionCloseError`; otherwise with the failure itself.
   *
   * 日本語
   * writer を封印し、保存時のバリア（at-rest barrier）を残す。アクティベーションの解放を省略するのは、外部の恒久的な
   * ライフサイクルフェンスが追記を禁じている場合だけにすること。解放と封印の両方が失敗した場合は
   * `ManagedSessionCloseError` で、それ以外はその失敗自体でクローズが拒否される。
   */
  close(options?: { readonly releaseActivation?: boolean }): Promise<void>;
}

/**
 * Opens a Managed session as one unit: the writer, the resource store that
 * holds event bodies, and the sink a recorder writes through.
 *
 * The pieces were built separately and each verified on its own, but a caller
 * assembling them by hand could easily get the lifecycle wrong -- releasing the
 * writer instead of sealing it, or pointing the store at a different root than
 * the reader. Composing them here keeps those decisions in one place.
 *
 * 日本語
 * managed セッションを 1 つの単位として開く: writer、イベント本文を保持するリソースストア、レコーダーが
 * 書き込む sink。
 *
 * 各部品は別々に作られ、それぞれ単独で検証されているが、呼び出し側が手で組み立てるとライフサイクルを
 * 簡単に間違えうる — writer を封印する代わりに解放してしまう、ストアを読み手と異なるルートに向けてしまう、など。
 * ここで合成することで、そうした判断を 1 か所にまとめる。
 *
 * 【補足】手順: 1. リソースストアとジャーナルストアを用意（指定がなければローカル実装）しジャーナルを開く
 * 2. authority を開く（失敗したらジャーナルを abort） 3. ランダム ID でアクティベーションをインストール
 * 4. sink を作成 5. 更新タイマーを開始 6. ハンドルを返す。
 */
export async function openManagedSession(
  options: OpenManagedSessionOptions,
): Promise<ManagedSession> {
  if (options.journalStore !== undefined && options.lease !== undefined) {
    throw new ManagedSessionRecordError(
      'journalStore and an adopted local lease cannot be supplied together.',
    );
  }
  const resources =
    options.resourceStore ??
    LocalManagedSessionResourceStore.create({
      runtimeBaseDir: options.runtimeBaseDir,
      sessionKey: options.sessionKey,
    });
  const adopted = options.lease !== undefined;
  const journalStore =
    options.journalStore ??
    new LocalJsonlManagedSessionJournalStore({
      runtimeBaseDir: options.runtimeBaseDir,
      sessionId: options.sessionId,
      transcriptPath: options.transcriptPath,
      requireNew: options.requireNew,
      ...(options.lease === undefined ? {} : { lease: options.lease }),
    });
  const journal = await journalStore.open({ sessionKey: options.sessionKey });
  let authority: LocalManagedSessionAuthority;
  try {
    authority = await LocalManagedSessionAuthority.open({
      journal,
      sessionKey: options.sessionKey,
      cwd: options.cwd,
      version: options.version,
      resources,
      ...(options.create === undefined ? {} : { create: options.create }),
      ...(options.requireNew === true ? { requireNew: true } : {}),
      ...(options.retainVerifiedResources === true
        ? { retainVerifiedResources: true }
        : {}),
      // A takeover proves the sealed writer's commit position before this
      // authority may advance the log.
      // 引き継ぎ（takeover）では、この authority がログを進める前に、封印された writer のコミット位置を証明させる。
      ...(journal.takeoverCommitProof === undefined
        ? {}
        : { expectedCommitProof: journal.takeoverCommitProof }),
    });
  } catch (cause) {
    // An adopted writer is not ours to end: releasing it would pull the lease
    // out from under its owner. One we acquired must be released, since sealing
    // an unopened session leaves a barrier with nothing behind it and leaving it
    // held blocks every later attempt.
    // 引き継いだ writer を終わらせるのはこちらの役目ではない: 解放すると所有者の足元からリースを奪ってしまう。
    // 自分で取得したものは解放しなければならない。開いていないセッションを封印すると背後に何もないバリアが残り、
    // 保持したままにすると後のすべての試行をブロックするため。
    await journal.abort().catch(() => undefined);
    throw cause;
  }

  let activation: { activationId: string; epoch: number };
  try {
    activation = await authority.installActivation({
      activationId: randomUUID(),
      workerId: options.workerId,
      leaseDurationMs: options.activationLeaseDurationMs,
    });
  } catch (cause) {
    await journal.abort().catch(() => undefined);
    throw cause;
  }

  // Installed before the sink exists, so there is no window in which a record
  // has no activation to name. The callback reads the live binding so a
  // replacement handle's records name the successor, not the drained one.
  // sink より前にインストールするので、レコードが名指すアクティベーションを持たない期間は存在しない。
  // コールバックは現在の束縛を読むので、置き換え後のハンドルのレコードは、使い終えた方ではなく後継を名指す。
  const sink = new ManagedSessionRecordSink(authority, resources, () => ({
    class: 'harness',
    activation,
  }));

  const renewal = startActivationRenewal(
    authority,
    options.activationLeaseDurationMs,
  );

  return {
    authority,
    resources,
    sink,
    // 【補足】getter なので、replaceActivation 後は常に最新のアクティベーションを返す。
    get activation() {
      return activation;
    },
    releaseActivation: () => authority.releaseActivation(),
    stopRenewal: () => renewal.stop(),
    prepareOwnershipRelease: async () => {
      if (adopted)
        throw new ManagedSessionRecordError(
          'An adopted writer cannot release ownership.',
        );
      await renewal.stop();
      await authority.releaseActivation();
      if (authority.currentActivation?.phase !== 'released')
        throw new ManagedSessionRecordError(
          'Ownership release requires a released activation.',
        );
      return authority.commitProof;
    },
    async replaceActivation(subject, activationId) {
      // Refuse before the release, or the current activation would be left
      // released with no successor.
      // 解放の前に拒否する。さもないと現在のアクティベーションが後継なしで解放されたまま残る。
      if (
        activationId !== undefined &&
        authority.hasInstalledActivation(activationId)
      ) {
        throw activationAlreadyInstalledError(activationId);
      }
      await authority.releaseActivation();
      activation = await authority.installActivation({
        activationId: activationId ?? randomUUID(),
        workerId: options.workerId,
        leaseDurationMs: options.activationLeaseDurationMs,
        subject,
      });
      return activation;
    },
    // Sealing is the at-rest barrier, but only the lease's owner may end it.
    // A call that owns the whole lifecycle also records the boundary, or the
    // activation would read as abandoned. An external permanent fence may
    // forbid that append. An adopted lease still stops the
    // renewal it started; only the lease itself stays with its owner.
    // The seal runs even when releasing the activation failed: a writer left
    // unsealed can neither resume cleanly nor be taken over. A release
    // failure rejects the close; when the seal fails too, the close rejects
    // with both, so neither is lost to a debug line that is off by default
    // (review round 1, R1-4). The seal error itself is left untouched: the
    // lease hands the same memoized rejection to every later seal, and the
    // seal often carries a cause of its own (review round 1, R1-3 and R1-4).
    // The wrapper exposes the seal error for callers that classify it.
    //
    // 日本語
    // 封印は保存時のバリアだが、それを終わらせてよいのはリースの所有者だけ。ライフサイクル全体を所有する呼び出しは
    // 境界も記録する。さもないとアクティベーションが放棄されたと読まれる。外部の恒久フェンスはその追記を禁じうる。
    // 引き継いだリースでも、自分が開始した更新は止める。リース自体だけが所有者のもとに残る。
    // アクティベーションの解放が失敗しても封印は実行する: 封印されずに残った writer は、きれいに再開することも
    // 引き継ぐこともできない。解放の失敗はクローズを拒否し、封印も失敗した場合は両方を伴って拒否するので、
    // どちらもデフォルトで無効なデバッグ行に埋もれて失われることはない（レビュー 1 回目 R1-4）。封印エラー自体は
    // 手を加えない: リースは以後のすべての封印に同じメモ化された拒否を渡し、封印はしばしば独自の原因（cause）を
    // 持つため（レビュー 1 回目 R1-3 と R1-4）。ラッパーは分類する呼び出し側のために封印エラーを公開する。
    close: async (options) => {
      renewal.stop();
      if (adopted) return;
      let released = true;
      let releaseError: unknown;
      try {
        if (options?.releaseActivation !== false)
          await authority.releaseActivation();
      } catch (error) {
        released = false;
        releaseError = error;
        debugLogger.debug(
          'Managed Session activation release failed before seal',
          describeRenewalError(error),
        );
      }
      try {
        await authority.close();
      } catch (sealError) {
        if (released) throw sealError;
        throw new ManagedSessionCloseError(sealError, releaseError);
      }
      if (!released) throw releaseError;
    },
  };
}
