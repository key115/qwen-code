/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Aone backend for session PR bindings: per-workspace platform detection
// and the a1 reads (mr list / mr view) that feed session-pr-backfill and
// session-pr-refresh. Sibling of core's fetchGitHubPullRequests, with the
// same degrade-in-place contract: detection returns undefined when the
// workspace is not on Aone, and read failures throw AoneCliUnavailableError
// / AoneCommandError which both consumers catch and degrade (skip branch
// mapping, leave a number unresolved, keep a binding's last state). The
// review subsystem's aone-client.ts is deliberately NOT reused for
// transport: it is execFileSync with a 120s timeout and two blocking
// retries (worst case ~6 min per call) — fine for a CLI command,
// unacceptable on the daemon's event loop and 5-minute timer. Detection
// and the version floor DO reuse review's dependency-light modules so host
// grammar stays single-sourced.
//
// 日本語
// セッション PR バインディングの Aone 用バックエンド: ワークスペース単位のプラットフォーム検出と、
// session-pr-backfill と session-pr-refresh に供給する a1 の読み取り（mr list / mr view）を担う。
// core の fetchGitHubPullRequests の兄弟にあたり、同じ「その場で縮退する」契約を持つ:
// ワークスペースが Aone 上に無ければ検出は undefined を返し、読み取りの失敗は
// AoneCliUnavailableError / AoneCommandError を投げる。両方の利用側がそれを捕捉して縮退する
// （ブランチ対応付けを飛ばす、番号を未解決のまま残す、バインディングの最後の状態を保つ）。
// レビューサブシステムの aone-client.ts は、通信部分には意図的に再利用しない: それは
// execFileSync（同期実行）で 120 秒タイムアウト、かつブロッキングの再試行が 2 回（最悪 1 呼び出し
// 約 6 分）であり、CLI コマンドなら問題ないが、デーモンのイベントループと 5 分周期のタイマー上では
// 受け入れられない。一方、検出とバージョン下限には review 側の依存の少ないモジュールを再利用し、
// ホスト名の文法を一箇所で管理する。
//
// 【補足】このファイルの役割: Aone（Alibaba 社内のコードホスティング）上の MR（Merge Request、
// GitHub の PR に相当）を、社内 CLI `a1` を子プロセス実行して取得する。
// 呼び出し元: packages/cli/src/serve/routes/session-pr-backfill.ts（セッションへの PR 紐付けの
// 後追い補完）、packages/cli/src/serve/server/session-pr-refresh.ts（定期的な状態更新スイープ）。
// 主な関数: resolveAoneWorkspaceRepo()（検出）、viewAoneMergeRequest()（1 件取得）、
// listAoneMergeRequests()（一覧）、isAoneDetailUrlForRepo()（URL の同一性判定）。

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  SESSION_PR_URL_MAX_LENGTH,
  canonicalSessionPrUrl,
  findGitRoot,
  gitEnv,
  type SessionPrState,
} from '@qwen-code/qwen-code-core';
import {
  isAoneCanonicalHost,
  parseRemoteUrl,
} from '../../commands/review/lib/remote-match.js';
import {
  A1_MIN_VERSION,
  a1VersionAtLeast,
  parseA1Version,
} from '../../commands/review/lib/platform/aone-client.js';

const execFileAsync = promisify(execFile);

// Only a POSITIVE probe is memoized: a missing or too-old a1 keeps
// re-checking, so installing/upgrading it takes effect without a daemon
// restart, while a healthy install costs one probe per daemon lifetime
// instead of one per mr list/view call.
// 「利用可能」と判定できた（肯定的な）プローブ結果だけをメモ化する。a1 が無い・古い場合は
// 毎回再確認するので、インストール/アップグレードがデーモンの再起動なしで反映される。一方、
// 正常にインストール済みなら、mr list/view の呼び出しごとではなくデーモンの生存期間中に 1 回の
// プローブで済む。
// 【補足】モジュールレベルの変数（Java の static フィールドに相当）で、プロセス全体で共有される。
let a1AvailabilityVerified = false;

/**
 * Test seam for the exec layer: the a1 spawn, resolved to stdout. Errors
 * keep the exec shape (code/stdout/stderr/killed) that the error contract
 * below keys on.
 *
 * 日本語
 * 実行層のテスト用差し替え口（test seam）: a1 の起動を行い、stdout を返す。エラー時は、下の
 * エラー契約が判定に使う exec の形（code/stdout/stderr/killed）を保つこと。
 */
