/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Reusable helpers for `qwen serve` daemon tests:
 *
 *   - `spawnDaemon` lifts the inline `beforeAll` boot pattern from
 *     `qwen-serve-routes.test.ts` / `qwen-serve-streaming.test.ts` into one
 *     place so test files don't reimplement port-0 wait + token + workspace
 *     pinning + SIGTERM teardown.
 *   - `getRssMB` / `startRssPolling` sample the daemon process's RSS via
 *     `ps -o rss=`. POSIX-only (no Windows). Used to capture the RSS curve
 *     across session counts.
 *   - `countDescendants` walks the daemon's process tree via `pgrep -P`
 *     (matches the existing inline pattern at
 *     `qwen-serve-streaming.test.ts:144`, with optional filtered subtree
 *     matching). Used to surface the P1 "MCP child × session"
 *     amplification before the M2 shared-pool fix.
 *   - `percentiles` is a dependency-free p50/p90/p99 calculator for the
 *     prompt-latency suite.
 *   - `consumeSseEvents` drives the daemon's SSE stream at a configurable
 *     rate so the SSE backpressure tests can observe `client_evicted`.
 *
 * Skip-on-Windows is the caller's responsibility: at the top of every test
 * file that imports this harness, gate with
 * `if (process.platform === 'win32') describe.skip(...)`. The harness
 * functions assume `ps` and `pgrep` are present.
 *
 * 日本語
 * `qwen serve`（daemon）テスト用の再利用可能なヘルパー群:
 *
 *   - `spawnDaemon` は `qwen-serve-routes.test.ts` / `qwen-serve-streaming.test.ts` にあった
 *     `beforeAll` 内の起動処理を 1 か所に集約したもの。これによりテストファイルごとに
 *     ポート 0 での待受待ち・トークン・ワークスペース固定・SIGTERM による後始末を再実装しなくて済む。
 *   - `getRssMB` / `startRssPolling` は `ps -o rss=` で daemon プロセスの RSS を採取する。POSIX 専用
 *     （Windows 不可）。セッション数に応じた RSS の推移を記録するために使う。
 *   - `countDescendants` は `pgrep -P` で daemon のプロセスツリーをたどる
 *     （`qwen-serve-streaming.test.ts:144` にあったインライン実装と同じ方式で、任意でサブツリーの絞り込みも可能）。
 *     M2 の共有プール修正の前に存在した P1 問題「MCP 子プロセス × セッション数」の増幅を可視化するために使う。
 *   - `percentiles` はプロンプト遅延スイート用の、依存ライブラリ無しの p50/p90/p99 計算器。
 *   - `consumeSseEvents` は daemon の SSE ストリームを任意の速度で消費し、
 *     SSE のバックプレッシャー（backpressure）テストで `client_evicted` を観測できるようにする。
 *
 * Windows でのスキップは呼び出し側の責任: このハーネスを import するすべてのテストファイルの先頭で
 * `if (process.platform === 'win32') describe.skip(...)` のようにガードすること。
 * ハーネスの関数は `ps` と `pgrep` が存在する前提で動く。
 *
 * 【補足】このファイルの役割: integration-tests/cli/ 配下の多数の daemon 系テスト
 * （qwen-serve-*.test.ts、daemon-workflow-*.test.ts、qwen-daemon-*-benchmark.test.ts など）や
 * integration-tests/qwen-live-harness.ts、generated-ui-acceptance/harness.ts から使われる共通基盤。
 * daemon の停止処理と待受行の正規表現は integration-tests/helpers/daemon-process.ts に委譲している。
 * ファイル名先頭の `_` は「テストファイルではなくヘルパー」であることを示す命名慣習【推測】。
 */

import {
  spawn,
  type ChildProcess,
  execFileSync,
  type ExecFileSyncOptionsWithStringEncoding,
} from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DaemonClient, type SubscribeOptions } from '@qwen-code/sdk';
import {
  hashMcpServerConfig,
  type MCPServerConfig,
} from '@qwen-code/qwen-code-core';
import { LISTENING_LINE_RE, stopDaemon } from '../helpers/daemon-process.js';

