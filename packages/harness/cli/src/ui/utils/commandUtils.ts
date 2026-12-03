/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力欄・スラッシュコマンドまわりの小さなユーティリティ集。
//   - isSlashCommand: 入力が「/コマンド」形式か（InputPrompt.tsx や補完フックが使う）
//   - copyToClipboard: テキストをクリップボードへコピー（/copy コマンド copyCommand.ts、BtwDialog.tsx など）
//   - getUrlOpenCommand: OS ごとの URL を開くコマンド名
//   - isAutoExecutableCommand: 補完で選んだコマンドを Enter で即実行するか（InputPrompt.tsx）
// コピー処理の大半は OSC 52 の実装。OSC 52 は「端末に特殊なエスケープシーケンスを送ると、
// 端末ソフト側が受け取った文字列をクリップボードに入れてくれる」仕組みで、
// SSH 先のリモートマシンからでも手元の PC のクリップボードにコピーできる。
import {
  isSlashCommandStyleUserPromptText,
  runLogger,
  type SlashCommandStyleOptions,
} from '@qwen-code/core';
import clipboardy from 'clipboardy';
import type { SlashCommand } from '../commands/types.js';
import fs from 'node:fs';
import type { Writable } from 'node:stream';
import type { Settings } from '../../config/settingsSchema.js';
/**
 * Checks if a query string potentially represents an '/' command.
 * It triggers if the query starts with '/' but excludes code comments like '//' and '/*'.
 *
 * @param query The input query string.
 * @returns True if the query looks like an '/' command, false otherwise.
 */
// 入力 query がスラッシュコマンドの候補かを判定する。
// 先頭が / なら対象だが、行コメントやブロックコメントの開始記号は除く。
// コマンドの形なら true、それ以外は false。
// 【補足】先頭に空白がある入力（" /help" など）はコマンドとみなさない。
// 具体的な判定（"//" や "/*" の除外など）は core の isSlashCommandStyleUserPromptText に任せている。
export const isSlashCommand = (
  query: string,
  options: SlashCommandStyleOptions = {},
): boolean => {
  if (query !== query.trimStart()) {
    return false;
  }
  return isSlashCommandStyleUserPromptText(query, options);
};

// 【補足】ESC はエスケープ文字、BEL はベル文字、ST は「String Terminator」（ESC + \）。
// いずれも端末制御シーケンスの開始・終了を表すのに使う。
const ESC = '\u001B';
const BEL = '\u0007';
const ST = '\u001B\\';

// 【補足】端末によっては長すぎる OSC 52 を無視するため、シーケンス全体を約 100 KB に抑える。
// 本文は Base64（3 バイト → 4 文字）でエンコードするので、元データの上限は「本文上限 ÷ 4 × 3」で求めている。
// 100_000 の `_` は数値の桁区切り（Java と同じ）。
const MAX_OSC52_SEQUENCE_BYTES = 100_000;
const OSC52_HEADER = `${ESC}]52;c;`;
const OSC52_FOOTER = BEL;
const MAX_OSC52_BODY_B64_BYTES =
  MAX_OSC52_SEQUENCE_BYTES -
  Buffer.byteLength(OSC52_HEADER) -
  Buffer.byteLength(OSC52_FOOTER);
const MAX_OSC52_DATA_BYTES = Math.floor(MAX_OSC52_BODY_B64_BYTES / 4) * 3;

// Conservative chunk size for GNU screen DCS passthrough.
// GNU screen の DCS パススルーに使う、余裕を持たせた小さめのチャンクサイズ。
const SCREEN_DCS_CHUNK_SIZE = 240;

// 【補足】エスケープシーケンスの書き込み先。closeAfter が true なら自分で開いた /dev/tty なので書き込み後に閉じる。
// 書き込める端末が見つからなければ null。
type TtyTarget = { stream: Writable; closeAfter: boolean } | null;

