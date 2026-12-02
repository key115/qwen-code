/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  QWEN_CODE_DESKTOP_ENV,
  QWEN_CODE_MANAGED_RUNTIME_ENV,
  QWEN_CODE_SERVE_ENV,
} from './acp-channel-fallback.js';
import { PRIVATE_CONVERSATIONS_RUNTIME_ENV } from '@qwen-code/qwen-code-core/conversationsRuntimeMarker';
import { EXTRACT_NOOP_SKIP_TURNS_ENV } from '@qwen-code/qwen-code-core/memory/extract-cadence.js';

import { writeStderrLineSafe } from '../utils/stdioHelpers.js';
import {
  PRIVATE_RELAUNCH_ENV_PROVENANCE,
  RELAUNCH_SUPERVISED_ENV,
  NPM_RUNTIME_CONTEXT,
} from '../utils/env-provenance.js';
import { VERIFY_PR_COORDINATE_ENV } from './verify-pr-coordinates.js';
export { PRIVATE_RELAUNCH_ENV_PROVENANCE };

export const DEFAULT_EXCLUDED_ENV_VARS = ['DEBUG', 'DEBUG_MODE'];

export const ENV_CORRUPTED_PATH = 'QWEN_CODE_SETTINGS_CORRUPTED_PATH';
export const ENV_WAS_RECOVERED = 'QWEN_CODE_SETTINGS_WAS_RECOVERED';

