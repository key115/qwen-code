/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: Hosted Turn が使った Runtime セッション（外部の Runtime Broker が
// 管理するツール実行用ワークスペース/サンドボックスの割り当て）の「後片付け（cleanup）負債」を
// ジャーナルに記録し、後で確実に解放（release）するための仕組み。
// - 'owed'（未解放）と 'confirmed'（解放確認済み）の 2 状態を `hosted.cleanup` イベントで記録する。
// - 解放内容は「記述子（descriptor）」リソースとして耐久ストアに公開し、イベントからは参照で指す。
// 主な呼び出し元:
//   - oweHostedTurnCleanup: hosted-harness-session/turn.ts（質問待ち Turn の Runtime 再取得前）
//   - confirmReplacedHostedTurnOwner: hosted-workspace-tool-turn.ts（Runtime 所有者の置き換え時）
//   - reconcileHostedTurnCleanup / hasHostedCleanupDebt 等:
//     hosted-harness-session/runtime-ownership.ts、lifecycle-routes.ts、session-suspension.ts、
//     session-open.ts、wake-scheduler.ts、turn-cancellation.ts
// クラッシュしても負債がジャーナルに残るため、再起動後に解放をやり直せる（リソースリーク防止）。
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { parseHostedRecoveryResource } from '@qwen-code/qwen-code-core/managed-runtime/hosted-recovery-records.js';
import { parseChildRun } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-record.js';
import { parseMonitorRun } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import { managedCommandId } from '@qwen-code/qwen-code-core/managed-runtime/managed-command-id.js';
import {
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
  MANAGED_SESSION_LIMITS,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
  hostedRuntimeSessionId,
  type HostedWorkspaceBrokerOptions,
} from './hosted-workspace-broker.js';
import { readHostedFileHistory } from './hosted-file-history.js';

// 【補足】解放すべき Runtime の記述子（耐久リソース 'hosted-turn-cleanup' の本文）。
// bindingId + generation で Broker 上の特定の割り当て世代を指し、別世代を誤って解放しないようにする。
// フィールド数（8 個）は readDescriptor() の検証と一致させる必要がある。
interface CleanupDescriptor {
  v: 1;
  sessionKey: ManagedSession['authority']['sessionHeader']['sessionKey'];
  promptId: string;
  runtimeSessionId: string;
  bindingId: string;
  generation: string;
  workspaceGeneration: string;
  fileHistoryTurnId: string;
}

// 【補足】「ホールド（hold）」: Broker が「バックグラウンド実行（シェル等）がまだ使用中」として
// 解放を拒否（409 runtime_session_held）した負債。正当なバックグラウンド保持の証拠がある場合に限り、
// 負債を残したまま一時的に許容する。runtime-ownership.ts が session.cleanupHolds として保持する。
export interface HostedCleanupHold {
  cleanupId: string;
  descriptorRef: ManagedSessionDurableRef;
  runtimeSessionId: string;
}

// 【補足】reconcileHostedTurnCleanup の結果。states は promptId → 状態、held は promptId → ホールド。
export interface HostedCleanupResult {
  states: Map<string, 'owed' | 'confirmed'>;
  held: Map<string, HostedCleanupHold>;
}

// 【補足】負債の ID を作る。':confirmed' を付けたイベント ID が上限バイト数を超える場合は
// SHA-256 で短縮した ID を使う。短縮前の ID（originalId）でも既存イベントを探せるよう両方返す
// （【推測】短縮導入前に記録されたイベントとの互換のため）。
function cleanupIdentity(promptId: string, runtimeSessionId: string) {
  const originalId = `hosted-cleanup:${promptId}:${runtimeSessionId}`;
  const cleanupId =
    Buffer.byteLength(`${originalId}:confirmed`) >
    MANAGED_SESSION_LIMITS.maxIdBytes
      ? `hosted-cleanup:${createHash('sha256').update(originalId).digest('hex')}`
      : originalId;
  return { originalId, cleanupId };
}

