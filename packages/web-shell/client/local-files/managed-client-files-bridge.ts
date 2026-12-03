/**
 * The Managed-mode transport for the client filesystem bridge.
 *
 * Unlike the daemon bridge (one `/acp` WebSocket carrying `mcp_*` frames), the
 * Managed control plane has no WebSocket: the browser registers over HTTP,
 * drains JSON-RPC requests from an SSE downlink, and posts responses back. The
 * directory grant and the MCP server itself are unchanged — this file only
 * swaps the transport beneath {@link LocalFilesRpcServer}.
 *
 * Framework-free (no React, injected `fetch`) so the whole exchange runs in a
 * node test against a scripted control-plane peer.
 *
 * 日本語
 * クライアントファイルシステムブリッジの Managed モード用トランスポート（通信路）。
 *
 * デーモン用ブリッジ（`mcp_*` フレームを運ぶ 1 本の `/acp` WebSocket）とは違い、Managed の
 * コントロールプレーンには WebSocket が無い: ブラウザは HTTP で登録し、SSE（Server-Sent Events）の
 * 下り通信から JSON-RPC 要求を取り出し、応答を POST で返す。ディレクトリの許可や MCP サーバー自体は
 * 変わらない — このファイルは {@link LocalFilesRpcServer} の下のトランスポートだけを差し替える。
 *
 * フレームワーク非依存（React なし、`fetch` は注入）なので、やり取り全体を
 * 台本どおりに動くコントロールプレーンの偽物を相手に Node のテストで動かせる。
 *
 * 【補足】このファイルの役割:
 * Managed モード（Java の managed-agent-server が仲介するクラウド実行）で、ブラウザのフォルダを
 * エージェントに公開するための通信処理。useManagedLocalFilesBridge.ts から生成され、
 * 認証付き fetch は components/managed/java-managed-agent-client.ts 等から渡される。
 * 使う HTTP エンドポイント（すべて `<baseUrl>/client-files/` 配下の POST）:
 *   register（登録）/ status（登録状態の確認）/ requests/stream（SSE で要求を受信）/
 *   responses（応答の送信）/ unregister（登録解除）。
 * 複数タブが同じセッションに登録しうるため、毎回ランダムな connectionId を発行し、
 * 「自分の登録」であることを常に確認してから要求に応答する設計になっている。
 */

import { randomUUID } from '../utils/random-uuid.js';
import type { JsonRpcRequest } from './mcp-server.js';
// Single source of truth for the RPC contract: the sibling daemon bridge
// already exports this structural type; re-export it rather than re-declaring.
// 日本語
// RPC の契約（インターフェース）の唯一の定義元: 兄弟ファイルのデーモン用ブリッジが既にこの
// 構造的な型を export しているので、再宣言せずに再 export する。
import type { LocalFilesRpcServer } from './bridge-client.js';

export type { LocalFilesRpcServer };

// 【補足】注入される fetch の型。標準の fetch のうち使う部分だけを抜き出したもの。
// 認証ヘッダーの付与はこの関数の中（呼び出し元のプロバイダー側）で行われる。
export type ManagedFetch = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  body: ReadableStream<Uint8Array> | null;
}>;

export interface ManagedClientFilesOptions {
  /** The Managed WebShell API base, e.g. `/api/agent/web-shell/v1`. */
  /** （訳）Managed WebShell API のベース URL。例: `/api/agent/web-shell/v1`。 */
  baseUrl: string;
  sessionId: string;
  server: LocalFilesRpcServer;
  fetch: ManagedFetch;
}

// 【補足】ブリッジの状態。connected の generation はサーバー側が登録ごとに振る世代番号で、
// 古い登録の要求・応答を区別するために使う。toolCount は公開されたツール数。
export type ManagedClientFilesState =
  | { phase: 'idle' }
  | { phase: 'connecting' }
  | { phase: 'connected'; generation: number; toolCount: number }
  | { phase: 'stopped' }
  | { phase: 'failed'; code: string; message: string };

// 【補足】SSE の event 名。この名前のイベントだけを要求として扱う（keep-alive 等は無視）。
const REQUEST_EVENT = 'request';

/**
 * Drains one SSE downlink and answers each request through the MCP server.
 * Registration is a single HTTP call; the relay is always present while the
 * binding is active, so there is no daemon-style re-warm retry loop.
 *
 * 日本語
 * 1 本の SSE 下り通信から要求を取り出し、それぞれに MCP サーバー経由で応答する。
 * 登録は 1 回の HTTP 呼び出しで済む。バインディング（binding: 登録の実体）が有効な間は
 * 中継役が常に存在するので、デーモンのような再ウォームアップの再試行ループは無い。
 */
