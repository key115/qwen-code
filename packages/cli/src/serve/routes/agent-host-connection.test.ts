/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createWorkspaceGenerationGuard,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  registerAgentHostRemoteConnectRoute,
  registerAgentHostRuntimeRoutes,
} from './agent-host-connection.js';

// 【補足】このファイルの役割: packages/cli/src/serve/routes/agent-host-connection.ts の単体テスト。
// 対象は 2 種類のルート:
// - registerAgentHostRuntimeRoutes(): このデーモンを Agent Host（エージェント実行側）として扱うルート
//   （GET hosts/service = 自己紹介、POST hosts/connect = コーディネーターへの参加、DELETE hosts/connect = 離脱）
// - registerAgentHostRemoteConnectRoute(): コーディネーター側から、リモートのデーモンに「こちらへ接続して」と
//   依頼するルート（POST hosts/remote-connect。登録トークン enrollment を発行してリモートへ渡す）
// 接続の実体（agent-host-client.js）、接続レコードの保存ファイル（agent-host-connections.js）、
// プログラム検出（agent-host-programs.js）、コアのエンロール発行はすべてモックし、ルートの分岐だけを検証する。
// 保存ファイルを本物で動かす結合寄りのテストは agent-host-connection-unreadable.test.ts にある。
// 本番での登録元は packages/cli/src/serve/server.ts の registerAgentHostRuntimeRoutes() 呼び出しなど。

// 【補足】vi.mock のファクトリーから参照するモック関数を vi.hoisted() でまとめて作る
// （vi.mock はファイル先頭へ巻き上げられるため、通常の const では初期化前参照になる）。
const {
  issueEnrollment,
  writeStderrLine,
  startConnection,
  stopConnection,
  saveConnection,
  removeConnection,
  findConnection,
  findConnectionChecked,
} = vi.hoisted(() => ({
  issueEnrollment: vi.fn(),
  writeStderrLine: vi.fn(),
  startConnection: vi.fn(),
  stopConnection: vi.fn(),
  saveConnection: vi.fn(),
  removeConnection: vi.fn(),
  findConnection: vi.fn(),
  findConnectionChecked: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/agents/workspace-agents/store.js', () => ({
  issueAgentHostEnrollment: issueEnrollment,
}));
vi.mock('../../utils/stdioHelpers.js', () => ({ writeStderrLine }));
vi.mock('../agent-host-client.js', () => ({
  startAgentHostConnection: startConnection,
  stopAgentHostConnection: stopConnection,
  normalizeServerUrl: (value: string) => value.replace(/\/$/, ''),
}));
vi.mock('../agent-host-connections.js', () => ({
  saveAgentHostConnection: saveConnection,
  removeAgentHostConnection: removeConnection,
  findAgentHostConnection: findConnection,
  findAgentHostConnectionChecked: findConnectionChecked,
}));
vi.mock('../agent-host-programs.js', () => ({
  getHostProgramProbe: async () => [
    { program: 'qwen', available: true },
    { program: 'claude', available: true, version: '2.1.0' },
    { program: 'codex', available: false, reason: 'not installed' },
  ],
  availablePrograms: (probes: Array<{ program: string; available: boolean }>) =>
    probes.filter((probe) => probe.available).map((probe) => probe.program),
}));

// 【補足】プログラム検出は qwen・claude が利用可能、codex は未インストールという固定結果を返す。
// 後続のテストで providers が ['qwen', 'claude'] になるのはこの設定による。

// 【補足】各テスト後に、vi.stubGlobal で差し替えた fetch などのグローバルを戻し、全モックの実装と呼び出し記録を消す。
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

