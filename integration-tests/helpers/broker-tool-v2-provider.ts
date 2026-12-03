/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Test-only adapter from the Managed Runtime Broker client to the
// ManagedToolV2Client surface used by the provider-media M4 driver.
//
// 日本語
// テスト専用のアダプター: Managed Runtime ブローカーのクライアントを、provider-media M4 ドライバーが使う
// ManagedToolV2Client のインターフェースに合わせる。
//
// 【補足】このファイルの役割: integration-tests/helpers/hosted-provider-media-driver.ts から
// `new BrokerManagedRuntimeProvider({ baseUrl, token })` として使われる。
// packages/cli/src/serve/managed-runtime-broker-client.ts の ManagedRuntimeBrokerClient（ブローカーへの
// HTTP クライアント）を包み、core のツール実行層が期待する ManagedToolV2Client（ツールの準備・確認・実行・
// 状態取得など）の形で操作できるようにする。セッションごとの「呼び出し ID → 実行 ID」の対応もここで保持する。

import { setTimeout as delay } from 'node:timers/promises';
import type {
  ManagedToolExecutionResult,
  ManagedToolInvocationStatus,
  ManagedToolV2Client,
} from '@qwen-code/qwen-code-core/tools/managed-tool-runtime.js';
import type { ManagedToolInvocationReference } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import {
  ManagedRuntimeBrokerClient,
  type ManagedRuntimeBrokerClientOptions,
} from '../../packages/cli/src/serve/managed-runtime-broker-client.js';
import type { ManagedRuntimePrepareRequest } from '../../packages/cli/src/serve/managed-runtime-protocol.js';
import {
  parseManagedRuntimeProviderOperation,
  parseManagedRuntimeProviderResult,
  type ManagedRuntimeProviderOperation,
} from '../../packages/cli/src/serve/managed-runtime-provider-protocol.js';

const REQUEST_TIMEOUT_MS = 60_000;
const POLL_DELAY_MS = 100;
// 【補足】REQUEST_TIMEOUT_MS は各ブローカー呼び出しのタイムアウト、POLL_DELAY_MS は実行完了を待つ
// ポーリング間隔。

// 【補足】確保したランタイムセッション 1 件分の情報。executions は
// ツール呼び出し（invocationId）→ ブローカー側の実行呼び出し ID（executionCallId）の対応表。
interface SessionEntry {
  readonly request: ManagedRuntimePrepareRequest;
  readonly harnessSessionId: string;
  readonly executions: Map<string, string>;
}

interface ExecutionIdentity {
  harnessSessionId: string;
  runtimeSessionId: string;
  executionCallId: string;
  afterSeq?: number;
}

// 【補足】実行状態の照会結果。このアダプターは常に 'known' を返す（'unknown' は型上の互換性のため）。
type Inspection =
  | { outcome: 'known'; status: ManagedToolInvocationStatus }
  | { outcome: 'unknown' };

// 【補足】Managed Runtime プロバイダーのテスト用実装。lifetime（AbortController）は dispose() で中断され、
// 実行中のブローカー呼び出しやポーリング待ちをすべて止める。released は二重解放を防ぐための記録。
export class BrokerManagedRuntimeProvider {
  private readonly client: ManagedRuntimeBrokerClient;
  private readonly lifetime = new AbortController();
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly released = new Set<string>();

  constructor(options: ManagedRuntimeBrokerClientOptions) {
    this.client = new ManagedRuntimeBrokerClient(options);
  }

  // 【補足】ハーネスセッション ID を必須とし、ブローカーでランタイムセッションを確保（acquire）してから、
  // そのセッション用の ManagedToolV2Client を作って返す。
  async getToolV2Client(
    request: ManagedRuntimePrepareRequest,
    context?: { harnessSessionId?: string },
  ): Promise<ManagedToolV2Client> {
    const harnessSessionId = context?.harnessSessionId?.trim();
    if (!harnessSessionId) {
      throw new Error('Harness Session identity is required.');
    }
    await this.client.acquire(request, harnessSessionId, this.signal());
    const entry: SessionEntry = {
      request,
      harnessSessionId,
      executions: new Map(),
    };
    this.sessions.set(request.sessionId, entry);
    return this.createClient(entry);
  }

  // 【補足】ランタイムセッションを解放する。すでに解放済みなら true を即返す（冪等）。
  // セッション情報が無い場合は、request の sessionId をハーネスセッション ID として代用する。
  // 解放できたかどうか（ブローカーの応答）を真偽値で返す。
  async release(
    sessionId: string,
    request?: ManagedRuntimePrepareRequest,
    _options?: { terminal?: boolean },
  ): Promise<boolean> {
    if (this.released.has(sessionId)) return true;
    const entry = this.sessions.get(sessionId);
    const harnessSessionId = entry?.harnessSessionId ?? request?.sessionId;
    if (!harnessSessionId) return false;
    const released = await this.client.release(
      sessionId,
      harnessSessionId,
      this.signal(),
    );
    if (released) {
      this.released.add(sessionId);
      this.sessions.delete(sessionId);
    }
    return released;
  }