export class ManagedClientFilesBridge {
  private readonly options: ManagedClientFilesOptions;
  private abort?: AbortController;
  private running = false;
  private connectionId?: string;
  private state: ManagedClientFilesState = { phase: 'idle' };
  // 【補足】状態変化の購読者。onState() で登録し、戻り値の関数で解除する（React の useEffect から使いやすい形）。
  private readonly listeners = new Set<
    (state: ManagedClientFilesState) => void
  >();

  constructor(options: ManagedClientFilesOptions) {
    this.options = options;
  }

  getState(): ManagedClientFilesState {
    return this.state;
  }

  onState(listener: (state: ManagedClientFilesState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private setState(state: ManagedClientFilesState): void {
    this.state = state;
    for (const listener of this.listeners) listener(state);
  }

  // Auth is resolved per call inside the injected fetch (the Managed
  // transport), so the bridge only sets the content type itself; a captured
  // header here would override the provider's refreshed Authorization.
  // 日本語
  // 認証は注入された fetch（Managed のトランスポート）の中で呼び出しごとに解決されるので、
  // ブリッジ自身は Content-Type だけを設定する。ここでヘッダーを保持してしまうと、
  // プロバイダーが更新した Authorization を上書きしてしまう。
  private headers(json: boolean): Record<string, string> {
    return json ? { 'Content-Type': 'application/json' } : {};
  }

  private url(path: string): string {
    return `${this.options.baseUrl.replace(/\/+$/, '')}/client-files/${path}`;
  }

  /** Registers the directory grant and opens the SSE downlink. */
  // （上の JSDoc の訳）ディレクトリの許可を登録し、SSE の下り通信を開く。
  // 【補足】この Promise はブリッジが動いている間ずっと解決しない（drain が終わるまで待つ）。
  // 処理の流れ:
  //   1. connectionId を生成し、register を「投げっぱなし」で送る（まだ await しない）。
  //   2. waitForBinding() で status をポーリングし、自分の connectionId の登録が active になるのを待つ。
  //   3. drain() で SSE を受信開始（ここで要求に答えないと register が完了しない）。
  //   4. register の応答を待ち、connectionId と generation が一致すれば connected。
  //   5. drain の終了まで待つ。失敗時は自分の登録を unregister して failed にする。
  async connect(): Promise<void> {
    if (this.running) return;
    this.setState({ phase: 'connecting' });
    const abort = new AbortController();
    this.abort = abort;
    // A unique identity for this registration: the downlink is correlated to
    // it (not merely to "a generation newer than baseline"), so a concurrent
    // tab's registration can never be adopted and drained onto this directory.
    // 日本語
    // この登録に固有の識別子: 下り通信は（単に「基準より新しい世代」ではなく）この識別子に
    // 結びつけられるので、同時に動く別タブの登録を引き取って、そちらの要求をこのディレクトリで
    // 処理してしまうことは決して起きない。
    const connectionId = randomUUID();
    this.connectionId = connectionId;
    let registerFailed = false;
    let registerIssued = false;
    try {
      // register blocks on the Harness discovery that this drain must
      // answer, and the stream route requires the binding that register
      // creates: fire register, wait for the binding, drain, then await
      // register. Awaiting register first would deadlock the loop.
      // 日本語
      // register は、この drain が答えるべき Harness の探索（discovery）が終わるまでブロックし、
      // 一方でストリームのルートは register が作るバインディングを必要とする: そこで、register を送り、
      // バインディングを待ち、drain を始め、それから register を await する。先に register を
      // await するとループがデッドロックする。
      // 【補足】つまり「サーバーはツール一覧の問い合わせ（tools/list）をブラウザに送ってから register に応答する」
      // ため、受信（drain）を先に始めておかないと互いに待ち合って止まってしまう。
      const registering = this.options
        .fetch(this.url('register'), {
          method: 'POST',
          headers: this.headers(true),
          body: JSON.stringify({
            sessionId: this.options.sessionId,
            connectionId,
          }),
          signal: abort.signal,
        })
        .then(async (response) => {
          if (!response.ok) {
            throw new Error(`register failed with HTTP ${response.status}`);
          }
          return (await response.json()) as {
            generation?: number;
            toolCount?: number;
            connectionId?: string;
          };
        });
      // The binding poll may settle before anyone awaits registering.
      // バインディングのポーリングが、誰かが registering を await する前に決着することがある。
      // 【補足】そのため空の catch を付けて「未処理の Promise 拒否（unhandled rejection）」警告を防いでいる。
      // 元の Promise は拒否状態のままなので、後で await すれば例外は正しく受け取れる。
      registering.catch(() => {});
      // The server creates the binding as soon as register lands, so any later
      // failure (even inside the binding poll) must release it, not only a
      // failure after the poll succeeded.
      // 日本語
      // サーバーは register が届いた時点でバインディングを作るので、その後のどんな失敗でも
      // （バインディングのポーリング中の失敗であっても）それを解放しなければならない。
      // ポーリング成功後の失敗だけではない。
      registerIssued = true;
      const generation = await this.waitForBinding(
        abort.signal,
        registering,
        connectionId,
      );
      this.running = true;
      // Handle the drain rejection at creation: register can take up to its
      // discovery timeout, and a fast stream refusal must not surface as an
      // unhandled rejection in that window.
      // 日本語
      // drain の拒否は作成時点で処理しておく: register は探索のタイムアウトまでかかりうるので、
      // その間にストリームが素早く拒否されると、未処理の拒否として表面化してしまう。
      let drainError: unknown;
      const draining = this.drain(abort.signal, generation, connectionId).catch(
        (cause) => {
          drainError = cause;
        },
      );
      let registered: {
        generation?: number;
        toolCount?: number;
        connectionId?: string;
      };
      try {
        registered = await registering;
      } catch (cause) {
        // An abort is a deliberate Disconnect, not a register failure: keep it
        // on the stopped path instead of publishing a failure status.
        // 日本語
        // 中断（abort）は意図的な切断（Disconnect）であって登録失敗ではない: 失敗状態を公開せず、
        // stopped の経路に乗せる。
        if (!abort.signal.aborted) registerFailed = true;
        abort.abort();
        await draining;
        throw cause;
      }
      // The registration reply must name the same connection we correlated;
      // otherwise another tab replaced us mid-discovery and we must not serve.
      // 日本語
      // 登録の応答は、こちらが対応付けた接続と同じものを指していなければならない。そうでなければ
      // 探索の途中で別タブに置き換えられているので、要求に応答してはいけない。
      if (
        registered.connectionId !== connectionId ||
        registered.generation !== generation
      ) {
        registerFailed = true;
        abort.abort();
        await draining;
        throw new Error('client files registration was superseded');
      }
      this.setState({
        phase: 'connected',
        generation,
        toolCount: registered.toolCount ?? 0,
      });
      await draining;
      if (drainError !== undefined) throw drainError;
    } catch (cause) {
      this.running = false;
      if (abort.signal.aborted && !registerFailed) {
        this.setState({ phase: 'stopped' });
        return;
      }
      // Any failure after register was issued must close the registration this
      // client created — including a failure inside the binding poll — so the
      // control plane does not hold an active registration nobody drains until
      // the binding TTL. The identity fence makes this a no-op if another tab
      // already replaced the binding, and a missing binding 404s (ignored).
      // 日本語
      // register を送った後のどんな失敗でも、このクライアントが作った登録を閉じなければならない —
      // バインディングのポーリング中の失敗も含む — そうしないと、コントロールプレーンは誰も
      // 受信しない有効な登録をバインディングの TTL まで抱え続ける。識別子による保護（identity fence）
      // があるので、別タブが既にバインディングを置き換えていればこれは何もしない。
      // バインディングが無ければ 404 になる（無視する）。
      if (registerIssued) {
        abort.abort();
        this.connectionId = undefined;
        await this.unregisterOwned(connectionId);
      }
      this.setState({
        phase: 'failed',
        code: 'client_files_bridge_failed',
        message: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }

  /**
   * Polls status until the binding carrying this registration's connection
   * identity is active. Matching the identity (not just a newer generation)
   * guarantees the drain serves this tab's registration, never a concurrent
   * tab's. The stream route refuses an unknown binding, so the drain cannot
   * start earlier.
   *
   * 日本語
   * この登録の接続識別子を持つバインディングが active になるまで status をポーリングする。
   * （単に新しい世代ではなく）識別子が一致することで、drain が別タブではなくこのタブの登録に
   * 応答することを保証する。ストリームのルートは未知のバインディングを拒否するので、
   * drain はこれより早くは始められない。
   *
   * 【補足】ポーリングは 250ms 間隔。その間に register が完了したら最後にもう一度確認し、
   * 自分の登録でなければ「置き換えられた」として例外を投げる。register が失敗したら
   * `await registering` でその例外をそのまま投げ直す。
   */
  private async waitForBinding(
    signal: AbortSignal,
    registering: Promise<unknown>,
    connectionId: string,
  ): Promise<number> {
    const settled = registering.then(
      () => true,
      () => false,
    );
    const readOwnBinding = async (): Promise<number | undefined> => {
      const status = await this.options.fetch(this.url('status'), {
        method: 'POST',
        headers: this.headers(true),
        // Prove the identity we are asking about: the server echoes the live
        // generation/identity only to a caller that already knows it, so a
        // second tab cannot read them off status and take over this downlink.
        // 日本語
        // 問い合わせ対象の識別子を自分で提示する: サーバーは、既にそれを知っている呼び出し元にだけ
        // 現在の世代や識別子を返すので、2 つ目のタブが status から読み取ってこの下り通信を乗っ取ることはできない。
        body: JSON.stringify({
          sessionId: this.options.sessionId,
          connectionId,
        }),
        signal,
      });
      if (status.ok) {
        // An absent binding answers 200 with an empty body.
        // バインディングが無い場合は空のボディで 200 が返る。
        const body = (await status.json().catch(() => ({}))) as {
          state?: string;
          generation?: number;
          connectionId?: string;
          owned?: boolean;
        };
        if (
          body.owned === true &&
          body.state === 'active' &&
          typeof body.generation === 'number' &&
          body.connectionId === connectionId
        ) {
          return body.generation;
        }
      }
      return undefined;
    };
    // 【補足】`for (;;)` は無限ループ（Java の while(true) と同じ）。return か例外で抜ける。
    // Promise.race で「register の決着」と「250ms 経過」のどちらか早い方を待つ。
    for (;;) {
      signal.throwIfAborted();
      const own = await readOwnBinding();
      if (own !== undefined) return own;
      const ok = await Promise.race([
        settled,
        new Promise<undefined>((resolve) =>
          setTimeout(() => resolve(undefined), 250),
        ),
      ]);
      if (ok === false) await registering;
      if (ok === true) {
        // Register settled: a final fresh read decides whether this binding is
        // still ours. A concurrent tab that replaced it (or a close) means we
        // were superseded — fail rather than drain another tab's requests.
        // 日本語
        // register が決着した: 最後にもう一度最新の状態を読み、このバインディングがまだ自分のものかを判断する。
        // 別タブが置き換えた（または閉じた）なら置き換えられたということ — 別タブの要求を
        // 処理するのではなく失敗させる。
        const final = await readOwnBinding();
        if (final !== undefined) return final;
        throw new Error('client files registration was superseded');
      }
    }
  }

  /** Whether the binding still carries this registration's identity. */
  // （上の JSDoc の訳）バインディングがまだこの登録の識別子を持っているかどうか。
  // 【補足】drain() で SSE が正常終了したとき、再接続してよいかの判断に使う。
  // 5xx は一時的な障害として例外、4xx は確定的な拒否として false を返す。
  private async ownsConnection(
    signal: AbortSignal,
    connectionId: string,
    generation: number,
  ): Promise<boolean> {
    const status = await this.options.fetch(this.url('status'), {
      method: 'POST',
      headers: this.headers(true),
      body: JSON.stringify({
        sessionId: this.options.sessionId,
        connectionId,
      }),
      signal,
    });
    if (status.status >= 500) {
      // A server-side probe failure is transient, not proof the binding is
      // gone; surface it so the drain retries instead of permanently ending a
      // registration the server still keeps active. A network failure throws
      // out of fetch the same way.
      // 日本語
      // サーバー側でのプローブ失敗は一時的なもので、バインディングが消えた証拠ではない。
      // 例外として表面化させ、サーバーがまだ有効にしている登録を恒久的に終わらせるのではなく
      // drain に再試行させる。ネットワーク障害も同様に fetch から例外として出てくる。
      throw new Error(
        `client files status probe failed with HTTP ${status.status}`,
      );
    }
    if (!status.ok) {
      // A 4xx is a definitive refusal (the session or the execution authority
      // is gone), not a transient blip.
      // 日本語
      // 4xx は確定的な拒否（セッションまたは実行権限が無くなった）であり、一時的な揺らぎではない。
      return false;
    }
    const body = (await status.json().catch(() => ({}))) as {
      state?: string;
      generation?: number;
      connectionId?: string;
      owned?: boolean;
    };
    return (
      body.owned === true &&
      body.state === 'active' &&
      body.generation === generation &&
      body.connectionId === connectionId
    );
  }

  /** Stops the downlink and unregisters the binding (best-effort). Idempotent:
   * once the owned identity is cleared, a second call sends nothing, so it can
   * never issue an identity-less teardown that closes another registration. */
  // （上の JSDoc の訳）下り通信を止め、バインディングの登録を解除する（ベストエフォート）。冪等:
  // 所有していた識別子をクリアした後は、2 回目の呼び出しは何も送らないので、識別子なしの
  // 後片付けで別の登録を閉じてしまうことは決してない。
  // 【補足】呼び出し元: useManagedLocalFilesBridge.ts（ユーザーの切断操作やアンマウント時）。
  async disconnect(): Promise<void> {
    this.running = false;
    this.abort?.abort();
    this.abort = undefined;
    const connectionId = this.connectionId;
    this.connectionId = undefined;
    if (connectionId !== undefined) {
      await this.unregisterOwned(connectionId);
    }
    this.setState({ phase: 'stopped' });
  }

  /** Best-effort unregister carrying the owned identity; the server fences a
   * stale identity to a no-op, so this never closes another tab's binding. */
  // （上の JSDoc の訳）所有していた識別子付きでのベストエフォートな登録解除。サーバーは古い識別子を
  // 何もしない処理として扱う（fence）ので、これが別タブのバインディングを閉じることは決してない。
  private async unregisterOwned(connectionId: string): Promise<void> {
    try {
      await this.options.fetch(this.url('unregister'), {
        method: 'POST',
        headers: this.headers(true),
        body: JSON.stringify({
          sessionId: this.options.sessionId,
          connectionId,
        }),
      });
    } catch {
      // best-effort: the control plane also drops the binding on SSE close.
      // ベストエフォート: コントロールプレーンは SSE が閉じたときにもバインディングを破棄する。
    }
  }

  // 【補足】SSE の下り通信を受信し続けるループ。
  // 1. requests/stream に POST し、レスポンスボディ（ReadableStream）を読む。
  // 2. 受信したバイトを文字列に追記し、空行 "\n\n" で区切って SSE フレームを 1 つずつ取り出す。
  // 3. request イベントのデータを answer() に渡して応答する（1 件ずつ順に await）。
  // 4. ストリームが正常終了したら、まだ自分の登録かを確認し、そうなら 250ms 後に再接続する。
  // decoder.decode(value, { stream: true }) は、マルチバイト文字がチャンク境界で分断されても正しく復元するための指定。
  private async drain(
    signal: AbortSignal,
    generation: number,
    connectionId: string,
  ): Promise<void> {
    while (this.running) {
      signal.throwIfAborted();
      const response = await this.options.fetch(this.url('requests/stream'), {
        method: 'POST',
        headers: this.headers(true),
        body: JSON.stringify({
          sessionId: this.options.sessionId,
          generation,
          connectionId,
        }),
        signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`request stream failed with HTTP ${response.status}`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary: number;
          while ((boundary = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const data = sseData(frame);
            if (data !== undefined)
              await this.answer(data, signal, generation, connectionId);
          }
        }
      } finally {
        reader.releaseLock();
      }
      if (!this.running) return;
      signal.throwIfAborted();
      // A clean end (the emitter's idle timeout) is not a lost binding: reopen
      // the downlink while the binding still carries this registration's
      // identity. A closed, rotated, or superseded binding ends the bridge.
      // 日本語
      // 正常終了（送信側のアイドルタイムアウト）はバインディングの喪失ではない: バインディングが
      // まだこの登録の識別子を持っている間は下り通信を開き直す。閉じられた・入れ替わった・
      // 置き換えられたバインディングならブリッジを終了する。
      let owned: boolean;
      try {
        owned = await this.ownsConnection(signal, connectionId, generation);
      } catch (probeFailure) {
        if (signal.aborted) throw probeFailure;
        // A transient probe failure (5xx / network) is not a lost binding: the
        // server may still keep the registration active. Retry the downlink
        // instead of permanently ending it on a single blip.
        // 日本語
        // 一時的なプローブ失敗（5xx / ネットワーク）はバインディングの喪失ではない: サーバーは
        // まだ登録を有効にしているかもしれない。1 回の揺らぎで恒久的に終わらせず、下り通信を再試行する。
        await new Promise((resolve) => setTimeout(resolve, 250));
        continue;
      }
      if (!owned) {
        this.running = false;
        this.setState({
          phase: 'failed',
          code: 'client_files_stream_closed',
          message: 'The client files request stream closed.',
        });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  // 【補足】SSE で届いた 1 件の要求に応答する。data は {requestId, payloadJson} 形式の JSON で、
  // payloadJson の中身が MCP の JSON-RPC 要求。LocalFilesMcpServer.handle() で処理し、
  // 結果を responses に POST する（rpcRequestId で要求と対応付ける）。
  // 不正な形式のデータは黙って無視する。handle() が undefined（通知）なら client_files_offline を返す。
  private async answer(
    data: string,
    signal: AbortSignal,
    generation: number,
    connectionId: string,
  ): Promise<void> {
    let payload: { requestId?: string; payloadJson?: string };
    try {
      payload = JSON.parse(data) as {
        requestId?: string;
        payloadJson?: string;
      };
    } catch {
      return;
    }
    if (
      typeof payload.requestId !== 'string' ||
      typeof payload.payloadJson !== 'string'
    ) {
      return;
    }
    let request: JsonRpcRequest;
    try {
      request = JSON.parse(payload.payloadJson) as JsonRpcRequest;
    } catch {
      return;
    }
    const response = await this.options.server.handle(request);
    if (signal.aborted) return;
    const post = (body: Record<string, unknown>) =>
      this.options.fetch(this.url('responses'), {
        method: 'POST',
        headers: this.headers(true),
        body: JSON.stringify({
          sessionId: this.options.sessionId,
          generation,
          connectionId,
          rpcRequestId: payload.requestId,
          ...body,
        }),
        signal,
      });
    const posted = await post(
      response !== undefined
        ? { responseJson: JSON.stringify(response) }
        : { errorCode: 'client_files_offline' },
    );
    if (!posted.ok) {
      // A refused answer must never be silently dropped: the queued request
      // would otherwise settle only at its TTL while the panel stays connected.
      // The control plane's exception advice wraps the code as {error:{code}};
      // accept that production envelope (and a bare top-level code as fallback).
      // 日本語
      // 拒否された応答を黙って捨ててはいけない: そうすると、パネルは接続中のまま、キューに入った
      // 要求は TTL でしか決着しなくなる。コントロールプレーンの例外アドバイス（exception advice）は
      // コードを {error:{code}} で包むので、本番のその形式を受け付ける（フォールバックとして最上位の code も）。
      const refusal = (await posted.json().catch(() => ({}))) as {
        code?: string;
        error?: { code?: string };
      };
      const refusalCode = refusal.code ?? refusal.error?.code;
      if (refusalCode === 'client_files_payload_too_large') {
        // The result exceeded the relay's payload bound. Deliver a small
        // isError result so the model learns to page with offset/limit instead
        // of receiving nothing; the bound is server-side, so keep this tiny.
        // 日本語
        // 結果が中継のペイロード上限を超えた。小さな isError の結果を返し、モデルが何も受け取れない
        // のではなく offset/limit でページングすることを学べるようにする。上限はサーバー側で決まるので、
        // このメッセージ自体はごく小さく保つ。
        const bounded = await post({
          responseJson: JSON.stringify({
            jsonrpc: '2.0',
            id: request.id ?? null,
            result: {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: 'The client file result exceeded the relay payload limit. Request a smaller range with offset/limit.',
                },
              ],
            },
          }),
        });
        if (!bounded.ok) {
          throw new Error(
            `client files answer refused with HTTP ${bounded.status}`,
          );
        }
        return;
      }
      if (refusalCode === 'client_files_request_not_found') {
        // The request's TTL already settled it (a slow tool call). That is not
        // a lost binding: the registration is healthy, so do not tear it down.
        // 日本語
        // 要求は TTL で既に決着している（遅いツール呼び出し）。これはバインディングの喪失ではない:
        // 登録は健全なので、後片付けしてはいけない。
        return;
      }
      throw new Error(`client files answer refused with HTTP ${posted.status}`);
    }
  }
}

/** Extracts the concatenated `data:` lines of one SSE frame, if any. */
// （上の JSDoc の訳）1 つの SSE フレームから `data:` 行を連結して取り出す（あれば）。
// 【補足】SSE の形式例: "event: request\ndata: {...}"。event が request 以外、または data が無ければ undefined。
function sseData(frame: string): string | undefined {
  const lines = frame.split('\n');
  let event = '';
  const data: string[] = [];
  for (const line of lines) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trim());
  }
  if (event !== REQUEST_EVENT || data.length === 0) return undefined;
  return data.join('\n');
}
