/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Concrete {@link OpenTuiCommandHost} + {@link SessionSwitchHost} for the
 * OpenTUI backend — the state the slash dispatcher and the `/resume` /
 * `/branch` actions run against.
 *
 * Why a plain class instead of React state: {@link OpenTuiSlashDispatcher}
 * is built once and holds a single host reference, so the host must be a
 * stable object whose accessors always read the live value. The renderer
 * (app-shell) subscribes through {@link subscribe}/{@link getVersion} and
 * re-reads through the getters, so this class owns exactly the fields the
 * command context expects — no duplicate store in React.
 *
 * Two concerns stay with the shell because they are not command history:
 *  - the live transcript (a separate, kind-based streaming model folded from
 *    `OpenTuiStreamEvent`s) — reached through the injected `transcript`;
 *  - modal confirmations (shell-command / generic yes-no), which need to
 *    render and await a dialog — reached through `confirmations`.
 * Everything else the host answers from its own fields.
 *
 * 日本語
 * OpenTUI バックエンド向けの {@link OpenTuiCommandHost} + {@link SessionSwitchHost} の具象実装。
 * スラッシュコマンドのディスパッチャーや `/resume`・`/branch` の処理が操作対象とする状態を持つ。
 *
 * React の state ではなく素のクラスにしている理由: {@link OpenTuiSlashDispatcher} は 1 回だけ
 * 構築されてホストへの参照を 1 つ保持し続けるので、ホストは「アクセサが常に最新値を読む」
 * 安定したオブジェクトでなければならない。描画側（app-shell）は {@link subscribe}/{@link getVersion}
 * で購読し、getter で値を読み直す。したがってこのクラスはコマンドコンテキストが期待する
 * フィールドだけをちょうど所有し、React 側に重複したストアを持たない。
 *
 * 次の 2 つはコマンド履歴ではないため、シェル側に残している:
 *  - ライブのトランスクリプト（`OpenTuiStreamEvent` を畳み込んで作る、種類ベースの別系統の
 *    ストリーミングモデル）— 注入された `transcript` 経由で扱う
 *  - モーダル確認（シェルコマンド実行確認 / 汎用の Yes/No）。ダイアログを描画して結果を
 *    待つ必要がある — `confirmations` 経由で扱う
 * それ以外はすべてホスト自身のフィールドから応答する。
 *
 * 【補足】このファイルの役割: OpenTuiAppHost クラスを提供する。
 * packages/cli/src/ui/opentui/opentui-app-shell.tsx で `new OpenTuiAppHost({...})` として
 * 1 回生成され、同ファイルの useEffect 内で `new OpenTuiSlashDispatcher(host, ...)`
 * （commands-dispatch.ts）に渡される。
 * 【注意: 実装との差異】下の英語 JSDoc は `createOpenTuiSlashDispatcher` に渡すと書いているが、
 * 現在 app-shell はこの関数を呼ばず、OpenTuiSlashDispatcher を直接 new している
 * （grep した限り createOpenTuiSlashDispatcher の呼び出し元は存在しない）。
 * ink 版では React フック useHistoryManager（../hooks/useHistoryManager.ts）が担う履歴管理を、
 * ここではクラスのフィールド + 変更通知（notify → useSyncExternalStore）で再現している。
 * Java でいえば「Observable なモデルオブジェクト」に近い。
 */

import type { ReactNode } from 'react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { Logger } from '@qwen-code/qwen-code-core/core/logger.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  type ConfirmationRequest,
  type HistoryItem,
  type HistoryItemBtw,
  type HistoryItemWithoutId,
} from '../types.js';
import type { LoadedSettings } from '../../config/settings.js';
import type { SessionStatsState } from '../contexts/SessionContext.js';
import type {
  ExtensionUpdateAction,
  ExtensionUpdateStatus,
} from '../state/extensions.js';
import {
  coalesceFindingsHistoryItems,
  isFindingsListDisplay,
} from '../utils/findings-coalescing.js';
import {
  projectHistoryToStreamEvents,
  projectItemToStreamEvent,
} from './item-projection.js';
import type {
  OpenTuiCommandHost,
  ShellConfirmationResolution,
} from './commands-context.js';
import type { UseHistoryManagerReturn } from '../hooks/useHistoryManager.js';
import {
  handleBranchSession,
  handleResumeSession,
  type SessionSwitchHost,
} from './session-switch.js';
import type { OpenTuiStreamEvent } from './event-adapter.js';

