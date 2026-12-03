/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';

// 【補足】このファイルの役割: `qwen serve` daemon が「実行中のターンを抱えたまま」停止した後、
// 再起動した daemon が中断されたセッションを検出して続きを実行できること（再起動リカバリー）の結合テスト。
// - 検証する API: `POST /sessions/recovery`（中断セッションの一覧。interruption は強制終了なら
//   'in_flight'、正常停止なら 'daemon_shutdown'）と `POST /sessions/recovery/continue`（続行）。
// - フェイクモデルは最初の要求だけ応答を途中で保留し（ターンを実行中のままにする）、その状態で
//   daemon を SIGKILL または SIGTERM で止める。再起動後の続行では 'recovered answer after restart' を返す。
// - 続行の成功は、会話履歴（<sessionId>.jsonl）と台帳（<sessionId>.ledger.jsonl）のファイルを
//   直接読んで確認する。QWEN_RUNTIME_DIR をワークスペースに向けているので、それらは
//   `<workspace>/projects/...` 配下に作られる。
// - このファイルはハーネスを使わず、dist の CLI を独自に spawn する（プロセスグループ単位で kill するため）。

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN =
  process.env['TEST_CLI_PATH'] ??
  path.resolve(__dirname, '../../packages/cli/dist/index.js');
// 【補足】Windows、コンテナサンドボックス、または CLI がビルドされていない場合はスキップする。
const SKIP =
  process.platform === 'win32' ||
  Boolean(
    process.env['QWEN_SANDBOX'] &&
      process.env['QWEN_SANDBOX']!.toLowerCase() !== 'false',
  ) ||
  !existsSync(CLI_BIN);

interface RunningDaemon {
  child: ChildProcess;
  baseUrl: string;
  stdout: string;
  stderr: string;
}

interface JsonResponse {
  status: number;
  body: unknown;
}

interface RecoveryItem {
  sessionId: string;
  interruption: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 【補足】check() が true を返すまで 250ms 間隔で繰り返し、期限を過ぎたら label 付きで例外を投げる
// 汎用のポーリング待機。
async function waitFor(
  label: string,
  check: () => Promise<boolean>,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${label}`);
}

// 【補足】JSON の Content-Type を付けて fetch し、本文を JSON として解析して返す。
// 解析できなければ生のテキストを body に入れる（エラー原因の調査用）。
// このテストの daemon はトークン無しで起動しているので Authorization ヘッダーは付けない。
async function jsonFetch(
  baseUrl: string,
  route: string,
  init?: RequestInit,
): Promise<JsonResponse> {
  const response = await fetch(`${baseUrl}${route}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Keep the raw text for diagnostics.
    // 診断用に生のテキストのまま残す。
  }
  return { status: response.status, body };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// 【補足】`/sessions/recovery` の応答 `{ workspaces: [{ items: [...] }] }` から、最初の
// ワークスペースの項目のうち sessionId と interruption が文字列のものだけを取り出す。
// 形が想定と違えば undefined。flatMap で「条件に合えば 1 要素、合わなければ 0 要素」を返し、
// filter と map を同時に行っている。
function recoveryItems(body: unknown): RecoveryItem[] | undefined {
  const record = asRecord(body);
  const workspaces = record?.['workspaces'];
  if (!Array.isArray(workspaces)) return undefined;
  const first = asRecord(workspaces[0]);
  const items = first?.['items'];
  if (!Array.isArray(items)) return undefined;
  return items.flatMap((item) => {
    const entry = asRecord(item);
    return typeof entry?.['sessionId'] === 'string' &&
      typeof entry['interruption'] === 'string'
      ? [
          {
            sessionId: entry['sessionId'],
            interruption: entry['interruption'],
          },
        ]
      : [];
  });
}

// 【補足】`<workspace>/projects` 配下を再帰的に探索し、`<sessionId><suffix>` という名前のファイルの
// パスを返す（無ければ undefined）。プロジェクトディレクトリ名はハッシュで決まるため、
// 名前を計算せずに探索で見つけている。
function findSessionFile(
  workspace: string,
  sessionId: string,
  suffix: string,
): string | undefined {
  const visit = (dir: string): string | undefined => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      const candidate = path.join(dir, entry);
      let stats;
      try {
        stats = statSync(candidate);
      } catch {
        continue;
      }
      if (stats.isDirectory()) {
        const found = visit(candidate);
        if (found) return found;
      } else if (entry === `${sessionId}${suffix}`) {
        return candidate;
      }
    }
    return undefined;
  };
  return visit(path.join(workspace, 'projects'));
}

