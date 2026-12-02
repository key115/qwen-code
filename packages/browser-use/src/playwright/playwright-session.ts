/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Playwright と Chrome（拡張機能ブリッジ経由）の接続と、
// 制御中タブの一覧・登録・解放・終了処理を管理する PlaywrightSession を定義する。
// PlaywrightRuntime（playwright-runtime.ts）が 1 つ保持し、タブ関連コマンドを委譲する。
// 主な責務:
//   - start/stop: QwenPlaywrightTransport 経由で chromium.connectOverCDP し、既定コンテキストを得る
//   - openTabs/claimTab: ユーザーのタブを発見し、検証してから制御下に置く（引き取り）
//   - newTab/registerTab: タブを登録し Playwright の Page と対応付け、イベント監視を設置する
//   - finalizeTabs/closeTab/releaseTab: 作業終了時にタブを閉じる・解放する
//   - JS ダイアログの追跡（ブリッジの CDP イベントと Playwright の dialog イベントの対応付け）
// セッション無効化（拡張機能の切断など）時はタブ ID の接頭辞（tabIdPrefix）を作り直し、
// 古い ID を使った呼び出しを STALE_BROWSER_SESSION として検出できるようにしている。
import { randomUUID } from 'node:crypto';

import type {
  Browser,
  BrowserContext,
  CDPSession,
  Page,
} from 'playwright-core';

import type { ChromeBridge } from '../bridge/index.js';
import { BrowserRuntimeError, staleSessionError } from '../core/errors.js';
import type {
  BrowserUserTabInfo,
  FinalizeTabDisposition,
  FinalizeTabStatus,
  TabInfo,
} from '../core/primitives.js';
import { chromium } from './playwright-core-loader.js';
import {
  playwrightTransportAdapter,
  QwenPlaywrightTransport,
} from './qwen-playwright-transport.js';
import {
  consoleLevel,
  orderOpenTabs,
  pageTitle,
  providerTab,
  providerTabs,
  pushBounded,
  record,
  staleTabError,
  withTimeout,
} from './runtime-helpers.js';
import type { DiscoveredTab, ProviderTab, TabState } from './runtime-state.js';

export interface PlaywrightSessionOptions {
  bridge: ChromeBridge;
}

// 【補足】主なフィールド:
// - discoveredTabs: 直近の openTabs() で発見したタブ（claimTab はここにある ID しか受け付けない）
// - tabs: 制御中のタブ（公開 ID → TabState）
// - tabIdPrefix: 現セッションのタブ ID 接頭辞（"tab-<UUID>-"）。無効化のたびに更新する
// - starting / stopping: 進行中の開始・停止処理（多重実行を防ぐために Promise を共有）
// - registration: タブ登録処理を直列化するための Promise チェーン
export class PlaywrightSession {
  private readonly bridge: ChromeBridge;
  private transport: QwenPlaywrightTransport | undefined;
  private browser: Browser | undefined;
  private context: BrowserContext | undefined;
  private readonly discoveredTabs = new Map<string, DiscoveredTab>();
  private readonly tabs = new Map<string, TabState>();
  private tabIdPrefix = newTabIdPrefix();
  private selectedTabId: string | undefined;
  private started = false;
  private stopped = false;
  private starting: Promise<void> | undefined;
  private registration = Promise.resolve();
  private stopping: Promise<void> | undefined;
  private readonly removeEventListener: () => void;
  private readonly removeConnectionListener: () => void;

