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
  type CustomTitleRecordPayload,
} from './chatRecordingService.js';
import * as jsonl from '../utils/jsonl-utils.js';
import type { SessionWriterLease } from './session-writer-lease.js';

// 【補足】このファイルの役割: ChatRecordingService（chatRecordingService.ts）の
// recordCustomTitle()（セッションにユーザーが付けたタイトルを記録する処理）と、
// タイトルをトランスクリプト（JSONL ファイル）の「末尾付近」に保ち続ける仕組みを検証するテスト。
// 背景: セッション選択画面（picker）はファイル全体ではなく末尾 64KB だけを読んでタイトルを探す。
// そのため会話が長くなると、昔書いたタイトルが読まれなくなってしまう。これを防ぐため
//   1. finalize()（セッション終了等のライフサイクル）時に最新タイトルを末尾へ再追記する
//   2. タイトル以外の書き込みが 32KB を超えたら、その時点でタイトルを再追記（re-anchor）する
// という 2 つの仕組みがあり、本テストはその正しさ・順序・失敗時挙動を確認する。
// 呼び出し元の例: /rename 系コマンドやセッション自動命名から recordCustomTitle() が呼ばれる【推測】。
// 実ファイルには書かず、jsonl.writeLine をモックして「何が何回書かれたか」で検証する。

// 【補足】vi.mock() は Vitest のモジュール差し替え。import より先に巻き上げ（hoist）られて実行され、
// 以降このテスト内でそのモジュールを import するとモック版が返る（Java の Mockito の static mock に近い）。
// - node:path: パス計算を '/' 連結の単純な実装に置き換え、OS 差を排除する（beforeEach で実装を設定）。
// - node:child_process: git ブランチ取得（execFileSync）を固定値 'main' にする。
// - node:crypto: randomUUID を連番にして UUID を予測可能にし、createHash も固定値を返す。
// - jsonl-utils: 実ディスク書き込みを防ぎ、書かれたレコードを mock.calls で検査する。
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
// The transcript and its synthetic path are already mocked here; real archive
// exclusion is covered by session-archive-write-fence.test.ts.
//
// 日本語
// 会話記録とテスト用のパスは、ここですでにモックしています。
// 実際のアーカイブを対象から外すことは session-archive-write-fence.test.ts で検証します。
vi.mock('./session-archive-write-fence.js', () => ({
  acquireSessionArchiveWriteLock: vi.fn(async () => ({
    assertHeld: vi.fn(),
    release: vi.fn(async () => {}),
  })),
  assertSessionArchiveGeneration: vi.fn(),
  readSessionArchiveGeneration: vi.fn(),
  withSessionArchiveWriteLockSync: vi.fn((_path, run) => run()),
}));

// 【補足】「過去にタイトル付きで保存されたセッションを再開（resume）した」状態のデータを作るヘルパー。
// Config.getResumedSessionData() の戻り値の形を、custom_title レコード 1 件だけで再現する。
// source を省略すると titleSource を持たない旧形式（legacy）のレコードになる。
// 戻り値型 `NonNullable<ReturnType<Config['getResumedSessionData']>>` は
// 「そのメソッドの戻り値型から null/undefined を除いた型」を型演算で取り出す TypeScript 固有の書き方。
function resumedSessionWithTitle(
  title: string,
  source?: 'manual' | 'auto',
): NonNullable<ReturnType<Config['getResumedSessionData']>> {
  return {
    conversation: {
      sessionId: 'test-session-id',
      projectHash: 'test-project',
      startTime: '2026-01-01T00:00:00.000Z',
      lastUpdated: '2026-01-01T00:00:00.000Z',
      messages: [
        {
          uuid: 'title-uuid',
          parentUuid: null,
          sessionId: 'test-session-id',
          timestamp: '2026-01-01T00:00:00.000Z',
          type: 'system',
          subtype: 'custom_title',
          cwd: '/test/project/root',
          version: '1.0.0',
          systemPayload: {
            customTitle: title,
            ...(source ? { titleSource: source } : {}),
          },
        },
      ],
    },
    filePath: '/test/session.jsonl',
    lastCompletedUuid: null,
  };
}

