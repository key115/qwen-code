/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-harness セッションが Broker（マネージドランタイムの
// ワークスペース Broker）から借りている Runtime Session（リース lease）の「所有と返却」を管理する。
//   - リカバリーブロック（session.blocked）の設定・解除（blockRecovery / blockOnTurnRecovery / liftRecoveryBlock）
//   - 再ロード後も同じ ID で再取得される「reload-stable な owner」の算出（reloadStableOwnerIds 系）。
//     これらを誤って最終解放（RELEASED）すると、その ID は二度と取得できなくなるため保護が必要。
//   - ターン後始末（cleanup）の負債（debt）の再試行（retryHostedCleanup）とホールドの保持
//   - createHostedRuntimeOwnership(): リース返却系の関数群（releaseHeldRuntime / releaseLeaseNow など）を
//     brokerOptions をクロージャに閉じ込めて生成する。
// 主な呼び出し元: ../hosted-harness-session.ts（createHostedRuntimeOwnership）、./session-open.ts、
// ./lifecycle-routes.ts（close/delete）、./turn.ts、./takeover-routes.ts、./session-suspension.ts。
// 用語: Runtime Session = Broker 上でツールを実行する実行環境の単位。RELEASED = Broker に永続記録される
// 解放済み状態（墓標 tombstone）。drain = 実行中のバックグラウンド処理も止めて解放すること。
import { parseMcpConfiguration } from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-record.js';
import { writeStderrLineSafe } from '../../utils/stdioHelpers.js';
import {
  dropPendingHostedFileHistoryTurn,
  readHostedFileHistory,
} from '../hosted-file-history.js';
import {
  hostedConfigScopedOwnerId,
  isHostedConfigScopedOwner,
} from '../hosted-hook-session.js';
import { isHostedDurableMcpOwner } from '../hosted-mcp-session.js';
import {
  hasBlockingHostedCleanupDebt,
  hasHostedCleanupDebt,
  type HostedCleanupResult,
  reconcileHostedTurnCleanup,
} from '../hosted-turn-cleanup.js';
import {
  HostedWorkspaceBroker,
  type HostedWorkspaceBrokerOptions,
  HostedWorkspaceBrokerRejection,
  HostedWorkspaceBrokerTransportError,
} from '../hosted-workspace-broker.js';
import {
  hostedRuntimeSessionId,
  HostedToolRecoveryRequiredError,
} from '../hosted-workspace-tool-turn.js';
import type { HostedSession } from './session-state.js';
import { unsettledPromptId } from './wake-recovery.js';

// 【補足】リカバリーブロックを解除し、関連するフラグ（理由・停止中プロンプト ID・キャンセル対象・
// 後始末ブロック）をまとめてクリアする。ブロック中のセッションは新しいターンを拒否するため、
// 後始末が完了した時点などで呼ばれる（./session-open.ts、./takeover-routes.ts、./turn-cancellation.ts など）。
export function liftRecoveryBlock(session: HostedSession): void {
  session.blocked = false;
  session.recoveryReason = undefined;
  session.runtimeRecoveryPromptId = undefined;
  session.recoveryCancelPromptId = undefined;
  session.cleanupBlocked = false;
}

/**
 * Blocks a Session on recovery under the name of the failure blocking it
 * now — `namedStoreFailure`'s, or none — so a block never carries the
 * reason an earlier block left behind (#13800 R2-14).
 *
 * A stopped writer is the exception: its latch is never reset, so the name
 * recorded for that failure still describes the block when a later error
 * arrives unclassified. Only `liftRecoveryBlock` clears it.
 *
 * 日本語
 * Session を、今それをブロックしている失敗の名前（`namedStoreFailure` の結果、または無し）で
 * リカバリーブロックする。これにより、以前のブロックが残した理由をブロックが引き継ぐことはない（#13800 R2-14）。
 *
 * 停止した writer は例外: そのラッチ（一度立つと戻らないフラグ）はリセットされないので、後から
 * 分類不能なエラーが来ても、その失敗について記録された名前が引き続きブロックを説明する。
 * それをクリアするのは `liftRecoveryBlock` だけである。
 *
 * 【補足】`a ?? b` は a が null/undefined のときだけ b を使う演算子（Java の Objects.requireNonNullElse に近い）。
 */
export function blockRecovery(
  session: HostedSession,
  storeFailure: string | undefined,
): void {
  session.blocked = true;
  session.runtimeRecoveryPromptId = undefined;
  session.recoveryReason =
    storeFailure ??
    (session.managed.authority.writesStopped
      ? session.recoveryReason
      : undefined);
}

