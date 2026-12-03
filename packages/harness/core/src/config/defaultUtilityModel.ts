/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 要約・タイトル生成などの組み込み軽量タスクが使う既定モデル名を返す。
// packages/harness/core/src/index.ts から公開 API として export されている。
// 現状は引数を使わず固定値 'lite' を返す（引数名の先頭 `_` は未使用であることを示す慣習）。
// async にしているのは、将来セッション設定から非同期に決める余地を残すため【推測】。
import type { Config } from './config.js';

/** Model used by built-in lightweight tasks when no model was selected. （モデルが未選択のとき組み込みの軽量タスクが使うモデル） */
export async function getDefaultUtilityModel(
  _session: Config,
): Promise<string> {
  return 'lite';
}
