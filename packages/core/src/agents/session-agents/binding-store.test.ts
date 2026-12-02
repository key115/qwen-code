/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: binding-store.ts（チャットセッションごとのエージェント対応付け
// (binding) と実行 (run) の永続化ストア）の単体テスト。
// 実ファイルシステム上の一時ディレクトリを使い、読み書きの往復・スキーマ検証・ファイル権限・
// 終了済み実行の切り詰め・ネイティブセッション認可・カーソル再利用判定を検証する。
// 本体の主な利用者: packages/cli/src/serve/session-agents/orchestrator.ts（書き込み側の起動管理）、
// packages/cli/src/acp-integration/acpAgent.ts（findSessionAgentBinding で隠しセッションを認可）。
// 【補足】`import * as fs` は名前空間インポート（Java の static import 全体に近い）。
// node:fs/promises は Promise を返す非同期ファイル API。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Storage } from '../../config/storage.js';
import {
  MAX_TERMINAL_SESSION_AGENT_RUNS,
  findSessionAgentBinding,
  getSessionAgentsFilePath,
  isValidSessionAgentsSessionId,
  listSessionAgentsSessionIds,
  readSessionAgents,
  trimTerminalRuns,
  updateSessionAgents,
  canReuseNativeSession,
} from './binding-store.js';
import type { SessionAgentRun } from './contract.js';

// 【補足】テスト用のチャットセッション ID。本体は UUID 形式以外を拒否する
// （パストラバーサル対策）ため、正しい UUID を固定値で用意している。
const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OTHER = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const NATIVE = '16fd2706-8baf-433b-82eb-8c7fada847da';

// 【補足】SessionAgentRun を最小限の既定値で組み立てるテスト用ファクトリ。
// `Partial<SessionAgentRun>` は全プロパティを省略可能にした型で、extra で必要な項目だけ上書きする。
// `SessionAgentRun['status']` はインデックスアクセス型（その型の status プロパティの型を取り出す）。
function run(
  id: string,
  status: SessionAgentRun['status'],
  extra: Partial<SessionAgentRun> = {},
): SessionAgentRun {
  return {
    id,
    agentId: 'ag_1',
    status,
    triggerRecordIds: ['r1'],
    chainDepth: 0,
    createdAt: 1,
    attempts: 0,
    ...extra,
  };
}

