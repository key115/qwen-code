/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Message } from '../../interface/message/message.js';
import type { AppendChannelLease } from '../../../infra/writer/append-channel-lease.js';
import type { TranscriptEntry } from '../../../infra/entry/transcript-entry.js';
import type { TranscriptMessageEntry } from '../../../infra/entry/transcript-message-entry.js';
import type {
  ActiveLeafEntry,
  AiTitleEntry,
  CustomTitleEntry,
  LastPromptEntry,
  SummaryEntry,
  TagEntry,
  WorkspaceDirectoriesEntry,
} from '../../../infra/entry/transcript-metadata-entries.js';

// 【補足】このファイルの役割: 1 セッションのトランスクリプト（<sessionId>.jsonl）へ実際に追記する本体。
// - default-session-transcript-store.ts が生成し、LeasedSessionTranscriptWriter 経由で外部に公開される。
// - 実際のファイル I/O は AppendChannelLease（infra/writer 配下）に委ね、ここでは
//   「どのエントリーを・どの順で・いつ書くか」を決める。
// 主な仕組み:
// 1. 直列化キュー（operationChain）: すべての書き込みを 1 本の Promise チェーンに並べ、順序を保証する。
// 2. 実体化（materialization）バッファ: user/assistant メッセージが来るまでファイルを作らず、
//    メタデータ等はメモリに溜めておく（空セッションのファイルを残さないため）。
// 3. メタデータ末尾キャッシュ: タイトル・タグ・最後のプロンプト等を、flush/close 時にファイル末尾へ
//    再追記する。読み込み側がファイル末尾だけを読めば最新メタデータを得られるようにするため（一覧表示の高速化）。

// 【補足】ライター生成時の設定。cwd 等はすべてのメッセージエントリーに刻まれる。
export interface SessionTranscriptWriterOptions {
  channel: AppendChannelLease;
  sessionId: string;
  cwd: string;
  entrypoint: string;
  userType?: string;
  version?: string;
  gitBranch?: string;
}

// 【補足】既存トランスクリプトから読み戻したメタデータ。hydrateSessionMetadata() で末尾キャッシュを復元するのに使う。
export interface SessionWriterMetadataSnapshot {
  readonly customTitle?: string;
  readonly aiTitle?: string;
  readonly lastPrompt?: string;
  readonly tag?: string;
  readonly workspaceDirectories?: readonly string[];
}

// 【補足】recordActiveLeaf() のオプション。
// - explicit: 外部 API（巻き戻し操作など）から明示的に指定された leaf なら true。メッセージ追記に伴う自動記録は false。
// - rewound: 巻き戻しによる移動であることを記録する（指定時のみ書き込む）。
// - durable: true ならバッファを経由せず即座に書き込み、ディスク反映（barrier）まで待つ。
export interface RecordActiveLeafOptions {
  explicit: boolean;
  rewound?: boolean;
  durable?: boolean;
}

/**
 * Domain implementation of {@link SessionTranscriptWriter}.
 *
 * This is a faithful port of the legacy `SessionTranscriptWriter` adapted to
 * the sessions package's `Message` domain interface. It keeps the same serialization
 * queue, materialization buffer, metadata tail cache, and lifecycle behaviour.
 *
 * 日本語
 * SessionTranscriptWriter のドメイン実装。
 *
 * 旧実装の `SessionTranscriptWriter` を、sessions パッケージの `Message` ドメインインターフェースに
 * 合わせて忠実に移植したもの。直列化キュー、実体化バッファ、メタデータ末尾キャッシュ、
 * ライフサイクルの挙動は旧実装と同じに保っている。
 * 【補足】クラス宣言に `implements SessionTranscriptWriter` は付いていない（recordMessages の戻り値型が
 * Promise<string | null> と異なるため）。外部にはリース（LeasedSessionTranscriptWriter）経由で公開される。
 */
export class SessionTranscriptWriterImpl {
  private filePath: string;
  private channel: AppendChannelLease;
  private readonly sessionId: string;
  private cwd: string;
  private readonly entrypoint: string;
  private readonly userType: string;
  private readonly version: string;
  private gitBranch?: string;
  private currentSessionLastPrompt?: string;
  private currentSessionTitle?: string;
  private currentSessionTag?: string;
  private currentWorkspaceDirectories?: string[];
  private currentSessionActiveLeaf?: ActiveLeafEntry;
  // 【補足】current* 系フィールドは「メタデータ末尾キャッシュ」。flush/close 時にこれらを末尾へ再追記する。

