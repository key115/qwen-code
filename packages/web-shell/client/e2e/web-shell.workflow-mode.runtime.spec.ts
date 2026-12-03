/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  expect,
  test,
  type Browser,
  type Page,
  type TestInfo,
} from '@playwright/test';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DaemonHttpError,
  type DaemonEvent,
  type DaemonSession,
} from '@qwen-code/sdk';
import {
  startFakeOpenAIServer,
  type FakeOpenAIHandler,
} from '../../../../integration-tests/fake-openai-server.js';
import {
  spawnDaemon,
  type SpawnedDaemon,
} from '../../../../integration-tests/cli/_daemon-harness.js';

// 【補足】このファイルの役割: Workflow モードのオン/オフを、モックではなく「本物のデーモン」
// （ビルド済み dist/cli.js を qwen serve 相当で起動）と「本物のブラウザ」で検証する実行時 E2E テスト。
// - LLM は integration-tests/fake-openai-server.js の偽 OpenAI 互換サーバーで代用し、
//   モデルへ送られたリクエスト本文（プロンプト）を検査できるようにする。
// - デーモンの起動/停止は integration-tests/cli/_daemon-harness.js の spawnDaemon() を使う。
// - 検証の主眼:
//   1. 同じセッションを開いた 2 つのブラウザ間でモードが共有され、ターン実行中に切り替えても
//      実行中のストリームを中断しない。
//   2. モードの変化は次のターンのプロンプトに 1 回だけ通知文として入る（on → off で各 1 回、
//      変化が無いターンには入らない）。
//   3. モード変更はそのセッションの記録（jsonl）にだけ永続化され、別ワークスペースのセッションには影響しない。
//   4. デーモン再起動後もモードが復元され、ワークフロー機能が無効化された環境でもオフに戻せる。
// 実行前に `npm run build && npm run bundle` で dist/cli.js が必要。

// 【補足】import.meta.url は ESM で「このファイル自身の URL」。CommonJS の __dirname の代わりに使う。
const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const cliBin = path.join(repoRoot, 'dist/cli.js');
// 【補足】入力欄の「+」メニューが閉じていれば開き、その中の Workflow トグルの Locator を返す。
async function modeSwitch(page: Page) {
  const trigger = page.getByTestId('composer-add-menu-trigger');
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') {
    await trigger.click();
  }
  return page.getByTestId('composer-add-menu-workflow');
}

test.skip(
  process.platform === 'win32',
  'The existing daemon harness is POSIX-only.',
);
// 【補足】実プロセスの起動を伴うため、タイムアウトを 120 秒に延ばす。
test.setTimeout(120_000);

// 【補足】外から release() を呼ぶまで待たせる Promise（バリア）を作る小道具。
// 偽 LLM の応答を途中で止めておく、SSE 購読開始を待つ、などに使う。
function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

// 【補足】`ps` の出力から、指定 pid を根とするプロセスツリー（子・孫…）を列挙する。
// 親 pid が既知集合に含まれる行を、増えなくなるまで繰り返し追加していく（不動点まで探索）。
// デーモンが起動した ACP 子プロセス（--acp）の存在確認や、停止後に全プロセスが終了したかの確認に使う。
function processTree(pid: number) {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], {
    encoding: 'utf8',
  })
    .split('\n')
    .flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      return match
        ? [
            {
              pid: Number(match[1]),
              ppid: Number(match[2]),
              command: match[3]!,
            },
          ]
        : [];
    });
  const owned = new Set([pid]);
  for (let changed = true; changed; ) {
    changed = false;
    for (const row of rows) {
      if (owned.has(row.ppid) && !owned.has(row.pid)) {
        owned.add(row.pid);
        changed = true;
      }
    }
  }
  return rows.filter((row) => owned.has(row.pid));
}

