import { afterEach, describe, expect, it, vi } from 'vitest';
import { uploadToCdn } from './api.js';

// 【補足】このファイルの役割: api.ts の uploadToCdn()（暗号化済みメディアを WeChat CDN へ POST する関数）の
// URL 検証を確認するテスト。uploadToCdn はサーバーから受け取ったアップロード URL をそのまま使うため、
// 「https でなければ送信しない」というガードが正しく効くことが安全上重要になる。
// - send.ts のメディア送信処理（getUploadUrl → uploadToCdn）から呼ばれる関数が対象。
// - グローバルの fetch を vi.stubGlobal で差し替え、実際のネットワーク通信は行わない。

describe('uploadToCdn', () => {
  // 【補足】vi.stubGlobal で差し替えた fetch を各テスト後に元へ戻し、他テストへの影響を防ぐ。
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 【補足】URL のスキーム（scheme）は大文字・小文字を区別しない（RFC 3986）。
  // "HTTPS://" や "HtTpS://" のような表記でも正当な HTTPS として受け付けることを検証する。
  // fetch モックは x-encrypted-param レスポンスヘッダーを返し、それが uploadToCdn の戻り値になることも確認する。
  // （it.each は Java の JUnit @ParameterizedTest に相当し、配列の各要素で同じテストを実行する。%s に値が入る）
  it.each([
    'HTTPS://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=abc',
    'HtTpS://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=abc',
  ])('accepts %s CDN upload URLs', async (uploadUrl) => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: {
        get: vi.fn((name: string) =>
          name.toLowerCase() === 'x-encrypted-param' ? 'cdn-param' : null,
        ),
      },
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      uploadToCdn(uploadUrl, 'filekey-123', Buffer.from('encrypted')),
    ).resolves.toBe('cdn-param');

    expect(fetchMock).toHaveBeenCalledWith(
      uploadUrl,
      expect.objectContaining({
        method: 'POST',
        body: Buffer.from('encrypted'),
      }),
    );
  });

  // 【補足】大文字の "HTTP://"（平文 HTTP）は拒否され、fetch が一度も呼ばれないことを検証する。
  // 小文字比較だけで判定していると "HTTP://" をすり抜けさせてしまう恐れがあるため、その回帰（regression）防止。
  it('rejects uppercase HTTP CDN upload URLs', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      uploadToCdn(
        'HTTP://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=abc',
        'filekey-123',
        Buffer.from('encrypted'),
      ),
    ).rejects.toThrow('CDN upload URL must use HTTPS');

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
