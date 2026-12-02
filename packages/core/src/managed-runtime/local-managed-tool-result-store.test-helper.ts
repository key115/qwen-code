/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: local-managed-tool-result-store.test.ts のクラッシュ耐性テスト用に、
// child_process.fork() で起動される子プロセスのスクリプト（テスト本体ではない）。
// 親プロセスから IPC（process.on('message')）でコマンドを受け取り、LocalToolResultSegmentStore を
// 操作して結果を process.send() で返す。プロセスを実際に強制終了（SIGKILL）させることで、
// 「書き込みは完了したが応答が失われた」「ステージ途中で落ちた」といった状況を再現し、
// 次に起動したプロセスがストアを正しく復旧・冪等に再処理できるかを親テストが検証する。
import { mkdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { SessionWriterLease } from '../services/session-writer-lease.js';
import type { ManagedSessionKey } from './managed-session-records.js';
import { LocalToolResultSegmentStore } from './local-managed-tool-result-store.js';

// 【補足】親から届くコマンドの型（type フィールドで判別する判別共用体 discriminated union）。
//   open: ライターリースを取得してストアを書き込み可能で開く
//   publish / publishWithoutReply: セグメントを公開（後者は公開後に自プロセスを SIGKILL し応答を返さない）
//   seal / sealWithoutReply: ストリームを封印（後者は封印後に SIGKILL）
//   staging: 未公開の中途ディレクトリ（.pending-crashed/bytes）を作り、ステージ中のクラッシュ跡を模擬する
// id は親が応答を対応付けるためのリクエスト番号。
type Command =
  | {
      id: number;
      type: 'open';
      runtimeBaseDir: string;
      transcriptPath: string;
      sessionKey: ManagedSessionKey;
    }
  | {
      id: number;
      type: 'publish' | 'publishWithoutReply';
      captureId: string;
      streamId: string;
      ordinal: number;
      base64: string;
    }
  | {
      id: number;
      type: 'seal' | 'sealWithoutReply';
      captureId: string;
      streamId: string;
      segmentCount: number;
      byteLength: number;
      digest: string;
    }
  | { id: number; type: 'staging'; captureId: string; streamId: string };

// 【補足】子プロセス内で 1 つだけ保持するストア（open コマンドで設定される）。
let store: LocalToolResultSegmentStore | undefined;

// 【補足】コマンド 1 件を実行して結果を返す。type による分岐で TypeScript が各分岐の型を絞り込む。
async function execute(command: Command): Promise<unknown> {
  if (command.type === 'open') {
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: command.runtimeBaseDir,
      sessionId: command.sessionKey.sessionId,
      transcriptPath: command.transcriptPath,
    });
    store = await LocalToolResultSegmentStore.openWritable({
      lease,
      sessionKey: command.sessionKey,
    });
    return 'opened';
  }
  if (!store) throw new Error('store is not open');
  if (command.type === 'publish' || command.type === 'publishWithoutReply') {
    const result = await store.publish({
      captureId: command.captureId,
      streamId: command.streamId,
      ordinal: command.ordinal,
      bytes: Buffer.from(command.base64, 'base64'),
    });
    // 【補足】公開は永続化済みだが応答前にプロセスが死ぬ状況を作る。次のプロセスで同じ ordinal を再公開すると
    // 同一内容として成功する（冪等）ことを親テストが確認する。
    if (command.type === 'publishWithoutReply')
      process.kill(process.pid, 'SIGKILL');
    return result;
  }
  if (command.type === 'seal' || command.type === 'sealWithoutReply') {
    const result = await store.seal({
      captureId: command.captureId,
      streamId: command.streamId,
      segmentCount: command.segmentCount,
      byteLength: command.byteLength,
      digest: command.digest,
    });
    if (command.type === 'sealWithoutReply')
      process.kill(process.pid, 'SIGKILL');
    return result;
  }
  // 【補足】ここに来るのは 'staging' コマンド。ストリームのディレクトリに未公開の .pending-crashed を残し、
  // 再オープン時にこうした残骸が公開済みセグメントと混同されないかを検証させる。
  const stream = path.join(
    store.root,
    `capture-${command.captureId}`,
    `stream-${command.streamId}`,
  );
  await mkdir(path.join(stream, '.pending-crashed'), { recursive: true });
  await writeFile(
    path.join(stream, '.pending-crashed', 'bytes'),
    'unpublished',
  );
  return 'staged';
}

// 【補足】IPC メッセージ受信のたびにコマンドを実行し、成功なら { id, ok: true, result }、失敗なら
// { id, ok: false, error } を親へ返す。`void` は Promise を意図的に待たないことを示す（lint 対策）。
// process.send は IPC チャネルがある場合のみ存在するので `?.`（オプショナルチェーン）で呼ぶ。
process.on('message', (value: unknown) => {
  const command = value as Command;
  void execute(command).then(
    (result) => process.send?.({ id: command.id, ok: true, result }),
    (error: unknown) =>
      process.send?.({
        id: command.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }),
  );
});
