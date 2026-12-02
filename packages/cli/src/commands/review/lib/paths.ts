/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Centralised path constants and helpers for the `qwen review` subcommands.
// Review artifacts are relative to the project root; host-trusted state and
// user-private runtime preferences resolve through Storage. Use `path.join`
// rather than string concatenation so Windows backslashes are produced.
//
// 日本語
// `qwen review` サブコマンド群のパス定数とヘルパーを一箇所にまとめたもの。
// レビュー成果物はプロジェクトルートからの相対パスで、ホスト側で信頼される状態（trusted state）と
// ユーザー個人の実行時設定は Storage（~/.qwen 等）経由で解決する。Windows のバックスラッシュが
// 正しく生成されるよう、文字列連結ではなく `path.join` を使うこと。
//
// 【補足】このファイルの役割: レビュー用の作業ディレクトリ（`.qwen/tmp` 等）や worktree、生成ワークフロー
// スクリプト、リース・信頼状態ディレクトリのパス計算と、それらへの書き込み前の安全確認（シンボリックリンク
// 経由のリダイレクト攻撃の拒否）を担う。PR ブランチは攻撃者が制御し得るため、「コミットされた symlink で
// 書き込み先を外へ逸らす」攻撃への防御がこのファイルの大きなテーマ。
// 主な利用元: packages/cli/src/commands/review/ 配下の capture-local.ts, fetch-diff.ts, plan-diff.ts,
// submit.ts, emit-workflow.ts, cleanup.ts, agent-prompt.ts, scratch-tree.ts や
// packages/cli/src/services/review-worktree-lease.ts など。

import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { sanitizeFilenameComponent, Storage } from '@qwen-code/qwen-code-core';
import { getProjectHash } from '@qwen-code/qwen-code-core/utils/paths.js';
import { safeTarget } from '../../../utils/paths.js';
import { gitRaw } from './git.js';
import { inertText } from './inert-text.js';

/**
 * Classify a `--out` target BEFORE the command fetches anything: an empty /
 * whitespace-only path, or a path that resolves to an existing directory, is
 * a usage error. A directory target otherwise survives to `writeFileSync`,
 * dies EISDIR there — AFTER the fetches — and exit-codes as a runtime
 * failure instead of the repairable-invocation class the caller keys on.
 *
 * 日本語
 * コマンドが何かを取得（fetch）する「前」に `--out` の出力先を分類する: 空・空白のみのパス、または
 * 既存ディレクトリに解決されるパスは使い方の誤り（usage error）とする。そうしないとディレクトリ指定は
 * `writeFileSync` まで生き残り、そこで EISDIR で失敗する——取得処理の「後」に——ため、呼び出し側が
 * 判定に使う「起動方法を直せば済むエラー」ではなく実行時エラーとして終了コードが付いてしまう。
 *
 * 【補足】戻り値型 `asserts out is string` は TypeScript のアサーション関数（assertion function）。
 * 例外を投げずに戻れば、呼び出し元では以降 `out` が string 型に絞り込まれる（Java には無い仕組み）。
 * 使い方の誤りは TypeError で表し、呼び出し元（fetch-diff.ts, capture-local.ts など）が終了コードを
 * 分ける手掛かりにする。
 */
export function assertWritableOutPath(out: unknown): asserts out is string {
  // yargs hands a repeated `--out` over as an array and `--no-out` as
  // `false`: name the mistake, rather than `out.trim is not a function` — a
  // usage error worded like a crash.
  // 日本語
  // yargs は `--out` を繰り返すと配列で、`--no-out` だと `false` で渡してくる: クラッシュのような
  // 文言の使い方エラー（`out.trim is not a function`）ではなく、誤りの内容を名指しする。
  if (typeof out !== 'string') {
    throw new TypeError(
      Array.isArray(out)
        ? '--out must be given once, as a file path'
        : '--out must name a file path',
    );
  }
  if (out.trim() === '') {
    throw new TypeError('--out must name a file path');
  }
  // A trailing separator is the POSIX spelling of "this is a directory" —
  // `resolve` normalizes it away, so check the RAW value: otherwise a
  // not-yet-existing `--out /tmp/diffs/` slips past and gets written as a
  // FILE after the fetches (every POSIX peer refuses that argument).
  // 日本語
  // 末尾の区切り文字は POSIX で「これはディレクトリ」を表す書き方だ——`resolve` はそれを正規化で
  // 消してしまうので、生の値で確認する: そうしないと、まだ存在しない `--out /tmp/diffs/` が素通りし、
  // 取得後にファイルとして書かれてしまう（POSIX の他のツールはこの引数を拒否する）。
  if (/[/\\]$/.test(out.trim())) {
    throw new TypeError(`--out names a directory, not a file: ${out}`);
  }
  const resolved = resolve(out);
  if (existsSync(resolved) && statSync(resolved).isDirectory()) {
    throw new TypeError(`--out names a directory, not a file: ${out}`);
  }
}

// 【補足】レビューの作業用（スクラッチ）ディレクトリ。プロジェクトルート（=cwd）からの相対パス
// `.qwen/tmp`。PR ごとの worktree やサイドファイル（plan, diff 等）がここに置かれる。
export const REVIEW_TMP_DIR = join('.qwen', 'tmp');

/**
 * The retired in-workspace lease directory. New code never reads authority
 * from here, but local-diff still excludes residue left by an older build.
 *
 * 日本語
 * 廃止されたワークスペース内のリースディレクトリ。新しいコードはここから権限情報を読むことはないが、
 * 古いビルドが残した残骸を local-diff は引き続き diff 対象から除外する。
 */
export const RETIRED_REVIEW_LEASE_DIR = join('.qwen', 'review-leases');
// 【補足】以下 3 つ: REVIEW_TRUST_STATE_DIR はグローバル ~/.qwen 配下の信頼状態ディレクトリ名
// （reviewTrustStateDir() で使用）、REVIEWS_DIR はレビュー結果、REVIEW_CACHE_DIR はレビューキャッシュの
// プロジェクト内ディレクトリ。
export const REVIEW_TRUST_STATE_DIR = 'review-state';
export const REVIEWS_DIR = join('.qwen', 'reviews');
export const REVIEW_CACHE_DIR = join('.qwen', 'review-cache');

// 【補足】レビュー worktree（`<root>/.qwen/tmp/<name>`）の内側のパスが渡されても、最も外側の
// リポジトリルートを返す。`<sep>.qwen/tmp<sep>` が最初に現れる位置で切り詰める。
// 例: `/repo/.qwen/tmp/review-pr-1/sub` → `/repo`。含まなければ resolve 済みのパスをそのまま返す。
function outermostReviewRepositoryRoot(repositoryRoot: string): string {
  const resolved = resolve(repositoryRoot);
  const marker = `${sep}${REVIEW_TMP_DIR}${sep}`;
  const at = (resolved + sep).indexOf(marker);
  return at < 0 ? resolved : resolved.slice(0, at);
}

// 【補足】リポジトリルートを正規化する: 外側ルートへの切り詰め → realpath（symlink 解決）→
// もう一度外側ルートへの切り詰め。同じリポジトリに異なる綴りで到達しても同じダイジェストになるようにする。
// realpathSync.native は OS ネイティブの realpath を使う版。ENOENT 以外のエラーはそのまま投げる。
function canonicalReviewRepositoryRoot(repositoryRoot: string): string {
  let canonical = outermostReviewRepositoryRoot(repositoryRoot);
  try {
    canonical = realpathSync.native(canonical);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // Review repositories exist in production. Keeping the lexical fallback
    // makes this path helper side-effect free and lets the eventual lease
    // operation report the real filesystem error.
    // 日本語
    // 本番ではレビュー対象のリポジトリは存在する。字句上のパスへのフォールバックを残すことで、
    // このパスヘルパーを副作用なしに保ち、実際のファイルシステムエラーは後続のリース操作に報告させる。
  }
  // A caller may have reached a nested review worktree through a symlink
  // whose lexical spelling contains no `.qwen/tmp` segment. Re-apply the
  // boundary rule after canonicalization so that spelling still shares the
  // outer review's namespace.
  // 日本語
  // 呼び出し元が、字句上 `.qwen/tmp` セグメントを含まないシンボリックリンク経由で入れ子のレビュー
  // worktree に到達している可能性がある。正規化（canonicalization）後にも境界ルールを再適用し、
  // そうした書き方でも外側のレビューと同じ名前空間を共有させる。
  canonical = outermostReviewRepositoryRoot(canonical);
  return canonical;
}

/** Host-trusted review state, outside every repository workspace. （ホスト側で信頼されるレビュー状態。どのリポジトリのワークスペースの外にも置かれる。） */
// 【補足】`~/.qwen/review-state/<正規化ルートのハッシュ>` を返す。PR ブランチの内容が書き換えられない
// 場所に置くことで、リースや base-tree の信頼情報を改ざんから守る。
// 利用元: packages/cli/src/services/review-worktree-lease.ts, lib/base-tree-trust.ts。
export function reviewTrustStateDir(repositoryRoot: string): string {
  const digest = getProjectHash(canonicalReviewRepositoryRoot(repositoryRoot));
  return join(Storage.getGlobalQwenDir(), REVIEW_TRUST_STATE_DIR, digest);
}

/**
 * The outermost repository root encoded by a review worktree path. Derive it
 * from path geometry, never Git metadata inside the reviewed worktree.
 *
 * 日本語
 * レビュー worktree のパスが表す、最も外側のリポジトリルート。パスの形状から導出し、レビュー対象の
 * worktree 内の Git メタデータ（PR 側が細工し得る）からは決して導出しない。
 * 【補足】`<root>/.qwen/tmp/<name>` の形でなければ Error を投げる。利用元: lib/base-tree-trust.ts。
 */
export function reviewRepositoryRootForWorktree(worktree: string): string {
  const resolved = resolve(worktree);
  const marker = `${sep}${REVIEW_TMP_DIR}${sep}`;
  const at = resolved.indexOf(marker);
  if (at < 0) {
    throw new Error(
      `cannot place the base-tree trust artifact for ${worktree}: the ` +
        'worktree is not shaped like <root>/.qwen/tmp/<name>, so there is ' +
        'no host-side review directory to key it under',
    );
  }
  return resolved.slice(0, at);
}

