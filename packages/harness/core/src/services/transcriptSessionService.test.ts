/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ENV_CONFIG_DIR } from '../config/brand.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  listTranscriptSessions,
  resolveLatestTranscriptSession as resolveLatestTranscriptSessionForRead,
  resolveTranscriptSession as resolveTranscriptSessionForRead,
} from './transcriptSessionService.js';
import { createTestTranscriptWriter } from './transcript/testing/fixtures.js';
import { EntryScanner } from './transcript/scanner.js';
import { getSessionTranscriptPath } from './transcript-paths.js';
import type {
  RuntimeConfigEntry,
  TranscriptMessage,
} from '../protocol/transcript/entry.js';
import { _resetConfigHomeDirCache } from '../utils/paths.js';
import { beginResumeRead } from './transcript/resume-read-budget.js';

// 【補足】このファイルの役割: transcriptSessionService.ts（保存済みセッション履歴 JSONL の一覧表示と
// 再開対象の解決を行うサービス）の単体テスト。`/resume` のセッション選択画面（picker）や
// 「最新セッションの再開」から使われる listTranscriptSessions / resolveTranscriptSession /
// resolveLatestTranscriptSession が、タイトル・表示名・メッセージ数・ブランチ・worktree 情報などを
// 正しく射影（projection）し、内部メッセージや古い履歴を除外できるかを検証する。
// HOME と設定ディレクトリ（ENV_CONFIG_DIR）を一時ディレクトリに差し替え、実ファイルを書いて確かめる。
// 【補足】node:fs/promises を「中身はそのまま」でモック化しているのは、ESM の名前空間オブジェクトは
// 本来書き換え不可で vi.spyOn(fs, 'readdir') ができないため。モック化すると spy 可能になる。
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...await importOriginal<typeof fs>(),
}));

let tempHomeDir: string;

// 【補足】本物の resolve 系関数は再開用の読み込み枠（resumeAttempt）を保持したまま返す。
// テストでは枠を握りっぱなしにすると後続テストが待たされるので、取得後すぐ finish() するラッパーを用意している。
async function resolveTranscriptSession(...args: Parameters<typeof resolveTranscriptSessionForRead>) {
  const result = await resolveTranscriptSessionForRead(...args);
  result.resumeAttempt?.finish();
  return result;
}

async function resolveLatestTranscriptSession(...args: Parameters<typeof resolveLatestTranscriptSessionForRead>) {
  const result = await resolveLatestTranscriptSessionForRead(...args);
  result.resumeAttempt?.finish();
  return result;
}

// 【補足】各テストで HOME と設定ディレクトリを使い捨ての一時ディレクトリに向ける。
// _resetConfigHomeDirCache() は設定ホームのパスをキャッシュしている utils/paths.ts のキャッシュを消し、
// 差し替えた環境変数を確実に反映させるため。
beforeEach(async () => {
  tempHomeDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'transcript-session-service-'),
  );
  vi.stubEnv('HOME', tempHomeDir);
  vi.stubEnv(ENV_CONFIG_DIR, tempHomeDir);
  _resetConfigHomeDirCache();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  _resetConfigHomeDirCache();
  await fs.rm(tempHomeDir, { recursive: true, force: true });
});

