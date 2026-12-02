/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime ブローカー（制御プレーン側でツール実行セッションと
// ツール実行を仲介する HTTP サービス）を呼び出すクライアント ManagedRuntimeBrokerClient を定義する。
// - acquire / release: ランタイムセッション（ツール実行用セッション）の確保と解放
// - control: セッションへの制御操作の転送
// - prepareExecution / startExecution / getExecution: ツール実行の準備（冪等キー付き）・開始・状態取得
// 共通して Bearer トークン認証、応答サイズ上限（8 MiB）、応答エンベロープの身元照合、
// エラー本文の分類（再試行可否）を行う。
// 【補足】調査時点で packages/cli/src 内の本番コードからの生成箇所は見つからず、
// managed-runtime-broker-client.test.ts からのみ使われている。

import { createHash, randomUUID } from 'node:crypto';
// Type-only: under verbatimModuleSyntax an `import { type X }` still loads the
// module, and managed-tool-runtime pulls the whole Config graph into the
// serve fast path (scripts/check-serve-fast-path-bundle.js).
//
// 日本語
// 型のみの import にしている: verbatimModuleSyntax 下では `import { type X }` と書いても
// モジュール自体は読み込まれてしまい、managed-tool-runtime は Config の依存グラフ全体を
// serve の高速起動経路（scripts/check-serve-fast-path-bundle.js が検査）に引き込んでしまうため。
// 【補足】`import type { ... }` 文全体なら、コンパイル後に import 文ごと消える。
import type {
  ManagedToolExecutionResult,
  ManagedToolInvocationStatus,
} from '@qwen-code/qwen-code-core/tools/managed-tool-runtime.js';
import type { ManagedToolInvocationReference } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import { resolveManagedRuntimeBrokerBaseUrl } from './managed-runtime-broker-url.js';
import type { ManagedRuntimePrepareRequest } from './managed-runtime-protocol.js';

// 【補足】`1 as const` で型がリテラル型 1 になる（number ではなく）。エンベロープの型にも使われる。
export const MANAGED_RUNTIME_BROKER_PROTOCOL_VERSION = 1 as const;
export const MANAGED_RUNTIME_BROKER_ROUTE_PREFIX =
  '/internal/runtime-broker/v1' as const;

const MAX_BROKER_RESPONSE_BYTES = 8 * 1024 * 1024;

// 【補足】ブローカー応答に共通する外枠。要求したセッション ID と一致するかを parseEnvelope() で照合する。
interface BrokerEnvelope {
  readonly protocolVersion: typeof MANAGED_RUNTIME_BROKER_PROTOCOL_VERSION;
  readonly harnessSessionId: string;
  readonly runtimeSessionId: string;
}

interface BrokerAcquireResponse extends BrokerEnvelope {
  readonly acquired: true;
}

interface BrokerControlResponse extends BrokerEnvelope {
  readonly result: unknown;
}

interface BrokerExecutionResponse extends BrokerEnvelope {
  readonly executionCallId: string;
  readonly status: ManagedToolInvocationStatus;
}

interface BrokerReleaseResponse extends BrokerEnvelope {
  readonly released: true;
}

// Wire failures may retry; deterministic response-size failures must not.
// 通信路上の失敗は再試行してよいが、決定的に起きる応答サイズ超過の失敗は再試行してはならない。
class BrokerWireError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'BrokerWireError';
  }
}

// 【補足】ブローカーが非 2xx の HTTP ステータスを返したときの例外。code/retryable/reason は
// エラー本文が規定の形式だった場合だけ設定される。
class BrokerResponseError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    readonly retryable?: boolean,
    reason?: string,
  ) {
    super(
      `Managed Runtime Broker returned HTTP ${status}.${reason ? ` ${reason}` : ''}`,
    );
    this.name = 'BrokerResponseError';
  }
}

// 【補足】再試行してよいか: 5xx で retryable が明示的に false でないもの、再試行可能な通信エラー、
// それ以外の未知の例外（fetch のネットワークエラー等）は true。4xx は再試行しない。
function canRetryBrokerRequest(error: unknown): boolean {
  if (error instanceof BrokerResponseError) {
    return error.status >= 500 && error.retryable !== false;
  }
  if (error instanceof BrokerWireError) return error.retryable;
  return true;
}

export interface ManagedRuntimeBrokerClientOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly fetch?: typeof fetch;
}

// 【補足】応答本文を上限付きでストリーム読み取りする。上限を超えた時点で読み取りを
// キャンセルし、再試行不可の BrokerWireError を投げる（巨大応答でメモリを使い果たさないため）。
async function readBoundedResponseText(
  response: Response,
  maxResponseBytes: number,
): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      totalBytes += chunk.value.byteLength;
      if (totalBytes > maxResponseBytes) {
        await reader.cancel().catch(() => undefined);
        throw new BrokerWireError(
          'Managed Runtime Broker response exceeded its limit.',
          false,
        );
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Managed Runtime Broker returned an invalid response.');
  }
  return value as Record<string, unknown>;
}

