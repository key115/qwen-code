import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type MockInstance,
} from 'vitest';
import { downloadMedia } from './media.js';

// 【補足】このファイルの役割: media.ts の downloadMedia()（Feishu の「メッセージリソース取得 API」から
// ユーザーが送った画像・ファイルのバイナリをダウンロードする関数）のユニットテスト。
// 呼び出し元は FeishuAdapter.ts の受信処理（onMessage 内で imageKey / fileKey があるとき）。
// 検証する観点:
//   - 正常にダウンロードして Buffer と MIME 型を返す
//   - パストラバーサルを狙った ID や空パラメータは fetch せずに null を返す（入力検証）
//   - HTTP エラー・ネットワークエラー・body 無しでは例外を投げず null を返す
//   - 50MB を超えるサイズは Content-Length ヘッダー時点 / ストリーム読み込み途中のどちらでも打ち切る
//   - 打ち切り時の cancel() を await して、失敗しても未処理の Promise 拒否（unhandled rejection）にしない
// fetch はグローバル関数なので vi.spyOn(globalThis, 'fetch') で差し替え、Response は必要な部分だけ持つ
// 手作りのオブジェクト（ok / headers.get / body.getReader）を `as unknown as Response` で渡す。
describe('downloadMedia', () => {
  let fetchSpy: MockInstance<typeof fetch>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  // 【補足】正常系。body.getReader().read() が 1 回目にデータ、2 回目に done: true を返すストリームを模擬し、
  // 受け取ったチャンクを連結した Buffer と content-type が返ることを確認する。
  it('should download file successfully', async () => {
    const mockData = new Uint8Array([1, 2, 3, 4]);
    const mockResponse = {
      ok: true,
      headers: {
        get: (key: string) => {
          if (key === 'content-length') return '4';
          if (key === 'content-type') return 'image/png';
          return null;
        },
      },
      body: {
        getReader: () => ({
          read: vi
            .fn()
            .mockResolvedValueOnce({ done: false, value: mockData })
            .mockResolvedValueOnce({ done: true, value: undefined }),
          cancel: vi.fn(),
        }),
      },
    };

    fetchSpy.mockResolvedValueOnce(mockResponse as unknown as Response);

    const result = await downloadMedia(
      'om_valid_msg',
      'file_valid_key',
      'image',
      'valid_token',
    );

    expect(result).not.toBeNull();
    expect(result?.buffer).toEqual(Buffer.from(mockData));
    expect(result?.mimeType).toBe('image/png');
  });

  // 【補足】messageId / fileKey は API の URL パスに埋め込まれるため、`../` を含む値を許すと別の API パスへ
  // リクエストを飛ばせてしまう。許可文字（英数字と _ . : -）以外を含む値は fetch 前に拒否することを確認する。
  it('should reject invalid messageId (path traversal)', async () => {
    const result = await downloadMedia(
      '../../../etc/passwd',
      'file_key',
      'file',
      'token',
    );

    expect(result).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('should reject invalid fileKey (path traversal)', async () => {
    const result = await downloadMedia(
      'om_msg',
      '../../../etc/passwd',
      'file',
      'token',
    );

    expect(result).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // 【補足】ID やアクセストークンが空なら API を呼ばずに null を返す。
  it('should reject empty parameters', async () => {
    expect(await downloadMedia('', 'file_key', 'file', 'token')).toBeNull();
    expect(await downloadMedia('om_msg', '', 'file', 'token')).toBeNull();
    expect(await downloadMedia('om_msg', 'file_key', 'file', '')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('should return null on HTTP error', async () => {
    const mockResponse = {
      ok: false,
      status: 404,
      text: vi.fn().mockResolvedValue('Not found'),
    };

    fetchSpy.mockResolvedValueOnce(mockResponse as unknown as Response);

    const result = await downloadMedia('om_msg', 'file_key', 'file', 'token');

    expect(result).toBeNull();
  });

  // 【補足】Content-Length ヘッダーで 50MB 超と分かった時点で読み込まずに拒否する（メモリ枯渇の防止）。
  // 読まなかったレスポンス本体は body.cancel() で解放し、HTTP 接続を占有し続けないことも確認する。
  it('should reject Content-Length exceeding 50MB and release the body', async () => {
    const largeSize = 60 * 1024 * 1024; // 60 MB
    const bodyCancel = vi.fn();
    const mockResponse = {
      ok: true,
      headers: {
        get: (key: string) => {
          if (key === 'content-length') return largeSize.toString();
          return null;
        },
      },
      body: {
        cancel: bodyCancel,
        getReader: () => ({
          read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
          cancel: vi.fn(),
        }),
      },
    };

    fetchSpy.mockResolvedValueOnce(mockResponse as unknown as Response);

    const result = await downloadMedia('om_msg', 'file_key', 'file', 'token');

    expect(result).toBeNull();
    // The oversized body is cancelled to release the connection instead of
    // being left dangling until GC.
    // 日本語
    // サイズ超過の本体は、GC（ガベージコレクション）されるまで宙ぶらりんにせず、cancel して接続を解放する。
    expect(bodyCancel).toHaveBeenCalled();
  });

  // 【補足】body.cancel() が失敗（Promise が reject）するケース。await していれば downloadMedia 自身の
  // catch に入って「downloadMedia error」とログされる。await し忘れると、拒否がどこにも捕捉されず
  // プロセス全体の unhandled rejection になりうる。どのログが出たかで await の有無を判定している。
  it('awaits body.cancel() so a failing Content-Length teardown is caught, not leaked', async () => {
    const largeSize = 60 * 1024 * 1024; // 60 MB （60MB = 上限 50MB 超）
    // Mirror of the reader.cancel() test below, for the Content-Length path:
    // a body whose cancel() rejects (e.g. the connection was already reset).
    // Because the call is AWAITED, the rejection lands in downloadMedia's own
    // catch ("downloadMedia error: …") instead of escaping as an unhandled
    // rejection — asserting on which branch logged pins the await.
    //
    // 日本語
    // 下の reader.cancel() テストの対になるもので、Content-Length の経路を対象にする:
    // cancel() が reject される body（例: 接続がすでにリセットされていた場合）を用意する。
    // この呼び出しは await されているので、拒否は未処理の Promise 拒否（unhandled rejection）として漏れず、
    // downloadMedia 自身の catch（"downloadMedia error: …"）に入る — どの分岐がログしたかを検証することで、
    // await が付いていることを固定（pin）できる。
    const bodyCancel = vi
      .fn()
      .mockRejectedValue(new Error('body teardown failed'));
    const mockResponse = {
      ok: true,
      headers: {
        get: (key: string) => {
          if (key === 'content-length') return largeSize.toString();
          return null;
        },
      },
      body: {
        cancel: bodyCancel,
        getReader: () => ({
          read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
          cancel: vi.fn(),
        }),
      },
    };

    fetchSpy.mockResolvedValueOnce(mockResponse as unknown as Response);

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      const result = await downloadMedia('om_msg', 'file_key', 'file', 'token');

      expect(result).toBeNull();
      expect(bodyCancel).toHaveBeenCalledTimes(1);
      const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(logged).toContain('downloadMedia error');
      expect(logged).toContain('body teardown failed');
    } finally {
      stderrSpy.mockRestore();
    }
  });

  // 【補足】Content-Length ヘッダーが無い（または嘘をつく）場合に備え、読み込みながら累計サイズを数え、
  // 50MB を超えた時点で reader.cancel() して打ち切ることを確認する。read() は常に 10MB を返し続ける
  // 「無限ストリーム」なので、打ち切りが無ければテストが終わらない。
  it('should reject stream exceeding 50MB', async () => {
    const chunkSize = 10 * 1024 * 1024; // 10 MB per chunk （1 チャンク 10MB）
    const mockData = new Uint8Array(chunkSize);
    const cancelMock = vi.fn();
    const mockResponse = {
      ok: true,
      headers: {
        get: () => null, // No content-length header （Content-Length ヘッダー無し）
      },
      body: {
        getReader: () => ({
          read: vi.fn().mockResolvedValue({ done: false, value: mockData }), // Infinite stream （終わらないストリーム）
          cancel: cancelMock,
        }),
      },
    };

    fetchSpy.mockResolvedValueOnce(mockResponse as unknown as Response);

    const result = await downloadMedia('om_msg', 'file_key', 'file', 'token');

    expect(result).toBeNull();
    expect(cancelMock).toHaveBeenCalled();
  });

  // 【補足】上の body.cancel() テストと同じ観点を、ストリーム読み込み途中で上限を超えた経路について検証する。
  it('awaits reader.cancel() so a failing stream teardown is caught, not leaked', async () => {
    const chunkSize = 10 * 1024 * 1024; // 10 MB per read; crosses 50MB on the 6th （1 回の read で 10MB、6 回目で 50MB を超える）
    const mockData = new Uint8Array(chunkSize);
    // A stream whose cancel() rejects during teardown. Because the fixed code
    // AWAITS reader.cancel(), this rejection propagates into downloadMedia's
    // own catch (logging "downloadMedia error: …"). With the previous
    // un-awaited call the rejection floated free as an unhandled rejection and
    // the code instead ran the "rejected: actual size exceeds" branch — so
    // asserting on which branch logged deterministically pins the await.
    //
    // 日本語
    // 後片付け中に cancel() が reject されるストリーム。修正後のコードは reader.cancel() を await するので、
    // この拒否は downloadMedia 自身の catch に伝わる（"downloadMedia error: …" とログされる）。
    // 修正前の await していない呼び出しでは、拒否が unhandled rejection として宙に浮き、コードは代わりに
    // "rejected: actual size exceeds"（実サイズ超過で拒否）の分岐を実行していた — そのため、どの分岐が
    // ログしたかを検証すれば、await の有無を決定的に固定できる。
    const cancelMock = vi
      .fn()
      .mockRejectedValue(new Error('reader teardown failed'));
    const mockResponse = {
      ok: true,
      headers: {
        get: () => null, // no content-length -> exercise the stream-size path （Content-Length 無し → ストリーム側のサイズ判定を通す）
      },
      body: {
        getReader: () => ({
          read: vi.fn().mockResolvedValue({ done: false, value: mockData }),
          cancel: cancelMock,
        }),
      },
    };

    fetchSpy.mockResolvedValueOnce(mockResponse as unknown as Response);

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      const result = await downloadMedia('om_msg', 'file_key', 'file', 'token');

      expect(result).toBeNull();
      expect(cancelMock).toHaveBeenCalledTimes(1);
      const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(logged).toContain('downloadMedia error');
      expect(logged).toContain('reader teardown failed');
    } finally {
      stderrSpy.mockRestore();
    }
  });

  // 【補足】異常系: レスポンス本体が無い場合や fetch 自体が失敗した場合も、例外ではなく null を返す（受信処理全体を止めないため）。
  it('should return null when response body is null', async () => {
    const mockResponse = {
      ok: true,
      headers: {
        get: () => null,
      },
      body: null,
    };

    fetchSpy.mockResolvedValueOnce(mockResponse as unknown as Response);

    const result = await downloadMedia('om_msg', 'file_key', 'file', 'token');

    expect(result).toBeNull();
  });

  it('should handle network errors', async () => {
    fetchSpy.mockRejectedValueOnce(new Error('Network error'));

    const result = await downloadMedia('om_msg', 'file_key', 'file', 'token');

    expect(result).toBeNull();
  });

  // 【補足】Content-Type ヘッダーが無い場合は MIME 型を 'application/octet-stream'（汎用バイナリ）とみなす。
  it('should handle missing content-type header', async () => {
    const mockData = new Uint8Array([1, 2, 3]);
    const mockResponse = {
      ok: true,
      headers: {
        get: () => null, // No content-type （Content-Type 無し）
      },
      body: {
        getReader: () => ({
          read: vi
            .fn()
            .mockResolvedValueOnce({ done: false, value: mockData })
            .mockResolvedValueOnce({ done: true, value: undefined }),
          cancel: vi.fn(),
        }),
      },
    };

    fetchSpy.mockResolvedValueOnce(mockResponse as unknown as Response);

    const result = await downloadMedia('om_msg', 'file_key', 'file', 'token');

    expect(result).not.toBeNull();
    expect(result?.mimeType).toBe('application/octet-stream'); // Default （既定値になる）
  });
});
