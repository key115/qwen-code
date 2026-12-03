/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Real-pipeline harness for the Generated UI acceptance cases: a real
 * `qwen serve` daemon, the Web Shell it serves, the bundled Generated UI
 * provider, and Chromium. Only the model is swapped:
 *
 * - replay: the fake OpenAI server answers with hand-written documents;
 * - live: a recording proxy forwards to a real OpenAI-compatible endpoint.
 *
 * Every model request is recorded so checks can prove that local edits start
 * no turn and that one explicit submission starts exactly one.
 *
 * 日本語
 * Generated UI 受け入れケース用の「実パイプライン」ハーネス: 本物の `qwen serve` デーモン、
 * それが配信する Web Shell、同梱の Generated UI プロバイダー、Chromium を使う。差し替えるのはモデルだけ:
 *
 * - replay: フェイク OpenAI サーバーが手書きのドキュメントで応答する。
 * - live: 記録用プロキシが本物の OpenAI 互換エンドポイントへ転送する。
 *
 * モデルへのリクエストはすべて記録されるので、「ローカルの編集ではターンが始まらない」
 * 「明示的な送信 1 回でちょうど 1 ターンが始まる」ことをチェック側で証明できる。
 *
 * 【補足】このファイルの役割: replay.test.ts / live.test.ts / cases.test.ts が使う共通基盤。
 * startAcceptanceEnv() がデーモン・ブラウザ・モデルバックエンドを一式起動し、
 * AcceptanceEnv（プロンプト送信、カード待ち、アイドル待ちなど）を返す。
 * カードのチェックロジック本体は cases.ts、ケースごとの実行は live-case.ts / replay.ts にある。
 * デーモン起動は integration-tests/cli/_daemon-harness.ts の spawnDaemon()、
 * フェイクモデルは integration-tests/fake-openai-server.ts の startFakeOpenAIServer() を使う。
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import {
  BUNDLED_GENERATED_UI_SERVER,
  BUNDLED_GENERATED_UI_TOOL,
} from '@qwen-code/qwen-code-core/config/generated-ui.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Frame,
  type Locator,
  type Page,
} from 'playwright';
import {
  startFakeOpenAIServer,
  type FakeOpenAIResponse,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import {
  DEFAULT_CLI_BIN,
  spawnDaemon,
  type SpawnedDaemon,
} from '../cli/_daemon-harness.js';

export const SHOW_TOOL = `mcp__${BUNDLED_GENERATED_UI_SERVER}__${BUNDLED_GENERATED_UI_TOOL}`;
// 【補足】MCP ツールはモデルへ `mcp__<サーバー名>__<ツール名>` という名前で公開される。
// SHOW_TOOL は同梱 Generated UI サーバーの表示ツール（generated_ui_show）の公開名。
// CLASSIFIER_MARKER は権限判定用の分類器（classifier）リクエストを見分けるための文字列で、
// これを含むリクエストはメインエージェントの要求ではない「副リクエスト」として扱う。
const CLASSIFIER_MARKER = 'Pending tool call to classify';

// 【補足】OpenAI Chat Completions 形式のメッセージ 1 件（必要なフィールドだけを抜き出した型）。
export interface ChatMessage {
  role: string;
  content?: unknown;
  tool_calls?: Array<{
    id?: string;
    function?: { name?: string; arguments?: string };
  }>;
  tool_call_id?: string;
}

// 【補足】モデルバックエンドが受け取ったリクエスト 1 件の記録。チェックはこれを見て
// 「何回ターンが始まったか」「どのツールが提示されたか」などを判定する。
export interface RecordedRequest {
  messages: ChatMessage[];
  tools: string[];
  /** A main-agent request: it offers the Generated UI tool. （メインエージェントのリクエスト。Generated UI ツールを提示している。） */
  main: boolean;
  /** Serialized text of the newest user message, for content checks. （最新のユーザーメッセージを文字列化したもの。内容チェック用。） */
  lastUserText: string;
}

/** Replay handler for main-agent requests; side requests are answered here. （メインエージェント向けリクエストの replay ハンドラー。副リクエストはこのファイル側で応答する。） */
export type ReplayScript = (
  request: RecordedRequest,
) => FakeOpenAIResponse | Promise<FakeOpenAIResponse>;

// 【補足】live モードで接続する実モデルの設定（live-config.ts が環境変数から組み立てる）。
export interface LiveModel {
  label: string;
  baseUrl: string;
  apiKey: string;
  model: string;
}

export type ModelMode =
  | { kind: 'replay'; script: ReplayScript }
  | { kind: 'live'; model: LiveModel };
// 【補足】`kind` を判別子（discriminant）とする判別可能なユニオン型（discriminated union）。
// `mode.kind === 'replay'` と比較すると TypeScript が残りのフィールドの型を自動で絞り込む。
// Java なら sealed interface + record 2 種で表すような構造。

// 【補足】メッセージの content を文字列に変換する。content は文字列か、
// `{ type: 'text', text }` などのパーツ配列のどちらかなので、両方を扱う。
export function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === 'object' && 'text' in part
          ? String((part as { text: unknown }).text)
          : '',
      )
      .join('\n');
  }
  return '';
}

