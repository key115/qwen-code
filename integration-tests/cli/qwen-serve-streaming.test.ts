/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `qwen serve` daemon — streaming / multi-client / recovery integration.
 *
 * These tests fire real daemon prompts and observe the resulting SSE stream,
 * but the model side is backed by a local OpenAI-compatible fake server so
 * the suite can run without API keys. They cover five flows that unit tests
 * can't fully exercise:
 *
 *   1. Real `qwen --acp` child crash → daemon publishes `session_died`,
 *      removes the dead entry from the maps, and a subsequent
 *      `createOrAttachSession` for the same workspace spawns fresh.
 *   2. Two SSE subscribers + a tool that needs permission → both see
 *      the SAME `permission_request` event (cross-client fan-out);
 *      two concurrent votes resolve as 200/404 (first-responder wins).
 *   3. SSE consumer disconnects after seeing N events; reconnect with
 *      `Last-Event-ID: N` resumes the stream from id N+1 via the bus's
 *      replay ring.
 *   4. An admitted prompt keeps running with no SSE subscriber while the Todo
 *      Stop Guard performs its bounded continuations; a later subscriber
 *      replays each discrete status event.
 *   5. A same-host ACP child reads text outside the workspace only after the
 *      daemon permission request is approved, and never returns the content
 *      after rejection.
 *   6. Built-in text writes approved by the tool permission layer can commit
 *      outside the workspace without falling back to shell, while rejection
 *      still prevents the final ACP write and YOLO needs no second prompt.
 *
 * 日本語
 * `qwen serve` daemon — ストリーミング / 複数クライアント / 障害復旧の統合テスト。
 *
 * これらのテストは実際の daemon にプロンプトを送り、結果として流れる SSE ストリームを観測する。
 * ただしモデル側はローカルの OpenAI 互換の偽サーバーで代替しているため、API キー無しで実行できる。
 * 単体テストでは十分に確かめられない次のフローを扱う:
 *
 *   1. 実際の `qwen --acp` 子プロセスがクラッシュ → daemon が `session_died` を発行し、
 *      死んだエントリを管理用 Map から取り除き、同じワークスペースへの次の
 *      `createOrAttachSession` では新しい子プロセスが起動される。
 *   2. 2 つの SSE 購読者 + 許可が必要なツール → 両方が同一の `permission_request` イベントを受け取る
 *      （クライアント横断のファンアウト）。2 つの同時投票は 200/404 で決着する（最初に応答した側が勝つ）。
 *   3. SSE の購読者が N 件のイベントを見た後に切断し、`Last-Event-ID: N` で再接続すると、
 *      イベントバスのリプレイ用リングバッファから id N+1 以降が再開される。
 *   4. 受け付けられたプロンプトは、SSE 購読者が誰もいなくても、Todo Stop Guard が上限付きの継続
 *      （continuation）を行う間も実行され続ける。後から購読した側は個々のステータスイベントを再生できる。
 *   5. 同一ホストの ACP 子プロセスがワークスペース外のテキストを読めるのは daemon の許可要求が承認された後だけで、
 *      拒否された場合は内容を決して返さない。
 *   6. ツール許可レイヤーで承認された組み込みのテキスト書き込みは、シェルにフォールバックせずに
 *      ワークスペース外へ確定できる。一方、拒否すれば最終的な ACP 書き込みは防がれ、YOLO では 2 回目の確認は不要。
 *
 * 【補足】このファイルの役割: daemon を beforeAll で 1 つだけ起動し（ファイル全体で共有）、偽 OpenAI サーバー
 * （integration-tests/fake-openai-server.ts）の応答をメッセージ中のマーカー文字列で切り替えて、上記の各フローに
 * 加え、コンテキスト使用量の推定、ポーリング可能なターン結果（GET /session/:id/turns/:promptId）、
 * ターンエラー詳細なども検証する。SDK（@qwen-code/sdk の DaemonClient / parseSseStream）経由と生の fetch の両方を使う。
 * 共通ハーネス（./_daemon-harness.ts）はこのファイルの起動処理を後から切り出したもので、本ファイルは独自に spawn している。
 */
import { spawn, execSync, type ChildProcess } from 'node:child_process';
import {
  accessSync,
  constants,
  mkdirSync,
  mkdtempSync,
  existsSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  isPathWithinRoot,
  TURN_RESULT_TEXT_MAX_CHARS,
} from '@qwen-code/qwen-code-core';
import { DaemonClient, parseSseStream } from '@qwen-code/sdk';
import type { DaemonEvent, DaemonSessionSummary } from '@qwen-code/sdk';
import {
  isNonBlockingAccepted,
  type NonBlockingPromptAccepted,
} from '@qwen-code/sdk/daemon';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
// Match the rest of the integration suite: prefer `TEST_CLI_PATH`
// from `globalSetup.ts` (root `dist/cli.js` bundle), fall back to
// the per-package output for direct vitest invocations. See the same
// note in qwen-serve-routes.test.ts for full rationale.
// 統合テストの他ファイルに合わせ、`globalSetup.ts` が設定する `TEST_CLI_PATH`（ルートの `dist/cli.js` バンドル）を優先し、
// vitest を直接起動した場合はパッケージ単位のビルド出力にフォールバックする。
// 詳しい理由は qwen-serve-routes.test.ts の同じ注記を参照。
const CLI_BIN =
  process.env['TEST_CLI_PATH'] ??
  path.resolve(__dirname, '../../packages/cli/dist/index.js');
const TOKEN = 'streaming-integ-secret';
// The 10s production handshake budget is a desktop budget, not a shared-runner
// one: macOS E2E shards died on it in #11030 and reddened again in #11034.
// Match qwen-serve-routes.test.ts.
// 本番の 10 秒のハンドシェイク予算はデスクトップ向けであり、共有 CI ランナー向けではない:
// macOS の E2E シャードが #11030 でこれにより失敗し、#11034 で再び赤くなった。qwen-serve-routes.test.ts に合わせる。
const ACP_INITIALIZE_TIMEOUT_MS = 60_000;

// Windows: this suite shells out to `pgrep` / `kill -KILL` to simulate
// child-process crashes for the SIGKILL → `session_died` test, and those
// binaries are POSIX-only. A Windows-equivalent (`taskkill`) would need
// different test scaffolding.
//
// Container sandbox (QWEN_SANDBOX=docker/podman): the model side is a fake
// OpenAI server bound to the host's 127.0.0.1, but under the sandbox the
// daemon's `qwen --acp` child runs inside the container and cannot reach the
// host loopback — every prompt turn fails with "Connection error", so the
// permission fan-out and Last-Event-ID flows below never fire. (The host
// `pgrep -P` in the SIGKILL test can't see the in-container PID either.) Skip
// under any container sandbox, matching the existing qwen-serve-baseline /
// acp-integration / cron-tools precedent.
//
// 日本語
// Windows: このスイートは SIGKILL → `session_died` テストで子プロセスのクラッシュを模擬するために
// `pgrep` / `kill -KILL` を呼び出すが、これらは POSIX 専用のコマンドである。Windows 相当（`taskkill`）には
// 別のテスト基盤が必要になる。
//
// コンテナサンドボックス（QWEN_SANDBOX=docker/podman）: モデル側はホストの 127.0.0.1 で待ち受ける偽 OpenAI サーバーだが、
// サンドボックス下では daemon の `qwen --acp` 子プロセスがコンテナ内で動き、ホストのループバックに到達できない —
// すべてのプロンプトのターンが "Connection error" で失敗し、下の許可ファンアウトや Last-Event-ID のフローが発火しない。
// （SIGKILL テストでホストの `pgrep -P` からコンテナ内の PID も見えない。）既存の qwen-serve-baseline /
// acp-integration / cron-tools の前例に合わせ、どのコンテナサンドボックスでもスキップする。
// 【補足】describePOSIX は SKIP なら describe.skip、そうでなければ describe になる別名。
const SKIP =
  process.platform === 'win32' ||
  Boolean(
    process.env['QWEN_SANDBOX'] &&
      process.env['QWEN_SANDBOX']!.toLowerCase() !== 'false',
  );
const describePOSIX = SKIP ? describe.skip : describe;

