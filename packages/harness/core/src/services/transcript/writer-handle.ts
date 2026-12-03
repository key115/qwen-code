/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: transcript（会話ログ JSONL）書き込み器の「利用者ごとの貸出券」。
// TranscriptStore（./store.ts）は同じセッション・同じファイルに対する書き込み状態
// （ManagedSessionWriterState、実体は session-writer.ts の SessionWriter）を 1 つだけ持ち、
// 複数の利用者（メインのエージェントループ、サブエージェント、fork 等）で共有させる。
// store.acquireSessionWriter() が参照カウントを +1 してこのハンドルを返し、利用者は
// 使い終わったら close() で返却する。最後のハンドルが返却されると実際の writer が閉じる。
// 各メソッドは assertActive() で「返却済みハンドルの使い回し」を検出してから、
// 共有 writer に処理を委譲（delegate）するだけの薄いラッパー。
import type {
  ContentReplacementEntry,
  FileHistorySnapshotEntry,
  RuntimeConfigEntry,
  TranscriptWorktreeSession,
} from '../../protocol/transcript/entry.js';
import type { Message } from '../../protocol/transcript/message.js';
import type { ManagedSessionWriterState, TranscriptStore } from './store.js';
import type {
  RecordActiveLeafOptions,
  RelocateSessionTranscriptOptions,
  SessionWriterForkSnapshot,
} from './session-writer.js';

/**
 * Minimal sidechain surface consumed by subagent and fork runs.
 *
 * Declared as a projection of {@link TranscriptWriterHandle} so the two cannot
 * drift, and so wrappers that degrade persistence can stand in for a handle.
 *
 * 日本語
 * サブエージェント実行や fork 実行が使う、サイドチェーン（sidechain = 本線とは別枝の会話記録）
 * 書き込み用の最小インターフェース。
 *
 * {@link TranscriptWriterHandle} から必要なメソッドだけを射影（projection）した型として
 * 宣言しているので、両者の定義がずれることがない。また、永続化に失敗しても処理を
 * 続けられるよう劣化させたラッパーを、ハンドルの代わりに渡すこともできる。
 * 【補足】`Pick<T, 'a' | 'b'>` は TypeScript の組み込み型で、型 T から指定キーだけを
 * 抜き出した新しい型を作る（Java で言えば必要メソッドだけのインターフェースを自動生成する感覚）。
 * 実装例は services/subagent-transcript.ts、利用側は agents/run-agent.ts・run-subagent.ts・
 * core/forkedAgent.ts。
 */
export type SidechainTranscriptRecorder = Pick<
  TranscriptWriterHandle,
  'recordSidechainMessages' | 'close'
>;

/** A caller-owned lease over one shared session writer state. （共有されたセッション writer 状態 1 つに対する、呼び出し側が所有する貸出券（lease）） */
export class TranscriptWriterHandle {
  // 【補足】このハンドル自身がまだ使用可能か。close() / invalidate() で false になり、
  // 以降の呼び出しは assertActive() が例外にする（共有 writer 自体の状態とは別物）。
  private active = true;

  // 【補足】TypeScript の「パラメータプロパティ」: コンストラクタ引数に private readonly を
  // 付けると、同名フィールドの宣言と代入を自動で行う（Java のフィールド + this.x = x の省略形）。
  // store.ts の acquireSessionWriter() / acquireExistingSessionWriter() からのみ生成される。
  constructor(
    private readonly store: TranscriptStore,
    private readonly state: ManagedSessionWriterState,
  ) {}

  get sessionId(): string {
    return this.state.writer.getSessionId();
  }

