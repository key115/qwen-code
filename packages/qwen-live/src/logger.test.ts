/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveLogger } from './logger.js';

// 【補足】このファイルの役割: LiveLogger（logger.ts）の debugEnabled のテスト。
// debugEnabled は「ログレベルが debug のときだけ true」になり、セッション録画（機微な画面・音声を含む
// デバッグアーカイブ）を有効にするかどうかの判定に使われる。誤って有効になるとプライバシー上の問題になるため、
// debug 以外では必ず false になることを確認する。
// vi.stubEnv で環境変数を一時的に差し替え、afterEach の vi.unstubAllEnvs で元に戻す。

afterEach(() => vi.unstubAllEnvs());

describe('LiveLogger debug recording gate', () => {
  // 【補足】コンストラクタで明示したレベルが info/warn/error なら false、debug なら true。
  it('enables recording only at the debug level', () => {
    for (const level of ['info', 'warn', 'error'] as const) {
      expect(new LiveLogger(level).debugEnabled).toBe(false);
    }
    expect(new LiveLogger('debug').debugEnabled).toBe(true);
  });

  // 【補足】引数省略時は環境変数 QWEN_LIVE_LOG_LEVEL を使う。明示した引数（'info'）は環境変数より優先される。
  // 未知の値（'unknown'）や未設定では既定の info 扱いとなり、録画は有効にならない。
  it('respects the environment level without enabling recording for unknown values', () => {
    vi.stubEnv('QWEN_LIVE_LOG_LEVEL', 'debug');
    expect(new LiveLogger().debugEnabled).toBe(true);
    expect(new LiveLogger('info').debugEnabled).toBe(false);
    vi.stubEnv('QWEN_LIVE_LOG_LEVEL', 'unknown');
    expect(new LiveLogger().debugEnabled).toBe(false);
    vi.stubEnv('QWEN_LIVE_LOG_LEVEL', undefined);
    expect(new LiveLogger().debugEnabled).toBe(false);
  });
});
