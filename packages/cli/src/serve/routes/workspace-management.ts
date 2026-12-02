/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// qwen serve デーモンの「ワークスペース管理」系 HTTP ルートを登録する、デーモン内で最大級のルートモジュール。
// 主な機能:
// - ワークスペースの動的登録（POST /workspaces）・一覧・更新（表示名/並び順）・登録解除（削除/forget）
// - スクラッチ（一時）ワークスペースの作成、Git リポジトリの clone ジョブ、SSH ワークスペースの準備
// - パス補完候補（GET /workspace-path-suggestions）やネイティブのディレクトリ選択ダイアログ
// - 別ホストのデーモンへのプロキシ（remote daemon 経由の候補取得・登録）
// - デーモン終了時のシール（sealAndWait）と、デーモン自身が所有する内部ランタイム（Conversations 等）の
//   公開/隔離（publishOwnedRuntime / quarantineOwnedRuntime）
// 呼び出し元: packages/cli/src/serve/server.ts の registerWorkspaceManagementRoutes(app, {...})。
// 戻り値の WorkspaceManagementHandle は app.locals に保存され、run-qwen-serve.ts 等の終了処理・
// 内部ランタイム管理から使われる。状態は WorkspaceRegistry（workspace-registry.ts）と
// 永続ストア WorkspaceRegistrationStore（workspace-registration-store.ts）に保持される。
import {
  readWorkspaceActivity,
  type WorkspaceRemovalActivity,
} from '../workspace-activity.js';
import { prepareSshWorkspace } from '../ssh-workspace-store.js';
import { readdir, stat } from 'node:fs/promises';
import {
  translateAndCheckAbsoluteWorkspacePath,
  MAX_WORKSPACE_PATH_LENGTH,
} from '@qwen-code/acp-bridge/workspacePaths';
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { Application, Request, Response } from 'express';
import { isWithinRoot } from '@qwen-code/qwen-code-core';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { MAX_REGISTERED_WORKSPACES } from '../workspace-inputs.js';
import {
  WorkspaceMemoryPathCollisionError,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { getWorkspaceRuntimeCoordinatorIfSupported } from '../workspace-runtime-coordinator.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import type { AcpHttpHandle } from '../acp-http/index.js';
import {
  isPortableAbsolutePath,
  resolveManagedWorkspaceRuntimeByPathSelector,
} from '../workspace-route-runtime.js';
import {
  normalizeWorkspaceDisplayName,
  normalizeWorkspaceOrder,
  workspaceRegistrationId,
  WorkspaceDisplayNameValidationError,
  WorkspaceOrderValidationError,
  WorkspaceRegistrationStoreCommittedError,
  WorkspaceRegistrationStoreLimitError,
  WorkspaceRegistrationStoreTooLargeError,
  type WorkspaceRegistrationStore,
} from '../workspace-registration-store.js';
import {
  createManagedScratchDirectory,
  isScratchRootCompatible,
  type ManagedScratchRoot,
  type WorkspaceRuntimeProvenance,
} from '../managed-scratch-workspace.js';
import {
  NativeDirectoryPickerUnavailableError,
  pickNativeDirectory,
} from '../native-directory-picker.js';
import {
  GitCloneRequestError,
  type TargetRejection,
  type WorkspaceGitCloner,
} from '../workspace-git-clone.js';

// Upper bound on total registered workspaces (startup + dynamic). Each
// registration allocates a full runtime (bridge, channel factory, sub-session
// launcher), so an unbounded POST /workspaces would let an authenticated
// client exhaust memory / file descriptors. Forgetting persistence does not
// unload an active runtime, so this remains the runtime backpressure.
//
// 日本語
// 登録ワークスペース総数（起動時 + 動的追加）の上限。登録ごとに完全なランタイム（bridge、
// チャネルファクトリ、サブセッションランチャー）が確保されるため、POST /workspaces が無制限だと
// 認証済みクライアントがメモリやファイルディスクリプタを枯渇させられてしまう。永続化を forget しても
// アクティブなランタイムはアンロードされないので、この上限がランタイム側の背圧（backpressure）として残る。
// 【補足】この説明に対応する定数本体（MAX_REGISTERED_WORKSPACES）は workspace-inputs.ts から import している。

// Cap on directory suggestions returned by GET /workspace-path-suggestions.
// Autocomplete only needs the first screenful; anything more is wasted
// readdir/stat work on huge directories.
//
// 日本語
// GET /workspace-path-suggestions が返すディレクトリ候補数の上限。オートコンプリートには
// 最初の 1 画面分あれば十分で、それ以上は巨大なディレクトリでの readdir/stat の無駄になる。
const MAX_PATH_SUGGESTIONS = 50;

// Budgets for the remote-daemon proxy routes below. Those routes dial an
// origin the *caller* names, so a peer that accepts the connection and then
// goes quiet, or one that answers with an endless body, must not be able to
// pin a daemon request (and its socket) or grow this process without bound.
// Legitimate answers are tiny: a suggestion list is already capped at
// MAX_PATH_SUGGESTIONS entries and a registration returns one object.
//
// 日本語
// 以下のリモートデーモン・プロキシルートの予算（上限値）。これらのルートは「呼び出し元」が指定した
// オリジンへ接続するため、接続を受けたまま黙り込む相手や終わりのないボディを返す相手によって、
// デーモンのリクエスト（とそのソケット）を占有されたり、このプロセスのメモリを無制限に増やされたり
// してはならない。正当な応答はごく小さい: 候補リストは MAX_PATH_SUGGESTIONS 件で打ち切り済みで、
// 登録は 1 オブジェクトを返すだけ。
const REMOTE_DAEMON_PROXY_TIMEOUT_MS = 30_000;
const REMOTE_DAEMON_PROXY_MAX_BYTES = 1024 * 1024;

/**
 * Dials a caller-named remote daemon on behalf of a proxy route.
 *
 * Two deliberate departures from a bare `fetch`:
 * - a full-transfer timeout, so a silent peer cannot hold the request open
 *   forever (the same signal also bounds the body read below);
 * - `redirect: 'error'`. Following a redirect would replay the forwarded
 *   `Authorization` bearer against whatever origin the peer names, and a qwen
 *   daemon never redirects these routes — a 3xx means a misconfigured or
 *   hostile target, not a success.
 *
 * `clientSignal` carries the caller's own cancellation (both proxy routes wire
 * `res.on('close')` to one, matching `/workspace-directory-picker` below):
 * browse fires a suggestion request per debounced keystroke, and a request the
 * browser already discarded must not keep an outbound socket alive until the
 * timeout expires. It is combined with, not substituted for, the timeout.
 *
 * The private/metadata SSRF guard is intentionally NOT applied: the legitimate
 * targets of these routes are other daemons on localhost and the LAN, which is
 * exactly the address space that guard rejects. Restricting which origins an
 * operator may proxy to is a separate policy decision.
 *
 * 日本語
 * プロキシルートの代わりに、呼び出し元が指定したリモートデーモンへ接続する。
 *
 * 素の `fetch` から意図的に変えている点が 2 つある:
 * - 転送全体のタイムアウト。黙り込んだ相手がリクエストを永遠に開いたままにできないようにする
 *   （同じシグナルが下のボディ読み取りも制限する）。
 * - `redirect: 'error'`。リダイレクトに従うと、転送した `Authorization` の Bearer トークンを
 *   相手が指定する任意のオリジンへ再送してしまう。qwen デーモンはこれらのルートでリダイレクトしないので、
 *   3xx は成功ではなく設定ミスか悪意ある相手を意味する。
 *
 * `clientSignal` は呼び出し元自身のキャンセルを運ぶ（両プロキシルートとも、下の
 * `/workspace-directory-picker` と同様に `res.on('close')` をこれに接続している）。
 * ブラウズ画面はデバウンスされたキー入力ごとに候補リクエストを出すので、ブラウザが既に破棄した
 * リクエストのためにタイムアウトまで外向きソケットを生かしておいてはならない。
 * タイムアウトの代わりではなく、タイムアウトと組み合わせて使う（AbortSignal.any）。
 *
 * private/metadata アドレスへの SSRF ガードは意図的に適用しない。これらのルートの正当な接続先は
 * localhost や LAN 上の他のデーモンであり、まさにそのガードが拒否するアドレス空間だからである。
 * オペレーターがどのオリジンへプロキシできるかを制限するのは、別のポリシー判断である。
 */
function fetchRemoteDaemon(
  url: string,
  init: RequestInit,
  clientSignal?: AbortSignal,
): Promise<globalThis.Response> {
  const timeout = AbortSignal.timeout(REMOTE_DAEMON_PROXY_TIMEOUT_MS);
  return fetch(url, {
    ...init,
    redirect: 'error',
    signal: clientSignal ? AbortSignal.any([timeout, clientSignal]) : timeout,
  });
}

/**
 * Reads a remote daemon's JSON answer under a byte cap enforced while
 * streaming, with a `content-length` precheck — the same shape as `fetchBytes`
 * in workspace-skill-management.ts, so an oversized answer is rejected before
 * it is buffered rather than after.
 *
 * `globalThis.Response`, not the bare name: this module imports express's
 * `Response` type, which shadows the fetch one.
 *
 * 日本語
 * リモートデーモンの JSON 応答を、ストリーミング中に強制するバイト上限付きで読む。事前に
 * `content-length` も確認する。workspace-skill-management.ts の `fetchBytes` と同じ形で、
 * 巨大な応答はバッファリングした後ではなく前に拒否される。
 *
 * 素の名前ではなく `globalThis.Response` を使う: このモジュールは express の `Response` 型を
 * import しており、それが fetch の Response を覆い隠す（シャドーイングする）ため。
 */
async function readRemoteDaemonJson(
  response: globalThis.Response,
): Promise<unknown> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > REMOTE_DAEMON_PROXY_MAX_BYTES) {
    throw new Error(
      `Remote daemon response exceeded the ${REMOTE_DAEMON_PROXY_MAX_BYTES}-byte limit`,
    );
  }
  if (!response.body) {
    return JSON.parse(await response.text()) as unknown;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > REMOTE_DAEMON_PROXY_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error(
          `Remote daemon response exceeded the ${REMOTE_DAEMON_PROXY_MAX_BYTES}-byte limit`,
        );
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown;
}

/**
 * Maps a non-2xx upstream answer onto this daemon's error envelope.
 *
 * A JSON answer keeps its own `error`/`code`, so a target's `400
 * invalid_prefix` and a wrong-token `401` stay distinguishable from each other
 * and from a dead network. Anything else — an HTML gateway 502, a bodyless 401
 * — degrades to the status alone rather than surfacing a JSON parse failure as
 * the explanation, which is what an unconditional `upstream.json()` did.
 *
 * 日本語
 * 上流（リモートデーモン）の 2xx 以外の応答を、このデーモンのエラー形式（error/code）に変換する。
 *
 * JSON 応答なら相手の `error`/`code` を維持するので、相手の `400 invalid_prefix` と
 * トークン誤りの `401` を互いに、またネットワーク断とも区別できる。それ以外（HTML の
 * ゲートウェイ 502、ボディ無しの 401 など）はステータスだけに縮退させ、JSON パース失敗を
 * エラー説明として表に出さない（無条件に `upstream.json()` を呼んでいた以前の実装はそうなっていた）。
 */
async function remoteErrorEnvelope(upstream: globalThis.Response): Promise<{
  status: number;
  body: { error: string; code: string };
}> {
  const fallback = {
    status: upstream.status,
    body: {
      error: `Remote daemon returned ${upstream.status}`,
      code: 'remote_error',
    },
  };
  const contentType = upstream.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) return fallback;
  try {
    const data = (await readRemoteDaemonJson(upstream)) as {
      error?: unknown;
      code?: unknown;
    } | null;
    if (!data || typeof data !== 'object') return fallback;
    const error = typeof data.error === 'string' ? data.error.trim() : '';
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!error && !code) return fallback;
    return {
      status: upstream.status,
      body: {
        error: error || fallback.body.error,
        code: code || fallback.body.code,
      },
    };
  } catch {
    // An unreadable or malformed JSON error body says nothing worth forwarding.
    // 読めない、または壊れた JSON のエラーボディには転送する価値のある情報が無い。
    return fallback;
  }
}

