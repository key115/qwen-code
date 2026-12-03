/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mcp-generators.ts のユニットテスト。
// MCP（Model Context Protocol）サーバーは接続時に「このサーバーのツールはこう使って」という
// instructions（利用説明）を返すことがある。それをモデルへ mcp_instructions_delta 添付として
// 差分（新規接続 added / 切断 removed）だけで伝える getMcpInstructionsDeltaAttachments() と、
// 告知済み集合をリセットする resetMcpInstructionsDeltaState() を検証する。
// 告知済みのサーバー名は ctx.announcedMcpInstructionServers（Set）に記録され、次回以降の差分計算に使われる。
// 本番では attachments/get-attachments.ts の getAttachments() から毎ターン呼ばれる。
//
import { createToolFileStateCache } from '../../utils/fileStateCache.js';
import { describe, it, expect, beforeEach } from 'vitest';
import {
  getMcpInstructionsDeltaAttachments,
  resetMcpInstructionsDeltaState,
} from './mcp-generators.js';
import type {
  AttachmentToolUseContext,
  AttachmentExternalContext,
} from '../types.js';
import {
  createFileStateCacheWithSizeLimit,
  READ_FILE_STATE_CACHE_SIZE,
} from '../../utils/fileStateCache.js';

// 【補足】ターン間で持ち回る添付コンテキストを、全フィールド初期値で作るヘルパー（テストごとに新品を使う）。
function createCtx(): AttachmentToolUseContext {
  return {
    fileReadState: createToolFileStateCache(),
    readFileState: createFileStateCacheWithSizeLimit(
      READ_FILE_STATE_CACHE_SIZE,
    ),
    cwd: '/project',
    loadedNestedMemoryPaths: new Set(),
    sentSkillNames: new Map(),
    pendingHookOutputs: [],
    pendingHookAttachments: [],
    postCompactCandidates: null,
    announcedMcpInstructionServers: new Set(),
    announcedLazyMcpTools: new Set(),
    announcedAgentTypes: new Set(),
    seenSessionStartHookOutputs: new Set(),
  };
}

// 【補足】MCP クライアント管理（mcpClientManager）を模したスタブ。接続中サーバーの名前と instructions の配列を返すだけ。
function createExternalContext(
  servers: Array<{ serverName: string; instructions: string | undefined }>,
): AttachmentExternalContext {
  return {
    mcpClientManager: {
      getConnectedServerInstructions: () => servers,
    },
  };
}

