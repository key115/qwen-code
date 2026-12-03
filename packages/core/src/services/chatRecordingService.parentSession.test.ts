/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import {
  ChatRecordingService,
  type ChatRecord,
} from './chatRecordingService.js';
import * as jsonl from '../utils/jsonl-utils.js';
import type { SessionWriterLease } from './session-writer-lease.js';

// 【補足】このファイルの役割: ChatRecordingService（chatRecordingService.ts）の
// recordParentSession()（このセッションがどの親セッションから派生したかを記録）と
// recordSessionSource()（セッションの起点＝スケジュール実行・Web シェル等を記録）を検証するテスト。
// どちらも「一度書いたら変わらない（immutable）」メタデータで、同じ値の再呼び出しは書き込まずに成功、
// 異なる値は拒否、書き込み失敗後は再試行しない、という契約を確認する。
// 実際の呼び出し元: packages/cli/src/acp-integration/acpAgent.ts（ACP ブリッジ経由のセッション作成時）。
// ファイルには書かず、jsonl.writeLine をモックして書かれたレコードを検査する。

// 【補足】モックの意図: パス計算・git ブランチ取得・UUID 生成を決定的（予測可能）にし、
// jsonl-utils をモックして実ディスクへの書き込みを防ぐ（vi.mock は import より先に巻き上げられる）。
vi.mock('node:path');
vi.mock('node:child_process');
vi.mock('node:crypto', () => ({
  randomUUID: vi.fn(),
  createHash: vi.fn(() => ({
    update: vi.fn(() => ({
      digest: vi.fn(() => 'mocked-hash'),
    })),
  })),
}));
vi.mock('../utils/jsonl-utils.js');

