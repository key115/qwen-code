/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Memory dialog path resolution tests (audit 01 G-8): the configured
 * context file names (getAllGeminiMdFilenames) drive the displayed paths —
 * never a hardcoded memory.md.
 *
 * 日本語
 * メモリダイアログのパス解決テスト（監査 01 の指摘 G-8 への対応）: 画面に出すパスは
 * 設定されたコンテキストファイル名（getAllGeminiMdFilenames）から決まり、
 * memory.md のような固定名をハードコードしてはならないことを確認する。
 */

// 【補足】このファイルの役割: ./dialogs-memory-status.tsx（実体は ./MemoryDialog.tsx）の
// 純粋関数 readMemoryToggle / resolvePreferredMemoryFile を単体テストする。
// QWEN.md / AGENTS.md などの「メモリファイル」は、エージェントへ毎回渡すプロジェクト固有の
// 指示書（コンテキストファイル）。/memory ダイアログはその場所を表示・編集用に開く。
// 実ファイルの存在判定を確かめるため、OS の一時ディレクトリに本物のファイルを作って検証する。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 【補足】@opentui/core はネイティブ FFI が必要でテスト環境では読み込めないため、
// theme.ts がモジュール読み込み時に使う SyntaxStyle 等だけをスタブ化する。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

import {
  getAllGeminiMdFilenames,
  setGeminiMdFilename,
} from '@qwen-code/qwen-code-core';
import {
  resolvePreferredMemoryFile,
  readMemoryToggle,
} from './dialogs-memory-status.js';

// 【補足】メモリ管理系トグル設定の読み取り規則（Ink 版 readToggle と同じ）を検証する。
// 未設定(undefined)は ON 扱い、bare モード/セーフモード時は設定値に関係なく OFF にする。
// bare/safe モードは余計な読み込みを避ける起動モードなので、メモリ機能も止める必要がある。
describe('readMemoryToggle (ink readToggle parity)', () => {
  const off = { bareMode: false, safeMode: false };

  it('defaults managed-memory toggles ON and honors explicit values', () => {
    expect(readMemoryToggle(undefined, off)).toBe(true);
    expect(readMemoryToggle(true, off)).toBe(true);
    expect(readMemoryToggle(false, off)).toBe(false);
  });

  it('gates every toggle off in bare and safe modes', () => {
    expect(readMemoryToggle(true, { bareMode: true, safeMode: false })).toBe(
      false,
    );
    expect(readMemoryToggle(true, { bareMode: false, safeMode: true })).toBe(
      false,
    );
  });
});

// 【補足】ディレクトリ内でどのメモリファイルを表示対象にするかの選択規則を検証する:
// 設定された候補名を順に見て最初に存在するもの、なければ先頭候補（新規作成先）を返す。
describe('resolvePreferredMemoryFile', () => {
  let dir: string;

  // 【補足】各テストで空の一時ディレクトリを作り、終了後に再帰削除してテスト間の干渉を防ぐ。
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opentui-memory-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('picks the first configured filename that exists', () => {
    // Default configured names include QWEN.md and AGENTS.md.
    // 既定の候補名には QWEN.md と AGENTS.md が含まれる。
    // 【補足】at(-1) は配列の末尾要素（Java の list.get(size-1) に相当）。末尾の候補だけを
    // 置くことで「先頭候補が無くても、存在する後続候補が選ばれる」ことを確かめる。
    const filenames = getAllGeminiMdFilenames();
    const present = filenames.at(-1) ?? 'AGENTS.md';
    fs.writeFileSync(path.join(dir, present), '# memory');
    expect(resolvePreferredMemoryFile(dir)).toBe(path.join(dir, present));
  });

  it('falls back to the primary configured filename when none exist', () => {
    expect(resolvePreferredMemoryFile(dir)).toBe(
      path.join(dir, getAllGeminiMdFilenames()[0] ?? 'QWEN.md'),
    );
  });

  // 【補足】setGeminiMdFilename はプロセス全体のグローバル状態を書き換えるので、
  // finally で必ず既定値に戻し、他テストへ影響が漏れないようにしている。
  it('honors overridden configured filenames', () => {
    setGeminiMdFilename(['CUSTOM.md']);
    try {
      fs.writeFileSync(path.join(dir, 'CUSTOM.md'), '# custom');
      expect(resolvePreferredMemoryFile(dir)).toBe(path.join(dir, 'CUSTOM.md'));
    } finally {
      // Restore the default list for other tests.
      // 他のテストのために既定の候補リストへ戻す。
      setGeminiMdFilename(['QWEN.md', 'AGENTS.md']);
    }
  });
});
