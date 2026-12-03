/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-worktree-restore.ts の restoreWorktreeFromSessionSnapshot()
// （保持数上限などで削除された git worktree を、保存済みスナップショット（tar.gz + メタデータ JSON）から
// 復元し、セッションの「サイドカー」に再び紐付ける処理）のテスト。本物の git リポジトリを一時ディレクトリに作り、
// 1. worktree 作成 → 2. スナップショット化して削除 → 3. 復元、という実際の流れを再現する。
// 主な検証観点:
// - 失敗時の安全性: 他セッションのマーカーやユーザーの後からの変更を壊さない、新規作成したチェックアウトだけを
//   巻き戻す、サイドカーの worktreeRemoved（削除済みフラグ）を失わない、再試行できる状態を残す
// - 内容の正しさ: 未コミット変更・実行ビット・バイナリ・削除済みファイルの再現、ブランチ接続の条件
// - 入力検証: 改ざんされたメタデータ（不正なコミット ID・ブランチ式）の拒否
// - 状態の整合性: アーカイブ済み・active/archived 競合・退役（retirement）フェンス・ランタイム世代の終了
// - シンボリックリンクされた worktrees 親ディレクトリでのロックキー（realpath）の一致
// 呼び出し元の本番コードは serve/server/session-restore.ts（セッション読み込み前の復元）など。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  GitWorktreeService,
  readWorktreeSessionStrict,
  restoreWorktreeContext,
  writeWorktreeSession,
} from '@qwen-code/qwen-code-core';
import {
  makeRetainedSession,
  makeRetentionRepo,
  configureRetention,
  type RetentionTestRuntime,
} from '../../test-utils/worktree-session-retention-fixtures.js';
import {
  GitWorktreeService as GitWorktreeServiceSubpath,
  WorktreeMarkerCommittedError,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import * as snapshotVerification from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import {
  preclassifyWorktreeCleanup,
  executeWorktreeCleanup,
} from './worktree-orphan-cleanup.js';
import {
  restoreWorktreeFromSessionSnapshot,
  WorktreeRestoreUnavailableError,
} from './session-worktree-restore.js';
import { SessionArchiveCoordinator } from './session-archive.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';

// 【補足】排他マーカー（worktree 内の `.qwen-session` ファイル）作成時に注入する障害の設定。
// vi.hoisted() で作った値は、巻き上げられる vi.mock() のファクトリからも参照できる。
// - postCommit: マーカーは書けたが、その後に WorktreeMarkerCommittedError を投げる（コミット後の失敗）
// - otherOwner: 自分より先に別セッションのマーカーを作り、競合（EEXIST）を起こす
const markerFaults = vi.hoisted(() => ({
  postCommit: false,
  otherOwner: undefined as string | undefined,
}));

// 【補足】gitWorktreeService の本物（importOriginal）を残しつつ、createWorktreeSessionMarkerExclusive だけを
// 上の markerFaults に従って障害を注入するラッパーに差し替える部分モック。
vi.mock(
  '@qwen-code/qwen-code-core/services/gitWorktreeService.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/gitWorktreeService.js')
      >();
    return {
      ...actual,
      createWorktreeSessionMarkerExclusive: vi.fn(
        async (worktreePath: string, sessionId: string) => {
          if (
            markerFaults.otherOwner !== undefined &&
            markerFaults.otherOwner !== sessionId
          ) {
            await actual.createWorktreeSessionMarkerExclusive(
              worktreePath,
              markerFaults.otherOwner,
            );
          }
          await actual.createWorktreeSessionMarkerExclusive(
            worktreePath,
            sessionId,
          );
          if (markerFaults.postCommit) {
            throw new actual.WorktreeMarkerCommittedError(sessionId);
          }
        },
      ),
    };
  },
);

// 【補足】サイドカー書き込み（writeWorktreeSession）を差し替えるためのモック。既定では本物を呼び、
// 個別テストで mockImplementationOnce により「書き込み失敗」を 1 回だけ注入する。
// realWrite はモックファクトリ内で取得した本物の関数を保持し、beforeEach で既定実装に戻すのに使う。
const coreMocks = vi.hoisted(() => ({
  realWrite: undefined as
    | undefined
    | typeof import('@qwen-code/qwen-code-core').writeWorktreeSession,
  write: vi.fn(),
}));

vi.mock(
  '@qwen-code/qwen-code-core/services/worktreeSessionService.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/worktreeSessionService.js')
      >();
    coreMocks.realWrite = actual.writeWorktreeSession;
    coreMocks.write.mockImplementation(actual.writeWorktreeSession);
    return { ...actual, writeWorktreeSession: coreMocks.write };
  },
);

let root: string;

// 【補足】各テストの前に一時ディレクトリを作り、障害注入の設定とサイドカー書き込みモックを初期状態に戻す。
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-worktree-restore-'));
  markerFaults.postCommit = false;
  markerFaults.otherOwner = undefined;
  coreMocks.write.mockImplementation(coreMocks.realWrite!);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

// 【補足】テスト用リポジトリで git コマンドを実行するヘルパー。グローバル／システムの git 設定を
// /dev/null にして、開発者環境の設定（フックや署名など）がテスト結果に影響しないようにしている。
function git(
  target: RetentionTestRuntime,
  cwd: string,
  ...args: string[]
): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'],
      HOME: target.home,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
  }).trim();
}

// 【補足】テストの前提状態「worktree はスナップショット化されて削除済み」を作るヘルパー。
// 本番の孤児クリーンアップ（preclassify → execute、requireSnapshot: true）でスナップショットを取って削除し、
// サイドカーに worktreeRemoved: { archiveKey } を書き込む（保持数上限による退避と同じ状態）。
// 戻り値にはスナップショットのファイル名（archiveKey）を加えて返す。
// `Awaited<ReturnType<typeof f>>` は「非同期関数 f が最終的に返す値の型」を取り出すユーティリティ型。
async function snapshotAndRemove(
  target: RetentionTestRuntime,
  output: Awaited<ReturnType<typeof makeRetainedSession>>,
) {
  const plan = await preclassifyWorktreeCleanup(
    target.service,
    output.id,
    target.repo,
  );
  if (!plan) throw new Error('Fixture does not have an owned sidecar');
  const result = await executeWorktreeCleanup(plan, { requireSnapshot: true });
  if (!result.removed || !result.snapshot) {
    throw new Error('Fixture snapshot removal was not completed');
  }
  const archiveKey = path.basename(result.snapshot.snapshotPath);
  await writeWorktreeSession(output.sidecarPath, {
    ...output.sidecar,
    worktreeRemoved: { archiveKey },
  });
  expect(fs.existsSync(output.worktreePath)).toBe(false);
  return { ...output, archiveKey };
}

