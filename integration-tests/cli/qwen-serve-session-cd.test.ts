import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { Storage, type ChatRecord } from '@qwen-code/qwen-code-core';
import { spawnDaemon, type SpawnedDaemon } from './_daemon-harness.js';

// 【補足】このファイルの役割: `qwen serve` daemon の POST /session/:id/cd（セッション単位の作業ディレクトリ変更）が、
// プライマリ以外に追加登録したワークスペース（secondary）のセッションでも正しく働くことを検証する統合テスト。
// 主な検証点:
// 1. 同じワークスペース内の 2 セッションがそれぞれ別ディレクトリへ独立に cd できる（互いに影響しない）。
// 2. ワークスペース外（primary や、primary を指すシンボリックリンク escaped）への cd は
//    400 containment_violation で拒否される（パスの封じ込め＝ワークスペース境界のセキュリティ）。
// 3. daemon 再起動後にセッションを load し直し、再度 cd を適用できる（Git リポジトリでなくても動く）。
// 4. ワークスペースをシンボリックリンク経由で登録した場合（symlinked）でも、実パスで正しく解決される。
// ルート実装は packages/cli/src/serve/routes/session.ts の 'POST /session/:id/cd'。
// シェル実行（POST /session/:id/shell）を使うため daemon を --enable-session-shell 付きで起動する。

