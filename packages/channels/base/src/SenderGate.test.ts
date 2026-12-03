// 【補足】このファイルの役割: SenderGate（送信者単位の受け入れ判定）の単体テスト。
// SenderGate は senderPolicy（disabled / open / allowlist / pairing）に従い、
//   - check(): 判定し、pairing ポリシーで未承認ならペアリング要求を作る（副作用あり）
//   - isAllowed(): 要求を作らずに判定だけする（副作用なし）
// の 2 系統を提供する。packages/channels/base/src/ChannelBase.ts でグループ/DM ゲートの後に呼ばれるほか、
// packages/channels/gitlab/src/GitlabAdapter.ts が replaceAllowedUsers() で許可リストを差し替える。
// PairingStore はモックに置き換え、ファイル I/O なしで「ストアをいつ参照し、いつ要求を作るか」を検証する。
import { describe, it, expect, vi } from 'vitest';
import { SenderGate } from './SenderGate.js';
import type { PairingStore } from './PairingStore.js';

// 【補足】PairingStore のモックを作るヘルパー。既定は「未承認（isApproved=false）」「要求作成でコード ABCD1234 を返す」。
// vi.fn() は呼び出し記録付きのモック関数（Java の Mockito の mock/when に近い）。
// 実クラスの private フィールド等を満たさないので `as unknown as PairingStore` で型を強制変換している
// （TypeScript では無関係な型への直接キャストが禁止されるため unknown を経由する）。
function mockPairingStore(overrides: Partial<PairingStore> = {}): PairingStore {
  return {
    isApproved: vi.fn().mockReturnValue(false),
    createRequest: vi.fn().mockReturnValue({ code: 'ABCD1234' }),
    approve: vi.fn(),
    listPending: vi.fn().mockReturnValue([]),
    getAllowlist: vi.fn().mockReturnValue([]),
    ...overrides,
  } as unknown as PairingStore;
}