export type A1Exec = (
  args: readonly string[],
  options: { timeout: number; maxBuffer?: number },
) => Promise<{ stdout: string }>;

const defaultA1Exec: A1Exec = async (args, options) => {
  const { stdout } = await execFileAsync('a1', [...args], {
    ...options,
    encoding: 'utf8',
    windowsHide: true,
    // No env override: a1 authenticates through its own `a1 auth login`
    // config (review precedent); there is no A1_* token convention.
    // env は上書きしない: a1 は自身の `a1 auth login` の設定で認証する（review と同じ前例）。
    // A1_* のようなトークン用環境変数の慣習は存在しない。
  });
  return { stdout };
};

let a1Exec: A1Exec = defaultA1Exec;

/** Test seam: swaps the a1 spawn and resets the version-probe memo. （テスト用: a1 の起動処理を差し替え、バージョンプローブのメモ化をリセットする。引数省略で既定に戻す） */
export function setA1ExecForTest(exec?: A1Exec): void {
  a1Exec = exec ?? defaultA1Exec;
  a1AvailabilityVerified = false;
}

// 【補足】a1 の 1 回の呼び出しのタイムアウト（20 秒）と stdout の上限（16MB）。
export const A1_TIMEOUT_MS = 20_000;
export const A1_MAX_BUFFER = 16 * 1024 * 1024;
/** Exported so the suites derive their probe budget instead of copying it. （テストが値をコピーせず、ここから予算を導けるよう export している） */
export const GIT_ORIGIN_TIMEOUT_MS = 5_000;
/** Own budget for the `a1 --version` probe (not the git origin's). （`a1 --version` プローブ専用の時間予算。git origin 取得用とは別） */
export const A1_VERSION_TIMEOUT_MS = 10_000;
/** Display cap for surfaced a1 error messages. （表に出す a1 エラーメッセージの表示上限文字数） */
const A1_ERROR_MESSAGE_MAX = 512;

/**
 * The host an a1 `detailUrl` ALWAYS carries — the Aone Code WEB host. The
 * git host (`gitlab.alibaba-inc.com`) spells the same platform's clone
 * remotes, but a detailUrl is never spelled with it (and detection keys on
 * it separately via `isAoneCanonicalHost`).
 *
 * 日本語
 * a1 の `detailUrl` が「常に」持つホスト — Aone Code の Web ホスト。git ホスト
 * （`gitlab.alibaba-inc.com`）は同じプラットフォームのクローン用リモートの表記だが、detailUrl が
 * それで書かれることはない（検出は `isAoneCanonicalHost` で別途そのホストを判定する）。
 */
export const AONE_DETAIL_URL_HOST = 'code.alibaba-inc.com';

/** `a1 repo mr list` page size is server-fixed; `--page` only picks one. （`a1 repo mr list` のページサイズはサーバー側で固定。`--page` はページを選ぶだけ） */
export const AONE_MR_LIST_PAGE_SIZE = 20;

/**
 * Bound on `mr view` calls per backfill run / refresh sweep. A view is the
 * only sanctioned source of an Aone MR URL, and every newly bound or
 * state-refreshed number costs one; the excess degrades to "unresolved /
 * unchanged this run" and the next run retries it.
 *
 * 日本語
 * バックフィル 1 回／リフレッシュスイープ 1 回あたりの `mr view` 呼び出し上限。view は Aone の
 * MR URL を得る唯一の正式な手段で、新たに紐付ける番号・状態を更新する番号ごとに 1 回かかる。
 * 上限を超えた分は「今回は未解決／変更なし」に縮退し、次回の実行で再試行される。
 */
export const AONE_MAX_MR_VIEW_CALLS_PER_RUN = 25;

// 【補足】Aone ワークスペースの座標。gitRoot はリポジトリのルートディレクトリ。
export interface AoneWorkspaceRepo {
  gitRoot: string;
  /** The origin's FULL group/project path — every a1 call's `--repo` arg. （origin の完全なグループ/プロジェクトパス。全 a1 呼び出しの `--repo` 引数になる） */
  repoPath: string;
}

