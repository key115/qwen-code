/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type {
  LiveMemoryAction,
  LiveMemoryState,
  LiveVisualSource,
} from '../host/types.js';
import {
  resolveMemoryConfig,
  type MemoryConfig,
  type MemoryConnection,
  type MemoryLogger,
} from './config.js';
import { EmbeddingBackfiller, EmbeddingClient } from './embed.js';
import { MemorySession } from './session.js';
import type { MemoryVisualFrame } from './observer.js';
import { MemoryStore } from './store.js';
import { MemoryConsolidationQueue } from './updater.js';
import { liveMessage } from '../i18n/messages.js';

// 【補足】このファイルの役割: 記憶機能全体の窓口（ファサード）となる MemoryService と、UI からの設定変更を
// config.json に永続化する persistMemoryPreferences() を提供する。
// - MemoryService は daemon.ts で 1 プロセスに 1 つ生成され（new MemoryService(...)）、
//   orchestrator/live-session.ts が通話ごとに attach() で MemorySession を得て、通話終了時に finish() する。
// - UI（記憶ライブラリの選択・作成・名前変更、有効/無効、視覚記憶、統合モデル）の操作は applyAction() で受け、
//   state() で UI に返す状態を作る（host/live-host-coordinator.ts 経由で配信）。
// - 通話終了後の LTM/STM 統合（updater.ts）をキュー（MemoryConsolidationQueue）で直列実行し、
//   埋め込みの裏処理（EmbeddingBackfiller）をライブラリごとに管理する。
// ライフサイクル: constructor → attach()/finish() を通話ごとに繰り返す → close()（daemon 終了時）。

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】UI で変更された記憶設定を <dataDir>/config.json の memory セクションに書き込み、検証済みの設定を返す。
// 手順:
// 1. 既存の config.json を読む（先頭の BOM ﻿ を除去。無ければ空オブジェクト）
// 2. 現在の memory セクションを resolveMemoryConfig() で検証（壊れた設定を上書きして消さないため、ここで例外にする）
// 3. patch の項目だけを書き換える（model は updater.model、visualEnabled は observer.enabled に対応）
// 4. 書き換え後の内容を再検証し、memory 以外のセクションはそのまま保持
// 5. 一時ファイルに書いて fsync → rename で置き換える（アトミック書き込み。途中でクラッシュしても
//    config.json が半端な内容にならない）。権限 0o600 は API キー等を含みうるため他ユーザーに読ませない
export function persistMemoryPreferences(
  dataDir: string,
  patch: {
    enabled?: boolean;
    defaultId?: string;
    model?: string;
    visualEnabled?: boolean;
  },
): MemoryConfig {
  const path = join(dataDir, 'config.json');
  const raw: unknown = existsSync(path)
    ? JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/u, ''))
    : {};
  if (!record(raw)) throw new Error('Live configuration must be an object.');
  resolveMemoryConfig(raw['memory'], dataDir, path);
  const memory = record(raw['memory']) ? { ...raw['memory'] } : {};
  if (patch.enabled !== undefined) memory['enabled'] = patch.enabled;
  if (patch.defaultId !== undefined) memory['defaultId'] = patch.defaultId;
  if (patch.model !== undefined)
    memory['updater'] = {
      ...(record(memory['updater']) ? memory['updater'] : {}),
      model: patch.model,
    };
  if (patch.visualEnabled !== undefined)
    memory['observer'] = {
      ...(record(memory['observer']) ? memory['observer'] : {}),
      enabled: patch.visualEnabled,
    };
  const resolved = resolveMemoryConfig(memory, dataDir, path);
  const next = { ...raw, memory };
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(fd, JSON.stringify(next, null, 2) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      /* no temporary file remains */
      /* （訳）一時ファイルは残っていない（既に rename 済みか作成前）ので無視してよい */
    }
    throw error;
  }
  return resolved;
}