// 【補足】ターン実行中の失敗でセッションをブロックする。失敗原因が「Broker との通信失敗」や
// 「Runtime Session が見つからない／再調整が必要」のときだけ runtimeRecoveryPromptId を記録し、
// 後の引き継ぎ（takeover）で Runtime の回収対象として扱えるようにする。既にブロック済みなら上書きしない。
// 呼び出し元: ./turn.ts、./takeover-routes.ts。
export function blockOnTurnRecovery(
  session: HostedSession,
  promptId: string,
  cause: unknown,
): void {
  if (
    !session.blocked &&
    cause instanceof HostedToolRecoveryRequiredError &&
    (cause.cause instanceof HostedWorkspaceBrokerTransportError ||
      (cause.cause instanceof HostedWorkspaceBrokerRejection &&
        (cause.cause.code === 'runtime_session_not_found' ||
          cause.cause.code === 'runtime_reconciliation_required')))
  )
    session.runtimeRecoveryPromptId = promptId;
  session.blocked = true;
}

/**
 * The owners this Session holds whose id the next load recomputes. A detach
 * must never terminally release one: a RELEASED row makes that id
 * unacquirable ever after (R13-1/R14-1/R28-1). Keyed on the owners the Harness
 * constructed, never on a held entry's shape — a channel `inputId` is
 * client-chosen and only length-bounded, so a turn can carry the same prefix
 * without being an owner, and that turn's Runtime is still owed a drain.
 *
 * Both durable families qualify: the config-scoped `extensions-components-*`
 * owner and the `mcp-<digest>` owner named after the durable configuration ids
 * (R2-7). The per-load `hooks-activation-*` owner is the one a successor never
 * recomputes, so it stays releasable (R14-1). Which object references the id
 * says nothing about this — the load hands MCP's broker to Hooks, so a shared
 * broker carrying a durable id must be exempt exactly as an owned one is.
 *
 * 日本語
 * この Session が保持する owner のうち、次回のロードで同じ ID が再計算されるもの。detach（切り離し）は
 * これを決して最終解放してはならない: RELEASED の行があると、その ID は以後ずっと取得不能になる
 * （R13-1/R14-1/R28-1）。判定のキーは Harness が構築した owner であり、保持中エントリの形ではない —
 * チャネルの `inputId` はクライアントが選ぶ値で長さ制限しかないため、owner でないターンが同じ
 * 接頭辞を持つことがあり、そのターンの Runtime は依然として drain されるべきだからである。
 *
 * 永続的な 2 系統がどちらも該当する: 設定スコープの `extensions-components-*` owner と、永続的な
 * 設定 ID に基づいて名付けられる `mcp-<digest>` owner（R2-7）。ロードごとの `hooks-activation-*` owner は
 * 後継が再計算しないものなので、解放可能なまま残す（R14-1）。どのオブジェクトがその ID を参照しているかは
 * 関係ない — ロードは MCP の broker を Hooks に渡すので、永続 ID を持つ共有 broker は、自前のものと
 * 全く同様に除外されなければならない。
 *
 * 【補足】引数は HostedSession 全体ではなく必要なプロパティだけの構造的な型（TypeScript は名前でなく
 * 形で型互換を判定する「構造的型付け」）。テストから簡単に呼べるようにしていると思われる【推測】。
 * filter の `(id): id is string =>` は型ガードで、undefined を除いた string 配列に絞り込む。
 */
export function reloadStableOwnerIds(session: {
  hooks?: { broker: { runtimeSessionId: string } };
  mcp?: { broker: { runtimeSessionId: string } };
  configScopedOwnerIds?: readonly string[];
  durableMcpOwnerIds?: readonly string[];
}): Set<string> {
  return new Set(
    [
      session.hooks?.broker.runtimeSessionId,
      session.mcp?.broker.runtimeSessionId,
      ...(session.configScopedOwnerIds ?? []),
      ...(session.durableMcpOwnerIds ?? []),
    ].filter(
      (id): id is string =>
        id !== undefined &&
        (isHostedConfigScopedOwner(id) || isHostedDurableMcpOwner(id)),
    ),
  );
}

/**
 * The live objects alone are not enough: a passive load whose extension
 * bootstrap never completed sets `blocked` and continues without building a
 * Hooks or MCP session, while the restore still seeds the owner id from the
 * Broker's hold rows. The durable config_install chain names every revision
 * this Session has had, so its owner ids stay exempt on that resident too
 * (R5-1). Still ids the Harness derives, never a held entry's shape.
 *
 * 日本語
 * 生きているオブジェクトだけでは足りない: 拡張機能のブートストラップが完了しなかった受動的ロードは
 * `blocked` を立て、Hooks セッションも MCP セッションも作らずに続行するが、リストア処理は Broker の
 * ホールド行から owner ID を引き続き埋める。永続的な config_install チェーンはこの Session が持った
 * 全リビジョンを記録しているので、そのような常駐セッションでも owner ID は除外対象のままになる（R5-1）。
 * それでも Harness が導出する ID であり、保持中エントリの形からではない。
 *
 * 【補足】呼び出し元: ./lifecycle-routes.ts（close/detach 時の解放判定）、./session-suspension.ts。
 */
