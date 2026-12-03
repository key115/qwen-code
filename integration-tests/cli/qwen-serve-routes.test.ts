/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `qwen serve` daemon — HTTP route + middleware integration tests.
 *
 * These exercise the daemon end-to-end without needing a working model
 * credential: they spawn a real `node packages/cli/dist/index.js serve`
 * with dummy OpenAI auth env, then probe the HTTP surface without issuing
 * model calls. Session creation, listing, cancellation, validation, SSE
 * wiring, the CORS guard, the bearer-auth guard and shutdown all run here.
 *
 * Tests that require prompt streaming or real permission flows live in
 * `qwen-serve-streaming.test.ts`, backed by the local fake OpenAI server.
 *
 * 日本語
 * `qwen serve` daemon — HTTP ルートとミドルウェアの統合テスト。
 *
 * 動作するモデルの認証情報が無くても daemon をエンドツーエンドで検証する: ダミーの OpenAI 認証環境変数で
 * 本物の `node packages/cli/dist/index.js serve` を起動し、モデル呼び出しを発生させずに HTTP の表面を調べる。
 * セッションの作成・一覧・キャンセル・入力検証・SSE の配線・CORS ガード・Bearer 認証ガード・シャットダウンを
 * すべてここで扱う。
 *
 * プロンプトのストリーミングや本物の許可フローが必要なテストは、ローカルの偽 OpenAI サーバーを使う
 * `qwen-serve-streaming.test.ts` にある。
 *
 * 【補足】このファイルの役割: daemon をファイル全体で 1 つだけ起動し（beforeAll）、OPENAI_BASE_URL はポート 9
 * （discard。接続しても応答が無い）を指すため、モデルへの実リクエストは成功しない前提でルートの契約だけを確かめる。
 * capabilities（機能タグ一覧）の完全一致チェックは、SDK の SERVE_CAPABILITY_REGISTRY
 * （packages/sdk-typescript/src/daemon/capabilities.ts）と同期が必要な「変更検知用」のテストでもある。
 * ルート実装は主に packages/cli/src/serve/ 配下（routes/session.ts、server.ts など）。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DaemonClient,
  DaemonHttpError,
  type DaemonSessionSummary,
} from '@qwen-code/sdk';
import { AcpWsTransport } from '@qwen-code/sdk/daemon/transports';
import {
  SESSION_TRANSCRIPT_MAX_INDEX_BYTES,
  Storage,
  type ChatRecord,
} from '@qwen-code/qwen-code-core';
import { isNativeDirectoryPickerAvailable } from '../../packages/cli/src/serve/native-directory-picker.js';
import {
  isLocalPathOpenAvailable,
  isLocalTerminalAvailable,
} from '../../packages/cli/src/serve/local-path-open.js';
import { isGitAvailable } from '../../packages/cli/src/serve/git-availability.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Match the rest of the integration suite: prefer the bundled CLI
// path that `globalSetup.ts` configures via `TEST_CLI_PATH` (root
// `dist/cli.js`), falling back to the per-package output for direct
// `vitest run integration-tests/...` invocations that bypass
// globalSetup. Without this two-tier resolution the suite became
// sensitive to which build step (`npm run build` vs `npm run bundle`)
// last ran.
//
// 日本語
// 統合テストの他ファイルに合わせる: `globalSetup.ts` が `TEST_CLI_PATH` で設定するバンドル済み CLI のパス
// （ルートの `dist/cli.js`）を優先し、globalSetup を経由しない `vitest run integration-tests/...` の直接起動では
// パッケージ単位のビルド出力にフォールバックする。この 2 段階の解決が無いと、スイートの結果が最後に実行した
// ビルド手順（`npm run build` か `npm run bundle` か）に左右されていた。
const CLI_BIN =
  process.env['TEST_CLI_PATH'] ??
  path.resolve(__dirname, '../../packages/cli/dist/index.js');
const TOKEN = 'integration-test-token';
// The ACP child's `initialize` handshake gets 10s by default, which is a
// budget for an interactive desktop, not for a shard sharing a 128-core ECS
// host with ~30 other jobs. Run 33633418567 lost `honors and reserves a
// normalized caller-supplied session ID` to three ~10s
// `AcpSessionBridge initialize timed out` attempts and a 504 on the
// sandbox:docker leg while the same commit's sandbox:none shards passed —
// the same signature #10605 diagnosed in run 33351032808. Nothing here
// asserts the handshake budget, so raise it for the spawned daemon only.
//
// 日本語
// ACP 子プロセスの `initialize` ハンドシェイクには既定で 10 秒が与えられるが、これは対話的なデスクトップ向けの予算であり、
// 128 コアの ECS ホストを他の約 30 ジョブと共有するシャード向けではない。Run 33633418567 では
// `honors and reserves a normalized caller-supplied session ID` が、約 10 秒の
// `AcpSessionBridge initialize timed out` 3 回と sandbox:docker レーンでの 504 で失敗した。同じコミットの
// sandbox:none シャードは通っており、#10605 が run 33351032808 で診断したのと同じ症状である。
// ここではハンドシェイクの予算そのものは検証しないので、起動する daemon に対してだけ引き上げる。
const ACP_INITIALIZE_TIMEOUT_MS = 60_000;
const REPO_ROOT = path.resolve(__dirname, '../..');

let daemon: ChildProcess;
let daemonStderr = '';
let homeDir = '';
let port = 0;
let base = '';
let client: DaemonClient;
// The daemon evaluates isNativeDirectoryPickerAvailable() in its own process
// at boot. Probe once at spawn time (same host, same uid, same relevant env)
// so the expectation matches the daemon's boot-time view; re-probing at
// assertion time minutes later diverged when the host's GUI session state
// drifted mid-run (red macOS E2E runs after #9406, tracked in #10453).
//
// 日本語
// daemon は起動時に自プロセス内で isNativeDirectoryPickerAvailable() を評価する。起動時点で 1 回だけ調べておく
// （同じホスト・同じ uid・同じ関連環境変数）ことで、期待値を daemon の起動時の見え方と一致させる。
// 数分後の検証時に調べ直すと、実行中にホストの GUI セッション状態が変わった場合に食い違った
// （#9406 以降の macOS E2E の失敗。#10453 で追跡）。
let nativeDirectoryPickerAtBoot = false;
// Same boot-time probe pinning as above, for the workspace_local_open tag.
// workspace_local_open タグについても、上と同じく起動時の判定結果を固定する。
let localPathOpenAtBoot = false;
// Same boot-time probe pinning as above, for the workspace_local_terminal tag.
// workspace_local_terminal タグについても、上と同じく起動時の判定結果を固定する。
let localTerminalOpenAtBoot = false;
// Same boot-time probe pinning as above, for the git_workspace_clone tag.
// git_workspace_clone タグについても、上と同じく起動時の判定結果を固定する。
let gitAvailableAtBoot = false;

// 【補足】daemon のプロジェクトディレクトリ配下（chats/ または chats/archive/）に、ChatRecord を 1 行 1 JSON で並べた
// <sessionId>.jsonl を直接書き、そのパスを返す。実際に会話しなくても「永続化済みのセッション履歴」を用意できる。
// Storage.runWithRuntimeBaseDir は core の Storage にランタイム基準ディレクトリを一時的に指定して実行する API。
function writePersistedTranscript(
  sessionId: string,
  records: ChatRecord[],
  state: 'active' | 'archived' = 'active',
): string {
  const qwenHome = path.join(homeDir, '.qwen');
  const projectDir = Storage.runWithRuntimeBaseDir(qwenHome, REPO_ROOT, () =>
    new Storage(REPO_ROOT).getProjectDir(),
  );
  const chatsDir = path.join(
    projectDir,
    'chats',
    ...(state === 'archived' ? ['archive'] : []),
  );
  mkdirSync(chatsDir, { recursive: true });
  const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
  writeFileSync(
    filePath,
    records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    'utf8',
  );
  return filePath;
}

// 【補足】テスト用の ChatRecord を作る。uuid が 'a' で始まればアシスタント（role: model）、それ以外はユーザーの発言。
// parentUuid で前の発言とつなぎ、会話の木構造（ツリー）を表現する。
function chatRecord(
  sessionId: string,
  uuid: string,
  parentUuid: string | null,
  text: string,
): ChatRecord {
  const assistant = uuid.startsWith('a');
  return {
    uuid,
    parentUuid,
    sessionId,
    timestamp: assistant
      ? '2026-07-08T00:00:01.000Z'
      : '2026-07-08T00:00:00.000Z',
    type: assistant ? 'assistant' : 'user',
    cwd: REPO_ROOT,
    version: '1.0.0',
    message: {
      role: assistant ? 'model' : 'user',
      parts: [{ text }],
    },
  };
}