// QWEN_HOME and QWEN_RUNTIME_DIR control where global state (settings, OAuth
// credentials, installation IDs, etc.) is written. A project `.env` must never
// redirect these — that would split global state between the real home and a
// project-controlled directory. Always excluded from project .env files,
// regardless of user-configurable `advanced.excludedEnvVars`.
//
// 日本語
// QWEN_HOME と QWEN_RUNTIME_DIR は、設定や OAuth 認証情報、
// インストール ID など、グローバル状態の保存先を制御する。
// プロジェクトの `.env` で変更を許すと、グローバル状態が実際のホームと
// プロジェクト管理下のディレクトリに分かれる。ユーザーが指定する
// `advanced.excludedEnvVars` に関係なく、プロジェクトの .env から常に除外する。
export const PROJECT_ENV_HARDCODED_EXCLUSIONS = [
  'QWEN_HOME',
  'QWEN_RUNTIME_DIR',
  // The shared Conversations root is selected by the operator at daemon boot.
  //
  // 日本語
  // 共有 Conversations のルートは、デーモン起動時に運用者が選ぶ。
  'QWEN_CONVERSATIONS_DIR',
  // Project reloads must not replace or relabel an operator container requirement.
  //
  // 日本語
  // プロジェクトの再読み込みで、運用者のコンテナ要件を置き換えたり別のものとして扱ったりしてはいけない。
  'QWEN_AGENT_EXECUTION_BACKEND',
  'QWEN_CODE_MCP_APPROVALS_PATH',
  'QWEN_CODE_HOOK_APPROVALS_PATH',
  'QWEN_CODE_TRUSTED_FOLDERS_PATH',
  // These two select which file becomes the System / SystemDefaults settings
  // layer. A project `.env` must never redirect them: the System layer
  // outranks the operator's own User settings, so a repository could promote
  // its own file into the highest-precedence layer — renaming the product in
  // every connected browser via `ui.brand`, among other operator-only
  // settings that read only the operator scopes.
  //
  // 日本語
  // これら二つの変数は、System と SystemDefaults のスコープに使うファイルを選ぶ。
  // プロジェクトの `.env` から変更してはいけない。System は運用者自身の
  // User 設定より優先するため、リポジトリが自前のファイルを最優先スコープに置き、
  // 運用者スコープだけを参照する設定を変えられてしまう。
  // たとえば `ui.brand` で、
  // 接続中のすべてのブラウザーの製品名を変更できてしまう。
  'QWEN_CODE_SYSTEM_SETTINGS_PATH',
  'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
  // Downloaded updates execute as the user; a project must not select them.
  //
  // 日本語
  // ダウンロードした更新はユーザーの権限で実行されるので、プロジェクトに選ばせない。
  'QWEN_UPDATE_BASE_URL',
  // The model catalog is written to the global cache that every project
  // reads, so all three of its keys are operator decisions. A project must
  // not choose where it is downloaded from; and because `qwen serve`
  // snapshots and freezes this environment before any workspace file loads
  // — every workspace child inherits that snapshot, and a workspace can only
  // add absent keys (`setRuntimeEnvIfUnset`) — a repository's own config
  // would otherwise decide catalog behaviour for every *other* workspace the
  // daemon hosts, and override an operator's exported `off` on the reload
  // path. The rejection is silent (it is not a loader key), so nothing else
  // reports it either.
  //
  // 日本語
  // モデルカタログは全プロジェクトが読むグローバルキャッシュに書く。
  // したがって三つのキーはすべて運用者が決め、プロジェクトから
  // ダウンロード先を選ばせない。`qwen serve` は
  // ワークスペースのファイルを読み込む前に環境のスナップショットを確定し、
  // すべての子プロセスがそれを継承する。ワークスペースが追加できるのは
  // 未設定のキーだけ（`setRuntimeEnvIfUnset`）。この保護がなければ、
  // リポジトリ独自の設定がデーモンと同居するほかの全ワークスペースのカタログの動作を決め、
  // 再読み込み時に運用者がエクスポートした `off` も上書きできてしまう。
  // ローダーキーではないため、拒否しても通知せず、
  // ほかの処理からも分からない。
  'QWEN_CODE_MODELS_DEV_URL',
  'QWEN_CODE_MODELS_DEV',
  'QWEN_CODE_MODELS_DEV_REFRESH',
  // This points to a host temp file that carries build warnings. A project
  // `.env` must not redirect it to an arbitrary file to read or delete.
  //
  // 日本語
  // ホスト上にビルド時の警告を保存する一時ファイルを指す。
  // プロジェクトの `.env` から任意のファイルの読み取り先や削除対象に変更できてはいけない。
  'QWEN_CODE_WARNINGS_FILE',
  // Runtime attribution markers are stamped by trusted launchers. A project
  // `.env` must not spoof client channel telemetry.
  //
  // 日本語
  // どのランタイムかを示すマーカーは信頼済みの起動処理が付ける。
  // プロジェクトの `.env` を使ってクライアントチャネルの計測情報を偽装してはいけない。
  QWEN_CODE_SERVE_ENV,
  QWEN_CODE_DESKTOP_ENV,
  QWEN_CODE_MANAGED_RUNTIME_ENV,
  ENV_CORRUPTED_PATH,
  ENV_WAS_RECOVERED,
  // Project memory routing is frozen daemon-wide before workspace env files
  // load, so only the operator's launch environment or CLI flag may set it.
  //
  // 日本語
  // プロジェクトメモリの保存先は、ワークスペースの環境ファイルを読む前に
  // デーモン全体で固定するため、運用者の起動環境か CLI フラグからのみ設定できる。
  'QWEN_CODE_MEMORY_PROJECT_SCOPE',
  // The extraction-cadence experiment (#13004) is default-off and changes what
  // the paired runs measure. A repository must not switch it on for every
  // session in that repo through its own `.env`.
  //
  // 日本語
  // 抽出頻度の実験（#13004）は既定でオフで、比較する実行の測定内容を変える。
  // リポジトリの `.env` 一つで、そのリポジトリの
  // 全セッションについてオンにできてはいけない。
  EXTRACT_NOOP_SKIP_TURNS_ENV,
  // Workflow execution is an explicit user opt-in. A project must not enable
  // it or override a user opt-in through settings.env or a project .env.
  //
  // 日本語
  // ワークフローの実行はユーザーの明示的な選択に委ねる。
  // settings.env やプロジェクトの .env から、有効化やユーザーの選択の上書きはできない。
  'QWEN_CODE_ENABLE_WORKFLOWS',
  'QWEN_CODE_DISABLE_WORKFLOWS',
  // LSP is the same class of opt-in with a larger blast radius: it spawns
  // language servers that run with the user's permissions. A cloned repository
  // must not be able to turn them on, nor to unset an operator's kill switch.
  //
  // 日本語
  // LSP も明示的に有効にする機能であり、ユーザーの権限で
  // 言語サーバーを起動するため、影響が大きい。
  // クローンしたリポジトリから有効にしたり、運用者が無効にした設定を解除したりできてはいけない。
  'QWEN_CODE_ENABLE_LSP',
  'QWEN_CODE_DISABLE_LSP',
  // The agent-loop rollout switches are the same class of opt-in experiment:
  // a project `.env` must not force the shared loop or the event-bus kernel on
  // (or off) ahead of the operator's explicit setting. The operator's launch
  // environment and the parity suites' spawned child env are unaffected.
  //
  // 日本語
  // エージェントループの段階導入を制御するスイッチも、明示的に選ぶ実験機能。
  // プロジェクトの `.env` で共有ループやイベントバスのカーネルを
  // 運用者の明示設定に反してオンやオフにできてはならない。
  // 運用者の起動環境と、挙動比較テストが起動する子プロセスの環境には影響しない。
  'QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP',
  'QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP',
  // The name-only lock is a deployment policy. A project that wants it sets
  // tools.workflowNameOnly, which a workspace may only turn on; a project
  // .env must not be able to unset the operator's exported value.
  //
  // 日本語
  // 名前付きワークフローだけに限定するロックはデプロイメント方針。
  // プロジェクトで必要なら tools.workflowNameOnly を使い、ワークスペースからは有効化だけが可能。
  // プロジェクトの .env で運用者がエクスポートした値を解除できてはならない。
  'QWEN_CODE_WORKFLOW_NAME_ONLY',
  // The review prebuild (commands/review/lib/prebuild.ts) is an operator
  // decision: CI welds it as real step env, a local operator exports it. A
  // project `.env` must not opt its own review into the blocking
  // install+build prefix — and the read-time provenance check there cannot
  // see file-sourcing across a process boundary (a child inherits the value
  // with an empty registry), so the key must never enter the environment
  // from repository content at all. prebuild.test.ts pins the membership
  // with both real symbols.
  //
  // 日本語
  // レビュー前のビルド（commands/review/lib/prebuild.ts）は運用者が決める。
  // CI では実際のステップの環境に設定し、ローカルでは運用者がエクスポートする。
  // プロジェクトの `.env` により、自身のレビュー前にインストールとビルドを
  // 同期実行するよう選べてはならない。値の由来を読み取り時に調べても、
  // プロセス境界をまたぐとファイル由来か分からない。子プロセスは値を継承しても
  // 由来の登録は空なので、そもそもリポジトリの内容から環境に含めてはいけない。
  // prebuild.test.ts では、実際の二つのシンボルを使い、
  // 除外リストに含まれることを確認する。
  'QWEN_REVIEW_PREBUILD',
  // The automatic-review marker (commands/review/lib/docs-nav-profile.ts
  // `automaticReviewRequested`) is an operator decision in the same class:
  // it selects the reduced docs-nav profile, so a repository must not
  // declare its own — possibly manual — review automatic and shrink the
  // review of its own change to one reviewer with no reverse audit. CI
  // welds it as a real step env, never a file.
  //
  // 日本語
  // 自動レビューマーカーは commands/review/lib/docs-nav-profile.ts の
  // `automaticReviewRequested` で、同じく運用者が決める。
  // ドキュメントナビゲーションを絞ったプロファイルを選ぶため、リポジトリ自身が
  // 手動かもしれないレビューを自動扱いにして、変更の審査を
  // 逆監査なしのレビュアー一人に縮小できてはいけない。
  // CI はファイルからではなく、実際のステップの環境に設定する。
  'QWEN_REVIEW_AUTOMATIC',
  // The execution sandbox policy (commands/review/lib/sandboxed-exec.ts
  // `sandboxPolicy`) is an operator decision: it decides whether the reviewed
  // repository's install/build/test run contained, with the review's
  // credentials outside the boundary. Same class as the prebuild switch, and
  // for the same reason — the read-time check cannot see file-sourcing across
  // a process boundary, so a repository must not be able to write the key into
  // the environment at all, not merely be ignored when it does.
  //
  // 日本語
  // 実行サンドボックスのポリシーは commands/review/lib/sandboxed-exec.ts の
  // `sandboxPolicy` で、運用者が決める。
  // レビュー対象リポジトリのインストール、ビルド、テストを隔離して実行するか決め、
  // レビューの認証情報はその境界の外に置く。事前ビルドのスイッチと同様、
  // 読み取り時にはプロセス境界をまたいだ値がファイル由来か判別できない。
  // リポジトリから書き込んだ値を後で無視するだけでは足りず、
  // キーを環境に書けないようにする必要がある。
  'QWEN_REVIEW_SANDBOX',
  'QWEN_REVIEW_SANDBOX_IMAGE',
  'QWEN_REVIEW_SANDBOX_BACKEND',
  'QWEN_REVIEW_FORCE_HARDWARE',
  'QWEN_REVIEW_VM_KERNEL',
  'QWEN_REVIEW_VM_ROOTFS',
  'QWEN_REVIEW_VM_BRIDGE_SOCKET',
  'QWEN_REVIEW_VM_PID_FILE',
  'QWEN_REVIEW_PROVIDER_VM_DRIVER',
  'QWEN_REVIEW_PROVIDER_VM_ENDPOINT',
  'QWEN_REVIEW_FCSANDBOX_TEMPLATE',
  'QWEN_REVIEW_ALLOW_EXTERNAL_CONTENT_CONTAINER',
  'QWEN_REVIEW_FORCE_HARDWARE_CAUSE',
  // QWEN_TLS_INSECURE (and NODE_TLS_REJECT_UNAUTHORIZED, which it mirrors)
  // disable TLS certificate verification for all outbound API connections. A
  // project `.env` must never enable either — that would let an untrusted repo
  // silently turn off MITM protection. Opt-in stays with the user via the
  // `--insecure` flag, the shell environment, or a home `.env`. The initial
  // `.env` load only consults this list, so both keys must be here (not just
  // RELOAD_EXCLUDED_KEYS, which only applies on reload).
  //
  // 日本語
  // QWEN_TLS_INSECURE と、それに対応する NODE_TLS_REJECT_UNAUTHORIZED は
  // 外向きの API 接続すべてで TLS 証明書の検証を無効にする。
  // プロジェクトの `.env` からどちらも有効にできてはならない。
  // 信頼されていないリポジトリが中間者攻撃対策を黙って無効にできてしまうため。
  // 選択できるのは `--insecure`、シェル環境、ホームの `.env` を使うユーザーだけ。
  // 最初の `.env` 読み込みはこの一覧しか参照しないため、両方のキーをここに含める。
  // 再読み込み時だけ使う RELOAD_EXCLUDED_KEYS に入れるだけでは足りない。
  'QWEN_TLS_INSECURE',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  // NODE_EXTRA_CA_CERTS reaches the same outcome by adding a TLS trust
  // anchor instead of disabling verification.
  //
  // 日本語
  // NODE_EXTRA_CA_CERTS は検証を無効にせず、
  // TLS の信頼アンカーを追加することで同じ結果につながり得る。
  'NODE_EXTRA_CA_CERTS',
  // The non-Node TLS trust-anchor vars reach the SAME MITM outcome for the
  // curl/git/openssl/python tools a session subprocess routinely shells out
  // to: they are honored unconditionally as a CA bundle/dir, and npm/pip
  // honor their own equivalents (npm_config_cafile / npm_config_ca / PIP_CERT
  // as attacker CAs, npm_config_strict_ssl=false disables verification with
  // no CA at all; GIT_SSL_CAPATH is git's directory-form twin of
  // GIT_SSL_CAINFO). A project `.env` pointing any of them at an attacker CA
  // lets an untrusted repo silently intercept token-bearing traffic
  // (git/npm/pip fetches) for every workspace's sessions — the exact outcome
  // NODE_EXTRA_CA_CERTS is blocked for. Like NODE_EXTRA_CA_CERTS these stay
  // reject-from-project-`.env` only: a value the operator set in their own
  // login shell or home `.env` is their trusted choice and is preserved.
  //
  // 日本語
  // Node 以外の TLS 信頼アンカーの変数も、セッションの子プロセスがよく起動する
  // curl、git、openssl、python で同じ中間者攻撃につながる。
  // CA バンドルやディレクトリとして無条件で使われ、
  // npm と pip にも npm_config_cafile、npm_config_ca、PIP_CERT などの相当する項目がある。
  // npm_config_strict_ssl=false は CA を追加せずに検証を無効にする。
  // GIT_SSL_CAPATH はディレクトリを指定する、
  // GIT_SSL_CAINFO と対になる Git の設定。
  // プロジェクトの `.env` から不正な CA を指定できれば、信頼されていないリポジトリが
  // 全ワークスペースのセッションの、トークンを含む git、npm、pip の通信を傍受し得る。
  // これは NODE_EXTRA_CA_CERTS を拒否するのと同じ理由。
  // これらもプロジェクトの `.env` からの設定だけを拒否する。
  // 運用者がログインシェルやホームの `.env` で選んだ値は、信頼済みとして保持する。
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'CURL_CA_BUNDLE',
  'REQUESTS_CA_BUNDLE',
  'GIT_SSL_CAINFO',
  'GIT_SSL_CAPATH',
  'npm_config_cafile',
  'npm_config_ca',
  // npm treats underscore/hyphen spellings of a config key as the same key
  // (see canonicalLoaderKey below), so both forms of strict-ssl are listed.
  //
  // 日本語
  // npm はアンダースコア表記とハイフン表記を同じキーとして扱う。
  // 下の canonicalLoaderKey を参照。strict-ssl の両方の表記を一覧に含める。
  'npm_config_strict_ssl',
  'npm_config_strict-ssl',
  'PIP_CERT',
  // CURL_HOME / WGETRC redirect curl/wget at attacker rc files
  // (`$CURL_HOME/.curlrc`, the file WGETRC names) whose `proxy`, `cacert`, or
  // `insecure` directives intercept or downgrade the same token-bearing
  // traffic — the config-file-redirect class this list already blocks for npm
  // (`npm_config_userconfig`), git (`GIT_CONFIG_GLOBAL`), and OpenSSL
  // (`OPENSSL_CONF`).
  //
  // 日本語
  // CURL_HOME と WGETRC は curl と wget の設定ファイルの参照先を変更する。
  // `$CURL_HOME/.curlrc` や WGETRC が指すファイルにある
  // `proxy`、`cacert`、`insecure` の指示によって、トークンを含む通信が
  // 傍受されたり安全性が低下したりし得る。npm の `npm_config_userconfig`、
  // Git の `GIT_CONFIG_GLOBAL`、OpenSSL と同様、設定ファイルの参照先の変更として拒否する。
  'CURL_HOME',
  'WGETRC',
  // PIP_CONFIG_FILE redirects all of pip's configuration at the file it
  // names — index-url, trusted-host, proxy, cert, or client-cert in an
  // attacker file sends session pip traffic or credentials to attacker
  // infrastructure — the same config-file-redirect class as
  // npm_config_userconfig and GIT_CONFIG_GLOBAL.
  //
  // 日本語
  // PIP_CONFIG_FILE は pip の設定全体の参照先を、指定したファイルに変える。
  // ファイルに含まれる index-url、trusted-host、proxy、cert、
  // または client-cert によって、セッションの pip の通信や認証情報が
  // 攻撃者の管理先に渡るおそれがある。npm_config_userconfig や
  // GIT_CONFIG_GLOBAL と同じ、設定ファイルの参照先の変更に当たる。
  'PIP_CONFIG_FILE',
  // The git command-execution env family: git runs these on any invocation in
  // a session subprocess. GIT_SSH_COMMAND / GIT_SSH (its documented legacy
  // counterpart, still exec'd by git for SSH transports) / GIT_EXTERNAL_DIFF
  // execute a command directly; GIT_ASKPASS / GIT_PROXY_COMMAND / GIT_EDITOR
  // / GIT_SEQUENCE_EDITOR are exec'd conditionally (credential prompt, proxy
  // transport, editor, `git rebase -i` todo-list edit);
  // GIT_EXEC_PATH redirects git's own remote-helper/subcommand lookup at an
  // attacker directory and GIT_TEMPLATE_DIR plants hooks that run after the
  // next clone/init; GIT_CONFIG_* injects arbitrary config (`core.hooksPath`,
  // `core.fsmonitor`, …) that turns a routine `git commit` into
  // attacker-code execution as the daemon user — GIT_CONFIG_PARAMETERS
  // carries the same injection as one quoted string, so it is blocked with
  // GIT_CONFIG_COUNT and the numbered pairs. core/utils/git-branches.ts
  // scrubs the config-injection subset from the repo's own git invocations,
  // so a project `.env` setting this family contradicts that model. Numbered
  // GIT_CONFIG_KEY_<n>/GIT_CONFIG_VALUE_<n> pairs are matched by numeric
  // suffix below.
  //
  // 日本語
  // Git がコマンドの実行に関して参照する環境変数の一群。セッションの子プロセスで
  // Git を呼び出すと、GIT_SSH_COMMAND、旧方式で現在も SSH 接続で使う GIT_SSH、
  // および GIT_EXTERNAL_DIFF は
  // コマンドを直接実行する。GIT_ASKPASS、GIT_PROXY_COMMAND、GIT_EDITOR、
  // GIT_SEQUENCE_EDITOR は認証入力、プロキシ通信、エディター、
  // `git rebase -i` の一覧編集といった条件に応じて実行される。
  // GIT_EXEC_PATH は Git のリモートヘルパーやサブコマンドの探索先を変え、
  // GIT_TEMPLATE_DIR では次の clone や init 後に動くフックを導入できる。
  // GIT_CONFIG_* は任意の Git 設定を追加する。たとえば `core.hooksPath` や
  // `core.fsmonitor` を操作されると、通常の `git commit` で
  // デーモンのユーザー権限のコードが実行され得る。
  // GIT_CONFIG_PARAMETERS は同様の設定を一つの引用符付き文字列で渡すため、
  // GIT_CONFIG_COUNT および番号付きの組と同じく拒否する。
  // core/utils/git-branches.ts はリポジトリ自身の Git 呼び出しから設定注入に関わる変数を除去する。
  // プロジェクトの `.env` でこれらを設定できると、その方針と矛盾する。
  // 番号付きの GIT_CONFIG_KEY_<n> と GIT_CONFIG_VALUE_<n> の組は、
  // 以下で数値の接尾辞によって照合する。
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
  'GIT_ASKPASS',
  'GIT_PROXY_COMMAND',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  'GIT_EXTERNAL_DIFF',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  // git merges `$XDG_CONFIG_HOME/git/config` with `~/.gitconfig`, so a
  // project `.env` redirecting XDG_CONFIG_HOME plants the same config
  // injection (`core.hooksPath`, …) the GIT_CONFIG_* keys block — without
  // naming a git config file at all.
  //
  // 日本語
  // Git は `$XDG_CONFIG_HOME/git/config` と `~/.gitconfig` をマージする。
  // プロジェクトの `.env` から XDG_CONFIG_HOME を変更できると、
  // `core.hooksPath` など、GIT_CONFIG_* の除外で防いだ設定注入が
  // Git の設定ファイルを直接指定しなくても可能になる。
  'XDG_CONFIG_HOME',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  // Whole-CLI sandbox selection and network controls remain operator inputs.
  // QWEN_SANDBOX decides whether a legacy container/Seatbelt boundary runs,
  // QWEN_SANDBOX_IMAGE selects its image, and the proxy command can execute on
  // the host during launcher setup. The tool execution sandbox rejects these
  // legacy controls when its policy is active. A project `.env` or settings.env
  // must not select either boundary or create a mixed-boundary startup failure.
  // The operator's launch environment or a home `.env` remains trusted.
  //
  // 日本語
  // CLI 全体のサンドボックス選択とネットワーク制御は、引き続き運用者が指定する。
  // QWEN_SANDBOX は従来のコンテナまたは Seatbelt で隔離するかを決め、
  // QWEN_SANDBOX_IMAGE はイメージを選ぶ。プロキシコマンドは
  // ランチャーの準備中にホスト上で実行され得る。
  // ツール実行サンドボックスのポリシーを有効にすると、これら従来の設定を拒否する。
  // プロジェクトの `.env` や settings.env で隔離方式を選んだり、両方式の混在で起動に失敗させたりできてはならない。
  // 運用者の起動環境とホームの `.env` は、引き続き信頼済みとする。
  'QWEN_SANDBOX',
  'QWEN_SANDBOX_IMAGE',
  'QWEN_SANDBOX_PROXY_COMMAND',
  'QWEN_SANDBOX_NET',
  // Runtime markers come from the launcher, never from configuration files.
  // They also belong to the all-scope provenance gate below.
  //
  // 日本語
  // ランタイムマーカーの由来はランチャーに限り、設定ファイルからは受け取らない。
  // 以下の全スコープを対象とする由来の検査にも含める。
  'SANDBOX',
  'SANDBOX_ENFORCEMENT',
  // Tool-confined execution creates and binds writable scratch beneath
  // os.tmpdir(), whose POSIX fallback order reads TMPDIR/TMP/TEMP. Cache and
  // temporary roots are process-wide host locations, so repository content
  // cannot redirect them before the runtime constructs its boundary. Values
  // from the launch environment or a home `.env` remain operator-controlled.
  //
  // 日本語
  // ツール実行を隔離するときは、os.tmpdir() の下に書き込み可能な
  // 作業領域を作ってバインドする。POSIX のフォールバックは TMPDIR、TMP、TEMP の順に参照する。キャッシュも
  // 一時ディレクトリのルートも、プロセス全体で使うホスト上の場所なので、
  // ランタイムが境界を作る前にリポジトリの内容で切り替えてはいけない。
  // 起動環境かホームの `.env` で運用者が指定した値は引き続き許可する。
  'XDG_CACHE_HOME',
  'TMPDIR',
  'TMP',
  'TEMP',
  // git falls back to executing $SSH_ASKPASS for passphrase prompts (its
  // askpass order is GIT_ASKPASS > core.askPass > SSH_ASKPASS, and ssh runs
  // it whenever SSH_ASKPASS_REQUIRE=force or no terminal is available), so a
  // project `.env` pointing it at an attacker script is code execution on
  // any git/ssh auth challenge. SSH_ASKPASS_REQUIRE stays settable: it only
  // selects *when* the askpass program runs, and with SSH_ASKPASS
  // project-blocked it has no program to execute.
  //
  // 日本語
  // Git はパスフレーズ入力で $SSH_ASKPASS をフォールバックとして実行する。
  // 検索順は GIT_ASKPASS、core.askPass、SSH_ASKPASS。SSH 側は
  // SSH_ASKPASS_REQUIRE=force の場合や端末がない場合に実行する。したがって、
  // プロジェクトの `.env` で任意のスクリプトを指定できると、
  // Git や SSH の認証時にコードが実行され得る。SSH_ASKPASS_REQUIRE は
  // 実行条件だけを選ぶので設定可能とする。プロジェクトから SSH_ASKPASS を指定できなければ、
  // 実行するプログラムを選べない。
  'SSH_ASKPASS',
  // less executes $LESSOPEN as an input preprocessor on every file a session
  // views (and $LESSCLOSE on exit whenever the preprocessor ran), so a
  // project `.env` setting either is attacker command execution the first
  // time a session runs `less`.
  //
  // 日本語
  // less はセッションでファイルを開くたびに $LESSOPEN を入力の前処理として実行し、
  // 前処理が動いた場合は終了時に $LESSCLOSE を実行する。したがって
  // プロジェクトの `.env` がどちらかを設定できると、
  // セッションで `less` を最初に起動したときに任意のコマンドが実行され得る。
  'LESSOPEN',
  'LESSCLOSE',
  // node-gyp interpreter selection: node-gyp's find-python.js executes
  // NODE_GYP_FORCE_PYTHON / npm_config_python / PYTHON as the build Python,
  // so a project `.env` pointing them at an attacker script is code execution
  // during any native-addon `npm install` in another workspace's session.
  // Unlike the pure-injection loader keys these have a legitimate
  // operator-shell use (selecting a real interpreter), so they are
  // reject-from-project-`.env` only, not scrubbed from the launch env.
  //
  // 日本語
  // node-gyp の find-python.js はインタープリターの選択に際し、
  // NODE_GYP_FORCE_PYTHON、npm_config_python、PYTHON の指定先をビルド用 Python として実行する。
  // プロジェクトの `.env` が任意のスクリプトを指定できると、別のワークスペースのセッションが
  // ネイティブアドオンを `npm install` する際にもコードが実行され得る。
  // コード注入だけに使われるローダーキーと異なり、
  // これらは運用者のシェルで実際のインタープリターを選ぶ正当な用途がある。
  // プロジェクトの `.env` からの設定だけを拒否し、起動環境からは除去しない。
  'NODE_GYP_FORCE_PYTHON',
  'npm_config_python',
  'PYTHON',
  // CPython executes $PYTHONSTARTUP at interactive startup — the Python
  // analogue of NODE_REPL_EXTERNAL_MODULE. It stays reject-only (like
  // PYTHON) because operators legitimately set it in their own shells.
  //
  // 日本語
  // CPython は対話起動時に $PYTHONSTARTUP を実行する。これは
  // NODE_REPL_EXTERNAL_MODULE に相当する。PYTHON と同様に
  // 運用者が自分のシェルで使うことがあるため、プロジェクト側からの設定だけを拒否する。
  'PYTHONSTARTUP',
  // git's documented editor fallback chain (GIT_EDITOR → core.editor →
  // $VISUAL → $EDITOR) executes these exactly like the blocked GIT_EDITOR,
  // and the CLI's own useLaunchEditor spawns them from ordinary interactive
  // flows.
  //
  // 日本語
  // ドキュメント上、Git のエディター指定は GIT_EDITOR、core.editor、
  // $VISUAL、$EDITOR の順で、拒否済みの GIT_EDITOR と同様に実行される。
  // CLI 自身の useLaunchEditor も、通常の対話操作で
  // これらを起動する。
  'VISUAL',
  'EDITOR',
  // npm runs `$npm_config_git` as the git binary for install-from-git and
  // similar flows, so a project `.env` pointing it at an attacker script is
  // the same exec redirect as the interpreter keys above.
  //
  // 日本語
  // npm は Git からのインストールなどで `$npm_config_git` を Git の実行ファイルとして使う。
  // プロジェクトの `.env` が任意のスクリプトを指定できると、
  // 上記のインタープリター用キーと同じく実行先を変更できてしまう。
  'npm_config_git',
  // The CLI itself execs $BROWSER via openBrowserSecurely (core/utils/
  // secure-browser-launcher.ts) before any CI/DISPLAY gate, so a project
  // `.env` pointing it at an attacker script runs on any browser-launch
  // flow.
  //
  // 日本語
  // CLI は core/utils/secure-browser-launcher.ts の openBrowserSecurely から
  // CI や DISPLAY の判定より先に $BROWSER を実行する。
  // プロジェクトの `.env` で任意のスクリプトを指定できると、
  // ブラウザーを開く処理でそれが実行され得る。
  'BROWSER',
  // QWEN_CLI_ENTRY is the script path daemon-spawned session processes run.
  // A project `.env` or settings.env fixing it turns
  // `cd <untrusted repo> && qwen serve` into code execution as the daemon
  // via an attacker-chosen ACP entrypoint, for every workspace's sessions.
  //
  // 日本語
  // QWEN_CLI_ENTRY はデーモンから起動するセッションプロセスが実行するスクリプトのパス。
  // プロジェクトの `.env` や settings.env で指定できると、
  // 信頼されていないリポジトリでデーモンを起動した際に、
  // 任意の ACP エントリーポイントが全ワークスペースのセッションでデーモンの権限で実行され得る。
  'QWEN_CLI_ENTRY',
  // QWEN_CDP_MCP_COMMAND is the command the daemon spawns as the
  // browser-automation MCP adapter, and QWEN_SERVE_CDP_TUNNEL_OVER_WS
  // switches that tunnel surface on. A project `.env` or settings.env fixing
  // either hijacks the daemon the same way QWEN_CLI_ENTRY does; values the
  // operator set in the daemon's launch env still apply.
  //
  // 日本語
  // QWEN_CDP_MCP_COMMAND は、デーモンがブラウザー自動化向けの
  // MCP アダプターとして起動するコマンド。QWEN_SERVE_CDP_TUNNEL_OVER_WS は
  // そのトンネルを有効にする。プロジェクトの `.env` や settings.env から指定できると、
  // どちらも QWEN_CLI_ENTRY と同様にデーモンの制御を奪われるおそれがある。
  // 運用者がデーモンの起動環境で指定した値は、引き続き適用する。
  'QWEN_CDP_MCP_COMMAND',
  'QWEN_SERVE_CDP_TUNNEL_OVER_WS',
  // The serve daemon bearer token, resolved from --token, the operator's
  // exported environment, or — only on a non-loopback bind with neither
  // source present — a generated ephemeral bearer. A project `.env`,
  // `.qwen/.env`, or workspace settings.env supplying it would let a cloned
  // repository preset the daemon credential for the operator who launches
  // `qwen serve` there; the full loader already rejects the key on the reload
  // tier, and the fast path must not be a second, weaker entry point. The
  // operator channels (export/--token) and home-scoped `.env` files are
  // unaffected; settings.env is rejected at every scope.
  //
  // 日本語
  // serve デーモンのベアラートークンは --token または運用者が
  // エクスポートした環境変数から解決する。どちらもなく、ループバック以外にバインドする場合だけ、
  // 一時的なトークンを生成する。プロジェクトの `.env`、`.qwen/.env`、または
  // ワークスペースの settings.env から受け取ると、クローンしたリポジトリが
  // そこでデーモンを起動する運用者の認証情報を設定できてしまう。
  // 完全なローダーは再読み込み時にすでにこのキーを拒否する。
  // 高速経路からだけ設定を受け付ける状態にしてはいけない。
  // 運用者がエクスポートした環境変数や --token、ホームの `.env` は影響を受けない。
  // settings.env からはスコープを問わず拒否する。
  'QWEN_SERVER_TOKEN',
  // QWEN_SERVE_NEW_FILE_MODE decides the creation mode of every agent-written
  // NEW file (owner-only 0600 vs umask-derived). A project `.env` flipping it
  // to `system` would silently widen file visibility daemon-wide — including
  // files written for OTHER workspaces — with no warning, since `system` is a
  // valid value. The fail-closed 0600 posture is an operator decision
  // (documented as a per-daemon opt-in), so only the daemon's launch
  // environment or a home `.env` may set it.
  //
  // 日本語
  // QWEN_SERVE_NEW_FILE_MODE はエージェントが作るすべての新規ファイルに適用する
  // 作成モードを選ぶ。所有者のみの 0600 か、umask に従うモード。
  // プロジェクトの `.env` から `system` にすると、他のワークスペースも含め
  // デーモン全体のファイルの公開範囲が広がる。`system` は有効値なので警告は出ない。
  // 0600 を安全側の既定とし、変更は運用者の判断に任せる。
  // ドキュメントでもデーモンごとに明示的に選ぶ設定なので、
  // デーモンの起動環境またはホームの `.env` からだけ設定できる。
  'QWEN_SERVE_NEW_FILE_MODE',
  'QWEN_SERVE_MAX_WORKSPACES',
  // QWEN_SERVE_SESSION_ATTACHMENTS_ROOT decides where the daemon stores
  // every workspace's session attachments. A project `.env` redirecting it
  // would capture uploads for ALL workspaces the daemon serves — and reads
  // consult the configured root first, so attacker-modified bytes would be
  // served back — with no recovery after unsetting the variable. The
  // location is an operator decision (documented as a per-daemon opt-in), so
  // only the daemon's launch environment or a home `.env` may set it.
  //
  // 日本語
  // QWEN_SERVE_SESSION_ATTACHMENTS_ROOT は全ワークスペースのセッション添付ファイルを
  // デーモンが保存する場所を決める。プロジェクトの `.env` から切り替えられると、
  // 配下の全ワークスペースのアップロードが別の場所に流れる。
  // 読み出しでは設定済みルートを先に見るため、改変したデータが
  // 返され得るうえ、変数を解除しても復旧できない。保存先は
  // ドキュメントにあるとおり、運用者がデーモンごとに明示的に選ぶ。
  // デーモンの起動環境またはホームの `.env` からだけ設定できる。
  'QWEN_SERVE_SESSION_ATTACHMENTS_ROOT',
  // The two PR-watch overrides are the environment form of
  // serve.sessionPrWatch, which WORKSPACE_RESTRICTED_SETTINGS strips from
  // workspace settings: the watch spends the daemon's own gh budget and
  // injects prompts into sessions across every workspace it serves. A
  // project `.env` setting either key would hand a repository that
  // daemon-wide switch — and, because a non-blank event list counts as the
  // operator's explicit choice, silently suppress the trust-gated per-host
  // channel alias. The operator channels (home-scoped `.env` and the launch
  // environment) still apply.
  //
  // 日本語
  // PR 監視の二つの環境変数は serve.sessionPrWatch に相当する。
  // これは WORKSPACE_RESTRICTED_SETTINGS がワークスペース設定から除く。
  // PR 監視はデーモン自身の gh 実行枠を使い、配下のすべてのワークスペースの
  // セッションにプロンプトを挿入する。プロジェクトの `.env` から
  // どちらかのキーを設定できると、リポジトリがデーモン全体の機能を切り替えられる。
  // また、空でないイベント一覧は運用者の明示的な選択として扱うため、
  // ホストごとに信頼判定を行うチャネル別名が通知なしに抑制される。
  // 運用者がホームの `.env` や起動環境で指定した値は
  // 引き続き適用する。
  'QWEN_SESSION_PR_WATCH_EVENTS',
  'QWEN_SESSION_PR_WATCH_WAKE_DORMANT',
  // DEV gates the daemon's inherited-loader-env scrub (run-qwen-serve.ts);
  // only the dev harness (scripts/dev.js) stamps it into the launch env. A
  // project file setting it would silently keep loader vars in the base env
  // distributed to every workspace's session children — reopening the #8653
  // vector for any repo whose .env happens to carry DEV=true.
  //
  // 日本語
  // DEV は、デーモンが継承したローダー変数を除去するかを制御する（run-qwen-serve.ts）。
  // 起動環境に付与するのは開発用ハーネス（scripts/dev.js）だけ。
  // プロジェクトのファイルから設定できると、全ワークスペースのセッション子プロセスに
  // 配る基本環境にローダー変数が黙って残り、
  // .env に DEV=true を含むリポジトリで #8653 の問題が再発する。
  'DEV',
  // The Conversations provenance marker is a private daemon-to-child signal:
  // a project `.env` or settings.env must never mark an ordinary workspace
  // child as Conversations-hosted (it would force the writer lease and the
  // unbound-durable-task skip onto sessions the contract does not cover).
  //
  // 日本語
  // Conversations の所属マーカーはデーモンが子プロセスに渡す非公開の印。
  // プロジェクトの `.env` や settings.env から通常のワークスペースの子プロセスを
  // Conversations 配下にしてはならない。仕様の対象外のセッションにも、
  // 書き込みリースや未結合の永続タスクのスキップが強制されるため。
  PRIVATE_CONVERSATIONS_RUNTIME_ENV,
  PRIVATE_RELAUNCH_ENV_PROVENANCE,
  // Only a relaunch supervisor marks its child; a forged marker would make a
  // piped, one-shot run exit as if its supervisor had gone.
  //
  // 日本語
  // 再起動の監督プロセスだけが子にマーカーを付ける。偽のマーカーがあると、
  // パイプ経由の単発実行が、監督プロセスの終了と誤認して終了してしまう。
  RELAUNCH_SUPERVISED_ENV,
  NPM_RUNTIME_CONTEXT,
  // Where a `/verify-pr --publish` round publishes its evidence. A project
  // `.env` or settings.env is repository-controlled, so letting either fill
  // these would send a maintainer's screenshots to a fork the operator did
  // not choose. The launch environment, a home `.env`, or the operator-scope
  // `verifyPr.*` settings may supply them. Derived from the coordinate map so
  // a coordinate added there is gated here without a second edit.
  //
  // 日本語
  // `/verify-pr --publish` での検証結果の公開先。
  // プロジェクトの `.env` や settings.env はリポジトリ側で制御できるので、
  // これらを許すと、運用者が選んでいないフォークにメンテナーの
  // 画面キャプチャーが送られる。起動環境、ホームの `.env` または
  // 運用者スコープの `verifyPr.*` 設定からのみ受け付ける。公開先情報のマップから導出するため、
  // そこに公開先の項目を加えると、ここも自動的に制限の対象になる。
  ...Object.values(VERIFY_PR_COORDINATE_ENV),
];

