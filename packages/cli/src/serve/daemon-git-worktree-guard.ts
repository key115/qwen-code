/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve`（デーモン）が ACP 子プロセスのツール実行を許可する前に呼ぶ
// 「組み込みツールガード（built-in tool guard）」の実装。主に run_shell_command / monitor の
// シェルコマンド文字列を静的に解析し、セッションの作業ディレクトリ（またはそのセッションが所有する
// git worktree）の外にあるリポジトリを書き換える git コマンド（`git -C <外> reset --hard` など）を
// 実行前に拒否する。解析できない・動的に決まる・未対応の構文は「安全側に倒して拒否（fail closed）」する。
// - エントリポイント: ファイル末尾の createDaemonToolGuard()。packages/cli/src/serve/run-qwen-serve.ts で
//   動的 import され、外部ツールガード（external-tool-guard-provider.ts の RequiredExternalToolGuard）を
//   後段にチェーンする形でハンドラを作る。
// - 内部の流れ: evaluateBuiltInGuard() → evaluateCommandWithCwd()（cd/pushd 等で移動する cwd を追跡しつつ
//   各サブコマンドを評価）→ git 呼び出しごとに移動先（-C / --git-dir / GIT_DIR 等）を解決し、
//   セッション境界内か判定する。
// - 関連: packages/acp-bridge/src/externalToolGuard.ts（定数・対象ツール名）、./ssh-workspace-store.js
//   （SSH ワークスペースの扱い）、テストは daemon-git-worktree-guard*.test.ts。

import { realpath, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'shell-quote';
import {
  getShellConfiguration,
  GitWorktreeService,
  hasByteValuedAnsiCEscape,
  isWithinRoot,
  realpathNearestExistingAsync,
  splitCommands,
} from '@qwen-code/qwen-code-core';
import type { ShellType } from '@qwen-code/qwen-code-core';
import {
  EXTERNAL_TOOL_GUARD_MAX_DENIAL_REASON_CHARS,
  SHELL_EXECUTING_TOOL_NAMES as SHELL_EXECUTING_TOOLS,
} from '@qwen-code/acp-bridge/externalToolGuard';
import type {
  ExternalToolGuardHandler,
  ExternalToolGuardPrepareRequest,
  ExternalToolGuardPrepareResult,
} from '@qwen-code/acp-bridge/bridgeOptions';
import { readSshWorkspace } from './ssh-workspace-store.js';

// Git subcommands allowed even when relocated outside the session working
// directory. Limited to subcommands verified to neither write files nor
// execute programs configured by the target repository on the managed
// (non-tty) output path. `diff`/`log`/`show`/`blame` are excluded: `--output`
// writes files and textconv drivers run commands from target-repository
// config. `grep` takes the same `--textconv` path; `status` and `ls-files`
// both run the target repository's core.fsmonitor (measured on git 2.47.3 —
// `ls-files` executes the hook even though it writes no index); and
// `describe --dirty`/`--broken` rewrite the target index whenever its stat
// cache is stale (a plain `describe` does not, but the flag is one token
// away), so none of them is read-only here.
//
// 日本語
// セッションの作業ディレクトリの外へ移動（relocate）して実行されても許可する git サブコマンド。
// 対象リポジトリ側の設定によるプログラム実行もファイル書き込みも、管理された（非 tty の）出力経路では
// 起こさないと検証済みのものに限定している。`diff`/`log`/`show`/`blame` は除外: `--output` がファイルを
// 書き、textconv ドライバーが対象リポジトリの設定からコマンドを実行するため。`grep` も同じ `--textconv`
// 経路を通る。`status` と `ls-files` はどちらも対象リポジトリの core.fsmonitor を実行する（git 2.47.3 で
// 計測 — `ls-files` はインデックスを書かないのにフックを実行する）。`describe --dirty`/`--broken` は
// stat キャッシュが古いと対象インデックスを書き換える（素の `describe` は書き換えないが、フラグ 1 つで
// 変わってしまう）。したがって、ここではいずれも読み取り専用とはみなさない。
const RELOCATED_READ_ONLY_GIT_SUBCOMMANDS = new Set(['cat-file', 'rev-parse']);

// Flags that break the invariant above wherever they appear: `--output`
// writes a file, and `--textconv`/`--filters` run the *target* repository's
// configured drivers (`git -C <outside> cat-file --textconv --path=f HEAD:f`
// executes its `diff.<driver>.textconv` command). A subcommand from the set
// above carrying one of these is treated as any other relocated command.
//
// 日本語
// どこに現れても上記の不変条件を壊すフラグ。`--output` はファイルを書き、`--textconv`/`--filters` は
// *対象* リポジトリに設定されたドライバーを実行する（`git -C <外> cat-file --textconv --path=f HEAD:f` は
// その `diff.<driver>.textconv` コマンドを実行する）。上の集合のサブコマンドでもこれらを伴う場合は、
// 他の移動済みコマンドと同じ扱い（読み取り専用とみなさない）になる。
const RELOCATED_READ_ONLY_DISQUALIFYING_FLAGS = new Set([
  '--filters',
  '--output',
  '--textconv',
]);

// Git global options whose next argv entry is consumed as a value.
// `--exec-path` and `--list-cmds` are deliberately absent: real git only
// accepts their `=<value>` form (a bare `--exec-path` prints and exits), so
// modelling them as value-taking would swallow the token that follows them.
// An unmodelled value-taking option is not merely ignored: its value is read
// as the subcommand, which ends option parsing and hides every relocation
// after it (`git --shallow-file <p> -C <outside> reset --hard`).
//
// 日本語
// 次の argv 要素を値として消費する git のグローバルオプション。`--exec-path` と `--list-cmds` は意図的に
// 含めていない: 本物の git はこれらを `=<値>` 形式でしか受け付けない（素の `--exec-path` は表示して終了する）
// ので、値を取るものとして扱うと後続のトークンを誤って飲み込んでしまう。値を取るオプションをモデル化し
// 忘れると単に無視されるだけでは済まない: その値がサブコマンドとして読まれてオプション解析が終わり、
// それ以降の移動指定がすべて見えなくなる（`git --shallow-file <p> -C <外> reset --hard`）。
const GIT_GLOBAL_OPTIONS_WITH_VALUES = new Set([
  '--attr-source',
  '--namespace',
  '--shallow-file',
  '--super-prefix',
]);

// `-c`/`--config-env` keys whose values git executes through a shell. A
// relocated mutation can be embedded in such a value with no relocation in
// the outer argv, so these mark a mutating invocation unresolved. Git config
// keys are case-insensitive, so these are matched against a lowercased key.
//
// 日本語
// git がシェル経由で値を実行する `-c`/`--config-env` のキー。移動を伴う書き換えをこうした値の中に
// 埋め込めば外側の argv には移動指定が現れないため、これらがあれば書き換え系の呼び出しを「未解決」扱い
// にする。git の設定キーは大文字小文字を区別しないので、小文字化したキーと照合する。
// 【補足】例: `git -c core.pager='git -C /outside reset --hard' log` のように、外側からは無害に見える
// 呼び出しに危険な処理を仕込めるため、これらのキー指定自体を危険信号として扱う。
const GIT_COMMAND_CONFIG_KEY_PATTERNS = [
  /^alias\./,
  /^core\.(askpass|editor|fsmonitor|pager|sshcommand)$/,
  /^credential\.helper$/,
  /^diff\..+\.(command|textconv)$/,
  /^difftool\./,
  /^filter\./,
  /^core\.hookspath$/,
  /^gpg\.(.+\.)?program$/,
  /^merge\..+\.driver$/,
  /^mergetool\./,
  /^pager\./,
  /^sequence\.editor$/,
  /^uploadpack\.packobjectshook$/,
  /^browser\..+\.cmd$/,
  /^core\.gitproxy$/,
  /^credential\..+\.helper$/,
  /^diff\.external$/,
  /^gc\.recentobjectshook$/,
  /^help\.browser$/,
  /^interactive\.difffilter$/,
  /^remote\..+\.(proxy|receivepack|uploadpack)$/,
  /^ssh\.variant$/,
  /^tar\..+\.command$/,
  /^trailer\..+\.command$/,
  /^man\..+\.cmd$/,
  /^sendemail\.(sendmailcmd|tocmd|cccmd)$/,
  /^web\.browser$/,
  // Pulls in a config file the guard cannot read: it can carry a
  // `core.worktree` redirect or any command-executing key, so it is
  // undecidable and fails closed.
  // ガードが読めない設定ファイルを取り込む: そこに `core.worktree` の付け替えやコマンド実行系キーが
  // 入っている可能性があり判定不能なので、安全側（fail closed）に倒す。
  /^include\.path$/,
  /^includeif\..+\.path$/,
  /^imap\.tunnel$/,
  /^instaweb\.httpd$/,
];

// Environment assignments that redirect git's repository selection (mirrors
// core shell.ts GIT_ENV_SHIFTS_REPO).
// git のリポジトリ選択を付け替える環境変数の代入（core の shell.ts にある GIT_ENV_SHIFTS_REPO と対応）。
const GIT_DIR_ENV_KEYS = new Set(['GIT_COMMON_DIR', 'GIT_DIR']);
const GIT_WORK_TREE_ENV_KEYS = new Set(['GIT_INDEX_FILE', 'GIT_WORK_TREE']);
// Keys that redirect where git writes or which config it reads without
// naming a repository the containment check can resolve. Measured on git
// 2.47.3: `GIT_OBJECT_DIRECTORY=<outside>/.git/objects git add` writes the
// blob there, and `GIT_CONFIG_GLOBAL=<outside>/cfg` makes git read that
// file — enough to point `core.hooksPath` outside.
//
// 日本語
// 包含チェックで解決できるリポジトリ名を示さないまま、git の書き込み先や読み込む設定を変えてしまうキー。
// git 2.47.3 で計測: `GIT_OBJECT_DIRECTORY=<外>/.git/objects git add` は blob をそこへ書き、
// `GIT_CONFIG_GLOBAL=<外>/cfg` はそのファイルを git に読ませる — `core.hooksPath` を外に向けるには十分。
const GIT_UNRESOLVABLE_ENV_KEYS = new Set([
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_ASKPASS',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_SYSTEM',
  'GIT_EDITOR',
  'GIT_DIFFTOOL_EXTCMD',
  'GIT_EXTERNAL_DIFF',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PAGER',
  'GIT_SEQUENCE_EDITOR',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
]);

// `GIT_CONFIG_KEY_<n>`/`GIT_CONFIG_VALUE_<n>` are the numbered half of git's
// environment config channel — equivalent to `-c <key>=<value>`.
// `GIT_CONFIG_KEY_<n>`/`GIT_CONFIG_VALUE_<n>` は git の環境変数経由の設定チャネルの番号付き側で、
// `-c <key>=<value>` と同等。
const GIT_NUMBERED_CONFIG_ENV_PATTERN = /^GIT_CONFIG_(KEY|VALUE)_\d+$/;

// 【補足】`bash -c '<payload>'` のようにペイロード文字列を再度シェルとして解釈するラッパー。
// ペイロードは再帰的に評価される（深さ上限は MAX_PAYLOAD_RECURSION_DEPTH）。
const SHELL_WRAPPER_PROGRAMS = new Set(['bash', 'dash', 'ksh', 'sh', 'zsh']);
const SHELL_WRAPPER_VALUE_FLAGS = new Set(['-o', '-O']);

// Windows shells whose own grammar parses whatever follows them — caret and
// `%…%`/`!…!` rewriting (cmd.exe), backticks, here-strings, `-EncodedCommand`
// (PowerShell) — none of which this guard's POSIX text model can read before
// execution. An invocation of one carries a payload the analysis cannot
// resolve, so it fails closed on every Windows lane — including Git Bash
// sessions, where cmd.exe and PowerShell remain reachable programs; nested
// spellings (`bash -c 'cmd /c …'`) reach the same rule through the payload
// recursion. On POSIX hosts cmd.exe and Windows PowerShell do not exist and
// `pwsh` is an ordinary interpreter the guard does not model — the same
// stance as python or node — so the rule stays off there.
//
// 日本語
// 後続部分を独自の文法で解釈する Windows シェル — キャレットや `%…%`/`!…!` の展開（cmd.exe）、
// バッククォート、here-string、`-EncodedCommand`（PowerShell）— は、このガードの POSIX テキストモデル
// では実行前に読めない。これらの呼び出しは解析で解決できないペイロードを持つので、すべての Windows
// レーンで fail closed する。Git Bash セッションも同様（cmd.exe や PowerShell は依然として起動可能な
// プログラムなので）。入れ子の書き方（`bash -c 'cmd /c …'`）もペイロード再帰で同じ規則に到達する。
// POSIX ホストでは cmd.exe と Windows PowerShell は存在せず、`pwsh` はガードがモデル化しない普通の
// インタープリタ（python や node と同じ立場）なので、この規則は無効になる。
const WINDOWS_SHELL_PROGRAMS = new Set(['cmd', 'powershell', 'pwsh']);

// PowerShell relocates the session through its own cmdlets; `cd`/`chdir`/
// `pushd`/`popd` are among their aliases and dispatch through the ordinary
// chdir arm. `-Path`/`-LiteralPath` name the operand explicitly.
// PowerShell は独自のコマンドレットでセッションの位置を移動する。`cd`/`chdir`/`pushd`/`popd` はそれらの
// エイリアスでもあり、通常の chdir 処理の分岐で扱われる。`-Path`/`-LiteralPath` はオペランドを明示指定する。
const POWERSHELL_LOCATION_PROGRAMS = new Set([
  'set-location',
  'sl',
  'push-location',
  'pop-location',
]);

// PowerShell mutates the process environment through spellings no POSIX
// assignment scan reads: `$env:NAME = value` / `${env:NAME} = value`
// (leadingEnvAssignmentKey requires a bare `NAME=`) and the static
// `[Environment]::SetEnvironmentVariable` API. A later git child inherits
// the mutation, so the whole command fails closed — but a READ
// (`echo $env:PATH`) carries no `=` and stays resolvable.
//
// 日本語
// PowerShell は POSIX の代入スキャンでは読めない書き方でプロセス環境を変更する:
// `$env:NAME = value` / `${env:NAME} = value`（leadingEnvAssignmentKey は素の `NAME=` を要求する）と、
// 静的 API `[Environment]::SetEnvironmentVariable`。後続の git 子プロセスはその変更を継承するので
// コマンド全体を fail closed にする。ただし読み取り（`echo $env:PATH`）は `=` を含まないので解決可能なまま。
const POWERSHELL_ENV_MUTATION_PATTERNS = [
  /^\$\{?env:[A-Za-z_][A-Za-z0-9_]*\}?\s*\+?=(?!=)/i,
  /^\[Environment\]::SetEnvironmentVariable\s*\(/i,
];

// `-c` bundled inside short flags (`bash -lc 'cmd'`) still consumes the next
// argv entry as the payload. `-o`/`-O` take values, so either one earlier in
// the bundle consumes the rest of it and `-c` is not present.
// 短いフラグにまとめられた `-c`（`bash -lc 'cmd'`）も、次の argv 要素をペイロードとして消費する。
// `-o`/`-O` は値を取るので、まとめの中でそれより前に現れると残りを値として消費し、`-c` は存在しないことになる。
// 【補足】この関数は「`-c` を含むか」だけを見る。`-o`/`-O` の影響は下の
// shellBundleValueFlagsBeforeCommand() と組み合わせて呼び出し側で考慮する。
function shellBundleRequestsCommand(flag: string): boolean {
  if (!flag.startsWith('-') || flag.startsWith('--')) return false;
  return flag.slice(1).includes('c');
}

/** How many argv entries the value-taking flags before `c` consume. （`c` より前にある値付きフラグが消費する argv 要素の数） */
function shellBundleValueFlagsBeforeCommand(flag: string): number {
  let consumed = 0;
  for (const character of flag.slice(1)) {
    if (character === 'c') return consumed;
    if (character === 'o' || character === 'O') consumed++;
  }
  return consumed;
}

// 【補足】以下は `env` コマンドのオプション分類。`env -C <dir> git ...` は作業ディレクトリを変えるので
// 移動（relocation）として扱い、値付きフラグは値を読み飛ばし、未知のフラグは fail closed にする。
const ENV_CHDIR_FLAGS = new Set(['-C', '--chdir']);
const ENV_VALUE_FLAGS = new Set(['-S', '--split-string', '-u', '--unset']);
const ENV_KNOWN_FLAG_ONLY = new Set([
  '-',
  '-0',
  '-i',
  '-v',
  '--null',
  '--ignore-environment',
  '--debug',
]);

// The subset of the flag-only options that start the child from an empty
// environment. `-` is GNU env's shorthand for `-i`. Bundled forms (`-iv`) are
// not exact members and already fail closed as unrecognized options.
// フラグのみのオプションのうち、子プロセスを空の環境から開始させるもの。`-` は GNU env における `-i`
// の省略形。まとめ書き（`-iv`）は完全一致しないので、未知オプションとしてすでに fail closed になる。
const ENV_CLEARS_ENVIRONMENT = new Set(['-', '-i', '--ignore-environment']);

// Union of core shell-utils/shell.ts value-taking sudo options.
// core の shell-utils/shell.ts にある、値を取る sudo オプションの和集合。
const SUDO_VALUE_FLAGS = new Set([
  '-C',
  '-D',
  '-T',
  '-g',
  '-h',
  '-p',
  '-r',
  '-t',
  '-u',
  '--chdir',
  '--close-from',
  '--command-timeout',
  '--group',
  '--host',
  '--prompt',
  '--role',
  '--type',
  '--user',
]);
const SUDO_CHDIR_FLAGS = new Set(['-D', '--chdir']);
// `sudo -R <rootfs>` runs the command under a different filesystem root, so
// no path the daemon resolves means what git will see.
// `sudo -R <rootfs>` は別のファイルシステムルートでコマンドを実行するため、デーモンが解決したパスは
// git から見たパスと一致しない。
const SUDO_CHROOT_FLAGS = new Set(['-R', '--chroot']);

const TIMEOUT_VALUE_FLAGS = new Set(['-k', '-s', '--kill-after', '--signal']);

// Programs that can point an existing in-boundary path at somewhere else.
// Running one earlier in the same command invalidates any containment the
// guard proves afterwards: `ln -s <outside> bait && git -C bait reset --hard`
// is checked while `bait` is still the original directory.
// 境界内の既存パスを別の場所へ向け直せるプログラム。同じコマンドの前段でこれらが実行されると、ガードが
// その後に証明した包含関係は無効になる: `ln -s <外> bait && git -C bait reset --hard` は、`bait` がまだ
// 元のディレクトリである時点（静的解析時）にチェックされてしまう。
const PATH_RELINKING_PROGRAMS = new Set(['cp', 'ln', 'mv']);

// The cmd.exe spellings of the same capability (`mklink` also covers
// junctions/hardlinks, which point a name at another volume entirely).
// 同じ能力を持つ cmd.exe 側の書き方（`mklink` はジャンクションやハードリンクも作れ、名前を別ボリュームへ
// 完全に向けることもできる）。
const WIN32_PATH_RELINKING_PROGRAMS = new Set([
  ...PATH_RELINKING_PROGRAMS,
  'copy',
  'mklink',
  'move',
  'robocopy',
  'xcopy',
]);

// Archive extractors do not name the paths they write: the archive decides.
// Everything under their extraction directory is therefore suspect, which is
// the directory itself rather than any operand.
// アーカイブ展開プログラムは書き込むパスを名指ししない（アーカイブの中身が決める）。そのため展開先
// ディレクトリ配下はすべて疑わしく、疑わしい対象は個々のオペランドではなくそのディレクトリ自体になる。
const PATH_EXTRACTING_PROGRAMS = new Set(['cpio', 'rsync', 'tar', 'unzip']);

// Programs whose own `-C` means something else entirely (`grep -C 5`,
// `tar -C dir`), so it must not read as a git relocation marker.
// 独自の `-C` がまったく別の意味を持つプログラム（`grep -C 5`、`tar -C dir`）。これを git の移動指定
// として読んではならない。
const PROGRAMS_WITH_OWN_C_FLAG = new Set([
  'cmake',
  'curl',
  'cpio',
  'diff',
  'grep',
  'install',
  'make',
  'patch',
  'rsync',
  'tar',
  'unzip',
]);

// Pinned to ToolNames.AGENT/WORKFLOW/CREATE_SUB_SESSION/SEND_MESSAGE in
// @qwen-code/qwen-code-core. The literals keep this module free of a core
// barrel import for this one set; daemon-git-worktree-guard.test.ts asserts
// the values match so a rename cannot silently desync this set.
// @qwen-code/qwen-code-core の ToolNames.AGENT/WORKFLOW/CREATE_SUB_SESSION/SEND_MESSAGE に固定。
// この 1 つの集合のために core のバレル import（barrel import）を持ち込まないようリテラルで書いており、
// daemon-git-worktree-guard.test.ts で値の一致を検証して、名前変更で黙ってずれないようにしている。
// 【補足】これらは入れ子・委譲されたエージェント実行を行うツールで、外部ガード v1 の契約では
// 観測できないため、外部プロバイダー接続時は createDaemonToolGuard() で一律拒否される。
const EXTERNAL_GUARD_UNSUPPORTED_TOOLS = new Set([
  'agent',
  'workflow',
  'create_sub_session',
  'send_message',
]);

// 【補足】以下は拒否時にモデル（とユーザー）へ返す理由文字列。文言は実行時の値なので変更しないこと
// （テストが一致を検証している）。PREFIX 付きのものは後ろに対象パスが連結される（denyTarget() 参照）。
const DYNAMIC_RELOCATION_DENIAL =
  'Daemon shell guard denied a mutating Git command with a dynamic repository location.';
const UNPARSEABLE_COMMAND_DENIAL =
  'Daemon shell guard denied a shell command that could not be parsed before execution.';
const CMD_REWRITE_SYNTAX_DENIAL =
  'Daemon shell guard denied a shell command containing cmd.exe rewrite syntax it cannot evaluate before execution.';
const WINDOWS_UNMODELLED_SYNTAX_DENIAL =
  'Daemon shell guard denied a shell command containing Windows shell syntax it cannot evaluate before execution.';
const UNRESOLVED_TARGET_DENIAL_PREFIX =
  'Daemon shell guard denied a mutating Git command with an unresolvable repository location: ';
const OUTSIDE_TARGET_DENIAL_PREFIX =
  'Daemon shell guard denied a mutating Git command outside the session working directory: ';
const UNDECIDABLE_PAYLOAD_DENIAL =
  'Daemon shell guard denied a shell command whose payload could not be resolved before execution.';
const UNRECOGNIZED_PROGRAM_DENIAL =
  'Daemon shell guard denied a shell command that may run a relocated Git command through an unrecognized program.';
const SHADOW_REMOVAL_DENIAL =
  'Daemon shell guard denied a shell command that removes a tracked shell definition in a way it cannot model.';
const PROMPTLESS_PROVIDER_DENIAL =
  'Managed external tool guard cannot consult an external provider without an active prompt binding.';

// 【補足】`bash -c` / `eval` 等のペイロードを再帰評価する深さの上限。超えたら判定不能として拒否する。
const MAX_PAYLOAD_RECURSION_DEPTH = 3;

// 【補足】デーモンが信頼できる情報として付与する effectiveCwd（そのツール呼び出しの実効作業ディレクトリ）
// を加えたリクエスト型。`extends` は Java のインターフェース継承と同様。createDaemonToolGuard() で
// 型を絞り込み（キャスト）、文字列でなければ例外にする。
interface TrustedDaemonToolGuardRequest
  extends ExternalToolGuardPrepareRequest {
  readonly effectiveCwd: string;
}

const UNVERIFIABLE_SCOPE_DENIAL_PREFIX =
  'Daemon shell guard could not establish the execution directory of this call: ';
// The refusal names the boundary it enforced: a caller that retries elsewhere,
// or hands the command to a fresh session, only moves the same denial. It
// speaks about the directory, not the caller: a session whose own effective
// directory moved outside the tracked one is refused the same way.
// 拒否理由には適用した境界を明示する: 別の場所で再試行したり、新しいセッションにコマンドを渡したりしても
// 同じ拒否が移動するだけだからだ。文言は呼び出し元ではなくディレクトリについて述べる: 自身の実効
// ディレクトリが追跡対象の外に移ったセッションも同じように拒否される。
const UNVERIFIABLE_SCOPE_DENIAL_HINT =
  ' (a command runs only inside the session working directory or a worktree that session owns)';

// 【補足】シェルコマンドをトークン化した 1 語。text はクォート除去後の文字列、dynamic は
// 変数展開・コマンド置換など実行時まで値が確定しない要素を含むかどうか（true なら静的に解決不能）。
interface GuardToken {
  readonly text: string;
  readonly dynamic: boolean;
  // Operand of a redirection (`> out`, `<<< payload`). It is scanned for
  // relocation markers — a here-string carries a whole command — but it is
  // never argv, so payload joins (`eval …`, `env -S …`) must skip it.
  // リダイレクトのオペランド（`> out`、`<<< payload`）。移動指定の有無はスキャンする（here-string は
  // コマンド全体を運べるため）が、argv にはならないので、ペイロード結合（`eval …`、`env -S …`）では飛ばす。
  readonly redirect?: boolean;
  // A bare digit before a redirection: a file descriptor or an argv word,
  // indistinguishable here.
  // リダイレクト直前の裸の数字: ファイルディスクリプタか argv の語か、ここでは区別できない。
  readonly ambiguousFd?: boolean;
}

// 【補足】環境変数（GIT_DIR / GIT_WORK_TREE 等）や env -C・sudo -D などで指定された git の移動先。
// kind はユニオン型（列挙値の文字列リテラル型）で、Java の enum に近い役割を持つ。
interface GitEnvRelocation {
  readonly target: string;
  readonly kind: 'cwd' | 'git-dir' | 'work-tree';
}

// 【補足】コマンド先頭の前置き部分（`VAR=x`、`env ...`、`sudo ...`、`timeout ...` 等のラッパー）を
// 読み進めながら蓄積する状態。relocations は見つかった移動先、unresolved は静的に解決できない要素が
// あったかどうか（true なら書き換え系の git は拒否される）。
interface PrefixState {
  readonly relocations: GitEnvRelocation[];
  unresolved: boolean;
  // `env -i` / `--ignore-environment` wipe the inherited environment, so a
  // later shell child receives none of the parent's `export -f` functions.
  // `env -i` / `--ignore-environment` は継承環境を消すので、後続のシェル子プロセスは親の
  // `export -f` 関数を一切受け取らない。
  clearsEnvironment?: boolean;
  // Environment names removed by `env -u` / `--unset`. A bash `export -f foo`
  // travels as a `BASH_FUNC_foo%%` entry, so unsetting it strips the function
  // from the child even though the environment is otherwise intact.
  // `env -u` / `--unset` で削除される環境変数名。bash の `export -f foo` は `BASH_FUNC_foo%%` という
  // エントリで渡るため、それを unset すると環境の他の部分は残っていても子からその関数が消える。
  unsetEnvKeys?: Set<string>;
}

// Bash exports a function `foo` as a `BASH_FUNC_foo%%` (4.3+) or
// `BASH_FUNC_foo()` (older) environment entry; an `env -u` of that entry drops
// the function from the child even though `-u` names an ordinary key.
// bash は関数 `foo` を `BASH_FUNC_foo%%`（4.3 以降）または `BASH_FUNC_foo()`（旧版）という環境変数
// エントリとしてエクスポートする。`-u` が普通のキー名を指していても、そのエントリを `env -u` すれば
// 子プロセスから関数が消える。
function envUnsetRemovesFunction(name: string, state: PrefixState): boolean {
  const keys = state.unsetEnvKeys;
  return (
    keys !== undefined &&
    (keys.has(`BASH_FUNC_${name}%%`) || keys.has(`BASH_FUNC_${name}()`))
  );
}

// 【補足】拒否結果の型。`allowed: false` はリテラル型で、許可結果 `{ allowed: true }` と区別できる
// 判別可能ユニオン（discriminated union）の一部として使われる。
type GuardDenial = { allowed: false; reason: string };

// 【補足】拒否理由に埋め込むパスから制御文字を除き、理由全体が
// EXTERNAL_TOOL_GUARD_MAX_DENIAL_REASON_CHARS（500 文字）に収まるよう末尾を「…」で切り詰める。
function sanitizeDenialPath(
  value: string,
  prefix: string,
  suffix = '',
): string {
  // Mirror containsUnsafeExternalToolGuardControlCharacter: control
  // characters would convert a clean denial into an invalid guard result.
  // containsUnsafeExternalToolGuardControlCharacter と同じ基準。制御文字が残ると、正常な拒否が
  // 不正なガード結果になってしまう（検証側で弾かれる。ログ偽装や表示崩れの防止が目的と思われる【推測】）。
  const stripped = [...value]
    .filter((character) => {
      const code = character.charCodeAt(0);
      return (
        code >= 0x20 &&
        !(code >= 0x7f && code <= 0x9f) &&
        code !== 0x2028 &&
        code !== 0x2029
      );
    })
    .join('');
  const budget =
    EXTERNAL_TOOL_GUARD_MAX_DENIAL_REASON_CHARS - prefix.length - suffix.length;
  if (stripped.length <= budget) return stripped;
  return `${stripped.slice(0, Math.max(1, budget - 1))}…`;
}

function denyDynamicRelocation(): GuardDenial {
  return { allowed: false, reason: DYNAMIC_RELOCATION_DENIAL };
}

function denyTarget(prefix: string, target: string, suffix = ''): GuardDenial {
  return {
    allowed: false,
    reason: `${prefix}${sanitizeDenialPath(target, prefix, suffix)}${suffix}`,
  };
}

// `{a,b}` is expanded by the shell after this parse, so `git {-C,<outside>}
// reset --hard` reaches git as a relocation the token scan never saw.
// `{a,b}` はこの解析の後にシェルが展開するので、`git {-C,<外>} reset --hard` はトークン走査では
// 見えなかった移動指定として git に届く。
const BRACE_EXPANSION_PATTERN = /\{[^{}]*,[^{}]*\}/;