// 【補足】続行が本当に完了した証拠を待つ:
// 1. 会話履歴 JSONL に続行後の応答テキストと続行ターンの promptId が書かれていること
// 2. ターン台帳（ledger）にその promptId の terminal: 'completed' 記録があること
async function waitForContinuationEvidence(
  workspace: string,
  sessionId: string,
  promptId: string,
): Promise<void> {
  await waitFor(
    'continued transcript',
    async () => {
      const transcriptPath = findSessionFile(workspace, sessionId, '.jsonl');
      if (!transcriptPath) return false;
      const transcript = readFileSync(transcriptPath, 'utf8');
      return (
        transcript.includes('recovered answer after restart') &&
        transcript.includes(promptId)
      );
    },
    60_000,
  );

  const ledgerPath = findSessionFile(workspace, sessionId, '.ledger.jsonl');
  expect(ledgerPath).toBeTruthy();
  await waitFor(
    'continued ledger terminal',
    async () => {
      const ledger = ledgerPath ? readFileSync(ledgerPath, 'utf8') : '';
      return ledger.split('\n').some((line) => {
        if (!line) return false;
        try {
          const record = JSON.parse(line) as {
            promptId?: unknown;
            terminal?: unknown;
          };
          return (
            record.promptId === promptId && record.terminal === 'completed'
          );
        } catch {
          return false;
        }
      });
    },
    30_000,
  );
}

// 【補足】daemon 用の環境変数。再起動（relaunch）抑止、YOLO 警告抑止、設定/実行時ディレクトリの
// 隔離、レート制限の無効化、ローカルホストへのプロキシ回避を設定する。
function daemonEnv(workspace: string, qwenHome: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    QWEN_CODE_NO_RELAUNCH: '1',
    QWEN_CODE_SUPPRESS_YOLO_WARNING: '1',
    QWEN_HOME: qwenHome,
    QWEN_RUNTIME_DIR: workspace,
    QWEN_SERVE_RATE_LIMIT: '0',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
  };
}

// 【補足】daemon をプロセスグループごとシグナル送信する。daemon は detached（新しいプロセス
// グループのリーダー）で起動しているので、`process.kill(-pid)` と負の PID を渡すと ACP 子プロセス
// なども含むグループ全体に届く（強制終了で子プロセスが孤児として残らないように）。
// Windows ではグループ指定ができないので子プロセス単体に送り、失敗したら SIGKILL する。
function signalDaemonGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (process.platform !== 'win32' && child.pid !== undefined) {
      process.kill(-child.pid, signal);
    } else {
      child.kill(signal);
    }
  } catch {
    child.kill('SIGKILL');
  }
}

// 【補足】daemon を起動し、stdout の "listening on ..." からベース URL を得て返す。
// 会話記録を有効化（--chat-recording）し、アイドルセッションの自動回収を止め、プロンプトの
// レート制限も無効にしている。30 秒以内に listen しない、または先に終了した場合は、
// プロセスグループを SIGKILL で片付けてから stdout/stderr 付きで reject する（settled フラグで二重処理を防ぐ）。
// cliPath を差し替えられるのは「listen 前に終了する daemon の後始末」テスト用。
async function startDaemon(
  workspace: string,
  qwenHome: string,
  fakeBaseUrl: string,
  cliPath = CLI_BIN,
): Promise<RunningDaemon> {
  const child = spawn(
    process.execPath,
    [
      cliPath,
      'serve',
      '--port',
      '0',
      '--hostname',
      '127.0.0.1',
      '--workspace',
      workspace,
      '--no-web',
      '--no-open',
      // Restart recovery, not host-load admission, is under test here;
      // keep a shared runner's load out of session creation.
      // ここで検証するのは再起動リカバリーであり、ホスト負荷による受付制御ではない。
      // 共有 CI ランナーの負荷がセッション作成に影響しないようにする。
      '--no-load-admission',
      '--chat-recording',
      '--session-reap-interval-ms',
      '0',
      '--session-idle-timeout-ms',
      '600000',
      '--rate-limit-prompt',
      '0',
      '--rate-limit-window-ms',
      '1',
    ],
    {
      cwd: path.resolve(__dirname, '../..'),
      detached: process.platform !== 'win32',
      env: {
        ...daemonEnv(workspace, qwenHome),
        OPENAI_API_KEY: 'fake-key',
        OPENAI_BASE_URL: fakeBaseUrl,
        OPENAI_MODEL: 'fake-model',
        QWEN_MODEL: 'fake-model',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const running: RunningDaemon = {
    child,
    baseUrl: '',
    stdout: '',
    stderr: '',
  };
  child.stdout?.on('data', (chunk) => {
    running.stdout += String(chunk);
  });
  child.stderr?.on('data', (chunk) => {
    running.stderr += String(chunk);
  });
  running.baseUrl = await new Promise<string>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.off('close', onClose);
    };
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      signalDaemonGroup(child, 'SIGKILL');
      reject(
        new Error(
          `${message}; stdout=${running.stdout}; stderr=${running.stderr}`,
        ),
      );
    };
    const timer = setTimeout(() => fail('daemon boot timeout'), 30_000);
    const onData = (chunk: Buffer) => {
      const match = `${running.stdout}${chunk}`.match(
        /listening on http:\/\/127\.0\.0\.1:(\d+)/,
      );
      if (!match || settled) return;
      settled = true;
      cleanup();
      resolve(`http://127.0.0.1:${match[1]}`);
    };
    const onClose = (code: number | null) => {
      fail(`daemon exited before listening with ${code}`);
    };
    child.stdout?.on('data', onData);
    child.once('close', onClose);
  });
  return running;
}

