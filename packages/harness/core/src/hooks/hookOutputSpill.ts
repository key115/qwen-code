/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BRAND_TEMP_PATH_SLUG } from '../config/brand.js';

/**
 * Writes hook output that exceeds the in-memory limit to a temporary file.
 * Returns the absolute path to the spilled file.
 *
 * The file is written to `<tmpdir>/<brand>-hook-output/` with a unique name.
 *
 * 日本語
 * メモリ上の上限を超えたフック出力を一時ファイルに書き出し（spill）、そのファイルの絶対パスを返す。
 * ファイルは `<tmpdir>/<brand>-hook-output/` 配下に一意な名前で作られる。
 *
 * 【補足】このファイルの役割:
 * - types.ts の truncateHookOutput() から呼ばれる。フック出力が MAX_HOOK_OUTPUT_LENGTH（10000 文字）を
 *   超えると、先頭だけを残して切り詰め、全文はこのファイルに退避して「Full output saved to: <path>」を付ける。
 * - LLM のコンテキストを巨大な出力で圧迫しないための仕組み。
 * - mode: 0o600 は所有者のみ読み書き可能というファイル権限（他ユーザーに出力内容を見せないため）。
 * - 同期 API（mkdirSync / writeFileSync）を使っており、書き込みに失敗すると例外が投げられる
 *   （呼び出し側の truncateHookOutput() が catch してパスなしの切り詰めメッセージにフォールバックする）。
 */
export function spillHookOutputToFile(content: string): string {
  const spillDir = path.join(os.tmpdir(), `${BRAND_TEMP_PATH_SLUG}-hook-output`);
  fs.mkdirSync(spillDir, { recursive: true });

  const fileName = `hook-output-${randomUUID()}.txt`;
  const filePath = path.join(spillDir, fileName);
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });

  return filePath;
}
