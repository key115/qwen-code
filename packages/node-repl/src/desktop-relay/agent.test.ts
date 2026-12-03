/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Duplex } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  consentMessage,
  handleHttpRequest,
  parseConnectBody,
  serveConnection,
  type AgentContext,
  type RelayRecord,
} from './agent.js';
import type { HttpRequest } from './http.js';

// 【補足】このファイルの役割: agent.ts（デスクトップリレーのループバック HTTP エンドポイント
// GET /status・POST /connect・POST /disconnect の処理）の単体テスト。
// OS 依存の処理（承認ダイアログ・プロセス終了・状態ファイル・リレー起動）は AgentContext として注入される設計なので、
// ここでは vi.fn() のモックやメモリ上の record 変数に差し替えて、HTTP の振る舞いだけを検証する。
// 重点はセキュリティ: 別サイトのページや DNS リバインディングからの操作を拒否し、
// 手元の人の承認なしにこのコンピューターでコードを実行させないこと。
//
// 【補足】ORIGIN は接続元の Web Shell ページのオリジン、HOST はリレーが待ち受けるループバックのアドレス。
const ORIGIN = 'https://devbox.example:4170';
const HOST = '127.0.0.1:47821';

// 【補足】既定の AgentContext を作るヘルパー。承認は常に許可、プロセスは常に自分のもの、時刻は固定。
// record（active.json に相当するリレーの状態）はクロージャ内の変数に保持し、record() / setRecord() で読み書きする。
function context(overrides: Partial<AgentContext> = {}) {
  let record: RelayRecord | undefined;
  const ctx: AgentContext = {
    port: 47821,
    version: '0.1.5',
    pid: 100,
    processIdentity: 'self',
    acquireConsentLock: async () => () => undefined,
    askConsent: vi.fn(async () => true),
    readRecord: () => record,
    writeRecord: (next) => {
      record = next;
    },
    ownsProcess: () => true,
    terminate: vi.fn(),
    startRelay: vi.fn(async () => undefined),
    now: () => new Date('2026-09-14T00:00:00Z'),
    ...overrides,
  };
  return {
    ctx,
    record: () => record,
    setRecord: (next: RelayRecord) => {
      record = next;
    },
  };
}

// 【補足】HttpRequest を組み立てるヘルパー。Host ヘッダーは既定で正しいループバックアドレスを入れる。
function req(
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body = '',
): HttpRequest {
  return { method, path, headers: { host: HOST, ...headers }, body };
}

const connectBody = JSON.stringify({
  daemonUrl: `${ORIGIN}/`,
  sessionId: 'session-1',
  token: 'secret',
});