// 【補足】remote-connect の処理中に「選択中のワークスペースランタイム」が別オブジェクトに入れ替わった場合の競合検査。
// - stage='service': リモートの /service 問い合わせ（fetch）の最中に入れ替わる → エンロール発行前に 409 で中止
// - stage='enrollment': エンロール（登録トークン）発行の最中に入れ替わる → 発行はされたが、そのトークンを
//   古いランタイムの文脈でリモートへ渡さずに 409 で中止（トークン 'must-not-leave-this-runtime' の名前どおり）
// どちらも fetch は /service の 1 回だけで、2 本目（参加要求）は送られないことを確認する。
it.each(['service', 'enrollment'] as const)(
  'stops remote connect when the selected runtime changes during %s',
  async (stage) => {
    const original = {
      workspaceId: 'workspace',
      workspaceCwd: '/selected',
      generationGuard: createWorkspaceGenerationGuard(),
    } as WorkspaceRuntime;
    let current = original;
    const fetch = vi.fn(async () => {
      if (stage === 'service') current = { ...original };
      return new Response(JSON.stringify({ protocol: 2, providers: ['qwen'] }));
    });
    vi.stubGlobal('fetch', fetch);
    issueEnrollment.mockImplementation(async () => {
      current = { ...original };
      return { token: 'must-not-leave-this-runtime' };
    });
    const app = express();
    app.use(express.json());
    registerAgentHostRemoteConnectRoute(
      app,
      '/agent',
      () => current,
      () => (_req, _res, next) => next(),
    );
    const response = await request(app)
      .post('/agent/hosts/remote-connect')
      .send({
        remoteUrl: 'https://worker.example',
        serverUrl: 'https://coordinator.example',
        remoteCwd: '/remote',
        remoteToken: 'remote-token',
        provider: 'qwen',
      });
    expect(response.status).toBe(409);
    expect(fetch).toHaveBeenCalledOnce();
    expect(issueEnrollment).toHaveBeenCalledTimes(stage === 'service' ? 0 : 1);
  },
);

// 【補足】平文 HTTP で登録トークンがマシン外に出る場合だけ、発行前に stderr へ警告を出すことを検証する。
// 表の各行は [ラベル, remoteUrl, serverUrl（コールバック先）, 警告するか]。
// - remote か callback のどちらかが LAN 上の http なら警告する
// - 両方ループバック（127.0.0.1 / localhost）の http や https なら警告しない
// issueEnrollment のモック内で writeStderrLine の呼び出し回数を確認しているのは、警告が「発行より前」に
// 出ていることを保証するため。
it.each([
  [
    'an http remote',
    'http://192.168.1.20:4170',
    'https://coordinator.example',
    true,
  ],
  [
    'an http callback',
    'https://worker.example',
    'http://192.168.1.10:4170',
    true,
  ],
  ['loopback http', 'http://127.0.0.1:4171', 'http://localhost:4170', false],
  ['https', 'https://worker.example', 'https://coordinator.example', false],
] as const)(
  'warns before issuing an enrollment token over %s only when cleartext leaves the machine',
  async (_label, remoteUrl, serverUrl, warns) => {
    const runtime = {
      workspaceId: 'workspace',
      workspaceCwd: '/selected',
      generationGuard: createWorkspaceGenerationGuard(),
    } as WorkspaceRuntime;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              protocol: 2,
              providers: ['qwen'],
              connected: true,
            }),
          ),
      ),
    );
    issueEnrollment.mockImplementation(async () => {
      expect(writeStderrLine).toHaveBeenCalledTimes(warns ? 1 : 0);
      return { token: 'enrollment-token' };
    });
    const app = express();
    app.use(express.json());
    registerAgentHostRemoteConnectRoute(
      app,
      '/agent',
      () => runtime,
      () => (_req, _res, next) => next(),
    );

    const response = await request(app)
      .post('/agent/hosts/remote-connect')
      .send({
        remoteUrl,
        serverUrl,
        remoteCwd: '/remote',
        remoteToken: 'remote-token',
        provider: 'qwen',
        allowHttp: true,
      });

    expect(response.status).toBe(200);
    expect(issueEnrollment).toHaveBeenCalledOnce();
    if (warns)
      expect(writeStderrLine).toHaveBeenCalledWith(
        expect.stringContaining('enrollment token'),
      );
    else expect(writeStderrLine).not.toHaveBeenCalled();
  },
);

// 【補足】世代ガード（generationGuard）を持たないランタイムでは、途中でのランタイム入れ替わりを検出できないため
// 参加要求を 409 で拒否することを検証する（安全側に倒す）。
it('rejects a Host connection when the runtime has no generation guard', async () => {
  const runtime = {
    workspaceId: 'workspace',
    workspaceCwd: '/selected',
  } as WorkspaceRuntime;
  const app = express();
  app.use(express.json());
  registerAgentHostRuntimeRoutes(
    app,
    '/agent',
    () => runtime,
    () => (_req, _res, next) => next(),
  );

  const response = await request(app).post('/agent/hosts/connect').send({
    serverUrl: 'https://coordinator.example',
    workspaceId: 'workspace',
    enrollmentToken: 'fresh-token',
    provider: 'qwen',
  });

  expect(response.status).toBe(409);
});