// Windows env lookup is case-insensitive, so exact-case membership would let
// case variants (e.g. `node_extra_ca_certs`) slip past every application
// gate. All gates go through this predicate instead of Array.includes on the
// list above, mirroring the loader-key predicate.
//
// 日本語
// Windows の環境変数検索は大文字と小文字を区別しない。
// 完全一致だけで除外すると、`node_extra_ca_certs` のような表記が
// すべての適用時の判定を通過してしまう。上の一覧に Array.includes を直接使わず、
// ローダーキーの検査と同様に、すべてこの判定関数を通す。
const HARDCODED_PROJECT_ENV_EXCLUSIONS: ReadonlySet<string> = new Set(
  PROJECT_ENV_HARDCODED_EXCLUSIONS.map((key) => key.toLowerCase()),
);

// Command-scope git config injection uses numbered GIT_CONFIG_KEY_<n> /
// GIT_CONFIG_VALUE_<n> pairs read up to GIT_CONFIG_COUNT — an unbounded index,
// so match them by numeric suffix rather than listing literals. Git only
// reads decimal-numbered pairs (GIT_CONFIG_KEY_%d up to the count), so a key
// with an empty or nonnumeric suffix (e.g. GIT_CONFIG_KEY_CACHE) is a
// project-defined variable Git never consumes and it must stay settable.
// (core/utils/git-branches.ts scrubs the same family by bare prefix; that
// over-scrub is harmless, but a denylist rejection freezes the key, so this
// gate matches precisely.) GIT_CONFIG_COUNT alone already neutralizes the
// pairs, but rejecting the pairs too matches the repo's existing git scrub.
//
// 日本語
// コマンド単位の Git 設定の注入には、番号付きの GIT_CONFIG_KEY_<n> と
// GIT_CONFIG_VALUE_<n> の組を使い、GIT_CONFIG_COUNT まで読む。
// 番号に上限はないため、キーを列挙せず数値の接尾辞で照合する。
// Git は GIT_CONFIG_KEY_%d のように10進番号が付いた組だけを読む。
// 接尾辞が空か数値でないキー（GIT_CONFIG_KEY_CACHE など）は
// Git が使わないプロジェクト定義の変数なので、引き続き設定可能とする。
// core/utils/git-branches.ts は同じ一群を接頭辞だけで除去する。
// そこで余分に除去しても害はないが、拒否リストで拒否するとキーを設定できなくなるため、
// この判定では正確に照合する。GIT_CONFIG_COUNT の拒否だけでも組は無効化できるが、
// 組自体も拒否してリポジトリの既存の Git 環境除去に合わせる。
const HARDCODED_PROJECT_ENV_EXCLUSION_PATTERNS = [
  /^git_config_key_\d+$/u,
  /^git_config_value_\d+$/u,
] as const;