  // 【補足】書き込み済みメッセージ uuid の集合。同じメッセージの二重追記を防ぐ（冪等性）。
  private readonly messageSet = new Set<string>();
  // 【補足】ファイル実体化前に溜めておくエントリー（AI タイトル、要約など）。
  private pendingEntriesBeforeMaterialization: TranscriptEntry[] = [];
  // 【補足】直列化キューの末尾。新しい操作はこの Promise の後ろに then でつながれる。
  private operationChain: Promise<void> = Promise.resolve();
  // 【補足】トランスクリプトファイルが既に（または今回）作られたか。
  private hasMaterializedTranscript = false;
  // 【補足】末尾のメタデータが最新でなくなった（後ろにメッセージ等が追記された）ことを示すフラグ。
  private metadataTailDirty = false;
  private lifecycle: 'open' | 'closing' | 'closed' = 'open';
  private closePromise: Promise<void> | undefined;
  // 【補足】次に追記するメッセージの parentUuid になる値（メインチェーンの現在の末尾）。
  private mainParentCursor: string | null = null;

  constructor(options: SessionTranscriptWriterOptions) {
    this.channel = options.channel;
    this.filePath = options.channel.filePath;
    this.sessionId = options.sessionId;
    this.cwd = options.cwd;
    this.entrypoint = options.entrypoint;
    this.userType = options.userType ?? 'external';
    this.version = options.version ?? 'unknown';
    this.gitBranch = options.gitBranch;
  }

