/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Git collection and startup prefetch for session_context attachments.
 *
 * Lifecycle:
 *   - Startup callers prefetch with getSystemContext(). The first request takes
 *     that flight once, only if the working directory still matches.
 *   - Retained attachments own snapshot reuse. After compaction removes them,
 *     collectGitContext() reads fresh state without a session-long cache.
 *   - Cleared on `/clear` via `clearSystemContext()`.
 *
 * 日本語
 * session_context 添付（attachment）用の Git 情報の収集と、起動時の先読み（prefetch）。
 *
 * ライフサイクル:
 *   - 起動時の呼び出し元が getSystemContext() で先読みする。最初のリクエストは、作業ディレクトリが
 *     まだ一致している場合に限り、その処理中の収集（flight）を 1 回だけ引き取る。
 *   - スナップショットの再利用は、会話に保持された添付が担う。圧縮（compaction）でそれらが
 *     消えた後は、collectGitContext() がセッション全体のキャッシュを使わずに最新状態を読む。
 *   - `/clear` 時に `clearSystemContext()` で消去される。
 *
 * 【補足】このファイルの役割: 会話の冒頭でモデルに渡す「git の状況」（現在ブランチ、
 * メインブランチ、git status、最近のコミット、git ユーザー名）を集めてテキスト化する。
 * - 起動時の先読み: packages/harness/cli/src/core/startupLifecycle.ts が getSystemContext() を呼ぶ
 * - 利用: packages/harness/core/src/attachments/generators/session-context-generators.ts が
 *   takeSystemContextPrefetch() で先読み結果を引き取り、無ければ collectGitContext() で収集する
 * - 消去: /clear やセッションリセット時（sessionQueryRunner.ts）、cwd 変更時（clearSessionPromptCaches）
 * 「flight」は実行中の非同期処理（Promise）を指す言い方。同じ処理を二重に走らせないよう共有する。
 * git コマンドが遅い巨大リポジトリでも起動を止めないよう、全体に 6 秒のタイムアウトを設けている。
 */

import { internalGitArgs } from '../utils/gitCommandPolicy.js';
import { execFileNoThrow } from '../utils/execFileNoThrow.js';
import {
  createGitCommandEnv,
  GitMetadataProbeTimeoutError,
  readGitHead,
  resolveGitRepositoryLayout,
} from '../utils/gitUtils.js';
import { runLogger } from '../utils/runLogger.js';
import type { Config } from '../config/config.js';

// 【補足】MAX_STATUS_CHARS: git status の出力をプロンプトに載せる最大文字数（超えたら切り詰め）。
// GIT_SYSTEM_CONTEXT_TIMEOUT_MS: Git 情報収集全体の制限時間（6 秒）。個々の git コマンドは 5 秒。
const MAX_STATUS_CHARS = 2000;
const GIT_SYSTEM_CONTEXT_TIMEOUT_MS = 6_000;

// 【補足】全体のタイムアウトを表す専用の例外クラス。instanceof で他のエラーと区別し、
// 「タイムアウトならキャッシュから外して次回再試行できるようにする」等の分岐に使う。
class GitSystemContextTimeoutError extends Error {
  constructor() {
    super(`Git system context exceeded ${GIT_SYSTEM_CONTEXT_TIMEOUT_MS}ms`);
    this.name = 'GitSystemContextTimeoutError';
  }
}

// ---------------------------------------------------------------------------
// Git helpers
// ---------------------------------------------------------------------------
// Git ヘルパー

