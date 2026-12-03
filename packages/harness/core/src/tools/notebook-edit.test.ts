/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createToolFileStateCache } from '../utils/fileStateCache.js';
const fileReadState = createToolFileStateCache();
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  NotebookEditTool,
  type NotebookEditToolParams,
} from './notebook-edit.js';
import { ToolErrorType } from './tool-error.js';

// 【補足】このファイルの役割: Jupyter ノートブック（.ipynb、中身は JSON）のセルを
// 置換（replace）・挿入（insert）・削除（delete）する NotebookEditTool（tools/notebook-edit.ts）のテスト。
// 主な検証観点:
// - スキーマ: new_source は delete のとき不要なので required に含めない
// - BOM（Byte Order Mark、ファイル先頭の ﻿）付きノートブックを壊さず保持する
// - UTF-8 でない（GBK などの旧エンコーディング）ノートブックは書き込まずに拒否する。
//   検査は build 時・実行時・一時ファイル準備中のいずれのタイミングでも行う
// - 「先に読んでから書く」ルール: ファイル読み取り状態キャッシュ（fileReadState）に記録がない
//   ノートブックは、権限確認の前に拒否する（モデルが中身を知らずに上書きする事故を防ぐ）
// Config は必要なメソッドだけを持つ偽オブジェクトを `as unknown as Config` で渡している。

// 【補足】jit-context.js はファイルパスに応じて条件付きスキルを有効化するモジュール。
// このテストの関心外なので、副作用が起きないよう空のモック関数に差し替える。
vi.mock('./jit-context.js', () => ({
  activateConditionalSkillsForPath: vi.fn(),
}));

// 【補足】「このファイルはモデルが既に読んだ」という状態を fileReadState に登録するヘルパー。
// 書き込み系ツールは、キャッシュ上の更新時刻（timestamp）と実ファイルの mtime を比べて
// 「読んだ後に外部で変更されていないか」も確認するため、実ファイルの mtime を入れておく。
function seedFileStateCache(filePath: string, content: string): void {
  fileReadState.set(filePath, {
    content,
    timestamp: Math.floor(fs.statSync(filePath).mtimeMs),
    offset: undefined,
    limit: undefined,
  });
}

