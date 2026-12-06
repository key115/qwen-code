/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core';
import { createMockCommandContext } from '../test-utils/mockCommandContext.js';
import {
  collectSessionPathInfo,
  formatSessionPathInfo,
} from './sessionPaths.js';
import type { CommandContext } from '../ui/commands/types.js';

// 【補足】このファイルの役割: sessionPaths.ts の collectSessionPathInfo() / formatSessionPathInfo() の単体テスト。
// これらは現在のセッションに関係するファイルの場所（セッション ID、会話記録 transcript、
// デバッグログ、プランファイル、OpenAI 互換 API のリクエストログ）を集めて整形する関数で、
// packages/cli/src/ui/commands/aboutCommand.ts（/about コマンド）から使われる。
// Config（設定オブジェクト）は vi.fn() で必要なメソッドだけを持つモックにし、
// createMockCommandContext() でスラッシュコマンドの実行コンテキストを組み立てる。
// `as unknown as CommandContext` は部分的なモックを型上だけ CommandContext とみなすための二段キャスト。

describe('sessionPaths', () => {
  let tmpDir: string;

  // 【補足】一時ディレクトリを作り、QWEN_RUNTIME_DIR をその下に向ける。
  // デバッグログなどの実行時ファイルの場所が開発者のホームに及ばないようにするため。
  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-paths-'));
    vi.stubEnv('QWEN_RUNTIME_DIR', path.join(tmpDir, 'runtime'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // 【補足】すべての情報がそろった場合の正常系。OpenAI ログが複数あるとき、ファイル名の時刻が
  // 最も新しく、かつ context.sessionId が現在のセッションと一致するものを「最新」として表示すること。
  it('collects current session paths and latest matching OpenAI log', async () => {
    const sessionId = '2a25a035-da35-4722-850e-b8aa074bd244';
    const planFilePath = path.join(tmpDir, 'plans', `${sessionId}.md`);
    await fs.mkdir(path.dirname(planFilePath), { recursive: true });
    await fs.writeFile(planFilePath, '# Plan\n', 'utf-8');
    const openAILogDir = path.join(tmpDir, 'openai-logs');
    await fs.mkdir(openAILogDir, { recursive: true });
    await fs.writeFile(
      path.join(openAILogDir, 'openai-2026-01-01T00-00-00-000Z-old.json'),
      JSON.stringify({ context: { sessionId } }),
      'utf-8',
    );
    const latestOpenAILog = path.join(
      openAILogDir,
      'openai-2026-01-02T00-00-00-000Z-new.json',
    );
    await fs.writeFile(
      latestOpenAILog,
      JSON.stringify({ context: { sessionId } }),
      'utf-8',
    );

    const context = createMockCommandContext({
      services: {
        config: {
          getSessionId: vi.fn().mockReturnValue(sessionId),
          getTranscriptPath: vi
            .fn()
            .mockReturnValue(`/tmp/chats/${sessionId}.jsonl`),
          getDebugMode: vi.fn().mockReturnValue(true),
          getPlanFilePath: vi.fn().mockReturnValue(planFilePath),
          getWorkingDir: vi.fn().mockReturnValue(tmpDir),
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            enableOpenAILogging: true,
            openAILoggingDir: openAILogDir,
          }),
        },
      },
    } as unknown as CommandContext);

    const text = formatSessionPathInfo(await collectSessionPathInfo(context));

    expect(text).toContain(`Session ID: ${sessionId}`);
    expect(text).toContain(`Transcript: /tmp/chats/${sessionId}.jsonl`);
    expect(text).toContain(`Debug log: ${Storage.getDebugLogPath(sessionId)}`);
    expect(text).toContain(`Plan file: ${planFilePath}`);
    expect(text).toContain(`Directory: ${openAILogDir}`);
    expect(text).toContain(`Latest for session: ${latestOpenAILog}`);
  });

  // 【補足】ログに sessionId が無く promptId だけがある形式でも、セッションのログとして見つけること。
  it('matches OpenAI logs by promptId when sessionId is absent', async () => {
    const sessionId = '2a25a035-da35-4722-850e-b8aa074bd244';
    const openAILogDir = path.join(tmpDir, 'openai-logs');
    await fs.mkdir(openAILogDir, { recursive: true });
    const latestOpenAILog = path.join(
      openAILogDir,
      'openai-2026-01-02T00-00-00-000Z-new.json',
    );
    await fs.writeFile(
      latestOpenAILog,
      JSON.stringify({ context: { promptId: sessionId } }),
      'utf-8',
    );

    const context = createMockCommandContext({
      services: {
        config: {
          getSessionId: vi.fn().mockReturnValue(sessionId),
          getTranscriptPath: vi.fn().mockReturnValue(''),
          getDebugMode: vi.fn().mockReturnValue(false),
          getPlanFilePath: vi.fn().mockReturnValue(''),
          getWorkingDir: vi.fn().mockReturnValue(tmpDir),
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            enableOpenAILogging: true,
            openAILoggingDir: openAILogDir,
          }),
        },
      },
    } as unknown as CommandContext);

    const text = formatSessionPathInfo(await collectSessionPathInfo(context));

    expect(text).toContain(`Latest for session: ${latestOpenAILog}`);
  });

  // 【補足】整形関数単体のテスト。セクション名の後に「: 」、各項目は 2 スペース字下げ、
  // セクション間は空行で区切る出力形式を固定する。
  it('formats session path sections with indentation and separators', () => {
    const text = formatSessionPathInfo({
      sections: [
        {
          title: 'Session files',
          entries: [
            { label: 'Session ID', value: 'session-id' },
            { label: 'Transcript', value: '/tmp/session.jsonl' },
          ],
        },
        {
          title: 'OpenAI logs',
          entries: [{ label: 'Directory', value: '/tmp/openai-logs' }],
        },
      ],
    });

    expect(text).toBe(
      [
        'Session files:',
        '  Session ID: session-id',
        '  Transcript: /tmp/session.jsonl',
        '',
        'OpenAI logs:',
        '  Directory: /tmp/openai-logs',
      ].join('\n'),
    );
  });

  // 【補足】ログファイルが大量にある場合でも、新しい方から最大 100 件だけ読むこと（性能対策）。
  // 一致するログ（i=0）は 101 件目で読まれないので「none yet」となり、readFile が 100 回に
  // 制限されていることをスパイ（vi.spyOn）で確認する。
  it('limits OpenAI log JSON scans to recent files', async () => {
    const sessionId = '2a25a035-da35-4722-850e-b8aa074bd244';
    const openAILogDir = path.join(tmpDir, 'openai-logs');
    await fs.mkdir(openAILogDir, { recursive: true });
    for (let i = 0; i <= 100; i++) {
      await fs.writeFile(
        path.join(
          openAILogDir,
          `openai-2026-01-01T00-00-00-000Z-${String(i).padStart(3, '0')}.json`,
        ),
        JSON.stringify({
          context: i === 0 ? { sessionId } : { sessionId: 'other-session' },
        }),
        'utf-8',
      );
    }
    const readFileSpy = vi.spyOn(fs, 'readFile');

    const context = createMockCommandContext({
      services: {
        config: {
          getSessionId: vi.fn().mockReturnValue(sessionId),
          getTranscriptPath: vi.fn().mockReturnValue(''),
          getDebugMode: vi.fn().mockReturnValue(false),
          getPlanFilePath: vi.fn().mockReturnValue(''),
          getWorkingDir: vi.fn().mockReturnValue(tmpDir),
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            enableOpenAILogging: true,
            openAILoggingDir: openAILogDir,
          }),
        },
      },
    } as unknown as CommandContext);

    const text = formatSessionPathInfo(await collectSessionPathInfo(context));

    expect(text).toContain('Latest for session: none yet');
    expect(readFileSpy).toHaveBeenCalledTimes(100);
  });

  // 【補足】ログディレクトリが権限エラー（EACCES）で読めなくても、例外で全体を失敗させず
  // 他のセッション情報は表示し、ログは「none yet」とすること。
  it('keeps session output when the OpenAI log directory is unreadable', async () => {
    const sessionId = '2a25a035-da35-4722-850e-b8aa074bd244';
    const openAILogDir = path.join(tmpDir, 'openai-logs');
    vi.spyOn(fs, 'readdir').mockRejectedValue(
      Object.assign(new Error('denied'), { code: 'EACCES' }),
    );

    const context = createMockCommandContext({
      services: {
        config: {
          getSessionId: vi.fn().mockReturnValue(sessionId),
          getTranscriptPath: vi.fn().mockReturnValue(`/tmp/${sessionId}.jsonl`),
          getDebugMode: vi.fn().mockReturnValue(false),
          getPlanFilePath: vi.fn().mockReturnValue(''),
          getWorkingDir: vi.fn().mockReturnValue(tmpDir),
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            enableOpenAILogging: true,
            openAILoggingDir: openAILogDir,
          }),
        },
      },
    } as unknown as CommandContext);

    const text = formatSessionPathInfo(await collectSessionPathInfo(context));

    expect(text).toContain(`Session ID: ${sessionId}`);
    expect(text).toContain(`Transcript: /tmp/${sessionId}.jsonl`);
    expect(text).toContain(`Directory: ${openAILogDir}`);
    expect(text).toContain('Latest for session: none yet');
  });

  // 【補足】ログディレクトリが存在しない（ENOENT）場合も同様に、ほかの情報は表示されること。
  it('keeps session output when the OpenAI log directory is missing', async () => {
    const sessionId = '2a25a035-da35-4722-850e-b8aa074bd244';
    const openAILogDir = path.join(tmpDir, 'missing-openai-logs');
    const readdirSpy = vi
      .spyOn(fs, 'readdir')
      .mockRejectedValue(
        Object.assign(new Error('missing'), { code: 'ENOENT' }),
      );

    const context = createMockCommandContext({
      services: {
        config: {
          getSessionId: vi.fn().mockReturnValue(sessionId),
          getTranscriptPath: vi.fn().mockReturnValue(`/tmp/${sessionId}.jsonl`),
          getDebugMode: vi.fn().mockReturnValue(false),
          getPlanFilePath: vi.fn().mockReturnValue(''),
          getWorkingDir: vi.fn().mockReturnValue(tmpDir),
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            enableOpenAILogging: true,
            openAILoggingDir: openAILogDir,
          }),
        },
      },
    } as unknown as CommandContext);

    const text = formatSessionPathInfo(await collectSessionPathInfo(context));

    expect(readdirSpy).toHaveBeenCalledOnce();
    expect(text).toContain(`Session ID: ${sessionId}`);
    expect(text).toContain(`Directory: ${openAILogDir}`);
    expect(text).toContain('Latest for session: none yet');
  });

  // 【補足】セッション ID が不明（空）なら「unknown」と表示し、ID から導出するパス
  // （デバッグログ、プランファイル、ログ探索）は調べないこと。readdir / access が呼ばれないことで確認する。
  it('handles an unknown session id without derived path lookups', async () => {
    const openAILogDir = path.join(tmpDir, 'openai-logs');
    const readdirSpy = vi.spyOn(fs, 'readdir');
    const accessSpy = vi.spyOn(fs, 'access');

    const context = createMockCommandContext({
      session: {
        stats: {
          sessionId: undefined,
        },
      },
      services: {
        config: {
          getSessionId: vi.fn().mockReturnValue(''),
          getTranscriptPath: vi.fn().mockReturnValue('/tmp/unknown.jsonl'),
          getDebugMode: vi.fn().mockReturnValue(true),
          getPlanFilePath: vi.fn().mockReturnValue(''),
          getWorkingDir: vi.fn().mockReturnValue(tmpDir),
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            enableOpenAILogging: true,
            openAILoggingDir: openAILogDir,
          }),
        },
      },
    } as unknown as CommandContext);

    const text = formatSessionPathInfo(await collectSessionPathInfo(context));

    expect(text).toContain('Session ID: unknown');
    expect(text).toContain('Transcript: /tmp/unknown.jsonl');
    expect(text).toContain(`Directory: ${openAILogDir}`);
    expect(text).toContain('Latest for session: none yet');
    expect(text).not.toContain('Debug log:');
    expect(text).not.toContain('Plan file:');
    expect(readdirSpy).not.toHaveBeenCalled();
    expect(accessSpy).not.toHaveBeenCalled();
  });

  // 【補足】デバッグモード無効・OpenAI ログ無効・プランファイル未作成の場合は、
  // それらの行やセクションを出さないこと（存在しないものを案内しない）。
  it('hides disabled or absent log sections and missing plan files', async () => {
    const sessionId = 'session-id';
    const context = createMockCommandContext({
      services: {
        config: {
          getSessionId: vi.fn().mockReturnValue(sessionId),
          getTranscriptPath: vi.fn().mockReturnValue(`/tmp/${sessionId}.jsonl`),
          getDebugMode: vi.fn().mockReturnValue(false),
          getPlanFilePath: vi
            .fn()
            .mockReturnValue(path.join(tmpDir, 'missing-plan.md')),
          getWorkingDir: vi.fn().mockReturnValue(tmpDir),
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            enableOpenAILogging: false,
          }),
        },
      },
    } as unknown as CommandContext);

    const text = formatSessionPathInfo(await collectSessionPathInfo(context));

    expect(text).toContain(`Session ID: ${sessionId}`);
    expect(text).toContain(`Transcript: /tmp/${sessionId}.jsonl`);
    expect(text).not.toContain('Debug log:');
    expect(text).not.toContain('Plan file:');
    expect(text).not.toContain('OpenAI logs:');
  });
});