// 【補足】ハーネス利用者が helpers/daemon-process.js を直接 import しなくて済むよう再エクスポートしている。
export { LISTENING_LINE_RE };

// 【補足】ESM には CommonJS の __dirname が無いため、import.meta.url から自前で求めている。
const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Default workspace and CLI binary resolution mirrors the existing
 * `qwen-serve-routes.test.ts` constants so callers that copy/paste between
 * test files don't see drift.
 *
 * 日本語
 * 既定のワークスペースと CLI バイナリの解決方法は、既存の `qwen-serve-routes.test.ts` の定数と揃えてある。
 * テストファイル間でコピー＆ペーストしても値がずれないようにするため。
 */
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, '../..');
export const DEFAULT_TOKEN = 'integration-test-token';
export const DEFAULT_CLI_BIN =
  process.env['TEST_CLI_PATH'] ??
  path.resolve(__dirname, '../../packages/cli/dist/index.js');

export interface SpawnDaemonOptions {
  /**
   * Workspace path the daemon binds to (`--workspace`). Defaults to repo
   * root. Tests measuring MCP amplification or wanting their own settings
   * file should pass a temp dir created via `prepareWorkspace`.
   *
   * 日本語
   * daemon が紐づくワークスペースのパス（`--workspace`）。既定はリポジトリルート。
   * MCP の増幅を測るテストや独自の設定ファイルを使いたいテストは、`prepareWorkspace` で作った一時ディレクトリを渡すこと。
   * 【注意: 実装との差異】`prepareWorkspace` という関数はこのリポジトリに存在しない。実際には下の
   * `makeTempWorkspace` で一時ディレクトリを作り、`writeWorkspaceSettings` で設定を書くのが該当する。
   */
  workspaceCwd?: string;
  /** Bearer token. Defaults to the same string the existing tests use. （Bearer トークン。既定は既存テストと同じ文字列） */
  token?: string;
  /**
   * CLI binary path. Defaults to `TEST_CLI_PATH` env or `dist/cli.js`.
   *
   * 日本語
   * CLI バイナリのパス。既定は環境変数 `TEST_CLI_PATH`、無ければ `dist/cli.js`。
   * 【注意: 実装との差異】実際の既定値（DEFAULT_CLI_BIN）は `packages/cli/dist/index.js` であり、`dist/cli.js`（バンドル）ではない。
   */
  cliBin?: string;
  /** Boot deadline for the listening-on regex parse. Default 10s. （待受行の検出までの起動期限。既定 10 秒） */
  bootTimeoutMs?: number;
  /** Extra args appended after the standard ones. （標準引数の後ろに追加する引数。後勝ちなので標準引数を上書きできる） */
  extraArgs?: string[];
  /** Optional env additions for the spawned daemon. （起動する daemon に追加する環境変数） */
  env?: Record<string, string>;
  /**
   * Patterns of inherited `process.env` keys to drop before merging `env`.
   * Hermetic rigs use this to strip host-session leakage (`QWEN_*`,
   * `OPENAI_*`, proxy vars) that would otherwise redirect storage or
   * credentials inside the daemon and its ACP children.
   *
   * 日本語
   * `env` をマージする前に、継承した `process.env` から取り除くキーのパターン。
   * 外部環境から隔離された（hermetic）テスト環境では、これを使ってホスト側セッションからの漏れ込み
   * （`QWEN_*`、`OPENAI_*`、プロキシ変数）を除去する。除去しないと daemon やその ACP 子プロセスの
   * 保存先や認証情報が別の場所に向いてしまう。
   */
  envDrop?: readonly RegExp[];
}

