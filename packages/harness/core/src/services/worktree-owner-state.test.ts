/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { resolveGitRepositoryLayout } from '../utils/gitUtils.js';
import {
  claimWorktreeOwnership,
  inspectWorktreeOwnership,
  isWorktreeOwnedBySession,
  releaseWorktreeOwnershipForHandoff,
  releaseWorktreeOwnership,
  readWorktreeOwnerState,
} from './worktree-owner-state.js';

// 【補足】このファイルの役割: worktree-owner-state.ts（Git worktree をどのセッションが所有しているかを
// .git/worktrees/<名前>/qwen-worktree.json に記録・確認・解放するモジュール）の単体テスト。
// 所有者だけが worktree の削除権限を持つため、「他セッションの所有権を奪わない」「読めない・壊れた情報を
// 所有者なし（削除してよい）と誤解しない（fail closed: 迷ったら安全側に倒す）」ことが中心の検証内容。
// 主な呼び出し元は worktreeSessionService.ts（worktree への入退出・セッション間の引き継ぎ（handoff））。
// 【補足】node:fs/promises は自動モック（全関数が vi.fn）にし、実ディスクに触れずに各ファイル操作の結果を
// テストごとに指定する。gitUtils.resolveGitRepositoryLayout もモックして、Git の私的ディレクトリ（gitDir）の位置を固定する。
vi.mock('node:fs/promises');
vi.mock('../utils/gitUtils.js', () => ({
  resolveGitRepositoryLayout: vi.fn(),
}));

// 【補足】テスト対象の worktree と、その所有者情報ファイルの期待パス（Git 管理外の .git/worktrees/feature 配下）。
const worktreePath = '/repo/.qwen/worktrees/feature';
const ownerPath = '/repo/.git/worktrees/feature/qwen-worktree.json';

// 【補足】対象パスを「worktree である（isWorktree: true）」と判定させるモック設定。
function mockOwnerPath() {
  vi.mocked(resolveGitRepositoryLayout).mockResolvedValue({
    worktreeRoot: worktreePath,
    gitDir: '/repo/.git/worktrees/feature',
    commonDir: '/repo/.git',
    isWorktree: true,
  });
}

