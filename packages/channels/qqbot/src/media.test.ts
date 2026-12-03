// 【補足】このファイルの役割: media.ts（QQ から届いた添付ファイルの種類判定とダウンロード）の単体テスト。
// 本番では QQChannel.ts の受信処理（inboundMedia 周辺）が classifyQQAttachment() で添付の種類を決め、
// downloadQQAttachment() で本体を取得してエージェントへ画像・ファイルとして渡す。
// 添付 URL は外部（QQ サーバー）から送られてくる値なので、ここでは特にセキュリティ上の防御を確認する:
//  - https 以外の URL や許可リスト外のホストへは fetch しない（SSRF = サーバーに任意の URL を
//    取得させる攻撃の防止）
//  - リダイレクトを禁止する（許可ホストから外部ホストへ飛ばされるのを防ぐ）
//  - サイズ上限を超えたら途中で打ち切る（メモリ枯渇の防止）
//  - MIME 型は申告値より実データの先頭バイト（マジックナンバー）を優先する
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  QQ_FILE_MAX_BYTES,
  QQ_IMAGE_MAX_BYTES,
  QQ_VIDEO_MAX_BYTES,
  QQ_VOICE_MAX_BYTES,
  classifyQQAttachment,
  downloadQQAttachment,
} from './media.js';

// 【補足】テストで使う URL。ALLOWED_URL は許可サフィックス '.qq.com.cn' に一致するホスト、
// VOICE_WAV_URL は音声変換済み WAV を配信する完全一致許可ホスト qqbot.ugcimg.cn。
const ALLOWED_URL = 'https://multimedia.nt.qq.com.cn/download?fileid=abc';
const VOICE_WAV_URL = 'https://qqbot.ugcimg.cn/download?fileid=voice-wav';

// 【補足】各形式のファイル先頭バイト（マジックナンバー）。PNG は 89 50 4E 47...、JPEG は FF D8 FF、
// GIF は "GIF8"、MP4 は 4 バイト目以降が "ftyp"、WAV は "RIFF....WAVE"。
// media.ts の sniffImageMime() は画像（PNG/JPEG/GIF 等）だけを判定する点に注意。
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const GIF_BYTES = Buffer.from([0x47, 0x49, 0x46, 0x38]);
const MP4_BYTES = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
const WAV_BYTES = Buffer.from('RIFF....WAVEfmt ');

