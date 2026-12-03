import type { Page } from '@playwright/test';

// 【補足】このファイルの役割: Playwright の E2E テストで、Web Shell がデーモンに張る
// SSE（Server-Sent Events）接続 `GET /session/:id/events` をブラウザ内で横取りし、
// テスト側から任意のイベントを流し込めるようにする疑似トランスポート。
// 1. installSseTransport() が page.addInitScript() でページ読み込み前に window.fetch を差し替える。
// 2. 対象 URL への fetch には、本物の通信の代わりに ReadableStream を本文に持つ Response を返す。
// 3. テスト側は send()/burst()/split()/close()/error() で、そのストリームへフレームを書き込む。
// 主な呼び出し元: utils/mockDaemon.ts の installMockDaemon()（controller.sse として公開）。
// Playwright の page.route() は応答を一括で返すため、長時間開いたままの SSE ストリームを
// 模擬できない。そこでブラウザ側の fetch を直接置き換えている【推測】。

// 【補足】ブラウザ内で記録される SSE 接続 1 本の情報（URL・セッション ID・要求ヘッダー・接続時刻）。
export interface SseConnectionRecord {
  url: string;
  sessionId: string;
  headers: Record<string, string>;
  connectedAt: number;
}

// 【補足】テストコードから使う操作の一覧。TEvent はジェネリクス（Java の型パラメータと同様）で、
// mockDaemon.ts では DaemonEvent が入る。
// - waitForConnection: アプリが SSE 接続を張るまで待つ（sessionId 指定時はそのセッションの接続）。
// - send: イベント 1 件を `data: <JSON>\n\n` の SSE フレームとして書き込む。
// - burst: 複数イベントを順に送る。
// - split: 1 フレームを指定バイト数ずつに分割して書き込み、クライアントのフレーム再組み立てを試す。
// - close / error: 開いているストリームを正常終了 / 異常終了させ、再接続処理などを試す。
export interface SseTransport<TEvent> {
  waitForConnection(
    sessionId?: string,
    options?: { timeout?: number },
  ): Promise<SseConnectionRecord>;
  connections(): Promise<SseConnectionRecord[]>;
  send(event: TEvent): Promise<void>;
  burst(events: readonly TEvent[]): Promise<void>;
  split(event: TEvent, chunkSizes?: readonly number[]): Promise<void>;
  close(): Promise<void>;
  error(message?: string): Promise<void>;
}

// 【補足】ブラウザ側（window）に置かれるハーネス。Node 側のテストコードからは
// page.evaluate() 経由でしか触れないため、window.__webShellSseHarness として公開する。
interface BrowserSseHarness {
  connections: SseConnectionRecord[];
  writeFrame: (frame: string) => void;
  writeSplitFrame: (frame: string, chunkSizes: readonly number[]) => void;
  close: () => void;
  error: (message: string) => void;
}

// 【補足】`declare global` で既存の Window 型にプロパティを追加する（宣言のマージ）。
// Java には無い仕組みで、実行時のコードは生成されず型チェック用の宣言だけが増える。
declare global {
  interface Window {
    __webShellSseHarness?: BrowserSseHarness;
  }
}

