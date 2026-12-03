/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 添付（attachment）の「部分配信時のロールバック」を検証するテスト。
// 背景: 添付ジェネレーター（スキル一覧・遅延読み込み MCP ツール一覧・エージェント一覧など）は、
// 添付を作った時点で「もう告知した」という状態（ctx の sentSkillNames / announcedLazyMcpTools など）を進める。
// しかし添付のバッチは途中で止まり、一部しかモデルへ届かない（配信されない）ことがある。
// transcript-state.ts の snapshotAttachmentDeltaState() は生成前の状態を保存し、返す復元関数 restore(delivered) で
//   1. いったん状態を生成前に巻き戻し
//   2. 実際に配信された添付の分だけ状態を再適用する
// これにより「配信されなかった告知は次回やり直し、配信済みのものは二度送らない」を実現する。
// pendingPostCompactDeltaAttachments は、会話の圧縮（compact）後に送るため保留している差分添付のキュー。
import { describe, expect, it } from 'vitest';
import type { SkillDefinition } from '@qwen-code/resource';
import {
  createAttachmentContext,
  getAttachmentMessages,
} from './get-attachments.js';
import { createAttachmentMessage } from './factory.js';
import { snapshotAttachmentDeltaState } from './transcript-state.js';
import { getSkillListingAttachments } from './generators/skill-generators.js';
import { getLazyMcpReminderAttachments } from './generators/mcp-lazy-generator.js';
import { getAgentListingDeltaAttachments } from './generators/agent-generators.js';
import { McpLazyToolsDeltaAttachment } from './models/mcp-attachments.js';
import { sha1 } from '../utils/paths.js';

// 【補足】テスト用のスキル定義を名前から作るヘルパー。
const skill = (name: string): SkillDefinition => ({
  name,
  description: name,
  body: name,
  location: `/skills/${name}/SKILL.md`,
  skillRoot: `/skills/${name}`,
});
// 【補足】遅延読み込み（lazy）の MCP サーバー 'files' が、指定したツール名を持っている状態を表す外部依存のスタブ。
const external = (names: string[]) => ({
  mcpClientManager: {
    getConnectedServerInstructions: () => [],
    getLazyMcpServerSnapshot: () => [{ serverName: 'files', toolNames: names }],
  },
});

