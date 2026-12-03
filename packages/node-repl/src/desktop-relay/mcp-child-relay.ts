/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモンから届く MCP（JSON-RPC）メッセージを、1 つの node_repl
// 子プロセス（stdio MCP サーバー）に多重化して転送し、応答を元のリクエスト ID に戻して返す。
// acp-relay.ts の AcpRelay が options.rpc.handle() として呼ぶ。生成は runtime.ts の runRelay()。
// 子プロセスとの実際の入出力は runtime.ts の spawnNodeRepl() が返す ChildChannel が担う。
import {
  MAX_RELAYED_REPLY_BYTES,
  MAX_RELAYED_TIMEOUT_MS,
} from './constants.js';

export type JsonRpcId = string | number;

// 【補足】JSON-RPC 2.0 メッセージの緩い型。method があればリクエスト/通知、
// id があればリクエスト（または応答）、result/error があれば応答。
export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: JsonRpcId | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

/** The node_repl child as the relay sees it: JSON-RPC messages both ways. （リレーから見た node_repl 子プロセス。双方向に JSON-RPC メッセージをやり取りする） */
export interface ChildChannel {
  send(message: JsonRpcMessage): void;
  /** Sets the one consumer of what the child writes. （子プロセスの出力を受け取る唯一の受け手を設定する） */
  onMessage(listener: (message: unknown) => void): void;
  /** Adds a listener for the child's exit; listeners accumulate. （子プロセス終了時のリスナーを追加する。リスナーは累積する） */
  onExit(listener: (reason: string) => void): void;
  close(): void;
}

