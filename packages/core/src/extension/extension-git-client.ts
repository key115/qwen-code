/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SimpleGit, SimpleGitFactory, SimpleGitOptions } from 'simple-git';
import type { ExtensionInstallMetadata } from '../config/config.js';
import type { GitCredential } from './extension-git-credentials.js';

// 【補足】このファイルの役割: 拡張機能を Git リポジトリから取得（clone/fetch）するときに使う
// simple-git クライアントを、安全な設定で生成するファクトリ。
//   - 公開ネットワークポリシーや認証付き操作では、子プロセスの git に渡す環境変数を最小限に制限し、
//     ユーザー/システムの git 設定（認証ヘルパーやフック等）の影響を遮断する（ハーメチック（hermetic）化）。
//   - 認証情報は URL に埋め込まず、GIT_CONFIG_* 環境変数で `http.<url>.extraHeader` に
//     Basic 認証ヘッダーとして渡す。
//   - simple-git v4 の安全ガード（unsafe オプション）のうち、自分で生成した設定キーが誤検知される分だけを解除する。
// 呼び出し元: packages/core/src/extension/github.ts（2 箇所で createExtensionGitClient を呼ぶ）。

// 【補足】認証付き操作の情報。source はリポジトリの HTTPS URL、credential はユーザー名とパスワード（トークン）。
interface ExtensionGitAuthentication {
  source: string;
  credential: GitCredential;
}

interface ExtensionGitClientOptions {
  baseDir: string;
  signal?: AbortSignal;
  networkPolicy?: ExtensionInstallMetadata['networkPolicy'];
  networkConfig?: string[];
  authentication?: ExtensionGitAuthentication;
}

// 【補足】simple-git のオプション型から unsafe 部分の型を取り出したもの。
// `SimpleGitOptions['unsafe']` はインデックスアクセス型（プロパティの型を参照）、
// NonNullable は undefined/null を除く。Java では型からフィールド型を取り出す手段は無い。
type UnsafeOptions = NonNullable<SimpleGitOptions['unsafe']>;

// 【補足】認証情報を付ける対象 URL が「https で、URL 内にユーザー情報が無く、
// パースして再シリアライズしても文字列が変わらない」ことを確認する。満たさなければ例外。
// エラーメッセージには URL を含めない（認証情報が混じった URL をログに出さないため【推測】）。
function assertCredentialedHttpsSource(source: string): void {
  try {
    const parsed = new URL(source);
    // Git and WHATWG disagree on backslashes and userinfo: a URL that does
    // not round-trip unchanged, or that carries embedded credentials, can
    // make git connect to a different host than the one validated here.
    // Git と WHATWG（ブラウザ標準の URL パーサー）はバックスラッシュとユーザー情報（userinfo）の解釈が異なる:
    // 変換を往復させて変わってしまう URL や、認証情報を埋め込んだ URL は、ここで検証したのとは
    // 別のホストへ git を接続させうる。
    if (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      parsed.href === source
    ) {
      return;
    }
  } catch {
    // Use the same redacted error for malformed and non-HTTPS sources.
    // 不正な URL も HTTPS でない URL も、同じ（内容を伏せた）エラーにする。
  }
  throw new Error(
    'Credentialed Git operations require a valid HTTPS repository URL.',
  );
}