// 【補足】spawnDaemon の戻り値。client は @qwen-code/sdk の DaemonClient（HTTP/SSE で daemon と通信する）、
// daemon は子プロセスのハンドル、base は "http://127.0.0.1:<port>" のベース URL。
// stdoutBuf/stderrBuf を { value } オブジェクトにしているのは、参照を共有して後から蓄積内容を読めるようにするため
// （文字列はイミュータブルなので、そのまま返すとコピーになってしまう）。
export interface SpawnedDaemon {
  client: DaemonClient;
  daemon: ChildProcess;
  port: number;
  base: string;
  workspaceCwd: string;
  token: string;
  /** Drain stdout into this buffer for post-mortem if a test fails. （テスト失敗時の事後調査用に stdout をこのバッファへ溜める） */
  stdoutBuf: { value: string };
  /**
   * Drain stderr similarly — surface on dispose if exit code != 0.
   *
   * 日本語
   * stderr も同様に溜める — 終了コードが 0 以外なら dispose 時に表示する。
   * 【注意: 実装との差異】現在の dispose は helpers/daemon-process.ts の stopDaemon を呼ぶだけで、stderr を表示する処理は無い。
   */
  stderrBuf: { value: string };
  /** Idempotent. Resolves once the daemon has exited (see `stopDaemon`). （冪等。daemon の終了後に resolve する。`stopDaemon` 参照） */
  dispose: () => Promise<void>;
}

// 【補足】MCP プロセスを探すときにたどる ACP 子プロセス以下の最大深さ（pgrepMatchingDescendants で使用）。
const MATCHED_DESCENDANT_DEPTH = 4;

// 【補足】`node <CLI> serve --port 0 ...` で daemon を起動し、待受ポートが判明するまで待って SpawnedDaemon を返す。
// 典型的には各テストの beforeAll で呼び、afterAll で dispose() する。
// 起動失敗（タイムアウト・早期終了）の場合は stdout/stderr を含むエラーで reject する。

export async function spawnDaemon(
  opts: SpawnDaemonOptions = {},
): Promise<SpawnedDaemon> {
  const workspaceCwd = opts.workspaceCwd ?? DEFAULT_REPO_ROOT;
  const token = opts.token ?? DEFAULT_TOKEN;
  const cliBin = opts.cliBin ?? DEFAULT_CLI_BIN;
  const bootTimeoutMs = opts.bootTimeoutMs ?? 10_000;
  const extraArgs = opts.extraArgs ?? [];

  const args = [
    cliBin,
    'serve',
    '--port',
    '0',
    '--token',
    token,
    '--hostname',
    '127.0.0.1',
    '--workspace',
    workspaceCwd,
    // Session contracts, not host-load admission, are under test here.
    // Keep a shared runner's real load out of every fixture's creation
    // path; a caller that tests the gate itself passes --load-admission
    // in extraArgs, which yargs resolves last.
    // ここで検証するのはセッションの契約であり、ホスト負荷による受付制御（load admission）ではない。
    // 共有ランナーの実際の負荷が各フィクスチャのセッション作成経路に影響しないようにする。
    // 受付制御そのものを検証する呼び出し側は extraArgs で --load-admission を渡す（yargs は後に指定された値を採用する）。
    '--no-load-admission',
    '--initialize-timeout-ms',
    '60000',
    ...extraArgs,
  ];

  // 【補足】envDrop が指定されていれば、パターンに一致するキーを除いた環境変数を作る。
  // `?.` はオプショナルチェーン（null/undefined なら undefined を返す。Java の Optional.map に近い）。
  const inheritedEnv = opts.envDrop?.length
    ? Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) => !opts.envDrop!.some((pattern) => pattern.test(key)),
        ),
      )
    : process.env;
  const daemon = spawn(process.execPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...inheritedEnv, ...opts.env },
  });

  const stdoutBuf = { value: '' };
  const stderrBuf = { value: '' };
  daemon.stdout?.on('data', (chunk: Buffer) => {
    stdoutBuf.value += chunk.toString();
  });
  daemon.stderr?.on('data', (chunk: Buffer) => {
    stderrBuf.value += chunk.toString();
  });

  // Parse the listening port from stdout. Mirrors the pattern in
  // qwen-serve-routes.test.ts: capture the timer handle so a successful
  // resolution clears it (an un-cleared 10s timer leaks past the spawn
  // promise and shows up as flaky test timeouts on slow CI).
  //
  // 日本語
  // stdout から待受ポートを読み取る。qwen-serve-routes.test.ts と同じ方式で、タイマーのハンドルを保持しておき、
  // 正常に確定したらそれを解除する（解除し忘れた 10 秒タイマーは spawn の Promise より長生きし、
  // 遅い CI で不安定なテストタイムアウトとして現れる）。
  // 【補足】settled フラグにより、待受行検出・早期終了・タイムアウトのうち最初の 1 つだけで確定する。
  const port = await new Promise<number>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      daemon.stdout?.off('data', onData);
      daemon.off('exit', onExit);
      clearTimeout(bootTimer);
    };
    const fail = (err: Error, kill = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (kill && daemon.exitCode === null) {
        daemon.kill('SIGTERM');
      }
      reject(err);
    };
    const bootTimer = setTimeout(() => {
      fail(
        new Error(
          `daemon boot timeout after ${bootTimeoutMs}ms:\n` +
            `stdout=${stdoutBuf.value}\nstderr=${stderrBuf.value}`,
        ),
        true,
      );
    }, bootTimeoutMs);
    const onData = (_chunk: Buffer) => {
      const port = stdoutBuf.value.match(LISTENING_LINE_RE)?.groups?.['port'];
      if (!port || settled) return;
      settled = true;
      cleanup();
      resolve(Number(port));
    };
    const onExit = (code: number | null) => {
      fail(
        new Error(
          `daemon exited with ${code} before listening:\n` +
            `stdout=${stdoutBuf.value}\nstderr=${stderrBuf.value}`,
        ),
      );
    };
    daemon.stdout!.on('data', onData);
    daemon.once('exit', onExit);
  });

  const base = `http://127.0.0.1:${port}`;
  const client = new DaemonClient({ baseUrl: base, token });

  const dispose = () => stopDaemon(daemon);

  return {
    client,
    daemon,
    port,
    base,
    workspaceCwd,
    token,
    stdoutBuf,
    stderrBuf,
    dispose,
  };
}

