/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 統合テスト（integration-tests/ 配下）の共通ヘルパー。
// 中心は TestRig クラスで、1 テストごとに次を用意する:
//   1. 一時ディレクトリ（INTEGRATION_TEST_FILE_DIR 配下）と .qwen/settings.json の作成
//   2. ビルド済み CLI（dist/cli.js）または npm でインストールした `qwen` の起動
//      - 非対話（--prompt）は run()/runCommand()、対話 TUI は疑似端末（pty）で runInteractive()
//   3. CLI が書き出すテレメトリ（telemetry.log）を読み、どのツールが呼ばれたかを検証する
// ほかに、偽の OpenAI 互換サーバー（fake-openai-server.ts）でツール呼び出しを強制する
// runForcedToolCallScenario()、Docker/Podman サンドボックス向けのプロキシ設定、
// デバッグログから「共有エージェントループ（shared agent loop）で動いたか」を数える関数がある。
// 呼び出し元: integration-tests/cli/*.test.ts など多数（`new TestRig()` → setup() → run() → cleanup()）。

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from 'node:process';
import fs from 'node:fs';
import { EOL } from 'node:os';
import * as pty from '@lydell/node-pty';
import stripAnsi from 'strip-ansi';
import { vi } from 'vitest';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServerOptions,
  type FakeOpenAIToolCall,
} from './fake-openai-server.js';
import {
  e2eRendererEnv,
  pickE2eRenderer,
  resolveE2eCliCommand,
} from './renderer-matrix.js';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from './e2e-memory-defaults.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// 【補足】テスト名をディレクトリ名に使える形（英小文字・数字・ハイフンのみ）に変換する。
function sanitizeTestName(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '-')
    .replace(/-+/g, '-');
}

// Helper to create detailed error messages
// 詳細なエラーメッセージを組み立てるヘルパー。
// 【補足】「期待したツールが呼ばれなかった」ときの expect の失敗メッセージ用。
// 期待ツール名・実際に見つかったツール名・出力の先頭 200 文字をまとめて表示する。
export function createToolCallErrorMessage(
  expectedTools: string | string[],
  // Callers build this by mapping `toolRequest.name` over the parsed
  // telemetry, where the name is optional. This is a failure message, so a
  // missing entry should print as `undefined` rather than force every call
  // site to filter first.
  //
  // 日本語
  // 呼び出し側は、パース済みテレメトリの `toolRequest.name` を map してこの配列を作るが、
  // その name は省略可能（optional）。これは失敗時のメッセージにすぎないので、
  // 欠けた要素は `undefined` と表示させればよく、全呼び出し箇所に事前のフィルタを強制しない。
  foundTools: Array<string | undefined>,
  result: string,
) {
  const expectedStr = Array.isArray(expectedTools)
    ? expectedTools.join(' or ')
    : expectedTools;
  return (
    `Expected to find ${expectedStr} tool call(s). ` +
    `Found: ${foundTools.length > 0 ? foundTools.join(', ') : 'none'}. ` +
    `Output preview: ${result ? result.substring(0, 200) + '...' : 'no output'}`
  );
}

// Helper to print debug information when tests fail
// テスト失敗時にデバッグ情報を表示するヘルパー。
// 【補足】出力の先頭/末尾 500 文字、任意の追加情報、実際に呼ばれたツール一覧を stderr に出し、
// ツールログ配列を返す（呼び出し側がさらに検証に使えるように）。
export function printDebugInfo(
  rig: TestRig,
  result: string,
  context: Record<string, unknown> = {},
) {
  console.error('Test failed - Debug info:');
  console.error('Result length:', result.length);
  console.error('Result (first 500 chars):', result.substring(0, 500));
  console.error(
    'Result (last 500 chars):',
    result.substring(result.length - 500),
  );

  // Print any additional context provided
  // 渡された追加コンテキストをすべて表示する
  Object.entries(context).forEach(([key, value]) => {
    console.error(`${key}:`, value);
  });

  // Check what tools were actually called
  // 実際にどのツールが呼ばれたかを確認する
  const allTools = rig.readToolLogs();
  console.error(
    'All tool calls found:',
    allTools.map((t) => t.toolRequest.name),
  );

  return allTools;
}

// Helper to validate model output and warn about unexpected content
// モデル出力を検証し、期待した内容が無ければ警告するヘルパー。
// 【補足】LLM の応答文は毎回揺らぐため、「出力が空」だけをテスト失敗（例外）とし、
// 期待語句が含まれないのは警告にとどめる（false を返すだけ）。本当に検証したいのは
// ツール呼び出しの有無であり、文言の一致はおまけ、という方針。
// expectedContent は文字列（大小文字を無視した部分一致）または正規表現の配列を受け付ける。
export function validateModelOutput(
  result: string,
  expectedContent: string | (string | RegExp)[] | null = null,
  testName = '',
) {
  // First, check if there's any output at all (this should fail the test if missing)
  // まず出力があるかを確認する（無ければテストを失敗させるべき）
  if (!result || result.trim().length === 0) {
    throw new Error('Expected LLM to return some output');
  }

  // If expectedContent is provided, check for it and warn if missing
  // expectedContent が指定されていれば含まれるか確認し、欠けていれば警告する
  if (expectedContent) {
    const contents = Array.isArray(expectedContent)
      ? expectedContent
      : [expectedContent];
    const missingContent = contents.filter((content) => {
      if (typeof content === 'string') {
        return !result.toLowerCase().includes(content.toLowerCase());
      } else if (content instanceof RegExp) {
        return !content.test(result);
      }
      return false;
    });

    if (missingContent.length > 0) {
      console.warn(
        `Warning: LLM did not include expected content in response: ${missingContent.join(
          ', ',
        )}.`,
        'This is not ideal but not a test failure.',
      );
      console.warn(
        'The tool was called successfully, which is the main requirement.',
      );
      return false;
    } else if (process.env['VERBOSE'] === 'true') {
      console.log(`${testName}: Model output validated successfully.`);
    }
    return true;
  }

  return true;
}

