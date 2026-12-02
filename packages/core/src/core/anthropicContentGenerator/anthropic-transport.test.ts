/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import Anthropic from '@anthropic-ai/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../../config/config.js';
import { AnthropicContentGenerator } from './anthropicContentGenerator.js';

// 【補足】このファイルの役割: AnthropicContentGenerator が内部で生成する Anthropic SDK クライアントの
// 「HTTP 送信経路（transport）」を、実際の SDK を通して検証する結合寄りの単体テスト。
// anthropicContentGenerator.ts のコンストラクタは、
//   buildRuntimeFetchOptions()（プロキシ用ディスパッチャーと fetch を返す）
//   → buildSessionAwareFetch()（core/outbound-session-id.ts。session_id ヘッダー付与）
//   → fetchWithDispatcher（SDK 0.36 が fetchOptions を無視するため、fetch 境界でディスパッチャーを注入）
// の順で fetch をラップして SDK に渡している。このテストは SDK 自体はモックせず、最下層の fetch だけを
// 差し替えることで、ラップ連鎖を経ても dispatcher・ヘッダー・中断シグナルが正しく届くかを確認する。
// 関連: anthropicContentGenerator.test.ts（こちらは SDK 全体をモックした振る舞いテスト）。

// 【補足】vi.hoisted() は vi.mock() の工場関数（ファイル先頭へ巻き上げられて import より先に実行される）
// から参照できる値を作るための仕組み。普通の const だと工場関数の実行時点で未初期化になるため使う。
// dispatcher はプロキシ用 undici ディスパッチャーの代役、runtimeFetch は実際のネットワーク送信の代役。
const { dispatcher, runtimeFetch } = vi.hoisted(() => ({
  dispatcher: { dispatch: vi.fn() },
  runtimeFetch: vi.fn<typeof globalThis.fetch>(),
}));

// 【補足】runtimeFetchOptions.js をモックし、本番ではプロキシ設定から作られる fetch とディスパッチャーを
// テスト用の runtimeFetch / dispatcher に固定する。redactProxyError はエラーをそのまま返すだけにする。
vi.mock('../../utils/runtimeFetchOptions.js', () => ({
  buildRuntimeFetchOptions: () => ({
    fetch: runtimeFetch,
    fetchOptions: { dispatcher },
  }),
  redactProxyError: (error: unknown) => error,
}));

// 【補足】本物の AnthropicContentGenerator を構築し、private フィールド client（SDK インスタンス）を
// 型アサーション（as unknown as ...）で取り出す。TypeScript の private はコンパイル時のみの制約なので、
// 実行時にはこのようにアクセスできる（Java のリフレクションに近い用途）。
// baseUrl に routify-pub.alibaba-inc.com を指定しているのは、session_id ヘッダーの付与対象ホスト
// （outbound-session-id.ts の SESSION_ID_HEADER_HOSTS）に含まれるため。
// maxRetries: 0 にして SDK 内部リトライでモックの呼び出し回数がぶれないようにしている。
function createClient(): Anthropic {
  const generator = new AnthropicContentGenerator(
    {
      apiKey: 'test-key',
      baseUrl: 'https://routify-pub.alibaba-inc.com',
      model: 'test-model',
      timeout: 600000,
      maxRetries: 0,
    },
    {
      getCliVersion: () => 'test',
      getProxy: () => undefined,
      getSessionId: () => 'test-session',
    } as unknown as Config,
  );
  return (generator as unknown as { client: Anthropic }).client;
}

// 【補足】最小限の非ストリーミング Messages API リクエスト。
const message: Anthropic.MessageCreateParamsNonStreaming = {
  model: 'test-model',
  max_tokens: 1,
  messages: [{ role: 'user', content: 'OK' }],
};

describe('Anthropic SDK transport', () => {
  beforeEach(() => {
    runtimeFetch.mockReset();
  });

  // 【補足】SDK の messages.create() を実行し、最下層の fetch（runtimeFetch）が
  //   - 1 回だけ POST で呼ばれる
  //   - init.dispatcher にプロキシ用ディスパッチャーが入っている（fetch 境界での注入が効いている）
  //   - session_id ヘッダーに Config.getSessionId() の値が入っている
  // ことを確認する。dispatcher が落ちるとプロキシ環境で通信できなくなるため重要な回帰テスト。
  it('passes the dispatcher and session headers to the actual SDK fetch', async () => {
    runtimeFetch.mockResolvedValueOnce(
      Response.json({
        id: 'msg_test',
        type: 'message',
        role: 'assistant',
        model: 'test-model',
        content: [{ type: 'text', text: 'OK' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    );

    const result = await createClient().messages.create(message);

    expect(result.content).toEqual([{ type: 'text', text: 'OK' }]);
    expect(runtimeFetch).toHaveBeenCalledOnce();
    const init = runtimeFetch.mock.calls[0][1] as RequestInit & {
      dispatcher?: unknown;
    };
    expect(init.method).toBe('POST');
    expect(init.dispatcher).toBe(dispatcher);
    expect(new Headers(init.headers).get('session_id')).toBe('test-session');
  });

  // 【補足】呼び出し側の AbortController による中断が、SDK とラップ済み fetch の連鎖を通って
  // 最下層の fetch の signal まで伝わることを確認する。
  // 手順: (1) モック fetch は abort イベントで AbortError を reject する未完了 Promise を返し、
  //       開始時に requestStarted を解決する。(2) 送信開始を待ってから abort()。
  //       (3) SDK が APIUserAbortError に変換して reject し、fetch に渡った signal も aborted になっている。
  // ラッパーが init をコピーする際に signal を落とすと、Esc などによるキャンセルが効かなくなる。
  it('preserves caller cancellation through the SDK and fetch wrappers', async () => {
    let started!: () => void;
    const requestStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    runtimeFetch.mockImplementationOnce(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
          started();
        }),
    );
    const controller = new AbortController();
    const request = createClient().messages.create(message, {
      signal: controller.signal,
    });
    const outcome = request.catch((error: unknown) => error);

    await requestStarted;
    controller.abort();

    expect(await outcome).toBeInstanceOf(Anthropic.APIUserAbortError);
    expect(runtimeFetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });
});
