/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ptl-retry.ts の単体テスト。PTL（prompt-too-long＝プロンプトがモデルの
// コンテキスト上限を超えた）エラーで要約リクエストが失敗したとき、履歴の先頭（古い API ラウンド）を
// 切り捨てて再試行する仕組みを検証する。対象の関数:
//   - groupMessagesByApiRound : 履歴を API ラウンド（assistant の message.id が変わる所）で区切る
//   - parseTokenGapFromError  : エラーメッセージから「何トークン超過したか」を読み取る
//   - isPromptTooLongError    : Provider 層で正規化された kind === 'prompt_too_long' かを判定する
//   - truncateHeadForPtlRetry : 先頭のグループを落とした履歴を作る
//   - withPtlRetry            : 生成関数を PTL 時に最大 MAX_PTL_RETRIES 回まで再試行するラッパー
// 本番では fork-compact.ts が要約リクエストを withPtlRetry で包んでいる。
import { describe, it, expect, vi } from 'vitest';
import { ClientError } from '../client/clientError.js';
import { classifyClientError, ModelInferenceError } from '../provider/modelInferenceError.js';
import type { Message, AssistantMessage } from './message-types.js';
import { getContentBlocks } from './message-types.js';
import { makeUser, makeAssistant } from './test-helpers.js';
import {
  groupMessagesByApiRound,
  parseTokenGapFromError,
  isPromptTooLongError,
  truncateHeadForPtlRetry,
  withPtlRetry,
  PTL_RETRY_MARKER,
  MAX_PTL_RETRIES,
  type PtlRecoveryObservation,
} from './ptl-retry.js';

// 【補足】HTTP 400 のクライアントエラーを Provider 層の分類関数（classifyClientError）に通して作る推論エラー。
// メッセージ文言によって kind（'prompt_too_long' など）が本番と同じ規則で決まるので、
// テストでも「Provider が PTL と判定したか」を本物のロジックで再現できる。
// phase: 'before_output' は「出力が始まる前に失敗した」ことを表す。
function providerError(message = ''): ModelInferenceError {
  return new ModelInferenceError(message, {
    ...classifyClientError(new ClientError(message, { statusCode: 400 })),
    phase: 'before_output',
  });
}

function userMsg(text: string): Message {
  return makeUser([{ type: 'text' as const, text }]);
}

// 【補足】assistant メッセージを作る。makeAssistant は毎回一意の message.id を振るので、
// 同じ API ラウンドを表したいときだけ overrideId で ID を揃える。
function modelMsg(text: string, overrideId?: string): AssistantMessage {
  const msg = makeAssistant([{ type: 'text' as const, text }]);
  if (overrideId) {
    msg.message = { ...msg.message, id: overrideId };
  }
  return msg;
}

// 【補足】OpenAI 互換プロバイダーがよく返す「最大コンテキスト長」エラーの文言 2 種類。
// 上限と要求トークン数が書かれているが、parseTokenGapFromError では超過量を解析しない想定（下のテスト参照）。
const maximumContextLengthMessage =
  "This model's maximum context length is 1048576 tokens. However, you requested 1052983 tokens (1004983 in the messages, 48000 in the completion). Please reduce the length of the messages or completion.";
const maximumContextLengthResultedMessage =
  "This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens.";

// 【補足】上流プロバイダーのエラー本文が JSON 文字列の中にさらに JSON 文字列として入れ子になっている
// （Qoder API 経由の）現実的なエラー形を再現する。Object.assign で status: 400 を後付けしている。
function nestedMaximumContextLengthError(): Error {
  const body = JSON.stringify({
    code: 'provider_error',
    message: 'Error in upstream response',
    details: JSON.stringify({
      error: {
        code: 'invalid_request_error',
        message: maximumContextLengthMessage,
      },
    }),
  });
  return Object.assign(providerError(`Qoder API error: BAD_REQUEST - ${body}`), {
    status: 400,
  });
}