// 【補足】グローバルな fetch を差し替えるヘルパー。vi.stubGlobal() で Node.js 組み込みの
// fetch をモック関数に置き換え、実際のネットワーク通信をせずに任意の Response を返させる。
// 戻り値のモックで「fetch が呼ばれたか・どんな引数で呼ばれたか」を後から検証できる。
function stubFetch(impl: () => Response | Promise<Response>) {
  const fetchMock = vi.fn(impl);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

// 【補足】各テスト後に stubGlobal で差し替えた fetch を元に戻し、他のテストへ影響させない。
afterEach(() => {
  vi.unstubAllGlobals();
});

// 【補足】QQ の content_type 文字列から添付の種類（image / video / file / voice）を判定する処理のテスト。
// 'file' と 'voice' は MIME 型ではなく QQ 独自の値。
describe('classifyQQAttachment', () => {
  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // 各行が [入力, 期待値] で、テスト名の %s に順に埋め込まれる。
  it.each([
    ['image/jpeg', 'image'],
    ['image/png', 'image'],
    ['image/gif', 'image'],
    ['video/mp4', 'video'],
    ['file', 'file'],
    ['voice', 'voice'],
  ])('classifies %s as %s', (contentType, expected) => {
    expect(classifyQQAttachment(contentType)).toBe(expected);
  });

  // 【補足】汎用バイナリ（application/octet-stream）や content_type 無しは対象外として
  // undefined を返すこと（＝呼び出し元で添付として扱われないこと）を確認する。
  it.each(['application/octet-stream', undefined])(
    'ignores %s',
    (contentType) => {
      expect(classifyQQAttachment(contentType)).toBeUndefined();
    },
  );
});

// 【補足】添付ダウンロード処理 downloadQQAttachment(url, maxBytes, declaredContentType?) のテスト群。
describe('downloadQQAttachment', () => {
  // 【補足】http:// の URL は fetch する前に拒否されることを確認する（通信内容の盗聴・改ざん防止）。
  // fetchMock が一度も呼ばれていないことまで確認するのが重要（検査より先に通信していないこと）。
  it.each([
    'http://multimedia.nt.qq.com.cn/download',
    'http://qqbot.ugcimg.cn/download?fileid=voice-wav',
  ])('rejects the non-https URL %s before fetching', async (url) => {
    const fetchMock = stubFetch(() => new Response(PNG_BYTES));

    await expect(downloadQQAttachment(url, QQ_IMAGE_MAX_BYTES)).rejects.toThrow(
      'must use https',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // 【補足】許可リスト外のホストを fetch 前に拒否することを確認する。よくある回避手口を網羅している:
  //  - 'evil-qq.com' / 'evil-qqbot.ugcimg.cn': 許可ドメイン名を含むが末尾一致しない
  //  - 'qq.com.evil.example': 許可ドメインを前方に置いた別ドメイン
  //  - 'multimedia.nt.qq.com.cn@evil.example': '@' より前はユーザー情報で、実際のホストは evil.example
  //  - 'multimedia.nt.qq.com.cn.': 末尾ドット付き FQDN（サフィックス一致をすり抜ける表記）
  //  - 'other.ugcimg.cn' / 'evil.qqbot.ugcimg.cn': ugcimg.cn は完全一致の qqbot.ugcimg.cn だけ許可
  it.each([
    'https://evil.example.com/image.png',
    'https://evil-qq.com/image.png',
    'https://qq.com.evil.example/image.png',
    'https://multimedia.nt.qq.com.cn@evil.example/image.png',
    'https://multimedia.nt.qq.com.cn./image.png',
    'https://evil-qqbot.ugcimg.cn/download?fileid=voice-wav',
    'https://qqbot.ugcimg.cn.evil.example/download?fileid=voice-wav',
    'https://qqbot.ugcimg.cn@evil.example/download?fileid=voice-wav',
    'https://qqbot.ugcimg.cn./download?fileid=voice-wav',
    'https://other.ugcimg.cn/download?fileid=voice-wav',
    'https://evil.qqbot.ugcimg.cn/download?fileid=voice-wav',
  ])('rejects the non-allowlisted host in %s', async (url) => {
    const fetchMock = stubFetch(() => new Response(PNG_BYTES));

    await expect(downloadQQAttachment(url, QQ_IMAGE_MAX_BYTES)).rejects.toThrow(
      'host not allowed',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
  // 【補足】ホスト名の比較が大文字・小文字を区別しないこと（URL のホストは本来大小無視）を確認する。
  // 結果の MIME 型が PNG の先頭バイトから判定されていることも併せて見ている。

  it('accepts an uppercase allowlisted host', async () => {
    stubFetch(() => new Response(PNG_BYTES));

    const result = await downloadQQAttachment(
      'https://MULTIMEDIA.NT.QQ.COM.CN/download',
      QQ_IMAGE_MAX_BYTES,
    );

    expect(result.mimeType).toBe('image/png');
  });
  // 【補足】音声 CDN（qqbot.ugcimg.cn）から WAV を取得できることを確認する。
  // WAV は画像判定の対象外なので MIME は application/octet-stream になる。
  // また fetch に redirect: 'error' が渡されている（リダイレクトを許さない）ことも確認する。

  it('downloads converted-voice bytes from the exact voice CDN host', async () => {
    const fetchMock = stubFetch(() => new Response(WAV_BYTES));

    const result = await downloadQQAttachment(
      VOICE_WAV_URL,
      QQ_VOICE_MAX_BYTES,
    );

    expect(result.buffer.equals(WAV_BYTES)).toBe(true);
    expect(result.mimeType).toBe('application/octet-stream');
    expect(fetchMock).toHaveBeenCalledWith(
      VOICE_WAV_URL,
      expect.objectContaining({ redirect: 'error' }),
    );
  });

  // 【補足】完全一致ホストでも大文字表記を受け入れることを確認する。
  it('accepts an uppercase converted-voice host', async () => {
    stubFetch(() => new Response(WAV_BYTES));

    const result = await downloadQQAttachment(
      'https://QQBOT.UGCIMG.CN/download?fileid=voice-wav',
      QQ_VOICE_MAX_BYTES,
    );

    expect(result.buffer.equals(WAV_BYTES)).toBe(true);
  });

  // 【補足】HTTP ステータスが 2xx 以外ならステータスコード入りのエラーにすることを確認する。
  it('rejects a non-ok response with its status', async () => {
    stubFetch(() => new Response('nope', { status: 403 }));

    await expect(
      downloadQQAttachment(ALLOWED_URL, QQ_IMAGE_MAX_BYTES),
    ).rejects.toThrow('HTTP 403');
  });

  // 【補足】Content-Length ヘッダーで上限超えが分かった時点で、本体を読まずに拒否することを確認する。
  // （ここでは上限 8 バイトに対して申告 9 バイト）
  it('rejects a declared Content-Length over the cap', async () => {
    stubFetch(
      () => new Response(PNG_BYTES, { headers: { 'content-length': '9' } }),
    );

    await expect(downloadQQAttachment(ALLOWED_URL, 8)).rejects.toThrow(
      'declared size 9 exceeds 8 bytes',
    );
  });

  // 【補足】Content-Length が無くても、ストリームで読みながら合計が上限を超えた時点で打ち切ることを確認する。
  // ヘッダーは偽れるため、実際に受信したバイト数でも二重にチェックしている。
  it('rejects a streamed body over the cap', async () => {
    stubFetch(() => new Response(Buffer.alloc(9)));

    await expect(downloadQQAttachment(ALLOWED_URL, 8)).rejects.toThrow(
      'size exceeds 8 bytes',
    );
  });

  // 【補足】正常系: 本体のバッファがそのまま返り、サーバー申告の content-type（octet-stream）ではなく
  // 先頭バイトから判定した image/png が MIME として採用されることを確認する。
  it('returns the buffer and the sniffed image MIME', async () => {
    const fetchMock = stubFetch(
      () =>
        new Response(PNG_BYTES, {
          headers: { 'content-type': 'application/octet-stream' },
        }),
    );

    const result = await downloadQQAttachment(ALLOWED_URL, QQ_IMAGE_MAX_BYTES);

    expect(result.buffer.equals(PNG_BYTES)).toBe(true);
    expect(result.mimeType).toBe('image/png');
    expect(fetchMock).toHaveBeenCalledWith(
      ALLOWED_URL,
      expect.objectContaining({ redirect: 'error' }),
    );
  });

  // 【補足】JPEG / GIF もマジックナンバーから判定できることを確認する。
  it.each([
    ['image/jpeg', JPEG_BYTES],
    ['image/gif', GIF_BYTES],
  ])('sniffs %s from magic bytes', async (mimeType, bytes) => {
    stubFetch(() => new Response(bytes));

    const result = await downloadQQAttachment(ALLOWED_URL, QQ_IMAGE_MAX_BYTES);

    expect(result.mimeType).toBe(mimeType);
  });

  // 【補足】呼び出し元が申告した型（image/jpeg）より、実データから判定した型（image/png）を優先することを確認する。
  // 申告値は誤っていることがあり、LLM に誤った MIME で画像を渡すと読み込みに失敗するため。
  it('prefers the sniffed image MIME over the declared type', async () => {
    stubFetch(() => new Response(PNG_BYTES));

    const result = await downloadQQAttachment(
      ALLOWED_URL,
      QQ_IMAGE_MAX_BYTES,
      'image/jpeg',
    );

    expect(result.mimeType).toBe('image/png');
  });

  // 【補足】動画は先頭バイト判定の対象外なので、申告型が video/mp4 ならそれを採用することを確認する。
  it('reports video/mp4 for the declared video type', async () => {
    stubFetch(() => new Response(MP4_BYTES));

    const result = await downloadQQAttachment(
      ALLOWED_URL,
      QQ_VIDEO_MAX_BYTES,
      'video/mp4',
    );

    expect(result.buffer.equals(MP4_BYTES)).toBe(true);
    expect(result.mimeType).toBe('video/mp4');
  });

  // 【補足】画像として判定できない本体でも、申告型が image/* ならその値にフォールバックすることを確認する。
  it('falls back to the declared image type for an unrecognized body', async () => {
    stubFetch(() => new Response(Buffer.from('not an image')));

    const result = await downloadQQAttachment(
      ALLOWED_URL,
      QQ_IMAGE_MAX_BYTES,
      'image/jpeg',
    );

    expect(result.mimeType).toBe('image/jpeg');
  });

  // 【補足】申告型が無い場合、判定できない本体を video/mp4 と誤ってラベル付けしないことを確認する
  // （上限値に動画用の値を渡しても、それだけで動画扱いにはならない）。
  it('never labels an unrecognized body as video/mp4', async () => {
    stubFetch(() => new Response(Buffer.from('not an image')));

    const result = await downloadQQAttachment(ALLOWED_URL, QQ_VIDEO_MAX_BYTES);

    expect(result.mimeType).toBe('application/octet-stream');
  });

  // 【補足】QQ 独自の 'file' 型（docx 等の一般ファイル）は中身を解釈せず、
  // application/octet-stream（不透明なバイト列）として返すことを確認する。
  it('keeps a declared file type as opaque bytes under the file cap', async () => {
    const bytes = Buffer.from('PK\u0003\u0004docx-ish bytes');
    stubFetch(
      () => new Response(bytes, { headers: { 'content-type': 'file' } }),
    );

    const result = await downloadQQAttachment(
      ALLOWED_URL,
      QQ_FILE_MAX_BYTES,
      'file',
    );

    expect(result.buffer.equals(bytes)).toBe(true);
    expect(result.mimeType).toBe('application/octet-stream');
  });
});
