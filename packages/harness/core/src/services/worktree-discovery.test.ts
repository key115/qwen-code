/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ENV_CONFIG_DIR } from '../config/brand.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import * as fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getSameRepoWorktreePaths,
  listAllProjectTranscriptSessions,
  listSameRepoTranscriptSessionScopes,
  listSameRepoTranscriptSessions,
  resolveSameRepoTranscriptSession as resolveSameRepoTranscriptSessionForRead,
  resolveLatestSameRepoTranscriptSession as resolveLatestSameRepoTranscriptSessionForRead,
  resolveSelectedTranscriptSession as resolveSelectedTranscriptSessionForRead,
  isSameOrChildPath,
} from './worktree-discovery.js';
import { createTestTranscriptWriter } from './transcript/testing/fixtures.js';
import {
  getSessionTranscriptPath,
  getTranscriptProjectsDir,
} from './transcript-paths.js';
import type {
  RuntimeConfigEntry,
  TranscriptWorktreeSession,
  TranscriptMessage,
} from '../protocol/transcript/entry.js';
import { _resetConfigHomeDirCache, sanitizePath } from '../utils/paths.js';
import { runLogger } from '../utils/runLogger.js';
import * as gitUtils from '../utils/gitUtils.js';
import { SessionStateStore } from './session-state-store.js';
import type { PersistedWorktreeState } from './legacyWorktreeSessionState.js';

// 【補足】このファイルの役割: worktree-discovery.ts（同じ Git リポジトリの複数 worktree にまたがって
// 保存済みセッションを探す機能）のテスト。セッション履歴は ~/.qwen/projects/<cwd をサニタイズした名前>/ という
// 「バケット（bucket）」ディレクトリに cwd ごとに保存されるため、worktree やサブディレクトリで起動すると
// 別バケットに分かれる。/resume でそれらを横断して一覧・再開できるか、また別プロジェクトのセッションを
// 誤って混ぜないか（兄弟ディレクトリ・入れ子の独立リポジトリ・パス表記ゆれ等）を、実際に git init /
// git worktree add した一時リポジトリで検証する。
// 用語: current スコープ = 今いる worktree に属するセッション、all スコープ = 同一リポジトリ全体のセッション。
// sourceWorktreePath は「別 worktree 由来」のときだけ設定される出所の表示用パス。
// 関連: worktree-discovery.ts、transcriptSessionService.ts、session-state-store.ts（旧形式の状態サイドカー）。
let tempHomeDir: string;
let tempRepoDir: string;

// 【補足】本物の resolve 系は再開用の読み込み枠（resumeAttempt）を保持したまま返すため、
// テストではすぐ finish() して枠を解放するラッパーを使う（握ったままだと後続テストが待たされる）。
async function resolveSameRepoTranscriptSession(...args: Parameters<typeof resolveSameRepoTranscriptSessionForRead>) {
  const result = await resolveSameRepoTranscriptSessionForRead(...args);
  result.resumeAttempt?.finish();
  return result;
}

async function resolveLatestSameRepoTranscriptSession(...args: Parameters<typeof resolveLatestSameRepoTranscriptSessionForRead>) {
  const result = await resolveLatestSameRepoTranscriptSessionForRead(...args);
  result.resumeAttempt?.finish();
  return result;
}

async function resolveSelectedTranscriptSession(...args: Parameters<typeof resolveSelectedTranscriptSessionForRead>) {
  const result = await resolveSelectedTranscriptSessionForRead(...args);
  result.resumeAttempt?.finish();
  return result;
}

// 【補足】HOME/設定ディレクトリを一時ディレクトリへ差し替え、リポジトリ用ディレクトリも作る。
// tempRepoDir を realpathSync するのは、macOS の /tmp → /private/tmp のようなシンボリックリンクで
// git が返すパスと表記がずれ、パス比較が失敗するのを防ぐため。
beforeEach(async () => {
  tempHomeDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'worktree-discovery-test-'),
  );
  tempRepoDir = realpathSync(
    await fs.mkdtemp(path.join(os.tmpdir(), 'worktree-repo-')),
  );
  vi.stubEnv('HOME', tempHomeDir);
  vi.stubEnv(ENV_CONFIG_DIR, tempHomeDir);
  _resetConfigHomeDirCache();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  _resetConfigHomeDirCache();
  await fs.rm(tempHomeDir, { recursive: true, force: true });
  await fs.rm(tempRepoDir, { recursive: true, force: true });
});