// 【補足】daemon を停止する。既定は SIGKILL をプロセスグループへ送る（＝クラッシュの再現）。
// options で SIGTERM・単体送信（group: false）を選ぶと正常停止の再現になる。waitMs 待っても
// 終了しなければ最後に SIGKILL で確実に止める。
async function stopDaemon(
  daemon: RunningDaemon,
  options: { signal?: NodeJS.Signals; group?: boolean; waitMs?: number } = {},
): Promise<void> {
  if (daemon.child.exitCode !== null) return;
  const signal = options.signal ?? 'SIGKILL';
  const group = options.group ?? true;
  const waitMs = options.waitMs ?? 15_000;
  if (group) {
    signalDaemonGroup(daemon.child, signal);
  } else {
    daemon.child.kill(signal);
  }
  await Promise.race([once(daemon.child, 'exit'), sleep(waitMs)]).catch(
    () => undefined,
  );
  if (daemon.child.exitCode === null) {
    signalDaemonGroup(daemon.child, 'SIGKILL');
    await Promise.race([once(daemon.child, 'exit'), sleep(5_000)]).catch(
      () => undefined,
    );
  }
}

const describeDaemon = SKIP ? describe.skip : describe;

describeDaemon('qwen serve — restart recovery', () => {
  let root = '';
  let workspace = '';
  let qwenHome = '';
  let fake: FakeOpenAIServer | undefined;
  let daemon: RunningDaemon | undefined;
  // 【補足】holdNext が true の間の最初のモデル要求だけ、応答を 1 断片返したところで保留し
  // （holdState.release が呼ばれるまで）、ターンを「実行中」のまま daemon を止められるようにする。
  // 2 回目以降の要求（再起動後の続行）には完全な応答を返す。
  const holdState: { release?: () => void } = {};
  const releaseHeld = () => {
    holdState.release?.();
  };
  let holdNext = true;

  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'qwen-restart-recovery-'));
    workspace = path.join(root, 'workspace');
    qwenHome = path.join(root, 'qwen-home');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(qwenHome, { recursive: true });
    writeFileSync(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify(
        {
          security: { auth: { selectedType: 'openai' } },
          model: { name: 'fake-model' },
          general: { chatRecording: true },
          telemetry: { enabled: false },
        },
        null,
        2,
      ),
    );
    fake = await startFakeOpenAIServer(
      () => {
        if (holdNext) {
          holdNext = false;
          const hold = new Promise<void>((resolve) => {
            holdState.release = resolve;
          });
          return {
            contentChunks: ['partial response before the crash'],
            holdAfterChunks: 1,
            holdUntil: hold,
          };
        }
        return { content: 'recovered answer after restart' };
      },
      { listenHost: '127.0.0.1', baseUrlHost: '127.0.0.1' },
    );
    daemon = await startDaemon(workspace, qwenHome, fake.baseUrl);
  }, 60_000);

  afterAll(async () => {
    releaseHeld();
    if (daemon) await stopDaemon(daemon);
    await fake?.close();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  // 【補足】クラッシュ（SIGKILL）からのリカバリー。流れ:
  // 1. daemon の起動完了を待つ（/health と、/sessions/recovery が 503 daemon_runtime_starting で
  //    なくなるまで）
  // 2. セッションを作りプロンプトを送る（202）。モデル要求が届き、ユーザー発言が JSONL に
  //    永続化されるまで待つ
  // 3. ターン実行中に daemon をプロセスグループごと SIGKILL し、保留を解放してから再起動
  // 4. リカバリー一覧にそのセッションが interruption: 'in_flight' で現れること
  // 5. 続行 API を呼ぶ。ツール実行中だった場合は 'tool_turn' が返るので、confirmToolTurn: true で
  //    確認付きで再要求する（ツールの二重実行を防ぐための確認）
  // 6. 'accepted' となり、続行ターンが会話履歴と台帳に完了として記録されること
  it('lists and continues a session after the daemon is SIGKILLed', async () => {
    if (!daemon || !fake) return;
    const fakeServer = fake;
    const baseUrl = daemon.baseUrl;
    holdNext = true;
    await waitFor(
      'daemon runtime',
      async () => {
        const health = await fetch(`${baseUrl}/health`);
        return health.ok;
      },
      60_000,
    );
    await waitFor(
      'daemon runtime ready',
      async () => {
        const ready = await jsonFetch(baseUrl, '/sessions/recovery', {
          method: 'POST',
          body: JSON.stringify({ workspaces: [workspace] }),
        });
        const record = asRecord(ready.body);
        return (
          ready.status !== 503 || record?.['code'] !== 'daemon_runtime_starting'
        );
      },
      60_000,
    );

    const created = await jsonFetch(baseUrl, '/session', {
      method: 'POST',
      body: JSON.stringify({ cwd: workspace, sessionScope: 'thread' }),
    });
    expect(created.status).toBe(200);
    const createdRecord = asRecord(created.body);
    const sessionId = createdRecord?.['sessionId'];
    if (typeof sessionId !== 'string') {
      throw new Error('session create returned no sessionId');
    }

    const requestCount = fakeServer.requests.length;
    const prompt = await jsonFetch(baseUrl, `/session/${sessionId}/prompt`, {
      method: 'POST',
      body: JSON.stringify({
        prompt: [{ type: 'text', text: 'E2E restart recovery' }],
      }),
    });
    expect(prompt.status).toBe(202);
    await waitFor(
      'fake model request',
      async () => fakeServer.requests.length > requestCount,
      30_000,
    );
    await waitFor('persisted user transcript', async () => {
      const transcriptPath = findSessionFile(workspace, sessionId, '.jsonl');
      if (!transcriptPath) return false;
      return readFileSync(transcriptPath, 'utf8')
        .split('\n')
        .some((line) => {
          if (!line) return false;
          try {
            const record = asRecord(JSON.parse(line));
            return (
              record?.['type'] === 'user' &&
              record['sessionId'] === sessionId &&
              line.includes('E2E restart recovery')
            );
          } catch {
            return false;
          }
        });
    });

    const oldDaemon = daemon;
    await stopDaemon(oldDaemon);
    releaseHeld();
    await sleep(500);
    daemon = await startDaemon(workspace, qwenHome, fakeServer.baseUrl);

    let scanItems: RecoveryItem[] | undefined;
    await waitFor(
      'recovery scan',
      async () => {
        const scan = await jsonFetch(daemon!.baseUrl, '/sessions/recovery', {
          method: 'POST',
          body: JSON.stringify({ workspaces: [workspace] }),
        });
        const record = asRecord(scan.body);
        if (record?.['code'] === 'daemon_runtime_starting') return false;
        expect(scan.status).toBe(200);
        scanItems = recoveryItems(scan.body);
        return (
          scanItems?.some((entry) => entry.sessionId === sessionId) ?? false
        );
      },
      60_000,
    );
    const item = scanItems?.find((entry) => entry.sessionId === sessionId);
    expect(item).toMatchObject({
      sessionId,
      interruption: 'in_flight',
    });

    let continuation = await jsonFetch(
      daemon.baseUrl,
      '/sessions/recovery/continue',
      {
        method: 'POST',
        body: JSON.stringify({
          sessions: [{ workspace, sessionId }],
        }),
      },
    );
    const continuationRecord = asRecord(continuation.body);
    const results = continuationRecord?.['results'];
    let result = Array.isArray(results) ? asRecord(results[0]) : undefined;
    if (result?.['code'] === 'tool_turn') {
      continuation = await jsonFetch(
        daemon.baseUrl,
        '/sessions/recovery/continue',
        {
          method: 'POST',
          body: JSON.stringify({
            sessions: [{ workspace, sessionId }],
            confirmToolTurn: true,
          }),
        },
      );
      result = asRecord(
        (
          asRecord(continuation.body)?.['results'] as unknown[] | undefined
        )?.[0],
      );
    }
    expect(result).toMatchObject({ status: 'accepted' });
    const continuationPromptId = result?.['promptId'];
    expect(typeof continuationPromptId).toBe('string');
    await waitForContinuationEvidence(
      workspace,
      sessionId,
      String(continuationPromptId),
    );
  }, 120_000);

  // 【補足】正常停止（SIGTERM を daemon 本体だけに送る）からのリカバリー。前のテストと同じ流れだが、
  // リカバリー一覧での interruption が 'daemon_shutdown' になること、そして続行が
  // 確認なしで 'accepted' になることを検証する。前のテストで再起動した daemon を引き続き使う。
  it('lists and continues a session after a graceful shutdown', async () => {
    if (!daemon || !fake) return;
    const fakeServer = fake;
    holdNext = true;
    holdState.release = undefined;

    await waitFor(
      'daemon runtime',
      async () => {
        const health = await fetch(`${daemon!.baseUrl}/health`);
        return health.ok;
      },
      60_000,
    );
    await waitFor(
      'daemon runtime ready',
      async () => {
        const ready = await jsonFetch(daemon!.baseUrl, '/sessions/recovery', {
          method: 'POST',
          body: JSON.stringify({ workspaces: [workspace] }),
        });
        const record = asRecord(ready.body);
        return (
          ready.status !== 503 || record?.['code'] !== 'daemon_runtime_starting'
        );
      },
      60_000,
    );

    const created = await jsonFetch(daemon.baseUrl, '/session', {
      method: 'POST',
      body: JSON.stringify({ cwd: workspace, sessionScope: 'thread' }),
    });
    expect(created.status).toBe(200);
    const sessionId = asRecord(created.body)?.['sessionId'];
    if (typeof sessionId !== 'string') {
      throw new Error('session create returned no sessionId');
    }

    const requestCount = fakeServer.requests.length;
    const prompt = await jsonFetch(
      daemon.baseUrl,
      `/session/${sessionId}/prompt`,
      {
        method: 'POST',
        body: JSON.stringify({
          prompt: [{ type: 'text', text: 'E2E graceful recovery' }],
        }),
      },
    );
    expect(prompt.status).toBe(202);
    await waitFor(
      'fake model request',
      async () => fakeServer.requests.length > requestCount,
      30_000,
    );

    const oldDaemon = daemon;
    await stopDaemon(oldDaemon, {
      signal: 'SIGTERM',
      group: false,
      waitMs: 30_000,
    });
    releaseHeld();
    await sleep(500);
    daemon = await startDaemon(workspace, qwenHome, fakeServer.baseUrl);

    let scanItems: RecoveryItem[] | undefined;
    await waitFor(
      'recovery scan',
      async () => {
        const scan = await jsonFetch(daemon!.baseUrl, '/sessions/recovery', {
          method: 'POST',
          body: JSON.stringify({ workspaces: [workspace] }),
        });
        const record = asRecord(scan.body);
        if (record?.['code'] === 'daemon_runtime_starting') return false;
        expect(scan.status).toBe(200);
        scanItems = recoveryItems(scan.body);
        return scanItems !== undefined;
      },
      60_000,
    );
    const item = scanItems?.find((entry) => entry.sessionId === sessionId);
    expect(item).toMatchObject({
      sessionId,
      interruption: 'daemon_shutdown',
    });

    const continuation = await jsonFetch(
      daemon.baseUrl,
      '/sessions/recovery/continue',
      {
        method: 'POST',
        body: JSON.stringify({
          sessions: [{ workspace, sessionId }],
        }),
      },
    );
    const records = asRecord(continuation.body)?.['results'];
    const result = Array.isArray(records) ? asRecord(records[0]) : undefined;
    expect(result).toMatchObject({ status: 'accepted' });
    const continuationPromptId = result?.['promptId'];
    expect(typeof continuationPromptId).toBe('string');
    await waitForContinuationEvidence(
      workspace,
      sessionId,
      String(continuationPromptId),
    );
  }, 120_000);

  // 【補足】存在しない CLI パスで起動すると、daemon は listen 前に終了し、startDaemon が
  // 'daemon exited before listening' と stderr（Cannot find module）を含むエラーで reject する
  // ことを検証する（テストヘルパー自身の後始末経路の確認）。
  it('cleans up a daemon that exits before listening', async () => {
    if (!fake) return;
    await expect(
      startDaemon(workspace, qwenHome, fake.baseUrl, '/nonexistent/qwen-cli'),
    ).rejects.toThrow(/daemon exited before listening.+Cannot find module/s);
  });
});