// The base only has to sit outside both the workspace and the `/tmp` local-read
// root, so the test reads a genuinely external path. The real `$HOME` is
// excluded deliberately: cleanup lives in `afterAll`, so a Ctrl-C, `--bail`, or
// CI timeout leaks the fixture dir. `/var/tmp` leaks the same way — the leak is
// relocated somewhere harmless, not eliminated.
//
// 日本語
// 基準ディレクトリはワークスペースと `/tmp`（ローカル読み取りルート）の両方の外にあればよく、
// それによってテストは本当に外部のパスを読む。実際の `$HOME` は意図的に除外している: 後始末は `afterAll` にあるので、
// Ctrl-C・`--bail`・CI のタイムアウトでフィクスチャのディレクトリが残ってしまう。`/var/tmp` でも同様に残る —
// 漏れを無害な場所に移しているだけで、無くしたわけではない。
// 【補足】戻り値は外部読み書きテスト用の基準ディレクトリ。見つからなければ undefined（CI では例外）。
function findExternalReadBase(): string | undefined {
  if (SKIP) return undefined;
  const candidates = [
    // Escape hatch for images where /var/tmp is absent or read-only.
    // /var/tmp が無い、または読み取り専用のイメージ向けの逃げ道。
    process.env['QWEN_TEST_EXTERNAL_READ_BASE'],
    '/var/tmp',
  ].filter((value): value is string => Boolean(value));
  // Carry each rejection reason into the diagnostics below. A bare `catch {}`
  // here cannot tell "no /var/tmp on this image" (expected) from a bug in this
  // function (not expected), and the latter reads as a green skip.
  // 各候補を退けた理由を下の診断メッセージに持ち越す。素の `catch {}` だと、「このイメージに /var/tmp が無い」（想定内）と
  // 「この関数のバグ」（想定外）を区別できず、後者が成功扱いのスキップに見えてしまう。
  const rejections: string[] = [];
  for (const candidate of candidates) {
    try {
      const resolved = realpathSync(candidate);
      accessSync(resolved, constants.W_OK);
      if (
        isPathWithinRoot(resolved, realpathSync('/tmp')) ||
        isPathWithinRoot(resolved, realpathSync(REPO_ROOT))
      ) {
        rejections.push(`${candidate}: inside the /tmp read root or the repo`);
        continue;
      }
      return resolved;
    } catch (error) {
      rejections.push(`${candidate}: ${error}`);
    }
  }
  // Skipping is acceptable on a developer box, but on CI a silently disabled
  // security regression test is indistinguishable from a passing one. Fail
  // loudly instead and let the operator point QWEN_TEST_EXTERNAL_READ_BASE at
  // a writable directory outside both the workspace and the /tmp read root.
  // 開発者のマシンならスキップでも許容できるが、CI でセキュリティ退行テストが黙って無効化されると、
  // 合格と区別がつかない。代わりに大きな音で失敗させ、運用者に QWEN_TEST_EXTERNAL_READ_BASE を
  // ワークスペースと /tmp 読み取りルートの両方の外にある書き込み可能なディレクトリへ向けてもらう。
  const diagnostics = `no usable external-read fixture base (${rejections.join('; ')})`;
  if (process.env['CI']) {
    throw new Error(
      `${diagnostics}. Set QWEN_TEST_EXTERNAL_READ_BASE to a writable ` +
        'directory outside the repo and outside /tmp.',
    );
  }
  console.warn(
    `[qwen-serve-streaming] skipping external read tests: ${diagnostics}`,
  );
  return undefined;
}

const externalReadBase = findExternalReadBase();

// 【補足】promptNonBlocking の戻り値が「受付済み（accepted）」形式ならそれを、そうでなければ undefined を返す。
// Awaited<ReturnType<DaemonClient['promptNonBlocking']>> はメソッドの戻り値 Promise の中身の型を取り出す型演算。
function asAccepted(
  result: Awaited<ReturnType<DaemonClient['promptNonBlocking']>>,
): NonBlockingPromptAccepted | undefined {
  return isNonBlockingAccepted(result) ? result : undefined;
}

// 【補足】ファイル全体で共有する状態。pending* 系の変数は、各テストが偽モデルの応答を切り替えるために書き換える
// （例: pendingReadPath / pendingReadMarker を設定すると、そのマーカーを含むプロンプトで read_file を呼ばせる）。
let daemon: ChildProcess;
let port = 0;
let base = '';
let client: DaemonClient;
let fakeServer: FakeOpenAIServer;
let homeDir = '';
let externalReadDir = '';
let workspaceDir = '';
let pendingWritePath = '';
let pendingReadPath = '';
let pendingReadMarker = '';
let pendingReadSentinel = '';
let pendingExternalWritePath = '';
let pendingExternalWriteMarker = '';
let pendingExternalWriteSentinel = '';

