/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: Hosted セッションで LLM（モデル）呼び出しの途中にプロセスが落ちた場合に、
// 同じリクエストを再送して復旧（recovery）するための「モデルリクエストのスナップショット」を扱う。
// - createHostedModelRequest()/publishHostedModelRequest(): 送信直前の準備済みリクエスト
//   （LlmPreparedRequest）と、その時点のセッション状態をまとめてリソースとして永続化する
//   （hosted-harness-session/turn.ts から呼ばれ、参照は 'model.attempt' イベントの recoveryRef に記録される）
// - findHostedModelRequest(): 再起動後、未完了のモデル呼び出しを再送できるかを厳格に検証して返す
// - findHostedCommittedModelOutput(): モデル出力が既にコミット済みで、再送せずにターンを進められるかを判定する
// 後者 2 つは hosted-harness-session/session-open.ts のセッション再開処理から呼ばれる。
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { LlmPreparedRequest } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import { hasImagePayloadReferences } from '@qwen-code/qwen-code-core/services/image-payload-references.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  HOSTED_MODEL_REQUEST_BYTES,
  parseHostedRecoveryResource,
} from '@qwen-code/qwen-code-core/managed-runtime/hosted-recovery-records.js';
import {
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
  type ManagedSessionDurableRef,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';

// 【補足】永続化されるモデルリクエストのスナップショット（スキーマ版 v: 1、全 15 フィールド）。
// - sessionKey/definitionRef/rootSnapshotRef: どのセッション・定義・初期スナップショットに属するか
// - sourceActivation/sourceBootId/sourceEventEpoch: 元の呼び出しを行ったプロセス（起動）の識別情報
// - messageId: このリクエストに対するアシスタントメッセージの ID（再送時も同じ ID を使う）
// - round: ターン内でのモデル呼び出しの回数、throughSequence: 準備時点でのジャーナルのコミット位置
// - prepared: LLM に送る準備済みリクエスト本体、requestDigest: その SHA-256（改ざん・破損検出用）
export interface HostedModelRequest {
  v: 1;
  sessionKey: ManagedSession['authority']['sessionHeader']['sessionKey'];
  promptId: string;
  definitionRef: ManagedSessionDurableRef;
  rootSnapshotRef: ManagedSessionDurableRef;
  sourceActivation: ManagedSession['activation'];
  sourceBootId: string;
  sourceEventEpoch: string;
  messageId: string;
  round: number;
  throughSequence: number;
  pendingToolResults: boolean;
  workspaceContext: string | null;
  prepared: LlmPreparedRequest;
  requestDigest: string;
}

// 【補足】準備済みリクエストとセッションの現在状態からスナップショットを作る（まだ永続化はしない）。
// messageId は新規 UUID を払い出す。
export function createHostedModelRequest(
  session: ManagedSession,
  promptId: string,
  prepared: LlmPreparedRequest,
  round: number,
  pendingToolResults: boolean,
  workspaceContext: string | undefined,
  owner: { bootId: string; eventEpoch: string },
): HostedModelRequest {
  const header = session.authority.sessionHeader;
  return {
    v: 1,
    sessionKey: header.sessionKey,
    promptId,
    definitionRef: header.definitionRef,
    rootSnapshotRef: header.rootSnapshotRef,
    sourceActivation: session.activation,
    sourceBootId: owner.bootId,
    sourceEventEpoch: owner.eventEpoch,
    messageId: randomUUID(),
    round,
    throughSequence: session.authority.committedSequence,
    pendingToolResults,
    workspaceContext: workspaceContext ?? null,
    prepared,
    requestDigest: createHash('sha256')
      .update(JSON.stringify(prepared))
      .digest('hex'),
  };
}

// 【補足】スナップショットを 'hosted-model-request' リソースとして公開（永続化）し、その永続参照を返す。
// サイズ上限（HOSTED_MODEL_REQUEST_BYTES）を超える場合は undefined を返し、復旧用スナップショットなしで続行する。
export async function publishHostedModelRequest(
  session: ManagedSession,
  request: HostedModelRequest,
): Promise<ManagedSessionDurableRef | undefined> {
  const bytes = Buffer.from(JSON.stringify(request));
  if (bytes.length > HOSTED_MODEL_REQUEST_BYTES) return undefined;
  return session.resources.publish('hosted-model-request', bytes);
}

// 【補足】指定 promptId の最新のモデル呼び出し試行（'model.attempt' かつ attemptId が `${promptId}:main:` で始まる）
// から recoveryRef を辿り、保存されたリクエストを読み出して検証する。
// 検証内容（どれかに失敗すれば例外、または復旧不可として undefined）:
// 1. 参照の種類・スキーマ版、リソースが同じセッションキーのものか（parseHostedRecoveryResource）
// 2. フィールド数（15）、定義・スナップショット参照が現在のセッションと一致、数値・型の妥当性、
//    prepared の構造（認証ヘッダーや API キー等を保存していないこと）とダイジェストの一致
// 3. 各種 ID が安定 ID の形式であること、完了済みツール呼び出し ID に重複が無いこと、履歴の role/parts の形
// 4. 元の 'started' イベントのアクティベーションがスナップショットの記録と一致すること
// 5. allowCommittedOutput=false の場合、このリクエスト以降にアシスタント出力やツール実行意図が
//    コミットされていないこと（コミット済みなら別の復旧経路の担当）
// 6. ハーネスの実行許可（harnessRunAuthorization）が runnable で、承認待ちが無く、ツールがすべて確定済みで、
//    継続フェーズが再送可能な段階であること
// 7. 画像ペイロード参照を含む履歴は（出力未コミットの場合）再送しない
async function readHostedModelRequest(
  session: ManagedSession,
  promptId: string,
  allowCommittedOutput: boolean,
): Promise<HostedModelRequest | undefined> {
  const events = session.authority.eventsInSequenceRange(
    1,
    session.authority.committedSequence,
  );
  // 【補足】`[...events].reverse()` でコピーしてから逆順にする（元の配列を破壊しないため）。
  const attempt = [...events]
    .reverse()
    .find(
      (event) =>
        event.kind === 'model.attempt' &&
        typeof event.payload['attemptId'] === 'string' &&
        event.payload['attemptId'].startsWith(`${promptId}:main:`),
    );
  if (!attempt || !attempt.payload['recoveryRef']) return undefined;
  const ref = assertManagedSessionDurableRef(
    attempt.payload['recoveryRef'],
    'model recovery request',
  );
  if (ref.kind !== 'hosted-model-request' || ref.schemaVersion !== 1)
    throw new Error('Invalid model request reference.');
  const raw = parseHostedRecoveryResource(
    await session.resources.read(ref),
    session.authority.sessionHeader.sessionKey,
    ref.kind,
  );
  if (raw['promptId'] !== promptId) return undefined;
  // 【補足】`as unknown as T` は二段階の型アサーション（Java のキャストに近いが実行時チェックは無い）。
  // 直後の条件式で実際の形を手作業で検証している。
  const saved = raw as unknown as HostedModelRequest;
  if (
    Object.keys(raw).length !== 15 ||
    !isDeepStrictEqual(
      saved.definitionRef,
      session.authority.sessionHeader.definitionRef,
    ) ||
    !isDeepStrictEqual(
      saved.rootSnapshotRef,
      session.authority.sessionHeader.rootSnapshotRef,
    ) ||
    !Number.isSafeInteger(saved.round) ||
    saved.round < 0 ||
    !Number.isSafeInteger(saved.throughSequence) ||
    saved.throughSequence < 1 ||
    saved.throughSequence >= attempt.sequence ||
    typeof saved.pendingToolResults !== 'boolean' ||
    !(
      saved.workspaceContext === null ||
      typeof saved.workspaceContext === 'string'
    ) ||
    !saved.sourceActivation ||
    Object.keys(saved.sourceActivation).length !== 2 ||
    !Number.isSafeInteger(saved.sourceActivation.epoch) ||
    saved.sourceActivation.epoch < 1 ||
    !saved.prepared ||
    Object.keys(saved.prepared).length !==
      6 +
        (Object.hasOwn(saved.prepared, 'allowPersistentRetry') ? 1 : 0) +
        (Object.hasOwn(saved.prepared, 'contextPrefixLength') ? 1 : 0) ||
    (Object.hasOwn(saved.prepared, 'contextPrefixLength') &&
      (!Number.isSafeInteger(saved.prepared.contextPrefixLength) ||
        saved.prepared.contextPrefixLength! < 0 ||
        saved.prepared.contextPrefixLength! > 5 ||
        saved.prepared.contextPrefixLength! >
          saved.prepared.history?.length)) ||
    (Object.hasOwn(saved.prepared, 'allowPersistentRetry') &&
      typeof saved.prepared.allowPersistentRetry !== 'boolean') ||
    !Array.isArray(saved.prepared.history) ||
    !Array.isArray(saved.prepared.completedToolCallIds) ||
    !Array.isArray(saved.prepared.request?.contents) ||
    Object.keys(saved.prepared.request).length !== 3 ||
    !saved.prepared.request.config ||
    typeof saved.prepared.request.config !== 'object' ||
    Array.isArray(saved.prepared.request.config) ||
    ['abortSignal', 'httpOptions', 'apiKey', 'headers', 'authorization'].some(
      (field) => Object.hasOwn(saved.prepared.request.config, field),
    ) ||
    typeof saved.prepared.request.model !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(saved.prepared.providerPin) ||
    !Number.isSafeInteger(saved.prepared.promptTokensForClamp) ||
    saved.prepared.promptTokensForClamp < 0 ||
    saved.requestDigest !==
      createHash('sha256').update(JSON.stringify(saved.prepared)).digest('hex')
  )
    throw new Error('Invalid saved model request.');
  for (const id of [
    saved.messageId,
    saved.sourceBootId,
    saved.sourceEventEpoch,
    saved.sourceActivation.activationId,
    saved.prepared.routeSelector,
  ])
    assertManagedSessionStableId(id, 'saved model identity');
  if (
    !/^[^:]+:.+$/u.test(saved.prepared.routeSelector) ||
    new Set(saved.prepared.completedToolCallIds).size !==
      saved.prepared.completedToolCallIds.length
  )
    throw new Error('Invalid saved model route or completed calls.');
  for (const id of saved.prepared.completedToolCallIds)
    assertManagedSessionStableId(id, 'completed call');
  for (const content of [
    ...saved.prepared.history,
    ...saved.prepared.request.contents,
  ])
    if (
      !content ||
      !['user', 'model'].includes(content.role ?? '') ||
      !Array.isArray(content.parts) ||
      content.parts.some(
        (part) => !part || typeof part !== 'object' || Array.isArray(part),
      )
    )
      throw new Error('Invalid saved model content.');
  // 【補足】元の試行の 'started' イベントを探し、それを実行したアクティベーションが
  // スナップショットに記録された送信元と同じかを確認する（別プロセスの記録の取り違え防止）。
  const started = events.find(
    (event) =>
      event.kind === 'model.attempt' &&
      event.payload['attemptId'] === attempt.payload['attemptId'] &&
      event.payload['state'] === 'started',
  );
  if (
    started?.subject?.type !== 'activation' ||
    started.subject.activationId !== saved.sourceActivation.activationId ||
    started.subject.epoch !== saved.sourceActivation.epoch
  )
    throw new Error('Saved model source differs from original attempt.');
  // Any committed output after this request belongs to a different recovery path.
  // 【補足】（上の行の訳）このリクエストより後にコミットされた出力は、別の復旧経路が扱うものである。
  if (
    !allowCommittedOutput &&
    events.some(
      (event) =>
        event.sequence > saved.throughSequence &&
        ((event.kind === 'message.committed' &&
          event.payload['role'] === 'assistant') ||
          event.kind === 'tool.intent'),
    )
  )
    return undefined;
  const verdict = await session.authority.harnessRunAuthorization();
  if (
    verdict.status !== 'runnable' ||
    verdict.checkpoint.approval ||
    !(verdict.checkpoint.tools?.items ?? []).every(
      (item) => item.state === 'settled',
    ) ||
    ![
      'before_model',
      'model_output_committed',
      'results_ready',
      'turn_settled',
    ].includes(verdict.checkpoint.continuation.phase)
  )
    return undefined;
  if (
    !allowCommittedOutput &&
    hasImagePayloadReferences(saved.prepared.history)
  )
    return undefined;
  return saved;
}

// 【補足】未完了のモデル呼び出しを再送するために、保存済みリクエストを取得する（出力がコミット済みなら対象外）。
export async function findHostedModelRequest(
  session: ManagedSession,
  promptId: string,
): Promise<HostedModelRequest | undefined> {
  return readHostedModelRequest(session, promptId, false);
}

// 【補足】最新のモデル呼び出し試行が 'output_committed' で、その出力（ツール呼び出しを含まない
// 最終的なアシスタント発話）がコミット済みであれば、再送せずにターンを確定できるとみなして返す。
// 条件:
// 1. 最新の試行の state が output_committed であること
// 2. recoveryRef があればスナップショットが検証に通り、最後のメッセージの uuid が messageId と一致すること
// 3. 記録の最後がテキストのみのアシスタント発話で、そのコミットが試行より後であること
// 4. 実行許可が runnable で承認待ちが無く、ツール結果がすべて消費済みであること
// 戻り値は保存済みリクエスト、またはスナップショットが無い場合は { promptId } だけのオブジェクト。
export async function findHostedCommittedModelOutput(
  session: ManagedSession,
  promptId: string,
): Promise<{ promptId: string } | undefined> {
  const events = session.authority.eventsInSequenceRange(
    1,
    session.authority.committedSequence,
  );
  const latestAttempt = events.findLast(
    (event) =>
      event.kind === 'model.attempt' &&
      typeof event.payload['attemptId'] === 'string' &&
      event.payload['attemptId'].startsWith(`${promptId}:main:`),
  );
  if (latestAttempt?.payload['state'] !== 'output_committed') return;
  const saved = latestAttempt.payload['recoveryRef']
    ? await readHostedModelRequest(session, promptId, true)
    : undefined;
  if (latestAttempt.payload['recoveryRef'] && !saved) return;
  const current = (await session.sink.project()).filter(
    (item) => item.daemonPromptId === promptId,
  );
  const last = current.at(-1);
  if (
    last?.type !== 'assistant' ||
    (saved && last.uuid !== saved.messageId) ||
    !last.message?.parts?.length ||
    last.message.parts.some((part) => part.functionCall)
  )
    return;
  const committed = events.findLast(
    (event) =>
      event.kind === 'message.committed' &&
      event.payload['messageId'] === last.uuid,
  );
  if (!committed || committed.sequence <= latestAttempt.sequence) return;
  const verdict = await session.authority.harnessRunAuthorization();
  if (
    verdict.status !== 'runnable' ||
    verdict.checkpoint.approval ||
    ![
      'before_model',
      'model_output_committed',
      'results_ready',
      'turn_settled',
    ].includes(verdict.checkpoint.continuation.phase) ||
    (verdict.checkpoint.tools?.items ?? []).some((item) => !item.consumed)
  )
    return;
  return saved ?? { promptId };
}
