/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: zoom_image ツール（packages/core/src/tools/zoom-image.ts）の
// 「画像処理ライブラリ sharp のネイティブバイナリが読み込めない環境」での振る舞いを検証するテスト。
// sharp は packages/core/src/utils/image-view.ts の中で動的 import（`await import('sharp')`）される。
// 読み込みに失敗してもプロセス全体がクラッシュせず、LLM に「回復可能なツールエラー」として返ることを確かめる。
// 通常系のテストは同じディレクトリの zoom-image.test.ts（本物の sharp を使う）にある。
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { ToolErrorType } from './tool-error.js';
import { ZoomImageTool } from './zoom-image.js';

// Simulate a host where sharp's native binary is missing or incompatible
// (e.g. musl Linux without @img/sharp-linuxmusl-x64): the dynamic import in
// execute() must reject and surface a recoverable tool error. Kept in its own
// file because vi.mock('sharp') is file-scoped and would break the real-sharp
// fixtures used by zoom-image.test.ts.
//
// 日本語
// sharp のネイティブバイナリが存在しない／互換性がないホスト（例: @img/sharp-linuxmusl-x64 が
// 入っていない musl 系 Linux）を模擬する。execute() 内の動的 import は reject され、回復可能な
// ツールエラーとして表に出なければならない。vi.mock('sharp') はファイル単位で効くため、本物の sharp を
// 使う zoom-image.test.ts のフィクスチャを壊さないよう、このテストだけ別ファイルに分けている。
// 【補足】モックのファクトリ関数自体が throw するので、`import('sharp')` は必ず失敗する。
vi.mock('sharp', () => {
  throw new Error('sharp native binary missing');
});

// 【補足】各テストごとに一時ディレクトリを作り、Config は必要なメソッドだけを持つ偽オブジェクトで代用する。
// `as unknown as Config` は「型チェックを一旦外して Config として扱う」TypeScript のキャスト
// （Java のダウンキャストと違い実行時チェックは無い）。画像入力対応モデル（image: true）を装うことで、
// モデル非対応チェックを通過させ、sharp 読み込み処理まで到達させている。
describe('ZoomImageTool when sharp fails to load', () => {
  let root: string;
  let tool: ZoomImageTool;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'zoom-image-sharp-fail-'));
    const config = {
      getFileService: () => new FileDiscoveryService(root),
      getTargetDir: () => root,
      getEffectiveInputModalities: () => ({ image: true }),
    } as unknown as Config;
    tool = new ZoomImageTool(config);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  // 【補足】ファイル自体は存在しないが、sharp の import 失敗が先に起きる想定。
  // エラー種別が READ_CONTENT_FAILURE で、メッセージに "sharp" が含まれる（原因が分かる）ことを確認する。
  it('returns a recoverable error when the sharp module cannot be imported', async () => {
    const result = await tool
      .build({
        file_path: path.join(root, 'image.png'),
        x1: 0,
        y1: 0,
        x2: 1000,
        y2: 1000,
      })
      .execute(new AbortController().signal);

    expect(result.error).toMatchObject({
      type: ToolErrorType.READ_CONTENT_FAILURE,
    });
    expect(result.llmContent).toMatch(/sharp/i);
  });
});
