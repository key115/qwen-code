/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-harness セッションの
// POST /session/:id/client-files ルート（hosted-harness-session/configuration-routes.ts）のテスト。
// このルートは、ブラウザーが許可したローカルフォルダーを MCP（Model Context Protocol）で公開する
// 「リレー（relay）」サーバーを Session に登録（register）/ 解除（unregister）する。
// 登録されたツール群（カタログ）は HostedClientFilesSession（hosted-client-files-session.ts）が保持し、
// 以降の Turn でモデルに提示される（hosted-workspace-tool-turn.ts）。
// 検証する主な観点:
//   1. client-files を宣言しないプロファイル（前景専用・メモリのみ・外部 Shell）では register を 409 で拒否
//   2. 正常な登録→ツール数の報告→解除
//   3. 世代番号（generation）による古い解除要求の無視
//   4. 不正ペイロード（400）・リレー到達不能（503）・未知セッション/他人のクライアント ID（404）
//   5. Turn がブロック中でも unregister だけは受け付ける
// 共通フィクスチャ（app / headers / store / state など）は hosted-harness-session.test-helper.ts にある。
import {
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  settleTimeoutMs,
  state,
  store,
} from './hosted-harness-session.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostedToolRecoveryRequiredError } from './hosted-workspace-tool-turn.js';