const debugLogger = createDebugLogger('OPEN_TUI_HOST');

/** Live-transcript seam the shell owns (folds events into streaming rows). （シェルが所有するライブトランスクリプトとの接合点。イベントをストリーミング表示の行へ畳み込む） */
export interface OpenTuiTranscriptController {
  /** Replaces the visible transcript from a replay batch (single commit). （リプレイ用のイベント一括から、表示中のトランスクリプトを丸ごと置き換える。1 回のコミットで行う） */
  reset(events: OpenTuiStreamEvent[]): void;
  /**
   * Empties the visible transcript (/clear — the contract half of
   * SessionSwitchHost.clearItems that says "AND the visible transcript").
   *
   * 日本語
   * 表示中のトランスクリプトを空にする（/clear 用。SessionSwitchHost.clearItems の契約のうち
   * 「さらに表示中のトランスクリプトも」と定めている半分を担う）。
   */
  clear(): void;
  /** Appends one projected host-history item (U-28 project-on-write). （ホスト履歴のアイテム 1 件を投影したイベントを追記する。U-28: 書き込み時に投影する方式） */
  append(event: OpenTuiStreamEvent): void;
}

/** Modal-confirmation seam the shell owns (renders + awaits a dialog). （シェルが所有するモーダル確認との接合点。ダイアログを描画し、その結果を待つ） */
export interface OpenTuiConfirmationBridge {
  presentShell(
    commands: readonly string[],
  ): Promise<ShellConfirmationResolution>;
  presentAction(
    prompt: ReactNode,
    options?: Pick<
      ConfirmationRequest,
      'signal' | 'isCurrent' | 'allowHistoryScroll'
    >,
  ): Promise<boolean>;
}

export interface OpenTuiAppHostDeps {
  config: Config;
  settings: LoadedSettings;
  logger: Logger | null;
  startupHistory?: HistoryItem[];
  transcript: OpenTuiTranscriptController;
  confirmations: OpenTuiConfirmationBridge;
  /** Signals the shell to re-read (drives `useSyncExternalStore`). （シェルに再読込を促す合図。`useSyncExternalStore` を駆動する） */
  onChange(): void;
  toggleVimEnabled(): Promise<boolean>;
  reloadCommands(): void | Promise<void>;
  /** UI-side session rotation (new chat id + SessionStats refresh). （UI 側でのセッション切り替え。新しいチャット ID の採番 + SessionStats の更新） */
  startNewSession(sessionId: string): void;
  /** Reads the current session-stats snapshot (owned by SessionStatsProvider). （現在のセッション統計のスナップショットを読む。所有者は SessionStatsProvider） */
  getSessionStats(): SessionStatsState;
  /**
   * Applies an extension-update action to the shared status map in place. The
   * shell wires the real `extensionsReducer`; absent, updates are dropped
   * (the map reference the command context captured stays valid regardless).
   *
   * 日本語
   * 拡張機能（extension）の更新アクションを、共有のステータス Map にその場で適用する。
   * シェルは本物の `extensionsReducer` を配線する。未指定なら更新は捨てられる
   * （いずれにせよ、コマンドコンテキストが捕捉した Map の参照は有効なまま）。
   */
  reduceExtensionState?(
    map: Map<string, ExtensionUpdateStatus>,
    action: ExtensionUpdateAction,
  ): void;
}

type HistoryItemUpdater = (
  prevItem: HistoryItem,
) => Partial<HistoryItemWithoutId>;