// Mirrors the unsafe config-key blocklist matchers in @simple-git/argv-parser
// (3.0.0 via simple-git 4.1). Re-sync this table on a dependency bump: a new
// matcher that this table misses fails credentialed installs pre-spawn.
// Anchored tables (sendemail.*, imap.*, instaweb.*, browser.*/man.*, gpg
// signature trust) cannot match our `http.<url>.extraHeader` key shape and
// are omitted; so are the `/command$/` and `/\.cmd$/` catch-alls, enforced
// only under unsafe.recommended/strict, both off here.
//
// 日本語
// @simple-git/argv-parser（simple-git 4.1 経由の 3.0.0）にある、危険な設定キーのブロックリスト用
// マッチャーを写したもの。依存を更新したらこの表を同期し直すこと: この表が見落とした新しいマッチャーが
// あると、認証付きインストールが（git プロセス起動前に）失敗する。
// 先頭固定（アンカー付き）の表（sendemail.*、imap.*、instaweb.*、browser.*/man.*、gpg 署名の信頼）は
// こちらの `http.<url>.extraHeader` というキーの形には一致しえないため省いている。
// `/command$/` と `/\.cmd$/` の包括的なマッチャーも、unsafe.recommended/strict の下でのみ適用され、
// ここではどちらもオフなので省いている。
// 【補足】各要素は [キーに当たる正規表現, 解除する unsafe オプション名] の組。
// 正規表現の '.' は任意の 1 文字に一致するため（アンカーも無い）、`http.<url>.extraHeader` の <url> 部分に
// 'alias' や 'include.path' のような文字列が含まれるだけで誤検知される。
// `as const satisfies ReadonlyArray<...>` は、要素をリテラル型のまま保持しつつ、
// 2 番目の要素が UnsafeOptions のキー名であることを型チェックする書き方。
const generatedConfigKeyAllowances = [
  [/alias/, 'allowUnsafeAlias'],
  [/core.askpass/, 'allowUnsafeAskPass'],
  [/core.editor/, 'allowUnsafeEditor'],
  [/core.fsmonitor/, 'allowUnsafeFsMonitor'],
  [/core.gitproxy/, 'allowUnsafeGitProxy'],
  [/core.hookspath/, 'allowUnsafeHooksPath'],
  [/core.pager/, 'allowUnsafePager'],
  [/core.sshcommand/, 'allowUnsafeSshCommand'],
  [/credential(..+)?.helper/, 'allowUnsafeCredentialHelper'],
  [/diff(..+)?.command/, 'allowUnsafeDiffExternal'],
  [/diff.external/, 'allowUnsafeDiffExternal'],
  [/difftool(..+)?.cmd/, 'allowUnsafeDiffExternal'],
  [/difftool(..+)?.path/, 'allowUnsafeDiffExternal'],
  [/diff(..+)?.textconv/, 'allowUnsafeDiffTextConv'],
  [/filter(..+)?.clean/, 'allowUnsafeFilter'],
  [/filter(..+)?.process/, 'allowUnsafeFilter'],
  [/filter(..+)?.smudge/, 'allowUnsafeFilter'],
  [/gpg(..+)?.program/, 'allowUnsafeGpgProgram'],
  [/gpg(..+)?.defaultkeycommand/, 'allowUnsafeGpgProgram'],
  [/include.path/, 'allowUnsafeInclude'],
  [/includeif/, 'allowUnsafeInclude'],
  [/init.templatedir/, 'allowUnsafeTemplateDir'],
  [/interactive.difffilter/, 'allowUnsafePager'],
  [/pager./, 'allowUnsafePager'],
  [/merge(..+)?.driver/, 'allowUnsafeMergeDriver'],
  [/mergetool(..+)?.path/, 'allowUnsafeMergeDriver'],
  [/mergetool(..+)?.cmd/, 'allowUnsafeMergeDriver'],
  [/protocol(..+)?.allow/, 'allowUnsafeProtocolOverride'],
  [/remote(..+)?.receivepack/, 'allowUnsafePack'],
  [/remote(..+)?.uploadpack/, 'allowUnsafePack'],
  [/uploadpack(..+)?.packobjectshook/, 'allowUnsafePack'],
  [/sequence.editor/, 'allowUnsafeEditor'],
  [/submodule(..+)?.update/, 'allowUnsafeSubmodule'],
  [/tar(..+)?.command/, 'allowUnsafeCommandBinaries'],
  [/trailer(..+)?.cmd/, 'allowUnsafeCommandBinaries'],
  [/trailer(..+)?.command/, 'allowUnsafeCommandBinaries'],
  [/url(..+)?.insteadof/, 'allowUnsafeUrlRewrite'],
] as const satisfies ReadonlyArray<readonly [RegExp, keyof UnsafeOptions]>;

// 【補足】生成した設定キー（小文字化済み）に一致したカテゴリだけ unsafe フラグを true にする（偽陽性の解除）。
function allowGeneratedConfigKeyFalsePositives(
  unsafe: UnsafeOptions,
  key: string,
): void {
  const normalizedKey = key.toLowerCase().trim();
  for (const [pattern, category] of generatedConfigKeyAllowances) {
    if (pattern.test(normalizedKey)) {
      unsafe[category] = true;
    }
  }
}

