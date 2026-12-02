/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: ホスト型（hosted）セッションで、エージェントがユーザーへの「質問」
// （ask-user 系ツールの Action）を出して回答待ちになっている間、ワークスペースランタイムの
// 実行マウント（execution mount）を Runtime Broker へ一時的に返却（handback）しつつ待機する処理をまとめる。
// - 主な呼び出し元: packages/cli/src/serve/hosted-workspace-tool-turn.ts（通常のツールターン中の質問待ち）、
//   packages/cli/src/serve/hosted-harness-session/turn.ts（中断後の質問待ちからの再開）。
// - Broker との通信は ./hosted-workspace-broker.ts の HostedWorkspaceBroker（acquire / releaseMount）、
//   回答待ちの起床は ./hosted-tool-approval.ts の HostedApprovalWaiters（wait / notify / park）を使う。
// - 質問待ちは長時間化しうるため、その間マウントを握りっぱなしにせず他の利用者へ譲るのが狙い。
//   ただし返却が完了するまで「返却義務（owed handback）」が残り続け、再試行チェーンで返し切る。
import { setTimeout as delay } from 'node:timers/promises';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import type { HostedApprovalContinuation } from './hosted-approval-continuation.js';
import type { HostedApprovalWaiters } from './hosted-tool-approval.js';
import {
  HostedWorkspaceBrokerRejection,
  type HostedWorkspaceBroker,
  type HostedWorkspaceBrokerOptions,
} from './hosted-workspace-broker.js';

// The owed handback's cadence: a quick backoff for the common late settle,
// then a steady one-minute tail — the chain stays owed until the handback
// lands, every timer unref'd so a blocked Session never holds the daemon's
// event loop open, and every attempt re-reads the Broker's gate, never
// bypasses it.
//
// 日本語
// 返却義務（owed handback）の再試行間隔: よくある「少し遅れて決着する」ケース向けに最初は短い
// バックオフを取り、その後は 1 分間隔で一定に続ける。返却が届くまでこのチェーンは義務として残り続け、
// すべてのタイマーは unref されるため、ブロック中のセッションがデーモンのイベントループを
// 生かし続ける（プロセス終了を妨げる）ことはない。また毎回の試行で Broker 側のゲートを読み直し、
// ゲートを迂回することは決してない。
// 【補足】index が配列長を超えたら最後の要素（60 秒）を使い続ける（下の waitForHostedQuestion と
// hosted-workspace-tool-turn.ts の両方で同じ使い方をしている）。
export const BLOCK_MOUNT_RETRY_GAPS_MS = [
  1000, 3000, 5000, 10000, 30000, 60000,
];
// The block verdict never waits out a slow Broker round-trip: it proceeds
// once the first handback attempt settles or this bound passes, whichever
// is first — the attempt itself keeps running inside the retry chain.
//
// 日本語
// ブロック判定（block verdict）は遅い Broker との往復を待ち切らない。最初の返却試行が決着するか、
// この上限時間が経過するか、早い方で先へ進む。試行そのものは再試行チェーンの中で走り続ける。
export const RELEASE_MOUNT_VERDICT_BOUND_MS = 2000;
// A reply that decided nothing earns a re-send — the holder-conditioned
// clear is idempotent — and so do the busy refusal, whose executions settle
// on their own clock, and the Broker's internal error. Every other refusal
// is final: a superseded claim, a lifecycle drain, a writer that never
// proved it stopped, a Session the Broker no longer holds.
//
// 日本語
// 何も決まらなかった応答（Broker 由来の拒否ではない例外＝通信失敗など）は再送する価値がある。
// 保持者を条件にしたクリアは冪等（idempotent）なので再送しても安全である。同様に、
// 実行中のため拒否された busy（実行は独自のタイミングで決着する）と、Broker の内部エラーも再送対象。
// それ以外の拒否はすべて確定扱い: 後続の claim に取って代わられた、ライフサイクルのドレイン中、
// 書き込み側が停止を証明しなかった、Broker がもうそのセッションを保持していない、など。
// 【補足】戻り値 true = 再試行する、false = 確定失敗。instanceof による判定は Java の
// instanceof と同様だが、TypeScript ではこの後 cause の型が絞り込まれる（型ガード）。
export function retryableMountHandback(cause: unknown): boolean {
  if (!(cause instanceof HostedWorkspaceBrokerRejection)) return true;
  return (
    (cause.status === 409 && cause.code === 'runtime_session_busy') ||
    (cause.status === 500 && cause.code === 'runtime_broker_internal_error')
  );
}