// 【補足】git コマンドを 1 つ実行し、成功可否・標準出力（前後空白を除去）・タイムアウト有無を返す。
// execFileNoThrow は失敗しても例外を投げず終了コードで返すラッパー。シェルを介さず引数配列で
// 起動するため、パスに特殊文字があってもコマンドインジェクションにならない。
// - internalGitArgs(): 内部用の安全な `-c` 設定（core.hooksPath を無効化し git フックを実行させない、
//   protocol.ext を禁止する等。packages/harness/core/src/utils/gitCommandPolicy.ts）
// - `-C cwd`: 指定ディレクトリで git を実行
// - signal（AbortSignal）: 中断要求。実行前後で throwIfAborted() し、中断なら例外にする
async function execGit(
  args: string[],
  cwd: string,
  signal: AbortSignal,
): Promise<{ ok: boolean; value: string; timedOut?: boolean }> {
  signal.throwIfAborted();
  const result = await execFileNoThrow(
    'git',
    [...internalGitArgs(), '-C', cwd, ...args],
    {
      timeout: 5000,
      signal,
      env: createGitCommandEnv(),
      windowsProcessTreeCleanup: { source: 'system-context' },
    },
  );
  signal.throwIfAborted();
  return {
    ok: result.code === 0,
    value: result.code === 0 ? result.stdout.trim() : '',
    ...(result.timedOut ? { timedOut: true } : {}),
  };
}

/**
 * Best-effort preflight, not an isolation boundary: configuration can change
 * between this query and status. Query all effective scopes/includes, rather
 * than parsing only .git/config. Never log filter values (they can hold secrets).
 *
 * 日本語
 * ベストエフォートの事前チェックであり、隔離の境界（セキュリティ上の保証）ではない: この問い合わせと
 * status 実行の間に設定が変わる可能性がある。.git/config だけを解析するのではなく、有効なすべての
 * スコープ・include を問い合わせる。フィルタの値は決してログに出さない（秘密情報を含み得るため）。
 *
 * 【補足】なぜ必要か: git の clean/process フィルタ（例: git-lfs、git-crypt）が設定されていると、
 * `git status` がそのフィルタ（任意の外部コマンド）を実行してしまい、遅い・副作用がある・
 * 信頼できないリポジトリでコードが動く、といった問題がある。そこで:
 * 1. `git config --list --name-only --null` で全設定キー名を取得（値は取らない）
 * 2. 取得に失敗/タイムアウト/出力が不完全なら「検証できない」として status を取らない
 * 3. `filter.<名前>.clean` または `filter.<名前>.process` があれば status を取らない
 * 4. 問題なければ `git --no-optional-locks status --short` を実行
 * skipped に理由が入った場合は ok: true・空の値で返し、呼び出し側で「状態不明」と表示する。
 */
async function getAutomaticStatus(cwd: string, signal: AbortSignal) {
  let skipped: string | undefined;
  try {
    const filters = await execGit(
      ['config', '--includes', '--null', '--name-only', '--list'],
      cwd,
      signal,
    );
    // --list succeeds even with no keys. Unlike --get-regexp, an exit code of
    // 1 cannot be confused with "no matches" after a spawn/read failure.
    // --list はキーが 1 つも無くても成功する。--get-regexp と違い、起動/読み取りに失敗した後の
    // 終了コード 1 を「一致なし」と取り違えることがない。
    // 【補足】--null 指定時は各キーが '\0' で終わるので、末尾が '\0' でない出力は途中で切れたと判断する。
    if (
      !filters.ok ||
      filters.timedOut ||
      (filters.value && !filters.value.endsWith('\0'))
    ) {
      skipped = 'not collected: Git filter configuration could not be verified';
    } else if (
      filters.value
        .split('\0')
        .some((key) => /^filter\.[\s\S]*\.(clean|process)$/i.test(key))
    ) {
      skipped = 'not collected: Git content filters are configured';
    }
  } catch {
    signal.throwIfAborted();
    skipped = 'not collected: Git filter configuration could not be verified';
  }
  if (skipped) return { ok: true, value: '', skipped, timedOut: false };
  return {
    ...(await execGit(
      ['--no-optional-locks', 'status', '--short'],
      cwd,
      signal,
    )),
    skipped,
  };
}

