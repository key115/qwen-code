/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Git 操作ライブラリ simple-git を動的 import で遅延読み込みし、
// 生成されるすべての git クライアントに「リポジトリ側の設定で任意プログラムを実行させない」防御
// （NO_EXEC_CONFIG_SETTINGS。./gitUtils.ts 参照）と、環境変数の許可リストを自動で付与するローダー。
// - 主な呼び出し元: packages/core/src/services/gitWorktreeService.ts（worktree 操作）、
//   packages/core/src/extension/github.ts（拡張機能の GitHub からのインストール）。
// - simple-git を使う git 呼び出しはすべてここを通るので、防御を 1 箇所に集約できる。
import type {
  CheckRepoActions,
  SimpleGitFactory,
  SimpleGitOptions,
} from 'simple-git';
import { NO_EXEC_CONFIG_SETTINGS } from './gitUtils.js';
import {
  GIT_METADATA_RESTORE_KEYS,
  REMOTE_GIT_TRANSPORT_KEYS,
} from './git-branches.js';

// 【補足】このローダーが返すモジュールの形（使う 2 つの export だけ）。
export type SimpleGitModule = {
  CheckRepoActions: typeof CheckRepoActions;
  simpleGit: SimpleGitFactory;
};

// gitEnv() (utils/git-branches.ts) scrubs ambient git variables and then
// deliberately restores exactly these operator-set ones. simple-git v4's
// environment guard throws when a task env names a guarded key the client
// did not opt into, so every client from this loader names them — the
// worktree service alone applies `.env(gitEnv())` at ~25 call sites.
// Derived from gitEnv()'s own restore set (plus GIT_ALLOW_PROTOCOL, which
// gitEnv() restores on a separate filtered path) so the two cannot drift.
//
// 日本語
// gitEnv()（utils/git-branches.ts）は環境中の git 関連変数を取り除いた後、運用者が設定した
// まさにこれらの変数を意図的に戻す。simple-git v4 の環境変数ガードは、タスクの env がクライアントの
// オプトインしていない保護対象のキーを含むと例外を投げるので、このローダーから作られる全クライアントが
// これらを指定する（worktree サービスだけでも約 25 箇所で `.env(gitEnv())` を適用している）。
// gitEnv() 自身の復元セット（に加えて、gitEnv() が別のフィルタ経路で復元する GIT_ALLOW_PROTOCOL）から
// 導出しているので、両者がずれることはない。
export const GIT_ENV_RESTORED_KEYS = [
  ...GIT_METADATA_RESTORE_KEYS,
  'GIT_ALLOW_PROTOCOL',
] as const;

/**
 * Every guarded name this loader opts its clients into: the set `gitEnv()`
 * restores for `.env()` clients, plus the ambient operator configuration a
 * client that inherits `process.env` would otherwise lose to the v4 guard —
 * transport credentials, TLS client certificates, the SSH variant, the
 * no-prompt switch and the operator's config-tier pins (global, system and
 * the no-system switch). Naming a key only lets a
 * value already in the child environment survive; it never injects one, so
 * the `.env(gitEnv())` clients keep their scrub. Exec-capable keys
 * (GIT_EXEC_PATH, GIT_PROXY_COMMAND, editors, …) stay unnamed on purpose:
 * the guard deleting them is the hardening this loader exists for.
 *
 * 日本語
 * このローダーがクライアントにオプトインさせる、保護対象の全変数名: `.env()` クライアント向けに
 * `gitEnv()` が復元するセットに加え、`process.env` を継承するクライアントが v4 のガードによって
 * 失ってしまう運用者の環境設定（通信用の認証情報、TLS クライアント証明書、SSH の種類、プロンプト無効化の
 * スイッチ、そして運用者の設定階層の固定（global、system、no-system スイッチ））。キーを指定しても、
 * 子プロセスの環境にすでにある値が生き残れるようになるだけで、値を注入することは決してないので、
 * `.env(gitEnv())` クライアントの除去処理は保たれる。プログラムを実行できるキー（GIT_EXEC_PATH、
 * GIT_PROXY_COMMAND、エディタ等）は意図的に指定しない。ガードがそれらを削除することこそ、
 * このローダーが存在する理由である防御強化だから。
 */
export const LOADER_ALLOWED_ENVIRONMENT_KEYS = [
  ...GIT_ENV_RESTORED_KEYS,
  ...REMOTE_GIT_TRANSPORT_KEYS,
  'GIT_SSL_CERT',
  'GIT_SSL_KEY',
  'GIT_SSH_VARIANT',
  'GIT_TERMINAL_PROMPT',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_SYSTEM',
] as const;