// 【補足】以下 3 つは保存形式（TranscriptMessage）のユーザー/アシスタント/圧縮境界メッセージを作るヘルパー。
// makeCompactBoundaryMessage は会話圧縮（compact）の区切りを表す system メッセージ。
function makeUserMessage(
  sessionId: string,
  content: string,
  timestamp: string,
): TranscriptMessage {
  return {
    type: 'user',
    uuid: randomUUID(),
    parentUuid: null,
    isSidechain: false,
    timestamp,
    cwd: '/workspace/demo',
    sessionId,
    userType: 'external',
    version: '1.0.0',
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
): TranscriptMessage {
  return {
    type: 'assistant',
    uuid: randomUUID(),
    parentUuid: null,
    isSidechain: false,
    timestamp,
    cwd: '/workspace/demo',
    sessionId,
    userType: 'external',
    version: '1.0.0',
    message: {
      type: 'message',
      role: 'assistant',
      stop_sequence: null,
      container: null,
      context_management: null,
      id: randomUUID(),

      model: 'test-model',
      stop_reason: 'end_turn',

      usage: {
        ...cloneUsage(),
        input_tokens: 1,
        output_tokens: 2,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      content: [{ type: 'text', text: content }],
    },
  };
}

function makeCompactBoundaryMessage(
  sessionId: string,
  timestamp: string,
): TranscriptMessage {
  return {
    type: 'system',
    uuid: randomUUID(),
    parentUuid: null,
    isSidechain: false,
    timestamp,
    cwd: '/workspace/demo',
    sessionId,
    userType: 'external',
    version: '1.0.0',
    subtype: 'compact_boundary',
    content: 'Conversation compacted',
    level: 'info',
    isCompactSummary: true,
    compactMetadata: {
      trigger: 'manual',
      preTokens: 10,
      postTokens: 5,
      messagesSummarized: 1,
    },
  };
}

// 【補足】本物の Writer（createTestTranscriptWriter）でセッションファイルを書き出すヘルパー。
// options でカスタムタイトル・AI タイトル・要約・最後のプロンプト・ワークスペース・実行時設定などの
// メタデータエントリを追加でき、mtime でファイル更新時刻（= 一覧の lastUpdated）を固定できる。
// 冒頭の expect は、書き込み先が必ず一時 HOME の配下にあり、実際のユーザー環境を汚さないことの安全確認。
async function writeSession(
  projectRoot: string,
  sessionId: string,
  messages: TranscriptMessage[],
  options: {
    customTitle?: string;
    aiTitle?: string;
    summary?: string;
    lastPrompt?: string;
    directories?: string[];
    runtimeConfig?: Omit<
      RuntimeConfigEntry,
      'type' | 'sessionId' | 'timestamp'
    >;
    mtime?: Date;
  } = {},
) {
  const filePath = getSessionTranscriptPath(projectRoot, sessionId);
  const relativeTranscriptPath = path.relative(tempHomeDir, filePath);
  expect(relativeTranscriptPath).not.toBe('');
  expect(relativeTranscriptPath).not.toBe('..');
  expect(relativeTranscriptPath).not.toMatch(/^\.\.(?:[\\/]|$)/);
  expect(path.isAbsolute(relativeTranscriptPath)).toBe(false);
  const { writer } = await createTestTranscriptWriter({
    filePath,
    sessionId,
    cwd: projectRoot,
    entrypoint: 'cli',
    userType: 'external',
    version: '1.0.0',
    flushIntervalMs: 0,
  });

  const leafUuid = await writer.recordMessages(messages);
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
  if (options.runtimeConfig) {
    await writer.recordRuntimeConfig(options.runtimeConfig);
  }
  await writer.close();

  if (options.mtime) {
    await fs.utimes(filePath, options.mtime, options.mtime);
  }

  return filePath;
}

// 【補足】一覧表示（list）と再開対象解決（resolve）の振る舞いをまとめて検証する。
describe('transcriptSessionService', () => {
  // 【補足】再開用の上限付き読み込み（maxStructureEntries=2）で予算を超えたら、超えた候補を黙って除外して
  // 一覧を変えるのではなく、'budget' エラーで失敗すること。黙って除外すると番号指定の再開で別セッションを選んでしまう。
  // 最後に beginResumeRead() が通ることで、失敗時にも枠が解放されたことを確認している。
  it('fails bounded resume discovery rather than filtering over-budget candidates and changing selection', async () => {
    const projectRoot = '/workspace/bounded-catalog';
    for (const id of ['first', 'second', 'third']) {
      await writeSession(projectRoot, id, [makeUserMessage(id, 'prompt', '2026-01-01T00:00:00Z')]);
    }
    const attempt = await beginResumeRead({ limits: { maxStructureEntries: 2 } });
    try {
      await expect(listTranscriptSessions(projectRoot, undefined, {
        lightweight: true, forResume: true, resumeAttempt: attempt,
      })).rejects.toMatchObject({ reason: 'budget' });
    } finally {
      attempt.finish();
    }
    const next = await beginResumeRead();
    next.finish();
  });
  // 【補足】明示的に「空の会話」として確定した（active leaf=null を durable で記録した）セッションは再開・一覧対象になるが、
  // 起動時に自動で書かれただけのメタデータ（worktree-state のみ）のファイルは一覧に出ず、再開もエラーになること。
  it('resumes an acknowledged empty session but excludes ordinary startup metadata', async () => {
    const projectRoot = path.join(tempHomeDir, 'empty-project');
    await fs.mkdir(projectRoot, { recursive: true });
    const sessionId = 'acknowledged-empty';
    const filePath = getSessionTranscriptPath(projectRoot, sessionId);
    const { writer, store } = await createTestTranscriptWriter({
      filePath,
      sessionId,
      cwd: projectRoot,
      entrypoint: 'acp',
      initialWorkspaceDirectories: [projectRoot],
    });
    await writer.recordWorktreeState(null);
    await writer.recordActiveLeaf(null, { explicit: true, durable: true });
    await writer.flush();
    await writer.close();
    await store.close();
    const ordinaryId = 'ordinary-startup';
    const ordinaryPath = getSessionTranscriptPath(projectRoot, ordinaryId);
    await fs.writeFile(
      ordinaryPath,
      JSON.stringify({
        type: 'worktree-state',
        sessionId: ordinaryId,
        worktreeSession: null,
      }) + '\n',
    );
    const resumed = await resolveTranscriptSession(projectRoot, sessionId);
    expect(resumed.messages).toEqual([]);
    expect(resumed.sessionInfo.id).toBe(sessionId);
    for (const lightweight of [false, true]) {
      const sessions = await listTranscriptSessions(projectRoot, undefined, {
        lightweight,
      });
      expect(sessions.map((session) => session.id)).toEqual([sessionId]);
    }
    await expect(
      resolveTranscriptSession(projectRoot, ordinaryId),
    ).rejects.toThrow();
  });

  // 【補足】一覧に表示名・カスタムタイトル・メッセージ・全文（fullContent）などが正しく載ることの基本確認。
  it('lists transcript sessions and preserves title metadata', async () => {
    const projectRoot = '/workspace/demo';
    const sessionId = 'session-a';
    await writeSession(
      projectRoot,
      sessionId,
      [
        makeUserMessage(
          sessionId,
          'first question',
          '2026-04-14T00:00:00.000Z',
        ),
        makeAssistantMessage(
          sessionId,
          'first answer',
          '2026-04-14T00:00:05.000Z',
        ),
      ],
      {
        customTitle: 'Custom transcript title',
        directories: ['/workspace/demo', '/workspace/lib'],
        mtime: new Date('2026-04-14T00:10:00.000Z'),
      },
    );

    const sessions = await listTranscriptSessions(projectRoot, sessionId, {
      includeFullContent: true,
    });

    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: sessionId,
      file: sessionId,
      fileName: `${sessionId}.jsonl`,
      displayName: 'Custom transcript title',
      firstUserMessage: 'first question',
      isCurrentSession: true,
      directories: ['/workspace/demo', '/workspace/lib'],
      messageCount: 2,
      lastUpdated: '2026-04-14T00:10:00.000Z',
    });
    expect(sessions[0].messages).toEqual([
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
    ]);
    expect(sessions[0].fullContent).toContain('first answer');
  });

  // 【補足】最後に記録された git ブランチと、ファイルサイズ（fileSize）が一覧情報に反映されること。
  it('projects the latest recorded git branch and transcript file size', async () => {
    const projectRoot = '/workspace/demo';
    const sessionId = 'session-metadata';
    const firstMessage = makeUserMessage(
      sessionId,
      'first question',
      '2026-04-14T00:00:00.000Z',
    );
    firstMessage.gitBranch = 'feature/old';
    const lastMessage = makeAssistantMessage(
      sessionId,
      'latest answer',
      '2026-04-14T00:00:05.000Z',
    );
    lastMessage.gitBranch = 'feature/latest';
    const filePath = await writeSession(projectRoot, sessionId, [
      firstMessage,
      lastMessage,
    ]);

    const [session] = await listTranscriptSessions(projectRoot);
    const fileStats = await fs.stat(filePath);

    expect(session.gitBranch).toBe('feature/latest');
    expect(session.fileSize).toBe(fileStats.size);
  });

  // 【補足】relocate で変わった cwd と、現在有効な worktree 状態がメタデータから一覧情報に反映されること。
  it('projects relocated cwd and active worktree state from transcript metadata', async () => {
    const projectRoot = '/workspace/demo';
    const worktreeRoot = '/workspace/demo-worktree';
    const worktreeCwd = '/workspace/demo-worktree/apps/desktop';
    const sessionId = 'session-worktree-metadata';
    const filePath = await writeSession(projectRoot, sessionId, [
      makeUserMessage(
        sessionId,
        'work in isolation',
        '2026-04-14T00:00:00.000Z',
      ),
    ]);
    const worktreeSession = {
      originalCwd: projectRoot,
      preEnterOriginalCwd: projectRoot,
      worktreePath: worktreeRoot,
      worktreeCwd,
      worktreeName: 'feature',
      worktreeBranch: 'worktree-feature',
      sessionId,
    };
    await fs.appendFile(
      filePath,
      [
        { type: 'relocated', sessionId, relocatedCwd: worktreeRoot },
        { type: 'worktree-state', sessionId, worktreeSession },
      ]
        .map((entry) => JSON.stringify(entry))
        .join('\n') + '\n',
      'utf8',
    );

    const [session] = await listTranscriptSessions(projectRoot, sessionId);

    expect(session).toMatchObject({
      cwd: worktreeCwd,
      gitBranch: 'worktree-feature',
      worktreeSession,
    });
  });

  // 【補足】AI が生成したタイトル（ai-title）は中身を解釈・加工せず、そのまま表示に使うこと。
  it('treats persisted ai-title content as opaque metadata', async () => {
    const projectRoot = '/workspace/demo';
    const sessionId = 'session-invalid-ai-title';
    const aiTitle =
      '<tool_call> <function=list_files> <path> .</path> </function> </tool_call>';
    await writeSession(
      projectRoot,
      sessionId,
      [
        makeUserMessage(sessionId, '看下项目结构', '2026-04-14T00:00:00.000Z'),
        makeAssistantMessage(
          sessionId,
          '项目结构如下',
          '2026-04-14T00:00:05.000Z',
        ),
      ],
      {
        aiTitle,
        lastPrompt: '看下项目结构',
      },
    );

    const [session] = await listTranscriptSessions(projectRoot, sessionId);

    expect(session).toMatchObject({
      displayName: aiTitle,
      aiTitle,
      lastPrompt: '看下项目结构',
    });
  });

  // 【補足】ユーザーが明示的に付けたカスタムタイトルは、AI タイトルより優先して表示名になること。
  it('keeps an explicit custom title ahead of opaque ai-title metadata', async () => {
    const projectRoot = '/workspace/demo';
    const sessionId = 'session-protocol-shaped-custom-title';
    const customTitle = '<tool_call> investigation';
    await writeSession(
      projectRoot,
      sessionId,
      [
        makeUserMessage(
          sessionId,
          'Investigate protocol output',
          '2026-04-14T00:00:00.000Z',
        ),
        makeAssistantMessage(
          sessionId,
          'Investigation complete',
          '2026-04-14T00:00:05.000Z',
        ),
      ],
      {
        customTitle,
        aiTitle: '<tool_call> invalid generated title',
      },
    );

    const [session] = await listTranscriptSessions(projectRoot, sessionId);

    expect(session).toMatchObject({
      displayName: customTitle,
      customTitle,
      aiTitle: '<tool_call> invalid generated title',
    });
  });

  // 【補足】表示名には要約（summary）より最後のプロンプト（last prompt）を優先し、要約自体は情報として保持すること。
  it('prefers last prompt over summary for display name while preserving summary metadata', async () => {
    const projectRoot = '/workspace/demo';
    const sessionId = 'session-last-prompt';
    await writeSession(
      projectRoot,
      sessionId,
      [
        makeUserMessage(
          sessionId,
          'initial prompt',
          '2026-04-14T00:00:00.000Z',
        ),
        makeAssistantMessage(
          sessionId,
          'initial answer',
          '2026-04-14T00:00:05.000Z',
        ),
      ],
      {
        summary: 'Initial summary',
        lastPrompt: 'latest direction',
        mtime: new Date('2026-04-14T00:10:00.000Z'),
      },
    );

    const [session] = await listTranscriptSessions(projectRoot, sessionId);

    expect(session).toMatchObject({
      displayName: 'latest direction',
      summary: 'Initial summary',
      lastPrompt: 'latest direction',
    });
  });

  // 【補足】圧縮済みの大きなセッション（6MB の古いメッセージ付き）でも、圧縮境界より後の「現在の末尾」だけから一覧を作ること。
  // 古いメッセージ（stale-secret）は全文に含めず、ファイル先頭にあるカスタムタイトルは保持する。
  // 性能（巨大な古い部分を読まない）と、圧縮で消したはずの内容を表示しないことの両方が目的。
  it('lists large compacted sessions from the active tail while retaining session metadata', async () => {
    const projectRoot = '/workspace/demo';
    const sessionId = 'session-large-compact';
    const filePath = getSessionTranscriptPath(projectRoot, sessionId);
    const staleUser = makeUserMessage(
      sessionId,
      `stale-secret-${'x'.repeat(6 * 1024 * 1024)}`,
      '2026-04-14T00:00:00.000Z',
    );
    const boundary = makeCompactBoundaryMessage(
      sessionId,
      '2026-04-14T00:01:00.000Z',
    );
    boundary.logicalParentUuid = staleUser.uuid;
    const currentUser = makeUserMessage(
      sessionId,
      'current question',
      '2026-04-14T00:02:00.000Z',
    );
    currentUser.parentUuid = boundary.uuid;
    const currentAssistant = makeAssistantMessage(
      sessionId,
      'current answer',
      '2026-04-14T00:03:00.000Z',
    );
    currentAssistant.parentUuid = currentUser.uuid;
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      [
        {
          type: 'custom-title',
          sessionId,
          customTitle: 'Retained compact title',
        },
        staleUser,
        boundary,
        currentUser,
        currentAssistant,
      ]
        .map((entry) => JSON.stringify(entry))
        .join('\n') + '\n',
      'utf8',
    );

    const [session] = await listTranscriptSessions(projectRoot, sessionId, {
      includeFullContent: true,
    });

    expect(session).toMatchObject({
      id: sessionId,
      displayName: 'Retained compact title',
      customTitle: 'Retained compact title',
      firstUserMessage: 'current question',
    });
    expect(session?.fullContent).toContain('current answer');
    expect(session?.fullContent).not.toContain('stale-secret');
  });

  // 【補足】システムが内部的に挿入する XML 形式のユーザーメッセージを、セッションタイトルや最初のメッセージとして使わないこと。
  it('does not use internal XML user payloads as session titles', async () => {
    const projectRoot = '/workspace/demo';
    const sessionId = 'session-internal-payloads';
    await writeSession(projectRoot, sessionId, [
      makeUserMessage(
        sessionId,
        '<command-name>/resume</command-name>\n<command-message>resume</command-message>\n<command-args></command-args>',
        '2026-04-14T00:00:00.000Z',
      ),
      makeUserMessage(
        sessionId,
        '<bash-stdout>internal command output</bash-stdout><bash-stderr></bash-stderr>',
        '2026-04-14T00:00:01.000Z',
      ),
      makeUserMessage(
        sessionId,
        'real follow-up prompt',
        '2026-04-14T00:00:02.000Z',
      ),
      makeAssistantMessage(sessionId, 'answer', '2026-04-14T00:00:03.000Z'),
    ]);

    const [session] = await listTranscriptSessions(projectRoot, sessionId);

    expect(session).toMatchObject({
      displayName: 'real follow-up prompt',
      firstUserMessage: 'real follow-up prompt',
      lastPrompt: 'real follow-up prompt',
    });
  });

  // 【補足】スラッシュコマンドだけのセッションは一覧から除外し、シェル（bash 入力）だけのセッションは残すこと。
  it('excludes command-only sessions while retaining shell-only sessions', async () => {
    const projectRoot = '/workspace/demo';
    const commandSessionId = 'session-command-only';
    const bashSessionId = 'session-bash-only';

    await writeSession(
      projectRoot,
      commandSessionId,
      [
        makeUserMessage(
          commandSessionId,
          '<command-name>/resume</command-name>\n<command-message>resume</command-message>\n<command-args></command-args>',
          '2026-04-14T00:00:00.000Z',
        ),
      ],
      {
        aiTitle: 'Resume the conversation',
      },
    );
    await writeSession(projectRoot, bashSessionId, [
      makeUserMessage(
        bashSessionId,
        '<bash-input>pwd</bash-input>',
        '2026-04-14T00:01:00.000Z',
      ),
    ]);

    const sessions = await listTranscriptSessions(
      projectRoot,
      commandSessionId,
    );

    expect(sessions.map((session) => session.id)).toEqual([bashSessionId]);
    expect(sessions[0]).toMatchObject({
      displayName: '! pwd',
      firstUserMessage: '! pwd',
      messageCount: 1,
    });
  });

  // 【補足】通常のプロンプトが無いとき、コマンドや bash 入力を読みやすい形にして表示名の代わりに使うこと。
  it('uses readable command and bash-input fallbacks when no real prompt exists', async () => {
    const projectRoot = '/workspace/demo';
    const commandSessionId = 'session-command-fallback';
    const bashSessionId = 'session-bash-fallback';

    await writeSession(projectRoot, commandSessionId, [
      makeUserMessage(
        commandSessionId,
        '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>fast</command-args>',
        '2026-04-14T00:00:00.000Z',
      ),
      makeAssistantMessage(
        commandSessionId,
        'answer',
        '2026-04-14T00:00:01.000Z',
      ),
    ]);
    await writeSession(projectRoot, bashSessionId, [
      makeUserMessage(
        bashSessionId,
        '<bash-input>pwd</bash-input>',
        '2026-04-14T00:01:00.000Z',
      ),
      makeAssistantMessage(bashSessionId, 'answer', '2026-04-14T00:01:01.000Z'),
    ]);

    const sessions = await listTranscriptSessions(projectRoot);
    const commandSession = sessions.find(
      (session) => session.id === commandSessionId,
    );
    const bashSession = sessions.find(
      (session) => session.id === bashSessionId,
    );

    expect(commandSession).toMatchObject({
      displayName: '/model fast',
      firstUserMessage: '/model fast',
      lastPrompt: undefined,
    });
    expect(bashSession).toMatchObject({
      displayName: '! pwd',
      firstUserMessage: '! pwd',
      lastPrompt: undefined,
    });
  });

  // 【補足】古い形式の内部的な last-prompt メタデータ（XML 等）を、一覧表示時に読みやすい形へ正規化すること。
  it('normalizes stale internal last-prompt metadata when listing sessions', async () => {
    const projectRoot = '/workspace/demo';
    const sessionId = 'session-stale-last-prompt';
    await writeSession(
      projectRoot,
      sessionId,
      [
        makeUserMessage(
          sessionId,
          '<command-name>/resume</command-name>\n<command-message>resume</command-message>\n<command-args></command-args>',
          '2026-04-14T00:00:00.000Z',
        ),
        makeAssistantMessage(sessionId, 'answer', '2026-04-14T00:00:01.000Z'),
      ],
      {
        lastPrompt:
          '<command-name>/resume</command-name> <command-message>resume</command-message> <command-args></command-args>',
      },
    );

    const [session] = await listTranscriptSessions(projectRoot, sessionId);

    expect(session).toMatchObject({
      displayName: '/resume',
      firstUserMessage: '/resume',
      lastPrompt: '/resume',
    });
  });

  // 【補足】isMeta（非表示）や isVisibleInTranscriptOnly（履歴表示専用）のユーザーメッセージは、最初のメッセージ・件数・全文の計算から除外すること。
  it('skips hidden and transcript-only user messages in session metadata', async () => {
    const projectRoot = '/workspace/demo';
    const sessionId = 'session-hidden';
    const filePath = getSessionTranscriptPath(projectRoot, sessionId);
    const { writer } = await createTestTranscriptWriter({
      filePath,
      sessionId,
      cwd: projectRoot,
      entrypoint: 'cli',
      userType: 'external',
      version: '1.0.0',
      flushIntervalMs: 0,
    });

    const hidden = makeUserMessage(
      sessionId,
      'hidden metadata',
      '2026-04-14T00:00:00.000Z',
    );
    hidden.isMeta = true;
    const transcriptOnly = makeUserMessage(
      sessionId,
      'transcript-only metadata',
      '2026-04-14T00:00:01.000Z',
    );
    transcriptOnly.isVisibleInTranscriptOnly = true;
    const visible = makeUserMessage(
      sessionId,
      'visible prompt',
      '2026-04-14T00:00:02.000Z',
    );
    const assistant = makeAssistantMessage(
      sessionId,
      'visible reply',
      '2026-04-14T00:00:03.000Z',
    );

    await writer.recordMessages([hidden, transcriptOnly, visible, assistant]);
    await writer.close();

    const [session] = await listTranscriptSessions(projectRoot, sessionId, {
      includeFullContent: true,
    });

    expect(session).toMatchObject({
      firstUserMessage: 'visible prompt',
      displayName: 'visible prompt',
      messageCount: 2,
    });
    expect(session?.messages).toEqual([
      { role: 'user', content: 'visible prompt' },
      { role: 'assistant', content: 'visible reply' },
    ]);
    expect(session?.fullContent).not.toContain('hidden metadata');
    expect(session?.fullContent).not.toContain('transcript-only metadata');
  });

  // 【補足】圧縮境界と圧縮要約しか残っていないセッションも一覧に出し（件数は 0、表示名は last prompt）、再開時には system と要約 user メッセージが返ること。第 2 引数は現在のセッション ID で、一覧から除外する対象。
  it('lists compacted sessions whose chain only contains a compact summary', async () => {
    const projectRoot = '/workspace/demo';
    const sessionId = 'session-compact-only';
    const compactSummary = makeUserMessage(
      sessionId,
      'Summary:\nThe user said hi.',
      '2026-04-14T00:00:01.000Z',
    );
    compactSummary.isCompactSummary = true;

    await writeSession(
      projectRoot,
      sessionId,
      [
        makeCompactBoundaryMessage(sessionId, '2026-04-14T00:00:00.000Z'),
        compactSummary,
      ],
      {
        lastPrompt: 'hi',
        mtime: new Date('2026-04-14T00:10:00.000Z'),
      },
    );

    const sessions = await listTranscriptSessions(projectRoot, 'other-session');

    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: sessionId,
      displayName: 'hi',
      lastPrompt: 'hi',
      messageCount: 0,
      userMessageCount: 0,
      lastUpdated: '2026-04-14T00:10:00.000Z',
    });

    const resolved = await resolveTranscriptSession(
      projectRoot,
      sessionId,
      'other-session',
    );
    expect(resolved.messages.map((message) => message.type)).toEqual([
      'system',
      'user',
    ]);
    expect(resolved.messages[1]?.isCompactSummary).toBe(true);
  });

  // 【補足】旧バージョン（v0.1.33）の形式で parentUuid が uuid ではなく message.id を指している履歴も、正しくチェーンをたどって一覧に出せること（後方互換性）。
  it('lists legacy sessions whose parentUuid points to message.id', async () => {
    const projectRoot = '/workspace/demo';
    const sessionId = 'legacy-session';
    const filePath = getSessionTranscriptPath(projectRoot, sessionId);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      [
        JSON.stringify({
          uuid: 'legacy-user-uuid',
          parentUuid: '',
          isSidechain: false,
          userType: 'external',
          cwd: projectRoot,
          sessionId,
          version: 'v0.1.33',
          type: 'user',
          timestamp: '2026-04-23T09:53:21.228Z',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'legacy prompt' }],
            id: 'legacy-user-message-id',
          },
          isMeta: false,
        }),
        JSON.stringify({
          uuid: 'legacy-assistant-uuid',
          parentUuid: 'legacy-user-message-id',
          isSidechain: false,
          userType: 'external',
          cwd: projectRoot,
          sessionId,
          version: 'v0.1.33',
          type: 'assistant',
          timestamp: '2026-04-23T09:53:21.247Z',
          message: {
            role: 'assistant',
            id: 'legacy-assistant-message-id',
            content: [{ type: 'text', text: 'legacy reply', citations: null }],
            usage: {
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
              input_tokens: 0,
              output_tokens: 0,
            },
          },
          isMeta: false,
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const sessions = await listTranscriptSessions(projectRoot);

    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: sessionId,
      firstUserMessage: 'legacy prompt',
      displayName: 'legacy prompt',
      messageCount: 2,
    });
  });

  // 【補足】resolveLatestTranscriptSession が最も新しいセッションを選び、実行時用のメッセージ列と表示情報を返すこと。
  it('resolves the most recent transcript session and returns runtime messages', async () => {
    const projectRoot = '/workspace/demo';
    await writeSession(
      projectRoot,
      'session-1',
      [
        makeUserMessage('session-1', 'older', '2026-04-14T00:00:00.000Z'),
        makeAssistantMessage(
          'session-1',
          'reply 1',
          '2026-04-14T00:00:05.000Z',
        ),
      ],
      { mtime: new Date('2026-04-14T00:01:00.000Z') },
    );
    await writeSession(
      projectRoot,
      'session-2',
      [
        makeUserMessage('session-2', 'newer', '2026-04-14T01:00:00.000Z'),
        makeAssistantMessage(
          'session-2',
          'reply 2',
          '2026-04-14T01:00:05.000Z',
        ),
      ],
      { mtime: new Date('2026-04-14T01:01:00.000Z') },
    );

    const result = await resolveLatestTranscriptSession(projectRoot);

    expect(result.messages.map((message) => message.type)).toEqual([
      'user',
      'assistant',
    ]);
    expect(result.sessionPath).toContain('session-2.jsonl');
    expect(result.displayInfo).toContain('Session 1');
  });

  // 【補足】選ばれたセッションの実行時設定（runtime-config: モデル等）も一緒に返されること。再開時に同じ設定を復元するため。
  it('resolves runtime config metadata with the selected session', async () => {
    const projectRoot = '/workspace/demo';
    const sessionId = randomUUID();
    const user = makeUserMessage(sessionId, 'hi', '2026-04-14T00:00:00.000Z');
    const assistant = makeAssistantMessage(
      sessionId,
      'hello',
      '2026-04-14T00:00:05.000Z',
    );
    assistant.parentUuid = user.uuid;

    await writeSession(projectRoot, sessionId, [user, assistant], {
      runtimeConfig: {
        model: 'model-a',
        reasoningEffort: 'high',
        contextWindow: 256000,
      },
    });

    const result = await resolveTranscriptSession(projectRoot, sessionId);

    expect(result.runtimeConfig).toMatchObject({
      type: 'runtime-config',
      sessionId,
      model: 'model-a',
      reasoningEffort: 'high',
      contextWindow: 256000,
    });
  });

  // 【補足】「最新」は開始時刻ではなく最終更新時刻（lastUpdated）で判定すること。古く始めて最近まで使っていたセッションを優先する。
  it('resolves the most recent transcript session by lastUpdated rather than startTime', async () => {
    const projectRoot = '/workspace/demo';
    await writeSession(
      projectRoot,
      'session-older-start-newer-update',
      [
        makeUserMessage(
          'session-older-start-newer-update',
          'older start time',
          '2026-04-14T00:00:00.000Z',
        ),
        makeAssistantMessage(
          'session-older-start-newer-update',
          'reply 1',
          '2026-04-14T00:00:05.000Z',
        ),
      ],
      { mtime: new Date('2026-04-14T03:00:00.000Z') },
    );
    await writeSession(
      projectRoot,
      'session-newer-start-older-update',
      [
        makeUserMessage(
          'session-newer-start-older-update',
          'newer start time',
          '2026-04-14T01:00:00.000Z',
        ),
        makeAssistantMessage(
          'session-newer-start-older-update',
          'reply 2',
          '2026-04-14T01:00:05.000Z',
        ),
      ],
      { mtime: new Date('2026-04-14T02:00:00.000Z') },
    );

    const result = await resolveLatestTranscriptSession(projectRoot);

    expect(result.sessionInfo.id).toBe('session-older-start-newer-update');
  });

  // 【補足】存在しない番号や不正な識別子を指定すると TranscriptSessionError を投げること。
  it('throws a transcript session error for invalid identifiers', async () => {
    const projectRoot = '/workspace/demo';
    await writeSession(projectRoot, 'session-1', [
      makeUserMessage('session-1', 'hello', '2026-04-14T00:00:00.000Z'),
    ]);

    await expect(
      resolveTranscriptSession(projectRoot, '999'),
    ).rejects.toMatchObject({
      code: 'INVALID_SESSION_IDENTIFIER',
    });

    await expect(
      resolveTranscriptSession(projectRoot, 'latest'),
    ).rejects.toMatchObject({
      code: 'INVALID_SESSION_IDENTIFIER',
    });
  });

  // 【補足】セッション ID を直接指定した場合は、ディレクトリ列挙（readdir）も全件スキャンもせずに解決すること。存在しない場合もそれらを使わずエラーにする。番号指定と違い一覧が不要なので高速に済ませる。
  it.each([true, false])('explicit ID bypasses enumeration and full scans (exists=%s)', async (exists) => {
    const projectRoot = '/workspace/demo';
    const id = 'direct-session';
    await writeSession(projectRoot, id, [
      makeUserMessage(id, 'direct prompt', '2026-04-14T00:00:00.000Z'),
    ]);
    const readdir = vi.spyOn(fs, 'readdir').mockRejectedValue(new Error('must not enumerate sessions'));
    const scan = vi.spyOn(EntryScanner.prototype, 'scan').mockRejectedValue(new Error('must not load full index'));
    try {
      if (exists) {
        const result = await resolveTranscriptSession(projectRoot, id);
        expect(result.sessionInfo.id).toBe(id);
        expect(result.sessionInfo.firstUserMessage).toBe('direct prompt');
      } else {
        await expect(resolveTranscriptSession(projectRoot, 'missing-session-id')).rejects.toMatchObject({
          code: 'INVALID_SESSION_IDENTIFIER',
        });
      }
      expect(readdir).not.toHaveBeenCalled();
      expect(scan).not.toHaveBeenCalled();
    } finally {
      readdir.mockRestore();
      scan.mockRestore();
    }
  });

  // 【補足】アシスタント応答が来る前に中断された（ユーザーメッセージだけの）セッションも再開対象として解決できること。
  it('resolves a session whose only turn was interrupted before any assistant message', async () => {
    const projectRoot = '/workspace/demo';
    const sessionId = 'session-interrupted-first-turn';
    const promptText =
      '<user-pasted-image file="/uploads/a.png" /> summarize this';
    const prompt: TranscriptMessage = {
      type: 'user',
      uuid: randomUUID(),
      parentUuid: null,
      isSidechain: false,
      timestamp: '2026-10-12T09:45:43.582Z',
      cwd: projectRoot,
      sessionId,
      userType: 'external',
      version: '1.0.0',
      origin: { kind: 'human' },
      humanInput: { text: promptText, mode: 'prompt' },
      message: {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '<system-reminder>\nUser environment\n</system-reminder>',
          },
          {
            type: 'image',
            source: { type: 'url', url: 'https://example.test/a.png' },
          },
          { type: 'text', text: promptText },
        ],
      },
    };
    const interrupt: TranscriptMessage = {
      type: 'user',
      uuid: randomUUID(),
      parentUuid: prompt.uuid,
      isSidechain: false,
      timestamp: '2026-10-12T09:46:03.094Z',
      cwd: projectRoot,
      sessionId,
      userType: 'external',
      version: '1.0.0',
      message: {
        role: 'user',
        content: [{ type: 'text', text: '[Request interrupted by user]' }],
      },
    };

    await writeSession(projectRoot, sessionId, [prompt, interrupt]);

    const result = await resolveTranscriptSession(projectRoot, sessionId);

    expect(result.sessionPath).toContain(`${sessionId}.jsonl`);
    expect(result.messages.map((message) => message.type)).toEqual([
      'user',
      'user',
    ]);
  });

  // 【補足】fork（別セッションからの分岐）元の情報は、ルートメッセージではなく末尾（leaf）メッセージの forkedFrom を採用すること。分岐点は最新の位置で表すため。
  it('reports the branch point from the fork leaf rather than the root message', async () => {
    const projectRoot = '/workspace/demo';
    const sessionId = 'fork-session';
    const user = makeUserMessage(
      sessionId,
      'forked question',
      '2026-04-14T00:00:00.000Z',
    );
    const assistant = makeAssistantMessage(
      sessionId,
      'forked answer',
      '2026-04-14T00:00:05.000Z',
    );
    user.forkedFrom = {
      sessionId: 'source-session',
      messageUuid: 'source-root',
    };
    assistant.parentUuid = user.uuid;
    assistant.forkedFrom = {
      sessionId: 'source-session',
      messageUuid: 'source-leaf',
    };

    await writeSession(projectRoot, sessionId, [user, assistant]);

    const sessions = await listTranscriptSessions(projectRoot);

    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.forkedFrom).toEqual({
      sessionId: 'source-session',
      messageUuid: 'source-leaf',
    });
  });

  // 【補足】一覧は lastUpdated の新しい順に並び、index（/resume で番号指定に使う値）が 1 から振られること。
  it('lists transcript sessions newest-first by lastUpdated', async () => {
    const projectRoot = '/workspace/demo';
    await writeSession(
      projectRoot,
      'session-1',
      [
        makeUserMessage('session-1', 'older', '2026-04-14T00:00:00.000Z'),
        makeAssistantMessage(
          'session-1',
          'reply 1',
          '2026-04-14T00:00:05.000Z',
        ),
      ],
      { mtime: new Date('2026-04-14T00:01:00.000Z') },
    );
    await writeSession(
      projectRoot,
      'session-2',
      [
        makeUserMessage('session-2', 'newer', '2026-04-14T01:00:00.000Z'),
        makeAssistantMessage(
          'session-2',
          'reply 2',
          '2026-04-14T01:00:05.000Z',
        ),
      ],
      { mtime: new Date('2026-04-14T01:01:00.000Z') },
    );

    const sessions = await listTranscriptSessions(projectRoot);

    expect(sessions.map((session) => session.id)).toEqual([
      'session-2',
      'session-1',
    ]);
    expect(sessions.map((session) => session.index)).toEqual([1, 2]);
  });

  // 【補足】lightweight（選択画面用の軽量一覧）では、重い全件スキャン（scan）や再開用の上限付き読み込み（consume）を呼ばないこと。spy で呼ばれたら失敗するよう仕込んでいる。
  it('builds the lightweight picker catalog without invoking the resume scanner', async () => {
    const projectRoot = '/workspace/demo';
    const validSessionId = 'bounded-valid';
    const commandSessionId = 'bounded-command-only';
    await writeSession(
      projectRoot,
      validSessionId,
      [
        makeUserMessage(
          validSessionId,
          'catalog prompt',
          '2026-04-14T00:00:00.000Z',
        ),
        makeAssistantMessage(
          validSessionId,
          'catalog answer',
          '2026-04-14T00:00:01.000Z',
        ),
      ],
      { aiTitle: 'Catalog title' },
    );
    await writeSession(projectRoot, commandSessionId, [
      makeUserMessage(
        commandSessionId,
        '<command-name>/resume</command-name>\n<command-message>resume</command-message>\n<command-args></command-args>',
        '2026-04-14T00:01:00.000Z',
      ),
    ]);
    const scanSpy = vi
      .spyOn(EntryScanner.prototype, 'scan')
      .mockRejectedValue(new Error('resume scanner must not run'));
    const consumeSpy = vi.spyOn(EntryScanner.prototype, 'consume').mockRejectedValue(new Error('bounded resume must not run for listing'));

    try {
      const sessions = await listTranscriptSessions(projectRoot, undefined, {
        lightweight: true,
      });

      expect(sessions).toHaveLength(1);
      expect(sessions[0]).toMatchObject({
        id: validSessionId,
        displayName: 'Catalog title',
        firstUserMessage: 'catalog prompt',
        messageCount: 0,
        userMessageCount: 0,
        isMetadataOnly: true,
      });
      expect(scanSpy).not.toHaveBeenCalled();
      expect(consumeSpy).not.toHaveBeenCalled();
    } finally {
      scanSpy.mockRestore();
      consumeSpy.mockRestore();
    }
  });

  // 【補足】多数のセッションを一覧するとき、同時に走るスキャンは最大 8 件に制限されること（ファイルディスクリプタやメモリの枯渇防止）。scan をモックして同時実行数の最大値を計測している。
  it('bounds concurrent transcript scans while listing many sessions', async () => {
    const projectRoot = '/workspace/demo';
    await Promise.all(
      Array.from({ length: 12 }, (_, index) => {
        const sessionId = `bounded-session-${index}`;
        return writeSession(projectRoot, sessionId, [
          makeUserMessage(
            sessionId,
            `question ${index}`,
            '2026-04-14T00:00:00.000Z',
          ),
          makeAssistantMessage(
            sessionId,
            `answer ${index}`,
            '2026-04-14T00:00:01.000Z',
          ),
        ]);
      }),
    );
    const originalScan = EntryScanner.prototype.scan;
    let activeScans = 0;
    let maximumActiveScans = 0;
    const scanSpy = vi
      .spyOn(EntryScanner.prototype, 'scan')
      .mockImplementation(async function (
        this: EntryScanner,
        filePath,
        profile,
      ) {
        activeScans++;
        maximumActiveScans = Math.max(maximumActiveScans, activeScans);
        await new Promise<void>((resolve) => setImmediate(resolve));
        try {
          return await originalScan.call(this, filePath, profile);
        } finally {
          activeScans--;
        }
      });

    try {
      await expect(listTranscriptSessions(projectRoot)).resolves.toHaveLength(
        12,
      );
      expect(maximumActiveScans).toBe(8);
    } finally {
      scanSpy.mockRestore();
    }
  });
});
