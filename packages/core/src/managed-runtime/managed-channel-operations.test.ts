/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  isChannelDeliveryStart,
  isChannelDeliverySuccessor,
  isChannelRouteStart,
  isChannelRouteSuccessor,
  parseChannelDelivery,
  parseChannelRoute,
} from './managed-channel-record.js';
import {
  MANAGED_CHANNEL_LIMITS,
  channelDeliveryCancelRequestedBody,
  channelDeliveryCancelledBody,
  channelDeliveryId,
  channelDeliveryPlanBody,
  channelDeliveryReceiptBody,
  channelDeliveryRejectedBody,
  channelDeliveryResendBody,
  channelResendDeliveryId,
  channelDeliveryResendable,
  channelDeliverySendingBody,
  channelDeliveryUnknownBody,
  channelIngressKey,
  channelInputId,
  channelInputText,
  channelRouteId,
  channelRouteOpenBody,
  channelRouteRolloverBody,
  CHANNEL_CAPACITY_NOTICE,
  CHANNEL_TRUNCATION_NOTICE,
  channelSessionCreationKey,
  decodeChannelInputEnvelope,
  decodeChannelPolicy,
  decodeChannelReply,
  encodeChannelInputEnvelope,
  encodeChannelPolicy,
  encodeChannelReply,
  planChannelSegments,
  truncateChannelTextUtf8,
  type ChannelInputEnvelope,
} from './managed-channel-operations.js';
import { ManagedSessionRecordError } from './managed-session-records.js';

// 【補足】このファイルの役割: managed-channel-operations.ts（チャネル連携 = メール等の外部チャットとの接続における
// I/O なしの純粋関数群）のテスト。describe ごとの観点:
// - channel identities: 受信イベントの識別子（ingress key・inputId・routeId・配信 ID 等）の決定的導出。
//   Java 側（packages/managed-agent-server）のルートキーと同じ式であることを固定する
// - channel policy and envelopes: ルートポリシー・入力エンベロープ・返信の往復と検証、上限、
//   および長い返信をセグメント（1 件あたり最大バイト数・最大件数あり）へ分割する planChannelSegments の規則
// - channel route bodies / channel delivery bodies: ルート・配信レコードの各リビジョン本体と状態遷移
// 本番では packages/cli/src/serve/hosted-channel-session.ts がこれらを使ってレコードを書き込む。

// 【補足】U+FFFD（置換文字）。UTF-8 の途中でバイト列を切ると復号時にこれが現れるので、「現れないこと」で
// コードポイント境界で分割できていることを確認する。

const REPLACEMENT_CHARACTER = '\uFFFD';

// 【補足】中身のバイト列から長さと SHA-256 ダイジェストを正しく計算したリソース参照を作るヘルパー。
function ref(resourceId: string, bytes: string | Buffer, kind = 'k') {
  const buffer = Buffer.from(bytes);
  return {
    resourceId,
    kind,
    schemaVersion: 1,
    byteLength: buffer.byteLength,
    digest: createHash('sha256').update(buffer).digest('hex'),
  };
}

// 【補足】テスト共通の固定値:
// - IDENTITY: 受信イベントを一意にする要素（テナント・チャネルインスタンス・アカウント世代・プラットフォームのイベント ID・意味的リビジョン）
// - SCOPE: ルートのスコープ（このチャット・スレッドを 1 セッションに対応付ける）
// - POLICY: email アダプター、許可リスト方式の送信者ポリシー、followup ディスパッチ
const IDENTITY = {
  tenantId: 'tenant-1',
  channelInstanceId: 'mail-1',
  accountGeneration: 2,
  platformEventId: '1700:42',
  semanticRevision: 1,
};

const SCOPE = {
  kind: 'chat_thread' as const,
  senderId: null,
  chatId: 'alice@example.com',
  threadId: 'thread-1',
};

const POLICY = {
  adapter: 'email',
  senderPolicy: 'allowlist' as const,
  allowedSenders: ['alice@example.com'],
  dispatchMode: 'followup' as const,
};

// 【補足】受信メッセージ 1 件分の入力エンベロープを作るヘルパー（overrides で一部を差し替え可能）。
// subject の '<status>' は、モデル向けテキストで XML エスケープされることの確認に使う。
function envelope(
  overrides: Partial<ChannelInputEnvelope> = {},
): ChannelInputEnvelope {
  return {
    channelInstanceId: 'mail-1',
    accountId: 'agent@example.com',
    accountGeneration: 2,
    platformEventId: '1700:42',
    semanticRevision: 1,
    routeId: 'chrt-x',
    routeRevision: 1,
    senderId: 'alice@example.com',
    chatId: 'alice@example.com',
    threadId: 'thread-1',
    subject: 'Build <status>',
    text: 'Please check the build.',
    attachments: [],
    replyContext: { parent: '<a@b>', references: ['<a@b>'] },
    ...overrides,
  };
}