// 【補足】JSON-RPC のエラー応答を作るヘルパー。acp-relay.ts でも使われる。
export function errorReply(
  id: JsonRpcId | null,
  code: number,
  message: string,
): JsonRpcMessage {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function asMessage(input: unknown): JsonRpcMessage | undefined {
  return input !== null && typeof input === 'object' && !Array.isArray(input)
    ? (input as JsonRpcMessage)
    : undefined;
}

function isRequestId(value: unknown): value is JsonRpcId {
  return typeof value === 'string' || typeof value === 'number';
}

// 【補足】子プロセスへ転送中のリクエスト。originalId はデーモン側クライアントが付けた元の ID、
// resolve は応答（またはキャンセル時 undefined）を handle() の呼び出し元に返すための関数。
interface Pending {
  originalId: JsonRpcId;
  resolve: (reply: JsonRpcMessage | undefined) => void;
}

// 【補足】`js` ツール呼び出しの timeout_ms を MAX_RELAYED_TIMEOUT_MS（20 秒）以下に強制する。
// 未指定や上限超過なら上限値で上書きする（node_repl 単体の既定 30 秒はデーモンの 30 秒制限に収まらないため）。
// 元のメッセージは変更せず、スプレッド構文 `{ ...obj }` で新しいオブジェクトを作って返す。
function clampExecutionTime(message: JsonRpcMessage): JsonRpcMessage {
  if (message.method !== 'tools/call') return message;
  const params = message.params as
    | { name?: string; arguments?: unknown }
    | undefined;
  if (params?.name !== 'js') return message;
  const args = params.arguments;
  if (args === null || typeof args !== 'object') return message;
  const record = args as Record<string, unknown>;
  const timeout = record['timeout_ms'];
  if (typeof timeout === 'number' && timeout <= MAX_RELAYED_TIMEOUT_MS)
    return message;
  return {
    ...message,
    params: {
      ...params,
      arguments: { ...record, timeout_ms: MAX_RELAYED_TIMEOUT_MS },
    },
  };
}

/**
 * Serves one node_repl child to several MCP clients.
 *
 * The daemon opens one MCP client per live session plus one for discovery over
 * a single registration, and each numbers its requests from 0; node_repl is a
 * stdio server built for exactly one client. So this class forwards the first
 * `initialize` and answers later ones from its result, forwards
 * `notifications/initialized` once, rewrites request ids to relay-owned ones
 * and restores them on the reply, and turns a reply the daemon's frame cap
 * would drop into an error the model can act on.
 *
 * 日本語
 * 1 つの node_repl 子プロセスを複数の MCP クライアントに提供する。
 *
 * デーモンは 1 つの登録に対して、稼働中のセッションごとに 1 つ、さらに探索（discovery）用に
 * 1 つの MCP クライアントを開き、それぞれがリクエスト ID を 0 から振る。一方 node_repl は
 * ちょうど 1 クライアント向けに作られた stdio サーバーである。そこでこのクラスは:
 * - 最初の `initialize` を転送し、以降の `initialize` にはその結果で答える
 * - `notifications/initialized` は 1 回だけ転送する
 * - リクエスト ID をリレー所有の ID に書き換え、応答時に元に戻す
 * - デーモンのフレーム上限で破棄されてしまう大きな応答を、モデルが対処できるエラーに変換する
 */
export class McpChildRelay {
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private initialize: Promise<JsonRpcMessage | undefined> | undefined;
  private initializedForwarded = false;
  private exitReason: string | undefined;

  constructor(
    private readonly child: ChildChannel,
    private readonly maxReplyBytes = MAX_RELAYED_REPLY_BYTES,
  ) {
    child.onMessage((message) => this.fromChild(message));
    child.onExit((reason) => this.onChildExit(reason));
  }

  /** Resolves to the reply for a request, or undefined for anything else. （リクエストなら応答で、それ以外なら undefined で resolve する） */
  async handle(input: unknown): Promise<JsonRpcMessage | undefined> {
    const message = asMessage(input);
    // A response here would answer a request from the child, and the child is
    // never allowed to make one (see fromChild).
    // ここに応答（response）が来たとしたら子プロセスからのリクエストへの返答だが、
    // 子プロセスがリクエストを出すことは決して許可していない（fromChild を参照）。
    if (message === undefined || typeof message.method !== 'string') {
      return undefined;
    }
    const id = message.id;
    if (!isRequestId(id)) {
      this.notify(message);
      return undefined;
    }
    if (this.exitReason !== undefined) {
      return errorReply(
        id,
        -32000,
        `node_repl is not running (${this.exitReason})`,
      );
    }
    // 【補足】initialize 以外のリクエストはそのまま転送。initialize は最初の 1 回だけ子に送り、
    // その Promise を共有して、後続クライアントには ID だけ差し替えた同じ結果を返す。
    if (message.method !== 'initialize') return this.forward(message, id);
    if (this.initialize === undefined) {
      const first = this.forward(message, id);
      this.initialize = first;
      const reply = await first;
      // A failed handshake is retried by the next client, not inherited.
      // 失敗したハンドシェイクは次のクライアントが再試行する（失敗結果を引き継がない）。
      if (reply === undefined || reply.error !== undefined) {
        this.initialize = undefined;
      }
      return reply;
    }
    const first = await this.initialize;
    if (first === undefined) return undefined;
    return first.error !== undefined
      ? { jsonrpc: '2.0', id, error: first.error }
      : { jsonrpc: '2.0', id, result: first.result };
  }

  close(): void {
    this.child.close();
  }

  // A notification carries no reply, so a throwing child must not reject
  // `handle`: every send here is guarded, and the child's exit reports the
  // break instead.
  //
  // 日本語
  // 通知には応答が無いので、子プロセスへの送信が例外を投げても `handle` を reject させてはならない。
  // ここでの送信はすべて保護されており、通信の断絶は子プロセスの終了（exit）が代わりに報告する。
  private notify(message: JsonRpcMessage): void {
    if (this.exitReason !== undefined) return;
    if (message.method === 'notifications/initialized') {
      if (this.initializedForwarded) return;
      try {
        this.child.send(message);
      } catch {
        return;
      }
      this.initializedForwarded = true;
      return;
    }
    if (message.method === 'notifications/cancelled') {
      // The reverse channel does not identify which multiplexed MCP client
      // sent a notification, and clients reuse request ids. Cancel every
      // match: an MCP cancellation is advisory, so over-cancelling a second
      // session's call is recoverable, while a desktop-driving cell that
      // cannot be stopped is not.
      // 逆方向チャネルは、多重化された MCP クライアントのどれが通知を送ったかを識別せず、
      // しかもクライアント同士でリクエスト ID が重複する。そのため一致するものをすべてキャンセルする:
      // MCP のキャンセルは助言的（advisory）なので、別セッションの呼び出しを余計にキャンセルしても
      // 回復可能だが、デスクトップを操作中のセルを止められないことは回復不能だから。
      const params = message.params as { requestId?: unknown } | undefined;
      for (const relayId of this.matchingRelayIds(params?.requestId)) {
        try {
          this.child.send({
            ...message,
            params: { ...params, requestId: relayId },
          });
        } catch {
          // The request is still retired below.
          // 送信に失敗しても、リクエストは下で確実に破棄（retire）される。
        }
        // The MCP SDK sends no response after cancellation.
        // MCP SDK はキャンセル後に応答を送らないため、ここで undefined で決着させる。
        this.settle(relayId, undefined);
      }
      return;
    }
    try {
      this.child.send(message);
    } catch {
      // Lost notification; the child's exit reports the break.
      // 通知は失われたが、断絶は子プロセスの終了が報告する。
    }
  }

  private matchingRelayIds(originalId: unknown): number[] {
    const found: number[] = [];
    for (const [relayId, entry] of this.pending) {
      if (entry.originalId === originalId) found.push(relayId);
    }
    return found;
  }

  // 【補足】リレー独自の連番 ID を振ってリクエストを子プロセスに送り、応答を待つ Promise を返す。
  // 応答は fromChild() → settle() で pending から取り出されて resolve される。
  private forward(
    message: JsonRpcMessage,
    originalId: JsonRpcId,
  ): Promise<JsonRpcMessage | undefined> {
    const relayId = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(relayId, { originalId, resolve });
      try {
        this.child.send({ ...clampExecutionTime(message), id: relayId });
      } catch (error) {
        this.settle(
          relayId,
          errorReply(
            originalId,
            -32000,
            `node_repl rejected the request: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
        );
      }
    });
  }

  private fromChild(input: unknown): void {
    const message = asMessage(input);
    if (message === undefined) return;
    if (typeof message.method === 'string') {
      // The reverse channel only carries requests from the daemon, so one the
      // child starts cannot be answered; refuse it rather than leave the child
      // waiting. Its notifications have nowhere to go.
      // 逆方向チャネルはデーモンからのリクエストしか運ばないため、子プロセスが開始したリクエストには
      // 応答できない。子を待たせたままにせず拒否する（-32601 Method not found）。
      // 子プロセスからの通知には送り先が無い（破棄する）。
      if (isRequestId(message.id)) {
        this.child.send(
          errorReply(
            message.id,
            -32601,
            `${message.method} is not available over the desktop relay`,
          ),
        );
      }
      return;
    }
    if (typeof message.id !== 'number') return;
    const entry = this.pending.get(message.id);
    if (entry === undefined) return;
    this.settle(
      message.id,
      this.fitToFrame({ ...message, id: entry.originalId }),
    );
  }

  private settle(relayId: number, reply: JsonRpcMessage | undefined): void {
    const entry = this.pending.get(relayId);
    if (entry === undefined) return;
    this.pending.delete(relayId);
    entry.resolve(reply);
  }

  // 【補足】応答の JSON サイズが上限を超えたら、より小さな出力を求めるエラー応答に差し替える。
  // デーモン側で黙って破棄されるより、モデルが「スクリーンショットを小さくする」等で対処できる。
  private fitToFrame(reply: JsonRpcMessage): JsonRpcMessage {
    const bytes = Buffer.byteLength(JSON.stringify(reply));
    if (bytes <= this.maxReplyBytes) return reply;
    return errorReply(
      reply.id ?? null,
      -32000,
      `The node_repl result is ${bytes} bytes, above the ${this.maxReplyBytes}-byte limit of the remote channel. Return less output, for example a smaller screenshot.`,
    );
  }

  // 【補足】子プロセス終了時、待機中のリクエストをすべてエラーで決着させる（呼び出し元を永遠に待たせない）。
  private onChildExit(reason: string): void {
    this.exitReason = reason;
    for (const [relayId, entry] of [...this.pending]) {
      this.settle(
        relayId,
        errorReply(entry.originalId, -32000, `node_repl exited (${reason})`),
      );
    }
  }
}