// 【補足】`hosted.cleanup` イベント（状態 owed / confirmed）をジャーナルに追記する。
// eventId を commandId にも使うので、同じ状態の再記録は冪等になる。
// subject に現在のアクティベーションを入れ、どの実行世代が記録したかを残す。
async function commitCleanup(
  session: ManagedSession,
  cleanupId: string,
  descriptorRef: ManagedSessionDurableRef,
  state: 'owed' | 'confirmed',
): Promise<void> {
  const authority = session.authority;
  const activation = session.activation;
  const rawEventId = `${cleanupId}:${state}`;
  const eventId =
    Buffer.byteLength(rawEventId) <= MANAGED_SESSION_LIMITS.maxIdBytes
      ? rawEventId
      : `hosted-cleanup:${createHash('sha256').update(rawEventId).digest('hex')}`;
  await authority.appendExecutionEvent(
    {
      operation: 'hostedCleanup',
      commandId: managedCommandId(eventId),
      sessionKey: authority.sessionHeader.sessionKey,
      contentDigest: createHash('sha256')
        .update(`${descriptorRef.digest}:${state}`)
        .digest('hex'),
    },
    (sequence) => ({
      v: 1,
      sequence,
      eventId,
      sessionKey: authority.sessionHeader.sessionKey,
      kind: 'hosted.cleanup',
      occurredAt: Date.now(),
      subject: {
        type: 'activation',
        scopeId: activation.activationId,
        ...activation,
      },
      payload: { cleanupId, descriptorRef, state },
    }),
    { class: 'harness', activation },
  );
}

// 【補足】Turn（promptId）が使う Runtime の解放負債を 'owed' として記録する。
//   - broker が Runtime を持っていなければ何もしない。
//   - 既に負債イベントがある場合: 'owed' 以外（既に解放済み）なら例外、
//     記述子の Runtime 世代が現在の broker と違えば例外、同じなら何もしない（冪等）。
//   - 無い場合: 記述子を公開し、'owed' イベントを追記する。
export async function oweHostedTurnCleanup(
  session: ManagedSession,
  promptId: string,
  broker: HostedWorkspaceBroker,
): Promise<void> {
  if (!broker.runtime) return;
  const { originalId, cleanupId } = cleanupIdentity(
    promptId,
    broker.runtimeSessionId,
  );
  const existing = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast(
      (event) =>
        event.kind === 'hosted.cleanup' &&
        (event.payload['cleanupId'] === cleanupId ||
          event.payload['cleanupId'] === originalId),
    );
  if (existing) {
    if (existing.payload['state'] !== 'owed')
      throw new Error('Original Runtime owner was already released.');
    const descriptor = await readDescriptor(
      session,
      existing.payload['descriptorRef'],
    );
    if (
      !isDeepStrictEqual(
        {
          bindingId: descriptor.bindingId,
          generation: descriptor.generation,
          workspaceGeneration: descriptor.workspaceGeneration,
        },
        broker.runtime,
      )
    )
      throw new Error('Cleanup Runtime owner changed.');
    return;
  }
  const descriptor: CleanupDescriptor = {
    v: 1,
    sessionKey: session.authority.sessionHeader.sessionKey,
    promptId,
    runtimeSessionId: broker.runtimeSessionId,
    ...broker.runtime,
    fileHistoryTurnId: promptId,
  };
  const ref = await session.resources.publish(
    'hosted-turn-cleanup',
    Buffer.from(JSON.stringify(descriptor)),
  );
  await commitCleanup(session, cleanupId, ref, 'owed');
}

