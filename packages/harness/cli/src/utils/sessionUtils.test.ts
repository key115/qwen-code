/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ENV_CONFIG_DIR } from '@qwen-code/core';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  initializeI18nService,
  resetI18nService,
} from '../../../core/src/i18n/index.js';
import {
  type AssistantMessage,
  cloneUsage,
  CompressionStatus,
  type Config,
  CoreToolCallStatus,
  GLOB_DISPLAY_NAME,
  GREP_DISPLAY_NAME,
  INTERRUPT_MESSAGE,
  INTERRUPT_MESSAGE_FOR_TOOL_USE,
  type SystemMessage,
  TranscriptStore,
  TranscriptRepository,
  beginResumeRead,
  WRITE_FILE_DISPLAY_NAME,
  getSessionTranscriptPath,
  _resetConfigHomeDirCache,
  type UserMessage,
  type Message as RuntimeMessage,
} from '@qwen-code/core';
import {
  SessionSelector,
  convertMessagesToHistoryFormats,
  convertMessagesToIdentifiedHistoryFormats,
  extractFirstUserMessage,
  formatRelativeTime,
} from './sessionUtils.js';

// 【補足】このファイルの役割: sessionUtils.ts の単体テスト。対象は次の 4 つ:
//   - SessionSelector: 保存済みセッション（トランスクリプト = 会話履歴 JSONL）の一覧取得・検索・再開対象の解決。
//     セッション一覧画面（ui/hooks/useSessionBrowser.ts）や --resume / --continue（utils/sessions.ts）から使われる。
//   - extractFirstUserMessage: 一覧に表示する「最初のユーザー発言」を取り出す。
//   - formatRelativeTime: 「5 minutes ago」のような相対時刻表示。
//   - convertMessagesToHistoryFormats: トランスクリプトのメッセージを、再開時に画面へ再描画する UI 履歴
//     （HistoryItem）に変換する。ui/hooks/useSessionResume.ts から使われる。
// 実ファイルを使うテストでは、HOME と設定ディレクトリを一時ディレクトリに向けて実ユーザーの ~/.qwen を触らない。
let tempHomeDir: string;
let projectRoot: string;
let config: Config;

// 【補足】全テスト共通の準備。i18n（多言語化）サービスを初期化し（相対時刻やエラーメッセージの翻訳に必要）、
// 一時ホームとプロジェクトディレクトリを作る。config は SessionSelector が使う 3 メソッドだけのフェイク。
beforeEach(async () => {
  initializeI18nService();
  tempHomeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-utils-'));
  projectRoot = path.join(tempHomeDir, 'workspace');
  await fs.mkdir(projectRoot, { recursive: true });
  vi.stubEnv('HOME', tempHomeDir);
  vi.stubEnv(ENV_CONFIG_DIR, path.join(tempHomeDir, '.qwen'));
  _resetConfigHomeDirCache();
  config = {
    getProjectRoot: () => projectRoot,
    getSessionArtifactProjectRoot: () => projectRoot,
    getSessionId: () => 'current-session-id',
  } as Partial<Config> as Config;
});

afterEach(async () => {
  resetI18nService();
  vi.unstubAllEnvs();
  _resetConfigHomeDirCache();
  await fs.rm(tempHomeDir, { recursive: true, force: true });
});

// 【補足】トランスクリプト形式のユーザー/アシスタントメッセージを作るヘルパー。uuid は毎回ランダム。
function makeUserMessage(
  sessionId: string,
  content: string,
  timestamp: string,
): UserMessage {
  return {
    type: 'user',
    uuid: randomUUID(),
    timestamp,
    sessionId,
    message: {
      role: 'user',
      content,
    },
  };
}

function makeAssistantMessage(
  sessionId: string,
  content: string,
  timestamp: string,
): AssistantMessage {
  return {
    type: 'assistant',
    uuid: randomUUID(),
    timestamp,
    sessionId,
    message: {
      id: randomUUID(),
      type: 'message',
      role: 'assistant',
      stop_sequence: null,
      container: null,
      context_management: null,

      model: 'test-model',
      stop_reason: 'end_turn',

      usage: { ...cloneUsage(), input_tokens: 1, output_tokens: 2 },
      content: [{ type: 'text', text: content }],
    },
  };
}

// 【補足】本物の TranscriptStore でトランスクリプトファイルを作る。user → assistant の 2 メッセージに加え、
// 任意でタイトル（customTitle / aiTitle）、要約（summary）、最後のプロンプト（lastPrompt）、作業ディレクトリを記録し、
// mtime を指定すると更新時刻を変えて一覧の並び順（新しい順）を制御できる。
async function writeTranscriptSession(
  sessionId: string,
  options: {
    userText: string;
    assistantText: string;
    userTimestamp: string;
    assistantTimestamp: string;
    customTitle?: string;
    aiTitle?: string;
    summary?: string;
    lastPrompt?: string;
    directories?: string[];
    mtime?: Date;
  },
) {
  const filePath = getSessionTranscriptPath(projectRoot, sessionId);
  const writer = await new TranscriptStore().acquireSessionWriter({
    filePath,
    sessionId,
    cwd: projectRoot,
    entrypoint: 'cli',
    version: '1.0.0',
  });

  const leafUuid = await writer.recordMessages([
    makeUserMessage(sessionId, options.userText, options.userTimestamp),
    makeAssistantMessage(
      sessionId,
      options.assistantText,
      options.assistantTimestamp,
    ),
  ]);

  if (options.customTitle) {
    await writer.recordCustomTitle(options.customTitle);
  }
  if (options.aiTitle) {
    await writer.recordAiTitle(options.aiTitle);
  }
  if (options.summary && leafUuid) {
    await writer.recordSummary(leafUuid, options.summary);
  }
  if (options.lastPrompt) {
    await writer.recordLastPrompt(options.lastPrompt);
  }
  if (options.directories) {
    await writer.recordWorkspaceDirectories(options.directories);
  }

  await writer.close();

  if (options.mtime) {
    await fs.utimes(filePath, options.mtime, options.mtime);
  }
}

