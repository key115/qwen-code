/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { createDebugLogger } from '../utils/debugLogger.js';

// 【補足】このファイルの役割: 壊れて JSON として読めない拡張機能の状態ファイルを
// `<元のパス>.corrupted` へ退避（隔離 = quarantine）するユーティリティ。
// 呼び出し元: packages/core/src/extension/extensionPreferences.ts（お気に入り/スコープの保存）、
// packages/core/src/extension/sourceRegistry.ts（マーケットプレイスのソース一覧）。
const debugLogger = createDebugLogger('CORRUPT_FILE');

/**
 * Moves a corrupt (un-parseable) JSON state file aside to `${filePath}.corrupted`
 * so the next write does not clobber recoverable user data.
 *
 * The extension state stores (favorites/scopes, the marketplace source list)
 * fall back to an empty default when their backing file fails to parse, then
 * persist that empty default on the next mutation — silently wiping data that a
 * truncated/partial third-party write (disk-full, editor save error, cloud
 * partial sync) left recoverable. Renaming the bad file aside keeps the
 * original bytes for recovery and lets the next write start cleanly. Best
 * effort: any rename failure is logged and swallowed.
 *
 * 日本語
 * 壊れた（パースできない）JSON 状態ファイルを `${filePath}.corrupted` へ移動し、
 * 次回の書き込みで復旧可能なユーザーデータを上書きしてしまわないようにする。
 *
 * 拡張機能の状態ストア（お気に入り/スコープ、マーケットプレイスのソース一覧）は、
 * 元ファイルのパースに失敗すると空のデフォルト値にフォールバックし、次の変更時に
 * その空の値を保存してしまう。その結果、サードパーティによる途中で切れた/不完全な書き込み
 * （ディスクフル、エディタの保存エラー、クラウド同期の途中状態など）で本来は復旧できたはずの
 * データが黙って消える。壊れたファイルを脇へリネームしておけば、元のバイト列を復旧用に残しつつ
 * 次の書き込みをきれいな状態から始められる。ベストエフォート: リネームに失敗しても
 * ログに残して例外は握りつぶす。
 */
export function quarantineCorruptFile(filePath: string): void {
  const quarantinePath = `${filePath}.corrupted`;
  try {
    fs.renameSync(filePath, quarantinePath);
    // `debugLogger.warn` is gated behind QWEN_DEBUG_LOG_FILE (unset for almost
    // all users), so without this the user's favorites/scopes/sources would
    // appear to vanish with no trail. Surface the quarantine on stderr too.
    // `debugLogger.warn` は QWEN_DEBUG_LOG_FILE が設定されている場合にしか出力されない
    // （ほぼ全ユーザーは未設定）ため、これがないとユーザーのお気に入り/スコープ/ソースが
    // 痕跡なく消えたように見えてしまう。そこで退避したことを stderr にも出す。
    process.stderr.write(
      `[warn] Corrupt extension state file ${filePath} moved aside to ${quarantinePath}\n`,
    );
    debugLogger.warn(
      `Corrupt file ${filePath} could not be parsed; moved aside to ${quarantinePath}.`,
    );
  } catch (error) {
    process.stderr.write(
      `[warn] Corrupt extension state file ${filePath} could not be moved aside: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
    debugLogger.warn(
      `Corrupt file ${filePath} could not be parsed and could not be moved aside: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}