// 【補足】起動準備: 隔離 HOME の settings.json に、推論（reasoning）設定付きのテスト用 OpenAI 互換プロバイダー
// 'qwen-startup-test'（コンテキスト窓 200,000）を登録する。ホスト依存の機能（ディレクトリ選択ダイアログ・
// ローカルでのパス/ターミナルを開く機能・git）の有無を起動時に判定してから、daemon を起動する。
beforeAll(async () => {
  homeDir = mkdtempSync(path.join(tmpdir(), 'qwen-serve-routes-home-'));
  mkdirSync(path.join(homeDir, '.qwen'));
  writeFileSync(
    path.join(homeDir, '.qwen', 'settings.json'),
    JSON.stringify({
      model: { reasoningEffort: 'none' },
      modelProviders: {
        openai: [
          {
            id: 'qwen-startup-test',
            name: 'Startup test',
            baseUrl: 'http://127.0.0.1:9/v1',
            envKey: 'OPENAI_API_KEY',
            generationConfig: { contextWindowSize: 200_000 },
            capabilities: {
              reasoning: {
                thinking: true,
                efforts: ['low', 'high'],
                defaultEffort: 'low',
                disableField: 'reasoning_effort',
              },
            },
          },
        ],
      },
    }),
  );
  nativeDirectoryPickerAtBoot = isNativeDirectoryPickerAvailable();
  localPathOpenAtBoot = isLocalPathOpenAvailable();
  localTerminalOpenAtBoot = isLocalTerminalAvailable();
  gitAvailableAtBoot = isGitAvailable();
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
      // workspace so test assertions that POST `workspaceCwd:
      // REPO_ROOT` succeed regardless of where the test runner
      // happens to be cwd'd. Without this the daemon would inherit
      // the test runner's cwd, which is brittle across CI / local
      // / IDE-launcher environments.
      // #3803 §02（1 daemon = 1 ワークスペース）に従い、バインドするワークスペースを固定して、
      // `workspaceCwd: REPO_ROOT` を POST するテストの検証が、テストランナーの cwd がどこであっても通るようにする。
      // これが無いと daemon はテストランナーの cwd を引き継ぎ、CI / ローカル / IDE ランチャーの環境ごとに壊れやすくなる。
      '--workspace',
      REPO_ROOT,
      // This fixture creates fresh children to exercise unrelated route
      // contracts, whose setup must remain deterministic on loaded CI hosts.
      // このフィクスチャは無関係なルート契約を検証するために新しい子プロセスを作るので、
      // 負荷の高い CI ホスト上でもその準備が決定的でなければならない（負荷による受付制御を無効化する）。
      '--no-load-admission',
      '--initialize-timeout-ms',
      String(ACP_INITIALIZE_TIMEOUT_MS),
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      // Strip the env toggles that flip conditional capability tags
      // (`prompt_absolute_deadline`, `writer_idle_timeout`,
      // `rate_limit`, and the pool tags via the kill switch). The
      // capabilities baseline below assumes their default state; a
      // dev machine exporting any of these would otherwise fail the
      // exact-equality assertion.
      // 条件付きの機能タグ（`prompt_absolute_deadline`・`writer_idle_timeout`・`rate_limit`、および無効化スイッチ経由の
      // プールのタグ）を切り替える環境変数を取り除く。下の capabilities の基準値はそれらが既定の状態であることを
      // 前提にしており、開発マシンがどれかを export していると完全一致の検証が失敗してしまう。
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([k]) =>
              ![
                'QWEN_SERVE_PROMPT_DEADLINE_MS',
                'QWEN_SERVE_WRITER_IDLE_TIMEOUT_MS',
                'QWEN_SERVE_RATE_LIMIT',
                'QWEN_SERVE_NO_MCP_POOL',
                'QWEN_SERVE_NO_PERSISTENT_REGISTRATION',
                'QWEN_SERVE_CLIENT_MCP_OVER_WS',
                'QWEN_SERVE_CDP_TUNNEL_OVER_WS',
              ].includes(k),
          ),
        ),
        HOME: homeDir,
        QWEN_HOME: path.join(homeDir, '.qwen'),
        OPENAI_API_KEY: 'fake-key',
        OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
        OPENAI_MODEL: 'fake-model',
        QWEN_MODEL: 'fake-model',
      },
    },
  );
  daemonStderr = '';
  daemon.stderr!.on('data', (chunk: Buffer) => {
    daemonStderr += chunk.toString();
  });
  // Read stdout until we see the listening line + parse the port.
  // 待受行が出るまで stdout を読み、ポート番号を取り出す。
  port = await new Promise<number>((resolve, reject) => {
    let buf = '';
    // Capture the timeout handle so we can clear it on success — an
    // un-cleared timer outlives the spawn promise and keeps the
    // vitest event loop alive past the test, manifesting as
    // intermittent `Test timed out` retries on slow CI.
    // 25s is strictly below the 30s beforeAll backstop so this
    // descriptive rejection fires first on a genuine boot hang.
    // 成功時に解除できるようタイムアウトのハンドルを保持する — 解除されないタイマーは spawn の Promise より長生きし、
    // テスト終了後も vitest のイベントループを生かし続け、遅い CI で断続的な `Test timed out` の再試行として現れる。
    // 25 秒は beforeAll の 30 秒の安全網より確実に短いので、本当に起動がハングした場合はこの説明的なエラーが先に出る。
    const bootTimer = setTimeout(
      () => reject(new Error('daemon boot timeout')),
      25_000,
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
  try {
    if (!daemon || daemon.exitCode !== null) return;
    daemon.kill('SIGTERM');
    await new Promise((r) => daemon.once('exit', r));
  } finally {
    if (homeDir) {
      rmSync(homeDir, { recursive: true, force: true });
    }
  }
}, 15_000);

describe('qwen serve — bearer auth (timing-safe compare)', () => {
  // Probe `/capabilities` for the rejection cases instead of `/health`
  // — `/health` is intentionally registered before the bearer middleware
  // so liveness probes work without credentials. `/capabilities` is the
  // cheapest route still gated by the bearer chain.
  // 拒否ケースの確認には `/health` ではなく `/capabilities` を使う — `/health` は認証情報なしでも
  // 死活監視（liveness probe）が動くよう、意図的に Bearer ミドルウェアより前に登録されている。
  // `/capabilities` は Bearer 認証チェーンで守られているルートのうち最も軽いもの。
  // 【補足】「timing-safe compare」はトークン比較にかかる時間から正解を推測される（タイミング攻撃）のを防ぐ比較方式。
  // 同じ長さの誤トークン・短い誤トークン・ヘッダー無し・Basic 方式のすべてが 401 になることを確認する。
  it('right token → 200', async () => {
    const res = await fetch(`${base}/capabilities`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(200);
  });

  it('wrong same-length token → 401', async () => {
    const res = await fetch(`${base}/capabilities`, {
      headers: { Authorization: `Bearer ${'X'.repeat(TOKEN.length)}` },
    });
    expect(res.status).toBe(401);
  });

  it('wrong shorter token → 401', async () => {
    const res = await fetch(`${base}/capabilities`, {
      headers: { Authorization: 'Bearer x' },
    });
    expect(res.status).toBe(401);
  });

  it('missing Authorization header → 401', async () => {
    const res = await fetch(`${base}/capabilities`);
    expect(res.status).toBe(401);
  });

  it('Basic scheme (not Bearer) → 401', async () => {
    const res = await fetch(`${base}/capabilities`, {
      headers: { Authorization: `Basic ${TOKEN}` },
    });
    expect(res.status).toBe(401);
  });

  it('/health exempt: missing Authorization header → 200', async () => {
    // Locks the auth-bypass exemption documented in
    // docs/developers/qwen-serve-protocol.md so a future middleware
    // ordering change can't silently break liveness probes.
    // docs/developers/qwen-serve-protocol.md に記載された認証免除を固定し、将来ミドルウェアの順序を変えても
    // 死活監視が黙って壊れないようにする。
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });
});

// 【補足】--allow-origin 無しで起動しているので、ブラウザ由来（Origin ヘッダー付き）のリクエストは
// 認証が正しくても 403 で拒否される（悪意あるサイトからローカル daemon を操作されるのを防ぐ）。
// Origin ヘッダーが無い（CLI やサーバー間の）リクエストは通常どおり処理される。
describe('qwen serve — CORS browser-origin denial', () => {
  it('GET with Origin header → 403 + JSON', async () => {
    const res = await fetch(`${base}/health`, {
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        Origin: 'https://evil.example.com',
      },
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    expect(await res.json()).toEqual({
      error: 'Request denied by CORS policy',
    });
  });

  it('GET without Origin header → 200', async () => {
    const res = await fetch(`${base}/health`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(200);
  });
});

describe('qwen serve — capabilities envelope', () => {
  it('advertises all baseline capabilities', async () => {
    const caps = await client.capabilities();
    expect(caps.v).toBe(1);
    expect(caps.mode).toBe('http-bridge');
    // Order must match `SERVE_CAPABILITY_REGISTRY` in
    // `packages/sdk-typescript/src/daemon/capabilities.ts` and the unit-level
    // baseline features in `packages/cli/src/serve/server.test.ts`.
    //
    // Conditional tags absent under this suite's spawn flags (no
    // `--require-auth` / `--allow-origin` / deadline env vars /
    // rate-limit opt-in, no `--channel`, no configured batch ASR model):
    // `require_auth`, `allow_origin`, `cdp_tunnel_over_ws`,
    // `prompt_absolute_deadline`, `writer_idle_timeout`,
    // `workspace_voice_transcription`, `rate_limit`.
    // `native_directory_picker` is host-conditional (the daemon host's GUI
    // environment, not a spawn flag) and is spliced at its registry
    // position below, using the boot-time probe captured when the daemon
    // was spawned rather than a fresh probe at assertion time.
    // `git_workspace_clone` is host-conditional too (the daemon host's
    // `git` binary) and is spliced the same way.
    // Pool tags (`mcp_workspace_pool`, `mcp_pool_restart`) ARE present
    // because the workspace MCP pool is on by default, as are
    // `workspace_settings`, `workspace_permissions`, `workspace_voice`,
    // `workspace_trust`, `workspace_github_setup`, and `workspace_reload`.
    // `scheduled_task_session_reuse` appears only after the managed runtime
    // mounts, so the fast-path bootstrap and runtime envelopes legitimately
    // differ by that tag. Its transition is covered by the serve startup tests.
    // `workspace_runtime_stop` skews the same way (#12490): stop readiness
    // depends on the mounted runtime's bridge, which the bootstrap envelope
    // cannot see, so the tag appears only once the runtime app serves the
    // envelope.
    // `channel_reload` also appears once the runtime channel manager mounts.
    //
    // 日本語
    // 順序は `packages/sdk-typescript/src/daemon/capabilities.ts` の `SERVE_CAPABILITY_REGISTRY` と、
    // `packages/cli/src/serve/server.test.ts` の単体テストの基準機能一覧に一致しなければならない。
    //
    // このスイートの起動フラグでは現れない条件付きタグ（`--require-auth` / `--allow-origin` / 期限の環境変数 /
    // レート制限のオプトインが無く、`--channel` も無く、バッチ ASR モデルも未設定のため）:
    // `require_auth`・`allow_origin`・`cdp_tunnel_over_ws`・`prompt_absolute_deadline`・`writer_idle_timeout`・
    // `workspace_voice_transcription`・`rate_limit`。
    // `native_directory_picker` はホスト依存（起動フラグではなく daemon ホストの GUI 環境で決まる）で、
    // 下のレジストリ上の位置に差し込む。その際、検証時に改めて調べた値ではなく、daemon 起動時に取得した判定結果を使う。
    // `git_workspace_clone` もホスト依存（daemon ホストの `git` コマンド）で、同じ方法で差し込む。
    // プールのタグ（`mcp_workspace_pool`・`mcp_pool_restart`）は、ワークスペースの MCP プールが既定で有効なので存在する。
    // `workspace_settings`・`workspace_permissions`・`workspace_voice`・`workspace_trust`・`workspace_github_setup`・
    // `workspace_reload` も同様に存在する。
    // `scheduled_task_session_reuse` は管理ランタイムがマウントされた後にだけ現れるので、高速起動経路（fast-path）の
    // 起動直後の応答とランタイムの応答は、正当にこのタグの分だけ異なる。その遷移は serve の起動テストで扱う。
    // `workspace_runtime_stop` も同じようにずれる（#12490）: 停止の準備状態はマウントされたランタイムのブリッジに依存し、
    // 起動直後の応答からは見えないため、このタグはランタイムのアプリが応答するようになってから現れる。
    // `channel_reload` も、ランタイムのチャネルマネージャーがマウントされると現れる。
    // 【補足】そのため上記 3 タグはフィルターで除外してから完全一致（toEqual）で比較する。
    // `...(cond ? ['tag'] : [])` は条件付きで配列要素を挿入するスプレッド構文。
    expect(
      caps.features.filter(
        (feature) =>
          feature !== 'scheduled_task_session_reuse' &&
          feature !== 'workspace_runtime_stop' &&
          feature !== 'channel_reload',
      ),
    ).toEqual([
      'health',
      'daemon_status',
      'daemon_update',
      'capabilities',
      'session_create',
      'session_startup_config',
      'session_id_override',
      'session_scope_override',
      'session_load',
      'session_resume',
      'unstable_session_resume',
      'session_list',
      'session_last_user_prompt_sort',
      'session_catalog_batch',
      'session_info',
      'session_source_metadata',
      'session_side_task',
      'session_sub_session_send',
      'session_prompt',
      'session_turn_status',
      'session_turn_feedback',
      'session_attachments',
      'session_attachment_chunk_upload',
      'session_attachment_list',
      'session_mid_turn_message_mutation',
      'session_mid_turn_message_query',
      'session_mid_turn_send_now',
      'session_cancel',
      'session_events',
      'session_artifacts',
      'session_artifacts_persistence',
      'session_artifact_library',
      'workspace_artifact_library',
      'workspace_artifact_library_stream',
      'session_sources',
      'generated_ui_state',
      'slow_client_warning',
      'typed_event_schema',
      'session_set_model',
      'client_identity',
      'client_heartbeat',
      'session_permission_vote',
      'permission_vote',
      'workspace_mcp',
      'workspace_skills',
      'workspace_skills_config_runtime',
      'workspace_providers',
      'workspace_acp_preheat',
      'workspace_acp_status',
      'auth_provider_install',
      'workspace_memory',
      'memory_import_v1',
      'workspace_memory_remember',
      'workspace_memory_remember_project_scope',
      'workspace_memory_remember_user_scope',
      'workspace_memory_forget',
      'workspace_memory_forget_scope',
      'workspace_memory_dream',
      'workspace_agents',
      'workspace_agent_generate',
      'workspace_env',
      'workspace_preflight',
      'session_context',
      'session_context_usage',
      'session_supported_commands',
      'session_tasks',
      'session_agents',
      'session_agent_trace',
      'scheduled_task_owner_selection',
      'scheduled_task_gate',
      'autofix_pr_watches',
      'session_monitor_tool_correlation',
      'session_stats',
      'session_lsp',
      'session_resources',
      'session_status',
      'session_close',
      'session_archive',
      'session_archive_idle_guard',
      'session_storage_conflict_repair',
      'session_metadata',
      'session_organization',
      'session_export',
      'standalone_sessions_v1',
      'standalone_session_options_v1',
      'session_transcript',
      'session_transcript_pagination',
      'session_turn_navigation',
      'mcp_guardrails',
      'workspace_mcp_manage',
      'mcp_guardrail_events',
      'mcp_server_runtime_mutation',
      'workspace_file_read',
      'workspace_file_bytes',
      'workspace_file_read_cursor',
      'workspace_file_write',
      'workspace_file_upload',
      'workspace_file_delete',
      'workspace_directory_create',
      'workspace_directory_delete',
      'session_approval_mode_control',
      'workspace_tool_toggle',
      'workspace_skill_settings_toggle',
      'workspace_skill_settings_batch_toggle',
      'user_skill_activation',
      'workspace_session_refresh',
      'extension_batch_activation_v2',
      'extension_activation_explicit_refresh',
      'workspace_skill_manage',
      'skill_archive_install',
      'skill_zip_file_source',
      'web_shell_brand',
      'workspace_settings',
      'workspace_model_preferences',
      'workspace_permissions',
      'workspace_voice',
      'workspace_trust',
      'workspace_trust_grant',
      'workspace_trust_hot_reload',
      'workspace_init',
      'workspace_github_setup',
      'workspace_github_prs',
      'workspace_github_pr_files',
      'workspace_git_log_exclude_refs',
      'workspace_git_worktrees',
      'workspace_git_check_ignore',
      'workspace_input_history',
      'workspace_mcp_restart',
      'session_recap',
      'session_mod_rows',
      'session_generation',
      'workspace_generation',
      'session_btw',
      'session_btw_stream',
      'mcp_workspace_pool',
      'mcp_pool_restart',
      'auth_device_flow',
      'permission_mediation',
      'non_blocking_prompt',
      'session_language',
      'user_language_sync',
      'session_message_deletion',
      'session_rewind',
      'workspace_hooks',
      'session_hooks',
      'workspace_extensions',
      'session_branch',
      'session_branch_worktree',
      'workspace_reload',
      'workspace_model_reload',
      'channel_delivery',
      'channel_control',
      'channel_management',
      'channel_delete_config_loss_convergence',
      'workspace_channel_observed_contacts',
      'dynamic_workspace_registration',
      'persistent_workspace_registration',
      'workspace_order',
      'workspace_display_name',
      'scratch_workspace_registration',
      ...(gitAvailableAtBoot ? ['git_workspace_clone'] : []),
      'workspace_runtime_removal',
      ...(nativeDirectoryPickerAtBoot ? ['native_directory_picker'] : []),
      'workspace_runtime',
      'workspace_directories',
      ...(localPathOpenAtBoot ? ['workspace_local_open'] : []),
      ...(localTerminalOpenAtBoot ? ['workspace_local_terminal'] : []),
      'workspace_qualified_rest_core',
      'extension_management_v2',
      'extension_list_details',
      'extension_state',
      'extension_git_credentials',
      'extension_local_path_install',
      'workspace_persisted_transcript',
      'workspace_session_export',
      'workspace_archived_session_export',
      'workspace_session_live_state',
      'workspace_session_live_state_batch',
      'restart_recovery',
      'workspace_session_metadata',
      'session_worktree_persistence_v1',
      'session_worktree_reset_v1',
      'session_worktree_restore_v1',
      'session_worktree_branch_v1',
      'session_worktree_handoff_v1',
      'voice_transcribe',
      'web_terminal',
    ]);
  });
});

// 【補足】daemon と同じマシン上の絶対パスのディレクトリを拡張機能として非同期インストールし（operationId でポーリング）、
// 元ディレクトリを直接参照するのではなく、管理ストレージ（~/.qwen/extensions/ 配下）へコピーされることを検証する。
describe('qwen serve — local Extension install', () => {
  it('installs an absolute daemon-local directory into managed storage', async () => {
    const source = path.join(homeDir, 'local-extension-source');
    mkdirSync(source, { recursive: true });
    writeFileSync(
      path.join(source, 'qwen-extension.json'),
      JSON.stringify({
        name: 'daemon-local-path-e2e',
        version: '1.0.0',
      }),
      'utf8',
    );

    const accepted = await client.installExtension({ source, consent: true });
    await expect
      .poll(
        async () =>
          (await client.extensionOperationStatus(accepted.operationId)).status,
        { timeout: 10_000 },
      )
      .toBe('succeeded');

    const operation = await client.extensionOperationStatus(
      accepted.operationId,
    );
    expect(operation.result).toMatchObject({
      status: 'installed',
      source,
      name: 'daemon-local-path-e2e',
    });
    const status = await client.workspaceExtensions();
    const installed = status.extensions.find(
      (extension) => extension.name === 'daemon-local-path-e2e',
    );
    expect(installed).toMatchObject({
      source,
      installType: 'local',
    });
    expect(installed?.path).not.toBe(source);
    expect(
      installed?.path.startsWith(
        `${path.join(homeDir, '.qwen', 'extensions')}${path.sep}`,
      ),
    ).toBe(true);
  });
});

// 【補足】GET /session/:id/transcript（永続化済み履歴のページ取得）の検証群。writePersistedTranscript で履歴ファイルを
// 直接用意し、ページング・ターン索引のスナップショット・入力検証・アーカイブ/競合時の扱い・サイズ上限を確かめる。
describe('qwen serve — transcript paging route', () => {
  const getTranscript = (sessionId: string, query = '') =>
    fetch(`${base}/session/${sessionId}/transcript${query}`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });

  // 【補足】limit: 1 で 1 ページ目を取得すると hasMore: true と nextCursor が返り、カーソルで 2 ページ目を取得すると
  // 最後のページになる。永続履歴の再生イベントは session_update のみで、SSE 用のイベント id を持たないことも確認する。
  it('serves persisted transcript pages through the SDK helper', async () => {
    const sessionId = '99999999-aaaa-bbbb-cccc-111111111111';
    writePersistedTranscript(sessionId, [
      chatRecord(sessionId, 'u1', null, 'hello persisted transcript'),
      chatRecord(sessionId, 'a1', 'u1', 'hello from replay'),
    ]);

    const first = await client.getSessionTranscriptPage(sessionId, {
      limit: 1,
    });
    expect(first.sessionId).toBe(sessionId);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBeDefined();
    expect(first.events.length).toBeGreaterThan(0);
    expect(first.events.every((event) => event.type === 'session_update')).toBe(
      true,
    );
    expect(first.events.some((event) => 'id' in event)).toBe(false);

    const second = await client.getSessionTranscriptPage(sessionId, {
      cursor: first.nextCursor!,
      limit: 1,
    });
    expect(second.sessionId).toBe(sessionId);
    expect(second.hasMore).toBe(false);
    expect(second.nextCursor).toBeUndefined();
    expect(second.events.length).toBeGreaterThan(0);
    expect(
      second.events.every((event) => event.type === 'session_update'),
    ).toBe(true);
    expect(second.events.some((event) => 'id' in event)).toBe(false);
  });

  // 【補足】ターン索引（turn index）のスナップショットの検証:
  // 1. 2 ターン分の履歴から索引を取得すると turnId は u1, u2、snapshot（その時点の状態を表す不透明なトークン）が返る。
  // 2. snapshot と atRecordId: 'u2' で、特定ターンを基準にしたページを開ける（hasOlder: true）。
  // 3. その後ファイルに 3 ターン目を追記しても、同じ snapshot を使えば 2 ターンのまま（凍結された見え方）、
  //    snapshot 無しなら 3 ターンが見える。
  // 4. snapshot の 1 文字目を改ざんすると 400 invalid_transcript_cursor（改ざん検知）。
  // `satisfies Partial<DaemonHttpError>` は値の型を変えずに型の適合だけを検査する TypeScript の演算子。
  it('indexes and opens frozen turns through the real daemon owner path', async () => {
    const sessionId = '99999999-aaaa-bbbb-cccc-111111111112';
    const filePath = writePersistedTranscript(sessionId, [
      chatRecord(sessionId, 'u1', null, 'first prompt'),
      chatRecord(sessionId, 'a1', 'u1', 'first answer'),
      chatRecord(sessionId, 'u2', 'a1', 'second prompt'),
      chatRecord(sessionId, 'a2', 'u2', 'second answer'),
    ]);

    const initial = await client.getSessionTurnIndexPage(sessionId, {
      limit: 10,
    });
    expect(initial.totalTurns).toBe(2);
    expect(initial.turns.map((turn) => turn.turnId)).toEqual(['u1', 'u2']);

    const anchored = await client.getSessionTranscriptPage(sessionId, {
      atRecordId: 'u2',
      snapshot: initial.snapshot,
      limit: 2,
    });
    expect(anchored.targetRecordId).toBe('u2');
    expect(anchored.hasOlder).toBe(true);

    appendFileSync(
      filePath,
      `${JSON.stringify(chatRecord(sessionId, 'u3', 'a2', 'third prompt'))}\n`,
      'utf8',
    );
    const frozen = await client.getSessionTurnIndexPage(sessionId, {
      snapshot: initial.snapshot,
      start: 0,
      limit: 10,
    });
    const fresh = await client.getSessionTurnIndexPage(sessionId, {
      limit: 10,
    });
    expect(frozen.totalTurns).toBe(2);
    expect(fresh.totalTurns).toBe(3);

    const tampered = `${initial.snapshot[0] === 'A' ? 'B' : 'A'}${initial.snapshot.slice(1)}`;
    await expect(
      client.getSessionTurnIndexPage(sessionId, {
        snapshot: tampered,
        start: 0,
      }),
    ).rejects.toMatchObject({
      status: 400,
      body: { code: 'invalid_transcript_cursor' },
    } satisfies Partial<DaemonHttpError>);
  });

  // 【補足】limit=0 → 400 invalid_transcript_limit、不正なカーソル → 400 invalid_transcript_cursor、
  // 存在しないセッション → 404 になることを検証する。
  it('maps transcript request validation errors through the real daemon', async () => {
    const sessionId = '99999999-aaaa-bbbb-cccc-222222222222';
    writePersistedTranscript(sessionId, [
      chatRecord(sessionId, 'u1', null, 'validation transcript'),
    ]);

    const invalidLimit = await getTranscript(sessionId, '?limit=0');
    expect(invalidLimit.status).toBe(400);
    await expect(invalidLimit.json()).resolves.toMatchObject({
      code: 'invalid_transcript_limit',
    });

    const invalidCursor = await getTranscript(
      sessionId,
      '?cursor=not-a-cursor',
    );
    expect(invalidCursor.status).toBe(400);
    await expect(invalidCursor.json()).resolves.toMatchObject({
      code: 'invalid_transcript_cursor',
    });

    const missing = await getTranscript('99999999-aaaa-bbbb-cccc-333333333333');
    expect(missing.status).toBe(404);
  });

  // 【補足】アーカイブ済みのみのセッション → 409 session_archived。同じ ID がアクティブとアーカイブの両方にある競合時は
  // アクティブ側の内容だけを返す。存在しないセッションへの古いカーソル → 409 transcript_snapshot_unavailable。
  it('reads exact conflicts from active and maps archived/unavailable snapshots to 409', async () => {
    const archivedId = '99999999-aaaa-bbbb-cccc-444444444444';
    const archivedRecord = chatRecord(
      archivedId,
      'u1',
      null,
      'archived transcript',
    );
    writePersistedTranscript(archivedId, [archivedRecord], 'archived');
    const archived = await getTranscript(archivedId);
    expect(archived.status).toBe(409);
    await expect(archived.json()).resolves.toMatchObject({
      code: 'session_archived',
    });

    const conflictId = '99999999-aaaa-bbbb-cccc-555555555555';
    const activeConflictRecord = chatRecord(
      conflictId,
      'u1',
      null,
      'active conflicting transcript',
    );
    const archivedConflictRecord = chatRecord(
      conflictId,
      'u1',
      null,
      'archived conflicting transcript',
    );
    writePersistedTranscript(conflictId, [activeConflictRecord]);
    writePersistedTranscript(conflictId, [archivedConflictRecord], 'archived');
    const conflict = await getTranscript(conflictId);
    expect(conflict.status).toBe(200);
    const conflictBody = await conflict.json();
    expect(conflictBody).toMatchObject({
      sessionId: conflictId,
      hasMore: false,
    });
    expect(JSON.stringify(conflictBody)).toContain(
      'active conflicting transcript',
    );
    expect(JSON.stringify(conflictBody)).not.toContain(
      'archived conflicting transcript',
    );

    const unavailable = await getTranscript(
      '99999999-aaaa-bbbb-cccc-666666666666',
      '?cursor=stale',
    );
    expect(unavailable.status).toBe(409);
    await expect(unavailable.json()).resolves.toMatchObject({
      code: 'transcript_snapshot_unavailable',
    });
  });

  // 【補足】履歴ファイルを索引の上限（SESSION_TRANSCRIPT_MAX_INDEX_BYTES）+1 バイトに伸ばすと、
  // 413 transcript_too_large と上限値（maxBytes）が返ることを検証する（巨大ファイルでメモリを食い潰さないための上限）。
  it('rejects oversized transcript snapshots with 413', async () => {
    const sessionId = '99999999-aaaa-bbbb-cccc-777777777777';
    const filePath = writePersistedTranscript(sessionId, [
      chatRecord(sessionId, 'u1', null, 'oversized transcript'),
    ]);
    truncateSync(filePath, SESSION_TRANSCRIPT_MAX_INDEX_BYTES + 1);

    const response = await getTranscript(sessionId);
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      code: 'transcript_too_large',
      maxBytes: SESSION_TRANSCRIPT_MAX_INDEX_BYTES,
    });
  });

  afterAll(() => {
    // The persisted transcript fixtures above live in the daemon's project
    // `chats/` dir. Remove them so later suites (e.g. PATCH metadata's
    // listWorkspaceSessions readback) start from a clean session list: extra
    // persisted sessions widen a pre-existing listing race and flake them.
    // 上の永続化済み履歴のフィクスチャは daemon のプロジェクトの `chats/` ディレクトリにある。後続のスイート
    // （例: PATCH metadata の listWorkspaceSessions による読み戻し）がきれいなセッション一覧から始められるよう削除する:
    // 余分な永続セッションがあると、既存の一覧取得の競合（race）の窓が広がり、テストが不安定になる。
    const qwenHome = path.join(homeDir, '.qwen');
    const projectDir = Storage.runWithRuntimeBaseDir(qwenHome, REPO_ROOT, () =>
      new Storage(REPO_ROOT).getProjectDir(),
    );
    rmSync(path.join(projectDir, 'chats'), { recursive: true, force: true });
  });
});

// 【補足】POST /session（セッション作成）の入力検証と、同時作成要求の統合（coalescing）を検証する群。
describe('qwen serve — POST /session validation + concurrent coalescing', () => {
  // 【補足】cwd に相対パスを渡すと 400 になる。
  it('rejects relative cwd', async () => {
    const res = await fetch(`${base}/session`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ cwd: 'relative/path' }),
    });
    expect(res.status).toBe(400);
  });

  // 【補足】呼び出し側が指定したセッション ID の扱いの検証:
  // 1. 大文字の UUID を指定すると小文字に正規化された ID でセッションが作られる。
  // 2. 生存中の同じ ID で作ろうとすると 409 session_id_conflict（ID の予約）。
  // 3. 閉じた後なら、SDK の REST 経由でも ACP-over-WebSocket（AcpWsTransport）経由でも同じ ID で作り直せる。
  // 4. '../escape' のようなパス操作を含む ID は 400 invalid_session_id（ID がファイル名に使われるための防御）。
  it('honors and reserves a normalized caller-supplied session ID', async () => {
    // Fresh id per attempt: vitest `retry` re-enters this body against the
    // same long-lived daemon, and a fixed id turns one timed-out create into
    // deterministic 409 session_id_conflict failures on every retry — the
    // session a failed attempt left live (or abandoned-but-later-registered)
    // still owns the reservation the retry's first POST collides with. The
    // ACP_INITIALIZE_TIMEOUT_MS note above names the load class.
    // 試行ごとに新しい ID を使う: vitest の `retry` は同じ長寿命の daemon に対してこの本体を再実行するので、
    // ID を固定すると、1 回の作成タイムアウトが、以降のすべての再試行での決定的な 409 session_id_conflict 失敗に変わる —
    // 失敗した試行が残した生存中の（または放棄されたが後から登録された）セッションが予約を持ち続け、
    // 再試行の最初の POST がそれと衝突するため。どの種類の負荷かは上の ACP_INITIALIZE_TIMEOUT_MS の注記を参照。
    const requestedId = randomUUID().toUpperCase();
    const normalizedId = requestedId.toLowerCase();
    try {
      const created = await fetch(`${base}/session`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          cwd: REPO_ROOT,
          sessionId: requestedId,
          sessionScope: 'single',
        }),
      });
      const createdBody = await created.json();
      expect(created.status, JSON.stringify(createdBody)).toBe(200);
      expect(createdBody).toMatchObject({
        sessionId: normalizedId,
        attached: false,
      });

      let conflict: unknown;
      try {
        await client.createOrAttachSession({
          workspaceCwd: REPO_ROOT,
          sessionId: normalizedId,
        });
      } catch (error) {
        conflict = error;
      }
      expect(conflict).toBeInstanceOf(DaemonHttpError);
      expect((conflict as DaemonHttpError).status).toBe(409);
      expect((conflict as DaemonHttpError).body).toMatchObject({
        code: 'session_id_conflict',
        sessionId: normalizedId,
      });

      await client.closeSession(normalizedId);

      const sdkRest = await client.createOrAttachSession({
        workspaceCwd: REPO_ROOT,
        sessionId: requestedId,
      });
      expect(sdkRest).toMatchObject({
        sessionId: normalizedId,
        attached: false,
      });
      await client.closeSession(normalizedId);

      const acpTransport = new AcpWsTransport(
        `ws://127.0.0.1:${port}/acp`,
        TOKEN,
      );
      const acpClient = new DaemonClient({
        baseUrl: base,
        token: TOKEN,
        transport: acpTransport,
      });
      try {
        const sdkAcp = await acpClient.createOrAttachSession({
          workspaceCwd: REPO_ROOT,
          sessionId: requestedId,
        });
        expect(sdkAcp).toMatchObject({ sessionId: normalizedId });
        await client.closeSession(normalizedId);
      } finally {
        acpClient.dispose();
      }

      const invalid = await fetch(`${base}/session`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ cwd: REPO_ROOT, sessionId: '../escape' }),
      });
      expect(invalid.status).toBe(400);
      await expect(invalid.json()).resolves.toMatchObject({
        code: 'invalid_session_id',
      });
    } finally {
      await client.closeSession(normalizedId).catch(() => undefined);
    }
  });

  // 【補足】同じワークスペースへの 2 つの並列作成要求は 1 つのセッションにまとめられ、片方が作成者（attached: false）、
  // もう片方は既存セッションへの接続（attached: true）になることを検証する。子プロセスの二重起動を防ぐ仕組み。
  it('two parallel POSTs same workspace coalesce to one session', async () => {
    const cwd = REPO_ROOT;
    const [a, b] = await Promise.all([
      client.createOrAttachSession({ workspaceCwd: cwd }),
      client.createOrAttachSession({ workspaceCwd: cwd }),
    ]);
    expect(a.sessionId).toBe(b.sessionId);
    // Exactly one of the two reports `attached: false` (the spawn owner).
    // 2 つのうちちょうど 1 つだけが `attached: false`（子プロセスを起動した所有者）を報告する。
    expect([a.attached, b.attached].sort()).toEqual([false, true]);
  });

  // 【補足】startupConfig でモデル（modelServiceId）だけを指定してセッションを作ると、モデルが適用され
  // （modelApplied: true）、指定していない reasoningEffort は適用結果に含まれないこと、daemon の full ステータスでも
  // セッションの現在モデルが一致することを検証する。
  it('confirms real model-only startup and the cached model notification', async () => {
    const modelServiceId = 'qwen-startup-test(openai)';
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
      startupConfig: { modelServiceId },
    });
    try {
      expect(session).toMatchObject({
        modelApplied: true,
        startupConfigApplied: { modelServiceId },
      });
      expect(session.startupConfigApplied).not.toHaveProperty(
        'reasoningEffort',
      );
      const status = await client.daemonStatus('full');
      expect(
        status.full?.sessions.find(
          (entry) => entry.sessionId === session.sessionId,
        )?.currentModelId,
      ).toBe(modelServiceId);
    } finally {
      await client.closeSession(session.sessionId);
    }
  });

  // 【補足】ワークスペースのモデル設定（model preferences）でコンテキスト窓や推論強度を変更すると、
  // 既に存在するアイドルなセッションと、その後に作るセッションの両方に反映されることを検証する。
  it('applies saved route preferences to idle and newly created tasks', async () => {
    const workspace = client.workspaceByCwd(REPO_ROOT);
    const { models } = await workspace.modelPreferences();
    const route = models.find((model) => model.name === 'Startup test');
    expect(route?.contextLimit).toBe(200_000);

    const key = route!.key;
    const startupConfig = { modelServiceId: 'qwen-startup-test(openai)' };
    const create = () =>
      client.createOrAttachSession({
        workspaceCwd: REPO_ROOT,
        sessionId: randomUUID(),
        startupConfig,
      });

    const first = await create();
    let secondId: string | undefined;
    try {
      await workspace.updateModelPreferences({
        scope: 'user',
        changes: [
          { key, contextWindow: 128_000, reasoning: { effort: 'high' } },
        ],
      });
      const second = await create();
      secondId = second.sessionId;
      expect(await client.sessionContextUsage(first.sessionId)).toMatchObject({
        usage: { contextWindowSize: 128_000 },
      });
      expect(await client.sessionContextUsage(second.sessionId)).toMatchObject({
        usage: { contextWindowSize: 128_000 },
      });
      const firstConfig = await client.sessionContext(
        first.sessionId,
        first.clientId,
      );
      const secondConfig = await client.sessionContext(
        second.sessionId,
        second.clientId,
      );
      expect(firstConfig.state.configOptions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'reasoning_effort',
            currentValue: 'high',
          }),
        ]),
      );
      expect(secondConfig.state.configOptions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'reasoning_effort',
            currentValue: 'high',
          }),
        ]),
      );
      const readback = await workspace.modelPreferences();
      expect(
        readback.models.find(({ key: modelKey }) => modelKey === key)?.values
          .user.reasoning?.effort,
      ).toBe('high');
    } finally {
      await workspace.updateModelPreferences({
        scope: 'user',
        changes: [{ key, contextWindow: null, reasoning: { effort: null } }],
      });
      await client.closeSession(first.sessionId);
      if (secondId) await client.closeSession(secondId);
    }
  });

  // 【補足】共有設定の reasoningEffort: 'none' より、セッション作成時の startupConfig の 'high' が優先されて適用される
  // （effectiveReasoning も enabled/high）ことを確認する。続いて、プロバイダーが対応していない 'max' を指定すると
  // 422 startup_config_rejected で拒否され、そのセッションは作られずに後片付けされる（GET が 404）ことを検証する。
  it('applies high over shared none and tears down only rejected startup selections', async () => {
    const modelServiceId = 'qwen-startup-test(openai)';
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
      startupConfig: { modelServiceId, reasoningEffort: 'high' },
    });
    try {
      expect(session.startupConfigApplied).toEqual({
        modelServiceId,
        reasoningEffort: 'high',
        effectiveReasoning: { state: 'enabled', effort: 'high' },
      });
      const context = await client.sessionContext(
        session.sessionId,
        session.clientId,
      );
      expect(context.state.configOptions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'reasoning_effort',
            currentValue: 'high',
          }),
        ]),
      );
    } finally {
      await client.closeSession(session.sessionId);
    }
    const sessionId = randomUUID();
    const failed = await fetch(`${base}/session`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        cwd: REPO_ROOT,
        sessionId,
        startupConfig: { modelServiceId, reasoningEffort: 'max' },
      }),
    });
    const failureBody = await failed.json();
    expect(failed.status, JSON.stringify(failureBody)).toBe(422);
    expect(failureBody).toMatchObject({
      code: 'startup_config_rejected',
    });
    const missing = await fetch(`${base}/session/${sessionId}`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(missing.status).toBe(404);
  });

  // 【補足】standalone セッションでも、拒否された startupConfig での作成はロールバックされ（GET が 404）、
  // 呼び出し側が指定した同じセッション ID で、正しい設定のまま作り直せることを検証する。
  it('rolls back rejected standalone startup so its caller id can be reused', async () => {
    const sessionId = randomUUID();
    const modelServiceId = 'qwen-startup-test(openai)';
    await expect(
      client.createStandaloneSession({
        sessionId,
        startupConfig: { modelServiceId, reasoningEffort: 'max' },
      }),
    ).rejects.toMatchObject({
      status: 422,
      body: { code: 'startup_config_rejected' },
    });
    await expect(client.getStandaloneSession(sessionId)).rejects.toMatchObject({
      status: 404,
    });
    const retried = await client.createStandaloneSession({
      sessionId,
      startupConfig: { modelServiceId, reasoningEffort: 'high' },
    });
    try {
      expect(retried).toMatchObject({
        sessionId,
        modelApplied: true,
        startupConfigApplied: { modelServiceId, reasoningEffort: 'high' },
      });
    } finally {
      await client.closeSession(sessionId);
    }
  });

  it('bad modelServiceId keeps the session alive on the default model', async () => {
    // Per #3889 review A05Ym: when the requested model is rejected at
    // create-session time, the session stays operational on the
    // agent's default model. The caller gets a sessionId they can
    // retry the model switch against (via POST /session/:id/model).
    // Tearing the session down on model-switch failure would force
    // the caller into a 500 with no way to recover. The
    // `model_switch_failed` SSE event is the visible failure signal.
    //
    // Use REPO_ROOT (the daemon's bound workspace) — under #3803 §02
    // any other cwd would return 400 workspace_mismatch before the
    // session is even spawned.
    //
    // 日本語
    // #3889 のレビュー A05Ym に従う: セッション作成時に要求されたモデルが拒否されても、セッションは
    // エージェントの既定モデルで動作し続ける。呼び出し側は sessionId を受け取り、それを使ってモデル切り替えを
    // 再試行できる（POST /session/:id/model 経由）。モデル切り替え失敗でセッションを破棄すると、呼び出し側は
    // 回復手段のない 500 を受け取ることになる。目に見える失敗の合図は `model_switch_failed` の SSE イベントである。
    //
    // REPO_ROOT（daemon にバインドされたワークスペース）を使う — #3803 §02 の下では、それ以外の cwd は
    // セッションが起動される前に 400 workspace_mismatch を返す。
    const cwd = REPO_ROOT;
    const session = await client.createOrAttachSession({
      workspaceCwd: cwd,
      modelServiceId: 'definitely-not-a-real-model',
    });
    expect(session.sessionId).toBeTypeOf('string');
    // `attached` may be true or false depending on whether earlier
    // tests in this file already created a REPO_ROOT session. The
    // shape of the response is what matters here (sessionId present,
    // listWorkspaceSessions sees it).
    // `attached` は、このファイルの前のテストが既に REPO_ROOT のセッションを作っているかどうかで true にも false にもなる。
    // ここで重要なのは応答の形（sessionId があり、listWorkspaceSessions から見えること）である。
    expect(typeof session.attached).toBe('boolean');
    const sessions = await client.listWorkspaceSessions(cwd);
    expect(sessions.some((s) => s.sessionId === session.sessionId)).toBe(true);
    // No teardown — Stage 1 has no DELETE /session route, and the
    // session persists in `byId` until daemon shutdown.
    // 後片付けはしない — Stage 1 には DELETE /session ルートが無く、セッションは daemon の停止まで `byId` に残る。
    // 【注意: 実装との差異】現在は下の「DELETE /session/:id」の describe があり、DELETE ルートは存在する。
    // このコメントは当時（Stage 1）の事情のまま残っている。
  });

  it('rejects cross-workspace cwd with 400 workspace_mismatch (#3803 §02)', async () => {
    // The daemon is bound to REPO_ROOT (via `--workspace` in beforeAll).
    // A POST /session with `cwd: '/tmp'` (or any other absolute path
    // that doesn't canonicalize to REPO_ROOT) must reject with 400
    // `workspace_mismatch`, carrying both paths in the body so an
    // orchestrator-aware client can spawn / route to the right
    // daemon.
    // daemon は（beforeAll の `--workspace` で）REPO_ROOT にバインドされている。`cwd: '/tmp'`（または REPO_ROOT に
    // 正規化されない任意の絶対パス）での POST /session は 400 `workspace_mismatch` で拒否されなければならず、
    // ボディには両方のパスを含める。これによりオーケストレーターを意識したクライアントが、正しい daemon を
    // 起動したりそちらへ振り分けたりできる。
    const res = await fetch(`${base}/session`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ cwd: '/tmp' }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      code?: string;
      boundWorkspace?: string;
      requestedWorkspace?: string;
    };
    expect(body.code).toBe('workspace_mismatch');
    expect(body.boundWorkspace).toBe(REPO_ROOT);
    // The bridge canonicalizes the requested cwd via `realpathSync.native`
    // so the response carries the on-disk canonical form, NOT the literal
    // we POSTed. On macOS `/tmp` is a symlink to `/private/tmp`, so the
    // hardcoded `/tmp` literal would diverge there. Resolve the same way
    // the bridge does to keep the assertion portable.
    // ブリッジは要求された cwd を `realpathSync.native` で正規化するので、応答に含まれるのは POST した文字列そのものではなく
    // ディスク上の正規形である。macOS では `/tmp` は `/private/tmp` へのシンボリックリンクなので、`/tmp` を直書きすると
    // そこで食い違う。ブリッジと同じ方法で解決し、検証を移植可能（portable）に保つ。
    expect(body.requestedWorkspace).toBe(realpathSync.native('/tmp'));
  });

  it('omits cwd → falls back to bound workspace (#3803 §02)', async () => {
    // The route accepts an empty body and falls back to the daemon's
    // bound workspace. Asserting this end-to-end through a real
    // daemon process verifies the runQwenServe → createServeApp →
    // bridge plumbing for the fallback path.
    // このルートは空のボディも受け付け、daemon にバインドされたワークスペースにフォールバックする。
    // 本物の daemon プロセスを通してエンドツーエンドで検証することで、フォールバック経路における
    // runQwenServe → createServeApp → ブリッジ の配線を確かめる。
    const res = await fetch(`${base}/session`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const session = (await res.json()) as {
      sessionId?: string;
      workspaceCwd?: string;
    };
    expect(session.workspaceCwd).toBe(REPO_ROOT);
  });

  // 【補足】capabilities にバインドされたワークスペースのパスが含まれることを確認する。
  it('GET /capabilities surfaces workspaceCwd (#3803 §02)', async () => {
    const caps = await client.capabilities();
    expect(caps.workspaceCwd).toBe(REPO_ROOT);
  });
});