export interface AoneMrListEntry {
  /** Aone's GLOBAL MR id (the codereview URL keys on it). （Aone のグローバルな MR ID。codereview の URL はこれをキーにする） */
  number: number;
  /** `sourceBranch` — a branch name, or a head SHA under AGit-Flow. （`sourceBranch` — ブランチ名。AGit-Flow ではヘッドの SHA） */
  headRefName: string;
  state: SessionPrState;
}

export interface AoneMrView {
  number: number;
  /** The platform's `detailUrl` — Aone links are never assembled. （プラットフォームが返す `detailUrl`。Aone のリンクは自前で組み立てない） */
  url: string;
  state: SessionPrState;
}

/**
 * Test seam: the a1 operation the binding paths need. Backfill and the
 * refresh sweep resolve NUMBERS (worktree convention, `/review` commands,
 * persisted bindings) through `mr view`; neither maps branches, so the
 * list primitive below is not part of the seam.
 *
 * 日本語
 * テスト用差し替え口: バインディング処理が必要とする a1 操作。バックフィルとリフレッシュスイープは
 * 番号（ワークツリーの命名規約、`/review` コマンド、永続化済みバインディング由来）を `mr view` で
 * 解決する。どちらもブランチの対応付けは行わないので、下の一覧取得は差し替え口に含めない。
 */
export interface AoneMrBackend {
  view(repoPath: string, id: number): Promise<AoneMrView>;
}

// 【補足】AoneCliUnavailableError: a1 が未インストール・バージョン不足（環境の問題）。
// AoneCommandError: a1 は動いたがコマンドが失敗した・出力が不正（個々の呼び出しの問題）。
// 利用側は両方とも捕捉して縮退する。
export class AoneCliUnavailableError extends Error {}
export class AoneCommandError extends Error {}

/**
 * Aone's state vocabulary, mapped onto the sidecar's. `closed` is never
 * observed (a1 cannot list closed MRs) but defended against; `accepted`
 * is approved-not-merged, and AGit-Flow repos also report `reopened` —
 * both are still open.
 *
 * 日本語
 * Aone の状態語彙を、サイドカー（セッション横の永続ファイル）の語彙に対応付ける。`closed` は
 * 実際には観測されない（a1 はクローズ済み MR を一覧できない）が、念のため扱う。`accepted` は
 * 承認済み・未マージ、AGit-Flow のリポジトリは `reopened` も返す — どちらもまだ open である。
 * 【補足】`raw?.toLowerCase()` はオプショナルチェーン。raw が undefined なら undefined になり、
 * default（open）に落ちる。
 */
export function mapAoneMrState(raw: string | undefined): SessionPrState {
  switch (raw?.toLowerCase()) {
    case 'merged':
      return 'merged';
    case 'closed':
      return 'closed';
    default:
      return 'open';
  }
}

/**
 * Resolves the workspace's Aone coordinates, or undefined when it is not an
 * Aone workspace (not a repo, unreadable origin, non-Aone host). A daemon
 * serves many workspaces, so the origin is read per workspace instead of at
 * process.cwd(). Detection is CANONICAL-only, matching the rule review
 * applies to explicit coordinates: the workspace's origin names the platform
 * of that workspace's own MRs, and a family-wildcard match would displace
 * GitHub Enterprise instances (`*.alibaba-inc.com` also names GHE hosts)
 * onto a1 — a1 then either fails every read (state frozen forever where gh
 * served before) or, if a same-path repo exists on real Aone, serves an
 * unrelated repo's same-numbered MR.
 *
 * 日本語
 * ワークスペースの Aone 座標を解決する。Aone ワークスペースでない場合（リポジトリでない、
 * origin が読めない、Aone 以外のホスト）は undefined を返す。デーモンは多くのワークスペースを
 * 扱うので、origin は process.cwd() ではなくワークスペースごとに読む。検出は「正規ホストのみ」で、
 * review が明示的な座標に適用する規則と同じ: ワークスペースの origin が、そのワークスペース自身の
 * MR のプラットフォームを示す。ファミリーのワイルドカード一致にすると、GitHub Enterprise の
 * インスタンス（`*.alibaba-inc.com` は GHE のホストにも使われる）が a1 側へ振り替えられてしまう。
 * そうなると a1 は全読み取りに失敗する（以前は gh で取れていた状態が永久に凍結する）か、
 * 実 Aone 上に同じパスのリポジトリがあれば、無関係なリポジトリの同番号 MR を返してしまう。
 */