// 【補足】リクエストボディ（JSON）から RecordedRequest を作る。
// main の判定: Generated UI ツールを提示しており、かつ分類器リクエストではないこと。
function record(body: unknown): RecordedRequest {
  const request = (body ?? {}) as {
    messages?: ChatMessage[];
    tools?: Array<{ function?: { name?: string } }>;
  };
  const messages = request.messages ?? [];
  const tools = (request.tools ?? []).map((tool) => tool.function?.name ?? '');
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const lastUserText = messageText(lastUser?.content);
  return {
    messages,
    tools,
    main:
      tools.includes(SHOW_TOOL) && !lastUserText.includes(CLASSIFIER_MARKER),
    lastUserText,
  };
}

/** Number of completed `generated_ui_show` calls in a conversation. （会話内で完了した `generated_ui_show` 呼び出しの数。） */
export function showCalls(request: RecordedRequest): number {
  return request.messages.filter((message) =>
    (message.tool_calls ?? []).some(
      (call) => call.function?.name === SHOW_TOOL,
    ),
  ).length;
}

/** Number of real user turns (excluding tool results) in a conversation. （会話内の実際のユーザーターン数。ツール結果は含まない。） */
export function userTurns(request: RecordedRequest): number {
  return request.messages.filter((message) => message.role === 'user').length;
}

// 【補足】replay（フェイクサーバー）と live（記録用プロキシ）の共通インターフェース。
// デーモンはこの baseUrl / apiKey / model を OpenAI 互換の接続先として使う。
interface ModelBackend {
  baseUrl: string;
  apiKey: string;
  model: string;
  requests: RecordedRequest[];
  /** Model requests whose response has not finished yet. （応答がまだ終わっていないモデルリクエストの数。） */
  inFlight(): number;
  close(): Promise<void>;
}

// 【補足】replay モードのバックエンドを起動する。フェイク OpenAI サーバーに渡すハンドラーで
// リクエストを記録し、種類ごとに振り分ける:
//   1. 分類器リクエスト → 'unavailable' を返す（判定不能 → ホストはユーザーに確認する動作になる）
//   2. メイン以外の副リクエスト（タイトル生成など）→ 固定文言を返す
//   3. メインエージェントのリクエスト → テストが渡した script に応答を作らせる
// pending は script 実行中の数で、waitForIdle() の「応答中か」の判定に使われる。
async function startReplay(script: ReplayScript): Promise<ModelBackend> {
  const requests: RecordedRequest[] = [];
  let pending = 0;
  const server: FakeOpenAIServer = await startFakeOpenAIServer(
    async ({ body }) => {
      const request = record(body);
      requests.push(request);
      if (request.lastUserText.includes(CLASSIFIER_MARKER)) {
        // No classifier verdict: the host falls back to asking the user.
        // 分類器の判定を返さない: ホストはユーザーに確認する動作にフォールバックする。
        return { content: 'unavailable' };
      }
      if (!request.main) return { content: 'Generated UI acceptance' };
      pending++;
      try {
        return await script(request);
      } finally {
        pending--;
      }
    },
  );
  return {
    baseUrl: server.baseUrl,
    apiKey: 'fake-key',
    model: 'fake-model',
    requests,
    inFlight: () => pending,
    close: () => server.close(),
  };
}

