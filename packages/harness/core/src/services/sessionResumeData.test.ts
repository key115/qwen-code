/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SYNTHETIC_MODEL } from '../protocol/provider/request-converter.js';
import type {
  AssistantMessage,
  Message,
  SystemMessage,
} from '../protocol/transcript/message.js';
import {
  createSessionResumeWriterBinding,
  extractLastAssistantModelFromTranscript,
  selectHistoricalSessionResumePoint,
  selectSessionResumePoint,
  type SessionResumeData,
} from './sessionResumeData.js';
import { projectMessagesForTranscript } from './transcript/session-writer.js';
import type { ProjectedTranscriptSession } from './transcript/resume-projector.js';
import {
  TranscriptRepository,
  createBoundedResumeReadState,
  type ResumeTranscriptResult,
} from './transcript/repository.js';
import {
  beginResumeRead,
  type ResumeReadAttempt,
} from './transcript/resume-read-budget.js';
import type { Entry } from '../protocol/transcript/entry.js';
import { getLegacyWorktreeState } from './legacyWorktreeSessionState.js';

// 【補足】このファイルの役割: sessionResumeData.ts の単体テスト。
// sessionResumeData.ts は既存セッションを再開（--resume / /resume）またはフォークするときに、
// 会話ログ（transcript、JSONL 形式）から「どのメッセージまでを復元するか」「どのモデルを使うか」
// などのデータを組み立てるモジュール。主な呼び出し元は
// packages/harness/cli/src/utils/resumeSessionData.ts、cli/src/ui/hooks/useSessionResume.ts、
// cli/src/thread-manager/thread-session/threadSession.ts。
// 検証する関数:
// 1. createSessionResumeWriterBinding: 再開データと transcript 書き込み側（Writer）の状態を結び、
//    Writer が最新内容を読み直したときに再開データを安全に差し替える。
// 2. extractLastAssistantModelFromTranscript: 最後に実際に使われたモデル名を取り出す。
// 3. selectSessionResumePoint / selectHistoricalSessionResumePoint: 指定 UUID の時点まで巻き戻して再開する。
//
// 【補足】旧形式の worktree（git worktree で作業していたセッション）情報の読み込みをモック化する。
// importOriginal で本物のモジュールを読み込み、getLegacyWorktreeState だけを
// 「常に null（worktree なし）」を返す関数に置き換える部分モック。
vi.mock('./legacyWorktreeSessionState.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./legacyWorktreeSessionState.js')>();
  return { ...actual, getLegacyWorktreeState: vi.fn(async () => null) };
});

// 【補足】再開読み込みの試行（ResumeReadAttempt）は同時実行数などの予算を確保するハンドル。
// テストで開始したものをここに溜め、各テスト後に finish() で解放する。
// 【推測】解放しないと後続テストの beginResumeRead() が予算不足で待たされる。
// splice(0) は配列の全要素を取り出しつつ配列を空にするイディオム。
const attempts: ResumeReadAttempt[] = [];
afterEach(() => {
  for (const attempt of attempts.splice(0)) attempt.finish();
  vi.mocked(getLegacyWorktreeState).mockReset().mockResolvedValue(null);
});

// 【補足】指定モデル名のアシスタントメッセージを作るファクトリー。
// overrides で uuid やフラグ（isMeta 等）を上書きできる。Partial<T> は全プロパティを省略可能にした型。
function assistantMessage(
  model: string,
  overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
  return {
    type: 'assistant',
    uuid: `uuid-${model}`,
    timestamp: '2026-01-01T00:00:00.000Z',
    message: {
      type: 'message',
      role: 'assistant',
      stop_sequence: null,
      container: null,
      context_management: null,
      id: `msg-${model}`,

      model,
      stop_reason: 'end_turn',

      content: [],
    },
    ...overrides,
  };
}

