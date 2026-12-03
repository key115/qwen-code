/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: generators/file-generators.ts（ファイル関連の添付ジェネレーター）のテスト。
// ユーザー入力中の `@パス` 指定（at-mention）を解析し、ファイル内容を添付としてモデルに渡す処理と、
// 以前読んだファイルが外部で変更されたことを検知して差分を伝える処理（getChangedFiles）を検証する。
// 主な観点:
//   - @メンションの構文解析（絶対/相対パス・引用符・行範囲 #L・メールアドレス等の除外・~ の展開）
//   - ファイル種別ごとの添付（テキスト/画像/壊れた画像/PDF/ディレクトリ）とサイズ・トークン上限
//   - 読み取り状態キャッシュ（全体を読んだか一部だけか）の正しい記録と、重複読み込みの抑止
//   - 変更検知で注入するスニペットのサイズ上限（ファイル単位・合計の予算）と、モデルへの切り詰め通知
// ファイルは一時ディレクトリ上の実ファイルを使い、PDF 処理（外部コマンド pdftoppm に依存）だけをモックしている。
import {
  createToolFileStateCache,
  isFullFileRead,
} from '../utils/fileStateCache.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  parseAtMentionedPaths,
  processAtMentionedFiles,
  generateFileAttachment,
  getChangedFiles,
} from './generators/file-generators.js';
import {
  createFileStateCacheWithSizeLimit,
  READ_FILE_STATE_CACHE_SIZE,
} from '../utils/fileStateCache.js';
import {
  MAX_OUTPUT_SIZE,
  DEFAULT_MAX_LINES_TEXT_FILE,
  IMAGE_TARGET_RAW_SIZE,
  MAX_READ_TOKENS,
} from '../utils/constants.js';
import { readTextFileWithLimits } from '../tools/read-file.js';
import { createAttachmentMessage } from './factory.js';
import { normalizeAttachmentsForAPI } from './normalize.js';
import {
  CHANGED_FILE_SNIPPET_MAX_BYTES,
  CHANGED_FILES_TOTAL_MAX_BYTES,
} from './changed-file-limits.js';
import { extractPDFPages, getPDFPageCount } from '../utils/pdf.js';
import type { AttachmentToolUseContext } from './types.js';
import { createJpegBuffer, createPngBuffer } from '../test-utils/index.js';

// 【補足】PDF ユーティリティをモックする。既定ではページ数不明（null）・ページ画像の抽出失敗を返し、
// テスト環境に pdftoppm などの外部ツールが無くても動くようにする。個別のテストで戻り値を上書きする。
vi.mock('../utils/pdf.js', () => ({
  getPDFPageCount: vi.fn().mockResolvedValue(null),
  extractPDFPages: vi.fn().mockResolvedValue({
    success: false,
    error: {
      reason: 'unavailable',
      message: 'pdftoppm unavailable',
    },
  }),
}));

// 【補足】添付ジェネレーターに渡すツール実行文脈（AttachmentToolUseContext）の最小構成を作る。
// 2 種類の「読み取り状態」キャッシュを持つ点が重要:
//   - fileReadState: ツール用のファイル状態（全体を読んだか、一部だけか＝isPartialView などを記録）
//   - readFileState: サイズ上限付きのキャッシュ。読んだ内容とタイムスタンプを保持し、変更検知の基準（baseline）になる
// 残りの Set/Map は、スキル・MCP・エージェント等の「告知済み」状態で、このテストでは空のままで良い。
function createCtx(cwd: string): AttachmentToolUseContext {
  return {
    fileReadState: createToolFileStateCache(),
    readFileState: createFileStateCacheWithSizeLimit(
      READ_FILE_STATE_CACHE_SIZE,
    ),
    cwd,
    loadedNestedMemoryPaths: new Set(),
    sentSkillNames: new Map(),
    pendingHookOutputs: [],
    pendingHookAttachments: [],
    postCompactCandidates: null,
    announcedMcpInstructionServers: new Set(),
    announcedLazyMcpTools: new Set(),
    announcedAgentTypes: new Set(),
    seenSessionStartHookOutputs: new Set(),
  };
}

// ── parseAtMentionedPaths ──────────────────────────────────────────────────
// 【補足】parseAtMentionedPaths(): 入力文字列から `@パス` を抜き出し、cwd 基準の絶対パスへ解決する関数のテスト。
// ファイルの存在確認はしない（純粋な文字列解析）ので、実在しないパスで検証できる。