/**
 * Stable command-context host. Instances are created once by the app-shell and
 * handed to `createOpenTuiSlashDispatcher`; the dispatcher and every command
 * read/write through these methods.
 *
 * 日本語
 * 安定したコマンドコンテキストのホスト。インスタンスは app-shell が 1 回だけ生成し、
 * `createOpenTuiSlashDispatcher` に渡される。ディスパッチャーと各コマンドは、
 * これらのメソッドを通じて読み書きする。
 *
 * 【補足】TypeScript の `implements` は 2 つのインターフェースを同時に満たすことを
 * コンパイル時に検査するだけで、実行時には何も残らない（Java と同様だが、構造的型付けのため
 * implements が無くても形が合えば代入できる）。
 */
export class OpenTuiAppHost implements OpenTuiCommandHost, SessionSwitchHost {
  readonly config: Config;
  readonly settings: LoadedSettings;
  get logger(): Logger | null {
    return this.deps.logger;
  }

  private readonly deps: OpenTuiAppHostDeps;
  private readonly transcript: OpenTuiTranscriptController;

  private history: HistoryItem[] = [];
  private messageIdCounter = 0;
  private lastMessageId = 0;
  private pendingItemState: HistoryItemWithoutId | null = null;
  private btwItemValue: HistoryItemBtw | null = null;
  private debugMessageValue = '';
  private sessionNameValue: string | null = null;
  private memoryFileCountValue = 0;
  private processing = false;
  private streaming = false;

  readonly btwAbortControllerRef: { current: AbortController | null } = {
    current: null,
  };
  readonly sessionShellAllowlist = new Set<string>();
  readonly extensionsUpdateState = new Map<string, ExtensionUpdateStatus>();

  // 【補足】btwAbortControllerRef は React の useRef と同じ `{ current }` 形のオブジェクト。
  // /btw（会話の合間の脇質問）の実行を中断するための AbortController を保持する。
  // sessionShellAllowlist は「このセッション中は確認なしで実行してよい」と承認された
  // シェルコマンドの集合。

  // 【補足】version は状態が変わるたびに増える粗い変更カウンタ。useSyncExternalStore の
  // getSnapshot として使われ、値が変われば React が再描画する。
  private version = 0;
  private readonly listeners = new Set<() => void>();

  // 【補足】起動時の履歴（startupHistory）があれば引き継ぎ、その最大 ID を lastMessageId に
  // 記録しておく（後続の addItem で ID が重複・逆行しないようにするため）。
  constructor(deps: OpenTuiAppHostDeps) {
    this.deps = deps;
    this.config = deps.config;
    this.settings = deps.settings;
    this.transcript = deps.transcript;
    this.history = deps.startupHistory ?? [];
    for (const item of this.history)
      this.lastMessageId = Math.max(this.lastMessageId, item.id);
  }

  // --- external-store plumbing (app-shell re-render) ----------------------
  // --- 外部ストアの配管（app-shell の再描画用） ---

  /** Coarse change counter — bumped on every state mutation. （粗い変更カウンタ。状態が変わるたびに 1 増える） */
  getVersion(): number {
    return this.version;
  }

