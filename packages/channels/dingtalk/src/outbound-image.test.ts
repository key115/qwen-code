// 【補足】このファイルの役割: ./outbound-image.ts（エージェントの返信に含まれる `[IMAGE: /絶対パス]`
// マーカーを DingTalk にアップロードした画像の Markdown 表記 `![image](mediaId)` に置き換える仕組み）のテスト。
// - findImageMarkers / replaceImageMarkers: コード（``` ブロックや `インライン`）の中のマーカーは無視し、
//   それ以外のマーカーを出現位置どおりに置き換える
// - stripPartialImageMarker / sanitizeStreamingImageMarkers: ストリーミング表示中に、書きかけのマーカーや
//   ローカルパスを「[Image pending]」に隠す（利用者に PC のパスを見せない）
// - readValidatedImage: 許可ディレクトリ内の通常ファイルで、拡張子と中身（マジックナンバー）が一致し、
//   20MB 以下の画像だけを読む
// - uploadDingTalkImage: media/upload API への送信と、エラー時にアクセストークンを漏らさないこと
// 呼び出し元は ./DingtalkAdapter.ts の返信処理（ストリーミング表示と最終送信）。
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DingTalkMediaUploadError,
  findImageMarkers,
  readValidatedImage,
  replaceImageMarkers,
  sanitizeStreamingImageMarkers,
  stripPartialImageMarker,
  uploadDingTalkImage,
} from './outbound-image.js';

// 【補足】PNG ファイルの先頭シグネチャ（マジックナンバー: 0x89 'P' 'N' 'G' \r \n 0x1A \n）+ 1 バイト。
// 拡張子と中身の種類が一致するかの判定に使われる。
const PNG_DATA = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
]);

// 【補足】テストで作った一時ディレクトリを記録し、afterEach でまとめて削除する。
const testDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  testDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of testDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 【補足】マーカーの検出と置換。コード中の `[IMAGE: ...]` は「例示として書かれた文字列」なので
// 画像として扱ってはならない。
describe('outbound image markers', () => {
  // 【補足】通常行のマーカーだけが検出され、``` ブロック内・`インライン`・``ダブルバッククォート`` 内は
  // 検出されず、置換後もそのまま残ることを確認する。
  it('finds markers outside fenced and inline code', () => {
    const text = [
      'before',
      '[IMAGE: /tmp/real.png]',
      '```text',
      '[IMAGE: /tmp/fenced.png]',
      '```',
      '`[IMAGE: /tmp/inline.png]`',
      '``[IMAGE: /tmp/double-inline.png]``',
      'after',
    ].join('\n');

    const markers = findImageMarkers(text);

    expect(markers).toEqual([
      expect.objectContaining({ path: '/tmp/real.png' }),
    ]);
    expect(replaceImageMarkers(text, markers, ['![image](media-id)'])).toBe(
      [
        'before',
        '![image](media-id)',
        '```text',
        '[IMAGE: /tmp/fenced.png]',
        '```',
        '`[IMAGE: /tmp/inline.png]`',
        '``[IMAGE: /tmp/double-inline.png]``',
        'after',
      ].join('\n'),
    );
  });

  // 【補足】同じパスのマーカーが複数あっても、文字列検索ではなく「元テキスト上の位置」で置換する。
  // 1 行目（コード内）は対象外なので、2 行目→'first'、3 行目→'second' になる。
  it('replaces repeated markers by source position', () => {
    const text = [
      '`[IMAGE: /tmp/same.png]`',
      '[IMAGE: /tmp/same.png]',
      '[IMAGE: /tmp/same.png]',
    ].join('\n');
    const markers = findImageMarkers(text);

    expect(replaceImageMarkers(text, markers, ['first', 'second'])).toBe(
      ['`[IMAGE: /tmp/same.png]`', 'first', 'second'].join('\n'),
    );
  });
});