// 【補足】パスとして使われるトークンが静的に確定しないか判定する。未指定・変数展開・バッククォート・
// チルダ展開（`~`）・ブレース展開を含む場合は true（=動的で信用できない）。
function isDynamicPathValue(token: GuardToken | undefined): boolean {
  return (
    token === undefined ||
    token.dynamic ||
    token.text.includes('`') ||
    token.text.startsWith('~') ||
    BRACE_EXPANSION_PATTERN.test(token.text)
  );
}

// `+=` appends to whatever the variable already holds, so the resulting value
// cannot be resolved from this token alone; it is reported like any other
// assignment and `recordEnvAssignment` marks it unresolved.
// `+=` は変数の既存値に追記するので、結果の値はこのトークンだけからは解決できない。他の代入と同様に
// キーを返し、`recordEnvAssignment` が未解決として扱う。
function leadingEnvAssignmentKey(token: string): string | null {
  const match = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/.exec(token);
  return match ? match[1]! : null;
}

function isAppendAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*\+=/.test(token);
}

// 【補足】`/usr/bin/git` や `C:\Git\git.EXE` のようなトークンから、比較用の小文字・拡張子なしの
// プログラム名（`git`）を取り出す。
function executableBaseName(token: GuardToken): string {
  const base = token.text.split(/[\\/]/).pop() ?? token.text;
  return base.toLowerCase().replace(/\.exe$/i, '');
}

// `(` opens a subshell; `<(`/`>(` open a process substitution. All three are
// closed by a `)` that arrives on its own, so all three must raise the depth
// or that `)` pops a scope that was never opened.
// `(` はサブシェルを、`<(`/`>(` はプロセス置換を開く。3 つとも単独で現れる `)` で閉じられるので、
// すべて深さを増やさなければ、その `)` が開かれていないスコープを閉じてしまう。
const SUBSHELL_OPENING_OPERATORS: ReadonlySet<string> = new Set([
  '(',
  '<(',
  '>(',
]);

const REDIRECT_OPERATORS = new Set([
  '<',
  '>',
  '>>',
  '<<',
  '<<<',
  '<>',
  '>&',
  '<&',
  '>|',
  '&>',
  '&>>',
]);

// 【補足】パイプやサブシェル境界で区切られた 1 つの単純コマンド（トークン列）と、そのサブシェル深さ。
interface GuardRun {
  readonly tokens: GuardToken[];
  // `( … )` nesting level. A subshell's `cd` does not outlive its parentheses.
  // `( … )` の入れ子の深さ。サブシェル内の `cd` は括弧の外まで持続しない。
  readonly depth: number;
}

// 【補足】splitCommands() で切り出した 1 セグメントをトークン化した結果。
interface TokenizedSegment {
  readonly runs: GuardRun[];
  // `splitCommands` cuts on `&&`/`;` without regard for parentheses, so the
  // paren nesting has to be carried from one segment to the next.
  // `splitCommands` は括弧を考慮せず `&&`/`;` で切るので、括弧の深さを次のセグメントへ引き継ぐ必要がある。
  readonly endDepth: number;
}

// On Windows a backslash is a path separator, not a shell escape, when the
// session executes through cmd.exe or PowerShell — the shell
// getShellConfiguration() selects from the environment — so
// `git -C C:\repo\sub` must reach the analysis with its separators intact.
// POSIX tokenisation would consume each unquoted `\x` as an escape for `x`,
// mangling the path into a relative word. Escape the backslash itself and
// let the following character keep its ordinary role — whitespace still
// separates words and operators still delimit, exactly as cmd.exe splits the
// executed argv. Escaping the following character along with the backslash
// would glue the next word into the path (`C:\repo\ status` as one token),
// letting a `-C`/`--git-dir`/`-c` placed after a trailing separator hide
// inside the first relocation's value. Inside double quotes every backslash
// is doubled instead: the POSIX tokenizer keeps backslashes literal there
// except before another backslash or a quote — exactly the two characters
// that are NOT escapes for cmd.exe and PowerShell — and a `"` closes the
// region unconditionally on those lanes. Consuming `\"` as a POSIX escape
// pair leaves the region open for the splitter and hides every separator
// after it; single-quoted bodies already keep backslashes literal under
// POSIX rules, so they are left alone. A `$'…'` body starts with `$`,
// marking its token dynamic either way. Git Bash sessions execute
// through bash, whose backslash escapes the POSIX tokeniser already models,
// so the rewrite stays off there — applying it would split words the
// executed argv keeps glued.
//
// 日本語
// Windows でセッションが cmd.exe や PowerShell（getShellConfiguration() が環境から選ぶシェル）で
// 実行される場合、バックスラッシュはシェルのエスケープではなくパス区切りなので、`git -C C:\repo\sub` は
// 区切りを保ったまま解析に届く必要がある。POSIX のトークン化ではクォートされていない `\x` を `x` の
// エスケープとして消費し、パスが相対的な語に化けてしまう。そこでバックスラッシュ自体をエスケープし、
// 後続文字は通常の役割のままにする — 空白は語を区切り、演算子は区切りとして働く（cmd.exe が実行時 argv を
// 分割するのと同じ）。後続文字までバックスラッシュと一緒にエスケープすると次の語がパスにくっつき
// （`C:\repo\ status` が 1 トークンになる）、末尾区切りの後に置いた `-C`/`--git-dir`/`-c` が最初の
// 移動指定の値の中に隠れてしまう。ダブルクォート内では代わりにすべてのバックスラッシュを二重にする:
// POSIX トークナイザーはそこでのバックスラッシュを、別のバックスラッシュかクォートの前以外ではリテラル
// として扱う — その 2 文字こそが cmd.exe と PowerShell ではエスケープでない文字であり、またこれらの
// レーンでは `"` は無条件に領域を閉じる。`\"` を POSIX のエスケープ対として消費すると、分割処理から見て
// 領域が開いたままになり、それ以降の区切りがすべて隠れる。シングルクォートの中身は POSIX 規則でも
// バックスラッシュをリテラルに保つのでそのままにする。`$'…'` の中身は `$` で始まるので、いずれにせよ
// そのトークンは動的扱いになる。Git Bash セッションは bash で実行され、そのバックスラッシュエスケープは
// POSIX トークナイザーがすでにモデル化しているので、この書き換えは無効にする — 適用すると、実行時 argv
// ではつながっている語を分割してしまう。
const WINDOWS_CMD_BOUNDARY_CHARS = new Set([
  ' ',
  '\t',
  ';',
  '|',
  '&',
  '<',
  '>',
  '(',
  ')',
]);

// 【補足】上記の書き換えを行う関数。platform / shell は既定値付き引数で、テスト
// （daemon-git-worktree-guard.win32-lane.test.ts）から Windows レーンを擬似的に指定するために使われる。
// 処理: クォート状態を追跡しながら 1 文字ずつ走査し、
//   1) シングルクォート内はそのまま、2) ダブルクォート内の `\` は `\\` に、
//   3) クォート外の `\` は、次が区切り文字なら `"\\"`（クォートで閉じて区切りを保つ）、それ以外は `\\` にする。
export function preserveWindowsPathSeparators(
  segment: string,
  platform: string = process.platform,
  shell: ShellType = getShellConfiguration().shell,
): string {
  if (platform !== 'win32' || shell === 'bash') return segment;
  let single = false;
  let double = false;
  let out = '';
  for (let index = 0; index < segment.length; index++) {
    const character = segment[index]!;
    if (single) {
      if (character === "'") single = false;
      out += character;
      continue;
    }
    if (double) {
      if (character === '"') {
        double = false;
      } else if (character === '\\') {
        out += '\\\\';
        continue;
      }
      out += character;
      continue;
    }
    if (character === "'") {
      single = true;
      out += character;
      continue;
    }
    if (character === '"') {
      double = true;
      out += character;
      continue;
    }
    if (character === '\\') {
      const next = segment[index + 1];
      out +=
        next !== undefined && WINDOWS_CMD_BOUNDARY_CHARS.has(next)
          ? '"\\\\"'
          : '\\\\';
      continue;
    }
    out += character;
  }
  return out;
}

// cmd.exe rewrites the command line before executing it: outside double
// quotes a caret escapes the next character (`^-C` executes as `-C`, and
// `^"` becomes a literal quote that desyncs any quote tracking), and
// `%…%`/`!…!` pairs expand variables at execution time — the pair forms
// inside double quotes too. The POSIX tokeniser reads all three as literal
// text, so the executed argv can carry a relocation the analysis never saw
// (`git ^-C <outside> reset --hard` analyses as cwd-local but executes
// relocated). Any command containing such syntax is denied rather than
// guessed at. A caret inside double quotes is literal in cmd.exe as
// it is for the tokeniser, and a lone `%` or `!` names no expansion, so
// those stay resolvable. PowerShell keeps carets literal and does not
// expand `%…%`/`!…!`; bash sessions execute through a shell the POSIX
// tokeniser already models — both are exempt.
//
// 日本語
// cmd.exe は実行前にコマンドラインを書き換える: ダブルクォートの外ではキャレットが次の文字をエスケープし
// （`^-C` は `-C` として実行され、`^"` はリテラルのクォートになってクォート追跡をずらす）、`%…%`/`!…!`
// の組は実行時に変数を展開する — この組はダブルクォートの中でも働く。POSIX トークナイザーは 3 つとも
// リテラル文字列として読むため、解析で見えなかった移動指定を実行時 argv が持ちうる
// （`git ^-C <外> reset --hard` は解析上は cwd ローカルだが実行時は移動する）。こうした構文を含む
// コマンドは推測せずに拒否する。ダブルクォート内のキャレットは cmd.exe でもトークナイザーでもリテラルで、
// 単独の `%` や `!` は展開を意味しないので、それらは解決可能なまま。PowerShell はキャレットをリテラルの
// まま扱い `%…%`/`!…!` も展開しない。bash セッションは POSIX トークナイザーがモデル化済みのシェルで
// 実行される — どちらも対象外。
export function containsCmdRewriteSyntax(
  segment: string,
  platform: string = process.platform,
  shell: ShellType = getShellConfiguration().shell,
): boolean {
  if (platform !== 'win32' || shell !== 'cmd') return false;
  let doubleQuoted = false;
  let percents = 0;
  let bangs = 0;
  for (const character of segment) {
    if (character === '"') {
      doubleQuoted = !doubleQuoted;
      continue;
    }
    if (character === '^' && !doubleQuoted) return true;
    if (character === '%') percents++;
    else if (character === '!') bangs++;
  }
  return percents >= 2 || bangs >= 2;
}

// Syntax whose meaning in the executing Windows shell diverges from the
// POSIX text model every analysis stage reads, so the command is denied
// rather than parsed through a model known to misread it. The scan tracks
// only the quote states the model and the lane agree on.
//
// Both lanes: a lone `&` (cmd.exe runs the next command in the SAME shell
// where the model subshells it; PowerShell reads it as the call operator,
// which desyncs the segment split) and `( … )` (cmd.exe grouping persists
// `cd` changes the model scopes away; PowerShell subexpressions — including
// `$( … )` and `@( … )` — are not the model's command substitution).
//
// cmd.exe only: `#` is an ordinary argv character the model truncates as a
// comment; `;` separates arguments, never commands, but the model splits
// commands on it; single quotes are not quotes, so the model would strip
// them and resolve a different filesystem name than the executed argv
// carries; and a line that both begins and ends with a double quote is
// re-stripped by `cmd /d /s /c` before execution whenever an inner quote
// remains. PowerShell only: `--%` hands the rest of the line to the native
// command verbatim with `%VAR%` expansion, and `''` inside a single-quoted
// body spells one literal quote where the model joins the two parts.
// `&&`, `||`, `|` and paired `%`/`!`/caret forms stay out: the lanes the
// model reads them on agree with it (the cmd.exe rewrite gate owns the
// paired forms, and PowerShell pipelines are scoped where segments are).
//
// 日本語
// 実行する Windows シェルでの意味が、全解析段階が読む POSIX テキストモデルと食い違う構文。誤読すると
// 分かっているモデルで解析するより、コマンドを拒否する。走査はモデルとレーンの両方で意見が一致する
// クォート状態だけを追跡する。
//
// 両レーン共通: 単独の `&`（cmd.exe は次のコマンドを「同じ」シェルで実行するが、モデルはサブシェル扱い
// する。PowerShell は呼び出し演算子として読み、セグメント分割がずれる）と `( … )`（cmd.exe のグループ化は
// モデルがスコープ外とみなす `cd` の変更を持続させる。PowerShell の部分式 — `$( … )` や `@( … )` を含む —
// はモデルのコマンド置換とは別物）。
//
// cmd.exe のみ: `#` は普通の argv 文字だがモデルはコメントとして切り捨てる。`;` は引数を区切るだけで
// コマンドは区切らないが、モデルはそこでコマンドを分割する。シングルクォートはクォートではないので、
// モデルがそれを除去すると実行時 argv とは別のファイル名を解決してしまう。行頭と行末がともにダブル
// クォートで、内側にもクォートが残る行は、実行前に `cmd /d /s /c` が再度クォートを剥がす。
// PowerShell のみ: `--%` は行の残りを `%VAR%` 展開付きでそのままネイティブコマンドへ渡し、シングル
// クォート内の `''` はリテラルのクォート 1 つを表す（モデルは 2 つの部分を連結してしまう）。
// `&&`、`||`、`|` と、組になった `%`/`!`/キャレット形式は対象外: それらを読むレーンではモデルと一致する
// （組形式は cmd.exe 書き換えゲート containsCmdRewriteSyntax() が担当し、PowerShell のパイプラインは
// セグメントと同じ単位でスコープされる）。
export function containsUnmodelledWindowsSyntax(
  command: string,
  platform: string = process.platform,
  shell: ShellType = getShellConfiguration().shell,
): boolean {
  if (platform !== 'win32' || shell === 'bash') return false;
  const trimmed = command.trim();
  if (
    shell === 'cmd' &&
    trimmed.length > 1 &&
    trimmed.startsWith('"') &&
    trimmed.endsWith('"') &&
    trimmed.slice(1, -1).includes('"')
  ) {
    return true;
  }
  let single = false;
  let double = false;
  for (let index = 0; index < command.length; index++) {
    const character = command[index]!;
    if (single) {
      if (character === "'") {
        if (shell === 'powershell' && command[index + 1] === "'") return true;
        single = false;
      }
      continue;
    }
    if (double) {
      if (character === '"') double = false;
      continue;
    }
    if (character === "'") {
      if (shell === 'cmd') return true;
      single = true;
      continue;
    }
    if (character === '"') {
      double = true;
      continue;
    }
    if (character === '(' || character === ')') return true;
    if (character === '&') {
      if (command[index + 1] === '&') {
        index++;
        continue;
      }
      // `2>&1` / `>&2` / `&>file` — a `&` adjacent to a redirection operator
      // is file-descriptor plumbing, not a command separator, with the same
      // meaning in cmd.exe, PowerShell and bash. The same exceptions
      // readTopLevelSeparators and core splitCommands already make.
      // `2>&1` / `>&2` / `&>file` — リダイレクト演算子に隣接する `&` はファイルディスクリプタの配管であり
      // コマンド区切りではない（cmd.exe・PowerShell・bash で同じ意味）。readTopLevelSeparators と
      // core の splitCommands がすでに設けているのと同じ例外。
      if (command[index + 1] === '>') {
        index += command[index + 2] === '>' ? 2 : 1;
        continue;
      }
      const previous = command[index - 1];
      if (previous === '>' || previous === '<') continue;
      return true;
    }
    if (shell === 'cmd' && (character === '#' || character === ';')) {
      return true;
    }
    if (shell === 'powershell' && command.startsWith('--%', index)) {
      return true;
    }
    if (
      shell === 'powershell' &&
      POWERSHELL_ENV_MUTATION_PATTERNS.some((pattern) =>
        pattern.test(command.slice(index)),
      )
    ) {
      return true;
    }
  }
  return false;
}