// 【補足】セッションの一覧・検索・再開対象の解決を検証するグループ。
describe('SessionSelector', () => {
  // 【補足】git worktree 内で実行中でも、トランスクリプトは元プロジェクト（getSessionArtifactProjectRoot）側から探すこと。
  // worktree のパスで探すと、過去のセッションが一覧に出なくなってしまう。
  it('discovers sessions from the stable artifact root while running in a worktree', async () => {
    const worktreeCwd = path.join(tempHomeDir, 'worktree');
    await fs.mkdir(worktreeCwd, { recursive: true });
    await writeTranscriptSession('session-artifact-root', {
      userText: 'Artifact root session',
      assistantText: 'Artifact root reply',
      userTimestamp: '2026-04-14T10:00:00.000Z',
      assistantTimestamp: '2026-04-14T10:00:05.000Z',
    });
    config = {
      getProjectRoot: () => worktreeCwd,
      getSessionArtifactProjectRoot: () => projectRoot,
      getSessionId: () => 'current-session-id',
    } as Partial<Config> as Config;

    const sessions = await new SessionSelector(config).listSessions();

    expect(sessions.map((session) => session.id)).toEqual([
      'session-artifact-root',
    ]);
  });

  // 【補足】一覧は更新時刻の新しい順で、index は 1 始まり。表示名は customTitle があればそれ、なければ最初の発言。
  // includeFullContent: true のときだけメッセージ本文（role と content）も含める。
  it('lists transcript sessions', async () => {
    await writeTranscriptSession('session-1', {
      userText: 'First session',
      assistantText: 'First reply',
      userTimestamp: '2026-04-14T10:00:00.000Z',
      assistantTimestamp: '2026-04-14T10:00:05.000Z',
      mtime: new Date('2026-04-14T10:01:00.000Z'),
    });
    await writeTranscriptSession('session-2', {
      userText: 'Second session',
      assistantText: 'Second reply',
      userTimestamp: '2026-04-14T11:00:00.000Z',
      assistantTimestamp: '2026-04-14T11:00:05.000Z',
      customTitle: 'Custom title',
      directories: [projectRoot, path.join(projectRoot, 'pkg')],
      mtime: new Date('2026-04-14T11:01:00.000Z'),
    });

    const selector = new SessionSelector(config);
    const sessions = await selector.listSessions({ includeFullContent: true });

    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toMatchObject({
      id: 'session-2',
      displayName: 'Custom title',
      firstUserMessage: 'Second session',
      directories: [projectRoot, path.join(projectRoot, 'pkg')],
      index: 1,
    });
    expect(sessions[1]).toMatchObject({
      id: 'session-1',
      displayName: 'First session',
      firstUserMessage: 'First session',
      index: 2,
    });
    expect(sessions[0]?.messages).toEqual([
      { role: 'user', content: 'Second session' },
      { role: 'assistant', content: 'Second reply' },
    ]);
  });

  // 【補足】セッション選択画面向けに「現在のプロジェクト」と「すべて」の 2 つのスコープを返す。
  // 一覧の段階ではメタデータのみ（isMetadataOnly: true、messageCount: 0）で軽量に読み、
  // 選択された時点で resolveSelectedSession() が本文を読み込む（遅延読み込み）。2 つのスコープは別オブジェクトであること。
  // resumeAttempt.finish() は再開用の読み取りハンドルを解放する後片付け。
  it('lists current and all session scopes for the picker', async () => {
    await writeTranscriptSession('session-1', {
      userText: 'Scoped session',
      assistantText: 'Scoped reply',
      userTimestamp: '2026-04-14T10:00:00.000Z',
      assistantTimestamp: '2026-04-14T10:00:05.000Z',
      mtime: new Date('2026-04-14T10:01:00.000Z'),
    });

    const selector = new SessionSelector(config);
    const scopes = await selector.listSessionScopes();

    expect(scopes.current.map((session) => session.id)).toEqual(['session-1']);
    expect(scopes.all.map((session) => session.id)).toEqual(['session-1']);
    expect(scopes.current[0]).not.toBe(scopes.all[0]);
    expect(scopes.current[0]).toMatchObject({
      displayName: 'Scoped session',
      messageCount: 0,
      isMetadataOnly: true,
    });

    const resolved = await selector.resolveSelectedSession(scopes.current[0]!);
    expect(resolved.sessionInfo).toMatchObject({
      displayName: 'Scoped session',
      messageCount: 2,
      isMetadataOnly: false,
    });
    expect(resolved.messages).toHaveLength(2);
    resolved.resumeAttempt?.finish();
  });

  // 【補足】表示名の優先順位の確認: 最後のプロンプト（lastPrompt）が要約（summary）より優先される。
  // ユーザーが最近何をしていたかの方が、セッションを見分けやすいため。
  it('surfaces last prompt as display name before summary fallback', async () => {
    await writeTranscriptSession('session-preview', {
      userText: 'Initial session question',
      assistantText: 'Initial reply',
      userTimestamp: '2026-04-14T11:00:00.000Z',
      assistantTimestamp: '2026-04-14T11:00:05.000Z',
      summary: 'Summary title',
      lastPrompt: 'Latest active task',
      mtime: new Date('2026-04-14T11:01:00.000Z'),
    });

    const selector = new SessionSelector(config);
    const [session] = await selector.listSessions();

    expect(session).toMatchObject({
      displayName: 'Latest active task',
      summary: 'Summary title',
      lastPrompt: 'Latest active task',
    });
  });

  // 【補足】findSession() はセッション ID でも、一覧の番号（'1' = 最新）でも見つけられる。
  // `qwen --resume 1` のような指定を支える。
  it('finds transcript sessions by uuid and index', async () => {
    await writeTranscriptSession('session-a', {
      userText: 'Older session',
      assistantText: 'Older reply',
      userTimestamp: '2026-04-14T09:00:00.000Z',
      assistantTimestamp: '2026-04-14T09:00:05.000Z',
      mtime: new Date('2026-04-14T09:01:00.000Z'),
    });
    await writeTranscriptSession('session-b', {
      userText: 'Newer session',
      assistantText: 'Newer reply',
      userTimestamp: '2026-04-14T10:00:00.000Z',
      assistantTimestamp: '2026-04-14T10:00:05.000Z',
      mtime: new Date('2026-04-14T10:01:00.000Z'),
    });

    const selector = new SessionSelector(config);

    const byUuid = await selector.findSession('session-b');
    expect(byUuid.id).toBe('session-b');

    const byIndex = await selector.findSession('1');
    expect(byIndex.id).toBe('session-b');
  });

  // 【補足】resolveLatestSession()（--continue 相当）は最新のセッションを返し、その際に全体読み込み
  // （TranscriptRepository.resolveSession）を使わないこと（範囲を限定した高速な読み込み経路を使うこと）をスパイで確認する。
  // resolveSession(id) では指定したセッションを解決できる。
  it('resolves the most recent transcript session and a specific transcript session', async () => {
    await writeTranscriptSession('session-1', {
      userText: 'Older session',
      assistantText: 'Older reply',
      userTimestamp: '2026-04-14T09:00:00.000Z',
      assistantTimestamp: '2026-04-14T09:00:05.000Z',
      mtime: new Date('2026-04-14T09:01:00.000Z'),
    });
    await writeTranscriptSession('session-2', {
      userText: 'Latest session',
      assistantText: 'Latest reply',
      userTimestamp: '2026-04-14T10:00:00.000Z',
      assistantTimestamp: '2026-04-14T10:00:05.000Z',
      mtime: new Date('2026-04-14T10:01:00.000Z'),
    });

    const selector = new SessionSelector(config);

    const legacyResolve = vi.spyOn(
      TranscriptRepository.prototype,
      'resolveSession',
    );
    const latest = await selector.resolveLatestSession();
    expect(legacyResolve).not.toHaveBeenCalled();
    legacyResolve.mockRestore();
    expect(latest.sessionInfo.id).toBe('session-2');
    expect(latest.displayInfo).toContain('Latest session');
    expect(latest.messages?.map((message) => message.type)).toEqual([
      'user',
      'assistant',
    ]);

    latest.resumeAttempt?.finish();
    const exact = await selector.resolveSession('session-1');
    exact.resumeAttempt?.finish();
    expect(exact.sessionInfo.id).toBe('session-1');
  });

  // 【補足】再開用の読み取りは同時に 1 つしか走らない（beginResumeRead() がロックのように働く）。
  // 手順:
  //   1. blocker で読み取り枠を占有し、resolveSelectedSession() を待ち行列（queue）に入れる。
  //   2. AbortSignal に 'abort' リスナーが登録された＝待ち行列に入った瞬間を、addEventListener のスパイで検出する。
  //   3. controller.abort() で中断し、'cancelled' で reject されることを確認する。
  //   4. blocker を解放した後、次の再開が正常に行える（ロックが残っていない）ことを確認する。
  // `.bind()` は元の addEventListener を this 付きで保存し、スパイ内から本物を呼ぶため。
  it('cancels a queued selected-session read and leaves the next resume usable', async () => {
    await writeTranscriptSession('queued-session', {
      userText: 'Queued history',
      assistantText: 'Reply',
      userTimestamp: '2026-04-14T10:00:00.000Z',
      assistantTimestamp: '2026-04-14T10:00:05.000Z',
    });
    const selector = new SessionSelector(config);
    const {
      current: [session],
    } = await selector.listSessionScopes();
    const blocker = await beginResumeRead();
    const controller = new AbortController();
    let enteredQueue!: () => void;
    const queued = new Promise<void>((resolve) => {
      enteredQueue = resolve;
    });
    const addListener = controller.signal.addEventListener.bind(
      controller.signal,
    );
    vi.spyOn(controller.signal, 'addEventListener').mockImplementation(
      (...args) => {
        addListener(...args);
        if (args[0] === 'abort') enteredQueue();
      },
    );
    const pending = selector.resolveSelectedSession(
      session!,
      controller.signal,
    );
    const rejected = pending.catch(() => undefined);
    try {
      await queued;
      controller.abort();
      await expect(pending).rejects.toThrow('cancelled');
    } finally {
      blocker.finish();
      await rejected;
    }
    const next = await selector.resolveSelectedSession(session!);
    try {
      expect(next.messages).toHaveLength(2);
      next.resumeAttempt?.check();
    } finally {
      next.resumeAttempt?.finish();
    }
  });

  // 【補足】エラーコードの確認: セッションが 1 件もなければ NO_SESSIONS_FOUND、
  // 存在しない ID や 'latest' のような文字列は INVALID_SESSION_IDENTIFIER。
  it('throws transcript-backed session errors', async () => {
    const selector = new SessionSelector(config);

    await expect(selector.resolveLatestSession()).rejects.toMatchObject({
      code: 'NO_SESSIONS_FOUND',
    });

    await writeTranscriptSession('session-1', {
      userText: 'Only session',
      assistantText: 'Only reply',
      userTimestamp: '2026-04-14T09:00:00.000Z',
      assistantTimestamp: '2026-04-14T09:00:05.000Z',
      mtime: new Date('2026-04-14T09:01:00.000Z'),
    });

    await expect(selector.resolveSession('missing')).rejects.toMatchObject({
      code: 'INVALID_SESSION_IDENTIFIER',
      message: expect.stringContaining('Invalid session identifier "missing"'),
    });

    await expect(selector.resolveSession('latest')).rejects.toMatchObject({
      code: 'INVALID_SESSION_IDENTIFIER',
      message: expect.stringContaining('Invalid session identifier "latest"'),
    });
  });
});

