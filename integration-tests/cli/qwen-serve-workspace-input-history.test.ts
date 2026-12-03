/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DaemonClient, DaemonSessionClient } from '@qwen-code/sdk';
import {
  DEFAULT_CLI_BIN,
  spawnDaemon,
  type SpawnedDaemon,
} from './_daemon-harness.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';

// 【補足】このファイルの役割: `qwen serve` daemon の「ワークスペース入力履歴」API
// （GET/POST /workspace/input-history と /workspaces/:id/input-history）を実 daemon で検証する統合テスト。
// 入力履歴とは、ユーザーが入力したプロンプト（kind=prompt）とシェルコマンド（kind=shell）の履歴で、
// TUI の上矢印キーでの呼び出しなどに使われ、デスクトップ/モバイル等の複数クライアント間で共有される。
// 主な検証点:
// - 通常プロンプト・ターン途中の追加メッセージ（mid-turn message）・セッションシェルの入力が記録され、
//   TUI 側の既存シェル履歴を上書きせずに追記されること。
// - ロックを持ったまま落ちたプロセスがいても、古いロック（stale lock）を回収して書き込めること。
// - 認証・ワークスペースの所有と信頼（trust）・入力検証・ETag キャッシュ・破損ファイル保護の各契約。
// - 複数ワークスペースで runtimeOutputDir を別々に設定したとき、各ワークスペース自身のルートにだけ書かれること。
// モデルは mock ACP 子プロセス（integration-tests/fixtures/mock-acp-child/agent.mjs）で代替する。

// 【補足】ESM では __dirname が無いので import.meta.url から求める。SHELL_HISTORY_SOURCE は TUI が実際に使う
// シェル履歴書き込み関数のソース（packages/cli/src/utils/shell-history-file.ts）で、子プロセスから直接 import する。
// execFileAsync は promisify でコールバック API の execFile を Promise 化したもの。
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_CHILD = path.resolve(
  __dirname,
  '../fixtures/mock-acp-child/agent.mjs',
);
const SHELL_HISTORY_SOURCE = path.resolve(
  __dirname,
  '../../packages/cli/src/utils/shell-history-file.ts',
);
const execFileAsync = promisify(execFile);

// An external ACP child replaces only the model capability. Everything from
// the real daemon and HTTP/SSE socket to the project-history files is real.
// 外部の ACP 子プロセスが置き換えるのはモデルの機能だけである。実 daemon、HTTP/SSE ソケットから
// プロジェクト履歴ファイルに至るまで、それ以外はすべて本物。
// 【補足】Windows と Docker サンドボックス内ではスキップする。
const SKIP =
  process.platform === 'win32' ||
  Boolean(process.env['QWEN_SANDBOX'] === 'docker');

