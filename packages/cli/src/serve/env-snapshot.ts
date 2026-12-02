/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンの実行環境（ランタイム、プラットフォーム、
// メモリ、サンドボックス、プロキシ、主要な環境変数の有無）を `/workspace/env` 用の
// セル配列（ServeEnvCell[]）にまとめるスナップショット生成モジュール。
// - 主な呼び出し元: packages/cli/src/serve/daemon-status-provider.ts（buildEnvStatusFromEnv）、
//   packages/cli/src/serve/index.ts（buildEnvStatusFromProcess を再エクスポート）。
// - snapshotProcessEnv() は voice/resolve-voice-config.ts、workspace-providers-status.ts、
//   routes/a2ui-action.ts からも process.env のコピー取得用に使われる。
// - セキュリティ上の要点: API キー等の値は絶対に返さず「存在するか（present）」だけを返し、
//   プロキシ URL は host:port に縮約して認証情報が通信路（wire）に乗らないようにしている。

import os from 'node:os';
import {
  detectRuntime,
  formatMemoryUsage,
  redactProxyCredentials,
} from '@qwen-code/qwen-code-core';
import {
  STATUS_SCHEMA_VERSION,
  type ServeEnvCell,
  type ServeWorkspaceEnvStatus,
} from '@qwen-code/acp-bridge/status';

/**
 * Whitelisted environment variables whose **presence** the daemon will
 * surface on `/workspace/env`. These are credential-bearing, so cells emit
 * `present: boolean` only — never the value, not even masked.
 *
 * 日本語
 * デーモンが `/workspace/env` で「存在するかどうか」だけを公開する許可リスト（whitelist）の
 * 環境変数。これらは認証情報を含むため、セルは `present: boolean` のみを出力し、
 * 値そのものはマスクした形でも決して出さない。
 * 【補足】`as const` を付けると配列が読み取り専用のタプル型（各要素が文字列リテラル型）になる。
 * Java の enum に近い「固定値の集合」として扱うための TypeScript 固有の書き方。
 */
const SECRET_ENV_VARS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'DASHSCOPE_API_KEY',
  'OPENROUTER_API_KEY',
  'QWEN_SERVER_TOKEN',
] as const;

/**
 * Whitelisted environment variables whose **presence** is reported. Values
 * are still omitted to keep the env_var cell shape uniform — clients always
 * see `{ name, present }` and never have to decide whether `value` is safe
 * to display. Non-credential context (proxy host, runtime, sandbox name) is
 * surfaced through other `kind`s with structured value fields.
 *
 * 日本語
 * 「存在するかどうか」を報告する許可リストの環境変数（こちらは認証情報ではないもの）。
 * それでも値は省略し、env_var セルの形を統一している。これによりクライアントは常に
 * `{ name, present }` だけを受け取り、`value` を表示してよいか判断する必要がない。
 * 認証情報ではない文脈情報（プロキシのホスト、ランタイム、サンドボックス名）は、
 * 構造化された value フィールドを持つ別の `kind` のセルとして公開される。
 */
const NONSECRET_ENV_VARS = [
  'OPENAI_BASE_URL',
  'ANTHROPIC_BASE_URL',
  'OPENAI_API_BASE',
  'NODE_EXTRA_CA_CERTS',
  'TZ',
  'LANG',
  'LC_ALL',
  'TERM',
  'QWEN_CLI_ENTRY',
] as const;

// 【補足】プロキシ関連の環境変数。小文字版（http_proxy 等）も readProxyVar() で拾う。
const PROXY_VARS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
] as const;

// 【補足】process.env の浅いコピーを返す。スプレッド構文 `{ ...obj }` は Java の
// new HashMap<>(map) に相当する浅いコピーで、以後の process.env の変更の影響を受けない。
export function snapshotProcessEnv(): Record<string, string | undefined> {
  return { ...process.env };
}

