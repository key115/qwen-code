/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 圧縮後のファイル復元（post-compact file restoration）が、履歴上の古い Read 結果を
// 使い回すのではなく「今のディスク上の内容を Read ツールで読み直して」注入することを検証する統合寄りのテスト。
// 実際の一時ディレクトリにファイルを書き、本物の ReadFileTool を通して finalizePostCompact()
// （post-compact-finalize.ts）を実行する。確認する主な観点:
//   - 復元内容は最新のディスク内容で、Read ツール呼び出しと同じ文言（system-reminder で包んだ user メッセージ）になる
//   - 存在しない／バイナリ／権限で拒否されたファイルは復元しない（古い結果にもフォールバックしない）
//   - 大きすぎるファイルは「参照のみ（referenceOnly）」の注記にする。トークン予算（1 ファイル 5,000、合計 50,000）
//   - ノートブック（.ipynb）の復元とトランスクリプト再生（replay）後の一致
//   - 復元用の制限が、その後の通常の Read ツール呼び出しの挙動（2000 行のページングなど）に影響しない
// テスト名の "CC" は参照実装（Claude Code）と同じ文言・挙動に合わせていることを指す【推測】。

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAttachmentContext } from '../attachments/get-attachments.js';
import type { PostCompactRestoredFilesAttachment } from '../attachments/models/restore-attachments.js';
import { restoreAttachment } from '../attachments/transcript-conversion.js';
import { registerRestoredFileReads } from '../attachments/transcript-state.js';
import type { Config } from '../config/config.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import type { Message, UserMessage } from '../protocol/transcript/message.js';
import { READ_FILE_TOOL_NAME } from '../tools/tool-names.js';
import { drainPostCompactRestoreAttachments } from '../attachments/generators/restore-generators.js';
import { initializeShellSession } from '../utils/Shell.js';
import { ReadFileTool } from '../tools/read-file.js';
import { addLineNumbers } from '../utils/lineNumbers.js';
import { partListUnionToContent } from '../tools/tool-use-result-builder.js';
import {
  collectPreservedReadFilePathsFromHistory,
  finalizePostCompact,
  selectFilesWithinBudget,
} from './post-compact-finalize.js';

// 【補足】Read ツールがファイルを読んだときに走る JIT コンテキスト探索（条件付き skill の有効化、
// 周辺のメモリファイル探索など）をモックで無効化する。テストの関心はファイル復元だけなので、副作用を排除する。
// vi.mock はファイル先頭に巻き上げ（hoist）られ、import より先に適用される。
vi.mock('../tools/jit-context.js', () => ({
  activateConditionalSkillsForPath: vi.fn(),
  discoverJitContext: vi.fn().mockResolvedValue(undefined),
}));

let nextId = 0;
function userText(text: string): UserMessage {
  return {
    type: 'user',
    uuid: `restore-user-${++nextId}`,
    timestamp: '2026-10-29T00:00:00.000Z',
    message: { role: 'user', content: [{ type: 'text', text }] },
  };
}

// 【補足】「Read ツールでファイルを読んだ」履歴 1 組（assistant の tool_use と user の tool_result）を作る。
// text は当時の（古い）読み込み結果、range は当時の部分読み込み指定（offset/limit）。
// 復元処理がこの古い text ではなくディスクの最新内容を使うことを各テストで確かめる。
function readHistory(
  filePath: string,
  text: string,
  range: { offset?: number; limit?: number } = {},
): Message[] {
  const id = `restore-read-${++nextId}`;
  return [
    {
      type: 'assistant',
      uuid: `restore-assistant-${++nextId}`,
      timestamp: '2026-10-29T00:00:00.000Z',
      message: {
        type: 'message',
        role: 'assistant',
        id,
        model: 'test-model',
        stop_reason: 'tool_use',
        stop_sequence: null,
        container: null,
        context_management: null,
        usage: cloneUsage(),
        content: [
          {
            type: 'tool_use',
            id,
            name: READ_FILE_TOOL_NAME,
            input: { file_path: filePath, ...range },
          },
        ],
      },
    },
    {
      ...userText(''),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id, content: text }],
      },
    },
  ];
}