  // 【補足】コンストラクタではブリッジのイベントを購読する:
  // - Page.javascriptDialogOpening / Closed: ダイアログの開閉を記録（dialogTrace）
  // - qwenBrowser.derivedTabTracked: 制御中タブから開かれた新しいタブ（window.open 等）を
  //   'created'（エージェント所有）として自動登録する
  // また、ブリッジ切断時にはセッションを無効化する。
  constructor(options: PlaywrightSessionOptions) {
    this.bridge = options.bridge;
    this.removeEventListener = this.bridge.onEvent((event) => {
      if (this.stopped) return;
      if (event.method === 'Page.javascriptDialogOpening') {
        for (const tab of this.tabs.values())
          if (tab.providerTabId === event.tabId) traceDialogOpening(tab);
      }
      if (event.method === 'Page.javascriptDialogClosed') {
        for (const tab of this.tabs.values()) {
          if (tab.providerTabId !== event.tabId) continue;
          // While the attach-time block stands no new dialog can have
          // opened behind it, so this close belongs to the blocking one.
          // アタッチ時のブロックが続いている間は、その後ろで新しいダイアログが開くことはない
          // ので、この「閉じた」イベントはブロックしていたダイアログのものである。
          tab.dialogBlocked = false;
          traceDialogClosed(tab);
          // Playwright hands a dialog over on a later turn than the bridge
          // reports its CDP events: the microtask keeps this clear behind an
          // opening delivered from the same drain, and the trace above
          // covers an opening Playwright has not delivered yet.
          // Playwright はブリッジが CDP イベントを報告するより後のターンでダイアログを
          // 引き渡す。マイクロタスク（queueMicrotask）にすることで、同じドレイン（イベント
          // 処理の一巡）で届いた「開いた」イベントより後にこのクリアが実行される。Playwright が
          // まだ引き渡していない「開いた」イベントは、上の trace 処理がカバーする。
          queueMicrotask(() => {
            tab.dialog = undefined;
          });
        }
      }
      if (event.method === 'qwenBrowser.derivedTabTracked') {
        const parent = record(event.params).openerTabId;
        if (
          typeof parent === 'number' &&
          [...this.tabs.values()].some(
            (tab) => tab.providerTabId === parent && !tab.stale,
          )
        ) {
          const tabIdPrefix = this.tabIdPrefix;
          void this.bridge
            .request('tabs.get', { tabId: event.tabId })
            .then(async (value) => {
              if (this.stopped || tabIdPrefix !== this.tabIdPrefix) return;
              const provider = providerTab(value);
              await this.registerTab(provider, 'created', false);
            })
            .catch(() => undefined);
        }
      }
    });
    this.removeConnectionListener = this.bridge.onConnectionChange(
      (connected) => {
        if (!connected && !this.stopped) this.invalidateSession();
      },
    );
  }

  // 【補足】接続を開始する（接続済みなら何もしない）。同時呼び出しでも startInternal() は
  // 1 回だけ実行されるよう Promise を共有し、完了後（成否問わず）に共有を解除して再試行可能にする。
  async start(): Promise<void> {
    if (this.stopped)
      throw new BrowserRuntimeError(
        'NOT_RUNNING',
        'A stopped Browser Use runtime cannot be restarted',
      );
    if (this.started && this.browser?.isConnected()) return;
    const attempt = (this.starting ??= this.startInternal());
    try {
      await attempt;
    } finally {
      if (this.starting === attempt) this.starting = undefined;
    }
  }

  // 【補足】実際の接続処理: 古いトランスポートを閉じる → ブリッジ開始 → 新しいトランスポートで
  // connectOverCDP（noDefaults: Playwright の既定エミュレーション設定を適用しない）→ 既定の
  // BrowserContext を取得。接続待ちの間に停止・切断が起きていないかを確認してから状態を確定し、
  // 失敗時はトランスポートを閉じて後片付けする。
  private async startInternal(): Promise<void> {
    await this.transport?.close();
    this.assertRunning();
    const tabIdPrefix = this.tabIdPrefix;
    await this.bridge.start();
    const transport = new QwenPlaywrightTransport(this.bridge);
    try {
      const browser = await chromium.connectOverCDP(
        playwrightTransportAdapter(transport),
        {
          noDefaults: true,
          timeout: 10_000,
        },
      );
      const context = browser.contexts()[0];
      if (context === undefined)
        throw new BrowserRuntimeError(
          'OPERATION_FAILED',
          'Playwright did not expose the Chrome default context',
        );
      if (this.stopped)
        throw new BrowserRuntimeError(
          'NOT_RUNNING',
          'Browser Use stopped while Playwright was connecting',
        );
      if (tabIdPrefix !== this.tabIdPrefix)
        throw new BrowserRuntimeError(
          'BROWSER_DISCONNECTED',
          'Chrome extension disconnected while Playwright was connecting',
        );
      this.transport = transport;
      this.browser = browser;
      this.context = context;
      this.started = true;
      browser.on('disconnected', () => {
        if (this.browser === browser) this.invalidateSession();
      });
    } catch (error) {
      await transport.close();
      throw error;
    }
  }

  stop(): Promise<void> {
    return (this.stopping ??= this.stopInternal());
  }

  // 【補足】停止処理（1 回だけ）。イベント購読を解除し、進行中の開始・登録処理を待ってから、
  // 接続中なら finalizeTabs([]) でエージェントが作ったタブを閉じ、引き取ったタブを解放する。
  // 最後にトランスポートとブリッジを閉じる。
  private async stopInternal(): Promise<void> {
    this.stopped = true;
    this.removeEventListener();
    this.removeConnectionListener();
    await this.starting?.catch(() => undefined);
    await this.registration;
    if (this.bridge.isConnected()) {
      await this.finalizeTabs([]).catch(() => undefined);
    }
    await this.transport?.close();
    this.invalidateSession();
    await this.bridge.stop();
  }

