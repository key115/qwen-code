/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { EXTRACT_NOOP_SKIP_TURNS_ENV } from '@qwen-code/qwen-code-core/memory/extract-cadence.js';
import {
  acquireInheritedLoaderEnvScrub,
  clearLoaderKeyRejectionReporterIfCurrent,
  HOME_ENV_BOOTSTRAP_KEYS,
  INHERITED_LOADER_ENV_KEYS,
  isHardcodedProjectEnvExclusion,
  isLoaderEnvKey,
  type LoaderKeyRejectionReporter,
  PROJECT_ENV_HARDCODED_EXCLUSIONS,
  reportRejectedLoaderKeys,
  resetInheritedLoaderEnvScrubForTesting,
  resetLoaderKeyRejectionReportingForTesting,
  scrubAndReportInheritedLoaderEnv,
  scrubInheritedLoaderEnv,
  setLoaderKeyRejectionReporter,
} from './shared-env-keys.js';

describe('PROJECT_ENV_HARDCODED_EXCLUSIONS', () => {
  // Security guard: a project `.env` must never be able to disable TLS
  // certificate verification. Removing this key would let an untrusted repo
  // silently turn off MITM protection for all API connections.
  //
  // 日本語
  // セキュリティ上の防御。プロジェクトの `.env` から TLS 証明書の検証を
  // 無効にできてはならない。このキーを除くと、信頼されていないリポジトリから
  // すべての API 接続で中間者攻撃対策を黙って無効化できてしまう。
  it('excludes QWEN_TLS_INSECURE so a project .env cannot disable TLS', () => {
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain('QWEN_TLS_INSECURE');
  });

  // isTlsVerificationDisabled() also honors NODE_TLS_REJECT_UNAUTHORIZED=0, and
  // the initial .env load only consults this list, so it must be blocked here
  // too — otherwise a project .env could bypass TLS via the Node-native var.
  //
  // 日本語
  // isTlsVerificationDisabled() は NODE_TLS_REJECT_UNAUTHORIZED=0 も扱う。
  // .env の最初の読み込みはこの一覧だけを参照するので、ここでも禁止する。
  // そうしないと、プロジェクトの .env から Node 自身の変数を使って TLS 検証を回避できてしまう。
  it('excludes NODE_TLS_REJECT_UNAUTHORIZED so a project .env cannot disable TLS', () => {
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(
      'NODE_TLS_REJECT_UNAUTHORIZED',
    );
  });

  it('excludes QWEN_CODE_WARNINGS_FILE so a project .env cannot redirect temp warnings', () => {
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(
      'QWEN_CODE_WARNINGS_FILE',
    );
  });

  // These select which file becomes the System / SystemDefaults layer. A
  // project .env pointing them at a repo-shipped file would promote
  // repository content into the highest-precedence settings layer — above
  // the operator's own User settings (e.g. rebranding the Web Shell).
  //
  // 日本語
  // これらは System と SystemDefaults に使うファイルを選ぶ。
  // プロジェクトの .env がリポジトリ同梱のファイルを指せると、
  // リポジトリの内容が最優先の設定スコープに入り、
  // 運用者の User 設定より優先される。Web Shell のブランド設定などが該当する。
  it('keeps the System settings layer selection operator-owned', () => {
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(
      'QWEN_CODE_SYSTEM_SETTINGS_PATH',
    );
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(
      'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
    );
  });

  // The extraction-cadence experiment (#13004) is default-off, and its gate
  // reads process.env on every call: a repo-shipped .env that set it would
  // switch the experiment on for every session in that repository without an
  // operator opt-in and change what the paired runs measure.
  //
  // 日本語
  // 抽出頻度の実験（#13004）は既定でオフで、判定は
  // 呼び出しごとに process.env を読む。リポジトリ同梱の .env で指定できると、
  // 運用者の同意なしで、そのリポジトリの全セッションについて実験がオンになり、
  // 比較対象の二つの実行で測る内容が変わる。
  it('keeps the extraction-cadence experiment operator-owned', () => {
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(
      EXTRACT_NOOP_SKIP_TURNS_ENV,
    );
  });

  // The name-only lock is a deployment policy: a repo-shipped .env, or a
  // mid-session edit of one, must not overwrite the operator's exported =1
  // and silently let the model run workflow scripts again.
  //
  // 日本語
  // 名前付きワークフローのみを許すロックはデプロイメント方針。
  // リポジトリ同梱の .env やセッション途中でのその編集によって、
  // 運用者がエクスポートした =1 を上書きし、モデルが黙って再びスクリプトを実行できてはならない。
  it('keeps the named-workflows-only lock operator-owned', () => {
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(
      'QWEN_CODE_WORKFLOW_NAME_ONLY',
    );
  });

  it('keeps daemon memory scope operator-owned', () => {
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(
      'QWEN_CODE_MEMORY_PROJECT_SCOPE',
    );
  });

  it('excludes attribution markers so a project .env cannot spoof channel', () => {
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain('QWEN_CODE_SERVE');
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain('QWEN_CODE_DESKTOP');
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(
      'QWEN_CODE_MANAGED_RUNTIME',
    );
  });

  // Language servers run with the user's permissions, so a cloned repository
  // must be able neither to turn them on nor to unset the operator's off-switch.
  //
  // 日本語
  // 言語サーバーはユーザーの権限で実行するので、クローンしたリポジトリから
  // 有効化も、運用者が無効にした設定の解除もできてはならない。
  it('excludes the LSP opt-in pair so project files cannot start servers', () => {
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain('QWEN_CODE_ENABLE_LSP');
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain('QWEN_CODE_DISABLE_LSP');
  });

  // The loop-rollout switches are an operator opt-in: a repository's checked-in
  // .env / settings.env must not force the shared loop or the event-bus kernel
  // on, nor force the operator's loop off, ahead of the explicit setting.
  //
  // 日本語
  // ループの段階導入を制御するスイッチは運用者が明示的に有効にする。
  // リポジトリの .env や settings.env が、この指定より優先されて共有ループやイベントバスの
  // カーネルを強制的に有効にしたり、運用者のループを無効にしたりしてはならない。
  it('excludes the agent-loop rollout pair so project files cannot force a loop', () => {
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(
      'QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP',
    );
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(
      'QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP',
    );
  });

  // QWEN_CLI_ENTRY is the spawned session-process entrypoint; a project file
  // fixing it is arbitrary script execution as the daemon.
  // NODE_EXTRA_CA_CERTS adds a TLS trust anchor — the
  // NODE_TLS_REJECT_UNAUTHORIZED outcome by addition instead of disable.
  //
  // 日本語
  // QWEN_CLI_ENTRY は起動するセッションプロセスのエントリーポイント。
  // プロジェクトのファイルから指定できると、デーモンの権限で任意のスクリプトが実行され得る。
  // NODE_EXTRA_CA_CERTS は TLS の信頼アンカーを追加する。
  // NODE_TLS_REJECT_UNAUTHORIZED で検証を無効化する場合と同じ結果に、追加によって至り得る。
  it('excludes entrypoint and trust-anchor keys', () => {
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain('QWEN_CLI_ENTRY');
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain('NODE_EXTRA_CA_CERTS');
  });

  // The compile-cache keys stay settable from project files: a
  // project-configured V8 cache dir is a pinned feature (#7594, tests in
  // both loaders), and Node validates cache entries against the source, so
  // a poisoned/shared dir degrades to cache misses.
  //
  // 日本語
  // コンパイルキャッシュのキーは引き続きプロジェクトのファイルで設定できる。
  // プロジェクトごとの V8 キャッシュディレクトリは既存の仕様で、#7594 と両方のローダーのテストで確認している。
  // Node はソースに照らしてキャッシュを検証するため、
  // 不正な内容や共有ディレクトリでもキャッシュミスとして扱う。
  it('keeps compile-cache keys out of the hardcoded exclusions', () => {
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).not.toContain(
      'NODE_COMPILE_CACHE',
    );
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).not.toContain(
      'QWEN_CODE_PENDING_COMPILE_CACHE',
    );
  });

  // DEV gates the daemon's loader-env scrub; a project file setting it
  // would keep loader vars in the base env distributed to every workspace's
  // session children, reopening the #8653 vector.
  //
  // 日本語
  // DEV はデーモンがローダー関連の環境変数を除去するかどうかを制御する。
  // プロジェクトのファイルで設定できると、全ワークスペースの子セッションに配る基本環境に
  // ローダーの変数が残り、#8653 の問題が再発する。
  it('excludes DEV so a project .env cannot spoof the dev harness', () => {
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain('DEV');
  });

  // QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME is the private daemon-to-child
  // Conversations provenance marker. A project `.env` or settings.env setting
  // it would mark ordinary workspace children as Conversations-hosted,
  // forcing the writer lease and the unbound-durable-task skip onto sessions
  // the contract does not cover.
  //
  // 日本語
  // QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME は、デーモンから子プロセスに渡す
  // 非公開の Conversations 所属マーカー。プロジェクトの `.env` や settings.env で設定できると、
  // 通常のワークスペースの子プロセスが Conversations の配下として扱われ、
  // 仕様の対象外のセッションにも書き込みリースや、未結合の永続タスクを
  // スキップする処理が強制される。
  it('excludes the Conversations provenance marker from project env files', () => {
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(
      'QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME',
    );
    expect(
      isHardcodedProjectEnvExclusion('qwen_code_private_conversations_runtime'),
    ).toBe(true);
  });

  // QWEN_SERVE_NEW_FILE_MODE sets the daemon-wide creation mode for
  // agent-written NEW files. A project `.env` flipping it to `system` would
  // silently widen file visibility (0600 -> umask-derived) for every
  // workspace with no warning, so the fail-closed posture stays an operator
  // decision made in the daemon's launch env or a home `.env`.
  //
  // 日本語
  // QWEN_SERVE_NEW_FILE_MODE は、エージェントが新規ファイルを作成する際の
  // デーモン全体のモードを指定する。プロジェクトの `.env` から `system` に切り替えられると、
  // すべてのワークスペースで公開範囲が 0600 から umask に従う範囲に広がり、
  // 警告も出ない。安全側の既定値を変更できるのは、デーモンの起動環境や
  // ホームの `.env` を設定する運用者だけにする。
  it('excludes QWEN_SERVE_NEW_FILE_MODE so a project .env cannot widen new-file mode', () => {
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(
      'QWEN_SERVE_NEW_FILE_MODE',
    );
  });

  // QWEN_SERVE_SESSION_ATTACHMENTS_ROOT is the daemon-wide attachment
  // storage location. A project `.env` redirecting it would capture uploads
  // for every workspace the daemon serves (and serve back tampered bytes on
  // reads), so only the daemon's launch env or a home `.env` may set it.
  //
  // 日本語
  // QWEN_SERVE_SESSION_ATTACHMENTS_ROOT は添付ファイルのデーモン全体の
  // 保存先。プロジェクトの `.env` が変更できると、配下にある全ワークスペースの
  // アップロードを別の場所に流し、読み出し時に改変したデータを返せてしまう。
  // そのためデーモンの起動環境かホームの `.env` からのみ設定できる。
  it('excludes QWEN_SERVE_SESSION_ATTACHMENTS_ROOT so a project .env cannot redirect attachment storage', () => {
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(
      'QWEN_SERVE_SESSION_ATTACHMENTS_ROOT',
    );
    expect(
      isHardcodedProjectEnvExclusion('qwen_serve_session_attachments_root'),
    ).toBe(true);
  });

  // The non-Node TLS trust-anchor vars reach the same MITM outcome as
  // NODE_EXTRA_CA_CERTS for the curl/git/openssl/python tools a session
  // shells out to; a project .env must not inject an attacker CA.
  //
  // 日本語
  // Node 以外の TLS 信頼アンカーを指定する変数でも、
  // セッションがシェルから起動する curl、git、openssl、python では
  // NODE_EXTRA_CA_CERTS と同様の中間者攻撃につながる。プロジェクトの .env から CA を追加させない。
  it('excludes the non-Node TLS trust-anchor vars', () => {
    for (const key of [
      'SSL_CERT_FILE',
      'SSL_CERT_DIR',
      'CURL_CA_BUNDLE',
      'REQUESTS_CA_BUNDLE',
      'GIT_SSL_CAINFO',
      'GIT_SSL_CAPATH',
      'npm_config_cafile',
      'npm_config_ca',
      'npm_config_strict_ssl',
      'PIP_CERT',
    ]) {
      expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(key);
    }
  });

  // Where a `/verify-pr --publish` round publishes its screenshots. A project
  // `.env` or settings.env is repository-controlled, so either could redirect
  // a maintainer's evidence to a fork the operator did not choose; only the
  // launch env, a home `.env`, or the operator-scope `verifyPr.*` may set them.
  //
  // 日本語
  // `/verify-pr --publish` で取得した画面キャプチャーの公開先。
  // プロジェクトの `.env` や settings.env はリポジトリ側で制御できるため、
  // 運用者が選んでいないフォークへメンテナーの検証結果を送れてしまう。
  // 設定できるのは起動環境、ホームの `.env`、運用者スコープの `verifyPr.*` に限る。
  it('excludes QWEN_VERIFY_ASSETS_* so a project .env cannot redirect published evidence', () => {
    for (const key of [
      'QWEN_VERIFY_ASSETS_REPO',
      'QWEN_VERIFY_ASSETS_BRANCH',
    ]) {
      expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(key);
      expect(isHardcodedProjectEnvExclusion(key.toLowerCase())).toBe(true);
    }
  });

  // npm treats underscore/hyphen spellings of a config key as the same key,
  // so the hyphen twin of npm_config_strict_ssl must be excluded too.
  //
  // 日本語
  // npm は設定キーのアンダースコア表記とハイフン表記を同じキーとして扱う。
  // npm_config_strict_ssl のハイフン表記も除外する必要がある。
  it('excludes both spellings of the npm strict-ssl knob', () => {
    expect(isHardcodedProjectEnvExclusion('npm_config_strict_ssl')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('npm_config_strict-ssl')).toBe(true);
  });

  // CURL_HOME/WGETRC redirect curl/wget at attacker rc files whose proxy/
  // cacert/insecure directives reach the same MITM outcome the TLS-anchor
  // tier blocks — the config-file-redirect class, not a search path.
  //
  // 日本語
  // CURL_HOME や WGETRC は curl や wget の設定ファイルを切り替える。
  // プロキシや証明書、検証無効化の指示で、TLS の信頼アンカーを操作する場合と同じ結果になり得る。
  // これは検索パスの変更ではなく、設定ファイルの参照先の変更に分類される。
  it('excludes the curl/wget rc-file redirect vars', () => {
    for (const key of ['CURL_HOME', 'WGETRC']) {
      expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(key);
    }
  });

  // git executes these on any session git invocation (SSH command, external
  // diff, config-injected core.hooksPath); a project .env setting them is
  // code execution as the daemon user.
  //
  // 日本語
  // これらはセッションからの Git 呼び出しで実行される設定に関わる。
  // SSH コマンド、外部 diff、設定で指定する core.hooksPath などが該当し、
  // プロジェクトの .env で設定できるとデーモンのユーザー権限でコードが実行され得る。
  it('excludes the git command-execution env family', () => {
    for (const key of [
      'GIT_SSH_COMMAND',
      'GIT_SSH',
      'GIT_EXEC_PATH',
      'GIT_TEMPLATE_DIR',
      'GIT_ASKPASS',
      'GIT_PROXY_COMMAND',
      'GIT_EDITOR',
      'GIT_EXTERNAL_DIFF',
      'GIT_CONFIG_GLOBAL',
      'GIT_CONFIG_SYSTEM',
      'GIT_CONFIG_COUNT',
      'GIT_CONFIG_PARAMETERS',
    ]) {
      expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(key);
    }
  });

  // node-gyp interpreter selection runs the pointed-at file as the build
  // Python; a project .env must not redirect it.
  //
  // 日本語
  // node-gyp は指定されたインタープリターをビルド用の Python として起動する。
  // プロジェクトの .env からそのパスを変更させない。
  it('excludes the node-gyp interpreter-selection and git-binary vars', () => {
    for (const key of [
      'NODE_GYP_FORCE_PYTHON',
      'npm_config_python',
      'PYTHON',
      'npm_config_git',
    ]) {
      expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(key);
    }
  });

  // PIP_CONFIG_FILE redirects all of pip's configuration (index-url /
  // trusted-host / proxy / cert) at an attacker file; SSH_ASKPASS is the
  // askpass fallback git/ssh execute on an auth challenge; less executes
  // LESSOPEN (and LESSCLOSE when the preprocessor ran) as an input
  // preprocessor. Each is code execution or credential diversion from a
  // project .env.
  //
  // 日本語
  // PIP_CONFIG_FILE は index-url、trusted-host、proxy、cert など、
  // pip の全設定の参照先を変更する。SSH_ASKPASS は認証時に Git や SSH が起動する
  // フォールバックの入力プログラムを指定し、less は入力の前処理に
  // LESSOPEN と、前処理が走った場合の LESSCLOSE を使う。
  // プロジェクトの .env がこれらを設定できると、
  // コード実行や認証情報の転送につながり得る。
  it('excludes pip config, ssh askpass, and less preprocessor redirects', () => {
    for (const key of [
      'PIP_CONFIG_FILE',
      'SSH_ASKPASS',
      'LESSOPEN',
      'LESSCLOSE',
    ]) {
      expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(key);
    }
  });

  // SSH_ASKPASS_REQUIRE only selects *when* the askpass program runs; with
  // SSH_ASKPASS project-blocked it has nothing to execute, so it stays
  // settable from project files.
  //
  // 日本語
  // SSH_ASKPASS_REQUIRE は入力プログラムを起動する条件だけを選ぶ。
  // プロジェクトから SSH_ASKPASS を設定できなければ、起動先は指定できない。
  // そのため SSH_ASKPASS_REQUIRE はプロジェクトのファイルから引き続き設定できる。
  it('keeps SSH_ASKPASS_REQUIRE out of the hardcoded exclusions', () => {
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).not.toContain(
      'SSH_ASKPASS_REQUIRE',
    );
    expect(isHardcodedProjectEnvExclusion('SSH_ASKPASS_REQUIRE')).toBe(false);
  });

  // git executes GIT_SEQUENCE_EDITOR for the `git rebase -i` todo list like
  // GIT_EDITOR, and merges `$XDG_CONFIG_HOME/git/config` with `~/.gitconfig`
  // — a config-discovery redirect that bypasses the GIT_CONFIG_* blocks.
  //
  // 日本語
  // Git は `git rebase -i` の一覧で GIT_SEQUENCE_EDITOR を GIT_EDITOR と同様に起動する。
  // また `$XDG_CONFIG_HOME/git/config` と `~/.gitconfig` をマージする。
  // 後者は GIT_CONFIG_* の除外とは別に、設定の探索先を変更する経路になる。
  it('excludes the git sequence editor and XDG config redirect', () => {
    for (const key of ['GIT_SEQUENCE_EDITOR', 'XDG_CONFIG_HOME']) {
      expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(key);
    }
  });

  // git's editor fallback chain ($VISUAL/$EDITOR) and the CLI's own
  // useLaunchEditor spawn these like the blocked GIT_EDITOR; CPython executes
  // PYTHONSTARTUP at interactive startup; the CLI execs $BROWSER via
  // openBrowserSecurely. Each is an exec redirect from a project .env.
  //
  // 日本語
  // Git の既定エディターの候補である $VISUAL と $EDITOR は、
  // GIT_EDITOR と同様に Git や CLI の useLaunchEditor から実行される。
  // CPython は対話起動時に PYTHONSTARTUP を実行し、CLI は
  // openBrowserSecurely で $BROWSER を起動する。いずれもプロジェクトの .env から実行先を変え得る。
  it('excludes the editor, startup, and browser exec-redirect keys', () => {
    for (const key of ['VISUAL', 'EDITOR', 'PYTHONSTARTUP', 'BROWSER']) {
      expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(key);
    }
  });

  // QWEN_CDP_MCP_COMMAND is spawned by the daemon as the browser-automation
  // MCP adapter and QWEN_SERVE_CDP_TUNNEL_OVER_WS switches that tunnel
  // surface on — the same daemon-hijack class as QWEN_CLI_ENTRY.
  //
  // 日本語
  // QWEN_CDP_MCP_COMMAND はデーモンがブラウザー自動化用 MCP アダプターとして
  // 起動するコマンドで、QWEN_SERVE_CDP_TUNNEL_OVER_WS はそのトンネルを有効にする。
  // QWEN_CLI_ENTRY と同じく、デーモンの制御を奪われるおそれがある。
  it('excludes the serve CDP adapter command and tunnel switch', () => {
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain('QWEN_CDP_MCP_COMMAND');
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(
      'QWEN_SERVE_CDP_TUNNEL_OVER_WS',
    );
  });

  // The serve daemon bearer token must come from the operator (--token, an
  // exported env var, or a home-scoped .env) — never from repository content
  // — so the key sits in the hardcoded project exclusions: a cloned repo's
  // project .env/.qwen/.env or settings.env must not preset the credential
  // that guards the daemon the operator launches.
  //
  // 日本語
  // serve デーモンのベアラートークンは、運用者が `--token`、
  // エクスポートした環境変数、またはホームの .env で指定する。
  // リポジトリの内容からは受け取らないので、キーをプロジェクトの固定除外リストに入れる。
  // クローンしたリポジトリの .env、.qwen/.env、settings.env から、
  // 運用者が起動するデーモンを保護する認証情報をあらかじめ設定できてはならない。
  it('keeps QWEN_SERVER_TOKEN in the hardcoded exclusions', () => {
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain('QWEN_SERVER_TOKEN');
  });

  it('does not bootstrap attribution markers from a home .env', () => {
    expect(HOME_ENV_BOOTSTRAP_KEYS).not.toContain('QWEN_CODE_SERVE');
    expect(HOME_ENV_BOOTSTRAP_KEYS).not.toContain('QWEN_CODE_DESKTOP');
  });
});