const POLICY_REF = ref('policy-1', encodeChannelPolicy(POLICY));

// 【補足】ルートの最初のリビジョン（開始レコード）を作るヘルパー。
function openRoute() {
  return channelRouteOpenBody({
    routeId: channelRouteId({
      channelInstanceId: 'mail-1',
      accountId: 'agent@example.com',
      scope: SCOPE,
    }),
    channelInstanceId: 'mail-1',
    accountId: 'agent@example.com',
    accountGeneration: 2,
    rootSessionId: 'session-1',
    sessionId: 'session-1',
    scope: SCOPE,
    policyRef: POLICY_REF,
  });
}

// 【補足】segments 件のセグメントを持つ配信計画（delivery の開始レコード）を作るヘルパー。
function plan(segments = 2) {
  return channelDeliveryPlanBody({
    deliveryId: 'd-1',
    routeId: 'chrt-x',
    routeRevision: 1,
    sourceTurnId: 'turn-1',
    contentRef: ref('reply-1', 'reply'),
    segments: Array.from({ length: segments }, (_, index) => ({
      segmentId: `d-1:${index}`,
      contentRef: ref(`seg-${index}`, `part ${index}`),
    })),
  });
}

// 【補足】プロバイダー（メールサーバー等）が送信を受け付けた証拠となる受領情報（receipt）。
const RECEIPT = {
  providerMessageId: '<m1@example.com>',
  acceptedAt: 1_750_000_000_000,
  proofRef: null,
};

describe('channel identities', () => {
  // 【補足】ingress key = SHA-256(各要素を NUL 区切りで連結)、inputId = 'chin-' + ingress key であり、
  // Java 側のルートキーと完全に同じ式であることを確認する。
  it('derives the ingress key exactly like the Java route key', () => {
    const expected = createHash('sha256')
      .update('tenant-1\u0000mail-1\u00002\u00001700:42\u00001', 'utf8')
      .digest('hex');
    expect(channelIngressKey(IDENTITY)).toBe(expected);
    expect(channelInputId(IDENTITY)).toBe(`chin-${expected}`);
  });

  // 【補足】同じイベントの再配送（redelivery）は同じ inputId になり（重複排除できる）、
  // 別イベントやアカウント世代が変わった場合は別の ID になる。NUL を含む値や 0 の世代は拒否する。
  it('separates a redelivery from a second event and a re-keyed account', () => {
    expect(channelInputId({ ...IDENTITY })).toBe(channelInputId(IDENTITY));
    expect(
      channelInputId({ ...IDENTITY, platformEventId: '1700:43' }),
    ).not.toBe(channelInputId(IDENTITY));
    expect(channelInputId({ ...IDENTITY, accountGeneration: 3 })).not.toBe(
      channelInputId(IDENTITY),
    );
    expect(() =>
      channelInputId({ ...IDENTITY, platformEventId: 'a\u0000b' }),
    ).toThrow(ManagedSessionRecordError);
    expect(() => channelInputId({ ...IDENTITY, accountGeneration: 0 })).toThrow(
      ManagedSessionRecordError,
    );
  });

  // 【補足】routeId はスコープ（チャネル・アカウント・スレッド等）から導出し、アカウント世代は含めない
  // （世代が変わっても同じルートチェーンを引き継ぐため）。セッション作成キー・配信 ID・再送配信 ID の書式も確認する。
  it('keys the route chain by scope, never by generation', () => {
    const base = {
      channelInstanceId: 'mail-1',
      accountId: 'agent@example.com',
    };
    const routeId = channelRouteId({ ...base, scope: SCOPE });
    expect(routeId).toMatch(/^chrt-[a-f0-9]{64}$/);
    expect(channelRouteId({ ...base, scope: SCOPE })).toBe(routeId);
    expect(
      channelRouteId({ ...base, scope: { ...SCOPE, threadId: 'thread-2' } }),
    ).not.toBe(routeId);
    expect(
      channelRouteId({ ...base, accountId: 'other@example.com', scope: SCOPE }),
    ).not.toBe(routeId);
    expect(
      channelSessionCreationKey({
        tenantId: 'tenant-1',
        channelInstanceId: 'mail-1',
        routeId,
      }),
    ).toMatch(/^chcr-[a-f0-9]{64}$/);
    expect(channelDeliveryId('chin-abc')).toBe('chin-abc:reply');
    expect(channelResendDeliveryId('chin-abc:reply', 2)).toBe(
      'chin-abc:reply:r2',
    );
    expect(() => channelResendDeliveryId('chin-abc:reply', 0)).toThrow(
      ManagedSessionRecordError,
    );
  });
});

