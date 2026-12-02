/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャネルワーカー（子プロセス。../commands/channel/daemon-worker.ts）と
// 親のデーモン（./channel-worker-supervisor.ts）の間で、「チャネルループ MCP」（channel loop MCP。
// セッションごとにワーカー側が提供する MCP サーバー。packages/channels/base の DaemonChannelBridge が使う）の
// メッセージを Node.js の IPC（process.send / 'message' イベント）でやり取りするためのプロトコル定義と、
// ワーカー側の実装 ChannelLoopMcpWorkerHost。
// メッセージの流れ:
//  - ワーカー → 親: channel_loop_mcp_register / unregister（セッションのハンドラ登録・解除）
//  - 親 → ワーカー: channel_loop_mcp_control_result（登録・解除の結果）
//  - 親 → ワーカー: channel_loop_mcp_message（MCP の JSON-RPC 要求。createChannelLoopMcpRequest で生成）
//  - ワーカー → 親: channel_loop_mcp_result（ハンドラの応答）
// IPC は信頼境界をまたぐ入力として扱い、型ガード（is...Message）で形と長さを厳密に検証する。

import { randomUUID } from 'node:crypto';
import type { DaemonChannelLoopMcpHost } from '@qwen-code/channel-base';

// 【補足】IPC 要求のタイムアウト（30 秒）と、同時に処理中にできる要求の上限（64 件）。親側
// （channel-worker-supervisor.ts）でも同じ値を使う。ID・セッション ID・エラー文の長さ上限は、
// 不正または巨大なメッセージでメモリを浪費しないための防御。
export const CHANNEL_LOOP_MCP_IPC_TIMEOUT_MS = 30_000;
export const MAX_CHANNEL_LOOP_MCP_IN_FLIGHT = 64;
const MAX_IPC_ID_LENGTH = 128;
const MAX_SESSION_ID_LENGTH = 512;
const MAX_ERROR_LENGTH = 512;

// 【補足】JSON-RPC メッセージは中身を解釈せずに素通しするので、汎用のオブジェクト型として扱う。
type JsonRpcMessage = Record<string, unknown>;

export interface ChannelLoopMcpRegisterMessage {
  type: 'channel_loop_mcp_register';
  id: string;
  sessionId: string;
}

export interface ChannelLoopMcpUnregisterMessage {
  type: 'channel_loop_mcp_unregister';
  id: string;
  sessionId: string;
}

export interface ChannelLoopMcpControlResultMessage {
  type: 'channel_loop_mcp_control_result';
  id: string;
  ok: boolean;
  error?: string;
}

export interface ChannelLoopMcpRequestMessage {
  type: 'channel_loop_mcp_message';
  id: string;
  sessionId: string;
  payload: JsonRpcMessage;
}

export interface ChannelLoopMcpResultMessage {
  type: 'channel_loop_mcp_result';
  id: string;
  ok: boolean;
  payload?: JsonRpcMessage;
  error?: string;
}

export type ChannelLoopMcpControlMessage =
  | ChannelLoopMcpRegisterMessage
  | ChannelLoopMcpUnregisterMessage;

// 【補足】IPC 送信関数の型。Node.js の process.send() と同じシグネチャ（送信完了時のコールバック付き）。
export type ChannelLoopMcpIpcSend = (
  message: unknown,
  callback?: (error: Error | null) => void,
) => boolean;

// 【補足】以下は型ガード（戻り値 `value is T`）群。IPC から届く unknown 値を検証し、true なら
// 呼び出し側でその型として扱える。isBaseMessage は全メッセージ共通の id（1〜128 文字）を確認する。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= maxLength
  );
}

function isBaseMessage(
  value: unknown,
): value is Record<string, unknown> & { id: string } {
  return isRecord(value) && isBoundedString(value['id'], MAX_IPC_ID_LENGTH);
}

export function isChannelLoopMcpControlMessage(
  value: unknown,
): value is ChannelLoopMcpControlMessage {
  return (
    isBaseMessage(value) &&
    (value['type'] === 'channel_loop_mcp_register' ||
      value['type'] === 'channel_loop_mcp_unregister') &&
    isBoundedString(value['sessionId'], MAX_SESSION_ID_LENGTH)
  );
}

