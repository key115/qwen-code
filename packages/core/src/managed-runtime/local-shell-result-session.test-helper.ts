/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { LocalToolResultSegmentStore } from './local-managed-tool-result-store.js';
import type { ToolResultExpectedIdentity } from './managed-tool-result-store.js';
import type {
  ManagedSessionDurableRef,
  ManagedSessionKey,
} from './managed-session-records.js';

// 【補足】このファイルの役割: テスト専用の子プロセス用ヘルパー。
// local-shell-result-session.test.ts が child_process.fork() で（tsx 経由で）このファイルを起動し、
// IPC で { runtimeBaseDir, sessionKey, manifestRef, identity, length } を送ってくる。
// 子プロセスは LocalToolResultSegmentStore を「読み取り専用」で開き、stdout ストリームの末尾 5 バイトを
// readRange() で読み、結果を IPC（process.send）で親に返す。
// 目的: 書き込み主体（writer）とは別プロセスから、確定済みの大きなキャプチャ（100MiB）を
// ロックを奪わずに読み出せること（read-only オープンの正しさ）を検証するため。

// 【補足】親プロセスからの IPC メッセージを 1 件受けるたびに読み出しを行う。
// process.on('message') のコールバックは同期関数なので、内部で async の即時実行関数（IIFE）を作り、
// `void` で Promise を意図的に放置している（浮いた Promise の lint 警告回避）。失敗は catch で親へ通知する。
process.on(
  'message',
  (request: {
    runtimeBaseDir: string;
    sessionKey: ManagedSessionKey;
    manifestRef: ManagedSessionDurableRef;
    identity: ToolResultExpectedIdentity;
    length: number;
  }) => {
    void (async () => {
      const store = await LocalToolResultSegmentStore.openReadOnly({
        runtimeBaseDir: request.runtimeBaseDir,
        sessionKey: request.sessionKey,
      });
      try {
        const read = await store.readRange({
          manifestRef: request.manifestRef,
          expectedIdentity: request.identity,
          streamId: 'stdout',
          offset: request.length - 5,
          length: 5,
        });
        // 【補足】process.send は IPC チャネルがある（fork された）ときのみ存在するので `?.` で呼ぶ。
        // Buffer はそのまま IPC で送れないため、成功時は base64 文字列に変換して返す。
        process.send?.(
          read.status === 'ok'
            ? { status: 'ok', base64: read.result.toString('base64') }
            : read,
        );
      } finally {
        // 【補足】読み取り成功・失敗にかかわらずストア（ファイルハンドル等）を必ず閉じる。
        await store.close();
      }
    })().catch((error: unknown) => {
      process.send?.({ status: 'error', message: String(error) });
    });
  },
);
