/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Agent View のスーパーバイザーがディスクに保存する状態
// （supervisor-store.ts）の読み書きを検証する単体テスト。保存先は ~/.qwen 相当の
// グローバルディレクトリ配下で、主に次のファイルを扱う:
//   - daemon/roster.json      … 一覧表示用のセッション名簿（表示名・ピン留めなど）
//   - daemon/supervisor.json  … 稼働中スーパーバイザーの pid・ソケットパス・認証トークン
//   - jobs/<id>/state.json    … セッションの状態（実行中/完了、プロセス生存など）
//   - jobs/<id>/launch.json / activity.json / worker.json … 起動情報・活動要約・ワーカー情報
// 検証の柱は「壊れたファイルへの耐性」「未知フィールドの保持（前方互換）」「並行書き込みの直列化」
// 「セッション ID の正規化（パストラバーサル対策・大文字小文字の同一視）」「秘密情報の秘匿」。
// 本番の利用元は supervisor-process.ts / supervisor-dispatch.ts / commands/sessions/ps.ts など。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getAgentViewSessionPaths,
  getAgentViewStorePaths,
  listAgentViewSessionSnapshots,
  listAgentViewSessionStates,
  patchAgentViewSessionState,
  patchAgentViewSessionStateIf,
  readAgentViewRoster,
  readAgentViewSessionState,
  removeAgentViewRosterEntry,
  upsertAgentViewRosterEntry,
  writeAgentViewRoster,
  writeAgentViewActivity,
  writeAgentViewLaunch,
  writeAgentViewSessionState,
  writeAgentViewSupervisor,
  writeAgentViewWorker,
  readAgentViewActivity,
  readAgentViewLaunch,
  readAgentViewSupervisor,
  readAgentViewWorker,
  updateAgentViewRosterEntry,
} from './supervisor-store.js';
import type {
  AgentViewActivityFile,
  AgentViewLaunchFile,
  AgentViewRosterEntry,
  AgentViewSessionStateFile,
  AgentViewSupervisorFile,
  AgentViewWorkerFile,
} from './protocol.js';