// 【補足】1 セグメント（splitCommands() で `&&`/`;` 等により切り出された部分）を shell-quote の parse()
// でトークン化し、パイプ・サブシェル・演算子ごとに GuardRun へ分ける。解析不能なら null を返し、
// 呼び出し側は UNPARSEABLE_COMMAND_DENIAL で拒否する。
// parse() の第 2 引数は変数展開関数で、`$KEY` をそのまま残す（=実際の値に展開しない）ことで、
// 後段が「動的な値（$ を含む）」として検出できるようにしている。
function tokenizeSegment(
  segment: string,
  startDepth: number,
): TokenizedSegment | null {
  // 【補足】`ReturnType<typeof parse>` は parse 関数の戻り値型を取り出す TypeScript の型演算。
  let parsed: ReturnType<typeof parse>;
  try {
    // The caller already normalized the whole command text once; re-running
    // the Windows pre-pass per segment is what let the stages disagree.
    // 呼び出し側でコマンド全体を一度だけ正規化済み。セグメントごとに Windows 用の前処理を
    // 再実行していたことが、段階間で解釈が食い違う原因だった。
    parsed = parse(segment, (key) => `$${key}`);
  } catch {
    return null;
  }
  // ANSI-C byte and Unicode escapes can parse to different path bytes than
  // bash executes. The parsed tokens cannot establish the actual target,
  // so these segments fail closed.
  // ANSI-C のバイト・Unicode エスケープ（`$'\x2d'` 等）は、bash が実行するのとは異なるパスのバイト列に
  // 解析されうる。解析済みトークンでは実際の対象を確定できないので、こうしたセグメントは fail closed。
  if (hasByteValuedAnsiCEscape(segment)) return null;
  let depth = startDepth;
  const runs: GuardRun[] = [{ tokens: [], depth }];
  let redirectOperand = false;
  for (let index = 0; index < parsed.length; index++) {
    const token = parsed[index];
    if (typeof token === 'string') {
      const isRedirectOperand = redirectOperand;
      redirectOperand = false;
      // A `$(...)` substitution arrives as a string ending in `$` followed
      // by an `(` operator. Consume the whole body as one opaque dynamic
      // token so the assignment/flag it belongs to keeps its place instead
      // of being severed into a separate run.
      // `$(...)` のコマンド置換は、`$` で終わる文字列の後に `(` 演算子が続く形で届く。本体全体を
      // 1 つの不透明な動的トークンとして消費し、それが属する代入やフラグが別の run に切り離されず
      // 元の位置に残るようにする。
      if (token.endsWith('$')) {
        const next = parsed[index + 1];
        if (
          next !== null &&
          typeof next === 'object' &&
          'op' in next &&
          next.op === '('
        ) {
          let depth = 0;
          index++;
          for (; index < parsed.length; index++) {
            const inner = parsed[index];
            if (inner !== null && typeof inner === 'object' && 'op' in inner) {
              if (inner.op === '(') depth++;
              else if (inner.op === ')') {
                depth--;
                if (depth === 0) break;
              }
            }
          }
          runs.at(-1)!.tokens.push({
            text: token,
            dynamic: true,
            ...(isRedirectOperand ? { redirect: true } : {}),
          });
          continue;
        }
      }
      runs.at(-1)!.tokens.push({
        text: token,
        dynamic: token.includes('$') || token.includes('`'),
        ...(isRedirectOperand ? { redirect: true } : {}),
      });
      continue;
    }
    if (token === null || typeof token !== 'object') return null;
    if ('comment' in token) break;
    if (!('op' in token)) return null;
    const op = token.op;
    if (op === 'glob') {
      // Glob expansion is resolved by the shell at runtime; the daemon
      // cannot evaluate it statically.
      // グロブ展開は実行時にシェルが解決するもので、デーモンは静的に評価できない。
      const pattern =
        'pattern' in token && typeof token.pattern === 'string'
          ? token.pattern
          : '';
      runs.at(-1)!.tokens.push({ text: pattern, dynamic: true });
      continue;
    }
    if (SUBSHELL_OPENING_OPERATORS.has(op)) {
      depth++;
      runs.push({ tokens: [], depth });
      continue;
    }
    if (op === ')') {
      depth = Math.max(0, depth - 1);
      runs.push({ tokens: [], depth });
      continue;
    }
    if (REDIRECT_OPERATORS.has(op)) {
      // The operand stays in the run — a here-string (`sh <<< 'git -C … reset
      // --hard'`) carries an executable payload — but it is flagged so no
      // payload join mistakes it for argv. An `N>` file descriptor prefix is
      // part of the redirection too, never a word of the command.
      // オペランドは run に残す — here-string（`sh <<< 'git -C … reset --hard'`）は実行可能なペイロードを
      // 運ぶため — が、ペイロード結合で argv と誤認しないよう印を付ける。`N>` のファイルディスクリプタ
      // 接頭辞もリダイレクトの一部であり、コマンドの語ではない。
      const tokens = runs.at(-1)!.tokens;
      const previous = tokens.at(-1);
      if (previous && !previous.redirect && /^\d+$/.test(previous.text)) {
        // `2>file` makes it a file descriptor, `git -C 2 > file` makes it a
        // real argv word, and the token stream cannot tell them apart — so
        // it is marked ambiguous and the analysis fails closed.
        // `2>file` ならファイルディスクリプタ、`git -C 2 > file` なら本物の argv の語で、トークン列からは
        // 区別できない — そこで曖昧（ambiguous）と印を付け、解析は fail closed にする。
        tokens[tokens.length - 1] = { ...previous, ambiguousFd: true };
      }
      redirectOperand = true;
      continue;
    }
    runs.push({ tokens: [], depth });
  }
  return { runs: runs.filter((run) => run.tokens.length > 0), endDepth: depth };
}

/**
 * Substitute `$NAME`/`${NAME}` from assignments made earlier in this same
 * command. `X=git; Y='-C <outside> reset --hard'; $X $Y` is a relocation the
 * literal token scan cannot see, but the values are right there.
 *
 * 日本語
 * 同じコマンド内で先に行われた代入から `$NAME`/`${NAME}` を置換する。
 * `X=git; Y='-C <外> reset --hard'; $X $Y` はリテラルのトークン走査では見えない移動指定だが、
 * 値はコマンド内にそのまま書かれている。
 * 【補足】未知の変数や値自体が動的な変数を含む場合は置換しきれないので dynamic: true のまま返す。
 */
function expandShellLocals(
  token: GuardToken,
  shellLocals: ReadonlyMap<string, GuardToken>,
): GuardToken {
  if (!token.dynamic || shellLocals.size === 0) return token;
  let resolved = true;
  const text = token.text.replace(
    /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g,
    (match, name: string) => {
      const local = shellLocals.get(name);
      if (local === undefined || local.dynamic) {
        resolved = false;
        return match;
      }
      return local.text.slice(local.text.indexOf('=') + 1);
    },
  );
  if (text === token.text) return token;
  return { text, dynamic: !resolved };
}

