/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveMemoryConfig } from './config.js';
import type { MemorySession } from './session.js';
import {
  MemoryService,
  persistMemoryPreferences,
  type MemoryServiceOptions,
} from './service.js';
import { MemoryStore } from './store.js';
import { displayLiveMessage, liveMessage } from '../i18n/messages.js';

// 【補足】このファイルの役割: 記憶機能の窓口 MemoryService と、UI からの設定変更を config.json に保存する
// persistMemoryPreferences()（memory/service.ts）のテスト。
// MemoryService は daemon.ts で 1 プロセスに 1 つ作られ、通話ごとに attach() で MemorySession を渡し、
// 通話終了時に finish() で受け取って LTM/STM への統合（consolidation）をキューに積む。close() は終了処理。
// ここでは設定ファイルのアトミック更新、UI 操作（ライブラリの選択・作成・名前変更、有効/無効）、
// 通話中のロック、終了時の統合・中断・再試行を検証する。実ディスクの一時ディレクトリと実 SQLite を使い、
// LLM 呼び出しは fetch を差し替えて再現する。

// 【補足】node:fs の renameSync だけを vi.fn で包む（既定は本物）。特定のテストで rename 失敗を注入するため。
vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  return { ...original, renameSync: vi.fn(original.renameSync) };
});

// 【補足】テストごとに作ったディレクトリ・サービス・セッションを記録し、afterEach でまとめて後始末する。
const fixtures: Array<{
  root: string;
  services: MemoryService[];
  sessions: MemorySession[];
}> = [];
// 【補足】テスト用の環境を組み立てるヘルパー。
// - rawMemory: config.json の memory セクションに足す設定（ベクトル検索は既定で無効にして外部通信を避ける）
// - persist: false なら config.json を作らない（データディレクトリが無い状態を再現）
// - extras: MemoryService に渡す追加オプション（fetch の差し替えや接続先など）
// 返り値の create() は「その時点の config.json」を読んでサービスを作るので、再起動の再現にも使える。
// attach() は通話開始に相当し、セッション ID とカメラ画像の取得関数を渡して MemorySession を得る。
// config.json には API キーや無関係なキー（customTopLevel）を入れ、保存時に壊さないかを確認できるようにしている。
function fixture(
  rawMemory: Record<string, unknown> = {},
  persist = true,
  extras: Partial<MemoryServiceOptions> = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'qwen-memory-service-'));
  const dataDir = join(root, 'live-data');
  const configPath = join(dataDir, 'config.json');
  const raw = {
    realtime: {
      apiKey: 'fixture-secret-key',
      endpoint: 'wss://realtime.example.test/api-ws/v1/realtime',
    },
    customTopLevel: { keep: [1, 2, 3] },
    memory: { retrieve: { useVector: false }, ...rawMemory },
  };
  if (persist) {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(configPath, JSON.stringify(raw));
  }
  const owned = {
    root,
    services: [] as MemoryService[],
    sessions: [] as MemorySession[],
  };
  fixtures.push(owned);
  const create = () => {
    const current = existsSync(configPath)
      ? (JSON.parse(readFileSync(configPath, 'utf8')) as { memory?: unknown })
      : raw;
    const service = new MemoryService({
      config: resolveMemoryConfig(current.memory, dataDir, configPath),
      dataDir,
      connection: { baseUrl: 'https://memory.example.test/v1' },
      ...extras,
    });
    owned.services.push(service);
    return service;
  };
  const attach = (
    service: MemoryService,
    sessionId = 'call-1',
    captureVision: () => Promise<
      { image: string; source: 'camera' } | undefined
    > = async () => undefined,
  ) => {
    const session = service.attach({
      sessionId,
      visualSource: 'camera',
      captureVision,
    });
    if (session) owned.sessions.push(session);
    return session;
  };
  return { root, dataDir, configPath, raw, create, attach };
}