describe('ChatRecordingService - recordParentSession', () => {
  let chatRecordingService: ChatRecordingService;
  let mockConfig: Config;
  let mockLease: SessionWriterLease;

  let uuidCounter = 0;

  // 【補足】Config スタブとモック実装を毎回設定し、書き込みリース（SessionWriterLease）を渡して
  // 記録を有効化（activate）したサービスを用意する。リースの appendJsonLine はモックの writeLine に流す。
  beforeEach(() => {
    uuidCounter = 0;

    mockConfig = {
      getSessionId: vi.fn().mockReturnValue('test-session-id'),
      getProjectRoot: vi.fn().mockReturnValue('/test/project/root'),
      getCliVersion: vi.fn().mockReturnValue('1.0.0'),
      storage: {
        getProjectTempDir: vi
          .fn()
          .mockReturnValue('/test/project/root/.qwen/tmp/hash'),
        getProjectDir: vi
          .fn()
          .mockReturnValue('/test/project/root/.qwen/projects/test-project'),
      },
      getModel: vi.fn().mockReturnValue('qwen-plus'),
      getAuthType: vi.fn().mockReturnValue(undefined),
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getFastModel: vi.fn().mockReturnValue(undefined),
      isInteractive: vi.fn().mockReturnValue(false),
      getDebugMode: vi.fn().mockReturnValue(false),
      getToolRegistry: vi.fn().mockReturnValue({
        getTool: vi.fn().mockReturnValue({
          displayName: 'Test Tool',
          description: 'A test tool',
          isOutputMarkdown: false,
        }),
      }),
      getResumedSessionData: vi.fn().mockReturnValue(undefined),
    } as unknown as Config;

    vi.mocked(randomUUID).mockImplementation(
      () =>
        `00000000-0000-0000-0000-00000000000${++uuidCounter}` as `${string}-${string}-${string}-${string}-${string}`,
    );
    vi.mocked(path.join).mockImplementation((...args) => args.join('/'));
    vi.mocked(path.dirname).mockImplementation((p) => {
      const parts = p.split('/');
      parts.pop();
      return parts.join('/');
    });
    vi.mocked(execFileSync).mockReturnValue('main\n');
    vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);

    // writeLine is async; mockResolvedValue lets the writeChain settle on flush.
    //
    // 日本語
    // writeLine は非同期です。mockResolvedValue を使うと、flush 時に writeChain が完了します。
    vi.mocked(jsonl.writeLine).mockResolvedValue(undefined);
    mockLease = {
      sessionId: 'test-session-id',
      ownerId: 'test-owner-id',
      appendJsonLine: vi.fn((record: unknown) =>
        jsonl.writeLine('/test/session.jsonl', record),
      ),
      assertOwnedAndUnchanged: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
    } as unknown as SessionWriterLease;
    chatRecordingService = new ChatRecordingService(mockConfig);
    chatRecordingService.activate(mockLease);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】親セッション ID が type='system' / subtype='parent_session' のレコードとして書かれること。
  it('records the parent session id as a parent_session system record', async () => {
    const result = await chatRecordingService.recordParentSession('parent-abc');
    await chatRecordingService.flush();

    expect(result).toBe(true);
    expect(jsonl.writeLine).toHaveBeenCalledOnce();

    const writtenRecord = vi.mocked(jsonl.writeLine).mock
      .calls[0][1] as ChatRecord;
    expect(writtenRecord.type).toBe('system');
    expect(writtenRecord.subtype).toBe('parent_session');
    expect(writtenRecord.systemPayload).toEqual({
      parentSessionId: 'parent-abc',
    });
    expect(writtenRecord.sessionId).toBe('test-session-id');
  });

  // 【補足】同じ起点（scheduled_task / task-123）を 2 回記録しても、書き込みは 1 回だけで両方とも成功。
  it('records immutable session source metadata', async () => {
    const first = await chatRecordingService.recordSessionSource(
      'scheduled_task',
      'task-123',
    );
    const second = await chatRecordingService.recordSessionSource(
      'scheduled_task',
      'task-123',
    );
    await chatRecordingService.flush();

    expect(first).toBe(true);
    expect(second).toBe(true);
    expect(jsonl.writeLine).toHaveBeenCalledOnce();
    const writtenRecord = vi.mocked(jsonl.writeLine).mock
      .calls[0][1] as ChatRecord;
    expect(writtenRecord).toMatchObject({
      type: 'system',
      subtype: 'session_source',
      systemPayload: {
        sourceType: 'scheduled_task',
        sourceId: 'task-123',
      },
    });
  });

  // 【補足】一度起点を記録した後で別の起点を記録しようとすると false（拒否）になり、追記もされない。
  it('rejects a different session source after the first write', async () => {
    await expect(
      chatRecordingService.recordSessionSource('scheduled_task', 'task-123'),
    ).resolves.toBe(true);
    await expect(
      chatRecordingService.recordSessionSource('web_shell', 'window-1'),
    ).resolves.toBe(false);
    await chatRecordingService.flush();

    expect(jsonl.writeLine).toHaveBeenCalledOnce();
  });

  // 【補足】書き込みが失敗すると false を返し、flush() はその例外で reject する（呼び出し側が失敗を検知できる）。
  it('reports a session source write failure', async () => {
    const writeError = new Error('disk full');
    vi.mocked(jsonl.writeLine).mockRejectedValueOnce(writeError);

    await expect(
      chatRecordingService.recordSessionSource('scheduled_task', 'task-123'),
    ).resolves.toBe(false);
    await expect(chatRecordingService.flush()).rejects.toBe(writeError);

    expect(jsonl.writeLine).toHaveBeenCalledOnce();
  });

  // 【補足】cwd・バージョン・git ブランチ・uuid・timestamp など、全レコード共通のメタデータが付くこと。
  it('includes the standard record metadata', async () => {
    await chatRecordingService.recordParentSession('parent-abc');
    await chatRecordingService.flush();

    const writtenRecord = vi.mocked(jsonl.writeLine).mock
      .calls[0][1] as ChatRecord;

    expect(writtenRecord.cwd).toBe('/test/project/root');
    expect(writtenRecord.version).toBe('1.0.0');
    expect(writtenRecord.gitBranch).toBe('main');
    expect(writtenRecord.uuid).toBeDefined();
    expect(writtenRecord.timestamp).toBeDefined();
  });

  it('is idempotent for a repeated parent session id (no second record)', async () => {
    // The lineage is immutable and written once. A bridge retry (the write
    // landed but its response was lost) calls this again with the SAME id — it
    // must report success without appending a duplicate parent_session record.
    //
    // 日本語
    // 親セッションの情報は不変で、一度だけ書き込みます。書き込みは成功したものの
    // 応答が失われ、ブリッジが再試行すると、同じ ID で再び呼ばれます。
    // parent_session のレコードを重ねて追記せず、成功を返す必要があります。
    const first = await chatRecordingService.recordParentSession('parent-abc');
    const second = await chatRecordingService.recordParentSession('parent-abc');
    await chatRecordingService.flush();

    expect(first).toBe(true);
    expect(second).toBe(true);
    // Only the first call ever wrote — the second short-circuited.
    //
    // 日本語
    // 書き込んだのは最初の呼び出しだけで、二回目は途中で処理を終えました。
    expect(jsonl.writeLine).toHaveBeenCalledOnce();

    const parentRecords = vi
      .mocked(jsonl.writeLine)
      .mock.calls.map((c) => c[1] as ChatRecord)
      .filter((r) => r.subtype === 'parent_session');
    expect(parentRecords).toHaveLength(1);
  });

  // 【補足】レコード同士は parentUuid で直前のレコードを指す鎖になる。親セッション記録もこの鎖に連なること。
  it('maintains the parent chain when recorded after other records', async () => {
    chatRecordingService.recordUserMessage([{ text: 'hello' }]);
    await chatRecordingService.recordParentSession('parent-abc');
    await chatRecordingService.flush();

    expect(jsonl.writeLine).toHaveBeenCalledTimes(2);

    const userRecord = vi.mocked(jsonl.writeLine).mock
      .calls[0][1] as ChatRecord;
    const parentRecord = vi.mocked(jsonl.writeLine).mock
      .calls[1][1] as ChatRecord;

    expect(parentRecord.parentUuid).toBe(userRecord.uuid);
  });

  // 【補足】一度書き込みに失敗するとレコーダーは劣化（degraded）状態になり、
  // 以降は書き込み可能になっても再試行せず false を返す（writeLine は 1 回だけ）。
  // 中途半端な状態のファイルに追記し続けないための設計。
  it('reports failure without retrying after the recorder degrades', async () => {
    const writeError = new Error('disk full');
    vi.mocked(jsonl.writeLine)
      .mockRejectedValueOnce(writeError)
      .mockResolvedValue(undefined);

    await expect(
      chatRecordingService.recordParentSession('parent-abc'),
    ).resolves.toBe(false);
    await expect(chatRecordingService.flush()).rejects.toBe(writeError);
    await expect(
      chatRecordingService.recordParentSession('parent-abc'),
    ).resolves.toBe(false);

    expect(jsonl.writeLine).toHaveBeenCalledOnce();
  });
});
