/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ImageGenTool（image-gen.ts、外部の画像生成 API を呼び、生成画像をワークスペース内の
// `.qwen/generated-images/<セッションID>/` に保存するツール）の単体テスト。
// 実際の HTTP 通信（services/image-generation-service.ts の generateImage）はコンストラクタ引数で注入できるので、
// テストでは vi.fn() のモック関数を渡し、課金される外部リクエストを一切発生させない。
// 検証観点: 保存と成果物（artifact）情報、モデルの入力モダリティに応じた返却内容、サイズ検証、権限、
// キャンセル、シンボリックリンク経由のワークスペース外書き込み防止、署名付き URL の漏えい防止。
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Part } from '@google/genai';
import type { Config } from '../config/config.js';
import { ImageGenTool } from './image-gen.js';
import { ToolErrorType } from './tool-error.js';

// 【補足】PNG_BYTES は PNG ファイルのシグネチャ（先頭 8 バイト）だけのダミー画像データ。
// workspaces は各テストで作った一時ディレクトリの記録で、afterEach でまとめて削除する。
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const workspaces: string[] = [];

// 【補足】Config の必要なメソッドだけを持つモックを作る。戻り値の型 `Pick<Config, 'a' | 'b'>` は
// 「Config 型から指定したプロパティだけを抜き出した型」を表す TypeScript のユーティリティ型。
// imageCapable=true なら「主モデルが画像入力を受け付ける」ことを表す。
// apiKeyEnv は API キーを読む環境変数名（キー自体は設定に書かず環境変数から取る）。
function createConfig(
  workspace: string,
  imageCapable: boolean,
): Pick<
  Config,
  | 'getEffectiveInputModalities'
  | 'getImageGenerationConfig'
  | 'getSessionId'
  | 'getTargetDir'
> {
  return {
    getEffectiveInputModalities: () => (imageCapable ? { image: true } : {}),
    getImageGenerationConfig: () => ({
      model: 'qwen-image-2.0',
      baseUrl: 'https://images.example.com/api/v1',
      apiKeyEnv: 'TEST_IMAGE_API_KEY',
    }),
    getSessionId: () => 'session-1',
    getTargetDir: () => workspace,
  };
}

// 【補足】テストごとに API キーの環境変数を消し、作成した一時ディレクトリを削除する。
// `splice(0)` は配列の全要素を取り出しつつ配列を空にするイディオム。
afterEach(async () => {
  delete process.env['TEST_IMAGE_API_KEY'];
  await Promise.all(
    workspaces
      .splice(0)
      .map((workspace) => rm(workspace, { recursive: true, force: true })),
  );
});

