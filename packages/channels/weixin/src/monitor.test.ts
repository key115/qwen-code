import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: monitor.ts の startPollLoop()（WeChat のロングポーリング受信ループ）が
// 受信メッセージを ParsedMessage に変換する際の syntheticText フラグの付け方を検証する。
// syntheticText は「本文が無い画像/ファイルのためにプレースホルダー文字列を合成した」ことを示し、
// WeixinAdapter.ts 側で合成文字列を本物のユーザー入力として扱わないために使われる。
// - api.js の getUpdates だけをモックに差し替え、ネットワーク通信を行わない。
// - accounts.js の getStateDir を存在しないディレクトリに向け、cursor.txt の読み書きが実環境を汚さないようにする。

// 【補足】vi.hoisted() は vi.mock() より先に評価される値を作る仕組み。vi.mock のファクトリーは
// import より前に巻き上げ（hoist）られて実行されるため、通常の const をファクトリー内で参照できない。
const apiMocks = vi.hoisted(() => ({
  getUpdates: vi.fn(),
}));

vi.mock('./api.js', async () => {
  const actual = await vi.importActual<typeof import('./api.js')>('./api.js');
  return { ...actual, getUpdates: apiMocks.getUpdates };
});

vi.mock('./accounts.js', async () => {
  const actual =
    await vi.importActual<typeof import('./accounts.js')>('./accounts.js');
  return { ...actual, getStateDir: () => '/nonexistent/weixin-monitor-test' };
});

import { startPollLoop } from './monitor.js';
import { MessageItemType, MessageType } from './types.js';
import type { ParsedMessage } from './monitor.js';

describe('startPollLoop', () => {
  beforeEach(() => {
    apiMocks.getUpdates.mockReset();
  });

  // 【補足】画像のみ・ファイルのみ・テキストのみの 3 件を 1 回の getUpdates で返し、
  // 1. 画像 → text "(image)" + syntheticText: true
  // 2. ファイル → text "(file: report.pdf)" + syntheticText: true
  // 3. テキスト → text "hello"、syntheticText は付かない（undefined）
  // となることを確認する。3 件受け取った時点で AbortController を abort し、無限ループを終了させる。
  // getUpdates は mockResolvedValue で常に同じ応答を返すが、abort 後はループを抜けるので問題ない。
  it('marks only captionless media placeholders as synthetic text', async () => {
    apiMocks.getUpdates.mockResolvedValue({
      ret: 0,
      msgs: [
        {
          message_id: 1,
          from_user_id: 'user-1',
          message_type: MessageType.USER,
          item_list: [
            {
              type: MessageItemType.IMAGE,
              image_item: {
                media: { encrypt_query_param: 'image-query', aes_key: 'key' },
              },
            },
          ],
        },
        {
          message_id: 2,
          from_user_id: 'user-1',
          message_type: MessageType.USER,
          item_list: [
            {
              type: MessageItemType.FILE,
              file_item: {
                file_name: 'report.pdf',
                media: { encrypt_query_param: 'file-query', aes_key: 'key' },
              },
            },
          ],
        },
        {
          message_id: 3,
          from_user_id: 'user-1',
          message_type: MessageType.USER,
          item_list: [
            {
              type: MessageItemType.TEXT,
              text_item: { text: 'hello' },
            },
          ],
        },
      ],
    });
    // 【補足】ポーリングループのログ出力（stderr）をテスト出力に混ぜないよう握りつぶす。
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const controller = new AbortController();
    const messages: ParsedMessage[] = [];

    await startPollLoop({
      baseUrl: 'https://weixin.invalid',
      token: 'token',
      abortSignal: controller.signal,
      onMessage: async (message) => {
        messages.push(message);
        if (messages.length === 3) controller.abort();
      },
    });

    expect(messages).toEqual([
      expect.objectContaining({
        text: '(image)',
        syntheticText: true,
        image: expect.any(Object),
      }),
      expect.objectContaining({
        text: '(file: report.pdf)',
        syntheticText: true,
        file: expect.any(Object),
      }),
      expect.objectContaining({
        text: 'hello',
      }),
    ]);
    expect(messages[2]?.syntheticText).toBeUndefined();
  });
});
