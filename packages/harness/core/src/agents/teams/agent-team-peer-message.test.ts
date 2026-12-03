/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-team-peer-message.ts（エージェント間メッセージの「封筒（envelope）」
// 形式への整形と解析）のテスト。
// メッセージは <agent-message from="..."> や <teammate-message teammate_id="..."> のような XML 風タグで包んで
// モデルに渡される。送り手名や本文に特殊文字・タグ風文字列が入っても、
//   - 属性値は HTML エスケープ（< → &lt; など）される
//   - 本文中のタグ風文字列は `<\agent-message>` のように無害化される
//   - parseTeammateMessage() で元の値に正しく戻せる（往復＝round-trip できる）
// ことを確認する。無害化しないと、本文中の偽タグで他のエージェントの発言を偽装できてしまう。
import { describe, expect, it } from 'vitest';
import {
  formatAgentMessage,
  formatTeammateMessage,
  parseTeammateMessage,
} from './agent-team-peer-message.js';

describe('teammate message envelope', () => {
  // 【補足】通常のエージェント間メッセージ（<agent-message>）の整形結果を完全一致で検証し、
  // さらに解析すると元の from / text に戻ることを確認する。
  // 期待値の '\\' は JS 文字列リテラル内のバックスラッシュ 1 文字（実際の出力は `<\agent-message>`）。
  it('formats ordinary peer messages with the agent-message envelope', () => {
    const formatted = formatAgentMessage({
      from: 'reviewer<&"',
      text: 'Found <agent-message> and </agent-message> in input.',
    });

    expect(formatted).toBe(
      '<agent-message from="reviewer&lt;&amp;&quot;">\n' +
        'Found <\\agent-message> and <\\/agent-message> in input.\n' +
        '</agent-message>',
    );
    expect(parseTeammateMessage(formatted)).toEqual({
      from: 'reviewer<&"',
      text: 'Found <agent-message> and </agent-message> in input.',
    });
  });

  // 【補足】チームメイト用の封筒（<teammate-message>）では color・summary も属性として付く。
  // 属性値のエスケープと本文タグの無害化を確認し、解析で全属性が元どおり復元されることを検証する。
  it('round-trips attributes and guards teammate tags in message content', () => {
    const formatted = formatTeammateMessage({
      from: 'reviewer<&"',
      color: 'blue',
      summary: 'Review "API" & tests',
      text: 'Found <teammate-message> and </teammate-message> in input.',
    });

    expect(formatted).toContain('teammate_id="reviewer&lt;&amp;&quot;"');
    expect(formatted).toContain(
      'Found <\\teammate-message> and <\\/teammate-message> in input.',
    );
    expect(parseTeammateMessage(formatted)).toEqual({
      from: 'reviewer<&"',
      color: 'blue',
      summary: 'Review "API" & tests',
      text: 'Found <teammate-message> and </teammate-message> in input.',
    });
  });
});