/**
 * Where a generated review fan-out script has to live.
 *
 * Not a choice: `Workflow({scriptPath})` loads through
 * `readWorkflowFileSecurely`, which realpaths the file and accepts only the
 * two saved-workflow directories and the generated-scripts root,
 * `Storage.getGeneratedWorkflowsDir()` = `<projectDir>/workflows/generated`.
 * The saved directories are out: every `.js` in them is also a `/<name>`
 * slash command, and a review's fan-out has no business in the user's
 * command namespace. The generated root is reached through the same env the
 * harness exports for the transcript readers — `QWEN_CODE_PROJECT_DIR` is
 * `storage.getProjectDir()` of the session that will dispatch the script —
 * so the writer and the loader compute the same directory by construction.
 * Nested one level per session, so a session's scripts can be swept as a
 * unit and two sessions reviewing in one project never share a file.
 *
 * 日本語
 * 生成されたレビューのファンアウト（複数エージェントへの並列展開）スクリプトを置くべき場所。
 *
 * 選択の余地はない: `Workflow({scriptPath})` は `readWorkflowFileSecurely` 経由で読み込み、
 * それはファイルを realpath したうえで、保存済みワークフロー用の 2 つのディレクトリと、生成スクリプトの
 * ルート `Storage.getGeneratedWorkflowsDir()` = `<projectDir>/workflows/generated` だけを受け付ける。
 * 保存済みディレクトリは使えない: そこにある `.js` はすべて `/<name>` スラッシュコマンドにもなり、
 * レビューのファンアウトがユーザーのコマンド名前空間に入るべきではない。生成ルートには、ハーネスが
 * トランスクリプト読み取り用にエクスポートするのと同じ環境変数で到達する——`QWEN_CODE_PROJECT_DIR` は
 * スクリプトをディスパッチするセッションの `storage.getProjectDir()`——ので、書き手と読み込み側は
 * 構造上同じディレクトリを計算する。
 * セッションごとに 1 階層入れ子にするので、あるセッションのスクリプトをまとめて掃除でき、
 * 同じプロジェクトでレビュー中の 2 つのセッションがファイルを共有することはない。
 */
export const GENERATED_WORKFLOWS_SUBDIR = join('workflows', 'generated');

/** Subdirectory of the generated root that review scripts live under. （生成ルート配下でレビュースクリプトを置くサブディレクトリ。） */
export const REVIEW_WORKFLOWS_SUBDIR = 'review';

/** Filename prefix for generated fan-out scripts. （生成ファンアウトスクリプトのファイル名接頭辞。） */
export const REVIEW_WORKFLOW_PREFIX = 'qwen-review-';

/**
 * Why a generated script has nowhere to go. Never conflated with a bad plan:
 * the env contract is the harness's, not the caller's.
 *
 * 日本語
 * 生成スクリプトの置き場所が無いことを表すエラー。不正なプラン（plan）と混同しない:
 * 環境変数の契約はハーネス側の責任であり、呼び出し側のものではない。
 * 【補足】Error を継承しただけの専用クラス。呼び出し側は instanceof で区別して扱いを変えられる。
 */
export class GeneratedWorkflowDirUnavailableError extends Error {}

// 【補足】環境変数 QWEN_CODE_PROJECT_DIR（qwen セッション内でハーネスが設定する）を読む。
// 未設定・空なら GeneratedWorkflowDirUnavailableError を投げる。`?.trim()` はオプショナルチェーンで、
// 値が undefined なら trim() を呼ばずに undefined を返す。
function projectDirFromEnv(env: NodeJS.ProcessEnv): string {
  const projectDir = env['QWEN_CODE_PROJECT_DIR']?.trim();
  if (!projectDir) {
    throw new GeneratedWorkflowDirUnavailableError(
      'the CLI did not export QWEN_CODE_PROJECT_DIR, so there is no directory ' +
        'the Workflow tool would load a generated script from. Run this ' +
        'command from inside a qwen session.',
    );
  }
  return projectDir;
}

/**
 * The per-session directory name. The sanitized prefix keeps the directory
 * readable and swept by the same rules as the harness's transcript dirs,
 * but sanitizing is lossy — `sess.1` and `sess_1` both flatten to
 * `sess_1` — so the digest of the RAW id is what keeps two concurrent
 * sessions apart: without it they would select the same script target for
 * the same plan, and the later atomic rename would dispatch one session's
 * roster, rules, and worktree pin to the other.
 *
 * 日本語
 * セッションごとのディレクトリ名。サニタイズした接頭辞によってディレクトリ名を読みやすく保ち、
 * ハーネスのトランスクリプトディレクトリと同じ規則で掃除されるようにする。ただしサニタイズは
 * 情報を失う——`sess.1` と `sess_1` はどちらも `sess_1` になる——ので、2 つの並行セッションを
 * 区別するのは「生の」ID のダイジェストだ: それが無いと同じプランに対して同じスクリプト出力先を
 * 選んでしまい、後のアトミックなリネームで一方のセッションのロスター・ルール・worktree 固定が
 * もう一方に配信されてしまう。
 * 【補足】結果は `<サニタイズ済み ID>-<SHA-256 先頭 8 桁>`。
 */
function reviewSessionDirName(session: string): string {
  const digest = createHash('sha256').update(session).digest('hex').slice(0, 8);
  return `${sanitizeFilenameComponent(session)}-${digest}`;
}

/**
 * The directory this session's generated review scripts live in:
 * `$QWEN_CODE_PROJECT_DIR/workflows/generated/review/<session>`.
 *
 * Read from the environment, never from an argument, for the same reason the
 * transcript readers do: a path the model can choose is a path the model can
 * point somewhere the loader will refuse. The session component is sanitized
 * exactly as the harness sanitizes its transcript directory, so a session id
 * carrying a dot lands in a directory that exists.
 *
 * 日本語
 * このセッションの生成レビュースクリプトを置くディレクトリ:
 * `$QWEN_CODE_PROJECT_DIR/workflows/generated/review/<session>`。
 *
 * トランスクリプト読み取り側と同じ理由で、引数ではなく必ず環境変数から読む: モデルが選べるパスは、
 * モデルがローダーの拒否する場所へ向けられるパスでもある。セッション部分はハーネスがトランスクリプト
 * ディレクトリをサニタイズするのとまったく同じ方法でサニタイズされるので、ドットを含むセッション ID
 * でも実在するディレクトリに落ちる。
 * 【補足】QWEN_CODE_SESSION_ID が無い場合は `no-session` を使う。`env` 引数はテスト用に差し替え可能な
 * デフォルト引数（既定値は process.env）。
 */
export function reviewWorkflowsDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const session = env['QWEN_CODE_SESSION_ID']?.trim();
  return join(
    projectDirFromEnv(env),
    GENERATED_WORKFLOWS_SUBDIR,
    REVIEW_WORKFLOWS_SUBDIR,
    session ? reviewSessionDirName(session) : 'no-session',
  );
}

/**
 * The writer half of the loader's canonical-containment policy.
 * `readWorkflowFileSecurely` realpaths the script and refuses one outside
 * the trusted roots — and refuses a symlinked root outright — so a writer
 * that follows a link writes the script (embedding every review prompt)
 * where the loader will not read it, outside the root it was meant to stay
 * inside. Refuses a symlinked directory from the generated root down to the
 * session dir, creates the session dir, then proves the canonical session
 * dir stays under the canonical root. Call BEFORE building briefs or prompt
 * records: delivery evidence for a script that then has nowhere safe to go
 * would read to the coverage gate as a launched fan-out.
 *
 * 日本語
 * ローダー側の「正規パスでの包含（canonical-containment）ポリシー」の書き手側の片割れ。
 * `readWorkflowFileSecurely` はスクリプトを realpath し、信頼されたルートの外にあるものを拒否する
 * ——ルート自体が symlink ならそれも即拒否する——ので、リンクをたどる書き手は（全レビュープロンプトを
 * 埋め込んだ）スクリプトを、ローダーが読まない場所、つまり留まるべきルートの外に書いてしまう。
 * 生成ルートからセッションディレクトリまでの各ディレクトリが symlink なら拒否し、セッションディレクトリを
 * 作成し、正規化したセッションディレクトリが正規化したルートの配下にあることを確かめる。ブリーフや
 * プロンプト記録を作る「前」に呼ぶこと: 安全な置き場所が無いスクリプトの配信証跡が残ると、カバレッジ
 * ゲートはファンアウトが起動されたものと読んでしまう。
 *
 * 【補足】手順:
 *   1. root / root/review / セッションディレクトリ を上から順に lstat し、symlink なら Error
 *      （存在しない要素に達したらそこで打ち切り。以降は mkdir が実ディレクトリとして作る）
 *   2. mkdirSync(recursive) でセッションディレクトリを作成
 *   3. realpath 同士を比較し、ルート外に逃げていれば Error（チェック後の差し替え対策の再確認）
 * 呼び出し元: packages/cli/src/commands/review/emit-workflow.ts。
 */
export function ensureWritableReviewWorkflowsDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const projectDir = projectDirFromEnv(env);
  const dir = reviewWorkflowsDir(env);
  const root = join(projectDir, GENERATED_WORKFLOWS_SUBDIR);
  for (const component of [root, join(root, REVIEW_WORKFLOWS_SUBDIR), dir]) {
    let isLink = false;
    try {
      isLink = lstatSync(component).isSymbolicLink();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      break; // absent — the mkdir below creates it as a real directory （存在しない——下の mkdir が実ディレクトリとして作る）
    }
    if (isLink) {
      throw new Error(
        `refusing to write a generated review script through the symlinked ` +
          `directory '${component}' — it would land outside the ` +
          'generated-workflows root the Workflow loader trusts.',
      );
    }
  }
  mkdirSync(dir, { recursive: true });
  const realDir = realpathSync(dir);
  const realRoot = realpathSync(root);
  if (realDir !== realRoot && !realDir.startsWith(realRoot + sep)) {
    throw new Error(
      `refusing to write a generated review script: the canonical session ` +
        `directory '${realDir}' escapes the canonical generated-workflows ` +
        `root '${realRoot}'.`,
    );
  }
  return dir;
}