describe('getMcpInstructionsDeltaAttachments', () => {
  let ctx: AttachmentToolUseContext;

  beforeEach(() => {
    ctx = createCtx();
  });

  // 【補足】外部コンテキストや MCP 管理が無い環境（MCP 未設定）では何もせず空配列を返すこと。
  it('returns [] when no externalContext is provided', () => {
    const result = getMcpInstructionsDeltaAttachments(ctx);
    expect(result).toEqual([]);
  });

  it('returns [] when mcpClientManager is not in externalContext', () => {
    const result = getMcpInstructionsDeltaAttachments(ctx, {});
    expect(result).toEqual([]);
  });

  // 【補足】instructions を持たないサーバーは告知対象外。
  it('returns [] when no servers have instructions', () => {
    const ext = createExternalContext([
      { serverName: 'server-a', instructions: undefined },
    ]);
    const result = getMcpInstructionsDeltaAttachments(ctx, ext);
    expect(result).toEqual([]);
  });

  // 【補足】初回は全サーバーを added として 1 件の添付にまとめ、各ブロックは「## サーバー名\n説明」の形になる。
  it('emits added servers with instructions on first call', () => {
    const ext = createExternalContext([
      { serverName: 'server-a', instructions: 'Use tools X and Y' },
      { serverName: 'server-b', instructions: 'Always call Z first' },
    ]);

    const result = getMcpInstructionsDeltaAttachments(ctx, ext);

    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('mcp_instructions_delta');
    expect(result[0].addedNames).toEqual(['server-a', 'server-b']);
    expect(result[0].addedBlocks).toEqual([
      '## server-a\nUse tools X and Y',
      '## server-b\nAlways call Z first',
    ]);
    expect(result[0].removedNames).toEqual([]);
  });

  // 【補足】出力した後、告知済み集合にサーバー名が記録されること（次回の差分計算の基準）。
  it('updates announced set after emitting delta', () => {
    const ext = createExternalContext([
      { serverName: 'server-a', instructions: 'Use tools X and Y' },
    ]);

    getMcpInstructionsDeltaAttachments(ctx, ext);

    expect(ctx.announcedMcpInstructionServers.has('server-a')).toBe(true);
  });

  // 【補足】同じ構成のまま 2 回目を呼んでも変化が無いので何も出さない（毎ターン同じ説明を繰り返さない）。
  it('returns [] on second call with same servers', () => {
    const ext = createExternalContext([
      { serverName: 'server-a', instructions: 'Use tools X and Y' },
    ]);

    getMcpInstructionsDeltaAttachments(ctx, ext);
    const result = getMcpInstructionsDeltaAttachments(ctx, ext);

    expect(result).toEqual([]);
  });

  // 【補足】後から接続したサーバーだけが added に入ること。
  it('emits only newly connected servers on subsequent calls', () => {
    const ext1 = createExternalContext([
      { serverName: 'server-a', instructions: 'Instruction A' },
    ]);
    getMcpInstructionsDeltaAttachments(ctx, ext1);

    const ext2 = createExternalContext([
      { serverName: 'server-a', instructions: 'Instruction A' },
      { serverName: 'server-b', instructions: 'Instruction B' },
    ]);
    const result = getMcpInstructionsDeltaAttachments(ctx, ext2);

    expect(result).toHaveLength(1);
    expect(result[0].addedNames).toEqual(['server-b']);
    expect(result[0].addedBlocks).toEqual(['## server-b\nInstruction B']);
    expect(result[0].removedNames).toEqual([]);
  });

  // 【補足】告知済みサーバーが切断されたら removedNames で知らせ、モデルが使えないツールの説明を当てにしないようにする。
  it('emits removed servers when previously announced servers disconnect', () => {
    const ext1 = createExternalContext([
      { serverName: 'server-a', instructions: 'Instruction A' },
      { serverName: 'server-b', instructions: 'Instruction B' },
    ]);
    getMcpInstructionsDeltaAttachments(ctx, ext1);

    // server-b disconnected
    // server-b が切断された
    const ext2 = createExternalContext([
      { serverName: 'server-a', instructions: 'Instruction A' },
    ]);
    const result = getMcpInstructionsDeltaAttachments(ctx, ext2);

    expect(result).toHaveLength(1);
    expect(result[0].addedNames).toEqual([]);
    expect(result[0].addedBlocks).toEqual([]);
    expect(result[0].removedNames).toEqual(['server-b']);
  });

  // 【補足】追加と削除が同時に起きた場合も 1 件の添付にまとめて出すこと。
  it('emits both added and removed in the same delta', () => {
    const ext1 = createExternalContext([
      { serverName: 'server-a', instructions: 'Instruction A' },
    ]);
    getMcpInstructionsDeltaAttachments(ctx, ext1);

    // server-a disconnected, server-b connected
    // server-a が切断され、server-b が接続された
    const ext2 = createExternalContext([
      { serverName: 'server-b', instructions: 'Instruction B' },
    ]);
    const result = getMcpInstructionsDeltaAttachments(ctx, ext2);

    expect(result).toHaveLength(1);
    expect(result[0].addedNames).toEqual(['server-b']);
    expect(result[0].removedNames).toEqual(['server-a']);
  });

  // 【補足】切断されたサーバーが告知済み集合から外れること（再接続時に改めて告知できるようにするため）。
  it('removes disconnected server from announced set', () => {
    const ext1 = createExternalContext([
      { serverName: 'server-a', instructions: 'Instruction A' },
    ]);
    getMcpInstructionsDeltaAttachments(ctx, ext1);

    // server-a disconnects
    // server-a が切断する
    const ext2 = createExternalContext([]);
    getMcpInstructionsDeltaAttachments(ctx, ext2);

    expect(ctx.announcedMcpInstructionServers.has('server-a')).toBe(false);
  });

  // 【補足】instructions の無いサーバーは告知も記録もされないこと。
  it('does not announce servers without instructions', () => {
    const ext = createExternalContext([
      { serverName: 'server-a', instructions: 'Has instructions' },
      { serverName: 'server-b', instructions: undefined },
    ]);

    const result = getMcpInstructionsDeltaAttachments(ctx, ext);

    expect(result).toHaveLength(1);
    expect(result[0].addedNames).toEqual(['server-a']);
    expect(ctx.announcedMcpInstructionServers.has('server-b')).toBe(false);
  });

  // 【補足】一度も告知していないサーバーの切断は removed として報告しないこと。
  it('does not mark removal for servers that had no instructions', () => {
    // server-a without instructions connects then disconnects
    // instructions の無い server-a が接続してから切断する
    const ext1 = createExternalContext([
      { serverName: 'server-a', instructions: undefined },
    ]);
    getMcpInstructionsDeltaAttachments(ctx, ext1);

    const ext2 = createExternalContext([]);
    const result = getMcpInstructionsDeltaAttachments(ctx, ext2);

    // No delta because server-a was never announced
    // server-a は一度も告知されていないので差分は無い
    expect(result).toEqual([]);
  });

  // 【補足】名前順にソートして出力する（決定的な順序）。順序が毎回変わるとプロンプトの内容が変わり、
  // プロンプトキャッシュが効きにくくなる・テストが不安定になるため。
  it('sorts added names deterministically', () => {
    const ext = createExternalContext([
      { serverName: 'charlie', instructions: 'C' },
      { serverName: 'alpha', instructions: 'A' },
      { serverName: 'bravo', instructions: 'B' },
    ]);

    const result = getMcpInstructionsDeltaAttachments(ctx, ext);

    expect(result[0].addedNames).toEqual(['alpha', 'bravo', 'charlie']);
    // blocks should be sorted consistently with names
    // ブロックも名前と同じ順序に並ぶべき
    expect(result[0].addedBlocks).toEqual([
      '## alpha\nA',
      '## bravo\nB',
      '## charlie\nC',
    ]);
  });

  // 【補足】削除側の名前も同様にソートされること。
  it('sorts removed names deterministically', () => {
    const ext1 = createExternalContext([
      { serverName: 'charlie', instructions: 'C' },
      { serverName: 'alpha', instructions: 'A' },
    ]);
    getMcpInstructionsDeltaAttachments(ctx, ext1);

    const ext2 = createExternalContext([]);
    const result = getMcpInstructionsDeltaAttachments(ctx, ext2);

    expect(result[0].removedNames).toEqual(['alpha', 'charlie']);
  });
});

