import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { markdownToPlainText } from './send.js';

// 【補足】このファイルの役割: send.ts（WeChat への送信処理）のテスト。
// - markdownToPlainText(): WeChat はマークダウンを表示できないので、エージェントの返答をプレーンテキストに変換する
// - sendText(): テキストメッセージ送信（api.ts の sendMessage を呼ぶ）
// - detectImageMime()/validateImagePath(): 送信する画像ファイルの形式判定と安全性チェック
//   （拡張子・実在・通常ファイル・20MB 上限・許可ディレクトリ内か・中身と拡張子の一致）
// - sendImage(): 「検証 → 読み込み → アップロード URL 取得 → AES 暗号化して CDN へアップロード → メッセージ送信」の一連の流れ
// 呼び出し元は WeixinAdapter.ts（エージェントの返答送信）。
// node:fs / node:os / node:crypto / ./api.js をモックし、実ファイルや通信に触れずに検証する。
// randomBytes は常に 0x42 埋めを返すので、ファイルキーや AES 鍵が決定的（予測可能な値）になる。

const {
  mockReadFileSync,
  mockStatSync,
  mockRealpathSync,
  mockGetUploadUrl,
  mockUploadToCdn,
  mockSendMessage,
  mockRandomBytes,
} = vi.hoisted(() => ({
  mockReadFileSync: vi.fn(),
  mockStatSync: vi.fn(),
  mockRealpathSync: vi.fn((p: string) => p),
  mockGetUploadUrl: vi.fn(),
  mockUploadToCdn: vi.fn(),
  mockSendMessage: vi.fn(),
  mockRandomBytes: vi.fn((size: number) => Buffer.alloc(size, 0x42)),
}));

// PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
// PNG のマジックバイト（ファイル先頭の識別用バイト列）: 89 50 4E 47 0D 0A 1A 0A
const PNG_HEADER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

vi.mock('node:os', () => ({
  tmpdir: () => '/tmp',
}));

// 【補足】fs は readFileSync/statSync/realpathSync を差し替え可能なモックにし、
// openSync/readSync/closeSync は「先頭 16 バイトを読むと PNG ヘッダーが返る」偽物にする
// （validateImagePath はファイル全体を読まず、先頭だけ読んでマジックバイトを確認するため）。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: mockReadFileSync,
    statSync: mockStatSync,
    realpathSync: mockRealpathSync,
    openSync: vi.fn(() => 42),
    readSync: vi.fn((_fd: number, buf: Buffer) => {
      PNG_HEADER.copy(buf);
      return PNG_HEADER.length;
    }),
    closeSync: vi.fn(),
  };
});

vi.mock('node:path', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:path')>();
  return { ...actual };
});

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    randomBytes: mockRandomBytes,
    randomUUID: () => 'test-uuid',
  };
});

vi.mock('./api.js', () => ({
  sendMessage: mockSendMessage,
  getUploadUrl: mockGetUploadUrl,
  uploadToCdn: mockUploadToCdn,
}));

// Use real encryptAesEcb / computeMd5 so tests catch padding mismatches.
// 本物の encryptAesEcb / computeMd5 を使い、パディング（padding）の不一致をテストで検出できるようにする。
// 【補足】send.js はモック設定後に動的 import（await import）している。vi.mock は巻き上げられるので
// 静的 import でも効くが、トップレベル await で読み込み順を明示している。
const { encryptAesEcb, computeMd5 } =
  await vi.importActual<typeof import('./media.js')>('./media.js');

const { sendText, sendImage, detectImageMime, validateImagePath } =
  await import('./send.js');

