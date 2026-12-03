/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// notebook-edit.ts の NotebookEditTool（Jupyter ノートブック .ipynb のセルを置換・挿入・削除する
// notebook_edit ツール）と、純粋関数 applyNotebookEdit() を検証するテスト。
// 実ファイルを一時ディレクトリ（os.tmpdir() 配下）に書いてツールを実行し、次の観点を確認する:
// 1. セル編集の正しさ（出力のクリア、セル種別の変換、BOM・インデント・ソース形式の保持、ID 生成）
// 2. 「編集前に全文を読んだか」を FileReadCache で検証する安全機構（未読・途中まで・外部変更・ino 0 など）
// 3. チームメモリーへのシークレット書き込み防止、.qwenignore/.agentignore、/autofix-pr の worktree 保護
// 4. アーティファクト記録、コミット帰属（CommitAttributionService）、ファイル履歴、確認ダイアログの diff
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { FileReadCache } from '../services/fileReadCache.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import { CommitAttributionService } from '../services/commitAttribution.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { ToolErrorType } from './tool-error.js';
import type { ToolInvocation, ToolResult } from './tools.js';
import { applyNotebookEdit, NotebookEditTool } from './notebook-edit.js';
import {
  canonicalWorktreePath,
  grantUnattendedFixes,
  openBackgroundFix,
  recordConfirmedWatch,
  recordWatchTask,
  resetUnattendedFixGrantsForTests,
} from './autofix-pr-grants.js';
import { runWithAgentContext } from '../agents/runtime/agent-context.js';

// 【補足】テレメトリーのログ出力はテストに無関係なので、vi.mock でモジュールごと空の関数に置き換える。
// vi.mock はファイル先頭に巻き上げ（hoist）られ、import より先に適用される。
vi.mock('../telemetry/loggers.js', () => ({
  logFileOperation: vi.fn(),
}));