export function sessionReloadStableOwnerIds(
  session: HostedSession,
): Set<string> {
  return reloadStableOwnerIds({
    hooks: session.hooks,
    mcp: session.mcp,
    configScopedOwnerIds: (session.extensions?.configRevisions ?? []).map(
      (revision) =>
        hostedConfigScopedOwnerId(
          session.managed.authority.sessionHeader.sessionKey,
          revision,
        ),
    ),
    // The mcp-<digest> family needs the same durable source, or an apply that
    // drops both the MCP servers and the Hook catalog leaves an owner the
    // restore still seeds but this set no longer knows — and a detach would
    // tombstone it (R8-2). These are the very rows the MCP constructor picks
    // its owner from, so the ids are byte-identical to the ones a reload
    // acquires; a released row is one no successor recomputes.
    //
    // 日本語
    // mcp-<digest> 系統にも同じ永続的な情報源が必要。さもないと、MCP サーバーと Hook カタログの両方を
    // 落とす apply（設定適用）を行ったとき、リストアはまだ埋めるのにこの集合は知らない owner が残り、
    // detach がそれを墓標化（tombstone）してしまう（R8-2）。これらはまさに MCP コンストラクターが owner を
    // 選ぶ元の行なので、ID は再ロードが取得するものとバイト単位で一致する。解放済みの行は、
    // どの後継も再計算しないものである。
    durableMcpOwnerIds: session.managed.authority
      .extensionRecordsInDomain('mcp_configuration')
      .map((entry) => parseMcpConfiguration(entry.record))
      .filter((entry) => entry.releaseState !== 'released')
      .map((entry) => entry.runtimeSessionId),
  });
}

/**
 * Retires a settled Turn's owed file-history marker ahead of the exits that
 * clean up its recovered lease. The lease's cleanup obligation refuses to
 * release while the marker still names its Turn (#13188), so a close that
 * released first returned 204 with the lease never handed back, and a
 * lifecycle answered recovery-required on every retry with nothing left to
 * retire the marker. Callers hold the closing gate, so the drop cannot race
 * a fresh Turn's own marker. A failure stays owed, in memory and durably:
 * the caller's retry, or the next load, retires it.
 *
 * 日本語
 * 決着済みターンの未返済のファイル履歴マーカーを、回収したリースを片付ける出口より前に退役させる。
 * リースの後始末義務は、マーカーがまだそのターンを指している間は解放を拒否する（#13188）。そのため
 * 先に解放していた close はリースを返却しないまま 204 を返し、ライフサイクル操作は再試行のたびに
 * recovery-required を返して、マーカーを退役させるものが何も残らなかった。呼び出し側は closing ゲートを
 * 保持しているので、この削除が新しいターン自身のマーカーと競合することはない。失敗した場合は
 * メモリ上でも永続的にも未返済のまま残り、呼び出し側の再試行か次のロードが退役させる。
 *
 * 【補足】where はログ用の文脈文字列（例: 'at close'）。失敗は例外にせず stderr に書くだけ。
 */
export async function retireOwedFileHistory(
  session: HostedSession,
  where: string,
): Promise<void> {
  const owed = session.fileHistoryOwed;
  if (owed === undefined) return;
  try {
    await dropPendingHostedFileHistoryTurn(session.managed, owed);
    if (session.fileHistoryOwed === owed) session.fileHistoryOwed = undefined;
  } catch (cause) {
    writeStderrLineSafe(
      `qwen serve: Hosted Harness file-history retirement of settled Turn ${owed} failed ${where}: ${String(cause)}`,
    );
  }
}

// 【補足】reconcileHostedTurnCleanup() の結果を session.cleanupHolds に反映する。
// 結果に状態が出た promptId のホールドはいったん消し、まだ保持（held: バックグラウンド実行が生きていて
// 解放できない）と判定されたものを登録し直す。その Runtime Session ID は heldRuntimeTurns にも加え、
// close 時の drain 解放対象にする。`??=` は「未定義なら代入」の演算子。
export function retainHostedCleanupHolds(
  session: HostedSession,
  result: HostedCleanupResult | undefined,
): void {
  if (!result) return;
  session.cleanupHolds ??= new Map();
  for (const promptId of result.states.keys())
    session.cleanupHolds.delete(promptId);
  for (const [promptId, hold] of result.held) {
    session.cleanupHolds.set(promptId, hold);
    session.heldRuntimeTurns.add(hold.runtimeSessionId);
  }
}

