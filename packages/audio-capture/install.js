/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// Build (or locate a prebuild for) the native microphone addon. A failed or
// impossible build is intentionally NON-FATAL: voice input falls back to the
// SoX/arecord recorder, so installing the CLI must never break for this optional
// capability — not on a platform without a prebuild or a C/C++ toolchain, and
// not for the many users who never use voice. This keeps a voice-only compile
// failure from turning every `npm ci` (including unrelated CI jobs) red.
//
// 日本語
// ネイティブのマイク用アドオンをビルドする（またはビルド済みバイナリ prebuild を探す）。
// ビルドの失敗・ビルド不能は意図的に「致命的エラーにしない」。音声入力は SoX/arecord の
// レコーダーにフォールバックするため、このオプション機能のせいで CLI のインストールが
// 壊れてはならない。prebuild や C/C++ ツールチェーンが無いプラットフォームでも、
// 音声機能を使わない大多数のユーザーにとっても同様。これにより、音声機能だけのコンパイル
// 失敗で `npm ci`（無関係な CI ジョブも含む）がすべて失敗する事態を防ぐ。
//
// 【補足】このファイルの役割: package.json の "install" スクリプト（`node install.js`）として
// npm/pnpm のインストール時に自動実行される。node-gyp-build を呼び出し、
// prebuilds/<platform>-<arch> に一致するバイナリがあればそれを使い、無ければ binding.gyp から
// ネイティブアドオンをコンパイルする。実行時の読み込みは src/index.ts の loadBinding() が担当し、
// CLI 側は packages/cli/src/ui/voice/native-audio-recorder.ts から利用する。
import { spawnSync } from 'node:child_process';
import process from 'node:process';

// 【補足】spawnSync は子プロセスを同期実行する（Java の ProcessBuilder#start().waitFor() に近い）。
// stdio: 'inherit' でビルドログをそのまま利用者の端末に流し、shell: true で PATH 上の
// node-gyp-build（node_modules/.bin 配下）をシェル経由で解決させる。
const result = spawnSync('node-gyp-build', [], {
  stdio: 'inherit',
  shell: true,
});

if (result.status !== 0) {
  process.stderr.write(
    '[audio-capture] native microphone backend unavailable; ' +
      'voice input will fall back to SoX/arecord.\n',
  );
}

// Always exit 0 so a missing native backend never fails the install.
// ネイティブバックエンドが無くてもインストールを失敗させないよう、常に終了コード 0 で終える。
process.exit(0);
