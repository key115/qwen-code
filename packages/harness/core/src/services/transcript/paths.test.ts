/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalizeTranscriptPath } from './paths.js';

// 【補足】このファイルの役割: paths.ts の canonicalizeTranscriptPath（transcript ファイルパスの正規化）の単体テスト。
// WriterCoordinator（append-coordinator.ts）は正規化したパスをキーにして「1 ファイル = 1 書き込みチャネル」を保証している。
// シンボリックリンク経由の別名パスが別キーになると、同じファイルに 2 つのチャネルから無秩序に追記されてしまう。
// まだ存在しないファイル（nested/ ディレクトリも未作成）でも、存在する上位ディレクトリまで実体パス（realpath）に解決して同じキーにできることを確認する。
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('canonicalizeTranscriptPath', () => {
  it('maps symlink aliases of a not-yet-created transcript to one path key', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'transcript-paths-'));
    tempDirs.push(root);
    const realDirectory = path.join(root, 'real');
    const aliasDirectory = path.join(root, 'alias');
    await fs.mkdir(realDirectory);
    await fs.symlink(realDirectory, aliasDirectory, 'dir');

    const realPath = path.join(realDirectory, 'nested', 'session.jsonl');
    const aliasPath = path.join(aliasDirectory, 'nested', 'session.jsonl');

    await expect(canonicalizeTranscriptPath(aliasPath)).resolves.toBe(
      await canonicalizeTranscriptPath(realPath),
    );
  });
});
