/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: file-worker-runner.ts の runFileWorker()（サンドボックス内で動くファイル書き込みワーカー）の
// 結合テスト。実際の一時ディレクトリに対して、エンコードした書き込み要求をストリームとして流し込み、
// 応答 JSON・終了コード・ディスク上の結果を確認する。サンドボックス自体（bwrap/Landlock）は使わない。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { getSandboxFileVersion } from './file-version.js';
import { encodeSandboxWriteRequest } from './file-worker-protocol.js';
import { runFileWorker } from './file-worker-runner.js';

describe('sandbox file worker', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'file-worker-'));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  // 【補足】テスト用ヘルパー。要求を file-worker-protocol.ts の形式（JSON ヘッダー行 + 本文バイト列）に
  // エンコードし、Readable.from() で stdin 相当のストリームにして runFileWorker に渡す。
  // 応答は 1 行 JSON なのでパースして返す。Parameters<typeof f>[0] は「関数 f の第 1 引数の型」を取り出す型演算。
  const run = async (
    request: Parameters<typeof encodeSandboxWriteRequest>[0],
  ) => {
    let reply = '';
    const exitCode = await runFileWorker(
      Readable.from([encodeSandboxWriteRequest(request)]),
      (value) => {
        reply += value;
      },
    );
    return { exitCode, reply: JSON.parse(reply) as Record<string, unknown> };
  };

  // 【補足】存在しない親ディレクトリ（nested/）が自動作成されること、および本文が文字列変換されず
  // バイナリのまま書かれること（0x00・0xff など非 UTF-8 バイトも壊れない）を確認する。
  // expected: null は「ファイルがまだ存在しないこと」を期待する新規作成の指定。
  it('creates missing parents and preserves binary bytes', async () => {
    const destination = path.join(root, 'nested', 'file');
    const content = Buffer.from([0, 0xff, 10]);
    await expect(
      run({ operation: 'write', destination, expected: null, content }),
    ).resolves.toEqual({ exitCode: 0, reply: { ok: true } });
    expect(readFileSync(destination)).toEqual(content);
  });

  // 【補足】楽観的ロックの基本動作: バージョン記録後に外部で変更されたファイルには書き込まず ESTALE で失敗する。
  // 失敗時にファイル内容が変わらないこと、atomicWriteFile の一時ファイルがディレクトリに残らないこと
  // （readdirSync が 'file' だけを返す）も確認し、ゴミファイルを残さないことを保証する。
  it('rejects a stale target without changing bytes or leaving a temp file', async () => {
    const destination = path.join(root, 'file');
    writeFileSync(destination, 'first');
    const expected = getSandboxFileVersion(destination);
    writeFileSync(destination, 'external change');
    const result = await run({
      operation: 'write',
      destination,
      expected,
      content: Buffer.from('replacement'),
    });
    expect(result).toMatchObject({
      exitCode: 1,
      reply: { ok: false, code: 'ESTALE' },
    });
    expect(readFileSync(destination, 'utf8')).toBe('external change');
    expect(readdirSync(root)).toEqual(['file']);
  });
});