// 【補足】セッション一覧に出す「最初のユーザー発言」の抽出ルールを検証するグループ。
describe('extractFirstUserMessage', () => {
  // 【補足】スラッシュコマンド（/resume など）より、普通の発言を優先して表示する。
  it('prefers the first non-command user message', () => {
    const messages = [
      makeUserMessage(
        'session-1',
        '/resume latest',
        '2026-04-14T10:00:00.000Z',
      ),
      makeUserMessage('session-1', 'Hello world', '2026-04-14T10:01:00.000Z'),
    ];

    expect(extractFirstUserMessage(messages)).toBe('Hello world');
  });

  // 【補足】ユーザーが実際に入力したものではないメッセージは飛ばす:
  // isMeta（内部用の隠しメッセージ）、isVisibleInTranscriptOnly（トランスクリプト専用）、
  // isCompactSummary（会話圧縮の要約）、tool_result だけのメッセージ（ツール実行結果をモデルへ返すためのもの）。
  it('skips hidden, transcript-only, compact-summary, and tool-result messages', () => {
    const toolResultMessage: UserMessage = {
      type: 'user',
      uuid: randomUUID(),
      timestamp: '2026-04-14T10:00:00.000Z',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: 'ok',
            is_error: false,
          },
        ],
      },
      sourceToolAssistantUUID: 'assistant-1',
    };

    expect(
      extractFirstUserMessage([
        {
          ...makeUserMessage(
            'session-1',
            'hidden prompt',
            '2026-04-14T09:59:00.000Z',
          ),
          isMeta: true,
        },
        {
          ...makeUserMessage(
            'session-1',
            'transcript only',
            '2026-04-14T09:59:30.000Z',
          ),
          isVisibleInTranscriptOnly: true,
        },
        {
          ...makeUserMessage(
            'session-1',
            'summary text',
            '2026-04-14T09:59:45.000Z',
          ),
          isCompactSummary: true,
        },
        toolResultMessage,
        makeUserMessage(
          'session-1',
          'Visible prompt',
          '2026-04-14T10:01:00.000Z',
        ),
      ]),
    ).toBe('Visible prompt');
  });

  // 【補足】tool_result とテキストが混在する場合は、テキスト部分をユーザーの発言として扱う。
  it('treats mixed tool-result and text messages as meaningful prompts', () => {
    const mixedMessage: UserMessage = {
      type: 'user',
      uuid: randomUUID(),
      timestamp: '2026-04-14T10:00:00.000Z',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: 'ok',
            is_error: false,
          },
          {
            type: 'text',
            text: 'Visible prompt',
          },
        ],
      },
      sourceToolAssistantUUID: 'assistant-1',
    };

    expect(extractFirstUserMessage([mixedMessage])).toBe('Visible prompt');
  });

  // 【補足】普通の発言がなければスラッシュコマンドを、何もなければ 'Empty conversation' を返す。
  it('falls back to slash commands or empty conversation', () => {
    expect(
      extractFirstUserMessage([
        makeUserMessage('session-1', '/help', '2026-04-14T10:00:00.000Z'),
      ]),
    ).toBe('/help');

    expect(extractFirstUserMessage([])).toBe('Empty conversation');
  });
});

// 【補足】相対時刻表示。偽の時計（vi.setSystemTime）で「現在」を固定し、long/short 形式と
// 中国語ロケール（zh-CN）の表示を確認する。
describe('formatRelativeTime', () => {
  it('formats long and short relative times', () => {
    vi.useFakeTimers();
    const now = new Date('2026-04-14T12:00:00.000Z');
    vi.setSystemTime(now);

    expect(formatRelativeTime('2026-04-14T11:55:00.000Z')).toBe(
      '5 minutes ago',
    );
    expect(formatRelativeTime('2026-04-14T10:00:00.000Z')).toBe('2 hours ago');
    expect(formatRelativeTime('2026-04-13T12:00:00.000Z')).toBe('1 day ago');
    expect(formatRelativeTime('2026-04-14T12:00:00.000Z')).toBe('Just now');
    expect(formatRelativeTime('2026-04-14T11:55:00.000Z', 'short')).toBe('5m');
    expect(formatRelativeTime('2026-04-14T11:59:45.000Z', 'short')).toBe('15s');
    expect(
      formatRelativeTime('2026-04-14T10:00:00.000Z', 'long', 'zh-CN'),
    ).toBe('2小时前');
    expect(
      formatRelativeTime('2026-04-14T10:00:00.000Z', 'short', 'zh-CN'),
    ).toBe('2小时');

    vi.useRealTimers();
  });
});

