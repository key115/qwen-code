/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ファイルワーカーとの通信形式（file-worker-protocol.ts）と、
// 楽観的ロック用のファイルバージョン（file-version.ts）のテスト。
// 通信形式は「JSON ヘッダー 1 行 + 生の本文バイト列」で、file-worker-client.ts がエンコードし、
// サンドボックス内の file-worker-runner.ts がデコードする。ここが壊れるとファイル内容の破損や
// 途中で切れた書き込みにつながるため、境界条件（チャンク分割・長さ不一致・巨大ヘッダー・不正値）を重点的に確認する。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  encodeSandboxWriteRequest,
  readSandboxWriteRequest,
  MAX_FILE_HEADER_BYTES,
} from './file-worker-protocol.js';
import {
  getSandboxFileVersion,
  assertSandboxFileVersion,
} from './file-version.js';

describe('sandbox file protocol and versions', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'file-protocol-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  // 【補足】エンコード→デコードの往復で要求が完全に元に戻ることを確認する。意地悪な条件をまとめて入れている:
  // - 本文 2MiB（大きなデータが複数チャンクに分かれても扱える）、0x00 や改行（10）を本文先頭に含める
  //   （本文中の改行をヘッダー終端と誤認しないことの確認）
  // - 宛先ファイル名に日本語（UTF-8 のマルチバイト文字）
  // - ストリームを「1 バイト目」「ヘッダーの残り」「改行以降」の 3 チャンクに分割して渡す
  //   （実際のパイプ入力はどこで区切られて届くか分からないため）
  // - expected に実在ファイルのバージョンを入れ、その JSON 往復も確認
  it('preserves raw bytes beyond 1 MiB across a split header', async () => {
    const target = path.join(root, 'versioned.txt');
    writeFileSync(target, 'old');
    const request = {
      operation: 'write' as const,
      destination: path.join(root, '世界.txt'),
      expected: getSandboxFileVersion(target),
      content: Buffer.alloc(2 * 1024 * 1024, 0xff),
    };
    request.content[0] = 0;
    request.content[1] = 10;
    const encoded = encodeSandboxWriteRequest(request);
    const split = encoded.indexOf(10);
    const decoded = await readSandboxWriteRequest(
      Readable.from([
        encoded.subarray(0, 1),
        encoded.subarray(1, split),
        encoded.subarray(split),
      ]),
    );
    expect(decoded).toEqual(request);
  });

  // 【補足】本文がヘッダーの contentLength より 1 バイト短い／長い場合はエラーにする。
  // 短い＝途中で切れた入力、長い＝余計なデータが混入した入力であり、どちらも書き込むとファイルが壊れるため。
  it.each([-1, 1])(
    'rejects a body whose length differs by %i',
    async (delta) => {
      const request = {
        operation: 'write' as const,
        destination: path.join(root, 'file'),
        expected: null,
        content: Buffer.from([0, 0xff, 10, 13]),
      };
      const encoded = encodeSandboxWriteRequest(request);
      const wire =
        delta < 0
          ? encoded.subarray(0, encoded.length - 1)
          : Buffer.concat([encoded, Buffer.from([0])]);
      await expect(
        readSandboxWriteRequest(Readable.from([wire])),
      ).rejects.toThrow('Truncated file worker body');
    },
  );

  // 【補足】ヘッダーが上限（16KiB）を超えた時点で、本文を読み進める前にエラーにすることを確認する。
  // async function*（非同期ジェネレーター）で入力を作り、2 つ目のチャンクが要求されたかを consumedBody で記録している。
  // 改行の無い巨大入力をすべてメモリに溜め込む DoS 的な状況を防ぐための早期打ち切り。
  it('rejects an oversized header before consuming the body', async () => {
    let consumedBody = false;
    async function* input() {
      yield Buffer.alloc(MAX_FILE_HEADER_BYTES + 1, 0x20);
      consumedBody = true;
      yield Buffer.from('body');
    }
    await expect(readSandboxWriteRequest(input())).rejects.toThrow('16 KiB');
    expect(consumedBody).toBe(false);
  });

  // 【補足】ヘッダーの各フィールドの検証: 空オブジェクト、相対パスの宛先、形式不正な expected、expected 欠落は拒否される。
  // 宛先を絶対パスに限定するのは、ワーカーの cwd に依存して意図しない場所へ書くのを防ぐため。%j は値を JSON で表示する指定。
  it.each([
    {},
    { operation: 'write', destination: 'relative', expected: null },
    { operation: 'write', destination: '/absolute', expected: {} },
    { operation: 'write', destination: '/absolute' },
  ])('rejects malformed metadata %j', async (header) => {
    await expect(
      readSandboxWriteRequest(
        Readable.from([Buffer.from(JSON.stringify(header) + '\n')]),
      ),
    ).rejects.toThrow('Invalid write request');
  });

  // 【補足】ファイルバージョンによる変更検出。記録直後は一致して例外が出ず、その後
  // - changed: 内容を書き換え（サイズ・mtime が変わる）
  // - replaced: 別ファイルを rename で差し替え（内容は同じ 'old' でも inode が変わる）
  // - removed: 削除
  // のいずれでも ESTALE になることを確認する。返されるバージョンが凍結（Object.freeze）されていることも確認。
  it.each(['changed', 'replaced', 'removed'] as const)(
    'detects a %s target',
    (change) => {
      const target = path.join(root, 'file');
      writeFileSync(target, 'old');
      const version = getSandboxFileVersion(target);
      expect(Object.isFrozen(version)).toBe(true);
      expect(() => assertSandboxFileVersion(target, version)).not.toThrow();
      if (change === 'changed') writeFileSync(target, 'longer');
      if (change === 'replaced') {
        const next = path.join(root, 'next');
        writeFileSync(next, 'old');
        renameSync(next, target);
      }
      if (change === 'removed') unlinkSync(target);
      expect(() => assertSandboxFileVersion(target, version)).toThrow(
        expect.objectContaining({ code: 'ESTALE' }),
      );
    },
  );

  // 【補足】「存在しない（null）」と記録したファイルが後から作られた場合も ESTALE（新規作成のつもりで他者のファイルを上書きしない）。
  // また、ディレクトリのバージョンは取れず EISDIR エラーになること（ファイルツールは通常ファイル専用）。
  it('detects a file appearing after preparation and rejects directories', () => {
    const target = path.join(root, 'file');
    expect(getSandboxFileVersion(target)).toBeNull();
    writeFileSync(target, 'external');
    expect(() => assertSandboxFileVersion(target, null)).toThrow(
      expect.objectContaining({ code: 'ESTALE' }),
    );
    expect(() => getSandboxFileVersion(root)).toThrow(
      expect.objectContaining({ code: 'EISDIR' }),
    );
  });
});
