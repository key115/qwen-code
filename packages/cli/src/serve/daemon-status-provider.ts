/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Daemon-host implementation of the `DaemonStatusProvider` interface
 * (declared in `@qwen-code/acp-bridge/bridgeOptions`). Production
 * `qwen serve` wires this into `BridgeOptions.statusProvider` so the
 * bridge factory can pull env / preflight cells without importing
 * daemon-host-specific modules directly.
 *
 * Lift origin (#4175 PR 22b/2): the inline `buildDaemonPreflightCells`
 * function moved here from `httpAcpBridge.ts`; `buildEnvStatusFromProcess`
 * stays in `env-snapshot.ts` and is wrapped here. Mode A consumers can
 * omit this provider entirely — the bridge falls back to idle placeholders.
 *
 * 日本語
 * `DaemonStatusProvider` インターフェース（`@qwen-code/acp-bridge/bridgeOptions` で宣言）の
 * デーモンホスト側実装。本番の `qwen serve` はこれを `BridgeOptions.statusProvider` に接続し、
 * ブリッジのファクトリがデーモンホスト固有のモジュールを直接 import せずに、環境（env）／
 * プリフライト（preflight）のセルを取得できるようにする。
 *
 * 移設の経緯（#4175 PR 22b/2）: インラインだった `buildDaemonPreflightCells` 関数は
 * `httpAcpBridge.ts` からここへ移された。`buildEnvStatusFromProcess` は `env-snapshot.ts` に
 * 残り、ここでラップされる。Mode A の利用者はこのプロバイダーを丸ごと省略でき、その場合
 * ブリッジはアイドル時のプレースホルダーにフォールバックする。
 */

// 【補足】このファイルの役割: `qwen serve` デーモンのステータス API
// （`GET /workspace/env`、`GET /workspace/preflight` 等）のうち、デーモン側（ACP 子プロセスではなく
// ホストプロセス側）で判定できる情報を組み立てる。依存方向を「acp-bridge パッケージ → インターフェース」
// 「cli パッケージ → 実装」に分けることで、acp-bridge が cli 側の実装に依存しない（依存性逆転）。
// 呼び出し元: packages/cli/src/serve/run-qwen-serve.ts が runtime.createDaemonStatusProvider({...}) で
// 生成し、ブリッジの statusProvider として渡す（主ワークスペース・セカンダリワークスペースごとに生成）。
// プリフライトのセル: Node バージョン、CLI エントリパス、ワークスペースディレクトリ、ripgrep / git / npm の有無。

import { promises as fs } from 'node:fs';
import { canUseRipgrep } from '@qwen-code/qwen-code-core';
import {
  type DaemonStatusProvider,
  mapDomainErrorToErrorKind,
  type ServePreflightCell,
  type ServePreflightKind,
  type ServeWorkspaceEnvStatus,
} from '@qwen-code/acp-bridge';
import { getGitVersion, getNpmVersion } from '../ui/systemInfo.js';
import { buildEnvStatusFromEnv, snapshotProcessEnv } from './env-snapshot.js';

// 【補足】必要な Node のメジャーバージョン（AGENTS.md の「Node.js >=22」要件と一致）。
const REQUIRED_NODE_MAJOR = 22;

/**
 * Construct the production `DaemonStatusProvider` for `qwen serve`.
 * Returns a fresh provider per call; provider is stateless so callers
 * can cache if hot-path overhead matters (currently both methods are
 * called only from the route handlers, so per-request allocation is
 * fine).
 *
 * 日本語
 * `qwen serve` 用の本番 `DaemonStatusProvider` を構築する。呼び出しごとに新しいプロバイダーを返す。
 * プロバイダーは状態を持たないので、ホットパスのオーバーヘッドが気になるなら呼び出し側で
 * キャッシュしてよい（現状は両メソッドともルートハンドラーからしか呼ばれないため、
 * リクエストごとの生成で問題ない）。
 *
 * 【補足】options.env を渡すとその環境変数マップを使い、省略時は呼び出しのたびに
 * snapshotProcessEnv() で現在の process.env のスナップショットを取る。
 * `= {}` は引数省略時の既定値（Java には無い、デフォルト引数の構文）。
 */
export function createDaemonStatusProvider(
  options: {
    env?: Readonly<Record<string, string | undefined>>;
  } = {},
): DaemonStatusProvider {
  const readEnv = () => options.env ?? snapshotProcessEnv();
  return {
    async getEnvStatus(
      boundWorkspace: string,
      acpChannelLive: boolean,
    ): Promise<ServeWorkspaceEnvStatus> {
      // `buildEnvStatusFromProcess` is synchronous (no I/O) — wrap
      // in a resolved Promise to match the async `DaemonStatusProvider`
      // contract. Future async-needing implementations (e.g. reading
      // a config file) get the seam without changing the bridge.
      //
      // 日本語
      // `buildEnvStatusFromProcess` は同期関数（I/O なし）なので、非同期の `DaemonStatusProvider`
      // 契約に合わせて解決済み Promise で包む。将来非同期処理が必要な実装（例: 設定ファイルの読み込み）
      // が出てきても、ブリッジを変えずに差し替えられる継ぎ目（seam）になる。
      // 【注意: 実装との差異】コメントは `buildEnvStatusFromProcess` と書いているが、実際に呼んでいるのは
      // `buildEnvStatusFromEnv`（環境変数マップを引数で受け取る版）である。同期である点は同じ。
      // 【補足】async 関数なので、return した値は自動的に Promise に包まれる。
      return buildEnvStatusFromEnv(boundWorkspace, acpChannelLive, readEnv());
    },

    async getDaemonPreflightCells(
      boundWorkspace: string,
    ): Promise<ServePreflightCell[]> {
      return buildDaemonPreflightCells(boundWorkspace, readEnv());
    },
  };
}

/**
 * Daemon-side preflight cells for `GET /workspace/preflight`. Synchronous
 * cells (`node_version`, `cli_entry`) and async cells
 * (`workspace_dir` stat, `ripgrep` / `git` / `npm` PATH lookups) run in
 * parallel via `Promise.allSettled`; a single failing cell becomes an
 * `error` cell rather than poisoning the whole response. The
 * corresponding ACP-side cells (auth, MCP, skills, providers,
 * tool_registry, egress) are stitched in by the bridge's
 * `requestWorkspaceStatus` helper when a child is live, or fall back
 * to `not_started` placeholders when idle.
 *
 * Lifted verbatim from `httpAcpBridge.ts:4104-4280` in #4175 PR 22b/2
 * so the bridge factory no longer hard-imports daemon-host helpers.
 *
 * 日本語
 * `GET /workspace/preflight` 用のデーモン側プリフライトセル。同期セル（`node_version`、`cli_entry`）と
 * 非同期セル（`workspace_dir` の stat、`ripgrep` / `git` / `npm` の PATH 探索）を
 * `Promise.allSettled` で並列実行する。1 つのセルが失敗しても応答全体を壊さず、そのセルが
 * `error` セルになるだけである。対応する ACP 側のセル（auth、MCP、skills、providers、
 * tool_registry、egress）は、子プロセスが稼働中ならブリッジの `requestWorkspaceStatus` ヘルパーが
 * 継ぎ合わせ、アイドル時は `not_started` のプレースホルダーにフォールバックする。
 *
 * #4175 PR 22b/2 で `httpAcpBridge.ts:4104-4280` からそのまま移設された。これによりブリッジの
 * ファクトリはデーモンホストのヘルパーを直接 import しなくなった。
 */
async function buildDaemonPreflightCells(
  boundWorkspace: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<ServePreflightCell[]> {
  // Each builder returns (or eventually returns) one cell. We run them via
  // `Promise.allSettled` after wrapping every call in `Promise.resolve().then`
  // so that synchronous throws from any builder become rejected promises
  // instead of escaping out of `Promise.all`'s array construction. A throw
  // there would propagate up to the route handler and turn the whole
  // `/workspace/preflight` envelope into a 500 — directly contradicting the
  // design promise that "daemon cells always render even when ACP is sick"
  // (see the route handler's catch ladder).
  //
  // For any rejected slot we synthesize an `error` cell with the slot's
  // expected `kind` so the response shape (length, ordering, locality) is
  // bit-for-bit the same regardless of failure modes.
  //
  // 日本語
  // 各ビルダーは（最終的に）セルを 1 つ返す。すべての呼び出しを `Promise.resolve().then` で包んでから
  // `Promise.allSettled` で実行するのは、どのビルダーの同期的な throw も、`Promise.all` に渡す配列を
  // 組み立てる途中で外へ飛び出すのではなく、reject された Promise になるようにするためである。
  // そこで throw されるとルートハンドラーまで伝播し、`/workspace/preflight` の応答全体が 500 になる。
  // これは「ACP が不調でもデーモン側のセルは必ず表示される」という設計上の約束
  // （ルートハンドラーの catch の段構えを参照）に真っ向から反する。
  //
  // reject されたスロットについては、そのスロットが期待する `kind` を持つ `error` セルを合成する。
  // こうして、どんな失敗の仕方でも応答の形（長さ・順序・locality）がビット単位で同一になる。
  const nodeVersionCell = (): ServePreflightCell => {
    try {
      const nodeVersion = process.versions.node;
      const major = Number.parseInt(nodeVersion.split('.')[0] ?? '0', 10);
      if (Number.isFinite(major) && major >= REQUIRED_NODE_MAJOR) {
        return {
          kind: 'node_version',
          status: 'ok',
          locality: 'daemon',
          detail: {
            version: nodeVersion,
            required: `>=${REQUIRED_NODE_MAJOR}`,
          },
        };
      }
      return {
        kind: 'node_version',
        status: 'error',
        errorKind: 'missing_binary',
        error: `Node ${nodeVersion} is below the required >=${REQUIRED_NODE_MAJOR}.`,
        hint: `Upgrade Node to v${REQUIRED_NODE_MAJOR} or newer.`,
        locality: 'daemon',
        detail: { version: nodeVersion, required: `>=${REQUIRED_NODE_MAJOR}` },
      };
    } catch (err) {
      return {
        kind: 'node_version',
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        locality: 'daemon',
      };
    }
  };

  // Mirrors `defaultSpawnChannelFactory`'s lookup so the preflight cell
  // reflects the path the child would actually be spawned from.
  // `defaultSpawnChannelFactory` と同じ探索順にしてあり、プリフライトのセルが、子プロセスが
  // 実際に起動されるパスを反映するようにしている。
  // 【補足】優先順: 環境変数 QWEN_CLI_ENTRY → process.argv[1]（現在実行中のスクリプトのパス）。
  // `||` を使っているので空文字列も「未設定」とみなされる（`??` との違いに注意）。
  const cliEntryCell = (): ServePreflightCell => {
    const cliEntry = env['QWEN_CLI_ENTRY'] || process.argv[1] || '';
    if (cliEntry) {
      return {
        kind: 'cli_entry',
        status: 'ok',
        locality: 'daemon',
        detail: {
          path: cliEntry,
          source: env['QWEN_CLI_ENTRY'] ? 'QWEN_CLI_ENTRY' : 'process.argv[1]',
        },
      };
    }
    return {
      kind: 'cli_entry',
      status: 'error',
      errorKind: 'missing_binary',
      error: 'Cannot determine CLI entry path for spawning the ACP child.',
      hint: 'Set QWEN_CLI_ENTRY to the absolute path of the qwen entry script.',
      locality: 'daemon',
    };
  };

  // 【補足】バインドされたワークスペースのパスが存在し、ディレクトリであるかを確認する。
  // stat の失敗（ENOENT / EACCES など）は mapDomainErrorToErrorKind で構造化された errorKind に分類する。
  // `...(cond ? {x} : {})` はスプレッド構文で「条件を満たすときだけプロパティを追加する」TS/JS の定番イディオム。
  const workspaceDirCell = async (): Promise<ServePreflightCell> => {
    try {
      const stat = await fs.stat(boundWorkspace);
      if (stat.isDirectory()) {
        return {
          kind: 'workspace_dir',
          status: 'ok',
          locality: 'daemon',
          detail: { path: boundWorkspace },
        };
      }
      return {
        kind: 'workspace_dir',
        status: 'error',
        errorKind: 'missing_file',
        error: `Bound workspace path is not a directory: ${boundWorkspace}`,
        locality: 'daemon',
        detail: { path: boundWorkspace },
      };
    } catch (err) {
      const errorKind = mapDomainErrorToErrorKind(err);
      return {
        kind: 'workspace_dir',
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        ...(errorKind ? { errorKind } : {}),
        locality: 'daemon',
        detail: { path: boundWorkspace },
      };
    }
  };

  // 【補足】スロット＝「期待するセルの種類（kind）」と「それを計算する関数」の組。配列の順序が
  // そのままレスポンスのセル順序になる。run の戻り値型は同期・非同期どちらでもよいユニオン型。
  type Slot = {
    kind: ServePreflightKind;
    run: () => ServePreflightCell | Promise<ServePreflightCell>;
  };
  const slots: Slot[] = [
    { kind: 'node_version', run: nodeVersionCell },
    { kind: 'cli_entry', run: cliEntryCell },
    { kind: 'workspace_dir', run: workspaceDirCell },
    {
      kind: 'ripgrep',
      run: () =>
        safeCheck('ripgrep', async () => {
          // Mirror runtime behavior: `Config.useBuiltinRipgrep` defaults to
          // `true`, so `canUseRipgrep(true)` prefers PATH `rg` and still
          // reports the bundled binary when no system `rg` is installed.
          // Passing `false` here would tell users "ripgrep missing" while
          // the runtime can still use the bundled one — a misleading warning.
          //
          // 日本語
          // 実行時の振る舞いに合わせる: `Config.useBuiltinRipgrep` の既定値は `true` なので、
          // `canUseRipgrep(true)` は PATH 上の `rg` を優先しつつ、システムに `rg` が無くても
          // 同梱バイナリがあれば使用可能と報告する。ここで `false` を渡すと、実行時には同梱版が
          // 使えるのにユーザーへ「ripgrep が無い」と伝えてしまい、誤解を招く警告になる。
          // 【補足】`'ok' as const` はリテラル型として固定するための記述（string に広がらないようにする）。
          const ok = await canUseRipgrep(true);
          return ok
            ? { status: 'ok' as const }
            : {
                status: 'warning' as const,
                hint: 'Install ripgrep for faster grep tool execution.',
              };
        }),
    },
    {
      kind: 'git',
      run: () =>
        safeCheck('git', async () => {
          const v = await getGitVersion();
          return v && v !== 'unknown'
            ? { status: 'ok' as const, detail: { version: v } }
            : { status: 'warning' as const, hint: 'git not found on PATH.' };
        }),
    },
    {
      kind: 'npm',
      run: () =>
        safeCheck('npm', async () => {
          const v = await getNpmVersion();
          return v && v !== 'unknown'
            ? { status: 'ok' as const, detail: { version: v } }
            : { status: 'warning' as const, hint: 'npm not found on PATH.' };
        }),
    },
  ];

  // `Promise.resolve().then(run)` coerces sync throws into rejected
  // promises so `Promise.allSettled` can absorb them as `error` cells
  // rather than letting them escape the route.
  // `Promise.resolve().then(run)` は同期的な throw を reject された Promise に変換するので、
  // `Promise.allSettled` がそれを `error` セルとして吸収でき、ルートの外へ飛び出さない。
  // 【補足】allSettled は全 Promise の完了（成功・失敗とも）を待ち、各結果を
  // { status: 'fulfilled', value } / { status: 'rejected', reason } の形で返す。
  // 失敗したスロットは、インデックス i で対応する slots[i].kind を使って error セルを作る。
  const settled = await Promise.allSettled(
    slots.map((s) => Promise.resolve().then(s.run)),
  );
  return settled.map((result, i) => {
    if (result.status === 'fulfilled') return result.value;
    const err = result.reason;
    const errorKind = mapDomainErrorToErrorKind(err);
    return {
      kind: slots[i]!.kind,
      status: 'error' as const,
      locality: 'daemon' as const,
      error: err instanceof Error ? err.message : String(err),
      ...(errorKind ? { errorKind } : {}),
    };
  });
}

// 【補足】safeCheck: 外部コマンドの存在確認（ripgrep / git / npm）を実行し、結果をプリフライトセルに変換する。
// body() の例外は自前で捕捉して error セルにするため、この関数が返す Promise は常に resolve される。
async function safeCheck(
  kind: 'ripgrep' | 'git' | 'npm',
  body: () => Promise<{
    status: 'ok' | 'warning';
    detail?: Record<string, unknown>;
    hint?: string;
  }>,
): Promise<ServePreflightCell> {
  try {
    const r = await body();
    return {
      kind,
      status: r.status,
      locality: 'daemon',
      ...(r.detail ? { detail: r.detail } : {}),
      ...(r.hint ? { hint: r.hint } : {}),
    };
  } catch (err) {
    // Classify so SDK consumers can render structured remediation
    // (`missing_binary` for ENOENT, `missing_file` for EACCES, etc.).
    // Without this tag, the rg/git/npm catch path differs from the
    // sync-builder catch paths above, which all classify their own
    // errors. The outer `Promise.allSettled` catch in
    // `buildDaemonPreflightCells` is unreachable for slots whose `run`
    // is `() => safeCheck(...)`, because `safeCheck` always resolves
    // (its own try/catch swallows). So this is the only place to tag.
    //
    // 日本語
    // SDK 利用者が構造化された対処方法を表示できるよう分類する（ENOENT なら `missing_binary`、
    // EACCES なら `missing_file` など）。このタグが無いと、rg/git/npm の catch 経路は、上の同期ビルダーの
    // catch 経路（どれも自分のエラーを分類している）と挙動が食い違ってしまう。`run` が
    // `() => safeCheck(...)` のスロットでは、`buildDaemonPreflightCells` 外側の `Promise.allSettled` の
    // catch には到達しない。`safeCheck` は常に resolve する（自前の try/catch が例外を飲み込む）ためである。
    // したがって、タグ付けできるのはここだけである。
    // 【注意: 実装との差異】「上の同期ビルダーの catch 経路はどれも自分のエラーを分類している」とあるが、
    // nodeVersionCell の catch は errorKind を付けておらず、errorKind を分類しているのは
    // workspaceDirCell の catch だけである。
    const errorKind = mapDomainErrorToErrorKind(err);
    return {
      kind,
      status: 'error',
      error: err instanceof Error ? err.message : String(err),
      locality: 'daemon',
      ...(errorKind ? { errorKind } : {}),
    };
  }
}
