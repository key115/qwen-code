/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI の E2E（エンドツーエンド）テスト用の「テストリグ」。
// ビルド済みのバンドル（bundle/<CLI名>.js）またはインストール済み CLI バイナリを子プロセスとして起動し、
// 一時ディレクトリ上の隔離されたワークスペース・ホームディレクトリで動かして出力を検証できるようにする。
// - TestRig: テストごとの作業ディレクトリ作成、settings.json / state.json の生成、CLI 実行（非対話 run /
//   対話 runInteractive）、テスト用 MCP サーバーの登録、後片付け（cleanup）を担う。
// - InteractiveRun: 疑似端末（PTY, node-pty）上で CLI を対話モードで動かし、キー入力と画面出力の確認を行う。
// - poll / checkModelOutputContent などの補助関数: 非同期な出力待ちや LLM 出力の緩い検証に使う。
// test-utils/index.ts から再エクスポートされ、test-mcp-server.ts や integration-tests 配下から利用される。
// Java でいえば、JUnit の @BeforeEach/@AfterEach で使う共通フィクスチャクラスに相当する。
import { expect } from 'vitest';
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import fs, { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  BRAND_CLI_BIN,
  BRAND_ENV_PREFIX,
  ENV_CLI_HOME,
  ENV_TEST_VAR,
  ENV_INTEGRATION_TEST,
  ENV_FORCE_FILE_STORAGE,
} from '../config/brand.js';
import { AuthType } from '../core/contentGenerator.js';
import { CONFIG_DIR } from '../utils/paths.js';
export { CONFIG_DIR };
import * as pty from '@lydell/node-pty';
import stripAnsi from 'strip-ansi';
import * as os from 'node:os';
import type { TestMcpConfig } from './test-mcp-server.js';

// 【補足】ESM（ES Modules）には CommonJS の __dirname が存在しないため、
// import.meta.url（このファイルの file:// URL）からディレクトリパスを自前で求めている。
const __dirname = dirname(fileURLToPath(import.meta.url));
// Resolve the same repository root from src/test-utils and dist/src/test-utils.
// ソース（src/test-utils）から実行されても、ビルド後（dist/src/test-utils）から実行されても、
// 同じリポジトリルートを求められるようにする。
// 【補足】src 側なら 2 階層上に package.json があり、dist 側なら 3 階層上にある、という違いで判定している。
const corePackageDir = fs.existsSync(
  join(__dirname, '..', '..', 'package.json'),
)
  ? join(__dirname, '..', '..')
  : join(__dirname, '..', '..', '..');
const repoRoot = join(corePackageDir, '..', '..');
const BUNDLE_PATH = join(repoRoot, 'bundle', `${BRAND_CLI_BIN}.js`);
// 【補足】E2E テストで起動する CLI 本体。事前に `npm run bundle` で生成しておく必要がある。

// Get timeout based on environment
// 環境に応じたデフォルトのタイムアウト値を返す。
export function getDefaultTimeout() {
  if (env['CI']) return 60000; // 1 minute in CI （CI では 1 分）
  return 15000; // 15s locally （ローカルでは 15 秒）
}

// 【補足】predicate（条件関数）が true を返すまで interval ミリ秒ごとに繰り返し評価し、
// timeout 内に満たされれば true、満たされなければ false を返す（例外は投げない）。
// CLI の出力は非同期に少しずつ届くため、「特定の文字列が出るまで待つ」用途で使う。
// 環境変数 VERBOSE=true のときは 5 回ごとに進捗をログ出力する。
export async function poll(
  predicate: () => boolean,
  timeout: number,
  interval: number,
): Promise<boolean> {
  const startTime = Date.now();
  let attempts = 0;
  while (Date.now() - startTime < timeout) {
    attempts++;
    const result = predicate();
    if (env['VERBOSE'] === 'true' && attempts % 5 === 0) {
      console.log(
        `Poll attempt ${attempts}: ${result ? 'success' : 'waiting...'}`,
      );
    }
    if (result) {
      return true;
    }
    await sleep(interval);
  }
  if (env['VERBOSE'] === 'true') {
    console.log(`Poll timed out after ${attempts} attempts`);
  }
  return false;
}

// 【補足】テスト名をディレクトリ名として安全な形（小文字英数字とハイフンのみ）に変換する。
// 例: "My Test: run #1" → "my-test-run-1"
export function sanitizeTestName(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '-')
    .replace(/-+/g, '-');
}