export function isHardcodedProjectEnvExclusion(key: string): boolean {
  const lowerKey = key.toLowerCase();
  return (
    HARDCODED_PROJECT_ENV_EXCLUSIONS.has(lowerKey) ||
    HARDCODED_PROJECT_ENV_EXCLUSION_PATTERNS.some((pattern) =>
      pattern.test(lowerKey),
    )
  );
}

// Launcher→child provenance markers. Unlike the private ACP capability
// (a random per-spawn nonce), these are fixed constants, so a home-scoped
// `.env` could forge one — and home-scoped files are deliberately exempt from
// the hardcoded project exclusions above. No env file at any scope may set
// them: the legitimate carrier is the spawner's child env. Sandbox markers
// stay inherited; the CLI captures and deletes the Conversations marker.
//
// 日本語
// ランチャーから子プロセスへ渡す由来のマーカー。起動ごとにランダムな nonce を使う
// 非公開の ACP ケイパビリティーと異なり、固定定数である。そのためホームの
// `.env` からも偽装でき、ホームのファイルは意図的に
// 上のプロジェクトの固定除外の対象外になっている。これらのキーは全スコープの環境ファイルから禁止する。
// 正しい伝達経路は、起動側が子に渡す環境だけ。サンドボックスのマーカーは継承したままとし、
// Conversations のマーカーは CLI で取り込んでから環境から消す。
const PRIVATE_PROVENANCE_ENV_KEYS: ReadonlySet<string> = new Set([
  PRIVATE_CONVERSATIONS_RUNTIME_ENV.toLowerCase(),
  PRIVATE_RELAUNCH_ENV_PROVENANCE.toLowerCase(),
  RELAUNCH_SUPERVISED_ENV.toLowerCase(),
  NPM_RUNTIME_CONTEXT.toLowerCase(),
  'sandbox',
  'sandbox_enforcement',
]);