/**
 * Write a `.qwen/settings.json` into `workspaceCwd` so the daemon picks up
 * `mcpServers` (and any other settings) at boot. Caller is responsible for
 * cleaning up the temp dir if they created one. Returns the absolute
 * settings file path for visibility in test output.
 *
 * 日本語
 * `workspaceCwd` に `.qwen/settings.json` を書き込み、daemon が起動時に `mcpServers`（およびその他の設定）を
 * 読み込めるようにする。一時ディレクトリを作った場合、その後始末は呼び出し側の責任。
 * テスト出力で確認しやすいよう、設定ファイルの絶対パスを返す。
 */
export function writeWorkspaceSettings(
  workspaceCwd: string,
  settings: Record<string, unknown>,
): string {
  const settingsDir = path.join(workspaceCwd, '.qwen');
  fs.mkdirSync(settingsDir, { recursive: true });
  const settingsPath = path.join(settingsDir, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  return settingsPath;
}

/**
 * Pre-approve gated (workspace / project scope, #4615) MCP servers for
 * `workspaceCwd` so the daemon's `qwen --acp` child connects them instead of
 * skipping them as pending-approval. Servers declared in `.qwen/settings.json`
 * are workspace-scoped and therefore gated: absent a stored approval, discovery
 * skips them BEFORE any spawn, which makes the MCP-amplification suite time out
 * waiting for grandchildren that never appear.
 *
 * Writes a standalone approvals file (NOT the developer's global
 * `~/.qwen/mcpApprovals.json`) under the workspace and returns the env that
 * points the daemon — and, by inheritance, its acp child — at it. Pass the
 * returned env to `spawnDaemon({ env })`. The approval hash binds to the same
 * behavioral fields the child hashes (`scope` is provenance-only and excluded),
 * so the plain settings config is sufficient. Mirrors the pre-approval pattern
 * in `simple-mcp-server.test.ts`.
 *
 * 日本語
 * `workspaceCwd` について、承認が必要な（ワークスペース/プロジェクトスコープ、#4615）MCP サーバーを事前承認し、
 * daemon の `qwen --acp` 子プロセスがそれらを承認待ちとしてスキップせずに接続するようにする。
 * `.qwen/settings.json` で宣言されたサーバーはワークスペーススコープなので承認対象になる。保存済みの承認が無いと、
 * ディスカバリーは起動（spawn）前にそれらをスキップするため、MCP 増幅スイートは現れない孫プロセスを待ってタイムアウトする。
 *
 * 承認ファイルは開発者のグローバルな `~/.qwen/mcpApprovals.json` ではなく、ワークスペース配下の独立したファイルに書き、
 * daemon（と、継承により acp 子プロセス）がそのファイルを参照するための環境変数を返す。
 * 戻り値の env は `spawnDaemon({ env })` に渡すこと。承認ハッシュは子プロセス側がハッシュするのと同じ振る舞いに関わる
 * フィールドに結び付く（`scope` は由来情報にすぎないので除外される）ため、素の設定内容だけで十分。
 * `simple-mcp-server.test.ts` の事前承認パターンと同じやり方。
 */
export function approveWorkspaceMcpServers(
  workspaceCwd: string,
  servers: Record<string, MCPServerConfig>,
): Record<string, string> {
  const approvalsPath = path.join(workspaceCwd, '.qwen', 'mcpApprovals.json');
  const project: Record<string, { hash: string; status: 'approved' }> = {};
  for (const [name, config] of Object.entries(servers)) {
    project[name] = { hash: hashMcpServerConfig(config), status: 'approved' };
  }
  // Key by the canonical (realpath) workspace, NOT `path.resolve`: the daemon
  // canonicalizes `--workspace` (e.g. macOS `/var` → `/private/var`) and the
  // acp child looks approvals up under that resolved path. Keying by the
  // un-resolved temp path would miss, leaving the servers pending.
  // `path.resolve` ではなく正規化済み（realpath）のワークスペースパスをキーにする。daemon は `--workspace` を正規化し
  // （例: macOS の `/var` → `/private/var`）、acp 子プロセスはその解決後のパスで承認を探す。
  // 未解決の一時パスをキーにすると一致せず、サーバーは承認待ちのままになる。
  const root = fs.realpathSync(workspaceCwd);
  fs.mkdirSync(path.dirname(approvalsPath), { recursive: true });
  fs.writeFileSync(approvalsPath, JSON.stringify({ [root]: project }, null, 2));
  return { QWEN_CODE_MCP_APPROVALS_PATH: approvalsPath };
}

/**
 * One-shot RSS read via `ps -o rss= -p <pid>`. Returns megabytes (rounded
 * to 1 decimal). Returns NaN if the process is gone or `ps` errored — call
 * sites should treat NaN as "skip this sample" rather than fail loudly.
 *
 * 日本語
 * `ps -o rss= -p <pid>` で RSS を 1 回読み取る。単位は MB（小数第 1 位に丸め）。
 * プロセスが消えている、または `ps` がエラーになった場合は NaN を返す。呼び出し側は NaN を
 * 「このサンプルは捨てる」として扱い、大きく失敗させないこと。
 */
export function getRssMB(pid: number): number {
  const psOpts: ExecFileSyncOptionsWithStringEncoding = {
    encoding: 'utf8',
    timeout: 2_000,
    stdio: ['ignore', 'pipe', 'ignore'],
  };
  try {
    const out = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], psOpts);
    const kb = parseInt(out.trim(), 10);
    if (!Number.isFinite(kb) || kb <= 0) return NaN;
    return Math.round((kb / 1024) * 10) / 10;
  } catch {
    return NaN;
  }
}