// 【補足】シグナル 0 を送ると「実際には何もせず存在確認だけ」をする（POSIX の慣習）。例外ならプロセスは無い。
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// 【補足】ランタイムディレクトリ配下のセッション記録ファイル（<sessionId>.jsonl, 1 行 1 JSON）を探し、
// subtype が session_workflow_mode（モード切替の永続化レコード）の行だけを集める。
// enabledValues() はそのレコード列から enabled の真偽値だけを取り出す（例: [true, false]）。
async function modeRecords(runtime: string, sessionId: string) {
  const filenames = (await fs.readdir(runtime, { recursive: true })).filter(
    (filename) => filename.endsWith(`${sessionId}.jsonl`),
  );
  const records: unknown[] = [];
  for (const filename of filenames) {
    const raw = await fs.readFile(path.join(runtime, filename), 'utf8');
    for (const line of raw.split('\n').filter(Boolean)) {
      const record = JSON.parse(line) as Record<string, unknown>;
      if (record['subtype'] === 'session_workflow_mode') records.push(record);
    }
  }
  return { filenames, records };
}

function enabledValues(records: unknown[]) {
  return records.map(
    (record) =>
      (record as { systemPayload: { enabled: boolean } }).systemPayload.enabled,
  );
}

// 【補足】偽 LLM に届いたチャット要求本文（OpenAI 形式の messages）から、marker を含む最後の
// user メッセージ以降の user メッセージだけを連結して返す。つまり「今回のターンでモデルに
// 新しく渡されたユーザー側の内容」を取り出し、モード通知文が入っているかを調べるために使う。
function currentTurn(body: Record<string, unknown>, marker: string) {
  const messages = body['messages'] as Array<{
    role: string;
    content: unknown;
  }>;
  const index = messages.findLastIndex(
    (message) =>
      message.role === 'user' &&
      JSON.stringify(message.content).includes(marker),
  );
  expect(index).toBeGreaterThanOrEqual(0);
  return messages
    .slice(index)
    .filter((message) => message.role === 'user')
    .map((message) => JSON.stringify(message.content))
    .join('\n');
}

