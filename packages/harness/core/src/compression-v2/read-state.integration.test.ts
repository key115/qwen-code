/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 圧縮（compaction）後とセッション再開（resume）後の「ファイル読み込み状態
// （fileReadState）」が正しく引き継がれるかを検証する統合テスト。
// fileReadState は「どのファイルを、どの範囲で、モデルに見える形で読んだか」の記録で、
// Edit/Write ツールが「読んでいないファイルを書き換えない」判定や、同じ内容の再読み込み省略に使われる。
// ここで守りたい不変条件: 部分的にしか読んでいない・内容が信頼できないファイルを、圧縮や再開をきっかけに
// 「全文を読み済み（full read）」へ格上げしてはならない（格上げすると未確認の内容を上書きする危険がある）。
//
// 各テストは deferred=false/true の 2 通りで実行される:
// - false: 圧縮後の履歴が要約だけ → applyPostCompact() が復元添付をすぐ履歴に追加する
// - true : 圧縮後の履歴の末尾に結果待ちの tool_use が残る → 添付は ctx のキューに積まれ（この時点では状態未登録）、
//          後で drainPostCompactRestoreAttachments() で取り出して注入したときに登録される
// 再開は、履歴を JSON 文字列化→復元してから restoreAttachmentTranscriptState() で別の ctx に状態を再構築して模擬する。

import { describe, expect, it, vi } from 'vitest';
import { applyPostCompact } from './apply-post-compact.js';
import { createAttachmentContext } from '../attachments/get-attachments.js';
import { restoreAttachmentTranscriptState } from '../attachments/transcript-state.js';
import { drainPostCompactRestoreAttachments } from '../attachments/generators/restore-generators.js';
import { createAttachmentMessage } from '../attachments/factory.js';
import { isFullFileRead } from '../utils/fileStateCache.js';
import type { Config } from '../config/config.js';
import type { Message } from '../protocol/transcript/message.js';

const timestamp = '2026-01-01T00:00:00.000Z';
// 【補足】プラン無し・plan モードでない最小限の Config。
const config = {
  getApprovedPlanPath: () => null,
  isPlanMode: () => false,
} as unknown as Config;
// 【補足】cwd '/old' で 'file.txt' を Read した 1 組の履歴（tool_use と tool_result）を作る。
// tool_result の本文は Read ツールと同じ「行番号\t本文」形式、toolUseResult は Read ツールの構造化結果。
// offset/limit で当時の読み込み範囲を指定できる。
function history(
  content = 'first\nsecond',
  offset = 1,
  limit?: number,
): Message[] {
  return [
    {
      type: 'assistant',
      uuid: 'call',
      timestamp,
      cwd: '/old',
      message: {
        blocks: [
          {
            type: 'tool_use',
            id: 'r',
            name: 'Read',
            input: { file_path: 'file.txt', offset, limit },
          },
        ],
      },
    },
    {
      type: 'user',
      uuid: 'result',
      timestamp,
      cwd: '/old',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'r',
            content: content
              .split('\n')
              .map((line, i) => `${offset + i}\t${line}`)
              .join('\n'),
          },
        ],
      },
      toolUseResult: { file: { filePath: 'file.txt', content } },
    },
  ] as Message[];
}
// 【補足】圧縮で作られる要約メッセージの代用。
const summary = {
  type: 'user',
  uuid: 'summary',
  timestamp,
  message: { role: 'user', content: [{ type: 'text', text: 'Summary' }] },
} as Message;