// 【補足】セッション定義（definition）が「マウント返却付きの質問待ち」を許可できる形かを判定する。
// - foregroundOnly / MCP サーバー / フックカタログ / 公開子拡張エージェントを持つ定義は対象外
//   （それらはランタイムを手放すと状態を保てないため、と【推測】）。
// - toolProfile は列挙した hosted-workspace-files/shell 系のみ許可（未指定は files/1 とみなす）。
// - lineage（親子関係）が無ければルートセッションで、expectedDepth が未指定または 0 のときのみ許可。
// - lineage があれば深さ 1 の子エージェントで、publicChildAgentsVersion === 1・expectedDepth が
//   未指定または 1・shell 系プロファイル・親=ルート・親の childRunId が非空であることを要求する。
// 呼び出し元: hosted-workspace-tool-turn.ts と hosted-harness-session/turn.ts（再開時の資格確認）。
export function questionWaitDefinitionAdmitted(
  definition: Record<string, unknown> | null,
  expectedDepth?: number,
): boolean {
  if (
    !definition ||
    typeof definition !== 'object' ||
    Array.isArray(definition) ||
    definition['foregroundOnly'] === true ||
    definition['mcpServers'] !== undefined ||
    definition['hookCatalog'] !== undefined ||
    definition['publicChildExtensionAgent'] !== undefined ||
    ![
      'hosted-workspace-files/1',
      'hosted-workspace-files/2',
      'hosted-workspace-files/3',
      'hosted-workspace-files/4',
      'hosted-workspace-shell/1',
      'hosted-workspace-shell/3',
      'hosted-workspace-shell/4',
    ].includes(String(definition['toolProfile'] ?? 'hosted-workspace-files/1'))
  )
    return false;
  const lineage = definition['lineage'];
  if (lineage === undefined)
    return expectedDepth === undefined || expectedDepth === 0;
  if (!lineage || typeof lineage !== 'object' || Array.isArray(lineage))
    return false;
  const child = lineage as Record<string, unknown>;
  return (
    definition['publicChildAgentsVersion'] === 1 &&
    (expectedDepth === undefined || expectedDepth === 1) &&
    (definition['toolProfile'] === 'hosted-workspace-shell/1' ||
      definition['toolProfile'] === 'hosted-workspace-shell/3' ||
      definition['toolProfile'] === 'hosted-workspace-shell/4') &&
    child['depth'] === 1 &&
    typeof child['parentSessionId'] === 'string' &&
    child['parentSessionId'] === child['rootSessionId'] &&
    typeof child['parentChildRunId'] === 'string' &&
    child['parentChildRunId'].length > 0
  );
}