describe('partial attachment delivery rollback', () => {
  // 【補足】スキル一覧と MCP ツール一覧を両方生成したが、配信されたのはスキル一覧だけ、というケース。
  // restore にスキル一覧の添付だけを渡すと、
  //   - スキル名 'alpha' と一覧の指紋（fingerprint, sha1 ハッシュ）は「送信済み」として残る → 次回スキル一覧は再送されない（[]）
  //   - MCP ツールの告知は巻き戻される（size 0） → 次回 1 件だけ再送され、その次は再送されない
  // ことを検証する。it.each で preserveNames（ワークフロー等で名前を保持するモード）の true/false 両方を試す。
  // `!` は get() の結果が undefined でないことを断言する非 null アサーション。
  it.each([true, false])(
    'keeps delivered Skill names and fingerprints, retries only undelivered MCP (workflows=%s)',
    async (preserveNames) => {
      const ctx = createAttachmentContext('/workspace');
      const restore = snapshotAttachmentDeltaState(ctx);
      const [listing] = await getSkillListingAttachments(
        ctx,
        [skill('alpha')],
        true,
        { preserveNames },
      );
      getLazyMcpReminderAttachments(ctx, external(['mcp__files__read']));
      restore([createAttachmentMessage(listing)]);
      expect([...ctx.sentSkillNames.get('main')!]).toEqual(['alpha']);
      expect(ctx.sentSkillListingFingerprints?.get('main')).toBe(
        sha1(`full\u0000${listing.content}`),
      );
      expect(ctx.announcedLazyMcpTools.size).toBe(0);
      expect(
        await getSkillListingAttachments(ctx, [skill('alpha')], true, {
          preserveNames,
        }),
      ).toEqual([]);
      expect(
        getLazyMcpReminderAttachments(ctx, external(['mcp__files__read'])),
      ).toHaveLength(1);
      expect(
        getLazyMcpReminderAttachments(ctx, external(['mcp__files__read'])),
      ).toEqual([]);
    },
  );

  // 【補足】保留キューに入っていたスキル一覧（full = 初回の全量）が配信されたが、その後に生成した
  // 差分（delta, 新しいスキル 'beta' の追加）は配信されなかったケース。
  //   - restore 後、保留キューは空（配信済みの full は取り除かれる）
  //   - 送信済みスキル名は 'alpha' だけ
  //   - 次回の生成で 'beta' の差分が再び作られ、それを受け入れた後はもう何も作られない
  // ことを検証し、未配信の差分が失われないことを確認する。
  it.each([true, false])(
    'commits queued Skill full without losing a later undelivered delta (workflows=%s)',
    async (preserveNames) => {
      const ctx = createAttachmentContext('/workspace');
      const [full] = await getSkillListingAttachments(
        ctx,
        [skill('alpha')],
        true,
        { preserveNames },
      );
      ctx.pendingPostCompactDeltaAttachments = [full];
      const restore = snapshotAttachmentDeltaState(ctx);
      ctx.pendingPostCompactDeltaAttachments = null;
      const [delta] = await getSkillListingAttachments(
        ctx,
        [skill('alpha'), skill('beta')],
        false,
        { preserveNames },
      );
      expect(delta.names).toEqual(['beta']);
      restore([createAttachmentMessage(full)]);
      expect(ctx.pendingPostCompactDeltaAttachments).toBeNull();
      expect([...ctx.sentSkillNames.get('main')!]).toEqual(['alpha']);
      const retried = await getSkillListingAttachments(
        ctx,
        [skill('alpha'), skill('beta')],
        false,
        { preserveNames },
      );
      expect(retried.map((a) => a.names)).toEqual([['beta']]);
      expect(
        await getSkillListingAttachments(
          ctx,
          [skill('alpha'), skill('beta')],
          false,
          { preserveNames },
        ),
      ).toEqual([]);
    },
  );

  // 【補足】保留キューに同じ添付が 2 回入っていて、配信されたのが 1 回分だけのケース。
  // 配信済みの 1 件だけを取り除き、残りの 1 件はキューに順序を保って残ることを検証する
  // （同じ内容だからといってまとめて消すと、未配信の分が失われる）。
  // 配信された MCP ツールの告知状態（announcedLazyMcpTools）は再適用される。
  it('removes only delivered deferred occurrences and keeps the remaining queue ordered', () => {
    const ctx = createAttachmentContext('/workspace');
    const queued = new McpLazyToolsDeltaAttachment({
      type: 'mcp_lazy_tools_delta',
      content: 'catalog',
      isInitial: true,
      addedNames: ['mcp__files__read'],
      removedNames: [],
    });
    ctx.pendingPostCompactDeltaAttachments = [queued, queued];
    const restore = snapshotAttachmentDeltaState(ctx);
    ctx.pendingPostCompactDeltaAttachments = null;
    restore([createAttachmentMessage(queued)]);
    expect(ctx.pendingPostCompactDeltaAttachments).toEqual([queued]);
    expect([...ctx.announcedLazyMcpTools]).toEqual(['mcp__files__read']);
  });

  // 【補足】保留していた MCP ツール一覧の全量（30 ツール）に加え、今回 getAttachmentMessages() で
  // 新ツール 'mcp__files__search' の差分も生成された（カタログ系の添付が 2 件）が、配信されたのは 1 件目の全量だけ、というケース。
  // restore 後に再生成すると、追加分（isInitial: false, addedNames: [search]）だけが再送され、
  // その次はもう何も送られないことを検証する。
  it('retries the fresh MCP delta after its queued full was delivered', async () => {
    const ctx = createAttachmentContext('/workspace');
    const names = Array.from({ length: 30 }, (_, i) => `mcp__files__tool_${i}`);
    const [full] = getLazyMcpReminderAttachments(ctx, external(names));
    ctx.pendingPostCompactDeltaAttachments = [full];
    const restore = snapshotAttachmentDeltaState(ctx);
    const added = [...names, 'mcp__files__search'];
    const batch = await getAttachmentMessages(
      'hello',
      ctx,
      [],
      null,
      { skipSkillDiscovery: true },
      external(added),
    );
    const catalogs = batch.filter(
      (m) => m.attachment.type === 'mcp_lazy_tools_delta',
    );
    expect(catalogs).toHaveLength(2);
    restore([catalogs[0]]);
    expect(ctx.pendingPostCompactDeltaAttachments).toBeNull();
    const retry = getLazyMcpReminderAttachments(ctx, external(added));
    expect(retry).toMatchObject([
      { isInitial: false, addedNames: ['mcp__files__search'] },
    ]);
    expect(getLazyMcpReminderAttachments(ctx, external(added))).toEqual([]);
  });

  // 【補足】エージェント一覧の説明文が、保留中の全量配信と今回の生成とで変わった（'old' → 'new'）ケース。
  //   - 新しい差分（fresh）も配信された場合 → 告知済みの説明は 'new'、追加の告知は不要（0 件）
  //   - 全量（old）だけ配信された場合 → 告知済みの説明は 'old' のまま、'new' への更新を次回 1 件告知する
  // 「モデルが実際に見た説明文」を正しく記録しないと、説明の変更をモデルに伝え損ねるため。
  it.each([false, true])(
    'preserves agent descriptions from the delivered version (fresh delivered=%s)',
    (deliverFresh) => {
      const ctx = createAttachmentContext('/workspace');
      let description = 'old';
      const registry = {
        agentRegistry: {
          getAgentListing: () => [{ name: 'explore', description }],
        },
      };
      const [full] = getAgentListingDeltaAttachments(ctx, registry);
      ctx.pendingPostCompactDeltaAttachments = [full];
      const restore = snapshotAttachmentDeltaState(ctx);
      ctx.pendingPostCompactDeltaAttachments = null;
      description = 'new';
      const [fresh] = getAgentListingDeltaAttachments(ctx, registry);
      restore(
        [full, ...(deliverFresh ? [fresh] : [])].map(createAttachmentMessage),
      );
      expect(ctx.announcedAgentDescriptions?.get('explore')).toBe(
        deliverFresh ? 'new' : 'old',
      );
      expect(getAgentListingDeltaAttachments(ctx, registry)).toHaveLength(
        deliverFresh ? 0 : 1,
      );
    },
  );
});
