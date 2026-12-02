/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Browser Use ランタイムの中核となるコマンドディスパッチャ
// PlaywrightRuntime を定義する。SDK（src/sdk/context.ts の backend.dispatch()）から
// 「メソッド名 + 引数」で呼ばれ、次の順に処理する:
//   1. 停止済みチェック → commandSchemas（core/schemas.ts）で引数を検証
//   2. 必要ならプロファイル選択・セッション開始（PlaywrightSession.start）
//   3. 対象タブを取得し、JS ダイアログ表示中なら DIALOG_OPEN で拒否
//   4. execute() でメソッドごとの処理へ振り分け（locator.* / cua.* / dom_cua.* は別ファイル）
//   5. 例外は errors.ts の sanitizeOperationError 等で安定したエラーコードに変換
// 生成元: src/runtime.ts（ChromeExtensionTransport をブリッジにして生成）。
import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';

import type { Dialog } from 'playwright-core';
import { ZodError } from 'zod';

import {
  ChromeExtensionTransport,
  type ChromeBridge,
  type ChromeExtensionTransportOptions,
} from '../bridge/index.js';
import { DEFAULT_CHROME_DOCUMENTATION } from '../core/chrome-runtime-documentation.js';
import {
  BrowserRuntimeError,
  invalidArguments,
  sanitizeOperationError,
  staleSessionError,
} from '../core/errors.js';
import type {
  BrowserHistoryEntry,
  BrowserInfo,
  DispatchResult,
  FinalizeTabDisposition,
  LogEntry,
} from '../core/primitives.js';
import { commandSchemas, type SupportedCommand } from '../core/schemas.js';
import {
  executeCuaOperation,
  executeDomCuaOperation,
} from './input-operations.js';
import {
  evaluateScript,
  executeLocatorOperation,
} from './locator-operations.js';
import {
  isoTimestamp,
  jsonResult,
  loadState,
  navigationOptions,
  numberArg,
  pageTitle,
  record,
  staleTabError,
  stringArg,
  stringArray,
  timeoutArg,
  timeoutOption,
} from './runtime-helpers.js';
import type { Args, TabState } from './runtime-state.js';
import { captureTabScreenshot } from './screenshot.js';
import { PlaywrightSession } from './playwright-session.js';
import { snapshotTab } from './snapshot.js';

const BROWSER_ID = 'chrome';
// The stable id tab.getJsDialog reports for a dialog that was already open
// when the tab was claimed; it has no Playwright handle to key on.
// タブを引き取った時点で既に開いていたダイアログについて、tab.getJsDialog が報告する固定 ID。
// そのダイアログには ID の紐付け先となる Playwright のハンドルが存在しないため。
// 【補足】以下の定数: アップロード上限（1 回 100MB）、タブごとに保持する待機中リソース
// （ファイル選択・ナビゲーション待ち）の上限、入力後にページのイベント処理を待つ最大時間、
// 入力操作として扱う（実行後にドレイン待ちをする）locator メソッドの集合。
const ATTACH_TIME_DIALOG_ID = 'dialog-open-at-attach';
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_PENDING_TAB_RESOURCES = 100;
const INPUT_DRAIN_TIMEOUT_MS = 250;
const LOCATOR_INPUT_METHODS: ReadonlySet<SupportedCommand> = new Set([
  'locator.click',
  'locator.dblclick',
  'locator.downloadMedia',
  'locator.fill',
  'locator.type',
  'locator.press',
  'locator.selectOption',
  'locator.check',
  'locator.uncheck',
  'locator.setChecked',
]);

export interface PlaywrightRuntimeOptions
  extends ChromeExtensionTransportOptions {
  documentation?: string;
  bridge?: ChromeBridge;
}

// 【補足】ランタイム本体。selectedBrowserId は SDK に見せるブラウザ ID（プロファイル選択後は
// "chrome:<インスタンス ID>"）、profileChosen は接続済みでプロファイルが確定したか、
// dialogIds は Playwright の Dialog オブジェクト → 公開用 ID の対応（WeakMap なので Dialog が
// 不要になれば自動的に GC される）。
export class PlaywrightRuntime {
  private selectedBrowserId = BROWSER_ID;
  private profileChosen = false;
  private stopped = false;