export function isChannelLoopMcpControlResultMessage(
  value: unknown,
): value is ChannelLoopMcpControlResultMessage {
  return (
    isBaseMessage(value) &&
    value['type'] === 'channel_loop_mcp_control_result' &&
    typeof value['ok'] === 'boolean' &&
    (value['error'] === undefined ||
      isBoundedString(value['error'], MAX_ERROR_LENGTH))
  );
}

export function isChannelLoopMcpRequestMessage(
  value: unknown,
): value is ChannelLoopMcpRequestMessage {
  return (
    isBaseMessage(value) &&
    value['type'] === 'channel_loop_mcp_message' &&
    isBoundedString(value['sessionId'], MAX_SESSION_ID_LENGTH) &&
    isRecord(value['payload'])
  );
}

export function isChannelLoopMcpResultMessage(
  value: unknown,
): value is ChannelLoopMcpResultMessage {
  return (
    isBaseMessage(value) &&
    value['type'] === 'channel_loop_mcp_result' &&
    typeof value['ok'] === 'boolean' &&
    (value['payload'] === undefined || isRecord(value['payload'])) &&
    (value['error'] === undefined ||
      isBoundedString(value['error'], MAX_ERROR_LENGTH))
  );
}

// 【補足】親（デーモン）側で、ワーカーへ送る MCP 要求メッセージを組み立てる。相関用の id は UUID。
// 呼び出し元: channel-worker-supervisor.ts。
export function createChannelLoopMcpRequest(
  sessionId: string,
  payload: unknown,
): ChannelLoopMcpRequestMessage {
  if (!isBoundedString(sessionId, MAX_SESSION_ID_LENGTH)) {
    throw new Error('Invalid channel loop MCP session id.');
  }
  if (!isRecord(payload)) {
    throw new Error('Invalid channel loop MCP payload.');
  }
  return {
    type: 'channel_loop_mcp_message',
    id: randomUUID(),
    sessionId,
    payload,
  };
}

