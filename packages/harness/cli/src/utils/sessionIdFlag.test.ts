/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getSessionTranscriptPath, Storage } from '@qwen-code/core';
import {
  getSessionIdAvailabilityError,
  getSessionIdUsageError,
  FORK_SESSION_USAGE_ERROR,
  INVALID_SESSION_ID_ERROR,
  RESUME_DROPS_TURN_USAGE_ERROR,
  RESUME_SESSION_AT_USAGE_ERROR,
  SESSION_ID_USAGE_ERROR,
} from './sessionIdFlag.js';

// 【補足】このファイルの役割: sessionIdFlag.ts の単体テスト。起動時（startup/rootCommandHandler.ts）に
// セッション関連の CLI フラグ（--session-id、--continue、--resume、--fork-session、
// --resume-session-at、--resume-drops-turn）の組み合わせが正しいか、指定 ID が使用済みでないかを検証する関数を確認する。
// 誤った組み合わせを起動直後に弾かないと、意図しないセッションを上書き・再開してしまう恐れがある。
// 【補足】テスト内で作った一時ディレクトリのパスを溜めておき、afterEach でまとめて削除する。
// splice(0) は配列を空にしつつ中身を取り出す書き方。

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

// 【補足】テスト用の一時プロジェクトルートを作成し、後片付けの対象に登録する。
async function createProjectRoot() {
  const projectRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), 'session-id-flag-'),
  );
  tempDirs.push(projectRoot);
  return projectRoot;
}

describe('sessionIdFlag', () => {
  // 【補足】--fork-session は「既存セッションを複製して再開する」指定なので、再開元を指す --continue か --resume が必須。
  it('rejects --fork-session without --continue or --resume', () => {
    expect(
      getSessionIdUsageError({
        sessionId: undefined,
        continue: false,
        forkSession: true,
        resume: undefined,
        remoteSession: undefined,
      }),
    ).toBe(FORK_SESSION_USAGE_ERROR);
  });

  // 【補足】既存セッションを再開しながら別の ID を名乗ることはできない。ID を指定できるのはフォーク時（新セッション作成）のみ。
  // resume: '' は「--resume を値なしで指定した」（対話的に選ぶ）状態を表す。
  it('rejects --session-id with --resume when --fork-session is missing', () => {
    expect(
      getSessionIdUsageError({
        sessionId: '11111111-1111-4111-8111-111111111111',
        continue: false,
        forkSession: false,
        resume: '',
        remoteSession: undefined,
      }),
    ).toBe(SESSION_ID_USAGE_ERROR);
  });

  // 【補足】--resume-session-at（指定メッセージ地点まで巻き戻して再開）は、どのセッションかを示す --resume が必要。
  it('rejects --resume-session-at without --resume', () => {
    expect(
      getSessionIdUsageError({
        sessionId: undefined,
        continue: false,
        forkSession: false,
        resume: undefined,
        resumeSessionAt: '22222222-2222-4222-8222-222222222222',
        remoteSession: undefined,
      }),
    ).toBe(RESUME_SESSION_AT_USAGE_ERROR);
  });

  // 【補足】--resume-session-at の値は UUID 形式を要求しない（不透明な値としてトランスクリプト検索に任せる）。
  // ここで形式チェックをすると、UUID 以外の ID 体系のメッセージを指定できなくなるため。
  it('accepts an opaque --resume-session-at value for transcript lookup', () => {
    expect(
      getSessionIdUsageError({
        sessionId: undefined,
        continue: false,
        forkSession: false,
        resume: '11111111-1111-4111-8111-111111111111',
        resumeSessionAt: 'not-a-message-id',
        remoteSession: undefined,
      }),
    ).toBeNull();
  });

  // 【補足】--resume-drops-turn は再開地点の調整オプションなので、--resume-session-at と併用する必要がある。
  it('rejects --resume-drops-turn without --resume-session-at', () => {
    expect(
      getSessionIdUsageError({
        sessionId: undefined,
        continue: false,
        forkSession: false,
        resume: '11111111-1111-4111-8111-111111111111',
        resumeDropsTurn: '22222222-2222-4222-8222-222222222222',
        remoteSession: undefined,
      }),
    ).toBe(RESUME_DROPS_TURN_USAGE_ERROR);
  });

  // 【補足】--session-id はトランスクリプトのファイル名などに使われるため UUID 形式に限定する。
  it('rejects a non-UUID session ID', () => {
    expect(
      getSessionIdUsageError({
        sessionId: 'invalid-id',
        continue: false,
        forkSession: false,
        resume: undefined,
        remoteSession: undefined,
      }),
    ).toBe(INVALID_SESSION_ID_ERROR);
  });

  it('accepts a standalone UUID session ID for a new session', () => {
    expect(
      getSessionIdUsageError({
        sessionId: '11111111-1111-4111-8111-111111111111',
        continue: false,
        forkSession: false,
        resume: undefined,
        remoteSession: undefined,
      }),
    ).toBeNull();
  });

  // 【補足】同じ ID のトランスクリプトが既にあると、新セッションが既存の履歴に混ざってしまうためエラーにする。
  // Storage.getGlobalConfigDir をスパイして設定ディレクトリを一時ディレクトリ配下に向け、空のトランスクリプトを置いて再現する。
  it('rejects a session ID that is already in use', async () => {
    const projectRoot = await createProjectRoot();
    const configHome = path.join(projectRoot, '.config');
    vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(configHome);

    const sessionId = '11111111-1111-4111-8111-111111111111';
    const transcriptPath = getSessionTranscriptPath(
      projectRoot,
      sessionId,
      configHome,
    );
    await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
    await fs.writeFile(transcriptPath, '', 'utf8');

    await expect(
      getSessionIdAvailabilityError(projectRoot, {
        sessionId,
        remoteSession: undefined,
      }),
    ).resolves.toBe(`Session ID ${sessionId} is already in use.`);
  });

  // 【補足】該当するトランスクリプトがなければ使用可能（null）であることを確認する。
  it('accepts a new session ID when no transcript exists', async () => {
    const projectRoot = await createProjectRoot();
    const configHome = path.join(projectRoot, '.config');
    vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(configHome);

    await expect(
      getSessionIdAvailabilityError(projectRoot, {
        sessionId: '11111111-1111-4111-8111-111111111111',
        remoteSession: undefined,
      }),
    ).resolves.toBeNull();
  });
});