describe('handleHttpRequest', () => {
  // 【補足】承認ダイアログの同時実行を防ぐロック（acquireConsentLock）の検証:
  // 1. 1 件目の /connect で承認ダイアログを表示中（answer が呼ばれるまで未決）
  // 2. その間に別ページから来た 2 件目は、ダイアログを出さずに 409 consent_busy で拒否
  // 3. 1 件目を拒否（false）すると 403 になり、ロックが解放される
  // 4. ダイアログ自体が例外になった場合も例外を伝えつつロックを解放し、リレーは起動しない
  // ダイアログの連打で利用者に誤って許可させる攻撃を防ぐための仕組み。
  // let answer!: の ! は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション（definite assignment）。
  it('rejects concurrent approvals before prompting and releases admission after denial', async () => {
    let held = false;
    let answer!: (allowed: boolean) => void;
    const { ctx } = context({
      acquireConsentLock: async () => {
        if (held) return undefined;
        held = true;
        return () => {
          held = false;
        };
      },
      askConsent: vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            answer = resolve;
          }),
      ),
    });
    const request = req('POST', '/connect', { origin: ORIGIN }, connectBody);
    const first = handleHttpRequest(request, ctx);
    await vi.waitFor(() => expect(ctx.askConsent).toHaveBeenCalledOnce());
    const second = await handleHttpRequest(
      { ...request, headers: { host: HOST, origin: 'https://other.example' } },
      ctx,
    );
    expect(second.status).toBe(409);
    expect(JSON.parse(second.body).code).toBe('consent_busy');
    expect(ctx.askConsent).toHaveBeenCalledOnce();
    answer(false);
    expect((await first).status).toBe(403);
    expect(held).toBe(false);
    ctx.askConsent = vi.fn(async () => {
      throw new Error('dialog failed');
    });
    await expect(handleHttpRequest(request, ctx)).rejects.toThrow(
      'dialog failed',
    );
    expect(held).toBe(false);
    expect(ctx.startRelay).not.toHaveBeenCalled();
  });

  // 【補足】Host ヘッダーが 127.0.0.1:47821 でない（例: evil.example が DNS リバインディングで 127.0.0.1 を指している）場合は
  // 421 Misdirected Request で拒否し、CORS ヘッダーも返さないこと。
  it('refuses a foreign Host so a rebound DNS name cannot reach the relay', async () => {
    const { ctx } = context();
    const outcome = await handleHttpRequest(
      req('GET', '/status', {
        host: 'evil.example:47821',
        origin: 'http://evil.example:47821',
      }),
      ctx,
    );
    expect(outcome.status).toBe(421);
    expect(outcome.headers['access-control-allow-origin']).toBeUndefined();
  });

  // 【補足】ブラウザーの CORS プリフライト（OPTIONS）に、許可オリジンと Private Network Access の許可ヘッダー
  // （公開サイトからローカルネットワーク宛てのリクエストを許すための opt-in）を返すこと。
  it('answers the preflight with CORS and the private-network opt-in', async () => {
    const { ctx } = context();
    const outcome = await handleHttpRequest(
      req('OPTIONS', '/connect', { origin: ORIGIN }),
      ctx,
    );
    expect(outcome.status).toBe(204);
    expect(outcome.headers).toMatchObject({
      'access-control-allow-origin': ORIGIN,
      'access-control-allow-private-network': 'true',
    });
  });

  // 【補足】正常系: 承認ダイアログに「このコンピューターでコードを実行できる」旨を表示し、許可されたら 202 を返す。
  // 状態ファイルには connecting として記録するがトークン（secret）は保存しない。
  // リレーの起動は応答を返した後（outcome.after）に行う（ブラウザーを待たせないため）。
  it('asks the person at the computer, records the relay, and starts it after the reply', async () => {
    const { ctx, record } = context();
    const outcome = await handleHttpRequest(
      req('POST', '/connect', { origin: ORIGIN }, connectBody),
      ctx,
    );
    expect(ctx.askConsent).toHaveBeenCalledWith(
      expect.stringContaining('can run code on this computer'),
    );
    expect(outcome.status).toBe(202);
    expect(ctx.startRelay).not.toHaveBeenCalled();
    expect(record()).toMatchObject({
      pid: 100,
      processIdentity: 'self',
      origin: ORIGIN,
      phase: 'connecting',
    });
    expect(JSON.stringify(record())).not.toContain('secret');

    await outcome.after?.();
    expect(ctx.startRelay).toHaveBeenCalledWith(
      { daemonUrl: `${ORIGIN}/`, sessionId: 'session-1', token: 'secret' },
      ORIGIN,
    );
  });

  // 【補足】202 を返した後のリレー起動に失敗した場合、after() 自体は例外を投げず、状態ファイルに failed とエラーメッセージを記録すること（/status でページに伝わる）。
  it('records a relay startup failure after returning the accepted response', async () => {
    const { ctx, record } = context({
      startRelay: vi.fn(async () => {
        throw new Error('cannot start relay');
      }),
    });
    const outcome = await handleHttpRequest(
      req('POST', '/connect', { origin: ORIGIN }, connectBody),
      ctx,
    );

    expect(outcome.status).toBe(202);
    await expect(outcome.after?.()).resolves.toBeUndefined();
    expect(record()).toMatchObject({
      pid: null,
      phase: 'failed',
      message: 'cannot start relay',
    });
  });

  // 【補足】利用者が拒否したら 403 denied を返し、リレーも起動せず状態も記録しないこと。
  it('reports a declined request and starts nothing', async () => {
    const { ctx, record } = context({ askConsent: vi.fn(async () => false) });
    const outcome = await handleHttpRequest(
      req('POST', '/connect', { origin: ORIGIN }, connectBody),
      ctx,
    );
    expect(outcome.status).toBe(403);
    expect(JSON.parse(outcome.body)).toEqual({ ok: false, code: 'denied' });
    expect(outcome.after).toBeUndefined();
    expect(record()).toBeUndefined();
  });

  // 【補足】Origin ヘッダーの無いリクエスト（ブラウザー以外からの呼び出し等）では承認ダイアログすら出さずに拒否すること。
  it('never asks for a request without an Origin', async () => {
    const { ctx } = context();
    const outcome = await handleHttpRequest(
      req('POST', '/connect', {}, connectBody),
      ctx,
    );
    expect(outcome.status).toBe(403);
    expect(ctx.askConsent).not.toHaveBeenCalled();
  });

  // 【補足】既にリレーが動いているときに新しい接続が承認されたら、古いリレープロセスを終了させてから置き換えること。
  it('replaces a running relay once the new one is approved', async () => {
    const { ctx, setRecord } = context();
    setRecord({
      pid: 42,
      processIdentity: 'old-relay',
      origin: ORIGIN,
      daemonUrl: `${ORIGIN}/`,
      sessionId: 'old',
      phase: 'connected',
      updatedAt: '',
    });
    await handleHttpRequest(
      req('POST', '/connect', { origin: ORIGIN }, connectBody),
      ctx,
    );
    expect(ctx.terminate).toHaveBeenCalledWith(42);
  });

  // 【補足】/status の active（接続中のセッション情報）は、接続を開始したページと同じオリジンにだけ見せる。他サイトにはバージョンしか返さない。
  it('shows the connection only to the page that started it', async () => {
    const { ctx, setRecord } = context();
    setRecord({
      pid: 42,
      processIdentity: 'old-relay',
      origin: ORIGIN,
      daemonUrl: `${ORIGIN}/`,
      sessionId: 'session-1',
      phase: 'connected',
      updatedAt: '',
    });
    const own = await handleHttpRequest(
      req('GET', '/status', { origin: ORIGIN }),
      ctx,
    );
    expect(JSON.parse(own.body)).toMatchObject({
      ok: true,
      version: '0.1.5',
      active: { sessionId: 'session-1', phase: 'connected' },
    });
    const other = await handleHttpRequest(
      req('GET', '/status', { origin: 'https://other.example' }),
      ctx,
    );
    expect(JSON.parse(other.body)).toEqual({ ok: true, version: '0.1.5' });
  });

  // 【補足】記録上は connected でも、そのプロセスがもう存在しない（ownsProcess が false）なら stopped として報告すること。
  it('reads a relay that died without saying so as stopped', async () => {
    const { ctx, setRecord } = context({ ownsProcess: () => false });
    setRecord({
      pid: 42,
      processIdentity: 'old-relay',
      origin: ORIGIN,
      daemonUrl: `${ORIGIN}/`,
      sessionId: 'session-1',
      phase: 'connected',
      updatedAt: '',
    });
    const outcome = await handleHttpRequest(
      req('GET', '/status', { origin: ORIGIN }),
      ctx,
    );
    expect(JSON.parse(outcome.body).active.phase).toBe('stopped');
  });

  // 【補足】/disconnect は接続を開始したページのオリジンからだけ受け付け、他サイトからは 409 で拒否してプロセスに触れないこと。
  it('disconnects only for the page that connected', async () => {
    const { ctx, setRecord, record } = context();
    setRecord({
      pid: 42,
      processIdentity: 'old-relay',
      origin: ORIGIN,
      daemonUrl: `${ORIGIN}/`,
      sessionId: 'session-1',
      phase: 'connected',
      updatedAt: '',
    });
    const other = await handleHttpRequest(
      req('POST', '/disconnect', { origin: 'https://other.example' }),
      ctx,
    );
    expect(other.status).toBe(409);
    expect(ctx.terminate).not.toHaveBeenCalled();

    const own = await handleHttpRequest(
      req('POST', '/disconnect', { origin: ORIGIN }),
      ctx,
    );
    expect(own.status).toBe(200);
    expect(ctx.terminate).toHaveBeenCalledWith(42);
    expect(record()).toMatchObject({ pid: null, phase: 'stopped' });
  });

  // 【補足】記録に processIdentity が無い場合、pid が OS により別プロセスへ再利用されている可能性があるので、
  // 誤って無関係なプロセスを終了させないよう terminate を呼ばないこと。
  it('does not signal a reused pid without the recorded relay identity', async () => {
    const { ctx, setRecord } = context({ ownsProcess: () => true });
    setRecord({
      pid: 42,
      origin: ORIGIN,
      daemonUrl: `${ORIGIN}/`,
      sessionId: 'old',
      phase: 'connected',
      updatedAt: '',
    });

    await handleHttpRequest(
      req('POST', '/connect', { origin: ORIGIN }, connectBody),
      ctx,
    );
    expect(ctx.terminate).not.toHaveBeenCalled();
  });
});