export interface RssSample {
  tMs: number;
  rssMB: number;
}

export interface RssPoller {
  samples: RssSample[];
  droppedSamples: number;
  stop(): void;
}

// 【補足】intervalMs ごとに getRssMB で RSS を採取し、開始からの経過時間付きで samples に溜める。
// 取得失敗（NaN）は droppedSamples に数える。droppedSamples は getter にしているので、
// 戻り値オブジェクトから常に最新の値が読める（数値をそのまま入れるとその時点のコピーになるため）。
// 呼び出し側は計測後に stop() でタイマーを止める。
export function startRssPolling(pid: number, intervalMs = 100): RssPoller {
  const startedAt = Date.now();
  const samples: RssSample[] = [];
  let droppedSamples = 0;
  const tick = () => {
    const rssMB = getRssMB(pid);
    if (!Number.isNaN(rssMB)) {
      samples.push({ tMs: Date.now() - startedAt, rssMB });
    } else {
      droppedSamples++;
    }
  };
  // Capture an immediate sample so a short window still has data.
  // 計測時間が短くてもデータが残るよう、開始直後に 1 回採取する。
  tick();
  const handle = setInterval(tick, intervalMs);
  // unref so the test process can exit without waiting for the timer.
  // unref して、テストプロセスがこのタイマーを待たずに終了できるようにする。
  handle.unref?.();
  return {
    samples,
    get droppedSamples() {
      return droppedSamples;
    },
    stop: () => clearInterval(handle),
  };
}

