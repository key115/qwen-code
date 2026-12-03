/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import esbuild from 'esbuild';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割:
// - imageSupport.ts と EmbeddedApp.tsx（Webview 側のエントリ）を、実際に esbuild でブラウザ向けにバンドルし、
//   成果物に @qwen-code/qwen-code-core への参照が残っていないことを検証する。
// - Webview はブラウザ環境で動くため、Node.js 専用 API（fs など）に依存する core を読み込むと動かない。
//   そこで imageSupport.ts は core の対応画像形式リストを複製して持っている（imageSupport.test.ts で同期を確認）。
//   誰かがうっかり core から値を import すると Webview が壊れるので、それをビルドレベルで検出するための回帰テスト。
// - 仕組み: core を external（バンドルに含めない外部依存）に指定してビルドする。もしコードが core を実行時に
//   import していれば、出力に 'import ... from "@qwen-code/qwen-code-core"' 相当の文字列が残るので、それを探す。
//   `import type` だけなら型はビルド時に消えるので出力には残らない。
describe('imageSupport browser bundling', () => {
  // 【補足】imageSupport.ts 単体をバンドルし、core やその中の supportedImageFormats.js が含まれないことを確認する。
  // write: false でディスクに書かず、メモリ上の outputFiles から結果テキストを読む。
  it('does not leave qwen-code-core runtime imports in the webview bundle', async () => {
    const result = await esbuild.build({
      entryPoints: [
        fileURLToPath(new URL('./imageSupport.ts', import.meta.url)),
      ],
      bundle: true,
      format: 'iife',
      platform: 'browser',
      write: false,
      logLevel: 'silent',
      external: ['@qwen-code/qwen-code-core'],
    });

    const output = result.outputFiles[0]?.text ?? '';

    expect(output).not.toContain('@qwen-code/qwen-code-core');
    expect(output).not.toContain('supportedImageFormats.js');
  });

  // 【補足】Webview アプリ全体（EmbeddedApp.tsx）をバンドルし、間接的な import 経由でも core が紛れ込んでいないことを確認する。
  // .png は dataurl ローダーで base64 文字列として埋め込む（画像 import をビルドできるようにするため）。
  it('does not leave qwen-code-core runtime imports in the embedded webview bundle', async () => {
    const result = await esbuild.build({
      entryPoints: [
        fileURLToPath(new URL('../webview/EmbeddedApp.tsx', import.meta.url)),
      ],
      bundle: true,
      format: 'iife',
      platform: 'browser',
      write: false,
      logLevel: 'silent',
      external: ['@qwen-code/qwen-code-core'],
      loader: {
        '.png': 'dataurl',
      },
    });

    const output = result.outputFiles[0]?.text ?? '';

    // A failing not.toContain diffs the ~32 MB bundle and dies with
    // RangeError: Invalid array length before the assertion can render
    // (#10695). A boolean presence check keeps the failure readable.
    //
    // 日本語
    // not.toContain が失敗すると約 32MB のバンドル全体との差分（diff）を作ろうとして、
    // アサーション結果を表示する前に「RangeError: Invalid array length」で落ちてしまう（#10695）。
    // 真偽値で含まれるかだけを判定すれば、失敗時のメッセージが読める形で残る。
    // 【補足】expect の第 2 引数は失敗時に表示されるメッセージ。
    expect(
      output.includes('@qwen-code/qwen-code-core'),
      'embedded webview bundle embeds @qwen-code/qwen-code-core',
    ).toBe(false);
    expect(
      output.includes('tokenLimits.js'),
      'embedded webview bundle embeds tokenLimits.js',
    ).toBe(false);
  });
});