  private readonly bridge: ChromeBridge;
  private readonly documentationText: string;
  private readonly session: PlaywrightSession;
  private sessionName: string | undefined;
  private readonly dialogIds = new WeakMap<Dialog, string>();

  constructor(options: PlaywrightRuntimeOptions = {}) {
    this.bridge = options.bridge ?? new ChromeExtensionTransport(options);
    this.documentationText =
      options.documentation ?? DEFAULT_CHROME_DOCUMENTATION;
    this.session = new PlaywrightSession({ bridge: this.bridge });
  }

  get browserId(): string {
    return this.selectedBrowserId;
  }

  async start(): Promise<void> {
    await this.session.start();
    this.profileChosen = true;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.session.stop();
  }

  async dispatch(method: string, input: unknown): Promise<DispatchResult> {
    if (this.stopped)
      throw new BrowserRuntimeError(
        'NOT_RUNNING',
        'Browser Use runtime stopped',
      );
    // commandSchemas is a plain object literal: an own-property check keeps
    // inherited Object.prototype keys from bypassing the UNKNOWN_METHOD guard.
    // commandSchemas は普通のオブジェクトリテラルなので、自身のプロパティかを確認することで、
    // 継承された Object.prototype のキー（例: 'toString'）が UNKNOWN_METHOD の防御をすり抜けるのを防ぐ。
    const schema = Object.hasOwn(commandSchemas, method)
      ? commandSchemas[method as SupportedCommand]
      : undefined;
    if (schema === undefined)
      throw new BrowserRuntimeError(
        'UNKNOWN_METHOD',
        `Unknown browser method: ${method}`,
      );
    let args: Args;
    try {
      args = schema.parse(input) as Args;
    } catch (error) {
      if (error instanceof ZodError) throw invalidArguments(method, error);
      throw error;
    }
    // 【補足】browsers.list / browsers.get はプロファイル対応ブリッジ（bridge.profiles /
    // selectProfile を持つ）なら特別扱いする。list は全プロファイルを列挙し、get は接続先
    // プロファイルを選んでから start() し、接続できた後で初めてそれを自分の ID として確定する。
    let tab: TabState | undefined;
    let requested: string | undefined;
    try {
      if (
        typeof args.tabId === 'string' &&
        this.session.isSessionStale(args.tabId)
      )
        throw staleSessionError();
      if (method === 'browsers.list' && this.bridge.profiles !== undefined) {
        return (await this.bridge.profiles()).map((profile) => ({
          ...this.browserInfo(),
          id: `chrome:${profile.extensionInstanceId}`,
          name:
            profile.profileName ?? `Chrome · ${profile.extensionInstanceId}`,
        }));
      }
      if (
        method === 'browsers.get' &&
        this.bridge.selectProfile !== undefined
      ) {
        const id = stringArg(args, 'id');
        this.bridge.selectProfile(id);
        if (!this.profileChosen && id.startsWith('chrome:')) requested = id;
      }
      await this.start();
      if (requested !== undefined) {
        // A profile becomes this runtime's id only once it connected; this
        // rejects when a concurrent start bound another profile first.
        // プロファイルは接続できて初めてこのランタイムの ID になる。並行する start が先に別の
        // プロファイルを結び付けていた場合、この呼び出しは例外を投げる。
        this.bridge.selectProfile?.(requested);
        this.selectedBrowserId = requested;
      }
      tab =
        typeof args.tabId === 'string'
          ? this.session.claimed(args.tabId)
          : undefined;
      if (tab !== undefined) assertDialogAllows(method, tab);
      const result = await this.execute(method as SupportedCommand, args);
      return result;
    } catch (error) {
      if (tab?.stale === 'session') throw staleSessionError();
      if (error instanceof BrowserRuntimeError) throw error;
      // The pinned playwright-core client renders a closed target as a plain
      // Error (only TimeoutError sets `name`), and evaluate-channel text
      // fails closed by design, so a tab that closed or crashed while the
      // command ran cannot be classified from the error itself. Decide it
      // from the tab's own state, which the page observers keep current.
      //
      // 日本語
      // 固定版 playwright-core のクライアントは閉じたターゲットを普通の Error として表す
      // （name を設定するのは TimeoutError だけ）。また evaluate チャネルのテキストは設計上
      // fail closed（分類しない）なので、コマンド実行中にタブが閉じた・クラッシュしたことは
      // エラー自体からは判別できない。そこで、ページの監視処理が最新に保っているタブ自身の
      // 状態から判断する。
      if (tab !== undefined && (tab.stale === 'tab' || tab.page.isClosed()))
        throw staleTabError();
      throw sanitizeOperationError(method, error);
    }
  }

