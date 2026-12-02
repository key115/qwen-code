/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Type-safe async wrappers for iTerm2 it2 CLI commands.
 *
 * The it2 CLI talks to iTerm2's Python API. We use it2 directly and avoid
 * AppleScript to match the Team design spec.
 *
 * 日本語
 * iTerm2 の it2 CLI コマンドを型安全に呼ぶ非同期ラッパーです。
 * it2 CLI は iTerm2 の Python API と通信します。Team の設計仕様に合わせ、AppleScript を介さず it2 を直接使います。
 */

// 【補足】このファイルの役割: macOS のターミナル iTerm2 を外部 CLI「it2」経由で操作する薄いラッパー群。
// ペイン分割・コマンド実行・フォーカス・テキスト送信・セッション終了を、子プロセス起動
// （execCommand → Node の execFile）で実現する。シェルを介さず引数配列で渡すため、
// 引数のクォート/インジェクションの心配が少ない。
// 主な呼び出し元: ./ITermBackend.ts（verifyITerm() で事前確認し、itermSplitPane() →
// itermRunCommand() でエージェント用ペインを作る）。ただし現在 ./detect.ts は iTerm2 バックエンドを選ばない。
import { execCommand, isCommandAvailable } from '../../utils/shell-utils.js';
import { createDebugLogger } from '../../utils/debugLogger.js';

const debugLogger = createDebugLogger('ITERM_IT2');

// ─── Helpers ────────────────────────────────────────────────────
//
// 日本語
// ─── 補助関数（ヘルパー）の定義 ───

// 【補足】it2 を実行し、終了コードが非 0 でも例外にせず {stdout, stderr, code} を返す
// （preserveOutputOnError: true）。呼び出し側が失敗内容を見て分岐したい場合
// （verifyITerm など）に使う。
async function it2Result(
  args: string[],
): Promise<{ stdout: string; stderr: string; code: number }> {
  debugLogger.info(`it2 ${args.join(' ')}`);
  const result = await execCommand('it2', args, {
    preserveOutputOnError: true,
  });
  if (result.code !== 0 && result.stderr.trim()) {
    debugLogger.error(`it2 error: ${result.stderr.trim()}`);
  }
  return result;
}

// 【補足】it2Result() の「失敗したら例外」版。非 0 終了なら stderr（空なら stdout）を
// メッセージにした Error を投げ、成功時は stdout だけを返す。公開 API はこちらを使う。
async function it2(args: string[]): Promise<string> {
  const result = await it2Result(args);
  if (result.code !== 0) {
    const message = result.stderr.trim() || result.stdout.trim();
    throw new Error(message || 'it2 command failed');
  }
  return result.stdout;
}

// 【補足】`it2 session split` の出力「Created new pane: <ID>」から新しいペインのセッション ID を
// 正規表現で取り出す。match?.[1] はオプショナルチェーン（match が null なら undefined）。
// 形式が想定外なら例外にして、後続の itermRunCommand() が不正な ID で動かないようにする。
function parseCreatedPaneId(output: string): string {
  const match = output.match(/Created new pane:\s*(\S+)/);
  if (!match?.[1]) {
    throw new Error(`Unable to parse it2 split output: ${output.trim()}`);
  }
  return match[1];
}

// ─── Installation & Verification ───────────────────────────────
//
// 日本語
// ─── インストールと動作確認 ───

// 【補足】PATH 上に it2 コマンドがあるかを同期的に判定する。
export function isIt2Available(): boolean {
  return isCommandAvailable('it2').available;
}

// 【補足】指定のインストーラー（uv / pipx / pip）が存在すればそれで it2 のインストールを試み、
// 成功（終了コード 0）なら true。インストーラー自体が無ければ何もせず false。
async function tryInstallIt2(
  command: string,
  args: string[],
): Promise<boolean> {
  if (!isCommandAvailable(command).available) return false;
  const result = await execCommand(command, args, {
    preserveOutputOnError: true,
  });
  return result.code === 0;
}

// 【補足】it2 が無ければ自動インストールを試みる。手順:
// 1. すでに使えれば何もしない。
// 2. uv → pipx → pip の順に試し、インストール後に実際に PATH から見えたら終了。
// 3. どれも駄目ならインストール方法を案内するエラーを投げる。
// 注意: ユーザー環境にパッケージを入れる副作用がある。
export async function ensureIt2Installed(): Promise<void> {
  if (isIt2Available()) return;

  const installers: Array<{ cmd: string; args: string[] }> = [
    { cmd: 'uv', args: ['tool', 'install', 'it2'] },
    { cmd: 'pipx', args: ['install', 'it2'] },
    { cmd: 'pip', args: ['install', '--user', 'it2'] },
  ];

  for (const installer of installers) {
    const installed = await tryInstallIt2(installer.cmd, installer.args);
    if (installed && isIt2Available()) return;
  }

  throw new Error(
    'it2 is not installed. Install it2 via "uv tool install it2", "pipx install it2", or "pip install --user it2".',
  );
}

// 【補足】iTerm2 バックエンドが使える状態かを確認する（ITermBackend の初期化時に呼ばれる）。
// `it2 session list` を試しに実行し、失敗した場合は出力内の語句（api / python /
// connection refused / not enabled）から「iTerm2 の Python API が無効」と推定して、
// 有効化手順を含むエラーを投げる。それ以外の失敗は生の出力をそのままエラーにする。
export async function verifyITerm(): Promise<void> {
  await ensureIt2Installed();

  const result = await it2Result(['session', 'list']);
  if (result.code === 0) return;

  const combined = `${result.stdout}\n${result.stderr}`.toLowerCase();
  if (
    combined.includes('api') ||
    combined.includes('python') ||
    combined.includes('connection refused') ||
    combined.includes('not enabled')
  ) {
    throw new Error(
      'iTerm2 Python API not enabled. Enable it in iTerm2 → Settings → General → Magic → Enable Python API, then restart iTerm2.',
    );
  }

  throw new Error(
    `it2 session list failed: ${result.stderr.trim() || result.stdout.trim()}`,
  );
}

// ─── Public API ─────────────────────────────────────────────────
//
// 日本語
// ─── 公開 API（パブリックな関数群） ───

// 【補足】ペインを縦分割（-v）して新しいペインのセッション ID を返す。sessionId を渡すと
// そのセッションを分割し、省略時は現在アクティブなセッションを分割する。
// ITermBackend は最初はリーダーのセッション、以降は直前に作ったペインを分割して並べる。
export async function itermSplitPane(sessionId?: string): Promise<string> {
  const args = ['session', 'split', '-v'];
  if (sessionId) {
    args.push('-s', sessionId);
  }
  const output = await it2(args);
  return parseCreatedPaneId(output);
}

// 【補足】以下 4 関数は it2 のサブコマンドを 1 対 1 で呼ぶだけの薄いラッパー:
// run = ペインでコマンド実行（エージェント CLI の起動に使う）、focus = ペインを前面に、
// send = ペインへテキスト入力を送る、close = ペインを閉じる。失敗時は it2() が例外を投げる。
export async function itermRunCommand(
  sessionId: string,
  command: string,
): Promise<void> {
  await it2(['session', 'run', '-s', sessionId, command]);
}

export async function itermFocusSession(sessionId: string): Promise<void> {
  await it2(['session', 'focus', sessionId]);
}

export async function itermSendText(
  sessionId: string,
  text: string,
): Promise<void> {
  await it2(['session', 'send', '-s', sessionId, text]);
}

export async function itermCloseSession(sessionId: string): Promise<void> {
  await it2(['session', 'close', '-s', sessionId]);
}
