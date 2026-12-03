/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Jupyter ノートブック（.ipynb）編集ツール `notebook_edit`
// （実装は packages/core/src/tools/notebook-edit.ts）の E2E 統合テスト。
// TestRig（integration-tests/test-helper.ts）で実際の CLI を実モデル付きで起動し、
// 1. モデルがまず read_file でノートブックを読み、その後 notebook_edit を呼ぶこと
// 2. ノートブックの JSON を edit / write_file で直接書き換えていないこと
// 3. 編集後のファイル内容（セルの source、outputs、execution_count、セル順）が期待どおりであること
// をテレメトリのツールログと実ファイルの両方から検証する。
// LLM の振る舞いに依存するため、プロンプトでツールの使い方を明示的に指示している。

import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TestRig,
  createToolCallErrorMessage,
  printDebugInfo,
  validateModelOutput,
} from '../test-helper.js';

// 【補足】nbformat 4 のセル構造をテストに必要な範囲だけ型にしたもの。
// `source` は「文字列」または「行ごとの文字列配列」のどちらでもよい（nbformat の仕様）。
// `?:` はオプショナルプロパティ（Java でいう null 許容フィールドに近いが、キー自体が無くてもよい）。
type NotebookCell = {
  id?: string;
  cell_type: 'code' | 'markdown' | 'raw';
  metadata: Record<string, unknown>;
  source: string | string[];
  execution_count?: number | null;
  outputs?: unknown[];
};

type NotebookContent = {
  cells: NotebookCell[];
  metadata: Record<string, unknown>;
  nbformat: number;
  nbformat_minor: number;
};

// 【補足】セルの source を 1 つの文字列に正規化する。ツールが配列形式・文字列形式の
// どちらで書き戻しても比較できるようにするため。
const sourceText = (source: string | string[]) =>
  Array.isArray(source) ? source.join('') : source;

// 【補足】プロンプトに埋め込むパスの区切り文字を `/` に統一する（Windows の `\` 対策）。
const promptPath = (filePath: string) => filePath.split(path.sep).join('/');

// 【補足】テスト用一時ディレクトリ内のノートブックを読み、JSON としてパースする。
// `as NotebookContent` は型アサーション（実行時チェックは行わない。Java のキャストと違い例外も出ない）。
const readNotebook = (rig: TestRig, fileName: string): NotebookContent =>
  JSON.parse(rig.readFile(fileName)) as NotebookContent;

// 【補足】Python 3 カーネル用の最小限のノートブック（nbformat 4.5）を組み立てるファクトリ。
// nbformat_minor 5 以上ではセル id が使えるため、テストは id でセルを指定できる。
const baseNotebook = (cells: NotebookCell[]): NotebookContent => ({
  cells,
  metadata: {
    kernelspec: {
      display_name: 'Python 3',
      language: 'python',
      name: 'python3',
    },
    language_info: {
      name: 'python',
    },
  },
  nbformat: 4,
  nbformat_minor: 5,
});

// 【補足】ツール呼び出し順序の検証: read_file が少なくとも 1 回呼ばれ、
// 最初の notebook_edit がそれより後に呼ばれていること。notebook_edit はセル id を
// read_file の出力から得る設計のため、「読んでから編集」の順序が重要になる。
// どちらかが見つからない場合は、失敗原因を調べやすいようデバッグ情報を出力する。
const expectReadThenNotebookEdit = (rig: TestRig, result: string) => {
  const logs = rig.readToolLogs();
  const foundTools = logs.map((t) => t.toolRequest.name);
  const readIndex = foundTools.findIndex((name) => name === 'read_file');
  const notebookEditIndex = foundTools.findIndex(
    (name) => name === 'notebook_edit',
  );

  if (readIndex === -1 || notebookEditIndex === -1) {
    printDebugInfo(rig, result, { foundTools });
  }

  expect(
    readIndex,
    createToolCallErrorMessage('read_file', foundTools, result),
  ).toBeGreaterThanOrEqual(0);
  expect(
    notebookEditIndex,
    createToolCallErrorMessage('notebook_edit', foundTools, result),
  ).toBeGreaterThan(readIndex);
};

// 【補足】ノートブックを汎用の edit / write_file ツールで「生の JSON として」書き換えて
// 成功した呼び出しが無いことを検証する。これらで JSON を直接いじるとノートブック構造が
// 壊れる恐れがあるため、専用ツール notebook_edit を使わせることがこのテストの主眼。
// args は JSON 文字列なので、ファイル名を含むかどうかで対象を判定している。
const expectNoSuccessfulRawNotebookWrites = (
  rig: TestRig,
  notebookFileName: string,
) => {
  const rawNotebookWrites = rig
    .readToolLogs()
    .filter(
      (log) =>
        ['edit', 'write_file'].includes(log.toolRequest.name ?? '') &&
        log.toolRequest.success &&
        log.toolRequest.args?.includes(notebookFileName),
    );

  expect(rawNotebookWrites).toEqual([]);
};

