/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: applyPostCompact()（./apply-post-compact.ts）の単体テスト。
// applyPostCompact() は会話履歴の圧縮（compaction: 古い履歴を要約に置き換える処理）が
// 成功した後にホスト側で呼ばれ、次の 3 つを行う。
//   1. 実行時の履歴を newHistory に差し替える（replaceMessages）
//   2. 圧縮境界（compact boundary）・要約・SessionStart フック出力をトランスクリプト
//      （セッション記録ファイル）に追記し、親 UUID（メッセージの連結チェーン）を更新する
//   3. finalizePostCompact() で、要約で失われたスキル一覧などの添付（attachment）を復元する
// ここでは「何を・どの親 UUID に繋げて書くか」「書き込み失敗時にどう振る舞うか」を検証する。
// トランスクリプトは各メッセージが parentUuid で前のメッセージを指す連結リスト構造なので、
// 親を誤ると resume（セッション再開）時に履歴が壊れる。それを防ぐためのテスト群。
import { SkillListingAttachment } from '../attachments/models/skill-attachments.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { AttachmentToolUseContext } from '../attachments/types.js';
import type { Message } from '../protocol/transcript/message.js';
import { createUserMessage } from '../protocol/transcript/conversions.js';
import { createAttachmentMessage } from '../attachments/factory.js';
import {
  HookOutputAttachment,
  HookSuccessAttachment,
} from '../attachments/models/hook-attachments.js';
import { HookEventName } from '../hooks/types.js';
import { createCompactBoundaryMessage } from './boundary.js';
import { applyPostCompact } from './apply-post-compact.js';
import { finalizePostCompact } from './post-compact-finalize.js';

// 【補足】finalizePostCompact() は実ファイルの再読み込みやスキル一覧の生成など重い処理を伴うので
// モック化し、各テストで「復元する添付」「ツール結果待ちの末尾があるか」を自由に差し替える。
// vi.mock はファイル先頭へ巻き上げ（hoist）られ、import より先に適用される。
vi.mock('./post-compact-finalize.js', () => ({
  finalizePostCompact: vi.fn(async () => ({
    attachmentMessages: [],
    hasPendingToolTail: false,
  })),
}));

// 【補足】vi.mocked() は型だけをモック型に付け替えるヘルパー（実行時は同じ関数）。
// これで mockResolvedValue などのモック API を型安全に呼べる。
const mockedFinalizePostCompact = vi.mocked(finalizePostCompact);

