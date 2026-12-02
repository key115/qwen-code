/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./skill-source-download.ts（スキルを GitHub からダウンロードする処理。
// skill-management.ts の installManagedSkill から呼ばれる）の単体テスト。
// クライアント指定の URL をサーバー側で取得するため、SSRF（Server-Side Request Forgery）対策と
// 資源枯渇（解凍爆弾 decompression bomb）対策が主な検証観点。
// - extractFilesFromTarGz: tar.gz アーカイブ展開とサイズ上限
// - fetchAllowedGitHub: リダイレクトを 1 ホップずつ検証し、許可された GitHub ホスト・HTTPS 以外を拒否
// - downloadSkill: GitHub の SKILL.md URL からディレクトリ全体を取得
// グローバルの fetch は vi.stubGlobal で偽物に置き換え、実際のネットワーク通信は行わない。
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  downloadSkill,
  extractFilesFromTarGz,
  fetchAllowedGitHub,
} from './skill-source-download.js';

// 【補足】最小限の tar エントリ（512 バイトのヘッダー＋512 バイト境界に揃えたデータ）を手作りする。
// ヘッダーのオフセット 124 はファイルサイズ（8 進数文字列）、156 はエントリ種別（'0' = 通常ファイル）。
// チェックサムは書いていない（展開側の skill-source-download.ts はチェックサムを検証しないため問題ない）。
function tarEntry(name: string, content: string): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 'utf8');
  const size = Buffer.byteLength(content);
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'utf8');
  header.write('0', 156, 'utf8');
  const data = Buffer.alloc(Math.ceil(size / 512) * 512);
  data.write(content, 0, 'utf8');
  return Buffer.concat([header, data]);
}

// 【補足】1 エントリだけの tar を作り、終端マーカー（ゼロ埋め 1024 バイト）を付けて gzip 圧縮する。
function makeTarGz(name: string, content: string): Uint8Array {
  const tar = Buffer.concat([tarEntry(name, content), Buffer.alloc(1024)]);
  return new Uint8Array(gzipSync(tar));
}

// 【補足】Node の Buffer（プール上の一部を指すことがある）から、その範囲だけの ArrayBuffer を切り出す。
// fetch の Response.arrayBuffer() の戻り値を模倣するために使う。
function toArrayBuffer(buffer: Uint8Array): ArrayBuffer {
  return buffer.buffer.slice(
    buffer.byteOffset,
    buffer.byteOffset + buffer.byteLength,
  ) as ArrayBuffer;
}

// 【補足】vi.stubGlobal で差し替えた fetch をテストごとに元へ戻す。
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('extractFilesFromTarGz', () => {
  // 【補足】アーカイブ内の先頭ディレクトリ（repo-main/）を除いた上で、指定ディレクトリ（skills）配下の
  // ファイルだけを、そのディレクトリからの相対パスで取り出すこと。
  it('extracts files under the requested directory', async () => {
    const archive = makeTarGz('repo-main/skills/SKILL.md', 'hello skill');
    const files = await extractFilesFromTarGz(archive, 'skills');

    expect(files).toHaveLength(1);
    expect(files[0]!.relativePath).toBe('SKILL.md');
    expect(Buffer.from(files[0]!.content).toString('utf8')).toBe('hello skill');
  });

  // 【補足】圧縮サイズが上限を超えるアーカイブは解凍前に拒否する。
  it('rejects an archive whose compressed size exceeds the limit', async () => {
    await expect(
      extractFilesFromTarGz(new Uint8Array(64), 'skills', {
        maxCompressedBytes: 16,
      }),
    ).rejects.toThrowError(/exceeds the maximum allowed size/);
  });

  // 【補足】gzip として不正なデータは分かりやすいエラーメッセージで拒否する。
  it('rejects an archive that fails to decompress', async () => {
    await expect(
      extractFilesFromTarGz(new Uint8Array([1, 2, 3, 4, 5]), 'skills'),
    ).rejects.toThrowError(/Failed to decompress skill archive/);
  });

  // 【補足】解凍後のサイズ上限超過（解凍爆弾対策）を検証する。
  it('rejects an archive whose decompressed size exceeds the limit', async () => {
    const archive = makeTarGz('repo-main/skills/SKILL.md', 'x'.repeat(2048));
    await expect(
      extractFilesFromTarGz(archive, 'skills', {
        maxDecompressedBytes: 16,
      }),
    ).rejects.toThrowError(/Decompressed skill archive exceeds/);
  });
});

