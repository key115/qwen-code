/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-archive.ts（セッションのアーカイブ/アーカイブ解除/削除という
// 「保守操作」の中核）の大規模な結合テスト。
// - 一時ディレクトリに本物の会話記録 JSONL・worktree サイドカー・git リポジトリを作り、core の
//   SessionService / 書き込みリース（writer lease）/ GitWorktreeService を実際に動かして検証する。
// - ACP ブリッジ（稼働中セッションの管理役）は makeBridge() 等のスタブで置き換え、
//   「稼働中かどうか」「close が成功/失敗/タイムアウトするか」を自在に再現する。
// - 主な検証範囲: assert* ガード関数、SessionArchiveCoordinator（プロセス内ロック）、
//   archiveDaemonSessions / unarchiveDaemonSessions / deleteDaemonSessions（一括操作）、
//   削除時の worktree 後始末、保持スナップショット（retained snapshot）の二相移動とクラッシュ復旧。
// - 本体の主な呼び出し元は packages/cli/src/serve/routes/session.ts と acp-http/dispatch.ts。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SessionIdCaseConflictError,
  SessionService,
  SessionStorageEntryError,
  SessionWriterConflictError,
  SessionWriterLostError,
  GitWorktreeService,
  readWorktreeSnapshotMeta,
  restoreWorktreeSnapshot,
  type SessionWriterLease,
  Storage,
  getCronFilePath,
  getSessionWriterLockPath,
  readSessionPrs,
  readCronTasks,
  updateCronTasks,
  writeSessionPrs,
} from '@qwen-code/qwen-code-core';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  danglingInFlightPromptIds,
  readPromptLedgerRecords,
} from '@qwen-code/acp-bridge/promptLedger';
import {
  BridgeTimeoutError,
  SessionArchivedError,
  SessionArchivingError,
  SessionConflictError,
  SessionNotArchivedError,
  SessionNotFoundError,
  SessionBusyError,
} from '../acp-session-bridge.js';
import {
  archiveDaemonSessions,
  assertSessionArchived,
  assertSessionLoadable,
  assertSessionRestorable,
  deleteDaemonSessionIfOrphan,
  deleteDaemonSessions,
  resolveSessionIdForRestore,
  SessionArchiveCoordinator,
  unarchiveDaemonSessions,
  DaemonDrainingError,
} from './session-archive.js';
import { Session } from '../../acp-integration/session/Session.js';
import { expectWithinLatencyBudget } from '../../test-utils/latency-budget.js';
import { arePermissionBitsEnforced } from '../../test-utils/permission-bits.js';
import {
  makeRetainedSession,
  makeRetentionRepo,
  type RetentionTestRuntime,
} from '../../test-utils/worktree-session-retention-fixtures.js';
import {
  acquireWorktreeCleanupLock,
  executeWorktreeCleanup,
  preclassifyWorktreeCleanup,
  verifyWorktreeCleanupOwnership,
  withWorktreeArchiveMove,
} from './worktree-orphan-cleanup.js';
import * as worktreeOwnership from './worktree-ownership-op.js';
import { restoreWorktreeFromSessionSnapshot } from './session-worktree-restore.js';
import { moveWorktreeSnapshotsWithSession } from './worktree-snapshot-pairs.js';
import {
  buildWorktreeSnapshotMeta,
  captureWorktreeSnapshot,
  readWorktreeSessionStrict,
  selectWorktreeSnapshot,
  writeWorktreeSession,
} from '@qwen-code/qwen-code-core';

// 【補足】assertSessionLoadable / assertSessionRestorable / resolveSessionIdForRestore の検証。
// セッションを「読み込み・復元してよい状態か」を判定するガードで、アーカイブ済みや
// active/archive の重複（conflict）、大文字小文字違いの ID を正しく拒否できるかを見る。
describe('assertSessionLoadable', () => {
  let runtimeDir: string;
  let workspaceDir: string;

  // 【補足】テストごとに一時的なランタイムディレクトリとワークスペースを作り、Storage の保存先を差し替える。
  beforeEach(() => {
    runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-archive-test-'));
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-workspace-'));
    Storage.setRuntimeBaseDir(runtimeDir);
  });

  // 【補足】Storage の保存先を既定に戻し、一時ディレクトリを削除してスパイを復元する。
  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // 【補足】アーカイブ済みセッションは読み込めず SessionArchivedError になること、
  // 所在判定がプロジェクトを考慮した getSessionLocation() 経由で行われることを確認する。
  it('rejects archived sessions using project-aware JSONL heads', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440000';
    writeSessionFile(workspaceDir, sessionId, 'archived');
    const getLocationSpy = vi.spyOn(
      SessionService.prototype,
      'getSessionLocation',
    );

    await expect(
      assertSessionLoadable(workspaceDir, sessionId),
    ).rejects.toThrow(SessionArchivedError);
    expect(getLocationSpy).toHaveBeenCalledWith(sessionId);
  });

  // 【補足】active と archive の両方に同じセッションがある（重複）場合は SessionConflictError で拒否する。
  it('rejects active/archive conflicts using project-aware JSONL heads', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440001';
    writeSessionFile(workspaceDir, sessionId, 'active');
    writeSessionFile(workspaceDir, sessionId, 'archived');
    const getLocationSpy = vi.spyOn(
      SessionService.prototype,
      'getSessionLocation',
    );

    await expect(
      assertSessionLoadable(workspaceDir, sessionId),
    ).rejects.toThrow(SessionConflictError);
    expect(getLocationSpy).toHaveBeenCalledWith(sessionId);
  });

  // 【補足】復元処理が重複を「完全一致の ID」として選んだ場合（allowActiveConflict: true）は、
  // active 側のコピーを読んでよい（'active' が返る）ことを確認する。
  it('reads the active copy after restore selected an exact conflict', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440001';
    writeSessionFile(workspaceDir, sessionId, 'active');
    writeSessionFile(workspaceDir, sessionId, 'archived');

    await expect(
      assertSessionLoadable(workspaceDir, sessionId, undefined, {
        allowActiveConflict: true,
      }),
    ).resolves.toBe('active');
  });

  // 【補足】大文字小文字だけ違う綴りのファイル同士の重複（SessionIdCaseConflictError）は、
  // allowActiveConflict でも読み込みを許さず SessionConflictError にする（どちらが正か決められないため）。
  it('does not read a differently spelled active/archive conflict', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440001';
    const storageSessionId = sessionId.toUpperCase();
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'conflict',
    );
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockRejectedValue(
      new SessionIdCaseConflictError(sessionId, storageSessionId),
    );

    await expect(
      assertSessionLoadable(workspaceDir, sessionId, undefined, {
        allowActiveConflict: true,
      }),
    ).rejects.toThrow(SessionConflictError);
  });

  // 【補足】綴りが完全一致する重複は復元用の解決関数（resolveSessionIdForRestore）では ID をそのまま返し、
  // assertSessionRestorable は 'active' を返す＝「復元のときだけ」重複を許すことを確認する。
  it('resolves an exact active/archive conflict only for restore', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440001';
    writeSessionFile(workspaceDir, sessionId, 'active');
    writeSessionFile(workspaceDir, sessionId, 'archived');
    const service = new SessionService(workspaceDir);

    await expect(resolveSessionIdForRestore(service, sessionId)).resolves.toBe(
      sessionId,
    );
    await expect(
      assertSessionRestorable(workspaceDir, sessionId, sessionId),
    ).resolves.toBe('active');
  });

  // 【補足】要求 ID と保存上の ID の綴りが違う重複は、復元でも SessionConflictError で拒否する。
  it('does not restore a differently spelled active/archive conflict', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440001';
    const storageSessionId = sessionId.toUpperCase();
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'conflict',
    );

    await expect(
      assertSessionRestorable(workspaceDir, storageSessionId, sessionId),
    ).rejects.toThrow(SessionConflictError);
  });

  // 【補足】大文字小文字違いの重複が検出された時点で SessionConflictError に変換し、
  // 追加の所在読み込み（getSessionLocation）を行わないことを確認する。ここでは getSessionLocation を
  // EIO で失敗させており、もし呼ばれれば別のエラーになるので「呼ばれていない」ことが確かめられる。
  it('maps a differently spelled active/archive conflict without another read', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440001';
    const candidateSessionId = sessionId.toUpperCase();
    const service = new SessionService(workspaceDir);
    const conflict = new SessionIdCaseConflictError(
      sessionId,
      candidateSessionId,
    );
    vi.spyOn(service, 'findSessionIdIgnoringCase').mockRejectedValue(conflict);
    const getLocation = vi
      .spyOn(service, 'getSessionLocation')
      .mockRejectedValue(
        Object.assign(new Error('catalog failed'), { code: 'EIO' }),
      );

    await expect(
      resolveSessionIdForRestore(service, sessionId),
    ).rejects.toThrow(SessionConflictError);
    expect(getLocation).not.toHaveBeenCalled();
  });

  // 【補足】archive ディレクトリに同じ ID のファイルがあっても、別プロジェクト（別ワークスペース）の
  // ものなら無視し、アーカイブ済み扱いにしない（undefined で通過する）ことを確認する。
  it('ignores archived files that do not belong to this project', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440010';
    const otherWorkspace = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-other-workspace-'),
    );
    try {
      writeSessionFile(workspaceDir, sessionId, 'archived', otherWorkspace);

      await expect(
        assertSessionLoadable(workspaceDir, sessionId),
      ).resolves.toBeUndefined();
    } finally {
      fs.rmSync(otherWorkspace, { recursive: true, force: true });
    }
  });
});

// 【補足】assertSessionArchived の検証。アーカイブ済み専用 API の前提チェックで、
// 所在が archived 以外なら種類ごとに適切な例外になることを見る。
describe('assertSessionArchived', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // active → SessionNotArchivedError、conflict → SessionConflictError、所在なし → SessionNotFoundError。
  // `as const` で各行をリテラル型のタプルにし、引数の型推論を正確にしている。
  it.each([
    ['active', 'active', SessionNotArchivedError],
    ['conflicting', 'conflict', SessionConflictError],
    ['missing', undefined, SessionNotFoundError],
  ] as const)('rejects %s sessions', async (_name, location, ErrorType) => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440070';
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      location,
    );

    await expect(
      assertSessionArchived('/workspace', sessionId),
    ).rejects.toThrow(ErrorType);
  });

  // 【補足】所在が archived なら例外を投げずに解決することを確認する。
  it('accepts archived sessions', async () => {
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'archived',
    );

    await expect(
      assertSessionArchived(
        '/workspace',
        '550e8400-e29b-41d4-a716-446655440071',
      ),
    ).resolves.toBeUndefined();
  });
});

// 【補足】SessionArchiveCoordinator（プロセス内のセッション ID 単位ロック）の検証。
// 排他ロック（状態遷移中）と共有ロック（読み取り等）の関係、例外時の解放、
// デーモン停止時の封印（seal）と実行中処理の待ち合わせを確認する。
describe('SessionArchiveCoordinator', () => {
  // 【補足】排他ロック保持中は、同じ ID の共有ロック取得が待たずに SessionArchivingError で失敗する。
  it('rejects shared access while an exclusive lock is held', async () => {
    const coordinator = new SessionArchiveCoordinator();
    const sessionId = '550e8400-e29b-41d4-a716-446655440020';

    await coordinator.runExclusiveMany([sessionId], async () => {
      await expect(
        coordinator.runSharedMany([sessionId], async () => 'shared'),
      ).rejects.toThrow(SessionArchivingError);
    });
  });

  // 【補足】ロックキーの正規化の確認。小文字の ID で共有ロック中に大文字の ID で排他ロックを取ろうとすると失敗し、
  // 逆に排他ロック中は大文字の ID での共有ロック・assertNotTransitioning も失敗する。
  it('collapses case-variant spellings of a caller session id to one lock key', async () => {
    const coordinator = new SessionArchiveCoordinator();
    const sessionId = '550e8400-e29b-41d4-a716-446655440024';
    const upper = sessionId.toUpperCase();

    // Batch delete/archive/unarchive lock raw caller spellings while
    // restore locks the request spelling; on a case-insensitive filesystem
    // both reach the same transcript, so the two spellings must contend.
    //
    // 日本語
    // 一括の削除/アーカイブ/解除は呼び出し側の綴りのままロックし、復元はリクエストの綴りでロックする。
    // 大文字小文字を区別しないファイルシステムでは両者が同じ会話記録に到達するので、
    // 2 つの綴りは互いに競合（contend）しなければならない。
    await coordinator.runSharedMany([sessionId], async () => {
      await expect(
        coordinator.runExclusiveMany([upper], async () => 'exclusive'),
      ).rejects.toThrow(SessionArchivingError);
    });

    await coordinator.runExclusiveMany([sessionId], async () => {
      await expect(
        coordinator.runSharedMany([upper], async () => 'shared'),
      ).rejects.toThrow(SessionArchivingError);
      expect(() => coordinator.assertNotTransitioning(upper)).toThrow(
        SessionArchivingError,
      );
    });
  });

  // 【補足】共有ロックは同時に複数取得でき、参照カウントで管理されることを確認する。
  // 1 つ目の共有ロックを Promise（firstReleased）で保持したまま 2 つ目も成功し、その間は排他ロックが失敗する。
  // 1 つ目を解放すると参照カウントが 0 になり、排他ロックが取れるようになる。
  // `let releaseFirst!: () => void;` は外から resolve を呼べる Promise（deferred）を作るための確定代入アサーション。
  it('allows concurrent shared access and reference-counts release', async () => {
    const coordinator = new SessionArchiveCoordinator();
    const sessionId = '550e8400-e29b-41d4-a716-446655440021';
    let releaseFirst!: () => void;
    const firstReleased = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const first = coordinator.runSharedMany([sessionId], async () => {
      await firstReleased;
      return 'first';
    });

    await expect(
      coordinator.runSharedMany([sessionId], async () => 'second'),
    ).resolves.toBe('second');
    await expect(
      coordinator.runExclusiveMany([sessionId], async () => 'exclusive'),
    ).rejects.toThrow(SessionArchivingError);
    releaseFirst();
    await expect(first).resolves.toBe('first');
    await expect(
      coordinator.runExclusiveMany([sessionId], async () => 'exclusive'),
    ).resolves.toBe('exclusive');
  });

  // 【補足】runExclusiveAfterShared は既存の共有ロックが外れるまで待つが、待ち始めた時点で
  // 「排他待ち」を公開（exclusive に登録）することを確認する。
  // - 待機中は fn が実行されない（exclusiveEntered=false）。
  // - 待機中に来た新しい共有ロックや 2 つ目の排他待ちは SessionArchivingError で拒否される（待ちが無限に延びない）。
  // - 共有ロックを解放すると排他側の fn が実行される。大文字の ID でも同じキーとして扱われる。
  // `await Promise.resolve()` はマイクロタスクを 1 回進めて、非同期処理が進む機会を与えるためのもの。
  it('publishes an exclusive waiter before draining existing shared access', async () => {
    const coordinator = new SessionArchiveCoordinator();
    const sessionId = '550e8400-e29b-41d4-a716-446655440025';
    let releaseShared!: () => void;
    const sharedGate = new Promise<void>((resolve) => {
      releaseShared = resolve;
    });
    const shared = coordinator.runSharedMany([sessionId], () => sharedGate);
    let exclusiveEntered = false;
    const exclusive = coordinator.runExclusiveAfterShared(
      sessionId.toUpperCase(),
      async () => {
        exclusiveEntered = true;
        return 'exclusive';
      },
    );

    await Promise.resolve();
    expect(exclusiveEntered).toBe(false);
    await expect(
      coordinator.runSharedMany([sessionId], async () => 'late shared'),
    ).rejects.toThrow(SessionArchivingError);
    await expect(
      coordinator.runExclusiveAfterShared(sessionId, async () => 'second'),
    ).rejects.toThrow(SessionArchivingError);

    releaseShared();
    await shared;
    await expect(exclusive).resolves.toBe('exclusive');
    expect(exclusiveEntered).toBe(true);
  });

  // 【補足】runExclusiveAfterShared の fn が例外を投げてもロックが外れ、その後の共有ロックが成功することを確認する。
  it('releases a wait-after-shared exclusive when its callback throws', async () => {
    const coordinator = new SessionArchiveCoordinator();
    const sessionId = '550e8400-e29b-41d4-a716-446655440026';

    await expect(
      coordinator.runExclusiveAfterShared(sessionId, async () => {
        throw new Error('waiter failed');
      }),
    ).rejects.toThrow('waiter failed');
    await expect(
      coordinator.runSharedMany([sessionId], async () => 'shared'),
    ).resolves.toBe('shared');
  });

  // 【補足】デーモン停止時の待ち合わせ（sealMaintenanceAndWait）が、共有ロック待ちだった排他処理も
  // 「実行中の保守操作」として数えることを確認する。共有を解放 → 排他の fn が開始、の時点ではまだ drain は
  // 完了せず、排他の fn が終わってから初めて完了する。
  // vi.waitFor は条件が満たされるまで繰り返し待つヘルパーで、fn 内で releaseExclusive が代入されるのを待っている。
  it('maintenance drain includes an exclusive waiting for shared access', async () => {
    const coordinator = new SessionArchiveCoordinator();
    const sessionId = '550e8400-e29b-41d4-a716-446655440027';
    let releaseShared!: () => void;
    const shared = coordinator.runSharedMany(
      [sessionId],
      () =>
        new Promise<void>((resolve) => {
          releaseShared = resolve;
        }),
    );
    let releaseExclusive!: () => void;
    const exclusive = coordinator.runExclusiveAfterShared(
      sessionId,
      () =>
        new Promise<void>((resolve) => {
          releaseExclusive = resolve;
        }),
    );
    const drain = coordinator.sealMaintenanceAndWait();

    releaseShared();
    await shared;
    await vi.waitFor(() => expect(releaseExclusive).toBeTypeOf('function'));
    let drained = false;
    void drain.then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);

    releaseExclusive();
    await exclusive;
    await drain;
    expect(drained).toBe(true);
  });

  // 【補足】排他ロック中は assertNotTransitioning が SessionArchivingError を投げることを確認する。
  it('assertNotTransitioning throws during exclusive access', async () => {
    const coordinator = new SessionArchiveCoordinator();
    const sessionId = '550e8400-e29b-41d4-a716-446655440022';

    await coordinator.runExclusiveMany([sessionId], async () => {
      expect(() => coordinator.assertNotTransitioning(sessionId)).toThrow(
        SessionArchivingError,
      );
    });
  });

  // 【補足】排他ロック中の fn が例外を投げても finally でロックが解放され、次の排他ロックが取れることを確認する。
  it('releases exclusive locks when the callback throws', async () => {
    const coordinator = new SessionArchiveCoordinator();
    const sessionId = '550e8400-e29b-41d4-a716-446655440023';

    await expect(
      coordinator.runExclusiveMany([sessionId], async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await expect(
      coordinator.runExclusiveMany([sessionId], async () => 'ok'),
    ).resolves.toBe('ok');
  });

  // 【補足】停止の封印後は新規の排他処理が code='daemon_draining'（DaemonDrainingError）で拒否され、
  // drain は封印前に受け付けた処理が終わるまで完了しないことを確認する。
  it('seals new maintenance and waits only for admitted exclusive work', async () => {
    const coordinator = new SessionArchiveCoordinator();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const maintenance = coordinator.runExclusiveMany(['session-a'], () => gate);
    const drain = coordinator.sealMaintenanceAndWait();

    await expect(
      coordinator.runExclusiveMany(['session-b'], async () => undefined),
    ).rejects.toMatchObject({ code: 'daemon_draining' });
    let drained = false;
    void drain.then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);

    finish();
    await maintenance;
    await drain;
    expect(drained).toBe(true);
  });

  // 【補足】共有ロック版。封印後の新規共有ロックは拒否され、封印前に受け付けた読み取りの完了を待って drain が完了する。
  it('seals new shared maintenance and waits for admitted reads', async () => {
    const coordinator = new SessionArchiveCoordinator();
    let finish!: () => void;
    const shared = coordinator.runSharedMany(
      ['session-a'],
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );

    const drain = coordinator.sealMaintenanceAndWait();
    await expect(
      coordinator.runSharedMany(['session-b'], async () => undefined),
    ).rejects.toMatchObject({ code: 'daemon_draining' });
    let drained = false;
    void drain.then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);

    finish();
    await shared;
    await drain;
    expect(drained).toBe(true);
  });
});