// 【補足】許可要求への投票 API の入力検証: optionId が空・欠落なら 400、形式は正しいが存在しない requestId なら 404。
describe('qwen serve — POST /permission/:requestId validation', () => {
  it('400 on empty optionId', async () => {
    const res = await fetch(`${base}/permission/req-1`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        outcome: { outcome: 'selected', optionId: '' },
      }),
    });
    expect(res.status).toBe(400);
  });

  it('400 on missing optionId', async () => {
    const res = await fetch(`${base}/permission/req-1`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ outcome: { outcome: 'selected' } }),
    });
    expect(res.status).toBe(400);
  });

  it('404 when valid vote targets unknown requestId', async () => {
    const res = await fetch(`${base}/permission/never-existed`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        outcome: { outcome: 'selected', optionId: 'allow' },
      }),
    });
    expect(res.status).toBe(404);
  });
});

// 【補足】SDK 側の防御の検証: SSE 購読のつもりが 200 + JSON（text/event-stream 以外）が返ってきた場合、
// SDK（DaemonClient.subscribeEvents）は黙って空のストリームとして扱わず DaemonHttpError を投げる。
// daemon は使わず、fetch を差し替えた偽クライアント（ghost）で検証する。
describe('qwen serve — SSE Content-Type guard (SDK side)', () => {
  it('throws DaemonHttpError when upstream returns 200 + JSON', async () => {
    const ghostFetch = async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const ghost = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: ghostFetch,
    });
    let threw: unknown = null;
    try {
      const it2 = ghost.subscribeEvents('s-1');
      await it2.next();
    } catch (err) {
      threw = err;
    }
    expect(threw).toBeInstanceOf(DaemonHttpError);
    expect((threw as DaemonHttpError).message).toMatch(/text\/event-stream/);
  });
});