describe('parseConnectBody / consentMessage', () => {
  // 【補足】/connect の本文検証: JSON でない、http(s) 以外のスキーム、URL 内の認証情報をそれぞれ理由付きの文字列で拒否し、正しければ workspace 指定も含めて返すこと。
  it('validates the daemon URL, session and workspace', () => {
    expect(parseConnectBody('{')).toBe('body is not JSON');
    expect(
      parseConnectBody(
        JSON.stringify({ daemonUrl: 'file:///etc', sessionId: 's' }),
      ),
    ).toBe('daemonUrl must be http or https');
    expect(
      parseConnectBody(
        JSON.stringify({ daemonUrl: 'https://u:p@h/', sessionId: 's' }),
      ),
    ).toBe('daemonUrl must not carry credentials');
    expect(
      parseConnectBody(
        JSON.stringify({
          daemonUrl: 'https://h/',
          sessionId: 's',
          workspace: { kind: 'cwd', value: '/w' },
        }),
      ),
    ).toEqual({
      daemonUrl: 'https://h/',
      sessionId: 's',
      workspace: { kind: 'cwd', value: '/w' },
    });
  });

  // 【補足】ページのオリジンと接続先デーモンが別サイトの場合、承認ダイアログで両方を明示して利用者に注意を促すこと。
  it('names both sites when the page and the session differ', () => {
    const message = consentMessage('https://page.example', {
      daemonUrl: 'https://devbox.example:4170/',
      sessionId: 's',
    });
    expect(message).toContain('session on devbox.example:4170');
    expect(message).toContain('are on different sites');
  });
});