describe('NotebookEditTool', () => {
  let tempDir: string;
  let fileReadCache: FileReadCache;
  let config: Config;
  let tool: NotebookEditTool;
  // 【補足】ReturnType<typeof vi.fn> は「vi.fn() の戻り値の型」を取り出す TypeScript の型演算。モック関数の型として使っている。
  let mockFileHistoryService: { trackEdit: ReturnType<typeof vi.fn> };
  const abortSignal = new AbortController().signal;

  // 【補足】各テストの前に、シングルトンのリセット・一時ディレクトリの作成・Config スタブの作成を行い、テスト間の状態漏れを防ぐ。
  // Config はツールが参照するメソッドだけを持つオブジェクトを `as unknown as Config` で型変換したもの（部分モック）。
  beforeEach(() => {
    CommitAttributionService.resetInstance();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-edit-test-'));
    fileReadCache = new FileReadCache();
    mockFileHistoryService = { trackEdit: vi.fn() };
    config = {
      getTargetDir: () => tempDir,
      getProjectRoot: () => tempDir,
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      setApprovalMode: vi.fn(),
      getWorkspaceContext: () => createMockWorkspaceContext(tempDir),
      getFileService: () => new FileDiscoveryService(tempDir),
      getFileSystemService: () => new StandardFileSystemService(),
      getDefaultFileEncoding: () => 'utf-8',
      getFileReadCache: () => fileReadCache,
      getFileHistoryService: () => mockFileHistoryService,
      getFileReadCacheDisabled: () => false,
      getLlmClient: vi.fn(),
      getBaseLlmClient: vi.fn(),
      getIdeMode: () => false,
      getApiKey: () => 'test-api-key',
      getModel: () => 'test-model',
      getSandbox: () => false,
      getDebugMode: () => false,
      getQuestion: () => undefined,
      getFullContext: () => false,
      getToolDiscoveryCommand: () => undefined,
      getToolCallCommand: () => undefined,
      getMcpServerCommand: () => undefined,
      getMcpServers: () => undefined,
      getUserAgent: () => 'test-agent',
      getUserMemory: () => '',
      setUserMemory: vi.fn(),
      getMemoryFileCount: () => 0,
      setMemoryFileCount: vi.fn(),
      getToolRegistry: () => ({}) as never,
      isRecordArtifactEnabled: vi.fn().mockReturnValue(false),
    } as unknown as Config;
    tool = new NotebookEditTool(config);
  });

  // 【補足】後片付け: スパイを元に戻し、シングルトンをリセットし、一時ディレクトリを再帰削除する。
  afterEach(() => {
    vi.restoreAllMocks();
    CommitAttributionService.resetInstance();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // 【補足】ノートブック JSON を一時ディレクトリに書き出すヘルパー（まだ「読んだ」記録はしない）。
  function writeNotebook(name: string, notebook: Record<string, unknown>) {
    const filePath = path.join(tempDir, name);
    fs.writeFileSync(filePath, JSON.stringify(notebook, null, 1), 'utf-8');
    return filePath;
  }

  // 【補足】FileReadCache に「このファイルを全文読んだ」と記録するヘルパー。
  // NotebookEditTool は、モデルが事前に read_file で全文を読んでいないと編集を拒否するので、テストではこれで読了済みの状態を作る。
  function seedNotebookRead(filePath: string) {
    fileReadCache.recordRead(filePath, fs.statSync(filePath), {
      full: true,
      cacheable: false,
    });
  }

  // 【補足】Parameters<NotebookEditTool['build']>[0] は「build メソッドの第 1 引数の型」を取り出す型演算（パラメータ型を再定義せずに済む）。
  function buildInvocation(params: Parameters<NotebookEditTool['build']>[0]) {
    return tool.build(params) as ToolInvocation<
      Parameters<NotebookEditTool['build']>[0],
      ToolResult
    >;
  }

  // 【補足】以下はテストを短く書くためのヘルパー群:
  // edit=ビルドして実行、replaceLoadData/editA=決まったセルを置換、readNotebook=書き込み後の JSON を読む、
  // writeSeeded=書き出して読了済みとして記録。
  const edit = (params: Parameters<NotebookEditTool['build']>[0]) =>
    buildInvocation(params).execute(abortSignal);
  const replaceLoadData = (notebook_path: string) =>
    edit({
      notebook_path,
      cell_id: 'load-data',
      new_source: 'x = 2\nprint(x)',
    });
  const editA = (notebook_path: string) =>
    edit({ notebook_path, cell_id: 'a', new_source: 'x = 2' });
  const readNotebook = (filePath: string) =>
    JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  function writeSeeded(name: string, notebook: Record<string, unknown>) {
    const filePath = writeNotebook(name, notebook);
    seedNotebookRead(filePath);
    return filePath;
  }

  // Cell and notebook literals, keys in nbformat order; `id` omitted when
  // undefined (fallback `cell-N` IDs).
  // 日本語
  // セルとノートブックのリテラルを作るヘルパー。キーは nbformat の順序に合わせる。
  // `id` が undefined のときは省く（その場合ツールは `cell-N` という代替 ID で扱う）。
  // 【補足】`...(cond ? {} : { id })` はスプレッド構文で、条件によってプロパティを付けたり付けなかったりする書き方。
  // nb45 は nbformat 4.5（セル ID 必須の版）、bareNb はバージョン指定なしのノートブックを作る。
  const cell = (
    cell_type: string,
    id: string | undefined,
    source: unknown,
    extra: object = {},
  ) => ({
    cell_type,
    ...(id === undefined ? {} : { id }),
    source,
    ...extra,
    metadata: {},
  });
  const nb45 = (cells: object[], metadata: object = {}) => ({
    nbformat: 4,
    nbformat_minor: 5,
    cells,
    metadata,
  });
  const bareNb = (cells: object[]) => ({ cells, metadata: {} });
  const CODE_A = cell('code', 'a', ['x = 1']);
  const PYTHON = { language_info: { name: 'python' } };
  const NO_OUTPUTS = { execution_count: null, outputs: [] };
  const STALE_OUTPUTS = {
    execution_count: 7,
    outputs: [{ output_type: 'stream', text: ['old\n'] }],
  };
  // 【補足】GitHub トークン形式の文字列。シークレット検出が働くかを確認するためのダミー値。
  const SECRET = `token = "ghp_${'a'.repeat(36)}"`;
  // A code cell holding `source` with its execution state cleared.
  // （訳）`source` を持ち、実行状態（execution_count・outputs）がクリアされたコードセルであることを確認する。
  const expectFreshCode = (c: Record<string, unknown>, source: string[]) => {
    expect(c['source']).toEqual(source);
    expect(c['execution_count']).toBeNull();
    expect(c['outputs']).toEqual([]);
  };
  // 【補足】チームメモリー（.qwen/team-memory、リポジトリ共有者全員と共有される領域）内のパスを作る。シークレット書き込み防止のテストで使う。
  const teamMemoryPath = () => {
    fs.mkdirSync(path.join(tempDir, '.qwen', 'team-memory'), {
      recursive: true,
    });
    return path.join('.qwen', 'team-memory', 'analysis.ipynb');
  };

  // 【補足】正常系: 実 ID でセルを置換すると、古い実行結果（outputs）がクリアされること、
  // 書き込み元が 'notebook_edit' と記録されること、編集後も FileReadCache が「最新（fresh）」のままであることを確認する。
  // 最後の点は、ツール自身の書き込みで「外部変更あり」と誤判定され、連続編集ができなくなるのを防ぐため。
  it('replaces a code cell by real ID and clears stale outputs', async () => {
    const filePath = writeSeeded(
      'analysis.ipynb',
      nb45([cell('code', 'load-data', ['x = 1\n'], STALE_OUTPUTS)], PYTHON),
    );
    const writeSpy = vi.spyOn(
      StandardFileSystemService.prototype,
      'writeTextFile',
    );

    const result = await replaceLoadData(filePath);

    expect(result.error).toBeUndefined();
    expectFreshCode(readNotebook(filePath).cells[0], ['x = 2\n', 'print(x)']);
    expect(result.llmContent).toContain('replace cell load-data');
    expect(writeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ toolWriteOrigin: 'notebook_edit' }),
    );
    writeSpy.mockRestore();

    const cacheState = fileReadCache.check(fs.statSync(filePath));
    expect(cacheState.state).toBe('fresh');
    // 【補足】`cacheState.state === 'fresh'` の判定で型が絞り込まれ（型ガード / narrowing）、ブロック内で entry にアクセスできる（判別共用体）。
    if (cacheState.state === 'fresh') {
      expect(cacheState.entry.lastReadWasFull).toBe(true);
      expect(cacheState.entry.lastReadCacheable).toBe(false);
    }
  });

  // 【補足】アーティファクト記録が有効なら、編集したノートブックがワークスペースのアーティファクトとして結果に含まれることを確認する。
  it('records the edited notebook as a session artifact', async () => {
    vi.mocked(config.isRecordArtifactEnabled).mockReturnValue(true);
    const filePath = writeSeeded(
      'analysis.ipynb',
      nb45([cell('code', 'load-data', ['x = 1\n'], NO_OUTPUTS)], PYTHON),
    );

    const result = await replaceLoadData(filePath);

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain(
      'automatically recorded as a workspace artifact with workspacePath "analysis.ipynb"',
    );
    expect(result.artifacts).toEqual([
      {
        title: 'analysis.ipynb',
        kind: 'notebook',
        storage: 'workspace',
        workspacePath: 'analysis.ipynb',
        mimeType: 'application/x-ipynb+json',
        sizeBytes: fs.statSync(filePath).size,
      },
    ]);
  });

  // 【補足】record_as_artifact: false の場合は新規記録はせず、既存アーティファクトの更新のみ（updateOnly）を返すことを確認する。
  it('only refreshes a notebook when record_as_artifact is false', async () => {
    vi.mocked(config.isRecordArtifactEnabled).mockReturnValue(true);
    const filePath = writeSeeded(
      'analysis.ipynb',
      nb45([cell('code', 'load-data', ['x = 1\n'], NO_OUTPUTS)], PYTHON),
    );

    const result = await edit({
      notebook_path: filePath,
      cell_id: 'load-data',
      new_source: 'x = 2\nprint(x)',
      record_as_artifact: false,
    });

    expect(result.error).toBeUndefined();
    expect(result.llmContent).not.toContain('automatically recorded');
    expect(result.artifacts).toEqual([
      expect.objectContaining({
        workspacePath: 'analysis.ipynb',
        updateOnly: true,
      }),
    ]);
  });

  // 【補足】ここから 2 件は「記録が無効」「編集失敗」のときはアーティファクトを返さないことを確認する。
  it('does not record a notebook when artifact recording is disabled', async () => {
    const filePath = writeSeeded(
      'analysis.ipynb',
      nb45([cell('code', 'load-data', ['x = 1\n'], NO_OUTPUTS)], PYTHON),
    );

    const result = await replaceLoadData(filePath);

    expect(result.error).toBeUndefined();
    expect(result.artifacts).toBeUndefined();
  });

  it('does not record a notebook when the edit fails', async () => {
    vi.mocked(config.isRecordArtifactEnabled).mockReturnValue(true);
    const filePath = writeSeeded(
      'analysis.ipynb',
      nb45([cell('code', 'load-data', ['x = 1\n'], NO_OUTPUTS)], PYTHON),
    );

    const result = await edit({
      notebook_path: filePath,
      cell_id: 'missing-cell',
      new_source: 'x = 2\n',
    });

    expect(result.error).toBeDefined();
    expect(result.artifacts).toBeUndefined();
  });

  // 【補足】チームメモリー内のノートブックへシークレットを書き込もうとすると、build（入力検証）の段階で拒否されることを確認する。
  it('blocks writing a secret into a team-memory notebook', async () => {
    const filePath = writeSeeded(
      teamMemoryPath(),
      nb45([cell('code', 'load-data', ['x = 1\n'], NO_OUTPUTS)], PYTHON),
    );
    const originalContent = fs.readFileSync(filePath, 'utf-8');

    // Rejected at validate/build time (parity with edit/write-file), before any
    // invocation is created — so the serialized notebook never reaches disk.
    // （訳）検証/ビルド時点で拒否される（edit / write-file ツールと同じ挙動）。invocation が作られる前なので、
    // シリアライズしたノートブックがディスクに書かれることはない。
    expect(() =>
      buildInvocation({
        notebook_path: filePath,
        cell_id: 'load-data',
        new_source: SECRET,
      }),
    ).toThrow(/shared with all repository collaborators/i);
    expect(fs.readFileSync(filePath, 'utf-8')).toBe(originalContent);
  });

  // 【補足】二段構えの防御の 2 段目（execute 時のノートブック全体スキャン）を確認する。
  it('blocks a secret in a sibling cell at execute time (full-notebook backstop)', async () => {
    // A team-memory notebook already carries a secret in one cell. Editing a
    // DIFFERENT, clean cell passes the validate-time single-cell scan, so only
    // execute()'s scan of the whole serialized notebook (the backstop
    // edit/write-file can't run on an .ipynb) catches it.
    // （訳）チームメモリーのノートブックの 1 つのセルに既にシークレットが入っている。別のクリーンなセルを編集すると、
    // 検証時の単一セルスキャンは通ってしまう。そのため、execute() がシリアライズ後のノートブック全体をスキャンする処理
    // （edit / write-file 側の最終防御は .ipynb には適用できない）だけがそれを検出できる。
    const filePath = writeSeeded(
      teamMemoryPath(),
      nb45(
        [
          cell('code', 'creds', [SECRET], NO_OUTPUTS),
          cell('code', 'clean', ['x = 1\n'], NO_OUTPUTS),
        ],
        PYTHON,
      ),
    );
    const originalContent = fs.readFileSync(filePath, 'utf-8');

    // new_source is clean, so build() succeeds; the rejection comes from
    // execute()'s full-notebook scan, returned as an error result (not a throw).
    // （訳）new_source はクリーンなので build() は成功する。拒否は execute() の全体スキャンから来て、
    // 例外ではなくエラー結果として返される。
    const result = await edit({
      notebook_path: filePath,
      cell_id: 'clean',
      new_source: 'x = 2\n',
    });

    expect(result.error?.type).toBe(ToolErrorType.INVALID_TOOL_PARAMS);
    expect(result.llmContent).toMatch(
      /shared with all repository collaborators/i,
    );
    // Blocked before any disk write — the notebook is untouched.
    // （訳）ディスク書き込みの前にブロックされるので、ノートブックは変更されていない。
    expect(fs.readFileSync(filePath, 'utf-8')).toBe(originalContent);
  });

  // 【補足】UTF-8 BOM（先頭 3 バイト EF BB BF）付きのノートブックを編集しても BOM が保たれることを確認する。
  // BOM が消えると、BOM 前提のツールや差分表示で無用な変更が出るため。
  it('replaces a code cell in a UTF-8 BOM notebook and preserves the BOM', async () => {
    const filePath = path.join(tempDir, 'bom-replace.ipynb');
    const notebook = nb45(
      [cell('code', 'load-data', ['x = 1\n'], STALE_OUTPUTS)],
      PYTHON,
    );
    fs.writeFileSync(
      filePath,
      `\ufeff${JSON.stringify(notebook, null, 1)}`,
      'utf-8',
    );
    seedNotebookRead(filePath);

    const result = await replaceLoadData(filePath);

    expect(result.error).toBeUndefined();
    const updatedBuffer = fs.readFileSync(filePath);
    expect([...updatedBuffer.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const updated = JSON.parse(updatedBuffer.toString('utf-8').slice(1));
    expectFreshCode(updated.cells[0], ['x = 2\n', 'print(x)']);
  });

  // 【補足】ID の無いセルを `cell-0`（0 始まりの代替 ID）で指定でき、code→markdown 変換時に
  // コード専用フィールド（outputs / execution_count）が取り除かれることを確認する（nbformat のスキーマ違反を防ぐ）。
  it('replaces by cell-N fallback and converts code to markdown cleanly', async () => {
    const filePath = writeSeeded(
      'convert.ipynb',
      nb45([
        cell('code', undefined, 'print("old")', {
          execution_count: 1,
          outputs: [{ output_type: 'stream', text: 'old\n' }],
        }),
      ]),
    );

    const result = await edit({
      notebook_path: filePath,
      cell_id: 'cell-0',
      cell_type: 'markdown',
      new_source: '# Notes',
    });

    expect(result.error).toBeUndefined();
    const updated = readNotebook(filePath);
    expect(updated.cells[0].cell_type).toBe('markdown');
    expect(updated.cells[0].source).toBe('# Notes');
    expect(updated.cells[0]).not.toHaveProperty('outputs');
    expect(updated.cells[0]).not.toHaveProperty('execution_count');
  });

  // 【補足】逆に markdown→code 変換では、コード専用フィールドが空の状態で追加されることを確認する。
  it('converts markdown to code with code-only fields', async () => {
    const filePath = writeSeeded(
      'convert-to-code.ipynb',
      nb45([cell('markdown', 'intro', ['# Intro'])]),
    );

    const result = await edit({
      notebook_path: filePath,
      cell_id: 'intro',
      cell_type: 'code',
      new_source: 'print("hi")',
    });

    expect(result.error).toBeUndefined();
    const updated = readNotebook(filePath);
    expect(updated.cells[0].cell_type).toBe('code');
    expectFreshCode(updated.cells[0], ['print("hi")']);
  });

  // Inserts a '## Inserted' markdown cell after `cell_id` via the pure API.
  // （訳）純粋 API（applyNotebookEdit、ファイル I/O なし）を使って、`cell_id` の後ろに '## Inserted' という markdown セルを挿入する。
  const insertMarkdown = (cells: object[], cell_id: string) =>
    applyNotebookEdit(JSON.stringify(nb45(cells)), {
      notebook_path: '/tmp/insert.ipynb',
      edit_mode: 'insert',
      cell_id,
      cell_type: 'markdown',
      new_source: '## Inserted',
    });

  // 【補足】nbformat 4.5 ではセル ID が必須なので、挿入したセルに既存 ID と衝突しない `qwen-cell-<n>` が生成されることを確認する
  // （ID 生成は utils/notebook.ts）。
  it('inserts after a target cell and generates an nbformat 4.5 cell ID', async () => {
    const result = insertMarkdown(
      [cell('markdown', 'cell-1', ['# A']), cell('code', 'cell-2', ['a = 1'])],
      'cell-1',
    );

    const updated = JSON.parse(result.updatedContent);
    expect(updated.cells).toHaveLength(3);
    expect(updated.cells[1].cell_type).toBe('markdown');
    expect(updated.cells[1].source).toEqual(['## Inserted']);
    expect(updated.cells[1].id).toBe('qwen-cell-1');
    expect(result.editedCellId).toBe('qwen-cell-1');
  });

  // 【補足】ノートブックの source は「文字列」か「行の配列」のどちらでもよい。混在している場合、隣接セルの形式に合わせることを確認する。
  it('preserves adjacent source style for inserted cells in mixed-format notebooks', async () => {
    const result = insertMarkdown(
      [
        cell('markdown', 'intro', '# Intro'),
        cell('code', 'code', ['value = 1\n']),
      ],
      'intro',
    );
    expect(JSON.parse(result.updatedContent).cells[1].source).toBe(
      '## Inserted',
    );
  });

  // 【補足】JSON のインデント幅（ここでは 2）と末尾改行の有無を元ファイルに合わせて保つことを確認する（無用な差分を出さないため）。
  it('preserves notebook JSON indentation and trailing newline style on edit', () => {
    const raw = JSON.stringify(
      nb45([cell('markdown', 'intro', '# Intro')]),
      null,
      2,
    );

    const result = applyNotebookEdit(raw, {
      notebook_path: '/tmp/format.ipynb',
      cell_id: 'intro',
      new_source: '# Updated',
    });

    expect(result.updatedContent).toContain('\n  "cells"');
    expect(result.updatedContent.endsWith('\n')).toBe(false);
  });

  // 【補足】実 ID が 'cell-1' のセルと、代替 ID が 'cell-1' になる ID 無しセルが共存すると、どちらか特定できないのでエラーにすることを確認する。
  it('rejects ambiguous fallback-like cell IDs', async () => {
    const filePath = writeSeeded(
      'ambiguous.ipynb',
      nb45([
        cell('markdown', 'cell-1', ['real id']),
        cell('markdown', undefined, ['fallback id']),
      ]),
    );

    const result = await edit({
      notebook_path: filePath,
      cell_id: 'cell-1',
      new_source: 'updated',
    });

    expect(result.error?.type).toBe(ToolErrorType.INVALID_TOOL_PARAMS);
    expect(result.llmContent).toContain('ambiguous');
  });

  // 【補足】cell_id 無しの挿入は先頭に入ること、nbformat 4.4（ID 不要の版）では ID を付けないことを確認する。
  it('inserts at the beginning when no cell_id is provided', async () => {
    const filePath = writeSeeded('insert-start.ipynb', {
      nbformat: 4,
      nbformat_minor: 4,
      cells: [cell('code', undefined, ['x = 1'])],
      metadata: {},
    });

    const result = await edit({
      notebook_path: filePath,
      edit_mode: 'insert',
      cell_type: 'code',
      new_source: 'print("first")',
    });

    expect(result.error).toBeUndefined();
    const updated = readNotebook(filePath);
    expect(updated.cells[0].source).toEqual(['print("first")']);
    expect(updated.cells[0]).not.toHaveProperty('id');
  });

  // 【補足】delete モードでは new_source が不要であることを確認する。
  it('deletes a cell without requiring new_source', async () => {
    const filePath = writeSeeded(
      'delete.ipynb',
      nb45([
        cell('markdown', 'keep', ['keep']),
        cell('markdown', 'drop', ['drop']),
      ]),
    );

    const result = await edit({
      notebook_path: filePath,
      edit_mode: 'delete',
      cell_id: 'drop',
    });

    expect(result.error).toBeUndefined();
    const updated = readNotebook(filePath);
    expect(updated.cells.map((c: { id: string }) => c.id)).toEqual(['keep']);
  });

  // 【補足】ID 無しのセルがある場合、挿入・削除で `cell-N` の番号がずれ、モデルが覚えている ID が別のセルを指してしまう。
  // そのため構造的な編集の後は読了記録を無効化（state 'unknown'）し、再読込を強制することを確認する。
  it('requires a fresh read after structural edits when fallback IDs can shift', async () => {
    const filePath = writeSeeded(
      'fallback-shift.ipynb',
      nb45([
        cell('markdown', undefined, ['A']),
        cell('markdown', undefined, ['B']),
      ]),
    );

    const result = await edit({
      notebook_path: filePath,
      edit_mode: 'insert',
      cell_type: 'markdown',
      new_source: 'inserted',
    });

    expect(result.error).toBeUndefined();
    expect(fileReadCache.check(fs.statSync(filePath)).state).toBe('unknown');
  });

  // 【補足】逆に全セルが安定した実 ID を持つなら、番号ずれが無いので読了状態（fresh）を保つことを確認する。
  it('preserves fresh read state after structural edits when all IDs are stable', async () => {
    const filePath = writeSeeded(
      'stable-ids.ipynb',
      nb45([cell('markdown', 'a', ['A']), cell('markdown', 'b', ['B'])]),
    );

    const result = await edit({
      notebook_path: filePath,
      edit_mode: 'insert',
      cell_id: 'a',
      cell_type: 'markdown',
      new_source: 'inserted',
    });

    expect(result.error).toBeUndefined();
    const cacheState = fileReadCache.check(fs.statSync(filePath));
    expect(cacheState.state).toBe('fresh');
    if (cacheState.state === 'fresh') {
      expect(cacheState.entry.lastReadWasFull).toBe(true);
    }
  });

  // 【補足】一度も読んでいないノートブックの編集は EDIT_REQUIRES_PRIOR_READ で拒否されることを確認する。
  it('requires a fresh full notebook read before editing', async () => {
    const result = await editA(writeNotebook('unread.ipynb', bareNb([CODE_A])));

    expect(result.error?.type).toBe(ToolErrorType.EDIT_REQUIRES_PRIOR_READ);
    expect(result.llmContent).toContain('has not been fully read');
  });

  it('rejects a notebook edit terminally when the filesystem reports ino 0', async () => {
    // （訳）`ino: 0`（FAT/exFAT や一部の SMB マウント）だと事前に読んだことを証明できず、再読込しても解決しない。
    // そのため「先に読んで」という指示ではなく、終端的なエラー（別の手段を使うよう促す）をモデルに返す。
    // 【補足】読了記録は inode 番号などでファイルを識別しているため、ino が常に 0 だと同一性を判定できない。
    // `ino: 0` (FAT/exFAT, some SMB mounts) makes the prior read
    // unprovable, and re-reading cannot fix it — so the model gets a
    // terminal error instead of the "read it first" instruction.
    const filePath = writeSeeded('zero-inode.ipynb', bareNb([CODE_A]));
    // 【補足】fs.promises.stat をスパイし、対象ファイルのときだけ戻り値の ino を 0 に書き換える（他のファイルは本物の stat 結果）。
    const nativeStat = fs.promises.stat;
    const stat = vi
      .spyOn(fs.promises, 'stat')
      .mockImplementation(async (target: fs.PathLike) => {
        const stats = await nativeStat(target);
        if (target === filePath) {
          Object.defineProperty(stats, 'ino', { value: 0 });
        }
        return stats;
      });

    try {
      const result = await editA(filePath);

      expect(result.error?.type).toBe(
        ToolErrorType.PRIOR_READ_VERIFICATION_FAILED,
      );
      expect(result.llmContent).toContain('does not provide a verifiable');
      expect(result.llmContent).toContain('Use a different mechanism');
      expect(result.llmContent).not.toContain('has not been fully read');
    } finally {
      stat.mockRestore();
    }
  });

  // 【補足】途中まで（full: false）しか読んでいない場合も拒否し、「セル単位編集には大きすぎる」という専用メッセージを返すことを確認する。
  it('rejects edits after a truncated notebook read', async () => {
    const filePath = writeNotebook(
      'truncated-read.ipynb',
      bareNb([
        cell('code', 'visible', ['x = 1']),
        cell('code', 'tail', ['x = 2']),
      ]),
    );
    fileReadCache.recordRead(filePath, fs.statSync(filePath), {
      full: false,
      cacheable: false,
    });

    const result = await edit({
      notebook_path: filePath,
      cell_id: 'tail',
      new_source: 'x = 3',
    });

    expect(result.error?.type).toBe(ToolErrorType.EDIT_REQUIRES_PRIOR_READ);
    expect(result.llmContent).toContain('too large for cell-level editing');
    expect(result.llmContent).not.toContain('without offset or limit');
  });

  // 【補足】ここから数件はパスの種類・状態ごとのエラー種別（ToolErrorType）を確認する。
  // エラー種別が正しいと、モデル側が適切な次の行動（再読込・別手段など）を選べる。
  it('rejects notebook directory targets with TARGET_IS_DIRECTORY', async () => {
    const dirPath = path.join(tempDir, 'directory.ipynb');
    fs.mkdirSync(dirPath);

    const result = await editA(dirPath);

    expect(result.error?.type).toBe(ToolErrorType.TARGET_IS_DIRECTORY);
    expect(result.llmContent).toContain('is a directory');
  });

  // 【補足】読み込み直後にファイルが消える競合（レースコンディション）を、readTextFile をスパイして
  // 読んだ直後に unlink することで再現している。
  it('returns FILE_CHANGED_SINCE_READ when a notebook disappears after content read', async () => {
    const filePath = writeSeeded(
      'disappears-after-read.ipynb',
      bareNb([CODE_A]),
    );
    const realFileSystemService = new StandardFileSystemService();
    const fileSystemService = new StandardFileSystemService();
    vi.spyOn(fileSystemService, 'readTextFile').mockImplementation(
      async (args) => {
        const result = await realFileSystemService.readTextFile(args);
        fs.unlinkSync(filePath);
        return result;
      },
    );
    vi.spyOn(config, 'getFileSystemService').mockReturnValue(fileSystemService);

    const result = await editA(filePath);

    expect(result.error?.type).toBe(ToolErrorType.FILE_CHANGED_SINCE_READ);
    expect(result.llmContent).toContain('disappeared after it was read');
  });

  // 【補足】mockRejectedValueOnce で stat を 1 回だけ権限エラー（EACCES）にし、検証失敗のエラー種別になることを確認する。
  it('returns PRIOR_READ_VERIFICATION_FAILED when notebook stat verification fails', async () => {
    const filePath = writeSeeded('stat-fails.ipynb', bareNb([CODE_A]));
    const statSpy = vi
      .spyOn(fs.promises, 'stat')
      .mockRejectedValueOnce(
        Object.assign(new Error('permission denied'), { code: 'EACCES' }),
      );
    let result: ToolResult | undefined;

    try {
      result = await editA(filePath);
    } finally {
      statSpy.mockRestore();
    }

    expect(result?.error?.type).toBe(
      ToolErrorType.PRIOR_READ_VERIFICATION_FAILED,
    );
    expect(result?.llmContent).toContain('Could not stat');
  });

  // 【補足】it.skipIf(条件) は条件が true ならスキップする vitest の API。mkfifo（名前付きパイプ）は Windows に無いため。
  // FIFO を読むとブロックしてしまうので、通常ファイル以外は専用エラーで拒否する必要がある。
  it.skipIf(process.platform === 'win32')(
    'rejects non-regular notebook paths with a dedicated error type',
    async () => {
      const fifoPath = path.join(tempDir, 'notebook-fifo.ipynb');
      execFileSync('mkfifo', [fifoPath]);

      const result = await editA(fifoPath);

      expect(result.error?.type).toBe(ToolErrorType.TARGET_NOT_REGULAR_FILE);
      expect(result.llmContent).toContain('not a regular file');
    },
  );

  // 【補足】読んだ後に外部でファイルが書き換えられたら、古い内容に基づく編集を FILE_CHANGED_SINCE_READ で拒否することを確認する。
  it('rejects stale notebook edits after an external change', async () => {
    const filePath = writeSeeded('stale.ipynb', bareNb([CODE_A]));
    fs.writeFileSync(
      filePath,
      JSON.stringify(bareNb([cell('code', 'a', ['x = 100'])])),
      'utf-8',
    );

    const result = await editA(filePath);

    expect(result.error?.type).toBe(ToolErrorType.FILE_CHANGED_SINCE_READ);
  });

  // 【補足】存在しないセル ID と不正な JSON が、それぞれ専用のエラー種別で返ることを確認する。
  it('returns structured errors for missing cells and invalid JSON', async () => {
    const missingCellPath = writeSeeded('missing-cell.ipynb', bareNb([CODE_A]));

    const missingCellResult = await edit({
      notebook_path: missingCellPath,
      cell_id: 'missing',
      new_source: 'x = 2',
    });

    expect(missingCellResult.error?.type).toBe(
      ToolErrorType.NOTEBOOK_CELL_NOT_FOUND,
    );

    const invalidPath = path.join(tempDir, 'bad.ipynb');
    fs.writeFileSync(invalidPath, 'not json', 'utf-8');
    seedNotebookRead(invalidPath);

    const invalidResult = await edit({
      notebook_path: invalidPath,
      edit_mode: 'insert',
      new_source: 'x = 1',
    });

    expect(invalidResult.error?.type).toBe(ToolErrorType.NOTEBOOK_INVALID_JSON);
  });

  // Runs the modify-with-editor flow: current and proposed content for the
  // `cell a -> x = 2` edit, optionally rewritten, turned into updated params.
  // 日本語
  // 「エディターで修正（modify-with-editor）」フローを実行するヘルパー。`cell a -> x = 2` という編集の
  // 現在内容と提案内容を取得し、必要なら書き換えて（rewrite）、更新後のパラメータに変換する。
  // 【補足】確認ダイアログでユーザーが提案内容を IDE やインラインで手直しした場合の流れを再現している。
  // structuredClone で深いコピーを取り、JSON で表せるパラメータであることも間接的に確かめる。
  async function modifiedParams(
    notebook_path: string,
    rewrite: (proposed: string) => string = (proposed) => proposed,
  ) {
    const originalParams = { notebook_path, cell_id: 'a', new_source: 'x = 2' };
    const modifyContext = tool.getModifyContext(abortSignal);
    const currentContent =
      await modifyContext.getCurrentContent(originalParams);
    const proposedContent =
      await modifyContext.getProposedContent(originalParams);
    return structuredClone(
      modifyContext.createUpdatedParams(
        currentContent,
        rewrite(proposedContent),
        originalParams,
      ),
    );
  }

  // 【補足】ユーザー修正済みパラメータで実行する時点で元ファイルが壊れていても、構造化エラー（NOTEBOOK_INVALID_JSON）になることを確認する。
  it('keeps invalid original notebook errors structured for user-modified content', async () => {
    const invalidPath = writeSeeded('bad-original.ipynb', nb45([CODE_A]));
    const updatedParams = await modifiedParams(invalidPath);
    fs.writeFileSync(invalidPath, 'not json', 'utf-8');
    seedNotebookRead(invalidPath);

    const result = await edit(updatedParams);

    expect(result.error?.type).toBe(ToolErrorType.NOTEBOOK_INVALID_JSON);
  });

  // 【補足】/autofix-pr のバックグラウンド修正が使っている worktree 内のファイルは、その修正エージェント（と子エージェント）以外が
  // 編集しようとするとユーザー確認が必要になる（requiresUserInteraction）ことを確認する。
  // 修正エージェントは worktree の中身を確認なしでビルド・実行するため、他者の書き込みは危険だから。
  // 手順: grant 付与 → 監視とタスクを記録 → openBackgroundFix で試行を開き attach でエージェントを紐付け →
  // runWithAgentContext で「どのエージェントとして実行中か」を切り替えて判定を比較する。
  it("asks the user for an edit in a background fix's worktree, but for its own agent", async () => {
    const worktree = path.join(tempDir, 'wt');
    fs.mkdirSync(worktree);
    grantUnattendedFixes('s-nb', {
      pr: 3,
      worktree: canonicalWorktreePath(worktree),
      check: async () => true,
      open: async () => ({ task: 't' }),
      close: async () => {},
    });
    recordConfirmedWatch('s-nb', {
      pr: 3,
      repo: 'o/r',
      host: null,
      targetDir: tempDir,
      preparedAt: null,
      worktree: canonicalWorktreePath(worktree),
      authorCanPush: true,
    });
    recordWatchTask('s-nb', 3, { task: 't', reply: true, instructions: '' });
    try {
      const fix = await openBackgroundFix(
        's-nb',
        worktree,
        new AbortController().signal,
      );
      fix.attach(
        'fix-agent',
        () => {},
        (id) => id === 'fix-agent-child',
      );
      const inside = writeNotebook(path.join('wt', 'a.ipynb'), nb45([CODE_A]));
      const outside = writeNotebook('b.ipynb', nb45([CODE_A]));
      const build = (notebook_path: string) =>
        buildInvocation({ notebook_path, cell_id: 'a', new_source: 'x = 2' });
      expect(build(inside).requiresUserInteraction?.()).toBe(true);
      expect(
        await runWithAgentContext('fix-agent', async () =>
          build(inside).requiresUserInteraction?.(),
        ),
      ).toBe(false);
      // An agent the fix agent started is its own; another agent is not.
      // （訳）修正エージェントが起動したエージェントはその一部とみなす。それ以外のエージェントは違う。
      expect(
        await runWithAgentContext('fix-agent-child', async () =>
          build(inside).requiresUserInteraction?.(),
        ),
      ).toBe(false);
      expect(
        await runWithAgentContext('session-agent', async () =>
          build(inside).requiresUserInteraction?.(),
        ),
      ).toBe(true);
      expect(build(outside).requiresUserInteraction?.()).toBe(false);
    } finally {
      // 【補足】グローバルな grant 状態が他テストに漏れないよう、finally で必ずリセットする。
      resetUnattendedFixGrantsForTests();
    }
  });

  // 【補足】modified_notebook_content は内部専用パラメータ。モデルが直接指定してノートブック全体を差し替えられないよう、
  // スキーマ検証で拒否されることを確認する。
  it('rejects direct attempts to set internal modified notebook content params', () => {
    const filePath = writeNotebook(
      'injected-modified-content.ipynb',
      nb45([CODE_A]),
    );

    expect(() =>
      tool.build({
        notebook_path: filePath,
        cell_id: 'a',
        new_source: 'x = 2',
        modified_notebook_content: JSON.stringify(bareNb([])),
      } as Parameters<NotebookEditTool['build']>[0]),
    ).toThrow(/additional properties|modified_notebook_content/i);
  });

  // 【補足】it.each の各行は [テスト名, 無視ファイル名, ノートブック名, 期待エラー] で、
  // .qwenignore / .agentignore で無視されたノートブックが検証時に拒否されることを確認する。
  it.each([
    [
      'rejects qwenignored notebooks during validation',
      '.qwenignore',
      'ignored.ipynb',
      /ignored by \.qwenignore/,
    ],
    [
      'rejects notebooks ignored by .agentignore during validation',
      '.agentignore',
      'agent-ignored.ipynb',
      /ignored by \.agentignore/,
    ],
  ])('%s', (_title, ignoreFile, name, message) => {
    fs.writeFileSync(path.join(tempDir, ignoreFile), '*.ipynb\n', 'utf-8');
    const filePath = writeNotebook(name, bareNb([]));

    expect(() =>
      tool.build({
        notebook_path: filePath,
        edit_mode: 'insert',
        new_source: 'x = 1',
      }),
    ).toThrow(message);
  });

  // 【補足】確認ダイアログ用の詳細に、セル変更の diff と元の内容が含まれることを確認する。
  // Extract<typeof details, { type: 'edit' }> はユニオン型から type が 'edit' のものだけを取り出す型演算。
  it('returns a notebook diff for confirmation', async () => {
    const filePath = writeSeeded('confirm.ipynb', bareNb([CODE_A]));

    const details = await buildInvocation({
      notebook_path: filePath,
      cell_id: 'a',
      new_source: 'x = 2',
    }).getConfirmationDetails(abortSignal);

    const editDetails = details as Extract<typeof details, { type: 'edit' }>;
    expect(editDetails.fileDiff).toContain('-    "x = 1"');
    expect(editDetails.fileDiff).toContain('+    "x = 2"');
    expect((editDetails as { originalContent: string }).originalContent).toBe(
      fs.readFileSync(filePath, 'utf-8'),
    );
  });

  // 【補足】ユーザーが提案を手直しした場合はその内容が適用され、「ユーザーが修正した」と伝えること、
  // さらにその変更は AI の貢献としてコミット帰属に記録しないことを確認する。
  it('applies IDE or inline modified full-notebook content instead of the original cell proposal', async () => {
    const filePath = writeSeeded('modified-content.ipynb', nb45([CODE_A]));

    const result = await edit(
      await modifiedParams(filePath, (proposed) =>
        proposed.replace('x = 2', 'x = 99'),
      ),
    );

    expect(result.error).toBeUndefined();
    expect(readNotebook(filePath).cells[0].source).toEqual(['x = 99']);
    expect(result.llmContent).toContain('modified by the user');
    expect(
      CommitAttributionService.getInstance().getFileAttribution(filePath),
    ).toBeUndefined();
  });

  // 【補足】プレビューの「現在内容」と「提案内容」は同じスナップショットから作ることを確認する。
  // 途中でファイルが変わっても、提案側に別の内容（x = 999）が混ざると diff が矛盾するため。
  it('uses one current-content snapshot for notebook modify previews', async () => {
    const filePath = writeNotebook('modify-snapshot.ipynb', nb45([CODE_A]));

    const params = {
      notebook_path: filePath,
      cell_id: 'a',
      new_source: 'x = 2',
    };
    const modifyContext = tool.getModifyContext(abortSignal);
    const currentContent = await modifyContext.getCurrentContent(params);
    writeNotebook(
      'modify-snapshot.ipynb',
      nb45([cell('code', 'a', ['x = 999'])]),
    );

    const proposedContent = await modifyContext.getProposedContent(params);

    expect(currentContent).toContain('x = 1');
    expect(proposedContent).toContain('x = 2');
    expect(proposedContent).not.toContain('x = 999');
  });

  // 【補足】AI による書き込みはコミット帰属サービスに記録され、ファイル履歴（取り消し用）にも追跡されることを確認する。
  it('records AI-originated notebook writes for commit attribution', async () => {
    const filePath = writeSeeded('attribution.ipynb', nb45([CODE_A]));

    const result = await editA(filePath);

    expect(result.error).toBeUndefined();
    const attribution =
      CommitAttributionService.getInstance().getFileAttribution(filePath);
    expect(attribution).toBeDefined();
    expect(attribution!.aiContribution).toBeGreaterThan(0);
    expect(mockFileHistoryService.trackEdit).toHaveBeenCalledWith(filePath);
  });

  // 【補足】ファイル履歴の記録（trackEdit）は最終的な鮮度チェックの「前」に行われることを確認する。
  // trackEdit 中にファイルを書き換えるモックで、その変更が最終チェックで検出され、上書きされないことを見ている。
  it('tracks file history before the final freshness check', async () => {
    const filePath = writeSeeded('history-before-check.ipynb', nb45([CODE_A]));
    mockFileHistoryService.trackEdit.mockImplementation(async () => {
      writeNotebook(
        'history-before-check.ipynb',
        nb45([cell('code', 'a', ['x = 100'])]),
      );
    });

    const result = await editA(filePath);

    expect(mockFileHistoryService.trackEdit).toHaveBeenCalledWith(filePath);
    expect(result.error?.type).toBe(ToolErrorType.FILE_CHANGED_SINCE_READ);
    expect(readNotebook(filePath).cells[0].source).toEqual(['x = 100']);
  });
});
