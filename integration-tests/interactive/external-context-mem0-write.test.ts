/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as pty from '@lydell/node-pty';
import xtermHeadless from '@xterm/headless';
import { hashMcpServerConfig } from '@qwen-code/qwen-code-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { TestRig, type } from '../test-helper.js';
import {
  e2eRendererEnv,
  pickE2eRenderer,
  resolveE2eCliCommand,
} from '../renderer-matrix.js';

// 【補足】このファイルの役割:
// 外部の長期記憶サービス Mem0 への「記憶の書き込み」（MCP ツール context_remember）が、
// 必ずユーザーに保存内容そのものを見せて確認を取ってから実行されることを確認する E2E テスト。
// 承認モード（default / auto-edit / yolo）に関係なく確認が出ること、拒否すれば書き込まれないこと、
// Markdown やリンクを含む内容が「そのままの文字列（literal）」で表示されること（リンクの飾り表示で
// 実際の URL を隠されない）、長い内容は折りたたまれ Ctrl+S で全文表示できること、を検証する。
// 2 種類の Mem0 プロバイダー構成を扱う:
// - 'platform-v3': テスト内で MCP サーバー（fake-mem0-mcp.mjs）を自作し、PreToolUse フック
//   （integrations/external-context/dist/write-confirmation.js）で確認を挟む構成。
// - 'oss-rest': settings.json の memory.mem0 設定だけで、CLI 同梱の external-context MCP サーバーと
//   確認フックが自動で組み込まれる構成（packages/cli/src/config/mem0-settings.ts）。
// LLM は偽の OpenAI 互換サーバー、Mem0 はテスト内の HTTP サーバーで代用する。

// 【補足】QWEN_SANDBOX が 'false' / '0' 以外に設定されていればサンドボックス内とみなし、スイート全体をスキップする。
const SANDBOX_MODE = process.env['QWEN_SANDBOX']?.toLowerCase().trim();
const IS_SANDBOX = Boolean(
  SANDBOX_MODE && SANDBOX_MODE !== 'false' && SANDBOX_MODE !== '0',
);
// 【補足】偽の Mem0 Platform v3 が返す非同期処理のイベント ID（書き込みは「受付済み（PENDING）」として返る）。
const EVENT_ID = '123e4567-e89b-12d3-a456-426614174000';
// 【補足】oss-rest 構成で API キーを渡す環境変数名。settings.json の env 欄に値を書き、CLI に読ませる。
const SETTINGS_MEM0_ENV_KEY = 'QWEN_E2E_MEM0_TOKEN';
// 【補足】長い内容の確認ダイアログを試すための本文。先頭行に Markdown 記法を含め、140 行の本文の後に
// 末尾の目印 CONFIRM_TAIL を置く。折りたたみ表示では CONFIRM_TAIL が見えず、展開すると見える。
const LONG_CONFIRMATION_CONTENT = [
  'CONFIRM_TOP [visible](https://hidden.example/target) **bold** `code` <u>under</u>',
  ...Array.from(
    { length: 140 },
    (_, index) => `repository-policy-line-${index.toString().padStart(3, '0')}`,
  ),
  'CONFIRM_TAIL',
].join('\n');
// 【補足】テスト中に書き換える環境変数。beforeEach で元の値を保存し、afterEach で復元する。
const ENVIRONMENT_KEYS = [
  'QWEN_HOME',
  'QWEN_CODE_SYSTEM_SETTINGS_PATH',
  'QWEN_CODE_TRUSTED_FOLDERS_PATH',
  'QWEN_CODE_MCP_APPROVALS_PATH',
  'QWEN_CODE_LEGACY_MCP_BLOCKING',
  'QWEN_EXTERNAL_CONTEXT_CONFIG',
  'MEM0_API_KEY',
  SETTINGS_MEM0_ENV_KEY,
  'FAKE_MEM0_BASE_URL',
  'NO_PROXY',
  'no_proxy',
] as const;

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列。
type Mem0HarnessProvider = 'platform-v3' | 'oss-rest';

// 【補足】1 つのテストケースの条件と期待値:
// - approvalMode: CLI の --approval-mode に渡す値
// - approveWrite: 確認ダイアログで承認（Enter）するか拒否（Esc）するか
// - expectedRequests: Mem0 に届くべき書き込みリクエスト数（承認なら 1、拒否なら 0）
// - content: 保存させる内容（省略時は既定の短文）
// - verifiesShortLiteral / verifiesLongConfirmation: 短文 / 長文の「そのまま表示」検査を行うか
type WriteScenario = {
  name: string;
  provider: Mem0HarnessProvider;
  approvalMode: string;
  approveWrite: boolean;
  expectedRequests: number;
  content?: string;
  verifiesShortLiteral?: boolean;
  verifiesLongConfirmation?: boolean;
};