describe('qwen serve — Last-Event-ID strict parsing', () => {
  it('malformed Last-Event-ID accepted but ignored', async () => {
    // Spawn a session so /events has somewhere to attach.
    // /events の接続先が存在するようにセッションを起動する。
    // 【補足】数値でない Last-Event-ID（'1abc'）はエラーにせず無視し、通常の SSE ストリームとして 200 を返すことを検証する。
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
    });
    const res = await fetch(`${base}/session/${session.sessionId}/events`, {
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        Accept: 'text/event-stream',
        'Last-Event-ID': '1abc',
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
    await res.body?.cancel();
  });
});

describe('qwen serve — cancel + list', () => {
  // 【補足】実行中プロンプトが無くても cancel は冪等（何度呼んでもエラーにならない）であることを検証する。
  it('cancel called twice does not throw', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
    });
    await client.cancel(session.sessionId);
    await client.cancel(session.sessionId);
  });

  // 【補足】ワークスペースのセッション一覧に生存中のセッションが含まれ、createdAt・clientCount・hasActivePrompt
  // などのメタデータが正しい型で返ることを検証する。
  it('listWorkspaceSessions returns the live session with metadata', async () => {
    await client.createOrAttachSession({ workspaceCwd: REPO_ROOT });
    const sessions = await client.listWorkspaceSessions(REPO_ROOT);
    expect(sessions.length).toBeGreaterThanOrEqual(1);
    expect(
      sessions.every((s: DaemonSessionSummary) => s.workspaceCwd === REPO_ROOT),
    ).toBe(true);
    const first = sessions[0]!;
    expect(first.createdAt).toBeDefined();
    expect(typeof first.createdAt).toBe('string');
    expect(typeof first.clientCount).toBe('number');
    expect(typeof first.hasActivePrompt).toBe('boolean');
  });
});

