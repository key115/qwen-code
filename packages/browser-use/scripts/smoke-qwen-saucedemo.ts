#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChromeExtensionTransport } from '../src/bridge/index.js';
import { PlaywrightRuntime } from '../src/playwright/playwright-runtime.js';
import { withManagedChrome } from './managed-chrome.js';
import {
  collectAssistantReport,
  collectSuccessfulNodeReplCalls,
  isRecord,
  moduleDirectoryRegistrationRequested,
  type NodeReplCall,
} from './smoke-transcript.js';

// 【補足】このファイルの役割: 本物の LLM（DashScope の OpenAI 互換 API）を使い、ビルド済み `qwen` CLI
// （dist/cli.js）に SauceDemo（公開デモ EC サイト）での購入フローを Browser Use で実行させる
// エンドツーエンドのスモークテスト。package.json の "smoke:qwen-saucedemo" から実行される。
// 全体の流れ:
//   1. 必要な環境変数（API キー・ベース URL・モデル名）と、各ビルド成果物の存在を確認
//   2. withManagedChrome() で使い捨て Chrome を起動し、隔離した QWEN_HOME に settings.json を作成
//      （node-repl MCP サーバーを登録）
//   3. `qwen --prompt ...` を YOLO 承認モード・各種上限付きで子プロセス実行し、JSON イベント列を取得
//   4. トランスクリプト（smoke-transcript.ts で解析）と、実ブラウザーの完了ページの両方で合否を判定
//   5. API キーが出力・設定・プロバイダーログに漏れていないことを確認し、結果を
//      .qwen/e2e-tests/browser-use/<runId>/ に保存
//
// 【補足】PROMPT はモデルへの指示（中国語）。要旨: 事前読み込み済みの cua と Node REPL の js ツールを使い、
// 最初の js 呼び出しでは `var browser = await cua.getBrowser();` だけを実行してドキュメントを読むこと。
// standard_user / secret_sauce でログインし、最安値の 3 商品をカートに入れて決済を完了し、
// 税込合計を報告すること。入力は locator.type、価格は locator.allTextContents で読み、カート移動後は
// tab.url() で cart.html を確認、最後に完了ページを deliverable として browser.tabs.finalize すること。
// 後段の判定ロジック（pricesFromCall など）はこの指示どおりの手順を前提にしている。
const PROMPT = [
  '这是 Qwen Browser Use 的隔离 SauceDemo 冒烟测试。',
  '使用预加载的 cua 和 Node REPL 的 js 工具。',
  '首次 js 调用只执行 var browser = await cua.getBrowser();，阅读返回文档后再继续；不要手动导入 SDK 或注册模块目录。',
  '用 standard_user / secret_sauce 登录 https://www.saucedemo.com/，',
  '动态识别价格最低的三件商品并加入购物车，完成整个结账流程，',
  '提交后验证完成页，最后告诉我含税总价。',
  '所有表单输入必须使用 locator.type，不要使用 locator.fill。',
  '在商品页和购物车分别用 locator.allTextContents 读取价格；导航到购物车后必须先调用 tab.url() 确认 cart.html，再读取购物车价格。',
  '在结账概览用 locator.innerText 读取 Total；每次导航后调用 tab.url()，完成页使用 domSnapshot() 验证。',
  '先观察再行动；browser.tabs.new() 已自动 grant，不要使用其他浏览器、shell 或网络工具。',
  '完成验证后，把完成页作为 deliverable 调用 browser.tabs.finalize；finalize 必须是最后一个浏览器操作。',
].join('');
// 【補足】子プロセス出力の上限（16 MiB）。超えたら kill してテストを失敗させる（暴走対策）。
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
}