// Helper to create detailed error messages
// 詳細なエラーメッセージを組み立てる補助関数。
// 【補足】期待したツール呼び出しが見つからなかったとき、期待値・実際に見つかったツール・出力の先頭 200 文字を
// まとめて表示し、テスト失敗の原因調査をしやすくする。
export function createToolCallErrorMessage(
  expectedTools: string | string[],
  foundTools: string[],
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
// テスト失敗時にデバッグ情報（出力の長さ、先頭・末尾 500 文字、追加コンテキスト）を表示する補助関数。
export function printDebugInfo(
  _rig: TestRig,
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
  // 追加で渡されたコンテキスト情報があればすべて表示する
  Object.entries(context).forEach(([key, value]) => {
    console.error(`${key}:`, value);
  });
}

// Helper to assert that the model returned some output
// モデル（LLM）が何らかの出力を返したことを確認する補助関数（空なら例外を投げる）。
export function assertModelHasOutput(result: string) {
  if (!result || result.trim().length === 0) {
    throw new Error('Expected LLM to return some output');
  }
}

// 【補足】文字列なら大文字小文字を無視した部分一致、正規表現（RegExp）ならパターン一致で判定する。
function contentExists(result: string, content: string | RegExp): boolean {
  if (typeof content === 'string') {
    return result.toLowerCase().includes(content.toLowerCase());
  } else if (content instanceof RegExp) {
    return content.test(result);
  }
  return false;
}

// 【補足】content（単数または配列）のうち、「存在するかどうか」が shouldExist と食い違う要素だけを返す。
// shouldExist=true なら「欠けている期待内容」、false なら「含まれてしまった禁止内容」が得られる。
function findMismatchedContent(
  result: string,
  content: string | (string | RegExp)[],
  shouldExist: boolean,
): (string | RegExp)[] {
  const contents = Array.isArray(content) ? content : [content];
  return contents.filter((c) => contentExists(result, c) !== shouldExist);
}

// 【補足】LLM の出力は毎回揺れるため、内容の不一致はテスト失敗ではなく警告（console.warn）に留める。
function logContentWarning(
  problematicContent: (string | RegExp)[],
  isMissing: boolean,
  originalContent: string | (string | RegExp)[] | null | undefined,
  result: string,
) {
  const message = isMissing
    ? 'LLM did not include expected content in response'
    : 'LLM included forbidden content in response';

  console.warn(
    `Warning: ${message}: ${problematicContent.join(', ')}.`,
    'This is not ideal but not a test failure.',
  );

  const label = isMissing ? 'Expected content' : 'Forbidden content';
  console.warn(`${label}:`, originalContent);
  console.warn('Actual output:', result);
}

// Helper to check model output and warn about unexpected content
// モデル出力を確認し、想定外の内容があれば警告する補助関数。
// 【補足】戻り値は「すべての条件を満たしたか」の真偽値。呼び出し側はこれを assert に使うこともできるが、
// 関数自体は例外を投げない。引数の第 2 引数は分割代入（destructuring）とデフォルト値を使った
// オプションオブジェクトで、Java の Builder や名前付き引数の代わりによく使われる TypeScript の書き方。
export function checkModelOutputContent(
  result: string,
  {
    expectedContent = null,
    testName = '',
    forbiddenContent = null,
  }: {
    expectedContent?: string | (string | RegExp)[] | null;
    testName?: string;
    forbiddenContent?: string | (string | RegExp)[] | null;
  } = {},
): boolean {
  let isValid = true;

  // If expectedContent is provided, check for it and warn if missing
  // expectedContent が指定されていれば、それが含まれているか確認し、欠けていれば警告する
  if (expectedContent) {
    const missingContent = findMismatchedContent(result, expectedContent, true);

    if (missingContent.length > 0) {
      logContentWarning(missingContent, true, expectedContent, result);
      isValid = false;
    }
  }

  // If forbiddenContent is provided, check for it and warn if present
  // forbiddenContent が指定されていれば、それが含まれていないか確認し、含まれていれば警告する
  if (forbiddenContent) {
    const foundContent = findMismatchedContent(result, forbiddenContent, false);

    if (foundContent.length > 0) {
      logContentWarning(foundContent, false, forbiddenContent, result);
      isValid = false;
    }
  }

  if (isValid && env['VERBOSE'] === 'true') {
    console.log(`${testName}: Model output content checked successfully.`);
  }

  return isValid;
}

// 【補足】PTY（疑似端末）上で対話モードの CLI を 1 回分動かすためのラッパー。
// PTY から届く出力（ANSI エスケープシーケンスを含む生の端末出力）をすべて output に蓄積し、
// expectText で「画面に特定の文字列が出たか」を待つ。TestRig.runInteractive() から生成される。
export class InteractiveRun {
  ptyProcess: pty.IPty;
  public output = '';

  constructor(ptyProcess: pty.IPty) {
    this.ptyProcess = ptyProcess;
    ptyProcess.onData((data) => {
      this.output += data;
      if (env['KEEP_OUTPUT'] === 'true' || env['VERBOSE'] === 'true') {
        process.stdout.write(data);
      }
    });
  }

  // 【補足】ANSI 色コード等を除去（stripAnsi）した出力に text が現れるまで待ち、最後に expect で検証する。
  // poll がタイムアウトしても例外にならないため、最後の expect で失敗させる仕組みになっている。
  async expectText(text: string, timeout?: number) {
    if (!timeout) {
      timeout = getDefaultTimeout();
    }
    await poll(
      () => stripAnsi(this.output).toLowerCase().includes(text.toLowerCase()),
      timeout,
      200,
    );
    expect(stripAnsi(this.output).toLowerCase()).toContain(text.toLowerCase());
  }

  // This types slowly to make sure command is correct, but only work for short
  // commands that are not multi-line, use sendKeys to type long prompts
  // （訳）1 文字ずつゆっくり入力し、各文字が画面にエコーされるのを確認するので
  // コマンドを正確に入力できる。ただし複数行でない短いコマンド向け。長いプロンプトは sendKeys を使うこと。
  async type(text: string) {
    let typedSoFar = '';
    for (const char of text) {
      if (char === '\r') {
        // wait >30ms before `enter` to avoid fast return conversion
        // Enter（\r）の直前に 30ms 以上待つ。KeypressContent.tsx の bufferFastReturn() が
        // 「高速な Enter（＝貼り付けの一部）」と判定して改行に変換してしまうのを防ぐため。
        // from bufferFastReturn() in KeypressContent.tsx
        await sleep(50);
      }

      this.ptyProcess.write(char);
      typedSoFar += char;

      // Wait for the typed sequence so far to be echoed back.
      // ここまでに入力した文字列が画面にエコーされるまで待つ。
      const found = await poll(
        () => stripAnsi(this.output).includes(typedSoFar),
        5000, // 5s timeout per character (generous for CI) （1 文字あたり 5 秒。CI 向けに余裕を持たせている）
        10, // check frequently （頻繁にチェックする）
      );

      if (!found) {
        throw new Error(
          `Timed out waiting for typed text to appear in output: "${typedSoFar}".\nStripped output:\n${stripAnsi(
            this.output,
          )}`,
        );
      }
    }
  }

  // Types an entire string at once, necessary for some things like commands
  // but may run into paste detection issues for larger strings.
  // （訳）文字列を一度に書き込む。コマンドなど一括送信が必要な場面向けだが、
  // 長い文字列だとアプリ側の「貼り付け検出（paste detection）」に引っかかる可能性がある。
  async sendText(text: string) {
    this.ptyProcess.write(text);
    await sleep(5);
  }

  // Simulates typing a string one character at a time to avoid paste detection.
  // 1 文字ずつ入力をシミュレートし、貼り付け検出を回避する。
  async sendKeys(text: string) {
    const delay = 5;
    for (const char of text) {
      this.ptyProcess.write(char);
      await sleep(delay);
    }
  }

  async kill() {
    this.ptyProcess.kill();
  }

  // 【補足】プロセスの終了を待ち、終了コードを返す。1 分以内に終了しなければ reject（失敗）する。
  expectExit(): Promise<number> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new Error(`Test timed out: process did not exit within a minute.`),
          ),
        60000,
      );
      this.ptyProcess.onExit(({ exitCode }) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });
  }
}

