/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { assertSandboxFileVersion } from './file-version.js';
import { readSandboxWriteRequest } from './file-worker-protocol.js';

// 【補足】このファイルの役割: サンドボックス内で動くファイルワーカーの本体ロジック。
// エントリーポイント file-worker.ts から呼ばれ、stdin の要求を読んでファイルを原子的に書き込み、結果を 1 行 JSON で返す。
// テストしやすいよう、入力ストリームと応答書き込み関数を引数で受け取る（process に直接依存しない）。
// 戻り値はプロセスの終了コード（成功 0、失敗 1）。

// 【補足】処理手順:
// 1. readSandboxWriteRequest() で要求をデコード。
// 2. 書き込み先の現在のバージョンが expected と一致するか確認（楽観的ロック）。
// 3. 親ディレクトリを作成し、atomicWriteFile で一時ファイル→rename の原子的書き込み。rename 直前にも再確認する。
// 4. 成功なら { ok: true }、例外なら { ok: false, error, code } を返す（code は ESTALE/EROFS など errno 由来）。
// サンドボックスのファイルシステム制限により、許可範囲外への書き込みは OS レベルで EROFS/EACCES 等になる。
export async function runFileWorker(
  input: AsyncIterable<Uint8Array>,
  writeReply: (reply: string) => void,
): Promise<number> {
  try {
    const request = await readSandboxWriteRequest(input);
    const assertCanCommit = () =>
      assertSandboxFileVersion(request.destination, request.expected);
    assertCanCommit();
    await mkdir(path.dirname(request.destination), { recursive: true });
    await atomicWriteFile(request.destination, request.content, {
      assertCanCommit,
    });
    writeReply(JSON.stringify({ ok: true }) + '\n');
    return 0;
  } catch (error) {
    writeReply(
      JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        code: (error as NodeJS.ErrnoException)?.code,
      }) + '\n',
    );
    return 1;
  }
}