// 【補足】構成用ヘルパーの戻り値。platform-v3 構成では --mcp-config に渡す MCP 設定ファイルのパスを返す。
type ManagedWritePaths = { mcpConfigPath?: string };

// 【補足】it.each で順に実行するシナリオの一覧。YOLO モード（全ツール自動承認）でも記憶の書き込みだけは
// 確認が必須、という点が最も重要な検証項目。
const WRITE_SCENARIOS: WriteScenario[] = [
  {
    name: 'asks for content confirmation in default mode',
    provider: 'platform-v3',
    approvalMode: 'default',
    approveWrite: true,
    expectedRequests: 1,
    content:
      'LINK [visible label](https://hidden.example/secret-target) BOLD **bold-value** CODE `code-value` UNDER <u>under-value</u>',
    verifiesShortLiteral: true,
  },
  {
    name: 'does not write when content confirmation is rejected',
    provider: 'platform-v3',
    approvalMode: 'default',
    approveWrite: false,
    expectedRequests: 0,
  },
  {
    name: 'asks for content confirmation in auto-edit mode',
    provider: 'platform-v3',
    approvalMode: 'auto-edit',
    approveWrite: true,
    expectedRequests: 1,
  },
  {
    name: 'still asks for content confirmation in YOLO mode',
    provider: 'platform-v3',
    approvalMode: 'yolo',
    approveWrite: true,
    expectedRequests: 1,
    content:
      'LINK [visible label](https://hidden.example/secret-target) BOLD **bold-value** CODE `code-value` UNDER <u>under-value</u>',
    verifiesShortLiteral: true,
  },
  {
    name: 'shows long content literally and expands it before approval',
    provider: 'platform-v3',
    approvalMode: 'yolo',
    approveWrite: true,
    expectedRequests: 1,
    content: LONG_CONFIRMATION_CONTENT,
    verifiesLongConfirmation: true,
  },
  {
    name: 'asks for content confirmation for the OSS REST provider with its credential from settings.env',
    provider: 'oss-rest',
    approvalMode: 'default',
    approveWrite: true,
    expectedRequests: 1,
  },
  {
    name: 'does not write to the OSS REST provider when content confirmation is rejected',
    provider: 'oss-rest',
    approvalMode: 'default',
    approveWrite: false,
    expectedRequests: 0,
  },
  {
    name: 'still asks for content confirmation for the OSS REST provider in YOLO mode',
    provider: 'oss-rest',
    approvalMode: 'yolo',
    approveWrite: true,
    expectedRequests: 1,
  },
];