describe('agent view supervisor store', () => {
  // 【補足】各テストは専用の一時ディレクトリを globalDir として使い、実ユーザーの
  // ~/.qwen を汚さないようにしている（StoreOptions.globalDir で保存先を差し替え可能）。
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-agent-view-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // 【補足】保存先パスのレイアウトを固定する。'../bad/id' のような ID は sanitizeSessionId() で
  // basename（'id'）だけに切り詰められ、jobs/ の外へ出られない（パストラバーサル対策）ことも確認する。
  it('uses daemon and jobs directories under the global qwen dir', () => {
    expect(getAgentViewStorePaths({ globalDir: tempDir })).toEqual({
      globalDir: tempDir,
      daemonDir: path.join(tempDir, 'daemon'),
      rosterPath: path.join(tempDir, 'daemon', 'roster.json'),
      supervisorPath: path.join(tempDir, 'daemon', 'supervisor.json'),
      daemonLogPath: path.join(tempDir, 'daemon', 'daemon.log'),
      jobsDir: path.join(tempDir, 'jobs'),
    });
    expect(
      getAgentViewSessionPaths('../bad/id', { globalDir: tempDir }),
    ).toEqual({
      sessionDir: path.join(tempDir, 'jobs', 'id'),
      statePath: path.join(tempDir, 'jobs', 'id', 'state.json'),
      launchPath: path.join(tempDir, 'jobs', 'id', 'launch.json'),
      activityPath: path.join(tempDir, 'jobs', 'id', 'activity.json'),
      workerPath: path.join(tempDir, 'jobs', 'id', 'worker.json'),
      tmpDir: path.join(tempDir, 'jobs', 'id', 'tmp'),
    });
  });

  // 【補足】roster.json が無い場合も、JSON として壊れている場合も、例外にせず空の名簿を返す
  // ことを検証する（一覧表示がファイル破損だけで使えなくならないように）。
  it('returns an empty roster when the file is missing or corrupt', async () => {
    await expect(readAgentViewRoster({ globalDir: tempDir })).resolves.toEqual({
      schemaVersion: 1,
      updatedAt: expect.any(String),
      sessions: [],
    });

    const paths = getAgentViewStorePaths({ globalDir: tempDir });
    fs.mkdirSync(path.dirname(paths.rosterPath), { recursive: true });
    fs.writeFileSync(paths.rosterPath, 'not json');

    await expect(readAgentViewRoster({ globalDir: tempDir })).resolves.toEqual({
      schemaVersion: 1,
      updatedAt: expect.any(String),
      sessions: [],
    });
  });

  // 【補足】名簿の upsert（無ければ追加、あれば更新）・並び順・削除を検証する。
  // 並び順は compareRosterEntries() により「ピン留めが先、その中では updatedAt の新しい順」。
  // よって two（ピン留め）→ three（最新）→ one。one の 2 回目の upsert では displayName が
  // 更新されつつ、1 回目に入れた未知フィールド custom: 'keep' が残る（マージされる）ことも確認する。
  it('upserts, sorts, and removes roster entries while preserving fields', async () => {
    await upsertAgentViewRosterEntry(
      rosterEntry('one', {
        updatedAt: '2026-07-16T00:00:00.000Z',
        custom: 'keep',
      }),
      { globalDir: tempDir },
    );
    await upsertAgentViewRosterEntry(
      rosterEntry('two', {
        pinned: true,
        updatedAt: '2026-07-16T00:00:01.000Z',
      }),
      { globalDir: tempDir },
    );
    await upsertAgentViewRosterEntry(
      rosterEntry('one', {
        displayName: 'Renamed',
        updatedAt: '2026-07-16T00:00:02.000Z',
      }),
      { globalDir: tempDir },
    );
    await upsertAgentViewRosterEntry(
      rosterEntry('three', {
        pinned: false,
        updatedAt: '2026-07-16T00:00:03.000Z',
      }),
      { globalDir: tempDir },
    );

    const roster = await readAgentViewRoster({ globalDir: tempDir });
    expect(roster.sessions.map((entry) => entry.sessionId)).toEqual([
      'two',
      'three',
      'one',
    ]);
    expect(roster.sessions[2]).toMatchObject({
      sessionId: 'one',
      displayName: 'Renamed',
      custom: 'keep',
    });

    const next = await removeAgentViewRosterEntry('two', {
      globalDir: tempDir,
    });
    expect(next.sessions.map((entry) => entry.sessionId)).toEqual([
      'three',
      'one',
    ]);
  });

  // 【補足】20 件の upsert を Promise.all で同時に走らせても、全件が名簿に残ることを検証する。
  // 「読む → 変更 → 書く」が並行に走ると後勝ちで更新が消える（lost update）ため、
  // supervisor-store.ts は withMutationQueue() でファイルごとに処理を直列化している。
  it('serializes concurrent roster upserts', async () => {
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        upsertAgentViewRosterEntry(
          rosterEntry(`session-${index}`, {
            updatedAt: `2026-07-16T00:00:${String(index).padStart(2, '0')}.000Z`,
          }),
          { globalDir: tempDir },
        ),
      ),
    );

    const roster = await readAgentViewRoster({ globalDir: tempDir });
    expect(roster.sessions).toHaveLength(20);
    expect(new Set(roster.sessions.map((entry) => entry.sessionId)).size).toBe(
      20,
    );
  });

  // 【補足】名簿のエントリ照合が正規化済み ID（小文字化）で行われることを検証する。
  // 'MySession' と 'mysession' は同一扱いになり 1 件にまとまる。update/remove も大文字小文字を
  // 問わず一致し、存在しない ID の update は undefined を返す。
  it('matches roster entries by sanitized session id', async () => {
    await upsertAgentViewRosterEntry(rosterEntry('MySession'), {
      globalDir: tempDir,
    });
    await upsertAgentViewRosterEntry(
      rosterEntry('mysession', {
        displayName: 'lowercase',
        updatedAt: '2026-07-16T00:00:01.000Z',
      }),
      { globalDir: tempDir },
    );
    await expect(readAgentViewRoster({ globalDir: tempDir })).resolves.toEqual(
      expect.objectContaining({
        sessions: [expect.objectContaining({ sessionId: 'mysession' })],
      }),
    );

    await expect(
      updateAgentViewRosterEntry(
        'MYSESSION',
        (entry) => ({
          ...entry,
          pinned: true,
          updatedAt: '2026-07-16T00:00:02.000Z',
        }),
        { globalDir: tempDir },
      ),
    ).resolves.toMatchObject({ sessionId: 'mysession', pinned: true });
    await expect(
      updateAgentViewRosterEntry('missing', (entry) => entry, {
        globalDir: tempDir,
      }),
    ).resolves.toBeUndefined();
    await expect(
      removeAgentViewRosterEntry('MySession', { globalDir: tempDir }),
    ).resolves.toMatchObject({ sessions: [] });
  });

  // 【補足】正規化導入前に書かれたなどの理由で、大文字小文字違いの重複が既にファイルに
  // 存在する場合でも、update 時に 1 件へ統合されることを検証する（移行時の後始末）。
  it('collapses pre-existing case-variant roster duplicates on update', async () => {
    await writeAgentViewRoster(
      {
        schemaVersion: 1,
        updatedAt: '2026-07-16T00:00:00.000Z',
        sessions: [
          rosterEntry('MySession', {
            displayName: 'upper',
            updatedAt: '2026-07-16T00:00:00.000Z',
          }),
          rosterEntry('mysession', {
            displayName: 'lower',
            updatedAt: '2026-07-16T00:00:01.000Z',
          }),
        ],
      },
      { globalDir: tempDir },
    );

    await updateAgentViewRosterEntry(
      'MYSESSION',
      (entry) => ({
        ...entry,
        displayName: 'merged',
        updatedAt: '2026-07-16T00:00:02.000Z',
      }),
      { globalDir: tempDir },
    );

    const roster = await readAgentViewRoster({ globalDir: tempDir });
    expect(roster.sessions).toEqual([
      expect.objectContaining({
        sessionId: 'mysession',
        displayName: 'merged',
      }),
    ]);
  });

  // 【補足】state.json の上書き時に、新しい値で更新しつつ既存の未知フィールド（customState）を
  // 保持することを検証する。新しいバージョンの CLI が追加したフィールドを古い CLI が
  // 消してしまわないための前方互換性。書き込み時にセッション用 tmp/ ディレクトリも作られる。
  it('writes session files and preserves unknown fields on updates', async () => {
    await writeAgentViewSessionState(
      sessionState('session-1', {
        customState: 'keep',
      }),
      { globalDir: tempDir },
    );
    await writeAgentViewSessionState(
      sessionState('session-1', {
        sessionState: 'completed',
      }),
      { globalDir: tempDir },
    );

    await expect(
      readAgentViewSessionState('session-1', { globalDir: tempDir }),
    ).resolves.toMatchObject({
      sessionId: 'session-1',
      sessionState: 'completed',
      processState: 'alive',
      customState: 'keep',
    });
    expect(
      fs.existsSync(
        getAgentViewSessionPaths('session-1', { globalDir: tempDir }).tmpDir,
      ),
    ).toBe(true);
  });

  // 【補足】patchAgentViewSessionState() が指定フィールドだけを書き換え、他（processState や
  // customState）はそのまま残すことを検証する。
  it('patches only the specified session state fields', async () => {
    await writeAgentViewSessionState(
      sessionState('session-1', {
        customState: 'keep',
        sessionState: 'idle',
      }),
      { globalDir: tempDir },
    );

    await patchAgentViewSessionState(
      'session-1',
      { sessionState: 'completed', updatedAt: '2026-07-16T00:00:01.000Z' },
      { globalDir: tempDir },
    );

    await expect(
      readAgentViewSessionState('session-1', { globalDir: tempDir }),
    ).resolves.toMatchObject({
      sessionId: 'session-1',
      sessionState: 'completed',
      processState: 'alive',
      customState: 'keep',
      updatedAt: '2026-07-16T00:00:01.000Z',
    });
  });

  // 【補足】state.json が無いセッションへのパッチは何もせず正常終了する（ファイルを新規作成しない）。
  it('does nothing when patching a session that has no state file', async () => {
    await expect(
      patchAgentViewSessionState(
        'missing',
        { sessionState: 'completed' },
        { globalDir: tempDir },
      ),
    ).resolves.toBeUndefined();
  });

  // 【補足】条件付きパッチ（patchAgentViewSessionStateIf: 現在の状態を見て書くかどうか決める）は、
  // state.json が壊れていると 'is corrupt' で例外になることを検証する。通常の読み込みは壊れた
  // ファイルを「無い」扱いにするが、判定を伴う書き込みでは誤判定を避けるため明示的に失敗させる。
  it('rejects a conditional verdict write when state is corrupt', async () => {
    const paths = getAgentViewSessionPaths('corrupt', {
      globalDir: tempDir,
    });
    fs.mkdirSync(paths.sessionDir, { recursive: true });
    fs.writeFileSync(paths.statePath, '{');

    await expect(
      patchAgentViewSessionStateIf(
        'corrupt',
        () => ({ processState: 'exited' }),
        { globalDir: tempDir },
      ),
    ).rejects.toThrow('is corrupt');
  });

  // 【補足】一覧は必須フィールドの揃った有効な state のみを updatedAt の新しい順で返し、
  // sessionId しか無い不完全な state.json は除外されることを検証する。
  it('lists valid session states sorted by most recent update', async () => {
    await writeAgentViewSessionState(
      sessionState('older', {
        updatedAt: '2026-07-16T00:00:00.000Z',
      }),
      { globalDir: tempDir },
    );
    await writeAgentViewSessionState(
      sessionState('newer', {
        updatedAt: '2026-07-16T00:00:01.000Z',
      }),
      { globalDir: tempDir },
    );
    const invalid = getAgentViewSessionPaths('invalid', {
      globalDir: tempDir,
    });
    fs.mkdirSync(invalid.sessionDir, { recursive: true });
    fs.writeFileSync(invalid.statePath, '{"sessionId":"invalid"}');

    const states = await listAgentViewSessionStates({ globalDir: tempDir });
    expect(states.map((state) => state.sessionId)).toEqual(['newer', 'older']);
  });

  // 【補足】state.json の位置にディレクトリを作って「読めないエントリ」を再現し、それが一覧全体を
  // 失敗させず個別に除外されることを検証する。一覧が失敗するとスーパーバイザーが「到達不能」と
  // 誤認して重複起動しかねない（supervisor-store.ts の readJsonRecord() のコメント参照）。
  it('isolates an unreadable session entry instead of failing the list', async () => {
    await writeAgentViewSessionState(sessionState('healthy'), {
      globalDir: tempDir,
    });
    const unreadable = getAgentViewSessionPaths('unreadable', {
      globalDir: tempDir,
    });
    fs.mkdirSync(unreadable.statePath, { recursive: true });

    const states = await listAgentViewSessionStates({ globalDir: tempDir });
    expect(states.map((state) => state.sessionId)).toEqual(['healthy']);
  });

  // 【補足】スナップショット（state + 名簿 + launch/activity/worker をまとめた表示用データ）を検証する。
  // 名簿エントリが結合されることに加え、秘密情報が伏せられること（launch.env は {}、
  // worker.hostAuthToken は除去）を確認する。スナップショットは IPC で他プロセスへ渡るため。
  it('includes roster entries in session snapshots', async () => {
    await writeAgentViewSessionState(sessionState('session-1'), {
      globalDir: tempDir,
    });
    await writeAgentViewLaunch(
      {
        schemaVersion: 1,
        sessionId: 'session-1',
        argv: ['qwen'],
        env: { QWEN_AGENT_VIEW_TOKEN: 'secret' },
        entrypoint: '/tmp/qwen',
        projectCwd: tempDir,
        activeCwd: tempDir,
        includeDirectories: [],
        terminal: { columns: 80, rows: 24 },
      },
      { globalDir: tempDir },
    );
    await upsertAgentViewRosterEntry(
      rosterEntry('session-1', {
        displayName: 'Build Fix',
        pinned: true,
      }),
      { globalDir: tempDir },
    );
    await writeAgentViewWorker(
      'session-1',
      {
        schemaVersion: 1,
        hostAuthToken: 'host-secret',
        protocolVersion: 1,
        platform: process.platform,
        recentOutputBytes: 0,
      },
      { globalDir: tempDir },
    );

    const snapshots = await listAgentViewSessionSnapshots({
      globalDir: tempDir,
    });

    expect(snapshots[0]).toMatchObject({
      sessionId: 'session-1',
      rosterEntry: {
        sessionId: 'session-1',
        displayName: 'Build Fix',
        pinned: true,
      },
      launch: expect.objectContaining({
        env: {},
      }),
    });
    expect(snapshots[0]?.worker).toMatchObject({
      protocolVersion: 1,
      recentOutputBytes: 0,
    });
    expect(snapshots[0]?.worker).not.toHaveProperty('hostAuthToken');
  });

  // 【補足】ownership: 'unmanaged'（スーパーバイザー管理外のセッション）では launch/activity/worker を
  // 読みに行かず、スナップショットにも含めないことを検証する。
  it('does not read auxiliary records for unmanaged snapshots', async () => {
    await writeAgentViewSessionState(
      sessionState('session-1', { ownership: 'unmanaged' }),
      { globalDir: tempDir },
    );

    const snapshots = await listAgentViewSessionSnapshots({
      globalDir: tempDir,
    });

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).not.toHaveProperty('launch');
    expect(snapshots[0]).not.toHaveProperty('activity');
    expect(snapshots[0]).not.toHaveProperty('worker');
  });

  // 【補足】launch/activity/worker/supervisor の各ファイルが、書いた内容（未知フィールド custom* を含む）
  // をそのまま読み戻せる（ラウンドトリップ）ことを検証する。直接の read 関数では秘匿処理は行われない。
  it('round trips launch, activity, worker, and supervisor files', async () => {
    const launch: AgentViewLaunchFile = {
      schemaVersion: 1,
      sessionId: 'session-1',
      argv: ['--resume', 'session-1'],
      env: { QWEN_AGENT_VIEW_WORKER: '1' },
      entrypoint: '/tmp/qwen',
      projectCwd: tempDir,
      activeCwd: tempDir,
      includeDirectories: [],
      terminal: { columns: 120, rows: 40 },
      customLaunch: 'keep',
    };
    const activity: AgentViewActivityFile = {
      schemaVersion: 1,
      summary: 'done',
      lastActivityAt: '2026-07-16T00:00:00.000Z',
      capabilities: ['state'],
      customActivity: 'keep',
    };
    const worker: AgentViewWorkerFile = {
      schemaVersion: 1,
      hostPid: 123,
      hostAuthToken: 'host-secret',
      protocolVersion: 1,
      platform: process.platform,
      recentOutputBytes: 1024,
      customWorker: 'keep',
    };
    const supervisor: AgentViewSupervisorFile = {
      schemaVersion: 1,
      pid: 456,
      socketPath: path.join(tempDir, 'daemon.sock'),
      authToken: 'supervisor-secret',
      startedAt: '2026-07-16T00:00:00.000Z',
      updatedAt: '2026-07-16T00:00:00.000Z',
      protocolVersion: 1,
      customSupervisor: 'keep',
    };

    await writeAgentViewLaunch(launch, { globalDir: tempDir });
    await writeAgentViewActivity('session-1', activity, { globalDir: tempDir });
    await writeAgentViewWorker('session-1', worker, { globalDir: tempDir });
    await writeAgentViewSupervisor(supervisor, { globalDir: tempDir });

    await expect(
      readAgentViewLaunch('session-1', { globalDir: tempDir }),
    ).resolves.toMatchObject(launch);
    await expect(
      readAgentViewActivity('session-1', { globalDir: tempDir }),
    ).resolves.toMatchObject(activity);
    await expect(
      readAgentViewWorker('session-1', { globalDir: tempDir }),
    ).resolves.toMatchObject(worker);
    await expect(
      readAgentViewSupervisor({ globalDir: tempDir }),
    ).resolves.toMatchObject(supervisor);
  });

  // 【補足】macOS/Windows の既定ファイルシステムは大文字小文字を区別しないため、ID を小文字化して
  // 'ABC123' と 'abc123' が同じディレクトリを指すようにしていることを検証する。
  it('normalizes session ids for case-insensitive filesystems', () => {
    expect(getAgentViewSessionPaths('ABC123', { globalDir: tempDir })).toEqual(
      getAgentViewSessionPaths('abc123', { globalDir: tempDir }),
    );
  });

  // 【補足】読み込み時の正規化で、型が誤っている任意フィールド（summary が数値、queuedPromptCount が
  // 文字列など）が取り除かれることを検証する。JSON は実行時に型保証が無いため、TypeScript の型を
  // 信じて誤った値を UI へ流さないようにしている。
  it('strips wrong-typed optional fields during normalization', async () => {
    const paths = getAgentViewSessionPaths('session-1', {
      globalDir: tempDir,
    });
    fs.mkdirSync(paths.sessionDir, { recursive: true });
    fs.writeFileSync(
      paths.activityPath,
      JSON.stringify({
        schemaVersion: 1,
        summary: 42,
        waitingFor: true,
        queuedPromptCount: '1',
        lastActivityAt: '2026-07-16T00:00:00.000Z',
        capabilities: ['state'],
      }),
    );
    fs.writeFileSync(
      paths.launchPath,
      JSON.stringify({
        schemaVersion: 1,
        sessionId: 'session-1',
        argv: ['qwen'],
        env: {},
        entrypoint: '/tmp/qwen',
        initialPrompt: 42,
        projectCwd: tempDir,
        activeCwd: tempDir,
        includeDirectories: [],
        terminal: { columns: 80, rows: 24 },
      }),
    );

    const activity = await readAgentViewActivity('session-1', {
      globalDir: tempDir,
    });
    expect(activity).not.toHaveProperty('summary');
    expect(activity).not.toHaveProperty('waitingFor');
    expect(activity).not.toHaveProperty('queuedPromptCount');
    const launch = await readAgentViewLaunch('session-1', {
      globalDir: tempDir,
    });
    expect(launch).not.toHaveProperty('initialPrompt');
  });
});