// 【補足】保存形式のユーザー/アシスタントメッセージを作るヘルパー。cwd を指定できるのは worktree 内で書かれたことを表すため。
function makeUserMessage(
  sessionId: string,
  content: string,
  timestamp: string,
  cwd = '/workspace/demo',
): TranscriptMessage {
  return {
    type: 'user',
    uuid: randomUUID(),
    parentUuid: null,
    isSidechain: false,
    timestamp,
    cwd,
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
  cwd = '/workspace/demo',
): TranscriptMessage {
  return {
    type: 'assistant',
    uuid: randomUUID(),
    parentUuid: null,
    isSidechain: false,
    timestamp,
    cwd,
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

// 【補足】projectRoot のバケットにセッションを書き出すヘルパー。worktreeSession を渡すと
// worktree 状態エントリも JSONL に記録する（新形式）。mtime で更新時刻（並び順）を固定できる。
async function writeSession(
  projectRoot: string,
  sessionId: string,
  messages: TranscriptMessage[],
  options: {
    mtime?: Date;
    directories?: readonly string[];
    worktreeSession?: TranscriptWorktreeSession | null;
    runtimeConfig?: Omit<
      RuntimeConfigEntry,
      'type' | 'sessionId' | 'timestamp'
    >;
  } = {},
) {
  const filePath = getSessionTranscriptPath(projectRoot, sessionId);
  const { writer } = await createTestTranscriptWriter({
    filePath,
    sessionId,
    cwd: projectRoot,
    entrypoint: 'cli',
    userType: 'external',
    version: '1.0.0',
    flushIntervalMs: 0,
    ...(options.directories
      ? { initialWorkspaceDirectories: options.directories }
      : {}),
  });

  await writer.recordMessages(messages);
  if (options.worktreeSession !== undefined) {
    await writer.recordWorktreeState(options.worktreeSession);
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

// 【補足】バケットディレクトリ名のうち、ルート部分の英字 1 文字だけ大文字/小文字を反転させてリネームする。
// 大文字小文字を区別しない Windows で、パス表記の違うバケットを見つけられるか（他 OS では区別するか）を試すためのヘルパー。
async function renameSessionBucketWithDifferentRootCase(
  projectRoot: string,
  sessionPath: string,
): Promise<string> {
  const rootBucketName = sanitizePath(projectRoot);
  const caseVariantRootBucketName = rootBucketName.replace(
    /[a-zA-Z]/,
    (character) =>
      character === character.toLowerCase()
        ? character.toUpperCase()
        : character.toLowerCase(),
  );
  const bucketDir = path.dirname(sessionPath);
  const bucketName = path.basename(bucketDir);
  if (
    caseVariantRootBucketName === rootBucketName ||
    !bucketName.startsWith(`${rootBucketName}-`)
  ) {
    throw new Error('Test fixture could not create a case-variant bucket');
  }

  const caseVariantBucketDir = path.join(
    path.dirname(bucketDir),
    `${caseVariantRootBucketName}${bucketName.slice(rootBucketName.length)}`,
  );
  await fs.rename(bucketDir, caseVariantBucketDir);
  return caseVariantBucketDir;
}

// 【補足】空コミット 1 つの Git リポジトリを作る。作者情報を env で渡し、CI 環境の git 設定に依存しないようにしている。
function initGitRepo(dir: string): void {
  execSync('git init', { cwd: dir, stdio: 'ignore' });
  execSync('git commit --allow-empty -m "init"', {
    cwd: dir,
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@test.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@test.com',
    },
  });
}

// 【補足】Qwen Code の管理する worktree と同じ配置（<repo>/.qwen/worktrees/<name>）で git worktree を追加する。
function addWorktree(repoDir: string, name: string): string {
  const worktreePath = path.join(repoDir, '.qwen', 'worktrees', name);
  execSync(`git worktree add -b worktree-${name} "${worktreePath}"`, {
    cwd: repoDir,
    stdio: 'ignore',
  });
  return worktreePath;
}

// 【補足】旧形式の worktree 状態を、セッション状態サイドカーファイル（SessionStateStore）に書く/消す。
// JSONL に worktree 状態が無い古いセッションの互換処理を検証するために使う。
async function writeLegacyWorktreeState(
  store: SessionStateStore,
  state: PersistedWorktreeState | null,
): Promise<void> {
  if (state) {
    await store.setSegment('worktreeSession', state, { encrypted: false });
  } else {
    await store.deleteSegment('worktreeSession');
  }
}

// ---------------------------------------------------------------------------
// getSameRepoWorktreePaths
// ---------------------------------------------------------------------------
// 同じリポジトリに属する worktree パス一覧の取得（getSameRepoWorktreePaths）のテスト

describe('getSameRepoWorktreePaths', () => {
  // 【補足】Git 管理外のディレクトリでは空配列を返す（呼び出し側は単一バケットの一覧にフォールバックする）。
  it('returns empty array for non-git directory', async () => {
    const nonGitDir = await fs.mkdtemp(path.join(os.tmpdir(), 'non-git-'));
    try {
      const result = await getSameRepoWorktreePaths(nonGitDir);
      expect(result).toEqual([]);
    } finally {
      await fs.rm(nonGitDir, { recursive: true, force: true });
    }
  });

  it('returns single path for repo with no extra worktrees', async () => {
    initGitRepo(tempRepoDir);

    const result = await getSameRepoWorktreePaths(tempRepoDir);
    expect(result).toHaveLength(1);
    expect(result[0]).toBe(tempRepoDir);
  });

  // 【補足】worktree がある場合、呼び出し元の worktree が常に先頭に来ること（current を優先表示するため）。
  it('returns multiple paths for repo with worktrees', async () => {
    initGitRepo(tempRepoDir);
    const worktreePath = addWorktree(tempRepoDir, 'feature');

    // Call from main repo
    // メインリポジトリから呼ぶ
    const fromMain = await getSameRepoWorktreePaths(tempRepoDir);
    expect(fromMain).toHaveLength(2);
    expect(fromMain[0]).toBe(tempRepoDir); // current first （現在地が先頭）
    expect(fromMain[1]).toBe(worktreePath);

    // Call from worktree
    // worktree から呼ぶ
    const fromWorktree = await getSameRepoWorktreePaths(worktreePath);
    expect(fromWorktree).toHaveLength(2);
    expect(fromWorktree[0]).toBe(worktreePath); // current first （現在地が先頭）
    expect(fromWorktree[1]).toBe(tempRepoDir);
  });
});

// ---------------------------------------------------------------------------
// listSameRepoTranscriptSessions
// ---------------------------------------------------------------------------
// 同一リポジトリの全 worktree からセッション一覧を集める処理（listSameRepoTranscriptSessions）のテスト

describe('listSameRepoTranscriptSessions', () => {
  it('lists sessions from a single project root (no worktrees)', async () => {
    const projectRoot = '/workspace/main-repo';
    const sessionId = 'session-main-1';

    await writeSession(projectRoot, sessionId, [
      makeUserMessage(sessionId, 'hello from main', '2026-05-01T00:00:00Z'),
      makeAssistantMessage(sessionId, 'hi back', '2026-05-01T00:00:05Z'),
    ]);

    // Non-git path → getSameRepoWorktreePaths returns [] → single-bucket fallback
    // Git 管理外のパス → getSameRepoWorktreePaths は [] を返す → 単一バケットのみを一覧する動作にフォールバック
    const sessions = await listSameRepoTranscriptSessions({
      currentProjectRoot: projectRoot,
    });

    expect(sessions).toHaveLength(1);
    expect(sessions[0].id).toBe(sessionId);
    expect(sessions[0].transcriptProjectRoot).toBe(projectRoot);
    expect(sessions[0].sourceWorktreePath).toBeUndefined();
  });

  // 【補足】本物の git worktree を作り、メインと worktree の両バケットのセッションが 1 つの一覧に統合されることを確認する。
  it('merges sessions from main repo and worktree buckets using real git worktree', async () => {
    initGitRepo(tempRepoDir);
    const worktreePath = addWorktree(tempRepoDir, 'feature');

    const mainSessionId = 'session-main-1';
    const worktreeSessionId = 'session-wt-1';

    await writeSession(
      tempRepoDir,
      mainSessionId,
      [
        makeUserMessage(
          mainSessionId,
          'hello from main',
          '2026-05-01T00:00:00Z',
        ),
        makeAssistantMessage(mainSessionId, 'hi', '2026-05-01T00:00:05Z'),
      ],
      { mtime: new Date('2026-05-01T00:10:00Z') },
    );

    await writeSession(
      worktreePath,
      worktreeSessionId,
      [
        makeUserMessage(
          worktreeSessionId,
          'hello from worktree',
          '2026-05-02T00:00:00Z',
        ),
        makeAssistantMessage(
          worktreeSessionId,
          'hi from wt',
          '2026-05-02T00:00:05Z',
        ),
      ],
      { mtime: new Date('2026-05-02T00:10:00Z') },
    );

    // Query from worktree — should discover main repo sessions too
    // worktree から問い合わせても、メインリポジトリのセッションまで見つかるはず
    const sessions = await listSameRepoTranscriptSessions({
      currentProjectRoot: worktreePath,
    });

    expect(sessions).toHaveLength(2);

    // Sorted by lastUpdated desc — worktree session should be first (newer)
    // lastUpdated の降順。新しい worktree のセッションが先頭になるはず
    expect(sessions[0].id).toBe(worktreeSessionId);
    expect(sessions[0].transcriptProjectRoot).toBe(worktreePath);
    expect(sessions[0].sourceWorktreePath).toBeUndefined(); // same as currentProjectRoot （現在のプロジェクトと同じなので出所表示なし）

    expect(sessions[1].id).toBe(mainSessionId);
    expect(sessions[1].transcriptProjectRoot).toBe(tempRepoDir);
    expect(sessions[1].sourceWorktreePath).toBe(tempRepoDir); // cross-worktree （別の worktree から来たもの）

    // Indexes should be re-numbered after merge
    // 統合後に番号（/resume での番号指定に使う index）が振り直されるはず
    expect(sessions[0].index).toBe(1);
    expect(sessions[1].index).toBe(2);
  });

  // 【補足】同じセッション ID が複数バケットにある場合（relocate 途中のコピー等）、更新が新しい方だけを残すこと。
  it('deduplicates sessions with same id across worktrees (keeps newest)', async () => {
    initGitRepo(tempRepoDir);
    const worktreePath = addWorktree(tempRepoDir, 'feature');

    const sessionId = 'shared-session-id';

    // Same session id in both buckets — main has older mtime
    // 両バケットに同じセッション ID。メイン側の更新時刻の方が古い
    await writeSession(
      tempRepoDir,
      sessionId,
      [
        makeUserMessage(sessionId, 'hello from main', '2026-05-01T00:00:00Z'),
        makeAssistantMessage(sessionId, 'hi', '2026-05-01T00:00:05Z'),
      ],
      { mtime: new Date('2026-05-01T00:10:00Z') },
    );

    await writeSession(
      worktreePath,
      sessionId,
      [
        makeUserMessage(
          sessionId,
          'hello from worktree',
          '2026-05-02T00:00:00Z',
        ),
        makeAssistantMessage(sessionId, 'hi wt', '2026-05-02T00:00:05Z'),
      ],
      { mtime: new Date('2026-05-02T00:10:00Z') },
    );

    const sessions = await listSameRepoTranscriptSessions({
      currentProjectRoot: worktreePath,
    });

    expect(sessions).toHaveLength(1);
    expect(sessions[0].id).toBe(sessionId);
    // Should keep the worktree version (newer mtime)
    // 更新時刻が新しい worktree 側が残るはず
    expect(sessions[0].transcriptProjectRoot).toBe(worktreePath);
  });

  // 【補足】current と all の 2 スコープは別々に重複排除されること。メインから見ると current にはメイン版、
  // all には全体で最新の worktree 版が入る。両スコープが同じオブジェクトを共有しない（別々に index を振る）ことも確認。
  it('deduplicates current and all scopes independently', async () => {
    initGitRepo(tempRepoDir);
    const worktreePath = addWorktree(tempRepoDir, 'feature');
    const sessionId = 'shared-session-id';

    await writeSession(
      tempRepoDir,
      sessionId,
      [
        makeUserMessage(sessionId, 'older main copy', '2026-05-01T00:00:00Z'),
        makeAssistantMessage(sessionId, 'main reply', '2026-05-01T00:00:05Z'),
      ],
      { mtime: new Date('2026-05-01T00:10:00Z') },
    );

    await writeSession(
      worktreePath,
      sessionId,
      [
        makeUserMessage(
          sessionId,
          'newer worktree copy',
          '2026-05-02T00:00:00Z',
        ),
        makeAssistantMessage(
          sessionId,
          'worktree reply',
          '2026-05-02T00:00:05Z',
        ),
      ],
      { mtime: new Date('2026-05-02T00:10:00Z') },
    );

    const scopes = await listSameRepoTranscriptSessionScopes({
      currentProjectRoot: tempRepoDir,
    });

    expect(scopes.current).toHaveLength(1);
    expect(scopes.current[0]).toMatchObject({
      id: sessionId,
      index: 1,
      transcriptProjectRoot: tempRepoDir,
    });
    expect(scopes.current[0].sourceWorktreePath).toBeUndefined();
    expect(scopes.all).toHaveLength(1);
    expect(scopes.all[0]).toMatchObject({
      id: sessionId,
      index: 1,
      transcriptProjectRoot: worktreePath,
      sourceWorktreePath: worktreePath,
    });
    expect(scopes.current[0]).not.toBe(scopes.all[0]);
  });

  // 【補足】worktree が 1 つだけのリポジトリでも、サブディレクトリで起動したセッションが current スコープに入ること。
  it('keeps a single-worktree subdirectory bucket in the current scope', async () => {
    initGitRepo(tempRepoDir);
    const subdirectory = path.join(tempRepoDir, 'packages', 'cli');
    await fs.mkdir(subdirectory, { recursive: true });
    const sessionId = 'subdirectory-session';

    await writeSession(subdirectory, sessionId, [
      makeUserMessage(
        sessionId,
        'subdirectory session',
        '2026-05-01T00:00:00Z',
        subdirectory,
      ),
      makeAssistantMessage(
        sessionId,
        'subdirectory reply',
        '2026-05-01T00:00:05Z',
        subdirectory,
      ),
    ]);

    const scopes = await listSameRepoTranscriptSessionScopes({
      currentProjectRoot: subdirectory,
    });

    expect(scopes.current.map((session) => session.id)).toEqual([sessionId]);
    expect(scopes.all.map((session) => session.id)).toEqual([sessionId]);
    expect(scopes.current[0].sourceWorktreePath).toBeUndefined();
  });

  // 【補足】worktree を削除した後も、そのバケットのセッションは all スコープで見つかり再開できるが、
  // current には入らないこと。表示上のプロジェクトパス（displayProjectPath）は元のリポジトリになる。
  it('keeps a removed managed-worktree session discoverable without treating it as current', async () => {
    initGitRepo(tempRepoDir);
    const worktreePath = addWorktree(tempRepoDir, 'removed-feature');
    const sessionId = 'removed-worktree-session';

    await writeSession(worktreePath, sessionId, [
      makeUserMessage(
        sessionId,
        'continue after removing the worktree',
        '2026-05-01T00:00:00Z',
        worktreePath,
      ),
      makeAssistantMessage(
        sessionId,
        'worktree reply',
        '2026-05-01T00:00:05Z',
        worktreePath,
      ),
    ]);
    await writeLegacyWorktreeState(
      new SessionStateStore({ projectRoot: worktreePath, sessionId }),
      {
        originalCwd: tempRepoDir,
        worktreePath,
        worktreeName: 'removed-feature',
        sessionId,
      },
    );

    execSync(`git worktree remove --force "${worktreePath}"`, {
      cwd: tempRepoDir,
      stdio: 'ignore',
    });

    const scopes = await listSameRepoTranscriptSessionScopes({
      currentProjectRoot: tempRepoDir,
    });

    expect(scopes.current).toHaveLength(0);
    expect(scopes.all).toHaveLength(1);
    expect(scopes.all[0]).toMatchObject({
      id: sessionId,
      transcriptProjectRoot: worktreePath,
      sourceWorktreePath: worktreePath,
      displayProjectPath: tempRepoDir,
    });

    const resolved = await resolveSameRepoTranscriptSession(
      tempRepoDir,
      sessionId,
    );
    expect(resolved.sessionInfo.transcriptProjectRoot).toBe(worktreePath);
    expect(resolved.messages).toHaveLength(2);
  });

  // 【補足】履歴はメインのバケットにあるが旧サイドカーに worktree 状態がある場合、その状態から出所の worktree を判断すること。
  it('uses persisted worktree state when a removed-worktree transcript was stored in the main bucket', async () => {
    initGitRepo(tempRepoDir);
    const worktreePath = addWorktree(tempRepoDir, 'removed-main-bucket');
    const sessionId = 'removed-worktree-main-bucket-session';

    await writeSession(tempRepoDir, sessionId, [
      makeUserMessage(
        sessionId,
        'transcript stayed in the main bucket',
        '2026-05-01T00:00:00Z',
        tempRepoDir,
      ),
    ]);
    await writeLegacyWorktreeState(
      new SessionStateStore({ projectRoot: tempRepoDir, sessionId }),
      {
        originalCwd: tempRepoDir,
        worktreePath,
        worktreeName: 'removed-main-bucket',
        sessionId,
      },
    );

    execSync(`git worktree remove --force "${worktreePath}"`, {
      cwd: tempRepoDir,
      stdio: 'ignore',
    });

    const scopes = await listSameRepoTranscriptSessionScopes({
      currentProjectRoot: tempRepoDir,
    });

    expect(scopes.current).toHaveLength(0);
    expect(scopes.all).toHaveLength(1);
    expect(scopes.all[0]).toMatchObject({
      id: sessionId,
      transcriptProjectRoot: tempRepoDir,
      sourceWorktreePath: worktreePath,
      displayProjectPath: tempRepoDir,
    });
  });

  // 【補足】旧サイドカーが壊れて読めない場合、一覧には出すが再開はエラーで止めること（誤った worktree で
  // 再開して作業場所を取り違えるのを防ぐ）。履歴ファイルは変更されず、サイドカーを直せば再開できることも確認する。
  it('blocks selected legacy resume on unreadable sidecar and remains recoverable after repair', async () => {
    initGitRepo(tempRepoDir);
    const worktreePath = addWorktree(tempRepoDir, 'sidecar-repair');
    const sessionId = 'sidecar-repair';
    const sessionPath = await writeSession(tempRepoDir, sessionId, [
      makeUserMessage(
        sessionId,
        'resume safely',
        '2026-05-01T00:00:00Z',
        tempRepoDir,
      ),
    ]);
    const stateStore = new SessionStateStore({
      projectRoot: tempRepoDir,
      sessionId,
    });
    await writeLegacyWorktreeState(stateStore, {
      originalCwd: tempRepoDir,
      worktreePath,
      worktreeName: 'sidecar-repair',
      sessionId,
      lifecycle: 'owner',
    });
    const sidecarPath = stateStore.getSessionStatePath();
    const sidecar = await fs.readFile(sidecarPath);
    const transcript = await fs.readFile(sessionPath);
    await fs.writeFile(sidecarPath, '{broken');
    const [listed] = await listSameRepoTranscriptSessions({
      currentProjectRoot: tempRepoDir,
    });
    expect(listed.id).toBe(sessionId);
    await expect(resolveSelectedTranscriptSession(listed)).rejects.toThrow();
    await expect(
      resolveSameRepoTranscriptSession(tempRepoDir, sessionId),
    ).rejects.toThrow();
    expect(await fs.readFile(sessionPath)).toEqual(transcript);
    await fs.writeFile(sidecarPath, sidecar);
    const recovered = await resolveSameRepoTranscriptSession(
      tempRepoDir,
      sessionId,
    );
    expect(recovered.sessionInfo.worktreeSession).toMatchObject({
      worktreePath,
      lifecycle: 'owner',
    });
  });

  // 【補足】サイドカーに記録された worktree の所有者（owner）から見たときだけ current に入り、
  // 別の worktree（peer）からは all にのみ入ること。サイドカー由来の状態は lifecycle 'attached' として扱われる。
  it('uses persisted worktree ownership for a main-bucket transcript from any worktree', async () => {
    initGitRepo(tempRepoDir);
    const ownerWorktreePath = addWorktree(tempRepoDir, 'state-owner');
    const peerWorktreePath = addWorktree(tempRepoDir, 'state-peer');
    const sessionId = 'main-bucket-state-owner-session';

    await writeSession(tempRepoDir, sessionId, [
      makeUserMessage(
        sessionId,
        'transcript belongs to the state owner',
        '2026-05-01T00:00:00Z',
        tempRepoDir,
      ),
    ]);
    await writeLegacyWorktreeState(
      new SessionStateStore({ projectRoot: tempRepoDir, sessionId }),
      {
        originalCwd: tempRepoDir,
        worktreePath: ownerWorktreePath,
        worktreeName: 'state-owner',
        sessionId,
      },
    );

    const fromOwner = await listSameRepoTranscriptSessionScopes({
      currentProjectRoot: ownerWorktreePath,
    });
    expect(fromOwner.current).toHaveLength(1);
    expect(fromOwner.current[0]).toMatchObject({
      id: sessionId,
      transcriptProjectRoot: tempRepoDir,
      cwd: ownerWorktreePath,
      worktreeSession: {
        originalCwd: tempRepoDir,
        worktreePath: ownerWorktreePath,
        worktreeName: 'state-owner',
        sessionId,
        lifecycle: 'attached',
      },
    });
    expect(fromOwner.current[0].sourceWorktreePath).toBeUndefined();

    const fromPeer = await listSameRepoTranscriptSessionScopes({
      currentProjectRoot: peerWorktreePath,
    });
    expect(fromPeer.current).toHaveLength(0);
    expect(fromPeer.all).toHaveLength(1);
    expect(fromPeer.all[0]).toMatchObject({
      id: sessionId,
      transcriptProjectRoot: tempRepoDir,
      sourceWorktreePath: ownerWorktreePath,
    });
  });

  // 【補足】削除済み worktree のセッションを、他の worktree が残っているからといってメインの current に誤って含めないこと。
  it('does not attribute a removed managed-worktree session to main when another worktree remains', async () => {
    initGitRepo(tempRepoDir);
    const removedWorktreePath = addWorktree(tempRepoDir, 'removed-feature');
    addWorktree(tempRepoDir, 'active-feature');
    const sessionId = 'removed-worktree-with-active-peer';

    await writeSession(removedWorktreePath, sessionId, [
      makeUserMessage(
        sessionId,
        'resume after removing one of several worktrees',
        '2026-05-01T00:00:00Z',
        removedWorktreePath,
      ),
    ]);

    execSync(`git worktree remove --force "${removedWorktreePath}"`, {
      cwd: tempRepoDir,
      stdio: 'ignore',
    });

    const scopes = await listSameRepoTranscriptSessionScopes({
      currentProjectRoot: tempRepoDir,
    });

    expect(scopes.current).toHaveLength(0);
    expect(scopes.all).toHaveLength(1);
    expect(scopes.all[0]).toMatchObject({
      id: sessionId,
      transcriptProjectRoot: removedWorktreePath,
      sourceWorktreePath: removedWorktreePath,
    });
  });

  // 【補足】worktree 削除後にセッションが元の cwd に戻された（ワークスペースを tempRepoDir に変え、worktree 状態を消した）場合、
  // 履歴ファイルは削除済み worktree のバケットに残っていても、メインから見て current として扱うこと。
  it('treats a session rebound to the original cwd as current while its transcript remains in a removed worktree bucket', async () => {
    initGitRepo(tempRepoDir);
    const worktreePath = addWorktree(tempRepoDir, 'rebound-feature');
    const sessionId = 'rebound-worktree-session';

    await writeSession(
      worktreePath,
      sessionId,
      [
        makeUserMessage(
          sessionId,
          'continue after rebinding to the original cwd',
          '2026-05-01T00:00:00Z',
          worktreePath,
        ),
      ],
      { directories: [worktreePath] },
    );
    const stateStore = new SessionStateStore({
      projectRoot: worktreePath,
      sessionId,
    });
    await writeLegacyWorktreeState(stateStore, {
      originalCwd: tempRepoDir,
      worktreePath,
      worktreeName: 'rebound-feature',
      sessionId,
    });

    execSync(`git worktree remove --force "${worktreePath}"`, {
      cwd: tempRepoDir,
      stdio: 'ignore',
    });
    await stateStore.setWorkspaceDirectories([tempRepoDir]);
    await writeLegacyWorktreeState(stateStore, null);

    const scopes = await listSameRepoTranscriptSessionScopes({
      currentProjectRoot: tempRepoDir,
    });

    expect(scopes.current).toHaveLength(1);
    expect(scopes.current[0]).toMatchObject({
      id: sessionId,
      transcriptProjectRoot: worktreePath,
      displayProjectPath: tempRepoDir,
    });
    expect(scopes.current[0].sourceWorktreePath).toBeUndefined();
    expect(scopes.all).toHaveLength(1);
  });

  // 【補足】上と同じ「メインに戻された」セッションでも、別の稼働中 worktree から見た場合は current に入れないこと。
  it('does not treat a session rebound to main as current from another active worktree', async () => {
    initGitRepo(tempRepoDir);
    const removedWorktreePath = addWorktree(tempRepoDir, 'rebound-to-main');
    const activeWorktreePath = addWorktree(tempRepoDir, 'active-peer');
    const sessionId = 'rebound-main-from-active-peer';

    await writeSession(
      removedWorktreePath,
      sessionId,
      [
        makeUserMessage(
          sessionId,
          'stay associated with main',
          '2026-05-01T00:00:00Z',
          removedWorktreePath,
        ),
      ],
      { directories: [removedWorktreePath] },
    );
    const stateStore = new SessionStateStore({
      projectRoot: removedWorktreePath,
      sessionId,
    });
    await writeLegacyWorktreeState(stateStore, {
      originalCwd: tempRepoDir,
      worktreePath: removedWorktreePath,
      worktreeName: 'rebound-to-main',
      sessionId,
    });

    execSync(`git worktree remove --force "${removedWorktreePath}"`, {
      cwd: tempRepoDir,
      stdio: 'ignore',
    });
    await stateStore.setWorkspaceDirectories([tempRepoDir]);
    await writeLegacyWorktreeState(stateStore, null);

    const scopes = await listSameRepoTranscriptSessionScopes({
      currentProjectRoot: activeWorktreePath,
    });

    expect(scopes.current).toHaveLength(0);
    expect(scopes.all).toHaveLength(1);
    expect(scopes.all[0]).toMatchObject({
      id: sessionId,
      displayProjectPath: tempRepoDir,
      sourceWorktreePath: tempRepoDir,
    });
  });
});

// ---------------------------------------------------------------------------
// resolveSameRepoTranscriptSession
// ---------------------------------------------------------------------------
// UUID や番号指定で、同一リポジトリ内から再開対象セッションを解決する処理のテスト

describe('resolveSameRepoTranscriptSession', () => {
  // 【補足】worktree から退出（worktree-state=null を追記）した後も、元のプロジェクト（originalCwd）を表示用パスとして保持すること。
  it('preserves the original project after leaving a session retained in its legacy bucket', async () => {
    initGitRepo(tempRepoDir);
    const checkout = addWorktree(tempRepoDir, 'retained');
    const sessionId = randomUUID();
    const sessionPath = await writeSession(
      checkout,
      sessionId,
      [
        makeUserMessage(
          sessionId,
          'work in checkout',
          '2026-05-01T00:00:00Z',
          checkout,
        ),
      ],
      {
        directories: [checkout],
        worktreeSession: {
          originalCwd: tempRepoDir,
          worktreePath: checkout,
          worktreeCwd: checkout,
          worktreeName: 'retained',
          sessionId,
          lifecycle: 'attached',
        },
      },
    );
    // Exit 后没有新消息，最后一条消息与物理 bucket 都仍指向旧 checkout。
    // （訳）退出後に新しいメッセージは無いため、最後のメッセージも物理バケットも旧 checkout を指したままになる。
    await fs.appendFile(
      sessionPath,
      JSON.stringify({
        type: 'worktree-state',
        sessionId,
        timestamp: '2026-05-01T00:01:00Z',
        worktreeSession: null,
      }) + '\n',
    );

    const resolved = await resolveSameRepoTranscriptSession(
      checkout,
      sessionId,
    );

    expect(resolved.sessionPath).toBe(sessionPath);
    expect(resolved.sessionInfo).toMatchObject({
      worktreeSession: null,
      originalCwd: tempRepoDir,
      displayProjectPath: tempRepoDir,
      transcriptProjectRoot: checkout,
    });
  });

  // 【補足】JSONL に worktree 状態 null（= 通常セッション）が明示されていれば、現在のバケットだけで解決し、
  // 重い worktree 探索（getSameRepoWorktreePaths = git コマンド実行）を行わないこと。デバッグログの有無で判定している。
  it('resolves an explicitly ordinary UUID from the current bucket without worktree discovery', async () => {
    initGitRepo(tempRepoDir);
    const sessionId = 'session-current-ordinary';
    await writeSession(
      tempRepoDir,
      sessionId,
      [
        makeUserMessage(sessionId, 'hello', '2026-05-01T00:00:00Z'),
        makeAssistantMessage(sessionId, 'hi', '2026-05-01T00:00:05Z'),
      ],
      { worktreeSession: null },
    );
    const debug = vi.spyOn(runLogger, 'debug');

    const result = await resolveSameRepoTranscriptSession(
      tempRepoDir,
      sessionId,
    );

    expect(result.sessionInfo.worktreeSession).toBeNull();
    expect(result.sessionInfo.transcriptProjectRoot).toBe(tempRepoDir);
    expect(debug).not.toHaveBeenCalledWith(
      expect.stringContaining('getSameRepoWorktreePaths'),
    );
  });

  // 【補足】シンボリックリンク経由の論理パス（logical cwd）で保存したセッションも、実パスと表記が違っても再開できること。
  it('resolves an ordinary session saved under a symlinked cwd bucket (logical !== real)', async () => {
    initGitRepo(tempRepoDir);
    // tempRepoDir is already realpath-resolved. Expose it through a symlink to
    // mimic a worker launched with a logical cwd that differs from its realpath.
    // tempRepoDir は既に実パス（realpath）に解決済み。これをシンボリックリンク越しに見せることで、
    // 実パスとは異なる論理 cwd で起動されたワーカーを模擬する。
    const logicalCwd = path.join(
      path.dirname(tempRepoDir),
      `worktree-logical-${randomUUID()}`,
    );
    await fs.symlink(tempRepoDir, logicalCwd, 'dir');
    try {
      const sessionId = randomUUID();
      // No worktreeSession recorded: the session must be found through the
      // same-repo bucket search, which resolves cwd via realpath.
      // worktreeSession は記録しない。このセッションは、cwd を realpath で解決する
      // 同一リポジトリのバケット探索によって見つけられなければならない。
      await writeSession(logicalCwd, sessionId, [
        makeUserMessage(sessionId, 'hello', '2026-05-01T00:00:00Z', logicalCwd),
        makeAssistantMessage(
          sessionId,
          'hi',
          '2026-05-01T00:00:05Z',
          logicalCwd,
        ),
      ]);

      const result = await resolveSameRepoTranscriptSession(
        logicalCwd,
        sessionId,
      );

      expect(result.sessionInfo.id).toBe(sessionId);
      expect(result.sessionInfo.transcriptProjectRoot).toBe(logicalCwd);
    } finally {
      await fs.rm(logicalCwd, { force: true });
    }
  });

  // 【補足】JSONL に worktree 状態が記録されていれば、それを正（authoritative）として使い、
  // わざと誤った値を入れた旧サイドカーは読まないこと。worktree 探索も行わない。
  it('resolves a JSONL worktree UUID from the current bucket without reading legacy state', async () => {
    initGitRepo(tempRepoDir);
    const sessionId = 'session-current-worktree';
    const worktreePath = path.join(
      tempRepoDir,
      '.qwen',
      'worktrees',
      'feature',
    );
    const worktreeSession: TranscriptWorktreeSession = {
      originalCwd: tempRepoDir,
      preEnterOriginalCwd: tempRepoDir,
      worktreePath,
      worktreeCwd: worktreePath,
      worktreeName: 'feature',
      sessionId,
      lifecycle: 'owner',
    };
    await writeSession(
      tempRepoDir,
      sessionId,
      [
        makeUserMessage(sessionId, 'hello', '2026-05-01T00:00:00Z'),
        makeAssistantMessage(sessionId, 'hi', '2026-05-01T00:00:05Z'),
      ],
      { worktreeSession },
    );
    await writeLegacyWorktreeState(
      new SessionStateStore({ projectRoot: tempRepoDir, sessionId }),
      {
        originalCwd: '/wrong/source',
        worktreePath: '/wrong/worktree',
        worktreeName: 'wrong',
        sessionId,
      },
    );
    const debug = vi.spyOn(runLogger, 'debug');

    const result = await resolveSameRepoTranscriptSession(
      tempRepoDir,
      sessionId,
    );

    expect(result.sessionInfo.worktreeSession).toEqual(worktreeSession);
    expect(debug).not.toHaveBeenCalledWith(
      expect.stringContaining('getSameRepoWorktreePaths'),
    );
  });

  // 【補足】worktree から UUID 指定で、メインリポジトリのバケットにあるセッションを再開できること。
  it('resolves a session from a different worktree by UUID', async () => {
    initGitRepo(tempRepoDir);
    const worktreePath = addWorktree(tempRepoDir, 'feature');

    const mainSessionId = 'session-main-uuid';

    await writeSession(tempRepoDir, mainSessionId, [
      makeUserMessage(
        mainSessionId,
        'main session content',
        '2026-05-01T00:00:00Z',
      ),
      makeAssistantMessage(mainSessionId, 'response', '2026-05-01T00:00:05Z'),
    ]);

    // Resolve from worktree root — should find the main root session
    // worktree のルートから解決しても、メインのルートにあるセッションが見つかるはず
    const result = await resolveSameRepoTranscriptSession(
      worktreePath,
      mainSessionId,
    );

    expect(result.sessionInfo.id).toBe(mainSessionId);
    expect(result.sessionInfo.transcriptProjectRoot).toBe(tempRepoDir);
    expect(result.messages.length).toBeGreaterThan(0);
  });

  // 【補足】番号指定（'1', '2'）は worktree 横断で統合・並べ替えた一覧の順番に対応すること。
  it('resolves a session by numeric index across worktrees', async () => {
    initGitRepo(tempRepoDir);
    const worktreePath = addWorktree(tempRepoDir, 'feature');

    const mainSessionId = 'session-main-idx';
    const worktreeSessionId = 'session-wt-idx';

    await writeSession(
      tempRepoDir,
      mainSessionId,
      [
        makeUserMessage(mainSessionId, 'main content', '2026-05-01T00:00:00Z'),
        makeAssistantMessage(
          mainSessionId,
          'main resp',
          '2026-05-01T00:00:05Z',
        ),
      ],
      { mtime: new Date('2026-05-01T00:10:00Z') },
    );

    await writeSession(
      worktreePath,
      worktreeSessionId,
      [
        makeUserMessage(
          worktreeSessionId,
          'wt content',
          '2026-05-02T00:00:00Z',
        ),
        makeAssistantMessage(
          worktreeSessionId,
          'wt resp',
          '2026-05-02T00:00:05Z',
        ),
      ],
      { mtime: new Date('2026-05-02T00:10:00Z') },
    );

    // Index 1 should be the most recent (worktree session)
    // 1 番は最も新しいもの（worktree のセッション）のはず
    const result1 = await resolveSameRepoTranscriptSession(worktreePath, '1');
    expect(result1.sessionInfo.id).toBe(worktreeSessionId);

    // Index 2 should be the main session
    // 2 番はメインのセッションのはず
    const result2 = await resolveSameRepoTranscriptSession(worktreePath, '2');
    expect(result2.sessionInfo.id).toBe(mainSessionId);
  });

  // 【補足】別 worktree のセッションを解決しても、実行時設定（モデル名・推論強度・コンテキスト長）が引き継がれること。
  it('preserves runtime config when resolving across same-repo worktrees', async () => {
    initGitRepo(tempRepoDir);
    const worktreePath = addWorktree(tempRepoDir, 'feature');

    const sessionId = 'session-runtime-config';
    await writeSession(
      tempRepoDir,
      sessionId,
      [
        makeUserMessage(sessionId, 'hello', '2026-05-01T00:00:00Z'),
        makeAssistantMessage(sessionId, 'hi', '2026-05-01T00:00:05Z'),
      ],
      {
        runtimeConfig: {
          model: 'q35model_preview',
          reasoningEffort: null,
          contextWindow: 128000,
        },
      },
    );

    const result = await resolveSameRepoTranscriptSession(
      worktreePath,
      sessionId,
    );

    expect(result.runtimeConfig).toMatchObject({
      model: 'q35model_preview',
      reasoningEffort: null,
      contextWindow: 128000,
    });
  });

  // 【補足】どの worktree にも無い ID を指定するとエラーになること。
  it('throws for invalid session identifier with worktree search info', async () => {
    initGitRepo(tempRepoDir);
    const worktreePath = addWorktree(tempRepoDir, 'feature');

    await writeSession(tempRepoDir, 'some-session', [
      makeUserMessage('some-session', 'hello', '2026-05-01T00:00:00Z'),
      makeAssistantMessage('some-session', 'hi', '2026-05-01T00:00:05Z'),
    ]);

    await expect(
      resolveSameRepoTranscriptSession(worktreePath, 'nonexistent-id'),
    ).rejects.toThrow(/Invalid session identifier/);
  });
});

// ---------------------------------------------------------------------------
// resolveLatestSameRepoTranscriptSession
// ---------------------------------------------------------------------------
// 同一リポジトリ全体から最新セッションを選ぶ処理（resolveLatestSameRepoTranscriptSession）のテスト

describe('resolveLatestSameRepoTranscriptSession', () => {
  it('resolves the most recent session across worktrees', async () => {
    initGitRepo(tempRepoDir);
    const worktreePath = addWorktree(tempRepoDir, 'feature');

    const mainSessionId = 'session-main-latest';
    const worktreeSessionId = 'session-wt-latest';

    // Main session is older
    // メインのセッションの方が古い
    await writeSession(
      tempRepoDir,
      mainSessionId,
      [
        makeUserMessage(mainSessionId, 'old main', '2026-05-01T00:00:00Z'),
        makeAssistantMessage(mainSessionId, 'old resp', '2026-05-01T00:00:05Z'),
      ],
      { mtime: new Date('2026-05-01T00:10:00Z') },
    );

    // Worktree session is newer
    // worktree のセッションの方が新しい
    await writeSession(
      worktreePath,
      worktreeSessionId,
      [
        makeUserMessage(worktreeSessionId, 'new wt', '2026-05-02T00:00:00Z'),
        makeAssistantMessage(
          worktreeSessionId,
          'new resp',
          '2026-05-02T00:00:05Z',
        ),
      ],
      { mtime: new Date('2026-05-02T00:10:00Z') },
    );

    // Query from main repo — should find worktree session as latest
    // メインから問い合わせても、worktree のセッションが最新として見つかるはず
    const result = await resolveLatestSameRepoTranscriptSession(tempRepoDir);

    expect(result.sessionInfo.id).toBe(worktreeSessionId);
    expect(result.sessionInfo.transcriptProjectRoot).toBe(worktreePath);
  });

  // 【補足】セッションが 1 つも無ければ「以前のセッションがない」旨のエラーになること。
  it('throws when no sessions exist', async () => {
    await expect(
      resolveLatestSameRepoTranscriptSession('/empty/project'),
    ).rejects.toThrow(/No previous sessions found/);
  });
});

// ---------------------------------------------------------------------------
// isSameOrChildPath
// ---------------------------------------------------------------------------
// isSameOrChildPath（パスが基準パスと同じか、その配下か）の判定テスト。
// 【補足】単純な文字列の前方一致だと '/tmp/repo-extra' を '/tmp/repo' の配下と誤判定するため、区切り文字単位で比較することを確認する。

describe('isSameOrChildPath', () => {
  it('returns true for same path', () => {
    expect(isSameOrChildPath('/tmp/repo', '/tmp/repo')).toBe(true);
  });

  it('returns true for child path', () => {
    expect(isSameOrChildPath('/tmp/repo/packages/foo', '/tmp/repo')).toBe(true);
  });

  it('returns false for sibling path with similar prefix', () => {
    expect(isSameOrChildPath('/tmp/repo-extra', '/tmp/repo')).toBe(false);
  });

  it('returns false for parent path', () => {
    expect(isSameOrChildPath('/tmp', '/tmp/repo')).toBe(false);
  });

  it('returns false for unrelated path', () => {
    expect(isSameOrChildPath('/other/dir', '/tmp/repo')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Subdirectory bucket discovery
// ---------------------------------------------------------------------------
// サブディレクトリのバケット探索。
// 【補足】リポジトリのサブディレクトリ（例: packages/foo）で起動したセッションは、そのサブディレクトリ名の
// 別バケットに保存される。リポジトリルートから一覧したときにもそれらを見つけられるかを検証する。

describe('subdirectory bucket discovery', () => {
  // 【補足】元の cwd（リポジトリ内の app/）で始めたセッションが、その後 worktree（管理 worktree・clone・
  // ただのディレクトリ・削除済みの linked worktree）へ attach された場合でも、起動時メタデータ
  // （runtime-config や worktree-state）が先頭にあるファイルから元のバケットを特定できること。
  // リポジトリルートと元の cwd の両方から、一覧・最新再開・ID 指定再開・全プロジェクト一覧のすべてで見つかるかを確認する。
  // named=true は中国語のカスタムタイトル付き（タイトル行が先頭近くに入るケース）。
  it.each([
    ['managed', false],
    ['managed', true],
    ['clone', true],
    ['directory', true],
    ['removed-linked', true],
  ] as const)(
    'discovers the original bucket for a %s worktree with startup metadata (named=%s)',
    async (kind, named) => {
      initGitRepo(tempRepoDir);
      const originalCwd = path.join(tempRepoDir, 'app');
      await fs.mkdir(originalCwd);
      const checkout = path.join(tempHomeDir, 'checkout');
      if (kind === 'clone') {
        execFileSync('git', ['clone', tempRepoDir, checkout], {
          stdio: 'ignore',
        });
      } else if (kind === 'directory') {
        await fs.mkdir(checkout);
      } else {
        execFileSync(
          'git',
          ['-C', tempRepoDir, 'worktree', 'add', '--detach', checkout],
          { stdio: 'ignore' },
        );
      }
      const runtimeCwd = path.join(checkout, 'app');
      await fs.mkdir(runtimeCwd);
      const sessionId = randomUUID();
      const sessionPath = getSessionTranscriptPath(originalCwd, sessionId);
      const { writer, store } = await createTestTranscriptWriter({
        filePath: sessionPath,
        sessionId,
        cwd: originalCwd,
        entrypoint: 'cli',
        initialWorkspaceDirectories: [originalCwd],
      });
      try {
        await writer.recordRuntimeConfig({ model: 'test-model' });
        await writer.recordWorktreeState(null);
        await writer.recordWorktreeState({
          sessionId,
          originalCwd,
          worktreePath: checkout,
          worktreeCwd: runtimeCwd,
          worktreeName: kind,
          hookBased: kind !== 'managed',
          lifecycle: 'attached',
        });
        if (named) await writer.recordCustomTitle('测试会话');
        await writer.recordMessages([
          makeUserMessage(
            sessionId,
            'hello from worktree',
            new Date().toISOString(),
            runtimeCwd,
          ),
        ]);
      } finally {
        await store.close();
      }
      if (kind === 'removed-linked') {
        execFileSync(
          'git',
          ['-C', tempRepoDir, 'worktree', 'remove', '--force', checkout],
          { stdio: 'ignore' },
        );
      }

      for (const currentProjectRoot of [tempRepoDir, originalCwd]) {
        const sessions = await listSameRepoTranscriptSessions({
          currentProjectRoot,
        });
        expect(
          sessions.find((session) => session.id === sessionId),
        ).toMatchObject({ transcriptProjectRoot: originalCwd });
        expect(
          (await resolveLatestSameRepoTranscriptSession(currentProjectRoot))
            .sessionPath,
        ).toBe(sessionPath);
        expect(
          (
            await resolveSameRepoTranscriptSession(
              currentProjectRoot,
              sessionId,
            )
          ).sessionPath,
        ).toBe(sessionPath);
      }
      expect(
        (await listAllProjectTranscriptSessions()).find(
          (session) => session.id === sessionId,
        ),
      ).toMatchObject({ transcriptProjectRoot: originalCwd });
    },
  );

  // 【補足】旧形式のバケットで、所属判定に使う cwd や worktree-state が、先頭の大量のメタデータ行（カスタムタイトル 6 行）の
  // 後ろに現れる場合でも見つけられること。先頭数行だけを見る実装だと見落とすため。
  it.each(['cwd', 'worktree-state'] as const)(
    'finds a legacy bucket whose matching %s appears after startup metadata',
    async (source) => {
      initGitRepo(tempRepoDir);
      const originalCwd = path.join(tempRepoDir, 'legacy');
      await fs.mkdir(originalCwd);
      const sessionId = randomUUID();
      const sessionPath = await writeSession(
        originalCwd,
        sessionId,
        [
          makeUserMessage(
            sessionId,
            'legacy prompt',
            new Date().toISOString(),
            source === 'cwd' ? originalCwd : '/removed-hook/app',
          ),
        ],
        source === 'cwd'
          ? {}
          : {
              worktreeSession: {
                sessionId,
                originalCwd,
                worktreePath: '/removed-hook',
                worktreeName: 'hook',
                hookBased: true,
              },
            },
      );
      const content = await fs.readFile(sessionPath, 'utf8');
      const metadata = `${JSON.stringify({ type: 'custom-title', sessionId, customTitle: 'legacy title' })}\n`;
      await fs.writeFile(sessionPath, metadata.repeat(6) + content);
      const resolved =
        await resolveLatestSameRepoTranscriptSession(tempRepoDir);
      expect(resolved.sessionPath).toBe(sessionPath);
      expect(resolved.sessionInfo.transcriptProjectRoot).toBe(originalCwd);
    },
  );

  // 【補足】ファイルシステムのルート（/ やドライブ直下）がリポジトリだと見なされる極端なケースの検証
  // （resolveGitRepositoryLayout をモックしてルートを worktree ルートと偽装している）。
  // ラベルの訳: 1 件目「ファイルシステムのルートにあるリポジトリ配下のサブディレクトリのセッションを再開する」、
  // 2 件目「ルートリポジトリの下にある独立した入れ子リポジトリのセッションは除外する」。
  it.each([
    { label: '恢复文件系统根仓库下的子目录会话', independent: false },
    { label: '排除文件系统根仓库下的独立嵌套仓库会话', independent: true },
  ])('$label', async ({ independent }) => {
    // 使用当前平台的根路径：Windows 为盘符根，POSIX 为 /，不修改真实根目录。
    // （訳）現在のプラットフォームのルートパスを使う（Windows はドライブのルート、POSIX は /）。実際のルートディレクトリは変更しない。
    const root = path.parse(tempRepoDir).root;
    const sessionId = randomUUID();
    await writeSession(tempRepoDir, sessionId, [
      makeUserMessage(
        sessionId,
        'root bucket fixture',
        new Date().toISOString(),
        tempRepoDir,
      ),
    ]);
    vi.spyOn(gitUtils, 'resolveGitRepositoryLayout').mockImplementation(
      async (cwd) => {
        const worktreeRoot =
          independent && cwd === tempRepoDir ? tempRepoDir : root;
        return {
          worktreeRoot,
          gitDir: path.join(worktreeRoot, '.git'),
          commonDir: path.join(worktreeRoot, '.git'),
          isWorktree: false,
        };
      },
    );

    const resumed = resolveSameRepoTranscriptSession(root, sessionId);
    if (independent) {
      await expect(resumed).rejects.toThrow(/Invalid session identifier/);
    } else {
      const result = await resumed;
      expect(result.sessionInfo.id).toBe(sessionId);
      expect(result.sessionInfo.transcriptProjectRoot).toBe(tempRepoDir);
    }
  });

  // 【補足】サブディレクトリのバケットを見つけ、そのセッションの transcriptProjectRoot がサブディレクトリの実パスになること。
  it('discovers subdir bucket and sets transcriptProjectRoot to subdir path', async () => {
    initGitRepo(tempRepoDir);
    // Add a worktree so getSameRepoWorktreePaths returns >1, triggering multi-bucket scan.
    // worktree を追加して getSameRepoWorktreePaths が 2 件以上を返すようにし、複数バケットの走査を発動させる。
    addWorktree(tempRepoDir, 'feature');

    // Create a subdirectory in main repo.
    // メインリポジトリにサブディレクトリを作る。
    const subdirPath = path.join(tempRepoDir, 'packages', 'foo');
    await fs.mkdir(subdirPath, { recursive: true });

    // Write a session as if started from the subdirectory.
    // サブディレクトリで起動したかのようにセッションを書き込む。
    const subdirSessionId = 'session-subdir-1';
    await writeSession(subdirPath, subdirSessionId, [
      makeUserMessage(
        subdirSessionId,
        'hello from subdir',
        '2026-05-01T00:00:00Z',
        subdirPath,
      ),
      makeAssistantMessage(
        subdirSessionId,
        'hi subdir',
        '2026-05-01T00:00:05Z',
        subdirPath,
      ),
    ]);

    // Also write a session at the main repo root.
    // メインリポジトリのルートにもセッションを書き込む。
    const mainSessionId = 'session-main-root';
    await writeSession(
      tempRepoDir,
      mainSessionId,
      [
        makeUserMessage(
          mainSessionId,
          'hello from root',
          '2026-05-02T00:00:00Z',
          tempRepoDir,
        ),
        makeAssistantMessage(
          mainSessionId,
          'hi root',
          '2026-05-02T00:00:05Z',
          tempRepoDir,
        ),
      ],
      { mtime: new Date('2026-05-02T00:10:00Z') },
    );

    // Query from main repo root — should discover the subdir bucket too.
    // メインのルートから問い合わせても、サブディレクトリのバケットまで見つかるはず。
    const sessions = await listSameRepoTranscriptSessions({
      currentProjectRoot: tempRepoDir,
    });

    // Should find both sessions.
    // 両方のセッションが見つかるはず。
    expect(sessions.length).toBeGreaterThanOrEqual(2);

    // Find the subdir session.
    // サブディレクトリのセッションを探す。
    const subdirSession = sessions.find((s) => s.id === subdirSessionId);
    expect(subdirSession).toBeDefined();
    // The transcriptProjectRoot should be the subdir path (realpath-resolved).
    // transcriptProjectRoot はサブディレクトリのパス（realpath 解決済み）になるはず。
    expect(subdirSession!.transcriptProjectRoot).toBe(realpathSync(subdirPath));
  });

  // 【補足】Windows（process.platform を 'win32' に偽装）では、バケット名のルート部分の大文字小文字が違っても
  // 同じプロジェクトとして見つけること。Windows のパスは大文字小文字を区別しないため。
  it('resolves a Windows subdir session when the bucket root casing differs', async () => {
    initGitRepo(tempRepoDir);
    const subdirPath = path.join(tempRepoDir, 'packages', 'foo');
    await fs.mkdir(subdirPath, { recursive: true });

    const sessionId = 'session-windows-bucket-case';
    const sessionPath = await writeSession(subdirPath, sessionId, [
      makeUserMessage(
        sessionId,
        'hello from mixed-case bucket',
        '2026-05-01T00:00:00Z',
        subdirPath,
      ),
      makeAssistantMessage(
        sessionId,
        'hi from mixed-case bucket',
        '2026-05-01T00:00:05Z',
        subdirPath,
      ),
    ]);
    const caseVariantBucketDir = await renameSessionBucketWithDifferentRootCase(
      tempRepoDir,
      sessionPath,
    );
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');

    const resolved = await resolveSameRepoTranscriptSession(
      tempRepoDir,
      sessionId,
    );

    expect(resolved.sessionPath).toBe(
      path.join(caseVariantBucketDir, `${sessionId}.jsonl`),
    );
    expect(resolved.sessionInfo.transcriptProjectDir).toBe(
      caseVariantBucketDir,
    );
  });

  // 【補足】Windows 以外（'linux'）では大文字小文字を区別し、表記の違うバケットは別物として扱う（見つからずエラーになる）こと。
  it('keeps subdir bucket name matching case-sensitive off Windows', async () => {
    initGitRepo(tempRepoDir);
    const subdirPath = path.join(tempRepoDir, 'packages', 'foo');
    await fs.mkdir(subdirPath, { recursive: true });

    const sessionId = 'session-linux-bucket-case';
    const sessionPath = await writeSession(subdirPath, sessionId, [
      makeUserMessage(
        sessionId,
        'hello from case-distinct bucket',
        '2026-05-01T00:00:00Z',
        subdirPath,
      ),
    ]);
    await renameSessionBucketWithDifferentRootCase(tempRepoDir, sessionPath);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');

    await expect(
      resolveSameRepoTranscriptSession(tempRepoDir, sessionId),
    ).rejects.toThrow(/Invalid session identifier/);
  });
});

// ---------------------------------------------------------------------------
// Sibling false positive prevention
// ---------------------------------------------------------------------------
// 兄弟ディレクトリの誤検出防止。
// 【補足】バケット名は「パスをサニタイズした文字列」なので、/x/repo と /x/repo-extra のように前方一致する
// 別プロジェクトのバケットを、同じリポジトリのサブディレクトリと誤認しないことを検証する。

describe('sibling false positive prevention', () => {
  it('does not include sibling project bucket with similar sanitized prefix', async () => {
    initGitRepo(tempRepoDir);
    // Add a worktree so getSameRepoWorktreePaths returns >1, triggering multi-bucket scan.
    // worktree を追加して getSameRepoWorktreePaths が 2 件以上を返すようにし、複数バケットの走査を発動させる。
    addWorktree(tempRepoDir, 'feature');

    // Create a sibling directory that shares the same sanitized prefix pattern.
    // e.g., if tempRepoDir is /tmp/worktree-repo-xxx, create /tmp/worktree-repo-xxx-extra
    // as a separate non-git project.
    //
    // 日本語
    // サニタイズ後の名前の先頭が同じになる兄弟ディレクトリを作る。
    // 例: tempRepoDir が /tmp/worktree-repo-xxx なら、Git 管理外の別プロジェクトとして
    // /tmp/worktree-repo-xxx-extra を作る。
    const siblingDir = tempRepoDir + '-extra';
    await fs.mkdir(siblingDir, { recursive: true });

    // Write a session in the sibling dir (simulates a separate project).
    // 兄弟ディレクトリにセッションを書く（別プロジェクトを模擬）。
    const siblingSessionId = 'session-sibling-1';
    await writeSession(siblingDir, siblingSessionId, [
      makeUserMessage(
        siblingSessionId,
        'hello from sibling',
        '2026-05-03T00:00:00Z',
        siblingDir,
      ),
      makeAssistantMessage(
        siblingSessionId,
        'hi sibling',
        '2026-05-03T00:00:05Z',
        siblingDir,
      ),
    ]);

    // Write a session in the real repo.
    // 本来のリポジトリにもセッションを書く。
    const mainSessionId = 'session-main-only';
    await writeSession(tempRepoDir, mainSessionId, [
      makeUserMessage(mainSessionId, 'hello from main', '2026-05-01T00:00:00Z'),
      makeAssistantMessage(mainSessionId, 'hi', '2026-05-01T00:00:05Z'),
    ]);

    // Query from the real repo — sibling bucket should NOT appear.
    // 本来のリポジトリから問い合わせる。兄弟のバケットは出てきてはいけない。
    const sessions = await listSameRepoTranscriptSessions({
      currentProjectRoot: tempRepoDir,
    });

    const siblingSession = sessions.find((s) => s.id === siblingSessionId);
    expect(siblingSession).toBeUndefined();

    // Main session should still be found.
    // メインのセッションは引き続き見つかるはず。
    const mainSession = sessions.find((s) => s.id === mainSessionId);
    expect(mainSession).toBeDefined();

    // Cleanup sibling.
    // 兄弟ディレクトリを後始末する（tempRepoDir の外なので afterEach では消えない）。
    await fs.rm(siblingDir, { recursive: true, force: true });
  });

  // 【補足】リポジトリ配下にあっても独自の .git を持つ独立した入れ子リポジトリ（vendor/independent）のセッションは、current にも all にも含めないこと。
  it('does not include a nested independent Git repository', async () => {
    initGitRepo(tempRepoDir);
    const nestedRepoDir = path.join(tempRepoDir, 'vendor', 'independent');
    await fs.mkdir(nestedRepoDir, { recursive: true });
    initGitRepo(nestedRepoDir);

    const nestedSessionId = 'session-nested-independent';
    await writeSession(nestedRepoDir, nestedSessionId, [
      makeUserMessage(
        nestedSessionId,
        'hello from nested independent repository',
        '2026-05-03T00:00:00Z',
        nestedRepoDir,
      ),
    ]);

    const scopes = await listSameRepoTranscriptSessionScopes({
      currentProjectRoot: tempRepoDir,
    });

    expect(
      scopes.current.some((session) => session.id === nestedSessionId),
    ).toBe(false);
    expect(scopes.all.some((session) => session.id === nestedSessionId)).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// Nested worktree longest-match
// ---------------------------------------------------------------------------
// 入れ子 worktree の最長一致による所有者判定。
// 【補足】worktree は <repo>/.qwen/worktrees/ の下、つまりメインリポジトリの「中」にあるため、パスの前方一致だけでは
// メインと worktree の両方に該当する。最も長く一致する（より具体的な）worktree を所有者とすることを検証する。

describe('nested worktree longest-match ownership', () => {
  it('assigns ownerWorktreePath to the most specific worktree', async () => {
    initGitRepo(tempRepoDir);
    const worktreePath = addWorktree(tempRepoDir, 'feature');

    // Create a subdirectory inside the worktree (not main repo).
    // （メインではなく）worktree の中にサブディレクトリを作る。
    const wtSubdir = path.join(worktreePath, 'packages', 'bar');
    await fs.mkdir(wtSubdir, { recursive: true });

    // Write a session as if started from the worktree subdirectory.
    // worktree のサブディレクトリで起動したかのようにセッションを書く。
    const wtSubdirSessionId = 'session-wt-subdir';
    await writeSession(wtSubdir, wtSubdirSessionId, [
      makeUserMessage(
        wtSubdirSessionId,
        'hello from wt subdir',
        '2026-05-01T00:00:00Z',
        wtSubdir,
      ),
      makeAssistantMessage(
        wtSubdirSessionId,
        'hi wt subdir',
        '2026-05-01T00:00:05Z',
        wtSubdir,
      ),
    ]);

    // Query from main repo — should discover the worktree subdir session.
    // メインから問い合わせても、worktree サブディレクトリのセッションが見つかるはず。
    const sessions = await listSameRepoTranscriptSessions({
      currentProjectRoot: tempRepoDir,
    });

    const wtSubdirSession = sessions.find((s) => s.id === wtSubdirSessionId);
    expect(wtSubdirSession).toBeDefined();
    // transcriptProjectRoot should be the worktree subdir (cwd), not main repo root.
    // transcriptProjectRoot はメインのルートではなく worktree のサブディレクトリ（cwd）になるはず。
    expect(wtSubdirSession!.transcriptProjectRoot).toBe(realpathSync(wtSubdir));
    // sourceWorktreePath should indicate it came from the feature worktree, not main repo.
    // Since main repo is currentProjectRoot and the session belongs to the feature worktree,
    // it should be marked as cross-worktree.
    //
    // 日本語
    // sourceWorktreePath は、メインではなく feature worktree 由来であることを示すはず。
    // メインが currentProjectRoot で、セッションは feature worktree に属するため、別 worktree 由来として印が付く。
    expect(wtSubdirSession!.sourceWorktreePath).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Long path (>MAX_SANITIZED_LENGTH) subdir bucket discovery
// ---------------------------------------------------------------------------
// 長いパス（サニタイズ後が MAX_SANITIZED_LENGTH 超）のサブディレクトリバケット探索。
// 【補足】パスが長すぎるとバケット名は「切り詰め + '-' + ハッシュ」になり、名前から元パスを復元できない。
// それでもリポジトリ配下のバケットとして発見できることを検証する。

describe('long path hashed bucket discovery', () => {
  it('discovers subdir bucket when paths exceed MAX_SANITIZED_LENGTH', async () => {
    initGitRepo(tempRepoDir);
    addWorktree(tempRepoDir, 'feature');

    // Create a deeply nested subdirectory that, when combined with tempRepoDir,
    // produces a sanitized path exceeding 200 characters.
    // tempRepoDir と結合するとサニタイズ後のパスが 200 文字を超える、深い入れ子のサブディレクトリを作る。
    const deepSegment = 'a'.repeat(30);
    const deepSubdir = path.join(
      tempRepoDir,
      deepSegment,
      deepSegment,
      deepSegment,
      deepSegment,
      deepSegment,
      'leaf',
    );
    await fs.mkdir(deepSubdir, { recursive: true });

    // Verify the sanitized path actually exceeds MAX_SANITIZED_LENGTH.
    // サニタイズ後のパスが本当に MAX_SANITIZED_LENGTH を超えることを確認する。
    const { sanitizePath: sp } = await import('../utils/paths.js');
    const sanitized = deepSubdir.replace(/[^a-zA-Z0-9]/g, '-');
    expect(sanitized.length).toBeGreaterThan(200);
    // Confirm that sanitizePath produces a hashed result.
    // sanitizePath がハッシュ付きの結果を返すことを確認する。
    const bucketName = sp(deepSubdir);
    expect(bucketName.length).toBeLessThanOrEqual(200 + 1 + 10); // truncated + '-' + hash （切り詰め部分 + '-' + ハッシュ）

    // Write a session in the deep subdir bucket.
    // 深いサブディレクトリのバケットにセッションを書く。
    const deepSessionId = 'session-deep-subdir';
    await writeSession(deepSubdir, deepSessionId, [
      makeUserMessage(
        deepSessionId,
        'hello from deep',
        '2026-05-01T00:00:00Z',
        deepSubdir,
      ),
      makeAssistantMessage(
        deepSessionId,
        'hi deep',
        '2026-05-01T00:00:05Z',
        deepSubdir,
      ),
    ]);

    // Query from main repo root — should discover the deep subdir bucket.
    // メインのルートから問い合わせても、深いサブディレクトリのバケットが見つかるはず。
    const sessions = await listSameRepoTranscriptSessions({
      currentProjectRoot: tempRepoDir,
    });

    const deepSession = sessions.find((s) => s.id === deepSessionId);
    expect(deepSession).toBeDefined();
    expect(deepSession!.transcriptProjectRoot).toBe(realpathSync(deepSubdir));
  });
});

// ---------------------------------------------------------------------------
// All-project session discovery
// ---------------------------------------------------------------------------
// 全プロジェクト横断のセッション探索（listAllProjectTranscriptSessions / resolveSelectedTranscriptSession）。
// 【補足】~/.qwen/projects 配下の全バケットからセッションを集める機能で、プロジェクトをまたいだ再開選択画面などで使われる。

describe('all-project session discovery', () => {
  // 【補足】JSONL に「通常セッション（worktree 状態 null）」と明示されていれば、古いサイドカーに worktree 状態が残っていても JSONL を優先すること。
  it('keeps explicit ordinary JSONL state authoritative over a legacy sidecar', async () => {
    const project = path.join(tempRepoDir, 'explicit-ordinary');
    await fs.mkdir(project, { recursive: true });
    await writeSession(
      project,
      'ordinary-session',
      [
        makeUserMessage(
          'ordinary-session',
          'ordinary session',
          '2026-05-01T00:00:00Z',
          project,
        ),
      ],
      { worktreeSession: null },
    );
    await writeLegacyWorktreeState(
      new SessionStateStore({
        projectRoot: project,
        sessionId: 'ordinary-session',
      }),
      {
        originalCwd: tempRepoDir,
        worktreePath: project,
        worktreeName: 'stale-worktree',
        sessionId: 'ordinary-session',
      },
    );

    const sessions = await listAllProjectTranscriptSessions();

    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: 'ordinary-session',
      displayProjectPath: realpathSync(project),
      worktreeSession: null,
    });
  });

  // 【補足】削除済み worktree のバケットに履歴が残っていても、元の cwd に戻されたセッションは、表示用パスに戻し先（tempRepoDir）を出すこと。
  it('shows the rebound project path when transcript storage remains under a removed worktree bucket', async () => {
    initGitRepo(tempRepoDir);
    const worktreePath = addWorktree(tempRepoDir, 'all-project-rebound');
    const sessionId = 'all-project-rebound-session';

    await writeSession(
      worktreePath,
      sessionId,
      [
        makeUserMessage(
          sessionId,
          'show the rebound project path',
          '2026-05-01T00:00:00Z',
          worktreePath,
        ),
      ],
      { directories: [worktreePath] },
    );
    const stateStore = new SessionStateStore({
      projectRoot: worktreePath,
      sessionId,
    });
    await writeLegacyWorktreeState(stateStore, {
      originalCwd: tempRepoDir,
      worktreePath,
      worktreeName: 'all-project-rebound',
      sessionId,
    });

    execSync(`git worktree remove --force "${worktreePath}"`, {
      cwd: tempRepoDir,
      stdio: 'ignore',
    });
    await stateStore.setWorkspaceDirectories([tempRepoDir]);
    await writeLegacyWorktreeState(stateStore, null);

    const sessions = await listAllProjectTranscriptSessions();

    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: sessionId,
      transcriptProjectRoot: worktreePath,
      displayProjectPath: tempRepoDir,
    });
  });

  // 【補足】所属プロジェクトを特定できるバケットだけを一覧し、壊れた JSONL しかないバケット（damaged）は例外にせず読み飛ばし、
  // 更新時刻の新しい順に並べること。サイドカー由来の worktree 状態も一覧情報に反映される。
  it('lists identifiable project buckets, skips damaged buckets, and sorts by update time', async () => {
    const projectA = path.join(tempRepoDir, 'project-a');
    const projectB = path.join(tempRepoDir, 'project-b');
    await fs.mkdir(projectA, { recursive: true });
    await fs.mkdir(projectB, { recursive: true });

    await writeSession(
      projectA,
      'session-a',
      [
        makeUserMessage(
          'session-a',
          'project a',
          '2026-05-01T00:00:00Z',
          projectA,
        ),
      ],
      { mtime: new Date('2026-05-01T00:00:00Z') },
    );
    await writeLegacyWorktreeState(
      new SessionStateStore({ projectRoot: projectA, sessionId: 'session-a' }),
      {
        originalCwd: tempRepoDir,
        worktreePath: projectA,
        worktreeName: 'project-a-worktree',
        sessionId: 'session-a',
      },
    );
    await writeSession(
      projectB,
      'session-b',
      [
        makeUserMessage(
          'session-b',
          'project b',
          '2026-05-02T00:00:00Z',
          projectB,
        ),
      ],
      { mtime: new Date('2026-05-02T00:00:00Z') },
    );

    const damagedBucket = path.join(getTranscriptProjectsDir(), 'damaged');
    await fs.mkdir(damagedBucket, { recursive: true });
    await fs.writeFile(
      path.join(damagedBucket, 'broken.jsonl'),
      '{not-json}\n',
      'utf8',
    );

    const sessions = await listAllProjectTranscriptSessions();

    expect(sessions.map((session) => session.id)).toEqual([
      'session-b',
      'session-a',
    ]);
    expect(sessions[0]).toMatchObject({
      index: 1,
      transcriptProjectRoot: realpathSync(projectB),
      sessionPath: getSessionTranscriptPath(projectB, 'session-b'),
    });
    expect(sessions[1]).toMatchObject({
      index: 2,
      transcriptProjectRoot: realpathSync(projectA),
      displayProjectPath: tempRepoDir,
      sessionPath: getSessionTranscriptPath(projectA, 'session-a'),
      worktreeSession: {
        originalCwd: tempRepoDir,
        worktreePath: projectA,
        worktreeName: 'project-a-worktree',
        sessionId: 'session-a',
        lifecycle: 'attached',
      },
    });
  });

  // 【補足】一覧で選択した項目は、その項目のファイルパスそのものから再開すること。後から別プロジェクトに
  // 同じセッション ID のファイルができても、ID で探し直して別ファイルを開いてしまわないことを確認する。
  it('resolves the exact selected transcript path even when another project reuses the session id', async () => {
    const projectA = path.join(tempRepoDir, 'selected-a');
    const projectB = path.join(tempRepoDir, 'selected-b');
    await fs.mkdir(projectA, { recursive: true });
    await fs.mkdir(projectB, { recursive: true });

    await writeSession(projectA, 'shared-session', [
      makeUserMessage(
        'shared-session',
        'selected project a',
        '2026-05-01T00:00:00Z',
        projectA,
      ),
    ]);
    const selected = (await listAllProjectTranscriptSessions()).find(
      (session) => session.transcriptProjectRoot === realpathSync(projectA),
    );
    expect(selected).toBeDefined();

    await writeSession(projectB, 'shared-session', [
      makeUserMessage(
        'shared-session',
        'different project b',
        '2026-05-02T00:00:00Z',
        projectB,
      ),
    ]);

    const resolved = await resolveSelectedTranscriptSession(selected!);

    expect(resolved.sessionPath).toBe(
      getSessionTranscriptPath(projectA, 'shared-session'),
    );
    expect(resolved.messages[0]).toMatchObject({
      type: 'user',
      message: { content: 'selected project a' },
    });
  });
});

// 【補足】情報が失われるバケット名（lossy bucket name）とパスの別名（alias）の扱い。
// sanitizePath は英数字以外を '-' に置き換えるため、'迅雷下载' と '飞书文件'（どちらも中国語 4 文字）のような
// 別ディレクトリが同じバケット名に畳み込まれてしまう。バケット内の各セッションの cwd 等を確認し、
// 他ディレクトリのセッションを混ぜない（一覧にも再開にも出さない）ことを検証する。
describe('lossy bucket names and project path aliases', () => {
  // 【補足】軽量一覧（lightweight）は各ファイルの先頭の一定量しか読まないが、200KB の巨大な旧形式メッセージで
  // cwd がその範囲外になる場合でも、所有者確認を省略せず正しく自分のセッションだけを出すこと。
  it('checks ownership beyond the bounded catalog for large legacy messages', async () => {
    const left = path.join(tempRepoDir, '迅雷下载');
    const right = path.join(tempRepoDir, '飞书文件');
    await fs.mkdir(left);
    await fs.mkdir(right);
    const sessionId = randomUUID();
    const sessionPath = getSessionTranscriptPath(left, sessionId);
    await fs.mkdir(path.dirname(sessionPath), { recursive: true });
    await fs.writeFile(sessionPath, JSON.stringify(makeUserMessage(sessionId, 'x'.repeat(200000), '2026-11-17T00:00:00Z', left)) + '\n');
    expect(await listSameRepoTranscriptSessions({ currentProjectRoot: right, lightweight: true })).toEqual([]);
    const own = await listSameRepoTranscriptSessions({ currentProjectRoot: left, lightweight: true });
    expect(own.map((session) => session.id)).toEqual([sessionId]);
    expect((await resolveSelectedTranscriptSession(own[0])).sessionInfo.cwd).toBe(left);
  });

  // 【補足】一覧で選んだ後にファイルの中身が別ディレクトリ（right）のものに変わった場合、再開時に所属を再確認してエラーにすること。
  it('rechecks project scope when a selected transcript changes ownership', async () => {
    const left = path.join(tempRepoDir, '迅雷下载');
    const right = path.join(tempRepoDir, '飞书文件');
    await fs.mkdir(left);
    await fs.mkdir(right);
    const sessionId = randomUUID();
    const sessionPath = await writeSession(left, sessionId, [makeUserMessage(sessionId, 'own', '2026-11-17T00:00:00Z', left)], { directories: [left] });
    const [selected] = await listSameRepoTranscriptSessions({ currentProjectRoot: left, lightweight: true });
    await fs.writeFile(sessionPath, JSON.stringify(makeUserMessage(sessionId, 'foreign', '2026-11-17T00:00:00Z', right)) + '\n');
    await expect(resolveSelectedTranscriptSession(selected)).rejects.toMatchObject({ code: 'INVALID_SESSION_IDENTIFIER' });
    // The failed selection must release its resume attempt.
    // 失敗した選択でも、確保した再開読み込み枠（resume attempt）は解放されていなければならない（でないと次の再開が待ち続ける）。
    const [foreign] = await listSameRepoTranscriptSessions({ currentProjectRoot: right, lightweight: true });
    expect((await resolveSelectedTranscriptSession(foreign)).sessionInfo.cwd).toBe(right);
  });

  // 【補足】Unicode 正規化で同じ文字になる表記（'é' の合成済み文字 U+00E9 と、'e' + 結合アクセント U+0301）の
  // 実パスを持つ別ディレクトリを、同一ディレクトリとして混同しないこと。inode が違うことを前提確認している。
  it('does not merge distinct directories with canonically equivalent realpath spellings', async () => {
    const left = path.join(tempRepoDir, 'physical-a');
    const right = path.join(tempRepoDir, 'physical-b');
    await fs.mkdir(left);
    await fs.mkdir(right);
    expect((await fs.stat(left)).ino).not.toBe((await fs.stat(right)).ino);
    // Simulate a normalization-sensitive filesystem even on macOS volumes.
    // macOS のボリューム上でも、正規化を区別するファイルシステムを模擬する（realpathSync.native を差し替え）。
    const native = realpathSync.native;
    vi.spyOn(realpathSync, 'native').mockImplementation((p) => {
      if (String(p) === left) return path.join(tempRepoDir, '\u00e9');
      if (String(p) === right) return path.join(tempRepoDir, 'e\u0301');
      return native(p);
    });
    const sessionId = randomUUID();
    await writeSession(left, sessionId, [makeUserMessage(sessionId, 'foreign', '2026-11-17T00:00:00Z', left)], { directories: [left] });
    await expect(resolveSameRepoTranscriptSession(right, sessionId)).rejects.toMatchObject({ code: 'INVALID_SESSION_IDENTIFIER' });
    expect((await resolveSameRepoTranscriptSession(left, sessionId)).sessionInfo.cwd).toBe(left);
  });

  // 【補足】projectRoot にユーザーメッセージ 1 件のセッションを書く小ヘルパー。worktreeSession=null を渡すと「通常セッション」と明示する。
  async function writeProjectSession(
    projectRoot: string,
    content: string,
    worktreeSession?: null,
  ): Promise<{ sessionId: string; sessionPath: string }> {
    const sessionId = randomUUID();
    const sessionPath = await writeSession(
      projectRoot,
      sessionId,
      [
        makeUserMessage(
          sessionId,
          content,
          '2026-11-17T00:00:00Z',
          projectRoot,
        ),
      ],
      {
        directories: [projectRoot],
        ...(worktreeSession === null ? { worktreeSession } : {}),
      },
    );
    return { sessionId, sessionPath };
  }

  // 【補足】同じバケット名に畳み込まれた 2 ディレクトリのセッションが、互いの一覧にも ID 指定の再開にも出ないこと。
  it('does not list or resume sessions of another directory folded into the same bucket', async () => {
    const downloads = path.join(tempRepoDir, '迅雷下载');
    const feishu = path.join(tempRepoDir, '飞书文件');
    await fs.mkdir(downloads);
    await fs.mkdir(feishu);
    expect(sanitizePath(downloads)).toBe(sanitizePath(feishu));

    // null worktree state takes the current-bucket fast path; the other session
    // takes the bucket-set lookup.
    // worktree 状態 null のセッションは「現在のバケットだけ見る」高速経路を通り、
    // もう一方はバケット集合を探す経路を通る（両経路で所属確認されることを確かめるため）。
    const alpha = await writeProjectSession(downloads, 'ALPHA', null);
    const beta = await writeProjectSession(feishu, 'BETA');

    const fromFeishu = await listSameRepoTranscriptSessions({
      currentProjectRoot: feishu,
    });
    expect(fromFeishu.map((session) => session.id)).toEqual([beta.sessionId]);
    const fromDownloads = await listSameRepoTranscriptSessions({
      currentProjectRoot: downloads,
    });
    expect(fromDownloads.map((session) => session.id)).toEqual([
      alpha.sessionId,
    ]);

    await expect(
      resolveSameRepoTranscriptSession(feishu, alpha.sessionId),
    ).rejects.toMatchObject({ code: 'INVALID_SESSION_IDENTIFIER' });
    await expect(
      resolveSameRepoTranscriptSession(downloads, beta.sessionId),
    ).rejects.toMatchObject({ code: 'INVALID_SESSION_IDENTIFIER' });

    const ownAlpha = await resolveSameRepoTranscriptSession(
      downloads,
      alpha.sessionId,
    );
    expect(ownAlpha.sessionPath).toBe(alpha.sessionPath);
    const ownBeta = await resolveSameRepoTranscriptSession(
      feishu,
      beta.sessionId,
    );
    expect(ownBeta.sessionPath).toBe(beta.sessionPath);
  });

  // 【補足】同じディレクトリにシンボリックリンク（Windows ではジャンクション）の別名で入った場合、
  // どちらの表記で書いたセッションも、もう一方の表記から ID 指定で再開できること（別 worktree 扱いにもしない）。
  it('resumes a session by id when the same directory is entered through another path spelling', async () => {
    const real = path.join(tempRepoDir, 'workspace-real');
    const alias = path.join(tempRepoDir, 'workspace-alias');
    await fs.mkdir(real);
    await fs.symlink(real, alias, 'junction');

    const viaAlias = await writeProjectSession(alias, 'written via alias');
    const fromReal = await resolveSameRepoTranscriptSession(
      real,
      viaAlias.sessionId,
    );
    expect(fromReal.sessionPath).toBe(viaAlias.sessionPath);
    expect(fromReal.sessionInfo).toMatchObject({
      transcriptProjectRoot: alias,
      transcriptProjectDir: path.dirname(viaAlias.sessionPath),
    });
    expect(fromReal.sessionInfo.sourceWorktreePath).toBeUndefined();

    const viaReal = await writeProjectSession(real, 'written via real path');
    const fromAlias = await resolveSameRepoTranscriptSession(
      alias,
      viaReal.sessionId,
    );
    expect(fromAlias.sessionPath).toBe(viaReal.sessionPath);
    expect(fromAlias.sessionInfo.transcriptProjectRoot).toBe(real);
  });

  // 【補足】物理的に別のディレクトリで記録されたセッションは、ID を指定しても現在のプロジェクトから再開できないこと。
  it('does not resume a same-id transcript recorded for a different physical directory', async () => {
    const current = path.join(tempRepoDir, 'current-project');
    const other = path.join(tempRepoDir, 'other-project');
    await fs.mkdir(current);
    await fs.mkdir(other);
    const foreign = await writeProjectSession(other, 'other project');

    await expect(
      resolveSameRepoTranscriptSession(current, foreign.sessionId),
    ).rejects.toMatchObject({ code: 'INVALID_SESSION_IDENTIFIER' });
  });
});