// 【補足】rootKind: 'ordinary' はワークスペースを実パスで、'symlinked' はシンボリックリンク（Windows ではジャンクション）
// 経由で登録する。ファイル末尾の it.each から両方のパターンで呼ばれる。
async function verifySecondarySessionCd(rootKind: 'ordinary' | 'symlinked') {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'qwen-session-cd-'),
  );
  const root = await fs.realpath(directory);
  const primary = path.join(root, 'primary');
  const secondary = path.join(root, 'secondary');
  const home = path.join(root, 'home');
  const qwenHome = path.join(home, '.qwen');
  const runtime = path.join(root, 'runtime');
  const sessionDirectory = path.join(secondary, 'sessions', 'session-a');
  const neighborDirectory = path.join(secondary, 'sessions', 'session-b');
  for (const target of [
    primary,
    qwenHome,
    runtime,
    sessionDirectory,
    neighborDirectory,
  ]) {
    await fs.mkdir(target, { recursive: true });
  }
  const registrationPath =
    rootKind === 'symlinked' ? path.join(root, 'secondary-alias') : secondary;
  if (rootKind === 'symlinked') {
    await fs.symlink(
      secondary,
      registrationPath,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  }
  // 【補足】隔離した QWEN_HOME に settings.json を書き、OpenAI 互換プロバイダーの偽モデルを選択させる。
  // baseUrl はポート 9（discard）で、このテストではモデルを呼ばない（cd とシェルだけを使う）。
  await fs.writeFile(
    path.join(qwenHome, 'settings.json'),
    JSON.stringify({
      security: { auth: { selectedType: 'openai' } },
      modelProviders: {
        openai: [
          {
            id: 'fake-model',
            baseUrl: 'http://127.0.0.1:9/v1',
            envKey: 'OPENAI_API_KEY',
          },
        ],
      },
    }),
  );
  // 【補足】QWEN_SERVE_NO_PERSISTENT_REGISTRATION=1 はワークスペース登録の永続化
  // （packages/cli/src/serve/run-qwen-serve.ts の WorkspaceRegistrationStore）を無効にする。
  // そのため再起動後は secondary の登録や生存セッションが自動復元されない。
  const env = {
    HOME: home,
    QWEN_HOME: qwenHome,
    QWEN_RUNTIME_DIR: runtime,
    QWEN_SERVE_NO_PERSISTENT_REGISTRATION: '1',
    OPENAI_API_KEY: 'fake-key',
    OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
    OPENAI_MODEL: 'fake-model',
    QWEN_MODEL: 'fake-model',
  };
  let daemon: SpawnedDaemon | undefined;
  // 【補足】daemon を起動し、POST /workspaces で secondary（または別名リンク）を追加ワークスペースとして登録する。
  // 再起動テストのため 2 回呼ばれる。
  const start = async () => {
    daemon = await spawnDaemon({
      workspaceCwd: primary,
      env,
      bootTimeoutMs: 60_000,
      extraArgs: ['--enable-session-shell'],
    });
    const registered = await post('/workspaces', { cwd: registrationPath });
    expect(registered.status, await registered.text()).toBe(201);
  };
  // 【補足】認証付き POST ヘルパー。clientId を渡すと X-Qwen-Client-Id ヘッダーを付ける
  // （セッションに attach したクライアントとして操作するため。cd / shell はこれが必要）。
  // `...(cond ? {...} : {})` は条件付きでプロパティを足すスプレッド構文の定番パターン。
  const post = (route: string, body: unknown, clientId?: string) =>
    fetch(`${daemon!.base}${route}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${daemon!.token}`,
        'Content-Type': 'application/json',
        ...(clientId ? { 'X-Qwen-Client-Id': clientId } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
  // 【補足】指定 cwd で新しいセッションを作る。sessionScope: 'thread' は既存セッションへ相乗り（attach）せず
  // 常に新規作成させる指定で、attached が false であることも確認している。
  const create = async (cwd: string) => {
    const response = await post('/session', { cwd, sessionScope: 'thread' });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.attached).toBe(false);
    return body as {
      sessionId: string;
      clientId: string;
      workspaceCwd: string;
    };
  };
  // 【補足】セッションのシェルで `node -p "process.cwd()"` を実行し、実際のカレントディレクトリを取得する。
  // cd が API 上だけでなく実プロセスの cwd に反映されたかを確かめるための観測手段。
  const shellCwd = async (session: { sessionId: string; clientId: string }) => {
    const response = await post(
      `/session/${session.sessionId}/shell`,
      { command: 'node -p "process.cwd()"' },
      session.clientId,
    );
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.exitCode).toBe(0);
    return body.output.trim() as string;
  };
  try {
    await start();
    const session = await create(secondary);
    const neighbor = await create(secondary);
    const primarySession = await create(primary);
    // 【補足】3 セッションをそれぞれの目的ディレクトリへ cd させる。secondary 側は登録パス（symlinked なら別名）
    // 基準のパスで指定し、シェルの cwd が実パス（targetDirectory）になることを確認する。
    // `as const` はタプルの各要素型を固定し、分割代入で [セッション, パス] の型を保つため。
    for (const [target, targetDirectory] of [
      [session, sessionDirectory],
      [neighbor, neighborDirectory],
      [primarySession, primary],
    ] as const) {
      const response = await post(
        `/session/${target.sessionId}/cd`,
        {
          path:
            target === primarySession
              ? targetDirectory
              : path.join(
                  registrationPath,
                  path.relative(secondary, targetDirectory),
                ),
        },
        target.clientId,
      );
      expect(response.status, await response.text()).toBe(200);
      expect(await shellCwd(target)).toBe(targetDirectory);
    }
    // 【補足】ワークスペース外への脱出を試す: primary そのものと、secondary 内に置いた primary へのシンボリックリンク。
    // どちらも 400 containment_violation で拒否され、各セッションの cwd が変わらないことを確認する。
    const escaped = path.join(secondary, 'escaped');
    await fs.symlink(
      primary,
      escaped,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    for (const target of [primary, escaped]) {
      const response = await post(
        `/session/${session.sessionId}/cd`,
        { path: target },
        session.clientId,
      );
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(body.code).toBe('containment_violation');
    }
    expect(await shellCwd(session)).toBe(sessionDirectory);
    expect(await shellCwd(neighbor)).toBe(neighborDirectory);
    expect(session.workspaceCwd).toBe(secondary);

    // 【補足】再起動シナリオ: daemon を止め、組み込み側（embedding caller）が保存したという想定で
    // セッションの履歴ファイル（chats/<sessionId>.jsonl、ChatRecord を 1 行 1 JSON で並べた JSONL）を直接書く。
    // Storage.runWithRuntimeBaseDir は QWEN_RUNTIME_DIR を基準にプロジェクトディレクトリを解決するための
    // core（@qwen-code/qwen-code-core）の API。`daemon!` の `!` は非 null アサーション（null でないと型に伝える）。
    await daemon!.dispose();
    const projectDir = Storage.runWithRuntimeBaseDir(runtime, secondary, () =>
      new Storage(secondary).getProjectDir(),
    );
    const chats = path.join(projectDir, 'chats');
    await fs.mkdir(chats, { recursive: true });
    const userUuid = randomUUID();
    const records: ChatRecord[] = [
      {
        type: 'user',
        uuid: userUuid,
        parentUuid: null,
        sessionId: session.sessionId,
        timestamp: new Date().toISOString(),
        cwd: secondary,
        version: '1.0.0',
        message: {
          role: 'user',
          parts: [{ text: 'Fixture persisted by the embedding caller.' }],
        },
      },
      {
        type: 'assistant',
        uuid: randomUUID(),
        parentUuid: userUuid,
        sessionId: session.sessionId,
        timestamp: new Date().toISOString(),
        cwd: secondary,
        version: '1.0.0',
        message: { role: 'model', parts: [{ text: 'Ready.' }] },
      },
    ];
    await fs.writeFile(
      path.join(chats, `${session.sessionId}.jsonl`),
      records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    // 【補足】再起動後に secondary を再登録し、セッションを load → 再度 cd → シェルの cwd を確認する。
    // 最後に、load していない neighbor は再起動後に生存していないため status が 404 になることを確認する【推測】。
    await start();
    const restoredResponse = await post(`/session/${session.sessionId}/load`, {
      cwd: secondary,
    });
    const restored = await restoredResponse.json();
    expect(restoredResponse.status, JSON.stringify(restored)).toBe(200);
    const relocated = await post(
      `/session/${session.sessionId}/cd`,
      { path: sessionDirectory },
      restored.clientId,
    );
    expect(relocated.status, await relocated.text()).toBe(200);
    expect(
      await shellCwd({
        sessionId: session.sessionId,
        clientId: restored.clientId,
      }),
    ).toBe(sessionDirectory);
    const neighborStatus = await fetch(
      `${daemon!.base}/session/${neighbor.sessionId}/status`,
      {
        headers: { Authorization: `Bearer ${daemon!.token}` },
        signal: AbortSignal.timeout(10_000),
      },
    );
    expect(neighborStatus.status).toBe(404);
  } finally {
    await daemon?.dispose();
    await fs.rm(directory, { recursive: true, force: true });
  }
}

// 【補足】it.each で 'ordinary' / 'symlinked' の 2 パターンを同じ検証関数で実行する（%s にパターン名が入る）。
// 第 3 引数 180_000 はテストのタイムアウト（ミリ秒）。daemon を 2 回起動するため長めにしている。
it.each(['ordinary', 'symlinked'] as const)(
  'relocates secondary sessions independently and reapplies cd after restart without Git (%s root)',
  verifySecondarySessionCd,
  180_000,
);