// 【補足】`for await` で受信ストリーム（IncomingMessage は AsyncIterable）を読み切り、1 つの Buffer にまとめる。
async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** Forwards to a real endpoint and records each request body. （本物のエンドポイントへ転送し、各リクエストボディを記録する。） */
async function startRecordingProxy(model: LiveModel): Promise<ModelBackend> {
  const requests: RecordedRequest[] = [];
  let pending = 0;
  const upstream = model.baseUrl.replace(/\/+$/, '');
  const proxyKey = randomBytes(32).toString('hex');
  // 【補足】セキュリティ上の工夫: デーモンには実 API キーではなく実行ごとのランダムな proxyKey を渡す。
  // プロキシは proxyKey を検証してから、上流には本物の API キーを付け替えて送る。
  // これにより実キーはデーモン側（ログ・レポート等）に一切渡らない。
  const server: Server = createServer(
    async (request: IncomingMessage, response: ServerResponse) => {
      if (request.headers.authorization !== `Bearer ${proxyKey}`) {
        response.writeHead(401, { 'www-authenticate': 'Bearer' });
        response.end();
        return;
      }
      const controller = new AbortController();
      // A streamed answer counts as running until its response closes.
      // ストリーミング応答は、レスポンスが閉じるまで「実行中」として数える。
      // 【補足】クライアント側が切断（close）したら AbortController で上流の fetch も中断し、
      // 不要なモデル呼び出しを止める（harness.test.ts の上流キャンセルのテストで検証）。
      pending++;
      response.once('close', () => {
        pending--;
        controller.abort();
      });
      try {
        const body = await readBody(request);
        if (body.length) {
          try {
            requests.push(record(JSON.parse(body.toString('utf8'))));
          } catch {
            // Non-JSON bodies are forwarded unrecorded.
            // JSON でないボディは記録せずに転送する。
          }
        }
        // 【補足】hop-by-hop 系のヘッダー（host / content-length / connection）を除いて転送し、
        // authorization だけ本物の API キーに差し替える。
        const headers = new Headers();
        for (const [key, value] of Object.entries(request.headers)) {
          if (
            typeof value === 'string' &&
            !['host', 'content-length', 'connection'].includes(key)
          ) {
            headers.set(key, value);
          }
        }
        headers.set('authorization', `Bearer ${model.apiKey}`);
        const upstreamResponse = await fetch(`${upstream}${request.url}`, {
          method: request.method,
          headers,
          body: body.length ? body : undefined,
          signal: controller.signal,
        });
        // 【補足】fetch は圧縮を自動で解凍するため、content-encoding / content-length を
        // そのまま返すと実際のボディと食い違う。そこでこの 2 つは除外する。
        const responseHeaders: Record<string, string> = {};
        upstreamResponse.headers.forEach((value, key) => {
          if (!['content-encoding', 'content-length'].includes(key)) {
            responseHeaders[key] = value;
          }
        });
        response.writeHead(upstreamResponse.status, responseHeaders);
        if (upstreamResponse.body) {
          const reader = upstreamResponse.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            response.write(value);
          }
        }
        response.end();
      } catch (error) {
        // 【補足】ヘッダー送信後のエラーでは 502 を返せないので接続を破棄する。
        if (response.headersSent) {
          response.destroy();
          return;
        }
        response.writeHead(502, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: String(error) } }));
      }
    },
  );
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    apiKey: proxyKey,
    model: model.model,
    requests,
    inFlight: () => pending,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// 【補足】画面に描画された Generated UI カード 1 枚。iframe が二重になっており、
// 外側の app フレーム（ホスト提供の枠）の中に、モデル生成ドキュメントの view フレームがある。
export interface Card {
  /** The generated document frame. （生成されたドキュメントのフレーム。） */
  view: Frame;
  /** The fixed App frame around it (title, summary, host actions). （その外側にある固定の App フレーム。タイトル・要約・ホスト側の操作を持つ。） */
  app: Frame;
}