// 【補足】ランタイム側ルートを '/agent' 配下に登録した express アプリを作る共通ヘルパー。認証ミドルウェアは素通し。
function runtimeApp(runtime: WorkspaceRuntime) {
  const app = express();
  app.use(express.json());
  registerAgentHostRuntimeRoutes(
    app,
    '/agent',
    () => runtime,
    () => (_req, _res, next) => next(),
  );
  return app;
}

// 【補足】世代ガード付きの「選択中ランタイム」を毎回新しく作るファクトリー。
// `({ ... }) as WorkspaceRuntime` はオブジェクトリテラルを丸括弧で囲んで式として返し、型アサーションしている。
const selected = () =>
  ({
    workspaceId: 'workspace',
    workspaceCwd: '/selected',
    generationGuard: createWorkspaceGenerationGuard(),
  }) as WorkspaceRuntime;

// 【補足】GET hosts/service が Host プロトコル v2・作業ディレクトリ・利用可能なプログラム（providers）を返し、
// programs には利用不可（codex）も含めた検出結果 3 件すべてが入ることを検証する。
it('describes this daemon as a v2 Host with its probed programs', async () => {
  const response = await request(runtimeApp(selected())).get(
    '/agent/hosts/service',
  );

  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({
    protocol: 2,
    workspaceCwd: '/selected',
    providers: ['qwen', 'claude'],
  });
  expect(response.body.programs).toHaveLength(3);
});

// 【補足】provider 未指定でも参加でき、serverUrl の末尾スラッシュが正規化され、allowHttp は既定 false になる。
// 参加成功後は再起動後の復元用に接続レコード（serverUrl / workspaceId / workspaceCwd / allowHttp）を保存し、
// 応答は saved: true で saveError を含まないことを検証する。
it('connects without a provider and remembers the connection', async () => {
  startConnection.mockResolvedValue({ recorded: true });
  saveConnection.mockResolvedValue(undefined);

  const response = await request(runtimeApp(selected()))
    .post('/agent/hosts/connect')
    .send({
      serverUrl: 'https://coordinator.example/',
      workspaceId: 'ws_1',
      enrollmentToken: 'fresh-token',
    });

  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({
    connected: true,
    saved: true,
    recorded: true,
    providers: ['qwen', 'claude'],
  });
  expect(response.body).not.toHaveProperty('saveError');
  expect(startConnection).toHaveBeenCalledWith(
    expect.objectContaining({
      serverUrl: 'https://coordinator.example',
      workspaceId: 'ws_1',
      enrollmentToken: 'fresh-token',
      allowHttp: false,
    }),
  );
  expect(saveConnection).toHaveBeenCalledWith({
    serverUrl: 'https://coordinator.example',
    workspaceId: 'ws_1',
    workspaceCwd: '/selected',
    allowHttp: false,
  });
});

// 【補足】join() で参加したときに保存・検索・削除の対象になる接続レコードの期待値。
const joined = {
  serverUrl: 'https://coordinator.example',
  workspaceId: 'ws_1',
  workspaceCwd: '/selected',
  allowHttp: false,
};

// 【補足】選択中ランタイムで POST /agent/hosts/connect（参加）を送るヘルパー。
function join() {
  return request(runtimeApp(selected())).post('/agent/hosts/connect').send({
    serverUrl: 'https://coordinator.example',
    workspaceId: 'ws_1',
    enrollmentToken: 'fresh-token',
  });
}