describe('post-compact read baselines', () => {
  // 【補足】1 メッセージに 2 つの Read 結果（a.txt, b.txt）があるのに、置換先パスのメタデータ
  // （readOutputReplacement）が配列ではなく単一の文字列になっている＝不正なケース。
  // 不正メタデータのパス '/unrelated.txt' を信用して登録せず、a/b どちらも「部分表示・内容はモデルのコンテキストに無い」
  // 状態として扱うことを、圧縮直後（ctx）と再開後（resumed）の両方で確認する。
  it.each([false, true])(
    'keeps malformed multi-result replacement metadata partial after compact/resume (deferred=%s)',
    async (deferred) => {
      const prior = history('visible');
      const assistant = prior[0] as Extract<Message, { type: 'assistant' }>;
      const result = prior[1] as Extract<Message, { type: 'user' }>;
      assistant.message = {
        ...assistant.message,
        content: ['a', 'b'].map((id) => ({
          type: 'tool_use',
          id,
          name: 'Read',
          input: { file_path: `${id}.txt` },
        })),
      };
      result.message.content = ['a', 'b'].map((id) => ({
        type: 'tool_result',
        tool_use_id: id,
        content: '1\tvisible',
      }));
      result.toolUseResult = ['a', 'b'].map((id) => ({
        file: { filePath: `${id}.txt`, content: 'visible' },
      }));
      result.readOutputReplacement = '/unrelated.txt';
      const ctx = createAttachmentContext('/old');
      let updated = await applyPostCompact(
        prior,
        deferred ? [summary, prior[0]] : [summary],
        {
          config,
          attachmentCtx: ctx,
          replaceMessages: vi.fn(),
          pushAttachments: vi.fn(),
          transcriptParentUuid: () => null,
          setTranscriptParentUuid: vi.fn(),
        },
      );
      if (deferred) {
        expect(ctx.fileReadState.size).toBe(0);
        updated = [
          ...updated,
          ...drainPostCompactRestoreAttachments(ctx).map(
            createAttachmentMessage,
          ),
        ] as Message[];
      }
      const resumed = createAttachmentContext('/new');
      restoreAttachmentTranscriptState(
        resumed,
        JSON.parse(JSON.stringify(updated)) as Message[],
      );
      for (const owner of [ctx, resumed]) {
        expect(owner.fileReadState.has('/unrelated.txt')).toBe(false);
        for (const id of ['a', 'b']) {
          expect(owner.fileReadState.get(`/old/${id}.txt`)).toMatchObject({
            isPartialView: true,
            contentNotInModelContext: true,
          });
        }
      }
    },
  );

  // 【補足】フック等で Read の出力が別ファイル（'/old/actual.txt'）に差し替えられていた場合、
  // 元の file.txt は登録せず、差し替え先を「部分表示」として登録する。再開後も同じ状態になり、全文読み扱いにならない。
  it.each([false, true])(
    'keeps replaced Read partial through compact and resume (deferred=%s)',
    async (deferred) => {
      const prior = history('visible');
      const result = prior[1] as Extract<Message, { type: 'user' }>;
      result.toolUseResult = '1\tvisible';
      result.readOutputReplacement = '/old/actual.txt';
      const ctx = createAttachmentContext('/old');
      let updated = await applyPostCompact(
        prior,
        deferred ? [summary, prior[0]] : [summary],
        {
          config,
          attachmentCtx: ctx,
          replaceMessages: vi.fn(),
          pushAttachments: vi.fn(),
          transcriptParentUuid: () => null,
          setTranscriptParentUuid: vi.fn(),
        },
      );
      if (deferred) {
        expect(ctx.fileReadState.size).toBe(0);
        updated = [
          ...updated,
          ...drainPostCompactRestoreAttachments(ctx).map(
            createAttachmentMessage,
          ),
        ] as Message[];
      }
      expect(ctx.fileReadState.has('/old/file.txt')).toBe(false);
      expect(ctx.fileReadState.get('/old/actual.txt')).toMatchObject({
        isPartialView: true,
        contentNotInModelContext: true,
      });
      const resumed = createAttachmentContext('/new');
      restoreAttachmentTranscriptState(
        resumed,
        JSON.parse(JSON.stringify(updated)) as Message[],
      );
      expect(resumed.fileReadState.get('/old/actual.txt')).toEqual(
        ctx.fileReadState.get('/old/actual.txt'),
      );
      expect(
        isFullFileRead(resumed.fileReadState.get('/old/actual.txt')!),
      ).toBe(false);
    },
  );

  // 【補足】入力は範囲指定なしでも、実際に実行された結果のメタデータ（1 行目から 1 行、全 2 行）があれば、
  // そちらの範囲（offset 1, limit 1）で登録する（フックが範囲を変えた場合などに実際の範囲を優先するため）。
  // 全 2 行中 1 行なので全文読みではない。再開後も同じ状態になることを確認する。
  it.each([false, true])(
    'restores the executed hook range (deferred=%s)',
    async (deferred) => {
      const prior = history('first');
      (prior[1] as Extract<Message, { type: 'user' }>).toolUseResult = {
        file: {
          filePath: 'file.txt',
          content: 'first',
          startLine: 1,
          numLines: 1,
          totalLines: 2,
        },
      };
      const ctx = createAttachmentContext('/old');
      const next = deferred ? [summary, history()[0]] : [summary];
      let updated = await applyPostCompact(prior, next, {
        config,
        attachmentCtx: ctx,
        replaceMessages: vi.fn(),
        pushAttachments: vi.fn(),
        transcriptParentUuid: () => null,
        setTranscriptParentUuid: vi.fn(),
      });
      if (deferred) {
        expect(ctx.fileReadState.size).toBe(0);
        updated = [
          ...updated,
          ...drainPostCompactRestoreAttachments(ctx).map(
            createAttachmentMessage,
          ),
        ] as Message[];
      }
      expect(ctx.fileReadState.get('/old/file.txt')).toMatchObject({
        offset: 1,
        limit: 1,
      });
      expect(isFullFileRead(ctx.fileReadState.get('/old/file.txt')!)).toBe(
        false,
      );
      const resumed = createAttachmentContext('/old');
      restoreAttachmentTranscriptState(resumed, updated);
      expect(resumed.fileReadState.get('/old/file.txt')).toEqual(
        ctx.fileReadState.get('/old/file.txt'),
      );
    },
  );

  // 【補足】全文を読んだ正常ケース。確認すること:
  // 1. deferred のときは、キューから取り出して実際に注入するまで状態を登録しない
  //    （モデルに見えていない内容を「読んだ」ことにしない）。取り出しは 1 回だけ（2 回目は空）
  // 2. 登録された状態は内容・タイムスタンプ（履歴の timestamp）・全文読みのフラグが正しい
  // 3. 別の cwd・別セッション ID で再開しても、同じ状態が復元される
  it.each([false, true])(
    'registers only after actual injection, and survives resume (deferred=%s)',
    async (deferred) => {
      const ctx = createAttachmentContext('/new', 'session');
      const prior = history();
      restoreAttachmentTranscriptState(ctx, prior);
      const next = deferred ? [summary, history()[0]] : [summary];
      const updated = await applyPostCompact(prior, next, {
        config,
        attachmentCtx: ctx,
        replaceMessages: vi.fn(),
        pushAttachments: vi.fn(),
        transcriptParentUuid: () => null,
        setTranscriptParentUuid: vi.fn(),
      });
      let retained = [...updated];
      if (deferred) {
        expect(ctx.fileReadState.size).toBe(0);
        const drained = drainPostCompactRestoreAttachments(ctx);
        expect(drained).toHaveLength(1);
        retained = [
          ...retained,
          ...drained.map(createAttachmentMessage),
        ] as Message[];
        expect(drainPostCompactRestoreAttachments(ctx)).toEqual([]);
      }
      const state = ctx.fileReadState.get('/old/file.txt')!;
      expect(state.content).toBe('first\nsecond');
      expect(state.timestamp).toBe(Date.parse(timestamp));
      expect(isFullFileRead(state)).toBe(true);
      const resumed = createAttachmentContext('/another', 'resumed');
      restoreAttachmentTranscriptState(resumed, retained);
      expect(resumed.fileReadState.get('/old/file.txt')).toEqual(state);
    },
  );

  // 【補足】範囲指定で一部だけ読んだ場合（'range'）と、内容が大きすぎて復元時に切り詰められた場合（'truncated'）の
  // どちらも、圧縮後・再開後に全文読みへ格上げされないことを確認する。
  it.each(['range', 'truncated'] as const)(
    'never upgrades %s contents to a full read',
    async (kind) => {
      const ctx = createAttachmentContext('/old', 'session');
      const prior =
        kind === 'range' ? history('second', 2, 1) : history('x'.repeat(60000));
      const updated = await applyPostCompact(prior, [summary], {
        config,
        attachmentCtx: ctx,
        replaceMessages: vi.fn(),
        pushAttachments: vi.fn(),
        transcriptParentUuid: () => null,
        setTranscriptParentUuid: vi.fn(),
      });
      expect(ctx.fileReadState.has('/old/file.txt')).toBe(true);
      expect(isFullFileRead(ctx.fileReadState.get('/old/file.txt')!)).toBe(
        false,
      );
      const resumed = createAttachmentContext('/old');
      restoreAttachmentTranscriptState(resumed, updated);
      expect(isFullFileRead(resumed.fileReadState.get('/old/file.txt')!)).toBe(
        false,
      );
    },
  );
});
