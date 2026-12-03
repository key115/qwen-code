/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';

// 【補足】このファイルの役割: ローカルの Bash バックグラウンドタスクと Monitor タスクに付ける公開 ID を生成する。
// 呼び出し元: packages/harness/core/src/tools/shell.ts、packages/harness/core/src/tools/monitor.ts。

/** Create the public identifier used by local Bash and Monitor tasks. （ローカルの Bash タスクと Monitor タスクで使う公開識別子を生成する） */
// 【補足】手順: 1) 暗号論的乱数 5 バイト（40 ビット）を符号なし整数として読む
// 2) 36 進数（0-9a-z）の文字列にする 3) 8 桁になるよう左を '0' で埋め、念のため末尾 8 桁に切る
// 4) 先頭に 'b'（bash の意味と推測）を付ける。例: "b0k3x9z2a" のような 9 文字の ID になる。
export function createLocalBashTaskId(): string {
  const value = randomBytes(5).readUIntBE(0, 5);
  return `b${value.toString(36).padStart(8, '0').slice(-8)}`;
}
