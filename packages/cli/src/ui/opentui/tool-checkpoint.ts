/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, writeFile, rm } from 'node:fs/promises';
import { renameSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Content } from '@google/genai';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import type { HistoryItem } from '../types.js';

// 【補足】このファイルの役割: ファイル編集系ツール（file_path / notebook_path 引数を持つもの）の
// 実行前に、巻き戻し（restore）用の「チェックポイント」JSON をプロジェクトの一時ディレクトリへ書き出す。
// 呼び出し元: ./live-session.ts のツール承認待ち（'confirm' イベント）処理内
// （config.getFileCheckpointingEnabled() が有効なときのみ）。
// JSON には UI 履歴・API 送信用のクライアント履歴・対象ツール呼び出し・対象ファイルパスが入る。

// 【補足】チェックポイントを書き出し、成功すれば書き出したファイルパス、対象外・中断時は undefined を返す。
// 引数 options:
//   - directory: 書き出し先ディレクトリ
//   - request: ツール呼び出し情報（Pick<T, K> は T から K のプロパティだけ取り出した型）
//   - isCurrent: 「このチェックポイントがまだ有効か」（セッション切り替え・中断・別リクエストへの
//     置き換えがないか）を返すコールバック。await のたびに再確認し、古くなっていれば書き込まずに抜ける。
//   - snapshot: その時点の履歴を取り出すコールバック
// 処理の流れ:
//   1. 有効性と対象ファイルパスを確認（文字列でなければ対象外）。
//   2. 最初の await より前にスナップショットを取得・JSON 化（非同期の途中で状態が変わらないように）。
//   3. タイムスタンプ + UUID（衝突回避）+ ファイル名 + ツール名でファイル名を作る。
//   4. 一時ファイル（.checkpoint-<uuid>.tmp）に 'wx'（既存なら失敗する排他作成）で書き込み、
//      最後に renameSync で本来の名前へ移す（不完全なファイルが見えないようにするアトミック公開）。
//   5. finally で一時ファイルを必ず削除（rename 済みなら存在しないので force: true で無視）。
export async function writeToolCheckpoint(options: {
  directory: string;
  request: Pick<ToolCallRequestInfo, 'callId' | 'name' | 'args' | 'prompt_id'>;
  isCurrent: () => boolean;
  snapshot: () => {
    history: HistoryItem[];
    clientHistory: Content[];
    promptIds?: Array<string | null>;
  };
}): Promise<string | undefined> {
  if (!options.isCurrent()) return;
  const filePath =
    options.request.args['file_path'] ?? options.request.args['notebook_path'];
  if (typeof filePath !== 'string' || !filePath) return;
  // Capture and serialize before the first filesystem await. Missing native
  // canonical sources throw here; no partial checkpoint is written.
  // 最初のファイルシステム await より前にスナップショットを取得してシリアライズする。
  // ネイティブの正規ソースが欠けている場合はここで例外が投げられ、中途半端なチェックポイントは書かれない。
  const payload = JSON.stringify(
    {
      ...options.snapshot(),
      toolCall: {
        callId: options.request.callId,
        name: options.request.name,
        args: options.request.args,
      },
      promptId: options.request.prompt_id,
      filePath,
    },
    null,
    2,
  );
  const timestamp = new Date()
    .toISOString()
    .replace(/:/g, '-')
    .replace(/\./g, '_');
  const nonce = randomUUID();
  const destination = path.join(
    options.directory,
    `${timestamp}-${nonce}-${path.basename(filePath)}-${options.request.name}.json`,
  );
  await mkdir(options.directory, { recursive: true });
  if (!options.isCurrent()) return;
  const temporary = path.join(options.directory, `.checkpoint-${nonce}.tmp`);
  try {
    await writeFile(temporary, payload, { flag: 'wx' });
    if (!options.isCurrent()) return;
    // Only the short publication step is synchronous; cancellation cannot run
    // between the final owner check and publishing a fully written file.
    // 公開（rename）という短い工程だけを同期処理にしている。こうすると最後の所有者チェック
    // （isCurrent）と、書き込み完了済みファイルの公開との間にキャンセル処理が割り込めない。
    // 【補足】Node.js はシングルスレッドのイベントループなので、await を挟まない同期コードの間は
    // 他の処理（中断ハンドラなど）が実行されない。そのため renameSync を使っている。
    renameSync(temporary, destination);
    return destination;
  } finally {
    await rm(temporary, { force: true });
  }
}