describe('session agents binding store', () => {
  let runtimeDir: string;
  let projectRoot: string;

  // 【補足】各テストごとに一意な一時ディレクトリを作り、Storage のランタイム基準ディレクトリを
  // そこへ向ける。これで実ユーザーのホーム配下を汚さずに、テスト同士も干渉しない。
  beforeEach(async () => {
    runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-agents-'));
    projectRoot = path.join(runtimeDir, 'project');
    Storage.setRuntimeBaseDir(runtimeDir);
  });

  // 【補足】グローバル状態（Storage の基準ディレクトリ）を null に戻し、一時ディレクトリを削除する。
  afterEach(async () => {
    Storage.setRuntimeBaseDir(null);
    await fs.rm(runtimeDir, { recursive: true, force: true });
  });

  // 【補足】検証内容: セッション ID の形式チェック。`../etc/passwd` のような値でファイルパスを
  // 組み立てるとセッションディレクトリ外へ書き込めてしまうため、パス生成前に例外で拒否することを確認する。
  it('validates session ids before building a path', () => {
    expect(isValidSessionAgentsSessionId(SESSION)).toBe(true);
    expect(isValidSessionAgentsSessionId('../etc/passwd')).toBe(false);
    expect(isValidSessionAgentsSessionId('abc')).toBe(false);
    expect(() => getSessionAgentsFilePath(projectRoot, '../x')).toThrow(
      /Invalid chat session id/,
    );
  });

  // 【補足】検証内容: ファイルが無い場合はエラーではなく空の状態（schemaVersion 1、bindings/runs 空）を
  // 返すこと、updateSessionAgents の変更コールバックで加えた内容が読み直しで保持されること、
  // ファイル作成後はセッション ID 一覧に現れること。
  it('reads an absent file as empty and round-trips an update', async () => {
    expect(await readSessionAgents(projectRoot, SESSION)).toEqual({
      schemaVersion: 1,
      sessionId: SESSION,
      bindings: {},
      runs: [],
    });
    await updateSessionAgents(projectRoot, SESSION, (file) => {
      file.bindings['ag_1'] = { agentId: 'ag_1', readThroughRecordId: 'r9' };
      file.runs.push(run('sr_1', 'queued'));
    });
    const read = await readSessionAgents(projectRoot, SESSION);
    expect(read.bindings['ag_1']?.readThroughRecordId).toBe('r9');
    expect(read.runs.map((r) => r.id)).toEqual(['sr_1']);
    expect(await listSessionAgentsSessionIds(projectRoot)).toEqual([SESSION]);
  });

  // 【補足】検証内容: スクワッド（リーダーと配下エージェントの協働単位）の状態と run の squadId が
  // 保存・復元されること。後半では不正な形の squads を書こうとすると "Malformed" で書き込み自体が
  // 拒否されることを確認する（壊れたファイルを書いてしまうと以後の読み取りが全部失敗するため）。
  // `as never` は型チェックをわざと通して不正値を渡すためのキャスト。
  it("round-trips squad engagements and a run's squadId", async () => {
    await updateSessionAgents(projectRoot, SESSION, (file) => {
      file.runs.push(run('sr_1', 'queued', { squadId: 'sq_1' }));
      file.squads = {
        sq_1: {
          leaderAgentId: 'ag_1',
          startedByRecordId: 'r1',
          outstandingRunIds: ['sr_2'],
          pendingWakeRunIds: ['sr_3'],
          active: true,
        },
      };
    });
    const read = await readSessionAgents(projectRoot, SESSION);
    expect(read.runs[0]?.squadId).toBe('sq_1');
    expect(read.squads?.['sq_1']).toEqual({
      leaderAgentId: 'ag_1',
      startedByRecordId: 'r1',
      outstandingRunIds: ['sr_2'],
      pendingWakeRunIds: ['sr_3'],
      active: true,
    });
    // A malformed engagement refuses the write rather than wedging reads.
    //
    // 日本語
    // 不正な協働状態の書き込みを拒否し、後続の読み取りができなくなるのを防ぎます。
    await expect(
      updateSessionAgents(projectRoot, SESSION, (file) => {
        file.squads = {
          sq_1: { leaderAgentId: 'ag_1' } as never,
        };
      }),
    ).rejects.toThrow(/Malformed/);
    await expect(
      updateSessionAgents(projectRoot, SESSION, (file) => {
        file.squads!['sq_1']!.pendingWakeRunIds = [3] as never;
      }),
    ).rejects.toThrow(/Malformed/);
  });

  // 【補足】検証内容: run の recorded（返信が会話に記録済みか）フラグが保存されること、
  // boolean 以外の値は書き込み時に拒否されること。
  it("round-trips a run's record state and refuses a malformed one", async () => {
    await updateSessionAgents(projectRoot, SESSION, (file) => {
      file.runs.push(run('sr_1', 'failed', { recorded: false }));
    });
    expect(
      (await readSessionAgents(projectRoot, SESSION)).runs[0],
    ).toMatchObject({ id: 'sr_1', recorded: false });
    await expect(
      updateSessionAgents(projectRoot, SESSION, (file) => {
        file.runs[0]!.recorded = 'no' as never;
      }),
    ).rejects.toThrow(/Malformed/);
  });

  // 【補足】検証内容: 状態ファイルが所有者のみ読み書き可能 (0600) で作られること（他ユーザーから
  // セッション情報を読まれないためのセキュリティ要件）。Windows には POSIX パーミッションが無いのでスキップ。
  it('writes the file with mode 0600', async () => {
    if (process.platform === 'win32') return;
    await updateSessionAgents(projectRoot, SESSION, () => {});
    const stat = await fs.stat(getSessionAgentsFilePath(projectRoot, SESSION));
    expect(stat.mode & 0o777).toBe(0o600);
  });

  // 【補足】検証内容: 未知の schemaVersion のファイルは空扱いせず例外にすること。
  // 空扱いすると既存の対応付け・再開ポインタがすべて消えてしまうため、修復ではなく拒否する設計。
  it('refuses a malformed file instead of treating it as empty', async () => {
    const filePath = getSessionAgentsFilePath(projectRoot, SESSION);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, '{"schemaVersion": 99}');
    await expect(readSessionAgents(projectRoot, SESSION)).rejects.toThrow(
      /schema version/,
    );
  });

  // 【補足】検証内容: trimTerminalRuns が実行中 (running) の run は必ず残し、終了済み run は
  // 終了時刻の新しい順に MAX_TERMINAL_SESSION_AGENT_RUNS 件だけ残すこと（最古の t0 が消える）。
  // `Array.from({ length: n }, fn)` は長さ n の配列を fn で生成する JS の定番イディオム。
  it('keeps live runs and the newest terminal runs', () => {
    const terminal = Array.from(
      { length: MAX_TERMINAL_SESSION_AGENT_RUNS + 5 },
      (_, index) => run(`t${index}`, 'completed', { endedAt: index }),
    );
    const live = run('live', 'running');
    const trimmed = trimTerminalRuns([live, ...terminal]);
    expect(trimmed).toHaveLength(MAX_TERMINAL_SESSION_AGENT_RUNS + 1);
    expect(trimmed[0]?.id).toBe('live');
    expect(trimmed.some((r) => r.id === 't0')).toBe(false);
    expect(trimmed.some((r) => r.id === `t${terminal.length - 1}`)).toBe(true);
  });

  // 【補足】検証内容: recorded: false（結果をまだ会話に書き戻していない）の終了済み run は、
  // 最も古くても切り詰め対象にしないこと。消すと返信が失われるため。
  it('never trims a terminal run whose reply was not recorded', () => {
    const terminal = Array.from(
      { length: MAX_TERMINAL_SESSION_AGENT_RUNS + 5 },
      (_, index) => run(`t${index}`, 'completed', { endedAt: index + 10 }),
    );
    const owed = run('owed', 'failed', { endedAt: 0, recorded: false });
    const trimmed = trimTerminalRuns([owed, ...terminal]);
    expect(trimmed.some((r) => r.id === 'owed')).toBe(true);
    expect(trimmed.filter((r) => r.recorded !== false)).toHaveLength(
      MAX_TERMINAL_SESSION_AGENT_RUNS,
    );
  });

  // 【補足】検証内容: findSessionAgentBinding がネイティブ（隠し ACP）セッションを認可する条件。
  // 1. binding に nativeSessionId があっても run が queued の間は認可しない（undefined）。
  // 2. run が running になると、対応するチャットセッション・エージェント・run を返す。
  // 3. 別エージェント ID やネイティブ ID 未指定では認可しない。
  // 4. lease（リモートホストへの貸し出し）付きの run はこのデーモン内のセッションを認可しない。
  // OTHER セッションのファイルも作り、複数ファイルを走査しても正しく絞り込めることを確かめている。
  it('authorizes a planned native session only while a local run executes', async () => {
    await updateSessionAgents(projectRoot, OTHER, () => {});
    await updateSessionAgents(projectRoot, SESSION, (file) => {
      file.bindings['ag_1'] = { agentId: 'ag_1', nativeSessionId: NATIVE };
      file.runs.push(run('sr_1', 'queued'));
    });
    expect(
      await findSessionAgentBinding(projectRoot, NATIVE, 'ag_1'),
    ).toBeUndefined();

    await updateSessionAgents(projectRoot, SESSION, (file) => {
      file.runs[0]!.status = 'running';
    });
    expect(await findSessionAgentBinding(projectRoot, NATIVE, 'ag_1')).toEqual({
      chatSessionId: SESSION,
      agentId: 'ag_1',
      runId: 'sr_1',
      status: 'running',
    });
    expect(
      await findSessionAgentBinding(projectRoot, NATIVE, 'ag_2'),
    ).toBeUndefined();
    expect(
      await findSessionAgentBinding(projectRoot, undefined, 'ag_1'),
    ).toBeUndefined();

    // A leased (remote) run never authorizes a session in this daemon.
    //
    // 日本語
    // リースを受けたリモート実行を根拠に、このデーモン内のセッションを許可してはいけません。
    await updateSessionAgents(projectRoot, SESSION, (file) => {
      file.runs[0]!.lease = {
        hostId: 'host_1',
        leaseId: 'l1',
        attempt: 1,
        expiresAt: 10,
      };
    });
    expect(
      await findSessionAgentBinding(projectRoot, NATIVE, 'ag_1'),
    ).toBeUndefined();
  });
});

