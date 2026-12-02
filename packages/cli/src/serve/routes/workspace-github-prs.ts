/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, RequestHandler } from 'express';
import {
  GITHUB_PR_ERROR_MESSAGE_MAX,
  fetchGitHubPullRequests,
  fetchGitHubPullRequestFiles,
  createGitHubPullRequest,
  getDefaultBranch,
  type FetchGitHubPullRequestsResult,
  type FetchGitHubPullRequestFilesResult,
} from '@qwen-code/qwen-code-core';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { SendBridgeError } from '../server/error-response.js';
import { safeBody } from '../server/request-helpers.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveSessionManagedGitCwdForRoute,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import { applyReadHeaders } from './workspace-file-read.js';

// 【補足】このファイルの役割: `qwen serve` デーモンの GitHub Pull Request 関連ルートを登録する。
// - `GET  /workspaces/:workspace/github/prs`                PR 一覧（CI 状態のロールアップ付き、TTL キャッシュあり）
// - `GET  /workspaces/:workspace/github/prs/:number/files`  PR の変更ファイル一覧（同時リクエストを合流）
// - `POST /workspaces/:workspace/github/prs/create`         PR 作成（mutate({ strict: true }) で認可）
// - `GET  /workspaces/:workspace/github/default-branch`     既定ブランチ名（取得できなければ 'origin/main'）
// 実処理はデーモンのホストにある GitHub CLI（`gh`）を子プロセスで起動する
// packages/core/src/utils/github-prs.ts（fetchGitHubPullRequests など）。
// gh のエラー文にはホストの絶対パスが含まれうるので、伏せ字にしてからクライアントへ返す。
// 呼び出し元: packages/cli/src/serve/server.ts の registerWorkspaceQualifiedGitHubPrsRoutes(...)。

// 【補足】PR 一覧キャッシュの既定 TTL（60 秒）。`60_000` の `_` は数値区切り文字で、Java と同じく可読性のためのもの。
const DEFAULT_CACHE_TTL_MS = 60_000;
const debugLogger = createDebugLogger('GITHUB_PRS');

// 【補足】メッセージ中のワークスペースパス（完全一致）を `<workspace>` に置換する。
function sanitizeMessage(message: string, workspaceCwd: string): string {
  return message.split(workspaceCwd).join('<workspace>');
}

// The resolved fallback binary can contain spaces (`/Users/John Smith/...`),
// which a whitespace-bounded token sweep cannot own; redacting the exact value
// the producer reported removes it whole.
//
// 日本語
// 解決されたフォールバックのバイナリパスは空白を含みうる（`/Users/John Smith/...`）ので、空白区切りの
// トークン一掃では担当できない。生成側が報告した正確な値を伏せ字にすれば、丸ごと取り除ける。
function redactKnownValue(message: string, value: string | undefined): string {
  return value === undefined || value === ''
    ? message
    : message.split(value).join('<path>');
}

