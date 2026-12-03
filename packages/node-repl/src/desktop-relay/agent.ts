/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * What one accepted connection on the relay's loopback port gets.
 *
 * The Web Shell on this computer speaks HTTP: `GET /status`, `POST /connect`
 * (approved in a native dialog, then relayed over the daemon's reverse tool
 * channel) and `POST /disconnect`.
 *
 * 日本語
 * リレーのループバックポートで受け付けた 1 本の接続が受け取る処理。
 *
 * このコンピューター上の Web Shell は HTTP で話しかける: `GET /status`、`POST /connect`
 * （ネイティブダイアログで承認された後、デーモンの逆方向ツールチャネル経由で中継される）、
 * そして `POST /disconnect`。
 *
 * 【補足】このファイルの役割: HTTP の各エンドポイントの振る舞い（handleHttpRequest）と、
 * 1 接続を読み取ってディスパッチする serveConnection()。OS 依存の処理（ダイアログ、プロセス操作、
 * ファイル保存、リレー本体の起動）は AgentContext として注入され、本番の配線は runtime.ts の
 * runAgent() にある（テスト agent.test.ts ではモックを注入する）。
 * 【補足】全体の流れ:
 * 1. ブラウザの Web Shell が http://127.0.0.1:47821/connect に {daemonUrl, sessionId, token} を POST
 * 2. Host/Origin を検証し、ネイティブダイアログで承認を得る
 * 3. 202 を返した後（after）、runtime.ts の runRelay() が node_repl 子プロセスを起動し、
 *    acp-relay.ts の AcpRelay がデーモン（qwen serve）の /acp に WebSocket で接続して MCP サーバーとして登録する
 */

import type { Duplex } from 'node:stream';
import type { WorkspaceSelector } from './acp-relay.js';
import {
  formatHttpResponse,
  looksLikeHttp,
  parseHttpRequest,
  type HttpRequest,
  type ParseResult,
} from './http.js';

// 【補足】active.json に記録されるリレーの状態。connecting → registering → connected が稼働中、
// stopped / failed が終了状態。
export type RelayRecordPhase =
  | 'connecting'
  | 'registering'
  | 'connected'
  | 'stopped'
  | 'failed';

/** What is kept on disk about the one relay that may be running. Never the token. （実行中かもしれない唯一のリレーについてディスクに保存する情報。トークンは決して保存しない） */
// 【補足】processIdentity はプロセスタイトル（`qwen-desktop-relay-<乱数>`）。pid の再利用で
// 無関係なプロセスを kill しないよう、`ps` の結果と照合するために使う（runtime.ts の ownsRelayProcess）。
export interface RelayRecord {
  pid: number | null;
  processIdentity?: string;
  origin: string;
  daemonUrl: string;
  sessionId: string;
  phase: RelayRecordPhase;
  message?: string;
  updatedAt: string;
}

// 【補足】/connect のボディを検証した結果。token はデーモンへの Bearer 認証用、
// workspace はセカンダリワークスペースのセッションに接続する場合の指定。
export interface ConnectRequest {
  daemonUrl: string;
  sessionId: string;
  token?: string;
  workspace?: WorkspaceSelector;
}

// 【補足】handleHttpRequest が必要とする外部依存をまとめたインターフェース（依存性注入）。
// Java の DI と同様に、テストではスタブを渡して OS 操作なしで検証できる。
export interface AgentContext {
  port: number;
  version: string;
  /** This process; a record carrying it belongs to the relay about to start here. （このプロセスの pid。これを持つレコードは、ここで起動しようとしているリレーのもの） */
  pid: number;
  processIdentity: string;
  acquireConsentLock(): Promise<(() => void) | undefined>;
  askConsent(message: string): Promise<boolean>;
  readRecord(): RelayRecord | undefined;
  writeRecord(record: RelayRecord): void;
  ownsProcess(pid: number, processIdentity: string): boolean;
  terminate(pid: number): void;
  /** Runs an approved relay until it ends. （承認されたリレーを終了するまで実行する） */
  startRelay(request: ConnectRequest, origin: string): Promise<void>;
  now?: () => Date;
}

export interface HttpOutcome {
  status: number;
  headers: Record<string, string>;
  body: string;
  /** Work that must start only after the response has been sent. （レスポンス送信後に初めて開始すべき処理） */
  // 【補足】/connect では 202 を返してからリレーを開始する。inetd モードでは 1 プロセス 1 接続なので、
  // このプロセスはレスポンス送信後もリレーが終わるまで生き続ける。
  after?: () => Promise<void>;
}