// 【補足】isObject は型ガード（`item is ...`）。true を返した分岐では TypeScript が item を
// Record<string, any> として扱えるようになる（Java の instanceof 後のキャストを自動で行うイメージ）。
function isObject(item: any): item is Record<string, any> {
  return !!(item && typeof item === 'object' && !Array.isArray(item));
}

// 【補足】オブジェクト同士を再帰的にマージする（source の値が優先）。配列やプリミティブは上書き。
// デフォルト設定にテストごとの上書き設定を重ねる用途（_createSettingsFile / _createStateFile）で使う。
function deepMerge(target: any, source: any): any {
  if (!isObject(target) || !isObject(source)) {
    return source;
  }
  const output = { ...target };
  Object.keys(source).forEach((key) => {
    const targetValue = target[key];
    const sourceValue = source[key];
    if (isObject(targetValue) && isObject(sourceValue)) {
      output[key] = deepMerge(targetValue, sourceValue);
    } else {
      output[key] = sourceValue;
    }
  });
  return output;
}

// 【補足】E2E テストの中心となるクラス。典型的な使い方:
//   1. rig.setup('テスト名', { settings }) で一時ディレクトリと設定ファイルを作る
//   2. rig.createFile() 等でワークスペースにファイルを用意する
//   3. rig.run({ args: [...] }) や rig.runInteractive() で CLI を起動し、出力を検証する
//   4. afterEach で rig.cleanup() を呼び、子プロセスと一時ディレクトリを片付ける
export class TestRig {
  testDir: string | null = null;
  homeDir: string | null = null;
  testName?: string;
  _lastRunStdout?: string;
  _lastRunStderr?: string;
  // Path to the copied fake responses file for this test.
  // このテスト用にコピーしたフェイク応答ファイル（LLM の応答を再生するためのもの）のパス。
  fakeResponsesPath?: string;
  // Original fake responses file path for rewriting goldens in record mode.
  // 記録モードでゴールデンファイル（期待値ファイル）を書き戻すための、元のフェイク応答ファイルのパス。
  originalFakeResponsesPath?: string;
  private _interactiveRuns: InteractiveRun[] = [];
  private _spawnedProcesses: ChildProcess[] = [];
  private _initialized = false;