// Rebuilding a payload from tokens loses the quoting that made a value one
// argv word, so a path with a space would re-parse as several words and the
// `-C` value would silently shrink. Re-quote anything that would split.
// トークンからペイロードを組み立て直すと、値を 1 つの argv 語にしていたクォートが失われるため、
// 空白を含むパスが複数語に再解析され、`-C` の値が黙って短くなってしまう。分割されうるものは再クォートする。
function quoteForRejoin(text: string): string {
  if (text.length === 0) return "''";
  if (!/[\s"'`$\\|&;<>()*?[\]{}!#~]/.test(text)) return text;
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

// `eval` concatenates its arguments and re-parses the result as shell text,
// so its payload must be joined verbatim.
// `eval` は引数を連結した結果をシェルテキストとして再解析するので、そのペイロードはそのまま連結する。
function joinTokenTexts(tokens: GuardToken[]): string {
  return tokens
    .filter((token) => !token.redirect)
    .map((token) => token.text)
    .join(' ');
}

// Rebuilding a command line out of separate argv words is the opposite case:
// a value that was one word only because it was quoted has to stay one word,
// or a path with a space re-parses as several and a `-C` value silently
// shrinks.
// 別々の argv 語からコマンドラインを再構築するのは逆のケース: クォートされていたから 1 語だった値は
// 1 語のままでなければならず、そうしないと空白を含むパスが複数語に再解析され `-C` の値が黙って縮む。
function joinArgvTexts(tokens: GuardToken[]): string {
  return tokens
    .filter((token) => !token.redirect)
    .map((token) => quoteForRejoin(token.text))
    .join(' ');
}

// 【補足】トークン列に git の移動指定らしきもの（`-C`、`--git-dir`/`--work-tree`、GIT_DIR 等の代入、
// git バイナリを選ぶ PATH/GIT_EXEC_PATH）が含まれるかを大まかに判定する。未知のラッパー越しの
// 実行を拒否するための「最後の砦（backstop）」として使う。
function hasGitRelocationMarker(tokens: GuardToken[]): boolean {
  return tokens.some((token) => {
    if (token.text === '-C' || token.text.startsWith('-C')) return true;
    if (/^--(?:git-dir|work-tree)(?:=|$)/.test(token.text)) return true;
    const key = leadingEnvAssignmentKey(token.text);
    return (
      key !== null &&
      (GIT_DIR_ENV_KEYS.has(key) ||
        GIT_WORK_TREE_ENV_KEYS.has(key) ||
        // `PATH=`/`GIT_EXEC_PATH=` choose which git binary runs — a relocation
        // the direct path already denies, so the wrapper backstop must too.
        // `PATH=`/`GIT_EXEC_PATH=` はどの git バイナリを実行するかを決める — 直接経路ですでに拒否している
        // 移動なので、ラッパー側の最後の砦でも拒否しなければならない。
        GIT_PROGRAM_ENV_KEYS.has(key))
    );
  });
}

// A static token scan cannot prove what an unrecognized program executes.
// When the run still references git and carries a relocation marker —
// possibly inside a quoted payload such as `su -c 'git -C ...'` — fail
// closed instead of letting the program word short-circuit the analysis.
// Case-insensitive because `executableBaseName` lowercases too, so on a
// case-insensitive filesystem `nice GIT …` runs the same binary.
//
// 日本語
// 静的なトークン走査では、未知のプログラムが何を実行するか証明できない。その run がまだ git に言及し、
// 移動指定を持つ場合 — `su -c 'git -C ...'` のようにクォートされたペイロード内にある可能性も含め —
// プログラム名で解析を打ち切らずに fail closed にする。`executableBaseName` も小文字化するので
// 大文字小文字を区別しない（大文字小文字を区別しないファイルシステムでは `nice GIT …` も同じバイナリを実行する）。
const GIT_WORD_PATTERN = /\bgit\b/i;
// A `cd`/`pushd` inside such a payload relocates the git that follows it just
// as effectively as a `-C` flag (`su -c 'cd <outside> && git reset --hard'`).
// そうしたペイロード内の `cd`/`pushd` は、`-C` フラグと同じくらい確実に後続の git を移動させる
// （`su -c 'cd <外> && git reset --hard'`）。
// 【補足】`_WITHOUT_C` 版は `-C` を独自の意味で使うプログラム（PROGRAMS_WITH_OWN_C_FLAG）用。
const TEXT_RELOCATION_MARKER_WITHOUT_C_PATTERN =
  /(^|\s)(--git-dir=?|--work-tree=?|-execdir)|(^|[\s;&|(){}])(cd|chdir|pushd)([\s;&|]|$)|(^|[\s;&|(){}])(GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_INDEX_FILE|GIT_EXEC_PATH|PATH)\+?=/;
const TEXT_RELOCATION_MARKER_PATTERN =
  /(^|\s)(-C|--git-dir=?|--work-tree=?|-execdir)|(^|[\s;&|(){}])(cd|chdir|pushd)([\s;&|]|$)|(^|[\s;&|(){}])(GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_INDEX_FILE|GIT_EXEC_PATH|PATH)\+?=/;

// Assignments that decide WHICH git binary the run executes. The guard
// classifies the program word `git` and then reasons about paths; if the
// binary itself is chosen by the command, that reasoning proves nothing.
// その run がどの git バイナリを実行するかを決める代入。ガードはプログラム名 `git` を分類してから
// パスについて推論するが、バイナリ自体がコマンドで選ばれるなら、その推論は何も証明しない。
// 【補足】GIT_PROGRAM_ENV_KEYS は上の hasGitRelocationMarker() より後で宣言されているが、関数本体は
// 呼び出し時に評価されるので問題ない（const の TDZ は関数実行時点で解消済み）。
const GIT_PROGRAM_ENV_KEYS = new Set(['GIT_EXEC_PATH', 'PATH']);

// 【補足】`NAME=value` 形式のトークン 1 つを PrefixState に反映する。
// - git バイナリ選択系・解決不能系・番号付き設定系のキー → unresolved に
// - GIT_DIR/GIT_WORK_TREE 系で値が静的なら relocations に移動先として追加、動的なら unresolved に
// - それ以外のキーは無関係として無視
function recordEnvAssignment(token: GuardToken, state: PrefixState): void {
  const rawKey = leadingEnvAssignmentKey(token.text);
  if (rawKey === null) return;
  // Environment variable names are case-insensitive to cmd.exe and
  // PowerShell — `git_dir` and `GIT_DIR` are one variable, and git reads
  // the uppercase spelling — so fold before matching. POSIX lanes keep
  // case: there `git_dir` names no variable git reads.
  // cmd.exe と PowerShell では環境変数名は大文字小文字を区別しない — `git_dir` と `GIT_DIR` は同じ変数で、
  // git は大文字表記を読む — ので照合前に大文字へ揃える。POSIX レーンでは区別を保つ: そこでの `git_dir`
  // は git が読む変数ではない。
  const key =
    process.platform === 'win32' && getShellConfiguration().shell !== 'bash'
      ? rawKey.toUpperCase()
      : rawKey;
  if (
    GIT_PROGRAM_ENV_KEYS.has(key) ||
    GIT_UNRESOLVABLE_ENV_KEYS.has(key) ||
    GIT_NUMBERED_CONFIG_ENV_PATTERN.test(key)
  ) {
    state.unresolved = true;
    return;
  }
  if (!GIT_DIR_ENV_KEYS.has(key) && !GIT_WORK_TREE_ENV_KEYS.has(key)) return;
  const value = token.text.slice(token.text.indexOf('=') + 1);
  if (
    token.dynamic ||
    isAppendAssignment(token.text) ||
    isDynamicPathValue({ text: value, dynamic: false })
  ) {
    state.unresolved = true;
    return;
  }
  state.relocations.push({
    target: value,
    // GIT_COMMON_DIR and GIT_INDEX_FILE cannot be mapped onto a repository
    // root the way `--git-dir` targets are; checking the concrete path they
    // name is the conservative approximation.
    // GIT_COMMON_DIR と GIT_INDEX_FILE は `--git-dir` の対象のようにリポジトリのルートへ対応付けられない。
    // それらが指す具体的なパスを検査するのが保守的な近似となる。
    kind: GIT_WORK_TREE_ENV_KEYS.has(key) ? 'work-tree' : 'git-dir',
  });
}

// 【補足】`--chdir=dir` や `-Cdir` のようにフラグに値がくっついた形式から値部分を取り出す。
// くっついていなければ undefined（値は次の argv 要素にある）。
function attachedChdirValue(
  flag: string,
  set: ReadonlySet<string>,
): string | undefined {
  for (const candidate of set) {
    if (candidate.startsWith('--') && flag.startsWith(`${candidate}=`)) {
      return flag.slice(candidate.length + 1);
    }
    if (
      candidate.length === 2 &&
      flag.startsWith(candidate) &&
      flag.length > candidate.length
    ) {
      return flag.slice(candidate.length);
    }
  }
  return undefined;
}

function recordChdirValue(
  value: GuardToken | undefined,
  state: PrefixState,
): void {
  if (isDynamicPathValue(value)) {
    state.unresolved = true;
    return;
  }
  state.relocations.push({ target: value!.text, kind: 'cwd' });
}

// 【補足】ラッパープログラム（env / sudo / timeout 等）の読み取り結果。next は次に評価する
// トークン位置（=ラップされたコマンドの開始位置）、payload は `env -S '...'` のように文字列として
// 渡されたコマンド（再帰評価の対象）、undecidable は判定不能だったことを示す。
interface WrapperScan {
  next: number;
  payload?: string;
  undecidable?: boolean;
}

// 【補足】`env [オプション] [NAME=VALUE...] コマンド...` を読み進める。-C/--chdir は移動先として、
// -u は unsetEnvKeys として、-i 系は clearsEnvironment として記録し、-S はペイロードとして返す。
function consumeEnvWrapper(
  run: GuardToken[],
  start: number,
  state: PrefixState,
): WrapperScan {
  let index = start + 1;
  while (index < run.length) {
    const token = run[index]!;
    if (token.dynamic) {
      state.unresolved = true;
      index++;
      continue;
    }
    if (token.text === '--') {
      index++;
      break;
    }
    if (ENV_KNOWN_FLAG_ONLY.has(token.text)) {
      if (ENV_CLEARS_ENVIRONMENT.has(token.text)) {
        state.clearsEnvironment = true;
      }
      index++;
      continue;
    }
    if (ENV_CHDIR_FLAGS.has(token.text)) {
      recordChdirValue(run[index + 1], state);
      index += 2;
      continue;
    }
    const attached = attachedChdirValue(token.text, ENV_CHDIR_FLAGS);
    if (attached !== undefined) {
      recordChdirValue({ text: attached, dynamic: false }, state);
      index++;
      continue;
    }
    if (token.text === '-S' || token.text === '--split-string') {
      const payloadToken = run[index + 1];
      if (payloadToken === undefined) return { next: run.length };
      // Mirrors the `-c` payload rule: a payload the daemon cannot read is
      // undecidable, not absent.
      // `-c` ペイロードの規則と同じ: デーモンが読めないペイロードは「無い」のではなく「判定不能」。
      if (payloadToken.dynamic) return { next: run.length, undecidable: true };
      const rest = joinArgvTexts(run.slice(index + 2));
      return {
        next: run.length,
        payload: rest ? `${payloadToken.text} ${rest}` : payloadToken.text,
      };
    }
    // `env -S'cmd'` / `env -iS'cmd'`: the payload is fused into the flag
    // token after the `S`, exactly as `sh -c'cmd'` fuses its own.
    // `env -S'cmd'` / `env -iS'cmd'`: `sh -c'cmd'` と同様に、ペイロードが `S` の後ろでフラグトークンに
    // くっついている。
    if (/^-[A-Za-z]*S/.test(token.text) && !token.text.startsWith('--')) {
      const fused = token.text.slice(token.text.indexOf('S') + 1);
      if (fused.length > 0) {
        const rest = joinArgvTexts(run.slice(index + 1));
        return {
          next: run.length,
          payload: rest ? `${fused} ${rest}` : fused,
        };
      }
      // `env -iS 'cmd'`: the bundle ends at `S`, so the payload is the next
      // argv entry — the same rule `sh -lc 'cmd'` follows.
      // `env -iS 'cmd'`: まとめ書きが `S` で終わるので、ペイロードは次の argv 要素 — `sh -lc 'cmd'` と同じ規則。
      const payloadToken = run[index + 1];
      if (payloadToken === undefined) return { next: run.length };
      if (payloadToken.dynamic) return { next: run.length, undecidable: true };
      const rest = joinArgvTexts(run.slice(index + 2));
      return {
        next: run.length,
        payload: rest ? `${payloadToken.text} ${rest}` : payloadToken.text,
      };
    }
    if (ENV_VALUE_FLAGS.has(token.text)) {
      // Only `-u`/`--unset` reach here (`-S`/`--split-string` returned above);
      // remember the removed key so a stripped `BASH_FUNC_*` is honoured.
      // ここに来るのは `-u`/`--unset` だけ（`-S`/`--split-string` は上で return 済み）。削除されたキーを
      // 覚えておき、`BASH_FUNC_*` が取り除かれた場合を正しく扱えるようにする。
      // 【補足】`??=` は「左辺が null/undefined のときだけ代入」する Null 合体代入演算子。
      const removed = run[index + 1];
      if (removed !== undefined && !removed.dynamic) {
        (state.unsetEnvKeys ??= new Set()).add(removed.text);
      }
      index += 2;
      continue;
    }
    // `env -uNAME` / `--unset=NAME` carry their value in the same token, so
    // they consume nothing further and must not look unrecognized.
    // `env -uNAME` / `--unset=NAME` は同じトークン内に値を持つので、それ以上は消費せず、未知オプション
    // と見なしてもいけない。
    if (
      /^-u./.test(token.text) ||
      token.text.startsWith('--unset=') ||
      token.text.startsWith('--split-string=')
    ) {
      if (token.text.startsWith('--split-string=')) {
        const fused = token.text.slice('--split-string='.length);
        const rest = joinArgvTexts(run.slice(index + 1));
        return { next: run.length, payload: rest ? `${fused} ${rest}` : fused };
      }
      const removedName = token.text.startsWith('--unset=')
        ? token.text.slice('--unset='.length)
        : token.text.slice(2);
      (state.unsetEnvKeys ??= new Set()).add(removedName);
      index++;
      continue;
    }
    if (leadingEnvAssignmentKey(token.text) !== null) {
      recordEnvAssignment(token, state);
      index++;
      continue;
    }
    if (token.text.startsWith('-')) {
      // Unrecognized env option before the program: fail closed rather than
      // guess whether it consumes the next token.
      // プログラムより前にある未知の env オプション: 次のトークンを消費するかどうか推測せず fail closed にする。
      state.unresolved = true;
      index++;
      continue;
    }
    break;
  }
  return { next: index };
}

// 【補足】`sudo [オプション] [NAME=VALUE...] コマンド...` を読み進める。-D/--chdir は移動先、
// -R/--chroot はルート変更なので unresolved、値付きフラグは値ごと読み飛ばす。
function consumeSudoWrapper(
  run: GuardToken[],
  start: number,
  state: PrefixState,
): WrapperScan {
  let index = start + 1;
  while (index < run.length) {
    const token = run[index]!;
    if (token.dynamic) {
      state.unresolved = true;
      index++;
      continue;
    }
    if (leadingEnvAssignmentKey(token.text) !== null) {
      recordEnvAssignment(token, state);
      index++;
      continue;
    }
    if (!token.text.startsWith('-')) break;
    if (SUDO_CHDIR_FLAGS.has(token.text)) {
      recordChdirValue(run[index + 1], state);
      index += 2;
      continue;
    }
    if (
      SUDO_CHROOT_FLAGS.has(token.text) ||
      token.text.startsWith('--chroot=') ||
      /^-R./.test(token.text)
    ) {
      state.unresolved = true;
      index += SUDO_CHROOT_FLAGS.has(token.text) ? 2 : 1;
      continue;
    }
    const attached = attachedChdirValue(token.text, SUDO_CHDIR_FLAGS);
    if (attached !== undefined) {
      recordChdirValue({ text: attached, dynamic: false }, state);
      index++;
      continue;
    }
    if (SUDO_VALUE_FLAGS.has(token.text)) {
      index += 2;
      continue;
    }
    index++;
  }
  return { next: index };
}

// 【補足】`timeout [オプション] DURATION コマンド...` のオプションと時間指定を読み飛ばし、
// ラップされたコマンドの開始位置を返す。
function consumeTimeoutWrapper(run: GuardToken[], start: number): number {
  let index = start + 1;
  while (index < run.length) {
    const token = run[index]!;
    if (!token.text.startsWith('-')) break;
    if (TIMEOUT_VALUE_FLAGS.has(token.text) && !token.text.includes('=')) {
      index += 2;
      continue;
    }
    index++;
  }
  // The duration operand.
  // 時間指定のオペランド。
  if (index < run.length) index++;
  return index;
}

// 【補足】`sh -c` 系ラッパーの解析結果。kind で分岐する判別可能ユニオン:
// none=ペイロード無し（スクリプトファイル実行や対話シェル）、static=静的に読めるペイロード、
// dynamic=ペイロードが実行時まで確定しない（判定不能）。
type ShellWrapperScan =
  | { kind: 'none' }
  | { kind: 'static'; payload: string }
  | { kind: 'dynamic' };

// The next real argv entry: a redirection between the flag and its payload
// (`sh -c > /dev/null 'cmd'`) is not the payload.
// 次の本物の argv 要素。フラグとペイロードの間にあるリダイレクト（`sh -c > /dev/null 'cmd'`）は
// ペイロードではない。
function nextArgvIndex(run: GuardToken[], from: number): number {
  let index = from;
  while (
    index < run.length &&
    (run[index]!.redirect || run[index]!.ambiguousFd)
  ) {
    index++;
  }
  return index;
}

// 【補足】`bash`/`sh` 等の argv を読み、`-c` で渡されたペイロード文字列を取り出す。
// 取り出したペイロードは呼び出し側で再帰的に evaluateCommandWithCwd() に渡される。
function consumeShellWrapper(
  run: GuardToken[],
  start: number,
): ShellWrapperScan {
  let index = start + 1;
  while (index < run.length) {
    const token = run[index]!;
    if (token.text === '-c') {
      const payloadToken = run[nextArgvIndex(run, index + 1)];
      if (payloadToken === undefined) {
        // `sh -c` with no payload executes nothing.
        // ペイロードの無い `sh -c` は何も実行しない。
        return { kind: 'static', payload: '' };
      }
      if (payloadToken.dynamic) return { kind: 'dynamic' };
      return { kind: 'static', payload: payloadToken.text };
    }
    if (token.dynamic) {
      // `bash -c$CMD`, `bash $A "$P"`: any unreadable word in a shell's argv
      // can be the `-c` that carries the command, so the wrapper as a whole
      // is undecidable rather than absent.
      // `bash -c$CMD`、`bash $A "$P"`: シェルの argv 中の読めない語はどれもコマンドを運ぶ `-c` で
      // ありうるので、ラッパー全体を「無い」ではなく「判定不能」とする。
      return { kind: 'dynamic' };
    }
    if (shellBundleRequestsCommand(token.text)) {
      const remainder = token.text.slice(token.text.indexOf('c') + 1);
      // A remainder of nothing but letters is more short options (`-cx`,
      // `-co`), which POSIX shells parse as flags and then take the payload
      // from a later argv entry — `-o`/`-O` among them consumes one first.
      // Anything else is a payload fused into the token (`bash -c'cmd'`); a
      // pure-letter remainder cannot hide a relocation either way.
      // 残りが英字だけなら、それはさらに短いオプション（`-cx`、`-co`）で、POSIX シェルはそれをフラグとして
      // 解析し、ペイロードは後の argv 要素から取る — その中に `-o`/`-O` があれば先に 1 つ消費する。
      // それ以外は、トークンにくっついたペイロード（`bash -c'cmd'`）。英字だけの残りは、どちらの解釈でも
      // 移動指定を隠せない。
      if (remainder.length > 0 && !/^[A-Za-z]+$/.test(remainder)) {
        return { kind: 'static', payload: remainder };
      }
      let payloadIndex = nextArgvIndex(run, index + 1);
      // `-o`/`-O` on either side of the `c` each consume one argv entry
      // before the command string.
      // `c` の前後どちらにある `-o`/`-O` も、それぞれコマンド文字列の前に argv 要素を 1 つ消費する。
      let toSkip =
        shellBundleValueFlagsBeforeCommand(token.text) +
        (remainder.match(/[oO]/g)?.length ?? 0);
      while (toSkip-- > 0) {
        payloadIndex = nextArgvIndex(run, payloadIndex + 1);
      }
      const payloadToken = run[payloadIndex];
      if (payloadToken === undefined) {
        return { kind: 'static', payload: '' };
      }
      if (payloadToken.dynamic) return { kind: 'dynamic' };
      return { kind: 'static', payload: payloadToken.text };
    }
    if (token.text.startsWith('+')) {
      index++;
      continue;
    }
    if (!token.text.startsWith('-')) return { kind: 'none' };
    if (token.text === '--') return { kind: 'none' };
    index += SHELL_WRAPPER_VALUE_FLAGS.has(token.text) ? 2 : 1;
  }
  return { kind: 'none' };
}

// 【補足】1 つの run（単純コマンド）を分類した結果。analyzeRun() が返し、
// evaluateCommandWithCwd() が kind ごとに処理を分ける（Java なら sealed interface + record 群に相当）。
// - git: git の呼び出し（tokens は git 以降の引数、state は前置き部分で集めた移動先等）
// - payload: `bash -c` / `eval` / `env -S` 等で再帰評価すべき文字列を持つ
// - cd: cd/pushd/popd による作業ディレクトリ移動
// - dynamic-program: プログラム名が動的（`$X ...`）
// - export / all-export / all-export-off: export や `set -a` / `set +a` による環境変数の持続
// - undecidable: 判定不能（拒否）
// - other: 上記以外のプログラム（assignmentsOnly は `X=1` のみの代入文かどうか）
type RunAnalysis =
  | { kind: 'git'; tokens: GuardToken[]; state: PrefixState }
  | {
      kind: 'payload';
      payload: string;
      state: PrefixState;
      propagatesCwd: boolean;
      // Only bash imports functions marked with `export -f`; dash/sh/zsh/ksh
      // resolve the external program instead.
      // `export -f` で印を付けた関数を取り込むのは bash だけ。dash/sh/zsh/ksh は代わりに外部プログラムを解決する。
      importsExportedFunctions?: boolean;
    }
  | {
      kind: 'cd';
      variant: 'cd' | 'popd' | 'pushd';
      target?: GuardToken;
      physical?: boolean;
    }
  | { kind: 'dynamic-program'; rest: GuardToken[]; state: PrefixState }
  | { kind: 'export'; state: PrefixState; operands: GuardToken[] }
  | { kind: 'all-export'; state: PrefixState }
  | { kind: 'all-export-off'; state: PrefixState }
  | { kind: 'undecidable' }
  | { kind: 'other'; state: PrefixState; assignmentsOnly: boolean };

// Shell keywords that can lead a split segment without changing what
// executes: `if true; then git ...` arrives as a `then git ...` segment
// because the split happens on `;`/`&&`. Skipping them keeps the real
// program under analysis; bare terminators (`fi`, `done`, ...) leave an
// empty run that classifies as safe.
// 実行内容を変えずに分割セグメントの先頭に来うるシェルのキーワード。分割が `;`/`&&` で行われるため、
// `if true; then git ...` は `then git ...` というセグメントとして届く。これらを読み飛ばすことで本当の
// プログラムが解析対象に残る。単独の終端語（`fi`、`done` など）は空の run となり、安全と分類される。
const LEADING_SHELL_KEYWORDS = new Set([
  '{',
  '}',
  '!',
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'for',
  'do',
  'done',
  'while',
  'until',
  'in',
  'case',
  'esac',
  'time',
  'coproc',
]);

// Builtins that declare variables. `export`/`declare -x`/`typeset -x` put the
// assignment in the environment of every later command in this shell, so a
// GIT_* relocation declared here outlives its own run. `readonly`/`local` are
// treated the same way: over-approximating an assignment as exported can only
// deny, never allow.
// 変数を宣言する組み込みコマンド。`export`/`declare -x`/`typeset -x` は代入をこのシェルで後続する
// すべてのコマンドの環境に入れるので、ここで宣言された GIT_* の移動指定は自身の run より長く生き残る。
// `readonly`/`local` も同じ扱い: 代入をエクスポート済みと過大評価しても拒否側に倒れるだけで、
// 誤って許可することはない。
const EXPORT_BUILTINS = new Set([
  'declare',
  'export',
  'local',
  'readonly',
  'typeset',
]);

// `cd`/`pushd` options that precede the directory operand. Consuming one as
// the target would resolve containment against `<cwd>/-P` instead of the
// directory the shell actually enters.
// ディレクトリのオペランドより前に置かれる `cd`/`pushd` のオプション。これを移動先として消費すると、
// シェルが実際に入るディレクトリではなく `<cwd>/-P` に対して包含判定してしまう。
const CHDIR_OPTION_PATTERN = /^-[LPe@qs]+$/;

// cmd.exe accepts CD/CHDIR/PUSHD with no delimiter before the operand —
// `cd..`, `cd\dir`, `cd/d X` — and PowerShell resolves the same
// delimiter-less `cd..`/`cd\` spellings. The POSIX word split reads those
// as one foreign program word (`cd..`), or splits them on the backslash and
// reports the operand as the program word (`cd\dir` → `dir`), so the move
// the shell really makes is never tracked. Split the operand back off at
// the program-word position before the dispatch looks at it.
// cmd.exe は CD/CHDIR/PUSHD をオペランドとの区切り無しでも受け付け — `cd..`、`cd\dir`、`cd/d X` —
// PowerShell も区切り無しの `cd..`/`cd\` を同様に解決する。POSIX の語分割はこれらを 1 つの未知の
// プログラム名（`cd..`）として読むか、バックスラッシュで分割してオペランドをプログラム名として報告する
// （`cd\dir` → `dir`）ため、シェルが実際に行う移動が追跡されない。分岐処理が見る前に、プログラム名の
// 位置でオペランドを切り離しておく。
const FUSED_CHDIR_PATTERN = /^(cd|chdir|pushd|popd)([./\\].*)$/i;

// 【補足】プログラム名の位置にある `cd..` などを `cd` と `..` の 2 トークンに分ける。配列は破壊せず
// コピー（slice）してから splice で置き換える。該当しなければ元の run をそのまま返す。
function splitFusedWindowsChdirs(run: GuardToken[]): GuardToken[] {
  for (let index = 0; index < run.length; index++) {
    const token = run[index]!;
    if (token.redirect || token.ambiguousFd) continue;
    if (leadingEnvAssignmentKey(token.text) !== null) continue;
    if (LEADING_SHELL_KEYWORDS.has(token.text)) continue;
    const match = token.dynamic ? null : FUSED_CHDIR_PATTERN.exec(token.text);
    if (match === null) return run;
    const replacement = run.slice();
    replacement.splice(
      index,
      1,
      { text: match[1]!, dynamic: false },
      { text: match[2]!, dynamic: false },
    );
    return replacement;
  }
  return run;
}

// 【補足】cd/pushd/popd の引数列から移動先ディレクトリのトークンを探す。オプションは読み飛ばし、
// 移動先を静的に決められない形（`cd -` 等）なら undefined を返す。
function findChdirTarget(
  run: GuardToken[],
  start: number,
  variant: 'cd' | 'popd' | 'pushd',
  windows = false,
): GuardToken | undefined {
  let index = start;
  while (index < run.length) {
    const token = run[index]!;
    if (token.text === '--') return run[index + 1];
    // cmd.exe `cd /D <dir>` also switches the drive; `/D` is an option, not
    // the directory.
    // cmd.exe の `cd /D <dir>` はドライブも切り替える。`/D` はオプションでありディレクトリではない。
    if (windows && /^\/[dD]$/.test(token.text)) {
      index++;
      continue;
    }
    if (variant === 'cd' && CHDIR_OPTION_PATTERN.test(token.text)) {
      index++;
      continue;
    }
    // `cd -` (previous directory), `pushd +N`/`-N` (stack rotation) and any
    // unrecognized option land somewhere unresolvable: report no target so
    // the caller drops the tracked cwd.
    // `cd -`（直前のディレクトリ）、`pushd +N`/`-N`（スタック回転）や未知のオプションは解決不能な場所に
    // 着地する: 対象無しを返し、呼び出し側が追跡中の cwd を破棄するようにする。
    if (/^[-+]/.test(token.text)) return undefined;
    return token;
  }
  return undefined;
}

// `set -a` / `set -o allexport` puts every later assignment in the
// environment, so plain `GIT_DIR=…` runs stop being shell-local.
// `set -a` / `set -o allexport` は以降のすべての代入を環境変数にするので、素の `GIT_DIR=…` もシェル
// ローカルでなくなる（後続の git 子プロセスに継承される）。
function requestsAllExport(run: GuardToken[], start: number): boolean {
  for (let index = start; index < run.length; index++) {
    const token = run[index]!;
    const text = token.text;
    // `set -o $OPT` can request allexport without naming it.
    // `set -o $OPT` は名前を出さずに allexport を要求できる。
    if (token.dynamic) return true;
    if (text === '-o' || text === '--') {
      if (run[index + 1]?.text === 'allexport') return true;
      continue;
    }
    if (text === 'allexport' || text === '--allexport') return true;
    if (/^-[a-zA-Z]*a/.test(text)) return true;
  }
  return false;
}

// `set +a` / `set +o allexport` turn it back off.
// `set +a` / `set +o allexport` はそれを再び無効にする。
function disablesAllExport(run: GuardToken[], start: number): boolean {
  for (let index = start; index < run.length; index++) {
    const text = run[index]!.text;
    if (text === '+o' && run[index + 1]?.text === 'allexport') return true;
    if (/^\+[a-zA-Z]*a/.test(text)) return true;
  }
  return false;
}

/**
 * `alias name='body'` and `name() { body; }` both defer a command: the body
 * runs where the *later* bare word appears, not where it was written.
 *
 * 日本語
 * `alias name='body'` と `name() { body; }` はどちらもコマンドを遅延させる: 本体は書かれた場所ではなく、
 * *後で* その裸の語が現れた場所で実行される。
 * 【補足】このコメントは直下の readProgramWord() ではなく、エイリアス・関数定義の追跡
 * （readAliasDefinitions() / readDefinition() と evaluateCommandWithCwd() 内の定義表）全般の説明として
 * 置かれているように見える【推測】。
 */
/**
 * The word that actually names the program, i.e. the first token that is not
 * a leading assignment or a shell keyword. `X=1 g` runs `g`.
 *
 * 日本語
 * 実際にプログラムを指す語。すなわち先頭の代入やシェルキーワードではない最初のトークン。`X=1 g` は `g` を実行する。
 */
function readProgramWord(run: GuardToken[]): string | undefined {
  for (const token of run) {
    if (token.redirect || token.ambiguousFd) continue;
    if (leadingEnvAssignmentKey(token.text) !== null) continue;
    if (LEADING_SHELL_KEYWORDS.has(token.text)) continue;
    return token.text;
  }
  return undefined;
}

// The tokens from the program word onward — past leading keywords,
// assignments and redirect/fd operands — so a definition or a call is
// recognised even behind `if …; then`, `X=1`, or `2>/dev/null`.
// プログラム名以降のトークン — 先頭のキーワード、代入、リダイレクト/fd オペランドを越えた位置から —
// を返す。これにより `if …; then`、`X=1`、`2>/dev/null` の後ろにある定義や呼び出しも認識できる。
function runFromProgramWord(run: GuardToken[]): GuardToken[] {
  let index = 0;
  while (index < run.length) {
    const token = run[index]!;
    if (
      token.redirect ||
      token.ambiguousFd ||
      leadingEnvAssignmentKey(token.text) !== null ||
      LEADING_SHELL_KEYWORDS.has(token.text)
    ) {
      index++;
      continue;
    }
    break;
  }
  return run.slice(index);
}

/** `f()` / `f ()` — the header of a function definition, if this is one. （関数定義の見出し部分ならその関数名を返す） */
function readFunctionName(run: GuardToken[]): string | undefined {
  const body = runFromProgramWord(run);
  if (body.length === 0) return undefined;
  const first = body[0]!.text;
  if (first.endsWith('()') && first.length > 2) return first.slice(0, -2);
  if (body[1]?.text === '()') return first;
  return undefined;
}

// R6-5: a single `alias a=1 b=2` statement defines every pair, not just the
// first. Returns all of them.
// R6-5: 1 つの `alias a=1 b=2` 文は最初の組だけでなくすべての組を定義する。それらをすべて返す。
// 【補足】「R6-5」はレビュー指摘番号と思われる【推測】。
function readAliasDefinitions(
  run: GuardToken[],
): Array<{ name: string; body: string }> {
  const body = runFromProgramWord(run);
  if (body.length === 0 || executableBaseName(body[0]!) !== 'alias') return [];
  const definitions: Array<{ name: string; body: string }> = [];
  for (const token of body.slice(1)) {
    const separator = token.text.indexOf('=');
    if (separator <= 0) continue;
    definitions.push({
      name: token.text.slice(0, separator),
      body: token.text.slice(separator + 1),
    });
  }
  return definitions;
}

// 【補足】関数定義 `f() { body; }` から関数名と本体文字列を取り出す。本体は後で関数名が呼ばれた
// 位置で再帰評価するために保持される。
function readDefinition(
  run: GuardToken[],
): { name: string; body: string } | undefined {
  const body = runFromProgramWord(run);
  if (body.length === 0) return undefined;
  // shell-quote yields `f()` (or `f` `()`), then the braced body tokens.
  // shell-quote は `f()`（または `f` と `()`）を返し、続いて波括弧で囲まれた本体のトークンを返す。
  const first = body[0]!.text;
  const name = first.endsWith('()')
    ? first.slice(0, -2)
    : body[1]?.text === '()'
      ? first
      : undefined;
  if (!name) return undefined;
  const bodyTokens = body
    .slice(first.endsWith('()') ? 1 : 2)
    .filter((token) => token.text !== '{' && token.text !== '}');
  if (bodyTokens.length === 0) return undefined;
  return { name, body: joinArgvTexts(bodyTokens) };
}

// 【補足】1 つの run を先頭から読み、何を実行するコマンドかを RunAnalysis に分類する中核関数。
// 処理の流れ:
//   1. 先頭のシェルキーワード（if/then 等）を読み飛ばす
//   2. `NAME=value` の代入を PrefixState に記録しながら進む
//   3. プログラム名を判定し、ラッパー（env/sudo/timeout/nohup/exec/command/builtin）なら中身へ進む
//   4. eval / sh -c / env -S ならペイロード、git なら git、cd 系なら cd として返す
// evaluateCommandWithCwd() から run ごとに呼ばれる。
function analyzeRun(
  run: GuardToken[],
  platform: string = process.platform,
): RunAnalysis {
  if (platform === 'win32' && getShellConfiguration().shell !== 'bash') {
    run = splitFusedWindowsChdirs(run);
  }
  const state: PrefixState = { relocations: [], unresolved: false };
  let index = 0;
  let assignments = 0;
  while (index < run.length && LEADING_SHELL_KEYWORDS.has(run[index]!.text)) {
    index++;
  }
  while (index < run.length) {
    const token = run[index]!;
    if (leadingEnvAssignmentKey(token.text) !== null) {
      recordEnvAssignment(token, state);
      assignments++;
      index++;
      continue;
    }
    if (token.dynamic) {
      return { kind: 'dynamic-program', rest: run.slice(index), state };
    }
    const program = executableBaseName(token);
    // `command git …` and `builtin cd …` run the following word with the
    // function/alias lookup suppressed; neither changes what executes.
    // `command git …` や `builtin cd …` は、関数・エイリアスの検索を抑止して後続の語を実行するだけで、
    // 何が実行されるかは変わらない。
    if (program === 'command' || program === 'builtin') {
      index++;
      while (index < run.length && run[index]!.text.startsWith('-')) index++;
      continue;
    }
    if (EXPORT_BUILTINS.has(program)) {
      const operands = run.slice(index + 1);
      for (const operand of operands) recordEnvAssignment(operand, state);
      return { kind: 'export', state, operands };
    }
    if (
      platform === 'win32' &&
      getShellConfiguration().shell !== 'bash' &&
      (program === 'path' || program === 'doskey')
    ) {
      // cmd.exe builtins that change how every later chained command
      // resolves: `path` rewrites the executable search path (so which
      // `git` runs is no longer provable) and `doskey` installs macros.
      // 後続の連結コマンドすべての解決方法を変える cmd.exe の組み込みコマンド: `path` は実行ファイルの
      // 検索パスを書き換え（どの `git` が実行されるか証明できなくなる）、`doskey` はマクロを登録する。
      state.unresolved = true;
      return { kind: 'export', state, operands: [] };
    }
    if (
      platform === 'win32' &&
      getShellConfiguration().shell !== 'bash' &&
      (program === 'set' || program === 'setx')
    ) {
      const operands = run.slice(index + 1);
      if (
        program === 'setx' ||
        getShellConfiguration().shell === 'powershell'
      ) {
        // setx writes the registry for FUTURE sessions, and PowerShell's
        // `set` is the Set-Variable alias: neither touches the process
        // environment the later `&&`-chained children execute under.
        // Recording a relocation would fabricate state the executed chain
        // never sees — and a phantom git-dir relocation switches off the
        // repository-discovery check real git falls back to — so these can
        // only ever add denials.
        // setx は「将来の」セッション用にレジストリへ書き込み、PowerShell の `set` は Set-Variable の
        // エイリアス: どちらも後続の `&&` 連結の子プロセスが実行される環境には触れない。移動先を記録すると
        // 実行される連鎖からは見えない状態をでっち上げることになり — しかも架空の git-dir 移動は、本物の
        // git が頼るリポジトリ探索チェックを無効にしてしまう — ので、ここでは拒否を増やす方向にしか働かせない。
        state.unresolved = true;
        return { kind: 'export', state, operands: [] };
      }
      // cmd.exe `set VAR=value` mutates the environment every later
      // `&&`-chained command executes under, so it carries the same
      // semantics as a POSIX `export VAR=value`; route the assignment
      // through that machinery. Anything that is not a plain assignment
      // (bare `set`, `/p`/`/a`, dynamic operands) is undecidable and fails
      // closed.
      // cmd.exe の `set VAR=value` は後続の `&&` 連結コマンドすべての実行環境を変更するので、POSIX の
      // `export VAR=value` と同じ意味を持つ。その仕組みに代入を流す。素の代入でないもの（引数無しの
      // `set`、`/p`/`/a`、動的なオペランド）は判定不能として fail closed にする。
      for (const operand of operands) {
        if (operand.dynamic || leadingEnvAssignmentKey(operand.text) === null) {
          state.unresolved = true;
          return { kind: 'export', state, operands: [] };
        }
        recordEnvAssignment(operand, state);
      }
      return { kind: 'export', state, operands };
    }
    if (program === 'set') {
      if (requestsAllExport(run, index + 1)) {
        return { kind: 'all-export', state };
      }
      if (disablesAllExport(run, index + 1)) {
        return { kind: 'all-export-off', state };
      }
    }
    if (program === 'env') {
      const scan = consumeEnvWrapper(run, index, state);
      if (scan.undecidable) return { kind: 'undecidable' };
      if (scan.payload !== undefined) {
        return {
          kind: 'payload',
          payload: scan.payload,
          state,
          propagatesCwd: false,
        };
      }
      index = scan.next;
      continue;
    }
    if (program === 'sudo') {
      index = consumeSudoWrapper(run, index, state).next;
      continue;
    }
    if (program === 'timeout') {
      index = consumeTimeoutWrapper(run, index);
      continue;
    }
    if (program === 'eval') {
      const payloadTokens = run.slice(index + 1);
      if (
        payloadTokens.some(
          (payloadToken) => payloadToken.dynamic || payloadToken.ambiguousFd,
        )
      ) {
        return { kind: 'undecidable' };
      }
      return {
        kind: 'payload',
        payload: joinTokenTexts(payloadTokens),
        state,
        // `eval` runs in the current shell, so a `cd` inside the payload
        // relocates subsequent commands in this run's scope.
        // `eval` は現在のシェルで実行されるので、ペイロード内の `cd` はこの run のスコープで後続コマンドを移動させる。
        propagatesCwd: true,
      };
    }
    if (platform === 'win32' && WINDOWS_SHELL_PROGRAMS.has(program)) {
      // The payload belongs to a grammar this analysis does not model; the
      // undecidable arm fails closed on the documented reason.
      // ペイロードはこの解析がモデル化していない文法に属する。undecidable の分岐が、文書化された理由で fail closed にする。
      return { kind: 'undecidable' };
    }
    if (SHELL_WRAPPER_PROGRAMS.has(program)) {
      const scan = consumeShellWrapper(run, index);
      if (scan.kind === 'none') {
        return { kind: 'other', state, assignmentsOnly: false };
      }
      if (scan.kind === 'dynamic') return { kind: 'undecidable' };
      return {
        kind: 'payload',
        payload: scan.payload,
        state,
        propagatesCwd: false,
        // Only bash imports `export -f` functions, and only when it inherits
        // the environment carrying them — `env -i bash -c` wipes them first.
        // `export -f` 関数を取り込むのは bash だけで、それもそれらを運ぶ環境を継承した場合に限る —
        // `env -i bash -c` は先にそれらを消してしまう。
        importsExportedFunctions:
          program === 'bash' && !state.clearsEnvironment,
      };
    }
    if (program === 'nohup' || program === 'exec') {
      index++;
      continue;
    }
    if (program === 'git') {
      return { kind: 'git', tokens: run.slice(index), state };
    }
    if (
      program === 'cd' ||
      program === 'pushd' ||
      program === 'popd' ||
      (platform === 'win32' && program === 'chdir') ||
      (platform === 'win32' &&
        getShellConfiguration().shell === 'powershell' &&
        POWERSHELL_LOCATION_PROGRAMS.has(program))
    ) {
      const variant: 'cd' | 'popd' | 'pushd' =
        program === 'chdir' || program === 'set-location' || program === 'sl'
          ? 'cd'
          : program === 'push-location' || program === 'pushd'
            ? 'pushd'
            : program === 'pop-location' || program === 'popd'
              ? 'popd'
              : 'cd';
      const rest = run.slice(index + 1);
      // `Set-Location -Path X` names the directory through a flag; take the
      // flag's value instead of failing the run on the flag itself.
      // `Set-Location -Path X` はフラグでディレクトリを指定する。フラグ自体で run を失敗させず、その値を使う。
      const namedIndex = rest.findIndex(
        (token) => token.text === '-Path' || token.text === '-LiteralPath',
      );
      return {
        kind: 'cd',
        variant,
        target:
          namedIndex >= 0
            ? rest[namedIndex + 1]
            : findChdirTarget(rest, 0, variant, platform === 'win32'),
        // `cd -P` resolves each component through its symlinks before
        // applying `..`, which a lexical resolve cannot reproduce.
        // `cd -P` は `..` を適用する前に各要素をシンボリックリンク越しに解決するため、字句的な
        // path.resolve では再現できない。
        physical: rest.some((token) => /^-[A-Za-z]*P/.test(token.text)),
      };
    }
    return { kind: 'other', state, assignmentsOnly: false };
  }
  return { kind: 'other', state, assignmentsOnly: assignments > 0 };
}

// 【補足】git コマンドラインの解析結果。cwdTargets は `-C` の値、gitDirTargets は `--git-dir` の値、
// workTreeTargets は `--work-tree` の値、subcommand は最初の非オプション語（reset 等）。
// unresolved は値が欠けている・動的などで解決不能、dangerousConfig はコマンド実行系の `-c` 設定キー
// （または `!` で始まる設定値）を含む、
// hasDisqualifyingFlag は `--output` 等の読み取り専用を崩すフラグを含むことを表す。
interface GitInvocation {
  readonly cwdTargets: GuardToken[];
  readonly gitDirTargets: GuardToken[];
  readonly workTreeTargets: GuardToken[];
  readonly subcommand?: string;
  readonly unresolved: boolean;
  readonly dangerousConfig: boolean;
  readonly hasDisqualifyingFlag: boolean;
}

// 【補足】`git ...` のトークン列（tokens[0] は git 自身）からグローバルオプションを解析し、
// サブコマンドに到達した時点で止める。サブコマンド以降の引数は移動指定として扱わない
// （git 自身もグローバルオプションはサブコマンドより前でしか解釈しないため）。
// 内部のアロー関数 recordConfigAssignment / pushRelocation はクロージャとして外側の let 変数を更新する。
function readGitInvocation(tokens: GuardToken[]): GitInvocation {
  const cwdTargets: GuardToken[] = [];
  const gitDirTargets: GuardToken[] = [];
  const workTreeTargets: GuardToken[] = [];
  let subcommand: string | undefined;
  let unresolved = false;
  let dangerousConfig = false;

  const recordConfigAssignment = (value: string): void => {
    const separator = value.indexOf('=');
    const key = (
      separator >= 0 ? value.slice(0, separator) : value
    ).toLowerCase();
    const assignment = separator >= 0 ? value.slice(separator + 1) : '';
    if (
      GIT_COMMAND_CONFIG_KEY_PATTERNS.some((pattern) => pattern.test(key)) ||
      assignment.trimStart().startsWith('!')
    ) {
      dangerousConfig = true;
    }
  };
  // 【補足】移動先を記録する。戻り値 false はオプション解析を打ち切る合図（値が欠けている、空値が
  // 許されない等）。値が動的なら unresolved を立てたうえで true（解析は続行）を返す。
  // なお上の recordConfigAssignment() は、危険なキーに加えて `!` で始まる値（git エイリアスでは
  // シェルコマンド実行を意味する）も dangerousConfig として扱う。
  const pushRelocation = (
    kind: 'cwd' | 'git-dir' | 'work-tree',
    value: GuardToken | undefined,
    emptyIsNoop: boolean,
  ): boolean => {
    if (value === undefined) {
      unresolved = true;
      return false;
    }
    if (value.text === '' && !value.dynamic) {
      if (emptyIsNoop) return true;
      unresolved = true;
      return false;
    }
    if (isDynamicPathValue(value)) {
      unresolved = true;
      return true;
    }
    if (kind === 'cwd') cwdTargets.push(value);
    else if (kind === 'git-dir') gitDirTargets.push(value);
    else workTreeTargets.push(value);
    return true;
  };

  let index = 1;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.redirect || token.ambiguousFd) {
      // A redirection operand among the args (`git 2>/dev/null -C <p> …`) is
      // not part of argv and must not terminate option parsing.
      // 引数の間にあるリダイレクトのオペランド（`git 2>/dev/null -C <p> …`）は argv の一部ではなく、
      // オプション解析を終わらせてはならない。
      index++;
      continue;
    }
    if (token.dynamic || BRACE_EXPANSION_PATTERN.test(token.text)) {
      unresolved = true;
      index++;
      continue;
    }
    if (token.text === '-C') {
      // Git treats an empty `-C` value as a no-op chdir.
      // git は空の `-C` 値を何もしない chdir として扱う。
      if (!pushRelocation('cwd', tokens[index + 1], true)) break;
      index += 2;
      continue;
    }
    if (token.text === '--git-dir' || token.text === '--work-tree') {
      const kind = token.text === '--git-dir' ? 'git-dir' : 'work-tree';
      if (!pushRelocation(kind, tokens[index + 1], false)) break;
      index += 2;
      continue;
    }
    if (token.text.length > 2 && token.text.startsWith('-C')) {
      if (
        !pushRelocation(
          'cwd',
          { text: token.text.slice(2), dynamic: false },
          false,
        )
      ) {
        break;
      }
      index++;
      continue;
    }
    if (
      token.text.startsWith('--git-dir=') ||
      token.text.startsWith('--work-tree=')
    ) {
      const kind = token.text.startsWith('--git-dir=')
        ? 'git-dir'
        : 'work-tree';
      const value = token.text.slice(token.text.indexOf('=') + 1);
      if (!pushRelocation(kind, { text: value, dynamic: false }, false)) {
        break;
      }
      index++;
      continue;
    }
    if (token.text === '-c' || token.text === '--config-env') {
      const value = tokens[index + 1];
      if (value === undefined) break;
      if (value.dynamic) dangerousConfig = true;
      else recordConfigAssignment(value.text);
      index += 2;
      continue;
    }
    if (token.text.startsWith('--config-env=')) {
      recordConfigAssignment(token.text.slice('--config-env='.length));
      index++;
      continue;
    }
    if (
      token.text.length > 2 &&
      token.text.startsWith('-c') &&
      !token.text.startsWith('--')
    ) {
      recordConfigAssignment(token.text.slice(2));
      index++;
      continue;
    }
    if (GIT_GLOBAL_OPTIONS_WITH_VALUES.has(token.text)) {
      if (tokens[index + 1] === undefined) break;
      index += 2;
      continue;
    }
    if (token.text.startsWith('-')) {
      index++;
      continue;
    }
    subcommand = token.text;
    break;
  }

  // 【補足】こちらはサブコマンド以降も含む全トークンを見る（`cat-file --textconv` のように
  // サブコマンドのオプションとして現れるため）。
  const hasDisqualifyingFlag = tokens.some((token) => {
    const separator = token.text.indexOf('=');
    const flag = separator >= 0 ? token.text.slice(0, separator) : token.text;
    return RELOCATED_READ_ONLY_DISQUALIFYING_FLAGS.has(flag);
  });
  return {
    cwdTargets,
    gitDirTargets,
    workTreeTargets,
    subcommand,
    unresolved,
    dangerousConfig,
    hasDisqualifyingFlag,
  };
}

/**
 * Resolve a `--git-dir`/`GIT_DIR` target to the repository git operates on,
 * following git's own indirections: a `.git` gitfile redirect (`gitdir:`
 * line) and per-worktree administrative directories (their `gitdir` file
 * points at the linked worktree checkout). Canonicalization happens BEFORE
 * any basename handling so a symlink named `.git` resolves to its real
 * target. Throws when an indirection cannot be resolved.
 *
 * 日本語
 * `--git-dir`/`GIT_DIR` の対象を、git が実際に操作するリポジトリへ解決する。git 自身の間接参照を辿る:
 * `.git` gitfile のリダイレクト（`gitdir:` 行）と、ワークツリーごとの管理ディレクトリ（その `gitdir`
 * ファイルはリンクされたワークツリーのチェックアウトを指す）。正規化（canonicalization）は basename の
 * 処理より「前」に行うので、`.git` という名前のシンボリックリンクも実体に解決される。間接参照を解決
 * できない場合は例外を投げる。
 * 【補足】戻り値は、`.git` ディレクトリまたはワークツリー管理ディレクトリに行き着いた場合はその作業ツリーの
 * ルート、それ以外（ベアリポジトリ等）は解決後のディレクトリ自体。gitfile の間接参照は最大 3 段まで辿る。
 */
async function resolveGitDirRepository(
  canonicalGitDir: string,
): Promise<string> {
  let current = canonicalGitDir;
  for (let depth = 0; depth < 3; depth++) {
    const stats = await stat(current);
    if (stats.isFile()) {
      const [firstLine] = (await readFile(current, 'utf8')).split(/\r?\n/);
      const match = /^gitdir:\s*(.+)$/.exec(firstLine ?? '');
      if (!match) throw new Error('unrecognized gitfile');
      current = path.resolve(path.dirname(current), match[1]!.trim());
      continue;
    }
    if (path.basename(current) === '.git') {
      return path.dirname(current);
    }
    if (/[/\\]\.git[/\\]worktrees[/\\][^/\\]+$/.test(current)) {
      const worktreeGitPointer = (
        await readFile(path.join(current, 'gitdir'), 'utf8')
      ).trim();
      if (!worktreeGitPointer) throw new Error('empty worktree gitdir file');
      return path.dirname(path.resolve(current, worktreeGitPointer));
    }
    return current;
  }
  throw new Error('gitdir indirection too deep');
}

/**
 * Resolve a directory change the way `chdir(2)` does — following each
 * component's symlinks before applying the next one. `git -C` and `cd -P` use
 * it, so `-C <symlink>/..` lands in the parent of the symlink's real target,
 * while a lexical `path.resolve` would collapse it back to the starting
 * directory. Bash's default `cd` is logical and keeps the lexical behavior.
 *
 * 日本語
 * `chdir(2)` と同じ方法でディレクトリ移動を解決する — 次の要素を適用する前に各要素のシンボリック
 * リンクを辿る。`git -C` と `cd -P` はこの方式なので、`-C <symlink>/..` はシンボリックリンクの実体の
 * 親に着地するが、字句的な `path.resolve` では出発ディレクトリへ畳み込まれてしまう。bash の既定の
 * `cd` は論理的（logical）で、字句的な挙動のまま。
 */
async function resolvePhysicalPath(
  base: string,
  target: string,
): Promise<string> {
  // Splitting an absolute Windows path includes the drive as a segment
  // (`C:`), which `path.join` would glue back onto the root as `C:\C:`;
  // walk only the part past the root instead.
  // Windows の絶対パスを分割するとドライブ（`C:`）が 1 要素として含まれ、`path.join` がそれをルートに
  // 再結合して `C:\C:` にしてしまう。代わりにルート以降の部分だけを辿る。
  const parsed = path.parse(target);
  const absolute = path.isAbsolute(target);
  let current = absolute ? parsed.root : base;
  const walkable = absolute ? target.slice(parsed.root.length) : target;
  const separators = path.sep === '\\' ? /[\\/]+/ : /\/+/;
  for (const segment of walkable.split(separators)) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      current = path.dirname(await realpathNearestExistingAsync(current));
      continue;
    }
    current = await realpathNearestExistingAsync(path.join(current, segment));
  }
  return current;
}