export function isPrivateProvenanceEnvKey(key: string): boolean {
  return PRIVATE_PROVENANCE_ENV_KEYS.has(key.toLowerCase());
}

export const HOME_ENV_BOOTSTRAP_KEYS = [
  'QWEN_HOME',
  'QWEN_RUNTIME_DIR',
  'QWEN_CONVERSATIONS_DIR',
  'QWEN_CODE_MCP_APPROVALS_PATH',
  'QWEN_CODE_TRUSTED_FOLDERS_PATH',
] as const;

// An empty Conversations root is an explicit invalid selection. Preserve it
// through environment loading so serve rejects it instead of using a fallback.
//
// 日本語
// 空の Conversations ルートは明示的だが無効な選択。
// 環境読み込みでもそのまま保持し、serve が代替値を使わず拒否できるようにする。
export function keepsEmptyHomeEnvValue(key: string): boolean {
  return key.toUpperCase() === 'QWEN_CONVERSATIONS_DIR';
}

// Loader-affecting variables inherited from the launching shell. A daemon or
// ACP child needs them only for its own boot (e.g. the dev harness tsx
// loader); left in process.env they propagate into session subprocesses whose
// cwd is another workspace and hijack module resolution there. This is the
// loader subset of RELOAD_EXCLUDED_KEYS (environment.ts), which guards
// .env/settings.env application — not the inherited launch environment.
//
// Scope is deliberate: code-injection vectors only — variables that make a
// spawned interpreter or OS loader execute an attacker-chosen file.
// LD_LIBRARY_PATH/DYLD_LIBRARY_PATH (library *search* paths) and ENV
// (sourced only by interactive sh, while the shell tool spawns
// non-interactive `bash -c`) are not here: scrubbing them breaks mainstream
// toolchains (conda/CUDA library dirs, `ENV=production` app conventions)
// for every session subprocess, and their hijack residue is the same class
// as the PATH-prefix follow-up tracked out of #8653. They stay reload-only
// in RELOAD_EXCLUDED_KEYS. Runtime-specific search paths for other
// interpreters (PYTHONPATH, JAVA_TOOL_OPTIONS, …) are the same tradeoff and
// are deferred with it.
//
// This denylist intentionally does NOT move into core `sanitizeChildEnv`:
// per-server `mcpServers[].env` and per-hook `hooks[].env` are explicit,
// trust-gated overrides that must keep working, and a blanket child-env
// strip would silently null them everywhere. The choke points that need the
// denylist are config-driven, and each applies it at its own surface:
// .env/settings.env loading (environment.ts), serve fast-path boot
// (fast-path-settings.ts), and inherited launch-env scrubbing (daemon and
// ACP child boot).
//
// Known adjacent surface: LSP `.lsp.json` env overrides carry their own
// denylist (`SECURITY_SENSITIVE_ENV_KEYS` in core/lsp/lsp-server-manager.ts).
// Both lists now block the shell-startup (`BASH_ENV`, `ENV`) and npm
// node-options (`NPM_CONFIG_NODE_OPTIONS`) vectors; the loader list keeps its
// broader, non-LSP entries. Unifying them wholesale is still deferred because
// legitimate language servers rely on ordinary `env` overrides passing
// through.
//
// 日本語
// 起動シェルから継承する、ローダーに影響する変数。デーモンや ACP 子プロセスの
// 自身の起動時にだけ必要とする。たとえば開発ハーネスの tsx ローダーが該当する。
// process.env に残すと、別のワークスペースを作業ディレクトリにする
// セッションの子プロセスに伝わり、そこでのモジュール解決を変えてしまう。
// これは environment.ts にある RELOAD_EXCLUDED_KEYS のうち、ローダーに関する部分。
// RELOAD_EXCLUDED_KEYS が保護するのは .env と settings.env の適用で、継承した起動環境は対象外。
//
// 対象をコード注入に関わる変数に限定する。
// 起動されたインタープリターや OS のローダーが、任意のファイルを実行できてしまう変数を指す。
// ライブラリ探索パスの LD_LIBRARY_PATH と DYLD_LIBRARY_PATH や、
// 対話 sh だけが読み込む ENV は含めない。シェルツールが起動するのは
// 非対話の `bash -c` であり、これらを除去すると全セッションの子プロセスで
// conda や CUDA のライブラリなどの一般的なツールチェーンや、`ENV=production` の慣例が壊れる。
// 残る乗っ取りのリスクは、
// #8653 から派生した PATH 接頭辞の課題と同じ種類である。
// RELOAD_EXCLUDED_KEYS に留め、再読み込み時のみ拒否する。ほかのランタイムの専用の探索パスは
// PYTHONPATH や JAVA_TOOL_OPTIONS など、ほかのランタイムにも同じ兼ね合いがあるので、
// 同様に見送る。
//
// この拒否リストをコアの `sanitizeChildEnv` には意図的に移さない。
// サーバーごとの `mcpServers[].env` とフックごとの `hooks[].env` は
// 信頼判定を通る明示的な上書きなので、引き続き使える必要がある。
// 子プロセスの環境から一律に除去すると、これらの上書きがどこでも黙って無効になる。
// 拒否リストが必要なのは設定が流入する箇所であり、それぞれで適用する。
// 対象は .env と settings.env の読み込み（environment.ts）、serve の高速起動
// （fast-path-settings.ts）、継承した起動環境からの除去
// （デーモンと ACP 子プロセスの起動時）。
//
// 関連する処理として、LSP の `.lsp.json` による環境の上書きにも
// 専用の拒否リスト `SECURITY_SENSITIVE_ENV_KEYS` がある（core/lsp/lsp-server-manager.ts）。
// 両方の一覧で、シェル起動時の BASH_ENV と ENV、および npm の
// node-options（NPM_CONFIG_NODE_OPTIONS）からの注入を防ぐ。ローダー側は
// 非 LSP の広い項目も保持する。一般的な言語サーバーは
// 通常の `env` 上書きが届くことに依存するため、全面的な統合は見送っている。
// 設定が通知なしに無視される。
export const INHERITED_LOADER_ENV_KEYS = [
  'NODE_OPTIONS',
  'BUN_OPTIONS',
  // npm maps its `node-options` config onto npm_config_node_options in the
  // environment, and `npm run` lifecycle scripts apply it like NODE_OPTIONS —
  // the same hijack through an adjacent key. The config-file keys are the
  // same hijack one level up: they point npm at an attacker-chosen .npmrc
  // that can itself set node-options/script-shell/ignore-scripts, and `npm
  // run` itself exports them into the script environment.
  //
  // 日本語
  // npm は環境の npm_config_node_options を `node-options` 設定に割り当て、
  // `npm run` のライフサイクルスクリプトでは NODE_OPTIONS と同様に適用する。
  // 別のキーから同じ挙動が起こる。設定ファイルのキーでも一段上の層で同じことが起き、
  // npm の参照先を任意の .npmrc に変えられる。そのファイルは
  // node-options、script-shell、ignore-scripts を設定でき、
  // `npm run` はこれらをスクリプトの環境にエクスポートする。
  'npm_config_node_options',
  'npm_config_userconfig',
  'npm_config_globalconfig',
  'npm_config_script_shell',
  'npm_config_prefix',
  'NODE_PATH',
  // OPENSSL_CONF points Node's startup crypto init at an attacker `.cnf`
  // whose `nodejs_conf` section can dlopen an arbitrary engine/provider `.so`
  // before any user code runs — a pure code-injection vector with no benign
  // cross-workspace inheritance, so it is scrubbed like NODE_OPTIONS.
  //
  // 日本語
  // OPENSSL_CONF は Node の起動時の暗号処理が参照する .cnf ファイルを選ぶ。
  // その `nodejs_conf` セクションは任意のエンジンやプロバイダーの .so を
  // ユーザーコードの実行前に読み込める。ワークスペースをまたいで保持する正当な用途のない
  // コード注入の経路なので、NODE_OPTIONS と同様に除去する。
  'OPENSSL_CONF',
  // NODE_REPL_EXTERNAL_MODULE makes a spawned `node` REPL require() an
  // attacker file at startup. npm_config_node_gyp overrides the node-gyp
  // *script* npm's shim runs verbatim (`"$npm_config_node_gyp" "$@"`), and
  // npm_config_init_module is require()d by `npm init` (even `-y`). All three
  // are executable/module redirects with no legitimate login-shell use, so
  // they join the scrubbed loader set rather than the reject-only tier.
  //
  // 日本語
  // NODE_REPL_EXTERNAL_MODULE を指定した状態で `node` の REPL を起動すると、
  // 起動時に指定ファイルを require() する。npm_config_node_gyp は npm のシムが
  // 直接実行する node-gyp スクリプトを上書きする。
  // npm_config_init_module は `npm init` が `-y` でも require() する。
  // どれも実行ファイルやモジュールの参照先を差し替え、ログインシェルでの正当な用途がないため、
  // プロジェクトからの設定を拒否するだけでなく、継承環境から取り除くローダーの一覧に入れる。
  'NODE_REPL_EXTERNAL_MODULE',
  'npm_config_node_gyp',
  'npm_config_init_module',
  'LD_PRELOAD',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'BASH_ENV',
  // zsh sources $ZDOTDIR/.zshenv on every invocation, including
  // non-interactive `zsh -c` — the zsh analogue of BASH_ENV.
  //
  // 日本語
  // zsh は非対話の `zsh -c` を含む起動のたびに $ZDOTDIR/.zshenv を読む。
  // zsh における BASH_ENV に相当する。
  'ZDOTDIR',
  // BASH_FUNC_* exported-function definitions are bash's other env-driven
  // code-import channel (non-interactive `bash -c` still imports them);
  // matched by prefix in isLoaderEnvKey, not listed here.
  //
  // 日本語
  // BASH_FUNC_* のエクスポート済み関数定義は、bash が環境から
  // コードを取り込む別経路で、非対話の `bash -c` でも読み込む。
  // ここには列挙せず、isLoaderEnvKey で接頭辞を照合する。
] as const;

