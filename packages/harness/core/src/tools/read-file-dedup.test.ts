/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config/config.js';
import type { Message } from '../protocol/transcript/message.js';
import { restoreToolFileReadState } from '../attachments/transcript-state.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import {
  createToolFileStateCache,
  markFileStateResultPartial,
} from '../utils/fileStateCache.js';
import * as rangeReader from '../utils/readFileInRange.js';
import { discoverJitContext } from './jit-context.js';
import { ReadFileTool, type ReadFileToolParams } from './read-file.js';
import { EditTool } from './edit.js';
import { WriteFileTool } from './write-file.js';
import type { ToolUseContext } from './tool-types.js';

// 【補足】このファイルの役割: Read ツール（ReadFileTool, tools/read-file.ts）の「重複読み込み抑止
// （deduplication）」機能のテスト。
// LLM は同じファイルを何度も読み直しがちで、そのたびに全文がコンテキストウィンドウに積まれて
// トークンを浪費する。そこで、
//   1. 読み込み時に「パス・offset・limit・ファイルの更新時刻（mtime）」をファイル読み取り状態
//      キャッシュ（fileReadState）に記録しておき、
//   2. 次の Read で同じ範囲・同じ mtime なら、ファイル本体を読まずに
//      「前回から変わっていない。以前の tool_result を参照せよ」という短いメッセージ
//      （toolUseResult.type = 'file_unchanged'）だけを返す。
// 変更の判定は mtime だけで行い、内容は比較しない（mtime を保ったまま内容が変わった場合も
// 重複扱いになる。これはテストで仕様として固定されている）。
// 抑止を解除すべきケース（Edit/Write 後、部分読み込み、履歴復元後、内部呼び出し、
// サブエージェント別キャッシュなど）も網羅的に検証している。

// 【補足】リモート設定と JIT コンテキスト探索（読んだファイルの近くにある AGENTS.md などを
// 追加で読み込む仕組み）はモックで無効化する。discoverJitContext は「重複時でも呼ばれるか」を
// 検証するために vi.fn() にしておく。
vi.mock('../config-service/index.js', () => ({ getConfigValue: vi.fn() }));
vi.mock('./jit-context.js', () => ({
  activateConditionalSkillsForPath: vi.fn(),
  discoverJitContext: vi.fn().mockResolvedValue(undefined),
}));

