/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Content } from '@google/genai';
import { OpenAIContentGenerator } from './openaiContentGenerator.js';
import { DefaultOpenAICompatibleProvider } from './provider/default.js';
import type { ContentGeneratorConfig } from '../contentGenerator.js';
import { AuthType } from '../../utils/auth-type.js';
import type { Config } from '../../config/config.js';
import { getContextLengthExceededInfo } from '../../utils/contextLengthError.js';
import { getRequestPayloadTooLargeInfo } from '../../utils/request-payload-error.js';
import { getErrorStatus } from '../../utils/errors.js';

/**
 * End-to-end repro for #10380: an OpenAI-compatible endpoint behind a
 * reverse proxy with a request-body byte limit. A real local HTTP server
 * plays the proxy: bodies above `BODY_LIMIT_BYTES` get an HTML 413 page,
 * smaller bodies get a valid chat completion. Drives the real OpenAI SDK +
 * pipeline path, then asserts the classification chain the reactive
 * compaction recovery in llm-chat depends on.
 *
 * 日本語
 * #10380 のエンドツーエンド再現テスト: リクエストボディのバイト数制限を持つリバースプロキシの
 * 背後にある OpenAI 互換エンドポイントを想定する。本物のローカル HTTP サーバーがプロキシ役を務め、
 * `BODY_LIMIT_BYTES` を超えるボディには HTML の 413 ページを、それ以下のボディには正しい
 * chat completion を返す。実際の OpenAI SDK + パイプラインの経路を通し、llm-chat のリアクティブな
 * 圧縮（compaction）リカバリが依存しているエラー分類の連鎖を検証する。
 *
 * 【補足】このファイルの役割: OpenAIContentGenerator（./openaiContentGenerator.ts）を
 * モックなしの実 SDK で動かし、プロキシが返す「本文が HTML の素の 413」が
 * getErrorStatus（../../utils/errors.ts）で 413 と読め、トークン超過検出
 * getContextLengthExceededInfo（../../utils/contextLengthError.ts）には引っかからず、
 * ペイロード超過検出 getRequestPayloadTooLargeInfo（../../utils/request-payload-error.ts）には
 * 引っかかることを確認する。後者は packages/core/src/core/llm-chat.ts のストリーム再試行処理で
 * requestPayloadOverflow として使われ、一回限りの履歴圧縮による復旧の引き金になる。
 */

// 【補足】疑似プロキシが受け付けるボディの上限（8 KiB）。テストを軽くするため実運用の上限よりずっと小さい。
const BODY_LIMIT_BYTES = 8 * 1024;

// 【補足】nginx が返す典型的な 413 エラーページ。JSON ではなく HTML なので、SDK はエラー本文から
// トークン超過のような文言を取り出せない — これが #10380 で検出漏れが起きた原因の再現になる。
const HTML_413_PAGE =
  '<html>\n<head><title>413 Request Entity Too Large</title></head>\n' +
  '<body>\n<center><h1>413 Request Entity Too Large</h1></center>\n' +
  '<hr><center>nginx/1.24.0</center>\n</body>\n</html>';

let server: Server;
let baseUrl: string;
// 【補足】直近のリクエストでサーバーが受信したボディのバイト数。各テストが
// 「本当に上限の内側/外側のリクエストを送れたか」を確かめるために使う。
let receivedBodyBytes: number | undefined;

