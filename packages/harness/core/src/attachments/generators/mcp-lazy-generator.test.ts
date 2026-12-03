/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mcp-lazy-generator.ts のユニットテスト。
// MCP ツールの「遅延読み込み（lazy）」モードでは、全ツール定義を毎回送る代わりにツール名の一覧（カタログ）だけを
// mcp_lazy_tools_delta 添付で知らせ、詳細はメタツール（mcp_list / mcp_get / mcp_call、CodeMode なら searchTools 等）で
// 取りに行かせる。初回はフルカタログ（isInitial=true）、以降は追加/削除の差分だけを送ること、
// 差分の方が長くなる場合はフルカタログに戻すこと、リセット後に再送することを検証する。
// 告知済みツール名は ctx.announcedLazyMcpTools（Set）に記録される。
//
import { describe, expect, it } from 'vitest';
import {
  getLazyMcpReminderAttachments,
  resetLazyMcpReminderState,
} from './mcp-lazy-generator.js';
import { createAttachmentContext } from '../get-attachments.js';
import type { AttachmentExternalContext } from '../types.js';
import type { LazyMcpServerSnapshot } from '../../tools/mcp-lazy/tool-list-text.js';

// 【補足】遅延モード用の MCP 管理スタブを作る。
// getSnapshot: 現在接続中のサーバーとツール名の一覧を返す関数（null なら遅延モード無効）。
// declaredNames: 遅延ではなく通常のツール定義として直接宣言済みのツール名（「ツール一覧へ移った」判定に使う）。
function external(
  getSnapshot: () => LazyMcpServerSnapshot[] | null,
  declaredNames: readonly string[] = [],
): AttachmentExternalContext {
  return {
    mcpClientManager: {
      getConnectedServerInstructions: () => [],
      getLazyMcpServerSnapshot: getSnapshot,
      getDeclaredMcpToolNames: () => declaredNames,
    },
  };
}

// 【補足】サーバー名とツール名から、実際の命名規則 `mcp__<サーバー>__<ツール>` のスナップショットを作る。
function server(name: string, tools: string[]): LazyMcpServerSnapshot {
  return {
    serverName: name,
    toolNames: tools.map((tool) => `mcp__${name}__${tool}`),
  };
}