export async function resolveAoneWorkspaceRepo(
  workspaceCwd: string,
  env?: Readonly<Record<string, string | undefined>>,
  // Test seam: the suites pass a generous probe budget so a saturated host
  // cannot turn the origin spawn into a flake; production callers keep the
  // GIT_ORIGIN_TIMEOUT_MS default.
  // テスト用差し替え口: テストスイートは余裕のあるプローブ予算を渡し、負荷の高いホストで
  // origin 取得の起動が不安定（flake）にならないようにする。本番の呼び出し元は既定値
  // GIT_ORIGIN_TIMEOUT_MS のままにする。
  originTimeoutMs: number = GIT_ORIGIN_TIMEOUT_MS,
): Promise<AoneWorkspaceRepo | undefined> {
  const gitRoot = findGitRoot(workspaceCwd);
  if (!gitRoot) return undefined;
  let origin: string;
  try {
    ({ stdout: origin } = await execFileAsync(
      'git',
      ['remote', 'get-url', 'origin'],
      {
        cwd: gitRoot,
        timeout: originTimeoutMs,
        encoding: 'utf8',
        windowsHide: true,
        // Same sanitization as every sibling git spawn in these paths —
        // an inherited GIT_DIR/GIT_CONFIG_* would resolve origin against
        // a different repository despite the cwd.
        // これらの経路の兄弟の git 起動すべてと同じ環境変数の無害化 — 継承された
        // GIT_DIR/GIT_CONFIG_* があると、cwd に関係なく別のリポジトリに対して origin を解決してしまう。
        env: gitEnv(env),
      },
    ));
  } catch {
    return undefined;
  }
  // 【補足】`({ stdout: origin } = await ...)` は既存変数への分割代入。文の先頭が `{` だと
  // ブロックと解釈されるため、全体を丸括弧で囲む必要がある（JS の文法上の約束）。
  // ここから remote URL（https / ssh の両形式）をホストとグループパスに分解し、Aone の正規ホスト
  // （isAoneCanonicalHost）の場合だけ座標を返す。
  const identity = parseRemoteUrl(origin.trim());
  if (!identity || !isAoneCanonicalHost(identity.host)) return undefined;
  return { gitRoot, repoPath: identity.groupPath };
}

/**
 * Exact same-MR identity for this workspace's OWN repo: a detailUrl is
 * always `<web host>/<repoPath>/codereview/<global id>`, and repoPath here
 * is the origin's exact full group path (no collapse), so the expected
 * shape is exact. The comparison deliberately mirrors the sidecar write
 * path (`updateSessionPrStates` matches by exact `canonicalSessionPrUrl`
 * equality, which preserves scheme/host/port): an entry only counts as
 * own/refreshable if a fetched detailUrl would actually LAND on it. A
 * binding in any other spelling — the git host, `http:`, an explicit port
 * — is one the write path would also refuse, so classifying it own would
 * only spend a capped view slot (and part of the sweep budget) on a state
 * that can never be written. Such entries stay foreign-and-kept in the
 * backfill trim guard and unrefreshed (their pre-this-feature behavior).
 * This computes an identity shape; it never fabricates a binding URL.
 *
 * 日本語
 * このワークスペース自身のリポジトリについての、厳密な「同一 MR」判定: detailUrl は常に
 * `<Web ホスト>/<repoPath>/codereview/<グローバル ID>` であり、ここでの repoPath は origin の
 * 完全なグループパス（折りたたみ無し）なので、期待される形は厳密に定まる。比較は意図的に
 * サイドカーの書き込み経路と揃えている（`updateSessionPrStates` は `canonicalSessionPrUrl` の
 * 完全一致で照合し、スキーム/ホスト/ポートを保持する）: 取得した detailUrl が実際にその
 * エントリに「着地」する場合だけ、自リポジトリ分/更新可能とみなす。それ以外の表記
 * — git ホスト、`http:`、明示的なポート — のバインディングは書き込み経路でも拒否されるので、
 * 自リポジトリ分に分類しても、決して書き込めない状態のために上限付きの view 枠
 * （とスイープ予算の一部）を浪費するだけである。そうしたエントリは、バックフィルの刈り込み
 * ガードでは「他所のもの」として保持され、更新もされない（この機能導入前の挙動）。
 * この関数は同一性の形を計算するだけで、バインディング URL を捏造することはない。
 */
