/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: src/platform.ts の getPlatformBackendName() の単体テスト。
// OS 名（process.platform の値）からネイティブ録音バックエンド名への対応表と、
// 未対応 OS で分かりやすいエラーを投げることを検証する。
// この関数は src/index.ts の loadBinding() がネイティブアドオンを読み込む前の事前チェックに使うため、
// 対応表が崩れると録音機能全体が誤った OS で起動しようとする／正しい OS で失敗する。
import { describe, expect, it } from 'vitest';
import { getPlatformBackendName } from './platform.js';

describe('getPlatformBackendName', () => {
  // 【補足】対応 3 OS（darwin / linux / win32）がそれぞれ期待するバックエンド名に写像されることを確認する。
  it('maps macOS, Linux, and Windows to native audio backends', () => {
    expect(getPlatformBackendName('darwin')).toBe('coreaudio');
    expect(getPlatformBackendName('linux')).toBe('alsa-pulse');
    expect(getPlatformBackendName('win32')).toBe('wasapi');
  });

  // 【補足】未対応 OS（例: freebsd）では OS 名を含むエラーメッセージで例外になることを確認する。
  // 呼び出し側はこの例外を受けて SoX/arecord などの代替手段へフォールバックする想定。
  it('rejects unsupported platforms with a useful error', () => {
    expect(() => getPlatformBackendName('freebsd')).toThrow(
      'Native audio capture is not available for freebsd.',
    );
  });
});