// 【補足】archiveDaemonSessions（一括アーカイブ）の検証。会話記録ファイルを chats/ から chats/archive/ へ移すこと、
// 稼働中セッションの close、書き込みリース（プロセス間排他）、スケジュールタスクの一時停止、
// バッチ内の他セッションへの影響隔離、各種競合時の分類（archived / alreadyArchived / notFound / errors）を確認する。
describe('archiveDaemonSessions', () => {
  let runtimeDir: string;
  let workspaceDir: string;

  // 【補足】テストごとに一時ランタイムディレクトリとワークスペースを作り、Storage の保存先を差し替える。
  beforeEach(() => {
    runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-archive-test-'));
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-workspace-'));
    Storage.setRuntimeBaseDir(runtimeDir);
  });

  // 【補足】保存先を既定に戻し、一時ディレクトリとスパイを片付ける。
  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // 【補足】同じ ID を 2 回渡しても重複排除され、close は 1 回だけ、ファイルは active から archived へ移動し、
  // 結果の archived に 1 件だけ載ることを確認する。
  it('deduplicates ids and archives one active session', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440002';
    writeSessionFile(workspaceDir, sessionId, 'active');
    const service = new SessionService(workspaceDir);
    const closeSession = vi.fn().mockResolvedValue(undefined);

    const result = await archiveDaemonSessions({
      sessionIds: [sessionId, sessionId],
      service,
      bridge: { closeSession },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result).toEqual({
      archived: [sessionId],
      alreadyArchived: [],
      resolvedConflicts: [],
      notFound: [],
      errors: [],
    });
    expect(closeSession).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(sessionPath(workspaceDir, sessionId, 'active'))).toBe(
      false,
    );
    expect(
      fs.existsSync(sessionPath(workspaceDir, sessionId, 'archived')),
    ).toBe(true);
  });

  // 【補足】requireIdle: true のとき、ブリッジの close が SessionBusyError（処理中）を返したらアーカイブせず
  // エラーとして報告し、ファイルは active のまま残ることを確認する。close には requireAgentClose / requireIdle が渡る。
  it('keeps a busy session active when idle is required', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440102';
    writeSessionFile(workspaceDir, sessionId, 'active');
    const service = new SessionService(workspaceDir);
    const closeSession = vi
      .fn()
      .mockRejectedValue(new SessionBusyError(sessionId));

    const result = await archiveDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: { closeSession },
      coordinator: new SessionArchiveCoordinator(),
      requireIdle: true,
    });

    expect(result.archived).toEqual([]);
    expect(result.errors).toEqual([
      { sessionId, error: expect.any(SessionBusyError) },
    ]);
    expect(closeSession).toHaveBeenCalledWith(sessionId, undefined, {
      requireAgentClose: true,
      requireIdle: true,
    });
    expect(fs.existsSync(sessionPath(workspaceDir, sessionId, 'active'))).toBe(
      true,
    );
  });

  // 【補足】close が「既に閉じている途中（session_closing）」を表す SessionNotFoundError を返した場合も、
  // 単なる「見つからない」とみなしてアイドル判定を素通りせず、エラーとしてアーカイブを中止することを確認する。
  it('keeps a closing session active instead of bypassing the idle guard', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440103';
    writeSessionFile(workspaceDir, sessionId, 'active');
    const service = new SessionService(workspaceDir);
    const closingError = new SessionNotFoundError(
      sessionId,
      'The session is already closing',
      'session_closing',
    );

    const result = await archiveDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: { closeSession: vi.fn().mockRejectedValue(closingError) },
      coordinator: new SessionArchiveCoordinator(),
      requireIdle: true,
    });

    expect(result.archived).toEqual([]);
    expect(result.errors).toEqual([{ sessionId, error: closingError }]);
    expect(fs.existsSync(sessionPath(workspaceDir, sessionId, 'active'))).toBe(
      true,
    );
  });

  // 【補足】Managed セッション（managed-runtime で作られ、終了時に writer ロックが schema-3 形式で
  // 封印（seal）される）を、封印済みライター用のフォールバック経路でアーカイブできることを確認する。
  // ロックファイルの中身がアーカイブ前後で変わらない（従来形式のリースで上書きしない）ことも検証する。
  it('archives a sealed Managed session through the sealed-writer fallback', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440202';
    const transcriptPath = path.join(
      new Storage(workspaceDir, runtimeDir).getProjectDir(),
      'chats',
      `${sessionId}.jsonl`,
    );
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    const session = await openManagedSession({
      runtimeBaseDir: runtimeDir,
      sessionId,
      transcriptPath,
      sessionKey: {
        tenantId: 't1',
        workspaceId: 'w1',
        sessionId,
      },
      cwd: workspaceDir,
      version: 'test',
      workerId: 'archive-test',
      activationLeaseDurationMs: 60_000,
      create: {
        definitionRef: {
          resourceId: 'def-1',
          kind: 'managed-definition',
          schemaVersion: 1,
          byteLength: 2,
          digest: 'a'.repeat(64),
        },
        rootSnapshotRef: {
          resourceId: 'root-1',
          kind: 'managed-root',
          schemaVersion: 1,
          byteLength: 2,
          digest: 'b'.repeat(64),
        },
        createdBy: 'test',
      },
    });
    // Sealed schema-3 lock: a legacy maintenance lease cannot take it, so the
    // route only works when the sealed-Managed fallback arm runs first.
    //
    // 日本語
    // 封印済みの schema-3 ロック: 従来の保守用リースではこれを取得できないため、
    // 封印済み Managed 向けのフォールバック分岐が先に動いたときだけこの経路は成功する。
    await session.close();

    const service = new SessionService(workspaceDir);
    await expect(
      service.getMaintainableSessionLocation(sessionId),
    ).resolves.toBe('active');

    const lockPath = getSessionWriterLockPath(runtimeDir, sessionId);
    const lockBefore = fs.readFileSync(lockPath);

    const result = await archiveDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: { closeSession: vi.fn().mockResolvedValue(undefined) },
      coordinator: new SessionArchiveCoordinator(),
    });

    // With the sealed-Managed arm removed the route reports mutationApplied:
    // false for exactly the sessions the design requires to succeed.
    //
    // 日本語
    // 封印済み Managed 向けの分岐を取り除くと、まさに設計上成功しなければならないセッションについて
    // この経路は mutationApplied: false を報告してしまう（＝このテストはその退行を検知する）。
    expect(result.errors).toEqual([]);
    expect(result).toEqual({
      archived: [sessionId],
      alreadyArchived: [],
      resolvedConflicts: [],
      notFound: [],
      errors: [],
    });
    expect(
      fs.existsSync(sessionPath(workspaceDir, sessionId, 'archived')),
    ).toBe(true);
    expect(fs.readFileSync(lockPath)).toEqual(lockBefore);
  });

  // 【補足】大文字・小文字の 2 通りの綴りで同じ ID を渡しても 1 つにまとめられ、
  // close は 1 回、結果にはファイル上の綴り（小文字）で 1 件だけ載ることを確認する。
  it('collapses case-variant spellings in one batch to a single archive', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440102';
    writeSessionFile(workspaceDir, sessionId, 'active');
    const closeSession = vi.fn().mockResolvedValue(undefined);

    const result = await archiveDaemonSessions({
      sessionIds: [sessionId.toUpperCase(), sessionId],
      service: new SessionService(workspaceDir),
      bridge: { closeSession },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result).toEqual({
      archived: [sessionId],
      alreadyArchived: [],
      resolvedConflicts: [],
      notFound: [],
      errors: [],
    });
    expect(closeSession).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(sessionPath(workspaceDir, sessionId, 'active'))).toBe(
      false,
    );
    expect(
      fs.existsSync(sessionPath(workspaceDir, sessionId, 'archived')),
    ).toBe(true);
  });

  // 【補足】アーカイブしたセッションに紐づく（sessionId を持つ）スケジュールタスク（cron タスク）は
  // enabled=false で一時停止され、無関係なタスクは変更されないことを確認する。
  it('disables a scheduled task bound to the archived session', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440050';
    writeSessionFile(workspaceDir, sessionId, 'active');
    await updateCronTasks(workspaceDir, () => [
      {
        id: 'bound',
        cron: '0 9 * * *',
        prompt: 'p',
        recurring: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: null,
        sessionId,
      },
      {
        id: 'other',
        cron: '0 9 * * *',
        prompt: 'p',
        recurring: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: null,
      },
    ]);

    const result = await archiveDaemonSessions({
      sessionIds: [sessionId],
      service: new SessionService(workspaceDir),
      bridge: { closeSession: vi.fn().mockResolvedValue(undefined) },
      coordinator: new SessionArchiveCoordinator(),
    });
    expect(result.archived).toEqual([sessionId]);

    const byId = Object.fromEntries(
      (await readCronTasks(workspaceDir)).map((t) => [t.id, t]),
    );
    expect(byId['bound']!.enabled).toBe(false); // paused with its session （セッションと一緒に一時停止される）
    expect(byId['other']!.enabled).toBeUndefined(); // unrelated — untouched （無関係なので手を付けない）
  });

  // 【補足】稼働中で、スケジューラーに「このセッションに紐づく有効な永続タスク」が登録されているだけの
  // アイドルなセッションは、requireIdle でも「処理中」扱いせずアーカイブできることを確認する。
  // Session.prototype を元にした偽オブジェクト（Object.create）に最小限の状態を詰め、本物の
  // collectActiveWorkHolds({ includeScheduledTasks: true }) を呼ばせて作業中判定を再現している。
  // アーカイブ後、そのタスクは enabled=false になる。
  it('archives an idle live session whose scheduler lists an enabled bound durable task', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440059';
    writeSessionFile(workspaceDir, sessionId, 'active');
    await updateCronTasks(workspaceDir, () => [
      {
        id: 'bound-live',
        cron: '0 9 * * *',
        prompt: 'p',
        recurring: true,
        enabled: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: null,
        sessionId,
      },
    ]);

    const liveSessionLike = Object.create(Session.prototype) as Session;
    Object.assign(liveSessionLike, {
      sessionId,
      disposed: false,
      disposedActiveWorkHolds: [],
      mcpAppCalls: new Map(),
      cwdRestorePending: false,
      historyMutationActive: false,
      goalProcessing: false,
      cronProcessing: false,
      pendingCronChildren: 0,
      cronAbortController: null,
      cronCompletion: null,
      cronQueue: [],
      notificationQueue: [],
      activeNotificationAcceptances: new Set(),
      notificationCompletion: null,
      currentAgentNotificationTaskId: null,
      currentWorkflowNotificationTaskId: null,
      currentShellNotificationActive: false,
      config: {
        getBackgroundTaskRegistry: () => ({
          listUnfinalizedBackgroundAgentIds: () => [],
        }),
        getBackgroundShellRegistry: () => ({
          hasRunningEntries: () => false,
        }),
        getWorkflowRunRegistry: () => ({
          listStartingRunIds: () => [],
          list: () => [],
        }),
        isCronEnabled: () => true,
        getCronScheduler: () => ({
          disabled: false,
          list: () => [{ durable: true, boundSessionId: sessionId }],
          hasGatesInFlight: () => false,
        }),
      },
    });

    // 【補足】ブリッジの close のスタブ。requireIdle 指定時だけ実際の作業保持（hold）判定を行い、
    // 保持があれば SessionBusyError を投げる（本物のブリッジの挙動を模倣）。
    const closeSession = vi.fn(
      async (id: string, _ctx?: unknown, opts?: { requireIdle?: boolean }) => {
        if (opts?.requireIdle) {
          const holds = liveSessionLike.collectActiveWorkHolds({
            includeScheduledTasks: true,
          });
          if (holds.length > 0) {
            throw new SessionBusyError(id);
          }
        }
      },
    );

    const result = await archiveDaemonSessions({
      sessionIds: [sessionId],
      service: new SessionService(workspaceDir),
      bridge: { closeSession },
      coordinator: new SessionArchiveCoordinator(),
      requireIdle: true,
    });

    expect(result.errors).toEqual([]);
    expect(result.archived).toEqual([sessionId]);
    const tasks = await readCronTasks(workspaceDir);
    expect(tasks[0]?.enabled).toBe(false);
  });

  // 【補足】cron タスクファイルをディレクトリに置き換えてタスク更新を失敗させる。会話記録のアーカイブ自体は
  // 成功（archived に載る）しつつ、後続のタスク保守の失敗が errors に報告されることを確認する。
  it('reports task maintenance failure after archiving the transcript', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440051';
    writeSessionFile(workspaceDir, sessionId, 'active');
    await updateCronTasks(workspaceDir, () => [
      {
        id: 'bound',
        cron: '0 9 * * *',
        prompt: 'p',
        recurring: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: null,
        sessionId,
      },
    ]);
    const cronFile = getCronFilePath(workspaceDir);
    fs.rmSync(cronFile);
    fs.mkdirSync(cronFile);

    const result = await archiveDaemonSessions({
      sessionIds: [sessionId],
      service: new SessionService(workspaceDir),
      bridge: { closeSession: vi.fn().mockResolvedValue(undefined) },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.archived).toEqual([sessionId]);
    expect(result.errors).toEqual([{ sessionId, error: expect.any(Error) }]);
  });

  // 【補足】既にアーカイブ済みの ID には（サイドカー整合のため）書き込みリースを取るが、存在しない ID には取らないこと、
  // close は両方に呼ばれることを確認する。
  it('acquires a writer lease for already archived ids but not missing ids', async () => {
    const archivedId = '550e8400-e29b-41d4-a716-446655440003';
    const missingId = '550e8400-e29b-41d4-a716-446655440004';
    writeSessionFile(workspaceDir, archivedId, 'archived');
    const service = new SessionService(workspaceDir);
    const closeSession = vi.fn().mockResolvedValue(undefined);
    const acquire = vi.spyOn(service, 'acquireSessionWriterLease');

    const result = await archiveDaemonSessions({
      sessionIds: [archivedId, missingId],
      service,
      bridge: { closeSession },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result).toEqual({
      archived: [],
      alreadyArchived: [archivedId],
      resolvedConflicts: [],
      notFound: [missingId],
      errors: [],
    });
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(closeSession).toHaveBeenCalledTimes(2);
  });

  // 【補足】会話記録は既にアーカイブ済みなのに、付随ファイル（サイドカー: プロンプト台帳や PR 記録など）が
  // active 側に取り残されている場合、alreadyArchived を返す前にサイドカーも archive 側へ移して整合させることを確認する。
  it('reconciles stranded sidecars before returning already archived', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440103';
    writeSessionFile(workspaceDir, sessionId, 'archived');
    fs.writeFileSync(sessionPath(workspaceDir, sessionId, 'archived'), '');
    const service = new SessionService(workspaceDir);
    const sidecars = await writeLifecycleSidecars(service, sessionId, 'active');

    const result = await archiveDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: { closeSession: vi.fn().mockResolvedValue(undefined) },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result).toMatchObject({
      alreadyArchived: [sessionId],
      errors: [],
    });
    await expectLifecycleSidecarsMoved(sidecars, 'archived');
  });

  // 【補足】他の書き込み者がリースを保持している間はアーカイブせず SessionWriterConflictError を報告し、
  // ファイルは active のまま。リース解放後に再試行すれば成功することを確認する。
  it('does not archive while another writer holds the lease', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440005';
    writeSessionFile(workspaceDir, sessionId, 'active');
    const service = new SessionService(workspaceDir);
    const lease = await service.acquireSessionWriterLease(sessionId, {
      processKind: 'daemon',
      reclaimPolicy: 'never',
    });

    const blocked = await archiveDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: { closeSession: vi.fn().mockResolvedValue(undefined) },
      coordinator: new SessionArchiveCoordinator(),
    });
    expect(blocked.archived).toEqual([]);
    expect(blocked.errors[0]?.error).toBeInstanceOf(SessionWriterConflictError);
    expect(fs.existsSync(sessionPath(workspaceDir, sessionId, 'active'))).toBe(
      true,
    );

    await lease.release();
    const retried = await archiveDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: { closeSession: vi.fn().mockResolvedValue(undefined) },
      coordinator: new SessionArchiveCoordinator(),
    });
    expect(retried.archived).toEqual([sessionId]);
  });

  // 【補足】空の会話記録に対し、前の所有者が引き継ぎ用に封印（sealForHandoff）したリースが残っている場合、
  // 保守操作がそれを引き継いで（take over）アーカイブできることを確認する。
  it('takes over a sealed empty transcript before maintenance', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440006';
    const activePath = sessionPath(workspaceDir, sessionId, 'active');
    fs.mkdirSync(path.dirname(activePath), { recursive: true });
    fs.writeFileSync(activePath, '');
    const service = new SessionService(workspaceDir);
    const previous = await service.acquireSessionWriterLease(sessionId, {
      processKind: 'daemon',
      reclaimPolicy: 'never',
    });
    await previous.sealForHandoff();

    const result = await archiveDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: { closeSession: vi.fn().mockResolvedValue(undefined) },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result).toMatchObject({
      archived: [sessionId],
      errors: [],
    });
    expect(fs.existsSync(activePath)).toBe(false);
    expect(
      fs.existsSync(sessionPath(workspaceDir, sessionId, 'archived')),
    ).toBe(true);
  });

  // 【補足】Windows 以外でのみ実行（it.runIf）。会話記録のパスが FIFO（名前付きパイプ）の場合、
  // open が書き込み側を待ってブロックしないよう、待たずに SessionStorageEntryError で拒否することを確認する。
  // 500ms 後に書き込み側を開くタイマーを仕掛け、処理が 400ms 以内に終わる（＝ブロックしていない）ことを
  // expectWithinLatencyBudget で確かめる。
  it.runIf(process.platform !== 'win32')(
    'rejects a transcript FIFO without waiting for a writer',
    async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440106';
      const activePath = sessionPath(workspaceDir, sessionId, 'active');
      fs.mkdirSync(path.dirname(activePath), { recursive: true });
      execFileSync('mkfifo', [activePath]);
      let writer: number | undefined;
      const unblock = setTimeout(() => {
        writer = fs.openSync(
          activePath,
          fs.constants.O_WRONLY | (fs.constants.O_NONBLOCK ?? 0),
        );
      }, 500);
      const startedAt = Date.now();

      try {
        const result = await archiveDaemonSessions({
          sessionIds: [sessionId],
          service: new SessionService(workspaceDir),
          bridge: { closeSession: vi.fn().mockResolvedValue(undefined) },
          coordinator: new SessionArchiveCoordinator(),
        });

        expect(result.errors[0]?.error).toBeInstanceOf(
          SessionStorageEntryError,
        );
        expectWithinLatencyBudget(Date.now() - startedAt, 400);
      } finally {
        clearTimeout(unblock);
        if (writer !== undefined) fs.closeSync(writer);
      }
    },
  );

  // 【補足】一括処理のうち 1 件がリース競合で失敗しても、独立した他のセッションのアーカイブは進むことを確認する。
  it('keeps independent batch sessions moving when one writer conflicts', async () => {
    const blockedId = '550e8400-e29b-41d4-a716-446655440008';
    const availableId = '550e8400-e29b-41d4-a716-446655440009';
    writeSessionFile(workspaceDir, blockedId, 'active');
    writeSessionFile(workspaceDir, availableId, 'active');
    const service = new SessionService(workspaceDir);
    const lease = await service.acquireSessionWriterLease(blockedId, {
      processKind: 'daemon',
      reclaimPolicy: 'never',
    });

    const result = await archiveDaemonSessions({
      sessionIds: [blockedId, availableId],
      service,
      bridge: { closeSession: vi.fn().mockResolvedValue(undefined) },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.archived).toEqual([availableId]);
    expect(result.errors[0]?.sessionId).toBe(blockedId);
    expect(result.errors[0]?.error).toBeInstanceOf(SessionWriterConflictError);
    await lease.release();
  });

  // 【補足】バッチの 1 件目（archivedId）の close 中に、別の保守操作が 2 件目（blockedId）の排他ロックを先取りする
  // 競合（gate race）を再現する。1 件目はアーカイブされ、2 件目だけが SessionArchivingError として
  // セッション単位で報告される（バッチ全体は失敗しない）ことを確認する。
  it('reports a gate race per session after another batch item was archived', async () => {
    const archivedId = '550e8400-e29b-41d4-a716-446655440023';
    const blockedId = '550e8400-e29b-41d4-a716-446655440024';
    writeSessionFile(workspaceDir, archivedId, 'active');
    writeSessionFile(workspaceDir, blockedId, 'active');
    const coordinator = new SessionArchiveCoordinator();
    let releaseBlocked!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseBlocked = resolve;
    });
    let competingMaintenance: Promise<void> | undefined;

    const result = await archiveDaemonSessions({
      sessionIds: [archivedId, blockedId],
      service: new SessionService(workspaceDir),
      bridge: {
        closeSession: vi.fn(async (sessionId) => {
          if (sessionId === archivedId) {
            // Attach before orchestration continues: an awaited pending
            // promise in finally must not be this rejection's first handler.
            //
            // 日本語
            // オーケストレーションが先へ進む前に catch を付けておく。finally の中で await される保留中の Promise が、
            // この reject の最初のハンドラーになってはならない（未処理の reject 警告を避けるため）。
            competingMaintenance = coordinator.runExclusiveMany(
              [blockedId],
              () => blocked,
            );
            competingMaintenance.catch(() => {});
          }
        }),
      },
      coordinator,
    });

    try {
      expect(result.archived).toEqual([archivedId]);
      expect(result.errors).toEqual([
        {
          sessionId: blockedId,
          error: expect.any(SessionArchivingError),
        },
      ]);
    } finally {
      releaseBlocked();
      await competingMaintenance;
    }
  });

  // 【補足】1 件の所在判定（getMaintainableSessionLocation）が失敗しても、その ID だけをエラーにして
  // 他のセッションのアーカイブは続行することを確認する。bind で元のメソッドを退避し、対象外の ID には本物を呼ぶ。
  it('keeps independent batch sessions moving when one classification fails', async () => {
    const failedId = '550e8400-e29b-41d4-a716-446655440019';
    const availableId = '550e8400-e29b-41d4-a716-446655440020';
    writeSessionFile(workspaceDir, availableId, 'active');
    const service = new SessionService(workspaceDir);
    const getLocation = service.getMaintainableSessionLocation.bind(service);
    const failure = new Error('classification failed');
    vi.spyOn(service, 'getMaintainableSessionLocation').mockImplementation(
      (sessionId) =>
        sessionId === failedId
          ? Promise.reject(failure)
          : getLocation(sessionId),
    );

    const result = await archiveDaemonSessions({
      sessionIds: [failedId, availableId],
      service,
      bridge: { closeSession: vi.fn().mockResolvedValue(undefined) },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.archived).toEqual([availableId]);
    expect(result.errors).toEqual([{ sessionId: failedId, error: failure }]);
  });

  // 【補足】稼働中セッションの close（エージェントの flush など）が失敗した場合は、
  // 書き込みリースを取得せず、ファイルも動かさないことを確認する（close できないまま書き換えると記録が壊れ得る）。
  it('does not acquire a lease or mutate when closing the owner fails', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440017';
    writeSessionFile(workspaceDir, sessionId, 'active');
    const service = new SessionService(workspaceDir);
    const acquire = vi.spyOn(service, 'acquireSessionWriterLease');
    const closeError = new Error('agent flush failed');

    const result = await archiveDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: { closeSession: vi.fn().mockRejectedValue(closeError) },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.archived).toEqual([]);
    expect(result.errors).toEqual([{ sessionId, error: closeError }]);
    expect(acquire).not.toHaveBeenCalled();
    expect(fs.existsSync(sessionPath(workspaceDir, sessionId, 'active'))).toBe(
      true,
    );
  });

  // 【補足】所在判定はリース取得前と取得後の 2 回行われ、後者（ロック内の再確認）の結果が採用されることを確認する。
  // 2 回目の判定の直前にファイルを archive 側へ移しておくと、結果は alreadyArchived になる。
  // 最後にリースを再取得できることで、リースが確実に解放されていることも確かめる。
  it('uses the classification made after acquiring the lease', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440010';
    writeSessionFile(workspaceDir, sessionId, 'active');
    const service = new SessionService(workspaceDir);
    const originalGetLocation =
      service.getMaintainableSessionLocation.bind(service);
    let classifications = 0;
    vi.spyOn(service, 'getMaintainableSessionLocation').mockImplementation(
      async (id) => {
        classifications++;
        if (classifications === 2) {
          fs.mkdirSync(
            path.dirname(sessionPath(workspaceDir, id, 'archived')),
            { recursive: true },
          );
          fs.renameSync(
            sessionPath(workspaceDir, id, 'active'),
            sessionPath(workspaceDir, id, 'archived'),
          );
        }
        return originalGetLocation(id);
      },
    );

    const result = await archiveDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: { closeSession: vi.fn().mockResolvedValue(undefined) },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result).toEqual({
      archived: [],
      alreadyArchived: [sessionId],
      resolvedConflicts: [],
      notFound: [],
      errors: [],
    });
    const reacquired = await service.acquireSessionWriterLease(sessionId, {
      processKind: 'daemon',
      reclaimPolicy: 'never',
    });
    await reacquired.release();
  });

  // 【補足】active/archive の重複がある場合、resolveConflicts 指定なしではリースを取らずにエラーにする。
  it('does not lock an active/archive conflict', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440016';
    writeSessionFile(workspaceDir, sessionId, 'active');
    writeSessionFile(workspaceDir, sessionId, 'archived');
    const service = new SessionService(workspaceDir);
    const acquire = vi.spyOn(service, 'acquireSessionWriterLease');

    const result = await archiveDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: { closeSession: vi.fn().mockResolvedValue(undefined) },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.archived).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(acquire).not.toHaveBeenCalled();
  });

  // 【補足】resolveConflicts: true なら重複を修復する。アーカイブ時は archive 側のコピーを残し（バイト列が不変）、
  // active 側を消す。結果は archived と resolvedConflicts の両方に載る。
  it('repairs an active/archive conflict by keeping the archived copy', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440116';
    writeSessionFile(workspaceDir, sessionId, 'active');
    writeSessionFile(workspaceDir, sessionId, 'archived');
    const archivedPath = sessionPath(workspaceDir, sessionId, 'archived');
    const archivedBytes = fs.readFileSync(archivedPath);

    const result = await archiveDaemonSessions({
      sessionIds: [sessionId],
      service: new SessionService(workspaceDir),
      bridge: { closeSession: vi.fn().mockResolvedValue(undefined) },
      coordinator: new SessionArchiveCoordinator(),
      resolveConflicts: true,
    });

    expect(result).toMatchObject({
      archived: [sessionId],
      resolvedConflicts: [sessionId],
      errors: [],
    });
    expect(fs.existsSync(sessionPath(workspaceDir, sessionId, 'active'))).toBe(
      false,
    );
    expect(fs.readFileSync(archivedPath)).toEqual(archivedBytes);
  });

  // 【補足】ファイル移動とタスク更新が済んだ後にリース解放が失敗（SessionWriterLostError）した場合、
  // 成功（archived）とは報告せずエラーにするが、スケジュールタスクは実際に適用されたアーカイブ状態
  // （enabled=false）に合わせて整合させておくことを確認する。release のスタブ内で、解放時点で
  // 既にタスクが無効化済みであることも検証している。
  it('does not report success after release fails but reconciles the task to the applied archive', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440006';
    writeSessionFile(workspaceDir, sessionId, 'active');
    await updateCronTasks(workspaceDir, () => [
      {
        id: 'bound',
        cron: '0 9 * * *',
        prompt: 'p',
        recurring: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: null,
        sessionId,
      },
    ]);
    const service = new SessionService(workspaceDir);
    const release = vi.fn(async () => {
      expect((await readCronTasks(workspaceDir))[0]?.enabled).toBe(false);
      throw new SessionWriterLostError();
    });
    // 【補足】acquireSessionWriterLease をスタブにし、必要なメソッドだけを持つ偽リースを返す
    // （`as unknown as SessionWriterLease` は部分的なオブジェクトを型に合わせる二段キャスト）。
    vi.spyOn(service, 'acquireSessionWriterLease').mockResolvedValue({
      assertOwnedAndUnchanged: vi.fn().mockResolvedValue(undefined),
      assertCleanupOwned: vi.fn(),
      release,
    } as unknown as SessionWriterLease);

    const result = await archiveDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: { closeSession: vi.fn().mockResolvedValue(undefined) },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.archived).toEqual([]);
    expect(result.errors[0]?.error).toBeInstanceOf(SessionWriterLostError);
    expect(
      fs.existsSync(sessionPath(workspaceDir, sessionId, 'archived')),
    ).toBe(true);
    expect((await readCronTasks(workspaceDir))[0]?.enabled).toBe(false);
    expect(release).toHaveBeenCalledOnce();
  });

  // 【補足】cron ファイルのパスにディレクトリを作ってタスク更新を失敗させても、アーカイブ自体は成功し、
  // リースは確実に解放される（再取得できる）ことを確認する。
  it('releases the lease when scheduled-task reconciliation fails', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440018';
    writeSessionFile(workspaceDir, sessionId, 'active');
    fs.mkdirSync(getCronFilePath(workspaceDir), { recursive: true });
    const service = new SessionService(workspaceDir);

    const result = await archiveDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: { closeSession: vi.fn().mockResolvedValue(undefined) },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.archived).toEqual([sessionId]);
    const reacquired = await service.acquireSessionWriterLease(sessionId, {
      processKind: 'daemon',
      reclaimPolicy: 'never',
    });
    await reacquired.release();
  });

  // 【補足】ランタイムのルート（runtimeBaseDir）が複数あるとき、選択されたランタイム（secondary）の
  // 会話記録とロックだけを見ることを確認する。primary 側で同じ ID のリースが保持されていても影響されず、
  // secondary 側のファイルだけがアーカイブされる。
  it('checks only the selected runtime root for transcripts and locks', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440007';
    const primaryRuntime = path.join(runtimeDir, 'primary');
    const secondaryRuntime = path.join(runtimeDir, 'secondary');
    writeSessionFile(
      workspaceDir,
      sessionId,
      'active',
      workspaceDir,
      secondaryRuntime,
    );
    const primaryService = new SessionService(workspaceDir, {
      runtimeBaseDir: primaryRuntime,
    });
    const primaryLease = await primaryService.acquireSessionWriterLease(
      sessionId,
      {
        processKind: 'daemon',
        reclaimPolicy: 'never',
      },
    );

    const result = await archiveDaemonSessions({
      sessionIds: [sessionId],
      service: new SessionService(workspaceDir, {
        runtimeBaseDir: secondaryRuntime,
      }),
      bridge: { closeSession: vi.fn().mockResolvedValue(undefined) },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.archived).toEqual([sessionId]);
    expect(
      fs.existsSync(
        sessionPath(workspaceDir, sessionId, 'archived', secondaryRuntime),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        sessionPath(workspaceDir, sessionId, 'active', primaryRuntime),
      ),
    ).toBe(false);
    await primaryLease.release();
  });

  // 【補足】コーディネーターが停止のため封印された後は DaemonDrainingError で拒否し、ファイルは動かさない。
  it('rejects with DaemonDrainingError after the coordinator is sealed', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440080';
    writeSessionFile(workspaceDir, sessionId, 'active');
    const coordinator = new SessionArchiveCoordinator();
    await coordinator.sealMaintenanceAndWait();

    await expect(
      archiveDaemonSessions({
        sessionIds: [sessionId],
        service: new SessionService(workspaceDir),
        bridge: { closeSession: vi.fn().mockResolvedValue(undefined) },
        coordinator,
      }),
    ).rejects.toThrow(DaemonDrainingError);
    expect(fs.existsSync(sessionPath(workspaceDir, sessionId, 'active'))).toBe(
      true,
    );
  });

  // 【補足】会話記録は既にアーカイブ済みなのに、紐づくタスクが有効のまま取り残されている場合、
  // alreadyArchived を返しつつタスクを enabled=false・disabledByArchive=true に修復することを確認する。
  // disabledByArchive は「アーカイブによって止めた」印で、解除時に再有効化してよいかの判断に使われる。
  it('recovers an enabled task whose session is already archived', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440063';
    writeSessionFile(workspaceDir, sessionId, 'archived');
    await updateCronTasks(workspaceDir, () => [
      {
        id: 'stranded',
        cron: '0 9 * * *',
        prompt: 'p',
        recurring: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: null,
        sessionId,
      },
    ]);

    const result = await archiveDaemonSessions({
      sessionIds: [sessionId],
      service: new SessionService(workspaceDir),
      bridge: { closeSession: vi.fn().mockResolvedValue(undefined) },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.alreadyArchived).toEqual([sessionId]);
    const stranded = (await readCronTasks(workspaceDir)).find(
      (task) => task.id === 'stranded',
    );
    expect(stranded!.enabled).toBe(false);
    expect(stranded!.disabledByArchive).toBe(true);
  });
});