// 【補足】質問待ちの前（または再開時）に、元のランタイム（同じ bindingId / generation）を
// Broker から取得（acquire）し直す。
// 1. local-process プロビジョナーかつ Broker が同じ runtimeSessionId を指していなければ即エラー。
// 2. acquire が 409 workspace_busy（他者が使用中）で拒否される間は最大 250ms 間隔で再試行する。
//    中断シグナル（AbortSignal）や期限（expiresAt）到達なら false（取得できなかった）を返す。
// 3. 取得後、Broker が返したランタイム識別（bindingId / generation / workspaceGeneration /
//    provisionerKind）が元と一致することを確認し、変わっていればエラー。
// 戻り値: true = 元のランタイムを再取得できた。
export async function acquireHostedQuestionRuntime(
  broker: HostedWorkspaceBroker,
  original: NonNullable<HostedApprovalContinuation['runtime']>,
  signal: AbortSignal,
  expiresAt?: number,
): Promise<boolean> {
  if (
    original.provisionerKind !== 'local-process' ||
    broker.runtimeSessionId !== original.runtimeSessionId
  )
    throw new Error('Original question Runtime is not qualified.');
  // 【補足】for (;;) は無限ループ。acquire 成功時の break か return / throw でのみ抜ける。
  for (;;) {
    if (signal.aborted || (expiresAt !== undefined && Date.now() >= expiresAt))
      return false;
    try {
      await broker.acquire({
        runtimeBindingId: original.bindingId,
        generation: original.generation,
      });
      break;
    } catch (cause) {
      if (
        !(cause instanceof HostedWorkspaceBrokerRejection) ||
        cause.status !== 409 ||
        cause.code !== 'workspace_busy'
      )
        throw cause;
      // 【補足】node:timers/promises の setTimeout（ここでは delay）は Promise を返す待機。
      // signal で中断されると reject され、ref: false でこのタイマーがプロセス終了を妨げない。
      try {
        await delay(
          Math.min(
            250,
            expiresAt === undefined ? 250 : Math.max(0, expiresAt - Date.now()),
          ),
          undefined,
          { signal, ref: false },
        );
      } catch (cause) {
        // Only the definite busy refusal proves this attempt acquired nothing.
        // 確定した busy 拒否だけが「この試行では何も取得していない」ことを証明する。
        // 【補足】つまり直前の acquire は busy で確実に失敗しているので、中断時に false を返しても
        // ランタイムを握ったまま放置することはない。
        if (signal.aborted) return false;
        throw cause;
      }
    }
  }
  if (
    broker.runtime?.bindingId !== original.bindingId ||
    broker.runtime.generation !== original.generation ||
    broker.runtime.workspaceGeneration !== original.workspaceGeneration ||
    broker.provisionerKind !== original.provisionerKind
  )
    throw new Error('Original question Runtime identity changed.');
  return true;
}

