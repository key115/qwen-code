/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildAuthLine,
  buildDeliveryStatusFrame,
  buildUserFrame,
  canonicalizeMsgId,
  describeDeliveryStatus,
  encodePeerFrame,
  isPeerMsgId,
  MAX_DROPPED_MSG_IDS,
  parsePeerAuthLine,
  parsePeerFrame,
  PEER_DELIVERY_STATUSES,
  type PeerControlFrame,
  type PeerUserFrame,
} from '../../../src/peer/frames.js';

// 【補足】このファイルの役割: src/peer/frames.ts（peer 通信の「フレーム」＝ソケット上を流れる 1 行 1 JSON の
// メッセージ形式）の解析・組み立てのテスト。フレームは 2 種類:
// - user フレーム: 他セッションへのメッセージ本体（msgV=プロトコル版、msgId、priority、message.content など）。
// - control フレーム: 受領通知（action: 'delivery_status'、status: delivered/held/dropped 等、origMsgId=元の msgId）。
// 接続の先頭には任意で認証行（type: 'auth' と token）を置く。
// 解析は「寛容に読み、怪しいものは捨てる」方針: 未知のフィールドは無視、未知の priority は 'next' に丸め、
// 必須項目の不正やバージョン違いは null（破棄）にする。相手は別プロセス（信頼できない入力）なので厳密に検証する。

// 【補足】テスト用の固定 msgId（UUID 形式）と、上書き可能な既定値で user / control フレームの JSON 行を作るヘルパー。
const ID = '5f1d0c9e-3b2a-4e8f-9c7d-1a2b3c4d5e6f';

function user(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    msgV: 1,
    msgId: ID,
    type: 'user',
    priority: 'next',
    message: { role: 'user', content: 'build finished' },
    ...overrides,
  });
}

function control(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    msgV: 1,
    msgId: ID,
    type: 'control',
    action: 'delivery_status',
    status: 'delivered',
    origMsgId: 'orig-1',
    ...overrides,
  });
}

describe('parsePeerFrame — user frames', () => {
  it('reads every field it knows', () => {
    const frame = parsePeerFrame(
      user({
        from: '/run/user/1000/qwen-socks/1.sock',
        replyToken: 'reply',
        fromName: 'project-3f',
        fromMode: 'prompting',
        toSessionId: 'session-b',
        priority: 'now',
      }),
    ) as PeerUserFrame;
    expect(frame).toEqual({
      msgV: 1,
      msgId: ID,
      type: 'user',
      from: '/run/user/1000/qwen-socks/1.sock',
      replyToken: 'reply',
      fromName: 'project-3f',
      fromMode: 'prompting',
      toSessionId: 'session-b',
      priority: 'now',
      message: { role: 'user', content: 'build finished' },
    });
  });

  it('reads a priority it does not know as next, and ignores unknown fields', () => {
    const frame = parsePeerFrame(
      user({ priority: 'urgent', futureField: { nested: true } }),
    ) as PeerUserFrame;
    expect(frame.priority).toBe('next');
    expect(frame).not.toHaveProperty('futureField');
  });

  // 【補足】fromMode（送信元セッションの承認モードの分類）は 'prompting' か 'bypass' の 2 種だけを残し、
  // それ以外（例: 'yolo'）は捨てる。フレーム全体は破棄しない。
  it('keeps fromMode only when it is one of the two classes', () => {
    expect(
      (parsePeerFrame(user({ fromMode: 'yolo' })) as PeerUserFrame).fromMode,
    ).toBeUndefined();
    expect(
      (parsePeerFrame(user({ fromMode: 'bypass' })) as PeerUserFrame).fromMode,
    ).toBe('bypass');
  });

  it.each([
    ['text that is not JSON', 'not json'],
    ['an array', '[]'],
    ['a newer msgV', user({ msgV: 2 })],
    ['a msgV that is not a number', user({ msgV: '1' })],
    ['a msgId with whitespace', user({ msgId: 'a b' })],
    ['a msgId starting with a dash', user({ msgId: '-abc' })],
    ['a msgId of 65 characters', user({ msgId: 'a'.repeat(65) })],
    ['a msgId that canonicalizes to all', user({ msgId: 'A-l-L' })],
    ['an unknown type', user({ type: 'rename' })],
    ['empty content', user({ message: { role: 'user', content: '' } })],
    [
      'a role other than user',
      user({ message: { role: 'assistant', content: 'x' } }),
    ],
    ['a message that is not an object', user({ message: 'hi' })],
    // 【補足】上の各行はフレーム全体を破棄（null）すべき入力。msgId は 1〜64 文字で空白や先頭ダッシュ不可、
    // ダッシュ除去・小文字化した結果が予約語 'all' になるものも不可（「全件」を意味する特別値と紛れるため【推測】）。
  ])('drops %s', (_label, line) => {
    expect(parsePeerFrame(line)).toBeNull();
  });
});

