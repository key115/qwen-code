/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: ./compaction-prefix.ts の単体テスト。
// - retainCompactionPrefix(): 圧縮後の履歴で、要約の直後にセッション開始時の告知
//   （スキル一覧、環境情報、Auto Mode、フック、Agent ツール、git 状態などの system-reminder）を
//   「prefix（先頭部分）」として引き継ぐ。ユーザーの依頼文や古いツール呼び出しは引き継がない。
// - getCompactionReplayMessages(): 保持区間（preservedSegment）にある assistant メッセージに
//   isVisibleInTranscriptOnly を付けたコピーを返す（UI での重複表示を防ぐ）。
// 圧縮後も LLM に送る先頭部分が圧縮前と同じ並びになること（プロンプトキャッシュの再利用と、
// 告知の重複・欠落防止）、および次回の圧縮で prefix が二重に積み上がらないことを検証する。
import { describe, expect, it } from 'vitest';
import {
  getCompactionReplayMessages,
  retainCompactionPrefix,
} from './compaction-prefix.js';
import { buildPostCompactHistory } from './compact-utils.js';
import {
  normalizeMessagesForAPI,
  convertMessages,
} from '../protocol/provider/request-converter.js';
import {
  createUserMessage,
  createAssistantMessage,
  createToolResultMessage,
} from '../protocol/transcript/conversions.js';
import { createAttachmentMessage } from '../attachments/factory.js';
import {
  SkillListingAttachment,
  PostCompactRestoredFilesAttachment,
} from '../attachments/types.js';
import { createAttachmentContext } from '../attachments/get-attachments.js';
import { finalizePostCompact } from './post-compact-finalize.js';
import type { Config } from '../config/config.js';
import type { Message } from './message-types.js';

// 【補足】テスト用の圧縮前履歴を作る。並びは次のとおり:
//   [M1_TASK（ユーザー依頼）, スキル一覧の添付, 5 つの meta system-reminder,
//    old response（assistant）, M8_TASK（ユーザー依頼）, Read ツール呼び出し（kept）, その結果（result）]
// sections が prefix として引き継がれるべき告知群。startup は AGENTS.md 由来の起動時コンテキストで、
// API 送信時に先頭へ付く想定のメッセージとして別途返す。
function fixture() {
  const first = createAssistantMessage({
    messageId: 'old',
    model: 'test',
    blocks: [{ type: 'text', text: 'old response' }],
    stopReason: 'end_turn',
  });
  const kept = createAssistantMessage({
    model: 'test',
    messageId: 'kept',
    blocks: [
      {
        type: 'tool_use',
        id: 'read-kept',
        name: 'Read',
        input: { file_path: '/tmp/kept.ts' },
      },
    ],
  });
  const result = createToolResultMessage(
    [
      {
        type: 'tool_result',
        tool_use_id: 'read-kept',
        content: 'KEPT_RESULT',
        is_error: false,
      },
    ],
    kept.uuid,
  );
  const listing = createAttachmentMessage(
    new SkillListingAttachment({
      type: 'skill_listing',
      names: ['inspect'],
      skillCount: 1,
      isInitial: true,
      content: '- inspect: inspect files',
    }),
  );
  const sections = [
    listing,
    ...['Environment', 'Auto Mode', 'hook', 'Agent tool', 'gitStatus'].map(
      (text) =>
        createUserMessage(`<system-reminder>${text}</system-reminder>`, {
          isMeta: true,
        }),
    ),
  ];
  const startup = createUserMessage(
    '<system-reminder>agentsMd</system-reminder>',
    { isMeta: true },
  );
  const history = [
    createUserMessage('M1_TASK'),
    ...sections,
    first,
    createUserMessage('M8_TASK'),
    kept,
    result,
  ];
  return { history, sections, startup, kept, result };
}

// 【補足】要約 'SUMMARY' で [境界, 要約] を作り、history から prefix を引き継いだ圧縮後の履歴を返す。
function compact(history: Message[]) {
  const next = buildPostCompactHistory('SUMMARY', [], new Set(), {
    trigger: 'auto',
    preTokens: 10000,
  });
  retainCompactionPrefix(history, next);
  return next;
}