describe.skipIf(SKIP)('daemon workspace input history', () => {
  let root: string;
  let workspace: string;
  let daemon: SpawnedDaemon;
  let shellFile: string;
  let promptFile: string;

  // 【補足】入力履歴 API への認証付きリクエスト。workspaceId 指定時は /workspaces/:id/input-history（追加ワークスペース）、
  // 無指定時は /workspace/input-history（プライマリワークスペース）を使う。ボディがあれば Content-Type を付ける。
  async function request(
    route: string,
    init: RequestInit = {},
    workspaceId?: string,
  ): Promise<Response> {
    const prefix = workspaceId
      ? `/workspaces/${encodeURIComponent(workspaceId)}/input-history`
      : '/workspace/input-history';
    return fetch(`${daemon!.base}${prefix}${route}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${daemon!.token}`,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    });
  }

  // 【補足】履歴に 1 件追記し、200 であることを確認して最新の { kind, entries, revision } を返す。
  // revision は内容の版を表す値で、ETag（キャッシュ検証用ヘッダー）にも使われる。
  async function append(entry: string, kind = 'prompt', workspaceId?: string) {
    const response = await request(
      '',
      { method: 'POST', body: JSON.stringify({ kind, entry }) },
      workspaceId,
    );
    const body = await response.json();
    expect({ status: response.status, body }).toMatchObject({ status: 200 });
    return body as { kind: string; entries: string[]; revision: string };
  }

  // 【補足】指定 kind の履歴を取得する。
  async function get(kind = 'prompt', workspaceId?: string) {
    const response = await request(`?kind=${kind}`, {}, workspaceId);
    expect(response.status).toBe(200);
    return (await response.json()) as {
      kind: string;
      entries: string[];
      revision: string;
    };
  }

  /**
   * A real SSE reader. Parsing starts before the desktop prompt is admitted,
   * so a successful assertion cannot be satisfied by an offline file write.
   *
   * 日本語
   * 本物の SSE リーダー。デスクトップ側のプロンプトが受け付けられる前から解析を始めるため、
   * オフラインのファイル書き込みだけで検証が通ってしまうことはない。
   *
   * 【補足】GET /session/:id/events を別クライアント ID（例: mobile-client）で購読し、
   * 受信バイト列を空行（\n\n）区切りのフレームに分け、data: 行を連結して JSON として events に積む。
   * close() で AbortController により購読を止め、done はその読み取りループの完了を表す Promise。
   */
  async function subscribe(
    sessionId: string,
    clientId: string,
  ): Promise<{
    events: unknown[];
    close: () => void;
    done: Promise<void>;
  }> {
    const abort = new AbortController();
    const response = await fetch(
      `${daemon.base}/session/${encodeURIComponent(sessionId)}/events`,
      {
        headers: {
          Accept: 'text/event-stream',
          Authorization: `Bearer ${daemon.token}`,
          'X-Qwen-Client-Id': clientId,
        },
        signal: abort.signal,
      },
    );
    expect(response.status).toBe(200);
    if (!response.body) throw new Error('Missing real SSE response body');
    const events: unknown[] = [];
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const done = (async () => {
      let pending = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          pending += decoder.decode(value, { stream: true });
          let boundary = pending.match(/\r?\n\r?\n/);
          while (boundary?.index !== undefined) {
            const frame = pending.slice(0, boundary.index);
            pending = pending.slice(boundary.index + boundary[0].length);
            const payload = frame
              .split(/\r?\n/)
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trimStart())
              .join('\n');
            if (payload) {
              try {
                events.push(JSON.parse(payload));
              } catch {
                // Keep unconditional event and heartbeat frames non-fatal.
                // 無条件に送られるイベントやハートビートのフレーム（JSON でないもの）は致命的エラーにしない。
              }
            }
            boundary = pending.match(/\r?\n\r?\n/);
          }
        }
      } catch (error) {
        if (!abort.signal.aborted) throw error;
      }
    })();
    return { events, done, close: () => abort.abort() };
  }

  // 【補足】準備: 一時ルートにワークスペース・HOME・ランタイムを作り、フォルダー信頼を有効化した設定を置いて
  // mock ACP 子プロセス（プロンプトごとに 5 秒待つ＝ターン途中にメッセージを差し込める）で daemon を起動する。
  // capabilities に workspace_input_history 機能があることを確認し、ワークスペースを信頼済みにする。
  // 最後に、ビルド済みの本番モジュール（dist の workspace-input-history.js）を別プロセスで呼んで、
  // shell / prompt の履歴ファイルの実パスを求める（テスト側で推測せず本番のパス解決を使うため）。
  beforeAll(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-input-history-real-')),
    );
    workspace = path.join(root, 'primary');
    const home = path.join(root, 'home');
    const runtime = path.join(root, 'runtime');
    await Promise.all(
      [workspace, home, runtime].map((dir) =>
        fs.mkdir(dir, { recursive: true }),
      ),
    );
    await fs.mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await fs.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    await fs.writeFile(
      path.join(home, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    daemon = await spawnDaemon({
      workspaceCwd: workspace,
      cliBin: DEFAULT_CLI_BIN,
      token: 'input-history-real-test-token',
      bootTimeoutMs: 30_000,
      extraArgs: ['--enable-session-shell'],
      envDrop: [/^QWEN_/, /^OPENAI_/, /^ANTHROPIC_/, /^AWS_/],
      env: {
        HOME: home,
        QWEN_HOME: home,
        QWEN_RUNTIME_DIR: runtime,
        QWEN_CLI_ENTRY: MOCK_CHILD,
        MOCK_AGENT_TYPE: 'plain',
        MOCK_ACP_PROMPT_DELAY_MS: '5000',
        MOCK_AGENT_LOG_FILE: path.join(root, 'mock-agent.jsonl'),
        MOCK_AGENT_STDERR_FILE: path.join(root, 'mock-agent-stderr.txt'),
      },
    });
    const caps = await daemon.client.capabilities();
    expect(caps.features).toContain('workspace_input_history');
    expect(caps.workspaceCwd).toBe(workspace);
    await daemon.client.grantWorkspaceTrust();
    const productionHistoryModule = pathToFileURL(
      path.resolve(
        __dirname,
        '../../packages/cli/dist/src/serve/workspace-input-history.js',
      ),
    ).href;
    const resolved = await execFileAsync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { getWorkspaceInputHistoryFilePath } = await import(${JSON.stringify(productionHistoryModule)}); console.log(getWorkspaceInputHistoryFilePath(process.cwd(), 'shell')); console.log(getWorkspaceInputHistoryFilePath(process.cwd(), 'prompt'));`,
      ],
      {
        cwd: workspace,
        env: {
          ...process.env,
          HOME: home,
          QWEN_HOME: home,
          QWEN_RUNTIME_DIR: runtime,
        },
      },
    );
    [shellFile, promptFile] = resolved.stdout.trim().split('\n');
  }, 60_000);

  afterAll(async () => {
    if (daemon) await daemon.dispose();
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  // 【補足】検証の流れ:
  // 1. desktop-client としてセッションを作成・ロードし、mobile-client として SSE を購読する。
  // 2. desktop がプロンプトを送信（_meta の qwen.submittedPrompt が履歴に残る「ユーザーが打った原文」）し、
  //    ターン途中に mid-turn メッセージを追加する。mobile 側の SSE にプロンプトが流れることを確認。
  // 3. prompt 履歴が ['explain @src/main.ts', 'mid-turn follow-up'] になることを確認。
  // 4. TUI の実際の書き込み関数で 2 件のシェル履歴を並行追記し、さらに daemon 経由でシェルコマンドを実行。
  //    API とディスク上のファイルの両方で、TUI の 2 件が失われず daemon の 1 件が末尾に追記されることを確認。
  // 5. 同じワークスペースの別セッションのプロンプトも共有履歴に追記されることを確認する。
  it('records real prompt, mid-turn and shell input for another client without overwriting shell history', async () => {
    const created = await DaemonSessionClient.createOrAttach(
      new DaemonClient({ baseUrl: daemon.base, token: daemon.token }),
      { workspaceCwd: workspace },
      'desktop-client',
    ).catch(async (error) => {
      console.error('daemon stdout:', daemon.stdoutBuf.value);
      console.error('daemon stderr:', daemon.stderrBuf.value);
      for (const logPath of ['mock-agent.jsonl', 'mock-agent-stderr.txt']) {
        console.error(
          `${logPath}:`,
          await fs.readFile(path.join(root, logPath), 'utf8').catch(() => ''),
        );
      }
      throw error;
    });
    const desktop = await DaemonSessionClient.load(
      new DaemonClient({ baseUrl: daemon.base, token: daemon.token }),
      created.sessionId,
      { workspaceCwd: workspace },
      'desktop-client',
    );
    const desktopClientId = desktop.clientId;
    if (!desktopClientId) throw new Error('Daemon did not bind desktop client');
    const mobile = await subscribe(desktop.sessionId, 'mobile-client');

    try {
      await desktop.submitPrompt({
        prompt: [{ type: 'text', text: 'desktop original @src/main.ts' }],
        _meta: { 'qwen.submittedPrompt': 'explain @src/main.ts' },
      });
      const active = await fetch(
        `${daemon.base}/session/${encodeURIComponent(desktop.sessionId)}/mid-turn-message`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${daemon.token}`,
            'Content-Type': 'application/json',
            'X-Qwen-Client-Id': desktopClientId,
          },
          body: JSON.stringify({ message: 'mid-turn follow-up' }),
        },
      );
      expect(active.status).toBe(200);
      await expect(active.json()).resolves.toMatchObject({ accepted: true });
      await vi
        .waitFor(() => {
          expect(
            JSON.stringify(mobile.events).includes(
              'desktop original @src/main.ts',
            ),
          ).toBe(true);
        })
        .catch((error) => {
          console.error(
            'actual mobile SSE events:',
            JSON.stringify(mobile.events).slice(0, 12_000),
          );
          throw error;
        });
    } finally {
      mobile.close();
      await mobile.done;
    }

    await vi.waitFor(async () => {
      await expect(get()).resolves.toMatchObject({
        entries: ['explain @src/main.ts', 'mid-turn follow-up'],
      });
    });

    // The TUI producer has the real format and execution path, not a mock
    // write in this test, while daemon-controlled commands append in parallel.
    // TUI 側の書き込み主体は、このテスト内のモック書き込みではなく、本物の形式と実行経路を使う。
    // その一方で、daemon が制御するコマンドが並行して追記する。
    const childScript = `
      const { appendShellHistoryFile } = await import(${JSON.stringify(pathToFileURL(SHELL_HISTORY_SOURCE).href)});
      appendShellHistoryFile(process.argv[1], process.argv[2]);
    `;
    await Promise.all(
      ['tui-git-status', 'tui-ls-la'].map((entry) =>
        execFileAsync(process.execPath, [
          '--no-warnings',
          '--input-type=module',
          '-e',
          childScript,
          shellFile,
          entry,
        ]),
      ),
    );
    const shellResult = await desktop.shellCommand('printf desktop-shell');
    expect(shellResult.exitCode).toBe(0);

    await vi.waitFor(async () => {
      const entries = (await get('shell')).entries;
      expect(entries.slice(-1)).toEqual(['printf desktop-shell']);
      expect(entries.slice(0, -1).toSorted()).toEqual([
        'tui-git-status',
        'tui-ls-la',
      ]);
    });
    const diskHistory = JSON.parse(
      await fs.readFile(shellFile, 'utf8'),
    ) as string[];
    expect(diskHistory.slice(-1)).toEqual(['printf desktop-shell']);
    expect(diskHistory.slice(0, -1).toSorted()).toEqual([
      'tui-git-status',
      'tui-ls-la',
    ]);

    // A second session in the same workspace preserves the shared history.
    // 同じワークスペースの 2 つ目のセッションでも、共有された履歴が保たれる。
    const second = await DaemonSessionClient.createOrAttach(
      new DaemonClient({ baseUrl: daemon.base, token: daemon.token }),
      { workspaceCwd: workspace },
      'second-session-client',
    );
    await second.prompt({
      prompt: [{ type: 'text', text: 'from another session' }],
    });
    await vi.waitFor(async () => {
      await expect(get()).resolves.toMatchObject({
        entries: [
          'explain @src/main.ts',
          'mid-turn follow-up',
          'from another session',
        ],
      });
    });
  }, 90_000);

  // 【補足】ロックを握ったまま死んだ書き込みプロセスからの回復を検証する:
  // 1. 子プロセスで proper-lockfile（<file>.lock ディレクトリを作るプロセス間ロック）を取得し、IPC で 'locked' を通知させる。
  // 2. その子を SIGKILL で強制終了し、ロックディレクトリが残っていることを確認する。
  // 3. その状態で daemon に追記させると、stale 判定（10 秒）まで待つため 8 秒以上かかるが、最終的に成功し、
  //    既存の履歴を保ったまま追記され、ロックディレクトリも片付けられることを確認する。
  it('persists a shared shell entry after a producer dies holding its lock', async () => {
    await fs.writeFile(shellFile, JSON.stringify(['from-before-crash']));
    const holder = spawn(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
          import lockfile from 'proper-lockfile';
          await lockfile.lock(process.argv.at(-1), {
            realpath: false,
            stale: 10_000,
            retries: 0,
            onCompromised: () => {},
          });
          process.send('locked');
          setInterval(() => {}, 60_000);
        `,
        shellFile,
      ],
      { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
    );
    try {
      const errors: Buffer[] = [];
      holder.stderr?.on('data', (chunk: Buffer) => errors.push(chunk));
      // 【補足】once(emitter, 'event') はイベントを 1 回待つ Promise を返す。ロック前に子が終了したら
      // earlyFailure が reject し、Promise.race で即座に失敗として扱う。
      const holderExit = once(holder, 'exit');
      const earlyFailure = holderExit.then(([code, signal]) => {
        throw new Error(
          `holder exited before locking (${code}/${signal}): ${Buffer.concat(errors)}`,
        );
      });
      await Promise.race([once(holder, 'message'), earlyFailure]);
      holder.kill('SIGKILL');
      const [, signal] = await holderExit;
      expect(signal).toBe('SIGKILL');
      expect((await fs.stat(`${shellFile}.lock`)).isDirectory()).toBe(true);

      const started = performance.now();
      await append('after-producer-crash', 'shell');
      expect(performance.now() - started).toBeGreaterThan(8_000);
      await expect(get('shell')).resolves.toMatchObject({
        entries: ['from-before-crash', 'after-producer-crash'],
      });
      expect(JSON.parse(await fs.readFile(shellFile, 'utf8'))).toEqual([
        'from-before-crash',
        'after-producer-crash',
      ]);
      await expect(fs.stat(`${shellFile}.lock`)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      if (!holder.killed) holder.kill('SIGKILL');
    }
  }, 60_000);

  // 【補足】API 契約の網羅的な検証:
  // - 認証なしは 401。
  // - 直前と同じ内容の追記は重複として無視され、revision も変わらない。
  // - If-None-Match に "v1:<revision>" を送ると、未変更なら 304、変更後は 200（ETag による条件付き GET）。
  // - 不正な kind / 上限超えの limit / 空白だけの entry は 400。未知のワークスペース ID も 400。
  // - 未信頼の追加ワークスペースは 403。信頼付与後は書き込めるが、プライマリの履歴とは分離されている。
  // - 履歴ファイルが壊れている（JSON として不正）ときの追記は 500 になり、破損ファイルを上書きしない（データ保護）。
  // - プライマリの履歴ファイルはこのテストの隔離ルート配下にある（ホストの実ファイルを汚さない）。
  it('enforces auth, workspace ownership and trust, bounded validation, and cache contracts', async () => {
    const unauthenticated = await fetch(
      `${daemon.base}/workspace/input-history?kind=prompt`,
    );
    expect(unauthenticated.status).toBe(401);

    const before = await append('local slash /clear');
    const duplicate = await append('local slash /clear');
    expect(duplicate.entries).toEqual(before.entries);
    expect(duplicate.revision).toBe(before.revision);

    const cached = await request(`?kind=prompt`, {
      headers: { 'If-None-Match': `"v1:${before.revision}"` },
    });
    expect(cached.status).toBe(304);

    const altered = await append('local slash /recap');
    const changed = await request(`?kind=prompt`, {
      headers: { 'If-None-Match': `"v1:${before.revision}"` },
    });
    expect(changed.status).toBe(200);
    expect(altered.revision).not.toBe(before.revision);

    const badKind = await request('?kind=invalid');
    expect(badKind.status).toBe(400);
    const badLimit = await request('?limit=1000');
    expect(badLimit.status).toBe(400);
    const badEntry = await request('', {
      method: 'POST',
      body: JSON.stringify({ kind: 'prompt', entry: '  ' }),
    });
    expect(badEntry.status).toBe(400);

    const unknown = await request('', {}, 'ffffffffffffffff');
    expect(unknown.status).toBe(400);
    const primaryBeforeSecondary = await fs.readFile(promptFile, 'utf8');
    const secondaryRegistration = await daemon.client.addWorkspace(
      await fs.mkdtemp(path.join(root, 'secondary-')),
    );
    const untrusted = await request('', {}, secondaryRegistration.id);
    expect(untrusted.status).toBe(403);
    expect((await get()).entries).not.toContain('secondary secret prompt');

    const trustResponse = await fetch(
      `${daemon.base}/workspaces/${encodeURIComponent(secondaryRegistration.id)}/trust/grant`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      },
    );
    expect(trustResponse.status).toBe(200);
    await vi.waitFor(async () => {
      await expect(
        append('secondary secret prompt', 'prompt', secondaryRegistration.id),
      ).resolves.toMatchObject({
        entries: ['secondary secret prompt'],
      });
    });
    await vi.waitFor(async () => {
      await expect(
        get('prompt', secondaryRegistration.id),
      ).resolves.toMatchObject({
        entries: ['secondary secret prompt'],
      });
    });
    expect((await get()).entries).not.toContain('secondary secret prompt');

    const promptBeforeCorruption = await fs.readFile(promptFile, 'utf8');
    await fs.writeFile(promptFile, '{broken prompt file', 'utf8');
    try {
      const corrupt = await request('', {
        method: 'POST',
        body: JSON.stringify({ kind: 'prompt', entry: 'must not replace' }),
      });
      expect(corrupt.status).toBe(500);
      await expect(fs.readFile(promptFile, 'utf8')).resolves.toBe(
        '{broken prompt file',
      );
    } finally {
      await fs.writeFile(promptFile, promptBeforeCorruption, 'utf8');
    }

    // The secondary append must leave the real primary file untouched, and
    // the primary file itself must live under this test's isolated root.
    // 追加ワークスペースへの追記は実際のプライマリのファイルに一切触れてはならず、
    // プライマリのファイル自体もこのテストの隔離されたルート配下に存在しなければならない。
    expect((await get()).entries).toContain('local slash /recap');
    await expect(fs.readFile(promptFile, 'utf8')).resolves.toBe(
      primaryBeforeSecondary,
    );
    expect(path.relative(root, promptFile)).not.toMatch(/^\.\.(?:[\\/]|$)/);
  }, 60_000);
});

// 【補足】2 つ目の describe: プライマリと追加ワークスペースがそれぞれ .qwen/settings.json の
// advanced.runtimeOutputDir で別々のランタイム出力先を持つとき、追加ワークスペースの入力履歴は
// そのワークスペース自身の出力先にだけ書かれ、HOME やプライマリの出力先には漏れないことを検証する。
// あわせて CORS（--allow-origin で許可したオリジンからのプリフライトと ETag 付き条件付き GET）も確認する。
describe.skipIf(process.platform === 'win32')(
  'qwen serve per-workspace input history runtime roots',
  () => {
    let daemon: SpawnedDaemon | undefined;
    let root: string;
    let primary: string;
    let secondary: string;
    let primaryRuntime: string;
    let secondaryRuntime: string;
    let home: string;

    beforeAll(async () => {
      root = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-history-runtime-')),
      );
      home = path.join(root, 'home');
      primary = path.join(root, 'primary');
      secondary = path.join(root, 'secondary');
      primaryRuntime = path.join(root, 'primary-runtime');
      secondaryRuntime = path.join(root, 'secondary-runtime');
      await Promise.all([
        fs.mkdir(home, { recursive: true }),
        fs.mkdir(path.join(primary, '.qwen'), { recursive: true }),
        fs.mkdir(path.join(secondary, '.qwen'), { recursive: true }),
      ]);
      await Promise.all([
        fs.writeFile(
          path.join(home, 'settings.json'),
          JSON.stringify({ security: { folderTrust: { enabled: true } } }),
        ),
        fs.writeFile(
          path.join(home, 'trustedFolders.json'),
          JSON.stringify({
            [primary]: 'TRUST_FOLDER',
            [secondary]: 'TRUST_FOLDER',
          }),
        ),
        fs.writeFile(
          path.join(primary, '.qwen', 'settings.json'),
          JSON.stringify({ advanced: { runtimeOutputDir: primaryRuntime } }),
        ),
        fs.writeFile(
          path.join(secondary, '.qwen', 'settings.json'),
          JSON.stringify({ advanced: { runtimeOutputDir: secondaryRuntime } }),
        ),
      ]);

      daemon = await spawnDaemon({
        workspaceCwd: primary,
        extraArgs: [
          '--workspace',
          secondary,
          '--enable-session-shell',
          '--allow-origin',
          'https://input-history.test',
        ],
        envDrop: [/^QWEN_/, /^OPENAI_/, /^ANTHROPIC_/, /^AWS_/],
        env: {
          HOME: home,
          USERPROFILE: home,
          QWEN_HOME: home,
          // Do not set QWEN_RUNTIME_DIR: it would override both workspaces'
          // independently configured advanced.runtimeOutputDir values.
          // QWEN_RUNTIME_DIR は設定しないこと: 設定すると、両ワークスペースで個別に設定した
          // advanced.runtimeOutputDir の値を両方とも上書きしてしまう。
          QWEN_CLI_ENTRY: MOCK_CHILD,
          MOCK_ACP_PROMPT_DELAY_MS: '5000',
          QWEN_CODE_TRUSTED_FOLDERS_PATH: path.join(
            home,
            'trustedFolders.json',
          ),
        },
      });
      await vi.waitFor(
        async () => {
          const capabilities = await daemon!.client.capabilities();
          expect(
            capabilities.workspaces?.some(
              (workspace) => workspace.cwd === secondary,
            ),
          ).toBe(true);
        },
        { timeout: 30_000, interval: 100 },
      );
    }, 60_000);

    afterAll(async () => {
      await daemon?.dispose();
      await fs.rm(root, { recursive: true, force: true });
    });

    // 【補足】追加ワークスペースでセッションを作り、suppressInputHistory: true のプロンプト（ホストが合成したコマンド扱い）は
    // 記録されず、通常プロンプト・mid-turn メッセージ・シェルコマンドは記録されることを確認する。
    // Storage（packages/core の config/storage）で求めた追加ワークスペースの出力先に input_history.json と
    // シェル履歴ファイルがあり、HOME / プライマリの出力先には存在しない（ENOENT）ことを確認する。
    it('records prompt, mid-turn and shell input only in the secondary runtime root', async () => {
      const capabilities = await daemon!.client.capabilities();
      const secondaryId = capabilities.workspaces?.find(
        (workspace) => workspace.cwd === secondary,
      )?.id;
      expect(secondaryId).toBeDefined();
      const client = await DaemonSessionClient.createOrAttach(
        daemon!.client,
        { workspaceCwd: secondary, sessionScope: 'thread' },
        'secondary-desktop',
      );
      await client.prompt({
        prompt: [{ type: 'text', text: 'synthetic host command' }],
        suppressInputHistory: true,
      });
      await client.submitPrompt({
        prompt: [{ type: 'text', text: 'secondary prompt' }],
      });
      await expect(
        client.enqueueMidTurnMessage('secondary follow-up'),
      ).resolves.toMatchObject({ accepted: true });
      await expect(
        client.shellCommand('printf secondary-shell'),
      ).resolves.toMatchObject({ exitCode: 0 });

      const readHistory = async (kind: 'prompt' | 'shell') => {
        const response = await fetch(
          `${daemon!.base}/workspaces/${encodeURIComponent(secondaryId!)}/input-history?kind=${kind}`,
          { headers: { Authorization: `Bearer ${daemon!.token}` } },
        );
        expect(response.status).toBe(200);
        return (await response.json()) as { entries: string[] };
      };
      await vi.waitFor(async () => {
        await expect(readHistory('prompt')).resolves.toMatchObject({
          entries: ['secondary prompt', 'secondary follow-up'],
        });
        await expect(readHistory('shell')).resolves.toMatchObject({
          entries: ['printf secondary-shell'],
        });
      });

      const storage = new Storage(secondary, secondaryRuntime);
      expect(
        JSON.parse(
          await fs.readFile(
            path.join(storage.getProjectTempDir(), 'input_history.json'),
            'utf8',
          ),
        ),
      ).toEqual(['secondary prompt', 'secondary follow-up']);
      expect(
        JSON.parse(await fs.readFile(storage.getHistoryFilePath(), 'utf8')),
      ).toEqual(['printf secondary-shell']);

      // 【補足】CORS の検証: OPTIONS プリフライトが 204 で許可オリジンと If-None-Match ヘッダーを許可し、
      // 実リクエストで得た ETag を If-None-Match に付けると 304（未変更）になることを確認する。
      const allowedOrigin = 'https://input-history.test';
      const preflight = await fetch(`${daemon!.base}/workspace/input-history`, {
        method: 'OPTIONS',
        headers: {
          Origin: allowedOrigin,
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'authorization,if-none-match',
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe(
        allowedOrigin,
      );
      expect(preflight.headers.get('access-control-allow-headers')).toContain(
        'If-None-Match',
      );
      const corsHeaders = {
        Origin: allowedOrigin,
        Authorization: `Bearer ${daemon!.token}`,
      };
      const initial = await fetch(`${daemon!.base}/workspace/input-history`, {
        headers: corsHeaders,
      });
      expect(initial.status).toBe(200);
      const etag = initial.headers.get('etag');
      expect(etag).toBeTruthy();
      const unchanged = await fetch(`${daemon!.base}/workspace/input-history`, {
        headers: { ...corsHeaders, 'If-None-Match': etag! },
      });
      expect(unchanged.status).toBe(304);

      for (const base of [home, primaryRuntime]) {
        const ambientStorage = new Storage(secondary, base);
        await expect(
          fs.access(
            path.join(ambientStorage.getProjectTempDir(), 'input_history.json'),
          ),
        ).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(
          fs.access(ambientStorage.getHistoryFilePath()),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      }
    }, 60_000);
  },
);