// The resolved gh binary can be an absolute install path (a launchd-shaped
// daemon's PATH does not carry the package-manager bin dir), and Node's spawn
// errors embed it — as can gh's own stderr. Sweep ANY surviving absolute-path
// token, whatever sentence wraps it, AFTER the two known-path replacements so
// they still label their payloads, and BEFORE the caller truncates: the
// display cap must never cut a path before it is redacted.
//
// The negative lookbehind is what keeps the sweep honest about token starts:
// a path glued after `=`, `,`, `[` or a backtick is still a path (`open=/Users/…`
// from gh's own stderr, `` `/Users/…` `` from Node), while `:` and `/` stay
// excluded so `https://…` and a mid-path slash are never re-matched, and `>`
// stays excluded so the `<workspace>/sub` label survives.
//
// 日本語
// 解決された gh のバイナリはインストール先の絶対パスでありうる（launchd 形式のデーモンの PATH には
// パッケージマネージャの bin ディレクトリが含まれない）し、Node の spawn エラーはそれを埋め込む —
// gh 自身の stderr も同様。どんな文に包まれていても、生き残った絶対パスのトークンをすべて一掃する。
// これは既知の 2 つのパス置換の「後」（それらが自分のペイロードにラベルを付けられるように）、かつ
// 呼び出し元が切り詰める「前」に行う: 表示上限が、伏せ字にする前のパスを途中で切ってはならない。
//
// 否定後読み（negative lookbehind）がトークンの開始判定を正確に保つ: `=`、`,`、`[`、バッククォートの後に
// くっついたパスもパスである（gh 自身の stderr の `open=/Users/…`、Node の `` `/Users/…` ``）。一方 `:` と `/` は
// 除外したままにして `https://…` やパス途中のスラッシュに再度一致しないようにし、`>` も除外したままにして
// `<workspace>/sub` のラベルが残るようにする。
function sweepAbsolutePaths(message: string): string {
  return message.replace(
    /(?<![\w~.:/\\<>-])(?:\/|[A-Za-z]:[\\/]|\\\\)[^\s'"<>]*/g,
    '<path>',
  );
}

// 【補足】ルート登録本体。キャッシュはこの関数のクロージャ内に閉じ込められ、server.ts から 1 回だけ
// 呼ばれるので、デーモンプロセスにつき 1 つのキャッシュになる。
export function registerWorkspaceQualifiedGitHubPrsRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    sendBridgeError: SendBridgeError;
    mutate: (opts?: { strict?: boolean }) => RequestHandler;
    /** Coalescing/refresh window for the cached PR list. Defaults to 60s. （キャッシュした PR 一覧の合流・更新ウィンドウ。既定は 60 秒） */
    cacheTtlMs?: number;
  },
): void {
  const ttlMs = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;

  // Closure-scoped, per-workspace PR cache (one daemon per process). `gh pr
  // list` with CI rollup is the slow part (multi-second GitHub round-trips),
  // and the panel is glanceable, so a short TTL turns repeat opens instant.
  // A pending load is reused regardless of age, so concurrent opens share one
  // `gh` spawn even when it outlives the TTL; the window starts once the load
  // settles. Only `ok` results are cached — `cli_unavailable` / `failed` /
  // `not_a_repo` clear the entry so the next open retries (gh may since have
  // been installed or authed, or the workspace may have become a repo).
  //
  // 日本語
  // クロージャスコープで、ワークスペースごとの PR キャッシュ（1 プロセスに 1 デーモン）。CI ロールアップ付きの
  // `gh pr list` が遅い部分（GitHub との往復で数秒）で、パネルはちらっと見るものなので、短い TTL で
  // 繰り返し開いたときに即座に表示できる。読み込み中のものは経過時間に関係なく再利用するので、
  // TTL より長くかかっても同時に開いた要求は 1 つの `gh` 起動を共有する。TTL の窓は読み込みが
  // 完了してから始まる。キャッシュするのは `ok` の結果だけ — `cli_unavailable` / `failed` /
  // `not_a_repo` はエントリを消して次回に再試行させる（その間に gh がインストール・認証されたり、
  // ワークスペースがリポジトリになったりしているかもしれないため）。
  // 【補足】settledAt が null = 読み込み中。キャッシュには結果ではなく Promise を入れるので、
  // 読み込み中の同時リクエストも同じ Promise を await できる（single-flight パターン）。
  interface PrsCacheEntry {
    promise: Promise<FetchGitHubPullRequestsResult>;
    settledAt: number | null;
  }
  const cache = new Map<string, PrsCacheEntry>();

  // 【補足】キャッシュが新鮮（読み込み中 or TTL 内）ならそれを返し、そうでなければ gh を起動する。
  // `.then` 内の `cache.get(workspaceCwd) !== entry` チェックは、その後に別エントリへ差し替わっていた
  // 場合に古い結果で上書き・削除しないためのもの。
  const getPullRequests = (
    workspaceCwd: string,
    env?: Readonly<Record<string, string | undefined>>,
  ): Promise<FetchGitHubPullRequestsResult> => {
    const now = Date.now();
    const existing = cache.get(workspaceCwd);
    const fresh =
      existing !== undefined &&
      (existing.settledAt === null || now - existing.settledAt < ttlMs);
    if (!fresh) {
      const entry: PrsCacheEntry = {
        promise: fetchGitHubPullRequests(workspaceCwd, env),
        settledAt: null,
      };
      cache.set(workspaceCwd, entry);
      entry.promise.then(
        (result) => {
          if (cache.get(workspaceCwd) !== entry) return;
          if (result.kind === 'ok') entry.settledAt = Date.now();
          else cache.delete(workspaceCwd);
        },
        () => {
          if (cache.get(workspaceCwd) === entry) cache.delete(workspaceCwd);
        },
      );
    }
    return cache.get(workspaceCwd)!.promise;
  };

  // In-flight coalescing for the files route: concurrent requests for the same
  // cwd+number+repo share one `gh` spawn, mirroring the PR-list cache's
  // pending-load reuse. Entries clear once settled so a later open re-reads
  // fresh data rather than a stale snapshot.
  //
  // 日本語
  // ファイル一覧ルートの実行中リクエストの合流: 同じ cwd + 番号 + repo への同時リクエストは
  // 1 つの `gh` 起動を共有する（PR 一覧キャッシュの読み込み中再利用と同じ考え方）。エントリは完了時に
  // 消すので、後で開いたときは古いスナップショットではなく新しいデータを読む。
  // 【補足】キーの区切りに `\u0000`（NUL 文字）を使い、値に含まれうる文字との衝突を避けている。
  const prFilesInFlight = new Map<
    string,
    Promise<FetchGitHubPullRequestFilesResult>
  >();
  const getPrFiles = (
    cwd: string,
    number: number,
    env?: Readonly<Record<string, string | undefined>>,
    repo?: string,
  ): Promise<FetchGitHubPullRequestFilesResult> => {
    const key = `${cwd}\u0000${number}\u0000${repo ?? ''}`;
    const existing = prFilesInFlight.get(key);
    if (existing) return existing;
    const promise = fetchGitHubPullRequestFiles(cwd, number, env, repo);
    prFilesInFlight.set(key, promise);
    const settle = () => {
      if (prFilesInFlight.get(key) === promise) prFilesInFlight.delete(key);
    };
    promise.then(settle, settle);
    return promise;
  };

  // 【補足】PR 一覧。キャッシュキーは runtime.workspaceCwd で、このルートは `?cwd=` を見ない。
  // result.kind（判別共用体）で応答を切り替える: ok → 200、not_a_repo → available: false の 200、
  // cli_unavailable → 502（gh 未インストール）、failed → 伏せ字済みメッセージで 502。
  app.get('/workspaces/:workspace/github/prs', async (req, res) => {
    const route = 'GET /workspaces/:workspace/github/prs';
    const runtime = resolveWorkspaceRuntimeFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    if (!runtime) return;
    if (!requireTrustedWorkspaceRuntime(runtime, res)) return;

    applyReadHeaders(res);
    try {
      const result = await getPullRequests(
        runtime.workspaceCwd,
        runtime.env.effectiveEnv,
      );
      switch (result.kind) {
        case 'ok':
          res.status(200).json({
            v: 1,
            workspaceCwd: runtime.workspaceCwd,
            available: true,
            pullRequests: result.pullRequests,
          });
          return;
        case 'not_a_repo':
          res.status(200).json({
            v: 1,
            workspaceCwd: runtime.workspaceCwd,
            available: false,
            pullRequests: [],
          });
          return;
        case 'cli_unavailable':
          res.status(502).json({
            error:
              'The GitHub CLI (gh) is not installed on the daemon host; install it and run `gh auth login`.',
            code: 'github_cli_unavailable',
            status: 502,
          });
          return;
        case 'failed': {
          // Raw text stays server-side: the wire body is redacted, and the
          // sweep deletes exactly the token an operator needs to tell which
          // binary or config file failed.
          // 生のテキストはサーバー側に留める: 送信されるボディは伏せ字済みで、一掃処理は運用者が
          // どのバイナリや設定ファイルが失敗したかを知るのに必要なトークンこそを消してしまうため
          // （だからデバッグログにだけ生のメッセージを残す）。
          debugLogger.debug('GitHub PR list failed', {
            workspaceCwd: runtime.workspaceCwd,
            gitRoot: result.gitRoot,
            message: result.message,
          });
          // Sanitize workspace paths before truncating so a path straddling
          // the display boundary is redacted rather than cut mid-token.
          // 切り詰める前にワークスペースのパスを伏せ字にし、表示境界をまたぐパスがトークンの途中で
          // 切れるのではなく伏せ字にされるようにする。
          // 【補足】適用順: gh バイナリパス → ワークスペース cwd → Git ルート → 残りの絶対パス一掃 → 長さ制限。
          const error = sweepAbsolutePaths(
            sanitizeMessage(
              sanitizeMessage(
                redactKnownValue(result.message, result.binary),
                runtime.workspaceCwd,
              ),
              result.gitRoot,
            ),
          ).slice(0, GITHUB_PR_ERROR_MESSAGE_MAX);
          res.status(502).json({
            error,
            code: 'github_prs_failed',
            status: 502,
          });
          return;
        }
        // 【補足】型上は到達しないはずの分岐（網羅性の保険）。新しい kind が追加された場合に検出する。
        default:
          throw new Error(
            `unexpected fetchGitHubPullRequests result: ${JSON.stringify(result)}`,
          );
      }
    } catch (err) {
      deps.sendBridgeError(res, err, { route });
    }
  });

  // 【補足】PR の変更ファイル一覧。:number は正の整数のみ。`?cwd=`（セッション worktree）と
  // `?repo=`（別リポジトリ・Enterprise ホストの PR の場合）を受け付ける。
  app.get(
    '/workspaces/:workspace/github/prs/:number/files',
    async (req, res) => {
      const route = 'GET /workspaces/:workspace/github/prs/:number/files';
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return;
      if (!requireTrustedWorkspaceRuntime(runtime, res)) return;

      const number = Number(req.params['number']);
      if (!Number.isInteger(number) || number <= 0) {
        res.status(400).json({
          errorKind: 'parse_error',
          error: 'PR number must be a positive integer',
          status: 400,
        });
        return;
      }

      const cwd = await resolveSessionManagedGitCwdForRoute(
        req,
        res,
        runtime,
        route,
        deps.sendBridgeError,
      );
      if (cwd === undefined) return;

      // Optional [host/]owner/repo of the bound PR when it lives in a different
      // repository (or on an Enterprise host) than the session checkout.
      // Distinguish absent (resolve the number in the session's repo) from
      // supplied-but-unusable: a repeated key parses to an array and an empty
      // value is not a slug, so reject both rather than silently dropping them
      // and answering with a same-numbered local PR. The core helper validates
      // the slug before `gh --repo`.
      //
      // 日本語
      // 紐づいた PR がセッションのチェックアウトとは別のリポジトリ（または Enterprise ホスト）にある場合の、
      // 任意の [host/]owner/repo 指定。未指定（番号をセッションのリポジトリで解決する）と、指定されたが
      // 使えない値を区別する: 重複したキーは配列としてパースされ、空の値はスラッグではないので、
      // どちらも黙って捨てて同じ番号のローカル PR を返すのではなく拒否する。core のヘルパーが
      // `gh --repo` の前にスラッグを検証する。
      const rawRepo = req.query['repo'];
      let repo: string | undefined;
      if (rawRepo !== undefined) {
        if (typeof rawRepo !== 'string' || rawRepo === '') {
          res.status(400).json({
            errorKind: 'parse_error',
            error: 'repo must be a non-empty [host/]owner/repo slug',
            status: 400,
          });
          return;
        }
        repo = rawRepo;
      }

      applyReadHeaders(res);
      try {
        const result = await getPrFiles(
          cwd,
          number,
          runtime.env.effectiveEnv,
          repo,
        );
        switch (result.kind) {
          case 'ok':
            res.status(200).json({
              v: 1,
              workspaceCwd: runtime.workspaceCwd,
              available: true,
              ...result.files,
            });
            return;
          case 'not_a_repo':
            res.status(200).json({
              v: 1,
              workspaceCwd: runtime.workspaceCwd,
              available: false,
              files: [],
              hiddenCount: 0,
              additions: 0,
              deletions: 0,
              headSha: '',
            });
            return;
          case 'cli_unavailable':
            res.status(502).json({
              error:
                'The GitHub CLI (gh) is not installed on the daemon host; install it and run `gh auth login`.',
              code: 'github_cli_unavailable',
              status: 502,
            });
            return;
          case 'failed': {
            // A malformed slug is a caller error, not a gh failure: the core
            // helper refuses it before any process starts. Classify by the
            // machine-readable reason, not the prose — a reword of the message
            // must not silently turn this into a retryable 502.
            // 不正なスラッグは gh の失敗ではなく呼び出し元のエラー: core のヘルパーはプロセスを起動する前に
            // それを拒否する。文章ではなく機械可読な reason で分類する — メッセージの言い回しが変わっても、
            // これが黙って再試行可能な 502 に変わってはならない。
            if (result.reason === 'invalid_repo') {
              res.status(400).json({
                errorKind: 'parse_error',
                error: 'repo must be a valid [host/]owner/repo slug',
                status: 400,
              });
              return;
            }
            debugLogger.debug('GitHub PR files failed', {
              workspaceCwd: runtime.workspaceCwd,
              gitRoot: result.gitRoot,
              message: result.message,
            });
            const error = sweepAbsolutePaths(
              sanitizeMessage(
                sanitizeMessage(
                  redactKnownValue(result.message, result.binary),
                  runtime.workspaceCwd,
                ),
                result.gitRoot,
              ),
            ).slice(0, GITHUB_PR_ERROR_MESSAGE_MAX);
            res.status(502).json({
              error,
              code: 'github_pr_files_failed',
              status: 502,
            });
            return;
          }
          default:
            throw new Error(
              `unexpected fetchGitHubPullRequestFiles result: ${JSON.stringify(result)}`,
            );
        }
      } catch (err) {
        deps.sendBridgeError(res, err, { route });
      }
    },
  );

  // 【補足】PR 作成。ボディ: title（必須）、body / base / head（任意の文字列）。成功時は 201 Created で
  // 作成された PR の URL と番号を返す。`?cwd=` で解決したディレクトリ（セッション worktree 可）を core に渡し、
  // gh はその Git ルート（findGitRoot の結果）で実行される。
  // `as const` により配列要素がリテラル型 'body' | 'base' | 'head' となり、body[field] のキーとして型安全に使える。
  app.post(
    '/workspaces/:workspace/github/prs/create',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/github/prs/create';
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return;
      if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
        return;
      }

      const body = safeBody(req);
      const title = body['title'];
      if (typeof title !== 'string' || !title.trim()) {
        res.status(400).json({ error: 'title is required' });
        return;
      }
      for (const field of ['body', 'base', 'head'] as const) {
        if (body[field] !== undefined && typeof body[field] !== 'string') {
          res.status(400).json({ error: `${field} must be a string` });
          return;
        }
      }
      const prBody =
        typeof body['body'] === 'string' ? body['body'] : undefined;
      const base = typeof body['base'] === 'string' ? body['base'] : undefined;
      const head = typeof body['head'] === 'string' ? body['head'] : undefined;

      const cwd = await resolveSessionManagedGitCwdForRoute(
        req,
        res,
        runtime,
        route,
        deps.sendBridgeError,
      );
      if (cwd === undefined) return;

      try {
        const result = await createGitHubPullRequest(
          cwd,
          {
            title: title.trim(),
            body: prBody,
            base,
            head,
          },
          runtime.env.effectiveEnv,
        );
        switch (result.kind) {
          case 'ok':
            res.status(201).json({ url: result.url, number: result.number });
            return;
          case 'not_a_repo':
            res.status(404).json({ error: 'not_a_git_repository' });
            return;
          case 'cli_unavailable':
            res.status(502).json({
              error: 'gh CLI not available',
              code: 'github_cli_unavailable',
            });
            return;
          case 'failed':
            // Raw text stays server-side; the wire body is redacted.
            // 生のテキストはサーバー側に留め、送信するボディは伏せ字にする。
            debugLogger.debug('GitHub PR create failed', {
              workspaceCwd: runtime.workspaceCwd,
              gitRoot: result.gitRoot,
              message: result.message,
            });
            // Sanitize both the workspace cwd and the git root (gh runs at the
            // git root, which may be a parent of the workspace) before truncating.
            // 切り詰める前に、ワークスペースの cwd と Git ルートの両方を伏せ字にする（gh は Git ルートで
            // 実行され、それはワークスペースの親ディレクトリでありうるため）。
            res.status(502).json({
              error: sweepAbsolutePaths(
                sanitizeMessage(
                  sanitizeMessage(
                    redactKnownValue(result.message, result.binary),
                    runtime.workspaceCwd,
                  ),
                  result.gitRoot,
                ),
              ).slice(0, GITHUB_PR_ERROR_MESSAGE_MAX),
              code: 'github_pr_create_failed',
            });
            return;
          default:
            res.status(500).json({ error: 'unexpected result' });
            return;
        }
      } catch (err) {
        deps.sendBridgeError(res, err, { route });
      }
    },
  );

  // 【補足】既定ブランチ名を返す。判定できなければ（null/undefined）'origin/main' を既定値として返す。
  // PR 作成ダイアログの base 初期値などに使われる【推測】。
  app.get('/workspaces/:workspace/github/default-branch', async (req, res) => {
    const route = 'GET /workspaces/:workspace/github/default-branch';
    const runtime = resolveWorkspaceRuntimeFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    if (!runtime) return;
    if (!requireTrustedWorkspaceRuntime(runtime, res)) return;

    applyReadHeaders(res);
    try {
      runtime.generationGuard?.assertOpen();
      const branch = await getDefaultBranch(
        runtime.workspaceCwd,
        runtime.env.effectiveEnv,
      );
      runtime.generationGuard?.assertOpen();
      res.status(200).json({ branch: branch ?? 'origin/main' });
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      deps.sendBridgeError(res, err, { route });
    }
  });
}