/**
 * Resolve a proxy env var, preferring the uppercase canonical form and
 * falling back to the lowercase variant only when the uppercase is
 * **absent** (`undefined`). Exported solely so tests can verify the
 * `??`-vs-`||` semantics with an injected env object — `process.env`
 * itself is case-insensitive on Windows, so the production caller passes
 * a snapshot of `process.env` while the unit test passes a plain JS
 * object with both keys distinct.
 *
 * 日本語
 * プロキシ用の環境変数を解決する。大文字の正規形を優先し、大文字版が **存在しない**
 * （`undefined`）場合に限って小文字版にフォールバックする。エクスポートしているのは、
 * テストで環境オブジェクトを注入して `??` と `||` の違いを検証するためだけである。
 * Windows では `process.env` 自体がキーの大文字小文字を区別しないため、本番の呼び出し元は
 * `process.env` のスナップショットを渡し、単体テストは両方のキーを別々に持つ素の JS
 * オブジェクトを渡す。
 */
export function readProxyVar(
  env: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  // `??` (not `||`) so an explicitly empty `HTTPS_PROXY=""` (a Docker/K8s
  // entrypoint convention for "explicitly disabled") doesn't silently fall
  // through to the lowercase variant. The downstream `if (raw)` branch
  // then treats empty-string as disabled and emits the `proxy` cell with
  // `present: false`.
  //
  // 日本語
  // `||` ではなく `??` を使う。これにより、明示的に空の `HTTPS_PROXY=""`
  // （Docker/K8s のエントリポイントで「明示的に無効化」を意味する慣習）が、黙って小文字版へ
  // フォールスルーしないようにする。後段の `if (raw)` 分岐が空文字列を「無効」とみなし、
  // `present: false` の `proxy` セルを出力する。
  // 【補足】`??`（Null 合体演算子）は左辺が null/undefined のときだけ右辺を使う。
  // `||` は空文字列や 0 でも右辺に進むため、ここでは意味が変わってしまう。
  return env[name] ?? env[name.toLowerCase()];
}

/**
 * Reduce a proxy env value to `host:port` so the wire never carries
 * credentials. NO_PROXY is a comma-separated host list (not a URL) so it
 * just goes through credential redaction verbatim.
 *
 * For URL-shaped values, `new URL(raw).host` discards userinfo and gives
 * us host:port directly. The catch ladder handles two malformed shapes:
 * authority-only (`user:pass@host:port` without a scheme — `URL` throws,
 * but prepending a dummy scheme parses cleanly), and anything else (last
 * resort: aggressive string scrub of `[^@/]*@` prefix and post-`/?#` tail).
 *
 * The catch path NEVER returns the redacted-but-otherwise-raw input —
 * `redactProxyCredentials` deliberately preserves SSH-like authority
 * (`git@github.com:22`) so its output can still leak credentials when the
 * shape is non-URL-like. Defense-in-depth.
 *
 * 日本語
 * プロキシ環境変数の値を `host:port` に縮約し、通信路に認証情報が決して乗らないようにする。
 * NO_PROXY は URL ではなくカンマ区切りのホスト一覧なので、認証情報の伏せ字化
 * （redaction）だけを通してそのまま返す。
 *
 * URL 形式の値なら `new URL(raw).host` が userinfo（user:pass）を捨てて host:port を
 * 直接返してくれる。catch の段階的な処理（ladder）は 2 種類の不正な形を扱う:
 * authority のみの形（スキームなしの `user:pass@host:port` — `URL` は例外を投げるが、
 * ダミーのスキームを前置すれば正しくパースできる）と、それ以外のすべて（最後の手段として、
 * 先頭の `[^@/]*@` と `/?#` 以降の末尾を強引に文字列から削る）。
 *
 * catch 経路では「伏せ字化しただけで、それ以外は生のままの入力」を決して返さない。
 * `redactProxyCredentials` は SSH 風の authority（`git@github.com:22`）を意図的に残すため、
 * URL らしくない形では出力に認証情報が漏れる可能性があるからである。多層防御
 * （defense-in-depth）。
 * 【補足】処理順: (1) NO_PROXY は伏せ字化のみ → (2) そのまま URL として解析 →
 * (3) `http://` を前置して解析 → (4) 正規表現で userinfo と末尾を削除 → 空なら `<unparseable>`。
 */