// 【補足】startAcceptanceEnv() が返す、1 回のテスト実行環境の操作ハンドル。
// ケース実装（cases.ts）はこれを通じてプロンプト送信・カード取得・アイドル待ちを行う。
export interface AcceptanceEnv {
  root: string;
  workspaces: string[];
  daemon: SpawnedDaemon;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  requests: RecordedRequest[];
  /** How long a card, a turn or a reply may take in this mode. （このモードでカード・ターン・返答にかけてよい時間。） */
  cardTimeoutMs: number;
  /** Main-agent requests recorded so far. （これまでに記録されたメインエージェントのリクエスト。） */
  mainRequests(): RecordedRequest[];
  /** Opens a fresh session in a workspace and sends a prompt. （ワークスペースで新しいセッションを開き、プロンプトを送る。） */
  startSession(prompt: string, workspace?: string): Promise<void>;
  /** Sends a follow-up prompt in the current session. （現在のセッションで続きのプロンプトを送る。） */
  send(prompt: string): Promise<void>;
  /** Milliseconds from the first prompt to the first rendered card. （最初のプロンプトから最初のカード描画までのミリ秒。） */
  firstCardMs?: number;
  /** Assistant reply texts (no thoughts) of the newest session, from its log. （最新セッションのログから取り出したアシスタント返答テキスト。思考（thought）は除く。） */
  assistantTexts(): Promise<string[]>;
  /** Waits for the nth card (0-based, creation order) to render. （n 番目（0 始まり、作成順）のカードが描画されるまで待つ。） */
  waitForCard(index: number, timeoutMs?: number): Promise<Card>;
  /**
   * Waits until a turn started after the latest prompt and then stayed idle
   * for `quietMs`: no response in flight, no new request, no running composer.
   *
   * 日本語
   * 最新のプロンプトの後にターンが始まり、その後 `quietMs` の間アイドルが続くまで待つ:
   * 処理中の応答がなく、新しいリクエストもなく、コンポーザーが実行中表示でもない状態。
   */
  waitForIdle(quietMs?: number, timeoutMs?: number): Promise<void>;
  /** Browser console output from the page and its frames. （ページとそのフレームのブラウザーコンソール出力。） */
  logs: string[];
  /** Saves a full-page screenshot under the run's root, for diagnosis. （診断用に、実行ルート配下へページ全体のスクリーンショットを保存する。） */
  screenshot(name: string): Promise<string>;
  close(): Promise<void>;
}

/** The only operator variables the daemon inherits. （デーモンが操作者のシェルから引き継ぐ唯一の環境変数。） */
export const INHERITED_ENV = ['PATH', 'TMPDIR', 'LANG', 'LC_ALL'] as const;
/** Labels the composer's submit button shows while a turn runs (English UI). （ターン実行中にコンポーザーの送信ボタンが表示するラベル（英語 UI）。） */
const RUNNING_LABELS = ['esc to cancel', 'Press Esc again to stop'];

