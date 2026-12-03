/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 圧縮境界（compact boundary）を扱う ./boundary.ts の単体テスト。
// - createCompactBoundaryMessage(): 圧縮した位置を示す system/compact_boundary マーカーを作る
// - findCompressionBoundary(): 履歴から最新のマーカーを探し、それより前（prefixContents）と
//   後ろ（contents＝今後 LLM に送る有効な履歴）に分ける
// CompressionPipeline.compress()（./pipeline.ts）が毎回最初にこの境界探索を行うため、
// ここが誤ると圧縮済みの古い履歴を再び LLM に送ってしまう。
import { describe, expect, it } from 'vitest';
import type { Message, SystemMessage } from '../protocol/transcript/message.js';
import { makeUser, makeAssistant } from './test-helpers.js';
import {
  createCompactBoundaryMessage,
  findCompressionBoundary,
} from './boundary.js';

// 【補足】テスト用に手動圧縮の境界マーカーを 1 つ作るヘルパー。
function boundary(): SystemMessage {
  return createCompactBoundaryMessage({
    trigger: 'manual',
    preTokens: 1234,
  });
}

describe('findCompressionBoundary', () => {
  // 【補足】マーカーが無ければ履歴全体が有効（startIndex: 0, source: 'initial_history'）。
  it('returns initial_history when no boundary marker is present', () => {
    const history: Message[] = [
      makeUser([{ type: 'text' as const, text: 'hello' }]),
      makeAssistant([{ type: 'text' as const, text: 'world' }]),
    ];

    expect(findCompressionBoundary(history)).toEqual({
      startIndex: 0,
      prefixContents: [],
      contents: history,
      source: 'initial_history',
    });
  });

  it('does not treat snapshot-tagged user text as a boundary on its own', () => {
    // Pre-refactor the pipeline anchored to the `<state_snapshot>` tag in a
    // user message; now only the `system/compact_boundary` marker counts.
    // （リファクタリング前のパイプラインは user メッセージ中の `<state_snapshot>` タグを基準点に
    //   していたが、現在は `system/compact_boundary` マーカーだけが境界として扱われる。）
    // 【補足】ユーザーが偶然同じタグを入力しても境界と誤認しないことの確認でもある。
    const history: Message[] = [
      makeUser([
        {
          type: 'text' as const,
          text: '<state_snapshot>compressed</state_snapshot>',
        },
      ]),
      makeUser([{ type: 'text' as const, text: 'tail' }]),
    ];

    expect(findCompressionBoundary(history).source).toBe('initial_history');
  });

  // 【補足】マーカー（index 2）の次（index 3）から有効な履歴が始まり、マーカー自身を含む
  // それ以前は prefixContents に入ること。
  it('anchors on the most recent system/compact_boundary marker', () => {
    const marker = boundary();
    const tailUser = makeUser([{ type: 'text' as const, text: 'tail' }]);
    const tailAssistant = makeAssistant([
      { type: 'text' as const, text: 'reply' },
    ]);
    const history: Message[] = [
      makeUser([{ type: 'text' as const, text: 'old turn' }]),
      makeAssistant([{ type: 'text' as const, text: 'old reply' }]),
      marker,
      tailUser,
      tailAssistant,
    ];

    const result = findCompressionBoundary(history);

    expect(result.source).toBe('compact_boundary');
    expect(result.startIndex).toBe(3);
    expect(result.prefixContents).toEqual(history.slice(0, 3));
    expect(result.contents).toEqual([tailUser, tailAssistant]);
  });

  // 【補足】圧縮を複数回行うとマーカーが複数並ぶ。常に最新のマーカーだけを基準にすること。
  it('uses only the latest boundary when several markers exist', () => {
    const oldMarker = boundary();
    const newMarker = boundary();
    const tailUser = makeUser([{ type: 'text' as const, text: 'after-new' }]);
    const history: Message[] = [
      oldMarker,
      makeUser([{ type: 'text' as const, text: 'between' }]),
      newMarker,
      tailUser,
    ];

    const result = findCompressionBoundary(history);

    expect(result.source).toBe('compact_boundary');
    expect(result.contents).toEqual([tailUser]);
  });

  it('keeps attachment messages in `contents` for cache-aligned compaction', () => {
    const marker = boundary();
    const tailUser = makeUser([{ type: 'text' as const, text: 'tail' }]);
    // Attachments expand into model-visible prompt blocks. Compact forks need
    // them so their request prefix matches the parent request cache prefix.
    // （添付はモデルから見えるプロンプトブロックに展開される。圧縮用のフォーク（fork）リクエストの
    //   先頭部分が親リクエストのキャッシュ済み先頭部分と一致するよう、添付も必要になる。）
    // 【補足】プロンプトキャッシュ（prefix cache）は先頭が完全一致した部分だけ再利用されるため、
    // 添付を落とすとキャッシュが効かず要約リクエストのコストが上がる。
    const attachment: Message = {
      type: 'attachment',
      uuid: 'attach-1',
      timestamp: '2026-04-18T00:00:00Z',
      attachment: { type: 'relevant_memories' },
    };
    const history: Message[] = [marker, attachment, tailUser];

    const result = findCompressionBoundary(history);

    expect(result.contents).toEqual([attachment, tailUser]);
  });

  // 【補足】UI 表示専用の system メッセージ（informational など）はモデルに送らないので、
  // contents から除外されること。
  it('drops non-model-visible system messages from `contents`', () => {
    const marker = boundary();
    const tailUser = makeUser([{ type: 'text' as const, text: 'tail' }]);
    const straySystem: SystemMessage = {
      type: 'system',
      uuid: 'system-1',
      timestamp: '2026-04-18T00:00:00Z',
      subtype: 'informational',
      content: 'local-only status',
      level: 'info',
    };
    const history: Message[] = [marker, straySystem, tailUser];

    const result = findCompressionBoundary(history);

    expect(result.contents).toEqual([tailUser]);
  });
});

describe('createCompactBoundaryMessage', () => {
  // 【補足】作成されたマーカーが type/subtype/level と圧縮メタデータ（トリガー、圧縮前後の
  // トークン数、要約したメッセージ数）を持ち、uuid と timestamp が自動で振られること。
  it('produces a system/compact_boundary marker carrying compactMetadata', () => {
    const marker = createCompactBoundaryMessage({
      trigger: 'auto',
      preTokens: 87654,
      postTokens: 12345,
      messagesSummarized: 42,
    });

    expect(marker.type).toBe('system');
    expect(marker.subtype).toBe('compact_boundary');
    expect(marker.level).toBe('info');
    expect(marker.compactMetadata).toEqual({
      trigger: 'auto',
      preTokens: 87654,
      postTokens: 12345,
      messagesSummarized: 42,
    });
    expect(typeof marker.uuid).toBe('string');
    expect(marker.uuid.length).toBeGreaterThan(0);
    expect(typeof marker.timestamp).toBe('string');
  });
});