/**
 * Git discovers its repository by walking up from the working directory, so a
 * directory that is itself inside the boundary can still hand git an outside
 * repository through a `.git` gitfile (`gitdir: <outside>/.git`). Resolve the
 * first `.git` between the target and the boundary the same way `--git-dir`
 * targets are resolved — which keeps a linked worktree working, because its
 * own gitfile resolves back to that worktree's checkout. Returns undefined
 * when nothing is discovered inside the boundary; throws when an indirection
 * cannot be read.
 *
 * 日本語
 * git は作業ディレクトリから上へ辿ってリポジトリを探すので、境界内にあるディレクトリでも `.git`
 * gitfile（`gitdir: <外>/.git`）を通じて外部のリポジトリを git に渡せてしまう。対象と境界の間で最初に
 * 見つかる `.git` を、`--git-dir` の対象と同じ方法で解決する — これによりリンクされたワークツリーは
 * 引き続き動作する（その gitfile はそのワークツリー自身のチェックアウトに解決されるため）。境界内で
 * 何も見つからなければ undefined、間接参照を読めなければ例外を投げる。
 * 【補足】createDaemonToolGuard() 経由の evaluateBuiltInGuard() でも、サブエージェントの worktree 判定に使われる。
 */
async function resolveDiscoveredRepository(
  startDirectory: string,
  boundary: string,
): Promise<string | undefined> {
  let current = startDirectory;
  for (let depth = 0; depth < 64; depth++) {
    const candidate = path.join(current, '.git');
    let exists = true;
    try {
      await stat(candidate);
    } catch {
      exists = false;
    }
    if (exists) {
      return resolveGitDirRepository(
        await realpathNearestExistingAsync(candidate),
      );
    }
    if (current === boundary) return undefined;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

// 【補足】評価全体で共有される文脈。canonicalEffectiveCwd は包含判定の境界（実パス化済み）。
// ambientRelocations / ambientUnresolved は外側のラッパー（`GIT_DIR=… sh -c '…'` 等）や export で
// 持ち越された移動指定・未解決状態で、ペイロードの再帰評価に引き継がれる。
interface GuardEvaluationContext {
  readonly canonicalEffectiveCwd: string;
  readonly ambientRelocations: readonly GitEnvRelocation[];
  readonly ambientUnresolved: boolean;
}

// 【補足】1 つの git 呼び出しを評価し、拒否なら GuardDenial、許可なら undefined を返す。
// - basisCwd: この時点で追跡している作業ディレクトリ（cd 等で不明になったら undefined）
// - entryCwd: コマンド評価開始時の作業ディレクトリ（basisCwd と異なれば「移動済み」とみなす）
// 手順: (1) 未解決・危険な設定なら即拒否 → (2) 読み取り専用サブコマンドなら許可 →
// (3) 移動先を集めて実パスに解決し、境界外なら拒否 → (4) リポジトリ探索（.git の上方探索）も検査。
async function evaluateGitInvocation(
  invocation: GitInvocation,
  state: PrefixState,
  basisCwd: string | undefined,
  entryCwd: string | undefined,
  context: GuardEvaluationContext,
): Promise<GuardDenial | undefined> {
  // Command-executing `-c` config and unresolvable relocations are checked
  // BEFORE the read-only allowance: `git status` still runs the target
  // repository's core.fsmonitor, so a read-only subcommand does not make an
  // undecidable invocation safe.
  // コマンド実行系の `-c` 設定と解決不能な移動指定は、読み取り専用の許可より「前」に検査する:
  // `git status` も対象リポジトリの core.fsmonitor を実行するので、読み取り専用サブコマンドだからといって
  // 判定不能な呼び出しが安全になるわけではない。
  if (
    invocation.unresolved ||
    invocation.dangerousConfig ||
    state.unresolved ||
    context.ambientUnresolved
  ) {
    return denyDynamicRelocation();
  }
  if (
    RELOCATED_READ_ONLY_GIT_SUBCOMMANDS.has(invocation.subcommand ?? '') &&
    !invocation.hasDisqualifyingFlag
  ) {
    return undefined;
  }

  const cwdRelocations: GitEnvRelocation[] = [];
  const repositoryRelocations: GitEnvRelocation[] = [];
  for (const relocation of [
    ...context.ambientRelocations,
    ...state.relocations,
  ]) {
    if (relocation.kind === 'cwd') cwdRelocations.push(relocation);
    else repositoryRelocations.push(relocation);
  }
  for (const target of invocation.cwdTargets) {
    cwdRelocations.push({ target: target.text, kind: 'cwd' });
  }
  for (const target of invocation.gitDirTargets) {
    repositoryRelocations.push({ target: target.text, kind: 'git-dir' });
  }
  for (const target of invocation.workTreeTargets) {
    repositoryRelocations.push({ target: target.text, kind: 'work-tree' });
  }

  // Ambient relocations recorded here are git-level relocations from an
  // enclosing wrapper (e.g. `GIT_DIR=… sh -c '…'`); they make the payload
  // invocation relocated even when the payload itself carries no flags.
  // ここで記録される周囲（ambient）の移動指定は、外側のラッパー（例: `GIT_DIR=… sh -c '…'`）由来の
  // git レベルの移動であり、ペイロード自体にフラグが無くても、その呼び出しを移動済みにする。
  const relocated =
    basisCwd === undefined ||
    basisCwd !== entryCwd ||
    cwdRelocations.length > 0 ||
    repositoryRelocations.length > 0;
  if (!relocated) {
    // Even with no relocation git still discovers its repository by walking
    // up from here, and a planted `.git` gitfile can point that walk outside.
    // A session bound to a subdirectory of a repository is unaffected: its
    // `.git` lives above the boundary and the walk stops at the boundary.
    // 移動が無くても git はここから上へ辿ってリポジトリを探し、仕込まれた `.git` gitfile がその探索を
    // 外へ向けうる。リポジトリのサブディレクトリに束縛されたセッションは影響を受けない: その `.git` は
    // 境界より上にあり、探索は境界で止まるため。
    return basisCwd === undefined
      ? undefined
      : denyOutsideDiscoveredRepository(basisCwd, context);
  }

  // `-C`, `env -C` and `sudo -D` all reach the kernel as a chdir, so each
  // component resolves through its symlinks before the next one applies.
  // `-C`、`env -C`、`sudo -D` はいずれもカーネルには chdir として届くので、各要素は次が適用される前に
  // シンボリックリンク越しに解決される。
  let gitCwd = basisCwd;
  for (const relocation of cwdRelocations) {
    if (gitCwd === undefined && !path.isAbsolute(relocation.target)) break;
    gitCwd = await resolvePhysicalPath(gitCwd ?? '', relocation.target);
  }
  if (gitCwd === undefined) {
    return denyDynamicRelocation();
  }

  // Git applies `-C` during option parsing and resolves relative
  // `--git-dir`/`--work-tree` against the post-`-C` cwd, so every relative
  // target resolves against the final cwd regardless of argv order.
  // git はオプション解析中に `-C` を適用し、相対の `--git-dir`/`--work-tree` を `-C` 適用後の cwd 基準で
  // 解決する。したがって argv の順序に関係なく、相対の対象はすべて最終的な cwd 基準で解決する。
  const checkedTargets: Array<{
    target: string;
    kind: 'cwd' | 'git-dir' | 'work-tree';
  }> = [];
  for (const relocation of repositoryRelocations) {
    checkedTargets.push({
      target: path.isAbsolute(relocation.target)
        ? relocation.target
        : path.resolve(gitCwd, relocation.target),
      kind: relocation.kind,
    });
  }
  if (
    basisCwd === undefined ||
    basisCwd !== entryCwd ||
    cwdRelocations.length > 0
  ) {
    checkedTargets.push({ target: gitCwd, kind: 'cwd' });
  }

  for (const { target, kind } of checkedTargets) {
    const canonicalTarget = await realpathNearestExistingAsync(target);
    let repositoryTarget: string;
    if (kind === 'git-dir') {
      try {
        repositoryTarget = await resolveGitDirRepository(canonicalTarget);
      } catch {
        // Missing or unreadable indirection: containment cannot be proven
        // before execution.
        // 間接参照が存在しない・読めない: 実行前に包含関係を証明できない。
        return denyTarget(UNRESOLVED_TARGET_DENIAL_PREFIX, canonicalTarget);
      }
    } else {
      try {
        // A target that does not fully exist at decision time may still be
        // created as an outward symlink before git runs.
        // 判定時点で完全には存在しない対象は、git 実行前に外向きのシンボリックリンクとして作られうる。
        // 【補足】そのため realpath（存在しないと例外）で実在を確認し、無ければ拒否する。
        await realpath(canonicalTarget);
        repositoryTarget = canonicalTarget;
      } catch {
        return denyTarget(UNRESOLVED_TARGET_DENIAL_PREFIX, canonicalTarget);
      }
    }
    repositoryTarget = await realpathNearestExistingAsync(repositoryTarget);
    if (!isWithinRoot(repositoryTarget, context.canonicalEffectiveCwd)) {
      return denyTarget(OUTSIDE_TARGET_DENIAL_PREFIX, repositoryTarget);
    }
  }
  // Unless a `--git-dir`/`GIT_DIR` names the repository outright, git finds it
  // by walking up from its working directory — which can hand it a repository
  // outside the boundary even when the directory itself is inside.
  // `--git-dir`/`GIT_DIR` がリポジトリを直接指定しない限り、git は作業ディレクトリから上へ辿って
  // リポジトリを見つける — ディレクトリ自体が境界内でも、境界外のリポジトリを渡されうる。
  if (
    repositoryRelocations.every((relocation) => relocation.kind !== 'git-dir')
  ) {
    const denial = await denyOutsideDiscoveredRepository(gitCwd, context);
    if (denial) return denial;
  }
  return undefined;
}

// 【補足】startDirectory から上方探索で見つかるリポジトリが境界外なら拒否を返す。探索結果が
// 無い（境界内に .git が無い）場合は許可（undefined）。
async function denyOutsideDiscoveredRepository(
  startDirectory: string,
  context: GuardEvaluationContext,
): Promise<GuardDenial | undefined> {
  const canonicalStart = await realpathNearestExistingAsync(startDirectory);
  let discovered: string | undefined;
  try {
    discovered = await resolveDiscoveredRepository(
      canonicalStart,
      context.canonicalEffectiveCwd,
    );
  } catch {
    return denyTarget(UNRESOLVED_TARGET_DENIAL_PREFIX, canonicalStart);
  }
  if (discovered === undefined) return undefined;
  const canonicalDiscovered = await realpathNearestExistingAsync(discovered);
  if (!isWithinRoot(canonicalDiscovered, context.canonicalEffectiveCwd)) {
    return denyTarget(OUTSIDE_TARGET_DENIAL_PREFIX, canonicalDiscovered);
  }
  return undefined;
}

/**
 * Extract the bodies of `$(…)` and backtick command substitutions from one
 * segment. They execute before the command they are embedded in, so a
 * relocated mutation hidden inside one (`echo $(git -C <outside> reset
 * --hard)`) has to be analysed rather than folded into an opaque token.
 * Returns null when a substitution is left unterminated.
 *
 * 日本語
 * 1 セグメントから `$(…)` とバッククォートのコマンド置換の本体を取り出す。置換は埋め込まれた
 * コマンドより先に実行されるので、その中に隠れた移動付きの書き換え（`echo $(git -C <外> reset --hard)`）
 * は不透明なトークンに畳み込まず、解析しなければならない。置換が閉じていなければ null を返す。
 * 【補足】この JSDoc は直下の skipAnsiCQuote() ではなく、その次の extractCommandSubstitutions() の説明。
 */
// `$'…'` is ANSI-C quoting: unlike a plain single-quoted string, a backslash
// escapes inside it, so `$'a\'b'` does not end at the middle quote. Treating
// it as a plain quote leaves the scanner one quote out of phase and a later
// `$(…)` invisible. Returns the index just past the closing quote.
// `$'…'` は ANSI-C クォート: 普通のシングルクォート文字列と違い内部でバックスラッシュがエスケープとして
// 働くので、`$'a\'b'` は中央のクォートでは終わらない。普通のクォートとして扱うと走査がクォート 1 つ分
// ずれ、後続の `$(…)` が見えなくなる。閉じクォートの直後のインデックスを返す。
function skipAnsiCQuote(segment: string, start: number): number {
  let index = start + 2;
  while (index < segment.length && segment[index] !== "'") {
    if (segment[index] === '\\') index++;
    index++;
  }
  return index + 1;
}

function extractCommandSubstitutions(segment: string): string[] | null {
  const bodies: string[] = [];
  let single = false;
  let double = false;
  let index = 0;
  while (index < segment.length) {
    const character = segment[index]!;
    if (!single && character === '\\' && index + 1 < segment.length) {
      index += 2;
      continue;
    }
    if (!single && !double && character === '$' && segment[index + 1] === "'") {
      index = skipAnsiCQuote(segment, index);
      continue;
    }
    if (!single && character === '$' && segment[index + 1] === '(') {
      // `$((…))` is arithmetic, not a command. Stepping over the opening
      // punctuation keeps any real substitution nested inside it visible.
      // `$((…))` は算術式でありコマンドではない。開き記号だけを読み飛ばすことで、その内側に入れ子に
      // なった本物の置換は見えるままにする。
      if (segment[index + 2] === '(') {
        index += 3;
        continue;
      }
      const end = findSubstitutionEnd(segment, index + 2);
      if (end === -1) return null;
      bodies.push(segment.slice(index + 2, end));
      index = end + 1;
      continue;
    }
    if (!single && character === '`') {
      let end = index + 1;
      while (end < segment.length && segment[end] !== '`') {
        if (segment[end] === '\\') end++;
        end++;
      }
      if (end >= segment.length) return null;
      bodies.push(segment.slice(index + 1, end));
      index = end + 1;
      continue;
    }
    if (character === "'" && !double) single = !single;
    else if (character === '"' && !single) double = !double;
    index++;
  }
  return bodies;
}

/** Index of the `)` closing a `$(` body opened at `start`, or -1. （`start` で開いた `$(` 本体を閉じる `)` の位置。無ければ -1） */
function findSubstitutionEnd(segment: string, start: number): number {
  let single = false;
  let double = false;
  let depth = 0;
  for (let index = start; index < segment.length; index++) {
    const character = segment[index]!;
    if (!single && character === '\\') {
      index++;
      continue;
    }
    if (!single && !double && character === '$' && segment[index + 1] === "'") {
      index = skipAnsiCQuote(segment, index) - 1;
      continue;
    }
    if (character === "'" && !double) {
      single = !single;
      continue;
    }
    if (character === '"' && !single) {
      double = !double;
      continue;
    }
    if (single || double) continue;
    if (character === '(') depth++;
    else if (character === ')') {
      if (depth === 0) return index;
      depth--;
    }
  }
  return -1;
}

/**
 * A run whose program word the daemon does not recognize can still run git:
 * `nice git reset --hard`, `xargs git …`, `find -exec git …`. The static scan
 * cannot prove what it executes, so deny whenever the run mentions git and the
 * repository it would act on is not provably the session's own — either
 * because a relocation is in play or because the shell has been moved out of
 * the boundary by an earlier `cd`.
 *
 * 日本語
 * デーモンが認識しないプログラム名の run でも git を実行しうる: `nice git reset --hard`、`xargs git …`、
 * `find -exec git …`。静的走査では何を実行するか証明できないので、run が git に言及し、かつ操作対象の
 * リポジトリがセッション自身のものだと証明できない場合 — 移動指定が絡む場合や、それ以前の `cd` で
 * シェルが境界外へ移動している場合 — は拒否する。
 */
async function evaluateUnrecognizedRun(
  run: GuardToken[],
  state: PrefixState,
  basisCwd: string | undefined,
  context: GuardEvaluationContext,
  relink?: RelinkState,
): Promise<GuardDenial | undefined> {
  if (!run.some((token) => GIT_WORD_PATTERN.test(token.text))) return undefined;
  // A relinked `.git` redirects discovery for whatever git this run executes,
  // exactly as it would for a recognized one.
  // 付け替えられた `.git` は、認識済みの git と同様に、この run が実行するどの git の探索もリダイレクトする。
  if (relink?.gitDir) {
    return { allowed: false, reason: UNRECOGNIZED_PROGRAM_DENIAL };
  }
  // `nice git -c alias.pwn='!…' pwn`: the wrapper hides the invocation from
  // the git analysis, but the config it carries executes just the same.
  // `nice git -c alias.pwn='!…' pwn`: ラッパーが呼び出しを git 解析から隠しても、運ばれた設定は同じように実行される。
  const gitIndex = run.findIndex(
    (token) => executableBaseName(token) === 'git',
  );
  if (gitIndex >= 0 && readGitInvocation(run.slice(gitIndex)).dangerousConfig) {
    return { allowed: false, reason: UNRECOGNIZED_PROGRAM_DENIAL };
  }
  // `grep -C 5 git CHANGELOG.md` carries a `-C` that has nothing to do with
  // git, so the program's own flag vocabulary decides whether it is a marker.
  // `grep -C 5 git CHANGELOG.md` の `-C` は git と無関係なので、プログラム固有のフラグ体系で移動指定か否かを決める。
  const ownsCFlag =
    run.length > 0 && PROGRAMS_WITH_OWN_C_FLAG.has(executableBaseName(run[0]!));
  if (
    (!ownsCFlag && hasGitRelocationMarker(run)) ||
    run.some((token) =>
      (ownsCFlag
        ? TEXT_RELOCATION_MARKER_WITHOUT_C_PATTERN
        : TEXT_RELOCATION_MARKER_PATTERN
      ).test(token.text),
    ) ||
    state.relocations.length > 0 ||
    state.unresolved ||
    context.ambientRelocations.length > 0 ||
    context.ambientUnresolved
  ) {
    return { allowed: false, reason: UNRECOGNIZED_PROGRAM_DENIAL };
  }
  if (basisCwd === undefined) {
    return { allowed: false, reason: UNRECOGNIZED_PROGRAM_DENIAL };
  }
  const canonicalBasis = await realpathNearestExistingAsync(basisCwd);
  if (!isWithinRoot(canonicalBasis, context.canonicalEffectiveCwd)) {
    return denyTarget(OUTSIDE_TARGET_DENIAL_PREFIX, canonicalBasis);
  }
  // Same discovery rule as a recognized git run: being in an in-boundary
  // directory says nothing about which repository git finds from it.
  // 認識済みの git run と同じ探索規則: 境界内のディレクトリにいることは、そこから git がどのリポジトリを
  // 見つけるかについて何も保証しない。
  return denyOutsideDiscoveredRepository(canonicalBasis, context);
}

/**
 * State that outlives the scope it was created in. A relink performed inside
 * `sh -c '…'` still changes the real filesystem, and a relink performed in
 * the parent still misleads a nested run — so this is shared by reference in
 * both directions rather than merged after the fact.
 *
 * 日本語
 * 作成されたスコープより長く生き残る状態。`sh -c '…'` 内で行われた付け替え（relink）も実際の
 * ファイルシステムを変えるし、親で行われた付け替えは入れ子の run も誤らせる — したがってこれは
 * 事後にマージするのではなく、双方向に参照共有される。
 * 【補足】targets は ln/mv/cp や展開系プログラムで書き換えられた可能性のあるパス、gitDir は `.git`
 * 自体が付け替えられた可能性を示す。以後の git はこれらに触れると拒否される。
 */
interface RelinkState {
  readonly targets: string[];
  gitDir: boolean;
}

// 【補足】evaluateCommandWithCwd() の再帰呼び出し間で受け渡す、シェルの「見える状態」。
// eval / 関数 / エイリアスのように同じシェルで実行される本体には共有し、`sh -c` のような子プロセスには
// 継承されるものだけを渡す、という実際のシェルの意味論を再現するために使う。
interface EvaluationScope {
  readonly relink: RelinkState;
  // Shell variables the nested command can see: `eval` and subshells inherit
  // them, a `sh -c` subprocess does not.
  // 入れ子のコマンドから見えるシェル変数: `eval` とサブシェルは継承し、`sh -c` の子プロセスは継承しない。
  readonly locals?: Map<string, GuardToken>;
  // Names carrying the export attribute, shared with `eval` for the same
  // reason its locals are.
  // export 属性を持つ名前。ローカル変数と同じ理由で `eval` と共有する。
  readonly exportedNames?: Set<string>;
  // `set -a` state from the enclosing shell — a body run in the current shell
  // (`eval`, alias, function) inherits it, so a plain assignment there is
  // exported just as the real shell would.
  // 外側のシェルの `set -a` 状態 — 現在のシェルで実行される本体（`eval`、エイリアス、関数）はそれを
  // 継承するので、そこでの素の代入も本物のシェルと同様にエクスポートされる。
  readonly allExport?: boolean;
  // Alias/function bodies and their Git-shaped names, shared with a
  // same-shell body so `outer() { inner; }` can see `inner`.
  // エイリアス/関数の本体と、git のように振る舞う名前。同じシェルの本体と共有し、
  // `outer() { inner; }` から `inner` が見えるようにする。
  readonly definedBodies?: Map<string, { body: string; alias: boolean }>;
  readonly gitShapedNames?: Set<string>;
  // Names carried by `export -f`, which a child shell (`bash -c`) imports.
  // `export -f` で運ばれる名前。子シェル（`bash -c`）が取り込む。
  readonly exportedFunctions?: Set<string>;
}

/**
 * The top-level separators `splitCommands` cut on, in order — mirroring its
 * quote and substitution rules. `separators[i]` follows segment `i`. Both
 * sides of a `|` run in subshells, so a `cd` there must not move the shell.
 *
 * 日本語
 * `splitCommands` が切るトップレベルの区切り記号を順に返す — クォートと置換の規則はそれに合わせている。
 * `separators[i]` はセグメント `i` の後ろに続く区切り。`|` の両側はサブシェルで実行されるので、
 * そこでの `cd` はシェルを移動させてはならない。
 * 【補足】この JSDoc は直下の stripHeredocBodies() ではなく、その次の readTopLevelSeparators() の説明。
 */
/**
 * A heredoc body is stdin data delivered to the command, not shell commands,
 * yet `splitCommands` has no heredoc state and would parse each body line as
 * its own segment — letting a body `cd` launder the tracked directory. Strip
 * `<<[-]WORD … WORD` bodies (quoted or not) before splitting. This is
 * best-effort: only the first heredoc on a line is handled, which is the
 * shape a model emits, and anything unrecognised is left untouched.
 *
 * 日本語
 * ヒアドキュメント（heredoc）の本体はコマンドに渡される標準入力データでありシェルコマンドではないが、
 * `splitCommands` はヒアドキュメントの状態を持たず本体の各行を独立したセグメントとして解析してしまう —
 * 本体中の `cd` が追跡中のディレクトリを書き換えてしまう。分割前に `<<[-]WORD … WORD` の本体（クォート
 * 有無を問わず）を取り除く。これはベストエフォート: 1 行につき最初のヒアドキュメントだけを扱い（モデルが
 * 出力する形）、認識できないものはそのまま残す。
 */
function stripHeredocBodies(command: string): string {
  const lines = command.split('\n');
  const out: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    out.push(line);
    const match = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line);
    if (!match) continue;
    const delimiter = match[2]!;
    const stripTabs = line.includes('<<-');
    // Consume the body up to the delimiter line, dropping it from the output.
    // 終端行までの本体を消費し、出力から除く。
    while (index + 1 < lines.length) {
      index++;
      const body = lines[index]!;
      const trimmed = stripTabs ? body.replace(/^\t+/, '') : body;
      if (trimmed === delimiter) break;
    }
  }
  return out.join('\n');
}