describe('worktree owner state', () => {
  // 【補足】共通の前提: realpath はそのまま返す、lstat は '.git' だけ存在する、stat はディレクトリとして存在する。
  // つまり「正常な worktree が存在する」状態を既定とし、各テストで必要な部分だけ上書きする。
  beforeEach(() => {
    vi.clearAllMocks();
    mockOwnerPath();
    vi.mocked(fs.realpath).mockImplementation(async (input) => String(input));
    vi.mocked(fs.lstat).mockImplementation(async (input) => {
      if (String(input).endsWith('/.git')) {
        return {} as Awaited<ReturnType<typeof fs.lstat>>;
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    vi.mocked(fs.stat).mockResolvedValue({
      isDirectory: () => true,
    } as Awaited<ReturnType<typeof fs.stat>>);
  });

  // 【補足】新規の所有権取得は 'wx'（既存なら失敗する排他作成）・パーミッション 0o600 で開き、書き込み後に sync してから close すること。排他作成により同時に取得しようとしたセッションのうち 1 つだけが勝つ。
  it('claims a new owner atomically and writes private metadata', async () => {
    const writeFile = vi.fn().mockResolvedValue(undefined);
    const sync = vi.fn().mockResolvedValue(undefined);
    const close = vi.fn().mockResolvedValue(undefined);
    vi.mocked(fs.mkdir).mockResolvedValue(undefined);
    vi.mocked(fs.open).mockResolvedValue({
      writeFile,
      sync,
      close,
    } as never);

    await expect(claimWorktreeOwnership(worktreePath, 'session-a')).resolves.toBe(
      'owned',
    );
    expect(fs.open).toHaveBeenCalledWith(ownerPath, 'wx', 0o600);
    expect(writeFile).toHaveBeenCalledWith(
      expect.stringContaining('"ownerSessionId": "session-a"'),
      'utf8',
    );
    expect(sync).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  // 【補足】既にファイルがあり（EEXIST）、中身が自分のセッション ID なら、所有済み 'owned' とみなすこと（再取得・再開時）。
  it('treats pre-existing matching metadata as the same owner', async () => {
    vi.mocked(fs.mkdir).mockResolvedValue(undefined);
    const exists = Object.assign(new Error('exists'), { code: 'EEXIST' });
    vi.mocked(fs.open).mockRejectedValue(exists);
    vi.mocked(fs.readFile).mockResolvedValue(
      '{"version":1,"ownerSessionId":"session-a"}',
    );

    await expect(claimWorktreeOwnership(worktreePath, 'session-a')).resolves.toBe(
      'owned',
    );
  });

  // 【補足】既存ファイルが別セッションのものなら決して上書きせず 'owned-by-another-session' を返すこと。
  it('never steals metadata owned by another session', async () => {
    vi.mocked(fs.mkdir).mockResolvedValue(undefined);
    const exists = Object.assign(new Error('exists'), { code: 'EEXIST' });
    vi.mocked(fs.open).mockRejectedValue(exists);
    vi.mocked(fs.readFile).mockResolvedValue(
      '{"version":1,"ownerSessionId":"session-b"}',
    );

    await expect(claimWorktreeOwnership(worktreePath, 'session-a')).resolves.toBe(
      'owned-by-another-session',
    );
  });

  // 【補足】壊れた JSON は状態 null、所有判定は false として扱うこと（安全側）。
  it('fails closed for malformed or unreadable metadata', async () => {
    vi.mocked(fs.readFile).mockResolvedValue('{not-json');
    await expect(readWorktreeOwnerState(worktreePath)).resolves.toBeNull();
    await expect(isWorktreeOwnedBySession(worktreePath, 'session-a')).resolves.toBe(
      false,
    );
  });

  // 【補足】既存ファイルが壊れている場合は「他人の所有」とも断定せず 'unavailable' とし、削除（unlink）もしないこと。
  it('does not mistake malformed owner metadata for another session', async () => {
    vi.mocked(fs.open).mockRejectedValue(
      Object.assign(new Error('exists'), { code: 'EEXIST' }),
    );
    vi.mocked(fs.readFile).mockResolvedValue('{not-json');
    await expect(
      claimWorktreeOwnership(worktreePath, 'session-a'),
    ).resolves.toBe('unavailable');
    expect(fs.unlink).not.toHaveBeenCalled();
  });

  // 【補足】Hook 方式で指定された元ディレクトリ（第 3 引数）にアクセスできない場合、所有情報を作らず 'unavailable' を返すこと。
  it('reports an inaccessible hook source without creating ownership metadata', async () => {
    vi.mocked(fs.realpath).mockImplementation(async (input) => {
      if (String(input) === '/missing-source') {
        throw Object.assign(new Error('missing source'), { code: 'ENOENT' });
      }
      return String(input);
    });
    await expect(
      claimWorktreeOwnership(worktreePath, 'session-a', '/missing-source'),
    ).resolves.toBe('unavailable');
    expect(fs.open).not.toHaveBeenCalled();
  });

  // 【補足】Git の私的ディレクトリが解決できない（Git 管理外など）場合は取得も所有判定もできない。
  it('returns unavailable when the git private path cannot be resolved', async () => {
    vi.mocked(resolveGitRepositoryLayout).mockResolvedValue(null);

    await expect(claimWorktreeOwnership(worktreePath, 'session-a')).resolves.toBe(
      'unavailable',
    );
    await expect(isWorktreeOwnedBySession(worktreePath, 'session-a')).resolves.toBe(
      false,
    );
  });

  // 【補足】メインの checkout（isWorktree: false）には所有情報を書かないこと。メインリポジトリを「削除可能な worktree」と誤認させないため。
  it('does not write ownership metadata into a primary checkout', async () => {
    vi.mocked(resolveGitRepositoryLayout).mockResolvedValue({
      worktreeRoot: '/repo',
      gitDir: '/repo/.git',
      commonDir: '/repo/.git',
      isWorktree: false,
    });

    await expect(claimWorktreeOwnership('/repo', 'session-a')).resolves.toBe(
      'unavailable',
    );
    expect(fs.open).not.toHaveBeenCalled();
  });

  // 【補足】解放（release）は中身が自分のセッション ID の場合だけファイルを削除し、他セッションのものには触れないこと（比較してから削除）。
  it('releases matching ownership without touching another owner', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(
      '{"version":1,"ownerSessionId":"session-a"}',
    );

    await expect(
      releaseWorktreeOwnership(worktreePath, 'session-a'),
    ).resolves.toBe(true);
    expect(fs.unlink).toHaveBeenCalledWith(ownerPath);

    vi.clearAllMocks();
    mockOwnerPath();
    vi.mocked(fs.readFile).mockResolvedValue(
      '{"version":1,"ownerSessionId":"session-b"}',
    );

    await expect(
      releaseWorktreeOwnership(worktreePath, 'session-a'),
    ).resolves.toBe(false);
    expect(fs.unlink).not.toHaveBeenCalled();
  });

  // 【補足】引き継ぎ（handoff）時に所有ファイルが既に無ければ「解放済み」とみなすこと。
  it('treats a missing owner file as an already completed handoff', async () => {
    vi.mocked(fs.readFile).mockRejectedValue(
      Object.assign(new Error('missing'), { code: 'ENOENT' }),
    );

    await expect(
      releaseWorktreeOwnershipForHandoff(worktreePath, 'session-a'),
    ).resolves.toBe('already-released');
    expect(fs.unlink).not.toHaveBeenCalled();
  });

  // 【補足】別セッションが所有している場合は、同じプロセス ID であっても解放済みとは報告しないこと。
  it('does not report another process owner as a completed handoff', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(
      JSON.stringify({
        version: 1,
        ownerSessionId: 'session-b',
        ownerPid: process.pid,
      }),
    );
    await expect(
      releaseWorktreeOwnershipForHandoff(worktreePath, 'session-a'),
    ).resolves.toBe('owned-by-another-session');
    expect(fs.unlink).not.toHaveBeenCalled();
  });

  // 【補足】inspectWorktreeOwnership が「確かめられた結果」を返すことの表形式テスト:
  // 自分のセッション → 'owned-by-session'、ファイル無し → 'not-owned'、別セッション → 'owned-by-another-session'。
  // inspect は boolean ではなく 4 種類の結果を返すことで、「読めなかった」を「所有していない」と区別する。
  it.each([
    [
      'the matching session',
      '{"version":1,"ownerSessionId":"session-a"}',
      'owned-by-session',
    ],
    [
      'a missing owner file',
      Object.assign(new Error('missing'), { code: 'ENOENT' }),
      'not-owned',
    ],
    [
      'another session',
      '{"version":1,"ownerSessionId":"session-b"}',
      'owned-by-another-session',
    ],
  ] as const)(
    'reports %s as a verifiable ownership result',
    async (_description, ownerMetadata, expected) => {
      if (typeof ownerMetadata === 'string') {
        vi.mocked(fs.readFile).mockResolvedValue(ownerMetadata);
      } else {
        vi.mocked(fs.readFile).mockRejectedValue(ownerMetadata);
      }

      await expect(
        inspectWorktreeOwnership(worktreePath, 'session-a'),
      ).resolves.toBe(expected);
    },
  );

  // 【補足】権限エラー（EACCES）や一時的な I/O エラー（EIO）は「所有なし」ではなく 'unavailable' として扱うこと。誤って所有なしと判断すると、引き継ぎ用の印を捨てて回復できなくなる。
  it.each([
    Object.assign(new Error('access denied'), { code: 'EACCES' }),
    Object.assign(new Error('temporary I/O failure'), { code: 'EIO' }),
  ])('does not treat unreadable owner metadata as not-owned', async (error) => {
    vi.mocked(fs.readFile).mockRejectedValue(error);

    await expect(
      inspectWorktreeOwnership(worktreePath, 'session-a'),
    ).resolves.toBe('unavailable');
  });

  // 【補足】ディレクトリは存在するが worktree と判定できない場合、解放済みではなく 'unavailable' とすること。
  it('does not treat an existing non-worktree directory as released', async () => {
    vi.mocked(resolveGitRepositoryLayout).mockResolvedValue(null);

    await expect(
      releaseWorktreeOwnershipForHandoff(worktreePath, 'session-a'),
    ).resolves.toBe('unavailable');
  });

  // 【補足】前の worktree がユーザーの手で削除済み（stat が ENOENT/ENOTDIR）なら、所有ファイルを読まずに引き継ぎ完了とみなすこと。
  it.each(['ENOENT', 'ENOTDIR'])(
    'treats a manually deleted previous worktree (%s) as an already completed handoff',
    async (code) => {
      vi.mocked(fs.stat).mockRejectedValue(
        Object.assign(new Error('missing'), { code }),
      );

      await expect(
        releaseWorktreeOwnershipForHandoff(worktreePath, 'session-a'),
      ).resolves.toBe('already-released');
      expect(fs.readFile).not.toHaveBeenCalled();
      expect(fs.unlink).not.toHaveBeenCalled();
    },
  );

  // 【補足】引き継ぎ時に所有ファイルを読めなければ（EACCES）'unavailable' とし、削除もしないこと。
  it('fails closed when a handoff cannot read the owner metadata', async () => {
    vi.mocked(fs.readFile).mockRejectedValue(
      Object.assign(new Error('access denied'), { code: 'EACCES' }),
    );

    await expect(
      releaseWorktreeOwnershipForHandoff(worktreePath, 'session-a'),
    ).resolves.toBe('unavailable');
    expect(fs.unlink).not.toHaveBeenCalled();
  });

  // 【補足】引き継ぎ時でも、他セッションの所有記録は削除しないこと。
  it('does not remove an owner record belonging to another session during a handoff', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(
      '{"version":1,"ownerSessionId":"session-b"}',
    );

    await expect(
      releaseWorktreeOwnershipForHandoff(worktreePath, 'session-a'),
    ).resolves.toBe('owned-by-another-session');
    expect(fs.unlink).not.toHaveBeenCalled();
  });

  // 【補足】読んだ後・削除する前に他者がファイルを消した（unlink が ENOENT）場合も、結果的に解放済みとして扱うこと（競合への耐性）。
  it('treats an owner file removed during a handoff as already released', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(
      '{"version":1,"ownerSessionId":"session-a"}',
    );
    vi.mocked(fs.unlink).mockRejectedValue(
      Object.assign(new Error('missing'), { code: 'ENOENT' }),
    );

    await expect(
      releaseWorktreeOwnershipForHandoff(worktreePath, 'session-a'),
    ).resolves.toBe('already-released');
  });
});