describe('fetchAllowedGitHub', () => {
  // 【補足】fetch の Response を最小限模倣する。location を渡すとリダイレクト応答（Location ヘッダー付き）になる。
  function fakeResponse(status: number, location?: string) {
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: {
        get: (key: string) =>
          key.toLowerCase() === 'location' && location ? location : null,
      },
    };
  }

  // 【補足】リダイレクトが無ければ応答をそのまま返す。
  it('returns the response directly when there is no redirect', async () => {
    const response = fakeResponse(200);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    await expect(
      fetchAllowedGitHub('https://raw.githubusercontent.com/a/b/main/SKILL.md'),
    ).resolves.toBe(response);
  });

  // 【補足】許可された GitHub の CDN ホスト（objects.githubusercontent.com）へのリダイレクトは追従する。
  // 自動リダイレクトに任せず自前で 1 ホップずつ fetch するので、fetch は 2 回呼ばれる。
  it('follows a redirect to an allowed GitHub CDN host', async () => {
    const final = fakeResponse(200);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        fakeResponse(302, 'https://objects.githubusercontent.com/x'),
      )
      .mockResolvedValueOnce(final);
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      fetchAllowedGitHub('https://codeload.github.com/a/b/tar.gz/main'),
    ).resolves.toBe(final);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // 【補足】許可外のホストや、許可ホストでも HTTP（非 HTTPS）へのリダイレクトは拒否する（SSRF・ダウングレード対策）。
  it.each(['https://evil.com/x', 'http://raw.githubusercontent.com/x'])(
    'rejects a redirect to %s',
    async (location) => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(fakeResponse(302, location)),
      );

      await expect(
        fetchAllowedGitHub('https://raw.githubusercontent.com/a/b/SKILL.md'),
      ).rejects.toThrow(/disallowed host/);
    },
  );

  // 【補足】リダイレクトのループ対策: 第 3 引数の上限（ここでは 2 回）を超えたらエラーにする。
  it('rejects when the redirect limit is exceeded', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          fakeResponse(302, 'https://raw.githubusercontent.com/loop'),
        ),
    );

    await expect(
      fetchAllowedGitHub('https://raw.githubusercontent.com/a', {}, 2),
    ).rejects.toThrow(/maximum number of redirects/);
  });

  // 【補足】相対パスの Location ヘッダーは現在の URL を基準に絶対 URL へ解決してから検証・取得する。
  it('resolves a relative Location against the current URL', async () => {
    const final = fakeResponse(200);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(fakeResponse(302, '/a/b/SKILL.md'))
      .mockResolvedValueOnce(final);
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      fetchAllowedGitHub('https://raw.githubusercontent.com/start'),
    ).resolves.toBe(final);
    expect(fetchMock.mock.calls[1]![0]).toBe(
      'https://raw.githubusercontent.com/a/b/SKILL.md',
    );
  });
});

describe('downloadSkill', () => {
  // 【補足】HTTP、GitHub 以外のホスト、'github.com.attacker.com' のように github.com を前方一致で装うホストを
  // すべて拒否すること（ホスト名を文字列の前方一致で判定するとすり抜けられるため）。
  it.each([
    'http://github.com/owner/repo/blob/main/skills/x/SKILL.md',
    'https://evil.com/owner/repo/blob/main/skills/x/SKILL.md',
    'https://github.com.attacker.com/owner/repo/blob/main/SKILL.md',
  ])('rejects the unsupported source %s', async (sourceUrl) => {
    await expect(downloadSkill(sourceUrl)).rejects.toThrow();
  });

  // 【補足】GitHub の blob URL（.../blob/main/skills/pptx/SKILL.md）から、GitHub Contents API で
  // ディレクトリを列挙し、各ファイルを download_url（raw.githubusercontent.com）から取得する流れを検証する。
  // API 呼び出しには GitHub 推奨の Accept ヘッダーと User-Agent が付くことも確認する。
  it('downloads every file from a GitHub skill directory', async () => {
    const skillContent =
      '---\nname: pptx\ndescription: Create slide decks\n---\nCreate slide decks\n';
    const editingContent = '# Editing guide\n';
    const directoryUrl =
      'https://api.github.com/repos/anthropics/skills/contents/skills/pptx?ref=main';
    const skillUrl =
      'https://raw.githubusercontent.com/anthropics/skills/main/skills/pptx/SKILL.md';
    const editingUrl =
      'https://raw.githubusercontent.com/anthropics/skills/main/skills/pptx/editing.md';
    const fetchMock = vi.fn(async (url: string) => {
      if (url === directoryUrl) {
        return {
          ok: true,
          status: 200,
          json: vi.fn().mockResolvedValue([
            {
              name: 'SKILL.md',
              path: 'skills/pptx/SKILL.md',
              type: 'file',
              download_url: skillUrl,
            },
            {
              name: 'editing.md',
              path: 'skills/pptx/editing.md',
              type: 'file',
              download_url: editingUrl,
            },
          ]),
        };
      }
      const content = url === skillUrl ? skillContent : editingContent;
      return {
        ok: true,
        status: 200,
        arrayBuffer: vi
          .fn()
          .mockResolvedValue(toArrayBuffer(Buffer.from(content))),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const skill = await downloadSkill(
      'https://github.com/anthropics/skills/blob/main/skills/pptx/SKILL.md',
    );

    expect(skill.skillContent).toBe(skillContent);
    expect(skill.files.map((file) => file.relativePath)).toEqual([
      'SKILL.md',
      'editing.md',
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      directoryUrl,
      expect.objectContaining({
        headers: expect.objectContaining({
          Accept: 'application/vnd.github+json',
          'User-Agent': 'qwen-code',
        }),
      }),
    );
  });
});