// 【補足】書き込み先の端末を選ぶ。優先順位: 1. /dev/tty（Unix 系のみ）→ 2. 標準エラー/標準出力（getStdioTty）。
// /dev/tty を開く処理はイベント（'open' / 'error'）で結果が通知される非同期処理なので、
// new Promise で包み、どれか 1 つのイベント（または 100ms のタイムアウト）で resolve する。
const pickTty = (): Promise<TtyTarget> =>
  new Promise((resolve) => {
    // /dev/tty is only available on Unix-like systems (Linux, macOS, BSD, etc.)
    // /dev/tty は Linux、macOS、BSD などの Unix 系システムだけで利用できる。
    if (process.platform !== 'win32') {
      // Prefer the controlling TTY to avoid interleaving escape sequences with piped stdout.
      // パイプに渡す標準出力にエスケープシーケンスが混ざらないよう、制御端末を優先する。
      try {
        const devTty = fs.createWriteStream('/dev/tty');

        // Safety timeout: if /dev/tty doesn't respond quickly, fallback to avoid hanging.
        // /dev/tty がすぐに応答しない場合は時間切れとして別の方法を使い、待ったままになるのを防ぐ。
        const timeout = setTimeout(() => {
          // Remove listeners to prevent them from firing after timeout.
          // 時間切れの後で発火しないようリスナーを取り外す。
          devTty.removeAllListeners('open');
          devTty.removeAllListeners('error');
          devTty.destroy();
          resolve(getStdioTty());
        }, 100);

        // If we can't open it (e.g. sandbox), we'll get an error.
        // We wait for 'open' to confirm it's usable, or 'error' to fallback.
        // If it opens, we resolve with the stream.
        // サンドボックスなどで開けない場合はエラーになる。
        // open を待って使えることを確認し、開けばストリームを返す。
        // error なら別の方法を使う。
        devTty.once('open', () => {
          clearTimeout(timeout);
          devTty.removeAllListeners('error');
          // Prevent future unhandled 'error' events from crashing the process
          // 後から未処理の error イベントが発生してプロセスが異常終了するのを防ぐ。
          devTty.on('error', () => {});
          resolve({ stream: devTty, closeAfter: true });
        });

        // If it errors immediately (or quickly), we fallback.
        // すぐ、または短時間でエラーが起きたら別の方法に切り替える。
        devTty.once('error', () => {
          clearTimeout(timeout);
          devTty.removeAllListeners('open');
          resolve(getStdioTty());
        });
        return;
      } catch {
        // fall through - synchronous failure
        // 同期処理が失敗したので後続の方法を試す。
      }
    }

    resolve(getStdioTty());
  });

const getStdioTty = (): TtyTarget => {
  // On Windows, prioritize stdout to prevent shell-specific formatting (e.g., PowerShell's
  // red stderr) from corrupting the raw escape sequence payload.
  // Windows では標準出力を優先する。
  // PowerShell が標準エラーを赤くする場合など、シェル固有の装飾で生のエスケープシーケンスが壊れるのを防ぐ。
  if (process.platform === 'win32') {
    if (process.stdout?.isTTY)
      return { stream: process.stdout, closeAfter: false };
    if (process.stderr?.isTTY)
      return { stream: process.stderr, closeAfter: false };
    return null;
  }

  // On non-Windows platforms, prioritize stderr to avoid polluting stdout,
  // preserving it for potential redirection or piping.
  // Windows 以外では標準エラーを優先し、標準出力をリダイレクトやパイプで使える状態に保つ。
  if (process.stderr?.isTTY)
    return { stream: process.stderr, closeAfter: false };
  if (process.stdout?.isTTY)
    return { stream: process.stdout, closeAfter: false };
  return null;
};

// 【補足】ここから下は環境の判定。環境変数から tmux / GNU screen の中か、SSH 接続か、WSL か、
// Windows Terminal か、色も制御もできない dumb 端末かを推定する。
const inTmux = (): boolean =>
  Boolean(
    process.env['TMUX'] || (process.env['TERM'] ?? '').startsWith('tmux'),
  );

const inScreen = (): boolean =>
  Boolean(
    process.env['STY'] || (process.env['TERM'] ?? '').startsWith('screen'),
  );

const isSSH = (): boolean =>
  Boolean(
    process.env['SSH_TTY'] ||
      process.env['SSH_CONNECTION'] ||
      process.env['SSH_CLIENT'],
  );