// 【補足】タイマーを本物に戻し、セッション → サービスの順に閉じてから一時ディレクトリを削除する
// （SQLite ファイルを開いたまま削除しないように）。renameSync モックの呼び出し履歴も消す。
afterEach(async () => {
  vi.useRealTimers();
  for (const owned of fixtures.splice(0)) {
    owned.sessions.forEach((session) => session.close());
    await Promise.all(owned.services.map((service) => service.close()));
    rmSync(owned.root, { recursive: true, force: true });
  }
  vi.mocked(renameSync).mockClear();
});

describe('persistMemoryPreferences', () => {
  // 【補足】Windows のエディタ等で保存されると、ファイル先頭に UTF-8 の BOM（\uFEFF）が付くことがある。
  // BOM 付きでも読めて、UI の 4 項目（有効/無効・ライブラリ・統合モデル・視覚記憶）だけを書き換え、
  // API キー・無関係なキー・他の記憶設定（timeoutMs、intervalSec、useVector）を保持することを確認する。
  // 権限は 0o600、一時ファイルが残らないことも確認する。
  it('updates UTF-8 BOM configurations while retaining unrelated fields', () => {
    const { dataDir, configPath, raw } = fixture({
      updater: { timeoutMs: 4567 },
      observer: { intervalSec: 12 },
    });
    writeFileSync(configPath, `\uFEFF${JSON.stringify(raw)}`);
    const resolved = persistMemoryPreferences(dataDir, {
      enabled: false,
      defaultId: 'work',
      model: 'custom-memory-model',
      visualEnabled: true,
    });
    const saved = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(saved.realtime).toEqual(raw.realtime);
    expect(saved.customTopLevel).toEqual(raw.customTopLevel);
    expect(saved.memory).toMatchObject({
      enabled: false,
      defaultId: 'work',
      updater: { timeoutMs: 4567, model: 'custom-memory-model' },
      observer: { intervalSec: 12, enabled: true },
      retrieve: { useVector: false },
    });
    expect(resolved.updater.model).toBe('custom-memory-model');
    if (process.platform !== 'win32') {
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
    }
    expect(readdirSync(dataDir)).toEqual(['config.json']);
  });

  // 【補足】通話終了時のセッション保存（session.close）が失敗した場合の挙動:
  // 1. 失敗したセッションは保持され、その間は新しい attach を拒否する（同じライブラリへの二重書き込みを防ぐ）
  // 2. service.close() は失敗を報告し、記憶ストア（DB）は閉じない（保存をやり直せるように）
  // 3. state().error に storage 関連のエラーが出る（UI で利用者に知らせる）
  // 4. 障害が直った後の close() では保存に成功し、ストアを 1 回だけ閉じる
  // vi.spyOn(...).mockImplementation は既存メソッドを一時的に差し替え、mockRestore で元に戻す。
  it('retains a failed session finish and blocks duplicate attachment until its persistence recovers', async () => {
    const { create, attach } = fixture();
    const service = create();
    const session = attach(service)!;
    const close = vi.spyOn(session, 'close').mockImplementation(() => {
      throw new Error('Disk temporarily unavailable');
    });
    service.finish(session);
    expect(attach(service)).toBeUndefined();
    const closeStore = vi.spyOn(MemoryStore.prototype, 'close');
    await expect(service.close()).rejects.toThrow();
    expect(closeStore).not.toHaveBeenCalled();
    expect(service.state().error).toMatch(/storage/);
    close.mockRestore();
    await service.close();
    expect(closeStore).toHaveBeenCalledOnce();
    closeStore.mockRestore();
  });

  // 【補足】BOM なしの通常ケースで同様のマージを確認する。加えて、統合モデルを変えても
  // observer.model は書き込まず（省略したまま）、解決後の設定では observer が updater のモデルを引き継ぐことを確認する。
  it('atomically merges only UI preferences while preserving credentials and unrelated config', () => {
    const { dataDir, configPath, raw } = fixture({
      updater: { timeoutMs: 4567 },
      observer: { intervalSec: 12 },
    });
    const resolved = persistMemoryPreferences(dataDir, {
      enabled: false,
      defaultId: 'work',
      model: 'custom-memory-model',
      visualEnabled: true,
    });
    const saved = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(saved.realtime).toEqual(raw.realtime);
    expect(saved.customTopLevel).toEqual(raw.customTopLevel);
    expect(saved.memory).toMatchObject({
      enabled: false,
      defaultId: 'work',
      updater: { timeoutMs: 4567, model: 'custom-memory-model' },
      observer: { intervalSec: 12, enabled: true },
      retrieve: { useVector: false },
    });
    expect(saved.memory.observer).not.toHaveProperty('model');
    expect(resolved.observer.model).toBe('custom-memory-model');
    if (process.platform !== 'win32') {
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
    }
    expect(readdirSync(dataDir)).toEqual(['config.json']);
  });

  // 【補足】一時ファイルから config.json への rename が失敗しても、元のファイルは無傷で、
  // 一時ファイルも削除されることを確認する（アトミック書き込みの失敗経路）。
  it('leaves the original file untouched and cleans its temporary file when replacement fails', () => {
    const { dataDir, configPath } = fixture();
    const before = readFileSync(configPath, 'utf8');
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw new Error('fixture rename failure');
    });
    expect(() => persistMemoryPreferences(dataDir, { enabled: false })).toThrow(
      'fixture rename failure',
    );
    expect(readFileSync(configPath, 'utf8')).toBe(before);
    expect(readdirSync(dataDir)).toEqual(['config.json']);
  });

  // 【補足】不正なライブラリ ID（パストラバーサル '../escape'）は書き込み前の検証で拒否され、ファイルは変わらない。
  it('rejects an invalid UI preference before writing any bytes', () => {
    const { dataDir, configPath } = fixture();
    const before = readFileSync(configPath, 'utf8');
    expect(() =>
      persistMemoryPreferences(dataDir, { defaultId: '../escape' }),
    ).toThrow();
    expect(readFileSync(configPath, 'utf8')).toBe(before);
  });

  // 【補足】ユーザーが手で編集して壊した memory 設定（配列、null、不正な updater/observer）があるとき、
  // UI 操作でそれを黙って正しい値に置き換えず、例外にしてファイルを元のまま残すことを確認する
  // （ユーザーの意図した設定を勝手に消さないため。修正はユーザーに任せる）。
  it.each([
    { memory: ['user-edited-invalid-value'], patch: { enabled: false } },
    { memory: null, patch: { enabled: false } },
    { memory: { updater: ['invalid-updater'] }, patch: { model: 'model' } },
    {
      memory: { observer: 'invalid-observer' },
      patch: { visualEnabled: true },
    },
  ])(
    'preserves malformed existing memory config instead of silently replacing it: %j',
    ({ memory, patch }) => {
      const { dataDir, configPath } = fixture();
      const original = JSON.stringify({
        realtime: { apiKey: 'fixture-key' },
        memory,
      });
      writeFileSync(configPath, original);
      expect(() => persistMemoryPreferences(dataDir, patch)).toThrow();
      expect(readFileSync(configPath, 'utf8')).toBe(original);
    },
  );
});

