/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import { runInForkContext } from './agent/fork-subagent.js';
import { ToolErrorType } from './tool-error.js';
import { DisplayImageTool } from './display-image.js';
import { MAX_TERMINAL_IMAGE_BYTES } from './tools.js';

// 【補足】このファイルの役割: display_image ツール（display-image.ts）の単体テスト。
// 一時ディレクトリをワークスペースに見立て、本物のファイルを書いてツールを実行する。
// 検証する主な仕様:
// - 成功時の戻り値は「画像パスだけ」の小さな構造化表示で、画像のバイト列はモデルにも結果にも入らない
// - フォークしたサブエージェント内では実行を拒否する（表示はメインエージェントだけの役割）
// - 絶対パス・ワークスペース内であること、PNG であること、サイズ上限などの入力検証
// - ターミナルが画像表示に未対応の場合は、モデルと TUI の両方に失敗を伝える

// 【補足】1x1 ピクセルの最小 PNG 画像（Base64 からデコードしたバイト列）。テスト用の正しい PNG として使う。
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64',
);

describe('DisplayImageTool', () => {
  let workspace: string;
  let tool: DisplayImageTool;

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'display-image-test-'));
    // 【補足】Config のスタブ。isPathWithinWorkspace は本物に近い判定（ワークスペースからの相対パスが
    // `..` で始まらず絶対パスでもない）を再現し、ワークスペース外パスの拒否をテストできるようにしている。
    // getTerminalImageRenderSupport は「ターミナルが画像表示に対応している」と答えるよう固定する。
    tool = new DisplayImageTool({
      getTargetDir: () => workspace,
      getWorkspaceContext: () => ({
        isPathWithinWorkspace: (filePath: string) => {
          const relative = path.relative(workspace, path.resolve(filePath));
          return (
            relative === '' ||
            (!relative.startsWith(`..${path.sep}`) &&
              relative !== '..' &&
              !path.isAbsolute(relative))
          );
        },
      }),
      getTerminalImageRenderSupport: async () => ({ available: true }),
    } as unknown as Config);
  });

  afterEach(async () => {
    await fs.rm(workspace, { recursive: true, force: true });
  });

  // 【補足】正常系: returnDisplay は { type: 'terminal_image', filePath, mimeType } だけで、
  // 結果全体を JSON 化しても画像の Base64 が含まれないことを確認する。画像バイトを結果に入れると
  // 会話履歴やコンテキストウィンドウを無駄に消費するため。llmContent では「中身は提供しない」と
  // モデルに伝え、toolLocations() は UI が対象ファイルを示すために使う。
  it('returns a small structured display without image bytes', async () => {
    const imagePath = path.join(workspace, 'pixel.png');
    await fs.writeFile(imagePath, PNG_1X1);

    const invocation = tool.build({ file_path: imagePath });
    const result = await invocation.execute(new AbortController().signal);

    expect(result.error).toBeUndefined();
    expect(result.returnDisplay).toEqual({
      type: 'terminal_image',
      filePath: imagePath,
      mimeType: 'image/png',
    });
    expect(result.resultFilePaths).toEqual([imagePath]);
    expect(result.llmContent).toContain('does not provide the image contents');
    expect(JSON.stringify(result)).not.toContain(PNG_1X1.toString('base64'));
    expect(invocation.toolLocations()).toEqual([{ path: imagePath }]);
  });

  // 【補足】runInForkContext() で「フォークしたサブエージェントの中」の実行を再現する。
  // フォークは画面に直接表示できないため EXECUTION_DENIED となり、メインエージェントに任せるよう案内する。
  it('refuses to execute inside a fork subagent', async () => {
    const imagePath = path.join(workspace, 'pixel.png');
    await fs.writeFile(imagePath, PNG_1X1);

    const invocation = tool.build({ file_path: imagePath });
    const result = await runInForkContext(() =>
      invocation.execute(new AbortController().signal),
    );

    expect(result.error?.type).toBe(ToolErrorType.EXECUTION_DENIED);
    expect(result.llmContent).toContain('main agent');
    expect(result.returnDisplay).not.toHaveProperty('type', 'terminal_image');
  });

  // 【補足】入力検証は execute() ではなく build() の段階で行われ、例外として投げられることを確認する。
  it('requires an absolute workspace path', () => {
    expect(() => tool.build({ file_path: 'pixel.png' })).toThrow(
      /must be absolute/,
    );
    expect(() =>
      tool.build({ file_path: path.join(os.tmpdir(), 'outside.png') }),
    ).toThrow(/outside the current workspace/);
  });

  // 【補足】ターミナルが画像表示に未対応（available: false）のとき、EXECUTION_FAILED を返し、
  // モデル向け（llmContent）とユーザー向け（returnDisplay）の両方に「表示されなかった」旨が入ることを確認する。
  // ここでは Config スタブを差し替えるため tool を作り直している。
  it('reports a renderer failure to the model and TUI', async () => {
    const imagePath = path.join(workspace, 'pixel.png');
    await fs.writeFile(imagePath, PNG_1X1);
    tool = new DisplayImageTool({
      getTargetDir: () => workspace,
      getWorkspaceContext: () => ({
        isPathWithinWorkspace: () => true,
      }),
      getTerminalImageRenderSupport: async () => ({
        available: false,
        reason:
          'No compatible native image protocol was detected, and chafa is not installed.',
      }),
    } as unknown as Config);

    const result = await tool
      .build({ file_path: imagePath })
      .execute(new AbortController().signal);

    expect(result.error?.type).toBe(ToolErrorType.EXECUTION_FAILED);
    expect(result.llmContent).toContain('The image was not displayed');
    expect(result.returnDisplay).toContain('The image was not displayed');
    expect(result.returnDisplay).not.toHaveProperty('type', 'terminal_image');
  });

  it('rejects missing files and directories', async () => {
    const missing = await tool
      .build({ file_path: path.join(workspace, 'missing.png') })
      .execute(new AbortController().signal);
    expect(missing.error?.type).toBe(ToolErrorType.FILE_NOT_FOUND);

    const directory = await tool
      .build({ file_path: workspace })
      .execute(new AbortController().signal);
    expect(directory.error?.type).toBe(ToolErrorType.TARGET_IS_DIRECTORY);
  });

  // 【補足】拡張子が .png でも中身が GIF なら INVALID_TOOL_PARAMS（シグネチャで判定している）。
  // サイズ上限は truncate() で中身の無い大きなファイルを作って確認し、FILE_TOO_LARGE となる。
  it('rejects non-PNG and oversized files', async () => {
    const textPath = path.join(workspace, 'not-an-image.png');
    await fs.writeFile(textPath, Buffer.from(`GIF89a${'x'.repeat(32)}`));
    const nonPng = await tool
      .build({ file_path: textPath })
      .execute(new AbortController().signal);
    expect(nonPng.error?.type).toBe(ToolErrorType.INVALID_TOOL_PARAMS);

    const largePath = path.join(workspace, 'large.png');
    const handle = await fs.open(largePath, 'w');
    await handle.truncate(MAX_TERMINAL_IMAGE_BYTES + 1);
    await handle.close();
    const oversized = await tool
      .build({ file_path: largePath })
      .execute(new AbortController().signal);
    expect(oversized.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
  });

  // 【補足】PNG シグネチャ 8 バイトだけで以降（IHDR チャンク等）が無い壊れたファイルも拒否されることを確認する。
  it('rejects a truncated PNG header', async () => {
    const truncatedPath = path.join(workspace, 'truncated.png');
    await fs.writeFile(truncatedPath, Buffer.from('89504e470d0a1a0a', 'hex'));

    const result = await tool
      .build({ file_path: truncatedPath })
      .execute(new AbortController().signal);

    expect(result.error?.type).toBe(ToolErrorType.INVALID_TOOL_PARAMS);
  });
});