// 【補足】参加はできたが接続レコードの保存（ロック取得）に失敗したケース。応答は 200 のまま
// connected: true / saved: false / saveError を返し、stderr にも保存失敗を記録する。
it('reports a join it could not save as connected but not saved', async () => {
  // The token is spent by now, so this must stay a success: a client told
  // the join failed would rerun it with the same token.
  // この時点でトークンは消費済みなので、成功扱いのままでなければならない: 参加が失敗したと伝えられた
  // クライアントは、同じ（もう使えない）トークンで再実行してしまう。
  startConnection.mockResolvedValue({ recorded: true });
  saveConnection.mockRejectedValue(
    new Error('Lock file is already being held'),
  );
  findConnection.mockResolvedValue(undefined);

  const response = await join();

  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({
    connected: true,
    saved: false,
    saveError: 'Lock file is already being held',
  });
  expect(writeStderrLine).toHaveBeenCalledWith(
    'qwen serve: could not save the Agent Host connection: Lock file is already being held',
  );
});

// 【補足】保存に失敗した場合でも、資格情報（credential）側に参加が記録されたか（recorded）を応答に含めることを検証する。
// クライアントは recorded を見て「再実行を勧めるかどうか」の案内を切り替えられる。
it.each([true, false])(
  'reports whether the credential recorded the join (recorded: %s), so a client can gate its rerun advice',
  async (recorded) => {
    startConnection.mockResolvedValue({ recorded });
    saveConnection.mockRejectedValue(new Error('disk full'));
    findConnection.mockResolvedValue(undefined);

    const response = await join();

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      connected: true,
      saved: false,
      recorded,
      saveError: 'disk full',
    });
  },
);

// 【補足】保存に失敗しても、同じ接続（serverUrl + workspaceId + workspaceCwd）の以前のレコードが残っていれば
// saved: true として扱う（saveError は含めないが stderr には記録する）ことを検証する。
it('reports a join as saved when an earlier record for it still stands', async () => {
  // A rejoin whose save failed still reconnects after a restart, from the
  // record the previous join left.
  // 保存に失敗した再参加でも、前回の参加が残したレコードから再起動後に再接続される。
  startConnection.mockResolvedValue({ recorded: true });
  saveConnection.mockRejectedValue(new Error('disk full'));
  findConnection.mockResolvedValue({ ...joined, allowHttp: true });

  const response = await join();

  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ connected: true, saved: true });
  expect(response.body).not.toHaveProperty('saveError');
  expect(findConnection).toHaveBeenCalledWith(joined);
  expect(writeStderrLine).toHaveBeenCalledWith(
    'qwen serve: could not save the Agent Host connection: disk full',
  );
});

it.each([
  [
    'cannot be parsed',
    Object.assign(new Error('unexpected content in /q/connections.json'), {
      code: 'ECORRUPT',
    }),
    'Could not read the saved Agent Host connections, so nothing was stopped: unexpected content in /q/connections.json. Fix or remove that file, then retry. Forgetting the connection failed with: EROFS: read-only file system',
  ],
  [
    'was written by a newer version',
    Object.assign(
      new Error(
        'connections.json was written by a newer version of Qwen Code (schema 2); not replacing it.',
      ),
      { code: 'ENEWERSCHEMA' },
    ),
    'Could not forget the saved connection, so nothing was stopped: connections.json was written by a newer version of Qwen Code (schema 2); not replacing it. This version does not reconnect from that file, so the connection ends when this daemon stops.',
  ],
] as const)(
  'says what helps when the saved connections %s',
  async (_label, cause, message) => {
    // The removal failed before it read the file (a read-only directory);
    // the lookup finds why the file cannot be used.
    // 削除はファイルを読む前に失敗し（読み取り専用ディレクトリ）、その後の検索でファイルが使えない理由が判明する。
    // 【補足】理由ごとに利用者が取れる対処を案内する: 壊れている（ECORRUPT）なら「修正か削除して再試行」、
    // 新しいバージョンが書いた（ENEWERSCHEMA）なら「この版では再接続されず、デーモン停止で接続が終わる」。
    removeConnection.mockRejectedValue(
      Object.assign(new Error('EROFS: read-only file system'), {
        code: 'EROFS',
      }),
    );
    findConnectionChecked.mockResolvedValue({
      kind: 'unreadable',
      error: cause,
    });

    const response = await disconnect();

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: message });
    expect(stopConnection).not.toHaveBeenCalled();
  },
);

