/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { patchStdio, createWorkingStdio } from './stdio.js';
import { coreEvents } from './events.js';

// 【補足】このファイルの役割: stdio.ts のテスト。
//   - patchStdio(): process.stdout.write / process.stderr.write を差し替え、どこかのコードが直接書いた出力を
//     coreEvents.emitOutput(isStderr, 内容, エンコーディング) イベントに横取りする。
//     TUI（Ink）描画中に生の出力が画面を崩さないようにするため【推測】。戻り値の関数で元に戻す。
//   - createWorkingStdio(): パッチをすり抜けて本物の stdout/stderr に書くためのストリームを返す。
//     CLI 自身が意図して出力したいとき（harness/cli の headlessSession.ts など）に使う。
// coreEvents はモックして、イベントが発火したかどうかだけを検証する。
vi.mock('./events.js', () => ({
  coreEvents: {
    emitOutput: vi.fn(),
  },
}));

describe('stdio utils', () => {
  let originalStdoutWrite: typeof process.stdout.write;
  let originalStderrWrite: typeof process.stderr.write;

  // 【補足】テストが失敗してもグローバルな process.stdout.write を確実に元に戻すため、退避と復元を行う。
  beforeEach(() => {
    originalStdoutWrite = process.stdout.write;
    originalStderrWrite = process.stderr.write;
  });

  afterEach(() => {
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
    vi.restoreAllMocks();
  });

  it('patchStdio redirects stdout and stderr to coreEvents', () => {
    const cleanup = patchStdio();

    process.stdout.write('test stdout');
    expect(coreEvents.emitOutput).toHaveBeenCalledWith(
      false,
      'test stdout',
      undefined,
    );

    process.stderr.write('test stderr');
    expect(coreEvents.emitOutput).toHaveBeenCalledWith(
      true,
      'test stderr',
      undefined,
    );

    cleanup();

    // Verify cleanup
    // 後始末で元の write 関数に戻ったことを確認する
    expect(process.stdout.write).toBe(originalStdoutWrite);
    expect(process.stderr.write).toBe(originalStderrWrite);
  });

  it('createWorkingStdio writes to real stdout/stderr bypassing patch', () => {
    const cleanup = patchStdio();
    const { stdout, stderr } = createWorkingStdio();

    stdout.write('working stdout');
    expect(coreEvents.emitOutput).not.toHaveBeenCalled();

    stderr.write('working stderr');
    expect(coreEvents.emitOutput).not.toHaveBeenCalled();

    cleanup();
  });
});