// 【補足】表示用メッセージには PTL を示す語が無いが、Provider 層が構造化情報から
// kind: 'prompt_too_long' を付けたエラー（入力長の範囲外エラー）。kind だけで PTL と判定されることの確認に使う。
function structuredInputLengthError(
  message = 'Range of input length should be [1, 983616]',
): Error {
  return Object.assign(
    providerError(
      'inference.remoteChat.stream failed (400): Error in upstream response',
    ),
    {
      status: 400,
      kind: 'prompt_too_long',
      qoderApiError: {
        code: 'provider_error',
        message: 'Error in upstream response',
        body: JSON.stringify({
          statusCodeValue: 400,
          body: JSON.stringify({
            code: 'provider_error',
            message: 'Error in upstream response',
            details: JSON.stringify({
              error: { code: 'invalid_parameter_error', message },
            }),
          }),
        }),
      },
    },
  );
}

// 【補足】API ラウンドの区切り方を検証する。区切りは「直前と異なる assistant の message.id が現れたとき」だけで、
// user メッセージ（ツール結果を含む）は直前のグループに入る。最初の assistant より前の user は独立した先頭グループになる。
describe('groupMessagesByApiRound', () => {
  it('should return empty array for empty input', () => {
    expect(groupMessagesByApiRound([])).toEqual([]);
  });

  it('should group by assistant message.id boundaries', () => {
    const q1 = userMsg('q1');
    const a1 = modelMsg('a1'); // unique id from makeAssistant （makeAssistant が振る一意の ID）
    const q2 = userMsg('q2');
    const a2 = modelMsg('a2'); // different unique id （a1 とは別の一意の ID）
    const messages = [q1, a1, q2, a2];
    const groups = groupMessagesByApiRound(messages);
    // Each new assistant id starts a new group:
    // group 0: [q1]  (preamble before first assistant)
    // group 1: [a1, q2]  (a1's round, includes follow-up user)
    // group 2: [a2]  (a2's round)
    //
    // 日本語
    // 新しい assistant ID が現れるたびに新しいグループが始まる:
    // グループ 0: [q1]      （最初の assistant より前の前置き部分）
    // グループ 1: [a1, q2]  （a1 のラウンド。後続の user を含む）
    // グループ 2: [a2]      （a2 のラウンド）
    expect(groups).toHaveLength(3);
    expect(groups[0]).toEqual([q1]);
    expect(groups[1]).toEqual([a1, q2]);
    expect(groups[2]).toEqual([a2]);
  });

  // 【補足】同じ message.id を共有する assistant（ツール呼び出しと最終応答）と、その間のツール結果は
  // 1 つのグループにまとまる。ツール呼び出しと結果を別グループに分けて片方だけ落とすと API エラーになるため。
  it('should keep tool call/response pairs with same assistant id in one group', () => {
    const sharedId = 'shared-assistant-id';
    const q = userMsg('do something');
    // Tool call and final response share the same message.id (same API round)
    // ツール呼び出しと最終応答は同じ message.id を共有する（同じ API ラウンド）
    const toolCall = modelMsg('', sharedId);
    // Override content to be a tool_use block
    // content を tool_use ブロックに差し替える
    toolCall.message = {
      ...toolCall.message,
      content: [
        { type: 'tool_use' as const, id: 'some-id', name: 'Read', input: {} },
      ],
    };
    const toolResult = makeUser([
      {
        type: 'tool_result' as const,
        tool_use_id: 'some-id',
        content: 'data',
        is_error: false,
      },
    ]);
    const done = modelMsg('done', sharedId); // same API round （同じ API ラウンド）
    const messages: Message[] = [q, toolCall, toolResult, done];
    const groups = groupMessagesByApiRound(messages);
    // group 0: [q]  (preamble)
    // group 1: [toolCall, toolResult, done]  (all share same assistant id)
    // グループ 0: [q]（前置き）
    // グループ 1: [toolCall, toolResult, done]（すべて同じ assistant ID を共有）
    expect(groups).toHaveLength(2);
    expect(groups[1]).toHaveLength(3);
  });

  // 【補足】ID が異なる 2 回のツール呼び出しは、それぞれの結果と一緒に別々のグループになる。
  it('should split tool calls from different API rounds', () => {
    const q = userMsg('do something');
    const toolCall1 = makeAssistant([
      { type: 'tool_use' as const, id: 'id-1', name: 'Read', input: {} },
    ]);
    const toolResult1 = makeUser([
      {
        type: 'tool_result' as const,
        tool_use_id: 'id-1',
        content: 'data1',
        is_error: false,
      },
    ]);
    // New API round — different message.id from makeAssistant
    // 新しい API ラウンド — makeAssistant により別の message.id になる
    const toolCall2 = makeAssistant([
      { type: 'tool_use' as const, id: 'id-2', name: 'Write', input: {} },
    ]);
    const toolResult2 = makeUser([
      {
        type: 'tool_result' as const,
        tool_use_id: 'id-2',
        content: 'data2',
        is_error: false,
      },
    ]);
    const messages: Message[] = [
      q,
      toolCall1,
      toolResult1,
      toolCall2,
      toolResult2,
    ];
    const groups = groupMessagesByApiRound(messages);
    // group 0: [q]
    // group 1: [toolCall1, toolResult1]
    // group 2: [toolCall2, toolResult2]
    // グループ 0: [q] / グループ 1: [toolCall1, toolResult1] / グループ 2: [toolCall2, toolResult2]
    expect(groups).toHaveLength(3);
  });

  it('should handle single message', () => {
    const hello = userMsg('hello');
    const groups = groupMessagesByApiRound([hello]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toEqual([hello]);
  });
});

// 【補足】エラーメッセージから超過トークン数（使用数 − 上限）を読み取る処理を検証する。
// 超過量が分かれば、その分だけ古いグループを落とせばよい（分からなければ 20% を落とすフォールバックになる）。
describe('parseTokenGapFromError', () => {
  // 【補足】「使用数が先・上限が後」の文言。150,000 − 128,000 = 22,000。
  it('should parse "N tokens > M" format', () => {
    const error = providerError(
      'Request contains 150000 tokens which exceeds the limit of 128000',
    );
    expect(parseTokenGapFromError(error)).toBe(22000);
  });

  // 【補足】桁区切りのカンマを含む数値も解析できる。1,500,000 − 1,048,576 = 451,424。
  it('should parse with commas in numbers', () => {
    const error = providerError('Prompt has 1,500,000 tokens, limit is 1,048,576');
    expect(parseTokenGapFromError(error)).toBe(451424);
  });

  // 【補足】「上限が先・実際の使用数が後」の文言。922,784 − 922,000 = 784。
  it('should parse a configured limit before the actual input count', () => {
    const error = providerError(
      'Input tokens exceed the configured limit of 922000 tokens. Your messages resulted in 922784 tokens.',
    );
    expect(parseTokenGapFromError(error)).toBe(784);
  });

  // 【補足】入れ子 JSON の「maximum context length」エラーは超過量を解析しない（null）。
  // 「requested」の数には completion（出力）分も含まれ、メッセージ分だけの超過量と一致しないため【推測】。
  it('should leave the provider maximum context length gap unparsed', () => {
    expect(
      parseTokenGapFromError(nestedMaximumContextLengthError()),
    ).toBeNull();
  });

  it('should leave a maximum context length gap with resulted in wording unparsed', () => {
    expect(
      parseTokenGapFromError(providerError(maximumContextLengthResultedMessage)),
    ).toBeNull();
  });

  // 【補足】PTL と無関係なエラーや null/undefined では null。文字列のエラーもそのまま解析できる。
  it('should return null for non-PTL errors', () => {
    expect(parseTokenGapFromError(providerError('quota exceeded'))).toBeNull();
  });

  it('should return null for null/undefined', () => {
    expect(parseTokenGapFromError(null)).toBeNull();
    expect(parseTokenGapFromError(undefined)).toBeNull();
  });

  it('should handle string errors', () => {
    expect(
      parseTokenGapFromError('contains 200000 tokens > maximum 128000'),
    ).toBe(72000);
  });
});

// 【補足】PTL 判定は Provider 層が付けた正規化済みの kind だけを見る（文言の解析は Provider の責務）ことを検証する。
// ここで文言や HTTP ステータスから独自に判定すると、Provider 側の分類と食い違うおそれがあるため。
describe('isPromptTooLongError', () => {
  it('uses the Provider kind even without a matching display message', () => {
    expect(isPromptTooLongError(structuredInputLengthError())).toBe(true);
  });
  // 【補足】'Too many tokens' という文言だけ、HTTP 413（ペイロード過大）だけ、Qoder の診断本文だけでは
  // PTL と判定しない（kind が 'prompt_too_long' でない限り false）。
  it('does not reclassify text, HTTP status or Qoder diagnostics', () => {
    expect(isPromptTooLongError(new Error('Too many tokens'))).toBe(false);
    expect(isPromptTooLongError({ status: 413 })).toBe(false);
    expect(isPromptTooLongError({ kind: 'invalid_request', message: 'Prompt is too long',
      qoderApiError: { body: JSON.stringify({ error: { message: 'Too many tokens' } }) },
    })).toBe(false);
  });
  // 【補足】null / undefined / 文字列そのもの / 別の kind はすべて PTL ではない。
  it.each([null, undefined, 'prompt_too_long', { kind: 'quota_exhausted' }])(
    'rejects errors without the normalized PTL kind: %s', (error) => {
      expect(isPromptTooLongError(error)).toBe(false);
    },
  );
});

// 【補足】先頭グループを落として再試行用の履歴を作る処理を検証する。
// 落とした結果の先頭が assistant になった場合は、API の「user と assistant が交互に並ぶ」要件を満たすため、
// PTL_RETRY_MARKER（「以前の会話は切り捨てられた」旨）を持つ合成 user メッセージ（isMeta）を先頭に付ける。
describe('truncateHeadForPtlRetry', () => {
  // 【補足】グループが 1 つしか無ければ落とせるものが無いので null（＝回復不能）。
  it('should return null when less than 2 groups', () => {
    expect(truncateHeadForPtlRetry([userMsg('hello')], providerError())).toBeNull();
  });

  // 【補足】超過量が解析できないエラーでは、グループ数の 20%（最低 1 つ）を落とすフォールバックになる。
  it('should drop 20% of groups on unparseable error', () => {
    const messages = [
      userMsg('q1'),
      modelMsg('a1'),
      userMsg('q2'),
      modelMsg('a2'),
      userMsg('q3'),
      modelMsg('a3'),
      userMsg('q4'),
      modelMsg('a4'),
      userMsg('q5'),
      modelMsg('a5'),
    ];
    const result = truncateHeadForPtlRetry(messages, providerError('unknown'));
    expect(result).not.toBeNull();
    // 6 groups total, floor(6 * 0.2) = 1 group dropped
    // First group [userMsg('q1')] is dropped
    // Remaining starts with modelMsg('a1') → marker prepended
    //
    // 日本語
    // 全 6 グループ、floor(6 * 0.2) = 1 グループを落とす
    // 先頭グループ [userMsg('q1')] が落とされる
    // 残りは modelMsg('a1') から始まる → マーカー（合成 user メッセージ）が先頭に付く
    expect(result![0].type).toBe('user');
    expect(result![0].isMeta).toBe(true);
    const blocks = getContentBlocks(result![0]);
    expect(blocks[0]).toEqual(
      expect.objectContaining({
        type: 'text',
        text: PTL_RETRY_MARKER,
      }),
    );
  });

  // 【補足】再試行を繰り返す場合、前回付けたマーカーを先に取り除いてからグループ化する。
  // 取り除かないとマーカーが独立したグループとして数えられ、本来落とすべき会話が残ってしまう。
  it('should strip existing retry marker before regrouping', () => {
    const messages: Message[] = [
      makeUser([{ type: 'text' as const, text: PTL_RETRY_MARKER }], {
        isMeta: true,
      }),
      modelMsg('a1'),
      userMsg('q2'),
      modelMsg('a2'),
      userMsg('q3'),
      modelMsg('a3'),
    ];
    const result = truncateHeadForPtlRetry(messages, providerError('unknown'));
    expect(result).not.toBeNull();
    // After stripping marker, should have 3 groups, drop floor(20%) = 1
    // マーカーを除くと 3 グループになり、floor(20%) → 最低 1 グループを落とす
  });

  // 【補足】切り捨て後の先頭は必ず user になる（assistant で始まる履歴は API が受け付けないため）。
  it('should prepend user marker when first remaining is model', () => {
    const messages = [
      userMsg('q1'),
      modelMsg('a1'),
      userMsg('q2'),
      modelMsg('a2'),
    ];
    const result = truncateHeadForPtlRetry(messages, providerError('error'));
    if (result && result[0]?.type === 'assistant') {
      // Should have been prepended
      // （ここに来たら失敗）マーカーが先頭に付いているはず
      expect(false).toBe(true);
    }
    // First message should always be user type
    // 先頭メッセージは常に user 型であるべき
    expect(result?.[0]?.type).toBe('user');
  });

  // 【補足】全グループを落として空の履歴にすることはしない（最低 1 グループは残す）。
  it('should never drop all groups', () => {
    const messages = [userMsg('q1'), modelMsg('a1')];
    const result = truncateHeadForPtlRetry(messages, providerError('error'));
    // 2 groups, should drop at most 1
    // 2 グループなので、落とすのは最大 1 つ
    expect(result).not.toBeNull();
    expect(result!.length).toBeGreaterThan(0);
  });
});

// 【補足】生成関数（generate。本番では要約リクエストを送る関数）を PTL 時に再試行するラッパーを検証する。
// generate は vi.fn() のモックで、mockRejectedValueOnce（1 回目だけ失敗）→ mockResolvedValue（以降成功）
// のように呼び出しごとの結果を指定している。mock.calls[1]?.[0] は「2 回目の呼び出しの第 1 引数（＝履歴）」。
// onRecovery は回復の試行ごとに呼ばれる監視者（テレメトリ用）で、その失敗が本処理に影響しないことも確認する。
describe('withPtlRetry', () => {
  // 【補足】kind による PTL エラーで 1 回失敗した後、古い先頭を落とした履歴で再送して成功する。
  // 監視者には outcome: 'ready'（切り捨てて再試行する）、attempt: 1 が通知される。
  it('truncates history and resends compaction after a structured input length failure', async () => {
    const messages = [
      userMsg('old question'),
      modelMsg('old answer'),
      userMsg('current question'),
    ];
    const generate = vi
      .fn()
      .mockRejectedValueOnce(structuredInputLengthError())
      .mockResolvedValue('summary');
    const onRecovery = vi.fn();

    await expect(
      withPtlRetry(generate, messages, { onRecovery }),
    ).resolves.toBe('summary');
    expect(generate).toHaveBeenCalledTimes(2);
    expect(generate.mock.calls[1]?.[0]).not.toContain(messages[0]);
    expect(generate.mock.calls[1]?.[0]).toContain(messages[2]);
    expect(onRecovery).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'ready', attempt: 1 }),
    );
  });

  it('should return result on first success', async () => {
    const generateFn = vi.fn().mockResolvedValue('summary');
    const messages = [userMsg('hello')];
    const result = await withPtlRetry(generateFn, messages);
    expect(result).toBe('summary');
    expect(generateFn).toHaveBeenCalledTimes(1);
  });

  // 【補足】入れ子 JSON の最大コンテキスト長エラーも PTL として再試行され、最新のメッセージは残る。
  it('should retry after the nested provider maximum context length error', async () => {
    const generateFn = vi
      .fn()
      .mockRejectedValueOnce(nestedMaximumContextLengthError())
      .mockResolvedValue('summary after retry');
    const messages = [
      userMsg('q1'),
      modelMsg('a1'),
      userMsg('q2'),
      modelMsg('a2'),
    ];

    await expect(withPtlRetry(generateFn, messages)).resolves.toBe(
      'summary after retry',
    );
    expect(generateFn).toHaveBeenCalledTimes(2);
    expect(generateFn.mock.calls[1]?.[0]).not.toContain(messages[0]);
    expect(generateFn.mock.calls[1]?.[0]).toContain(messages.at(-1));
  });

  // 【補足】Provider 層が PTL と分類する代表的な文言（汎用の文言と、上流のエラーコード 1261）で再試行できる。
  it.each([
    'Too many tokens in request',
    'Error in upstream response: {"error":{"code":"1261","message":"Prompt exceeds max length"}}',
  ])('should retry on PTL error and succeed: %s', async (message) => {
    const generateFn = vi
      .fn()
      .mockRejectedValueOnce(providerError(message))
      .mockResolvedValue('summary after retry');

    const messages = [
      userMsg('q1'),
      modelMsg('a1'),
      userMsg('q2'),
      modelMsg('a2'),
    ];
    const result = await withPtlRetry(generateFn, messages);
    expect(result).toBe('summary after retry');
    expect(generateFn).toHaveBeenCalledTimes(2);
    expect(generateFn.mock.calls[1]?.[0]).not.toContain(messages[0]);
    expect(generateFn.mock.calls[1]?.[0]).toContain(messages.at(-1));
  });

  // 【補足】PTL 以外のエラー（クォータ超過など）は再試行せず、そのまま投げる（1 回しか呼ばない）。
  it('should throw non-PTL errors immediately', async () => {
    const generateFn = vi.fn().mockRejectedValue(providerError('quota exceeded'));

    await expect(withPtlRetry(generateFn, [userMsg('hello')])).rejects.toThrow(
      'quota exceeded',
    );
    expect(generateFn).toHaveBeenCalledTimes(1);
  });

  // 【補足】毎回 PTL で失敗する場合、初回 + 最大 3 回の再試行で諦めて元のエラーを投げる（無限ループ防止）。
  // 監視者には 'ready' が 3 回、最後に 'stopped'（stopReason: 'retry_exhausted'）が通知される。
  it('should throw after MAX_PTL_RETRIES attempts', async () => {
    const generateFn = vi.fn().mockRejectedValue(providerError('Too many tokens'));

    const messages = Array.from({ length: 20 }, (_, i) => [
      userMsg(`q${i}`),
      modelMsg(`a${i}`),
    ]).flat();

    const onRecovery = vi.fn();
    await expect(
      withPtlRetry(generateFn, messages, { onRecovery }),
    ).rejects.toThrow('Too many tokens');
    // 1 initial + MAX_PTL_RETRIES retries
    // 初回の 1 回 + MAX_PTL_RETRIES 回の再試行
    expect(generateFn).toHaveBeenCalledTimes(MAX_PTL_RETRIES + 1);
    expect(onRecovery.mock.calls.map(([event]) => event.outcome)).toEqual([
      'ready',
      'ready',
      'ready',
      'stopped',
    ]);
    expect(onRecovery.mock.lastCall?.[0]).toMatchObject({
      stopReason: 'retry_exhausted',
      attempt: MAX_PTL_RETRIES + 1,
      droppedMessages: 0,
    });
  });

  // 【補足】監視者（onRecovery）が同期的に例外を投げても、切り捨て・再試行の判断も、最終的に投げられる
  // エラー（同じオブジェクト）も変わらないことを確認する。テレメトリの不具合で本処理を壊さないため。
  it('isolates recovery observer errors without changing truncation or the terminal error', async () => {
    const error = providerError('Too many tokens');
    const generateFn = vi
      .fn<(messages: Message[]) => Promise<string>>()
      .mockRejectedValueOnce(error)
      .mockResolvedValue('summary');
    const messages = [userMsg('first'), modelMsg('answer'), userMsg('last')];
    const onRecovery = vi.fn<(observation: PtlRecoveryObservation) => void>(
      () => {
        throw providerError('observer failed');
      },
    );
    await expect(
      withPtlRetry(generateFn, messages, { onRecovery }),
    ).resolves.toBe('summary');
    expect(generateFn).toHaveBeenCalledTimes(2);
    expect(generateFn.mock.calls[1]?.[0]).not.toContain(messages[0]);
    expect(generateFn.mock.calls[1]?.[0]).toContain(messages[2]);
    const terminalError = providerError('quota exceeded');
    await expect(
      withPtlRetry(vi.fn().mockRejectedValue(terminalError), messages, {
        onRecovery,
      }),
    ).rejects.toBe(terminalError);
    expect(onRecovery.mock.lastCall?.[0]).toMatchObject({
      outcome: 'stopped',
      stopReason: 'non_ptl',
    });
  });

  // 【補足】監視者が async 関数で reject（非同期の失敗）しても、その完了を待たず、本処理の結果に影響しない。
  // 末尾の await Promise.resolve() は、マイクロタスクを 1 回進めて未処理の Promise 拒否（unhandled rejection）が
  // 起きないことをテストランナーに検出させるため【推測】。
  it('isolates rejected recovery observations without waiting for them', async () => {
    const onRecovery = vi.fn(async () => {
      throw providerError('async observer failed');
    });
    const messages = [userMsg('first'), modelMsg('answer'), userMsg('last')];
    const generate = vi
      .fn()
      .mockRejectedValueOnce(providerError('Too many tokens'))
      .mockResolvedValue('summary');
    await expect(
      withPtlRetry(generate, messages, { onRecovery }),
    ).resolves.toBe('summary');
    const error = providerError('quota exceeded');
    await expect(
      withPtlRetry(vi.fn().mockRejectedValue(error), messages, { onRecovery }),
    ).rejects.toBe(error);
    await Promise.resolve();
  });

  // 【補足】所要時間の計測用時計（performance.now）が例外を投げても、元のエラーがそのまま投げられること、
  // また監視者がいなければ時計自体を呼ばない（無駄な計測をしない）ことを確認する。
  // 監視者がいる場合、計測できなかった actionDurationMs は undefined として通知される。
  // vi.spyOn で差し替えた時計は finally で mockRestore() して必ず元に戻す。
  it('keeps the original failure when observation clocks throw and skips clocks without an observer', async () => {
    const error = providerError('quota exceeded');
    const now = vi.spyOn(performance, 'now').mockImplementation(() => {
      throw providerError('clock failed');
    });
    try {
      await expect(
        withPtlRetry(vi.fn().mockRejectedValue(error), [userMsg('hello')]),
      ).rejects.toBe(error);
      expect(now).not.toHaveBeenCalled();
      const onRecovery = vi.fn();
      await expect(
        withPtlRetry(vi.fn().mockRejectedValue(error), [userMsg('hello')], {
          onRecovery,
        }),
      ).rejects.toBe(error);
      expect(onRecovery).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: 'stopped',
          stopReason: 'non_ptl',
          actionDurationMs: undefined,
        }),
      );
    } finally {
      now.mockRestore();
    }
  });

  // 【補足】メッセージが 1 件しか無く切り捨てられない場合は、再試行せず元のエラーを投げ、
  // 監視者には stopReason: 'cannot_truncate' が通知される。
  it('should throw if truncation is not possible', async () => {
    const generateFn = vi
      .fn()
      .mockRejectedValue(providerError('Prompt is too long'));

    // Only one message, can't truncate
    // メッセージが 1 件だけなので切り捨てられない
    const onRecovery = vi.fn();
    await expect(
      withPtlRetry(generateFn, [userMsg('hello')], { onRecovery }),
    ).rejects.toThrow('Prompt is too long');
    expect(generateFn).toHaveBeenCalledTimes(1);
    expect(onRecovery).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'stopped',
        stopReason: 'cannot_truncate',
        droppedMessages: 0,
      }),
    );
  });
});
