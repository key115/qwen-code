/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` の Express アプリと HTTP リスナー（node:http Server）の
// ライフサイクル（起動受付・ブート開始・停止時のドレイン）を一元管理するコントローラーを提供する。
// - installServeAppLifecycle(): packages/cli/src/serve/server.ts の createServeApp() 内で
//   app.locals に本コントローラーを登録する。
// - bindServer(): packages/cli/src/serve/run-qwen-serve.ts で listen 前のサーバーを結び付ける。
// - setBootStarter()/awaitBootAdmission()/addAppDrain()/setAppDrain(): server.ts から、
//   会話ランタイム（Live Voice など）の遅延起動や停止時の後片付け処理を登録するのに使われる。
// 主な状態遷移: 未バインド → bindServer → listening ＆ startupReady で「受付開始（admission）」
// → 必要ならブート開始 → close() で seal（以後の受付拒否）→ 各ドレイン＋リスナー停止。

import type { Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Application } from 'express';
import { conversationRuntimeUnavailableError } from './conversations/conversation-runtime-errors.js';

// 【補足】app.locals に格納する際のキー。Symbol を使うことで文字列キーとの衝突や
// 外部からの誤アクセスを防ぐ（Java の private static final なキーオブジェクトに近い）。
const SERVE_APP_LIFECYCLE = Symbol('qwen.serveAppLifecycle');
// 【補足】close() の既定タイムアウト。経過後に残存接続を強制切断し、さらに
// SECONDARY_CLOSE_TIMEOUT_MS 待ってもリスナーが閉じなければエラーにする。
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;
const SECONDARY_CLOSE_TIMEOUT_MS = 2_000;

// 【補足】bindServer() のオプション。
// - startupReady: 指定された場合、この Promise が解決するまで受付（admission）を開かない。
//   reject された場合はコントローラーを seal する。
// - drainHost: 停止時にホスト側（HTTP サーバー本体など）を閉じる処理。
export interface ServeAppLifecycleBindingOptions {
  startupReady?: Promise<void>;
  drainHost?: () => Promise<void>;
}

// 【補足】外部（packages/cli/src/serve/index.ts 経由で公開）に見せる最小インターフェース。
// 内部用メソッドはコントローラークラス側にのみ存在する。
export interface ServeAppLifecycle {
  bindServer(server: Server, options?: ServeAppLifecycleBindingOptions): void;
  close(options?: { timeoutMs?: number }): Promise<void>;
}

interface ServeAppLifecycleLocals {
  [SERVE_APP_LIFECYCLE]?: ServeAppLifecycleController;
}

// 【補足】外部から resolve/reject できる Promise（いわゆる Deferred）を作るヘルパー。
// `let resolve!:` の `!` は「確定代入アサーション」で、Promise コンストラクタ内で
// 同期的に代入されることを TypeScript に伝える。
// `void promise.catch(() => undefined)` は、誰も await していない時点で reject されても
// Node.js の「未処理の Promise 拒否（unhandledRejection）」にならないようにするため。
function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
} {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}

// 【補足】ライフサイクル本体。主なフィールドの意味:
// - admission: 「リクエスト受付可能になった」ことを表す Deferred。seal されると reject される。
// - startupReady / listenerReady: 起動準備完了・listen 完了のフラグ。両方 true で受付開始。
// - sealed: 停止（またはエラー）により以後の受付・ブートを拒否する状態。一度立つと戻らない。
// - closePending: close() の多重呼び出しで同じ Promise を返すためのキャッシュ。
// - appDrain / additionalAppDrains / hostDrain: 停止時に並行実行する後片付け処理。
// - bootStarter / bootPending / bootStarted: 会話ランタイムの遅延ブート処理とその進行状態。
export class ServeAppLifecycleController implements ServeAppLifecycle {
  private readonly admission = deferred();
  private server?: Server;
  private startupReady = true;
  private listenerReady = false;
  private listenerClosed = false;
  private sealed = false;
  private closePending?: Promise<void>;
  private appDrain?: () => Promise<void>;
  private readonly additionalAppDrains: Array<() => Promise<void>> = [];
  // closeAllConnections() does not reach sockets detached by an upgrade, so
  // the shutdown force timer destroys whatever is still tracked here. Track
  // from 'connection', not 'upgrade': any 'upgrade' listener suppresses
  // Node's no-listener fall-through to the request handler (hidden 404).
  //
  // 日本語
  // closeAllConnections() は upgrade（WebSocket 等へのプロトコル切替）で切り離されたソケットには
  // 届かないため、停止時の強制タイマーはここで追跡中の残りソケットを destroy する。
  // 追跡は 'upgrade' ではなく 'connection' イベントで行う。'upgrade' リスナーを 1 つでも登録すると、
  // リスナー不在時にリクエストハンドラーへフォールスルーする Node の挙動が抑止されてしまう
  // （その結果、隠れた 404 になる）ため。
  private readonly openSockets = new Set<Duplex>();
  private hostDrain?: () => Promise<void>;
  private bootStarter?: () => Promise<void> | void;
  private bootPending?: Promise<void>;
  private bootStarted = false;

  // 【補足】HTTP サーバーをコントローラーに 1 回だけ結び付ける（listen 前限定）。
  // 1. connection イベントでソケットを追跡（強制切断用）
  // 2. listening で listenerReady を立て、受付開始を試みる（既に sealed なら即閉じる）
  // 3. close でコントローラーも seal ＋ close() を走らせる
  // 4. startupReady 未指定時は、listen 前の error（ポート使用中など）で seal する
  // 5. startupReady 指定時は、その完了で受付開始、失敗で seal
  bindServer(
    server: Server,
    options: ServeAppLifecycleBindingOptions = {},
  ): void {
    if (this.server || server.listening || this.bootStarted || this.sealed) {
      throw new Error(
        'Serve app lifecycle must bind one server before its first listen.',
      );
    }
    this.server = server;
    this.hostDrain = options.drainHost;
    this.startupReady = options.startupReady === undefined;
    server.on('connection', (socket) => {
      this.openSockets.add(socket);
      socket.once('close', () => this.openSockets.delete(socket));
    });
    server.once('listening', () => {
      this.listenerReady = true;
      if (this.sealed) {
        server.close();
        this.forceCloseConnections(server);
        return;
      }
      this.openAdmissionIfReady();
    });
    server.on('close', () => {
      this.listenerClosed = true;
      this.seal();
      void this.close().catch(() => undefined);
    });
    server.on('error', (error) => {
      if (!this.listenerReady && options.startupReady === undefined) {
        this.seal(error);
        void this.close().catch(() => undefined);
      }
    });
    if (options.startupReady) {
      void options.startupReady.then(
        () => {
          this.startupReady = true;
          this.openAdmissionIfReady();
        },
        (error: unknown) => {
          this.seal(error instanceof Error ? error : new Error(String(error)));
        },
      );
    }
  }

  // 【補足】停止処理の入口。多重呼び出しされても同じ Promise を返す（冪等）。
  // 失敗した場合のみ closePending をクリアし、再度 close() で再試行できるようにしている。
  close(options: { timeoutMs?: number } = {}): Promise<void> {
    if (this.closePending) return this.closePending;
    const pending = this.closeOnce(options);
    this.closePending = pending;
    void pending.catch(() => {
      if (this.closePending === pending) this.closePending = undefined;
    });
    return pending;
  }

  // 【補足】アプリ本体のドレイン処理（1 つだけ、上書き可）。server.ts の createServeApp() 末尾で設定される。
  setAppDrain(drain: () => Promise<void>): void {
    this.appDrain = drain;
  }

  // 【補足】追加のドレイン処理（複数可）。スキル設定監視の破棄、ホスト型ワークのポーリング停止などが登録される。
  addAppDrain(drain: () => Promise<void>): void {
    this.additionalAppDrains.push(drain);
  }

  // 【補足】受付開始と同時に自動実行するブート処理を登録する。server.ts では Live Voice 有効時に
  // 会話ランタイムのブート関数（startConversationRuntimeBoot）が登録される。
  setBootStarter(starter: () => Promise<void> | void): void {
    this.bootStarter = starter;
    this.openAdmissionIfReady();
  }

  // 【補足】受付開始（admission）まで待つ。未バインド・seal 済み・admission の reject 時は
  // conversationRuntimeUnavailableError（会話ランタイム利用不可エラー）に変換して投げる。
  // 待機中に seal された場合も最後のチェックでエラーにする。
  async awaitBootAdmission(): Promise<void> {
    if (!this.server || this.sealed) {
      throw conversationRuntimeUnavailableError();
    }
    try {
      await this.admission.promise;
    } catch (error) {
      throw conversationRuntimeUnavailableError(error);
    }
    if (this.sealed) {
      throw conversationRuntimeUnavailableError();
    }
  }

  async startBoot(starter = this.bootStarter): Promise<void> {
    await this.awaitBootAdmission();
    await this.beginBoot(starter);
  }

  getBootPromise(): Promise<void> | undefined {
    return this.bootPending;
  }

  isBootStarted(): boolean {
    return this.bootStarted;
  }

  sealBoot(): void {
    this.seal();
  }

  // 【補足】すべての前提（未 seal・サーバーあり・listen 完了・起動準備完了）が揃ったときだけ
  // admission を resolve し、登録済みブート処理があれば非同期に開始する。
  // 複数のイベント（listening / startupReady 完了 / setBootStarter）から呼ばれるため、条件判定を集約している。
  private openAdmissionIfReady(): void {
    if (
      this.sealed ||
      !this.server ||
      !this.listenerReady ||
      !this.startupReady
    ) {
      return;
    }
    this.admission.resolve();
    const bootStarter = this.bootStarter;
    if (bootStarter && !this.bootStarted) {
      void this.beginBoot(bootStarter)?.catch(() => undefined);
    }
  }

  // 【補足】ブート処理を一度だけ開始する。実行中なら既存の Promise を返す。
  // Promise.resolve().then(starter) により、starter が同期的に例外を投げても reject 扱いになる。
  // 完了後（成功・失敗とも）は bootPending をクリアする。bootStarted は一度 true になったら戻らない。
  private beginBoot(
    starter: (() => Promise<void> | void) | undefined,
  ): Promise<void> | undefined {
    if (!starter) return undefined;
    if (this.sealed) {
      return Promise.reject(conversationRuntimeUnavailableError());
    }
    if (this.bootPending) return this.bootPending;
    this.bootStarted = true;
    const pending = Promise.resolve().then(starter);
    const tracked = pending.finally(() => {
      if (this.bootPending === tracked) this.bootPending = undefined;
    });
    this.bootPending = tracked;
    void tracked.catch(() => undefined);
    return tracked;
  }

  // 【補足】以後の受付を拒否する状態に遷移する（一方向）。admission を reject するので、
  // awaitBootAdmission() で待機中の呼び出し元にもエラーが伝わる。
  private seal(error?: Error): void {
    if (this.sealed) return;
    this.sealed = true;
    this.admission.reject(error ?? conversationRuntimeUnavailableError());
  }

  // 【補足】実際の停止処理。
  // 1. seal して新規受付を止める
  // 2. アプリ・追加・ホストの各ドレインと進行中ブートの完了待ちを開始
  // 3. 並行してリスナーを閉じる（タイムアウト付き）
  // 4. Promise.allSettled で全完了を待ち、失敗が 1 件ならそのまま、複数なら AggregateError で投げる
  // `.filter((value): value is Promise<void> => ...)` は型ガード付き filter で、undefined を除いた型に絞り込む。
  private async closeOnce(options: { timeoutMs?: number }): Promise<void> {
    this.seal();
    const drains = [
      this.startDrain(this.appDrain),
      ...this.additionalAppDrains.map((drain) => this.startDrain(drain)),
      this.startDrain(this.hostDrain),
      this.bootPending?.catch(() => undefined),
    ].filter((value): value is Promise<void> => value !== undefined);
    const listenerClose = this.closeListener(
      options.timeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS,
    );
    const results = await Promise.allSettled([...drains, listenerClose]);
    const errors = results
      .filter(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected',
      )
      .map((result) => result.reason as unknown);
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, 'Serve app shutdown is incomplete.');
    }
  }

  // 【補足】ドレイン関数を呼び出し、同期例外も reject された Promise に変換して統一的に扱う。
  private startDrain(
    drain: (() => Promise<void>) | undefined,
  ): Promise<void> | undefined {
    if (!drain) return undefined;
    try {
      return drain();
    } catch (error) {
      return Promise.reject(error);
    }
  }

  // 【補足】keep-alive 中の HTTP 接続と、upgrade 済みソケットを含む追跡中ソケットをすべて強制切断する。
  private forceCloseConnections(server: Server): void {
    server.closeAllConnections();
    for (const socket of this.openSockets) socket.destroy();
    this.openSockets.clear();
  }

  // 【補足】リスナーを閉じる。
  // - 既に閉じている／一度も listen していない → 即 resolve
  // - 閉じかけ（listening=false だが close 未完了）→ waitForClosingListener で close イベントを待つ
  // - 通常 → server.close() を呼び、timeoutMs 経過で残存接続を強制切断、
  //   さらに SECONDARY_CLOSE_TIMEOUT_MS 待っても完了しなければ reject
  // timer.unref() は、このタイマーだけが残っていてもプロセス終了を妨げないようにするため。
  private closeListener(timeoutMs: number): Promise<void> {
    if (
      !this.server ||
      this.listenerClosed ||
      (!this.listenerReady && !this.server.listening)
    ) {
      return Promise.resolve();
    }
    const server = this.server;
    if (!server.listening) {
      return this.waitForClosingListener(server, timeoutMs);
    }
    return new Promise<void>((resolve, reject) => {
      let secondaryTimer: NodeJS.Timeout | undefined;
      const forceTimer = setTimeout(
        () => {
          this.forceCloseConnections(server);
          secondaryTimer = setTimeout(() => {
            reject(new Error('The serve listener did not confirm shutdown.'));
          }, SECONDARY_CLOSE_TIMEOUT_MS);
          secondaryTimer.unref();
        },
        Math.max(0, timeoutMs),
      );
      forceTimer.unref();
      server.close((error) => {
        clearTimeout(forceTimer);
        if (secondaryTimer) clearTimeout(secondaryTimer);
        if (error) reject(error);
        else {
          this.listenerClosed = true;
          resolve();
        }
      });
    });
  }

  // 【補足】他所で close 済み（終了待ち）のリスナーについて、close イベントを待つ版。
  // タイムアウト時の挙動は closeListener() と同じ二段構え。
  private waitForClosingListener(
    server: Server,
    timeoutMs: number,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let secondaryTimer: NodeJS.Timeout | undefined;
      const onClose = () => {
        server.off('close', onClose);
        clearTimeout(forceTimer);
        if (secondaryTimer) clearTimeout(secondaryTimer);
        this.listenerClosed = true;
        resolve();
      };
      const forceTimer = setTimeout(
        () => {
          this.forceCloseConnections(server);
          secondaryTimer = setTimeout(() => {
            server.off('close', onClose);
            reject(new Error('The serve listener did not confirm shutdown.'));
          }, SECONDARY_CLOSE_TIMEOUT_MS);
          secondaryTimer.unref();
        },
        Math.max(0, timeoutMs),
      );
      forceTimer.unref();
      server.once('close', onClose);
      if (this.listenerClosed) onClose();
    });
  }
}

// 【補足】Express アプリの app.locals にコントローラーを登録する。二重登録はエラー。
// server.ts の createServeApp() から呼ばれる。
export function installServeAppLifecycle(
  app: Application,
  lifecycle = new ServeAppLifecycleController(),
): ServeAppLifecycleController {
  const locals = app.locals as ServeAppLifecycleLocals;
  if (locals[SERVE_APP_LIFECYCLE]) {
    throw new Error('Serve app lifecycle is already installed.');
  }
  locals[SERVE_APP_LIFECYCLE] = lifecycle;
  return lifecycle;
}

// 【補足】createServeApp() で作られたアプリからライフサイクル（公開インターフェース）を取り出す。
// 登録されていなければ「createServeApp で作られていない」としてエラー。
export function getServeAppLifecycle(app: Application): ServeAppLifecycle {
  const lifecycle = (app.locals as ServeAppLifecycleLocals)[
    SERVE_APP_LIFECYCLE
  ];
  if (!lifecycle) {
    throw new Error('Application was not created by createServeApp.');
  }
  return lifecycle;
}

// 【補足】内部用。公開インターフェースをコントローラー具象型にキャストして返す
// （`as` は実行時チェックの無い型アサーションで、Java のダウンキャストと違い例外は出ない）。
export function getServeAppLifecycleController(
  app: Application,
): ServeAppLifecycleController {
  const lifecycle = getServeAppLifecycle(app);
  return lifecycle as ServeAppLifecycleController;
}