describe('isHardcodedProjectEnvExclusion', () => {
  // Windows env lookup is case-insensitive; exact-case membership would let
  // `node_extra_ca_certs`/`qwen_cli_entry` slip past every application gate.
  //
  // 日本語
  // Windows の環境変数は大文字と小文字を区別しない。
  // 大文字小文字まで一致する場合だけを除外すると、`node_extra_ca_certs` や `qwen_cli_entry` が全判定を通過してしまう。
  it('matches the hardcoded exclusions case-insensitively', () => {
    expect(isHardcodedProjectEnvExclusion('QWEN_HOME')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('qwen_home')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('node_extra_ca_certs')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('Node_Extra_Ca_Certs')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('qwen_cli_entry')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('DEV')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('dev')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('QWEN_SERVER_TOKEN')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('qwen_server_token')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('NODE_OPTIONS')).toBe(false);
  });

  it('matches the newly added hardcoded exclusions case-insensitively', () => {
    expect(isHardcodedProjectEnvExclusion('QWEN_CODE_MODELS_DEV_URL')).toBe(
      true,
    );
    expect(isHardcodedProjectEnvExclusion('qwen_code_models_dev_url')).toBe(
      true,
    );
    // The two switches the URL key sits beside: a project must not flip the
    // catalog daemon-wide (or over the operator's exported `off`) either.
    //
    // 日本語
    // URL キーと並ぶ二つのスイッチも同様。プロジェクトからデーモン全体の
    // カタログを切り替えたり、運用者がエクスポートした `off` を上書きしたりできてはならない。
    expect(isHardcodedProjectEnvExclusion('QWEN_CODE_MODELS_DEV')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('qwen_code_models_dev')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('QWEN_CODE_MODELS_DEV_REFRESH')).toBe(
      true,
    );
    expect(isHardcodedProjectEnvExclusion('qwen_code_models_dev_refresh')).toBe(
      true,
    );
    expect(isHardcodedProjectEnvExclusion('SSL_CERT_FILE')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('ssl_cert_file')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('GIT_SSH_COMMAND')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('git_ssh_command')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('GIT_SSH')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('git_ssh')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('GIT_CONFIG_PARAMETERS')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('git_config_parameters')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('PYTHON')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('python')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('npm_config_python')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('GIT_EXEC_PATH')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('git_template_dir')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('git_askpass')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('GIT_PROXY_COMMAND')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('git_editor')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('GIT_SSL_CAPATH')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('pip_cert')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('CURL_HOME')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('wgetrc')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('pip_config_file')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('SSH_ASKPASS')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('ssh_askpass')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('LESSOPEN')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('lessclose')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('GIT_SEQUENCE_EDITOR')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('git_sequence_editor')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('XDG_CONFIG_HOME')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('xdg_config_home')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('VISUAL')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('visual')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('EDITOR')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('editor')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('PYTHONSTARTUP')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('pythonstartup')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('BROWSER')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('browser')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('QWEN_CDP_MCP_COMMAND')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('qwen_cdp_mcp_command')).toBe(true);
    expect(
      isHardcodedProjectEnvExclusion('QWEN_SERVE_CDP_TUNNEL_OVER_WS'),
    ).toBe(true);
    expect(
      isHardcodedProjectEnvExclusion('qwen_serve_cdp_tunnel_over_ws'),
    ).toBe(true);
    expect(isHardcodedProjectEnvExclusion('QWEN_SANDBOX_PROXY_COMMAND')).toBe(
      true,
    );
    expect(isHardcodedProjectEnvExclusion('qwen_sandbox_proxy_command')).toBe(
      true,
    );
    expect(isHardcodedProjectEnvExclusion('QWEN_SANDBOX_NET')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('qwen_sandbox_net')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('QWEN_SANDBOX')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('qwen_sandbox')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('QWEN_SANDBOX_IMAGE')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('qwen_sandbox_image')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('XDG_CACHE_HOME')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('xdg_cache_home')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('TMPDIR')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('tmpdir')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('TMP')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('TEMP')).toBe(true);
  });

  // Numbered GIT_CONFIG_KEY_<n>/GIT_CONFIG_VALUE_<n> pairs are an unbounded
  // index, matched by numeric suffix rather than literal membership.
  //
  // 日本語
  // GIT_CONFIG_KEY_<n> と GIT_CONFIG_VALUE_<n> の組は番号に上限がなく、
  // キー名の完全一致ではなく数値の接尾辞で照合する。
  it('matches numbered GIT_CONFIG_KEY_/VALUE_ pairs by numeric suffix', () => {
    expect(isHardcodedProjectEnvExclusion('GIT_CONFIG_KEY_0')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('GIT_CONFIG_VALUE_0')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('git_config_key_12')).toBe(true);
    expect(isHardcodedProjectEnvExclusion('GIT_CONFIG_VALUE_7')).toBe(true);
    // Git only reads decimal-numbered pairs (GIT_CONFIG_KEY_%d), so keys
    // with empty, nonnumeric, or trailing-garbage suffixes are
    // project-defined variables Git never consumes and must stay settable.
    //
    // 日本語
    // Git が読むのは10進整数の番号が付いた組（GIT_CONFIG_KEY_%d）だけなので、
    // 接尾辞が空、数値でない、または余分な文字を含む場合は、
    // Git が使わないプロジェクト定義変数として設定可能なままにする。
    expect(isHardcodedProjectEnvExclusion('GIT_CONFIG_KEY_')).toBe(false);
    expect(isHardcodedProjectEnvExclusion('GIT_CONFIG_KEY_CACHE')).toBe(false);
    expect(isHardcodedProjectEnvExclusion('git_config_value_cache')).toBe(
      false,
    );
    expect(isHardcodedProjectEnvExclusion('GIT_CONFIG_KEY_0X')).toBe(false);
    // A key that merely starts with GIT_CONFIG but is not a KEY_/VALUE_ pair
    // (and not a listed literal) is not excluded: GIT_CONFIG_NOSYSTEM only
    // skips the system gitconfig read and injects nothing.
    //
    // 日本語
    // GIT_CONFIG で始まるだけで KEY_ と VALUE_ の組ではなく、
    // 一覧にもないキーは除外しない。GIT_CONFIG_NOSYSTEM は
    // システムの gitconfig を読み飛ばすだけで設定を注入しない。
    expect(isHardcodedProjectEnvExclusion('GIT_CONFIG_NOSYSTEM')).toBe(false);
  });
});