// 【補足】UI からの操作（applyAction）と、UI に返す状態（state()）に関するテスト群。
describe('MemoryService UI preferences', () => {
  // 【補足】記憶が無効なら、ライブラリもデータディレクトリも作らない（使っていない機能のファイルを残さない）。
  // attach しても undefined（記憶なしで通話する）。
  it('does not create a library or data directory while memory is disabled', () => {
    const { dataDir, create, attach } = fixture({ enabled: false }, false);
    const service = create();
    expect(service.state()).toMatchObject({
      enabled: false,
      visualEnabled: false,
      libraryId: 'default',
      libraries: [],
    });
    expect(attach(service)).toBeUndefined();
    expect(existsSync(dataDir)).toBe(false);
  });

  // 【補足】設定で選択されたライブラリ（'missing-library'）が存在しない場合:
  // 既定ライブラリ 'default' を作ってそれを使い、「選択した記憶が利用できない」エラーを state に出す。
  // 存在しない ID のライブラリを勝手に作る（幻のライブラリ）ことはしない。
  it('creates a default library when enabled and resolves a missing selection without creating a phantom library', () => {
    const { create, attach } = fixture({ defaultId: 'missing-library' });
    const service = create();
    expect(service.state()).toMatchObject({
      enabled: true,
      libraryId: 'default',
      libraries: [{ id: 'default', name: 'Default Memory' }],
    });
    expect(displayLiveMessage('en', service.state().error ?? '')).toContain(
      'Selected memory is unavailable',
    );
    expect(attach(service)?.libraryId).toBe('default');
    expect(
      service
        .state()
        .libraries.some((library) => library.id === 'missing-library'),
    ).toBe(false);
  });

  // 【補足】ライブラリ選択が、記憶を無効にしている間の変更やサービスの再起動（close → create）をまたいで保持されることを確認する。
  // 無効中は attach できず、再度有効にすると選んだライブラリ（workId）で attach される。
  it('retains selection across a disabled period and restart, and enables the chosen library', async () => {
    const { create, attach } = fixture();
    const first = create();
    const workId = first.applyAction({
      action: 'create',
      name: 'Work Memory',
    }).libraryId;
    first.applyAction({ action: 'set_enabled', enabled: false });
    first.applyAction({ action: 'select', libraryId: 'default' });
    first.applyAction({ action: 'select', libraryId: workId });
    await first.close();
    const second = create();
    expect(second.state()).toMatchObject({ enabled: false, libraryId: workId });
    expect(attach(second)).toBeUndefined();
    second.applyAction({ action: 'set_enabled', enabled: true });
    expect(attach(second)?.libraryId).toBe(workId);
  });

  // 【補足】通話中（setLocked(true)）は、ライブラリの選択・作成とモデル変更を 'memoryUI.locked' エラーで拒否する
  // （通話の途中で記憶の書き込み先が変わると、記録が別ライブラリに分かれてしまうため）。
  // 一方、名前変更（ID は変わらない）と有効/無効・視覚記憶のトグルは通話中でも許可する。
  // `as const` は配列要素の型をリテラル型に固定する指定（action の値が string に広がらないように）。
  it('locks library/model changes during a call while allowing toggles and rename without changing identity', () => {
    const { create } = fixture();
    const service = create();
    service.setLocked(true);
    for (const action of [
      { action: 'select', libraryId: 'default' },
      { action: 'create', name: 'Blocked' },
      { action: 'set_model', model: 'blocked-model' },
    ] as const) {
      expect(() => service.applyAction(action)).toThrow(
        liveMessage('memoryUI.locked'),
      );
    }
    service.applyAction({
      action: 'rename',
      libraryId: 'default',
      name: 'Personal Memory',
    });
    service.applyAction({ action: 'set_visual_enabled', enabled: true });
    service.applyAction({ action: 'set_enabled', enabled: false });
    expect(service.state()).toMatchObject({
      libraryId: 'default',
      enabled: false,
      visualEnabled: true,
      locked: true,
      libraries: [{ id: 'default', name: 'Personal Memory' }],
    });
  });

  // 【補足】set_model は updater のモデルを変えるが、明示的に設定された observer のモデルは上書きしない。
  // また settings / state() はコピーを返すので、戻り値を書き換えてもサービス内部の状態は変わらないことを確認する。
  it('changes the shared memory model when idle and preserves an explicit observer model', () => {
    const { create } = fixture({ observer: { model: 'explicit-observer' } });
    const service = create();
    service.applyAction({ action: 'set_model', model: 'new-updater' });
    expect(service.settings.updater.model).toBe('new-updater');
    expect(service.settings.observer.model).toBe('explicit-observer');
    const copy = service.settings;
    copy.updater.model = 'mutated';
    expect(service.state().model).toBe('new-updater');
    const state = service.state();
    state.libraries[0]!.name = 'mutated';
    expect(service.state().libraries[0]?.name).toBe('Default Memory');
  });

  // 【補足】存在しないライブラリの選択や空の名前への変更は例外になり、config.json も選択状態も変わらない。
  it('rejects a nonexistent library and invalid rename without persisting an unrelated change', () => {
    const { create, configPath } = fixture();
    const service = create();
    const original = readFileSync(configPath, 'utf8');
    expect(() =>
      service.applyAction({ action: 'select', libraryId: 'missing' }),
    ).toThrow();
    expect(() =>
      service.applyAction({ action: 'rename', libraryId: 'default', name: '' }),
    ).toThrow();
    expect(readFileSync(configPath, 'utf8')).toBe(original);
    expect(service.state().libraryId).toBe('default');
  });
});