// 【補足】finalizePostCompact が参照する最小限の Config。プラン無し・skill 無し・plan モードでない状態。
const config = {
  getApprovedPlanPath: () => null,
  getSkillManager: () => undefined,
  isPlanMode: () => false,
} as unknown as Config;

describe('post-compact current file restoration', () => {
  const directories: string[] = [];
  // 【補足】各テスト後にスパイ（vi.spyOn）を元に戻し、作った一時ディレクトリを並列に削除する。
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      directories
        .splice(0)
        .map((directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  // 【補足】テストごとに新しい一時ディレクトリ・添付コンテキスト（ctx）・Read ツール用の設定を用意する。
  // ctx.fileReadState は「どのファイルをいつ・どこまで読んだか」の記録で、Read ツールの重複読み込み判定等に使われる。
  // initializeShellSession は Read ツールが内部で使うシェル／作業ディレクトリ情報の初期化。
  async function setup() {
    const directory = await mkdtemp(join(tmpdir(), 'post-compact-reread-'));
    directories.push(directory);
    const ctx = createAttachmentContext(directory);
    const readConfig = {
      ...config,
      getTargetDir: () => directory,
      getModel: () => 'test-model',
      isAutoMemoryEnabled: () => false,
      fileReadState: ctx.fileReadState,
    } as unknown as Config;
    initializeShellSession(readConfig, directory);
    return { directory, ctx, config: readConfig };
  }

  // 【補足】finalizePostCompact の結果から「復元ファイル」添付（post_compact_restored_files）を取り出し、
  // restoreAttachment でメソッド付きのオブジェクトに復元して返す。無ければ undefined。
  // `Awaited<ReturnType<typeof f>>` は「非同期関数 f が最終的に返す値の型」を表す型演算。
  function restoredFiles(
    result: Awaited<ReturnType<typeof finalizePostCompact>>,
  ) {
    const message = result.attachmentMessages.find(
      (message) => message.attachment.type === 'post_compact_restored_files',
    );
    return message
      ? (restoreAttachment(
          message.attachment,
        ) as PostCompactRestoredFilesAttachment)
      : undefined;
  }

  // 【補足】基本ケース。履歴の古い内容 'OLD' ではなく、ディスク上の最新内容が復元され、次のことを確認する:
  // 1. 読み込み状態のタイムスタンプがファイルの更新時刻（mtime）になっている
  // 2. 復元処理自体は ctx.fileReadState を書き換えない（登録は registerRestoredFileReads で別途行う）
  // 3. モデルへは「Read ツールを呼んだ」「その結果（行番号付き）」の 2 つの system-reminder として提示される
  // 4. 登録後は「全体を読んだ（isPartialView: false）・内容がモデルのコンテキストにある」状態になる
  it('restores current disk text with Read wording and the user/system-reminder envelope', async () => {
    const { directory, ctx, config } = await setup();
    const filePath = join(directory, 'current.txt');
    await writeFile(filePath, 'OLD\n');
    const history = readHistory(filePath, 'OLD\n');
    ctx.readFileState.set(filePath, {
      content: 'OLD\n',
      timestamp: 1,
      offset: undefined,
      limit: undefined,
    });
    await writeFile(filePath, 'NEW\nsecond line\n');
    const attachment = restoredFiles(
      await finalizePostCompact({
        workingHistory: history,
        newHistory: [userText('summary')],
        targetDir: directory,
        ctx,
        config,
      }),
    )!;

    expect(attachment.files[0].content).toBe('NEW\nsecond line\n');
    expect(attachment.files[0].readState?.timestamp).toBe(
      Math.floor((await stat(filePath)).mtimeMs),
    );
    expect(ctx.fileReadState.has(filePath)).toBe(false);
    expect(attachment.toUserMessages()).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text:
              '<system-reminder>\n' +
              `Called the Read tool with the following input: ${JSON.stringify({ file_path: filePath })}` +
              '\n</system-reminder>',
          },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text:
              '<system-reminder>\n' +
              'Result of calling the Read tool:\n1\tNEW\n2\tsecond line\n3\t' +
              '\n</system-reminder>',
          },
        ],
      },
    ]);
    registerRestoredFileReads(ctx.fileReadState, attachment.files);
    expect(ctx.fileReadState.get(filePath)).toMatchObject({
      content: 'NEW\nsecond line\n',
      isPartialView: false,
      contentNotInModelContext: false,
    });
  });

  // 【補足】当時は一部（offset/limit 指定）しか読んでいなくても、復元時はファイル全体を読み直す。
  // 古い範囲を使い回すと、圧縮後のモデルが部分的な内容しか知らない状態になるため。
  it('rereads the whole file instead of reusing an old partial range', async () => {
    const { directory, ctx, config } = await setup();
    const filePath = join(directory, 'range.txt');
    await writeFile(filePath, 'first\nsecond\nthird');
    const attachment = restoredFiles(
      await finalizePostCompact({
        workingHistory: readHistory(filePath, 'old partial line', {
          offset: 2,
          limit: 1,
        }),
        newHistory: [userText('summary')],
        targetDir: directory,
        ctx,
        config,
      }),
    )!;
    expect(attachment.files[0]).toMatchObject({
      content: 'first\nsecond\nthird',
      truncated: false,
      readState: { offset: 1, limit: undefined, isPartialView: false },
    });
  });

  // 【補足】権限ルールで Read が拒否されたファイル、バイナリ（.dat）、存在しないファイルは復元しない。
  // 履歴上の古い結果 'OLD' で代用することもしない（権限の迂回や古い情報の注入を防ぐ）。
  it('skips missing, non-text and denied files without falling back to old results', async () => {
    const { directory, ctx, config } = await setup();
    const valid = join(directory, 'valid.txt');
    const denied = join(directory, 'denied.txt');
    const binary = join(directory, 'binary.dat');
    const missing = join(directory, 'missing.txt');
    await writeFile(valid, 'CURRENT');
    await writeFile(denied, 'must not be restored');
    await writeFile(binary, Buffer.from([0, 1, 2, 0, 3]));
    ctx.permissionPaths = {
      rules: { allow: {}, deny: { session: ['Read(denied.txt)'] }, ask: {} },
      additionalDirectories: [],
    };
    const attachment = restoredFiles(
      await finalizePostCompact({
        workingHistory: [valid, denied, binary, missing].flatMap((filePath) =>
          readHistory(filePath, 'OLD'),
        ),
        newHistory: [userText('summary')],
        targetDir: directory,
        ctx,
        config,
      }),
    )!;
    expect(
      attachment.files.map((file) => [file.filePath, file.content]),
    ).toEqual([[valid, 'CURRENT']]);
  });

  // 【補足】圧縮後の履歴に元の Read のやり取りがそのまま残っていれば、そのファイルは復元対象外（重複注入を避ける）。
  it('keeps the exclusion for files covered by retained original messages', async () => {
    const { directory, ctx, config } = await setup();
    const filePath = join(directory, 'retained.txt');
    await writeFile(filePath, 'NEW');
    const history = readHistory(filePath, 'OLD');
    const result = await finalizePostCompact({
      workingHistory: history,
      newHistory: [userText('summary'), ...history],
      targetDir: directory,
      ctx,
      config,
    });
    expect(restoredFiles(result)).toBeUndefined();
  });

  // 【補足】最新内容がトークン予算を超える場合は本文を入れず、「要約前に読んだが大きすぎるので必要なら Read して」
  // という参照のみの注記にする。読み込み状態（readState）も付けず、fileReadState にも登録されない。
  it('restores only the CC file reference when fresh content exceeds the token budget', async () => {
    const { directory, ctx, config } = await setup();
    const filePath = join(directory, 'large.txt');
    await writeFile(filePath, 'CURRENT\n' + 'x'.repeat(100_000));
    const attachment = restoredFiles(
      await finalizePostCompact({
        workingHistory: readHistory(filePath, 'old small file'),
        newHistory: [userText('summary')],
        targetDir: directory,
        ctx,
        config,
      }),
    )!;
    expect(attachment.files[0]).toMatchObject({
      referenceOnly: true,
      content: '',
    });
    expect(attachment.files[0].readState).toBeUndefined();
    expect(attachment.toUserMessages()[0].content).toEqual([
      {
        type: 'text',
        text:
          '<system-reminder>\n' +
          `Note: ${filePath} was read before the last conversation was summarized, but the contents are too large to include. Use Read tool if you need to access it.` +
          '\n</system-reminder>',
      },
    ]);
    registerRestoredFileReads(ctx.fileReadState, attachment.files);
    expect(ctx.fileReadState.has(filePath)).toBe(false);
  });

  // 【補足】Read ツール自体のバイト数上限を超えるファイルも、エラーにせず参照のみの注記として残す。
  it('keeps a file reference when the current file exceeds the reader byte limit', async () => {
    const { directory, ctx, config } = await setup();
    const filePath = join(directory, 'oversized.txt');
    await writeFile(filePath, 'x'.repeat(300_000));
    const attachment = restoredFiles(
      await finalizePostCompact({
        workingHistory: readHistory(filePath, 'old small file'),
        newHistory: [userText('summary')],
        targetDir: directory,
        ctx,
        config,
      }),
    )!;
    expect(attachment.files[0]).toMatchObject({
      referenceOnly: true,
      content: '',
    });
    expect(attachment.files[0].readState).toBeUndefined();
    expect(JSON.stringify(attachment.toUserMessages())).toContain(
      'was read before the last conversation was summarized, but the contents are too large to include.',
    );
  });

  // 【補足】ファイルが空になっていれば、通常の Read と同じ「存在するが中身が空」という警告文を提示する。
  it('uses the CC empty-file warning for an empty current file', async () => {
    const { directory, ctx, config } = await setup();
    const filePath = join(directory, 'empty.txt');
    await writeFile(filePath, '');
    const attachment = restoredFiles(
      await finalizePostCompact({
        workingHistory: readHistory(filePath, 'old non-empty text'),
        newHistory: [userText('summary')],
        targetDir: directory,
        ctx,
        config,
      }),
    )!;
    expect(attachment.files[0].content).toBe('');
    expect(JSON.stringify(attachment.toUserMessages())).toContain(
      'Warning: the file exists but the contents are empty.',
    );
  });

  // 【補足】既に履歴に含まれているファイルの検出が、新しい文言（"Called the Read tool with the following input: {JSON}"）と
  // 古い文言（"Path: ..."）の両方に対応し、JSON が壊れている行は無視することを確認する。
  it('recognizes preserved files in both the new Read wording and older Path reminders', () => {
    expect(
      collectPreservedReadFilePathsFromHistory(
        [
          userText(
            'Called the Read tool with the following input: {"file_path":"src/new.ts"}\n' +
              'Result of calling the Read tool:\n1\tnew\nPath: /project/old.ts\n' +
              'Called the Read tool with the following input: invalid JSON',
          ),
        ],
        '/project',
      ),
    ).toEqual(new Set(['/project/src/new.ts', '/project/old.ts']));
  });

  // 【補足】プランファイル、読み込み済みのメモリファイル（AGENTS.md、ルール、自動メモリの索引 MEMORY.md、SDK 提供のメモリ）は
  // 専用の復元経路があるので、通常のファイル復元候補から先に除外し、その後で最新 5 件を選ぶことを確認する。
  // 結果は通常ファイル 6 件のうち新しい 5 件（file-5〜file-1）。除外を後にすると枠が無駄に消費される。
  it('excludes dedicated plan and loaded memory recovery paths before taking five recent files', async () => {
    const { directory, ctx, config } = await setup();
    const ordinary = Array.from({ length: 6 }, (_, index) =>
      join(directory, `file-${index}.txt`),
    );
    const plan = join(directory, 'plan.md');
    const memory = join(directory, 'AGENTS.md');
    const rule = join(directory, 'rule.md');
    const autoMemory = join(directory, 'MEMORY.md');
    const sdk = join(directory, 'sdk.md');
    const all = [...ordinary, plan, memory, rule, autoMemory, sdk];
    await Promise.all(all.map((file) => writeFile(file, 'CURRENT')));
    ctx.loadedNestedMemoryPaths.add(memory);
    const memoryContextManager = {
      getLoadedPaths: () => new Set([rule]),
      getAutoMemoryIndexFileStates: () => [{ indexPath: autoMemory }],
    } as unknown as NonNullable<
      import('../attachments/types.js').AttachmentExternalContext['memoryContextManager']
    >;
    const attachment = restoredFiles(
      await finalizePostCompact({
        workingHistory: all.flatMap((file) => readHistory(file, 'OLD')),
        newHistory: [userText('summary')],
        targetDir: directory,
        ctx,
        externalContext: {
          memoryContextManager,
          sdkMemoryFileStates: [
            { filePath: sdk, content: 'CURRENT', timestamp: 1 },
          ],
        },
        config: { ...config, getApprovedPlanPath: () => plan } as Config,
      }),
    )!;
    expect(attachment.files.map((file) => file.filePath)).toEqual(
      ordinary.slice(1).reverse(),
    );
  });

  // 【補足】復元時の Read は検証済みの入力 { file_path } だけで（古い offset/limit を付けずに）build される。
  // 2005 行のファイルでも復元では全体（2005 行）を読み、「既定の 2000 行制限」の注記は付かない。
  // 一方、その後の通常の Read 呼び出しは従来どおり 2000 行で区切られ注記も付く
  // ＝復元用の特別な制限が通常の動作に漏れていないことを確認する。
  // vi.spyOn は本物の実装を動かしたまま呼び出しを記録するスパイ。
  it('uses validated Read input and whole-file recovery without changing ordinary Read pagination', async () => {
    const { directory, ctx, config } = await setup();
    const filePath = join(directory, 'paged.txt');
    await writeFile(
      filePath,
      Array.from({ length: 2005 }, () => 'x').join('\n'),
    );
    const build = vi.spyOn(ReadFileTool.prototype, 'build');
    const attachment = restoredFiles(
      await finalizePostCompact({
        workingHistory: readHistory(filePath, 'old partial', {
          offset: 4,
          limit: 1,
        }),
        newHistory: [userText('summary')],
        targetDir: directory,
        ctx,
        config,
      }),
    )!;
    expect(build).toHaveBeenCalledWith({ file_path: filePath });
    const file = attachment.files[0];
    expect(file.readResult).toMatchObject({
      type: 'text',
      file: { numLines: 2005, startLine: 1, totalLines: 2005 },
    });
    expect(file.readState).toMatchObject({
      offset: 1,
      limit: undefined,
      isPartialView: false,
    });
    expect(file.formattedContent).toContain(
      addLineNumbers({ content: file.content, startLine: 1 }),
    );
    expect(file.formattedContent).not.toContain(
      'using the default 2000-line limit',
    );
    expect(attachment.toUserMessages()).toHaveLength(2);
    expect(JSON.stringify(attachment.toUserMessages()[1])).not.toContain(
      'using the default 2000-line limit',
    );
    expect(ctx.fileReadState.has(filePath)).toBe(false);
    registerRestoredFileReads(ctx.fileReadState, attachment.files);
    expect(ctx.fileReadState.get(filePath)?.isPartialView).toBe(false);
    const ordinary = await new ReadFileTool(config).build({
      file_path: filePath,
    }).executeWithContext!({
      signal: new AbortController().signal,
      fileReadState: ctx.fileReadState,
    });
    expect(ordinary.toolUseResult).toMatchObject({
      type: 'text',
      file: { numLines: 2000, totalLines: 2005 },
    });
    expect(ordinary.llmContent).toContain('using the default 2000-line limit');
  });

  // 【補足】復元の 1 ファイル 5,000 トークン上限を 3 パターンで確認する（$label はテスト名に埋め込まれる）:
  // - ASCII 24,000 文字（約 6,000 トークン）→ 超過して参照のみ
  // - 中国語 5,001 文字（5,001 トークン）→ 超過して参照のみ
  // - 中国語 4,999 文字 + 'abcd'（1 トークン）= ちょうど 5,000 → 本文ごと復元
  // さらに、どの場合も直後の通常の Read はエラーにならず全文を返す（復元の予算が通常の Read 予算を減らさない）。
  it.each([
    { label: 'ASCII over budget', content: 'x'.repeat(24_000), fits: false },
    { label: 'Chinese over budget', content: '中'.repeat(5_001), fits: false },
    { label: 'mixed exact fit', content: '中'.repeat(4_999) + 'abcd', fits: true },
  ])(
    'applies the 5000-token restore limit to $label without reducing a subsequent ordinary Read budget',
    async ({ content, fits }) => {
      const { directory, ctx, config } = await setup();
      const filePath = join(directory, 'over-restore-budget.txt');
      await writeFile(filePath, content);
      const attachment = restoredFiles(
        await finalizePostCompact({
          workingHistory: readHistory(filePath, 'OLD'),
          newHistory: [userText('summary')],
          targetDir: directory,
          ctx,
          config,
        }),
      )!;
      expect(attachment.files[0].content).toBe(fits ? content : '');
      expect(Boolean(attachment.files[0].referenceOnly)).toBe(!fits);
      const ordinary = await new ReadFileTool(config).build({
        file_path: filePath,
      }).executeWithContext!({
        signal: new AbortController().signal,
        fileReadState: ctx.fileReadState,
      });
      expect(ordinary.error).toBeUndefined();
      expect(ordinary.toolUseResult).toMatchObject({
        type: 'text',
        file: { content },
      });
    },
  );

  // 【補足】selectFilesWithinBudget（restore-generators.ts）の合計予算 50,000 トークンの判定を検証する。
  it('budgets serialized attachment payloads and continues after an oversized candidate', () => {
    const tooLarge = {
      filePath: '/large.txt',
      content: '\n'.repeat(100000),
      formattedContent: 'tiny output',
      truncated: false,
    };
    const later = {
      filePath: '/small.txt',
      content: 'fits',
      formattedContent: 'x'.repeat(250000),
      truncated: false,
    };
    // Escaping newlines in JSON makes the first payload exceed 50k tokens.
    // The rendered text is deliberately different: budgeting must use payloads.
    //
    // 日本語
    // JSON にすると改行がエスケープ（\n の 2 文字）されるため、1 件目のペイロードは 5 万トークンを超える。
    // 表示用テキスト（formattedContent）はわざと異なる値にしてある: 予算計算は表示テキストではなく
    // 実際に保存・送信されるペイロードで行わなければならない。
    // 【補足】予算超過の候補はスキップし、後続の候補（later）の選択は続けることも確認している。
    expect(selectFilesWithinBudget([tooLarge, later])).toEqual([later]);
  });

  // 【補足】日本語・中国語混在の大きな候補 2 件と小さな候補 1 件で、累積予算により 2 件目だけが落ちることを確認する。
  // 即時復元（selectFilesWithinBudget）と、後で添付として出す遅延復元（drainPostCompactRestoreAttachments）で
  // 同じ結果になり、遅延復元後は候補リストが消費済み（null）になることも確認する。
  it('charges mixed-language files against the same cumulative budget for immediate and deferred recovery', () => {
    const candidates = ['甲', '乙', 'ok'].map((name, index) => ({
      filePath: '/' + name,
      content: index < 2 ? '中abc'.repeat(15_000) : 'fits',
      truncated: false,
    }));
    const expected = [candidates[0], candidates[2]];
    expect(selectFilesWithinBudget(candidates)).toEqual(expected);
    const ctx = createAttachmentContext('/workspace');
    ctx.postCompactCandidates = candidates;
    expect(drainPostCompactRestoreAttachments(ctx)[0].files).toEqual(expected);
    expect(ctx.postCompactCandidates).toBeNull();
  });

  // 【補足】指定したセルを持つ Jupyter ノートブック（.ipynb、JSON 形式）を一時ディレクトリに書き出すヘルパー。
  async function writeNotebook(directory: string, cells: unknown[]) {
    const filePath = join(directory, 'example.ipynb');
    await writeFile(
      filePath,
      JSON.stringify({
        cells,
        metadata: { language_info: { name: 'python' } },
        nbformat: 4,
        nbformat_minor: 5,
      }),
    );
    return filePath;
  }

  // 【補足】空・1 セル・複数セルのノートブックを復元し、次を確認する:
  // 1. 読み込み結果の種類が 'notebook' で、全体を読んだ状態になる
  // 2. 復元されたパーツ（formattedParts）が通常の Read ツールの出力と完全に同じ（canonical）
  // 3. トランスクリプトに保存（JSON 化）→ 再読み込み（replay）しても同じメッセージになり、読み込み状態も再登録できる
  //    （セッション再開時にも同じコンテキストを再現するため）
  it.each([
    ['empty', []],
    [
      'single cell',
      [{ cell_type: 'markdown', id: 'intro', source: ['hello'], metadata: {} }],
    ],
    [
      'multiple cells',
      [
        { cell_type: 'markdown', id: 'intro', source: ['hello'], metadata: {} },
        {
          cell_type: 'code',
          id: 'code',
          source: ['print(42)'],
          metadata: {},
          execution_count: 1,
          outputs: [{ output_type: 'stream', name: 'stdout', text: ['42\n'] }],
        },
      ],
    ],
  ])(
    'restores a %s notebook with canonical Read output and survives transcript replay',
    async (_name, cells) => {
      const { directory, ctx, config } = await setup();
      const filePath = await writeNotebook(directory, cells as unknown[]);
      const attachment = restoredFiles(
        await finalizePostCompact({
          workingHistory: readHistory(filePath, 'OLD'),
          newHistory: [userText('summary')],
          targetDir: directory,
          ctx,
          config,
        }),
      )!;
      expect(attachment.files).toHaveLength(1);
      const file = attachment.files[0];
      expect(file.readResult?.type).toBe('notebook');
      expect(file.readState).toMatchObject({
        isPartialView: false,
        contentNotInModelContext: false,
      });
      expect(ctx.fileReadState.has(filePath)).toBe(false);
      const ordinary = await new ReadFileTool(config).build({
        file_path: filePath,
      }).executeWithContext!({
        signal: new AbortController().signal,
        fileReadState: ctx.fileReadState,
      });
      expect(ordinary.error).toBeUndefined();
      const canonical =
        cells.length === 0 ? [] : partListUnionToContent(ordinary.llmContent);
      expect(file.formattedParts).toEqual(
        typeof canonical === 'string'
          ? [{ type: 'text', text: canonical }]
          : canonical,
      );
      expect(attachment.toUserMessages()).toEqual([
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `<system-reminder>\nCalled the Read tool with the following input: ${JSON.stringify({ file_path: filePath })}\n</system-reminder>`,
            },
          ],
        },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `<system-reminder>\nResult of calling the Read tool:\n${JSON.stringify(file.formattedParts)}\n</system-reminder>`,
            },
          ],
        },
      ]);
      const replayed = restoreAttachment(
        JSON.parse(JSON.stringify(attachment.toTranscript())),
      ) as PostCompactRestoredFilesAttachment;
      expect(replayed.toUserMessages()).toEqual(attachment.toUserMessages());
      ctx.fileReadState.clear();
      registerRestoredFileReads(ctx.fileReadState, replayed.files);
      expect(ctx.fileReadState.get(filePath)).toMatchObject({
        isPartialView: false,
        contentNotInModelContext: false,
      });
    },
  );

  // 【補足】ノートブックの出力に含まれる画像（PNG）は、base64 を JSON テキストとして埋め込むのではなく
  // 画像ブロックとして提示する。テキストに埋め込むと大量のトークンを無駄に消費し、モデルも画像として認識できない。
  it('preserves notebook output images as image blocks rather than JSON text', async () => {
    const { directory, ctx, config } = await setup();
    const image =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j6XcAAAAASUVORK5CYII=';
    const filePath = await writeNotebook(directory, [
      {
        cell_type: 'code',
        id: 'image-cell',
        source: ['display(image)'],
        metadata: {},
        execution_count: 1,
        outputs: [
          {
            output_type: 'display_data',
            data: { 'image/png': image, 'text/plain': ['a plot'] },
            metadata: {},
          },
        ],
      },
    ]);
    const attachment = restoredFiles(
      await finalizePostCompact({
        workingHistory: readHistory(filePath, 'OLD'),
        newHistory: [userText('summary')],
        targetDir: directory,
        ctx,
        config,
      }),
    )!;
    const messages = attachment.toUserMessages();
    expect(messages).toHaveLength(2);
    expect(messages[1].content).toContainEqual({
      type: 'image',
      source: { type: 'base64', mediaType: 'image/png', data: image },
    });
    const imageResult = messages[1].content;
    if (!Array.isArray(imageResult)) throw new Error('Expected notebook blocks');
    expect(
      imageResult
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join(''),
    ).not.toContain(image);
    const replayed = restoreAttachment(
      JSON.parse(JSON.stringify(attachment.toTranscript())),
    ) as PostCompactRestoredFilesAttachment;
    expect(replayed.toUserMessages()).toEqual(messages);
  });

  // 【補足】トークン上限超過（24,000 文字）とバイト上限超過（300,000 文字）のノートブックは参照のみになる。
  // トークン超過のケースでは、通常の Read は問題なく読めること（復元の制限が漏れていないこと）も確認する。
  it.each([
    ['tokens', 24000],
    ['bytes', 300000],
  ])(
    'keeps a reference for a notebook exceeding the %s limit',
    async (_limit, size) => {
      const { directory, ctx, config } = await setup();
      const filePath = await writeNotebook(directory, [
        {
          cell_type: 'markdown',
          id: 'large',
          source: ['x'.repeat(size as number)],
          metadata: {},
        },
      ]);
      const attachment = restoredFiles(
        await finalizePostCompact({
          workingHistory: readHistory(filePath, 'OLD'),
          newHistory: [userText('summary')],
          targetDir: directory,
          ctx,
          config,
        }),
      )!;
      expect(attachment.files[0]).toMatchObject({
        referenceOnly: true,
        content: '',
      });
      expect(attachment.files[0].readState).toBeUndefined();
      expect(ctx.fileReadState.has(filePath)).toBe(false);
      if (size === 24000) {
        const ordinary = await new ReadFileTool(config).build({
          file_path: filePath,
        }).executeWithContext!({
          signal: new AbortController().signal,
          fileReadState: ctx.fileReadState,
        });
        expect(ordinary.error).toBeUndefined();
        expect(ordinary.toolUseResult).toMatchObject({ type: 'notebook' });
      }
    },
  );

  // 【補足】拡張子が .txt でも中身に NUL バイトがある場合、通常の Read と同じ警告（"NUL bytes"）付きで復元し、
  // 参照のみにはしない（通常の Read と同じ見え方を保つ）。
  it('keeps non-text bytes and their normal Read warning under a text extension', async () => {
    const { directory, ctx, config } = await setup();
    const filePath = join(directory, 'binary-content.txt');
    await writeFile(filePath, Buffer.from([0, 1, 2, 0, 3]));
    const attachment = restoredFiles(
      await finalizePostCompact({
        workingHistory: readHistory(filePath, 'OLD'),
        newHistory: [userText('summary')],
        targetDir: directory,
        ctx,
        config,
      }),
    )!;
    expect(attachment.files[0].content).toBe('\0\x01\x02\0\x03');
    expect(attachment.files[0].formattedContent).toContain('NUL bytes');
    expect(attachment.files[0].referenceOnly).not.toBe(true);
  });

  // 【補足】同じ Read ツールの invocation（build の戻り値）を使い回した場合でも、
  // 1. 復元用の制限（maxTokens: 5000, wholeFile: true）で実行すると大きすぎて file_too_large エラーになるが、
  // 2. その後の通常実行 execute() と、
  // 3. 制限を渡さない executeWithContext() は、
  // いずれも通常どおり 2000 行で読める＝前回の制限が invocation に残らないことを確認する。
  it('resets recovery limits for both ordinary execution entrypoints even when reusing an invocation', async () => {
    const { directory, ctx, config } = await setup();
    const filePath = join(directory, 'normal-read.txt');
    await writeFile(filePath, 'long text\n'.repeat(2005));
    const invocation = new ReadFileTool(config).build({ file_path: filePath });
    const signal = new AbortController().signal;
    const recovery = await invocation.executeWithContext!({
      signal,
      fileReadState: ctx.fileReadState,
      fileReadingLimits: { maxTokens: 5000, wholeFile: true },
    });
    expect(recovery.error?.type).toBe('file_too_large');
    const ordinary = await invocation.execute(signal);
    expect(ordinary.error).toBeUndefined();
    expect(ordinary.toolUseResult).toMatchObject({
      type: 'text',
      file: { numLines: 2000 },
    });
    const ordinaryWithContext = await invocation.executeWithContext!({
      signal,
      fileReadState: ctx.fileReadState,
      dedupUnchangedReads: false,
    });
    expect(ordinaryWithContext.error).toBeUndefined();
    expect(ordinaryWithContext.toolUseResult).toMatchObject({
      type: 'text',
      file: { numLines: 2000 },
    });
  });
});