// 【補足】本物のデーモンを動かすための隔離環境を作るテストフィクスチャ。
// 1. 一時ディレクトリに home / workspace / secondary（2 つ目のワークスペース）/ runtime を作る。
// 2. settings.json（ワークフロー有効・OpenAI 認証・テレメトリ等の無効化）と trustedFolders.json
//    （両ワークスペースを信頼済みにする）を書く。
// 3. 偽 OpenAI サーバーを起動し、環境変数を「全部空にしてから必要なものだけ設定」する
//    （開発者の実環境の設定や API キーが混入しないようにするため）。
// 4. start()/stop()/close() を返す。stop() はデーモンのプロセスツリーが全て終了するまで待ち、
//    close() は証跡（runtime-evidence.json）を書いて一時ディレクトリを消す。
// テスト中に dist/cli.js が書き換わっていないことも SHA-256 の前後比較で確認する。
async function fixture(
  testInfo: TestInfo,
  respond: FakeOpenAIHandler = () => ({ content: 'DW04B complete' }),
) {
  const sha = createHash('sha256')
    .update(await fs.readFile(cliBin))
    .digest('hex');
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(tmpdir(), 'dw04b-browser-')),
  );
  const fixtureHome = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  const secondary = path.join(root, 'secondary');
  const runtime = path.join(root, 'runtime');
  await Promise.all(
    [fixtureHome, workspace, secondary, runtime].map((directory) =>
      fs.mkdir(directory),
    ),
  );
  const settingsPath = path.join(fixtureHome, 'settings.json');
  const settings = {
    tools: { workflowsEnabled: true },
    security: {
      auth: { selectedType: 'openai' },
      folderTrust: { enabled: true },
    },
    memory: { enableManagedAutoMemory: false, enableManagedAutoDream: false },
    general: { enableAutoUpdate: false },
    ui: { enableFollowupSuggestions: false },
    telemetry: { enabled: false },
    model: { skipNextSpeakerCheck: true },
  };
  await fs.writeFile(settingsPath, JSON.stringify(settings));
  await fs.writeFile(
    path.join(fixtureHome, 'trustedFolders.json'),
    JSON.stringify({
      [workspace]: 'TRUST_FOLDER',
      [secondary]: 'TRUST_FOLDER',
    }),
  );
  await fs.writeFile(path.join(root, 'system.json'), '{}');
  const server = await startFakeOpenAIServer(respond);
  const env: Record<string, string> = Object.fromEntries(
    Object.keys(process.env).map((key) => [key, '']),
  );
  for (const key of ['PATH', 'TMPDIR', 'LANG', 'LC_ALL']) {
    if (process.env[key]) env[key] = process.env[key]!;
  }
  Object.assign(env, {
    HOME: fixtureHome,
    USERPROFILE: fixtureHome,
    QWEN_HOME: fixtureHome,
    QWEN_RUNTIME_DIR: runtime,
    TEST_CLI_PATH: cliBin,
    QWEN_CLI_ENTRY: cliBin,
    QWEN_SANDBOX: 'false',
    QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(root, 'system.json'),
    QWEN_CODE_SYSTEM_DEFAULTS_PATH: path.join(root, 'system.json'),
    QWEN_CODE_TRUSTED_FOLDERS_PATH: path.join(
      fixtureHome,
      'trustedFolders.json',
    ),
    QWEN_CODE_DISABLE_WORKFLOWS: '0',
    QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP: '0',
    QWEN_CODE_DISABLE_CRON: '1',
    OPENAI_API_KEY: 'fake-key',
    OPENAI_BASE_URL: server.baseUrl,
    OPENAI_MODEL: 'fake-model',
    QWEN_MODEL: 'fake-model',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
  });
  const processes: ReturnType<typeof processTree>[] = [];
  const cleanups: Array<{ pids: number[]; allExited: boolean }> = [];
  let daemon: SpawnedDaemon | undefined;
  const logFiles: Array<{ stdout: string; stderr: string }> = [];
  async function stop() {
    if (!daemon) return;
    const owned = processTree(daemon.daemon.pid!);
    processes.push(owned);
    await daemon.dispose();
    logFiles.push({
      stdout: daemon.stdoutBuf.value,
      stderr: daemon.stderrBuf.value,
    });
    await expect
      .poll(() => owned.filter((row) => alive(row.pid)), { timeout: 15_000 })
      .toEqual([]);
    cleanups.push({ pids: owned.map((row) => row.pid), allExited: true });
    daemon = undefined;
  }
  // 【補足】デーモンを起動し、capabilities に 2 つ目のワークスペース（--workspace secondary）が
  // 現れるまで待つ。起動途中は 503 + code 'daemon_runtime_starting' が返るので、その間は
  // false を返して poll を続け、それ以外のエラーはそのまま投げてテストを失敗させる。
  async function start() {
    daemon = await spawnDaemon({
      cliBin,
      workspaceCwd: workspace,
      extraArgs: ['--workspace', secondary],
      env,
      bootTimeoutMs: 30_000,
    });
    await expect
      .poll(
        async () => {
          try {
            return (await daemon!.client.capabilities()).workspaces?.some(
              (item) => item.cwd === secondary,
            );
          } catch (error) {
            if (
              error instanceof DaemonHttpError &&
              error.status === 503 &&
              typeof error.body === 'object' &&
              error.body !== null &&
              'code' in error.body &&
              error.body.code === 'daemon_runtime_starting'
            )
              return false;
            throw error;
          }
        },
        { timeout: 30_000 },
      )
      .toBe(true);
    return daemon;
  }
  return {
    root,
    workspace,
    secondary,
    runtime,
    settings,
    settingsPath,
    server,
    start,
    stop,
    async close() {
      try {
        await stop();
      } finally {
        await server.close();
        const finalSha = createHash('sha256')
          .update(await fs.readFile(cliBin))
          .digest('hex');
        await fs.writeFile(
          testInfo.outputPath('runtime-evidence.json'),
          JSON.stringify(
            {
              cliBin,
              root,
              runtime,
              workspace,
              secondary,
              cliSha256: sha,
              finalCliSha256: finalSha,
              node: process.execPath,
              nodeVersion: process.version,
              processes,
              cleanups,
              logs: logFiles,
              requests: server.requests.map(({ body, transport }) => ({
                body,
                transport,
              })),
            },
            null,
            2,
          ),
        );
        await fs.rm(root, { recursive: true, force: true });
        expect(finalSha).toBe(sha);
      }
    },
  };
}