describe('channel policy and envelopes', () => {
  // 【補足】ポリシーの encode / decode が往復し、不正なアダプター名・未対応の送信者ポリシーや
  // ディスパッチモード・空の送信者・不正な JSON はすべて拒否されることを確認する。
  it('round-trips a policy and refuses malformed ones', () => {
    expect(decodeChannelPolicy(encodeChannelPolicy(POLICY))).toEqual(POLICY);
    for (const broken of [
      '{"allowed":["x"]}',
      JSON.stringify({ ...POLICY, adapter: 'E mail' }),
      JSON.stringify({ ...POLICY, senderPolicy: 'pairing' }),
      JSON.stringify({ ...POLICY, dispatchMode: 'collect' }),
      JSON.stringify({ ...POLICY, allowedSenders: [''] }),
      'not json',
    ]) {
      expect(() => decodeChannelPolicy(Buffer.from(broken))).toThrow(
        ManagedSessionRecordError,
      );
    }
  });

  // 【補足】添付ファイルには、保存済み（staged: リソース参照あり）と省略（omitted: 大きすぎる等で保存しない）の 2 種がある。
  // 両方を含むエンベロープが往復し、モデル向けテキストでは件名が untrusted 属性付きで XML エスケープされ、
  // 添付の参照・省略理由・本文が含まれることを確認する（外部入力を信頼しないことを明示する書式）。
  it('round-trips an envelope with staged and omitted attachments', () => {
    const staged = {
      fileName: 'notes.txt',
      mimeType: 'text/plain',
      byteLength: 5,
      digest: createHash('sha256').update('hello').digest('hex'),
      ref: ref('att-1', 'hello', 'managed-channel-attachment'),
    };
    const omitted = {
      fileName: 'big.bin',
      mimeType: 'application/octet-stream',
      byteLength: 10 * 1024 * 1024,
      digest: 'a'.repeat(64),
      omitted: 'too_large' as const,
    };
    const bytes = encodeChannelInputEnvelope(
      envelope({ attachments: [staged, omitted] }),
    );
    const decoded = decodeChannelInputEnvelope(bytes);
    expect(decoded.attachments).toEqual([staged, omitted]);
    expect(decoded.replyContext).toEqual({
      parent: '<a@b>',
      references: ['<a@b>'],
    });
    const text = channelInputText(decoded);
    expect(text).toContain(
      '<subject untrusted="true">Build &lt;status&gt;</subject>',
    );
    expect(text).toContain('resource="att-1"');
    expect(text).toContain('omitted="too_large"');
    expect(text).toContain('<text>Please check the build.</text>');
  });

  // 【補足】エンベロープの上限の検証: 本文の文字数、添付の件数（最大 16）、返信コンテキストのバイト数、
  // 添付メタデータ（長さ・ダイジェスト）と参照先の実体の一致。本文がちょうど上限なら許可される。
  it('bounds the envelope', () => {
    expect(() =>
      encodeChannelInputEnvelope(
        envelope({ text: 'x'.repeat(MANAGED_CHANNEL_LIMITS.maxTextChars + 1) }),
      ),
    ).toThrow(ManagedSessionRecordError);
    expect(() =>
      encodeChannelInputEnvelope(
        envelope({
          attachments: Array.from(
            { length: MANAGED_CHANNEL_LIMITS.maxAttachments + 1 },
            () => ({
              fileName: 'a',
              mimeType: 'text/plain',
              byteLength: 1,
              digest: 'b'.repeat(64),
              omitted: 'too_large' as const,
            }),
          ),
        }),
      ),
    ).toThrow(/at most 16/);
    expect(() =>
      encodeChannelInputEnvelope(
        envelope({
          replyContext: {
            pad: 'p'.repeat(MANAGED_CHANNEL_LIMITS.maxReplyContextBytes),
          },
        }),
      ),
    ).toThrow(/byte_limit/);
    expect(() =>
      encodeChannelInputEnvelope(
        envelope({
          attachments: [
            {
              fileName: 'a',
              mimeType: 'text/plain',
              byteLength: 5,
              digest: 'c'.repeat(64),
              ref: ref('att-1', 'hello'),
            },
          ],
        }),
      ),
    ).toThrow(/describe the bytes/);
    expect(() =>
      encodeChannelInputEnvelope(
        envelope({ text: 'x'.repeat(MANAGED_CHANNEL_LIMITS.maxTextChars) }),
      ),
    ).not.toThrow();
  });

  // 【補足】返信の往復と、セグメント分割の基本: 短い文はそのまま 1 件、空文字も 1 件。
  // 3 バイト文字（'€'）を maxSegmentBytes 個並べた文は、ちょうど 3 セグメントに欠落なく分割される。
  it('round-trips a reply and plans ordered segments for a long answer', () => {
    const reply = { text: 'Done.', replyContext: { parent: '<a@b>' } };
    expect(decodeChannelReply(encodeChannelReply(reply))).toEqual(reply);
    expect(planChannelSegments('short')).toEqual(['short']);
    expect(planChannelSegments('')).toEqual(['']);
    // 3-byte code points: three full segments, no notice, no lost tail.
    // 3 バイトのコードポイント: 満杯のセグメント 3 つ、切り詰め通知なし、末尾の欠落なし。
    const long = '€'.repeat(MANAGED_CHANNEL_LIMITS.maxSegmentBytes);
    const pieces = planChannelSegments(long);
    expect(pieces).toHaveLength(3);
    expect(pieces.join('')).toBe(long);
    for (const piece of pieces) {
      expect(Buffer.byteLength(piece, 'utf8')).toBeLessThanOrEqual(
        MANAGED_CHANNEL_LIMITS.maxSegmentBytes,
      );
      expect(piece).not.toContain(CHANNEL_TRUNCATION_NOTICE);
      expect(piece).not.toContain(REPLACEMENT_CHARACTER);
    }
  });

  // 【補足】ASCII・漢字・絵文字が混在する長文でも、コードポイント境界で分割され、連結すると元に戻ること、
  // 各セグメントに孤立サロゲート（正規表現で検出）や置換文字が含まれないことを確認する。
  it('splits a mixed reply on code-point boundaries and concatenates back', () => {
    const text = 'answer 答案 🙂\n'.repeat(8_000);
    const pieces = planChannelSegments(text);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.length).toBeLessThanOrEqual(
      MANAGED_CHANNEL_LIMITS.maxSegments,
    );
    expect(pieces.join('')).toBe(text);
    for (const piece of pieces) {
      expect(Buffer.byteLength(piece, 'utf8')).toBeLessThanOrEqual(
        MANAGED_CHANNEL_LIMITS.maxSegmentBytes,
      );
      expect(piece).not.toContain(REPLACEMENT_CHARACTER);
      expect(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
          piece,
        ),
      ).toBe(false);
    }
  });

  // 【補足】バイト予算内に改行があれば、その直後を分割点として優先する（行の途中で切らない）。
  it('prefers a line end within the byte budget for segment boundaries', () => {
    const text =
      'x'.repeat(40_000) +
      '\n' +
      'y'.repeat(40_000) +
      '\n' +
      'z'.repeat(20_000);
    const pieces = planChannelSegments(text);
    expect(pieces).toHaveLength(3);
    expect(pieces[0]).toBe('x'.repeat(40_000) + '\n');
    expect(pieces[1]).toBe('y'.repeat(40_000) + '\n');
    expect(pieces[2]).toBe('z'.repeat(20_000));
    expect(pieces.join('')).toBe(text);
  });

  // 【補足】長い行ばかりの文でも、名目上の容量（maxSegmentBytes × maxSegments）いっぱいまで欠落なく収まることを、
  // さまざまな行長で確認する。改行での分割を優先しすぎると容量を使い切れないため、その場合はバイト上限で切る。
  it('keeps the nominal byte capacity when lines are longer than half a segment', () => {
    const maxBytes = MANAGED_CHANNEL_LIMITS.maxSegmentBytes;
    const capacity = maxBytes * MANAGED_CHANNEL_LIMITS.maxSegments;
    // Long lines put each window's last newline far below the byte bound
    // (a 24 KiB line halves every piece). An unconditional line-end cut
    // would exhaust the 64-segment budget at a fraction of the capacity
    // and drop a tail that fits; the cut must fall back to the byte bound
    // whenever the remainder would no longer fit the remaining segments.
    //
    // 日本語
    // 長い行があると、各ウィンドウの最後の改行はバイト上限よりはるかに手前に来る（24 KiB の行なら各片が半分になる）。
    // 無条件に行末で切ると、64 セグメントの予算を容量のごく一部で使い果たし、本来収まる末尾を落としてしまう。
    // そのため、残りが残りのセグメントに収まらなくなる場合は、分割点をバイト上限へ戻さなければならない。
    for (const lineBytes of [4_096, 8_192, 16_384, 24_576, 32_768]) {
      const line = 'x'.repeat(lineBytes) + '\n';
      const text = line
        .repeat(Math.ceil(capacity / line.length))
        .slice(0, capacity);
      const pieces = planChannelSegments(text);
      expect(pieces.join('')).toBe(text);
      expect(pieces.length).toBeLessThanOrEqual(
        MANAGED_CHANNEL_LIMITS.maxSegments,
      );
      expect(pieces[pieces.length - 1]!).not.toContain(
        CHANNEL_TRUNCATION_NOTICE,
      );
    }
  });

  // 【補足】残りがちょうど残りのセグメント数に収まる境界値（<=）では、行末での分割を採用することを確認する。
  it('takes the line-end cut when the remainder fits the remaining segments exactly', () => {
    const maxBytes = MANAGED_CHANNEL_LIMITS.maxSegmentBytes;
    // A 40,001-byte first line then exactly 63 full segments: the bytes after
    // the line-end cut equal the remaining segment budget to the byte, so the
    // <= boundary must admit the cut. A one-byte-stricter guard would fall
    // back to full width and lose the line end.
    //
    // 日本語
    // 40,001 バイトの最初の行の後に、ちょうど 63 セグメント分が続く: 行末で切った後のバイト数は
    // 残りのセグメント予算とバイト単位で等しいので、<= の境界でその分割を許可しなければならない。
    // 1 バイトだけ厳しい条件だと満幅の分割に戻ってしまい、行末を失う。
    const firstLine = 'x'.repeat(40_000) + '\n';
    const text = firstLine + 'y'.repeat(63 * maxBytes);
    const pieces = planChannelSegments(text);
    expect(pieces[0]).toBe(firstLine);
    expect(pieces).toHaveLength(64);
    expect(pieces.join('')).toBe(text);
    expect(pieces[pieces.length - 1]!).not.toContain(CHANNEL_TRUNCATION_NOTICE);
  });

  // 【補足】ウィンドウの先頭にある改行 1 文字だけを単独のセグメントにしない（最低充填量 = fill floor）ことを確認する。
  it('does not cut a lone newline into its own segment at the window start', () => {
    const maxBytes = MANAGED_CHANNEL_LIMITS.maxSegmentBytes;
    // A full segment of y, a newline, then just over a segment of b: the
    // newline lands at the start of the second window. Without the fill
    // floor it is cut alone (a 1-byte segment = its own publish / claim /
    // provider message); the floor absorbs it into a full-width piece.
    //
    // 日本語
    // 満杯の y のセグメント、改行、そして 1 セグメントを少し超える b: 改行は 2 つ目のウィンドウの先頭に来る。
    // 最低充填量（fill floor）が無いと改行だけが単独で切り出される（1 バイトのセグメント = それだけで
    // 1 回の publish / claim / プロバイダーメッセージになる）。最低充填量がそれを満幅の片に吸収する。
    const text = 'y'.repeat(maxBytes) + '\n' + 'b'.repeat(maxBytes + 1);
    const pieces = planChannelSegments(text);
    expect(pieces.join('')).toBe(text);
    expect(pieces).toHaveLength(3);
    for (const piece of pieces) {
      expect(piece).not.toBe('\n');
    }
  });

  // 【補足】最低充填量は十分低い（ウィンドウ内 1KiB 以上先の区切りなら受け入れる）ので、段落区切りが採用され、単語の途中で切らない。
  it('takes a paragraph break a KiB into the window instead of cutting mid-word', () => {
    // A 10 KiB paragraph then a 50 KiB line then the paragraph again: the
    // first window's last newline is 10,001 bytes in. A half-segment fill
    // floor would refuse that clean break and cut the long line mid-word;
    // the low floor accepts it while still rejecting a window-start newline.
    //
    // 日本語
    // 10 KiB の段落、50 KiB の行、再び段落: 最初のウィンドウの最後の改行は 10,001 バイト目にある。
    // 半セグメント分の最低充填量だとこのきれいな区切りを拒否して長い行を単語の途中で切ってしまうが、
    // 低い最低充填量ならこれを受け入れつつ、ウィンドウ先頭の改行は引き続き拒否できる。
    const paragraph = 'p'.repeat(10_000) + '\n';
    const longLine = 'q'.repeat(50_000) + '\n';
    const text = paragraph + longLine + paragraph;
    const pieces = planChannelSegments(text);
    expect(pieces[0]).toBe(paragraph);
    expect(pieces[0]!.endsWith('\n')).toBe(true);
    expect(pieces.join('')).toBe(text);
  });

  // 【補足】文字幅が混在して容量ちょうどの場合、境界合わせで生じる損失は「セグメントごとに最大 3 バイト +
  // 容量通知の分」に収まり、失われたことが通知（CHANNEL_CAPACITY_NOTICE）で目に見え、残りは元の厳密な接頭辞であることを確認する。
  it('bounds the visible loss when mixed widths sit exactly at the capacity', () => {
    const maxBytes = MANAGED_CHANNEL_LIMITS.maxSegmentBytes;
    const capacity = maxBytes * MANAGED_CHANNEL_LIMITS.maxSegments;
    // A 4-byte emoji aligned so every full-width cut backs off 3 bytes: at
    // exactly the nominal capacity the only loss is the alignment slack plus
    // the notice room, and it stays visible, a strict prefix, never
    // mid-code-point. Uniform-width text never drifts (49152 divides 1..4).
    //
    // 日本語
    // 4 バイトの絵文字を、満幅で切るたびに 3 バイト後退するように配置する: 名目容量ちょうどのとき、
    // 損失は境界合わせの余り分と通知の場所だけであり、それは目に見え、厳密な接頭辞であり、
    // コードポイントの途中で切れることはない。幅が一様な文字列はずれない（49152 は 1〜4 のどれでも割り切れる）。
    const unit = '\u{1F642}' + 'x'.repeat(49_145);
    const text =
      unit.repeat(MANAGED_CHANNEL_LIMITS.maxSegments) +
      'x'.repeat(capacity - MANAGED_CHANNEL_LIMITS.maxSegments * 49_149);
    const pieces = planChannelSegments(text);
    expect(pieces).toHaveLength(MANAGED_CHANNEL_LIMITS.maxSegments);
    for (const piece of pieces) {
      expect(Buffer.byteLength(piece, 'utf8')).toBeLessThanOrEqual(maxBytes);
      expect(piece).not.toContain(REPLACEMENT_CHARACTER);
    }
    const join = pieces.join('');
    expect(join.endsWith(CHANNEL_CAPACITY_NOTICE)).toBe(true);
    const kept = join.slice(0, join.length - CHANNEL_CAPACITY_NOTICE.length);
    expect(text.startsWith(kept)).toBe(true);
    const lost =
      Buffer.byteLength(text, 'utf8') - Buffer.byteLength(kept, 'utf8');
    expect(lost).toBeGreaterThan(0);
    expect(lost).toBeLessThanOrEqual(
      3 * MANAGED_CHANNEL_LIMITS.maxSegments +
        Buffer.byteLength(CHANNEL_CAPACITY_NOTICE, 'utf8'),
    );
  });

  // 【補足】容量を超える文は 64 セグメントで打ち切り、最後のセグメントの末尾にだけ容量通知を付ける。
  // 連結結果は「元の接頭辞 + 通知」であり、黙って失うことも、コードポイントの途中で切ることもない。
  it('keeps 64 segments past the count bound and marks the truncation', () => {
    const maxBytes = MANAGED_CHANNEL_LIMITS.maxSegmentBytes;
    const text = 'x'.repeat(
      maxBytes * MANAGED_CHANNEL_LIMITS.maxSegments + 1_000,
    );
    const pieces = planChannelSegments(text);
    expect(pieces).toHaveLength(MANAGED_CHANNEL_LIMITS.maxSegments);
    for (const piece of pieces) {
      expect(Buffer.byteLength(piece, 'utf8')).toBeLessThanOrEqual(maxBytes);
    }
    expect(
      pieces
        .slice(0, -1)
        .every((piece) => !piece.includes(CHANNEL_CAPACITY_NOTICE)),
    ).toBe(true);
    const last = pieces[pieces.length - 1]!;
    expect(last.endsWith(CHANNEL_CAPACITY_NOTICE)).toBe(true);
    // The join is the kept prefix plus the notice — a strict prefix of the
    // input, never a silent loss and never a mid-code-point cut.
    // 連結結果は保持された接頭辞と通知: 入力の厳密な接頭辞であり、黙った損失も、コードポイント途中での切断もない。
    const join = pieces.join('');
    const kept = join.slice(0, join.length - CHANNEL_CAPACITY_NOTICE.length);
    expect(text.startsWith(kept)).toBe(true);
    expect(kept.length).toBeLessThan(text.length);
    expect(join).not.toContain(REPLACEMENT_CHARACTER);
  });

  // 【補足】分割点が 4 バイト絵文字の途中に来ても、絵文字を丸ごと次のセグメントへ回し、置換文字を生じさせない。
  it('drops an emoji at the cut point whole, never as a replacement character', () => {
    // The leading byte shifts every 48 KiB cut into the middle of a 4-byte
    // code point, so the boundary back-off must drop the emoji whole.
    // 日本語: 先頭の 1 バイトのせいで、48 KiB ごとの分割点がすべて 4 バイトのコードポイントの途中にずれる。
    // そのため境界の後退処理は絵文字を丸ごと（このセグメントから）外さなければならない。
    const text = 'x' + '🙂'.repeat(40_000);
    const segment = planChannelSegments(text).join('');
    expect(segment).toBe(text);
    expect(segment).not.toContain('�');
  });

  // 【補足】truncateChannelTextUtf8 は、予算内ならそのまま、超えるなら末尾に切り詰め通知を付けて
  // コードポイント境界で切る。予算が通知より小さい場合でも通知だけは残る（それ以上は削れない）。
  it('truncates emoji-heavy text only on code-point boundaries under any byte budget', () => {
    expect(truncateChannelTextUtf8('short', 128)).toBe('short');
    const noticeBytes = Buffer.byteLength(CHANNEL_TRUNCATION_NOTICE, 'utf8');
    for (const budget of [4, 5, 100, 1_000]) {
      const cut = truncateChannelTextUtf8(`${'🙂'.repeat(10_000)}x`, budget);
      expect(cut.endsWith(CHANNEL_TRUNCATION_NOTICE)).toBe(true);
      // The notice is irreducible: below its byte length the budget can
      // only hold the notice itself.
      // 通知はそれ以上削れない: 予算が通知のバイト長未満なら、予算に入るのは通知そのものだけである。
      expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(
        Math.max(budget, noticeBytes),
      );
      // No orphan surrogate and no replacement character — an emoji at
      // the cut point is dropped whole, never split into U+D83D.
      // 孤立サロゲートも置換文字もない: 分割点の絵文字は丸ごと落とされ、U+D83D（前半サロゲート）に分断されることはない。
      expect(cut).not.toContain('�');
      const core = cut.slice(0, cut.length - CHANNEL_TRUNCATION_NOTICE.length);
      if (core.length > 0) expect(core.endsWith('🙂')).toBe(true);
    }
  });
});