describe('ImageGenTool', () => {
  // 【補足】正常系: 生成関数に正しいモデル名・プロンプト・サイズ・API キーが渡り、画像がワークスペースに保存され、
  // 成果物（artifact）メタデータが返り、画像入力対応モデルには画像そのもの（base64 の inlineData）も LLM へ返すことを確認する。
  it('persists a workspace image artifact and returns it to an image-capable model', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'image-gen-'));
    workspaces.push(workspace);
    process.env['TEST_IMAGE_API_KEY'] = 'secret';
    const generateImage = vi.fn().mockResolvedValue({
      bytes: PNG_BYTES,
      mimeType: 'image/png',
      requestId: 'request-1',
    });
    const tool = new ImageGenTool(
      createConfig(workspace, true) as Config,
      generateImage,
    );

    const result = await tool.buildAndExecute(
      { prompt: 'A Qwen Code poster', size: '1536*864' },
      new AbortController().signal,
    );

    expect(generateImage).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'qwen-image-2.0',
        prompt: 'A Qwen Code poster',
        size: '1536*864',
        apiKey: 'secret',
      }),
    );
    expect(result.resultFilePaths).toHaveLength(1);
    const outputPath = result.resultFilePaths?.[0];
    expect(outputPath).toBeDefined();
    await expect(readFile(outputPath!)).resolves.toEqual(PNG_BYTES);
    expect(result.artifacts).toEqual([
      expect.objectContaining({
        kind: 'image',
        storage: 'workspace',
        workspacePath: expect.stringMatching(
          /^\.qwen\/generated-images\/session-1\/.+\.png$/,
        ),
        mimeType: 'image/png',
        sizeBytes: PNG_BYTES.length,
        metadata: {
          model: 'qwen-image-2.0',
          requestId: 'request-1',
          size: '1536*864',
        },
      }),
    ]);
    const parts = result.llmContent as Part[];
    expect(
      parts.some((part) => part.inlineData?.mimeType === 'image/png'),
    ).toBe(true);
    expect(
      parts.some(
        (part) => part.inlineData?.data === PNG_BYTES.toString('base64'),
      ),
    ).toBe(true);
  });

  // 【補足】主モデルがテキスト専用なら、画像データ（inlineData）は LLM に送らず保存パスだけを返す
  // （送っても理解できない・API エラーになり得るため）。
  it('returns only the saved path to a text-only primary model', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'image-gen-'));
    workspaces.push(workspace);
    process.env['TEST_IMAGE_API_KEY'] = 'secret';
    const tool = new ImageGenTool(
      createConfig(workspace, false) as Config,
      vi.fn().mockResolvedValue({
        bytes: PNG_BYTES,
        mimeType: 'image/png',
        requestId: 'request-2',
      }),
    );

    const result = await tool.buildAndExecute(
      { prompt: 'A poster' },
      new AbortController().signal,
    );

    expect(JSON.stringify(result.llmContent)).not.toContain('inlineData');
    expect(result.resultFilePaths).toHaveLength(1);
    expect(result.artifacts?.[0]?.kind).toBe('image');
  });

  // 【補足】サイズ（幅*高さ）の総ピクセル数が API の許容範囲外なら、build（パラメータ検証）の時点で例外にする。
  it('rejects image sizes outside the documented total-pixel range', () => {
    const tool = new ImageGenTool(
      createConfig('/workspace', true) as Config,
      vi.fn(),
    );

    expect(() => tool.build({ prompt: 'poster', size: '100*100' })).toThrow(
      /total pixels/i,
    );
    expect(() =>
      tool.build({ prompt: 'poster', size: '2688*1536' }),
    ).not.toThrow();
  });

  // 【補足】画像生成は課金が発生する外部リクエストなので、既定の権限は 'ask'（利用者に確認）でなければならない。
  it('requires approval because generation is a billable external request', async () => {
    const tool = new ImageGenTool(
      createConfig('/workspace', true) as Config,
      vi.fn(),
    );

    await expect(
      tool.build({ prompt: 'poster' }).getDefaultPermission(),
    ).resolves.toBe('ask');
  });

  // 【補足】既に中断済みのシグナルで実行したら、課金されるリクエストを開始せずに失敗を返す。
  it('does not start a billable request when already cancelled', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'image-gen-'));
    workspaces.push(workspace);
    process.env['TEST_IMAGE_API_KEY'] = 'secret';
    const generateImage = vi.fn();
    const controller = new AbortController();
    controller.abort();
    const tool = new ImageGenTool(
      createConfig(workspace, true) as Config,
      generateImage,
    );

    const result = await tool
      .build({ prompt: 'A poster' })
      .execute(controller.signal);

    expect(result.error?.type).toBe(ToolErrorType.EXECUTION_FAILED);
    expect(generateImage).not.toHaveBeenCalled();
  });

  // 【補足】セキュリティテスト: 保存先ディレクトリ（generated-images/session-1）がワークスペース外へのシンボリックリンク
  // （Windows ではジャンクション）にすり替えられていたら、生成を始める前にエラーにする。
  // 生成後に気付くのでは課金が無駄になり、ワークスペース外へ書き込む危険もあるため。
  it('rejects an unsafe output directory before starting generation', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'image-gen-'));
    const outside = await mkdtemp(path.join(os.tmpdir(), 'image-gen-outside-'));
    workspaces.push(workspace, outside);
    process.env['TEST_IMAGE_API_KEY'] = 'secret';
    const generatedImagesDir = path.join(
      workspace,
      '.qwen',
      'generated-images',
    );
    await mkdir(generatedImagesDir, { recursive: true });
    await symlink(
      outside,
      path.join(generatedImagesDir, 'session-1'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const generateImage = vi.fn();
    const tool = new ImageGenTool(
      createConfig(workspace, true) as Config,
      generateImage,
    );

    const result = await tool.buildAndExecute(
      { prompt: 'A poster' },
      new AbortController().signal,
    );

    expect(result.error?.type).toBe(ToolErrorType.EXECUTION_FAILED);
    expect(result.error?.message).toMatch(/inside the workspace/i);
    expect(generateImage).not.toHaveBeenCalled();
  });

  // 【補足】生成完了と同時にキャンセルされた場合（生成関数の中で abort する）、ファイルを書き込まずに失敗とすることを確認する。
  // toolLocations() は保存予定パスを事前に返すので、そこにファイルが存在しないことで検証する。
  it('does not write an image when cancellation wins before persistence', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'image-gen-'));
    workspaces.push(workspace);
    process.env['TEST_IMAGE_API_KEY'] = 'secret';
    const controller = new AbortController();
    const tool = new ImageGenTool(
      createConfig(workspace, true) as Config,
      vi.fn().mockImplementation(async () => {
        controller.abort();
        return {
          bytes: PNG_BYTES,
          mimeType: 'image/png',
          requestId: 'request-3',
        };
      }),
    );
    const invocation = tool.build({ prompt: 'A poster' });
    const outputPath = invocation.toolLocations()[0]?.path;

    const result = await invocation.execute(controller.signal);

    expect(result.error?.type).toBe(ToolErrorType.EXECUTION_FAILED);
    expect(outputPath).toBeDefined();
    await expect(access(outputPath!)).rejects.toThrow();
  });

  // 【補足】セキュリティテスト: エラーの cause（原因）チェーンに署名付き URL（一時的な秘密トークンを含む）が入っていても、
  // LLM 向け出力や UI 表示に漏らさず、最上位のエラーメッセージだけを使うことを確認する。
  it('does not leak signed URLs from the error cause chain', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'image-gen-'));
    workspaces.push(workspace);
    process.env['TEST_IMAGE_API_KEY'] = 'secret';
    const signedUrl =
      'https://cdn.example.com/image.png?signature=temporary-secret&token=abc123';
    const tool = new ImageGenTool(
      createConfig(workspace, true) as Config,
      vi.fn().mockRejectedValue(
        new Error('Generated image download failed before completion.', {
          cause: new Error(`GET ${signedUrl} failed: ECONNREFUSED`),
        }),
      ),
    );

    const result = await tool.buildAndExecute(
      { prompt: 'A poster' },
      new AbortController().signal,
    );

    expect(result.error?.type).toBe(ToolErrorType.EXECUTION_FAILED);
    expect(result.error?.message).toBe(
      'Generated image download failed before completion.',
    );
    expect(JSON.stringify(result.llmContent)).not.toContain('signature');
    expect(JSON.stringify(result.llmContent)).not.toContain('temporary-secret');
    expect(JSON.stringify(result.returnDisplay)).not.toContain('signature');
  });
});