(IS_SANDBOX ? describe.skip : describe)('external context Mem0 write', () => {
  let fakeModel: FakeOpenAIServer | undefined;
  let closeMem0: (() => Promise<void>) | undefined;
  let rig: TestRig;
  let savedEnvironment: Map<string, string | undefined>;

  beforeEach(() => {
    rig = new TestRig();
    savedEnvironment = new Map(
      ENVIRONMENT_KEYS.map((key) => [key, process.env[key]]),
    );
  });

  afterEach(async () => {
    await fakeModel?.close();
    fakeModel = undefined;
    await closeMem0?.();
    closeMem0 = undefined;
    await rig.cleanup();
    for (const [key, value] of savedEnvironment) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  // 【補足】`it.each(配列)('$name', ...)` は配列の各要素でテストを 1 件ずつ生成する（JUnit の
  // @ParameterizedTest に相当）。'$name' はテスト名に各要素の name を埋め込む指定。
  // テストの流れ:
  // 1. 偽 Mem0 サーバーを起動し、受けたリクエストを記録する。
  // 2. プロバイダー種別に応じて設定ファイル群を作る（configureManagedWrite / configureOssManagedWrite）。
  // 3. 偽モデルは 1 回目に context_remember ツールを呼び、2 回目に完了の目印を返す台本にする。
  // 4. CLI を起動してプロンプトを送り、確認ダイアログの表示内容を検査してから承認 / 拒否する。
  // 5. Mem0 へのリクエスト数と中身、モデルに返されたツール結果を検査する。
  it.each(WRITE_SCENARIOS)('$name', async (scenario) => {
    // 【補足】既定の内容は前後に空白を含む。保存時に勝手に trim されず、そのまま送られることも確認している。
    const content = scenario.content ?? '  Keep this\nrepository policy.  ';
    const providerRequests: Array<{
      authorization: string | undefined;
      path: string | undefined;
      body: unknown;
      apiKey?: string | string[];
    }> = [];
    // 【補足】偽 Mem0 サーバー。リクエスト本文を読み、認証ヘッダー・パス・本文を記録する。
    // oss-rest は x-api-key ヘッダーで認証するのでそれも記録する（条件付きスプレッドでプロパティを足す書き方）。
    // 応答は、OSS REST なら保存済みの ID 一覧、Platform v3 なら非同期受付（PENDING）を返す。
    const mem0 = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }
      providerRequests.push({
        authorization: request.headers.authorization,
        path: request.url,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        ...(scenario.provider === 'oss-rest'
          ? { apiKey: request.headers['x-api-key'] }
          : {}),
      });
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify(
          scenario.provider === 'oss-rest'
            ? { results: [{ id: 'memory-1' }] }
            : { status: 'PENDING', event_id: EVENT_ID },
        ),
      );
    });
    await new Promise<void>((resolve, reject) => {
      mem0.once('error', reject);
      mem0.listen(0, '127.0.0.1', resolve);
    });
    const address = mem0.address() as AddressInfo;
    closeMem0 = () =>
      new Promise<void>((resolve, reject) => {
        mem0.close((error) => (error ? reject(error) : resolve()));
      });

    await rig.setup(`external-context-mem0-write-${scenario.approvalMode}`, {
      settings: {
        memory: {
          enableManagedAutoMemory: false,
          enableManagedAutoDream: false,
        },
        security: { auth: { selectedType: 'openai' } },
      },
    });
    const paths =
      scenario.provider === 'oss-rest'
        ? await configureOssManagedWrite(
            rig,
            `http://127.0.0.1:${address.port}`,
          )
        : await configureManagedWrite(rig, mem0);

    // 【補足】偽モデルの台本: 0 番目のリクエストには MCP ツール context_remember の呼び出しを返し
    // （MCP ツール名は `mcp__<サーバー名>__<ツール名>` 形式）、それ以降は完了の目印テキストを返す。
    fakeModel = await startFakeOpenAIServer(({ requestIndex }) =>
      requestIndex === 0
        ? {
            toolCalls: [
              fakeToolCall(
                'mcp__external-context__context_remember',
                { content },
                'call_external_context_remember',
              ),
            ],
          }
        : { content: 'MEM0_WRITE_E2E_DONE' },
    );
    const { ptyProcess, promise, screen } = runInteractive(
      rig,
      '--approval-mode',
      scenario.approvalMode,
      ...(paths.mcpConfigPath ? ['--mcp-config', paths.mcpConfigPath] : []),
      '--auth-type',
      'openai',
      '--openai-api-key',
      'fake-key',
      '--openai-base-url',
      fakeModel.baseUrl,
      '--model',
      'fake-model',
    );

    try {
      expect(
        await rig.waitForText('Type your message', 30_000),
        'CLI did not start in interactive mode',
      ).toBe(true);
      await type(ptyProcess, 'Remember the repository policy.');
      await type(ptyProcess, '\r');

      // A PreToolUse 'ask' joins the tool's normal approval as one merged
      // confirmation: the hook's literal content heads the dialog regardless
      // of approval mode, and approving it also admits the MCP call. All
      // waits are screen-based, not rig.waitForText: OpenTUI emits pty bytes
      // by cell diff and drops spaces over previously-blank cells, so
      // multi-word rows never appear verbatim in the raw stream on that leg.
      //
      // 日本語
      // PreToolUse フックが 'ask'（ユーザーに確認せよ）を返すと、ツール本来の承認確認と 1 つにまとめた
      // 確認ダイアログになる。承認モードに関係なくフックが示す内容がそのままダイアログ先頭に表示され、
      // それを承認すれば MCP 呼び出しも許可される。待ち合わせはすべて rig.waitForText ではなく画面ベースで行う。
      // OpenTUI はセル単位の差分で pty に出力し、以前空白だったセルへの空白は送らないため、
      // 複数単語からなる行が生の出力ストリームにそのままの形で現れることがないから。
      //
      // 【補足】ここからシナリオ別に確認ダイアログの表示を検査する:
      // - 長文: 折りたたみ表示（"lines hidden"）→ Ctrl+S で展開 → 末尾まで表示されることを確認
      // - 短文（Markdown 入り）: リンク先 URL や ** ` <u> などの記法が加工されず表示されることを確認
      // - その他: ダイアログの見出しと内容の一部が表示されることだけを確認
      if (scenario.verifiesLongConfirmation) {
        const constrainedScreen = await waitForScreen(
          screen,
          (value) =>
            value.includes('CONFIRM_TOP') &&
            value.includes('lines hidden') &&
            value.includes('Press ctrl-s to show more lines'),
          'bounded literal content confirmation',
        );
        // 【補足】画面中で最後に現れたダイアログ見出し以降だけを切り出し、トランスクリプト側の表示と
        // 混同しないようにする。Markdown 記法がレンダリングされず文字どおり表示され、末尾はまだ隠れていること。
        const constrainedConfirmation = constrainedScreen.slice(
          constrainedScreen.lastIndexOf(
            'Save this exact content to the bound Mem0 repository memory?',
          ),
        );
        expect(constrainedConfirmation).toContain(
          '[visible](https://hidden.example/target)',
        );
        expect(constrainedConfirmation).toContain('**bold**');
        expect(constrainedConfirmation).toContain('`code`');
        expect(constrainedConfirmation).toContain('<u>under</u>');
        expect(constrainedConfirmation).not.toContain('CONFIRM_TAIL');

        // 【補足】'\x13' は Ctrl+S。折りたたまれた内容を全文表示に展開する。
        ptyProcess.write('\x13');
        // CONFIRM_TAIL only becomes visible after expansion on both legs,
        // so it is the transition detector. The hidden-label assertion
        // differs by rendering model: OpenTUI's fixed alt-screen viewport
        // keeps the dialog on screen but also keeps the transcript's own
        // capped copy of the payload (with its label) above it, so the
        // check must be scoped to the confirmation section; ink's expanded
        // dialog grows past the viewport and scrolls the section heading
        // away, where the whole-screen check is the one that holds.
        //
        // 日本語
        // CONFIRM_TAIL はどちらのレンダラーでも展開後にしか見えないので、展開されたかどうかの検出に使う。
        // 「lines hidden」表示が消えたかの検査はレンダリング方式によって異なる。OpenTUI は代替画面
        // （alt-screen）の固定ビューポートなのでダイアログは画面内に残るが、その上にトランスクリプト側の
        // 切り詰められた本文コピー（"lines hidden" 表示付き）も残る。そのため検査範囲を確認ダイアログ部分に
        // 限定する必要がある。一方 Ink では展開したダイアログがビューポートより大きくなり、見出しが画面外へ
        // スクロールして消えるので、画面全体に対する検査の方が成り立つ。
        const expandedScreen = await waitForScreen(
          screen,
          (value) => value.includes('CONFIRM_TAIL'),
          'expanded complete content confirmation',
        );
        if (pickE2eRenderer() === 'opentui') {
          const expandedConfirmation = confirmationSection(expandedScreen);
          expect(expandedConfirmation).toContain('CONFIRM_TAIL');
          expect(expandedConfirmation).not.toContain('lines hidden');
        } else {
          expect(expandedScreen).not.toContain('lines hidden');
        }
      } else if (scenario.verifiesShortLiteral) {
        const screenWithConfirmation = await waitForScreen(
          screen,
          (value) =>
            confirmationSection(value).includes('hidden.example/secret-target'),
          'short literal content confirmation',
        );
        const confirmationScreen = confirmationSection(screenWithConfirmation);
        expect(confirmationScreen).toContain('**bold-value**');
        expect(confirmationScreen).toContain('`code-value`');
        expect(confirmationScreen).toContain('<u>under-value</u>');
      } else {
        await waitForScreen(
          screen,
          (value) =>
            value.includes(
              'Save this exact content to the bound Mem0 repository memory?',
            ) && value.includes('Keep this'),
          'content-visible Hook confirmation did not appear',
        );
      }
      // 【補足】Enter で承認、Esc で拒否する。
      await type(ptyProcess, scenario.approveWrite ? '\r' : '\x1b');

      if (scenario.approveWrite) {
        // Sync on request bodies, not transcript text: the OpenTUI leg
        // redraws by cell diff, so rendered rows never reliably appear in
        // the raw pty stream (see the screen-based waits above).
        // トランスクリプトの文字列ではなく、リクエストの受信で同期する。OpenTUI はセル差分で再描画するので、
        // 描画された行が生の pty ストリームに確実に現れるとは限らない（上の画面ベースの待ちを参照）。
        // 【補足】承認後はツール結果を載せた 2 回目のリクエストがモデルに届くはずなので、それを待つ。
        const modelRequests = fakeModel.requests;
        const turnCompleted = await rig.poll(
          () => modelRequests.length >= 2,
          30_000,
          200,
        );
        if (!turnCompleted) {
          throw new Error(
            `fake model turn did not complete. providerRequests=${providerRequests.length} modelRequests=${modelRequests.length}`,
          );
        }
        // Turn-done oracle (Decision 2): the fake model's single-token
        // completion marker must reach the rendered transcript — request
        // counting alone proves a send, not a render.
        // ターン完了の判定基準（Decision 2）: 偽モデルの完了の目印（1 トークン）が、描画されたトランスクリプトまで
        // 届いていなければならない。リクエスト数を数えるだけでは「送信された」ことしか証明できず、
        // 「表示された」ことは証明できない。
        await waitForScreen(
          screen,
          (value) => value.includes('MEM0_WRITE_E2E_DONE'),
          'the model completion marker to reach the transcript',
        );
      } else {
        // 【補足】拒否した場合: 1 秒待っても、モデルへのリクエストは最初の 1 件のまま増えないこと。
        // 【推測】拒否するとターン自体が中断され、ツール結果をモデルに送り返さない挙動を前提にしている。
        await new Promise((resolve) => setTimeout(resolve, 1000));
        expect(fakeModel.requests).toHaveLength(1);
      }
      expect(providerRequests).toHaveLength(scenario.expectedRequests);
      // 【補足】書き込みが行われた場合は、Mem0 へのリクエスト内容をプロバイダー形式ごとに厳密に比較する。
      // - OSS REST: x-api-key ヘッダーで認証し、POST /memories に user_id を付けて送る
      // - Platform v3: "Token <キー>" の Authorization ヘッダーで POST /v3/memories/add/ に app_id を付けて送る
      // どちらも infer: false（Mem0 側で LLM による要約・抽出をさせず、確認した内容そのままを保存する）。
      if (scenario.expectedRequests === 1) {
        if (scenario.provider === 'oss-rest') {
          expect(providerRequests[0]).toEqual({
            authorization: undefined,
            apiKey: 'bound-mem0-project-key',
            path: '/memories',
            body: {
              messages: [{ role: 'user', content }],
              user_id: 'fixed-repository',
              infer: false,
            },
          });
        } else {
          expect(providerRequests[0]).toEqual({
            authorization: 'Token bound-mem0-project-key',
            path: '/v3/memories/add/',
            body: {
              messages: [{ role: 'user', content }],
              app_id: 'fixed-repository',
              infer: false,
            },
          });
        }
        // 【補足】モデルに返されたツール結果の文言も検査する。OSS REST は同期的に保存されるので "stored"、
        // Platform v3 は非同期受付なので "accepted" で、"stored"（保存完了）と誤って伝えてはいけない。
        const toolResult = toolResultText(
          fakeModel.requests[1]?.body['messages'],
        );
        if (scenario.provider === 'oss-rest') {
          expect(toolResult).toContain('stored');
          expect(toolResult).toContain('memory-1');
        } else {
          expect(toolResult).toContain('accepted');
          expect(toolResult).not.toContain('stored');
        }
      }
    } finally {
      ptyProcess.kill();
      await promise;
    }
  });
});