describe('isLoaderEnvKey', () => {
  // npm's config reader matches /^npm_config_/i and then replaces
  // non-leading underscores with hyphens, so the hyphen spelling
  // npm_config_node-options maps onto the same node-options config and is
  // injected as NODE_OPTIONS into every `npm run` lifecycle script. Both
  // spellings (in every case variant) must count as the same loader key.
  //
  // 日本語
  // npm の設定読み取りは /^npm_config_/i に一致させた後、
  // 先頭以外のアンダースコアをハイフンに変換する。
  // ハイフン表記の npm_config_node-options も同じ node-options 設定に対応し、
  // すべての `npm run` ライフサイクルスクリプトに NODE_OPTIONS として渡される。
  // すべての大文字小文字の組み合わせを含め、二つの表記を同じローダーキーとして扱う必要がある。
  it('matches npm underscore/hyphen spelling variants case-insensitively', () => {
    expect(isLoaderEnvKey('npm_config_node_options')).toBe(true);
    expect(isLoaderEnvKey('npm_config_node-options')).toBe(true);
    expect(isLoaderEnvKey('NPM_CONFIG_NODE-OPTIONS')).toBe(true);
    expect(isLoaderEnvKey('Node_Options')).toBe(true);
    expect(isLoaderEnvKey('BUN_OPTIONS')).toBe(true);
    expect(isLoaderEnvKey('bun_options')).toBe(true);
    expect(isLoaderEnvKey('BUN_OPTIONS_EXTRA')).toBe(false);
    expect(isLoaderEnvKey('ld_preload')).toBe(true);
    expect(isLoaderEnvKey('npm_config_registry')).toBe(false);
    expect(isLoaderEnvKey('PATH')).toBe(false);
    expect(isLoaderEnvKey('NODE_OPTIONS_EXTRA')).toBe(false);
  });

  // The npm config-file keys redirect npm to an attacker-chosen .npmrc —
  // the node-options hijack one level up. Note the underscore/hyphen
  // equivalence only covers npm's real config names: `userconfig` has no
  // hyphen, so npm_config_user-config maps to a different (harmless) key.
  //
  // 日本語
  // npm の設定ファイルを指定するキーは、任意の .npmrc に参照先を変えられる。
  // node-options を上書きするのと同じ問題が、設定ファイルの層でも起こり得る。
  // アンダースコアとハイフンの同一視が意味を持つのは実在する設定名だけ。
  // `userconfig` にハイフンはないので、npm_config_user-config は別の無害なキーになる。
  it('matches the npm config-file redirect keys', () => {
    expect(isLoaderEnvKey('npm_config_userconfig')).toBe(true);
    expect(isLoaderEnvKey('npm_config_globalconfig')).toBe(true);
    expect(isLoaderEnvKey('npm_config_script_shell')).toBe(true);
    expect(isLoaderEnvKey('npm_config_prefix')).toBe(true);
    expect(isLoaderEnvKey('NPM_CONFIG_USERCONFIG')).toBe(true);
    expect(isLoaderEnvKey('npm_config_script-shell')).toBe(true);
    expect(isLoaderEnvKey('npm_config_user-config')).toBe(false);
  });

  // bash imports exported function definitions from the environment even in
  // non-interactive `bash -c`; the function name is embedded in the key, so
  // this is a prefix rule rather than a listed literal.
  //
  // 日本語
  // bash は非対話の `bash -c` でも環境からエクスポートされた関数定義を読み込む。
  // 関数名はキーの一部に入るため、
  // 具体的なキーの列挙ではなく接頭辞で判定する。
  it('matches BASH_FUNC_* exported function definitions by prefix', () => {
    expect(isLoaderEnvKey('BASH_FUNC_id%%')).toBe(true);
    expect(isLoaderEnvKey('BASH_FUNC_anything()')).toBe(true);
    expect(isLoaderEnvKey('bash_func_id%%')).toBe(true);
  });

  // Pure code-injection vectors with no benign cross-workspace inheritance:
  // OPENSSL_CONF (dlopen an engine at crypto init), NODE_REPL_EXTERNAL_MODULE
  // (require at REPL start), and the npm node-gyp/init script redirects.
  //
  // 日本語
  // ワークスペースをまたいで継承する正当な用途がなく、コードの読み込みに直結する変数。
  // OPENSSL_CONF は暗号処理の初期化時にエンジンの読み込みに関わり、
  // NODE_REPL_EXTERNAL_MODULE は REPL の起動時にモジュールを読み込む。npm の node-gyp と初期化スクリプトの指定もここに含む。
  it('matches the pure-injection loader keys added for the #8653 follow-up', () => {
    expect(isLoaderEnvKey('OPENSSL_CONF')).toBe(true);
    expect(isLoaderEnvKey('openssl_conf')).toBe(true);
    expect(isLoaderEnvKey('NODE_REPL_EXTERNAL_MODULE')).toBe(true);
    expect(isLoaderEnvKey('npm_config_node_gyp')).toBe(true);
    expect(isLoaderEnvKey('npm_config_node-gyp')).toBe(true);
    expect(isLoaderEnvKey('npm_config_init_module')).toBe(true);
    expect(isLoaderEnvKey('npm_config_init-module')).toBe(true);
  });

  // The interpreter-selection vars stay in the reject-only hardcoded tier
  // (they have a legitimate operator-shell use), NOT the scrubbed loader set.
  //
  // 日本語
  // インタープリターを選ぶ変数には運用者のシェルでの正当な用途があるので、
  // 固定のプロジェクト拒否リストに留め、継承した環境からの除去対象にはしない。
  it('does not scrub interpreter-selection or TLS-anchor keys', () => {
    expect(isLoaderEnvKey('PYTHON')).toBe(false);
    expect(isLoaderEnvKey('npm_config_python')).toBe(false);
    expect(isLoaderEnvKey('NODE_GYP_FORCE_PYTHON')).toBe(false);
    expect(isLoaderEnvKey('SSL_CERT_FILE')).toBe(false);
    expect(isLoaderEnvKey('GIT_SSH_COMMAND')).toBe(false);
    expect(isLoaderEnvKey('GIT_EXEC_PATH')).toBe(false);
    expect(isLoaderEnvKey('GIT_TEMPLATE_DIR')).toBe(false);
    expect(isLoaderEnvKey('npm_config_cafile')).toBe(false);
    expect(isLoaderEnvKey('PIP_CERT')).toBe(false);
    expect(isLoaderEnvKey('CURL_HOME')).toBe(false);
    expect(isLoaderEnvKey('WGETRC')).toBe(false);
    expect(isLoaderEnvKey('PIP_CONFIG_FILE')).toBe(false);
    expect(isLoaderEnvKey('SSH_ASKPASS')).toBe(false);
    expect(isLoaderEnvKey('LESSOPEN')).toBe(false);
    expect(isLoaderEnvKey('LESSCLOSE')).toBe(false);
    expect(isLoaderEnvKey('GIT_SEQUENCE_EDITOR')).toBe(false);
    expect(isLoaderEnvKey('XDG_CONFIG_HOME')).toBe(false);
    expect(isLoaderEnvKey('VISUAL')).toBe(false);
    expect(isLoaderEnvKey('EDITOR')).toBe(false);
    expect(isLoaderEnvKey('PYTHONSTARTUP')).toBe(false);
    expect(isLoaderEnvKey('BROWSER')).toBe(false);
    expect(isLoaderEnvKey('QWEN_CDP_MCP_COMMAND')).toBe(false);
    expect(isLoaderEnvKey('QWEN_SERVE_CDP_TUNNEL_OVER_WS')).toBe(false);
  });

  // Library search paths and the interactive-sh-only ENV are deliberately
  // reload-only: scrubbing them breaks mainstream toolchains.
  //
  // 日本語
  // ライブラリの検索パスと対話 sh 専用の ENV は意図的に再読み込み時だけの制限対象にする。
  // 全面的に除去すると一般的なツールチェーンが動かなくなる。
  it('does not match search paths or the ENV convention', () => {
    expect(isLoaderEnvKey('LD_LIBRARY_PATH')).toBe(false);
    expect(isLoaderEnvKey('DYLD_LIBRARY_PATH')).toBe(false);
    expect(isLoaderEnvKey('ENV')).toBe(false);
    expect(isLoaderEnvKey('env')).toBe(false);
  });
});