function safeProxyValue(name: string, raw: string): string {
  if (name === 'NO_PROXY') return redactProxyCredentials(raw);
  try {
    const host = new URL(raw).host;
    if (host) return host;
  } catch {
    /* fall through to authority-only attempt */
    /* （authority のみの形での解析にフォールスルーする） */
  }
  try {
    const host = new URL(`http://${raw}`).host;
    if (host) return host;
  } catch {
    /* fall through to scrub */
    /* （文字列の削り取り処理にフォールスルーする） */
  }
  // Strip leading `<userinfo>@` and trailing `[/?#]…`. Whatever's left
  // is at most a host:port literal; never an unredacted credential.
  // 先頭の `<userinfo>@` と末尾の `[/?#]…` を取り除く。残るのはせいぜい host:port の
  // 文字列であり、伏せ字化されていない認証情報には決してならない。
  const stripped = raw.replace(/^[^@/?#]*@/, '').split(/[/?#]/)[0] ?? '';
  return stripped || '<unparseable>';
}

/**
 * Build the daemon's environment snapshot from `process.*` state. Pure
 * function — no I/O, no ACP roundtrip, no globals beyond `process.env`.
 *
 * The daemon owns runtime locality: all checks reflect the daemon
 * process, not a client-side environment.
 *
 * 日本語
 * `process.*` の状態からデーモンの環境スナップショットを組み立てる。純粋関数であり、
 * I/O も ACP の往復通信も行わず、`process.env` 以外のグローバル状態にも依存しない。
 *
 * 実行環境の「場所」はデーモンが持つ。すべてのチェックはクライアント側の環境ではなく
 * デーモンプロセス自身の状態を反映する。
 * 【補足】実処理は buildEnvStatusFromEnv() に委譲し、ここでは process.env の
 * スナップショットを渡すだけ。テストでは buildEnvStatusFromEnv() に任意の env を渡せる。
 */
export function buildEnvStatusFromProcess(
  workspaceCwd: string,
  acpChannelLive: boolean,
): ServeWorkspaceEnvStatus {
  return buildEnvStatusFromEnv(
    workspaceCwd,
    acpChannelLive,
    snapshotProcessEnv(),
  );
}

// 【補足】環境変数マップを引数で受け取り、`/workspace/env` のレスポンス本体
// （ServeWorkspaceEnvStatus）を組み立てる。
// - workspaceCwd: 対象ワークスペースの作業ディレクトリ（そのままレスポンスに入る）
// - acpChannelLive: ACP 子プロセスとの通信チャネルが生きているか
// - sourceEnv: 参照する環境変数（本番は process.env のスナップショット）
// 主な呼び出し元: daemon-status-provider.ts の createDaemonStatusProvider 内。
export function buildEnvStatusFromEnv(
  workspaceCwd: string,
  acpChannelLive: boolean,
  sourceEnv: Readonly<NodeJS.ProcessEnv>,
): ServeWorkspaceEnvStatus {
  // `process.env` is shared mutable state — any concurrent code path
  // (auth flow, settings reload, child boot) can mutate it mid-snapshot.
  // Snapshot once at function entry so all 14+ cells observe the same
  // env, and a client polling `/workspace/env` can never see a torn
  // half-pre-init / half-post-init snapshot. Copy is cheap (a few hundred
  // string refs) and atomic from JS' single-threaded execution model.
  //
  // 日本語
  // `process.env` は共有された可変状態で、並行して動く任意のコード経路（認証フロー、
  // 設定の再読み込み、子プロセスの起動）がスナップショット作成中に書き換えうる。
  // 関数の入口で一度だけコピーを取り、14 個以上のすべてのセルが同じ環境を見るようにする。
  // これで `/workspace/env` をポーリングするクライアントが「半分は初期化前・半分は
  // 初期化後」という不整合な（torn）スナップショットを見ることはない。コピーは安価
  // （数百個の文字列参照）で、JS のシングルスレッド実行モデルのもとでは不可分（atomic）である。
  const env = { ...sourceEnv };
  const cells: ServeEnvCell[] = [];

  // Under Bun, `process.versions.node` is the pinned node-compat shim
  // version (typically several minors behind the real Node release). The
  // operator wants to see Bun's actual version, not the shim. `detectRuntime`
  // returns `'node' | 'bun' | 'unknown'`; only `'bun'` benefits from the
  // override. Future runtimes can extend the same pattern.
  //
  // 日本語
  // Bun 上では `process.versions.node` は Node 互換レイヤー（shim）として固定された
  // バージョン（たいてい実際の Node リリースより数マイナー古い）になる。運用者が知りたいのは
  // shim ではなく Bun 本体のバージョンである。`detectRuntime` は `'node' | 'bun' | 'unknown'`
  // を返し、この上書きが役立つのは `'bun'` だけ。将来のランタイムも同じパターンで拡張できる。
  const runtime = detectRuntime();
  const runtimeVersion =
    runtime === 'bun'
      ? (process.versions['bun'] ?? process.versions.node)
      : process.versions.node;
  cells.push({
    kind: 'runtime',
    name: runtime,
    status: 'ok',
    value: runtimeVersion,
  });

  cells.push({
    kind: 'platform',
    name: process.platform,
    status: 'ok',
    value: `${process.arch} (${os.release()})`,
  });

  cells.push({
    kind: 'memory',
    name: 'rss',
    status: 'ok',
    value: formatMemoryUsage(process.memoryUsage().rss),
  });

  // 【補足】SANDBOX はサンドボックス（docker/podman/sandbox-exec）内で動作中のときに
  // 設定される環境変数。未設定なら status: 'disabled' のセルを出す。
  // `...(cond ? { value } : {})` は条件付きでプロパティを追加するスプレッドの定石。
  const sandboxName = env['SANDBOX'];
  cells.push({
    kind: 'sandbox',
    name: 'SANDBOX',
    status: sandboxName ? 'ok' : 'disabled',
    present: Boolean(sandboxName),
    ...(sandboxName ? { value: sandboxName } : {}),
  });

  const seatbelt = env['SEATBELT_PROFILE'];
  if (seatbelt) {
    cells.push({
      kind: 'sandbox',
      name: 'SEATBELT_PROFILE',
      status: 'ok',
      present: true,
      value: seatbelt,
    });
  }

  // 【補足】プロキシは値がある（空文字列でない）ときだけ host:port に縮約した value を付ける。
  for (const name of PROXY_VARS) {
    const raw = readProxyVar(env, name);
    if (raw) {
      cells.push({
        kind: 'proxy',
        name,
        status: 'ok',
        present: true,
        value: safeProxyValue(name, raw),
      });
    } else {
      cells.push({
        kind: 'proxy',
        name,
        status: 'disabled',
        present: false,
      });
    }
  }

  // 【補足】秘密・非秘密の両方とも present（有無）のみを出力し、value は付けない。
  for (const name of [...SECRET_ENV_VARS, ...NONSECRET_ENV_VARS]) {
    const present = Boolean(env[name]);
    cells.push({
      kind: 'env_var',
      name,
      status: present ? 'ok' : 'disabled',
      present,
    });
  }

  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: true,
    acpChannelLive,
    cells,
  };
}

/** Exposed for tests and protocol docs. （テストとプロトコル文書のために公開している） */
export const ENV_SECRET_VARS: readonly string[] = SECRET_ENV_VARS;
export const ENV_NONSECRET_VARS: readonly string[] = NONSECRET_ENV_VARS;
export const ENV_PROXY_VARS: readonly string[] = PROXY_VARS;