describe('compaction replay delivery', () => {
  // 【補足】保持区間に含まれる assistant（kept）だけに isVisibleInTranscriptOnly: true を付けた
  // コピーを返し、それ以外の要素は同一オブジェクト（toBe）のまま。元の配列 next は変更されない
  // （structuredClone で取った before と一致）ことを確認する。
  it('only marks retained Assistant copies and leaves User, tool results and history intact', () => {
    const { history, kept, result } = fixture();
    const user = createUserMessage('Next task');
    const prefixAssistant = createAssistantMessage({
      messageId: 'prefix',
      model: 'test',
      blocks: [{ type: 'text', text: 'Context' }],
    });
    const next = buildPostCompactHistory('SUMMARY', [], new Set(), {
      trigger: 'auto',
      preTokens: 10000,
    });
    retainCompactionPrefix(history, next, [kept, result, user]);
    next.push(prefixAssistant, kept, result, user);
    const before = structuredClone(next);
    const replay = getCompactionReplayMessages(next);

    expect(replay).toEqual(
      next.map((message) =>
        message === kept
          ? { ...message, isVisibleInTranscriptOnly: true }
          : message,
      ),
    );
    expect(next).toEqual(before);
    for (let index = 0; index < next.length; index++) {
      if (next[index] !== kept) expect(replay[index]).toBe(next[index]);
    }
  });

  // 【補足】保持区間のメタデータがあっても messageUuids が無い／空なら、何も印を付けず
  // 入力の配列そのもの（同一参照）を返すこと。境界が無い履歴でも同様。
  it.each([undefined, []])(
    'leaves history unchanged without a retained UUID list (%s)',
    (messageUuids) => {
      const { history } = fixture();
      const next = buildPostCompactHistory('SUMMARY', [], new Set(), {
        trigger: 'auto',
        preTokens: 10000,
      });
      const boundary = next.find((message) => message.type === 'system');
      if (!boundary?.compactMetadata) throw new Error('Expected boundary');
      boundary.compactMetadata.preservedSegment = {
        headUuid: 'head',
        anchorUuid: 'anchor',
        tailUuid: 'tail',
        messageUuids,
      };
      next.push(...history);
      expect(getCompactionReplayMessages(next)).toBe(next);
      expect(getCompactionReplayMessages(history)).toBe(history);
    },
  );
});