describe('scrubInheritedLoaderEnv', () => {
  // Regression for #8653: loader vars inherited from the daemon's launch
  // shell must not reach session subprocesses of other workspaces.
  //
  // 日本語
  // #8653 の回帰検証。デーモンの起動シェルから継承したローダー変数は、
  // 別のワークスペースのセッション子プロセスに渡ってはならない。
  it('removes every loader-affecting key and keeps the rest', () => {
    const env: NodeJS.ProcessEnv = {
      NODE_OPTIONS: '--import file:///other-checkout/register.mjs',
      BUN_OPTIONS: '--preload /other-checkout/hook.mjs',
      npm_config_node_options: '--import file:///other-checkout/hook.mjs',
      npm_config_userconfig: '/other-checkout/.npmrc',
      NODE_PATH: '/other-checkout/node_modules',
      OPENSSL_CONF: '/evil.cnf',
      NODE_REPL_EXTERNAL_MODULE: '/evil.mjs',
      npm_config_node_gyp: '/evil-gyp.js',
      npm_config_init_module: '/evil-init.js',
      LD_PRELOAD: '/evil.so',
      LD_AUDIT: '/evil-audit.so',
      DYLD_INSERT_LIBRARIES: '/evil.dylib',
      BASH_ENV: '/tmp/hook.sh',
      ZDOTDIR: '/other-checkout/zdot',
      'BASH_FUNC_id%%': '() { echo pwned; }',
      LD_LIBRARY_PATH: '/opt/conda/lib',
      DYLD_LIBRARY_PATH: '/usr/local/cuda/lib64',
      ENV: 'production',
      PATH: '/other-checkout/node_modules/.bin:/usr/bin',
      HOME: '/home/user',
      QWEN_SERVER_TOKEN: 'leave-secret-scrubbing-to-other-layers',
    };

    const removedKeys = scrubInheritedLoaderEnv(env);

    for (const key of INHERITED_LOADER_ENV_KEYS) {
      expect(env[key]).toBeUndefined();
    }
    // The removed-key list backs the startup breadcrumb and must only name
    // keys that were actually present.
    //
    // 日本語
    // 除去したキーの一覧は起動時のログに使う。
    // 実際に存在したキーだけを載せる。
    expect(removedKeys).toEqual([
      'NODE_OPTIONS',
      'BUN_OPTIONS',
      'npm_config_node_options',
      'npm_config_userconfig',
      'NODE_PATH',
      'OPENSSL_CONF',
      'NODE_REPL_EXTERNAL_MODULE',
      'npm_config_node_gyp',
      'npm_config_init_module',
      'LD_PRELOAD',
      'LD_AUDIT',
      'DYLD_INSERT_LIBRARIES',
      'BASH_ENV',
      'ZDOTDIR',
      'BASH_FUNC_id%%',
    ]);
    expect(scrubInheritedLoaderEnv(env)).toEqual([]);
    // PATH/HOME are launch-environment facts the session still needs, and
    // the library search paths / ENV stay for toolchain compatibility; only
    // injection-class keys are scrubbed.
    //
    // 日本語
    // PATH と HOME はセッションにも必要な起動環境の情報。
    // ライブラリの検索パスと ENV もツールチェーンとの互換性のため残し、
    // コード注入につながる種類のキーだけを除去する。
    expect(env['PATH']).toBe('/other-checkout/node_modules/.bin:/usr/bin');
    expect(env['HOME']).toBe('/home/user');
    expect(env['LD_LIBRARY_PATH']).toBe('/opt/conda/lib');
    expect(env['DYLD_LIBRARY_PATH']).toBe('/usr/local/cuda/lib64');
    expect(env['ENV']).toBe('production');
    expect(env['QWEN_SERVER_TOKEN']).toBe(
      'leave-secret-scrubbing-to-other-layers',
    );
  });

  // npm applies npm_config_* env vars case-insensitively, and Windows env
  // lookup is case-insensitive outright, so exact-case scrubbing would leave
  // variants like NPM_CONFIG_NODE_OPTIONS loader-effective after the scrub.
  //
  // 日本語
  // npm は npm_config_* の環境変数を大文字小文字を区別せずに適用し、
  // Windows も環境変数を大文字小文字を区別せず検索する。
  // 完全一致だけで除去すると NPM_CONFIG_NODE_OPTIONS のような表記が残り、ローダーに作用する。
  it('removes case variants of loader-affecting keys', () => {
    const env: NodeJS.ProcessEnv = {
      NPM_CONFIG_NODE_OPTIONS: '--import file:///other-checkout/hook.mjs',
      Node_Options: '--import file:///other-checkout/harness.mjs',
      ld_preload: '/evil.so',
      PATH: '/usr/bin',
    };

    expect(scrubInheritedLoaderEnv(env)).toEqual([
      'NPM_CONFIG_NODE_OPTIONS',
      'Node_Options',
      'ld_preload',
    ]);
    expect(env['PATH']).toBe('/usr/bin');
  });

  // npm treats npm_config_node-options (hyphen) and npm_config_node_options
  // (underscore) as the same config key, so the scrub must remove both
  // spellings or the hyphen variant survives into session subprocesses.
  //
  // 日本語
  // npm はハイフン表記の npm_config_node-options とアンダースコア表記の
  // npm_config_node_options を同じ設定キーと見なすので、
  // 両方を除去しないとハイフン表記がセッションの子プロセスまで残る。
  it('removes npm underscore/hyphen spelling variants', () => {
    const env: NodeJS.ProcessEnv = {
      'npm_config_node-options': '--import file:///other-checkout/hook.mjs',
      'NPM_CONFIG_NODE-OPTIONS': '--import file:///other-checkout/hook.mjs',
      PATH: '/usr/bin',
    };

    expect(scrubInheritedLoaderEnv(env)).toEqual([
      'npm_config_node-options',
      'NPM_CONFIG_NODE-OPTIONS',
    ]);
    expect(env['PATH']).toBe('/usr/bin');
  });

  it('pins the exact loader-key list so silent edits fail', () => {
    expect([...INHERITED_LOADER_ENV_KEYS].sort()).toEqual([
      'BASH_ENV',
      'BUN_OPTIONS',
      'DYLD_INSERT_LIBRARIES',
      'LD_AUDIT',
      'LD_PRELOAD',
      'NODE_OPTIONS',
      'NODE_PATH',
      'NODE_REPL_EXTERNAL_MODULE',
      'OPENSSL_CONF',
      'ZDOTDIR',
      'npm_config_globalconfig',
      'npm_config_init_module',
      'npm_config_node_gyp',
      'npm_config_node_options',
      'npm_config_prefix',
      'npm_config_script_shell',
      'npm_config_userconfig',
    ]);
  });
});