// 【補足】canReuseNativeSession は、エージェントのネイティブセッション（と読み取りカーソル）を
// 次のターンで再利用できるかの判定。ランタイム（実行ホスト）かプログラム（claude/codex 等）が
// 変わると新規セッションになり、差分ではなく会話全体を渡し直す必要がある。
// 呼び出し元: packages/cli/src/serve/session-agents/orchestrator.ts。
describe('canReuseNativeSession', () => {
  it('keeps the cursor before any native session exists', () => {
    expect(canReuseNativeSession({}, 'host-b', 'claude')).toBe(true);
  });

  it('keeps the cursor on the same runtime and program', () => {
    expect(
      canReuseNativeSession(
        { runtimeId: 'host-a', program: 'claude' },
        'host-a',
        'claude',
      ),
    ).toBe(true);
  });

  it('drops the cursor when the agent moves to another runtime', () => {
    expect(
      canReuseNativeSession(
        { runtimeId: 'host-a', program: 'claude' },
        'host-b',
        'claude',
      ),
    ).toBe(false);
  });

  it('drops the cursor when the program changes', () => {
    expect(
      canReuseNativeSession(
        { runtimeId: 'host-a', program: 'claude' },
        'host-a',
        'codex',
      ),
    ).toBe(false);
  });
});