// 【補足】セッション再開時に、トランスクリプトのメッセージを画面表示用の UI 履歴へ変換する処理を検証するグループ。
// 主な観点: ツール呼び出しの表示復元、API エラーの安全な表示、内部用メッセージの非表示、コマンドの再表示。
// UI 履歴の type は 'user' / 'gemini'（アシスタント応答）/ 'tool_group' / 'error' / 'info' / 'compression' など。
describe('convertMessagesToHistoryFormats', () => {
  // 【補足】API エラー時に合成（synthetic）されたアシスタントメッセージを作る。model が '<synthetic>' で
  // isApiErrorMessage: true。本文にはプロバイダーの生のエラー（内部情報を含み得る）が入っている。
  function makeApiErrorAssistant(
    uuid = 'synthetic-api-error',
  ): AssistantMessage {
    const body = JSON.stringify({
      code: 'provider_error',
      message: 'Session blocked',
      type: 'provider_error',
    });
    return {
      type: 'assistant',
      uuid,
      timestamp: '2026-07-20T07:47:05.675Z',
      message: {
        id: `${uuid}-message`,
        type: 'message',
        role: 'assistant',
        stop_sequence: null,
        container: null,
        context_management: null,

        model: '<synthetic>',
        stop_reason: null,

        content: [
          {
            type: 'text',
            text: `Qoder API error: REQUESTED_RANGE_NOT_SATISFIABLE - ${body}`,
          },
        ],
      },
      isApiErrorMessage: true,
      error: 'unknown',
    };
  }

  // 【補足】tool_use ブロック（モデルからのツール呼び出し要求）を並べたアシスタントメッセージを作る。
  function makeToolUseAssistant(
    toolUses: Array<{
      id: string;
      name: string;
      input: unknown;
    }>,
  ): AssistantMessage {
    return {
      type: 'assistant',
      uuid: randomUUID(),
      timestamp: '2026-04-14T10:00:00.000Z',
      message: {
        id: randomUUID(),
        type: 'message',
        role: 'assistant',
        stop_sequence: null,
        container: null,
        context_management: null,

        model: 'test-model',
        stop_reason: 'tool_use',

        usage: { ...cloneUsage(), input_tokens: 1, output_tokens: 2 },
        content: toolUses.map((tu) => ({
          type: 'tool_use' as const,
          id: tu.id,
          name: tu.name,
          input: tu.input as Record<string, unknown>,
        })),
      },
    };
  }

  // 【補足】UI 項目の renderKey（React の描画キー）が「メッセージ UUID:ブロック番号」で決まり、
  // メッセージが追加されても既存項目のキーが変わらないこと。キーが変わると画面全体が再描画されてしまう。
  it('derives stable transcript identities from message UUIDs', () => {
    const first = makeToolUseAssistant([
      { id: 'tool-a', name: 'Read', input: { file_path: 'a.ts' } },
    ]);
    first.uuid = 'assistant-a';
    const second = makeToolUseAssistant([
      { id: 'tool-b', name: 'Read', input: { file_path: 'b.ts' } },
    ]);
    second.uuid = 'assistant-b';

    const initial = convertMessagesToIdentifiedHistoryFormats([first]);
    const appended = convertMessagesToIdentifiedHistoryFormats([first, second]);

    expect(initial.uiHistory.map((item) => item.renderKey)).toEqual([
      'assistant-a:0',
    ]);
    expect(appended.uiHistory.map((item) => item.renderKey)).toEqual([
      'assistant-a:0',
      'assistant-b:0',
    ]);
  });

  // 【補足】古い形式の Bash ツール入力（is_background: true）でも、説明文に ' [background]' を付けて復元する。
  it('restores the background marker for legacy Bash tool input', () => {
    const message = makeToolUseAssistant([
      {
        id: 'tool-background',
        name: 'Bash',
        input: {
          command: 'npm test',
          description: 'Run tests',
          is_background: true,
        },
      },
    ]);

    const { uiHistory } = convertMessagesToHistoryFormats([message]);
    const toolGroup = uiHistory.find((item) => item.type === 'tool_group');

    expect(toolGroup).toBeDefined();
    if (toolGroup?.type !== 'tool_group') throw new Error('unreachable');
    expect(toolGroup.tools[0]).toEqual(
      expect.objectContaining({
        name: 'Bash',
        description: 'Run tests [background]',
      }),
    );
  });

  // 【補足】合成された API エラーは通常の応答（gemini）ではなく error 項目として表示し、
  // プロバイダーの生のエラー文（'Qoder API error:' など）はそのまま見せない。
  it('renders an orphaned synthetic API error as a formatted error', () => {
    const { uiHistory } = convertMessagesToHistoryFormats([
      makeApiErrorAssistant(),
    ]);

    expect(uiHistory).toHaveLength(1);
    expect(uiHistory[0]).toEqual(expect.objectContaining({ type: 'error' }));
    expect(uiHistory[0]).not.toEqual(
      expect.objectContaining({ type: 'gemini' }),
    );
    const errorItem = uiHistory[0];
    if (errorItem?.type !== 'error') throw new Error('Expected error item');
    expect(errorItem.text).not.toContain('Qoder API error:');
    expect(errorItem).not.toHaveProperty('excludedFromContext');
  });

  // 【補足】保存済みの errorFallbackMessage（記録時に用意した利用者向けメッセージ）を、
  // JSON 往復（保存 → 読み込み）後もそのまま表示できること。
  it('restores the prepared Custom Provider authentication message', () => {
    const synthetic = makeApiErrorAssistant();
    synthetic.displayErrorCode = 100401;
    synthetic.errorFallbackMessage =
      'Authentication to the custom model service failed. Please check its credentials.';
    const restored = JSON.parse(JSON.stringify(synthetic)) as AssistantMessage;
    const { uiHistory } = convertMessagesToHistoryFormats([restored]);
    expect(uiHistory).toEqual([
      expect.objectContaining({
        type: 'error',
        text: synthetic.errorFallbackMessage,
      }),
    ]);
  });

  // 【補足】認証エラー（401/403 や invalid_api_key）は、記録されたプロバイダー種別に応じた案内文
  // （カスタムプロバイダーなら「認証情報を確認」、qoder なら「再ログイン」）に変換されること。
  // 元のエラーコード（displayErrorCode）は書き換えないことも確認する。
  it.each([
    { code: '401', status: 401, providerSource: 'custom-provider', expected: 'credentials' },
    {
      code: 'invalid_api_key',
      status: undefined,
      providerSource: 'custom-provider',
      expected: 'credentials',
    },
    { code: undefined, status: 401, providerSource: 'custom-provider', expected: 'credentials' },
    { code: '403', status: 403, providerSource: 'custom-provider', expected: 'permissions' },
    { code: '401', status: 401, providerSource: 'qoder', expected: 'sign in again' },
  ])(
    'restores original auth code $code (provider=$providerSource)',
    ({ code, status, providerSource, expected }) => {
      const synthetic = makeApiErrorAssistant();
      synthetic.displayErrorCode = code;
      synthetic.errorFallbackMessage = 'private provider diagnostic';
      synthetic.modelError = { kind: 'auth', status, providerSource };
      const restored = JSON.parse(
        JSON.stringify(synthetic),
      ) as AssistantMessage;
      const { uiHistory } = convertMessagesToHistoryFormats([restored]);
      expect(uiHistory).toHaveLength(1);
      expect(uiHistory[0]).toEqual(
        expect.objectContaining({
          type: 'error',
          text: expect.stringContaining(expected),
        }),
      );
      expect(restored.displayErrorCode).toBe(code);
    },
  );

  // 【補足】前後のメッセージに頼らず、そのメッセージ自身に保存された表示用情報だけで表示できること。
  // 未知のエラーコードなら保存済みのフォールバック文を使う。
  it('uses persisted display metadata without relying on adjacent messages', () => {
    const synthetic = makeApiErrorAssistant();
    synthetic.displayErrorCode = 'missing.dynamic.error.code';
    synthetic.errorFallbackMessage = 'Persisted user-facing fallback';

    const { uiHistory } = convertMessagesToIdentifiedHistoryFormats([
      synthetic,
    ]);

    expect(uiHistory).toHaveLength(1);
    expect(uiHistory[0]).toEqual(
      expect.objectContaining({
        type: 'error',
        renderKey: 'synthetic-api-error:0',
      }),
    );
    const errorItem = uiHistory[0];
    if (errorItem?.type !== 'error') throw new Error('Expected error item');
    expect(errorItem.text).toBe('Persisted user-facing fallback');
  });

  // 【補足】同じ HTTP 403 / コード 122 でも、記録されたプロバイダー（providerSource）とエラー種別によって案内文が変わること。
  // providerSource がない古い記録では、isCustomProvider（真偽値）が残っていても使わない。
  it.each([
    { providerSource: 'qoder', kind: 'quota_exhausted', expected: 'Billing Group' },
    { providerSource: 'custom-provider', kind: 'auth', expected: 'permissions' },
    { providerSource: 'qwen-subscription', kind: 'auth', expected: 'permissions' },
    { providerSource: undefined, kind: 'quota_exhausted', expected: 'provider usage and limits' },
  ] as const)(
    'restores HTTP 403/code 122 using the recorded provider (provider=$providerSource)',
    ({ providerSource, kind, expected }) => {
      const synthetic = makeApiErrorAssistant();
      synthetic.displayErrorCode = '122';
      // Older records can still contain the boolean. Rendering uses only the source.
      // 以前のレコードにはこの真偽値が残っている場合がある。描画では取得元だけを使う。
      const legacyMetadata = providerSource === undefined ? { isCustomProvider: false } : {};
      synthetic.modelError = { ...legacyMetadata, kind, status: 403, providerSource };
      const restored = JSON.parse(JSON.stringify(synthetic)) as AssistantMessage;

      expect(convertMessagesToHistoryFormats([restored]).uiHistory).toEqual([
        expect.objectContaining({
          type: 'error',
          text: expect.stringContaining(expected),
        }),
      ]);
    },
  );

  // 【補足】本文やフォールバックにプロバイダーの内部診断情報が入っていても、エラー種別から決まる
  // 安全な定型文を表示し、内部情報を画面に出さないこと。
  it('renders persisted Provider failures using the original code and safe UI fallback', () => {
    const synthetic = makeApiErrorAssistant();
    synthetic.message.content = [
      { type: 'text', text: 'private provider diagnostic' },
    ];
    synthetic.modelError = { kind: 'invalid_request' };
    synthetic.displayErrorCode = '140';
    synthetic.errorFallbackMessage = 'private provider diagnostic';
    const { uiHistory } = convertMessagesToHistoryFormats([synthetic]);
    expect(uiHistory).toEqual([
      expect.objectContaining({
        type: 'error',
        text: 'The model service rejected this request. Please check the request and try again.',
      }),
    ]);
  });

  // 【補足】既存の「メッセージ本文に基づくクォータ（使用量上限）判定」が再開後も同じ案内文になること。
  it('restores the existing message-based quota classification', () => {
    const synthetic = makeApiErrorAssistant();
    synthetic.message.content = [
      { type: 'text', text: 'User quota exhausted' },
    ];
    synthetic.modelError = { kind: 'quota_exhausted', providerSource: 'qoder' };
    synthetic.displayErrorCode = 'insufficient_quota';
    const { uiHistory } = convertMessagesToHistoryFormats([synthetic]);
    expect(uiHistory).toEqual([
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('check your quota'),
      }),
    ]);
  });

  // 【補足】クォータ超過・レート制限・サーバー障害・タイムアウト・推論のみで回答なし・接続切断など、
  // 専用の案内文があるエラーは再開後もその文言で表示されること。
  it.each([
    {
      code: 'insufficient_quota',
      modelError: { kind: 'quota_exhausted' as const, status: 429, providerSource: 'qoder' },
      expected:
        'The usage limit has been reached. Please check your quota and try again later.',
    },
    {
      code: 'rate_limit_error',
      modelError: { kind: 'rate_limited' as const, status: 429, providerSource: 'qoder' },
      expected:
        'The usage limit has been reached. Please check your quota and try again later.',
    },
    {
      code: undefined,
      modelError: { kind: 'server' as const, status: 503 },
      expected:
        'The model service is temporarily unavailable. Please try again later.',
    },
    {
      code: 'network_failure',
      modelError: {
        kind: 'network' as const,
        causeCodes: ['network_failure', 'ETIMEDOUT'],
      },
      expected: 'The model service did not respond in time. Please try again.',
    },
    {
      code: 'empty_assistant_completion',
      modelError: {
        kind: 'unknown' as const,
        emptyCompletionReason: 'reasoning_only' as const,
      },
      expected:
        'The model finished its reasoning but returned no answer or tool call. Please try again or switch models.',
    },
    {
      code: 'network_failure',
      modelError: {
        kind: 'network' as const,
        causeCodes: ['network_failure', 'UND_ERR_SOCKET'],
      },
      expected:
        'The connection to the model service was interrupted. Please try again.',
    },
  ])(
    'preserves specialized resumed Provider text for $code',
    ({ code, modelError, expected }) => {
      const synthetic = makeApiErrorAssistant();
      synthetic.modelError = modelError;
      synthetic.displayErrorCode = code;
      synthetic.errorFallbackMessage = 'private provider diagnostic';
      const { uiHistory } = convertMessagesToHistoryFormats([synthetic]);
      expect(uiHistory).toEqual([
        expect.objectContaining({ type: 'error', text: expected }),
      ]);
    },
  );

  // 【補足】コンテンツフィルター（content filter）で差し替えられた応答は error として表示し、
  // excludedFromContext: true（以後のモデルへの文脈に含めない）を付けること。
  it('renders a resumed content-filter replacement as an error', () => {
    const replacement = makeApiErrorAssistant('content-filtered-message');
    replacement.isApiErrorMessage = false;
    replacement.isContentFilteredMessage = true;
    replacement.displayErrorCode = 'missing.dynamic.error.code';
    replacement.errorFallbackMessage = 'Content-filtered fallback';
    replacement.message = {
      ...replacement.message,
      content: [{ type: 'text', text: 'Previously rendered dynamic text' }],
    };

    const { uiHistory } = convertMessagesToHistoryFormats([replacement]);

    expect(uiHistory).toEqual([
      {
        type: 'error',
        text: 'Content-filtered fallback',
        excludedFromContext: true,
      },
    ]);
  });

  // 【補足】ツール入力が undefined / null / 文字列 / 配列といった不正な形でも例外にせず、
  // 空オブジェクト {} と空の説明文として描画できること（壊れた記録で再開全体が失敗しないように）。
  it('normalizes malformed tool input when rendering resumed tool calls', () => {
    const messages: RuntimeMessage[] = [
      makeToolUseAssistant([
        { id: 'toolu_missing', name: 'Read', input: undefined },
        { id: 'toolu_null', name: 'Read', input: null },
        { id: 'toolu_string', name: 'Read', input: '{"file_path":"a.ts"}' },
        { id: 'toolu_array', name: 'Read', input: ['file_path', 'a.ts'] },
      ]),
    ];

    const { uiHistory } = convertMessagesToHistoryFormats(messages);
    const toolGroup = uiHistory.find((h) => h.type === 'tool_group');

    expect(toolGroup).toBeDefined();
    if (toolGroup?.type !== 'tool_group') throw new Error('unreachable');
    expect(toolGroup.tools).toHaveLength(4);
    expect(toolGroup.tools.map((tool) => tool.args)).toEqual([{}, {}, {}, {}]);
    expect(toolGroup.tools.map((tool) => tool.description)).toEqual([
      '',
      '',
      '',
      '',
    ]);
  });

  // 【補足】tool_result ブロック（ツール実行結果）を持つユーザーメッセージを作る。toolUseResult は
  // UI 表示用に保存された構造化結果（単一呼び出しなら値、並列呼び出しなら配列）。
  function makeToolResultUser(
    results: Array<{
      tool_use_id: string;
      content: string;
      is_error: boolean;
    }>,
    toolUseResult: unknown,
  ): UserMessage {
    return {
      type: 'user',
      uuid: randomUUID(),
      timestamp: '2026-04-14T10:00:01.000Z',
      message: {
        role: 'user',
        content: results.map((r) => ({
          type: 'tool_result' as const,
          tool_use_id: r.tool_use_id,
          content: r.content,
          is_error: r.is_error,
        })),
      },
      toolUseResult,
    };
  }

  // 【補足】Bash の stdout など保存済みの構造化結果から、ツールの表示内容と成功ステータスを復元すること。
  it('restores tool result displays from persisted toolUseResult on single tool call', () => {
    const toolId = 'toolu_single';
    const messages: RuntimeMessage[] = [
      makeToolUseAssistant([
        { id: toolId, name: 'Bash', input: { command: 'ls' } },
      ]),
      makeToolResultUser(
        [
          {
            tool_use_id: toolId,
            content: 'file1.ts\nfile2.ts',
            is_error: false,
          },
        ],
        { stdout: 'file1.ts\nfile2.ts', stderr: '', interrupted: false },
      ),
    ];

    const { uiHistory } = convertMessagesToHistoryFormats(messages);
    const toolGroup = uiHistory.find((h) => h.type === 'tool_group');

    expect(toolGroup).toBeDefined();
    expect(toolGroup!.type).toBe('tool_group');
    if (toolGroup!.type !== 'tool_group') throw new Error('unreachable');
    expect(toolGroup!.tools).toHaveLength(1);
    expect(toolGroup!.tools[0].resultDisplay).toBe('file1.ts\nfile2.ts');
    expect(toolGroup!.tools[0].status).toBe(CoreToolCallStatus.Success);
  });

  // 【補足】モデルの拒否（refusal）で結果が確認できなかったツールは、「状態不明」の表示データを復元し、
  // モデル向けの内部ガイダンス文は画面に出さないこと。
  it('restores the refusal unknown payload without exposing model-only guidance', () => {
    const toolId = 'toolu_refusal_unknown';
    const unknownDisplay = {
      summary: 'Tool execution status unknown',
      payload:
        'The model response ended in refusal before the tool result could be confirmed.',
    };
    const messages: RuntimeMessage[] = [
      makeToolUseAssistant([
        { id: toolId, name: 'Bash', input: { command: 'deploy' } },
      ]),
      makeToolResultUser(
        [
          {
            tool_use_id: toolId,
            content: 'model-only recovery guidance',
            is_error: true,
          },
        ],
        unknownDisplay,
      ),
    ];

    const { uiHistory } = convertMessagesToHistoryFormats(messages);
    const toolGroup = uiHistory.find((item) => item.type === 'tool_group');

    expect(toolGroup).toBeDefined();
    if (toolGroup?.type !== 'tool_group') throw new Error('unreachable');
    expect(toolGroup.tools[0]).toMatchObject({
      callId: toolId,
      status: CoreToolCallStatus.Error,
      resultDisplay: unknownDisplay,
    });
    expect(JSON.stringify(toolGroup)).not.toContain(
      'model-only recovery guidance',
    );
  });

  // 【補足】{ llmContent, returnDisplay } 形式（ツール内部の戻り値オブジェクト）は表示用として復元しない。
  // 保存形式を信用しすぎて意図しない内容を表示するのを防ぐ。【推測】
  it('does not restore ToolResult returnDisplay from persisted toolUseResult', () => {
    const toolId = 'toolu_read_structured';
    const messages: RuntimeMessage[] = [
      makeToolUseAssistant([
        { id: toolId, name: 'Read', input: { file_path: 'src/app.ts' } },
      ]),
      makeToolResultUser(
        [
          {
            tool_use_id: toolId,
            content: 'file content for the model',
            is_error: false,
          },
        ],
        {
          llmContent: 'file content for the model',
          returnDisplay: 'Read 42 lines',
        },
      ),
    ];

    const { uiHistory } = convertMessagesToHistoryFormats(messages);
    const toolGroup = uiHistory.find((h) => h.type === 'tool_group');

    expect(toolGroup).toBeDefined();
    if (toolGroup!.type !== 'tool_group') throw new Error('unreachable');
    expect(toolGroup!.tools[0].status).toBe(CoreToolCallStatus.Success);
    expect(toolGroup!.tools[0].resultDisplay).toBeUndefined();
  });

  // 【補足】Write ツールのファイル差分（fileDiff）のような構造化結果は、そのまま表示用データとして復元する。
  it('restores structured toolUseResult without stored display output', () => {
    const toolId = 'toolu_write_structured';
    const fileDiff = {
      fileDiff: '--- a/app.ts\n+++ b/app.ts\n@@\n+export const x = 1;\n',
      fileName: 'app.ts',
      filePath: '/tmp/src/app.ts',
      originalContent: null,
      newContent: 'export const x = 1;\n',
    };
    const messages: RuntimeMessage[] = [
      makeToolUseAssistant([
        {
          id: toolId,
          name: 'Write',
          input: { file_path: 'src/app.ts', content: 'export const x = 1;\n' },
        },
      ]),
      makeToolResultUser(
        [
          {
            tool_use_id: toolId,
            content: 'File created successfully at: /tmp/src/app.ts',
            is_error: false,
          },
        ],
        fileDiff,
      ),
    ];

    const { uiHistory } = convertMessagesToHistoryFormats(messages);
    const toolGroup = uiHistory.find((h) => h.type === 'tool_group');

    expect(toolGroup).toBeDefined();
    if (toolGroup!.type !== 'tool_group') throw new Error('unreachable');
    expect(toolGroup!.tools[0].status).toBe(CoreToolCallStatus.Success);
    expect(toolGroup!.tools[0].resultDisplay).toEqual(fileDiff);
  });

  // 【補足】Write / Glob / Grep の表示名（例: WriteFile）と説明文（対象パスや検索条件）を
  // 保存済みの入力から組み立て直せること。
  it('reconstructs display names and descriptions for resumed compact tools', () => {
    const writeToolId = 'toolu_write';
    const globToolId = 'toolu_glob';
    const grepToolId = 'toolu_grep';
    const messages: RuntimeMessage[] = [
      makeToolUseAssistant([
        {
          id: writeToolId,
          name: 'Write',
          input: {
            file_path: 'src/app.ts',
            content: 'export const answer = 42;\n',
          },
        },
        {
          id: globToolId,
          name: 'Glob',
          input: { pattern: '**/*.ts', path: 'src' },
        },
        {
          id: grepToolId,
          name: 'Grep',
          input: { pattern: 'answer', path: 'src', glob: '*.ts' },
        },
      ]),
      makeToolResultUser(
        [
          {
            tool_use_id: writeToolId,
            content: 'File created successfully at: /tmp/src/app.ts',
            is_error: false,
          },
          {
            tool_use_id: globToolId,
            content: 'src/app.ts',
            is_error: false,
          },
          {
            tool_use_id: grepToolId,
            content: 'src/app.ts:1:export const answer = 42;',
            is_error: false,
          },
        ],
        [
          {
            fileDiff:
              '--- a/app.ts\n+++ b/app.ts\n@@\n+export const answer = 42;\n',
            fileName: 'app.ts',
            filePath: '/tmp/src/app.ts',
            originalContent: null,
            newContent: 'export const answer = 42;\n',
          },
          'Found 1 matching file(s)',
          {
            mode: 'content',
            numFiles: 0,
            filenames: [],
            content: 'src/app.ts:1:export const answer = 42;',
            numLines: 1,
            matches: [
              {
                filePath: 'src/app.ts',
                absolutePath: '/tmp/src/app.ts',
                lineNumber: 1,
                line: 'export const answer = 42;',
              },
            ],
          },
        ],
      ),
    ];

    const { uiHistory } = convertMessagesToHistoryFormats(messages);
    const toolGroup = uiHistory.find((h) => h.type === 'tool_group');

    expect(toolGroup).toBeDefined();
    if (toolGroup?.type !== 'tool_group') throw new Error('unreachable');

    expect(toolGroup.tools).toHaveLength(3);
    expect(toolGroup.tools[0]).toEqual(
      expect.objectContaining({
        name: WRITE_FILE_DISPLAY_NAME,
        description: 'src/app.ts',
      }),
    );
    expect(toolGroup.tools[1]).toEqual(
      expect.objectContaining({
        name: GLOB_DISPLAY_NAME,
        description: "'**/*.ts' within src",
      }),
    );
    expect(toolGroup.tools[2]).toEqual(
      expect.objectContaining({
        name: GREP_DISPLAY_NAME,
        description: "'answer' in *.ts within src",
      }),
    );
  });

  // 【補足】並列ツール呼び出し: 文字列の表示データ（'display-a' など）は採用されず、エラーになった呼び出しだけ
  // tool_result の本文（'content-b'）を表示する。ステータスは呼び出しごとに正しく対応付ける。
  it('restores tool result displays for multiple parallel tool calls', () => {
    const id1 = 'toolu_a';
    const id2 = 'toolu_b';
    const messages: RuntimeMessage[] = [
      makeToolUseAssistant([
        { id: id1, name: 'Read', input: { file_path: 'a.ts' } },
        { id: id2, name: 'Read', input: { file_path: 'b.ts' } },
      ]),
      makeToolResultUser(
        [
          { tool_use_id: id1, content: 'content-a', is_error: false },
          { tool_use_id: id2, content: 'content-b', is_error: true },
        ],
        ['display-a', 'display-b'],
      ),
    ];

    const { uiHistory } = convertMessagesToHistoryFormats(messages);
    const toolGroup = uiHistory.find((h) => h.type === 'tool_group');

    expect(toolGroup).toBeDefined();
    if (toolGroup!.type !== 'tool_group') throw new Error('unreachable');
    expect(toolGroup!.tools).toHaveLength(2);
    expect(toolGroup!.tools[0].resultDisplay).toBeUndefined();
    expect(toolGroup!.tools[0].status).toBe(CoreToolCallStatus.Success);
    expect(toolGroup!.tools[1].resultDisplay).toBe('content-b');
    expect(toolGroup!.tools[1].status).toBe(CoreToolCallStatus.Error);
  });

  // 【補足】表示データ配列に欠け（undefined）があっても、位置がずれて別のツールの結果を表示しないこと。
  it('keeps sparse parallel tool result displays aligned by position', () => {
    const id1 = 'toolu_sparse_a';
    const id2 = 'toolu_sparse_b';
    const messages: RuntimeMessage[] = [
      makeToolUseAssistant([
        { id: id1, name: 'Read', input: { file_path: 'a.ts' } },
        { id: id2, name: 'Read', input: { file_path: 'b.ts' } },
      ]),
      makeToolResultUser(
        [
          { tool_use_id: id1, content: 'content-a', is_error: false },
          { tool_use_id: id2, content: 'content-b', is_error: false },
        ],
        [undefined, 'display-b'],
      ),
    ];

    const { uiHistory } = convertMessagesToHistoryFormats(messages);
    const toolGroup = uiHistory.find((h) => h.type === 'tool_group');

    expect(toolGroup).toBeDefined();
    if (toolGroup?.type !== 'tool_group') throw new Error('unreachable');
    expect(toolGroup.tools).toHaveLength(2);
    expect(toolGroup.tools[0].resultDisplay).toBeUndefined();
    expect(toolGroup.tools[1].resultDisplay).toBeUndefined();
  });

  // 【補足】toolUseResult フィールドがない記録でも例外にせず、表示データなしとして扱うこと。
  it('handles missing toolUseResult gracefully', () => {
    const toolId = 'toolu_no_result';
    const messages: RuntimeMessage[] = [
      makeToolUseAssistant([
        { id: toolId, name: 'Bash', input: { command: 'echo hi' } },
      ]),
      // User message with tool_result but no toolUseResult field
      // tool_result を持ち、toolUseResult フィールドがないユーザーメッセージ。
      {
        type: 'user',
        uuid: randomUUID(),
        timestamp: '2026-04-14T10:00:01.000Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result' as const,
              tool_use_id: toolId,
              content: 'hi',
              is_error: false,
            },
          ],
        },
      } satisfies UserMessage,
    ];

    const { uiHistory } = convertMessagesToHistoryFormats(messages);
    const toolGroup = uiHistory.find((h) => h.type === 'tool_group');

    expect(toolGroup).toBeDefined();
    if (toolGroup!.type !== 'tool_group') throw new Error('unreachable');
    expect(toolGroup!.tools[0].resultDisplay).toBeUndefined();
  });

  // 【補足】構造化結果がないエラーは、tool_result の本文（'File not found.'）をエラー表示に使う。
  it('uses tool_result content for errors without structured toolUseResult', () => {
    const toolId = 'toolu_error_content';
    const messages: RuntimeMessage[] = [
      makeToolUseAssistant([
        { id: toolId, name: 'Read', input: { file_path: 'missing.ts' } },
      ]),
      makeToolResultUser(
        [{ tool_use_id: toolId, content: 'File not found.', is_error: true }],
        undefined,
      ),
    ];

    const { uiHistory } = convertMessagesToHistoryFormats(messages);
    const toolGroup = uiHistory.find((h) => h.type === 'tool_group');

    expect(toolGroup).toBeDefined();
    if (toolGroup!.type !== 'tool_group') throw new Error('unreachable');
    expect(toolGroup!.tools[0].status).toBe(CoreToolCallStatus.Error);
    expect(toolGroup!.tools[0].resultDisplay).toBe('File not found.');
  });

  // 【補足】tool_result だけのユーザーメッセージは、ユーザーの発言として画面に出さない。
  it('does not emit user items for tool_result messages', () => {
    const toolId = 'toolu_skip';
    const messages: RuntimeMessage[] = [
      makeToolUseAssistant([
        { id: toolId, name: 'Read', input: { file_path: 'x.ts' } },
      ]),
      makeToolResultUser(
        [{ tool_use_id: toolId, content: 'content', is_error: false }],
        'display-content',
      ),
    ];

    const { uiHistory } = convertMessagesToHistoryFormats(messages);
    const userItems = uiHistory.filter((h) => h.type === 'user');
    expect(userItems).toHaveLength(0);
  });

  // 【補足】isMeta / isVisibleInTranscriptOnly のメッセージは通常の履歴表示から隠す。
  it('hides meta and transcript-only messages from default history rendering', () => {
    const messages = [
      {
        type: 'user',
        uuid: randomUUID(),
        timestamp: '2026-04-18T05:00:00.000Z',
        message: {
          role: 'user',
          content: 'meta payload',
        },
        isMeta: true,
      },
      {
        type: 'user',
        uuid: randomUUID(),
        timestamp: '2026-04-18T05:00:01.000Z',
        message: {
          role: 'user',
          content: 'transcript-only payload',
        },
        isVisibleInTranscriptOnly: true,
      },
      {
        type: 'user',
        uuid: randomUUID(),
        timestamp: '2026-04-18T05:00:02.000Z',
        message: {
          role: 'user',
          content: 'visible payload',
        },
      },
    ] as RuntimeMessage[];

    const { uiHistory } = convertMessagesToHistoryFormats(messages);
    expect(uiHistory).toEqual([{ type: 'user', text: 'visible payload' }]);
  });

  // 【補足】ローカルコマンド出力（<local-command-stdout>）の meta メッセージも隠す。
  it('hides meta local command output user messages from default history rendering', () => {
    const messages: RuntimeMessage[] = [
      {
        type: 'user',
        uuid: randomUUID(),
        timestamp: '2026-04-18T05:00:00.000Z',
        message: {
          role: 'user',
          content:
            '<local-command-stdout>Model set to ultimate\n    (persisted)</local-command-stdout>',
        },
        isMeta: true,
      },
      {
        type: 'user',
        uuid: randomUUID(),
        timestamp: '2026-04-18T05:00:01.000Z',
        message: {
          role: 'user',
          content: 'visible payload',
        },
      },
    ];

    const { uiHistory } = convertMessagesToHistoryFormats(messages);
    expect(uiHistory).toEqual([{ type: 'user', text: 'visible payload' }]);
  });

  // 【補足】シェルモードの入出力記録（<bash-input> / <bash-stdout>）の meta メッセージも隠す。
  it('hides meta bash transcript user messages from default history rendering', () => {
    const messages: RuntimeMessage[] = [
      {
        type: 'user',
        uuid: randomUUID(),
        timestamp: '2026-04-18T05:00:00.000Z',
        message: {
          role: 'user',
          content: '<bash-input>pwd</bash-input>',
        },
        isMeta: true,
      },
      {
        type: 'user',
        uuid: randomUUID(),
        timestamp: '2026-04-18T05:00:01.000Z',
        message: {
          role: 'user',
          content:
            '<bash-stdout>/tmp/project</bash-stdout><bash-stderr></bash-stderr>',
        },
        isMeta: true,
      },
      {
        type: 'user',
        uuid: randomUUID(),
        timestamp: '2026-04-18T05:00:02.000Z',
        message: {
          role: 'user',
          content: 'visible payload',
        },
      },
    ];

    const { uiHistory } = convertMessagesToHistoryFormats(messages);
    expect(uiHistory).toEqual([{ type: 'user', text: 'visible payload' }]);
  });

  // 【補足】画像だけの meta メッセージも隠す。
  it('hides meta image-only user messages from default history rendering', () => {
    const messages: RuntimeMessage[] = [
      {
        type: 'user',
        uuid: randomUUID(),
        timestamp: '2026-04-18T05:00:00.000Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/png',
                data: 'iVBORw0KGgo=',
              },
            },
          ],
        },
        isMeta: true,
      },
      {
        type: 'user',
        uuid: randomUUID(),
        timestamp: '2026-04-18T05:00:01.000Z',
        message: {
          role: 'user',
          content: 'visible payload',
        },
      },
    ];

    const { uiHistory } = convertMessagesToHistoryFormats(messages);
    expect(uiHistory).toEqual([{ type: 'user', text: 'visible payload' }]);
  });

  // 【補足】content がテキストブロック配列の形式でも、ユーザー発言として表示できること。
  it('renders restored user text blocks back into UI history', () => {
    const messages: RuntimeMessage[] = [
      {
        type: 'user',
        uuid: randomUUID(),
        timestamp: '2026-04-18T05:00:00.000Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'hihi',
            },
          ],
        },
      } satisfies UserMessage,
      makeAssistantMessage(
        'legacy-session',
        'hihi! 有什么可以帮你的吗？',
        '2026-04-18T05:00:01.000Z',
      ),
    ];

    const { uiHistory } = convertMessagesToHistoryFormats(messages);
    expect(uiHistory).toEqual([
      { type: 'user', text: 'hihi' },
      { type: 'gemini', text: 'hihi! 有什么可以帮你的吗？' },
    ]);
  });

  // 【補足】スラッシュコマンドの実行記録（<command-name> などの XML）は、ユーザーが入力した '/compact' として再表示する。
  it('renders local_command system messages back as user-typed slash commands', () => {
    const message: SystemMessage = {
      type: 'system',
      uuid: randomUUID(),
      timestamp: '2026-04-18T05:00:00.000Z',
      subtype: 'local_command',
      level: 'info',
      content:
        '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>',
    };

    const { uiHistory } = convertMessagesToHistoryFormats([message]);
    expect(uiHistory).toEqual([{ type: 'user', text: '/compact' }]);
  });

  // 【補足】同じ XML がユーザーメッセージとして記録されている場合も、スラッシュコマンドとして表示する。
  it('renders command XML user messages back as user-typed slash commands', () => {
    const message: UserMessage = {
      type: 'user',
      uuid: randomUUID(),
      timestamp: '2026-04-18T05:00:00.000Z',
      message: {
        role: 'user',
        content:
          '<command-name>/status</command-name>\n<command-message>status</command-message>\n<command-args></command-args>',
      },
    };

    const { uiHistory } = convertMessagesToHistoryFormats([message]);
    expect(uiHistory).toEqual([{ type: 'user', text: '/status' }]);
  });

  // 【補足】セッション開始フックが前置した <hook_context>（監査ポリシーなどの注入文脈）は表示せず、
  // その後ろのユーザー入力だけを表示する。
  it('renders user input after session-start hook context on resume', () => {
    const message: UserMessage = {
      type: 'user',
      uuid: randomUUID(),
      timestamp: '2026-05-14T06:00:41.419Z',
      message: {
        role: 'user',
        content:
          '<hook_context>[安全会话] 会话已启动，所有操作将被审计记录\n[安全策略] 禁止执行涉及生产环境数据库的写操作</hook_context>\n\n用write工具创建一个文件test.txt，写入 123456789876543210.',
      },
    };

    const { uiHistory } = convertMessagesToHistoryFormats([message]);
    expect(uiHistory).toEqual([
      {
        type: 'user',
        text: '用write工具创建一个文件test.txt，写入 123456789876543210.',
      },
    ]);
  });

  // 【補足】複数行の入力（改行やインデント）を加工せずにそのまま表示する。
  it('preserves multiline user input formatting after resume', () => {
    const message: UserMessage = {
      type: 'user',
      uuid: randomUUID(),
      timestamp: '2026-05-14T07:04:12.957Z',
      message: {
        role: 'user',
        content:
          '依次调用内置工具\n内置工具\n\n   - Read - 读取文件内容\n   - Write - 创建/覆盖文件\n   - Edit - 编辑文件内容',
      },
    };

    const { uiHistory } = convertMessagesToHistoryFormats([message]);

    expect(uiHistory).toEqual([
      {
        type: 'user',
        text: '依次调用内置工具\n内置工具\n\n   - Read - 读取文件内容\n   - Write - 创建/覆盖文件\n   - Edit - 编辑文件内容',
      },
    ]);
  });

  // 【補足】ストリーミング中断の目印（INTERRUPT_MESSAGE）は「Request cancelled.」の info 表示に変換する。
  it('renders stream interruption user markers as resume cancellation info', () => {
    const message: UserMessage = {
      type: 'user',
      uuid: randomUUID(),
      timestamp: '2026-04-18T05:00:00.000Z',
      message: {
        role: 'user',
        content: [{ type: 'text', text: INTERRUPT_MESSAGE }],
      },
    };

    const { uiHistory } = convertMessagesToHistoryFormats([message]);
    expect(uiHistory).toEqual([{ type: 'info', text: 'Request cancelled.' }]);
  });

  // 【補足】ツール実行中の中断の目印は単独の項目としては表示しない（ツール側の表示で扱われるため）。【推測】
  it('does not render tool-use interruption markers as standalone resume items', () => {
    const message: UserMessage = {
      type: 'user',
      uuid: randomUUID(),
      timestamp: '2026-04-18T05:00:00.000Z',
      message: {
        role: 'user',
        content: [{ type: 'text', text: INTERRUPT_MESSAGE_FOR_TOOL_USE }],
      },
    };

    const { uiHistory } = convertMessagesToHistoryFormats([message]);
    expect(uiHistory).toEqual([]);
  });

  // 【補足】未知の内部 XML（<internal-metadata> など）を生のテキストとして表示しない。
  it('does not render unknown internal XML user messages as raw text', () => {
    const message: UserMessage = {
      type: 'user',
      uuid: randomUUID(),
      timestamp: '2026-04-18T05:00:00.000Z',
      message: {
        role: 'user',
        content: '<internal-metadata>hidden</internal-metadata>',
      },
    };

    const { uiHistory } = convertMessagesToHistoryFormats([message]);
    expect(uiHistory).toEqual([]);
  });

  // 【補足】コマンド引数（<command-args>）も含めて '/model efficient' のように再表示する。
  it('preserves command args when rendering local_command back', () => {
    const message: SystemMessage = {
      type: 'system',
      uuid: randomUUID(),
      timestamp: '2026-04-18T05:00:00.000Z',
      subtype: 'local_command',
      level: 'info',
      content:
        '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>efficient</command-args>',
    };

    const { uiHistory } = convertMessagesToHistoryFormats([message]);
    expect(uiHistory).toEqual([{ type: 'user', text: '/model efficient' }]);
  });

  // 【補足】コマンド出力は <local-command-stdout> タグを外して info として表示する。
  it('strips the local-command-stdout wrapper from local_command_output', () => {
    const message: SystemMessage = {
      type: 'system',
      uuid: randomUUID(),
      timestamp: '2026-04-18T05:00:00.000Z',
      subtype: 'local_command_output',
      level: 'info',
      content:
        '<local-command-stdout>Compacted (ctrl+o…)</local-command-stdout>',
    };

    const { uiHistory } = convertMessagesToHistoryFormats([message]);
    expect(uiHistory).toEqual([{ type: 'info', text: 'Compacted (ctrl+o…)' }]);
  });

  // 【補足】表示内容のないシステムメタデータ（turn_duration = ターン所要時間など）は表示しない。
  it('skips transcript-only system metadata without display content', () => {
    const message = {
      type: 'system',
      uuid: randomUUID(),
      timestamp: '2026-04-18T05:00:00.000Z',
      subtype: 'turn_duration',
      durationMs: 338002,
      messageCount: 163,
    } as unknown as SystemMessage;

    const { uiHistory } = convertMessagesToHistoryFormats([message]);
    expect(uiHistory).toEqual([]);
  });

  // 【補足】未知の種類のイベントがあってもそこで止まらず、後続のメッセージを変換し続ける（前方互換性）。
  it('skips unknown top-level transcript events and continues converting later messages', () => {
    const unknownMessage = {
      type: 'external_event',
      uuid: randomUUID(),
      timestamp: '2026-04-18T05:00:00.000Z',
      payload: { event: 'metadata-only' },
    } as unknown as RuntimeMessage;
    const userMessage: UserMessage = {
      type: 'user',
      uuid: randomUUID(),
      timestamp: '2026-04-18T05:00:01.000Z',
      message: {
        role: 'user',
        content: 'continue after unknown event',
      },
    };

    const { uiHistory } = convertMessagesToHistoryFormats([
      unknownMessage,
      userMessage,
    ]);
    expect(uiHistory).toEqual([
      { type: 'user', text: 'continue after unknown event' },
    ]);
  });

  // 【補足】会話圧縮（/compact）の境界記録は、圧縮前後のトークン数を持つ compression 項目として表示する。
  it('renders compact_boundary as a structured compression item, not raw text', () => {
    const message: SystemMessage = {
      type: 'system',
      uuid: randomUUID(),
      timestamp: '2026-04-18T05:00:00.000Z',
      subtype: 'compact_boundary',
      level: 'info',
      content: 'Conversation compacted',
      isCompactSummary: true,
      compactMetadata: {
        trigger: 'manual',
        preTokens: 70884,
        postTokens: 1082,
        messagesSummarized: 165,
      },
    };

    const { uiHistory } = convertMessagesToHistoryFormats([message]);
    expect(uiHistory).toEqual([
      {
        type: 'compression',
        compression: {
          isPending: false,
          originalTokenCount: 70884,
          newTokenCount: 1082,
          compressionStatus: CompressionStatus.COMPRESSED,
          trigger: 'manual',
        },
      },
    ]);
  });
});

