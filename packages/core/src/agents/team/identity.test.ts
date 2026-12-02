/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: identity.ts（同一プロセス内で動くチームメンバー＝エージェントの識別情報を、
// Node.js の AsyncLocalStorage で非同期コンテキストごとに保持する仕組み）の単体テスト。
// AsyncLocalStorage は Java の ThreadLocal に近いが、スレッドではなく「非同期処理の連鎖」
// （await や Promise のコールバック）単位で値が引き継がれる点が異なる。
// これにより SendMessage などのツールは、引数で受け取らなくても「どのエージェントから呼ばれたか」を知れる。
// 本体の呼び出し元: packages/core/src/agents/team/TeamManager.ts（メンバーのコードを runWithTeammateIdentity 内で実行）、
// packages/core/src/agents/runtime/agent-core.ts（サブエージェントへ識別情報を引き継ぐ）。
import { describe, it, expect } from 'vitest';
import {
  teammateIdentityStore,
  getTeammateContext,
  isInProcessTeammate,
  getAgentName,
  getTeamName,
  isTeammate,
  isTeamLead,
  getTeammateColor,
  runWithTeammateIdentity,
  runOutsideTeammateIdentity,
} from './identity.js';
import type { TeammateIdentity } from './types.js';

// 【補足】テスト用の識別情報。WORKER は一般メンバー（色付き、親セッションあり）、LEADER はチームリーダー。
const WORKER_IDENTITY: TeammateIdentity = {
  agentId: 'worker@my-team',
  agentName: 'worker',
  teamName: 'my-team',
  color: '#FF6B6B',
  isTeamLead: false,
  parentSessionId: 'session-123',
};

const LEADER_IDENTITY: TeammateIdentity = {
  agentId: 'leader@my-team',
  agentName: 'leader',
  teamName: 'my-team',
  isTeamLead: true,
};

