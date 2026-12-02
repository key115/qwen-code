/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Reverse link for the Plan C "CDP tunnel" (issue #5626).
 *
 * Bridges a {@link CdpBrowserEmulator} (browser-level CDP to a puppeteer client
 * over `/cdp`) to the Chrome extension's reverse `/acp` WebSocket. Page-domain
 * commands the emulator can't answer are forwarded to the real tab as
 * `cdp_command` frames; the extension runs them and replies with `cdp_result`,
 * and tab `cdp_event`s are re-tagged onto the page session by the emulator.
 *
 * One link is bound to ONE extension `/acp` connection (single daemon = single
 * extension = single browser). The `/acp` WS layer owns the socket and feeds
 * inbound `cdp_*` frames back into the link.
 *
 * See `packages/chrome-extension/docs/06-plan-c-cdp-tunnel.md`.
 */

// 【補足】このファイルの役割: Plan C「CDP トンネル」（issue #5626）の逆方向リンク（reverse link）。
// CdpBrowserEmulator（./cdp-browser-emulator.ts）が自分で答えられないページ系 CDP コマンドを、
// `cdp_command` フレームとして拡張機能の `/acp` WebSocket に送り、`cdp_result` で返る結果を
// id で突き合わせて（correlation）Promise を解決する。タブの `cdp_event` はエミュレーターへ渡す。
// - 生成: ./cdp-ws.ts の attachCdpClient()（`/cdp` 接続ごとに 1 つ）。
// - 受信フレームの投入: 拡張機能の `/acp` WS 層（acp-http/index.ts）→ CdpBridgeEndpoint.routeInbound
//   （cdp-ws.ts が差し替えたもの）→ handleInbound()。
// - 最初のページ系コマンドで遅延的に `cdp_attach` を送り、拡張機能に chrome.debugger をアタッチさせる。
// 送受信するフレーム型（daemon ⇄ extension の独自プロトコル）もここで定義している。

import type { CdpBrowserEmulator } from './cdp-browser-emulator.js';

/** Outbound `cdp_*` frame types (daemon -> extension). （送信用 `cdp_*` フレームの種別。デーモン → 拡張機能） */
// 【補足】実際には受信側（extension -> daemon）の種別（attached/result/event/detach）も含む一覧。
// `as const` は各値をリテラル型（'cdp_attach' など）として固定し、オブジェクトを読み取り専用にする
// TypeScript の構文（Java の enum 定数に近い使い方）。
export const CDP_FRAME_TYPES = {
  /** Ask the extension to `chrome.debugger.attach` the active tab. （拡張機能に、アクティブタブへ `chrome.debugger.attach` するよう依頼する） */
  attach: 'cdp_attach',
  /** Ack from the extension that the tab is attached. （タブへのアタッチが完了したことを示す拡張機能からの応答 ack） */
  attached: 'cdp_attached',
  /** A page-domain CDP command to run on the real tab. （実タブで実行するページ系ドメインの CDP コマンド） */
  command: 'cdp_command',
  /** The result (or error) of a `cdp_command`, correlated by `id`. （`cdp_command` の結果（またはエラー）。`id` で対応付ける） */
  result: 'cdp_result',
  /** A CDP event emitted by the real tab. （実タブが発行した CDP イベント） */
  event: 'cdp_event',
  /** The tab/debugger detached (user opened DevTools, page crashed, …). （タブ／デバッガーが切り離された（ユーザーが DevTools を開いた、ページがクラッシュした等）） */
  detach: 'cdp_detach',
  /**
   * Tell the extension to release its `chrome.debugger` attachment because the
   * `/cdp` puppeteer client went away (the extension is still connected).
   *
   * 日本語
   * `/cdp` の puppeteer クライアントが居なくなったので、拡張機能に `chrome.debugger` のアタッチを
   * 解放するよう伝える（拡張機能自体はまだ接続中）。
   */
  release: 'cdp_release',
} as const;

/** A `cdp_command` frame the daemon sends to the extension. （デーモンが拡張機能へ送る `cdp_command` フレーム） */
export interface CdpCommandFrame {
  type: 'cdp_command';
  /** Correlation id for the matching `cdp_result`. （対応する `cdp_result` と突き合わせるための ID） */
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

/** A `cdp_attach` frame the daemon sends to the extension. （デーモンが拡張機能へ送る `cdp_attach` フレーム） */
export interface CdpAttachFrame {
  type: 'cdp_attach';
  /** Correlation id for the matching `cdp_attached` ack. （対応する `cdp_attached` 応答と突き合わせるための ID） */
  id: number;
}

/**
 * A `cdp_release` frame the daemon sends when the bound `/cdp` puppeteer client
 * disconnects while the extension is still connected. The extension responds by
 * detaching `chrome.debugger` so the tab doesn't keep Chrome's debugging banner.
 *
 * 日本語
 * 拡張機能が接続中のまま、結び付いた `/cdp` の puppeteer クライアントが切断したときにデーモンが送る
 * `cdp_release` フレーム。拡張機能はこれを受けて `chrome.debugger` をデタッチし、タブに Chrome の
 * デバッグ中バナーが残らないようにする。
 */
export interface CdpReleaseFrame {
  type: 'cdp_release';
}

/** Any outbound frame this link pushes to the extension socket. （このリンクが拡張機能ソケットへ送る全送信フレーム） */
// 【補足】ユニオン型（union type）。`type` プロパティの値で実際の型を判別できる「判別可能なユニオン」
// （discriminated union）で、Java の sealed interface + 実装クラス群に近い。
export type CdpOutboundFrame =
  | CdpCommandFrame
  | CdpAttachFrame
  | CdpReleaseFrame;

/** A `cdp_result` frame the extension sends back for a `cdp_command`. （`cdp_command` に対して拡張機能が返す `cdp_result` フレーム） */
export interface CdpResultFrame {
  type: 'cdp_result';
  id: number;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

/** A `cdp_event` frame the extension forwards from the real tab. （実タブから拡張機能が転送してくる `cdp_event` フレーム） */
export interface CdpEventFrame {
  type: 'cdp_event';
  method: string;
  params?: Record<string, unknown>;
}

/** A `cdp_attached` ack frame from the extension. （拡張機能からの `cdp_attached` 応答フレーム） */
export interface CdpAttachedFrame {
  type: 'cdp_attached';
  id: number;
  /** Best-effort tab metadata for the emulator's synthetic targetInfo. （エミュレーターが合成する targetInfo 用の、ベストエフォートなタブ情報） */
  url?: string;
  title?: string;
  error?: { message?: string };
}

/** A `cdp_detach` frame the extension sends when the debugger goes away. （デバッガーが外れたときに拡張機能が送る `cdp_detach` フレーム） */
export interface CdpDetachFrame {
  type: 'cdp_detach';
  reason?: string;
}

// 【補足】受信（拡張機能 → デーモン）フレームのユニオン型と、型判定前の「候補」型。
type CdpInboundFrame =
  | CdpResultFrame
  | CdpEventFrame
  | CdpAttachedFrame
  | CdpDetachFrame;
type CdpInboundCandidate = { type?: unknown };

/** Sink for pushing one outbound frame down the extension `/acp` socket. （送信フレームを 1 つ拡張機能の `/acp` ソケットへ送る関数の型） */
export type CdpSendToExtension = (frame: CdpOutboundFrame) => void;

/** Default per-command timeout (ms). Puppeteer's protocolTimeout is 180s. （コマンドごとの既定タイムアウト（ミリ秒）。Puppeteer の protocolTimeout は 180 秒） */
// 【補足】puppeteer 側（180 秒）より少し短い 170 秒にすることで、puppeteer が自前でタイムアウトする前に
// デーモン側から原因付きのエラーを返せる。【推測】
const DEFAULT_COMMAND_TIMEOUT_MS = 170_000;
// 【補足】応答待ちが 30 秒を超えたら「まだ待っている」ログを 1 回出す（診断用）。
const COMMAND_PROGRESS_LOG_MS = 30_000;

/** Whether a frame's `type` is one the reverse link consumes (extension -> daemon). （フレームの `type` が、逆方向リンクが処理する種別（拡張機能 → デーモン）かどうか） */
// 【補足】packages/cli/src/serve/acp-http/index.ts でも、`/acp` に届いたメッセージが CDP トンネル宛てかを
// 判別するために使われる（ACP の JSON-RPC 処理に回す前に振り分ける）。
export function isCdpInboundFrameType(type: unknown): boolean {
  return (
    type === CDP_FRAME_TYPES.result ||
    type === CDP_FRAME_TYPES.event ||
    type === CDP_FRAME_TYPES.attached ||
    type === CDP_FRAME_TYPES.detach
  );
}

// 【補足】型ガード（type guard）。戻り値の型 `frame is CdpInboundFrame` により、true のとき呼び出し側で
// frame が CdpInboundFrame として扱われる（Java の instanceof 後のキャストを型システムが自動で行うイメージ）。
function isCdpInboundFrame(
  frame: CdpInboundCandidate,
): frame is CdpInboundFrame {
  return isCdpInboundFrameType(frame.type);
}

// 【補足】応答待ちコマンド 1 件分。Promise の resolve/reject と、タイムアウト用・進捗ログ用のタイマーを保持する。
interface PendingCommand {
  resolve(result: unknown): void;
  reject(err: { code?: number; message?: string; data?: unknown }): void;
  timer: ReturnType<typeof setTimeout>;
  progressTimer?: ReturnType<typeof setTimeout>;
}

/**
 * Bridges a single emulator to a single extension `/acp` connection. Created by
 * the `/cdp` endpoint glue, fed inbound frames by the `/acp` WS layer.
 *
 * 日本語
 * 1 つのエミュレーターと 1 つの拡張機能 `/acp` 接続を橋渡しする。`/cdp` エンドポイントの接続処理
 * （cdp-ws.ts）が生成し、`/acp` WS 層が受信フレームを流し込む。
 *
 * 【補足】状態:
 *  - pending: 応答待ちの `cdp_command`（id → PendingCommand）。
 *  - attached / attachPromise / pendingAttach: 遅延アタッチの状態。同時に複数のコマンドが来ても
 *    attachPromise を共有して `cdp_attach` は 1 回だけ送る。
 *  - disposed: dispose() 後は新規コマンドを受け付けない。
 */
export class CdpReverseLink {
  private emulator: CdpBrowserEmulator | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCommand>();
  private disposed = false;
  private attached = false;
  private attachPromise: Promise<{ url?: string; title?: string }> | undefined;
  /** Resolver for the in-flight `cdp_attach` (if any). （処理中の `cdp_attach` の解決用ハンドラ（あれば）） */
  private pendingAttach: { id: number; pending: PendingCommand } | undefined;
  /** Called when the extension reports the tab detached. （拡張機能がタブのデタッチを報告したときに呼ばれる） */
  onDetach: ((reason: string) => void) | undefined;
  /** Called when lazy `cdp_attach` fails before any page command can run. （ページ系コマンドを実行する前に遅延 `cdp_attach` が失敗したときに呼ばれる） */
  onAttachFailure: ((reason: string) => void) | undefined;

  // 【補足】コンストラクタ引数に `private readonly` を付けると、同名のフィールド宣言と代入を
  // 自動で行う TypeScript の「パラメータプロパティ（parameter properties）」構文。
  constructor(
    private readonly sendToExtension: CdpSendToExtension,
    private readonly commandTimeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS,
    /** Optional diagnostic sink for dropped/unexpected inbound frames. （破棄した／想定外の受信フレームを記録する任意の診断用出力先） */
    private readonly log?: (line: string) => void,
  ) {}

  /** Wire the emulator whose `forwardToTab` this link backs. （このリンクが `forwardToTab` を担うエミュレーターを接続する） */
  bindEmulator(emulator: CdpBrowserEmulator): void {
    this.emulator = emulator;
  }

  /**
   * The {@link CdpEmulatorCallbacks.forwardToTab} implementation: send a
   * `cdp_command` to the extension and await the correlated `cdp_result`.
   *
   * 日本語
   * {@link CdpEmulatorCallbacks.forwardToTab} の実装: 拡張機能へ `cdp_command` を送り、
   * 対応する `cdp_result` を待つ。
   *
   * 【補足】メソッドではなくアロー関数のプロパティにしているのは、`link.forwardToTab` を
   * そのままコールバックとして渡しても `this` が失われないようにするため（cdp-ws.ts で使用）。
   * 手順: (1) 破棄済みなら即エラー (2) 未アタッチなら attach() を待つ (3) 新しい id を採番して
   * pending に登録 (4) `cdp_command` を送信。結果は handleResult() → settleResolve/Reject で返る。
   * エラーは `{ code: -32000, message }`（JSON-RPC 風のエラーオブジェクト）で reject される。
   */
  readonly forwardToTab = async (
    method: string,
    params: Record<string, unknown> | undefined,
  ): Promise<unknown> => {
    if (this.disposed) {
      throw { code: -32000, message: 'CDP tunnel closed' };
    }
    await this.attach();
    return new Promise<unknown>((resolve, reject) => {
      if (this.disposed) {
        reject({ code: -32000, message: 'CDP tunnel closed' });
        return;
      }
      const id = this.nextId++;
      const timer = this.armTimeout(
        id,
        `CDP command id=${id} method=${method} timed out after ${this.commandTimeoutMs}ms`,
      );
      const progressTimer = this.armProgressLog(id, method);
      this.pending.set(id, { resolve, reject, timer, progressTimer });
      try {
        this.log?.(
          `qwen serve: /cdp forwarded command id=${id} method=${method} to extension`,
        );
        this.sendToExtension({
          type: CDP_FRAME_TYPES.command,
          id,
          method,
          params,
        });
      } catch (err) {
        this.settleReject(id, {
          code: -32000,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    });
  };

  /**
   * Ask the extension to attach `chrome.debugger` to the active tab. Resolves
   * once the extension acks `cdp_attached` (or rejects on error/timeout).
   *
   * 日本語
   * 拡張機能に、アクティブタブへ `chrome.debugger` をアタッチするよう依頼する。拡張機能が
   * `cdp_attached` で応答したら解決し、エラーやタイムアウト時は reject する。
   *
   * 【補足】
   *  - 既にアタッチ済みなら空オブジェクトで即解決、進行中なら同じ Promise を返す（多重送信防止）。
   *  - 成功時は emulator.setTabInfo() でタブの url/title をエミュレーターへ伝える。
   *  - 失敗時は onAttachFailure を呼び（cdp-ws.ts が puppeteer ソケットを閉じる）、エラーを再送出する。
   *  - `.finally()` で完了後に attachPromise をクリアし、失敗後の再試行を可能にする。
   *    末尾の `.catch(() => {})` は、この派生 Promise の未処理拒否（unhandled rejection）警告を防ぐため。
   */
  attach(): Promise<{ url?: string; title?: string }> {
    if (this.attached) return Promise.resolve({});
    if (this.attachPromise) return this.attachPromise;
    this.attachPromise = new Promise<{ url?: string; title?: string }>(
      (resolve, reject) => {
        if (this.disposed) {
          reject({ code: -32000, message: 'CDP tunnel closed' });
          return;
        }
        const id = this.nextId++;
        const timer = this.armTimeout(id, 'cdp_attach timed out');
        // Reuse the PendingCommand shape; result carries the tab metadata.
        // PendingCommand と同じ形を流用する。結果にはタブのメタ情報が入る。
        this.pendingAttach = {
          id,
          pending: {
            resolve: (result) =>
              resolve((result ?? {}) as { url?: string; title?: string }),
            reject,
            timer,
          },
        };
        try {
          this.sendToExtension({ type: CDP_FRAME_TYPES.attach, id });
        } catch (err) {
          clearTimeout(timer);
          this.pendingAttach = undefined;
          reject({
            code: -32000,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      },
    ).then(
      (info) => {
        this.emulator?.setTabInfo(info);
        return info;
      },
      (err) => {
        this.attached = false;
        this.onAttachFailure?.(
          err instanceof Error
            ? err.message
            : ((err as { message?: string } | undefined)?.message ??
                String(err)),
        );
        throw err;
      },
    );
    void this.attachPromise
      .finally(() => {
        this.attachPromise = undefined;
      })
      .catch(() => {});
    return this.attachPromise;
  }

  /**
   * Feed one inbound frame from the extension `/acp` socket. Returns true if
   * the frame was consumed by this link (so the WS layer can skip it).
   *
   * 日本語
   * 拡張機能の `/acp` ソケットから届いた受信フレームを 1 つ投入する。このリンクがフレームを処理したら
   * true を返す（WS 層はそれ以上の処理をスキップできる）。
   */
  // 【補足】switch で `frame.type` ごとに分岐すると、各 case 内で frame の型が
  // CdpResultFrame 等に自動で絞り込まれる（narrowing）。
  handleInbound(frame: Record<string, unknown>): boolean {
    if (!isCdpInboundFrame(frame)) return false;
    switch (frame.type) {
      case CDP_FRAME_TYPES.result:
        this.handleResult(frame);
        return true;
      case CDP_FRAME_TYPES.event:
        this.handleEvent(frame);
        return true;
      case CDP_FRAME_TYPES.attached:
        this.handleAttached(frame);
        return true;
      case CDP_FRAME_TYPES.detach:
        this.handleDetach(frame);
        return true;
      default:
        return false;
    }
  }

  private handleResult(frame: CdpResultFrame): void {
    const id = typeof frame.id === 'number' ? frame.id : undefined;
    if (id === undefined) {
      this.log?.('qwen serve: /cdp dropped cdp_result with non-numeric id');
      return;
    }
    if (frame.error) {
      this.settleReject(id, frame.error);
    } else {
      this.settleResolve(id, frame.result);
    }
  }

  private handleEvent(frame: CdpEventFrame): void {
    // No emulator = the link is being torn down; that's a benign race, not a
    // malformed frame, so don't log it.
    // エミュレーターが無い = リンクを破棄している最中。これは不正フレームではなく無害な競合
    // （race）なのでログには出さない。
    if (!this.emulator) return;
    if (typeof frame.method !== 'string') {
      this.log?.('qwen serve: /cdp dropped cdp_event with non-string method');
      return;
    }
    this.emulator.emitTabEvent(frame.method, frame.params);
  }

  // 【補足】`cdp_attached` 応答の処理。待っている attach の id と一致しなければ（タイムアウト後に遅れて
  // 届いた等）破棄する。error 付きなら reject、そうでなければ attached=true にして url/title で解決する。
  private handleAttached(frame: CdpAttachedFrame): void {
    const attach = this.pendingAttach;
    if (!attach || attach.id !== frame.id) {
      this.log?.(
        `qwen serve: /cdp dropped unexpected cdp_attached (id=${String(frame.id)})`,
      );
      return;
    }
    this.pendingAttach = undefined;
    clearTimeout(attach.pending.timer);
    if (frame.error) {
      this.attached = false;
      attach.pending.reject({
        code: -32000,
        message: frame.error.message ?? 'cdp_attach failed',
      });
      return;
    }
    this.attached = true;
    attach.pending.resolve({ url: frame.url, title: frame.title });
  }

  // 【補足】`cdp_detach` の処理。アタッチ状態を解除し、進行中の attach があれば失敗させ、
  // onDetach（cdp-ws.ts が puppeteer ソケットを閉じる）を呼ぶ。応答待ちの pending コマンドはここでは
  // 拒否せず、ソケットクローズ → dispose() で一括して拒否される。
  private handleDetach(frame: CdpDetachFrame): void {
    const reason =
      typeof frame.reason === 'string' ? frame.reason : 'tab detached';
    this.attached = false;
    if (this.pendingAttach) {
      clearTimeout(this.pendingAttach.pending.timer);
      this.pendingAttach.pending.reject({ code: -32000, message: reason });
      this.pendingAttach = undefined;
    }
    this.onDetach?.(reason);
  }

  // 【補足】id ごとのタイムアウトタイマーを仕掛ける。発火時は通常コマンドなら settleReject、
  // attach 用 id なら pendingAttach を reject する（どちらか該当する方だけが実際に作用する）。
  // `ReturnType<typeof setTimeout>` は Node とブラウザで戻り値型が異なる setTimeout に依存しない書き方。
  private armTimeout(
    id: number,
    message: string,
  ): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.settleReject(id, { code: -32000, message });
      if (this.pendingAttach?.id === id) {
        this.pendingAttach.pending.reject({ code: -32000, message });
        this.pendingAttach = undefined;
      }
    }, this.commandTimeoutMs);
    timer.unref?.();
    return timer;
  }

  // 【補足】診断用の「まだ待っている」ログタイマー。ロガーが無い、またはタイムアウトが 30 秒以下なら仕掛けない。
  private armProgressLog(
    id: number,
    method: string,
  ): ReturnType<typeof setTimeout> | undefined {
    if (!this.log) return undefined;
    const delay = Math.min(COMMAND_PROGRESS_LOG_MS, this.commandTimeoutMs);
    if (delay >= this.commandTimeoutMs) return undefined;
    const timer = setTimeout(() => {
      this.log?.(
        `qwen serve: /cdp still waiting for command id=${id} method=${method} after ${delay}ms`,
      );
    }, delay);
    timer.unref?.();
    return timer;
  }

  // 【補足】settleResolve / settleReject: pending から該当 id を取り出し、タイマーを止めて Promise を確定させる。
  // id が既に無い（タイムアウト済み・破棄済み）場合は何もしないので、遅れて届いた結果は無視される。
  private settleResolve(id: number, result: unknown): void {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    if (p.progressTimer) clearTimeout(p.progressTimer);
    this.pending.delete(id);
    p.resolve(result);
  }

  private settleReject(
    id: number,
    err: { code?: number; message?: string; data?: unknown },
  ): void {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    if (p.progressTimer) clearTimeout(p.progressTimer);
    this.pending.delete(id);
    p.reject(err);
  }

  /** In-flight forwarded-command count (for tests / accounting). （転送中で応答待ちのコマンド数。テスト・集計用） */
  pendingCount(): number {
    return this.pending.size;
  }

  /** Reject all pending commands and stop accepting new ones. Idempotent. （応答待ちの全コマンドを reject し、以後の新規コマンドを受け付けない。冪等） */
  // 【補足】cdp-ws.ts の dispose() から呼ばれる。emulator への参照も外すので、以後届いた cdp_event は破棄される。
  dispose(reason = 'CDP reverse link closed'): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      if (p.progressTimer) clearTimeout(p.progressTimer);
      p.reject({ code: -32000, message: reason });
    }
    this.pending.clear();
    if (this.pendingAttach) {
      clearTimeout(this.pendingAttach.pending.timer);
      this.pendingAttach.pending.reject({ code: -32000, message: reason });
      this.pendingAttach = undefined;
    }
    this.attached = false;
    this.attachPromise = undefined;
    this.emulator = undefined;
  }
}
