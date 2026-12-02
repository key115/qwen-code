/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Type-safe async wrappers for tmux CLI commands.
 *
 * All functions use `execCommand('tmux', [...args])` from shell-utils,
 * avoiding shell injection by passing arguments as arrays (execFile).
 *
 * 日本語
 * tmux CLI のコマンドを型安全に呼ぶ非同期ラッパーです。
 * すべての関数は shell-utils の `execCommand('tmux', [...args])` を使います。execFile に引数を配列で渡し、シェルインジェクションを防ぎます。
 */

// 【補足】このファイルの役割: tmux（端末多重化ツール）の各サブコマンドを 1 関数ずつ包んだユーティリティ。
// セッション/ウィンドウ/ペインの作成・分割・キー送信・画面取得・終了などを提供する。
// 主な呼び出し元: ./TmuxBackend.ts（Arena で各エージェントを tmux ペインに表示するバックエンド）。
// ./detect.ts でも isTmuxAvailable() を使う想定だが、現在はコメントアウトされている。
// 多くの関数の最後の引数 serverName は tmux の `-L <名前>` に渡され、ユーザー既定の tmux サーバーとは
// 別のソケット（独立した tmux サーバー）を使うためのもの。tmux の外で起動した場合、TmuxBackend は
// プロセスごとの専用サーバーを作り、ユーザーの既存セッションと混ざらないようにしている。
import { execCommand, isCommandAvailable } from '../../utils/shell-utils.js';
import { createDebugLogger } from '../../utils/debugLogger.js';

const debugLogger = createDebugLogger('TMUX_CMD');

/**
 * Information about a tmux pane, parsed from `list-panes`.
 *
 * 日本語
 * `list-panes` の出力から解析した tmux ペインの情報です。
 */
export interface TmuxPaneInfo {
  /** Pane ID (e.g., '%0', '%1') （ペインの ID（例 '%0'、'%1'）です。） */
  paneId: string;
  /** Whether the pane's process has exited （ペインのプロセスが終了したかどうかを示します。） */
  dead: boolean;
  /** Exit status of the pane's process (only valid when dead=true) （ペインのプロセスの終了ステータスです。dead=true の場合だけ有効です。） */
  deadStatus: number;
}

/**
 * Information about a tmux window.
 *
 * 日本語
 * tmux ウィンドウの情報です。
 */
export interface TmuxWindowInfo {
  /** Window name （ウィンドウ名です。） */
  name: string;
  /** Window ID (e.g., '@1') （ウィンドウの ID（例 '@1'）です。） */
  id: string;
}

/**
 * Minimum tmux version required for split-pane support.
 *
 * 日本語
 * 分割ペインに対応するために必要な tmux の最小バージョンです。
 */
const MIN_TMUX_VERSION = '3.0';

// ─── Helpers ────────────────────────────────────────────────────
//
// 日本語
// ─── 補助関数（ヘルパー）の定義 ───

// 【補足】tmux を実行して {stdout, stderr, code} を返す。非 0 終了でも例外にしない
// （tmuxHasSession のように「失敗＝存在しない」と判定したい呼び出しで使う）。
// serverName があれば先頭に `-L serverName` を付けて専用サーバーを対象にする。
async function tmuxResult(
  args: string[],
  serverName?: string,
): Promise<{ stdout: string; stderr: string; code: number }> {
  const fullArgs = serverName ? ['-L', serverName, ...args] : args;
  debugLogger.info(`tmux ${fullArgs.join(' ')}`);
  const result = await execCommand('tmux', fullArgs, {
    preserveOutputOnError: true,
  });
  if (result.code !== 0 && result.stderr.trim()) {
    debugLogger.error(`tmux error: ${result.stderr.trim()}`);
  }
  return result;
}