// 【補足】受け入れテスト環境を一式起動する。手順:
//   1. 一時ディレクトリに HOME とワークスペース（ws-1, ws-2, ...）を作る
//   2. settings.json を書く: 認証は openai、自動更新・テレメトリ等は無効、
//      権限は Generated UI ツールとそのスキルだけ allow し、Skill 以外の組み込みツールはすべて deny、
//      MCP は同梱 Generated UI サーバーのみ許可、プロジェクト/ユーザー/拡張のスキルは無効化
//   3. trustedFolders.json でワークスペースを信頼済みにする
//   4. モデルバックエンド（replay または live プロキシ）を起動
//   5. 空の環境変数でデーモンを起動し、Chromium で Web Shell を開く
// 途中で失敗したら close() で起動済みのものを片付けてから例外を投げ直す。
export async function startAcceptanceEnv(options: {
  mode: ModelMode;
  workspaces?: number;
  /** How long a card may take to appear; real models can take minutes. （カードが現れるまでの許容時間。実モデルでは数分かかることもある。） */
  cardTimeoutMs?: number;
}): Promise<AcceptanceEnv> {
  const cardTimeoutMs = options.cardTimeoutMs ?? 180_000;
  let sessionStartedAt = 0;
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(tmpdir(), 'generated-ui-acceptance-')),
  );
  const home = path.join(root, 'home');
  const workspaces = Array.from({ length: options.workspaces ?? 1 }, (_, i) =>
    path.join(root, `ws-${i + 1}`),
  );
  await Promise.all([home, ...workspaces].map((d) => fs.mkdir(d)));
  await fs.writeFile(
    path.join(home, 'settings.json'),
    JSON.stringify({
      security: {
        auth: { selectedType: 'openai' },
        folderTrust: { enabled: true },
      },
      general: { enableAutoUpdate: false },
      privacy: { usageStatisticsEnabled: false },
      telemetry: { enabled: false },
      model: { skipNextSpeakerCheck: true },
      ui: { enableFollowupSuggestions: false },
      memory: { enableManagedAutoMemory: false, enableManagedAutoDream: false },
      tools: { approvalMode: 'default' },
      permissions: {
        allow: [SHOW_TOOL, `Skill(${BUNDLED_GENERATED_UI_SERVER})`],
        deny: Object.values(ToolNames).filter(
          (name) => name !== ToolNames.SKILL,
        ),
      },
      mcp: { allowed: [BUNDLED_GENERATED_UI_SERVER] },
      skills: { disabledLevels: ['project', 'user', 'extension'] },
    }),
  );
  await fs.writeFile(
    path.join(home, 'trustedFolders.json'),
    JSON.stringify(
      Object.fromEntries(workspaces.map((ws) => [ws, 'TRUST_FOLDER'])),
    ),
  );
  await fs.writeFile(path.join(root, 'system.json'), '{}');

  const backend =
    options.mode.kind === 'replay'
      ? await startReplay(options.mode.script)
      : await startRecordingProxy(options.mode.model);

  let daemon: SpawnedDaemon;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  const logs: string[] = [];
  const close = async () => {
    await browser?.close().catch(() => {});
    await daemon?.dispose().catch(() => {});
    await backend.close().catch(() => {});
  };
  // Start the daemon from a blank environment, as the sibling Web Shell
  // runtime specs do: the operator's shell must not change the measured
  // product (for example an agent-loop flag), nor hand it credentials.
  //
  // 日本語
  // 兄弟の Web Shell ランタイム仕様と同じく、デーモンは空の環境から起動する:
  // 操作者のシェルが計測対象の製品（例えばエージェントループのフラグ）を変えたり、
  // 認証情報を渡したりしてはならない。
  // 【補足】spawnDaemon は process.env と env をマージする想定のため、既存キーをすべて
  // 空文字で上書きして「空の環境」を作り、INHERITED_ENV のキーだけ元の値を戻している。
  const daemonEnv: Record<string, string> = Object.fromEntries(
    Object.keys(process.env).map((key) => [key, '']),
  );
  for (const key of INHERITED_ENV) {
    if (process.env[key]) daemonEnv[key] = process.env[key]!;
  }
  try {
    daemon = await spawnDaemon({
      cliBin: process.env['TEST_CLI_PATH'] ?? DEFAULT_CLI_BIN,
      workspaceCwd: workspaces[0],
      extraArgs: workspaces.slice(1).flatMap((ws) => ['--workspace', ws]),
      bootTimeoutMs: 60_000,
      env: {
        ...daemonEnv,
        HOME: home,
        USERPROFILE: home,
        QWEN_HOME: home,
        QWEN_RUNTIME_DIR: path.join(root, 'runtime'),
        QWEN_CLI_ENTRY: process.env['TEST_CLI_PATH'] ?? DEFAULT_CLI_BIN,
        QWEN_SANDBOX: 'false',
        QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(root, 'system.json'),
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: path.join(root, 'system.json'),
        QWEN_CODE_TRUSTED_FOLDERS_PATH: path.join(home, 'trustedFolders.json'),
        QWEN_CODE_DISABLE_CRON: '1',
        // 【補足】MCP の検出を最初のプロンプト前に完了させ、最初のリクエストから
        // Generated UI ツールが提示されるようにする（起動時の競合を避ける。README 参照）。
        QWEN_CODE_LEGACY_MCP_BLOCKING: '1',
        OPENAI_API_KEY: backend.apiKey,
        OPENAI_BASE_URL: backend.baseUrl,
        OPENAI_MODEL: backend.model,
        QWEN_MODEL: backend.model,
        // 【補足】ループバックのモデルバックエンドへの通信がプロキシ経由にならないようにする。
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
        HTTP_PROXY: '',
        HTTPS_PROXY: '',
        http_proxy: '',
        https_proxy: '',
      },
    });

    browser = await chromium.launch({ headless: true });
    context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      acceptDownloads: true,
    });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: daemon.base,
    });
    page = await context.newPage();
    page.on('console', (message) =>
      logs.push(`${message.type()}: ${message.text().slice(0, 300)}`),
    );
    page.on('pageerror', (error) => logs.push(`pageerror: ${error.message}`));
    // 【補足】UI を英語に固定（RUNNING_LABELS が英語ラベル前提のため）し、
    // URL フラグメント（#token=...）でデーモンの認証トークンを Web Shell に渡す。
    await page.goto(`${daemon.base}/?language=en#token=${daemon.token}`);
  } catch (error) {
    await close();
    throw error;
  }

  const composer = () =>
    page.locator('[data-web-shell-composer-editor] .cm-content');

  // Requests recorded before the latest prompt; `waitForIdle` needs a turn
  // that started after it.
  // 最新プロンプトより前に記録されたリクエスト数。`waitForIdle` は、それ以降に始まったターンを必要とする。
  let promptMark = 0;
  async function submit(prompt: string): Promise<void> {
    promptMark = backend.requests.length;
    await composer().waitFor({ timeout: 60_000 });
    await composer().click();
    await page.keyboard.insertText(prompt);
    await page.locator('[data-web-shell-composer-submit]').click();
  }

  const env: AcceptanceEnv = {
    root,
    workspaces,
    cardTimeoutMs,
    daemon,
    browser,
    context,
    page,
    requests: backend.requests,
    logs,
    mainRequests: () => backend.requests.filter((r) => r.main),
    async startSession(prompt, workspace = workspaces[0]) {
      sessionStartedAt = Date.now();
      await page.goto(`${daemon.base}/?language=en#token=${daemon.token}`);
      if (workspaces.length > 1) {
        // Select the workspace in the sidebar, then start a new session there.
        // サイドバーでワークスペースを選び、そこで新しいセッションを開始する。
        await page
          .getByText(path.basename(workspace), { exact: true })
          .first()
          .click();
        await page
          .getByRole('button', { name: /new session/i })
          .first()
          .click();
      }
      await submit(prompt);
    },
    send: submit,
    async waitForCard(index, timeoutMs = cardTimeoutMs) {
      const card = await waitForCardOn(page, index, timeoutMs);
      if (index === 0 && env.firstCardMs === undefined) {
        env.firstCardMs = Date.now() - sessionStartedAt;
      }
      return card;
    },
    // 【補足】500ms ごとにポーリングし、次の条件で判定する:
    //   - busy: 応答中のモデルリクエストがある、またはコンポーザーに停止ボタン/実行中ラベルが出ている
    //   - started: プロンプト後に一度でも busy になったか、新しいリクエストが届いた
    //   - busy でもリクエスト数の変化もない状態が quietMs 続き、かつ started なら「アイドル」
    // `||=` は「左辺が falsy のときだけ右辺を代入する」論理代入演算子。
    async waitForIdle(quietMs = 3_000, timeoutMs = cardTimeoutMs) {
      const deadline = Date.now() + timeoutMs;
      let count = backend.requests.length;
      let since = Date.now();
      let started = false;
      while (Date.now() < deadline) {
        await page.waitForTimeout(500);
        const busy =
          backend.inFlight() > 0 ||
          (await page
            .locator(
              [
                '[data-web-shell-composer-stop]',
                ...RUNNING_LABELS.map(
                  (label) =>
                    `[data-web-shell-composer-submit][aria-label="${label}"]`,
                ),
              ].join(', '),
            )
            .first()
            .isVisible()
            .catch(() => false));
        // Silence before the prompt's first request is not idleness.
        // プロンプトに対する最初のリクエストが来る前の静けさはアイドルとはみなさない。
        started ||= busy || backend.requests.length > promptMark;
        if (busy || backend.requests.length !== count) {
          count = backend.requests.length;
          since = Date.now();
        } else if (started && Date.now() - since >= quietMs) {
          return;
        }
      }
      throw new Error(
        started
          ? 'the session did not become idle'
          : 'no model request followed the prompt',
      );
    },
    // 【補足】デーモンが runtime/projects/<project>/chats/<uuid>.jsonl に書くチャットログのうち、
    // 更新時刻が最も新しいファイルを読み、type === 'assistant' の行から思考以外のテキストを集める。
    async assistantTexts() {
      const projects = path.join(root, 'runtime', 'projects');
      const files: Array<{ file: string; mtime: number }> = [];
      for (const project of await fs.readdir(projects).catch(() => [])) {
        const chats = path.join(projects, project, 'chats');
        for (const name of await fs.readdir(chats).catch(() => [])) {
          if (!/^[0-9a-f-]+\.jsonl$/.test(name)) continue;
          const file = path.join(chats, name);
          files.push({ file, mtime: (await fs.stat(file)).mtimeMs });
        }
      }
      const newest = files.sort((a, b) => b.mtime - a.mtime)[0];
      if (!newest) return [];
      const texts: string[] = [];
      for (const line of (await fs.readFile(newest.file, 'utf8')).split('\n')) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line) as {
            type?: string;
            message?: { parts?: Array<{ text?: string; thought?: boolean }> };
          };
          if (entry.type !== 'assistant') continue;
          const text = (entry.message?.parts ?? [])
            .filter((part) => part.text && !part.thought)
            .map((part) => part.text)
            .join('');
          if (text.trim()) texts.push(text);
        } catch {
          // Ignore partial lines.
          // 書きかけの行は無視する。
        }
      }
      return texts;
    },
    async screenshot(name) {
      const file = path.join(root, `${name}.png`);
      await page.screenshot({ path: file, fullPage: true }).catch(() => {});
      return file;
    },
    close,
  };
  return env;
}

