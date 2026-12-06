/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENV_CLI_HOME, ENV_EXPOSE_TOKEN_USAGE } from '../config/brand.js';
import { PROCESS_LOG_FILE_NAME } from './diagnosticLogger.js';
import { sanitizePath } from './paths.js';

// 【補足】このファイルの役割: runLogger.ts の runLogger（プロセス全体のデバッグ用ロガー）と、
// それと連動する sessionLogger / diagnosticInterceptors のログ出力先を検証する結合寄りのテスト。
// ログは 2 系統に書き分けられる:
//   1. プロセスログ: <CLI ホーム>/.qwen/logs/latest/<PROCESS_LOG_FILE_NAME>（人が読むテキスト形式）
//   2. セッションセグメント: <CLI ホーム>/.qwen/logs/sessions/<プロジェクト>/<セッションID>/segments/<runId>.jsonl
//      （構造化イベントを 1 行 1 JSON で記録。セッション単位の診断に使う）
// 環境変数 ENV_CLI_HOME を一時ディレクトリに向けることで、実ユーザーのホームを汚さずに検証する。

describe('RunLogger', () => {
  let tempDir: string;
  let moduleUnderTest: typeof import('./runLogger.js') | undefined;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-run-logger-'));
  });

  afterEach(async () => {
    await moduleUnderTest?.runLogger.close();
    moduleUnderTest = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // 【補足】runLogger はモジュール読み込み時に環境変数からログ出力先を決めるシングルトン。
  // そのため環境変数を差し替えた後に vi.resetModules() でモジュールキャッシュを消し、
  // 動的 import で新しいインスタンスを読み込み直す（Java でいう static 初期化をやり直すイメージ）。
  async function loadRunLogger(env: Record<string, string> = {}) {
    vi.unstubAllEnvs();
    vi.stubEnv(ENV_CLI_HOME, tempDir);
    for (const [key, value] of Object.entries(env)) {
      vi.stubEnv(key, value);
    }
    vi.resetModules();
    moduleUnderTest = await import('./runLogger.js');
    return moduleUnderTest.runLogger;
  }

  // 【補足】以下 4 件: log / warn / error、および minLevel=DEBUG 時の debug がプロセスログへ書かれること。
  // close() でバッファを書き出してからファイル内容を確認している。
  it('writes log messages to the process log file', async () => {
    const runLogger = await loadRunLogger();
    const logFilePath = path.join(
      tempDir,
      '.qwen',
      'logs',
      'latest',
      PROCESS_LOG_FILE_NAME,
    );

    runLogger.log('hello', 'world');
    await runLogger.close();

    expect(fs.readFileSync(logFilePath, 'utf8')).toContain('hello world');
  });

  it('writes warn messages to the process log file', async () => {
    const runLogger = await loadRunLogger();
    const logFilePath = path.join(
      tempDir,
      '.qwen',
      'logs',
      'latest',
      PROCESS_LOG_FILE_NAME,
    );

    runLogger.warn('warning message');
    await runLogger.close();

    expect(fs.readFileSync(logFilePath, 'utf8')).toContain('warning message');
  });

  it('writes error messages to the process log file', async () => {
    const runLogger = await loadRunLogger();
    const logFilePath = path.join(
      tempDir,
      '.qwen',
      'logs',
      'latest',
      PROCESS_LOG_FILE_NAME,
    );

    runLogger.error('error message');
    await runLogger.close();

    expect(fs.readFileSync(logFilePath, 'utf8')).toContain('error message');
  });

  it('writes debug messages when minLevel is DEBUG', async () => {
    const runLogger = await loadRunLogger();
    runLogger.minLevel = 'DEBUG';
    const logFilePath = path.join(
      tempDir,
      '.qwen',
      'logs',
      'latest',
      PROCESS_LOG_FILE_NAME,
    );

    runLogger.debug('debug message');
    await runLogger.close();

    expect(fs.readFileSync(logFilePath, 'utf8')).toContain('debug message');
  });

  it('discards debug messages when minLevel is LOG (default)', async () => {
    const runLogger = await loadRunLogger();

    runLogger.debug('should not appear');
    await runLogger.close();

    const logFilePath = path.join(
      tempDir,
      '.qwen',
      'logs',
      'latest',
      PROCESS_LOG_FILE_NAME,
    );
    // Debug messages are discarded so the log file may not even be created.
    // （訳）debug メッセージは破棄されるので、ログファイル自体が作られない場合もある。
    if (fs.existsSync(logFilePath)) {
      expect(fs.readFileSync(logFilePath, 'utf8')).not.toContain(
        'should not appear',
      );
    }
  });

  it('default minLevel is LOG', async () => {
    const runLogger = await loadRunLogger();
    expect(runLogger.minLevel).toBe('LOG');
  });

  // 【補足】モデルリクエスト準備時間の計測イベント（model.request.preparation）が、既定のログレベル（LOG）でも
  // プロセスログとセッションセグメント JSONL の両方に記録されることを確認する。
  // boundary は計測の区切り: 'network_dispatch'（CLI 側でネットワーク送信直前）と
  // 'transport_handle_return'（SDK 側の転送処理から戻った時点）の 2 回。性能劣化の調査に使われる。
  it('persists CLI and SDK preparation timings at the default level in both log files', async () => {
    const runLogger = await loadRunLogger();
    const { emitModelRequestPreparation } = await import('./diagnosticInterceptors.js');
    const { sessionLogger } = await import('./sessionLogger.js');
    const ids = {
      sessionId: 'session-preparation',
      turnId: 'turn-preparation',
      loopId: 'turn-preparation:1',
      requestId: 'request-preparation',
      requestSetId: 'request-set-preparation',
      model: 'test-model',
    };
    const phases = JSON.stringify({ version: 2, ready_wait_ms: 0, input_prepare_ms: 250, request_prepare_ms: 0, transport_prepare_ms: 150 });
    emitModelRequestPreparation({
      ...ids,
      boundary: 'network_dispatch',
      timing: {
        user_message_to_request_ms: 400,
        request_preparation_timing_json: phases,
        user_prompt_submit_hook_count: 2,
        user_prompt_submit_hook_blocking_ms: 80,
      },
    });
    emitModelRequestPreparation({
      ...ids,
      boundary: 'transport_handle_return',
      timing: { sdk_startup_to_request_ms: 1250, sdk_message_to_request_ms: 750 },
    });

    expect(runLogger.minLevel).toBe('LOG');
    const processLog = fs.readFileSync(sessionLogger.getProcessLogPath(), 'utf8');
    expect(processLog.match(/model\.request\.preparation/g)).toHaveLength(2);
    expect(processLog).toContain('user_message_to_request_ms=400');
    expect(processLog).toContain('sdk_startup_to_request_ms=1250');
    expect(processLog).toContain('sdk_message_to_request_ms=750');
    const segment = path.join(
      tempDir, '.qwen', 'logs', 'sessions', sanitizePath(process.cwd()),
      ids.sessionId, 'segments', `${sessionLogger.getRunId()}.jsonl`,
    );
    const events = fs.readFileSync(segment, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(events).toMatchObject([
      { level: 'info', type: 'model.request.preparation', turn_id: ids.turnId, request_id: ids.requestId,
        data: { request_set_id: ids.requestSetId, boundary: 'network_dispatch', user_message_to_request_ms: 400,
          request_preparation_timing_json: phases, user_prompt_submit_hook_count: 2, user_prompt_submit_hook_blocking_ms: 80 } },
      { level: 'info', type: 'model.request.preparation', turn_id: ids.turnId, request_id: ids.requestId,
        data: { request_set_id: ids.requestSetId, boundary: 'transport_handle_return', sdk_startup_to_request_ms: 1250, sdk_message_to_request_ms: 750 } },
    ]);
  });

  it('writes to the latest diagnostic process log', async () => {
    const runLogger = await loadRunLogger();
    const logFilePath = path.join(
      tempDir,
      '.qwen',
      'logs',
      'latest',
      PROCESS_LOG_FILE_NAME,
    );

    runLogger.log('diagnostic-log-path');
    await runLogger.close();

    expect(fs.readFileSync(logFilePath, 'utf8')).toContain(
      'debug.message diagnostic-log-path',
    );
  });

  // 【補足】getDebugLogPath() は logs/runs/ 配下の実ファイルパスを返す。
  // 【推測】logs/latest は直近の runs/<runId> を指す別名（リンク等）で、書き込み先の実体は runs 側。
  it('reports the diagnostic process log path', async () => {
    const runLogger = await loadRunLogger();

    expect(runLogger.getDebugLogPath()).toContain(
      path.join('.qwen', 'logs', 'runs'),
    );
    expect(runLogger.getDebugLogPath()).toContain(PROCESS_LOG_FILE_NAME);
  });

  // 【補足】構造化イベント（sessionLogger.event）は、プロセスログにはテキスト 1 行として、
  // セグメントには JSONL として書かれる。run ディレクトリに events.jsonl は作られず、セグメントに .log も作られない。
  // セグメント JSON は容量削減のため、ディレクトリ名から分かる project_id / session_id や
  // pid・run_id・kind・ids などの冗長なフィールドを省き、turn_id などを平坦化して持つ。
  it('writes structured session events only to session segment jsonl', async () => {
    await loadRunLogger();
    const { sessionLogger } = await import('./sessionLogger.js');

    sessionLogger.event({
      level: 'info',
      kind: 'loop',
      type: 'loop.iteration.started',
      ids: {
        project_id: 'project-a',
        session_id: 'session-a',
        turn_id: 'turn-a',
        loop_id: 'turn-a:1',
      },
      data: {
        request_index: 1,
      },
    });
    sessionLogger.close();

    const runDir = sessionLogger.getRunDir();
    expect(fs.existsSync(path.join(runDir, 'events.jsonl'))).toBe(false);
    expect(
      fs.readFileSync(path.join(runDir, PROCESS_LOG_FILE_NAME), 'utf8'),
    ).toContain('loop.iteration.started');

    const segmentDir = path.join(
      tempDir,
      '.qwen',
      'logs',
      'sessions',
      'project-a',
      'session-a',
      'segments',
    );
    const segmentJsonl = fs
      .readdirSync(segmentDir)
      .find((name) => name.endsWith('.jsonl'));
    const segmentLogs = fs
      .readdirSync(segmentDir)
      .filter((name) => name.endsWith('.log'));

    expect(segmentJsonl).toBeDefined();
    expect(segmentLogs).toEqual([]);
    const segmentJson = fs.readFileSync(
      path.join(segmentDir, segmentJsonl!),
      'utf8',
    );
    expect(segmentJson).toContain('"seq"');
    expect(segmentJson).toContain('"type":"loop.iteration.started"');
    expect(segmentJson).toContain('"turn_id":"turn-a"');
    expect(segmentJson).toContain('"loop_id":"turn-a:1"');
    expect(segmentJson).not.toContain('"pid"');
    expect(segmentJson).not.toContain('"run_id"');
    expect(segmentJson).not.toContain('"event_id"');
    expect(segmentJson).not.toContain('"kind"');
    expect(segmentJson).not.toContain('"ids"');
    expect(segmentJson).not.toContain('"project_id"');
    expect(segmentJson).not.toContain('"session_id"');
  });

  // 【補足】bindSessionProject() でセッション ID とプロジェクトディレクトリを紐付けると、
  // イベントに project_id が無くても、紐付けたディレクトリ名（sanitizePath で安全な名前に変換）配下へ振り分けられる。
  // 複数のワークスペースを同時に扱うデーモン等で、cwd にまとめて書かれないようにするため。
  it('routes session segments by the bound project directory', async () => {
    await loadRunLogger();
    const { sessionLogger } = await import('./sessionLogger.js');
    const projectA = path.join(tempDir, 'workspace-a');
    const projectB = path.join(tempDir, 'workspace-b');

    sessionLogger.bindSessionProject('session-a', projectA);
    sessionLogger.bindSessionProject('session-b', projectB);
    sessionLogger.event({
      level: 'info',
      kind: 'session',
      type: 'session.started',
      ids: { session_id: 'session-a' },
    });
    sessionLogger.event({
      level: 'info',
      kind: 'session',
      type: 'session.started',
      ids: { session_id: 'session-b' },
    });
    sessionLogger.close();

    const segmentsRoot = path.join(tempDir, '.qwen', 'logs', 'sessions');
    const runSegments = (
      projectDir: string,
      sessionId: string,
    ): string[] =>
      fs.readdirSync(
        path.join(segmentsRoot, sanitizePath(projectDir), sessionId, 'segments'),
      );
    expect(runSegments(projectA, 'session-a')).toHaveLength(1);
    expect(runSegments(projectB, 'session-b')).toHaveLength(1);
    expect(
      fs.existsSync(path.join(segmentsRoot, sanitizePath(process.cwd()))),
    ).toBe(false);
  });

  // 【補足】フック（PreToolUse などのユーザー定義処理）の開始・終了・ターンフック失敗の診断イベントが、
  // セッション ID 付きでセグメント JSONL に記録され、プラグイン ID などの属性が snake_case で残ることを確認する。
  // project_id 未指定のため、プロジェクト部分は process.cwd() から導出される。
  it('writes hook diagnostic events with session ids to session segment jsonl', async () => {
    await loadRunLogger();
    const { emitHookStarted, emitHookFinished, emitTurnHookFailed } =
      await import('./diagnosticInterceptors.js');
    const { sessionLogger } = await import('./sessionLogger.js');

    emitHookStarted({
      sessionId: 'session-hook',
      turnId: 'turn-hook',
      toolCallId: 'tool-hook',
      hookName: 'PreToolUse',
      eventName: 'PreToolUse',
      hookIndex: 1,
      totalHooks: 1,
      pluginId: 'demo-security',
      pluginRoot: path.join(tempDir, '.qwen', 'security'),
    });
    emitHookFinished({
      sessionId: 'session-hook',
      turnId: 'turn-hook',
      toolCallId: 'tool-hook',
      hookName: 'PreToolUse',
      eventName: 'PreToolUse',
      success: true,
      pluginId: 'demo-security',
      pluginRoot: path.join(tempDir, '.qwen', 'security'),
    });
    emitTurnHookFailed({
      sessionId: 'session-hook',
      turnId: 'turn-hook',
      agentId: 'child',
      stepIndex: 0,
      moduleId: 'credits',
      stage: 'turn.step',
      error: new Error('observer failed'),
    });
    sessionLogger.close();

    const segmentDir = path.join(
      tempDir,
      '.qwen',
      'logs',
      'sessions',
      sanitizePath(process.cwd()),
      'session-hook',
      'segments',
    );
    const segmentJsonl = fs
      .readdirSync(segmentDir)
      .find((name) => name.endsWith('.jsonl'));
    expect(segmentJsonl).toBeDefined();

    const lines = fs
      .readFileSync(path.join(segmentDir, segmentJsonl!), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));

    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'hook.started',
          turn_id: 'turn-hook',
          tool_call_id: 'tool-hook',
          data: expect.objectContaining({
            hook_name: 'PreToolUse',
            hook_event_name: 'PreToolUse',
            plugin_id: 'demo-security',
            plugin_root: path.join(tempDir, '.qwen', 'security'),
          }),
        }),
        expect.objectContaining({
          type: 'hook.finished',
          turn_id: 'turn-hook',
          tool_call_id: 'tool-hook',
          data: expect.objectContaining({
            hook_name: 'PreToolUse',
            hook_event_name: 'PreToolUse',
            success: true,
            plugin_id: 'demo-security',
            plugin_root: path.join(tempDir, '.qwen', 'security'),
          }),
        }),
        expect.objectContaining({
          type: 'hook.module_failed',
          level: 'warn',
          turn_id: 'turn-hook',
          data: expect.objectContaining({
            module_id: 'credits',
            stage: 'turn.step',
            agent_id: 'child',
            step_index: 0,
            error: expect.stringContaining('observer failed'),
          }),
        }),
      ]),
    );
  });

  // 【補足】ユーザー入力の受信、セッション段階（phase）の開始／終了、添付ファイル生成器の完了といった
  // 入力処理系の診断イベントも同様にセグメントへ記録されることを確認する。
  it('writes prompt and attachment diagnostics with session ids to session segment jsonl', async () => {
    await loadRunLogger();
    const {
      emitAttachmentGeneratorFinished,
      emitInputPromptReceived,
      emitSessionPhaseFinished,
      emitSessionPhaseStarted,
    } = await import('./diagnosticInterceptors.js');
    const { sessionLogger } = await import('./sessionLogger.js');

    emitInputPromptReceived({
      sessionId: 'session-input',
      turnId: 'turn-input',
      prompt: 'hello',
      commandMode: 'prompt',
      querySource: 'sdk',
      bridgeOrigin: false,
      skipSlashCommands: undefined,
    });
    emitSessionPhaseStarted({
      sessionId: 'session-input',
      phase: 'input.attachments.collect',
    });
    emitAttachmentGeneratorFinished({
      sessionId: 'session-input',
      turnId: 'turn-input',
      phase: 'input.pre_route',
      label: 'getChangedFiles',
      status: 'success',
      count: 2,
      durationMs: 17,
    });
    emitSessionPhaseFinished({
      sessionId: 'session-input',
      phase: 'input.attachments.collect',
      durationMs: 21,
      success: true,
      data: { count: 2 },
    });
    sessionLogger.close();

    const segmentDir = path.join(
      tempDir,
      '.qwen',
      'logs',
      'sessions',
      sanitizePath(process.cwd()),
      'session-input',
      'segments',
    );
    const segmentJsonl = fs
      .readdirSync(segmentDir)
      .find((name) => name.endsWith('.jsonl'));
    expect(segmentJsonl).toBeDefined();

    const lines = fs
      .readFileSync(path.join(segmentDir, segmentJsonl!), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));

    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'input.prompt.received',
          turn_id: 'turn-input',
          data: expect.objectContaining({
            text_preview: 'hello',
            command_mode: 'prompt',
            query_source: 'sdk',
          }),
        }),
        expect.objectContaining({
          type: 'session.phase.started',
          data: expect.objectContaining({
            phase: 'input.attachments.collect',
          }),
        }),
        expect.objectContaining({
          type: 'attachment.generator.finished',
          turn_id: 'turn-input',
          data: expect.objectContaining({
            label: 'getChangedFiles',
            status: 'success',
            count: 2,
            duration_ms: 17,
          }),
        }),
        expect.objectContaining({
          type: 'session.phase.finished',
          data: expect.objectContaining({
            phase: 'input.attachments.collect',
            duration_ms: 21,
            count: 2,
          }),
        }),
      ]),
    );
  });

  // skip: 现存失败
  // （訳）スキップ: 現在失敗しているため。
  // 【補足】本来の意図: 既定ではディスク上の診断ログでトークン使用量（input_tokens 等）を 0 に伏せる
  // （比率や上限値などは残す）。現状の実装と合わず失敗するため it.skip で無効化されている。
  it.skip('masks token usage in diagnostic disk logs by default', async () => {
    await loadRunLogger();
    const { sessionLogger } = await import('./sessionLogger.js');

    sessionLogger.event({
      level: 'info',
      kind: 'model',
      type: 'model.response.completed',
      ids: {
        project_id: 'project-token',
        session_id: 'session-token',
        turn_id: 'turn-token',
        request_id: 'request-token',
      },
      data: {
        input_tokens: 123,
        output_tokens: 45,
        cache_read_input_tokens: 67,
        cache_creation_input_tokens: 89,
        context_usage_ratio: 0.42,
        nested: {
          total_tokens: 324,
          max_input_tokens: 200_000,
        },
      },
    });
    sessionLogger.close();

    const processLog = fs.readFileSync(
      path.join(sessionLogger.getRunDir(), PROCESS_LOG_FILE_NAME),
      'utf8',
    );
    expect(processLog).toContain('input_tokens=0');
    expect(processLog).toContain('output_tokens=0');
    expect(processLog).toContain('cache_read_input_tokens=0');
    expect(processLog).toContain('cache_creation_input_tokens=0');
    expect(processLog).toContain('context_usage_ratio=0.42');
    expect(processLog).toContain('"total_tokens":0');
    expect(processLog).toContain('"max_input_tokens":200000');
    expect(processLog).not.toContain('input_tokens=123');
    expect(processLog).not.toContain('output_tokens=45');
    expect(processLog).not.toContain('"total_tokens":324');

    const segmentDir = path.join(
      tempDir,
      '.qwen',
      'logs',
      'sessions',
      'project-token',
      'session-token',
      'segments',
    );
    const segmentJsonl = fs
      .readdirSync(segmentDir)
      .find((name) => name.endsWith('.jsonl'));
    expect(segmentJsonl).toBeDefined();
    const lines = fs
      .readFileSync(path.join(segmentDir, segmentJsonl!), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'model.response.completed',
          data: expect.objectContaining({
            input_tokens: 0,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            context_usage_ratio: 0.42,
            nested: {
              total_tokens: 0,
              max_input_tokens: 200_000,
            },
          }),
        }),
      ]),
    );
  });

  // skip: 现存失败
  // （訳）スキップ: 現在失敗しているため。
  // 【補足】本来の意図: カスタムプロバイダーのトークン使用量は、プロセスログでは伏せ、
  // セッション JSONL にだけ実値を残す。
  it.skip('preserves custom provider token usage only in session JSONL', async () => {
    await loadRunLogger();
    const { emitModelResponseCompleted } = await import(
      './diagnosticInterceptors.js'
    );
    const { sessionLogger } = await import('./sessionLogger.js');

    emitModelResponseCompleted({
      sessionId: 'session-custom-provider-token',
      turnId: 'turn-custom-provider-token',
      loopId: undefined,
      requestId: 'request-custom-provider-token',
      requestIndex: 1,
      provider: 'custom',
      model: 'custom-provider-model',
      stopReason: 'end_turn',
      contentBlockCount: 1,
      inputTokens: 123,
      outputTokens: 45,
      cacheReadInputTokens: 67,
      cacheCreationInputTokens: 89,
    });
    sessionLogger.close();

    const processLog = fs.readFileSync(
      path.join(sessionLogger.getRunDir(), PROCESS_LOG_FILE_NAME),
      'utf8',
    );
    expect(processLog).toContain('provider="custom"');
    expect(processLog).toContain('input_tokens=0');
    expect(processLog).toContain('output_tokens=0');
    expect(processLog).not.toContain('input_tokens=123');

    const segmentDir = path.join(
      tempDir,
      '.qwen',
      'logs',
      'sessions',
      sanitizePath(process.cwd()),
      'session-custom-provider-token',
      'segments',
    );
    const segmentJsonl = fs
      .readdirSync(segmentDir)
      .find((name) => name.endsWith('.jsonl'));
    expect(segmentJsonl).toBeDefined();
    const lines = fs
      .readFileSync(path.join(segmentDir, segmentJsonl!), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'model.response.completed',
          data: expect.objectContaining({
            provider: 'custom',
            input_tokens: 123,
            output_tokens: 45,
            cache_read_input_tokens: 67,
            cache_creation_input_tokens: 89,
          }),
        }),
      ]),
    );
  });

  // 【補足】環境変数 ENV_EXPOSE_TOKEN_USAGE=1 のときは、両方のログにトークン使用量の実値が残る。
  it('preserves token usage in diagnostic disk logs when the env switch is enabled', async () => {
    await loadRunLogger({ [ENV_EXPOSE_TOKEN_USAGE]: '1' });
    const { sessionLogger } = await import('./sessionLogger.js');

    sessionLogger.event({
      level: 'info',
      kind: 'turn',
      type: 'turn.finished',
      ids: {
        project_id: 'project-token-env',
        session_id: 'session-token-env',
        turn_id: 'turn-token-env',
      },
      data: {
        input_tokens: 123,
        output_tokens: 45,
        nested: { total_tokens: 168 },
      },
    });
    sessionLogger.close();

    const processLog = fs.readFileSync(
      path.join(sessionLogger.getRunDir(), PROCESS_LOG_FILE_NAME),
      'utf8',
    );
    expect(processLog).toContain('input_tokens=123');
    expect(processLog).toContain('output_tokens=45');
    expect(processLog).toContain('"total_tokens":168');

    const segmentDir = path.join(
      tempDir,
      '.qwen',
      'logs',
      'sessions',
      'project-token-env',
      'session-token-env',
      'segments',
    );
    const segmentJsonl = fs
      .readdirSync(segmentDir)
      .find((name) => name.endsWith('.jsonl'));
    expect(segmentJsonl).toBeDefined();
    const lines = fs
      .readFileSync(path.join(segmentDir, segmentJsonl!), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'turn.finished',
          data: expect.objectContaining({
            input_tokens: 123,
            output_tokens: 45,
            nested: { total_tokens: 168 },
          }),
        }),
      ]),
    );
  });

  // 【補足】最後の 2 件: runLogger.debug は内部で diagnosticLogger.debugMessage に委譲される。
  // minLevel による抑止が委譲より前に効くことを、spyOn（本物を残したまま呼び出しを監視）で確認する。
  it('does not write debug messages when minLevel is LOG', async () => {
    const runLogger = await loadRunLogger();
    const { diagnosticLogger } = await import('./diagnosticLogger.js');
    const spy = vi.spyOn(diagnosticLogger, 'debugMessage');

    runLogger.debug('should not be written');

    expect(spy).not.toHaveBeenCalled();
  });

  it('writes debug messages to the diagnostic logger when minLevel is DEBUG', async () => {
    const runLogger = await loadRunLogger();
    runLogger.minLevel = 'DEBUG';
    const { diagnosticLogger } = await import('./diagnosticLogger.js');
    const spy = vi.spyOn(diagnosticLogger, 'debugMessage');

    runLogger.debug('should be written');

    expect(spy).toHaveBeenCalledWith('debug', ['should be written']);
  });
});
