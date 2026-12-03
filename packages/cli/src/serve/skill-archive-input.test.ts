/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: skill-archive-input.ts の acquireSkillArchive()（スキル ZIP を安全に一時ファイルへ
// コピーし SHA-256 を計算する。routes/skill-archive-install.ts から呼ばれる）の単体テスト。
// 実ファイルを一時ディレクトリに作り、次を検証する:
// - 元パスが差し替えられても独立したコピーが残り、ハッシュ照合（大文字小文字無視）が効くこと
// - ハッシュ不一致・シンボリックリンク・ディレクトリの拒否
// - コピー中の切り詰め/改変の検出とファイルハンドルのクローズ
// - サイズ上限ちょうどは受理、1 バイト超過は 413 で拒否
// - 中断（AbortSignal）でストリーム受信を止めること
// 失敗時に一時ディレクトリが残らないことは、fs.mkdtemp をスパイして作られたパスに access して確認する。

import { createHash } from 'node:crypto';
import {
  promises as fs,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { acquireSkillArchive } from './skill-archive-input.js';
import { MAX_SKILL_ARCHIVE_BYTES } from './workspace-skill-management.js';

// 【補足】テストで作った一時ディレクトリ。afterEach でスパイを元に戻し、まとめて削除する。
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});
// 【補足】'original' という内容の source.zip を一時ディレクトリに作り、そのパスを返す
// （ZIP として正しい必要はなく、コピーとハッシュの検証だけが目的）。
async function fixture() {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'skill-input-test-'),
  );
  directories.push(directory);
  const file = path.join(directory, 'source.zip');
  await fs.writeFile(file, 'original');
  return file;
}