/** Waits for the nth card (creation order) on a page to render content. （ページ上の n 番目（作成順）のカードが内容を描画するまで待つ。） */
export async function waitForCardOn(
  page: Page,
  index: number,
  timeoutMs = 180_000,
): Promise<Card> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // 【補足】生成ドキュメントの iframe は name="view" を持つ。その親フレームがホストの App フレーム。
    const view = page.frames().filter((frame) => frame.name() === 'view')[
      index
    ];
    if (view && !view.isDetached()) {
      const ready = await view
        .locator('body *:visible')
        .first()
        .isVisible()
        .catch(() => false);
      const app = view.parentFrame();
      if (ready && app) {
        // Let the initial round finish before callers read the view.
        // 呼び出し側が view を読む前に、初回の描画ラウンドを終わらせる。
        await page.waitForTimeout(500);
        if (!view.isDetached()) return { view, app };
      }
    }
    await page.waitForTimeout(500);
  }
  throw new Error(`card ${index} did not render within ${timeoutMs} ms`);
}

/**
 * Observe the host's save bar before making a change and require a fresh,
 * visible outcome for a receipt. A pending write can delay the next change
 * even when the bar is hidden.
 *
 * 日本語
 * 変更を加える前にホストの保存バーを監視し始め、受領の証として「新しく、目に見える」結果を要求する。
 * 保留中の書き込みは、バーが非表示でも次の変更を遅らせることがある。
 *
 * 【補足】仕組み:
 *   1. ブラウザー側で MutationObserver を仕掛け、`data-generated-ui-save` 属性
 *      （'saving' / 'saved' / 失敗状態など）の変化を追跡する
 *   2. 直前の保存が 'saving' のまま終わらなければ 'saving' を返す
 *   3. 変化フラグをリセットしてから change() を実行し、'saving' 以外の新しい結果を待つ
 *   4. 変化が観測できなければ、表示中の状態（持続している失敗など）をフォールバックとして返す
 * 戻り値は 'saved' 等の状態文字列、結果が得られなければ undefined。
 * evaluateHandle で作ったオブジェクトはブラウザー内に残るので、finally で必ず disconnect / dispose する。
 */
