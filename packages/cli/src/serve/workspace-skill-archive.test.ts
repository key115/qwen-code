/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspace-skill-management.ts の installWorkspaceSkill を、
// ZIP ソース（特にファイルとして保存済みの prepared-zip。アップロード経路は
// routes/skill-archive-install.ts）で呼んだときの安全ポリシーを検証するテスト。
// - ZIP 内パスの正規化・衝突検出、大文字小文字だけが違うパス（case alias）の扱い
// - 展開後サイズ 200MiB / エントリ数 4096 / ルート SKILL.md 32MiB の上限（ZIP 爆弾対策）
// - 中断（AbortSignal）時のストリーム停止とステージング削除、置き換え失敗時のロールバック
// archiver で実際に ZIP を作り、yauzl（ZIP 読み取りライブラリ）の内部をスパイして検証する。
import { createWriteStream, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import archiver from 'archiver';
import { ZipFile, type Entry } from 'yauzl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  installWorkspaceSkill,
  MAX_SKILL_ARCHIVE_ENTRIES,
  MAX_SKILL_ARCHIVE_EXPANDED_BYTES,
  MAX_SKILL_ARCHIVE_MANIFEST_BYTES,
  WorkspaceSkillRecoveryError,
} from './workspace-skill-management.js';

// 【補足】テスト中に作った一時ディレクトリ。afterEach でまとめて削除する。
// manifest は name: example を持つ最小の SKILL.md（フロントマター付き Markdown）。
const directories: string[] = [];
const manifest =
  '---\nname: example\ndescription: Example\n---\nInstructions.\n';
