/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { publicActivity } from './public-activity.js';

// 【補足】このファイルの役割: public-activity.ts の publicActivity() のテスト。
// ACP の session/update 通知から、音声モデルやタスク UI に見せてよい情報だけが抽出されること
// （思考内容・生データ・画像・diff などの非公開情報が漏れないこと）と、出力サイズの上限を検証する。

describe('public backend activity', () => {
  // 【補足】種別ごとの変換を確認する:
  // - agent_message_chunk: ANSI エスケープ（\u001b[31m = 赤色）が除去され、jobRef 付きの message になる。
  // - agent_thought_chunk: エージェントの思考（thought）は非公開なので undefined。
  // - plan: "[status] 内容" 形式に整形され、null の要素は無視される。
  // - tool_call_update: タイトル・状態・テキスト内容だけを連結し、rawOutput / 画像 / diff は含めない。
  // 最後に結果全体を JSON 化して 'private' という語が一切含まれないことで、情報漏れがないことを確かめる。
  it('projects public text, plans and tool text without thought or arbitrary payloads', () => {
    expect(
      publicActivity(
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '\u001b[31mHello' },
        },
        'j1',
      ),
    ).toEqual({
      type: 'activity',
      jobRef: 'j1',
      kind: 'message',
      text: 'Hello',
    });
    expect(
      publicActivity({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'private thought' },
      }),
    ).toBeUndefined();
    expect(
      publicActivity({
        sessionUpdate: 'plan',
        entries: [{ content: 'Test', status: 'in_progress' }, null],
      })?.text,
    ).toBe('[in_progress] Test');
    const result = publicActivity({
      sessionUpdate: 'tool_call_update',
      title: 'Tests',
      status: 'completed',
      rawOutput: { secret: 'private raw' },
      content: [
        { type: 'content', content: { type: 'text', text: 'All passed' } },
        { type: 'content', content: { type: 'image', data: 'private binary' } },
        { type: 'diff', path: 'private path', newText: 'private diff' },
      ],
    });
    expect(result?.text).toBe('Tests\n[completed]\nAll passed');
    expect(JSON.stringify(result)).not.toContain('private');
  });

  // 【補足】巨大なテキストは 8192 文字に切り詰められること、また plan の entries が
  // 不正な要素（数値・null・空オブジェクト）だけなら undefined になることを確認する。
  // 信頼できない入れ子構造をそのまま文字列化（serialize）しないことの検証でもある。
  it('bounds every public activity without serializing untrusted nested structures', () => {
    const result = publicActivity({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'x'.repeat(100_000) },
    });
    expect(result?.text.length).toBe(8192);
    expect(
      publicActivity({ sessionUpdate: 'plan', entries: [1, null, {}] }),
    ).toBeUndefined();
  });
});