  // 【補足】指定した実行の現在の状態をブローカーに問い合わせる（afterSeq 以降の進捗のみを取得できる）。
  async inspectExecution(identity: ExecutionIdentity): Promise<Inspection> {
    const status = await this.client.getExecution(
      identity.runtimeSessionId,
      identity.harnessSessionId,
      identity.executionCallId,
      identity.afterSeq,
      this.signal(),
    );
    return { outcome: 'known', status };
  }

  dispose(): void {
    this.lifetime.abort();
  }

  // 【補足】AbortSignal.any() で「プロバイダーの寿命」と「1 リクエストのタイムアウト」を合成し、
  // どちらかが発火したら中断されるシグナルを作る（Node 20.3 以降の API）。
  private signal(): AbortSignal {
    return AbortSignal.any([
      this.lifetime.signal,
      AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    ]);
  }

  // 【補足】1 セッション分の ManagedToolV2Client を組み立てる。
  //   - 多くの操作（履歴、マニフェスト、ターン開始、準備、確認、プリフライト）は control() で
  //     プロバイダー操作として検証・送信し、応答も検証してから返す
  //   - prepareExecution は実行を予約し、invocationId → executionCallId を記録する
  //   - execute は実行を開始し、state が 'settled'（確定）になるまで POLL_DELAY_MS ごとにポーリングする
  //   - status / cancel は実行状態を問い合わせる
  // `...(x === undefined ? {} : { x })` は、値が undefined のときはキー自体を含めないための書き方。
  private createClient(entry: SessionEntry): ManagedToolV2Client {
    const control = async (operation: ManagedRuntimeProviderOperation) => {
      const session = {
        harnessSessionId: entry.harnessSessionId,
        runtimeSessionId: entry.request.sessionId,
        turnKind: entry.request.turnKind,
      };
      const parsed = parseManagedRuntimeProviderOperation(operation, session);
      return parseManagedRuntimeProviderResult(
        parsed,
        await this.client.control(
          entry.request.sessionId,
          entry.harnessSessionId,
          parsed,
          this.signal(),
        ),
        session,
      );
    };
    const executionCallId = (
      reference: ManagedToolInvocationReference,
    ): string => {
      const id = entry.executions.get(reference.invocationId);
      if (!id) {
        throw new Error('Managed Runtime execution was not prepared.');
      }
      return id;
    };
    return {
      fileHistory: {
        bind: (binding) => control({ kind: 'bind-history', binding }),
        checkpoint: (promptId) => control({ kind: 'checkpoint', promptId }),
        snapshot: () => control({ kind: 'history' }),
      },
      manifest: () => control({ kind: 'manifest' }),
      beginTurn: async (identity) => {
        await control({ kind: 'begin-turn', identity });
      },
      prepare: (identity, toolName, input, modification, mediaContext) =>
        control({
          kind: 'prepare',
          identity,
          toolName,
          input,
          ...(modification === undefined ? {} : { modification }),
          ...(mediaContext === undefined ? {} : { mediaContext }),
        }),
      confirmation: (reference) => control({ kind: 'confirmation', reference }),
      confirm: async (reference, outcome, payload, phase) => {
        await control({
          kind: 'confirm',
          reference,
          outcome,
          ...(payload === undefined ? {} : { payload }),
          ...(phase === undefined ? {} : { phase }),
        });
      },
      preflight: (reference) => control({ kind: 'preflight', reference }),
      prepareExecution: async (reference) => {
        const reservation = await this.client.prepareExecution(
          entry.request.sessionId,
          entry.harnessSessionId,
          reference,
          this.signal(),
        );
        entry.executions.set(
          reference.invocationId,
          reservation.executionCallId,
        );
        return {
          executionCallId: reservation.executionCallId,
          invocationBindingId: entry.request.sessionId,
        };
      },
      execute: async (reference) => {
        const callId = executionCallId(reference);
        let status = await this.client.startExecution(
          entry.request.sessionId,
          entry.harnessSessionId,
          callId,
          this.signal(),
        );
        while (status.state !== 'settled') {
          await delay(POLL_DELAY_MS, undefined, {
            signal: this.lifetime.signal,
          });
          status = await this.client.getExecution(
            entry.request.sessionId,
            entry.harnessSessionId,
            callId,
            undefined,
            this.signal(),
          );
        }
        return status.result as ManagedToolExecutionResult;
      },
      status: (reference, afterSeq) =>
        this.client.getExecution(
          entry.request.sessionId,
          entry.harnessSessionId,
          executionCallId(reference),
          afterSeq,
          this.signal(),
        ),
      cancel: (reference) =>
        // The broker client has no execution-cancel route, and the M4 driver
        // only cancels after settlement; return the same settled observation.
        // ブローカーのクライアントには実行キャンセルのルートが無く、M4 ドライバーは確定後にしか
        // キャンセルしない。そのため、同じ確定済みの観測結果を返す。
        this.client.getExecution(
          entry.request.sessionId,
          entry.harnessSessionId,
          executionCallId(reference),
          undefined,
          this.signal(),
        ),
    } as ManagedToolV2Client;
  }
}