describe('channel route bodies', () => {
  // 【補足】ルートを開き、アカウント世代を進めるロールオーバー（リビジョン 2・世代 3）は正当な後継になる。
  // 同じ世代や古い世代へのロールオーバーは 'channel_generation_stale' で拒否する。
  it('opens a route the contract accepts and rolls its generation forward', () => {
    const opened = openRoute();
    expect(parseChannelRoute(opened)).toEqual(opened);
    expect(isChannelRouteStart(opened)).toBe(true);
    const rolled = channelRouteRolloverBody(opened, { accountGeneration: 3 });
    expect(rolled).toMatchObject({ routeRevision: 2, accountGeneration: 3 });
    expect(isChannelRouteSuccessor(opened, rolled)).toBe(true);
    expect(() =>
      channelRouteRolloverBody(opened, { accountGeneration: 2 }),
    ).toThrow(/channel_generation_stale/);
    expect(() =>
      channelRouteRolloverBody(opened, { accountGeneration: 1 }),
    ).toThrow(/channel_generation_stale/);
  });
});

describe('channel delivery bodies', () => {
  // 【補足】配信の正常な遷移を順にたどる: 計画（plan）→ 送信中（sending）→ 一部受領（partial）→
  // 送信再開 → 全セグメント受領（delivered / settled）。各段が契約上の正当な後継であること、
  // 受領済みセグメントへの重複受領や存在しないセグメントへの受領は拒否されることを確認する。
  it('walks plan → sending → partial → sending → delivered as contract successors', () => {
    const planned = plan();
    expect(parseChannelDelivery(planned)).toEqual(planned);
    expect(isChannelDeliveryStart(planned)).toBe(true);
    const sending = channelDeliverySendingBody(planned);
    expect(isChannelDeliverySuccessor(planned, sending)).toBe(true);
    const partial = channelDeliveryReceiptBody(sending, 0, RECEIPT);
    expect(partial.run.delivery?.state).toBe('partial');
    expect(isChannelDeliverySuccessor(sending, partial)).toBe(true);
    const resumed = channelDeliverySendingBody(partial);
    expect(isChannelDeliverySuccessor(partial, resumed)).toBe(true);
    const delivered = channelDeliveryReceiptBody(resumed, 1, {
      ...RECEIPT,
      providerMessageId: '<m2@example.com>',
    });
    expect(delivered.run).toMatchObject({
      state: 'settled',
      delivery: { state: 'delivered' },
    });
    expect(isChannelDeliverySuccessor(resumed, delivered)).toBe(true);
    expect(() => channelDeliveryReceiptBody(delivered, 1, RECEIPT)).toThrow(
      /already has a receipt/,
    );
    expect(() => channelDeliveryReceiptBody(delivered, 7, RECEIPT)).toThrow(
      /no segment 7/,
    );
  });

  // 【補足】異常系の遷移の検証:
  // - 送信結果が不明（unknown: 送ったか分からない）になれる
  // - unknown の後でも、遅れて届いたプロバイダーの受領証拠で partial へ進める（遅延完了が優先）
  // - unknown や sending から rejected（拒否 = failed）へ進める
  // - 送信開始後はキャンセル要求（cancelRequested）だけが可能で、即時キャンセルは計画段階（plan）のみ
  it('settles unknown, late-proves it, rejects, and cancels only a planned one', () => {
    const sending = channelDeliverySendingBody(plan());
    const unknown = channelDeliveryUnknownBody(sending);
    expect(unknown.run).toMatchObject({
      state: 'waiting',
      reason: null,
      delivery: { state: 'unknown' },
    });
    expect(isChannelDeliverySuccessor(sending, unknown)).toBe(true);
    // A late provider proof completes an unknown delivery: late completion
    // wins, as the H5a successor corpus pins.
    // 遅れて届いたプロバイダーの証拠は unknown の配信を完了させる: H5a の後継ケース集が固定しているとおり、遅延完了が勝つ。
    const lateOne = channelDeliveryReceiptBody(unknown, 0, RECEIPT);
    expect(lateOne.run).toMatchObject({
      state: 'waiting',
      delivery: { state: 'partial' },
    });
    expect(isChannelDeliverySuccessor(unknown, lateOne)).toBe(true);
    const rejected = channelDeliveryRejectedBody(unknown);
    expect(rejected.run).toMatchObject({
      state: 'failed',
      delivery: { state: 'rejected' },
    });
    expect(isChannelDeliverySuccessor(unknown, rejected)).toBe(true);
    expect(
      isChannelDeliverySuccessor(sending, channelDeliveryRejectedBody(sending)),
    ).toBe(true);
    const requested = channelDeliveryCancelRequestedBody(sending);
    expect(isChannelDeliverySuccessor(sending, requested)).toBe(true);
    expect(() => channelDeliveryCancelledBody(sending)).toThrow(
      /can no longer be cancelled/,
    );
    const cancelled = channelDeliveryCancelledBody(plan());
    expect(cancelled).toMatchObject({
      cancelRequested: true,
      run: { state: 'cancelled', delivery: { state: 'cancelled' } },
    });
    expect(isChannelDeliverySuccessor(plan(), cancelled)).toBe(true);
  });

  // 【補足】再送（resend）の検証: 一部受領後に unknown になった配信からは、受領証拠の無いセグメントだけを
  // 新しい配信 ID（'d-1:r1'）の新しいチェーンとして再計画する（ordinal は 0 から振り直し、receipt は空）。
  // 計画段階・送信中・配信完了の配信は再送できない。セグメント 0 件の計画は拒否される（1〜64 件）。
  it('resends only the segments proven unsent, as a new chain', () => {
    const partialThenUnknown = channelDeliveryUnknownBody(
      channelDeliveryReceiptBody(
        channelDeliverySendingBody(plan(3)),
        1,
        RECEIPT,
      ),
    );
    expect(channelDeliveryResendable(partialThenUnknown)).toBe(true);
    const resend = channelDeliveryResendBody(partialThenUnknown, 'd-1:r1');
    expect(resend.deliveryId).toBe('d-1:r1');
    expect(resend.segments.map((segment) => segment.segmentId)).toEqual([
      'd-1:0',
      'd-1:2',
    ]);
    expect(resend.segments.map((segment) => segment.ordinal)).toEqual([0, 1]);
    expect(resend.segments.every((segment) => segment.receipt === null)).toBe(
      true,
    );
    expect(resend).toMatchObject({
      routeId: 'chrt-x',
      routeRevision: 1,
      sourceTurnId: 'turn-1',
      run: { state: 'admitted', delivery: { state: 'planned' } },
    });
    expect(isChannelDeliveryStart(resend)).toBe(true);
    for (const settled of [
      plan(),
      channelDeliverySendingBody(plan()),
      channelDeliveryReceiptBody(
        channelDeliverySendingBody(plan(1)),
        0,
        RECEIPT,
      ),
    ]) {
      expect(channelDeliveryResendable(settled)).toBe(false);
      expect(() => channelDeliveryResendBody(settled, 'd-1:r1')).toThrow(
        /cannot be resent/,
      );
    }
    expect(() =>
      channelDeliveryPlanBody({
        deliveryId: 'd-2',
        routeId: 'chrt-x',
        routeRevision: 1,
        sourceTurnId: 'turn-1',
        contentRef: ref('reply-1', 'reply'),
        segments: [],
      }),
    ).toThrow(/1 to 64 segments/);
  });
});