describe('identity', () => {
  // 【補足】コンテキスト外（メインのエージェントや通常の CLI 実行）では、すべての取得関数が
  // undefined / false を返すことを確認するグループ。
  // ─── Outside any context ────────────────────────────────────
  //
  // 日本語
  // コンテキストの外

  describe('outside teammate context', () => {
    it('getTeammateContext returns undefined', () => {
      expect(getTeammateContext()).toBeUndefined();
    });

    it('isInProcessTeammate returns false', () => {
      expect(isInProcessTeammate()).toBe(false);
    });

    it('getAgentName returns undefined', () => {
      expect(getAgentName()).toBeUndefined();
    });

    it('getTeamName returns undefined', () => {
      expect(getTeamName()).toBeUndefined();
    });

    it('isTeammate returns false', () => {
      expect(isTeammate()).toBe(false);
    });

    it('isTeamLead returns false', () => {
      expect(isTeamLead()).toBe(false);
    });

    it('getTeammateColor returns undefined', () => {
      expect(getTeammateColor()).toBeUndefined();
    });
  });

  // ─── runWithTeammateIdentity ────────────────────────────────
  //
  // 日本語
  // runWithTeammateIdentity による実行

  describe('runWithTeammateIdentity', () => {
    // 【補足】検証内容: コールバック内では各取得関数が設定した識別情報を返すこと。
    it('provides identity inside callback', () => {
      runWithTeammateIdentity(WORKER_IDENTITY, () => {
        expect(getTeammateContext()).toEqual(WORKER_IDENTITY);
        expect(isInProcessTeammate()).toBe(true);
        expect(getAgentName()).toBe('worker');
        expect(getTeamName()).toBe('my-team');
        expect(isTeammate()).toBe(true);
        expect(isTeamLead()).toBe(false);
        expect(getTeammateColor()).toBe('#FF6B6B');
      });
    });

    it('isTeamLead returns true for leader', () => {
      runWithTeammateIdentity(LEADER_IDENTITY, () => {
        expect(isTeamLead()).toBe(true);
      });
    });

    // 【補足】検証内容: runWithTeammateIdentity はコールバックの戻り値をそのまま返すこと（ラッパーとして透過的）。
    it('returns the callback result', () => {
      const result = runWithTeammateIdentity(WORKER_IDENTITY, () => 42);
      expect(result).toBe(42);
    });

    // 【補足】検証内容: コールバックを抜けると識別情報は見えなくなること（スコープ外への漏れが無い）。
    it('identity is scoped — not visible outside', () => {
      runWithTeammateIdentity(WORKER_IDENTITY, () => {
        expect(getAgentName()).toBe('worker');
      });
      expect(getAgentName()).toBeUndefined();
    });

    // 【補足】検証内容: await を挟んだ後でも識別情報が引き継がれること。これが AsyncLocalStorage を使う理由。
    it('works with async code', async () => {
      await runWithTeammateIdentity(WORKER_IDENTITY, async () => {
        await Promise.resolve();
        expect(getTeammateContext()).toEqual(WORKER_IDENTITY);
      });
    });

    // 【補足】検証内容: 入れ子で別の識別情報を設定すると内側では上書きされ、抜けると外側の値に戻ること。
    it('nested contexts override outer', () => {
      runWithTeammateIdentity(WORKER_IDENTITY, () => {
        expect(getAgentName()).toBe('worker');

        runWithTeammateIdentity(LEADER_IDENTITY, () => {
          expect(getAgentName()).toBe('leader');
          expect(isTeamLead()).toBe(true);
        });

        // Outer context restored
        //
        // 日本語
        // 外側のコンテキストを復元します。
        expect(getAgentName()).toBe('worker');
      });
    });
  });

  // 【補足】runOutsideTeammateIdentity は、一時的に識別情報を「無し」にしてコールバックを実行する。
  // 例: packages/core/src/tools/agent/agent.ts では、メンバーのコンテキスト内からリーダーと共有する
  // LLM クライアントのツール定義を再構築するとき、メンバー視点のスキーマが混入しないようこれで包んでいる。
  describe('runOutsideTeammateIdentity', () => {
    // 【補足】検証内容: コールバック内とその非同期処理からは識別情報が見えず (isTeammate() が false)、
    // 呼び出し元のコンテキストは変わらないこと。
    it('hides the identity from the callback and its async work', async () => {
      await runWithTeammateIdentity(WORKER_IDENTITY, async () => {
        const seen = await runOutsideTeammateIdentity(async () => {
          await Promise.resolve();
          return isTeammate();
        });
        expect(seen).toBe(false);
        // The caller's own context is untouched.
        //
        // 日本語
        // 呼び出し元自身のコンテキストには影響しません。
        expect(getAgentName()).toBe('worker');
      });
    });

    // 【補足】検証内容: コンテキスト外から呼んでも、コールバックの戻り値をそのまま返すこと。
    it('returns the callback result', () => {
      expect(runOutsideTeammateIdentity(() => 42)).toBe(42);
    });
  });

  // ─── Raw store access ──────────────────────────────────────
  //
  // 日本語
  // ストアへの直接アクセス

  describe('teammateIdentityStore', () => {
    // 【補足】検証内容: エクスポートされたストアが存在し、初期状態では値を持たないこと。
    it('is an AsyncLocalStorage instance', () => {
      expect(teammateIdentityStore).toBeDefined();
      expect(teammateIdentityStore.getStore()).toBeUndefined();
    });

    // 【補足】検証内容: ストアの run() を直接使っても、実行中だけ値が設定され終了後に消えること。
    it('run sets and clears store', () => {
      teammateIdentityStore.run(WORKER_IDENTITY, () => {
        expect(teammateIdentityStore.getStore()).toEqual(WORKER_IDENTITY);
      });
      expect(teammateIdentityStore.getStore()).toBeUndefined();
    });
  });
});