// 【補足】テストデータ生成ヘルパー。必須フィールドを既定値で埋め、overrides で一部だけ上書きする。
// Partial<T> は「T の全プロパティを省略可能にした型」。スプレッド構文 ...overrides で後勝ちマージする。
function rosterEntry(
  sessionId: string,
  overrides: Partial<AgentViewRosterEntry> = {},
): AgentViewRosterEntry {
  return {
    sessionId,
    projectCwd: process.cwd(),
    activeCwd: process.cwd(),
    createdAt: '2026-07-16T00:00:00.000Z',
    updatedAt: '2026-07-16T00:00:00.000Z',
    ...overrides,
  };
}

// 【補足】state.json 用のテストデータ生成ヘルパー（既定は管理対象・アイドル・プロセス生存・未アタッチ）。
function sessionState(
  sessionId: string,
  overrides: Partial<AgentViewSessionStateFile> = {},
): AgentViewSessionStateFile {
  return {
    schemaVersion: 1,
    sessionId,
    ownership: 'managed',
    sessionState: 'idle',
    processState: 'alive',
    attachState: 'detached',
    projectCwd: process.cwd(),
    originalCwd: process.cwd(),
    activeCwd: process.cwd(),
    createdAt: '2026-07-16T00:00:00.000Z',
    updatedAt: '2026-07-16T00:00:00.000Z',
    worktree: { mode: 'none' },
    ...overrides,
  };
}