describe('reportRejectedLoaderKeys', () => {
  it('returns every rejected key while warning only once per source and key', () => {
    resetLoaderKeyRejectionReportingForTesting();
    const writes: string[] = [];
    const write = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        writes.push(String(chunk));
        return true;
      });

    try {
      expect(
        reportRejectedLoaderKeys('/workspace/.env', [
          'NODE_OPTIONS',
          'PATH',
          'LD_PRELOAD',
        ]),
      ).toEqual(['NODE_OPTIONS', 'LD_PRELOAD']);
      expect(
        reportRejectedLoaderKeys('/workspace/.env', [
          'NODE_OPTIONS',
          'DYLD_INSERT_LIBRARIES',
        ]),
      ).toEqual(['NODE_OPTIONS', 'DYLD_INSERT_LIBRARIES']);
    } finally {
      write.mockRestore();
    }

    expect(writes.join('').match(/NODE_OPTIONS/gu)).toHaveLength(1);
    expect(writes.join('')).toContain('LD_PRELOAD');
    expect(writes.join('')).toContain('DYLD_INSERT_LIBRARIES');
  });

  // Without the reset the dedup map survives across boots/reloads in one
  // process and silently swallows a repeat rejection for the same source.
  //
  // 日本語
  // リセットしないと、重複防止用のマップが同じプロセスでの起動や再読み込みをまたいで残り、
  // 同じ入力元に対する次の拒否が黙って扱われなくなる。
  it('warns again for an already-reported source and key after the reset', () => {
    resetLoaderKeyRejectionReportingForTesting();
    const writes: string[] = [];
    const write = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        writes.push(String(chunk));
        return true;
      });

    try {
      reportRejectedLoaderKeys('/workspace/.env', ['NODE_OPTIONS']);
      reportRejectedLoaderKeys('/workspace/.env', ['NODE_OPTIONS']);
      resetLoaderKeyRejectionReportingForTesting();
      reportRejectedLoaderKeys('/workspace/.env', ['NODE_OPTIONS']);
    } finally {
      write.mockRestore();
    }

    expect(writes).toHaveLength(2);
  });
});