/**
 * The generated fan-out script for one plan.
 *
 * Both the canonical plan path and script content identify the file. A later
 * wave cannot overwrite a previous run's script while it is resumable.
 *
 * 日本語
 * 1 つのプランに対応する生成ファンアウトスクリプトのパス。
 *
 * 正規化したプランのパスとスクリプト内容の両方でファイルを識別する。後続の実行波（wave）が、
 * 再開可能な間に前回実行のスクリプトを上書きすることはない。
 * 【補足】ファイル名は `qwen-review-<プランパスの SHA-256 先頭 10 桁>-<内容の SHA-256 全桁>.js`。
 * 呼び出し元: emit-workflow.ts。
 */
export function reviewWorkflowScriptPath(
  planPath: string,
  script: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const resolved = resolve(planPath);
  // Canonicalize an EXISTING plan before hashing: macOS spells the same
  // file `/var/...` and `/private/var/...`, and the loader canonicalizes
  // with realpath too — hashing the raw spelling would name one plan two
  // scripts (and break the identity a relative vs absolute path must keep).
  // 日本語
  // ハッシュ化の前に、存在するプランを正規化する: macOS では同じファイルを `/var/...` とも
  // `/private/var/...` とも綴り、ローダーも realpath で正規化する——生の綴りをハッシュすると
  // 1 つのプランに 2 つのスクリプト名が付いてしまう（相対パスと絶対パスで保たれるべき同一性も壊れる）。
  let canonical = resolved;
  try {
    canonical = realpathSync(resolved);
  } catch {
    // Not on disk — nothing to canonicalize; the read fails on its own terms.
    // 日本語
    // ディスク上に無い——正規化するものは無い。読み込みは読み込み側の理由で失敗する。
  }
  const digest = createHash('sha256')
    .update(canonical)
    .digest('hex')
    .slice(0, 10);
  const contentDigest = createHash('sha256').update(script).digest('hex');
  return join(
    reviewWorkflowsDir(env),
    `${REVIEW_WORKFLOW_PREFIX}${digest}-${contentDigest}.js`,
  );
}

/**
 * Filename prefix for review-worktree lease files under the trusted review
 * state directory.
 * Lives here, not in `review-worktree-lease.ts`, because the review
 * workflow's cleanup sweep deletes leases by glob — the sweep pattern and
 * the lease writer must share one definition (the cleanup spec pins both).
 *
 * 日本語
 * 信頼されたレビュー状態ディレクトリ配下にある、レビュー worktree のリースファイルのファイル名接頭辞。
 * `review-worktree-lease.ts` ではなくここに置くのは、レビューワークフローの後片付け処理がリースを
 * glob で削除するためだ——掃除のパターンとリースの書き手は 1 つの定義を共有しなければならない
 * （cleanup の仕様が両方を固定している）。
 */
export const LEASE_PREFIX = 'qwen-review-lease-';

/**
 * Where `qwen review parse-args --out` writes its verdict (SKILL Step 0). A fixed,
 * conventional name so a capture command can read back the effort the parser
 * already resolved without the orchestrator threading the `--effort` value through
 * by hand — see `resolveEffort`.
 *
 * 日本語
 * `qwen review parse-args --out` が判定結果を書き出す場所（SKILL の Step 0）。固定の慣例的な名前に
 * することで、オーケストレーターが `--effort` の値を手で受け渡さなくても、キャプチャ系コマンドが
 * パーサーの解決済み effort（レビューの労力レベル）を読み戻せる——`resolveEffort`（lib/effort.ts）を参照。
 */
export const PARSE_ARGS_REPORT = join(
  REVIEW_TMP_DIR,
  'qwen-review-parse-args.json',
);

/** User-private path for the last effort explicitly typed in this project. （このプロジェクトで最後に明示入力された effort を保存する、ユーザー個人用のパス。） */
// 【補足】セッションのプロジェクトディレクトリ（sessionProjectDir）が与えられればそれを、無ければ
// Storage が計算する ~/.qwen 配下のプロジェクト用ディレクトリを使い、`review-last-effort` を付ける。
// リポジトリ内ではなくユーザー領域に置くので、PR ブランチから書き換えられない。呼び出し元: parse-args.ts。
export function lastReviewEffortPath(
  projectRoot: string,
  sessionProjectDir?: string,
): string {
  const owner = sessionProjectDir?.trim()
    ? resolve(sessionProjectDir)
    : new Storage(projectRoot).getProjectDir();
  return join(owner, 'review-last-effort');
}

/** Worktree path for a given PR review session. （指定 PR のレビュー用 worktree のパス。例: `.qwen/tmp/review-pr-123`。） */
export function worktreePath(prNumber: string | number): string {
  return join(REVIEW_TMP_DIR, `review-pr-${prNumber}`);
}

/**
 * The disposable worktree the test-efficacy probe runs in — a sibling of the
 * shared review worktree, discarded wholesale when the probe finishes (#6832).
 *
 * This returns an ABSOLUTE path. The probe drives `git worktree add`/
 * `remove` with the shared worktree as cwd, so a relative path would resolve
 * against that worktree, not the repo root, and land the probe tree nested
 * inside the tree it is meant to sit beside. Both call sites — the probe and
 * `cleanup.ts`'s stale-tree sweep — go through here so the `-probe` suffix and
 * this normalisation stay in one place; renaming the suffix in one file used to
 * silently stop the other from sweeping.
 *
 * 日本語
 * テスト有効性プローブ（test-efficacy probe）を実行する使い捨て worktree——共有レビュー worktree の
 * 兄弟ディレクトリで、プローブ終了時に丸ごと破棄される（#6832）。
 *
 * これは「絶対」パスを返す。プローブは共有 worktree を cwd にして `git worktree add`/`remove` を
 * 実行するので、相対パスだとリポジトリルートではなくその worktree 基準で解決され、横に並べるはずの
 * worktree の中にプローブ用ツリーが入れ子で作られてしまう。両方の呼び出し箇所——プローブと
 * `cleanup.ts` の古いツリーの掃除——がここを通るので、`-probe` 接尾辞とこの正規化は一箇所に保たれる。
 * かつては一方のファイルで接尾辞を変えると、もう一方が黙って掃除しなくなっていた。
 * 【補足】呼び出し元: test-efficacy.ts, cleanup.ts。
 */
export function probeWorktreePath(worktree: string): string {
  return `${resolve(worktree)}-probe`;
}

/**
 * The merge-base tree an A/B probe compares against — a second sibling of the
 * review worktree, holding the code as it stood *before* the PR.
 *
 * Absolute for the same reason as `probeWorktreePath`: `git worktree add` runs
 * with the review worktree as cwd, so a relative path would land the base tree
 * nested inside the tree it is meant to sit beside. Kept here beside its sibling
 * so `base-tree` and `cleanup.ts`'s sweep cannot drift apart on the suffix —
 * the failure mode that made the probe tree's helper shared in the first place.
 *
 * 日本語
 * A/B プローブが比較対象とするマージベースのツリー——レビュー worktree の 2 つ目の兄弟で、
 * PR 適用「前」のコードを保持する。
 *
 * `probeWorktreePath` と同じ理由で絶対パス: `git worktree add` はレビュー worktree を cwd にして
 * 実行されるので、相対パスだとベースツリーが横に並ぶはずのツリーの中に入れ子になる。兄弟関数の隣に
 * 置くことで、`base-tree` と `cleanup.ts` の掃除が接尾辞についてずれないようにする——そもそもプローブ
 * ツリーのヘルパーを共有化したきっかけとなった故障モードだ。
 * 【補足】呼び出し元: base-tree.ts, cleanup.ts。
 */
export function baseWorktreePath(worktree: string): string {
  return `${resolve(worktree)}-base`;
}

/**
 * The infix that marks a verifier's private scratch worktree. Private to this
 * module and reached through the two functions below, so the creator
 * (`scratch-tree`) and the sweeper (`cleanup.ts`, which can only match on the
 * prefix — the label half is per-agent and unknown to it) cannot drift apart on
 * it, the way the `-probe` suffix once did.
 *
 * 日本語
 * 検証エージェント（verifier）専用のスクラッチ worktree を示す中置文字列。このモジュール内に閉じ、
 * 下の 2 つの関数経由でのみ使うので、作成側（`scratch-tree`）と掃除側（`cleanup.ts`。ラベル部分は
 * エージェントごとで分からないため接頭辞でしか照合できない）が、かつての `-probe` 接尾辞のように
 * ずれることはない。
 */
const SCRATCH_INFIX = '-scratch-';