// 【補足】ジャーナル上の後始末負債（hosted.cleanup イベントが 'owed' のもの）を再調整（reconcile）する。
// 処理手順:
//   1. drain でなく未決着のターンがあれば何もしない（ターン実行中に片付けると競合するため）。
//   2. 直前の再試行 Promise（session.cleanupRetry）の後ろに連結して直列化する（同時実行を防ぐ）。
//   3. 負債があれば reconcileHostedTurnCleanup() で Broker に解放を依頼し、ホールドを保持し直す。
//   4. 成功すれば後始末起因のブロック（cleanupBlocked）を解除する。失敗すればセッションをブロックし、
//      モニターの起床（monitorWake.kick）で後の再試行を促してから例外を再送出する。
// 引数: drain=true なら実行中のものも止めて解放、probeOnly=true なら drain せず確認のみ、
// excludedPromptId は対象から除くターン。呼び出し元: ./turn.ts、./session-open.ts、./lifecycle-routes.ts、
// ./wake-scheduler.ts、./session-suspension.ts など。
export async function retryHostedCleanup(
  session: HostedSession,
  options: HostedWorkspaceBrokerOptions,
  drain = false,
  probeOnly = false,
  excludedPromptId?: string,
): Promise<void> {
  if (!drain && unsettledPromptId(session)) return;
  // A load can overlap the wake pump's retry. Re-read the debt with each
  // caller's authority after the previous attempt settles.
  // ロードが wake ポンプの再試行と重なることがある。前回の試行が決着した後に、
  // 各呼び出し側の権限で負債を読み直す。
  // 【補足】`.catch(() => undefined)` で前回の失敗を握りつぶし、チェーンが途切れないようにしている。
  const retry = (session.cleanupRetry ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      if (!drain && unsettledPromptId(session)) return;
      try {
        session.cleanupHolds?.clear();
        if (hasHostedCleanupDebt(session.managed)) {
          // Unsettled wake turns need their recovery pump to commit the terminal
          // record before reconciliation can release their Runtime.
          // 未決着の wake ターンは、再調整がその Runtime を解放できるようになる前に、
          // リカバリーポンプが終端記録をコミットする必要がある。
          retainHostedCleanupHolds(
            session,
            await reconcileHostedTurnCleanup(
              session.managed,
              options,
              undefined,
              drain && !probeOnly,
              excludedPromptId,
            ),
          );
        }
        if (session.cleanupBlocked) liftRecoveryBlock(session);
        session.cleanupBlocked = false;
      } catch (cause) {
        if (!session.blocked) {
          session.cleanupBlocked = true;
          session.blocked = true;
          session.monitorWake?.kick();
        }
        throw cause;
      }
    });
  session.cleanupRetry = retry;
  try {
    await retry;
  } finally {
    if (session.cleanupRetry === retry) {
      session.cleanupRetry = undefined;
    }
  }
}

// A recovered Runtime Session the Broker already forgot is handed back
// by definition — treat its 404 as a completed release instead of
// retrying a doomed handback forever. Only the runtime_session_not_found
// code certifies that: a foreign-coded 404 (a gateway, route version skew,
// a Broker-side not-found) says nothing about the handback, so the lease
// stays owed and retried — the gate hosted-hook-session already follows.
//
// 日本語
// Broker が既に忘れている回収済み Runtime Session は、定義上すでに返却済みである — その 404 を
// 完了した解放として扱い、成功しえない返却を永遠に再試行しないようにする。それを保証するのは
// runtime_session_not_found コードだけ: 別のコードの 404（ゲートウェイ、ルートのバージョン差、
// Broker 側の not-found）は返却について何も語らないので、リースは未返済のまま再試行される —
// hosted-hook-session が既に従っているのと同じ判定である。
// 【補足】呼び出し元: ./takeover-routes.ts、./session-suspension.ts。
export const releaseIsSatisfied = (cause: unknown): boolean =>
  cause instanceof HostedWorkspaceBrokerRejection &&
  cause.status === 404 &&
  cause.code === 'runtime_session_not_found';

// 【補足】ReturnType<typeof f> は関数 f の戻り値型を取り出す型演算。下のファクトリ関数が返す
// オブジェクトの型をそのまま公開型にしている（インターフェースを別途書かずに済む）。
export type HostedRuntimeOwnership = ReturnType<
  typeof createHostedRuntimeOwnership
>;