const isWSL = (): boolean =>
  Boolean(
    process.env['WSL_DISTRO_NAME'] ||
      process.env['WSLENV'] ||
      process.env['WSL_INTEROP'],
  );

const isWindowsTerminal = (): boolean =>
  process.platform === 'win32' && Boolean(process.env['WT_SESSION']);

const isDumbTerm = (): boolean => (process.env['TERM'] ?? '') === 'dumb';

// 【補足】OSC 52 を使う条件: 書き込める端末があり、dumb 端末ではなく、かつ
// 「設定 experimental.useOSC52Copy が有効」または「SSH / WSL / Windows Terminal 上」。
// それ以外（ローカルの通常端末）は clipboardy（OS のクリップボードコマンドを呼ぶライブラリ）を使う。
const shouldUseOsc52 = (tty: TtyTarget, settings?: Settings): boolean =>
  Boolean(tty) &&
  !isDumbTerm() &&
  (settings?.experimental?.useOSC52Copy ||
    isSSH() ||
    isWSL() ||
    isWindowsTerminal());

// 【補足】上限を超えるテキストを切り詰める。マルチバイト文字（日本語など）の途中で切ると文字化けするので、
// 継続バイトを避けて文字の境目まで戻ってから切る。
const safeUtf8Truncate = (buf: Buffer, maxBytes: number): Buffer => {
  if (buf.length <= maxBytes) return buf;
  let end = maxBytes;
  // Back up to the start of a UTF-8 code point if we cut through a continuation byte (10xxxxxx).
  // UTF-8 の継続バイト（10xxxxxx）の途中で切れた場合はコードポイントの先頭まで戻る。
  while (end > 0 && (buf[end - 1] & 0b1100_0000) === 0b1000_0000) end--;
  return buf.subarray(0, end);
};

const buildOsc52 = (text: string): string => {
  const raw = Buffer.from(text, 'utf8');
  const safe = safeUtf8Truncate(raw, MAX_OSC52_DATA_BYTES);
  const b64 = safe.toString('base64');
  return `${OSC52_HEADER}${b64}${OSC52_FOOTER}`;
};

// 【補足】tmux や screen の中では、内側のアプリが出したエスケープシーケンスを tmux/screen 自身が解釈してしまい
// 外側の端末に届かない。そこで「パススルー（DCS: Device Control String）」で包んで素通りさせる。
// tmux は ESC P tmux; ... ESC \ で包み、中の ESC を二重にする決まり。
const wrapForTmux = (seq: string): string => {
  // Double ESC bytes in payload without a control-character regex.
  // 制御文字に対する正規表現を使わず、データ内の ESC バイトをそれぞれ二重にする。
  const doubledEsc = seq.split(ESC).join(ESC + ESC);
  return `${ESC}Ptmux;${doubledEsc}${ST}`;
};

// 【補足】GNU screen は 1 つの DCS で送れる長さに制限があるため、240 文字ずつに分けて複数の DCS で包む。
const wrapForScreen = (seq: string): string => {
  let out = '';
  for (let i = 0; i < seq.length; i += SCREEN_DCS_CHUNK_SIZE) {
    out += `${ESC}P${seq.slice(i, i + SCREEN_DCS_CHUNK_SIZE)}${ST}`;
  }
  return out;
};