// 【補足】unarchiveDaemonSessions（一括アーカイブ解除）の検証。archive から active への移動、
// 既に active な ID のサイドカー整合、プロンプト台帳（ledger）のマージ、重複修復、
// タスクの再有効化などを確認する（archiveDaemonSessions とほぼ対称）。
describe('unarchiveDaemonSessions', () => {
  let runtimeDir: string;
  let workspaceDir: string;

  // 【補足】テストごとに一時ランタイムディレクトリとワークスペースを作り、Storage の保存先を差し替える。
  beforeEach(() => {
    runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-archive-test-'));
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-workspace-'));
    Storage.setRuntimeBaseDir(runtimeDir);
  });

  // 【補足】保存先を既定に戻し、一時ディレクトリとスパイを片付ける。
  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // 【補足】重複 ID は 1 回だけ処理され、archived → unarchived、active → alreadyActive、無し → notFound に分類される。
  // リースは archived と active の 2 件で取られる（既に active でもサイドカー整合のためロックする）。
  it('deduplicates ids and locks already active ids for reconciliation', async () => {
    const archivedId = '550e8400-e29b-41d4-a716-446655440011';
    const activeId = '550e8400-e29b-41d4-a716-446655440012';
    const missingId = '550e8400-e29b-41d4-a716-446655440013';
    writeSessionFile(workspaceDir, archivedId, 'archived');
    writeSessionFile(workspaceDir, activeId, 'active');
    const service = new SessionService(workspaceDir);
    const acquire = vi.spyOn(service, 'acquireSessionWriterLease');
    const result = await unarchiveDaemonSessions({
      sessionIds: [archivedId, activeId, missingId, archivedId],
      service,
      coordinator: new SessionArchiveCoordinator(),
    });
    expect(result).toEqual({
      unarchived: [archivedId],
      alreadyActive: [activeId],
      resolvedConflicts: [],
      notFound: [missingId],
      errors: [],
    });
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(sessionPath(workspaceDir, archivedId, 'active'))).toBe(
      true,
    );
    expect(
      fs.existsSync(sessionPath(workspaceDir, archivedId, 'archived')),
    ).toBe(false);
  });

  // 【補足】会話記録は active にある（先頭行が壊れていても）が、サイドカーが archive 側に取り残されている場合、
  // alreadyActive を返す前にサイドカーを active 側へ戻すことを確認する。
  it('reconciles stranded sidecars before returning already active', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440113';
    writeSessionFile(workspaceDir, sessionId, 'active');
    fs.writeFileSync(
      sessionPath(workspaceDir, sessionId, 'active'),
      '{"uuid":"torn-head"',
    );
    const service = new SessionService(workspaceDir);
    const sidecars = await writeLifecycleSidecars(
      service,
      sessionId,
      'archived',
    );

    const result = await unarchiveDaemonSessions({
      sessionIds: [sessionId],
      service,
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result).toMatchObject({
      alreadyActive: [sessionId],
      errors: [],
    });
    await expectLifecycleSidecarsMoved(sidecars, 'active');
  });

  // 【補足】プロンプト台帳（prompt ledger: プロンプトの実行状態を追記する JSONL）が両側にある場合、
  // archive 側の古いレコード（at=1, in_flight）を前に、active 側の新しいレコード（at=2, completed）を後ろに
  // 並べて 1 つにマージすることを確認する。順序が逆だと p1 が「実行中のまま宙ぶらりん（dangling）」と誤判定される。
  it('keeps archived ledger records before newer active records during reconciliation', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440114';
    writeSessionFile(workspaceDir, sessionId, 'active');
    const service = new SessionService(workspaceDir);
    const activeLedger = service.getPromptLedgerPath(sessionId);
    const archivedPr = service.getPrSessionPathForArchiveState(
      sessionId,
      'archived',
    );
    const archivedLedger = path.join(
      path.dirname(archivedPr),
      `${sessionId}.ledger.jsonl`,
    );
    fs.mkdirSync(path.dirname(activeLedger), { recursive: true });
    fs.mkdirSync(path.dirname(archivedLedger), { recursive: true });
    fs.writeFileSync(
      archivedLedger,
      '{"v":1,"promptId":"p1","state":"in_flight","at":1}\n',
    );
    fs.writeFileSync(
      activeLedger,
      '{"v":1,"promptId":"p1","terminal":"completed","at":2}\n',
    );

    const result = await unarchiveDaemonSessions({
      sessionIds: [sessionId],
      service,
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result).toMatchObject({
      alreadyActive: [sessionId],
      errors: [],
    });
    const records = readPromptLedgerRecords(activeLedger);
    expect(records.map((record) => record.at)).toEqual([1, 2]);
    expect(danglingInFlightPromptIds(records)).toEqual([]);
    expect(fs.existsSync(archivedLedger)).toBe(false);
  });

  // 【補足】マージ結果の書き込みが失敗（ENOSPC を注入）した場合でも、active 側・archive 側の台帳を
  // どちらも元のまま保持し、データを失わないことを確認する。
  it('preserves both ledger halves when reconciliation cannot commit the merge', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440115';
    writeSessionFile(workspaceDir, sessionId, 'active');
    const warnings: string[] = [];
    const service = new SessionService(workspaceDir, {
      onWarning: (message) => warnings.push(message),
    });
    const activeLedger = service.getPromptLedgerPath(sessionId);
    const archivedPr = service.getPrSessionPathForArchiveState(
      sessionId,
      'archived',
    );
    const archivedLedger = path.join(
      path.dirname(archivedPr),
      `${sessionId}.ledger.jsonl`,
    );
    const activeContents =
      '{"v":1,"promptId":"p1","terminal":"completed","at":2}\n';
    fs.mkdirSync(path.dirname(activeLedger), { recursive: true });
    fs.mkdirSync(path.dirname(archivedLedger), { recursive: true });
    fs.writeFileSync(
      archivedLedger,
      '{"v":1,"promptId":"p1","state":"in_flight","at":1}\n',
    );
    fs.writeFileSync(activeLedger, activeContents, { mode: 0o600 });

    // 【補足】fs.writeFileSync を差し替え、active 台帳（または一時ファイル）への書き込み時だけ
    // 先頭 32 バイトだけ書いてから ENOSPC を投げる（書きかけで失敗する状況を再現）。
    // syncBuiltinESMExports() は、CommonJS 側の fs への変更を ESM の名前付き import にも反映させる Node.js の関数。
    const writeFileSync = fs.writeFileSync.bind(fs);
    const writeSpy = vi
      .spyOn(fs, 'writeFileSync')
      .mockImplementation((file, data, options) => {
        const filePath = file.toString();
        if (
          filePath === activeLedger ||
          (filePath.startsWith(`${activeLedger}.`) && filePath.endsWith('.tmp'))
        ) {
          writeFileSync(file, String(data).slice(0, 32), options);
          const error = new Error('ENOSPC: injected ledger write failure');
          (error as NodeJS.ErrnoException).code = 'ENOSPC';
          throw error;
        }
        return writeFileSync(file, data, options);
      });
    syncBuiltinESMExports();

    let result: Awaited<ReturnType<typeof unarchiveDaemonSessions>>;
    try {
      result = await unarchiveDaemonSessions({
        sessionIds: [sessionId],
        service,
        coordinator: new SessionArchiveCoordinator(),
      });
    } finally {
      writeSpy.mockRestore();
      syncBuiltinESMExports();
    }

    // 【補足】マージに失敗しても会話記録の解除自体は成功扱い（alreadyActive）で、active 台帳は元の内容のまま、
    // archive 台帳も残り、警告が 1 件（'failed to move prompt ledger'）出ることを確認する。
    expect(result).toMatchObject({
      alreadyActive: [sessionId],
      errors: [],
    });
    expect(fs.readFileSync(activeLedger, 'utf8')).toBe(activeContents);
    expect(fs.existsSync(archivedLedger)).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('failed to move prompt ledger');
  });

  // 【補足】大文字・小文字の綴り違いを同じ ID として 1 回だけアーカイブ解除することを確認する。
  it('collapses case-variant spellings in one batch to a single unarchive', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440111';
    writeSessionFile(workspaceDir, sessionId, 'archived');

    const result = await unarchiveDaemonSessions({
      sessionIds: [sessionId.toUpperCase(), sessionId],
      service: new SessionService(workspaceDir),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result).toEqual({
      unarchived: [sessionId],
      alreadyActive: [],
      resolvedConflicts: [],
      notFound: [],
      errors: [],
    });
    expect(fs.existsSync(sessionPath(workspaceDir, sessionId, 'active'))).toBe(
      true,
    );
    expect(
      fs.existsSync(sessionPath(workspaceDir, sessionId, 'archived')),
    ).toBe(false);
  });

  // 【補足】resolveConflicts: true のアーカイブ解除では、active 側のコピーを残し（バイト列が不変）、archive 側を消して重複を修復する。
  it('repairs an active/archive conflict by keeping the active copy', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440117';
    writeSessionFile(workspaceDir, sessionId, 'active');
    writeSessionFile(workspaceDir, sessionId, 'archived');
    const activePath = sessionPath(workspaceDir, sessionId, 'active');
    const activeBytes = fs.readFileSync(activePath);

    const result = await unarchiveDaemonSessions({
      sessionIds: [sessionId],
      service: new SessionService(workspaceDir),
      coordinator: new SessionArchiveCoordinator(),
      resolveConflicts: true,
    });

    expect(result).toMatchObject({
      unarchived: [sessionId],
      resolvedConflicts: [sessionId],
      errors: [],
    });
    expect(fs.readFileSync(activePath)).toEqual(activeBytes);
    expect(
      fs.existsSync(sessionPath(workspaceDir, sessionId, 'archived')),
    ).toBe(false);
  });

  // 【補足】他の書き込み者がリースを保持している間はアーカイブ解除せず、SessionWriterConflictError を報告する。
  it('does not unarchive while another writer holds the lease', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440015';
    writeSessionFile(workspaceDir, sessionId, 'archived');
    const service = new SessionService(workspaceDir);
    const lease = await service.acquireSessionWriterLease(sessionId, {
      processKind: 'daemon',
      reclaimPolicy: 'never',
    });

    const result = await unarchiveDaemonSessions({
      sessionIds: [sessionId],
      service,
      coordinator: new SessionArchiveCoordinator(),
    });
    expect(result.unarchived).toEqual([]);
    expect(result.errors[0]?.error).toBeInstanceOf(SessionWriterConflictError);
    expect(
      fs.existsSync(sessionPath(workspaceDir, sessionId, 'archived')),
    ).toBe(true);

    await lease.release();
  });

  // 【補足】同じ ID を重複して渡し、SessionService.unarchiveSessions が失敗した場合でも、
  // エラーは ID ごとに 1 件だけ報告され、リースは解放されている（再取得できる）ことを確認する。
  it('reports a single error per archived id when unarchive batch fails', async () => {
    const archivedId = '550e8400-e29b-41d4-a716-446655440014';
    writeSessionFile(workspaceDir, archivedId, 'archived');
    const service = new SessionService(workspaceDir);
    const failure = new Error('unarchive failed');
    vi.spyOn(service, 'unarchiveSessions').mockRejectedValue(failure);

    const result = await unarchiveDaemonSessions({
      sessionIds: [archivedId, archivedId],
      service,
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result).toEqual({
      unarchived: [],
      alreadyActive: [],
      resolvedConflicts: [],
      notFound: [],
      errors: [{ sessionId: archivedId, error: failure }],
    });
    const reacquired = await service.acquireSessionWriterLease(archivedId, {
      processKind: 'daemon',
      reclaimPolicy: 'never',
    });
    await reacquired.release();
  });

  // 【補足】1 件の所在判定が失敗しても、他のセッションのアーカイブ解除は続行することを確認する。
  it('keeps independent unarchive sessions moving when one classification fails', async () => {
    const failedId = '550e8400-e29b-41d4-a716-446655440021';
    const availableId = '550e8400-e29b-41d4-a716-446655440022';
    writeSessionFile(workspaceDir, availableId, 'archived');
    const service = new SessionService(workspaceDir);
    const getLocation = service.getMaintainableSessionLocation.bind(service);
    const failure = new Error('classification failed');
    vi.spyOn(service, 'getMaintainableSessionLocation').mockImplementation(
      (sessionId) =>
        sessionId === failedId
          ? Promise.reject(failure)
          : getLocation(sessionId),
    );

    const result = await unarchiveDaemonSessions({
      sessionIds: [failedId, availableId],
      service,
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.unarchived).toEqual([availableId]);
    expect(result.errors).toEqual([{ sessionId: failedId, error: failure }]);
  });

  // 【補足】1 件目の所在判定の途中で、別の保守操作が 2 件目の排他ロックを先取りする競合を再現する。
  // 1 件目は解除され、2 件目だけが SessionArchivingError としてセッション単位で報告されることを確認する。
  it('reports a gate race per session after another batch item was unarchived', async () => {
    const unarchivedId = '550e8400-e29b-41d4-a716-446655440025';
    const blockedId = '550e8400-e29b-41d4-a716-446655440026';
    writeSessionFile(workspaceDir, unarchivedId, 'archived');
    writeSessionFile(workspaceDir, blockedId, 'archived');
    const service = new SessionService(workspaceDir);
    const getLocation = service.getMaintainableSessionLocation.bind(service);
    const coordinator = new SessionArchiveCoordinator();
    let releaseBlocked!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseBlocked = resolve;
    });
    let competingMaintenance: Promise<void> | undefined;
    vi.spyOn(service, 'getMaintainableSessionLocation').mockImplementation(
      (sessionId) => {
        if (sessionId === unarchivedId && !competingMaintenance) {
          competingMaintenance = coordinator.runExclusiveMany(
            [blockedId],
            () => blocked,
          );
        }
        return getLocation(sessionId);
      },
    );

    const result = await unarchiveDaemonSessions({
      sessionIds: [unarchivedId, blockedId],
      service,
      coordinator,
    });

    try {
      expect(result.unarchived).toEqual([unarchivedId]);
      expect(result.errors).toEqual([
        {
          sessionId: blockedId,
          error: expect.any(SessionArchivingError),
        },
      ]);
    } finally {
      releaseBlocked();
      await competingMaintenance;
    }
  });

  // 【補足】アーカイブで一時停止された（disabledByArchive=true の）タスクは、アーカイブ解除で再び有効になり、
  // disabledByArchive フラグが消えることを確認する。
  it('re-enables an archive-disabled task bound to the unarchived session', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440060';
    writeSessionFile(workspaceDir, sessionId, 'archived');
    await updateCronTasks(workspaceDir, () => [
      {
        id: 'bound',
        cron: '0 9 * * *',
        prompt: 'p',
        recurring: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: 1000,
        sessionId,
        enabled: false,
        disabledByArchive: true, // paused when the session was archived （セッションのアーカイブ時に一時停止されたもの）
      },
    ]);

    const result = await unarchiveDaemonSessions({
      sessionIds: [sessionId],
      service: new SessionService(workspaceDir),
      coordinator: new SessionArchiveCoordinator(),
    });
    expect(result.unarchived).toEqual([sessionId]);

    const bound = (await readCronTasks(workspaceDir)).find(
      (t) => t.id === 'bound',
    );
    expect(bound!.enabled).toBe(true); // resumed with its session （セッションと一緒に再開される）
    expect(bound!.disabledByArchive).toBeUndefined(); // flag cleared （フラグが消去される）
  });

  // 【補足】既に active なセッションに取り残されたタスクも、アーカイブ解除の呼び出しで回復できることを確認する。
  it('recovers a stranded task on an ALREADY-active session', async () => {
    // A task left `{enabled:false, disabledByArchive:true}` by a prior FAILED
    // enable, whose session is already active, is otherwise unrecoverable
    // (PATCH-enable 409s, keepalive skips it). Re-unarchiving the active session
    // must reconcile it, since enableTasksForSessions also runs for alreadyActive.
    //
    // 日本語
    // 過去の再有効化が「失敗」したために `{enabled:false, disabledByArchive:true}` のまま残ったタスクで、
    // そのセッションが既に active な場合、他に回復手段がない（PATCH で有効化しようとすると 409 になり、
    // keepalive もそれを飛ばす）。enableTasksForSessions は alreadyActive に対しても実行されるので、
    // active なセッションを再度アーカイブ解除すればこのタスクを整合させられなければならない。
    const sessionId = '550e8400-e29b-41d4-a716-446655440062';
    writeSessionFile(workspaceDir, sessionId, 'active'); // NOT archived （アーカイブ済みではない）
    await updateCronTasks(workspaceDir, () => [
      {
        id: 'stranded',
        cron: '0 9 * * *',
        prompt: 'p',
        recurring: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: 1000,
        sessionId,
        enabled: false,
        disabledByArchive: true,
      },
    ]);

    const result = await unarchiveDaemonSessions({
      sessionIds: [sessionId],
      service: new SessionService(workspaceDir),
      coordinator: new SessionArchiveCoordinator(),
    });
    expect(result.alreadyActive).toEqual([sessionId]); // was already active （もともと active だった）

    const stranded = (await readCronTasks(workspaceDir)).find(
      (t) => t.id === 'stranded',
    );
    expect(stranded!.enabled).toBe(true); // recovered （回復した）
    expect(stranded!.disabledByArchive).toBeUndefined();
  });

  // 【補足】コーディネーターが封印された後は DaemonDrainingError で拒否し、ファイルは archive に残ったまま。
  it('rejects with DaemonDrainingError after the coordinator is sealed', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440081';
    writeSessionFile(workspaceDir, sessionId, 'archived');
    const coordinator = new SessionArchiveCoordinator();
    await coordinator.sealMaintenanceAndWait();

    await expect(
      unarchiveDaemonSessions({
        sessionIds: [sessionId],
        service: new SessionService(workspaceDir),
        coordinator,
      }),
    ).rejects.toThrow(DaemonDrainingError);
    expect(
      fs.existsSync(sessionPath(workspaceDir, sessionId, 'archived')),
    ).toBe(true);
  });
});

// 【補足】deleteDaemonSessions（一括削除）の検証。会話記録の削除、添付ファイルの後始末、
// 紐づくタスクの削除、リース競合時のエラー文言、孤児（orphan）セッションの削除可否などを確認する。
// 削除の errors はエラーオブジェクトではなくメッセージ文字列で返る点がアーカイブ系と異なる。
describe('deleteDaemonSessions', () => {
  let runtimeDir: string;
  let workspaceDir: string;

  // 【補足】テストごとに一時ランタイムディレクトリとワークスペースを作り、Storage の保存先を差し替える。
  beforeEach(() => {
    runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-archive-test-'));
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-workspace-'));
    Storage.setRuntimeBaseDir(runtimeDir);
  });

  // 【補足】保存先を既定に戻し、一時ディレクトリとスパイを片付ける。
  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // 【補足】綴りが完全一致する active/archive の重複は、リースを 1 回だけ取って両方のコピーを削除することを確認する。
  it('deletes both copies of an exact active/archive conflict', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440069';
    writeSessionFile(workspaceDir, sessionId, 'active');
    writeSessionFile(workspaceDir, sessionId, 'archived');
    const service = new SessionService(workspaceDir);
    const acquire = vi.spyOn(service, 'acquireSessionWriterLease');

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: {
        closeSession: vi.fn().mockResolvedValue(undefined),
        deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
      },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result).toEqual({
      removed: [sessionId],
      notFound: [],
      errors: [],
    });
    expect(acquire).toHaveBeenCalledOnce();
    expect(fs.existsSync(sessionPath(workspaceDir, sessionId, 'active'))).toBe(
      false,
    );
    expect(
      fs.existsSync(sessionPath(workspaceDir, sessionId, 'archived')),
    ).toBe(false);
  });

  // 【補足】削除したセッションに紐づくタスクは削除され、無関係なタスクは残ること、
  // 添付ファイル削除（deleteSessionAttachments）がそのセッション ID で呼ばれることを確認する。
  it('removes a scheduled task bound to the deleted session', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440070';
    writeSessionFile(workspaceDir, sessionId, 'active');
    await updateCronTasks(workspaceDir, () => [
      {
        id: 'bound',
        cron: '0 9 * * *',
        prompt: 'p',
        recurring: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: null,
        sessionId,
      },
      {
        id: 'other',
        cron: '0 9 * * *',
        prompt: 'p',
        recurring: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: null,
      },
    ]);

    const deleteSessionAttachments = vi.fn().mockResolvedValue(undefined);
    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service: new SessionService(workspaceDir),
      bridge: {
        closeSession: vi.fn().mockResolvedValue(undefined),
        deleteSessionAttachments,
      },
      coordinator: new SessionArchiveCoordinator(),
    });
    expect(result.removed).toEqual([sessionId]);
    expect(deleteSessionAttachments).toHaveBeenCalledWith(sessionId);

    const ids = (await readCronTasks(workspaceDir)).map((t) => t.id).sort();
    expect(ids).toEqual(['other']); // bound task deleted, unbound survives （紐づくタスクは削除され、紐づかないタスクは残る）
  });

  // 【補足】cron ファイルをディレクトリに置き換えてタスク更新を失敗させる。会話記録の削除は成功（removed）しつつ
  // 'Scheduled task lifecycle update failed.' が errors に載ること、cron ファイルを元に戻して再試行すると
  // 会話記録は既に無い（notFound）がタスクの後始末は完了する（タスクが空になる）ことを確認する。
  it('repairs task maintenance on retry after deleting the transcript', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440171';
    writeSessionFile(workspaceDir, sessionId, 'active');
    await updateCronTasks(workspaceDir, () => [
      {
        id: 'bound',
        cron: '0 9 * * *',
        prompt: 'p',
        recurring: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: null,
        sessionId,
      },
    ]);
    const cronFile = getCronFilePath(workspaceDir);
    const cronContents = fs.readFileSync(cronFile);
    fs.rmSync(cronFile);
    fs.mkdirSync(cronFile);
    const deleteSessionAttachments = vi.fn().mockResolvedValue(undefined);

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service: new SessionService(workspaceDir),
      bridge: {
        closeSession: vi.fn().mockResolvedValue(undefined),
        deleteSessionAttachments,
      },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(result.errors).toEqual([
      {
        sessionId,
        error: 'Scheduled task lifecycle update failed.',
      },
    ]);
    expect(deleteSessionAttachments).toHaveBeenCalledWith(sessionId);

    fs.rmSync(cronFile, { recursive: true, force: true });
    fs.writeFileSync(cronFile, cronContents);

    const retry = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service: new SessionService(workspaceDir),
      bridge: {
        closeSession: vi.fn().mockResolvedValue(undefined),
        deleteSessionAttachments,
      },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(retry).toEqual({
      removed: [],
      notFound: [sessionId],
      errors: [],
    });
    expect(await readCronTasks(workspaceDir)).toEqual([]);
  });

  // 【補足】大文字・小文字の綴り違いを同じ ID として 1 回だけ削除することを確認する。
  it('collapses case-variant spellings in one batch to a single delete', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440170';
    writeSessionFile(workspaceDir, sessionId, 'active');
    const closeSession = vi.fn().mockResolvedValue(undefined);

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId.toUpperCase(), sessionId],
      service: new SessionService(workspaceDir),
      bridge: {
        closeSession,
        deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
      },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result).toEqual({
      removed: [sessionId],
      notFound: [],
      errors: [],
    });
    expect(closeSession).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(sessionPath(workspaceDir, sessionId, 'active'))).toBe(
      false,
    );
  });

  // 【補足】他の書き込み者（別の Qwen プロセス）がリースを保持していれば削除せず、
  // 利用者向けの文言 'This session is already open in another Qwen process.' を返すことを確認する。
  it('does not delete while another writer holds the lease', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440071';
    writeSessionFile(workspaceDir, sessionId, 'active');
    const service = new SessionService(workspaceDir);
    const lease = await service.acquireSessionWriterLease(sessionId, {
      processKind: 'daemon',
      reclaimPolicy: 'never',
    });

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: {
        closeSession: vi.fn().mockResolvedValue(undefined),
        deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
      },
      coordinator: new SessionArchiveCoordinator(),
    });
    expect(result.removed).toEqual([]);
    expect(result.errors).toEqual([
      {
        sessionId,
        error: 'This session is already open in another Qwen process.',
      },
    ]);
    expect(fs.existsSync(sessionPath(workspaceDir, sessionId, 'active'))).toBe(
      true,
    );

    await lease.release();
  });

  // 【補足】添付ファイルの後始末が 1 回目だけ失敗するようにし、失敗は errors に報告され removed に載らないこと、
  // 同じパラメータでの 2 回目（冪等な再試行）は成功することを確認する。
  it('reports attachment cleanup failures and allows an idempotent retry', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440075';
    writeSessionFile(workspaceDir, sessionId, 'active');
    const deleteSessionAttachments = vi
      .fn()
      .mockRejectedValueOnce(new Error('cleanup failed'))
      .mockResolvedValue(undefined);
    const params = {
      sessionIds: [sessionId],
      service: new SessionService(workspaceDir),
      bridge: {
        closeSession: vi.fn().mockResolvedValue(undefined),
        deleteSessionAttachments,
      },
      coordinator: new SessionArchiveCoordinator(),
    };

    await expect(deleteDaemonSessions(params)).resolves.toEqual({
      removed: [],
      notFound: [],
      errors: [{ sessionId, error: 'cleanup failed' }],
    });
    await expect(deleteDaemonSessions(params)).resolves.toEqual({
      removed: [],
      notFound: [sessionId],
      errors: [],
    });
    expect(deleteSessionAttachments).toHaveBeenCalledTimes(2);
  });

  // 【補足】削除バッチの 1 件目の close 中に、別の保守操作が 2 件目の排他ロックを先取りする競合を再現する。
  // 1 件目は削除され、2 件目は 'is being archived or unarchived' を含むメッセージで報告され、ファイルは残ることを確認する。
  it('reports a gate race per session after another batch item was deleted', async () => {
    const removedId = '550e8400-e29b-41d4-a716-446655440073';
    const blockedId = '550e8400-e29b-41d4-a716-446655440074';
    writeSessionFile(workspaceDir, removedId, 'active');
    writeSessionFile(workspaceDir, blockedId, 'active');
    const coordinator = new SessionArchiveCoordinator();
    let releaseBlocked!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseBlocked = resolve;
    });
    let competingMaintenance: Promise<void> | undefined;

    try {
      const result = await deleteDaemonSessions({
        sessionIds: [removedId, blockedId],
        service: new SessionService(workspaceDir),
        bridge: {
          closeSession: vi.fn(async (sessionId) => {
            if (sessionId === removedId) {
              competingMaintenance = coordinator.runExclusiveMany(
                [blockedId],
                () => blocked,
              );
            }
          }),
          deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
        },
        coordinator,
      });

      expect(result.removed).toEqual([removedId]);
      expect(result.errors).toEqual([
        {
          sessionId: blockedId,
          error: expect.stringContaining('is being archived or unarchived'),
        },
      ]);
      expect(
        fs.existsSync(sessionPath(workspaceDir, removedId, 'active')),
      ).toBe(false);
      expect(
        fs.existsSync(sessionPath(workspaceDir, blockedId, 'active')),
      ).toBe(true);
    } finally {
      releaseBlocked();
      await competingMaintenance;
    }
  });

  // 【補足】deleteDaemonSessionIfOrphan（どのクライアントも接続していない孤児セッションの削除）の検証。
  // kill できず（false）、セッションの要約で clientCount=1＝新しい接続者がいる場合は削除を見送り（false を返す）、
  // リース取得も添付ファイル削除も行わないことを確認する。
  it('skips orphan deletion when a new owner attached', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440072';
    writeSessionFile(workspaceDir, sessionId, 'active');
    const service = new SessionService(workspaceDir);
    const acquire = vi.spyOn(service, 'acquireSessionWriterLease');
    const deleteSessionAttachments = vi.fn().mockResolvedValue(undefined);

    await expect(
      deleteDaemonSessionIfOrphan({
        sessionId,
        service,
        bridge: {
          killSession: vi.fn().mockResolvedValue(false),
          getSessionSummary: vi.fn(() => ({
            sessionId,
            workspaceCwd: workspaceDir,
            createdAt: new Date().toISOString(),
            clientCount: 1,
            hasActivePrompt: false,
          })),
          markSessionCatalogChanged: vi.fn(),
          deleteSessionAttachments,
        },
        coordinator: new SessionArchiveCoordinator(),
      }),
    ).resolves.toBe(false);
    expect(acquire).not.toHaveBeenCalled();
    expect(deleteSessionAttachments).not.toHaveBeenCalled();
    expect(fs.existsSync(sessionPath(workspaceDir, sessionId, 'active'))).toBe(
      true,
    );
  });

  // 【補足】kill は false でも、稼働中セッションが既に存在しない（getSessionSummary が SessionNotFoundError）なら
  // 永続化された孤児として削除し、カタログ変更通知と添付ファイル削除を 1 回ずつ行うことを確認する。
  it('deletes a persisted orphan when the live session is already gone', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440087';
    writeSessionFile(workspaceDir, sessionId, 'active');
    const service = new SessionService(workspaceDir);
    const markSessionCatalogChanged = vi.fn();
    const deleteSessionAttachments = vi.fn().mockResolvedValue(undefined);

    await expect(
      deleteDaemonSessionIfOrphan({
        sessionId,
        service,
        bridge: {
          killSession: vi.fn().mockResolvedValue(false),
          getSessionSummary: vi.fn(() => {
            throw new SessionNotFoundError(sessionId);
          }),
          markSessionCatalogChanged,
          deleteSessionAttachments,
        },
        coordinator: new SessionArchiveCoordinator(),
      }),
    ).resolves.toBe(true);
    expect(fs.existsSync(sessionPath(workspaceDir, sessionId, 'active'))).toBe(
      false,
    );
    expect(markSessionCatalogChanged).toHaveBeenCalledTimes(1);
    expect(deleteSessionAttachments).toHaveBeenCalledWith(sessionId);
  });

  // 【補足】コーディネーターが封印された後は DaemonDrainingError で拒否し、ファイルは残ったまま。
  it('rejects with DaemonDrainingError after the coordinator is sealed', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440082';
    writeSessionFile(workspaceDir, sessionId, 'active');
    const coordinator = new SessionArchiveCoordinator();
    await coordinator.sealMaintenanceAndWait();

    await expect(
      deleteDaemonSessions({
        sessionIds: [sessionId],
        service: new SessionService(workspaceDir),
        bridge: {
          closeSession: vi.fn().mockResolvedValue(undefined),
          deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
        },
        coordinator,
      }),
    ).rejects.toThrow(DaemonDrainingError);
    expect(fs.existsSync(sessionPath(workspaceDir, sessionId, 'active'))).toBe(
      true,
    );
  });

  // 【補足】killSession が true（稼働中セッションを終了できた）なら会話記録を削除し、
  // カタログ変更通知と添付ファイル削除がそれぞれ 1 回だけ行われることを確認する。
  it('deletes the transcript when killSession resolves true', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440083';
    writeSessionFile(workspaceDir, sessionId, 'active');
    const service = new SessionService(workspaceDir);
    const markSessionCatalogChanged = vi.fn();
    const deleteSessionAttachments = vi.fn().mockResolvedValue(undefined);

    await expect(
      deleteDaemonSessionIfOrphan({
        sessionId,
        service,
        bridge: {
          killSession: vi.fn().mockResolvedValue(true),
          getSessionSummary: vi.fn(),
          markSessionCatalogChanged,
          deleteSessionAttachments,
        },
        coordinator: new SessionArchiveCoordinator(),
      }),
    ).resolves.toBe(true);
    expect(fs.existsSync(sessionPath(workspaceDir, sessionId, 'active'))).toBe(
      false,
    );
    expect(markSessionCatalogChanged).toHaveBeenCalledTimes(1);
    // The reaped orphan is never looked up again; its attachment bytes must
    // go with the persisted row.
    //
    // 日本語
    // 回収（reap）した孤児は二度と参照されないので、その添付ファイルのデータは永続化された行（会話記録）と一緒に消さなければならない。
    expect(deleteSessionAttachments).toHaveBeenCalledTimes(1);
    expect(deleteSessionAttachments).toHaveBeenCalledWith(sessionId);
  });

  // 【補足】孤児削除の後にタスク更新が失敗しても（cron ファイルをディレクトリに置き換えて再現）、
  // 削除自体は成功として true を返し、カタログ変更通知も行われることを確認する。
  it('returns true when task maintenance fails after orphan deletion', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440086';
    writeSessionFile(workspaceDir, sessionId, 'active');
    await updateCronTasks(workspaceDir, () => [
      {
        id: 'bound',
        cron: '0 9 * * *',
        prompt: 'p',
        recurring: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: null,
        sessionId,
      },
    ]);
    const cronFile = getCronFilePath(workspaceDir);
    fs.rmSync(cronFile);
    fs.mkdirSync(cronFile);
    const markSessionCatalogChanged = vi.fn();

    await expect(
      deleteDaemonSessionIfOrphan({
        sessionId,
        service: new SessionService(workspaceDir),
        bridge: {
          killSession: vi.fn().mockResolvedValue(true),
          getSessionSummary: vi.fn(),
          markSessionCatalogChanged,
          deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
        },
        coordinator: new SessionArchiveCoordinator(),
      }),
    ).resolves.toBe(true);
    expect(fs.existsSync(sessionPath(workspaceDir, sessionId, 'active'))).toBe(
      false,
    );
    expect(markSessionCatalogChanged).toHaveBeenCalledTimes(1);
  });

  // 【補足】killSession が SessionNotFoundError を投げた（一度も稼働していない孤児）場合も会話記録を削除し、
  // カタログ変更通知を明示的に 1 回行うことを確認する。
  it('deletes the transcript when killSession throws SessionNotFoundError', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440084';
    writeSessionFile(workspaceDir, sessionId, 'active');
    const service = new SessionService(workspaceDir);
    const markSessionCatalogChanged = vi.fn();

    await expect(
      deleteDaemonSessionIfOrphan({
        sessionId,
        service,
        bridge: {
          killSession: vi
            .fn()
            .mockRejectedValue(new SessionNotFoundError(sessionId)),
          getSessionSummary: vi.fn(),
          markSessionCatalogChanged,
          deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
        },
        coordinator: new SessionArchiveCoordinator(),
      }),
    ).resolves.toBe(true);
    expect(fs.existsSync(sessionPath(workspaceDir, sessionId, 'active'))).toBe(
      false,
    );
    // Never-live orphan: no lifecycle choke point can fire, so the explicit
    // mark is the only catalog-version signal for this removal.
    //
    // 日本語
    // 一度も稼働していない孤児: セッションのライフサイクル上の通知点（choke point）が発火し得ないので、
    // この削除についてカタログのバージョン変更を知らせる手段は明示的な mark だけである。
    expect(markSessionCatalogChanged).toHaveBeenCalledTimes(1);
  });

  // 【補足】他の書き込み者がリースを保持していれば孤児削除は SessionWriterConflictError を投げ、ファイルは残る。
  it('throws when the lease is held by another writer', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440085';
    writeSessionFile(workspaceDir, sessionId, 'active');
    const service = new SessionService(workspaceDir);
    const lease = await service.acquireSessionWriterLease(sessionId, {
      processKind: 'daemon',
      reclaimPolicy: 'never',
    });

    await expect(
      deleteDaemonSessionIfOrphan({
        sessionId,
        service,
        bridge: {
          killSession: vi.fn().mockResolvedValue(true),
          getSessionSummary: vi.fn(),
          markSessionCatalogChanged: vi.fn(),
          deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
        },
        coordinator: new SessionArchiveCoordinator(),
      }),
    ).rejects.toThrow(SessionWriterConflictError);
    expect(fs.existsSync(sessionPath(workspaceDir, sessionId, 'active'))).toBe(
      true,
    );

    await lease.release();
  });
});