// 【補足】テスト用のメモリ上の双方向ストリーム（Duplex、Java でいう入出力ストリームのペア）。
// push() で受信データを流し込み、_write で書き込まれた応答を written に溜める。本物の TCP ソケットの代わりに使う。
class MemorySocket extends Duplex {
  readonly written: string[] = [];
  override _read(): void {
    // Data is pushed by the test.
    // データはテストから push される。
  }
  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    done: () => void,
  ): void {
    this.written.push(chunk.toString('utf8'));
    done();
  }
}

describe('serveConnection', () => {
  // 【補足】承認ダイアログ表示中にブラウザー側が接続を切った（ソケット破棄）後で利用者が許可しても、
  // 既存のリレーを止めたり新しいリレーを起動したりせず、状態ファイルも変えないこと（応答を受け取れない要求を実行しない）。
  it('leaves the working relay untouched when approval arrives after disconnecting the request', async () => {
    let approve!: (allowed: boolean) => void;
    const { ctx, record, setRecord } = context({
      askConsent: vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            approve = resolve;
          }),
      ),
    });
    const previous: RelayRecord = {
      pid: 200,
      processIdentity: 'previous',
      origin: ORIGIN,
      daemonUrl: `${ORIGIN}/`,
      sessionId: 'old-session',
      phase: 'connected',
      updatedAt: '',
    };
    setRecord(previous);
    const socket = new MemorySocket();
    const done = serveConnection(socket, { http: ctx });
    socket.push(
      `POST /connect HTTP/1.1\r\nHost: ${HOST}\r\nOrigin: ${ORIGIN}\r\nContent-Length: ${Buffer.byteLength(connectBody)}\r\n\r\n${connectBody}`,
    );
    await vi.waitFor(() => expect(ctx.askConsent).toHaveBeenCalledOnce());
    socket.destroy();
    await new Promise<void>((resolve) => socket.once('close', resolve));
    approve(true);
    await done;
    expect(ctx.terminate).not.toHaveBeenCalled();
    expect(ctx.startRelay).not.toHaveBeenCalled();
    expect(record()).toBe(previous);
  });

  // 【補足】ソケットから HTTP リクエストを読み、HTTP/1.1 の応答（CORS ヘッダー付き）を書いてから閉じること。
  it('answers an HTTP request and closes', async () => {
    const { ctx } = context();
    const socket = new MemorySocket();
    const done = serveConnection(socket, {
      http: ctx,
    });
    socket.push(
      `GET /status HTTP/1.1\r\nHost: ${HOST}\r\nOrigin: ${ORIGIN}\r\n\r\n`,
    );
    await done;
    const response = socket.written.join('');
    expect(response.startsWith('HTTP/1.1 200 OK\r\n')).toBe(true);
    expect(response).toContain(`access-control-allow-origin: ${ORIGIN}`);
  });
});
