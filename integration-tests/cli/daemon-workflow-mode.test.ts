/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: daemon（`qwen serve`）上のセッションごとの設定オプション
// `workflow_mode`（ワークフローモード）を、どのセッション（所有者＝live owner）に保存・反映するかを検証する統合テスト（DW04）。
// - プライマリワークスペース a と追加ワークスペース b にセッションを作り、b 側だけ on にしても a に波及しないことを確認する。
// - ワークスペース限定の ACP HTTP トランスポート（`/workspaces/<id>` 配下）経由でも同じ設定を変更・永続化できることを確認する。
// - `describe.each([false, true])` により、従来ループ（legacy）と共有エージェントループ
//   （experimental.unifiedAgentLoop）の 2 系統（arm）で同じテストを実行する。
// 関連: ./_daemon-harness.ts（daemon 起動）、../fake-openai-server.ts（偽モデル）、
// ../test-helper.ts の sharedLoopRoundCount()（デバッグログから共有ループのラウンド数を数える）。
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DaemonClient, type DaemonSession } from '@qwen-code/sdk';
import { AcpHttpTransport } from '@qwen-code/sdk/daemon/transports';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import {
  DEFAULT_CLI_BIN,
  spawnDaemon,
  type SpawnedDaemon,
} from './_daemon-harness.js';
import { sharedLoopRoundCount } from '../test-helper.js';

// 【補足】marker を含む最後の user メッセージ以降の user メッセージだけを連結して返す
// （今回ターンにモデルへ渡された user 入力の抽出）。daemon-workflow-intent.test.ts と同じヘルパー。
function currentTurnText(
  body: Record<string, unknown>,
  marker: string,
): string {
  const messages = body['messages'] as Array<{
    role: string;
    content: unknown;
  }>;
  const start = messages.findLastIndex(
    (message) =>
      message.role === 'user' &&
      JSON.stringify(message.content).includes(marker),
  );
  return start < 0
    ? ''
    : messages
        .slice(start)
        .filter((message) => message.role === 'user')
        .map((message) => JSON.stringify(message.content))
        .join('\n');
}