describe('client files registration route', () => {
  // This describe is top-level, so it does not inherit the no-tool-session
  // fixture's fresh runtime root; give each test its own so a fixed session id
  // never lands on a prior test's journal.
  // この describe はトップレベルなので、ツール無しセッション用フィクスチャ（useHostedTextSession）が
  // 用意する新しいランタイムルートを引き継がない。そこで各テストに専用のルートを与え、固定の
  // セッション ID（SESSION_ID）が前のテストのジャーナルに書き込まれてしまわないようにする。
  // 【補足】state.root は app() が registerHostedHarnessSessionRoutes に渡す保存先ディレクトリ。
  beforeEach(async () => {
    state.root = await mkdtemp(path.join(tmpdir(), 'hosted-harness-test-'));
  });
  afterEach(async () => {
    await rm(state.root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  });

  // 【補足】偽のリレー（MCP サーバー）を Node の http サーバーで作る。JSON-RPC 2.0 を最小限だけ実装:
  //   - POST 以外: DELETE（MCP セッション終了）は 200、それ以外は 405
  //   - id の無いメッセージ（通知 notification）: 202 Accepted を返すだけ
  //   - initialize: プロトコルバージョンと tools 機能を返す
  //   - tools/list: 引数 tools をそのまま返す（ツール数を変えて登録結果を観察するため）
  //   - それ以外（tools/call 等）: 'ok' というテキスト結果
  // 本物のリレーはブラウザー側にあるが、テストではネットワーク越しの MCP ハンドシェイクだけ再現できればよい。
  function relayPeerServer(
    tools: Array<{
      name: string;
      description: string;
      inputSchema: { type: string };
    }>,
  ) {
    return createServer((req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(req.method === 'DELETE' ? 200 : 405);
        res.end();
        return;
      }
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const message = JSON.parse(body) as { id?: unknown; method?: string };
        if (message.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        const result =
          message.method === 'initialize'
            ? {
                protocolVersion: '2024-11-05',
                capabilities: { tools: {} },
                serverInfo: { name: 'relay', version: '1.0.0' },
              }
            : message.method === 'tools/list'
              ? { tools }
              : { content: [{ type: 'text', text: 'ok' }] };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
      });
    });
  }

  // 【補足】ツール 1 個（read_file）を持つリレーを 127.0.0.1 の空きポート（listen(0)）で起動し、
  // サーバーと MCP エンドポイント URL を返す。後片付け（close）は各テストの finally で行う。
  async function relayPeer() {
    const peer = relayPeerServer([
      {
        name: 'read_file',
        description: 'Read a client file',
        inputSchema: { type: 'object' },
      },
    ]);
    await new Promise<void>((resolve) => peer.listen(0, '127.0.0.1', resolve));
    const port = (peer.address() as { port: number }).port;
    return { peer, url: `http://127.0.0.1:${port}/mcp` };
  }

  // 【補足】client-files を宣言する 'hosted-workspace-files/1' プロファイルで Session を作り、
  // サーバー・セッション ID・クライアント ID を返す。clientId は以降のリクエストの
  // X-Qwen-Client-Id ヘッダーに使い、「このセッションの所有クライアントか」の確認に用いられる。
  async function sessionWithClient() {
    const sessionId = randomUUID();
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-files/1',
    });
    expect(created.status).toBe(200);
    return {
      server,
      sessionId,
      clientId: created.body.clientId as string,
    };
  }

  it('refuses register for a foregroundOnly Session that never declares client-files', async () => {
    // A foregroundOnly Session's Turns drop the client-files lane, so a relay
    // client would be held for tools no Turn hands out. Register must refuse
    // (409) while unregister stays admitted. Removing the guard turns this red.
    // 前景専用（foregroundOnly）の Session の Turn は client-files の経路を落とすので、リレーの
    // クライアントを登録しても、どの Turn も配らないツールのために接続を握り続けることになる。
    // そのため register は 409 で拒否し、unregister は受け付けたままにしなければならない。
    // このガードを消すとこのテストは失敗する。
    // 【補足】dispatch-register.json は Java 側（managed-agent-server）のテストと共有するフィクスチャで、
    // 本物の登録要求の形（action/serverId/generation/url/token）を持つ。url だけ偽リレーに差し替える。
    const { peer, url } = await relayPeer();
    const sessionId = randomUUID();
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-shell/1',
      foregroundOnly: true,
    });
    expect(created.status).toBe(200);
    const clientId = created.body.clientId as string;
    try {
      const dispatch = JSON.parse(
        await readFile(
          new URL(
            '../../../managed-agent-server/verification/src/test/resources/clientfiles/dispatch-register.json',
            import.meta.url,
          ),
          'utf8',
        ),
      ) as Record<string, unknown>;
      const registered = await headers(
        supertest(server).post(`/session/${sessionId}/client-files`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({ ...dispatch, url });
      expect(registered.status).toBe(409);
      expect(registered.body.code).toBe(
        'hosted_client_files_profile_unsupported',
      );
      const unregistered = await headers(
        supertest(server).post(`/session/${sessionId}/client-files`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({ action: 'unregister' });
      expect(unregistered.status).toBe(200);
    } finally {
      await headers(supertest(server).delete(`/session/${sessionId}`)).set(
        'X-Qwen-Client-Id',
        clientId,
      );
      await new Promise<void>((resolve) => {
        peer.close(() => resolve());
        peer.closeAllConnections();
      });
    }
  });

  it('refuses register for a memory-only Session that never declares client-files', async () => {
    // A memory-only Session (no toolProfile) returns before the client-files
    // declaration push, so register must refuse (409) while unregister stays
    // admitted. Removing the !toolProfile half of the guard turns this red.
    // メモリのみの Session（toolProfile 無し）は client-files の宣言を積む前に戻ってしまうので、
    // register は 409 で拒否し、unregister は受け付けたままにする必要がある。
    // ガードのうち !toolProfile の部分を消すとこのテストは失敗する。
    const { peer, url } = await relayPeer();
    const sessionId = randomUUID();
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId,
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    expect(created.status).toBe(200);
    const clientId = created.body.clientId as string;
    try {
      const dispatch = JSON.parse(
        await readFile(
          new URL(
            '../../../managed-agent-server/verification/src/test/resources/clientfiles/dispatch-register.json',
            import.meta.url,
          ),
          'utf8',
        ),
      ) as Record<string, unknown>;
      const registered = await headers(
        supertest(server).post(`/session/${sessionId}/client-files`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({ ...dispatch, url });
      expect(registered.status).toBe(409);
      expect(registered.body.code).toBe(
        'hosted_client_files_profile_unsupported',
      );
      const unregistered = await headers(
        supertest(server).post(`/session/${sessionId}/client-files`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({ action: 'unregister' });
      expect(unregistered.status).toBe(200);
    } finally {
      await headers(supertest(server).delete(`/session/${sessionId}`)).set(
        'X-Qwen-Client-Id',
        clientId,
      );
      await new Promise<void>((resolve) => {
        peer.close(() => resolve());
        peer.closeAllConnections();
      });
    }
  });

  it('refuses register for an external-Shell Session that never declares client-files', async () => {
    // The external-Shell branch of declarations() returns its own tool list
    // without ever calling clientFilesDeclarations(), and the profile's create
    // path does not require foregroundOnly — so register must refuse (409)
    // while unregister stays admitted. Removing the external predicate from
    // the register guard turns this red.
    // declarations() の外部 Shell 分岐は独自のツール一覧を返し、clientFilesDeclarations() を
    // 一度も呼ばない。しかもこのプロファイルの作成経路は foregroundOnly を要求しない。
    // したがって register は 409 で拒否し、unregister は受け付けたままにする必要がある。
    // register ガードから外部プロファイル判定（isHostedWorkspaceExternalProfile）を消すと失敗する。
    // 【補足】captureBytes は外部 Shell プロファイルの作成に必要な出力キャプチャ上限。
    const { peer, url } = await relayPeer();
    const sessionId = randomUUID();
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-external-shell/1',
      captureBytes: 4096,
    });
    expect(created.status).toBe(200);
    const clientId = created.body.clientId as string;
    try {
      const dispatch = JSON.parse(
        await readFile(
          new URL(
            '../../../managed-agent-server/verification/src/test/resources/clientfiles/dispatch-register.json',
            import.meta.url,
          ),
          'utf8',
        ),
      ) as Record<string, unknown>;
      const registered = await headers(
        supertest(server).post(`/session/${sessionId}/client-files`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({ ...dispatch, url });
      expect(registered.status).toBe(409);
      expect(registered.body.code).toBe(
        'hosted_client_files_profile_unsupported',
      );
      const unregistered = await headers(
        supertest(server).post(`/session/${sessionId}/client-files`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({ action: 'unregister' });
      expect(unregistered.status).toBe(200);
    } finally {
      await headers(supertest(server).delete(`/session/${sessionId}`)).set(
        'X-Qwen-Client-Id',
        clientId,
      );
      await new Promise<void>((resolve) => {
        peer.close(() => resolve());
        peer.closeAllConnections();
      });
    }
  });

  it('registers a relay, reports the tool count, and unregisters', async () => {
    const { peer, url } = await relayPeer();
    const { server, sessionId, clientId } = await sessionWithClient();
    try {
      // The Java relay service test asserts its dispatch against this same
      // fixture; only the live peer URL is substituted here.
      // Java 側のリレーサービスのテストも同じフィクスチャに対してディスパッチ内容を検証している。
      // ここでは実際に動いている偽リレーの URL だけを差し替える。
      // 【補足】TS 側と Java 側が同じ JSON を使うことで、両者の要求形式のずれ（契約違反）を検出できる。
      // 期待: generation=1 で登録され、偽リレーの tools/list が返すツール数 1 が toolCount として返る。
      const dispatch = JSON.parse(
        await readFile(
          new URL(
            '../../../managed-agent-server/verification/src/test/resources/clientfiles/dispatch-register.json',
            import.meta.url,
          ),
          'utf8',
        ),
      ) as Record<string, unknown>;
      const registered = await headers(
        supertest(server).post(`/session/${sessionId}/client-files`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({ ...dispatch, url });
      expect(registered.status).toBe(200);
      expect(registered.body).toMatchObject({
        registered: true,
        generation: 1,
        toolCount: 1,
      });
      const unregistered = await headers(
        supertest(server).post(`/session/${sessionId}/client-files`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({ action: 'unregister' });
      expect(unregistered.status).toBe(200);
      expect(unregistered.body.registered).toBe(false);
    } finally {
      await headers(supertest(server).delete(`/session/${sessionId}`)).set(
        'X-Qwen-Client-Id',
        clientId,
      );
      await new Promise<void>((resolve) => {
        peer.close(() => resolve());
        peer.closeAllConnections();
      });
    }
  });

  it('a stale unregister does not drop a newer registration catalog', async () => {
    // The two relay peers advertise different tool counts, so the catalog a
    // registration leaves installed is observable through the toolCount a
    // later lower-generation register reports: a no-op downgrade returns the
    // current catalog's count, while a fresh install returns the new peer's.
    // 2 つのリレーは異なるツール数を広告するので、ある登録がインストールしたまま残っているカタログは、
    // 後から世代番号の小さい register が報告する toolCount で観察できる: 何もしない格下げ
    // （no-op downgrade）なら現在のカタログの個数が返り、新規インストールなら新しいリレーの個数が返る。
    // 【補足】世代番号（generation）はブラウザー側がリレーを張り直すたびに増やす番号。
    // 古い世代の後片付け（unregister）が遅れて届いても、新しい世代の登録を消してはいけない。
    const toolsPeer = (toolCount: number) =>
      relayPeerServer(
        Array.from({ length: toolCount }, (_, i) => ({
          name: `read_file_${i}`,
          description: 'Read a client file',
          inputSchema: { type: 'object' },
        })),
      );
    const peerOne = toolsPeer(1);
    const peerTwo = toolsPeer(2);
    await new Promise<void>((resolve) =>
      peerOne.listen(0, '127.0.0.1', resolve),
    );
    await new Promise<void>((resolve) =>
      peerTwo.listen(0, '127.0.0.1', resolve),
    );
    const urlOne = `http://127.0.0.1:${(peerOne.address() as { port: number }).port}/mcp`;
    const urlTwo = `http://127.0.0.1:${(peerTwo.address() as { port: number }).port}/mcp`;
    const { server, sessionId, clientId } = await sessionWithClient();
    try {
      const dispatch = JSON.parse(
        await readFile(
          new URL(
            '../../../managed-agent-server/verification/src/test/resources/clientfiles/dispatch-register.json',
            import.meta.url,
          ),
          'utf8',
        ),
      ) as Record<string, unknown>;
      const register = (generation: number, url: string) =>
        headers(supertest(server).post(`/session/${sessionId}/client-files`))
          .set('X-Qwen-Client-Id', clientId)
          .send({ ...dispatch, url, generation });
      expect((await register(1, urlOne)).body.toolCount).toBe(1);
      expect((await register(2, urlTwo)).body.toolCount).toBe(2);
      // A stale teardown for generation 1 must not drop the generation-2
      // catalog. Re-registering generation 1 stays a no-op and reports the
      // still-installed generation-2 catalog (2 tools), not peer one's single
      // tool — which is what a wrongly cleared catalog would reinstall.
      // 世代 1 の古い後片付けで世代 2 のカタログを捨ててはいけない。世代 1 を再登録しても何も起きず、
      // まだインストールされている世代 2 のカタログ（ツール 2 個）が報告される。もし誤ってカタログが
      // 消されていたら、リレー 1 の 1 個のツールが再インストールされてしまう。
      const stale = await headers(
        supertest(server).post(`/session/${sessionId}/client-files`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({ action: 'unregister', generation: 1 });
      expect(stale.status).toBe(200);
      expect((await register(1, urlOne)).body.toolCount).toBe(2);
      // The matching teardown clears the catalog, so a later generation-1
      // registration installs peer one's single tool again.
      // 世代が一致する後片付けはカタログを消すので、その後の世代 1 の登録ではリレー 1 の 1 個のツールが
      // 再びインストールされる。
      const current = await headers(
        supertest(server).post(`/session/${sessionId}/client-files`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({ action: 'unregister', generation: 2 });
      expect(current.status).toBe(200);
      expect((await register(1, urlOne)).body.toolCount).toBe(1);
    } finally {
      await headers(supertest(server).delete(`/session/${sessionId}`)).set(
        'X-Qwen-Client-Id',
        clientId,
      );
      await new Promise<void>((resolve) => {
        peerOne.close(() => resolve());
        peerOne.closeAllConnections();
      });
      await new Promise<void>((resolve) => {
        peerTwo.close(() => resolve());
        peerTwo.closeAllConnections();
      });
    }
  });

  // 【補足】generation は 1 以上の安全な整数でなければならない。0 を渡すと入力検証で 400
  // （invalid_client_files_registration）になり、リレーへの接続は試みない。
  it('refuses an invalid registration payload', async () => {
    const { server, sessionId, clientId } = await sessionWithClient();
    try {
      const bad = await headers(
        supertest(server).post(`/session/${sessionId}/client-files`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          action: 'register',
          serverId: 'local-files',
          generation: 0,
          url: 'http://127.0.0.1:1/mcp',
          token: 't',
        });
      expect(bad.status).toBe(400);
      expect(bad.body.code).toBe('invalid_client_files_registration');
    } finally {
      await headers(supertest(server).delete(`/session/${sessionId}`)).set(
        'X-Qwen-Client-Id',
        clientId,
      );
    }
  });

  // 【補足】ポート 1 には誰も listen していないので MCP 接続に失敗する。入力自体は正しいため 400 ではなく、
  // 「一時的に利用不可」を表す 503（client_files_relay_unavailable）が返ることを確認する。
  it('refuses a registration whose relay cannot be reached', async () => {
    const { server, sessionId, clientId } = await sessionWithClient();
    try {
      const unreachable = await headers(
        supertest(server).post(`/session/${sessionId}/client-files`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          action: 'register',
          serverId: 'local-files',
          generation: 1,
          url: 'http://127.0.0.1:1/mcp',
          token: 't',
        });
      expect(unreachable.status).toBe(503);
      expect(unreachable.body.code).toBe('client_files_relay_unavailable');
    } finally {
      await headers(supertest(server).delete(`/session/${sessionId}`)).set(
        'X-Qwen-Client-Id',
        clientId,
      );
    }
  });

  // 【補足】存在しないセッション ID、および他人の（一致しない）クライアント ID はどちらも 404。
  // 他人のセッションの存在を 403 などで漏らさないよう、「見つからない」と同じ扱いにしている【推測】。
  it('refuses an unknown session and a wrong client id', async () => {
    const { server, sessionId, clientId } = await sessionWithClient();
    try {
      const unknown = await headers(
        supertest(server).post(
          '/session/99999999-9999-4999-8999-999999999999/client-files',
        ),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({ action: 'unregister' });
      expect(unknown.status).toBe(404);
      const wrongClient = await headers(
        supertest(server).post(`/session/${sessionId}/client-files`),
      )
        .set('X-Qwen-Client-Id', '99999999-9999-4999-8999-999999999999')
        .send({ action: 'unregister' });
      expect(wrongClient.status).toBe(404);
    } finally {
      await headers(supertest(server).delete(`/session/${sessionId}`)).set(
        'X-Qwen-Client-Id',
        clientId,
      );
    }
  });

  it('admits unregister during a blocked Turn but still refuses register', async () => {
    const { peer, url } = await relayPeer();
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-files/1',
    });
    expect(created.status).toBe(200);
    const clientId = created.body.clientId as string;
    try {
      const dispatch = JSON.parse(
        await readFile(
          new URL(
            '../../../managed-agent-server/verification/src/test/resources/clientfiles/dispatch-register.json',
            import.meta.url,
          ),
          'utf8',
        ),
      ) as Record<string, unknown>;
      const registered = await headers(
        supertest(server).post(`/session/${SESSION_ID}/client-files`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({ ...dispatch, url });
      expect(registered.status).toBe(200);

      // Park a Turn so the Session is blocked (an active Turn would gate
      // register); unregister must still be admitted so the catalog does not
      // outlive the binding.
      // Turn を停止（park）させて Session をブロック状態にする（アクティブな Turn があれば register は
      // ゲートされる）。それでも unregister は受け付けなければならない。さもないとカタログが
      // 結び付き（binding）より長生きしてしまう。
      // 【補足】手順:
      //   1. モデルのモックに HostedToolRecoveryRequiredError を 1 回だけ投げさせる
      //      （ストアが失われたなど、回復が必要な状況を模擬）
      //   2. /prompt を送ると 202 で受理され、Turn は非同期に失敗して recoveryBlocked=true になる
      //   3. vi.waitFor で /status をポーリングし、ブロック状態になるまで待つ
      //   4. register は 409（hosted_turn_active）、unregister は 200 になることを確認
      // payloadDigest はプロンプト JSON の SHA-256 で、サーバー側で再送の同一性確認に使われる。
      state.model.mockRejectedValueOnce(
        new HostedToolRecoveryRequiredError(new Error('store gone')),
      );
      const prompt = [{ type: 'text', text: 'hello' }];
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send({
          prompt,
          promptId: PROMPT_ID,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        })
        .expect(202);
      await vi.waitFor(
        async () => {
          const status = await headers(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          ).set('X-Qwen-Client-Id', clientId);
          expect(status.body.recoveryBlocked).toBe(true);
        },
        { timeout: settleTimeoutMs() },
      );

      const blockedRegister = await headers(
        supertest(server).post(`/session/${SESSION_ID}/client-files`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({ ...dispatch, url, generation: 2 });
      expect(blockedRegister.status).toBe(409);
      expect(blockedRegister.body.code).toBe('hosted_turn_active');

      const unregistered = await headers(
        supertest(server).post(`/session/${SESSION_ID}/client-files`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({ action: 'unregister' });
      expect(unregistered.status).toBe(200);
      expect(unregistered.body.registered).toBe(false);
    } finally {
      await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
        'X-Qwen-Client-Id',
        clientId,
      );
      await new Promise<void>((resolve) => {
        peer.close(() => resolve());
        peer.closeAllConnections();
      });
    }
  });
});