  private invalidateSession(): void {
    for (const tab of this.tabs.values()) tab.stale = 'session';
    this.tabIdPrefix = newTabIdPrefix();
    this.tabs.clear();
    this.discoveredTabs.clear();
    this.selectedTabId = undefined;
    this.browser = undefined;
    this.context = undefined;
    this.started = false;
  }

  private assertRunning(): void {
    if (this.stopped)
      throw new BrowserRuntimeError(
        'NOT_RUNNING',
        'Browser Use runtime stopped',
      );
  }

  // 【補足】"tab-" で始まるのに現在の接頭辞と一致しない ID は、無効化前の古いセッションの ID。
  isSessionStale(id: string): boolean {
    return id.startsWith('tab-') && !id.startsWith(this.tabIdPrefix);
  }

  async newTab(): Promise<TabInfo> {
    const provider = providerTab(await this.bridge.request('tabs.create'));
    return await this.registerTab(provider, 'created', true);
  }

  async listTabs(): Promise<TabInfo[]> {
    await this.syncDerivedTabs('list');
    return await Promise.all(
      [...this.tabs.values()]
        .filter((tab) => !tab.stale)
        .map(async (tab) => await this.tabInfo(tab)),
    );
  }

  async getTabInfo(id: string): Promise<TabInfo> {
    return await this.tabInfo(this.claimed(id));
  }

  async selectedTabInfo(): Promise<TabInfo | null> {
    const selected =
      this.selectedTabId === undefined
        ? undefined
        : this.tabs.get(this.selectedTabId);
    return selected === undefined || selected.stale
      ? null
      : await this.tabInfo(selected);
  }

  async openTabs(): Promise<BrowserUserTabInfo[]> {
    // The model is told it sees http(s) tabs newest first, so establish that
    // here rather than trusting the relay's order; the discovery records and
    // the returned list are built from the same ordered list.
    // モデルには「http(s) のタブが新しい順に見える」と伝えているので、中継元の順序を信用せず
    // ここでその順序を確立する。発見記録と返す一覧は同じ並べ替え済みリストから作る。
    // 【補足】発見のたびに discoveredTabs を作り直し、ランダムな "open-<UUID>" ID を振る。
    // claimTab() はこの ID でしか引き取れないので、モデルが推測したタブ ID は使えない。
    const providers = orderOpenTabs(
      providerTabs(await this.bridge.request('tabs.queryOpen')),
    );
    this.discoveredTabs.clear();
    return providers.map((provider) => {
      const tab: DiscoveredTab = {
        id: `open-${randomUUID()}`,
        providerTabId: provider.providerTabId,
        title: provider.title,
        url: provider.url,
        ...(provider.lastOpened === undefined
          ? {}
          : { lastOpened: provider.lastOpened }),
        ...(provider.tabGroup === undefined
          ? {}
          : { tabGroup: provider.tabGroup }),
      };
      this.discoveredTabs.set(tab.id, tab);
      return {
        id: tab.id,
        title: tab.title,
        url: tab.url,
        ...(tab.lastOpened === undefined ? {} : { lastOpened: tab.lastOpened }),
        ...(tab.tabGroup === undefined ? {} : { tabGroup: tab.tabGroup }),
      };
    });
  }

  // 【補足】ユーザーのタブを引き取る。安全のため次をすべて確認する（fail closed）:
  //   1. ID が直近の openTabs() の結果にある（なければ TAB_NOT_GRANTED）
  //   2. 渡されたタイトル/URL が発見時と一致する（なければ STALE_TAB）
  //   3. Chrome 上の現在のタイトル/URL も発見時から変わっていない（なければ STALE_TAB）
  //   4. 未制御のタブなら、レンダラーが応答するか（ダイアログで固まっていないか）を検査
  // その後 registerTab(…, 'claimed') で登録する。
  async claimTab(value: unknown): Promise<TabInfo> {
    const supplied = typeof value === 'string' ? { id: value } : record(value);
    const id = typeof supplied.id === 'string' ? supplied.id : '';
    const discovered = this.discoveredTabs.get(id);
    if (discovered === undefined)
      throw new BrowserRuntimeError(
        'TAB_NOT_GRANTED',
        'The tab must come from a fresh browser.user.openTabs() result',
      );
    if (
      ('title' in supplied && supplied.title !== discovered.title) ||
      ('url' in supplied && supplied.url !== discovered.url)
    )
      throw new BrowserRuntimeError(
        'STALE_TAB',
        'The supplied tab no longer matches the discovery result',
      );
    const current = providerTab(
      await this.bridge.request('tabs.get', {
        tabId: discovered.providerTabId,
      }),
    );
    if (current.title !== discovered.title || current.url !== discovered.url)
      throw new BrowserRuntimeError(
        'STALE_TAB',
        'The Chrome tab changed after discovery; list open tabs again',
      );
    // A tab this session already controls must never be released by a probe
    // that its own open dialog leaves unanswered.
    // このセッションが既に制御しているタブを、そのタブ自身が開いたダイアログのせいで応答しない
    // 検査によって解放してしまってはならない（だから制御中のタブは検査しない）。
    const controlled = [...this.tabs.values()].some(
      (tab) => tab.providerTabId === current.providerTabId && !tab.stale,
    );
    if (!controlled) await this.assertClaimableRenderer(current.providerTabId);
    return await this.registerTab(current, 'claimed', true);
  }