  // 【補足】購読解除用の関数を返す（useSyncExternalStore の subscribe の規約どおり）。
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    this.version++;
    for (const listener of this.listeners) this.runIsolated(listener);
    this.runIsolated(() => this.deps.onChange());
  }

  /**
   * `/resume` and `/branch` run the UI display steps after re-keying core, and
   * set their commit flag only once the last step returns. So one throw from a
   * caller-owned callback leaves the swap uncommitted: core rolls back to the
   * old session, and `/branch` deletes the fork it just created. Isolate the
   * steps so a broken subscriber cannot undo a session the user is already on.
   *
   * 日本語
   * `/resume` と `/branch` は、コア側のキーを付け替えた後に UI の表示手順を実行し、最後の手順が
   * 戻ってきて初めてコミットフラグを立てる。そのため呼び出し側が所有するコールバックが 1 回でも
   * throw すると切り替えは未コミットのままとなり、コアは旧セッションへロールバックし、
   * `/branch` は作ったばかりのフォークを削除してしまう。各手順を隔離し、壊れた購読者が、
   * ユーザーが既に移っているセッションを取り消せないようにする。
   */
  private runIsolated(step: () => void): void {
    try {
      step();
    } catch (error) {
      debugLogger.error('UI step failed', error);
    }
  }

  // --- history (faithful `useHistory` parity) -----------------------------
  // --- 履歴（`useHistory` と忠実に同じ挙動） ---

  getHistory(): readonly HistoryItem[] {
    return this.history;
  }

  // 【補足】addItem は履歴に 1 件追加し、その ID を返す。型 UseHistoryManagerReturn['addItem']
  // はインデックスアクセス型で、ink 版フックの addItem と同じシグネチャを流用している。
  // アロー関数のクラスフィールドにしているのは、`host.addItem` を切り離して渡しても
  // this が束縛されたままになるため（Java のメソッド参照に近い使い勝手）。
  // 処理手順:
  //   1. ID = max(baseTimestamp + 連番, 直前 ID + 1) で単調増加を保証
  //   2. 直前が「未送信の同一テキストの user 行」なら重複とみなして追加しない
  //   3. findings（指摘一覧）表示を含む tool_group なら、過去の行も含めて結合（coalesce）
  //   4. 結合で変化した過去の行は canonical-history-replace イベントで描画側を差し替え
  //   5. 新しい行を OpenTuiStreamEvent に投影してトランスクリプトへ追記
  //      （投影できない種類は canonical-history として生のまま渡す）
  //   6. notify() で購読者に変更を通知
  addItem: UseHistoryManagerReturn['addItem'] = (itemData, baseTimestamp) => {
    const id = Math.max(
      baseTimestamp + ++this.messageIdCounter,
      this.lastMessageId + 1,
    );
    this.lastMessageId = id;
    const newItem = { ...itemData, id } as HistoryItem;

    const prev = this.history;
    const lastItem = prev[prev.length - 1];
    if (
      !(
        prev.length > 0 &&
        lastItem.type === 'user' &&
        newItem.type === 'user' &&
        lastItem.sentToModel !== true &&
        lastItem.text === newItem.text
      )
    ) {
      const next = [...prev, newItem];
      this.history =
        newItem.type === 'tool_group' &&
        newItem.tools.some((tool) => isFindingsListDisplay(tool.resultDisplay))
          ? coalesceFindingsHistoryItems(next)
          : next;
      // Coalescing changes earlier canonical tool groups as well as this row.
      // 結合（coalescing）はこの行だけでなく、それより前の正規のツールグループも変更する。
      // 【補足】参照が変わった（!==）行だけを差し替え対象にしている（イミュータブル更新が前提）。
      for (let index = 0; index < prev.length; index++) {
        if (this.history[index] !== prev[index])
          this.replaceCanonicalProjection(this.history[index]);
      }
      const committed = this.history[this.history.length - 1];
      const event = projectItemToStreamEvent(committed, {
        config: this.config,
        stats: this.sessionStats,
        settings: this.settings,
        extensionsUpdateState: this.extensionsUpdateState,
      });
      if (event) {
        this.transcript.append({
          ...event,
          historyId: id,
          canonicalHistoryItem: committed,
          ...(committed.display ? { historyDisplay: committed.display } : {}),
        });
      } else {
        this.transcript.append({
          type: 'canonical-history',
          historyId: id,
          canonicalHistoryItem: committed,
        });
      }
    }
    this.notify();
    return id;
  };

  // 【補足】履歴アイテム 1 件を投影し直し、描画側の既存行を差し替えるイベントを送る。
  // projectHistoryToStreamEvents が末尾に付ける 'done'（ターン終了）イベントは、
  // 差し替えでは不要なので除外している。
  private replaceCanonicalProjection(item: HistoryItem): void {
    this.transcript.append({
      type: 'canonical-history-replace',
      item,
      events: projectHistoryToStreamEvents([item], {
        config: this.config,
        stats: this.sessionStats,
        settings: this.settings,
        extensionsUpdateState: this.extensionsUpdateState,
      }).filter((event) => event.type !== 'done'),
    });
  }

  // 【補足】updates はオブジェクト（部分更新）か、直前のアイテムを受け取って部分更新を返す
  // 関数のどちらでもよい（React の setState と同じ流儀）。配列を作り直すのは参照を変えて
  // 変更検知させるため。
  updateItem: UseHistoryManagerReturn['updateItem'] = (id, updates) => {
    const index = this.history.findIndex((item) => item.id === id);
    if (index === -1) return;
    const patch =
      typeof updates === 'function'
        ? (updates as HistoryItemUpdater)(this.history[index])
        : updates;
    this.history[index] = { ...this.history[index], ...patch } as HistoryItem;
    this.history = [...this.history];
    const item = this.history[index];
    this.replaceCanonicalProjection(item);
    this.notify();
  };

  clearItems: UseHistoryManagerReturn['clearItems'] = () => {
    this.history = [];
    this.messageIdCounter = 0;
    this.lastMessageId = 0;
    // Contract completion (U-29): SessionSwitchHost documents clearItems as
    // clearing the command history AND the visible transcript.
    // 契約の完成（U-29）: SessionSwitchHost は clearItems を「コマンド履歴を消去し、さらに
    // 表示中のトランスクリプトも消去する」ものとして文書化している。
    this.transcript.clear();
    this.notify();
  };

  // 【補足】履歴を一括で入れ替える。mode が 'expand'（折りたたまれた過去履歴の展開）の場合は、
  // 描画側に history-expanded イベントを送って再投影を促す。
  loadHistory: OpenTuiCommandHost['loadHistory'] = (newHistory, mode) => {
    this.history = newHistory;
    for (const item of newHistory)
      this.lastMessageId = Math.max(this.lastMessageId, item.id);
    if (mode === 'expand') this.transcript.append({ type: 'history-expanded' });
    this.notify();
  };

  /** Renderer repaint hint — the cell-diff painter re-renders on `notify`. （描画エンジンへの再描画ヒント。セル差分で描画するペインタは `notify` で再描画する） */
  refreshStatic(): void {
    this.notify();
  }

  // --- pending / btw / debug / session ------------------------------------
  // --- 保留中アイテム / btw / デバッグ / セッション ---
  // 【補足】以下は「フィールドの getter + 更新して notify() する setter」の単純な組が続く。

  get pendingItem(): HistoryItemWithoutId | null {
    return this.pendingItemState;
  }

  setPendingItem: OpenTuiCommandHost['setPendingItem'] = (item) => {
    this.pendingItemState = item;
    this.notify();
  };

  clearPendingState(): void {
    this.pendingItemState = null;
    this.notify();
  }

  get btwItem(): HistoryItemBtw | null {
    return this.btwItemValue;
  }

  setBtwItem: OpenTuiCommandHost['setBtwItem'] = (item) => {
    this.btwItemValue = item;
    this.notify();
  };

  // 【補足】実行中の /btw 問い合わせを AbortController で中断し、表示も消す。
  cancelBtw(): void {
    this.btwAbortControllerRef.current?.abort();
    this.btwAbortControllerRef.current = null;
    this.btwItemValue = null;
    this.notify();
  }

  setDebugMessage(message: string): void {
    this.debugMessageValue = message;
    this.notify();
  }

  get debugMessage(): string {
    return this.debugMessageValue;
  }

  get sessionName(): string | null {
    return this.sessionNameValue;
  }

  setSessionName(name: string | null): void {
    this.sessionNameValue = name;
    this.notify();
  }

  get memoryFileCount(): number {
    return this.memoryFileCountValue;
  }

  setMemoryFileCount(count: number): void {
    this.memoryFileCountValue = count;
    this.notify();
  }

  // --- command-context actions forwarded to the shell ---------------------
  // --- シェルへ転送するコマンドコンテキストの操作 ---

  toggleVimEnabled(): Promise<boolean> {
    return this.deps.toggleVimEnabled();
  }

  reloadCommands(): void | Promise<void> {
    return this.deps.reloadCommands();
  }

  startNewSession(sessionId: string): void {
    this.deps.startNewSession(sessionId);
  }

  get sessionStats(): SessionStatsState {
    return this.deps.getSessionStats();
  }

  addSessionShellAllowlist(commands: readonly string[]): void {
    for (const command of commands) this.sessionShellAllowlist.add(command);
    this.notify();
  }

  dispatchExtensionStateUpdate(action: ExtensionUpdateAction): void {
    this.deps.reduceExtensionState?.(this.extensionsUpdateState, action);
    this.notify();
  }

  /**
   * Extension consent has no renderer in this batch, so it goes through the
   * same bridge the shell auto-denies. The caller awaits `onConfirm` and
   * nothing else, so a request left pending here would wedge the slash
   * gateway for the rest of the session — hence a rejected bridge settles as
   * a denial too.
   *
   * 日本語
   * このバッチでは拡張機能の同意（consent）を描画する UI が無いので、シェルが自動的に拒否する
   * のと同じブリッジを通す。呼び出し側は `onConfirm` だけを待つため、ここで要求が保留のまま
   * 残るとセッションの残り時間ずっとスラッシュコマンドの入口が詰まってしまう。そこで、
   * ブリッジが reject した場合も「拒否」として確定させる。
   *
   * 【補足】`void pending.catch(() => false).then(...)` は、Promise を await せずに
   * 投げっぱなしにする（fire-and-forget）書き方。`void` は「戻り値の Promise を意図的に
   * 無視する」ことを lint に示す。catch で false に変換するので onConfirm は必ず 1 回呼ばれる。
   */
  addConfirmUpdateExtensionRequest(value: ConfirmationRequest): void {
    const pending =
      value.signal || value.isCurrent
        ? this.deps.confirmations.presentAction(value.prompt, {
            signal: value.signal,
            isCurrent: value.isCurrent,
          })
        : this.deps.confirmations.presentAction(value.prompt);
    void pending
      .catch(() => false)
      .then((confirmed) => value.onConfirm(confirmed));
  }

  // --- idle / processing --------------------------------------------------
  // --- アイドル / 処理中 ---
  // 【補足】processing はスラッシュコマンド処理中、streaming はモデル応答のストリーミング中を表す。

  /** No command dispatch or model turn in flight; sampled before dispatch. （コマンドのディスパッチもモデルのターンも実行中でない状態。ディスパッチ前に判定される） */
  isIdle(): boolean {
    return !this.processing && !this.streaming;
  }

  isStreaming(): boolean {
    return this.streaming;
  }

  setIsProcessing(processing: boolean): void {
    this.processing = processing;
    this.notify();
  }

  /** Driven by the app-shell around `livePromptEvents` — not part of the host iface. （app-shell が `livePromptEvents` の前後で切り替える。ホストのインターフェースには含まれない） */
  setStreaming(streaming: boolean): void {
    this.streaming = streaming;
    this.notify();
  }

  // --- confirmation dialogs (delegated to the shell) ----------------------
  // --- 確認ダイアログ（シェルへ委譲） ---
  // 【補足】options の有無で呼び分け、options が無いときは第 2 引数自体を渡さない
  // （undefined を明示的に渡す呼び出しにはしない）。

  presentShellConfirmation(
    commands: readonly string[],
  ): Promise<ShellConfirmationResolution> {
    return this.deps.confirmations.presentShell(commands);
  }

  presentActionConfirmation(
    prompt: ReactNode,
    options?: Pick<
      ConfirmationRequest,
      'signal' | 'isCurrent' | 'allowHistoryScroll'
    >,
  ): Promise<boolean> {
    return options
      ? this.deps.confirmations.presentAction(prompt, options)
      : this.deps.confirmations.presentAction(prompt);
  }

  // --- session switch (implements SessionSwitchHost for session-switch.ts) -
  // --- セッション切り替え（session-switch.ts 向けに SessionSwitchHost を実装） ---
  // 【補足】handleResume / handleBranch は session-switch.ts の関数に this（ホスト自身）を
  // 渡して委譲する。切り替え後のトランスクリプト再構築は resetTranscript で行い、
  // runIsolated で例外を握りつぶしてコミットが取り消されないようにしている。

  resetTranscript(events: OpenTuiStreamEvent[]): void {
    this.runIsolated(() => this.transcript.reset(events));
  }

  handleResume(sessionId: string): Promise<void> {
    return handleResumeSession(this, sessionId);
  }

  handleBranch(name?: string): Promise<void> {
    return handleBranchSession(this, name);
  }
}