const LIVE_PHASES: ReadonlySet<RelayRecordPhase> = new Set([
  'connecting',
  'registering',
  'connected',
]);
const KNOWN_PATHS = new Set(['/status', '/connect', '/disconnect']);

// 【補足】CORS レスポンスヘッダー。Web Shell のページ（別オリジン）から fetch できるようにする。
// Origin はリクエストのものをそのまま返す（ワイルドカード * ではない）。
export function corsHeaders(origin: string): Record<string, string> {
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    // Chrome asks a loopback server to opt in before a public page may call it.
    // Chrome は、公開ページがループバックのサーバーを呼ぶ前に、サーバー側のオプトインを求める
    // （Private Network Access）。
    'access-control-allow-private-network': 'true',
    'access-control-max-age': '600',
    vary: 'Origin',
  };
}

function json(
  status: number,
  headers: Record<string, string>,
  body: unknown,
): HttpOutcome {
  return {
    status,
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

// 【補足】Origin ヘッダーが http(s) の正規化済みオリジン（例: https://host:port）そのものである場合だけ
// 受け付ける。`null` やパス付きの値などは undefined（＝オリジン無し）扱い。
function webOrigin(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') &&
      url.origin === value
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

// 【補足】`value is string` は型ガード（type predicate）。true を返すと呼び出し側で value が
// string 型に絞り込まれる。空文字・長すぎる文字列・制御文字を含む文字列を弾く。
function boundedString(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

/** Returns the request, or the reason it cannot be one. （検証済みリクエストか、リクエストとして受け付けられない理由の文字列を返す） */
// 【補足】戻り値は `ConnectRequest | string` のユニオン。呼び出し側は typeof で string（エラー）かを判定する。
// daemonUrl は http/https のみで、URL 内の資格情報（user:pass@）は禁止。
export function parseConnectBody(body: string): ConnectRequest | string {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return 'body is not JSON';
  }
  if (value === null || typeof value !== 'object')
    return 'body is not an object';
  const input = value as Record<string, unknown>;
  if (!boundedString(input['daemonUrl'], 2048)) return 'daemonUrl is required';
  let daemon: URL;
  try {
    daemon = new URL(input['daemonUrl']);
  } catch {
    return 'daemonUrl is not a URL';
  }
  if (daemon.protocol !== 'http:' && daemon.protocol !== 'https:') {
    return 'daemonUrl must be http or https';
  }
  if (daemon.username || daemon.password) {
    return 'daemonUrl must not carry credentials';
  }
  if (!boundedString(input['sessionId'], 256)) return 'sessionId is required';
  const request: ConnectRequest = {
    daemonUrl: daemon.toString(),
    sessionId: input['sessionId'],
  };
  const token = input['token'];
  if (token !== undefined) {
    if (!boundedString(token, 4096)) return 'token must be a string';
    request.token = token;
  }
  const workspace = input['workspace'];
  if (workspace !== undefined) {
    const selector = workspace as { kind?: unknown; value?: unknown } | null;
    if (
      selector === null ||
      typeof selector !== 'object' ||
      (selector.kind !== 'id' && selector.kind !== 'cwd') ||
      !boundedString(selector.value, 4096)
    ) {
      return 'workspace must be { kind: "id" | "cwd", value }';
    }
    request.workspace = { kind: selector.kind, value: selector.value };
  }
  return request;
}

// 【補足】ネイティブダイアログに表示する文面。ページのオリジンとデーモンのオリジンが異なる場合は
// その旨を追記し、ユーザーが不審な依頼に気付けるようにする。
export function consentMessage(
  origin: string,
  request: ConnectRequest,
): string {
  const daemon = new URL(request.daemonUrl);
  const lines = [
    `${origin} asks to let a Qwen Code session on ${daemon.host} use this computer.`,
    '',
    'If you allow it, that session can run code on this computer with your permissions and see and control its screen, until you disconnect it or the session ends.',
  ];
  if (daemon.origin !== origin) {
    lines.push(
      '',
      `The page (${origin}) and the session (${daemon.origin}) are on different sites.`,
    );
  }
  lines.push('', `Session: ${request.sessionId}`);
  return lines.join('\n');
}

function currentRecord(ctx: AgentContext): RelayRecord | undefined {
  const record = ctx.readRecord();
  if (record === undefined) return undefined;
  // A relay that died without writing its end still reads as live on disk.
  // 終了を書き込まずに死んだリレーは、ディスク上ではまだ稼働中に見える。
  // 【補足】そのため pid/processIdentity が実在プロセスと一致しなければ stopped とみなして返す（ファイルは書き換えない）。
  if (
    LIVE_PHASES.has(record.phase) &&
    (record.pid === null ||
      record.processIdentity === undefined ||
      !ctx.ownsProcess(record.pid, record.processIdentity))
  ) {
    return { ...record, pid: null, phase: 'stopped' };
  }
  return record;
}

// 【補足】1 つの HTTP リクエストを処理して HttpOutcome を返す本体。
// signal は接続が途中で閉じられたことを伝える中断シグナル（AbortSignal）で、承認待ちの間に
// ブラウザ側が接続を切った場合にリレーを開始しないために使う。
export async function handleHttpRequest(
  request: HttpRequest,
  ctx: AgentContext,
  signal?: AbortSignal,
): Promise<HttpOutcome> {
  // A rebound DNS name reaches this port with a foreign Host header; only the
  // loopback names are accepted, so a page cannot pose as same-origin.
  // DNS リバインディングされたドメイン名でこのポートに到達した場合、Host ヘッダーは外部の名前になる。
  // ループバックの名前だけを受け付けることで、ページが同一オリジンを装えないようにする。
  const host = request.headers['host'];
  if (host !== `127.0.0.1:${ctx.port}` && host !== `localhost:${ctx.port}`) {
    return json(421, {}, { ok: false, code: 'bad_host' });
  }
  const origin = webOrigin(request.headers['origin']);
  const cors = origin === undefined ? {} : corsHeaders(origin);
  const path = request.path.split('?')[0] ?? request.path;

  if (request.method === 'OPTIONS' && KNOWN_PATHS.has(path)) {
    return { status: 204, headers: cors, body: '' };
  }
  const now = (ctx.now?.() ?? new Date()).toISOString();

  if (request.method === 'GET' && path === '/status') {
    const record = currentRecord(ctx);
    // Only the page that started a relay learns what it is connected to.
    // 接続先の情報を知ることができるのは、そのリレーを開始したページ（同じオリジン）だけ。
    const visible =
      record !== undefined && origin !== undefined && record.origin === origin;
    return json(200, cors, {
      ok: true,
      version: ctx.version,
      ...(visible
        ? {
            active: {
              sessionId: record.sessionId,
              daemonUrl: record.daemonUrl,
              phase: record.phase,
              ...(record.message === undefined
                ? {}
                : { message: record.message }),
            },
          }
        : {}),
    });
  }

  if (request.method === 'POST' && path === '/connect') {
    if (origin === undefined) {
      return json(403, cors, {
        ok: false,
        code: 'origin_required',
        message: 'Only a web page can ask for this computer.',
      });
    }
    const parsed = parseConnectBody(request.body);
    if (typeof parsed === 'string') {
      return json(400, cors, {
        ok: false,
        code: 'bad_request',
        message: parsed,
      });
    }
    // 【補足】同意ダイアログは同時に 1 つだけ。inetd モードでは接続ごとに別プロセスなので、
    // プロセス間ロック（runtime.ts の acquireConsentLock: ポートの排他 listen）を使う。
    const release = await ctx.acquireConsentLock();
    if (!release) {
      return json(409, cors, {
        ok: false,
        code: 'consent_busy',
        message:
          'Another approval is pending, or the local approval lock is unavailable. Finish that request before retrying.',
      });
    }
    try {
      if (signal?.aborted)
        return json(409, cors, { ok: false, code: 'cancelled' });
      if (!(await ctx.askConsent(consentMessage(origin, parsed)))) {
        return json(403, cors, { ok: false, code: 'denied' });
      }
      if (signal?.aborted) {
        return json(409, cors, { ok: false, code: 'cancelled' });
      }
      // One relay per computer: an approved connection replaces the previous one.
      // コンピューター 1 台につきリレーは 1 つ。承認された接続が以前の接続を置き換える。
      const previous = ctx.readRecord();
      if (
        typeof previous?.pid === 'number' &&
        previous.pid !== ctx.pid &&
        previous.processIdentity !== undefined &&
        ctx.ownsProcess(previous.pid, previous.processIdentity)
      ) {
        ctx.terminate(previous.pid);
      }
      ctx.writeRecord({
        pid: ctx.pid,
        processIdentity: ctx.processIdentity,
        origin,
        daemonUrl: parsed.daemonUrl,
        sessionId: parsed.sessionId,
        phase: 'connecting',
        updatedAt: now,
      });
      // 【補足】202 Accepted を返し、実際の接続処理は after() でレスポンス送信後に行う。
      // startRelay が例外を投げた場合、レコードがまだ自分（同じ pid）のものなら failed を記録する。
      return {
        ...json(202, cors, { ok: true }),
        after: async () => {
          try {
            await ctx.startRelay(parsed, origin);
          } catch (error) {
            const current = ctx.readRecord();
            if (current?.pid !== ctx.pid) return;
            ctx.writeRecord({
              ...current,
              pid: null,
              phase: 'failed',
              message: error instanceof Error ? error.message : String(error),
              updatedAt: (ctx.now?.() ?? new Date()).toISOString(),
            });
          }
        },
      };
    } finally {
      release();
    }
  }

  // 【補足】切断は、リレーを開始したのと同じオリジンのページからのみ受け付ける。
  // 承認ダイアログは出さない（切断は安全側の操作のため）。
  if (request.method === 'POST' && path === '/disconnect') {
    const record = ctx.readRecord();
    if (
      origin === undefined ||
      record === undefined ||
      record.origin !== origin
    ) {
      return json(409, cors, { ok: false, code: 'not_connected' });
    }
    if (
      typeof record.pid === 'number' &&
      record.pid !== ctx.pid &&
      record.processIdentity !== undefined &&
      ctx.ownsProcess(record.pid, record.processIdentity)
    ) {
      ctx.terminate(record.pid);
    }
    ctx.writeRecord({
      pid: null,
      origin: record.origin,
      daemonUrl: record.daemonUrl,
      sessionId: record.sessionId,
      phase: 'stopped',
      updatedAt: now,
    });
    return json(200, cors, { ok: true });
  }

  return json(404, cors, { ok: false, code: 'not_found' });
}

export interface ConnectionDeps {
  http: AgentContext;
  readTimeoutMs?: number;
}

/** Serves one accepted HTTP connection. （受け付けた HTTP 接続 1 本を処理する） */
// 【補足】処理の流れ:
// 1. readTimeoutMs（既定 10 秒）以内にリクエストが揃わなければソケットを破棄して終了。
// 2. data を受信するたびにバッファへ連結し、先頭が HTTP らしくなければ即切断。
// 3. リクエストが揃ったら handleHttpRequest → レスポンス送信 → outcome.after()（リレー本体）を待つ。
// 4. ソケットが close したら AbortController で処理中のハンドラに中断を伝える。
// Promise はリレーまで含めてすべて終わった時点で resolve される（runtime.ts の runAgent が await する）。
export function serveConnection(
  socket: Duplex,
  deps: ConnectionDeps,
): Promise<void> {
  return new Promise((resolve) => {
    const controller = new AbortController();
    let buffer = Buffer.alloc(0);
    let dispatched = false;
    const timer = setTimeout(() => {
      if (dispatched) return;
      dispatched = true;
      socket.destroy();
      resolve();
    }, deps.readTimeoutMs ?? 10_000);

    const dispatchHttp = async (parsed: ParseResult) => {
      if (parsed.kind === 'invalid') {
        socket.end(
          formatHttpResponse(
            400,
            { 'content-type': 'application/json' },
            JSON.stringify({
              ok: false,
              code: 'bad_request',
              message: parsed.reason,
            }),
          ),
        );
        return;
      }
      if (parsed.kind !== 'complete') return;
      let outcome: HttpOutcome;
      try {
        outcome = await handleHttpRequest(
          parsed.request,
          deps.http,
          controller.signal,
        );
      } catch (error) {
        outcome = json(
          500,
          {},
          {
            ok: false,
            code: 'internal',
            message: error instanceof Error ? error.message : String(error),
          },
        );
      }
      if (controller.signal.aborted) return;
      socket.end(
        formatHttpResponse(outcome.status, outcome.headers, outcome.body),
      );
      await outcome.after?.();
    };

    const onData = (chunk: Buffer) => {
      if (dispatched) return;
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 8 && !buffer.includes(0x0a)) return;
      if (!looksLikeHttp(buffer)) {
        dispatched = true;
        clearTimeout(timer);
        socket.destroy();
        resolve();
        return;
      }
      const parsed = parseHttpRequest(buffer);
      if (parsed.kind === 'incomplete') return;
      dispatched = true;
      clearTimeout(timer);
      socket.off('data', onData);
      void dispatchHttp(parsed).then(resolve, resolve);
    };

    socket.on('error', () => undefined);
    socket.on('close', () => {
      controller.abort();
      if (dispatched) return;
      dispatched = true;
      clearTimeout(timer);
      resolve();
    });
    socket.on('data', onData);
  });
}