// 【補足】registerWorkspaceManagementRoutes() の依存。多くは省略可能で、未指定なら該当機能が無効になる。
// - createWorkspaceRuntime: cwd から新しいランタイム（ACP 子プロセス接続など）を生成する。未指定なら動的登録不可。
// - managedScratchRoot: スクラッチワークスペースを作る親ディレクトリ情報。
// - validateWorkspaceRuntimeForPublication: 生成したランタイムを公開（registry 登録）する前の検証。
// - runWorkspaceTrustOperation: 信頼状態の変更と直列化して実行するためのラッパー。
// - workspaceRegistrationStore: 登録ワークスペースの永続ストア（再起動後も復元するため）。
// - runtimeRemoval: ランタイムのドレイン（新規受付停止）・破棄を行うコントローラ。
// - reservedWorkspaceRoots: デーモン専用の予約パス（Conversations のルートなど）。ユーザー登録や clone 先にできない。
// - workspaceGitCloner: Git clone ジョブ実行器（git が利用可能な場合のみ）。
// `import('express').RequestHandler` は型のインライン import（ファイル先頭に import を書かずに型参照する構文）。
export interface WorkspaceManagementRouteDeps {
  maxRegisteredWorkspaces?: number;
  workspaceRegistry: WorkspaceRegistry;
  mutate: (opts?: { strict?: boolean }) => import('express').RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  createWorkspaceRuntime?: (
    cwd: string,
    options: { provenance: WorkspaceRuntimeProvenance },
  ) => Promise<WorkspaceRuntime>;
  managedScratchRoot?: ManagedScratchRoot;
  validateWorkspaceRuntimeForPublication?: (
    runtime: WorkspaceRuntime,
  ) => Promise<WorkspaceRuntime>;
  runWorkspaceTrustOperation?: <T>(operation: () => Promise<T>) => Promise<T>;
  workspaceRegistrationStore?: WorkspaceRegistrationStore;
  getAcpHandle?: () => AcpHttpHandle | undefined;
  runtimeRemoval?: WorkspaceRuntimeRemovalController;
  onWorkspaceRemoved?: (workspaceCwd: string) => void;
  pickWorkspaceDirectory?: (
    signal?: AbortSignal,
  ) => Promise<string | undefined>;
  reservedWorkspaceRoots?: readonly string[];
  workspaceGitCloner?: WorkspaceGitCloner;
}

export type { WorkspaceRemovalActivity } from '../workspace-activity.js';

// 【補足】ランタイム削除のライフサイクルを制御するインターフェース（実装は run-qwen-serve.ts 側）。
// beginDrain=新規作業の受付停止 → getActivity で残作業を確認 → completeDrain / cancelDrain →
// disposeRuntime で破棄、という順に使われる。reason は破棄理由（デーモン終了・削除・信頼再設定）。
export interface WorkspaceRuntimeRemovalController {
  runtimeAdded?(runtime: WorkspaceRuntime): Promise<void>;
  beginDrain(runtime: WorkspaceRuntime): void;
  cancelDrain(runtime: WorkspaceRuntime): void;
  completeDrain(runtime: WorkspaceRuntime): void;
  getActivity(runtime: WorkspaceRuntime): {
    pendingSessionStarts: number;
    channelWorkers: number;
    voiceSessions: number;
  };
  disposeRuntime(
    runtime: WorkspaceRuntime,
    reason?: 'daemon_shutdown' | 'workspace_removed' | 'trust_reconfigured',
  ): Promise<void>;
}

// 【補足】registerWorkspaceManagementRoutes() の戻り値。ルート外（server.ts / run-qwen-serve.ts）から使う操作。
// - sealAndWait(): 新しい管理操作を締め切り、実行中の操作がすべて終わるまで待つ（デーモン終了時）。
// - publishOwnedRuntime(): デーモン所有のランタイム（'existing' 以外の由来）を生成・検証して registry に公開する。
// - quarantineOwnedRuntime(): 公開済みの所有ランタイムを隔離・破棄する。
// `Exclude<T, U>` はユニオン型 T から U を取り除くユーティリティ型。
export interface WorkspaceManagementHandle {
  sealAndWait(): Promise<void>;
  publishOwnedRuntime(
    canonicalCwd: string,
    provenance: Exclude<WorkspaceRuntimeProvenance, 'existing'>,
    validateBeforePublication: (
      runtime: WorkspaceRuntime,
    ) => void | Promise<void>,
  ): Promise<WorkspaceRuntime>;
  quarantineOwnedRuntime(runtime: WorkspaceRuntime): Promise<void>;
}

