/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// ACP（Agent Client Protocol）で直接作ったセッションにおける Workflow モード（DW04）の E2E テスト。
// 公式 SDK @agentclientprotocol/sdk の ClientSideConnection を使ってクライアントを実装し、
// バンドル済み CLI（`--acp`）と ndJson（改行区切り JSON）ストリームで通信する。
// 旧来ループ（shared=false）と統合エージェントループ（shared=true）の両方で同じ振る舞いになることを確認する。
// 関連: integration-tests/test-helper.ts の sharedLoopRoundCount()（デバッグログから共有ループの実行回数を数える）。
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import {
  ClientSideConnection,
  ndJsonStream,
  type SessionConfigOption,
  type SessionNotification,
} from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  TestRig,
  fakeServerHostOptions,
  sharedLoopRoundCount,
} from '../test-helper.js';
import { startFakeOpenAIServer } from '../fake-openai-server.js';

// 【補足】describe.each([false, true]) は、引数ごとに同じスイートを 2 回生成する（%s にその値が入る）。
// shared は settings の experimental.unifiedAgentLoop と環境変数で共有ループを有効にするかどうか。
describe.each([false, true])(
  'DW04: direct ACP session Workflow mode (shared=%s)',
  (shared) => {
    // 【補足】このテストが検証すること:
    // 1. セッションごとに workflow_mode の状態が独立している（片方を on にしても他方は off のまま）。
    // 2. 設定変更が確定すると config_option_update 通知がちょうど 1 回発行される。
    // 3. 'on'/'off' 以外の値は拒否され、設定操作だけではモデル要求が発生しない。
    // 4. 通常のプロンプトに Workflow モードの案内文が差し込まれる: on 直後の 1 ターン目に「enabled」、
    //    その後 10 ターンおき（11 ターン目）に「remains enabled」、off にした直後に「is off」。
    // 5. どの要求にもスキル起動用の「The user's message includes the」文言は混ざらない。
    it('isolates session owners, publishes committed state, and injects ordinary prompts', async () => {
      const rig = new TestRig();
      await rig.setup(`dw04-acp-${shared ? 'shared' : 'legacy'}`);
      // 【補足】テスト専用の QWEN_HOME（home/）に settings.json を置き、Workflow を有効化、
      // 自動更新・フォローアップ提案・テレメトリ・自動メモリなど余計なモデル呼び出しの原因を無効化する。
      rig.mkdir('home');
      rig.createFile(
        'home/settings.json',
        JSON.stringify({
          security: { auth: { selectedType: 'openai' } },
          tools: { workflowsEnabled: true },
          experimental: { unifiedAgentLoop: shared },
          general: { enableAutoUpdate: false },
          ui: { enableFollowupSuggestions: false },
          telemetry: { enabled: false },
          memory: {
            enableManagedAutoMemory: false,
            enableManagedAutoDream: false,
          },
          model: { skipNextSpeakerCheck: true },
        }),
      );
      rig.createFile('system.json', '{}');
      // 【補足】偽モデルは常に 'DW04_ACP_DONE' を返す。fakeServerHostOptions() はコンテナサンドボックス時に
      // ホスト側の偽サーバーへ届くよう待受ホストとベース URL を調整する（それ以外では undefined）。
      const server = await startFakeOpenAIServer(
        () => ({ content: 'DW04_ACP_DONE' }),
        fakeServerHostOptions(),
      );
      const child = spawn(process.execPath, [rig.bundlePath, '--acp'], {
        cwd: rig.testDir!,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          QWEN_HOME: join(rig.testDir!, 'home'),
          QWEN_RUNTIME_DIR: join(rig.testDir!, 'runtime'),
          QWEN_CODE_SYSTEM_SETTINGS_PATH: join(rig.testDir!, 'system.json'),
          QWEN_CODE_SYSTEM_DEFAULTS_PATH: join(rig.testDir!, 'system.json'),
          QWEN_CODE_DISABLE_WORKFLOWS: '0',
          // 日本語
          // アームに依存させる: 無条件の '0' にすると、環境変数による上書きが設定より優先されるようになった今、
          // shared アームまで旧来ループで動いてしまう。
          // Arm-dependent: an unconditional '0' would force the shared arm
          // onto the legacy loop now that the env override beats the setting.
          QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP: shared ? '1' : '0',
          QWEN_DEBUG_LOG_FILE: '1',
          QWEN_CODE_DISABLE_CRON: '1',
          OPENAI_API_KEY: 'fake-key',
          OPENAI_BASE_URL: server.baseUrl,
          OPENAI_MODEL: 'fake-model',
          QWEN_MODEL: 'fake-model',
          HTTP_PROXY: '',
          HTTPS_PROXY: '',
          http_proxy: '',
          https_proxy: '',
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
        },
      });
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      const updates: SessionNotification[] = [];
      // 【補足】ACP クライアント側の実装。sessionUpdate 通知は配列に記録し、権限確認は常にキャンセルで返す。
      // Writable.toWeb / Readable.toWeb で Node のストリームを Web Streams に変換して SDK に渡す。
      const client = new ClientSideConnection(
        () => ({
          sessionUpdate: async (notification) => {
            updates.push(notification);
          },
          requestPermission: async () => ({
            outcome: { outcome: 'cancelled' },
          }),
        }),
        ndJsonStream(
          Writable.toWeb(child.stdin),
          Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
        ),
      );
      // 【補足】configOptions から workflow_mode の項目を取り出す小さなヘルパー。
      const mode = (options: SessionConfigOption[] | null | undefined) =>
        options?.find((option) => option.id === 'workflow_mode');
      try {
        await client.initialize({ protocolVersion: 1, clientCapabilities: {} });
        const first = await client.newSession({
          cwd: rig.testDir!,
          mcpServers: [],
        });
        const second = await client.newSession({
          cwd: rig.testDir!,
          mcpServers: [],
        });
        expect(first.sessionId).not.toBe(second.sessionId);
        expect(mode(first.configOptions)?.currentValue).toBe('off');
        expect(mode(second.configOptions)?.currentValue).toBe('off');
        const changed = await client.setSessionConfigOption({
          sessionId: first.sessionId,
          configId: 'workflow_mode',
          value: 'on',
        });
        expect(mode(changed.configOptions)).toMatchObject({
          currentValue: 'on',
          _meta: { 'qwen.workflowMode': { available: true, effective: true } },
        });
        await vi.waitFor(() => {
          expect(
            updates.filter(
              ({ sessionId, update }) =>
                sessionId === first.sessionId &&
                update.sessionUpdate === 'config_option_update',
            ),
          ).toHaveLength(1);
        });
        await expect(
          client.setSessionConfigOption({
            sessionId: first.sessionId,
            configId: 'workflow_mode',
            value: 'true',
          }),
        ).rejects.toThrow(/on.*off/i);
        expect(server.requests).toHaveLength(0);
        // 【補足】各セッションに目印付きの通常プロンプトを 1 回ずつ送る（1 つ目が on、2 つ目が off のセッション）。
        for (const [sessionId, marker] of [
          [first.sessionId, 'DW04_ACP_ON_MARK'],
          [second.sessionId, 'DW04_ACP_OTHER_MARK'],
        ]) {
          const response = await client.prompt({
            sessionId,
            prompt: [{ type: 'text', text: `${marker} ordinary task` }],
          });
          expect(response.stopReason, stderr).toBe('end_turn');
        }
        // 【補足】on のセッションでさらに 2〜11 ターン目を送り、案内文の再掲（リマインド）の周期を確認する。
        for (let turn = 2; turn <= 11; turn++) {
          const response = await client.prompt({
            sessionId: first.sessionId,
            prompt: [
              { type: 'text', text: `DW04_ACP_CADENCE_${turn} ordinary task` },
            ],
          });
          expect(response.stopReason, stderr).toBe('end_turn');
        }
        await client.setSessionConfigOption({
          sessionId: first.sessionId,
          configId: 'workflow_mode',
          value: 'off',
        });
        const response = await client.prompt({
          sessionId: first.sessionId,
          prompt: [{ type: 'text', text: 'DW04_ACP_OFF_MARK ordinary task' }],
        });
        expect(response.stopReason, stderr).toBe('end_turn');
        // 【補足】stream=true の要求（本来のモデル呼び出し）だけを数える: 2 + 10 + 1 = 13 件。
        // 各要求の最後の user メッセージ本文を取り出し、ターンごとに差し込まれた文言を検証する。
        const requests = server.requests.filter(
          ({ body }) => body['stream'] === true,
        );
        expect(requests).toHaveLength(13);
        const current = requests.map(({ body }) => {
          const messages = body['messages'] as Array<{
            role: string;
            content: unknown;
          }>;
          return JSON.stringify(
            messages.filter(({ role }) => role === 'user').at(-1)?.content,
          );
        });
        expect(current[0]).toContain('DW04_ACP_ON_MARK');
        expect(current[0]).toContain(
          'Workflow mode is enabled for this session.',
        );
        expect(current[1]).toContain('DW04_ACP_OTHER_MARK');
        expect(current[1]).not.toContain('Workflow mode is');
        for (const text of current.slice(2, 11)) {
          expect(text).not.toContain('Workflow mode');
        }
        expect(current[11]).toContain('DW04_ACP_CADENCE_11');
        expect(current[11]).toContain(
          'Workflow mode remains enabled for this session.',
        );
        expect(current[12]).toContain('DW04_ACP_OFF_MARK');
        expect(current[12]).toContain('Workflow mode is off for this session.');
        expect(
          current.every(
            (text) => !text.includes("The user's message includes the"),
          ),
        ).toBe(true);
        // The arm label must be real: the shared arm runs the shared loop,
        // the legacy arm never calls runModelRound.
        // 日本語
        // アームのラベルが本物であること: shared アームは共有ループで動き、legacy アームは runModelRound を一切呼ばない。
        expect(sharedLoopRoundCount(join(rig.testDir!, 'runtime')) > 0).toBe(
          shared,
        );
      } finally {
        // 【補足】後始末: 調査用に偽サーバーの要求と stderr をファイルに残し、子プロセスを SIGTERM で止める
        // （5 秒以内に終わらなければ SIGKILL）。
        rig.createFile(
          'provider-requests.json',
          JSON.stringify(server.requests, null, 2),
        );
        rig.createFile('stderr.txt', stderr);
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise<void>((resolve) => {
            const timeout = setTimeout(() => child.kill('SIGKILL'), 5_000);
            child.once('close', () => {
              clearTimeout(timeout);
              resolve();
            });
            child.stdin.end();
            child.kill('SIGTERM');
          });
        }
        await server.close();
        await rig.cleanup();
      }
    }, 90_000);
  },
);
