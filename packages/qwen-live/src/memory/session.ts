/**
 * @license
 * Copyright 2026 Alibaba Group Holding Limited
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 * Adapted to TypeScript from qwen-omni-realtime-agent; modified for Qwen Live.
 */

import type { DatabaseSync } from 'node:sqlite';
import type { MemoryConfig, MemoryConnection, MemoryLogger } from './config.js';
import type { EmbeddingClient } from './embed.js';
import { loadPreload } from './preload.js';
import {
  DialogueRecorder,
  type DialogueSegment,
  type DialogueTurn,
  type RecordResult,
} from './recorder.js';
import {
  renderEnvResults,
  renderMemoryBlock,
  renderRetrievedBlock,
  renderRetrievedSection,
  renderSegmentBody,
  renderSegmentIndexText,
} from './render.js';
import { searchDialogue, searchEnv } from './retrieval.js';
import {
  ObserverClient,
  recordObservation,
  type MemoryVisualFrame,
  type MemoryVisualSource,
} from './observer.js';
import type { MemoryStore } from './store.js';
import { indexText } from './tokenize.js';
import {
  UpdaterClient,
  consolidateSnapshot,
  type ConsolidationSnapshot,
  type ConsolidationStatus,
} from './updater.js';
import {
  applyOperations,
  parseEntries,
  renderEntries,
  type WmApplyResult,
} from './wm.js';

// 【補足】このファイルの役割: 1 回の通話（Live セッション）における記憶機能の実体 MemorySession。
// MemoryService.attach()（service.ts）で生成され、orchestrator/live-session.ts から次のように使われる:
// - promptBlocks(): システムプロンプトに入れる記憶ブロック（<user_profile>/<recent>/<retrieved>/<personalized_user_memories>）
// - recordUser()/recordAssistant(): 会話の記録（dialogue.ts の MemoryDialogueCollector 経由）
// - applyOmnibio(): モデルが omnibio ツールでワーキングメモリ（WM）を更新したとき
// - retrieve(): モデルが omniretrieve ツールで過去記憶を検索したとき
// - feedImage()/startObserver(): 視覚観察（定期的に画面/カメラを LLM で記述して保存）
// - close() → consolidationSnapshot(): 通話終了時に記録を書き出し、updater.ts の統合処理へ WM を渡す
// 用語: WM（Working Memory）= 通話中にモデル自身が書き換える番号付きメモ。プロンプトの
// <personalized_user_memories> として毎回見え、通話後に LTM/STM へ統合される材料になる。

// 【補足】記憶ツール（omniretrieve/omnibio）の実行結果。receipt はモデルに返す短い英語の結果文。
// changed はプロンプト（記憶ブロック）の再送が必要かの判断材料、count は検索ヒット件数。
export interface MemoryToolResult {
  receipt: string;
  changed?: boolean;
  count?: number;
}

// 【補足】omnibio ツールの結果をモデル向けの 1 文にする。詳細（何件スキップしたか等）はあえて返さない【推測: モデルが内部事情に言及しないように】。
export function renderWmReceipt(result: WmApplyResult): string {
  return result.succeeded
    ? 'Successfully updated memory.'
    : 'Failed to update memory.';
}

// 【補足】生成オプション。updater / observer はテストでモックを差し込むためのもので、省略時は内部で生成する。
// enqueueEmbedding は新しいセグメントのベクトル化を依頼するコールバック（service.ts の EmbeddingBackfiller へ）。
// maxPromptChars は記憶ブロックの最大文字数（既定 80,000）。live-session.ts が「Realtime の指示（instructions）全体の文字数上限 − 基本指示 − MEMORY_SYSTEM_PROMPT − 余裕 1000 文字」で計算して渡す。
export interface MemorySessionOptions {
  store: MemoryStore;
  libraryId: string;
  sessionId: string;
  sessionName?: string;
  config: MemoryConfig;
  connection: MemoryConnection;
  embedder?: EmbeddingClient;
  log?: MemoryLogger;
  fetch?: typeof fetch;
  captureVision?: () => Promise<MemoryVisualFrame | undefined>;
  visualSource?: MemoryVisualSource;
  updater?: UpdaterClient;
  observer?: ObserverClient;
  enqueueEmbedding?: (segmentId: number, body: string) => void;
  maxPromptChars?: number;
}