/**
 * A Step 4 verifier's own throwaway worktree — the tree its probes run in
 * (#9207).
 *
 * The review worktree is READ by concurrent agents for the whole run: the
 * pipelined loop launches round k's verifiers alongside round k+1's reverse
 * auditors, all pinned to that one tree by `working_dir`. A verifier that
 * writes a probe file there, or applies the one-line fix its flip-check needs,
 * is mutating a tree other agents are reading mid-review — measured live, an
 * auditor read a probe's mutant plus a leftover probe test and nearly filed a
 * Critical against residue no commit contains. Restoring afterwards does not
 * close it; the exposure is the window *during* the probe.
 *
 * So each verifier gets its own, and the LABEL is what keeps them apart: shards
 * of one round run concurrently too, and a shared scratch tree would just move
 * the same race one level down (shard B's probe editing the file shard A is
 * measuring). Callers pass their record key, which is already unique per role,
 * round and findings digest.
 *
 * Absolute, and for the same reason as {@link probeWorktreePath}: `git worktree
 * add` runs with the review worktree as cwd, so a relative path would land the
 * scratch tree *inside* the tree it is meant to sit beside — the one place it
 * must never be, since that is the tree it exists to keep clean.
 *
 * 日本語
 * Step 4 の検証エージェント自身の使い捨て worktree——そのプローブを実行するツリー（#9207）。
 *
 * レビュー worktree は実行中ずっと並行エージェントに「読まれて」いる: パイプライン化されたループは
 * ラウンド k の検証エージェントとラウンド k+1 の逆監査エージェントを同時に起動し、全員が
 * `working_dir` で同じツリーに固定されている。そこへプローブ用ファイルを書いたり、フリップチェックに
 * 必要な 1 行修正を当てたりする検証エージェントは、他のエージェントがレビュー途中で読んでいるツリーを
 * 書き換えていることになる——実際に計測された例では、監査エージェントがプローブの変異コードと残った
 * プローブテストを読み、どのコミットにも無い残骸に対して危うく Critical を起票しかけた。後で元に戻しても
 * 解決しない。問題はプローブ「中」の露出時間だ。
 *
 * そこで検証エージェントごとに専用ツリーを与え、両者を分けるのが LABEL だ: 1 ラウンド内のシャードも
 * 並行に動くので、スクラッチツリーを共有すると同じ競合を 1 段下に移すだけになる（シャード B のプローブが、
 * シャード A が計測中のファイルを編集する）。呼び出し側は自分のレコードキーを渡し、それは既にロール・
 * ラウンド・指摘ダイジェストごとに一意である。
 *
 * {@link probeWorktreePath} と同じ理由で絶対パス: `git worktree add` はレビュー worktree を cwd に
 * 実行されるので、相対パスだとスクラッチツリーが横に並ぶはずのツリーの「中」に作られる——それは
 * 決してあってはならない場所だ。そのツリーをきれいに保つためにこそスクラッチツリーが存在するのだから。
 * 【補足】結果は `<絶対パスの worktree>-scratch-<サニタイズ済みラベル>`。
 * 呼び出し元: scratch-tree.ts, agent-prompt.ts。
 */
export function scratchWorktreePath(worktree: string, label: string): string {
  const safe = scratchLabel(label);
  // A label that flattens to nothing would name the tree after the PREFIX
  // itself — one tree for every agent whose label happened to be unusable, and
  // a path `cleanup`'s prefix sweep matches as a whole family. Refusing is the
  // fail-closed direction: the caller (`scratch-tree`) turns this into an
  // `available: false` the verifier can act on.
  // 日本語
  // サニタイズで空になるラベルは、ツリーを接頭辞そのものの名前にしてしまう——ラベルがたまたま使えなかった
  // 全エージェントで 1 つのツリーを共有し、しかも `cleanup` の接頭辞掃除がファミリー全体として一致する
  // パスになる。拒否するのがフェイルクローズド（安全側に倒す）の方向だ: 呼び出し側（`scratch-tree`）は
  // これを検証エージェントが対処できる `available: false` に変換する。
  if (!safe) {
    throw new TypeError(
      `scratch label ${JSON.stringify(label)} keeps no path-safe character ` +
        '(A-Za-z0-9._-); a tree cannot be named for it',
    );
  }
  return `${resolve(worktree)}${SCRATCH_INFIX}${safe}`;
}

/**
 * The `<worktree>-scratch-` prefix every scratch tree of one review shares, so
 * `cleanup` can sweep a family whose members it cannot name.
 *
 * 日本語
 * 1 つのレビューのすべてのスクラッチツリーが共有する `<worktree>-scratch-` 接頭辞。これにより
 * `cleanup` は、個々の名前を知らないメンバーのファミリーをまとめて掃除できる。
 */
export function scratchWorktreePrefix(worktree: string): string {
  return `${resolve(worktree)}${SCRATCH_INFIX}`;
}

/**
 * A scratch label reduced to one safe path component.
 *
 * The label reaching this is a record key (`verify--round-2--<digest>`), but it
 * arrives over a CLI flag, so it is treated as untrusted: a `../` in it would
 * put the tree — and the `git worktree add` that creates it, and the sweep that
 * later deletes it — somewhere else entirely. Same flattening as
 * {@link safeTarget}, plus a length cap: the suffix rides on a path that is
 * already deep, and a 200-character label is how a `git worktree add` starts
 * failing with ENAMETOOLONG on the platforms with the shortest limits.
 *
 * Exported because the label makes one more journey the path does not:
 * `agent-prompt` writes it into a shell command inside the verifier's brief.
 * Sanitising there with this same function keeps the label shell-inert (no
 * quoting to get right, no metacharacter to reach a shell) AND keeps the brief
 * honest — the flag it shows is exactly the label the tree will be named for.
 *
 * Returns the empty string when nothing survives, and deliberately does NOT
 * substitute a default: `???` and `!!!` are two different labels that flatten
 * to nothing, and a shared default would put two shards in one tree — the race
 * the label exists to prevent, reached through the sanitiser.
 *
 * 日本語
 * 1 つの安全なパス要素にまで縮約したスクラッチラベル。
 *
 * ここに届くラベルはレコードキー（`verify--round-2--<digest>`）だが、CLI フラグ経由で来るので
 * 信頼できないものとして扱う: `../` が含まれると、ツリーも——それを作る `git worktree add` も、後で
 * 削除する掃除も——まったく別の場所に向いてしまう。{@link safeTarget} と同じ平坦化に加えて長さ上限を
 * 設ける: 接尾辞は既に深いパスに付くので、200 文字のラベルはパス長上限が最も短いプラットフォームで
 * `git worktree add` が ENAMETOOLONG で失敗し始める原因になる。
 *
 * エクスポートしているのは、ラベルがパスとは別にもう 1 つの経路を通るためだ: `agent-prompt` は
 * 検証エージェントのブリーフ内のシェルコマンドにラベルを書き込む。そこでも同じ関数でサニタイズする
 * ことで、ラベルをシェル的に無害（クォートの気遣い不要、メタ文字がシェルに届かない）に保ち、かつ
 * ブリーフを正直に保つ——表示されるフラグは、ツリーの名前に使われるラベルとまったく同じになる。
 *
 * 何も残らなければ空文字列を返し、意図的に既定値で置き換え「ない」: `???` と `!!!` は空に縮約される
 * 別々のラベルであり、共通の既定値を使うと 2 つのシャードが 1 つのツリーに入ってしまう——ラベルが
 * 防ぐために存在する競合に、サニタイザー経由で到達してしまう。
 *
 * 【補足】変換手順: (1) 英数字と `._-` 以外を `_` に、(2) 2 つ以上連続する `.` を `_` に（`..` 防止）、
 * (3) 先頭の `._-` を除去、(4) 64 文字に切り詰め。例: `../a b` → `__a_b` → `a_b`。
 */
export function scratchLabel(label: string): string {
  return (
    label
      .replace(/[^A-Za-z0-9._-]/g, '_')
      .replace(/\.\.+/g, '_')
      // Leading `.`/`_` would make a hidden directory; a leading `-` is worse
      // than cosmetic — the label is welded into `scratch-tree --label <it>`,
      // and yargs reads `-rm` as flags, so the command dies before it can
      // report while the brief still shows a label.
      // 日本語
      // 先頭の `.`/`_` は隠しディレクトリになってしまう。先頭の `-` は見た目の問題では済まない——
      // ラベルは `scratch-tree --label <ラベル>` に埋め込まれ、yargs は `-rm` をフラグとして読むので、
      // ブリーフにはラベルが表示されたまま、コマンドが報告前に異常終了してしまう。
      .replace(/^[._-]+/, '')
      .slice(0, 64)
  );
}

/** Local branch ref name for a fetched PR head. （取得した PR の head 用ローカルブランチ名。例: `qwen-review/pr-123`。） */
export function reviewBranch(prNumber: string | number): string {
  return `qwen-review/pr-${prNumber}`;
}

/**
 * Per-target side-file path (review JSON, PR context, presubmit report).
 *
 * Files live under `.qwen/tmp/` rather than the OS temp dir so the path is
 * stable across platforms (macOS's `os.tmpdir()` returns `/var/folders/...`,
 * not `/tmp` — using the project-local dir avoids that mismatch entirely)
 * and so they're scoped to the project rather than the user's whole machine.
 *
 * 日本語
 * レビュー対象（target）ごとのサイドファイルのパス（レビュー JSON、PR コンテキスト、事前チェック
 * レポート）。
 *
 * OS の一時ディレクトリではなく `.qwen/tmp/` に置くことで、パスがプラットフォーム間で安定する
 * （macOS の `os.tmpdir()` は `/tmp` ではなく `/var/folders/...` を返す——プロジェクト内ディレクトリを
 * 使えばその食い違いを丸ごと避けられる）。またマシン全体ではなくプロジェクト単位のスコープになる。
 * 【補足】例: tmpFile('123', 'review.json') → `.qwen/tmp/qwen-review-123-review.json`
 * （safeTarget は packages/cli/src/utils/paths.ts の、対象名をファイル名安全に変換する関数）。
 */
export function tmpFile(target: string, suffix: string): string {
  return join(REVIEW_TMP_DIR, `qwen-review-${safeTarget(target)}-${suffix}`);
}

/** Filename prefix used by `tmpFile`; useful for cleanup globbing. （`tmpFile` が使うファイル名接頭辞。後片付けの glob 照合に便利。） */
export function tmpPrefix(target: string): string {
  return `qwen-review-${safeTarget(target)}-`;
}