describe('getLazyMcpReminderAttachments', () => {
  // 【補足】ツール発見方式（CodeMode のオン/オフ）に応じて、カタログと差分の両方の案内文が切り替わることを確認する。
  // CodeMode オンなら searchTools / tools[name](args) を案内し、mcp_list 等のメタツール名を一切出さない。
  // オフなら mcp_list / mcp_call を案内する。同じカタログで 2 回目は空、ツール追加で差分が出ることも併せて見る。
  it.each([true, false])(
    'uses the agent registry discovery mode for both catalogs and deltas (CodeMode=%s)',
    (codeMode) => {
      const ctx = createAttachmentContext('/test', 's');
      let snapshot = [server('a', ['x'])];
      const ext = external(() => snapshot);
      ext.toolRegistry = {
        hasToolEnabled: () => true,
        getCodeModeExposure: () => (codeMode ? 'on' : undefined),
      };

      const [catalog] = getLazyMcpReminderAttachments(ctx, ext);
      expect(catalog.isInitial).toBe(true);
      expect(catalog.content).toContain(codeMode ? 'searchTools' : 'mcp_list');
      expect(getLazyMcpReminderAttachments(ctx, ext)).toEqual([]);

      snapshot = [server('a', ['x', 'y'])];
      const [delta] = getLazyMcpReminderAttachments(ctx, ext);
      expect(delta.isInitial).toBe(false);
      expect(delta.addedNames).toEqual(['mcp__a__y']);
      expect(delta.content).toContain(codeMode ? 'tools[name](args)' : 'mcp_call');
      if (codeMode) {
        expect(catalog.content).not.toMatch(/mcp_list|mcp_get|mcp_call/);
        expect(delta.content).not.toMatch(/mcp_list|mcp_get|mcp_call/);
      }
    },
  );

  // 【補足】MCP 管理が無い、またはスナップショットが null（遅延モード無効）なら何も出さず、状態も変えないこと。
  it('stays silent without a manager or when lazy mode is off', () => {
    const ctx = createAttachmentContext('/test', 's');
    expect(getLazyMcpReminderAttachments(ctx, {})).toEqual([]);
    expect(getLazyMcpReminderAttachments(ctx, external(() => null))).toEqual(
      [],
    );
    expect(ctx.announcedLazyMcpTools.size).toBe(0);
  });

  // 【補足】初回はフルカタログ（'## MCP servers' 見出し付き）を <system-reminder> で包んで 1 回だけ送り、
  // カタログが変わらない限り以後は何も送らないこと。告知済み集合が送った名前と一致することも確認する。
  it('sends the full catalog once, then nothing while the catalog is unchanged', () => {
    const ctx = createAttachmentContext('/test', 's');
    const ext = external(() => [server('a', ['x', 'y']), server('b', ['z'])]);

    const [first] = getLazyMcpReminderAttachments(ctx, ext);
    expect(first.type).toBe('mcp_lazy_tools_delta');
    expect(first.isInitial).toBe(true);
    expect(first.addedNames).toEqual(['mcp__a__x', 'mcp__a__y', 'mcp__b__z']);
    expect(first.content).toContain('## MCP servers');
    expect(JSON.stringify(first.toUserMessages())).toContain(
      '<system-reminder>',
    );
    expect([...ctx.announcedLazyMcpTools].sort()).toEqual(first.addedNames);

    expect(getLazyMcpReminderAttachments(ctx, ext)).toEqual([]);
    expect(getLazyMcpReminderAttachments(ctx, ext)).toEqual([]);
  });

  // 【補足】サーバーが消えたツールのうち、通常のツール一覧へ移った（直接宣言された）もの（mcp__a__x）は
  // 「直接呼んでよい」、本当に消えたもの（mcp__b__z）は「呼ぶな」と区別して伝えること。
  // 区別しないと、モデルが使えるツールまで使わなくなったり、消えたツールを呼んだりする。
  it('tells tools that moved to the tool list apart from removed ones', () => {
    const ctx = createAttachmentContext('/test', 's');
    let snapshot = [server('a', ['x']), server('b', ['z'])];
    const ext = external(() => snapshot, ['mcp__a__x']);
    getLazyMcpReminderAttachments(ctx, ext);

    snapshot = [];
    const [delta] = getLazyMcpReminderAttachments(ctx, ext);
    expect(delta.isInitial).toBe(false);
    expect(delta.removedNames).toEqual(['mcp__a__x', 'mcp__b__z']);
    expect(delta.content).toContain('call these directly\n- `mcp__a__*`');
    expect(delta.content).toContain('do not call these\n- `mcp__b__*`');
    expect(ctx.announcedLazyMcpTools.size).toBe(0);
  });

  // 【補足】2 回目以降は追加（mcp__a__w）と削除（mcp__b__*）だけを 'MCP tool catalog update' として送り、
  // フルカタログの見出しは含めないこと。告知済み集合も最新の構成に更新される。
  it('announces only the added and removed tools afterwards', () => {
    const ctx = createAttachmentContext('/test', 's');
    let snapshot = [server('a', ['x']), server('b', ['z'])];
    const ext = external(() => snapshot);
    getLazyMcpReminderAttachments(ctx, ext);

    snapshot = [server('a', ['x', 'w'])];
    const [delta] = getLazyMcpReminderAttachments(ctx, ext);
    expect(delta.isInitial).toBe(false);
    expect(delta.addedNames).toEqual(['mcp__a__w']);
    expect(delta.removedNames).toEqual(['mcp__b__z']);
    expect(delta.content).toContain('MCP tool catalog update');
    expect(delta.content).toContain('mcp__a__w');
    expect(delta.content).toContain('`mcp__b__*`');
    expect(delta.content).not.toContain('## MCP servers');
    expect([...ctx.announcedLazyMcpTools].sort()).toEqual([
      'mcp__a__w',
      'mcp__a__x',
    ]);
  });

  // 【補足】全サーバーが消えたらすべて撤回し「現在接続中の MCP サーバーは無い」と伝え、その後は何も出さないこと。
  it('retracts every tool when all servers disappear', () => {
    const ctx = createAttachmentContext('/test', 's');
    let snapshot = [server('code', ['x'])];
    const ext = external(() => snapshot);
    getLazyMcpReminderAttachments(ctx, ext);

    snapshot = [];
    const [delta] = getLazyMcpReminderAttachments(ctx, ext);
    expect(delta.isInitial).toBe(false);
    expect(delta.removedNames).toEqual(['mcp__code__x']);
    expect(delta.content).toContain('No MCP servers are connected right now');
    expect(ctx.announcedLazyMcpTools.size).toBe(0);
    expect(getLazyMcpReminderAttachments(ctx, ext)).toEqual([]);
  });

  // 【補足】削除済みツールが 200 個あるなど、差分の方がフルカタログより長くなる場合は
  // トークン節約のためフルカタログ（isInitial=true）を送り直し、告知済み集合も現状で置き換えること。
  it('falls back to the full catalog when the delta would be longer', () => {
    const ctx = createAttachmentContext('/test', 's');
    for (let i = 0; i < 200; i++)
      ctx.announcedLazyMcpTools.add(`mcp__a__retired_operation_${i}`);
    const [attachment] = getLazyMcpReminderAttachments(
      ctx,
      external(() => [server('a', ['x'])]),
    );
    expect(attachment.isInitial).toBe(true);
    expect(attachment.addedNames).toEqual(['mcp__a__x']);
    expect(attachment.removedNames).toEqual([]);
    expect([...ctx.announcedLazyMcpTools]).toEqual(['mcp__a__x']);
  });

  // 【補足】resetLazyMcpReminderState()（圧縮後に post-compact-finalize.ts から呼ばれる）で集合を空にすると、
  // 次回フルカタログを再送すること。未使用のコンテキストに対して呼んでも例外にならないことも確認する。
  it('re-sends the full catalog after the announced set is reset', () => {
    const ctx = createAttachmentContext('/test', 's');
    const ext = external(() => [server('a', ['x'])]);
    getLazyMcpReminderAttachments(ctx, ext);

    resetLazyMcpReminderState(ctx);
    expect(ctx.announcedLazyMcpTools.size).toBe(0);
    const [again] = getLazyMcpReminderAttachments(ctx, ext);
    expect(again.isInitial).toBe(true);
    expect(() =>
      resetLazyMcpReminderState(createAttachmentContext('/t', 's')),
    ).not.toThrow();
  });
});
