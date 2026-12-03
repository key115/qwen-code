/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-generators.ts のユニットテスト。
// - getAgentListingDeltaAttachments(): 「利用可能なサブエージェント種別（Agent ツールの type）」の一覧を
//   モデルへ差分（delta）で知らせる agent_listing_delta 添付を正しく作るか。
// - processAgentMentions(): ユーザー入力中の `@Explore` のようなメンションを agent_mention 添付に変換するか。
// 検証の軸は (1) Agent ツールの有効/無効、(2) ポリシーで絞り込まれた一覧の優先、
// (3) 告知済み集合 ctx.announcedAgentTypes による差分管理 の 3 点。
// 本番では attachments/get-attachments.ts の getAttachments() から毎ターン呼ばれる。
//
import { describe, expect, it, vi } from 'vitest';
import {
  getAgentListingDeltaAttachments,
  processAgentMentions,
} from './agent-generators.js';
import type {
  AttachmentToolUseContext,
  AttachmentExternalContext,
} from '../types.js';

// 【補足】ジェネレーターに渡すターン間の可変状態（AttachmentToolUseContext）の最小ダミー。
// 本テストで実際に使うのは announcedAgentTypes（告知済みのエージェント種別の集合）だけで、
// 他のフィールドは型を満たすための初期値。`as any` で型チェックを外しているのは、
// 全フィールドを揃えると冗長になるためのテスト都合（Java でいう部分モック的な扱い）。
function makeCtx(): AttachmentToolUseContext {
  return {
    isMainAgent: true,
    cwd: '/test',
    isFirstTurnSeedDone: false,
    loadedNestedMemoryPaths: new Set(),
    sentSkillNames: new Map(),
    pendingHookOutputs: [],
    pendingHookAttachments: [],
    postCompactCandidates: null,
    announcedMcpInstructionServers: new Set(),
    announcedLazyMcpTools: new Set(),
    announcedAgentTypes: new Set(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

// 【補足】外部依存（ツールレジストリ・エージェントレジストリ）を差し替えるための読み取り専用コンテキストを作る。
// listing: エージェントレジストリが返す「生の」定義一覧。
// isAgentToolEnabled: Agent ツール自体が有効か（無効なら一覧を出す意味がない）。
// getTool は未定義なので、テストによっては後から externalContext.toolRegistry!.getTool を代入して
// 「具体的な AgentTool インスタンス」を模倣する（`!` は non-null アサーション）。
function makeExternalContext(
  listing: Array<{ name: string; description: string }>,
  isAgentToolEnabled: boolean,
): AttachmentExternalContext {
  return {
    toolRegistry: {
      hasToolEnabled: () => isAgentToolEnabled,
    },
    agentRegistry: {
      getAgentListing: () => listing,
    },
  };
}

describe('getAgentListingDeltaAttachments', () => {
  // 【補足】Agent ツールが使えない状態でエージェント一覧を見せるとモデルが呼べないツールを呼ぼうとするため、
  // 何も出さず、告知済み集合も変化しないことを確認する。
  it('returns no listing when the Agent tool is disabled', () => {
    const ctx = makeCtx();

    const attachments = getAgentListingDeltaAttachments(
      ctx,
      makeExternalContext(
        [{ name: 'Explore', description: 'Explore the codebase' }],
        false,
      ),
    );

    expect(attachments).toEqual([]);
    expect(ctx.announcedAgentTypes.size).toBe(0);
  });

  // 【補足】登録エージェントが 0 件なら空の一覧を告知しない（無意味なトークン消費を避ける）ことを確認。
  it('returns no listing when no agent types are registered', () => {
    const ctx = makeCtx();

    const attachments = getAgentListingDeltaAttachments(
      ctx,
      makeExternalContext([], true),
    );

    expect(attachments).toEqual([]);
    expect(ctx.announcedAgentTypes.size).toBe(0);
  });

  // 【補足】初回告知の形を固定するテスト。isInitial=true のときは並列実行の注意書き
  // （showConcurrencyNote）も付き、告知した種別が ctx.announcedAgentTypes に記録される。
  // 2 回目以降はこの集合との差分だけが送られる。
  it('emits the initial listing when the Agent tool is enabled', () => {
    const ctx = makeCtx();

    const attachments = getAgentListingDeltaAttachments(
      ctx,
      makeExternalContext(
        [{ name: 'Explore', description: 'Explore the codebase' }],
        true,
      ),
    );

    expect(attachments).toEqual([
      {
        type: 'agent_listing_delta',
        addedTypes: ['Explore'],
        addedLines: ['- Explore: Explore the codebase'],
        removedTypes: [],
        isInitial: true,
        showConcurrencyNote: true,
      },
    ]);
    expect([...ctx.announcedAgentTypes]).toEqual(['Explore']);
  });

  // 【補足】AgentTool インスタンスが getAvailableAgentListing()（権限ポリシー適用済みの一覧）を持つ場合、
  // 生の定義一覧（Explore と Plan）ではなくそちら（Plan のみ）が使われることを確認する。
  // ポリシーで禁止されたエージェントをモデルに見せないためのセキュリティ上重要な挙動。
  it('uses the concrete AgentTool policy-filtered listing when available', () => {
    const ctx = makeCtx();
    const externalContext = makeExternalContext(
      [
        { name: 'Explore', description: 'Explore the codebase' },
        { name: 'Plan', description: 'Plan a change' },
      ],
      true,
    );
    externalContext.toolRegistry!.getTool = () => ({
      getAvailableAgentListing: () => [
        { name: 'Plan', description: 'Plan a change' },
      ],
      isAgentTypeAvailable: (name: string) => name === 'Plan',
    });

    const attachments = getAgentListingDeltaAttachments(ctx, externalContext);

    expect(attachments[0]).toMatchObject({
      addedTypes: ['Plan'],
      addedLines: ['- Plan: Plan a change'],
    });
    expect([...ctx.announcedAgentTypes]).toEqual(['Plan']);
  });

  // 【補足】使用中のモデル（effectiveModel）に応じて説明文が変わる（Full/Lean 版）ため、
  // モデル名が getAvailableAgentListing() に引き渡されているかをモック関数 vi.fn() の呼び出し引数で検証する。
  it('passes the effective model to the concrete Agent listing', () => {
    const ctx = makeCtx();
    const externalContext = makeExternalContext([], true);
    externalContext.effectiveModel = 'lean-model';
    const getAvailableAgentListing = vi.fn(() => [
      { name: 'Explore', description: 'Lean Explore description' },
    ]);
    externalContext.toolRegistry!.getTool = () => ({
      getAvailableAgentListing,
      isAgentTypeAvailable: () => true,
    });

    const attachments = getAgentListingDeltaAttachments(ctx, externalContext);

    expect(getAvailableAgentListing).toHaveBeenCalledWith('lean-model');
    expect(attachments[0]?.addedLines).toEqual([
      '- Explore: Lean Explore description',
    ]);
  });

  // 【補足】名前が同じでも説明文が変わった（例: モデル切替で Full → Lean）場合は、
  // 古い説明をモデルが覚えたままにならないよう、初回告知と同じ形で再告知されることを確認する。
  // 1 回目の呼び出しで告知済みにしてから description 変数を書き換え、2 回目の結果を見る。
  it('re-announces an Agent type when its Full/Lean description changes', () => {
    const ctx = makeCtx();
    let description = 'Full Explore description';
    const externalContext = makeExternalContext([], true);
    externalContext.toolRegistry!.getTool = () => ({
      getAvailableAgentListing: () => [{ name: 'Explore', description }],
      isAgentTypeAvailable: () => true,
    });
    getAgentListingDeltaAttachments(ctx, externalContext);

    description = 'Lean Explore description';
    const attachments = getAgentListingDeltaAttachments(ctx, externalContext);

    expect(attachments).toEqual([
      {
        type: 'agent_listing_delta',
        addedTypes: ['Explore'],
        addedLines: ['- Explore: Lean Explore description'],
        removedTypes: [],
        isInitial: true,
        showConcurrencyNote: true,
      },
    ]);
  });

  // 【補足】AgentTool インスタンスが取得できない（getTool が undefined を返す）とき、
  // ポリシー未適用の生の一覧へフォールバックすると禁止エージェントが漏れるため、何も出さないのが正しい。
  it('does not fall back to raw definitions when concrete Agent lookup fails', () => {
    const ctx = makeCtx();
    const externalContext = makeExternalContext(
      [{ name: 'Explore', description: 'Explore the codebase' }],
      true,
    );
    externalContext.toolRegistry!.getTool = () => undefined;

    expect(getAgentListingDeltaAttachments(ctx, externalContext)).toEqual([]);
    expect(ctx.announcedAgentTypes.size).toBe(0);
  });

  // 【補足】`@Explore` と `@Plan` の両方が書かれていても、ポリシー上見えている Plan だけが
  // agent_mention になることを確認する（禁止された種別へのメンションは無視）。
  it('resolves @mentions only against policy-visible agent types', () => {
    const externalContext = makeExternalContext(
      [
        { name: 'Explore', description: 'Explore the codebase' },
        { name: 'Plan', description: 'Plan a change' },
      ],
      true,
    );
    externalContext.toolRegistry!.getTool = () => ({
      getAvailableAgentListing: () => [
        { name: 'Plan', description: 'Plan a change' },
      ],
      isAgentTypeAvailable: (name: string) => name === 'Plan',
    });

    expect(
      processAgentMentions('compare @Explore with @Plan', externalContext),
    ).toEqual([{ type: 'agent_mention', agentType: 'Plan' }]);
  });

  // 【補足】一度告知した後に Agent ツールが無効になったケース。モデルが古い一覧を信じて呼び出さないよう、
  // removedTypes で「撤回」を通知し、告知済み集合も空に戻ることを確認する。
  it('retracts announced types when the Agent tool becomes unavailable', () => {
    const ctx = makeCtx();
    getAgentListingDeltaAttachments(
      ctx,
      makeExternalContext(
        [{ name: 'Explore', description: 'Explore the codebase' }],
        true,
      ),
    );

    const attachments = getAgentListingDeltaAttachments(
      ctx,
      makeExternalContext(
        [{ name: 'Explore', description: 'Explore the codebase' }],
        false,
      ),
    );

    expect(attachments).toEqual([
      {
        type: 'agent_listing_delta',
        addedTypes: [],
        addedLines: [],
        removedTypes: ['Explore'],
        isInitial: false,
        showConcurrencyNote: false,
      },
    ]);
    expect(ctx.announcedAgentTypes.size).toBe(0);
  });
});
