/**
 * Copyright (c) Microsoft Corporation.
 * Licensed under the Apache License, Version 2.0.
 *
 * Adapted from Playwright's browserModel.ts at revision
 * 350d24a344b07543fdc4014339a7871fd1c1b227.
 */

// 【補足】このファイルの役割: 拡張機能ブリッジ越しに見える「ブラウザ」の CDP セッション構造を
// メモリ上で管理するモデル。qwen-playwright-transport.ts の QwenPlaywrightTransport が保持する。
// Playwright は本来ブラウザ全体に CDP 接続し、Target.attachedToTarget イベントでタブ（ページ）
// を発見してセッション ID で通信する。拡張機能ではタブ単位の chrome.debugger しか使えないため、
// ここで次の 3 種類の擬似セッションを発行・対応付ける:
//   - tabSessions: 登録済みタブごとのルートセッション（"pw-tab-N"）と、その子ターゲット
//     （iframe の OOPIF やワーカーなど。キーは Chrome 側の sessionId）
//   - browserSessions: Target.attachToBrowserTarget で発行するブラウザセッション（"pw-browser-N"）
//   - explicitPageSessions: ブラウザセッションから Target.attachToTarget で明示的に張った
//     ページセッション（"pw-cdp-N"）
// また、タブごとの登録/解除処理を serializeTab() で直列化し、競合を防ぐ。
import type { BridgeEvent, ChromeBridge } from '../bridge/index.js';
import { CDP_REQUEST_TIMEOUT_MS } from '../bridge/protocol.js';

export interface CdpMessage {
  id?: number;
  sessionId?: string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message: string };
}

interface TargetInfo {
  targetId: string;
  type: string;
  title: string;
  url: string;
  attached?: boolean;
  browserContextId?: string;
  [key: string]: unknown;
}

interface TabSession {
  tabId: number;
  sessionId: string;
  targetInfo: TargetInfo;
  childSessions: Map<string, TargetInfo>;
}

interface ExplicitPageSession {
  parentSessionId: string;
  tabSession: TabSession;
  targetInfo: TargetInfo;
  sourceSessionId?: string;
}

// 【補足】ownedTabs はこのモデルがデバッガーをアタッチした（後でデタッチ責任がある）タブ、
// operations はタブ ID ごとの直列化キュー（最後の処理の完了 Promise）、closing は close() の
// 進行中 Promise（設定済みなら以後の登録を拒否する）。
export class BrowserModel {
  private readonly bridge: ChromeBridge;
  private readonly tabSessions = new Map<number, TabSession>();
  private readonly browserSessions = new Set<string>();
  private readonly explicitPageSessions = new Map<
    string,
    ExplicitPageSession
  >();
  private sendToPlaywright: ((message: CdpMessage) => void) | undefined;
  private nextSessionId = 1;
  private readonly ownedTabs = new Set<number>();
  private readonly operations = new Map<number, Promise<void>>();
  private closing: Promise<void> | undefined;

  constructor(bridge: ChromeBridge) {
    this.bridge = bridge;
  }

  connect(send: (message: CdpMessage) => void): void {
    this.sendToPlaywright = send;
  }

  // 【補足】タブを登録（デバッガーをアタッチして Playwright に Target.attachedToTarget を通知）。
  // 失敗したら中途半端な状態を残さないよう releaseTab でデタッチしてから再送出する。
  async registerTab(tabId: number): Promise<TargetInfo> {
    return await this.serializeTab(tabId, async () => {
      this.assertOpen();
      try {
        return (await this.attachTab(tabId)).targetInfo;
      } catch (error) {
        await this.releaseTab(tabId);
        throw error;
      }
    });
  }

  async unregisterTab(tabId: number): Promise<void> {
    await this.serializeTab(tabId, async () => this.releaseTab(tabId));
  }

