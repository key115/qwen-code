// 【補足】このファイルの役割: GroupGate（グループチャットからのメッセージ受け入れ判定）の単体テスト。
// GroupGate は packages/channels/base/src/ChannelBase.ts のコンストラクタで生成され、受信メッセージごとに
// check() が「groupPolicy → 許可リスト（allowlist）→ ペアリング（pairing）→ メンション要否」の順で評価される。
// ここではポリシー 4 種（disabled / allowlist / open / pairing）ごとの判定、"*"（既定設定）の扱い、
// グループ ID の大文字小文字正規化、ペアリング要求の生成有無、副作用のない admits() を検証している。
// 関連: ./GroupGate.ts（実装）、./PairingStore.ts（ペアリング状態の永続化）、./DmGate.test.ts（DM 側の対）。
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GroupGate } from './GroupGate.js';
import { PairingStore } from './PairingStore.js';
import type { Envelope } from './types.js';

// 【補足】QWEN_HOME 環境変数を一時ディレクトリに差し替えて fn を実行し、終了後に元へ戻して後始末するヘルパー。
// PairingStore は QWEN_HOME 配下（<qwen-home>/channels/...）に JSON ファイルを書くため、
// 実ユーザーのホームを汚さず、テスト間で状態が混ざらないよう毎回空のディレクトリを使う。
// try/finally により、fn が例外を投げても環境変数の復元と一時ディレクトリの削除が必ず行われる。
function withQwenHome<T>(fn: () => T): T {
  const previous = process.env['QWEN_HOME'];
  const qwenHome = mkdtempSync(join(tmpdir(), 'qwen-group-gate-'));
  process.env['QWEN_HOME'] = qwenHome;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = previous;
    rmSync(qwenHome, { recursive: true, force: true });
  }
}

// 【補足】テスト用 Envelope のファクトリ。既定は DM（isGroup: false）でメンションなし。
// グループの判定を試すテストでは `envelope({ isGroup: true, ... })` のように必要な項目だけ上書きする。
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