// 【補足】会話圧縮（/compact）の境界を表すシステムメッセージを作る。
// postTokens を渡したときだけ compactMetadata に含める（条件付きスプレッド構文）。
function compactBoundary(postTokens?: number): SystemMessage {
  return {
    type: 'system',
    uuid: 'compact-boundary',
    timestamp: '2026-01-01T00:00:02.000Z',
    subtype: 'compact_boundary',
    content: 'Conversation compacted',
    level: 'info',
    isCompactSummary: true,
    compactMetadata: {
      trigger: 'manual',
      preTokens: 586_464,
      ...(postTokens === undefined ? {} : { postTokens }),
      messagesSummarized: 1_854,
    },
  };
}

// 【補足】メッセージ配列を実際の transcript 形式（JSONL の各行）に変換し、TranscriptRepository で
// 読み直して「再開時の読み込み結果（ResumeTranscriptResult）」を作るヘルパー。
// 本物の投影（projection）処理を通すことで、実際のファイルから再開した場合と同じ構造を得る。
// metadataEntries にはタイトル変更や実行時設定など、メッセージ以外の行を追加できる。
function resumeResult(
  messages: readonly Message[],
  attempt: ResumeReadAttempt,
  metadataEntries: readonly Entry[] = [],
): ResumeTranscriptResult {
  const repository = new TranscriptRepository();
  const entries = projectMessagesForTranscript(messages, {
    sessionId: 'session-1',
    cwd: '/workspace/project',
    entrypoint: 'cli',
  }).messages;
  const filePath = '/fixture/transcripts/session.jsonl';
  const projected = repository.resolveBuffer(
    filePath,
    Buffer.from(
      [...entries, ...metadataEntries]
        .map((entry) => JSON.stringify(entry) + '\n')
        .join(''),
    ),
    { sessionId: 'session-1' },
  );
  const state = repository.createResumeReadState(projected, 'session-1');
  return {
    filePath,
    sessionId: 'session-1',
    snapshot: state.snapshot,
    metadata: projected.index.metadata,
    messages: projected.messages,
    chain: projected.chain,
    fileHistorySnapshots: projected.fileHistorySnapshots,
    contentReplacements: projected.contentReplacements,
    worktreeStates: state.worktreeStates,
    writerState: state.writerState,
    runtimeTailUuid: state.runtimeTailUuid,
    attempt,
    retainedEntries: entries.length + metadataEntries.length,
    retainedMessageCount: entries.length,
    hasCompactBoundary: false,
  };
}

// 【補足】'old-model' / 'old-title' を持つ再開データ（SessionResumeData）と、その読み込み試行を作る。
// createSessionResumeWriterBinding のテストの共通前提。
async function bindingFixture() {
  const attempt = await beginResumeRead();
  attempts.push(attempt);
  const result = resumeResult([assistantMessage('old-model')], attempt);
  const data: SessionResumeData = {
    sessionId: result.sessionId,
    sessionPath: result.filePath,
    messages: [...result.messages],
    model: 'old-model',
    customTitle: 'old-title',
    fileHistorySnapshots: [],
    originalCwd: '/workspace/project',
    transcriptReadState: createBoundedResumeReadState(result),
    resumeAttempt: attempt,
  };
  return { data, attempt };
}

