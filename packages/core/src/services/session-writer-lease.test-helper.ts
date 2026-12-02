/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SessionWriterError,
  SessionWriterLease,
  type AcquireSessionWriterLeaseOptions,
} from './session-writer-lease.js';

// 【補足】このファイルの役割: session-writer-lease.test.ts から child_process.fork() で
// 別プロセスとして起動されるテスト用ヘルパー。書き込みリースは「プロセス間」の排他制御なので、
// 本物の別 PID を持つプロセスでリースを取得・追記・解放させ、競合や stale ロック回収を再現する。
// 親プロセスとは IPC（process.send / process.on('message')）でコマンドと応答をやり取りする。
// 本番コードからは使われない（ファイル名の .test-helper はテスト専用であることを示す）。

// 【補足】親から送られるコマンドの種類（判別可能なユニオン型。`type` で分岐する）:
// acquire=リース取得 / append=JSON 1 行追記 / release=解放。
export type SessionWriterLeaseTestCommandInput =
  | {
      type: 'acquire';
      options: AcquireSessionWriterLeaseOptions;
    }
  | { type: 'append'; value: unknown }
  | { type: 'release' };

// 【補足】コマンドに要求 ID を付けたもの（`&` は交差型: 両方のプロパティを持つ型）。
// 親は id で応答と要求を対応付ける。
export type SessionWriterLeaseTestCommand =
  SessionWriterLeaseTestCommandInput & { id: number };

// 【補足】子から親への応答。失敗時は SessionWriterError の errorKind（conflict 等）とメッセージを返す。
export interface SessionWriterLeaseTestResponse {
  id: number;
  ok: boolean;
  ownerId?: string;
  errorKind?: string;
  message?: string;
}

// 【補足】この子プロセスが現在保持しているリース（1 プロセス 1 リース）。
let lease: SessionWriterLease | undefined;

// 【補足】1 コマンドを処理し、成否を process.send で親へ返す。
// fork されていない場合 process.send は undefined なので `?.` で安全に呼ぶ。
// 例外は握りつぶさず ok: false の応答に変換し、テスト側でエラー種別を検証できるようにする。
async function handleCommand(
  command: SessionWriterLeaseTestCommand,
): Promise<void> {
  try {
    if (command.type === 'acquire') {
      lease = await SessionWriterLease.acquire(command.options);
      process.send?.({ id: command.id, ok: true, ownerId: lease.ownerId });
      return;
    }
    if (!lease) throw new Error('Lease has not been acquired');
    if (command.type === 'append') {
      await lease.appendJsonLine(command.value);
    } else {
      await lease.release();
      lease = undefined;
    }
    process.send?.({ id: command.id, ok: true });
  } catch (error) {
    process.send?.({
      id: command.id,
      ok: false,
      ...(error instanceof SessionWriterError
        ? { errorKind: error.errorKind }
        : {}),
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

// 【補足】親からの IPC メッセージを受けるたびにコマンドを処理する。`void` は
// 戻り値の Promise を意図的に待たないことを示す（未処理 Promise の lint 警告回避）。
process.on('message', (message: unknown) => {
  void handleCommand(message as SessionWriterLeaseTestCommand);
});
