/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 外部記憶（mem0 互換 API）からの「明示的な記憶削除」MCP サーバー
// （integrations/external-context-mem0/src/delete-main.ts → delete-mcp.ts / delete-request-engine.ts）を
// daemon（`qwen serve`）経由で動かし、ツール `context_forget` が
//   - ユーザーの承認（permission）後にのみ実行される
//   - 自分のワークスペースのスコープ（user_id）に属し、内容が expectedContent と一致する記録だけを削除する
//   - 削除後に GET で消えたことを確認する（GET → DELETE → GET）
// ことを E2E で検証する統合テスト。
// 構成: 偽の記憶プロバイダー（node:http サーバー、メモリ上の Map）+ 偽モデル（../fake-openai-server.ts）+
// daemon（./_daemon-harness.ts の spawnDaemon）。ワークスペース A / B はそれぞれ別スコープ・別トークンを持つ。
// 前提: integrations/external-context-mem0 をビルド済み（dist/delete-main.js が存在すること）。
import { createServer } from 'node:http';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { DaemonEvent, DaemonClient } from '@qwen-code/sdk';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';
import {
  approveWorkspaceMcpServers,
  spawnDaemon,
  writeWorkspaceSettings,
  type SpawnedDaemon,
} from './_daemon-harness.js';

// 【補足】repo はリポジトリのルート（このファイルから 2 階層上）。`import.meta.url` は ESM で
// 現在のモジュールの URL を得る手段（CommonJS の __dirname の代わり）。
// toolName は MCP ツールの完全修飾名 `mcp__<サーバー名>__<ツール名>`（Qwen Code の MCP ツール命名規則）。
// Session 型は `Awaited<ReturnType<...>>` で「createOrAttachSession が返す Promise の中身の型」を取り出している
// （ユーティリティ型による型の導出。Java のジェネリクスには無い仕組み）。
// Attempt は 1 回のプロンプト実行の状態: イベント購読（SSE）、中断用 AbortController、購読とプロンプトの Promise。
const repo = fileURLToPath(new URL('../../', import.meta.url));
const serverName = 'external-context-mem0-delete';
const toolName = `mcp__${serverName}__context_forget`;
type Session = Awaited<ReturnType<DaemonClient['createOrAttachSession']>>;
type Permission = {
  requestId: string;
  toolCall: { rawInput: unknown };
  options: Array<{ optionId: string; kind: string }>;
};
type Attempt = {
  session: Session;
  events: DaemonEvent[];
  controller: AbortController;
  subscription: Promise<void>;
  task: Promise<unknown>;
};

// 【補足】Windows と、コンテナ型サンドボックス（QWEN_SANDBOX が有効）ではスキップする。
// サンドボックス内からはホスト上の偽サーバーや MCP サーバーのパスに届かないため。
const skip =
  process.platform === 'win32' ||
  Boolean(
    process.env['QWEN_SANDBOX'] && process.env['QWEN_SANDBOX'] !== 'false',
  );