describe('parseAtMentionedPaths()', () => {
  const cwd = '/home/user/project';

  // 【補足】`@/...` の絶対パスはそのまま返る。
  it('parses absolute @path', () => {
    const paths = parseAtMentionedPaths('look at @/src/main.ts please', cwd);
    expect(paths).toEqual(['/src/main.ts']);
  });

  // 【補足】`@./...` の相対パスは cwd を基準に解決される。
  it('parses relative @./path', () => {
    const paths = parseAtMentionedPaths('check @./utils.ts', cwd);
    expect(paths).toEqual([`${cwd}/utils.ts`]);
  });

  // 【補足】空白を含むパスは `@"..."` のように引用符で囲んで指定できる。
  it('parses quoted @"path with spaces"', () => {
    const paths = parseAtMentionedPaths('@"my file.ts"', cwd);
    expect(paths).toHaveLength(1);
    expect(paths[0]).toContain('my file.ts');
  });

  it('returns [] when no @mentions', () => {
    const paths = parseAtMentionedPaths('fix the bug please', cwd);
    expect(paths).toEqual([]);
  });

  it('deduplicates multiple @mentions of same file', () => {
    // The function itself doesn't deduplicate — processAtMentionedFiles does
    // （日本語訳）この関数自体は重複を除去しない — 除去するのは processAtMentionedFiles の方
    const paths = parseAtMentionedPaths('@/src/a.ts and @/src/a.ts again', cwd);
    expect(paths).toEqual(['/src/a.ts', '/src/a.ts']);
  });

  it('parses multiple different @mentions', () => {
    const paths = parseAtMentionedPaths('@/src/a.ts and @./b.ts', cwd);
    expect(paths).toHaveLength(2);
    expect(paths[0]).toBe('/src/a.ts');
    expect(paths[1]).toBe(`${cwd}/b.ts`);
  });

  // 【補足】`./` を付けない拡張子付きのファイル名も、cwd 基準のパスとして解釈される。
  it('parses bare filename with extension like @tsconfig.json', () => {
    const paths = parseAtMentionedPaths('check @tsconfig.json please', cwd);
    expect(paths).toEqual([`${cwd}/tsconfig.json`]);
  });

  it('parses bare filename with path like @src/index.ts', () => {
    const paths = parseAtMentionedPaths('look at @src/index.ts', cwd);
    expect(paths).toEqual([`${cwd}/src/index.ts`]);
  });

  // 【補足】拡張子の無い名前（Data, README）やディレクトリ名（src）も、そのままの名前のパスとして受け付ける。
  it('accepts bare exact names', () => {
    expect(parseAtMentionedPaths('@Data @README @src', cwd)).toEqual([
      `${cwd}/Data`,
      `${cwd}/README`,
      `${cwd}/src`,
    ]);
  });

  // 【補足】次の 3 つは @メンションとして扱わないことを検証する:
  //   - メールアドレス（user@example.com）
  //   - 単語の途中にある @（x@src/a.ts）
  //   - バックスラッシュでエスケープされた @（\@src/a.ts）
  // String.raw はバックスラッシュをエスケープ文字として解釈せず、そのまま文字列にするタグ付きテンプレート。
  it('ignores emails, embedded mentions and escaped mentions', () => {
    expect(
      parseAtMentionedPaths(
        String.raw`user@example.com x@src/a.ts \@src/a.ts`,
        cwd,
      ),
    ).toEqual([]);
  });

  // 【補足】行範囲（#L2-4 / #L1）や直後の句読点（「,」や全角の「。」）があっても、パス部分だけを正しく取り出すことを検証する。
  // #L0（0 行目は存在しない）や #L4-2（開始 > 終了）のような不正な範囲指定は、メンションごと無視される。
  it('parses ranges and punctuation without changing the path', () => {
    expect(
      parseAtMentionedPaths('查看。@src/a.ts#L2-4, @"my file.ts#L1"', cwd),
    ).toEqual([`${cwd}/src/a.ts`, `${cwd}/my file.ts`]);
    expect(parseAtMentionedPaths('@a.ts#L0 @a.ts#L4-2', cwd)).toEqual([]);
  });

  // 【補足】`@~` と `@~/...` はホームディレクトリに展開し（`..` も正規化される）、
  // `@~other/...`（他ユーザーのホーム指定）は展開せず、cwd 配下の '~other' という名前のパスとして扱う。
  it('expands home paths without expanding named users', () => {
    expect(parseAtMentionedPaths('@~ @~/src/../a.ts @~other/a.ts', cwd)).toEqual([
      path.resolve(os.homedir()),
      path.resolve(os.homedir(), 'a.ts'),
      path.resolve(cwd, '~other/a.ts'),
    ]);
  });
});

// ── generateFileAttachment ─────────────────────────────────────────────────
// 【補足】generateFileAttachment() / processAtMentionedFiles(): 実ファイルを読んで添付を作る処理のテスト。
// 各テストで一時ディレクトリを作成し、そこを cwd とする文脈で実行する。