// 【補足】GET /goals（各セッションに設定された目標 /goal の一覧）の検証群。応答はバージョン付き（v: 1）で、
// droppedCount は問い合わせに失敗して結果から落としたセッション数。
describe('qwen serve — GET /goals', () => {
  const getGoals = async () => {
    const res = await fetch(`${base}/goals`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    return { status: res.status, body: await res.json() };
  };

  // 【補足】目標を持つセッションが無ければ空の一覧が返る。
  it('returns an empty, versioned list when no session has a goal', async () => {
    const { status, body } = await getGoals();
    expect(status).toBe(200);
    expect(body).toEqual({ v: 1, goals: [], droppedCount: 0 });
  });

  it('probes each live session over the bridge without reporting a goal', async () => {
    // The real round trip: serve -> bridge -> `sessionGoalGet` ext method in
    // the `qwen --acp` child -> back. A live session with no `/goal` must come
    // back as "no goal" rather than an error or a phantom entry.
    // 本物の往復: serve → ブリッジ → `qwen --acp` 子プロセス内の拡張メソッド `sessionGoalGet` → 戻り。
    // `/goal` を持たない生存中のセッションは、エラーや幻のエントリではなく「目標なし」として返ってこなければならない。
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
      sessionScope: 'thread',
    });
    try {
      const { status, body } = await getGoals();
      expect(status).toBe(200);
      // `droppedCount: 0` is the load-bearing half: it proves the ext-method
      // probe actually reached the child. A dropped probe would also yield an
      // empty `goals`, so that alone cannot tell success from a silent failure.
      // `droppedCount: 0` が検証の要: 拡張メソッドの問い合わせが実際に子プロセスまで届いたことを証明する。
      // 問い合わせが落ちた場合も `goals` は空になるので、それだけでは成功と黙った失敗を区別できない。
      expect(body).toEqual({ v: 1, goals: [], droppedCount: 0 });
    } finally {
      await client.closeSession(session.sessionId);
    }
  });

  // 【補足】/goals も Bearer 認証が必須（無ければ 401）。
  it('requires the bearer token', async () => {
    const res = await fetch(`${base}/goals`);
    expect(res.status).toBe(401);
  });
});

