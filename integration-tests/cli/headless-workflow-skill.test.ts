/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能（extension）に同梱したワークフロー（workflows/analyze.js）が、
// ヘッドレス実行（-p 相当の非対話モード）の「最初の自然言語ターン」から Skill として見え、
// skill ツールで呼ぶと Workflow ツールの呼び出し方（`Invoke: Workflow({ name, args })`）に展開されることを検証する統合テスト。
// - 出力形式 text / json / stream-json の 3 通りで実行する。json 系では初期化メッセージ（type: 'system'）に
//   workflow ツールとワークフロー名のスラッシュコマンドが載ることも確認する。
// - 偽モデル（../fake-openai-server.ts）は 1 回目に skill ツールを呼び、2 回目に終了テキストを返す。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CONTAINER_SANDBOX_NO_PROXY,
  fakeServerHostOptions,
  IS_CONTAINER_SANDBOX,
  TestRig,
} from '../test-helper.js';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';

// 【補足】拡張機能名・ワークフロー名（`<拡張名>:<ワークフロー名>` の名前空間付き）・
// Skill 一覧に出るべき「いつ使うか」の説明・ワークフロー引数・偽ツール呼び出し ID。
const EXTENSION_NAME = 'workflow-entry-test';
const WORKFLOW_NAME = `${EXTENSION_NAME}:analyze`;
const WHEN_TO_USE = 'When asked to analyze the local sample';
const WORKFLOW_ARGS = { question: 'Inspect the local sample' };
const CALL_ID = 'call-workflow-skill';

type Message = {
  role?: string;
  tool_call_id?: string;
  content?: string | Array<{ text?: string }>;
};

// 【補足】OpenAI 形式のメッセージ content（文字列、またはテキスト部品の配列）をテキストに平坦化する。
function messageText(message: Message): string {
  return typeof message.content === 'string'
    ? message.content
    : (message.content?.map((part) => part.text ?? '').join('\n') ?? '');
}

