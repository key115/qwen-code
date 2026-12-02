/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Config.initialize() が、セッションの「実行エンジン（execution engine: 'legacy' / 'managed'）」の
// 所有者情報を、副作用（フック・MCP・ツールの起動）より前に記録・検証することを確かめるテスト。
// 新規セッションでは transcript（JSONL）の先頭に session_execution_engine システムレコードを書き、
// 復元（resume）時は packages/core/src/services/session-execution-engine.ts の判定結果を使って、
// 別エンジンのセッションや所有者を証明できないセッションの実行を拒否する。
// 実ファイルシステム上の一時ディレクトリに transcript を書き出して確認する。

import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config, type ConfigParameters } from './config.js';
import { Storage } from './storage.js';
import {
  SessionExecutionEngineError,
  type SessionExecutionEngineState,
} from '../services/session-execution-engine.js';
import {
  readSessionTranscriptSnapshot,
  type SessionRestoreProjection,
} from '../services/session-transcript-reader.js';

const SESSION_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

let root: string;
let projectDir: string;

// 【補足】テストごとに一時ディレクトリを作り、Storage のランタイム保存先（transcript の書き込み先）をそこへ向ける。
// afterEach で既定（null）に戻して削除し、他テストへの影響を防ぐ。
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'qwen-config-engine-'));
  projectDir = path.join(root, 'project');
  await mkdir(projectDir, { recursive: true });
  Storage.setRuntimeBaseDir(path.join(root, 'runtime'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  Storage.setRuntimeBaseDir(null);
  await rm(root, { recursive: true, force: true });
});

function createConfig(params: Partial<ConfigParameters>): Config {
  return new Config({
    sessionId: SESSION_ID,
    cwd: projectDir,
    targetDir: projectDir,
    debugMode: false,
    model: 'test-model',
    chatRecording: true,
    usageStatisticsEnabled: false,
    overrideExtensions: [],
    ...params,
  });
}

// Stops initialization where hooks, MCP and tools would start, and reports
// what the transcript held at that point.
//
// 日本語
// フック、MCP、ツールの初期化が始まる直前で停止し、
// その時点のトランスクリプトの内容を返す。
// 【補足】private メソッド initializeInternal() を spy で差し替え、本当の初期化（副作用）の代わりに
// 「到達したか」と「その時点の transcript ファイルの内容（無ければ undefined）」を記録する。
// これにより「所有者の記録が副作用より前に行われたか」を観測できる。
async function initializeUntilSideEffects(
  config: Config,
): Promise<{ reached: boolean; transcript?: string }> {
  const observed: { reached: boolean; transcript?: string } = {
    reached: false,
  };
  vi.spyOn(
    config as unknown as { initializeInternal(): Promise<void> },
    'initializeInternal',
  ).mockImplementation(async () => {
    observed.reached = true;
    observed.transcript = await readFile(
      config.getTranscriptPath(),
      'utf8',
    ).catch(() => undefined);
  });
  await config.initialize();
  return observed;
}

// 【補足】復元用の投影（SessionRestoreProjection: 既存 transcript から読み出した再開用データ）を最小構成で作る。
// executionEngine を渡したときだけ、その所有者判定結果をプロパティとして含める（条件付きスプレッド）。
function restoreProjection(
  executionEngine: SessionExecutionEngineState | undefined,
): SessionRestoreProjection {
  return {
    sessionId: SESSION_ID,
    filePath: path.join(root, `${SESSION_ID}.jsonl`),
    startTime: new Date(0).toISOString(),
    lastUpdated: new Date(0).toISOString(),
    runtime: {
      apiHistory: [],
      uiTelemetryEvents: [],
      recording: { lastCompletedUuid: 'leaf', turnParentUuids: [] },
      goalRecords: [],
      initialTurn: 0,
      backgroundNotificationTaskIds: [],
    },
    ...(executionEngine ? { executionEngine } : {}),
  } as unknown as SessionRestoreProjection;
}

const snapshot = {
  filePath: 'transcript.jsonl',
  dev: 1,
  ino: 1,
  size: 1,
  lastUpdated: new Date(0).toISOString(),
};