// 【補足】MemoryService の生成オプション。connection は記憶用 LLM・埋め込み API への接続情報
// （daemon.ts が Realtime のエンドポイントから導出）。onChange は UI 状態が変わったときの通知コールバック。
export interface MemoryServiceOptions {
  config: MemoryConfig;
  dataDir: string;
  connection: MemoryConnection;
  log?: MemoryLogger;
  fetch?: typeof fetch;
  onChange?: () => void;
}

// 【補足】主なフィールド:
// - store: ライブラリ（ディレクトリ + SQLite DB）の管理。embedder: 全セッション共有の埋め込みクライアント
// - backfillers: ライブラリ ID → 埋め込み裏処理キュー
// - consolidation: 通話終了後の記憶統合を直列実行するキュー
// - attachments: 現在接続中（finish されていない）のセッション。finished: finish 済みセッション
//   （WeakSet なのでセッションが不要になれば GC される。二重 finish 防止用）
// - locked: 通話中など、ライブラリ切り替えを禁止している状態（setLocked() で外部から設定）
// - closing / closed / closePromise: 終了処理の多重実行防止と再試行のための状態
// - error: UI に表示する直近のエラーメッセージ（ローカライズ済み）
export class MemoryService {
  private config: MemoryConfig;
  private readonly store: MemoryStore;
  private readonly embedder: EmbeddingClient;
  private readonly backfillers = new Map<string, EmbeddingBackfiller>();
  private readonly consolidation = new MemoryConsolidationQueue();
  private readonly finished = new WeakSet<MemorySession>();
  private readonly attachments = new Set<MemorySession>();
  private libraries: Array<{ id: string; name: string }> = [];
  private locked = false;
  private closed = false;
  private closing = false;
  private closePromise: Promise<void> | undefined;
  private consolidationClosed = false;
  private error?: string;

  constructor(private readonly options: MemoryServiceOptions) {
    this.config = structuredClone(options.config);
    this.store = new MemoryStore({
      directory: this.config.dir,
      defaultId: 'default',
      log: options.log,
    });
    this.embedder = new EmbeddingClient({
      config: this.config.retrieve,
      connection: options.connection,
      log: options.log,
      fetch: options.fetch,
    });
    // 【補足】ストレージの問題で daemon の起動自体を失敗させないよう、例外は UI 用のエラー状態に変換する。
    try {
      if (this.config.enabled) this.ensureSelected();
      this.refreshLibraries();
    } catch (error) {
      this.reportFailure(error);
    }
  }

  // 【補足】設定のディープコピーを返す（structuredClone は Java の deep clone 相当の組み込み関数）。
  get settings(): MemoryConfig {
    return structuredClone(this.config);
  }

  // 【補足】UI に配信する記憶機能の状態（有効/無効、選択中ライブラリ、一覧、ロック、エラー）を作る。
  // `...(cond ? { error } : {})` は条件付きでプロパティを追加するイディオム（error が無ければキー自体を出さない）。
  state(): LiveMemoryState {
    return {
      enabled: this.config.enabled,
      visualEnabled: this.config.observer.enabled,
      libraryId: this.config.defaultId,
      model: this.config.updater.model,
      libraries: this.libraries.map((library) => ({ ...library })),
      locked: this.locked,
      ...(this.error ? { error: this.error } : {}),
    };
  }

  setLocked(locked: boolean): void {
    if (this.locked === locked) return;
    this.locked = locked;
    this.options.onChange?.();
  }