describe('headless extension workflow Skill entry', () => {
  let rig: TestRig;
  let fakeServer: FakeOpenAIServer;

  // 【補足】各テスト後に偽サーバー停止・作業ディレクトリ後始末・vi.stubEnv で差し替えた環境変数の復元を行う。
  afterEach(async () => {
    await fakeServer?.close();
    await rig?.cleanup();
    vi.unstubAllEnvs();
  });

  // 【補足】`it.each([...])` で同じテストを出力形式ごとに 3 回実行する（'%s' にパラメータが入る）。
  it.each(['text', 'json', 'stream-json'])(
    'exposes and expands a workflow Skill on the first natural-language turn (%s)',
    async (outputFormat) => {
      rig = new TestRig();
      await rig.setup(`headless-workflow-skill-${outputFormat}`);

      const qwenHome = join(rig.testDir!, '.qwen-home');
      const extensionDir = join(qwenHome, 'extensions', EXTENSION_NAME);
      mkdirSync(join(extensionDir, 'workflows'), { recursive: true });
      // workflow 开关仅接受用户等可信设置层，项目设置会被过滤。
      // 日本語: workflow の有効化スイッチはユーザー設定などの信頼された設定層でのみ受け付け、プロジェクト設定は除外される。
      // 【補足】そのため QWEN_HOME 配下のユーザー設定に書く。skills.disabledLevels で user / project の Skill を無効化し、
      // 拡張機能由来の Skill だけが一覧に残るようにしている。
      writeFileSync(
        join(qwenHome, 'settings.json'),
        JSON.stringify({
          tools: { workflowsEnabled: true },
          skills: { disabledLevels: ['user', 'project'] },
        }),
      );
      writeFileSync(
        join(extensionDir, 'qwen-extension.json'),
        JSON.stringify({ name: EXTENSION_NAME, version: '1.0.0' }),
      );
      // 【補足】ワークフロースクリプト本体。`meta` で名前・説明・whenToUse を宣言し、受け取った args をそのまま返すだけ。
      writeFileSync(
        join(extensionDir, 'workflows', 'analyze.js'),
        `export const meta = ${JSON.stringify({
          name: 'analyze',
          description: 'Analyze a local sample',
          whenToUse: WHEN_TO_USE,
        })};\nreturn args;\n`,
      );

      let streamingRequestIndex = 0;
      // 【補足】stream=false のリクエスト（記憶選択などの補助呼び出し）には空の選択結果を返し、
      // ストリーミングの 1 回目は skill ツール呼び出し、それ以降は終了テキストを返す。
      fakeServer = await startFakeOpenAIServer(({ body }) => {
        if (body['stream'] !== true) {
          return { content: '{"selected_memories":[]}' };
        }
        if (streamingRequestIndex++ === 0) {
          return {
            toolCalls: [
              fakeToolCall(
                'skill',
                { skill: WORKFLOW_NAME, args: JSON.stringify(WORKFLOW_ARGS) },
                CALL_ID,
              ),
            ],
          };
        }
        return { content: 'WORKFLOW_SKILL_PROBE_DONE' };
      }, fakeServerHostOptions());

      // 【補足】コンテナ型サンドボックスではホスト到達用のアドレスを NO_PROXY に含める必要があるため値を切り替える。
      // QWEN_CODE_DISABLE_WORKFLOWS=0 でワークフロー機能を確実に有効にする。
      const noProxy = IS_CONTAINER_SANDBOX
        ? CONTAINER_SANDBOX_NO_PROXY
        : '127.0.0.1,localhost';
      vi.stubEnv('NO_PROXY', noProxy);
      vi.stubEnv('no_proxy', noProxy);
      vi.stubEnv('QWEN_HOME', qwenHome);
      vi.stubEnv('QWEN_RUNTIME_DIR', join(rig.testDir!, '.runtime'));
      vi.stubEnv('QWEN_CODE_DISABLE_WORKFLOWS', '0');
      vi.stubEnv('OPENAI_API_KEY', 'fake-key');
      vi.stubEnv('OPENAI_BASE_URL', fakeServer.baseUrl);
      vi.stubEnv('OPENAI_MODEL', 'fake-model');
      vi.stubEnv('QWEN_MODEL', 'fake-model');

      // 不预先执行 slash 命令或查询 supported_commands，直接验证自然语言首轮。
      // 日本語: スラッシュコマンドの事前実行や supported_commands の問い合わせをせず、自然言語の最初のターンを直接検証する。
      // 【補足】--max-session-turns 3 は想定外のループで止まらなくなるのを防ぐ上限。
      const output = await rig.run(
        'Please analyze the local sample.',
        '--output-format',
        outputFormat,
        '--auth-type',
        'openai',
        '--model',
        'fake-model',
        '--openai-base-url',
        fakeServer.baseUrl,
        '--openai-api-key',
        'fake-key',
        '--max-session-turns',
        '3',
      );

      expect(output).toContain('WORKFLOW_SKILL_PROBE_DONE');
      // 【補足】json は 1 つの JSON 配列、stream-json は 1 行 1 JSON（JSON Lines）なので、形式に応じて解析する。
      if (outputFormat !== 'text') {
        const outputMessages = (
          outputFormat === 'json'
            ? JSON.parse(output)
            : output
                .trim()
                .split('\n')
                .map((line) => JSON.parse(line))
        ) as Array<{
          type: string;
          tools?: string[];
          slash_commands?: string[];
        }>;
        const init = outputMessages.find(
          (message) => message.type === 'system',
        );
        expect(init?.tools).toContain('workflow');
        expect(init?.slash_commands).toContain(WORKFLOW_NAME);
      }
      // 【補足】1 回目のリクエストのシステムプロンプト等に含まれる <available_skills> ブロックに、
      // ワークフロー名と whenToUse が載っている（＝最初のターンから Skill として見える）ことを確認する。
      const requests = fakeServer.requests.filter(
        ({ body }) => body['stream'] === true,
      );
      expect(requests.length).toBeGreaterThanOrEqual(2);

      const firstMessages = requests[0].body['messages'] as Message[];
      const availableSkills = firstMessages
        .map(messageText)
        .join('\n')
        .match(/<available_skills>[\s\S]*?<\/available_skills>/g)
        ?.join('\n');
      expect(availableSkills).toContain(WORKFLOW_NAME);
      expect(availableSkills).toContain(WHEN_TO_USE);

      // 【補足】skill ツールの結果（tool_call_id が CALL_ID の tool メッセージ）が Workflow ツールの呼び出し方に展開され、
      // 「not found」（Skill が見つからない）になっていないことを確認する。
      const secondMessages = requests
        .map(({ body }) => body['messages'] as Message[])
        .find((messages) =>
          messages.some(
            (message) =>
              message.role === 'tool' && message.tool_call_id === CALL_ID,
          ),
        );
      expect(secondMessages).toBeDefined();
      const skillResult = secondMessages!.find(
        (message) =>
          message.role === 'tool' && message.tool_call_id === CALL_ID,
      );
      expect(skillResult).toBeDefined();
      expect(messageText(skillResult!)).toContain(
        `Invoke: Workflow({ name: "${WORKFLOW_NAME}", args: ${JSON.stringify(WORKFLOW_ARGS)} })`,
      );
      expect(messageText(skillResult!)).not.toContain('not found');
    },
    // Inherit the suite's CI-aware default timeout (300s) instead of a tight
    // per-test cap: on the sandbox:docker leg a shared-daemon stall window
    // longer than 60s exhausted this test's retries while siblings on the
    // suite default rode the same window out (#13518).
    //
    // 日本語
    // テストごとの厳しい上限ではなく、スイートの CI 向け既定タイムアウト（300 秒）を引き継ぐ。
    // sandbox:docker のジョブでは共有 daemon の停滞が 60 秒を超えることがあり、このテストだけがリトライを
    // 使い果たした一方、スイート既定値の他のテストはその停滞を乗り切れた（#13518）。
  );
});
