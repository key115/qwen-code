/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';

// 【補足】このファイルの役割: Node.js の child_process.spawn（子プロセス起動）をそのまま再エクスポートする。
// 呼び出し側がこのモジュール経由で spawn を使うと、テストで vi.mock によりこのモジュールだけを差し替えやすくなる。
// 【推測】packages/cli/src/utils/spawnWrapper.ts と同じ役割の複製で、harness/cli の src 内には現在の利用箇所が見当たらない。
export const spawnWrapper = spawn;