// 【補足】'platform-v3' 構成の設定ファイル群をテスト用 QWEN_HOME に作り、環境変数で CLI に場所を教える。
// 作るもの:
// - settings.json: context_remember の実行前（PreToolUse）に write-confirmation.js フックを走らせる設定
// - system-settings.json: 管理者向けサンプル（context_remember を permissions.ask に入れ、常に確認させる）
// - trustedFolders.json: テストディレクトリを信頼済みにする（未信頼だとフックが実行されない）
// - external-context.json: version 1 設定。書き込みを有効化し、API キーは環境変数 MEM0_API_KEY から読む
// - mcp.json / mcpApprovals.json: 自作 MCP サーバーの起動設定と、その設定ハッシュに対する事前承認
// - fake-mem0-mcp.mjs: 偽 Mem0 サーバーに接続する MCP サーバー本体（fakeMem0McpSource() で生成）
// `ReturnType<typeof createServer>` は「createServer 関数の戻り値の型」を取り出す TypeScript の書き方。
async function configureManagedWrite(
  rig: TestRig,
  mem0: ReturnType<typeof createServer>,
): Promise<ManagedWritePaths> {
  const qwenHome = join(rig.testDir!, '.qwen-home');
  const trustedFoldersPath = join(qwenHome, 'trustedFolders.json');
  const approvalsPath = join(qwenHome, 'mcpApprovals.json');
  const configPath = join(qwenHome, 'external-context.json');
  const mcpConfigPath = join(qwenHome, 'mcp.json');
  const systemSettingsPath = join(qwenHome, 'system-settings.json');
  const integrationRoot = join(
    import.meta.dirname,
    '..',
    '..',
    'integrations',
    'external-context',
  );
  const hookPath = join(integrationRoot, 'dist', 'write-confirmation.js');
  const helperPath = join(rig.testDir!, 'fake-mem0-mcp.mjs');
  // 【補足】MCP サーバーの起動設定。Node で helper スクリプトを起動し（stdio で通信）、公開ツールを
  // context_search と context_remember に絞る。trust: true でもツール単位の確認は permissions.ask とフックで残る。
  const serverConfig = {
    command: process.execPath,
    args: [helperPath],
    cwd: integrationRoot,
    includeTools: ['context_search', 'context_remember'],
    trust: true,
  };
  const address = mem0.address() as AddressInfo;

  rig.mkdir('.qwen-home');
  rig.createFile(
    '.qwen-home/settings.json',
    JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: 'mcp__external-context__context_remember',
            hooks: [
              process.platform === 'win32'
                ? {
                    type: 'command',
                    command: `& '${escapePowerShell(process.execPath)}' '${escapePowerShell(hookPath)}'`,
                    shell: 'powershell',
                    timeout: 8,
                  }
                : {
                    type: 'command',
                    command: `exec '${escapePosix(process.execPath)}' '${escapePosix(hookPath)}'`,
                    timeout: 8,
                  },
            ],
          },
        ],
      },
    }),
  );
  const systemSettingsSource = join(
    integrationRoot,
    'examples',
    'managed-mem0-write-system-settings.json',
  );
  rig.createFile(
    '.qwen-home/system-settings.json',
    await readFile(systemSettingsSource, 'utf8'),
  );
  rig.createFile(
    '.qwen-home/trustedFolders.json',
    JSON.stringify({ [rig.testDir!]: 'TRUST_FOLDER' }),
  );
  rig.createFile(
    '.qwen-home/external-context.json',
    JSON.stringify({
      version: 1,
      timeoutMs: 1000,
      write: { enabled: true },
      provider: {
        type: 'mem0-platform-v3',
        apiKeyEnv: 'MEM0_API_KEY',
        appId: 'fixed-repository',
      },
    }),
  );
  rig.createFile(
    '.qwen-home/mcp.json',
    JSON.stringify({ mcpServers: { 'external-context': serverConfig } }),
  );
  // 【補足】プロジェクト単位の MCP サーバー承認ストア。設定内容のハッシュ（hashMcpServerConfig）と
  // 一致した場合だけ承認済みとみなされるので、起動時の「このサーバーを許可しますか」の確認を省ける。
  rig.createFile(
    '.qwen-home/mcpApprovals.json',
    JSON.stringify({
      [rig.testDir!]: {
        'external-context': {
          hash: hashMcpServerConfig(serverConfig),
          status: 'approved',
        },
      },
    }),
  );
  rig.createFile('fake-mem0-mcp.mjs', fakeMem0McpSource(integrationRoot));

  // 【補足】CLI（子プロセス）は process.env を引き継ぐので、ここで各設定ファイルの場所と秘密情報を渡す。
  // QWEN_CODE_LEGACY_MCP_BLOCKING=1 は MCP サーバーの検出を起動時に同期で完了させる従来方式
  // （packages/core/src/config/config.ts）。これでプロンプト送信前に MCP ツールが確実に登録されている。
  // FAKE_MEM0_BASE_URL は自作 MCP サーバーが接続する偽 Mem0 の URL。
  process.env['QWEN_HOME'] = qwenHome;
  process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = systemSettingsPath;
  process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = trustedFoldersPath;
  process.env['QWEN_CODE_MCP_APPROVALS_PATH'] = approvalsPath;
  process.env['QWEN_CODE_LEGACY_MCP_BLOCKING'] = '1';
  process.env['QWEN_EXTERNAL_CONTEXT_CONFIG'] = configPath;
  process.env['MEM0_API_KEY'] = 'bound-mem0-project-key';
  process.env['FAKE_MEM0_BASE_URL'] = `http://127.0.0.1:${address.port}`;
  process.env['NO_PROXY'] = '127.0.0.1,localhost';
  process.env['no_proxy'] = '127.0.0.1,localhost';
  return { mcpConfigPath };
}