  // 【補足】テストごとの初期化。<tmp>/<CLI名>-tests/<テスト名> をワークスペース、
  // <テスト名>-home を CLI のホームディレクトリとして作成し、設定ファイルと状態ファイルを書き込む。
  // fakeResponsesPath を渡すと、LLM に実際には問い合わせず、記録済み応答を再生するモードで CLI が動く。
  // 環境変数 REGENERATE_MODEL_GOLDENS=true のときは逆に実際の応答を記録する（コピーはしない）。
  setup(
    testName: string,
    options: {
      settings?: Record<string, unknown>;
      state?: Record<string, unknown>;
      fakeResponsesPath?: string;
    } = {},
  ) {
    this.testName = testName;
    const sanitizedName = sanitizeTestName(testName);
    const testFileDir =
      env['INTEGRATION_TEST_FILE_DIR'] ||
      join(os.tmpdir(), `${BRAND_CLI_BIN}-tests`);
    this.testDir = join(testFileDir, sanitizedName);
    this.homeDir = join(testFileDir, sanitizedName + '-home');

    if (!this._initialized) {
      // Clean up existing directories from previous runs (e.g. retries)
      // 以前の実行（リトライなど）で残ったディレクトリを削除する
      // 【補足】同じインスタンスで 2 回目以降に setup を呼んだ場合は削除しない（_initialized フラグ）。
      this._cleanDir(this.testDir);
      this._cleanDir(this.homeDir);
      this._initialized = true;
    }

    mkdirSync(this.testDir, { recursive: true });
    mkdirSync(this.homeDir, { recursive: true });
    if (options.fakeResponsesPath) {
      this.fakeResponsesPath = join(this.testDir, 'fake-responses.json');
      this.originalFakeResponsesPath = options.fakeResponsesPath;
      if (process.env['REGENERATE_MODEL_GOLDENS'] !== 'true') {
        fs.copyFileSync(options.fakeResponsesPath, this.fakeResponsesPath);
      }
    }

    // Create a settings file to point the CLI to the local collector
    // CLI がローカルのコレクターを向くよう設定ファイルを作成する
    // 【注意: 実装との差異】現在の _createSettingsFile はコレクター設定を書いておらず、
    // 自動更新の無効化・認証方式・フォルダ信頼などのテスト用デフォルト設定を書き込んでいる。
    this._createSettingsFile(options.settings);

    // Create persistent state file
    // 永続的な状態（state）ファイルを作成する
    this._createStateFile(options.state);
  }

