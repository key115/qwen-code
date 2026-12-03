/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core';
import {
  clearPromptStash,
  loadPromptStash,
  restorePromptStash,
  savePromptStash,
} from './prompt-stash.js';

// 【補足】このファイルの役割: ./prompt-stash.ts（書きかけプロンプトの退避・復元機能）の単体テスト。
// 退避ファイルは本来ユーザーのホーム配下（Storage のランタイムディレクトリ）に置かれるため、
// テストでは Storage.getRuntimeBaseDir を vi.spyOn で一時ディレクトリに差し替え、
// 実際のユーザー環境を汚さずに本物のファイル I/O で動作を確認する。
// 本体の呼び出し元: packages/cli/src/ui/components/InputPrompt.tsx（保存・削除）、
// packages/cli/src/ui/AppContainer.tsx（起動時の復元）。

describe('prompt stash', () => {
  let runtimeDir: string;
  const targetDir = '/workspace/project';

  // 【補足】テストごとに新しい一時ディレクトリを作り（mkdtempSync はランダムな接尾辞付きで作成）、
  // 保存先の基準ディレクトリをそこへ向ける。afterEach でモックを戻し、ディレクトリごと削除して後片付けする。
  beforeEach(() => {
    runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-prompt-stash-'));
    vi.spyOn(Storage, 'getRuntimeBaseDir').mockReturnValue(runtimeDir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  });

  // 【補足】保存 → 読み込みで内容が完全に一致するか（往復 / round-trip）を確認。改行や日本語・絵文字を
  // 含めることで、JSON 化と UTF-8 読み書きで文字が壊れないことを検証している。
  it('round-trips multiline and unicode input', () => {
    const text = 'first line\n第二行 🚀';

    expect(savePromptStash(targetDir, text)).toBe(true);
    expect(loadPromptStash(targetDir)).toBe(text);
  });

  // 【補足】削除後は読み込みが null になること、さらに「すでに無いファイル」を再度削除しても
  // true（成功扱い）になること（ENOENT を成功とみなす仕様）を確認する。
  it('clears a saved prompt', () => {
    expect(savePromptStash(targetDir, 'keep me')).toBe(true);

    expect(clearPromptStash(targetDir)).toBe(true);
    expect(loadPromptStash(targetDir)).toBeNull();
    expect(clearPromptStash(targetDir)).toBe(true);
  });

  // 【補足】復元は入力欄が空のときだけ行う仕様。前半は空入力 → onRestore が退避テキストで呼ばれること、
  // 後半はユーザーが入力中（'typing now'）なら false を返し、コールバックも呼ばない（入力を上書きしない）ことを確認する。
  // vi.fn() は呼び出し履歴を記録するモック関数（Mockito の mock/verify に相当）。
  it('restores into an empty input without overwriting existing text', () => {
    const onRestore = vi.fn();
    expect(savePromptStash(targetDir, 'saved draft')).toBe(true);

    expect(restorePromptStash(targetDir, '', onRestore)).toBe(true);
    expect(onRestore).toHaveBeenCalledWith('saved draft');

    onRestore.mockClear();
    expect(restorePromptStash(targetDir, 'typing now', onRestore)).toBe(false);
    expect(onRestore).not.toHaveBeenCalled();
  });

  // 【補足】壊れた JSON が置かれていても例外を投げず null を返すこと。退避機能の不具合で
  // CLI 起動自体が失敗するのを防ぐための、防御的な仕様の確認。
  it('ignores malformed stash data', () => {
    const projectDir = new Storage(targetDir).getProjectDir();
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'prompt-stash.json'), '{bad json');

    expect(loadPromptStash(targetDir)).toBeNull();
  });
});
