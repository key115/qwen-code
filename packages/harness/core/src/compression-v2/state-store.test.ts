/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: state-store.ts の CompressionStateStore の単体テスト。
// このストアは圧縮パイプラインの永続状態（ツール結果の置換判断 replacementDecisions と、
// 既に見たツール結果 ID 一覧 seenFunctionResponseIds）をセッションごとに state.json へ保存・復元する。
// 本番では pipeline.ts がシングルトン compressionV2StateStore を使う。
// 実際の一時ディレクトリ（os.tmpdir() 配下）に読み書きして、保存→再読込、旧バージョン形式の読み込み、
// セッション間の分離、リセット、壊れたファイル、永続化無効（ephemeral）時の挙動を検証する。

import { ENV_CONFIG_DIR } from '../config/brand.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CompressionStateStore,
  createEmptyCompressionPipelineState,
} from './state-store.js';
import { _resetConfigHomeDirCache } from '../utils/paths.js';

// 【補足】ストアが必要とする最小限の設定オブジェクト（Config の代用）を作る。
// persist=false にすると getSessionPersistence() が false になり、ディスクに書かない ephemeral モードになる。
function createProvider(projectRoot: string, persist = true) {
  return {
    storage: {
      getProjectRoot: () => projectRoot,
    },
    getSessionPersistence: () => persist,
  };
}

// 【補足】テスト中に作った一時ディレクトリを記録し、afterEach でまとめて削除する。
const tempDirs: string[] = [];

function makeTempDir(): string {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compression-v2-'));
  tempDirs.push(tempDir);
  return tempDir;
}

// 【補足】各テストの前に設定ディレクトリ（ENV_CONFIG_DIR 環境変数）を一時ディレクトリへ向け、
// パス解決のキャッシュをクリアする。これで本物のユーザー設定ディレクトリを汚さず、テスト同士も干渉しない。
// （vi.stubEnv で差し替えた環境変数は、このファイルでは明示的に vi.unstubAllEnvs() で戻していない。）
beforeEach(() => {
  const configHome = makeTempDir();
  vi.stubEnv(ENV_CONFIG_DIR, configHome);
  _resetConfigHomeDirCache();
});