// 【補足】マークダウン記法（コードブロック、インラインコード、太字・斜体・取り消し線、見出し、リンク、画像、
// 引用、リスト記号、連続改行）がそれぞれ期待どおり除去・変換されることを 1 記法ずつ確認する。
// WeChat ではマークダウンが記号のまま表示されてしまうため、送信前にこの変換が必要になる。
describe('markdownToPlainText', () => {
  it('strips code blocks', () => {
    const input = '```js\nconst x = 1;\n```';
    expect(markdownToPlainText(input)).toBe('const x = 1;');
  });

  it('strips inline code', () => {
    expect(markdownToPlainText('use `npm install`')).toBe('use npm install');
  });

  it('strips bold', () => {
    expect(markdownToPlainText('**bold text**')).toBe('bold text');
  });

  it('strips italic', () => {
    expect(markdownToPlainText('*italic text*')).toBe('italic text');
    expect(markdownToPlainText('_italic text_')).toBe('italic text');
  });

  it('strips bold+italic', () => {
    expect(markdownToPlainText('***bold italic***')).toBe('bold italic');
  });

  it('strips strikethrough', () => {
    expect(markdownToPlainText('~~deleted~~')).toBe('deleted');
  });

  it('strips headings', () => {
    expect(markdownToPlainText('# Title\n## Subtitle')).toBe('Title\nSubtitle');
  });

  it('converts links to text (url)', () => {
    expect(markdownToPlainText('[click here](https://example.com)')).toBe(
      'click here (https://example.com)',
    );
  });

  it('converts image syntax to alt text', () => {
    const result = markdownToPlainText('![alt](https://img.png)');
    expect(result).toBe('[alt]');
  });

  it('strips blockquote markers', () => {
    expect(markdownToPlainText('> quoted text')).toBe('quoted text');
  });

  it('normalizes list markers', () => {
    expect(markdownToPlainText('* item 1\n- item 2')).toBe(
      '- item 1\n- item 2',
    );
  });

  it('collapses triple+ newlines', () => {
    expect(markdownToPlainText('a\n\n\n\nb')).toBe('a\n\nb');
  });

  it('trims result', () => {
    expect(markdownToPlainText('  \n hello \n  ')).toBe('hello');
  });

  it('handles double underscore bold', () => {
    expect(markdownToPlainText('__bold__')).toBe('bold');
  });

  it('handles complex markdown', () => {
    const input = '# Title\n\n**Bold** and *italic* with `code`\n\n> quote';
    const result = markdownToPlainText(input);
    expect(result).toContain('Title');
    expect(result).toContain('Bold');
    expect(result).toContain('italic');
    expect(result).toContain('code');
    expect(result).toContain('quote');
    expect(result).not.toContain('#');
    expect(result).not.toContain('**');
    expect(result).not.toContain('`');
  });
});

// 【補足】上流（チャネル共通層）で既に付与された "[fix_bug_2]" のような帰属ラベル（どのエージェント/セッションの
// 返答かを示す接頭辞）を、sendText が書き換えずにそのまま送ることを確認する。
// 【推測】"[...]" がマークダウンのリンク記法と誤認されて変換されないことの回帰テストでもある。
describe('sendText', () => {
  it('sends already-projected text without rewriting the attribution label', async () => {
    mockSendMessage.mockResolvedValue(undefined);

    await sendText({
      to: 'user-123',
      text: '[fix_bug_2] Here is the result.',
      baseUrl: 'https://api.example.com',
      token: 'token-abc',
      contextToken: 'ctx-456',
    });

    expect(mockSendMessage).toHaveBeenCalledWith(
      'https://api.example.com',
      'token-abc',
      expect.objectContaining({
        item_list: [
          expect.objectContaining({
            text_item: { text: '[fix_bug_2] Here is the result.' },
          }),
        ],
      }),
    );
  });
});

// 【補足】ファイル先頭のマジックバイトから画像の MIME タイプを判定する detectImageMime を検証する。
// 拡張子ではなく中身で判定するのは、拡張子を偽装したファイルを画像として送らないため。
describe('detectImageMime', () => {
  it('detects PNG magic bytes', () => {
    const buf = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    expect(detectImageMime(buf)).toBe('image/png');
  });

  it('detects GIF magic bytes', () => {
    const buf = Buffer.from([0x47, 0x49, 0x46]);
    expect(detectImageMime(buf)).toBe('image/gif');
  });

  it('detects WebP magic bytes (RIFF....WEBP)', () => {
    const buf = Buffer.from([
      0x52,
      0x49,
      0x46,
      0x46, // "RIFF"
      0x1a,
      0x00,
      0x00,
      0x00, // file size (little-endian) （ファイルサイズ、リトルエンディアン）
      0x57,
      0x45,
      0x42,
      0x50, // "WEBP"
    ]);
    expect(detectImageMime(buf)).toBe('image/webp');
  });

  it('does not misidentify a non-WebP RIFF container (e.g. WAV) as WebP', () => {
    // WAV is also a RIFF container; only bytes 8-11 distinguish it from WebP.
    // WAV も RIFF コンテナ形式なので、WebP と区別できるのは 8〜11 バイト目だけ。
    // 【補足】先頭 4 バイトの "RIFF" だけで WebP と判定すると、音声ファイルを画像として送ってしまう。
    const buf = Buffer.from([
      0x52,
      0x49,
      0x46,
      0x46, // "RIFF"
      0x24,
      0x00,
      0x00,
      0x00, // file size （ファイルサイズ）
      0x57,
      0x41,
      0x56,
      0x45, // "WAVE", not "WEBP" （"WEBP" ではなく "WAVE"）
    ]);
    expect(() => detectImageMime(buf)).toThrow('Unrecognized image format');
  });

  it('detects JPEG magic bytes', () => {
    const buf = Buffer.from([0xff, 0xd8, 0xff]);
    expect(detectImageMime(buf)).toBe('image/jpeg');
  });

  it('throws for unrecognized magic bytes', () => {
    const buf = Buffer.from([0x00, 0x00, 0x00, 0x00]);
    expect(() => detectImageMime(buf)).toThrow('Unrecognized image format');
  });
});