/**
 * Create `.qwen/tmp` for a review round, refusing to run through a link.
 *
 * Every side file a round writes lands there under a deterministic name —
 * the plan, the diff, the stop sidecar, the candidate, the worktree — and
 * the directory is in-repo, so a contributor branch can commit `.qwen` or
 * `.qwen/tmp` as a symlink (gitignore does not stop `git add -f`) and have
 * all of them land wherever it points, with the plan then read back from
 * there to orchestrate the round. Guarding the writers one at a time
 * re-created that class every round; the directory is where the round's own
 * writers are refused at once, and a redirected scratch directory is not a
 * round that can run. (The skill-args file the slash-command loader writes
 * before any of this runs has its own guard, and its own gap — issue #10974.)
 *
 * Checked by `lstat` on the two in-repo components, not by resolving the
 * whole chain: a symlink ABOVE the repository is the machine's, not the
 * workspace's, and refusing on it would refuse every review on a checkout
 * reached through a junction or a linked home directory. The same threat
 * one level down — a committed symlink at a deterministic FILE name inside
 * the directory (`qwen-review-local-diff.txt`), which a plain write follows,
 * or a committed SUBMODULE whose tree carries one — is what the tracked-entry
 * sweep refuses: nothing this review owns is ever tracked, so a tracked link
 * or gitlink under its scratch directory can only be a plant. Tracked REGULAR
 * files are left alone (the review overwrites them), which keeps a fixture
 * that `git add -A`s its whole tree runnable.
 *
 * Every subcommand that can be a round's FIRST writer into the directory
 * calls this (both captures, `parse-args --out`, `fetch-diff`, `plan-diff`,
 * `submit`'s receipts); the rest run after one of them in the same checkout.
 *
 * 日本語
 * レビューラウンド用に `.qwen/tmp` を作成する。リンク経由での実行は拒否する。
 *
 * ラウンドが書くすべてのサイドファイル——プラン、diff、停止サイドカー、候補、worktree——は決定的な
 * 名前でそこに置かれ、そのディレクトリはリポジトリ内にある。したがってコントリビューターのブランチが
 * `.qwen` や `.qwen/tmp` を symlink としてコミットすれば（gitignore は `git add -f` を止めない）、
 * それらすべてをリンク先に書かせ、さらにプランをそこから読み戻させてラウンドを操ることができる。
 * 書き手を 1 つずつ守るやり方ではラウンドのたびにこの種類の穴が再発した。ディレクトリこそ、ラウンド自身の
 * 書き手を一度に拒否できる場所であり、リダイレクトされたスクラッチディレクトリで実行できるラウンドは無い。
 * （スラッシュコマンドのローダーがこれより前に書く skill-args ファイルには独自のガードと独自の穴がある
 * ——issue #10974。）
 *
 * 判定はチェーン全体の解決ではなく、リポジトリ内の 2 要素への `lstat` で行う: リポジトリより「上」の
 * symlink はマシンのものでありワークスペースのものではない。それで拒否すると、ジャンクションやリンクされた
 * ホームディレクトリ経由で到達したチェックアウトでのレビューがすべて拒否されてしまう。1 階層下の同じ脅威
 * ——ディレクトリ内の決定的なファイル名（`qwen-review-local-diff.txt`）にコミットされた symlink（普通の
 * 書き込みはそれをたどる）、またはそれを含むツリーを持つコミット済みのサブモジュール——は、追跡エントリの
 * 走査（tracked-entry sweep）が拒否する: このレビューが所有するものは決して追跡されないので、スクラッチ
 * ディレクトリ配下の追跡済みリンクや gitlink は仕込まれたものでしかありえない。追跡済みの「通常」ファイルは
 * 放置する（レビューが上書きする）ので、ツリー全体を `git add -A` するフィクスチャも実行可能なままになる。
 *
 * ディレクトリへのラウンド「最初の」書き手になりうるサブコマンドはすべてこれを呼ぶ（両キャプチャ、
 * `parse-args --out`、`fetch-diff`、`plan-diff`、`submit` の受領記録）。残りは同じチェックアウトで
 * それらの後に実行される。
 *
 * 【補足】検査の 4 段階:
 *   1. `.qwen` と `.qwen/tmp` 自体が symlink なら拒否（lstat）
 *   2. `git ls-files -s -z` でインデックスを列挙し、スクラッチ配下に追跡された symlink（モード 120000）や
 *      gitlink（160000、サブモジュール）があれば拒否（worktree 名の gitlink だけは例外）
 *   3. ディスク上の symlink（未追跡含む）を roundOwnedLinkOnDisk() で探して拒否
 *   4. 問題なければ mkdirSync で `.qwen/tmp` を作成
 * 失敗はすべて例外（Error）で表し、メッセージ先頭に command 名を付ける。
 */
export function ensureReviewTmpDir(command: string): void {
  for (const dir of [dirname(REVIEW_TMP_DIR), REVIEW_TMP_DIR]) {
    let isLink = false;
    try {
      isLink = lstatSync(dir).isSymbolicLink();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      break; // absent — created below as a real directory （存在しない——下で実ディレクトリとして作る）
    }
    if (isLink) {
      throw new Error(
        `${command}: ${dir} is a symbolic link — every file this review ` +
          `writes (plan, diff, candidate, stop sidecar, worktree) would land ` +
          `wherever it points, and the plan would be read back from there. ` +
          `Refusing to run; nothing here can tell your own link from a ` +
          `committed one. If it is YOURS — this directory holds a full ` +
          `worktree per PR, so redirecting it onto other storage is a ` +
          `reasonable thing to have done — neither ${dirname(REVIEW_TMP_DIR)} ` +
          `nor ${REVIEW_TMP_DIR} can be one: redirect the checkout itself, ` +
          `or a directory the review never names.`,
      );
    }
  }
  // `-s` carries the mode; `120000` is a symlink entry. Filtered here rather
  // than by a pathspec: on a case-insensitive filesystem the plain write to
  // `.qwen/tmp/<name>` resolves through `.QWEN/tmp/<name>`, and a pathspec
  // spelt the way the review writes would miss the entry the write reaches
  // (pathspec magic that could fold case is switched off by an environment
  // this process does not control). The listing is git's own cwd subtree —
  // the same subtree `REVIEW_TMP_DIR` names, since both are cwd-relative, so
  // an entry this misses is one no write of this round can reach.
  // Raw and fail-closed: a listing sized past a buffer, or a git that could
  // not answer, must not read as "tracks nothing" — only a directory outside
  // any repository may pass, and every capture needs git for the diff.
  // A `160000` gitlink AT the scratch directory — or at `.qwen` — is refused
  // like a link: a committed submodule there is a real directory to `lstat`,
  // and the planted link then lives in the submodule's own tree, which this
  // index never lists, so the gitlink itself is the plant and no recursion
  // into it is needed.
  //
  // Below it, a gitlink is refused too — EXCEPT at the names the review
  // creates worktrees under, because `git add -A` in a checkout that does
  // not ignore `.qwen/tmp` records one of those as a gitlink with only a
  // hint. Refusing on that blocked every review in the checkout,
  // `parse-args` included, over the round's own scratch worktree — and
  // removing the worktree leaves the index entry behind, so the obvious
  // remedy did not clear it. Those names hide nothing: nothing this round
  // writes goes THROUGH one (its side files are `qwen-review-*` siblings),
  // and a submodule checked out where a worktree goes makes `git worktree
  // add` fail loudly rather than silently redirect. Every other name below
  // stays refused, because the round does write through some of them — the
  // per-target prompt-record directory above all.
  //
  // 日本語
  // `-s` でモードが付く。`120000` は symlink エントリ。pathspec ではなくここでフィルタするのは、
  // 大文字小文字を区別しないファイルシステムでは `.qwen/tmp/<name>` への普通の書き込みが
  // `.QWEN/tmp/<name>` を通って解決され、レビューが書く綴りの pathspec ではその書き込みが到達する
  // エントリを取りこぼすからだ（大文字小文字を畳み込める pathspec マジックは、このプロセスが制御できない
  // 環境変数で無効化されうる）。一覧は git 自身の cwd 配下のサブツリー——`REVIEW_TMP_DIR` が指すのと
  // 同じサブツリー（どちらも cwd 相対）——なので、ここで漏れるエントリはこのラウンドのどの書き込みも
  // 到達できないものだ。
  // 生のまま、フェイルクローズドで扱う: バッファを超えるサイズの一覧や、応答できなかった git を
  // 「何も追跡していない」と読んではならない——通ってよいのはリポジトリ外のディレクトリだけであり、
  // どのキャプチャも diff のために git を必要とする。
  // スクラッチディレクトリ自体——または `.qwen`——にある `160000` gitlink はリンクと同様に拒否する:
  // そこにコミットされたサブモジュールは `lstat` には実ディレクトリに見え、仕込まれたリンクはこの
  // インデックスが列挙しないサブモジュール自身のツリー内にあるので、gitlink そのものが仕込みであり、
  // その中へ再帰する必要はない。
  //
  // その配下の gitlink も拒否する——ただしレビューが worktree を作る名前は「除く」。`.qwen/tmp` を
  // ignore していないチェックアウトで `git add -A` すると、それらはヒント表示だけで gitlink として記録
  // されてしまうからだ。それで拒否すると、ラウンド自身のスクラッチ worktree のせいでそのチェックアウトの
  // すべてのレビューが（`parse-args` も含め）止まり、しかも worktree を削除してもインデックスのエントリは
  // 残るので、自然な対処では解消しなかった。それらの名前は何も隠さない: このラウンドが書くものはそれらを
  // 「通って」いかない（サイドファイルは `qwen-review-*` という兄弟）し、worktree の置き場所に
  // チェックアウトされたサブモジュールは、黙ってリダイレクトされるのではなく `git worktree add` を
  // 派手に失敗させる。それ以外の配下の名前はすべて拒否のまま——ラウンドはその一部を通って書き込むから
  // だ。とりわけ対象ごとのプロンプト記録ディレクトリがそうだ。
  //
  // 【補足】`git ls-files -s -z` の各エントリは `<mode> <object> <stage>\t<path>` 形式で NUL 区切り。
  // 例: `120000 abcd... 0\t.qwen/tmp/x`。
  let listing: string;
  try {
    listing = gitRaw('ls-files', '-s', '-z').toString('utf8');
  } catch (err) {
    // Decided WITHOUT asking git again: a git that could not list the index
    // is one that cannot say whether this is a repository either, and
    // reading its silence as "not one" let a checkout with git off PATH, or
    // refused by dubious ownership, write through the very link the listing
    // would have named. The `.git` entry git's own discovery walks to is the
    // witness instead.
    // 日本語
    // git に再度問い合わせ「ずに」判定する: インデックスを列挙できなかった git は、ここがリポジトリか
    // どうかも答えられない。その沈黙を「リポジトリではない」と読むと、git が PATH に無いチェックアウトや
    // dubious ownership（所有者不一致）で拒否されたチェックアウトが、まさに一覧が名指ししたはずの
    // リンクを通して書き込めてしまった。代わりに、git 自身の探索がたどる `.git` エントリを証拠にする。
    if (insideRepository()) {
      throw new Error(
        `${command}: could not list the tracked entries under ` +
          // Uncapped past the default: git's own remedy rides this message
          // (`fatal: detected dubious ownership … git config --global
          // --add safe.directory <path>`), and the 200-char default clips
          // it mid-command on a long checkout path — an operator told
          // there is a fix but not what it is.
          // 日本語
          // 既定の上限を超えて許可する: このメッセージには git 自身の対処法（`fatal: detected dubious
          // ownership … git config --global --add safe.directory <path>`）が載っており、既定の
          // 200 文字上限では長いチェックアウトパスのときにコマンドの途中で切れてしまう——運用者は
          // 「対処法がある」とは知らされても中身が分からない。
          `${REVIEW_TMP_DIR} (${inertText((err as Error).message, 2000)}) — ` +
          `refusing to run rather than write through a link the listing ` +
          `might have named. Lightweight mode (\`fetch-diff\`) is the one ` +
          `flow that could otherwise proceed without git; every other one ` +
          `needs it for the diff itself.`,
      );
    }
    listing = '';
  }
  // 【補足】スクラッチディレクトリ（`.qwen/tmp`、git 形式の `/` 区切り・小文字化）に関係する
  // 「仕込まれた」エントリを探す。判定:
  //   - symlink（120000）でも gitlink（160000）でもないものは無視
  //   - `.qwen` または `.qwen/tmp` そのものなら即該当
  //   - `.qwen/tmp/` 配下でなければ無視
  //   - 配下の symlink は常に該当、gitlink は worktree 名（isReviewWorktreeName）以外なら該当
  const scratch = REVIEW_TMP_DIR.split(sep).join('/').toLowerCase();
  const planted = listing.split('\0').find((entry) => {
    const gitlink = entry.startsWith('160000 ');
    if (!entry.startsWith('120000 ') && !gitlink) return false;
    const path = entry.slice(entry.indexOf('\t') + 1).toLowerCase();
    if (path === dirname(scratch) || path === scratch) return true;
    if (!path.startsWith(`${scratch}/`)) return false;
    return !gitlink || !isReviewWorktreeName(path.slice(scratch.length + 1));
  });
  if (planted !== undefined) {
    const path = planted.slice(planted.indexOf('\t') + 1);
    const what = planted.startsWith('160000 ')
      ? 'a submodule'
      : 'a symbolic link';
    throw new Error(
      `${command}: the workspace tracks ${what} at ${inertText(path)} — on ` +
        `the scratch directory ${REVIEW_TMP_DIR} or a path through it — and ` +
        `a plain write to that name would follow it out of the tree. ` +
        `Refusing to run; remove it from the index AND the working tree ` +
        `(\`git rm -f -- <path>\`) and retry.`,
    );
  }
  const onDisk = roundOwnedLinkOnDisk(command);
  if (onDisk !== null) {
    throw new Error(
      `${command}: ${inertText(onDisk)} is a symbolic link on disk, at a ` +
        `name this review writes — a plain write to it would follow the ` +
        `link out of the tree. Refusing to run; delete the link and retry.`,
    );
  }
  mkdirSync(REVIEW_TMP_DIR, { recursive: true });
}

