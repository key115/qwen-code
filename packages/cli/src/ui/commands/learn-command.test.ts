/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /learn コマンド（learn-command.ts）の単体テスト。
// /learn は URL・ファイル・テキスト・動画などの知識ソースから再利用可能なスキル（SKILL.md）を作るよう
// モデルに依頼するコマンドで、戻り値 submit_prompt で通常のターンとしてプロンプトを送る。
// 特に動画入力の扱いを重点的に検証する:
// - モデル／プロバイダーがネイティブ動画入力に対応していれば、動画を添付パート（fileData / inlineData）として送る
// - 非対応なら拒否し、YouTube のページ URL はダウンロードしてローカル動画として渡すよう案内する
// - ローカルパスとして解決できなければ通常のテキストとして扱う
// ワークスペース内のファイル読み込み readPathFromWorkspace はモックにしている。
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { AuthType, expandHomeDir } from '@qwen-code/qwen-code-core';
import { learnCommand } from './learn-command.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import type { SubmitPromptActionReturn } from './types.js';
import { CommandKind } from './types.js';

// 【補足】vi.mock のファクトリから参照するため vi.hoisted() でモック関数を先に作る。
const mockReadPathFromWorkspace = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const original = await importOriginal<object>();
  return {
    ...original,
    readPathFromWorkspace: mockReadPathFromWorkspace,
  };
});