  /**
   * CDP cannot answer a dialog that opened while no Browser Use debugger was
   * attached, and its blocked renderer would only time registration out.
   * Probe first and hand the tab back with an actionable error instead.
   *
   * 日本語
   * Browser Use のデバッガーがアタッチされていない間に開いたダイアログには、CDP では応答
   * できず、ブロックされたレンダラーは登録処理をタイムアウトさせるだけである。そこで先に検査し、
   * 応答しなければタブを返却（解放）して、ユーザーが対処できるエラー（DIALOG_OPEN）を返す。
   * 【補足】検査は Runtime.evaluate で式 '0' を評価するだけの軽い処理で、1 秒以内に応答しなければ
   * ダイアログでブロックされているとみなす。タイムアウト以外のエラーはそのまま再送出する。
   */
  private async assertClaimableRenderer(providerTabId: number): Promise<void> {
    // Attaching stays outside the budget, which times only the renderer.
    // アタッチ処理は時間予算の外に置く。予算で計るのはレンダラーの応答だけである。
    await this.bridge.request('tabs.attach', { tabId: providerTabId });
    try {
      await withTimeout(
        this.bridge.request('cdp.send', {
          tabId: providerTabId,
          method: 'Runtime.evaluate',
          params: { expression: '0', returnByValue: true },
        }),
        ATTACH_PROBE_TIMEOUT_MS,
      );
      return;
    } catch (error) {
      await this.bridge
        .request('tabs.release', { tabId: providerTabId })
        .catch(() => undefined);
      if (
        !(error instanceof BrowserRuntimeError) ||
        error.code !== 'OPERATION_TIMEOUT'
      )
        throw error;
    }
    throw new BrowserRuntimeError(
      'DIALOG_OPEN',
      'The tab is not responding, most likely because it shows a JavaScript dialog that only the user can close. Ask the user to close the dialog in Chrome, then list open tabs and claim the tab again.',
    );
  }