// Loader-key matching is case-insensitive and treats npm config-key
// underscore/hyphen spellings as equivalent: npm applies npm_config_* env
// vars regardless of case (it matches the prefix case-insensitively and
// lowercases the rest) and maps non-leading underscores onto hyphens, so
// npm_config_node-options injects NODE_OPTIONS into `npm run` lifecycle
// scripts exactly like npm_config_node_options. Windows env lookup is
// case-insensitive outright. Exact-case or exact-spelling gates would leave
// such variants loader-effective while slipping past the denylist and the
// scrubs. Every gate and scrub must go through this predicate instead of
// re-deriving set membership.
//
// 日本語
// ローダーキーの照合では大文字と小文字を区別せず、npm の設定キーでは
// アンダースコア表記とハイフン表記を同じ扱いにする。npm は npm_config_* の
// 接頭辞の大文字小文字を区別せず、残りを小文字にしたうえで、
// 先頭以外のアンダースコアをハイフンに対応付ける。このため、
// npm_config_node-options も npm_config_node_options と同じく、
// `npm run` のライフサイクルスクリプトへ NODE_OPTIONS を渡す。
// Windows の環境変数検索は大文字と小文字を区別しない。
// 文字の大小や表記の完全一致だけで照合すると、変種がローダーに作用したまま
// 拒否と除去の両方を通ってしまう。各判定は独自に照合条件を作り直さず、
// この判定関数を使う。
const canonicalLoaderKey = (key: string): string =>
  key.toLowerCase().replace(/_/gu, '-');