export function isAoneDetailUrlForRepo(
  repoPath: string,
  number: number,
  url: string,
): boolean {
  return (
    canonicalSessionPrUrl(url) ===
    canonicalSessionPrUrl(
      `https://${AONE_DETAIL_URL_HOST}/${repoPath}/codereview/${number}`,
    )
  );
}

// 【補足】a1 が返す構造化エラー（schemaVersion が 'a1.error/v1' のオブジェクト）かを判定する型ガード。
function isA1ErrorObject(
  value: unknown,
): value is { schemaVersion: string; message?: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>)['schemaVersion'] === 'a1.error/v1'
  );
}

// 【補足】exec のエラーから表示用メッセージを作る。kill された（タイムアウト）ならその旨、
// stderr があればそれ、無ければ Error の message。空白を 1 つに潰して上限文字数で切る。
function a1ErrorMessage(error: unknown): string {
  if ((error as { killed?: unknown } | null)?.killed === true) {
    return `a1 timed out after ${A1_TIMEOUT_MS / 1000}s`;
  }
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const raw =
    typeof stderr === 'string' && stderr.trim()
      ? stderr
      : error instanceof Error
        ? error.message
        : String(error);
  return raw.replace(/\s+/g, ' ').trim().slice(0, A1_ERROR_MESSAGE_MAX);
}

/** The version floor message mirrors review's ensureAoneAuthenticated. （バージョン下限のメッセージは review の ensureAoneAuthenticated に合わせている） */
// 【補足】a1 --version の出力を解析し、A1_MIN_VERSION 未満なら AoneCliUnavailableError を投げる。
// 解析できない場合は（フェイルオープンで）何もしない。
function assertA1Version(stdout: string): void {
  const triple = parseA1Version(stdout);
  const floor = parseA1Version(A1_MIN_VERSION);
  if (triple && floor && !a1VersionAtLeast(triple, floor)) {
    throw new AoneCliUnavailableError(
      `a1 ${A1_MIN_VERSION}+ is required (found ${stdout.trim().split('\n')[0]}); ` +
        'upgrade from https://code.alibaba-inc.com/aone/a1',
    );
  }
}

/**
 * Runs `a1 … --format json` and returns the parsed body. a1 answers some
 * errors with an `a1.error/v1` object at exit 0 and others at exit 1 with
 * the same object on stdout — the parsed shape, not the exit code, is the
 * error signal. No retry: the sweep/run re-attempts on its own schedule,
 * and one failed call must cost one timeout, not minutes.
 *
 * 日本語
 * `a1 … --format json` を実行し、パースした本体を返す。a1 はエラーの一部を終了コード 0 で
 * `a1.error/v1` オブジェクトとして返し、他は終了コード 1 で同じオブジェクトを stdout に出す —
 * エラーの合図は終了コードではなく、パースした形である。再試行はしない: スイープ/実行は自身の
 * スケジュールで再試行するので、1 回の失敗呼び出しのコストは数分ではなくタイムアウト 1 回分で
 * なければならない。
 * 【補足】ENOENT（実行ファイルが見つからない）は未インストールとして AoneCliUnavailableError。
 * `<T>` はジェネリクスで、戻り値は検証なしに T とみなす（`as T`）ので、呼び出し側で形を検証する。
 */
