/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-local-serve.ts（`qwen serve --managed` の起動処理）の単体テスト。
// この起動処理は 1 台のマシン上で (1) Hosted Harness（CLI の子プロセス）、(2) Java 製マネージドエージェントサーバー、
// (3) フロントドア（runQwenServe による Web UI と中継）を立ち上げて連携させる。
// テスト内容:
// - managedLocalJavaEnvironment: Java サーバーへ渡す環境変数が、ローカル用に固定された値になり、
//   外部から紛れ込んだ危険な環境変数（DB 接続先や認証無効化など）を引き継がないこと
// - runManagedLocalServe: 起動途中で子プロセスが落ちる・終了シグナルが来る場合に、作ったリスナーや子プロセス、
//   状態ロックを確実に片付けること（リソースリークの防止）
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import {
  managedLocalJavaEnvironment,
  runManagedLocalServe,
} from './managed-local-serve.js';
import type { ManagedLocalState } from './managed-local-state.js';
import path from 'node:path';

// 【補足】vi.hoisted で作ったモックは vi.mock のファクトリより先に用意される（vi.mock はファイル先頭へ巻き上げられるため、
// 普通の const だと未初期化のまま参照してしまう）。child_process.spawn・状態ファイル・Web サーバー起動などを差し替え、
// 実際の Java や子プロセスを起動せずに起動手順だけを検証する。
const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  openState: vi.fn(),
  startWeb: vi.fn(),
  stdout: vi.fn(),
  loadModels: vi.fn(),
}));

vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('./managed-local-runtime.js', () => ({
  resolveManagedLocalRuntime: async () => ({
    java: '/package/jre/bin/java',
    serverJar: '/package/server.jar',
    cliEntry: '/package/cli.js',
  }),
}));
vi.mock('./managed-local-state.js', () => ({
  openManagedLocalState: mocks.openState,
}));
vi.mock('./managed-local-web.js', () => ({
  signedManagedHeaders: () => ({}),
}));
vi.mock('./managed-local-models.js', () => ({
  loadManagedLocalModels: mocks.loadModels,
}));
vi.mock('./run-qwen-serve.js', () => ({
  runQwenServe: mocks.startWeb,
}));
vi.mock('./web-shell-resolver.js', () => ({
  resolveWebShellDir: () => '/package/web-shell',
}));
vi.mock('../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLine: vi.fn(),
}));