describe('owned Skill archives', () => {
  // 【補足】コピー取得後に元ファイルを削除・別内容で作り直しても、取得したコピーは元の内容のまま
  // （借用パスではなく独立した所有コピー）であること。期待ハッシュを大文字で渡しても一致判定され、
  // 戻り値の sha256 は小文字であること。dispose() でコピーだけが消え、元パスの新ファイルは残ること。
  it('keeps a verified independent copy after the borrowed path is replaced', async () => {
    const file = await fixture();
    const expected = createHash('sha256').update('original').digest('hex');
    const owned = await acquireSkillArchive(
      { type: 'zip-file', path: file, sha256: expected.toUpperCase() },
      new AbortController().signal,
    );
    await fs.unlink(file);
    await fs.writeFile(file, 'replacement');
    expect(owned.sha256).toBe(expected);
    await expect(fs.readFile(owned.path, 'utf8')).resolves.toBe('original');
    await owned.dispose();
    await expect(fs.readFile(file, 'utf8')).resolves.toBe('replacement');
    await expect(fs.access(owned.path)).rejects.toThrow();
  });

  // 【補足】期待ハッシュと一致しなければ skill_archive_digest_mismatch で拒否し、入力ファイルは変更されず、
  // 作成された一時ディレクトリも削除されていること。`mock.results[0]!.value` は最初の mkdtemp 呼び出しが
  // 返した Promise（`!` は undefined でないことを型チェッカーに伝える非 null アサーション）。
  it('rejects a digest mismatch without changing the input', async () => {
    const file = await fixture();
    const mkdtemp = vi.spyOn(fs, 'mkdtemp');
    await expect(
      acquireSkillArchive(
        { type: 'zip-file', path: file, sha256: '0'.repeat(64) },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'skill_archive_digest_mismatch' });
    await expect(fs.readFile(file, 'utf8')).resolves.toBe('original');
    await expect(
      fs.access(await mkdtemp.mock.results[0]!.value),
    ).rejects.toThrow();
  });

  // 【補足】シンボリックリンクやディレクトリを指すパスは invalid_skill_source で拒否すること
  // （リンク経由で意図しないファイルを読ませる攻撃を防ぐ）。
  it('rejects a symbolic link and a directory', async () => {
    const file = await fixture();
    const link = `${file}.link`;
    await fs.symlink(file, link);
    for (const input of [link, path.dirname(file)]) {
      await expect(
        acquireSkillArchive(
          { type: 'zip-file', path: input },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: 'invalid_skill_source' });
    }
  });

  // 【補足】コピー中に元ファイルが切り詰められたり書き換えられたりしたら skill_archive_changed で拒否すること。
  // fs.open をスパイして本物のハンドルを返しつつ createReadStream を横取りし、最初のデータ受信時に
  // ファイルを変更する。開いたハンドルがすべて閉じられ（fd === -1）、一時ディレクトリも消えていることを確認する。
  // 'modified' では utimesSync で更新時刻も変え、サイズや時刻による変更検出が働くようにしている【推測】。
  it.each(['truncated', 'modified'])(
    'rejects a source %s during copying and closes its handle',
    async (change) => {
      const file = await fixture();
      const mkdtemp = vi.spyOn(fs, 'mkdtemp');
      const open = fs.open.bind(fs);
      const handles: Array<Awaited<ReturnType<typeof fs.open>>> = [];
      vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args);
        handles.push(handle);
        const stream = handle.createReadStream.bind(handle);
        vi.spyOn(handle, 'createReadStream').mockImplementation((options) => {
          const result = stream(options);
          result.once('data', () => {
            if (change === 'truncated') truncateSync(file, 0);
            else {
              writeFileSync(file, 'modified');
              utimesSync(file, 1, 1);
            }
          });
          result.pause();
          return result;
        });
        return handle;
      });
      await expect(
        acquireSkillArchive(
          { type: 'zip-file', path: file },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: 'skill_archive_changed' });
      expect(handles.every((handle) => handle.fd === -1)).toBe(true);
      await expect(
        fs.access(await mkdtemp.mock.results[0]!.value),
      ).rejects.toThrow();
    },
  );

  // 【補足】境界値テスト。上限ちょうどのバイト数は受理され、1 バイト超過は HTTP 413（Payload Too Large）の
  // skill_archive_too_large で拒否され、一時ディレクトリも残らないこと。
  it('accepts exactly the raw limit and rejects one more actual byte', async () => {
    // 【補足】指定サイズのゼロ埋めデータを 64 KiB ずつ流す Readable を作る。ジェネレーター関数（function*）で
    // 遅延生成するので、50 MiB 級でもメモリを一度に確保しない。
    function bytes(size: number) {
      return Readable.from(
        (function* () {
          let remaining = size;
          while (remaining > 0) {
            const length = Math.min(remaining, 65536);
            remaining -= length;
            yield Buffer.alloc(length);
          }
        })(),
      );
    }
    const accepted = await acquireSkillArchive(
      bytes(MAX_SKILL_ARCHIVE_BYTES),
      new AbortController().signal,
    );
    expect((await fs.stat(accepted.path)).size).toBe(MAX_SKILL_ARCHIVE_BYTES);
    await accepted.dispose();
    const mkdtemp = vi.spyOn(fs, 'mkdtemp');
    await expect(
      acquireSkillArchive(
        bytes(MAX_SKILL_ARCHIVE_BYTES + 1),
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      code: 'skill_archive_too_large',
      statusCode: 413,
    });
    await expect(
      fs.access(await mkdtemp.mock.results[0]!.value),
    ).rejects.toThrow();
  });

  // 【補足】受信中に AbortController.abort() が呼ばれたら AbortError で中断し、一時ディレクトリが削除されること。
  // read() で 1 KiB 送った直後に abort して、ストリーム受信の途中での中断を再現する。
  it('stops a live receive on cancellation', async () => {
    const mkdtemp = vi.spyOn(fs, 'mkdtemp');
    const controller = new AbortController();
    const source = new Readable({
      read() {
        this.push(Buffer.alloc(1024));
        controller.abort();
      },
    });
    await expect(
      acquireSkillArchive(source, controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    source.destroy();
    await expect(
      fs.access(await mkdtemp.mock.results[0]!.value),
    ).rejects.toThrow();
  });
});
