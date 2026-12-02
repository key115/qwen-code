/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChildProcess } from 'node:child_process';
import {
  ReadBuffer,
  serializeMessage,
} from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { ManagedExtensionProcessOwners } from './managed-extension-process.js';

// 【補足】このファイルの役割: マネージド（managed）ワーカー内で拡張機能が提供する
// MCP（Model Context Protocol）サーバーを子プロセスとして起動し、その stdin/stdout を
// JSON-RPC の通信路（MCP SDK の Transport インターフェース）として扱うためのアダプター。
// MCP SDK 標準の StdioClientTransport と違い、プロセスの起動・停止を自前で行わず
// ManagedExtensionProcessOwners（managed-extension-process.ts）に委譲する。
// これによりプロセスの所有者（owner）追跡と「確実に停止したか」の確認ができる。
// 主な利用箇所: packages/cli/src/serve/managed-mcp-runtime.ts（stdio 型 MCP サーバー接続時に new される）。

// 【補足】`implements Transport` は Java のインターフェース実装と同様。onclose/onerror/onmessage は
// MCP SDK の Client 側が後から代入するコールバックで、`?:` は「未設定の可能性がある」任意プロパティ。
export class ManagedExtensionStdioTransport implements Transport {
  onclose?: Transport['onclose'];
  onerror?: Transport['onerror'];
  onmessage?: Transport['onmessage'];
  private child?: ChildProcess;
  private ownerId?: string;
  private closed = false;
  private readonly buffer = new ReadBuffer();

  // 【補足】コンストラクター引数に `private readonly` を付けると、同名のフィールド宣言と代入を
  // 同時に行う TypeScript の省略記法（parameter properties）。spec の型は
  // `Parameters<...['start']>[0]` で「owners.start() の第 1 引数の型」をそのまま借用している。
  constructor(
    private readonly owners: ManagedExtensionProcessOwners,
    private readonly spec: Parameters<
      ManagedExtensionProcessOwners['start']
    >[0],
  ) {}

  get processOwnerId(): string | undefined {
    return this.ownerId;
  }

  // 【補足】MCP Client.connect() から呼ばれる。手順:
  // 1. owners.start() で子プロセスを起動し、所有者 ID とプロセスを保持する。
  // 2. stderr は読み捨てる（パイプが詰まって子プロセスが停止するのを防ぐため）。
  // 3. stdout のチャンクを ReadBuffer に溜め、改行区切りの JSON-RPC メッセージを取り出せるだけ取り出して
  //    onmessage に渡す。壊れたメッセージは onerror へ通知する。
  // 4. 子プロセス終了（exit）時は close() を呼んで後片付けし、停止結果が不明なら onerror で知らせる。
  async start(): Promise<void> {
    if (this.child)
      throw new Error('Extension stdio transport already started.');
    const owner = await this.owners.start(this.spec);
    this.ownerId = owner.ownerId;
    this.child = owner.child;
    this.child.stderr?.on('data', () => undefined);
    this.child.on('error', (error) => this.onerror?.(error));
    this.child.stdin?.on('error', (error) => this.onerror?.(error));
    this.child.stdout?.on('data', (chunk: Buffer) => {
      this.buffer.append(chunk);
      try {
        let message: JSONRPCMessage | null;
        while ((message = this.buffer.readMessage()) !== null)
          this.onmessage?.(message);
      } catch (error) {
        this.onerror?.(
          error instanceof Error ? error : new Error('Invalid MCP message.'),
        );
      }
    });
    this.child.on('exit', () => {
      void this.close().catch((error: unknown) =>
        this.onerror?.(
          error instanceof Error
            ? error
            : new Error('Extension process stop is unknown.'),
        ),
      );
    });
  }

  // 【補足】JSON-RPC メッセージを 1 行にシリアライズして子プロセスの stdin に書き込む。
  // write のコールバックを Promise 化し、書き込み完了（またはエラー）まで待つ。
  async send(message: JSONRPCMessage): Promise<void> {
    const input = this.child?.stdin;
    if (!input || this.closed)
      throw new Error('Extension stdio transport is closed.');
    await new Promise<void>((resolve, reject) => {
      input.write(serializeMessage(message), (error) =>
        error ? reject(error) : resolve(),
      );
    });
  }

  // 【補足】冪等（何度呼んでも安全）な終了処理。stdin を閉じてから owners.stop() で停止を依頼し、
  // 受領結果（receipt）が 'stopped' と確認できた場合だけ closed にして onclose を呼ぶ。
  // 停止が確認できない場合は例外にし、「止まったつもりで実は動いている」状態を隠さない設計。
  async close(): Promise<void> {
    if (this.closed) return;
    if (!this.ownerId)
      throw new Error('Extension process owner is unavailable.');
    this.child?.stdin?.end();
    const receipt = await this.owners.stop(this.ownerId);
    if (receipt.state !== 'stopped')
      throw new Error('Extension process stop outcome is unknown.');
    this.closed = true;
    this.onclose?.();
  }
}