// 【補足】セッション削除（および一部アーカイブ/解除）に伴う git worktree（作業用チェックアウト）の後始末の検証。
// セッションごとの worktree サイドカー（どの worktree を使っているかの記録 JSON）とマーカーを用意し、
// 「本当にこのセッションだけが所有する worktree か」を厳密に判定したうえでチェックアウトとブランチを消すこと、
// 少しでも疑わしい（共有・他セッション名義・読めない・ワークスペース外など）ときは残して警告することを確認する。
// 作業内容（未コミット変更など）がある場合は、削除前にスナップショット（tar.gz）へ退避すること（P6 U3）も検証する。
describe('deleteDaemonSessions worktree cleanup', () => {
  let runtimeDir: string;
  let workspaceDir: string;
  let stderr: ReturnType<typeof spyOnStderr>;

  // 【補足】警告は process.stderr.write に出るので、それを捕まえて出力を抑止しつつ内容を検査できるようにする。
  function spyOnStderr() {
    return vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  }

  // 【補足】一時ディレクトリの作成・保存先差し替えに加え、ワークスペースを git リポジトリとして初期化する。
  beforeEach(() => {
    runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-archive-test-'));
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-workspace-'));
    Storage.setRuntimeBaseDir(runtimeDir);
    stderr = spyOnStderr();
    initGitRepo(workspaceDir);
  });

  // 【補足】保存先を既定に戻し、一時ディレクトリとスパイを片付ける。
  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // 【補足】後始末テスト用のブリッジのスタブ。liveSessionIds に含まれる ID だけを「稼働中」と見なし
  // （getSessionSummary が値を返す）、それ以外は SessionNotFoundError を投げる。
  const cleanupBridge = (liveSessionIds: string[] = []) => ({
    closeSession: vi.fn().mockResolvedValue(undefined),
    deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
    getSessionSummary: vi.fn((id: string) => {
      if (liveSessionIds.includes(id)) return {} as never;
      throw new SessionNotFoundError(id);
    }),
  });

  // 【補足】worktree 付きセッションを用意するヘルパー:
  // 1. `task-<ID 末尾4文字>` という slug で git worktree を追加する。
  // 2. options.record が false でなければ会話記録（active）を書く。
  // 3. worktree サイドカー JSON（slug, パス, ブランチ, 元の cwd, ワークスペース, 元の HEAD など）を書く。
  //    sidecarOverrides で任意の項目を上書きでき、不正値のテストに使う。
  // 4. worktree 内に所有者マーカーを書く（markerSessionId で別セッション名義にもできる）。
  function setupWorktreeSession(
    sessionId: string,
    options: {
      record?: boolean;
      sidecarOverrides?: Record<string, unknown>;
      markerSessionId?: string;
    } = {},
  ): { service: SessionService; slug: string; worktreePath: string } {
    const slug = `task-${sessionId.slice(-4)}`;
    const worktreePath = gitAddWorktree(workspaceDir, slug);
    if (options.record !== false) {
      writeSessionFile(workspaceDir, sessionId, 'active');
    }
    const service = new SessionService(workspaceDir);
    const sidecarPath = service.getWorktreeSessionPath(sessionId);
    fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
    fs.writeFileSync(
      sidecarPath,
      JSON.stringify({
        slug,
        worktreePath,
        worktreeBranch: `worktree-${slug}`,
        originalCwd: workspaceDir,
        workspaceCwd: workspaceDir,
        originalBranch: 'main',
        originalHeadCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: workspaceDir,
          encoding: 'utf8',
        }).trim(),
        ...options.sidecarOverrides,
      }),
    );
    writeWorktreeMarker(worktreePath, options.markerSessionId ?? sessionId);
    return { service, slug, worktreePath };
  }

  // 【補足】これまでに stderr へ出た出力をすべて連結して返す（警告文言の検査用）。
  function warnings(): string {
    return stderr.mock.calls.map((call) => String(call[0])).join('');
  }

  // P6 U3: pin the archive-and-delete arm, then prove the actual user bytes
  // are readable from that archive — surviving the checkout cannot satisfy it.
  //
  // 日本語
  // P6 U3（docs/design/2026-11-17-worktree-retention-snapshots.md の「削除時はスナップショットしてから削除」）:
  // 「アーカイブして削除する」分岐を通ったことを固定し、さらにユーザーの実データがそのアーカイブから
  // 読み出せることを証明する。チェックアウトが残っているだけではこの条件を満たせない。
  // 【補足】手順: チェックアウトが消えていることを確認 → サイドカーのディレクトリから
  // `<ID>.*.worktree-snapshot.tar.gz` を探す → 隣の .json メタデータを読む → 一時ディレクトリに復元し、
  // 指定ファイルの内容が期待値と一致するかを確かめる。
  async function expectWorkArchived(
    service: SessionService,
    sessionId: string,
    worktreePath: string,
    relativeFile: string,
    expected: string,
    archiveState: 'active' | 'archived' = 'active',
  ): Promise<void> {
    expect(fs.existsSync(worktreePath)).toBe(false);
    const dir = path.dirname(
      service.getWorktreeSessionPathForArchiveState(sessionId, archiveState),
    );
    const archive = fs
      .readdirSync(dir)
      .find(
        (name) =>
          name.startsWith(`${sessionId}.`) &&
          name.endsWith('.worktree-snapshot.tar.gz'),
      );
    expect(archive).toBeDefined();
    const base = archive!.replace(/\.tar\.gz$/, '.json');
    const meta = await readWorktreeSnapshotMeta(path.join(dir, base));
    const restored = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-work-archive-restore-'),
    );
    try {
      await restoreWorktreeSnapshot(path.join(dir, archive!), restored, meta);
      expect(fs.readFileSync(path.join(restored, relativeFile), 'utf8')).toBe(
        expected,
      );
    } finally {
      fs.rmSync(restored, { recursive: true, force: true });
    }
  }

  // 【補足】所有権が確認できた削除では、worktree のチェックアウトとブランチが消え、`git worktree list` からも外れることを確認する。
  it('removes the owned checkout and branch on a confirmed delete', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440090';
    const { service, slug, worktreePath } = setupWorktreeSession(sessionId);

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(false);
    expect(branchExists(workspaceDir, `worktree-${slug}`)).toBe(false);
    expect(
      execFileSync('git', ['worktree', 'list', '--porcelain'], {
        cwd: workspaceDir,
        encoding: 'utf8',
      }),
    ).not.toContain(worktreePath);
  });

  // 【補足】同じ worktree を指すサイドカーを別のアーカイブ済みセッションも持っている場合、
  // セッションの削除は行うがチェックアウトは残し、'checkout shared with' 警告を出すことを確認する。
  it('preserves a checkout referenced by another archived session', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-4466554400bd';
    const siblingId = '550e8400-e29b-41d4-a716-4466554400be';
    const { service, worktreePath } = setupWorktreeSession(sessionId);
    writeSessionFile(workspaceDir, siblingId, 'archived');
    fs.copyFileSync(
      service.getWorktreeSessionPath(sessionId),
      service.getWorktreeSessionPathForArchiveState(siblingId, 'archived'),
    );

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });
    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(warnings()).toContain('checkout shared with');
  });

  // 【補足】サイドカーが無い削除でも、deleteDaemonSessions を呼んだ直後（最初の await より前）に同期的に
  // コーディネーターの排他ロックが取られている（＝呼び出し直後から assertNotTransitioning が失敗する）ことを確認する。
  // 呼び出し側はこの「同期的な前置部分（synchronous prefix）」を前提に、直後の他操作を弾いている。
  it('preserves the synchronous coordinator prefix for delete without a sidecar', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440088';
    writeSessionFile(workspaceDir, sessionId, 'active');
    const service = new SessionService(workspaceDir);
    const coordinator = new SessionArchiveCoordinator();

    const pending = deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator,
    });

    expect(() => coordinator.assertNotTransitioning(sessionId)).toThrow(
      SessionArchivingError,
    );
    await expect(pending).resolves.toMatchObject({ removed: [sessionId] });
  });

  // 【補足】アーカイブ版。サイドカーが無くても呼び出し直後に同期的に排他ロックが取られていることを確認する。
  it('preserves the synchronous coordinator prefix for archive without a sidecar', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440090';
    writeSessionFile(workspaceDir, sessionId, 'active');
    const coordinator = new SessionArchiveCoordinator();

    const pending = archiveDaemonSessions({
      sessionIds: [sessionId],
      service: new SessionService(workspaceDir),
      bridge: cleanupBridge(),
      coordinator,
    });

    expect(() => coordinator.assertNotTransitioning(sessionId)).toThrow(
      SessionArchivingError,
    );
    await expect(pending).resolves.toMatchObject({ archived: [sessionId] });
  });

  // 【補足】アーカイブ解除版。サイドカーが無くても呼び出し直後に同期的に排他ロックが取られていることを確認する。
  it('preserves the synchronous coordinator prefix for unarchive without a sidecar', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440091';
    writeSessionFile(workspaceDir, sessionId, 'archived');
    const coordinator = new SessionArchiveCoordinator();

    const pending = unarchiveDaemonSessions({
      sessionIds: [sessionId],
      service: new SessionService(workspaceDir),
      coordinator,
    });

    expect(() => coordinator.assertNotTransitioning(sessionId)).toThrow(
      SessionArchivingError,
    );
    await expect(pending).resolves.toMatchObject({ unarchived: [sessionId] });
  });

  // 【補足】サイドカー無しの複数セッションのバッチでも、関数が戻る（Promise を返す）前にすべての ID の
  // 排他ロックを取っていること、close の順序が入力順のまま保たれることを確認する。
  it('holds every no-sidecar batch coordinator before returning and preserves close order', async () => {
    const firstId = '550e8400-e29b-41d4-a716-446655440094';
    const secondId = '550e8400-e29b-41d4-a716-446655440095';
    writeSessionFile(workspaceDir, firstId, 'active');
    writeSessionFile(workspaceDir, secondId, 'active');
    const coordinator = new SessionArchiveCoordinator();
    const closeSession = vi.fn(async (_sessionId: string) => {});

    const pending = archiveDaemonSessions({
      sessionIds: [firstId, secondId],
      service: new SessionService(workspaceDir),
      bridge: { closeSession },
      coordinator,
    });

    for (const sessionId of [firstId, secondId]) {
      expect(() => coordinator.assertNotTransitioning(sessionId)).toThrow(
        SessionArchivingError,
      );
    }
    await expect(pending).resolves.toMatchObject({
      archived: [firstId, secondId],
    });
    expect(closeSession.mock.calls.map(([sessionId]) => sessionId)).toEqual([
      firstId,
      secondId,
    ]);
  });

  // 【補足】通常のアーカイブ/解除は非破壊であることを確認する: アーカイブ後もチェックアウトと中身
  // （追跡ファイルの変更・HEAD に無いファイル）はそのまま残り、サイドカーは archive 側へ移るだけで
  // スナップショット（tar.gz）は作られない。解除するとサイドカーが active 側へ戻り、同じ worktreePath を指す。
  it('keeps worktree content and binding across archive and unarchive', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440089';
    const { service, worktreePath } = setupWorktreeSession(sessionId);
    fs.writeFileSync(path.join(worktreePath, 'file.txt'), 'archive-me\n');
    fs.writeFileSync(path.join(worktreePath, 'draft.txt'), 'not-in-head\n');
    const coordinator = new SessionArchiveCoordinator();
    const archivedSidecar = service.getWorktreeSessionPathForArchiveState(
      sessionId,
      'archived',
    );

    const archived = await archiveDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator,
    });

    expect(archived.archived).toEqual([sessionId]);
    expect(fs.existsSync(archivedSidecar)).toBe(true);
    expect(fs.statSync(worktreePath).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(worktreePath, 'file.txt'), 'utf8')).toBe(
      'archive-me\n',
    );
    expect(fs.readFileSync(path.join(worktreePath, 'draft.txt'), 'utf8')).toBe(
      'not-in-head\n',
    );
    expect(
      fs
        .readdirSync(path.dirname(archivedSidecar))
        .filter((name) => name.endsWith('.worktree-snapshot.tar.gz')),
    ).toEqual([]);
    expect(
      fs
        .readdirSync(path.dirname(service.getWorktreeSessionPath(sessionId)))
        .filter((name) => name.endsWith('.worktree-snapshot.tar.gz')),
    ).toEqual([]);

    const unarchived = await unarchiveDaemonSessions({
      sessionIds: [sessionId],
      service,
      coordinator,
    });

    expect(unarchived.unarchived).toEqual([sessionId]);
    expect(fs.existsSync(archivedSidecar)).toBe(false);
    const activeSidecar = service.getWorktreeSessionPath(sessionId);
    expect(fs.existsSync(activeSidecar)).toBe(true);
    expect(JSON.parse(fs.readFileSync(activeSidecar, 'utf8'))).toMatchObject({
      worktreePath,
    });
    expect(fs.readFileSync(path.join(worktreePath, 'draft.txt'), 'utf8')).toBe(
      'not-in-head\n',
    );
  });

  // 【補足】アーカイブ済みのチャットを削除するとき、作業内容（変更済み追跡ファイル 1・未追跡ファイル 1）を
  // archive 側にスナップショットとして退避してからチェックアウトを消すことを確認する。
  // アーカイブ時点ではスナップショットは作られず、削除時に初めて作られる。メタデータの dirty 集計も検証する。
  it('snapshots dirty content when deleting an already archived chat', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440094';
    const { service, worktreePath } = setupWorktreeSession(sessionId);
    const coordinator = new SessionArchiveCoordinator();
    fs.writeFileSync(path.join(worktreePath, 'file.txt'), 'archived-tracked\n');
    fs.writeFileSync(path.join(worktreePath, 'draft.txt'), 'archived-draft\n');

    const archived = await archiveDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator,
    });

    expect(archived.archived).toEqual([sessionId]);
    expect(fs.statSync(worktreePath).isDirectory()).toBe(true);
    const archivedSidecar = service.getWorktreeSessionPathForArchiveState(
      sessionId,
      'archived',
    );
    expect(fs.existsSync(archivedSidecar)).toBe(true);
    expect(
      fs
        .readdirSync(path.dirname(archivedSidecar))
        .filter((name) => name.endsWith('.worktree-snapshot.tar.gz')),
    ).toEqual([]);
    expect(
      fs
        .readdirSync(path.dirname(service.getWorktreeSessionPath(sessionId)))
        .filter((name) => name.endsWith('.worktree-snapshot.tar.gz')),
    ).toEqual([]);

    const removed = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator,
    });

    expect(removed.removed).toEqual([sessionId]);
    await expectWorkArchived(
      service,
      sessionId,
      worktreePath,
      'file.txt',
      'archived-tracked\n',
      'archived',
    );
    await expectWorkArchived(
      service,
      sessionId,
      worktreePath,
      'draft.txt',
      'archived-draft\n',
      'archived',
    );
    const archiveFile = fs
      .readdirSync(path.dirname(archivedSidecar))
      .find((name) => name.endsWith('.worktree-snapshot.tar.gz'));
    expect(archiveFile).toBeDefined();
    const archiveMeta = await readWorktreeSnapshotMeta(
      path.join(
        path.dirname(archivedSidecar),
        archiveFile!.replace(/\.tar\.gz$/, '.json'),
      ),
    );
    expect(archiveMeta.dirty).toEqual({
      tracked: 1,
      untracked: 1,
      deleted: [],
    });
  });

  // 【補足】会話記録が最初から無いセッション（record: false）の削除は notFound となり、
  // チェックアウトにも触れない（所有を証明できないため残す）ことを確認する。
  it('keeps the checkout when the session record was never there', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440091';
    const { service, worktreePath } = setupWorktreeSession(sessionId, {
      record: false,
    });

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.notFound).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
  });

  // 【補足】supersededBy（別セッションに引き継がれた印）を持つサイドカーは、他セッションの所有物なので
  // 警告を出さずに黙ってスキップし、チェックアウトを残すことを確認する。
  it('skips a superseded sidecar silently', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440092';
    const { service, worktreePath } = setupWorktreeSession(sessionId, {
      sidecarOverrides: { supersededBy: 'replacement-session' },
    });

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(warnings()).not.toContain('worktree cleanup preserved checkout');
  });

  // 【補足】workspaceCwd を持たない古い形式（ツール由来）のサイドカーは、所属ワークスペースを確認できないので
  // チェックアウトを残すことを確認する。
  it('keeps a legacy tool worktree whose sidecar has no workspace', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440093';
    const { service, worktreePath } = setupWorktreeSession(sessionId, {
      sidecarOverrides: { workspaceCwd: undefined },
    });

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
  });

  // 【補足】サイドカーが壊れた JSON で読めない場合は、セッションは削除しつつチェックアウトを残し、
  // 'worktree cleanup preserved checkout' 警告を出すことを確認する。
  it('keeps the checkout and warns on an unreadable sidecar', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440094';
    const { service, worktreePath } = setupWorktreeSession(sessionId);
    fs.writeFileSync(service.getWorktreeSessionPath(sessionId), '{bad');

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(warnings()).toContain('worktree cleanup preserved checkout');
  });

  // 【補足】active / archived の両方について、サイドカーがリンク先の無いシンボリックリンク（dangling symlink）の場合を検証する。
  // チェックアウトは残して警告（'unsafe sidecar file type'）し、危険なサイドカーのリンク自体は削除する。
  // さらに同じワークスペースで別の健全なセッションを削除したとき、消したリンクが「読めない兄弟サイドカー」として
  // 邪魔をせず、正常に後始末されることも確認する。
  it.each(['active', 'archived'] as const)(
    'keeps the checkout, warns, and unlinks a dangling %s sidecar symlink without poisoning sibling cleanup',
    async (archiveState) => {
      const sessionId = '550e8400-e29b-41d4-a716-4466554400b1';
      const healthyId = '550e8400-e29b-41d4-a716-4466554400b2';
      const { service, worktreePath } = setupWorktreeSession(sessionId, {
        record: false,
      });
      fs.rmSync(service.getWorktreeSessionPath(sessionId));
      writeSessionFile(workspaceDir, sessionId, archiveState);
      const danglingSidecar = service.getWorktreeSessionPathForArchiveState(
        sessionId,
        archiveState,
      );
      fs.mkdirSync(path.dirname(danglingSidecar), { recursive: true });
      fs.symlinkSync(
        path.join(runtimeDir, 'missing-sidecar-target'),
        danglingSidecar,
      );

      const result = await deleteDaemonSessions({
        sessionIds: [sessionId],
        service,
        bridge: cleanupBridge(),
        coordinator: new SessionArchiveCoordinator(),
      });

      expect(result.removed).toEqual([sessionId]);
      expect(result.errors).toEqual([]);
      expect(fs.existsSync(worktreePath)).toBe(true);
      expect(warnings()).toContain('worktree cleanup preserved checkout');
      expect(warnings()).toContain('unsafe sidecar file type');
      expect(
        fs.lstatSync(danglingSidecar, { throwIfNoEntry: false }),
      ).toBeUndefined();

      // The unlinked dangling sidecar must not poison subsequent healthy
      // worktree deletions in the same workspace.
      //
      // 日本語
      // 削除した dangling サイドカーが、同じワークスペース内の後続の健全な worktree 削除を妨げて（poison して）はならない。
      const healthy = setupWorktreeSession(healthyId);
      const healthyResult = await deleteDaemonSessions({
        sessionIds: [healthyId],
        service: healthy.service,
        bridge: cleanupBridge(),
        coordinator: new SessionArchiveCoordinator(),
      });

      expect(healthyResult.removed).toEqual([healthyId]);
      expect(healthyResult.errors).toEqual([]);
      expect(fs.existsSync(healthy.worktreePath)).toBe(false);
      expect(warnings()).not.toContain('unreadable sibling sidecar');
    },
  );

  // 【補足】自分自身を指すシンボリックリンク（ループ）のサイドカーでも、無限ループせずにチェックアウトを残して警告し、
  // リンクを削除することを確認する。
  it('keeps the checkout, warns, and unlinks a self-referencing sidecar symlink loop', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-4466554400b3';
    const { service, worktreePath } = setupWorktreeSession(sessionId);
    const sidecarPath = service.getWorktreeSessionPath(sessionId);
    fs.rmSync(sidecarPath);
    fs.symlinkSync(sidecarPath, sidecarPath);

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(result.errors).toEqual([]);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(warnings()).toContain('worktree cleanup preserved checkout');
    expect(warnings()).toContain('unsafe sidecar file type');
    expect(
      fs.lstatSync(sidecarPath, { throwIfNoEntry: false }),
    ).toBeUndefined();
  });

  // 【補足】パーミッションビットが効く環境でのみ実行（root や Windows ではスキップ）。archive 側サイドカーの
  // 親ディレクトリが読めない（chmod 000）場合、「サイドカー無し」と誤認して高速経路で削除せず、
  // EACCES エラーとして削除を中止し会話記録を残すことを確認する。finally で権限を戻すのは後片付けのため。
  it.skipIf(!arePermissionBitsEnforced())(
    'does not take the delete fast path when the archived sidecar parent is unreadable',
    async () => {
      const sessionId = '550e8400-e29b-41d4-a716-4466554400b4';
      writeSessionFile(workspaceDir, sessionId, 'active');
      const service = new SessionService(workspaceDir);
      const archivedDir = path.dirname(
        service.getWorktreeSessionPathForArchiveState(sessionId, 'archived'),
      );
      fs.mkdirSync(archivedDir, { recursive: true });
      fs.chmodSync(archivedDir, 0o000);

      let result: Awaited<ReturnType<typeof deleteDaemonSessions>>;
      try {
        result = await deleteDaemonSessions({
          sessionIds: [sessionId],
          service,
          bridge: cleanupBridge(),
          coordinator: new SessionArchiveCoordinator(),
        });
      } finally {
        fs.chmodSync(archivedDir, 0o700);
      }

      expect(result.removed).toEqual([]);
      expect(result.errors).toEqual([
        expect.objectContaining({
          sessionId,
          error: expect.stringContaining('EACCES'),
        }),
      ]);
      expect(
        fs.existsSync(sessionPath(workspaceDir, sessionId, 'active')),
      ).toBe(true);
      expect(warnings()).toContain('worktree cleanup preserved checkout');
      expect(warnings()).toContain('EACCES');
    },
  );

  // 【補足】worktree 内のマーカーが別セッション名義の場合は、所有者ではないのでチェックアウトを残して警告する。
  it('keeps the checkout and warns when the marker names another session', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440095';
    const { service, worktreePath } = setupWorktreeSession(sessionId, {
      markerSessionId: 'someone-else',
    });

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(warnings()).toContain('marker names another session');
  });

  // 【補足】マーカー（.qwen-session）が無い場合も所有を確認できないので、チェックアウトを残して警告する。
  it('keeps the checkout and warns when the marker is missing', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440096';
    const { service, worktreePath } = setupWorktreeSession(sessionId);
    fs.rmSync(path.join(worktreePath, '.qwen-session'));

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(warnings()).toContain('marker missing');
  });

  // 【補足】別セッションのサイドカーも同じチェックアウトを指している（共有）場合は残して 'checkout shared with' 警告を出す。
  it('keeps a checkout shared with another session', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440097';
    const otherId = '550e8400-e29b-41d4-a716-446655440098';
    const { service, worktreePath } = setupWorktreeSession(sessionId);
    // A second session's sidecar naming the same checkout (the shape a
    // freshly transferred replacement leaves during the heal window).
    //
    // 日本語
    // 2 つ目のセッションのサイドカーが同じチェックアウトを指している状態
    // （引き継ぎ直後の置き換えセッションが、修復（heal）期間中に残す形）。
    const otherSidecarPath = service.getWorktreeSessionPath(otherId);
    fs.copyFileSync(
      service.getWorktreeSessionPath(sessionId),
      otherSidecarPath,
    );

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(warnings()).toContain('checkout shared with');
  });

  // 【補足】worktree のリセット（reset）でチェックアウトを引き継いだ置き換えセッションを削除するケース。
  // 引き継ぎ元（前任）のサイドカーは supersededBy で置き換え先を指す「墓標（tombstone）」として残っているが、
  // これは共有ではないので、チェックアウトとブランチを正しく削除できることを確認する。
  it('cleans a post-reset replacement next to its tombstone predecessor', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-4466554400a0';
    const oldId = '550e8400-e29b-41d4-a716-4466554400a1';
    // The replacement took the checkout in a worktree reset: its sidecar
    // carries `supersedes`, and the superseded session's tombstone
    // sidecar (supersededBy === replacement) still names the same path.
    //
    // 日本語
    // 置き換えセッションは worktree リセットでチェックアウトを受け取った: そのサイドカーは `supersedes` を持ち、
    // 置き換えられた側のセッションの墓標サイドカー（supersededBy === 置き換え先）も同じパスを指したまま残っている。
    const { service, slug, worktreePath } = setupWorktreeSession(sessionId, {
      sidecarOverrides: { supersedes: oldId },
    });
    const oldSidecarPath = service.getWorktreeSessionPath(oldId);
    const own = JSON.parse(
      fs.readFileSync(service.getWorktreeSessionPath(sessionId), 'utf8'),
    ) as Record<string, unknown>;
    delete own['supersedes'];
    fs.writeFileSync(
      oldSidecarPath,
      JSON.stringify({ ...own, supersededBy: sessionId }),
    );

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(false);
    expect(branchExists(workspaceDir, `worktree-${slug}`)).toBe(false);
  });

  // 【補足】リセットが 2 回（first → middle → 現セッション）続いた墓標の連鎖でも、共有と誤判定せず削除できることを確認する。
  it('cleans a replacement whose checkout went through two resets', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-4466554400a4';
    const middleId = '550e8400-e29b-41d4-a716-4466554400a5';
    const firstId = '550e8400-e29b-41d4-a716-4466554400a6';
    // Two worktree resets, first → middle → this session. Each reset
    // rewrites only the pair it transfers between, so the first session's
    // tombstone still names the middle one.
    //
    // 日本語
    // worktree リセットが 2 回: first → middle → このセッション。各リセットは引き継ぎ元と先のペアだけを書き換えるので、
    // 最初のセッションの墓標は今も middle を指している。
    const { service, slug, worktreePath } = setupWorktreeSession(sessionId, {
      sidecarOverrides: { supersedes: middleId },
    });
    const own = JSON.parse(
      fs.readFileSync(service.getWorktreeSessionPath(sessionId), 'utf8'),
    ) as Record<string, unknown>;
    delete own['supersedes'];
    fs.writeFileSync(
      service.getWorktreeSessionPath(middleId),
      JSON.stringify({ ...own, supersedes: firstId, supersededBy: sessionId }),
    );
    fs.writeFileSync(
      service.getWorktreeSessionPath(firstId),
      JSON.stringify({ ...own, supersededBy: middleId }),
    );

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(warnings()).not.toContain('checkout shared with');
    expect(fs.existsSync(worktreePath)).toBe(false);
    expect(branchExists(workspaceDir, `worktree-${slug}`)).toBe(false);
  });

  // 【補足】パラメータ化テスト: リセット 3 回の連鎖と、連鎖の途中のセッションが削除済みの場合のいずれでも、
  // 墓標を辿って現所有者だと判定し、チェックアウトを削除できることを確認する。
  // `$shape` はテスト名に各ケースの shape プロパティを埋め込む vitest の書式。
  it.each([
    { shape: 'three resets', deleteMiddle: false, resets: 3 },
    { shape: 'a deleted middle session', deleteMiddle: true, resets: 2 },
  ])(
    'cleans a replacement next to the tombstones of $shape',
    async ({ deleteMiddle, resets }) => {
      // Session ids in reset order; the last one is the current owner.
      //
      // 日本語
      // リセット順に並べたセッション ID。最後の 1 つが現在の所有者。
      const ids = [
        '550e8400-e29b-41d4-a716-4466554400a7',
        '550e8400-e29b-41d4-a716-4466554400a8',
        '550e8400-e29b-41d4-a716-4466554400a9',
        '550e8400-e29b-41d4-a716-4466554400aa',
      ].slice(0, resets + 1);
      const sessionId = ids[resets];
      const { service, slug, worktreePath } = setupWorktreeSession(sessionId, {
        sidecarOverrides: { supersedes: ids[resets - 1] },
      });
      const own = JSON.parse(
        fs.readFileSync(service.getWorktreeSessionPath(sessionId), 'utf8'),
      ) as Record<string, unknown>;
      delete own['supersedes'];
      // 【補足】ids[0]〜ids[resets-1] の各前任セッションに墓標サイドカーを書く（自分の前任を supersedes、
      // 後継を supersededBy で指す）。deleteMiddle のときは i=1 の墓標を書かず「途中が削除済み」の連鎖を作る。
      for (let i = 0; i < resets; i++) {
        if (deleteMiddle && i === 1) continue;
        fs.writeFileSync(
          service.getWorktreeSessionPath(ids[i]),
          JSON.stringify({
            ...own,
            ...(i > 0 ? { supersedes: ids[i - 1] } : {}),
            supersededBy: ids[i + 1],
          }),
        );
      }

      const result = await deleteDaemonSessions({
        sessionIds: [sessionId],
        service,
        bridge: cleanupBridge(),
        coordinator: new SessionArchiveCoordinator(),
      });

      expect(result.removed).toEqual([sessionId]);
      expect(warnings()).not.toContain('checkout shared with');
      expect(fs.existsSync(worktreePath)).toBe(false);
      expect(branchExists(workspaceDir, `worktree-${slug}`)).toBe(false);
    },
  );

  // Two resets, first -> middle -> this session: the middle session is the
  // direct predecessor, the first one an older tombstone.
  //
  // 日本語
  // リセットが 2 回、first -> middle -> このセッション: middle が直接の前任（direct predecessor）、first はより古い墓標。
  // 【補足】upperCaseFirst: true なら first のサイドカーファイル名を大文字の ID で書き、大文字小文字の違いへの耐性を試す。
  function setupTwoResetChain(
    ids: { sessionId: string; middleId: string; firstId: string },
    options: { upperCaseFirst?: boolean } = {},
  ) {
    const setup = setupWorktreeSession(ids.sessionId, {
      sidecarOverrides: { supersedes: ids.middleId },
    });
    const own = JSON.parse(
      fs.readFileSync(
        setup.service.getWorktreeSessionPath(ids.sessionId),
        'utf8',
      ),
    ) as Record<string, unknown>;
    delete own['supersedes'];
    const firstPath = setup.service.getWorktreeSessionPath(ids.firstId);
    fs.writeFileSync(
      options.upperCaseFirst
        ? path.join(
            path.dirname(firstPath),
            `${ids.firstId.toUpperCase()}.worktree.json`,
          )
        : firstPath,
      JSON.stringify({ ...own, supersededBy: ids.middleId }),
    );
    fs.writeFileSync(
      setup.service.getWorktreeSessionPath(ids.middleId),
      JSON.stringify({
        ...own,
        supersedes: ids.firstId,
        supersededBy: ids.sessionId,
      }),
    );
    return setup;
  }

  // 【補足】稼働判定用ブリッジの型。getSessionSummary を省略可能にし、「問い合わせ手段が無い」ケースも表現する。
  type LivenessBridge = {
    getSessionSummary?: ReturnType<typeof vi.fn>;
  };
  // 【補足】パラメータ化テスト: 古い墓標（first）のセッションについて、ブリッジが
  // 「稼働中と答える」「閉じている途中と答える」「予期せぬ失敗をする」「問い合わせできない」のいずれでも、
  // 稼働していないと確証できないのでチェックアウトを残し、'superseded session ... is still live' 警告を出すことを確認する。
  // `it.each<{...}>` は各ケースの型をジェネリクスで明示している。
  it.each<{ answer: string; bridge: (firstId: string) => LivenessBridge }>([
    {
      answer: 'reports it',
      bridge: (firstId) => ({
        getSessionSummary: vi.fn((id: string) => {
          if (id === firstId) return {} as never;
          throw new SessionNotFoundError(id);
        }),
      }),
    },
    {
      answer: 'says it is closing',
      bridge: () => ({
        getSessionSummary: vi.fn((id: string) => {
          throw new SessionNotFoundError(
            id,
            'The session is already closing',
            'session_closing',
          );
        }),
      }),
    },
    {
      answer: 'fails unexpectedly',
      bridge: () => ({
        getSessionSummary: vi.fn(() => {
          throw new Error('bridge unavailable');
        }),
      }),
    },
    {
      answer: 'cannot be asked',
      bridge: () => ({ getSessionSummary: undefined }),
    },
  ])(
    'keeps a checkout next to an older tombstone whose session the bridge $answer',
    async ({ bridge }) => {
      const ids = {
        sessionId: '550e8400-e29b-41d4-a716-4466554400ad',
        middleId: '550e8400-e29b-41d4-a716-4466554400ae',
        firstId: '550e8400-e29b-41d4-a716-4466554400af',
      };
      const { service, worktreePath } = setupTwoResetChain(ids);

      // A reset whose sever did not finish leaves the superseded session
      // running; only a genuine not-found shows it is gone.
      //
      // 日本語
      // 切り離し（sever）が完了しなかったリセットでは、置き換えられたセッションが動いたまま残る。
      // 本当に「見つからない（not-found）」と返ってきた場合だけ、それが終了していると判断できる。
      const result = await deleteDaemonSessions({
        sessionIds: [ids.sessionId],
        service,
        bridge: { ...cleanupBridge(), ...bridge(ids.firstId) },
        coordinator: new SessionArchiveCoordinator(),
      });

      expect(result.removed).toEqual([ids.sessionId]);
      expect(fs.existsSync(worktreePath)).toBe(true);
      expect(warnings()).toMatch(/superseded session \S+ is still live/);
    },
  );

  // 【補足】古い墓標のサイドカー名が大文字の ID でも同じセッションとして見つけ、稼働中ならチェックアウトを残すことを確認する。
  it('finds an older tombstone live whatever the case of its sidecar name', async () => {
    const ids = {
      sessionId: '550e8400-e29b-41d4-a716-44665544a0d0',
      middleId: '550e8400-e29b-41d4-a716-44665544a0d1',
      firstId: '550e8400-e29b-41d4-a716-44665544a0d5',
    };
    const { service, worktreePath } = setupTwoResetChain(ids, {
      upperCaseFirst: true,
    });

    const result = await deleteDaemonSessions({
      sessionIds: [ids.sessionId],
      service,
      bridge: cleanupBridge([ids.firstId]),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([ids.sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(warnings()).toContain('is still live');
  });

  // 【補足】所有者（現セッション）だけをアーカイブした状態で削除しても、古い前任（first）が稼働中なら
  // archive 側のサイドカーからも連鎖を辿ってチェックアウトを残すことを確認する。
  it('preserves the checkout when only the owner was archived and an older predecessor is live', async () => {
    const ids = {
      sessionId: '550e8400-e29b-41d4-a716-44665544a0ea',
      middleId: '550e8400-e29b-41d4-a716-44665544a0eb',
      firstId: '550e8400-e29b-41d4-a716-44665544a0ec',
    };
    const { service, worktreePath } = setupTwoResetChain(ids);
    expect(await service.archiveSessions([ids.sessionId])).toMatchObject({
      archived: [ids.sessionId],
    });

    const result = await deleteDaemonSessions({
      sessionIds: [ids.sessionId],
      service,
      bridge: cleanupBridge([ids.firstId]),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([ids.sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(warnings()).toContain(
      `superseded session ${ids.firstId} is still live`,
    );
  });

  // 【補足】古い前任（first）のアーカイブ/解除と、現セッションのチェックアウト後始末が直列化されることを確認する。
  // 1. 後始末の計画を作って worktree 後始末ロックを先に取る。
  // 2. first のアーカイブ（または解除）を開始すると、同じロックキーで worktree 所有権ロックの取得を待つ
  //    （expect.poll で取得試行が 1 回行われるまで待つ）。待っている間は first のサイドカーは移動していない。
  // 3. その間に所有権を検証すると、middle が稼働中なら ok: false になる。
  // 4. ロックを解放すると移動が完了し、サイドカーが移動先に存在する。
  // これにより、後始末の判定中にサイドカーが動いて判定が狂うことを防いでいる。
  it.each(['archive', 'unarchive'] as const)(
    'serializes %s of an older predecessor with checkout cleanup',
    async (action) => {
      const ids = {
        sessionId: '550e8400-e29b-41d4-a716-4466554400e0',
        middleId: '550e8400-e29b-41d4-a716-4466554400e1',
        firstId: '550e8400-e29b-41d4-a716-4466554400e2',
      };
      const { service } = setupTwoResetChain(ids);
      writeSessionFile(workspaceDir, ids.firstId, 'active');
      const from = action === 'archive' ? 'active' : 'archived';
      const to = action === 'archive' ? 'archived' : 'active';
      if (from === 'archived') {
        expect(await service.archiveSessions([ids.firstId])).toMatchObject({
          archived: [ids.firstId],
        });
      }
      const plan = await preclassifyWorktreeCleanup(service, ids.sessionId);
      expect(plan).toBeDefined();
      const release = await acquireWorktreeCleanupLock(plan!);
      const acquire = vi.spyOn(worktreeOwnership, 'acquireWorktreeOwnershipOp');
      const params = {
        sessionIds: [ids.firstId],
        service,
        coordinator: new SessionArchiveCoordinator(),
        bridge: cleanupBridge(),
      };
      const move =
        action === 'archive'
          ? archiveDaemonSessions(params)
          : unarchiveDaemonSessions(params);
      try {
        await expect.poll(() => acquire.mock.calls.length).toBe(1);
        expect(acquire).toHaveBeenCalledWith(plan!.lockKey);
        expect(
          fs.existsSync(
            service.getWorktreeSessionPathForArchiveState(ids.firstId, from),
          ),
        ).toBe(true);
        await expect(
          verifyWorktreeCleanupOwnership(plan!, (id) => id === ids.middleId),
        ).resolves.toEqual({
          ok: false,
          reason: `superseded session ${ids.middleId} is still live`,
        });
      } finally {
        release();
        await move;
        acquire.mockRestore();
      }
      expect(await move).toMatchObject({
        [to === 'archived' ? 'archived' : 'unarchived']: [ids.firstId],
        errors: [],
      });
      expect(
        fs.existsSync(
          service.getWorktreeSessionPathForArchiveState(ids.firstId, to),
        ),
      ).toBe(true);
    },
  );

  // 【補足】さらに古い墓標の後ろで、直接の前任（middle）が稼働中なら（2 回目のリセットの切り離しが未完了）、
  // チェックアウトを残して警告することを確認する。
  it('keeps a checkout while its direct predecessor is live behind older tombstones', async () => {
    const ids = {
      sessionId: '550e8400-e29b-41d4-a716-44665544a0d6',
      middleId: '550e8400-e29b-41d4-a716-44665544a0d7',
      firstId: '550e8400-e29b-41d4-a716-44665544a0d8',
    };
    const { service, worktreePath } = setupTwoResetChain(ids);

    // The second reset's sever did not finish: the middle session still
    // runs, possibly in the checkout.
    //
    // 日本語
    // 2 回目のリセットの切り離しが完了していない: middle セッションがまだ動いており、チェックアウト内で動いている可能性がある。
    const result = await deleteDaemonSessions({
      sessionIds: [ids.sessionId],
      service,
      bridge: cleanupBridge([ids.middleId]),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([ids.sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(warnings()).toContain(
      `superseded session ${ids.middleId} is still live`,
    );
  });

  // 【補足】リセットが 1 回だけなら、直接の前任が稼働中でもチェックアウトを削除できることを確認する（1 回リセット規則）。
  it('still cleans next to a live direct predecessor after one reset', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-44665544a0d9';
    const oldId = '550e8400-e29b-41d4-a716-44665544a0da';
    const { service, slug, worktreePath } = setupWorktreeSession(sessionId, {
      sidecarOverrides: { supersedes: oldId },
    });
    const own = JSON.parse(
      fs.readFileSync(service.getWorktreeSessionPath(sessionId), 'utf8'),
    ) as Record<string, unknown>;
    delete own['supersedes'];
    fs.writeFileSync(
      service.getWorktreeSessionPath(oldId),
      JSON.stringify({ ...own, supersededBy: sessionId }),
    );

    // The bridge may have reopened the predecessor at the workspace root
    // (keepalive, ACP load); the one-reset rule discounts it regardless.
    //
    // 日本語
    // ブリッジは前任をワークスペースのルートで開き直している可能性がある（keepalive や ACP の load による）。
    // 1 回リセット規則では、どちらにせよそれを考慮から外す。
    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge([oldId]),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(warnings()).not.toContain('still live');
    expect(fs.existsSync(worktreePath)).toBe(false);
    expect(branchExists(workspaceDir, `worktree-${slug}`)).toBe(false);
  });

  // 【補足】パラメータ化テスト: アーカイブ済みの置き換えセッションを削除するとき、連鎖の最も古い
  // active 側の墓標（activeId）が稼働中ならチェックアウトを残して警告し、終了していれば削除することを確認する。
  // active 側と archive 側にまたがった墓標の連鎖も正しく辿れるかを見ている。
  it.each([
    { state: 'is still live', live: true },
    { state: 'is gone', live: false },
  ])(
    'judges an archived replacement by an active tombstone that $state',
    async ({ live }) => {
      const sessionId = '550e8400-e29b-41d4-a716-44665544a0db';
      const middleId = '550e8400-e29b-41d4-a716-44665544a0dc';
      const firstId = '550e8400-e29b-41d4-a716-44665544a0dd';
      const activeId = '550e8400-e29b-41d4-a716-44665544a0de';
      const slug = `task-${sessionId.slice(-4)}`;
      const worktreePath = gitAddWorktree(workspaceDir, slug);
      writeSessionFile(workspaceDir, sessionId, 'archived');
      const service = new SessionService(workspaceDir);
      const base = {
        slug,
        worktreePath,
        worktreeBranch: `worktree-${slug}`,
        originalCwd: workspaceDir,
        workspaceCwd: workspaceDir,
        originalBranch: 'main',
        originalHeadCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: workspaceDir,
          encoding: 'utf8',
        }).trim(),
      };
      const archived = (id: string) =>
        service.getWorktreeSessionPathForArchiveState(id, 'archived');
      fs.mkdirSync(path.dirname(archived(sessionId)), { recursive: true });
      // Three resets: active -> first -> middle -> this session. All but
      // the first session are archived along with this one; the first one
      // still runs where its reset's sever did not finish.
      //
      // 日本語
      // リセットが 3 回: active -> first -> middle -> このセッション。最初のセッション以外はこのセッションと一緒に
      // アーカイブされている。最初のセッションは、リセットの切り離しが完了しなかった場所でまだ動いている。
      fs.writeFileSync(
        archived(sessionId),
        JSON.stringify({ ...base, supersedes: middleId }),
      );
      fs.writeFileSync(
        archived(middleId),
        JSON.stringify({
          ...base,
          supersedes: firstId,
          supersededBy: sessionId,
        }),
      );
      fs.writeFileSync(
        archived(firstId),
        JSON.stringify({
          ...base,
          supersedes: activeId,
          supersededBy: middleId,
        }),
      );
      fs.writeFileSync(
        service.getWorktreeSessionPath(activeId),
        JSON.stringify({ ...base, supersededBy: firstId }),
      );
      writeWorktreeMarker(worktreePath, sessionId);

      const result = await deleteDaemonSessions({
        sessionIds: [sessionId],
        service,
        bridge: cleanupBridge(live ? [activeId] : []),
        coordinator: new SessionArchiveCoordinator(),
      });

      expect(result.removed).toEqual([sessionId]);
      expect(fs.existsSync(worktreePath)).toBe(live);
      if (live) {
        expect(warnings()).toContain(
          `superseded session ${activeId} is still live`,
        );
      }
    },
  );

  // 【補足】墓標を除外しても走査を打ち切らず、supersededBy を持たない別の兄弟サイドカー（共有者）を見つけて
  // チェックアウトを残すことを確認する。
  it('keeps a checkout a session shares next to a tombstone', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-44665544a0d2';
    const oldId = '550e8400-e29b-41d4-a716-44665544a0d3';
    const sharerId = '550e8400-e29b-41d4-a716-44665544a0d4';
    const { service, worktreePath } = setupWorktreeSession(sessionId, {
      sidecarOverrides: { supersedes: oldId },
    });
    const own = JSON.parse(
      fs.readFileSync(service.getWorktreeSessionPath(sessionId), 'utf8'),
    ) as Record<string, unknown>;
    delete own['supersedes'];
    // Discounting the tombstone must not end the scan: the other sibling
    // names the checkout without `supersededBy`.
    //
    // 日本語
    // 墓標を除外したからといって走査を終えてはならない: もう 1 つの兄弟サイドカーは `supersededBy` 無しで
    // このチェックアウトを指している。
    fs.writeFileSync(
      service.getWorktreeSessionPath(oldId),
      JSON.stringify({ ...own, supersededBy: sessionId }),
    );
    fs.writeFileSync(
      service.getWorktreeSessionPath(sharerId),
      JSON.stringify(own),
    );

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(warnings()).toContain('checkout shared with');
  });

  // 【補足】読めない兄弟サイドカーがある場合、同じチェックアウトを指している可能性を否定できないので残して警告する。
  it('keeps a checkout next to an unreadable sibling sidecar', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-4466554400ab';
    const otherId = '550e8400-e29b-41d4-a716-4466554400ac';
    const { service, worktreePath } = setupWorktreeSession(sessionId);
    // A sibling that cannot be read might name the same checkout.
    //
    // 日本語
    // 読めない兄弟サイドカーは、同じチェックアウトを指している可能性がある。
    fs.writeFileSync(service.getWorktreeSessionPath(otherId), '{"slug":');

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(warnings()).toContain('unreadable sibling sidecar');
  });

  // 【補足】置き換えセッション（supersedes あり）でも、supersededBy を持たない第三のセッションが同じチェックアウトを
  // 指していれば本当の共有なので残すことを確認する。
  it('keeps a replacement whose checkout a live third session names', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-4466554400a2';
    const otherId = '550e8400-e29b-41d4-a716-4466554400a3';
    const { service, worktreePath } = setupWorktreeSession(sessionId, {
      sidecarOverrides: { supersedes: 'some-predecessor' },
    });
    // A sibling naming the same checkout without carrying `supersededBy`
    // is genuine sharing, not a tombstone.
    //
    // 日本語
    // `supersededBy` を持たずに同じチェックアウトを指す兄弟は、墓標ではなく本当の共有である。
    fs.copyFileSync(
      service.getWorktreeSessionPath(sessionId),
      service.getWorktreeSessionPath(otherId),
    );

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(warnings()).toContain('checkout shared with');
  });

  // 【補足】サイドカーの worktreePath がワークスペースの worktree ルート外を指していれば（マーカーが正しくても）
  // 削除せず、'outside workspace worktree roots' 警告を出すことを確認する（任意ディレクトリ削除の防止）。
  it('keeps a checkout outside the workspace worktree roots', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440099';
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-outside-'));
    try {
      const { service, worktreePath } = setupWorktreeSession(sessionId, {
        sidecarOverrides: { worktreePath: outside },
      });
      expect(worktreePath).not.toBe(outside);
      writeWorktreeMarker(outside, sessionId);

      const result = await deleteDaemonSessions({
        sessionIds: [sessionId],
        service,
        bridge: cleanupBridge(),
        coordinator: new SessionArchiveCoordinator(),
      });

      expect(result.removed).toEqual([sessionId]);
      expect(fs.existsSync(outside)).toBe(true);
      expect(warnings()).toContain('outside workspace worktree roots');
      // The in-repo worktree the fixture created is untouched either way.
      // どちらにせよ、フィクスチャが作ったリポジトリ内の worktree には手を付けない
      expect(fs.existsSync(worktreePath)).toBe(true);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  // 【補足】追跡ファイルに未コミットの変更があるチェックアウトは、スナップショットへ退避してから削除され、
  // 変更後の内容がスナップショットから復元できることを確認する（P6 U3: スナップショットするか、残すか）。
  it('preserves the work of a checkout with tracked changes (P6 U3 snapshot or keep)', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-44665544009a';
    const { service, worktreePath } = setupWorktreeSession(sessionId);
    fs.writeFileSync(path.join(worktreePath, 'file.txt'), 'modified\n');

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    await expectWorkArchived(
      service,
      sessionId,
      worktreePath,
      'file.txt',
      'modified\n',
    );
  });

  // 【補足】一度もコミットされていない未追跡ファイル（エージェントが作った draft.ts）も作業内容として退避されることを確認する。
  it('preserves the work of a checkout with never-committed agent files (P6 U3 snapshot or keep)', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-44665544009e';
    const { service, worktreePath } = setupWorktreeSession(sessionId);
    fs.writeFileSync(path.join(worktreePath, 'draft.ts'), 'export {}\n');

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    await expectWorkArchived(
      service,
      sessionId,
      worktreePath,
      'draft.ts',
      'export {}\n',
    );
  });

  // 【補足】マーカーがシンボリックリンクの場合は厳密な読み込みに失敗し（不正なファイル種別）、
  // チェックアウトを残して 'marker invalid' 警告を出すことを確認する。
  it('keeps the checkout and warns on an invalid marker', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-44665544009f';
    const { service, worktreePath } = setupWorktreeSession(sessionId);
    // A symlink marker fails the strict read (unsafe file type).
    //
    // 日本語
    // シンボリックリンクのマーカーは厳密な読み込みで失敗する（安全でないファイル種別）。
    fs.rmSync(path.join(worktreePath, '.qwen-session'));
    fs.symlinkSync(
      path.join(workspaceDir, 'file.txt'),
      path.join(worktreePath, '.qwen-session'),
    );

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(warnings()).toContain('marker invalid');
  });

  // 【補足】ブランチ上にメインへマージされていないコミットがある場合、チェックアウトは削除するが
  // ブランチは残し（コミット済みの作業を失わないため）、'removed checkout but kept branch' 警告を出すことを確認する。
  it('removes the checkout but keeps a branch with unmerged commits', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-44665544009b';
    const { service, slug, worktreePath } = setupWorktreeSession(sessionId);
    fs.writeFileSync(path.join(worktreePath, 'work.txt'), 'work\n');
    execFileSync('git', ['add', '.'], { cwd: worktreePath });
    execFileSync('git', ['commit', '-m', 'worktree work'], {
      cwd: worktreePath,
      stdio: 'ignore',
    });

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(false);
    expect(branchExists(workspaceDir, `worktree-${slug}`)).toBe(true);
    expect(warnings()).toContain('removed checkout but kept branch');
  });

  // 【補足】アーカイブ済みセッション（サイドカーも archive 側）を削除した場合も、所有するチェックアウトとブランチを消すことを確認する。
  it('removes the owned checkout for an archived session too', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-44665544009d';
    const slug = `task-${sessionId.slice(-4)}`;
    const worktreePath = gitAddWorktree(workspaceDir, slug);
    writeSessionFile(workspaceDir, sessionId, 'archived');
    const service = new SessionService(workspaceDir);
    const sidecarPath = service.getWorktreeSessionPathForArchiveState(
      sessionId,
      'archived',
    );
    fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
    fs.writeFileSync(
      sidecarPath,
      JSON.stringify({
        slug,
        worktreePath,
        worktreeBranch: `worktree-${slug}`,
        originalCwd: workspaceDir,
        workspaceCwd: workspaceDir,
        originalBranch: 'main',
        originalHeadCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: workspaceDir,
          encoding: 'utf8',
        }).trim(),
      }),
    );
    writeWorktreeMarker(worktreePath, sessionId);

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(false);
    expect(branchExists(workspaceDir, `worktree-${slug}`)).toBe(false);
  });

  // 【補足】呼び出し側が既にバッチのロックを保持している（coordinatorLockHeld: true）場合は、
  // worktree の後始末自体を丸ごと飛ばし、チェックアウトを残すことを確認する（ロックの二重取得を避ける）。
  it('skips cleanup entirely when the caller holds the batch lock', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-44665544009c';
    const { service, worktreePath } = setupWorktreeSession(sessionId);

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
      coordinatorLockHeld: true,
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
  });

  it('keeps both checkouts when the sidecar slug names a different worktree', async () => {
    // The removal call re-derives its target from originalCwd + slug;
    // the equality guard must refuse when that derived target is not
    // the checkout every guard verified.
    //
    // 日本語
    // 削除処理は削除対象を originalCwd + slug から改めて導出する。その導出結果が、すべてのガードで検証済みの
    // チェックアウトと一致しない場合は、等価性ガードが削除を拒否しなければならない。
    // 【補足】このテストでは slug を別の worktree の名前に書き換え、検証済みのチェックアウトも別の worktree も両方残ることを確認する。
    const sessionId = '550e8400-e29b-41d4-a716-4466554400b0';
    const otherPath = gitAddWorktree(workspaceDir, 'task-other-b0');
    const { service, worktreePath } = setupWorktreeSession(sessionId, {
      sidecarOverrides: { slug: 'task-other-b0' },
    });

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(fs.existsSync(otherPath)).toBe(true);
    expect(warnings()).toContain(
      'slug does not resolve to the verified checkout',
    );
  });

  // 【補足】slug が '../..' のようにパストラバーサル（worktree ルートの外へ出る）になっている場合も、
  // 導出先が検証済みチェックアウトと一致しないので削除を拒否する。
  it('keeps the checkout when the sidecar slug escapes the worktree root', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-4466554400b1';
    const { service, worktreePath } = setupWorktreeSession(sessionId, {
      sidecarOverrides: { slug: '../..' },
    });

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(warnings()).toContain(
      'slug does not resolve to the verified checkout',
    );
  });

  // 【補足】作業内容が .gitignore で無視されたパス（.qwen/pr-drafts/）の下にしか無い場合も、
  // 使い捨てのビルド成果物ではないので作業として退避されることを確認する。
  it('preserves the work of a checkout whose only work sits under a git-ignored path (P6 U3 snapshot or keep)', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-4466554400b2';
    const { service, worktreePath } = setupWorktreeSession(sessionId);
    fs.writeFileSync(path.join(worktreePath, '.gitignore'), '.qwen/\n');
    execFileSync('git', ['add', '.gitignore'], { cwd: worktreePath });
    execFileSync('git', ['commit', '-m', 'ignore agent artifacts'], {
      cwd: worktreePath,
      stdio: 'ignore',
    });
    const draft = path.join(worktreePath, '.qwen', 'pr-drafts', 'draft.md');
    fs.mkdirSync(path.dirname(draft), { recursive: true });
    fs.writeFileSync(draft, '# draft\n');

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    await expectWorkArchived(
      service,
      sessionId,
      worktreePath,
      '.qwen/pr-drafts/draft.md',
      '# draft\n',
    );
  });

  it('preserves the work of a checkout with untracked work when the repo hides untracked files (P6 U3 snapshot or keep)', async () => {
    // `status.showUntrackedFiles=no` set on the main repo is shared by
    // every linked worktree; the gate pins its own mode so ambient
    // config cannot make a dirty checkout read clean.
    //
    // 日本語
    // メインリポジトリに設定された `status.showUntrackedFiles=no` は、リンクされたすべての worktree で共有される。
    // 判定処理（gate）は自身のモードを固定しているので、周囲の設定のせいで変更のあるチェックアウトが「きれい」に見えることはない。
    // 【補足】このテストは、その設定下でも未追跡ファイルが作業として検出・退避されることを確認する。
    const sessionId = '550e8400-e29b-41d4-a716-4466554400b3';
    const { service, worktreePath } = setupWorktreeSession(sessionId);
    execFileSync('git', ['config', 'status.showUntrackedFiles', 'no'], {
      cwd: workspaceDir,
    });
    const draft = path.join(worktreePath, 'draft.ts');
    fs.writeFileSync(draft, 'export {}\n');

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    await expectWorkArchived(
      service,
      sessionId,
      worktreePath,
      'draft.ts',
      'export {}\n',
    );
  });

  // 【補足】無視されている内容が node_modules / dist などの再生成可能なビルド成果物だけなら、作業なしと判断して
  // スナップショットを作らずチェックアウトとブランチを削除することを確認する。
  it('cleans a checkout whose only ignored content is disposable build output', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-4466554400b4';
    // The ignore rules live on main so the worktree branch carries no
    // unmerged commits of its own.
    //
    // 日本語
    // 無視ルールは main 側に置くので、worktree のブランチは自分自身の未マージコミットを持たない。
    fs.writeFileSync(
      path.join(workspaceDir, '.gitignore'),
      'node_modules/\ndist/\ncoverage/\n',
    );
    execFileSync('git', ['add', '.gitignore'], { cwd: workspaceDir });
    execFileSync('git', ['commit', '-m', 'ignore build output'], {
      cwd: workspaceDir,
      stdio: 'ignore',
    });
    const { service, slug, worktreePath } = setupWorktreeSession(sessionId);
    fs.mkdirSync(path.join(worktreePath, 'node_modules', 'pkg'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(worktreePath, 'node_modules', 'pkg', 'index.js'),
      'module.exports = {}\n',
    );
    fs.mkdirSync(path.join(worktreePath, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(worktreePath, 'dist', 'bundle.js'), '//\n');

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(false);
    expect(branchExists(workspaceDir, `worktree-${slug}`)).toBe(false);
  });

  it('refuses to fold the record when close reports the session is already closing', async () => {
    // A bridge-internal auto-close (last-detach, idle reaper) holds the
    // session without the coordinator; the child may still hold the
    // checkout as its cwd, so the delete must error instead of folding
    // the record and arming the destructive cleanup.
    //
    // 日本語
    // ブリッジ内部の自動 close（最後の接続解除や、アイドル回収処理 idle reaper による）は、
    // コーディネーターを通さずにセッションを保持している。子プロセスがまだチェックアウトを cwd として使っている可能性があるので、
    // 削除は記録を畳んで（fold: 削除済みとして扱い）破壊的な後始末を起動するのではなく、エラーにしなければならない。
    // 【補足】結果として removed は空、'already closing' を含むエラーが返り、会話記録もチェックアウトも残る。
    const sessionId = '550e8400-e29b-41d4-a716-4466554400b5';
    const { service, worktreePath } = setupWorktreeSession(sessionId);

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: {
        closeSession: vi
          .fn()
          .mockRejectedValue(
            new SessionNotFoundError(
              sessionId,
              'The session is already closing',
              'session_closing',
            ),
          ),
        deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
      },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([]);
    expect(result.errors).toEqual([
      { sessionId, error: expect.stringContaining('already closing') },
    ]);
    expect(fs.existsSync(sessionPath(workspaceDir, sessionId, 'active'))).toBe(
      true,
    );
    expect(fs.existsSync(worktreePath)).toBe(true);
  });

  // 【補足】削除のための close（forDeletion: true）がタイムアウト（BridgeTimeoutError）した場合は、
  // 会話記録・添付ファイル・チェックアウトをすべて残し、'timed out' を含むエラーを返すことを確認する。
  it('preserves the transcript and attachments if the deletion close times out', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-4466554400bf';
    const { service, worktreePath } = setupWorktreeSession(sessionId);
    const closeSession = vi
      .fn()
      .mockRejectedValue(new BridgeTimeoutError('closeSession', 10));
    const deleteSessionAttachments = vi.fn();

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: { closeSession, deleteSessionAttachments },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([]);
    expect(result.errors).toEqual([
      { sessionId, error: expect.stringContaining('timed out') },
    ]);
    expect(closeSession).toHaveBeenCalledWith(sessionId, undefined, {
      forDeletion: true,
    });
    expect(deleteSessionAttachments).not.toHaveBeenCalled();
    expect(fs.existsSync(sessionPath(workspaceDir, sessionId, 'active'))).toBe(
      true,
    );
    expect(fs.existsSync(worktreePath)).toBe(true);
  });

  // 【補足】close が本当の「見つからない」（session_closing ではない SessionNotFoundError）なら、
  // セッションは既に無いので記録を削除し、チェックアウトとブランチも後始末することを確認する。
  it('still folds the record on a genuine not-found close', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-4466554400b6';
    const { service, slug, worktreePath } = setupWorktreeSession(sessionId);

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: {
        closeSession: vi
          .fn()
          .mockRejectedValue(new SessionNotFoundError(sessionId)),
        deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
      },
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(false);
    expect(branchExists(workspaceDir, `worktree-${slug}`)).toBe(false);
  });

  it('preserves the checkout when the workspace generation closes mid-delete', async () => {
    // The destructive step is the only mutation that ran without
    // consulting the workspace-runtime generation guard; it must
    // re-assert before running.
    //
    // 日本語
    // 破壊的な手順は、ワークスペースランタイムの世代（generation）ガードを確認せずに実行される唯一の変更処理である。
    // 実行前に改めて確認（re-assert）しなければならない。
    // 【補足】ここでは添付ファイル削除の途中で世代を「閉じた」ことにし、assertCanMutate が例外を投げるようにする。
    // 会話記録は削除済み（removed）でも、チェックアウトとブランチは残り、警告が出ることを確認する。
    const sessionId = '550e8400-e29b-41d4-a716-4466554400b7';
    const { service, slug, worktreePath } = setupWorktreeSession(sessionId);
    let generationClosed = false;

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: {
        closeSession: vi.fn().mockResolvedValue(undefined),
        deleteSessionAttachments: vi.fn(async () => {
          generationClosed = true;
        }),
      },
      coordinator: new SessionArchiveCoordinator(),
      assertCanMutate: () => {
        if (generationClosed) {
          throw new Error('workspace_generation_closed');
        }
      },
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(branchExists(workspaceDir, `worktree-${slug}`)).toBe(true);
    expect(warnings()).toContain(
      'cleanup execution failed: workspace_generation_closed',
    );
  });

  it('does not certify preservation when the checkout may be partially deleted', async () => {
    // Simulate a removal that deletes the checkout before reporting failure:
    // the failure log must not claim the checkout was preserved.
    //
    // 日本語
    // 失敗を報告する前にチェックアウトを消してしまう削除処理を模擬する:
    // このとき失敗ログは「チェックアウトを保持した」と主張してはならない（'may be partially deleted' と書くべき）。
    const sessionId = '550e8400-e29b-41d4-a716-4466554400b8';
    const { service, worktreePath } = setupWorktreeSession(sessionId);
    vi.spyOn(
      GitWorktreeService.prototype,
      'removeUserWorktree',
    ).mockImplementation(async () => {
      fs.rmSync(worktreePath, { recursive: true, force: true });
      return { success: false, error: 'injected removal failure' };
    });
    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(warnings()).toContain('may be partially deleted');
    expect(warnings()).not.toContain('preserved checkout');
  });

  // 【補足】サイドカーの workspaceCwd / originalCwd が絶対パスでない（空文字）場合は、基準パスが信用できないので残して警告する。
  it('keeps the checkout and warns when a sidecar base is not absolute', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-4466554400b9';
    const { service, worktreePath } = setupWorktreeSession(sessionId, {
      sidecarOverrides: { workspaceCwd: '', originalCwd: '' },
    });

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(warnings()).toContain('sidecar base is not an absolute path');
  });

  // 【補足】サイドカーの workspaceCwd が、呼び出し側から渡されたランタイムのワークスペース（runtimeWorkspaceCwd）と
  // 異なる＝別ワークスペースのものなら、チェックアウトを残して警告する。
  it('keeps the checkout when the sidecar belongs to another workspace', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-4466554400ba';
    const { service, worktreePath } = setupWorktreeSession(sessionId, {
      sidecarOverrides: { workspaceCwd: runtimeDir },
    });

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
      runtimeWorkspaceCwd: workspaceDir,
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(warnings()).toContain('sidecar belongs to another workspace');
  });

  // 【補足】サイドカーの originalCwd が受け入れ可能なルートの外なら、チェックアウトを残して警告する。
  it('keeps the checkout when the sidecar original cwd is foreign', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-4466554400bb';
    const { service, worktreePath } = setupWorktreeSession(sessionId, {
      sidecarOverrides: { originalCwd: runtimeDir },
    });

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
      runtimeWorkspaceCwd: workspaceDir,
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(warnings()).toContain(
      'sidecar original cwd is outside the accepted roots',
    );
  });

  // 【補足】runtimeWorkspaceCwd が渡され、サイドカーと一致する正常な場合は、所有するチェックアウトとブランチを削除できることを確認する。
  it('cleans an owned checkout when the runtime workspace is threaded', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-4466554400bc';
    const { service, slug, worktreePath } = setupWorktreeSession(sessionId);

    const result = await deleteDaemonSessions({
      sessionIds: [sessionId],
      service,
      bridge: cleanupBridge(),
      coordinator: new SessionArchiveCoordinator(),
      runtimeWorkspaceCwd: workspaceDir,
    });

    expect(result.removed).toEqual([sessionId]);
    expect(fs.existsSync(worktreePath)).toBe(false);
    expect(branchExists(workspaceDir, `worktree-${slug}`)).toBe(false);
  });
});