// 【補足】参加自体が失敗（無効/期限切れのトークン）したら 400 でエラー文を返し、接続レコードは保存しない。
it('saves nothing for a join that fails', async () => {
  startConnection.mockRejectedValue(
    new Error('Invalid or expired Agent Host enrollment token.'),
  );

  const response = await join();

  expect(response.status).toBe(400);
  expect(response.body).toEqual({
    error: 'Invalid or expired Agent Host enrollment token.',
  });
  expect(saveConnection).not.toHaveBeenCalled();
});

// 【補足】remote-connect はリモートの /service（調査）と参加要求の 2 本の fetch を送る。参加側の応答
// （connected: true だが saved: false, saveError あり）を加工せずそのまま呼び出し元へ返すことを検証する。
it('passes on, unchanged, a remote join that could not be saved', async () => {
  const runtime = selected();
  // Each leg answers as its handler does, so passing on the probe's answer
  // instead of the join's would show.
  // 各段（/service と参加要求）はそれぞれのハンドラーと同じ形で応答する。こうしておけば、誤って参加ではなく
  // 調査（probe）の応答を返す実装だった場合に差が表れる。
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async (url: string) =>
        new Response(
          JSON.stringify(
            url.endsWith('/service')
              ? { protocol: 2, providers: ['qwen'] }
              : {
                  protocol: 2,
                  providers: ['qwen'],
                  connected: true,
                  saved: false,
                  saveError: 'disk full',
                },
          ),
        ),
    ),
  );
  issueEnrollment.mockResolvedValue({ token: 'enrollment-token' });
  const app = express();
  app.use(express.json());
  registerAgentHostRemoteConnectRoute(
    app,
    '/agent',
    () => runtime,
    () => (_req, _res, next) => next(),
  );

  const response = await request(app).post('/agent/hosts/remote-connect').send({
    remoteUrl: 'https://worker.example',
    serverUrl: 'https://coordinator.example',
    remoteCwd: '/remote',
    remoteToken: 'remote-token',
  });

  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({
    connected: true,
    saved: false,
    saveError: 'disk full',
  });
});

