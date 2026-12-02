/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * CDP browser-level emulation layer for the Plan C "CDP tunnel" (issue #5626).
 *
 * A CDP client connects to the daemon's `/cdp`
 * WebSocket expecting a browser-level CDP endpoint, but behind the tunnel is a
 * single real tab driven via `chrome.debugger` (page-level only). This class
 * synthesizes the missing browser-level topology so puppeteer connects and gets
 * one page:
 *
 *   - a two-level `tab` -> `page` target tree, and
 *   - the recursive `Target.setAutoAttach` handshake puppeteer's
 *     `ExtensionTransport` relies on.
 *
 * Browser-domain commands are answered locally; page-domain commands (tagged
 * with the page session id) are forwarded to the real tab via
 * {@link CdpEmulatorCallbacks.forwardToTab}, and tab events are re-tagged with
 * the page session id on the way back via {@link CdpBrowserEmulator.emitTabEvent}.
 *
 * See `packages/chrome-extension/docs/06-plan-c-cdp-tunnel.md`.
 */

// 【補足】このファイルの役割: Plan C「CDP トンネル」（issue #5626）のブラウザレベル CDP エミュレーター。
// puppeteer などの CDP クライアントは `/cdp` に「ブラウザ全体」の CDP エンドポイントを期待して接続するが、
// トンネルの先にあるのは `chrome.debugger` で操作する実タブ 1 つ（ページレベルのみ）である。
// そこでこのクラスが、ブラウザレベルの構造（tab → page の 2 階層ターゲット、Target.setAutoAttach の
// 再帰的ハンドシェイク）を合成して返し、puppeteer から「ページが 1 つあるブラウザ」に見せかける。
// - ブラウザ／タブ系のコマンド: ここでローカルに応答する。
// - ページセッション宛てのコマンド: CdpEmulatorCallbacks.forwardToTab（実装は ./cdp-reverse-link.ts）で実タブへ転送。
// - 実タブのイベント: emitTabEvent() でページセッション ID を付け直して puppeteer へ返す。
// 生成元: ./cdp-ws.ts の attachCdpClient()。

/** A CDP JSON-RPC frame on the wire (either direction). （通信路上を流れる CDP の JSON-RPC フレーム（送受信どちらも）） */
// 【補足】id 付きはコマンド／応答、id 無しで method 付きはイベント。sessionId は対象セッション
// （ブラウザレベルは無し）を示す。プロパティがすべて任意（`?`）なのは、1 つの型で両方向・全種別を表すため。
export interface CdpFrame {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** Hooks the tunnel wires into the emulator. （トンネル側がエミュレーターに接続するフック群） */
export interface CdpEmulatorCallbacks {
  /** Send a CDP reply or event back to the puppeteer client. （CDP の応答やイベントを puppeteer クライアントへ送り返す） */
  reply(frame: CdpFrame): void;
  /** Optional diagnostic sink (e.g. unhandled browser-level CDP commands). （任意の診断用出力先。例: 未対応のブラウザレベル CDP コマンド） */
  log?(line: string): void;
  /**
   * Run a page-domain command on the real tab (reverse WS -> extension
   * `chrome.debugger.sendCommand`). Resolves with the CDP `result`, or rejects
   * with a `{ code, message }`-shaped error.
   *
   * 日本語
   * ページ系ドメインのコマンドを実タブで実行する（逆方向 WS → 拡張機能の `chrome.debugger.sendCommand`）。
   * CDP の `result` で解決するか、`{ code, message }` 形式のエラーで reject する。
   */
  forwardToTab(
    method: string,
    params: Record<string, unknown> | undefined,
  ): Promise<unknown>;
}

/** Stable synthetic ids for the single tab/page this tunnel exposes. （このトンネルが公開する唯一のタブ／ページ用の、固定の合成 ID） */
// 【補足】TAB_SESSION_ID はブラウザレベルの setAutoAttach で、PAGE_SESSION_ID はタブセッション上の
// 再帰的 setAutoAttach で puppeteer に通知される。明示的な Target.attachToTarget では
// `qwen-cdp-page-session-<連番>` が別途発行される。
const TAB_TARGET_ID = 'qwen-cdp-tab';
const PAGE_TARGET_ID = 'qwen-cdp-page';
const TAB_SESSION_ID = 'qwen-cdp-tab-session';
const PAGE_SESSION_ID = 'qwen-cdp-page-session';
// Must match CDP_PROTOCOL_VERSION in packages/chrome-extension/src/background/cdp-bridge.ts.
// packages/chrome-extension/src/background/cdp-bridge.ts の CDP_PROTOCOL_VERSION と一致させる必要がある。
const CDP_PROTOCOL_VERSION = '1.3';

/** CDP error code for "command failed" (matches Chrome's generic server error). （「コマンド失敗」を表す CDP エラーコード。Chrome の汎用サーバーエラーと同じ値） */
const SERVER_ERROR = -32000;

// 【補足】実タブの情報。アタッチ前は空で、合成 targetInfo には 'about:blank' 等のプレースホルダーが入る。
export interface CdpTabInfo {
  /** Current URL of the real tab (best-effort; refined once the page loads). （実タブの現在の URL。ベストエフォートで、ページ読み込み後に更新される） */
  url?: string;
  /** Current title of the real tab. （実タブの現在のタイトル） */
  title?: string;
}

// 【補足】状態:
//  - attachedPageSessions: 明示的 Target.attachToTarget で発行したページセッション ID の集合。
//  - autoAttachActive: タブセッション上の setAutoAttach が有効か（PAGE_SESSION_ID へのイベント配信可否）。
//  - pageSessionDetached: PAGE_SESSION_ID が明示的に detach されたか（以後のコマンドを拒否する）。
//  - droppedTabEvents: 配信先が無く破棄したタブイベント数（診断ログ用）。
export class CdpBrowserEmulator {
  private readonly attachedPageSessions = new Set<string>();
  private nextPageSessionId = 1;
  private autoAttachActive = false;
  private pageSessionDetached = false;
  private droppedTabEvents = 0;

  constructor(
    private readonly cb: CdpEmulatorCallbacks,
    private tab: CdpTabInfo = {},
  ) {}

  /**
   * Refresh the synthetic tab/page targetInfo (url/title) once the extension
   * acks `cdp_attach`, so puppeteer's `page.url()`/`page.title()` reflect the
   * real page rather than the `about:blank` placeholder used before attach.
   *
   * 日本語
   * 拡張機能が `cdp_attach` に応答した時点で、合成した tab/page の targetInfo（url/title）を更新する。
   * これにより puppeteer の `page.url()`/`page.title()` が、アタッチ前に使う `about:blank` の
   * プレースホルダーではなく実ページの値を返す。
   */
  // 【補足】CdpReverseLink.attach() の成功時に呼ばれる。スプレッド構文 `{ ...a, ...b }` で既存値に上書きマージする。
  setTabInfo(info: CdpTabInfo): void {
    this.tab = { ...this.tab, ...info };
  }

  // 【補足】tabTargetInfo / pageTargetInfo: CDP の TargetInfo を合成して返す。
  // 戻り値の型注釈を省略しており、TypeScript がオブジェクトリテラルから型を推論する。
  private tabTargetInfo() {
    return {
      targetId: TAB_TARGET_ID,
      type: 'tab',
      title: this.tab.title ?? 'tab',
      url: this.tab.url ?? 'about:blank',
      attached: false,
      canAccessOpener: false,
    };
  }

  private pageTargetInfo() {
    return {
      targetId: PAGE_TARGET_ID,
      type: 'page',
      title: this.tab.title ?? 'page',
      url: this.tab.url ?? 'about:blank',
      attached: false,
      canAccessOpener: false,
    };
  }

  /**
   * Handle one frame from the puppeteer client. Browser/tab-domain frames are
   * answered locally; page-session frames are forwarded to the real tab.
   *
   * 日本語
   * puppeteer クライアントから届いたフレームを 1 つ処理する。ブラウザ／タブ系のフレームはローカルで
   * 応答し、ページセッション宛てのフレームは実タブへ転送する。
   *
   * 【補足】sessionId によって 4 つに分岐する:
   *  1. sessionId 無し → ブラウザレベル。switch で個別に合成応答。
   *  2. TAB_SESSION_ID → タブセッション。setAutoAttach で PAGE_SESSION_ID を通知、他は空応答。
   *  3. PAGE_SESSION_ID または attachToTarget で発行したセッション → forwardToTab で実タブへ転送。
   *  4. それ以外 → 「Unknown CDP session」エラー。
   * 呼び出し元は cdp-ws.ts の ws.on('message')。`return this.cb.reply(...)` は reply の戻り値（void）を
   * そのまま返して処理を終える書き方。
   */
  async handleFromClient(frame: CdpFrame): Promise<void> {
    const { id, method, params, sessionId } = frame;

    // ── browser-level (no sessionId): synthesize the browser topology ──
    // ── ブラウザレベル（sessionId 無し）: ブラウザの構造を合成する ──
    if (!sessionId) {
      switch (method) {
        case 'Browser.getVersion':
          return this.cb.reply({
            id,
            result: {
              protocolVersion: CDP_PROTOCOL_VERSION,
              product: 'QwenCDPTunnel/1.0',
              revision: '@qwen',
              userAgent: 'QwenCDPTunnel',
              jsVersion: 'unknown',
            },
          });
        case 'Target.getBrowserContexts':
          return this.cb.reply({ id, result: { browserContextIds: [] } });
        case 'Target.setDiscoverTargets':
          this.cb.reply({
            method: 'Target.targetCreated',
            params: { targetInfo: this.tabTargetInfo() },
          });
          this.cb.reply({
            method: 'Target.targetCreated',
            params: { targetInfo: this.pageTargetInfo() },
          });
          return this.cb.reply({ id, result: {} });
        case 'Target.setAutoAttach':
          // browser level attaches the tab session (the page session is
          // attached on the recursive setAutoAttach against the tab session).
          // ブラウザレベルではタブセッションをアタッチする（ページセッションは、タブセッションに対する
          // 再帰的な setAutoAttach でアタッチされる）。
          this.cb.reply({
            method: 'Target.attachedToTarget',
            params: {
              targetInfo: this.tabTargetInfo(),
              sessionId: TAB_SESSION_ID,
              waitingForDebugger: false,
            },
          });
          return this.cb.reply({ id, result: {} });
        case 'Target.getTargets':
          return this.cb.reply({
            id,
            result: {
              targetInfos: [this.tabTargetInfo(), this.pageTargetInfo()],
            },
          });
        case 'Target.getTargetInfo':
          return this.cb.reply({
            id,
            result: { targetInfo: this.pageTargetInfo() },
          });
        case 'Target.getDevToolsTarget':
          // Known and deliberately unsupported: the tunnel exposes a single real
          // tab, not a DevTools frontend target, so there is nothing to return.
          // Handled explicitly (not via `default:`) so the empty ack is not
          // logged as an unsupported-method coverage gap.
          //
          // 日本語
          // 既知かつ意図的に未対応: トンネルが公開するのは実タブ 1 つで、DevTools フロントエンドの
          // ターゲットではないため、返すものが無い。`default:` に任せず明示的に扱っているのは、
          // 空応答が「未対応メソッド（カバレッジの穴）」としてログに出ないようにするため。
          return this.cb.reply({ id, result: {} });
        // Target mutations the tunnel cannot perform: behind it is ONE tab the
        // user already has open, so there is nothing to create, close, or
        // isolate. These must not fall through to the empty ack below — a CDP
        // client reads `targetId` out of the createTarget result and then waits
        // for a target that never appears, so a fake success turns "open a new
        // page" into a protocol timeout instead of an immediate refusal.
        //
        // 日本語
        // トンネルでは実行できないターゲット変更系: 背後にあるのはユーザーが既に開いているタブ 1 つ
        // なので、作成・クローズ・分離するものが無い。これらを下の空応答に落としてはならない —
        // CDP クライアントは createTarget の結果から `targetId` を読み、決して現れないターゲットを
        // 待ち続けるため、偽の成功を返すと「新しいページを開く」が即時の拒否ではなく
        // プロトコルタイムアウトになってしまう。
        case 'Target.createTarget':
        case 'Target.closeTarget':
        case 'Target.createBrowserContext':
        case 'Target.disposeBrowserContext':
          return this.cb.reply({
            id,
            error: {
              code: SERVER_ERROR,
              message: `${method} is not supported by the CDP tunnel: it drives a single existing tab`,
            },
          });
        // 【補足】明示的なアタッチ。PAGE_TARGET_ID のときだけ受け付け、毎回新しいセッション ID を発行して
        // attachedPageSessions に登録する。以後そのセッション宛てのコマンドは実タブへ転送され、
        // タブイベントもそのセッションへ複製配信される（emitTabEvent 参照）。
        case 'Target.attachToTarget': {
          const targetId = params?.['targetId'];
          if (targetId !== PAGE_TARGET_ID) {
            return this.cb.reply({
              id,
              error: {
                code: SERVER_ERROR,
                message: `Cannot attach to target: ${String(targetId)}`,
              },
            });
          }
          const attachedSessionId = `qwen-cdp-page-session-${this.nextPageSessionId++}`;
          this.attachedPageSessions.add(attachedSessionId);
          this.cb.reply({
            method: 'Target.attachedToTarget',
            params: {
              targetInfo: this.pageTargetInfo(),
              sessionId: attachedSessionId,
              waitingForDebugger: false,
            },
          });
          return this.cb.reply({
            id,
            result: { sessionId: attachedSessionId },
          });
        }
        case 'Target.detachFromTarget': {
          const attachedSessionId = params?.['sessionId'];
          if (attachedSessionId === PAGE_SESSION_ID) {
            // The auto-attach session is only live after the tab-session
            // handshake; detaching it stops event delivery and reports the
            // teardown, so a client that switches to explicit-attach-only mode
            // does not keep receiving events on a session it believes is gone.
            //
            // 日本語
            // 自動アタッチのセッションはタブセッションのハンドシェイク後にだけ有効になる。それを detach
            // するとイベント配信を止めて切り離しを通知する。これにより、明示アタッチのみのモードへ
            // 切り替えたクライアントが、もう無いと思っているセッションでイベントを受け取り続けずに済む。
            if (this.autoAttachActive) {
              this.autoAttachActive = false;
              this.pageSessionDetached = true;
              this.cb.reply({
                method: 'Target.detachedFromTarget',
                params: {
                  sessionId: PAGE_SESSION_ID,
                  targetId: PAGE_TARGET_ID,
                },
              });
            }
            // Without a prior handshake the session was never announced, so
            // there is no detachedFromTarget to emit, and PAGE_SESSION_ID
            // stays a valid lazy-attach command route (cdp-reverse-link.ts).
            // Deliberately asymmetric with the auto-attach path, where detach
            // ends both events and commands: see the setAutoAttach note.
            //
            // 日本語
            // 事前のハンドシェイクが無ければセッションは一度も通知されていないので、送るべき
            // detachedFromTarget は無く、PAGE_SESSION_ID は遅延アタッチのコマンド経路
            // （cdp-reverse-link.ts）として有効なまま残る。detach がイベントとコマンドの両方を終わらせる
            // 自動アタッチ経路とは意図的に非対称にしている: setAutoAttach の注記を参照。
          } else if (
            typeof attachedSessionId === 'string' &&
            this.attachedPageSessions.delete(attachedSessionId)
          ) {
            this.cb.reply({
              method: 'Target.detachedFromTarget',
              params: {
                sessionId: attachedSessionId,
                targetId: PAGE_TARGET_ID,
              },
            });
          } else {
            return this.cb.reply({
              id,
              error: {
                code: SERVER_ERROR,
                message: `Unknown CDP session: ${String(attachedSessionId)}`,
              },
            });
          }
          return this.cb.reply({ id, result: {} });
        }
        default:
          // TODO(#5626): return SERVER_ERROR once the emulator covers every
          // browser-level command a CDP client sends. Until then the
          // empty-result ack keeps puppeteer from hanging on optional commands;
          // surface the unknown ones so the coverage gap stays visible.
          //
          // 日本語
          // TODO(#5626): CDP クライアントが送るブラウザレベルのコマンドをエミュレーターがすべて
          // 網羅したら SERVER_ERROR を返すようにする。それまでは空の結果で応答し、puppeteer が
          // 任意コマンドで固まらないようにする。未知のものはログに出し、カバレッジの穴を見えるようにしておく。
          this.cb.log?.(
            `qwen serve: /cdp unsupported browser-level CDP method: ${method ?? '(none)'}`,
          );
          return this.cb.reply({ id, result: {} });
      }
    }

    // ── tab session: recursive auto-attach mints the page session ──
    // ── タブセッション: 再帰的な自動アタッチでページセッションを発行する ──
    if (sessionId === TAB_SESSION_ID) {
      if (method === 'Target.setAutoAttach') {
        this.autoAttachActive = params?.['autoAttach'] !== false;
        // autoAttach:false pauses event delivery on PAGE_SESSION_ID but keeps
        // its command forwarding alive (lazy-attach compat); only
        // detachFromTarget ends both.
        // autoAttach:false は PAGE_SESSION_ID へのイベント配信を一時停止するが、コマンド転送は
        // 生かしておく（遅延アタッチとの互換性）。両方を終わらせるのは detachFromTarget だけ。
        if (this.autoAttachActive) {
          this.pageSessionDetached = false;
          this.cb.reply({
            method: 'Target.attachedToTarget',
            sessionId: TAB_SESSION_ID,
            params: {
              targetInfo: this.pageTargetInfo(),
              sessionId: PAGE_SESSION_ID,
              waitingForDebugger: false,
            },
          });
        }
        return this.cb.reply({ id, sessionId, result: {} });
      }
      // ack other tab-session commands (e.g. Runtime.runIfWaitingForDebugger).
      // タブセッション宛ての他のコマンド（例: Runtime.runIfWaitingForDebugger）は空応答で受理する。
      return this.cb.reply({ id, sessionId, result: {} });
    }

    // ── page session: forward to the real tab via the extension ──
    // PAGE_SESSION_ID forwarding works without a prior setAutoAttach handshake
    // because the lazy-attach path (cdp-reverse-link.ts) sends page commands
    // directly. After an explicit detachFromTarget the session is rejected,
    // matching Chrome's "Unknown session" behavior.
    //
    // 日本語
    // ── ページセッション: 拡張機能経由で実タブへ転送する ──
    // 遅延アタッチ経路（cdp-reverse-link.ts）はページコマンドを直接送るため、PAGE_SESSION_ID への
    // 転送は事前の setAutoAttach ハンドシェイク無しでも動く。明示的な detachFromTarget の後は
    // そのセッションを拒否し、Chrome の「Unknown session」挙動に合わせる。
    if (sessionId === PAGE_SESSION_ID && this.pageSessionDetached) {
      return this.cb.reply({
        id,
        sessionId,
        error: {
          code: SERVER_ERROR,
          message: `Unknown CDP session: ${sessionId}`,
        },
      });
    }
    if (
      sessionId === PAGE_SESSION_ID ||
      this.attachedPageSessions.has(sessionId)
    ) {
      try {
        const result = await this.cb.forwardToTab(method ?? '', params);
        return this.cb.reply({ id, sessionId, result });
      } catch (err) {
        const e = err as { code?: number; message?: string; data?: unknown };
        return this.cb.reply({
          id,
          sessionId,
          error: {
            code: e.code ?? SERVER_ERROR,
            message: e.message ?? 'CDP forward failed',
            data: e.data,
          },
        });
      }
    }

    // unknown session — return a CDP error rather than a fake-success `{}`, so a
    // command to a stale/unrecognized session surfaces instead of silently
    // no-op'ing (which puppeteer would read as success with no effect).
    //
    // 日本語
    // 未知のセッション — 偽の成功 `{}` ではなく CDP エラーを返す。古い／認識できないセッション宛ての
    // コマンドを黙って何もしない扱いにすると、puppeteer は「効果の無い成功」と解釈してしまうため、
    // 問題が表面化するようにする。
    return this.cb.reply({
      id,
      sessionId,
      error: {
        code: SERVER_ERROR,
        message: `Unknown CDP session: ${sessionId ?? '(none)'}`,
      },
    });
  }

  /**
   * Re-emit a CDP event that arrived from the real tab (via the extension) on
   * every page session this tunnel has minted: the auto-attach `PAGE_SESSION_ID`
   * plus each session created by an explicit `Target.attachToTarget`.
   *
   * This mirrors Chrome's per-session delivery — each attachment is an
   * independent subscription that gets its own copy of the page's events. The
   * auto-attach session only receives events after the `Target.setAutoAttach`
   * handshake on the tab session, so a client that uses only explicit
   * `Target.attachToTarget` does not pay for a duplicate stream it never
   * listens to. A client that deliberately attached twice would see an event
   * twice, exactly as it would against a real browser.
   *
   * 日本語
   * 実タブから（拡張機能経由で）届いた CDP イベントを、このトンネルが発行したすべてのページセッションへ
   * 再送出する: 自動アタッチの `PAGE_SESSION_ID` と、明示的な `Target.attachToTarget` で作られた各セッション。
   *
   * これは Chrome のセッションごとの配信を模倣している — 各アタッチは独立した購読で、ページのイベントの
   * コピーをそれぞれ受け取る。自動アタッチのセッションはタブセッション上の `Target.setAutoAttach`
   * ハンドシェイク後にだけイベントを受け取るので、明示的な `Target.attachToTarget` だけを使う
   * クライアントは、聞きもしない重複ストリームのコストを払わずに済む。意図的に 2 回アタッチした
   * クライアントは、実ブラウザと同じようにイベントを 2 回受け取る。
   *
   * 【補足】呼び出し元は CdpReverseLink.handleEvent()（拡張機能からの `cdp_event` 受信時）。
   * 配信先が 1 つも無いイベントは破棄し、1 件目と 100 件ごとにログを出す。
   */
  emitTabEvent(
    method: string,
    params: Record<string, unknown> | undefined,
  ): void {
    if (this.autoAttachActive) {
      this.cb.reply({ method, params, sessionId: PAGE_SESSION_ID });
    }
    for (const sessionId of this.attachedPageSessions) {
      this.cb.reply({ method, params, sessionId });
    }
    if (!this.autoAttachActive && this.attachedPageSessions.size === 0) {
      this.droppedTabEvents += 1;
      // A one-shot warning hides mid-session regressions; re-log periodically
      // with a running total so the drop stream stays diagnosable.
      // 1 回きりの警告だとセッション途中での退行（regression）が隠れるので、累計付きで定期的に
      // ログを出し直し、破棄が続いていることを診断できるようにする。
      if (this.droppedTabEvents === 1 || this.droppedTabEvents % 100 === 0) {
        this.cb.log?.(
          `qwen serve: /cdp tab event "${method}" dropped (${this.droppedTabEvents} total) — no active page session (lazy-attach clients are command-only until Target.setAutoAttach)`,
        );
      }
    }
  }
}