// 【補足】Runtime の所有者（binding/generation）が置き換わった場合に、記述子が指す古い所有者を
// Broker から解放する。解放したら true、対象外・同一所有者なら false を返す。
// ワークスペース世代（workspaceGeneration）が変わっていたら、安全に判断できないので例外にする。
// 注意: ここでは 'confirmed' の記録は行わない（後の reconcileHostedTurnCleanup が担当）。
export async function confirmReplacedHostedTurnOwner(
  session: ManagedSession,
  promptId: string,
  broker: HostedWorkspaceBroker,
  options: HostedWorkspaceBrokerOptions,
): Promise<boolean> {
  if (!broker.runtime) return false;
  const { originalId, cleanupId } = cleanupIdentity(
    promptId,
    broker.runtimeSessionId,
  );
  const existing = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast(
      (event) =>
        event.kind === 'hosted.cleanup' &&
        [originalId, cleanupId].includes(event.payload['cleanupId'] as string),
    );
  if (existing?.payload['state'] !== 'owed') return false;
  const descriptor = await readDescriptor(
    session,
    existing.payload['descriptorRef'],
  );
  if (
    descriptor.promptId !== promptId ||
    descriptor.runtimeSessionId !== broker.runtimeSessionId
  )
    throw new Error('Invalid cleanup owner.');
  if (descriptor.workspaceGeneration !== broker.runtime.workspaceGeneration)
    throw new Error('Original Workspace generation changed.');
  if (
    descriptor.bindingId === broker.runtime.bindingId &&
    descriptor.generation === broker.runtime.generation &&
    descriptor.workspaceGeneration === broker.runtime.workspaceGeneration
  )
    return false;
  await new HostedWorkspaceBroker(
    options,
    descriptor.sessionKey,
    descriptor.runtimeSessionId,
  ).release({
    bindingId: descriptor.bindingId,
    generation: descriptor.generation,
  });
  return true;
}

// 【補足】記述子リソースを読み、厳格に検証する: 種別と版数、キー数がちょうど 8、
// runtimeSessionId が promptId から導出される値と一致、fileHistoryTurnId が promptId と一致、bindingId が安定 ID、
// generation / workspaceGeneration が 1〜2^63-1 の 10 進文字列（BigInt で上限確認）。
// `2n ** 63n` の n は BigInt リテラル（Java の BigInteger に相当、通常の number では精度不足）。
async function readDescriptor(
  session: ManagedSession,
  value: unknown,
): Promise<CleanupDescriptor> {
  const ref = assertManagedSessionDurableRef(
    value as ManagedSessionJsonValue,
    'cleanup descriptor',
  );
  if (ref.kind !== 'hosted-turn-cleanup' || ref.schemaVersion !== 1)
    throw new Error('Invalid cleanup resource.');
  const body = parseHostedRecoveryResource(
    await session.resources.read(ref),
    session.authority.sessionHeader.sessionKey,
  );
  if (
    Object.keys(body).length !== 8 ||
    body['runtimeSessionId'] !==
      hostedRuntimeSessionId(body['promptId'] as string) ||
    body['fileHistoryTurnId'] !== body['promptId']
  )
    throw new Error('Invalid cleanup owner.');
  assertManagedSessionStableId(body['bindingId'], 'cleanup binding');
  for (const field of ['generation', 'workspaceGeneration'])
    if (
      typeof body[field] !== 'string' ||
      !/^[1-9][0-9]{0,18}$/u.test(body[field] as string) ||
      BigInt(body[field] as string) > 2n ** 63n - 1n
    )
      throw new Error('Invalid cleanup generation.');
  return body as unknown as CleanupDescriptor;
}

// 【補足】未解放（最新状態が 'owed'）の負債が 1 つでもあるかを同期的に判定する。
// cleanupId ごとに最後のイベントで状態を上書きしていくので、最新状態だけが残る。
export function hasHostedCleanupDebt(session: ManagedSession): boolean {
  const states = new Map<string, unknown>();
  for (const event of session.authority.eventsInSequenceRange(
    1,
    session.authority.committedSequence,
  ))
    if (event.kind === 'hosted.cleanup')
      states.set(event.payload['cleanupId'] as string, event.payload['state']);
  return [...states.values()].some((state) => state === 'owed');
}

