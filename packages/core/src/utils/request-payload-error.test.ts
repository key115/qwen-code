/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  getRequestPayloadTooLargeInfo,
  REQUEST_PAYLOAD_TOO_LARGE_RECOVERY_MESSAGE,
} from './request-payload-error.js';
import { getContextLengthExceededInfo } from './contextLengthError.js';

// 【補足】このファイルの役割: request-payload-error.ts の getRequestPayloadTooLargeInfo（モデルへのリクエストが
// HTTP 413 = 本文が大きすぎる、で拒否されたかの判定）と復旧メッセージ定数の単体テスト。
// 本番では core/llm-chat.ts が 413 を検知すると、会話履歴を一度だけ圧縮（reactive compaction）して再送し、
// それでも駄目なら REQUEST_PAYLOAD_TOO_LARGE_RECOVERY_MESSAGE を表示する。
// 413 は LLM サーバー本体ではなく、手前のリバースプロキシ（nginx 等）が HTML のエラーページで返すことが多いため、
// ステータスが残っている場合・cause に包まれている場合・文言しか残っていない場合のそれぞれで判定できるかを検証する。

function sdkStyle413(message?: string): Error {
  // Shape mirrors the OpenAI SDK's APIError for a 413 served as an HTML
  // error page by a reverse proxy (#10380).
  // リバースプロキシが 413 を HTML のエラーページとして返したときの、OpenAI SDK の APIError の形を再現する（#10380）。
  // 【補足】message を渡せば本文を差し替えられる。status: 413 は Object.assign で Error に後付けしている。
  return Object.assign(
    new Error(
      message ??
        '413 POST https://gateway.internal/v1/chat/completions: Request Entity Too Large\n' +
          '<html>\n<head><title>413 Request Entity Too Large</title></head>\n' +
          '<body><center><h1>413 Request Entity Too Large</h1></center></body>\n</html>',
    ),
    { status: 413 },
  );
}

describe('getRequestPayloadTooLargeInfo', () => {
  it('detects an SDK-style 413 with an HTML error page body', () => {
    expect(getRequestPayloadTooLargeInfo(sdkStyle413()).isTooLarge).toBe(true);
  });

  it('detects a bare status 413 without any wording', () => {
    const error = Object.assign(new Error('bad request'), { status: 413 });
    expect(getRequestPayloadTooLargeInfo(error).isTooLarge).toBe(true);
  });

  // 【補足】new Error(msg, { cause }) で別のエラーに包まれていても、cause を辿って 413 を見つける。
  it('finds the status through a wrapping cause chain', () => {
    const wrapped = new Error('request failed', { cause: sdkStyle413() });
    expect(getRequestPayloadTooLargeInfo(wrapped).isTooLarge).toBe(true);
  });

  it('exposes the deep-found status so re-thrown errors keep it', () => {
    // The actionable-error copy in llm-chat must reuse this cause-aware
    // result; a shallow top-level lookup returns undefined here (#10380).
    // llm-chat で対処方法付きのエラーを作り直す際は、この cause を辿った結果を再利用しなければならない。
    // 最上位だけを見る浅い参照では、ここで undefined になってしまう（#10380）。
    const wrapped = new Error('request failed', { cause: sdkStyle413() });
    expect(getRequestPayloadTooLargeInfo(wrapped).status).toBe(413);
    expect(getRequestPayloadTooLargeInfo(sdkStyle413()).status).toBe(413);
    // A wording-only match carries no status.
    // 文言だけで一致した場合は status を持たない。
    expect(
      getRequestPayloadTooLargeInfo(new Error('payload too large')).status,
    ).toBeUndefined();
  });

  // 【補足】途中の層でステータスが失われても、413 の標準的な理由句（reason phrase）の文言で判定できる。
  it('falls back to standard 413 reason phrases when status is lost', () => {
    for (const message of [
      'Request Entity Too Large',
      'The request body is too large for this gateway',
      'payload too large',
      'Content Too Large',
    ]) {
      expect(getRequestPayloadTooLargeInfo(new Error(message)).isTooLarge).toBe(
        true,
      );
    }
  });

  it('does not fire for other statuses or unrelated messages', () => {
    expect(
      getRequestPayloadTooLargeInfo(
        Object.assign(new Error('nope'), { status: 400 }),
      ).isTooLarge,
    ).toBe(false);
    expect(
      getRequestPayloadTooLargeInfo(
        Object.assign(new Error('server exploded'), { status: 500 }),
      ).isTooLarge,
    ).toBe(false);
    expect(
      getRequestPayloadTooLargeInfo(new Error('connection timed out'))
        .isTooLarge,
    ).toBe(false);
    // A stray "413" that is not a 413 reason phrase must not match.
    // 413 の理由句ではない、たまたま含まれた "413" という数字には一致してはならない。
    expect(
      getRequestPayloadTooLargeInfo(new Error('task 413 failed unexpectedly'))
        .isTooLarge,
    ).toBe(false);
    expect(getRequestPayloadTooLargeInfo(null).isTooLarge).toBe(false);
    expect(getRequestPayloadTooLargeInfo('plain string').isTooLarge).toBe(
      false,
    );
  });

  it('does not widen token-wording overflow detection for 413s', () => {
    // Regression: a 413 must stay unrecognized by the token-wording
    // detector, so upload/file endpoints and other shared helpers never
    // see it as a context overflow; recovery is model-request-scoped.
    // 回帰テスト: 413 はトークン数の文言で判定する検出器（contextLengthError.ts）には認識されないままで
    // なければならない。そうしておけば、アップロード/ファイル系エンドポイントや他の共有ヘルパーが 413 を
    // コンテキスト超過と見なすことはない。復旧処理（履歴圧縮）はモデルへのリクエストに限定されている。
    expect(getContextLengthExceededInfo(sdkStyle413()).isExceeded).toBe(false);
  });

  // 【補足】ユーザー向けメッセージに「新しいセッションを開始する」という具体的な対処と 413 が含まれることを確認する。
  it('keeps the recovery message actionable', () => {
    expect(REQUEST_PAYLOAD_TOO_LARGE_RECOVERY_MESSAGE).toMatch(
      /start a new session/i,
    );
    expect(REQUEST_PAYLOAD_TOO_LARGE_RECOVERY_MESSAGE).toMatch(/413/);
  });
});