// 【補足】'oss-rest' 構成の設定を作る。settings.json の memory.mem0 に接続先・プロトコル・スコープを書き、
// API キーは settings.json の env 欄（SETTINGS_MEM0_ENV_KEY）から渡す。この設定だけで CLI が同梱の
// external-context MCP サーバーと書き込み確認フックを自動で組み込む（packages/cli/src/config/mem0-settings.ts）。
// そのため MCP 設定ファイルも external-context.json も作らず、platform-v3 用の環境変数は消しておく
// （前のシナリオの値が残って別経路で動いてしまうのを防ぐ）。
async function configureOssManagedWrite(
  rig: TestRig,
  providerOrigin: string,
): Promise<ManagedWritePaths> {
  const qwenHome = join(rig.testDir!, '.qwen-home');
  const trustedFoldersPath = join(qwenHome, 'trustedFolders.json');
  const systemSettingsPath = join(qwenHome, 'system-settings.json');
  const integrationRoot = join(
    import.meta.dirname,
    '..',
    '..',
    'integrations',
    'external-context',
  );

  rig.mkdir('.qwen-home');
  rig.createFile(
    '.qwen-home/settings.json',
    JSON.stringify({
      env: { [SETTINGS_MEM0_ENV_KEY]: 'bound-mem0-project-key' },
      memory: {
        mem0: {
          baseUrl: providerOrigin,
          protocol: 'mem0-oss-2026-08',
          envKey: SETTINGS_MEM0_ENV_KEY,
          scope: { userId: 'fixed-repository' },
          enableWrites: true,
        },
      },
    }),
  );
  const systemSettingsSource = join(
    integrationRoot,
    'examples',
    'managed-mem0-write-system-settings.json',
  );
  rig.createFile(
    '.qwen-home/system-settings.json',
    await readFile(systemSettingsSource, 'utf8'),
  );
  rig.createFile(
    '.qwen-home/trustedFolders.json',
    JSON.stringify({ [rig.testDir!]: 'TRUST_FOLDER' }),
  );

  process.env['QWEN_HOME'] = qwenHome;
  process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = systemSettingsPath;
  process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = trustedFoldersPath;
  delete process.env['QWEN_CODE_MCP_APPROVALS_PATH'];
  process.env['QWEN_CODE_LEGACY_MCP_BLOCKING'] = '1';
  delete process.env['QWEN_EXTERNAL_CONTEXT_CONFIG'];
  delete process.env['MEM0_API_KEY'];
  delete process.env[SETTINGS_MEM0_ENV_KEY];
  delete process.env['FAKE_MEM0_BASE_URL'];
  process.env['NO_PROXY'] = '127.0.0.1,localhost';
  process.env['no_proxy'] = '127.0.0.1,localhost';
  return {};
}