// 【補足】リポジトリのメインブランチ名（PR の向き先として使う）を推定する。
// origin/HEAD → ローカルの main → ローカルの master の順に調べ、どれも無ければ 'main'。
async function getDefaultBranch(
  cwd: string,
  signal: AbortSignal,
): Promise<string> {
  // Try symbolic-ref first (remote HEAD)
  // まず symbolic-ref（リモートの HEAD が指すブランチ）を試す
  const ref = await execGit(
    ['symbolic-ref', 'refs/remotes/origin/HEAD', '--short'],
    cwd,
    signal,
  );
  if (ref.ok && ref.value) {
    // "origin/main" → "main"
    // "origin/main" から "origin/" を除いて "main" にする
    return ref.value.replace(/^origin\//, '');
  }
  // Fallback: check common names in parallel
  // フォールバック: よくある名前（main / master）を並列に確認する
  // 【補足】Promise.all は複数の非同期処理を同時に走らせ、全部終わるのを待つ（Java の CompletableFuture.allOf に近い）。
  const [main, master] = await Promise.all([
    execGit(['rev-parse', '--verify', 'refs/heads/main'], cwd, signal),
    execGit(['rev-parse', '--verify', 'refs/heads/master'], cwd, signal),
  ]);
  return main.ok && main.value
    ? 'main'
    : master.ok && master.value
      ? 'master'
      : 'main';
}

/**
 * Gather a Git snapshot for a new retained-context baseline.
 *
 * 日本語
 * 新しく会話に保持するコンテキストの基準（baseline）となる Git スナップショットを集める。
 *
 * 【補足】処理の流れ:
 * 1. テスト環境（NODE_ENV=test）では何もしない（テストが実 git に依存しないため）
 * 2. git リポジトリでなければ null
 * 3. HEAD・メインブランチ・status・直近 5 コミット・user.name を並列に取得
 * 4. status が失敗したら「clean」と誤解させないよう null（タイムアウトなら例外）
 * 5. status が 2000 文字を超えたら切り詰め、「必要ならシェルツールで git status を実行して」と付記
 * 6. 英語のテキストに整形して返す（このテキストがそのままモデルへのコンテキストになる）
 * タイムアウト系の例外は呼び出し元に投げ、それ以外のエラーはログに残して null を返す。
 */
async function getGitStatusForCwd(
  cwd: string,
  signal: AbortSignal,
): Promise<string | null> {
  signal.throwIfAborted();
  if (process.env['NODE_ENV'] === 'test') return null;

  const startedAt = Date.now();
  const layout = await resolveGitRepositoryLayout(cwd, {
    signal,
    timeoutMs: GIT_SYSTEM_CONTEXT_TIMEOUT_MS,
    throwOnTimeout: true,
  });
  if (!layout) {
    runLogger.debug(
      `[system-context] git status skipped is_git=false duration_ms=${Date.now() - startedAt}`,
    );
    return null;
  }

  try {
    const [head, mainBranch, status, log, userName] = await Promise.all([
      readGitHead(layout, {
        signal,
        timeoutMs: GIT_SYSTEM_CONTEXT_TIMEOUT_MS,
        throwOnTimeout: true,
      }),
      getDefaultBranch(cwd, signal),
      getAutomaticStatus(cwd, signal),
      execGit(
        ['--no-optional-locks', 'log', '--oneline', '-n', '5'],
        cwd,
        signal,
      ),
      execGit(['config', 'user.name'], cwd, signal),
    ]);

    // An empty successful status is clean. Any failure is unknown and must not
    // be presented to the model as a clean working tree.
    // 成功して出力が空の status は clean（変更なし）。失敗は「不明」であり、clean な作業ツリーとして
    // モデルに提示してはならない。
    if (!status.ok) {
      if (status.timedOut) throw new GitSystemContextTimeoutError();
      return null;
    }

    const branch = head?.branch ?? 'HEAD';
    const statusValue = status.value;
    const logValue = log.ok ? log.value : '';
    const userNameValue = userName.ok ? userName.value : '';

    const truncated = statusValue.length > MAX_STATUS_CHARS;
    const truncatedStatus = truncated
      ? statusValue.substring(0, MAX_STATUS_CHARS) +
        `\n... (truncated because it exceeds 2k characters. If you need more information, run "git status" using the available shell tool)`
      : statusValue;

    runLogger.debug(
      `[system-context] git status collected duration_ms=${Date.now() - startedAt} skipped=${Boolean(status.skipped)} status_length=${statusValue.length} truncated=${truncated}`,
    );

    return [
      'This is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.',
      `Current branch: ${branch}`,
      `Main branch (you will usually use this for PRs): ${mainBranch}`,
      ...(userNameValue ? [`Git user: ${userNameValue}`] : []),
      `Status:\n${status.skipped ? `(${status.skipped}; working-tree cleanliness is unknown)` : truncatedStatus || '(clean)'}`,
      `Recent commits:\n${logValue}`,
    ].join('\n\n');
  } catch (err) {
    if (signal.aborted) {
      signal.throwIfAborted();
    }
    if (
      err instanceof GitSystemContextTimeoutError ||
      err instanceof GitMetadataProbeTimeoutError
    ) {
      throw err;
    }
    runLogger.debug(
      `[system-context] git status failed duration_ms=${Date.now() - startedAt}:`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

// ---------------------------------------------------------------------------
// Memoized system context
// ---------------------------------------------------------------------------
// メモ化（キャッシュ）されたシステムコンテキスト

// Cache the promise (not the result) to prevent duplicate git command flights
// when concurrent callers race on the first turn. The key pairs the session with
// the directory the snapshot came from: a startup prewarm and the turn that
// consumes it may disagree on the working directory (a worktree switch in
// between), and reusing a snapshot taken elsewhere would silently describe the
// wrong repository state.
//
// 日本語
// 結果ではなく Promise をキャッシュし、最初のターンで複数の呼び出し元が同時に来ても git コマンドが
// 二重に走らないようにする。キーはセッションと、スナップショットを取ったディレクトリの組:
// 起動時の事前準備（prewarm）と、それを使うターンとで作業ディレクトリが異なる場合があり
// （間に worktree の切り替えが入るなど）、別の場所で取ったスナップショットを再利用すると
// 誤ったリポジトリ状態を黙って伝えてしまうため。
// 【補足】エントリのフィールド: promise（収集処理）、abortController（キャンセル用）、
// reuseLogged（キャッシュヒットのログを 1 回だけ出すためのフラグ）。
interface SystemContextCacheEntry {
  promise: Promise<Record<string, string>>;
  abortController: AbortController;
  reuseLogged: boolean;
}

export interface SystemContextOptions {
  /**
   * Cancels a newly-created system-context flight. Cache hits keep sharing the
   * flight that already owns the key.
   *
   * 日本語
   * 新しく作成するシステムコンテキスト収集処理をキャンセルするためのシグナル。キャッシュに
   * ヒットした場合は、そのキーを既に持っている処理を共有し続ける（このシグナルは効かない）。
   */
  signal?: AbortSignal;
}

// 【補足】モジュール全体で共有するキャッシュ（Java の static Map に相当）。キーは
// `<sessionId>\0<cwd>`。区切りに NUL 文字を使うのは、パスやセッション ID に含まれ得ないため。
const cachedPromises = new Map<string, SystemContextCacheEntry>();

const CACHE_KEY_SEPARATOR = '\u0000';

function buildCacheKey(sessionId: string, cwd: string): string {
  return `${sessionId}${CACHE_KEY_SEPARATOR}${cwd}`;
}

/** Collect without consulting the startup cache (also used by child agents). （起動時キャッシュを見ずに収集する。子エージェントからも使われる） */
// 【補足】タイムアウトとキャンセルの仕組み:
// 1. 内部用の AbortController を作り、親の signal が中断されたら内部も中断する（中断の連鎖）
// 2. 6 秒後に reject する deadline Promise を作り、Promise.race で収集処理と競争させる
//    （先に終わった方の結果になる。タイムアウト時は内部 controller も中断して git プロセスを止める）
// 3. timeout.unref() で、このタイマーだけが残っても Node.js プロセスの終了を妨げないようにする
// 4. finally でタイマー解除とリスナー解除を必ず行う（リーク防止）
// 戻り値は `{ gitStatus: "..." }` または `{}`（git 情報なし）。
export async function collectGitContext(
  cwd: string,
  signal?: AbortSignal,
): Promise<Record<string, string>> {
  const controller = new AbortController();
  const abortFromParent = () => controller.abort(signal?.reason);
  if (signal?.aborted) abortFromParent();
  else signal?.addEventListener('abort', abortFromParent, { once: true });

  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      const error = new GitSystemContextTimeoutError();
      controller.abort(error);
      reject(error);
    }, GIT_SYSTEM_CONTEXT_TIMEOUT_MS);
    timeout.unref?.();
  });

  try {
    const gitStatus = await Promise.race([
      getGitStatusForCwd(cwd, controller.signal),
      deadline,
    ]);
    return {
      ...(gitStatus ? { gitStatus } : {}),
    };
  } finally {
    if (timeout) clearTimeout(timeout);
    signal?.removeEventListener('abort', abortFromParent);
  }
}