// 【補足】質問（Action requestId）への回答を待つ間、実行マウントを Broker に返却しながら待機する。
// 全体の流れ:
// 1. 現在のマウント claim を取得（無ければエラー）。
// 2. attempt(): releaseMount(claim) を呼び、成功し claim が変わっていなければ released=true、
//    options.released を通知。再試行可能なエラーなら true（もう一度）を返す。確定エラーは failure に
//    記録して待機者を起こす。
// 3. waiters.wait(): 回答済み・期限切れ・中断・失敗のいずれかまで待つ Promise。
// 4. retry: 最初の attempt の後、BLOCK_MOUNT_RETRY_GAPS_MS の間隔で返却を再試行し続ける。
// 5. Promise.race で「最初の試行の決着」「待機の終了」「RELEASE_MOUNT_VERDICT_BOUND_MS」の
//    いずれか早い方を待ってから、改めて waiting を待ち切る。
// 6. finally で stop を abort し、登録したリスナー（abort / mountHandbacks）を必ず解除する。
// park（registerFreeze 経由で呼ばれる）: マウント返却が済み再試行も止まっていれば、待機を
// 「駐車（park）」して Promise を解決させずに手放す（セッションを凍結して後で再開するため）。
export async function waitForHostedQuestion(options: {
  session: ManagedSession;
  broker: HostedWorkspaceBroker;
  brokerOptions: HostedWorkspaceBrokerOptions;
  waiters: HostedApprovalWaiters;
  requestId: string;
  expiresAt: number;
  signal: AbortSignal;
  released?: () => void;
  registerFreeze?: (freeze: () => boolean) => void;
}): Promise<void> {
  const { session, broker, waiters, requestId, expiresAt, signal } = options;
  const claim = broker.mountClaim();
  if (claim === undefined)
    throw new Error('Original question mount claim is unavailable.');
  // 【補足】stop はこの関数内部の停止用。外部の signal（ターン中断）とは別に、
  // 再試行チェーンや上限タイマーを止めるために使う。
  const stop = new AbortController();
  let failure: unknown;
  let released = false;
  let retryRunning = true;
  // 【補足】pending: まだ回答待ちを続けるべきか。停止・中断・書き込み停止・期限切れ・
  // Action が requested 以外（回答済み等）のいずれかで false になる。
  const pending = () =>
    !stop.signal.aborted &&
    !signal.aborted &&
    !session.authority.writesStopped &&
    Date.now() < expiresAt &&
    session.authority.action(requestId)?.state === 'requested';
  const finish = () => {
    stop.abort();
    waiters.notify(requestId);
  };
  const attempt = async (): Promise<boolean> => {
    if (!pending()) return false;
    try {
      await broker.releaseMount(claim);
      if (!stop.signal.aborted && broker.mountClaim() === claim) {
        released = true;
        options.released?.();
      }
      return false;
    } catch (cause) {
      if (!pending() || broker.mountClaim() !== claim) return false;
      if (retryableMountHandback(cause)) return true;
      failure = cause;
      waiters.notify(requestId);
      return false;
    }
  };
  const waiting = waiters.wait(
    requestId,
    expiresAt,
    signal,
    () => !pending() || failure !== undefined,
  );
  const park = (): boolean => {
    if (retryRunning || !released || !waiters.park(requestId)) return false;
    stop.abort();
    options.brokerOptions.mountHandbacks?.delete(finish);
    signal.removeEventListener('abort', finish);
    return true;
  };
  // 【補足】mountHandbacks はデーモン全体で共有される「返却義務を止める関数」の集合
  // （hosted-workspace-broker.ts の HostedWorkspaceBrokerOptions 参照）。デーモン停止時などに
  // 外部から finish を呼んでこの待機を終わらせられるよう登録する。
  options.registerFreeze?.(park);
  options.brokerOptions.mountHandbacks?.add(finish);
  signal.addEventListener('abort', finish, { once: true });
  const first = attempt();
  const retry = (async () => {
    let again = await first;
    for (let index = 0; again && pending(); index++) {
      await delay(
        BLOCK_MOUNT_RETRY_GAPS_MS[
          Math.min(index, BLOCK_MOUNT_RETRY_GAPS_MS.length - 1)
        ],
        undefined,
        { signal: stop.signal, ref: false },
      );
      again = await attempt();
    }
  })();
  // 【補足】void は「この Promise を意図的に await しない」ことの明示（fire-and-forget）。
  // stop による delay の中断（意図した停止）以外で失敗したら failure として待機者に伝える。
  void retry
    .catch((cause: unknown) => {
      if (!stop.signal.aborted) {
        failure = cause;
        waiters.notify(requestId);
      }
    })
    .finally(() => {
      retryRunning = false;
    });
  try {
    await Promise.race([
      first,
      waiting,
      delay(RELEASE_MOUNT_VERDICT_BOUND_MS, undefined, {
        signal: stop.signal,
        ref: false,
      }).catch(() => undefined),
    ]);
    await waiting;
    // 【補足】確定失敗があればそれを投げる。また外部 signal ではなく stop（mountHandbacks 経由の
    // finish など）で止められた場合は、ランタイム返却が済んでいない可能性があるためエラーにする。
    if (failure !== undefined) throw failure;
    if (stop.signal.aborted && !signal.aborted)
      throw new Error('Question wait stopped with its Runtime still owed.');
  } finally {
    finish();
    signal.removeEventListener('abort', finish);
    options.brokerOptions.mountHandbacks?.delete(finish);
  }
}
