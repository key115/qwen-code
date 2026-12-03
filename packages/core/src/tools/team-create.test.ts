/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { TeamCreateTool } from './team-create.js';

// 【補足】このファイルの役割: TeamCreateTool（team-create.ts）の単体テスト。
// team_create はリーダーエージェントが複数のチームメイト（サブエージェント）と協調作業するための
// 「エージェントチーム」を作成するツール。作成すると TeamManager が Config に設定され、
// <グローバル qwen ディレクトリ>/teams/<名前>/config.json にチーム情報（リーダーの PID・セッション ID 等）が書かれる。
// 検証内容: ツール説明文の正確さ（#9283）・作成成功・各種エラー（Arena 実行中、既存チーム、名前不正）・
// コンテナ実行必須時の拒否・死んだセッションが残したチームの取り戻し・稼働中チームの保護。

// 【補足】グローバル設定ディレクトリを一時ディレクトリに差し替えるモック。
vi.mock('../config/storage.js', () => {
  let mockDir = '/tmp/test';
  return {
    QWEN_DIR: '.qwen',
    Storage: {
      getGlobalQwenDir: () => mockDir,
    },
    __setMockGlobalDir: (d: string) => {
      mockDir = d;
    },
  };
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { __setMockGlobalDir } = (await import('../config/storage.js')) as any;

let tmpDir: string;

function makeConfig(overrides?: {
  arenaManager?: unknown;
  teamManager?: unknown;
  agentExecutionBackend?: 'container';
}) {
  return {
    getAgentExecutionBackend: () => overrides?.agentExecutionBackend,
    getArenaManager: () => overrides?.arenaManager ?? null,
    getTeamManager: () => overrides?.teamManager ?? null,
    getSubagentManager: () => null,
    getAgentsSettings: () => ({}),
    getSessionId: () => 'test-session-id',
    setTeamManager: vi.fn(),
    setTeamContext: vi.fn(),
  } as unknown as import('../config/config.js').Config;
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'team-create-test-'));
  __setMockGlobalDir(tmpDir);
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('TeamCreateTool', () => {
  it('has the correct name', () => {
    const tool = new TeamCreateTool(makeConfig());
    expect(tool.name).toBe('team_create');
  });

  it('does not promise peer-DM summaries the idle notification never carries (#9283)', () => {
    const description = new TeamCreateTool(makeConfig()).description;

    // TeammateIdleEvent carries only {agentId, name, timestamp}, and
    // nothing attaches a peer-message summary to it or to anything else
    // the leader receives on idle — the automatic idle report is the
    // teammate's OWN final answer. A description promising a peer-DM
    // summary makes coordination look more observable than it is.
    //
    // 日本語
    // TeammateIdleEvent（チームメイトが待機状態になったイベント）は {agentId, name, timestamp} しか持たず、
    // それにも、リーダーが待機時に受け取る他の何にも、メンバー同士のメッセージ（peer DM）の要約は付かない。
    // 自動で届く待機報告はそのチームメイト自身の最終回答である。peer DM の要約があると約束する説明文は、
    // 協調作業を実際より観測しやすいように見せてしまう（モデルが存在しない情報を当てにする）。
    expect(description).not.toContain('Peer DM visibility');
    expect(description).not.toContain('brief summary is included');
    // And it states what the leader ACTUALLY receives on idle, so the
    // gap cannot silently grow back in the other direction.
    // 日本語: さらに、待機時にリーダーが「実際に」受け取るものを明記していることも確認する。
    // そうすれば逆方向（説明不足）のずれが黙って再発することもない。
    // 【補足】replace(/\s+/g, ' ') は説明文の改行・連続空白を 1 つの空白にまとめ、折り返し位置に依存せず比較するため。
    expect(description.replace(/\s+/g, ' ')).toContain(
      "the runtime forwards that teammate's final text output of the turn to you automatically",
    );
    expect(description.replace(/\s+/g, ' ')).toContain(
      'if they also called send_message earlier, that earlier report is delivered too',
    );
    expect(description).not.toContain('without an explicit report');
    expect(description.replace(/\s+/g, ' ')).toContain(
      'There is no summary of teammate-to-teammate messages',
    );
  });

  it('creates a team and sets manager on config', async () => {
    const config = makeConfig();
    const tool = new TeamCreateTool(config);
    const invocation = tool.build({ team_name: 'my-team' });
    const result = await invocation.execute(new AbortController().signal);

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('my-team');
    expect(result.llmContent).toContain('created');
    expect(config.setTeamManager).toHaveBeenCalled();
    expect(config.setTeamContext).toHaveBeenCalled();
  });

  it('includes description when provided', async () => {
    const tool = new TeamCreateTool(makeConfig());
    const invocation = tool.build({
      team_name: 'dev-team',
      description: 'A dev team',
    });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('A dev team');
  });

  // 【補足】エージェント実行バックエンドが 'container'（コンテナ内実行が必須）の場合、
  // team_create は未対応なので拒否する。その際ディスク上の状態を一切変えないことを 3 パターンで確認する:
  //   - empty: 何も無い
  //   - orphan: config.json は無いがタスクと受信箱（inbox）の残骸がある
  //   - stale: 加えて、死んだリーダー PID の config.json がある（通常なら取り戻し対象）
  // 拒否前に取り戻し・削除処理が走ってデータを消してしまう退行を防ぐ。
  it.each(['empty', 'orphan', 'stale'])(
    'refuses required-container teams without changing %s state',
    async (state) => {
      const teamDir = path.join(tmpDir, 'teams', 'protected-team');
      const files = new Map<string, string>();
      if (state !== 'empty') {
        files.set(
          path.join(tmpDir, 'tasks', 'protected-team', '1.json'),
          JSON.stringify({ id: '1', subject: 'Existing task' }),
        );
        files.set(
          path.join(teamDir, 'inboxes', 'leader.json'),
          JSON.stringify([{ text: 'Existing message' }]),
        );
      }
      if (state === 'stale') {
        const child = spawnSync(process.execPath, ['-e', '']);
        files.set(
          path.join(teamDir, 'config.json'),
          JSON.stringify({
            name: 'protected-team',
            leadPid: child.pid,
            members: [],
          }),
        );
      }
      for (const [file, content] of files) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, content);
      }
      const before = (await fs.readdir(tmpDir, { recursive: true })).sort();
      const config = makeConfig({ agentExecutionBackend: 'container' });
      const result = await new TeamCreateTool(config)
        .build({ team_name: 'protected-team' })
        .execute(new AbortController().signal);

      expect(result.error?.message).toContain(
        'Container execution is required',
      );
      expect(result.llmContent).not.toContain('created');
      expect(config.setTeamManager).not.toHaveBeenCalled();
      expect(config.setTeamContext).not.toHaveBeenCalled();
      expect((await fs.readdir(tmpDir, { recursive: true })).sort()).toEqual(
        before,
      );
      for (const [file, content] of files) {
        expect(await fs.readFile(file, 'utf-8')).toBe(content);
      }
    },
  );

  // 【補足】'!!!' は正規化（使えない文字の除去）すると空になるので「名前が必要」エラーになる。
  it('returns error for empty team name', async () => {
    const tool = new TeamCreateTool(makeConfig());
    const invocation = tool.build({ team_name: '!!!' });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('required');
  });

  // 【補足】Arena（複数モデルに同じ課題を競わせる機能）実行中はチームを作れない。
  it('returns error when arena is active', async () => {
    const tool = new TeamCreateTool(makeConfig({ arenaManager: {} }));
    const invocation = tool.build({ team_name: 'test' });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('Arena');
  });

  it('returns error when a team already exists', async () => {
    const tool = new TeamCreateTool(makeConfig({ teamManager: {} }));
    const invocation = tool.build({ team_name: 'test' });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('already active');
  });

  it('writes team file to disk', async () => {
    const tool = new TeamCreateTool(makeConfig());
    await tool
      .build({ team_name: 'file-team' })
      .execute(new AbortController().signal);

    const teamDir = path.join(tmpDir, 'teams', 'file-team');
    const configFile = path.join(teamDir, 'config.json');
    const raw = await fs.readFile(configFile, 'utf-8');
    const teamFile = JSON.parse(raw);
    expect(teamFile.name).toBe('file-team');
    expect(teamFile.leadAgentId).toContain('leader');
    // Owner identity is what lets a later team_create distinguish a
    // live owner from a stranded leftover.
    // 日本語: 所有者の識別情報（PID・セッション ID）があることで、後の team_create が
    // 「稼働中の所有者」と「放置された残骸」を見分けられる。
    expect(teamFile.leadPid).toBe(process.pid);
    expect(teamFile.leadSessionId).toBe('test-session-id');
  });

  it('reclaims a team stranded by a dead session', async () => {
    // Simulate a prior session that exited without team_delete: its
    // team file is on disk and its recorded lead process is gone.
    // 日本語: team_delete せずに終了した過去のセッションを模擬する。チームファイルはディスクに残っているが、
    // 記録されたリーダープロセスはもう存在しない（spawnSync で作った終了済みプロセスの PID を使う）。
    const child = spawnSync(process.execPath, ['-e', '']);
    const teamDir = path.join(tmpDir, 'teams', 'stranded');
    await fs.mkdir(teamDir, { recursive: true });
    await fs.writeFile(
      path.join(teamDir, 'config.json'),
      JSON.stringify({
        name: 'stranded',
        createdAt: 0,
        leadAgentId: 'leader@stranded',
        leadPid: child.pid,
        members: [],
      }),
      'utf-8',
    );

    const tool = new TeamCreateTool(makeConfig());
    const result = await tool
      .build({ team_name: 'stranded' })
      .execute(new AbortController().signal);

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('created');
  });

  it('refuses a name owned by a live session', async () => {
    const teamDir = path.join(tmpDir, 'teams', 'occupied');
    await fs.mkdir(teamDir, { recursive: true });
    await fs.writeFile(
      path.join(teamDir, 'config.json'),
      JSON.stringify({
        name: 'occupied',
        createdAt: 0,
        leadAgentId: 'leader@occupied',
        // The test runner's parent is alive for the test's duration
        // and is not this process.
        // 日本語: テストランナーの親プロセス（ppid）はテスト中ずっと生きており、かつこのプロセス自身ではない。
        // つまり「別の稼働中セッションが所有するチーム」を表せる。
        leadPid: process.ppid,
        members: [],
      }),
      'utf-8',
    );

    const tool = new TeamCreateTool(makeConfig());
    const result = await tool
      .build({ team_name: 'occupied' })
      .execute(new AbortController().signal);

    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('live');
  });

  it('returns TeamResultDisplay', async () => {
    const tool = new TeamCreateTool(makeConfig());
    const result = await tool
      .build({ team_name: 'display-team' })
      .execute(new AbortController().signal);

    const display = result.returnDisplay as {
      type: string;
      action: string;
    };
    expect(display.type).toBe('team_result');
    expect(display.action).toBe('created');
  });

  it('validates required params', () => {
    const tool = new TeamCreateTool(makeConfig());
    expect(() => tool.build({} as never)).toThrow();
  });
});
