/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve`（daemon）経由の ACP セッションで、
// 「workflow」キーワードを含むユーザー入力に対してワークフロー誘導の案内文
// （packages/core/src/core/workflow-intent.ts の buildWorkflowSteeringNotice() が作る
// "The user's message includes the ..." で始まる文）が「1 ターンに 1 回だけ」注入されることを検証する統合テスト（DW03）。
// - 案内文は、クライアントが `_meta['qwen.submittedPrompt']`（人間が実際に入力した文、
//   packages/acp-bridge/src/bridgeTypes.ts の SUBMITTED_PROMPT_META_KEY）を付けた場合にのみ有効になる。
// - プライマリワークスペース a と、`--workspace` で追加したプライベート子ワークスペース b の両方で確認する。
// - 偽の OpenAI 互換サーバー（../fake-openai-server.ts）がモデルの代わりに応答し、送られてきたリクエスト本文を記録する。
// - 設定 `ui.disableWorkflowKeywordTrigger` の変更が再起動なしで既存セッションに反映されることも検証する。
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '@qwen-code/sdk';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import {
  DEFAULT_CLI_BIN,
  spawnDaemon,
  type SpawnedDaemon,
} from './_daemon-harness.js';

// 【補足】リクエスト本文の messages から、marker を含む最後の user メッセージ以降の
// user メッセージだけを JSON 文字列化して連結して返す（＝「今回のターン」の入力だけを取り出す）。
// 過去ターンの案内文を数え込まないために使う。marker が見つからなければ空文字。
// `findLastIndex` は ES2023 の配列メソッド（Java の List#lastIndexOf の条件版に相当）。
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

// 【補足】`describe.skipIf(cond)` は条件が真ならスイート全体をスキップする vitest の API。
// daemon ハーネスが ps/pgrep 等の POSIX コマンドを前提とするため Windows では実行しない。
describe.skipIf(process.platform === 'win32')(
  'DW03: daemon ACP workflow intent',
  () => {
    let root: string;
    let server: FakeOpenAIServer;
    let daemon: SpawnedDaemon;
    let sessions: DaemonSession[];
    let busySettingsGate: Promise<void> | undefined;

    // 【補足】全テスト共通の準備:
    // 1. 一時ディレクトリに HOME 相当（home）とワークスペース a / b を作る。
    // 2. settings.json でワークフロー機能を有効化し、自動メモリ・自動更新・テレメトリ等の
    //    テストに無関係で非決定的な機能を無効化する。trustedFolders.json で a / b を信頼済みにする。
    // 3. 偽モデルサーバーを起動し、daemon（`qwen serve`）を a を主ワークスペース、b を追加ワークスペースとして起動する。
    // 4. capabilities に b が現れるまで待ち、a / b それぞれにセッションを作る。
    beforeAll(async () => {
      root = await fs.realpath(
        await fs.mkdtemp(path.join(tmpdir(), 'dw03-daemon-')),
      );
      const home = path.join(root, 'home');
      const a = path.join(root, 'a');
      const b = path.join(root, 'b');
      await Promise.all([home, a, b].map((directory) => fs.mkdir(directory)));
      await fs.writeFile(path.join(b, 'sample.txt'), 'DW03 fixture');
      await fs.writeFile(path.join(b, 'sample-2.txt'), 'DW03 fixture second');
      await fs.writeFile(
        path.join(home, 'settings.json'),
        JSON.stringify({
          tools: { workflowsEnabled: true },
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
      // 【補足】偽モデルの応答ロジック:
      // - DW03_SETTINGS_BUSY を含むターンでは busySettingsGate が解決されるまで応答を保留し、
      //   「ターン実行中（busy）」の状態をテスト側から作り出す。
      // - DW03_ACP_CONTINUATION を含むターンでは、read_file のツール呼び出しを 2 回（id ごとに 1 回）返し、
      //   ツール結果が揃ったら最終テキストを返す。これでツール継続（continuation）リクエストを発生させる。
      // - それ以外は即座に DW03_DAEMON_DONE を返す。
      server = await startFakeOpenAIServer(async ({ body }) => {
        if (currentTurnText(body, 'DW03_SETTINGS_BUSY')) {
          await busySettingsGate;
        }
        const messages = body['messages'] as Array<{
          role: string;
          content: unknown;
          tool_call_id?: string;
        }>;
        const current = currentTurnText(body, 'DW03_ACP_CONTINUATION');
        if (current.includes('DW03_ACP_CONTINUATION')) {
          for (const id of ['dw03-acp-read-1', 'dw03-acp-read-2']) {
            if (!messages.some((message) => message.tool_call_id === id)) {
              return {
                toolCalls: [
                  fakeToolCall(
                    'read_file',
                    {
                      file_path: path.join(
                        b,
                        id.endsWith('2') ? 'sample-2.txt' : 'sample.txt',
                      ),
                    },
                    id,
                  ),
                ],
              };
            }
          }
        }
        return { content: 'DW03_DAEMON_DONE' };
      });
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
          // Docker を使う E2E ジョブでは QWEN_SANDBOX=docker がエクスポートされている。
          // これが daemon の子プロセス `qwen --acp` に継承されるとコンテナ内で動いてしまい、
          // ホストのループバック（127.0.0.1）上の偽モデルサーバーへ到達できない。そのため明示的に無効化する。
          QWEN_SANDBOX: 'false',
          QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(root, 'system.json'),
          QWEN_CODE_SYSTEM_DEFAULTS_PATH: path.join(root, 'system.json'),
          QWEN_CODE_TRUSTED_FOLDERS_PATH: path.join(
            home,
            'trustedFolders.json',
          ),
          QWEN_CODE_DISABLE_WORKFLOWS: '0',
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
      // 【補足】`vi.waitFor` は渡した関数が例外を投げなくなるまで interval ごとに再試行する。
      // 追加ワークスペース b の登録は非同期なので、capabilities に現れるまで待つ。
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

    // 【補足】指定セッションへ「workflow ultracode: inspect」を含むプロンプトを 1 回送り、
    // そのターンで偽モデルに届いたストリーミングリクエストがちょうど 1 件であることを確認したうえで、
    // 今回ターンの user 入力に含まれる案内文（"The user's message includes the"）の出現回数を返す。
    // meta を渡すと ACP の `_meta` に付与される（`qwen.submittedPrompt` を付けるかどうかの切り替えに使う）。
    // 戻り値: 0 = 案内文なし、1 = 1 回だけ注入された。
    async function send(
      session: DaemonSession,
      marker: string,
      meta?: Record<string, unknown>,
    ) {
      const from = server.requests.length;
      const result = await daemon.client.prompt(
        session.sessionId,
        {
          prompt: [
            { type: 'text', text: `${marker} workflow ultracode: inspect` },
          ],
          ...(meta ? { _meta: meta } : {}),
        },
        AbortSignal.timeout(45_000),
        session.clientId,
      );
      expect(result.stopReason).toBe('end_turn');
      const requests = server.requests
        .slice(from)
        .filter(({ body }) => body['stream'] === true);
      expect(requests).toHaveLength(1);
      const latest = currentTurnText(requests[0].body, marker);
      expect(latest).toContain(marker);
      return (latest.match(/The user's message includes the/g) ?? []).length;
    }

    // 【補足】a / b の各セッションで、
    // 1. `_meta` なし（入力の出所が不明）→ 案内文は付かない（0）。未知の入力を人間の入力扱いに格上げしない。
    // 2. `qwen.submittedPrompt` 付き（人間の入力と宣言）→ 1 回だけ付く。
    // 3. 次のターンで再び `_meta` なし → 0。宣言が前ターンから持ち越されない（一度だけ消費される）ことを確認。
    it('consumes the declaration once in primary and private-child workspaces without upgrading unknown input', async () => {
      for (const [index, session] of sessions.entries()) {
        expect(await send(session, `DW03_UNKNOWN_${index}`)).toBe(0);
        expect(
          await send(session, `DW03_HUMAN_${index}`, {
            'qwen.submittedPrompt': 'ultracode: inspect',
          }),
        ).toBe(1);
        expect(await send(session, `DW03_AFTER_${index}`)).toBe(0);
      }
    }, 120_000);

    // 【補足】不正な宣言はいずれも無視される（0）ことを確認する:
    // - daemon 内部用のプライベートキー `qwen.daemon.submittedPrompt` をクライアントが偽造した場合
    // - 値が文字列でない（42）場合
    // - 値が空白のみの場合
    it('does not accept a forged private slot or invalid public declaration', async () => {
      for (const [index, meta] of [
        { 'qwen.daemon.submittedPrompt': 'ultracode' },
        { 'qwen.submittedPrompt': 42 },
        { 'qwen.submittedPrompt': ' ' },
      ].entries()) {
        expect(await send(sessions[1], `DW03_INVALID_${index}`, meta)).toBe(0);
      }
    }, 90_000);

    // 【補足】ツール呼び出しを挟んだ 1 ターン（モデルへのリクエストが 3 回: 初回 + ツール結果 2 回分）で、
    // どのリクエストにも案内文がちょうど 1 回だけ含まれる（継続リクエストで重複注入されない）ことと、
    // 2 つの read_file のツール結果が実際にファイル内容を含むことを検証する。
    it('does not add a second notice through private-child tool continuations', async () => {
      const from = server.requests.length;
      const session = sessions[1];
      const result = await daemon.client.prompt(
        session.sessionId,
        {
          prompt: [
            {
              type: 'text',
              text: 'DW03_ACP_CONTINUATION ultracode: inspect sample.txt',
            },
          ],
          _meta: { 'qwen.submittedPrompt': 'ultracode: inspect sample.txt' },
        },
        AbortSignal.timeout(45_000),
        session.clientId,
      );
      expect(result.stopReason).toBe('end_turn');
      const requests = server.requests
        .slice(from)
        .filter(({ body }) => body['stream'] === true);
      expect(requests).toHaveLength(3);
      for (const { body } of requests) {
        const text = currentTurnText(body, 'DW03_ACP_CONTINUATION');
        expect(text).toContain('DW03_ACP_CONTINUATION');
        expect(text.match(/The user's message includes the/g)).toHaveLength(1);
      }
      const toolResults = (
        requests[2].body['messages'] as Array<{
          role: string;
          content: unknown;
        }>
      ).filter((message) => message.role === 'tool');
      expect(toolResults).toHaveLength(2);
      for (const toolResult of toolResults) {
        expect(JSON.stringify(toolResult.content)).toContain('DW03 fixture');
      }
    }, 60_000);

    // 【補足】プロンプト本文そのものを `qwen.submittedPrompt` として宣言して送るヘルパー。
    function sendHuman(session: DaemonSession, marker: string) {
      return send(session, marker, {
        'qwen.submittedPrompt': `${marker} workflow ultracode: inspect`,
      });
    }

    // 【補足】設定 `ui.disableWorkflowKeywordTrigger`（true でキーワード誘導を無効化）を
    // user スコープ / workspace スコープで書き換え、daemon を再起動せずに既存セッションへ即反映されることを検証する。
    // 確認している優先順位: ワークスペース設定 > ユーザー設定。a の workspace 設定は a のセッションだけに効き、
    // b の workspace 設定で false を明示すると user 設定の true を上書きする。最後に設定を元に戻す。
    it('applies ordinary settings writes to existing owner sessions without reload', async () => {
      const key = 'ui.disableWorkflowKeywordTrigger';
      const setUser = (value: boolean) =>
        daemon.client.setWorkspaceSetting('user', key, value);
      const a = daemon.client.workspaceByCwd(path.join(root, 'a'));
      const b = daemon.client.workspaceByCwd(path.join(root, 'b'));
      await setUser(false);
      expect(await sendHuman(sessions[0], 'DW03_SETTING_A_INITIAL')).toBe(1);
      expect(await sendHuman(sessions[1], 'DW03_SETTING_B_INITIAL')).toBe(1);

      const update = await a.setWorkspaceSetting('workspace', key, true);
      expect(update).toMatchObject({ value: true, requiresRestart: false });
      expect(await sendHuman(sessions[0], 'DW03_SETTING_A_OFF')).toBe(0);
      expect(await sendHuman(sessions[1], 'DW03_SETTING_B_UNCHANGED')).toBe(1);

      expect(await setUser(true)).toMatchObject({ requiresRestart: false });
      expect(await sendHuman(sessions[0], 'DW03_SETTING_A_USER_OFF')).toBe(0);
      expect(await sendHuman(sessions[1], 'DW03_SETTING_B_USER_OFF')).toBe(0);

      await b.setWorkspaceSetting('workspace', key, false);
      expect(await sendHuman(sessions[1], 'DW03_SETTING_B_OVERRIDE')).toBe(1);
      expect(await sendHuman(sessions[0], 'DW03_SETTING_A_STILL_OFF')).toBe(0);
      await a.setWorkspaceSetting('workspace', key, false);
      await setUser(false);
    }, 120_000);

    // 【補足】ターン実行中（偽モデルが応答を保留している間）に設定を保存した場合:
    // - 実行中のターンには影響しない（既に案内文が入っているので 1 のまま）。
    // - 次の新しいターンから新しい設定が使われる（a は 0、b は影響なしで 1）。
    // `release!` の `!` は「後で必ず代入される」ことを TypeScript に伝える明確な代入アサーション（definite assignment assertion）。
    // finally で必ずゲートを開放し、後続テストが保留されたままにならないようにしている。
    it('uses a setting saved during a busy turn on the next fresh turn without reload', async () => {
      const key = 'ui.disableWorkflowKeywordTrigger';
      let release!: () => void;
      busySettingsGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const from = server.requests.length;
      const pending = sendHuman(sessions[0], 'DW03_SETTINGS_BUSY');
      try {
        await vi.waitFor(
          () => {
            expect(
              server.requests
                .slice(from)
                .some(({ body }) =>
                  currentTurnText(body, 'DW03_SETTINGS_BUSY'),
                ),
            ).toBe(true);
          },
          { timeout: 15_000, interval: 50 },
        );
        const a = daemon.client.workspaceByCwd(path.join(root, 'a'));
        const update = await a.setWorkspaceSetting('workspace', key, true);
        expect(update).toMatchObject({ value: true, requiresRestart: false });
        release();
        expect(await pending).toBe(1);
        expect(await sendHuman(sessions[0], 'DW03_SETTING_AFTER_BUSY')).toBe(0);
        expect(await sendHuman(sessions[1], 'DW03_SETTING_B_AFTER_BUSY')).toBe(
          1,
        );
        await a.setWorkspaceSetting('workspace', key, false);
        expect(await sendHuman(sessions[0], 'DW03_SETTING_A_REENABLED')).toBe(
          1,
        );
      } finally {
        release();
        await pending;
        busySettingsGate = undefined;
      }
    }, 90_000);
  },
);
