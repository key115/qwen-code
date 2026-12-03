/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: 次に送るリクエストのトークン数を数える countRequestTokens()
// （packages/harness/core/src/utils/request-token-count.ts）と、関連する見積もり関数の単体テスト。
// トークン数は自動圧縮しきい値の判定などに使われ、次の 2 通りで求める:
//   - 'usage'   : 直前の応答でプロバイダーが返した実測 usage（input_tokens + output_tokens）に、
//                 その後に追加されたメッセージの見積もりを足す（正確）。
//   - 'estimate': 文字数ベースのヒューリスティックで全体を見積もる（過大評価気味）。
// 実測値を再利用してよいのは、直前リクエストの「指紋（fingerprint）」= モデル・投影オプション・
// システムプロンプト・ツール定義・それまでの履歴、および応答内容のハッシュがすべて一致する場合だけ。
// このテストは、何かが変わったら確実に 'estimate' に戻ること、変わっていなければ 'usage' を使うことを確認する。
import { describe, it, expect } from 'vitest';
import {
  countRequestTokens,
  createRequestTokenAnchor,
} from '../utils/request-token-count.js';
import { estimateTextTokens } from '../utils/tokenCalculation.js';
import { normalizeMessagesForAPI } from '../protocol/provider/request-converter.js';
import { systemPromptFromText } from '../prompts/system-prompt.js';
import { makeUser, makeAssistant } from './test-helpers.js';
import type { AssistantMessage, Message } from './message-types.js';
import { estimateBlocksTokenCount } from './message-types.js';

// 【補足】「1 回分のリクエストと、その応答」を作るヘルパー。
// - input: 送ったリクエスト（モデル、履歴、システムプロンプト、ツール定義、投影オプション）
// - response: モデルの応答。usage は input 1000 / output 200 で、キャッシュ分（700 + 100）は
//   input_tokens の内数なので合計に二重加算してはいけない値として入れてある。
// - requestTokenAnchor: リクエスト時点の指紋と応答内容の指紋。後で usage を再利用してよいか照合するために使う。
//   createRequestTokenAnchor(input) は関数を返し、それに応答内容を渡すと anchor ができる（2 段階のカリー化）。
function request() {
  const input = {
    model: 'test-model',
    messages: [makeUser('previous prompt')] as Message[],
    systemPrompt: systemPromptFromText('system instructions'),
    tools: [{ name: 'test', parameters: {} }],
    projectionOptions: { targetModel: 'test-model' },
  };
  const response = makeAssistant([{ type: 'text', text: 'answer' }]);
  response.message = { ...response.message, model: input.model };
  response.message.usage!.input_tokens = 1000;
  response.message.usage!.output_tokens = 200;
  response.message.usage!.cache_read_input_tokens = 700;
  response.message.usage!.cache_creation_input_tokens = 100;
  response.requestTokenAnchor = createRequestTokenAnchor(input)(
    response.message.content,
  );
  return { input, response };
}