// 【補足】ID 文字列の検証（1〜512 文字、NUL 文字なし）。
function boundedId(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 512 ||
    value.includes('\0')
  ) {
    throw new Error(`Managed Runtime Broker returned an invalid ${label}.`);
  }
  return value;
}

function parseExecutionResult(value: unknown): ManagedToolExecutionResult {
  const input = record(value);
  if (
    !['not_started', 'success', 'error', 'cancelled'].includes(
      String(input['executionStatus']),
    )
  ) {
    throw new Error(
      'Managed Runtime Broker returned an invalid execution result.',
    );
  }
  return structuredClone(value) as ManagedToolExecutionResult;
}

// 【補足】ツール実行状態の検証。state は prepared/executing/cancel_requested/settled のいずれか、
// 進捗（progress）の連番 seq などを確認し、settled のときだけ result を持つこと
// （未決着なのに result があれば「早すぎる結果」として拒否）を保証する。
function parseInvocationStatus(value: unknown): ManagedToolInvocationStatus {
  const input = record(value);
  if (
    !['prepared', 'executing', 'cancel_requested', 'settled'].includes(
      String(input['state']),
    ) ||
    typeof input['cancelRequested'] !== 'boolean' ||
    !Number.isSafeInteger(input['lastSeq']) ||
    Number(input['lastSeq']) < 0 ||
    !Number.isSafeInteger(input['firstAvailableSeq']) ||
    Number(input['firstAvailableSeq']) < 0 ||
    typeof input['progressGap'] !== 'boolean' ||
    !Array.isArray(input['progress'])
  ) {
    throw new Error(
      'Managed Runtime Broker returned an invalid execution status.',
    );
  }
  for (const event of input['progress']) {
    const progress = record(event);
    if (
      !Number.isSafeInteger(progress['seq']) ||
      Number(progress['seq']) < 0 ||
      !('output' in progress)
    ) {
      throw new Error(
        'Managed Runtime Broker returned invalid execution progress.',
      );
    }
  }
  if (input['state'] === 'settled') {
    parseExecutionResult(input['result']);
  } else if (input['result'] !== undefined) {
    throw new Error(
      'Managed Runtime Broker returned a premature execution result.',
    );
  }
  return structuredClone(value) as ManagedToolInvocationStatus;
}

// 【補足】ツール実行準備の冪等キー。ハーネスセッション・プロンプト ID・ツール呼び出し ID・
// 引数ダイジェスト・呼び出し ID を NUL 区切りで連結した sha256。同じ呼び出しの再送では同じキーになり、
// ブローカー側で二重実行を防げる。
function executionIdempotencyKey(
  harnessSessionId: string,
  reference: ManagedToolInvocationReference,
): string {
  return createHash('sha256')
    .update(harnessSessionId)
    .update('\0')
    .update(reference.promptId)
    .update('\0')
    .update(reference.callId)
    .update('\0')
    .update(reference.argsDigest)
    .update('\0')
    .update(reference.invocationId)
    .digest('hex');
}

export class ManagedRuntimeBrokerClient {
  private readonly baseUrl: URL;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  // 【補足】ベース URL は managed-runtime-broker-url.ts で厳格に検証される。fetch は
  // テストで差し替えられるよう注入可能（省略時はグローバル fetch）。
  constructor(options: ManagedRuntimeBrokerClientOptions) {
    this.baseUrl = resolveManagedRuntimeBrokerBaseUrl(options.baseUrl);
    this.token = options.token.trim();
    if (!this.token)
      throw new Error('Managed Runtime Broker token is required.');
    this.fetchImpl = options.fetch ?? fetch;
  }

  // 【補足】ランタイムセッションを確保する（tool-sessions:acquire）。requestId は毎回新規の UUID。
  async acquire(
    request: ManagedRuntimePrepareRequest,
    harnessSessionId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const response = await this.requestJson(
      'POST',
      'tool-sessions:acquire',
      {
        protocolVersion: MANAGED_RUNTIME_BROKER_PROTOCOL_VERSION,
        requestId: randomUUID(),
        harnessSessionId,
        runtimeSessionId: request.sessionId,
        turnKind: request.turnKind,
      },
      signal,
    );
    const envelope = this.parseEnvelope(
      response,
      harnessSessionId,
      request.sessionId,
    ) as BrokerAcquireResponse;
    if (envelope.acquired !== true) {
      throw new Error('Managed Runtime Broker did not acquire the Session.');
    }
  }