// 【補足】DELETE /session/:id（closeSession）の検証: 閉じたセッションは一覧から消え、二重に閉じてもエラーにならない
// （SDK 側が 2 回目の 404 を吸収して冪等にしている）。
describe('qwen serve — DELETE /session/:id', () => {
  it('204 on explicit close', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
      sessionScope: 'thread',
    });
    await client.closeSession(session.sessionId);
    const sessions = await client.listWorkspaceSessions(REPO_ROOT);
    expect(
      sessions.some(
        (s: DaemonSessionSummary) => s.sessionId === session.sessionId,
      ),
    ).toBe(false);
  });

  it('204 on double close (idempotent via 404 absorption)', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
      sessionScope: 'thread',
    });
    await client.closeSession(session.sessionId);
    await client.closeSession(session.sessionId);
  });
});

// 【補足】承認モード（approval mode）の永続化と復元の検証。セッションの子プロセスを完全に閉じてから（コールドロード）
// 再ロードしても、モードが保存された値で復元されることを順に確かめる:
// 1. yolo（Full Access）に設定 → 切断して閉じる → 再ロードで yolo が復元される（daemon の reload 後も同じ）。
// 2. loadSession 時に approvalMode: 'default' を明示指定すると上書きされ、その上書き値が次回以降も復元される。
// 3. planMode: true で auto-edit を指定（Plan モード + 実行時モード）→ 再ロードで currentModeId は 'plan'、
//    _meta.planExecutionMode は 'auto-edit' として復元される。
// waitUntilClosed は sessionStatus が 404 になる（＝最後のクライアントの切断でセッションが閉じた）まで待つ。
describe('qwen serve — session approval-mode recovery', () => {
  it('restores Full Access, explicit overrides, and Plan execution mode after cold load', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
      sessionScope: 'thread',
      sourceType: 'approval-mode-persistence-test',
      sourceId: `cold-load-${Date.now()}`,
    });
    expect(session.clientId).toBeTypeOf('string');
    expect(session.sourcePersisted).toBe(true);

    try {
      const waitUntilClosed = async () => {
        await expect
          .poll(
            async () => {
              try {
                await client.sessionStatus(session.sessionId);
                return false;
              } catch (error) {
                return error instanceof DaemonHttpError && error.status === 404;
              }
            },
            { timeout: 15_000 },
          )
          .toBe(true);
      };
      await client.setSessionApprovalMode(session.sessionId, 'yolo');
      await client.detachSession(session.sessionId, session.clientId);
      await waitUntilClosed();

      const restored = await client.loadSession(session.sessionId, {
        workspaceCwd: REPO_ROOT,
      });
      const modes = restored.state.modes as { currentModeId?: string };
      const configOptions = restored.state.configOptions as Array<{
        id: string;
        currentValue: string;
      }>;

      expect(modes.currentModeId).toBe('yolo');
      expect(
        configOptions.find((option) => option.id === 'mode'),
      ).toMatchObject({ currentValue: 'yolo' });

      await client.reload({ clientId: restored.clientId });
      const afterReload = await client.loadSession(session.sessionId, {
        workspaceCwd: REPO_ROOT,
      });
      expect(
        (afterReload.state.modes as { currentModeId?: string }).currentModeId,
      ).toBe('yolo');
      await client.detachSession(session.sessionId, afterReload.clientId);

      expect(restored.clientId).toBeTypeOf('string');
      await client.detachSession(session.sessionId, restored.clientId);
      await waitUntilClosed();
      const overridden = await client.loadSession(session.sessionId, {
        workspaceCwd: REPO_ROOT,
        approvalMode: 'default',
      });
      expect(
        (overridden.state.modes as { currentModeId?: string }).currentModeId,
      ).toBe('default');

      expect(overridden.clientId).toBeTypeOf('string');
      await client.detachSession(session.sessionId, overridden.clientId);
      await waitUntilClosed();
      const restoredOverride = await client.loadSession(session.sessionId, {
        workspaceCwd: REPO_ROOT,
      });
      expect(
        (restoredOverride.state.modes as { currentModeId?: string })
          .currentModeId,
      ).toBe('default');

      await client.setSessionApprovalMode(session.sessionId, 'yolo');
      await client.setSessionApprovalMode(session.sessionId, 'yolo', {
        planMode: true,
      });
      await client.setSessionApprovalMode(session.sessionId, 'auto-edit', {
        planMode: true,
      });
      expect(restoredOverride.clientId).toBeTypeOf('string');
      await client.detachSession(session.sessionId, restoredOverride.clientId);
      await waitUntilClosed();

      const restoredPlan = await client.loadSession(session.sessionId, {
        workspaceCwd: REPO_ROOT,
      });
      const planModes = restoredPlan.state.modes as {
        currentModeId?: string;
        _meta?: { planExecutionMode?: string };
      };
      expect(planModes.currentModeId).toBe('plan');
      expect(planModes._meta?.planExecutionMode).toBe('auto-edit');
    } finally {
      await client.closeSession(session.sessionId).catch(() => undefined);
    }
  }, 45_000);
});

