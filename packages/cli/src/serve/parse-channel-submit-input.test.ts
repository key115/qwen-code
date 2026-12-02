/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseChannelSubmitInput } from './hosted-harness-session.js';

// The closed guard of the channel operations route: it is the last place a
// malformed `submit_input` can be refused before staging side-effects.
// チャネル操作ルートの閉じた（余計な形を許さない）ガード。ここは、不正な `submit_input` を
// ステージング（副作用）の前に拒否できる最後の場所である。
//
// 【補足】このファイルの役割: hosted-harness-session/interaction-routes.ts の parseChannelSubmitInput()
// （hosted-harness-session.ts から再 export）のユニットテスト。同ファイルのチャネル操作ルートが
// kind: 'submit_input' の本文をこの関数で検証し、undefined（不正）なら 400 invalid_channel_operation を返す。
// ここでは (1) replyContext のサイズ上限（MANAGED_CHANNEL_LIMITS.maxReplyContextBytes = 8 KiB）と、
// (2) Java 製コントロールプレーンが null メンバーを省いて送ってくる形の受け入れ、を検証する。

// 【補足】メール（email アダプター）のスレッドへの返信を想定した、正しい submit_input 本文を作る。
// replyContext だけを引数で差し替えられる。
function body(replyContext: unknown): Record<string, unknown> {
  return {
    inputId: 'chin-001',
    channelInstanceId: 'mail-1',
    accountId: 'agent@example.com',
    accountGeneration: 1,
    platformEventId: '1700:42',
    semanticRevision: 1,
    scope: {
      kind: 'chat_thread',
      senderId: null,
      chatId: 'alice@example.com',
      threadId: 'thread-1',
    },
    policy: {
      adapter: 'email',
      senderPolicy: 'allowlist',
      allowedSenders: ['alice@example.com'],
      dispatchMode: 'followup',
    },
    senderId: 'alice@example.com',
    chatId: 'alice@example.com',
    threadId: 'thread-1',
    subject: 'Build status',
    text: 'please check',
    attachments: [],
    replyContext,
  };
}

// 【補足】replyContext（アダプター固有の不透明な値）は JSON 化した UTF-8 バイト数で上限判定される。
describe('parseChannelSubmitInput reply context bound', () => {
  // 【補足】9,000 文字の pad を含む replyContext は 8 KiB を超えるので undefined（拒否）になること。
  it('refuses a reply context over the bound before anything side-effects', () => {
    expect(
      parseChannelSubmitInput(body({ pad: 'p'.repeat(9000) })),
    ).toBeUndefined();
  });

  // 【補足】上限内の replyContext はそのまま保持され、null も受け付けること。
  // 【注意: 実装との差異】テスト名は「境界を含む」だが、使っている値（pad 8,000 文字＋α で約 8,026 バイト）は
  // 上限 8,192 バイトちょうどではなく、境界値そのものは検証していない。
  it('admits a reply context inside the bound, including the boundary', () => {
    const inside = { parent: '<a@b>', pad: 'p'.repeat(8_000) };
    const parsed = parseChannelSubmitInput(body(inside));
    expect(parsed).toMatchObject({
      inputId: 'chin-001',
      replyContext: inside,
    });
    expect(parseChannelSubmitInput(body(null))).toMatchObject({
      replyContext: null,
    });
  });
});

// 【補足】Java 側（packages/sdk-java の com.alibaba.qwen.code.daemon.HostedHarnessClient）から
// 実際に届く形式での検証。
describe('parseChannelSubmitInput over the Java control plane wire', () => {
  // 【補足】キーが欠けた scope.senderId や replyContext を null として補完し、受け付けること。
  it('admits the body the Java client sends, whose null members are dropped', () => {
    // HostedHarnessClient encodes with fastjson2, which omits null map
    // values: scope.senderId, subject and replyContext never arrive.
    // HostedHarnessClient は fastjson2 でエンコードし、マップの null 値を省く。そのため
    // scope.senderId・subject・replyContext は（null のときは）そもそも届かない。
    const wire = body(null);
    wire['scope'] = {
      kind: 'chat_thread',
      chatId: 'alice@example.com',
      threadId: 'thread-1',
    };
    delete wire['replyContext'];
    expect(parseChannelSubmitInput(wire)).toMatchObject({
      scope: {
        kind: 'chat_thread',
        senderId: null,
        chatId: 'alice@example.com',
        threadId: 'thread-1',
      },
      replyContext: null,
    });
  });

  // 【補足】欠けたキーの補完は許しても、定義外のキー（extra）が混ざった scope は引き続き拒否すること。
  it('still refuses a scope with a key outside the closed shape', () => {
    const wire = body(null);
    wire['scope'] = { kind: 'chat_thread', chatId: 'a', extra: 1 };
    expect(parseChannelSubmitInput(wire)).toBeUndefined();
  });
});