export function registerWorkspaceManagementRoutes(
  app: Application,
  deps: WorkspaceManagementRouteDeps,
): WorkspaceManagementHandle {
  const {
    maxRegisteredWorkspaces = MAX_REGISTERED_WORKSPACES,
    workspaceRegistry,
    mutate,
    safeBody,
    createWorkspaceRuntime,
    managedScratchRoot,
    validateWorkspaceRuntimeForPublication,
    runWorkspaceTrustOperation,
    workspaceRegistrationStore,
    getAcpHandle,
    runtimeRemoval,
    pickWorkspaceDirectory: pickWorkspaceDirectoryOverride,
    reservedWorkspaceRoots = [],
    workspaceGitCloner,
  } = deps;
  const pickWorkspaceDirectory =
    pickWorkspaceDirectoryOverride ?? pickNativeDirectory;
  // 【補足】パスを正規化（realpath）する。存在しない末尾部分があれば、存在する最も近い祖先を
  // realpath して残りを連結する。途中のシンボリックリンクが壊れていても readlink で追跡する
  // （seen で循環リンクを検出）。予約パスとの包含判定を、リンク経由の回り込みに強くするために使う。
  const canonicalizeIfPresent = (
    candidate: string,
    seen: ReadonlySet<string> = new Set(),
  ): string => {
    const resolved = resolve(candidate);
    let current = resolved;
    const missing: string[] = [];
    for (;;) {
      try {
        const canonical = realpathSync.native(current);
        return missing.length === 0
          ? canonical
          : join(canonical, ...missing.reverse());
      } catch {
        try {
          if (!seen.has(current) && lstatSync(current).isSymbolicLink()) {
            const link = readlinkSync(current);
            const parent = dirname(current);
            const destination = isAbsolute(link)
              ? link
              : join(canonicalizeIfPresent(parent, seen), link);
            return canonicalizeIfPresent(
              join(destination, ...missing.reverse()),
              new Set([...seen, current]),
            );
          }
        } catch {
          // Not a symlink (or unreadable); walk to the parent below.
          // シンボリックリンクではない（または読めない）。下で親ディレクトリへ遡る。
        }
        const parent = dirname(current);
        if (parent === current) return resolved;
        missing.push(basename(current));
        current = parent;
      }
    }
  };
  // Case-folded containment is deliberately conservative: on a
  // case-insensitive filesystem `Documents/qwen code` is the physical
  // ancestor of `Documents/Qwen Code/Conversations`, and a clone target there
  // must not own the reserved root's cleanup scope.
  //
  // 日本語
  // 大文字小文字を無視した包含判定は意図的に保守的にしている: 大文字小文字を区別しない
  // ファイルシステムでは `Documents/qwen code` は `Documents/Qwen Code/Conversations` の
  // 物理的な祖先であり、そこを clone 先にすると予約ルートのクリーンアップ範囲を所有してしまうため。
  const isWithinOrEqual = (child: string, parent: string): boolean =>
    child === parent ||
    isWithinRoot(child, parent) ||
    child.toLowerCase() === parent.toLowerCase() ||
    isWithinRoot(child.toLowerCase(), parent.toLowerCase());
  // 【補足】候補パスが予約ルートそのもの、またはその配下かを判定する（字句的パスと正規化パスの両方で確認）。
  const isReservedWorkspacePath = (candidate: string): boolean => {
    const resolvedCandidate = resolve(candidate);
    const canonicalCandidate = canonicalizeIfPresent(candidate);
    return reservedWorkspaceRoots.some((configuredRoot) => {
      const resolvedRoot = resolve(configuredRoot);
      const canonicalRoot = canonicalizeIfPresent(configuredRoot);
      return (
        resolvedCandidate === resolvedRoot ||
        isWithinRoot(resolvedCandidate, resolvedRoot) ||
        canonicalCandidate === canonicalRoot ||
        isWithinRoot(canonicalCandidate, canonicalRoot)
      );
    });
  };
  // A clone target that contains a reserved root is just as unsafe: the
  // clone's cancel/failure cleanup deletes the target recursively, and a
  // reserved root created inside it while the job runs would go with it.
  //
  // 日本語
  // 予約ルートを「内包する」clone 先も同様に危険である: clone のキャンセル/失敗時のクリーンアップは
  // clone 先を再帰的に削除するため、ジョブ実行中にその中に作られた予約ルートも一緒に消えてしまう。
  const containsReservedWorkspaceRoot = (candidate: string): boolean => {
    const resolvedCandidate = resolve(candidate);
    const canonicalCandidate = canonicalizeIfPresent(candidate);
    return reservedWorkspaceRoots.some((configuredRoot) => {
      const resolvedRoot = resolve(configuredRoot);
      const canonicalRoot = canonicalizeIfPresent(configuredRoot);
      return (
        isWithinOrEqual(resolvedRoot, resolvedCandidate) ||
        isWithinOrEqual(canonicalRoot, canonicalCandidate)
      );
    });
  };
  // Serialize runtime addition, persistence promotion/forget, updates, and
  // removal by canonical cwd so conflicting management mutations cannot cross
  // their validation and persistence commit points concurrently.
  //
  // 日本語
  // ランタイムの追加、永続化の昇格（promotion）/忘却（forget）、更新、削除を正規化済み cwd 単位で
  // 直列化し、競合する管理操作同士が検証とコミットの境界を同時にまたがないようにする。
  // 【補足】キー=正規化 cwd、値=実行中の操作種別。同じ cwd に別操作が来たら 409 などで拒否する（ロックの代わり）。
  const inFlight = new Map<
    string,
    'addition' | 'promotion' | 'removal' | 'forget' | 'update'
  >();
  // Owned Conversations publications ride the same in-flight serialization
  // map (they must keep colliding on cwd and nesting), but they are daemon
  // infrastructure: the capacity projection skips them just like it skips
  // the published internal runtime.
  //
  // 日本語
  // デーモン所有の Conversations ランタイムの公開も同じ inFlight 直列化マップを使う（cwd や
  // 入れ子の衝突判定は引き続き必要なため）。ただしこれはデーモンのインフラなので、容量計算では
  // 公開済みの内部ランタイムと同様にスキップする。
  const internalAdditionsInFlight = new Set<string>();
  // Canonical targets of running clone jobs, held until the job and its
  // failure/cancel cleanup settle. A clone's cleanup removes its directory
  // recursively, so an overlapping clone or registration must not start
  // underneath an active target.
  //
  // 日本語
  // 実行中の clone ジョブの正規化済み clone 先。ジョブとその失敗/キャンセル時クリーンアップが
  // 完了するまで保持する。clone のクリーンアップはディレクトリを再帰削除するので、
  // 重なる clone や登録をアクティブな clone 先の下で開始してはならない。
  const activeCloneTargets = new Set<string>();
  // 【補足】sealed=デーモン終了処理に入り新規操作を拒否する状態。activeOperations=実行中の管理操作数、
  // pendingScratchCreations=作成中スクラッチ数（容量予約用）、idleWaiters=操作数が 0 になるのを待つ
  // sealAndWait() の resolve 関数群。operationStarted/Finished で増減し、0 になったら待機者を起こす。
  let sealed = false;
  let activeOperations = 0;
  let pendingScratchCreations = 0;
  const idleWaiters = new Set<() => void>();
  const operationStarted = (): void => {
    activeOperations++;
  };
  const operationFinished = (): void => {
    activeOperations--;
    if (activeOperations !== 0) return;
    for (const resolveIdle of idleWaiters) resolveIdle();
    idleWaiters.clear();
  };
  const sendSealed = (res: Response): void => {
    res.status(503).json({
      error: 'Daemon is shutting down',
      code: 'daemon_shutting_down',
    });
  };
  // 【補足】永続ストアの容量エラー（件数上限・ファイルサイズ上限）なら 409 を送って true を返す。
  const sendStoreCapacityError = (res: Response, error: unknown): boolean => {
    if (error instanceof WorkspaceRegistrationStoreLimitError) {
      res.status(409).json({
        error: 'Workspace registration limit reached',
        code: 'workspace_limit_reached',
      });
      return true;
    }
    if (error instanceof WorkspaceRegistrationStoreTooLargeError) {
      res.status(409).json({
        error: 'Workspace registration store is too large',
        code: 'workspace_registration_store_too_large',
      });
      return true;
    }
    return false;
  };
  // 【補足】ランタイムに永続ストア上の登録 ID を重複なく紐付ける。`??=` は null/undefined のときだけ代入する演算子。
  const attachRegistrationIds = (
    runtime: WorkspaceRuntime,
    registrationIds: readonly string[],
  ): void => {
    runtime.registrationIds ??= [];
    for (const registrationId of registrationIds) {
      if (!runtime.registrationIds.includes(registrationId)) {
        runtime.registrationIds.push(registrationId);
      }
    }
  };
  // 【補足】永続ストアから該当 cwd の登録を探し（Windows は大文字小文字無視）、登録 ID と保存済みの
  // 表示名をランタイムに復元する。`workspaceRegistrationStore!` の `!` は非 null アサーション
  // （呼び出し側でストアの存在を確認済みである前提をコンパイラに伝える）。
  const restorePersistedDisplayName = async (
    runtime: WorkspaceRuntime,
    canonical: string,
  ): Promise<void> => {
    const snapshot = await workspaceRegistrationStore!.read();
    const storedWorkspace = snapshot.workspaces.find((stored) =>
      process.platform === 'win32'
        ? stored.toLowerCase() === canonical.toLowerCase()
        : stored === canonical,
    );
    const storedDisplayName = storedWorkspace
      ? snapshot.displayNames?.[workspaceRegistrationId(storedWorkspace)]
      : undefined;
    if (storedWorkspace) {
      attachRegistrationIds(runtime, [
        workspaceRegistrationId(storedWorkspace),
      ]);
    }
    if (storedDisplayName === undefined) {
      delete runtime.displayName;
    } else {
      runtime.displayName = storedDisplayName;
    }
  };
  const projectedWorkspaceCount = (): number => {
    // The daemon-owned Conversations runtime is daemon infrastructure, not a
    // user workspace: it must not consume user registration capacity.
    // A scratch request reserves capacity before its cwd exists, while normal
    // additions reserve by canonical cwd. Count both forms exactly once.
    //
    // 日本語
    // デーモン所有の Conversations ランタイムはユーザーのワークスペースではなくデーモンのインフラなので、
    // ユーザーの登録容量を消費してはならない。スクラッチ作成要求は cwd が存在する前に容量を予約し、
    // 通常の追加は正規化 cwd で予約する。両方の形を正確に 1 回ずつ数える。
    // 【補足】戻り値=登録済み（内部除く）+ 追加処理中 + スクラッチ作成中の見込み総数。上限判定に使う。
    const cwdSet = new Set(
      workspaceRegistry
        .listManaged()
        .filter((runtime) => !isInternalWorkspaceRuntime(runtime))
        .map((runtime) => runtime.workspaceCwd),
    );
    for (const [cwd, operation] of inFlight) {
      if (operation === 'addition' && !internalAdditionsInFlight.has(cwd)) {
        cwdSet.add(cwd);
      }
    }
    return cwdSet.size + pendingScratchCreations;
  };

  // 【補足】登録済みワークスペースと入れ子（親子関係）になるかを判定する。ワークスペース同士の入れ子は禁止。
  // ただし Live 会話用ランタイム（provenance 'live-conversation'）が新しいパスの配下にあるケースは許容する。
  const conflictsWithRegisteredWorkspace = (canonical: string): boolean =>
    workspaceRegistry.listManaged().some((runtime) => {
      if (runtime.workspaceCwd === canonical) return false;
      if (isWithinRoot(canonical, runtime.workspaceCwd)) return true;
      return (
        runtime.provenance !== 'live-conversation' &&
        isWithinRoot(runtime.workspaceCwd, canonical)
      );
    });

  // 【補足】実行中の clone 先と同一または入れ子になるかを判定する。
  const conflictsWithActiveClone = (canonical: string): boolean =>
    [...activeCloneTargets].some(
      (target) =>
        canonical === target ||
        isWithinRoot(canonical, target) ||
        isWithinRoot(target, canonical),
    );

  // 【補足】デーモン所有ランタイムを公開してよいかの受付チェック。問題があれば Error を投げる。
  // 確認項目: 終了中でない / 同じ cwd の操作が進行中でない / 未登録 / clone 中でない /
  // 既存・追加中ワークスペースや clone 先と入れ子にならない / 容量上限内（live-conversation は対象外）。
  const assertOwnedRuntimeAdmission = (
    canonical: string,
    provenance: Exclude<WorkspaceRuntimeProvenance, 'existing'>,
  ): void => {
    if (sealed) throw new Error('Daemon is shutting down');
    if (inFlight.has(canonical)) {
      throw new Error('Workspace registration is already in progress');
    }
    if (workspaceRegistry.getManagedByWorkspaceCwd(canonical)) {
      throw new Error('Workspace is already registered');
    }
    if (activeCloneTargets.has(canonical)) {
      throw new Error('Workspace path is being cloned');
    }
    const nestingWithRegistered = [
      ...workspaceRegistry.listManaged().map((runtime) => runtime.workspaceCwd),
      ...[...inFlight].flatMap(([cwd, operation]) =>
        operation === 'addition' ? [cwd] : [],
      ),
    ].some((cwd) => {
      if (cwd === canonical) return false;
      if (isWithinRoot(cwd, canonical)) return true;
      return provenance !== 'live-conversation' && isWithinRoot(canonical, cwd);
    });
    // A clone's cancel/failure cleanup deletes its target recursively, so
    // even the Live runtime must stay outside an active clone target in both
    // directions. The Live exemption only covers one fixed, daemon-owned root
    // relative to user workspaces, never a target that may disappear.
    //
    // 日本語
    // clone のキャンセル/失敗時クリーンアップは clone 先を再帰削除するので、Live ランタイムでさえ
    // アクティブな clone 先の外側に（両方向で）いなければならない。Live の例外が及ぶのは、ユーザーの
    // ワークスペースに対する 1 つの固定されたデーモン所有ルートだけであり、消えるかもしれない対象は含まない。
    const nestingWithActiveClone = [...activeCloneTargets].some(
      (target) =>
        target === canonical ||
        isWithinRoot(target, canonical) ||
        isWithinRoot(canonical, target),
    );
    // Live uses one fixed, daemon-owned root and every request resolves its
    // runtime exactly; user-selected and scratch runtimes keep the strict
    // no-nesting boundary.
    //
    // 日本語
    // Live は 1 つの固定されたデーモン所有ルートを使い、すべてのリクエストがそのランタイムを正確に
    // 解決する。ユーザー選択のランタイムとスクラッチランタイムは、厳格な「入れ子禁止」境界を維持する。
    if (nestingWithRegistered || nestingWithActiveClone) {
      throw new Error('Workspace path nests with an existing workspace');
    }
    // The owned Conversations runtime is daemon infrastructure: user
    // workspaces filling the limit must not block its publication.
    //
    // 日本語
    // 所有する Conversations ランタイムはデーモンのインフラなので、ユーザーのワークスペースが
    // 上限に達していてもその公開を妨げてはならない。
    if (
      provenance !== 'live-conversation' &&
      projectedWorkspaceCount() >= maxRegisteredWorkspaces
    ) {
      throw new Error('Workspace registration limit reached');
    }
  };

  // 【補足】デーモン所有ランタイムの生成と公開（WorkspaceManagementHandle.publishOwnedRuntime の実体）。
  // 1. 受付チェック後、inFlight に 'addition' を登録して同一 cwd の競合を防ぐ。
  // 2. createWorkspaceRuntime で生成 → primary でないことと validateBeforePublication で検証。
  // 3. publish() 内で再度終了中・重複・入れ子を確認してから registry に登録する（await の間に状況が変わり得るため）。
  // 4. 失敗時は生成済みランタイムを破棄し、finally で inFlight 等を必ず後片付けする。
  const publishOwnedRuntime = async (
    canonicalCwd: string,
    provenance: Exclude<WorkspaceRuntimeProvenance, 'existing'>,
    validateBeforePublication: (
      runtime: WorkspaceRuntime,
    ) => void | Promise<void>,
  ): Promise<WorkspaceRuntime> => {
    if (!createWorkspaceRuntime || !runtimeRemoval) {
      throw new Error('Managed workspace runtime publication is unavailable');
    }
    assertOwnedRuntimeAdmission(canonicalCwd, provenance);
    inFlight.set(canonicalCwd, 'addition');
    if (provenance === 'live-conversation') {
      internalAdditionsInFlight.add(canonicalCwd);
    }
    operationStarted();
    let runtime: WorkspaceRuntime | undefined;
    let registered = false;
    try {
      runtime = await createWorkspaceRuntime(canonicalCwd, { provenance });
      if (runtime.primary) {
        throw new Error('Daemon-owned workspace runtime must not be primary');
      }
      await validateBeforePublication(runtime);
      const publish = async () => {
        if (sealed) throw new Error('Daemon is shutting down');
        if (workspaceRegistry.getManagedByWorkspaceCwd(canonicalCwd)) {
          throw new Error('Workspace is already registered');
        }
        const nestingConflict = workspaceRegistry
          .listManaged()
          .some((entry) => {
            if (entry.workspaceCwd === canonicalCwd) return false;
            if (isWithinRoot(entry.workspaceCwd, canonicalCwd)) return true;
            return (
              provenance !== 'live-conversation' &&
              isWithinRoot(canonicalCwd, entry.workspaceCwd)
            );
          });
        if (nestingConflict) {
          throw new Error('Workspace path nests with an existing workspace');
        }
        if (
          provenance !== 'live-conversation' &&
          projectedWorkspaceCount() >= maxRegisteredWorkspaces
        ) {
          throw new Error('Workspace registration limit reached');
        }
        workspaceRegistry.add(runtime!);
        registered = true;
        try {
          await runtimeRemoval.runtimeAdded?.(runtime!);
        } catch (error) {
          try {
            writeStderrLine(
              `qwen serve: workspace runtime adapter notification failed after registry add: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          } catch {
            // The runtime is registered; diagnostics are best-effort.
            // ランタイムは登録済み。診断ログの出力はベストエフォート（失敗しても無視）。
          }
        }
      };
      // 【補足】信頼状態の変更処理と直列化できる場合はその中で公開し、信頼設定の変更と登録が交錯しないようにする。
      if (runWorkspaceTrustOperation) {
        await runWorkspaceTrustOperation(publish);
      } else {
        await publish();
      }
      return runtime;
    } finally {
      if (runtime && !registered) {
        await runtimeRemoval
          .disposeRuntime(runtime, 'workspace_removed')
          .catch(() => {
            try {
              runtime?.bridge.killAllSync();
            } catch {
              // Preserve the publication failure.
              // 公開処理の元の失敗を優先して残す（ここでの例外は握りつぶす）。
            }
          });
      }
      inFlight.delete(canonicalCwd);
      internalAdditionsInFlight.delete(canonicalCwd);
      operationFinished();
    }
  };

  // 【補足】所有 Conversations ランタイムの隔離（WorkspaceManagementHandle.quarantineOwnedRuntime の実体）。
  // 手順: registry と runtimeRemoval の両方でドレイン開始 → ドレイン確定 → 破棄 → ドレイン完了。
  // 途中の失敗は failures に集めて最後まで進め、最後に AggregateError（複数例外をまとめる標準エラー）で投げる。
  const quarantineOwnedRuntime = async (
    runtime: WorkspaceRuntime,
  ): Promise<void> => {
    if (
      runtime.primary ||
      runtime.provenance !== 'live-conversation' ||
      !runtime.trusted ||
      runtime.removable !== false
    ) {
      throw new Error(
        'Only the owned Conversations runtime may be quarantined',
      );
    }
    if (!runtimeRemoval) {
      throw new Error('Managed workspace runtime removal is unavailable');
    }
    if (sealed) throw new Error('Daemon is shutting down');
    if (inFlight.has(runtime.workspaceCwd)) {
      throw new Error('Workspace runtime transition is already in progress');
    }
    inFlight.set(runtime.workspaceCwd, 'removal');
    operationStarted();
    let disposed = false;
    const failures: unknown[] = [];
    try {
      if (!workspaceRegistry.beginDrain(runtime)) {
        throw new Error('Workspace runtime is no longer active');
      }
      try {
        runtimeRemoval.beginDrain(runtime);
      } catch (error) {
        failures.push(error);
      }
      try {
        workspaceRegistry.commitDrain(runtime);
      } catch (error) {
        failures.push(error);
      }
      try {
        await runtimeRemoval.disposeRuntime(runtime, 'workspace_removed');
        disposed = true;
      } catch (error) {
        failures.push(error);
      }
      if (disposed) {
        try {
          runtimeRemoval.completeDrain(runtime);
        } catch (error) {
          failures.push(error);
        }
        try {
          workspaceRegistry.completeDrain(runtime);
          deps.onWorkspaceRemoved?.(runtime.workspaceCwd);
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          'Failed to quarantine the Conversations runtime',
        );
      }
    } finally {
      inFlight.delete(runtime.workspaceCwd);
      operationFinished();
    }
  };

  /** Creates and registers one trusted, process-local daemon-owned workspace. （信頼済みで、このプロセス内だけのデーモン所有ワークスペースを 1 つ作成・登録する。） */
  // 【補足】POST /workspaces で scratch 指定されたときに呼ばれる（永続化されない一時ワークスペース）。
  // 流れ: 機能有無・終了中・スクラッチルートとの衝突・容量を確認 → 容量を匿名予約（pendingScratchCreations）→
  // ディレクトリ作成 → inFlight へ予約を移す → 入れ子確認 → ランタイム生成と契約検証 → registry 登録 → 201。
  // 各 await の後で sealed を再確認するのは、待っている間にデーモン終了が始まり得るため。
  const createScratchWorkspace = async (res: Response): Promise<void> => {
    if (!createWorkspaceRuntime || !managedScratchRoot || !runtimeRemoval) {
      res.status(501).json({
        error: 'Scratch workspace registration is not available',
        code: 'scratch_not_available',
      });
      return;
    }
    if (sealed) {
      sendSealed(res);
      return;
    }
    if (
      workspaceRegistry
        .listManaged()
        .some(
          (runtime) =>
            !isInternalWorkspaceRuntime(runtime) &&
            !isScratchRootCompatible(
              runtime.workspaceCwd,
              managedScratchRoot.canonicalRoot,
            ),
        ) ||
      [...inFlight].some(
        ([cwd, operation]) =>
          operation === 'addition' &&
          !isScratchRootCompatible(cwd, managedScratchRoot.canonicalRoot),
      )
    ) {
      res.status(409).json({
        error: 'Managed scratch root conflicts with a registered workspace',
        code: 'scratch_root_conflict',
      });
      return;
    }
    if (projectedWorkspaceCount() >= maxRegisteredWorkspaces) {
      res.status(409).json({
        error: 'Workspace registration limit reached',
        code: 'workspace_limit_reached',
      });
      return;
    }

    pendingScratchCreations++;
    operationStarted();
    let reservationHeld = true;
    let canonical: string | undefined;
    let runtime: WorkspaceRuntime | undefined;
    let registered = false;
    try {
      canonical = await createManagedScratchDirectory(managedScratchRoot);
      if (sealed) {
        sendSealed(res);
        return;
      }

      // Convert the anonymous capacity reservation into the same cwd-keyed
      // addition lane used by normal registrations without yielding between.
      //
      // 日本語
      // 匿名の容量予約を、通常の登録と同じ cwd キーの追加レーン（inFlight）に、間で処理を譲らずに
      // （await を挟まずに）切り替える。
      // 【補足】await を挟まないことで、JavaScript のシングルスレッド実行上、予約が一瞬でも消える隙間が生じない。
      pendingScratchCreations--;
      reservationHeld = false;
      inFlight.set(canonical, 'addition');

      const boundCwds = workspaceRegistry
        .listManaged()
        .filter((entry) => !isInternalWorkspaceRuntime(entry))
        .map((entry) => entry.workspaceCwd);
      for (const [cwd, operation] of inFlight) {
        if (operation === 'addition' && cwd !== canonical) boundCwds.push(cwd);
      }
      if (
        boundCwds.some(
          (cwd) =>
            !isScratchRootCompatible(cwd, managedScratchRoot.canonicalRoot) ||
            isWithinRoot(canonical!, cwd) ||
            isWithinRoot(cwd, canonical!),
        )
      ) {
        res.status(409).json({
          error: 'Workspace path nests with an existing workspace',
          code: 'workspace_nested',
        });
        return;
      }
      if (sealed) {
        sendSealed(res);
        return;
      }

      runtime = await createWorkspaceRuntime(canonical, {
        provenance: 'managed-scratch',
      });
      // Trust is granted only through managed provenance. Enforce the factory
      // contract before the runtime becomes observable through the registry.
      //
      // 日本語
      // 信頼は managed 由来（provenance）を通じてのみ付与される。ランタイムが registry から
      // 見えるようになる前に、ファクトリの契約（cwd 一致・非 primary・信頼済み）を強制する。
      if (
        runtime.workspaceCwd !== canonical ||
        runtime.primary ||
        !runtime.trusted
      ) {
        throw new Error(
          'Scratch runtime violated the managed runtime contract',
        );
      }
      if (sealed) {
        sendSealed(res);
        return;
      }
      workspaceRegistry.add(runtime);
      registered = true;
      try {
        await runtimeRemoval.runtimeAdded?.(runtime);
      } catch (err) {
        try {
          writeStderrLine(
            `qwen serve: workspace runtime adapter notification failed after registry add: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        } catch {
          // The runtime is registered; diagnostics are best-effort.
          // ランタイムは登録済み。診断ログの出力はベストエフォート（失敗しても無視）。
        }
      }
      res.status(201).json({
        id: runtime.workspaceId,
        cwd: runtime.workspaceCwd,
        primary: false,
        trusted: true,
        persisted: false,
      });
    } catch (err) {
      writeStderrLine(
        `qwen serve: scratch workspace registration failed: ${
          err instanceof Error ? err.message : String(err)
        }${canonical ? `; retained directory: ${canonical}` : ''}`,
      );
      if (
        !res.headersSent &&
        err instanceof WorkspaceMemoryPathCollisionError
      ) {
        res.status(409).json({
          error: err.message,
          code: 'workspace_memory_path_collision',
        });
      } else if (!res.headersSent) {
        res.status(500).json({
          error: 'Failed to register scratch workspace',
          code: 'runtime_creation_failed',
        });
      }
    } finally {
      // A constructed but unregistered runtime belongs to this operation and
      // must be fully disposed. The directory is intentionally retained.
      //
      // 日本語
      // 生成済みだが未登録のランタイムはこの操作の所有物なので、完全に破棄しなければならない。
      // ディレクトリは意図的に残す（ユーザーのデータが入っている可能性があるため【推測】）。
      if (runtime && !registered) {
        await runtimeRemoval
          .disposeRuntime(runtime, 'workspace_removed')
          .catch(() => {
            try {
              runtime?.bridge.killAllSync();
            } catch {
              // Preserve the registration failure.
              // 登録処理の元の失敗を優先して残す（ここでの例外は握りつぶす）。
            }
          });
      }
      if (reservationHeld) pendingScratchCreations--;
      if (canonical) inFlight.delete(canonical);
      operationFinished();
    }
  };

  // Read-only directory suggestions for the "Add workspace" flow. The
  // existing `GET /list` route resolves paths through a registered
  // workspace's filesystem boundary, so it cannot browse a path that is
  // not yet a workspace. This route fills that gap with a deliberately
  // narrow surface: it reveals only the *names* of subdirectories (no
  // files, no contents, no stat details) at an absolute prefix, capped at
  // MAX_PATH_SUGGESTIONS entries. That is the same trust surface as
  // `POST /workspaces`, which already lets an authenticated client stat
  // and register any absolute directory path.
  //
  // 日本語
  // 「ワークスペース追加」フロー用の読み取り専用ディレクトリ候補。既存の `GET /list` ルートは登録済み
  // ワークスペースのファイルシステム境界を通してパスを解決するため、まだワークスペースでないパスは
  // 閲覧できない。このルートはその穴を意図的に狭い範囲で埋める: 絶対パスのプレフィックスにある
  // サブディレクトリの「名前」だけを返し（ファイル・内容・stat 詳細は返さない）、件数は
  // MAX_PATH_SUGGESTIONS で打ち切る。これは、認証済みクライアントが任意の絶対ディレクトリパスを
  // stat して登録できる `POST /workspaces` と同じ信頼範囲である。
  app.get(
    '/workspace-path-suggestions',
    async (req: Request, res: Response) => {
      const prefixRaw = req.query['prefix'];
      if (typeof prefixRaw !== 'string' || prefixRaw.trim().length === 0) {
        res.status(400).json({
          error: '`prefix` must be a non-empty string',
          code: 'invalid_prefix',
        });
        return;
      }
      const prefix = prefixRaw;
      if (prefix.length > MAX_WORKSPACE_PATH_LENGTH) {
        res.status(400).json({
          error: `\`prefix\` exceeds the ${MAX_WORKSPACE_PATH_LENGTH}-character limit`,
          code: 'invalid_prefix',
        });
        return;
      }
      if (!isAbsolute(prefix)) {
        res.status(400).json({
          error: '`prefix` must be an absolute path',
          code: 'invalid_prefix',
        });
        return;
      }
      // A prefix ending in a separator means "list inside this directory";
      // otherwise the final segment is an in-progress name used as a filter.
      // プレフィックスが区切り文字で終わる場合は「このディレクトリの中を列挙」を意味し、
      // そうでなければ最後の要素は入力途中の名前としてフィルターに使う。
      const endsWithSep =
        prefix.endsWith('/') ||
        (process.platform === 'win32' && prefix.endsWith('\\'));
      // join(x, '.') normalizes away the trailing separator while leaving a
      // bare root ('/', 'C:\') intact.
      // join(x, '.') は末尾の区切り文字を正規化で取り除きつつ、ルートだけ（'/', 'C:\'）はそのまま残す。
      const dir = endsWithSep ? join(prefix, '.') : dirname(prefix);
      const filter = endsWithSep ? '' : basename(prefix);
      const filterLower = filter.toLowerCase();
      const suggestions: Array<{ name: string; path: string }> = [];
      let truncated = false;
      try {
        const entries = await readdir(dir, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          // Hidden directories only surface once the user explicitly starts
          // typing a dot — mirrors shell completion behavior.
          // 隠しディレクトリは、ユーザーがドットを明示的に入力し始めたときだけ表示する（シェル補完の挙動に合わせる）。
          if (entry.name.startsWith('.') && !filter.startsWith('.')) continue;
          if (filter && !entry.name.toLowerCase().startsWith(filterLower)) {
            continue;
          }
          let isDir = entry.isDirectory();
          if (!isDir && entry.isSymbolicLink()) {
            try {
              isDir = (await stat(join(dir, entry.name))).isDirectory();
            } catch {
              continue; // broken symlink — not a navigable directory （壊れたシンボリックリンク。移動できるディレクトリではない）
            }
          }
          if (!isDir) continue;
          if (suggestions.length >= MAX_PATH_SUGGESTIONS) {
            truncated = true;
            break;
          }
          suggestions.push({ name: entry.name, path: join(dir, entry.name) });
        }
      } catch {
        // Nonexistent / unreadable directory: an empty suggestion list is the
        // correct autocomplete answer, not an error dialog.
        // 存在しない/読めないディレクトリ: オートコンプリートとしては空の候補リストが正しい応答であり、
        // エラーダイアログを出すべきではない。
      }
      res.status(200).json({
        kind: 'workspace-path-suggestions',
        dir,
        sep,
        suggestions,
        truncated,
      });
    },
  );

  // Proxies directory suggestions from a remote daemon, so the Web Shell can
  // browse a remote daemon's folders without navigating the page. The target
  // daemon must be reachable from this daemon's host.
  //
  // 日本語
  // リモートデーモンのディレクトリ候補をプロキシする。これにより Web Shell はページ遷移せずに
  // リモートデーモンのフォルダを閲覧できる。対象デーモンはこのデーモンのホストから到達可能でなければならない。
  // 【補足】クエリ daemon=接続先オリジン、prefix=パスプレフィックス。認証トークンは
  // `X-Daemon-Token` ヘッダーで受け取り、`Authorization: Bearer` に詰め替えて転送する。
  app.get(
    '/remote-workspace-path-suggestions',
    async (req: Request, res: Response) => {
      const daemonRaw = req.query['daemon'];
      const prefixRaw = req.query['prefix'];
      if (typeof daemonRaw !== 'string' || daemonRaw.trim().length === 0) {
        res.status(400).json({
          error: '`daemon` must be a non-empty string',
          code: 'invalid_daemon',
        });
        return;
      }
      if (typeof prefixRaw !== 'string' || prefixRaw.trim().length === 0) {
        res.status(400).json({
          error: '`prefix` must be a non-empty string',
          code: 'invalid_prefix',
        });
        return;
      }
      let daemonOrigin: string;
      try {
        const parsed = new URL(daemonRaw);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error('unsupported protocol');
        }
        daemonOrigin = parsed.origin;
      } catch {
        res.status(400).json({
          error: '`daemon` must be a valid HTTP(S) origin',
          code: 'invalid_daemon',
        });
        return;
      }
      const token = req.headers['x-daemon-token'];
      const headers: Record<string, string> = {};
      if (typeof token === 'string' && token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
      // Browse mode fires one of these per debounced keystroke and drops stale
      // answers client-side only, so a hung-up caller must also release the
      // outbound socket — the pattern `/workspace-directory-picker` uses.
      //
      // 日本語
      // ブラウズモードはデバウンスされたキー入力ごとにこのリクエストを 1 つ発行し、古い応答は
      // クライアント側で捨てるだけなので、切断した呼び出し元に対しては外向きソケットも解放しなければならない。
      // これは `/workspace-directory-picker` と同じパターン（res の close で AbortController を中断）。
      const clientAbort = new AbortController();
      res.on('close', () => clientAbort.abort());
      try {
        const query = new URLSearchParams({ prefix: prefixRaw });
        const upstream = await fetchRemoteDaemon(
          `${daemonOrigin}/workspace-path-suggestions?${query.toString()}`,
          { headers },
          clientAbort.signal,
        );
        if (!upstream.ok) {
          const envelope = await remoteErrorEnvelope(upstream);
          res.status(envelope.status).json(envelope.body);
          return;
        }
        const data = await readRemoteDaemonJson(upstream);
        res.status(200).json(data);
      } catch (error) {
        // The caller hung up: the response is gone, so there is nothing to
        // answer and writing a 502 to it would only throw.
        // 呼び出し元が切断済み: 応答先はもう無いので返すものは無く、502 を書き込もうとしても例外になるだけ。
        if (clientAbort.signal.aborted) return;
        res.status(502).json({
          error: `Failed to reach remote daemon: ${error instanceof Error ? error.message : String(error)}`,
          code: 'remote_unreachable',
        });
      }
    },
  );

  // Proxies workspace registration to a remote daemon, so the Web Shell can
  // register a workspace on a remote daemon without navigating the page first.
  //
  // 日本語
  // ワークスペース登録をリモートデーモンへプロキシする。これにより Web Shell は先にページ遷移せずに
  // リモートデーモン上にワークスペースを登録できる。
  // 【補足】転送するのは cwd・persist・displayName のみ（他のボディ項目は送らない）。
  app.post(
    '/remote-workspaces',
    mutate(),
    async (req: Request, res: Response) => {
      const body = safeBody(req);
      const daemonRaw = body['daemon'];
      const cwd = body['cwd'];
      if (typeof daemonRaw !== 'string' || daemonRaw.trim().length === 0) {
        res.status(400).json({
          error: '`daemon` must be a non-empty string',
          code: 'invalid_daemon',
        });
        return;
      }
      if (typeof cwd !== 'string' || cwd.trim().length === 0) {
        res.status(400).json({
          error: '`cwd` must be a non-empty string',
          code: 'invalid_cwd',
        });
        return;
      }
      let daemonOrigin: string;
      try {
        const parsed = new URL(daemonRaw);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error('unsupported protocol');
        }
        daemonOrigin = parsed.origin;
      } catch {
        res.status(400).json({
          error: '`daemon` must be a valid HTTP(S) origin',
          code: 'invalid_daemon',
        });
        return;
      }
      const token = req.headers['x-daemon-token'];
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (typeof token === 'string' && token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
      const clientAbort = new AbortController();
      res.on('close', () => clientAbort.abort());
      try {
        const upstream = await fetchRemoteDaemon(
          `${daemonOrigin}/workspaces`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              cwd,
              ...(body['persist'] === true ? { persist: true } : {}),
              ...(typeof body['displayName'] === 'string'
                ? { displayName: body['displayName'] }
                : {}),
            }),
          },
          clientAbort.signal,
        );
        // A failure the target explained is not "unreachable": parsing its
        // body unconditionally turned a bodyless 401 and an HTML gateway 502
        // into `remote_unreachable` with a JSON parse message as the reason.
        //
        // 日本語
        // 相手が理由を返した失敗は「到達不能」ではない: 以前のようにボディを無条件にパースすると、
        // ボディ無しの 401 や HTML のゲートウェイ 502 が、JSON パースエラーを理由とする
        // `remote_unreachable` に化けてしまっていた。
        if (!upstream.ok) {
          const envelope = await remoteErrorEnvelope(upstream);
          res.status(envelope.status).json(envelope.body);
          return;
        }
        const data = await readRemoteDaemonJson(upstream);
        res.status(upstream.status).json(data);
      } catch (error) {
        // The caller hung up: the response is gone, so there is nothing to
        // answer and writing a 502 to it would only throw.
        // 呼び出し元が切断済み: 応答先はもう無いので返すものは無く、502 を書き込もうとしても例外になるだけ。
        if (clientAbort.signal.aborted) return;
        res.status(502).json({
          error: `Failed to reach remote daemon: ${error instanceof Error ? error.message : String(error)}`,
          code: 'remote_unreachable',
        });
      }
    },
  );

  // 【補足】POST /workspace-directory-picker: デーモンが動くマシン上で OS ネイティブのフォルダ選択ダイアログを開き、
  // 選ばれたパスを返す（キャンセルなら selected: false）。クライアント切断時は AbortSignal でダイアログを閉じる。
  // 実装は native-directory-picker.ts の pickNativeDirectory()（テスト等で差し替え可能）。
  app.post(
    '/workspace-directory-picker',
    mutate(),
    async (req: Request, res: Response) => {
      const controller = new AbortController();
      res.on('close', () => controller.abort());
      try {
        const path = await pickWorkspaceDirectory(controller.signal);
        res.status(200).json({
          kind: 'workspace-directory-picker',
          selected: path !== undefined,
          ...(path === undefined ? {} : { path }),
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (error instanceof NativeDirectoryPickerUnavailableError) {
          writeStderrLine(
            `qwen serve: native directory picker unavailable: ${detail}`,
          );
          res.status(501).json({
            error: 'Native directory picker is unavailable',
            code: 'directory_picker_unavailable',
          });
          return;
        }
        writeStderrLine(
          `qwen serve: native directory picker failed: ${detail}`,
        );
        res.status(500).json({
          error: 'Failed to open native directory picker',
          code: 'directory_picker_failed',
        });
      }
    },
  );

  // 【補足】既存ワークスペースの登録内容を変える操作向けの厳格な認可ゲート（後続ルートで使用）。
  const protectExistingWorkspaceRegistration = mutate({ strict: true });

  // 【補足】Git clone 先として妥当かを検証し、不可なら拒否理由（status/code/message）を返す。
  // 予約ルート・スクラッチルート・登録済みワークスペース・実行中 clone 先との重なりを確認する。
  // 下の startGitCloneWorkspace() で workspaceGitCloner に validateTarget として渡される。
  const validateGitCloneTarget = (
    candidate: string,
  ): TargetRejection | undefined => {
    if (
      isReservedWorkspacePath(candidate) ||
      containsReservedWorkspaceRoot(candidate)
    ) {
      return {
        status: 409,
        code: 'target_reserved',
        message: 'Workspace path overlaps a reserved Conversations root.',
      };
    }
    if (managedScratchRoot) {
      const scratchRoot = managedScratchRoot.canonicalRoot;
      if (
        isWithinRoot(candidate, scratchRoot) ||
        isWithinRoot(scratchRoot, candidate)
      ) {
        return {
          status: 409,
          code: 'scratch_root_conflict',
          message: 'Workspace path conflicts with the managed scratch root',
        };
      }
    }
    if (
      workspaceRegistry.getManagedByWorkspaceCwd(candidate) ||
      inFlight.has(candidate)
    ) {
      return {
        status: 409,
        code: 'target_nested',
        message: 'Workspace path is already registered',
      };
    }
    if (conflictsWithRegisteredWorkspace(candidate)) {
      return {
        status: 409,
        code: 'target_nested',
        message: 'Workspace path nests with an existing workspace',
      };
    }
    if (conflictsWithActiveClone(candidate)) {
      return {
        status: 409,
        code: 'target_nested',
        message: 'Workspace path overlaps an active clone',
      };
    }
    for (const cwd of inFlight.keys()) {
      if (
        cwd !== candidate &&
        (isWithinRoot(candidate, cwd) || isWithinRoot(cwd, candidate))
      ) {
        return {
          status: 409,
          code: 'target_nested',
          message: 'Workspace path nests with an existing workspace',
        };
      }
    }
    return undefined;
  };

  // 【補足】POST /workspaces で { kind: "git", url, target } が来たときの処理。
  // clone は時間がかかるため非同期ジョブとして開始し、202 と jobId を即座に返す。
  // 進捗は GET /workspace-git-clone-jobs/:jobId で取得し、DELETE で中止できる。
  // reserveTarget / releaseTarget で activeCloneTargets を更新し、clone 中の場所への登録や別 clone を防ぐ。
  const startGitCloneWorkspace = async (
    res: Response,
    body: Record<string, unknown>,
  ): Promise<void> => {
    if (!workspaceGitCloner) {
      res.status(501).json({
        error: 'Git workspace cloning is not available',
        code: 'git_clone_not_available',
      });
      return;
    }
    if (
      typeof body['url'] !== 'string' ||
      typeof body['target'] !== 'string' ||
      Object.keys(body).some(
        (key) => key !== 'kind' && key !== 'url' && key !== 'target',
      )
    ) {
      res.status(400).json({
        error: 'Git clone requests must be { kind: "git", url, target }',
        code: 'invalid_workspace_request',
      });
      return;
    }
    if (sealed) {
      sendSealed(res);
      return;
    }
    operationStarted();
    try {
      const { jobId } = await workspaceGitCloner.start({
        url: body['url'],
        target: body['target'],
        validateTarget: validateGitCloneTarget,
        reserveTarget: (target) => activeCloneTargets.add(target),
        releaseTarget: (target) => activeCloneTargets.delete(target),
      });
      res.status(202).json({ kind: 'git-workspace-clone', jobId });
    } catch (error) {
      if (error instanceof GitCloneRequestError) {
        res.status(error.status).json({
          error: error.message,
          code: error.code,
        });
        return;
      }
      writeStderrLine(
        `qwen serve: git workspace clone failed to start: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      res.status(500).json({
        error: 'Failed to start workspace clone',
        code: 'git_clone_failed',
      });
    } finally {
      operationFinished();
    }
  };

  // 【補足】clone ジョブの状態スナップショットを返す（存在しなければ 404）。
  app.get('/workspace-git-clone-jobs/:jobId', (req: Request, res: Response) => {
    const snapshot = workspaceGitCloner?.get(String(req.params['jobId']));
    if (!snapshot) {
      res.status(404).json({
        error: 'Workspace clone job not found',
        code: 'clone_job_not_found',
      });
      return;
    }
    res.status(200).json(snapshot);
  });

  // 【補足】clone ジョブを中止する。中止時のクリーンアップは clone 先ディレクトリを再帰削除する。
  app.delete(
    '/workspace-git-clone-jobs/:jobId',
    mutate({ strict: true }),
    async (req: Request, res: Response) => {
      if (!workspaceGitCloner) {
        res.status(501).json({
          error: 'Git workspace cloning is not available',
          code: 'git_clone_not_available',
        });
        return;
      }
      const snapshot = await workspaceGitCloner.cancel(
        String(req.params['jobId']),
      );
      if (!snapshot) {
        res.status(404).json({
          error: 'Workspace clone job not found',
          code: 'clone_job_not_found',
        });
        return;
      }
      res.status(200).json(snapshot);
    },
  );

  // 【補足】POST /workspaces: ワークスペース登録の中核ルート。ボディにより 3 系統に分岐する。
  //   { kind: "scratch" }           → createScratchWorkspace()（一時ワークスペース作成）
  //   { kind: "git", url, target }  → startGitCloneWorkspace()（clone ジョブ開始）
  //   { cwd, persist?, displayName? } → 既存ディレクトリの登録（以下の本体）
  // 認可: まず mutate() を通し、scratch 以外はさらに strict ゲート（protectExistingWorkspaceRegistration）を
  // 通す 2 段構成。scratch は既存ディレクトリに触れないため緩い方で許可している【推測】。
  // 既存ディレクトリ登録の手順:
  //  1. 入力検証（cwd 文字列・長さ・persist 型・機能有無）
  //  2. ssh:// ならリモート接続を準備してローカルの作業パスに置き換え
  //  3. サンドボックス用パス変換と絶対パス確認 → 予約パス確認 → realpath で正規化 → 再度予約パス確認
  //  4. ディレクトリであることを確認、sealed 再確認
  //  5. 既に登録済みかつ persist=true なら「永続化への昇格（promotion）」を行い 200
  //  6. それ以外は重複・入れ子・容量を確認し、ランタイム生成 → (persist なら永続ストアへ追加) → 公開 → 201
  //  7. 失敗時は永続ストアのロールバックとランタイム破棄を行う
  app.post(
    '/workspaces',
    mutate(),
    (req, res, next) => {
      const body = safeBody(req);
      if (body['kind'] === 'scratch') {
        next();
        return;
      }
      protectExistingWorkspaceRegistration(req, res, next);
    },
    async (req: Request, res: Response) => {
      const body = safeBody(req);
      if ('kind' in body) {
        if (body['kind'] === 'git') {
          await startGitCloneWorkspace(res, body);
          return;
        }
        if (
          body['kind'] !== 'scratch' ||
          'cwd' in body ||
          'persist' in body ||
          Object.keys(body).some((key) => key !== 'kind')
        ) {
          res.status(400).json({
            error:
              'Scratch workspace requests must be exactly { kind: "scratch" }',
            code: 'invalid_workspace_request',
          });
          return;
        }
        await createScratchWorkspace(res);
        return;
      }
      const requestedCwd = body['cwd'];
      const persist = body['persist'] ?? false;
      const hasDisplayName = Object.hasOwn(body, 'displayName');
      let displayName: string | undefined;
      if (hasDisplayName) {
        try {
          displayName = normalizeWorkspaceDisplayName(body['displayName']);
        } catch (err) {
          if (!(err instanceof WorkspaceDisplayNameValidationError)) throw err;
          res.status(400).json({
            error: err.message,
            code: 'invalid_display_name',
          });
          return;
        }
      }
      if (
        typeof requestedCwd !== 'string' ||
        requestedCwd.trim().length === 0
      ) {
        res.status(400).json({
          error: '`cwd` must be a non-empty string',
          code: 'invalid_path',
        });
        return;
      }
      let cwd: string = requestedCwd;
      if (typeof persist !== 'boolean') {
        res.status(400).json({
          error: '`persist` must be a boolean',
          code: 'invalid_persist_flag',
        });
        return;
      }
      if (persist && !workspaceRegistrationStore) {
        res.status(501).json({
          error: 'Persistent workspace registration is not available',
          code: 'persistence_not_available',
        });
        return;
      }
      if (!createWorkspaceRuntime && !persist) {
        res.status(501).json({
          error: 'Dynamic workspace registration is not available',
          code: 'not_implemented',
        });
        return;
      }

      // Bound the input before any filesystem work, matching the limit other
      // workspace routes enforce (memory-amplification guard). Must run
      // before the sandbox translation below — its existence probe is a
      // filesystem call.
      //
      // 日本語
      // ファイルシステム操作より前に入力の長さを制限する。他のワークスペースルートと同じ上限
      // （メモリ増幅攻撃への防御）。下のサンドボックス用パス変換はその存在確認がファイルシステム呼び出しなので、
      // それより前に実行しなければならない。
      if (cwd.length > MAX_WORKSPACE_PATH_LENGTH) {
        res.status(400).json({
          error: `\`cwd\` exceeds the ${MAX_WORKSPACE_PATH_LENGTH}-character limit`,
          code: 'invalid_path',
        });
        return;
      }

      // 【補足】ssh:// 形式ならリモートホスト上のワークスペースとして準備する（ssh-workspace-store.ts）。
      // 30 秒でタイムアウトし、得られたローカル側の作業パスで cwd を置き換えて以降の検証を続ける。
      if (cwd.startsWith('ssh://')) {
        if (sealed) {
          sendSealed(res);
          return;
        }
        operationStarted();
        try {
          const prepared = await prepareSshWorkspace(
            cwd,
            AbortSignal.timeout(30_000),
          );
          cwd = prepared.cwd;
        } catch (error) {
          res.status(400).json({
            error: error instanceof Error ? error.message : String(error),
            code: 'ssh_workspace_connection_failed',
          });
          return;
        } finally {
          operationFinished();
        }
      }

      // #7139: the shared helper maps a Windows-shaped cwd to its container
      // bind mount before the absolute-path check.
      // #7139: 共通ヘルパーが、絶対パスチェックの前に Windows 形式の cwd をコンテナのバインドマウント先へ変換する。
      const sandboxCwd = translateAndCheckAbsoluteWorkspacePath(cwd);
      if (sandboxCwd === null) {
        res.status(400).json({
          error: '`cwd` must be an absolute path',
          code: 'invalid_path',
        });
        return;
      }

      if (isReservedWorkspacePath(sandboxCwd)) {
        res.status(409).json({
          error: 'Workspace path is reserved for Conversations.',
          code: 'conversation_workspace_reserved',
        });
        return;
      }

      // Canonicalize with the OS-native syscall, the same call startup
      // registration uses (canonicalizeWorkspace -> realpathSync.native). The
      // POSIX JS realpath() can differ on case-insensitive filesystems
      // (APFS/NTFS), which would let the same physical directory register under
      // two distinct canonical strings and defeat the duplicate check.
      //
      // 日本語
      // OS ネイティブのシステムコールで正規化する。起動時の登録と同じ呼び出し
      // （canonicalizeWorkspace -> realpathSync.native）である。POSIX の JS 実装 realpath() は
      // 大文字小文字を区別しないファイルシステム（APFS/NTFS）で結果が異なることがあり、同じ物理ディレクトリが
      // 2 つの異なる正規化文字列で登録され、重複チェックをすり抜けてしまう。
      let canonical: string;
      try {
        canonical = realpathSync.native(resolve(sandboxCwd));
      } catch {
        res.status(400).json({
          error: 'Path does not exist or is not accessible',
          code: 'invalid_path',
        });
        return;
      }

      if (isReservedWorkspacePath(canonical)) {
        res.status(409).json({
          error: 'Workspace path is reserved for Conversations.',
          code: 'conversation_workspace_reserved',
        });
        return;
      }

      if (
        managedScratchRoot &&
        !isScratchRootCompatible(canonical, managedScratchRoot.canonicalRoot)
      ) {
        res.status(409).json({
          error: 'Workspace path conflicts with the managed scratch root',
          code: 'scratch_root_conflict',
        });
        return;
      }

      if (sealed) {
        sendSealed(res);
        return;
      }

      try {
        const s = await stat(canonical);
        if (!s.isDirectory()) {
          res.status(400).json({
            error: 'Path is not a directory',
            code: 'invalid_path',
          });
          return;
        }
      } catch {
        res.status(400).json({
          error: 'Path does not exist or is not accessible',
          code: 'invalid_path',
        });
        return;
      }

      // `stat` yields. Shutdown may seal management after the earlier fast
      // check, so re-check immediately before claiming the cwd operation.
      //
      // 日本語
      // `stat` は処理を譲る（await する）。先の早期チェックの後にシャットダウンが管理操作をシールしている
      // 可能性があるので、cwd の操作を確保する直前に再確認する。
      if (sealed) {
        sendSealed(res);
        return;
      }

      // The duplicate / in-flight / nesting checks and `inFlight.add` below run
      // synchronously (no `await` between them), so concurrent POSTs for the
      // same canonical cwd can't race past registration. Error messages stay
      // generic and never echo a resolved path (which could reveal symlink
      // targets or another workspace's location).
      //
      // 日本語
      // 以下の重複 / 実行中 / 入れ子チェックと `inFlight` への追加は同期的に（間に `await` を挟まずに）
      // 実行されるため、同じ正規化 cwd への並行 POST が登録をすり抜けて競合することはない。
      // エラーメッセージは汎用的なものに留め、解決後のパスは決して返さない（シンボリックリンクの
      // 実体や他ワークスペースの場所が漏れる可能性があるため）。
      const activeOperation = inFlight.get(canonical);
      if (activeOperation === 'removal') {
        res.status(409).json({
          error: 'Workspace removal is in progress',
          code: 'workspace_removal_in_progress',
        });
        return;
      }
      const existingRuntime =
        workspaceRegistry.getManagedByWorkspaceCwd(canonical);
      if (existingRuntime?.primary && persist) {
        res.status(400).json({
          error: 'Primary workspace cannot be persisted',
          code: 'invalid_persist_target',
        });
        return;
      }
      // 【補足】既にランタイムとして登録済み（非永続）のワークスペースを persist=true で再登録した場合は、
      // 新しいランタイムを作らず永続ストアへの記録だけ行う「昇格（promotion）」処理になる。
      // primary 自身は起動引数で決まるため永続化対象外（上で 400）。
      if (existingRuntime && persist && !existingRuntime.primary) {
        if (activeOperation) {
          res.status(409).json({
            error: 'Workspace registration is in progress',
            code: 'workspace_registration_in_progress',
          });
          return;
        }
        const nested =
          conflictsWithRegisteredWorkspace(canonical) ||
          conflictsWithActiveClone(canonical) ||
          [...inFlight].some(
            ([cwd, operation]) =>
              cwd !== canonical &&
              (operation === 'addition' || operation === 'promotion') &&
              (isWithinRoot(canonical, cwd) || isWithinRoot(cwd, canonical)),
          );
        if (nested) {
          res.status(409).json({
            error: 'Workspace path nests with an existing workspace',
            code: 'workspace_nested',
          });
          return;
        }
        inFlight.set(canonical, 'promotion');
        operationStarted();
        try {
          const snapshot = await workspaceRegistrationStore!.read();
          const persistedWorkspaces = snapshot.workspaces.filter(
            (stored) =>
              existingRuntime.registrationIds?.includes(
                workspaceRegistrationId(stored),
              ) === true ||
              (process.platform === 'win32'
                ? stored.toLowerCase() === canonical.toLowerCase()
                : stored === canonical),
          );
          // 【補足】ストア上限は maxRegisteredWorkspaces - 1。primary ワークスペースの 1 枠分を差し引いている（ストア側 add() の maxSecondaries と同じ計算）。
          const alreadyPersisted = persistedWorkspaces.length > 0;
          if (
            !alreadyPersisted &&
            snapshot.workspaces.length >= maxRegisteredWorkspaces - 1
          ) {
            res.status(409).json({
              error: 'Workspace registration limit reached',
              code: 'workspace_limit_reached',
            });
            return;
          }
          if (alreadyPersisted) {
            attachRegistrationIds(
              existingRuntime,
              persistedWorkspaces.map(workspaceRegistrationId),
            );
            const storedDisplayName = persistedWorkspaces
              .map(
                (stored) =>
                  snapshot.displayNames?.[workspaceRegistrationId(stored)],
              )
              .find((name) => name !== undefined);
            if (storedDisplayName === undefined) {
              delete existingRuntime.displayName;
            } else {
              existingRuntime.displayName = storedDisplayName;
            }
          } else {
            let added = false;
            try {
              const persistedDisplayName = hasDisplayName
                ? displayName
                : existingRuntime.displayName;
              added = await workspaceRegistrationStore!.add(
                canonical,
                persistedDisplayName,
                maxRegisteredWorkspaces,
              );
            } catch (err) {
              // 【補足】WorkspaceRegistrationStoreCommittedError は「書き込み自体は確定したが後処理で失敗した」
              // ことを表すため、エラーではなく追加成功として扱う。
              if (!(err instanceof WorkspaceRegistrationStoreCommittedError)) {
                throw err;
              }
              added = true;
              try {
                writeStderrLine(`qwen serve: ${err.message}`);
              } catch {
                // The registration is committed; diagnostics are best-effort.
                // 登録は確定（コミット）済み。診断ログの出力はベストエフォート（失敗しても無視）。
              }
            }
            if (added) {
              attachRegistrationIds(existingRuntime, [
                workspaceRegistrationId(canonical),
              ]);
            }
            if (added && hasDisplayName) {
              if (displayName === undefined) {
                delete existingRuntime.displayName;
              } else {
                existingRuntime.displayName = displayName;
              }
            } else if (!added) {
              await restorePersistedDisplayName(existingRuntime, canonical);
            }
          }
          workspaceRegistry.syncRuntimeMetadata(existingRuntime);
          res.status(200).json({
            id: existingRuntime.workspaceId,
            cwd: existingRuntime.workspaceCwd,
            ...(existingRuntime.displayName !== undefined
              ? { displayName: existingRuntime.displayName }
              : {}),
            primary: existingRuntime.primary,
            trusted: existingRuntime.trusted,
            persisted: true,
          });
        } catch (err) {
          writeStderrLine(
            `qwen serve: failed to persist existing workspace registration: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          if (sendStoreCapacityError(res, err)) return;
          res.status(500).json({
            error: 'Failed to persist workspace registration',
            code: 'workspace_registration_store_error',
          });
        } finally {
          inFlight.delete(canonical);
          operationFinished();
        }
        return;
      }
      if (existingRuntime || activeOperation) {
        res.status(409).json({
          error: 'Workspace already registered',
          code: 'workspace_exists',
        });
        return;
      }
      if (!createWorkspaceRuntime) {
        res.status(501).json({
          error: 'Dynamic workspace registration is not available',
          code: 'not_implemented',
        });
        return;
      }

      // Nesting guard checks registered workspaces AND in-flight registrations,
      // so two concurrent POSTs for parent/child paths (e.g. /project and
      // /project/sub) can't both pass while neither is in the registry yet.
      //
      // 日本語
      // 入れ子ガードは登録済みワークスペースと実行中の登録の両方を確認する。これにより、
      // 親子関係にあるパス（例: /project と /project/sub）への 2 つの並行 POST が、どちらもまだ
      // registry に入っていない間に両方とも通過してしまうことを防ぐ。
      const nested =
        conflictsWithRegisteredWorkspace(canonical) ||
        conflictsWithActiveClone(canonical) ||
        [...inFlight].some(
          ([cwd, operation]) =>
            cwd !== canonical &&
            operation === 'addition' &&
            (isWithinRoot(canonical, cwd) || isWithinRoot(cwd, canonical)),
        );
      if (nested) {
        res.status(409).json({
          error: 'Workspace path nests with an existing workspace',
          code: 'workspace_nested',
        });
        return;
      }

      if (projectedWorkspaceCount() >= maxRegisteredWorkspaces) {
        res.status(409).json({
          error: 'Workspace registration limit reached',
          code: 'workspace_limit_reached',
        });
        return;
      }

      inFlight.set(canonical, 'addition');
      operationStarted();
      let persistenceFailed = false;
      try {
        let runtime = await createWorkspaceRuntime(canonical, {
          provenance: 'existing',
        });
        if (!persist && displayName !== undefined) {
          runtime.displayName = displayName;
        }
        let persistedRecordAdded = false;
        try {
          if (persist) {
            try {
              try {
                persistedRecordAdded = await workspaceRegistrationStore!.add(
                  canonical,
                  displayName,
                  maxRegisteredWorkspaces,
                );
              } catch (err) {
                if (
                  !(err instanceof WorkspaceRegistrationStoreCommittedError)
                ) {
                  throw err;
                }
                persistedRecordAdded = true;
                try {
                  writeStderrLine(`qwen serve: ${err.message}`);
                } catch {
                  // The registration is committed; diagnostics are best-effort.
                  // 登録は確定（コミット）済み。診断ログの出力はベストエフォート（失敗しても無視）。
                }
              }
              if (persistedRecordAdded) {
                attachRegistrationIds(runtime, [
                  workspaceRegistrationId(canonical),
                ]);
                if (displayName !== undefined) {
                  runtime.displayName = displayName;
                }
              } else {
                await restorePersistedDisplayName(runtime, canonical);
              }
            } catch (err) {
              persistenceFailed = true;
              throw err;
            }
          }
          const publishRuntime = async () => {
            if (validateWorkspaceRuntimeForPublication) {
              runtime = await validateWorkspaceRuntimeForPublication(runtime);
            }
            workspaceRegistry.add(runtime);
            try {
              await runtimeRemoval?.runtimeAdded?.(runtime);
            } catch (err) {
              try {
                writeStderrLine(
                  `qwen serve: workspace runtime adapter notification failed after registry add: ${
                    err instanceof Error ? err.message : String(err)
                  }`,
                );
              } catch {
                // The runtime is registered; diagnostics are best-effort.
                // ランタイムは登録済み。診断ログの出力はベストエフォート（失敗しても無視）。
              }
            }
          };
          if (runWorkspaceTrustOperation) {
            await runWorkspaceTrustOperation(publishRuntime);
          } else {
            await publishRuntime();
          }
          // 【補足】新しいワークスペースの信頼状態をポリシーに合わせて再評価させる（run-qwen-serve.ts が app.locals に設定）。
          // `void` を付けて Promise を待たずに投げっぱなしにし、失敗は catch で握りつぶす。
          const requestTrustReconcile = (
            req.app.locals as {
              requestTrustReconcile?: () => Promise<void>;
            }
          ).requestTrustReconcile;
          if (requestTrustReconcile) {
            void requestTrustReconcile().catch(() => {
              // The policy monitor reports reconciliation failures separately.
              // 再調整（reconcile）の失敗はポリシーモニターが別途報告する。
            });
          }
        } catch (err) {
          // 【補足】公開に失敗したら、追加した永続レコードを取り消し（ロールバック）、ランタイムを破棄してから再スローする。
          if (persistedRecordAdded) {
            try {
              await workspaceRegistrationStore!.removeById(
                workspaceRegistrationId(canonical),
              );
            } catch (rollbackErr) {
              writeStderrLine(
                `qwen serve: failed to roll back workspace persistence after runtime registration failure: ${
                  rollbackErr instanceof Error
                    ? rollbackErr.message
                    : String(rollbackErr)
                }`,
              );
            }
          }
          if (runtimeRemoval) {
            await runtimeRemoval
              .disposeRuntime(runtime, 'workspace_removed')
              .catch(() => {
                try {
                  runtime.bridge.killAllSync();
                } catch {
                  // Preserve the original registration failure.
                  // 元の登録失敗を優先して残す（ここでの例外は握りつぶす）。
                }
              });
          } else {
            await runtime.bridge.shutdown().catch(() => undefined);
          }
          throw err;
        }
        res.status(201).json({
          id: runtime.workspaceId,
          cwd: runtime.workspaceCwd,
          ...(runtime.displayName !== undefined
            ? { displayName: runtime.displayName }
            : {}),
          primary: runtime.primary,
          trusted: runtime.trusted,
          ...(persist ? { persisted: true } : {}),
        });
      } catch (err) {
        // Log the full error server-side but return a generic message so the
        // response can't leak internal filesystem paths / implementation detail.
        //
        // 日本語
        // 完全なエラーはサーバー側でログに残すが、応答は汎用メッセージにして、内部のファイルシステムパスや
        // 実装の詳細が漏れないようにする。
        writeStderrLine(
          `qwen serve: POST /workspaces failed for ${canonical}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        if (err instanceof WorkspaceMemoryPathCollisionError) {
          res.status(409).json({
            error: err.message,
            code: 'workspace_memory_path_collision',
          });
        } else if (persistenceFailed) {
          if (sendStoreCapacityError(res, err)) return;
          res.status(500).json({
            error: 'Failed to persist workspace registration',
            code: 'workspace_registration_store_error',
          });
        } else {
          res.status(500).json({
            error: 'Failed to register workspace',
            code: 'runtime_creation_failed',
          });
        }
      } finally {
        inFlight.delete(canonical);
        operationFinished();
      }
    },
  );

  // 【補足】ワークスペースの稼働状況（セッション数・実行中プロンプト・起動中セッション・ACP 接続・メモリタスク・
  // チャネルワーカー・音声セッションなど）を集計する（workspace-activity.ts）。削除可否（busy 判定）に使う。
  const workspaceActivity = (
    runtime: WorkspaceRuntime,
  ): WorkspaceRemovalActivity =>
    readWorkspaceActivity(
      runtime,
      runtimeRemoval?.getActivity(runtime),
      getAcpHandle?.()?.getWorkspaceActivity(runtime.workspaceId),
    );
  const isBusy = (activity: WorkspaceRemovalActivity): boolean =>
    Object.values(activity).some((count) => count > 0);
  // 【補足】URL の :workspace（ID または絶対パス）から管理下のランタイムを解決する。内部ランタイムは対象外。
  // 失敗時は 400 workspace_mismatch を送信して undefined を返す。
  const resolveManagedRuntime = (
    req: Request,
    res: Response,
  ): WorkspaceRuntime | undefined => {
    const selector = String(req.params['workspace'] ?? '');
    const byId = workspaceRegistry.getManagedByWorkspaceId(selector);
    if (byId && !isInternalWorkspaceRuntime(byId)) return byId;
    if (!isPortableAbsolutePath(selector)) {
      res.status(400).json({
        error: '`workspace` must decode to a workspace id or absolute path',
        code: 'workspace_mismatch',
      });
      return undefined;
    }
    const runtime = resolveManagedWorkspaceRuntimeByPathSelector(
      workspaceRegistry,
      selector,
    );
    if (runtime) return runtime;
    res.status(400).json({
      error:
        'Workspace mismatch: the requested workspace is not registered with this daemon.',
      code: 'workspace_mismatch',
    });
    return undefined;
  };

  // 【補足】PATCH /workspaces/:workspace: 更新できるのは displayName のみ（null で表示名を削除）。
  // 永続登録されていればストアにも保存し、registry のメタデータを同期する。
  app.patch(
    '/workspaces/:workspace',
    mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const body = safeBody(req);
      const unsupportedField = Object.keys(body).find(
        (field) => field !== 'displayName',
      );
      if (unsupportedField) {
        res.status(400).json({
          error: `\`${unsupportedField}\` is not an updatable workspace field`,
          code: 'unsupported_field',
        });
        return;
      }
      if (!Object.hasOwn(body, 'displayName')) {
        res.status(400).json({
          error: 'No updatable fields provided',
          code: 'empty_patch',
        });
        return;
      }
      let displayName: string | undefined;
      try {
        displayName =
          body['displayName'] === null
            ? undefined
            : normalizeWorkspaceDisplayName(body['displayName']);
      } catch (err) {
        if (!(err instanceof WorkspaceDisplayNameValidationError)) throw err;
        res.status(400).json({
          error: err.message,
          code: 'invalid_display_name',
        });
        return;
      }
      if (sealed) {
        sendSealed(res);
        return;
      }
      const runtime = resolveManagedRuntime(req, res);
      if (!runtime) return;
      if (inFlight.has(runtime.workspaceCwd)) {
        res.status(409).json({
          error: 'Workspace registration is in progress',
          code: 'workspace_registration_in_progress',
        });
        return;
      }

      inFlight.set(runtime.workspaceCwd, 'update');
      operationStarted();
      try {
        if (
          workspaceRegistrationStore &&
          runtime.registrationIds !== undefined &&
          runtime.registrationIds.length > 0
        ) {
          try {
            await workspaceRegistrationStore.setDisplayNameByIds(
              runtime.registrationIds,
              displayName,
            );
          } catch (err) {
            if (!(err instanceof WorkspaceRegistrationStoreCommittedError)) {
              throw err;
            }
            try {
              writeStderrLine(`qwen serve: ${err.message}`);
            } catch {
              // The update is committed; diagnostics are best-effort.
              // 更新は確定（コミット）済み。診断ログの出力はベストエフォート（失敗しても無視）。
            }
          }
        }
        if (displayName === undefined) {
          delete runtime.displayName;
        } else {
          runtime.displayName = displayName;
        }
        workspaceRegistry.syncRuntimeMetadata(runtime);
        res.status(200).json({
          id: runtime.workspaceId,
          cwd: runtime.workspaceCwd,
          ...(runtime.displayName !== undefined
            ? { displayName: runtime.displayName }
            : {}),
          primary: runtime.primary,
          trusted: runtime.trusted,
          ...(runtimeRemoval ? { removable: runtime.removable === true } : {}),
        });
      } catch (err) {
        writeStderrLine(
          `qwen serve: failed to persist workspace display name: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        res.status(500).json({
          error: 'Failed to persist workspace display name',
          code: 'workspace_registration_store_error',
        });
      } finally {
        inFlight.delete(runtime.workspaceCwd);
        operationFinished();
      }
    },
  );

  // 【補足】DELETE /workspaces/:workspace: 動的追加されたワークスペースのランタイムを削除する。
  // primary と起動時ワークスペース（removable !== true）は削除不可。force=true なら稼働中でも削除する。
  // 2 フェーズで処理する:
  //  1. ドレイン（新規受付停止）を registry → coordinator → runtimeRemoval → ACP の順に開始し、
  //     再度 busy を確認。失敗時は rollbackDrain() で逆順に取り消す。
  //  2. 永続ストアから登録を削除した時点を「コミット点」とし、以降は convergeCommittedRemoval() で
  //     破棄処理をベストエフォートで最後までやり切る（アクティブには戻さない）。
  app.delete(
    '/workspaces/:workspace',
    mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const body = safeBody(req);
      const force = body['force'];
      if (force !== undefined && typeof force !== 'boolean') {
        res.status(400).json({
          error: '`force` must be a boolean when provided',
          code: 'invalid_force_flag',
        });
        return;
      }
      if (sealed) {
        sendSealed(res);
        return;
      }
      const runtime = resolveManagedRuntime(req, res);
      if (!runtime) return;
      if (runtime.primary) {
        res.status(409).json({
          error: 'The primary workspace cannot be removed at runtime',
          code: 'primary_workspace_removal_forbidden',
        });
        return;
      }
      if (runtime.removable !== true) {
        res.status(409).json({
          error: 'Startup workspaces cannot be removed at runtime',
          code: 'static_workspace_removal_forbidden',
        });
        return;
      }
      if (!runtimeRemoval) {
        res.status(501).json({
          error: 'Workspace runtime removal is not available',
          code: 'workspace_runtime_removal_unsupported',
        });
        return;
      }

      const operation = inFlight.get(runtime.workspaceCwd);
      if (operation) {
        res.status(409).json({
          error:
            operation === 'removal'
              ? 'Workspace removal is in progress'
              : 'Workspace registration is in progress',
          code:
            operation === 'removal'
              ? 'workspace_removal_in_progress'
              : 'workspace_registration_in_progress',
        });
        return;
      }

      const initialActivity = workspaceActivity(runtime);
      if (force !== true && isBusy(initialActivity)) {
        res.status(409).json({
          error: 'Workspace has active runtime resources',
          code: 'workspace_busy',
          activity: initialActivity,
        });
        return;
      }

      inFlight.set(runtime.workspaceCwd, 'removal');
      operationStarted();
      let registryDraining = false;
      let controllerDraining = false;
      let acpDraining = false;
      let removalCommitted = false;
      let runtimeCoordinatorDraining = false;
      const runtimeCoordinator =
        getWorkspaceRuntimeCoordinatorIfSupported(runtime);
      // 【補足】コミット前に失敗したとき、開始済みのドレインを逆順に取り消して元のアクティブ状態に戻す。
      const rollbackDrain = (): void => {
        if (removalCommitted) return;
        if (acpDraining) {
          try {
            getAcpHandle?.()?.cancelWorkspaceDrain(runtime.workspaceId);
          } catch {
            // Continue rolling back the remaining gates.
            // 残りのゲートのロールバックを続ける。
          }
          acpDraining = false;
        }
        if (controllerDraining) {
          try {
            runtimeRemoval.cancelDrain(runtime);
          } catch {
            // Continue rolling back the remaining gates.
            // 残りのゲートのロールバックを続ける。
          }
          controllerDraining = false;
        }
        if (runtimeCoordinatorDraining) {
          try {
            runtimeCoordinator?.cancelDrain();
          } catch {
            // Continue rolling back the remaining gates.
            // 残りのゲートのロールバックを続ける。
          }
          runtimeCoordinatorDraining = false;
        }
        if (registryDraining) {
          try {
            workspaceRegistry.cancelDrain(runtime);
          } catch {
            // Every rollback gate has now been attempted.
            // これで全ロールバックゲートを試行した。
          }
          registryDraining = false;
        }
        const requestTrustReconcile = (
          req.app.locals as {
            requestTrustReconcile?: () => Promise<void>;
          }
        ).requestTrustReconcile;
        if (requestTrustReconcile) {
          void requestTrustReconcile().catch(() => {
            // The policy monitor reports reconciliation failures separately.
            // 再調整（reconcile）の失敗はポリシーモニターが別途報告する。
          });
        }
      };
      const logCleanupFailure = (message: string): void => {
        try {
          writeStderrLine(message);
        } catch {
          // Cleanup must continue after the persistence commit point.
          // 永続化のコミット後はクリーンアップを継続しなければならない（ログ失敗で止めない）。
        }
      };
      // 【補足】コミット後の後片付け: ACP 側の削除確定 → ランタイム破棄（失敗時は子プロセスを強制 kill）→
      // ACP マウント破棄 → ドレイン完了 → onWorkspaceRemoved 通知。各ステップの失敗はログのみで続行する。
      const convergeCommittedRemoval = async (): Promise<void> => {
        try {
          getAcpHandle?.()?.commitWorkspaceRemoval(runtime.workspaceId);
        } catch (err) {
          logCleanupFailure(
            `qwen serve: failed to commit workspace ACP removal: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
        await runtimeRemoval
          .disposeRuntime(runtime, 'workspace_removed')
          .catch((err) => {
            logCleanupFailure(
              `qwen serve: workspace runtime cleanup failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
            try {
              runtime.bridge.killAllSync();
            } catch {
              // Logical removal must still converge after persistence commits.
              // 永続化がコミットされた後は、論理的な削除を必ず完了（収束）させなければならない。
            }
          });
        try {
          getAcpHandle?.()?.disposeWorkspace(runtime.workspaceId);
        } catch (err) {
          logCleanupFailure(
            `qwen serve: failed to dispose workspace ACP mount: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
        try {
          runtimeRemoval.completeDrain(runtime);
        } catch (err) {
          logCleanupFailure(
            `qwen serve: failed to complete workspace admission drain: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
        try {
          workspaceRegistry.completeDrain(runtime);
          deps.onWorkspaceRemoved?.(runtime.workspaceCwd);
        } catch (err) {
          logCleanupFailure(
            `qwen serve: failed to complete workspace registry drain: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
        registryDraining = false;
        controllerDraining = false;
        acpDraining = false;
        runtimeCoordinatorDraining = false;
      };

      try {
        registryDraining = workspaceRegistry.beginDrain(runtime);
        if (!registryDraining) {
          res.status(409).json({
            error: 'Workspace removal is in progress',
            code: 'workspace_removal_in_progress',
          });
          return;
        }
        runtimeCoordinator?.beginDrain();
        runtimeCoordinatorDraining = runtimeCoordinator !== undefined;
        runtimeRemoval.beginDrain(runtime);
        controllerDraining = true;
        getAcpHandle?.()?.beginWorkspaceDrain(runtime.workspaceId);
        acpDraining = true;

        const activity = workspaceActivity(runtime);
        if (force !== true && isBusy(activity)) {
          rollbackDrain();
          res.status(409).json({
            error: 'Workspace has active runtime resources',
            code: 'workspace_busy',
            activity,
          });
          return;
        }

        let persistedRegistrationRemoved = false;
        if (workspaceRegistrationStore) {
          try {
            const registrationIds = new Set([
              ...(runtime.registrationIds ?? []),
              workspaceRegistrationId(runtime.workspaceCwd),
            ]);
            try {
              persistedRegistrationRemoved =
                (await workspaceRegistrationStore.removeByIds([
                  ...registrationIds,
                ])) > 0;
            } catch (err) {
              if (!(err instanceof WorkspaceRegistrationStoreCommittedError)) {
                throw err;
              }
              persistedRegistrationRemoved = true;
              try {
                writeStderrLine(`qwen serve: ${err.message}`);
              } catch {
                // Persistence committed; diagnostics are best-effort.
                // 永続化は確定済み。診断ログの出力はベストエフォート（失敗しても無視）。
              }
            }
          } catch (err) {
            rollbackDrain();
            writeStderrLine(
              `qwen serve: failed to remove workspace persistence: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
            res.status(500).json({
              error: 'Failed to persist workspace removal',
              code: 'workspace_persist_failed',
            });
            return;
          }
        }

        // Persistence is the commit point. Every cleanup step after it is
        // best-effort and logical removal must never roll back to active.
        //
        // 日本語
        // 永続化がコミット点である。これ以降のクリーンアップはすべてベストエフォートであり、
        // 論理的な削除をアクティブ状態へロールバックしてはならない。
        removalCommitted = true;
        try {
          workspaceRegistry.commitDrain(runtime);
        } catch (err) {
          logCleanupFailure(
            `qwen serve: failed to commit workspace registry drain: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
        await convergeCommittedRemoval();

        res.status(200).json({
          removed: true,
          workspaceId: runtime.workspaceId,
          workspaceCwd: runtime.workspaceCwd,
          forced: force === true,
          persistedRegistrationRemoved,
          activity,
        });
      } catch (err) {
        rollbackDrain();
        writeStderrLine(
          `qwen serve: DELETE /workspaces/:workspace failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        if (!res.headersSent) {
          res.status(500).json({
            error: 'Failed to remove workspace runtime',
            code: 'workspace_runtime_removal_failed',
          });
        }
      } finally {
        inFlight.delete(runtime.workspaceCwd);
        operationFinished();
      }
    },
  );

  // 【補足】管理下（内部ランタイムを除く）の全ワークスペース cwd の集合。並び順 API の検証に使う。
  const managedWorkspaceCwdSet = (): Set<string> =>
    new Set(
      workspaceRegistry
        .listManaged()
        .filter((runtime) => !isInternalWorkspaceRuntime(runtime))
        .map((runtime) => runtime.workspaceCwd),
    );

  // 【補足】GET/POST /workspace-order: UI 上のワークスペースの並び順を永続ストアで読み書きする。
  // GET は現在登録されている cwd のみに絞って返し、POST は未登録の cwd を含むと 400。
  app.get('/workspace-order', async (_req, res) => {
    if (!workspaceRegistrationStore) {
      res.status(501).json({
        error: 'Persistent workspace storage is not available',
        code: 'persistence_not_available',
      });
      return;
    }
    try {
      const snapshot = await workspaceRegistrationStore.read();
      const known = managedWorkspaceCwdSet();
      res.json({
        cwds: (snapshot.workspaceOrder ?? []).filter((cwd) => known.has(cwd)),
      });
    } catch (err) {
      writeStderrLine(
        `qwen serve: failed to read workspace order: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      res.status(500).json({
        error: 'Failed to read workspace order',
        code: 'workspace_registration_store_error',
      });
    }
  });

  app.post('/workspace-order', mutate({ strict: true }), async (req, res) => {
    if (sealed) {
      sendSealed(res);
      return;
    }
    if (!workspaceRegistrationStore) {
      res.status(501).json({
        error: 'Persistent workspace storage is not available',
        code: 'persistence_not_available',
      });
      return;
    }
    let cwds: string[];
    try {
      cwds = normalizeWorkspaceOrder(safeBody(req)['cwds']);
    } catch (err) {
      if (!(err instanceof WorkspaceOrderValidationError)) throw err;
      res
        .status(400)
        .json({ error: err.message, code: 'invalid_workspace_order' });
      return;
    }
    const known = managedWorkspaceCwdSet();
    if (cwds.some((cwd) => !known.has(cwd))) {
      res.status(400).json({
        error: 'Workspace order contains an unregistered workspace',
        code: 'workspace_mismatch',
      });
      return;
    }
    operationStarted();
    try {
      try {
        await workspaceRegistrationStore.setWorkspaceOrder(cwds);
      } catch (err) {
        if (!(err instanceof WorkspaceRegistrationStoreCommittedError))
          throw err;
        try {
          writeStderrLine(`qwen serve: ${err.message}`);
        } catch {
          // The order is committed; diagnostics are best-effort.
          // 並び順は確定済み。診断ログの出力はベストエフォート（失敗しても無視）。
        }
      }
      res.json({ cwds });
    } catch (err) {
      if (!sendStoreCapacityError(res, err)) {
        writeStderrLine(
          `qwen serve: failed to persist workspace order: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        res.status(500).json({
          error: 'Failed to persist workspace order',
          code: 'workspace_registration_store_error',
        });
      }
    } finally {
      operationFinished();
    }
  });

  // 【補足】登録 ID に対応するランタイムが現在アクティブか（cwd 由来の ID か紐付け済み ID で一致）。
  const registrationIsActive = (registrationId: string): boolean =>
    workspaceRegistry.listManaged().some((runtime) => {
      if (workspaceRegistrationId(runtime.workspaceCwd) === registrationId) {
        return true;
      }
      return runtime.registrationIds?.includes(registrationId) === true;
    });

  // 【補足】GET /workspace-registrations: 永続ストアに保存された登録一覧を返す（再起動後に復元される対象）。
  // 予約パスに該当する記録は active: false として扱う。
  app.get('/workspace-registrations', async (_req, res) => {
    if (!workspaceRegistrationStore) {
      res.status(501).json({
        error: 'Persistent workspace registration is not available',
        code: 'persistence_not_available',
      });
      return;
    }
    try {
      const snapshot = await workspaceRegistrationStore.read();
      res.json({
        schemaVersion: snapshot.schemaVersion,
        primaryWorkspace: snapshot.primaryWorkspace,
        entries: snapshot.workspaces.map((cwd) => {
          const registrationId = workspaceRegistrationId(cwd);
          const reserved = isReservedWorkspacePath(cwd);
          const runtime = reserved
            ? undefined
            : workspaceRegistry.getByWorkspaceCwd(cwd);
          return {
            id: registrationId,
            cwd,
            ...(snapshot.displayNames?.[registrationId] !== undefined
              ? { displayName: snapshot.displayNames[registrationId] }
              : {}),
            active:
              !reserved &&
              (runtime !== undefined || registrationIsActive(registrationId)),
            persisted: true,
          };
        }),
      });
    } catch (err) {
      writeStderrLine(
        `qwen serve: failed to read workspace registrations: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      res.status(500).json({
        error: 'Failed to read workspace registrations',
        code: 'workspace_registration_store_error',
      });
    }
  });

  // 【補足】DELETE /workspace-registrations/:id: 永続登録を「忘れる（forget）」。実行中のランタイムは
  // 停止しないので、アクティブかつ削除可能なら restartRequired: true を返し、完全に外すには再起動が必要と伝える。
  // 対象 cwd を inFlight に 'forget' として登録し、同じ cwd の他の管理操作と競合しないようにする。
  app.delete(
    '/workspace-registrations/:id',
    mutate({ strict: true }),
    async (req, res) => {
      if (!workspaceRegistrationStore) {
        res.status(501).json({
          error: 'Persistent workspace registration is not available',
          code: 'persistence_not_available',
        });
        return;
      }
      if (sealed) {
        sendSealed(res);
        return;
      }
      operationStarted();
      let operationCwd: string | undefined;
      let ownsInFlight = false;
      try {
        const registrationId = String(req.params['id']);
        let runtime = workspaceRegistry
          .listManaged()
          .find(
            (candidate) =>
              workspaceRegistrationId(candidate.workspaceCwd) ===
                registrationId ||
              candidate.registrationIds?.includes(registrationId) === true,
          );
        if (runtime && isInternalWorkspaceRuntime(runtime)) {
          runtime = undefined;
        }
        operationCwd = runtime?.workspaceCwd;
        let reservedRegistration = false;
        if (!operationCwd) {
          let storedCwd: string | undefined;
          try {
            const snapshot = await workspaceRegistrationStore.read();
            storedCwd = snapshot.workspaces.find(
              (workspace) =>
                workspaceRegistrationId(workspace) === registrationId,
            );
          } catch (err) {
            writeStderrLine(
              `qwen serve: failed to read workspace registration before forget: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
            res.status(500).json({
              error: 'Failed to read workspace registration',
              code: 'workspace_registration_store_error',
            });
            return;
          }
          if (storedCwd) {
            reservedRegistration = isReservedWorkspacePath(storedCwd);
            try {
              operationCwd = realpathSync.native(resolve(storedCwd));
            } catch {
              operationCwd = resolve(storedCwd);
            }
          }
        }
        const operation = operationCwd ? inFlight.get(operationCwd) : undefined;
        if (operation) {
          res.status(409).json({
            error:
              operation === 'removal'
                ? 'Workspace removal is in progress'
                : 'Workspace registration is in progress',
            code:
              operation === 'removal'
                ? 'workspace_removal_in_progress'
                : 'workspace_registration_in_progress',
          });
          return;
        }
        if (operationCwd) {
          inFlight.set(operationCwd, 'forget');
          ownsInFlight = true;
        }
        runtime =
          (!reservedRegistration && operationCwd
            ? workspaceRegistry.getManagedByWorkspaceCwd(operationCwd)
            : undefined) ?? runtime;
        if (runtime && isInternalWorkspaceRuntime(runtime)) {
          runtime = undefined;
        }
        const active =
          !reservedRegistration && registrationIsActive(registrationId);
        let removed: boolean;
        try {
          removed = await workspaceRegistrationStore.removeById(registrationId);
        } catch (err) {
          if (!(err instanceof WorkspaceRegistrationStoreCommittedError)) {
            throw err;
          }
          removed = true;
          try {
            writeStderrLine(`qwen serve: ${err.message}`);
          } catch {
            // The forget committed; diagnostics are best-effort.
            // forget（登録の忘却）は確定済み。診断ログの出力はベストエフォート（失敗しても無視）。
          }
        }
        if (!removed) {
          res.status(404).json({
            error: 'Workspace registration not found',
            code: 'workspace_registration_not_found',
          });
          return;
        }
        if (runtime?.registrationIds) {
          runtime.registrationIds = runtime.registrationIds.filter(
            (id) => id !== registrationId,
          );
          workspaceRegistry.syncRuntimeMetadata(runtime);
        }
        res.json({
          removed: true,
          active,
          restartRequired: active && runtime?.removable === true,
        });
      } catch (err) {
        writeStderrLine(
          `qwen serve: failed to forget workspace registration: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        res.status(500).json({
          error: 'Failed to forget workspace registration',
          code: 'workspace_registration_store_error',
        });
      } finally {
        if (ownsInFlight && operationCwd) inFlight.delete(operationCwd);
        operationFinished();
      }
    },
  );

  // 【補足】WorkspaceManagementHandle を返す。sealAndWait() は sealed を立てて新規操作を拒否し、
  // clone ジョブのシールを待ったうえで、実行中の管理操作が 0 になるまで Promise で待機する
  // （operationFinished() が idleWaiters を resolve する）。
  return {
    publishOwnedRuntime,
    quarantineOwnedRuntime,
    async sealAndWait() {
      sealed = true;
      await workspaceGitCloner?.sealAndWait();
      if (activeOperations === 0) return;
      await new Promise<void>((resolveIdle) => idleWaiters.add(resolveIdle));
    },
  };
}