/**
 * Prefetch Git once per session and directory. Request preparation must take
 * this flight with takeSystemContextPrefetch(), not retain it across compaction.
 *
 * 日本語
 * セッションとディレクトリの組ごとに 1 回だけ Git 情報を先読みする。リクエスト準備側は
 * takeSystemContextPrefetch() でこの処理を引き取らなければならず、圧縮（compaction）を
 * またいで保持し続けてはならない。
 *
 * 【補足】処理の流れ:
 * 1. キャッシュにあれば同じ Promise を返す（ヒットのログは 1 回だけ）
 * 2. 無ければ専用の AbortController を作り、options.signal の中断をそれに中継する
 * 3. collectGitContext() を開始し、Promise をキャッシュに登録して返す
 * 4. タイムアウト時は空オブジェクト `{}` で解決（失敗扱いにしない）しつつ、完了後にキャッシュから外す
 *    → 次回は改めて収集を試せる
 * 5. 中断などで reject した場合もキャッシュから外す（下の `void promise.catch`）
 * キャッシュ削除時に「abortController が同一か」を確認するのは、その間に clear → 再登録された
 * 新しいエントリを誤って消さないため。
 */
export function getSystemContext(
  sessionId: string,
  cwd: string,
  options: SystemContextOptions = {},
): Promise<Record<string, string>> {
  const cacheKey = buildCacheKey(sessionId, cwd);
  const cachedEntry = cachedPromises.get(cacheKey);
  if (cachedEntry) {
    if (!cachedEntry.reuseLogged) {
      cachedEntry.reuseLogged = true;
      runLogger.log(
        `[system-context] cache lookup cache_hit=true session_id=${sessionId} cwd=${cwd}`,
      );
    }
    return cachedEntry.promise;
  }

  runLogger.log(
    `[system-context] cache lookup cache_hit=false session_id=${sessionId} cwd=${cwd}`,
  );

  const abortController = new AbortController();
  const externalSignal = options.signal;
  let removeExternalAbortListener: (() => void) | undefined;
  if (externalSignal) {
    const abortFromExternalSignal = () => {
      abortController.abort(externalSignal.reason);
    };
    if (externalSignal.aborted) {
      abortFromExternalSignal();
    } else {
      externalSignal.addEventListener('abort', abortFromExternalSignal, {
        once: true,
      });
      removeExternalAbortListener = () =>
        externalSignal.removeEventListener('abort', abortFromExternalSignal);
    }
  }

  let evictAfterSettle = false;
  const promise = collectGitContext(cwd, abortController.signal)
    .catch((error: unknown) => {
      if (
        error instanceof GitSystemContextTimeoutError ||
        error instanceof GitMetadataProbeTimeoutError
      ) {
        evictAfterSettle = true;
        runLogger.debug(
          `[system-context] collection deadline exceeded session_id=${sessionId} cwd=${cwd}`,
        );
        return {};
      }
      throw error;
    })
    .finally(() => {
      removeExternalAbortListener?.();
      if (
        evictAfterSettle &&
        cachedPromises.get(cacheKey)?.abortController === abortController
      ) {
        cachedPromises.delete(cacheKey);
      }
    });
  const cacheEntry: SystemContextCacheEntry = {
    promise,
    abortController,
    reuseLogged: false,
  };
  cachedPromises.set(cacheKey, cacheEntry);

  // A cancelled flight must not poison the cache. A later caller can retry
  // with a fresh controller instead of inheriting a rejected promise.
  // キャンセルされた処理でキャッシュを汚染してはならない。後の呼び出し元は、reject 済みの
  // Promise を引き継ぐのではなく、新しい controller で再試行できる。
  // 【補足】`void` は「戻り値の Promise を意図的に待たない」ことを示す（未処理 Promise の lint 警告を避ける）。
  void promise.catch(() => {
    if (cachedPromises.get(cacheKey)?.abortController === abortController) {
      cachedPromises.delete(cacheKey);
    }
  });

  return promise;
}