describe('parsePeerFrame — control frames', () => {
  it('reads a receipt', () => {
    expect(
      parsePeerFrame(control({ from: '/tmp/a.sock', reason: 'ok' })),
    ).toEqual({
      msgV: 1,
      msgId: ID,
      type: 'control',
      action: 'delivery_status',
      status: 'delivered',
      origMsgId: 'orig-1',
      from: '/tmp/a.sock',
      reason: 'ok',
    });
  });

  // 【補足】dropReason・droppedMsgIds は status が 'dropped' のときだけ意味を持つので、それ以外では読まない。
  it('reads dropReason and droppedMsgIds only on a drop', () => {
    const extras = { dropReason: 'duplicate', droppedMsgIds: ['m2', 'm3'] };
    const delivered = parsePeerFrame(control(extras)) as PeerControlFrame;
    expect(delivered.dropReason).toBeUndefined();
    expect(delivered.droppedMsgIds).toBeUndefined();

    const dropped = parsePeerFrame(
      control({ status: 'dropped', ...extras }),
    ) as PeerControlFrame;
    expect(dropped.dropReason).toBe('duplicate');
    expect(dropped.droppedMsgIds).toEqual(['m2', 'm3']);
  });

  // 【補足】droppedMsgIds から不正な ID（空白入り・'all'）を除き、残りを先頭から MAX_DROPPED_MSG_IDS（256）件までに制限する。
  // 不正な要素があってもフレーム全体は捨てない。
  it('keeps only well-formed dropped ids, and at most the cap', () => {
    const ids = [
      'bad id',
      'all',
      ...Array.from({ length: 300 }, (_, i) => `m${i}`),
    ];
    const frame = parsePeerFrame(
      control({ status: 'dropped', droppedMsgIds: ids }),
    ) as PeerControlFrame;
    expect(frame.droppedMsgIds).toHaveLength(MAX_DROPPED_MSG_IDS);
    expect(frame.droppedMsgIds?.[0]).toBe('m0');
  });

  it.each([
    ['an action it does not know', control({ action: 'rename' })],
    ['a status it does not know', control({ status: 'read' })],
    ['an empty origMsgId', control({ origMsgId: '' })],
  ])('drops %s', (_label, line) => {
    expect(parsePeerFrame(line)).toBeNull();
  });
});

describe('frame builders', () => {
  // 【補足】組み立て → エンコード → 解析の往復（round-trip）で元に戻ること。エンコード結果は
  // 末尾にだけ改行を持つ 1 行であること（行区切りプロトコルなので途中に改行があると壊れる）、
  // priority の既定値が 'next'、自動採番された msgId が妥当な形式であることも確認する。
  it('writes a user frame the parser reads back unchanged', () => {
    const frame = buildUserFrame({
      content: 'hello',
      from: '/tmp/me.sock',
      replyToken: 'tok',
      fromName: 'me',
      toSessionId: 'you',
    });
    const line = encodePeerFrame(frame);
    expect(line.endsWith('\n')).toBe(true);
    expect(line.indexOf('\n')).toBe(line.length - 1);
    expect(parsePeerFrame(line.trimEnd())).toEqual(frame);
    expect(frame.priority).toBe('next');
    expect(isPeerMsgId(frame.msgId)).toBe(true);
  });

  // 【補足】受領通知の組み立てでは、dropped 以外なら破棄情報を付けず、dropped でも空の ID 配列は省く。
  // reason（人間向け説明）は自動で付く。
  it('leaves drop details off a receipt that is not a drop, and an empty id list off one that is', () => {
    const delivered = buildDeliveryStatusFrame({
      status: 'delivered',
      origMsgId: 'm1',
      dropReason: 'duplicate',
      droppedMsgIds: ['m2'],
    });
    expect(delivered).not.toHaveProperty('dropReason');
    expect(delivered).not.toHaveProperty('droppedMsgIds');
    expect(delivered.reason).toEqual(expect.any(String));

    const dropped = buildDeliveryStatusFrame({
      status: 'dropped',
      origMsgId: 'm1',
      dropReason: 'rate-limited',
      droppedMsgIds: [],
    });
    expect(dropped.dropReason).toBe('rate-limited');
    expect(dropped).not.toHaveProperty('droppedMsgIds');
  });

  // 【補足】認証行は往復できること。user フレーム、空トークン、別バージョンの行は認証行と見なさない（null）。
  it('round-trips the auth line, and reads nothing else as one', () => {
    expect(parsePeerAuthLine(buildAuthLine('secret').trimEnd())).toBe('secret');
    expect(parsePeerAuthLine(user())).toBeNull();
    expect(
      parsePeerAuthLine(JSON.stringify({ msgV: 1, type: 'auth', token: '' })),
    ).toBeNull();
    expect(
      parsePeerAuthLine(JSON.stringify({ msgV: 2, type: 'auth', token: 't' })),
    ).toBeNull();
  });

  // 【補足】msgId の比較用正規化: ダッシュを除き小文字にそろえる（UUID の表記ゆれを同一視するため）。
  it('compares ids with dashes stripped and case folded', () => {
    expect(canonicalizeMsgId('AB-cd-EF')).toBe('abcdef');
  });
});

describe('describeDeliveryStatus', () => {
  // 【補足】describeDeliveryStatus は各受領状態を送信者（多くは LLM エージェント）向けの説明文にする。
  // 状態ごとに文が異なり、refused では「再送するな」、denied では再送に触れない、など次の行動の指針を含むこと。
  // 説明が曖昧だとエージェントが無駄な再送を繰り返すため、文言の要点をテストで固定している。
  it('says something different for every status, and tells a sender when not to re-send', () => {
    const texts = PEER_DELIVERY_STATUSES.map(describeDeliveryStatus);
    expect(new Set(texts).size).toBe(PEER_DELIVERY_STATUSES.length);
    expect(describeDeliveryStatus('refused')).toMatch(/do not re-send/i);
    expect(describeDeliveryStatus('denied')).toMatch(/declined/);
    expect(describeDeliveryStatus('denied')).not.toMatch(/re-send/i);
    expect(describeDeliveryStatus('held')).toMatch(/review/);
    expect(describeDeliveryStatus('expired')).toMatch(/not delivered/);
    expect(describeDeliveryStatus('delivered')).toMatch(/was delivered/);
    expect(describeDeliveryStatus('misaddressed')).toMatch(
      /look the recipient up again/i,
    );
    expect(describeDeliveryStatus('dropped')).toMatch(/unsent/);
  });
});
