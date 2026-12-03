/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: compression-v2 パイプラインの永続状態（ツール結果の置換判断と、
// 既に見たツール結果 ID の一覧）を、セッションごとに `<トランスクリプトのプロジェクトディレクトリ>/<セッションID>/compression-v2/state.json`
// へ保存・読み込み・リセットする。メモリ上にも Map でキャッシュする。
// 主な利用元: pipeline.ts（シングルトン compressionV2StateStore を使用）。
// AGENTS.md の通り、旧形式のエンベロープも読み込めるよう、読み込み時は必要な 2 フィールドだけ取り出して正規化する。
import * as fs from 'node:fs';
import * as path from 'node:path';
import { sanitizeFilenamePart } from '../utils/fileUtils.js';
import { runLogger } from '../utils/runLogger.js';
import { getTranscriptProjectDir } from '../services/transcript-paths.js';
import type { CompressionPipelinePersistedState } from './types.js';

// 【補足】保存ファイルの形式バージョン（書き込み時に付ける。読み込み時はバージョンを検査していない）。
const COMPRESSION_V2_STATE_VERSION = 2;
const COMPRESSION_V2_STATE_FILENAME = 'state.json';
const COMPRESSION_V2_STATE_DIRNAME = 'compression-v2';

// 【補足】Config 全体ではなく、このストアが必要とするメソッドだけを宣言した構造的型（TypeScript は名前でなく形で型互換を判定する）。
// getSessionPersistence() が false（永続化しない設定）のときはディスクに書かずメモリのみで管理する。
interface CompressionStateStoreProvider {
  storage: {
    getProjectRoot(): string;
  };
  getSessionPersistence(): boolean;
}

interface CompressionPipelinePersistedStateEnvelope {
  version: number;
  state: CompressionPipelinePersistedState;
}

// 【補足】JSON.parse 結果が null でないオブジェクトかだけを確認する緩い型ガード。中身の検証は normalizeState が欠損補完で吸収する。
function isStateEnvelope(
  value: unknown,
): value is Partial<CompressionPipelinePersistedStateEnvelope> {
  return typeof value === 'object' && value !== null;
}

export function createEmptyCompressionPipelineState(): CompressionPipelinePersistedState {
  return {
    replacementDecisions: {},
    seenFunctionResponseIds: [],
  };
}

function normalizeState(
  rawState: Partial<CompressionPipelinePersistedState> | undefined,
): CompressionPipelinePersistedState {
  return {
    replacementDecisions: rawState?.replacementDecisions ?? {},
    seenFunctionResponseIds: rawState?.seenFunctionResponseIds ?? [],
  };
}

// 【補足】キャッシュキーは「プロジェクトルート::セッションスコープID::persistent|ephemeral」。
// getState は同じオブジェクト参照を返すので、呼び出し側（pipeline.ts）がそれを直接書き換え、saveState でまとめて書き出す。
export class CompressionStateStore {
  private readonly stateByKey = new Map<
    string,
    CompressionPipelinePersistedState
  >();

  getState(
    config: CompressionStateStoreProvider,
    sessionScopeId: string,
  ): CompressionPipelinePersistedState {
    const cacheKey = this.getCacheKey(config, sessionScopeId);
    const existingState = this.stateByKey.get(cacheKey);
    if (existingState) {
      return existingState;
    }

    const loadedState = this.loadStateFromDisk(config, sessionScopeId);
    this.stateByKey.set(cacheKey, loadedState);
    return loadedState;
  }

  saveState(
    config: CompressionStateStoreProvider,
    sessionScopeId: string,
  ): void {
    const state = this.getState(config, sessionScopeId);
    if (!config.getSessionPersistence()) {
      return;
    }
    const stateFilePath = this.getStateFilePath(config, sessionScopeId);

    fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
    fs.writeFileSync(
      stateFilePath,
      JSON.stringify(
        {
          version: COMPRESSION_V2_STATE_VERSION,
          state,
        } satisfies CompressionPipelinePersistedStateEnvelope,
        null,
        2,
      ),
      'utf8',
    );
  }

  // 【補足】永続化なしなら空状態で上書き、永続化ありならキャッシュを消して state.json を削除する（存在しなくてもエラーにしない）。
  reset(config: CompressionStateStoreProvider, sessionScopeId: string): void {
    const cacheKey = this.getCacheKey(config, sessionScopeId);
    if (!config.getSessionPersistence()) {
      this.stateByKey.set(cacheKey, createEmptyCompressionPipelineState());
      return;
    }

    this.stateByKey.delete(cacheKey);
    const stateFilePath = this.getStateFilePath(config, sessionScopeId);
    fs.rmSync(stateFilePath, { force: true });
  }

  // 【補足】セッション ID はファイル名として安全な文字に変換し（パストラバーサル対策を兼ねる）、空になれば 'default' を使う。
  getStateFilePath(
    config: CompressionStateStoreProvider,
    sessionScopeId: string,
  ): string {
    const safeSessionScopeId =
      sanitizeFilenamePart(sessionScopeId) || 'default';
    return path.join(
      getTranscriptProjectDir(config.storage.getProjectRoot()),
      safeSessionScopeId,
      COMPRESSION_V2_STATE_DIRNAME,
      COMPRESSION_V2_STATE_FILENAME,
    );
  }

  private getCacheKey(
    config: CompressionStateStoreProvider,
    sessionScopeId: string,
  ): string {
    const persistenceScope = config.getSessionPersistence()
      ? 'persistent'
      : 'ephemeral';
    return `${config.storage.getProjectRoot()}::${sessionScopeId}::${persistenceScope}`;
  }

  // 【補足】ファイルが無い・形式不正・JSON 解析失敗のいずれでも空状態を返す（失敗時は警告ログのみ）。
  // 状態ファイルが壊れていても圧縮自体は続行できるようにするため。
  private loadStateFromDisk(
    config: CompressionStateStoreProvider,
    sessionScopeId: string,
  ): CompressionPipelinePersistedState {
    const stateFilePath = this.getStateFilePath(config, sessionScopeId);
    if (!fs.existsSync(stateFilePath)) {
      return createEmptyCompressionPipelineState();
    }

    try {
      const raw = JSON.parse(fs.readFileSync(stateFilePath, 'utf8')) as unknown;
      if (!isStateEnvelope(raw)) {
        return createEmptyCompressionPipelineState();
      }
      return normalizeState(raw.state);
    } catch (error) {
      runLogger.warn(
        `Failed to load compression-v2 state from ${stateFilePath}: ${String(error)}`,
      );
      return createEmptyCompressionPipelineState();
    }
  }
}

// 【補足】プロセス全体で共有するシングルトンインスタンス（ESM モジュールは一度だけ評価されるため、Java の static フィールドに近い）。
export const compressionV2StateStore = new CompressionStateStore();
