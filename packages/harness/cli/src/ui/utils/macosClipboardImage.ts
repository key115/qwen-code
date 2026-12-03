/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: macOS でクリップボードの画像（スクリーンショット貼り付けなど）を、
// ネイティブモジュール @crosscopy/clipboard 経由で高速に読み取る。
// 呼び出し元は ui/utils/clipboardUtils.ts（画像の有無チェックと読み取り）。
// ネイティブモジュールが使えない環境・失敗時は undefined を返し、呼び出し側が従来の
// AppleScript（osascript）による読み取りにフォールバックする、という 3 値の戻り値設計になっている。

import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import {
  repairBunNativesRuntime,
  runLogger,
} from '@qwen-code/core';

type NativeClipboardModule = typeof import('@crosscopy/clipboard');

// 【補足】ESM では require() が使えないため、createRequire でこのファイル基準の require を作り、
// ネイティブアドオン（.node）を CommonJS 方式で読み込む。
// nativeClipboard は 3 状態のキャッシュ: undefined = 未ロード、null = 利用不可と判定済み、
// それ以外 = ロード済みモジュール。初回呼び出し時に一度だけロードを試みる（遅延ロード）。
const requireFromHere = createRequire(import.meta.url);
let nativeClipboard: NativeClipboardModule | null | undefined;

function getNativeClipboard(): NativeClipboardModule | null {
  if (nativeClipboard !== undefined) {
    return nativeClipboard;
  }

  // 【補足】macOS（darwin）以外ではネイティブ経路を使わない。
  if (process.platform !== 'darwin') {
    nativeClipboard = null;
    return nativeClipboard;
  }

  try {
    // Bun standalone binaries extract native packages before loading them.
    // Revalidate that tree because the module is loaded lazily on first paste.
    // Bun の単体バイナリは、ネイティブパッケージを展開してから読み込む。
    // このモジュールは初回の貼り付け時に遅延ロードするため、展開先のツリーを再検証する。
    repairBunNativesRuntime();
    nativeClipboard = requireFromHere(
      '@crosscopy/clipboard',
    ) as NativeClipboardModule;
  } catch (error) {
    nativeClipboard = null;
    runLogger.debug(
      'Native macOS clipboard module is unavailable; using AppleScript fallback.',
      error,
    );
  }

  return nativeClipboard;
}

/**
 * Returns whether the native clipboard contains an image.
 * `undefined` means the native module is unavailable and the caller should use
 * the existing AppleScript path.
 */
// ネイティブのクリップボードに画像があるかどうかを返す。
// undefined はネイティブモジュールを利用できないことを示し、呼び出し側で既存の AppleScript 経路を使用する。
export function hasNativeMacOSClipboardImage(): boolean | undefined {
  const clipboard = getNativeClipboard();
  if (!clipboard) return undefined;

  try {
    return clipboard.hasImage();
  } catch (error) {
    runLogger.debug(
      'Native macOS clipboard image check failed; using AppleScript fallback.',
      error,
    );
    return undefined;
  }
}

/**
 * Reads the clipboard image as PNG bytes through the native pasteboard API.
 *
 * - `Buffer`: image read successfully
 * - `null`: native clipboard is available but contains no image
 * - `undefined`: native access failed; use the AppleScript fallback
 */
// ネイティブのペーストボード API を通してクリップボード画像の PNG バイト列を読む。
// 成功時は Buffer、クリップボードにアクセスできても画像がない場合は null、ネイティブ側でアクセスに失敗した場合は undefined を返して AppleScript に切り替える。
export async function readNativeMacOSClipboardImage(): Promise<
  Buffer | null | undefined
> {
  const clipboard = getNativeClipboard();
  if (!clipboard) return undefined;

  try {
    if (!clipboard.hasImage()) return null;
    // The binary API materializes every byte as a JavaScript number. Base64
    // keeps the native/JS boundary compact, then decodes directly to Buffer.
    // バイナリ API では各バイトが個別の JavaScript の数値になる。
    // Base64 を使ってネイティブ側から JS に渡す表現を小さく保ち、受け取った値を直接 Buffer にデコードする。
    const base64 = await clipboard.getImageBase64();
    if (base64.length === 0) {
      throw new Error('Native clipboard returned empty image data');
    }
    const image = Buffer.from(base64, 'base64');
    if (image.length === 0) {
      throw new Error('Native clipboard returned invalid image data');
    }
    return image;
  } catch (error) {
    runLogger.debug(
      'Native macOS clipboard image read failed; using AppleScript fallback.',
      error,
    );
    return undefined;
  }
}