  // 【補足】検証済みの引数でメソッドを実行する巨大な switch。ブラウザ/タブ管理は
  // PlaywrightSession、ナビゲーション等は Playwright の Page API、スクリーンショットは
  // screenshot.ts、スナップショットは snapshot.ts、locator/cua/dom_cua は各ファイルに委譲する。
  private async execute(
    method: SupportedCommand,
    args: Args,
  ): Promise<DispatchResult> {
    switch (method) {
      case 'browsers.list':
        try {
          await this.bridge.request('ping');
          return [this.browserInfo()];
        } catch (error) {
          if (
            error instanceof BrowserRuntimeError &&
            error.code === 'BROWSER_DISCONNECTED'
          )
            return [];
          throw error;
        }
      case 'browsers.get':
        this.assertBrowserSelector(stringArg(args, 'id'));
        await this.bridge.request('ping');
        return this.browserInfo();
      case 'browser.documentation':
        this.assertBrowser(stringArg(args, 'browserId'));
        return this.documentation();
      case 'browser.nameSession': {
        this.assertBrowser(stringArg(args, 'browserId'));
        const name = stringArg(args, 'name');
        await this.bridge.request('session.name', { name });
        this.sessionName = name;
        return null;
      }
      case 'browser.user.openTabs':
        this.assertBrowser(stringArg(args, 'browserId'));
        return await this.session.openTabs();
      case 'browser.user.claimTab':
        this.assertBrowser(stringArg(args, 'browserId'));
        return await this.session.claimTab(args.tab);
      case 'browser.user.history':
        this.assertBrowser(stringArg(args, 'browserId'));
        return await this.history(args.options);
      case 'tabs.new':
        this.assertBrowser(stringArg(args, 'browserId'));
        return await this.session.newTab();
      case 'tabs.list':
        this.assertBrowser(stringArg(args, 'browserId'));
        return await this.session.listTabs();
      case 'tabs.get':
        this.assertBrowser(stringArg(args, 'browserId'));
        return await this.session.getTabInfo(stringArg(args, 'tabId'));
      case 'tabs.selected':
        this.assertBrowser(stringArg(args, 'browserId'));
        return await this.session.selectedTabInfo();
      case 'tabs.finalize':
        this.assertBrowser(stringArg(args, 'browserId'));
        await this.session.finalizeTabs(
          Array.isArray(args.keep)
            ? (args.keep as FinalizeTabDisposition[])
            : [],
        );
        return null;
      case 'tab.goto': {
        const tab = this.tab(args);
        const url = stringArg(args, 'url');
        // Navigating the user's real Chrome to a file:// or chrome:// URL
        // would hand local file and browser-internal content to the page
        // reads on this tab. Redirects stay the browser's business.
        // ユーザーの実際の Chrome を file:// や chrome:// の URL へ移動させると、ローカル
        // ファイルやブラウザ内部の内容を、このタブ上のページ読み取り操作に渡してしまう
        // （セキュリティ上の制限）。リダイレクトはブラウザに任せる。
        if (!/^https?:/i.test(url))
          throw new BrowserRuntimeError(
            'INVALID_ARGUMENT',
            'Only http(s) URLs can be navigated',
          );
        await tab.page.goto(url);
        return null;
      }
      case 'tab.url':
        return this.tab(args).page.url();
      case 'tab.title':
        return await pageTitle(this.tab(args).page);
      case 'tab.back':
        await this.tab(args).page.goBack({
          waitUntil: 'commit',
          timeout: 30_000,
        });
        return null;
      case 'tab.forward':
        await this.tab(args).page.goForward({
          waitUntil: 'commit',
          timeout: 30_000,
        });
        return null;
      case 'tab.reload':
        await this.tab(args).page.reload();
        return null;
      case 'tab.close':
        await this.session.closeTab(this.tab(args));
        return null;
      case 'tab.screenshot':
        return await captureTabScreenshot(this.tab(args), args, this.bridge);
      case 'tab.getJsDialog': {
        const tab = this.tab(args);
        const dialog = tab.dialog;
        if (dialog !== undefined)
          return {
            dialogId: this.dialogId(dialog),
            type: dialog.type(),
            message: dialog.message(),
            defaultPrompt: dialog.defaultValue(),
          };
        // A dialog already open when the tab was claimed is known only
        // through the blocked renderer: Chrome replays neither its opening
        // event nor its text. Serve a handle so the tab is not stuck behind
        // DIALOG_OPEN; the runtime reports it as an alert with an empty
        // message and resolves it through CDP.
        //
        // 日本語
        // タブを引き取った時点で既に開いていたダイアログは、ブロックされたレンダラーを通じて
        // しか分からない: Chrome はそのダイアログが開いたイベントもテキストも再通知しない。
        // タブが DIALOG_OPEN のまま動けなくならないようハンドルを提供し、ランタイムはそれを
        // 空メッセージの alert として報告し、CDP 経由で解決する。
        if (tab.dialogBlocked === true)
          return {
            dialogId: ATTACH_TIME_DIALOG_ID,
            type: 'alert',
            message: '',
            defaultPrompt: '',
          };
        return null;
      }
      case 'tab.dialog.accept': {
        const tab = this.tab(args);
        if (tab.dialog === undefined && tab.dialogBlocked === true) {
          await this.handleAttachTimeDialog(tab, args, true);
          return null;
        }
        const dialog = this.requireDialog(tab, args);
        try {
          await dialog.accept(
            typeof args.promptText === 'string' ? args.promptText : undefined,
          );
        } finally {
          // A rejection means the dialog is already gone (handled in Chrome
          // or resolved by navigation), so the cached dialog must be
          // cleared either way — but only while it still names this dialog.
          // reject された場合はダイアログが既に無くなっている（Chrome 上で処理された、または
          // ナビゲーションで解消された）ので、どちらの場合もキャッシュしたダイアログを消す。
          // ただし、それがまだこのダイアログを指している場合に限る（別の新しいダイアログを消さない）。
          if (tab.dialog === dialog) {
            tab.dialog = undefined;
            tab.dialogBlocked = false;
          }
        }
        return null;
      }
      case 'tab.dialog.dismiss': {
        const tab = this.tab(args);
        if (tab.dialog === undefined && tab.dialogBlocked === true) {
          await this.handleAttachTimeDialog(tab, args, false);
          return null;
        }
        const dialog = this.requireDialog(tab, args);
        try {
          await dialog.dismiss();
        } finally {
          if (tab.dialog === dialog) {
            tab.dialog = undefined;
            tab.dialogBlocked = false;
          }
        }
        return null;
      }
      case 'dev.logs':
        return jsonResult(this.readLogs(this.tab(args), args));
      case 'playwright.domSnapshot':
        return await snapshotTab(this.tab(args));
      case 'playwright.evaluate':
        return jsonResult(
          await evaluateScript(
            this.tab(args).page,
            stringArg(args, 'script'),
            timeoutArg(args),
          ),
        );
      case 'playwright.waitForEvent':
        return await this.waitForEvent(this.tab(args), args);
      case 'fileChooser.setFiles':
        await this.setChooserFiles(this.tab(args), args);
        return null;
      case 'playwright.waitForURL':
        await this.tab(args).page.waitForURL(
          stringArg(args, 'url'),
          navigationOptions(args),
        );
        return null;
      case 'playwright.expectNavigation.begin':
        return this.beginNavigationWait(this.tab(args), args);
      case 'playwright.expectNavigation.wait':
        await this.finishNavigationWait(this.tab(args), args);
        return null;
      case 'playwright.expectNavigation.cancel':
        this.tab(args).navigationWaiters.delete(stringArg(args, 'waiterId'));
        return null;
      case 'playwright.waitForLoadState':
        await this.tab(args).page.waitForLoadState(
          loadState(args.state),
          timeoutOption(args),
        );
        return null;
      case 'playwright.waitForTimeout':
        await this.tab(args).page.waitForTimeout(numberArg(args, 'timeoutMs'));
        return null;
      // 【補足】locator.* / dom_cua.* / cua.* は接頭辞で各実装へ振り分ける。入力を伴う操作は
      // executeInput() で包み、実行後にページのイベント処理が一巡するのを短時間待つ。
      default:
        if (method.startsWith('locator.')) {
          const tab = this.tab(args);
          return LOCATOR_INPUT_METHODS.has(method)
            ? await this.executeInput(tab, async () =>
                executeLocatorOperation(method, args, tab),
              )
            : await executeLocatorOperation(method, args, tab);
        }
        if (method.startsWith('dom_cua.')) {
          const tab = this.tab(args);
          return method === 'dom_cua.get_visible_dom'
            ? await executeDomCuaOperation(method, args, tab)
            : await this.executeInput(tab, async () =>
                executeDomCuaOperation(method, args, tab),
              );
        }
        if (method.startsWith('cua.')) {
          const tab = this.tab(args);
          return await this.executeInput(tab, async () =>
            executeCuaOperation(method, args, tab),
          );
        }
        throw new BrowserRuntimeError(
          'UNKNOWN_METHOD',
          `Unknown browser method: ${method}`,
        );
    }
  }