describe('generateFileAttachment()', () => {
  let tempRootDir: string;
  let ctx: AttachmentToolUseContext;

  // 【補足】PDF ページ数のモックを既定（null）に戻し、一時ディレクトリを作る。
  // realpath() で os.tmpdir() のシンボリックリンクを解決している（macOS の /var → /private/var など）。
  // 解決しないと、添付のファイル名（実パス）と期待値のパスが一致しなくなる。
  beforeEach(async () => {
    vi.mocked(getPDFPageCount).mockReset();
    vi.mocked(getPDFPageCount).mockResolvedValue(null);

    const realTmp = await fsp.realpath(os.tmpdir());
    tempRootDir = await fsp.mkdtemp(
      path.join(realTmp, 'file-attachment-root-'),
    );
    ctx = createCtx(tempRootDir);
  });

  afterEach(async () => {
    if (fs.existsSync(tempRootDir)) {
      await fsp.rm(tempRootDir, { recursive: true, force: true });
    }
  });

  // 【補足】`@Data` のような名前は、完全一致するファイルだけに解決し、似た名前（UserData.java, DataHelper.java）
  // には解決しないことを検証する。Java のアノテーション（@Data, @Builder, @Service）を書いた文章で、
  // 無関係なファイルを勝手に添付しないため。完全一致の 'Data' ファイルを作ると添付され、
  // 同じメンションが 2 回あっても 1 件にまとめられる（重複除去）。
  it('never resolves annotations through similarly named files', async () => {
    await fsp.mkdir(path.join(tempRootDir, 'src'));
    await fsp.writeFile(
      path.join(tempRootDir, 'src', 'UserData.java'),
      'wrong',
    );
    await fsp.writeFile(
      path.join(tempRootDir, 'src', 'DataHelper.java'),
      'wrong',
    );
    expect(
      await processAtMentionedFiles('使用 @Data @Builder @Service', ctx),
    ).toEqual([]);
    await fsp.writeFile(path.join(tempRootDir, 'Data'), 'exact data');
    expect(await processAtMentionedFiles('@Data @Data', ctx)).toEqual([
      expect.objectContaining({ type: 'file', content: 'exact data' }),
    ]);
  });

  // 【補足】引用符付きのファイル名はファイル添付に、ディレクトリ名はディレクトリ添付（中身の一覧）になり、
  // それぞれ別々の添付として返ることを検証する。
  it('reads quoted filenames and bare directories as separate attachments', async () => {
    await fsp.writeFile(path.join(tempRootDir, 'a b.txt'), 'quoted content');
    await fsp.mkdir(path.join(tempRootDir, 'src'));
    await fsp.writeFile(path.join(tempRootDir, 'src', 'index.ts'), 'source');
    expect(await processAtMentionedFiles('@"a b.txt" @src', ctx)).toEqual([
      expect.objectContaining({ type: 'file', content: 'quoted content' }),
      expect.objectContaining({
        type: 'directory',
        content: expect.stringContaining('index.ts'),
      }),
    ]);
  });

  // 【補足】複数のメンションのうち、PDF の読み込みだけが例外を投げても、他のファイルの添付は失われないことを検証する。
  // mockRejectedValueOnce で、この 1 回だけ PDF ページ抽出を失敗させている。
  it('preserves other files when a PDF read throws', async () => {
    await fsp.writeFile(path.join(tempRootDir, 'first.txt'), 'first');
    await fsp.writeFile(path.join(tempRootDir, 'broken.pdf'), '%PDF');
    await fsp.writeFile(path.join(tempRootDir, 'last.txt'), 'last');
    vi.mocked(extractPDFPages).mockRejectedValueOnce(
      new Error('PDF read failed'),
    );
    expect(
      await processAtMentionedFiles('@first.txt @broken.pdf @last.txt', ctx),
    ).toEqual([
      expect.objectContaining({ type: 'file', content: 'first' }),
      expect.objectContaining({ type: 'file', content: 'last' }),
    ]);
  });

  // 【補足】登録済みのエージェント名（reviewer）と同名のファイルがあるとき、`@reviewer` はエージェントへの
  // メンションとして優先され、ファイルは添付しない。ファイルを指したい場合は `@./reviewer` と明示すれば添付される。
  it('preserves registered agent precedence and allows explicit file paths', async () => {
    await fsp.writeFile(path.join(tempRootDir, 'reviewer'), 'file content');
    const agents = new Set(['reviewer']);
    expect(await processAtMentionedFiles('@reviewer', ctx, agents)).toEqual([]);
    expect(await processAtMentionedFiles('@./reviewer', ctx, agents)).toEqual([
      expect.objectContaining({ type: 'file', content: 'file content' }),
    ]);
  });

  // 【補足】権限設定の Read 拒否ルール（Read(Data)）が、拡張子なしの名前や行範囲指定でも適用されることを検証する。
  // 拒否されたファイルは添付されず、読み取り状態キャッシュにも何も記録されない（size 0）。
  // 権限チェックを @メンション経由で迂回できると、読ませたくないファイルがモデルに渡ってしまう。
  it('honors Read deny rules for bare names and line ranges', async () => {
    await fsp.writeFile(path.join(tempRootDir, 'Data'), 'denied content');
    ctx.permissionPaths = {
      rules: { allow: {}, deny: { session: ['Read(Data)'] }, ask: {} },
      additionalDirectories: [],
    };
    expect(await processAtMentionedFiles('@Data @Data#L1', ctx)).toEqual([]);
    expect(ctx.fileReadState.size).toBe(0);
  });

  // 【補足】行範囲指定の扱いを検証する:
  //   1. 同じ範囲（#L2-3）の重複は 1 件にまとめ、別の範囲（#L4）は別の添付になる（offset/limit 付き）
  //   2. 一部だけ読んだ状態は「ファイル全体を読んだ」とはキャッシュしない（isFullFileRead が false）
  //   3. その後に範囲指定なしで読むと、ファイル全体が添付され、全体読み込みとして記録される
  // 一部の読み込みを全体と誤認すると、後で「既に読んだ」と判断して残りの内容をモデルに渡さなくなるため。
  it('reads separate line ranges and does not cache a partial read as a full file', async () => {
    const filename = path.join(tempRootDir, 'a.ts');
    await fsp.writeFile(filename, 'one\ntwo\nthree\nfour');
    const attachments = await processAtMentionedFiles(
      '@a.ts#L2-3 @a.ts#L2-3 @a.ts#L4',
      ctx,
    );
    expect(attachments).toEqual([
      expect.objectContaining({
        type: 'file',
        content: 'two\nthree',
        offset: 2,
        limit: 2,
      }),
      expect.objectContaining({
        type: 'file',
        content: 'four',
        offset: 4,
        limit: 1,
      }),
    ]);
    expect(isFullFileRead(ctx.fileReadState.get(filename)!)).toBe(false);
    expect(await processAtMentionedFiles('@a.ts', ctx)).toEqual([
      expect.objectContaining({
        type: 'file',
        content: 'one\ntwo\nthree\nfour',
      }),
    ]);
    expect(isFullFileRead(ctx.fileReadState.get(filename)!)).toBe(true);
  });

  // 【補足】通常の小さなテキストファイルは、内容と表示用の相対パス（displayPath）を持つ file 添付になる。
  it('reads a normal text file', async () => {
    const filePath = path.join(tempRootDir, 'small.txt');
    await fsp.writeFile(filePath, 'hello\nworld');

    const attachment = await generateFileAttachment(
      filePath,
      'at-mention',
      ctx,
    );

    expect(attachment).toMatchObject({
      type: 'file',
      filename: filePath,
      content: 'hello\nworld',
      displayPath: 'small.txt',
    });
  });

  // 【補足】同じファイルを 2 回メンションしたとき、
  //   - 1 回目に全体を読んでいれば（partial=false）、2 回目は内容を再送せず「既読」通知（already_read_file）にする
  //   - 1 回目の読み込みが一部だけ（isPartialView: true に書き換え）なら、2 回目も内容を含む file 添付にする
  // ことを検証する。どちらの場合も 2 回目の後は「全体を読んだ」状態になる。
  // 内容の重複送信を避けつつ、モデルがまだ全体を見ていない場合には省略しないため。
  it.each([false, true])(
    'uses a deduplication notice only for a complete baseline (partial=%s)',
    async (partial) => {
      const filePath = path.join(tempRootDir, 'dedup.txt');
      await fsp.writeFile(filePath, 'complete');
      await generateFileAttachment(filePath, 'at-mention', ctx);
      if (partial) {
        const state = ctx.fileReadState.get(filePath)!;
        ctx.fileReadState.set(filePath, { ...state, isPartialView: true });
      }
      const next = await generateFileAttachment(filePath, 'at-mention', ctx);
      expect(next?.type).toBe(partial ? 'file' : 'already_read_file');
      expect(isFullFileRead(ctx.fileReadState.get(filePath)!)).toBe(true);
    },
  );

  // 【補足】PDF 以外で Read ツールのサイズ上限（MAX_OUTPUT_SIZE）を超えるファイルは、添付しない（null）ことを検証する。
  it('skips non-PDF @mentions larger than the Read size limit', async () => {
    const filePath = path.join(tempRootDir, 'large.txt');
    await fsp.writeFile(filePath, Buffer.alloc(MAX_OUTPUT_SIZE + 1, 'a'));

    const attachment = await generateFileAttachment(
      filePath,
      'at-mention',
      ctx,
    );

    expect(attachment).toBeNull();
  });

  // 【補足】画像はテキスト用のサイズ上限を超えていても、画像用の上限（IMAGE_TARGET_RAW_SIZE）以内なら
  // 画像添付（image_file）として読み込まれ、base64 が元のバイト列と一致することを検証する。
  // テキストと画像では上限の考え方が異なるため、テキストの上限で画像を弾いてはいけない。
  it('reads @mentioned images larger than the text Read size limit', async () => {
    const filePath = path.join(tempRootDir, 'large.png');
    const imageBuffer = await createPngBuffer(900, 900);
    expect(imageBuffer.length).toBeGreaterThan(MAX_OUTPUT_SIZE);
    expect(imageBuffer.length).toBeLessThan(IMAGE_TARGET_RAW_SIZE);
    await fsp.writeFile(filePath, imageBuffer);

    const attachment = await generateFileAttachment(
      filePath,
      'at-mention',
      ctx,
    );

    // 【補足】if で型を絞り込む（ユニオン型の type フィールドで判別）と、以降 attachment は image_file 型として
    // filename や base64 にアクセスできる。Java の instanceof によるダウンキャストに近い。
    if (attachment?.type !== 'image_file') {
      throw new Error(
        `Expected image_file attachment, got ${attachment?.type}`,
      );
    }
    expect(attachment.filename).toBe(filePath);
    expect(attachment.mediaType).toMatch(/^image\//);
    expect(attachment.originalSize).toBe(imageBuffer.length);
    expect(attachment.base64).toBe(imageBuffer.toString('base64'));
  });

  // 【補足】末尾 2 バイトを削って壊した JPEG は、黙って捨てるのではなく invalid_image_file 添付として返し、
  // 理由（Invalid or unsupported image data）を伝えることを検証する。ユーザーが原因を把握できるようにするため。
  it('returns an explicit attachment when an @mentioned image is truncated', async () => {
    const filePath = path.join(tempRootDir, 'truncated.jpg');
    const completeJpeg = await createJpegBuffer(10, 10);
    await fsp.writeFile(filePath, completeJpeg.subarray(0, -2));

    const attachment = await generateFileAttachment(
      filePath,
      'at-mention',
      ctx,
    );

    expect(attachment).toMatchObject({
      type: 'invalid_image_file',
      filename: filePath,
      displayPath: 'truncated.jpg',
    });
    if (attachment?.type !== 'invalid_image_file') {
      throw new Error(`Expected invalid_image_file, got ${attachment?.type}`);
    }
    expect(attachment.reason).toContain('Invalid or unsupported image data');
  });

  // 【補足】'compact' モード（会話の圧縮後に、以前読んだファイルを再添付するとき）でサイズ上限を超えるファイルは、
  // 内容ではなくファイルへの参照（compact_file_reference）だけを返すことを検証する。
  // 必要ならモデルが Read ツールで改めて読めばよい、という扱い。
  it('returns a compact reference for compact-mode files over the Read size limit', async () => {
    const filePath = path.join(tempRootDir, 'large.log');
    await fsp.writeFile(filePath, Buffer.alloc(MAX_OUTPUT_SIZE + 1, 'a'));

    const attachment = await generateFileAttachment(filePath, 'compact', ctx);

    expect(attachment).toEqual({
      type: 'compact_file_reference',
      filename: filePath,
      displayPath: 'large.log',
    });
  });

  // 【補足】中国語の文字（1 文字が複数トークンになりやすい）を大量に含むファイルを @メンションした場合、
  // トークン上限に収まる先頭 702 行だけを添付し、truncated: true と「first 702 lines」の案内を付けることを検証する。
  // さらに:
  //   - 読み取り状態は一部だけ（isPartialView: true）として 2 つのキャッシュに記録される
  //   - #L1-1000 を指定しても、上限を超えるので添付されない（[]）
  //   - #L703-704 のように続きの範囲を指定すれば、その部分を読める
  // 「途中まで読んだ」ことと「続きの読み方」をモデルに正しく伝えるための挙動。
  it('delivers a token-limited page for a bare Chinese file mention', async () => {
    const filePath = path.join(tempRootDir, 'notes.txt');
    const lines = Array<string>(1_000).fill('中'.repeat(30));
    await fsp.writeFile(filePath, lines.join('\n'));

    const attachments = await processAtMentionedFiles('@notes.txt', ctx);
    const content = lines.slice(0, 702).join('\n');
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({
      type: 'file',
      content,
      truncated: true,
    });
    expect(JSON.stringify(attachments[0].toUserMessages())).toContain(
      'first 702 lines',
    );
    expect(ctx.readFileState.get(filePath)?.isPartialView).toBe(true);
    expect(ctx.fileReadState.get(filePath)?.isPartialView).toBe(true);
    expect(
      await processAtMentionedFiles('@notes.txt#L1-1000', ctx),
    ).toEqual([]);
    expect(await processAtMentionedFiles('@notes.txt#L703-704', ctx)).toEqual([
      expect.objectContaining({
        content: lines.slice(702, 704).join('\n'),
        offset: 703,
        limit: 2,
      }),
    ]);
  });

  // 【補足】トークン数の検証で上限を超えた場合のフォールバックとして、既定の最大行数
  // （DEFAULT_MAX_LINES_TEXT_FILE = 2000 行）までを添付し、truncated: true・一部読み込みとして記録することを検証する。
  it('falls back to the first 2000 lines when token validation overflows', async () => {
    const filePath = path.join(tempRootDir, 'dense.txt');
    const lines = Array.from(
      { length: DEFAULT_MAX_LINES_TEXT_FILE + 100 },
      (_, i) => `${String(i).padStart(4, '0')} ${'a'.repeat(43)}`,
    );
    await fsp.writeFile(filePath, lines.join('\n'));

    const attachment = await generateFileAttachment(
      filePath,
      'at-mention',
      ctx,
    );

    expect(attachment).toMatchObject({
      type: 'file',
      filename: filePath,
      content: lines.slice(0, DEFAULT_MAX_LINES_TEXT_FILE).join('\n'),
      truncated: true,
      displayPath: 'dense.txt',
    });
    expect(ctx.fileReadState.get(filePath)?.isPartialView).toBe(true);
    expect(isFullFileRead(ctx.fileReadState.get(filePath)!)).toBe(false);
    expect(ctx.readFileState.get(filePath)?.isPartialView).toBe(true);
  });

  // 【補足】PDF のページ数がインライン添付の閾値を超える（ここでは 11 ページ）場合、ページ画像を添付せず、
  // ファイル参照（pdf_reference）としてページ数とファイルサイズだけを返すことを検証する。
  // mockResolvedValueOnce で、この 1 回だけページ数 11 を返させている。
  it('uses a PDF reference only when the PDF exceeds the inline page threshold', async () => {
    const filePath = path.join(tempRootDir, 'large.pdf');
    await fsp.writeFile(filePath, Buffer.from('%PDF-1.4'));
    vi.mocked(getPDFPageCount).mockResolvedValueOnce(11);

    const attachment = await generateFileAttachment(
      filePath,
      'at-mention',
      ctx,
    );

    expect(attachment).toMatchObject({
      type: 'pdf_reference',
      filename: filePath,
      pageCount: 11,
      fileSize: 8,
      displayPath: 'large.pdf',
    });
  });
});

// ── getChangedFiles ────────────────────────────────────────────────────────
// 【補足】getChangedFiles(): 以前読んだファイル（readFileState に記録済み）がディスク上で変更されていないかを調べ、
// 変更があれば差分の添付を作る関数のテスト。ここではファイルを用意しない単純なケースを扱う。

describe('getChangedFiles()', () => {
  let ctx: AttachmentToolUseContext;

  beforeEach(() => {
    ctx = createCtx('/project');
  });

  // 【補足】読み取り状態が空なら、調べる対象が無いので空配列を返す。
  it('returns [] when readFileState is empty', async () => {
    const results = await getChangedFiles(ctx);
    expect(results).toEqual([]);
  });

  // 【補足】offset 付き（ページ単位で一部だけ読んだ）のファイルは、変更検知の対象外であることを検証する。
  // 一部しか読んでいないので、差分の基準となる完全な内容を持っていないため。
  it('skips files with offset (paginated reads)', async () => {
    ctx.readFileState.set('/project/file.ts', {
      content: 'old content',
      timestamp: 0, // very old timestamp — would normally trigger change （非常に古いタイムスタンプ — 通常なら変更ありと判定される値）
      offset: 10,
      limit: undefined,
    });
    const results = await getChangedFiles(ctx);
    expect(results).toEqual([]);
  });

  // 【補足】limit 付きの読み込みも同じく対象外。
  it('skips files with limit (paginated reads)', async () => {
    ctx.readFileState.set('/project/file.ts', {
      content: 'old content',
      timestamp: 0,
      offset: undefined,
      limit: 50,
    });
    const results = await getChangedFiles(ctx);
    expect(results).toEqual([]);
  });

  // 【補足】ディスク上に存在しない（削除された）ファイルは、読み取り状態キャッシュから取り除かれることを検証する。
  it('removes deleted files from cache', async () => {
    // File that doesn't exist on disk
    // （日本語訳）ディスク上に存在しないファイル
    ctx.readFileState.set('/project/nonexistent.ts', {
      content: 'content',
      timestamp: 0,
      offset: undefined,
      limit: undefined,
    });
    await getChangedFiles(ctx);
    expect(ctx.readFileState.has('/project/nonexistent.ts')).toBe(false);
  });
});

// 【補足】実ファイルを使った、変更検知時のサイズ上限（changed-file-limits.ts）のテスト。
// 変更されたファイルの内容をそのまま毎回モデルに注入すると、巨大なファイルでコンテキストウィンドウを圧迫するため、
// ファイル単位の上限（CHANGED_FILE_SNIPPET_MAX_BYTES）と全体の合計予算（CHANGED_FILES_TOTAL_MAX_BYTES）を設けている。
describe('changed-file limits with real files', () => {
  let dir: string;
  let ctx: AttachmentToolUseContext;

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'changed-file-limits-'));
    ctx = createCtx(dir);
  });

  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  // 【補足】「空のファイルを @メンションで読み込んだ後、外部で内容が書き込まれた」状態を作るヘルパー。
  //   1. 空ファイルを作り、@メンションで読み込む（readFileState に内容 '' が基準として記録される）
  //   2. ファイルに新しい内容を書き込む
  //   3. 更新時刻（mtime）を 10 秒先に設定し、確実に「変更あり」と判定させる
  async function growEmptyMention(name: string, content: string) {
    const filename = path.join(dir, name);
    await fsp.writeFile(filename, '');
    await processAtMentionedFiles(`@"${filename}"`, ctx);
    expect(ctx.readFileState.get(filename)?.content).toBe('');
    await fsp.writeFile(filename, content);
    // Avoid depending on filesystem timestamp granularity or wall-clock sleeps.
    // 日本語
    // ファイルシステムのタイムスタンプの分解能や、実時間の sleep に依存しないようにする。
    await fsp.utimes(filename, new Date(), new Date(Date.now() + 10_000));
    return filename;
  }

  // 【補足】空から大きな Unicode テキスト（中国語＋絵文字）に変わったケース。確認ポイント:
  //   - スニペットはバイト数の上限以内に切り詰められ、マルチバイト文字の途中で切って文字化け（�）を起こさない
  //   - 切り詰めの理由は 'file'（ファイル単位の上限）
  //   - トランスクリプトへの保存（JSON 化）→ API 向け正規化を通した「モデルに見える内容」に、切り詰めの通知と
  //     Read ツールでの続きの読み方の案内が入り、全文は含まれない
  //   - 全文をモデルに見せていないことが記録され（contentNotInModelContext）、同じ変更は二度報告されない
  //   - 添付からの状態復元（セッション再開時など）でも、その記録が引き継がれる
  it('bounds empty-to-large Unicode changes and sends the truncation notice to the model', async () => {
    const content = '中文😀'.repeat(3000);
    const filename = await growEmptyMention('unicode.txt', content);
    const [attachment] = await getChangedFiles(ctx);
    expect(attachment.type).toBe('edited_text_file');
    // 【補足】type で型を絞り込み、以降 edited_text_file 型のプロパティ（snippet など）にアクセスできるようにする。
    if (attachment.type !== 'edited_text_file')
      throw new Error('expected text');
    expect(Buffer.byteLength(attachment.snippet)).toBeLessThanOrEqual(
      CHANGED_FILE_SNIPPET_MAX_BYTES,
    );
    expect(attachment.snippet).not.toContain('\uFFFD');
    expect(attachment.truncationReason).toBe('file');
    // Exercise transcript serialization and the actual provider normalization,
    // so retained full content cannot accidentally leak into the model input.
    // 日本語
    // トランスクリプトへのシリアライズと実際のプロバイダー向け正規化の両方を通し、
    // 保持している全文がうっかりモデル入力に漏れないことを確かめる。
    const visible = JSON.stringify(
      normalizeAttachmentsForAPI(
        JSON.parse(JSON.stringify([createAttachmentMessage(attachment)])),
      ),
    );
    expect(visible).toContain('truncated');
    expect(visible).toContain('Use Read with offset and limit');
    expect(visible).not.toContain(content);
    expect(ctx.fileReadState.get(filename)?.contentNotInModelContext).toBe(
      true,
    );
    expect(await getChangedFiles(ctx)).toEqual([]);

    const restored = createCtx(dir);
    attachment.restoreAttachmentContext(restored);
    expect(restored.readFileState.get(filename)?.contentNotInModelContext).toBe(
      true,
    );
  });

  // 【補足】空ファイルが Read ツールの上限（バイト数 MAX_OUTPUT_SIZE / トークン数 MAX_READ_TOKENS）を超えて
  // 大きくなったケース。2 つの上限それぞれで検証する（it.each の第 1 要素はテスト名用、`_` で読み捨て）。
  //   - 本当に Read の上限を超えている（readTextFileWithLimits が 'exceeds maximum' で失敗する）ことを前提確認
  //   - 差分添付はスニペット空・理由 'read_limit' で、上限超過の案内が付く
  //   - 基準（baseline）は以前の内容 '' のまま保持し、全文はモデルに見せていないと記録する
  //   - 同じ状態では再報告しない
  //   - その後、読める大きさに戻った変更は改めて検知される
  it.each([
    ['bytes', () => 'x'.repeat(MAX_OUTPUT_SIZE + 1)],
    ['tokens', () => 'x'.repeat(MAX_READ_TOKENS * 4 + 1)],
  ])(
    'rejects empty-file growth over the %s limit and retains the prior baseline',
    async (_, makeContent) => {
      const filename = await growEmptyMention('overflow.txt', makeContent());
      await expect(
        readTextFileWithLimits(filename, 'txt', { wholeFile: true }),
      ).rejects.toThrow(/exceeds maximum/);
      const [attachment] = await getChangedFiles(ctx);
      expect(attachment).toMatchObject({
        type: 'edited_text_file',
        snippet: '',
        truncationReason: 'read_limit',
      });
      expect(JSON.stringify(attachment.toUserMessages())).toContain(
        'exceeded the Read size or token limit',
      );
      expect(ctx.readFileState.get(filename)?.content).toBe('');
      expect(ctx.fileReadState.get(filename)?.contentNotInModelContext).toBe(
        true,
      );
      expect(await getChangedFiles(ctx)).toEqual([]);
      // A later, readable version must still be detected after an overflow.
      // 日本語
      // 上限超過の後でも、その後の読める版はきちんと検知されなければならない。
      await fsp.writeFile(filename, 'small again');
      await fsp.utimes(filename, new Date(), new Date(Date.now() + 20_000));
      expect(await getChangedFiles(ctx)).toMatchObject([
        { snippet: 'small again' },
      ]);
    },
  );

  // 【補足】4 ファイル × 20,000 バイトの変更を一度に検知したとき、スニペットの合計が全体予算以内に収まり、
  // 予算を使い切ったファイルは空スニペット・理由 'budget' と「合計予算を超えた」旨の案内になることを検証する。
  // また予算は検知のたびにリセットされ、次の検知では新しい変更を通常どおり報告できることも確認する。
  it('enforces a hard cumulative budget and resets it on the next detection pass', async () => {
    for (let i = 0; i < 4; i++)
      await growEmptyMention(`${i}.txt`, 'x'.repeat(20_000));
    const attachments = await getChangedFiles(ctx);
    const texts = attachments.filter((a) => a.type === 'edited_text_file');
    expect(texts).toHaveLength(4);
    expect(
      texts.reduce((sum, a) => sum + Buffer.byteLength(a.snippet), 0),
    ).toBeLessThanOrEqual(CHANGED_FILES_TOTAL_MAX_BYTES);
    expect(
      texts.some((a) => a.snippet === '' && a.truncationReason === 'budget'),
    ).toBe(true);
    expect(
      texts.some((a) =>
        JSON.stringify(a.toUserMessages()).includes(
          'total changed-file injection budget',
        ),
      ),
    ).toBe(true);
    const filename = await growEmptyMention('next.txt', 'next change');
    expect(await getChangedFiles(ctx)).toMatchObject([
      { filename, snippet: 'next change' },
    ]);
  });

  // 【補足】通常の小さな変更は切り詰めずに全文を報告し、内容が変わらず更新時刻（mtime）だけが変わった場合
  // （touch など）は報告しないことを検証する。時刻だけで判定すると無意味な差分通知が増えるため。
  it('keeps ordinary changes complete and suppresses mtime-only touches', async () => {
    const filename = await growEmptyMention('small.txt', 'hello\nworld');
    expect(await getChangedFiles(ctx)).toMatchObject([
      { snippet: 'hello\nworld' },
    ]);
    await fsp.utimes(filename, new Date(), new Date(Date.now() + 20_000));
    expect(await getChangedFiles(ctx)).toEqual([]);
  });

  // 【補足】差分の基準を取るとき、Read ツールの既定ページ長（2000 行）を超えるファイルでも全体を読むことを検証する。
  // 途中までしか基準に取らないと、それ以降の行の変更を正しく比較できないため。
  it('reads a complete diff baseline beyond the default Read page length', async () => {
    const content = 'line\n'.repeat(DEFAULT_MAX_LINES_TEXT_FILE + 10);
    await growEmptyMention('many-lines.txt', content);
    const [attachment] = await getChangedFiles(ctx);
    expect(attachment).toMatchObject({ content, truncationReason: 'file' });
  });
});