describe('NotebookEditTool', () => {
  let tempDir: string;
  let notebookPath: string;
  let tool: NotebookEditTool;

  // 【補足】毎回、一時ディレクトリにコードセル（id: first）とマークダウンセル（id: second）を持つ
  // 最小のノートブック（nbformat 4.5）を作り、読み取り済みとして登録してからツールを生成する。
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-edit-test-'));
    notebookPath = path.join(tempDir, 'test.ipynb');
    const content = JSON.stringify({
      cells: [
        {
          cell_type: 'code',
          execution_count: null,
          id: 'first',
          metadata: {},
          outputs: [],
          source: ['print("first")\n'],
        },
        {
          cell_type: 'markdown',
          id: 'second',
          metadata: {},
          source: ['second'],
        },
      ],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5,
    });
    fs.writeFileSync(notebookPath, content);
    seedFileStateCache(notebookPath, content);

    tool = new NotebookEditTool({
      fileReadState,
      getTargetDir: () => tempDir,
      getHookSystem: () => undefined,
    } as unknown as Config);
  });

  afterEach(() => {
    fileReadState.clear();
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  // 【補足】LLM に渡す JSON Schema で new_source を必須にすると、削除時にもモデルがダミー値を
  // 送る必要が出てしまう。必須は notebook_path だけにし、条件は説明文に書いていることを確認する。
  it('does not require new_source in the top-level schema', () => {
    const schema = tool.getSchema().parametersJsonSchema as {
      required: string[];
      properties: Record<string, { description?: string }>;
    };

    expect(schema.required).toEqual(['notebook_path']);
    expect(schema.properties['new_source'].description).toContain(
      'Not required when edit_mode is delete.',
    );
  });

  // 【補足】削除モードの正常系。ツール結果の fileWrite（書き込み前後の内容。差分表示や
  // 変更追跡に使われる）が正しく埋まり、ファイル上でもセル first が消えていることを確認する。
  it('deletes a cell without new_source', async () => {
    const invocation = tool.build({
      notebook_path: notebookPath,
      cell_id: 'first',
      edit_mode: 'delete',
    } as NotebookEditToolParams);

    const result = await invocation.execute(new AbortController().signal);
    const notebook = JSON.parse(fs.readFileSync(notebookPath, 'utf8')) as {
      cells: Array<{ id?: string }>;
    };

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toBe('Deleted cell first');
    expect(result.fileWrite).toMatchObject({
      filePath: notebookPath,
      workspacePath: tempDir,
      originalContent: expect.stringContaining('"first"'),
      proposedContent: fs.readFileSync(notebookPath, 'utf8'),
      writtenContent: fs.readFileSync(notebookPath, 'utf8'),
    });
    expect(notebook.cells.map((cell) => cell.id)).toEqual(['second']);
  });

  // 【補足】BOM 付きの UTF-8 / UTF-16LE ノートブックを 2 回続けて編集し、毎回
  // (1) BOM が残る (2) BOM が二重にならない (3) JSON として正しく読める (4) 元のエンコーディングで
  // 書き戻される、ことを確認する。BOM を JSON.parse に渡すと構文エラーになるため、
  // 読み込み時は外し、書き込み時に付け直す必要がある。
  it.each(['utf8', 'utf16le'] as const)(
    'parses and preserves a %s notebook BOM across edits',
    async (encoding) => {
      const originalContent = `\uFEFF${fs.readFileSync(notebookPath, 'utf8')}`;
      fs.writeFileSync(notebookPath, originalContent, encoding);
      seedFileStateCache(notebookPath, originalContent);

      for (const newSource of ['print("刷新")', 'print("再次刷新")']) {
        const result = await tool.build({
          notebook_path: notebookPath,
          cell_id: 'first',
          new_source: newSource,
        }).execute(new AbortController().signal);

        expect(result.error).toBeUndefined();
        const bytes = fs.readFileSync(notebookPath);
        const written = bytes.toString(encoding);
        expect(written.startsWith('\uFEFF')).toBe(true);
        expect(written.startsWith('\uFEFF\uFEFF')).toBe(false);
        const notebook = JSON.parse(written.slice(1)) as { cells: Array<{ source: string }> };
        expect(notebook.cells[0].source).toBe(newSource);
        expect(result.fileWrite?.writtenContent).toBe(written);
      }
    },
  );

  // A notebook whose metadata holds '刷新' encoded as GBK (not valid UTF-8).
  // （metadata に GBK でエンコードされた '刷新' を含むノートブック。UTF-8 としては不正なバイト列）
  // 【補足】UTF-8 として読むと不正バイトが置換文字（U+FFFD）に化け、そのまま書き戻すと
  // 元のデータが壊れる。以下 3 つのテストは、どのタイミングで検出しても「何も書かない」ことを確認する。
  const legacyNotebook = Buffer.concat([
    Buffer.from('{"cells":[],"metadata":{"t":"'),
    Buffer.from([0xcb, 0xa2, 0xd0, 0xc2]),
    Buffer.from('"},"nbformat":4,"nbformat_minor":5}'),
  ]);

  it('refuses a non-UTF-8 notebook during parameter validation', () => {
    fs.writeFileSync(notebookPath, legacyNotebook);

    expect(() =>
      tool.build({
        notebook_path: notebookPath,
        cell_type: 'code',
        edit_mode: 'insert',
        new_source: 'x',
      } as NotebookEditToolParams),
    ).toThrow(/is not valid UTF-8.*so nothing was written/);
    expect(fs.readFileSync(notebookPath)).toEqual(legacyNotebook);
  });

  // 【補足】build（引数検証）の後、実行までの間にファイルが差し替えられたケース。
  // ユーザーの承認待ちの間に外部で変更されることは実際に起こり得る。
  it('refuses at execution when the notebook turned non-UTF-8 after build', async () => {
    const invocation = tool.build({
      notebook_path: notebookPath,
      cell_id: 'first',
      new_source: 'print("updated")',
    } as NotebookEditToolParams);
    fs.writeFileSync(notebookPath, legacyNotebook);
    seedFileStateCache(notebookPath, legacyNotebook.toString('utf8'));

    const result = await invocation.execute(new AbortController().signal);

    expect(result.error?.type).toBe(ToolErrorType.FILE_NOT_TEXT);
    expect(result.llmContent).toContain('so nothing was written');
    expect(fs.readFileSync(notebookPath)).toEqual(legacyNotebook);
  });

  // 【補足】書き込みは「一時ファイル（<パス>.tmp.xxx）に書いてから rename で置き換える」アトミック書き込み。
  // fs.promises.writeFile を spy で包み、一時ファイルを書いた直後に元ファイルを GBK 版へ差し替えて、
  // 最終確認で変更を検出して中止すること、および一時ファイルが残っていないことを確かめる。
  it('refuses when the notebook turns non-UTF-8 during temporary-file preparation', async () => {
    const invocation = tool.build({
      notebook_path: notebookPath,
      cell_id: 'first',
      new_source: 'print("updated")',
    } as NotebookEditToolParams);
    const writeFile = fs.promises.writeFile;
    const temporaryPathPrefix = `${fs.realpathSync(notebookPath)}.tmp.`;
    let changed = false;
    const spy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => {
      await writeFile(...args);
      if (String(args[0]).startsWith(temporaryPathPrefix)) {
        changed = true;
        fs.writeFileSync(notebookPath, legacyNotebook);
      }
    });

    try {
      const result = await invocation.execute(new AbortController().signal);

      expect(changed).toBe(true);
      expect(result.error?.type).toBe(ToolErrorType.FILE_NOT_TEXT);
      expect(result.llmContent).toContain('so nothing was written');
      expect(fs.readFileSync(notebookPath)).toEqual(legacyNotebook);
      expect(fs.readdirSync(tempDir)).toEqual(['test.ipynb']);
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】validateBeforePermission はユーザーに承認ダイアログを出す前に呼ばれる検証フック。
  // 未読のファイルならここで拒否し、ユーザーに無駄な承認操作をさせない。
  // `!` はメソッドが省略可能（optional）なため「存在する」と断言する非 null アサーション。
  it('rejects an unread notebook before permission is requested', async () => {
    fileReadState.delete(notebookPath);
    const invocation = tool.build({
      notebook_path: notebookPath,
      cell_id: 'first',
      new_source: 'print("updated")',
    } as NotebookEditToolParams);

    const result = await invocation.validateBeforePermission!({
      signal: new AbortController().signal,
      fileReadState,
    });

    expect(result?.error?.message).toContain('File has not been read yet');
  });

  it('passes pre-permission validation after the notebook has been read', async () => {
    const invocation = tool.build({
      notebook_path: notebookPath,
      cell_id: 'first',
      new_source: 'print("updated")',
    } as NotebookEditToolParams);

    const result = await invocation.validateBeforePermission!({
      signal: new AbortController().signal,
      fileReadState,
    });

    expect(result).toBeUndefined();
  });

  // 【補足】スキーマでは必須にしていない new_source を、replace / insert のときは引数検証で必須にする。
  // 一方、空文字列 '' は「空のセル」として正当な値なので受け付ける（次のテスト）。
  // `...(cell_type ? { cell_type } : {})` は条件付きでプロパティを追加するスプレッド構文。
  it.each([
    ['replace', undefined],
    ['insert', 'code'],
  ] as const)(
    'requires new_source for %s mode',
    (edit_mode, cell_type) => {
      const params = {
        notebook_path: notebookPath,
        cell_id: 'first',
        edit_mode,
        ...(cell_type ? { cell_type } : {}),
      } as NotebookEditToolParams;

      expect(tool.validateToolParams(params)).toBe(
        'New source is required unless using edit_mode=delete.',
      );
    },
  );

  it.each([
    ['replace', undefined],
    ['insert', 'code'],
  ] as const)('accepts an empty new_source for %s mode', (edit_mode, cell_type) => {
    const params: NotebookEditToolParams = {
      notebook_path: notebookPath,
      cell_id: 'first',
      new_source: '',
      edit_mode,
      ...(cell_type ? { cell_type } : {}),
    };

    expect(tool.validateToolParams(params)).toBeNull();
  });
});