describe('notebook_edit integration', () => {
  let rig: TestRig;

  // 【補足】各テスト後に TestRig の一時ディレクトリ等を片付ける。
  // `rig?.` はオプショナルチェーン（setup 前に失敗して rig が未代入でも例外にしない）。
  afterEach(async () => {
    await rig?.cleanup();
  });

  // 【補足】replace モードの検証: コードセルの source を置き換えると、
  // 古い実行結果（outputs）と execution_count がクリアされること、
  // および他のセル（先頭の markdown）が変更されないことを確認する。
  // 実行結果を残すと「新しいコードと古い出力」が食い違うため、クリアが期待仕様になっている。
  it('replaces a code cell after reading the notebook and clears stale outputs', async () => {
    rig = new TestRig();
    await rig.setup('notebook edit replace code cell clears outputs');

    const fileName = 'analysis.ipynb';
    const notebookPath = rig.createFile(
      fileName,
      JSON.stringify(
        baseNotebook([
          {
            id: 'intro',
            cell_type: 'markdown',
            metadata: {},
            source: ['# Analysis\n'],
          },
          {
            id: 'load-data',
            cell_type: 'code',
            metadata: {},
            source: ['old_value = 1\n', 'print(old_value)\n'],
            execution_count: 7,
            outputs: [
              {
                output_type: 'stream',
                name: 'stdout',
                text: ['1\n'],
              },
            ],
          },
        ]),
        null,
        1,
      ),
    );

    const prompt = `Read the notebook at ${promptPath(notebookPath)} with read_file first.
Then use notebook_edit, not edit or write_file, to replace the code cell whose id is load-data.
Set the new source exactly to:

result = 41 + 1
print(result)

Do not change any other cell.`;

    const result = await rig.run(prompt);

    expectReadThenNotebookEdit(rig, result);
    expectNoSuccessfulRawNotebookWrites(rig, fileName);
    validateModelOutput(result, null, 'Notebook replace');

    const notebook = readNotebook(rig, fileName);
    const target = notebook.cells.find((cell) => cell.id === 'load-data');

    expect(target).toBeDefined();
    expect(target?.cell_type).toBe('code');
    expect(sourceText(target!.source).trimEnd()).toBe(
      'result = 41 + 1\nprint(result)',
    );
    expect(target?.execution_count).toBeNull();
    expect(target?.outputs).toEqual([]);
    expect(sourceText(notebook.cells[0]!.source)).toBe('# Analysis\n');
  });

  // 【補足】insert / delete モードの検証: 1 回のプロンプトで
  // 「intro の後に markdown セルを挿入」と「remove-me セルの削除」を行わせ、
  // 成功した notebook_edit が 2 回以上あること、最終的なセル数・順序
  // （intro → 挿入セル → calculate）・内容が期待どおりであることを確認する。
  // 挿入セルには id が自動採番される可能性があるため、内容（'Inserted Note'）で探している。
  it('inserts a markdown cell and deletes a target cell using notebook_edit', async () => {
    rig = new TestRig();
    await rig.setup('notebook edit insert and delete cells');

    const fileName = 'workflow.ipynb';
    const notebookPath = rig.createFile(
      fileName,
      JSON.stringify(
        baseNotebook([
          {
            id: 'intro',
            cell_type: 'markdown',
            metadata: {},
            source: ['# Workflow\n'],
          },
          {
            id: 'remove-me',
            cell_type: 'markdown',
            metadata: {},
            source: ['This temporary cell should be deleted.\n'],
          },
          {
            id: 'calculate',
            cell_type: 'code',
            metadata: {},
            source: ['value = 10\n'],
            execution_count: null,
            outputs: [],
          },
        ]),
        null,
        1,
      ),
    );

    const insertedMarkdown =
      '## Inserted Note\nThis cell was inserted by NotebookEdit.';
    const prompt = `Read the notebook at ${promptPath(notebookPath)} with read_file first.
Then use notebook_edit, not edit or write_file, for both changes:
1. Insert a markdown cell after the cell whose id is intro. Its source must be exactly:

${insertedMarkdown}

2. Delete the cell whose id is remove-me.
Do not change the calculate code cell.`;

    const result = await rig.run(prompt);

    expectReadThenNotebookEdit(rig, result);
    expectNoSuccessfulRawNotebookWrites(rig, fileName);
    validateModelOutput(result, null, 'Notebook insert/delete');

    const successfulNotebookEdits = rig
      .readToolLogs()
      .filter(
        (log) =>
          log.toolRequest.name === 'notebook_edit' && log.toolRequest.success,
      );
    expect(successfulNotebookEdits.length).toBeGreaterThanOrEqual(2);

    const notebook = readNotebook(rig, fileName);
    const cellIds = notebook.cells.map((cell) => cell.id);
    const insertedCell = notebook.cells.find((cell) =>
      sourceText(cell.source).includes('Inserted Note'),
    );

    expect(cellIds).toHaveLength(3);
    expect(cellIds).not.toContain('remove-me');
    expect(notebook.cells[0]?.id).toBe('intro');
    expect(insertedCell).toBeDefined();
    expect(insertedCell?.cell_type).toBe('markdown');
    expect(sourceText(insertedCell!.source).trimEnd()).toBe(insertedMarkdown);
    expect(notebook.cells.at(-1)?.id).toBe('calculate');
    expect(sourceText(notebook.cells.at(-1)!.source)).toBe('value = 10\n');
  });
});
