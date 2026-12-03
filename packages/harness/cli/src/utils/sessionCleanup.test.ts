/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ENV_CONFIG_DIR } from '@qwen-code/core';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  TranscriptStore,
  modelMessageToAssistantPayload,
  type Config,
  type UserMessage,
  type AssistantMessage,
  getSessionTranscriptPath,
  getSubagentTranscriptDir,
  getTranscriptProjectDir,
  TOOL_OUTPUTS_DIR,
  runLogger,
  _resetConfigHomeDirCache,
} from '@qwen-code/core';
import { mergeSettings, type Settings } from '../config/settings.js';

// 【補足】このファイルの役割: sessionCleanup.ts の cleanupExpiredSessions() の単体テスト。
// この関数は起動後の遅延タスク（utils/deferredStartupTasks.ts）から呼ばれ、設定
// general.sessionRetention（enabled / maxAge / maxCount）に従って、保持期間を過ぎた
// セッションのトランスクリプト（会話履歴 JSONL）と関連成果物を削除する。
// 関連成果物 = logs/session-<id>.jsonl、ツール出力ディレクトリ、サブエージェントのトランスクリプトなど。
// 検証の観点:
//   1. 明示的に enabled: true にしたときだけ削除する（オプトイン）。
//   2. 現在のセッション・期限内のセッション・壊れているが期限内のファイルは残す。
//   3. 関連成果物の削除や worktree 所有権の解放に失敗したら、トランスクリプト本体も残して failed を数える
//      （本体だけ消えて成果物が孤立するのを防ぎ、次回の再試行で消せるようにする）。
//   4. 設定が不正なら警告を出してクリーンアップ自体を無効化する。
// 実ファイルシステム上の一時ディレクトリ（os.tmpdir()）に HOME と設定ディレクトリを向けて、本物のファイルで検証する。

// 【補足】vi.hoisted() で作った値は vi.mock() のファクトリより先に初期化されるため、ファクトリ内から参照できる
// （vi.mock は import より前に巻き上げ（hoist）られるので、通常の const は参照できない）。

const transcriptDeletionMocks = vi.hoisted(() => ({
  releaseOwnership: vi.fn(),
}));

// 【補足】core の実装はそのまま使い（importOriginal）、worktree の所有権解放関数だけを差し替える。
// これにより「所有権を解放できなかった」ケースをテストから再現できる。
vi.mock('@qwen-code/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/core')>()),
  releasePersistedWorktreeSessionOwnership:
    transcriptDeletionMocks.releaseOwnership,
}));

import {
  cleanupExpiredSessions,
  cleanupToolOutputFiles,
} from './sessionCleanup.js';
import { cleanupDiagnosticLogs } from './diagnosticLogCleanup.js';