// 【補足】tmuxResult() の「失敗したら例外」版。エラーメッセージにはサブコマンド名（args[0]）と
// 終了コード、stderr（空なら stdout）を含める。成功時は stdout のみ返す。
async function tmux(args: string[], serverName?: string): Promise<string> {
  const result = await tmuxResult(args, serverName);
  if (result.code !== 0) {
    throw new Error(
      `tmux ${args[0]} failed (exit ${result.code}): ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  return result.stdout;
}

function parseVersion(versionStr: string): number[] {
  // "tmux 3.4" → [3, 4]
  // （"tmux 3.4" のような文字列から [メジャー, マイナー] を取り出す。"3.3a" なら [3, 3]。
  // 解析できなければ [0, 0]。match[1]! の `!` は「undefined ではない」と型に伝える非 null 表明）
  const match = versionStr.match(/(\d+)\.(\d+)/);
  if (!match) return [0, 0];
  return [parseInt(match[1]!, 10), parseInt(match[2]!, 10)];
}

// 【補足】current が minimum 以上かをメジャー → マイナーの順に比較する。
// `const [a = 0, b = 0] = …` は配列の分割代入（destructuring）＋デフォルト値。
function isVersionAtLeast(current: string, minimum: string): boolean {
  const [curMajor = 0, curMinor = 0] = parseVersion(current);
  const [minMajor = 0, minMinor = 0] = parseVersion(minimum);
  if (curMajor !== minMajor) return curMajor > minMajor;
  return curMinor >= minMinor;
}

// ─── Public API ─────────────────────────────────────────────────
//
// 日本語
// ─── 公開 API（パブリックな関数群） ───

/**
 * Check if tmux is available on the system.
 *
 * 日本語
 * システムで tmux を利用できるか確認します。
 */
export function isTmuxAvailable(): boolean {
  return isCommandAvailable('tmux').available;
}

/**
 * Get tmux version string (e.g., "tmux 3.4").
 *
 * 日本語
 * tmux のバージョン文字列を取得します（例 "tmux 3.4"）。
 */
export async function tmuxVersion(): Promise<string> {
  const output = await tmux(['-V']);
  return output.trim();
}

/**
 * Verify tmux is available and meets minimum version requirement.
 *
 *
 * 日本語
 * tmux が利用でき、必要な最小バージョンを満たすか確認します。利用できない場合やバージョンが古すぎる場合は Error を送出します。
 * @throws Error if tmux is not available or version is too old.
 */
export async function verifyTmux(): Promise<void> {
  if (!isTmuxAvailable()) {
    throw new Error(
      'tmux is not installed. Install tmux (version 3.0+) for split-pane mode.',
    );
  }

  const version = await tmuxVersion();
  if (!isVersionAtLeast(version, MIN_TMUX_VERSION)) {
    throw new Error(
      `tmux version ${MIN_TMUX_VERSION}+ required for split-pane mode (found: ${version}).`,
    );
  }
}

/**
 * Get the current tmux session name (when running inside tmux).
 *
 * 日本語
 * tmux 内で実行している現在のセッション名を取得します。
 */
// 【補足】以下 3 関数は serverName を取らず、環境変数 $TMUX が指す「今いる」tmux サーバーに問い合わせる。
// `display-message -p '#{…}'` は tmux のフォーマット変数を展開して標準出力に表示する。
export async function tmuxCurrentSession(): Promise<string> {
  const output = await tmux(['display-message', '-p', '#{session_name}']);
  return output.trim();
}

/**
 * Get the current tmux pane ID (when running inside tmux).
 *
 * 日本語
 * tmux 内で実行している現在のペイン ID を取得します。
 */
export async function tmuxCurrentPaneId(): Promise<string> {
  const output = await tmux(['display-message', '-p', '#{pane_id}']);
  return output.trim();
}

/**
 * Get the current tmux window target (session:window_index).
 *
 * 日本語
 * 現在の tmux ウィンドウの指定先を session:window_index の形式で取得します。
 */
export async function tmuxCurrentWindowTarget(): Promise<string> {
  const output = await tmux([
    'display-message',
    '-p',
    '#{session_name}:#{window_index}',
  ]);
  return output.trim();
}

/**
 * Check if a tmux session exists.
 *
 * 日本語
 * 指定した tmux セッションが存在するか確認します。
 */
export async function tmuxHasSession(
  name: string,
  serverName?: string,
): Promise<boolean> {
  const result = await tmuxResult(['has-session', '-t', name], serverName);
  return result.code === 0;
}

/**
 * List windows in a session.
 *
 * 日本語
 * セッション内のウィンドウを列挙します。
 */
export async function tmuxListWindows(
  sessionName: string,
  serverName?: string,
): Promise<TmuxWindowInfo[]> {
  const output = await tmux(
    ['list-windows', '-t', sessionName, '-F', '#{window_name} #{window_id}'],
    serverName,
  );
  // 【補足】出力は 1 行 1 ウィンドウで「名前 ID」。split(/\s+/, 2) で先頭 2 要素だけ取り、
  // 空行や欠けた行は読み飛ばす。【推測】名前に空白を含むウィンドウは正しく扱えない（名前は内部生成のため問題にならない想定）。
  const windows: TmuxWindowInfo[] = [];
  for (const line of output.trim().split('\n')) {
    if (!line.trim()) continue;
    const [name, id] = line.trim().split(/\s+/, 2);
    if (!name || !id) continue;
    windows.push({ name, id });
  }
  return windows;
}

/**
 * Check if a tmux window exists within a session.
 *
 * 日本語
 * 指定した tmux ウィンドウがセッション内に存在するか確認します。
 */
export async function tmuxHasWindow(
  sessionName: string,
  windowName: string,
  serverName?: string,
): Promise<boolean> {
  const windows = await tmuxListWindows(sessionName, serverName);
  return windows.some((w) => w.name === windowName);
}

/**
 * Create a new detached tmux session.
 *
 * 日本語
 * デタッチした状態で新しい tmux セッションを作成します。
 */
export async function tmuxNewSession(
  name: string,
  opts?: { cols?: number; rows?: number; windowName?: string },
  serverName?: string,
): Promise<void> {
  // 【補足】-d はデタッチ（画面に接続しない）で作成。cols/rows は仮想端末サイズ（-x/-y）で、
  // 【推測】デタッチ状態でもペイン分割の割合計算が意図どおりになるよう指定できるようにしている。
  const args = ['new-session', '-d', '-s', name];
  if (opts?.windowName) args.push('-n', opts.windowName);
  if (opts?.cols) args.push('-x', String(opts.cols));
  if (opts?.rows) args.push('-y', String(opts.rows));
  await tmux(args, serverName);
}

/**
 * Create a new window in an existing session.
 *
 * 日本語
 * 既存セッションの中に新しいウィンドウを作成します。
 */
export async function tmuxNewWindow(
  targetSession: string,
  windowName: string,
  serverName?: string,
): Promise<void> {
  // -t session: (with trailing colon) means "create window in this session"
  // -t session (without colon) means "create at window index = session", which fails if index exists
  //
  // 日本語
  // 末尾にコロンのある -t session: は「このセッションの中にウィンドウを作る」という意味です。
  // コロンのない -t session は session をウィンドウのインデックスとしてその位置に作成する指定になるため、すでにそのインデックスが使われていれば失敗します。
  await tmux(
    ['new-window', '-t', `${targetSession}:`, '-n', windowName],
    serverName,
  );
}

/**
 * Split a window/pane and return the new pane ID.
 *
 *
 * 日本語
 * ウィンドウまたはペインを分割し、新しいペインの ID を返します。
 * target は対象のペインまたはウィンドウ（session:window やペイン ID など）です。opts.horizontal が true なら左右に、false なら上下に分割します。opts.percent は新しいペインに割り当てる割合です（70 は 70%）。opts.command を指定すると新しいペインでコマンドを直接実行し、そのコマンド自体がペインのプロセスとなるため、終了時に `#{pane_dead}` が設定されます。戻り値は作成したペインの ID（例 '%5'）です。
 * @param target - Target pane/window (e.g., session:window or pane ID)
 * @param opts.horizontal - Split horizontally (left/right) if true, vertically (top/bottom) if false
 * @param opts.percent - Size of the new pane as a percentage (e.g., 70 for 70%)
 * @param opts.command - Shell command to execute directly in the new pane.
 *   When provided, the command becomes the pane's process (not a shell),
 *   so `#{pane_dead}` is set when the command exits.
 * @returns The pane ID of the newly created pane (e.g., '%5')
 */
export async function tmuxSplitWindow(
  target: string,
  opts?: { horizontal?: boolean; percent?: number; command?: string },
  serverName?: string,
): Promise<string> {
  const args = ['split-window', '-t', target];
  if (opts?.horizontal) {
    args.push('-h');
  }
  if (opts?.percent !== undefined) {
    args.push('-l', `${opts.percent}%`);
  }
  // -P -F: print new pane info in the specified format
  //
  // 日本語
  // -P -F は、新しいペインの情報を指定した書式で出力するオプションです。
  args.push('-P', '-F', '#{pane_id}');
  if (opts?.command) {
    args.push(opts.command);
  }
  const output = await tmux(args, serverName);
  return output.trim();
}

/**
 * Send keys to a tmux pane.
 *
 *
 * 日本語
 * tmux のペインにキー入力を送ります。
 * paneId は対象のペイン ID、keys は送信するキーです。opts.literal を true にすると -l フラグを使い、キー名として解釈せず、指定した文字列をそのまま送ります。
 * @param paneId - Target pane ID
 * @param keys - Keys to send
 * @param opts.literal - If true, use -l flag (send keys literally, don't interpret)
 */
export async function tmuxSendKeys(
  paneId: string,
  keys: string,
  opts?: { literal?: boolean; enter?: boolean },
  serverName?: string,
): Promise<void> {
  // 【補足】JSDoc にない opts.enter が true なら、最後に別引数 'Enter'（キー名）を付けて改行を送る。
  // TmuxBackend.writeToAgent() は { literal: true } だけを指定し、ユーザー入力をそのままペインへ流す。
  // 【推測】tmux の -l はすべてのキー引数に効くため、literal と enter を同時に使うと
  // 改行ではなく "Enter" という文字列が送られる可能性がある（現状その組み合わせの呼び出しは無い）。
  const args = ['send-keys', '-t', paneId];
  if (opts?.literal) {
    args.push('-l');
  }
  args.push(keys);
  if (opts?.enter) {
    args.push('Enter');
  }
  await tmux(args, serverName);
}

/**
 * Select (focus) a tmux pane.
 *
 * 日本語
 * tmux ペインを選択し、そこにフォーカスを移します。
 */
export async function tmuxSelectPane(
  paneId: string,
  serverName?: string,
): Promise<void> {
  await tmux(['select-pane', '-t', paneId], serverName);
}

/**
 * Set a pane title.
 *
 * 日本語
 * ペインのタイトルを設定します。
 */
export async function tmuxSelectPaneTitle(
  paneId: string,
  title: string,
  serverName?: string,
): Promise<void> {
  await tmux(['select-pane', '-t', paneId, '-T', title], serverName);
}

/**
 * Set a pane border style via select-pane -P.
 *
 * 日本語
 * select-pane -P でペインの枠のスタイルを設定します。
 */
export async function tmuxSelectPaneStyle(
  paneId: string,
  style: string,
  serverName?: string,
): Promise<void> {
  await tmux(['select-pane', '-t', paneId, '-P', style], serverName);
}

/**
 * Set the layout for a target window.
 *
 *
 * 日本語
 * 指定したウィンドウのレイアウトを設定します。
 * target は対象ウィンドウ（session:window など）、layout は 'tiled'、'even-horizontal'、'even-vertical' などのレイアウト名です。
 * @param target - Target window (e.g., session:window)
 * @param layout - Layout name: 'tiled', 'even-horizontal', 'even-vertical', etc.
 */
export async function tmuxSelectLayout(
  target: string,
  layout: string,
  serverName?: string,
): Promise<void> {
  await tmux(['select-layout', '-t', target, layout], serverName);
}

/**
 * Capture the content of a pane (including ANSI escape codes).
 *
 *
 * 日本語
 * ANSI エスケープコードも含めてペインの内容を取得し、文字列として返します。
 * @returns The captured pane content as a string.
 */
export async function tmuxCapturePaneContent(
  paneId: string,
  serverName?: string,
): Promise<string> {
  // -p: output to stdout, -e: include escape sequences
  //
  // 日本語
  // -p は標準出力への出力、-e はエスケープシーケンスも含める指定です。
  return await tmux(['capture-pane', '-t', paneId, '-p', '-e'], serverName);
}

/**
 * List panes in a target window/session and return parsed info.
 *
 *
 * 日本語
 * 指定したウィンドウまたはセッション内のペインを列挙し、解析した情報を返します。target は対象ウィンドウ（session:window など）、戻り値はペイン情報の配列です。
 * @param target - Target window (e.g., session:window)
 * @returns Array of pane information.
 */
export async function tmuxListPanes(
  target: string,
  serverName?: string,
): Promise<TmuxPaneInfo[]> {
  const output = await tmux(
    [
      'list-panes',
      '-t',
      target,
      '-F',
      '#{pane_id} #{pane_dead} #{pane_dead_status}',
    ],
    serverName,
  );
  return parseTmuxListPanes(output);
}

/**
 * Parse the output of `tmux list-panes -F '#{pane_id} #{pane_dead} #{pane_dead_status}'`.
 *
 * 日本語
 * `tmux list-panes -F '#{pane_id} #{pane_dead} #{pane_dead_status}'` の出力を解析します。
 */
// 【補足】1 行「%3 1 0」→ { paneId: '%3', dead: true, deadStatus: 0 } のように変換する。
// pane_dead は remain-on-exit が on のペインでプロセス終了後に 1 になる。TmuxBackend はこれを
// ポーリングしてエージェントの終了と終了コードを検知する。export されているのは単体テスト用でもある。
export function parseTmuxListPanes(output: string): TmuxPaneInfo[] {
  const panes: TmuxPaneInfo[] = [];
  for (const line of output.trim().split('\n')) {
    if (!line.trim()) continue;
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    panes.push({
      paneId: parts[0]!,
      dead: parts[1] === '1',
      deadStatus: parts[2] ? parseInt(parts[2], 10) : 0,
    });
  }
  return panes;
}

/**
 * Set a tmux option on a target pane/window.
 *
 * 日本語
 * 対象のペインまたはウィンドウに tmux のオプションを設定します。
 */
export async function tmuxSetOption(
  target: string,
  option: string,
  value: string,
  serverName?: string,
): Promise<void> {
  await tmux(['set-option', '-t', target, option, value], serverName);
}

/**
 * Respawn a pane with a new command.
 *
 * Kills the current process in the pane and starts a new one.
 * The command becomes the pane's direct process, so `#{pane_dead}`
 * is set when the command exits.
 *
 *
 * 日本語
 * 新しいコマンドでペインのプロセスを再起動します。
 * 現在のプロセスを終了して新しいコマンドを直接ペインのプロセスとして実行するため、コマンドの終了時に `#{pane_dead}` が設定されます。paneId は対象のペイン ID、command は実行するシェルコマンドです。
 * @param paneId - Target pane ID
 * @param command - Shell command to execute
 */
export async function tmuxRespawnPane(
  paneId: string,
  command: string,
  serverName?: string,
): Promise<void> {
  // 【補足】-k は「既存プロセスがまだ動いていても強制終了してから再起動する」指定。
  await tmux(['respawn-pane', '-k', '-t', paneId, command], serverName);
}

/**
 * Break a pane into a target session (detaches from current window).
 *
 * 日本語
 * ペインを現在のウィンドウから切り離し、指定したセッションに移します。
 */
export async function tmuxBreakPane(
  paneId: string,
  targetSession: string,
  serverName?: string,
): Promise<void> {
  await tmux(['break-pane', '-s', paneId, '-t', targetSession], serverName);
}

/**
 * Join a pane into a target window.
 *
 * 日本語
 * ペインを指定したウィンドウに組み込みます。
 */
export async function tmuxJoinPane(
  paneId: string,
  target: string,
  serverName?: string,
): Promise<void> {
  await tmux(['join-pane', '-s', paneId, '-t', target], serverName);
}

/**
 * Kill a tmux pane.
 *
 * 日本語
 * tmux ペインを閉じます。
 */
export async function tmuxKillPane(
  paneId: string,
  serverName?: string,
): Promise<void> {
  await tmux(['kill-pane', '-t', paneId], serverName);
}

/**
 * Resize a tmux pane.
 *
 *
 * 日本語
 * tmux ペインのサイズを変更します。
 * paneId は対象のペイン ID です。opts.height は高さを行数または '50%' のような文字列で、opts.width は幅を列数または '50%' のような文字列で指定します。
 * @param paneId - Target pane ID
 * @param opts.height - Height (number for lines, or string like '50%')
 * @param opts.width - Width (number for columns, or string like '50%')
 */
export async function tmuxResizePane(
  paneId: string,
  opts: { height?: number | string; width?: number | string },
  serverName?: string,
): Promise<void> {
  const args = ['resize-pane', '-t', paneId];
  if (opts.height !== undefined) {
    args.push('-y', String(opts.height));
  }
  if (opts.width !== undefined) {
    args.push('-x', String(opts.width));
  }
  await tmux(args, serverName);
}

/**
 * Kill a tmux session.
 *
 * 日本語
 * tmux セッションを終了します。
 */
export async function tmuxKillSession(
  name: string,
  serverName?: string,
): Promise<void> {
  await tmux(['kill-session', '-t', name], serverName);
}

/**
 * Kill a tmux window.
 *
 * 日本語
 * tmux ウィンドウを閉じます。
 */
export async function tmuxKillWindow(
  target: string,
  serverName?: string,
): Promise<void> {
  await tmux(['kill-window', '-t', target], serverName);
}

/**
 * Get the first pane ID of a target window.
 *
 * 日本語
 * 対象ウィンドウ内の最初のペイン ID を取得します。
 */
export async function tmuxGetFirstPaneId(
  target: string,
  serverName?: string,
): Promise<string> {
  const output = await tmux(
    ['list-panes', '-t', target, '-F', '#{pane_id}'],
    serverName,
  );
  // 【補足】TmuxBackend は外部セッションの最初のペインをメインペインとして記録し、以降の分割の基点にする。
  const firstLine = output.trim().split('\n')[0];
  if (!firstLine) {
    throw new Error(`No panes found in target: ${target}`);
  }
  return firstLine.trim();
}
