/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-artifact-library.ts（成果物ライブラリのデーモン側ヘルパー）と
// workspace-artifact-cache.ts（その読み込み結果のキャッシュ）の結合テスト。
// - 一時ディレクトリに本物の会話記録 JSONL（chats/<id>.jsonl）を書き、core の SessionService を
//   実際に動かして、停止中（cold）セッションのメタデータ（表示名・作成日時・起動元種別・
//   アーカイブ状態）が正しく読めるか、リネーム/アーカイブ後にキャッシュが更新されるかを検証する。
// - ACP ブリッジ（runtime.bridge）は「稼働中セッションは無い」状態を返すスタブにしている。
// - 例外 → HTTP エラー変換（artifactLibraryMemberError）の 413 詳細項目もここで確認する。
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  SessionConflictError,
  SessionNotFoundError,
} from '../acp-session-bridge.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { SessionTranscriptTooLargeError } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import {
  artifactLibraryMemberError,
  readPersistedWorkspaceArtifactLibrary,
  readPersistedWorkspaceSessionMetadata,
} from './session-artifact-library.js';
import { WorkspaceArtifactCache } from './workspace-artifact-cache.js';

// 【補足】テスト全体で共有する値。root（一時ワークスペース）/ runtime / chats（会話記録ディレクトリ）/
// file（対象セッションの JSONL パス）は beforeEach で毎回作り直す。
const id = '550e8400-e29b-41d4-a716-446655440000';
const createdAt = '2026-10-20T00:00:00Z';
let root: string;
let runtime: WorkspaceRuntime;
let chats: string;
let file: string;

// 【補足】会話記録 JSONL の 1 行（1 レコード）を作るヘルパー。共通フィールド（sessionId, cwd,
// timestamp など）を埋め、fields で type や payload を上書き・追加する。末尾に改行を付ける。
function record(uuid: string, fields: Record<string, unknown>) {
  return (
    JSON.stringify({
      uuid,
      parentUuid: null,
      sessionId: id,
      cwd: root,
      timestamp: createdAt,
      version: '0.26.1',
      ...fields,
    }) + '\n'
  );
}

// 【補足】準備処理:
// 1. 一時ディレクトリをワークスペースとして作成する。
// 2. WorkspaceRuntime をスタブで作る。bridge.getSessionSummary は常に SessionNotFoundError を
//    投げ、listWorkspaceSessions は空配列を返す＝「稼働中セッションなし（すべて cold）」の状態。
//    `as unknown as WorkspaceRuntime` は必要なフィールドだけ持つオブジェクトを型に合わせるための二段キャスト。
// 3. 本番と同じ Storage でプロジェクトの chats ディレクトリを求め、最初のユーザープロンプト
//    'First prompt' だけを含む会話記録を書き込む。
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-artifact-metadata-'));
  runtime = {
    workspaceCwd: root,
    sessionRuntimeBaseDir: path.join(root, 'runtime'),
    bridge: {
      getSessionSummary: vi.fn(() => {
        throw new SessionNotFoundError(id);
      }),
      listWorkspaceSessions: vi.fn(() => []),
    },
  } as unknown as WorkspaceRuntime;
  const storage = new Storage(root, runtime.sessionRuntimeBaseDir);
  chats = path.join(storage.getProjectDir(), 'chats');
  await fs.mkdir(chats, { recursive: true });
  file = path.join(chats, `${id}.jsonl`);
  await fs.writeFile(
    file,
    record('first-prompt', {
      type: 'user',
      message: { role: 'user', parts: [{ text: 'First prompt' }] },
    }),
  );
});

// 【補足】スパイを復元し、一時ディレクトリを丸ごと削除する。
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