// 【補足】クォート・バッククォート・`$(…)` の内側を無視しながら 1 文字ずつ走査し、トップレベルの
// 区切り（&&, ||, |, &, ;, 改行）だけを順に集める。quoteStack は `$(` に入るときの外側のクォート状態を
// 退避し、`)` で復元するためのスタック。
function readTopLevelSeparators(command: string): string[] {
  const separators: string[] = [];
  let single = false;
  let double = false;
  let backtick = false;
  let substitution = 0;
  const quoteStack: Array<[boolean, boolean]> = [];
  for (let index = 0; index < command.length; index++) {
    const character = command[index]!;
    const next = command[index + 1];
    if (!single && character === '\\' && index + 1 < command.length) {
      index++;
      continue;
    }
    if (!single && character === '`') {
      backtick = !backtick;
      continue;
    }
    if (!single && !backtick && character === '$' && next === '(') {
      quoteStack.push([single, double]);
      single = false;
      double = false;
      substitution++;
      index++;
      continue;
    }
    if (
      !backtick &&
      substitution > 0 &&
      character === ')' &&
      !single &&
      !double
    ) {
      const enclosing = quoteStack.pop();
      single = enclosing?.[0] ?? false;
      double = enclosing?.[1] ?? false;
      substitution--;
      continue;
    }
    if (!backtick && character === "'" && !double) {
      single = !single;
      continue;
    }
    if (!backtick && character === '"' && !single) {
      double = !double;
      continue;
    }
    if (single || double || backtick || substitution > 0) continue;
    if (character === '&' && next === '&') {
      separators.push('&&');
      index++;
    } else if (character === '&' && next === '>') {
      // `&>` / `&>>` redirects stdout+stderr; the `&` is not a separator.
      // `&>` / `&>>` は標準出力と標準エラーのリダイレクトで、`&` は区切りではない。
      index += command[index + 2] === '>' ? 2 : 1;
    } else if (
      character === '&' &&
      (command[index - 1] === '>' || command[index - 1] === '<')
    ) {
      // `>&2` / `<&fd` — the `&` is part of a file-descriptor redirect.
      // `>&2` / `<&fd` — この `&` はファイルディスクリプタのリダイレクトの一部。
    } else if (character === '&') {
      // A lone `&` backgrounds the command in its own subshell.
      // 単独の `&` はコマンドを独自のサブシェルでバックグラウンド実行する。
      separators.push('&');
    } else if (character === '|' && next === '|') {
      separators.push('||');
      index++;
    } else if (character === '|') {
      // `>|` is the clobber redirect, not a pipe.
      // `>|` は上書き強制（clobber）のリダイレクトであり、パイプではない。
      separators.push(command[index - 1] === '>' ? '>|' : '|');
    } else if (character === ';') {
      separators.push(';');
    } else if (character === '\n') {
      separators.push('\n');
    }
  }
  return separators;
}

// 【補足】evaluateCommandWithCwd() の戻り値。denial があれば拒否、無ければ許可。cwdAfter は評価後の
// 追跡 cwd（cd により変わる、不明なら undefined）。
interface CommandEvaluation {
  readonly denial?: GuardDenial;
  readonly cwdAfter: string | undefined;
  // Environment state the payload leaves behind. Only a construct that runs
  // in the current shell (`eval`) propagates it back to the caller.
  // ペイロードが残す環境の状態。現在のシェルで実行される構文（`eval`）だけが呼び出し側へ伝播させる。
  readonly exportedAfter?: PrefixState;
  readonly allExportAfter?: boolean;
  readonly shellLocalsAfter?: ReadonlyMap<string, GuardToken>;
}