// 【補足】PATCH /session/:id/metadata の検証: displayName の更新が一覧に反映され、文字列以外の値は 400 になる。
describe('qwen serve — PATCH /session/:id/metadata', () => {
  it('updates displayName', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
      sessionScope: 'thread',
    });
    await client.updateSessionMetadata(session.sessionId, {
      displayName: 'Integration Test Session',
    });
    const sessions = await client.listWorkspaceSessions(REPO_ROOT);
    const updated = sessions.find(
      (s: DaemonSessionSummary) => s.sessionId === session.sessionId,
    );
    expect(updated?.displayName).toBe('Integration Test Session');
    await client.closeSession(session.sessionId);
  });

  it('400 on non-string displayName', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
      sessionScope: 'thread',
    });
    const res = await fetch(`${base}/session/${session.sessionId}/metadata`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ displayName: 42 }),
    });
    expect(res.status).toBe(400);
    await client.closeSession(session.sessionId);
  });
});

describe('qwen serve — POST /session/:id/continue', () => {
  // Real-daemon wiring check for the continuation lifecycle path
  // (route → bridge.continueSession → control method → agent
  // continueLastTurn). Model-free: a fresh session has no interrupted turn,
  // so the pre-check rejects and no continuation turn is dispatched — the
  // happy/reject path that exercises the full HTTP round-trip.
  //
  // 日本語
  // 継続（continuation）のライフサイクル経路（ルート → bridge.continueSession → 制御メソッド → エージェントの
  // continueLastTurn）を本物の daemon で配線確認する。モデル不要: 新しいセッションには中断されたターンが無いので、
  // 事前チェックで拒否され、継続ターンは送出されない — HTTP の往復全体を通す「正常に拒否される」経路である。
  it('returns accepted:false on a session with no interrupted turn', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
      sessionScope: 'thread',
    });
    const res = await fetch(`${base}/session/${session.sessionId}/continue`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      accepted: false,
      interruption: 'none',
    });
    await client.closeSession(session.sessionId);
  });
});

