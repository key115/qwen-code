/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pluginArchiveFetch.ts の fetchArchiveSource()（ZIP アーカイブ形式の
// プラグイン取得元を、ダウンロード → SHA-256 検証 → 展開する処理）と、スキーマ PluginSourceSchema の
// archive 形式のテスト。ネットワークには出ず、global.fetch をモックして、テスト内で作った ZIP を返す。
// 検証の観点: 正常展開、ラッパーディレクトリの除去、ハッシュ不一致の拒否（改ざん対策）、
// サイズ上限超過の拒否、HTTP エラーの伝播。
import { BRAND_PLUGIN_META_DIR } from '../../config/brand.js';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
// 【補足】副作用だけを目的とした import。undici（Node の HTTP クライアント）の fetch を global.fetch へ
// 委譲するモックを登録し、テストで global.fetch を差し替えるだけで通信を横取りできるようにする。
import '../../test-utils/mock-undici-fetch-with-global.js';
import { createZipFromDirectory } from '../zipCache.js';
import { PluginSourceSchema } from '../schemas.js';
import {
  MAX_PLUGIN_ARCHIVE_BYTES,
  fetchArchiveSource,
} from './pluginArchiveFetch.js';

// 【補足】本物の fetch を退避し、afterEach で戻す。
const realFetch = global.fetch;
const tmpDirs: string[] = [];

async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `test-archive-${label}-`));
  tmpDirs.push(dir);
  return dir;
}

// 【補足】最小構成のプラグイン（plugin.json + skills/hello/SKILL.md）を一時ディレクトリに作って ZIP 化し、
// ZIP のバイト列とその SHA-256（16 進文字列）を返す。wrapper を指定すると、GitHub のリリース ZIP のように
// 全体を 1 つのディレクトリ（例: example-plugin-1.0.0/）で包んだ形にする。
async function buildPluginZip(options?: {
  wrapper?: string;
  name?: string;
  version?: string;
}): Promise<{ bytes: Uint8Array; sha256: string }> {
  const src = await tempDir('src');
  const root = options?.wrapper ? join(src, options.wrapper) : src;
  await mkdir(join(root, BRAND_PLUGIN_META_DIR), { recursive: true });
  await mkdir(join(root, 'skills', 'hello'), { recursive: true });
  await writeFile(
    join(root, BRAND_PLUGIN_META_DIR, 'plugin.json'),
    JSON.stringify({
      name: options?.name ?? 'example-plugin',
      version: options?.version ?? '1.0.0',
    }),
  );
  await writeFile(
    join(root, 'skills', 'hello', 'SKILL.md'),
    '---\nname: hello\ndescription: hi\n---\nhello',
  );
  const bytes = await createZipFromDirectory(src);
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

// 【補足】global.fetch を、指定のバイト列を本文とする 200 応答を返すモックに差し替える。
// 本文を ReadableStream（ストリーム）で返すことで、実際のダウンロードと同じくチャンク単位で読む処理を通す。
function respondWith(body: Uint8Array, headers?: Record<string, string>) {
  global.fetch = vi.fn().mockResolvedValue(
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body);
          controller.close();
        },
      }),
      { status: 200, headers },
    ),
  );
}