  // 【補足】入力操作を実行した後、ページ内で setTimeout(0) を 1 回待つ（＝入力で発生した
  // イベントハンドラーやタスクを処理させる「ドレイン」）。最大 250ms で打ち切る。
  // ダイアログが開いた・ページが閉じた場合は評価できないので待たない。
  // 【推測】直後の読み取り操作が入力の結果を反映した状態を見られるようにするための処理。
  private async executeInput(
    tab: TabState,
    action: () => Promise<DispatchResult>,
  ): Promise<DispatchResult> {
    const result = await action();
    if (tab.dialog !== undefined || tab.page.isClosed()) return result;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Evaluation can wait for the next document's context during navigation.
      // ナビゲーション中は、評価が次のドキュメントのコンテキストを待ち続けることがある（だから上限時間と競わせる）。
      await Promise.race([
        tab.page.evaluate(
          () =>
            new Promise<void>((resolve) => globalThis.setTimeout(resolve, 0)),
        ),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, INPUT_DRAIN_TIMEOUT_MS);
        }),
      ]);
    } catch {
      // Input already succeeded. Page-owned timers or a lost context can break
      // this auxiliary drain without making the input safe to retry.
      // 入力自体は既に成功している。ページ側のタイマーやコンテキストの消失がこの補助的な
      // ドレイン処理を失敗させることはあるが、だからといって入力を再試行してよいことには
      // ならない（二重入力になる）ので、エラーは無視する。
    } finally {
      clearTimeout(timer);
    }
    return result;
  }

  // 【補足】ブリッジに 'history.query' を送り閲覧履歴を取得する。日時は ISO 文字列に正規化して
  // 送り、返ってきた信頼できない値は型を確認して BrowserHistoryEntry に整形する。
  private async history(value: unknown): Promise<BrowserHistoryEntry[]> {
    const options = record(value);
    const entries = await this.bridge.request('history.query', {
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(options.queries === undefined ? {} : { queries: options.queries }),
      ...(options.from === undefined
        ? {}
        : { from: isoTimestamp(options.from) }),
      ...(options.to === undefined ? {} : { to: isoTimestamp(options.to) }),
    });
    if (!Array.isArray(entries))
      throw new BrowserRuntimeError(
        'OPERATION_FAILED',
        'Chrome extension returned an invalid history list',
      );
    return entries.map((entry) => {
      const item = record(entry);
      return {
        url: typeof item.url === 'string' ? item.url : '',
        title: typeof item.title === 'string' ? item.title : null,
        dateVisited:
          typeof item.dateVisited === 'string' ? item.dateVisited : '',
      };
    });
  }

  // 【補足】dev.logs の実装。タブに蓄積したコンソールログをレベル・部分文字列で絞り込み、
  // 新しい方から limit 件（既定 100）を返す。'warning' は 'warn' に読み替える。
  private readLogs(tab: TabState, args: Args): LogEntry[] {
    const levels = Array.isArray(args.levels)
      ? new Set(
          args.levels.map((level) => (level === 'warning' ? 'warn' : level)),
        )
      : undefined;
    const filter = typeof args.filter === 'string' ? args.filter : undefined;
    const limit = typeof args.limit === 'number' ? args.limit : 100;
    const result = tab.logs
      .filter(
        (entry) =>
          (levels === undefined || levels.has(entry.level)) &&
          (filter === undefined ||
            entry.message.includes(filter) ||
            entry.url?.includes(filter) === true),
      )
      .slice(-limit);
    return result;
  }

  private dialogId(dialog: Dialog): string {
    let id = this.dialogIds.get(dialog);
    if (id === undefined) {
      id = `dialog-${randomUUID()}`;
      this.dialogIds.set(dialog, id);
    }
    return id;
  }

  // A dialog known only through the attach-time probe has no Playwright
  // handle; accept or dismiss it over CDP and release the gate either way —
  // a failure means the modal is already gone.
  // アタッチ時の検査でしか分からないダイアログには Playwright のハンドルがない。CDP の
  // Page.handleJavaScriptDialog で受諾/却下し、成否に関係なくゲート（dialogBlocked）を解除する。
  // 失敗はモーダルが既に無くなっていることを意味するため。
  private async handleAttachTimeDialog(
    tab: TabState,
    args: Args,
    accept: boolean,
  ): Promise<void> {
    if (stringArg(args, 'dialogId') !== ATTACH_TIME_DIALOG_ID)
      throw new BrowserRuntimeError(
        'NOT_FOUND',
        'The JavaScript dialog is stale or unknown',
      );
    try {
      await this.bridge.request('cdp.send', {
        tabId: tab.providerTabId,
        method: 'Page.handleJavaScriptDialog',
        params: {
          accept,
          ...(typeof args.promptText === 'string'
            ? { promptText: args.promptText }
            : {}),
        },
      });
    } finally {
      tab.dialogBlocked = false;
    }
  }

  private requireDialog(tab: TabState, args: Args): Dialog {
    if (
      tab.dialog !== undefined &&
      this.dialogIds.get(tab.dialog) === stringArg(args, 'dialogId')
    )
      return tab.dialog;
    throw new BrowserRuntimeError(
      'NOT_FOUND',
      'The JavaScript dialog is stale or unknown',
    );
  }

  // 【補足】filechooser / download イベントを待つ。filechooser は後で setFiles できるよう
  // ランダムな ID で FileChooser をタブに保存し、その ID を返す（JS ハンドルを SDK 側へ
  // 直接渡せないため ID で間接参照する設計）。download は開始の確認だけで、保存先は返さない。
  private async waitForEvent(
    tab: TabState,
    args: Args,
  ): Promise<DispatchResult> {
    const timeout = timeoutArg(args);
    if (args.event === 'filechooser') {
      const chooser = await tab.page.waitForEvent('filechooser', { timeout });
      const chooserId = `chooser-${randomUUID()}`;
      setBounded(
        tab.fileChoosers,
        chooserId,
        chooser,
        MAX_PENDING_TAB_RESOURCES,
      );
      return { chooserId, multiple: chooser.isMultiple() };
    }
    await tab.page.waitForEvent('download', { timeout });
    return {};
  }

  private async setChooserFiles(tab: TabState, args: Args): Promise<void> {
    const chooserId = stringArg(args, 'chooserId');
    const chooser = tab.fileChoosers.get(chooserId);
    if (chooser === undefined)
      throw new BrowserRuntimeError(
        'NOT_FOUND',
        'The file chooser is stale or unknown',
      );
    await chooser.setFiles(await this.uploadFiles(args.files), {
      timeout: timeoutArg(args),
    });
    tab.fileChoosers.delete(chooserId);
  }

  // 【補足】expectNavigation(action) の 3 段階 API の実装（SDK 側が begin → action 実行 →
  // wait（失敗時は cancel）の順に呼ぶ）。begin で先に waitForNavigation を仕掛けておくことで、
  // クリック直後に起きる速いナビゲーションも取りこぼさない。waiter.catch で未処理の
  // Promise 拒否（unhandled rejection）警告を防ぎ、実際の失敗は finishNavigationWait の await で拾う。
  private beginNavigationWait(tab: TabState, args: Args): string {
    const id = `navigation-${randomUUID()}`;
    const options = {
      timeout: timeoutArg(args),
      waitUntil: loadState(args.waitUntil),
      ...(typeof args.url === 'string' ? { url: args.url } : {}),
    } as const;
    const waiter = tab.page.waitForNavigation(options);
    waiter.catch(() => undefined);
    setBounded(tab.navigationWaiters, id, waiter, MAX_PENDING_TAB_RESOURCES);
    return id;
  }

  private async finishNavigationWait(tab: TabState, args: Args): Promise<void> {
    const id = stringArg(args, 'waiterId');
    const waiter = tab.navigationWaiters.get(id);
    if (waiter === undefined)
      throw new BrowserRuntimeError(
        'NOT_FOUND',
        'The navigation waiter is stale or unknown',
      );
    try {
      await waiter;
    } finally {
      tab.navigationWaiters.delete(id);
    }
  }

  // 【補足】アップロード対象パスの検証: 絶対パスであること、realpath で実在を確認（シンボリック
  // リンクも実体に解決）、通常ファイルであること、合計 100MB 以下であること。
  private async uploadFiles(value: unknown): Promise<string[]> {
    const paths = stringArray(value);
    let totalBytes = 0;
    const files: string[] = [];
    for (const path of paths) {
      if (!isAbsolute(path))
        throw new BrowserRuntimeError(
          'INVALID_ARGUMENT',
          'Upload paths must be absolute',
        );
      const resolved = await realpath(path).catch(() => undefined);
      if (resolved === undefined)
        throw new BrowserRuntimeError(
          'INVALID_ARGUMENT',
          `Upload path does not exist: ${path}`,
        );
      const info = await stat(resolved);
      if (!info.isFile())
        throw new BrowserRuntimeError(
          'INVALID_ARGUMENT',
          `Upload path is not a file: ${path}`,
        );
      totalBytes += info.size;
      if (totalBytes > MAX_UPLOAD_BYTES)
        throw new BrowserRuntimeError(
          'INVALID_ARGUMENT',
          `Uploads are limited to ${MAX_UPLOAD_BYTES} bytes per call`,
        );
      files.push(resolved);
    }
    return files;
  }

  private tab(args: Args): TabState {
    return this.session.claimed(stringArg(args, 'tabId'));
  }

  private assertBrowser(id: string): void {
    if (id !== this.browserId)
      throw new BrowserRuntimeError(
        'NOT_FOUND',
        'No Chrome browser exists for the supplied id',
      );
  }

  private assertBrowserSelector(id: string): void {
    // dispatch already had a profile-aware bridge validate the id.
    // プロファイル対応のブリッジなら、dispatch の中で既に ID を検証させている。
    if (this.bridge.selectProfile !== undefined) return;
    if (id !== this.browserId && id !== 'extension')
      throw new BrowserRuntimeError(
        'NOT_FOUND',
        'No Chrome browser exists for the supplied id',
      );
  }

  private browserInfo(): BrowserInfo {
    return {
      id: this.browserId,
      name:
        this.sessionName === undefined
          ? 'Chrome'
          : `Chrome · ${this.sessionName}`,
      type: 'extension',
      family: 'chrome',
    };
  }

  private documentation(): string {
    return this.documentationText;
  }
}