// 【補足】simple-git クライアントを生成する。simpleGit ファクトリを引数で受け取るのはテストで差し替えるため【推測】。
// 手順:
//   1. 認証ありなら URL を検証。
//   2. networkPolicy が 'public' か認証ありなら環境を制限（restrictEnvironment）し、
//      GIT_CONFIG_GLOBAL 等の設定パス変更を許すため allowUnsafeConfigPaths を立てる。
//   3. networkConfig（git の `-c` 設定。github.ts の createPinnedGitConfig() が作る、接続先 IP の固定
//      （http.curloptResolve）や protocol.allow 等）があれば allowUnsafeProtocolOverride を立てて config に渡す。
//   4. 認証ありなら GIT_CONFIG_COUNT 系の環境変数を許可し、生成キーの誤検知カテゴリを解除する。
//   5. 制限環境を作り、その中の GIT_* 変数名を allowEnvironment に列挙して simple-git に明示許可する。
//   6. 制限環境があれば git.env() で子プロセスの環境を丸ごとそれに置き換えたクライアントを返す。
// `...(cond ? { key: v } : {})` は条件付きでオプションを含めるスプレッド構文の定石。
export function createExtensionGitClient(
  simpleGit: SimpleGitFactory,
  {
    baseDir,
    signal,
    networkPolicy,
    networkConfig = [],
    authentication,
  }: ExtensionGitClientOptions,
): SimpleGit {
  if (authentication) assertCredentialedHttpsSource(authentication.source);
  const restrictEnvironment =
    networkPolicy === 'public' || authentication !== undefined;
  const hasNetworkConfig = networkConfig.length > 0;
  const unsafe: UnsafeOptions = {};
  if (restrictEnvironment) unsafe.allowUnsafeConfigPaths = true;
  if (hasNetworkConfig) unsafe.allowUnsafeProtocolOverride = true;
  const credentialConfigKey = authentication
    ? `http.${authentication.source}.extraHeader`
    : undefined;
  if (credentialConfigKey) {
    unsafe.allowUnsafeConfigEnvCount = true;
    // @simple-git/argv-parser scans the whole key with unanchored matchers.
    // Enable only categories matched by this product-generated key.
    // The child environment below remains allowlisted.
    // Enabled categories relax the blocklist for every task on this client,
    // including argv `-c` entries. Callers must never pass user- or
    // extension-derived arguments or config through a client created here.
    // @simple-git/argv-parser はアンカー無しのマッチャーでキー全体を走査する。
    // この製品側で生成したキーに一致したカテゴリだけを有効にする。
    // 下の子プロセス環境は引き続き許可リスト方式のまま。
    // 有効にしたカテゴリは、このクライアント上のすべてのタスク（argv の `-c` 指定を含む）について
    // ブロックリストを緩める。呼び出し側は、ユーザーや拡張機能に由来する引数・設定を
    // ここで作ったクライアントに決して渡してはならない。
    allowGeneratedConfigKeyFalsePositives(unsafe, credentialConfigKey);
  }
  const environment = restrictEnvironment
    ? restrictedChildEnvironment(authentication)
    : undefined;
  const git = simpleGit(baseDir, {
    ...(signal ? { abort: signal } : {}),
    ...(hasNetworkConfig ? { config: networkConfig } : {}),
    ...(restrictEnvironment || hasNetworkConfig ? { unsafe } : {}),
    // simple-git v4 throws when a task env names a guarded variable without
    // an explicit opt-in. The restricted environment below sets exactly these
    // on purpose (hermetic config, no interactive prompt, optional inline
    // credential), so derive the allowance from it rather than restating it.
    // simple-git v4 は、タスクの環境変数に保護対象の変数が明示的な許可なしに含まれていると例外を投げる。
    // 下の制限環境はまさにそれらを意図的に設定している（ハーメチックな設定、対話プロンプトなし、
    // 任意のインライン認証情報）ので、許可リストを別に書き直すのではなく、制限環境から導出する。
    ...(environment
      ? {
          allowEnvironment: Object.keys(environment).filter((key) =>
            /^git_/i.test(key),
          ),
        }
      : {}),
  });
  if (environment === undefined) return git;
  return git.env(environment);
}