// 【補足】resetMcpInstructionsDeltaState() は、圧縮（compaction）で過去の告知が履歴から消えた後などに呼ばれ、
// 告知済み集合を空にして次回すべてを再告知させる。
describe('resetMcpInstructionsDeltaState', () => {
  it('clears the announced set', () => {
    const ctx = createCtx();
    ctx.announcedMcpInstructionServers.add('server-a');
    ctx.announcedMcpInstructionServers.add('server-b');

    resetMcpInstructionsDeltaState(ctx);

    expect(ctx.announcedMcpInstructionServers.size).toBe(0);
  });

  it('causes full re-announcement on next delta call', () => {
    const ctx = createCtx();
    const ext = createExternalContext([
      { serverName: 'server-a', instructions: 'Instruction A' },
    ]);

    // First announcement
    // 初回の告知
    getMcpInstructionsDeltaAttachments(ctx, ext);
    expect(getMcpInstructionsDeltaAttachments(ctx, ext)).toEqual([]);

    // Reset (simulating compaction)
    // リセット（圧縮を想定）
    resetMcpInstructionsDeltaState(ctx);

    // Should re-announce
    // 再告知されるはず
    const result = getMcpInstructionsDeltaAttachments(ctx, ext);
    expect(result).toHaveLength(1);
    expect(result[0].addedNames).toEqual(['server-a']);
  });
});
