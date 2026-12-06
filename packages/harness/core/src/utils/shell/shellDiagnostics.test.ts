/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ShellErrorDiagnostics,
  summarizeShellOutputFile,
} from './shellDiagnostics.js';

// 【補足】このファイルの役割: shellDiagnostics.ts のテスト。シェル実行が失敗したときの診断ログ用に、
// stderr（ShellErrorDiagnostics）や出力ファイル（summarizeShellOutputFile）から
// 「どの段階の何行目で、どんな種類のエラーか」だけを抽出した短い要約を作る。
// utils/Shell.ts（シェル実行本体）や utils/bash/ShellSnapshot.ts から使われる。
// ログに残すものなので、コマンド本体・引数・出力内容（秘密情報を含みうる）は絶対に含めない、
// サイズに上限を設ける、という 2 点が主な検証ポイント。

describe('shell error diagnostics', () => {
  // 【補足】エラー種別（No such file or directory など）と行番号だけを残し、`export PATH=secret-path` や
  // コマンド名・TOKEN などは要約に出ないことを確認する。入力を 7 バイトずつ分割して append し、
  // チャンク境界で行が分断されても正しく組み立て直せることも同時に検証している。
  it('retains error categories and line numbers without command operands or secrets', () => {
    const errors = new ShellErrorDiagnostics();
    const text =
      '/usr/bin/bash: line 11: export PATH=secret-path: No such file or directory\n' +
      'bash: eval: line 2: secret-command: command not found\n' +
      'TOKEN=super-secret arbitrary output\n';
    const bytes = Buffer.from(text);
    for (let i = 0; i < bytes.length; i += 7)
      errors.append(bytes.subarray(i, i + 7));
    expect(errors.summary()).toContain(
      'shell:line=11:No such file or directory',
    );
    expect(errors.summary()).toContain('eval:line=2:command not found');
    expect(errors.summary()).toContain(`stderr_bytes=${bytes.length}`);
    expect(errors.summary()).not.toMatch(/secret|TOKEN|export PATH/);
  });

  // 【補足】約 1MB の大量出力でもメモリと要約サイズを抑え（500 文字未満、truncated フラグ付き）、
  // 原因究明に重要な最初と最後のエラーは残すことを確認する。
  it('bounds a large stream while keeping its first and last errors', () => {
    const errors = new ShellErrorDiagnostics();
    errors.append('bash: line 1: syntax error\n');
    for (let i = 0; i < 100; i++) errors.append('x'.repeat(10000));
    errors.append('\nbash: line 77: Permission denied\n');
    expect(errors.summary()).toContain('stderr_truncated=true');
    expect(errors.summary()).toContain('line=1:syntax error');
    expect(errors.summary()).toContain('line=77:Permission denied');
    expect(errors.summary().length).toBeLessThan(500);
  });

  // 【補足】出力をファイルに書くモードでは、ファイルの範囲を限定して読み、エラー行だけを要約する。
  // stdout の内容（'secret stdout'）は含めない。ディレクトリを渡すと読み取りに失敗して例外になる。
  it('reads bounded file-mode diagnostics without logging stdout content', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'shell-diag-'));
    try {
      const file = path.join(directory, 'output');
      await writeFile(
        file,
        'secret stdout\n' +
          'x'.repeat(10000) +
          '\nbash: line 9: command not found\n',
      );
      const summary = summarizeShellOutputFile(file);
      expect(summary).toContain('output_truncated=true');
      expect(summary).toContain('line=9:command not found');
      expect(summary).not.toContain('secret');
      expect(() => summarizeShellOutputFile(directory)).toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