// 【補足】指定 promptId 以外の Turn に未解放負債があるか。session-suspension.ts がセッション停止
// （suspension）時に、停止対象 Turn 自身の負債を除外して判定するために使う。
export async function hasHostedCleanupDebtExcluding(
  session: ManagedSession,
  promptId: string,
): Promise<boolean> {
  const authority = session.authority;
  const snapshotSequence = authority.committedSequence;
  const latest = new Map(
    authority
      .eventsInSequenceRange(1, snapshotSequence)
      .filter((event) => event.kind === 'hosted.cleanup')
      .map((event) => [event.payload['cleanupId'], event]),
  );
  for (const event of latest.values()) {
    if (event.payload['state'] !== 'owed') continue;
    const descriptor = await readDescriptor(
      session,
      event.payload['descriptorRef'],
    );
    if (descriptor.promptId !== promptId) return true;
  }
  // Debt committed while descriptors were read is absent from the snapshot;
  // report debt conservatively rather than admit an unsafe suspension.
  // 記述子を読んでいる間（await 中）にコミットされた負債はスナップショットに含まれない。
  // 安全でない停止を許すより、保守的に「負債あり」と報告する。
  return authority.committedSequence !== snapshotSequence;
}

// 【補足】記述子の Runtime が「正当なバックグラウンド保持」中である証拠があるかを確かめる。
// child_run / monitor_run ドメインの未確定のシェル実行をすべて調べ、
//   - ツール入力（tool.intent の argsRef）から、このハーネスセッションの実行であることを確認
//   - 同じ runtimeSessionId なら、Runtime の binding/generation が記述子と一致し、開始受領があり、
//     running/waiting かつ running_attached であることを確認
// 1 件でも不整合があれば false。少なくとも 1 件の保持があり、確認中にジャーナルが進んでいなければ true。
async function hasBackgroundHoldEvidence(
  session: ManagedSession,
  descriptor: CleanupDescriptor,
): Promise<boolean> {
  const authority = session.authority;
  const sequence = authority.committedSequence;
  const intents = new Map(
    authority
      .eventsInSequenceRange(1, sequence)
      .filter((event) => event.kind === 'tool.intent')
      .map((event) => [
        event.payload['executionCallId'],
        event.payload['argsRef'],
      ]),
  );
  let held = false;
  for (const domain of ['child_run', 'monitor_run'] as const) {
    for (const entry of authority.extensionRecordsInDomain(domain)) {
      const record =
        domain === 'child_run'
          ? parseChildRun(entry.record)
          : parseMonitorRun(entry.record);
      if ('kind' in record && record.kind !== 'shell') continue;
      const run = record.run;
      if (['settled', 'not_started_proven'].includes(run.execution ?? ''))
        continue;
      const inputRef = intents.get(run.executionCallId);
      if (!inputRef) return false;
      const ref = assertManagedSessionDurableRef(inputRef, 'background owner');
      if (ref.kind !== 'managed-tool-input') return false;
      const input = JSON.parse(
        (await session.resources.read(ref)).toString('utf8'),
      ) as {
        harnessSessionId?: unknown;
        runtimeSessionId?: unknown;
      };
      if (
        input.harnessSessionId !== descriptor.sessionKey.sessionId ||
        typeof input.runtimeSessionId !== 'string'
      )
        return false;
      if (input.runtimeSessionId !== descriptor.runtimeSessionId) continue;
      if (
        !run.runtime ||
        run.runtime.runtimeBindingId !== descriptor.bindingId ||
        run.runtime.generation !== descriptor.generation ||
        !record.startReceiptRef ||
        !['running', 'waiting'].includes(run.state) ||
        run.execution !== 'running_attached'
      )
        return false;
      held = true;
    }
  }
  return held && authority.committedSequence === sequence;
}