// 【補足】MCP（Model Context Protocol）ツールの呼び出しを再開後に表示する際、MCP サーバーに接続していなくても、
// 保存済みの mcpInfo（サーバー名・元のツール名）から「ツール名 (サーバー名 MCP Server)」と表示できることを検証する。
// ツール名が内部用に変換された名前（mcp__demo__u_...）でも、汎用の mcp_call 経由でも同じ表示になること。
// JSON.parse(JSON.stringify(...)) で保存 → 読み込みの往復を再現している。
describe('MCP original names after resume', () => {
  it.each(['mcp__demo__u_611aec98eddc', 'mcp_call'])(
    'renders %s from the persisted identity without an MCP connection',
    (name) => {
      const assistant = makeAssistantMessage(
        'session',
        '',
        new Date().toISOString(),
      );
      assistant.message = {
        ...assistant.message,
        content: [
          {
            type: 'tool_use',
            id: 'mcp-call',
            mcpInfo: { serverName: '转换服务', toolName: '文档格式转换_查询' },
            name,
            input:
              name === 'mcp_call'
                ? {
                    toolName: 'mcp__demo__u_611aec98eddc',
                    arguments: { id: 'demo-001' },
                  }
                : { id: 'demo-001' },
          },
        ],
      };
      expect(assistant).not.toHaveProperty('mcpToolIdentities');
      expect(assistant.message.content[0]).toHaveProperty('mcpInfo');
      const { uiHistory } = convertMessagesToHistoryFormats(
        JSON.parse(JSON.stringify([assistant])),
      );
      expect(uiHistory).toContainEqual(
        expect.objectContaining({
          type: 'tool_group',
          tools: [
            expect.objectContaining({
              callId: 'mcp-call',
              name: '文档格式转换_查询 (转换服务 MCP Server)',
              description: expect.stringContaining('demo-001'),
            }),
          ],
        }),
      );
    },
  );
});