  getSessionFilePath(): string {
    return this.filePath;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  hasMessageUuid(messageUuid: string): boolean {
    this.assertOpen();
    return this.messageSet.has(messageUuid);
  }

  // 【補足】既存ファイルの続きから書くための初期化（ストアの createState() から呼ばれる）。
  // 明示的な active leaf があればそれを、無ければ最後のメッセージを次の親とする。
  // `??` は左辺が null/undefined のときだけ右辺を使う演算子（Java の Objects.requireNonNullElse に近い）。
  // ファイルは既に存在するので、実体化済み（hasMaterializedTranscript = true）として扱う。
  initializeExistingTranscript(
    messageUuids: Iterable<string> = [],
    mainParentUuid?: string | null,
    activeLeafUuid?: string | null,
  ): void {
    this.assertOpen();
    for (const messageUuid of messageUuids) {
      this.messageSet.add(messageUuid);
    }
    const effectiveParentUuid = activeLeafUuid ?? mainParentUuid;
    if (effectiveParentUuid !== undefined) {
      this.mainParentCursor = effectiveParentUuid;
    }
    this.hasMaterializedTranscript = true;
  }

  primeWorkspaceDirectories(directories: readonly string[]): void {
    this.assertOpen();
    this.currentWorkspaceDirectories = [...directories];
  }

  // 【補足】既存メタデータで末尾キャッシュを復元する。`|| undefined` は空文字列も「無し」として扱うため。
  // これをしないと、再開後の flush で末尾に再追記するメタデータが欠け、一覧のタイトル等が消えて見える。
  hydrateSessionMetadata(snapshot: SessionWriterMetadataSnapshot): void {
    this.assertOpen();
    this.currentSessionTitle = snapshot.customTitle || undefined;
    this.currentSessionLastPrompt = snapshot.lastPrompt || undefined;
    this.currentSessionTag = snapshot.tag || undefined;
    this.currentWorkspaceDirectories = snapshot.workspaceDirectories
      ? [...snapshot.workspaceDirectories]
      : undefined;
  }

  // 【補足】メッセージ列をメインチェーンへ追記し、最後にチェーンへ加わったメッセージの uuid を返す。
  // 呼び出し側は「会話全体」を毎回渡してもよい。先頭の書き込み済み部分は飛ばし、新しい部分だけを書く。
  // 例: 既に [A, B] を書いた後で [A, B, C, D] が渡されたら、親を B として C, D だけを追記する。
  async recordMessages(messages: readonly Message[]): Promise<string | null> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      let startingParentUuid = this.mainParentCursor ?? null;
      let seenNewMessage = false;
      const newMessages: Message[] = [];

      // Skip any leading prefix that has already been written to the transcript
      // so that re-recordings of the same chain are idempotent.
      // 日本語
      // 既にトランスクリプトへ書き込まれた先頭部分は飛ばす。こうすることで、同じチェーンを
      // 再度記録しても結果が変わらない（冪等: idempotent）。
      for (const message of messages) {
        if (
          !seenNewMessage &&
          this.messageSet.has(message.getUuid()) &&
          isChainParticipant(message)
        ) {
          startingParentUuid = message.getUuid();
        } else {
          seenNewMessage = true;
          newMessages.push(message);
        }
      }

      if (newMessages.length === 0) {
        this.mainParentCursor = startingParentUuid;
        return startingParentUuid;
      }

      const parentUuid = await this.insertMessageChain(
        newMessages,
        startingParentUuid,
      );
      if (parentUuid !== null) {
        this.mainParentCursor = parentUuid;
      }
      return parentUuid;
    });
  }

  // 【補足】flush の手順: (1) チャネルのバッファを書き出す → (2) 必要ならメタデータを末尾へ再追記
  // → (3) その追記分も書き出す。キューに並ぶので、それまでに要求された書き込みがすべて終わってから実行される。
  flush(): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      await this.channel.flush();
      await this.appendCachedMetadataEntriesToTail();
      await this.channel.flush();
    });
  }

  // 【補足】close の流れ:
  // - 二重 close は無害（closed なら即 return、closing 中なら同じ Promise を返す）。
  // - 'closing' にした時点で assertOpen() が新規の書き込みを拒否する。キュー上の既存操作は最後まで実行される。
  // - flush とメタデータ末尾追記に失敗しても、チャネルの release（ファイルロック等の解放）は必ず試みる。
  //   最初に起きた失敗だけを最後に投げ直す（`failure ??= error` は「未設定のときだけ代入」）。
  async close(): Promise<void> {
    if (this.lifecycle === 'closed') {
      return;
    }
    if (this.lifecycle === 'closing') {
      return this.closePromise;
    }
    this.lifecycle = 'closing';
    this.closePromise = this.enqueueOperation(async () => {
      let failure: unknown;
      try {
        await this.channel.flush();
        await this.appendCachedMetadataEntriesToTail();
        await this.channel.flush();
      } catch (error) {
        failure = error;
      }
      try {
        await this.channel.release();
      } catch (error) {
        failure ??= error;
      } finally {
        this.lifecycle = 'closed';
      }
      if (failure !== undefined) {
        throw failure;
      }
    });
    return this.closePromise;
  }

  // 【補足】record* 系メタデータの書き方は 2 種類:
  // - appendMetadataEntry（last-prompt / custom-title / tag / workspace-directories / active-leaf）:
  //   キャッシュを更新し、ファイル実体化済みのときだけ即追記。未実体化なら実体化時にキャッシュから書かれる。
  // - appendNonCachedEntry（ai-title / summary）: キャッシュせず、未実体化ならバッファに溜める。
  recordLastPrompt(lastPrompt: string): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      this.currentSessionLastPrompt = lastPrompt;
      await this.appendMetadataEntry({
        type: 'last-prompt',
        sessionId: this.sessionId,
        lastPrompt,
      });
    });
  }

  recordCustomTitle(customTitle: string): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      this.currentSessionTitle = customTitle;
      await this.appendMetadataEntry({
        type: 'custom-title',
        sessionId: this.sessionId,
        customTitle,
      });
    });
  }

  recordAiTitle(aiTitle: string): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      await this.appendNonCachedEntry({
        type: 'ai-title',
        sessionId: this.sessionId,
        aiTitle,
      });
    });
  }

  // 【補足】要約エントリーは「どの末尾メッセージに対する要約か」を leafUuid で持つ（現在のメインチェーン末尾）。
  recordSummary(summary: string): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      await this.appendNonCachedEntry({
        type: 'summary',
        leafUuid: this.mainParentCursor ?? '',
        summary,
      });
    });
  }

  // 【補足】null（タグ解除）はファイル上では空文字列 '' として記録される。
  recordTag(tag: string | null): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      this.currentSessionTag = tag ?? undefined;
      await this.appendMetadataEntry({
        type: 'tag',
        sessionId: this.sessionId,
        tag: tag ?? '',
      });
    });
  }

  recordWorkspaceDirectories(directories: readonly string[]): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      this.currentWorkspaceDirectories = [...directories];
      await this.appendMetadataEntry({
        type: 'workspace-directories',
        sessionId: this.sessionId,
        directories: [...directories],
      });
    });
  }

  // 【補足】active leaf（会話 DAG の「今の末尾」）を記録し、以後の追記の親もそこに切り替える。
  // 巻き戻し（rewind）ではこれで末尾を過去のメッセージへ戻し、その後の新メッセージが分岐として繋がる。
  // durable 指定時はバッファを経ずに即書き込み＆ディスク反映を待つ（巻き戻し直後にクラッシュしても失われないように）。
  recordActiveLeaf(
    leafUuid: string | null,
    options: RecordActiveLeafOptions,
  ): Promise<void> {
    this.assertOpen();
    return this.enqueueOperation(async () => {
      const entry: ActiveLeafEntry = {
        type: 'active-leaf',
        sessionId: this.sessionId,
        leafUuid,
        explicit: options.explicit,
        ...(options.rewound !== undefined ? { rewound: options.rewound } : {}),
        timestamp: Date.now(),
      };
      if (options.durable) {
        await this.appendEntriesImmediately([entry]);
        this.hasMaterializedTranscript = true;
      } else {
        await this.appendMetadataEntry(entry);
      }
      this.currentSessionActiveLeaf = entry;
      this.mainParentCursor = leafUuid;
    });
  }

  // 【補足】新しいメッセージ群を実際に書く処理:
  // 1. Message → JSONL エントリーへ変換（parentUuid を順に繋ぐ）。
  // 2. 未実体化で、かつ user/assistant が含まれていれば、ここで初めてファイルを作る（溜めたメタデータも出力）。
  // 3. 最新の本物のユーザープロンプトを last-prompt キャッシュへ反映。
  // 4. メッセージ群 + 自動の active-leaf エントリー（explicit: false）を書く（未実体化ならバッファへ）。
  // 5. メタデータ末尾を dirty にし、assistant の応答が含まれていれば末尾メタデータを即再追記する。
  // 6. 書き込んだ uuid を messageSet に登録（次回以降の重複防止）。
  private async insertMessageChain(
    messages: readonly Message[],
    startingParentUuid?: string | null,
  ): Promise<string | null> {
    const projection = projectMessagesForTranscript(messages, {
      sessionId: this.sessionId,
      cwd: this.cwd,
      entrypoint: this.entrypoint,
      userType: this.userType,
      version: this.version,
      gitBranch: this.gitBranch,
      startingParentUuid,
    });
    const transcriptMessages = projection.messages;
    const lastChainUuid = projection.lastChainUuid;

    let materializedNow = false;
    if (
      !this.hasMaterializedTranscript &&
      transcriptMessages.some(
        (message) => message.type === 'user' || message.type === 'assistant',
      )
    ) {
      await this.materializeTranscript();
      materializedNow = true;
    }

    const latestPrompt = this.extractLatestPrompt(messages);
    if (latestPrompt && latestPrompt !== this.currentSessionLastPrompt) {
      this.currentSessionLastPrompt = latestPrompt;
    }

    const nextActiveLeaf: ActiveLeafEntry | undefined =
      lastChainUuid !== null
        ? {
            type: 'active-leaf',
            sessionId: this.sessionId,
            leafUuid: lastChainUuid,
            explicit: false,
            timestamp: Date.now(),
          }
        : undefined;
    await this.writeOrBuffer([
      ...transcriptMessages,
      ...(nextActiveLeaf ? [nextActiveLeaf] : []),
    ]);
    if (nextActiveLeaf) {
      this.currentSessionActiveLeaf = nextActiveLeaf;
    }
    if (materializedNow) {
      // Intentionally left as a no-op log hook so legacy-writer parity is visible.
      // 意図的に何もしない。旧ライターではここでログを出していたことが分かるよう、フックの場所だけ残している。
    }
    this.metadataTailDirty = true;
    if (shouldRefreshMetadataTailAfterInsert(messages)) {
      await this.appendCachedMetadataEntriesToTail();
    }

    for (const message of messages) {
      this.messageSet.add(message.getUuid());
    }

    return lastChainUuid;
  }

  // 【補足】後ろから探して、人間が実際に入力した最新のプロンプトを返す（ツール結果や合成メッセージは除外される）。
  private extractLatestPrompt(messages: readonly Message[]): string | null {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      const prompt = message.getRealUserPromptText();
      if (prompt) {
        return prompt;
      }
    }
    return null;
  }

  private async appendEntries(entries: readonly TranscriptEntry[]): Promise<void> {
    if (entries.length === 0) {
      return;
    }
    await this.channel.append(entries);
  }

  // 【補足】追記に加えて barrier（それまでの書き込みがディスクへ反映されるまで待つ）も同時に待つ。
  private async appendEntriesImmediately(
    entries: readonly TranscriptEntry[],
  ): Promise<void> {
    if (entries.length === 0) {
      return;
    }
    const append = this.channel.append(entries);
    await Promise.all([append, this.channel.barrier()]);
  }

  // 【補足】直列化キューの心臓部。Java でいえば単一スレッドの Executor に submit するイメージ。
  // - run: 直前の操作が終わってから operation を実行する Promise。呼び出し側にはこれを返す（成功値も失敗も伝わる）。
  // - operationChain: run の成否を「握りつぶした」版。こうしないと 1 つの操作が失敗した時点で
  //   以後の操作がすべて連鎖的に失敗してしまう。
  // `<T>` はジェネリクス（Java の <T> と同じ）。
  private enqueueOperation<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.operationChain.then(() => operation());
    this.operationChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // 【補足】キャッシュ対象のメタデータ追記。ファイル未実体化なら何もしない（実体化時にキャッシュから書かれるため）。
  private async appendMetadataEntry(
    entry:
      | LastPromptEntry
      | CustomTitleEntry
      | TagEntry
      | WorkspaceDirectoriesEntry
      | ActiveLeafEntry,
  ): Promise<void> {
    if (!this.hasMaterializedTranscript) {
      return;
    }
    await this.appendEntries([entry]);
  }

  private async appendNonCachedEntry(
    entry: SummaryEntry | AiTitleEntry,
  ): Promise<void> {
    await this.writeOrBuffer([entry]);
    this.metadataTailDirty = true;
  }

  // 【補足】実体化済みなら即追記、未実体化ならバッファへ溜める。
  private async writeOrBuffer(
    entries: readonly TranscriptEntry[],
  ): Promise<void> {
    if (this.hasMaterializedTranscript) {
      await this.appendEntries(entries);
    } else {
      this.pendingEntriesBeforeMaterialization.push(...entries);
    }
  }

  // 【補足】キャッシュしている最新メタデータを、末尾へ再追記するためのエントリー列に組み立てる。
  // 値が無い項目は出力しない。
  private buildCachedMetadataEntries(): TranscriptEntry[] {
    const entries: TranscriptEntry[] = [];

    if (this.currentSessionLastPrompt) {
      entries.push({
        type: 'last-prompt',
        sessionId: this.sessionId,
        lastPrompt: this.currentSessionLastPrompt,
      });
    }

    if (this.currentSessionTitle) {
      entries.push({
        type: 'custom-title',
        sessionId: this.sessionId,
        customTitle: this.currentSessionTitle,
      });
    }

    if (this.currentSessionTag) {
      entries.push({
        type: 'tag',
        sessionId: this.sessionId,
        tag: this.currentSessionTag,
      });
    }

    if (this.currentWorkspaceDirectories) {
      entries.push({
        type: 'workspace-directories',
        sessionId: this.sessionId,
        directories: [...this.currentWorkspaceDirectories],
      });
    }

    if (this.currentSessionActiveLeaf) {
      entries.push(this.currentSessionActiveLeaf);
    }

    return entries;
  }

  // 【補足】ファイルを初めて作る（実体化）。キャッシュ済みメタデータ → 溜めておいたエントリーの順で書き出し、
  // 書いた件数を返す。フラグを先に立てるのは、この後の書き込みがバッファへ回らないようにするため。
  private async materializeTranscript(): Promise<number> {
    if (this.hasMaterializedTranscript) {
      return 0;
    }

    this.hasMaterializedTranscript = true;

    const cachedMetadataEntries = this.buildCachedMetadataEntries();
    const entriesToFlush = [
      ...cachedMetadataEntries,
      ...this.pendingEntriesBeforeMaterialization,
    ];
    this.pendingEntriesBeforeMaterialization = [];

    if (entriesToFlush.length > 0) {
      await this.appendEntries(entriesToFlush);
    }
    return entriesToFlush.length;
  }

  // 【補足】メタデータ末尾キャッシュの再追記。未実体化、または末尾が既に最新（dirty でない）なら何もしない。
  // これにより、読み込み側はファイル末尾付近を読むだけで最新のタイトル等を得られる。
  private async appendCachedMetadataEntriesToTail(): Promise<void> {
    if (!this.hasMaterializedTranscript || !this.metadataTailDirty) {
      return;
    }

    const entries = this.buildCachedMetadataEntries();
    if (entries.length === 0) {
      this.metadataTailDirty = false;
      return;
    }

    await this.appendEntriesImmediately(entries);
    this.metadataTailDirty = false;
  }

  private assertOpen(): void {
    if (this.lifecycle !== 'open') {
      throw new Error(`SessionTranscriptWriter is ${this.lifecycle}`);
    }
  }
}

