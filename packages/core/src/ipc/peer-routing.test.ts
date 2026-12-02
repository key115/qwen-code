/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { isInProcessRecipient } from './peer-routing.js';

// 【補足】このファイルの役割: peer-routing.ts の isInProcessRecipient() の単体テスト。
// この述語は「宛先がプロセス内（エージェントチームのリーダー/メンバー/ブロードキャスト）で
// 完結するか」を決める唯一のルールで、packages/core/src/tools/send-message.ts（送信経路の決定）と
// packages/core/src/tools/list-agents.ts（ピアの表示名が予約名と衝突しないか）の両方が使う。
// ここが崩れると、ピア宛てのメッセージがチームに横取りされたり、その逆が起きたりする。

// 【補足】テスト用のチーム定義。InProcessRoutingTeam 型の最小形（leadAgentId と members[].name）。
// members の名前はサニタイズ済み（小文字・ハイフン区切り）の形で保持される前提。

const team = {
  leadAgentId: 'lead-1',
  members: [{ name: 'alice' }, { name: 'qa-tester' }],
};

describe('isInProcessRecipient', () => {
  // 【補足】`*`（チームのブロードキャスト）はチームの有無に関係なく常にプロセス内扱い。
  // チームが無いと send_message 側でエラーになるが、ピア名として解決されることは決してない。
  it('always claims the broadcast keyword, team or not', () => {
    expect(isInProcessRecipient('*', team)).toBe(true);
    expect(isInProcessRecipient('*', null)).toBe(true);
    expect(isInProcessRecipient('*', undefined)).toBe(true);
  });

  // 【補足】'leader'（大文字小文字を区別しない）とリードエージェント ID は、チームが有効な間だけ
  // プロセス内扱いになることを検証する。チームが null/undefined のときは false を返す。
  it('claims the leader handle and lead agent id only while a team is active', () => {
    expect(isInProcessRecipient('leader', team)).toBe(true);
    expect(isInProcessRecipient('Leader', team)).toBe(true);
    expect(isInProcessRecipient('lead-1', team)).toBe(true);
    // No team: a session that happens to be named "leader" is reachable.
    // チームが無い場合: たまたま "leader" という名前のセッションにも（ピアとして）到達できる。
    expect(isInProcessRecipient('leader', null)).toBe(false);
    expect(isInProcessRecipient('lead-1', undefined)).toBe(false);
  });

  // 【補足】メンバー名は TeamManager.sendMessage と同じく sanitizeName() で正規化してから照合する。
  // 'QA Tester' → 'qa-tester' で一致する。一方 'alice [ab12cd]'（list_agents がピアに付ける
  // 参照付きの名前形式）はサニタイズ後もメンバー名と一致しないので、ピア宛てとして扱われる。
  it('matches members the way TeamManager does — sanitized', () => {
    expect(isInProcessRecipient('alice', team)).toBe(true);
    expect(isInProcessRecipient('Alice', team)).toBe(true);
    expect(isInProcessRecipient('QA Tester', team)).toBe(true);
    expect(isInProcessRecipient('alice [ab12cd]', team)).toBe(false);
    expect(isInProcessRecipient('bob', team)).toBe(false);
  });

  // 【補足】チームが無いときにプロセス内扱いになるのは `*` だけ。空文字も含めて他はすべて false。
  it('claims nothing but the keyword with no team', () => {
    expect(isInProcessRecipient('alice', null)).toBe(false);
    expect(isInProcessRecipient('', null)).toBe(false);
  });
});
