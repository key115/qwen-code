/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: コマンドラインから直接実行する単発スクリプト（モジュールトップレベルで
// 処理が走る）。引数で受けたセッションスナップショット JSON を読み込み、
// packages/core/src/managed-runtime/original-receipt-checkpoint.ts の
// inspectOriginalReceiptCheckpointCoverage() で「元のツール公開レシートがチェックポイントで
// カバーされているか」を検査し、結果を 1 行の JSON で標準出力に書く。
// 終了コード: status が 'matched' なら 0、それ以外（unresolved など）なら 1。
// 使い方: managed-csi-checkpoint-evidence <snapshot-json>
// 【推測】CSI ワーカー退役時の証跡（evidence）確認用に運用側から呼ばれる。リポジトリ内の
// 呼び出し元は対応するテスト（managed-csi-checkpoint-evidence.test.ts）のみ。
import { open } from 'node:fs/promises';
import {
  inspectOriginalReceiptCheckpointCoverage,
  type OriginalReceiptCheckpointObservation,
} from '@qwen-code/qwen-code-core/managed-runtime/original-receipt-checkpoint.js';
import { parseManagedSessionRecordJson } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';

// 【補足】process.argv は [node 実行ファイル, スクリプトパス, 引数...]。引数がちょうど 1 個でなければ使い方エラー。
const file = process.argv[2];
if (process.argv.length !== 3 || file === undefined) {
  throw new Error('Usage: managed-csi-checkpoint-evidence <snapshot-json>');
}
let result: OriginalReceiptCheckpointObservation;
// 【補足】ファイル読み込み手順:
//   1. stat でサイズが上限（192 MiB）を超えていれば即エラー。
//   2. 上限 + 1 バイトのバッファを確保し、EOF まで読み続ける。stat 後にファイルが伸びた場合でも
//      上限超過を検出できるよう「上限 + 1」まで読めるようにしている（TOCTOU 対策）。
//   3. 実際に読めた長さに切り詰めて UTF-8 文字列化し、サイズ上限付きで JSON パースする。
// どの段階の例外も catch で unresolved に変換し、スクリプト自体は例外終了させない。
try {
  const handle = await open(file, 'r');
  const limit = 192 * 1024 * 1024;
  let bytes: Buffer;
  try {
    if ((await handle.stat()).size > limit)
      throw new Error('Snapshot exceeds its size limit.');
    bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length <= limit) {
      const read = await handle.read(
        bytes,
        length,
        bytes.length - length,
        null,
      );
      if (read.bytesRead === 0) break;
      length += read.bytesRead;
    }
    if (length > limit) throw new Error('Snapshot exceeds its size limit.');
    bytes = bytes.subarray(0, length);
  } finally {
    await handle.close();
  }
  result = await inspectOriginalReceiptCheckpointCoverage(
    parseManagedSessionRecordJson(bytes.toString('utf8'), limit),
  );
} catch (error) {
  result = {
    status: 'unresolved',
    reason: error instanceof Error ? error.message : 'Invalid snapshot.',
  };
}
// 【補足】process.exit() ではなく exitCode を設定することで、標準出力の書き込みが
// 完了してから自然終了させる。
process.stdout.write(`${JSON.stringify(result)}\n`);
process.exitCode = result.status === 'matched' ? 0 : 1;