interface TranscriptMessageProjectionOptions {
  readonly sessionId: string;
  readonly cwd: string;
  readonly entrypoint: string;
  readonly userType?: string;
  readonly version?: string;
  readonly gitBranch?: string;
  readonly startingParentUuid?: string | null;
}

interface TranscriptMessageProjection {
  readonly messages: TranscriptMessageEntry[];
  readonly lastChainUuid: string | null;
}

// 【補足】Message 列を JSONL に書くエントリー（TranscriptMessageEntry）列へ変換する。
// - ペイロードを展開した上に、type/uuid/parentUuid/cwd/sessionId などの共通フィールドを上書きで載せる
//   （オブジェクトスプレッド `...` は後に書いたものが優先される）。元のペイロードは message フィールドにも入る。
// - parentUuid はメッセージごとに 1 つ前の uuid へ進め、チェーン（連結リスト状の DAG）を形成する。
// - 戻り値の lastChainUuid は最後にチェーンへ加わったメッセージの uuid（次の追記の親になる）。
// 【補足】isSidechain は Message.isSidechain() の値に関係なく常に false で書かれる（メインチェーン専用のライターのため）。
function projectMessagesForTranscript(
  messages: readonly Message[],
  options: TranscriptMessageProjectionOptions,
): TranscriptMessageProjection {
  const cleaned = cleanMessagesForLogging(messages);
  let parentUuid = options.startingParentUuid ?? null;
  let lastChainUuid: string | null = null;
  const transcriptMessages: TranscriptMessageEntry[] = [];

  for (const message of cleaned) {
    const transcriptMessage: TranscriptMessageEntry = {
      ...(message.getPayload() ?? {}),
      type: message.getRole(),
      uuid: message.getUuid(),
      timestamp: message.getTimestamp(),
      parentUuid,
      ...(message.getLogicalParent() !== undefined
        ? { logicalParentUuid: message.getLogicalParent() }
        : {}),
      isSidechain: false,
      cwd: options.cwd,
      sessionId: options.sessionId,
      userType: options.userType ?? 'external',
      entrypoint: options.entrypoint,
      version: options.version ?? 'unknown',
      ...(options.gitBranch ? { gitBranch: options.gitBranch } : {}),
      ...(message.getPromptId() ? { promptId: message.getPromptId() } : {}),
      ...(message.getRequestSetId()
        ? { requestSetId: message.getRequestSetId() }
        : {}),
      ...(message.getAgentId() ? { agentId: message.getAgentId() } : {}),
      message: message.getPayload() ?? {},
    } as TranscriptMessageEntry;

    transcriptMessages.push(transcriptMessage);

    if (isChainParticipant(message)) {
      parentUuid = message.getUuid();
      lastChainUuid = message.getUuid();
    }
  }

  return {
    messages: transcriptMessages,
    lastChainUuid,
  };
}