  // 【補足】タブを制御対象として登録する中心処理。手順:
  //   1. 既に登録済み（同じ Chrome タブ ID で有効）なら所有種別・選択状態だけ更新して返す
  //   2. 未登録なら serializeRegistration で直列化し、その中で再度登録済みか確認する
  //      （待っている間に他の呼び出しが登録した可能性があるため。ダブルチェック）
  //   3. transport.registerTab でデバッガーをアタッチし、同じ targetId を持つ Page が
  //      Playwright の 'page' イベントで現れるのを待つ（両方を Promise.all で並行に待つ）
  //   4. フォーカスエミュレーションを有効化（背景タブでもフォーカス依存の処理が動くように）
  //   5. TabState を作り、ページ監視を設置して tabs に追加
  //   6. Runtime.evaluate の応答で、アタッチ前から開いていたダイアログがないか検査
  // 各 await の後で「停止していないか」「セッションが無効化されていないか」を再確認する。
  private async registerTab(
    provider: ProviderTab,
    ownership: 'created' | 'claimed',
    select: boolean,
  ): Promise<TabInfo> {
    this.assertRunning();
    const tabIdPrefix = this.tabIdPrefix;
    const existing = [...this.tabs.values()].find(
      (tab) => tab.providerTabId === provider.providerTabId && !tab.stale,
    );
    if (existing !== undefined) {
      if (ownership === 'created') existing.ownership = 'created';
      if (select) this.selectedTabId = existing.id;
      const info = await this.tabInfo(existing);
      this.assertRunning();
      if (tabIdPrefix !== this.tabIdPrefix) throw staleSessionError();
      return info;
    }
    return await this.serializeRegistration(async () => {
      this.assertRunning();
      if (tabIdPrefix !== this.tabIdPrefix) throw staleSessionError();
      const registered = [...this.tabs.values()].find(
        (tab) => tab.providerTabId === provider.providerTabId && !tab.stale,
      );
      if (registered !== undefined) {
        if (ownership === 'created') registered.ownership = 'created';
        if (select) this.selectedTabId = registered.id;
        const info = await this.tabInfo(registered);
        this.assertRunning();
        if (tabIdPrefix !== this.tabIdPrefix) throw staleSessionError();
        return info;
      }
      const context = this.requireContext();
      const transport = this.requireTransport();
      const targetIdPromise = transport.registerTab(provider.providerTabId);
      const pagePromise = context.waitForEvent('page', {
        timeout: 10_000,
        predicate: async (candidate) =>
          (await pageTargetId(candidate)) === (await targetIdPromise),
      });
      let page: Page;
      try {
        [, page] = await Promise.all([targetIdPromise, pagePromise]);
        this.assertRunning();
        if (tabIdPrefix !== this.tabIdPrefix) throw staleSessionError();
        // noDefaults skips Playwright's focus emulation for background pages.
        // noDefaults を指定すると、Playwright は背景ページ向けのフォーカスエミュレーションを
        // 行わない。そのためここで明示的に有効化する。
        await this.bridge.request('cdp.send', {
          tabId: provider.providerTabId,
          method: 'Emulation.setFocusEmulationEnabled',
          params: { enabled: true },
        });
        this.assertRunning();
        if (tabIdPrefix !== this.tabIdPrefix) throw staleSessionError();
        if (page.isClosed()) throw staleTabError();
      } catch (error) {
        await transport.unregisterTab(provider.providerTabId);
        throw error;
      }
      const tab: TabState = {
        id: `${tabIdPrefix}${randomUUID()}`,
        providerTabId: provider.providerTabId,
        page,
        stale: false,
        logs: [],
        dialogTrace: [],
        fileChoosers: new Map(),
        navigationWaiters: new Map(),
        ownership,
      };
      for (const previous of this.tabs.values()) {
        if (previous.providerTabId !== tab.providerTabId) continue;
        if (previous.ownership === 'created') tab.ownership = 'created';
        this.tabs.delete(previous.id);
      }
      this.installPageObservers(tab, transport);
      this.tabs.set(tab.id, tab);
      if (select) this.selectedTabId = tab.id;
      // Chrome does not replay Page.javascriptDialogOpening for a dialog
      // that was already open when the tab attached, and Playwright never
      // delivers one either — but the modal still blocks the renderer.
      // Probe the fresh target; an unanswered probe gates the tab as
      // DIALOG_OPEN so page operations fail fast instead of hanging.
      //
      // 日本語
      // タブのアタッチ時に既に開いていたダイアログについて、Chrome は
      // Page.javascriptDialogOpening を再送せず、Playwright もそれを引き渡さない。しかし
      // モーダルはレンダラーをブロックし続ける。そこで新しいターゲットを検査し、応答が
      // なければタブを DIALOG_OPEN としてゲートし、ページ操作が固まらず即座に失敗するようにする。
      const blocked = await withTimeout(
        this.bridge.request('cdp.send', {
          tabId: provider.providerTabId,
          method: 'Runtime.evaluate',
          params: { expression: '0', returnByValue: true },
        }),
        ATTACH_PROBE_TIMEOUT_MS,
      ).then(
        () => false,
        (error: unknown) =>
          error instanceof BrowserRuntimeError &&
          error.code === 'OPERATION_TIMEOUT',
      );
      if (blocked) tab.dialogBlocked = true;
      const info = await this.tabInfo(tab);
      this.assertRunning();
      if (tabIdPrefix !== this.tabIdPrefix) throw staleSessionError();
      return info;
    });
  }