// 【補足】ここからはテスト全体で使うヘルパー関数（function 宣言は巻き上げ（hoisting）されるので、上の describe からも使える）。
// initGitRepo: main ブランチの git リポジトリを初期化し、file.txt を 1 回コミットする。
function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
  });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'file.txt'), 'initial\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'initial'], {
    cwd: dir,
    stdio: 'ignore',
  });
}

// 【補足】`<repo>/.qwen/worktrees/<slug>` に `worktree-<slug>` ブランチ付きの git worktree を追加し、そのパスを返す。
function gitAddWorktree(repoDir: string, slug: string): string {
  const worktreePath = path.join(repoDir, '.qwen', 'worktrees', slug);
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  execFileSync(
    'git',
    ['worktree', 'add', worktreePath, '-b', `worktree-${slug}`],
    {
      cwd: repoDir,
      stdio: 'ignore',
    },
  );
  return worktreePath;
}

// 【補足】worktree 内に所有者マーカー（.qwen-session）を書く。後始末時にこの中身が対象セッション ID と一致するかを確認する。
function writeWorktreeMarker(worktreePath: string, sessionId: string): void {
  fs.writeFileSync(path.join(worktreePath, '.qwen-session'), sessionId);
}

// 【補足】指定ブランチが存在するかを `git branch --list` の出力が空でないかで判定する。
function branchExists(repoDir: string, branch: string): boolean {
  return (
    execFileSync('git', ['branch', '--list', branch], {
      cwd: repoDir,
      encoding: 'utf8',
    }).trim().length > 0
  );
}