describe('GroupGate', () => {
  // 【補足】正規化関数を渡さない場合、グループ ID は大文字小文字も含め完全一致でしか照合されないことを検証。
  // 設定 'QwenLM/qwen-code' に対し 'qwenlm/qwen-code' は許可リスト外（not_allowlisted）になる。
  it('matches group IDs verbatim unless the platform normalizes them', () => {
    const gate = new GroupGate('allowlist', { 'QwenLM/qwen-code': {} });
    expect(
      gate.check(envelope({ isGroup: true, chatId: 'qwenlm/qwen-code' }))
        .reason,
    ).toBe('not_allowlisted');
  });

  // 【補足】第 4 引数に正規化関数（ここでは小文字化）を渡すと、大文字小文字の違う ID でも設定に一致することを検証。
  // GitHub のリポジトリ名のように大文字小文字を区別しないプラットフォーム向けの仕組み。無関係な ID は引き続き拒否される。
  it('admits a differently-cased group ID through the platform normalizer', () => {
    const gate = new GroupGate(
      'allowlist',
      { 'qwenlm/qwen-code': { requireMention: false } },
      undefined,
      (groupId) => groupId.toLowerCase(),
    );
    expect(
      gate.check(envelope({ isGroup: true, chatId: 'QwenLM/qwen-code' }))
        .allowed,
    ).toBe(true);
    expect(
      gate.check(envelope({ isGroup: true, chatId: 'other/repo' })).reason,
    ).toBe('not_allowlisted');
  });

  // 【補足】requireMention は「グループ設定 → '*' 設定 → true」の順でフィールド単位にフォールバックすることを検証。
  // chat1 は senders だけを上書きしており requireMention を持たないので '*' の false を継承して許可される。
  // chat2 は requireMention: true を明示しているので、メンションなしは mention_required で拒否される。
  it('inherits requireMention by field even when the group has another override', () => {
    const gate = new GroupGate('allowlist', {
      '*': { requireMention: false },
      chat1: { senders: 'allowlist' },
      chat2: { requireMention: true },
    });
    expect(gate.check(envelope({ isGroup: true })).allowed).toBe(true);
    expect(
      gate.check(envelope({ isGroup: true, chatId: 'chat2' })).reason,
    ).toBe('mention_required');
  });

  // 【補足】DM（isGroup: false）は GroupGate の対象外で、どのポリシーでも素通しされることを検証（DM は DmGate が担当）。
  describe('non-group messages', () => {
    it('always allows DM messages regardless of policy', () => {
      for (const policy of [
        'disabled',
        'allowlist',
        'open',
        'pairing',
      ] as const) {
        const gate = new GroupGate(policy);
        expect(gate.check(envelope()).allowed).toBe(true);
      }
    });
  });

  // 【補足】disabled ではグループメッセージを一律拒否し、reason: 'disabled' を返すことを検証。
  describe('disabled policy', () => {
    it('rejects all group messages', () => {
      const gate = new GroupGate('disabled');
      const result = gate.check(envelope({ isGroup: true }));
      expect(result).toEqual({ allowed: false, reason: 'disabled' });
    });
  });

  // 【補足】allowlist ポリシー: 設定に ID が明示されたグループのみ受け入れ、さらに既定ではメンション（または
  // ボットへの返信）を必須とする。'*' はワイルドカード許可ではなく「既定設定」にすぎない点が重要。
  describe('allowlist policy', () => {
    it('rejects groups not in allowlist', () => {
      const gate = new GroupGate('allowlist', { other: {} });
      const result = gate.check(envelope({ isGroup: true }));
      expect(result).toEqual({ allowed: false, reason: 'not_allowlisted' });
    });

    // 【補足】'*' だけを登録しても全グループ許可にはならないことを検証。誤って全公開になる設定ミスを防ぐための仕様。
    it('does not treat "*" as wildcard allow', () => {
      const gate = new GroupGate('allowlist', { '*': {} });
      const result = gate.check(envelope({ isGroup: true }));
      expect(result).toEqual({ allowed: false, reason: 'not_allowlisted' });
    });

    it('allows explicitly listed group with mention', () => {
      const gate = new GroupGate('allowlist', { chat1: {} });
      const result = gate.check(envelope({ isGroup: true, isMentioned: true }));
      expect(result.allowed).toBe(true);
    });

    it('requires mention by default for allowlisted group', () => {
      const gate = new GroupGate('allowlist', { chat1: {} });
      const result = gate.check(envelope({ isGroup: true }));
      expect(result).toEqual({ allowed: false, reason: 'mention_required' });
    });

    // 【補足】メンションの代わりに「ボットの発言への返信（isReplyToBot）」でもメンション要件を満たせることを検証。
    it('allows reply-to-bot as alternative to mention', () => {
      const gate = new GroupGate('allowlist', { chat1: {} });
      const result = gate.check(
        envelope({ isGroup: true, isReplyToBot: true }),
      );
      expect(result.allowed).toBe(true);
    });

    it('respects requireMention=false override', () => {
      const gate = new GroupGate('allowlist', {
        chat1: { requireMention: false },
      });
      const result = gate.check(envelope({ isGroup: true }));
      expect(result.allowed).toBe(true);
    });
  });

  // 【補足】open ポリシー: どのグループでも受け入れるが、既定ではメンション必須。'*' と個別設定による上書きの優先順位も検証する。
  describe('open policy', () => {
    it('allows any group with mention', () => {
      const gate = new GroupGate('open');
      const result = gate.check(envelope({ isGroup: true, isMentioned: true }));
      expect(result.allowed).toBe(true);
    });

    it('requires mention by default', () => {
      const gate = new GroupGate('open');
      const result = gate.check(envelope({ isGroup: true }));
      expect(result).toEqual({ allowed: false, reason: 'mention_required' });
    });

    it('uses "*" as default config fallback', () => {
      const gate = new GroupGate('open', { '*': { requireMention: false } });
      const result = gate.check(envelope({ isGroup: true }));
      expect(result.allowed).toBe(true);
    });

    // 【補足】個別グループ設定（chat1）が '*' の既定値より優先されることを検証。
    it('per-group config overrides "*" default', () => {
      const gate = new GroupGate('open', {
        '*': { requireMention: false },
        chat1: { requireMention: true },
      });
      const result = gate.check(envelope({ isGroup: true }));
      expect(result).toEqual({ allowed: false, reason: 'mention_required' });
    });
  });

  // 【補足】pairing ポリシー: 未承認グループからのメッセージは拒否し、明示的なメンションか返信があったときだけ
  // ペアリング要求（運用者が承認するためのコード）を作成する。雑談（ambient）メッセージで要求が乱発されないことが要点。
  describe('pairing policy', () => {
    // 【補足】メンションも返信もないメッセージは pairing_trigger_required で拒否され、ペアリング要求は作られない。
    it('does not create a pairing request for ambient group messages', () => {
      const gate = new GroupGate('pairing');
      const result = gate.check(envelope({ isGroup: true }));
      expect(result).toEqual({
        allowed: false,
        reason: 'pairing_trigger_required',
      });
    });

    // 【補足】メンション付きなら pairing_required になる。ここでは PairingStore を渡していないため、
    // 実装の `result ?? { rejected: 'cap_reached' }` によるフォールバック値が返る。
    it('requests pairing after an explicit mention', () => {
      const gate = new GroupGate('pairing');
      const result = gate.check(envelope({ isGroup: true, isMentioned: true }));
      expect(result).toEqual({
        allowed: false,
        reason: 'pairing_required',
        pairing: { rejected: 'cap_reached' },
      });
    });

    // 【補足】ストアなしで生成された GroupGate は、要求を作れないため常に cap_reached（上限到達）扱いで拒否することを検証。
    it('returns a cap_reached rejection when constructed without a store', () => {
      const gate = new GroupGate('pairing');
      const result = gate.check(envelope({ isGroup: true, isMentioned: true }));
      expect(result.pairing).toEqual({ rejected: 'cap_reached' });
    });

    // 【補足】実際の PairingStore を使い、ボットへの返信でもペアリング要求が 1 件作成され、コード（文字列）が返ることを検証。
    // `expect.any(String)` は「何らかの文字列であれば一致」とする vitest の非対称マッチャー（コードはランダム生成のため）。
    it('requests pairing after a reply to the bot', () => {
      withQwenHome(() => {
        const store = new PairingStore('test-chan', '/tmp');
        const gate = new GroupGate('pairing', {}, store);

        const result = gate.check(
          envelope({ isGroup: true, isReplyToBot: true }),
        );

        expect(result.allowed).toBe(false);
        expect(result.reason).toBe('pairing_required');
        expect(result.pairing).toEqual({ code: expect.any(String) });
        expect(store.listPending()).toHaveLength(1);
      });
    });

    // 【補足】requireMention: false を設定していても、pairing ポリシーの未承認グループでは雑談メッセージで
    // ペアリング要求を作らないことを検証（ペアリング判定はメンション判定より前に行われるため）。
    it('does not create requests for ambient messages even with requireMention=false', () => {
      withQwenHome(() => {
        const store = new PairingStore('test-chan', '/tmp');
        const gate = new GroupGate(
          'pairing',
          { '*': { requireMention: false } },
          store,
        );

        const result = gate.check(envelope({ isGroup: true }));

        expect(result).toEqual({
          allowed: false,
          reason: 'pairing_trigger_required',
        });
        expect(store.listPending()).toEqual([]);
      });
    });
  });

  // 【補足】引数なしで生成した GroupGate の既定ポリシーが disabled（グループ拒否）であることを検証。安全側の既定値。
  describe('defaults', () => {
    it('defaults to disabled policy', () => {
      const gate = new GroupGate();
      const result = gate.check(envelope({ isGroup: true }));
      expect(result).toEqual({ allowed: false, reason: 'disabled' });
    });
  });

  // 【補足】admits() は check() のうちメンション判定を除いた「ポリシー・許可リスト・ペアリング」部分だけを
  // 副作用なしで評価するメソッド。ペアリング要求を勝手に作らないこと、承認後は true に変わることを検証する。
  describe('admits', () => {
    it('follows the policy, allowlist and pairing steps without the mention step', () => {
      withQwenHome(() => {
        const store = new PairingStore('test');
        const pairing = new GroupGate('pairing', {}, store);
        expect(new GroupGate('disabled').admits('g1')).toBe(false);
        expect(new GroupGate('open').admits('g1')).toBe(true);
        expect(new GroupGate('allowlist', { g1: {} }).admits('g1')).toBe(true);
        expect(new GroupGate('allowlist', { g2: {} }).admits('g1')).toBe(false);
        expect(pairing.admits('g1')).toBe(false);
        // No side effect: asking never opens a pairing request.
        // 副作用なし: admits() で問い合わせてもペアリング要求は作成されない。
        expect(store.listPending()).toEqual([]);
        const created = store.createGroupRequest('g1', 'g1', 'user1', 'User');
        // 【補足】`'code' in created` はユニオン型 CreatePairingRequestResult を { code } 側に絞り込む型ガード。
        // これ以降 TypeScript は created.code を string として扱える（Java の instanceof＋キャストに近い）。
        if (!('code' in created)) throw new Error('expected a pairing code');
        store.approve(created.code);
        expect(pairing.admits('g1')).toBe(true);
      });
    });
  });
});
