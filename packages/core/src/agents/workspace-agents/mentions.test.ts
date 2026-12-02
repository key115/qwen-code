/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mentions.ts の parseMentions（テキスト中の @名前 を名簿のエージェント ID に解決する処理）の
// 単体テスト。戻り値は { ids: 解決できたエージェント ID（出現順・重複なし）, unknown: 名簿に無いメンション }。
// 本体の利用者: packages/core/src/agents/session-agents/chain.ts（投稿から起動対象を決める）、
// workspace-agents/a2a-contract.ts など。誤検出すると意図しないエージェントが起動し、取りこぼすと依頼が届かないため、
// メールアドレス・コード中の @ 記法・多言語テキストなど境界ケースを多く検証している。
import { describe, expect, it } from 'vitest';
import { parseMentions } from './mentions.js';
import type { WorkspaceAgent } from './types.js';

const agents: WorkspaceAgent[] = [
  { id: 'ag_alice', name: 'alice', createdAt: 1 },
  { id: 'ag_bob', name: 'Bob', createdAt: 1 },
  { id: 'ag_ci', name: 'ci-runner', createdAt: 1 },
];

describe('parseMentions', () => {
  // 【補足】検証内容: 名前は大文字小文字を区別せずに一致し、最初に現れた順で返すこと。
  it('resolves names case-insensitively and keeps first-appearance order', () => {
    expect(parseMentions('@BOB then @alice', agents).ids).toEqual([
      'ag_bob',
      'ag_alice',
    ]);
  });

  // 【補足】検証内容: 同じエージェントへの複数回のメンションは 1 件にまとめること。
  it('deduplicates repeated mentions of the same agent', () => {
    expect(parseMentions('@alice @alice @alice', agents).ids).toEqual([
      'ag_alice',
    ]);
  });

  // 【補足】検証内容: 名前の直後の句読点（, や .）は名前に含めないこと。
  it('stops at trailing punctuation', () => {
    expect(parseMentions('ask @alice, then @Bob.', agents).ids).toEqual([
      'ag_alice',
      'ag_bob',
    ]);
  });

  // 【補足】検証内容: ハイフンを含む名前 (ci-runner) を途中で切らずに解決すること。
  it('accepts hyphenated names', () => {
    expect(parseMentions('ping @ci-runner please', agents).ids).toEqual([
      'ag_ci',
    ]);
  });

  // 【補足】検証内容: alice@example.com のように @ の直前が英数字の場合はメンションとみなさないこと。
  it('does not read an email address as a mention', () => {
    expect(parseMentions('mail alice@example.com', agents)).toEqual({
      ids: [],
      unknown: [],
    });
  });

  // 【補足】検証内容: 名簿に無い名前 (alicce) は unknown に入れ、UI でタイプミスを示せるようにすること。
  it('reports an unmatched token so a typo is visible', () => {
    expect(parseMentions('@alicce can you look', agents)).toEqual({
      ids: [],
      unknown: ['alicce'],
    });
  });

  // 【補足】検証内容: 無効化されたエージェントも解析では解決すること。起動するかどうかは呼び出し側の
  // ポリシー（chain.ts の unavailable 判定など）で決める、という責務の分離。
  it('resolves a disabled agent, leaving the decision to policy', () => {
    const disabled: WorkspaceAgent[] = [
      { id: 'ag_alice', name: 'alice', createdAt: 1, enabled: false },
    ];
    expect(parseMentions('@alice', disabled).ids).toEqual(['ag_alice']);
  });

  // 【補足】検証内容: 中国語のように空白で区切らない文章で、漢字の直後に書かれた @名前 も認識し、
  // 全角読点（，）や後続の漢字で名前を正しく区切ること。
  it('reads a mention written straight after Chinese text', () => {
    const roster: WorkspaceAgent[] = [
      { id: 'ag_move', name: '迁移助手', createdAt: 1 },
      { id: 'ag_alice', name: 'alice', createdAt: 1 },
    ];
    expect(parseMentions('请@迁移助手看一下，再让@alice复核', roster)).toEqual({
      ids: ['ag_move', 'ag_alice'],
      unknown: [],
    });
  });

  // 【補足】検証内容: Java のアノテーション (@Override)、CSS の @media、pytest の @pytest.mark、npm スコープなど
  // 名簿に無い「文章中の @語」は unknown にも入れないこと（unknown があると担当者の自動起動が抑止されるため）。
  it('leaves prose `@words` out of routing', () => {
    // Recorded as unknown, each of these used to suppress the assignee.
    //
    // 日本語
    // 以前は、これらのどの表記も未知のメンションとして記録され、担当者の自動起動を抑止していました。
    const scope = `@${'a'.repeat(60)}/plugin`;
    const text = `add @Override, see @media and @pytest.mark, or ${scope}`;
    expect(parseMentions(text, agents)).toEqual({ ids: [], unknown: [] });
  });

  // 【補足】検証内容: @maría を mar に、@alice２（全角数字付き）を alice に部分一致させないこと。
  // アクセント付きラテン文字や全角文字も「単語の続き」として扱う。
  it('does not read a longer Latin word as a shorter name', () => {
    const roster: WorkspaceAgent[] = [
      { id: 'ag_mar', name: 'mar', createdAt: 1 },
      { id: 'ag_alice', name: 'alice', createdAt: 1 },
    ];
    const parsed = parseMentions('@maría escribió, @alice２ también', roster);
    expect(parsed).toEqual({ ids: [], unknown: ['maría', 'alice２'] });
  });

  // 【補足】検証内容: @alice2 は alice と一致させず unknown とし、mail@alice.dev はメンションとみなさないこと。
  it('does not stretch a name into a longer ASCII word', () => {
    const roster: WorkspaceAgent[] = [
      { id: 'ag_alice', name: 'alice', createdAt: 1 },
    ];
    expect(parseMentions('@alice2 and mail@alice.dev', roster)).toEqual({
      ids: [],
      unknown: ['alice2'],
    });
  });
});