// 【補足】stripPartialImageMarker は、テキスト末尾に書きかけの '[IMAGE: ...' があればプレースホルダーに置き換える。
// 単なる '[' （配列添字やリンクの書き始め）まで消すと通常の文章が欠けるので、それは残す。
describe('partial image markers', () => {
  it('preserves a bare trailing bracket', () => {
    expect(stripPartialImageMarker('value is arr[')).toBe('value is arr[');
    expect(stripPartialImageMarker('see [1] and [')).toBe('see [1] and [');
  });

  it('still strips partial IMAGE prefixes', () => {
    expect(stripPartialImageMarker('see [I')).toBe('see [Image pending]');
    expect(stripPartialImageMarker('see [IMAGE: /tmp/pic.png')).toBe(
      'see [Image pending]',
    );
  });
});

// 【補足】ストリーミング途中の表示用テキストの無害化。完成したマーカーも未完成のマーカーも
// '[Image pending]' に置き換え、/Users/... のようなローカルパス（ユーザー名を含み得る）を表示させない。
describe('streaming image markers', () => {
  it('hides complete and incomplete visible image paths', () => {
    expect(
      sanitizeStreamingImageMarkers(
        'before [IMAGE: /Users/ben/private/image.png] after',
      ),
    ).toBe('before [Image pending] after');
    expect(
      sanitizeStreamingImageMarkers('before [IMAGE: /Users/ben/private/image'),
    ).toBe('before [Image pending]');
    expect(
      sanitizeStreamingImageMarkers('before [IMAGE: /Users/ben/[private/image'),
    ).toBe('before [Image pending]');
  });

  // 【補足】コード内の画像風テキストは、ストリーミング中も書き換えずにそのまま表示する。
  it('preserves image-like text inside code', () => {
    expect(
      sanitizeStreamingImageMarkers(
        [
          '`[IMAGE: /Users/ben/inline.png]`',
          '```text',
          '[IMAGE: /Users/ben/fenced.png]',
          '```',
        ].join('\n'),
      ),
    ).toBe(
      [
        '`[IMAGE: /Users/ben/inline.png]`',
        '```text',
        '[IMAGE: /Users/ben/fenced.png]',
        '```',
      ].join('\n'),
    );
  });
});

// 【補足】readValidatedImage(パス, { workspaceDir, temporaryDir }) の検証。許可ディレクトリの外・
// 種類の不一致・ディレクトリ・サイズ超過を例外で拒否する。
describe('readValidatedImage', () => {
  it('reads a regular image inside the workspace', () => {
    const workspace = makeTempDir('dingtalk-image-workspace-');
    const imagePath = join(workspace, 'image.png');
    writeFileSync(imagePath, PNG_DATA);

    expect(
      readValidatedImage(imagePath, {
        workspaceDir: workspace,
        temporaryDir: workspace,
      }),
    ).toMatchObject({
      fileName: 'image.png',
      mimeType: 'image/png',
      data: PNG_DATA,
    });
  });

  // 【補足】ワークスペース内に置いたシンボリックリンクが外部の画像を指していても、実体パスで判定して拒否する。
  it('rejects a symlink that escapes the allowed directories', () => {
    const workspace = makeTempDir('dingtalk-image-workspace-');
    const outside = makeTempDir('dingtalk-image-outside-');
    const outsideImage = join(outside, 'outside.png');
    const linkedImage = join(workspace, 'linked.png');
    writeFileSync(outsideImage, PNG_DATA);
    symlinkSync(outsideImage, linkedImage);

    expect(() =>
      readValidatedImage(linkedImage, {
        workspaceDir: workspace,
        temporaryDir: workspace,
      }),
    ).toThrow('outside allowed directories');
  });

  // 【補足】拡張子 .jpg なのに中身が PNG のように、拡張子と実データが食い違うファイルは拒否する。
  it('rejects extension and content mismatches', () => {
    const workspace = makeTempDir('dingtalk-image-workspace-');
    const imagePath = join(workspace, 'image.jpg');
    writeFileSync(imagePath, PNG_DATA);

    expect(() =>
      readValidatedImage(imagePath, {
        workspaceDir: workspace,
        temporaryDir: workspace,
      }),
    ).toThrow('Image type mismatch');
  });

  it('rejects directories', () => {
    const workspace = makeTempDir('dingtalk-image-workspace-');
    const imagePath = join(workspace, 'image.png');
    mkdirSync(imagePath);

    expect(() =>
      readValidatedImage(imagePath, {
        workspaceDir: workspace,
        temporaryDir: workspace,
      }),
    ).toThrow('Not a regular file');
  });

  // 【補足】truncateSync で 20MB + 1 バイトに伸ばし、ファイルを読み込む前（stat の段階）に拒否することを確認する。
  // 読んでから判定すると巨大ファイルでメモリを消費してしまう。
  it('rejects images larger than the upload limit before reading them', () => {
    const workspace = makeTempDir('dingtalk-image-workspace-');
    const imagePath = join(workspace, 'image.png');
    writeFileSync(imagePath, PNG_DATA);
    truncateSync(imagePath, 20 * 1024 * 1024 + 1);

    expect(() =>
      readValidatedImage(imagePath, {
        workspaceDir: workspace,
        temporaryDir: workspace,
      }),
    ).toThrow('Image too large');
  });
});