// 【補足】validateImagePath はエージェントが「この画像を送って」と指定したローカルパスを検証する。
// 任意のファイル（例: /etc/passwd）を外部の WeChat に送信されると情報漏えいになるため、
// 許可ディレクトリ（ワークスペースと一時ディレクトリ /tmp）内の、実在する通常ファイルで、
// 20MB 以下、拡張子と中身が一致する画像だけを許可する。戻り値は symlink を解決した実パス（realpath）。
describe('validateImagePath', () => {
  const workspaceDirs = ['/home/user/project'];

  beforeEach(() => {
    vi.clearAllMocks();
    // Restore default mock behaviour: identity pass-through for realpath,
    // regular file, small size, PNG magic in readSync.
    // 既定のモック動作に戻す: realpath は入力をそのまま返し、通常ファイル・小さいサイズ・
    // readSync は PNG のマジックバイトを返す。
    mockRealpathSync.mockImplementation((p: string) => p);
    mockStatSync.mockReturnValue({
      isFile: () => true,
      size: 100,
    } as unknown as ReturnType<(typeof fs)['statSync']>);
    vi.mocked(fs.readSync).mockImplementation((_fd: number, buf: Buffer) => {
      PNG_HEADER.copy(buf);
      return PNG_HEADER.length;
    });
  });

  it('rejects disallowed extensions', () => {
    expect(() =>
      validateImagePath('/tmp/screenshot.txt', workspaceDirs),
    ).toThrow('Image extension not allowed');
  });

  it('rejects non-existent files', () => {
    mockRealpathSync.mockImplementation(() => {
      throw new Error('ENOENT: no such file');
    });
    expect(() => validateImagePath('/tmp/missing.png', workspaceDirs)).toThrow(
      'Image file not found',
    );
  });

  it('rejects non-regular files (directories etc.)', () => {
    mockStatSync.mockReturnValue({
      isFile: () => false,
      size: 0,
    } as unknown as ReturnType<(typeof fs)['statSync']>);
    expect(() => validateImagePath('/tmp/some-dir.png', workspaceDirs)).toThrow(
      'Not a regular file',
    );
  });

  it('rejects files exceeding 20 MB cap', () => {
    mockStatSync.mockReturnValue({
      isFile: () => true,
      size: 21 * 1024 * 1024,
    } as unknown as ReturnType<(typeof fs)['statSync']>);
    expect(() => validateImagePath('/tmp/huge.png', workspaceDirs)).toThrow(
      'Image too large',
    );
  });

  it('rejects paths outside allowed directories', () => {
    mockRealpathSync.mockImplementation((p: string) => p);
    expect(() => validateImagePath('/etc/passwd.png', workspaceDirs)).toThrow(
      'Image path outside allowed directories',
    );
  });

  // 【補足】以下 3 つは Windows 形式のパス（D:\...）の扱い。ワークスペース内なら許可、
  // "002" と "0022" のように接頭辞が同じだけの兄弟ディレクトリは拒否（単純な startsWith 比較だと誤って許可してしまう）、
  // 拒否時のエラーメッセージに許可ディレクトリ一覧が含まれることを確認する。
  it('allows Windows paths inside the workspace directory', () => {
    const imagePath = 'D:\\WorkGroup\\QwenCode\\002\\hello.png';
    const workspaceDir = 'D:\\WorkGroup\\QwenCode\\002';
    mockRealpathSync.mockImplementation((p: string) => {
      if (p.includes('hello.png')) return imagePath;
      if (p.includes('QwenCode\\002')) return workspaceDir;
      return p;
    });

    expect(validateImagePath(imagePath, [workspaceDir])).toBe(imagePath);
  });

  it('rejects Windows paths in a sibling directory with the same prefix', () => {
    const imagePath = 'D:\\WorkGroup\\QwenCode\\0022\\hello.png';
    const workspaceDir = 'D:\\WorkGroup\\QwenCode\\002';
    mockRealpathSync.mockImplementation((p: string) => {
      if (p.includes('hello.png')) return imagePath;
      if (p.includes('QwenCode\\002')) return workspaceDir;
      return p;
    });

    expect(() => validateImagePath(imagePath, [workspaceDir])).toThrow(
      'Image path outside allowed directories',
    );
  });

  it('reports the allowed directories when a Windows image path is rejected', () => {
    const imagePath = 'D:\\WorkGroup\\QwenCode\\002\\hello.png';
    const workspaceDir = 'D:\\OtherProject';
    mockRealpathSync.mockImplementation((p: string) => {
      if (p.includes('hello.png')) return imagePath;
      if (p.includes('OtherProject')) return workspaceDir;
      return p;
    });

    expect(() => validateImagePath(imagePath, [workspaceDir])).toThrow(
      `Image path outside allowed directories: ${imagePath}. Allowed directories: /tmp, ${workspaceDir}`,
    );
  });

  // 【補足】POSIX ではバックスラッシュはファイル名の一部であり区切り文字ではない。
  // "/home/user/project\escape.png" は project ディレクトリ内ではなく "/home/user" 直下の
  // 変わった名前のファイルなので、許可ディレクトリ外として拒否されるべき。
  it.skipIf(process.platform === 'win32')(
    'does not treat POSIX backslashes as directory separators',
    () => {
      const imagePath = '/home/user/project\\escape.png';
      mockRealpathSync.mockImplementation((p: string) => {
        if (p.includes('escape.png')) return imagePath;
        if (p === '/home/user/project') return '/home/user/project';
        return p;
      });

      expect(() => validateImagePath(imagePath, workspaceDirs)).toThrow(
        'Image path outside allowed directories',
      );
    },
  );

  it('rejects image with magic bytes that do not match extension', () => {
    // readSync returns JPEG magic, but file extension is .png
    // readSync は JPEG のマジックバイトを返すが、拡張子は .png（拡張子と中身の不一致）
    vi.mocked(fs.readSync).mockImplementation((_fd: number, buf: Buffer) => {
      const jpegMagic = Buffer.from([0xff, 0xd8, 0xff]);
      jpegMagic.copy(buf);
      return jpegMagic.length;
    });
    expect(() =>
      validateImagePath('/tmp/actually-jpeg.png', workspaceDirs),
    ).toThrow('Image type mismatch');
  });

  it('returns resolved realpath on success', () => {
    const imagePath = path.resolve('/tmp/photo.png');
    const realImagePath = path.join(
      path.dirname(imagePath),
      `real-${path.basename(imagePath)}`,
    );
    // A distinguishable realpath (only the image path is remapped, the allowlist
    // probes stay identity) proves the resolved path is returned rather than the
    // argument passed through unchanged.
    // 区別可能な realpath（画像パスだけを別名に写し、許可ディレクトリ側の解決は入力のまま）を使うことで、
    // 引数をそのまま返しているのではなく、解決後のパスを返していることを証明する。
    mockRealpathSync.mockImplementation((p: string) =>
      p === imagePath ? realImagePath : p,
    );
    const result = validateImagePath(imagePath, workspaceDirs);
    expect(result).toBe(realImagePath);
  });
});