  // 【補足】登録処理を 1 つずつ順番に実行する非同期ロック。自分用の「完了したら解決する
  // Promise」を registration に置いてから前の処理を待ち、終わったら release() で次に譲る。
  // Java の ReentrantLock の lock/unlock を Promise で表現したものに近い（再入不可）。
  private async serializeRegistration<T>(
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.registration;
    let release: (() => void) | undefined;
    this.registration = new Promise<void>((resolvePromise) => {
      release = resolvePromise;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release?.();
    }
  }

  // 【補足】Page のイベントを監視し TabState を最新に保つ:
  // - close / crash: タブを無効化（stale='tab'）し、関連リソースを破棄してデバッガーをデタッチ
  // - dialog: 開いたダイアログのハンドルを保存（ブリッジが既に閉じたと報告していれば無視）
  // - framenavigated: メインフレームの遷移でダイアログ状態とスナップショット ref をクリア
  // - console / pageerror: ログを上限付きで蓄積（dev.logs で読み出される）
  private installPageObservers(
    tab: TabState,
    transport: QwenPlaywrightTransport,
  ): void {
    const { page } = tab;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (tab.stale === false) tab.stale = 'tab';
      tab.dialog = undefined;
      tab.dialogTrace.length = 0;
      tab.fileChoosers.clear();
      tab.navigationWaiters.clear();
      if (this.selectedTabId === tab.id) this.selectedTabId = undefined;
      void transport.unregisterTab(tab.providerTabId).catch(() => undefined);
    };
    page.on('close', () => {
      // Detaching a crashed page emits close but must retain cleanup ownership.
      // クラッシュしたページをデタッチすると close も発生するが、後片付けの責任（tabs からの
      // 管理）は保持し続けなければならない（release 済みなら tabs から削除しない）。
      if (!released) this.tabs.delete(tab.id);
      release();
    });
    page.on('crash', release);
    page.on('dialog', (dialog) => {
      // The bridge saw this dialog's CDP events before Playwright delivered
      // it; once it has already reported the dialog closed, caching the
      // handle would leave a phantom that blocks the tab until the next
      // close.
      // ブリッジは Playwright がこのダイアログを引き渡す前に CDP イベントを見ている。
      // ブリッジが既に「閉じた」と報告済みなのにハンドルを保存すると、次に閉じるまでタブを
      // ブロックし続ける幻のダイアログが残ってしまう。
      if (takeDeliveredDialog(tab)) return;
      tab.dialog = dialog;
    });
    page.on('framenavigated', (frame) => {
      // Chrome resolves any open dialog when the main frame navigates away;
      // Playwright also emits framenavigated for subframes. A main-frame
      // navigation also replaces the document, so the refs a snapshot issued
      // for it die with it.
      // メインフレームが別ページへ遷移すると、Chrome は開いているダイアログをすべて解消する。
      // Playwright はサブフレームでも framenavigated を発生させる（だからメインフレームに限定）。
      // メインフレームの遷移はドキュメントも置き換えるので、そのドキュメント向けに
      // スナップショットが発行した ref も一緒に無効になる。
      if (frame !== page.mainFrame()) return;
      tab.dialog = undefined;
      tab.dialogBlocked = false;
      tab.snapshotRefs = undefined;
    });
    page.on('console', (message) => {
      const location = message.location();
      pushBounded(tab.logs, {
        level: consoleLevel(message.type()),
        message: message.text().slice(0, 20_000),
        timestamp: new Date().toISOString(),
        ...(location.url === '' ? {} : { url: location.url }),
      });
    });
    page.on('pageerror', (error) => {
      pushBounded(tab.logs, {
        level: 'error',
        message: error.message.slice(0, 20_000),
        timestamp: new Date().toISOString(),
      });
    });
  }

  // 【補足】制御中タブから派生したタブ（ポップアップ等）をブリッジに問い合わせて同期する。
  // 'list' モード: 未登録の派生タブを 'created' として登録する（セッション無効化系のエラーのみ送出）。
  // 'finalize' モード（停止中）: 登録済みなら 'created' にして後で閉じさせ、未登録なら直接閉じる。
  private async syncDerivedTabs(mode: 'list' | 'finalize'): Promise<void> {
    const providers = providerTabs(
      await this.bridge.request('tabs.queryDerived'),
    );
    const results = await Promise.allSettled(
      providers.map((provider) => {
        if (this.stopped && mode === 'finalize') {
          const tab = [...this.tabs.values()].find(
            (tab) => tab.providerTabId === provider.providerTabId,
          );
          if (tab !== undefined) {
            tab.ownership = 'created';
            return;
          }
          return this.bridge.request('tabs.close', {
            tabId: provider.providerTabId,
          });
        }
        return this.registerTab(provider, 'created', false);
      }),
    );
    const failed = results.find(
      (result): result is PromiseRejectedResult =>
        result.status === 'rejected' &&
        (mode === 'finalize' ||
          (result.reason instanceof BrowserRuntimeError &&
            (result.reason.code === 'STALE_BROWSER_SESSION' ||
              result.reason.code === 'BROWSER_DISCONNECTED'))),
    );
    if (failed !== undefined) throw failed.reason;
  }