// 【補足】会話記録（JSONL）を 1 行だけ書くヘルパー。state が archived なら chats/archive/ に、active なら chats/ に置く。
// recordCwd でレコードの cwd（プロジェクト判定に使われる）を、runtimeBaseDir で保存先ルートを変えられる。
function writeSessionFile(
  workspaceDir: string,
  sessionId: string,
  state: 'active' | 'archived',
  recordCwd = workspaceDir,
  runtimeBaseDir?: string,
): void {
  const chatsDir = path.join(
    new Storage(workspaceDir, runtimeBaseDir).getProjectDir(),
    'chats',
  );
  const targetDir =
    state === 'archived' ? path.join(chatsDir, 'archive') : chatsDir;
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(
    path.join(targetDir, `${sessionId}.jsonl`),
    `${JSON.stringify({
      uuid: 'record-1',
      parentUuid: null,
      sessionId,
      timestamp: '2024-01-01T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'hello' }] },
      cwd: recordCwd,
      version: '1.0.0',
    })}\n`,
  );
}

// 【補足】writeSessionFile と同じ規則で会話記録のパスを返す（存在確認用）。
function sessionPath(
  workspaceDir: string,
  sessionId: string,
  state: 'active' | 'archived',
  runtimeBaseDir?: string,
): string {
  const chatsDir = path.join(
    new Storage(workspaceDir, runtimeBaseDir).getProjectDir(),
    'chats',
  );
  return path.join(
    state === 'archived' ? path.join(chatsDir, 'archive') : chatsDir,
    `${sessionId}.jsonl`,
  );
}

// 【補足】ライフサイクル用サイドカー（worktree サイドカー・PR 記録・プロンプト台帳）を sourceState 側に書き、
// 後で移動を検証するための情報（フィクスチャ）を返す。
async function writeLifecycleSidecars(
  service: SessionService,
  sessionId: string,
  sourceState: 'active' | 'archived',
): Promise<{
  sessionId: string;
  service: SessionService;
  sourceState: 'active' | 'archived';
  pr: { number: number; url: string; createdAt: string };
}> {
  const worktreePath = service.getWorktreeSessionPathForArchiveState(
    sessionId,
    sourceState,
  );
  const prPath = service.getPrSessionPathForArchiveState(
    sessionId,
    sourceState,
  );
  const ledgerPath = path.join(
    path.dirname(prPath),
    `${sessionId}.ledger.jsonl`,
  );
  const pr = {
    number: 10300,
    url: 'https://github.com/QwenLM/qwen-code/pull/10300',
    createdAt: '2026-08-28T00:00:00.000Z',
  };
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  fs.writeFileSync(worktreePath, '{}');
  await writeSessionPrs(prPath, [pr]);
  fs.writeFileSync(ledgerPath, '{"promptId":"p1"}\n');
  return { sessionId, service, sourceState, pr };
}

// 【補足】writeLifecycleSidecars で書いた 3 種類のサイドカーが、元の側から消えて移動先（destinationState）側に
// 存在し、内容（PR 記録・台帳の promptId）が保たれていることを確認する。
async function expectLifecycleSidecarsMoved(
  fixture: Awaited<ReturnType<typeof writeLifecycleSidecars>>,
  destinationState: 'active' | 'archived',
): Promise<void> {
  const { sessionId, service, sourceState, pr } = fixture;
  const sourceWorktree = service.getWorktreeSessionPathForArchiveState(
    sessionId,
    sourceState,
  );
  const destinationWorktree = service.getWorktreeSessionPathForArchiveState(
    sessionId,
    destinationState,
  );
  const sourcePr = service.getPrSessionPathForArchiveState(
    sessionId,
    sourceState,
  );
  const destinationPr = service.getPrSessionPathForArchiveState(
    sessionId,
    destinationState,
  );
  const sourceLedger = path.join(
    path.dirname(sourcePr),
    `${sessionId}.ledger.jsonl`,
  );
  const destinationLedger = path.join(
    path.dirname(destinationPr),
    `${sessionId}.ledger.jsonl`,
  );
  expect(fs.existsSync(sourceWorktree)).toBe(false);
  expect(fs.existsSync(destinationWorktree)).toBe(true);
  expect(fs.existsSync(sourcePr)).toBe(false);
  await expect(readSessionPrs(destinationPr)).resolves.toEqual([pr]);
  expect(fs.existsSync(sourceLedger)).toBe(false);
  expect(fs.readFileSync(destinationLedger, 'utf8')).toContain(
    '"promptId":"p1"',
  );
}

