/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runFileWorker } from './file-worker-runner.js';

// 【補足】このファイルの役割: ファイルワーカーの実行エントリーポイント（単独スクリプトとして node で起動される）。
// file-worker-client.ts がサンドボックス内で `node file-worker.js` を起動し、stdin に書き込み要求を流し込む。
// バンドル時は sandboxFileWorker.js として出力される（sandbox-execution.ts の sandboxAsset() 参照）。
// 【補足】トップレベル await（ESM のみで使える機能）で処理完了を待ち、process.exitCode に終了コードを設定する。
// process.exit() を使わないのは、stdout への書き込みが確実に flush されてから終了させるため【推測】。

process.exitCode = await runFileWorker(process.stdin, (reply) => {
  process.stdout.write(reply);
});
