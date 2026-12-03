/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  beginResumeRead,
  ForkSessionService,
  createBoundedResumeReadState,
  TranscriptStore,
} from '@qwen-code/core';
import { buildResumedSessionData } from './resumeSessionData.js';

// 【補足】このファイルの役割: buildResumedSessionData()（./resumeSessionData.ts）の単体テスト。
// この関数は再開対象として解決済みのトランスクリプト（会話履歴の JSONL ファイル）から、
// セッション再開用データ SessionResumeData を組み立てる（呼び出し元: startup/rootCommandHandler.ts、
// headless/sessionResume.ts）。ここでは次の 2 点を検証する:
//   1. 通常再開で「範囲を限定して読み込んだ候補（bounded candidate）」と再開地点の指定を保ったまま、
//      トランスクリプト全体の再読み込み（resolveSession）をしないこと。
//   2. フォーク再開でミラー（sessionMirror）指定時だけ、複製したトランスクリプト行を戻り値に含めること。

// 【補足】resumeSessionAt が undefined（末尾から再開）と 'answer'（その UUID のメッセージ地点で再開）の 2 通りを試す。
// 手順:
//   1. 一時ディレクトリに user → assistant の 2 行の JSONL トランスクリプトを書く。
//   2. readForResume() で再開候補（candidate）を作る。beginResumeRead() の attempt は再開中を表すハンドル。
//   3. resolveSession（全体読み込み）は呼ばれたら失敗するようにモックし、「全体を読まないこと」を検出できるようにする。
//   4. buildResumedSessionData() の結果が同じ attempt を引き継ぎ、メッセージと再開地点を保持することを確認する。
// finally で attempt の終了・ストアのクローズ・一時ディレクトリの削除を必ず行う（Java の try-finally と同じ）。
it.each([undefined, 'answer'])(
  'preserves bounded candidate and historical selection (%s)',
  async (resumeSessionAt) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'headless-resume-'));
    const file = path.join(dir, 'session.jsonl');
    const store = new TranscriptStore();
    const attempt = await beginResumeRead();
    try {
      const base = { sessionId: 'source', timestamp: '2026-10-28T00:00:00Z' };
      await fs.writeFile(
        file,
        [
          {
            ...base,
            type: 'user',
            uuid: 'prompt',
            parentUuid: null,
            message: { role: 'user', content: 'hello' },
          },
          {
            ...base,
            type: 'assistant',
            uuid: 'answer',
            parentUuid: 'prompt',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'answer' }],
              stop_reason: 'end_turn',
            },
          },
        ]
          .map((entry) => JSON.stringify(entry))
          .join('\n'),
      );
      // 【補足】末尾の `!` は「null/undefined ではない」と型チェッカーに伝える非 null アサーション。
      const candidate = (await store
        .repository()
        .readForResume(file, { sessionId: 'source', attempt }))!;
      const fullRead = vi
        .spyOn(store.repository(), 'resolveSession')
        .mockRejectedValue(new Error('unbounded read'));
      const data = await buildResumedSessionData(
        {
          transcriptStore: store,
          sessionId: 'source',
          sessionArtifactProjectRoot: dir,
        },
        {
          sessionPath: file,
          sessionInfo: { id: 'source' },
          messages: [...candidate.messages],
          fileHistorySnapshots: [],
          resumeCandidate: candidate,
          resumeAttempt: attempt,
          transcriptReadState: createBoundedResumeReadState(candidate),
        } as unknown as Parameters<typeof buildResumedSessionData>[1],
        { resumeSessionAt },
      );
      expect(data.resumeCandidate?.attempt).toBe(attempt);
      expect(data.transcriptReadState?.attempt).toBe(attempt);
      expect(data.messages.map((m) => m.uuid)).toEqual(['prompt', 'answer']);
      expect(data.resumeCandidate?.resumeSessionAt).toBe(resumeSessionAt);
      expect(fullRead).not.toHaveBeenCalled();
    } finally {
      attempt.finish();
      await store.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  },
);

// 【補足】フォーク再開（forkSession: true）では ForkSessionService.createFork() が元セッションを複製する。
// 実際のファイル複製は不要なので prototype をスパイしてダミーの結果を返し、
// sessionMirror が true のときだけ forkTranscriptEntries に複製行が入ることを確認する。
// `as never` は部分的なオブジェクトを任意の型として渡すためのテスト用の型回避。
it.each([false, true])(
  'retains raw fork entries only for a mirror (%s)',
  async (sessionMirror) => {
    const entries = [{ type: 'custom-title', customTitle: 'Fork' }];
    const create = vi
      .spyOn(ForkSessionService.prototype, 'createFork')
      .mockResolvedValue({
        sessionId: 'target',
        sessionPath: '/tmp/target.jsonl',
        entries,
        messages: [],
      } as never);
    const store = new TranscriptStore();
    try {
      const data = await buildResumedSessionData(
        {
          transcriptStore: store,
          sessionId: 'target',
          sessionArtifactProjectRoot: '/tmp',
        },
        {
          sessionInfo: { id: 'source' },
          sessionPath: '/tmp/source.jsonl',
        } as never,
        { forkSession: true, sessionMirror },
      );
      expect(data.forkTranscriptEntries).toEqual(
        sessionMirror ? entries : undefined,
      );
    } finally {
      create.mockRestore();
      await store.close();
    }
  },
);