// 【補足】本物のデーモンが配信する Web Shell を新しいブラウザコンテキスト（＝独立したブラウザ。
// Cookie や localStorage を共有しない）で開く。
// - デーモンへの /session/ 要求を記録する（x-qwen-client-id ヘッダーでどのクライアントかを識別）。
// - 読み込んだ JS アセットのハッシュ、context / config-option の応答、ページ内例外も記録し、
//   close() 時に testInfo の出力ディレクトリへ証跡として書き出す。
// - 認証トークンは URL フラグメント（#token=...）で渡す。フラグメントはサーバーに送信されない。
async function openBrowser(
  browser: Browser,
  daemon: SpawnedDaemon,
  session: DaemonSession,
  testInfo: TestInfo,
  label: string,
) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  const requests: Array<{
    path: string;
    method: string;
    body: unknown;
    clientId?: string;
  }> = [];
  const assets: Array<{ url: string; sha256: string }> = [];
  const assetReads: Promise<void>[] = [];
  const responses: Array<{ path: string; status: number; body: unknown }> = [];
  const browserErrors: string[] = [];
  page.on('pageerror', (error) => browserErrors.push(error.message));
  page.on('response', (response) => {
    if (
      response.url().startsWith(daemon.base) &&
      /\.js(?:\?|$)/.test(response.url())
    ) {
      assetReads.push(
        response.body().then((body) => {
          assets.push({
            url: response.url(),
            sha256: createHash('sha256').update(body).digest('hex'),
          });
        }),
      );
    }
    if (
      response.url().startsWith(daemon.base) &&
      /\/(?:context|config-option)$/.test(new URL(response.url()).pathname)
    ) {
      assetReads.push(
        response.json().then((body: unknown) => {
          responses.push({
            path: new URL(response.url()).pathname,
            status: response.status(),
            body,
          });
        }),
      );
    }
  });
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.origin === daemon.base && /\/session\//.test(url.pathname)) {
      requests.push({
        path: url.pathname,
        method: request.method(),
        body: request.postData(),
        clientId: request.headers()['x-qwen-client-id'],
      });
    }
  });
  try {
    await page.goto(
      `${daemon.base}/session/${session.sessionId}#token=${encodeURIComponent(daemon.token)}`,
    );
    await expect(await modeSwitch(page)).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('composer-add-menu-workflow')).toBeHidden();
    await Promise.all(assetReads);
    expect(assets.length).toBeGreaterThan(0);
  } catch (error) {
    await context.close();
    throw error;
  }
  return {
    page,
    requests,
    async close() {
      try {
        await fs.writeFile(
          testInfo.outputPath(`${label}-http.json`),
          JSON.stringify(requests, null, 2),
        );
        await Promise.all(assetReads);
        await fs.writeFile(
          testInfo.outputPath(`${label}-assets.json`),
          JSON.stringify(assets, null, 2),
        );
        await fs.writeFile(
          testInfo.outputPath(`${label}-responses.json`),
          JSON.stringify(responses, null, 2),
        );
        await fs.writeFile(
          testInfo.outputPath(`${label}-page-errors.json`),
          JSON.stringify(browserErrors),
        );
      } finally {
        await context.close();
      }
    },
  };
}

// 【補足】「+」メニューが開いていれば閉じてから、入力欄（CodeMirror エディタ）に marker を入れて送信する。
async function send(page: Page, marker: string) {
  if (
    (await page
      .getByTestId('composer-add-menu-trigger')
      .getAttribute('aria-expanded')) === 'true'
  ) {
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('composer-add-menu-workflow')).toBeHidden();
  }
  await page
    .locator('[data-web-shell-composer-editor] .cm-content')
    .fill(marker);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
}