/**
 * A symbolic link at a name the round writes through, found by `lstat` on
 * the DISK — tracked or not. The index sweep above cannot be the whole
 * answer, because the write follows what is on disk, not what is tracked:
 * its own remedy for a tracked link used to be "untrack it", and
 * `git rm --cached` removes only the index entry, so following it passed
 * the sweep while the link stayed where every plain `writeFileSync` of the
 * round follows it (R10-3). `.qwen/*` is gitignored, so nothing else ever
 * shows the surviving link to anyone.
 *
 * Keyed on `isSymbolicLink()`, never on mere existence: the round's side
 * files and worktrees are real files and directories that legitimately
 * exist from the last round. Two name classes, because the directory is
 * shared (the skill-args file, a model's intermediates): every
 * `qwen-review-*` entry, walked in full — side files, and the per-target
 * directories the round writes INTO, where a link one level down is the
 * same redirect — and the worktree names, checked at their own entry only:
 * inside a worktree the links are the checkout's own (`node_modules`), and
 * a redirected worktree root is the one that matters. Case-folded like the
 * index sweep, for the same case-insensitive filesystem.
 *
 * The directory is shared by concurrent reviews, so an entry listed a moment
 * ago can be gone (another target's `cleanup`) or replaced by a file: that
 * is "nothing here", not a failure. Any other listing error refuses under
 * the command's name — a directory this cannot list is one it cannot clear.
 *
 * 日本語
 * ラウンドが書き込みで通る名前にあるシンボリックリンクを、追跡の有無を問わず「ディスク上」の `lstat` で
 * 見つける。上のインデックス走査だけでは不十分だ。書き込みが従うのは追跡状態ではなくディスク上の実体
 * だからだ: 追跡済みリンクに対する以前の対処法は「追跡を外せ」だったが、`git rm --cached` は
 * インデックスのエントリだけを消すので、それに従うと走査は通るのに、リンクはラウンドの普通の
 * `writeFileSync` がすべてたどる場所に残ったままだった（R10-3）。`.qwen/*` は gitignore されている
 * ので、残ったリンクを誰かに見せるものは他に何も無い。
 *
 * 単なる存在ではなく `isSymbolicLink()` で判定する: ラウンドのサイドファイルや worktree は前回の
 * ラウンドから正当に存在する実ファイル・実ディレクトリだからだ。名前は 2 種類に分ける。ディレクトリは
 * 共有されている（skill-args ファイル、モデルの中間ファイル）からだ: すべての `qwen-review-*` エントリは
 * 全体を走査する——サイドファイルと、ラウンドが「中に」書き込む対象ごとのディレクトリで、1 階層下の
 * リンクも同じリダイレクトになる——一方、worktree 名はそのエントリ自体だけを確認する: worktree の中の
 * リンクはチェックアウト自身のもの（`node_modules`）であり、問題になるのはリダイレクトされた worktree
 * ルートのほうだ。大文字小文字を区別しないファイルシステム対策として、インデックス走査と同様に小文字化
 * して比較する。
 *
 * ディレクトリは並行するレビューで共有されるので、少し前に列挙したエントリが消えている（別対象の
 * `cleanup`）か、ファイルに置き換わっていることがある: それは「何も無い」であって失敗ではない。それ以外の
 * 列挙エラーはコマンド名付きで拒否する——列挙できないディレクトリは安全と判断できないディレクトリだ。
 *
 * 【補足】戻り値: 見つかった symlink のパス、無ければ null。`list` と `walk` は関数内で定義した
 * アロー関数（クロージャ）で、`walk` は深さ優先で再帰的に最初の symlink を探す。
 * `readdirSync(..., { withFileTypes: true })` は名前だけでなく Dirent（種別情報付き）を返し、
 * Dirent.isSymbolicLink() はリンクをたどらずにエントリ自体の種別を返す。
 */
function roundOwnedLinkOnDisk(command: string): string | null {
  const list = (dir: string) => {
    try {
      return readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return [];
      throw new Error(
        `${command}: could not list ${inertText(dir)} ` +
          `(${inertText((err as Error).message)}) — refusing to run rather ` +
          `than write through a link the listing might have named.`,
      );
    }
  };
  const walk = (dir: string): string | null => {
    for (const entry of list(dir)) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) return path;
      if (entry.isDirectory()) {
        const hit = walk(path);
        if (hit !== null) return hit;
      }
    }
    return null;
  };
  for (const entry of list(REVIEW_TMP_DIR)) {
    const path = join(REVIEW_TMP_DIR, entry.name);
    const name = entry.name.toLowerCase();
    if (name.startsWith('qwen-review-')) {
      if (entry.isSymbolicLink()) return path;
      if (entry.isDirectory()) {
        const hit = walk(path);
        if (hit !== null) return hit;
      }
    } else if (isReviewWorktreeName(name) && entry.isSymbolicLink()) {
      return path;
    }
  }
  return null;
}

/**
 * `message` under `command`'s prefix — once. `ensureReviewTmpDir` names its
 * command in the refusal itself, because most of its callers let the throw
 * reach the CLI's top level, which adds nothing. A handler that catches and
 * prefixes every message (`capture-local`, `plan-diff`, `fetch-diff`) would
 * print that one as `plan-diff: plan-diff: …`.
 *
 * 日本語
 * `message` に `command` の接頭辞を付ける——ただし 1 回だけ。`ensureReviewTmpDir` は拒否メッセージ
 * 自体にコマンド名を含める。呼び出し元の多くは例外を CLI の最上位までそのまま届け、そこでは何も
 * 付け足されないからだ。一方、すべてのメッセージを捕まえて接頭辞を付けるハンドラー（`capture-local`、
 * `plan-diff`、`fetch-diff`）だと、`plan-diff: plan-diff: …` のように二重に表示されてしまう。
 */
export function commandPrefixed(command: string, message: string): string {
  const prefix = `${command}: `;
  return message.startsWith(prefix) ? message : `${prefix}${message}`;
}