// 【補足】このガードの中心となる再帰的な評価関数。シェルコマンド文字列を擬似的に「実行」しながら、
// 作業ディレクトリ・環境変数・関数/エイリアス定義・サブシェルのスコープを追跡し、各 git 呼び出しを
// evaluateGitInvocation() で検査する。
// 引数:
// - command: 評価するコマンド文字列（トップレベル、または `sh -c` / eval / 関数本体などのペイロード）
// - startCwd: 評価開始時点の追跡 cwd、entryCwd: 最上位の開始 cwd（移動の有無の判定に使う）
// - context: 境界と、外側から持ち込まれた移動指定、depth: 再帰の深さ、scope: 共有状態（EvaluationScope）
// 大まかな手順:
//   1. Windows 固有の危険構文を検査 → 2. パス区切りを正規化 → 3. splitCommands() でセグメントに分割し、
//   区切り記号からパイプ/バックグラウンドのセグメント（サブシェル扱い）を判定 →
//   4. 各セグメントで関数定義の記録、コマンド置換の再帰評価、各 run の analyzeRun() による分類と処理。
// 呼び出し元: evaluateBuiltInGuard()（depth 0）と、この関数自身（ペイロード・置換・関数本体の再帰）。
async function evaluateCommandWithCwd(
  command: string,
  startCwd: string | undefined,
  entryCwd: string | undefined,
  context: GuardEvaluationContext,
  depth: number,
  scope: EvaluationScope = { relink: { targets: [], gitDir: false } },
): Promise<CommandEvaluation> {
  let trackedCwd = startCwd;
  // Assignments this command exported into the environment of everything that
  // runs after them, and whether `set -a` made plain assignments exported.
  // このコマンドが、後続で実行されるすべての環境へエクスポートした代入と、`set -a` によって素の代入が
  // エクスポートされる状態かどうか。
  const exported: PrefixState = { relocations: [], unresolved: false };
  let allExport = scope.allExport ?? false;
  // GIT_* assignments made without `export`. They stay shell-local until a
  // name-only `export GIT_DIR` promotes them into the environment.
  // `export` 無しで行われた GIT_* の代入。名前だけの `export GIT_DIR` で環境へ昇格するまではシェル
  // ローカルのまま。
  const shellLocals = scope.locals ?? new Map<string, GuardToken>();
  // `alias g='git …'` and `f() { git …; }` both make a later bare word run a
  // body defined earlier; without them that word is an opaque `other` run.
  // `alias g='git …'` と `f() { git …; }` はどちらも、後に現れる裸の語に先に定義した本体を実行させる。
  // これが無いと、その語は中身の分からない `other` の run になってしまう。
  const definedBodies =
    scope.definedBodies ?? new Map<string, { body: string; alias: boolean }>();
  // Names carrying the export attribute from a name-only `export KEY`; a
  // later assignment to one of them reaches the git subprocess.
  // 名前だけの `export KEY` で export 属性を持った名前。後でそれらに代入すると git 子プロセスに届く。
  const exportedNames = scope.exportedNames ?? new Set<string>();
  // Function bodies that `splitCommands` cut across segments cannot be
  // replayed verbatim, so the name is recorded as Git-shaped instead and the
  // later bare word answers to the unrecognized-program containment rule.
  // `splitCommands` がセグメントをまたいで切ってしまった関数本体はそのまま再生できないので、代わりに
  // その名前を「git のようなもの」として記録し、後に現れる裸の語には未知プログラムの包含規則を適用する。
  const gitShapedNames = scope.gitShapedNames ?? new Set<string>();
  const exportedFunctions = scope.exportedFunctions ?? new Set<string>();
  let insideDefinition: string | undefined;
  let definitionBody = '';
  // Paths a run in this command may have re-pointed. Any containment the
  // guard proves for one of them afterwards is proved against the old target.
  // Shared with every nested evaluation, in both directions.
  // このコマンド内の run が向け直した可能性のあるパス。その後にガードがそれらについて証明した包含関係は
  // 古い対象に対するものでしかない。すべての入れ子評価と双方向に共有される。
  const relinkedTargets = scope.relink.targets;
  // Exported relocations reach every later command, including the ones nested
  // inside a wrapper payload or a substitution body.
  // エクスポートされた移動指定は、ラッパーのペイロードや置換本体に入れ子になったものも含め、後続の
  // すべてのコマンドに届く。
  // 【補足】activeContext() は呼ばれるたびに、現在の exported を反映した context を作り直す。
  const activeContext = (): GuardEvaluationContext =>
    exported.relocations.length > 0 || exported.unresolved
      ? {
          canonicalEffectiveCwd: context.canonicalEffectiveCwd,
          ambientRelocations: [
            ...context.ambientRelocations,
            ...exported.relocations,
          ],
          ambientUnresolved: context.ambientUnresolved || exported.unresolved,
        }
      : context;
  // 【補足】`( … )` サブシェルに入るときに状態をスナップショットし、出るときに復元するための仕組み。
  // サブシェル内の cd・export・変数代入は外へ漏れないという実シェルの意味論を再現する。
  // TypeScript では関数内でもインターフェースを宣言できる（このスコープ内でのみ有効）。
  let subshellDepth = 0;
  interface ShellStateSnapshot {
    readonly cwd: string | undefined;
    readonly relocations: GitEnvRelocation[];
    readonly unresolved: boolean;
    readonly allExport: boolean;
    readonly locals: Array<[string, GuardToken]>;
  }
  const snapshotShellState = (): ShellStateSnapshot => ({
    cwd: trackedCwd,
    relocations: [...exported.relocations],
    unresolved: exported.unresolved,
    allExport,
    locals: [...shellLocals],
  });
  const restoreShellState = (
    snapshot: ShellStateSnapshot | undefined,
  ): void => {
    if (snapshot === undefined) return;
    trackedCwd = snapshot.cwd;
    exported.relocations.length = 0;
    exported.relocations.push(...snapshot.relocations);
    exported.unresolved = snapshot.unresolved;
    allExport = snapshot.allExport;
    shellLocals.clear();
    for (const [key, token] of snapshot.locals) shellLocals.set(key, token);
  };
  const subshellCwds: ShellStateSnapshot[] = [];
  // Replay a recorded alias/function body in the current shell, propagating
  // its cwd and shell state back — an alias keeps the invocation's trailing
  // argv, a function receives args through `$@`.
  // 記録済みのエイリアス/関数の本体を現在のシェルで再生し、その cwd とシェル状態を呼び出し側へ反映する —
  // エイリアスは呼び出し時の後続 argv を保持し、関数は引数を `$@` で受け取る。
  const invokeDefinedBody = async (
    programToken: string,
    run: GuardToken[],
  ): Promise<GuardDenial | undefined> => {
    const defined = definedBodies.get(programToken)!;
    if (depth >= MAX_PAYLOAD_RECURSION_DEPTH) return denyDynamicRelocation();
    let replay = defined.body;
    // Skip redirect/fd operands the way `readProgramWord` does, so a decoy
    // `> name` before the call does not truncate the prefix-assignment scan and
    // drop the call's leading `VAR=val` relocations.
    // `readProgramWord` と同様にリダイレクト/fd オペランドを読み飛ばす。これにより、呼び出し前に置かれた
    // おとりの `> name` が前置き代入の走査を打ち切り、呼び出しの先頭にある `VAR=val` の移動指定を
    // 取りこぼすことを防ぐ。
    const programIndex = run.findIndex(
      (token) =>
        !token.redirect && !token.ambiguousFd && token.text === programToken,
    );
    if (defined.alias) {
      const args = joinArgvTexts(run.slice(programIndex + 1));
      if (args.length > 0) replay = `${replay} ${args}`;
    }
    // `VAR=val name` puts the assignment in the call's environment, so the
    // body's git sees it — record the leading assignments as ambient.
    // `VAR=val name` は代入を呼び出しの環境に入れるので、本体の git からも見える — 先頭の代入を周囲
    // （ambient）の移動指定として記録する。
    const prefix: PrefixState = { relocations: [], unresolved: false };
    for (const token of run.slice(0, programIndex)) {
      if (leadingEnvAssignmentKey(token.text) !== null) {
        recordEnvAssignment(token, prefix);
      }
    }
    const base = activeContext();
    const bodyContext: GuardEvaluationContext =
      prefix.relocations.length > 0 || prefix.unresolved
        ? {
            canonicalEffectiveCwd: base.canonicalEffectiveCwd,
            ambientRelocations: [
              ...base.ambientRelocations,
              ...prefix.relocations,
            ],
            ambientUnresolved: base.ambientUnresolved || prefix.unresolved,
          }
        : base;
    const nested = await evaluateCommandWithCwd(
      replay,
      trackedCwd,
      entryCwd,
      bodyContext,
      depth + 1,
      {
        relink: scope.relink,
        locals: shellLocals,
        exportedNames,
        allExport,
        definedBodies,
        gitShapedNames,
        exportedFunctions,
      },
    );
    if (nested.denial) return nested.denial;
    trackedCwd = nested.cwdAfter;
    if (nested.exportedAfter) {
      exported.relocations.push(...nested.exportedAfter.relocations);
      if (nested.exportedAfter.unresolved) exported.unresolved = true;
    }
    if (nested.allExportAfter !== undefined) allExport = nested.allExportAfter;
    for (const [key, token] of nested.shellLocalsAfter ?? []) {
      shellLocals.set(key, token);
    }
    return undefined;
  };

  // A cmd rewrite pair can straddle a command separator (`%A && git -C %B`
  // pairs across the `&&`), so the whole text is checked before splitting.
  // cmd の書き換え記号の組はコマンド区切りをまたぎうる（`%A && git -C %B` は `&&` をまたいで組になる）
  // ので、分割前にテキスト全体を検査する。
  const platformNow = process.platform;
  const shellNow = getShellConfiguration().shell;
  const windowsNative = platformNow === 'win32' && shellNow !== 'bash';
  // Heredocs are a POSIX shell construct: on the Windows lanes the marker
  // line's body lines are separate commands, so stripping them would hide
  // commands the executed text really runs.
  // ヒアドキュメントは POSIX シェルの構文: Windows レーンでは目印の行に続く本体の行は別々のコマンド
  // なので、取り除くと実際に実行されるコマンドを隠してしまう。
  const strippedCommand = windowsNative ? command : stripHeredocBodies(command);
  if (containsCmdRewriteSyntax(strippedCommand, platformNow, shellNow)) {
    return {
      denial: { allowed: false, reason: CMD_REWRITE_SYNTAX_DENIAL },
      cwdAfter: trackedCwd,
    };
  }
  if (containsUnmodelledWindowsSyntax(strippedCommand, platformNow, shellNow)) {
    return {
      denial: { allowed: false, reason: WINDOWS_UNMODELLED_SYNTAX_DENIAL },
      cwdAfter: trackedCwd,
    };
  }
  // The Windows separator pre-pass must normalize the WHOLE text once,
  // before any stage reads it: splitCommands and readTopLevelSeparators scan
  // it too, and a rewrite applied per stage lets the stages disagree about
  // where one command ends (`cd <out>\&& git reset --hard`). A nested
  // payload re-normalizes an already-normalized body; that is harmless —
  // the `"\\"` form is a fixed point and Windows path resolution collapses
  // duplicated separators.
  // Windows の区切り前処理は、どの段階が読むよりも前に、テキスト「全体」を一度だけ正規化しなければ
  // ならない: splitCommands と readTopLevelSeparators もこれを走査するので、段階ごとに書き換えると
  // コマンドの終わる位置について段階間で食い違いが生じる（`cd <外>\&& git reset --hard`）。入れ子の
  // ペイロードは正規化済みの本体を再正規化するが無害 — `"\\"` 形式は不動点であり、Windows のパス解決は
  // 重複した区切りを畳み込む。
  const normalizedCommand = preserveWindowsPathSeparators(
    strippedCommand,
    platformNow,
    shellNow,
  );
  const segments = splitCommands(normalizedCommand);
  const separators = readTopLevelSeparators(normalizedCommand);
  // On any disagreement with `splitCommands`, treat every segment of a piped
  // command as a pipeline component rather than guessing.
  // `splitCommands` と食い違いがあれば、推測せずにパイプを含むコマンドのすべてのセグメントを
  // パイプラインの構成要素として扱う。
  const separatorsMatch = separators.length === segments.length - 1;
  // 【補足】そのセグメントがサブシェルで実行される（=cd 等の状態変化が外に漏れない）かを判定する。
  const isPipeComponent = (index: number): boolean =>
    // A PowerShell pipeline runs every stage in the one session — a `cd` on
    // either side outlives the pipe — so no segment is scoped there.
    // PowerShell のパイプラインは全段を 1 つのセッションで実行する — どちら側の `cd` もパイプの後まで
    // 残る — ので、そこではどのセグメントもスコープ化しない。
    windowsNative && shellNow === 'powershell'
      ? false
      : separatorsMatch
        ? // Both sides of a pipe run in subshells; for `&` only the segment
          // it follows (the backgrounded one) does — the next segment is
          // foreground.
          // パイプの両側はサブシェルで実行される。`&` の場合は直前のセグメント（バックグラウンド化された
          // もの）だけがサブシェルで、次のセグメントはフォアグラウンド。
          separators[index - 1] === '|' ||
          separators[index] === '|' ||
          separators[index] === '&'
        : // Structural disagreement with `splitCommands`: scope every segment
          // rather than guess which ones ran in a subshell.
          // `splitCommands` と構造が食い違う: どれがサブシェルで動いたか推測せず、全セグメントをスコープ化する。
          separators.some(
            (separator) => separator === '|' || separator === '&',
          );
  // 【補足】セグメントごとのループ。パイプ構成要素なら、状態をコピーして退避しておき、セグメント処理後に
  // 復元する（サブシェル内の変更を捨てる）ための *Before 変数を用意する。
  for (const [segmentIndex, segment] of segments.entries()) {
    const pipeComponent = isPipeComponent(segmentIndex);
    const cwdBeforeSegment = trackedCwd;
    const definedBodiesBefore = pipeComponent
      ? new Map(definedBodies)
      : undefined;
    const gitShapedNamesBefore = pipeComponent
      ? new Set(gitShapedNames)
      : undefined;
    const exportedNamesBefore = pipeComponent
      ? new Set(exportedNames)
      : undefined;
    const exportedFunctionsBefore = pipeComponent
      ? new Set(exportedFunctions)
      : undefined;
    const shellLocalsBefore = pipeComponent ? new Map(shellLocals) : undefined;
    const exportedBefore = pipeComponent
      ? {
          relocations: [...exported.relocations],
          unresolved: exported.unresolved,
        }
      : undefined;
    const allExportBefore = allExport;
    const substitutions = extractCommandSubstitutions(segment);
    const tokenized =
      substitutions === null ? null : tokenizeSegment(segment, subshellDepth);
    const runs = tokenized?.runs ?? null;
    if (runs === null) {
      return {
        denial: { allowed: false, reason: UNPARSEABLE_COMMAND_DENIAL },
        cwdAfter: trackedCwd,
      };
    }
    // `name() { … }` — shell-quote reports the parentheses as operators, so
    // the header is recognised on the raw segment. The body runs wherever the
    // name is later used, which is what the recorded shape stands in for.
    // `alias`/function definitions are bash semantics; on the Windows lanes
    // the same text defines nothing, so recording a shadow there would make
    // the replay hide the real program the shell executes.
    // `name() { … }` — shell-quote は括弧を演算子として報告するので、見出しは生のセグメント上で認識する。
    // 本体は後でその名前が使われた場所で実行され、記録した形はその代わりとなる。`alias`/関数定義は bash
    // の意味論で、Windows レーンでは同じテキストは何も定義しないので、そこで影（shadow）を記録すると
    // 再生処理がシェルの実行する本物のプログラムを隠してしまう。
    // 【補足】関数定義は splitCommands() により `f() { a; b; }` が複数セグメントに分かれるため、
    // insideDefinition / definitionBody で `}` を含むセグメントまで本体を連結していく。
    const functionHeader = windowsNative
      ? null
      : (/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*\)/.exec(segment) ??
        // The `function NAME` keyword form, with the `()` optional.
        // `function NAME` キーワード形式（`()` は省略可）。
        /^\s*function\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(segment));
    if (functionHeader) {
      insideDefinition = functionHeader[1]!;
      // Start the body at the first `{`; the header before it is not code.
      // 本体は最初の `{` から始める。その前の見出しはコードではない。
      const braceAt = segment.indexOf('{');
      definitionBody = braceAt >= 0 ? segment.slice(braceAt + 1) : '';
    } else if (insideDefinition !== undefined) {
      definitionBody += `\n${segment}`;
    }
    if (insideDefinition !== undefined) {
      if (segment.includes('}')) {
        // Record the whole body so a later call replays it — a `-C <outside>`
        // or a `cd` inside it is then seen, not just the name.
        // 本体全体を記録して後の呼び出しで再生する — こうすれば名前だけでなく、本体内の `-C <外>` や `cd` も見える。
        const closeAt = definitionBody.lastIndexOf('}');
        const body = (
          closeAt >= 0 ? definitionBody.slice(0, closeAt) : definitionBody
        ).trim();
        if (body.length > 0 && !pipeComponent) {
          definedBodies.set(insideDefinition, { body, alias: false });
        }
        insideDefinition = undefined;
      }
      continue;
    }

    // A substitution body executes before the command it is embedded in, in a
    // subshell of the current directory, so its cwd changes do not escape it.
    // 置換の本体は埋め込まれたコマンドより前に、現在のディレクトリのサブシェルで実行されるので、その
    // cwd の変更は外へ漏れない。
    for (const body of substitutions!) {
      if (depth >= MAX_PAYLOAD_RECURSION_DEPTH) {
        return { denial: denyDynamicRelocation(), cwdAfter: trackedCwd };
      }
      const nested = await evaluateCommandWithCwd(
        body,
        trackedCwd,
        entryCwd,
        activeContext(),
        depth + 1,
        // A substitution runs in a subshell: it inherits the variables, the
        // option state and the definitions, but its own changes die with it,
        // so it gets copies and nothing is merged back.
        // 置換はサブシェルで実行される: 変数・オプション状態・定義は継承するが、自身の変更はそこで消えるので、
        // コピーを渡し、何もマージし戻さない。
        {
          relink: scope.relink,
          locals: new Map(shellLocals),
          exportedNames: new Set(exportedNames),
          allExport,
          definedBodies: new Map(definedBodies),
          gitShapedNames: new Set(gitShapedNames),
          // A subshell inherits `export -f` functions too; copy so its own
          // definitions and removals die with it.
          // サブシェルは `export -f` 関数も継承する。コピーを渡して、その中での定義や削除がそこで消えるようにする。
          exportedFunctions: new Set(exportedFunctions),
        },
      );
      if (nested.denial) {
        return { denial: nested.denial, cwdAfter: trackedCwd };
      }
    }
    // 【補足】run ごとのループ。run の深さ（runDepth）が増えたらサブシェルに入ったとして状態を退避し、
    // 減ったら復元する。
    for (const { tokens: run, depth: runDepth } of runs) {
      while (runDepth > subshellDepth) {
        subshellCwds.push(snapshotShellState());
        subshellDepth++;
      }
      while (runDepth < subshellDepth) {
        // Leaving `( … )`: everything the subshell changed dies with it —
        // its cwd, its exports and its shell-local variables.
        // `( … )` から出る: サブシェルが変えたものはすべてそこで消える — cwd、export、シェルローカル変数。
        restoreShellState(subshellCwds.pop());
        subshellDepth--;
      }
      // A removal builtin (`unset`/`unalias`/`export -n`) retracts a shadow,
      // but deciding exactly which name it drops is general shell semantics
      // this guard does not model: `unset NAME` removes a same-name variable
      // before the function, `enable -n unset` turns the builtin into a no-op,
      // a `command`/`builtin` prefix or a `( … )` subshell changes what runs,
      // and fused flag clusters (`-nf`) hide the mode. Whenever a removal
      // could retract a name we track as a shadow, fail closed rather than
      // trust a now-doubtful replay of the harmless body.
      // Bash strips redirections from argv, so skip redirect/fd operands the
      // same way `readProgramWord` does before (and between) `command`/
      // `builtin` prefixes — otherwise a leading `2>/dev/null` hides the
      // `command unset` that really removes the shadow.
      //
      // 日本語
      // 削除系の組み込みコマンド（`unset`/`unalias`/`export -n`）は影（shadow = 記録済みの関数/エイリアス
      // 定義）を取り消すが、どの名前を正確に削除するかの判定はこのガードがモデル化しない一般的なシェルの
      // 意味論に属する: `unset NAME` は関数より先に同名の変数を消し、`enable -n unset` はその組み込みを
      // 無効化し、`command`/`builtin` 接頭辞や `( … )` サブシェルは実行されるものを変え、まとめ書きの
      // フラグ（`-nf`）はモードを隠す。追跡中の影を取り消しうる削除があれば、もはや疑わしい無害な本体の
      // 再生を信用せず fail closed にする。
      // bash は argv からリダイレクトを取り除くので、`command`/`builtin` 接頭辞の前（とその間）にある
      // リダイレクト/fd オペランドを `readProgramWord` と同じように読み飛ばす — そうしないと先頭の
      // `2>/dev/null` が、実際に影を消す `command unset` を隠してしまう。
      let removalStart = 0;
      const skipRedirectOperands = (): void => {
        while (
          removalStart < run.length &&
          (run[removalStart]!.redirect || run[removalStart]!.ambiguousFd)
        ) {
          removalStart++;
        }
      };
      skipRedirectOperands();
      let hasCommandPrefix = false;
      while (
        removalStart < run.length &&
        (run[removalStart]!.text === 'command' ||
          run[removalStart]!.text === 'builtin')
      ) {
        // Bash resolves a function before the `command`/`builtin` builtin, so
        // a shadowed prefix word runs its own body — leave it for the shadow
        // dispatch rather than treating it as a bypass to the real builtin.
        // bash は `command`/`builtin` 組み込みより先に関数を解決するので、影で覆われた接頭辞の語は自身の
        // 本体を実行する — 本物の組み込みへのバイパスとして扱わず、影の分岐処理に任せる。
        if (definedBodies.has(run[removalStart]!.text)) break;
        hasCommandPrefix = true;
        removalStart++;
        while (
          removalStart < run.length &&
          (run[removalStart]!.text.startsWith('-') ||
            run[removalStart]!.redirect ||
            run[removalStart]!.ambiguousFd)
        ) {
          removalStart++;
        }
      }
      const removalTokens = run.slice(removalStart);
      const removalProgram = readProgramWord(removalTokens);
      // A function shadowing `unset`/`unalias`/`export` runs its body instead
      // of the builtin (unless `command`/`builtin` bypassed the lookup), so
      // let the normal shadow dispatch replay it rather than treating the run
      // as a builtin removal that changes nothing.
      // `unset`/`unalias`/`export` を覆い隠す関数は（`command`/`builtin` で検索を迂回しない限り）組み込みの
      // 代わりにその本体を実行するので、何も変えない組み込みの削除として扱わず、通常の影の分岐処理で再生させる。
      const shadowedBuiltin =
        !hasCommandPrefix &&
        removalProgram !== undefined &&
        definedBodies.has(removalProgram);
      const isRemoval =
        !shadowedBuiltin &&
        (removalProgram === 'unset' ||
          removalProgram === 'unalias' ||
          (removalProgram === 'export' &&
            removalTokens.some((token) => /^-[A-Za-z]*n/.test(token.text))));
      if (isRemoval) {
        const clearsAll = removalTokens.some((token) =>
          /^-[A-Za-z]*a/.test(token.text),
        );
        const touchesShadow = (name: string): boolean =>
          definedBodies.has(name) ||
          gitShapedNames.has(name) ||
          exportedFunctions.has(name);
        const anyShadow =
          definedBodies.size > 0 ||
          gitShapedNames.size > 0 ||
          exportedFunctions.size > 0;
        const retractsShadow =
          (clearsAll && anyShadow) ||
          removalTokens
            .slice(1)
            .some(
              (token) =>
                !token.text.startsWith('-') &&
                (token.dynamic || touchesShadow(token.text)),
            );
        if (retractsShadow) {
          return {
            denial: { allowed: false, reason: SHADOW_REMOVAL_DENIAL },
            cwdAfter: trackedCwd,
          };
        }
        // `unset NAME` / `unset -v NAME` drops a tracked variable, so a later
        // `$NAME` must stop expanding to its stale value — bash leaves it empty
        // (an unresolved reference the guard then fails closed on). `unset -f`
        // is functions-only and leaves variables intact.
        // `unset NAME` / `unset -v NAME` は追跡中の変数を削除するので、以降の `$NAME` は古い値への展開を
        // やめなければならない — bash では空になる（その後ガードが fail closed にする未解決参照）。
        // `unset -f` は関数専用で、変数はそのまま残す。
        if (
          removalProgram === 'unset' &&
          !removalTokens.some((token) => token.text === '-f')
        ) {
          for (const token of removalTokens.slice(1)) {
            if (!token.text.startsWith('-')) shellLocals.delete(token.text);
          }
        }
        // Any other removal that names only untracked state is a genuine no-op.
        // 追跡外の状態だけを指すその他の削除は、本当に何もしない操作。
        continue;
      }
      // A recorded function shadows a builtin or the git program, and bash
      // resolves it before either. `command`/`builtin` name a different
      // program word, so they bypass this naturally.
      // 記録された関数は組み込みコマンドや git プログラムを覆い隠し、bash はどちらよりも先にそれを解決する。
      // `command`/`builtin` は別のプログラム名になるので、自然にこれを迂回する。
      const invoked = readProgramWord(run);
      if (
        invoked !== undefined &&
        definedBodies.has(invoked) &&
        readFunctionName(run) === undefined &&
        readAliasDefinitions(run).length === 0
      ) {
        const denial = await invokeDefinedBody(invoked, run);
        if (denial) return { denial, cwdAfter: trackedCwd };
        continue;
      }
      // 【補足】ここから analyzeRun() の分類結果に応じた処理。switch の各 case 内では TypeScript が
      // analysis の型を該当するユニオン要素に絞り込む（narrowing）ので、analysis.target 等に安全にアクセスできる。
      const analysis = analyzeRun(run, platformNow);
      switch (analysis.kind) {
        case 'cd': {
          const target =
            analysis.target === undefined
              ? undefined
              : expandShellLocals(analysis.target, shellLocals);
          if (analysis.variant === 'popd' || target === undefined) {
            // `popd`, bare `cd` ($HOME), and dir-stack rotations land the
            // shell somewhere the daemon cannot resolve statically.
            // `popd`、引数無しの `cd`（$HOME へ）、ディレクトリスタックの回転は、デーモンが静的に解決できない
            // 場所へシェルを移動させる。
            // 【補足】trackedCwd = undefined は「現在地不明」を表し、以後の git は（絶対パスの `-C` で
            // 境界内を指す場合などを除き）evaluateGitInvocation() で拒否側に倒れる。
            trackedCwd = undefined;
            break;
          }
          if (isDynamicPathValue(target)) {
            trackedCwd = undefined;
            break;
          }
          if (analysis.physical) {
            // `cd -P` resolves each component through its symlinks, so
            // `link/..` is the parent of the symlink's real target rather
            // than the directory the link sits in.
            // `cd -P` は各要素をシンボリックリンク越しに解決するので、`link/..` はリンクが置かれた
            // ディレクトリではなく、リンクの実体の親になる。
            trackedCwd =
              trackedCwd === undefined && !path.isAbsolute(target.text)
                ? undefined
                : await resolvePhysicalPath(trackedCwd ?? '', target.text);
            break;
          }
          if (path.isAbsolute(target.text)) {
            trackedCwd = target.text;
            break;
          }
          trackedCwd =
            trackedCwd === undefined
              ? undefined
              : path.resolve(trackedCwd, target.text);
          break;
        }
        case 'payload': {
          if (depth >= MAX_PAYLOAD_RECURSION_DEPTH) {
            return { denial: denyDynamicRelocation(), cwdAfter: trackedCwd };
          }
          const inherited = activeContext();
          const ambient: GuardEvaluationContext = {
            canonicalEffectiveCwd: inherited.canonicalEffectiveCwd,
            ambientRelocations: [
              ...inherited.ambientRelocations,
              ...analysis.state.relocations,
            ],
            ambientUnresolved:
              inherited.ambientUnresolved || analysis.state.unresolved,
          };
          // The payload keeps the outermost run's entry cwd as its
          // containment basis: re-basing it to the tracked cwd would let a
          // preceding `cd` disappear inside the wrapper.
          // ペイロードは最外側の run の開始 cwd（entryCwd）を包含判定の基準として保持する: 追跡中の cwd に
          // 基準を付け替えると、先行する `cd` がラッパーの中で見えなくなってしまう。
          const nested = await evaluateCommandWithCwd(
            analysis.payload,
            trackedCwd,
            entryCwd,
            ambient,
            depth + 1,
            {
              relink: scope.relink,
              // `eval` runs in this very shell, so it sees these variables
              // and the export attributes; a `sh -c` subprocess inherits only
              // exported ones.
              // `eval` はまさにこのシェルで実行されるので、これらの変数と export 属性が見える。`sh -c` の
              // 子プロセスはエクスポートされたものだけを継承する。
              // 【補足】`...(条件 ? {...} : {})` はスプレッド構文で、条件に応じてプロパティを追加する書き方。
              ...(analysis.propagatesCwd
                ? {
                    locals: shellLocals,
                    exportedNames,
                    allExport,
                    definedBodies,
                    gitShapedNames,
                    exportedFunctions,
                  }
                : analysis.importsExportedFunctions
                  ? {
                      // Only bash imports `export -f` functions. A `-c`
                      // subprocess is a separate process: copy the set so a
                      // child `unset -f` cannot retract the parent's exports,
                      // and drop any function whose `BASH_FUNC_*` entry an
                      // `env -u` stripped before the child started.
                      // `export -f` 関数を取り込むのは bash だけ。`-c` の子プロセスは別プロセスなので、集合を
                      // コピーして子の `unset -f` が親のエクスポートを取り消せないようにし、子の起動前に
                      // `env -u` で `BASH_FUNC_*` エントリが除かれた関数は落とす。
                      definedBodies: new Map(
                        [...definedBodies].filter(
                          ([name]) =>
                            exportedFunctions.has(name) &&
                            !envUnsetRemovesFunction(name, analysis.state),
                        ),
                      ),
                      exportedFunctions: new Set(
                        [...exportedFunctions].filter(
                          (name) =>
                            !envUnsetRemovesFunction(name, analysis.state),
                        ),
                      ),
                    }
                  : {}),
            },
          );
          if (nested.denial) {
            return { denial: nested.denial, cwdAfter: trackedCwd };
          }
          if (analysis.propagatesCwd) {
            // `eval` runs in the current shell, so everything it changed —
            // the cwd, exported relocations and `set -a` — outlives it.
            // `eval` は現在のシェルで実行されるので、それが変えたものすべて — cwd、エクスポートされた
            // 移動指定、`set -a` — が eval の後も残る。
            trackedCwd = nested.cwdAfter;
            if (nested.exportedAfter) {
              exported.relocations.push(...nested.exportedAfter.relocations);
              if (nested.exportedAfter.unresolved) exported.unresolved = true;
            }
            if (nested.allExportAfter !== undefined) {
              allExport = nested.allExportAfter;
            }
            for (const [key, token] of nested.shellLocalsAfter ?? []) {
              shellLocals.set(key, token);
            }
          }
          break;
        }
        case 'git': {
          const invocation = readGitInvocation(analysis.tokens);
          // A path this command relinked defeats a containment check made
          // afterwards. A relinked `.git` redirects discovery for every later
          // command; otherwise only a run that resolves one of those very
          // paths is affected, so `mv old new && git add -A` stays allowed.
          // このコマンドが付け替えたパスは、その後に行う包含チェックを無効にする。付け替えられた `.git` は
          // 以降すべてのコマンドの探索をリダイレクトする。それ以外の場合は、まさにそれらのパスを解決する
          // run だけが影響を受けるので、`mv old new && git add -A` は許可されたまま。
          const resolvedRelocations = [
            ...invocation.cwdTargets,
            ...invocation.gitDirTargets,
            ...invocation.workTreeTargets,
          ].map((target) =>
            trackedCwd === undefined
              ? target.text
              : path.resolve(trackedCwd, target.text),
          );
          if (trackedCwd !== undefined && trackedCwd !== entryCwd) {
            resolvedRelocations.push(trackedCwd);
          }
          if (
            scope.relink.gitDir ||
            resolvedRelocations.some((target) =>
              relinkedTargets.some(
                (relinked) =>
                  target === relinked ||
                  isWithinRoot(target, relinked) ||
                  isWithinRoot(relinked, target),
              ),
            )
          ) {
            return {
              denial: denyDynamicRelocation(),
              cwdAfter: trackedCwd,
            };
          }
          const denial = await evaluateGitInvocation(
            invocation,
            analysis.state,
            trackedCwd,
            entryCwd,
            activeContext(),
          );
          if (denial) return { denial, cwdAfter: trackedCwd };
          break;
        }
        case 'dynamic-program': {
          const inherited = activeContext();
          const expanded = analysis.rest.map((token) =>
            expandShellLocals(token, shellLocals),
          );
          // The program word is unreadable, so it may be `ln`: record its
          // operands as possibly re-pointed. A `.git` among them redirects
          // discovery for everything after it; an ordinary one still has to
          // be recorded, or a later `git -C <that path>` is validated against
          // what the path pointed at before the command replaced it.
          // プログラム名が読めないので `ln` かもしれない: そのオペランドを向け直された可能性があるものとして
          // 記録する。その中の `.git` は以降すべての探索をリダイレクトする。普通のオペランドも記録しなければ、
          // 後の `git -C <そのパス>` が、コマンドで置き換えられる前にそのパスが指していた先に対して検証されてしまう。
          for (const operand of expanded) {
            if (operand.text.startsWith('-') || operand.dynamic) continue;
            if (trackedCwd === undefined) {
              scope.relink.gitDir = true;
              continue;
            }
            const resolved = path.resolve(trackedCwd, operand.text);
            if (path.basename(resolved) === '.git') scope.relink.gitDir = true;
            else relinkedTargets.push(resolved);
          }
          if (
            analysis.state.unresolved ||
            analysis.state.relocations.length > 0 ||
            inherited.ambientUnresolved ||
            inherited.ambientRelocations.length > 0 ||
            hasGitRelocationMarker(expanded) ||
            expanded.some((token) =>
              TEXT_RELOCATION_MARKER_PATTERN.test(token.text),
            )
          ) {
            return { denial: denyDynamicRelocation(), cwdAfter: trackedCwd };
          }
          // A program word the daemon cannot read is at least as opaque as an
          // unrecognized one, so it answers to the same containment rule —
          // and when the shell has already left the boundary, an unreadable
          // program word is undecidable rather than harmless.
          // デーモンが読めないプログラム名は、少なくとも未知のプログラム名と同じくらい不透明なので、同じ包含
          // 規則に従う — さらにシェルがすでに境界外へ出ている場合、読めないプログラム名は無害ではなく判定不能。
          if (
            trackedCwd === undefined ||
            !isWithinRoot(
              await realpathNearestExistingAsync(trackedCwd),
              inherited.canonicalEffectiveCwd,
            )
          ) {
            return { denial: denyDynamicRelocation(), cwdAfter: trackedCwd };
          }
          const denial = await evaluateUnrecognizedRun(
            expanded,
            analysis.state,
            trackedCwd,
            inherited,
            scope.relink,
          );
          if (denial) return { denial, cwdAfter: trackedCwd };
          break;
        }
        case 'undecidable':
          return {
            denial: { allowed: false, reason: UNDECIDABLE_PAYLOAD_DENIAL },
            cwdAfter: trackedCwd,
          };
        case 'export': {
          exported.relocations.push(...analysis.state.relocations);
          if (analysis.state.unresolved) exported.unresolved = true;
          if (analysis.operands.some((op) => op.text === '-f')) {
            for (const op of analysis.operands) {
              if (!op.text.startsWith('-') && !op.dynamic) {
                exportedFunctions.add(op.text);
              }
            }
          }
          // `export GIT_DIR` with no `=` exports whatever an earlier
          // shell-local assignment left in that name — and, because the
          // export *attribute* sticks to the name, whatever a later one puts
          // there as well.
          // `=` の無い `export GIT_DIR` は、以前のシェルローカル代入がその名前に残した値をエクスポートする —
          // さらに export *属性* は名前に付くので、後の代入が入れる値もエクスポートされる。
          for (const operand of analysis.operands) {
            if (leadingEnvAssignmentKey(operand.text) !== null) continue;
            if (operand.dynamic) {
              // `export $NAME` can promote any assignment made earlier.
              // `export $NAME` は以前に行われたどの代入でも昇格させうる。
              exported.unresolved = true;
              continue;
            }
            const pending = shellLocals.get(operand.text);
            if (pending) recordEnvAssignment(pending, exported);
            if (
              GIT_DIR_ENV_KEYS.has(operand.text) ||
              GIT_WORK_TREE_ENV_KEYS.has(operand.text) ||
              GIT_UNRESOLVABLE_ENV_KEYS.has(operand.text) ||
              GIT_PROGRAM_ENV_KEYS.has(operand.text)
            ) {
              exportedNames.add(operand.text);
            }
          }
          const denial = await evaluateUnrecognizedRun(
            run,
            analysis.state,
            trackedCwd,
            activeContext(),
            scope.relink,
          );
          if (denial) return { denial, cwdAfter: trackedCwd };
          break;
        }
        case 'all-export':
          allExport = true;
          // A leading `GIT_DIR=… set -a` still made that assignment; it is
          // shell-local for now, promoted the moment allexport is on.
          // 先頭の `GIT_DIR=… set -a` もその代入は行っている。今はシェルローカルだが、allexport が有効に
          // なった瞬間に昇格する。
          exported.relocations.push(...analysis.state.relocations);
          if (analysis.state.unresolved) exported.unresolved = true;
          break;
        case 'all-export-off':
          allExport = false;
          break;
        case 'other': {
          // `alias name=body …` / `name() { body }` — record, don't execute.
          // `alias name=body …` / `name() { body }` — 記録するだけで実行はしない。
          const aliasDefinitions = windowsNative
            ? []
            : readAliasDefinitions(run);
          if (aliasDefinitions.length > 0) {
            for (const definition of aliasDefinitions) {
              definedBodies.set(definition.name, {
                body: definition.body,
                alias: true,
              });
            }
            break;
          }
          const definition = windowsNative ? undefined : readDefinition(run);
          if (definition) {
            definedBodies.set(definition.name, {
              body: definition.body,
              alias: false,
            });
            break;
          }
          const programToken = readProgramWord(run);
          const definitionName = windowsNative
            ? undefined
            : readFunctionName(run);
          if (definitionName) {
            if (run.some((token) => GIT_WORD_PATTERN.test(token.text))) {
              gitShapedNames.add(definitionName);
            }
            break;
          }
          if (programToken !== undefined && gitShapedNames.has(programToken)) {
            const denial = await evaluateUnrecognizedRun(
              [
                { text: programToken, dynamic: false },
                { text: 'git', dynamic: false },
              ],
              analysis.state,
              trackedCwd,
              activeContext(),
              scope.relink,
            );
            if (denial) return { denial, cwdAfter: trackedCwd };
            break;
          }
          if (programToken !== undefined && definedBodies.has(programToken)) {
            const denial = await invokeDefinedBody(programToken, run);
            if (denial) return { denial, cwdAfter: trackedCwd };
            break;
          }
          if (
            run.some((t) => PATH_EXTRACTING_PROGRAMS.has(executableBaseName(t)))
          ) {
            // An archive can place a symlink anywhere below the extraction
            // directory, so a later relocation resolving into it is suspect.
            // A path-less run that merely discovers a repository from an
            // extracted `.git` is a TOCTOU (the archive is unpacked after
            // this decision) and is left to the same limitation as the
            // symlink race rather than denying every `tar && git commit`.
            // アーカイブは展開先ディレクトリ配下のどこにでもシンボリックリンクを置けるので、その中へ解決
            // される後続の移動指定は疑わしい。展開された `.git` からリポジトリを探すだけのパス指定無しの
            // run は TOCTOU（判定の後でアーカイブが展開される）であり、`tar && git commit` を一律拒否する
            // 代わりに、シンボリックリンクの競合と同じ制約として残している。
            if (trackedCwd !== undefined) relinkedTargets.push(trackedCwd);
          }
          const relinkPrograms =
            platformNow === 'win32'
              ? WIN32_PATH_RELINKING_PROGRAMS
              : PATH_RELINKING_PROGRAMS;
          // Wrappers and leading assignments (`env ln …`, `X=1 ln …`) keep
          // the relinking program out of run[0], so find it in the whole
          // run — but skip ONLY that token: a relink destination may itself
          // be named like a relink program (`mv <outside> copy`), and the
          // destination is exactly the path a later containment proof
          // checks.
          // ラッパーや先頭の代入（`env ln …`、`X=1 ln …`）があると付け替えプログラムは run[0] に来ないので、
          // run 全体から探す — ただし飛ばすのは「そのトークンだけ」: 付け替え先自体が付け替えプログラムと
          // 同じ名前（`mv <外> copy`）でありうるし、その付け替え先こそが後の包含証明で検査されるパスだから。
          const relinkProgramIndex = run.findIndex(
            (t) =>
              !t.redirect &&
              !t.ambiguousFd &&
              relinkPrograms.has(executableBaseName(t)),
          );
          if (relinkProgramIndex >= 0) {
            for (const [operandIndex, operand] of run.entries()) {
              if (operandIndex === relinkProgramIndex) continue;
              if (operand.redirect || operand.ambiguousFd) continue;
              if (operand.text.startsWith('-')) continue;
              // `/E`, `/MIR` — Windows program switches are never paths on
              // the windows-native lanes. The Git-Bash lane keeps `/…`
              // operands: there they are POSIX paths.
              // `/E`、`/MIR` — Windows ネイティブのレーンでは Windows プログラムのスイッチは決してパスではない。
              // Git Bash レーンでは `/…` のオペランドを残す: そこでは POSIX パスだから。
              if (windowsNative && operand.text.startsWith('/')) continue;
              if (operand.dynamic || trackedCwd === undefined) {
                scope.relink.gitDir = true;
                continue;
              }
              const resolved = path.resolve(trackedCwd, operand.text);
              relinkedTargets.push(resolved);
              if (path.basename(resolved) === '.git')
                scope.relink.gitDir = true;
            }
          }
          if (analysis.assignmentsOnly) {
            if (allExport) {
              // `set -a` turned this shell-local assignment into an exported
              // one straight away.
              // `set -a` により、このシェルローカル代入はただちにエクスポートされたものになった。
              exported.relocations.push(...analysis.state.relocations);
              if (analysis.state.unresolved) exported.unresolved = true;
            } else {
              for (const token of run) {
                const key = leadingEnvAssignmentKey(token.text);
                if (key === null) continue;
                if (exportedNames.has(key)) {
                  recordEnvAssignment(token, exported);
                  continue;
                }
                const previous = shellLocals.get(key);
                if (!isAppendAssignment(token.text) || previous === undefined) {
                  shellLocals.set(key, token);
                  continue;
                }
                // `X+=…` appends: keep the accumulated value so a later `$X`
                // expands to what the shell would run.
                // `X+=…` は追記: 蓄積した値を保持し、後の `$X` がシェルの実行するものへ展開されるようにする。
                shellLocals.set(key, {
                  text:
                    previous.text +
                    token.text.slice(token.text.indexOf('=') + 1),
                  dynamic: previous.dynamic || token.dynamic,
                });
              }
            }
          }
          const denial = await evaluateUnrecognizedRun(
            run,
            analysis.state,
            trackedCwd,
            activeContext(),
            scope.relink,
          );
          if (denial) return { denial, cwdAfter: trackedCwd };
          break;
        }
        default: {
          // 【補足】網羅性チェック（exhaustiveness check）。RunAnalysis に新しい kind を追加して case を
          // 書き忘れると、analysis が never 型にならずコンパイルエラーになる。
          const exhaustive: never = analysis;
          void exhaustive;
          break;
        }
      }
    }
    // The tokenizer's closing depth is authoritative for what this segment
    // did with parentheses: `(cd <outside>)` opens and closes within it, so
    // the subshell's cwd must not survive into the next segment.
    // このセグメントが括弧で何をしたかについては、トークナイザーの終了時の深さが正となる: `(cd <外>)` は
    // その中で開いて閉じるので、サブシェルの cwd が次のセグメントに残ってはならない。
    while (tokenized!.endDepth < subshellDepth) {
      restoreShellState(subshellCwds.pop());
      subshellDepth--;
    }
    while (tokenized!.endDepth > subshellDepth) {
      subshellCwds.push(snapshotShellState());
      subshellDepth++;
    }
    // Both sides of a pipe run in their own subshell, so whatever this
    // segment did to the shell's directory dies with it.
    // パイプの両側はそれぞれ独自のサブシェルで実行されるので、このセグメントがシェルのディレクトリに
    // 対して行ったことはそこで消える。
    if (pipeComponent) {
      // A subshell keeps nothing: its cwd, option state, definitions,
      // exports and variables all die with it.
      // サブシェルは何も残さない: cwd、オプション状態、定義、export、変数はすべてそこで消える。
      // 【補足】Map/Set は参照共有されている（scope 経由で親や eval と共有）ため、新しいオブジェクトに
      // 差し替えるのではなく clear() してから中身を戻している。
      trackedCwd = cwdBeforeSegment;
      allExport = allExportBefore;
      definedBodies.clear();
      for (const [k, v] of definedBodiesBefore!) definedBodies.set(k, v);
      gitShapedNames.clear();
      for (const k of gitShapedNamesBefore!) gitShapedNames.add(k);
      exportedNames.clear();
      for (const k of exportedNamesBefore!) exportedNames.add(k);
      exportedFunctions.clear();
      for (const k of exportedFunctionsBefore!) exportedFunctions.add(k);
      shellLocals.clear();
      for (const [k, v] of shellLocalsBefore!) shellLocals.set(k, v);
      exported.relocations.length = 0;
      exported.relocations.push(...exportedBefore!.relocations);
      exported.unresolved = exportedBefore!.unresolved;
    }
  }
  return {
    cwdAfter: trackedCwd,
    exportedAfter: exported,
    allExportAfter: allExport,
    shellLocalsAfter: shellLocals,
  };
}