// Simulates typing a string one character at a time to avoid paste detection.
// ペースト検出を避けるため、文字列を 1 文字ずつタイプしたように送る。
// 【補足】TUI は短時間に大量の入力が来ると「貼り付け（paste）」と判定して扱いを変えるため、
// 5ms 間隔で 1 文字ずつ pty に書き込み、人間のキー入力に見せかける。
export async function type(ptyProcess: pty.IPty, text: string) {
  const delay = 5;
  for (const char of text) {
    ptyProcess.write(char);
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

// 【補足】環境変数 QWEN_SANDBOX でサンドボックス方式を切り替える（false / docker / podman など）。
// docker/podman のときは CLI がコンテナ内で動くため、ホスト側で起動した偽サーバーへの
// 接続方法（host.docker.internal 経由、プロキシ除外）を変える必要がある。
const SANDBOX_MODE = process.env['QWEN_SANDBOX']?.toLowerCase().trim();

export const IS_CONTAINER_SANDBOX =
  SANDBOX_MODE === 'docker' || SANDBOX_MODE === 'podman';

export const CONTAINER_SANDBOX_NO_PROXY =
  '127.0.0.1,localhost,host.docker.internal';

// 【補足】偽 OpenAI サーバーの待ち受け設定を返す。コンテナサンドボックスでは
// 全インターフェース（0.0.0.0）で待ち受け、CLI には host.docker.internal という名前で
// 接続させる（コンテナ内の 127.0.0.1 はホストではなくコンテナ自身を指すため）。
// それ以外は undefined（既定の 127.0.0.1）。
export function fakeServerHostOptions(): FakeOpenAIServerOptions | undefined {
  return IS_CONTAINER_SANDBOX
    ? { listenHost: '0.0.0.0', baseUrlHost: 'host.docker.internal' }
    : undefined;
}

// Sets NO_PROXY so a containerized CLI reaches the host-side fake server, and
// returns a restorer for the previous values. No-op outside a container sandbox.
// コンテナ化された CLI がホスト側の偽サーバーに届くよう NO_PROXY を設定し、
// 元の値に戻す関数（restorer）を返す。コンテナサンドボックス以外では何もしない。
// 【補足】プロキシ環境下だと host.docker.internal への通信までプロキシに送られて失敗するため。
// 大文字 NO_PROXY と小文字 no_proxy はツールによって参照する方が違うので両方設定・復元する。
export function applyContainerSandboxNoProxy(): () => void {
  if (!IS_CONTAINER_SANDBOX) {
    return () => {};
  }
  const savedNoProxy = process.env['NO_PROXY'];
  const savedNoProxyLower = process.env['no_proxy'];
  process.env['NO_PROXY'] = CONTAINER_SANDBOX_NO_PROXY;
  process.env['no_proxy'] = CONTAINER_SANDBOX_NO_PROXY;
  return () => {
    if (savedNoProxy === undefined) {
      delete process.env['NO_PROXY'];
    } else {
      process.env['NO_PROXY'] = savedNoProxy;
    }
    if (savedNoProxyLower === undefined) {
      delete process.env['no_proxy'];
    } else {
      process.env['no_proxy'] = savedNoProxyLower;
    }
  };
}

// 【補足】telemetry.log の 1 レコード（OpenTelemetry のログ/メトリクスを JSON 化したもの）の型。
// ログレコードなら attributes に event.name（例: 'qwen-code.tool_call'）などが入り、
// メトリクスレコードなら scopeMetrics に計測値が入る。
interface ParsedLog {
  attributes?: {
    'event.name'?: string;
    function_name?: string;
    function_args?: string;
    success?: boolean;
    duration_ms?: number;
    status?: string;
    'error.message'?: string;
    // Telemetry carries far more attributes than the tool-call subset named
    // above; callers reach them by key (`attributes['request_text']`). Every
    // value is `unknown` because nothing validates the payload shape.
    //
    // 日本語
    // テレメトリには上に列挙したツール呼び出し用の属性以外にも多数の属性があり、
    // 呼び出し側はキーで参照する（`attributes['request_text']`）。
    // ペイロードの形を検証する仕組みが無いので、値はすべて `unknown` とする。
    // 【補足】`[key: string]: unknown` はインデックスシグネチャ（Java の Map<String, Object> に近い）。
    [key: string]: unknown;
  };
  scopeMetrics?: {
    metrics: {
      descriptor: {
        name: string;
      };
    }[];
  }[];
}

/**
 * `TestRig.getDefaultTimeout()`'s CI branch. Exported so a suite that derives
 * its own ceilings multiplies this value instead of re-spelling it.
 *
 * 日本語
 * `TestRig.getDefaultTimeout()` の CI 用の値。独自の待ち時間上限を導出するテストスイートが、
 * 数値を書き直す代わりにこの値を掛け算して使えるように export している。
 */
export const CI_DEFAULT_WAIT_MS = 60_000;

// 【補足】統合テスト 1 件分の実行環境を管理するクラス。典型的な使い方:
//   const rig = new TestRig();
//   await rig.setup('テスト名');            // 一時ディレクトリと設定ファイルを作る
//   const out = await rig.run('プロンプト'); // CLI を非対話モードで起動し stdout を得る
//   await rig.waitForToolCall('write_file'); // テレメトリでツール呼び出しを確認
//   await rig.cleanup();                     // 子プロセスと一時ディレクトリを片付ける
export class TestRig {
  bundlePath: string;
  testDir: string | null;
  testName?: string;
  _lastRunStdout?: string;
  _interactiveOutput = '';
  // cleanup() sets this so an abandoned poll stops instead of scanning a dead
  // pty until its own budget expires.
  // cleanup() がこれを true にし、放置されたポーリングが、終了済み pty を自分の待ち時間が尽きるまで
  // 読み続けるのではなく、すぐ止まるようにする。
  _closed = false;
  // 【補足】runInteractive で起動した pty プロセスの一覧。cleanup() でまとめて kill する。
  private readonly interactiveProcesses: pty.IPty[] = [];

  constructor() {
    this.bundlePath = join(__dirname, '..', 'dist/cli.js');
    this.testDir = null;
  }

  // Get timeout based on environment
  // 実行環境に応じた既定タイムアウトを返す
  getDefaultTimeout() {
    if (env['CI']) return CI_DEFAULT_WAIT_MS; // 1 minute in CI （CI では 1 分）
    if (env['QWEN_SANDBOX']) return 30000; // 30s in containers （コンテナ内では 30 秒）
    return 15000; // 15s locally （ローカルでは 15 秒）
  }

  // 【補足】テスト開始時の準備。手順:
  //   1. テスト名 + PID で一時ディレクトリを作り直す（前回の残骸を消す）
  //   2. <testDir>/.qwen/settings.json（プロジェクト設定）を書く。テレメトリをローカルファイル
  //      telemetry.log に出させるのが要点で、後の waitForToolCall() 等はこのファイルを読む
  //   3. <testDir>/.qwen-home をユーザーホーム扱いにし、フォルダ信頼（folder trust）を設定する
  //   4. vi.stubEnv で QWEN_HOME 等を差し替え、開発者自身の ~/.qwen 設定がテストに混ざらないようにする
  // options.settings でテストごとの設定を上書き・追加できる。
  async setup(
    testName: string,
    options: { settings?: Record<string, unknown> } = {},
  ) {
    this.testName = testName;
    // setup() re-arms a rig reused after cleanup().
    // cleanup() 後に再利用される rig を setup() で再び使える状態に戻す。
    this._closed = false;
    const sanitizedName = sanitizeTestName(testName);
    this.testDir = join(
      env['INTEGRATION_TEST_FILE_DIR']!,
      `${sanitizedName}-${process.pid}`,
    );
    // Same-name cases in one worker share this directory, and
    // cleanup() below keeps it whenever KEEP_OUTPUT is set — which CI always
    // sets. Reset it so a case never inherits the previous one's files; see the
    // SDK helper, where exactly that made a suite pass locally and fail in CI.
    //
    // 日本語
    // 同じワーカー内で同名のテストケースはこのディレクトリを共有する。さらに下の cleanup() は
    // KEEP_OUTPUT が設定されているとディレクトリを残す（CI では常に設定される）。
    // そのため、前のケースのファイルを引き継がないようここでリセットする。SDK 側のヘルパーで
    // まさにこれが原因で「ローカルでは通るが CI では落ちる」スイートがあった。
    await rm(this.testDir, { recursive: true, force: true });
    mkdirSync(this.testDir, { recursive: true });

    // Create a settings file to point the CLI to the local collector
    // CLI がローカルの収集先（ファイル）にテレメトリを出すよう設定ファイルを作る
    const qwenDir = join(this.testDir, '.qwen');
    mkdirSync(qwenDir, { recursive: true });
    // In sandbox mode, use an absolute path for telemetry inside the container
    // The container mounts the test directory at the same path as the host
    // サンドボックスモードでは、コンテナ内でのテレメトリ出力先に絶対パスを使う。
    // コンテナはテストディレクトリをホストと同じパスにマウントする。
    const telemetryPath = join(this.testDir, 'telemetry.log'); // Always use test directory for telemetry （テレメトリは常にテストディレクトリに出す）

    const optionsSettings = options.settings ?? {};
    const memorySettings =
      typeof optionsSettings['memory'] === 'object' &&
      optionsSettings['memory'] !== null
        ? (optionsSettings['memory'] as Record<string, unknown>)
        : {};

    const settings = {
      telemetry: {
        enabled: true,
        target: 'local',
        otlpEndpoint: '',
        outfile: telemetryPath,
      },
      sandbox: env.QWEN_SANDBOX !== 'false' ? env.QWEN_SANDBOX : false,
      ...options.settings, // Allow tests to override/add settings （テストが設定を上書き・追加できるようにする）
      // Per-key merge: a suite opting back into one flag keeps the other off.
      // キー単位でマージする: あるフラグだけを有効に戻したスイートでも、他のフラグはオフのまま保たれる。
      // 【補足】memory 設定は E2E 用の既定値（e2e-memory-defaults.ts）に上書きでマージする。
      memory: { ...E2E_MEMORY_SETTINGS_DEFAULTS, ...memorySettings },
    };
    writeFileSync(
      join(qwenDir, 'settings.json'),
      JSON.stringify(settings, null, 2),
    );

    // Hooks declared in this project settings file now require explicit
    // folder trust. Grant the rig directory in an isolated trust store so
    // hook fixtures keep executing; tests about untrusted behavior override
    // QWEN_CODE_TRUSTED_FOLDERS_PATH themselves.
    //
    // 日本語
    // このプロジェクト設定ファイルで宣言したフック（hooks）は、明示的なフォルダ信頼が必要になった。
    // そこで、隔離した信頼ストアで rig のディレクトリを信頼済みにし、フックを使うテスト素材
    // （fixture）が引き続き実行されるようにする。「信頼されていない」場合の挙動を試すテストは
    // QWEN_CODE_TRUSTED_FOLDERS_PATH を自分で上書きする。
    // 【補足】既にファイルがあれば上書きしない（テストが事前に置いた内容を尊重するため）。
    // realpathSync で symlink を解決した実パスをキーにするのは、CLI 側も実パスで照合するため【推測】。
    const qwenHome = join(this.testDir, '.qwen-home');
    mkdirSync(qwenHome, { recursive: true });
    const userSettingsPath = join(qwenHome, 'settings.json');
    if (!fs.existsSync(userSettingsPath)) {
      writeFileSync(
        userSettingsPath,
        JSON.stringify({ security: { folderTrust: { enabled: true } } }),
      );
    }
    const trustStorePath = join(qwenHome, 'trustedFolders.json');
    if (!fs.existsSync(trustStorePath)) {
      writeFileSync(
        trustStorePath,
        JSON.stringify({ [realpathSync(this.testDir)]: 'TRUST_FOLDER' }),
      );
    }
    vi.stubEnv('QWEN_HOME', qwenHome);
    vi.stubEnv('QWEN_RUNTIME_DIR', qwenHome);
    vi.stubEnv('QWEN_CODE_TRUSTED_FOLDERS_PATH', trustStorePath);
  }

  // 【補足】テストディレクトリ直下にファイルを作り、そのフルパスを返す（テスト素材の準備用）。
  createFile(fileName: string, content: string) {
    const filePath = join(this.testDir!, fileName);
    writeFileSync(filePath, content);
    return filePath;
  }

  mkdir(dir: string) {
    mkdirSync(join(this.testDir!, dir), { recursive: true });
  }

  /**
   * The command and args to use to invoke Qwen Code CLI. Allows us to switch
   * between using the bundled gemini.js (the default) and using the installed
   * 'qwen' (used to verify npm bundles).
   *
   * 日本語
   * Qwen Code CLI を起動するコマンドと引数。バンドル済みの gemini.js（既定）と、
   * インストール済みの 'qwen'（npm パッケージの検証用）を切り替えられる。
   * 【補足】実際の既定は dist/cli.js を `node` で起動する（gemini.js は上流 Gemini CLI 時代の名残）。
   * 環境変数 INTEGRATION_TEST_USE_INSTALLED_GEMINI=true のときは PATH 上の `qwen` を使う。
   */
  private _getCommandAndArgs(
    extraInitialArgs: string[] = [],
    options: { chatRecording?: boolean } = {},
  ): {
    command: string;
    initialArgs: string[];
  } {
    const isNpmReleaseTest =
      process.env.INTEGRATION_TEST_USE_INSTALLED_GEMINI === 'true';
    const command = isNpmReleaseTest ? 'qwen' : 'node';
    // Runs leave no conversation behind by default. A test that drives
    // `--continue` has to opt back in: without a recorded session there is
    // nothing to resume, and the resumed run then looks indistinguishable
    // from a fresh one.
    //
    // 日本語
    // 既定では実行後に会話履歴を残さない（--no-chat-recording）。`--continue` を試すテストは
    // 明示的に記録を有効に戻す必要がある。記録されたセッションが無いと再開するものが無く、
    // 再開した実行が新規実行と見分けられなくなるため。
    const recordingArgs = options.chatRecording ? [] : ['--no-chat-recording'];
    const initialArgs = isNpmReleaseTest
      ? [...recordingArgs, ...extraInitialArgs]
      : [this.bundlePath, ...recordingArgs, ...extraInitialArgs];
    return { command, initialArgs };
  }

  // 【補足】CLI を非対話（ヘッドレス）モードで起動し、終了まで待って出力文字列を返す。
  // - 常に --yolo（ツール実行の承認確認を省略）を付ける
  // - 引数が文字列ならそれを --prompt に渡す。オブジェクトなら prompt と stdin を個別に指定できる
  // - stdinDoesNotEnd: true なら stdin を閉じない（入力待ちのまま動く挙動を試すため）
  // - 終了コード 0 なら resolve（stdout + 必要なら stderr）、それ以外は reject
  // ...args は CLI に追加で渡すフラグ（例: '--output-format', 'json'）。
  run(
    promptOrOptions:
      | string
      | { prompt?: string; stdin?: string; stdinDoesNotEnd?: boolean },
    ...args: string[]
  ): Promise<string> {
    const { command, initialArgs } = this._getCommandAndArgs(['--yolo']);
    const commandArgs = [...initialArgs];
    const execOptions: {
      cwd: string;
      encoding: 'utf-8';
      input?: string;
    } = {
      cwd: this.testDir!,
      encoding: 'utf-8',
    };

    if (typeof promptOrOptions === 'string') {
      commandArgs.push('--prompt', promptOrOptions);
    } else if (
      typeof promptOrOptions === 'object' &&
      promptOrOptions !== null
    ) {
      if (promptOrOptions.prompt) {
        commandArgs.push('--prompt', promptOrOptions.prompt);
      }
      if (promptOrOptions.stdin) {
        execOptions.input = promptOrOptions.stdin;
      }
    }

    commandArgs.push(...args);

    const child = spawn(command, commandArgs, {
      cwd: this.testDir!,
      stdio: 'pipe',
      env: process.env,
    });

    let stdout = '';
    let stderr = '';

    // Handle stdin if provided
    // stdin が指定されていれば書き込む
    if (execOptions.input) {
      child.stdin!.write(execOptions.input);
    }

    const keepStdinOpen =
      typeof promptOrOptions === 'object' &&
      promptOrOptions !== null &&
      promptOrOptions.stdinDoesNotEnd === true;
    if (!keepStdinOpen) {
      child.stdin!.end();
    }

    child.stdout!.on('data', (data: Buffer) => {
      stdout += data;
      if (env['KEEP_OUTPUT'] === 'true' || env['VERBOSE'] === 'true') {
        process.stdout.write(data);
      }
    });

    child.stderr!.on('data', (data: Buffer) => {
      stderr += data;
      if (env['KEEP_OUTPUT'] === 'true' || env['VERBOSE'] === 'true') {
        process.stderr.write(data);
      }
    });

    const promise = new Promise<string>((resolve, reject) => {
      child.on('close', (code: number) => {
        if (code === 0) {
          // Store the raw stdout for Podman telemetry parsing
          // Podman でのテレメトリ解析用に、加工前の stdout を保存しておく
          this._lastRunStdout = stdout;

          // Filter out telemetry output when running with Podman
          // Podman seems to output telemetry to stdout even when writing to file
          // Podman 実行時はテレメトリ出力を取り除く。
          // Podman ではファイル出力を指定していてもテレメトリが stdout に出るようだ。
          let result = stdout;
          if (env['QWEN_SANDBOX'] === 'podman') {
            // Remove telemetry JSON objects from output
            // They are multi-line JSON objects that start with { and contain telemetry fields
            // 出力からテレメトリの JSON オブジェクトを取り除く。
            // それらは `{` だけの行で始まり、テレメトリ項目を含む複数行の JSON オブジェクトである。
            // 【補足】波括弧の深さ（braceDepth）を数え、0 に戻るまでの行をまとめて捨てる。
            const lines = result.split(EOL);
            const filteredLines = [];
            let inTelemetryObject = false;
            let braceDepth = 0;

            for (const line of lines) {
              if (!inTelemetryObject && line.trim() === '{') {
                // Check if this might be start of telemetry object
                // テレメトリオブジェクトの開始かもしれないかを確認する
                inTelemetryObject = true;
                braceDepth = 1;
              } else if (inTelemetryObject) {
                // Count braces to track nesting
                // 入れ子を追跡するため波括弧を数える
                for (const char of line) {
                  if (char === '{') braceDepth++;
                  else if (char === '}') braceDepth--;
                }

                // Check if we've closed all braces
                // すべての波括弧が閉じたかを確認する
                if (braceDepth === 0) {
                  inTelemetryObject = false;
                  // Skip this line (the closing brace)
                  // この行（閉じ括弧）は捨てる
                  continue;
                }
              } else {
                // Not in telemetry object, keep the line
                // テレメトリオブジェクト外なので、この行は残す
                filteredLines.push(line);
              }
            }

            result = filteredLines.join('\n');
          }

          // Check if this is a JSON output test - if so, don't include stderr
          // as it would corrupt the JSON
          // JSON 出力のテストかを確認する。そうなら stderr を含めない（JSON が壊れるため）。
          const isJsonOutput =
            commandArgs.includes('--output-format') &&
            (commandArgs.includes('json') ||
              commandArgs.includes('stream-json'));

          // If we have stderr output and it's not a JSON test, include that also
          // stderr 出力があり JSON テストでなければ、それも結果に含める
          if (stderr && !isJsonOutput) {
            result += `\n\nStdErr:\n${stderr}`;
          }

          resolve(result);
        } else {
          // Check if this is a JSON output test - for JSON errors, the error is in stdout
          // JSON 出力のテストかを確認する。JSON モードのエラーは stdout に書かれる
          const isJsonOutputOnError =
            commandArgs.includes('--output-format') &&
            (commandArgs.includes('json') ||
              commandArgs.includes('stream-json'));

          // For JSON output tests, include stdout in the error message
          // as the error JSON is written to stdout
          // JSON 出力テストではエラー JSON が stdout に書かれるので、エラーメッセージに stdout も含める
          if (isJsonOutputOnError && stdout) {
            reject(
              new Error(
                `Process exited with code ${code}:\nStdout:\n${stdout}\n\nStderr:\n${stderr}`,
              ),
            );
          } else {
            reject(new Error(`Process exited with code ${code}:\n${stderr}`));
          }
        }
      });
    });

    return promise;
  }

  // 【補足】run() の簡易版。--yolo や --prompt を付けず、任意の引数で CLI を起動する
  // （例: `qwen mcp list` のようなサブコマンドの検証用）。env は親プロセスのものを暗黙継承する。
  runCommand(
    args: string[],
    options: { stdin?: string } = {},
  ): Promise<string> {
    const { command, initialArgs } = this._getCommandAndArgs();
    const commandArgs = [...initialArgs, ...args];

    const child = spawn(command, commandArgs, {
      cwd: this.testDir!,
      stdio: 'pipe',
    });

    let stdout = '';
    let stderr = '';

    if (options.stdin) {
      child.stdin!.write(options.stdin);
      child.stdin!.end();
    }

    child.stdout!.on('data', (data: Buffer) => {
      stdout += data;
      if (env.KEEP_OUTPUT === 'true' || env.VERBOSE === 'true') {
        process.stdout.write(data);
      }
    });

    child.stderr!.on('data', (data: Buffer) => {
      stderr += data;
      if (env.KEEP_OUTPUT === 'true' || env.VERBOSE === 'true') {
        process.stderr.write(data);
      }
    });

    const promise = new Promise<string>((resolve, reject) => {
      child.on('close', (code: number) => {
        if (code === 0) {
          this._lastRunStdout = stdout;
          let result = stdout;
          if (stderr) {
            result += `\n\nStdErr:\n${stderr}`;
          }
          resolve(result);
        } else {
          reject(new Error(`Process exited with code ${code}:\n${stderr}`));
        }
      });
    });

    return promise;
  }

  // 【補足】テストディレクトリ内のファイルを読む。CLI がツールで書いたファイルの中身を検証するのに使う。
  readFile(fileName: string) {
    const filePath = join(this.testDir!, fileName);
    const content = readFileSync(filePath, 'utf-8');
    if (env['KEEP_OUTPUT'] === 'true' || env['VERBOSE'] === 'true') {
      console.log(`--- FILE: ${filePath} ---`);
      console.log(content);
      console.log(`--- END FILE: ${filePath} ---`);
    }
    return content;
  }

  // 【補足】テスト終了時（afterEach など）に呼ぶ後片付け。ポーリング停止 → pty 終了 → ディレクトリ削除の順。
  // KEEP_OUTPUT が設定されていれば調査用にディレクトリを残す。
  async cleanup() {
    this._closed = true;
    // A session a test never closed keeps its CLI child forwarding PTY bytes
    // into this worker's stdout; after vitest tears the worker down those
    // writes EPIPE and fail an otherwise all-green run (#10969).
    //
    // 日本語
    // テストが閉じ忘れたセッションは、CLI の子プロセスが PTY のバイト列をこのワーカーの stdout に
    // 転送し続ける。vitest がワーカーを破棄した後にその書き込みが EPIPE（書き込み先パイプが閉じている）
    // エラーになり、本来すべて成功の実行を失敗させてしまう（#10969）。
    // 【補足】splice(0) は配列を空にしつつ中身を取り出す（二重 kill を防ぐ）。
    for (const ptyProcess of this.interactiveProcesses.splice(0)) {
      try {
        ptyProcess.kill();
      } catch {
        // Process may have already exited
        // プロセスは既に終了しているかもしれない
      }
    }

    // Clean up test directory
    // テストディレクトリを削除する
    if (this.testDir && !env['KEEP_OUTPUT']) {
      try {
        await rm(this.testDir, { recursive: true, force: true });
      } catch (error) {
        // Ignore cleanup errors
        // 後片付けのエラーは無視する
        if (env['VERBOSE'] === 'true') {
          console.warn('Cleanup warning:', (error as Error).message);
        }
      }
    }
  }

  async waitForTelemetryReady() {
    // Telemetry is always written to the test directory
    // テレメトリは常にテストディレクトリに書かれる
    const logFilePath = join(this.testDir!, 'telemetry.log');

    // Wait for telemetry file to exist and have content
    // テレメトリファイルが存在し、中身が入るまで待つ
    await this.poll(
      () => {
        if (!fs.existsSync(logFilePath)) return false;
        try {
          const content = readFileSync(logFilePath, 'utf-8');
          // Check if file has meaningful content (at least one complete JSON object)
          // 意味のある内容（少なくとも 1 つの完全な JSON オブジェクト）があるかを確認する
          return content.includes('"event.name"');
        } catch {
          return false;
        }
      },
      2000, // 2 seconds max - reduced since telemetry should flush on exit now （最大 2 秒。現在は終了時にテレメトリが flush されるので短縮した）
      100, // check every 100ms （100ms ごとに確認）
    );
  }

  // 【補足】テレメトリに `qwen-code.<eventName>` イベントが現れるまで待つ。見つかれば true、
  // タイムアウトなら false（例外は投げない）を返すので、呼び出し側で expect(...).toBe(true) する。
  async waitForTelemetryEvent(eventName: string, timeout?: number) {
    if (!timeout) {
      timeout = this.getDefaultTimeout();
    }

    await this.waitForTelemetryReady();

    return this.poll(
      () => {
        const logs = this._readAndParseTelemetryLog();
        return logs.some(
          (logData) =>
            logData.attributes &&
            logData.attributes['event.name'] === `qwen-code.${eventName}`,
        );
      },
      timeout,
      100,
    );
  }

  // 【補足】指定ツールの呼び出しがテレメトリに記録されるまで待つ（例: rig.waitForToolCall('write_file')）。
  async waitForToolCall(toolName: string, timeout?: number) {
    // Use environment-specific timeout
    // 実行環境に応じたタイムアウトを使う
    if (!timeout) {
      timeout = this.getDefaultTimeout();
    }

    // Wait for telemetry to be ready before polling for tool calls
    // ツール呼び出しをポーリングする前に、テレメトリの準備ができるまで待つ
    await this.waitForTelemetryReady();

    return this.poll(
      () => {
        const toolLogs = this.readToolLogs();
        return toolLogs.some((log) => log.toolRequest.name === toolName);
      },
      timeout,
      100,
    );
  }

  // 【補足】候補のいずれか 1 つのツールが呼ばれるまで待つ。LLM がどちらのツールを選ぶか揺らぐ場合
  // （例: read_file と read_many_files）に使う。
  async waitForAnyToolCall(toolNames: string[], timeout?: number) {
    // Use environment-specific timeout
    // 実行環境に応じたタイムアウトを使う
    if (!timeout) {
      timeout = this.getDefaultTimeout();
    }

    // Wait for telemetry to be ready before polling for tool calls
    // ツール呼び出しをポーリングする前に、テレメトリの準備ができるまで待つ
    await this.waitForTelemetryReady();

    return this.poll(
      () => {
        const toolLogs = this.readToolLogs();
        return toolNames.some((name) =>
          toolLogs.some((log) => log.toolRequest.name === name),
        );
      },
      timeout,
      100,
    );
  }

  // 【補足】汎用のポーリング（定期確認）関数。predicate() が true を返すまで interval ミリ秒ごとに呼び、
  // timeout を超えるか cleanup() で _closed が立ったら false を返す。
  // predicate が例外を投げても止めずに次の回で再試行し（ファイルの書き込み途中で JSON が壊れている等）、
  // タイムアウト時に最後の例外だけを表示する。
  // 注意: predicate は同期関数（boolean を返す）で、Promise を返すものは渡せない。
  async poll(
    predicate: () => boolean,
    timeout: number,
    interval: number,
  ): Promise<boolean> {
    const startTime = Date.now();
    let attempts = 0;
    let lastError: unknown;
    while (!this._closed && Date.now() - startTime < timeout) {
      attempts++;
      try {
        const result = predicate();
        if (env['VERBOSE'] === 'true' && attempts % 5 === 0) {
          console.log(
            `Poll attempt ${attempts}: ${result ? 'success' : 'waiting...'}`,
          );
        }
        if (result) {
          lastError = undefined;
          return true;
        }
      } catch (err) {
        lastError = err;
        if (env['VERBOSE'] === 'true') {
          console.log(`Poll attempt ${attempts}: predicate threw: ${err}`);
        }
      }
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
    if (lastError) {
      console.log(
        `Poll timed out after ${attempts} attempts. Last error:`,
        lastError,
      );
    } else if (env['VERBOSE'] === 'true') {
      console.log(`Poll timed out after ${attempts} attempts`);
    }
    return false;
  }

  // 【補足】Podman 用のフォールバック: telemetry.log が使えないとき、stdout に混ざって出力された
  // テレメトリからツール呼び出しを抜き出す。2 段構え:
  //   1. JavaScript オブジェクト表記（util.inspect 形式。JSON ではない）を正規表現で探す
  //   2. 1 で 1 件も見つからなければ、`{` 行から始まる複数行 JSON として解析を試みる
  _parseToolLogsFromStdout(stdout: string) {
    const logs: {
      timestamp: number;
      toolRequest: {
        name: string;
        args: string;
        success: boolean;
        duration_ms: number;
        status?: string;
        error?: string;
      };
    }[] = [];

    // The console output from Podman is JavaScript object notation, not JSON
    // Look for tool call events in the output
    // Updated regex to handle tool names with hyphens and underscores
    //
    // 日本語
    // Podman のコンソール出力は JSON ではなく JavaScript のオブジェクト表記である。
    // 出力の中からツール呼び出しイベントを探す。
    // ツール名のハイフン・アンダースコアにも対応するよう正規表現を更新済み。
    // 【補足】例: body: 'Tool call: write_file. ... Success: true. ... Duration: 12ms.' から
    // ツール名・成否・所要時間を取り出す（/g なので全件）。
    const toolCallPattern =
      /body:\s*'Tool call:\s*([\w-]+)\..*?Success:\s*(\w+)\..*?Duration:\s*(\d+)ms\.'/g;
    const matches = [...stdout.matchAll(toolCallPattern)];

    for (const match of matches) {
      const toolName = match[1];
      const success = match[2] === 'true';
      const duration = parseInt(match[3], 10);

      // Try to find function_args nearby
      // 近くにある function_args を探す
      // 【補足】マッチ位置の前後 500 文字を「同じイベントの範囲」とみなして属性を探す簡易的な方法。
      const matchIndex = match.index || 0;
      const contextStart = Math.max(0, matchIndex - 500);
      const contextEnd = Math.min(stdout.length, matchIndex + 500);
      const context = stdout.substring(contextStart, contextEnd);

      // Look for function_args in the context
      // その範囲内で function_args を探す
      let args = '{}';
      const argsMatch = context.match(/function_args:\s*'([^']+)'/);
      if (argsMatch) {
        args = argsMatch[1];
      }

      // Also try to find function_name to double-check
      // Updated regex to handle tool names with hyphens and underscores
      // 念のため function_name も探して照合する
      // （ツール名のハイフン・アンダースコアにも対応するよう正規表現を更新済み）
      const nameMatch = context.match(/function_name:\s*'([\w-]+)'/);
      const actualToolName = nameMatch ? nameMatch[1] : toolName;

      logs.push({
        timestamp: Date.now(),
        toolRequest: {
          name: actualToolName,
          args: args,
          success: success,
          duration_ms: duration,
        },
      });
    }

    // If no matches found with the simple pattern, try the JSON parsing approach
    // in case the format changes
    // 単純なパターンで 1 件も見つからなければ、出力形式が変わった場合に備えて JSON として解析する方法を試す
    if (logs.length === 0) {
      const lines = stdout.split(EOL);
      let currentObject = '';
      let inObject = false;
      let braceDepth = 0;

      for (const line of lines) {
        if (!inObject && line.trim() === '{') {
          inObject = true;
          braceDepth = 1;
          currentObject = line + '\n';
        } else if (inObject) {
          currentObject += line + '\n';

          // Count braces
          // 波括弧を数える
          for (const char of line) {
            if (char === '{') braceDepth++;
            else if (char === '}') braceDepth--;
          }

          // If we've closed all braces, try to parse the object
          // すべての波括弧が閉じたら、そのオブジェクトを JSON として解析してみる
          if (braceDepth === 0) {
            inObject = false;
            try {
              const obj = JSON.parse(currentObject);

              // Check for tool call in different formats
              // 異なる形式のツール呼び出し記録を確認する
              // 【補足】(a) body に 'Tool call:' を含む旧形式、(b) event.name が qwen-code.tool_call の形式
              if (
                obj.body &&
                obj.body.includes('Tool call:') &&
                obj.attributes
              ) {
                const bodyMatch = obj.body.match(/Tool call: (\w+)\./);
                if (bodyMatch) {
                  logs.push({
                    timestamp: obj.timestamp || Date.now(),
                    toolRequest: {
                      name: bodyMatch[1],
                      args: obj.attributes.function_args || '{}',
                      success: obj.attributes.success !== false,
                      duration_ms: obj.attributes.duration_ms || 0,
                    },
                  });
                }
              } else if (
                obj.attributes &&
                obj.attributes['event.name'] === 'qwen-code.tool_call'
              ) {
                logs.push({
                  timestamp: obj.attributes['event.timestamp'],
                  toolRequest: {
                    name: obj.attributes.function_name,
                    args: obj.attributes.function_args,
                    success: obj.attributes.success,
                    duration_ms: obj.attributes.duration_ms,
                  },
                });
              }
            } catch {
              // Not valid JSON
              // 有効な JSON ではない
            }
            currentObject = '';
          }
        }
      }
    }

    return logs;
  }

  // 【補足】telemetry.log を読み、レコード（ParsedLog）の配列に変換する。
  // ファイルは JSON オブジェクトが整形された状態で連結されている（JSON Lines ではない）ため、
  // "}\n{" の境目で分割し、分割で失った括弧を補ってから 1 つずつ JSON.parse する。
  // 壊れたオブジェクト（書き込み途中など）は読み飛ばす。毎回ファイル全体を読み直す。
  private _readAndParseTelemetryLog(): ParsedLog[] {
    // Telemetry is always written to the test directory
    // テレメトリは常にテストディレクトリに書かれる
    const logFilePath = join(this.testDir!, 'telemetry.log');

    if (!logFilePath || !fs.existsSync(logFilePath)) {
      return [];
    }

    const content = readFileSync(logFilePath, 'utf-8');

    // Split the content into individual JSON objects
    // They are separated by "}\n{"
    // 内容を個々の JSON オブジェクトに分割する。境目は "}\n{" である。
    const jsonObjects = content
      .split(/}\n{/)
      .map((obj, index, array) => {
        // Add back the braces we removed during split
        // split で取り除かれた波括弧を付け直す
        if (index > 0) obj = '{' + obj;
        if (index < array.length - 1) obj = obj + '}';
        return obj.trim();
      })
      .filter((obj) => obj);

    const logs: ParsedLog[] = [];

    for (const jsonStr of jsonObjects) {
      try {
        const logData = JSON.parse(jsonStr);
        logs.push(logData);
      } catch (e) {
        // Skip objects that aren't valid JSON
        // 有効な JSON でないオブジェクトは読み飛ばす
        if (env.VERBOSE === 'true') {
          console.error('Failed to parse telemetry object:', e);
        }
      }
    }

    return logs;
  }

  // 【補足】テレメトリから「ツール呼び出し」レコード（event.name === 'qwen-code.tool_call'）だけを取り出し、
  // { toolRequest: { name, args, success, ... } } の配列にして返す。waitForToolCall() や各テストの
  // アサーションの土台。Podman でファイルが空なら stdout 解析にフォールバックする。
  readToolLogs() {
    // For Podman, first check if telemetry file exists and has content
    // If not, fall back to parsing from stdout
    // Podman の場合は、まずテレメトリファイルが存在し中身があるかを確認する。
    // 無ければ stdout の解析にフォールバックする。
    if (env['QWEN_SANDBOX'] === 'podman') {
      // Try reading from file first
      // まずファイルからの読み込みを試す
      const logFilePath = join(this.testDir!, 'telemetry.log');

      if (fs.existsSync(logFilePath)) {
        try {
          const content = readFileSync(logFilePath, 'utf-8');
          if (content && content.includes('"event.name"')) {
            // File has content, use normal file parsing
            // Continue to the normal file parsing logic below
            // ファイルに内容があるので通常のファイル解析を使う（下の通常処理へ進む）
          } else if (this._lastRunStdout) {
            // File exists but is empty or doesn't have events, parse from stdout
            // ファイルはあるが空かイベントが無いので、stdout から解析する
            return this._parseToolLogsFromStdout(this._lastRunStdout);
          }
        } catch {
          // Error reading file, fall back to stdout
          // ファイル読み込みエラーなので stdout にフォールバックする
          if (this._lastRunStdout) {
            return this._parseToolLogsFromStdout(this._lastRunStdout);
          }
        }
      } else if (this._lastRunStdout) {
        // No file exists, parse from stdout
        // ファイルが無いので stdout から解析する
        return this._parseToolLogsFromStdout(this._lastRunStdout);
      }
    }

    const parsedLogs = this._readAndParseTelemetryLog();
    // Every field is optional because it is copied straight out of the
    // telemetry attributes, which nothing validates. The stdout fallback above
    // reconstructs the same fields from a regex and can promise them; this
    // branch cannot, and claiming otherwise just moved the `undefined` past
    // the type checker into the assertions.
    //
    // 日本語
    // テレメトリ属性からそのままコピーしており、それを検証するものが無いので全フィールドを optional にしている。
    // 上の stdout フォールバックは正規表現で同じフィールドを組み立てるので値の存在を保証できるが、
    // こちらの分岐はできない。保証できると型で偽ると、`undefined` が型チェックをすり抜けて
    // アサーションの段階まで持ち越されるだけだった。
    const logs: {
      toolRequest: {
        name?: string;
        args?: string;
        success?: boolean;
        duration_ms?: number;
        status?: string;
        error?: string;
      };
    }[] = [];

    for (const logData of parsedLogs) {
      // Look for tool call logs
      // ツール呼び出しのログを探す
      if (
        logData.attributes &&
        logData.attributes['event.name'] === 'qwen-code.tool_call'
      ) {
        const toolName = logData.attributes.function_name;
        logs.push({
          toolRequest: {
            name: toolName,
            args: logData.attributes.function_args,
            success: logData.attributes.success,
            duration_ms: logData.attributes.duration_ms,
            status: logData.attributes.status,
            error: logData.attributes['error.message'],
          },
        });
      }
    }

    return logs;
  }

  // Returns the parsed log, not a bare record: callers want `.attributes`,
  // and `Record<string, unknown>` hid that the value already has a shape.
  // 素のレコードではなくパース済みログを返す: 呼び出し側は `.attributes` を使いたいし、
  // `Record<string, unknown>` では値に既に形（型）があることが隠れてしまっていた。
  // 【補足】最後の LLM API リクエスト（qwen-code.api_request イベント）を返す。無ければ null。
  readLastApiRequest(): ParsedLog | null {
    const logs = this._readAndParseTelemetryLog();
    const apiRequests = logs.filter(
      (logData) =>
        logData.attributes &&
        logData.attributes['event.name'] === 'qwen-code.api_request',
    );
    return apiRequests.pop() || null;
  }

  // Unlike waitForTelemetryEvent's boolean poll, this exposes the latest
  // matching payload so integration tests can assert event semantics.
  // waitForTelemetryEvent は真偽値を返すポーリングだが、こちらは一致した最新のペイロード自体を返すので、
  // 統合テストでイベントの中身（意味）を検証できる。
  readTelemetryEvent(eventName: string): ParsedLog | null {
    const logs = this._readAndParseTelemetryLog();
    const events = logs.filter(
      (logData) =>
        logData.attributes &&
        logData.attributes['event.name'] === `qwen-code.${eventName}`,
    );
    return events.pop() || null;
  }

  // 【補足】`qwen-code.<metricName>` という名前のメトリクスを最初に見つかったもので返す（無ければ null）。
  readMetric(metricName: string): Record<string, unknown> | null {
    const logs = this._readAndParseTelemetryLog();
    for (const logData of logs) {
      if (logData.scopeMetrics) {
        for (const scopeMetric of logData.scopeMetrics) {
          for (const metric of scopeMetric.metrics) {
            if (metric.descriptor.name === `qwen-code.${metricName}`) {
              return metric;
            }
          }
        }
      }
    }
    return null;
  }

  // 【補足】対話モード（runInteractive）の画面出力に指定テキストが現れるまで待つ。
  // ANSI エスケープシーケンス（色やカーソル移動の制御文字）を strip-ansi で除き、大小文字を無視して比較する。
  async waitForText(text: string, timeout?: number): Promise<boolean> {
    if (!timeout) {
      timeout = this.getDefaultTimeout();
    }
    return this.poll(
      () =>
        stripAnsi(this._interactiveOutput)
          .toLowerCase()
          .includes(text.toLowerCase()),
      timeout,
      200,
    );
  }

  // 【補足】CLI を疑似端末（pty, 80x30）で対話モード起動する。ptyProcess に type()/write() で入力し、
  // waitForText() で画面を確認する。promise は終了時に終了コードと全出力で resolve する。
  runInteractive(...args: string[]): {
    ptyProcess: pty.IPty;
    promise: Promise<{ exitCode: number; signal?: number; output: string }>;
  } {
    return this.runInteractiveWith({}, ...args);
  }

  /**
   * `runInteractive` with the launch knobs it does not expose. Currently just
   * `chatRecording`, which a `--continue` test needs so the first session is
   * on disk for the second one to resume.
   *
   * 日本語
   * `runInteractive` では指定できない起動オプション付き版。現時点では `chatRecording` のみで、
   * `--continue` のテストで 1 回目のセッションをディスクに残し、2 回目がそれを再開できるようにするために使う。
   */
  runInteractiveWith(
    options: { chatRecording?: boolean },
    ...args: string[]
  ): {
    ptyProcess: pty.IPty;
    promise: Promise<{ exitCode: number; signal?: number; output: string }>;
  } {
    const renderer = pickE2eRenderer();
    const { command: cliCommand, initialArgs } = this._getCommandAndArgs(
      ['--yolo'],
      options,
    );
    // The renderer matrix swaps node for bun only when driving the repo
    // bundle directly; installed-release runs keep their own launcher and
    // still get the pinned QWEN_TUI_RENDERER below.
    //
    // 日本語
    // レンダラーマトリクス（renderer-matrix.ts）は、リポジトリのバンドルを直接起動する場合に限り
    // node を bun に置き換える。インストール済みリリースでの実行は自前のランチャー（qwen）のまま起動し、
    // 下の QWEN_TUI_RENDERER による固定指定だけを受け取る。
    // 【補足】TUI の描画エンジン（renderer）を切り替えて同じテストを実行するための仕組み。
    const isNpmRelease =
      process.env.INTEGRATION_TEST_USE_INSTALLED_GEMINI === 'true';
    const command = isNpmRelease ? cliCommand : resolveE2eCliCommand(renderer);
    const commandArgs = [...initialArgs, ...args];

    this._interactiveOutput = ''; // Reset output for the new run （新しい実行のため出力をリセット）

    const ptyProcess = pty.spawn(command, commandArgs, {
      name: 'xterm-color',
      cols: 80,
      rows: 30,
      cwd: this.testDir!,
      env: {
        ...process.env,
        ...e2eRendererEnv(renderer),
      } as { [key: string]: string },
    });
    this.interactiveProcesses.push(ptyProcess);

    ptyProcess.onData((data) => {
      this._interactiveOutput += data;
      if (env.KEEP_OUTPUT === 'true' || env.VERBOSE === 'true') {
        process.stdout.write(data);
      }
    });

    const promise = new Promise<{
      exitCode: number;
      signal?: number;
      output: string;
    }>((resolve) => {
      ptyProcess.onExit(({ exitCode, signal }) => {
        resolve({ exitCode, signal, output: this._interactiveOutput });
      });
    });

    return { ptyProcess, promise };
  }
}

// 【補足】偽の OpenAI 互換サーバーを使い、「モデルが必ず指定ツールを呼ぶ」状況を再現して CLI を 1 回実行する。
// 偽サーバーの応答の流れ:
//   1. stream: false のリクエスト（メモリ選択などの補助呼び出し）→ 空のメモリ選択結果を返す
//   2. 1 回目のストリーミングリクエスト → toolCall（強制したいツール呼び出し）を返す
//   3. 2 回目以降（ツール結果を受けた後）→ finalResponse のテキストで会話を終える
// 戻り値は CLI が送ったストリーミングリクエストの body 一覧。テスト側は、ツール結果が
// どのように 2 回目のリクエストに載ったか（メッセージ形式）を検証できる。
// 実 LLM を使わないので結果が決定的（deterministic）になるのが利点。
export async function runForcedToolCallScenario(options: {
  rig: TestRig;
  toolCall: FakeOpenAIToolCall;
  prompt: string;
  finalResponse: string;
}): Promise<Array<Record<string, unknown>>> {
  const { rig, toolCall, prompt, finalResponse } = options;
  let streamingRequestIndex = 0;
  const fakeServer = await startFakeOpenAIServer(({ body }) => {
    if (body['stream'] !== true) {
      return { content: '{"selected_memories":[]}' };
    }
    if (streamingRequestIndex++ === 0) {
      return { toolCalls: [toolCall] };
    }
    return { content: finalResponse };
  }, fakeServerHostOptions());

  const noProxy = IS_CONTAINER_SANDBOX
    ? CONTAINER_SANDBOX_NO_PROXY
    : '127.0.0.1,localhost';
  vi.stubEnv('OPENAI_API_KEY', 'fake-key');
  vi.stubEnv('OPENAI_BASE_URL', fakeServer.baseUrl);
  vi.stubEnv('OPENAI_MODEL', 'fake-model');
  vi.stubEnv('QWEN_MODEL', 'fake-model');
  vi.stubEnv('QWEN_HOME', join(rig.testDir!, '.qwen-home'));
  vi.stubEnv('QWEN_RUNTIME_DIR', join(rig.testDir!, '.qwen-home'));
  vi.stubEnv('QWEN_CODE_MODELS_DEV_REFRESH', 'off');
  vi.stubEnv('NO_PROXY', noProxy);
  vi.stubEnv('no_proxy', noProxy);

  try {
    // Explicit CLI flags outrank a developer's ~/.qwen/settings.json
    // (settings.model.name beats the OPENAI_MODEL env var and can silently
    // route the run to a real model endpoint instead of the fake server).
    // 明示的な CLI フラグは開発者の ~/.qwen/settings.json より優先される
    // （settings.model.name は OPENAI_MODEL 環境変数に勝つため、フラグが無いと実行が気付かないうちに
    // 偽サーバーではなく本物のモデルのエンドポイントに送られかねない）。
    await rig.run(
      prompt,
      '--auth-type',
      'openai',
      '--model',
      'fake-model',
      '--openai-base-url',
      fakeServer.baseUrl,
      '--openai-api-key',
      'fake-key',
    );
    return fakeServer.requests
      .filter(({ body }) => body['stream'] === true)
      .map(({ body }) => body);
  } finally {
    await fakeServer.close();
  }
}

/**
 * The debug-log line `runModelRound` writes on the shared agent loop. Its
 * presence proves a round ran on the shared loop; a surface's legacy loop
 * never calls `runModelRound`, so the line is absent there. The wording is
 * distinct from the TUI surfaces' own "model round on the shared agent loop"
 * marker so this count does not double-count the TUI parity's marker.
 *
 * 日本語
 * `runModelRound` が共有エージェントループ（shared agent loop）上で書き出すデバッグログの行。
 * この行があれば共有ループで 1 ラウンド（モデル呼び出し 1 回分）が実行された証拠になる。
 * 各サーフェス（TUI・ヘッドレスなどの実行形態）の旧ループ（legacy loop）は `runModelRound` を
 * 呼ばないので、そちらではこの行は出ない。文言は TUI 側独自の "model round on the shared agent loop"
 * マーカーと区別してあり、TUI パリティ用のマーカーと二重に数えないようになっている。
 */
export const SHARED_LOOP_ROUND_MARKER =
  /runModelRound on the shared agent loop/g;

/**
 * Concatenates a runtime dir's debug logs, marker-agnostic. Skips `latest`,
 * which points at the session's own log. Shared by every arm-identity and
 * debug-marker probe so the scan exists once.
 *
 * 日本語
 * ランタイムディレクトリ内のデバッグログを（マーカーに依存せず）すべて連結して返す。
 * セッション自身のログを指す `latest` はスキップする（二重読み込みを防ぐ）。
 * どのループで動いたかの確認やデバッグマーカーの検査がこの走査を共有し、実装を 1 か所にまとめている。
 */
export function readDebugLogs(runtimeDir: string): string {
  const debugDir = join(runtimeDir, 'debug');
  if (!fs.existsSync(debugDir)) return '';
  return fs
    .readdirSync(debugDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== 'latest')
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'))
    .join('');
}

/**
 * Counts the shared-loop round markers in a runtime dir's debug logs. Run the
 * child with `QWEN_DEBUG_LOG_FILE=1` and `QWEN_RUNTIME_DIR` pointing at the
 * returned dir, then assert the count is > 0 for a shared arm and 0 for a
 * legacy arm — so an arm label is verified, not assumed.
 *
 * The count is process-wide: it sums the markers of every surface in the run
 * (a subagent on the shared loop counts too). It is a valid per-arm identity
 * only when the arms force every surface together (whole-value `1`/`0` env).
 * Under a per-surface force-off, a surface that stayed on the shared loop
 * would keep the count non-zero even though the forced-off surface ran legacy.
 *
 * 日本語
 * ランタイムディレクトリのデバッグログに含まれる共有ループのラウンドマーカーを数える。
 * 子プロセスを `QWEN_DEBUG_LOG_FILE=1` と、このディレクトリを指す `QWEN_RUNTIME_DIR` で起動し、
 * 共有ループ側の比較群（arm）なら件数 > 0、旧ループ側なら 0 であることを検証する。
 * こうして比較群のラベルを「仮定」ではなく「検証」する。
 *
 * 件数はプロセス全体の合計である: 実行中のすべてのサーフェスのマーカーを足し合わせる
 * （共有ループ上のサブエージェントも数に入る）。比較群がすべてのサーフェスを一括で切り替える
 * （環境変数を値全体で `1`/`0` にする）場合にのみ、比較群の識別として有効。サーフェス単位で
 * 強制オフにした場合、共有ループのまま残った別のサーフェスのせいで、強制オフ側が旧ループで
 * 動いていても件数が 0 にならない。
 */
export function sharedLoopRoundCount(runtimeDir: string): number {
  return readDebugLogs(runtimeDir).match(SHARED_LOOP_ROUND_MARKER)?.length ?? 0;
}

// The debug logger may insert a `[trace_id=… span_id=…]` context between the
// tag and the message when telemetry is active, so allow it optionally and
// capture only the path.
// テレメトリが有効なとき、デバッグロガーはタグとメッセージの間に `[trace_id=… span_id=…]` を
// 挟むことがあるので、それを任意（省略可能）として許容し、経路名だけをキャプチャする。
const HEADLESS_LOOP_ENTRY =
  /\[LOOP\] (?:\[trace_id=[^\]]*\] )?headless (legacy|shared|kernel)/g;

/** The paths a log's `[LOOP] headless <path>` entry markers name, in order. （ログ中の `[LOOP] headless <path>` マーカーが示す経路名（legacy/shared/kernel）を出現順に返す） */
export function headlessLoopPaths(log: string): string[] {
  return [...log.matchAll(HEADLESS_LOOP_ENTRY)].map((match) => match[1]);
}