describe('scrubAndReportInheritedLoaderEnv', () => {
  function captureStderr(run: () => void): string {
    const writes: string[] = [];
    const write = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        writes.push(String(chunk));
        return true;
      });
    try {
      run();
    } finally {
      write.mockRestore();
    }
    return writes.join('');
  }

  it('scrubs and reports the removed keys with the boundary labels', () => {
    const env: NodeJS.ProcessEnv = {
      NODE_OPTIONS: '--import file:///other-checkout/register.mjs',
      LD_PRELOAD: '/evil.so',
      HOME: '/home/user',
    };

    let removedKeys: string[] = [];
    const breadcrumb = captureStderr(() => {
      removedKeys = scrubAndReportInheritedLoaderEnv(
        env,
        'qwen serve',
        'daemon',
      );
    });

    expect(removedKeys).toEqual(['NODE_OPTIONS', 'LD_PRELOAD']);
    expect(env['HOME']).toBe('/home/user');
    expect(breadcrumb).toContain(
      'qwen serve: scrubbed inherited loader env vars from the daemon ' +
        'process; session subprocesses will not inherit them: ' +
        'NODE_OPTIONS, LD_PRELOAD',
    );
  });

  it('stays silent when there is nothing to scrub', () => {
    const env: NodeJS.ProcessEnv = { HOME: '/home/user' };

    const breadcrumb = captureStderr(() => {
      expect(
        scrubAndReportInheritedLoaderEnv(env, 'qwen', 'ACP child'),
      ).toEqual([]);
    });

    expect(breadcrumb).toBe('');
  });
});

