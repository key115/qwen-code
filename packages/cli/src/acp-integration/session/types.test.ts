/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./types.ts の deriveSubagentIdentity() / ROOT_AGENT_IDENTITY の単体テスト。
// サブエージェントの識別子（agentName: '/root/<種別>/...' 形式のパス、depth: 入れ子の深さ、kind）を
// ライブ送信時と履歴再生時で一致させることが目的。一致しないと、再読み込みの前後で
// 同じ実行が別々のエージェントとして表示されてしまう。
import { describe, expect, it } from 'vitest';
import { DEFAULT_BUILTIN_SUBAGENT_TYPE } from '@qwen-code/qwen-code-core/subagents/builtin-agents.js';
import { ROOT_AGENT_IDENTITY, deriveSubagentIdentity } from './types.js';

describe('deriveSubagentIdentity', () => {
  // Core resolves an omitted `subagent_type` to DEFAULT_BUILTIN_SUBAGENT_TYPE
  // and persists that canonical name, which replay rebuilds as
  // `/root/${subagentName}`. The live wire has to mint the same path, or one
  // run reads as two different agents before and after a reload.
  //
  // 日本語
  // core は省略された `subagent_type` を DEFAULT_BUILTIN_SUBAGENT_TYPE に解決し、その正規名を永続化する。
  // 履歴再生はそれを `/root/${subagentName}` として再構築する。ライブ送信側も同じパスを生成しなければ、
  // 1 回の実行が再読み込みの前後で 2 つの異なるエージェントに見えてしまう。
  // 【補足】it.each は同じテストを複数の入力（空文字と空白のみ）で繰り返す vitest の機能。%p は値の表示用。
  it.each(['', '   '])(
    'degrades an absent subagent_type %p to the name replay rebuilds',
    (requested) => {
      expect(deriveSubagentIdentity(requested)).toEqual({
        agentName: `/root/${DEFAULT_BUILTIN_SUBAGENT_TYPE}`,
        depth: 1,
        kind: 'subagent',
      });
      expect(deriveSubagentIdentity(requested).agentName).toBe(
        '/root/general-purpose',
      );
    },
  );

  // 【補足】名前付きの種別（'Explore'）はそのままパスに使う。
  it('passes a named type through verbatim', () => {
    expect(deriveSubagentIdentity('Explore')).toEqual({
      agentName: '/root/Explore',
      depth: 1,
      kind: 'subagent',
    });
  });

  // 【補足】親を渡すと、セッションのルートではなく起動元エージェントの下にネストし depth が 1 増える。
  // ルート自身は '/root'・depth 0・kind 'root'。
  it('nests under the spawning agent rather than the session root', () => {
    const parent = deriveSubagentIdentity('Explore');
    expect(deriveSubagentIdentity('code-reviewer', parent)).toEqual({
      agentName: '/root/Explore/code-reviewer',
      depth: 2,
      kind: 'subagent',
    });
    expect(ROOT_AGENT_IDENTITY).toEqual({
      agentName: '/root',
      depth: 0,
      kind: 'root',
    });
  });
});