// 【補足】テスト用 MCP サーバー（fake-mem0-mcp.mjs）のソースコードを文字列で組み立てる。
// 生成されるスクリプトは次のことを行う:
// 1. external-context のビルド済みモジュール（config / mcp / providers）と MCP SDK の stdio トランスポートを
//    file:// URL で動的 import する（テストディレクトリからの相対解決に頼らないため絶対 URL にする）。
// 2. external-context.json を読み、version 1・書き込み有効・mem0-platform-v3 であることを確認する。
// 3. 接続先だけを FAKE_MEM0_BASE_URL（偽 Mem0）に差し替えた Mem0PlatformV3Adapter で MCP サーバーを作り、
//    標準入出力（stdio）で CLI と接続する。
// つまり MCP サーバーの実装は本物を使い、通信先だけを偽物にしている。
function fakeMem0McpSource(integrationRoot: string): string {
  const moduleUrl = (path: string) =>
    pathToFileURL(join(integrationRoot, path)).href;
  const stdioUrl = pathToFileURL(
    join(
      import.meta.dirname,
      '..',
      '..',
      'node_modules',
      '@modelcontextprotocol',
      'sdk',
      'dist',
      'esm',
      'server',
      'stdio.js',
    ),
  ).href;
  return [
    `const [{ loadConfig }, { createExternalContextMcpServer }, { Mem0PlatformV3Adapter }, { StdioServerTransport }] = await Promise.all([import(${JSON.stringify(moduleUrl('dist/config.js'))}), import(${JSON.stringify(moduleUrl('dist/mcp.js'))}), import(${JSON.stringify(moduleUrl('dist/providers.js'))}), import(${JSON.stringify(stdioUrl)})]);`,
    'const config = await loadConfig();',
    "if (config.version !== 1 || config.write === undefined || config.provider.type !== 'mem0-platform-v3') throw new Error('invalid test config');",
    "const baseUrl = process.env['FAKE_MEM0_BASE_URL'];",
    "if (!baseUrl) throw new Error('missing fake Mem0 URL');",
    'const adapter = new Mem0PlatformV3Adapter(config.provider, new URL(baseUrl));',
    'const server = createExternalContextMcpServer({ config, provider: adapter, writer: adapter });',
    'await server.connect(new StdioServerTransport());',
  ].join('\n');
}