  get filePath(): string {
    return this.state.writer.getSessionFilePath();
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getSessionFilePath(): string {
    return this.filePath;
  }

  // 【補足】以下の record* / 各種メソッドはすべて「使用可能か確認 → 共有 writer に委譲」の形。
  // 実際の JSONL への追記・バッファリング・親 UUID の連結は session-writer.ts 側の責務。
  hasMessageUuid(messageUuid: string): boolean {
    this.assertActive();
    return this.state.writer.hasMessageUuid(messageUuid);
  }

  adoptMainParentUuid(parentUuid: string | null): void {
    this.assertActive();
    this.state.writer.adoptMainParentUuid(parentUuid);
  }

  recordMessages(
    messages: readonly Message[],
    startingParentUuidHint?: string | null,
    options: { immediate?: boolean } = {},
  ): Promise<string | null> {
    this.assertActive();
    return this.state.writer.recordMessages(
      messages,
      startingParentUuidHint,
      options,
    );
  }

  recordSidechainMessages(
    messages: readonly Message[],
    agentId?: string,
    startingParentUuidHint?: string | null,
  ): Promise<string | null> {
    this.assertActive();
    return this.state.writer.recordSidechainMessages(
      messages,
      agentId,
      startingParentUuidHint,
    );
  }

  recordCustomTitle(customTitle: string): Promise<void> {
    this.assertActive();
    return this.state.writer.recordCustomTitle(customTitle);
  }

  recordLastPrompt(lastPrompt: string): Promise<void> {
    this.assertActive();
    return this.state.writer.recordLastPrompt(lastPrompt);
  }

  recordAiTitle(aiTitle: string): Promise<void> {
    this.assertActive();
    return this.state.writer.recordAiTitle(aiTitle);
  }

  recordSummary(leafUuid: string, summary: string): Promise<void> {
    this.assertActive();
    return this.state.writer.recordSummary(leafUuid, summary);
  }

  recordTag(tag: string | null): Promise<void> {
    this.assertActive();
    return this.state.writer.recordTag(tag);
  }

  recordWorkspaceDirectories(directories: readonly string[]): Promise<void> {
    this.assertActive();
    return this.state.writer.recordWorkspaceDirectories(directories);
  }

  recordRuntimeConfig(
    config: Omit<RuntimeConfigEntry, 'type' | 'sessionId' | 'timestamp'>,
  ): Promise<void> {
    this.assertActive();
    return this.state.writer.recordRuntimeConfig(config);
  }

  recordTokenStats(promptTokenCount: number): Promise<void> {
    this.assertActive();
    return this.state.writer.recordTokenStats(promptTokenCount);
  }

  recordFileHistorySnapshot(
    entry: Omit<FileHistorySnapshotEntry, 'type'>,
  ): Promise<void> {
    this.assertActive();
    return this.state.writer.recordFileHistorySnapshot(entry);
  }

  recordContentReplacement(
    replacements: ContentReplacementEntry['replacements'],
    agentId?: string,
  ): Promise<void> {
    this.assertActive();
    return this.state.writer.recordContentReplacement(replacements, agentId);
  }

  createForkSnapshot(
    messages: readonly Message[],
  ): Promise<SessionWriterForkSnapshot> {
    this.assertActive();
    return this.state.writer.createForkSnapshot(messages);
  }

  withTranscriptRead<T>(read: (filePath: string) => Promise<T>): Promise<T> {
    this.assertActive();
    return this.state.writer.withTranscriptRead(read);
  }

  readTranscriptSnapshot(): Promise<Buffer> {
    this.assertActive();
    return this.state.writer.readTranscriptSnapshot();
  }

  recordActiveLeaf(
    leafUuid: string | null,
    options: RecordActiveLeafOptions,
  ): Promise<void> {
    this.assertActive();
    return this.state.writer.recordActiveLeaf(leafUuid, options);
  }

  // 【補足】transcript ファイルを別パスへ移す（例: worktree に入った/出たことで
  // プロジェクトディレクトリが変わる場合）。共有状態のキー（sessionId + パス）が変わるため、
  // writer ではなく store 側（relocateWriter）で状態表の付け替えも含めて処理する。
  relocate(options: RelocateSessionTranscriptOptions): Promise<void> {
    this.assertActive();
    return this.store.relocateWriter(this.state, options);
  }

  recordWorktreeState(
    worktreeSession: TranscriptWorktreeSession | null,
    discardLegacyFileHistorySnapshots?: boolean,
  ): Promise<void> {
    this.assertActive();
    return this.state.writer.recordWorktreeState(
      worktreeSession,
      discardLegacyFileHistorySnapshots,
    );
  }

  synchronizeWorktreeRuntimeState(
    state: TranscriptWorktreeSession | null,
  ): void {
    this.assertActive();
    this.state.writer.synchronizeWorktreeRuntimeState(state);
  }

  reAppendSessionMetadata(skipTitleRefresh = false): Promise<void> {
    this.assertActive();
    return this.state.writer.reAppendSessionMetadata(skipTitleRefresh);
  }

  flush(): Promise<void> {
    this.assertActive();
    return this.state.writer.flush();
  }

  // 【補足】ハンドルの返却。二重 close しても安全（2 回目以降は何もしない）。
  // store.releaseWriter() が参照カウントを減らし、0 になれば実 writer を閉じて状態表から消す。
  async close(): Promise<void> {
    if (!this.active) {
      return;
    }
    this.active = false;
    await this.store.releaseWriter(this.state);
  }

  // 【補足】参照カウントは減らさずにこのハンドルだけを使用不可にする。
  // 【推測】store 側が状態を強制的に閉じた（forceClose 等）後など、返却処理を
  // 走らせてはいけない場面で使う想定。
  invalidate(): void {
    this.active = false;
  }

  private assertActive(): void {
    if (!this.active) {
      throw new Error('TranscriptWriterHandle is closed');
    }
  }
}