  async control(
    runtimeSessionId: string,
    harnessSessionId: string,
    operation: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const response = await this.requestJson(
      'POST',
      `tool-sessions/${encodeURIComponent(runtimeSessionId)}/control`,
      {
        protocolVersion: MANAGED_RUNTIME_BROKER_PROTOCOL_VERSION,
        requestId: randomUUID(),
        harnessSessionId,
        operation,
      },
      signal,
    );
    return (
      this.parseEnvelope(
        response,
        harnessSessionId,
        runtimeSessionId,
      ) as BrokerControlResponse
    ).result;
  }

  // 【補足】ツール実行を準備し、実行呼び出し ID と初期状態を受け取る。冪等キーがあるので、
  // 再試行可能な失敗に限り 1 回だけ同じ本文で再送する（中断シグナル発火時は再送しない）。
  async prepareExecution(
    runtimeSessionId: string,
    harnessSessionId: string,
    reference: ManagedToolInvocationReference,
    signal: AbortSignal,
  ): Promise<{ executionCallId: string; status: ManagedToolInvocationStatus }> {
    const body = {
      protocolVersion: MANAGED_RUNTIME_BROKER_PROTOCOL_VERSION,
      requestId: randomUUID(),
      idempotencyKey: executionIdempotencyKey(harnessSessionId, reference),
      harnessSessionId,
      runtimeSessionId,
      turnId: reference.promptId,
      toolCallId: reference.callId,
      requestDigest: reference.argsDigest,
      reference,
    };
    let response: unknown;
    try {
      response = await this.requestJson(
        'POST',
        'executions:prepare',
        body,
        signal,
      );
    } catch (error) {
      if (signal.aborted || !canRetryBrokerRequest(error)) {
        throw error;
      }
      response = await this.requestJson(
        'POST',
        'executions:prepare',
        body,
        signal,
      );
    }
    const envelope = this.parseEnvelope(
      response,
      harnessSessionId,
      runtimeSessionId,
    ) as BrokerExecutionResponse;
    return {
      executionCallId: boundedId(envelope.executionCallId, 'executionCallId'),
      status: parseInvocationStatus(envelope.status),
    };
  }

  async startExecution(
    runtimeSessionId: string,
    harnessSessionId: string,
    executionCallId: string,
    signal: AbortSignal,
  ): Promise<ManagedToolInvocationStatus> {
    const response = await this.requestJson(
      'POST',
      `executions/${encodeURIComponent(executionCallId)}:start`,
      {
        protocolVersion: MANAGED_RUNTIME_BROKER_PROTOCOL_VERSION,
        requestId: randomUUID(),
        harnessSessionId,
        runtimeSessionId,
      },
      signal,
    );
    const envelope = this.parseEnvelope(
      response,
      harnessSessionId,
      runtimeSessionId,
    ) as BrokerExecutionResponse;
    if (envelope.executionCallId !== executionCallId) {
      throw new Error('Managed Runtime Broker execution identity changed.');
    }
    return parseInvocationStatus(envelope.status);
  }

  // 【補足】実行状態の取得（GET）。afterSeq を渡すとそれより後の進捗だけを受け取る【推測】。
  async getExecution(
    runtimeSessionId: string,
    harnessSessionId: string,
    executionCallId: string,
    afterSeq: number | undefined,
    signal: AbortSignal,
  ): Promise<ManagedToolInvocationStatus> {
    const query = new URLSearchParams({
      requestId: randomUUID(),
      harnessSessionId,
      runtimeSessionId,
    });
    if (afterSeq !== undefined) query.set('afterSeq', String(afterSeq));
    const response = await this.requestJson(
      'GET',
      `executions/${encodeURIComponent(executionCallId)}?${query}`,
      undefined,
      signal,
    );
    const envelope = this.parseEnvelope(
      response,
      harnessSessionId,
      runtimeSessionId,
    ) as BrokerExecutionResponse;
    if (envelope.executionCallId !== executionCallId) {
      throw new Error('Managed Runtime Broker execution identity changed.');
    }
    return parseInvocationStatus(envelope.status);
  }

  async release(
    runtimeSessionId: string,
    harnessSessionId: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const response = await this.requestJson(
      'POST',
      `tool-sessions/${encodeURIComponent(runtimeSessionId)}:release`,
      {
        protocolVersion: MANAGED_RUNTIME_BROKER_PROTOCOL_VERSION,
        requestId: randomUUID(),
        harnessSessionId,
      },
      signal,
    );
    const envelope = this.parseEnvelope(
      response,
      harnessSessionId,
      runtimeSessionId,
    ) as BrokerReleaseResponse;
    return envelope.released === true;
  }