/**
 * Walk daemon → ACP child → MCP descendants via `pgrep -P` calls.
 * Pattern starts with the existing inline approach at
 * `qwen-serve-streaming.test.ts:144`. When `pgrepOpts.mcpFilter` is
 * supplied, matching MCP processes are searched recursively within each
 * ACP child subtree because the ACP transport can introduce an extra
 * `qwen --acp` process between the daemon-facing ACP child and stdio MCP
 * servers.
 *
 * `pgrepOpts.acpFilter` defaults to `'qwen.*--acp'` (matches the spawned
 * `qwen --acp` child); pass an override only if a future bridge changes
 * the ACP child invocation shape.
 *
 * Returns explicit PID arrays so callers can cross-check (e.g., assert
 * the ACP child PID matches what the test setup observed). `total` is
 * the sum.
 *
 * 日本語
 * `pgrep -P` を繰り返し呼んで daemon → ACP 子プロセス → MCP 子孫プロセスをたどる。
 * 方式は `qwen-serve-streaming.test.ts:144` にあったインライン実装が出発点。`pgrepOpts.mcpFilter` が指定された場合は、
 * 一致する MCP プロセスを各 ACP 子プロセスのサブツリー内で再帰的に探す。ACP トランスポートによっては、
 * daemon 側から見た ACP 子プロセスと stdio MCP サーバーの間に、もう 1 段 `qwen --acp` プロセスが挟まることがあるため。
 *
 * `pgrepOpts.acpFilter` の既定値は `'qwen.*--acp'`（起動された `qwen --acp` 子プロセスに一致）。
 * 将来のブリッジで ACP 子プロセスの起動形式が変わった場合にだけ上書きすること。
 *
 * 呼び出し側で照合できるよう（例: ACP 子プロセスの PID がテスト準備時に観測したものと一致するか）、
 * PID の配列をそのまま返す。`total` はその合計数。
 */
export interface DescendantCount {
  acpChildren: number[];
  mcpGrandchildren: number[];
  total: number;
}

export function countDescendants(
  daemonPid: number,
  pgrepOpts: { acpFilter?: string; mcpFilter?: string } = {},
): DescendantCount {
  const acpFilter = pgrepOpts.acpFilter ?? 'qwen.*--acp';
  const acpChildren = pgrepChildren(daemonPid, acpFilter);
  const mcpGrandchildren: number[] = [];
  for (const acpPid of acpChildren) {
    if (pgrepOpts.mcpFilter) {
      mcpGrandchildren.push(
        ...pgrepMatchingDescendants(
          acpPid,
          pgrepOpts.mcpFilter,
          MATCHED_DESCENDANT_DEPTH,
        ),
      );
    } else {
      mcpGrandchildren.push(...pgrepChildren(acpPid));
    }
  }
  return {
    acpChildren,
    mcpGrandchildren,
    total: acpChildren.length + mcpGrandchildren.length,
  };
}