// 【補足】ダイアログゲート。JS ダイアログ（alert/confirm/prompt）表示中はページが応答しない
// ため、タイムアウトまで待たせずに DIALOG_OPEN で即座に失敗させる。ダイアログの確認・処理、
// タブを閉じる、URL・ログの読み取りなど、ダイアログ中でも安全な操作だけは許可する。
function assertDialogAllows(method: string, tab: TabState): void {
  if (
    (tab.dialog === undefined && tab.dialogBlocked !== true) ||
    method === 'tabs.get' ||
    method === 'tab.getJsDialog' ||
    method === 'tab.dialog.accept' ||
    method === 'tab.dialog.dismiss' ||
    method === 'tab.close' ||
    method === 'tab.url' ||
    method === 'dev.logs' ||
    method === 'playwright.expectNavigation.cancel'
  )
    return;
  throw new BrowserRuntimeError(
    'DIALOG_OPEN',
    'A JavaScript dialog is open; call tab.getJsDialog() and accept or dismiss it before continuing',
  );
}

// 【補足】上限付きの Map 追加。Map は挿入順を保持するので、上限を超えたら最古（先頭）の
// キーを 1 つ削除する（簡易な FIFO）。
function setBounded<Key, Value>(
  map: Map<Key, Value>,
  key: Key,
  value: Value,
  limit: number,
): void {
  map.set(key, value);
  if (map.size <= limit) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}