describe('ChatRecordingService - recordCustomTitle', () => {
  let chatRecordingService: ChatRecordingService;
  let mockConfig: Config;
  let mockLease: SessionWriterLease;

  let uuidCounter = 0;

  // 【補足】各テスト前に、Config スタブ・各モックの実装・書き込みリース（SessionWriterLease）を用意し、
  // 記録を有効化した ChatRecordingService を作り直す。
  // SessionWriterLease は「このプロセスがセッションファイルへの書き込み権を持っている」ことを表すリースで、
  // appendJsonLine() で 1 行追記する。ここではモックの jsonl.writeLine に流すだけにしている。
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
    chatRecordingService = activateRecording(
      new ChatRecordingService(mockConfig),
    );
  });

  // 【補足】サービスにリースを渡して記録を開始（activate）させるヘルパー。
  // 再開データがあり conversation が無い場合は空のメッセージ列で補う。
  // 再開データの有無で finalize() 時のタイトル再追記の判断が変わるため、テストごとに使い分ける。
  function activateRecording(
    service: ChatRecordingService,
  ): ChatRecordingService {
    const resumed = mockConfig.getResumedSessionData();
    service.activate(
      mockLease,
      resumed && !resumed.conversation
        ? {
            conversation: { messages: [] },
            lastCompletedUuid: resumed.lastCompletedUuid,
          }
        : resumed,
    );
    return service;
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】タイトルは type='system' / subtype='custom_title' のレコードとして書かれ、
  // 手動設定なので titleSource='manual' が付くことを確認する。
  it('should record a custom title as a system record', async () => {
    await chatRecordingService.recordCustomTitle('my-feature');

    expect(jsonl.writeLine).toHaveBeenCalledOnce();

    const writtenRecord = vi.mocked(jsonl.writeLine).mock
      .calls[0][1] as ChatRecord;
    expect(writtenRecord.type).toBe('system');
    expect(writtenRecord.subtype).toBe('custom_title');
    expect(writtenRecord.systemPayload).toEqual({
      customTitle: 'my-feature',
      titleSource: 'manual',
    });
    expect(writtenRecord.sessionId).toBe('test-session-id');
  });

  // 【補足】各レコードは parentUuid で直前のレコードを指す連結リスト（親チェーン）になっている。
  // タイトルレコードもこの鎖に正しくつながることを確認する（会話の再構成に必要）。
  it('should maintain parent chain when recording title after other records', async () => {
    chatRecordingService.recordUserMessage([{ text: 'hello' }]);
    await chatRecordingService.recordCustomTitle('my-feature');

    expect(jsonl.writeLine).toHaveBeenCalledTimes(2);

    const userRecord = vi.mocked(jsonl.writeLine).mock
      .calls[0][1] as ChatRecord;
    const titleRecord = vi.mocked(jsonl.writeLine).mock
      .calls[1][1] as ChatRecord;

    expect(titleRecord.parentUuid).toBe(userRecord.uuid);
  });

  // 【補足】cwd・CLI バージョン・git ブランチ（モックの 'main'）など共通メタデータが付くこと。
  it('should include correct metadata in the record', async () => {
    await chatRecordingService.recordCustomTitle('test-title');

    const writtenRecord = vi.mocked(jsonl.writeLine).mock
      .calls[0][1] as ChatRecord;

    expect(writtenRecord.cwd).toBe('/test/project/root');
    expect(writtenRecord.version).toBe('1.0.0');
    expect(writtenRecord.gitBranch).toBe('main');
    expect(writtenRecord.uuid).toBeDefined();
    expect(writtenRecord.timestamp).toBeDefined();
  });

  // 【補足】書き込みが完了（Promise が resolve）するまでは、成功を返さず、現在タイトルも更新せず、
  // コールバック（UI 等への通知）も呼ばないことを確認する。「ディスクに書けてから反映」の保証。
  // 手順: 1) writeLine を未完了の Promise にする 2) 途中状態を確認
  //       3) セッション ID を変えてから完了させ、通知には「記録開始時の」ID が使われることも確認する。
  // `let resolveWrite!: () => void;` の `!` は確定代入アサーション（definite assignment）で、
  // 「後で必ず代入される」とコンパイラに伝えて未初期化エラーを抑える。
  it('does not report success or update observers before the title lands', async () => {
    let resolveWrite!: () => void;
    vi.mocked(jsonl.writeLine).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveWrite = resolve;
      }),
    );
    const callback = vi.fn();
    chatRecordingService.setTitleRecordedCallback(callback);
    let settled = false;

    const result = chatRecordingService
      .recordCustomTitle('durable-title')
      .finally(() => {
        settled = true;
      });
    await vi.waitFor(() => expect(jsonl.writeLine).toHaveBeenCalledOnce());

    expect(settled).toBe(false);
    expect(chatRecordingService.getCurrentCustomTitle()).toBeUndefined();
    expect(callback).not.toHaveBeenCalled();

    vi.mocked(mockConfig.getSessionId).mockReturnValue('new-session-id');
    resolveWrite();
    await expect(result).resolves.toBe(true);
    expect(chatRecordingService.getCurrentCustomTitle()).toBe('durable-title');
    expect(callback).toHaveBeenCalledWith(
      'durable-title',
      'manual',
      'test-session-id',
    );
  });

  // 【補足】非同期の書き込みが失敗したら false を返し、失敗リスナーへ 1 回だけ通知する。
  // その後のタイトル記録は書き込みを試みずに false を返す（壊れた記録を続けない「恒久的失敗」状態）。
  it('returns false after an async failure and permanently rejects later titles', async () => {
    const failureListener = vi.fn();
    const service = activateRecording(
      new ChatRecordingService(mockConfig, failureListener),
    );
    const callback = vi.fn();
    service.setTitleRecordedCallback(callback);
    const writeError = new Error('disk full');
    vi.mocked(jsonl.writeLine).mockRejectedValueOnce(writeError);

    await expect(service.recordCustomTitle('lost-title')).resolves.toBe(false);
    await expect(service.flush()).rejects.toBe(writeError);
    expect(service.getCurrentCustomTitle()).toBeUndefined();
    expect(callback).not.toHaveBeenCalled();
    expect(failureListener).toHaveBeenCalledOnce();

    await expect(service.recordCustomTitle('later-title')).resolves.toBe(false);
    expect(jsonl.writeLine).toHaveBeenCalledTimes(1);
    expect(failureListener).toHaveBeenCalledOnce();
  });

  // 【補足】改名に失敗しても、直前に永続化済みのタイトルが「現在のタイトル」として残ること。
  it('keeps the last durable title when a later rename fails', async () => {
    await expect(
      chatRecordingService.recordCustomTitle('durable-title'),
    ).resolves.toBe(true);
    vi.mocked(jsonl.writeLine).mockRejectedValueOnce(new Error('disk full'));

    await expect(
      chatRecordingService.recordCustomTitle('failed-title'),
    ).resolves.toBe(false);

    expect(chatRecordingService.getCurrentCustomTitle()).toBe('durable-title');
    expect(chatRecordingService.getCurrentTitleSource()).toBe('manual');
  });

  // 【補足】第 3 引数 false でリースを使わない旧来（legacy）モードのサービスを作る。
  // 会話ファイル作成（同期の fs.writeFileSync）が EACCES で失敗した場合は、
  // 非同期失敗と違って恒久的失敗にはならず、次回の呼び出しで再試行できることを確認する。
  it('allows legacy retry after a synchronous conversation-file failure', async () => {
    const service = new ChatRecordingService(mockConfig, undefined, false);
    vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    });

    await expect(service.recordCustomTitle('retry-title')).resolves.toBe(false);
    await expect(service.flush()).resolves.toBeUndefined();
    expect(jsonl.writeLine).not.toHaveBeenCalled();

    await expect(service.recordCustomTitle('retry-title')).resolves.toBe(true);
    expect(jsonl.writeLine).toHaveBeenCalledOnce();
    expect(service.getCurrentCustomTitle()).toBe('retry-title');
  });

  // 【補足】await せずに 2 回続けて改名した場合でも、書き込みは直列化され、
  // 呼び出し順（first → second）に確定・通知されることを確認する。
  // 1 回目の書き込みが終わるまで 2 回目は writeLine に到達しない（toHaveBeenCalledOnce）点がポイント。
  it('serializes concurrent explicit titles and commits them in call order', async () => {
    let resolveFirst!: () => void;
    vi.mocked(jsonl.writeLine).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveFirst = resolve;
      }),
    );
    const callback = vi.fn();
    chatRecordingService.setTitleRecordedCallback(callback);

    const first = chatRecordingService.recordCustomTitle('first-title');
    const second = chatRecordingService.recordCustomTitle('second-title');
    await vi.waitFor(() => expect(jsonl.writeLine).toHaveBeenCalledOnce());
    expect(chatRecordingService.getCurrentCustomTitle()).toBeUndefined();

    resolveFirst();
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);

    expect(callback.mock.calls).toEqual([
      ['first-title', 'manual', 'test-session-id'],
      ['second-title', 'manual', 'test-session-id'],
    ]);
    expect(chatRecordingService.getCurrentCustomTitle()).toBe('second-title');
  });

  // 【補足】通知先のコールバックが例外を投げても、ディスクへの記録自体は成功扱いのままであること。
  it('keeps durable success when the title observer throws', async () => {
    chatRecordingService.setTitleRecordedCallback(() => {
      throw new Error('observer failed');
    });

    await expect(
      chatRecordingService.recordCustomTitle('durable-title'),
    ).resolves.toBe(true);
    expect(chatRecordingService.getCurrentCustomTitle()).toBe('durable-title');
  });

  // 【補足】改名の書き込みが未完了の間に finalize() が走っても、
  // 古いタイトル（old-title）を末尾に再追記してはいけない（後から読むと古い名前に戻ってしまうため）。
  // 書かれたタイトルが new-title の 1 件だけであることを確認する。
  it('does not let finalize re-append a stale title behind a pending rename', async () => {
    await chatRecordingService.recordCustomTitle('old-title');
    chatRecordingService.recordUserMessage([{ text: 'new work' }]);
    await chatRecordingService.flush();
    vi.mocked(jsonl.writeLine).mockClear();

    let resolveRename!: () => void;
    vi.mocked(jsonl.writeLine).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveRename = resolve;
      }),
    );
    const rename = chatRecordingService.recordCustomTitle('new-title');
    await vi.waitFor(() => expect(jsonl.writeLine).toHaveBeenCalledOnce());

    chatRecordingService.finalize();
    resolveRename();
    await expect(rename).resolves.toBe(true);
    await chatRecordingService.flush();

    const writtenTitles = vi
      .mocked(jsonl.writeLine)
      .mock.calls.map((call) => call[1] as ChatRecord)
      .filter(
        (record) =>
          record.type === 'system' && record.subtype === 'custom_title',
      )
      .map(
        (record) =>
          (record.systemPayload as CustomTitleRecordPayload | undefined)
            ?.customTitle,
      );
    expect(writtenTitles).toEqual(['new-title']);
  });

  // 【補足】タイトル書き込み待ちの後ろに並んだレコード（queued descendant）も「タイトル後の新しい内容」
  // として数えられ、後の finalize() でタイトルが末尾へ再追記されることを確認する。
  it('tracks records queued behind a pending title for later finalization', async () => {
    let resolveTitle!: () => void;
    vi.mocked(jsonl.writeLine).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveTitle = resolve;
      }),
    );
    const title = chatRecordingService.recordCustomTitle('durable-title');
    await vi.waitFor(() => expect(jsonl.writeLine).toHaveBeenCalledOnce());
    chatRecordingService.recordUserMessage([{ text: 'queued descendant' }]);

    resolveTitle();
    await expect(title).resolves.toBe(true);
    await chatRecordingService.flush();
    vi.mocked(jsonl.writeLine).mockClear();

    chatRecordingService.finalize();
    await chatRecordingService.flush();

    const anchor = vi.mocked(jsonl.writeLine).mock.calls[0]?.[1] as ChatRecord;
    expect(anchor).toMatchObject({
      type: 'system',
      subtype: 'custom_title',
      systemPayload: { customTitle: 'durable-title' },
    });
  });

  // 【補足】改名待ちの後ろに 40,000 文字（閾値 32KB 超）のメッセージが並んだ場合、
  // 再追記（re-anchor）されるのは旧タイトルではなく新タイトルであることを確認する（new-title が 2 回）。
  it('re-anchors the new title when queued descendants cross the threshold', async () => {
    await chatRecordingService.recordCustomTitle('old-title');
    vi.mocked(jsonl.writeLine).mockClear();

    let resolveRename!: () => void;
    vi.mocked(jsonl.writeLine).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveRename = resolve;
      }),
    );
    const rename = chatRecordingService.recordCustomTitle('new-title');
    await vi.waitFor(() => expect(jsonl.writeLine).toHaveBeenCalledOnce());
    chatRecordingService.recordUserMessage([{ text: 'x'.repeat(40_000) }]);

    resolveRename();
    await expect(rename).resolves.toBe(true);
    await chatRecordingService.flush();

    const writtenTitles = vi
      .mocked(jsonl.writeLine)
      .mock.calls.map((call) => call[1] as ChatRecord)
      .filter(
        (record) =>
          record.type === 'system' && record.subtype === 'custom_title',
      )
      .map(
        (record) =>
          (record.systemPayload as CustomTitleRecordPayload | undefined)
            ?.customTitle,
      );
    expect(writtenTitles).toEqual(['new-title', 'new-title']);
  });

  // 【補足】finalize() はセッション終了などのタイミングで呼ばれ、必要な場合だけ
  // 最新タイトルをファイル末尾へ再追記する。不要な書き込みをしない条件も併せて検証する。
  describe('finalize', () => {
    it('should re-append cached custom title to EOF after new content', async () => {
      await chatRecordingService.recordCustomTitle('my-feature');
      chatRecordingService.recordUserMessage([{ text: 'new work' }]);
      await chatRecordingService.flush();
      vi.mocked(jsonl.writeLine).mockClear();

      chatRecordingService.finalize();
      await chatRecordingService.flush();

      expect(jsonl.writeLine).toHaveBeenCalledOnce();
      const record = vi.mocked(jsonl.writeLine).mock.calls[0][1] as ChatRecord;
      expect(record.type).toBe('system');
      expect(record.subtype).toBe('custom_title');
      expect(record.systemPayload).toEqual({
        customTitle: 'my-feature',
        titleSource: 'manual',
      });
    });

    it('should not write anything when the title is already the latest record', async () => {
      await chatRecordingService.recordCustomTitle('my-feature');
      vi.mocked(jsonl.writeLine).mockClear();

      chatRecordingService.finalize();
      await chatRecordingService.flush();

      expect(jsonl.writeLine).not.toHaveBeenCalled();
    });

    it('should not write anything when no custom title was set', async () => {
      chatRecordingService.finalize();
      await chatRecordingService.flush();

      expect(jsonl.writeLine).not.toHaveBeenCalled();
    });

    // 【補足】再開したセッションで何も新しい内容を書いていなければ、タイトルはすでに末尾付近にあるので
    // 再追記しない。getSessionService() は Config 型に定義が無いため、二段キャストで後付けしている。
    it('should not re-append a resumed title without new content', async () => {
      vi.mocked(mockConfig.getResumedSessionData).mockReturnValue({
        ...resumedSessionWithTitle('resumed-title', 'manual'),
      });
      const getSessionTitleInfo = vi.fn().mockReturnValue({
        title: 'resumed-title',
        source: 'manual',
      });
      (
        mockConfig as unknown as {
          getSessionService: () => {
            getSessionTitleInfo: typeof getSessionTitleInfo;
          };
        }
      ).getSessionService = () => ({ getSessionTitleInfo });

      const svc = activateRecording(new ChatRecordingService(mockConfig));
      svc.finalize();
      await svc.flush();

      expect(jsonl.writeLine).not.toHaveBeenCalled();
    });

    it('should re-append the latest title after multiple renames', async () => {
      await chatRecordingService.recordCustomTitle('first-name');
      await chatRecordingService.recordCustomTitle('second-name');
      chatRecordingService.recordUserMessage([{ text: 'new work' }]);
      await chatRecordingService.flush();
      vi.mocked(jsonl.writeLine).mockClear();

      chatRecordingService.finalize();
      await chatRecordingService.flush();

      expect(jsonl.writeLine).toHaveBeenCalledOnce();
      const record = vi.mocked(jsonl.writeLine).mock.calls[0][1] as ChatRecord;
      expect(record.systemPayload).toEqual({
        customTitle: 'second-name',
        titleSource: 'manual',
      });
    });
  });

  // 【補足】不変条件（invariant）:「タイトル設定後、タイトル以外のレコードが 32KB を超えて溜まったら
  // タイトルを末尾へ再追記し、picker が読む末尾 64KB 内に常にタイトルが入るようにする」。
  // 32KB は 64KB の半分なので、再追記の間隔がこれ以下ならタイトルは必ず窓内に収まる。
  describe('title re-anchor invariant', () => {
    it('re-anchors the title once enough non-title bytes accumulate', async () => {
      // Write a title, then keep appending bulky messages until the
      // running tally crosses the 32KB threshold. The first non-title
      // record after the threshold should provoke a fresh
      // custom_title append at EOF — keeping the title within the
      // 64KB tail window the picker scans even if no lifecycle event
      // (finalize) has fired.
      //
      // 日本語
      // タイトルを書き込み、大きなメッセージの追記を続けて、
      // 累積が 32 KB の閾値を超えるようにします。
      // 閾値を超えた後に最初のタイトル以外のレコードを追記すると、
      // ファイルの末尾に custom_title を再記録します。
      // finalize などのライフサイクルイベントがまだ発生していなくても、
      // タイトルをセッション選択画面が走査する末尾 64 KB に残せます。
      await chatRecordingService.recordCustomTitle('long-running-task');
      vi.mocked(jsonl.writeLine).mockClear();

      // Each user message carries ~2KB of text — 20 of them put well
      // over 32KB on the wire (counting the ~200B per-record envelope).
      //
      // 日本語
      // ユーザーメッセージごとに約 2 KB のテキストがあるため、20 件の記録は
      // 1 レコードあたり約 200 バイトの付帯情報も含めると 32 KB を大きく超えます。
      const bulkText = 'x'.repeat(2000);
      for (let i = 0; i < 20; i++) {
        chatRecordingService.recordUserMessage([{ text: bulkText }]);
      }
      await chatRecordingService.flush();

      const writes = vi.mocked(jsonl.writeLine).mock.calls;
      const titleAppendsAfterClear = writes.filter(([, record]) => {
        const r = record as ChatRecord;
        return r.type === 'system' && r.subtype === 'custom_title';
      });

      expect(titleAppendsAfterClear.length).toBeGreaterThanOrEqual(1);
      // The re-anchored record must carry the same title + source as
      // the original — it's a copy, not a fresh rename.
      //
      // 日本語
      // 再記録したレコードには、最初と同じタイトルと出所が必要です。
      // 新しい名前変更ではなく、元のレコードの複製だからです。
      const reanchored = titleAppendsAfterClear[0][1] as ChatRecord;
      expect(reanchored.systemPayload).toEqual({
        customTitle: 'long-running-task',
        titleSource: 'manual',
      });
    });

    // 【補足】再追記されたタイトルレコードは会話の親チェーンに割り込んではいけない。
    // 次のユーザーメッセージの parentUuid は、再追記を引き起こした直前のユーザーメッセージを指し、
    // タイトルレコードを指さないことを確認する（会話ツリーの再構成を壊さないため）。
    it('does not let threshold re-anchor records become the active parent tail', async () => {
      await chatRecordingService.recordCustomTitle('long-running-task');
      vi.mocked(jsonl.writeLine).mockClear();

      chatRecordingService.recordUserMessage([{ text: 'before bulk' }]);
      chatRecordingService.recordUserMessage([{ text: 'x'.repeat(40 * 1024) }]);
      chatRecordingService.recordUserMessage([{ text: 'after re-anchor' }]);
      await chatRecordingService.flush();

      const records = vi
        .mocked(jsonl.writeLine)
        .mock.calls.map(([, record]) => record as ChatRecord);
      const reanchorIndex = records.findIndex(
        (record) =>
          record.type === 'system' && record.subtype === 'custom_title',
      );

      expect(reanchorIndex).toBeGreaterThan(0);

      const triggeringUser = records[reanchorIndex - 1];
      const nextUser = records
        .slice(reanchorIndex + 1)
        .find((record) => record.type === 'user');
      const reanchor = records[reanchorIndex];

      expect(triggeringUser.type).toBe('user');
      expect(nextUser).toBeDefined();
      expect(nextUser?.parentUuid).toBe(triggeringUser.uuid);
      expect(nextUser?.parentUuid).not.toBe(reanchor.uuid);
    });

    it('does not re-anchor when no title has been set', async () => {
      // The counter only matters when there's a title to keep alive;
      // sessions that never set one shouldn't pay for spurious writes.
      //
      // 日本語
      // カウンターが必要なのは、末尾に残すタイトルがある場合だけです。
      // タイトルを一度も設定していないセッションで余分な書き込みをしてはいけません。
      const bulkText = 'x'.repeat(2000);
      for (let i = 0; i < 30; i++) {
        chatRecordingService.recordUserMessage([{ text: bulkText }]);
      }
      await chatRecordingService.flush();

      const titleAppends = vi
        .mocked(jsonl.writeLine)
        .mock.calls.filter(([, record]) => {
          const r = record as ChatRecord;
          return r.type === 'system' && r.subtype === 'custom_title';
        });
      expect(titleAppends).toHaveLength(0);
    });

    it('omits titleSource on re-anchor when source is unknown (legacy resumed session)', async () => {
      // The picker dim-styling depends on the persisted `titleSource`
      // discriminator. Legacy `custom_title` records (written before
      // the field existed) have no source — `getSessionTitleInfo`
      // returns `source: undefined` for those, and the writer's
      // re-anchor invariant must mirror that exact shape: emit
      // `customTitle` alone, never a hardcoded `'manual'`. Otherwise
      // resuming a legacy session on a current build would silently
      // reclassify it the first time the threshold fires.
      //
      // 日本語
      // セッション選択画面がタイトルを淡色で表示するかは、保存した titleSource によって決まります。
      // このフィールドが導入される前の custom_title レコードには、
      // 出所がありません。その場合、getSessionTitleInfo は
      // source: undefined を返します。
      // ライターがタイトルを再記録するときも、この形に合わせて
      // customTitle だけを出力し、固定の 'manual' を付けてはいけません。
      // 付けると現行版で以前のセッションを再開したとき、最初に閾値を超えた時点で
      // タイトルの出所が通知なしに再分類されます。
      vi.mocked(mockConfig.getResumedSessionData).mockReturnValue({
        ...resumedSessionWithTitle('legacy-title'),
      });
      const getSessionTitleInfo = vi
        .fn()
        .mockReturnValue({ title: 'legacy-title', source: undefined });
      (
        mockConfig as unknown as {
          getSessionService: () => {
            getSessionTitleInfo: typeof getSessionTitleInfo;
          };
        }
      ).getSessionService = () => ({ getSessionTitleInfo });

      const svc = activateRecording(new ChatRecordingService(mockConfig));
      await svc.flush();
      expect(jsonl.writeLine).not.toHaveBeenCalled();

      const bulkText = 'x'.repeat(2000);
      for (let i = 0; i < 20; i++) {
        svc.recordUserMessage([{ text: bulkText }]);
      }
      await svc.flush();

      const titleAppends = vi
        .mocked(jsonl.writeLine)
        .mock.calls.filter(([, record]) => {
          const r = record as ChatRecord;
          return r.type === 'system' && r.subtype === 'custom_title';
        });

      expect(titleAppends.length).toBeGreaterThanOrEqual(1);
      const reanchored = titleAppends[0][1] as ChatRecord;
      // Key must be ABSENT, not present-and-undefined — JSON.stringify
      // would still serialize an explicit `undefined` away, but the
      // record-shape contract is "no key when no source", so pin it.
      //
      // 日本語
      // キー自体が存在しないことを確認します。キーの値を明示的に undefined にしても、
      // JSON.stringify は出力から省きますが、
      // レコードの仕様は、出所がない場合はキーを持たないことです。
      expect(reanchored.systemPayload).toEqual({ customTitle: 'legacy-title' });
      expect(
        Object.prototype.hasOwnProperty.call(
          reanchored.systemPayload as object,
          'titleSource',
        ),
      ).toBe(false);
    });

    it('counts UTF-8 bytes, not UTF-16 code units, when measuring bulk writes', async () => {
      // CJK characters are 1 UTF-16 code unit but 3 UTF-8 bytes. The wire
      // format is UTF-8 (jsonl.writeLine emits utf8), so a per-record
      // `String.length` undercounts a multi-byte payload by ~3×. A naive
      // length-based counter would let ~96KB of CJK content land on disk
      // before the 32KB threshold thinks it has — pushing the title past
      // the 64KB tail window the picker scans.
      //
      // Twelve 1500-char CJK messages ≈ 21K UTF-16 units (under threshold)
      // but ≈ 57K UTF-8 bytes (over). Anchor fires only when the counter
      // measures bytes, not chars.
      //
      // 日本語
      // このテストで使う CJK 文字は UTF-16 の 1 コード単位、UTF-8 の 3 バイトです。
      // jsonl.writeLine は UTF-8 で出力するため、レコードごとの
      // String.length では複数バイトのペイロードを実際の約 3 分の 1 に見積もります。
      // 文字数だけを数えると、32 KB の閾値に達したと判定するまでに
      // 約 96 KB の CJK の内容がディスクに入り、タイトルが
      // セッション選択画面の走査する末尾 64 KB から外れます。
      //
      // CJK 文字 1500 字のメッセージ 12 件では、UTF-16 で約 21K コード単位となり閾値未満ですが、
      // UTF-8 では約 57 KB となり閾値を超えます。タイトルを再記録するのは、
      // カウンターが文字数ではなくバイト数を測った場合だけです。
      await chatRecordingService.recordCustomTitle('cjk-session');
      vi.mocked(jsonl.writeLine).mockClear();

      const cjkText = '汉'.repeat(1500);
      for (let i = 0; i < 12; i++) {
        chatRecordingService.recordUserMessage([{ text: cjkText }]);
      }
      await chatRecordingService.flush();

      const titleAppends = vi
        .mocked(jsonl.writeLine)
        .mock.calls.filter(([, record]) => {
          const r = record as ChatRecord;
          return r.type === 'system' && r.subtype === 'custom_title';
        });
      expect(titleAppends.length).toBeGreaterThanOrEqual(1);
    });

    it('resets the byte counter when re-anchor fails — no retry storm', async () => {
      // If reanchorTitle throws (disk full, permission revoked) and we
      // leave the byte counter pinned at the threshold, every subsequent
      // appendRecord will re-fire the failing reanchor — an unbounded
      // retry storm that amplifies I/O pressure on an already-degraded
      // system. Resetting on failure trades one missed anchor for
      // bounded recovery; finalize() will re-emit on the next lifecycle
      // event.
      //
      // 日本語
      // ディスク容量不足や権限の取り消しで reanchorTitle が失敗したときに、
      // バイト数のカウンターを閾値のままにすると、それ以降は
      // appendRecord を呼ぶたびに失敗する再記録を起動します。
      // 回数に上限のない再試行により、すでに不調なシステムの入出力負荷が増えます。
      // 失敗時にリセットすれば、再記録を一回見送るだけで負荷を抑えられます。
      // 次のライフサイクルイベントで finalize() がタイトルを
      // もう一度記録します。
      await chatRecordingService.recordCustomTitle('long-running-task');
      vi.mocked(jsonl.writeLine).mockClear();

      // Wrap the private appendRecord so any custom_title append (i.e.
      // a re-anchor — the initial title write already happened) throws.
      // Bulk records pass through to the real implementation so the
      // byte counter still accumulates exactly as production would.
      //
      // 日本語
      // private の appendRecord を包み、custom_title の追記で例外を投げます。
      // 最初のタイトルの書き込みは済んでいるので、ここでは再記録だけが該当します。
      // 大きなレコードの書き込みはそのまま実際の実装を使い、
      // 本番と同じようにバイト数が累積するようにします。
      let reanchorAttempts = 0;
      const svc = chatRecordingService as unknown as {
        appendRecord(record: ChatRecord): void;
      };
      const originalAppendRecord = svc.appendRecord.bind(chatRecordingService);
      svc.appendRecord = (record: ChatRecord) => {
        if (record.type === 'system' && record.subtype === 'custom_title') {
          reanchorAttempts++;
          throw new Error('simulated disk-full');
        }
        return originalAppendRecord(record);
      };

      // 25 × 2KB ≈ 50KB > 32KB → first re-anchor fires (and throws).
      // With the counter-reset fix, it stays reset; without it, every
      // subsequent message would re-trigger reanchor.
      //
      // 日本語
      // 25 × 2 KB は約 50 KB で 32 KB を超えます。最初の再記録を行い、そこで例外が発生します。
      // カウンターをリセットする修正があれば、その値はリセットされたままです。
      // 修正がなければ、その後の各メッセージで再記録が再び起動します。
      const bulkText = 'x'.repeat(2000);
      for (let i = 0; i < 25; i++) {
        chatRecordingService.recordUserMessage([{ text: bulkText }]);
      }
      await chatRecordingService.flush();

      // One failed attempt is acceptable; multiple means the counter was
      // pinned and turned a single fault into a per-record loop.
      //
      // 日本語
      // 一回の試行失敗は許容します。複数回試行した場合はカウンターが閾値に残り、
      // 一つの障害をレコードごとに繰り返す処理へ変えています。
      expect(reanchorAttempts).toBe(1);
    });

    it('does not re-anchor on small write bursts under threshold', async () => {
      // A handful of small messages must not trigger a re-anchor —
      // the cost would defeat the whole point. Threshold is 32KB;
      // five 200B user messages stay safely under it.
      //
      // 日本語
      // 少数の短いメッセージで、タイトルの再記録が起動してはいけません。
      // この場合まで書き込むと、再記録の頻度を抑える意味がなくなります。閾値は 32 KB です。
      // 200 バイトのユーザーメッセージ五件は、十分に閾値を下回ります。
      await chatRecordingService.recordCustomTitle('quick-session');
      vi.mocked(jsonl.writeLine).mockClear();

      for (let i = 0; i < 5; i++) {
        chatRecordingService.recordUserMessage([{ text: 'short' }]);
      }
      await chatRecordingService.flush();

      const titleAppends = vi
        .mocked(jsonl.writeLine)
        .mock.calls.filter(([, record]) => {
          const r = record as ChatRecord;
          return r.type === 'system' && r.subtype === 'custom_title';
        });
      expect(titleAppends).toHaveLength(0);
    });
  });
});