/**
 * Whether every unsettled run and owed cleanup of this committed prefix is a
 * verified background hold whose worker owns the observation pull (§4.8).
 * Only then may a suspension exempt the background terms and certify them at
 * its seal: a child_agent or workflow run, a lost or old-generation runtime,
 * a missing start receipt, or a binding whose worker never took over the
 * capture all keep the Session resident.
 *
 * 日本語
 * このコミット済み接頭部分（committed prefix）にある未確定の実行と未解放の後片付けが、すべて
 * 「検証済みのバックグラウンド保持（ワーカーが観測のプル（observation pull）を所有しているもの）」
 * であるかどうか（§4.8）。その場合に限り、停止（suspension）はバックグラウンド条件を免除し、
 * 封印（seal）時にそれらを証明できる。child_agent や workflow の実行、失われた/古い世代の Runtime、
 * 開始受領（start receipt）の欠落、ワーカーがキャプチャを引き継がなかったバインディングは、
 * いずれもセッションを常駐（resident）のままにする。
 *
 * 【補足】observationBindings は「bindingId@generation」形式の集合で、観測を引き継いだワーカーの
 * バインディング一覧。呼び出し元: hosted-harness-session/session-suspension.ts。
 */
export async function backgroundSuspensionCertificate(
  session: ManagedSession,
  observationBindings: ReadonlySet<string> | undefined,
): Promise<boolean> {
  if (!observationBindings || observationBindings.size === 0) return false;
  const authority = session.authority;
  const sequence = authority.committedSequence;
  let held = 0;
  for (const domain of ['child_run', 'monitor_run'] as const) {
    for (const entry of authority.extensionRecordsInDomain(domain)) {
      const record =
        domain === 'child_run'
          ? parseChildRun(entry.record)
          : parseMonitorRun(entry.record);
      if ('kind' in record && record.kind !== 'shell') {
        if (!['settled', 'failed', 'cancelled'].includes(entry.run.state))
          return false;
        continue;
      }
      const run = record.run;
      if (['settled', 'not_started_proven'].includes(run.execution ?? ''))
        continue;
      if (
        !run.runtime ||
        !observationBindings.has(
          `${run.runtime.runtimeBindingId}@${run.runtime.generation}`,
        ) ||
        !record.startReceiptRef ||
        !['running', 'waiting'].includes(run.state) ||
        run.execution !== 'running_attached'
      )
        return false;
      held += 1;
    }
  }
  if (held === 0) return false;
  const latest = new Map(
    authority
      .eventsInSequenceRange(1, sequence)
      .filter((event) => event.kind === 'hosted.cleanup')
      .map((event) => [event.payload['cleanupId'], event]),
  );
  for (const event of latest.values()) {
    if (event.payload['state'] !== 'owed') continue;
    const descriptor = await readDescriptor(
      session,
      event.payload['descriptorRef'],
    );
    if (!(await hasBackgroundHoldEvidence(session, descriptor))) return false;
  }
  return authority.committedSequence === sequence;
}

// 【補足】ホールドで説明できない（＝処理を妨げる）未解放負債があるかを判定する。
// 各 'owed' 負債について、holds に一致するホールドがあり、かつバックグラウンド保持の証拠が
// 今も成り立つ場合だけ「妨げない」とみなす。判定中にジャーナルが進んだら保守的に true。
export async function hasBlockingHostedCleanupDebt(
  session: ManagedSession,
  holds?: ReadonlyMap<string, HostedCleanupHold>,
): Promise<boolean> {
  const sequence = session.authority.committedSequence;
  const latest = new Map(
    session.authority
      .eventsInSequenceRange(1, sequence)
      .filter((event) => event.kind === 'hosted.cleanup')
      .map((event) => [event.payload['cleanupId'], event]),
  );
  for (const event of latest.values()) {
    if (event.payload['state'] !== 'owed') continue;
    const descriptor = await readDescriptor(
      session,
      event.payload['descriptorRef'],
    );
    const hold = holds?.get(descriptor.promptId);
    if (
      !hold ||
      hold.cleanupId !== event.payload['cleanupId'] ||
      hold.runtimeSessionId !== descriptor.runtimeSessionId ||
      !isDeepStrictEqual(hold.descriptorRef, event.payload['descriptorRef']) ||
      !(await hasBackgroundHoldEvidence(session, descriptor))
    )
      return true;
  }
  return session.authority.committedSequence !== sequence;
}