// 【補足】主な状態:
// - wm / wmSeq: 現在のワーキングメモリと版番号（wm_snapshots テーブルに版ごとに保存）
// - userProfile / recent: 開始時に preload した LTM・STM の描画済みテキスト（通話中は変わらない）
// - retrieved: 直近の検索結果（次の検索で丸ごと置き換わる）
// - retrievalTail: 検索を 1 本ずつ直列に実行するための Promise チェーンの末尾
// - pendingPersistence: DB 書き込み待ちの記録（書き込み失敗時に次回再試行するためのキュー）
// - observer*: 視覚観察のタイマー・世代番号・中断用 AbortController・最新フレーム
export class MemorySession {
  readonly libraryId: string;
  readonly sessionId: string;
  readonly recorder: DialogueRecorder;
  private readonly database: DatabaseSync;
  private readonly log: MemoryLogger;
  private readonly updater: UpdaterClient;
  private readonly observer: ObserverClient;
  private readonly maxPromptChars: number;
  private wm: string[];
  private wmSeq: number;
  private userProfile = '';
  private recent = '';
  private retrieved = '';
  private retrievalTail: Promise<void> = Promise.resolve();
  private isClosed = false;
  private flushed = false;
  private readonly pendingPersistence: RecordResult[] = [];
  private observerStarted = false;
  private observerEnabled: boolean;
  private visualSource: MemoryVisualSource;
  private observerGeneration = 0;
  private observerController?: AbortController;
  private observerTimer?: ReturnType<typeof setTimeout>;
  private latestFrame?: MemoryVisualFrame & { capturedAt: number };

  // 【補足】コンストラクタで行うこと:
  // 1. プロンプト予算の検証、DB 接続の取得、updater/observer クライアントの用意
  // 2. 同じ sessionId で再接続した場合に備え、ターン番号を DB の続きから始める
  // 3. 前回の WM スナップショットがあれば復元
  // 4. library_sessions にセッションを登録（既存なら last_seen_at を更新）
  // 5. preload で LTM/STM を読み込む（失敗しても記憶なしで続行）
  // 6. 復元した記憶ブロックが予算を超えたら RangeError（service.ts が「予算超過」エラーとして UI に表示）
  constructor(private readonly options: MemorySessionOptions) {
    this.maxPromptChars = options.maxPromptChars ?? 80_000;
    if (!Number.isSafeInteger(this.maxPromptChars) || this.maxPromptChars < 0) {
      throw new RangeError(
        'Memory prompt budget must be a non-negative integer.',
      );
    }
    this.libraryId = options.libraryId;
    this.sessionId = options.sessionId;
    this.log = options.log ?? (() => {});
    this.database = options.store.database(options.libraryId);
    this.visualSource = options.visualSource ?? 'screen';
    this.observerEnabled = options.config.observer.enabled;
    this.updater =
      options.updater ??
      new UpdaterClient({
        config: options.config.updater,
        connection: options.connection,
        log: this.log,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      });
    this.observer =
      options.observer ??
      new ObserverClient({
        config: options.config.observer,
        connection: options.connection,
        log: this.log,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      });
    const row = this.database
      .prepare(
        'SELECT COALESCE(MAX(turn_idx), -1) + 1 AS next FROM turns WHERE session_id = ?',
      )
      .get(this.sessionId);
    this.recorder = new DialogueRecorder(
      options.config.segment,
      Number(row?.['next'] ?? 0),
    );
    const snapshot = this.database
      .prepare(
        'SELECT seq, wm_json FROM wm_snapshots WHERE session_id = ? ORDER BY seq DESC LIMIT 1',
      )
      .get(this.sessionId);
    this.wm = parseEntries(snapshot?.['wm_json']);
    this.wmSeq = Number(snapshot?.['seq'] ?? 0);
    const now = new Date().toISOString();
    this.database
      .prepare(
        'INSERT INTO library_sessions(session_id, session_name, first_seen_at, last_seen_at, n_turns, n_segments, active) VALUES(?, ?, ?, ?, 0, 0, 1) ON CONFLICT(session_id) DO UPDATE SET last_seen_at = excluded.last_seen_at, session_name = COALESCE(excluded.session_name, session_name)',
      )
      .run(this.sessionId, options.sessionName ?? null, now, now);
    try {
      const preload = loadPreload(
        this.database,
        this.sessionId,
        options.config.preload,
        undefined,
        this.log,
      );
      this.userProfile = preload.userProfile;
      this.recent = preload.recent;
    } catch (error) {
      this.failure('memory.preload.failed', error);
    }
    if (this.promptBlocks().length > this.maxPromptChars) {
      throw new RangeError(
        'Restored memory exceeds the available prompt budget.',
      );
    }
  }