  // 【補足】タブ情報を返す。ダイアログ表示中は page.title() が応答しないため、タイトルは null にする。
  private async tabInfo(tab: TabState): Promise<TabInfo> {
    if (tab.stale === 'session') throw staleSessionError();
    if (tab.stale === 'tab' || tab.page.isClosed()) throw staleTabError();
    return {
      id: tab.id,
      title:
        tab.dialog === undefined && tab.dialogBlocked !== true
          ? await pageTitle(tab.page).catch(() => null)
          : null,
      url: tab.page.url() || null,
    };
  }

  // 【補足】タブを閉じる（既に閉じていて STALE_TAB なら成功扱い）。releaseTab は閉じずに
  // 制御だけを手放す（'tabs.release'）点が異なる。どちらも TabState を無効化してデタッチする。
  async closeTab(tab: TabState): Promise<void> {
    const transport = this.requireTransport();
    await this.bridge
      .request('tabs.close', { tabId: tab.providerTabId })
      .catch((error: unknown) => {
        if (
          !(error instanceof BrowserRuntimeError) ||
          error.code !== 'STALE_TAB'
        )
          throw error;
      });
    tab.stale = 'tab';
    this.tabs.delete(tab.id);
    await transport.unregisterTab(tab.providerTabId);
    if (this.selectedTabId === tab.id) this.selectedTabId = undefined;
  }

  // 【補足】作業終了処理（tabs.finalize コマンドと stop() から呼ばれる）。
  // keep で指定されたタブ: 'handoff' はそのまま、'deliverable' は解放して残す。
  // 指定のないタブ: ユーザーから引き取った（claimed）タブは解放、エージェントが作った（created）
  // タブは閉じる。全操作を allSettled で実行し、最初の失敗があれば最後に送出する。
  async finalizeTabs(keep: FinalizeTabDisposition[]): Promise<void> {
    await this.registration;
    const results = await Promise.allSettled([
      this.syncDerivedTabs('finalize'),
    ]);
    await this.registration;
    const dispositions = new Map<string, FinalizeTabStatus>();
    for (const { tabId, status } of keep) {
      if (dispositions.has(tabId)) {
        throw new BrowserRuntimeError(
          'INVALID_ARGUMENT',
          `Tab appears more than once in finalize(): ${tabId}`,
        );
      }
      this.claimed(tabId);
      dispositions.set(tabId, status);
    }
    const operations = [...this.tabs.values()]
      .filter((tab) => tab.stale !== 'session')
      .map(async (tab) => {
        const status = dispositions.get(tab.id);
        if (status === 'handoff') return;
        if (status === 'deliverable' || tab.ownership === 'claimed') {
          await this.releaseTab(tab);
          return;
        }
        await this.closeTab(tab);
      });
    results.push(...(await Promise.allSettled(operations)));
    const failed = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failed !== undefined) throw failed.reason;
  }

  private async releaseTab(tab: TabState): Promise<void> {
    await this.bridge
      .request('tabs.release', { tabId: tab.providerTabId })
      .catch((error: unknown) => {
        if (
          !(error instanceof BrowserRuntimeError) ||
          error.code !== 'STALE_TAB'
        )
          throw error;
      });
    tab.stale = 'tab';
    this.tabs.delete(tab.id);
    await this.transport?.unregisterTab(tab.providerTabId);
    if (this.selectedTabId === tab.id) this.selectedTabId = undefined;
  }

  // 【補足】公開 ID から有効な TabState を取得し、それを選択中タブにする。
  // 無効なら STALE_BROWSER_SESSION / STALE_TAB を投げる。playwright-runtime.ts から多用される。
  claimed(id: string): TabState {
    const tab = this.tabs.get(id);
    if (tab?.stale === 'session') throw staleSessionError();
    if (tab === undefined || tab.stale === 'tab' || tab.page.isClosed())
      throw staleTabError();
    this.selectedTabId = id;
    return tab;
  }

  private requireContext(): BrowserContext {
    if (this.context !== undefined) return this.context;
    throw new BrowserRuntimeError(
      'NOT_RUNNING',
      'The Playwright browser context is unavailable',
    );
  }

  private requireTransport(): QwenPlaywrightTransport {
    if (this.transport !== undefined) return this.transport;
    throw new BrowserRuntimeError(
      'NOT_RUNNING',
      'The Playwright transport is unavailable',
    );
  }
}

// A healthy renderer answers a trivial Runtime.evaluate in milliseconds even
// through the extension relay; a modal dialog blocks it indefinitely.
// 健全なレンダラーは、拡張機能の中継を経由しても単純な Runtime.evaluate に数ミリ秒で応答する。
// モーダルダイアログはそれを無期限にブロックする。
const ATTACH_PROBE_TIMEOUT_MS = 1_000;