describe('qwen serve — prompt clientId admission', () => {
  // Validates the three real-daemon behaviors that DaemonSessionClient's
  // clientId self-heal relies on (see
  // docs/design/2026-06-24-daemon-clientid-self-heal-design.md).
  // Model-free: prompt admission (where invalid_client_id is decided) runs
  // before any model call, so promptNonBlocking returns 202 on acceptance
  // without reaching the (unreachable, fake) model.
  //
  // 日本語
  // DaemonSessionClient の clientId 自己修復（self-heal）が依存する、本物の daemon の 3 つの挙動を検証する
  // （docs/design/2026-06-24-daemon-clientid-self-heal-design.md を参照）。
  // モデル不要: プロンプトの受付（invalid_client_id が判定される場所）はモデル呼び出しより前に行われるので、
  // promptNonBlocking は受付時に（到達不能な偽の）モデルへ届く前に 202 を返す。
  it('rejects an unregistered prompt clientId and re-registers via resume', async () => {
    const session = await client.createOrAttachSession({
      workspaceCwd: REPO_ROOT,
      sessionScope: 'thread',
    });
    const prompt = { prompt: [{ type: 'text', text: 'hi' }] };

    // (1) An unregistered clientId (e.g. one held across a daemon restart) is
    //     rejected at admission with 400 invalid_client_id — the exact signal
    //     the SDK self-heals on.
    // (1) 未登録の clientId（例: daemon の再起動をまたいで保持していたもの）は、受付時に 400 invalid_client_id で
    //     拒否される — これがまさに SDK が自己修復のきっかけにする合図である。
    const rejected = await client
      .promptNonBlocking(
        session.sessionId,
        prompt,
        undefined,
        'client-never-registered',
      )
      .catch((err: unknown) => err);
    expect(rejected).toBeInstanceOf(DaemonHttpError);
    expect((rejected as DaemonHttpError).status).toBe(400);
    expect((rejected as DaemonHttpError).body).toMatchObject({
      code: 'invalid_client_id',
    });

    // (2) resume re-registers and mints a fresh, valid clientId.
    // (2) resume で再登録し、新しい有効な clientId を発行する。
    const reattached = await client.resumeSession(session.sessionId, {
      workspaceCwd: REPO_ROOT,
    });
    expect(reattached.clientId).toBeTypeOf('string');
    expect(reattached.clientId).not.toBe('client-never-registered');

    // (3) Retrying admission with the fresh clientId is accepted (202),
    //     proving reattach + retry recovers the turn end-to-end.
    // (3) 新しい clientId で受付を再試行すると受け付けられ（202）、再接続 + 再試行でターンが
    //     エンドツーエンドで回復することを証明する。
    const accepted = await client.promptNonBlocking(
      session.sessionId,
      prompt,
      undefined,
      reattached.clientId,
    );
    expect(accepted).toMatchObject({ promptId: expect.any(String) });

    // The accepted turn dispatches to the unreachable fake model
    // asynchronously; cancel so nothing lingers past the test.
    // 受け付けられたターンは到達不能な偽モデルへ非同期に送出される。テスト後に何も残らないようキャンセルする。
    await client.cancel(session.sessionId, reattached.clientId).catch(() => {});
    await client.closeSession(session.sessionId);
  });
});

// 【補足】セッションのアーカイブ/削除（archive coordinator）を本物の HTTP 経由で検証する群。
// アーカイブは chats/<id>.jsonl を chats/archive/ へ移動する操作。worktree サイドカー（<id>.worktree.json、
// セッションに紐づく git worktree の情報）の扱いも検証する。
describe('qwen serve — archive coordinator over real HTTP', () => {
  // 【補足】2 セッションを一括アーカイブ → 一括アーカイブ解除し、履歴ファイルがバイト単位で変わらずに
  // 移動して戻ること、処理後も daemon が健全（/health が 200）であることを検証する。
  it('preserves original transcript records through real HTTP archive and unarchive', async () => {
    const sessionIds = [randomUUID(), randomUUID()];
    // Titles unique per attempt keep unarchive off its retitle-on-collision
    // path, which legitimately appends a custom_title record to the restored
    // transcript; a retried attempt would otherwise collide with the previous
    // attempt's restored sessions.
    // 試行ごとに一意なタイトルにすることで、アーカイブ解除が「タイトル衝突時の改名」経路に入らないようにする。
    // その経路は復元した履歴に custom_title レコードを正当に追記するためで、そうしないと再試行時に
    // 前回の試行で復元したセッションと衝突してしまう。
    const titles = sessionIds.map((sessionId) => `archive me ${sessionId}`);
    const activePaths = sessionIds.map((sessionId, index) =>
      writePersistedTranscript(sessionId, [
        chatRecord(sessionId, 'u-1', null, titles[index]!),
        chatRecord(sessionId, 'a-1', 'u-1', 'assistant reply to preserve'),
        {
          uuid: 'system-1',
          parentUuid: 'a-1',
          sessionId,
          timestamp: '2026-07-08T00:00:02.000Z',
          type: 'system',
          subtype: 'custom_title',
          cwd: REPO_ROOT,
          version: '1.0.0',
          systemPayload: {
            customTitle: titles[index]!,
            titleSource: 'auto',
          },
        },
      ]),
    );
    const archivedPaths = activePaths.map((activePath) =>
      path.join(path.dirname(activePath), 'archive', path.basename(activePath)),
    );
    const transcriptBytes = activePaths.map((activePath) =>
      readFileSync(activePath),
    );

    const archived = await client.archiveSessionsData(sessionIds, {
      requireIdle: false,
    });
    expect(archived.archived).toEqual(sessionIds);
    expect(archived.errors).toEqual([]);
    for (const [index, activePath] of activePaths.entries()) {
      expect(existsSync(activePath)).toBe(false);
      expect(existsSync(archivedPaths[index]!)).toBe(true);
      expect(readFileSync(archivedPaths[index]!)).toEqual(
        transcriptBytes[index],
      );
    }

    const unarchived = await client.unarchiveSessionsData(sessionIds);
    expect(unarchived.unarchived).toEqual(sessionIds);
    expect(unarchived.errors).toEqual([]);
    for (const [index, activePath] of activePaths.entries()) {
      expect(existsSync(activePath)).toBe(true);
      expect(existsSync(archivedPaths[index]!)).toBe(false);
      expect(readFileSync(activePath)).toEqual(transcriptBytes[index]);
    }
    expect(
      (await fetch(`${base}/health`)).status,
      'daemon remains healthy after both batches',
    ).toBe(200);
  });

  // 【補足】サイドカーのパスにリンク先の無いシンボリックリンク（dangling symlink）を置くと、アーカイブは
  // 「unsafe sidecar file type」として拒否され、履歴はアクティブのまま残ることを検証する（不正なリンク経由の操作を防ぐ）。
  it('refuses a dangling sidecar symlink over real HTTP and leaves the transcript active', async () => {
    const sessionId = randomUUID();
    const activePath = writePersistedTranscript(sessionId, [
      chatRecord(sessionId, 'u-1', null, 'do not archive'),
    ]);
    const sidecarPath = activePath.replace(/\.jsonl$/, '.worktree.json');
    symlinkSync(path.join(homeDir, 'missing-sidecar-target'), sidecarPath);
    const archivedPath = path.join(
      path.dirname(activePath),
      'archive',
      path.basename(activePath),
    );

    const result = await client.archiveSessionsData([sessionId], {
      requireIdle: false,
    });

    expect(result.archived).toEqual([]);
    expect(result.errors).toEqual([
      expect.objectContaining({
        sessionId,
        error: expect.stringContaining('unsafe sidecar file type'),
      }),
    ]);
    expect(existsSync(activePath)).toBe(true);
    expect(existsSync(archivedPath)).toBe(false);
  });

  // 【補足】削除（POST /sessions/delete）の場合は、壊れたサイドカーのシンボリックリンクがあっても削除は成功し、
  // リンク自体は取り除かれ、checkout（worktree の実体）は保全した旨の警告が daemon の stderr に出ることを検証する。
  it('warns and unlinks a dangling sidecar symlink on real HTTP delete', async () => {
    // Wait for the boot-time retention sweep to finish before planting the
    // dangling symlink so the preserve warning below can only come from
    // POST /sessions/delete, not from the background startup sweep.
    // 起動時の保持期間スイープ（retention sweep）が終わるのを待ってから壊れたシンボリックリンクを置く。これにより、
    // 下の保全の警告がバックグラウンドの起動時スイープではなく POST /sessions/delete からのみ来るようにする。
    await expect
      .poll(() => daemonStderr, { timeout: 10_000 })
      .toMatch(
        /retention candidates|worktree retention (?:preserved state|paused)/,
      );

    const sessionId = randomUUID();
    const activePath = writePersistedTranscript(sessionId, [
      chatRecord(sessionId, 'u-1', null, `delete dangling ${sessionId}`),
    ]);
    const sidecarPath = activePath.replace(/\.jsonl$/, '.worktree.json');
    symlinkSync(
      path.join(homeDir, 'missing-delete-sidecar-target'),
      sidecarPath,
    );

    const stderrStart = daemonStderr.length;
    const result = await client.deleteSessionsData([sessionId]);

    expect(result.removed).toEqual([sessionId]);
    expect(result.errors).toEqual([]);
    expect(existsSync(activePath)).toBe(false);
    expect(lstatSync(sidecarPath, { throwIfNoEntry: false })).toBeUndefined();
    await expect
      .poll(() => daemonStderr.slice(stderrStart), { timeout: 5_000 })
      .toContain(
        `worktree cleanup preserved checkout action=delete session="${sessionId}" reason="unreadable sidecar (unsafe sidecar file type)"`,
      );
  });

  // 【補足】サイドカーのパスにディレクトリを置いて削除（unlink）を失敗させても、セッション削除自体は成功し、
  // 「worktree sidecar not removed」が daemon の stderr に記録されることを検証する（失敗を黙殺しない）。
  it('logs worktree sidecar unlink failures to daemon stderr on real HTTP delete', async () => {
    await expect
      .poll(() => daemonStderr, { timeout: 10_000 })
      .toMatch(
        /retention candidates|worktree retention (?:preserved state|paused)/,
      );

    const sessionId = randomUUID();
    const activePath = writePersistedTranscript(sessionId, [
      chatRecord(sessionId, 'u-1', null, `delete eisdir ${sessionId}`),
    ]);
    const sidecarPath = activePath.replace(/\.jsonl$/, '.worktree.json');
    // A directory at the sidecar path makes unlinkSync fail on every platform
    // (EISDIR / EPERM), even under root or Windows.
    // サイドカーのパスにディレクトリがあると、root 権限や Windows であっても、どのプラットフォームでも
    // unlinkSync が失敗する（EISDIR / EPERM）。
    mkdirSync(sidecarPath);

    try {
      const stderrStart = daemonStderr.length;
      const result = await client.deleteSessionsData([sessionId]);

      expect(result.removed).toEqual([sessionId]);
      expect(result.errors).toEqual([]);
      expect(existsSync(activePath)).toBe(false);
      expect(lstatSync(sidecarPath, { throwIfNoEntry: false })).toBeDefined();
      await expect
        .poll(() => daemonStderr.slice(stderrStart), { timeout: 5_000 })
        .toMatch(
          new RegExp(
            `qwen serve: worktree sidecar not removed: .*${sessionId}\\.worktree\\.json`,
          ),
        );
    } finally {
      rmSync(sidecarPath, { recursive: true, force: true });
    }
  });
});