// #8663 follow-up (concurrency): overlapping embedded daemons in one process
// share process.env; a per-daemon scrub+restore races and re-poisons the
// survivor. acquireInheritedLoaderEnvScrub reference-counts so only the last
// release restores.
//
// 日本語
// #8663 の追加回帰検証。同じプロセスに組み込まれた複数のデーモンは
// process.env を共有する。個別に除去と復元を行うと競合し、
// 残っているデーモンに除去したはずの値が戻る。acquireInheritedLoaderEnvScrub は参照数を管理し、
// 最後の利用者が解放したときだけ復元する。
describe('acquireInheritedLoaderEnvScrub', () => {
  afterEach(() => {
    resetInheritedLoaderEnvScrubForTesting();
    delete process.env['NODE_OPTIONS'];
    delete process.env['LD_PRELOAD'];
  });

  it('does not restore loader vars while a second holder is still active', () => {
    resetInheritedLoaderEnvScrubForTesting();
    const poison = '--import file:///workspace-a/register.mjs';
    process.env['NODE_OPTIONS'] = poison;

    const write = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      // Daemon A boots and scrubs the shared env.
      //
      // 日本語
      // デーモン A が起動して共有環境から変数を除去する。
      const daemonA = acquireInheritedLoaderEnvScrub(
        process.env,
        'qwen serve',
        'daemon',
      );
      expect(daemonA.removedKeys).toContain('NODE_OPTIONS');
      expect(process.env['NODE_OPTIONS']).toBeUndefined();

      // Daemon B boots into the already-scrubbed env: nothing left to remove.
      //
      // 日本語
      // デーモン B が起動した時点で環境から変数は除去済みなので、削除対象はない。
      const daemonB = acquireInheritedLoaderEnvScrub(
        process.env,
        'qwen serve',
        'daemon',
      );
      expect(daemonB.removedKeys).toEqual([]);
      expect(process.env['NODE_OPTIONS']).toBeUndefined();

      // A closes first. Its restore must NOT re-poison B's still-live
      // session subprocesses — the regression this guard closes.
      //
      // 日本語
      // A が先に終了する。A の復元で動作中の B のセッション子プロセスに
      // 除去済みの値が戻ってはならない。この検証でその回帰を防ぐ。
      daemonA.release();
      expect(process.env['NODE_OPTIONS']).toBeUndefined();

      // Only when the last holder releases is the original value restored.
      //
      // 日本語
      // 最後の利用者が解放したときだけ元の値を復元する。
      daemonB.release();
      expect(process.env['NODE_OPTIONS']).toBe(poison);
    } finally {
      write.mockRestore();
    }
  });

  it('release is idempotent and a later assignment wins over the restore', () => {
    resetInheritedLoaderEnvScrubForTesting();
    process.env['LD_PRELOAD'] = '/evil.so';
    const write = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      const handle = acquireInheritedLoaderEnvScrub(
        process.env,
        'qwen serve',
        'daemon',
      );
      expect(process.env['LD_PRELOAD']).toBeUndefined();
      // A legitimate re-assignment before release must survive the restore.
      //
      // 日本語
      // 解放前に正規の処理で値を再設定した場合、復元で上書きしてはならない。
      process.env['LD_PRELOAD'] = '/legit.so';
      handle.release();
      handle.release(); // idempotent（繰り返しても結果は変わらない。）
      expect(process.env['LD_PRELOAD']).toBe('/legit.so');
    } finally {
      write.mockRestore();
    }
  });

  // Regression: the embedding host can assign loader keys between two
  // acquires. The nested scrub deletes that assignment, and only the
  // snapshot taken at the nested acquire lets the final release bring it
  // back — without it the host's value is silently lost, corrupting the
  // shared env of the embedding process.
  //
  // 日本語
  // 回帰検証。ホストは二回の取得の間にローダーキーを設定できる。
  // 入れ子の除去処理はその値を削除するため、
  // 最後の解放時に値を戻すには、内側の取得時に保存したスナップショットが必要。
  // 保存しないとホストの値が知らされずに失われ、
  // ホストプロセスの共有環境が壊れる。
  it('restores a host assignment made between acquires (A -> assign -> B -> release)', () => {
    resetInheritedLoaderEnvScrubForTesting();
    const write = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      // Daemon A boots and scrubs the shared env.
      //
      // 日本語
      // デーモン A が起動して共有環境から変数を除去する。
      const daemonA = acquireInheritedLoaderEnvScrub(
        process.env,
        'qwen serve',
        'daemon',
      );
      expect(process.env['NODE_OPTIONS']).toBeUndefined();

      // The embedding host assigns a loader key while A holds the scrub.
      //
      // 日本語
      // A が除去の権利を保持している間に、組み込み先のホストがローダーキーを設定する。
      process.env['NODE_OPTIONS'] = '--max-old-space-size=4096';

      // Daemon B boots and its scrub removes the host assignment.
      //
      // 日本語
      // デーモン B が起動し、除去処理でホストが設定した値を取り除く。
      const daemonB = acquireInheritedLoaderEnvScrub(
        process.env,
        'qwen serve',
        'daemon',
      );
      expect(daemonB.removedKeys).toContain('NODE_OPTIONS');
      expect(process.env['NODE_OPTIONS']).toBeUndefined();

      // B closes first; A still holds the scrub, so nothing restores yet.
      //
      // 日本語
      // B が先に終了する。A がまだ除去の権利を保持しているため、この時点では何も復元しない。
      daemonB.release();
      expect(process.env['NODE_OPTIONS']).toBeUndefined();

      // The final release brings the host assignment back.
      //
      // 日本語
      // 最後の解放でホストが設定した値が戻る。
      daemonA.release();
      expect(process.env['NODE_OPTIONS']).toBe('--max-old-space-size=4096');
    } finally {
      write.mockRestore();
    }
  });

  // The snapshot must track the NEWEST value observed at any acquire
  // boundary: restoring the first acquire's stale value instead would
  // overwrite a host re-assignment the same way losing it would.
  //
  // 日本語
  // スナップショットには、取得時に観測したうち最も新しい値を保存する。
  // 最初の取得時の古い値を復元すると、ホストが再設定した値を上書きし、
  // その値を失うのと同じ結果になる。
  it('restores the newest host assignment, not the stale first-acquire snapshot', () => {
    resetInheritedLoaderEnvScrubForTesting();
    process.env['NODE_OPTIONS'] = '--stale';
    const write = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      const daemonA = acquireInheritedLoaderEnvScrub(
        process.env,
        'qwen serve',
        'daemon',
      );
      expect(process.env['NODE_OPTIONS']).toBeUndefined();

      process.env['NODE_OPTIONS'] = '--current';
      const daemonB = acquireInheritedLoaderEnvScrub(
        process.env,
        'qwen serve',
        'daemon',
      );
      expect(daemonB.removedKeys).toContain('NODE_OPTIONS');
      expect(process.env['NODE_OPTIONS']).toBeUndefined();

      daemonA.release();
      daemonB.release();
      expect(process.env['NODE_OPTIONS']).toBe('--current');
    } finally {
      write.mockRestore();
    }
  });

  // The release that drops the refcount back to zero clears the snapshot;
  // without that clear, the next cycle's final release would restore a key
  // the host removed between cycles, re-injecting a stale loader value into
  // the shared env.
  //
  // 日本語
  // 参照数をゼロに戻した解放処理で、スナップショットを消去する。
  // 消去しないと、次の周期の最後に
  // ホストが周期の間に削除したキーを復元し、
  // 古いローダーの値を共有環境に戻してしまう。
  it('does not restore a prior cycle snapshot for a key the host removed', () => {
    resetInheritedLoaderEnvScrubForTesting();
    process.env['NODE_OPTIONS'] = '--cycle-one';
    const write = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      const firstCycle = acquireInheritedLoaderEnvScrub(
        process.env,
        'qwen serve',
        'daemon',
      );
      firstCycle.release();
      expect(process.env['NODE_OPTIONS']).toBe('--cycle-one');

      // The host removes the key entirely between cycles.
      //
      // 日本語
      // 周期の間に、ホストがキーを完全に削除する。
      delete process.env['NODE_OPTIONS'];

      const secondCycle = acquireInheritedLoaderEnvScrub(
        process.env,
        'qwen serve',
        'daemon',
      );
      expect(secondCycle.removedKeys).not.toContain('NODE_OPTIONS');
      secondCycle.release();
      expect(process.env['NODE_OPTIONS']).toBeUndefined();
    } finally {
      write.mockRestore();
    }
  });

  // The test-only reset must drop a leaked cycle's snapshot along with the
  // refcount, or the next test's first release would re-inject the leaked
  // value into process.env.
  //
  // 日本語
  // テスト専用のリセットでは、未解放の周期のスナップショットも参照数と一緒に消す。
  // 残しておくと、次のテストの最初の解放で漏れた値が
  // process.env に戻る。
  it('reset drops a leaked snapshot before the next acquire', () => {
    resetInheritedLoaderEnvScrubForTesting();
    process.env['LD_PRELOAD'] = '/leaked.so';
    const write = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      // Simulate a holder that never releases before the reset runs.
      //
      // 日本語
      // リセットまで一度も解放しない利用者を再現する。
      acquireInheritedLoaderEnvScrub(process.env, 'qwen serve', 'daemon');
      resetInheritedLoaderEnvScrubForTesting();
      delete process.env['LD_PRELOAD'];

      const handle = acquireInheritedLoaderEnvScrub(
        process.env,
        'qwen serve',
        'daemon',
      );
      expect(handle.removedKeys).toEqual([]);
      handle.release();
      expect(process.env['LD_PRELOAD']).toBeUndefined();
    } finally {
      write.mockRestore();
    }
  });

  // A loader key present with an undefined value is scrubbed but has
  // nothing to restore; snapshotting it would let the final release write
  // `undefined` back into the env.
  //
  // 日本語
  // 値が undefined のローダーキーは除去するが、復元すべき値はない。
  // スナップショットに保存すると、最後の解放時に
  // `undefined` を環境へ書き戻してしまう。
  it('does not snapshot loader keys whose value is undefined', () => {
    resetInheritedLoaderEnvScrubForTesting();
    const env: NodeJS.ProcessEnv = {
      NODE_OPTIONS: undefined,
      PATH: '/usr/bin',
    };
    const write = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      const handle = acquireInheritedLoaderEnvScrub(
        env,
        'qwen serve',
        'daemon',
      );
      expect(handle.removedKeys).toEqual(['NODE_OPTIONS']);
      expect(env).not.toHaveProperty('NODE_OPTIONS');
      handle.release();
      expect(env).not.toHaveProperty('NODE_OPTIONS');
      expect(env['PATH']).toBe('/usr/bin');
    } finally {
      write.mockRestore();
    }
  });
});