describe('applyPostCompact', () => {
  beforeEach(() => {
    mockedFinalizePostCompact.mockResolvedValue({
      attachmentMessages: [],
      hasPendingToolTail: false,
    });
  });

  // 【補足】境界＋要約は「圧縮前の最後のメッセージ」（previous-assistant）を親として書き込まれ、
  // 書き込み後は親 UUID が要約の UUID に進むこと。親を正しく繋がないと resume で
  // 要約が履歴チェーンから外れてしまう。
  it('persists compact boundary against the pre-compact transcript parent', async () => {
    const boundary = createCompactBoundaryMessage({
      trigger: 'manual',
      preTokens: 100,
      postTokens: 20,
      messagesSummarized: 2,
    });
    const summary = createUserMessage('Summary: compacted history', {
      isCompactSummary: true,
    });
    const newHistory: Message[] = [boundary, summary];
    let parentUuid: string | null = 'previous-assistant';
    const recordMessages = vi.fn(async () => summary.uuid);

    await applyPostCompact([], newHistory, {
      replaceMessages: vi.fn(),
      pushAttachments: vi.fn(),
      transcriptParentUuid: () => parentUuid,
      setTranscriptParentUuid: (uuid) => {
        parentUuid = uuid;
      },
      transcriptWriter: {
        recordMessages,
      } as never,
      attachmentCtx: { cwd: '/workspace/project' } as AttachmentToolUseContext,
      config: {} as Config,
    });

    expect(recordMessages).toHaveBeenCalledWith(
      [boundary, summary],
      'previous-assistant',
    );
    expect(parentUuid).toBe(summary.uuid);
  });

  // 【補足】it.each は同じテスト本体を引数を変えて繰り返す（JUnit の @ParameterizedTest 相当）。
  // 復元処理の状態ごとに、境界書き込みに含めるのは「今回の圧縮で新たに出た SessionStart
  // フック出力」だけで、以前の圧縮で既に記録済みのもの（retainedHook）は再追記しないことを確認する。
  //   - empty: 復元する添付なし
  //   - recovery: スキル一覧の添付を復元し、2 回目の書き込みで要約の後ろに追記
  //   - deferred: ツール結果待ちの末尾があるため添付の挿入を後回しにする
  //   - finalize-failure: 復元処理自体が例外
  //   - write-failure: 境界の書き込みがディスクエラーで失敗
  it.each([
    'empty',
    'recovery',
    'deferred',
    'finalize-failure',
    'write-failure',
  ])(
    'includes only this compaction\'s SessionStart outputs in the boundary write when recovery is %s',
    async (state) => {
      const boundary = createCompactBoundaryMessage({
        trigger: 'manual',
        preTokens: 100,
        postTokens: 20,
        messagesSummarized: 2,
      });
      const summary = createUserMessage('Summary: compacted history', {
        isCompactSummary: true,
      });
      const retainedHook = createAttachmentMessage(
        new HookOutputAttachment({
          type: 'hook_output',
          hookEventName: HookEventName.SessionStart,
          output: 'previous hook context',
        }),
      );
      const context = createAttachmentMessage(
        new HookOutputAttachment({
          type: 'hook_output',
          hookEventName: HookEventName.SessionStart,
          output: 'new compact hook context',
        }),
      );
      const stdout = createAttachmentMessage(
        new HookSuccessAttachment({
          type: 'hook_success',
          hookEvent: HookEventName.SessionStart,
          hookName: 'SessionStart:compact',
          toolUseID: '',
          content: 'new compact hook stdout',
        }),
      );
      const recovery = createAttachmentMessage(
        new SkillListingAttachment({
          type: 'skill_listing',
          content: '- inspect: Inspect a repository',
          names: ['inspect'],
          skillCount: 1,
          isInitial: true,
        }),
      );
      if (state === 'finalize-failure') {
        mockedFinalizePostCompact.mockRejectedValueOnce(
          new Error('restore failed'),
        );
      } else {
        mockedFinalizePostCompact.mockResolvedValueOnce({
          attachmentMessages: state === 'empty' ? [] : [recovery],
          hasPendingToolTail: state === 'deferred',
        });
      }
      let parentUuid: string | null = retainedHook.uuid;
      const recordMessages = vi.fn(
        async (messages: readonly Message[]) => messages.at(-1)?.uuid ?? null,
      );
      // `retainedHook` was written by an earlier compaction: partial compaction
      // keeps it verbatim in newHistory, so it must not be appended again.
      //
      // 日本語
      // `retainedHook` は以前の圧縮で既に書き込まれている。部分圧縮（partial compaction）では
      // newHistory にそのまま残るので、もう一度追記してはいけない。
      // 【補足】hasMessageUuid は「その UUID がトランスクリプトに記録済みか」を答えるモック。
      const hasMessageUuid = (uuid: string) => uuid === retainedHook.uuid;
      if (state === 'write-failure') {
        recordMessages.mockRejectedValueOnce(new Error('disk full'));
      }
      const newHistory = [boundary, summary, retainedHook, context, stdout];
      const replaceMessages = vi.fn();
      const pushAttachments = vi.fn();
      const attachmentCtx = {
        cwd: '/workspace/project',
        pendingPostCompactDeltaAttachments: null,
      } as AttachmentToolUseContext;

      const result = await applyPostCompact([retainedHook], newHistory, {
        replaceMessages,
        pushAttachments,
        transcriptParentUuid: () => parentUuid,
        setTranscriptParentUuid: (uuid) => {
          parentUuid = uuid;
        },
        transcriptWriter: { recordMessages, hasMessageUuid } as never,
        attachmentCtx,
        config: {} as Config,
      });

      expect(recordMessages.mock.calls[0]?.[0]).not.toContain(retainedHook);
      expect(recordMessages).toHaveBeenNthCalledWith(
        1,
        [boundary, summary, context, stdout],
        retainedHook.uuid,
      );
      expect(recordMessages).toHaveBeenCalledTimes(
        state === 'recovery' ? 2 : 1,
      );
      expect(replaceMessages).toHaveBeenCalledWith(newHistory);
      if (state === 'recovery') {
        expect(recordMessages).toHaveBeenNthCalledWith(
          2,
          [recovery],
          stdout.uuid,
        );
      }
      // 【補足】期待値の整理:
      //   - 実行時の履歴に復元添付が付くのは recovery と write-failure（書き込み失敗でも
      //     実行時の文脈は失わない）。deferred は後回し、empty/finalize-failure は添付なし。
      //   - 親 UUID は通常 stdout（最後のフック出力）。書き込み失敗時は圧縮前のまま、
      //     recovery 時は追記した添付まで進む。
      //   - deferred の場合、添付は pendingPostCompactDeltaAttachments に保留され、
      //     pushAttachments は呼ばれない。
      const appended = state === 'recovery' || state === 'write-failure';
      expect(result).toEqual(appended ? [...newHistory, recovery] : newHistory);
      let expectedParent = stdout.uuid;
      if (state === 'write-failure') expectedParent = retainedHook.uuid;
      if (state === 'recovery') expectedParent = recovery.uuid;
      expect(parentUuid).toBe(expectedParent);
      if (state === 'deferred') {
        expect(attachmentCtx.pendingPostCompactDeltaAttachments).toEqual([
          recovery.attachment,
        ]);
        expect(pushAttachments).not.toHaveBeenCalled();
      }
    },
  );

  // 【補足】'from' 方向の部分圧縮では、残す古いメッセージ（keptUser）が先頭に来て境界が先頭に無い。
  // その場合でも新しい SessionStart フック出力だけは圧縮前の末尾を親として記録されること。
  it("persists new SessionStart outputs when a 'from' partial compaction hides the boundary", async () => {
    const keptUser = createUserMessage('Oldest question');
    const boundary = createCompactBoundaryMessage({
      trigger: 'manual',
      preTokens: 100,
      postTokens: 20,
      messagesSummarized: 1,
    });
    const summary = createUserMessage('Summary: newest half', {
      isCompactSummary: true,
    });
    const context = createAttachmentMessage(
      new HookOutputAttachment({
        type: 'hook_output',
        hookEventName: HookEventName.SessionStart,
        output: 'from hook context',
      }),
    );
    // `from` renders [...toKeep, boundary, summary]; hooks are appended last.
    // （`from` 方向は [...残すメッセージ, 境界, 要約] の順に並び、フック出力は最後に付く。）
    const newHistory: Message[] = [keptUser, boundary, summary, context];
    let parentUuid: string | null = 'pre-compact-leaf';
    const recordMessages = vi.fn(
      async (messages: readonly Message[]) => messages.at(-1)?.uuid ?? null,
    );

    const result = await applyPostCompact([keptUser, summary], newHistory, {
      replaceMessages: vi.fn(),
      pushAttachments: vi.fn(),
      transcriptParentUuid: () => parentUuid,
      setTranscriptParentUuid: (uuid) => {
        parentUuid = uuid;
      },
      transcriptWriter: {
        recordMessages,
        hasMessageUuid: () => false,
      } as never,
      attachmentCtx: { cwd: '/workspace/project' } as AttachmentToolUseContext,
      config: {} as Config,
    });

    expect(recordMessages).toHaveBeenCalledWith([context], 'pre-compact-leaf');
    expect(parentUuid).toBe(context.uuid);
    expect(result).toEqual(newHistory);
  });

  // 【補足】復元された添付（スキル一覧）は 2 回目の書き込みで要約の UUID を親として記録され、
  // 実行時の履歴にも追加（pushAttachments）されること。
  it('persists recovery attachments after the compact summary', async () => {
    const boundary = createCompactBoundaryMessage({
      trigger: 'manual',
      preTokens: 100,
      postTokens: 20,
      messagesSummarized: 2,
    });
    const summary = createUserMessage('Summary: compacted history', {
      isCompactSummary: true,
    });
    const skillListing = createAttachmentMessage(
      new SkillListingAttachment({
        type: 'skill_listing',
        content: '- inspect: Inspect a repository',
        names: ['inspect'],
        skillCount: 1,
        isInitial: true,
      }),
    );
    mockedFinalizePostCompact.mockResolvedValueOnce({
      attachmentMessages: [skillListing],
      hasPendingToolTail: false,
    });
    let parentUuid: string | null = 'previous-assistant';
    const recordMessages = vi
      .fn()
      .mockResolvedValueOnce(summary.uuid)
      .mockResolvedValueOnce(skillListing.uuid);
    const pushAttachments = vi.fn();

    const result = await applyPostCompact([], [boundary, summary], {
      replaceMessages: vi.fn(),
      pushAttachments,
      transcriptParentUuid: () => parentUuid,
      setTranscriptParentUuid: (uuid) => {
        parentUuid = uuid;
      },
      transcriptWriter: { recordMessages } as never,
      attachmentCtx: { cwd: '/workspace/project' } as AttachmentToolUseContext,
      config: {} as Config,
    });

    expect(recordMessages).toHaveBeenNthCalledWith(
      2,
      [skillListing],
      summary.uuid,
    );
    expect(pushAttachments).toHaveBeenCalledWith([skillListing]);
    expect(result).toEqual([boundary, summary, skillListing]);
    expect(parentUuid).toBe(skillListing.uuid);
  });

  // 【補足】添付の書き込みだけが失敗しても、実行時（メモリ上）の履歴には添付を残すこと。
  // 親 UUID は書けた要約のところで止まる（書けていない添付を親にしない）。
  it('keeps recovery attachments in runtime when their transcript write fails', async () => {
    const boundary = createCompactBoundaryMessage({
      trigger: 'manual',
      preTokens: 100,
      postTokens: 20,
      messagesSummarized: 2,
    });
    const summary = createUserMessage('Summary: compacted history', {
      isCompactSummary: true,
    });
    const skillListing = createAttachmentMessage(
      new SkillListingAttachment({
        type: 'skill_listing',
        content: '- inspect: Inspect a repository',
        names: ['inspect'],
        skillCount: 1,
        isInitial: true,
      }),
    );
    mockedFinalizePostCompact.mockResolvedValueOnce({
      attachmentMessages: [skillListing],
      hasPendingToolTail: false,
    });
    let parentUuid: string | null = 'previous-assistant';
    const recordMessages = vi
      .fn()
      .mockResolvedValueOnce(summary.uuid)
      .mockRejectedValueOnce(new Error('disk full'));
    const pushAttachments = vi.fn();

    const result = await applyPostCompact([], [boundary, summary], {
      replaceMessages: vi.fn(),
      pushAttachments,
      transcriptParentUuid: () => parentUuid,
      setTranscriptParentUuid: (uuid) => {
        parentUuid = uuid;
      },
      transcriptWriter: { recordMessages } as never,
      attachmentCtx: { cwd: '/workspace/project' } as AttachmentToolUseContext,
      config: {} as Config,
    });

    expect(recordMessages).toHaveBeenCalledTimes(2);
    expect(pushAttachments).toHaveBeenCalledWith([skillListing]);
    expect(result).toEqual([boundary, summary, skillListing]);
    expect(parentUuid).toBe(summary.uuid);
  });

  // 【補足】境界の書き込みが失敗した場合、添付を書くと圧縮前の古い枝に繋がってしまうため
  // 添付の書き込みは行わない（recordMessages は 1 回だけ）。実行時の履歴には残す。
  it('does not persist recovery attachments on the old branch when the compact boundary write fails', async () => {
    const boundary = createCompactBoundaryMessage({
      trigger: 'manual',
      preTokens: 100,
      postTokens: 20,
      messagesSummarized: 2,
    });
    const summary = createUserMessage('Summary: compacted history', {
      isCompactSummary: true,
    });
    const skillListing = createAttachmentMessage(
      new SkillListingAttachment({
        type: 'skill_listing',
        content: '- inspect: Inspect a repository',
        names: ['inspect'],
        skillCount: 1,
        isInitial: true,
      }),
    );
    mockedFinalizePostCompact.mockResolvedValueOnce({
      attachmentMessages: [skillListing],
      hasPendingToolTail: false,
    });
    let parentUuid: string | null = 'previous-assistant';
    const recordMessages = vi
      .fn()
      .mockRejectedValueOnce(new Error('disk full'));
    const pushAttachments = vi.fn();

    const result = await applyPostCompact([], [boundary, summary], {
      replaceMessages: vi.fn(),
      pushAttachments,
      transcriptParentUuid: () => parentUuid,
      setTranscriptParentUuid: (uuid) => {
        parentUuid = uuid;
      },
      transcriptWriter: { recordMessages } as never,
      attachmentCtx: { cwd: '/workspace/project' } as AttachmentToolUseContext,
      config: {} as Config,
    });

    expect(recordMessages).toHaveBeenCalledTimes(1);
    expect(pushAttachments).toHaveBeenCalledWith([skillListing]);
    expect(result).toEqual([boundary, summary, skillListing]);
    expect(parentUuid).toBe('previous-assistant');
  });

  // 【補足】末尾にツール結果待ち（tool_use に対応する tool_result がまだ無い）の状態で添付を
  // 挟むと tool_use と tool_result の対応が崩れ、プロバイダー API がエラーを返す。
  // そのため添付は pendingPostCompactDeltaAttachments に保留し、履歴には挿入しないこと。
  it('persists deferred recovery state without inserting an attachment before a pending tool result', async () => {
    const boundary = createCompactBoundaryMessage({
      trigger: 'auto',
      preTokens: 100,
      postTokens: 20,
      messagesSummarized: 2,
    });
    const summary = createUserMessage('Summary: compacted history', {
      isCompactSummary: true,
    });
    const skillListing = createAttachmentMessage(
      new SkillListingAttachment({
        type: 'skill_listing',
        content: '- inspect: Inspect a repository',
        names: ['inspect'],
        skillCount: 1,
        isInitial: true,
      }),
    );
    mockedFinalizePostCompact.mockResolvedValueOnce({
      attachmentMessages: [skillListing],
      hasPendingToolTail: true,
    });
    let parentUuid: string | null = 'previous-assistant';
    const recordMessages = vi.fn().mockResolvedValueOnce(summary.uuid);
    const attachmentCtx = {
      cwd: '/workspace/project',
      pendingPostCompactDeltaAttachments: null,
      postCompactCandidates: null,
      postCompactPlanAttachment: null,
    } as AttachmentToolUseContext;

    const result = await applyPostCompact([], [boundary, summary], {
      replaceMessages: vi.fn(),
      pushAttachments: vi.fn(),
      transcriptParentUuid: () => parentUuid,
      setTranscriptParentUuid: (uuid) => {
        parentUuid = uuid;
      },
      transcriptWriter: { recordMessages } as never,
      attachmentCtx,
      config: {} as Config,
    });

    expect(recordMessages).toHaveBeenCalledTimes(1);
    expect(result).toEqual([boundary, summary]);
    expect(attachmentCtx.pendingPostCompactDeltaAttachments).toEqual([
      skillListing.attachment,
    ]);
    expect(parentUuid).toBe(summary.uuid);
  });
});