// simple-git v4's environment guard matches allowEnvironment by exact
// lowercase name, so the indexed operator config (`GIT_CONFIG_COUNT`,
// `GIT_CONFIG_KEY_n`, `GIT_CONFIG_VALUE_n`, `GIT_CONFIG_PARAMETERS`) cannot
// be named as a wildcard. Enumerate the ambient instances instead: a client
// that inherits process.env keeps the operator's command-scoped config
// (safe.directory for dubious ownership, credential headers), while
// `.env(gitEnv())` clients never carry these names — gitEnv() scrubs every
// `GIT_*` it does not restore — so naming them permits, never injects.
//
// 日本語
// simple-git v4 の環境変数ガードは allowEnvironment を小文字の名前の完全一致で照合するので、
// 番号付きの運用者設定（`GIT_CONFIG_COUNT`、`GIT_CONFIG_KEY_n`、`GIT_CONFIG_VALUE_n`、
// `GIT_CONFIG_PARAMETERS`）をワイルドカードで指定できない。代わりに環境中に実在するものを列挙する。
// process.env を継承するクライアントは運用者のコマンド単位の設定（所有者が疑わしい場合の
// safe.directory、認証ヘッダー）を保持でき、一方 `.env(gitEnv())` クライアントはこれらの名前を
// 決して持たない（gitEnv() は復元しない `GIT_*` をすべて除去する）ので、指定は許可するだけで注入はしない。
const AMBIENT_GIT_CONFIG_ENV_NAME =
  /^git_config_(?:count|parameters|key_\d+|value_\d+)$/;

// 【補足】現在の process.env に実在する GIT_CONFIG_* 系の変数名を小文字で列挙する。
function ambientGitConfigEnvironment(): string[] {
  return Object.keys(process.env)
    .map((key) => key.toLowerCase())
    .filter((key) => AMBIENT_GIT_CONFIG_ENV_NAME.test(key));
}

// 【補足】読み込み中／済みの Promise のキャッシュ（import は 1 回だけ行う）。
let simpleGitModulePromise: Promise<SimpleGitModule> | undefined;

/**
 * Wraps the simple-git factory so no client it produces can be turned into a
 * program launch by the repository it is pointed at.
 *
 * Every git call in this repository that goes through simple-git goes through
 * this loader, which makes it the one place the guard has to exist — a call
 * site added later inherits it. Guarding only the read-only commands would be
 * theatre here: `add --all`, `reset` and `stash create` were all measured to
 * run the helper too, and the worktree flows reach a `diff` through exactly
 * those.
 *
 * `allowUnsafeFsMonitor` is unavoidable: simple-git's argv parser refuses the
 * key by name whatever value it carries, so its blocklist would reject our own
 * guard. What that blocklist buys is narrower than it looks — it screens a
 * *caller-supplied* value and does nothing about the repository's own config,
 * and a planted `.git/config` was measured running its helper through an
 * unmodified simple-git client. What turning it off costs is real, though:
 * config from this option is emitted before the subcommand, so a `-c
 * core.fsmonitor=` that a caller put in *command* argv lands after ours and
 * wins (measured). The position that decides it is the subcommand — git only
 * reads `-c` before the subcommand, so no caller value can reach the guard as
 * long as nothing caller-derived precedes the subcommand. A leading *literal*
 * global flag (e.g. `--no-optional-locks` on a `status` probe) is safe for
 * the same reason: it is a fixed token, not a
 * caller-supplied entry, so it can neither carry a `-c` nor push one ahead of
 * the subcommand. A call site must keep it that way: no caller-derived entry
 * before the subcommand, and, as on the extension git client, no user- or
 * extension-derived config.
 *
 * 日本語
 * simple-git のファクトリ関数を包み、それが作るどのクライアントも、向けられたリポジトリによって
 * プログラムの起動に悪用されないようにする。
 *
 * このリポジトリで simple-git を通る git 呼び出しはすべてこのローダーを通るので、防御を置くべき場所は
 * ここ 1 箇所になる。後から追加された呼び出し箇所もそれを受け継ぐ。読み取り専用のコマンドだけを
 * 守るのは見せかけに過ぎない。`add --all`、`reset`、`stash create` もすべてヘルパーを実行することが
 * 実測されており、worktree の処理はまさにそれらを経由して `diff` に到達する。
 *
 * `allowUnsafeFsMonitor` は避けられない。simple-git の argv パーサーは値に関係なくこのキーを名前で拒否するので、
 * そのブロックリストは自分たちの防御そのものを拒否してしまう。そのブロックリストが提供する保護は見かけより
 * 狭い。それは「呼び出し側が与えた」値を検査するだけで、リポジトリ自身の設定には何もせず、仕込まれた
 * `.git/config` は無改造の simple-git クライアント経由でヘルパーを実行することが実測されている。
 * ただし、それを無効にすることの代償は現実にある。このオプションからの設定はサブコマンドより前に出力される
 * ので、呼び出し側が「コマンドの」argv に入れた `-c core.fsmonitor=` は自分たちの設定より後に来て勝ってしまう
 * （実測済み）。決め手となる位置はサブコマンドである。git は `-c` をサブコマンドより前でしか読まないので、
 * サブコマンドより前に呼び出し側由来のものが何も無い限り、呼び出し側の値が防御に届くことはない。
 * 先頭に置かれた「固定の」グローバルフラグ（例: `status` の調査での `--no-optional-locks`）も同じ理由で
 * 安全。それは固定のトークンであり呼び出し側由来の要素ではないので、`-c` を運ぶことも、`-c` を
 * サブコマンドより前に押し出すこともできない。呼び出し箇所はこれを守らなければならない: サブコマンドより
 * 前に呼び出し側由来の要素を置かないこと、そして拡張機能の git クライアントと同様に、ユーザーや
 * 拡張機能に由来する設定を使わないこと。
 * 【補足】処理内容: simpleGit(baseDir?, options?) の 2 通りの呼び出し形を受け、options に
 * 1) config に NO_EXEC_CONFIG_SETTINGS を追加 2) unsafe.allowUnsafeFsMonitor を true
 * 3) allowEnvironment に許可リストを追加、してから元のファクトリを呼ぶ。
 */