  // 【補足】UI からの操作を適用し、新しい状態を返す。
  // - ロック中は select / create / set_model を拒否（通話中に記憶の保存先や統合モデルが変わるのを防ぐ）
  // - 各操作は config.json に残すべき差分（patch）を作り、あれば persistMemoryPreferences() で保存して設定を更新
  // - rename はライブラリの meta.json だけを書き換えるので patch は空
  // `Parameters<typeof f>[1]` は「関数 f の 2 番目の引数の型」を取り出す組み込み型。
  // 例外（存在しないライブラリ、不正な名前など）は呼び出し元へそのまま投げる。
  applyAction(action: LiveMemoryAction): LiveMemoryState {
    if (this.closed || this.closing)
      throw new Error(liveMessage('memoryUI.closed'));
    if (
      this.locked &&
      ['select', 'create', 'set_model'].includes(action.action)
    ) {
      throw new Error(liveMessage('memoryUI.locked'));
    }
    this.error = undefined;
    let patch: Parameters<typeof persistMemoryPreferences>[1] = {};
    switch (action.action) {
      case 'set_enabled':
        if (action.enabled) this.ensureSelected();
        patch = { enabled: action.enabled, defaultId: this.config.defaultId };
        break;
      case 'set_visual_enabled':
        patch = { visualEnabled: action.enabled };
        break;
      case 'select':
        this.store.getLibrary(action.libraryId);
        patch = { defaultId: action.libraryId };
        break;
      case 'create': {
        const library = this.store.createLibrary(action.name);
        patch = { defaultId: library.id };
        break;
      }
      case 'rename':
        this.store.renameLibrary(action.libraryId, action.name);
        break;
      case 'set_model':
        patch = { model: action.model };
        break;
      default:
        throw new Error(liveMessage('memoryUI.unsupported'));
    }
    if (Object.keys(patch).length)
      this.config = persistMemoryPreferences(this.options.dataDir, patch);
    this.refreshLibraries();
    this.options.onChange?.();
    return this.state();
  }

  // 【補足】通話開始時に MemorySession を作って返す（orchestrator/live-session.ts から呼ばれる）。
  // 記憶が無効・終了処理中・失敗時は undefined（通話は記憶なしで続行できる）。手順:
  // 1. 既に閉じたセッションを片付け、同じ sessionId のセッションがまだ接続中なら拒否（二重記録防止）
  // 2. 選択中ライブラリが存在することを保証（消えていれば default にフォールバック）
  // 3. ライブラリ用の埋め込み裏処理キューを用意（無ければ作る）
  // 4. 埋め込みが使えるなら予熱し、ベクトル未作成の既存セグメント（最大 4096 件）をキューに入れる
  // 5. MemorySession を生成（コンストラクタ内で preload を行い、プロンプト予算 maxPromptChars を超えると RangeError）
  // captureVision は視覚観察用に最新の画面/カメラ画像を取得するコールバック。
  attach(options: {
    sessionId: string;
    visualSource: LiveVisualSource;
    captureVision: () => Promise<MemoryVisualFrame | undefined>;
    maxPromptChars?: number;
  }): MemorySession | undefined {
    if (!this.config.enabled || this.closed || this.closing) return undefined;
    try {
      for (const pending of this.attachments) {
        if (pending.closed) this.finish(pending);
        if (
          pending.sessionId === options.sessionId &&
          this.attachments.has(pending)
        )
          throw new Error('Previous memory attachment has not finished.');
      }
      this.ensureSelected();
      const libraryId = this.config.defaultId;
      let backfiller = this.backfillers.get(libraryId);
      if (!backfiller) {
        backfiller = new EmbeddingBackfiller(
          this.embedder,
          (id, vector, model) => {
            if (!this.closed)
              this.store.writeVector(libraryId, 'dialogue', id, vector, model);
          },
          this.options.log,
        );
        this.backfillers.set(libraryId, backfiller);
      }
      if (this.embedder.available) {
        void this.embedder.warmUp();
        for (const segment of this.store.missingVectorSegments(
          libraryId,
          this.embedder.model,
          4096,
        )) {
          backfiller.enqueue(segment.id, segment.body);
        }
      }
      const session = new MemorySession({
        store: this.store,
        libraryId,
        sessionId: options.sessionId,
        config: structuredClone(this.config),
        maxPromptChars: options.maxPromptChars,
        connection: this.options.connection,
        embedder: this.embedder,
        log: this.options.log,
        fetch: this.options.fetch,
        visualSource: options.visualSource,
        captureVision: options.captureVision,
        enqueueEmbedding: (id, body) => {
          backfiller.enqueue(id, body);
        },
      });
      this.attachments.add(session);
      this.refreshLibraries();
      return session;
    } catch (error) {
      this.reportFailure(error);
      return undefined;
    }
  }