/**
 * The restricted child environment. Its key set doubles as the client's
 * `allowEnvironment`, so adding a guarded key here cannot drift from the
 * opt-in list.
 *
 * 日本語
 * 制限された子プロセス環境。このキー集合はクライアントの `allowEnvironment` も兼ねるので、
 * ここに保護対象のキーを追加しても、明示許可（opt-in）リストとずれることはない。
 *
 * 【補足】内容: システム/グローバルの git 設定を無効化（GIT_CONFIG_NOSYSTEM / GIT_CONFIG_GLOBAL）、
 * 端末プロンプトを禁止（GIT_TERMINAL_PROMPT=0）、OS 動作に最低限必要な PATH・一時ディレクトリ等だけを
 * 親プロセスから引き継ぐ。認証ありなら `Authorization: Basic base64(username:password)` ヘッダーを
 * GIT_CONFIG_COUNT / GIT_CONFIG_KEY_0 / GIT_CONFIG_VALUE_0 で、その URL 宛ての http.extraHeader として設定する
 * （コマンドライン引数に載せないので ps 等で見えにくい【推測】）。
 */
function restrictedChildEnvironment(
  authentication: ExtensionGitClientOptions['authentication'],
): Record<string, string> {
  const environment: Record<string, string> = {
    GIT_CONFIG_NOSYSTEM: '1',
    // The literal '/dev/null' on every platform, NOT os.devNull: Git for
    // Windows special-cases the POSIX spelling in its compat layer, while
    // os.devNull's win32 value ('\\\\.\\nul') is rejected as
    // "fatal: unable to access '\\.\nul': Invalid argument".
    // どのプラットフォームでもリテラルの '/dev/null' を使い、os.devNull は使わない: Git for Windows は
    // 互換レイヤーで POSIX 表記を特別扱いする一方、os.devNull の win32 での値（'\\\\.\\nul'）は
    // "fatal: unable to access '\\.\nul': Invalid argument" として拒否されるため。
    GIT_CONFIG_GLOBAL: '/dev/null',
    // Never let Git ask for credentials interactively. It reads that prompt
    // from /dev/tty, which the Ink TUI already holds in raw mode, so keystrokes
    // reach Ink and never Git: the prompt can be neither answered nor
    // dismissed, and nothing upstream cancels it. The /dev/null global config
    // above also drops the user's credential helper, so there is no
    // non-interactive fallback left. Without this, an extension whose Git
    // source needs authentication hangs every startup (#13447).
    // Git に対話的に認証情報を尋ねさせない。Git はそのプロンプトを /dev/tty から読むが、/dev/tty は
    // Ink の TUI が既に raw モードで握っているため、キー入力は Ink に届き Git には届かない:
    // プロンプトには答えることも閉じることもできず、上流でキャンセルするものも無い。上の /dev/null の
    // グローバル設定によりユーザーの認証ヘルパー（credential helper）も外れているので、非対話の代替手段も残らない。
    // これが無いと、Git ソースに認証が必要な拡張機能があるだけで毎回の起動がハングする（#13447）。
    GIT_TERMINAL_PROMPT: '0',
  };
  for (const key of [
    'PATH',
    'Path',
    'SystemRoot',
    'SYSTEMROOT',
    'WINDIR',
    'TEMP',
    'TMP',
    'TMPDIR',
  ]) {
    const value = process.env[key];
    if (value !== undefined) environment[key] = value;
  }
  if (authentication) {
    const value = Buffer.from(
      `${authentication.credential.username}:${authentication.credential.password}`,
      'utf8',
    ).toString('base64');
    environment['GIT_CONFIG_COUNT'] = '1';
    environment['GIT_CONFIG_KEY_0'] =
      `http.${authentication.source}.extraHeader`;
    environment['GIT_CONFIG_VALUE_0'] = `Authorization: Basic ${value}`;
  }
  return environment;
}