// 【補足】復元処理を呼ぶヘルパー。ランタイムのストレージ設定を非同期コンテキストに載せて実行し、
// 毎回新しい SessionArchiveCoordinator（アーカイブ排他ロック）を使う。
// explicitWorkspaceCwd: 非プライマリのランタイムで復元を許可するための「明示的な所有者指定」フラグ。
// assertRuntimeGenerationOpen: ランタイム世代が閉じていたら例外を投げるコールバック（テストで障害注入に使う）。
async function restore(
  target: RetentionTestRuntime,
  sessionId: string,
  explicitWorkspaceCwd = true,
  assertRuntimeGenerationOpen?: () => void,
) {
  return runWithWorkspaceRuntimeStorage(target.runtime, () =>
    restoreWorktreeFromSessionSnapshot({
      runtime: target.runtime,
      sessionId,
      archiveCoordinator: new SessionArchiveCoordinator(),
      explicitWorkspaceCwd,
      assertRuntimeGenerationOpen,
    }),
  );
}

describe('session worktree snapshot restore', () => {
  // 【補足】本物の git 操作と tar の展開を伴い時間がかかるため、タイムアウトを 30 秒に延ばしている。
  vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

  // 【補足】マーカー作成が「書き込み後」に失敗した場合（WorktreeMarkerCommittedError）、所有権は確立済み
  // なのでチェックアウトを巻き戻さず残し、サイドカーの worktreeRemoved も維持すること。
  // 再試行では既存のチェックアウトを検証して再利用し（reconstructed=false）、紐付けを完了させること。
  it('preserves a committed marker and completes it on retry', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, {
        slug: 'committed-marker',
        dirty: true,
      }),
    );
    markerFaults.postCommit = true;

    await expect(restore(target, state.id)).rejects.toBeInstanceOf(
      WorktreeMarkerCommittedError,
    );
    expect(fs.existsSync(state.worktreePath)).toBe(true);
    expect(
      fs.readFileSync(path.join(state.worktreePath, '.qwen-session'), 'utf8'),
    ).toBe(state.id);
    expect(
      fs.readFileSync(path.join(state.worktreePath, 'tracked.txt'), 'utf8'),
    ).toBe('dirty-committed-marker\n');
    const preserved = await readWorktreeSessionStrict(state.sidecarPath);
    expect(preserved.state).toBe('valid');
    if (preserved.state === 'valid') {
      expect(preserved.session.worktreeRemoved).toEqual({
        archiveKey: state.archiveKey,
      });
    }

    const retried = await restore(target, state.id);
    expect(retried.reconstructed).toBe(false);
    expect(
      fs.readFileSync(path.join(state.worktreePath, '.qwen-session'), 'utf8'),
    ).toBe(state.id);
    const completed = await readWorktreeSessionStrict(state.sidecarPath);
    expect(completed.state).toBe('valid');
    if (completed.state === 'valid') {
      expect(completed.session.worktreeRemoved).toBeUndefined();
    }
  });

  // 【補足】サイドカーの worktreeRemoved（＝スナップショットから復元できるという情報）を消す直前に、
  // マーカーの所有権を再確認すること。2 回目の内容検証の直後にマーカーを移動（別プロセスが奪った状況を模擬）し、
  // 復元が 'exclusive session marker' エラーで止まり、チェックアウト・スナップショット・サイドカーが
  // すべてそのまま残ることを確認する。
  // verifyRestoredWorktreeSnapshot は本物を呼びつつ回数を数えるスパイに差し替えている。
  it('rechecks marker ownership before discarding the recovery binding', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, {
        slug: 'marker-after-verification',
        dirty: true,
      }),
    );
    const archivePath = path.join(
      path.dirname(state.sidecarPath),
      state.archiveKey,
    );
    const archiveBytes = fs.readFileSync(archivePath);
    const verify = snapshotVerification.verifyRestoredWorktreeSnapshot;
    let comparisons = 0;
    vi.spyOn(
      snapshotVerification,
      'verifyRestoredWorktreeSnapshot',
    ).mockImplementation(async (options) => {
      const matches = await verify(options);
      comparisons += 1;
      if (comparisons === 2) {
        expect(matches).toBe(true);
        fs.renameSync(
          path.join(state.worktreePath, '.qwen-session'),
          path.join(root, `moved-marker-${state.id}`),
        );
      }
      return matches;
    });

    await expect(restore(target, state.id)).rejects.toMatchObject({
      name: 'WorktreeRestoreUnavailableError',
      message: expect.stringContaining('exclusive session marker'),
    });
    expect(comparisons).toBe(2);
    expect(fs.existsSync(state.worktreePath)).toBe(true);
    expect(fs.existsSync(path.join(state.worktreePath, '.qwen-session'))).toBe(
      false,
    );
    expect(
      fs.readFileSync(path.join(root, `moved-marker-${state.id}`), 'utf8'),
    ).toBe(state.id);
    expect(fs.readFileSync(archivePath)).toEqual(archiveBytes);
    const preserved = await readWorktreeSessionStrict(state.sidecarPath);
    expect(preserved.state).toBe('valid');
    if (preserved.state === 'valid') {
      expect(preserved.session.worktreeRemoved).toEqual({
        archiveKey: state.archiveKey,
      });
    }
  });

  // 【補足】復元中に別セッション（foreign）が同じディレクトリにマーカーを先に作った場合、マーカー作成は
  // EEXIST で失敗するが、他者の所有物となったチェックアウトとそのマーカーを削除しないこと。
  // 再試行も WorktreeRestoreUnavailableError で拒否され、サイドカーは削除済み状態のまま残る。
  it('preserves a concurrent foreign marker and its checkout', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, {
        slug: 'concurrent-marker',
        dirty: true,
      }),
    );
    const foreign = '22222222-2222-4222-8222-222222222222';
    markerFaults.otherOwner = foreign;

    await expect(restore(target, state.id)).rejects.toMatchObject({
      code: 'EEXIST',
    });
    expect(fs.existsSync(state.worktreePath)).toBe(true);
    expect(
      fs.readFileSync(path.join(state.worktreePath, '.qwen-session'), 'utf8'),
    ).toBe(foreign);
    await expect(restore(target, state.id)).rejects.toBeInstanceOf(
      WorktreeRestoreUnavailableError,
    );
    expect(
      fs.readFileSync(path.join(state.worktreePath, '.qwen-session'), 'utf8'),
    ).toBe(foreign);
    const preserved = await readWorktreeSessionStrict(state.sidecarPath);
    expect(preserved.state).toBe('valid');
    if (preserved.state === 'valid') {
      expect(preserved.session.worktreeRemoved).toEqual({
        archiveKey: state.archiveKey,
      });
    }
  });

  // 【補足】別セッションのサイドカーが同じ worktree パスを所有していると記録している場合は復元を拒否すること。
  // ただしその記録に supersededBy（このセッションに置き換えられた、という「墓標（tombstone）」。
  // worktree リセットで所有権を移した際に残る）が付いていれば、競合とみなさず復元できること。
  it('refuses a second owner but accepts a direct reset tombstone', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, {
        slug: 'owner-conflict',
        dirty: true,
      }),
    );
    const other = await makeRetainedSession(target, {
      slug: 'other-owner-tombstone',
    });
    const otherRecord = {
      ...other.sidecar,
      worktreePath: state.worktreePath,
      slug: state.sidecar.slug,
    };
    await writeWorktreeSession(other.sidecarPath, otherRecord);

    await expect(restore(target, state.id)).rejects.toBeInstanceOf(
      WorktreeRestoreUnavailableError,
    );
    expect(fs.existsSync(state.worktreePath)).toBe(false);
    const preserved = await readWorktreeSessionStrict(state.sidecarPath);
    expect(preserved.state).toBe('valid');
    if (preserved.state === 'valid') {
      expect(preserved.session.worktreeRemoved).toEqual({
        archiveKey: state.archiveKey,
      });
    }

    await writeWorktreeSession(other.sidecarPath, {
      ...otherRecord,
      supersededBy: state.id,
    });
    const restored = await restore(target, state.id);
    expect(restored.reconstructed).toBe(true);
    expect(
      fs.readFileSync(path.join(state.worktreePath, '.qwen-session'), 'utf8'),
    ).toBe(state.id);
  });

  // 【補足】セッションがアーカイブ済み（記録一式が archive ディレクトリにある）なら、先にアーカイブ解除するよう
  // 求めて復元を拒否し、ファイルを一切動かさないこと。記録を active に戻せば復元できることも確認する。
  it('defers archived restoration until the records are active again', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, {
        slug: 'archived-restore',
        dirty: true,
      }),
    );
    const snapshotPath = path.join(
      path.dirname(state.sidecarPath),
      state.archiveKey,
    );
    const moved = [
      state.transcriptPath,
      state.sidecarPath,
      snapshotPath,
      snapshotPath.replace(/\.tar\.gz$/, '.json'),
    ];
    const archiveDirectory = path.dirname(
      target.service.getWorktreeSessionPathForArchiveState(
        state.id,
        'archived',
      ),
    );
    fs.mkdirSync(archiveDirectory, { recursive: true });
    for (const file of moved) {
      fs.renameSync(file, path.join(archiveDirectory, path.basename(file)));
    }

    await expect(restore(target, state.id)).rejects.toMatchObject({
      name: 'WorktreeRestoreUnavailableError',
      message: 'Unarchive this session before restoring its worktree',
    });
    expect(fs.existsSync(state.worktreePath)).toBe(false);
    const archivedPath = path.join(
      archiveDirectory,
      path.basename(state.sidecarPath),
    );
    const archived = await readWorktreeSessionStrict(archivedPath);
    expect(archived.state).toBe('valid');
    if (archived.state === 'valid') {
      expect(archived.session.worktreeRemoved).toEqual({
        archiveKey: state.archiveKey,
      });
    }
    for (const file of moved) {
      expect(
        fs.existsSync(path.join(archiveDirectory, path.basename(file))),
      ).toBe(true);
    }

    for (const file of moved) {
      fs.renameSync(path.join(archiveDirectory, path.basename(file)), file);
    }
    const restored = await restore(target, state.id);
    expect(restored.reconstructed).toBe(true);
  });

  // 【補足】正常系（detached HEAD）: 復元後の HEAD、未コミットの変更内容、実行ビット（0o755、Windows 以外）、
  // 未追跡のバイナリファイル、削除済みファイルが元どおり再現され、マーカーとサイドカー
  // （worktreeRemoved が消え、ブランチは空）が更新されていること。
  it('reconstructs a detached checkout and verifies content, marker, and binding', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, {
        slug: 'detached',
        dirty: true,
      }),
    );
    const result = await restore(target, state.id);
    expect(result.reconstructed).toBe(true);
    expect(result.branch).toBe('');
    expect(git(target, state.worktreePath, 'rev-parse', 'HEAD')).toBe(
      target.head,
    );
    expect(
      fs.readFileSync(path.join(state.worktreePath, 'tracked.txt'), 'utf8'),
    ).toBe('dirty-detached\n');
    if (process.platform !== 'win32') {
      expect(
        fs.statSync(path.join(state.worktreePath, 'tracked.txt')).mode & 0o777,
      ).toBe(0o755);
    }
    expect(
      fs.readFileSync(path.join(state.worktreePath, 'untracked.bin')),
    ).toEqual(Buffer.from([0, 1, 2, 255]));
    expect(fs.existsSync(path.join(state.worktreePath, 'delete-me.txt'))).toBe(
      false,
    );
    expect(
      fs.readFileSync(path.join(state.worktreePath, '.qwen-session'), 'utf8'),
    ).toBe(state.id);
    const binding = await readWorktreeSessionStrict(state.sidecarPath);
    expect(binding.state).toBe('valid');
    if (binding.state === 'valid') {
      expect(binding.session.worktreeRemoved).toBeUndefined();
      expect(binding.session.worktreeBranch).toBe('');
    }
  });

  // 【補足】スナップショット時にブランチ上にあった場合、そのブランチがまだ同じコミットを指していれば
  // 復元した worktree をそのブランチに接続（checkout）すること。
  it('attaches a named ref only while it still resolves to the captured head', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, {
        slug: 'named',
        branch: 'feature-snapshot',
        dirty: true,
      }),
    );
    const result = await restore(target, state.id);
    expect(result.branch).toBe('feature-snapshot');
    expect(git(target, state.worktreePath, 'branch', '--show-current')).toBe(
      'feature-snapshot',
    );
    expect(git(target, target.repo, 'rev-parse', 'feature-snapshot')).toBe(
      target.head,
    );
  });

  // 【補足】メタデータの branch が `feature^0` のような「リビジョン式」に改ざんされていた場合、
  // git check-ref-format で弾き、git checkout には一切渡さずに detached で復元すること
  // （コマンドへの任意の式の受け渡しを防ぐ入力検証）。
  it('rejects a revision-expression branch from snapshot metadata before any branch checkout attempt', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, {
        slug: 'invalid-branch-meta',
        branch: 'feature-invalid-meta',
        dirty: true,
      }),
    );
    // A tampered metadata "branch" that check-ref-format rejects but
    // rev-parse would still resolve to the captured head commit.
    // 改ざんされたメタデータの "branch"。check-ref-format は拒否するが、rev-parse なら取得時の
    // HEAD コミットに解決できてしまう値。
    const metaPath = path.join(
      path.dirname(state.sidecarPath),
      `${state.archiveKey.slice(0, -'.tar.gz'.length)}.json`,
    );
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
      branch: string;
    };
    fs.writeFileSync(
      metaPath,
      JSON.stringify({ ...meta, branch: `${meta.branch}^0` }),
    );

    const checkoutSpy = vi.spyOn(
      GitWorktreeServiceSubpath.prototype,
      'checkoutBranchInCheckout',
    );
    try {
      const result = await restore(target, state.id);
      expect(result.branch).toBe('');
      // The invalid ref must be refused by the pre-filter, never handed to
      // git checkout even though it would resolve to the captured commit.
      // 不正な ref は事前フィルターで拒否されなければならず、取得時のコミットに解決できるとしても
      // git checkout に渡してはならない。
      expect(checkoutSpy).not.toHaveBeenCalled();
      expect(git(target, state.worktreePath, 'branch', '--show-current')).toBe(
        '',
      );
      expect(git(target, state.worktreePath, 'rev-parse', 'HEAD')).toBe(
        target.head,
      );
    } finally {
      checkoutSpy.mockRestore();
    }
  });

  // 【補足】スナップショット後にブランチが先へ進んでいた場合は、ブランチに接続せず取得時のコミットで detached
  // として復元し、進んだブランチ自体は書き換えないこと（ユーザーの新しいコミットを失わせない）。
  it('restores detached when the named ref has moved, leaving that ref untouched', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, {
        slug: 'moved-ref',
        branch: 'feature-forward',
        dirty: true,
      }),
    );
    git(target, target.repo, 'checkout', 'feature-forward');
    fs.writeFileSync(path.join(target.repo, 'ahead.txt'), 'not in snapshot\n');
    git(target, target.repo, 'add', 'ahead.txt');
    git(target, target.repo, 'commit', '-qm', 'advance ref', '--no-verify');
    const advanced = git(target, target.repo, 'rev-parse', 'feature-forward');
    expect(advanced).not.toBe(target.head);

    const result = await restore(target, state.id);
    expect(result.branch).toBe('');
    expect(git(target, state.worktreePath, 'rev-parse', 'HEAD')).toBe(
      target.head,
    );
    expect(git(target, target.repo, 'rev-parse', 'feature-forward')).toBe(
      advanced,
    );
    expect(git(target, state.worktreePath, 'branch', '--show-current')).toBe(
      '',
    );
  });

  // 【補足】メタデータのコミット ID が完全な 40 桁 16 進数でない（'HEAD'、39 桁、16 進以外）場合は
  // 'invalid commit ids' で拒否し、チェックアウトを作らずサイドカーも変えないこと。形式は正しいが
  // リポジトリに存在しないコミット（0 が 40 個）は別のエラーで拒否されること。元に戻せば復元できること。
  // `rejects.not.toThrow('...')` は「reject はするが、そのメッセージではない」ことの確認。
  it('refuses malformed or unavailable full commits before creating a checkout', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, {
        slug: 'missing-commit',
        dirty: true,
      }),
    );
    const metaPath = path.join(
      path.dirname(state.sidecarPath),
      state.archiveKey.replace(/\.tar\.gz$/, '.json'),
    );
    const originalHeader = fs.readFileSync(metaPath, 'utf8');
    const parsed = JSON.parse(originalHeader) as Record<string, unknown>;
    const originalHead = parsed['headCommit'];
    if (typeof originalHead !== 'string') {
      throw new Error('Fixture does not contain a full head commit');
    }
    const invalidIds = [
      { field: 'headCommit', value: 'HEAD' },
      { field: 'headCommit', value: originalHead.slice(0, 39) },
      { field: 'headCommit', value: 'g'.repeat(40) },
      { field: 'baseCommit', value: 'HEAD' },
    ] as const;
    for (const { field, value } of invalidIds) {
      fs.writeFileSync(metaPath, JSON.stringify({ ...parsed, [field]: value }));
      await expect(restore(target, state.id)).rejects.toThrow(
        'invalid commit ids',
      );
      expect(fs.existsSync(state.worktreePath)).toBe(false);
      const unchanged = await readWorktreeSessionStrict(state.sidecarPath);
      expect(unchanged.state).toBe('valid');
      if (unchanged.state === 'valid') {
        expect(unchanged.session.worktreeRemoved).toEqual({
          archiveKey: state.archiveKey,
        });
      }
    }

    fs.writeFileSync(
      metaPath,
      JSON.stringify({ ...parsed, headCommit: '0'.repeat(40) }),
    );
    await expect(restore(target, state.id)).rejects.not.toThrow(
      'invalid commit ids',
    );
    expect(fs.existsSync(state.worktreePath)).toBe(false);

    fs.writeFileSync(metaPath, originalHeader);
    expect((await restore(target, state.id)).reconstructed).toBe(true);
    expect(
      fs.readFileSync(path.join(state.worktreePath, 'tracked.txt'), 'utf8'),
    ).toBe('dirty-missing-commit\n');
  });

  // 【補足】スナップショットの tar.gz が壊れていて展開に失敗した場合、自分が新規作成したチェックアウトを
  // 片付けること。2 回目も同じ展開エラーに到達し（前回の残骸に阻まれない）、アーカイブを修復すれば
  // 復元が成功すること。
  it('cleans its newly created target after an extraction failure and permits a later repair and retry', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, {
        slug: 'bad-archive-retry',
        dirty: true,
      }),
    );
    const archive = path.join(
      path.dirname(state.sidecarPath),
      state.archiveKey,
    );
    const originalBytes = fs.readFileSync(archive);
    fs.writeFileSync(archive, Buffer.from('not a gzip archive'));

    await expect(restore(target, state.id)).rejects.toMatchObject({
      code: 'TAR_BAD_ARCHIVE',
    });
    expect(fs.existsSync(state.worktreePath)).toBe(false);
    expect(fs.existsSync(path.join(state.worktreePath, '.qwen-session'))).toBe(
      false,
    );

    // A second failure must reach the archive again, not be blocked by an
    // abandoned marker-less checkout from the first attempt.
    // 2 回目の失敗も再びアーカイブの読み込みまで到達しなければならず、1 回目の試行で放置された
    // マーカー無しのチェックアウトに阻まれてはならない。
    await expect(restore(target, state.id)).rejects.toMatchObject({
      code: 'TAR_BAD_ARCHIVE',
    });
    expect(fs.existsSync(state.worktreePath)).toBe(false);

    fs.writeFileSync(archive, originalBytes);
    expect(fs.readFileSync(archive)).toEqual(originalBytes);
    const result = await restore(target, state.id);
    expect(result.reconstructed).toBe(true);
    expect(result.branch).toBe('');
    expect(
      fs.readFileSync(path.join(state.worktreePath, 'tracked.txt'), 'utf8'),
    ).toBe('dirty-bad-archive-retry\n');
    expect(
      fs.readFileSync(path.join(state.worktreePath, '.qwen-session'), 'utf8'),
    ).toBe(state.id);
    const binding = await readWorktreeSessionStrict(state.sidecarPath);
    expect(binding.state).toBe('valid');
    if (binding.state === 'valid') {
      expect(binding.session.worktreeRemoved).toBeUndefined();
    }
  });

  // 【補足】内容展開とマーカー作成までは成功したが、最後のサイドカー書き込みだけ失敗した「部分的な復元」を、
  // 再試行時に作り直さず（createUserWorktree は 1 回だけ、reconstructed=false）検証して完了できること。
  it('could finalise a fully matching partial restore without reconstructing it again', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, { slug: 'bind-only', dirty: true }),
    );
    const create = vi.spyOn(GitWorktreeService.prototype, 'createUserWorktree');
    coreMocks.write.mockClear();
    coreMocks.write.mockImplementationOnce(async () => {
      throw new Error('injected binding write failure');
    });
    await expect(restore(target, state.id)).rejects.toThrow(
      'injected binding write failure',
    );
    expect(coreMocks.write).toHaveBeenCalledTimes(1);
    expect(
      fs.readFileSync(path.join(state.worktreePath, '.qwen-session'), 'utf8'),
    ).toBe(state.id);

    const result = await restore(target, state.id);
    expect(result.reconstructed).toBe(false);
    expect(create).toHaveBeenCalledTimes(1);
    const binding = await readWorktreeSessionStrict(state.sidecarPath);
    expect(binding.state).toBe('valid');
    if (binding.state === 'valid') {
      expect(binding.session.worktreeRemoved).toBeUndefined();
    }
  });

  // 【補足】部分的な復元の後、ユーザーがファイルを変更していた場合、再試行は「スナップショットと一致しない」
  // として拒否し、ユーザーの変更を上書きせず、サイドカーの worktreeRemoved も維持すること。
  it('preserves late changes and the removed flag when binding verification fails', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, { slug: 'late-change', dirty: true }),
    );
    coreMocks.write.mockClear();
    coreMocks.write.mockImplementationOnce(async () => {
      throw new Error('injected binding write failure');
    });
    await expect(restore(target, state.id)).rejects.toThrow();
    expect(coreMocks.write).toHaveBeenCalledTimes(1);
    const changed = path.join(state.worktreePath, 'tracked.txt');
    fs.writeFileSync(changed, 'human-late-change\n');

    await expect(restore(target, state.id)).rejects.toThrow(
      'does not match the selected snapshot',
    );
    expect(fs.readFileSync(changed, 'utf8')).toBe('human-late-change\n');
    const preserved = await readWorktreeSessionStrict(state.sidecarPath);
    expect(preserved.state).toBe('valid');
    if (preserved.state === 'valid') {
      expect(preserved.session.worktreeRemoved).toEqual({
        archiveKey: state.archiveKey,
      });
    }
  });

  // 【補足】復元中にランタイム世代が閉じた（ワークスペースの再起動・削除など）場合、自分が新規作成した
  // マーカー無しのチェックアウトだけを破棄し、サイドカーは削除済み状態のまま残すこと。再試行は成功する。
  // assertion は 1 回目だけ例外を投げ、以降は何もしないモック。
  it('discards only its new markerless checkout after generation closes', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, {
        slug: 'generation-close',
        dirty: true,
      }),
    );
    const assertion = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('runtime generation closed');
      })
      .mockImplementation(() => {});

    await expect(restore(target, state.id, true, assertion)).rejects.toThrow(
      'runtime generation closed',
    );
    expect(fs.existsSync(state.worktreePath)).toBe(false);
    expect(fs.existsSync(path.join(state.worktreePath, '.qwen-session'))).toBe(
      false,
    );
    const preserved = await readWorktreeSessionStrict(state.sidecarPath);
    expect(preserved.state).toBe('valid');
    if (preserved.state === 'valid') {
      expect(preserved.session.worktreeRemoved).toEqual({
        archiveKey: state.archiveKey,
      });
    }

    const retried = await restore(target, state.id, true, assertion);
    expect(retried.reconstructed).toBe(true);
    // The closed attempt calls once. The successful retry checks snapshot
    // creation and both comparisons, then again before binding.
    // 閉じられた試行で 1 回呼ばれる。成功した再試行では、スナップショット（マーカー）作成時と 2 回の比較、
    // そして紐付けの前にもう一度確認する。
    // 【補足】session-worktree-restore.ts では、マーカー作成前・2 回目の検証前・サイドカー書き込み前の
    // 3 箇所で呼ばれるため、再試行分 3 回＋最初の 1 回＝計 4 回となる。
    expect(assertion).toHaveBeenCalledTimes(4);
    expect(git(target, state.worktreePath, 'rev-parse', 'HEAD')).toBe(
      target.head,
    );
    expect(
      fs.readFileSync(path.join(state.worktreePath, 'tracked.txt'), 'utf8'),
    ).toBe('dirty-generation-close\n');
    expect(
      fs.readFileSync(path.join(state.worktreePath, '.qwen-session'), 'utf8'),
    ).toBe(state.id);
  });

  // 【補足】非プライマリ（secondary）ランタイムでは、呼び出し元が明示的に所有ワークスペースを指定しない限り
  // （explicitWorkspaceCwd=false）復元を拒否し、ディレクトリ内容もサイドカーも一切変えないこと。
  it('requires explicit owner evidence for a secondary restore', async () => {
    const target = makeRetentionRepo(root, 'secondary');
    configureRetention(target, 0);
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, { slug: 'missing-owner', dirty: true }),
    );
    const before = fs.readdirSync(path.dirname(state.sidecarPath)).sort();

    await expect(restore(target, state.id, false)).rejects.toBeInstanceOf(
      WorktreeRestoreUnavailableError,
    );

    expect(fs.readdirSync(path.dirname(state.sidecarPath)).sort()).toEqual(
      before,
    );
    expect(fs.existsSync(state.worktreePath)).toBe(false);
    await expect(readWorktreeSessionStrict(state.sidecarPath)).resolves.toEqual(
      {
        state: 'valid',
        session: {
          ...state.sidecar,
          worktreeRemoved: { archiveKey: state.archiveKey },
        },
      },
    );
  });

  // 【補足】`.qwen/worktrees` 親ディレクトリがシンボリックリンクの場合でも復元でき、後続のセッション読み込みへ
  // 引き渡す（handoff）ロックキーが realpath（実体パス）になっていること。キーがずれると
  // worktree 所有権ロック（worktree-ownership-op.ts）による排他が効かなくなる。
  // finally で release() を呼び、引き渡されたロックを必ず解放する。
  it('restores consistently and hands off a matching lock key through a symlinked worktrees parent', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const externalWorktrees = path.join(root, 'real-worktrees-dir');
    fs.mkdirSync(externalWorktrees, { recursive: true });
    fs.mkdirSync(path.join(target.repo, '.qwen'), { recursive: true });
    fs.symlinkSync(
      externalWorktrees,
      path.join(target.repo, '.qwen', 'worktrees'),
      'dir',
    );
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, {
        slug: 'symlink-parent-restore',
        dirty: true,
      }),
    );

    let handedOff: { worktreeKey: string; release: () => void } | undefined;
    try {
      const restored = await restoreWorktreeFromSessionSnapshot({
        runtime: target.runtime,
        sessionId: state.id,
        archiveCoordinator: new SessionArchiveCoordinator(),
        handoffWorktreeOwnership: (handoff) => {
          handedOff = handoff;
        },
      });
      expect(restored.reconstructed).toBe(true);
      expect(handedOff?.worktreeKey).toBe(fs.realpathSync(state.worktreePath));
      expect(
        fs.readFileSync(path.join(state.worktreePath, 'tracked.txt'), 'utf8'),
      ).toBe('dirty-symlink-parent-restore\n');
    } finally {
      handedOff?.release();
    }
  });

  // 【補足】本番の POST /session と同様にサイドカーへ realpath を記録した場合でも、シンボリックリンクされた
  // 親ディレクトリ越しに復元でき、その後のセッション再開（restoreWorktreeContext）が
  // サイドカーを「改ざん」とみなして消さないこと。
  it('restores a retained checkout through a symlinked worktrees parent when the sidecar recorded the realpath', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const externalWorktrees = path.join(root, 'real-worktrees-prod-shape');
    fs.mkdirSync(externalWorktrees, { recursive: true });
    fs.mkdirSync(path.join(target.repo, '.qwen'), { recursive: true });
    fs.symlinkSync(
      externalWorktrees,
      path.join(target.repo, '.qwen', 'worktrees'),
      'dir',
    );
    const created = await makeRetainedSession(target, {
      slug: 'symlink-realpath-sidecar',
      dirty: true,
    });
    // Mirror production POST /session which stores fs.realpathSync(worktree.path).
    // fs.realpathSync(worktree.path) を保存する本番の POST /session と同じ形にする。
    const realWorktreePath = fs.realpathSync(created.worktreePath);
    await writeWorktreeSession(created.sidecarPath, {
      ...created.sidecar,
      worktreePath: realWorktreePath,
    });
    const state = await snapshotAndRemove(target, {
      ...created,
      worktreePath: realWorktreePath,
      sidecar: { ...created.sidecar, worktreePath: realWorktreePath },
    });

    let handedOff: { worktreeKey: string; release: () => void } | undefined;
    try {
      const restored = await restoreWorktreeFromSessionSnapshot({
        runtime: target.runtime,
        sessionId: state.id,
        archiveCoordinator: new SessionArchiveCoordinator(),
        handoffWorktreeOwnership: (handoff) => {
          handedOff = handoff;
        },
      });
      expect(restored.reconstructed).toBe(true);
      expect(handedOff?.worktreeKey).toBe(realWorktreePath);
      expect(
        fs.readFileSync(path.join(realWorktreePath, 'tracked.txt'), 'utf8'),
      ).toBe('dirty-symlink-realpath-sidecar\n');
      // Verify the follow-up loadSession -> restoreWorktreeContext check
      // accepts the realpath sidecar instead of clearing it as tampered.
      // 後続の loadSession → restoreWorktreeContext の確認が、realpath のサイドカーを改ざんとして
      // 消去せず受け入れることを検証する。
      const resumeWarnings: unknown[] = [];
      const resumedContext = await restoreWorktreeContext(
        state.sidecarPath,
        (warning) => resumeWarnings.push(warning),
        state.id,
      );
      expect(resumeWarnings).toEqual([]);
      expect(resumedContext.session?.worktreePath).toBe(realWorktreePath);
      await expect(
        readWorktreeSessionStrict(state.sidecarPath),
      ).resolves.toMatchObject({ state: 'valid' });
    } finally {
      handedOff?.release();
    }
  });

  // 【補足】アーカイブ解除の途中でクラッシュし、スナップショットの組（tar.gz と .json）が archived/ と active/ の
  // 両方にハードリンクされたまま残った状態を、復元の前に修復（archived 側を消し nlink=1 に戻す）すること。
  it('heals an interrupted unarchive snapshot move before restoring', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, {
        slug: 'interrupted-unarchive-restore',
        dirty: true,
      }),
    );
    const activeDir = path.dirname(state.sidecarPath);
    const archivedDir = path.dirname(
      target.service.getWorktreeSessionPathForArchiveState(
        state.id,
        'archived',
      ),
    );
    fs.mkdirSync(archivedDir, { recursive: true });
    const metaName = `${state.archiveKey.slice(0, -'.tar.gz'.length)}.json`;
    // Simulate crash during unarchive Phase 1/2: sidecar is already active,
    // snapshot pair is hardlinked across archived/ and active/ (nlink === 2).
    // アーカイブ解除のフェーズ 1/2 の途中でのクラッシュを模擬する: サイドカーは既に active にあり、
    // スナップショットの組は archived/ と active/ にまたがってハードリンクされている（nlink === 2）。
    fs.linkSync(
      path.join(activeDir, state.archiveKey),
      path.join(archivedDir, state.archiveKey),
    );
    fs.linkSync(
      path.join(activeDir, metaName),
      path.join(archivedDir, metaName),
    );

    const restored = await restore(target, state.id, true);
    expect(restored.reconstructed).toBe(true);
    expect(
      fs.readFileSync(path.join(state.worktreePath, 'tracked.txt'), 'utf8'),
    ).toBe('dirty-interrupted-unarchive-restore\n');
    expect(fs.existsSync(path.join(archivedDir, state.archiveKey))).toBe(false);
    expect(fs.existsSync(path.join(archivedDir, metaName))).toBe(false);
    expect(
      fs.lstatSync(path.join(activeDir, state.archiveKey), { bigint: true })
        .nlink,
    ).toBe(1n);
  });

  // 【補足】シンボリックリンクされた親ディレクトリの下でも、マーカー作成前に失敗した場合は新規作成した
  // チェックアウトを巻き戻し、アーカイブ修復後の再試行が成功すること（パスの正規化がずれると削除対象を
  // 特定できず、残骸が再試行を妨げてしまう）。
  it('cleans up a newly created checkout under a symlinked worktrees parent when restore fails before marker creation', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const externalWorktrees = path.join(root, 'real-worktrees-rollback');
    fs.mkdirSync(externalWorktrees, { recursive: true });
    fs.mkdirSync(path.join(target.repo, '.qwen'), { recursive: true });
    fs.symlinkSync(
      externalWorktrees,
      path.join(target.repo, '.qwen', 'worktrees'),
      'dir',
    );
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, {
        slug: 'symlink-rollback-retry',
        dirty: true,
      }),
    );
    const snapshotPath = path.join(
      path.dirname(state.sidecarPath),
      state.archiveKey,
    );
    const originalArchive = fs.readFileSync(snapshotPath);
    fs.writeFileSync(snapshotPath, Buffer.from('corrupt-tar-bytes'));

    await expect(restore(target, state.id, true)).rejects.toThrow();
    // Rollback must remove the half-created checkout so a subsequent retry succeeds.
    // 後続の再試行が成功するよう、巻き戻しで作りかけのチェックアウトを削除しなければならない。
    expect(fs.existsSync(state.worktreePath)).toBe(false);

    fs.writeFileSync(snapshotPath, originalArchive);
    const recovered = await restore(target, state.id, true);
    expect(recovered.reconstructed).toBe(true);
    expect(
      fs.readFileSync(path.join(state.worktreePath, 'tracked.txt'), 'utf8'),
    ).toBe('dirty-symlink-rollback-retry\n');
  });

  // 【補足】スナップショットの HEAD コミットがリポジトリに存在しない場合は WorktreeRestoreUnavailableError
  // （error-response.ts の sendBridgeError() が 409 Conflict に変換する）で拒否し、チェックアウトを作らないこと。
  it('returns WorktreeRestoreUnavailableError when the snapshot base commit is missing from the repository', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, {
        slug: 'missing-commit-409',
        dirty: true,
      }),
    );
    const metaPath = path.join(
      path.dirname(state.sidecarPath),
      state.archiveKey.replace(/\.tar\.gz$/, '.json'),
    );
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<
      string,
      unknown
    >;
    meta['headCommit'] = 'f'.repeat(40);
    fs.writeFileSync(metaPath, JSON.stringify(meta));

    await expect(restore(target, state.id, true)).rejects.toBeInstanceOf(
      WorktreeRestoreUnavailableError,
    );
    expect(fs.existsSync(state.worktreePath)).toBe(false);
  });

  // 【補足】同じセッションのトランスクリプトが active と archived の両方に存在する（状態が矛盾している）場合は
  // 復元を拒否すること。
  it('refuses restoration when the session has an active/archived conflict', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, {
        slug: 'conflict-state',
        dirty: true,
      }),
    );
    const archivedTranscript = path.join(
      path.dirname(
        target.service.getWorktreeSessionPathForArchiveState(
          state.id,
          'archived',
        ),
      ),
      `${state.id}.jsonl`,
    );
    fs.mkdirSync(path.dirname(archivedTranscript), { recursive: true });
    fs.copyFileSync(state.transcriptPath, archivedTranscript);

    await expect(restore(target, state.id, true)).rejects.toThrow(/conflicts/i);
    expect(fs.existsSync(state.worktreePath)).toBe(false);
  });

  // 【補足】トランスクリプトは active なのにサイドカーだけが archived 側に取り残されている場合も拒否し、
  // 取り残されたサイドカーを書き換えないこと。
  it('refuses restoration when an active transcript only has a stranded archived sidecar', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, {
        slug: 'stranded-archived-sidecar',
        dirty: true,
      }),
    );
    const archivedSidecar =
      target.service.getWorktreeSessionPathForArchiveState(
        state.id,
        'archived',
      );
    fs.mkdirSync(path.dirname(archivedSidecar), { recursive: true });
    fs.renameSync(state.sidecarPath, archivedSidecar);
    const beforeArchived = fs.readFileSync(archivedSidecar, 'utf8');

    await expect(restore(target, state.id, true)).rejects.toBeInstanceOf(
      WorktreeRestoreUnavailableError,
    );
    expect(fs.existsSync(state.worktreePath)).toBe(false);
    expect(fs.readFileSync(archivedSidecar, 'utf8')).toBe(beforeArchived);
  });

  // 【補足】既存のチェックアウトを再利用する場合、コミットが同じでも、スナップショット時（detached）には
  // 無かったブランチに切り替わっていれば「正しい復元結果」と認定しないこと。サイドカーは変えない。
  it('refuses to certify an existing checkout that switched onto an unrelated branch at the captured commit', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const created = await makeRetainedSession(target, {
      slug: 'detached-no-branch-claim',
      dirty: true,
    });
    // Detach HEAD so the snapshot is captured with meta.branch === ''.
    // HEAD を detached にして、スナップショットが meta.branch === '' で取得されるようにする。
    git(target, created.worktreePath, 'checkout', '--detach', 'HEAD');
    await writeWorktreeSession(created.sidecarPath, {
      ...created.sidecar,
      worktreeBranch: '',
    });
    const state = await snapshotAndRemove(target, {
      ...created,
      sidecar: { ...created.sidecar, worktreeBranch: '' },
    });

    // Reconstruct once so the checkout and marker exist, then restore the
    // retained binding and switch the checkout to a branch at the same commit.
    // 一度再構築してチェックアウトとマーカーを存在させた後、保持用の紐付け（worktreeRemoved）を
    // 書き戻し、チェックアウトを同じコミット上の別ブランチへ切り替える。
    const first = await restore(target, state.id, true);
    expect(first.branch).toBe('');
    await writeWorktreeSession(state.sidecarPath, {
      ...first.session,
      worktreeRemoved: { archiveKey: state.archiveKey },
    });
    git(
      target,
      state.worktreePath,
      'checkout',
      '-b',
      `qwen/${created.sidecar.slug}`,
    );

    await expect(restore(target, state.id, true)).rejects.toBeInstanceOf(
      WorktreeRestoreUnavailableError,
    );
    const persisted = await readWorktreeSessionStrict(state.sidecarPath);
    expect(persisted.state).toBe('valid');
    if (persisted.state === 'valid') {
      expect(persisted.session.worktreeRemoved).toEqual({
        archiveKey: state.archiveKey,
      });
      expect(persisted.session.worktreeBranch).toBe('');
    }
  });

  // 【補足】マーカー作成前の初回内容検証が不一致だった場合、新規作成したマーカー無しのチェックアウトを
  // きれいに巻き戻し、再試行が成功すること（mockResolvedValueOnce(false) で 1 回だけ不一致を注入）。
  it('rolls back a newly created checkout when initial verification fails before marker creation so retry succeeds', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, {
        slug: 'rollback-initial-verify-mismatch',
        dirty: true,
      }),
    );
    const verifySpy = vi
      .spyOn(snapshotVerification, 'verifyRestoredWorktreeSnapshot')
      .mockResolvedValueOnce(false);

    await expect(restore(target, state.id, true)).rejects.toBeInstanceOf(
      WorktreeRestoreUnavailableError,
    );
    expect(verifySpy).toHaveBeenCalledTimes(1);
    // Must cleanly roll back the newly created markerless checkout.
    // 新規作成したマーカー無しのチェックアウトを、きれいに巻き戻さなければならない。
    expect(fs.existsSync(state.worktreePath)).toBe(false);

    verifySpy.mockRestore();
    const recovered = await restore(target, state.id, true);
    expect(recovered.reconstructed).toBe(true);
    expect(
      fs.readFileSync(path.join(state.worktreePath, 'tracked.txt'), 'utf8'),
    ).toBe('dirty-rollback-initial-verify-mismatch\n');
  });

  // 【補足】セッションが退役（retirement）フェンス中なら、ロック取得後の再検証で
  // code 'session_retirement_fenced' のエラーとして拒否し、ディスクを一切変更しないこと。
  // ブリッジに getSessionRetirement を後付けし、ID の大文字小文字を無視して一致させている
  // （本番は生の ID と正規化後の ID の両方で確認するため）。
  it('refuses restoreWorktreeFromSessionSnapshot under lock when the session is retirement-fenced without mutating disk', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    const state = await snapshotAndRemove(
      target,
      await makeRetainedSession(target, {
        slug: 'locked-retirement-fence',
        dirty: true,
      }),
    );
    (
      target.runtime.bridge as unknown as {
        getSessionRetirement?: (sessionId: string) => unknown;
      }
    ).getSessionRetirement = (candidateId: string) =>
      candidateId.toLowerCase() === state.id.toLowerCase()
        ? {
            sessionId: state.id,
            operationId: 'op-fence',
            eventEpoch: 'epoch-1',
            state: 'retired',
          }
        : undefined;

    await expect(restore(target, state.id, true)).rejects.toMatchObject({
      code: 'session_retirement_fenced',
    });
    expect(fs.existsSync(state.worktreePath)).toBe(false);
    const persisted = await readWorktreeSessionStrict(state.sidecarPath);
    expect(persisted.state).toBe('valid');
    if (persisted.state === 'valid') {
      expect(persisted.session.worktreeRemoved).toEqual({
        archiveKey: state.archiveKey,
      });
    }
  });
});
