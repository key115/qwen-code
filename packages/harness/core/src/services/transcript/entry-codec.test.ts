/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  ActiveLeafEntry,
  Entry,
} from '../../protocol/transcript/entry.js';
import { decodeTranscriptLine, encodeTranscriptEntry } from './entry-codec.js';

// 【補足】このファイルの役割: entry-codec.ts（transcript エントリのエンコード／デコード）の単体テスト。
// encodeTranscriptEntry は 1 エントリを「JSON + 改行（LF）」の UTF-8 バイト列にし、AppendChannel がそのままファイルへ追記する。
// decodeTranscriptLine は 1 行を読み、結果を kind で分類して返す:
//   - 'entry'        : 既知の type で形も正しい（そのまま使える）
//   - 'malformed'    : JSON として壊れている
//   - 'unknown'      : JSON だが未知の type（新しいバージョンが書いたもの。捨てずに保持できるよう区別する）
//   - 'invalid-shape': 既知の type だが必須フィールドの欠落や型違いがある
// TypeScript では実行時に型が消えるため、ファイルから読んだ値は手書きのチェックで形を検証する必要があり、その境界を確認している。
describe('transcript entry codec', () => {
  // 【補足】非 ASCII 文字（中国語）を含めても 1 行の UTF-8 JSONL になり、末尾は LF（0x0a）、
  // 末尾の改行を除いたバイト列をデコードすると元のエントリに戻る（往復＝round-trip）ことを確認する。
  it('encodes one entry as one UTF-8 JSONL record', () => {
    const entry: Entry = {
      type: 'custom-title',
      sessionId: 'session-1',
      customTitle: '中文标题',
    };

    const encoded = encodeTranscriptEntry(entry);

    expect(encoded.bytes.at(-1)).toBe(0x0a);
    expect(encoded.bytes.toString('utf8')).toBe(`${JSON.stringify(entry)}\n`);
    expect(decodeTranscriptLine(encoded.bytes.subarray(0, -1))).toEqual({
      kind: 'entry',
      entry,
    });
  });

  // 【補足】3MiB の巨大な要約でもエンコード／デコードで切り捨てたり拒否したりしないことを確認する。
  it('does not impose a single-entry size limit', () => {
    const entry: Entry = {
      type: 'summary',
      leafUuid: 'leaf-1',
      summary: 'x'.repeat(3 * 1024 * 1024),
    };

    const encoded = encodeTranscriptEntry(entry);
    const decoded = decodeTranscriptLine(encoded.bytes.subarray(0, -1));

    expect(encoded.bytes.length).toBeGreaterThan(2 * 1024 * 1024);
    expect(decoded).toMatchObject({ kind: 'entry', entry });
  });

  // 【補足】MCP（Model Context Protocol）ツールの結果に付く mcpMeta（_meta や structuredContent）が、
  // モデルに見せる content へ混ぜ込まれることなく、別フィールドのまま保存・復元されることを確認する。
  it('round-trips MCP semantic result metadata without projecting it into content', () => {
    const entry: Entry = {
      type: 'user',
      uuid: 'user-mcp-result',
      timestamp: '2026-08-19T12:00:00.000Z',
      parentUuid: null,
      isSidechain: false,
      cwd: '/workspace',
      sessionId: 'session-mcp',
      userType: 'external',
      version: 'test',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu-mcp',
            content: 'model-visible content',
          },
        ],
      },
      toolUseResult: [{ type: 'text', text: 'semantic content' }],
      mcpMeta: {
        _meta: { ui: { resourceUri: 'ui://example/app' } },
        structuredContent: { value: 1 },
      },
    };

    const encoded = encodeTranscriptEntry(entry);

    expect(decodeTranscriptLine(encoded.bytes.subarray(0, -1))).toEqual({
      kind: 'entry',
      entry,
    });
  });

  // 【補足】壊れた JSON・未知の type・既知 type の形不正 の 3 種類を区別して返すことを確認する。
  it('distinguishes malformed, unknown and invalid-shape records', () => {
    expect(decodeTranscriptLine('{')).toMatchObject({ kind: 'malformed' });
    expect(decodeTranscriptLine('{"type":"future-entry","value":1}')).toEqual({
      kind: 'unknown',
      type: 'future-entry',
      value: { type: 'future-entry', value: 1 },
    });
    expect(decodeTranscriptLine('{"type":"custom-title"}')).toEqual({
      kind: 'invalid-shape',
      type: 'custom-title',
      value: { type: 'custom-title' },
    });
  });

  // 【補足】active-leaf（現在の会話の末端を記録するマーカー）の正しい例が 'entry' として読めることを確認する。
  it('round-trips a valid active leaf marker', () => {
    const activeLeaf: ActiveLeafEntry = {
      type: 'active-leaf',
      sessionId: 'session-1',
      leafUuid: 'user-2',
      explicit: false,
      compactBoundaryUuid: 'compact-boundary-1',
      timestamp: 1_754_300_000_000,
    };

    expect(decodeTranscriptLine(JSON.stringify(activeLeaf))).toEqual({
      kind: 'entry',
      entry: activeLeaf,
    });
  });

  it.each([
    {
      name: 'numeric leaf UUID',
      value: {
        type: 'active-leaf',
        sessionId: 'session-1',
        leafUuid: 2,
        explicit: true,
        timestamp: 1,
      },
    },
    {
      name: 'missing explicit flag',
      value: {
        type: 'active-leaf',
        sessionId: 'session-1',
        leafUuid: null,
        timestamp: 1,
      },
    },
    {
      name: 'non-boolean rewound flag',
      value: {
        type: 'active-leaf',
        sessionId: 'session-1',
        leafUuid: null,
        explicit: true,
        rewound: 'yes',
        timestamp: 1,
      },
    },
    {
      name: 'non-numeric timestamp',
      value: {
        type: 'active-leaf',
        sessionId: 'session-1',
        leafUuid: null,
        explicit: true,
        timestamp: 'now',
      },
    },
    {
      name: 'non-string compact boundary UUID',
      value: {
        type: 'active-leaf',
        sessionId: 'session-1',
        leafUuid: 'user-2',
        explicit: false,
        compactBoundaryUuid: 2,
        timestamp: 1,
      },
    },
    {
      name: 'explicit compaction commit',
      value: {
        type: 'active-leaf',
        sessionId: 'session-1',
        leafUuid: 'user-2',
        explicit: true,
        compactBoundaryUuid: 'compact-boundary-1',
        timestamp: 1,
      },
    },
  // 【補足】上の各ケースが active-leaf として不正であることを確認する（$name に各ケースの name が入る）。
  // 最後の 'explicit compaction commit' は、compactBoundaryUuid（圧縮の確定）は explicit: false のときだけ許されるという制約の検証。
  ])('rejects an active leaf marker with $name', ({ value }) => {
    expect(decodeTranscriptLine(JSON.stringify(value))).toEqual({
      kind: 'invalid-shape',
      type: 'active-leaf',
      value,
    });
  });

  // 【補足】compact_boundary の requiresActiveLeafCommit は boolean でなければ形不正になることを確認する。
  it('rejects a compact boundary with a non-boolean commit requirement', () => {
    const value = {
      type: 'system',
      uuid: 'compact-boundary-1',
      timestamp: '2026-08-04T00:00:00.000Z',
      subtype: 'compact_boundary',
      requiresActiveLeafCommit: 'yes',
    };

    expect(decodeTranscriptLine(JSON.stringify(value))).toEqual({
      kind: 'invalid-shape',
      type: 'system',
      value,
    });
  });

  // 【補足】セッションの作業ディレクトリ移動（relocated）と git worktree の状態（worktree-state）エントリを読めること、
  // worktreeCwd が無い古い形式（過去に書かれた履歴）も受け付けることを確認する。
  it('decodes relocation and worktree lifecycle entries', () => {
    const relocated = {
      type: 'relocated',
      sessionId: 'session-1',
      relocatedCwd: '/workspace/worktree',
    };
    const worktreeState = {
      type: 'worktree-state',
      sessionId: 'session-1',
      worktreeSession: {
        originalCwd: '/workspace/project',
        preEnterOriginalCwd: '/workspace/project',
        worktreePath: '/workspace/worktree',
        worktreeCwd: '/workspace/worktree/apps/desktop',
        worktreeName: 'feature',
        worktreeBranch: 'worktree-feature',
        sessionId: 'session-1',
        lifecycle: 'owner',
        enteredExisting: true,
      },
    };

    expect(decodeTranscriptLine(JSON.stringify(relocated))).toEqual({
      kind: 'entry',
      entry: relocated,
    });
    expect(decodeTranscriptLine(JSON.stringify(worktreeState))).toEqual({
      kind: 'entry',
      entry: worktreeState,
    });

    const historicalWorktreeState = {
      ...worktreeState,
      worktreeSession: {
        ...worktreeState.worktreeSession,
        worktreeCwd: undefined,
      },
    };
    delete historicalWorktreeState.worktreeSession.worktreeCwd;

    expect(decodeTranscriptLine(JSON.stringify(historicalWorktreeState))).toEqual(
      {
        kind: 'entry',
        entry: historicalWorktreeState,
      },
    );
  });

  it.each([
    { worktreeCwd: 42 },
    { pendingExit: false },
    { pendingExit: 'true' },
  // 【補足】任意フィールドでも、型が違う（worktreeCwd が数値など）場合や、pendingExit が true 以外の場合は不正とする
  // （実装では pendingExit は「未指定 or true」だけを許可している）。
  ])('rejects invalid optional worktree state fields: %j', (invalidFields) => {
    const entry = {
      type: 'worktree-state',
      sessionId: 'session-1',
      worktreeSession: {
        originalCwd: '/workspace/project',
        worktreePath: '/workspace/worktree',
        ...invalidFields,
        worktreeName: 'feature',
        sessionId: 'session-1',
      },
    };

    expect(decodeTranscriptLine(JSON.stringify(entry))).toEqual({
      kind: 'invalid-shape',
      type: 'worktree-state',
      value: entry,
    });
  });

  it.each([
    { originalCwd: 'relative/project' },
    { worktreePath: 'relative/worktree' },
    { worktreeCwd: 'relative/worktree/app' },
    { pendingOwnerReleasePath: 'relative/previous-worktree' },
  // 【補足】保存されたパスが相対パスだと、読み込み時のカレントディレクトリ次第で別の場所を指してしまい危険なので、
  // 絶対パス以外は不正として拒否することを確認する。
  ])('rejects unsafe persisted worktree paths: %j', (invalidFields) => {
    const entry = {
      type: 'worktree-state',
      sessionId: 'session-1',
      worktreeSession: {
        originalCwd: '/workspace/project',
        worktreePath: '/workspace/worktree',
        worktreeCwd: '/workspace/worktree/app',
        worktreeName: 'feature',
        sessionId: 'session-1',
        ...invalidFields,
      },
    };

    expect(decodeTranscriptLine(JSON.stringify(entry))).toEqual({
      kind: 'invalid-shape',
      type: 'worktree-state',
      value: entry,
    });
  });

  // 【補足】worktree を A から B へ引き継ぐ途中で、前の所有 worktree（A）の解放待ちを示す pendingOwnerReleasePath を読めることを確認する。
  it('decodes a transient previous-owner release marker for a worktree handoff', () => {
    const entry = {
      type: 'worktree-state',
      sessionId: 'session-1',
      worktreeSession: {
        originalCwd: '/workspace/project',
        worktreePath: '/workspace/worktree-b',
        worktreeCwd: '/workspace/worktree-b/apps/desktop',
        worktreeName: 'feature-b',
        sessionId: 'session-1',
        lifecycle: 'owner',
        pendingOwnerReleasePath: '/workspace/worktree-a',
      },
    };

    expect(decodeTranscriptLine(JSON.stringify(entry))).toEqual({
      kind: 'entry',
      entry,
    });
  });

  it.each([
    { name: 'empty', pendingOwnerReleasePath: '' },
    { name: 'non-string', pendingOwnerReleasePath: 42 },
  ])(
    // 【補足】pendingOwnerReleasePath が空文字や文字列以外の場合は不正として拒否する。
    'rejects a worktree handoff marker with a $name previous-owner path',
    ({ pendingOwnerReleasePath }) => {
      const entry = {
        type: 'worktree-state',
        sessionId: 'session-1',
        worktreeSession: {
          originalCwd: '/workspace/project',
          worktreePath: '/workspace/worktree-b',
          worktreeName: 'feature-b',
          sessionId: 'session-1',
          pendingOwnerReleasePath,
        },
      };

      expect(decodeTranscriptLine(JSON.stringify(entry))).toEqual({
        kind: 'invalid-shape',
        type: 'worktree-state',
        value: entry,
      });
    },
  );
});