// 【補足】parentPid の直接の子プロセスの PID を返す。fullCmdFilter があれば `pgrep -f -P <pid> <pattern>` で
// コマンドライン全体に対する正規表現で絞り込む。一致なし（終了コード 1）は空配列、pgrep 不在・タイムアウト・
// その他の失敗は原因が分かるエラーに変換して投げる。
function pgrepChildren(parentPid: number, fullCmdFilter?: string): number[] {
  const args = ['-P', String(parentPid)];
  if (fullCmdFilter) {
    args.unshift('-f');
    args.push(fullCmdFilter);
  }
  try {
    const out = execFileSync('pgrep', args, {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => parseInt(line, 10))
      .filter((n) => Number.isFinite(n) && n > 0);
  } catch (err) {
    const error = err as NodeJS.ErrnoException & {
      status?: number;
      signal?: NodeJS.Signals | string | null;
    };
    // pgrep returns non-zero when no processes match; that's a normal
    // "0 children" outcome, not an error.
    // pgrep は一致するプロセスが無いと 0 以外で終了する。これは「子が 0 個」という正常な結果であり、エラーではない。
    if (error.status === 1) {
      return [];
    }
    if (error.code === 'ENOENT') {
      throw new Error('pgrep is required for daemon descendant counting');
    }
    if (error.signal === 'SIGTERM') {
      throw new Error(`pgrep timed out while listing children of ${parentPid}`);
    }
    const detail =
      error instanceof Error && error.message ? `: ${error.message}` : '';
    throw new Error(
      `pgrep failed while listing children of ${parentPid}${detail}`,
    );
  }
}

// 【補足】parentPid 以下を最大 maxDepth 段まで深さ優先でたどり、各段で fullCmdFilter に一致する子を集める。
// Set を使うことで同じ PID の重複を防いでいる。
function pgrepMatchingDescendants(
  parentPid: number,
  fullCmdFilter: string,
  maxDepth: number,
): number[] {
  const matches = new Set<number>();
  const visit = (pid: number, depth: number) => {
    if (depth <= 0) return;
    for (const match of pgrepChildren(pid, fullCmdFilter)) {
      matches.add(match);
    }
    for (const child of pgrepChildren(pid)) {
      visit(child, depth - 1);
    }
  };
  visit(parentPid, maxDepth);
  return [...matches];
}

/**
 * Compute p50 / p90 / p99 / mean / min / max from a numeric array. Uses
 * nearest-rank percentile (no interpolation) to keep behavior predictable
 * across small sample sizes. Returns all-NaN for an empty input rather
 * than throwing — callers handle the "no samples" case downstream.
 *
 * 日本語
 * 数値配列から p50 / p90 / p99 / 平均 / 最小 / 最大を計算する。少ないサンプル数でも挙動が予測しやすいよう、
 * 最近傍順位法（nearest-rank、補間なし）のパーセンタイルを使う。空の入力では例外を投げず全項目 NaN を返す
 * —「サンプルなし」のケースは呼び出し側で後段処理する。
 * 【補足】例: n=10 なら p90 は昇順で ceil(0.9*10)=9 番目（インデックス 8）の値。
 */
export interface Percentiles {
  count: number;
  p50: number;
  p90: number;
  p99: number;
  mean: number;
  min: number;
  max: number;
}

export function percentiles(values: number[]): Percentiles {
  if (values.length === 0) {
    return {
      count: 0,
      p50: NaN,
      p90: NaN,
      p99: NaN,
      mean: NaN,
      min: NaN,
      max: NaN,
    };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const pick = (p: number) =>
    sorted[Math.min(n - 1, Math.ceil((p / 100) * n) - 1)];
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: n,
    p50: pick(50),
    p90: pick(90),
    p99: pick(99),
    mean: sum / n,
    min: sorted[0],
    max: sorted[n - 1],
  };
}

/**
 * Drive an SSE subscription at a configurable consumption rate. Returns
 * total events received, whether `client_evicted` fired (and the event
 * id when it did), plus elapsed time. `consumerDelayMs` introduces a
 * sleep between each consumed event so the test can simulate a slow
 * client and observe ring-buffer / per-subscriber-queue eviction.
 *
 * Callers that only want the live event stream should pass
 * `consumerDelayMs: 0`. Callers that want a fixed-window probe (e.g. to
 * verify the heartbeat fires on idle) can set `timeoutMs` and a small
 * `maxEvents` cap.
 *
 * 日本語
 * SSE の購読（subscription）を指定した消費速度で駆動する。受信イベントの総数、`client_evicted` が発生したか
 * （発生した場合はそのイベント ID）、経過時間を返す。`consumerDelayMs` は消費するイベントごとに待ち時間を入れるもので、
 * 遅いクライアントを模擬し、リングバッファや購読者ごとのキューからの追い出し（eviction）を観測するために使う。
 *
 * ライブのイベントストリームだけが欲しい呼び出し側は `consumerDelayMs: 0` を渡す。
 * 固定時間の観測（例: アイドル時にハートビートが送られるかの確認）をしたい場合は、`timeoutMs` と小さな `maxEvents` 上限を指定する。
 *
 * 【補足】終了条件は (1) client_evicted 受信、(2) maxEvents 到達、(3) timeoutMs 経過または呼び出し元の
 * signal による中断（AbortController）のいずれか。中断による例外は握りつぶし、それまでの集計を返す。
 */
export interface ConsumeSseResult {
  received: number;
  /** The last non-undefined `ev.id` observed (for `Last-Event-ID` reconnect). （最後に観測した undefined でない `ev.id`。`Last-Event-ID` での再接続用） */
  lastSeenId?: number;
  evictedAt?: number;
  evictionReason?: string;
  elapsedMs: number;
}

export async function consumeSseEvents(
  client: DaemonClient,
  sessionId: string,
  opts: {
    maxEvents?: number;
    consumerDelayMs?: number;
    timeoutMs?: number;
    subscribe?: SubscribeOptions;
  } = {},
): Promise<ConsumeSseResult> {
  const maxEvents = opts.maxEvents ?? Number.POSITIVE_INFINITY;
  const consumerDelayMs = opts.consumerDelayMs ?? 0;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const startedAt = Date.now();
  let received = 0;
  let lastSeenId: number | undefined;
  let evictedAt: number | undefined;
  let evictionReason: string | undefined;

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  timer.unref?.();
  // Fold caller signal in if provided.
  // 呼び出し元の signal が渡されていれば、それも内部の AbortController に連動させる。
  const callerSignal = opts.subscribe?.signal;
  if (callerSignal) {
    callerSignal.addEventListener('abort', () => ac.abort(), { once: true });
  }

  // 【補足】for await...of は非同期イテレータ（AsyncIterable）から 1 件ずつ await しながら取り出す構文。
  // subscribeEvents は SSE 接続を張り、受信したイベントを順に yield する。break すると接続は閉じられる。
  try {
    for await (const ev of client.subscribeEvents(sessionId, {
      ...opts.subscribe,
      signal: ac.signal,
    })) {
      received++;
      if (ev.id !== undefined) lastSeenId = ev.id;
      if (ev.type === 'client_evicted') {
        evictedAt = ev.id;
        const data = ev.data as { reason?: string } | undefined;
        evictionReason = data?.reason;
        break;
      }
      if (received >= maxEvents) break;
      if (consumerDelayMs > 0) {
        await sleep(consumerDelayMs);
      }
    }
  } catch (err) {
    // Aborted on purpose (timeout or caller) — fall through and return
    // what we collected. Re-throw anything else.
    // 意図した中断（タイムアウトまたは呼び出し元）なら、そのまま抜けてそれまでに集めた結果を返す。それ以外は再送出する。
    if (
      !(err instanceof Error) ||
      (err.name !== 'AbortError' && !/abort/i.test(err.message))
    ) {
      throw err;
    }
  } finally {
    clearTimeout(timer);
  }

  return {
    received,
    lastSeenId,
    evictedAt,
    evictionReason,
    elapsedMs: Date.now() - startedAt,
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// 【補足】ベンチマーク結果に添付するための現在のコミット SHA を返す。git が使えない環境では null。
export function gitHead(timeoutMs = 5_000): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

// 【補足】OS の一時ディレクトリ配下に一意な名前のワークスペースを作る（mkdtemp）。削除は呼び出し側の責任。
export function makeTempWorkspace(label: string, prefix = 'qwen-test'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-${label}-`));
}

// 【補足】ベンチマーク・負荷試験のシナリオ 1 件分の結果。レポート（_daemon-perf-report.ts など）への集計に使う【推測】。
export interface ScenarioResult {
  name: string;
  status: 'passed' | 'failed' | 'skipped';
  durationMs: number;
  error?: string;
  metrics?: Record<string, unknown>;
}
