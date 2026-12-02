/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SDK の上位階層（Agent → Browsers → Browser → Tabs / User）の
// プロキシ実装。各メソッドは自前ではブラウザを操作せず、BrowserSdkContext.call() に
// 'tabs.new' や 'browser.user.claimTab' などのコマンド名と引数を渡すだけで、実処理は
// packages/browser-use/src/playwright/playwright-runtime.ts の dispatch() の switch 文で行われる。
// AgentProxy は src/index.ts の createBrowserRuntimeSession() で生成される。
// 【補足】共通パターン:
//   - フィールドは `declare` で型だけ宣言し（TypeScript がクラスフィールドの初期化コードを出力しない）、
//     コンストラクタで Object.defineProperty により読み取り専用プロパティとして定義する。
//   - context は enumerable を付けない（既定で列挙不可）ので、Object.keys・JSON.stringify・
//     REPL での表示に内部オブジェクトが出てこない。【推測】モデルが REPL 出力で内部を覗いたり
//     改変したりできないようにする意図と思われる。
//   - toJSON() は JSON 化されたときの表現（型名と ID だけ）を決める。
import type {
  BrowserHistoryEntry,
  BrowserInfo,
  BrowserUserTabInfo,
  TabInfo,
} from '../core/primitives.js';
import type { BrowserSdkContext } from './context.js';
import { TabProxy } from './tab.js';
import type {
  Browser,
  BrowserAgent,
  BrowserHistoryOptions,
  BrowserTab,
  Browsers,
  BrowserTabs,
  BrowserUser,
  FinalizeTabsOptions,
} from './types.js';

type Args = Record<string, unknown>;

// 【補足】browser.tabs の実装。タブの作成・一覧・取得・選択中タブ取得・後始末（finalize）を行う。
// タブ情報（TabInfo）を受け取ると TabProxy で包んで BrowserTab として返す。
class TabsProxy implements BrowserTabs {
  declare readonly browserId: string;
  declare private readonly context: BrowserSdkContext;

  constructor(context: BrowserSdkContext, browserId: string) {
    Object.defineProperty(this, 'context', { value: context });
    Object.defineProperty(this, 'browserId', { value: browserId });
  }
  async new(): Promise<BrowserTab> {
    return new TabProxy(
      this.context,
      this.browserId,
      await this.context.call<TabInfo>('tabs.new', {
        browserId: this.browserId,
      }),
    );
  }
  list(): Promise<TabInfo[]> {
    return this.context.call<TabInfo[]>('tabs.list', {
      browserId: this.browserId,
    });
  }
  async get(tabId: string): Promise<BrowserTab> {
    return new TabProxy(
      this.context,
      this.browserId,
      await this.context.call<TabInfo>('tabs.get', {
        browserId: this.browserId,
        tabId,
      }),
    );
  }
  async selected(): Promise<BrowserTab | undefined> {
    const info = await this.context.call<TabInfo | null>('tabs.selected', {
      browserId: this.browserId,
    });
    return info == null
      ? undefined
      : new TabProxy(this.context, this.browserId, info);
  }
  // 【補足】作業終了時のタブ整理。keep に指定したタブ（ID 文字列・BrowserTab・TabInfo のどれでも可）を
  // { tabId, status } に正規化して送る。keep が無ければプロパティ自体を送らない
  // （スプレッド構文 `...{}` で「条件付きでプロパティを追加」する TypeScript/JS の定番パターン）。
  // 実処理は playwright-session.ts の finalizeTabs()。
  finalize(options: FinalizeTabsOptions): Promise<void> {
    if (!options || typeof options !== 'object') {
      throw new TypeError('tabs.finalize expects an options object');
    }
    return this.context.call<void>('tabs.finalize', {
      browserId: this.browserId,
      ...(options.keep === undefined
        ? {}
        : {
            keep: options.keep.map(({ tab, status }) => ({
              tabId: typeof tab === 'string' ? tab : tab.id,
              status,
            })),
          }),
    });
  }
}

// 【補足】browser.user の実装。ユーザーが開いているタブの取得・引き取り（claimTab）・履歴検索。
// claimTab の引数は実行時にも型を検査する（モデルが書く JS コードは型チェックされないため）。
class BrowserUserProxy implements BrowserUser {
  declare readonly browserId: string;
  declare private readonly context: BrowserSdkContext;

  constructor(context: BrowserSdkContext, browserId: string) {
    Object.defineProperty(this, 'context', { value: context });
    Object.defineProperty(this, 'browserId', { value: browserId });
  }
  openTabs(): Promise<BrowserUserTabInfo[]> {
    return this.context.call<BrowserUserTabInfo[]>('browser.user.openTabs', {
      browserId: this.browserId,
    });
  }
  async claimTab(tab: string | BrowserUserTabInfo): Promise<BrowserTab> {
    if (typeof tab !== 'string' && (!tab || typeof tab !== 'object')) {
      throw new TypeError(
        'claimTab expects a tab returned by browser.user.openTabs()',
      );
    }
    return new TabProxy(
      this.context,
      this.browserId,
      await this.context.call<TabInfo>('browser.user.claimTab', {
        browserId: this.browserId,
        tab,
      }),
    );
  }
  history(options?: BrowserHistoryOptions): Promise<BrowserHistoryEntry[]> {
    return this.context.call<BrowserHistoryEntry[]>('browser.user.history', {
      browserId: this.browserId,
      ...(options === undefined ? {} : { options }),
    });
  }
}

// 【補足】1 つのブラウザ（接続中の Chrome）を表す。browserId・tabs・user は enumerable にして
// REPL 上で見えるようにし、context だけ隠している。
class BrowserProxy implements Browser {
  declare readonly browserId: string;
  declare readonly tabs: BrowserTabs;
  declare readonly user: BrowserUser;
  declare private readonly context: BrowserSdkContext;

  constructor(context: BrowserSdkContext, info: BrowserInfo) {
    Object.defineProperty(this, 'context', { value: context });
    Object.defineProperty(this, 'browserId', {
      value: info.id,
      enumerable: true,
    });
    Object.defineProperty(this, 'tabs', {
      value: new TabsProxy(context, info.id),
      enumerable: true,
    });
    Object.defineProperty(this, 'user', {
      value: new BrowserUserProxy(context, info.id),
      enumerable: true,
    });
  }
  documentation(): Promise<string> {
    return this.context.call<string>('browser.documentation', {
      browserId: this.browserId,
    });
  }
  nameSession(name: string): Promise<void> {
    return this.context.call<void>('browser.nameSession', {
      browserId: this.browserId,
      name,
    });
  }
  toJSON(): Args {
    return { type: 'Browser', browserId: this.browserId };
  }
}

class BrowsersProxy implements Browsers {
  declare private readonly context: BrowserSdkContext;

  constructor(context: BrowserSdkContext) {
    Object.defineProperty(this, 'context', { value: context });
  }
  list(): Promise<BrowserInfo[]> {
    return this.context.call<BrowserInfo[]>('browsers.list', {});
  }
  async get(id: string): Promise<Browser> {
    return new BrowserProxy(
      this.context,
      await this.context.call<BrowserInfo>('browsers.get', { id }),
    );
  }
}

// 【補足】SDK のルート（BrowserAgent の実装）。setupBrowserRuntime() の戻り値としてモデルに渡される。
export class AgentProxy implements BrowserAgent {
  declare readonly browsers: Browsers;

  constructor(context: BrowserSdkContext) {
    Object.defineProperty(this, 'browsers', {
      value: new BrowsersProxy(context),
      enumerable: true,
    });
  }
  toJSON(): Args {
    return { type: 'Agent' };
  }
}