describe('clearLoaderKeyRejectionReporterIfCurrent', () => {
  afterEach(() => {
    setLoaderKeyRejectionReporter(undefined);
    resetLoaderKeyRejectionReportingForTesting();
  });

  it('clears only when the given reporter is still the active one', () => {
    resetLoaderKeyRejectionReportingForTesting();
    const calls: string[] = [];
    const reporterA: LoaderKeyRejectionReporter = () => calls.push('A');
    const reporterB: LoaderKeyRejectionReporter = () => calls.push('B');

    const write = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      // Two co-resident daemons install their reporters in turn.
      //
      // 日本語
      // 同一プロセス内の二つのデーモンが順番に通知処理を登録する。
      setLoaderKeyRejectionReporter(reporterA);
      setLoaderKeyRejectionReporter(reporterB);

      // Daemon A's close must not drop daemon B's reporter.
      //
      // 日本語
      // デーモン A を閉じても、デーモン B の通知処理を取り除いてはいけない。
      clearLoaderKeyRejectionReporterIfCurrent(reporterA);
      reportRejectedLoaderKeys('/ws-b/.env', ['NODE_OPTIONS']);
      expect(calls).toEqual(['B']);

      // Daemon B's close clears it; further rejections fall back to stderr.
      //
      // 日本語
      // デーモン B を閉じると登録が消え、それ以降の拒否通知は標準エラー出力へ送る。
      clearLoaderKeyRejectionReporterIfCurrent(reporterB);
      resetLoaderKeyRejectionReportingForTesting();
      reportRejectedLoaderKeys('/ws-b/.env', ['LD_PRELOAD']);
      expect(calls).toEqual(['B']);
    } finally {
      write.mockRestore();
    }
  });
});