describe('cleanupExpiredSessions', () => {
  let tempHomeDir: string;
  let tempProjectDir: string;

  // 【補足】テストごとに一時的なホーム/プロジェクトディレクトリを作り、環境変数 HOME と設定ディレクトリを向ける。
  // 実ユーザーの ~/.qwen を絶対に触らないための隔離。_resetConfigHomeDirCache() は core が
  // キャッシュしている設定ディレクトリのパスをリセットし、差し替えた環境変数を確実に反映させる。
  // ログ出力はノイズになるのでスパイで黙らせる（warn は最後のテストで呼び出し内容も検証する）。
  beforeEach(async () => {
    tempHomeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-home-'));
    tempProjectDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'session-project-'),
    );
    vi.stubEnv('HOME', tempHomeDir);
    vi.stubEnv(ENV_CONFIG_DIR, path.join(tempHomeDir, '.qwen'));
    _resetConfigHomeDirCache();
    vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    vi.spyOn(runLogger, 'debug').mockImplementation(() => {});
    vi.spyOn(runLogger, 'error').mockImplementation(() => {});
    transcriptDeletionMocks.releaseOwnership.mockReset();
    transcriptDeletionMocks.releaseOwnership.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    _resetConfigHomeDirCache();
    vi.restoreAllMocks();
    await fs.rm(tempHomeDir, { recursive: true, force: true });
    await fs.rm(tempProjectDir, { recursive: true, force: true });
  });

  // 【補足】cleanupExpiredSessions() が参照する Config のメソッドだけを持つフェイクを作る。
  // currentSessionId は「実行中のセッション」として削除対象から除外されるべき ID。
  function createConfig(
    overrides: Partial<Config> = {},
    currentSessionId = 'current-session',
    projectRoot = '/workspace/demo',
  ): Config {
    const transcriptStore = new TranscriptStore();
    return {
      storage: {
        getProjectTempDir: () => tempProjectDir,
      },
      getSessionId: () => currentSessionId,
      getProjectRoot: () => projectRoot,
      getSessionArtifactProjectRoot: () => projectRoot,
      getTranscriptStore: () => transcriptStore,
      getDebugMode: () => false,
      initialize: async () => undefined,
      ...overrides,
    } as unknown as Config;
  }

  function makeUserMessage(
    sessionId: string,
    content: string,
    timestamp: string,
  ): UserMessage {
    return {
      type: 'user',
      uuid: `${sessionId}-user-${timestamp}`,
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
      uuid: `${sessionId}-assistant-${timestamp}`,
      timestamp,
      sessionId,
      message: modelMessageToAssistantPayload({
        messageId: `${sessionId}-assistant-message`,

        model: 'test-model',
        stopReason: 'end_turn',

        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
        },
        blocks: [{ type: 'text', text: content }],
      }),
    };
  }

  // 【補足】本物の TranscriptStore で user → assistant の 2 メッセージを持つトランスクリプトを書き、
  // fs.utimes() でファイルの更新時刻（mtime）を指定日時に変える。保持期間の判定に使われる時刻を
  // 「45 日前」などに偽装して、実際に日数を待たずに期限切れセッションを作るため。
  async function writeTranscriptSession(options: {
    projectRoot?: string;
    sessionId: string;
    firstUser: string;
    assistant: string;
    timestamp: string;
    mtime: Date;
  }) {
    const projectRoot = options.projectRoot ?? '/workspace/demo';
    const sessionPath = getSessionTranscriptPath(
      projectRoot,
      options.sessionId,
    );
    const writer = await new TranscriptStore().acquireSessionWriter({
      filePath: sessionPath,
      sessionId: options.sessionId,
      cwd: projectRoot,
      entrypoint: 'cli',
      userType: 'external',
      version: '1.0.0',
    });

    await writer.recordMessages([
      makeUserMessage(options.sessionId, options.firstUser, options.timestamp),
      makeAssistantMessage(
        options.sessionId,
        options.assistant,
        new Date(new Date(options.timestamp).getTime() + 1000).toISOString(),
      ),
    ]);
    await writer.close();
    await fs.utimes(sessionPath, options.mtime, options.mtime);
    return sessionPath;
  }

  // 【補足】セッションに付随する成果物（診断ログ、ツール出力ディレクトリ、セッション ID 名のディレクトリ）を作る。
  // トランスクリプト削除時にこれらも一緒に消えるか（または残るか）を確認するために使う。
  async function writeArtifacts(sessionId: string) {
    const logsDir = path.join(tempProjectDir, 'logs');
    const outputsDir = path.join(tempProjectDir, TOOL_OUTPUTS_DIR);
    const topLevelDir = path.join(tempProjectDir, sessionId);
    await fs.mkdir(logsDir, { recursive: true });
    await fs.mkdir(outputsDir, { recursive: true });
    await fs.mkdir(path.join(outputsDir, `session-${sessionId}`), {
      recursive: true,
    });
    await fs.mkdir(topLevelDir, { recursive: true });
    await fs.writeFile(
      path.join(logsDir, `session-${sessionId}.jsonl`),
      'log content',
    );
    await fs.writeFile(
      path.join(outputsDir, `session-${sessionId}`, 'output.txt'),
      'tool output',
    );
  }

  // 【補足】親セッション配下のサブエージェント（subagent）のトランスクリプトと、そのログ・ツール出力を作る。
  // 親セッション削除時にサブエージェントの成果物も削除されるかを確認するために使う。
  async function writeSubagentArtifacts(
    parentSessionId: string,
    subagentSessionIds: string[],
  ) {
    const subagentDir = getSubagentTranscriptDir(
      '/workspace/demo',
      parentSessionId,
    );
    const logsDir = path.join(tempProjectDir, 'logs');
    await fs.mkdir(subagentDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });

    for (const sessionId of subagentSessionIds) {
      await fs.writeFile(
        path.join(subagentDir, `agent-${sessionId}.jsonl`),
        '{}',
      );
      await fs.writeFile(
        path.join(logsDir, `session-${sessionId}.jsonl`),
        '{}',
      );
      await fs.mkdir(
        path.join(tempProjectDir, TOOL_OUTPUTS_DIR, `session-${sessionId}`),
        {
          recursive: true,
        },
      );
    }
  }

  // 【補足】セッション削除はユーザーのデータを消す操作なので、enabled: true を明示した場合だけ有効になる
  // （オプトイン）。設定なし・maxAge のみ・enabled: false ではどれも 45 日前のセッションを残すことを確認する。
  // `$name` はテスト名にケースの name プロパティを埋め込む vitest の書式。
  it.each([
    {
      name: 'no retention settings',
      retention: undefined,
      shouldDelete: false,
    },
    {
      name: 'only maxAge configured',
      retention: { maxAge: '30d' },
      shouldDelete: false,
    },
    {
      name: 'explicitly disabled',
      retention: { enabled: false },
      shouldDelete: false,
    },
    {
      name: 'explicitly enabled',
      retention: { enabled: true },
      shouldDelete: true,
    },
  ])('requires opt-in with $name', async ({ retention, shouldDelete }) => {
    const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
    const sessionPath = await writeTranscriptSession({
      sessionId: 'old-session',
      firstUser: 'old question',
      assistant: 'old answer',
      timestamp: oldDate.toISOString(),
      mtime: oldDate,
    });
    const settings = mergeSettings(
      retention ? { general: { sessionRetention: retention } } : {},
      {},
      true,
    );

    const result = await cleanupExpiredSessions(createConfig(), settings);

    expect(existsSync(sessionPath)).toBe(!shouldDelete);
    expect(result.disabled).toBe(!shouldDelete);
    expect(result.deleted).toBe(shouldDelete ? 1 : 0);
    expect(result.failed).toBe(0);
  });

  // 【補足】既定設定のまま 3 種類のクリーンアップ（セッション、ツール出力、診断ログ）を並行実行しても、
  // 古い診断ログ（diagnostics/runs/old-run）だけが消え、45 日前の会話とその成果物は残り、
  // そのまま再開（resolveSession）して追記・続行できることを確認する統合的なテスト。
  // 診断ログの掃除が誤って会話履歴を巻き込まないことを保証する。
  it('resumes a 45-day-old conversation with its artifacts after diagnostic cleanup', async () => {
    const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
    const sessionPath = await writeTranscriptSession({
      sessionId: 'old-session',
      firstUser: 'old question',
      assistant: 'old answer',
      timestamp: oldDate.toISOString(),
      mtime: oldDate,
    });
    await writeArtifacts('old-session');
    await writeSubagentArtifacts('old-session', ['old-agent']);
    const outputPath = path.join(
      tempProjectDir,
      TOOL_OUTPUTS_DIR,
      'session-old-session',
      'output.txt',
    );
    const outputsDir = path.dirname(outputPath);
    for (const filePath of [outputPath, outputsDir]) {
      await fs.utimes(filePath, oldDate, oldDate);
    }
    const logsRoot = path.join(tempProjectDir, 'diagnostics');
    const runDir = path.join(logsRoot, 'runs', 'old-run');
    await fs.mkdir(runDir, { recursive: true });
    await fs.writeFile(path.join(runDir, 'qwen.log'), 'diagnostic log');
    await fs.utimes(runDir, oldDate, oldDate);
    const settings = mergeSettings({}, {}, true);
    const results = await Promise.all([
      cleanupExpiredSessions(createConfig(), settings),
      cleanupToolOutputFiles(settings, false, tempProjectDir),
      cleanupDiagnosticLogs({ logsRoot, currentRunId: 'current-run' }),
    ]);
    expect(results.every((result) => result.failed === 0)).toBe(true);

    expect(existsSync(runDir)).toBe(false);
    expect(await fs.readFile(outputPath, 'utf8')).toBe('tool output');
    expect(
      existsSync(getSubagentTranscriptDir('/workspace/demo', 'old-session')),
    ).toBe(true);
    const store = new TranscriptStore();
    const resumed = await store
      .repository()
      .resolveSession(sessionPath, { sessionId: 'old-session' });
    expect(resumed?.messages).toHaveLength(2);
    expect(resumed?.messages[0]).toMatchObject({
      message: { content: 'old question' },
    });
    const writer = await store.acquireSessionWriter({
      filePath: sessionPath,
      sessionId: 'old-session',
      cwd: '/workspace/demo',
      entrypoint: 'cli',
      userType: 'external',
      version: '1.0.0',
    });
    await writer.recordMessages([
      makeUserMessage('old-session', 'continue', new Date().toISOString()),
    ]);
    await writer.close();
    const continued = await store
      .repository()
      .resolveSession(sessionPath, { sessionId: 'old-session' });
    expect(continued?.messages).toHaveLength(3);
    expect(continued?.messages.at(-1)).toMatchObject({
      message: { content: 'continue' },
    });
    await store.close();
  });

  // 【補足】無効時はファイルを一切走査せず、disabled: true と全カウント 0 を返す。
  it('returns early when cleanup is disabled', async () => {
    const config = createConfig();
    const settings: Settings = {
      general: { sessionRetention: { enabled: false } },
    };

    const result = await cleanupExpiredSessions(config, settings);

    expect(result).toEqual({
      disabled: true,
      scanned: 0,
      deleted: 0,
      skipped: 0,
      failed: 0,
    });
  });

  // 【補足】トランスクリプト用ディレクトリがまだない（初回起動など）場合も、エラーにせず何もしない。
  it('returns no-op when transcript project directory does not exist', async () => {
    const config = createConfig();
    const settings: Settings = {
      general: { sessionRetention: { enabled: true, maxAge: '30d' } },
    };

    const result = await cleanupExpiredSessions(config, settings);

    expect(result).toEqual({
      disabled: false,
      scanned: 0,
      deleted: 0,
      skipped: 0,
      failed: 0,
    });
  });

  // 【補足】git worktree 上で実行中は getProjectRoot() が worktree のパスを返すが、
  // トランスクリプトは元プロジェクト（getSessionArtifactProjectRoot()）側に保存されている。
  // 走査対象が元プロジェクト側であること（＝期限切れセッションを正しく削除できること）を確認する。
  it('scans the stable artifact root while a worktree is the runtime root', async () => {
    const artifactProjectRoot = '/workspace/original-project';
    const runtimeWorktreeRoot =
      '/workspace/original-project/.qwen/worktrees/feature';
    const config = createConfig({
      getProjectRoot: () => runtimeWorktreeRoot,
      getSessionArtifactProjectRoot: () => artifactProjectRoot,
    });
    const sessionPath = await writeTranscriptSession({
      projectRoot: artifactProjectRoot,
      sessionId: 'expired-worktree-session',
      firstUser: 'old question',
      assistant: 'old answer',
      timestamp: '2025-01-01T00:00:00.000Z',
      mtime: new Date('2025-01-01T00:00:00.000Z'),
    });

    const result = await cleanupExpiredSessions(config, {
      general: { sessionRetention: { enabled: true, maxAge: '1d' } },
    });

    expect(result.deleted).toBe(1);
    await expect(fs.stat(sessionPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】基本ケース: 現在・45 日前・5 日前の 3 セッションのうち、maxAge 30 日を過ぎた 45 日前の 1 件だけを、
  // 診断ログ・ツール出力・サブエージェントの成果物ごと削除する。現在のセッションは期間に関係なく残す。
  it('deletes expired transcript sessions and related artifacts', async () => {
    const now = new Date();
    const oldDate = new Date(now.getTime() - 45 * 24 * 60 * 60 * 1000);
    const recentDate = new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000);
    const config = createConfig();
    const settings: Settings = {
      general: { sessionRetention: { enabled: true, maxAge: '30d' } },
    };

    const currentPath = await writeTranscriptSession({
      sessionId: 'current-session',
      firstUser: 'current message',
      assistant: 'current reply',
      timestamp: now.toISOString(),
      mtime: now,
    });
    const oldPath = await writeTranscriptSession({
      sessionId: 'old-session',
      firstUser: 'old message',
      assistant: 'old reply',
      timestamp: oldDate.toISOString(),
      mtime: oldDate,
    });
    const recentPath = await writeTranscriptSession({
      sessionId: 'recent-session',
      firstUser: 'recent message',
      assistant: 'recent reply',
      timestamp: recentDate.toISOString(),
      mtime: recentDate,
    });

    await writeArtifacts('old-session');
    await writeArtifacts('recent-session');
    await writeSubagentArtifacts('old-session', [
      'old-subagent-1',
      'old-subagent-2',
    ]);

    const result = await cleanupExpiredSessions(config, settings);

    expect(result).toEqual({
      disabled: false,
      scanned: 3,
      deleted: 1,
      skipped: 2,
      failed: 0,
    });
    expect(existsSync(oldPath)).toBe(false);
    expect(existsSync(currentPath)).toBe(true);
    expect(existsSync(recentPath)).toBe(true);
    expect(
      existsSync(
        path.join(tempProjectDir, 'logs', 'session-old-session.jsonl'),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(tempProjectDir, TOOL_OUTPUTS_DIR, 'session-old-session'),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(tempProjectDir, 'logs', 'session-old-subagent-1.jsonl'),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(tempProjectDir, TOOL_OUTPUTS_DIR, 'session-old-subagent-1'),
      ),
    ).toBe(false);
    expect(
      existsSync(getSubagentTranscriptDir('/workspace/demo', 'old-session')),
    ).toBe(false);
  });

  // 【補足】JSON が途中で切れた壊れたトランスクリプト（索引できないファイル）でも、
  // ファイルの更新時刻が期限内なら削除せず、関連成果物も残すことを確認する。
  it('preserves unindexable transcript files that are not expired', async () => {
    const projectRoot = '/workspace/demo';
    const config = createConfig();
    const settings: Settings = {
      general: { sessionRetention: { enabled: true, maxAge: '30d' } },
    };
    const recentDate = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);

    await writeTranscriptSession({
      sessionId: 'valid-session',
      firstUser: 'valid message',
      assistant: 'valid reply',
      timestamp: recentDate.toISOString(),
      mtime: recentDate,
    });

    const corruptedPath = path.join(
      getTranscriptProjectDir(projectRoot),
      'corrupted-session.jsonl',
    );
    await fs.mkdir(path.dirname(corruptedPath), { recursive: true });
    await fs.writeFile(corruptedPath, '{"type":"user"');
    await fs.utimes(corruptedPath, recentDate, recentDate);
    await writeArtifacts('corrupted-session');
    await writeSubagentArtifacts('corrupted-session', ['corrupted-subagent']);

    const result = await cleanupExpiredSessions(config, settings);

    expect(result.scanned).toBe(2);
    expect(result.deleted).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.skipped).toBe(2);
    expect(existsSync(corruptedPath)).toBe(true);
    expect(
      existsSync(
        path.join(tempProjectDir, 'logs', 'session-corrupted-session.jsonl'),
      ),
    ).toBe(true);
    expect(
      existsSync(
        path.join(
          tempProjectDir,
          TOOL_OUTPUTS_DIR,
          'session-corrupted-session',
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(
        path.join(tempProjectDir, 'logs', 'session-corrupted-subagent.jsonl'),
      ),
    ).toBe(true);
    expect(
      existsSync(getSubagentTranscriptDir(projectRoot, 'corrupted-session')),
    ).toBe(true);
  });

  // 【補足】壊れたトランスクリプトは中身のタイムスタンプが読めないため、ファイルの mtime で期限を判定し、
  // 期限切れなら関連成果物ごと削除する（壊れたファイルが永久に残り続けるのを防ぐ）。
  it('deletes expired unindexable transcript files by file mtime', async () => {
    const projectRoot = '/workspace/demo';
    const config = createConfig();
    const settings: Settings = {
      general: { sessionRetention: { enabled: true, maxAge: '30d' } },
    };

    const corruptedPath = path.join(
      getTranscriptProjectDir(projectRoot),
      'corrupted-session.jsonl',
    );
    await fs.mkdir(path.dirname(corruptedPath), { recursive: true });
    await fs.writeFile(corruptedPath, '{"type":"user"');
    const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
    await fs.utimes(corruptedPath, oldDate, oldDate);
    await writeArtifacts('corrupted-session');
    await writeSubagentArtifacts('corrupted-session', ['corrupted-subagent']);

    const result = await cleanupExpiredSessions(config, settings);

    expect(result.scanned).toBe(1);
    expect(result.deleted).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.skipped).toBe(0);
    expect(existsSync(corruptedPath)).toBe(false);
    expect(
      existsSync(
        path.join(tempProjectDir, 'logs', 'session-corrupted-session.jsonl'),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(
          tempProjectDir,
          TOOL_OUTPUTS_DIR,
          'session-corrupted-session',
        ),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(tempProjectDir, 'logs', 'session-corrupted-subagent.jsonl'),
      ),
    ).toBe(false);
    expect(
      existsSync(getSubagentTranscriptDir(projectRoot, 'corrupted-session')),
    ).toBe(false);
  });

  // 【補足】ログファイルと同じパスにディレクトリを作って削除を失敗させる。
  // 1 回目: 成果物の削除に失敗したのでトランスクリプト本体も残し、failed: 1 を返す。
  // 2 回目: 障害物を取り除いて再実行すると、今度は正常に削除できる（再試行可能であること）。
  it('preserves an expired transcript and reports failure when associated artifacts cannot be deleted', async () => {
    const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
    const config = createConfig();
    const settings: Settings = {
      general: { sessionRetention: { enabled: true, maxAge: '30d' } },
    };
    const transcriptPath = await writeTranscriptSession({
      sessionId: 'retry-session',
      firstUser: 'retry message',
      assistant: 'retry reply',
      timestamp: oldDate.toISOString(),
      mtime: oldDate,
    });
    const blockedLogPath = path.join(
      tempProjectDir,
      'logs',
      'session-retry-session.jsonl',
    );
    await fs.mkdir(blockedLogPath, { recursive: true });

    const failedResult = await cleanupExpiredSessions(config, settings);

    expect(failedResult).toEqual({
      disabled: false,
      scanned: 1,
      deleted: 0,
      skipped: 0,
      failed: 1,
    });
    expect(existsSync(transcriptPath)).toBe(true);

    await fs.rm(blockedLogPath, { recursive: true, force: true });
    const retryResult = await cleanupExpiredSessions(config, settings);

    expect(retryResult).toEqual({
      disabled: false,
      scanned: 1,
      deleted: 1,
      skipped: 0,
      failed: 0,
    });
    expect(existsSync(transcriptPath)).toBe(false);
  });

  // 【補足】トランスクリプトに worktree-state 行（このセッションが worktree の所有者であることの記録）を追記し、
  // 所有権の解放（releasePersistedWorktreeSessionOwnership）を失敗させる。
  // 所有権を整理できないまま記録を消すと worktree が誰にも管理されず残ってしまうため、削除を見送ることを確認する。
  it('preserves transcript artifacts when Worktree ownership cannot be settled', async () => {
    const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
    const config = createConfig();
    const settings: Settings = {
      general: { sessionRetention: { enabled: true, maxAge: '30d' } },
    };
    const transcriptPath = await writeTranscriptSession({
      sessionId: 'owner-retry-session',
      firstUser: 'retry message',
      assistant: 'retry reply',
      timestamp: oldDate.toISOString(),
      mtime: oldDate,
    });
    await writeArtifacts('owner-retry-session');
    await fs.appendFile(
      transcriptPath,
      JSON.stringify({
        type: 'worktree-state',
        sessionId: 'owner-retry-session',
        worktreeSession: {
          sessionId: 'owner-retry-session',
          originalCwd: '/workspace/demo',
          worktreePath: '/workspace/demo/.qwen/worktrees/retry',
          worktreeName: 'retry',
          lifecycle: 'owner',
        },
      }) + '\n',
    );
    await fs.utimes(transcriptPath, oldDate, oldDate);
    transcriptDeletionMocks.releaseOwnership.mockRejectedValue(
      new Error('owner unavailable'),
    );

    const result = await cleanupExpiredSessions(config, settings);

    expect(result).toMatchObject({ deleted: 0, failed: 1 });
    expect(existsSync(transcriptPath)).toBe(true);
    expect(
      existsSync(
        path.join(tempProjectDir, 'logs', 'session-owner-retry-session.jsonl'),
      ),
    ).toBe(true);
  });

  // 【補足】maxCount（件数上限）だけの指定ではトランスクリプトを走査・削除しない。
  // トランスクリプトの削除は maxAge（期間）でのみ行う仕様であることを確認する。
  it('does not scan transcript files when only maxCount is configured', async () => {
    const config = createConfig();
    const settings: Settings = {
      general: { sessionRetention: { enabled: true, maxCount: 2 } },
    };

    const oldestPath = await writeTranscriptSession({
      sessionId: 'oldest-session',
      firstUser: 'oldest message',
      assistant: 'oldest reply',
      timestamp: '2026-04-10T10:00:00.000Z',
      mtime: new Date('2026-04-10T10:00:00.000Z'),
    });
    const newestPath = await writeTranscriptSession({
      sessionId: 'newest-session',
      firstUser: 'newest message',
      assistant: 'newest reply',
      timestamp: '2026-04-13T10:00:00.000Z',
      mtime: new Date('2026-04-13T10:00:00.000Z'),
    });
    const currentPath = await writeTranscriptSession({
      sessionId: 'current-session',
      firstUser: 'current message',
      assistant: 'current reply',
      timestamp: '2026-04-14T10:00:00.000Z',
      mtime: new Date('2026-04-14T10:00:00.000Z'),
    });

    const result = await cleanupExpiredSessions(config, settings);

    expect(result).toEqual({
      disabled: false,
      scanned: 0,
      deleted: 0,
      skipped: 0,
      failed: 0,
    });
    expect(existsSync(oldestPath)).toBe(true);
    expect(existsSync(newestPath)).toBe(true);
    expect(existsSync(currentPath)).toBe(true);
  });

  // 【補足】maxAge: '0d' は最小保持期間（既定 1d）未満の不正値。誤設定で大量削除しないよう、
  // クリーンアップ全体を無効化して警告ログを出すことを確認する。
  it('disables cleanup when retention config is invalid', async () => {
    const config = createConfig();
    const settings: Settings = {
      general: {
        sessionRetention: {
          enabled: true,
          maxAge: '0d',
        },
      },
    };

    const result = await cleanupExpiredSessions(config, settings);

    expect(result.disabled).toBe(true);
    expect(runLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Session cleanup disabled: Error: Invalid retention period',
      ),
    );
  });
});
