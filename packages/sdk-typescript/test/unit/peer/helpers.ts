/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  readPidNamespaceId,
  readProcStartToken,
} from '../../../src/peer/identity.js';
import { writeOwnRecord } from '../../../src/peer/registry.js';

// 【補足】このファイルの役割: test/unit/peer/ 配下の各テスト（client / endpoint / inbox / registry 等）が
// 共有するテスト用ヘルパー。peer モジュールは UNIX ドメインソケット（同一マシン内のプロセス間通信用の
// ファイルパスで指定するソケット）とセッション登録簿（registry）でセッション同士を結ぶため、
// 一時ディレクトリ作成、ソケットへの接続・待ち受け、偽のセッションレコードの公開を手軽に行う関数を提供する。

/** UNIX domain sockets are what these suites exercise. （これらのテスト群が検証するのは UNIX ドメインソケットである） */
// 【補足】Windows では UNIX ドメインソケットのテストを describe.skipIf(noUnixSockets) で飛ばすためのフラグ。
export const noUnixSockets = process.platform === 'win32';

/** A fresh directory short enough that sockets inside it fit `sun_path`. （中に作るソケットのパスが `sun_path` に収まるほど短い、新しいディレクトリ） */
// 【補足】sun_path は UNIX ドメインソケットのパスを格納する OS の固定長領域（macOS で 104 バイト程度）。
// 長いパスだと listen に失敗するので、接頭辞を 'qp-' と短くしている。
export function makeTempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'qp-'));
}

/**
 * Connect, write `text`, and resolve once the connection closes with
 * whatever the other side wrote back. Resolves on a reset too: a dropped
 * connection is an outcome these tests look for, not an error.
 *
 * 日本語
 * 接続して `text` を書き込み、接続が閉じたら相手が書き返してきた内容を返して解決する。
 * リセット（RST）で切られた場合も解決する。接続を切られることはこれらのテストが確かめたい「結果」であり、エラーではない。
 * 【補足】options.end（既定 true）なら書き込み後に送信側を閉じる（half-close）。false なら書くだけで閉じず、
 * 受信側の「1 行の締め切り」や接続上限などの挙動を試すのに使う。
 */
export function dial(
  socketPath: string,
  text: string,
  options: { end?: boolean } = {},
): Promise<{ received: string }> {
  return new Promise((resolve) => {
    const socket = net.connect({ path: socketPath });
    let received = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      received += chunk;
    });
    socket.on('connect', () => {
      if (options.end ?? true) socket.end(text);
      else socket.write(text);
    });
    socket.on('error', () => {});
    socket.on('close', () => resolve({ received }));
  });
}

/** A plain listener that records every line any connection writes. （どの接続が書いた行もすべて記録する、素朴な待ち受けサーバー） */
// 【補足】送信側（client.ts / endpoint.ts）が実際に何を書いたかを lines 配列で確かめるための受信役。
// allowHalfOpen: true で相手の送信終了（end）後もこちらから応答できるようにし、end で行に分割して記録する。
// server.unref() により、このサーバーが残っていてもテストプロセスの終了を妨げない。
export async function listenForLines(
  socketPath: string,
  lines: string[],
): Promise<net.Server> {
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
    });
    socket.on('end', () => {
      lines.push(...buffer.split('\n').filter((line) => line.length > 0));
      socket.end();
    });
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  server.unref();
  return server;
}

/** Publish a record for something this process is pretending to be. （このプロセスが成りすましている何か（セッション）のレコードを公開する） */
// 【補足】セッション登録簿のディレクトリに、テストプロセス自身の pid・プロセス開始トークン・PID 名前空間を持つ
// レコードを書き込み、その「偽セッション」を生存中のセッションとして見せる。返り値は書いたファイルのパス。
// ipcPath はそのセッションの受信ソケット、ipcToken は接続時に提示すべき認証トークン（省略可）。
// `...(cond ? { ipcToken } : {})` は条件付きでプロパティを含めるスプレッド構文の定番イディオム。
export function publishRecord(
  registryDir: string,
  fields: {
    sessionId: string;
    name: string;
    ipcPath: string;
    ipcToken?: string;
    kind?: string;
  },
): Promise<string> {
  return writeOwnRecord(registryDir, {
    schemaVersion: 1,
    pid: process.pid,
    procStart: readProcStartToken(process.pid),
    pidNs: readPidNamespaceId(),
    sessionId: fields.sessionId,
    cwd: '/w',
    name: fields.name,
    startedAt: Date.now(),
    qwenVersion: null,
    kind: fields.kind ?? 'tui',
    ipcPath: fields.ipcPath,
    ...(fields.ipcToken !== undefined ? { ipcToken: fields.ipcToken } : {}),
  });
}
