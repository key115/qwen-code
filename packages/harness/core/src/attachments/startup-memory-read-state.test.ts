/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createAttachmentContext } from './get-attachments.js';
import { getChangedFiles } from './generators/file-generators.js';
import { seedStartupStaticMemoryFileReadState } from './startup-memory-read-state.js';

// 【補足】このファイルの役割: startup-memory-read-state.ts の
// seedStartupStaticMemoryFileReadState() のテスト。起動時に読み込んだ AGENTS.md などの
// メモリファイルを「既読ファイル」として添付コンテキストに登録しておくことで、
// セッション途中にそのファイルが編集されたら changed_files 系の添付（edited_text_file）で
// LLM に差分を知らせられる。登録しないと、編集されても LLM は古い指示のまま動き続ける。
// （beforeEach / afterEach は中身が空で、実質的な前処理・後処理はない。）
describe('seedStartupStaticMemoryFileReadState()', () => {
  beforeEach(() => {});

  afterEach(() => {});

  // 【補足】ソースから渡された 2 ファイルが両方登録され（戻り値 2）、
  // 内容・タイムスタンプ・部分表示フラグ（isPartialView）がそのまま readFileState に入り、
  // offset/limit（部分読み込み範囲）は未設定であること。fileReadState（ツール側の既読キャッシュ）
  // にも登録されることを確認する。ファイルシステムには触れない純粋なテスト。
  it('seeds startup AGENTS-style memory files into readFileState', () => {
    const ctx = createAttachmentContext('/project', 'session-1');
    const agentsPath = '/project/AGENTS.md';
    const importPath = '/project/docs/context.md';

    const count = seedStartupStaticMemoryFileReadState(ctx, {
      getStaticMemoryFileStates: () => [
        {
          filePath: agentsPath,
          content: 'Use pnpm.\n',
          timestamp: 123,
        },
        {
          filePath: importPath,
          content: 'Imported startup context.\n',
          timestamp: 456,
          isPartialView: true,
        },
      ],
    });

    expect(count).toBe(2);
    expect(ctx.readFileState.get(agentsPath)).toMatchObject({
      content: 'Use pnpm.\n',
      timestamp: 123,
      offset: undefined,
      limit: undefined,
    });
    expect(ctx.readFileState.get(importPath)).toMatchObject({
      content: 'Imported startup context.\n',
      timestamp: 456,
      isPartialView: true,
      offset: undefined,
      limit: undefined,
    });
    expect(ctx.fileReadState.get(agentsPath)).toMatchObject({
      content: 'Use pnpm.\n',
      timestamp: 123,
    });
  });

  // 【補足】実ファイルを使った結合的なテスト。手順:
  //   1. 一時ディレクトリに AGENTS.md を作り、その mtime をタイムスタンプとして登録する
  //   2. この時点では getChangedFiles() が何も返さない（変更なし）ことを確認する
  //   3. 内容を書き換え、utimes で mtime を 2 秒後に進める（ファイルシステムの時刻精度による
  //      取りこぼしを避けるため明示的に進めている）
  //   4. getChangedFiles() が edited_text_file を 1 件返すことを確認する
  // finally で一時ディレクトリを必ず削除する。
  it('detects mid-session edits to a startup-loaded AGENTS.md as edited_text_file', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agents-seed-test-'));
    try {
      const ctx = createAttachmentContext(tmpDir, 'session-1');
      const agentsPath = path.join(tmpDir, 'AGENTS.md');
      await fs.writeFile(agentsPath, 'Use pnpm.\n');
      const { mtimeMs } = await fs.stat(agentsPath);

      seedStartupStaticMemoryFileReadState(ctx, {
        getStaticMemoryFileStates: () => [
          {
            filePath: agentsPath,
            content: 'Use pnpm.\n',
            timestamp: Math.floor(mtimeMs),
          },
        ],
      });
      expect(await getChangedFiles(ctx)).toEqual([]);

      const later = new Date(mtimeMs + 2000);
      await fs.writeFile(agentsPath, 'Use npm test for core changes.\n');
      await fs.utimes(agentsPath, later, later);

      const changed = await getChangedFiles(ctx);
      expect(changed).toHaveLength(1);
      expect(changed[0]).toMatchObject({
        type: 'edited_text_file',
        filename: agentsPath,
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