describe('SenderGate', () => {
  // 【補足】disabled ポリシーは、静的許可リストに載っていてもストアで承認済みでも拒否し、
  // ストアへの問い合わせも要求作成も一切しないことを検証（無効化時に副作用ゼロであることの保証）。
  it('disabled rejects even listed or approved users without creating pairing requests', () => {
    const store = mockPairingStore({
      isApproved: vi.fn().mockReturnValue(true),
    });
    const gate = new SenderGate('disabled', ['alice'], store);
    expect(gate.isAllowed('alice')).toBe(false);
    expect(gate.check('alice')).toEqual({ allowed: false });
    expect(store.isApproved).not.toHaveBeenCalled();
    expect(store.createRequest).not.toHaveBeenCalled();
  });

  // 【補足】open ポリシーでは check() でも isAllowed() でも誰でも許可されることを検証。
  describe('open policy', () => {
    it('allows any sender', () => {
      const gate = new SenderGate('open');
      expect(gate.check('anyone').allowed).toBe(true);
    });

    it('passively allows any sender', () => {
      const gate = new SenderGate('open');
      expect(gate.isAllowed('anyone')).toBe(true);
    });
  });

  // 【補足】allowlist ポリシー: 静的な許可リスト（allowedUsers）に載る送信者のみ許可。ペアリング要求は作らない。
  describe('allowlist policy', () => {
    it('allows listed users', () => {
      const gate = new SenderGate('allowlist', ['alice', 'bob']);
      expect(gate.check('alice').allowed).toBe(true);
    });

    // 【補足】リスト外は拒否され、pairing フィールドが付かない（ペアリングへ誘導しない）ことを検証。
    it('rejects unlisted users', () => {
      const gate = new SenderGate('allowlist', ['alice']);
      const result = gate.check('eve');
      expect(result.allowed).toBe(false);
      expect(result.pairing).toBeUndefined();
    });

    it('works with empty allowlist', () => {
      const gate = new SenderGate('allowlist');
      expect(gate.check('anyone').allowed).toBe(false);
    });

    it('passively checks allowlisted users', () => {
      const gate = new SenderGate('allowlist', ['alice']);
      expect(gate.isAllowed('alice')).toBe(true);
      expect(gate.isAllowed('eve')).toBe(false);
    });

    // 【補足】replaceAllowedUsers() が生成時に取り込んだ許可リストを丸ごと置き換える（追加ではない）ことを検証。
    // GitLab アダプタが起動後にユーザー名を小文字化したリストへ差し替える用途で使う。
    it('replaceAllowedUsers swaps the snapshotted allowlist', () => {
      const gate = new SenderGate('allowlist', ['alice']);
      gate.replaceAllowedUsers(['10001']);
      expect(gate.check('10001').allowed).toBe(true);
      expect(gate.check('alice').allowed).toBe(false);
    });
  });

  // 【補足】pairing ポリシー: 「静的許可リスト → ストアの承認済みリスト → ペアリング要求の作成」の順に評価する。
  describe('pairing policy', () => {
    // 【補足】静的許可リストで許可できる場合はストア（ファイル読み込み）を参照しない短絡評価を検証。
    it('allows static allowlisted users without checking store', () => {
      const store = mockPairingStore();
      const gate = new SenderGate('pairing', ['admin'], store);
      const result = gate.check('admin');
      expect(result.allowed).toBe(true);
      expect(store.isApproved).not.toHaveBeenCalled();
    });

    it('allows dynamically approved users', () => {
      const store = mockPairingStore({
        isApproved: vi.fn().mockReturnValue(true),
      });
      const gate = new SenderGate('pairing', [], store);
      expect(gate.check('user1').allowed).toBe(true);
    });

    // 【補足】未知の送信者は拒否され、ストアが発行したコードが pairing として返り、送信者 ID と表示名で要求が作られることを検証。
    it('generates pairing code for unknown sender', () => {
      const store = mockPairingStore({
        createRequest: vi.fn().mockReturnValue({ code: 'XYZW5678' }),
      });
      const gate = new SenderGate('pairing', [], store);
      const result = gate.check('stranger', 'Stranger Name');
      expect(result.allowed).toBe(false);
      expect(result.pairing).toEqual({ code: 'XYZW5678' });
      expect(store.createRequest).toHaveBeenCalledWith(
        'stranger',
        'Stranger Name',
      );
    });

    // 【補足】ストアが上限到達（cap_reached）で拒否した場合、その結果をそのまま呼び出し元へ伝えることを検証。
    it('passes through the store rejection when the cap is reached', () => {
      const store = mockPairingStore({
        createRequest: vi.fn().mockReturnValue({ rejected: 'cap_reached' }),
      });
      const gate = new SenderGate('pairing', [], store);
      const result = gate.check('stranger');
      expect(result.allowed).toBe(false);
      expect(result.pairing).toEqual({ rejected: 'cap_reached' });
    });

    // 【補足】送信者が既に別の承認待ち要求を持つ（sender_pending）拒否もそのまま伝えることを検証。
    it('passes through the rejection when the sender already holds a request', () => {
      const store = mockPairingStore({
        createRequest: vi.fn().mockReturnValue({ rejected: 'sender_pending' }),
      });
      const gate = new SenderGate('pairing', [], store);
      const result = gate.check('stranger');
      expect(result.allowed).toBe(false);
      expect(result.pairing).toEqual({ rejected: 'sender_pending' });
    });

    // 【補足】表示名（senderName）が無いときは送信者 ID を表示名として要求を作ることを検証。
    it('uses senderId as senderName fallback', () => {
      const store = mockPairingStore();
      const gate = new SenderGate('pairing', [], store);
      gate.check('user42');
      expect(store.createRequest).toHaveBeenCalledWith('user42', 'user42');
    });

    // 【補足】ストアが渡されていない場合でも例外にならず、cap_reached として拒否することを検証（`?.` と `??` によるフォールバック）。
    it('works without pairing store (no store provided)', () => {
      const gate = new SenderGate('pairing');
      const result = gate.check('anyone');
      expect(result.allowed).toBe(false);
      expect(result.pairing).toEqual({ rejected: 'cap_reached' });
    });

    // 【補足】isAllowed() は静的リスト・ストア承認の両方を見て判定するが、要求は決して作らないことを検証。
    // ChannelBase などが「判定だけしたい」場面（バックグラウンド配信の可否など）で使うため、副作用が無いことが重要。
    it('passively checks pairing authorization without creating requests', () => {
      const store = mockPairingStore({
        isApproved: vi.fn((senderId: string) => senderId === 'approved'),
      });
      const gate = new SenderGate('pairing', ['admin'], store);

      expect(gate.isAllowed('admin')).toBe(true);
      expect(gate.isAllowed('approved')).toBe(true);
      expect(gate.isAllowed('stranger')).toBe(false);
      expect(store.createRequest).not.toHaveBeenCalled();
    });
  });

  // 【補足】型上はありえない未知のポリシー値（設定ファイル由来の不正値など）では例外を投げることを検証。
  // テストでは型チェックを回避するため `as any` を使い、直上の eslint-disable で lint 警告を抑止している。
  describe('unknown policy', () => {
    it('throws on unknown policy', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const gate = new SenderGate('unknown' as any);
      expect(() => gate.check('user')).toThrow('Unknown sender policy');
    });
  });
});