  get closed(): boolean {
    return this.isClosed;
  }
  get wmEntries(): string[] {
    return [...this.wm];
  }

  // 【補足】ユーザー/アシスタントの発話を記録する。recorder.ts でターン・セグメントを組み立て、確定分を DB へ。
  // 例外は投げずログだけ残す（記録の失敗で通話を止めないため）。
  recordUser(text: unknown, options: { moment?: Date } = {}): void {
    if (this.isClosed) return;
    try {
      this.persist(this.recorder.onUserText(text, options.moment));
    } catch (error) {
      this.failure('memory.record.failed', error);
    }
  }

  recordAssistant(
    text: unknown,
    options: { source?: string; interrupted?: boolean; moment?: Date } = {},
  ): void {
    if (this.isClosed) return;
    try {
      this.persist(this.recorder.onAssistantText(text, options));
    } catch (error) {
      this.failure('memory.record.failed', error);
    }
  }

  // 【補足】omnibio ツール呼び出し（live-session.ts から）を WM に適用する。手順:
  // 1. 閉じたセッションなら何もせず失敗結果を返す（applyOperations に undefined を渡して「不正」扱いの結果を得る）
  // 2. wm.ts の applyOperations() で add/update/delete を適用した新しい配列を作る（元の this.wm は未変更）
  // 3. 変更後の記憶ブロックがプロンプト予算を超えるなら、全操作をスキップ扱いにして失敗を返す
  // 4. wm_snapshots に新しい版を INSERT。失敗したら同様に失敗を返す
  // 5. 保存できたら this.wm と版番号を更新
  // 「DB 保存に成功してからメモリ上の状態を更新する」順序なので、保存失敗時に DB とメモリが食い違わない。
  applyOmnibio(operations: unknown): WmApplyResult {
    if (this.isClosed) {
      const { result } = applyOperations(
        this.wm,
        undefined,
        this.options.config.wm,
      );
      result.reasons = ['session is closed'];
      return result;
    }
    const { entries, result } = applyOperations(
      this.wm,
      operations,
      this.options.config.wm,
      this.log,
    );
    if (!result.changed) return result;
    if (
      this.renderPrompt(entries, this.retrieved).length > this.maxPromptChars
    ) {
      this.log('memory.wm.prompt_budget', { limit: this.maxPromptChars });
      return {
        ...result,
        added: 0,
        updated: 0,
        deleted: 0,
        skipped:
          result.skipped + result.added + result.updated + result.deleted,
        nAfter: this.wm.length,
        changed: false,
        succeeded: false,
        reasons: [
          ...result.reasons,
          'working memory exceeds the prompt budget',
        ],
      };
    }
    const nextSeq = this.wmSeq + 1;
    try {
      this.database
        .prepare(
          'INSERT INTO wm_snapshots(session_id, seq, wm_json, ops_json, applied_json, created_at) VALUES(?, ?, ?, ?, ?, ?)',
        )
        .run(
          this.sessionId,
          nextSeq,
          JSON.stringify(entries),
          JSON.stringify(operations),
          JSON.stringify(result),
          new Date().toISOString(),
        );
    } catch (error) {
      this.failure('memory.wm.snapshot_failed', error);
      return {
        ...result,
        added: 0,
        updated: 0,
        deleted: 0,
        skipped:
          result.skipped + result.added + result.updated + result.deleted,
        nAfter: this.wm.length,
        changed: false,
        succeeded: false,
        reasons: [...result.reasons, 'working memory could not be saved'],
      };
    }
    this.wm = entries;
    this.wmSeq = nextSeq;
    return result;
  }