// 【補足】このテスト専用の対話モード起動ヘルパー。TestRig.runInteractive() とほぼ同じだが、
// 端末サイズを指定でき、xterm ヘッドレス端末で画面を再現して screen() で読めるようにしている
// （InteractiveSession の簡易版。--no-chat-recording で会話記録を無効化して起動する）。
// 戻り値: ptyProcess（入力用）、promise（終了待ち）、screen（現在表示範囲のテキストを返す関数）。
function runInteractive(rig: TestRig, ...args: string[]) {
  rig._interactiveOutput = '';
  const renderer = pickE2eRenderer();
  const { Terminal } = xtermHeadless;
  // OpenTUI needs a tall viewport for the long-confirmation scenario: its
  // expand guard only opens ctrl-s once the expanded tail window (height -
  // 20 reserve rows) reveals more rows than the collapsed head window
  // (fixed 20), and the tail must hold the whole payload for the expanded
  // view to be label-free. Ink derives its cap from terminal height, so at
  // 80 rows its collapsed body never bounds and the bounded-view oracle
  // would not trigger — keep ink at its historical 38 rows.
  //
  // 日本語
  // OpenTUI では長文確認のシナリオのために縦に長い画面が必要。OpenTUI の展開ガードは、展開後の末尾表示枠
  // （画面の高さ - 予約 20 行）が折りたたみ時の先頭表示枠（固定 20 行）より多くの行を見せられる場合にしか
  // Ctrl+S での展開を許さない。さらに、展開表示で "lines hidden" ラベルが消えるには末尾枠に本文全体が
  // 収まる必要がある。一方 Ink は表示上限を端末の高さから計算するので、80 行あると折りたたみ時の本文が
  // 制限されず、「折りたたまれている」ことの検査が成立しなくなる。そのため Ink は従来どおり 38 行のままにする。
  const rows = renderer === 'opentui' ? 80 : 38;
  const terminal = new Terminal({
    cols: 110,
    rows,
    scrollback: 1000,
    allowProposedApi: true,
  });
  let pendingWrite = Promise.resolve();
  const ptyProcess = pty.spawn(
    resolveE2eCliCommand(renderer),
    [rig.bundlePath, '--no-chat-recording', ...args],
    {
      name: 'xterm-color',
      cols: 110,
      rows,
      cwd: rig.testDir!,
      env: {
        ...process.env,
        ...e2eRendererEnv(renderer),
      } as Record<string, string>,
    },
  );
  // 【補足】受信データを rig._interactiveOutput（rig.waitForText 用）に溜めつつ、xterm への書き込みを
  // Promise チェーンで順序どおりに行う。screen() は pendingWrite を待ってから画面を読む。
  ptyProcess.onData((data) => {
    rig._interactiveOutput += data;
    pendingWrite = pendingWrite.then(
      () =>
        new Promise<void>((resolve) => {
          terminal.write(data, resolve);
        }),
    );
    if (process.env['VERBOSE'] === 'true') {
      process.stdout.write(data);
    }
  });
  const promise = new Promise<{
    exitCode: number;
    signal?: number;
    output: string;
  }>((resolve) => {
    ptyProcess.onExit(({ exitCode, signal }) => {
      // 【補足】終了時は、未処理の書き込みが終わってから端末を破棄して resolve する。
      // `void` は「この Promise は意図的に待たない」ことを示す（未処理 Promise の lint 警告を避ける）。
      void pendingWrite.finally(() => {
        terminal.dispose();
        resolve({ exitCode, signal, output: rig._interactiveOutput });
      });
    });
  });
  // 【補足】現在のビューポート（表示範囲）の行だけをテキスト化して返す。スクロールバックは含めない。
  const screen = async () => {
    await pendingWrite;
    const buffer = terminal.buffer.active;
    const lines: string[] = [];
    const end = Math.min(buffer.length, buffer.viewportY + terminal.rows);
    for (let index = buffer.viewportY; index < end; index += 1) {
      lines.push(buffer.getLine(index)?.translateToString(true) ?? '');
    }
    return lines.join('\n');
  };
  return { ptyProcess, promise, screen };
}