function guardFsmonitor(factory: SimpleGitFactory): SimpleGitFactory {
  const guarded = (
    first?: string | Partial<SimpleGitOptions>,
    second?: Partial<SimpleGitOptions>,
  ) => {
    const baseDir = typeof first === 'string' ? first : undefined;
    const options = typeof first === 'string' ? second : first;
    const merged: Partial<SimpleGitOptions> = {
      ...options,
      config: [...(options?.config ?? []), ...NO_EXEC_CONFIG_SETTINGS],
      unsafe: { ...options?.unsafe, allowUnsafeFsMonitor: true },
      // v4 deletes every guarded key the client did not name, so a client
      // that never applies `.env()` loses the operator's SSH/askpass
      // identity. Naming a key only lets one already in the child env
      // survive, so the `.env(gitEnv())` clients keep their scrub.
      //
      // 日本語
      // v4 はクライアントが指定しなかった保護対象のキーをすべて削除するので、`.env()` を一度も適用しない
      // クライアントは運用者の SSH／askpass の設定を失ってしまう。キーを指定しても、子プロセスの環境に
      // すでにある値が生き残れるようになるだけなので、`.env(gitEnv())` クライアントの除去処理は保たれる。
      allowEnvironment: [
        ...LOADER_ALLOWED_ENVIRONMENT_KEYS,
        ...ambientGitConfigEnvironment(),
        ...(options?.allowEnvironment ?? []),
      ],
    };
    return baseDir === undefined ? factory(merged) : factory(baseDir, merged);
  };
  return guarded as SimpleGitFactory;
}

// 【補足】型ガード: 動的 import した結果が期待する API（simpleGit 関数と CheckRepoActions オブジェクト）を持つか。
function isSimpleGitModule(
  candidate: Partial<SimpleGitModule> | undefined,
): candidate is SimpleGitModule {
  return (
    candidate !== undefined &&
    'simpleGit' in candidate &&
    typeof candidate.simpleGit === 'function' &&
    'CheckRepoActions' in candidate &&
    typeof candidate.CheckRepoActions === 'object' &&
    candidate.CheckRepoActions !== null
  );
}

// 【補足】simple-git を読み込み、simpleGit を guardFsmonitor() で包んだモジュールを返す。
// ESM / CJS の読み込み方の違いにより、API が名前付き export として見える場合と default の中に
// ある場合の両方に対応する。初回呼び出し時だけ import する（`??=`）。
export function loadSimpleGit(): Promise<SimpleGitModule> {
  simpleGitModulePromise ??= import('simple-git').then((module) => {
    const imported = module as unknown as Partial<SimpleGitModule> & {
      default?: SimpleGitModule;
    };
    const candidate = isSimpleGitModule(imported)
      ? imported
      : 'default' in imported
        ? imported.default
        : undefined;
    if (!isSimpleGitModule(candidate)) {
      throw new Error('simple-git module does not match the expected API');
    }
    return {
      CheckRepoActions: candidate.CheckRepoActions,
      simpleGit: guardFsmonitor(candidate.simpleGit),
    };
  });
  return simpleGitModulePromise;
}