// 【補足】未解放負債を実際に解放し、'confirmed' を記録する（突き合わせ = reconcile）。
// 引数: promptId 指定時はその Turn だけ、drain=true なら Broker に排出（drain）付きで解放、
// excludedPromptId はその Turn を対象外にする。
// 手順（負債ごと）:
//   1. 最新状態が 'owed' で、その Turn が既に settle 済みであるものだけ対象にする
//      （実行中の Turn の Runtime は解放しない）。
//   2. ファイル履歴（file history）の記録がまだ残っていれば例外（先に履歴を確定させる必要がある）。
//   3. Broker に release を依頼する。409 runtime_session_held で、かつバックグラウンド保持の証拠が
//      あればホールドとして held に入れて続行。それ以外の失敗は再スロー。
//   4. 解放できたら 'confirmed' を追記する。
export async function reconcileHostedTurnCleanup(
  session: ManagedSession,
  options: HostedWorkspaceBrokerOptions,
  promptId?: string,
  drain = false,
  excludedPromptId?: string,
): Promise<HostedCleanupResult> {
  const events = session.authority.eventsInSequenceRange(
    1,
    session.authority.committedSequence,
  );
  const latest = new Map<string, (typeof events)[number]>();
  const states = new Map<string, 'owed' | 'confirmed'>();
  const held = new Map<string, HostedCleanupHold>();
  for (const event of events)
    if (event.kind === 'hosted.cleanup')
      latest.set(event.payload['cleanupId'] as string, event);
  for (const [cleanupId, event] of latest) {
    const descriptor = await readDescriptor(
      session,
      event.payload['descriptorRef'],
    );
    if (promptId && descriptor.promptId !== promptId) continue;
    if (descriptor.promptId === excludedPromptId) continue;
    const state = event.payload['state'] as 'owed' | 'confirmed';
    states.set(descriptor.promptId, state);
    if (state !== 'owed') continue;
    if (
      !events.some(
        (item) =>
          item.kind === 'turn.settled' &&
          item.payload['turnId'] === descriptor.promptId,
      )
    )
      continue;
    const history = await readHostedFileHistory(session);
    if (
      history?.pendingUndo ||
      history?.pendingTurn === descriptor.fileHistoryTurnId
    )
      throw new Error('Original file history marker is still owed.');
    const broker = new HostedWorkspaceBroker(
      options,
      descriptor.sessionKey,
      descriptor.runtimeSessionId,
    );
    try {
      await broker.release({
        bindingId: descriptor.bindingId,
        generation: descriptor.generation,
        ...(drain ? { drain: true } : {}),
      });
    } catch (cause) {
      if (
        drain ||
        !(cause instanceof HostedWorkspaceBrokerRejection) ||
        cause.status !== 409 ||
        cause.code !== 'runtime_session_held' ||
        !(await hasBackgroundHoldEvidence(session, descriptor))
      )
        throw cause;
      held.set(descriptor.promptId, {
        cleanupId,
        descriptorRef: assertManagedSessionDurableRef(
          event.payload['descriptorRef'],
          'cleanup descriptor',
        ),
        runtimeSessionId: descriptor.runtimeSessionId,
      });
      continue;
    }
    await commitCleanup(
      session,
      cleanupId,
      assertManagedSessionDurableRef(
        event.payload['descriptorRef'],
        'cleanup descriptor',
      ),
      'confirmed',
    );
    states.set(descriptor.promptId, 'confirmed');
  }
  return { states, held };
}
