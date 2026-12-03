/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

// 【補足】このファイルの役割: packages/core/vendor/landlock-run/ に同梱されている Landlock ヘルパーの
// バイナリ（qwen-landlock-run）が、正しいアーキテクチャ向けの実行可能な Linux ELF ファイルであることを検証する。
// Landlock は Linux カーネルのサンドボックス機能（プロセスのファイルアクセスを制限する）で、
// packages/core/src/sandbox/landlock-execution.ts がこのヘルパーを使ってコマンドを隔離実行する。
// バイナリが壊れていたり別アーキテクチャ用だったり実行権限が落ちていると、実行時に初めて失敗するため事前に検査する。
describe('bundled Landlock helpers', () => {
  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // 2 つ目の値は ELF ヘッダーの e_machine 値: 62 = x86-64（EM_X86_64）、183 = AArch64（EM_AARCH64）。
  // 検査内容（ELF ヘッダー先頭 20 バイト）:
  //   - 先頭 4 バイトがマジックナンバー 0x7F 'E' 'L' 'F'
  //   - header[4] = 2 → 64 ビット（ELFCLASS64）
  //   - header[5] = 1 → リトルエンディアン（ELFDATA2LSB）
  //   - オフセット 18 の 16 ビット値（リトルエンディアン）= e_machine
  //   - Windows 以外では、実行権限ビット（0o111 = 所有者/グループ/その他の x）のいずれかが立っていること
  //     （Windows には Unix の権限ビットが無いため検査しない）
  it.each([
    ['x64', 62],
    ['arm64', 183],
  ])('ships an executable Linux ELF for %s', (arch, machine) => {
    const binary = path.join(
      root,
      'packages/core/vendor/landlock-run',
      `${arch}-linux`,
      'qwen-landlock-run',
    );
    const header = readFileSync(binary).subarray(0, 20);
    expect([...header.subarray(0, 4)]).toEqual([0x7f, 0x45, 0x4c, 0x46]);
    expect(header[4]).toBe(2);
    expect(header[5]).toBe(1);
    expect(header.readUInt16LE(18)).toBe(machine);
    if (process.platform !== 'win32') {
      expect(statSync(binary).mode & 0o111).not.toBe(0);
    }
  });
});