// 【補足】Writer バインディングの検証。onRefresh は「変更内容を準備するだけ」で、
// 返された commit() を呼んだときに初めて再開データへ反映する二段階方式になっている。
// 検証や非同期処理の途中で失敗しても、中途半端に書き換わった状態を残さないため。
describe('createSessionResumeWriterBinding', () => {
  // 【補足】1. onRefresh 直後はまだ data が一切変わっていない（previous と等しい）。
  // 2. commit() 後は新しいメッセージ・タイトル・実行時設定（モデル、推論強度、コンテキスト長）が反映される。
  // 3. messages 配列は新しい配列に差し替えず、同じ配列オブジェクトの中身を入れ替える（toBe で同一性を確認）。
  //    UI など他の箇所が同じ配列を参照しているため、参照が変わると更新が伝わらなくなる。
  it('prepares metadata without publishing and commits while preserving wired message identity', async () => {
    const { data, attempt } = await bindingFixture();
    const messages = data.messages;
    const previous = { ...data, messages: [...data.messages] };
    const fresh = resumeResult([assistantMessage('new-model')], attempt, [
      {
        type: 'custom-title',
        sessionId: data.sessionId,
        customTitle: 'new-title',
      },
      {
        type: 'runtime-config',
        sessionId: data.sessionId,
        timestamp: 1,
        model: 'configured-model',
        reasoningEffort: 'high',
        contextWindow: 128_000,
        generation: null,
      },
    ]);
    const state = createBoundedResumeReadState(fresh);
    const binding = createSessionResumeWriterBinding(
      data,
      '/workspace/project',
    )!;
    const commit = await binding.onRefresh(fresh, state);
    expect(data).toEqual(previous);
    expect(data.messages).toBe(messages);
    commit();
    expect(data.messages).toBe(messages);
    expect(data.messages).toEqual(fresh.messages);
    expect(data).toMatchObject({
      customTitle: 'new-title',
      model: 'configured-model',
      reasoningEffort: 'high',
      contextWindow: 128_000,
      generation: null,
    });
    expect(data.transcriptReadState).toBe(state);
    expect(data.resumeAttempt).toBe(attempt);
  });

  // 【補足】旧 worktree 情報が別プロジェクトを指していた場合、onRefresh は
  // 'The session project changed during resume' で失敗し、data は一切変更されないこと。
  it('leaves all wired data unchanged when asynchronous legacy worktree validation fails', async () => {
    const { data, attempt } = await bindingFixture();
    const previous = { ...data, messages: [...data.messages] };
    const messages = data.messages;
    vi.mocked(getLegacyWorktreeState).mockResolvedValue({
      originalCwd: '/workspace/other',
      worktreePath: '/workspace/other/worktree',
      worktreeName: 'feature',
      sessionId: data.sessionId,
    });
    const fresh = resumeResult([assistantMessage('new-model')], attempt);
    await expect(
      createSessionResumeWriterBinding(data, '/workspace/project')!.onRefresh(
        fresh,
        createBoundedResumeReadState(fresh),
      ),
    ).rejects.toThrow('The session project changed during resume');
    expect(data.messages).toBe(messages);
    expect(data).toEqual(previous);
  });

  // 【補足】active-leaf（会話ツリーの現在位置）が明示的に null の場合は「巻き戻して空にした」正当な状態。
  // commit 後にメッセージが空になり、Writer の親 UUID も null になる。
  // データ欠損と誤解して古い履歴を残してはいけない。
  it('keeps a legal explicitly empty active leaf rather than treating it as cleared history', async () => {
    const { data, attempt } = await bindingFixture();
    const fresh = resumeResult([assistantMessage('old-model')], attempt, [
      {
        type: 'active-leaf',
        sessionId: data.sessionId,
        leafUuid: null,
        explicit: true,
        rewound: true,
        timestamp: 1,
      },
    ]);
    const messages = data.messages;
    const commit = await createSessionResumeWriterBinding(
      data,
      '/workspace/project',
    )!.onRefresh(fresh, createBoundedResumeReadState(fresh));
    expect(data.messages).toHaveLength(1);
    commit();
    expect(data.messages).toBe(messages);
    expect(data.messages).toEqual([]);
    expect(data.transcriptReadState?.writerState.mainParentUuid).toBeNull();
  });

  // 【補足】整合しない「コールド」バインディング（読み込み状態が無い、またはメッセージ末尾が
  // 読み込み状態と一致しない）は 'unsafe' エラーで拒否する。
  // その場合でも resumeAttempt（後片付けの責任を持つハンドル）は data に残り、まだ有効であること
  // （check() が例外を投げない）を確認する。失うと試行を解放できなくなる。
  it.each([false, true])(
    'rejects an invalid cold binding without losing its cleanup owner (missing state: %s)',
    async (missing) => {
      const { data, attempt } = await bindingFixture();
      if (missing) data.transcriptReadState = undefined;
      else data.messages = [];
      expect(
        () => createSessionResumeWriterBinding(data, '/workspace/project'),
      ).toThrow('Transcript resume failed: unsafe.');
      expect(data.resumeAttempt).toBe(attempt);
      attempt.check();
    },
  );
});