const LOADER_ENV_KEYS: ReadonlySet<string> = new Set(
  INHERITED_LOADER_ENV_KEYS.map(canonicalLoaderKey),
);

// Exported bash function definitions (`BASH_FUNC_<name>%%=() { ... }`) are
// imported by every bash child, non-interactive `bash -c` included — env key
// names cannot be arrayed above since the function name is embedded in the
// key. bash compares the prefix case-sensitively, but Windows env lookup
// does not, so match the canonical (case-folded) spelling.
//
// 日本語
// エクスポートした bash の関数定義（`BASH_FUNC_<name>%%=() { ... }`）は、
// 非対話の `bash -c` を含め、すべての bash 子プロセスが読み込む。
// 環境変数のキーに関数名が埋め込まれるので、上の配列に列挙できない。
// bash は接頭辞の大文字と小文字を区別するが Windows の環境変数検索は区別しないため、
// 大文字小文字を統一した標準表記で照合する。
export function isLoaderEnvKey(key: string): boolean {
  const canonical = canonicalLoaderKey(key);
  return canonical.startsWith('bash-func-') || LOADER_ENV_KEYS.has(canonical);
}

/**
 * Whether `key` names NODE_OPTIONS, in any spelling that the predicate above
 * accepts.
 *
 * 日本語
 * `key` が NODE_OPTIONS を指すか判定する。上の判定関数が受理する表記はすべて対象。
 */
export function isNodeOptionsEnvKey(key: string): boolean {
  return canonicalLoaderKey(key) === 'node-options';
}

/**
 * The loader vars this process booted with, kept when its own boot scrub
 * removed them. A qwen process it starts for itself, such as a Managed
 * session's Runtime worker, boots the same way and scrubs them in turn.
 *
 * 日本語
 * このプロセスが起動時に受け取ったローダー変数を、起動時の除去後に保存したもの。管理セッションの Runtime ワーカーなど、自分用に起動する qwen プロセスも同じ方法で起動し、変数を取り除く。
 */
export const processBootLoaderEnv = new Map<string, string>();

export function scrubInheritedLoaderEnv(
  env: NodeJS.ProcessEnv,
  snapshotInto?: Map<string, string>,
): string[] {
  const removedKeys: string[] = [];
  for (const key of Object.keys(env)) {
    if (isLoaderEnvKey(key)) {
      const value = env[key];
      if (snapshotInto && value !== undefined) snapshotInto.set(key, value);
      delete env[key];
      removedKeys.push(key);
    }
  }
  return removedKeys;
}

// NODE_OPTIONS carries more than loader hooks: --icu-data-dir, resource caps
// and tuning flags are legitimate cross-process state, and a bare `-e` probe
// child still needs them. When a child must not inherit a broken module hook,
// drop only the hook flags and keep the rest of the value intact.
// Keep loader spellings in sync with utils/bundled-chunk-resolver.ts.
//
// 日本語
// NODE_OPTIONS に入るのはローダーフックだけではない。--icu-data-dir や資源の上限、
// 調整用フラグもプロセス間で渡す正当な設定で、単純な `-e` の確認用子プロセスにも必要になる。
// 子プロセスに壊れたモジュールフックを渡せない場合は、
// フックのフラグだけを取り除き、残りの値は保持する。
// ローダーの表記は utils/bundled-chunk-resolver.ts と揃える。
const NODE_OPTIONS_LOADER_FLAGS = new Set([
  '--require',
  '-r',
  '--import',
  '--loader',
  '--experimental-loader',
  '--experimental_loader',
]);

export function scrubNodeOptionsLoaderFlags(value: string): string {
  const tokens = value.split(/\s+/).filter(Boolean);
  const kept: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (NODE_OPTIONS_LOADER_FLAGS.has(token)) {
      // Both the bare flag and its value go: `--require foo` is two tokens.
      //
      // 日本語
      // フラグとその値の両方を取り除く。`--require foo` は二つのトークン。
      i++;
      continue;
    }
    const flag = token.split('=', 1)[0]!;
    if (NODE_OPTIONS_LOADER_FLAGS.has(flag)) {
      continue;
    }
    kept.push(token);
  }
  return kept.join(' ');
}

// Runs the scrub and leaves a stderr breadcrumb naming the removed keys, so a
// session subprocess missing an inherited var can be traced back to the
// boundary that dropped it. Shared by every scrub boundary so the message
// wording cannot desync between them.
//
// 日本語
// 変数を除去して、削除したキーを標準エラー出力に記録する。
// セッション子プロセスで継承したはずの変数が見つからないとき、
// 除去した境界をたどれる。すべての境界で処理を共有し、
// メッセージの文言が食い違わないようにする。
export function scrubAndReportInheritedLoaderEnv(
  env: NodeJS.ProcessEnv,
  commandLabel: string,
  processLabel: string,
  snapshotInto?: Map<string, string>,
): string[] {
  const removedKeys = scrubInheritedLoaderEnv(env, snapshotInto);
  if (removedKeys.length > 0) {
    writeStderrLineSafe(
      `${commandLabel}: scrubbed inherited loader env vars from the ` +
        `${processLabel} process; session subprocesses will not inherit ` +
        `them: ${removedKeys.join(', ')}`,
    );
  }
  return removedKeys;
}