describe('ReadFileTool deduplication', () => {
  let dir: string;
  let file: string;
  let config: Config;
  let tool: ReadFileTool;
  let ctx: ToolUseContext;
  const body = 'alpha\nbeta\ngamma\ndelta';

  beforeEach(async () => {
    dir = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), 'read-dedup-'),
    );
    file = path.join(dir, 'fixture.txt');
    await fs.writeFile(file, body);
    const cache = createToolFileStateCache();
    config = {
      fileReadState: cache,
      getTargetDir: () => dir,
      getModel: () => 'test-model',
      getActiveModel: () => 'test-model',
      getWorkspaceContext: () => createMockWorkspaceContext(dir),
      getFileSystemService: () => new StandardFileSystemService(),
      getHookSystem: () => undefined,
      isPlanMode: () => false,
      isInteractive: () => false,
      isAutoMemoryEnabled: () => false,
      isAutoMemoryUserScopeEnabled: () => false,
      validateSettingsContent: () => null,
      validatePathAccess: () => null,
      storage: {
        getProjectTempDir: () => path.join(dir, '.temp'),
        getPlansDir: () => path.join(dir, '.plans'),
        getProjectMemoryTempDir: () => path.join(dir, '.memory'),
      },
    } as unknown as Config;
    tool = new ReadFileTool(config);
    ctx = { signal: new AbortController().signal, fileReadState: cache };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  // 【補足】テスト用の読み込みヘルパー。既定では fixture.txt を全体読み込みし、params で
  // offset / limit などを上書きできる。context を差し替えると別エージェントや内部呼び出しを再現できる。
  // Partial<T> は「T の全プロパティを省略可能にした型」。
  const read = (params: Partial<ReadFileToolParams> = {}, context = ctx) =>
    tool.build({ file_path: file, ...params }).executeWithContext!(context);

  // 【補足】基本動作: 2 回目の Read は (1) ディスクから本文を読まない (2) 本文を返さず短い案内文を返す
  // (3) JIT コンテキスト探索は実行する (4) キャッシュの状態オブジェクトを書き換えない。
  // パスを "dir/./fixture.txt" と表記揺れさせ、offset: 1（先頭行から＝既定と同じ）を明示しても
  // 同じ読み込みとみなされることも確認している（パスの正規化）。
  it('skips content I/O for an unchanged range and runs context discovery', async () => {
    const diskRead = vi.spyOn(rangeReader, 'readFileInRange');
    const first = await read();
    expect(first.toolUseResult).toMatchObject({ type: 'text' });
    const state = ctx.fileReadState!.get(file);
    diskRead.mockClear();
    vi.mocked(discoverJitContext).mockClear();
    const second = await read({ file_path: dir + '/./fixture.txt', offset: 1 });
    expect(second.error).toBeUndefined();
    expect(second.toolUseResult).toEqual({
      type: 'file_unchanged',
      file: { filePath: file },
    });
    expect(second.llmContent).toBe(
      'Wasted call — file unchanged since your last Read. Refer to that earlier tool_result instead.',
    );
    expect(second.llmContent).not.toContain(body);
    expect(diskRead).not.toHaveBeenCalled();
    expect(discoverJitContext).toHaveBeenCalled();
    expect(ctx.fileReadState!.get(file)).toBe(state);
  });

  // 【補足】キャッシュはファイルごとに「直前の 1 回分」の範囲しか覚えていない。別の範囲を読むと
  // 記録が上書きされるため、以前に読んだ範囲でも再び本文が返る。
  it('deduplicates only the most recently read offset and limit', async () => {
    await read();
    expect((await read({ offset: 2, limit: 2 })).toolUseResult).toMatchObject({
      type: 'text',
      file: { content: 'beta\ngamma' },
    });
    expect((await read({ offset: 2, limit: 2 })).toolUseResult).toMatchObject({
      type: 'file_unchanged',
    });
    expect((await read({ offset: 1, limit: 4 })).toolUseResult).toMatchObject({
      type: 'text',
    });
    expect((await read({ offset: 2, limit: 2 })).toolUseResult).toMatchObject({
      type: 'text',
    });
    expect((await read()).toolUseResult).toMatchObject({ type: 'text' });
  });

  // 【補足】既定の読み込み上限は 2000 行。2000 行以下のファイルを既定で読み切った場合、
  // limit: 2000 を明示した読み込みは同じ内容になるので重複とみなす。
  it('deduplicates completed default reads with an explicit 2000-line limit', async () => {
    await read();
    expect(ctx.fileReadState!.get(file)?.limit).toBeUndefined();
    expect((await read({ limit: 2000 })).toolUseResult).toMatchObject({ type: 'file_unchanged' });
    expect((await read()).toolUseResult).toMatchObject({ type: 'file_unchanged' });
  });

  // 【補足】3000 行のファイルを既定で読むと先頭 2000 行だけ返り、キャッシュには「部分表示
  // （isPartialView）」として記録される。部分表示の後に limit: 2000 を明示した読み込みは、モデルが
  // 意図して範囲を指定したとみなし 1 回目は本文を返す（2 回目から重複扱い）。
  // offset: 2001 の残り読み込みと、それと同じ結果になる offset: 2001, limit: 2000 も重複扱いになる。
  it('preserves implicit pages as partial and deduplicates explicit ranges', async () => {
    await fs.writeFile(file, Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join('\n'));
    expect((await read()).toolUseResult).toMatchObject({
      type: 'text', file: { numLines: 2000, totalLines: 3000 },
    });
    expect(ctx.fileReadState!.get(file)).toMatchObject({ limit: 2000, isPartialView: true });
    expect((await read({ limit: 2000 })).toolUseResult).toMatchObject({
      type: 'text', file: { numLines: 2000 },
    });
    expect((await read({ limit: 2000 })).toolUseResult).toMatchObject({ type: 'file_unchanged' });
    expect((await read({ limit: 2500 })).toolUseResult).toMatchObject({
      type: 'text', file: { numLines: 2500 },
    });
    expect((await read({ offset: 2001 })).toolUseResult).toMatchObject({
      type: 'text', file: { startLine: 2001, numLines: 1000 },
    });
    expect((await read({ offset: 2001 })).toolUseResult).toMatchObject({ type: 'file_unchanged' });
    expect((await read({ offset: 2001, limit: 2000 })).toolUseResult).toMatchObject({ type: 'file_unchanged' });
    expect((await read({ offset: 2001, limit: 2000 })).toolUseResult).toMatchObject({ type: 'file_unchanged' });
  });

  // 【補足】ここから mtime を使った変更検知のテスト。utimes で mtime を任意の値に固定できる。
  // 内容を書き換えても mtime を元に戻せば「変更なし」と判定される（内容比較をしない仕様の確認）。
  it('deduplicates changed content when its mtime is preserved', async () => {
    const time = new Date('2026-01-01T00:00:00Z');
    await fs.utimes(file, time, time);
    await read();
    await fs.writeFile(file, body.replace('alpha', 'ALPHA'));
    await fs.utimes(file, time, time);
    expect((await fs.stat(file)).mtimeMs).toBe(time.getTime());
    expect((await read()).toolUseResult).toMatchObject({
      type: 'file_unchanged',
    });
  });

  it('rereads when mtime changes', async () => {
    await read();
    const stat = await fs.stat(file);
    await fs.utimes(file, stat.atime, new Date(stat.mtimeMs + 2000));
    expect((await read()).toolUseResult).toMatchObject({ type: 'text' });
  });

  it('rereads a replacement file with a different mtime', async () => {
    const time = new Date('2026-01-01T00:00:00Z');
    await fs.utimes(file, time, time);
    await read();
    const replacement = path.join(dir, 'replacement.txt');
    await fs.writeFile(replacement, 'new');
    await fs.utimes(replacement, time, new Date(time.getTime() + 2000));
    await fs.rename(replacement, file);
    expect((await read()).toolUseResult).toMatchObject({
      type: 'text',
      file: { content: 'new' },
    });
  });

  it('reports a missing file after a successful Read', async () => {
    await read();
    await fs.unlink(file);
    expect((await read()).error).toBeDefined();
  });

  // 【補足】rename による置き換え（アトミック書き込み）でも、判定は mtime のみ。
  // サイズが変わっていても mtime が同じなら重複扱いになる。
  it('deduplicates an atomically replaced file when its mtime is preserved', async () => {
    const time = new Date('2026-01-01T00:00:00Z');
    await fs.utimes(file, time, time);
    await read();
    const replacement = path.join(dir, 'replacement.txt');
    await fs.writeFile(replacement, 'replacement with different length');
    await fs.utimes(replacement, time, time);
    await fs.rename(replacement, file);
    expect((await read()).toolUseResult).toMatchObject({
      type: 'file_unchanged',
    });
  });

  // 【補足】Edit / Write ツールで書き込んだ後は、キャッシュの readMtimeMs（読み込み時の mtime）が
  // 消され、次の Read は必ず本文を返す。モデルが自分の編集結果を確認しようとしたときに
  // 「変わっていない」と返してしまうのを防ぐため。
  it.each(['Edit', 'Write'] as const)(
    'returns content on the first Read after %s',
    async (name) => {
      await read();
      const write =
        name === 'Edit'
          ? new EditTool(config).build({
              file_path: file,
              old_string: 'alpha',
              new_string: 'ALPHA',
            })
          : new WriteFileTool(config).build({
              file_path: file,
              content: 'ALPHA',
            });
      expect((await write.executeWithContext!(ctx)).error).toBeUndefined();
      expect(ctx.fileReadState!.get(file)?.readMtimeMs).toBeUndefined();
      expect((await read()).toolUseResult).toMatchObject({ type: 'text' });
      expect((await read()).toolUseResult).toMatchObject({
        type: 'file_unchanged',
      });
    },
  );

  // 【補足】以下 3 つは「モデルが以前の内容を見られない可能性がある」ため再読み込みさせるケース:
  // - 結果が部分的（切り詰めなど）とマークされた（markFileStateResultPartial）
  // - 以前の内容がモデルのコンテキストに無い（コンテキスト圧縮で消えた等: contentNotInModelContext）
  // - 読み取り状態がクリアされた（会話履歴からの復元で空になった）
  it('rereads a result marked as partial', async () => {
    const result = await read();
    markFileStateResultPartial(result);
    expect((await read()).toolUseResult).toMatchObject({ type: 'text' });
  });

  it('rereads when the previous content is absent from model context', async () => {
    await read();
    const state = ctx.fileReadState!.get(file)!;
    ctx.fileReadState!.set(file, { ...state, contentNotInModelContext: true });
    expect((await read()).toolUseResult).toMatchObject({ type: 'text' });
  });

  it('rereads after the read state is cleared', async () => {
    await read();
    restoreToolFileReadState(ctx.fileReadState!, [], dir);
    expect((await read()).toolUseResult).toMatchObject({ type: 'text' });
  });

  // 【補足】セッション再開時、restoreToolFileReadState() が会話履歴（Read の tool_use と
  // tool_result の組）から読み取り状態を復元する。復元された状態は内容は持つが
  // readMtimeMs（実際に読んだ時点の mtime）は持たないため、メッセージのタイムスタンプが
  // 偶然 mtime と一致しても重複扱いにせず、最初の Read では本文を返すことを確認する。
  it('rereads restored history even when the message timestamp matches mtime', async () => {
    const result = await read();
    restoreToolFileReadState(
      ctx.fileReadState!,
      [
        {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'read',
                name: 'Read',
                input: { file_path: file },
              },
            ],
          },
        },
        {
          type: 'user',
          timestamp: (await fs.stat(file)).mtime.toISOString(),
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'read',
                content: result.llmContent,
              },
            ],
          },
          toolUseResult: result.toolUseResult,
        },
      ] as unknown as Message[],
      dir,
    );
    expect(ctx.fileReadState!.get(file)?.content).toBe(body);
    expect(ctx.fileReadState!.get(file)?.readMtimeMs).toBeUndefined();
    expect((await read()).toolUseResult).toMatchObject({ type: 'text' });
  });

  // 【補足】重複抑止を無効にするコンテキスト: システム内部からの呼び出し（internal）、明示的な
  // 無効化フラグ、結果をモデルではなくプログラムが消費する場合（programmatic）。これらは
  // 本文そのものが必要なので毎回内容を返す。また、これらの読み込みは通常の Read の
  // キャッシュを更新しないため、直後の通常 Read も本文を返す（最後の expect）。
  it.each([
    { invocationOrigin: 'internal' as const },
    { dedupUnchangedReads: false },
    { resultConsumption: 'programmatic' as const },
  ])('returns content when deduplication is disabled: %j', async (override) => {
    await read();
    const internal = { ...ctx, ...override };
    for (let i = 0; i < 2; i++)
      expect((await read({}, internal)).toolUseResult).toMatchObject({
        type: 'text',
        file: { content: body },
      });
    expect((await read()).toolUseResult).toMatchObject({ type: 'text' });
  });

  // 【補足】executeWithContext ではなく execute(signal) で呼ばれた（ツールコンテキストが無い）場合も
  // 重複抑止はせず内容を返す。
  it('returns content for execute calls without a tool context', async () => {
    await read();
    expect(
      (await tool.build({ file_path: file }).execute(ctx.signal)).toolUseResult,
    ).toMatchObject({ type: 'text' });
  });

  // 【補足】サブエージェントは親とは別の会話（コンテキスト）を持つので、親が読んだファイルでも
  // 子にとっては初回。キャッシュがエージェントごとに分かれていることを確認する。
  it('keeps deduplication state separate for each agent', async () => {
    await read();
    const child = {
      ...ctx,
      agentId: 'child',
      fileReadState: createToolFileStateCache(),
    };
    expect((await read({}, child)).toolUseResult).toMatchObject({
      type: 'text',
    });
    expect((await read({}, child)).toolUseResult).toMatchObject({
      type: 'file_unchanged',
    });
  });

  // 【補足】読み込み中にファイルが書き換わる競合のケース。記録する mtime は「読み込み処理が返した
  // （読んだ時点の）mtime」でなければならない。読み込み後に stat し直した新しい mtime を記録すると、
  // 古い内容しか見ていないのに「最新を読んだ」ことになり、次の Read で変更を見逃してしまう。
  it('records the mtime returned by the read when the file changes during I/O', async () => {
    const time = new Date('2026-01-01T00:00:00Z');
    await fs.utimes(file, time, time);
    const original = rangeReader.readFileInRange;
    vi.spyOn(rangeReader, 'readFileInRange').mockImplementationOnce(
      async (...args) => {
        const result = await original(...args);
        await fs.writeFile(file, 'changed during read');
        return result;
      },
    );
    await read();
    expect(ctx.fileReadState!.get(file)?.readMtimeMs).toBe(time.getTime());
    expect((await read()).toolUseResult).toMatchObject({
      type: 'text',
      file: { content: 'changed during read' },
    });
  });

  // 【補足】大きなファイルはメモリ節約のためキャッシュに本文を保持しない（content が ''）。
  // 本文が無くても mtime と範囲の記録だけで重複判定できることを確認する。
  it('deduplicates large content evicted from the cache body', async () => {
    await fs.writeFile(file, Array.from({ length: 2000 }, () => 'line').join('\n'));
    expect((await read()).toolUseResult).toMatchObject({ type: 'text' });
    expect(ctx.fileReadState!.get(file)?.content).toBe('');
    expect((await read()).toolUseResult).toMatchObject({
      type: 'file_unchanged',
    });
  });

  // 【補足】mtime の取得（stat）に失敗したら、安全側に倒して通常どおり本文を読む。
  it('falls back to reading content when the mtime check fails', async () => {
    await read();
    vi.spyOn(fs, 'stat').mockRejectedValueOnce(new Error('stat unavailable'));
    expect((await read()).toolUseResult).toMatchObject({
      type: 'text',
      file: { content: body },
    });
  });

  // 【補足】重複時の JIT コンテキスト探索中にユーザーが中断（abort）した場合、中断理由で reject し、
  // キャッシュの状態は変えない（中断で記録が壊れたり消えたりしない）ことを確認する。
  it('preserves the read state when context discovery is cancelled', async () => {
    await read();
    const state = ctx.fileReadState!.get(file);
    const controller = new AbortController();
    const reason = new Error('cancelled');
    vi.mocked(discoverJitContext).mockImplementationOnce(async () => {
      controller.abort(reason);
    });
    await expect(read({}, { ...ctx, signal: controller.signal })).rejects.toBe(
      reason,
    );
    expect(ctx.fileReadState!.get(file)).toBe(state);
  });
});