// 【補足】画像送信の全体フローを検証する。WeChat の画像送信は次の 4 段階:
// 1. 検証済みの画像ファイルを読み込む
// 2. getUploadUrl でアップロード用パラメータを取得（ファイルキー・元サイズ・MD5・暗号化後サイズ・AES 鍵を通知）
// 3. 画像を AES-128-ECB で暗号化して uploadToCdn で CDN にアップロード（戻り値 x-encrypted-param）
// 4. sendMessage で image_item（CDN 参照と鍵）を含むメッセージを送信
// どこかの段階で失敗した場合は例外がそのまま伝播し、後続の段階が実行されないことも確認する。
describe('sendImage', () => {
  const defaultParams = {
    to: 'user-123',
    imagePath: '/tmp/test.png',
    baseUrl: 'https://api.example.com',
    token: 'token-abc',
    contextToken: 'ctx-456',
    workspaceDirs: ['/home/user/project'],
  };

  const fakeImageData = Buffer.concat([
    PNG_HEADER,
    Buffer.from('fake-image-bytes'),
  ]);

  beforeEach(() => {
    vi.clearAllMocks();
    // statSync: must be a regular file under file size limit
    // statSync: サイズ上限未満の通常ファイルであること
    mockStatSync.mockReturnValue({
      isFile: () => true,
      size: fakeImageData.length,
    } as unknown as ReturnType<(typeof import('node:fs'))['statSync']>);
    // realpathSync: identity pass-through (restore default after
    // validateImagePath tests may have overridden it).
    // realpathSync: 入力をそのまま返す（validateImagePath のテストが上書きしたかもしれないので既定に戻す）。
    mockRealpathSync.mockImplementation((p: string) => p);
    // readFileSync: returns PNG-headed data for MIME check + full read
    // readFileSync: MIME 判定と全体読み込みのために、PNG ヘッダー付きのデータを返す
    mockReadFileSync.mockReturnValue(fakeImageData);
  });

  it('completes the four-step upload and send flow', async () => {
    mockGetUploadUrl.mockResolvedValue('upload-param-value');
    mockUploadToCdn.mockResolvedValue('cdn-encrypt-param');
    mockSendMessage.mockResolvedValue(undefined);

    await sendImage(defaultParams);

    // Step 1: validateImagePath uses openSync/readSync for magic-byte
    // check (only 16 bytes), then sendImage calls readFileSync for
    // full file read.
    // 手順 1: validateImagePath はマジックバイト確認に openSync/readSync（16 バイトだけ）を使い、
    // その後 sendImage が readFileSync でファイル全体を読む（よって readFileSync は 1 回だけ）。
    expect(mockReadFileSync).toHaveBeenCalledTimes(1);
    expect(mockReadFileSync).toHaveBeenCalledWith(
      path.resolve('/tmp/test.png'),
    );

    // Step 2: get upload URL called with correct params
    // 手順 2: アップロード URL の取得が正しい引数で呼ばれること
    // 【補足】PKCS#7 パディングでは常に 1〜16 バイト足されるため、暗号化後サイズは「(元サイズ + 1) を 16 の倍数に切り上げ」になる。
    // randomBytes が 0x42 埋めを返すので、ファイルキーも AES 鍵（16 進表記）も "42" の繰り返しになる。
    const encryptedSize = Math.ceil((fakeImageData.length + 1) / 16) * 16;
    const expectedFilekey = '42424242424242424242424242424242';
    const expectedAesKeyHex = '42424242424242424242424242424242';
    expect(mockGetUploadUrl).toHaveBeenCalledWith(
      'https://api.example.com',
      'token-abc',
      'user-123',
      expectedFilekey,
      fakeImageData.length,
      computeMd5(fakeImageData),
      encryptedSize,
      expectedAesKeyHex,
    );

    // Step 3: upload to CDN (with real encryptAesEcb output)
    // 手順 3: CDN へのアップロード（本物の encryptAesEcb の出力と一致すること）
    const aesKeyBytes = Buffer.alloc(16, 0x42);
    const expectedEncrypted = encryptAesEcb(fakeImageData, aesKeyBytes);
    expect(mockUploadToCdn).toHaveBeenCalledWith(
      'upload-param-value',
      expectedFilekey,
      expectedEncrypted,
    );

    // Step 4: send message with image_item using CDN's x-encrypted-param.
    // WeChat expects images to include the hex key both directly and
    // base64-encoded in the media payload.
    // 手順 4: CDN の x-encrypted-param を使い、image_item を含むメッセージを送信する。
    // WeChat の画像メッセージは、16 進の鍵を直接（aeskey）と、media 内に base64 化した形（aes_key）の両方で含める必要がある。
    const expectedAesKeyBase64 = Buffer.from(
      expectedAesKeyHex,
      'ascii',
    ).toString('base64');
    expect(mockSendMessage).toHaveBeenCalledWith(
      'https://api.example.com',
      'token-abc',
      expect.objectContaining({
        to_user_id: 'user-123',
        context_token: 'ctx-456',
        item_list: [
          expect.objectContaining({
            type: 2, // MessageItemType.IMAGE （画像アイテムを表す種別値）
            image_item: expect.objectContaining({
              aeskey: expectedAesKeyHex,
              mid_size: encryptedSize,
              media: {
                encrypt_query_param: 'cdn-encrypt-param',
                aes_key: expectedAesKeyBase64,
                encrypt_type: 1,
              },
            }),
          }),
        ],
      }),
    );
  });

  it('propagates getUploadUrl errors', async () => {
    mockReadFileSync.mockReturnValue(fakeImageData);
    mockGetUploadUrl.mockRejectedValue(new Error('Auth expired'));

    await expect(sendImage(defaultParams)).rejects.toThrow('Auth expired');
    expect(mockUploadToCdn).not.toHaveBeenCalled();
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it('propagates upload errors', async () => {
    mockReadFileSync.mockReturnValue(fakeImageData);
    mockGetUploadUrl.mockResolvedValue('upload-param-value');
    mockUploadToCdn.mockRejectedValue(new Error('CDN unavailable'));

    await expect(sendImage(defaultParams)).rejects.toThrow('CDN unavailable');
    expect(mockSendMessage).not.toHaveBeenCalled();
  });
});