  // 【補足】ディレクトリを削除する。Windows などでファイルロックにより削除が失敗することがあるため、
  // 指数バックオフ（exponential backoff: 1s, 2s, 4s ... 最大 10s）で最大 10 回リトライする。
  // 待機には Atomics.wait（スレッドを同期的にブロックする API）を使い、使えない環境ではビジーウェイトする。
  // 【補足】このメソッドは同期関数のため、await sleep() ではなく同期的な待機手段を使っている。
  private _cleanDir(dir: string) {
    if (fs.existsSync(dir)) {
      for (let i = 0; i < 10; i++) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
          return;
        } catch (err) {
          if (i === 9) {
            console.error(
              `Failed to clean directory ${dir} after 10 attempts:`,
              err,
            );
            throw err;
          }
          const delay = Math.min(Math.pow(2, i) * 1000, 10000); // Max 10s delay （待ち時間は最大 10 秒まで）
          try {
            const sharedBuffer = new Int32Array(new SharedArrayBuffer(4));
            Atomics.wait(sharedBuffer, 0, 0, delay);
          } catch {
            // Fallback for environments where SharedArrayBuffer might be restricted
            // SharedArrayBuffer が制限されている環境向けのフォールバック
            const start = Date.now();
            while (Date.now() - start < delay) {
              // 【補足】CPU を回し続けて待つ（ビジーウェイト）
              /* busy wait */
            }
          }
        }
      }
    }
  }

  // 【補足】ワークスペース側（<testDir>/<CONFIG_DIR>/settings.json）とユーザー側（<homeDir>/<CONFIG_DIR>/settings.json）
  // の両方に同じ設定を書き込む。CLI はこの 2 箇所の設定をマージして読むため、両方を揃えておくと確実。
  // デフォルト値:
  //   - 自動更新を無効化
  //   - 認証方式を QODER_PAT（外部認証扱い）に固定
  //   - フォルダ信頼（folderTrust）チェックを無効化し、信頼確認ダイアログでテストが止まらないようにする
  //   - 代替スクリーンバッファ（alternate buffer）を使用
  //   - CLI_TEST_TYPE=integration のときはモデル名を 'auto' にする
  private _createSettingsFile(overrideSettings?: Record<string, unknown>) {
    const projectConfigDir = join(this.testDir!, CONFIG_DIR);
    mkdirSync(projectConfigDir, { recursive: true });

    const userConfigDir = join(this.homeDir!, CONFIG_DIR);
    mkdirSync(userConfigDir, { recursive: true });

    const settings = deepMerge(
      {
        general: {
          // Nightly releases sometimes becomes out of sync with local code and
          // triggers auto-update, which causes tests to fail.
          // （訳）ナイトリー版がローカルのコードと食い違うと自動更新が走り、テストが失敗することがあるため無効化する。
          enableAutoUpdate: false,
        },
        security: {
          auth: {
            selectedType: AuthType.QODER_PAT,
            useExternal: true,
          },
          folderTrust: {
            enabled: false,
          },
        },
        ui: {
          useAlternateBuffer: true,
        },
        // 【補足】`...(条件 ? {...} : {})` は条件付きでプロパティを追加するスプレッド構文のイディオム。
        ...(env['CLI_TEST_TYPE'] === 'integration'
          ? {
              model: {
                name: 'auto',
              },
            }
          : {}),
      },
      overrideSettings ?? {},
    );
    writeFileSync(
      join(projectConfigDir, 'settings.json'),
      JSON.stringify(settings, null, 2),
    );
    writeFileSync(
      join(userConfigDir, 'settings.json'),
      JSON.stringify(settings, null, 2),
    );
  }

  // 【補足】ユーザーホームの state.json（CLI が実行間で保持する状態）を作成する。
  private _createStateFile(overrideState?: Record<string, unknown>) {
    if (!this.homeDir) throw new Error('TestRig homeDir is not initialized');
    const userConfigDir = join(this.homeDir, CONFIG_DIR);
    mkdirSync(userConfigDir, { recursive: true });

    const state = deepMerge(
      {
        terminalSetupPromptShown: true, // Default to true in tests to avoid blocking prompts （テストでは true にし、ブロッキングする確認プロンプトを出さないようにする）
      },
      overrideState ?? {},
    );

    writeFileSync(
      join(userConfigDir, 'state.json'),
      JSON.stringify(state, null, 2),
    );
  }

  createFile(fileName: string, content: string) {
    const filePath = join(this.testDir!, fileName);
    writeFileSync(filePath, content);
    return filePath;
  }

  mkdir(dir: string) {
    mkdirSync(join(this.testDir!, dir), { recursive: true });
  }

  // 【補足】ファイル書き込みをディスクへ確実に反映（sync コマンド）してから子プロセスを起動するため。Windows では何もしない。
  sync() {
    if (os.platform() === 'win32') return;
    // ensure file system is done before spawning
    // 子プロセス起動前にファイルシステムへの書き込みを確定させる
    execSync('sync', { cwd: this.testDir! });
  }

  /**
   * The command and args to use to invoke the CLI. Allows us to switch
   * between using the bundled qwen.js (the default) and using the installed
   * 'qwen' (used to verify npm bundles).
   * 【補足】CLI を起動するコマンドと引数を返す（日本語訳: 通常はバンドル済み qwen.js を node で起動し、
   * npm パッケージの検証時はインストール済みの 'qwen' コマンドを使う、という切り替えを可能にする）。
   * 環境変数 INTEGRATION_TEST_CLI_BINARY_PATH があればそのバイナリを直接起動する。
   * フェイク応答ファイルがある場合は --fake-responses（再生）または --record-responses（記録）を付ける。
   */
  private _getCommandAndArgs(extraInitialArgs: string[] = []): {
    command: string;
    initialArgs: string[];
  } {
    const binaryPath = env['INTEGRATION_TEST_CLI_BINARY_PATH'];
    let command = 'node';
    let initialArgs = [BUNDLE_PATH, ...extraInitialArgs];
    if (binaryPath) {
      command = binaryPath;
      initialArgs = extraInitialArgs;
    }
    if (this.fakeResponsesPath) {
      if (process.env['REGENERATE_MODEL_GOLDENS'] === 'true') {
        initialArgs.push('--record-responses', this.fakeResponsesPath);
      } else {
        initialArgs.push('--fake-responses', this.fakeResponsesPath);
      }
    }
    return { command, initialArgs };
  }

  // 【補足】ワークスペースにスクリプトファイルを作成し、区切り文字を / に正規化したパスを返す
  // （フックなどの設定にパスを書き込むとき、Windows のバックスラッシュで JSON が壊れないようにするため【推測】）。
  createScript(fileName: string, content: string) {
    if (!this.testDir) {
      throw new Error(
        'TestRig.setup must be called before creating files or scripts',
      );
    }
    const scriptPath = join(this.testDir, fileName);
    writeFileSync(scriptPath, content);
    return normalizePath(scriptPath)!;
  }

  /**
   * Adds a test MCP server to the test workspace.
   *
   * 日本語
   * テスト用 MCP サーバーをテストワークスペースに追加する。
   * 【補足】手順:
   *   1. ツール定義（config）を test-mcp-<name>.json として書き出す
   *   2. 汎用テンプレート test-mcp-server-template.mjs を test-mcp-<name>.mjs としてコピーする
   *   3. ESM の import 解決のため、モノレポの node_modules へのシンボリックリンクを作る
   *   4. ワークスペース側とホーム側の settings.json の mcpServers に、`node <script> <config>` で起動する設定を追記する
   * これにより CLI は起動時にこのサーバーを MCP（Model Context Protocol）サーバーとして認識し、
   * 外部 API に依存せずにツール呼び出しを検証できる。設定内容は TestMcpServerBuilder（test-mcp-server.ts）で組み立てる。
   * @param name The name of the server （サーバー名）
   * @param config Configuration object describing the test tools （テスト用ツールを記述した設定オブジェクト）
   */
  addTestMcpServer(name: string, config: TestMcpConfig) {
    if (!this.testDir) {
      throw new Error(
        'TestRig.setup must be called before adding test servers',
      );
    }

    const configFileName = `test-mcp-${name}.json`;
    const scriptFileName = `test-mcp-${name}.mjs`;

    const configFilePath = join(this.testDir, configFileName);
    const scriptFilePath = join(this.testDir, scriptFileName);

    // Write config
    // 設定を書き出す
    fs.writeFileSync(configFilePath, JSON.stringify(config, null, 2));

    // Copy template script
    // テンプレートスクリプトをコピーする
    const templatePath = join(__dirname, 'test-mcp-server-template.mjs');
    if (!fs.existsSync(templatePath)) {
      throw new Error(`Test template not found at ${templatePath}`);
    }

    fs.copyFileSync(templatePath, scriptFilePath);

    // Calculate path to monorepo node_modules
    // モノレポの node_modules へのパスを求める
    const monorepoNodeModules = join(repoRoot, 'node_modules');

    // Create symlink to node_modules in testDir for ESM resolution
    // ESM の import 解決のため、testDir に node_modules へのシンボリックリンクを作る
    // 【補足】ESM では NODE_PATH 環境変数が効かないため、スクリプトの近くに node_modules を置く必要がある。
    const testNodeModules = join(this.testDir, 'node_modules');
    if (!fs.existsSync(testNodeModules)) {
      fs.symlinkSync(monorepoNodeModules, testNodeModules, 'dir');
    }

    // Update settings in workspace and home
    // ワークスペースとホームの両方の設定を更新する
    const updateSettings = (dir: string) => {
      const settingsPath = join(dir, CONFIG_DIR, 'settings.json');
      let settings: any = {};
      if (fs.existsSync(settingsPath)) {
        settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
      } else {
        fs.mkdirSync(join(dir, CONFIG_DIR), { recursive: true });
      }

      if (!settings.mcpServers) {
        settings.mcpServers = {};
      }

      settings.mcpServers[name] = {
        command: 'node',
        args: [scriptFilePath, configFilePath],
        // Removed env.NODE_PATH as it is ignored in ESM （ESM では無視されるため env.NODE_PATH は削除した）
      };

      fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
    };

    updateSettings(this.testDir);
    if (this.homeDir) {
      updateSettings(this.homeDir);
    }
  }

  // 【補足】子プロセスに渡す環境変数を作る。親プロセス（テストランナー）の環境変数をコピーしつつ、
  // GOOGLE_GEMINI_ や ブランド接頭辞（BRAND_ENV_PREFIX）で始まる CLI 向け設定を取り除く。
  // 開発者のローカル環境変数がテスト結果に影響するのを防ぐため。さらに CLI のホームディレクトリを
  // テスト用 homeDir に向け、ユーザーの本物の設定・認証情報を読まないようにする。
  private _getCleanEnv(
    extraEnv?: Record<string, string | undefined>,
  ): Record<string, string | undefined> {
    const cleanEnv: Record<string, string | undefined> = { ...process.env };

    // Env vars to preserve even though they match the brand prefixes.
    // ブランド接頭辞に一致していても残しておく環境変数。
    const keepExact = new Set([
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'GEMINI_DEBUG',
      ENV_TEST_VAR,
      ENV_INTEGRATION_TEST,
      ENV_FORCE_FILE_STORAGE,
    ]);

    for (const key of Object.keys(cleanEnv)) {
      if (
        (key.startsWith('GOOGLE_GEMINI_') ||
          key.startsWith(BRAND_ENV_PREFIX)) &&
        !keepExact.has(key)
      ) {
        delete cleanEnv[key];
      }
    }

    return {
      ...cleanEnv,
      [ENV_CLI_HOME]: this.homeDir!,
      ...extraEnv,
    };
  }

  // 【補足】CLI を非対話（ヘッドレス）モードで実行し、終了コード 0 なら stdout（＋ stderr）を返す Promise。
  // - permissionMode のデフォルトは bypassPermissions（ツール実行の確認ダイアログを出さない）
  // - stdin を渡すとパイプ入力として書き込む。stdinDoesNotEnd=true なら stdin を閉じない（入力待ちの検証用）
  // - timeout（既定 5 分）を超えると SIGKILL で強制終了して reject する
  // - 非 0 で終了した場合は stderr を含むエラーで reject する
  run(options: {
    args?: string | string[];
    stdin?: string;
    stdinDoesNotEnd?: boolean;
    permissionMode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan';
    timeout?: number;
    env?: Record<string, string | undefined>;
  }): Promise<string> {
    const permissionMode = options.permissionMode ?? 'bypassPermissions';
    const { command, initialArgs } = this._getCommandAndArgs([
      `--permission-mode=${permissionMode}`,
    ]);
    const commandArgs = [...initialArgs];
    const execOptions: {
      cwd: string;
      encoding: 'utf-8';
      input?: string;
    } = {
      cwd: this.testDir!,
      encoding: 'utf-8',
    };

    if (options.args) {
      if (Array.isArray(options.args)) {
        commandArgs.push(...options.args);
      } else {
        commandArgs.push(options.args);
      }
    }

    if (options.stdin) {
      execOptions.input = options.stdin;
    }

    const child = spawn(command, commandArgs, {
      cwd: this.testDir!,
      stdio: 'pipe',
      env: this._getCleanEnv(options.env),
    });
    this._spawnedProcesses.push(child);

    let stdout = '';
    let stderr = '';

    // Handle stdin if provided
    // stdin が指定されていれば書き込む
    if (execOptions.input) {
      child.stdin!.write(execOptions.input);
    }

    if (!options.stdinDoesNotEnd) {
      child.stdin!.end();
    }

    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (data: string) => {
      stdout += data;
      if (env['KEEP_OUTPUT'] === 'true' || env['VERBOSE'] === 'true') {
        process.stdout.write(data);
      }
    });

    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (data: string) => {
      stderr += data;
      if (env['KEEP_OUTPUT'] === 'true' || env['VERBOSE'] === 'true') {
        process.stderr.write(data);
      }
    });

    const timeout = options.timeout ?? 300000;
    const promise = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(
          new Error(
            `Process timed out after ${timeout}ms.\nStdout:\n${stdout}\nStderr:\n${stderr}`,
          ),
        );
      }, timeout);

      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      child.on('close', (code: number) => {
        clearTimeout(timer);
        this._lastRunStderr = stderr;
        if (code === 0) {
          // Retain raw stdout for callers that inspect the last run.
          // 最後の実行結果を確認したい呼び出し元のために、生の stdout を保持しておく。
          this._lastRunStdout = stdout;

          const result = stdout;

          // Check if this is a JSON output test - if so, don't include stderr
          // as it would corrupt the JSON
          // （訳）JSON 出力テストかどうかを判定する。JSON 出力の場合は stderr を混ぜると
          // JSON が壊れるため含めない。
          const isJsonOutput =
            commandArgs.includes('--output-format') &&
            commandArgs.includes('json');

          // If we have stderr output and it's not a JSON test, include that also
          // stderr 出力があり、JSON テストでなければ、それも結果に含める
          const finalResult =
            stderr && !isJsonOutput
              ? `${result}\n\nStdErr:\n${stderr}`
              : result;

          resolve(finalResult);
        } else {
          reject(new Error(`Process exited with code ${code}:\n${stderr}`));
        }
      });
    });

    return promise;
  }

  /**
   * Runs the CLI and returns stdout and stderr separately.
   * Useful for tests that need to verify correct stream routing.
   *
   * 日本語
   * CLI を実行し、stdout と stderr を分けて返す。
   * 出力が正しいストリームに振り分けられているかを検証したいテストで使う。
   * 【補足】run() と違い、終了コードが非 0 でも reject せず exitCode として返す。signal（AbortSignal）で外部から中断できる。
   */
  runWithStreams(
    args: string[],
    options?: { signal?: AbortSignal },
  ): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
    return new Promise((resolve, reject) => {
      const { command, initialArgs } = this._getCommandAndArgs([
        '--permission-mode=bypassPermissions',
      ]);

      const allArgs = [...initialArgs, ...args];

      const child = spawn(command, allArgs, {
        cwd: this.testDir!,
        stdio: 'pipe',
        env: this._getCleanEnv(),
        signal: options?.signal,
      });
      this._spawnedProcesses.push(child);

      let stdout = '';
      let stderr = '';

      child.on('error', reject);

      child.stdout!.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr!.on('data', (chunk) => {
        stderr += chunk;
      });

      child.stdin!.end();
      child.on('close', (exitCode) => {
        resolve({ stdout, stderr, exitCode });
      });
    });
  }

  // 【補足】権限モードの引数を付けずに CLI を実行する（サブコマンドなど任意の引数を試す用途）。
  // 振る舞いは run() とほぼ同じだが、stdin は指定時のみ書き込んで閉じる。
  runCommand(
    args: string[],
    options: {
      stdin?: string;
      timeout?: number;
      env?: Record<string, string | undefined>;
    } = {},
  ): Promise<string> {
    const { command, initialArgs } = this._getCommandAndArgs();
    const commandArgs = [...initialArgs, ...args];

    const child = spawn(command, commandArgs, {
      cwd: this.testDir!,
      stdio: 'pipe',
      env: this._getCleanEnv(options.env),
    });
    this._spawnedProcesses.push(child);

    let stdout = '';
    let stderr = '';

    if (options.stdin) {
      child.stdin!.write(options.stdin);
      child.stdin!.end();
    }

    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (data: string) => {
      stdout += data;
      if (env['KEEP_OUTPUT'] === 'true' || env['VERBOSE'] === 'true') {
        process.stdout.write(data);
      }
    });

    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (data: string) => {
      stderr += data;
      if (env['KEEP_OUTPUT'] === 'true' || env['VERBOSE'] === 'true') {
        process.stderr.write(data);
      }
    });

    const timeout = options.timeout ?? 300000;
    const promise = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(
          new Error(
            `Process timed out after ${timeout}ms.\nStdout:\n${stdout}\nStderr:\n${stderr}`,
          ),
        );
      }, timeout);

      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      child.on('close', (code: number) => {
        clearTimeout(timer);
        this._lastRunStderr = stderr;
        if (code === 0) {
          this._lastRunStdout = stdout;
          const result = stdout;

          // Check if this is a JSON output test - if so, don't include stderr
          // as it would corrupt the JSON
          // （訳）JSON 出力テストなら stderr を含めない（JSON が壊れるため）。
          const isJsonOutput =
            commandArgs.includes('--output-format') &&
            commandArgs.includes('json');

          const finalResult =
            stderr && !isJsonOutput
              ? `${result}\n\nStdErr:\n${stderr}`
              : result;
          resolve(finalResult);
        } else {
          reject(new Error(`Process exited with code ${code}:\n${stderr}`));
        }
      });
    });

    return promise;
  }

  // 【補足】ワークスペース内のファイルを読み込む。KEEP_OUTPUT / VERBOSE 時は内容をログに出す。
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

  // 【補足】テスト終了時の後片付け。順序:
  //   1. 対話モードの PTY プロセスを終了（Windows では taskkill /T で子プロセスツリーごと終了）
  //   2. run() 等で起動した子プロセスのうち、まだ動いているものを SIGKILL
  //   3. 記録モードなら、記録したフェイク応答を元のゴールデンファイルへ書き戻す
  //   4. KEEP_OUTPUT が未設定なら testDir / homeDir を削除（失敗しても無視）
  // 子プロセスを残すと CI がハングしたり、次のテストのディレクトリ削除が失敗したりするため重要。
  async cleanup() {
    // Kill any interactive runs that are still active
    // まだ動いている対話モードの実行をすべて終了させる
    for (const run of this._interactiveRuns) {
      try {
        if (process.platform === 'win32') {
          // @ts-ignore - access private ptyProcess
          const pid = run.ptyProcess?.pid;
          if (pid) {
            execSync(`taskkill /F /T /PID ${pid}`, { stdio: 'ignore' });
          }
        }
        await run.kill();
      } catch (error) {
        if (env['VERBOSE'] === 'true') {
          console.warn('Failed to kill interactive run during cleanup:', error);
        }
      }
    }
    this._interactiveRuns = [];

    // Kill any other spawned processes that are still running
    // それ以外に起動した子プロセスで、まだ動いているものを終了させる
    // 【補足】exitCode と signalCode の両方が null なら、まだ終了していないことを意味する。
    for (const child of this._spawnedProcesses) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          if (process.platform === 'win32' && child.pid) {
            execSync(`taskkill /F /T /PID ${child.pid}`, { stdio: 'ignore' });
          }
          child.kill('SIGKILL');
        } catch (error) {
          if (env['VERBOSE'] === 'true') {
            console.warn(
              'Failed to kill spawned process during cleanup:',
              error,
            );
          }
        }
      }
    }
    this._spawnedProcesses = [];

    if (
      process.env['REGENERATE_MODEL_GOLDENS'] === 'true' &&
      this.fakeResponsesPath
    ) {
      fs.copyFileSync(this.fakeResponsesPath, this.originalFakeResponsesPath!);
    }
    // Clean up test directory and home directory
    // テストディレクトリとホームディレクトリを片付ける
    if (this.testDir && !env['KEEP_OUTPUT']) {
      try {
        this._cleanDir(this.testDir);
      } catch (error) {
        // Ignore cleanup errors
        // 片付けのエラーは無視する
        if (env['VERBOSE'] === 'true' || env['CI'] === 'true') {
          console.warn('Cleanup warning (testDir):', (error as Error).message);
        }
      }
    }
    if (this.homeDir && !env['KEEP_OUTPUT']) {
      try {
        this._cleanDir(this.homeDir);
      } catch (error) {
        // Ignore cleanup errors
        // 片付けのエラーは無視する
        if (env['VERBOSE'] === 'true' || env['CI'] === 'true') {
          console.warn('Cleanup warning (homeDir):', (error as Error).message);
        }
      }
    }
  }

  // 【補足】CLI を疑似端末（PTY）上で対話モードとして起動する。
  // 通常の spawn（パイプ）では CLI が TTY でないと判定し非対話モードになるため、node-pty で本物の端末を模倣する。
  // 起動後、入力プロンプトのプレースホルダー文字列が表示されるまで（最大 30 秒）待ってから InteractiveRun を返す。
  async runInteractive(options?: {
    args?: string | string[];
    permissionMode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan';
    env?: Record<string, string | undefined>;
  }): Promise<InteractiveRun> {
    const permissionMode = options?.permissionMode ?? 'bypassPermissions';
    const { command, initialArgs } = this._getCommandAndArgs([
      `--permission-mode=${permissionMode}`,
    ]);
    const commandArgs = [...initialArgs];

    const envVars = this._getCleanEnv(options?.env);

    // node-pty on windows often needs these to spawn correctly
    // Windows の node-pty は、これらの環境変数がないと正しく起動できないことが多い
    if (process.platform === 'win32') {
      const windowsCriticalVars = [
        'SystemRoot',
        'COMSPEC',
        'windir',
        'PATHEXT',
        'TEMP',
        'TMP',
      ];
      for (const v of windowsCriticalVars) {
        if (process.env[v] && !envVars[v]) {
          envVars[v] = process.env[v]!;
        }
      }
    }

    const ptyOptions: pty.IPtyForkOptions = {
      name: 'xterm-color',
      cols: 80,
      rows: 80,
      cwd: this.testDir!,
      // 【補足】pty.spawn は値が string の環境変数しか受け付けないため、undefined の値を取り除いている。
      env: Object.fromEntries(
        Object.entries(envVars).filter(([, v]) => v !== undefined),
      ) as { [key: string]: string },
    };

    const executable = command === 'node' ? process.execPath : command;
    const ptyProcess = pty.spawn(executable, commandArgs, ptyOptions);

    const run = new InteractiveRun(ptyProcess);
    this._interactiveRuns.push(run);
    // Wait for the app to be ready
    // アプリの準備ができるまで待つ
    await run.expectText('  Type your message or @path/to/file', 30000);
    return run;
  }

  // 【補足】commandFn（例: /mcp コマンド送信など）を繰り返し実行し、predicateFn が true になるまで待つ。
  // timeout までに満たされなければ例外を投げる。poll() と違い、待つ間に毎回コマンドを再実行する点が異なる。
  async pollCommand(
    commandFn: () => Promise<void>,
    predicateFn: () => boolean,
    timeout: number = 30000,
    interval: number = 1000,
  ) {
    const startTime = Date.now();
    while (Date.now() - startTime < timeout) {
      await commandFn();
      // Give it a moment to process
      // 処理のために少し時間を置く
      await sleep(500);
      if (predicateFn()) {
        return;
      }
      await sleep(interval);
    }
    throw new Error(`pollCommand timed out after ${timeout}ms`);
  }
}

/**
 * Normalizes a path for cross-platform matching (replaces backslashes with forward slashes).
 * （日本語訳: クロスプラットフォームで比較できるよう、パス中のバックスラッシュをスラッシュに置き換える。）
 */
export function normalizePath(p: string | undefined): string | undefined {
  if (!p) return p;
  return p.replace(/\\/g, '/');
}