// 【補足】AbortSignal.timeout をスパイして、/service 調査は 20 秒、参加要求は 90 秒のタイムアウトになることを確認する。
// 参加要求が先にタイムアウトすると、リモート側では参加（トークン消費）済みなのに失敗と報告されてしまうため。
it('gives the remote join longer than the service probe, so a spent token is not reported as failed', async () => {
  // The remote's join is program probes, enrollment and heartbeats (up to
  // 10 s each) and a save that can wait about 13.5 s for its lock.
  // リモート側の参加処理は、プログラム検出・エンロール・ハートビート（各最大 10 秒）と、
  // ロック待ちで約 13.5 秒かかりうる保存から成る。
  const runtime = selected();
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const fetch = vi.fn(
    async () =>
      new Response(
        JSON.stringify({ protocol: 2, providers: ['qwen'], connected: true }),
      ),
  );
  vi.stubGlobal('fetch', fetch);
  issueEnrollment.mockResolvedValue({ token: 'enrollment-token' });
  const app = express();
  app.use(express.json());
  registerAgentHostRemoteConnectRoute(
    app,
    '/agent',
    () => runtime,
    () => (_req, _res, next) => next(),
  );

  try {
    const response = await request(app)
      .post('/agent/hosts/remote-connect')
      .send({
        remoteUrl: 'https://worker.example',
        serverUrl: 'https://coordinator.example',
        remoteCwd: '/remote',
        remoteToken: 'remote-token',
      });

    expect(response.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([20_000, 90_000]);
  } finally {
    timeout.mockRestore();
  }
});

// 【補足】切断の正常系: 保存レコードを削除してから接続を停止し、200 を返す。
// invocationCallOrder（vitest がモック呼び出しに振る全体通し番号）で「削除が停止より先」という順序を検証する。
it('disconnects and forgets a saved connection', async () => {
  stopConnection.mockReturnValue(false);
  removeConnection.mockResolvedValue(true);

  const response = await request(runtimeApp(selected()))
    .delete('/agent/hosts/connect')
    .send({ serverUrl: 'https://coordinator.example', workspaceId: 'ws_1' });

  expect(response.status).toBe(200);
  expect(response.body).toEqual({ disconnected: true });
  expect(removeConnection).toHaveBeenCalledWith(joined);
  expect(stopConnection).toHaveBeenCalledWith(joined);
  // Forgotten before it is stopped (see the next case).
  // 停止より前に記録を消している（理由は後続のケースを参照）。
  expect(removeConnection.mock.invocationCallOrder[0]).toBeLessThan(
    stopConnection.mock.invocationCallOrder[0]!,
  );
});

// 【補足】選択中ランタイムで DELETE /agent/hosts/connect（切断）を送るヘルパー。
function disconnect() {
  return request(runtimeApp(selected()))
    .delete('/agent/hosts/connect')
    .send({ serverUrl: 'https://coordinator.example', workspaceId: 'ws_1' });
}

// 【補足】保存ファイルがロック中（ELOCKED）なら 503「混雑中・再試行して」を返し、接続も止めず、
// ファイルの再読込（findConnectionChecked）もしないことを検証する。
it('answers busy, and stops nothing, when the saved connections are locked', async () => {
  // A held lock clears soon; the file is not read past it, since another
  // writer may be about to change it.
  // 保持されたロックはすぐ解ける。別の書き込み側がファイルを変えようとしている最中かもしれないので、
  // ロックを無視してファイルを読むことはしない。
  removeConnection.mockRejectedValue(
    Object.assign(new Error('Lock file is already being held'), {
      code: 'ELOCKED',
    }),
  );

  const response = await disconnect();

  expect(response.status).toBe(503);
  expect(response.body).toEqual({
    error:
      'The saved Agent Host connections are busy, so nothing was stopped. Retry the request.',
  });
  expect(stopConnection).not.toHaveBeenCalled();
  expect(findConnectionChecked).not.toHaveBeenCalled();
});

// 【補足】ロックを長く持ちすぎて別の書き込み側に奪われた（ECOMPROMISED）場合も、ELOCKED と同じく 503 で再試行を促す。
it('answers busy, and stops nothing, when another writer took the lock over', async () => {
  // The removal was refused before it wrote, so a retry can go through.
  // 削除は書き込む前に拒否されたので、再試行すれば通りうる。
  removeConnection.mockRejectedValue(
    Object.assign(new Error('Held the lock too long'), {
      code: 'ECOMPROMISED',
    }),
  );

  const response = await disconnect();

  expect(response.status).toBe(503);
  expect(response.body).toEqual({
    error:
      'The saved Agent Host connections are busy, so nothing was stopped. Retry the request.',
  });
  expect(stopConnection).not.toHaveBeenCalled();
  expect(findConnectionChecked).not.toHaveBeenCalled();
});

// 【補足】保存ファイルが新しいスキーマ（ENEWERSCHEMA）の場合は、再試行では解決しないため 400 で理由を伝える。
it('says why, and stops nothing, when a newer version wrote the saved connections', async () => {
  // Retrying cannot help, so the reason is passed on instead of "Retry".
  // 再試行しても解決しないので、「再試行して」ではなく理由をそのまま伝える。
  removeConnection.mockRejectedValue(
    Object.assign(
      new Error(
        'connections.json was written by a newer version of Qwen Code (schema 2); not replacing it.',
      ),
      { code: 'ENEWERSCHEMA' },
    ),
  );

  const response = await disconnect();

  expect(response.status).toBe(400);
  expect(response.body).toEqual({
    error:
      'Could not forget the saved connection, so nothing was stopped: connections.json was written by a newer version of Qwen Code (schema 2); not replacing it. This version does not reconnect from that file, so the connection ends when this daemon stops.',
  });
  expect(stopConnection).not.toHaveBeenCalled();
  expect(findConnectionChecked).not.toHaveBeenCalled();
});

// 【補足】削除が権限エラー（EACCES）で失敗し、検索するとレコードがまだ存在する（found）場合は、接続を止めずに 400。
it('leaves the connection as it was when it cannot forget its saved record', async () => {
  // Stopping it would abort its turns, and the restore loop would
  // reconnect the record it still finds saved a few seconds later.
  // 止めてしまうと実行中のターンが中断され、しかも数秒後に復元ループがまだ保存されているレコードを見つけて再接続してしまう。
  removeConnection.mockRejectedValue(
    Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
  );
  findConnectionChecked.mockResolvedValue({ kind: 'found', record: joined });

  const response = await disconnect();

  expect(response.status).toBe(400);
  expect(response.body).toEqual({
    error:
      'Could not forget the saved connection, so nothing was stopped: EACCES: permission denied',
  });
  expect(stopConnection).not.toHaveBeenCalled();
});

it.each([true, false])(
  'stops a connection with no saved record even when the file cannot be written (running: %s)',
  async (running) => {
    // Joined at boot, or a join that was not saved: the restore loop has
    // nothing to bring it back from.
    // 起動時に参加した接続や、保存されなかった参加: 復元ループが復活させる元のレコードが無い。
    // 【補足】そのため書き込みに失敗しても、レコードが absent と確認できれば停止してよい。
    // 応答の disconnected は「実際に動いていた接続を止めたか」（running）をそのまま反映する。
    removeConnection.mockRejectedValue(
      Object.assign(new Error('EACCES: permission denied'), {
        code: 'EACCES',
      }),
    );
    findConnectionChecked.mockResolvedValue({ kind: 'absent' });
    stopConnection.mockReturnValue(running);

    const response = await disconnect();

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ disconnected: running });
    expect(findConnectionChecked).toHaveBeenCalledWith(joined);
    expect(stopConnection).toHaveBeenCalledWith(joined);
  },
);