  // 【補足】通話終了時に呼ばれる（live-session.ts の detachMemory()）。セッションを閉じ（未保存のターン・
  // セグメントを DB に書き出し）、成功したら記憶統合キューに投入する（結果は待たない＝fire-and-forget）。
  // close() が失敗した場合は attachments に残し、後の attach()/close() で再試行される。
  finish(session: MemorySession): void {
    if (this.finished.has(session)) return;
    try {
      session.close();
    } catch (error) {
      this.reportFailure(error);
      return;
    }
    this.finished.add(session);
    this.attachments.delete(session);
    if (!this.closed) void this.consolidation.submit(session);
  }

  // 【補足】daemon 終了時の後始末。同時に何度呼ばれても同じ Promise を返す。失敗した場合は closePromise を
  // 消すので、呼び出し側は close() を再度呼んで再試行できる。
  close(): Promise<void> {
    this.closePromise ??= this.closeResources().catch((error: unknown) => {
      this.closePromise = undefined;
      throw error;
    });
    return this.closePromise;
  }

  // 【補足】終了処理の本体:
  // 1. 接続中セッションをすべて finish（DB へ書き出し + 統合キュー投入）
  // 2. 初回だけ埋め込みの裏処理とクライアントを停止
  // 3. 書き出しに失敗したセッションが残っていれば、統合キューを中断して例外（再試行を促す）
  // 4. 統合キューの完了を updater.shutdownWaitSec（既定 2 秒）だけ待ち、終わらなければ諦めて中断
  // 5. 全 DB 接続を閉じる
  private async closeResources(): Promise<void> {
    this.closing = true;
    for (const session of this.attachments) this.finish(session);
    if (!this.closed) {
      this.closed = true;
      for (const backfiller of this.backfillers.values()) backfiller.close();
      this.embedder.close();
    }
    if (this.attachments.size) {
      if (!this.consolidationClosed) {
        this.consolidation.close();
        this.consolidationClosed = true;
      }
      throw new Error('Memory session persistence failed; retry shutdown.');
    }
    if (!this.consolidationClosed) {
      const complete = await this.consolidation.drain(
        this.config.updater.shutdownWaitSec * 1000,
      );
      this.consolidation.close();
      this.consolidationClosed = true;
      if (!complete) this.options.log?.('memory.updater.shutdown_abandoned');
    }
    this.store.close();
  }

  // 【補足】設定上の選択ライブラリが存在しない（削除された等）場合、default ライブラリを作成/選択して
  // 「フォールバックした」旨のエラーを UI に出す。
  private ensureSelected(): void {
    if (!this.store.exists(this.config.defaultId)) {
      const fallback = this.store.ensureDefault();
      if (this.config.defaultId !== fallback.id)
        this.error = liveMessage('memoryUI.fallback');
      this.config.defaultId = fallback.id;
    }
  }

  private refreshLibraries(): void {
    this.libraries = this.store
      .listLibraries()
      .map(({ id, name }) => ({ id, name }));
  }

  // 【補足】例外を UI 用のエラーメッセージに変換して通知する。プロンプト予算超過（session.ts が投げる
  // 'prompt budget' を含む RangeError）だけは専用メッセージ、それ以外は一律「ストレージエラー」。
  // ログには例外名だけを残す（メッセージに記憶内容やパスが含まれうるため）。
  private reportFailure(error: unknown): void {
    this.error =
      error instanceof RangeError && error.message.includes('prompt budget')
        ? liveMessage('memoryUI.budget')
        : liveMessage('memoryUI.storage');
    this.options.log?.('memory.storage.failed', {
      kind: error instanceof Error ? error.name : 'unknown',
    });
    this.options.onChange?.();
  }
}