// 【補足】ワーカー（子プロセス）側の実装。DaemonChannelLoopMcpHost（packages/channels/base/src/DaemonChannelBridge.ts）
// を実装し、DaemonChannelBridge から register/unregister を呼ばれる。
// - handlers: sessionId → MCP 要求を処理する関数。
// - pending: 親からの control_result を待っている register/unregister 要求（id → Promise の resolve/reject）。
// 生成元: ../commands/channel/daemon-worker.ts（process.send をラップして渡す）。同ファイルの
// onWorkerMessage が、親から届いた IPC メッセージをまず handleMessage() に渡す。
export class ChannelLoopMcpWorkerHost implements DaemonChannelLoopMcpHost {
  private readonly handlers = new Map<
    string,
    (message: JsonRpcMessage) => Promise<JsonRpcMessage | undefined>
  >();
  private readonly pending = new Map<
    string,
    {
      resolve: () => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private disposed = false;

  constructor(private readonly send: ChannelLoopMcpIpcSend) {}

  // 【補足】ハンドラを先にローカル登録してから親へ register を送り、失敗したら（自分が登録したものが
  // まだ残っていれば）ローカル登録を取り消す。親からの要求が登録直後に届いても処理できるよう先に登録している【推測】。
  async register(
    sessionId: string,
    handler: (message: JsonRpcMessage) => Promise<JsonRpcMessage | undefined>,
  ): Promise<void> {
    this.handlers.set(sessionId, handler);
    try {
      await this.sendControl('channel_loop_mcp_register', sessionId);
    } catch (error) {
      if (this.handlers.get(sessionId) === handler) {
        this.handlers.delete(sessionId);
      }
      throw error;
    }
  }

  async unregister(sessionId: string): Promise<void> {
    this.handlers.delete(sessionId);
    await this.sendControl('channel_loop_mcp_unregister', sessionId);
  }

  // 【補足】親から届いた IPC メッセージを処理する。このクラス宛て（control_result / MCP 要求）なら true、
  // 無関係なメッセージなら false を返し、呼び出し側が他の購読者へ回す。
  // MCP 要求の処理は非同期で、完了を待たずに（`void`）すぐ true を返す。
  handleMessage(value: unknown): boolean {
    if (isChannelLoopMcpControlResultMessage(value)) {
      const pending = this.pending.get(value.id);
      if (!pending) return true;
      this.pending.delete(value.id);
      clearTimeout(pending.timer);
      if (value.ok) pending.resolve();
      else pending.reject(new Error(value.error ?? 'Channel loop MCP failed.'));
      return true;
    }
    if (!isChannelLoopMcpRequestMessage(value)) return false;
    void this.handleRequest(value);
    return true;
  }

  // 【補足】IPC 終了時の後始末。ハンドラを消し、応答待ちの要求をすべて reject する。冪等。
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.handlers.clear();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Channel loop MCP IPC closed.'));
    }
    this.pending.clear();
  }

  // 【補足】register/unregister を親へ送り、control_result を待つ Promise を返す。
  // 破棄済み・不正なセッション ID・処理中が上限に達している場合は即 reject。
  // 送信失敗（コールバックのエラー、または send 自体の例外）とタイムアウト（30 秒）でも reject する。
  // timer.unref() でこのタイマーがプロセス終了を妨げないようにしている。
  private sendControl(
    type: ChannelLoopMcpControlMessage['type'],
    sessionId: string,
  ): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new Error('Channel loop MCP IPC is closed.'));
    }
    if (!isBoundedString(sessionId, MAX_SESSION_ID_LENGTH)) {
      return Promise.reject(new Error('Invalid channel loop MCP session id.'));
    }
    if (this.pending.size >= MAX_CHANNEL_LOOP_MCP_IN_FLIGHT) {
      return Promise.reject(new Error('Channel loop MCP IPC queue is full.'));
    }
    const id = randomUUID();
    const message: ChannelLoopMcpControlMessage = { type, id, sessionId };
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Channel loop MCP IPC timed out.'));
      }, CHANNEL_LOOP_MCP_IPC_TIMEOUT_MS);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send(message, (error) => {
          if (!error) return;
          const pending = this.pending.get(id);
          if (!pending) return;
          this.pending.delete(id);
          clearTimeout(pending.timer);
          pending.reject(new Error('Channel loop MCP IPC send failed.'));
        });
      } catch {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(new Error('Channel loop MCP IPC send failed.'));
      }
    });
  }

  // 【補足】親からの MCP 要求を、該当セッションのハンドラで処理して結果を返す。
  // ハンドラが undefined（通知など応答不要）を返したときは、ダミーの空 JSON-RPC 応答を返して親の待機を終わらせる。
  // エラー文は MAX_ERROR_LENGTH で切り詰める（親側の型ガードが長すぎるエラーを拒否するため）。
  private async handleRequest(
    message: ChannelLoopMcpRequestMessage,
  ): Promise<void> {
    const handler = this.handlers.get(message.sessionId);
    if (!handler) {
      this.sendResult(message.id, {
        ok: false,
        error: 'No channel loop MCP handler for this session.',
      });
      return;
    }
    try {
      const payload = await handler(message.payload);
      this.sendResult(message.id, {
        ok: true,
        payload: payload ?? { jsonrpc: '2.0', id: 0, result: {} },
      });
    } catch (error) {
      const errorMessage =
        error instanceof Error
          ? error.message.slice(0, MAX_ERROR_LENGTH)
          : 'Channel loop MCP request failed.';
      this.sendResult(message.id, {
        ok: false,
        error: errorMessage || 'Channel loop MCP request failed.',
      });
    }
  }

  private sendResult(
    id: string,
    result:
      | { ok: true; payload: JsonRpcMessage }
      | { ok: false; error: string },
  ): void {
    try {
      this.send({
        type: 'channel_loop_mcp_result',
        id,
        ...result,
      } satisfies ChannelLoopMcpResultMessage);
      // 【補足】`satisfies` は「この値がその型に適合するか」をコンパイル時に検査しつつ、値の型自体は
      // 推論のまま保つ TypeScript の演算子（`as` のような強制キャストではない）。
    } catch {
      // The parent request owns the timeout when IPC is already closed.
      // IPC が既に閉じている場合は、親側の要求が自分のタイムアウトで後始末する。
    }
  }
}