describe('artifact library session metadata', () => {
  // 【補足】タイトル未設定の cold セッションで、表示名が最初のプロンプトにフォールバックし、
  // createdAt が会話記録の最初のタイムスタンプ、archiveState='active'、起動元種別が
  // 既定値 'default' になること、成果物が空配列になることを確認する。
  it('reads original creation, prompt fallback and default source from a cold transcript', async () => {
    const result = await readPersistedWorkspaceArtifactLibrary(runtime, id);
    expect(result.session).toEqual({
      displayName: 'First prompt',
      createdAt,
      archiveState: 'active',
      sourceType: 'default',
    });
    expect(result.artifacts).toEqual([]);
  });

  // 【補足】WorkspaceArtifactCache 経由の読み込みについて次を順に確認する:
  // 1. session_source システムレコードの起動元（resource_inspection と sourceId）がメタデータに残る。
  // 2. ファイルが変わらなければ 2 回目の read() は同一オブジェクト（キャッシュヒット）を返し、
  //    メタデータ・スナップショットの読み込みは 1 回だけ（toHaveBeenCalledOnce）。
  // 3. SessionService.renameSession() でファイルが変わると読み直され、表示名だけが更新される。
  // 4. ファイルを chats/archive/ へ移すと archiveState='archived' で読み直され、
  //    getSessionListItem が 'archived' を指定して呼ばれる。
  // 各段階で再度 read() してもキャッシュヒットで読み込み回数が増えないことも確認する。
  it('retains resource_inspection attribution and refreshes metadata after rename and archive without replaying cache hits', async () => {
    await fs.appendFile(
      file,
      record('source', {
        type: 'system',
        subtype: 'session_source',
        systemPayload: {
          sourceType: 'resource_inspection',
          sourceId: 'resource-123',
        },
      }),
    );
    // 【補足】実装は差し替えず（mockImplementation なし）、呼び出し回数を数えるためだけのスパイ。
    const metadataRead = vi.spyOn(
      SessionService.prototype,
      'getSessionListItem',
    );
    const snapshotRead = vi.spyOn(
      SessionService.prototype,
      'readSessionArtifactSnapshot',
    );
    const cache = new WorkspaceArtifactCache(runtime);
    const initial = await cache.read(id);
    expect(initial.session).toMatchObject({
      sourceType: 'resource_inspection',
      sourceId: 'resource-123',
      createdAt,
    });
    expect(await cache.read(id)).toBe(initial);
    expect(metadataRead).toHaveBeenCalledOnce();
    expect(snapshotRead).toHaveBeenCalledOnce();

    const service = new SessionService(root, {
      runtimeBaseDir: runtime.sessionRuntimeBaseDir,
    });
    expect(await service.renameSession(id, 'Renamed task')).toBe(true);
    const renamed = await cache.read(id);
    expect(renamed.session).toEqual({
      ...initial.session,
      displayName: 'Renamed task',
    });
    expect(await cache.read(id)).toBe(renamed);
    expect(metadataRead).toHaveBeenCalledTimes(2);

    await fs.mkdir(path.join(chats, 'archive'));
    await fs.rename(file, path.join(chats, 'archive', `${id}.jsonl`));
    const archived = await cache.read(id);
    expect(archived.session).toEqual({
      ...renamed.session,
      archiveState: 'archived',
    });
    expect(await cache.read(id)).toBe(archived);
    expect(metadataRead).toHaveBeenCalledTimes(3);
    expect(metadataRead).toHaveBeenLastCalledWith(id, 'archived');
    expect(snapshotRead).toHaveBeenCalledTimes(3);
  });

  // 【補足】ユーザープロンプトが無く成果物スナップショットのレコードだけを持つ会話記録でも
  // ライブラリに含まれ、displayName を捏造せず（キー自体が無い）、createdAt は元の作成時刻になることを確認する。
  it('includes an unnamed artifact-only journal with its original creation time', async () => {
    await fs.writeFile(
      file,
      record('artifacts', {
        type: 'system',
        subtype: 'session_artifact_snapshot',
        systemPayload: {
          v: 2,
          sessionId: id,
          sequence: 0,
          recordedAt: createdAt,
          artifacts: [],
          tombstonedIds: [],
          stickyEphemeralIds: [],
        },
      }),
    );
    expect(
      (await readPersistedWorkspaceArtifactLibrary(runtime, id)).session,
    ).toEqual({
      createdAt,
      archiveState: 'active',
      sourceType: 'default',
    });
  });

  // 【補足】SessionTranscriptTooLargeError が 413 'transcript_too_large' に変換され、
  // dimension / measuredBytes / retryable などの詳細項目が欠けずに引き継がれることを確認する。
  // クライアントは retryable などを見て再試行の可否を判断するため、情報落ちは不具合になる。
  it('preserves detailed transcript limit failures for workspace artifact-library members', () => {
    const error = new SessionTranscriptTooLargeError(
      id,
      64 * 1024 * 1024,
      32 * 1024 * 1024,
      {
        dimension: 'artifact_library',
        measuredBytes: 64 * 1024 * 1024,
        retryable: true,
      },
    );
    expect(artifactLibraryMemberError(error)).toEqual({
      status: 413,
      code: 'transcript_too_large',
      message: error.message,
      snapshotSize: 64 * 1024 * 1024,
      maxBytes: 32 * 1024 * 1024,
      dimension: 'artifact_library',
      measuredBytes: 64 * 1024 * 1024,
      retryable: true,
    });
  });

  // 【補足】readPersistedWorkspaceSessionMetadata() の 3 つの境界条件を確認する:
  // 1. 会話記録ファイルが無ければ例外ではなく undefined（メタデータを捏造しない）。
  // 2. 通常領域と archive/ の両方に同じセッションがあれば曖昧なので SessionConflictError。
  // 3. 通常領域のファイルがシンボリックリンクなら reason='non_regular' で拒否する
  //    （リンク経由でワークスペース外のファイルを読ませないための安全策）。
  it('returns absent live persistence without inventing metadata and rejects ambiguous or symlink storage', async () => {
    await fs.unlink(file);
    expect(
      await readPersistedWorkspaceSessionMetadata(runtime, id),
    ).toBeUndefined();
    await fs.writeFile(
      file,
      record('prompt', {
        type: 'user',
        message: { role: 'user', parts: [{ text: 'Prompt' }] },
      }),
    );
    await fs.mkdir(path.join(chats, 'archive'));
    const archived = path.join(chats, 'archive', `${id}.jsonl`);
    await fs.copyFile(file, archived);
    await expect(
      readPersistedWorkspaceSessionMetadata(runtime, id),
    ).rejects.toThrow(SessionConflictError);
    await fs.unlink(file);
    await fs.symlink(path.join(root, 'missing.jsonl'), file);
    await expect(
      readPersistedWorkspaceSessionMetadata(runtime, id),
    ).rejects.toMatchObject({
      reason: 'non_regular',
    });
  });
});
