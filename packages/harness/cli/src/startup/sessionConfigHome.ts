/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Called after --config-dir, before loading runtime consumers. */
// --config-dir を処理した後、ランタイムで設定を使うモジュールを読み込む前に呼ぶ。
export async function initializeSessionConfigHome(): Promise<void> {
  const [{ getConfigHomeDir }, { setConfigHomeDir }] = await Promise.all([
    import('@qwen-code/core'),
    import('@qwen-code/core/sessions'),
  ]);
  setConfigHomeDir(getConfigHomeDir());
}
