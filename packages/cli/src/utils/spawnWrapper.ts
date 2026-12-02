/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';

// 【補足】このファイルの役割: node:child_process の spawn をそのまま再エクスポートする。
// 呼び出し元（packages/cli/src/ui/handleAutoUpdate.ts の自動更新処理）が spawn を直接 import せず
// このモジュール経由で使うことで、テストで vi.mock によりこのモジュールだけを差し替えやすくしている【推測】。
export const spawnWrapper = spawn;