describe('unified request token counting', () => {
  // 【補足】応答（usage）が無い場合は見積もりになり、メッセージ 'abcd'（1 トークン）＋システムプロンプト
  // '中文'（CJK は 1 文字 1 トークン → 2）＋ツール定義の JSON 文字列分になることを確認する。
  // 後半は 10 万文字超の CJK テキストでも 1 文字 1 トークンで数えられる（長さで打ち切られない）ことの確認。
  it('includes fixed overhead without a response, including large CJK text', () => {
    const input = {
      model: 'test-model',
      messages: [makeUser('abcd')],
      systemPrompt: systemPromptFromText('中文'),
      tools: [{ name: '工具' }],
    };
    expect(countRequestTokens(input)).toEqual({
      source: 'estimate',
      tokens: Math.floor(
        1 + 2 + estimateTextTokens(JSON.stringify(input.tools)),
      ),
    });
    expect(estimateTextTokens('中'.repeat(100_001))).toBe(100_001);
  });

  // 【補足】実測 usage を再利用するケース: 1000（input）+ 200（output）+ 追加メッセージ 'abcd'（1）= 1201。
  // キャッシュ読み取り／作成トークン（700 / 100）を足していないこと＝二重計上していないことも確認している。
  it('uses input + output + new content and counts cache exactly once', () => {
    const { input, response } = request();
    expect(
      countRequestTokens({
        ...input,
        messages: [...input.messages, response, makeUser('abcd')],
      }),
    ).toEqual({ source: 'usage', tokens: 1201 });
  });

  it('reuses usage when the provider echoes a model alias instead of the key', () => {
    const { input, response } = request();
    // Providers may echo an alias such as `auto` in
    // completion payloads. The anchor fingerprint binds the canonical model
    // at request time, so the alias must not disable usage anchoring — that
    // would force every threshold check onto the overestimating heuristic.
    //
    // 日本語
    // プロバイダーは応答ペイロードで `auto` のような別名（alias）を返すことがある。anchor の指紋は
    // リクエスト時点の正式なモデルキーで作られているので、別名が返ってきても usage の再利用を無効にしてはならない。
    // 無効にすると、しきい値判定がすべて過大評価気味のヒューリスティック見積もりになってしまう。
    response.message = { ...response.message, model: 'auto' };
    expect(
      countRequestTokens({
        ...input,
        messages: [...input.messages, response, makeUser('abcd')],
      }),
    ).toEqual({ source: 'usage', tokens: 1201 });
    // A genuinely different canonical model still re-estimates via the
    // request fingerprint, which embeds the model used at anchor creation.
    //
    // 日本語
    // 本当に別の正式モデルに切り替わった場合は、anchor 作成時のモデルを含むリクエスト指紋が一致しないため、
    // 再見積もり（'estimate'）になる。
    expect(
      countRequestTokens({
        ...input,
        model: 'other-model',
        messages: [...input.messages, response, makeUser('abcd')],
      }).source,
    ).toBe('estimate');
  });

  // 【補足】指紋に含まれる要素（モデル、過去の履歴、システムプロンプト、ツール定義、投影オプション、応答内容）の
  // どれか 1 つでも変わるか、anchor／usage が欠けていれば、実測値は使えず見積もりに戻ることを確認する。
  // 見積もり値は小さな入力なので 1000（実測 input）未満になる＝実測値が混入していないことも確認している。
  it.each([
    'model',
    'history',
    'system',
    'tools',
    'projection',
    'response',
    'missing-anchor',
    'missing-usage',
  ])('re-estimates after %s changes', (change) => {
    const { input, response } = request();
    input.messages.push(response);
    if (change === 'model') input.model = 'other-model';
    if (change === 'history') input.messages[0] = makeUser('changed history');
    if (change === 'system')
      input.systemPrompt = systemPromptFromText('changed system');
    if (change === 'tools') input.tools = [];
    if (change === 'projection')
      input.projectionOptions = { targetModel: 'other-model' };
    if (change === 'response')
      response.message = {
        ...response.message,
        content: [{ type: 'text', text: 'changed answer' }],
      };
    if (change === 'missing-anchor') delete response.requestTokenAnchor;
    if (change === 'missing-usage') delete response.message.usage;
    expect(countRequestTokens(input).source).toBe('estimate');
    expect(countRequestTokens(input).tokens).toBeLessThan(1000);
  });

  // 【補足】anchor の指紋は createRequestTokenAnchor(input) を呼んだ時点（＝サンプリング開始前）で確定することを確認する。
  // 応答生成中にシステムプロンプトが変わった場合、送ったリクエストと次の入力は別物なので見積もりに戻るべき。
  it('captures input identity before overhead can change during sampling', () => {
    const { input, response } = request();
    const bindResponse = createRequestTokenAnchor(input);
    input.systemPrompt = systemPromptFromText('changed while sampling');
    response.requestTokenAnchor = bindResponse(response.message.content);
    expect(
      countRequestTokens({ ...input, messages: [...input.messages, response] })
        .source,
    ).toBe('estimate');
  });

  // 【補足】呼び出し側が既に作った API 用メッセージ（normalizedMessages）が履歴から作れるものと異なれば、
  // 実測値は信用できないので見積もりに戻ることを確認する。
  it('re-estimates when an explicit provider projection changes the request', () => {
    const { input, response } = request();
    const changed = {
      ...input,
      messages: [...input.messages, response],
      normalizedMessages: normalizeMessagesForAPI([
        makeUser('different input'),
      ]),
    };
    expect(countRequestTokens(changed).source).toBe('estimate');
  });

  // 【補足】セッション再開（resume）時のケース。応答メッセージ自体に usage が無くても、別途保存されていた
  // latestUsage の request_id が anchor の requestId と一致すれば再利用できる（1000 + 200 = 1200）。
  // request_id が違えば別の応答の usage なので使わない。
  it('reuses private persisted usage only for the exact response', () => {
    const { input, response } = request();
    const usage = { ...response.message.usage!, request_id: 'saved-request' };
    response.requestTokenAnchor = createRequestTokenAnchor(input)(
      response.message.content,
      'saved-request',
    );
    delete response.requestId;
    delete response.message.usage;
    const resumed = {
      ...input,
      messages: [...input.messages, response],
      latestUsage: usage,
    };
    expect(countRequestTokens(resumed)).toEqual({
      source: 'usage',
      tokens: 1200,
    });
    expect(
      countRequestTokens({
        ...resumed,
        latestUsage: { ...usage, request_id: 'different-request' },
      }).source,
    ).toBe('estimate');
  });

  // 【補足】最新の応答に usage が無い場合、それより古い応答の usage まで遡って使ってはいけない
  // （古い usage は現在の入力サイズを表さないため）。
  it('does not reuse older usage when the latest response lacks usage', () => {
    const { input, response } = request();
    const later = makeAssistant([{ type: 'text', text: 'later' }]);
    delete later.message.usage;
    expect(
      countRequestTokens({
        ...input,
        messages: [...input.messages, response, makeUser('next'), later],
      }).source,
    ).toBe('estimate');
  });

  // 【補足】1 つの応答が複数の assistant レコード（ブロックごと）に分割保存されていても、
  // 同じメッセージ ID の連続レコードを束ねて応答全体で指紋照合することを確認する。
  // 後半: 最後のブロックだけでは応答内容の指紋が一致しないので見積もりになる。
  it('validates the complete response when it is split into assistant blocks', () => {
    const { input, response } = request();
    const content = [
      { type: 'text' as const, text: 'first' },
      { type: 'text' as const, text: 'second' },
    ];
    const anchor = createRequestTokenAnchor(input)(content);
    const first: AssistantMessage = {
      ...response,
      requestTokenAnchor: anchor,
      message: {
        ...response.message,
        content: [content[0]],
        stop_reason: null,
        usage: undefined,
      },
    };
    const last: AssistantMessage = {
      ...response,
      requestTokenAnchor: anchor,
      message: { ...response.message, content: [content[1]] },
    };
    expect(
      countRequestTokens({
        ...input,
        messages: [...input.messages, first, last],
      }),
    ).toEqual({ source: 'usage', tokens: 1200 });
    expect(
      countRequestTokens({ ...input, messages: [...input.messages, last] })
        .source,
    ).toBe('estimate');
  });

  // 【補足】添付（attachment。ここではタスクリマインダー）は API 送信用に展開されたテキストで数える。
  // 生のデータオブジェクト（DTO）や 0 として数えると実際の送信量とずれる。
  // normalizedMessages を明示的に渡しても、渡さない場合と同じ結果になることも確認する。
  it('counts expanded attachments instead of their raw DTO or zero', () => {
    const attachment = {
      type: 'attachment',
      uuid: 'att',
      timestamp: new Date().toISOString(),
      attachment: {
        type: 'task_reminder',
        content: [
          {
            id: '1',
            subject: 'x'.repeat(40000),
            description: 'large',
            status: 'pending',
            blocks: [],
            blockedBy: [],
          },
        ],
        itemCount: 1,
      },
    } as unknown as Message;
    const input = {
      model: 'test-model',
      messages: [makeUser('prompt'), attachment],
    };
    expect(countRequestTokens(input).tokens).toBeGreaterThan(1000);
    expect(
      countRequestTokens({
        ...input,
        normalizedMessages: normalizeMessagesForAPI(input.messages),
      }),
    ).toEqual(countRequestTokens(input));
  });

  // 【補足】テスト名（中国語）の意味: 「圧縮でのツール結果の内容は標準のテキスト規則で見積もり、
  // 切り捨て（整数化）は合計に対してだけ行う」。ブロックごとに切り捨てると小さな値が 0 に潰れて過小評価になるため。
  // 文字列 content と、テキストブロック配列の content の両方を扱えること、空配列なら 0 になることも確認する。
  it('压缩工具结果内容按标准文本规则估算且只在总量上取整', () => {
    expect(
      estimateBlocksTokenCount([
        {
          type: 'tool_result',
          tool_use_id: 'first',
          content: 'abc',
          is_error: false,
        },
        {
          type: 'tool_result',
          tool_use_id: 'second',
          content: Object.freeze([Object.freeze({ type: 'text', text: '中' })]),
          is_error: true,
        },
      ]),
    ).toBe(Math.floor(estimateTextTokens('abc') + estimateTextTokens('中')));
    expect(estimateBlocksTokenCount([])).toBe(0);
  });

  // 【補足】ツール結果内の画像は base64 文字列の長さ（ここでは 4 万文字）ではなく、画像 1 枚あたりの
  // 固定コスト（IMAGE_TOKEN_ESTIMATE = 3000）で数えることを確認する。圧縮側（estimateBlocksTokenCount）と
  // リクエスト計数側（countRequestTokens）で同じ値になることも確認している。
  it('uses fixed image costs inside tool results instead of base64 size', () => {
    const image = {
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        mediaType: 'image/png' as const,
        data: 'a'.repeat(40000),
      },
    };
    const messages = [
      { role: 'tool' as const, toolCallId: 'tool', content: [image] },
    ];
    expect(
      estimateBlocksTokenCount([
        {
          type: 'tool_result',
          tool_use_id: 'tool',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: image.source.mediaType,
                data: image.source.data,
              },
            },
          ],
          is_error: false,
        },
      ]),
    ).toBe(3000);
    expect(
      countRequestTokens({
        model: 'test-model',
        messages: [],
        normalizedMessages: messages,
      }).tokens,
    ).toBe(3000);
  });
});