async function runA1Json<T>(args: string[]): Promise<T> {
  let stdout: string;
  try {
    ({ stdout } = await a1Exec([...args, '--format', 'json'], {
      timeout: A1_TIMEOUT_MS,
      maxBuffer: A1_MAX_BUFFER,
    }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new AoneCliUnavailableError(
        'a1 CLI not installed; install it and run `a1 auth login`',
      );
    }
    // Exit-1 errors carry the structured cause on stdout.
    // 終了コード 1 のエラーは、構造化された原因を stdout に持っている。
    // 【補足】内側の try では JSON.parse の失敗だけを握りつぶし、自分で投げた AoneCommandError は
    // そのまま外へ再送出する。
    const errorStdout = (error as { stdout?: unknown } | null)?.stdout;
    if (typeof errorStdout === 'string' && errorStdout.trim()) {
      try {
        const parsed: unknown = JSON.parse(errorStdout);
        if (isA1ErrorObject(parsed)) {
          throw new AoneCommandError(parsed.message || 'a1 command failed');
        }
      } catch (parseError) {
        if (parseError instanceof AoneCommandError) throw parseError;
      }
    }
    throw new AoneCommandError(a1ErrorMessage(error));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new AoneCommandError('a1 returned non-JSON output');
  }
  if (isA1ErrorObject(parsed)) {
    throw new AoneCommandError(parsed.message || 'a1 command failed');
  }
  return parsed as T;
}

// 【補足】a1 の利用可否を確認する（mr list/view の前に毎回呼ぶ）。成功が一度確認できれば以後は省略。
// 未インストールなら例外、バージョン不足なら assertA1Version() が例外、それ以外の失敗は素通し。
async function checkA1Available(): Promise<void> {
  if (a1AvailabilityVerified) return;
  let stdout: string;
  try {
    ({ stdout } = await a1Exec(['--version'], {
      timeout: A1_VERSION_TIMEOUT_MS,
    }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new AoneCliUnavailableError(
        'a1 CLI not installed; install it and run `a1 auth login`',
      );
    }
    // An unreadable version is not a hard blocker (review fails open too);
    // leave the flag unset so the next read re-probes — memoizing a FAILED
    // probe would silence the version floor for the daemon's lifetime.
    // バージョンが読めないことは決定的な障害ではない（review もフェイルオープンにしている）。
    // フラグは立てずに残し、次の読み取りで再プローブさせる — 失敗したプローブをメモ化すると、
    // デーモンの生存期間中ずっとバージョン下限のチェックが働かなくなる。
    return;
  }
  assertA1Version(stdout);
  a1AvailabilityVerified = true;
}

/** Exported for tests — the list-body parse stays testable without exec. （テスト用に export。exec 無しで一覧本体のパースをテストできるようにする） */
// 【補足】配列でなければエラー。要素のうち正の整数 id を持たないものは黙って読み飛ばす。
export function parseAoneMrListPage(raw: unknown): AoneMrListEntry[] {
  if (!Array.isArray(raw)) {
    throw new AoneCommandError('unexpected a1 mr list output');
  }
  const entries: AoneMrListEntry[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue;
    const v = item as Record<string, unknown>;
    if (
      typeof v['id'] !== 'number' ||
      !Number.isInteger(v['id']) ||
      v['id'] <= 0
    ) {
      continue;
    }
    entries.push({
      number: v['id'],
      headRefName:
        typeof v['sourceBranch'] === 'string' ? v['sourceBranch'] : '',
      state: mapAoneMrState(
        typeof v['state'] === 'string' ? v['state'] : undefined,
      ),
    });
  }
  return entries;
}

/**
 * Lists the workspace repo's MRs, newest-updated first, across sequential
 * pages. `--state` only filters opened (incl. reopened) / accepted / merged
 * — closed MRs are NOT listable, which the refresh sweep documents rather
 * than works around (a reopened MR reappears as opened and self-heals).
 *
 * 日本語
 * ワークスペースのリポジトリの MR を、更新が新しい順に、ページを順番にたどって一覧する。
 * `--state` で絞れるのは opened（reopened を含む）/ accepted / merged だけ — クローズ済みの MR は
 * 一覧できない。リフレッシュスイープはこれを回避せず仕様として文書化している（再オープンされた
 * MR は opened として再び現れ、自然に回復する）。
 * 【補足】ページ数（options.pages、最低 1）だけ順に取得し、ページの件数が固定ページサイズ未満なら
 * 最後のページとみなして打ち切る。各ページは await で逐次取得する（並列にしない）。
 */
export async function listAoneMergeRequests(
  repoPath: string,
  options: { state: 'opened' | 'merged'; pages: number },
): Promise<AoneMrListEntry[]> {
  await checkA1Available();
  const entries: AoneMrListEntry[] = [];
  const pages = Math.max(options.pages, 1);
  for (let page = 1; page <= pages; page++) {
    const parsed = await runA1Json<unknown>([
      'repo',
      'mr',
      'list',
      '--repo',
      repoPath,
      '--state',
      options.state,
      '--page',
      String(page),
    ]);
    const pageEntries = parseAoneMrListPage(parsed);
    entries.push(...pageEntries);
    if (Array.isArray(parsed) && parsed.length < AONE_MR_LIST_PAGE_SIZE) {
      break;
    }
  }
  return entries;
}

// Mirrors the sidecar reader's control-character rule (ESLint forbids
// control-char regexes).
// サイドカー読み取り側の制御文字ルールに合わせている（ESLint が制御文字を含む正規表現を禁止しているため、
// 正規表現ではなく文字コードで判定する）。
function hasControlCharacter(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}

/** Exported for tests — the view-body parse stays testable without exec. （テスト用に export。exec 無しで view 本体のパースをテストできるようにする） */
// 【補足】`{ mergeRequest: { detailUrl, state } }` 形式を期待する。detailUrl が http(s) で始まらない、
// 長すぎる、制御文字を含む場合は AoneCommandError（信頼できない入力の検証）。
export function parseAoneMrView(raw: unknown, id: number): AoneMrView {
  const mr =
    raw !== null && typeof raw === 'object'
      ? (raw as Record<string, unknown>)['mergeRequest']
      : undefined;
  if (mr === null || typeof mr !== 'object') {
    throw new AoneCommandError('unexpected a1 mr view output');
  }
  const v = mr as Record<string, unknown>;
  const url = typeof v['detailUrl'] === 'string' ? v['detailUrl'] : '';
  if (!/^https?:\/\//i.test(url)) {
    throw new AoneCommandError('a1 mr view returned no detailUrl');
  }
  // The detailUrl arrives from an a1 stdout this module treats as
  // untrusted, and it is about to be persisted into the sidecar — whose
  // reader rejects the ENTIRE list when one entry's URL exceeds the cap or
  // carries a control character. Refuse such a URL here so one malformed
  // answer degrades to "unresolved this run, retry next run" instead of
  // voiding every binding the sidecar holds (and clearing the surviving
  // badges live via the post-commit bridge sync). The control-character
  // guard also closes the audit-line forging hazard the cap comment names.
  // detailUrl は、このモジュールが信頼できないものとして扱う a1 の stdout から届き、これから
  // サイドカーに永続化される — そのサイドカーの読み取り側は、1 エントリでも URL が上限を超えるか
  // 制御文字を含むと、リスト全体を拒否する。そのような URL はここで拒否し、1 つの不正な応答が
  // 「今回は未解決、次回再試行」に縮退するようにする。さもないと、サイドカーが持つ全バインディングが
  // 無効になってしまう（コミット後のブリッジ同期によって、残っているバッジまでライブで消える）。
  // 制御文字のガードは、上限のコメントが挙げている監査ログ行の偽造（改行注入など）の危険も塞ぐ。
  if (url.length > SESSION_PR_URL_MAX_LENGTH) {
    throw new AoneCommandError('a1 mr view returned an oversized detailUrl');
  }
  if (hasControlCharacter(url)) {
    throw new AoneCommandError('a1 mr view returned a malformed detailUrl');
  }
  return {
    number: id,
    url,
    state: mapAoneMrState(
      typeof v['state'] === 'string' ? v['state'] : undefined,
    ),
  };
}

/**
 * Reads one MR's authoritative state + URL. The URL is the platform's
 * `detailUrl` — nested-group collapse makes Aone links non-assemblable from
 * owner/repo, so this call is the ONLY sanctioned URL source.
 *
 * 日本語
 * 1 つの MR の正式な状態と URL を読む。URL はプラットフォームの `detailUrl` — ネストした
 * グループの折りたたみがあるため、Aone のリンクは owner/repo から組み立てられない。よって
 * この呼び出しが唯一の正式な URL の入手元である。
 */
export async function viewAoneMergeRequest(
  repoPath: string,
  id: number,
): Promise<AoneMrView> {
  await checkA1Available();
  const parsed = await runA1Json<unknown>([
    'repo',
    'mr',
    'view',
    String(id),
    '--repo',
    repoPath,
  ]);
  return parseAoneMrView(parsed, id);
}

// 【補足】本番用のバックエンド実装。テストでは AoneMrBackend を満たす偽物に差し替える。
export const defaultAoneMrBackend: AoneMrBackend = {
  view: viewAoneMergeRequest,
};