// 【補足】再開時に使うモデルを決めるため、transcript から最後の「本物の」アシスタント応答のモデル名を探す。
describe('extractLastAssistantModelFromTranscript', () => {
  // 【補足】複数ある場合は最後（最新）のものを返す。
  it('returns the model from the last real assistant response', () => {
    const messages: Message[] = [
      assistantMessage('older-model'),
      {
        type: 'user',
        uuid: 'user-1',
        timestamp: '2026-01-01T00:00:01.000Z',
        message: { role: 'user', content: 'hello' },
      },
      assistantMessage('latest-model'),
    ];

    expect(extractLastAssistantModelFromTranscript(messages)).toBe(
      'latest-model',
    );
  });

  // 【補足】圧縮要約・メタ情報・合成メッセージ（SYNTHETIC_MODEL）・API エラー表示用のメッセージは
  // 実際のモデル応答ではないため除外し、その前の 'real-model' を返す。
  it('skips meta, compact summary, synthetic, and API error assistant entries', () => {
    const messages: Message[] = [
      assistantMessage('real-model'),
      assistantMessage('compact-model', { isCompactSummary: true }),
      assistantMessage('meta-model', { isMeta: true }),
      assistantMessage(SYNTHETIC_MODEL),
      assistantMessage('api-error-model', { isApiErrorMessage: true }),
    ];

    expect(extractLastAssistantModelFromTranscript(messages)).toBe(
      'real-model',
    );
  });

  // 【補足】空白だけのモデル名や合成メッセージしかない場合は undefined（呼び出し側が既定モデルを使う）。
  it('returns undefined when no real assistant model exists', () => {
    const messages: Message[] = [
      {
        type: 'user',
        uuid: 'user-1',
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: 'hello' },
      },
      assistantMessage('   '),
      assistantMessage(SYNTHETIC_MODEL),
    ];

    expect(extractLastAssistantModelFromTranscript(messages)).toBeUndefined();
  });
});