  // 【補足】応答のプロトコルバージョンとセッション ID が要求と一致するか確認する。
  // 取り違えた応答（別セッション宛て）を受け入れないための防御。
  private parseEnvelope(
    value: unknown,
    harnessSessionId: string,
    runtimeSessionId: string,
  ): BrokerEnvelope {
    const input = record(value);
    if (
      input['protocolVersion'] !== MANAGED_RUNTIME_BROKER_PROTOCOL_VERSION ||
      input['harnessSessionId'] !== harnessSessionId ||
      input['runtimeSessionId'] !== runtimeSessionId
    ) {
      throw new Error('Managed Runtime Broker response identity changed.');
    }
    return input as unknown as BrokerEnvelope;
  }

  // 【補足】ブローカーへの共通 HTTP 呼び出し。処理の流れ:
  //   1. ベース URL + '/internal/runtime-broker/v1/<path>' に Bearer トークン付きで送信
  //   2. Content-Length が上限超なら本文を読まずに破棄して失敗（再試行不可）
  //   3. 非 2xx: 本文を上限付きで読み、規定形式なら code/retryable/reason を抽出して BrokerResponseError
  //   4. 2xx: 本文を上限付きで読み JSON として解析（解析失敗は再試行可の BrokerWireError）
  private async requestJson(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    signal: AbortSignal,
  ): Promise<unknown> {
    const response = await this.fetchImpl(
      new URL(
        `${MANAGED_RUNTIME_BROKER_ROUTE_PREFIX.slice(1)}/${path}`,
        this.baseUrl,
      ),
      {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal,
      },
    );
    // A declared over-limit response classifies identically on both status
    // arms: cancel it without reading a byte instead of buffering a doomed
    // error body up to the limit first.
    // 上限超過を宣言している応答は、ステータスが成功/失敗のどちらでも同じ分類になる。
    // 失敗が確定している本文を上限までバッファしてから捨てるのではなく、1 バイトも読まずにキャンセルする。
    const contentLength = Number(response.headers.get('content-length'));
    if (
      Number.isFinite(contentLength) &&
      contentLength > MAX_BROKER_RESPONSE_BYTES
    ) {
      await response.body?.cancel().catch(() => undefined);
      throw new BrokerWireError(
        'Managed Runtime Broker response exceeded its limit.',
        false,
      );
    }
    if (!response.ok) {
      let code: string | undefined;
      let retryable: boolean | undefined;
      let reason: string | undefined;
      // The read stays outside the classification try: an over-limit error
      // body keeps its size classification instead of being erased into an
      // unclassified refusal, while a merely undecodable one still falls
      // through to the status-graded BrokerResponseError below.
      // 読み取りは分類用の try の外に置く: 上限超過のエラー本文はサイズ超過という分類を保ち、
      // 未分類の拒否に塗りつぶされない。一方、単に解読できない本文は下のステータスで
      // 等級付けされる BrokerResponseError にそのまま落ちる。
      const text = await readBoundedResponseText(
        response,
        MAX_BROKER_RESPONSE_BYTES,
      );
      try {
        const body = record(JSON.parse(text) as unknown);
        if (
          typeof body['code'] === 'string' &&
          body['code'].length > 0 &&
          body['code'].length <= 512 &&
          !body['code'].includes('\0')
        ) {
          code = body['code'];
        }
        // The Broker's envelope is error, code and retryable, plus details
        // when there are any (a terminal ABANDONED answer carries them).
        // ブローカーのエラー形式は error・code・retryable の 3 つで、詳細があれば details が加わる
        // （終端状態 ABANDONED の応答が details を持つ）。
        // 【補足】この形式を完全に満たし Content-Type が application/json の場合だけ、
        // error 文字列を reason として例外メッセージに含める（任意文字列の混入を防ぐ）。
        const details = body['details'];
        if (
          code !== undefined &&
          typeof body['retryable'] === 'boolean' &&
          Object.keys(body).filter((key) => key !== 'details').length === 3 &&
          (details === undefined ||
            (details !== null &&
              typeof details === 'object' &&
              !Array.isArray(details))) &&
          response.headers
            .get('content-type')
            ?.split(';')[0]
            .trim()
            .toLowerCase() === 'application/json' &&
          typeof body['error'] === 'string' &&
          body['error'].length > 0 &&
          body['error'].length <= 4096 &&
          !body['error'].includes('\0')
        ) {
          reason = body['error'];
        }
        if (typeof body['retryable'] === 'boolean') {
          retryable = body['retryable'];
        }
      } catch {
        // An undecodable or shapeless error body stays unclassified: the
        // refusal below is graded by status alone.
        // 解読できない、または形式を持たないエラー本文は未分類のままにする:
        // 下の拒否はステータスだけで等級付けされる。
      }
      throw new BrokerResponseError(response.status, code, retryable, reason);
    }
    const text = await readBoundedResponseText(
      response,
      MAX_BROKER_RESPONSE_BYTES,
    );
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new BrokerWireError(
        'Managed Runtime Broker returned invalid JSON.',
        true,
      );
    }
  }
}