// 【補足】全テストの前に一度だけ、127.0.0.1 の空きポート（listen(0)）で疑似プロキシを起動する。
// Java の JUnit でいう @BeforeAll に相当。
beforeAll(async () => {
  // Same bootstrap as the app entrypoint: buildClient installs an undici
  // dispatcher, which requires the runtime fetch module to be preloaded.
  // アプリのエントリーポイントと同じ初期化: buildClient は undici のディスパッチャー（dispatcher）を
  // 組み込むため、実行時の fetch モジュールを事前に読み込んでおく必要がある。
  const { preloadRuntimeFetchModule } = await import(
    '../../utils/runtimeFetchOptions.js'
  );
  await preloadRuntimeFetchModule();

  // 【補足】リクエストボディをストリームで受け取り（'data' イベントで Buffer を蓄積し 'end' で結合）、
  // バイト数で 413（HTML）か 200（最小限の chat completion JSON）かを振り分ける。
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      receivedBodyBytes = body.byteLength;
      if (body.byteLength > BODY_LIMIT_BYTES) {
        res.writeHead(413, { 'Content-Type': 'text/html' });
        res.end(HTML_413_PAGE);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 1,
          model: 'test-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 1,
            total_tokens: 11,
          },
        }),
      );
    });
  });
  // 【補足】listen はコールバック形式の API なので Promise で包み、await で起動完了を待つ。
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}/v1`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

// 【補足】疑似プロキシ（baseUrl）を向いた本物の OpenAIContentGenerator を組み立てる。
// Config はテストで必要なメソッドだけを持つオブジェクトを `as unknown as Config` で型変換して渡す
// （TypeScript の二段階キャスト。Java と違い実行時チェックは無く、コンパイラーを黙らせるだけ）。
function createGenerator(): OpenAIContentGenerator {
  const contentGeneratorConfig: ContentGeneratorConfig = {
    model: 'test-model',
    apiKey: 'test-key',
    baseUrl,
    authType: AuthType.USE_OPENAI,
  };
  const cliConfig = {
    getCliVersion: () => '0.0.0-test',
    getProxy: () => undefined,
    getSessionId: () => 'test-session',
  } as unknown as Config;
  const provider = new DefaultOpenAICompatibleProvider(
    contentGeneratorConfig,
    cliConfig,
  );
  return new OpenAIContentGenerator(
    contentGeneratorConfig,
    cliConfig,
    provider,
  );
}

describe('issue #10380: gateway HTTP 413 on the real OpenAI provider path', () => {
  // 【補足】テスト環境（ハーネス）自体の健全性確認: 小さいリクエストなら疑似プロキシを通過し、
  // 'ok' という応答テキストが Gemini 形式のレスポンスに変換されて返ることを確かめる。
  // これが通らないと、次のテストの 413 が「環境の不具合」なのか「期待どおりの拒否」なのか区別できない。
  it('accepts a request under the proxy byte limit (harness sanity)', async () => {
    const generator = createGenerator();
    const contents: Content[] = [
      { role: 'user', parts: [{ text: 'small prompt' }] },
    ];
    const response = await generator.generateContent(
      { model: 'test-model', contents },
      'prompt-413-small',
    );
    expect(
      response.candidates?.[0]?.content?.parts?.some(
        (part) => part.text === 'ok',
      ),
    ).toBe(true);
    expect(receivedBodyBytes).toBeLessThanOrEqual(BODY_LIMIT_BYTES);
  });

  // 【補足】上限を超えるリクエストが HTML の 413 で拒否され、その例外が
  // 「ステータス 413・トークン超過ではない・ペイロード超過である」と分類されることを検証する。
  it('rejects an oversized request with an HTML 413 the old detector does not recognize', async () => {
    const generator = createGenerator();
    // Token-cheap but byte-heavy history: below any token-based
    // compaction threshold, over the 8KB proxy limit once serialized.
    // トークン数は少ないがバイト数は大きい履歴: トークン数ベースの圧縮閾値には届かないが、
    // シリアライズすると 8KB のプロキシ上限を超える。
    const bigText = 'A'.repeat(64 * 1024);
    const contents: Content[] = [
      { role: 'user', parts: [{ text: bigText }] },
      { role: 'model', parts: [{ text: 'ack' }] },
      { role: 'user', parts: [{ text: 'follow-up prompt' }] },
    ];

    // 【補足】例外オブジェクトそのものを検査したいので、rejects.toThrow ではなく try/catch で捕まえる。
    let caught: unknown;
    try {
      await generator.generateContent(
        { model: 'test-model', contents },
        'prompt-413-oversized',
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeDefined();
    expect(receivedBodyBytes).toBeGreaterThan(BODY_LIMIT_BYTES);
    // The SDK surfaces the proxy rejection with a numeric status.
    // SDK はプロキシによる拒否を数値のステータス付きで表面化させる。
    expect(getErrorStatus(caught)).toBe(413);
    // Pre-fix gap: the token-wording detector never matches a bare 413,
    // so the reactive compaction path in llm-chat never fired.
    // 修正前の穴: トークンに関する文言で判定する検出器は素の 413 に決して一致しないため、
    // llm-chat のリアクティブな圧縮経路が一度も発火しなかった。
    expect(getContextLengthExceededInfo(caught).isExceeded).toBe(false);
    // The typed model-request detector recognizes it, keeping the recovery
    // scoped to model requests (upload/file 413s never flow through here).
    // モデルリクエスト専用の型付き検出器はこれを認識する。これにより復旧処理はモデルリクエストに
    // 限定される（アップロードやファイル転送の 413 はここを通らない）。
    expect(getRequestPayloadTooLargeInfo(caught).isTooLarge).toBe(true);
  });
});