const apiKey = process.env['DASHSCOPE_API_KEY'];
assert(apiKey, 'DASHSCOPE_API_KEY is required');
const baseUrl = process.env['DASHSCOPE_BASE_URL'];
assert(baseUrl, 'DASHSCOPE_BASE_URL is required');
const model = process.env['QWEN_BROWSER_USE_MODEL'];
assert(model, 'QWEN_BROWSER_USE_MODEL is required');
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const repositoryRoot = resolve(packageRoot, '../..');
const qwenEntry = join(repositoryRoot, 'dist/cli.js');
const nodeReplEntry = join(repositoryRoot, 'packages/node-repl/dist/index.js');
// Resolve import-only exports from the MCP host, independent of the smoke cwd.
// import 専用の exports を、スモークの作業ディレクトリに依存せず MCP ホスト（node-repl）の位置から解決する。
// 【補足】`@qwen-code/cua-sdk/runtime` は exports に "import" 条件しか無く require では解決できないため、
// node-repl パッケージのディレクトリで別 Node プロセスを起動し import.meta.resolve() で実パスを得る。
// そこから実際に読み込まれる browser-use / playwright-core の位置を辿り、ビルド済みか確認する。
const cuaResolution = spawnSync(
  process.execPath,
  [
    '--input-type=module',
    '--eval',
    "process.stdout.write(import.meta.resolve('@qwen-code/cua-sdk/runtime'))",
  ],
  { cwd: dirname(nodeReplEntry), encoding: 'utf8', timeout: 10_000 },
);
assert(
  cuaResolution.status === 0,
  'Could not resolve CUA runtime: ' +
    (cuaResolution.error?.message ?? cuaResolution.stderr),
);
const cuaRuntimeEntry = fileURLToPath(cuaResolution.stdout);
const browserManifest = createRequire(cuaRuntimeEntry).resolve(
  '@qwen-code/browser-use/package.json',
);
const browserPackageRoot = dirname(browserManifest);
await Promise.all(
  [
    qwenEntry,
    nodeReplEntry,
    cuaRuntimeEntry,
    join(browserPackageRoot, 'dist/index.js'),
    join(browserPackageRoot, 'dist/native-host.js'),
    createRequire(browserManifest).resolve('playwright-core/package.json'),
  ].map((path) => access(path)),
);