// 【補足】リース返却系の関数群を生成するファクトリ。brokerOptions（Broker 接続情報）が無い場合、
// 多くの関数は何もしない（Broker を使わない構成）。デーモン起動時に ../hosted-harness-session.ts で
// 1 回だけ呼ばれ、戻り値は各ルート登録関数へ `ownership` として渡される。
// クロージャ（関数が外側の変数 brokerOptions / refusedAdoptions を捕捉する仕組み）で状態を共有しており、
// Java でいえば private フィールドを持つクラスのインスタンスに相当する。
export function createHostedRuntimeOwnership(
  brokerOptions: HostedWorkspaceBrokerOptions | undefined,
) {
  // A takeover adoption owed on a Session closed before ever registering
  // can never be handed back by a route — every discharger resolves the
  // Session through this map. Record the stranded identity so it is neither
  // silent nor wedged by a release; the next successful load of the id
  // drains the record.
  //
  // 日本語
  // 一度も登録される前に閉じられた Session に対する、引き継ぎ（takeover）による採用（adoption）の未返済分は、
  // どのルートからも返却できない — 返却処理はすべてこの Map を通じて Session を解決するからである。
  // 取り残された識別情報を記録しておき、黙って消えることも、解放によって固まることもないようにする。
  // 同じ ID の次の成功したロードがこの記録を消化する。
  // 【補足】キーはセッション ID、値は Runtime Session ID。消化は ./session-open.ts 側で行われる。
  const refusedAdoptions = new Map<string, string>();
  const noteOwedAdoption = (
    session: HostedSession,
    sessionId: string,
  ): void => {
    const lease = session.runtimeLeaseHeld;
    if (lease === undefined || refusedAdoptions.has(sessionId)) return;
    const { runtimeSessionId } = lease;
    refusedAdoptions.set(sessionId, runtimeSessionId);
    writeStderrLineSafe(
      `qwen serve: Hosted Harness takeover of session ${sessionId} adopted Runtime Session ${runtimeSessionId} but refuses the load: the lease stays owed until this session loads successfully or retires.`,
    );
  };

  // 【補足】ターンが保持しているリース（lease）を Broker に返却する中核処理。戻り値:
  //   - 'held': バックグラウンド実行が生きていて解放できず、ホールドとして保持した
  //   - 'pending': 後始末記録がまだ 'owed'（未返済）で、返却を確定できない
  //   - 'deferred': reload-stable owner なので解放を見送った（義務は残る）
  //   - 'released': 解放した（または既に不要だった）
  // 引数 drain=true は実行中のものも止めて解放、terminal=true はセッション削除など後続ロードが無い終端の返却。
  const releaseHeldRuntime = async (
    session: HostedSession,
    options: HostedWorkspaceBrokerOptions,
    lease: NonNullable<HostedSession['runtimeLeaseHeld']>,
    drain = false,
    terminal = false,
  ): Promise<'released' | 'held' | 'pending' | 'deferred'> => {
    const { promptId, runtimeSessionId } = lease;
    session.cleanupHolds?.delete(promptId);
    const result = await reconcileHostedTurnCleanup(
      session.managed,
      options,
      promptId,
      drain,
    );
    retainHostedCleanupHolds(session, result);
    if (result.held.has(promptId)) return 'held';
    if (result.states.get(promptId) === 'owed') return 'pending';
    // A lease is a Turn's obligation; a reload-stable owner outlives the Turn.
    // Releasing it here persists RELEASED under the id the next load
    // recomputes — the tombstone the held-Runtime drains also refuse (R3-1).
    // Only a Session that survives needs that protection. A delete has no
    // next load, and the blocked resident R5-1 exempts builds no live owner
    // object, so the close this used to defer to does not exist there:
    // declining a terminal handback left the owner released by nobody (R6-1).
    // The delete's drain and owner close already release the same id twice
    // when both reach it, so handing it back here is the established shape.
    //
    // 日本語
    // リースはターンの義務だが、reload-stable owner はターンより長生きする。ここで解放すると、次のロードが
    // 再計算する ID の下に RELEASED が永続化される — 保持中 Runtime の drain も拒否する墓標である（R3-1）。
    // この保護が必要なのは生き残る Session だけ。delete には次のロードが無く、R5-1 が除外するブロック中の
    // 常駐セッションは生きた owner オブジェクトを作らないので、かつてここが委ねていた close はそこには
    // 存在しない: 終端の返却を断ると、owner は誰にも解放されずに残った（R6-1）。delete の drain と owner の
    // close は、両方が到達すれば同じ ID を既に 2 回解放しているので、ここで返却するのが確立した形である。
    const deferred =
      !terminal && sessionReloadStableOwnerIds(session).has(runtimeSessionId);
    // The lease carrier reaches this decision without passing either drain,
    // so it names the id itself — otherwise the half of the invariant that
    // leaves an owner READY is the half missing from the log (R4-1). Not
    // "detach": a settled prompt and a recovery recheck hand back here too.
    // A terminal handback is never deferred, so this only names a real park
    // — never a leak the route already discharged (R4-1 follow-up).
    //
    // 日本語
    // リースの保持者はどちらの drain も通らずにこの判断に到達するので、ID を自分でログに名乗る —
    // さもないと、owner を READY のまま残すという不変条件の半分がログから欠けてしまう（R4-1）。
    // 「detach」とは書かない: 決着したプロンプトやリカバリーの再確認もここで返却するからである。
    // 終端の返却は決して見送られないので、これは本当の停止（park）だけを名指しする —
    // ルートが既に返済した漏れを名指しすることはない（R4-1 の追補）。
    // 【補足】下の条件: 見送りでなく、かつ（ターン固有の Runtime ID でない＝MCP などの owner、
    // または後始末記録に状態が無い）ときだけ Broker へ直接 release を呼ぶ。後始末記録で既に扱われた
    // ターン固有 Runtime は reconcile 側で解放済みのため二重に呼ばない。404 runtime_session_not_found は成功扱い。
    if (deferred)
      writeStderrLineSafe(
        `qwen serve: Hosted Harness keeps reload-stable owner ${runtimeSessionId} running: release deferred, obligation still owed (#16579).`,
      );
    if (
      !deferred &&
      (runtimeSessionId !== hostedRuntimeSessionId(promptId) ||
        !result.states.has(promptId))
    ) {
      try {
        await new HostedWorkspaceBroker(
          options,
          session.managed.authority.sessionHeader.sessionKey,
          runtimeSessionId,
        ).release(drain ? { drain: true } : undefined);
      } catch (cause) {
        if (
          !(cause instanceof HostedWorkspaceBrokerRejection) ||
          cause.status !== 404 ||
          cause.code !== 'runtime_session_not_found'
        )
          throw cause;
      }
    }
    if (!hasHostedCleanupDebt(session.managed))
      await retryHostedCleanup(session, options);
    return deferred ? 'deferred' : 'released';
  };

  // A recovery load may hold the Runtime Session. On the cancellation
  // path, terminal routes hand it back — or the workspace lease stays
  // pinned forever — but retry-inviting refusals must not (see the field
  // doc): a release persists RELEASED. The continuation route keeps its
  // #13083 handback discipline (recorded follow-up). The flag clears only
  // once the release is confirmed, so a failed handback stays owed and the
  // next terminal route retries it.
  //
  // 日本語
  // リカバリーロードが Runtime Session を保持していることがある。キャンセル経路では終端ルートがそれを
  // 返却する — さもないとワークスペースのリースが永遠に固定される — が、再試行を促す拒否では返却しては
  // ならない（フィールドの説明を参照）: 解放は RELEASED を永続化するからである。継続ルートは #13083 の
  // 返却規律を保つ（記録済みの追補事項）。フラグは解放が確認されてから初めてクリアされるので、
  // 失敗した返却は未返済のまま残り、次の終端ルートが再試行する。
  // 【補足】`void promise.then(...)` は結果を待たずに投げっぱなし（fire-and-forget）にする書き方。
  // 呼び出し元: ./turn.ts、./takeover-routes.ts（ターン決着後やキャンセル経路での返却）。
  const releaseRecoveredRuntime = (session: HostedSession): void => {
    const lease = session.runtimeLeaseHeld;
    if (lease === undefined || !brokerOptions) return;
    // MCP configurations own their Runtime until their own drain completes.
    // MCP 設定は、自身の drain が完了するまで自分の Runtime を所有する。
    if (
      lease.runtimeSessionId !== hostedRuntimeSessionId(lease.promptId) &&
      (session.mcp || unsettledPromptId(session) === lease.promptId)
    )
      return;
    void releaseHeldRuntime(session, brokerOptions, lease).then(
      (outcome) => {
        if (outcome !== 'pending' && session.runtimeLeaseHeld === lease) {
          session.runtimeLeaseHeld = undefined;
          session.runtimeLeaseOwedByTerminalRoute = false;
        }
      },
      (cause: unknown) => {
        // A handback that was attempted and failed is owed by the route
        // that attempted it: the next settled /prompt retries it. A
        // re-adoption landing while the release was in flight re-recorded
        // the lease under a fresh identity, so this stale continuation
        // must not arm the owed flag against it.
        // 試みて失敗した返却は、それを試みたルートが負う: 次に決着する /prompt が再試行する。
        // 解放の実行中に再採用が起きた場合はリースが新しい識別で再記録されているので、
        // この古い継続処理がそれに対して未返済フラグを立ててはならない。
        if (session.runtimeLeaseHeld === lease)
          session.runtimeLeaseOwedByTerminalRoute = true;
        writeStderrLineSafe(
          `qwen serve: Hosted Harness release of recovered Runtime ${lease.runtimeSessionId} failed: ${String(cause)}`,
        );
      },
    );
  };

  // Awaited variant for exits after which no route can retry the handback
  // (session close/detach). Retry-inviting refusals must not call it: see
  // the owed-lease comment at the blocked cancel refusal. The close drains:
  // a recovered Runtime can hold live background runs (#13856), and only
  // the drain arm may stop them. This exit swallows a refused release, so
  // the owed file-history retirement must go first. Answers whether it left a
  // reload-stable owner running, which a non-terminal close must report as an
  // unproven stop rather than certify (R3-1). The suspension teardown passes
  // rethrowOnFailure: it seals and drops the resident, so a swallowed refusal
  // would certify a release nobody proved and delete the only record of the
  // debt with the resident.
  //
  // 日本語
  // どのルートも返却を再試行できなくなる出口（セッションの close/detach）向けの、await する版。
  // 再試行を促す拒否からは呼んではならない: ブロック中のキャンセル拒否にある未返済リースのコメントを参照。
  // close は drain する: 回収した Runtime は生きたバックグラウンド実行を保持していることがあり（#13856）、
  // それを止めてよいのは drain 側だけだからである。この出口は拒否された解放を握りつぶすので、
  // 未返済のファイル履歴の退役を先に行う必要がある。戻り値は reload-stable owner を動かしたまま残したか
  // どうかで、終端でない close はそれを停止の証明ではなく未証明の停止として報告しなければならない（R3-1）。
  // サスペンション（休止）の後始末は rethrowOnFailure を渡す: 常駐セッションを封印して破棄するので、
  // 拒否を握りつぶすと誰も証明していない解放を認定し、負債の唯一の記録を常駐セッションごと消してしまう。
  // 【補足】呼び出し元: ./lifecycle-routes.ts（close/delete）、./session-suspension.ts、../hosted-harness-session.ts。
  // retainPromptId と一致するリースは返却しない（そのターンはまだ使う）。
  const releaseLeaseNow = async (
    session: HostedSession,
    terminal: boolean,
    rethrowOnFailure = false,
    probeOnly = false,
    retainPromptId?: string,
  ): Promise<boolean> => {
    await retireOwedFileHistory(session, 'at close');
    const lease = session.runtimeLeaseHeld;
    if (
      lease === undefined ||
      !brokerOptions ||
      lease.promptId === retainPromptId
    )
      return false;
    if (
      session.mcp &&
      lease.runtimeSessionId !== hostedRuntimeSessionId(lease.promptId)
    )
      return false;
    let unproven = false;
    await releaseHeldRuntime(
      session,
      { ...brokerOptions, lifecycleAuthority: () => session.lifecycle },
      lease,
      !probeOnly,
      terminal,
    ).then(
      (outcome) => {
        // A suspension release stops nothing (§4.9): the Broker confirmed
        // this hold is a background execution of the current binding and
        // generation, so 'held' is its success. Foreground debt still fails.
        // サスペンション時の解放は何も止めない（§4.9）: Broker は、このホールドが現在のバインディングと
        // 世代のバックグラウンド実行であることを確認したので、'held' がその成功である。
        // フォアグラウンドの負債は依然として失敗扱い。
        if (
          outcome !== 'released' &&
          outcome !== 'deferred' &&
          !(probeOnly && outcome === 'held')
        )
          throw new Error('Original Runtime cleanup is still owed.');
        // Only a non-terminal handback can defer, so a deferral here always
        // means the owner really was left running. A certified background
        // hold is proven by the Broker's own answer, not left unproven.
        // 見送り（defer）できるのは終端でない返却だけなので、ここでの見送りは常に owner が本当に
        // 動いたまま残されたことを意味する。認定されたバックグラウンドのホールドは Broker 自身の応答で
        // 証明されているので、未証明扱いにはしない。
        unproven = outcome === 'deferred';
        if (session.runtimeLeaseHeld === lease) {
          session.runtimeLeaseHeld = undefined;
          session.runtimeLeaseOwedByTerminalRoute = false;
        }
      },
      (cause: unknown) => {
        writeStderrLineSafe(
          `qwen serve: Hosted Harness release of recovered Runtime ${lease.runtimeSessionId} failed: ${String(cause)}`,
        );
        if (rethrowOnFailure) throw cause;
      },
    );
    return unproven;
  };

  // A delete must release every reload-stable owner no live object will
  // release. HostedHookSession.close() sweeps the earlier ones, so an apply
  // that moves to a bundle with no Hook catalog — drain nils the session and
  // enable does not rebuild it — leaves nothing to run that sweep, and the
  // delete answers 204 having released nothing (R7-1). Reachable without any
  // recovery: install hooks, fire one, then apply a hook-free revision.
  //
  // 日本語
  // delete は、どの生きたオブジェクトも解放しない reload-stable owner をすべて解放しなければならない。
  // HostedHookSession.close() は以前のものを掃除するが、Hook カタログの無いバンドルへ移る apply を
  // 行うと — drain がセッションを nil にし、enable はそれを作り直さない — その掃除を実行するものが
  // 何も残らず、delete は何も解放しないまま 204 を返してしまう（R7-1）。リカバリー無しでも再現できる:
  // hooks をインストールし、1 つ発火させ、その後 hook の無いリビジョンを apply する。
  // 【補足】戻り値 true は「停止を証明できなかった owner がある」。呼び出し元は ./lifecycle-routes.ts の
  // DELETE（registerHostedCloseRoutes）と v2 ライフサイクルの settle_resources フェーズ。
  const releaseOrphanedConfigOwners = async (
    session: HostedSession,
  ): Promise<boolean> => {
    if (!brokerOptions) return false;
    let unproven = false;
    const sessionKey = session.managed.authority.sessionHeader.sessionKey;
    // The very set the exemption uses, so the two sides cannot drift one
    // owner family at a time (R9-1). Only a live broker id is skipped: that
    // one has a close of its own. Everything else is swept even when a Hooks
    // session exists — an owner `configure()` acquired but no Hook ever ran
    // has no `hook_execution` record, so `releaseEarlierOwners` cannot name
    // it (R8-1), and a delegated Hooks session sweeps nothing at all (R9-2).
    // The redundant release of an owner Hooks did sweep is absorbed below.
    //
    // 日本語
    // 除外判定が使うのとまったく同じ集合を使うので、両者が owner 系統 1 つずつずれていくことはない（R9-1）。
    // スキップするのは生きた broker の ID だけ: それには自前の close がある。それ以外はすべて、Hooks
    // セッションが存在する場合でも掃除する — `configure()` が取得したがどの Hook も実行していない owner には
    // `hook_execution` の記録が無いので `releaseEarlierOwners` は名指しできず（R8-1）、委譲された Hooks
    // セッションは何も掃除しない（R9-2）。Hooks が既に掃除した owner への重複した解放は下で吸収する。
    const live = new Set(
      [
        session.hooks?.broker.runtimeSessionId,
        session.mcp?.broker.runtimeSessionId,
      ].filter((id): id is string => id !== undefined),
    );
    for (const id of sessionReloadStableOwnerIds(session)) {
      if (live.has(id)) continue;
      try {
        await new HostedWorkspaceBroker(brokerOptions, sessionKey, id).release({
          drain: true,
        });
      } catch (cause) {
        // Exactly what both held-Runtime drains tolerate (R25-1/R17-1): a 404
        // means nothing remains to stop, and a Broker restarted beside the
        // Harness holds no resident Session and answers 503 — the Workspace
        // cascade owns that Runtime. Rethrowing the 503 wedged the Session
        // undeletable, because the state it answers from never changes.
        // A hold fence is deliberately NOT absorbed: `HostedHookSession.close`
        // names a remaining fence rather than answering 204, for the same
        // reason — a delete that succeeded here would drop the only state
        // that can retry the release.
        //
        // 日本語
        // 保持中 Runtime の 2 つの drain が許容するものとまったく同じ（R25-1/R17-1）: 404 は止めるものが
        // 何も残っていないことを意味し、Harness の横で再起動した Broker は常駐 Session を持たず 503 を返す —
        // その Runtime はワークスペースのカスケード（連鎖的な後始末）が所有する。503 を再送出すると、
        // 応答の元になる状態が決して変わらないため、Session が削除不能のまま固まっていた。
        // ホールドのフェンスは意図的に吸収しない: `HostedHookSession.close` も同じ理由で 204 を返さず
        // 残ったフェンスを名指しする — ここで成功した delete は、解放を再試行できる唯一の状態を捨ててしまうからである。
        if (
          !(cause instanceof HostedWorkspaceBrokerRejection) ||
          !(
            (cause.status === 404 &&
              cause.code === 'runtime_session_not_found') ||
            (cause.status === 503 &&
              cause.code === 'runtime_reconciliation_required')
          )
        )
          throw cause;
        // Tolerating the 503 is only half of what the drains do: the stop it
        // could not prove must not settle as stop_requested (R8-1).
        // 503 を許容するのは drain がしていることの半分にすぎない: 証明できなかった停止を
        // stop_requested として決着させてはならない（R8-1）。
        if (cause.status === 503) {
          unproven = true;
          writeStderrLineSafe(
            `qwen serve: Hosted Harness delete could not prove config-scoped owner ${id} stopped: the Broker requires reconciliation, the Workspace cascade owns it.`,
          );
        }
      }
    }
    return unproven;
  };

  // 【補足】引き継ぎ（takeover）で回収した元ターン（promptId）の後始末を検証しつつ完了させる。
  // 処理手順:
  //   1. ファイル履歴に保留中の undo や別ターンの保留があれば、検証できないとして例外。
  //   2. そのターンの保留ファイル履歴を削除し、未返済マーカーをクリア。
  //   3. Broker があれば後始末を再調整し、終端ルートが負っているリースなら返却する。
  //   4. 後始末起因のブロック中で、最後に受理された入力がこのターンで、ブロッキングな負債も未返済の
  //      ファイル履歴・リースも残っていなければ、ブロックを解除する。
  // findLast は配列を末尾から探す ES2023 のメソッド。
  // 呼び出し元: ./session-open.ts、./observation-routes.ts。
  const cleanupOriginalRecovery = async (
    session: HostedSession,
    promptId: string,
  ): Promise<void> => {
    const history = await readHostedFileHistory(session.managed);
    if (
      history?.pendingUndo ||
      (history?.pendingTurn && history.pendingTurn !== promptId)
    )
      throw new Error('Original file history cleanup cannot be verified.');
    await dropPendingHostedFileHistoryTurn(session.managed, promptId);
    if (session.fileHistoryOwed === promptId)
      session.fileHistoryOwed = undefined;
    if (brokerOptions) {
      session.cleanupHolds?.delete(promptId);
      retainHostedCleanupHolds(
        session,
        await reconcileHostedTurnCleanup(
          session.managed,
          brokerOptions,
          promptId,
        ),
      );
      const lease = session.runtimeLeaseHeld;
      if (
        lease?.promptId === promptId &&
        session.runtimeLeaseOwedByTerminalRoute &&
        (await releaseHeldRuntime(session, brokerOptions, lease)) !==
          'pending' &&
        session.runtimeLeaseHeld === lease
      ) {
        session.runtimeLeaseHeld = undefined;
        session.runtimeLeaseOwedByTerminalRoute = false;
      }
    }
    if (
      session.cleanupBlocked &&
      session.managed.authority
        .eventsInSequenceRange(1, session.managed.authority.committedSequence)
        .findLast((event) => event.kind === 'input.accepted')?.payload[
        'turnId'
      ] === promptId &&
      !(await hasBlockingHostedCleanupDebt(
        session.managed,
        session.cleanupHolds,
      )) &&
      !session.fileHistoryOwed &&
      !session.runtimeLeaseOwedByTerminalRoute
    )
      liftRecoveryBlock(session);
  };
  return {
    refusedAdoptions,
    noteOwedAdoption,
    releaseHeldRuntime,
    releaseRecoveredRuntime,
    releaseLeaseNow,
    releaseOrphanedConfigOwners,
    cleanupOriginalRecovery,
  };
}
