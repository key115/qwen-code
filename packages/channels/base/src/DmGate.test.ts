// 【補足】このファイルの役割: DmGate（DM＝1 対 1 のプライベートメッセージの受け入れ判定）の単体テスト。
// DmGate は packages/channels/base/src/ChannelBase.ts のコンストラクタで `new DmGate(...)` として生成され、
// 受信メッセージ（Envelope）ごとに check() が呼ばれて dmPolicy に基づき通す/落とすを決める。
// グループメッセージは GroupGate 側の責務なので DmGate は常に素通しする、という役割分担もここで固定している。
// 関連: ./DmGate.ts（実装）、./GroupGate.test.ts（グループ側の対になるテスト）、./types.ts（Envelope / DmPolicy）。
import { describe, it, expect } from 'vitest';
import { DmGate } from './DmGate.js';
import type { Envelope } from './types.js';

// 【補足】テスト用の Envelope（チャネル共通の受信メッセージ表現）を作るファクトリ。
// 既定値は「DM（isGroup: false）・メンションなし・ボットへの返信でもない」メッセージ。
// `Partial<Envelope>` は全プロパティを省略可能にした型で、スプレッド構文 `...overrides` により
// 指定したフィールドだけ既定値を上書きする（Java のビルダーで一部だけ setter を呼ぶイメージ）。
function envelope(overrides: Partial<Envelope> = {}): Envelope {
  return {
    channelName: 'test',
    senderId: 'user1',
    senderName: 'User',
    chatId: 'chat1',
    text: 'hello',
    isGroup: false,
    isMentioned: false,
    isReplyToBot: false,
    ...overrides,
  };
}

describe('DmGate', () => {
  // 【補足】グループメッセージは GroupGate の担当なので、DM ポリシーが disabled でも DmGate では拒否しないことを検証。
  // これが崩れると dmPolicy: disabled の設定でグループ会話まで巻き添えで遮断されてしまう。
  describe('group messages', () => {
    it('always allows group messages regardless of policy', () => {
      // 【補足】`as const` で配列要素を文字列リテラル型 'disabled' | 'open' に固定し、DmPolicy 型の引数として渡せるようにしている。
      for (const policy of ['disabled', 'open'] as const) {
        const gate = new DmGate(policy);
        expect(gate.check(envelope({ isGroup: true })).allowed).toBe(true);
      }
    });
  });

  // 【補足】disabled ポリシーでは DM をすべて拒否し、理由 reason: 'disabled' を返すことを検証。
  describe('disabled policy', () => {
    it('rejects all DM messages', () => {
      const gate = new DmGate('disabled');
      const result = gate.check(envelope());
      expect(result).toEqual({ allowed: false, reason: 'disabled' });
    });
  });

  // 【補足】open ポリシーでは DM をすべて許可することを検証。
  describe('open policy', () => {
    it('allows all DM messages', () => {
      const gate = new DmGate('open');
      const result = gate.check(envelope());
      expect(result.allowed).toBe(true);
    });
  });

  // 【補足】引数なしで生成した場合の既定ポリシーが open（DM 許可）であることを検証。
  // GroupGate の既定は disabled なので、DM とグループで既定が非対称である点に注意。
  describe('defaults', () => {
    it('defaults to open policy', () => {
      const gate = new DmGate();
      const result = gate.check(envelope());
      expect(result.allowed).toBe(true);
    });
  });
});