// 【補足】通話との接続（attach / finish）と、サービス終了（close）時の後処理に関するテスト群。
describe('MemoryService attachment and shutdown', () => {
  // 【補足】通話中のまま service.close() されても（アプリ終了時など）、セッションの最終保存を終えてから
  // LTM/STM への統合を 1 回だけ実行し（LLM 呼び出し 1 回）、updater_log に結果が記録されることを確認する。
  // LLM の応答はモック（ltm_patch で name を 'Ada' に設定する JSON）。
  it('consolidates an active attachment once when shutdown finishes its final persistence', async () => {
    const fetcher = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              { message: { content: '{"ltm_patch":{"set":{"name":"Ada"}}}' } },
            ],
          }),
        ),
    );
    const { create, attach } = fixture({}, true, {
      connection: {
        baseUrl: 'https://memory.example.test/v1',
        apiKey: 'fixture-key',
      },
      fetch: fetcher,
    });
    const service = create();
    const session = attach(service)!;
    session.applyOmnibio({ add: ['User is Ada.'] });
    await service.close();
    expect(fetcher).toHaveBeenCalledOnce();
    const store = new MemoryStore({
      directory: service.settings.dir,
      defaultId: 'default',
    });
    try {
      expect(
        store
          .database('default')
          .prepare('SELECT COUNT(*) AS n FROM updater_log')
          .get()?.['n'],
      ).toBe(1);
    } finally {
      store.close();
    }
  });

  // 【補足】通話中に記憶を OFF → ON した場合の挙動:
  // 1. OFF にして finish（2 回呼んでも 1 回扱い）すると、その時点のワーキングメモリ（WM）の版で統合が 1 回走る
  // 2. ON にして同じ通話で再 attach すると、WM（'用户叫小王。'）が復元される
  // 3. 追加した WM で再度 finish → close すると 2 版目として統合される（合計 2 回）
  // updater_log の session_id は '通話 ID#wm_版番号' になり、同じ版を二重に統合しない。
  // 会話ターン（turns）は 1 件だけ記録される。
  it('restores WM after off/on reattach and consolidates each version once', async () => {
    const fetcher = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              { message: { content: '{"ltm_patch":{"set":{"name":"小王"}}}' } },
            ],
          }),
        ),
    );
    const { create, attach } = fixture({}, true, {
      connection: {
        baseUrl: 'https://memory.example.test/v1',
        apiKey: 'fixture-key',
      },
      fetch: fetcher,
    });
    const service = create();
    const first = attach(service)!;
    first.recordUser('我叫小王');
    first.recordAssistant('你好，小王。');
    first.applyOmnibio({ add: ['用户叫小王。'] });
    service.applyAction({ action: 'set_enabled', enabled: false });
    service.finish(first);
    service.finish(first);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    service.applyAction({ action: 'set_enabled', enabled: true });
    const second = attach(service)!;
    expect(second.wmEntries).toEqual(['用户叫小王。']);
    second.applyOmnibio({ add: ['用户喜欢园艺。'] });
    service.finish(second);
    await service.close();
    expect(fetcher).toHaveBeenCalledTimes(2);
    const store = new MemoryStore({
      directory: service.settings.dir,
      defaultId: 'default',
    });
    try {
      const db = store.database('default');
      expect(
        db
          .prepare('SELECT session_id FROM updater_log ORDER BY session_id')
          .all()
          .map((row) => row['session_id']),
      ).toEqual(['call-1#wm_1', 'call-1#wm_2']);
      expect(db.prepare('SELECT COUNT(*) AS n FROM turns').get()?.['n']).toBe(
        1,
      );
    } finally {
      store.close();
    }
  });

  // 【補足】終了時の待ち時間 shutdownWaitSec=0 の場合、統合の LLM 応答を待たずに close する。
  // 1. 保留中の fetch は AbortSignal で中断される
  // 2. close 後に遅れて応答が届いても、その内容（ltm_patch）は DB に書かれない（ltm_entries は 0 件）
  // 3. WM のスナップショットは保存済み（wm_snapshots は 1 件）なので、次回起動時に統合をやり直せる【推測】
  // 4. 'memory.updater.shutdown_abandoned' ログを残す
  // finish! の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
  it('aborts a late updater response before closing storage and never writes the late patch', async () => {
    let finish!: (response: Response) => void;
    const fetcher = vi.fn<typeof fetch>(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const logs = vi.fn();
    const { create, attach } = fixture(
      { updater: { shutdownWaitSec: 0 } },
      true,
      {
        connection: {
          baseUrl: 'https://memory.example.test/v1',
          apiKey: 'fixture-key',
        },
        fetch: fetcher,
        log: logs,
      },
    );
    const service = create();
    const session = attach(service)!;
    session.applyOmnibio({ add: ['用户叫小王。'] });
    service.finish(session);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    await service.close();
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    finish(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '{"ltm_patch":{"set":{"name":"must not write"}}}',
              },
            },
          ],
        }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    const store = new MemoryStore({
      directory: service.settings.dir,
      defaultId: 'default',
    });
    try {
      expect(
        store
          .database('default')
          .prepare('SELECT COUNT(*) AS n FROM ltm_entries')
          .get()?.['n'],
      ).toBe(0);
      expect(
        store
          .database('default')
          .prepare('SELECT COUNT(*) AS n FROM wm_snapshots')
          .get()?.['n'],
      ).toBe(1);
    } finally {
      store.close();
    }
    expect(logs).toHaveBeenCalledWith('memory.updater.shutdown_abandoned');
  });

  // 【補足】視覚観察（observer）のループが動いている通話中にサービスを閉じると、セッションも閉じられ、
  // その後 60 秒時間を進めても画像取得（capture）が再び呼ばれないことを確認する（タイマーの止め忘れ防止）。
  // フェイクタイマーで時間を進めるので、実際には待たない。
  it('closes attached sessions and stops their observation loops during service shutdown', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '用户在书桌旁阅读。' } }],
          }),
        ),
    );
    const capture = vi.fn(async () => ({
      image: 'fixture-frame',
      source: 'camera' as const,
    }));
    const { create, attach } = fixture({ observer: { enabled: true } }, true, {
      connection: {
        baseUrl: 'https://memory.example.test/v1',
        apiKey: 'fixture-key',
      },
      fetch: fetcher,
    });
    const service = create();
    const session = attach(service, 'call-1', capture)!;
    session.startObserver();
    await vi.advanceTimersByTimeAsync(0);
    expect(capture).toHaveBeenCalledTimes(1);
    await service.close();
    await vi.advanceTimersByTimeAsync(60000);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(session.closed).toBe(true);
  });

  // 【補足】DB のクローズが 1 回目に失敗した場合（'Store is busy'）:
  // 1. close() は同じ Promise を返す（同時に何度呼んでも処理は 1 回）
  // 2. 失敗してもセッションは閉じられ、サービスは「閉じた」状態のまま（新しい attach や設定変更は拒否）
  // 3. 再度 close() すると DB のクローズだけを再試行する（ストアの close は合計 2 回、セッションの close は 1 回）
  it('retries database closure without reopening a closed Memory service or its sessions', async () => {
    const { create, attach } = fixture();
    const service = create();
    const session = attach(service)!;
    const closeSession = vi.spyOn(session, 'close');
    const closeStore = vi
      .spyOn(MemoryStore.prototype, 'close')
      .mockImplementationOnce(() => {
        throw new Error('Store is busy');
      });
    try {
      const first = service.close();
      expect(service.close()).toBe(first);
      await expect(first).rejects.toThrow('Store is busy');
      expect(session.closed).toBe(true);
      expect(attach(service, 'late-call')).toBeUndefined();
      expect(() =>
        service.applyAction({ action: 'set_enabled', enabled: true }),
      ).toThrow('closed');
      await service.close();
      await service.close();
      expect(closeStore).toHaveBeenCalledTimes(2);
      expect(closeSession).toHaveBeenCalledOnce();
    } finally {
      closeStore.mockRestore();
    }
  });
});