describe('segmented user context assembly', () => {
  it(
    'preserves the user prefix, with recovery outside the retained tool result',
    () => {
      // 【補足】API 送信形式（normalizeMessagesForAPI）で比較する。手順:
      //   1. 圧縮前の先頭 user メッセージのブロックから、ユーザー依頼 M1_TASK を除いたものを期待値にする
      //   2. 圧縮後の履歴に保持したツール呼び出し・結果と、ファイル復元の添付を付ける
      //   3. 圧縮後も先頭 user メッセージが期待値と同じブロック順で始まること（キャッシュが効く）
      //   4. 復元ファイルは先頭 user 側に入り、ツール結果（role: 'tool'）の中には混ざらないこと
      //   5. 各内容が 1 回だけ現れ、JSONL 往復後も同じ結果になり、内部フラグ isCompactionPrefix は
      //      プロバイダーに送る形（wire）に漏れないこと
      const { history, startup, kept, result } = fixture();
      const before = normalizeMessagesForAPI([startup, ...history]);
      const prefixContent = before[0].content;
      if (!Array.isArray(prefixContent)) throw new Error('Expected prefix blocks');
      const expected = prefixContent.filter(
        (b: { text?: string }) => b.text?.trim() !== 'M1_TASK',
      );
      const next = compact(history);
      next.push(kept, result);
      const recovery = createAttachmentMessage(
        new PostCompactRestoredFilesAttachment({
          type: 'post_compact_restored_files',
          files: [
            {
              filePath: '/tmp/restored.ts',
              content: 'RECOVERED_FILE',
              truncated: false,
            },
          ],
        }),
      );
      next.push(recovery);
      const after = normalizeMessagesForAPI([startup, ...next]);
      expect(after[0].role).toBe('user');
      const restoredContent = after[0].content;
      if (!Array.isArray(restoredContent)) throw new Error('Expected restored blocks');
      expect(
        restoredContent
          .slice(0, expected.length)
          .map((b: { text: string }) => b.text.trim()),
      ).toEqual(expected.map((b: { text: string }) => b.text.trim()));
      expect(JSON.stringify(after[0])).toContain('RECOVERED_FILE');
      expect(after[2]).toMatchObject({ role: 'tool', toolCallId: 'read-kept', content: 'KEPT_RESULT' });
      expect(next.at(-2)).toBe(result);
      const wire = convertMessages(after);
      expect(wire.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
      expect(wire[2].content).toBe('KEPT_RESULT');
      expect(JSON.stringify(after).match(/RECOVERED_FILE/g)).toHaveLength(1);
      expect(JSON.stringify(after).match(/KEPT_RESULT/g)).toHaveLength(1);
      // Metadata survives JSONL round-trip, without provider-visible flags.
      // （メタデータは JSONL の往復を経ても残り、かつプロバイダーから見えるフラグにはならない。）
      expect(
        normalizeMessagesForAPI([startup, ...JSON.parse(JSON.stringify(next))]),
      ).toEqual(after);
      expect(JSON.stringify(wire)).not.toContain('isCompactionPrefix');
    },
  );

  // 【補足】prefix として引き継ぐのは告知群（sections）だけで、ユーザーの依頼文（M1_TASK）は含まない。
  // さらにもう一度圧縮しても prefix の数は増えない（前回の prefix を再利用し、二重に積まない）こと。
  it('does not capture user tasks, old tools, or repeat prefixes on the next compaction', () => {
    const { history, sections, kept, result } = fixture();
    const next = compact(history);
    expect(
      next.filter((m) => m.isCompactionPrefix && !m.isCompactSummary),
    ).toHaveLength(sections.length);
    expect(JSON.stringify(next)).not.toContain('M1_TASK');
    next.push(kept, result);
    const again = compact(next);
    expect(
      again.filter((m) => m.isCompactionPrefix && !m.isCompactSummary),
    ).toHaveLength(sections.length);
  });

  // 【補足】prefix にスキル一覧が残っている場合、finalizePostCompact() は同じスキル一覧を
  // 末尾に再告知せず（skill_listing の添付は空）、「送信済みスキル」の基準（sentSkillNames）だけを
  // 復元すること。基準を戻さないと、次のターンで差分（delta）としてスキル一覧を重複送信してしまう。
  it('restores retained listing baselines rather than re-announcing an unchanged skill at the tool tail', async () => {
    const { history } = fixture();
    const next = compact(history);
    const ctx = createAttachmentContext('/tmp');
    const config = {
      getApprovedPlanPath: () => null,
      isPlanMode: () => false,
      isWorkflowsEnabled: () => false,
      getModel: () => 'test',
      getToolRegistry: () => ({ hasToolEnabled: () => true }),
      getSkillManager: () => ({
        getActiveSkillsWithTimestamp: () => [],
        getModelVisibleSkills: () => [
          {
            name: 'inspect',
            description: 'inspect files',
            location: '/tmp/inspect',
            body: '',
          },
        ],
        isAdminEnabled: () => true,
        getUsageScore: () => 0,
        getSkillVisibilityOverride: () => undefined,
      }),
      getSkillVisibilityOverrides: () => ({}),
      getSkillListingMaxDescChars: () => 160,
      getSkillListingBudgetFraction: () => 0.05,
    } as unknown as Config;
    const restored = await finalizePostCompact({
      workingHistory: history,
      newHistory: next,
      targetDir: '/tmp',
      ctx,
      config,
    });
    expect(
      restored.attachmentMessages.filter(
        (m) => m.attachment.type === 'skill_listing',
      ),
    ).toEqual([]);
    expect([...ctx.sentSkillNames.get('main')!]).toEqual(['inspect']);
  });
});