/** Take the matching startup flight and discard prefetches for other cwd's. （cwd が一致する起動時の収集処理を引き取り、他の cwd 向けの先読みは破棄する） */
// 【補足】「引き取る（take）」ので、一度取り出したらキャッシュからは消える（2 回目は undefined）。
// 呼び出し元: packages/harness/core/src/attachments/generators/session-context-generators.ts。
export function takeSystemContextPrefetch(
  sessionId: string,
  cwd: string,
): Promise<Record<string, string>> | undefined {
  const key = buildCacheKey(sessionId, cwd);
  const entry = cachedPromises.get(key);
  // Detach before clearing: clearSystemContext aborts every remaining flight.
  // 消去の前に切り離す: clearSystemContext は残っているすべての処理を中断するため、
  // 先にキャッシュから外しておかないと、引き取るはずの処理まで中断されてしまう。
  cachedPromises.delete(key);
  clearSystemContext(sessionId);
  // A caller with retained history may discard this promise without awaiting it.
  // 保持済みの履歴を持つ呼び出し元は、この Promise を await せずに捨てることがある。
  // 【補足】その場合に reject されると「未処理の Promise 拒否（unhandled rejection）」になるので、
  // 空の catch を付けておく。返す Promise 自体は元のままなので、await する側には例外が届く。
  void entry?.promise.catch(() => {});
  return entry?.promise;
}

