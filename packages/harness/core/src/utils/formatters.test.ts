/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';

import { bytesToMB, formatBytes } from './formatters.js';

// 【補足】このファイルの役割: formatters.ts のバイト数変換・表示用関数の単体テスト。
// 換算は 1 MB = 1024 * 1024 バイト（2 進接頭辞）。formatBytes は 1 MB 未満を KB、1 GB 未満を MB
// （どちらも小数 1 桁）、それ以上を GB（小数 2 桁）で表す。メモリ使用量などの表示に使われる。

describe('bytesToMB', () => {
  it('converts bytes to megabytes', () => {
    expect(bytesToMB(0)).toBe(0);
    expect(bytesToMB(512 * 1024)).toBeCloseTo(0.5, 5);
    expect(bytesToMB(5 * 1024 * 1024)).toBe(5);
  });
});

describe('formatBytes', () => {
  it('formats values below one megabyte in KB', () => {
    expect(formatBytes(512 * 1024)).toBe('512.0 KB');
  });

  it('formats values below one gigabyte in MB', () => {
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
  });

  it('formats values of one gigabyte or larger in GB', () => {
    expect(formatBytes(2 * 1024 * 1024 * 1024)).toBe('2.00 GB');
  });
});