await withManagedChrome('sauce', async (chrome) => {
  const runId = new Date()
    .toISOString()
    .replaceAll(':', '')
    .replaceAll('.', '');
  const runRoot = join(repositoryRoot, '.qwen/e2e-tests/browser-use', runId);
  const providerLogs = join(runRoot, 'provider-logs');
  const temporaryRoot = await mkdtemp(join(tmpdir(), 'qwen-browser-use-'));
  try {
    const qwenHome = join(temporaryRoot, 'qwen-home');
    const workspace = join(temporaryRoot, 'workspace');
    await mkdir(qwenHome, { recursive: true, mode: 0o700 });
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    await mkdir(providerLogs, { recursive: true, mode: 0o700 });

    // 【補足】隔離した QWEN_HOME に置く設定。API キー本体は書かず、envKey で環境変数名だけを
    // 指定する（直後に settings にキーが含まれていないことを assert している）。
    // node-repl を MCP サーバーとして登録し、trust: true で確認ダイアログを省く。
    const settings = {
      general: { chatRecording: false },
      telemetry: { enabled: false },
      security: { auth: { selectedType: 'openai' } },
      model: { name: model },
      modelProviders: {
        openai: [
          {
            id: model,
            name: `[Dashscope] ${model}`,
            baseUrl,
            envKey: 'DASHSCOPE_API_KEY',
            generationConfig: {
              modalities: { image: true },
              extra_body: { enable_thinking: true },
            },
          },
        ],
      },
      mcpServers: {
        'node-repl': {
          command: process.execPath,
          args: [nodeReplEntry],
          trust: true,
        },
      },
    };
    const settingsText = JSON.stringify(settings, null, 2) + '\n';
    assert(!settingsText.includes(apiKey), 'API key entered settings');
    await writeFile(join(qwenHome, 'settings.json'), settingsText, {
      mode: 0o600,
    });
    await writeFile(
      join(runRoot, 'manifest.json'),
      JSON.stringify(
        {
          runId,
          model,
          prompt: PROMPT,
          chromeVersion: chrome.chromeVersion,
          managedChrome: true,
          isolatedQwenHome: true,
        },
        null,
        2,
      ) + '\n',
      { mode: 0o600 },
    );

    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      QWEN_HOME: qwenHome,
      QWEN_BROWSER_USE_SOCKET_PATH: chrome.socketPath,
    };
    // 【補足】CLI を非対話モードで実行。--approval-mode yolo でツール実行の承認を自動化し、
    // 実行時間（10 分）・ツール呼び出し回数・ターン数に上限を設けて暴走を防ぐ。
    // --core-tools tool_search で組み込みツールを遅延ツール検索だけに絞り、
    // --openai-logging で API 通信ログを providerLogs に残す（後で秘密情報の漏えいを検査）。
    const qwen = await runCommand(
      process.execPath,
      [
        qwenEntry,
        '--auth-type',
        'openai',
        '--model',
        model,
        '--allowed-mcp-server-names',
        'node-repl',
        '--core-tools',
        'tool_search',
        '--approval-mode',
        'yolo',
        '--max-wall-time',
        '10m',
        '--max-tool-calls',
        '60',
        '--max-session-turns',
        '100',
        '--chat-recording=false',
        '--telemetry=false',
        '--openai-logging',
        '--openai-logging-dir',
        providerLogs,
        '--output-format',
        'json',
        '--prompt',
        PROMPT,
      ],
      workspace,
      environment,
      660_000,
    );
    assertNoSecret(apiKey, qwen.stdout, qwen.stderr);
    await writeFile(join(runRoot, 'qwen-transcript.json'), qwen.stdout, {
      mode: 0o600,
    });
    await writeFile(join(runRoot, 'qwen-stderr.txt'), qwen.stderr, {
      mode: 0o600,
    });
    assertSuccess(qwen, 'Qwen SauceDemo smoke');

    const events = JSON.parse(qwen.stdout.trim()) as unknown;
    assert(Array.isArray(events), 'Qwen JSON output was not an event array');
    const result = events.find(
      (event) => isRecord(event) && event['type'] === 'result',
    );
    assert(
      isRecord(result) &&
        result['subtype'] === 'success' &&
        result['is_error'] === false,
      'Qwen did not finish successfully',
    );
    const finalAnswer = collectAssistantReport(events);
    const calls = collectSuccessfulNodeReplCalls(events);
    // Inventory and cart both render prices under `.inventory_item_price`;
    // the model may or may not scope the selector to the row, so match the
    // price class and tell the pages apart by the tab.url() confirmation of
    // cart.html the prompt requires before the cart read.
    //
    // 日本語
    // 商品一覧ページとカートページはどちらも価格を `.inventory_item_price` で描画する。
    // モデルがセレクターを行単位に絞るかどうかは分からないので、価格クラスで照合し、
    // どちらのページかはプロンプトがカート読み取り前に要求している「tab.url() による
    // cart.html の確認」で区別する。
    const inventoryPrices = pricesFromCall(
      calls,
      '.inventory_item_price',
      6,
      'inventory',
    );
    const cartPrices = pricesFromCall(
      calls,
      '.inventory_item_price',
      3,
      'cart',
    );
    const lowestThreePrices = inventoryPrices
      ? [...inventoryPrices].sort((left, right) => left - right).slice(0, 3)
      : [];
    const cartMatchesLowestThree =
      cartPrices !== null &&
      JSON.stringify([...cartPrices].sort((left, right) => left - right)) ===
        JSON.stringify(lowestThreePrices);
    const completion = await verifySauceCompletion(chrome.socketPath);
    const joinedOutput = calls.map((call) => call.output).join('\n');
    // 【補足】合否判定の項目。すべて true で合格:
    //   - 既存の node-repl を使った / 事前読み込みのブラウザーを使った / モジュールディレクトリ未登録
    //   - 実ブラウザーで完了ページに到達している
    //   - カートの 3 商品が一覧の最安 3 件と一致
    //   - 合計 $36.69 がツール出力と最終回答の両方に現れる
    const checks = {
      existingNodeReplUsed: calls.length > 0,
      preloadedBrowserUsed: preloadedBrowserUsed(calls),
      noModuleDirectoryRegistered:
        !moduleDirectoryRegistrationRequested(events),
      checkoutCompletionObserved:
        completion.url === 'https://www.saucedemo.com/checkout-complete.html' &&
        completion.snapshot.includes('Thank you for your order!'),
      cartMatchesLowestThree,
      reportedTotalIsExpected:
        joinedOutput.includes('Total: $36.69') &&
        finalAnswer.includes('$36.69'),
    };
    assert(
      Object.values(checks).every(Boolean),
      'SauceDemo checks failed: ' + JSON.stringify(checks),
    );

    const logFiles = await listFiles(providerLogs);
    for (const file of logFiles) {
      const bytes = await readFile(file);
      assert(
        !bytes.includes(Buffer.from(apiKey)),
        'API key entered provider log',
      );
      await chmod(file, 0o600);
    }
    const summary = {
      ok: true,
      runId,
      runDirectory: runRoot,
      model,
      durationMs: qwen.durationMs,
      chromeVersion: chrome.chromeVersion,
      checks,
      reportedTotal: '$36.69',
      lastObservedUrl: completion.url,
      finalAnswer,
    };
    await writeFile(
      join(runRoot, 'result.json'),
      JSON.stringify(summary, null, 2) + '\n',
      { mode: 0o600 },
    );
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

// 【補足】子プロセスを起動し、標準出力・標準エラーを文字列として集める Promise ラッパー。
// 出力上限超過またはタイムアウト時は SIGTERM（5 秒後に SIGKILL）で止めて reject する。
// `.unref()` はそのタイマーだけではイベントループを生かし続けないようにする指定。
async function runCommand(
  program: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<CommandResult> {
  return await new Promise((resolvePromise, rejectPromise) => {
    const startedAt = Date.now();
    const child = spawn(program, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let timedOut = false;
    const append = (current: string, chunk: Buffer): string => {
      bytes += chunk.byteLength;
      if (bytes > MAX_OUTPUT_BYTES) child.kill('SIGTERM');
      return current + chunk.toString('utf8');
    };
    child.stdout.on('data', (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
    }, timeoutMs);
    child.once('error', rejectPromise);
    child.once('close', (exitCode, signal) => {
      clearTimeout(timer);
      if (bytes > MAX_OUTPUT_BYTES) {
        rejectPromise(new Error('Qwen output exceeded the limit'));
      } else if (timedOut) {
        rejectPromise(new Error('Qwen command timed out'));
      } else {
        resolvePromise({
          stdout,
          stderr,
          exitCode,
          signal,
          durationMs: Date.now() - startedAt,
        });
      }
    });
  });
}

function assertSuccess(result: CommandResult, label: string): void {
  assert(
    result.exitCode === 0,
    label +
      ' failed with code ' +
      String(result.exitCode) +
      ': ' +
      result.stderr.slice(-4_000),
  );
}

async function listFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const candidate = join(root, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(candidate)));
    else if (entry.isFile()) files.push(candidate);
  }
  return files;
}

function assertNoSecret(secret: string, ...values: string[]): void {
  assert(
    values.every((value) => !value.includes(secret)),
    'DASHSCOPE_API_KEY appeared in process output',
  );
}

// The first successful cell must acquire the preloaded browser and receive
// its documentation. A manual import fallback does not exercise that entry.
//
// 日本語
// 最初に成功したセルは、事前読み込みされたブラウザーを取得してそのドキュメントを受け取って
// いなければならない。手動 import によるフォールバックでは、その入口が検証されない。
// 【補足】判定: 最初のコードが `var|let|const x = await cua.getBrowser()` だけであり、出力に
// '# Qwen Browser Use'（SDK のドキュメント見出し）が含まれ、どの呼び出しも動的 import をしていないこと。
function preloadedBrowserUsed(calls: NodeReplCall[]): boolean {
  const first = calls[0];
  return (
    first !== undefined &&
    /^\s*(?:var|let|const)\s+\w+\s*=\s*await\s+cua\.getBrowser\(\)\s*;?\s*$/.test(
      first.code,
    ) &&
    first.output.includes('# Qwen Browser Use') &&
    calls.every((call) => !/\bimport\s*\(/.test(call.code))
  );
}

// The prompt makes the model confirm cart.html with a separate tab.url() call
// before reading cart prices, so that confirmation is the boundary between
// the inventory and the cart: price reads before it belong to the inventory,
// reads after it to the cart. A read's own values come first in its output
// (a model may echo its selection afterwards in the same cell), so the
// leading set is the read. Without a cart confirmation there is no cart read.
//
// 日本語
// プロンプトはカート価格を読む前に、独立した tab.url() 呼び出しで cart.html を確認させる。
// そのため、この確認が一覧とカートの境界になる。確認より前の価格読み取りは一覧、後はカートに属する。
// 読み取り結果の値は出力の先頭に来る（モデルが同じセル内で選んだ商品を後から echo することがある）
// ので、先頭の一群を読み取り値とみなす。カートの確認が無ければカートの読み取りも無いとする。
// 【補足】戻り値は先頭 expectedCount 件の価格（数値）、該当する呼び出しが無ければ null。
function pricesFromCall(
  calls: NodeReplCall[],
  selector: string,
  expectedCount: number,
  scope: 'inventory' | 'cart',
): number[] | null {
  const cartConfirmed = calls.findIndex(
    (call) => call.code.includes('.url(') && call.output.includes('cart.html'),
  );
  if (scope === 'cart' && cartConfirmed === -1) return null;
  const read = calls
    .filter((_, index) =>
      scope === 'cart'
        ? index > cartConfirmed
        : cartConfirmed === -1 || index < cartConfirmed,
    )
    .filter(
      (call) =>
        call.code.includes(selector) && call.code.includes('allTextContents'),
    )
    .map((call) =>
      [...call.output.matchAll(/\$(\d+(?:\.\d{2})?)/g)].map((match) =>
        Number(match[1]),
      ),
    )
    .find(
      (prices) =>
        prices.length >= expectedCount && prices.every(Number.isFinite),
    );
  return read ? read.slice(0, expectedCount) : null;
}

// 【補足】エージェントの自己申告ではなく、実ブラウザーの状態で完了を確かめる。
// 新しい Transport/Runtime で同じ Native Host に接続し、完了ページのタブを claim して
// URL と DOM スナップショットを取得する。
async function verifySauceCompletion(socketPath: string): Promise<{
  url: string;
  snapshot: string;
}> {
  const bridge = new ChromeExtensionTransport({ socketPath });
  const runtime = new PlaywrightRuntime({ bridge });
  try {
    await bridge.start();
    await bridge.request('ping');
    const openTabs = await runtime.dispatch('browser.user.openTabs', {
      browserId: runtime.browserId,
    });
    assert(Array.isArray(openTabs), 'Chrome returned an invalid tab list');
    const completion = openTabs.find(
      (tab) =>
        isRecord(tab) &&
        tab['url'] === 'https://www.saucedemo.com/checkout-complete.html',
    );
    assert(completion, 'SauceDemo completion tab was not open');
    const claimed = await claimAfterPreviousSessionExits(runtime, completion);
    assert(
      isRecord(claimed) && typeof claimed['id'] === 'string',
      'SauceDemo completion tab could not be claimed',
    );
    const url = await runtime.dispatch('tab.url', { tabId: claimed['id'] });
    const snapshot = await runtime.dispatch('playwright.domSnapshot', {
      tabId: claimed['id'],
    });
    assert(typeof url === 'string', 'SauceDemo completion URL was invalid');
    assert(
      typeof snapshot === 'string',
      'SauceDemo completion snapshot was invalid',
    );
    return { url, snapshot };
  } finally {
    await runtime.stop();
  }
}

// 【補足】直前の qwen セッションがまだタブのデバッガーを握っている間は claim が
// TAB_DEBUGGER_CONFLICT で失敗するため、最大 5 秒間 50ms 間隔で再試行する。
// それ以外のエラーや期限切れはそのまま投げ直す。
async function claimAfterPreviousSessionExits(
  runtime: PlaywrightRuntime,
  tab: unknown,
): Promise<unknown> {
  const deadline = Date.now() + 5_000;
  while (true) {
    try {
      return await runtime.dispatch('browser.user.claimTab', {
        browserId: runtime.browserId,
        tab,
      });
    } catch (error) {
      if (
        Date.now() >= deadline ||
        !(error instanceof Error) ||
        !('code' in error) ||
        error.code !== 'TAB_DEBUGGER_CONFLICT'
      ) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