describe('Config session execution engine', () => {
  // 【補足】新規セッションでは、書き込みリース（sessionWriterLease: 同じ transcript への同時書き込みを防ぐ排他）の
  // 有無にかかわらず、副作用の前に transcript の 1 行目として所有者レコード（engine: 'legacy'）が書かれ、
  // それを読み直すと 'verified'（所有者確認済み）と判定されることを確認する。
  it.each([
    ['without', {}],
    [
      'with',
      { experimentalZedIntegration: true, sessionWriterLeaseEnabled: true },
    ],
  ])(
    'records a new session owner %s a writer lease before side effects',
    async (_lease, params) => {
      const config = createConfig({
        ...params,
        sessionExecutionEngine: 'legacy',
      });
      try {
        const { transcript } = await initializeUntilSideEffects(config);

        expect(
          transcript
            ?.trim()
            .split('\n')
            .map((line) => JSON.parse(line)),
        ).toEqual([
          expect.objectContaining({
            sessionId: SESSION_ID,
            parentUuid: null,
            type: 'system',
            subtype: 'session_execution_engine',
            systemPayload: { version: 1, engine: 'legacy' },
          }),
        ]);
        await expect(
          readSessionTranscriptSnapshot(
            config.getTranscriptPath(),
            SESSION_ID,
            false,
          ),
        ).resolves.toMatchObject({
          executionEngine: {
            status: 'verified',
            engine: 'legacy',
            recorded: true,
          },
        });
      } finally {
        await config.closeSessionWriter();
      }
    },
  );

  // 【補足】会話の記録が無効なら transcript 自体を作らない。また、ペアのホスト（ACP 等）が
  // sessionExecutionEngine を指定していない Config でも所有者を記録しない。
  it('writes no owner when chat recording is off', async () => {
    const config = createConfig({
      chatRecording: false,
      sessionExecutionEngine: 'legacy',
    });

    await expect(initializeUntilSideEffects(config)).resolves.toEqual({
      reached: true,
      transcript: undefined,
    });
  });

  it('does not record an owner for a Config no paired host selected', async () => {
    const config = createConfig({});

    await expect(initializeUntilSideEffects(config)).resolves.toEqual({
      reached: true,
      transcript: undefined,
    });
  });

  // 【補足】復元時、transcript 自身の内容で選択中のエンジン（legacy）の所有と確認できれば初期化を続行し、
  // 新たな所有者レコードは書かない（transcript は undefined のまま）。
  it('restores a transcript whose own snapshot proves the selected owner', async () => {
    const projection = restoreProjection({
      sessionId: SESSION_ID,
      snapshot,
      status: 'verified',
      engine: 'legacy',
      recorded: false,
    });
    const config = createConfig({
      sessionExecutionEngine: 'legacy',
      sessionRestoreProjection: projection,
      sessionRestoreProjectionSource: async () => projection,
    });

    await expect(initializeUntilSideEffects(config)).resolves.toMatchObject({
      reached: true,
      transcript: undefined,
    });
  });

  it.each([
    [
      'another engine',
      {
        sessionId: SESSION_ID,
        snapshot,
        status: 'verified',
        engine: 'managed',
        recorded: true,
      } as const,
      'belongs to managed, cannot execute with legacy',
    ],
    [
      'unprovable history',
      {
        sessionId: SESSION_ID,
        snapshot,
        status: 'unavailable',
        reason: 'conflicting owners',
      } as const,
      'conflicting owners',
    ],
    ['no owner proof', undefined, 'ownership was not verified'],
  ])(
    // 【補足】復元を拒否する 3 パターン: 別エンジン（managed）の所有、所有者が矛盾していて証明不能、所有者の証明なし。
    // いずれも SessionExecutionEngineError で失敗し、initializeInternal（副作用）に到達せず、transcript も作られない（ENOENT）。
    'refuses a restore owned by %s before side effects',
    async (_name, executionEngine, reason) => {
      const projection = restoreProjection(executionEngine);
      const config = createConfig({
        sessionExecutionEngine: 'legacy',
        sessionRestoreProjection: projection,
        sessionRestoreProjectionSource: async () => projection,
      });
      const internal = vi.spyOn(
        config as unknown as { initializeInternal(): Promise<void> },
        'initializeInternal',
      );

      const initialized = config.initialize();
      await expect(initialized).rejects.toBeInstanceOf(
        SessionExecutionEngineError,
      );
      await expect(initialized).rejects.toThrow(reason);
      expect(internal).not.toHaveBeenCalled();
      await expect(readFile(config.getTranscriptPath())).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );
});
