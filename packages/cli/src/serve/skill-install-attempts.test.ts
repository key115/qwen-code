/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: skill-install-attempts.ts の SkillInstallAttemptStore（スキル ZIP インストールの
// 「試行（attempt）」の受領証をメモリで管理するストア。server.ts で生成され、routes/workspace-skills.ts と
// routes/skill-archive-install.ts から使われる）の単体テスト。
// 所有者（owner）ごとの名前空間分離、attemptId 重複の拒否、同時実行数・保持数の上限、
// 完了（settle）後の TTL による破棄を、偽タイマー（vi.useFakeTimers）で時間を進めながら検証する。

import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_SKILL_INSTALL_ATTEMPTS,
  SKILL_INSTALL_RECEIPT_TTL_MS,
  SkillInstallAttemptStore,
} from './skill-install-attempts.js';

// 【補足】reserve() に渡す入力を毎回新しい UUID で作るヘルパー。`as const` でリテラル型
// （'workspace' や 'receiving'）に固定し、ユニオン型のフィールドに代入できるようにしている。
const input = () => ({
  attemptId: randomUUID(),
  scope: 'workspace' as const,
  skillName: 'example',
  workspaceId: 'secondary',
  generationId: 1,
  phase: 'receiving' as const,
});
// 【補足】偽タイマーを使ったテストの後に実タイマーへ戻す（他テストへの影響防止）。
afterEach(() => vi.useRealTimers());
describe('Skill installation receipts', () => {
  // 【補足】受領証は「scope + 識別オブジェクトそのもの（同一参照）」に紐づくこと。同じオブジェクトなら
  // 同じ owner 文字列が返るが、scope が違う（global）場合や、workspaceId が同じでも別オブジェクト
  // （`{ ...workspace }` のコピー）の場合は別の所有者扱いで見えない。ワークスペース ID の再利用で
  // 他のワークスペース（の旧世代）の履歴が見えてしまうのを防ぐ設計。
  it('binds history to an owner incarnation and scope instead of a reusable workspace id', () => {
    const store = new SkillInstallAttemptStore();
    const workspace = { workspaceId: 'secondary' };
    const owner = store.owner('workspace', workspace);
    const attempt = input();
    store.reserve(owner, attempt);
    expect(store.owner('workspace', workspace)).toBe(owner);
    expect(
      store.get(store.owner('global', workspace), attempt.attemptId),
    ).toBeUndefined();
    expect(
      store.get(store.owner('workspace', { ...workspace }), attempt.attemptId),
    ).toBeUndefined();
    expect(store.get(owner, attempt.attemptId)?.generationId).toBe(1);
  });

  // 【補足】(1) 同じ所有者で同じ attemptId（大文字小文字違いも正規化で同一）は skill_attempt_conflict。
  // (2) 同時実行数の上限（2 件）は所有者をまたいで全体で数えられ、3 件目は HTTP 429 の skill_install_busy。
  // (3) 別の所有者からは他人の受領証が見えない。
  it('reserves synchronously, rejects duplicates and limits active operations across owners', () => {
    const store = new SkillInstallAttemptStore();
    const first = input();
    store.reserve('global', first);
    expect(() =>
      store.reserve('global', {
        ...first,
        attemptId: first.attemptId.toUpperCase(),
      }),
    ).toThrow(expect.objectContaining({ code: 'skill_attempt_conflict' }));
    store.reserve('secondary', input());
    expect(() => store.reserve('third', input())).toThrow(
      expect.objectContaining({ code: 'skill_install_busy', statusCode: 429 }),
    );
    expect(store.get('secondary', first.attemptId)).toBeUndefined();
  });

  // 【補足】committed（反映済み）になっても settle されるまでは実行中として数えられ、TTL を 2 倍過ぎても
  // 消えず、同時実行枠も占有し続けること。settle 後に初めて保持期間（TTL）の計測が始まり、
  // TTL - 1 ms ではまだ残り、ちょうど TTL で破棄されることを境界値で確認する。
  it('holds committed operations through cleanup and starts retention only when they settle', () => {
    vi.useFakeTimers();
    const store = new SkillInstallAttemptStore();
    const first = store.reserve('owner', input());
    first.state = 'committed';
    store.reserve('owner', input());
    vi.advanceTimersByTime(SKILL_INSTALL_RECEIPT_TTL_MS * 2);
    expect(store.get('owner', first.attemptId)?.state).toBe('committed');
    expect(() => store.reserve('owner', input())).toThrow(
      expect.objectContaining({ code: 'skill_install_busy' }),
    );
    store.settle('owner', first.attemptId);
    const next = store.reserve('owner', input());
    next.state = 'not_committed';
    store.settle('owner', next.attemptId);
    vi.advanceTimersByTime(SKILL_INSTALL_RECEIPT_TTL_MS - 1);
    expect(store.get('owner', first.attemptId)?.state).toBe('committed');
    vi.advanceTimersByTime(1);
    expect(store.get('owner', first.attemptId)).toBeUndefined();
  });

  // 【補足】保持数の上限まで完了済み受領証が溜まったら、期限前の古い受領証を追い出して新規を受け入れる
  // のではなく skill_install_receipts_full で拒否すること（クライアントが後から結果を確認できる保証を守る）。
  // TTL 経過後は受け入れられる。最後の行は、受領証が永続化されずストアのインスタンスごとのメモリにしか
  // 無いことを確認している。
  it('does not evict unexpired receipts to admit new work', () => {
    vi.useFakeTimers();
    const store = new SkillInstallAttemptStore();
    const ids: string[] = [];
    for (let i = 0; i < MAX_SKILL_INSTALL_ATTEMPTS; i++) {
      const receipt = store.reserve('owner', input());
      receipt.state = 'not_committed';
      store.settle('owner', receipt.attemptId);
      ids.push(receipt.attemptId);
    }
    expect(() => store.reserve('owner', input())).toThrow(
      expect.objectContaining({ code: 'skill_install_receipts_full' }),
    );
    expect(store.get('owner', ids[0])).toBeDefined();
    vi.advanceTimersByTime(SKILL_INSTALL_RECEIPT_TTL_MS);
    expect(() => store.reserve('owner', input())).not.toThrow();
    expect(new SkillInstallAttemptStore().get('owner', ids[0])).toBeUndefined();
  });
});