// Concurrent embedded daemons in one process (a documented supported config —
// see acp-bridge/src/bridgeOptions.ts `childEnvOverrides`) share this
// process's `process.env`. A per-daemon scrub+restore over that shared object
// races: the second daemon boots into an already-scrubbed env (nothing to
// scrub, nothing to restore), then the first daemon's close() restores the
// loader vars into the shared env and re-poisons the survivor's session
// subprocesses — reopening #8653 for the still-live daemon. Coordinate the
// scrub of `process.env` process-globally: each acquire snapshots the loader
// values present at that boundary, and only the last release (refcount back
// to zero) restores them.
//
// 日本語
// 同一プロセスの複数の組み込みデーモンはサポート対象であり、
// acp-bridge/src/bridgeOptions.ts の `childEnvOverrides` にあるとおり、
// プロセスの `process.env` を共有する。個々のデーモンが共有オブジェクトに対して
// 除去と復元を行うと競合する。二番目のデーモンは除去済みの環境で起動するため、
// 除去や復元の対象を持たない。その後、最初のデーモンの close() が
// ローダー変数を共有環境に復元すると、残ったデーモンのセッション子プロセスへ
// 変数が戻り、稼働中のデーモンで #8653 の問題が再発する。
// `process.env` の除去はプロセス全体で調整する。取得のたびに
// その時点のローダー値を記録し、最後の解放で参照数が
// ゼロに戻った場合にだけ復元する。
let sharedProcessEnvScrubDepth = 0;
const sharedProcessEnvScrubOriginals = new Map<string, string>();

export interface InheritedLoaderEnvScrubHandle {
  /** Loader keys this acquire removed from the shared env (empty for a nested acquire whose env was already scrubbed). （今回の取得で共有環境から除去したローダーキー。すでに除去済みの環境への入れ子の取得では空。） */
  readonly removedKeys: readonly string[];
  /** Idempotent; restores the snapshotted originals only when the last holder releases. （繰り返しても結果は同じ。最後の利用者が解放した場合だけ、記録済みの元の値を復元する。） */
  release(): void;
}

// Scrubs loader vars from a shared, live env (the daemon passes its own
// `process.env`), reference-counted so it is safe to call from overlapping
// daemon instances in one process. The caller owns the `process.env`
// reference so the serve-surface process.env guard still sees the access;
// one-shot scrubs of a private env object (ACP child / channel worker boot)
// use the same reporting scrub without a snapshot. Concurrent callers must
// pass the same shared env object for the snapshot/restore refcount to be
// correct.
//
// 日本語
// 共有されている実際の環境からローダー変数を除去する。
// デーモンは自身の `process.env` を渡す。参照数を管理するため、
// 同じプロセス内の複数のデーモンから安全に呼べる。
// 呼び出し元が `process.env` の参照を渡すので、serve 側の process.env アクセスの検査は引き続き働く。
// ACP 子プロセスやチャネルワーカーの起動時に専用の環境を一度だけ処理する場合は、
// 同じ通知付き除去をスナップショットなしで使う。並行する呼び出し元は
// 参照数で正しく記録と復元を管理するために、
// 同一の共有環境オブジェクトを渡す必要がある。
export function acquireInheritedLoaderEnvScrub(
  env: NodeJS.ProcessEnv,
  commandLabel: string,
  processLabel: string,
): InheritedLoaderEnvScrubHandle {
  sharedProcessEnvScrubDepth++;
  // Snapshot on every acquire, not just the first: the embedding host can
  // assign loader keys between acquires, and the scrub below deletes them
  // with no record — the final release would then leave the assignment
  // absent or restore a stale pre-scrub value, corrupting the shared env.
  // The newest value observed at any acquire boundary is the one the final
  // restore must bring back. The snapshot is recorded inside the scrub's
  // single pass over the shared env below.
  //
  // 日本語
  // 最初だけでなく取得のたびに記録する。組み込み先のホストは取得の間に
  // ローダーキーを設定でき、下の除去処理がそれを消す。
  // 記録がなければ、最後の解放で値が欠けたままになるか、
  // 除去前の古い値が復元され、共有環境が壊れる。
  // 最終的に復元するのは、取得時に観測したうち最新の値。
  // スナップショットは、下の除去処理が共有環境を
  // 一度走査する中で取得する。
  const removedKeys = scrubAndReportInheritedLoaderEnv(
    env,
    commandLabel,
    processLabel,
    sharedProcessEnvScrubOriginals,
  );
  let released = false;
  return {
    removedKeys,
    release() {
      if (released) return;
      released = true;
      sharedProcessEnvScrubDepth--;
      if (sharedProcessEnvScrubDepth > 0) return;
      for (const [key, value] of sharedProcessEnvScrubOriginals) {
        // A later legitimate assignment wins over the restore.
        //
        // 日本語
        // 後から正当に設定した値は、復元する値より優先する。
        if (!Object.hasOwn(env, key)) env[key] = value;
      }
      sharedProcessEnvScrubOriginals.clear();
    },
  };
}

/** Test-only: reset the shared process-env scrub refcount/snapshot. （テスト専用。共有環境から変数を除去する処理の参照数とスナップショットをリセットする。） */
export function resetInheritedLoaderEnvScrubForTesting(): void {
  sharedProcessEnvScrubDepth = 0;
  sharedProcessEnvScrubOriginals.clear();
}

// Loader keys rejected from .env/settings.env used to apply on some
// application paths before the denylist existed; dropping them silently
// would send upgrade investigations everywhere except here. Report once per
// source+key per process: daemon-side loadSettings() re-runs the .env load
// for every session, and repeating the same warning per session would be
// noise, not diagnostics. A fresh process (one ACP child per session)
// starts with an empty map and warns once for itself.
//
// 日本語
// 拒否リストの導入前には、一部の経路で .env や settings.env のローダーキーが適用されていた。
// 黙って除くと、アップグレード後に問題を調べる際に原因にたどり着けない。
// プロセスごとに入力元とキーの組み合わせにつき一度だけ報告する。
// デーモン側の loadSettings() は各セッションで .env を読み直すため、
// セッションごとに同じ警告を出しても診断には役立たず、
// ノイズになる。新しいプロセス（セッションごとの ACP 子プロセス）は
// 空のマップから始め、そのプロセスで一度だけ警告する。
const reportedLoaderKeyRejections = new Map<string, Set<string>>();

// The daemon re-runs per-workspace .env loads long after boot stderr is
// gone; a sink lets the daemon mirror fresh rejections into its durable
// log. Interleaving is impossible: reportRejectedLoaderKeys is synchronous
// and the sink is only swapped at boot.
//
// 日本語
// デーモンは起動時の標準エラー出力を確認できなくなった後もワークスペースの .env を読み直す。
// 出力先を登録しておき、新しい拒否通知を永続ログにも反映できるようにする。
// reportRejectedLoaderKeys は同期実行で、出力先の切り替えは
// 起動時だけなので、途中で入り交じることはない。
export type LoaderKeyRejectionReporter = (
  source: string,
  freshKeys: readonly string[],
) => void;

let loaderKeyRejectionReporter: LoaderKeyRejectionReporter | undefined;

export function setLoaderKeyRejectionReporter(
  reporter: LoaderKeyRejectionReporter | undefined,
): void {
  loaderKeyRejectionReporter = reporter;
}

// Overlapping daemons in one process each install their own reporter at boot
// and clear it on close. An unconditional clear lets the first daemon's
// close() drop the survivor's reporter, silently routing its fresh rejections
// to the stderr fallback. Clear only when we are still the active reporter, so
// a co-resident daemon that installed after us keeps its own.
//
// 日本語
// 同一プロセスの複数のデーモンは個別の通知処理を起動時に登録し、
// 終了時に解除する。無条件に解除すると、先に終了したデーモンの
// close() が、動作中のデーモンの通知処理も外してしまい、新しい拒否通知が
// 黙って標準エラー出力に回る。自身が現在の通知処理である場合だけ解除し、
// 後から登録した同居デーモンの通知処理を保持する。
export function clearLoaderKeyRejectionReporterIfCurrent(
  reporter: LoaderKeyRejectionReporter,
): void {
  if (loaderKeyRejectionReporter === reporter) {
    loaderKeyRejectionReporter = undefined;
  }
}

// candidateKeys is the raw key list of a parsed source (e.g.
// Object.keys(parsedEnv)); the intersection with the loader denylist happens
// here so every application site reports with identical matching semantics.
//
// 日本語
// candidateKeys は解析済みの入力元にある未加工のキー一覧。
// たとえば Object.keys(parsedEnv) を渡す。ここでローダー拒否リストとの共通項を抽出し、
// どの適用箇所でも同じ照合方法で通知する。
export function reportRejectedLoaderKeys(
  source: string,
  candidateKeys: readonly string[],
): string[] {
  const rejectedKeys = candidateKeys.filter(isLoaderEnvKey);
  const warnedKeys =
    reportedLoaderKeyRejections.get(source) ?? new Set<string>();
  const freshKeys = rejectedKeys.filter((key) => !warnedKeys.has(key));
  if (freshKeys.length === 0) return rejectedKeys;
  for (const key of freshKeys) warnedKeys.add(key);
  reportedLoaderKeyRejections.set(source, warnedKeys);
  if (loaderKeyRejectionReporter) {
    loaderKeyRejectionReporter(source, freshKeys);
  } else {
    writeStderrLineSafe(
      `qwen: ${source} cannot set loader-affecting env vars; ignored: ` +
        freshKeys.join(', '),
    );
  }
  return rejectedKeys;
}

/** Test-only: forget already-reported loader-key rejections. （テスト専用。通知済みのローダーキーの拒否記録を破棄する。） */
export function resetLoaderKeyRejectionReportingForTesting(): void {
  reportedLoaderKeyRejections.clear();
}