export async function saveOutcome(
  card: Card,
  change: () => Promise<void>,
  timeoutMs = 10_000,
): Promise<string | undefined> {
  // 【補足】view フレームから親をたどり、トップページ直下の iframe（App のフレーム）まで上がる。
  let frame = card.view;
  const top = frame.page().mainFrame();
  while (frame.parentFrame() && frame.parentFrame() !== top) {
    frame = frame.parentFrame()!;
  }
  const element = await frame.frameElement();
  const observation = await element.evaluateHandle((iframe) => {
    const host = (iframe as Element).closest('[data-testid="mcp-app"]');
    const attribute = 'data-generated-ui-save';
    const marker = () => host?.querySelector(`[${attribute}]`);
    let previous = marker();
    let current = previous?.getAttribute(attribute) ?? undefined;
    const visibleStatus = () =>
      previous?.checkVisibility({
        opacityProperty: true,
        visibilityProperty: true,
      })
        ? current
        : undefined;
    let changed = false;
    const observer = new MutationObserver((records) => {
      const next = marker();
      const value = next?.getAttribute(attribute) ?? undefined;
      changed ||=
        next !== previous ||
        value !== current ||
        records.some(
          (record) =>
            record.type === 'attributes' &&
            record.target === next &&
            record.oldValue !== value,
        );
      previous = next;
      current = value;
    });
    if (host) {
      observer.observe(host, {
        subtree: true,
        childList: true,
        attributeFilter: [attribute],
        attributeOldValue: true,
      });
    }
    return {
      status: () => current,
      reset: () => {
        changed = false;
      },
      outcome: () => (changed ? visibleStatus() : undefined),
      fallback: () => (current === 'saving' ? current : visibleStatus()),
      disconnect: () => observer.disconnect(),
    };
  });
  try {
    const previous = await settle(
      () => observation.evaluate((tracker) => tracker.status()),
      (status) => status !== 'saving',
      timeoutMs,
    );
    if (previous === 'saving') return 'saving';
    await observation.evaluate((tracker) => tracker.reset());
    await change();
    const outcome = await settle(
      () => observation.evaluate((tracker) => tracker.outcome()),
      (status) => status !== undefined && status !== 'saving',
      timeoutMs,
    );
    // A persistent failure can stay visible across edits without a mutation.
    // 持続的な失敗は、DOM の変化を伴わずに編集をまたいで表示され続けることがある。
    const status =
      outcome ?? (await observation.evaluate((tracker) => tracker.fallback()));
    return status === 'saved' ? outcome : status;
  } finally {
    await observation.evaluate((tracker) => tracker.disconnect());
    await observation.dispose();
    await element.dispose();
  }
}