/**
 * Whether an `--out` the caller chose lands in the review's scratch
 * directory, and so needs `ensureReviewTmpDir` before it is written.
 *
 * One copy, because the three commands whose `--out` decides this
 * (`parse-args`, `fetch-diff`, `plan-diff`) are the call sites the guarded-set
 * inventory cannot see — it keys on the shared path helpers, and a caller's
 * own `--out` names the directory without touching one. Three hand-copied
 * predicates would drift with nothing to catch it.
 *
 * Case-folded, like the guard's own index sweep and for its reason: on a
 * case-insensitive filesystem `--out .QWEN/tmp/x` reaches the very directory
 * the guard is about to check. That over-matches on a case-sensitive one,
 * where `.QWEN/tmp` is a different directory — in the safe direction, since
 * the answer only decides whether to CHECK.
 *
 * 日本語
 * 呼び出し側が選んだ `--out` がレビューのスクラッチディレクトリ内に書き込むか、つまり書き込み前に
 * `ensureReviewTmpDir` が必要かどうか。
 *
 * 1 箇所にまとめるのは、`--out` でこれが決まる 3 つのコマンド（`parse-args`、`fetch-diff`、
 * `plan-diff`）が、ガード対象の棚卸し（guarded-set inventory）から見えない呼び出し箇所だからだ——
 * 棚卸しは共有パスヘルパーをキーにしており、呼び出し側自身の `--out` はヘルパーに触れずにディレクトリを
 * 指してしまう。手でコピーした 3 つの判定式は、検出されないままずれていくだろう。
 *
 * ガード自身のインデックス走査と同じ理由で小文字化して比較する: 大文字小文字を区別しないファイル
 * システムでは `--out .QWEN/tmp/x` はまさにガードが確認しようとしているディレクトリに到達する。区別する
 * ファイルシステムでは `.QWEN/tmp` は別のディレクトリなので過剰一致になるが、答えは「確認するかどうか」
 * を決めるだけなので安全側の誤りである。
 */
export function writesIntoReviewTmp(out: string): boolean {
  const scratch = resolve(REVIEW_TMP_DIR).toLowerCase();
  const target = resolve(out).toLowerCase();
  return target === scratch || target.startsWith(scratch + sep);
}

/**
 * Whether `name` is a path the review creates a git WORKTREE at, relative to
 * the scratch directory — `review-pr-<n>` and the probe, base and scratch
 * trees derived from it (`worktreePath` and its siblings). Those are the
 * only names `git add -A` can record as a gitlink without anyone planting
 * one, and nothing this round writes resolves through them.
 *
 * 日本語
 * `name`（スクラッチディレクトリからの相対パス）が、レビューが git WORKTREE を作るパスかどうか——
 * `review-pr-<n>` と、そこから派生する probe・base・scratch ツリー（`worktreePath` とその兄弟関数）。
 * これらは誰かが仕込まなくても `git add -A` が gitlink として記録しうる唯一の名前であり、このラウンドが
 * 書くものがそれらを通って解決されることはない。
 */
function isReviewWorktreeName(name: string): boolean {
  // `[^/]*`, not `.*`: the argument is about names `git add -A` records as
  // a single gitlink, and a real scratch tree carries its own `.git`, so it
  // is recorded at its own name and never as something nested below it.
  // 日本語
  // `.*` ではなく `[^/]*`: ここで扱うのは `git add -A` が 1 つの gitlink として記録する名前であり、
  // 実際のスクラッチツリーは自前の `.git` を持つので、自分の名前で記録され、その配下に入れ子のものと
  // して記録されることはない。
  // 【補足】一致例: `review-pr-12`, `review-pr-12-probe`, `review-pr-12-base`, `review-pr-12-scratch-x`。
  return /^review-pr-\d+(-probe|-base|-scratch-[^/]*)?$/.test(name);
}

/**
 * Whether the cwd is inside a repository, by git's own discovery rule — a
 * `.git` entry (directory or file) at the cwd or any ancestor — decided
 * without running git, for the branch where git could not answer.
 *
 * 日本語
 * cwd がリポジトリ内にあるかを、git 自身の探索規則——cwd またはその祖先に `.git` エントリ
 * （ディレクトリまたはファイル）があるか——で判定する。git が答えられなかった分岐用なので git は実行しない。
 * 【補足】`for (;;)` は無限ループ。ルート（親が自分自身）に達したら false で抜ける。
 */