it('refuses to stop when the saved connections cannot be read', async () => {
  // The Critical: an unreadable file (a transient EMFILE/EIO, a mode change)
  // is not "no record". removeAgentHostConnection failed, and the lookup
  // cannot confirm the record is gone, so stopping would abort the turns and
  // the restore loop would reconnect the record still on disk — undoing the
  // disconnect. Refuse instead.
  //
  // 日本語
  // 重大指摘（Critical）の再発防止: 読めないファイル（一時的な EMFILE/EIO、パーミッション変更）は
  // 「レコード無し」ではない。removeAgentHostConnection は失敗し、検索でもレコードが消えたと確認できないので、
  // 停止すれば実行中のターンが中断され、ディスクに残ったレコードを復元ループが再接続して切断が取り消される。
  // 代わりに拒否する。
  removeConnection.mockRejectedValue(
    Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' }),
  );
  findConnectionChecked.mockResolvedValue({
    kind: 'unreadable',
    error: Object.assign(
      new Error("EACCES: permission denied, open '/q/connections.json'"),
      { code: 'EACCES' },
    ),
  });

  const response = await disconnect();

  // Says why: a retry helps a transient error, not a permission.
  // 理由を伝える: 再試行は一時的なエラーには効くが、権限の問題には効かないため。
  expect(response.status).toBe(400);
  expect(response.body).toEqual({
    error:
      "Could not read the saved Agent Host connections, so nothing was stopped: EACCES: permission denied, open '/q/connections.json'",
  });
  expect(stopConnection).not.toHaveBeenCalled();
});

// 【補足】削除対象のレコードが元から無かった（removeConnection が false）場合も、接続は停止して 200 を返す。
it('stops a connection whose record was already gone', async () => {
  removeConnection.mockResolvedValue(false);
  stopConnection.mockReturnValue(true);

  const response = await disconnect();

  expect(response.status).toBe(200);
  expect(response.body).toEqual({ disconnected: true });
  expect(stopConnection).toHaveBeenCalledWith(joined);
});

// 【補足】リモートの /service が旧プロトコル v1 を返したら、互換性が無いので 400 で拒否し、
// 登録トークンも発行しない（使われないトークンを作らない）ことを検証する。
it('refuses to pull in a remote that speaks the v1 Host protocol', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify({ protocol: 1, providers: ['qwen'] })),
    ),
  );
  const runtime = selected();
  const app = express();
  app.use(express.json());
  registerAgentHostRemoteConnectRoute(
    app,
    '/agent',
    () => runtime,
    () => (_req, _res, next) => next(),
  );

  const response = await request(app).post('/agent/hosts/remote-connect').send({
    remoteUrl: 'https://worker.example',
    serverUrl: 'https://coordinator.example',
    remoteCwd: '/remote',
    remoteToken: 'remote-token',
  });

  expect(response.status).toBe(400);
  expect(response.body.error).toMatch(/older Agent Host protocol/);
  expect(issueEnrollment).not.toHaveBeenCalled();
});