async function workspace() {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'skill-archive-test-'),
  );
  directories.push(directory);
  return directory;
}
// 【補足】指定エントリから ZIP ファイルを作るヘルパー。bytes 指定時はゼロ埋めのデータを
// ジェネレーター関数（function*）で 64KiB ずつ生成するストリームにし、巨大ファイルでも
// メモリに全量を載せずに書き込めるようにしている。
async function archive(
  files: Array<{ name: string; content?: string; bytes?: number }>,
) {
  const file = path.join(await workspace(), 'source.zip');
  const zip = archiver('zip', { zlib: { level: 1 } });
  const written = pipeline(zip, createWriteStream(file));
  for (const entry of files) {
    const content =
      entry.bytes === undefined
        ? (entry.content ?? '')
        : Readable.from(
            (function* () {
              let remaining = entry.bytes!;
              while (remaining > 0) {
                const size = Math.min(remaining, 65536);
                remaining -= size;
                yield Buffer.alloc(size);
              }
            })(),
          );
    zip.append(content, { name: entry.name });
  }
  await zip.finalize();
  await written;
  return file;
}
// 【補足】prepared-zip（ディスク上の ZIP ファイルパス）をソースとするインストール要求。
// `as const` はリテラル型（'workspace' など）として推論させ、ユニオン型の判別に合わせるため。
const request = (file: string) => ({
  name: 'example',
  scope: 'workspace' as const,
  source: { type: 'prepared-zip' as const, path: file },
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe('file-backed Skill ZIP policy', () => {
  // 【補足】ZIP バイナリ中のディレクトリ名 'fooX/' を 'foo//'（末尾区切りの重複）に書き換え、
  // base64 の zip ソースと prepared-zip の両方で、正規化されて foo/a.txt と衝突せずに
  // インストールできることを検証する。置換が 2 回なのはローカルヘッダーと中央ディレクトリ
  // （central directory）の両方にファイル名が記録されているため。
  it('accepts repeated trailing directory separators in both ZIP sources', async () => {
    const file = await archive([
      { name: 'SKILL.md', content: manifest },
      { name: 'fooX/' },
      { name: 'foo/a.txt', content: 'resource' },
    ]);
    const bytes = await fs.readFile(file);
    const originalName = Buffer.from('fooX/');
    let replacements = 0;
    for (
      let offset = bytes.indexOf(originalName);
      offset !== -1;
      offset = bytes.indexOf(originalName, offset + originalName.length)
    ) {
      bytes.write('foo//', offset);
      replacements += 1;
    }
    expect(replacements).toBe(2);
    await fs.writeFile(file, bytes);
    for (const source of [
      { type: 'zip' as const, contentBase64: bytes.toString('base64') },
      { type: 'prepared-zip' as const, path: file },
    ]) {
      const result = await installWorkspaceSkill(await workspace(), {
        ...request(file),
        source,
      });
      expect(
        await fs.readFile(
          path.join(path.dirname(result.installedPath!), 'foo/a.txt'),
          'utf8',
        ),
      ).toBe('resource');
    }
  });

  // 【補足】再インストール時に新しい内容の公開（.installing- からの rename）が失敗し、
  // さらに未公開の候補ディレクトリの削除まで失敗しても、旧インストールは復元され、
  // .backup- ディレクトリが残らないことを検証する（候補の削除失敗は致命的扱いしない）。
  it('restores the old installation even if cleaning an unpublished candidate fails', async () => {
    const root = await workspace();
    const file = await archive([{ name: 'SKILL.md', content: manifest }]);
    const installed = await installWorkspaceSkill(root, request(file));
    const rename = fs.rename.bind(fs);
    const remove = fs.rm.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(from).includes('.installing-'))
        throw new Error('publication failed');
      return rename(from, to);
    });
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (String(target).includes('.installing-'))
        throw new Error('candidate cleanup failed');
      return remove(target, options);
    });
    await expect(installWorkspaceSkill(root, request(file))).rejects.toThrow(
      'publication failed',
    );
    expect(await fs.readFile(installed.installedPath!, 'utf8')).toBe(manifest);
    expect(
      (await fs.readdir(root, { recursive: true })).some((entry) =>
        entry.includes('.backup-'),
      ),
    ).toBe(false);
  });

  // 【補足】70MiB の asset.bin を展開中にデータが流れ始めた時点で AbortController で中断し、
  // 1. インストールが 'stop extraction' で拒否される
  // 2. 読み取り中のエントリストリームが破棄（destroyed）され close まで済んでいる
  // 3. ステージング（.installing-）や SKILL.md が残らない
  // 4. 元の ZIP ファイル自体は削除されない
  // ことを検証する。yauzl の openReadStream をスパイしてストリームを捕まえている。
  it('stops a live entry stream before cancelled extraction returns and removes staging', async () => {
    const file = await archive([
      { name: 'SKILL.md', content: manifest },
      { name: 'asset.bin', bytes: 70 * 1024 * 1024 },
    ]);
    const root = await workspace();
    const controller = new AbortController();
    const streams: Readable[] = [];
    let closed = false;
    const open = ZipFile.prototype.openReadStream;
    vi.spyOn(ZipFile.prototype, 'openReadStream').mockImplementation(function (
      this: ZipFile,
      entry: Entry,
      callback: (error: Error | null, stream: Readable) => void,
    ) {
      return open.call(this, entry, (error, stream) => {
        if (stream && entry.fileName === 'asset.bin') {
          streams.push(stream);
          stream.once('data', () =>
            controller.abort(new Error('stop extraction')),
          );
          stream.once('close', () => {
            closed = true;
          });
        }
        callback(error, stream);
      });
    } as typeof ZipFile.prototype.openReadStream);
    await expect(
      installWorkspaceSkill(root, request(file), undefined, undefined, {
        signal: controller.signal,
      }),
    ).rejects.toThrow('stop extraction');
    expect(streams).toHaveLength(1);
    expect(streams[0].destroyed).toBe(true);
    expect(closed).toBe(true);
    expect(
      (await fs.readdir(root, { recursive: true })).some(
        (entry) => entry.includes('.installing-') || entry.endsWith('SKILL.md'),
      ),
    ).toBe(false);
    expect((await fs.stat(file)).isFile()).toBe(true);
  });

  // 【補足】同じパス（ファイル同士）や、ディレクトリとファイル/その子が衝突する ZIP は
  // invalid_skill_package で拒否されることを検証する。
  it.each([
    ['asset.bin', 'asset.bin'],
    ['assets/', 'assets'],
    ['assets/child.bin', 'assets'],
  ])('rejects conflicting native paths %s and %s', async (first, second) => {
    const file = await archive([
      { name: 'SKILL.md', content: manifest },
      { name: first, content: first.endsWith('/') ? '' : 'first' },
      { name: second, content: 'second' },
    ]);
    await expect(
      installWorkspaceSkill(await workspace(), request(file)),
    ).rejects.toMatchObject({ code: 'invalid_skill_package' });
  });

  // 【補足】ファイルシステムが大文字小文字を区別しない（macOS/Windows 既定など）かを
  // CaseProbe/caseprobe で事前に判定し、区別しない環境では Asset.bin と asset.bin の衝突を
  // 拒否、区別する環境では両方を別ファイルとして正しく書くことを検証する（上書き事故の防止）。
  it('does not overwrite files through filesystem case aliases', async () => {
    const root = await workspace();
    await fs.writeFile(path.join(root, 'CaseProbe'), 'probe');
    const aliases = await fs.access(path.join(root, 'caseprobe')).then(
      () => true,
      () => false,
    );
    const file = await archive([
      { name: 'SKILL.md', content: manifest },
      { name: 'Asset.bin', content: 'first' },
      { name: 'asset.bin', content: 'second' },
    ]);
    const operation = installWorkspaceSkill(root, request(file));
    if (aliases)
      await expect(operation).rejects.toMatchObject({
        code: 'invalid_skill_package',
      });
    else {
      const result = await operation;
      const directory = path.dirname(result.installedPath!);
      expect(await fs.readFile(path.join(directory, 'Asset.bin'), 'utf8')).toBe(
        'first',
      );
      expect(await fs.readFile(path.join(directory, 'asset.bin'), 'utf8')).toBe(
        'second',
      );
    }
  });

  // 【補足】prepared-zip では旧来の上限（1 ファイル 32MiB / 合計 64MiB）を超える資源も
  // インストールでき、入れ子の SKILL.md（資源扱い）もサイズ制限されないこと、
  // 一方で同じ内容を base64 の zip ソースで送ると skill_package_too_large になることを検証する。
  it('installs resources above both legacy limits, including nested resource manifests', async () => {
    const file = await archive([
      { name: 'wrapper/SKILL.md', content: manifest },
      { name: 'wrapper/assets/large.bin', bytes: 70 * 1024 * 1024 },
      { name: 'wrapper/assets/nested/SKILL.md', bytes: 33 * 1024 * 1024 },
    ]);
    const root = await workspace();
    const result = await installWorkspaceSkill(root, request(file));
    const installed = path.dirname(result.installedPath!);
    expect((await fs.stat(path.join(installed, 'assets/large.bin'))).size).toBe(
      70 * 1024 * 1024,
    );
    expect(
      (await fs.stat(path.join(installed, 'assets/nested/SKILL.md'))).size,
    ).toBe(33 * 1024 * 1024);
    await expect(
      installWorkspaceSkill(await workspace(), {
        name: 'example',
        scope: 'workspace',
        source: {
          type: 'zip',
          contentBase64: (await fs.readFile(file)).toString('base64'),
        },
      }),
    ).rejects.toMatchObject({ code: 'skill_package_too_large' });
  });

  // 【補足】展開後サイズ上限 200MiB ちょうどは成功、1 バイト超過は 413 で拒否されることを検証する
  // （境界値テスト）。
  it.each([0, 1])(
    'enforces the actual 200 MiB expanded ceiling at offset %s',
    async (over) => {
      const file = await archive([
        { name: 'SKILL.md', content: manifest },
        {
          name: 'asset.bin',
          bytes:
            MAX_SKILL_ARCHIVE_EXPANDED_BYTES -
            Buffer.byteLength(manifest) +
            over,
        },
      ]);
      const install = installWorkspaceSkill(await workspace(), request(file));
      if (over)
        await expect(install).rejects.toMatchObject({
          code: 'skill_package_too_large',
          statusCode: 413,
        });
      else
        await expect(install).resolves.toMatchObject({ skillName: 'example' });
    },
  );

  // 【補足】wrapper/ 配下の SKILL.md（正規化後にルートになる）が 32MiB を超える場合、
  // テキストとして読み込む（fs.readFile）前にサイズで拒否することを検証する（メモリ消費の防止）。
  it('checks the normalized root manifest size before reading it as text', async () => {
    const file = await archive([
      { name: 'wrapper/SKILL.md', bytes: MAX_SKILL_ARCHIVE_MANIFEST_BYTES + 1 },
    ]);
    const read = vi.spyOn(fs, 'readFile');
    await expect(
      installWorkspaceSkill(await workspace(), request(file)),
    ).rejects.toMatchObject({ code: 'skill_package_too_large' });
    expect(
      read.mock.calls.some(([file]) => String(file).endsWith('/SKILL.md')),
    ).toBe(false);
  });

  // 【補足】ルート SKILL.md がちょうど 32MiB なら受け付けることを検証する（境界値テスト）。
  it('accepts an exactly 32 MiB root manifest', async () => {
    const file = await archive([
      {
        name: 'SKILL.md',
        content:
          manifest +
          'x'.repeat(
            MAX_SKILL_ARCHIVE_MANIFEST_BYTES - Buffer.byteLength(manifest),
          ),
      },
    ]);
    await expect(
      installWorkspaceSkill(await workspace(), request(file)),
    ).resolves.toMatchObject({ skillName: 'example' });
  });

  // 【補足】エントリ数上限（4096）は、明示的なディレクトリエントリや __MACOSX メタデータも
  // フィルタ前に数える一方、パスから暗黙に作られる親ディレクトリは数えないことを検証する。
  // 上限ちょうどは成功し、1 件追加すると skill_too_many_files になる。
  it.each(['directories', 'metadata'])(
    'counts %s before filtering and does not count implicit parents',
    async (kind) => {
      const entries = [
        { name: 'SKILL.md', content: manifest },
        { name: 'implicit/parents/resource.txt', content: 'resource' },
        ...Array.from({ length: MAX_SKILL_ARCHIVE_ENTRIES - 2 }, (_, i) => ({
          name:
            kind === 'directories'
              ? `directory-${i}/`
              : `__MACOSX/ignored-${i}`,
          content: '',
        })),
      ];
      await expect(
        installWorkspaceSkill(
          await workspace(),
          request(await archive(entries)),
        ),
      ).resolves.toMatchObject({ skillName: 'example' });
      entries.push({
        name: kind === 'directories' ? 'one-more/' : '__MACOSX/one-more',
        content: '',
      });
      await expect(
        installWorkspaceSkill(
          await workspace(),
          request(await archive(entries)),
        ),
      ).rejects.toMatchObject({ code: 'skill_too_many_files' });
    },
  );

  // 【補足】無視対象の __MACOSX メタデータは展開せず、展開後サイズの予算にも計上しないため、
  // 上限超えのサイズでもインストールでき、結果に SKILL.md しか残らないことを検証する。
  it('does not inflate ignored metadata or charge it to the expanded budget', async () => {
    const file = await archive([
      { name: 'SKILL.md', content: manifest },
      { name: '__MACOSX/ignored', bytes: MAX_SKILL_ARCHIVE_EXPANDED_BYTES + 1 },
    ]);
    const result = await installWorkspaceSkill(
      await workspace(),
      request(file),
    );
    await expect(
      fs.readdir(path.dirname(result.installedPath!)),
    ).resolves.toEqual(['SKILL.md']);
  });

  // 【補足】公開（rename）後に世代が閉じて巻き戻しが走り、バックアップの復元にも失敗した場合、
  // WorkspaceSkillRecoveryError が返り retainedPaths にバックアップが含まれ、onCommitted は
  // 呼ばれないことを検証する。さらに後続のインストールがそのバックアップを消さないこと
  // （復旧用データを保護すること）も確認する。
  it('retains a failed rollback backup across a later installation', async () => {
    const root = await workspace();
    const file = await archive([{ name: 'SKILL.md', content: manifest }]);
    await installWorkspaceSkill(root, request(file));
    const rename = fs.rename.bind(fs);
    let published = false;
    const mocked = vi
      .spyOn(fs, 'rename')
      .mockImplementation(async (source, target) => {
        if (String(source).includes('.backup-'))
          throw new Error('restore failed');
        await rename(source, target);
        if (String(source).includes('.installing-')) published = true;
      });
    const committed = vi.fn();
    const error = await installWorkspaceSkill(
      root,
      request(file),
      undefined,
      () => {
        if (published)
          throw Object.assign(new Error('generation closed'), {
            name: 'WorkspaceGenerationClosedError',
          });
      },
      { onCommitted: committed },
    ).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(WorkspaceSkillRecoveryError);
    expect(committed).not.toHaveBeenCalled();
    if (!(error instanceof WorkspaceSkillRecoveryError)) throw error;
    const backup = error.retainedPaths.find((file) =>
      file.includes('.backup-'),
    )!;
    await expect(
      fs.readFile(path.join(backup, 'SKILL.md'), 'utf8'),
    ).resolves.toBe(manifest);
    mocked.mockRestore();
    await installWorkspaceSkill(root, request(file));
    await expect(
      fs.readFile(path.join(backup, 'SKILL.md'), 'utf8'),
    ).resolves.toBe(manifest);
  });

  // 【補足】beforePublish（公開直前のフック。ここまでは rename が起きていない）で中断されても、
  // 公開を受け付けた後なので処理を完遂し、onCommitted がバックアップ削除より前に
  // 呼ばれることを検証する（コミット記録 → 後片付けの順序保証）。
  it('finishes publication after admission and records commit before backup cleanup', async () => {
    const root = await workspace();
    const file = await archive([{ name: 'SKILL.md', content: manifest }]);
    await installWorkspaceSkill(root, request(file));
    const controller = new AbortController();
    const events: string[] = [];
    const committed = vi.fn(() => events.push('committed'));
    const rename = vi.spyOn(fs, 'rename');
    const rm = fs.rm.bind(fs);
    vi.spyOn(fs, 'rm').mockImplementation(async (...args) => {
      if (String(args[0]).includes('.backup-')) events.push('backup cleanup');
      return rm(...args);
    });
    await expect(
      installWorkspaceSkill(root, request(file), undefined, undefined, {
        signal: controller.signal,
        beforePublish: () => {
          expect(rename).not.toHaveBeenCalled();
          controller.abort();
        },
        onCommitted: committed,
      }),
    ).resolves.toMatchObject({ skillName: 'example' });
    expect(committed).toHaveBeenCalledOnce();
    expect(events).toEqual(['committed', 'backup cleanup']);
  });
});