afterEach(() => {
  _resetConfigHomeDirCache();
  for (const tempDir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

describe('CompressionStateStore', () => {
  // 【補足】状態を書き換えて saveState し、新しいストア（＝メモリキャッシュ無し）で読み直すと同じ内容が
  // 復元され、状態ファイルが実在することを確認する。セッション ID の '/' はファイル名用に安全化される。
  it('persists session-scoped state to disk and reloads it', () => {
    const tempDir = makeTempDir();
    const provider = createProvider(tempDir);
    const store = new CompressionStateStore();

    const state = store.getState(provider, 'session/main');
    state.replacementDecisions['tool-call-1'] = 'placeholder';
    state.seenFunctionResponseIds.push('resp-1');
    store.saveState(provider, 'session/main');

    const reloadedStore = new CompressionStateStore();
    const reloadedState = reloadedStore.getState(provider, 'session/main');

    expect(reloadedState).toEqual(state);
    expect(
      fs.existsSync(reloadedStore.getStateFilePath(provider, 'session/main')),
    ).toBe(true);
  });

  // 【補足】旧バージョン（v1, v2）の保存ファイルに、今は廃止された戦略の状態（snippedMessageIds,
  // sessionMemoryState, autoCompactTracking）が含まれていても、読み込み時は必要な 2 フィールドだけが残り、
  // 再保存・再読込しても同じになることを確認する。アップデート後も既存セッションを再開できるようにするため。
  // '%i' は it.each の引数（version）がテスト名に埋め込まれるプレースホルダー。
  it.each([1, 2])(
    'loads v%i retired strategy state while retaining tool replacement decisions',
    (version) => {
      const tempDir = makeTempDir();
      const provider = createProvider(tempDir);
      const store = new CompressionStateStore();
      const stateFilePath = store.getStateFilePath(provider, 'session-legacy');

      fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
      fs.writeFileSync(
        stateFilePath,
        JSON.stringify({
          version,
          state: {
            ...createEmptyCompressionPipelineState(),
            replacementDecisions: { 'tool-1': 'saved preview' },
            seenFunctionResponseIds: ['tool-1'],
            snippedMessageIds: ['old-id'],
            sessionMemoryState: { initialized: true, lastHistoryLength: 50 },
            autoCompactTracking: {
              consecutiveFailures: 3,
              lastCompressionStatus: 8,
            },
          },
        }),
        'utf8',
      );

      const loaded = store.getState(provider, 'session-legacy');

      expect(loaded).toEqual({
        replacementDecisions: { 'tool-1': 'saved preview' },
        seenFunctionResponseIds: ['tool-1'],
      });
      store.saveState(provider, 'session-legacy');
      expect(JSON.parse(fs.readFileSync(stateFilePath, 'utf8')).state).toEqual(
        loaded,
      );
      expect(
        new CompressionStateStore().getState(provider, 'session-legacy'),
      ).toEqual(loaded);
    },
  );

  // 【補足】異なるセッション ID の状態が別ファイル・別キャッシュとして独立して保存されることを確認する。
  it('isolates state across different session scopes', () => {
    const tempDir = makeTempDir();
    const provider = createProvider(tempDir);
    const store = new CompressionStateStore();

    store.getState(provider, 'session-a').replacementDecisions['a'] = '1';
    store.getState(provider, 'session-b').replacementDecisions['b'] = '2';
    store.saveState(provider, 'session-a');
    store.saveState(provider, 'session-b');

    const reloadedStore = new CompressionStateStore();
    expect(
      reloadedStore.getState(provider, 'session-a').replacementDecisions,
    ).toEqual({
      a: '1',
    });
    expect(
      reloadedStore.getState(provider, 'session-b').replacementDecisions,
    ).toEqual({
      b: '2',
    });
  });

  // 【補足】reset() でメモリキャッシュと state.json の両方が消え、次の getState が空状態を返すことを確認する。
  it('reset removes both cached and persisted session state', () => {
    const tempDir = makeTempDir();
    const provider = createProvider(tempDir);
    const store = new CompressionStateStore();

    store
      .getState(provider, 'session-reset')
      .seenFunctionResponseIds.push('resp');
    store.saveState(provider, 'session-reset');
    const stateFilePath = store.getStateFilePath(provider, 'session-reset');

    store.reset(provider, 'session-reset');

    expect(fs.existsSync(stateFilePath)).toBe(false);
    expect(store.getState(provider, 'session-reset')).toEqual(
      createEmptyCompressionPipelineState(),
    );
  });

  // 【補足】JSON として壊れたファイルでも例外を投げず空状態にフォールバックすることを確認する。
  // 状態ファイルの破損で圧縮処理全体が止まらないようにするため。
  it('falls back to an empty state when the persisted file is malformed', () => {
    const tempDir = makeTempDir();
    const provider = createProvider(tempDir);
    const store = new CompressionStateStore();
    const stateFilePath = store.getStateFilePath(provider, 'session-bad');

    fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
    fs.writeFileSync(stateFilePath, '{not valid json', 'utf8');

    expect(store.getState(provider, 'session-bad')).toEqual(
      createEmptyCompressionPipelineState(),
    );
  });

  // 【補足】永続化無効時、saveState してもファイルは作られず、状態はメモリ上だけで保持されることを確認する。
  it('keeps new session state in memory when persistence is disabled', () => {
    const tempDir = makeTempDir();
    const provider = createProvider(tempDir, false);
    const store = new CompressionStateStore();

    const state = store.getState(provider, 'session-ephemeral');
    state.replacementDecisions['tool-call-1'] = 'placeholder';
    store.saveState(provider, 'session-ephemeral');

    expect(store.getState(provider, 'session-ephemeral')).toEqual(state);
    expect(
      fs.existsSync(store.getStateFilePath(provider, 'session-ephemeral')),
    ).toBe(false);
  });

  // 【補足】永続化ありで保存したセッションを、永続化無効の設定で再開（resume）した場合:
  // 1. 既存の state.json は読み込まれる（過去の状態を引き継ぐ）
  // 2. ephemeral 側で状態を変更して saveState してもディスクには書き戻されない
  // 3. 永続化ありの側のキャッシュ・ファイルも変わらない（キャッシュキーが persistent/ephemeral で別のため）
  it('loads persisted state for an ephemeral resume without writing changes back', () => {
    const tempDir = makeTempDir();
    const persistentProvider = createProvider(tempDir);
    const store = new CompressionStateStore();
    store
      .getState(persistentProvider, 'session-resume')
      .seenFunctionResponseIds.push('persisted-response');
    store.saveState(persistentProvider, 'session-resume');

    const ephemeralProvider = createProvider(tempDir, false);
    const ephemeralState = store.getState(ephemeralProvider, 'session-resume');
    expect(ephemeralState.seenFunctionResponseIds).toEqual([
      'persisted-response',
    ]);

    ephemeralState.seenFunctionResponseIds.push('ephemeral-response');
    store.saveState(ephemeralProvider, 'session-resume');

    expect(
      store.getState(persistentProvider, 'session-resume')
        .seenFunctionResponseIds,
    ).toEqual(['persisted-response']);
    expect(
      new CompressionStateStore().getState(persistentProvider, 'session-resume')
        .seenFunctionResponseIds,
    ).toEqual(['persisted-response']);
  });

  // 【補足】永続化無効時の reset() はメモリ上の状態だけを空にし、ディスク上の state.json は消さないことを確認する。
  it('resets only in-memory state when persistence is disabled', () => {
    const tempDir = makeTempDir();
    const persistentProvider = createProvider(tempDir);
    const persistentStore = new CompressionStateStore();
    persistentStore
      .getState(persistentProvider, 'session-reset-ephemeral')
      .seenFunctionResponseIds.push('persisted-response');
    persistentStore.saveState(persistentProvider, 'session-reset-ephemeral');

    const ephemeralProvider = createProvider(tempDir, false);
    const ephemeralStore = new CompressionStateStore();
    ephemeralStore.getState(ephemeralProvider, 'session-reset-ephemeral');
    ephemeralStore.reset(ephemeralProvider, 'session-reset-ephemeral');

    expect(
      ephemeralStore.getState(ephemeralProvider, 'session-reset-ephemeral'),
    ).toEqual(createEmptyCompressionPipelineState());
    expect(
      new CompressionStateStore().getState(
        persistentProvider,
        'session-reset-ephemeral',
      ).seenFunctionResponseIds,
    ).toEqual(['persisted-response']);
  });
});