// 【補足】指定したメッセージ UUID（resumeSessionAt）までに会話を切り詰めて再開する処理の検証。
// --resume-drops-turn は「切り捨てる範囲が、宣言したユーザーのターン 1 つ分だけであること」を
// 保証するためのオプションで、想定外のメッセージが含まれていれば拒否する。
describe('selectSessionResumePoint', () => {
  // 【補足】選択した UUID（firstAssistant）までのメッセージだけが残る。
  // 一方、ファイル変更のチェックポイント履歴（fileHistorySnapshots）は切り詰めず全件保持する
  // （後から巻き戻し先を選べるようにするため）。
  it('keeps messages through the selected UUID and preserves checkpoint history', () => {
    const firstUser: Message = {
      type: 'user',
      uuid: 'user-1',
      timestamp: '2026-01-01T00:00:00.000Z',
      message: { role: 'user', content: 'first' },
    };
    const firstAssistant = assistantMessage('first-model');
    const secondUser: Message = {
      type: 'user',
      uuid: 'user-2',
      timestamp: '2026-01-01T00:00:02.000Z',
      message: { role: 'user', content: 'second' },
    };
    const secondAssistant = assistantMessage('second-model');

    const selected = selectSessionResumePoint(
      [firstUser, firstAssistant, secondUser, secondAssistant],
      [
        {
          messageId: firstUser.uuid,
          timestamp: new Date('2026-01-01T00:00:00.000Z'),
          trackedFileBackups: {},
        },
        {
          messageId: secondUser.uuid,
          timestamp: new Date('2026-01-01T00:00:02.000Z'),
          trackedFileBackups: {},
        },
      ],
      firstAssistant.uuid,
    );

    expect(selected.messages.map((message) => message.uuid)).toEqual([
      firstUser.uuid,
      firstAssistant.uuid,
    ]);
    expect(
      selected.fileHistorySnapshots?.map((snapshot) => snapshot.messageId),
    ).toEqual([firstUser.uuid, secondUser.uuid]);
  });

  // 【補足】存在しない UUID を指定するとエラーになる。
  it('rejects a UUID outside the selected conversation', () => {
    expect(() =>
      selectSessionResumePoint([assistantMessage('only-model')], [], 'missing'),
    ).toThrow('Resume point "missing" was not found.');
  });

  // 【補足】切り捨て範囲が宣言されたユーザーターン（droppedUser）とその応答だけなら受け入れる。
  it('accepts a discarded turn that matches --resume-drops-turn', () => {
    const keptAssistant = assistantMessage('kept-model', {
      uuid: '11111111-1111-4111-8111-111111111111',
    });
    const droppedUser: Message = {
      type: 'user',
      uuid: '22222222-2222-4222-8222-222222222222',
      timestamp: '2026-01-01T00:00:01.000Z',
      message: { role: 'user', content: 'discard me' },
      origin: { kind: 'human' },
    };
    const droppedAssistant = assistantMessage('dropped-model', {
      uuid: '33333333-3333-4333-8333-333333333333',
    });

    expect(() =>
      selectSessionResumePoint(
        [keptAssistant, droppedUser, droppedAssistant],
        [],
        keptAssistant.uuid,
        droppedUser.uuid,
      ),
    ).not.toThrow();
  });

  // 【補足】CLI が自動で差し込むスキル一覧・エージェント一覧の添付（"furniture" = 付随的な定型データ）は
  // 切り捨て範囲に含まれていても問題ないとして受け入れる。
  it('accepts CLI-generated skill and agent listing furniture in the discarded turn', () => {
    const keptAssistant = assistantMessage('kept-model', {
      uuid: '11111111-1111-4111-8111-111111111111',
    });
    const droppedUser: Message = {
      type: 'user',
      uuid: '22222222-2222-4222-8222-222222222222',
      timestamp: '2026-01-01T00:00:01.000Z',
      message: { role: 'user', content: 'discard me' },
      origin: { kind: 'human' },
    };
    const skillListing: Message = {
      type: 'attachment',
      uuid: '33333333-3333-4333-8333-333333333333',
      timestamp: '2026-01-01T00:00:02.000Z',
      attachment: { type: 'skill_listing' },
    };
    const agentListing: Message = {
      type: 'attachment',
      uuid: '44444444-4444-4444-8444-444444444444',
      timestamp: '2026-01-01T00:00:03.000Z',
      attachment: { type: 'agent_listing_delta' },
    };

    expect(() =>
      selectSessionResumePoint(
        [keptAssistant, droppedUser, skillListing, agentListing],
        [],
        keptAssistant.uuid,
        droppedUser.uuid,
      ),
    ).not.toThrow();
  });

  // 【補足】ファイル添付など意味のある添付が切り捨て範囲にある場合は拒否する（ユーザー入力を黙って消さない）。
  it('still rejects non-furniture attachments in the discarded turn', () => {
    const keptAssistant = assistantMessage('kept-model', {
      uuid: '11111111-1111-4111-8111-111111111111',
    });
    const droppedUser: Message = {
      type: 'user',
      uuid: '22222222-2222-4222-8222-222222222222',
      timestamp: '2026-01-01T00:00:01.000Z',
      message: { role: 'user', content: 'discard me' },
      origin: { kind: 'human' },
    };
    const fileAttachment: Message = {
      type: 'attachment',
      uuid: '33333333-3333-4333-8333-333333333333',
      timestamp: '2026-01-01T00:00:02.000Z',
      attachment: { type: 'file' },
    };

    expect(() =>
      selectSessionResumePoint(
        [keptAssistant, droppedUser, fileAttachment],
        [],
        keptAssistant.uuid,
        droppedUser.uuid,
      ),
    ).toThrow(
      'Resume rejected by --resume-drops-turn: range contains a non-furniture attachment;',
    );
  });

  // 【補足】宣言したターン以外のユーザー入力（例: 後からキューに入った新しい依頼）が範囲内にあれば拒否する。
  it('rejects truncation when another user entry arrived in the discarded range', () => {
    const keptAssistant = assistantMessage('kept-model', {
      uuid: '11111111-1111-4111-8111-111111111111',
    });
    const droppedUser: Message = {
      type: 'user',
      uuid: '22222222-2222-4222-8222-222222222222',
      timestamp: '2026-01-01T00:00:01.000Z',
      message: { role: 'user', content: 'discard me' },
    };
    const queuedUser: Message = {
      type: 'user',
      uuid: '33333333-3333-4333-8333-333333333333',
      timestamp: '2026-01-01T00:00:02.000Z',
      message: { role: 'user', content: 'new work' },
    };

    expect(() =>
      selectSessionResumePoint(
        [keptAssistant, droppedUser, queuedUser],
        [],
        keptAssistant.uuid,
        droppedUser.uuid,
      ),
    ).toThrow(
      'Resume rejected by --resume-drops-turn: range contains a user entry not attributable to the declared turn;',
    );
  });

  // 【補足】タスク完了通知など外部由来のユーザーエントリが範囲内にあれば拒否する。
  it('rejects an externally sourced task notification in the discarded range', () => {
    const keptAssistant = assistantMessage('kept-model', {
      uuid: '11111111-1111-4111-8111-111111111111',
    });
    const droppedUser: Message = {
      type: 'user',
      uuid: '22222222-2222-4222-8222-222222222222',
      timestamp: '2026-01-01T00:00:01.000Z',
      message: { role: 'user', content: 'discard me' },
    };
    const notification: Message = {
      type: 'user',
      uuid: '33333333-3333-4333-8333-333333333333',
      timestamp: '2026-01-01T00:00:02.000Z',
      message: { role: 'user', content: '<task-notification />' },
      origin: { kind: 'task-notification' },
    };

    expect(() =>
      selectSessionResumePoint(
        [keptAssistant, droppedUser, notification],
        [],
        keptAssistant.uuid,
        droppedUser.uuid,
      ),
    ).toThrow(
      'Resume rejected by --resume-drops-turn: range contains an externally-sourced user entry;',
    );
  });
});