// 【補足】動画入力に対応したモデル（video: true）と OpenAI 互換の認証方式を持つ Config を作るヘルパー。
function createVideoCapableContext() {
  return createMockCommandContext({
    services: {
      config: {
        getProjectRoot: () => '/tmp/test-project',
        getEffectiveInputModalities: () => ({ video: true }),
        getContentGeneratorConfig: () => ({
          authType: AuthType.USE_OPENAI,
        }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any,
    },
  });
}

describe('learnCommand', () => {
  // 【補足】既定では、ファイル読み込みが mp4 動画 1 つ分の inlineData（Base64 データ）を返すようにする。
  beforeEach(() => {
    vi.clearAllMocks();
    mockReadPathFromWorkspace.mockResolvedValue([
      {
        inlineData: {
          data: 'AAAA',
          mimeType: 'video/mp4',
          displayName: 'tutorial.mp4',
        },
      },
    ]);
  });

  // コマンド名・種別・対応モード（対話と ACP）・引数ヒントを確認する。
  it('has correct metadata', () => {
    expect(learnCommand.name).toBe('learn');
    expect(learnCommand.kind).toBe(CommandKind.BUILT_IN);
    expect(learnCommand.supportedModes).toContain('interactive');
    expect(learnCommand.supportedModes).toContain('acp');
    expect(learnCommand.argumentHint).toMatch(/path|URL|text/i);
  });

  // 引数なしならエラーを返すこと。
  it('returns an error when no args are provided', async () => {
    const ctx = createMockCommandContext();
    const result = await learnCommand.action!(ctx, '');
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
    });
  });

  // Config が読み込まれていなければエラーを返すこと。
  it('returns an error when config is not loaded', async () => {
    const ctx = createMockCommandContext({ services: { config: null } });
    const result = await learnCommand.action!(ctx, 'https://example.com/docs');
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
      content: expect.stringMatching(/config/i),
    });
  });

  // 通常の URL なら、その URL を含むプロンプトを submit_prompt で返すこと。
  it('returns submit_prompt when config is available', async () => {
    const ctx = createMockCommandContext({
      services: {
        config: {
          getProjectRoot: () => '/tmp/test-project',
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any,
      },
    });
    const result = await learnCommand.action!(ctx, 'https://example.com/docs');
    expect(result).toMatchObject({
      type: 'submit_prompt',
    });
    expect((result as SubmitPromptActionReturn).content).toContain(
      'https://example.com/docs',
    );
  });

  // 【補足】OpenAI 互換と Qwen OAuth の認証では、リモート動画 URL を fileData パートとして送り、
  // 続く指示文（focus on ...）はテキストパートとして付けること。
  it.each([AuthType.USE_OPENAI, AuthType.QWEN_OAUTH])(
    'submits a native video part through %s',
    async (authType) => {
      const ctx = createMockCommandContext({
        services: {
          config: {
            getProjectRoot: () => '/tmp/test-project',
            getEffectiveInputModalities: () => ({ video: true }),
            getContentGeneratorConfig: () => ({ authType }),
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
          } as any,
        },
      });
      const result = await learnCommand.action!(
        ctx,
        'https://cdn.example.com/tutorial.mp4 focus on visual verification',
      );
      const content = (result as SubmitPromptActionReturn).content;

      expect(result).toMatchObject({ type: 'submit_prompt' });
      expect(content).toEqual([
        {
          fileData: {
            fileUri: 'https://cdn.example.com/tutorial.mp4',
            mimeType: 'video/mp4',
            displayName: 'tutorial-video',
          },
        },
        { text: expect.stringContaining('focus on visual verification') },
      ]);
    },
  );

  // 【補足】ローカル動画は readPathFromWorkspace で読み込み、inlineData として添付すること。
  // テキストパートには生成するスキルの参照ファイル（references/source.md）への言及が含まれる。
  it('attaches a local video through the video-specific /learn path', async () => {
    const ctx = createVideoCapableContext();
    const result = await learnCommand.action!(
      ctx,
      './tutorial.mp4 focus on the hover animation',
    );

    expect(mockReadPathFromWorkspace).toHaveBeenCalledWith(
      expandHomeDir('./tutorial.mp4'),
      ctx.services.config,
    );
    expect(result).toMatchObject({
      type: 'submit_prompt',
      content: [
        { inlineData: { mimeType: 'video/mp4', data: 'AAAA' } },
        { text: expect.stringContaining('references/source.md') },
      ],
    });
  });

  // ~ で始まるホーム相対パスは、読み込み前にホームディレクトリへ展開すること。
  it('expands a home-relative local video path before reading', async () => {
    const ctx = createVideoCapableContext();
    await learnCommand.action!(ctx, '~/tutorial.mp4');

    expect(mockReadPathFromWorkspace).toHaveBeenCalledWith(
      expandHomeDir('~/tutorial.mp4'),
      ctx.services.config,
    );
  });

  // Defence-in-depth only: the fileUtils MIME fix now makes
  // processSingleFileContent stamp video/x-m4v directly, so mime/lite never
  // returns octet-stream for .m4v in production. This still pins the fallback's
  // relabel behaviour for a single inline part.
  // 日本語
  // 多層防御（defence-in-depth）のためだけのテスト: fileUtils の MIME 修正により、本番では
  // processSingleFileContent が直接 video/x-m4v を付けるので、mime/lite が .m4v に対して octet-stream を返すことはもう無い。
  // それでも、単一の inline パートに対するフォールバックの付け替え（relabel）動作をここで固定しておく。
  it('falls back to the parser MIME type when mime/lite does not recognise the extension', async () => {
    mockReadPathFromWorkspace.mockResolvedValueOnce([
      {
        inlineData: {
          data: 'BBBB',
          mimeType: 'application/octet-stream',
          displayName: 'tutorial.m4v',
        },
      },
    ]);
    const ctx = createVideoCapableContext();
    const result = await learnCommand.action!(ctx, './tutorial.m4v');

    expect(result).toMatchObject({
      type: 'submit_prompt',
      content: [
        { inlineData: { mimeType: 'video/x-m4v', data: 'BBBB' } },
        { text: expect.stringContaining('references/source.md') },
      ],
    });
  });

  // 【補足】読み込み結果が複数のパートだった場合（ディレクトリのような結果）、動画として付け替えないこと。
  it('does not relabel parts when the read returns multiple inline parts', async () => {
    const pngA = {
      inlineData: { data: 'AAAA', mimeType: 'image/png', displayName: 'a.png' },
    };
    const pngB = {
      inlineData: { data: 'BBBB', mimeType: 'image/png', displayName: 'b.png' },
    };
    mockReadPathFromWorkspace.mockResolvedValueOnce([pngA, pngB]);
    const ctx = createVideoCapableContext();
    const result = await learnCommand.action!(ctx, './clips.mp4');

    // A directory-like multi-part result must never be relabelled as one video;
    // with no video part and no text diagnostic, attachment fails cleanly.
    // 日本語
    // ディレクトリのような複数パートの結果を 1 つの動画として付け替えてはならない。
    // 動画パートもテキストの診断情報も無いので、添付はきれいに失敗（エラーを返す）する。
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
    });
    expect(pngA.inlineData.mimeType).toBe('image/png');
    expect(pngB.inlineData.mimeType).toBe('image/png');
  });

  // 【補足】読み込み自体は成功したが動画パートが無く、診断テキスト（例: サイズ上限超過）だけが返った場合、その内容をエラーとして表示すること。
  it('surfaces text diagnostics when the read succeeds but returns no video part', async () => {
    mockReadPathFromWorkspace.mockResolvedValueOnce([
      'File exceeds the 10MB data URI limit after base64 encoding (12.34MB encoded).',
    ]);
    const ctx = createVideoCapableContext();
    const result = await learnCommand.action!(ctx, './large-video.mp4');

    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('10MB data URI limit'),
    });
  });

  // YouTube のページ URL は直接扱えないので、ダウンロードしてローカル動画として渡すよう案内してエラーにすること。
  it('rejects a YouTube page URL with local-file guidance', async () => {
    const ctx = createVideoCapableContext();
    const result = await learnCommand.action!(ctx, 'https://youtu.be/abc123');

    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
      content: expect.stringMatching(/download.*local video/i),
    });
  });

  // テキスト専用モデルでも、YouTube URL には同じダウンロードの案内を出すこと。
  it('rejects a YouTube URL with download guidance even on a text-only model', async () => {
    const ctx = createMockCommandContext({
      services: {
        config: {
          getProjectRoot: () => '/tmp/test-project',
          getEffectiveInputModalities: () => ({ video: false }),
          getContentGeneratorConfig: () => ({
            authType: AuthType.USE_OPENAI,
          }),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any,
      },
    });
    const result = await learnCommand.action!(ctx, 'https://youtu.be/abc123');

    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
      content: expect.stringMatching(/download.*local video/i),
    });
  });

  // 【補足】ローカル動画パスがワークスペース外などで解決できない場合は、エラーにせず通常のテキストとして扱うこと。
  it('falls back to the text path when a local video path does not resolve', async () => {
    mockReadPathFromWorkspace.mockRejectedValueOnce(
      new Error('Absolute path is outside of the allowed workspace'),
    );
    const ctx = createVideoCapableContext();
    const result = await learnCommand.action!(ctx, '/tmp/tutorial.mp4');

    expect(result).toMatchObject({ type: 'submit_prompt' });
    expect((result as SubmitPromptActionReturn).content).toContain(
      '/tmp/tutorial.mp4',
    );
  });

  // 【補足】「demo.mov is how ...」のように、動画拡張子の付いた単語で始まる普通の文章も、パスとして読めなければテキストとして扱うこと。
  it('falls back to the text path when prose starts with a video-extension token', async () => {
    mockReadPathFromWorkspace.mockRejectedValueOnce(
      new Error('Path not found in workspace: demo.mov'),
    );
    const ctx = createVideoCapableContext();
    const result = await learnCommand.action!(
      ctx,
      'demo.mov is how we record release walkthroughs',
    );

    expect(result).toMatchObject({ type: 'submit_prompt' });
    expect((result as SubmitPromptActionReturn).content).toContain(
      'demo.mov is how we record release walkthroughs',
    );
  });

  // 【補足】動画入力に非対応のモデル、または OpenAI 互換でないプロバイダー（Anthropic）では、ネイティブ動画入力を拒否すること。
  it.each([
    ['a text-only model', AuthType.USE_OPENAI, false],
    ['a non-OpenAI-compatible provider', AuthType.USE_ANTHROPIC, true],
  ])('rejects native video input for %s', async (_label, authType, video) => {
    const ctx = createMockCommandContext({
      services: {
        config: {
          getProjectRoot: () => '/tmp/test-project',
          getEffectiveInputModalities: () => ({ video }),
          getContentGeneratorConfig: () => ({ authType }),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any,
      },
    });
    const result = await learnCommand.action!(
      ctx,
      'https://cdn.example.com/tutorial.mp4',
    );

    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
      content: expect.stringMatching(/native video input/i),
    });
  });
});