// 【補足】組み込みガードの入口。1 回のツール呼び出しについて許可/拒否を返す。
// 手順:
//   1. シェル実行系ツール（run_shell_command / monitor）以外、command が文字列でない、SSH ワークスペース
//      の場合は対象外として許可
//   2. セッションの作業ディレクトリと、子（サブエージェント）が報告する実行ディレクトリ（invocationCwd）
//      から、包含判定の境界 canonicalEffectiveCwd を確定する（検証できなければ拒否）
//   3. 通常の権限確認を通過済みで境界がセッション自身なら許可（二重チェック不要）
//   4. モデル指定の `directory` 引数が境界内か確認し、evaluateCommandWithCwd() でコマンド全体を評価
// createDaemonToolGuard() から呼ばれる。
async function evaluateBuiltInGuard(
  request: TrustedDaemonToolGuardRequest,
): Promise<ExternalToolGuardPrepareResult> {
  if (!SHELL_EXECUTING_TOOLS.has(request.toolName)) return { allowed: true };
  const command = request.arguments['command'];
  if (typeof command !== 'string') return { allowed: true };
  // SSH tools execute against a different filesystem. The trusted anchor
  // identifies that runtime; the local worktree boundary cannot validate it.
  // SSH ツールは別のファイルシステムに対して実行される。信頼できるアンカー（effectiveCwd）がその実行環境を
  // 識別するが、ローカルの worktree 境界ではそれを検証できない。
  if (readSshWorkspace(request.effectiveCwd)) return { allowed: true };

  const sessionCwd = await realpathNearestExistingAsync(request.effectiveCwd);

  // A sub-agent pinned to a worktree (`working_dir`, or `isolation`, which
  // rebinds the child Config's cwd surfaces) executes there while reporting
  // the parent session id, so the session's own directory is not where the
  // command runs. The child reports that directory; it is untrusted, so it is
  // only accepted where the daemon can verify it from state it owns: inside
  // the session's effective working directory, or inside the worktree tree
  // this very session owns (`GitWorktreeService.getWorktreesDir(sessionId)`).
  // Anywhere else the scope cannot be established and the call fails closed —
  // and the accepted directory becomes the boundary, so an isolated sub-agent
  // is contained to its own worktree rather than to its parent's checkout.
  //
  // 日本語
  // worktree に固定されたサブエージェント（`working_dir`、または子の Config の cwd 系を付け替える
  // `isolation`）は、親セッションの ID を報告しながらそこで実行されるので、セッション自身のディレクトリは
  // コマンドが実行される場所ではない。子はそのディレクトリを報告するが、それは信頼できないので、デーモンが
  // 自身の持つ状態から検証できる場所でのみ受け入れる: セッションの実効作業ディレクトリの内側か、まさに
  // このセッションが所有する worktree ツリー（`GitWorktreeService.getWorktreesDir(sessionId)`）の内側。
  // それ以外ではスコープを確立できず fail closed になる — そして受け入れたディレクトリが境界になるので、
  // 隔離されたサブエージェントは親のチェックアウトではなく自身の worktree に閉じ込められる。
  let canonicalEffectiveCwd = sessionCwd;
  const reportedCwd = request.invocationCwd;
  if (typeof reportedCwd === 'string' && reportedCwd.length > 0) {
    const canonicalReported = await realpathNearestExistingAsync(reportedCwd);
    if (isWithinRoot(canonicalReported, sessionCwd)) {
      // `AgentTool` with `isolation: 'worktree'` provisions under
      // `<projectRoot>/.qwen/worktrees/`, which is inside the session — so
      // "inside" is not enough to leave the boundary alone. A reported
      // directory that is a checkout root in its own right is the sub-agent's
      // worktree, and containing it there is what stops one sub-agent from
      // reaching into a sibling's. An ordinary subdirectory resolves to the
      // session's own repository and changes nothing.
      // `isolation: 'worktree'` 付きの `AgentTool` は `<projectRoot>/.qwen/worktrees/` 配下に worktree を
      // 用意し、それはセッションの内側にある — したがって「内側にある」だけでは境界をそのままにしておく理由に
      // ならない。報告されたディレクトリがそれ自体チェックアウトのルートであれば、それはサブエージェントの
      // worktree であり、そこに閉じ込めることで、あるサブエージェントが兄弟の worktree に手を出すのを防ぐ。
      // 普通のサブディレクトリはセッション自身のリポジトリに解決され、何も変わらない。
      if (canonicalReported !== sessionCwd) {
        let discovered: string | undefined;
        try {
          discovered = await resolveDiscoveredRepository(
            canonicalReported,
            sessionCwd,
          );
        } catch {
          return denyTarget(
            UNVERIFIABLE_SCOPE_DENIAL_PREFIX,
            canonicalReported,
            UNVERIFIABLE_SCOPE_DENIAL_HINT,
          );
        }
        if (
          discovered !== undefined &&
          (await realpathNearestExistingAsync(discovered)) === canonicalReported
        ) {
          canonicalEffectiveCwd = canonicalReported;
        }
      }
    } else {
      const ownedWorktrees = await realpathNearestExistingAsync(
        GitWorktreeService.getWorktreesDir(request.sessionId),
      );
      if (!isWithinRoot(canonicalReported, ownedWorktrees)) {
        return denyTarget(
          UNVERIFIABLE_SCOPE_DENIAL_PREFIX,
          canonicalReported,
          UNVERIFIABLE_SCOPE_DENIAL_HINT,
        );
      }
      canonicalEffectiveCwd = canonicalReported;
    }
  }

  // Normal tool permission already admitted this call, so the session's own
  // directory needs no second containment check: whoever admitted it saw the
  // command. Keep the fallback check for speculative calls that never run
  // that flow, and for a sub-agent pinned to its own worktree — the boundary
  // established above is what keeps it out of its siblings and the parent
  // checkout, and nothing in the permission flow re-establishes it.
  // 通常のツール権限確認がすでにこの呼び出しを許可しているので、セッション自身のディレクトリには
  // 2 回目の包含チェックは不要: 許可した者はコマンドを見ている。その流れを通らない投機的な（speculative）
  // 呼び出しと、自身の worktree に固定されたサブエージェントのためにはフォールバックのチェックを残す —
  // 上で確立した境界こそが兄弟や親のチェックアウトからそれを締め出すものであり、権限確認の流れの中に
  // それを再確立するものは無いから。
  if (
    request.permissionChecked === true &&
    canonicalEffectiveCwd === sessionCwd
  ) {
    return { allowed: true };
  }

  // A model-supplied `directory` becomes the containment basis, so it must
  // itself stay inside the effective working directory before it is trusted.
  // モデルが指定した `directory` は包含判定の基準になるので、信用する前にそれ自体が実効作業ディレクトリの
  // 内側に留まっていなければならない。
  let startDirectory = canonicalEffectiveCwd;
  const startDirectoryValue = request.arguments['directory'];
  if (typeof startDirectoryValue === 'string') {
    startDirectory = await realpathNearestExistingAsync(
      path.resolve(canonicalEffectiveCwd, startDirectoryValue),
    );
    if (!isWithinRoot(startDirectory, canonicalEffectiveCwd)) {
      return denyTarget(OUTSIDE_TARGET_DENIAL_PREFIX, startDirectory);
    }
  }

  const { denial } = await evaluateCommandWithCwd(
    command,
    startDirectory,
    startDirectory,
    {
      canonicalEffectiveCwd,
      ambientRelocations: [],
      ambientUnresolved: false,
    },
    0,
  );
  return denial ?? { allowed: true };
}

// 【補足】このファイルの公開エントリポイント。デーモン（run-qwen-serve.ts）が ACP 子プロセスに渡す
// ツールガードハンドラを作る。高階関数（関数を返す関数）で、返されたハンドラはツール呼び出しごとに
// 呼ばれる。判定順序:
//   1. effectiveCwd が無ければ例外（デーモンが信頼できる文脈を付与していない = 呼び出し経路の誤り）
//   2. 組み込みガード（evaluateBuiltInGuard）で拒否されれば即拒否。外部ガードが無ければその結果を返す
//   3. promptId が無い（プロンプトに紐付かない）呼び出しは外部プロバイダーに問い合わせられないので拒否
//   4. 入れ子・委譲エージェント系ツールは外部ガード v1 非対応のため拒否
//   5. それ以外は外部ガード（externalGuard）の判定に委ねる
export function createDaemonToolGuard(
  externalGuard?: ExternalToolGuardHandler,
): ExternalToolGuardHandler {
  return async (request) => {
    const trusted = request as TrustedDaemonToolGuardRequest;
    if (typeof trusted.effectiveCwd !== 'string') {
      throw new Error('Daemon tool guard requires trusted workspace context.');
    }
    const builtInDecision = await evaluateBuiltInGuard(trusted);
    if (!builtInDecision.allowed || !externalGuard) return builtInDecision;
    if (trusted.promptId === undefined) {
      // Context-less shell checks carry only the built-in policy; the
      // external provider is contracted to a live prompt.
      // 文脈の無いシェルチェックには組み込みポリシーだけが適用される。外部プロバイダーは稼働中の
      // プロンプトに対してのみ契約されている。
      return { allowed: false, reason: PROMPTLESS_PROVIDER_DENIAL };
    }
    if (EXTERNAL_GUARD_UNSUPPORTED_TOOLS.has(request.toolName)) {
      return {
        allowed: false,
        reason:
          'Managed external tool guard v1 does not support nested or delegated agent execution.',
      };
    }
    return externalGuard(request);
  };
}
