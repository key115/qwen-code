// 【補足】このファイルの役割: ./media.ts の downloadMedia()（受信メッセージの添付画像・ファイルを
// DingTalk から取得する関数）のテスト。取得は 2 段階（downloadCode → 一時 URL 取得 → 実ファイル取得）で、
// 主に「50MB のサイズ上限を Content-Length とストリーム受信の両方で守ること」と
// 「拒否時に接続（レスポンスボディ）を解放すること」を検証する。上限が無いと巨大な添付で
// メモリを食い潰される恐れがある。呼び出し元は ./DingtalkAdapter.ts の受信処理。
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

describe('downloadMedia (DingTalk)', () => {
  let fetchSpy: MockInstance<typeof fetch>;

  // 【補足】globalThis.fetch を spy に置き換え、各テストで 2 回分の応答（API 応答 → ファイル応答）を
  // mockResolvedValueOnce で順番に返す。afterEach で本物の fetch に戻す。
  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  // First fetch is the DingTalk download-code API that returns a downloadUrl;
  // the second fetch is the actual file download that the size cap guards.
  // 日本語
  // 1 回目の fetch は downloadUrl を返す DingTalk の download-code API、
  // 2 回目の fetch がサイズ上限で守られる実際のファイルダウンロード。
  function mockApiResponse(
    downloadUrl = 'https://dl.dingtalk.example/file',
  ): Response {
    return {
      ok: true,
      json: vi.fn().mockResolvedValue({ downloadUrl }),
    } as unknown as Response;
  }

  // 【補足】正常系。Response の body.getReader() を模したリーダーが 1 チャンク返して終了し、
  // バッファと Content-Type（MIME タイプ）が結果に入ることを確認する。
  it('downloads a file within the size limit', async () => {
    const mockData = new Uint8Array([1, 2, 3, 4]);
    const fileResp = {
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

    fetchSpy
      .mockResolvedValueOnce(mockApiResponse())
      .mockResolvedValueOnce(fileResp as unknown as Response);

    const result = await downloadMedia('code', 'robot', 'token');

    expect(result).not.toBeNull();
    expect(result?.buffer).toEqual(Buffer.from(mockData));
    expect(result?.mimeType).toBe('image/png');
  });

  // 【補足】Content-Length ヘッダーで 50MB 超と分かった時点で本文を読まずに null を返し、
  // body.cancel() で接続を解放することを確認する（解放しないとソケットが残り続ける）。
  it('rejects a Content-Length exceeding 50MB and releases the connection', async () => {
    const largeSize = 60 * 1024 * 1024; // 60 MB
    const bodyCancel = vi.fn();
    const fileResp = {
      ok: true,
      headers: {
        get: (key: string) =>
          key === 'content-length' ? largeSize.toString() : null,
      },
      body: {
        cancel: bodyCancel,
        getReader: () => ({
          read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
          cancel: vi.fn(),
        }),
      },
    };

    fetchSpy
      .mockResolvedValueOnce(mockApiResponse())
      .mockResolvedValueOnce(fileResp as unknown as Response);

    const result = await downloadMedia('code', 'robot', 'token');

    expect(result).toBeNull();
    expect(bodyCancel).toHaveBeenCalled();
  });

  // 【補足】Content-Length が無い場合でも、受信しながら累計サイズを数えて 50MB を超えたら中断し、
  // reader.cancel() を呼ぶことを確認する。read() は永遠に 10MB を返し続ける（終わらない）設定なので、
  // 上限チェックが無ければテストが終わらない。
  it('rejects a stream exceeding 50MB with no Content-Length header', async () => {
    const chunkSize = 10 * 1024 * 1024; // 10 MB per chunk （1 チャンクあたり 10MB）
    const mockData = new Uint8Array(chunkSize);
    const cancelMock = vi.fn();
    const fileResp = {
      ok: true,
      headers: {
        get: () => null, // no content-length → must be caught while streaming （content-length が無い → ストリーム受信中に検出しなければならない）
      },
      body: {
        getReader: () => ({
          read: vi.fn().mockResolvedValue({ done: false, value: mockData }), // never ends （終わらない）
          cancel: cancelMock,
        }),
      },
    };

    fetchSpy
      .mockResolvedValueOnce(mockApiResponse())
      .mockResolvedValueOnce(fileResp as unknown as Response);

    const result = await downloadMedia('code', 'robot', 'token');

    expect(result).toBeNull();
    expect(cancelMock).toHaveBeenCalled();
  });

  // 【補足】レスポンスボディが null（読めない）なら例外ではなく null を返す。
  it('returns null when the file response body is null', async () => {
    const fileResp = {
      ok: true,
      headers: { get: () => null },
      body: null,
    };

    fetchSpy
      .mockResolvedValueOnce(mockApiResponse())
      .mockResolvedValueOnce(fileResp as unknown as Response);

    const result = await downloadMedia('code', 'robot', 'token');

    expect(result).toBeNull();
  });
});
