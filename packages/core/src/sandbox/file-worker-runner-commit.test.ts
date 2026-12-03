/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: file-worker-runner.ts の runFileWorker() が、書き込みを確定（commit = 一時ファイルの rename）
// する直前にも、もう一度ファイルのバージョンを確認していることを検証するテスト。
// 最初の確認と実際の書き込みの間に別プロセスがファイルを変更する「競合（race condition）」を再現するため、
// atomicWriteFile をモックに差し替え、その中でファイルを書き換えてから assertCanCommit() を呼ぶ。
// file-worker-runner.test.ts と分かれているのは、こちらだけ atomicWriteFile をモックする必要があるため【推測】
// （vi.mock はファイル単位で効くので、本物を使うテストと同居できない）。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { getSandboxFileVersion } from './file-version.js';
import { encodeSandboxWriteRequest } from './file-worker-protocol.js';

// 【補足】vi.mock のファクトリから参照するので vi.hoisted() で import より先に作っておく。
const mockAtomicWriteFile = vi.hoisted(() => vi.fn());

vi.mock('../utils/atomicFileWrite.js', () => ({
  atomicWriteFile: mockAtomicWriteFile,
}));

import { runFileWorker } from './file-worker-runner.js';

describe('sandbox file worker commit check', () => {
  let root: string | undefined;

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  // 【補足】手順:
  // 1. 'first' と書いたファイルのバージョン（stat のスナップショット）を expected として記録。
  // 2. モックの atomicWriteFile 内で 'concurrent change' に書き換え（＝確認後・確定前に他者が変更した状況）、
  //    その後 runFileWorker から渡された options.assertCanCommit() を呼ぶ。
  // 3. 再確認でバージョン不一致が検出され ESTALE で失敗し、終了コード 1、ファイル内容は他者の変更のまま残ることを確認。
  // これが無いと、ユーザーがエディタで保存した直後の内容をエージェントの古い内容で上書きしてしまう恐れがある。
  it('rechecks the target immediately before commit', async () => {
    root = mkdtempSync(path.join(os.tmpdir(), 'file-worker-commit-'));
    const destination = path.join(root, 'file');
    writeFileSync(destination, 'first');
    const expected = getSandboxFileVersion(destination);
    mockAtomicWriteFile.mockImplementation(
      async (_destination, _content, options) => {
        writeFileSync(destination, 'concurrent change');
        options.assertCanCommit();
      },
    );
    // 【補足】ワーカーの応答（1 行 JSON）を文字列として溜める。Readable.from() で stdin 代わりのストリームを作って渡す。
    let reply = '';
    const exitCode = await runFileWorker(
      Readable.from([
        encodeSandboxWriteRequest({
          operation: 'write',
          destination,
          expected,
          content: Buffer.from('replacement'),
        }),
      ]),
      (value) => {
        reply += value;
      },
    );
    expect(exitCode).toBe(1);
    expect(JSON.parse(reply)).toMatchObject({ ok: false, code: 'ESTALE' });
    expect(readFileSync(destination, 'utf8')).toBe('concurrent change');
  });
});