function newTabIdPrefix(): string {
  return `tab-${randomUUID()}-`;
}

// 【補足】Page の CDP targetId を一時的な CDP セッションで取得する（registerTab で、
// 新しく現れた Page が登録しようとしているタブかを照合するために使う）。失敗時は undefined。
async function pageTargetId(page: Page): Promise<string | undefined> {
  let session: CDPSession | undefined;
  try {
    session = await page.context().newCDPSession(page);
    const result = record(await session.send('Target.getTargetInfo'));
    const info = record(result.targetInfo);
    return typeof info.targetId === 'string' ? info.targetId : undefined;
  } catch {
    return undefined;
  } finally {
    await session?.detach().catch(() => undefined);
  }
}

// A page shows one dialog at a time, so the bridge's opening and closed
// events and Playwright's deliveries all describe one sequence, and the
// trace pairs them by position. An entry stays until both sides have seen
// it; the bound keeps an opening Playwright never delivers from growing the
// trace forever.
//
// 日本語
// ページは一度に 1 つのダイアログしか表示しないので、ブリッジの「開いた」「閉じた」イベントと
// Playwright の引き渡しはすべて 1 つの系列を表しており、trace はそれらを位置（順番）で対応付ける。
// エントリは両側（ブリッジの閉じた通知と Playwright の引き渡し）が見るまで残る。上限は、
// Playwright が決して引き渡さない「開いた」イベントによって trace が永遠に伸び続けるのを防ぐ。
// 【補足】この仕組みが必要な理由: ブリッジ経由の CDP イベントと Playwright の dialog イベントは
// 届くタイミングが異なり、「既に閉じたダイアログ」を Playwright が後から引き渡すことがあるため。
const MAX_DIALOG_TRACE = 16;

function traceDialogOpening(tab: TabState): void {
  pushBounded(
    tab.dialogTrace,
    { closed: false, delivered: false },
    MAX_DIALOG_TRACE,
  );
}

// A close with no traced opening belongs to a dialog that was already open
// when the tab was attached; it must not be charged to a later dialog.
// 対応する「開いた」記録がない「閉じた」イベントは、タブのアタッチ時に既に開いていた
// ダイアログのものである。後のダイアログに誤って割り当ててはならない。
function traceDialogClosed(tab: TabState): void {
  const entry = tab.dialogTrace.find((item) => !item.closed);
  if (entry !== undefined) {
    entry.closed = true;
    // Playwright delivers a dialog from this same drain one setImmediate
    // turn later, so the entry must stay chargeable through that turn.
    // Retire it once the turn has passed without a delivery: an opening
    // Playwright never delivers would otherwise sit in the trace forever
    // and swallow the charge of every later dialog on this tab.
    // Playwright は同じドレインから届いたダイアログを setImmediate 1 ターン後に引き渡すので、
    // そのターンの間はエントリを割り当て可能なまま残す必要がある。引き渡しのないままその
    // ターンが過ぎたらエントリを退役させる。そうしないと、Playwright が決して引き渡さない
    // 「開いた」記録が trace に永遠に残り、このタブの以後のダイアログの割り当てを横取りしてしまう。
    // 【補足】setImmediate を 2 重にしているのは、1 ターン分の猶予を確実に空けるため。
    setImmediate(() => {
      setImmediate(() => {
        if (entry.delivered) return;
        const index = tab.dialogTrace.indexOf(entry);
        if (index !== -1) tab.dialogTrace.splice(index, 1);
      });
    });
  }
  pruneDialogTrace(tab);
}

// True when the bridge already reported the delivered dialog closed. An
// untraced delivery (its opening arrived before the tab was registered)
// trusts Playwright.
// 引き渡されたダイアログについて、ブリッジが既に「閉じた」と報告済みなら true を返す。
// trace にないダイアログの引き渡し（その「開いた」イベントがタブ登録前に届いた場合）は
// Playwright を信用する（false を返し、ハンドルを保存させる）。
function takeDeliveredDialog(tab: TabState): boolean {
  const entry = tab.dialogTrace.find((item) => !item.delivered);
  if (entry === undefined) return false;
  entry.delivered = true;
  const { closed } = entry;
  pruneDialogTrace(tab);
  return closed;
}

// 【補足】先頭から、閉じた通知と引き渡しの両方が済んだエントリを取り除く。
function pruneDialogTrace(tab: TabState): void {
  while (tab.dialogTrace[0]?.closed && tab.dialogTrace[0]?.delivered)
    tab.dialogTrace.shift();
}