// 【補足】偽モデルの応答ルール（送られてきた messages を JSON 文字列化してマーカーで分岐）:
// - context-estimates-e2e → 'ok' と固定の usage（prompt_tokens=7）を返す
// - todo-guard-e2e-<n> → まず todo_write で未完了の Todo を作り、以降は「未完了のまま」と返す（Stop Guard を誘発）
// - turn-error-provider-detail-e2e → プロバイダーのエラー JSON を本文に持つ error_finish チャンクを返す
// - turn-final-answer-boundary-e2e → 前置きテキスト + read_file → ツール結果後に最終回答
// - turn-result-truncation-e2e → 上限（TURN_RESULT_TEXT_MAX_CHARS）を 100 文字超える回答
// - fan-out / 外部書き込み / 外部読み取りの各マーカー → write_file / read_file のツール呼び出し
// - それ以外 → 'fake response complete'
// hasToolResult は「既にツール結果が会話に含まれているか」で、ツール呼び出し→結果→最終回答の 2 段階を制御する。
beforeAll(async () => {
  if (SKIP) return;
  fakeServer = await startFakeOpenAIServer(({ body }) => {
    const messages = JSON.stringify(body['messages'] ?? []);
    const hasToolResult =
      messages.includes('"role":"tool"') || messages.includes('"tool_call_id"');

    if (messages.includes('context-estimates-e2e')) {
      return {
        content: 'ok',
        usage: { prompt_tokens: 7, completion_tokens: 1, total_tokens: 8 },
      };
    }

    const guardMarker = messages.match(/todo-guard-e2e-\d+/g)?.at(-1);
    if (guardMarker) {
      const guardTodoId = `${guardMarker}-item`;
      if (!messages.includes(guardTodoId)) {
        return {
          toolCalls: [
            fakeToolCall('todo_write', {
              todos: [
                {
                  id: guardTodoId,
                  content: 'Keep this item unfinished for the guard test',
                  status: 'pending',
                },
              ],
            }),
          ],
        };
      }
      return { content: 'The test Todo remains unfinished.' };
    }

    // Gate out the memory-selection side query (its system prompt starts
    // with "You are selecting memories"): it replays the prompt text, so a
    // bare marker match would error it too and muddy the request count.
    // メモリ選択の副問い合わせ（システムプロンプトが "You are selecting memories" で始まる）を除外する:
    // それはプロンプト本文を再送するため、単純なマーカー一致だとそれまでエラーになり、リクエスト数が濁る。
    if (
      messages.includes('turn-error-provider-detail-e2e') &&
      !messages.includes('You are selecting memories')
    ) {
      // Reproduces the production failure shape: the gateway reports an
      // upstream overload as a single `error_finish` chunk whose content is
      // the provider's JSON error body instead of an HTTP error status.
      // 本番で起きた失敗の形を再現する: ゲートウェイが上流の過負荷を、HTTP のエラーステータスではなく、
      // 本文がプロバイダーの JSON エラーボディである単一の `error_finish` チャンクとして報告する。
      return {
        errorContent: JSON.stringify({
          error: {
            message:
              'The engine is currently overloaded, please try again later',
            type: 'engine_overloaded_error',
          },
        }),
      };
    }

    if (messages.includes('turn-final-answer-boundary-e2e')) {
      const toolCallId = 'call_turn_final_answer_boundary';
      if (!messages.includes(toolCallId)) {
        return {
          content: 'I will inspect the fixture first. ',
          toolCalls: [
            fakeToolCall(
              'read_file',
              {
                file_path: path.join(
                  workspaceDir,
                  'turn-final-answer-boundary.txt',
                ),
              },
              toolCallId,
            ),
          ],
        };
      }
      return { content: 'The strict final answer is 42.' };
    }

    if (messages.includes('turn-result-truncation-e2e')) {
      return { content: 'z'.repeat(TURN_RESULT_TEXT_MAX_CHARS + 100) };
    }

    if (pendingWritePath && messages.includes('fan-out') && !hasToolResult) {
      return {
        toolCalls: [
          fakeToolCall('write_file', {
            file_path: pendingWritePath,
            content: 'fan-out',
          }),
        ],
      };
    }

    if (
      pendingExternalWritePath &&
      pendingExternalWriteMarker &&
      messages.includes(pendingExternalWriteMarker)
    ) {
      if (!hasToolResult) {
        return {
          toolCalls: [
            fakeToolCall('write_file', {
              file_path: pendingExternalWritePath,
              content: pendingExternalWriteSentinel,
            }),
          ],
        };
      }
      return { content: 'external write completed' };
    }

    if (
      pendingReadPath &&
      pendingReadMarker &&
      messages.includes(pendingReadMarker)
    ) {
      if (!hasToolResult) {
        return {
          toolCalls: [
            fakeToolCall('read_file', {
              file_path: pendingReadPath,
            }),
          ],
        };
      }

      return {
        content: messages.includes(pendingReadSentinel)
          ? `external read observed: ${pendingReadSentinel}`
          : 'external read content not observed',
      };
    }

    return { content: 'fake response complete' };
  });
  // 【補足】隔離 HOME と（使えるなら）外部読み取り用ディレクトリ、ワークスペースを作る。
  // settings.json で Todo Stop Guard（未完了 Todo があるとターン終了を引き止める機能）と todo_write を有効化し、
  // フォローアップ提案を無効化する（余計なモデル呼び出しを避けるため）。
  homeDir = mkdtempSync(path.join(tmpdir(), 'qwen-serve-streaming-home-'));
  if (externalReadBase) {
    let candidateDir = '';
    try {
      candidateDir = mkdtempSync(
        path.join(externalReadBase, '.qwen-serve-external-read-'),
      );
      externalReadDir = realpathSync(candidateDir);
    } catch {
      if (candidateDir) {
        rmSync(candidateDir, { recursive: true, force: true });
      }
      externalReadDir = '';
    }
  }
  const qwenHome = path.join(homeDir, '.qwen');
  mkdirSync(qwenHome, { recursive: true });
  writeFileSync(
    path.join(qwenHome, 'settings.json'),
    JSON.stringify({
      experimental: { todoStopGuard: true },
      tools: { todoWrite: { enabled: true } },
      ui: { enableFollowupSuggestions: false },
    }),
  );
  workspaceDir = mkdtempSync(path.join(tmpdir(), 'qwen-serve-streaming-ws-'));
  writeFileSync(
    path.join(workspaceDir, 'turn-final-answer-boundary.txt'),
    '42',
  );
  daemon = spawn(
    process.execPath,
    [
      CLI_BIN,
      'serve',
      '--port',
      '0',
      '--token',
      TOKEN,
      '--hostname',
      '127.0.0.1',
      // Per #3803 §02 (1 daemon = 1 workspace), pin the bound
      // workspace so every `createOrAttachSession({ workspaceCwd })`
      // below matches. Without this the daemon inherits the test
      // runner's cwd (CI / IDE-launcher / direct vitest invocations
      // all differ) and every session create returns 400
      // workspace_mismatch — the SSE / permission / Last-Event-ID
      // tests below would all silently 404. A scratch workspace (not
      // the checkout) also keeps sessions hermetic: the daemon merges
      // the workspace's `.qwen/settings.json` into every session, and
      // a stray one on a shared runner (e.g. a `tools.sandbox` mode or a
      // disabled `tools.todoWrite` setting) silently breaks
      // the Stop Guard flow below.
      // #3803 §02（1 daemon = 1 ワークスペース）に従い、バインドするワークスペースを固定して、下のすべての
      // `createOrAttachSession({ workspaceCwd })` が一致するようにする。これが無いと daemon はテストランナーの cwd を
      // 引き継ぎ（CI / IDE ランチャー / vitest 直接起動でそれぞれ異なる）、すべてのセッション作成が
      // 400 workspace_mismatch を返す — 下の SSE / 許可 / Last-Event-ID のテストがすべて黙って 404 になる。
      // チェックアウトではなく使い捨てのワークスペースにすることでセッションの密閉性も保てる: daemon はワークスペースの
      // `.qwen/settings.json` をすべてのセッションにマージするので、共有ランナー上に紛れ込んだ設定
      // （例: `tools.sandbox` モードや `tools.todoWrite` の無効化）があると、下の Stop Guard のフローが黙って壊れる。
      '--workspace',
      workspaceDir,
      // Streaming contracts, not host-load admission, are under test
      // here. Keep a shared runner's real load out of session creation.
      // ここで検証するのはストリーミングの契約であり、ホスト負荷による受付制御（load admission）ではない。
      // 共有ランナーの実際の負荷がセッション作成に影響しないようにする。
      '--no-load-admission',
      '--initialize-timeout-ms',
      String(ACP_INITIALIZE_TIMEOUT_MS),
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      // 【補足】親の環境変数からプロキシ設定だけを除いて引き継ぎ、HOME 等を隔離値で上書きする。
      // QWEN_ACP_LOCAL_READ_ROOTS を空にして、ワークスペース外の読み取りは常に許可要求を経由させる【推測】。
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([key]) => !/^(https?|all)_proxy$/i.test(key),
          ),
        ),
        HOME: homeDir,
        QWEN_HOME: path.join(homeDir, '.qwen'),
        QWEN_ACP_LOCAL_READ_ROOTS: '',
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
        OPENAI_API_KEY: 'fake-key',
        OPENAI_BASE_URL: fakeServer.baseUrl,
        OPENAI_MODEL: 'fake-model',
        QWEN_MODEL: 'fake-model',
      },
    },
  );
  port = await new Promise<number>((resolve, reject) => {
    let buf = '';
    // Capture the timeout handle so we can clear it on success — an
    // un-cleared 10s timer outlives the spawn promise and keeps the
    // vitest event loop alive past the test, manifesting as
    // intermittent flakes on slow CI.
    // 成功時に解除できるようタイムアウトのハンドルを保持する — 解除されない 10 秒タイマーは spawn の Promise より長生きし、
    // テスト終了後も vitest のイベントループを生かし続け、遅い CI で断続的な不安定さとして現れる。
    // 【補足】stdout の「listening on http://127.0.0.1:<port>」からポート番号を取り出して resolve する。
    const bootTimer = setTimeout(
      () => reject(new Error('daemon boot timeout')),
      10_000,
    );
    const onData = (chunk: Buffer) => {
      buf += chunk.toString();
      const m = buf.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        daemon.stdout?.off('data', onData);
        clearTimeout(bootTimer);
        resolve(Number(m[1]));
      }
    };
    daemon.stdout!.on('data', onData);
    daemon.once('exit', (c) => {
      clearTimeout(bootTimer);
      reject(new Error(`daemon exited with ${c}`));
    });
  });
  base = `http://127.0.0.1:${port}`;
  client = new DaemonClient({ baseUrl: base, token: TOKEN });
}, 30_000);

afterAll(async () => {
  if (!SKIP && daemon && daemon.exitCode === null) {
    daemon.kill('SIGTERM');
    await new Promise((r) => daemon.once('exit', r));
  }
  await fakeServer?.close();
  if (homeDir) {
    rmSync(homeDir, { recursive: true, force: true });
  }
  if (externalReadDir) {
    rmSync(externalReadDir, { recursive: true, force: true });
  }
  if (workspaceDir) {
    rmSync(workspaceDir, { recursive: true, force: true });
  }
}, 15_000);