// 【補足】Java サーバー用の環境変数組み立て（managedLocalJavaEnvironment）のテスト。
describe('Managed local service environment', () => {
  afterEach(() => vi.unstubAllEnvs());

  // 【補足】検証内容: 親プロセスに SPRING_DATASOURCE_URL（外部 DB）・認証モード off・SSH 有効化・別トークンが設定されていても
  // それらを Java サーバーへ引き継がず、ローカル用の値（profile 'managed-local'、署名認証 'signed'、127.0.0.1 の URL、
  // state.json 由来の各トークン/鍵）に固定すること。
  // 秘密値はコマンドライン引数（argv）ではなく環境変数で渡す（ps コマンド等で他ユーザーに見えないようにするため）。
  // SPRING_APPLICATION_JSON には、モデル一覧（カンマを含む ID でも壊れないよう JSON 配列で）や許可ツールプロファイルを入れる。
  it('pins local boundaries and keeps independent durable credentials out of argv', () => {
    vi.stubEnv('SPRING_DATASOURCE_URL', 'jdbc:mysql://foreign/database');
    vi.stubEnv('QWEN_MANAGED_AGENT_AUTH_MODE', 'off');
    vi.stubEnv('QWEN_MANAGED_AGENT_RUNTIME_SSH_ENABLED', 'true');
    vi.stubEnv('QWEN_SERVER_TOKEN', 'foreign-token');
    const state: ManagedLocalState = {
      schemaVersion: 1,
      installationId: 'local-id',
      publicToken: 'public',
      harnessToken: 'harness',
      brokerToken: 'broker',
      signingKey: 'signing',
      writerBindingKey: 'writer',
      runtimeCredentialKey: 'runtime-key',
      capabilityDigest: 'sha256:digest',
      javaPort: 5011,
      harnessPort: 5012,
    };
    const models = [{ modelId: 'a,comma-model', label: 'Local model' }];
    const environment = managedLocalJavaEnvironment(
      state,
      '/private/data',
      {
        java: '/package/jre/bin/java',
        serverJar: '/package/server.jar',
        cliEntry: '/package/cli.js',
      },
      models,
    );
    expect(JSON.parse(environment['SPRING_APPLICATION_JSON']!)).toEqual({
      'qwen.managed-agent.runtime-broker.session-worktrees-enabled':
        process.platform !== 'win32',
      'qwen.managed-agent.runtime-broker.tool-measurements': true,
      'qwen.managed-agent.runtime-broker.web-terminal': true,
      'qwen.managed-agent.model-catalog': models,
      'qwen.managed-agent.definition-models': ['a,comma-model'],
      'qwen.managed-agent.definition-tool-profiles': [
        'hosted-workspace-shell/1',
      ],
    });
    expect(environment['SPRING_DATASOURCE_URL']).toBeUndefined();
    expect(
      environment['QWEN_MANAGED_AGENT_RUNTIME_SSH_ENABLED'],
    ).toBeUndefined();
    expect(environment['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(environment['SPRING_PROFILES_ACTIVE']).toBe('managed-local');
    expect(environment['QWEN_MANAGED_AGENT_AUTH_MODE']).toBe('signed');
    expect(environment['QWEN_MANAGED_AGENT_AUTH_SIGNING_KEY']).toBe('signing');
    expect(
      environment['QWEN_MANAGED_AGENT_LOCAL_DIRECTORY_IMPORT_ENABLED'],
    ).toBe('true');
    expect(environment['QWEN_MANAGED_AGENT_SESSION_STORE_BINDING_KEY']).toBe(
      'writer',
    );
    expect(environment['QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL']).toBe(
      'http://127.0.0.1:5011',
    );
    expect(
      environment['QWEN_MANAGED_AGENT_RUNTIME_BROKER_HOST'],
    ).toBeUndefined();
    expect(
      environment['QWEN_MANAGED_AGENT_RUNTIME_BROKER_PORT'],
    ).toBeUndefined();
    expect(environment['QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN']).toBe(
      'broker',
    );
    expect(environment['QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY']).toBe(
      'runtime-key',
    );
    expect(environment['QWEN_MANAGED_AGENT_HARNESS_TOKEN']).toBe('harness');
    expect(
      environment['QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY'],
    ).toBe('false');
    expect(environment['QWEN_MANAGED_AGENT_APPROVAL_MODE']).toBe('default');
    expect(environment['QWEN_HOME']).toBe(
      path.join('/private/data', 'worker-home'),
    );
    expect(environment['QWEN_MANAGED_AGENT_RUNTIME_WORKER_ENTRY']).toBe(
      '/package/cli.js',
    );
  });
});

// 【補足】起動の監視（supervision）のテスト。起動途中の中断で後片付けが漏れないことを確認する。
describe('Managed local startup supervision', () => {
  // 【補足】検証内容（it.each で 3 パターン）: Web リスナー作成直後に「Java 子プロセスの異常終了」または「SIGTERM 受信」が起きたとき、
  // 1. runManagedLocalServe が 'server exited' / 'startup interrupted' で失敗する
  // 2. 作成済みの Web リスナーを close し、状態ロックを 1 回だけ release する
  // 3. Harness 子プロセス（children[0]）に SIGTERM を送って止める
  // 4. 起動途中なので「WebShell: URL」の案内を表示しない
  // あわせて、Harness に Java の URL を渡していること、Java にモデル一覧を渡していること、既定モデルが無い場合は
  // 「Server default model」のプリセットが先頭に追加されることも確認する。
  // lifecycle は QWEN_HOSTED_LIFECYCLE_V2_PROFILES 環境変数（Harness が対応するライフサイクル v2 プロファイル）の値。
  it.each([
    {
      interruption: 'child exit',
      defaultModelId: undefined,
      lifecycle: undefined,
    },
    {
      interruption: 'termination signal',
      defaultModelId: 'model-b',
      lifecycle: '',
    },
    {
      interruption: 'child exit',
      defaultModelId: 'model-b',
      lifecycle: 'hosted-workspace-mcp/1',
    },
  ])(
    'closes a listener created after $interruption with lifecycle=$lifecycle',
    async ({ interruption, defaultModelId, lifecycle }) => {
      vi.stubEnv('QWEN_HOSTED_LIFECYCLE_V2_PROFILES', lifecycle);
      const directory = await mkdtemp(path.join(os.tmpdir(), 'managed-start-'));
      const release = vi.fn(async () => {});
      const close = vi.fn(async () => {});
      const children: ChildProcess[] = [];
      const state = {
        installationId: 'installation',
        publicToken: 'public',
        harnessToken: 'harness',
        signingKey: 'signing',
        capabilityDigest: `sha256:${'a'.repeat(64)}`,
        javaPort: 5011,
        harnessPort: 5012,
      };
      const models = [{ modelId: 'model-b', label: 'Model B' }];
      const modelPresets = [
        { agentId: 'qwen-code', modelId: 'model-b', label: 'Model B' },
      ];
      mocks.loadModels.mockReturnValue({ models, defaultModelId });
      await mkdir(path.join(directory, 'logs'));
      mocks.stdout.mockClear();
      mocks.openState.mockResolvedValue({ state, directory, release });
      // 【補足】spawn のモック: EventEmitter に pid・exitCode・kill を足した偽の子プロセスを返す。
      // 1 回目が Harness、2 回目が Java サーバー。kill されると 'exit' イベントを発火する。
      mocks.spawn.mockImplementation(() => {
        const child = Object.assign(new EventEmitter(), {
          pid: 123_456 + children.length,
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          kill: vi.fn(() => {
            Object.assign(child, { signalCode: 'SIGTERM' });
            child.emit('exit', null, 'SIGTERM');
            return true;
          }),
        }) as unknown as ChildProcess;
        children.push(child);
        return child;
      });
      // 【補足】fetch のモック（呼び出し順に応答）: 1) Harness の能力情報（capabilityDigest とライフサイクルプロファイル）、
      // 2) Java サーバーの準備完了、3) その後の問い合わせ（空 JSON）。【推測】順序は起動時のヘルスチェック手順に対応する。
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValueOnce(
            new Response(
              JSON.stringify({
                hostedHarness: {
                  capabilityDigest: state.capabilityDigest,
                  lifecycleV2Profiles: (
                    lifecycle ??
                    'hosted-workspace-files/1,hosted-workspace-shell/1'
                  )
                    .split(',')
                    .filter(Boolean),
                },
              }),
            ),
          )
          .mockResolvedValueOnce(new Response('ready'))
          .mockResolvedValueOnce(new Response('{}')),
      );
      // 【補足】Web サーバー起動（runQwenServe）のモックの中で中断を発生させ、「リスナー作成後に中断された」状況を作る。
      mocks.startWeb.mockImplementation(async () => {
        if (interruption === 'child exit') {
          Object.assign(children[1], { exitCode: 1 });
          children[1].emit('exit', 1, null);
        } else {
          process.emit('SIGTERM');
        }
        return {
          url: 'http://127.0.0.1:9000',
          server: new EventEmitter(),
          close,
        };
      });
      try {
        await expect(runManagedLocalServe({ port: 0 })).rejects.toThrow(
          /server exited|startup interrupted/u,
        );
        expect(close).toHaveBeenCalled();
        expect(release).toHaveBeenCalledOnce();
        expect(mocks.startWeb).toHaveBeenCalledWith(
          expect.objectContaining({
            workspace: process.cwd(),
            requireAuth: true,
            token: state.publicToken,
            requireWebShell: true,
          }),
          expect.objectContaining({
            installSignalHandlers: false,
            preheatBridge: false,
            managedLocalWeb: expect.objectContaining({
              javaUrl: 'http://127.0.0.1:5011',
              productScope: 'local:installation',
              modelPresets: defaultModelId
                ? modelPresets
                : [
                    { agentId: 'qwen-code', label: 'Server default model' },
                    ...modelPresets,
                  ],
            }),
          }),
        );
        expect(
          mocks.spawn.mock.calls[0]![2].env.QWEN_MANAGED_RUNTIME_BROKER_URL,
        ).toBe('http://127.0.0.1:5011');
        expect(
          JSON.parse(mocks.spawn.mock.calls[1]![2].env.SPRING_APPLICATION_JSON)[
            'qwen.managed-agent.model-catalog'
          ],
        ).toEqual(models);
        expect(children[0].kill).toHaveBeenCalledWith('SIGTERM');
        expect(mocks.stdout.mock.calls.flat().join('\n')).not.toContain(
          'WebShell:',
        );
      } finally {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});