// 【補足】`describe.skipIf(...).each([...])` で、shared=false / true の 2 通りのパラメータ化スイートを作る。
// '%s' はテスト名にパラメータ値を埋め込む書式指定子（JUnit 5 の @ParameterizedTest の name に近い）。
describe.skipIf(process.platform === 'win32').each([false, true])(
  'DW04: daemon owner Workflow mode (shared=%s)',
  (shared) => {
    let root: string;
    let server: FakeOpenAIServer;
    let daemon: SpawnedDaemon;
    let sessions: DaemonSession[];

    // 【補足】準備: 一時 HOME と a / b を作り、settings.json の experimental.unifiedAgentLoop に shared を設定、
    // 偽モデルは常に DW04_DAEMON_DONE を返すだけにして daemon を起動し、a / b にセッションを 1 つずつ作る。
    beforeAll(async () => {
      root = await fs.realpath(
        await fs.mkdtemp(path.join(tmpdir(), 'dw04-daemon-')),
      );
      const home = path.join(root, 'home');
      const a = path.join(root, 'a');
      const b = path.join(root, 'b');
      await Promise.all([home, a, b].map((directory) => fs.mkdir(directory)));
      await fs.writeFile(path.join(b, 'sample.txt'), 'DW04 fixture');
      await fs.writeFile(path.join(b, 'sample-2.txt'), 'DW04 fixture second');
      await fs.writeFile(
        path.join(home, 'settings.json'),
        JSON.stringify({
          tools: { workflowsEnabled: true },
          experimental: { unifiedAgentLoop: shared },
          security: {
            auth: { selectedType: 'openai' },
            folderTrust: { enabled: true },
          },
          memory: {
            enableManagedAutoMemory: false,
            enableManagedAutoDream: false,
          },
          general: { enableAutoUpdate: false },
          ui: { enableFollowupSuggestions: false },
          telemetry: { enabled: false },
          model: { skipNextSpeakerCheck: true },
        }),
      );
      await fs.writeFile(
        path.join(home, 'trustedFolders.json'),
        JSON.stringify({ [a]: 'TRUST_FOLDER', [b]: 'TRUST_FOLDER' }),
      );
      await fs.writeFile(path.join(root, 'system.json'), '{}');
      server = await startFakeOpenAIServer(() => ({
        content: 'DW04_DAEMON_DONE',
      }));
      daemon = await spawnDaemon({
        cliBin: DEFAULT_CLI_BIN,
        workspaceCwd: a,
        extraArgs: ['--workspace', b],
        bootTimeoutMs: 60_000,
        env: {
          HOME: home,
          USERPROFILE: home,
          QWEN_HOME: home,
          QWEN_RUNTIME_DIR: path.join(root, 'runtime'),
          QWEN_CLI_ENTRY: DEFAULT_CLI_BIN,
          // The docker E2E leg exports QWEN_SANDBOX=docker; inherited by the
          // daemon's `qwen --acp` children, it puts them in a container with
          // no host-loopback route to the fake model server.
          //
          // 日本語
          // Docker を使う E2E ジョブでは QWEN_SANDBOX=docker がエクスポートされている。これが daemon の子プロセス
          // `qwen --acp` に継承されるとコンテナ内で動き、ホストのループバック上の偽モデルサーバーに到達できない。
          QWEN_SANDBOX: 'false',
          QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(root, 'system.json'),
          QWEN_CODE_SYSTEM_DEFAULTS_PATH: path.join(root, 'system.json'),
          QWEN_CODE_TRUSTED_FOLDERS_PATH: path.join(
            home,
            'trustedFolders.json',
          ),
          QWEN_CODE_DISABLE_WORKFLOWS: '0',
          // Arm-dependent: an unconditional '0' would force the shared arm
          // onto the legacy loop now that the env override beats the setting.
          // 日本語: arm（系統）に応じて値を変える。常に '0' にすると、環境変数による上書きが設定より優先されるようになった今では
          // shared の系統まで従来ループに強制されてしまう。
          // 【補足】QWEN_DEBUG_LOG_FILE=1 はデバッグログをファイルに出させ、後で sharedLoopRoundCount() が読めるようにするため。
          QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP: shared ? '1' : '0',
          QWEN_DEBUG_LOG_FILE: '1',
          QWEN_CODE_DISABLE_CRON: '1',
          OPENAI_API_KEY: 'fake-key',
          OPENAI_BASE_URL: server.baseUrl,
          OPENAI_MODEL: 'fake-model',
          QWEN_MODEL: 'fake-model',
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
          HTTP_PROXY: '',
          HTTPS_PROXY: '',
          http_proxy: '',
          https_proxy: '',
        },
      });
      await vi.waitFor(
        async () => {
          const capabilities = await daemon.client.capabilities();
          expect(
            capabilities.workspaces?.some((workspace) => workspace.cwd === b),
          ).toBe(true);
        },
        { timeout: 60_000, interval: 100 },
      );
      sessions = [];
      for (const workspaceCwd of [a, b]) {
        sessions.push(
          await daemon.client.createOrAttachSession({
            workspaceCwd,
            approvalMode: 'yolo',
            sessionScope: 'thread',
          }),
        );
      }
    }, 120_000);

    afterAll(async () => {
      await daemon?.dispose();
      await server?.close();
      if (root) await fs.rm(root, { recursive: true, force: true });
    });

    // 【補足】検証の流れ:
    // 1. b のセッション（secondary）で workflow_mode を 'on' にする（daemon のデフォルト WebSocket/ACP クライアント経由）。
    // 2. a（primary）は 'off' のまま、b は 'on' であることを sessionContext で確認し、
    //    それぞれプロンプトを送って「Workflow mode is enabled for this session.」の案内が b にだけ入ることを確認する。
    //    キーワード誘導の案内（"The user's message includes the"）はどちらにも入らない（キーワードを含まないため）。
    // 3. b のワークスペース専用 URL に向けた AcpHttpTransport を持つ別クライアントで同じセッションを resume し、
    //    workflow_mode を 'off' に変更 → persisted=true（永続化された）と `_meta` の実効状態を確認する。
    // 4. このトランスポートでは reasoning_effort の変更はサポート外としてエラーになることを確認する。
    // 5. off 後のプロンプトに「Workflow mode is off for this session.」が入ることを確認する。
    // 6. 共有ループのラウンド数で、実際にその arm のループが動いたことを確認する。
    it('persists changes on the selected secondary owner and isolates the primary', async () => {
      const [primary, secondary] = sessions;
      const changed = await daemon.client.setSessionConfigOption(
        secondary.sessionId,
        'workflow_mode',
        'on',
        secondary.clientId,
      );
      expect(changed.configOptions).toContainEqual(
        expect.objectContaining({ id: 'workflow_mode', currentValue: 'on' }),
      );
      for (const [session, expected] of [
        [primary, 'off'],
        [secondary, 'on'],
      ] as const) {
        // 【補足】`as const` を付けると配列がタプル型（readonly [session, 'off' | 'on']）として推論され、
        // 分割代入した expected が文字列リテラル型になる（Java にはない型の絞り込み）。
        const context = await daemon.client.sessionContext(
          session.sessionId,
          session.clientId,
        );
        expect(context.state.configOptions).toContainEqual(
          expect.objectContaining({
            id: 'workflow_mode',
            currentValue: expected,
          }),
        );
        const from = server.requests.length;
        const marker = `DW04_OWNER_${expected}`;
        const result = await daemon.client.prompt(
          session.sessionId,
          { prompt: [{ type: 'text', text: marker }] },
          AbortSignal.timeout(45_000),
          session.clientId,
        );
        expect(result.stopReason).toBe('end_turn');
        const requests = server.requests
          .slice(from)
          .filter(({ body }) => body['stream'] === true);
        expect(requests).toHaveLength(1);
        const current = currentTurnText(requests[0].body, marker);
        expect(current).toContain(marker);
        expect(
          current.includes('Workflow mode is enabled for this session.'),
        ).toBe(expected === 'on');
        expect(current).not.toContain("The user's message includes the");
      }
      const capabilities = await daemon.client.capabilities();
      expect(capabilities.features).toContain('workspace_qualified_acp');
      const secondaryWorkspace = capabilities.workspaces?.find(
        (workspace) => workspace.cwd === path.join(root, 'b'),
      );
      expect(secondaryWorkspace).toBeDefined();
      const transport = new AcpHttpTransport(
        // 【補足】`secondaryWorkspace!` の `!` は非 null アサーション（直前の toBeDefined() で存在を確認済み）。
        `${daemon.base}/workspaces/${encodeURIComponent(secondaryWorkspace!.id)}`,
        daemon.token,
        fetch,
      );
      const httpClient = new DaemonClient({
        baseUrl: daemon.base,
        token: daemon.token,
        transport,
      });
      try {
        // The ACP connection obtains its own live-owner attachment.
        // 日本語: この ACP 接続は自分自身の live-owner（セッション所有者）としての接続を取得する。
        await httpClient.resumeSession(secondary.sessionId, {
          workspaceCwd: path.join(root, 'b'),
        });
        const disabled = await httpClient.setSessionConfigOption(
          secondary.sessionId,
          'workflow_mode',
          'off',
        );
        expect(disabled.persisted).toBe(true);
        expect(disabled.configOptions).toContainEqual(
          expect.objectContaining({
            id: 'workflow_mode',
            currentValue: 'off',
            _meta: {
              'qwen.workflowMode': {
                available: true,
                effective: false,
              },
            },
          }),
        );
        await expect(
          httpClient.setSessionConfigOption(
            secondary.sessionId,
            'reasoning_effort',
            'high',
          ),
        ).rejects.toThrow('ConfigId not supported by this transport');
        const context = await daemon.client.sessionContext(
          secondary.sessionId,
          secondary.clientId,
        );
        expect(context.state.configOptions).toContainEqual(
          expect.objectContaining({ id: 'workflow_mode', currentValue: 'off' }),
        );
        const from = server.requests.length;
        const marker = 'DW04_HTTP_DISABLED';
        const result = await httpClient.prompt(
          secondary.sessionId,
          { prompt: [{ type: 'text', text: marker }] },
          AbortSignal.timeout(45_000),
        );
        expect(result.stopReason).toBe('end_turn');
        const requests = server.requests
          .slice(from)
          .filter(({ body }) => body['stream'] === true);
        expect(requests).toHaveLength(1);
        const current = currentTurnText(requests[0].body, marker);
        expect(current).toContain(marker);
        expect(current).toContain('Workflow mode is off for this session.');
        expect(current).not.toContain(
          'Workflow mode is enabled for this session.',
        );
        // The arm label must be real: the shared arm runs the shared loop,
        // the legacy arm never calls runModelRound.
        // 日本語: arm のラベルが本物であることを確認する。shared の arm は共有ループを実行し、
        // legacy の arm は runModelRound を一度も呼ばない（＝ラウンド数 0）。
        expect(sharedLoopRoundCount(path.join(root, 'runtime')) > 0).toBe(
          shared,
        );
      } finally {
        transport.dispose();
      }
    }, 120_000);
  },
);