// 【補足】DingTalk の media/upload API へのアップロード。multipart/form-data（FormData）で 'media' フィールドに
// 画像を載せ、返ってきた media_id を返す。
describe('uploadDingTalkImage', () => {
  it('uploads a validated image and returns its MediaID', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(
          JSON.stringify({ errcode: 0, media_id: '@lAL-test-media-id' }),
          { status: 200 },
        ),
      );

    await expect(
      uploadDingTalkImage(
        {
          data: PNG_DATA,
          fileName: 'image.png',
          mimeType: 'image/png',
        },
        'access-token',
      ),
    ).resolves.toBe('@lAL-test-media-id');

    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(String(url)).toContain('/media/upload?');
    expect(String(url)).toContain('type=image');
    expect(init?.method).toBe('POST');
    expect(init?.body).toBeInstanceOf(FormData);
    const media = (init?.body as FormData).get('media');
    expect(media).toBeInstanceOf(Blob);
    expect((media as File).name).toBe('image.png');
  });

  // 【補足】40014 / 42001 はアクセストークンが無効・期限切れを表す DingTalk のエラーコード。
  // authFailure: true を付けた DingTalkMediaUploadError にし、呼び出し元がトークンを取り直して再試行できるようにする。
  it.each([40014, 42001])(
    'marks DingTalk token error %s as retryable authentication failure',
    async (errcode) => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ errcode, errmsg: 'expired' }), {
          status: 200,
        }),
      );

      const request = uploadDingTalkImage(
        {
          data: PNG_DATA,
          fileName: 'image.png',
          mimeType: 'image/png',
        },
        'access-token',
      );

      await expect(request).rejects.toMatchObject({
        name: DingTalkMediaUploadError.name,
        authFailure: true,
      });
    },
  );

  // 【補足】API のエラーメッセージ（errmsg）にトークン文字列が含まれていても、例外メッセージには出さない。
  it('does not include the access token in upload errors', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          errcode: 40035,
          errmsg: 'invalid secret-access-token',
        }),
        { status: 200 },
      ),
    );

    await expect(
      uploadDingTalkImage(
        {
          data: PNG_DATA,
          fileName: 'image.png',
          mimeType: 'image/png',
        },
        'secret-access-token',
      ),
    ).rejects.not.toThrow(/secret-access-token/);
  });

  // 【補足】fetch 自体の失敗（ネットワークエラー）のメッセージにはトークン付き URL が入ることがあるので、
  // それも伏せて投げ直すことを確認する。
  it('does not include a credential-bearing request URL in network errors', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new Error(
        'request to https://oapi.dingtalk.com/media/upload?access_token=secret-access-token failed',
      ),
    );

    await expect(
      uploadDingTalkImage(
        {
          data: PNG_DATA,
          fileName: 'image.png',
          mimeType: 'image/png',
        },
        'secret-access-token',
      ),
    ).rejects.not.toThrow(/secret-access-token/);
  });
});