  close(): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    // A disconnected bridge no longer owns debugger attachments. Never send
    // old cleanup to a replacement connection that may claim the same tabs.
    // 切断されたブリッジはもうデバッガーのアタッチを所有していない。同じタブを引き取るかも
    // しれない新しい接続に、古い後片付け（デタッチ要求）を送ってはならない。
    if (!this.bridge.isConnected()) this.ownedTabs.clear();
    const tabIds = new Set([...this.ownedTabs, ...this.operations.keys()]);
    this.closing = Promise.allSettled(
      [...tabIds].map(async (tabId) => this.unregisterTab(tabId)),
    ).then(() => undefined);
    return this.closing;
  }

  // 【補足】同じタブ ID への操作を Promise チェーンで直列化する（簡易な非同期ミューテックス）。
  // 1. 直前の操作（なければ解決済み Promise）の後ろに operation をつなぐ
  // 2. 成否に関係なく完了する settled を次の操作の待ち合わせ対象として登録する
  // 3. 自分が最後の操作のまま完了したらマップから削除する（メモリリーク防止）
  // 呼び出し元へは operation の結果（失敗も含む）をそのまま返す。
  private serializeTab<T>(
    tabId: number,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.operations.get(tabId) ?? Promise.resolve();
    const result = previous.then(operation);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.operations.set(tabId, settled);
    void settled.then(() => {
      if (this.operations.get(tabId) === settled) this.operations.delete(tabId);
    });
    return result;
  }

  private assertOpen(): void {
    if (this.closing !== undefined)
      throw new Error('Playwright transport is closed');
  }

  private assertOwned(tabId: number): void {
    // qwenBrowser.tabRemoved is handled outside the per-tab queue, so the
    // event can land while either request above is in flight.
    // qwenBrowser.tabRemoved はタブ単位のキューの外で処理されるため、attachTab() 内の
    // 2 つのリクエストのどちらかが実行中にこのイベントが届くことがある。
    if (!this.ownedTabs.has(tabId))
      throw new Error(`Tab ${tabId} was removed during attachment`);
  }

  private async releaseTab(tabId: number): Promise<void> {
    this.detachTab(tabId);
    if (this.ownedTabs.delete(tabId) && this.bridge.isConnected())
      await this.bridge
        .request('tabs.detach', { tabId }, 2_000)
        .catch(() => undefined);
  }

  // 【補足】ブリッジ（拡張機能）から届いたイベントを Playwright 向けの CDP イベントに変換して
  // 転送する。処理の分岐:
  //   - タブ削除/デタッチ: 所有を外し、Playwright に detachedFromTarget を通知
  //   - ダウンロード系: Page.* を Browser.* に名前を変えて転送（Playwright はブラウザレベルで受け取る）
  //   - 子セッションのデタッチ: 子の targetId を付けて通知
  //   - 子ターゲットのアタッチ/デタッチ: childSessions を更新
  //   - その他: 元の sessionId（なければタブのルートセッション）で転送し、同じ出所を共有する
  //     明示的ページセッションにも複製して送る
  async onBridgeEvent(event: BridgeEvent): Promise<void> {
    if (this.closing !== undefined) return;
    if (
      event.method === 'qwenBrowser.tabRemoved' ||
      event.method === 'qwenBrowser.detached'
    ) {
      this.ownedTabs.delete(event.tabId);
      this.detachTab(event.tabId);
      return;
    }
    const tabSession = this.tabSessions.get(event.tabId);
    if (tabSession === undefined) return;
    if (
      event.method === 'Page.downloadWillBegin' ||
      event.method === 'Page.downloadProgress'
    ) {
      this.emit({
        method: event.method.replace('Page.', 'Browser.'),
        params: record(event.params),
      });
      return;
    }
    if (
      event.method === 'qwenBrowser.sessionDetached' &&
      event.sessionId !== undefined
    ) {
      // Playwright's OOPIF teardown looks the frame session up by the child
      // target id, so the event must carry it before the entry is dropped.
      // Playwright の OOPIF（プロセス外 iframe）の後片付けは、子ターゲットの targetId で
      // フレームセッションを探す。そのため、エントリを削除する前にイベントへ targetId を含める。
      const child = tabSession.childSessions.get(event.sessionId);
      tabSession.childSessions.delete(event.sessionId);
      this.detachExplicitSessions(
        (session) =>
          session.tabSession === tabSession &&
          session.sourceSessionId === event.sessionId,
      );
      this.emit({
        sessionId: tabSession.sessionId,
        method: 'Target.detachedFromTarget',
        params: {
          sessionId: event.sessionId,
          ...(child === undefined ? {} : { targetId: child.targetId }),
        },
      });
      return;
    }
    const params = { ...record(event.params) };
    const childSessionId = stringOrUndefined(params.sessionId);
    if (event.method === 'Target.attachedToTarget' && childSessionId) {
      const info = targetInfo(params.targetInfo);
      tabSession.childSessions.set(childSessionId, info);
      params.targetInfo = info;
    }
    if (event.method === 'Target.detachedFromTarget' && childSessionId) {
      tabSession.childSessions.delete(childSessionId);
      this.detachExplicitSessions(
        (session) =>
          session.tabSession === tabSession &&
          session.sourceSessionId === childSessionId,
      );
    }
    const sourceSessionId = event.sessionId;
    const message = {
      sessionId: sourceSessionId || tabSession.sessionId,
      method: event.method,
      params,
    };
    this.emit(message);
    for (const [sessionId, session] of this.explicitPageSessions) {
      if (
        session.tabSession === tabSession &&
        session.sourceSessionId === sourceSessionId
      )
        this.emit({ ...message, sessionId });
    }
  }

  // 【補足】セッション ID からターゲット情報を引く（明示セッション → タブのルート → 子の順に探索）。
  getTargetInfo(sessionId: string | undefined): TargetInfo | undefined {
    if (sessionId === undefined) return undefined;
    const explicit = this.explicitPageSessions.get(sessionId);
    if (explicit !== undefined) return explicit.targetInfo;
    const root = this.findSession(
      (candidate) => candidate.sessionId === sessionId,
    );
    if (root !== undefined) return root.targetInfo;
    for (const session of this.tabSessions.values()) {
      const child = session.childSessions.get(sessionId);
      if (child !== undefined) return child;
    }
    return undefined;
  }

  attachToBrowserTarget(): { sessionId: string } {
    const sessionId = `pw-browser-${this.nextSessionId++}`;
    this.browserSessions.add(sessionId);
    return { sessionId };
  }

  isBrowserSession(sessionId: string): boolean {
    return this.browserSessions.has(sessionId);
  }

  // 【補足】ブラウザセッション配下に、指定 targetId（タブまたは子ターゲット）への明示的な
  // ページセッションを作る。実体は既存のタブ接続を共有し、コマンドはそのタブ経由で送られる。
  attachToTarget(
    parentSessionId: string,
    targetId: string,
  ): { sessionId: string } {
    if (!this.browserSessions.has(parentSessionId))
      throw new Error(`Unknown Playwright browser session: ${parentSessionId}`);
    const target = this.findTarget(targetId);
    if (target === undefined)
      throw new Error(`No controlled tab found for CDP target: ${targetId}`);
    const sessionId = `pw-cdp-${this.nextSessionId++}`;
    this.explicitPageSessions.set(sessionId, {
      parentSessionId,
      ...target,
    });
    return { sessionId };
  }

  detachFromTarget(parentSessionId: string, sessionId: string): void {
    const session = this.explicitPageSessions.get(sessionId);
    if (session?.parentSessionId !== parentSessionId)
      throw new Error(`Unknown Playwright target session: ${sessionId}`);
    this.detachExplicitSessions((candidate) => candidate === session);
  }

  // 【補足】擬似セッション ID 宛ての CDP コマンドを、実際の Chrome タブ ID（と必要なら子の
  // sessionId）に変換し、ブリッジの 'cdp.send' で送る。応答はブリッジの結果をそのまま返す。
  async sendCommand(
    sessionId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const explicit = this.explicitPageSessions.get(sessionId);
    if (explicit !== undefined) {
      return await this.bridge.request(
        'cdp.send',
        {
          tabId: explicit.tabSession.tabId,
          method,
          params,
          ...(explicit.sourceSessionId === undefined
            ? {}
            : { sessionId: explicit.sourceSessionId }),
        },
        CDP_REQUEST_TIMEOUT_MS,
      );
    }
    let session = this.findSession(
      (candidate) => candidate.sessionId === sessionId,
    );
    let childSessionId: string | undefined;
    if (session === undefined) {
      session = this.findSession((candidate) =>
        candidate.childSessions.has(sessionId),
      );
      childSessionId = sessionId;
    }
    if (session === undefined)
      throw new Error(`No tab found for CDP session: ${sessionId}`);
    return await this.bridge.request(
      'cdp.send',
      {
        tabId: session.tabId,
        method,
        params,
        ...(childSessionId === undefined ? {} : { sessionId: childSessionId }),
      },
      CDP_REQUEST_TIMEOUT_MS,
    );
  }

  // 【補足】タブへのアタッチ手順: ownedTabs に追加 → ブリッジに 'tabs.attach'（chrome.debugger の
  // アタッチ）→ Target.getTargetInfo で情報取得 → 擬似ルートセッションを作成して Playwright に
  // Target.attachedToTarget を通知。各 await の後で「閉じられていないか」「途中でタブが
  // 削除されていないか」を再確認する（非同期処理の間に状態が変わり得るため）。
  private async attachTab(tabId: number): Promise<TabSession> {
    const existing = this.tabSessions.get(tabId);
    if (existing !== undefined) return existing;
    this.ownedTabs.add(tabId);
    await this.bridge.request('tabs.attach', { tabId });
    this.assertOpen();
    this.assertOwned(tabId);
    const response = record(
      await this.bridge.request('cdp.send', {
        tabId,
        method: 'Target.getTargetInfo',
        params: {},
      }),
    );
    this.assertOpen();
    this.assertOwned(tabId);
    const info = targetInfo(response.targetInfo);
    const session: TabSession = {
      tabId,
      sessionId: `pw-tab-${this.nextSessionId++}`,
      targetInfo: info,
      childSessions: new Map(),
    };
    this.tabSessions.set(tabId, session);
    this.emit({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: session.sessionId,
        targetInfo: { ...info, attached: true },
        waitingForDebugger: false,
      },
    });
    return session;
  }

  private detachTab(tabId: number): void {
    const session = this.tabSessions.get(tabId);
    if (session === undefined) return;
    this.tabSessions.delete(tabId);
    this.detachExplicitSessions(
      (candidate) => candidate.tabSession === session,
    );
    this.emit({
      method: 'Target.detachedFromTarget',
      params: {
        sessionId: session.sessionId,
        targetId: session.targetInfo.targetId,
      },
    });
  }

  private findSession(
    predicate: (session: TabSession) => boolean,
  ): TabSession | undefined {
    for (const session of this.tabSessions.values()) {
      if (predicate(session)) return session;
    }
    return undefined;
  }

  private findTarget(
    targetId: string,
  ):
    | Pick<ExplicitPageSession, 'tabSession' | 'targetInfo' | 'sourceSessionId'>
    | undefined {
    for (const tabSession of this.tabSessions.values()) {
      if (tabSession.targetInfo.targetId === targetId)
        return { tabSession, targetInfo: tabSession.targetInfo };
      for (const [sourceSessionId, info] of tabSession.childSessions) {
        if (info.targetId === targetId)
          return { tabSession, targetInfo: info, sourceSessionId };
      }
    }
    return undefined;
  }

  private detachExplicitSessions(
    predicate: (session: ExplicitPageSession) => boolean,
  ): void {
    for (const [sessionId, session] of this.explicitPageSessions) {
      if (!predicate(session)) continue;
      this.explicitPageSessions.delete(sessionId);
      this.emit({
        sessionId: session.parentSessionId,
        method: 'Target.detachedFromTarget',
        params: { sessionId, targetId: session.targetInfo.targetId },
      });
    }
  }

  private emit(message: CdpMessage): void {
    this.sendToPlaywright?.(message);
  }
}

function targetInfo(value: unknown): TargetInfo {
  const info = record(value);
  if (
    typeof info.targetId !== 'string' ||
    typeof info.type !== 'string' ||
    typeof info.title !== 'string' ||
    typeof info.url !== 'string' ||
    (info.browserContextId !== undefined &&
      (typeof info.browserContextId !== 'string' ||
        info.browserContextId === ''))
  )
    throw new Error('Chrome extension returned invalid target information');
  // CDP omits this field for the default context; Playwright requires an id.
  // CDP は既定のコンテキストではこのフィールドを省略するが、Playwright は ID を必須とする。
  return {
    ...info,
    browserContextId: info.browserContextId ?? 'qwen-default-context',
  } as TargetInfo;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {};
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}