// 【補足】完全な履歴（圧縮前を含む系譜 chain）から再開点を選ぶ「コールド再開」の検証。
describe('selectHistoricalSessionResumePoint', () => {
  // 【補足】圧縮境界より前の UUID を選べば圧縮前の生の会話（oldUser, oldAssistant）が、
  // 境界より後を選べば「境界 + 要約 + その後の応答」が返る。
  // つまり圧縮前の時点にも戻って再開できることを確認する。
  it('selects runtime state on either side of a Compact Boundary', () => {
    const oldUser: Message = {
      type: 'user',
      uuid: 'old-user',
      timestamp: '2026-01-01T00:00:00.000Z',
      message: { role: 'user', content: 'old prompt' },
    };
    const oldAssistant = assistantMessage('old-model', {
      uuid: 'old-assistant',
    });
    const boundary = compactBoundary(100);
    const summary: Message = {
      type: 'user',
      uuid: 'compact-summary',
      timestamp: '2026-01-01T00:00:03.000Z',
      isCompactSummary: true,
      message: { role: 'user', content: 'summary' },
    };
    const postAssistant = assistantMessage('post-model', {
      uuid: 'post-assistant',
    });
    const chain = projectMessagesForTranscript(
      [oldUser, oldAssistant, boundary, summary, postAssistant],
      {
        sessionId: 'session-1',
        cwd: '/workspace',
        entrypoint: 'cli',
        preserveTimestamps: true,
      },
    ).messages;
    const session = {
      chain,
      fileHistorySnapshots: [],
    } as unknown as ProjectedTranscriptSession;

    expect(
      selectHistoricalSessionResumePoint(
        session,
        oldAssistant.uuid,
      ).messages.map((message) => message.uuid),
    ).toEqual([oldUser.uuid, oldAssistant.uuid]);
    expect(
      selectHistoricalSessionResumePoint(
        session,
        postAssistant.uuid,
      ).messages.map((message) => message.uuid),
    ).toEqual([boundary.uuid, summary.uuid, postAssistant.uuid]);
  });
});