function cleanMessagesForLogging(
  messages: readonly Message[],
): readonly Message[] {
  // The sessions domain's Message type does not currently carry transient progress
  // or tool-summary types, so the only filtering needed is identity.
  // 日本語
  // sessions ドメインの Message 型は今のところ一時的な進捗やツール要約の型を持たないので、
  // 必要なフィルタリングは恒等変換（そのまま返す）だけ。
  return messages;
}

function isChainParticipant(_message: Message): boolean {
  // All sessions-domain message roles (user/assistant/system) participate in
  // the persisted chain. Attachments and progress types do not exist here yet.
  // 日本語
  // sessions ドメインのメッセージロール（user/assistant/system）はすべて永続化チェーンに参加する。
  // 添付（attachment）や進捗の型はここにはまだ存在しない。
  // 【注意: 実装との差異】Message.getRole() は 'attachment' も返し得るが、この関数は常に true を返す。
  return true;
}

// 【補足】assistant の応答を書いた直後は末尾メタデータを即再追記する。1 往復ごとに末尾を最新に保ち、
// 途中でプロセスが落ちても一覧表示用メタデータが末尾から読めるようにするため【推測】。
function shouldRefreshMetadataTailAfterInsert(messages: readonly Message[]): boolean {
  return messages.some((message) => message.getRole() === 'assistant');
}