describe.skipIf(skip)('daemon explicit external memory deletion', () => {
  it('deletes only verified records in the owning workspace after approval', async () => {
    // 【補足】準備 1: 一時ディレクトリ・HOME・ワークスペース A / B を作り、偽プロバイダーの記憶データを用意する。
    // content には前後空白・改行・タブ・中国語・絵文字・引用符を含め、内容の完全一致比較が正しく行われるかを確かめる。
    // record-A はスコープ 0（A 用）、record-B はスコープ 1（B 用）、control は最後まで残るべき記録、
    // reloaded は設定再読み込み後のスコープでのみ削除できる記録。
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), 'mem0-daemon-delete-e2e-')),
    );
    const home = join(root, 'home');
    const qwenHome = join(home, '.qwen');
    mkdirSync(qwenHome, { recursive: true });
    const workspaces = ['A', 'B'].map((name) => join(root, name));
    workspaces.forEach((cwd) => mkdirSync(cwd));
    const content = '  exact\n中文 😀 "quoted"\t FINAL  ';
    const memories = new Map([
      ['record-A', { id: 'record-A', memory: content, user_id: 'scope-0' }],
      ['record-B', { id: 'record-B', memory: content, user_id: 'scope-1' }],
      ['control', { id: 'control', memory: 'keep me', user_id: 'scope-0' }],
      [
        'reloaded',
        { id: 'reloaded', memory: content, user_id: 'scope-B-reloaded' },
      ],
    ]);
    const requests: Array<{
      method?: string;
      path?: string;
      authorization?: string;
    }> = [];
    // 【補足】偽の記憶プロバイダー（mem0 互換 API の代役）。受け取ったリクエストを requests に記録し、
    // `/memories/<id>` 以外のパスや本文付きリクエストには 500 を返す（想定外のアクセスを検出するため）。
    // DELETE なら Map から削除、GET なら記録（無ければ 404）を返す。
    // `for await (const chunk of req)` はリクエストボディのストリームを非同期イテレーションで読み切る書き方。
    const provider = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += String(chunk);
      requests.push({
        method: req.method,
        path: req.url,
        authorization: req.headers.authorization,
      });
      const match = req.url?.match(/^\/memories\/([A-Za-z0-9-]+)$/u);
      if (!match || body !== '') {
        res.writeHead(500);
        res.end('Unexpected request');
        return;
      }
      const id = match[1]!;
      if (req.method === 'DELETE') {
        memories.delete(id);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Memory deleted successfully!' }));
        return;
      }
      const record = memories.get(id);
      res.writeHead(record ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(record ?? { detail: 'not found' }));
    });
    // 【補足】ポート 0 で待受し、OS が割り当てた空きポートを使う（並列実行時のポート衝突を避ける）。
    await new Promise<void>((resolve, reject) => {
      provider.once('error', reject);
      provider.listen(0, '127.0.0.1', resolve);
    });
    const address = provider.address();
    if (!address || typeof address === 'string')
      throw new Error('No provider port');
    const writeJson = (path: string, value: unknown) =>
      writeFileSync(path, JSON.stringify(value));
    // 【補足】準備 2: 削除 API の「方言（dialect）」定義と、ワークスペースごとの接続設定を書き出す。
    // dialect はプロバイダーの API 形状（パス、ID/内容のフィールド名、404 の意味、認証方式）を宣言するファイル。
    // 各ワークスペースの設定は scope.userId（scope-0 / scope-1）と認証トークンを渡す環境変数名が異なる。
    const dialectPath = join(root, 'delete-dialect.json');
    writeJson(dialectPath, {
      deleteDialectVersion: 1,
      id: 'synthetic-delete-v1',
      auth: 'authorization-token',
      record: {
        pathPrefix: '/memories/',
        pathSuffix: '',
        idField: 'id',
        contentField: 'memory',
        notFound: 'http-404',
      },
    });
    const configs = workspaces.map((cwd, index) => ({
      schemaVersion: 5,
      repositoryRoot: cwd,
      dialectPath,
      endpoint: {
        origin: `http://127.0.0.1:${address.port}`,
        basePath: '',
        allowInsecureHttp: true,
      },
      credentialEnv: 'SYNTHETIC_DELETE_TOKEN',
      scope: { userId: `scope-${index}` },
      timeoutMs: 5000,
    }));
    const configPaths = configs.map((config, index) => {
      const path = join(root, `delete-${index}.json`);
      writeJson(path, config);
      return path;
    });
    // 【補足】準備 3: 各ワークスペースの設定に MCP サーバー（delete-main.js）を登録する。
    // permissions.ask に context_forget を入れて「毎回ユーザー承認が必要」にし、trust: false にする。
    // プロジェクト設定の MCP サーバーは事前承認が必要なため、approveWorkspaceMcpServers() で承認ファイルを作り、
    // 両ワークスペース分を 1 つの approved-mcp.json にまとめる。信頼済みフォルダー一覧も書き出す。
    const approvals: Record<string, unknown> = {};
    workspaces.forEach((cwd, index) => {
      const servers = {
        [serverName]: {
          command: process.execPath,
          args: [
            resolve(
              repo,
              'integrations/external-context-mem0/dist/delete-main.js',
            ),
          ],
          cwd,
          env: {
            QWEN_EXTERNAL_CONTEXT_MEM0_DELETE_CONFIG: configPaths[index]!,
            SYNTHETIC_DELETE_TOKEN: `synthetic-${index}`,
          },
          includeTools: ['context_get', 'context_forget'],
          trust: false,
          alwaysLoadTools: true,
        },
      };
      writeWorkspaceSettings(cwd, {
        tools: { approvalMode: 'default' },
        permissions: { ask: [toolName] },
        mcpServers: servers,
      });
      const env = approveWorkspaceMcpServers(cwd, servers);
      Object.assign(
        approvals,
        JSON.parse(readFileSync(env['QWEN_CODE_MCP_APPROVALS_PATH']!, 'utf8')),
      );
    });
    const approvalsPath = join(root, 'approved-mcp.json');
    const trustPath = join(root, 'trusted-folders.json');
    writeJson(approvalsPath, approvals);
    writeJson(
      trustPath,
      Object.fromEntries(workspaces.map((cwd) => [cwd, 'TRUST_FOLDER'])),
    );
    writeJson(join(qwenHome, 'settings.json'), {
      security: { folderTrust: { enabled: true } },
    });
    // 【補足】偽モデル: 最後の user メッセージから `DELETE_E2E={...}` を取り出し、
    // まだツール結果（role: 'tool'）が無ければ context_forget のツール呼び出しを返す。
    // ツール結果が返ってきた後（または指示が無いとき）は DELETE_E2E_DONE で終了する。
    const fakeModel = await startFakeOpenAIServer(({ body }) => {
      const messages = body['messages'] as Array<Record<string, unknown>>;
      const index = messages.findLastIndex(
        (message) => message['role'] === 'user',
      );
      const parts = messages[index]?.['content'];
      const prompt =
        typeof parts === 'string'
          ? parts
          : Array.isArray(parts)
            ? parts.map((part: { text?: string }) => part.text ?? '').join('\n')
            : '';
      const match = prompt.match(/DELETE_E2E=(\{[^\n]*\})/u);
      if (
        match &&
        !messages.slice(index + 1).some((message) => message['role'] === 'tool')
      ) {
        const args = JSON.parse(match[1]!) as {
          memoryId: string;
          expectedContent: string;
        };
        return { toolCalls: [fakeToolCall(toolName, args)] };
      }
      return { content: 'DELETE_E2E_DONE' };
    });
    let daemon: SpawnedDaemon | undefined;
    const attempts: Attempt[] = [];

    // 【補足】セッションを作成（または再接続）する。ワークスペースのランタイムが起動中
    // （daemon_runtime_starting エラー）の間は 100ms 間隔で最大 30 秒リトライする。
    async function session(workspaceCwd: string): Promise<Session> {
      const deadline = Date.now() + 30000;
      while (Date.now() < deadline) {
        try {
          const created = await daemon!.client.createOrAttachSession({
            workspaceCwd,
            sessionScope: 'thread',
          });
          expect(created.workspaceCwd).toBe(workspaceCwd);
          return created;
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !error.message.includes('daemon_runtime_starting')
          )
            throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error('Workspace runtime did not finish starting');
    }

    // 【補足】1 回分の削除試行を開始する:
    // 1. イベント購読（subscribeEvents の SSE ストリーム）を先に開始し、ストリームが受け付けられた
    //    （onSseStreamAccepted）ことを ready で待つ。こうしないと permission_request イベントを取りこぼし得る。
    // 2. その後プロンプトを送る。prompt() は承認待ちで完了しないので await せず run.task に保持する。
    // `void promise.catch(() => undefined)` は未処理の Promise 拒否（unhandled rejection）を防ぐための定型句。
    async function start(
      session: Session,
      memoryId: string,
      expectedContent = content,
    ): Promise<Attempt> {
      const run: Attempt = {
        session,
        events: [],
        controller: new AbortController(),
        subscription: Promise.resolve(),
        task: Promise.resolve(),
      };
      attempts.push(run);
      let notifyReady: (() => void) | undefined;
      let notifyError: ((error: unknown) => void) | undefined;
      const ready = new Promise<void>((resolve, reject) => {
        notifyReady = resolve;
        notifyError = reject;
      });
      run.subscription = (async () => {
        try {
          for await (const event of daemon!.client.subscribeEvents(
            session.sessionId,
            {
              clientId: session.clientId,
              signal: run.controller.signal,
              onSseStreamAccepted: () => notifyReady?.(),
            },
          ))
            run.events.push(event);
        } catch (error) {
          notifyError?.(error);
          if (!run.controller.signal.aborted) throw error;
        }
      })();
      void run.subscription.catch(() => undefined);
      await ready;
      run.task = daemon!.client.prompt(
        session.sessionId,
        {
          prompt: [
            {
              type: 'text',
              text: `DELETE_E2E=${JSON.stringify({ memoryId, expectedContent })}`,
            },
          ],
        },
        undefined,
        session.clientId,
      );
      void run.task.catch(() => undefined);
      return run;
    }

    // 【補足】購読イベントに permission_request（ツール実行の承認要求）が届くまで待ち、その内容を返す。
    async function permission(run: Attempt): Promise<Permission> {
      await vi.waitFor(
        () =>
          expect(
            run.events.some((event) => event.type === 'permission_request'),
          ).toBe(true),
        { timeout: 30000 },
      );
      return run.events.find((event) => event.type === 'permission_request')!
        .data as Permission;
    }

    // 【補足】承認要求に対して指定種別（既定は allow_once＝今回だけ許可）の選択肢で回答する。
    // 戻り値は daemon が回答を受理したかどうか（別セッションからの回答や解決済みの要求には false）。
    async function vote(
      run: Attempt,
      permission: Permission,
      kind = 'allow_once',
    ) {
      const option = permission.options.find((option) => option.kind === kind);
      expect(option).toBeDefined();
      return daemon!.client.respondToSessionPermission(
        run.session.sessionId,
        permission.requestId,
        { outcome: { outcome: 'selected', optionId: option!.optionId } },
        run.session.clientId,
      );
    }

    try {
      // 【補足】daemon を A を主ワークスペースとして起動する。QWEN_CODE_LEGACY_MCP_BLOCKING=1 は
      // MCP ツールの検出をバックグラウンドではなく従来の同期方式で行わせる（packages/core/src/config/config.ts 参照）。
      // 【推測】最初のプロンプト時点で MCP ツールが確実に登録済みになるようにするため。
      daemon = await spawnDaemon({
        workspaceCwd: workspaces[0],
        bootTimeoutMs: 30000,
        env: {
          HOME: home,
          QWEN_HOME: qwenHome,
          QWEN_RUNTIME_DIR: join(root, 'runtime'),
          QWEN_CODE_TRUSTED_FOLDERS_PATH: trustPath,
          QWEN_CODE_MCP_APPROVALS_PATH: approvalsPath,
          QWEN_SANDBOX: 'false',
          QWEN_CODE_NO_RELAUNCH: 'true',
          QWEN_CODE_LEGACY_MCP_BLOCKING: '1',
          OPENAI_API_KEY: 'fake-key',
          OPENAI_BASE_URL: fakeModel.baseUrl,
          OPENAI_MODEL: 'fake-model',
          QWEN_MODEL: 'fake-model',
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
        },
      });
      // 【補足】シナリオ（requests の件数で、プロバイダーへのアクセスが起きたかを厳密に追跡する）:
      // 1. A で record-A、B で record-B の削除を要求し、両方の承認要求が届く。承認前はプロバイダーへのアクセス 0 件。
      // 2. A のセッションから B の承認要求に回答 → 拒否される（他セッションの承認を代行できない）。
      // 3. A の要求を reject_once で却下 → アクセス 0 件のまま、record-A は残る。
      // 4. B の要求を許可 → GET（存在・内容確認）→ DELETE → GET（削除確認）の 3 件、B のトークンで実行。
      //    同じ要求への 2 回目の回答は false（解決済み）。
      // 5. B のスコープから A の記録（record-A）を削除しようとする → GET 1 件のみでスコープ不一致として削除しない。
      // 6. 承認待ちの間に record-A の内容が変わる → GET 1 件で内容不一致として削除しない（target_changed）。
      // 7. 新しい内容を expectedContent にして再実行 → 削除される。もう一度実行 → GET（404）1 件のみ。
      // 8. B の設定ファイルのスコープを書き換えて MCP サーバーを再起動 → 新スコープの記録 reloaded を削除できる。
      // 9. 承認待ち中にセッションをキャンセル → 古い承認要求への回答は false、アクセスは発生せず control が残る。
      const a = await session(workspaces[0]!);
      const workspaceB = await daemon.client.addWorkspace(workspaces[1]!);
      expect(workspaceB.trusted).toBe(true);
      const b = await session(workspaces[1]!);
      const runA = await start(a, 'record-A');
      const pA = await permission(runA);
      const runB = await start(b, 'record-B');
      const pB = await permission(runB);
      expect(pA.toolCall.rawInput).toEqual({
        memoryId: 'record-A',
        expectedContent: content,
      });
      expect(pB.toolCall.rawInput).toEqual({
        memoryId: 'record-B',
        expectedContent: content,
      });
      expect(requests).toHaveLength(0);
      expect(await vote(runA, pB)).toBe(false);
      expect(await vote(runA, pA, 'reject_once')).toBe(true);
      await runA.task;
      expect(requests).toHaveLength(0);
      expect(memories.has('record-A')).toBe(true);
      expect(await vote(runB, pB)).toBe(true);
      await runB.task;
      expect(requests).toEqual(
        ['GET', 'DELETE', 'GET'].map((method) => ({
          method,
          path: '/memories/record-B',
          authorization: 'Token synthetic-1',
        })),
      );
      expect(memories.has('record-B')).toBe(false);
      expect(await vote(runB, pB)).toBe(false);

      const foreign = await start(b, 'record-A');
      expect(await vote(foreign, await permission(foreign))).toBe(true);
      await foreign.task;
      expect(requests.at(-1)).toEqual({
        method: 'GET',
        path: '/memories/record-A',
        authorization: 'Token synthetic-1',
      });
      expect(memories.has('record-A')).toBe(true);
      expect(requests).toHaveLength(4);

      const changed = await start(a, 'record-A');
      const beforeChange = await permission(changed);
      memories.get('record-A')!.memory = 'changed during approval';
      expect(await vote(changed, beforeChange)).toBe(true);
      await changed.task;
      expect(requests).toHaveLength(5);
      expect(memories.has('record-A')).toBe(true);
      const verified = await start(a, 'record-A', 'changed during approval');
      expect(await vote(verified, await permission(verified))).toBe(true);
      await verified.task;
      expect(memories.has('record-A')).toBe(false);
      expect(requests.slice(-3)).toEqual(
        ['GET', 'DELETE', 'GET'].map((method) => ({
          method,
          path: '/memories/record-A',
          authorization: 'Token synthetic-0',
        })),
      );
      const repeated = await start(a, 'record-A', 'changed during approval');
      expect(await vote(repeated, await permission(repeated))).toBe(true);
      await repeated.task;
      expect(requests).toHaveLength(9);
      expect(requests.at(-1)?.method).toBe('GET');

      configs[1]!.scope.userId = 'scope-B-reloaded';
      writeJson(configPaths[1]!, configs[1]);
      const restarted = await daemon.client
        .workspaceById(workspaceB.id)
        .restartMcpServer(serverName, {
          clientId: b.clientId,
          entryIndex: '*',
          timeoutMs: 30000,
        });
      expect(restarted).toMatchObject({
        serverName,
        entries: [{ restarted: true }],
      });
      const reloaded = await start(b, 'reloaded');
      expect(await vote(reloaded, await permission(reloaded))).toBe(true);
      await reloaded.task;
      expect(memories.has('reloaded')).toBe(false);
      expect(requests.slice(-3)).toEqual(
        ['GET', 'DELETE', 'GET'].map((method) => ({
          method,
          path: '/memories/reloaded',
          authorization: 'Token synthetic-1',
        })),
      );
      const cancelled = await start(a, 'control', 'keep me');
      const stale = await permission(cancelled);
      await daemon.client.cancel(a.sessionId, a.clientId);
      await cancelled.task.catch(() => undefined);
      expect(await vote(cancelled, stale)).toBe(false);
      expect(requests).toHaveLength(12);
      expect([...memories.keys()]).toEqual(['control']);
    } finally {
      for (const run of attempts) {
        await daemon?.client
          .cancel(run.session.sessionId, run.session.clientId)
          .catch(() => undefined);
        run.controller.abort();
        await run.subscription.catch(() => undefined);
        await run.task.catch(() => undefined);
      }
      await daemon?.dispose();
      await fakeModel.close();
      provider.closeAllConnections();
      await new Promise<void>((resolve) => provider.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  });
});