// 【補足】保持スナップショット（retained snapshot）とアーカイブのライフサイクルの検証。
// worktree を「スナップショットしてから削除」した後、サイドカーに worktreeRemoved.archiveKey（どのスナップショットか）が
// 記録されたセッションについて、アーカイブ/解除でスナップショットのペア（.tar.gz と .json の 2 ファイル）が
// サイドカーと一緒に正しく移動し、後で復元できることを確認する。
// 後半は、移動をハードリンク＋unlink の二相（two-phase）で行う処理のクラッシュ復旧・ロールバック・
// 他者のファイルを壊さないための安全策（外部ハードリンクやシンボリックリンクの拒否）を細かく検証する。
describe('retained snapshot archive lifecycle', () => {
  let root: string;
  let coordinator: SessionArchiveCoordinator;

  // 【補足】テストごとに一時ルートディレクトリと新しいコーディネーターを用意する。
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-snapshot-archive-'));
    coordinator = new SessionArchiveCoordinator();
  });

  // 【補足】スパイを復元し、一時ディレクトリを削除する。
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 【補足】「worktree を削除済みで、スナップショットだけが残っている」セッションを作るヘルパー:
  // 1. makeRetainedSession で作業内容あり（dirty）の worktree 付きセッションを作る。
  // 2. 後始末計画を作り、requireSnapshot: true で実行してスナップショットを取ってから worktree を削除する。
  // 3. writeBinding が false でなければ、サイドカーに worktreeRemoved: { archiveKey } を書いて
  //    スナップショットとの関連（binding）を記録する。false の場合は「履歴上の関連が欠けた」状態になる。
  async function removedBinding(
    target: RetentionTestRuntime,
    options: { writeBinding?: boolean; slug?: string } = {},
  ) {
    const session = await makeRetainedSession(target, {
      slug: options.slug ?? 'archive-binding',
      dirty: true,
    });
    const plan = await preclassifyWorktreeCleanup(
      target.service,
      session.id,
      target.repo,
    );
    if (!plan) throw new Error('Fixture has no owned binding');
    const removal = await executeWorktreeCleanup(plan, {
      requireSnapshot: true,
    });
    if (!removal.removed || !removal.snapshot) {
      throw new Error('Fixture removal did not complete');
    }
    const archiveKey = path.basename(removal.snapshot.snapshotPath);
    if (options.writeBinding !== false) {
      await writeWorktreeSession(session.sidecarPath, {
        ...session.sidecar,
        worktreeRemoved: { archiveKey },
      });
    }
    return { ...session, archiveKey, service: target.service };
  }

  // 【補足】ディレクトリ内の、このセッションのスナップショット関連ファイル（`<ID>.*.worktree-snapshot.*`）を名前順で返す。
  function snapshotFiles(directory: string, sessionId: string): string[] {
    if (!fs.existsSync(directory)) return [];
    return fs
      .readdirSync(directory)
      .filter(
        (file) =>
          file.startsWith(`${sessionId}.`) &&
          file.includes('.worktree-snapshot.'),
      )
      .sort();
  }

  // 【補足】指定した側（active / archived）のサイドカーディレクトリから、このセッションの archiveKey に一致する
  // スナップショットのペアを選ぶ（見つからなければ undefined）。
  function selectOwnedPair(
    state: Awaited<ReturnType<typeof removedBinding>>,
    archiveState: 'active' | 'archived',
  ) {
    return selectWorktreeSnapshot({
      directory: path.dirname(
        state.service.getWorktreeSessionPathForArchiveState(
          state.id,
          archiveState,
        ),
      ),
      sessionId: state.id,
      slug: state.sidecar.slug,
      archiveKey: state.archiveKey,
    });
  }

  // 【補足】selectOwnedPair の結果が存在することを表明して返す（`!` は非 null アサーション）。
  async function expectOwnedPair(
    state: Awaited<ReturnType<typeof removedBinding>>,
    archiveState: 'active' | 'archived',
  ) {
    const selected = await selectOwnedPair(state, archiveState);
    expect(selected).toBeDefined();
    return selected!;
  }

  // 【補足】削除済み worktree のスナップショットが、アーカイブでサイドカーと一緒に archive 側へ移り（2 ファイル）、
  // 再アーカイブ（alreadyArchived）でも重複や欠落が起きず、解除で active 側へ戻ること、
  // 最終的に restoreWorktreeFromSessionSnapshot で worktree を再構築でき、ファイルのパーミッション（0o755）まで
  // 復元されることを確認する。
  it('keeps a removed snapshot associated through archive/unarchive and restores it', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const state = await removedBinding(target);
    const archive = await archiveDaemonSessions({
      sessionIds: [state.id],
      service: target.service,
      bridge: { closeSession: async () => {} },
      coordinator,
    });
    expect(archive.archived).toEqual([state.id]);
    expect(archive.errors).toEqual([]);
    const archivedSidecar =
      target.service.getWorktreeSessionPathForArchiveState(
        state.id,
        'archived',
      );
    expect(snapshotFiles(path.dirname(archivedSidecar), state.id)).toHaveLength(
      2,
    );
    expect(snapshotFiles(path.dirname(state.sidecarPath), state.id)).toEqual(
      [],
    );

    const again = await archiveDaemonSessions({
      sessionIds: [state.id],
      service: target.service,
      bridge: { closeSession: async () => {} },
      coordinator,
    });
    expect(again.alreadyArchived).toEqual([state.id]);
    expect(again.errors).toEqual([]);
    await expectOwnedPair(state, 'archived');
    await expect(selectOwnedPair(state, 'active')).resolves.toBeUndefined();
    expect(snapshotFiles(path.dirname(archivedSidecar), state.id)).toHaveLength(
      2,
    );
    const unarchive = await unarchiveDaemonSessions({
      sessionIds: [state.id],
      service: target.service,
      coordinator,
    });
    expect(unarchive.unarchived).toEqual([state.id]);
    expect(unarchive.errors).toEqual([]);
    expect(
      snapshotFiles(path.dirname(state.sidecarPath), state.id),
    ).toHaveLength(2);
    expect(snapshotFiles(path.dirname(archivedSidecar), state.id)).toEqual([]);
    expect(fs.existsSync(state.worktreePath)).toBe(false);

    const restored = await restoreWorktreeFromSessionSnapshot({
      runtime: target.runtime,
      sessionId: state.id,
      archiveCoordinator: new SessionArchiveCoordinator(),
    });
    expect(restored.reconstructed).toBe(true);
    expect(fs.existsSync(path.join(state.worktreePath, 'tracked.txt'))).toBe(
      true,
    );
    expect(
      fs.statSync(path.join(state.worktreePath, 'tracked.txt')).mode & 0o777,
    ).toBe(0o755);
  });

  // 【補足】サイドカーに worktreeRemoved（スナップショットとの関連）が書かれていない状態でアーカイブすると、
  // 移動前に関連を補って（reconcile）archive 側サイドカーに archiveKey を記録すること、再試行しても冪等であること、
  // 解除後に復元できることを確認する。
  it('reconciles a missing historical binding before an archive move and remains idempotent', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const state = await removedBinding(target, { writeBinding: false });
    const archivedSidecar =
      target.service.getWorktreeSessionPathForArchiveState(
        state.id,
        'archived',
      );

    const archived = await archiveDaemonSessions({
      sessionIds: [state.id],
      service: target.service,
      bridge: { closeSession: async () => {} },
      coordinator,
    });

    expect(archived.archived).toEqual([state.id]);
    expect(archived.errors).toEqual([]);
    const record = await readWorktreeSessionStrict(archivedSidecar);
    expect(record.state).toBe('valid');
    if (record.state === 'valid') {
      expect(record.session.worktreeRemoved).toEqual({
        archiveKey: state.archiveKey,
      });
    }
    await expectOwnedPair(state, 'archived');
    await expect(selectOwnedPair(state, 'active')).resolves.toBeUndefined();

    const retried = await archiveDaemonSessions({
      sessionIds: [state.id],
      service: target.service,
      bridge: { closeSession: async () => {} },
      coordinator,
    });
    expect(retried.alreadyArchived).toEqual([state.id]);
    expect(retried.errors).toEqual([]);
    expect(snapshotFiles(path.dirname(archivedSidecar), state.id)).toHaveLength(
      2,
    );
    expect(snapshotFiles(path.dirname(state.sidecarPath), state.id)).toEqual(
      [],
    );

    const unarchived = await unarchiveDaemonSessions({
      sessionIds: [state.id],
      service: target.service,
      coordinator,
    });
    expect(unarchived.errors).toEqual([]);
    await expectOwnedPair(state, 'active');
    await expect(selectOwnedPair(state, 'archived')).resolves.toBeUndefined();
    const restored = await restoreWorktreeFromSessionSnapshot({
      runtime: target.runtime,
      sessionId: state.id,
      archiveCoordinator: coordinator,
    });
    expect(restored.reconstructed).toBe(true);
  });

  // 【補足】同じ側に複数世代のスナップショット（古いコピーを作成時刻 -1 で追加）がある場合、
  // アーカイブでは関連付けられた（archiveKey が一致する）ペアだけを移し、古い世代は元の側に残すことを確認する。
  // 元の側で選択すると残った古い世代が選ばれる＝既存の「最新ペアを選ぶ」規則が保たれている。
  it('keeps the established newest-pair selection for multiple generations on one archive side', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const state = await removedBinding(target, { writeBinding: false });
    const sourcePair = await expectOwnedPair(state, 'active');
    const olderSnapshot = path.join(
      path.dirname(sourcePair.snapshotPath),
      `${state.id}.older.worktree-snapshot.tar.gz`,
    );
    const olderMeta = olderSnapshot.replace(/\.tar\.gz$/, '.json');
    const latestMeta = await readWorktreeSnapshotMeta(sourcePair.metaPath);
    fs.copyFileSync(sourcePair.snapshotPath, olderSnapshot);
    fs.writeFileSync(
      olderMeta,
      JSON.stringify({ ...latestMeta, createdAt: latestMeta.createdAt - 1 }),
    );
    const olderKey = path.basename(olderSnapshot);
    expect(
      await selectWorktreeSnapshot({
        directory: path.dirname(sourcePair.snapshotPath),
        sessionId: state.id,
        slug: state.sidecar.slug,
        archiveKey: olderKey,
      }),
    ).toBeDefined();

    const result = await archiveDaemonSessions({
      sessionIds: [state.id],
      service: target.service,
      bridge: { closeSession: async () => {} },
      coordinator,
    });

    expect(result.errors).toEqual([]);
    const archivedSidecar =
      target.service.getWorktreeSessionPathForArchiveState(
        state.id,
        'archived',
      );
    const record = await readWorktreeSessionStrict(archivedSidecar);
    expect(record.state).toBe('valid');
    if (record.state === 'valid') {
      expect(record.session.worktreeRemoved).toEqual({
        archiveKey: state.archiveKey,
      });
    }
    await expectOwnedPair(state, 'archived');
    expect(snapshotFiles(path.dirname(archivedSidecar), state.id)).toHaveLength(
      2,
    );
    expect(
      await selectWorktreeSnapshot({
        directory: path.dirname(state.sidecarPath),
        sessionId: state.id,
        slug: state.sidecar.slug,
      }),
    ).toMatchObject({ snapshotPath: olderSnapshot });
  });

  // 【補足】セカンダリのワークスペースランタイムで、会話記録だけ先にアーカイブされ、スナップショットのペアが
  // active 側に取り残された（分離した）状態を作る。アーカイブ（alreadyArchived の整合処理）でも解除でも、
  // 最終的にサイドカーとペアが同じ側に揃い、反対側には残らないことを確認する。
  it.each(['archive', 'unarchive'] as const)(
    'reconciles a secondary already-archived separation during %s',
    async (action) => {
      const target = makeRetentionRepo(root, 'secondary');
      const state = await removedBinding(target, { writeBinding: false });
      expect((await target.service.archiveSessions([state.id])).errors).toEqual(
        [],
      );
      const archivedSidecar =
        target.service.getWorktreeSessionPathForArchiveState(
          state.id,
          'archived',
        );
      expect(await selectOwnedPair(state, 'active')).toBeDefined();
      expect(await selectOwnedPair(state, 'archived')).toBeUndefined();

      const result =
        action === 'archive'
          ? await archiveDaemonSessions({
              sessionIds: [state.id],
              service: target.service,
              bridge: { closeSession: async () => {} },
              coordinator,
            })
          : await unarchiveDaemonSessions({
              sessionIds: [state.id],
              service: target.service,
              coordinator,
            });

      expect(result.errors).toEqual([]);
      const currentState = action === 'archive' ? 'archived' : 'active';
      const oppositeState = action === 'archive' ? 'active' : 'archived';
      const currentSidecar =
        target.service.getWorktreeSessionPathForArchiveState(
          state.id,
          currentState,
        );
      const record = await readWorktreeSessionStrict(currentSidecar);
      expect(record.state).toBe('valid');
      if (record.state === 'valid') {
        expect(record.session.worktreeRemoved).toEqual({
          archiveKey: state.archiveKey,
        });
      }
      await expectOwnedPair(state, currentState);
      await expect(
        selectOwnedPair(state, oppositeState),
      ).resolves.toBeUndefined();
      expect(fs.existsSync(archivedSidecar)).toBe(action === 'archive');
    },
  );

  // 【補足】会話記録が既にアーカイブ済みでスナップショットのペアだけを整合させる場合も、worktree 所有権ロック
  // （acquireWorktreeOwnershipOp、ロックキーに worktree 名を含む）を取ってから移動することを確認する。
  it('acquires the worktree ownership lock during already-archived reconciliation', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const state = await removedBinding(target, { writeBinding: false });
    expect((await target.service.archiveSessions([state.id])).errors).toEqual(
      [],
    );
    const lockSpy = vi.spyOn(worktreeOwnership, 'acquireWorktreeOwnershipOp');

    const result = await archiveDaemonSessions({
      sessionIds: [state.id],
      service: target.service,
      bridge: { closeSession: async () => {} },
      coordinator,
    });

    expect(result.alreadyArchived).toEqual([state.id]);
    expect(result.errors).toEqual([]);
    expect(lockSpy).toHaveBeenCalledWith(
      expect.stringContaining(path.basename(state.worktreePath)),
    );
    await expectOwnedPair(state, 'archived');
  });

  // 【補足】resolveConflicts による重複修復のアーカイブで、active 側サイドカーが壊れていても、
  // 残す側（archive）の有効なサイドカーから worktree を特定してロックを取り、ペアを archive 側に揃えることを確認する。
  it('locks the surviving archived sidecar when the active sidecar is invalid during conflict archive', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const state = await removedBinding(target, { writeBinding: false });
    expect((await target.service.archiveSessions([state.id])).errors).toEqual(
      [],
    );
    // Simulate a true active/archived conflict where active sidecar is corrupt
    // while the surviving archived sidecar is valid.
    //
    // 日本語
    // 本当の active/archived 重複を模擬する: active 側のサイドカーは壊れており、残る archived 側のサイドカーは有効。
    fs.writeFileSync(
      state.transcriptPath,
      `${JSON.stringify({
        version: 1,
        sessionId: state.id,
        cwd: state.worktreePath,
        type: 'user',
        role: 'user',
        timestamp: '2026-01-01T00:00:00.000Z',
        content: 'conflict active copy',
      })}\n`,
    );
    fs.writeFileSync(state.sidecarPath, '{corrupt-active-sidecar');
    const lockSpy = vi.spyOn(worktreeOwnership, 'acquireWorktreeOwnershipOp');

    const result = await archiveDaemonSessions({
      sessionIds: [state.id],
      service: target.service,
      bridge: { closeSession: async () => {} },
      coordinator,
      resolveConflicts: true,
    });

    expect(result.resolvedConflicts).toEqual([state.id]);
    expect(result.errors).toEqual([]);
    expect(lockSpy).toHaveBeenCalledWith(
      expect.stringContaining(path.basename(state.worktreePath)),
    );
    await expectOwnedPair(state, 'archived');
  });

  // 【補足】サイドカーのロック対象を調べる際に安全でないファイル種別（ここではハードリンク数 2）に当たった場合、
  // ロックを取らずに処理を続けるのではなく失敗側に倒す（fail closed）ことを確認する。
  // 'Could not read worktree sidecar for archive lock' エラーになり、ペアは active 側に残る。
  it('fails closed instead of running lock-free when sidecar lock inspection hits an unsafe file type', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const state = await removedBinding(target, { writeBinding: true });
    // A hardlinked sidecar (nlink === 2) fails strict inspection with a
    // non-corruption reason; archive must fail closed rather than skip locking.
    //
    // 日本語
    // ハードリンクされたサイドカー（nlink === 2）は、データ破損以外の理由で厳密な検査に失敗する。
    // アーカイブはロックを飛ばすのではなく、失敗側に倒れなければならない。
    const extraLink = `${state.sidecarPath}.extra-link`;
    fs.linkSync(state.sidecarPath, extraLink);
    try {
      const result = await archiveDaemonSessions({
        sessionIds: [state.id],
        service: target.service,
        bridge: { closeSession: async () => {} },
        coordinator,
      });

      expect(result.archived).toEqual([]);
      expect(result.errors).toHaveLength(1);
      expect(String(result.errors[0]?.error)).toContain(
        'Could not read worktree sidecar for archive lock',
      );
      await expectOwnedPair(state, 'active');
    } finally {
      fs.rmSync(extraLink, { force: true });
    }
  });

  // 【補足】active（アーカイブ）/ archived（解除）の両方について、サイドカーがリンク先の無いシンボリックリンクの場合、
  // サイドカー無しとみなす高速経路をロック無しで走らせず、'unsafe sidecar file type' エラーで中止し、
  // 会話記録も移動しないことを確認する。
  it.each(['active', 'archived'] as const)(
    'fails closed on a dangling sidecar symlink instead of running the %s fast path lock-free',
    async (sourceState) => {
      const workspace = path.join(root, `dangling-${sourceState}`);
      const runtimeBaseDir = path.join(root, `storage-dangling-${sourceState}`);
      const service = new SessionService(workspace, { runtimeBaseDir });
      const sessionId = `550e8400-e29b-41d4-a716-44665544${sourceState === 'active' ? '0092' : '0093'}`;
      const sidecarPath = service.getWorktreeSessionPathForArchiveState(
        sessionId,
        sourceState,
      );
      const oppositeState = sourceState === 'active' ? 'archived' : 'active';
      const transcriptPath = sessionPath(
        workspace,
        sessionId,
        sourceState,
        runtimeBaseDir,
      );
      const oppositeTranscriptPath = sessionPath(
        workspace,
        sessionId,
        oppositeState,
        runtimeBaseDir,
      );
      writeSessionFile(
        workspace,
        sessionId,
        sourceState,
        workspace,
        runtimeBaseDir,
      );
      fs.symlinkSync(path.join(root, 'missing-sidecar-target'), sidecarPath);
      const localCoordinator = new SessionArchiveCoordinator();

      const result =
        sourceState === 'active'
          ? await archiveDaemonSessions({
              sessionIds: [sessionId],
              service,
              bridge: { closeSession: async () => {} },
              coordinator: localCoordinator,
            })
          : await unarchiveDaemonSessions({
              sessionIds: [sessionId],
              service,
              coordinator: localCoordinator,
            });
      const moved = 'archived' in result ? result.archived : result.unarchived;

      expect(moved).toEqual([]);
      expect(result.errors).toHaveLength(1);
      expect(String(result.errors[0]?.error)).toContain(
        'Could not read worktree sidecar for archive lock: unsafe sidecar file type',
      );
      expect(fs.existsSync(transcriptPath)).toBe(true);
      expect(fs.existsSync(oppositeTranscriptPath)).toBe(false);
    },
  );

  // 【補足】パーミッションビットが効く環境でのみ実行。サイドカーの親ディレクトリが読めない場合、
  // 「サイドカーが存在しない」と誤認せず、withWorktreeArchiveMove が EACCES で失敗し移動処理（コールバック）を
  // 実行しないことを確認する。
  it.skipIf(!arePermissionBitsEnforced())(
    'does not treat an unreadable sidecar parent as a missing sidecar',
    async () => {
      const workspace = path.join(root, 'unreadable-parent');
      const service = new SessionService(workspace, {
        runtimeBaseDir: path.join(root, 'storage-unreadable-parent'),
      });
      const sessionId = '550e8400-e29b-41d4-a716-446655440096';
      const sidecarPath = service.getWorktreeSessionPathForArchiveState(
        sessionId,
        'active',
      );
      const sidecarParent = path.dirname(sidecarPath);
      fs.mkdirSync(sidecarParent, { recursive: true });
      fs.chmodSync(sidecarParent, 0o000);
      let moved = false;

      try {
        await expect(
          withWorktreeArchiveMove(service, sessionId, 'active', async () => {
            moved = true;
            return 'moved';
          }),
        ).rejects.toThrow(/EACCES/);
        expect(moved).toBe(false);
      } finally {
        fs.chmodSync(sidecarParent, 0o700);
      }
    },
  );

  // 【補足】手動で worktree を消した（スナップショット無し・関連付け無し）セッションでも、整合させるペアが無いだけなので
  // アーカイブは失敗しないことを確認する。無関係な壊れた兄弟サイドカーがあっても影響しない。
  it('does not fail archive for an unbound missing checkout with no snapshot pair', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const session = await makeRetainedSession(target, {
      slug: 'manually-removed-no-snapshot',
    });
    fs.rmSync(session.worktreePath, { recursive: true, force: true });
    // Corrupt sibling sidecar must not break archiving an unrelated session
    // that has no snapshot pair to reconcile.
    //
    // 日本語
    // 壊れた兄弟サイドカーがあっても、整合させるスナップショットのペアを持たない無関係なセッションのアーカイブを壊してはならない。
    fs.writeFileSync(
      path.join(
        path.dirname(session.sidecarPath),
        'corrupt-sibling.worktree.json',
      ),
      '{not-json',
    );

    const result = await archiveDaemonSessions({
      sessionIds: [session.id],
      service: target.service,
      bridge: { closeSession: async () => {} },
      coordinator,
    });

    expect(result.archived).toEqual([session.id]);
    expect(result.errors).toEqual([]);
  });

  // 【補足】同じペアが active 側にも archive 側にも存在する場合、どちらが正しいか選ばずに
  // 'ambiguous across archive states' エラーにし、両側のファイルとサイドカー（worktreeRemoved 未設定）を変更しないことを確認する。
  it('does not choose between historical pairs on both sides of an archive', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const state = await removedBinding(target, { writeBinding: false });
    expect((await target.service.archiveSessions([state.id])).errors).toEqual(
      [],
    );
    const archivedSidecar =
      target.service.getWorktreeSessionPathForArchiveState(
        state.id,
        'archived',
      );
    const sourcePair = await expectOwnedPair(state, 'active');
    for (const file of [sourcePair.snapshotPath, sourcePair.metaPath]) {
      fs.copyFileSync(
        file,
        path.join(path.dirname(archivedSidecar), path.basename(file)),
      );
    }

    const result = await archiveDaemonSessions({
      sessionIds: [state.id],
      service: target.service,
      bridge: { closeSession: async () => {} },
      coordinator,
    });

    expect(result.errors).toHaveLength(1);
    expect(String(result.errors[0]?.error)).toContain(
      'ambiguous across archive states',
    );
    expect(
      snapshotFiles(path.dirname(state.sidecarPath), state.id),
    ).toHaveLength(2);
    expect(snapshotFiles(path.dirname(archivedSidecar), state.id)).toHaveLength(
      2,
    );
    const record = await readWorktreeSessionStrict(archivedSidecar);
    expect(record.state).toBe('valid');
    if (record.state === 'valid') {
      expect(record.session.worktreeRemoved).toBeUndefined();
    }
  });

  // 【補足】反対側（active 側）ディレクトリの lstat が ENOENT 以外（EACCES）で失敗した場合、
  // 「存在しない」と扱わずにエラーにし、ペアを移動せず元のバイト列も変えないことを確認する。
  // fs.promises.lstat を差し替えて、そのディレクトリに対してだけ失敗を注入している。
  it('rejects a non-ENOENT error for the other archive directory without moving the pair', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const state = await removedBinding(target, { writeBinding: false });
    expect((await target.service.archiveSessions([state.id])).errors).toEqual(
      [],
    );
    const archivedSidecar =
      target.service.getWorktreeSessionPathForArchiveState(
        state.id,
        'archived',
      );
    const otherDirectory = path.dirname(state.sidecarPath);
    const sourcePair = await expectOwnedPair(state, 'active');
    const originalBytes = [sourcePair.snapshotPath, sourcePair.metaPath].map(
      (file) => fs.readFileSync(file),
    );
    const failure = Object.assign(
      new Error('injected other archive directory read failure'),
      { code: 'EACCES' },
    );
    const lstat = fs.promises.lstat.bind(fs.promises);
    let injected = false;
    vi.spyOn(fs.promises, 'lstat').mockImplementation(
      async (candidate, options) => {
        if (String(candidate) === otherDirectory) {
          injected = true;
          throw failure;
        }
        return lstat(candidate, options);
      },
    );

    const result = await archiveDaemonSessions({
      sessionIds: [state.id],
      service: target.service,
      bridge: { closeSession: async () => {} },
      coordinator,
    });

    expect(injected).toBe(true);
    expect(result.errors).toHaveLength(1);
    expect(String(result.errors[0]?.error)).toContain(
      'injected other archive directory read failure',
    );
    const record = await readWorktreeSessionStrict(archivedSidecar);
    expect(record.state).toBe('valid');
    if (record.state === 'valid') {
      expect(record.session.worktreeRemoved).toBeUndefined();
    }
    expect(snapshotFiles(path.dirname(archivedSidecar), state.id)).toEqual([]);
    expect(
      snapshotFiles(path.dirname(state.sidecarPath), state.id),
    ).toHaveLength(2);
    expect(
      [sourcePair.snapshotPath, sourcePair.metaPath].map((file) =>
        fs.readFileSync(file),
      ),
    ).toEqual(originalBytes);
  });

  // 【補足】スナップショットの移動（ハードリンクを作ってから元を消す方式）で、2 つ目のファイル（.json）の link が失敗した場合:
  // - 1 つ目（.tar.gz）のリンクをロールバックして、ペアは元の active 側に揃ったまま。
  // - 会話記録のアーカイブ自体は成功（archived）しつつ、失敗が errors に報告される。タスクは無効化済み。
  // - 再試行すると alreadyArchived の整合処理でペアが archive 側へ移り、完全に揃う。
  it('rolls back the first file when the second snapshot link fails and retries', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const state = await removedBinding(target);
    const sourcePair = await expectOwnedPair(state, 'active');
    const archivedSidecar =
      target.service.getWorktreeSessionPathForArchiveState(
        state.id,
        'archived',
      );
    const targetMeta = path.join(
      path.dirname(archivedSidecar),
      path.basename(sourcePair.metaPath),
    );
    const originalBytes = fs.readFileSync(sourcePair.snapshotPath);
    await updateCronTasks(target.repo, () => [
      {
        id: 'snapshot-retry',
        cron: '0 9 * * *',
        prompt: 'p',
        recurring: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: null,
        sessionId: state.id,
      },
    ]);
    const failure = Object.assign(new Error('injected second link failure'), {
      code: 'EIO',
    });
    const link = fs.promises.link.bind(fs.promises);
    let injected = false;
    vi.spyOn(fs.promises, 'link').mockImplementation(
      async (source, destination) => {
        if (
          !injected &&
          String(source) === sourcePair.metaPath &&
          String(destination) === targetMeta
        ) {
          injected = true;
          throw failure;
        }
        return link(source, destination);
      },
    );

    const result = await archiveDaemonSessions({
      sessionIds: [state.id],
      service: target.service,
      bridge: { closeSession: async () => {} },
      coordinator,
    });

    expect(result.archived).toEqual([state.id]);
    expect(result.errors).toEqual([{ sessionId: state.id, error: failure }]);
    expect(injected).toBe(true);
    expect(fs.readFileSync(sourcePair.snapshotPath)).toEqual(originalBytes);
    await expectOwnedPair(state, 'active');
    await expect(selectOwnedPair(state, 'archived')).resolves.toBeUndefined();
    expect(
      (await readCronTasks(target.repo)).find(
        (task) => task.id === 'snapshot-retry',
      )?.enabled,
    ).toBe(false);

    const retry = await archiveDaemonSessions({
      sessionIds: [state.id],
      service: target.service,
      bridge: { closeSession: async () => {} },
      coordinator,
    });
    expect(retry).toMatchObject({
      archived: [],
      alreadyArchived: [state.id],
      errors: [],
    });
    await expect(selectOwnedPair(state, 'active')).resolves.toBeUndefined();
    await expectOwnedPair(state, 'archived');
  });

  // 【補足】ロールバック中に、移動先のスナップショットが他者のファイルに置き換えられていた場合、
  // それを削除せずに AggregateError（'rollback was incomplete'）で失敗することを確認する（他者のデータを消さない）。
  // link のスタブで、2 つ目の link の直前に移動先 .tar.gz を別内容のファイルへ差し替えている。
  it('refuses to unlink a replaced destination snapshot during rollback', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const state = await removedBinding(target);
    const sourcePair = await expectOwnedPair(state, 'active');
    const archivedSidecar =
      target.service.getWorktreeSessionPathForArchiveState(
        state.id,
        'archived',
      );
    const destinationSnapshot = path.join(
      path.dirname(archivedSidecar),
      path.basename(sourcePair.snapshotPath),
    );
    const destinationMeta = path.join(
      path.dirname(archivedSidecar),
      path.basename(sourcePair.metaPath),
    );
    const record = await readWorktreeSessionStrict(state.sidecarPath);
    if (record.state !== 'valid') throw new Error('Missing owner record');
    await writeWorktreeSession(archivedSidecar, record.session);

    const replacementBytes = Buffer.from('replacement-owner-file');
    const link = fs.promises.link.bind(fs.promises);
    let swapped = false;
    vi.spyOn(fs.promises, 'link').mockImplementation(
      async (source, destination) => {
        if (String(destination) === destinationMeta) {
          fs.unlinkSync(destinationSnapshot);
          fs.writeFileSync(destinationSnapshot, replacementBytes);
          swapped = true;
          throw Object.assign(new Error('injected second link failure'), {
            code: 'EIO',
          });
        }
        await link(source, destination);
      },
    );

    const failure = await moveWorktreeSnapshotsWithSession(
      target.service,
      state.id,
      'archived',
    ).catch((error: unknown) => error);
    expect(swapped).toBe(true);
    expect(failure).toBeInstanceOf(AggregateError);
    if (failure instanceof AggregateError) {
      expect(failure.message).toBe(
        'Worktree snapshot move failed and rollback was incomplete',
      );
      expect(
        failure.errors.some(
          (cause) =>
            cause instanceof Error &&
            cause.message.includes(
              'Refusing to roll back a replaced snapshot link',
            ),
        ),
      ).toBe(true);
    }
    expect(fs.readFileSync(destinationSnapshot)).toEqual(replacementBytes);
    // Two-phase move keeps the source pair completely intact when phase-1 linking fails.
    // 二相移動では、フェーズ 1 のリンク作成が失敗しても移動元のペアは完全に無傷のまま残る
    expect(fs.existsSync(sourcePair.snapshotPath)).toBe(true);
    expect(fs.existsSync(sourcePair.metaPath)).toBe(true);
    expect(fs.existsSync(destinationMeta)).toBe(false);
    await expectOwnedPair(state, 'active');
  });

  // 【補足】スナップショットの二相移動（フェーズ 1: 移動先にハードリンクを作る / フェーズ 2: 移動元を unlink する）が
  // 途中でクラッシュした 3 つの状態から、次回の移動で正しく完了できることを確認する:
  // - phase1-mid: .tar.gz だけリンク済み
  // - between-phases: 両方リンク済み（移動元も残っている）
  // - phase2-mid: 両方リンク済みで、移動元の .tar.gz だけ削除済み
  // 完了後は移動元が無く、移動先のリンク数（nlink）が 1、内容が元と同一であることを検証する。
  // 後半の 2 つの陰性対照（negative control）では、第三者のハードリンクや別 inode の衝突ファイルがある場合に
  // 失敗側に倒れ、他者のファイルを変更しないことを確認する。
  it('completes interrupted two-phase snapshot moves across all crash boundaries and refuses foreign hardlinks', async () => {
    for (const boundary of [
      'phase1-mid',
      'between-phases',
      'phase2-mid',
    ] as const) {
      const target = makeRetentionRepo(root, `crash-${boundary}`);
      const state = await removedBinding(target);
      const sourcePair = await expectOwnedPair(state, 'active');
      const archivedSidecar =
        target.service.getWorktreeSessionPathForArchiveState(
          state.id,
          'archived',
        );
      const destinationDir = path.dirname(archivedSidecar);
      const destinationSnapshot = path.join(
        destinationDir,
        path.basename(sourcePair.snapshotPath),
      );
      const destinationMeta = path.join(
        destinationDir,
        path.basename(sourcePair.metaPath),
      );
      const expectedArchiveBytes = fs.readFileSync(sourcePair.snapshotPath);
      const expectedMetaBytes = fs.readFileSync(sourcePair.metaPath);
      const record = await readWorktreeSessionStrict(state.sidecarPath);
      if (record.state !== 'valid') throw new Error('Missing owner record');
      await writeWorktreeSession(archivedSidecar, record.session);
      fs.mkdirSync(destinationDir, { recursive: true });

      // 【補足】クラッシュ境界ごとに、途中まで進んだ状態を fs.linkSync / unlinkSync で手作業で再現する。
      if (boundary === 'phase1-mid') {
        fs.linkSync(sourcePair.snapshotPath, destinationSnapshot);
      } else if (boundary === 'between-phases') {
        fs.linkSync(sourcePair.snapshotPath, destinationSnapshot);
        fs.linkSync(sourcePair.metaPath, destinationMeta);
      } else {
        fs.linkSync(sourcePair.snapshotPath, destinationSnapshot);
        fs.linkSync(sourcePair.metaPath, destinationMeta);
        fs.unlinkSync(sourcePair.snapshotPath);
      }

      await moveWorktreeSnapshotsWithSession(
        target.service,
        state.id,
        'archived',
      );

      expect(fs.existsSync(sourcePair.snapshotPath)).toBe(false);
      expect(fs.existsSync(sourcePair.metaPath)).toBe(false);
      expect(fs.lstatSync(destinationSnapshot, { bigint: true }).nlink).toBe(
        1n,
      );
      expect(fs.lstatSync(destinationMeta, { bigint: true }).nlink).toBe(1n);
      expect(fs.readFileSync(destinationSnapshot)).toEqual(
        expectedArchiveBytes,
      );
      expect(fs.readFileSync(destinationMeta)).toEqual(expectedMetaBytes);
      await expectOwnedPair(state, 'archived');
    }

    // Negative control 1: foreign hardlink outside source/destination stays fail-closed.
    // 陰性対照 1: 移動元/移動先以外にある第三者のハードリンクは、失敗側に倒れたままにする
    const foreignTarget = makeRetentionRepo(root, 'crash-foreign-link');
    const foreignState = await removedBinding(foreignTarget);
    const foreignPair = await expectOwnedPair(foreignState, 'active');
    const foreignArchivedSidecar =
      foreignTarget.service.getWorktreeSessionPathForArchiveState(
        foreignState.id,
        'archived',
      );
    const foreignRecord = await readWorktreeSessionStrict(
      foreignState.sidecarPath,
    );
    if (foreignRecord.state !== 'valid') {
      throw new Error('Missing foreign owner record');
    }
    await writeWorktreeSession(foreignArchivedSidecar, foreignRecord.session);
    const thirdAlias = path.join(root, 'third-party-hardlink.tar.gz');
    fs.linkSync(foreignPair.snapshotPath, thirdAlias);
    await expect(
      moveWorktreeSnapshotsWithSession(
        foreignTarget.service,
        foreignState.id,
        'archived',
      ),
    ).rejects.toThrow(/not an owned regular file/i);
    expect(fs.existsSync(foreignPair.snapshotPath)).toBe(true);

    // Negative control 2: twin on one member + conflicting different-inode destination on the other.
    // 陰性対照 2: 片方のファイルはリンク済みの双子（twin）、もう片方は移動先に別 inode の衝突ファイルがある
    const conflictTarget = makeRetentionRepo(root, 'crash-conflict');
    const conflictState = await removedBinding(conflictTarget);
    const conflictPair = await expectOwnedPair(conflictState, 'active');
    const conflictArchivedSidecar =
      conflictTarget.service.getWorktreeSessionPathForArchiveState(
        conflictState.id,
        'archived',
      );
    const conflictRecord = await readWorktreeSessionStrict(
      conflictState.sidecarPath,
    );
    if (conflictRecord.state !== 'valid') {
      throw new Error('Missing conflict owner record');
    }
    await writeWorktreeSession(conflictArchivedSidecar, conflictRecord.session);
    const conflictDestDir = path.dirname(conflictArchivedSidecar);
    fs.mkdirSync(conflictDestDir, { recursive: true });
    const conflictDestSnapshot = path.join(
      conflictDestDir,
      path.basename(conflictPair.snapshotPath),
    );
    const conflictDestMeta = path.join(
      conflictDestDir,
      path.basename(conflictPair.metaPath),
    );
    fs.linkSync(conflictPair.snapshotPath, conflictDestSnapshot);
    fs.writeFileSync(conflictDestMeta, '{"foreign":true}');
    await expect(
      moveWorktreeSnapshotsWithSession(
        conflictTarget.service,
        conflictState.id,
        'archived',
      ),
    ).rejects.toThrow();
    expect(fs.readFileSync(conflictDestMeta, 'utf8')).toBe('{"foreign":true}');
  });

  // 【補足】link の直前に移動元の .tar.gz が別内容のファイルへアトミックに置き換えられた（rename）場合、
  // 'Snapshot source changed during move' で失敗し、作ってしまった移動先の双子リンクだけを安全に消して、
  // 置き換え後の移動元（nlink 1）を傷つけないことを確認する。ロールバックは完全に成功するので AggregateError ではない。
  it('safely unlinks its twin without poisoning the replacement when source is atomically replaced before link', async () => {
    const target = makeRetentionRepo(root, 'source-replaced-before-link');
    const state = await removedBinding(target);
    const sourcePair = await expectOwnedPair(state, 'active');
    const archivedSidecar =
      target.service.getWorktreeSessionPathForArchiveState(
        state.id,
        'archived',
      );
    const destinationSnapshot = path.join(
      path.dirname(archivedSidecar),
      path.basename(sourcePair.snapshotPath),
    );
    const record = await readWorktreeSessionStrict(state.sidecarPath);
    if (record.state !== 'valid') throw new Error('Missing owner record');
    await writeWorktreeSession(archivedSidecar, record.session);

    const replacementBytes = Buffer.from('atomically-replaced-source');
    const link = fs.promises.link.bind(fs.promises);
    let replaced = false;
    vi.spyOn(fs.promises, 'link').mockImplementation(
      async (source, destination) => {
        if (!replaced && String(source) === sourcePair.snapshotPath) {
          replaced = true;
          const tempPath = `${sourcePair.snapshotPath}.replacement`;
          fs.writeFileSync(tempPath, replacementBytes);
          fs.renameSync(tempPath, sourcePair.snapshotPath);
        }
        await link(source, destination);
      },
    );

    const failure = await moveWorktreeSnapshotsWithSession(
      target.service,
      state.id,
      'archived',
    ).catch((error: unknown) => error);
    expect(replaced).toBe(true);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(AggregateError);
    expect((failure as Error).message).toContain(
      'Snapshot source changed during move',
    );
    expect(fs.existsSync(destinationSnapshot)).toBe(false);
    expect(fs.readFileSync(sourcePair.snapshotPath)).toEqual(replacementBytes);
    expect(fs.lstatSync(sourcePair.snapshotPath, { bigint: true }).nlink).toBe(
      1n,
    );
  });

  // 【補足】フェーズ 1 途中のクラッシュ状態からの復旧中に、フェーズ 2 の 2 つ目の unlink（移動元 .json）が EBUSY で失敗した場合、
  // 移動先に両ファイルを保持してペアを分断しない（.json は移動元と移動先で nlink 2 のまま）こと、
  // スパイを外して再試行すれば移動が完了することを確認する。
  it('does not split an interrupted move when phase-2 second unlink fails during recovery', async () => {
    const target = makeRetentionRepo(root, 'phase2-recovery-unlink-failure');
    const state = await removedBinding(target);
    const sourcePair = await expectOwnedPair(state, 'active');
    const archivedSidecar =
      target.service.getWorktreeSessionPathForArchiveState(
        state.id,
        'archived',
      );
    const destinationDir = path.dirname(archivedSidecar);
    const destinationSnapshot = path.join(
      destinationDir,
      path.basename(sourcePair.snapshotPath),
    );
    const destinationMeta = path.join(
      destinationDir,
      path.basename(sourcePair.metaPath),
    );
    const expectedArchiveBytes = fs.readFileSync(sourcePair.snapshotPath);
    const expectedMetaBytes = fs.readFileSync(sourcePair.metaPath);
    const record = await readWorktreeSessionStrict(state.sidecarPath);
    if (record.state !== 'valid') throw new Error('Missing owner record');
    await writeWorktreeSession(archivedSidecar, record.session);
    fs.mkdirSync(destinationDir, { recursive: true });
    // Phase 1 mid crash: tar is linked across source and destination, meta is sourceOnly.
    // フェーズ 1 途中でのクラッシュ: tar は移動元と移動先にリンクされ、meta は移動元のみ（sourceOnly）にある
    fs.linkSync(sourcePair.snapshotPath, destinationSnapshot);

    const unlink = fs.promises.unlink.bind(fs.promises);
    let injected = false;
    const unlinkSpy = vi
      .spyOn(fs.promises, 'unlink')
      .mockImplementation(async (targetPath) => {
        if (!injected && String(targetPath) === sourcePair.metaPath) {
          injected = true;
          throw Object.assign(new Error('injected second unlink EBUSY'), {
            code: 'EBUSY',
          });
        }
        await unlink(targetPath);
      });

    await expect(
      moveWorktreeSnapshotsWithSession(target.service, state.id, 'archived'),
    ).rejects.toThrow('injected second unlink EBUSY');
    expect(injected).toBe(true);
    // Destination must still hold both members so the pair is not split.
    // ペアが分断されないよう、移動先は両方のファイルを保持していなければならない
    expect(fs.existsSync(destinationSnapshot)).toBe(true);
    expect(fs.existsSync(destinationMeta)).toBe(true);
    expect(fs.existsSync(sourcePair.metaPath)).toBe(true);
    expect(fs.lstatSync(destinationMeta, { bigint: true }).nlink).toBe(2n);

    unlinkSpy.mockRestore();
    await moveWorktreeSnapshotsWithSession(
      target.service,
      state.id,
      'archived',
    );
    expect(fs.existsSync(sourcePair.snapshotPath)).toBe(false);
    expect(fs.existsSync(sourcePair.metaPath)).toBe(false);
    expect(fs.lstatSync(destinationSnapshot, { bigint: true }).nlink).toBe(1n);
    expect(fs.lstatSync(destinationMeta, { bigint: true }).nlink).toBe(1n);
    expect(fs.readFileSync(destinationSnapshot)).toEqual(expectedArchiveBytes);
    expect(fs.readFileSync(destinationMeta)).toEqual(expectedMetaBytes);
    await expectOwnedPair(state, 'archived');
  });

  // 【補足】フェーズ 2 の 2 つ目の unlink と、移動元へ戻すロールバックの link が両方とも EACCES で失敗した場合、
  // AggregateError で失敗しつつ移動先のペアは揃ったまま（復旧可能）であること、障害が無くなれば再試行で完了することを確認する。
  it('keeps destination pair recoverable when phase-2 second unlink and source rollback both fail', async () => {
    const target = makeRetentionRepo(root, 'move-phase2-rollback-failure');
    const state = await removedBinding(target);
    const sourcePair = await expectOwnedPair(state, 'active');
    const archivedSidecar =
      target.service.getWorktreeSessionPathForArchiveState(
        state.id,
        'archived',
      );
    const destinationDir = path.dirname(archivedSidecar);
    const destinationSnapshot = path.join(
      destinationDir,
      path.basename(sourcePair.snapshotPath),
    );
    const destinationMeta = path.join(
      destinationDir,
      path.basename(sourcePair.metaPath),
    );
    const expectedArchiveBytes = fs.readFileSync(sourcePair.snapshotPath);
    const expectedMetaBytes = fs.readFileSync(sourcePair.metaPath);
    const record = await readWorktreeSessionStrict(state.sidecarPath);
    if (record.state !== 'valid') throw new Error('Missing owner record');
    await writeWorktreeSession(archivedSidecar, record.session);

    const unlink = fs.promises.unlink.bind(fs.promises);
    const link = fs.promises.link.bind(fs.promises);
    let sourceDirFaulted = false;
    const unlinkSpy = vi
      .spyOn(fs.promises, 'unlink')
      .mockImplementation(async (targetPath) => {
        if (String(targetPath) === sourcePair.metaPath) {
          sourceDirFaulted = true;
          throw Object.assign(new Error('source dir EACCES on second unlink'), {
            code: 'EACCES',
          });
        }
        await unlink(targetPath);
      });
    const linkSpy = vi
      .spyOn(fs.promises, 'link')
      .mockImplementation(async (existingPath, newPath) => {
        if (sourceDirFaulted && String(newPath) === sourcePair.snapshotPath) {
          throw Object.assign(new Error('source dir EACCES on rollback link'), {
            code: 'EACCES',
          });
        }
        await link(existingPath, newPath);
      });

    await expect(
      moveWorktreeSnapshotsWithSession(target.service, state.id, 'archived'),
    ).rejects.toBeInstanceOf(AggregateError);
    expect(sourceDirFaulted).toBe(true);
    // Pass-1 rollback failure must not unlink destinationMeta and split the pair.
    // 1 回目のロールバック失敗で destinationMeta を unlink してペアを分断してはならない
    expect(fs.existsSync(destinationSnapshot)).toBe(true);
    expect(fs.existsSync(destinationMeta)).toBe(true);
    expect(fs.existsSync(sourcePair.metaPath)).toBe(true);
    expect(fs.lstatSync(destinationMeta, { bigint: true }).nlink).toBe(2n);

    unlinkSpy.mockRestore();
    linkSpy.mockRestore();
    await moveWorktreeSnapshotsWithSession(
      target.service,
      state.id,
      'archived',
    );
    expect(fs.existsSync(sourcePair.snapshotPath)).toBe(false);
    expect(fs.existsSync(sourcePair.metaPath)).toBe(false);
    expect(fs.lstatSync(destinationSnapshot, { bigint: true }).nlink).toBe(1n);
    expect(fs.lstatSync(destinationMeta, { bigint: true }).nlink).toBe(1n);
    expect(fs.readFileSync(destinationSnapshot)).toEqual(expectedArchiveBytes);
    expect(fs.readFileSync(destinationMeta)).toEqual(expectedMetaBytes);
    await expectOwnedPair(state, 'archived');
  });

  // 【補足】移動先ディレクトリ（archive 側）がワークスペース外を指すシンボリックリンクにすり替えられている場合、
  // そのリンクを辿らず、移動元のファイルも消さずに失敗することを確認する（ディレクトリすり替え攻撃の防止）。
  it('refuses to follow a symlinked destination directory during interrupted recovery or snapshot move', async () => {
    const target = makeRetentionRepo(root, 'symlink-dest-dir-boundary');
    const state = await removedBinding(target);
    const sourcePair = await expectOwnedPair(state, 'active');
    const archivedSidecar =
      target.service.getWorktreeSessionPathForArchiveState(
        state.id,
        'archived',
      );
    const archivedDir = path.dirname(archivedSidecar);
    const outsideDir = path.join(root, 'outside-archive-target');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.rmSync(archivedDir, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, archivedDir, 'dir');

    const record = await readWorktreeSessionStrict(state.sidecarPath);
    if (record.state !== 'valid') throw new Error('Missing owner record');
    await writeWorktreeSession(
      path.join(outsideDir, path.basename(archivedSidecar)),
      record.session,
    );
    // Even if a matching twin exists in the symlink target, recovery must not
    // follow the directory-level symlink or unlink source entries.
    //
    // 日本語
    // シンボリックリンク先に一致する双子があったとしても、復旧処理はディレクトリ単位のシンボリックリンクを辿ったり、
    // 移動元のエントリを unlink したりしてはならない。
    const outsideSnapshot = path.join(
      outsideDir,
      path.basename(sourcePair.snapshotPath),
    );
    fs.linkSync(sourcePair.snapshotPath, outsideSnapshot);

    await expect(
      moveWorktreeSnapshotsWithSession(target.service, state.id, 'archived'),
    ).rejects.toThrow();
    expect(fs.existsSync(sourcePair.snapshotPath)).toBe(true);
    expect(fs.existsSync(sourcePair.metaPath)).toBe(true);
    expect(
      fs.existsSync(path.join(outsideDir, path.basename(sourcePair.metaPath))),
    ).toBe(false);
  });

  // 【補足】中断された移動の復旧中、移動元のみ（sourceOnly）の .json を分類した後、link する直前に
  // 第三者のハードリンクが追加された（nlink が 1 → 2 に増えた）場合、link を拒否して
  // 'Snapshot source changed during move' で失敗することを確認する。lstat を差し替え、2 回目の lstat 時にリンクを追加している。
  it('refuses to link a sourceOnly member during interrupted recovery if it gains a foreign hardlink before link', async () => {
    const target = makeRetentionRepo(root, 'interrupted-foreign-nlink-race');
    const state = await removedBinding(target);
    const sourcePair = await expectOwnedPair(state, 'active');
    const archivedSidecar =
      target.service.getWorktreeSessionPathForArchiveState(
        state.id,
        'archived',
      );
    const destinationDir = path.dirname(archivedSidecar);
    const destinationSnapshot = path.join(
      destinationDir,
      path.basename(sourcePair.snapshotPath),
    );
    const destinationMeta = path.join(
      destinationDir,
      path.basename(sourcePair.metaPath),
    );
    const record = await readWorktreeSessionStrict(state.sidecarPath);
    if (record.state !== 'valid') throw new Error('Missing owner record');
    await writeWorktreeSession(archivedSidecar, record.session);
    fs.mkdirSync(destinationDir, { recursive: true });
    // Phase 1 mid crash: tar is linked, meta is sourceOnly (nlink === 1).
    // フェーズ 1 途中でのクラッシュ: tar はリンク済み、meta は移動元のみ（nlink === 1
    fs.linkSync(sourcePair.snapshotPath, destinationSnapshot);

    const foreignLink = path.join(root, 'concurrent-foreign-meta-link.json');
    const origLstat = fs.promises.lstat.bind(fs.promises);
    let metaLstatCount = 0;
    const lstatSpy = vi
      .spyOn(fs.promises, 'lstat')
      .mockImplementation(async (targetPath, options) => {
        if (String(targetPath) === sourcePair.metaPath) {
          metaLstatCount += 1;
          // 1st lstat is inside classifyInterruptedSnapshotMove (sees nlink === 1).
          // 2nd lstat is right before fs.link in finishInterruptedSnapshotMove:
          // add an external hardlink so nlink rises to 2 without replacing inode.
          //
          // 日本語
          // 1 回目の lstat は classifyInterruptedSnapshotMove の中で行われる（nlink === 1 が見える）。
          // 2 回目の lstat は finishInterruptedSnapshotMove で fs.link の直前に行われる:
          // ここで外部のハードリンクを追加し、inode は置き換えずに nlink だけを 2 に増やす。
          if (metaLstatCount === 2) {
            fs.linkSync(sourcePair.metaPath, foreignLink);
          }
        }
        return origLstat(targetPath, options as never);
      });

    try {
      await expect(
        moveWorktreeSnapshotsWithSession(target.service, state.id, 'archived'),
      ).rejects.toThrow(/Snapshot source changed during move/);
    } finally {
      lstatSpy.mockRestore();
    }
    expect(metaLstatCount).toBeGreaterThanOrEqual(2);
    expect(fs.existsSync(destinationMeta)).toBe(false);
    expect(fs.existsSync(sourcePair.metaPath)).toBe(true);
  });

  // 【補足】中断された移動の復旧中、移動元のみの .json が分類後〜link 前に新しい inode へ置き換えられた場合、
  // 作った双子リンクを消してロールバックし、置き換え後のファイル（nlink 1）をそのまま残すことを確認する。
  it('rolls back safely when a sourceOnly member is replaced with a new inode between classify and link during interrupted recovery', async () => {
    const target = makeRetentionRepo(root, 'interrupted-source-inode-swap');
    const state = await removedBinding(target);
    const sourcePair = await expectOwnedPair(state, 'active');
    const archivedSidecar =
      target.service.getWorktreeSessionPathForArchiveState(
        state.id,
        'archived',
      );
    const destinationDir = path.dirname(archivedSidecar);
    const destinationSnapshot = path.join(
      destinationDir,
      path.basename(sourcePair.snapshotPath),
    );
    const destinationMeta = path.join(
      destinationDir,
      path.basename(sourcePair.metaPath),
    );
    const record = await readWorktreeSessionStrict(state.sidecarPath);
    if (record.state !== 'valid') throw new Error('Missing owner record');
    await writeWorktreeSession(archivedSidecar, record.session);
    fs.mkdirSync(destinationDir, { recursive: true });
    // Phase 1 mid crash: tar is linked, meta is sourceOnly (nlink === 1).
    // フェーズ 1 途中でのクラッシュ: tar はリンク済み、meta は移動元のみ（nlink === 1
    fs.linkSync(sourcePair.snapshotPath, destinationSnapshot);

    const replacementBytes = Buffer.from('{"replaced":true}\n');
    const link = fs.promises.link.bind(fs.promises);
    let swapped = false;
    const linkSpy = vi
      .spyOn(fs.promises, 'link')
      .mockImplementation(async (existingPath, newPath) => {
        if (!swapped && String(newPath) === destinationMeta) {
          swapped = true;
          // Atomically replace the source with a NEW inode after its
          // identity was recorded but before the hardlink is created.
          //
          // 日本語
          // 識別情報（identity）を記録した後、ハードリンクを作る前に、移動元を「新しい」inode でアトミックに置き換える。
          const tempPath = `${sourcePair.metaPath}.replacement`;
          fs.writeFileSync(tempPath, replacementBytes);
          fs.renameSync(tempPath, sourcePair.metaPath);
        }
        await link(existingPath, newPath);
      });

    let failure: unknown;
    try {
      await moveWorktreeSnapshotsWithSession(
        target.service,
        state.id,
        'archived',
      ).catch((error: unknown) => {
        failure = error;
      });
    } finally {
      linkSpy.mockRestore();
    }
    expect(swapped).toBe(true);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(AggregateError);
    expect((failure as Error).message).toContain(
      'Snapshot source changed during move',
    );
    // The freshly created twin of the replacement inode must be unlinked so
    // the replacement source is left intact at nlink === 1.
    //
    // 日本語
    // 置き換え後の inode に対して作られたばかりの双子リンクは unlink し、置き換え後の移動元を nlink === 1 のまま無傷で残さなければならない。
    expect(fs.existsSync(destinationMeta)).toBe(false);
    expect(fs.readFileSync(sourcePair.metaPath)).toEqual(replacementBytes);
    expect(fs.lstatSync(sourcePair.metaPath, { bigint: true }).nlink).toBe(1n);
  });

  // 【補足】link 直後の識別確認（移動先の lstat）が 1 回だけ EIO で失敗した場合、作ったリンクを消して
  // 移動元を nlink 1 の元の状態へ戻し（ペアは active 側）、再試行すれば移動が完了することを確認する。
  it('rolls back a post-link identity probe failure and retries', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const state = await removedBinding(target);
    const sourcePair = await expectOwnedPair(state, 'active');
    const archivedSidecar =
      target.service.getWorktreeSessionPathForArchiveState(
        state.id,
        'archived',
      );
    const destinationSnapshot = path.join(
      path.dirname(archivedSidecar),
      path.basename(sourcePair.snapshotPath),
    );
    const record = await readWorktreeSessionStrict(state.sidecarPath);
    if (record.state !== 'valid') throw new Error('Missing owner record');
    await writeWorktreeSession(archivedSidecar, record.session);
    const failure = Object.assign(new Error('injected post-link lstat'), {
      code: 'EIO',
    });
    const link = fs.promises.link.bind(fs.promises);
    let linked = false;
    vi.spyOn(fs.promises, 'link').mockImplementation(
      async (source, destination) => {
        await link(source, destination);
        if (String(destination) === destinationSnapshot) linked = true;
      },
    );
    const lstat = fs.promises.lstat.bind(fs.promises);
    let injected = false;
    vi.spyOn(fs.promises, 'lstat').mockImplementation(
      async (candidate, options) => {
        if (linked && !injected && String(candidate) === destinationSnapshot) {
          injected = true;
          throw failure;
        }
        return lstat(candidate, options);
      },
    );

    await expect(
      moveWorktreeSnapshotsWithSession(target.service, state.id, 'archived'),
    ).rejects.toMatchObject({ message: 'injected post-link lstat' });
    expect(injected).toBe(true);
    expect(fs.statSync(sourcePair.snapshotPath, { bigint: true }).nlink).toBe(
      1n,
    );
    expect(fs.existsSync(destinationSnapshot)).toBe(false);
    await expectOwnedPair(state, 'active');
    await expect(selectOwnedPair(state, 'archived')).resolves.toBeUndefined();

    await expect(
      moveWorktreeSnapshotsWithSession(target.service, state.id, 'archived'),
    ).resolves.toBeUndefined();
    await expectOwnedPair(state, 'archived');
    await expect(selectOwnedPair(state, 'active')).resolves.toBeUndefined();
  });

  // 【補足】移動の途中で、移動したはずの移動先ペアの片方（.json）が消えて不完全になった場合、
  // 'The moved snapshot pair is unavailable' を含む AggregateError で失敗し、ペアは移動元（active 側）に残ることを確認する。
  // unlink のスタブで、移動元 .json を消す代わりに移動先 .json を消している。
  it('fails when the freshly moved pair is no longer complete', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const state = await removedBinding(target);
    const sourcePair = await expectOwnedPair(state, 'active');
    const destinationSidecar =
      target.service.getWorktreeSessionPathForArchiveState(
        state.id,
        'archived',
      );
    const destinationMeta = path.join(
      path.dirname(destinationSidecar),
      path.basename(sourcePair.metaPath),
    );
    const record = await readWorktreeSessionStrict(state.sidecarPath);
    if (record.state !== 'valid') {
      throw new Error('The migration fixture has no valid owner record');
    }
    // Model the record mutation being durable while the source pair has not
    // yet moved. The directory and owner provenance remain real.
    //
    // 日本語
    // レコード（サイドカー）の書き換えは永続化済みだが、移動元のペアはまだ移動していない状態をモデル化する。
    // ディレクトリと所有者の出自（provenance）は本物のままにする。
    await writeWorktreeSession(destinationSidecar, record.session);
    const unlink = fs.promises.unlink.bind(fs.promises);
    let discardedDestination = false;
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => {
      if (String(file) === sourcePair.metaPath) {
        await unlink(destinationMeta);
        discardedDestination = true;
        return;
      }
      await unlink(file);
    });

    const failure = await moveWorktreeSnapshotsWithSession(
      target.service,
      state.id,
      'archived',
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    if (!(failure instanceof AggregateError)) {
      throw new Error('Expected the missing moved pair to fail');
    }
    expect(failure.errors[0]).toMatchObject({
      message: 'The moved snapshot pair is unavailable',
    });
    expect(discardedDestination).toBe(true);
    await expectOwnedPair(state, 'active');
  });

  // 【補足】スナップショット移動の unlink 失敗（EIO）と、タスク更新の失敗（cron ファイルをディレクトリに置き換え）が
  // 同時に起きた場合:
  // - 会話記録のアーカイブ自体は成功（archived）し、2 つの後続失敗が 1 つの AggregateError にまとめられ、
  //   そのメッセージに両方の失敗内容が含まれる。
  // - 移動はロールバックされ、ペアは元の active 側に元のバイト列のまま残る。
  // - 障害を取り除いて再試行すると、alreadyArchived の整合処理でペアの移動とタスクの無効化が両方完了する。
  it('rolls back an unlink failure, aggregates task failure, and retries both', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const state = await removedBinding(target);
    const sourcePair = await expectOwnedPair(state, 'active');
    const originalBytes = fs.readFileSync(sourcePair.snapshotPath);
    await updateCronTasks(target.repo, () => [
      {
        id: 'double-maintenance-failure',
        cron: '0 9 * * *',
        prompt: 'p',
        recurring: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: null,
        sessionId: state.id,
      },
    ]);
    const cronFile = getCronFilePath(target.repo);
    const cronContents = fs.readFileSync(cronFile);
    fs.rmSync(cronFile);
    fs.mkdirSync(cronFile);
    const failure = Object.assign(new Error('injected first unlink failure'), {
      code: 'EIO',
    });
    const unlink = fs.promises.unlink.bind(fs.promises);
    let injected = false;
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => {
      if (!injected && String(file) === sourcePair.snapshotPath) {
        injected = true;
        throw failure;
      }
      return unlink(file);
    });

    const result = await archiveDaemonSessions({
      sessionIds: [state.id],
      service: target.service,
      bridge: { closeSession: async () => {} },
      coordinator,
    });

    expect(result.archived).toEqual([state.id]);
    expect(result.errors).toHaveLength(1);
    const maintenanceError = result.errors[0]!.error;
    expect(maintenanceError).toBeInstanceOf(AggregateError);
    if (!(maintenanceError instanceof AggregateError)) {
      throw new Error('Expected both follow-up failures to be aggregated');
    }
    const failures = maintenanceError.errors as unknown[];
    expect(failures).toHaveLength(2);
    expect(failures[0]).toBe(failure);
    expect(failures[1]).toBeInstanceOf(Error);
    expect(maintenanceError.message).toContain(failure.message);
    const taskFailureMessage = (failures[1] as Error).message;
    expect(taskFailureMessage).not.toBe('');
    expect(maintenanceError.message).toContain(taskFailureMessage);
    expect(injected).toBe(true);
    expect(fs.readFileSync(sourcePair.snapshotPath)).toEqual(originalBytes);
    await expectOwnedPair(state, 'active');
    await expect(selectOwnedPair(state, 'archived')).resolves.toBeUndefined();

    fs.rmSync(cronFile, { recursive: true, force: true });
    fs.writeFileSync(cronFile, cronContents);
    const retry = await archiveDaemonSessions({
      sessionIds: [state.id],
      service: target.service,
      bridge: { closeSession: async () => {} },
      coordinator,
    });
    expect(retry).toMatchObject({
      archived: [],
      alreadyArchived: [state.id],
      errors: [],
    });
    await expect(selectOwnedPair(state, 'active')).resolves.toBeUndefined();
    await expectOwnedPair(state, 'archived');
    expect(
      (await readCronTasks(target.repo)).find(
        (task) => task.id === 'double-maintenance-failure',
      )?.enabled,
    ).toBe(false);
  });

  // 【補足】移動先に同名の別ファイル（既存アーカイブ）がある衝突時は、その中身を上書きせず、移動元も保持し、
  // エラーを報告することを確認する。会話記録のアーカイブは成功し、再試行（alreadyArchived）でも衝突は解消されず同じく保持される。
  it('reports destination conflict without replacing its bytes and preserves the source', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const state = await removedBinding(target);
    const conflict = path.join(
      path.dirname(
        target.service.getWorktreeSessionPathForArchiveState(
          state.id,
          'archived',
        ),
      ),
      state.archiveKey,
    );
    fs.mkdirSync(path.dirname(conflict), { recursive: true });
    fs.writeFileSync(conflict, 'keep-existing-archive\n');
    const oldBytes = fs.readFileSync(
      path.join(path.dirname(state.sidecarPath), state.archiveKey),
    );

    const result = await archiveDaemonSessions({
      sessionIds: [state.id],
      service: target.service,
      bridge: { closeSession: async () => {} },
      coordinator,
    });
    expect(result.archived).toEqual([state.id]);
    expect(result.errors).not.toHaveLength(0);
    expect(fs.readFileSync(conflict, 'utf8')).toBe('keep-existing-archive\n');
    expect(
      fs.readFileSync(
        path.join(path.dirname(state.sidecarPath), state.archiveKey),
      ),
    ).toEqual(oldBytes);
    const binding = await readWorktreeSessionStrict(
      target.service.getWorktreeSessionPathForArchiveState(
        state.id,
        'archived',
      ),
    );
    expect(binding.state).toBe('valid');
    await expectOwnedPair(state, 'active');
    await expect(selectOwnedPair(state, 'archived')).resolves.toBeUndefined();

    const retry = await archiveDaemonSessions({
      sessionIds: [state.id],
      service: target.service,
      bridge: { closeSession: async () => {} },
      coordinator,
    });
    expect(retry.archived).toEqual([]);
    expect(retry.alreadyArchived).toEqual([state.id]);
    expect(retry.errors).not.toHaveLength(0);
    expect(fs.readFileSync(conflict, 'utf8')).toBe('keep-existing-archive\n');
    expect(
      fs.readFileSync(
        path.join(path.dirname(state.sidecarPath), state.archiveKey),
      ),
    ).toEqual(oldBytes);
  });

  // 【補足】worktree を削除していない通常のセッションでは、アーカイブ/解除してもチェックアウトとマーカーが残り、
  // 同じディレクトリに手動で作ったスナップショット（関連付けされていない）を自分のものとして移動・関連付けしない
  // （サイドカーに worktreeRemoved を書かない）ことを確認する。
  it('preserves a normal checkout and does not claim an unassociated archive', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const session = await makeRetainedSession(target, {
      slug: 'ordinary-archive',
      dirty: true,
    });
    const meta = await buildWorktreeSnapshotMeta(session.worktreePath, {
      sessionId: session.id,
      slug: session.sidecar.slug,
      baseCommit: target.head,
    });
    const pair = await captureWorktreeSnapshot({
      worktreePath: session.worktreePath,
      snapshotDir: path.dirname(session.sidecarPath),
      meta,
    });
    await archiveDaemonSessions({
      sessionIds: [session.id],
      service: target.service,
      bridge: { closeSession: async () => {} },
      coordinator,
    });
    await unarchiveDaemonSessions({
      sessionIds: [session.id],
      service: target.service,
      coordinator,
    });
    expect(fs.existsSync(session.worktreePath)).toBe(true);
    expect(
      fs.readFileSync(path.join(session.worktreePath, '.qwen-session'), 'utf8'),
    ).toBe(session.id);
    expect(fs.existsSync(pair.snapshotPath)).toBe(true);
    expect(fs.existsSync(pair.metaPath)).toBe(true);
    const archivedSidecar =
      target.service.getWorktreeSessionPathForArchiveState(
        session.id,
        'archived',
      );
    expect(snapshotFiles(path.dirname(archivedSidecar), session.id)).toEqual(
      [],
    );
    const binding = await readWorktreeSessionStrict(session.sidecarPath);
    if (binding.state === 'valid') {
      expect(binding.session.worktreeRemoved).toBeUndefined();
    }
    expect(binding.state).toBe('valid');
  });
});