// 【補足】predicate が true になるまで 200ms 間隔で画面をポーリングし、一致した画面を返す。
// タイムアウト時は最後の画面末尾 1000 文字を含めて例外を投げる（InteractiveSession.waitForScreen と同様）。
async function waitForScreen(
  screen: () => Promise<string>,
  predicate: (value: string) => boolean,
  description: string,
  timeoutMs = 30_000,
): Promise<string> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const value = await screen();
    if (predicate(value)) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const value = await screen();
  throw new Error(
    `Timed out waiting for ${description}. Last screen:\n${value.slice(-1000)}`,
  );
}

// 【補足】画面テキストのうち、最後に現れた確認ダイアログの見出し以降だけを返す（見出しが無ければ空文字）。
// トランスクリプトに残る過去の表示と、今出ている確認ダイアログを区別するために使う。
function confirmationSection(screen: string): string {
  const heading =
    'Save this exact content to the bound Mem0 repository memory?';
  const start = screen.lastIndexOf(heading);
  return start === -1 ? '' : screen.slice(start);
}

// 【補足】POSIX シェルの単一引用符内用のエスケープ（' → '\''）。
function escapePosix(value: string): string {
  return value.replaceAll("'", "'\\''");
}

// 【補足】PowerShell の単一引用符文字列用のエスケープ（' → ''）。
function escapePowerShell(value: string): string {
  return value.replaceAll("'", "''");
}

// 【補足】OpenAI 形式の messages 配列から role が 'tool'（ツール実行結果）のメッセージだけを取り出し、
// その content を JSON 文字列にして連結する。filter のコールバックは型ガードになっており、
// 以降の map で message を Record<string, unknown> として扱える。
function toolResultText(value: unknown): string {
  if (!Array.isArray(value)) {
    return '';
  }
  return value
    .filter(
      (message): message is Record<string, unknown> =>
        typeof message === 'object' &&
        message !== null &&
        !Array.isArray(message) &&
        (message as Record<string, unknown>)['role'] === 'tool',
    )
    .map((message) => JSON.stringify(message['content']))
    .join('\n');
}