/**
 * Clear the cached system context for every working directory the session has
 * collected. Call on `/clear` or session reset.
 *
 * 日本語
 * セッションが収集したすべての作業ディレクトリについて、キャッシュ済みのシステムコンテキストを
 * 消去する。`/clear` やセッションリセット時に呼ぶ。
 * 【補足】実行中の収集処理は AbortController で中断してから削除する（無駄な git プロセスを止める）。
 * Map を for...of で回しながら delete するのは JS では安全（Java の ConcurrentModificationException は起きない）。
 */
export function clearSystemContext(sessionId: string): void {
  const prefix = `${sessionId}${CACHE_KEY_SEPARATOR}`;
  for (const [cacheKey, cacheEntry] of cachedPromises) {
    if (cacheKey.startsWith(prefix)) {
      cacheEntry.abortController.abort(
        new Error(
          'System context collection cancelled because the cache cleared',
        ),
      );
      cachedPromises.delete(cacheKey);
    }
  }
}

/**
 * Drop assembled prompt sections and pending Git prefetches after a working
 * directory change. Retained session_context attachments still own the Git
 * snapshot; changing cwd alone does not invalidate what the model was told.
 *
 * 日本語
 * 作業ディレクトリの変更後に、組み立て済みのプロンプトセクションと保留中の Git 先読みを破棄する。
 * 会話に保持された session_context 添付は引き続き Git スナップショットを持っており、cwd を変えた
 * だけではモデルに伝えた内容は無効にならない。
 * 【補足】呼び出し元: packages/harness/core/src/services/worktreeSessionService.ts（worktree 切替時）、
 * packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts。
 * `config.getPromptAssembler?.()` はメソッドが存在する場合だけ呼ぶオプショナル呼び出し。
 */
export function clearSessionPromptCaches(config: Config): void {
  const assembler = config.getPromptAssembler?.();
  if (assembler && typeof assembler.clearCache === 'function') {
    assembler.clearCache();
  }
  clearSystemContext(config.getSessionId());
}