// 【補足】ストリームに書き込み、書き終わるまで待つ Promise を返す。
// Node.js の stream.write() は内部バッファーがいっぱいだと false を返すので、その場合は 'drain'
// （バッファーが空いた）イベントを待ってから resolve する。エラーなら reject する。
const writeAll = (stream: Writable, data: string): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    // On Windows, writing directly to the underlying file descriptor bypasses
    // application-level stream interception (e.g., by the Ink UI framework).
    // This ensures the raw OSC-52 escape sequence reaches the terminal host uncorrupted.
    // Windows では基になるファイル記述子に直接書くことで、Ink などのアプリケーション層によるストリームの横取りを避ける。
    // 生の OSC-52 エスケープシーケンスがそのまま端末ホストに届く。
    const fd = (stream as unknown as { fd?: number }).fd;
    if (
      process.platform === 'win32' &&
      typeof fd === 'number' &&
      (stream === process.stdout || stream === process.stderr)
    ) {
      try {
        fs.writeSync(fd, data);
        resolve();
        return;
      } catch (e) {
        runLogger.warn(
          'Direct write to TTY failed, falling back to stream write',
          e,
        );
      }
    }

    const onError = (err: unknown) => {
      cleanup();
      reject(err as Error);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      stream.off('error', onError);
      stream.off('drain', onDrain);
      // Writable.write() handlers may not emit 'drain' if the first write succeeded.
      // 最初の書き込みに成功した場合、Writable.write() のハンドラーは drain を発行しないことがある。
    };
    stream.once('error', onError);
    if (stream.write(data)) {
      cleanup();
      resolve();
    } else {
      stream.once('drain', onDrain);
    }
  });

// Copies a string snippet to the clipboard with robust OSC-52 support.
// OSC-52 に対応し、文字列の一部をクリップボードにコピーする。
// 【補足】手順: 1. 書き込み先の端末を選ぶ → 2. OSC 52 を使う条件なら、tmux/screen 用に包んだシーケンスを端末に書く
// → 3. そうでなければ clipboardy で OS のクリップボードに直接書く。
// `tty!` の `!` は「shouldUseOsc52 が true なら tty は null でない」ことをコンパイラーに伝える非 null アサーション。
export const copyToClipboard = async (
  text: string,
  settings?: Settings,
): Promise<void> => {
  if (!text) return;

  const tty = await pickTty();

  if (shouldUseOsc52(tty, settings)) {
    const osc = buildOsc52(text);
    const payload = inTmux()
      ? wrapForTmux(osc)
      : inScreen()
        ? wrapForScreen(osc)
        : osc;

    await writeAll(tty!.stream, payload);

    if (tty!.closeAfter) {
      (tty!.stream as fs.WriteStream).end();
    }
    return;
  }

  // Local / non-TTY fallback
  // ローカル環境または TTY がない場合の代替処理。
  await clipboardy.write(text);
};

// 【補足】ブラウザーで URL を開くときに実行する OS コマンド名を返す（macOS: open、Windows: start、Linux: xdg-open）。
// 【補足】この harness/cli パッケージ内では現在テスト（commandUtils.test.ts）からのみ参照されている（packages/cli 側の同名ファイルでは /setup-github コマンドが使用）。
export const getUrlOpenCommand = (): string => {
  // --- Determine the OS-specific command to open URLs ---
  // OS ごとに URL を開くコマンドを決める。
  let openCmd: string;
  switch (process.platform) {
    case 'darwin':
      openCmd = 'open';
      break;
    case 'win32':
      openCmd = 'start';
      break;
    case 'linux':
      openCmd = 'xdg-open';
      break;
    default:
      // Default to xdg-open, which appears to be supported for the less popular operating systems.
      // 利用例の少ない OS でも使えるとみられる xdg-open を既定にする。
      openCmd = 'xdg-open';
      runLogger.warn(
        `Unknown platform: ${process.platform}. Attempting to open URLs with: ${openCmd}.`,
      );
      break;
  }
  return openCmd;
};

/**
 * Determines if a slash command should auto-execute when selected.
 *
 * All built-in commands have autoExecute explicitly set to true or false.
 * Custom commands (.toml files) and extension commands without this flag
 * will default to false (safe default - won't auto-execute).
 *
 * @param command The slash command to check
 * @returns true if the command should auto-execute on Enter
 */
// 選択したスラッシュコマンドを Enter で自動実行するかを判定する。
// 組み込みコマンドはすべて autoExecute を明示している。
// TOML のカスタムコマンドや拡張コマンドでこのフラグがない場合は false とし、自動実行を避ける。
// 対象の command を自動実行する場合に true を返す。
export function isAutoExecutableCommand(
  command: SlashCommand | undefined | null,
): boolean {
  if (!command) {
    return false;
  }

  // Simply return the autoExecute flag value, defaulting to false if undefined
  // autoExecute の値をそのまま返す。
  // 未定義なら false。
  return command.autoExecute ?? false;
}