/** Open an authenticated SSE stream and yield parsed frames. （認証付きで SSE ストリームを開き、解析したフレームを順に yield する） */
// 【補足】async function* は非同期ジェネレーター（for await で 1 件ずつ取り出せる）。lastEventId を指定すると
// Last-Event-ID ヘッダーを付け、そのイベント ID より後から再開（リプレイ）させる。
async function* sseFrames(
  sessionId: string,
  opts: { signal?: AbortSignal; lastEventId?: number } = {},
): AsyncGenerator<DaemonEvent> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${TOKEN}`,
    Accept: 'text/event-stream',
  };
  if (opts.lastEventId !== undefined) {
    headers['Last-Event-ID'] = String(opts.lastEventId);
  }
  const res = await fetch(`${base}/session/${sessionId}/events`, {
    headers,
    signal: opts.signal,
  });
  if (!res.ok) throw new Error(`SSE open failed: ${res.status}`);
  // Forward the abort signal into parseSseStream so a post-connect
  // abort stops iteration immediately. Without this, the parser
  // stays parked on `reader.read()` until the upstream actually
  // closes — fine for happy-path tests but flaky for any test that
  // wants to abort mid-stream.
  // 中断シグナル（AbortSignal）を parseSseStream に渡し、接続後の中断で反復が即座に止まるようにする。
  // これが無いと、パーサーは上流が実際に閉じるまで `reader.read()` で待ち続ける —
  // 正常系のテストなら問題ないが、ストリームの途中で中断したいテストでは不安定になる。
  yield* parseSseStream(res.body!, opts.signal);
}

// 【補足】GET /session/:id/turns/:promptId でターンの状態（state / resultText / stopReason 等）を取得する。
// 2xx 以外は { status } だけを返す（ポーリング中の一時的な失敗を例外にしないため）。
async function turnStatus(
  sessionId: string,
  promptId: string,
): Promise<Record<string, unknown>> {
  const response = await fetch(
    `${base}/session/${sessionId}/turns/${promptId}`,
    { headers: { Authorization: `Bearer ${TOKEN}` } },
  );
  if (!response.ok) return { status: response.status };
  return (await response.json()) as Record<string, unknown>;
}

describePOSIX('qwen serve — context usage estimates', () => {
  // 【補足】プロバイダーが報告する usage（7 トークン）は totalTokens としてそのまま使い（isEstimated=false）、
  // 内訳（breakdown）のメッセージ・システムプロンプト・組み込みツールは独自推定値を保つことを検証する。
  // プロバイダー値が推定より小さくても内訳を潰さず、「未帰属（unattributed）」項目も作らないこと。
  it('preserves message and overhead estimates above provider usage', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: workspaceDir,
      sessionScope: 'thread',
    });
    try {
      const accepted = asAccepted(
        await client.promptNonBlocking(session.sessionId, {
          prompt: [
            { type: 'text', text: 'context-estimates-e2e'.padEnd(772, 'x') },
          ],
        }),
      );
      expect(accepted).toBeDefined();
      if (!accepted) return;
      await expect
        .poll(() => turnStatus(session.sessionId, accepted.promptId), {
          timeout: 30_000,
        })
        .toMatchObject({ state: 'completed', resultText: 'ok' });

      const status = await client.sessionContextUsage(session.sessionId, {
        detail: true,
      });
      expect(status.usage.totalTokens).toBe(7);
      expect(status.usage.isEstimated).toBe(false);
      expect(status.usage.breakdown.messages).toBeGreaterThanOrEqual(193);
      expect(status.usage.breakdown.systemPrompt).toBeGreaterThan(7);
      expect(status.usage.builtinTools.some((tool) => tool.tokens > 7)).toBe(
        true,
      );
      expect(status.usage.breakdown).not.toHaveProperty('unattributed');
      expect(status.formattedText).not.toContain('Unattributed');
    } finally {
      await client.closeSession(session.sessionId).catch(() => undefined);
    }
  }, 60_000);
});

describePOSIX('qwen serve — pollable turn results', () => {
  // 【補足】ツール呼び出しを挟むターンで、ターン結果の resultText がツール前の前置き文を含まず、
  // ツール後の最終回答だけになることを検証する（yolo なので read_file は自動許可）。
  it('returns only the final parent answer after a tool boundary', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: workspaceDir,
      sessionScope: 'thread',
    });
    await client.setSessionApprovalMode(session.sessionId, 'yolo');
    try {
      const accepted = asAccepted(
        await client.promptNonBlocking(session.sessionId, {
          prompt: [{ type: 'text', text: 'turn-final-answer-boundary-e2e' }],
        }),
      );
      expect(accepted).toBeDefined();
      if (!accepted) return;

      await expect
        .poll(() => turnStatus(session.sessionId, accepted.promptId), {
          timeout: 30_000,
        })
        .toMatchObject({
          state: 'completed',
          stopReason: 'end_turn',
          resultText: 'The strict final answer is 42.',
        });
    } finally {
      await client.closeSession(session.sessionId).catch(() => undefined);
    }
  }, 60_000);

  // 【補足】上限を超える回答では resultTruncated: true と安定した結果コード RESULT_TEXT_TRUNCATED が返り、
  // resultText がちょうど上限文字数に切り詰められることを検証する。
  it('reports truncation through the stable result code', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: workspaceDir,
      sessionScope: 'thread',
    });
    try {
      const accepted = asAccepted(
        await client.promptNonBlocking(session.sessionId, {
          prompt: [{ type: 'text', text: 'turn-result-truncation-e2e' }],
        }),
      );
      expect(accepted).toBeDefined();
      if (!accepted) return;

      await expect
        .poll(() => turnStatus(session.sessionId, accepted.promptId), {
          timeout: 30_000,
        })
        .toMatchObject({
          state: 'completed',
          resultTruncated: true,
          resultCode: 'RESULT_TEXT_TRUNCATED',
        });
      const status = await turnStatus(session.sessionId, accepted.promptId);
      expect(status['resultText']).toHaveLength(TURN_RESULT_TEXT_MAX_CHARS);
    } finally {
      await client.closeSession(session.sessionId).catch(() => undefined);
    }
  }, 60_000);

  // 【補足】完了したターンの結果が、セッションを閉じて再ロードした後も turns API から読めることを検証する。
  it('reads a settled result after a normal Session reload', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: workspaceDir,
      sessionScope: 'thread',
    });
    try {
      const accepted = asAccepted(
        await client.promptNonBlocking(session.sessionId, {
          prompt: [{ type: 'text', text: 'turn-result-reload-e2e' }],
        }),
      );
      expect(accepted).toBeDefined();
      if (!accepted) return;

      await expect
        .poll(() => turnStatus(session.sessionId, accepted.promptId), {
          timeout: 30_000,
        })
        .toMatchObject({
          state: 'completed',
          stopReason: 'end_turn',
          resultText: 'fake response complete',
        });

      await client.closeSession(session.sessionId);
      await client.loadSession(session.sessionId, {
        workspaceCwd: workspaceDir,
      });
      await expect
        .poll(() => turnStatus(session.sessionId, accepted.promptId), {
          timeout: 30_000,
        })
        .toMatchObject({
          state: 'completed',
          stopReason: 'end_turn',
          resultText: 'fake response complete',
        });
    } finally {
      await client.closeSession(session.sessionId).catch(() => undefined);
    }
  }, 60_000);
});

describePOSIX('qwen serve — turn_error provider detail', () => {
  // 【補足】プロバイダーが error_finish チャンクでエラー JSON を返したとき、SSE の turn_error イベントの message に
  // プロバイダーの元メッセージがそのまま入ることを検証する。数値のエラーコードが無いのでレート制限リトライは発生せず、
  // モデルへのリクエストがちょうど 1 回で終わることも確認する。
  it('publishes the provider message as the turn_error message', async () => {
    const marker = 'turn-error-provider-detail-e2e';
    const session = await client.createOrAttachSession({
      workspaceCwd: workspaceDir,
      sessionScope: 'thread',
    });

    const events: DaemonEvent[] = [];
    const ac = new AbortController();
    let promptId: string | undefined;
    const subscriber = (async () => {
      try {
        for await (const event of sseFrames(session.sessionId, {
          signal: ac.signal,
        })) {
          events.push(event);
          const data = event.data as { promptId?: string } | undefined;
          if (event.type === 'turn_error' && data?.promptId === promptId) {
            break;
          }
        }
      } catch {
        /* aborted */
        // 中断された（AbortController による意図的な中断なので無視する）
      }
    })();

    const requestStart = fakeServer.requests.length;
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const accepted = asAccepted(
        await client.promptNonBlocking(session.sessionId, {
          prompt: [{ type: 'text', text: marker }],
        }),
      );
      expect(accepted).toBeDefined();
      if (!accepted) return;
      promptId = accepted.promptId;

      const findTurnError = () =>
        events.find((event) => {
          if (event.type !== 'turn_error') return false;
          const data = event.data as { promptId?: string } | undefined;
          return data?.promptId === promptId;
        });
      await expect.poll(findTurnError, { timeout: 30_000 }).toBeDefined();

      const data = findTurnError()!.data as { message?: string };
      expect(data.message).toBe(
        'The engine is currently overloaded, please try again later',
      );
      // The JSON error body carries no numeric code, so no rate-limit retry
      // fires: the turn must fail after exactly one model request. The
      // memory-selection side query also carries the marker text (it replays
      // the prompt), so exclude it from the count the same way the fake
      // server callback does.
      // JSON エラーボディには数値コードが無いので、レート制限のリトライは発火しない: ターンはモデルへの
      // リクエストがちょうど 1 回の後に失敗しなければならない。メモリ選択の副問い合わせもマーカー文字列を含む
      // （プロンプトを再送する）ので、偽サーバーのコールバックと同じ方法で集計から除外する。
      const modelRequests = fakeServer.requests
        .slice(requestStart)
        .map((request) => JSON.stringify(request.body['messages'] ?? []))
        .filter(
          (messages) =>
            messages.includes(marker) &&
            !messages.includes('You are selecting memories'),
        );
      expect(modelRequests).toHaveLength(1);
    } finally {
      ac.abort();
      await subscriber;
      await client.closeSession(session.sessionId).catch(() => undefined);
    }
  }, 60_000);
});

describePOSIX('qwen serve — child-crash recovery (real SIGKILL)', () => {
  // 【補足】子プロセス（qwen --acp）を SIGKILL で強制終了し、daemon が session_died を SSE で通知すること、
  // セッション一覧から死んだセッションが消えること、次の createOrAttachSession が新しいセッションを作る
  // （死骸を再利用しない）ことを検証する。
  it('publishes session_died after the qwen --acp child is SIGKILL-ed', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: workspaceDir,
    });

    // Find the daemon's direct `--acp` child PID.
    // daemon の直接の子である `--acp` プロセスの PID を探す。
    const childPids = execSync(`pgrep -P ${daemon.pid} -f "qwen.*--acp"`, {
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .filter(Boolean);
    expect(childPids.length).toBeGreaterThanOrEqual(1);

    const ac = new AbortController();
    const collected: DaemonEvent[] = [];
    let consumerError: unknown;
    // 【補足】SSE 接続が確立したら resolve される Promise を手作りする（resolve/reject を外へ取り出す定番パターン）。
    // `let x!: T` の `!` は「代入前に使わない」ことをコンパイラに約束する明確な代入アサーション（definite assignment）。
    let resolveSseOpen!: () => void;
    let rejectSseOpen!: (err: unknown) => void;
    const sseOpen = new Promise<void>((resolve, reject) => {
      resolveSseOpen = resolve;
      rejectSseOpen = reject;
    });
    const consumer = (async () => {
      try {
        for await (const e of client.subscribeEvents(session.sessionId, {
          signal: ac.signal,
          onSseStreamAccepted: () => resolveSseOpen(),
        })) {
          collected.push(e);
          if (e.type === 'session_died') break;
        }
      } catch (err) {
        // Before the stream opens this surfaces the real failure (e.g. a
        // 404 for a dead session) through `await sseOpen` instead of
        // hanging until the test timeout; once the promise has settled
        // the reject is a no-op. A post-open transport failure would
        // otherwise be discarded, so record it for the check below — but
        // not the deliberate abort the happy path ends the stream with.
        // ストリームが開く前なら、本当の失敗（例: 死んだセッションへの 404）を、テストのタイムアウトまで
        // ハングさせずに `await sseOpen` 経由で表に出す。Promise が確定済みなら reject は何もしない。
        // 開いた後の通信失敗はそのままだと捨てられてしまうので、下のチェック用に記録する —
        // ただし正常系がストリームを終わらせるための意図的な中断は除く。
        rejectSseOpen(err);
        if (!ac.signal.aborted) consumerError = err;
      }
    })();

    // Killing before the subscription is registered loses the event: the
    // daemon removes the session from its maps when it publishes
    // `session_died`, so a late connect 404s, and a fresh subscriber gets
    // no replay without `Last-Event-ID`. Wait for the stream to open.
    // 購読が登録される前に kill するとイベントを取り逃がす: daemon は `session_died` を発行した時点で
    // セッションを管理 Map から取り除くので、遅れた接続は 404 になり、新しい購読者は `Last-Event-ID` 無しでは
    // リプレイを受け取れない。ストリームが開くのを待つ。
    await sseOpen;

    // Kill the child outright.
    // 子プロセスを即座に強制終了する。
    for (const pid of childPids) {
      try {
        execSync(`kill -KILL ${pid}`);
      } catch {
        /* already gone */
        // 既に終了している（無視する）
      }
    }

    // Wait up to 5s for the daemon to detect + publish session_died.
    // daemon が検出して session_died を発行するまで最大 5 秒待つ。
    const deadline = Date.now() + 5000;
    while (
      Date.now() < deadline &&
      !collected.some((e) => e.type === 'session_died')
    ) {
      await new Promise((r) => setTimeout(r, 100));
    }
    ac.abort();
    await consumer;

    const died = collected.find((e) => e.type === 'session_died');
    if (!died) {
      // Fail with the real cause, not "expected undefined to be defined":
      // a post-handshake transport failure was captured in the consumer,
      // and anything else means the stream ended (or stayed silent)
      // without the event.
      // 「undefined が定義されていることを期待した」ではなく本当の原因で失敗させる:
      // ハンドシェイク後の通信失敗は consumer で捕捉済みであり、それ以外はイベント無しで
      // ストリームが終わった（または沈黙した）ことを意味する。
      const events = collected.map((e) => e.type).join(', ') || 'none';
      throw (
        consumerError ??
        new Error(`SSE stream ended without session_died (events: ${events})`)
      );
    }
    expect(died).toBeDefined();
    expect((died?.data as { sessionId?: string })?.sessionId).toBe(
      session.sessionId,
    );

    // Listing must NOT show the dead session.
    // 一覧には死んだセッションが現れてはならない。
    const remaining = await client.listWorkspaceSessions(workspaceDir);
    // Explicit `s` type for resilience against a stale dist .d.ts
    // in the reviewer's tsc env (see same note in routes.test.ts).
    // レビュアーの tsc 環境にある古い dist の .d.ts に対する耐性のため、`s` の型を明示する（routes.test.ts の同じ注記を参照）。
    expect(
      remaining.find(
        (s: DaemonSessionSummary) => s.sessionId === session.sessionId,
      ),
    ).toBeUndefined();

    // Retry must spawn fresh, not reuse the corpse.
    // 再試行では死骸を再利用せず、新しく起動しなければならない。
    const fresh = await client.createOrAttachSession({
      workspaceCwd: workspaceDir,
    });
    expect(fresh.sessionId).not.toBe(session.sessionId);
    expect(fresh.attached).toBe(false);
  }, 60_000);
});

describePOSIX('qwen serve — multi-client first-responder permission', () => {
  // 【補足】2 つの SSE 購読者が同じ requestId の permission_request を受け取り（ファンアウト）、
  // 同時に 2 票（POST /permission/:requestId）を投じると片方だけが勝つ（first-responder wins）ことを検証する。
  // 複数クライアント（例: デスクトップとモバイル）が同時に承認しても二重処理されないための保証。
  it('fans out permission_request to both subscribers; only one vote wins', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: workspaceDir,
    });

    // Pin the session to `default` approval mode. The ACP child
    // inherits the host's user-level settings — a developer machine
    // with `approvalMode: yolo` auto-approves the write below, no
    // permission_request ever fires, and this test fails only
    // locally. CI passes because its HOME has no user settings.
    // セッションを `default` 承認モードに固定する。ACP 子プロセスはホストのユーザーレベル設定を継承する —
    // `approvalMode: yolo` の開発者マシンでは下の書き込みが自動承認されて permission_request が一切発火せず、
    // このテストはローカルでだけ失敗する。CI は HOME にユーザー設定が無いので通る。
    await client.setSessionApprovalMode(session.sessionId, 'default');

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const seen1: DaemonEvent[] = [];
    const seen2: DaemonEvent[] = [];
    const sub1 = (async () => {
      try {
        for await (const e of sseFrames(session.sessionId, {
          signal: ac1.signal,
        })) {
          seen1.push(e);
          if (e.type === 'permission_resolved') break;
        }
      } catch {
        /* aborted */
        // 中断された（AbortController による意図的な中断なので無視する）
      }
    })();
    const sub2 = (async () => {
      try {
        for await (const e of sseFrames(session.sessionId, {
          signal: ac2.signal,
        })) {
          seen2.push(e);
          if (e.type === 'permission_resolved') break;
        }
      } catch {
        /* aborted */
        // 中断された（AbortController による意図的な中断なので無視する）
      }
    })();
    // Let the subscribers register before firing the prompt.
    // プロンプトを送る前に購読者が登録されるのを待つ。
    await new Promise((r) => setTimeout(r, 200));

    const tmp = `/tmp/qwen-serve-mc-${Date.now()}.txt`;
    pendingWritePath = tmp;
    let promptTask: Promise<unknown> | undefined;
    try {
      promptTask = client.prompt(session.sessionId, {
        prompt: [
          {
            type: 'text',
            text: `Please create a file at ${tmp} with contents "fan-out". After the tool runs, stop.`,
          },
        ],
      });

      // Wait for both subscribers to see permission_request.
      // 両方の購読者が permission_request を見るまで待つ。
      const t0 = Date.now();
      let req1: DaemonEvent | undefined;
      let req2: DaemonEvent | undefined;
      while (Date.now() - t0 < 30_000 && (!req1 || !req2)) {
        req1 = req1 ?? seen1.find((e) => e.type === 'permission_request');
        req2 = req2 ?? seen2.find((e) => e.type === 'permission_request');
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(req1).toBeDefined();
      expect(req2).toBeDefined();
      const data1 = req1!.data as {
        requestId: string;
        options: Array<{ optionId: string; kind: string }>;
      };
      const data2 = req2!.data as { requestId: string };
      expect(data1.requestId).toBe(data2.requestId);

      const optionId =
        data1.options.find((o) => o.kind === 'allow_once')?.optionId ??
        data1.options[0]?.optionId;

      // Race two concurrent votes — exactly one should win.
      // 2 つの同時投票を競わせる — ちょうど 1 つだけが勝つはず。
      const [voteA, voteB] = await Promise.all([
        fetch(`${base}/permission/${data1.requestId}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${TOKEN}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ outcome: { outcome: 'selected', optionId } }),
        }),
        fetch(`${base}/permission/${data1.requestId}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${TOKEN}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ outcome: { outcome: 'selected', optionId } }),
        }),
      ]);
      // 【補足】勝った票は 200、負けた票は「既に解決済みで要求が存在しない」ため 404 になる。
      expect([voteA.status, voteB.status].sort()).toEqual([200, 404]);

      // Wait for the prompt to complete (either succeed or time out).
      // プロンプトの完了を待つ（成功するかタイムアウトするかのどちらか）。
      await Promise.race([
        promptTask.catch(() => undefined),
        new Promise((r) => setTimeout(r, 30_000)),
      ]);
    } finally {
      // The race above tolerates the turn still running (slow model).
      // But ABANDONING an in-flight turn wedges the shared session: if
      // the model asks for a SECOND permission after the allow_once
      // vote, nobody is left to answer it, the pending request blocks
      // the turn forever, and the per-session prompt FIFO holds every
      // later prompt behind it — the Last-Event-ID resume test below
      // then times out waiting for a turn_complete that never comes
      // (the exact 60s × 3-retry hang from the 2026-06-12 nightly).
      // Cancel the active prompt so the session is clean for the next
      // test; harmless when the turn already finished.
      //
      // 日本語
      // 上の race はターンがまだ実行中（遅いモデル）であることを許容している。しかし実行中のターンを
      // 放置すると共有セッションが詰まる: allow_once の投票の後にモデルが 2 回目の許可を求めると、
      // 応答する者が誰もおらず、保留中の要求がターンを永遠にブロックし、セッションごとのプロンプト FIFO が
      // 以降のプロンプトをすべてその後ろに留める — その結果、下の Last-Event-ID 再開テストが来ない turn_complete を
      // 待ってタイムアウトする（2026-06-12 の nightly で起きた 60 秒 × 3 回リトライのハングそのもの）。
      // 次のテストのためにセッションをきれいにするよう、実行中のプロンプトをキャンセルする。
      // ターンが既に終わっていれば害はない。
      await client.cancel(session.sessionId).catch(() => undefined);
      if (promptTask) {
        await Promise.race([
          promptTask.catch(() => undefined),
          new Promise((r) => setTimeout(r, 5_000)),
        ]);
      }
      ac1.abort();
      ac2.abort();
      await Promise.all([sub1, sub2]);
      rmSync(tmp, { force: true });
      pendingWritePath = '';
    }
  }, 90_000);
});

describePOSIX('qwen serve — same-host external text reads', () => {
  // 【補足】ワークスペース外のファイルを read_file で読ませ、許可要求に decision（allow_once / reject_once）で応答する共通手順。
  // 1. 外部ディレクトリに sentinel（目印文字列）入りのファイルを書き、pending* 変数で偽モデルに read_file を指示させる。
  // 2. SSE を購読し、対象ファイルへの read_file の permission_request が来たら decision で応答する。
  // 3. 許可時: モデルへのリクエストが 2 回以上（ツール結果付きの再送あり）で、sentinel がモデルに届き、回答にも現れる。
  //    拒否時: モデルへのリクエストは 1 回だけ、sentinel はどこにも現れず、tool_call_update が failed になる。
  // finally でキャンセル・購読停止・セッション終了・共有変数のリセット・ファイル削除を行う。
  async function runExternalRead(
    decision: 'allow_once' | 'reject_once',
  ): Promise<void> {
    const suffix = `${decision}-${Date.now()}`;
    const marker = `external-read-${suffix}`;
    const sentinel = `external-read-sentinel-${suffix}`;
    const externalPath = path.join(externalReadDir, 'outside-workspace.txt');
    writeFileSync(externalPath, sentinel);
    pendingReadPath = externalPath;
    pendingReadMarker = marker;
    pendingReadSentinel = sentinel;

    const session = await client.createOrAttachSession({
      // The daemon is bound to `workspaceDir` by `beforeAll`, so any other
      // value is rejected with 400 Workspace mismatch. The read under test is
      // external because `externalReadDir` sits outside this workspace, not
      // because the session claims a wider one.
      // daemon は `beforeAll` で `workspaceDir` にバインドされているので、それ以外の値は 400 Workspace mismatch で拒否される。
      // テスト対象の読み取りが「外部」なのは `externalReadDir` がこのワークスペースの外にあるからであり、
      // セッションがより広いワークスペースを主張しているからではない。
      workspaceCwd: workspaceDir,
      sessionScope: 'thread',
    });
    await client.setSessionApprovalMode(session.sessionId, 'default');

    const events: DaemonEvent[] = [];
    const ac = new AbortController();
    let promptId: string | undefined;
    const subscriber = (async () => {
      try {
        for await (const event of sseFrames(session.sessionId, {
          signal: ac.signal,
        })) {
          events.push(event);
          const data = event.data as { promptId?: string } | undefined;
          if (event.type === 'turn_complete' && data?.promptId === promptId) {
            break;
          }
        }
      } catch {
        /* aborted */
        // 中断された（AbortController による意図的な中断なので無視する）
      }
    })();
    const findReadPermission = () =>
      events.find((event) => {
        if (event.type !== 'permission_request') return false;
        const data = event.data as {
          toolCall?: {
            rawInput?: { file_path?: string };
            _meta?: { toolName?: string };
          };
        };
        return (
          data.toolCall?._meta?.toolName === 'read_file' &&
          data.toolCall.rawInput?.file_path === externalPath
        );
      });

    const requestStart = fakeServer.requests.length;
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const accepted = asAccepted(
        await client.promptNonBlocking(session.sessionId, {
          prompt: [{ type: 'text', text: marker }],
        }),
      );
      expect(accepted).toBeDefined();
      if (!accepted) return;
      promptId = accepted.promptId;

      await expect.poll(findReadPermission, { timeout: 30_000 }).toBeDefined();
      const permission = findReadPermission();
      const permissionData = permission!.data as {
        requestId: string;
        options: Array<{ optionId: string; kind: string }>;
      };
      const optionId = permissionData.options.find(
        (option) => option.kind === decision,
      )?.optionId;
      expect(optionId).toBeDefined();
      expect(
        await client.respondToPermission(permissionData.requestId, {
          outcome: { outcome: 'selected', optionId: optionId! },
        }),
      ).toBe(true);

      await expect
        .poll(
          () =>
            events.some((event) => {
              const data = event.data as { promptId?: string } | undefined;
              return (
                event.type === 'turn_complete' && data?.promptId === promptId
              );
            }),
          { timeout: 30_000 },
        )
        .toBe(true);

      const modelRequests = fakeServer.requests
        .slice(requestStart)
        .map((request) => JSON.stringify(request.body['messages'] ?? []))
        .filter((messages) => messages.includes(marker));

      const serializedEvents = JSON.stringify(events);
      if (decision === 'allow_once') {
        expect(modelRequests.length).toBeGreaterThanOrEqual(2);
        expect(
          modelRequests.some((messages) => messages.includes(sentinel)),
        ).toBe(true);
        expect(serializedEvents).toContain(
          `external read observed: ${sentinel}`,
        );
      } else {
        expect(modelRequests).toHaveLength(1);
        expect(
          modelRequests.every((messages) => !messages.includes(sentinel)),
        ).toBe(true);
        expect(
          events.some((event) => {
            if (event.type !== 'session_update') return false;
            const data = event.data as {
              update?: { sessionUpdate?: string; status?: string };
            };
            return (
              data.update?.sessionUpdate === 'tool_call_update' &&
              data.update.status === 'failed'
            );
          }),
        ).toBe(true);
        // The failed `tool_call_update` above and the sentinel absence below
        // carry the whole meaning. Asserting the user-facing rejection copy
        // would fail on a wording change or a non-English locale for reasons
        // unrelated to the capability under test.
        // 上の failed の `tool_call_update` と下の sentinel 不在が意味のすべてを担う。ユーザー向けの拒否文言まで
        // 検証すると、文言変更や英語以外のロケールなど、テスト対象の機能と無関係な理由で失敗してしまう。
        expect(serializedEvents).not.toContain(sentinel);
      }
    } finally {
      await client.cancel(session.sessionId).catch(() => undefined);
      ac.abort();
      await subscriber;
      await client.closeSession(session.sessionId).catch(() => undefined);
      pendingReadPath = '';
      pendingReadMarker = '';
      pendingReadSentinel = '';
      rmSync(externalPath, { force: true });
    }
  }

  // 【補足】外部読み取り用ディレクトリが用意できない環境ではスキップし、許可→拒否の順に両方のケースを検証する。
  it('returns approved content and withholds rejected content', async (ctx) => {
    if (!externalReadDir) {
      ctx.skip('no writable fixture root outside the workspace and /tmp');
    }
    await runExternalRead('allow_once');
    await runExternalRead('reject_once');
  }, 150_000);
});

describePOSIX('qwen serve — same-host external built-in text writes', () => {
  // 【補足】ワークスペース外への write_file を mode（allow_once / reject_once / yolo）で検証する共通手順。
  // - allow_once / yolo: ファイルが sentinel の内容で作られ、tool_call_update が completed になる。
  // - reject_once: ファイルは作られず、モデルへのリクエストは 1 回だけ、tool_call_update が failed になる。
  // - yolo: permission_request が一度も出ない（2 回目の確認が不要）。
  // - どのモードでもシェルツールへのフォールバック（"toolName":"shell"）が起きないこと。
  async function runExternalWrite(
    mode: 'allow_once' | 'reject_once' | 'yolo',
  ): Promise<void> {
    const suffix = `${mode}-${Date.now()}`;
    const marker = `external-write-${suffix}`;
    const sentinel = `external-write-sentinel-${suffix}`;
    const externalPath = path.join(externalReadDir, `${suffix}.txt`);
    pendingExternalWritePath = externalPath;
    pendingExternalWriteMarker = marker;
    pendingExternalWriteSentinel = sentinel;

    const session = await client.createOrAttachSession({
      workspaceCwd: workspaceDir,
      sessionScope: 'thread',
    });
    await client.setSessionApprovalMode(
      session.sessionId,
      mode === 'yolo' ? 'yolo' : 'default',
    );

    const events: DaemonEvent[] = [];
    const ac = new AbortController();
    let promptId: string | undefined;
    const subscriber = (async () => {
      try {
        for await (const event of sseFrames(session.sessionId, {
          signal: ac.signal,
        })) {
          events.push(event);
          const data = event.data as { promptId?: string } | undefined;
          if (event.type === 'turn_complete' && data?.promptId === promptId) {
            break;
          }
        }
      } catch {
        /* aborted */
        // 中断された（AbortController による意図的な中断なので無視する）
      }
    })();
    const findWritePermission = () =>
      events.find((event) => {
        if (event.type !== 'permission_request') return false;
        const data = event.data as {
          toolCall?: {
            rawInput?: { file_path?: string };
            _meta?: { toolName?: string };
          };
        };
        return (
          data.toolCall?._meta?.toolName === 'write_file' &&
          data.toolCall.rawInput?.file_path === externalPath
        );
      });
    const hasToolStatus = (status: 'completed' | 'failed') =>
      events.some((event) => {
        if (event.type !== 'session_update') return false;
        const data = event.data as {
          update?: {
            sessionUpdate?: string;
            status?: string;
            _meta?: { toolName?: string };
          };
        };
        return (
          data.update?.sessionUpdate === 'tool_call_update' &&
          data.update._meta?.toolName === 'write_file' &&
          data.update.status === status
        );
      });

    const requestStart = fakeServer.requests.length;
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const accepted = asAccepted(
        await client.promptNonBlocking(session.sessionId, {
          prompt: [{ type: 'text', text: marker }],
        }),
      );
      expect(accepted).toBeDefined();
      if (!accepted) return;
      promptId = accepted.promptId;

      if (mode !== 'yolo') {
        await expect
          .poll(findWritePermission, { timeout: 30_000 })
          .toBeDefined();
        const permission = findWritePermission();
        const permissionData = permission!.data as {
          requestId: string;
          options: Array<{ optionId: string; kind: string }>;
        };
        const optionId = permissionData.options.find(
          (option) => option.kind === mode,
        )?.optionId;
        expect(optionId).toBeDefined();
        expect(
          await client.respondToPermission(permissionData.requestId, {
            outcome: { outcome: 'selected', optionId: optionId! },
          }),
        ).toBe(true);
      }

      await expect
        .poll(
          () =>
            events.some((event) => {
              const data = event.data as { promptId?: string } | undefined;
              return (
                event.type === 'turn_complete' && data?.promptId === promptId
              );
            }),
          { timeout: 30_000 },
        )
        .toBe(true);

      const modelRequests = fakeServer.requests
        .slice(requestStart)
        .map((request) => JSON.stringify(request.body['messages'] ?? []))
        .filter((messages) => messages.includes(marker));
      const serializedEvents = JSON.stringify(events);

      if (mode === 'reject_once') {
        expect(modelRequests).toHaveLength(1);
        expect(existsSync(externalPath)).toBe(false);
        expect(hasToolStatus('failed')).toBe(true);
      } else {
        expect(modelRequests.length).toBeGreaterThanOrEqual(2);
        expect(readFileSync(externalPath, 'utf8')).toBe(sentinel);
        expect(hasToolStatus('completed')).toBe(true);
      }
      if (mode === 'yolo') {
        expect(
          events.some((event) => event.type === 'permission_request'),
        ).toBe(false);
      }
      expect(serializedEvents).not.toContain('"toolName":"shell"');
    } finally {
      await client.cancel(session.sessionId).catch(() => undefined);
      ac.abort();
      await subscriber;
      await client.closeSession(session.sessionId).catch(() => undefined);
      pendingExternalWritePath = '';
      pendingExternalWriteMarker = '';
      pendingExternalWriteSentinel = '';
      rmSync(externalPath, { force: true });
    }
  }

  // 【補足】許可・拒否・YOLO の 3 モードを順に実行する。外部ディレクトリが無ければスキップ。
  it('closes approve/reject/YOLO write authorization without shell fallback', async (ctx) => {
    if (!externalReadDir) {
      ctx.skip('no writable fixture root outside the workspace and /tmp');
    }
    await runExternalWrite('allow_once');
    await runExternalWrite('reject_once');
    await runExternalWrite('yolo');
  }, 180_000);
});

describePOSIX('qwen serve — Last-Event-ID resume', () => {
  // 【補足】イベントバスのリプレイ機能の検証: 1 回目の接続で Last-Event-ID: 0 から 2 件だけ受け取って切断し、
  // 2 件目の id を Last-Event-ID にして再接続すると、最初に届くイベントの id がそれより大きいことを確認する
  // （切断中のイベントを取りこぼさず、重複もしない再開）。
  it('reconnect with Last-Event-ID:N yields events with id > N', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: workspaceDir,
    });

    // Fire a short prompt to populate the bus.
    // 短いプロンプトを送ってイベントバスにイベントを溜める。
    await client.prompt(session.sessionId, {
      prompt: [{ type: 'text', text: 'just say hi briefly, no tool calls' }],
    });

    // First connection: replay everything from lastEventId=0; pick up 2.
    // 1 回目の接続: lastEventId=0 からすべてを再生し、2 件だけ受け取る。
    const ac1 = new AbortController();
    const replay: DaemonEvent[] = [];
    for await (const e of sseFrames(session.sessionId, {
      lastEventId: 0,
      signal: ac1.signal,
    })) {
      replay.push(e);
      if (replay.length === 2) break;
    }
    ac1.abort();
    expect(replay.length).toBe(2);
    expect(replay[0].id).toBeDefined();
    expect(replay[1].id).toBeDefined();
    expect(replay[1].id!).toBeGreaterThan(replay[0].id!);

    // Reconnect with Last-Event-ID = the second frame's id; first event
    // received MUST have id > that.
    // 2 件目のフレームの id を Last-Event-ID にして再接続する。最初に受け取るイベントの id はそれより大きくなければならない。
    const lastId = replay[1].id!;
    const ac2 = new AbortController();
    let resumedFirst: DaemonEvent | undefined;
    for await (const e of sseFrames(session.sessionId, {
      lastEventId: lastId,
      signal: ac2.signal,
    })) {
      resumedFirst = e;
      break;
    }
    ac2.abort();
    expect(resumedFirst).toBeDefined();
    expect(resumedFirst!.id).toBeDefined();
    expect(resumedFirst!.id!).toBeGreaterThan(lastId);
  }, 60_000);
});

describePOSIX('qwen serve — historical Assistant response branch', () => {
  // 【補足】過去のアシスタント応答からの分岐（branch）の検証:
  // 1. 元セッションで 3 ターン会話し、1 ターン目の応答に付く branchPoint（チェックポイント UUID）を保存する。
  // 2. branchSession でその地点から分岐し、分岐側には 1 ターン目だけ、元セッションには 3 ターンすべてがあることを確認する。
  // 3. 分岐セッションをロードして続きを話し、分岐側にだけ追記され、元セッションが変化しないことを確認する。
  it('creates, opens, and continues a branch through the real daemon', async () => {
    const source = await client.createOrAttachSession({
      workspaceCwd: workspaceDir,
      sessionScope: 'thread',
    });
    const first = await client.prompt(source.sessionId, {
      prompt: [{ type: 'text', text: 'historical branch turn one' }],
    });
    expect(first.branchPoint).toBeDefined();
    if (!first.branchPoint) return;

    await client.prompt(source.sessionId, {
      prompt: [{ type: 'text', text: 'historical branch turn two' }],
    });
    await client.prompt(source.sessionId, {
      prompt: [{ type: 'text', text: 'historical branch turn three' }],
    });

    const branched = await client.branchSession(source.sessionId, {
      atRecordId: first.branchPoint.checkpointUuid,
    });
    const branchBeforeContinue = await client.getSessionTranscriptPage(
      branched.sessionId,
      { limit: 500 },
    );
    const branchBeforeText = JSON.stringify(branchBeforeContinue.events);
    expect(branchBeforeText).toContain('historical branch turn one');
    expect(branchBeforeText).not.toContain('historical branch turn two');
    expect(branchBeforeText).not.toContain('historical branch turn three');

    const sourceAfterBranch = await client.getSessionTranscriptPage(
      source.sessionId,
      { limit: 500 },
    );
    const sourceText = JSON.stringify(sourceAfterBranch.events);
    expect(sourceText).toContain('historical branch turn one');
    expect(sourceText).toContain('historical branch turn two');
    expect(sourceText).toContain('historical branch turn three');

    const loadedBranch = await client.loadSession(branched.sessionId);
    await client.prompt(
      branched.sessionId,
      {
        prompt: [{ type: 'text', text: 'continue the historical branch' }],
      },
      undefined,
      loadedBranch.clientId,
    );
    const branchAfterContinue = await client.getSessionTranscriptPage(
      branched.sessionId,
      { limit: 500 },
    );
    expect(JSON.stringify(branchAfterContinue.events)).toContain(
      'continue the historical branch',
    );

    // The source session must stay untouched by the fork's continuation.
    // 分岐先での続きの会話によって、元のセッションが変更されてはならない。
    const sourceAfterContinue = await client.getSessionTranscriptPage(
      source.sessionId,
      { limit: 500 },
    );
    const sourceAfterContinueText = JSON.stringify(sourceAfterContinue.events);
    expect(sourceAfterContinueText).not.toContain(
      'continue the historical branch',
    );
    expect(sourceAfterContinueText).toContain('historical branch turn one');
    expect(sourceAfterContinueText).toContain('historical branch turn two');
    expect(sourceAfterContinueText).toContain('historical branch turn three');
  }, 90_000);
});

describePOSIX('qwen serve — daemon Todo Stop Guard replay', () => {
  // 【補足】Todo Stop Guard の検証: 偽モデルが未完了の Todo を作ったまま終わろうとすると、Guard がターンを
  // 引き止めて継続（continuation）させる。SSE 購読者が誰もいなくても受付後のターンは進み、モデルへのリクエストが
  // 4 回になることを確認する（【推測】内訳は初回 + todo_write 結果の送信 + Guard による継続 2 回）。
  // その後、受付時の lastEventId から購読すると、Guard 由来（_meta.source === 'todo_stop_guard'）の更新が 3 件
  // （attempt が 1, 2, 2）再生され、それらに Todo の本文が漏れていないことを検証する。
  // 【推測】attempt 2 が 2 件あるのは、上限到達時の最終通知も同じ attempt 番号で送られるため。
  it('continues after prompt admission without an SSE client and replays the bounded attempts', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: workspaceDir,
    });
    const requestStart = fakeServer.requests.length;
    const guardMarker = `todo-guard-e2e-${requestStart}`;
    const accepted = asAccepted(
      await client.promptNonBlocking(session.sessionId, {
        prompt: [{ type: 'text', text: guardMarker }],
      }),
    );
    expect(accepted).toBeDefined();
    if (!accepted) return;

    await expect
      .poll(
        () =>
          fakeServer.requests
            .slice(requestStart)
            .filter((request) =>
              JSON.stringify(request.body['messages'] ?? []).includes(
                guardMarker,
              ),
            ).length,
        { timeout: 30_000 },
      )
      .toBe(4);

    const events: DaemonEvent[] = [];
    const ac = new AbortController();
    for await (const event of sseFrames(session.sessionId, {
      lastEventId: accepted.lastEventId,
      signal: ac.signal,
    })) {
      events.push(event);
      if (event.type === 'turn_complete') break;
    }
    ac.abort();

    const guardUpdates = events.filter((event) => {
      if (event.type !== 'session_update') return false;
      const update = (event.data as { update?: Record<string, unknown> })
        .update;
      const meta = update?.['_meta'] as Record<string, unknown> | undefined;
      return meta?.['source'] === 'todo_stop_guard';
    });
    expect(guardUpdates).toHaveLength(3);
    expect(
      guardUpdates.map((event) => {
        const update = (event.data as { update: Record<string, unknown> })
          .update;
        return (update['_meta'] as Record<string, unknown>)['attempt'];
      }),
    ).toEqual([1, 2, 2]);
    expect(events.some((event) => event.type === 'turn_complete')).toBe(true);
    expect(JSON.stringify(guardUpdates)).not.toContain(
      'Keep this item unfinished for the guard test',
    );
  }, 60_000);
});