afterEach(async () => {
  global.fetch = realFetch;
  await Promise.all(
    tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});

// 【補足】zod スキーマのテスト。archive 形式の取得元は url と sha256（64 桁の 16 進）を持つ。
describe('PluginSourceSchema archive', () => {
  // 【補足】大文字のハッシュも受け付け、パース時に小文字へ正規化される（後の比較を単純にするため）。
  it('accepts an archive source and lowercases the digest', () => {
    const parsed = PluginSourceSchema.parse({
      source: 'archive',
      url: 'https://cdn.example.com/p.zip',
      sha256: 'ABCDEF'.repeat(10) + 'ABCD',
    });
    expect(parsed).toEqual({
      source: 'archive',
      url: 'https://cdn.example.com/p.zip',
      sha256: 'abcdef'.repeat(10) + 'abcd',
    });
  });

  // 【補足】16 進 64 桁でないハッシュは拒否。safeParse は例外を投げず success フラグで結果を返す。
  it('rejects a malformed digest', () => {
    expect(
      PluginSourceSchema.safeParse({
        source: 'archive',
        url: 'https://cdn.example.com/p.zip',
        sha256: 'not-a-hash',
      }).success,
    ).toBe(false);
  });
});

describe('fetchArchiveSource', () => {
  // 【補足】正常系: ZIP の直下にプラグインのファイルが並ぶ（フラットな）アーカイブを targetDir に展開できる。
  it('downloads, verifies and unpacks a flat archive into targetDir', async () => {
    const { bytes, sha256 } = await buildPluginZip();
    respondWith(bytes);
    const target = await tempDir('target');

    await fetchArchiveSource(
      { source: 'archive', url: 'https://cdn.example.com/p.zip', sha256 },
      target,
    );

    const manifest = JSON.parse(
      await readFile(join(target, BRAND_PLUGIN_META_DIR, 'plugin.json'), 'utf-8'),
    );
    expect(manifest.name).toBe('example-plugin');
    expect(existsSync(join(target, 'skills', 'hello', 'SKILL.md'))).toBe(true);
  });

  // 【補足】ZIP の中身が単一のラッパーディレクトリで包まれている場合、その 1 階層を取り除いて展開する
  // （targetDir 直下に plugin.json が来るようにする。ラッパー名のディレクトリは作られない）。
  it('strips a single wrapper directory', async () => {
    const { bytes, sha256 } = await buildPluginZip({
      wrapper: 'example-plugin-1.0.0',
    });
    respondWith(bytes);
    const target = await tempDir('target');

    await fetchArchiveSource(
      { source: 'archive', url: 'https://cdn.example.com/p.zip', sha256 },
      target,
    );

    expect(existsSync(join(target, BRAND_PLUGIN_META_DIR, 'plugin.json'))).toBe(true);
    expect(existsSync(join(target, 'example-plugin-1.0.0'))).toBe(false);
  });

  // 【補足】ハッシュが一致しなければ「SHA256 mismatch」で失敗し、targetDir には一切手を付けない
  // （既存の sentinel ファイルが残っている）。改ざんされたアーカイブで既存のインストールを壊さないため。
  it('rejects a SHA256 mismatch before touching targetDir', async () => {
    const { bytes } = await buildPluginZip();
    respondWith(bytes);
    const target = await tempDir('target');
    await writeFile(join(target, 'sentinel'), 'keep');

    await expect(
      fetchArchiveSource(
        {
          source: 'archive',
          url: 'https://cdn.example.com/p.zip',
          sha256: '0'.repeat(64),
        },
        target,
      ),
    ).rejects.toThrow(/SHA256 mismatch/);
    expect(existsSync(join(target, 'sentinel'))).toBe(true);
  });

  // 【補足】Content-Length ヘッダーが上限（MAX_PLUGIN_ARCHIVE_BYTES）を超えていれば、本文を読む前に拒否する。
  it('refuses oversized downloads from the Content-Length header', async () => {
    const { bytes, sha256 } = await buildPluginZip();
    respondWith(bytes, {
      'content-length': String(MAX_PLUGIN_ARCHIVE_BYTES + 1),
    });
    const target = await tempDir('target');

    await expect(
      fetchArchiveSource(
        { source: 'archive', url: 'https://cdn.example.com/p.zip', sha256 },
        target,
      ),
    ).rejects.toThrow(/too large/);
  });

  // 【補足】HTTP 404 などの失敗応答は、ステータスを含むエラーとして呼び出し元に伝える。
  it('surfaces HTTP failures', async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValue(new Response('gone', { status: 404 }));
    const target = await tempDir('target');

    await expect(
      fetchArchiveSource(
        {
          source: 'archive',
          url: 'https://cdn.example.com/p.zip',
          sha256: '0'.repeat(64),
        },
        target,
      ),
    ).rejects.toThrow(/HTTP 404/);
  });
});