  // 【補足】omniretrieve ツール呼び出しを受ける。検索は非同期（埋め込み API を待つ）なので、同時に複数来ても
  // 前の検索が終わってから次を実行するよう Promise チェーンで直列化する。
  // retrievalTail には「成功・失敗どちらでも undefined で解決する」Promise を入れ、1 回の失敗で後続が止まらないようにしている。
  // （then の第 2 引数は reject 時のハンドラ。Java の CompletableFuture.handle() に近い）
  retrieve(options: {
    query: unknown;
    source?: unknown;
    timeRange?: unknown;
  }): Promise<MemoryToolResult> {
    const pending = this.retrievalTail.then(() =>
      this.performRetrieve(options),
    );
    this.retrievalTail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  // 【補足】検索の本体。
  // 1. query が空、source が 'dialogue'/'env' 以外なら失敗
  // 2. 保存済みベクトルを読み、retrieval.ts の searchDialogue()（直近ターンも含む）か searchEnv() を実行
  // 3. 結果を描画し retrievedMaxChars に収める（env は行単位で末尾から削る）
  // 4. 検索中に通話が閉じられた、または記憶ブロックが予算を超える場合は失敗（retrieved は更新しない）
  // 5. retrieved を置き換え、「N 件一致」の receipt を返す。changed は描画結果が前回と違うか
  // 失敗時の receipt は一律 'Failed to search memory.'（詳細はログのみ）。
  private async performRetrieve(options: {
    query: unknown;
    source?: unknown;
    timeRange?: unknown;
  }): Promise<MemoryToolResult> {
    if (
      this.isClosed ||
      typeof options.query !== 'string' ||
      !options.query.trim()
    )
      return { receipt: 'Failed to search memory.' };
    const source = options.source ?? 'dialogue';
    if (source !== 'dialogue' && source !== 'env')
      return { receipt: 'Failed to search memory.' };
    const before = this.retrieved;
    try {
      const args = {
        database: this.database,
        query: options.query,
        timeRange: options.timeRange,
        config: this.options.config.retrieve,
        ...(this.options.embedder ? { embedder: this.options.embedder } : {}),
        vectors: this.options.store.vectorRows(
          this.libraryId,
          source,
          this.options.config.retrieve.model,
        ),
        log: this.log,
      };
      let rendered: string;
      let count: number;
      if (source === 'dialogue') {
        const result = await searchDialogue({
          ...args,
          tailTurns: this.recorder.tailTurns,
        });
        count = result.segments.length;
        rendered = renderRetrievedBlock(
          result.segments,
          this.options.config.retrieve.retrievedMaxChars,
        );
      } else {
        const result = await searchEnv(args);
        count = result.segments.length;
        const lines = renderRetrievedSection(
          renderEnvResults(result.segments),
          'env',
        ).split('\n');
        while (
          lines.length &&
          [...lines.join('\n')].length >
            this.options.config.retrieve.retrievedMaxChars
        )
          lines.pop();
        rendered = lines.join('\n');
      }
      if (this.isClosed) return { receipt: 'Failed to search memory.' };
      if (this.renderPrompt(this.wm, rendered).length > this.maxPromptChars) {
        this.log('memory.retrieve.prompt_budget', {
          limit: this.maxPromptChars,
        });
        return { receipt: 'Failed to search memory.' };
      }
      this.retrieved = rendered;
      this.log('memory.retrieve.completed', {
        source,
        count,
        chars: rendered.length,
      });
      return {
        receipt: `Successfully searched past ${source === 'env' ? 'visual observations' : 'conversations'}. ${count} matched.`,
        count,
        changed: before !== rendered,
      };
    } catch (error) {
      this.failure('memory.retrieve.failed', error);
      return { receipt: 'Failed to search memory.' };
    }
  }

  // 【補足】現在の記憶ブロック。live-session.ts が MEMORY_SYSTEM_PROMPT の後ろに連結してシステムプロンプトにする。
  promptBlocks(): string {
    return this.renderPrompt(this.wm, this.retrieved);
  }

  // 【補足】WM と検索結果を差し替えて記憶ブロックを描画する。applyOmnibio/performRetrieve が
  // 「適用したらどれだけの長さになるか」を確定前に試算するためにも使う。
  private renderPrompt(entries: readonly string[], retrieved: string): string {
    return renderMemoryBlock({
      userProfile: this.userProfile,
      recent: this.recent,
      retrieved,
      personalizedUserMemories: renderEntries(entries),
    });
  }

  // 【補足】Realtime に送った画像フレームを「最新フレーム」として覚えておく（live-session.ts から毎フレーム呼ばれる）。
  // ここでは LLM を呼ばず、observeNext() が定期的にこれ（または captureVision の結果）を使う。
  feedImage(image: string, source: MemoryVisualSource): void {
    if (
      this.isClosed ||
      !this.observerEnabled ||
      source !== this.visualSource ||
      !image
    )
      return;
    this.latestFrame = { image, source, capturedAt: Date.now() };
  }

  // 【補足】画面 ↔ カメラの切り替えや視覚記憶の有効/無効切り替え時は、進行中の観察を止めて（世代番号を進める）
  // 直ちに次の観察を予約し直す。
  setVisualSource(source: MemoryVisualSource): void {
    if (source === this.visualSource) return;
    this.stopObserver();
    this.visualSource = source;
    this.scheduleObserver(0);
  }

  setObserverEnabled(enabled: boolean): void {
    if (enabled === this.observerEnabled) return;
    this.observerEnabled = enabled;
    this.stopObserver();
    this.scheduleObserver(0);
  }

  // 【補足】通話が実際に始まったとき（live-session.ts）に呼ばれ、観察ループを開始する（2 回目以降は無視）。
  startObserver(): void {
    if (this.observerStarted || this.isClosed) return;
    this.observerStarted = true;
    this.scheduleObserver(0);
  }

  // 【補足】delayMs 後に observeNext() を 1 回実行するタイマーを仕掛ける。setInterval ではなく
  // 「1 回終わったら次を予約」する方式なので、LLM 呼び出しが長引いても観察が重ならない。
  // 開始前・無効・クライアント利用不可・間隔 0 以下・既に予約済みなら何もしない。
  // 予約時点の世代番号を渡し、実行時に世代が変わっていれば（停止・切り替え済み）何もしない。
  private scheduleObserver(delayMs: number): void {
    if (
      this.isClosed ||
      !this.observerStarted ||
      !this.observerEnabled ||
      !this.observer.available ||
      this.options.config.observer.intervalSec <= 0 ||
      this.observerTimer !== undefined
    )
      return;
    const generation = this.observerGeneration;
    this.observerTimer = setTimeout(() => {
      this.observerTimer = undefined;
      void this.observeNext(generation);
    }, delayMs);
    this.observerTimer.unref?.();
  }

  // 【補足】観察 1 回分。
  // 1. current(): セッションが生きていて、有効で、世代が変わっていないか（await のたびに再確認する）
  // 2. captureVision があれば最新画像を取り直す。画像が得られない間は 2 秒（または間隔の短い方）で再試行
  // 3. 画像が得られたら次回は通常間隔（intervalSec）。maxFrameAgeSec より古い画像は使わない
  // 4. ObserverClient で観察文を得て、recordObservation() で DB に保存
  // 5. 埋め込みが使えるならベクトル化して保存（env の検索でベクトル検索を使えるように）
  // 6. finally で、まだ有効なら次回を予約する（失敗してもループは続く）
  private async observeNext(generation: number): Promise<void> {
    const current = () =>
      !this.isClosed &&
      this.observerEnabled &&
      generation === this.observerGeneration;
    if (!current()) return;
    const controller = new AbortController();
    this.observerController = controller;
    let frame = this.latestFrame;
    let interval = Math.min(
      2000,
      this.options.config.observer.intervalSec * 1000,
    );
    try {
      if (this.options.captureVision) {
        const captured = await this.options.captureVision();
        if (!current()) return;
        if (captured && captured.source === this.visualSource) {
          frame = { ...captured, capturedAt: Date.now() };
          this.latestFrame = frame;
        }
      }
      if (!frame || frame.source !== this.visualSource || !current()) return;
      interval = this.options.config.observer.intervalSec * 1000;
      const ageMs = Date.now() - frame.capturedAt;
      if (
        this.options.config.observer.maxFrameAgeSec > 0 &&
        ageMs > this.options.config.observer.maxFrameAgeSec * 1000
      ) {
        this.log('memory.observer.stale_frame', { ageMs });
        return;
      }
      const content = await this.observer.observe(frame, controller.signal);
      if (!content || !current()) return;
      const id = recordObservation(
        this.database,
        content,
        this.sessionId,
        new Date(frame.capturedAt),
        this.log,
      );
      if (id !== undefined && this.options.embedder?.available) {
        const vectors = await this.options.embedder.embedDocuments([content]);
        if (!current()) return;
        const vector = vectors[0];
        if (vector)
          this.options.store.writeVector(
            this.libraryId,
            'env',
            id,
            vector,
            this.options.config.retrieve.model,
          );
      }
    } catch (error) {
      this.failure('memory.observer.failed', error);
    } finally {
      if (this.observerController === controller)
        this.observerController = undefined;
      if (current()) this.scheduleObserver(interval);
    }
  }

  // 【補足】観察を止める。世代番号を進めて実行中の observeNext() を無効化し、タイマー解除・LLM 呼び出し中断・
  // 古いフレームの破棄を行う。
  private stopObserver(): void {
    this.observerGeneration++;
    this.latestFrame = undefined;
    if (this.observerTimer !== undefined) clearTimeout(this.observerTimer);
    this.observerTimer = undefined;
    this.observerController?.abort();
    this.observerController = undefined;
  }

  // 【補足】未確定ターンを確定し、残りの tail を 'session_end' セグメントとして切り出して DB に書く。
  flush(): void {
    if (this.flushed) return;
    const final = this.recorder.flush();
    if (final.turn || final.segment) this.pendingPersistence.push(final);
    const tail = this.recorder.cutTail();
    if (tail) this.pendingPersistence.push({ segment: tail });
    this.persist({});
  }

  // 【補足】通話終了（service.ts の finish()）。以後の記録・検索を止め、観察を停止し、flush する。
  // flush が失敗したら例外を投げ、flushed=false のままにして再度 close() で再試行できるようにする
  // （pendingPersistence に残った記録が次回書き込まれる）。
  close(): void {
    if (this.flushed) return;
    this.isClosed = true;
    this.stopObserver();
    try {
      this.flush();
    } catch (error) {
      this.failure('memory.flush.failed', error);
      throw error;
    }
    this.flushed = true;
  }

  // 【補足】記憶統合（updater.ts）に必要な情報をまとめたスナップショット。統合はキューで後から非同期に走るため、
  // WM はコピーして渡す（以後の変更の影響を受けないように）。
  consolidationSnapshot(): ConsolidationSnapshot {
    return {
      libraryId: this.libraryId,
      sessionId: this.sessionId,
      wmSeq: this.wmSeq,
      wmEntries: [...this.wm],
      database: this.database,
      config: this.options.config,
      client: this.updater,
      log: this.log,
    };
  }

  consolidate(): Promise<ConsolidationStatus> {
    return consolidateSnapshot(this.consolidationSnapshot());
  }

  // 【補足】記録結果を DB に書き込む。いったん pendingPersistence キューに積んでから先頭から順に処理し、
  // 書けた部分（segment / turn）から delete していく。途中で例外が出ると残りはキューに残り、次回の persist() で
  // 同じ順序のまま再試行される（記録が抜けたり順序が入れ替わったりしない）。
  // segment を turn より先に書くのは、segment が「今回確定したターンより前のターン」で構成されるため。
  private persist(result: RecordResult): void {
    if (result.turn || result.segment) this.pendingPersistence.push(result);
    while (this.pendingPersistence.length) {
      const next = this.pendingPersistence[0]!;
      if (next.segment) {
        this.writeSegment(next.segment);
        delete next.segment;
      }
      if (next.turn) {
        this.writeTurn(next.turn);
        delete next.turn;
      }
      this.pendingPersistence.shift();
    }
    this.refreshCounters();
  }

  // 【補足】turns テーブルに 1 ターンを UPSERT（同じ session_id + turn_idx があれば上書き）する。
  // 応答が無いターンは応答時刻にユーザー発話の時刻を入れる（NOT NULL 制約のため）。
  private writeTurn(turn: DialogueTurn): void {
    this.database
      .prepare(
        'INSERT INTO turns(session_id, turn_idx, user_text, user_ts, user_epoch, asst_text, asst_ts, asst_epoch, interrupted) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session_id, turn_idx) DO UPDATE SET user_text = excluded.user_text, user_ts = excluded.user_ts, user_epoch = excluded.user_epoch, asst_text = excluded.asst_text, asst_ts = excluded.asst_ts, asst_epoch = excluded.asst_epoch, interrupted = excluded.interrupted',
      )
      .run(
        this.sessionId,
        turn.turnIdx,
        turn.userText,
        turn.userTs,
        turn.userEpoch,
        turn.asstText,
        turn.asstTs || turn.userTs,
        turn.asstEpoch || turn.userEpoch,
        turn.interrupted ? 1 : 0,
      );
  }

  // 【補足】セグメントを保存する。1 トランザクション（BEGIN IMMEDIATE = 開始時点で書き込みロックを取る）で:
  // 1. dialogue_segments に UPSERT（キーは session_id + 先頭ターン番号）
  // 2. その ID を取得し、全文検索インデックス dialogue_fts を入れ直す（発話本文だけを分かち書きして索引）
  // 3. 含まれる turns 行に seg_id を設定
  // コミット後、ベクトル化を裏処理キューに依頼する（失敗してもログのみ。次回 attach 時に再度拾われる）。
  private writeSegment(segment: DialogueSegment): void {
    const first = segment.turns[0];
    const last = segment.turns[segment.turns.length - 1];
    if (!first || !last) return;
    const body = renderSegmentBody(segment.turns);
    this.database.exec('BEGIN IMMEDIATE');
    let id: number;
    try {
      this.database
        .prepare(
          'INSERT INTO dialogue_segments(session_id, turn_from, turn_to, n_turns, start_ts, end_ts, start_epoch, end_epoch, body, cut_reason, n_chars) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session_id, turn_from) DO UPDATE SET turn_to = excluded.turn_to, n_turns = excluded.n_turns, end_ts = excluded.end_ts, end_epoch = excluded.end_epoch, body = excluded.body, cut_reason = excluded.cut_reason, n_chars = excluded.n_chars',
        )
        .run(
          this.sessionId,
          first.turnIdx,
          last.turnIdx,
          segment.turns.length,
          first.userTs,
          last.asstTs || last.userTs,
          first.userEpoch,
          last.asstEpoch || last.userEpoch,
          body,
          segment.cutReason,
          [...body].length,
        );
      const row = this.database
        .prepare(
          'SELECT id FROM dialogue_segments WHERE session_id = ? AND turn_from = ?',
        )
        .get(this.sessionId, first.turnIdx);
      if (!row) throw new Error('Memory segment missing');
      id = Number(row['id']);
      this.database
        .prepare('DELETE FROM dialogue_fts WHERE seg_id = ?')
        .run(id);
      this.database
        .prepare('INSERT INTO dialogue_fts(index_text, seg_id) VALUES(?, ?)')
        .run(indexText(renderSegmentIndexText(segment.turns)), id);
      this.database
        .prepare(
          'UPDATE turns SET seg_id = ? WHERE session_id = ? AND turn_idx BETWEEN ? AND ?',
        )
        .run(id, this.sessionId, first.turnIdx, last.turnIdx);
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
    try {
      this.options.enqueueEmbedding?.(id, body);
    } catch (error) {
      this.failure('memory.embed.enqueue_failed', error);
    }
  }

  // 【補足】library_sessions のターン数・セグメント数・最終確認時刻を更新する（ライブラリ一覧の統計用）。
  private refreshCounters(): void {
    this.database
      .prepare(
        'UPDATE library_sessions SET n_turns = (SELECT COUNT(*) FROM turns WHERE session_id = ?), n_segments = (SELECT COUNT(*) FROM dialogue_segments WHERE session_id = ?), last_seen_at = ? WHERE session_id = ?',
      )
      .run(
        this.sessionId,
        this.sessionId,
        new Date().toISOString(),
        this.sessionId,
      );
  }

  // 【補足】失敗のログ。記憶内容の漏洩を避けるため、例外名だけを記録する。
  private failure(event: string, error: unknown): void {
    this.log(event, { kind: error instanceof Error ? error.name : 'unknown' });
  }
}