/** Sets a control's value in the generated view and lets the round settle. （生成ビュー内のコントロールに値を設定し、処理ラウンドが落ち着くのを待つ。） */
export async function setValue(
  view: Frame,
  id: string,
  value: string,
): Promise<void> {
  const control = view.locator(`#${id}`);
  const tag = await control.evaluate((element) =>
    element.tagName.toLowerCase(),
  );
  if (tag === 'select') await control.selectOption(value);
  else await control.fill(value);
  await view.page().waitForTimeout(300);
}

// 【補足】view 内の要素（id 指定）のテキストを取得する。見つからなければ空文字を返す。
export async function text(view: Frame, id: string): Promise<string> {
  return (
    (await view
      .locator(`#${id}`)
      .first()
      .textContent({ timeout: 2_000 })
      .catch(() => null)) ?? ''
  ).trim();
}

/**
 * How long a click target must keep its position before the harness clicks.
 * A card moves for a second or two after it changes: it grows, the transcript
 * stays pinned to the bottom, and the composer updates once the view's values
 * reach the model context about 800 ms after an edit. A click during that
 * motion lands where the target was and is lost.
 *
 * 日本語
 * クリック対象が位置を保つべき時間。カードは変化後 1〜2 秒動く: カードが大きくなり、
 * トランスクリプトは最下部に固定されたままで、編集から約 800ms 後にビューの値がモデルの
 * コンテキストに届くとコンポーザーも更新される。その動きの最中のクリックは、対象が「あった」場所に
 * 着地して失われる。
 */
const STILL_MS = 1_200;

/** Waits for `target` to stop moving before arming a click's side effects. （クリックの副作用を発生させる前に、`target` が動かなくなるまで待つ。） */
export async function waitForStill(
  target: Locator,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last: string | undefined;
  let since = Date.now();
  while (Date.now() < deadline) {
    // 【補足】バウンディングボックスを JSON 文字列化して比較し、STILL_MS の間同じなら静止とみなす。
    const box = await target.boundingBox({ timeout: 1_000 }).catch(() => null);
    const position = box && JSON.stringify(box);
    if (position !== last) {
      last = position ?? undefined;
      since = Date.now();
    } else if (position && Date.now() - since >= STILL_MS) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`control did not stop moving within ${timeoutMs} ms`);
}

/** Clicks `target` once it has stopped moving, as a person would. （人がするように、`target` が止まってからクリックする。） */
export async function clickWhenStill(
  target: Locator,
  timeoutMs?: number,
): Promise<void> {
  await waitForStill(target, timeoutMs);
  await target.click();
}

/** Polls until `read` returns a value accepted by `done`, or the timeout. （`read` の値が `done` で受理されるか、タイムアウトするまでポーリングする。） */
// 【補足】ジェネリクス `<T>` で読み取る値の型を呼び出し側から推論させる。タイムアウト時は例外を投げず、
// 最後に読んだ値をそのまま返す点に注意（判定は呼び出し側が行う）。
export async function settle<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    value = await read();
  }
  return value;
}