function insideRepository(): boolean {
  let dir = resolve('.');
  for (;;) {
    if (existsSync(join(dir, '.git'))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * A PR-controlled path, flattened for display inside a brief, a prompt, or a
 * terminal line. The brief is the file the agent is told is the whole of its
 * instructions — a git path can legally contain newlines, and a newline inside
 * an interpolated path would let PR content open its own Markdown line there.
 * Functional arguments (the `read_file` path) are JSON-quoted instead, which
 * both survives the newline and remains the parseable single-line form the
 * transcripts checks read.
 *
 * Lives here, not in `agent-prompt.ts`, because residue paths reach two more
 * sinks the same way: `scratch-tree`'s verifier-facing note and the
 * orchestrator's stderr warning. Both render paths that git reports verbatim
 * (the residue probe reads the NUL format precisely so names arrive intact),
 * so both need the same flattening — a control sequence in a filename must not
 * reach a terminal from any of the three.
 *
 * 日本語
 * PR が制御するパスを、ブリーフ・プロンプト・端末の 1 行の中で表示するために平坦化したもの。
 * ブリーフはエージェントが「これが指示のすべて」と告げられるファイルだ——git のパスには合法的に
 * 改行を含められ、埋め込んだパス内の改行は PR の内容にそこで独自の Markdown 行を開かせてしまう
 * （プロンプトインジェクション）。機能的な引数（`read_file` のパス）は代わりに JSON でクォートする。
 * それなら改行があっても壊れず、トランスクリプト検査が読む 1 行の解析可能な形式も保てる。
 *
 * `agent-prompt.ts` ではなくここに置くのは、残骸（residue）のパスが同じ方法でさらに 2 つの出力先に
 * 届くためだ: `scratch-tree` の検証エージェント向けメモと、オーケストレーターの stderr 警告。どちらも
 * git が報告したパスをそのまま表示する（残骸プローブは名前を壊さず受け取るために NUL 区切り形式を
 * 読む）ので、どちらにも同じ平坦化が必要だ——ファイル名中の制御シーケンスは 3 つのどこからも端末に
 * 届いてはならない。
 */
export function inertPath(p: string): string {
  // `\p{Cc}` covers every control character (newlines, tabs, ESC — a terminal
  // control sequence in a filename must not reach a terminal either); `\p{Cf}`
  // covers the INVISIBLE ones that survive it — bidi overrides and isolates
  // (U+202A-202E, U+2066-2069) can reverse the rendering of the rest of the
  // line, and zero-width joiners and the BOM hide characters inside a path a
  // reader is being asked to judge; `\p{Zl}`/`\p{Zp}` are the line and
  // paragraph separators, which open a new line in the Markdown the same way a
  // newline does. U+2500 is the roster separator glyph, and the backtick would
  // close the Markdown code span these paths are rendered inside, letting the
  // tail of a filename run as markup in the file the agent treats as
  // authoritative.
  // 日本語
  // `\p{Cc}` はすべての制御文字（改行、タブ、ESC——ファイル名中の端末制御シーケンスも端末に届いては
  // ならない）を、`\p{Cf}` はそれをすり抜ける「不可視」の文字を対象にする——双方向テキスト制御の
  // オーバーライドやアイソレート（U+202A-202E, U+2066-2069）は行の残りの表示順を逆転でき、ゼロ幅
  // 結合子や BOM は読み手が判断を求められているパスの中に文字を隠せる。`\p{Zl}`/`\p{Zp}` は行区切りと
  // 段落区切りで、改行と同じく Markdown に新しい行を開く。U+2500 はロスター（担当表）の区切り記号、
  // バッククォートはこれらのパスを囲む Markdown のコードスパンを閉じてしまい、エージェントが正とみなす
  // ファイルの中でファイル名の後半をマークアップとして解釈させてしまう。
  // 【補足】`u` フラグで Unicode プロパティエスケープ `\p{...}` が使える。該当文字の連続を空白 1 つに置換する。
  return p.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u2500`]+/gu, ' ');
}

/**
 * `realpathSync(p)`, or the same answer for a path whose leaf does not exist
 * yet: resolve the deepest ancestor that does, then re-append what was walked
 * past. A path with no existing ancestor at all (an unreachable mount, a
 * hostile chain) comes back untouched — the caller's containment check still
 * rules on it, and refusing to name it at all would fail reviews that work.
 *
 * 日本語
 * `realpathSync(p)`、または末端がまだ存在しないパスに対しても同じ答え: 存在する最も深い祖先を解決し、
 * たどってきた残りを付け直す。存在する祖先がまったく無いパス（到達不能なマウント、敵対的なチェーン）は
 * そのまま返す——呼び出し側の包含チェックが判定するし、名前を付けること自体を拒否すると、本来動く
 * レビューまで失敗させてしまう。
 * 【補足】例: `/tmp/repo/new/file.ts`（new/ が未作成、/tmp は /private/tmp への symlink）→
 * realpath('/tmp/repo') = `/private/tmp/repo` に `new/file.ts` を付け直して返す。
 */
function canonicalise(abs: string): string {
  const walked: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = realpathSync(cur);
      return walked.length === 0 ? real : join(real, ...walked.reverse());
    } catch {
      const parent = resolve(cur, '..');
      // `resolve('/', '..')` is `/`: the root is its own parent, so this is
      // the termination condition, not a step.
      // 日本語
      // `resolve('/', '..')` は `/`: ルートは自分自身が親なので、これは 1 ステップではなく終了条件だ。
      if (parent === cur) return abs;
      // Strip only THIS platform's separators: `\` is a legal POSIX
      // filename byte (this PR's own `notes\` fixtures insist on it), and
      // the two-class strip corrupted a leaf like `\link` into `link` on
      // the walk-up — the capture then diffed a different name and the real
      // file dropped mutely (R23: dangling `\link` at the repo root is the
      // end-to-end shape, since only a realpath FAILURE reaches this walk).
      // 日本語
      // 「この」プラットフォームの区切り文字だけを除去する: `\` は POSIX では合法なファイル名のバイト
      // （この PR 自身の `notes\` フィクスチャがそれを前提にしている）であり、2 種類の区切りを除去する
      // 実装では、上へたどる途中で `\link` のような末端が `link` に壊れていた——その結果キャプチャは
      // 別の名前で diff を取り、本物のファイルが黙って落ちた（R23: リポジトリルートの壊れた `\link` が
      // エンドツーエンドでの形。このたどり処理に来るのは realpath が「失敗」した場合だけなので）。
      walked.push(
        cur.slice(parent.length).replace(sep === '/' ? /^\/+/ : /^[\\/]+/, ''),
      );
      cur = parent;
    }
  }
}

/**
 * Where a user-supplied path sits relative to the repository root — the ONE
 * answer both the parent's artifact pin and the child's capture must read.
 *
 * `qwen review run <file>` pins the artifact name it polls for from this, and
 * `capture-local --file` scopes the diff from it. When the two spell the same
 * file differently the parent polls a name no child ever writes: the review
 * runs, posts, and then reports "no composed verdict was produced". They drifted
 * once already, and the two corners below are why one call site cannot be
 * trusted to re-derive it.
 *
 * `resolve` does not follow symlinks while `rev-parse --show-toplevel` returns
 * the CANONICAL root — on macOS `/tmp` is a symlink to `/private/tmp`, so a
 * path typed under `/tmp` relativises against a root sharing no prefix with it
 * and comes back as a `..` walk out of a repository it is plainly inside.
 * `realpathSync` throws on a path not on disk yet, which a reviewed file may
 * legitimately be (a brand-new untracked file is exactly that feature's
 * subject) — so the canonicalisation resolves the nearest ancestor that DOES
 * exist and re-appends the rest, which is what makes the symlinked prefix and
 * the not-yet-created file hold at the same time rather than one at a time.
 *
 * And `rel.startsWith('..')` is not the containment check it looks like: a
 * file called `..foo.ts` at the repository root relativises to `..foo.ts` and
 * would be read as having escaped. What escapes is `..` itself, a path whose
 * FIRST SEGMENT is `..`, or an absolute one (no relative spelling exists).
 *
 * 日本語
 * ユーザーが指定したパスが、リポジトリルートから見てどこにあるか——親プロセスの成果物の固定（pin）と
 * 子プロセスのキャプチャの両方が読まなければならない「唯一の」答え。
 *
 * `qwen review run <file>` はこれをもとにポーリングする成果物名を固定し、`capture-local --file` は
 * これをもとに diff の範囲を決める。両者が同じファイルを別々に綴ると、親はどの子も書かない名前を
 * ポーリングすることになる: レビューは実行され、投稿までされ、そのうえで「合成された判定が生成
 * されなかった」と報告する。両者は一度実際にずれたことがあり、下の 2 つのコーナーケースが、1 つの
 * 呼び出し箇所に再導出を任せられない理由だ。
 *
 * `resolve` は symlink をたどらないが、`rev-parse --show-toplevel` は「正規化された」ルートを返す——
 * macOS では `/tmp` は `/private/tmp` への symlink なので、`/tmp` 配下で入力したパスは接頭辞を
 * まったく共有しないルートに対して相対化され、明らかに中にあるリポジトリから `..` で抜け出すパスとして
 * 返ってくる。`realpathSync` はまだディスク上に無いパスで例外を投げるが、レビュー対象ファイルが正当に
 * そうであることはある（新規の未追跡ファイルはまさにその機能の対象だ）——そのため正規化では、存在する
 * 最も近い祖先を解決して残りを付け直す。これにより、symlink を含む接頭辞と未作成ファイルの両方が、
 * どちらか一方ずつではなく同時に成り立つ。
 *
 * そして `rel.startsWith('..')` は見た目どおりの包含チェックではない: リポジトリルートにある
 * `..foo.ts` というファイルは `..foo.ts` に相対化され、外に抜けたと誤読される。抜け出しているのは
 * `..` そのもの、最初のセグメントが `..` のパス、または絶対パス（相対表記が存在しない）である。
 *
 * 【補足】戻り値はオブジェクト `{ rel, abs, escapes }`（TypeScript のインラインの型リテラル。Java なら
 * 小さな結果クラスを作るところ）。rel は `/` 区切りのリポジトリ相対パス、abs は正規化した絶対パス、
 * escapes はリポジトリ外を指すかどうか。
 * 呼び出し元: run.ts, capture-local.ts, fix-delta.ts, lib/local-diff.ts。
 */
export function repoRelativeOf(
  repoRoot: string,
  file: string,
  from: string = process.cwd(),
): { rel: string; abs: string; escapes: boolean } {
  const abs = canonicalise(resolve(from, file));
  const rel = relative(repoRoot, abs);
  // `rel === ''` is the repository ROOT, which is inside the repository — the
  // one place the old test called an escape. `classifyRunTarget` accepts a
  // directory target explicitly ("a tab-completed `src/` classifies as a file
  // target"), so the root is a reachable one, and treating it as an escape
  // split the two sides that must agree: the parent fell back to pinning the
  // typed spelling while the child derived `safeTarget('') === 'target'`, so
  // the poll never matched and a review that had run — and with `--comment`
  // already posted — reported no verdict. `--file <root>` also threw the
  // self-contradictory "resolves to <root>, which is outside the repository
  // at <root>". As a pathspec `.` scopes the diff to the whole tree, which is
  // what naming the root asks for.
  // 日本語
  // `rel === ''` はリポジトリの「ルート」であり、リポジトリの内側だ——古いテストが抜け出しと呼んでいた
  // 唯一の場所。`classifyRunTarget` はディレクトリ指定を明示的に受け付ける（「タブ補完された `src/` は
  // ファイル指定として分類される」）ので、ルートも到達可能な指定であり、それを抜け出しとして扱うと、
  // 一致しなければならない両側が分裂した: 親は入力どおりの綴りの固定にフォールバックし、子は
  // `safeTarget('') === 'target'` を導出したので、ポーリングは一致せず、実行済みの——`--comment` 付きなら
  // 投稿済みの——レビューが「判定なし」と報告された。`--file <root>` は「<root> に解決され、それは
  // <root> のリポジトリの外にある」という自己矛盾したエラーまで投げていた。pathspec としては `.` が diff を
  // ツリー全体に広げ、それこそがルートを指定したときに求められていることだ。
  const escapes = rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel);
  // Git spells every path with forward slashes on every platform, and `rel`
  // flows VERBATIM into git pathspecs, the candidate's recorded `source`,
  // and `cachePathFor`'s digest — where node's win32 `relative()` answers
  // backslashes, one file got two different cache filenames across
  // platforms and the win32 lane failed every assertion spelling the posix
  // form (R21-1). Normalized HERE, after the escape check computed against
  // the platform separator, so both consumers of `rel` see one spelling.
  // 日本語
  // Git はどのプラットフォームでもパスを `/` で綴り、`rel` はそのまま git の pathspec、候補の記録上の
  // `source`、`cachePathFor` のダイジェストに流れる——node の win32 版 `relative()` はバックスラッシュで
  // 答えるため、1 つのファイルがプラットフォーム間で 2 つの異なるキャッシュファイル名を持ち、win32
  // レーンは posix 形式を綴るすべてのアサーションで失敗した（R21-1）。プラットフォーム区切りで計算した
  // 抜け出しチェックの「後」のここで正規化するので、`rel` の両方の利用者が 1 つの綴りを見る。
  return { rel: sep === '/' ? rel : rel.split(sep).join('/'), abs, escapes };
}

/**
 * Refuse a write whose PARENT CHAIN is redirected.
 *
 * `noFollow` protects the final path element only, and the threat these
 * commands police — a contributor branch committing a symlink at a
 * deterministic in-repo path — is satisfied one layer up just as well: plant
 * `.qwen/tmp` or `.qwen/review-cache` itself as a link (gitignore does not
 * stop `git add -f`), and `mkdirSync(…, {recursive:true})` succeeds through
 * it while the atomic tmp+rename lands the file in the attacker's directory,
 * over whatever of that name lives there. Comparing the resolved parent
 * against its lexical form catches a link ANYWHERE in the chain, which is
 * what the final-element guard cannot do.
 *
 * Kept for the promoted cache under `.qwen/review-cache`, which no entry
 * guard covers. The captures' side files no longer need it: `ensureReviewTmpDir`
 * refuses a redirected `.qwen/tmp` before the round writes anything, for
 * every writer at once.
 *
 * 日本語
 * 書き込み先の「親ディレクトリのチェーン」がリダイレクトされている書き込みを拒否する。
 *
 * `noFollow` が守るのは最後のパス要素だけであり、これらのコマンドが取り締まる脅威——コントリビューターの
 * ブランチが、リポジトリ内の決定的なパスに symlink をコミットすること——は 1 階層上でも同じように
 * 成立する: `.qwen/tmp` や `.qwen/review-cache` 自体をリンクとして仕込めば（gitignore は `git add -f` を
 * 止めない）、`mkdirSync(…, {recursive:true})` はそれを通って成功し、アトミックな tmp+rename は
 * 攻撃者のディレクトリにファイルを置き、そこにある同名のものを上書きする。解決済みの親を字句上の形と
 * 比較すれば、チェーンの「どこにある」リンクでも検出できる。最終要素のガードにはそれができない。
 *
 * どのエントリガードも守らない `.qwen/review-cache` 配下の昇格済みキャッシュのために残している。
 * キャプチャのサイドファイルにはもう不要だ: `ensureReviewTmpDir` がラウンドが何かを書く前に、
 * リダイレクトされた `.qwen/tmp` を全書き手について一度に拒否する。
 *
 * 【補足】what はエラーメッセージ用の説明語（例: "cache"）、command はコマンド名。
 * 呼び出し元: packages/cli/src/commands/review/cache-commit.ts。
 */
export function assertUnredirectedParent(
  target: string,
  what: string,
  command: string,
): void {
  const parent = resolve(dirname(target));
  let real: string;
  try {
    real = realpathSync(parent);
  } catch (err) {
    throw new Error(
      `${command}: cannot resolve the ${what} directory ${inertText(parent)}: ` +
        inertText((err as Error).message),
    );
  }
  if (real !== parent) {
    throw new Error(
      `${command}: the ${what} directory ${inertText(parent)} resolves to ` +
        `${inertText(real)} — a symlink in the path would redirect this ` +
        `write outside the tree it names. Refusing.`,
    );
  }
}