// 【補足】SDK クライアントでセッションの SSE イベントを購読し、全イベントを配列に溜める。
// - `for await ... of` は非同期イテレーター（イベントが届くたびに 1 件ずつ返る）を回す構文。
// - 購読開始（onSseStreamAccepted）か購読の終了のどちらか早い方まで待ってから戻る（Promise.race）。
// - 戻り値の関数を呼ぶと AbortController で購読を止め、events.jsonl に書き出す。
//   abort による例外は想定どおりなので握りつぶし、それ以外は再送出する。
async function observeEvents(
  daemon: SpawnedDaemon,
  session: DaemonSession,
  testInfo: TestInfo,
) {
  const controller = new AbortController();
  const events: DaemonEvent[] = [];
  const ready = barrier();
  const collecting = (async () => {
    try {
      for await (const event of daemon.client.subscribeEvents(
        session.sessionId,
        {
          clientId: session.clientId,
          signal: controller.signal,
          onSseStreamAccepted: () => ready.release(),
        },
      )) {
        events.push(event);
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    }
  })();
  await Promise.race([ready.promise, collecting]);
  return async () => {
    controller.abort();
    await collecting;
    await fs.writeFile(
      testInfo.outputPath('events.jsonl'),
      events.map((event) => JSON.stringify(event)).join('\n'),
    );
  };
}

// 【補足】2 つのブラウザで同じセッション（owner）を開き、モード共有とプロンプトへの反映を検証する。
// 手順:
// 1. second で下書きを入力 → first でモードをオン → 両方がオン表示、second の下書きは残る、
//    この切替だけでは LLM 要求は発生しない。
// 2. first から送信。偽 LLM は最初のストリーム応答を 1 チャンク出した所で hold により停止させる
//    （＝ターン実行中）。その要求に「Workflow mode is enabled」の通知が 1 回だけ入っていることを確認。
// 3. 実行中に second でオフにし、両方がオフ表示になり、保留中のストリームが閉じられていない
//    （ターンを中断しない）ことを確認してから hold を解放。
// 4. 次のターン（exit）には「Workflow mode is off」が 1 回だけ、その次（final）には通知が無い。
// 5. 永続化レコードは owner に [true, false]、other（別ワークスペース）には無く other はオフのまま。
// 6. 2 つのブラウザは別々の clientId（リース）で config-option を送り、cancel は一度も送らない。
// 7. サイドバーで別セッションへ移動して戻っても、モード書き込みが追加で発生しない。
test('real browsers share owner mode while a turn runs and persist only that session', async ({
  browser,
}, testInfo) => {
  const hold = barrier();
  let first = true;
  const runtime = await fixture(testInfo, ({ body }) => {
    if (first && body['stream'] === true) {
      first = false;
      return {
        contentChunks: ['DW04B held stream', ' completed'],
        holdAfterChunks: 1,
        holdUntil: hold.promise,
      };
    }
    return { content: 'DW04B complete' };
  });
  // 【補足】`Awaited<ReturnType<typeof openBrowser>>` は「openBrowser の戻り値（Promise）を
  // 解決した後の型」を関数定義から導出する TypeScript のユーティリティ型。
  const clients: Awaited<ReturnType<typeof openBrowser>>[] = [];
  let stopObserving: (() => Promise<void>) | undefined;
  try {
    const daemon = await runtime.start();
    const owner = await daemon.client.createOrAttachSession({
      workspaceCwd: runtime.workspace,
      sessionScope: 'thread',
    });
    const other = await daemon.client.createOrAttachSession({
      workspaceCwd: runtime.secondary,
      sessionScope: 'thread',
    });
    stopObserving = await observeEvents(daemon, owner, testInfo);
    const firstClient = await openBrowser(
      browser,
      daemon,
      owner,
      testInfo,
      'first',
    );
    clients.push(firstClient);
    const secondClient = await openBrowser(
      browser,
      daemon,
      owner,
      testInfo,
      'second',
    );
    clients.push(secondClient);
    const draft = 'DW04B preserved composer draft';
    await secondClient.page
      .locator('[data-web-shell-composer-editor] .cm-content')
      .fill(draft);
    const beforeToggle = runtime.server.requests.length;
    await (await modeSwitch(firstClient.page)).click();
    await expect(
      firstClient.page.getByTestId('composer-add-menu-workflow'),
    ).toBeHidden();
    await expect(await modeSwitch(firstClient.page)).toBeChecked();
    await expect(await modeSwitch(secondClient.page)).toBeChecked();
    await expect(
      secondClient.page.locator('[data-web-shell-composer-editor] .cm-content'),
    ).toHaveText(draft);
    expect(runtime.server.requests).toHaveLength(beforeToggle);
    const marker = `DW04B_${randomUUID()}`;
    await send(firstClient.page, marker);
    await expect(
      firstClient.page.getByText('DW04B held stream', { exact: false }).first(),
    ).toBeVisible();
    const heldRequest = runtime.server.requests.find(
      ({ body }) =>
        body['stream'] === true && JSON.stringify(body).includes(marker),
    );
    expect(heldRequest).toBeDefined();
    expect(currentTurn(heldRequest!.body, marker)).toContain(
      'Workflow mode is enabled for this session.',
    );
    expect(
      currentTurn(heldRequest!.body, marker).match(
        /Workflow mode is enabled for this session\./g,
      ),
    ).toHaveLength(1);
    await (await modeSwitch(secondClient.page)).click();
    await expect(
      secondClient.page.getByTestId('composer-add-menu-workflow'),
    ).toBeHidden();
    await expect(await modeSwitch(firstClient.page)).not.toBeChecked();
    await expect(await modeSwitch(secondClient.page)).not.toBeChecked();
    expect(heldRequest!.transport.closedAt).toBeUndefined();
    hold.release();
    await expect(
      firstClient.page.getByRole('button', {
        name: 'Send message',
        exact: true,
      }),
    ).toBeVisible();
    const exitMarker = `DW04B_${randomUUID()}`;
    await send(firstClient.page, exitMarker);
    await expect
      .poll(() =>
        runtime.server.requests.some(
          ({ body }) =>
            body['stream'] === true &&
            JSON.stringify(body).includes(exitMarker),
        ),
      )
      .toBe(true);
    await expect(
      firstClient.page.getByRole('button', {
        name: 'Send message',
        exact: true,
      }),
    ).toBeVisible();
    const finalMarker = `DW04B_${randomUUID()}`;
    await send(firstClient.page, finalMarker);
    await expect
      .poll(() =>
        runtime.server.requests.some(
          ({ body }) =>
            body['stream'] === true &&
            JSON.stringify(body).includes(finalMarker),
        ),
      )
      .toBe(true);
    await expect(
      firstClient.page.getByRole('button', {
        name: 'Send message',
        exact: true,
      }),
    ).toBeVisible();
    const exit = runtime.server.requests.find(
      ({ body }) =>
        body['stream'] === true && currentTurnIfPresent(body, exitMarker),
    );
    const final = runtime.server.requests.find(
      ({ body }) =>
        body['stream'] === true && currentTurnIfPresent(body, finalMarker),
    );
    expect(currentTurn(exit!.body, exitMarker)).toContain(
      'Workflow mode is off for this session.',
    );
    expect(
      currentTurn(exit!.body, exitMarker).match(
        /Workflow mode is off for this session\./g,
      ),
    ).toHaveLength(1);
    expect(currentTurn(final!.body, finalMarker)).not.toContain(
      'Workflow mode is',
    );
    const records = await modeRecords(runtime.runtime, owner.sessionId);
    expect(enabledValues(records.records)).toEqual([true, false]);
    expect(
      (await modeRecords(runtime.runtime, other.sessionId)).records,
    ).toEqual([]);
    const otherContext = await daemon.client.sessionContext(
      other.sessionId,
      other.clientId,
    );
    expect(otherContext.state.configOptions).toContainEqual(
      expect.objectContaining({ id: 'workflow_mode', currentValue: 'off' }),
    );
    const leases = clients.map(
      ({ requests }) =>
        requests.find((request) => request.path.endsWith('/config-option'))
          ?.clientId,
    );
    expect(leases[0]).toBeTruthy();
    expect(leases[1]).toBeTruthy();
    expect(leases[0]).not.toBe(leases[1]);
    expect(
      clients
        .flatMap(({ requests }) => requests)
        .filter((request) => /\/cancel$/.test(request.path)),
    ).toHaveLength(0);
    const modeWritesBeforeNavigation = firstClient.requests.filter((request) =>
      request.path.endsWith('/config-option'),
    ).length;
    const sidebar = firstClient.page.locator('[data-sidebar-shell]');
    // A session created without a prompt has no display name, so the row
    // carries the untitled label rather than an id prefix.
    //
    // 日本語
    // プロンプトなしで作られたセッションには表示名が無いので、サイドバーの行には
    // ID の先頭部分ではなく「Untitled session」というラベルが付く。
    await sidebar
      .getByText('Untitled session', { exact: true })
      .first()
      .click();
    await expect(await modeSwitch(firstClient.page)).toBeEnabled();
    await expect(await modeSwitch(firstClient.page)).not.toBeChecked();
    await sidebar.getByText(marker, { exact: true }).first().click();
    await expect(await modeSwitch(firstClient.page)).toBeEnabled();
    await expect(await modeSwitch(firstClient.page)).not.toBeChecked();
    expect(
      firstClient.requests.filter((request) =>
        request.path.endsWith('/config-option'),
      ),
    ).toHaveLength(modeWritesBeforeNavigation);
    await fs.writeFile(
      testInfo.outputPath('mode-records.json'),
      JSON.stringify(records, null, 2),
    );
    await firstClient.page.screenshot({
      path: testInfo.outputPath('real-owner-off.png'),
    });
  } finally {
    // 【補足】失敗時でも偽 LLM の保留を解放し、購読・ブラウザ・デーモン・一時ディレクトリを確実に片付ける。
    hold.release();
    try {
      await Promise.all([
        stopObserving?.(),
        ...clients.map((client) => client.close()),
      ]);
    } finally {
      await runtime.close();
    }
  }
});

// 【補足】要求本文の messages に marker が含まれるかだけを判定する（currentTurn と違いアサーションしない）。
function currentTurnIfPresent(body: Record<string, unknown>, marker: string) {
  return JSON.stringify(body['messages']).includes(marker);
}

// 【補足】デーモン再起動を挟んだモードの復元と、利用不可時のオフ操作を検証する。
// 手順:
// 1. モードをオンにして 1 ターン送信 → 永続化レコードは [true]。ACP 子プロセス（--acp）の存在を記録。
// 2. デーモンを停止・再起動し、resumeSession でセッションを復元（コールドリストア）。
//    ブラウザで開くとオンのまま表示され、config-option の再送も LLM 要求も発生しない。
//    再起動前の子プロセスが 1 つも残っていない（全て新しいプロセス）ことも確認。
// 3. settings.json で workflowsEnabled を false にして再起動 → セッションは on のまま、
//    _meta 上は available: false / effective: false。
// 4. その状態でもオフにでき、オフ後は（利用不可なので）トグルが無効になる。レコードは [true, false]。
test('real browser restores requested mode after child restart and can disable unavailable mode', async ({
  browser,
}, testInfo) => {
  const runtime = await fixture(testInfo);
  let client: Awaited<ReturnType<typeof openBrowser>> | undefined;
  try {
    let daemon = await runtime.start();
    const session = await daemon.client.createOrAttachSession({
      workspaceCwd: runtime.workspace,
      sessionScope: 'thread',
    });
    client = await openBrowser(
      browser,
      daemon,
      session,
      testInfo,
      'before-restart',
    );
    await (await modeSwitch(client.page)).click();
    await expect(
      client.page.getByTestId('composer-add-menu-workflow'),
    ).toBeHidden();
    await expect(await modeSwitch(client.page)).toBeChecked();
    const marker = `DW04B_restore_${randomUUID()}`;
    await send(client.page, marker);
    await expect
      .poll(() =>
        runtime.server.requests.some(
          ({ body }) =>
            body['stream'] === true && currentTurnIfPresent(body, marker),
        ),
      )
      .toBe(true);
    await expect(
      client.page.getByRole('button', { name: 'Send message', exact: true }),
    ).toBeVisible();
    const requestsBeforeRestore = runtime.server.requests.length;
    expect(
      enabledValues(
        (await modeRecords(runtime.runtime, session.sessionId)).records,
      ),
    ).toEqual([true]);
    const before = processTree(daemon.daemon.pid!);
    expect(
      before.filter(
        (row) => row.command.includes(cliBin) && row.command.includes('--acp'),
      ).length,
    ).toBeGreaterThan(0);
    await client.close();
    client = undefined;
    await runtime.stop();
    daemon = await runtime.start();
    const restored = await daemon.client.resumeSession(session.sessionId, {
      workspaceCwd: runtime.workspace,
    });
    client = await openBrowser(
      browser,
      daemon,
      restored,
      testInfo,
      'cold-restored',
    );
    await expect(await modeSwitch(client.page)).toBeChecked();
    expect(
      client.requests.filter((request) =>
        request.path.endsWith('/config-option'),
      ),
    ).toHaveLength(0);
    expect(runtime.server.requests).toHaveLength(requestsBeforeRestore);
    const after = processTree(daemon.daemon.pid!);
    expect(
      after.filter(
        (row) => row.command.includes(cliBin) && row.command.includes('--acp'),
      ).length,
    ).toBeGreaterThan(0);
    expect(
      before.some((row) => after.some((next) => row.pid === next.pid)),
    ).toBe(false);
    await client.page.screenshot({
      path: testInfo.outputPath('cold-restored-on.png'),
    });
    await client.close();
    client = undefined;
    await runtime.stop();
    runtime.settings.tools.workflowsEnabled = false;
    await fs.writeFile(runtime.settingsPath, JSON.stringify(runtime.settings));
    daemon = await runtime.start();
    const unavailable = await daemon.client.resumeSession(session.sessionId, {
      workspaceCwd: runtime.workspace,
    });
    client = await openBrowser(
      browser,
      daemon,
      unavailable,
      testInfo,
      'unavailable',
    );
    await expect(await modeSwitch(client.page)).toBeChecked();
    const status = await daemon.client.sessionContext(
      unavailable.sessionId,
      unavailable.clientId,
    );
    expect(status.state.configOptions).toContainEqual(
      expect.objectContaining({
        id: 'workflow_mode',
        currentValue: 'on',
        _meta: {
          'qwen.workflowMode': expect.objectContaining({
            available: false,
            effective: false,
          }),
        },
      }),
    );
    await (await modeSwitch(client.page)).click();
    await expect(
      client.page.getByTestId('composer-add-menu-workflow'),
    ).toBeHidden();
    await expect(await modeSwitch(client.page)).not.toBeChecked();
    await expect(await modeSwitch(client.page)).toBeDisabled();
    const records = await modeRecords(runtime.runtime, session.sessionId);
    expect(enabledValues(records.records)).toEqual([true, false]);
    expect(runtime.server.requests).toHaveLength(requestsBeforeRestore);
    await fs.writeFile(
      testInfo.outputPath('restored-mode-records.json'),
      JSON.stringify(records, null, 2),
    );
    await client.page.screenshot({
      path: testInfo.outputPath('unavailable-off.png'),
    });
  } finally {
    try {
      await client?.close();
    } finally {
      await runtime.close();
    }
  }
});