export async function installSseTransport<TEvent>(
  page: Page,
  options: { baseURL: string },
): Promise<SseTransport<TEvent>> {
  // 【補足】addInitScript に渡す関数はシリアライズされてブラウザ内で実行される。
  // そのため外側（Node 側）の変数は参照できず、必要な値は第 2 引数 options で渡す。
  await page.addInitScript(({ baseURL }) => {
    const baseOrigin = new URL(baseURL, window.location.href).origin;
    const originalFetch = window.fetch.bind(window);
    const encoder = new TextEncoder();
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    const connections: SseConnectionRecord[] = [];

    function removeController(
      target: ReadableStreamDefaultController<Uint8Array>,
    ) {
      const index = controllers.indexOf(target);
      if (index >= 0) {
        controllers.splice(index, 1);
      }
    }

    function removeConnection(target: SseConnectionRecord) {
      const index = connections.indexOf(target);
      if (index >= 0) {
        connections.splice(index, 1);
      }
    }

    // 【補足】まだ開いているストリームのコントローラーだけを返す。閉じた／エラー済みの
    // コントローラーは desiredSize の読み取りで例外を投げるため、それを使って判別し、
    // 一覧から取り除く。
    function activeControllers() {
      const active: ReadableStreamDefaultController<Uint8Array>[] = [];
      for (const controller of controllers) {
        try {
          const _desiredSize = controller.desiredSize;
          active.push(controller);
        } catch {
          continue;
        }
      }
      if (active.length !== controllers.length) {
        controllers.splice(0, controllers.length, ...active);
      }
      return active;
    }

    function writeBytes(bytes: Uint8Array) {
      for (const controller of activeControllers()) {
        controller.enqueue(bytes);
      }
    }

    // 【補足】全ストリームを close または error で終わらせ、接続記録も空にする。
    // 先に配列を空にしてから finish を呼ぶので、cancel() 経由の二重削除は起きない。
    function finishActiveStreams(
      finish: (controller: ReadableStreamDefaultController<Uint8Array>) => void,
    ) {
      const active = activeControllers();
      controllers.length = 0;
      connections.length = 0;
      for (const controller of active) {
        finish(controller);
      }
    }

    window.__webShellSseHarness = {
      connections,
      writeFrame(frame: string) {
        writeBytes(encoder.encode(frame));
      },
      // 【補足】フレームを chunkSizes のバイト数ずつ分けて書き込む（0 以下は 1 バイト扱い）。
      // 指定サイズを使い切った後の残りはまとめて 1 回で書く。
      // 例: 既定の [7, 3, 11] なら 7 → 3 → 11 バイト → 残り全部 の順に届く。
      writeSplitFrame(frame: string, chunkSizes: readonly number[]) {
        const bytes = encoder.encode(frame);
        let offset = 0;
        for (const size of chunkSizes) {
          const nextOffset = Math.min(bytes.length, offset + Math.max(1, size));
          writeBytes(bytes.slice(offset, nextOffset));
          offset = nextOffset;
          if (offset >= bytes.length) return;
        }
        writeBytes(bytes.slice(offset));
      },
      close() {
        finishActiveStreams((controller) => controller.close());
      },
      error(message: string) {
        finishActiveStreams((controller) =>
          controller.error(new Error(message)),
        );
      },
    };

    // 【補足】fetch の差し替え本体。baseURL と同じオリジンかつ
    // `/session/<id>/events` のパスだけを横取りし、それ以外は元の fetch に渡す。
    // 横取りした要求には、テストから書き込まれるまで何も流れない ReadableStream を
    // `text/event-stream` の 200 応答として即座に返す。
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url, window.location.href);
      const match =
        url.origin === baseOrigin &&
        /^\/session\/[^/]+\/events\/?$/.test(url.pathname);

      if (!match) return originalFetch(input, init);

      const sessionId = decodeURIComponent(url.pathname.split('/')[2] ?? '');
      let streamController: ReadableStreamDefaultController<Uint8Array> | null =
        null;
      let connectionRecord: SseConnectionRecord | null = null;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          controllers.push(controller);
          connectionRecord = {
            url: url.href,
            sessionId,
            headers: Object.fromEntries(request.headers.entries()),
            connectedAt: Date.now(),
          };
          connections.push(connectionRecord);
        },
        // 【補足】クライアント側が中断（AbortController.abort() など）したときに呼ばれる。
        // 記録から外して、以降の書き込み対象や接続一覧に残らないようにする。
        cancel() {
          if (streamController) {
            removeController(streamController);
          }
          if (connectionRecord) {
            removeConnection(connectionRecord);
          }
        },
      });

      return Promise.resolve(
        new Response(stream, {
          status: 200,
          headers: {
            'cache-control': 'no-cache',
            'content-type': 'text/event-stream',
          },
        }),
      );
    };
  }, options);

  // 【補足】SSE の 1 フレームは `data: ...` 行と空行（\n\n）で区切られる。
  const frameFor = (event: TEvent) => `data: ${JSON.stringify(event)}\n\n`;

  const transport: SseTransport<TEvent> = {
    // Matches the suite's visibility budget in playwright.config.ts: the
    // handshake loses the same race against first paint on a busy pool host.
    //
    // 日本語
    // playwright.config.ts のスイート共通の表示待ち予算（expect の 20 秒）に合わせている。
    // 負荷の高い共有ホストでは、接続確立（handshake）も初回描画と同じ競争に負けうるため。
    // 【補足】接続が記録されるまでブラウザ内の状態をポーリングし、見つかったら
    // 最も新しい（配列の末尾側の）一致接続を返す。
    async waitForConnection(sessionId, { timeout = 20_000 } = {}) {
      await page.waitForFunction(
        ({ targetSessionId }) => {
          const harness = window.__webShellSseHarness;
          if (!harness) return false;
          return harness.connections.some(
            (connection) =>
              !targetSessionId || connection.sessionId === targetSessionId,
          );
        },
        { targetSessionId: sessionId },
        { timeout },
      );
      const connections = await transport.connections();
      const match = [...connections]
        .reverse()
        .find((connection) => !sessionId || connection.sessionId === sessionId);
      if (!match) throw new Error('SSE connection was not recorded.');
      return match;
    },
    connections() {
      return page.evaluate(
        () => window.__webShellSseHarness?.connections ?? [],
      );
    },
    send(event) {
      return page.evaluate((frame) => {
        window.__webShellSseHarness?.writeFrame(frame);
      }, frameFor(event));
    },
    // 【補足】1 件ずつ await して送るので、各イベントは別々の書き込みとして届く。
    async burst(events) {
      for (const event of events) {
        await transport.send(event);
      }
    },
    split(event, chunkSizes = [7, 3, 11]) {
      return page.evaluate(
        ({ frame, sizes }) => {
          window.__webShellSseHarness?.writeSplitFrame(frame, sizes);
        },
        { frame: frameFor(event), sizes: chunkSizes },
      );
    },
    close() {
      return page.evaluate(() => window.__webShellSseHarness?.close());
    },
    error(message = 'SSE transport error') {
      return page.evaluate(
        (reason) => window.__webShellSseHarness?.error(reason),
        message,
      );
    },
  };
  return transport;
}
