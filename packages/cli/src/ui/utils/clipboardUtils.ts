/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OS のクリップボードとのやり取りをまとめたユーティリティ。
// - writeOsc52: OSC 52 エスケープシーケンスで端末経由のコピー（SSH 越しでも動く）
// - clipboardHasImage / saveClipboardImage: クリップボード内の画像を検出し、一時ファイルへ保存
//   （入力欄に画像を貼り付けてモデルに送る機能。packages/cli/src/ui/components/InputPrompt.tsx,
//   ui/contexts/KeypressContext.tsx, OpenTUI 版の ui/opentui/input-prompt.tsx から呼ばれる）
// - readClipboardText: クリップボードのテキストを読み取る（貼り付け処理用）
// - cleanupOldClipboardImages: 保存済みの古い画像ファイルを削除
// Linux は wl-paste（Wayland）/ xclip（X11）の外部コマンド、macOS/Windows はネイティブモジュール
// @teddyzhu/clipboard を主に使う。外部コマンドはタイムアウト付きで spawn し、失敗しても例外を
// 外に出さず false / null を返す方針（貼り付け操作で CLI を落とさないため）。

import * as fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { execSync, spawn } from 'node:child_process';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import { wrapForMultiplexer } from '../../utils/osc.js';
import { fileUriToLocalPath, isFileUri } from './file-uri.js';

const debugLogger = createDebugLogger('CLIPBOARD_UTILS');

// 【補足】外部クリップボードコマンド 1 回あたりのタイムアウト（ミリ秒）。X サーバーが応答しない等で
// コマンドが固まっても入力操作が止まらないようにする。
const PROCESS_TIMEOUT_MS = 5000;

/**
 * Upper bound for one clipboard-tool read. The paste-placeholder mechanism is
 * what carries large pastes, so this sits far above its thresholds; the bound
 * exists so a multi-hundred-MB selection cannot accumulate in memory until the
 * process dies on the platform string-length limit.
 *
 * 日本語
 * クリップボードツールからの 1 回の読み取りの上限。大きな貼り付けを運ぶのは貼り付けプレースホルダー
 * の仕組み（長文を短いプレースホルダー表示に置き換える機能）なので、この値はそのしきい値よりはるかに
 * 大きい。この上限があるのは、数百 MB の選択範囲がメモリに溜まり続けて、プラットフォームの
 * 文字列長上限でプロセスが落ちるのを防ぐため。
 */
const MAX_CLIPBOARD_TEXT_BYTES = 16 * 1024 * 1024;

/**
 * Write text to clipboard via OSC 52 escape sequence (works over SSH).
 * @param text - Text to copy to clipboard
 * @returns true if sequence was written, false if no TTY available or text too large
 *
 * 日本語
 * OSC 52 エスケープシーケンスでテキストをクリップボードに書き込む（SSH 越しでも動作する）。
 * 【補足】OSC 52 は「端末エミュレーターにクリップボードへの書き込みを依頼する」制御シーケンスで、
 * 端末側が対応していれば、リモートホスト上の CLI からでも手元の PC のクリップボードにコピーできる。
 * 呼び出し元: commandUtils.ts の copyToClipboard()（xclip/xsel が使えないときのフォールバック）、
 * ui/hooks/vim.ts（vim モードのヤンク）。
 * 引数 text: クリップボードにコピーするテキスト
 * 戻り値: シーケンスを書き込めたら true。TTY が無い、またはテキストが大きすぎる場合は false
 * （書き込みは非同期なので、true は「端末が受理した」ことまでは保証しない）
 */
export function writeOsc52(text: string): boolean {
  try {
    // Prevent multi-megabyte escape sequences that can crash/hang terminals.
    // iTerm2 caps at ~100KB base64, xterm at ~8KB. 75KB utf-8 ~ 100KB base64.
    // 数 MB のエスケープシーケンスは端末をクラッシュ・ハングさせ得るので防ぐ。
    // iTerm2 は base64 で約 100KB、xterm は約 8KB が上限。UTF-8 の 75KB は base64 で約 100KB。
    const MAX_OSC52_BYTES = 75_000;
    if (Buffer.byteLength(text, 'utf-8') > MAX_OSC52_BYTES) {
      debugLogger.warn(
        `writeOsc52: text too large (${Buffer.byteLength(text, 'utf-8')} bytes), skipping`,
      );
      return false;
    }
    const base64 = Buffer.from(text, 'utf-8').toString('base64');
    // OSC 52: \x1b]52;c;<base64>\x07 (c = clipboard)
    // OSC 52 の形式: \x1b]52;c;<base64>\x07（c = クリップボード）
    // 【補足】wrapForMultiplexer() は tmux / screen などの端末多重化ソフト内でも外側の端末に
    // シーケンスが届くよう、パススルー用の形式で包む（packages/cli/src/utils/osc.ts）。
    const sequence = wrapForMultiplexer(`\x1b]52;c;${base64}\x07`);
    // Prefer stderr to avoid Ink's stdout rendering pipeline
    // Ink（React ベースの TUI ライブラリ）の stdout 描画処理に割り込まないよう、stderr を優先する
    const stream = process.stderr.isTTY
      ? process.stderr
      : process.stdout.isTTY
        ? process.stdout
        : null;
    if (!stream) {
      debugLogger.warn(
        'OSC 52 clipboard requires a TTY; stdout/stderr not connected to terminal',
      );
      return false;
    }
    stream.write(sequence, (err) => {
      if (err) debugLogger.warn('writeOsc52: async write failed:', err);
    });
    return true;
  } catch (e) {
    debugLogger.warn('writeOsc52 failed:', e);
    return false;
  }
}

// Track which tool works on Linux to avoid redundant checks/failures
// Linux でどのツールが使えるかを記録し、重複したチェックや失敗を避ける
// 【補足】undefined = 未判定、null = 使えるツール無し、文字列 = 判定済みのツール名、の 3 状態。
let linuxClipboardTool: 'wl-paste' | 'xclip' | null | undefined;

// Cache for wl-paste selection types (reset after each paste operation)
// wl-paste の選択データ型（MIME タイプ一覧）のキャッシュ（貼り付け操作のたびにリセット）
let cachedWlPasteTypes: string[] | null = null;

// Cache for @teddyzhu/clipboard module (macOS/Windows fallback)
// @teddyzhu/clipboard モジュールのキャッシュ（macOS/Windows 用のフォールバック）
// 【補足】ネイティブモジュールの型定義を使わないため any を許可している（下の eslint-disable）。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let clipboardModulePromise: Promise<any | null> | null = null;

/**
 * Get and cache the @teddyzhu/clipboard module.
 * Only used on macOS/Windows as fallback for Linux platform-native tools.
 *
 * 日本語
 * @teddyzhu/clipboard モジュールを取得してキャッシュする。
 * Linux のプラットフォーム固有ツール（wl-paste / xclip）の代わりとして、macOS/Windows でのみ使う。
 * 【補足】動的 import（`import(modName)`）で遅延読み込みし、Promise 自体をキャッシュするので
 * 並行して呼ばれても読み込みは 1 回だけ。モジュール名を変数経由にしているのは、バンドラー
 * （esbuild）にネイティブモジュールを静的に解決・同梱させないためと思われる【推測】。
 * 読み込み失敗時は null を返し、画像貼り付け機能だけが使えなくなる（CLI 自体は動く）。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function getClipboardModule(): Promise<any | null> {
  if (!clipboardModulePromise) {
    const modName = '@teddyzhu/clipboard';
    clipboardModulePromise = import(modName).catch(() => {
      debugLogger.error(
        'Failed to load @teddyzhu/clipboard native module. Clipboard image features will be unavailable.',
      );
      return null;
    });
  }
  return clipboardModulePromise;
}

/**
 * Reset the cached Linux clipboard tool. Used for testing.
 * （キャッシュした Linux のクリップボードツールをリセットする。テスト用）
 */
export function resetLinuxClipboardTool(): void {
  linuxClipboardTool = undefined;
  cachedWlPasteTypes = null;
}

// 【補足】Wayland セッションかどうか。XDG_SESSION_TYPE=wayland、または WAYLAND_DISPLAY が
// 設定されていれば true（WSL2 では前者が未設定でも後者だけ設定されることがある）。
// commandUtils.ts の copyToClipboard() でも wl-copy を使うかの判定に使われる。
export function isWaylandSession(): boolean {
  return (
    process.env['XDG_SESSION_TYPE']?.toLowerCase() === 'wayland' ||
    Boolean(process.env['WAYLAND_DISPLAY'])
  );
}

/**
 * Detect the Linux clipboard tool.
 * Handles WSL2 where XDG_SESSION_TYPE may be unset but WAYLAND_DISPLAY is set.
 *
 * 日本語
 * Linux のクリップボードツールを検出する。
 * XDG_SESSION_TYPE が未設定でも WAYLAND_DISPLAY が設定されている WSL2 にも対応する。
 * 【補足】Wayland なら wl-paste、X11（または DISPLAY あり）なら xclip を候補にし、
 * `command -v` で実在を確認する。結果はモジュール変数 linuxClipboardTool にキャッシュする。
 */
function getLinuxClipboardTool(): 'wl-paste' | 'xclip' | null {
  if (linuxClipboardTool !== undefined) return linuxClipboardTool;

  const sessionType = process.env['XDG_SESSION_TYPE'];
  const display = process.env['DISPLAY'];

  let toolName: 'wl-paste' | 'xclip' | null = null;

  if (isWaylandSession()) {
    toolName = 'wl-paste';
  } else if (sessionType === 'x11' || display) {
    toolName = 'xclip';
  } else {
    linuxClipboardTool = null;
    return null;
  }

  try {
    execSync('command -v ' + toolName, { stdio: 'ignore' });
    linuxClipboardTool = toolName;
    return toolName;
  } catch {
    debugLogger.warn(`${toolName} not found`);
    linuxClipboardTool = null;
    return null;
  }
}

/**
 * Helper to save command stdout to a file with timeout and proper cleanup.
 *
 * 日本語
 * コマンドの標準出力を、タイムアウトと適切な後始末付きでファイルに保存するヘルパー。
 * 【補足】手順:
 * 1. 保存先を O_EXCL（既存なら失敗）で作成。既に存在すれば false（シンボリックリンク攻撃対策）
 * 2. コマンドを spawn し、stdout をファイルストリームへ pipe
 * 3. タイムアウト・spawn 失敗・ストリームエラー・非 0 終了のいずれかで false
 * 4. 正常終了後、ファイルの書き込み完了を待ち、サイズが 0 より大きければ true
 * safeResolve() は複数のイベントから呼ばれても 1 回だけ resolve し、子プロセスとストリームを片付ける。
 */
async function saveFromCommand(
  command: string,
  args: string[],
  destination: string,
): Promise<boolean> {
  // Open with O_EXCL first to refuse symlink following.
  // If file already exists (race), return false immediately.
  // シンボリックリンクをたどらないよう、まず O_EXCL 付きで開く。
  // ファイルが既に存在する（競合）場合は即座に false を返す。
  let fd;
  try {
    fd = await fs.open(
      destination,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
    );
  } catch {
    return false;
  }

  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const fileStream = fd.createWriteStream();
    let stderr = '';
    let resolved = false;

    const safeResolve = (value: boolean) => {
      if (!resolved) {
        resolved = true;
        try {
          if (!child.killed) child.kill();
        } catch {
          /* ignore */
          // 無視する（後始末の失敗は結果に影響しないため）
        }
        try {
          fileStream.destroy();
        } catch {
          /* ignore */
          // 無視する（後始末の失敗は結果に影響しないため）
        }
        resolve(value);
      }
    };

    const timer = setTimeout(() => {
      debugLogger.debug(`${command} timed out after ${PROCESS_TIMEOUT_MS}ms`);
      safeResolve(false);
    }, PROCESS_TIMEOUT_MS);

    child.stderr.on('data', (data: Buffer) => {
      stderr += data.toString();
    });

    child.stdout.pipe(fileStream);

    child.stdout.on('error', (err) => {
      debugLogger.debug(`stdout error for ${command}:`, err);
      clearTimeout(timer);
      safeResolve(false);
    });

    child.on('error', (err) => {
      debugLogger.debug(`Failed to spawn ${command}:`, err);
      clearTimeout(timer);
      safeResolve(false);
    });

    fileStream.on('error', (err) => {
      debugLogger.debug(`File stream error for ${destination}:`, err);
      clearTimeout(timer);
      safeResolve(false);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (resolved) return;

      if (code !== 0) {
        debugLogger.debug(
          `${command} exited with code ${code}. Args: ${args.join(' ')}`,
        );
        if (stderr) debugLogger.debug(`${command} stderr: ${stderr.trim()}`);
        safeResolve(false);
        return;
      }

      // 【補足】子プロセスの close 時点では、まだファイルへの書き込みが終わっていないことがある。
      // そのためストリームの finish（または close）を待ってからファイルサイズを確認する。
      const checkFile = () => {
        fs.stat(destination)
          .then((stats) => {
            safeResolve(stats.size > 0);
          })
          .catch(() => {
            safeResolve(false);
          });
      };

      if (fileStream.writableFinished) {
        checkFile();
      } else {
        fileStream.on('finish', checkFile);
        fileStream.on('close', () => {
          if (!resolved) checkFile();
        });
      }
    });
  });
}

/**
 * Linux clipboard tools report "there is nothing on the clipboard" with the
 * same non-zero exit code they use for a real query failure, so an exit code
 * alone cannot separate "clipboard unreachable" from "clipboard legitimately
 * empty". Their stderr wording can. Verified against upstream sources:
 * - xclip 0.13, the release Debian/Ubuntu/Fedora ship: `-t TARGETS -o` on a
 *   selection nobody owns takes the `XCLIB_XCOUT_BAD_TARGET` branch that has
 *   no fallback left, prints `Error: target TARGETS not available` and returns
 *   `EXIT_FAILURE` (xclip.c:468).
 * - xclip git master, unreleased: the same case is routed through
 *   `errconvsel()` (xcprint.c:136, called from xclip.c:778) and prints
 *   `xclip: Error: There is no owner for the CLIPBOARD selection`. Released
 *   0.13 has no `errconvsel()` at all, so this wording on its own classifies
 *   nothing on a shipped xclip — both markers are needed.
 * - wl-paste: `bail()` in src/util/misc.h is `fprintf(stderr, ...) + exit(1)`,
 *   called with `Nothing is copied` from v2.2.0 on (src/wl-paste.c:252) and
 *   `No selection` in v1.0.0–v2.1.0 (src/wl-paste.c:187) when there is no
 *   offer. Both markers are needed — the wording split is at v2.2.0, not at
 *   the 2.x boundary, so v2.0.0/v2.1.0 still print `No selection`.
 *
 * 日本語
 * Linux のクリップボードツールは、「クリップボードに何も無い」ことを、実際の問い合わせ失敗と同じ
 * 非 0 の終了コードで報告する。そのため終了コードだけでは「クリップボードに到達できない」と
 * 「正当に空である」を区別できないが、stderr の文言なら区別できる。上流のソースで確認済み:
 * - xclip 0.13（Debian/Ubuntu/Fedora が配布しているリリース）: 誰も所有していない選択範囲に対する
 *   `-t TARGETS -o` は、フォールバックの残っていない `XCLIB_XCOUT_BAD_TARGET` 分岐に入り、
 *   `Error: target TARGETS not available` を出力して `EXIT_FAILURE` を返す（xclip.c:468）。
 * - xclip の git master（未リリース）: 同じケースは `errconvsel()`（xcprint.c:136、xclip.c:778 から
 *   呼ばれる）を通り、`xclip: Error: There is no owner for the CLIPBOARD selection` を出力する。
 *   リリース版 0.13 には `errconvsel()` 自体が無いので、この文言だけでは配布版 xclip で何も分類
 *   できない。両方のマーカーが必要。
 * - wl-paste: src/util/misc.h の `bail()` は `fprintf(stderr, ...) + exit(1)` で、選択データの
 *   提供が無いとき v2.2.0 以降は `Nothing is copied`（src/wl-paste.c:252）、v1.0.0〜v2.1.0 では
 *   `No selection`（src/wl-paste.c:187）を引数に呼ばれる。両方のマーカーが必要 — 文言が変わったのは
 *   v2.2.0 であって 2.x の境界ではないので、v2.0.0/v2.1.0 はまだ `No selection` を出力する。
 */
const EMPTY_CLIPBOARD_STDERR_MARKERS = [
  'target TARGETS not available',
  'no owner for the',
  'Nothing is copied',
  'No selection',
];

/**
 * Whether a non-zero exit's stderr says the clipboard is simply empty rather
 * than that the query failed.
 *
 * 日本語
 * 非 0 終了時の stderr が、問い合わせの失敗ではなく「クリップボードが単に空」であることを示すか。
 */
function isEmptyClipboardError(stderr: string): boolean {
  return EMPTY_CLIPBOARD_STDERR_MARKERS.some((marker) =>
    stderr.includes(marker),
  );
}

/**
 * Image types the save path writes. Case-sensitive and exact, matching what
 * the enumeration has always accepted: `image/bmp` is there because WSL2
 * exposes the Windows clipboard as BMP.
 *
 * 日本語
 * 保存処理が書き出す画像タイプ。大文字小文字を区別した完全一致で、従来から列挙処理が受け付けてきた
 * ものと同じ。`image/bmp` があるのは、WSL2 が Windows のクリップボードを BMP として公開するため。
 */
const CLIPBOARD_IMAGE_TYPES = new Set(['image/png', 'image/bmp']);

/**
 * Check if the clipboard contains an image using the specified tool.
 * Merged function replacing checkWlPasteForImage and checkXclipForImage.
 * For wl-paste, caches the result for reuse by saveClipboardImage.
 * @param onUnavailable Called when the query itself fails (a non-zero exit
 *   that is not merely an empty clipboard, spawn error/throw, timeout) — as
 *   opposed to a successful query that simply finds no image, or an empty
 *   clipboard, both of which stay quiet.
 *
 * 日本語
 * 指定したツールで、クリップボードに画像があるかを確認する。
 * checkWlPasteForImage と checkXclipForImage を統合した関数。
 * wl-paste の場合は、saveClipboardImage で再利用できるよう結果をキャッシュする。
 * onUnavailable: 問い合わせ自体が失敗したとき（単にクリップボードが空というだけではない非 0 終了、
 *   spawn のエラー/例外、タイムアウト）に呼ばれる。問い合わせは成功したが画像が無かった場合や、
 *   クリップボードが空の場合は、どちらも何も通知しない。
 * 【補足】onUnavailable は呼び出し側（clipboardHasImage）が「クリップボードに到達できない」ことを
 * ユーザーに知らせるためのコールバック。
 */
async function checkClipboardForImage(
  command: string,
  args: string[],
  onUnavailable?: () => void,
): Promise<boolean> {
  // For wl-paste --list-types, cache the result
  // wl-paste --list-types の場合は結果をキャッシュする
  if (
    command === 'wl-paste' &&
    args.length === 1 &&
    args[0] === '--list-types'
  ) {
    const types = await getWlPasteImageTypes(onUnavailable);
    return types.length > 0;
  }

  return new Promise<boolean>((resolve) => {
    try {
      const child = spawn(command, args, {
        // fd 2 is captured so a non-zero exit can be diagnosed rather than
        // merely reported, and so the benign "clipboard is empty" exit can be
        // told apart from a real failure that shares its exit code.
        // fd 2（stderr）を取得するのは、非 0 終了を単に報告するのではなく診断できるようにするため、
        // また同じ終了コードを共有する「クリップボードが空」という無害な終了を本当の失敗と
        // 区別できるようにするため。
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      // Node delivers `close` after a spawn `error` (carrying the negated
      // errno) and after a timeout `kill()` (with `code === null`). Without a
      // settle latch the close handler re-enters its non-zero branch for a
      // query that has already been reported, so the debug log this function
      // added for diagnosis records an exit code the process never had and
      // `onUnavailable` fires twice for one failure. Same guard, same reason,
      // as `resolved` in saveFromCommand above.
      //
      // 日本語
      // Node は spawn の `error` の後（符号反転した errno 付き）と、タイムアウトによる `kill()` の後
      // （`code === null`）にも `close` を届ける。決着済みのラッチ（settle latch）が無いと、既に報告
      // 済みの問い合わせに対して close ハンドラーが非 0 分岐に再突入し、この関数が診断用に追加した
      // デバッグログにプロセスが実際には返していない終了コードが記録され、1 回の失敗で
      // `onUnavailable` が 2 回呼ばれてしまう。上の saveFromCommand の `resolved` と同じ理由・同じ防御。
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill();
        } catch {
          /* ignore */
          // 無視する（後始末の失敗は結果に影響しないため）
        }
        debugLogger.debug(`${command} timed out after ${PROCESS_TIMEOUT_MS}ms`);
        onUnavailable?.();
        resolve(false);
      }, PROCESS_TIMEOUT_MS);

      child.stdout.on('data', (data: Buffer) => {
        stdout += data.toString();
      });
      child.stderr.on('data', (data: Buffer) => {
        stderr += data.toString();
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        if (code !== 0) {
          // Unconditional, like saveFromCommand's: a tool that exits non-zero
          // without writing to stderr (xclip does) still has to leave the exit
          // code and args behind, or the notify carries no diagnosis.
          // saveFromCommand と同様に無条件でログを出す。stderr に何も書かずに非 0 終了するツール
          // （xclip がそう）でも、終了コードと引数は残しておかないと、通知に診断情報が何も含まれない。
          debugLogger.debug(
            `${command} exited with code ${code}. Args: ${args.join(' ')}`,
          );
          if (stderr) {
            debugLogger.debug(`${command} stderr: ${stderr.trim()}`);
          }
          if (isEmptyClipboardError(stderr)) {
            // The tool was reached and answered correctly: there is simply
            // nothing on the clipboard. That is "no image", not "clipboard
            // unreachable", so stay quiet — warning here would fire on every
            // image-paste keystroke made with an empty clipboard.
            // ツールには到達でき、正しく応答した: 単にクリップボードに何も無いだけ。これは
            // 「クリップボードに到達できない」ではなく「画像が無い」なので通知しない。ここで警告すると、
            // クリップボードが空のまま画像貼り付けのキー操作をするたびに警告が出てしまう。
            resolve(false);
            return;
          }
          // The query itself failed (e.g. the X server is stale or dead), so
          // this is "clipboard unreachable", not "clipboard holds no image".
          // 問い合わせ自体が失敗した（例: X サーバーが古い/停止している）ので、これは
          // 「クリップボードに画像が無い」ではなく「クリップボードに到達できない」。
          onUnavailable?.();
          resolve(false);
          return;
        }
        resolve(
          stdout
            .split('\n')
            .map((line) => line.trim())
            .some((line) => CLIPBOARD_IMAGE_TYPES.has(line)),
        );
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        // With the latch suppressing the close handler's fabricated exit code,
        // this is a spawn failure's only trace — same line saveFromCommand
        // logs for the same event.
        // ラッチが close ハンドラーのでっち上げの終了コードを抑止するので、spawn 失敗の痕跡はこれだけ。
        // 同じイベントに対して saveFromCommand が出すのと同じログ行。
        debugLogger.debug(`Failed to spawn ${command}:`, err);
        onUnavailable?.();
        resolve(false);
      });
    } catch {
      onUnavailable?.();
      resolve(false);
    }
  });
}

/**
 * Checks if the system clipboard contains an image.
 * Uses platform-native tools (wl-paste/xclip) on Linux.
 * @param onUnavailable Called when no clipboard backend can be reached: the
 *   macOS/Windows native module cannot load, Linux has no wl-paste/xclip, or
 *   the detected Linux tool's clipboard query fails. Not called when the
 *   query succeeds and the clipboard simply holds no image, nor when the tool
 *   reports an empty clipboard (which exits non-zero but is a correct
 *   answer).
 * @returns true if clipboard contains an image
 *
 * 日本語
 * システムのクリップボードに画像が含まれているかを確認する。
 * Linux ではプラットフォーム固有のツール（wl-paste/xclip）を使う。
 * onUnavailable: どのクリップボードバックエンドにも到達できないときに呼ばれる。つまり macOS/Windows の
 *   ネイティブモジュールが読み込めない、Linux に wl-paste/xclip が無い、または検出した Linux ツールでの
 *   問い合わせが失敗した場合。問い合わせが成功して単に画像が無い場合や、ツールが空のクリップボードを
 *   報告した場合（非 0 終了だが正しい応答）には呼ばれない。
 * 戻り値: クリップボードに画像があれば true
 * 【補足】呼び出し元: ui/contexts/KeypressContext.tsx（貼り付けキー入力時の判定）や
 * ui/components/InputPrompt.tsx。true なら続けて saveClipboardImage() で画像を保存し、
 * 入力欄に `@パス` として添付する流れになる。
 */
export async function clipboardHasImage(
  onUnavailable?: () => void,
): Promise<boolean> {
  cachedWlPasteTypes = null; // Fresh check each time （毎回新しく確認する）
  if (process.platform === 'linux') {
    try {
      const tool = getLinuxClipboardTool();
      if (tool === 'wl-paste') {
        return checkClipboardForImage(
          'wl-paste',
          ['--list-types'],
          onUnavailable,
        );
      }
      if (tool === 'xclip') {
        return checkClipboardForImage(
          'xclip',
          ['-selection', 'clipboard', '-t', 'TARGETS', '-o'],
          onUnavailable,
        );
      }
      // No usable clipboard tool: either there is no display server to reach
      // one through, or the wl-paste/xclip probe failed. Report it instead of
      // failing silently, so callers can tell "no image" from "no tool".
      // 使えるクリップボードツールが無い: ツールを経由して到達すべきディスプレイサーバーが無いか、
      // wl-paste/xclip の存在確認に失敗した。黙って失敗せずに通知し、呼び出し側が「画像が無い」と
      // 「ツールが無い」を区別できるようにする。
      onUnavailable?.();
    } catch (error) {
      debugLogger.error('Error checking clipboard for image:', error);
    }
    return false;
  }

  try {
    const mod = await getClipboardModule();
    if (!mod) {
      onUnavailable?.();
      return false;
    }
    const clipboard = new mod.ClipboardManager();
    return clipboard.hasFormat('image');
  } catch (error) {
    debugLogger.error('Error checking clipboard for image:', error);
    // The module resolved but the call threw, so "no image" and "unreachable
    // clipboard backend" would otherwise be indistinguishable to the caller.
    // モジュールは読み込めたが呼び出しが例外を投げた。通知しないと、呼び出し側にとって
    // 「画像が無い」と「クリップボードのバックエンドに到達できない」が区別できなくなる。
    onUnavailable?.();
    return false;
  }
}

/**
 * How a reported selection type is consumed, derived from the names the
 * standards define rather than from a list of types this code has heard of.
 *
 * X11 and Wayland describe the same content under several names at once: the
 * ICCCM defines `TEXT`, `STRING` and `UTF8_STRING` as the standard text atoms
 * and `TARGETS`, `MULTIPLE`, `SAVE_TARGETS`, `DELETE`, `INCR`, `TIMESTAMP` and
 * `VERSION` as selection bookkeeping, while Wayland sources name their content
 * with MIME types. So a type is readable text when it is one of the named text
 * atoms, and readable-but-secondary when it is any other `text/*`; nothing else
 * is requested, which is what keeps `TARGETS` itself from being read back as
 * content.
 *
 * 日本語
 * 報告された選択データ型（selection type）をどう扱うか。この分類は、このコードが知っている型の
 * 一覧からではなく、標準規格が定める名前から導いている。
 *
 * X11 と Wayland は、同じ内容を同時に複数の名前で表現する。ICCCM（X11 のクライアント間通信規約）は
 * `TEXT`・`STRING`・`UTF8_STRING` を標準のテキスト atom として、`TARGETS`・`MULTIPLE`・
 * `SAVE_TARGETS`・`DELETE`・`INCR`・`TIMESTAMP`・`VERSION` を選択範囲の管理用（bookkeeping）として
 * 定義している。一方 Wayland のデータ提供元は内容を MIME タイプで名付ける。そこで、名前付きの
 * テキスト atom のいずれかなら「読めるテキスト（plain）」、それ以外の `text/*` なら「読めるが二次的
 * （other）」とし、それ以外は要求しない。こうすることで `TARGETS` 自体が内容として読み返されるのを防ぐ。
 * 【補足】`'plain' | 'other'` は文字列リテラルのユニオン型で、Java の 2 値 enum に相当する。
 */
type ClipboardTextTier = 'plain' | 'other';

interface ClipboardType {
  /** Type name exactly as the tool reported it, for asking it back. （ツールが報告したままの型名。その型でデータを要求し直すために使う） */
  raw: string;
  tier: ClipboardTextTier;
}

/** ICCCM text atoms plus the MIME plain-text type: always the preferred read. （ICCCM のテキスト atom と MIME の plain text 型。常に優先して読む） */
// 【補足】比較は baseTypeName() で小文字化した後に行うため、ここも小文字で持つ。
const PLAIN_TEXT_TYPES = new Set([
  'text/plain',
  'utf8_string',
  'string',
  'text',
]);

/**
 * Fidelity order inside the plain tier. ICCCM leaves the advertisement order
 * to the selection owner, but `STRING` is Latin-1 and `TEXT` is compound text
 * while the rest carry UTF-8, so the legacy atoms are read only when no UTF-8
 * offer was made — otherwise a Latin-1 payload would win the tier and be
 * decoded with the wrong codec.
 *
 * 日本語
 * plain 階層内での忠実度の順位。ICCCM は提示（advertisement）の順序を選択範囲の所有者に任せているが、
 * `STRING` は Latin-1、`TEXT` は compound text で、それ以外は UTF-8 を運ぶ。そのため、UTF-8 の提供が
 * 無い場合にだけレガシーの atom を読む。そうしないと Latin-1 のデータがこの階層で選ばれ、間違った
 * 文字コードでデコードされてしまう。
 */
const PLAIN_TIER_ORDER = ['text/plain', 'utf8_string', 'string', 'text'];

/** Selection bookkeeping properties, which are never content. （選択範囲の管理用プロパティ。決して内容ではない） */
const BOOKKEEPING_TYPES = new Set([
  'targets',
  'multiple',
  'save_targets',
  'delete',
  'incr',
  'timestamp',
  'version',
]);

/** Type name without parameters or case: `Text/Plain;charset=UTF-8` → `text/plain`. （パラメータを除き小文字化した型名） */
function baseTypeName(name: string): string {
  return name.trim().toLowerCase().split(';')[0].trim();
}

/**
 * Classify a reported type, ignoring parameters
 * (`text/plain;charset=utf-8` is plain text) and letter case.
 *
 * 日本語
 * 報告された型を分類する。パラメータ（`text/plain;charset=utf-8` は plain text 扱い）と
 * 大文字小文字は無視する。管理用の型や text/* 以外は null（読まない）。
 */
function classifyClipboardType(name: string): ClipboardTextTier | null {
  const base = baseTypeName(name);
  if (BOOKKEEPING_TYPES.has(base)) {
    return null;
  }
  if (PLAIN_TEXT_TYPES.has(base)) {
    return 'plain';
  }
  return base.startsWith('text/') ? 'other' : null;
}

/** Ask the tool for one specific type it already said it has. （ツールが「持っている」と報告済みの特定の型でデータを要求する引数を作る） */
function clipboardReadArgs(tool: 'wl-paste' | 'xclip', type: string): string[] {
  return tool === 'wl-paste'
    ? ['--no-newline', '--type', type]
    : ['-selection', 'clipboard', '-t', type, '-o'];
}

/**
 * Resolved when a read is discarded for exceeding MAX_CLIPBOARD_TEXT_BYTES —
 * kept distinct from the empty-string failures so a caller looping over a
 * selection's offered types can stop instead of re-reading the same oversized
 * content once per type.
 *
 * 日本語
 * MAX_CLIPBOARD_TEXT_BYTES を超えたために読み取りを破棄したときに resolve される値。空文字列による
 * 失敗とは区別しておき、選択範囲が提供する型を順に試すループを持つ呼び出し側が、同じ巨大な内容を
 * 型ごとに読み直さずに打ち切れるようにする。
 * 【補足】`unique symbol` 型は、この 1 つの Symbol 値だけを表す型。文字列と衝突しない番兵値
 * （sentinel）として使い、戻り値型 `string | typeof READ_DISCARDED_FOR_SIZE` で区別できる。
 */
const READ_DISCARDED_FOR_SIZE: unique symbol = Symbol('readDiscardedForSize');

/**
 * Capture stdout from a clipboard tool. Anything that is not a successful read
 * — empty clipboard, unreachable tool, spawn failure, timeout — resolves to an
 * empty string, so callers do not have to distinguish them. A payload over the
 * size cap resolves to READ_DISCARDED_FOR_SIZE instead: the cap says something
 * about the content, not about this one type, so retrying another offered type
 * would just read the same oversized payload again. Whether a successful read
 * is actually worth pasting is left to the caller to judge.
 *
 * 日本語
 * クリップボードツールの標準出力を取得する。読み取りが成功しなかった場合（クリップボードが空、
 * ツールに到達できない、spawn 失敗、タイムアウト）はすべて空文字列で resolve するので、呼び出し側は
 * それらを区別しなくてよい。サイズ上限を超えたデータは代わりに READ_DISCARDED_FOR_SIZE で resolve
 * する: 上限超過はこの 1 つの型ではなく内容そのものの性質なので、提供されている別の型で再試行しても
 * 同じ巨大なデータを読み直すだけになるため。成功した読み取りが実際に貼り付ける価値があるかの判断は
 * 呼び出し側に任せる。
 * 【補足】latin1Fallback=true のとき、UTF-8 として不正なバイト列は Latin-1 としてデコードし直す
 * （ICCCM の STRING / TEXT 型用）。
 */
async function readStdout(
  command: string,
  args: string[],
  latin1Fallback = false,
): Promise<string | typeof READ_DISCARDED_FOR_SIZE> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      debugLogger.debug(`Failed to spawn ${command} ${args.join(' ')}:`, error);
      resolve('');
      return;
    }

    // Bytes are accumulated and decoded once: a pipe chunk can end inside a
    // multi-byte UTF-8 sequence, and decoding each chunk on arrival splices
    // U+FFFD into the clipboard text at every boundary.
    // バイト列を貯めて最後に 1 回だけデコードする: パイプのチャンクはマルチバイトの UTF-8 シーケンスの
    // 途中で切れることがあり、チャンクごとにデコードすると境界ごとに U+FFFD（置換文字）が
    // クリップボードのテキストに混入してしまう。
    const chunks: Buffer[] = [];
    let received = 0;
    // `close` follows a spawn `error` and a timeout `kill()` as well, so
    // without this latch a single failed query would resolve twice and the
    // caller's loop would see a stale value.
    // `close` は spawn の `error` やタイムアウトの `kill()` の後にも届くので、このラッチが無いと
    // 1 回の失敗した問い合わせが 2 回 resolve され、呼び出し側のループが古い値を見てしまう。
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        /* ignore */
        // 無視する（後始末の失敗は結果に影響しないため）
      }
      debugLogger.debug(
        `${command} ${args.join(' ')} timed out after ${PROCESS_TIMEOUT_MS}ms`,
      );
      resolve('');
    }, PROCESS_TIMEOUT_MS);

    const done = (value: string | typeof READ_DISCARDED_FOR_SIZE) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    child.stdout.on('data', (data: Buffer) => {
      // The child may outlive an abandoned read (SIGTERM is best-effort), so
      // once settled a late chunk must neither accumulate nor re-enter the
      // over-cap kill/log branch.
      // 読み取りを放棄した後も子プロセスが生き残ることがある（SIGTERM はベストエフォート）。
      // そのため決着後に遅れて届いたチャンクは、貯めることも、上限超過時の kill/ログ分岐に
      // 再突入することもしてはならない。
      if (settled) return;
      received += data.length;
      if (received > MAX_CLIPBOARD_TEXT_BYTES) {
        try {
          child.kill();
        } catch {
          /* ignore */
          // 無視する（後始末の失敗は結果に影響しないため）
        }
        debugLogger.debug(
          `${command} ${args.join(' ')} exceeded ${MAX_CLIPBOARD_TEXT_BYTES} bytes; discarding the read`,
        );
        done(READ_DISCARDED_FOR_SIZE);
        return;
      }
      chunks.push(data);
    });
    child.on('error', (err) => {
      debugLogger.debug(`Failed to spawn ${command} ${args.join(' ')}:`, err);
      done('');
    });
    child.on('close', (code) => {
      if (code === 0) {
        const bytes = Buffer.concat(chunks);
        let text: string;
        try {
          // ICCCM STRING is Latin-1 (and TEXT its compound-text sibling), so
          // an invalid UTF-8 payload means the owner sent the legacy
          // encoding and those offers retry as Latin-1. Validity, not the
          // presence of U+FFFD, decides: a well-formed UTF-8 payload may
          // legitimately contain a replacement character.
          // ICCCM の STRING は Latin-1（TEXT はその仲間の compound text）なので、UTF-8 として不正な
          // データは所有者がレガシーのエンコーディングで送ってきたことを意味し、それらの提供は
          // Latin-1 として再試行する。判断基準は U+FFFD の有無ではなく妥当性: 正しい形式の UTF-8 データが
          // 正当に置換文字を含むこともあるため。
          // 【補足】`fatal: true` の TextDecoder は不正なバイト列で例外を投げるので、catch 側に分岐する。
          text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
          text = latin1Fallback
            ? bytes.toString('latin1')
            : bytes.toString('utf8');
        }
        done(text);
      } else {
        debugLogger.debug(
          `${command} ${args.join(' ')} exited with code ${code}`,
        );
        done('');
      }
    });
  });
}

/**
 * Enumerate the selection types wl-paste reports for the clipboard.
 * Uses cached result if available to avoid redundant calls.
 * @param onUnavailable Called when the wl-paste query fails (a non-zero exit
 *   that is not merely an empty clipboard, spawn error, timeout). A
 *   successful query that lists no usable type stays quiet, and so does an
 *   empty clipboard.
 *
 * 日本語
 * wl-paste がクリップボードについて報告する選択データ型を列挙する。
 * 重複呼び出しを避けるため、キャッシュがあればそれを使う。
 * onUnavailable: wl-paste の問い合わせが失敗したとき（単にクリップボードが空というだけではない
 *   非 0 終了、spawn エラー、タイムアウト）に呼ばれる。成功したが使える型が 1 つも無い場合や、
 *   クリップボードが空の場合は通知しない。
 * 【補足】成功時の結果だけを cachedWlPasteTypes にキャッシュする（失敗結果はキャッシュしない）。
 */
async function listWlPasteTypes(onUnavailable?: () => void): Promise<string[]> {
  // Return cached result if available
  // キャッシュがあればそれを返す
  if (cachedWlPasteTypes !== null) {
    return cachedWlPasteTypes;
  }

  return new Promise<string[]>((resolve) => {
    let child;
    try {
      child = spawn('wl-paste', ['--list-types'], {
        // fd 2 is captured: an empty clipboard and a real failure share the
        // same non-zero exit code, and only stderr tells them apart.
        // fd 2（stderr）を取得する: クリップボードが空の場合と本当の失敗は同じ非 0 終了コードを
        // 共有し、区別できるのは stderr だけだから。
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      // Do NOT cache failed result (spawn throw)
      // Logged, not swallowed: the save path calls this without an
      // onUnavailable callback, so this is the only trace a throw leaves.
      //
      // 日本語
      // 失敗した結果（spawn の例外）はキャッシュしない。
      // 握りつぶさずにログを出す: 保存処理は onUnavailable コールバック無しでこれを呼ぶので、
      // 例外が残す痕跡はこのログだけになる。
      debugLogger.error('Failed to spawn wl-paste --list-types:', error);
      onUnavailable?.();
      resolve([]);
      return;
    }
    let stdout = '';
    let stderr = '';
    // Same latch as checkClipboardForImage: `close` follows both a spawn
    // `error` and a timeout `kill()`, and re-entering the close handler for an
    // already-reported query would log an exit code the process never had,
    // notify twice, and — on the timeout/error paths — risk reaching the
    // `cachedWlPasteTypes = types` line that must stay success-only.
    //
    // 日本語
    // checkClipboardForImage と同じラッチ: `close` は spawn の `error` の後にもタイムアウトの
    // `kill()` の後にも届く。報告済みの問い合わせで close ハンドラーに再突入すると、プロセスが実際には
    // 返していない終了コードをログに出し、2 回通知し、さらにタイムアウト/エラー経路では、成功時専用で
    // なければならない `cachedWlPasteTypes = types` の行に到達する危険がある。
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        /* ignore */
        // 無視する（後始末の失敗は結果に影響しないため）
      }
      debugLogger.debug(
        `wl-paste --list-types timed out after ${PROCESS_TIMEOUT_MS}ms`,
      );
      // Do NOT cache failed result (timeout)
      // 失敗した結果（タイムアウト）はキャッシュしない
      onUnavailable?.();
      resolve([]);
    }, PROCESS_TIMEOUT_MS);

    child.stdout.on('data', (data: Buffer) => {
      stdout += data.toString();
    });
    child.stderr.on('data', (data: Buffer) => {
      stderr += data.toString();
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (code !== 0) {
        // Do NOT cache failed result
        // Unconditional, like saveFromCommand's: an empty stderr still has to
        // leave the exit code behind, or the notify carries no diagnosis.
        //
        // 日本語
        // 失敗した結果はキャッシュしない。
        // saveFromCommand と同様に無条件でログを出す: stderr が空でも終了コードは残しておかないと、
        // 通知に診断情報が何も含まれない。
        debugLogger.debug(`wl-paste --list-types exited with code ${code}`);
        if (stderr) {
          debugLogger.debug(`wl-paste stderr: ${stderr.trim()}`);
        }
        // `wl-paste --list-types` exits 1 with "Nothing is copied" (>= 2.2) or
        // "No selection" (1.x–2.1) when the clipboard is empty. That is a
        // correct answer, not an unreachable clipboard, so it stays quiet.
        // クリップボードが空のとき、`wl-paste --list-types` は "Nothing is copied"（2.2 以上）または
        // "No selection"（1.x〜2.1）を出して終了コード 1 で終わる。これは到達できないクリップボード
        // ではなく正しい応答なので、通知しない。
        if (!isEmptyClipboardError(stderr)) {
          onUnavailable?.();
        }
        resolve([]);
        return;
      }
      const types = stdout
        .trim()
        .split('\n')
        .map((type) => type.trim())
        .filter(Boolean);
      cachedWlPasteTypes = types;
      resolve(types);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      // Do NOT cache failed result (error)
      // Logged for the same reason as checkClipboardForImage's error handler:
      // the latch removes the close handler's fabricated exit code, so the
      // errno has to be recorded here or the failure leaves no trace.
      //
      // 日本語
      // 失敗した結果（エラー）はキャッシュしない。
      // checkClipboardForImage のエラーハンドラーと同じ理由でログを出す: ラッチが close ハンドラーの
      // でっち上げの終了コードを取り除くので、errno をここで記録しないと失敗の痕跡が残らない。
      debugLogger.debug('Failed to spawn wl-paste --list-types:', err);
      onUnavailable?.();
      resolve([]);
    });
  });
}

/**
 * Image types the save path can write, taken from the same cached enumeration
 * as every other clipboard read.
 *
 * 日本語
 * 保存処理が書き出せる画像タイプ。他のすべてのクリップボード読み取りと同じ、キャッシュ済みの
 * 列挙結果から取り出す。
 */
async function getWlPasteImageTypes(
  onUnavailable?: () => void,
): Promise<string[]> {
  const types = await listWlPasteTypes(onUnavailable);
  return types.filter((type) => CLIPBOARD_IMAGE_TYPES.has(type));
}

/**
 * Enumerate the text the clipboard currently offers, whatever the display
 * server is. Wayland reports selection types directly; X11 exposes the same
 * list through the `TARGETS` atom. A clipboard that cannot be reached simply
 * offers nothing, so a failed enumeration is indistinguishable from an empty
 * one here and needs no separate reporting channel.
 *
 * 日本語
 * ディスプレイサーバーの種類にかかわらず、クリップボードが現在提供しているテキストを列挙する。
 * Wayland は選択データ型を直接報告し、X11 は同じ一覧を `TARGETS` atom を通じて公開する。
 * 到達できないクリップボードは単に何も提供しないので、ここでは列挙の失敗と空の列挙は区別できず、
 * 別の通知経路も必要ない。
 * 【補足】結果はテキストとして読める型（plain / other）だけに絞った ClipboardType の配列。
 */
async function listClipboardTypes(
  tool: 'wl-paste' | 'xclip',
): Promise<ClipboardType[]> {
  const names =
    tool === 'wl-paste'
      ? await listWlPasteTypes()
      : await readStdout(tool, [
          '-selection',
          'clipboard',
          '-t',
          'TARGETS',
          '-o',
        ]).then((targets) =>
          typeof targets === 'string' ? targets.split(/\s+/) : [],
        );

  const types: ClipboardType[] = [];
  for (const name of names) {
    const tier = classifyClipboardType(name);
    if (tier) {
      types.push({ raw: name, tier });
    }
  }
  return types;
}

/**
 * Read text from the clipboard on Linux.
 *
 * The clipboard decides what is readable: only the types it actually lists are
 * requested, and the ICCCM text atoms are asked for before any other `text/*`,
 * so a selection that a browser describes as `text/uri-list` still arrives
 * rather than nothing. Other platforms return `null`, because their text path is
 * the native addon, which is not wired for reads here.
 *
 * Line endings come back as LF regardless of what the selection carried: a
 * Windows clipboard reached through WSL2 is CRLF throughout, and so is the
 * `text/uri-list` format by definition, neither of which belongs in the editor
 * buffer. The trailing line terminator a selection habitually carries is
 * dropped for the same reason — it would otherwise add a stray empty line and
 * inflate the line count the collapse decision reads.
 *
 * 日本語
 * Linux でクリップボードからテキストを読み取る。
 *
 * 何が読めるかはクリップボードが決める: 実際に一覧に載っている型だけを要求し、ICCCM のテキスト atom を
 * 他の `text/*` より先に要求する。そのため、ブラウザが `text/uri-list` として記述する選択範囲も、
 * 何も届かないのではなくちゃんと届く。他のプラットフォームでは `null` を返す。それらのテキスト経路は
 * ネイティブアドオンだが、ここでは読み取り用に配線されていないため。
 *
 * 改行は、選択範囲が何を運んでいたかにかかわらず LF で返す: WSL2 経由で到達する Windows の
 * クリップボードは全体が CRLF で、`text/uri-list` 形式も定義上 CRLF だが、どちらもエディタの
 * バッファにはふさわしくない。選択範囲が習慣的に持つ末尾の改行も同じ理由で落とす。残すと余分な
 * 空行が加わり、折りたたみ判定（長い貼り付けをプレースホルダー表示にするか）が読む行数が膨らむ。
 * 【補足】処理の流れ:
 * 1. Linux 以外、またはツールが無ければ null
 * 2. 提供型を列挙し、plain → other の階層順に、plain 内は PLAIN_TIER_ORDER 順に試す
 * 3. サイズ超過なら即 null、空文字列（失敗）なら次の型へ
 * 4. 改行を正規化し、uri-list ならファイルパスに変換して返す（空白のみなら null）
 * 呼び出し元: ui/components/InputPrompt.tsx と ui/opentui/input-prompt.tsx の貼り付け処理。
 */
export async function readClipboardText(): Promise<string | null> {
  if (process.platform !== 'linux') {
    return null;
  }
  const tool = getLinuxClipboardTool();
  if (!tool) {
    return null;
  }

  const offers = await listClipboardTypes(tool);
  // 【補足】`as const` により tier の型は string ではなく 'plain' | 'other' に絞られる。
  for (const tier of ['plain', 'other'] as const) {
    const tierOffers = offers.filter((offer) => offer.tier === tier);
    if (tier === 'plain') {
      tierOffers.sort(
        (a, b) =>
          PLAIN_TIER_ORDER.indexOf(baseTypeName(a.raw)) -
          PLAIN_TIER_ORDER.indexOf(baseTypeName(b.raw)),
      );
    }
    for (const type of tierOffers) {
      const base = baseTypeName(type.raw);
      const result = await readStdout(
        tool,
        clipboardReadArgs(tool, type.raw),
        base === 'string' || base === 'text',
      );
      if (result === READ_DISCARDED_FOR_SIZE) {
        // Every remaining offer is another conversion of the same oversized
        // content, so it would breach the same cap — stop rather than read
        // 16 MiB per type only to report nothing.
        // 残りの提供はどれも同じ巨大な内容の別変換なので、同じ上限に引っかかる。型ごとに 16 MiB を
        // 読んで結局何も返さないくらいなら、ここで打ち切る。
        return null;
      }
      // '' is the failure channel (empty clipboard, unreachable tool, spawn
      // failure, timeout); only a failed read falls through to the next offer.
      // A successful read is the selection's own answer and is never traded
      // for a lower-tier representation of the same content.
      // '' は失敗の経路（クリップボードが空、ツールに到達できない、spawn 失敗、タイムアウト）。
      // 次の提供に進むのは読み取りに失敗したときだけ。成功した読み取りは選択範囲そのものの答えであり、
      // 同じ内容の下位階層の表現と交換することは決してない。
      if (result === '') {
        continue;
      }
      const text = result
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .replace(/\n+$/, '');
      const isUriList = base === 'text/uri-list';
      const converted = isUriList ? uriListToPaths(text) : text;
      if (converted === '') {
        // A uri-list of only comment lines converts to nothing; keep looking.
        // Any other successful read that normalized away held only line
        // terminators — a blank-line copy. That is nothing to paste, not a
        // reason to trade the selection for its own text/html markup.
        // コメント行だけの uri-list は変換すると何も残らないので、探し続ける。
        // それ以外で正規化して消えた成功読み取りは、改行だけを含んでいた（空行のコピー）。それは
        // 貼り付けるものが無いということであって、選択範囲を自分自身の text/html マークアップと
        // 交換する理由ではない。
        if (isUriList) {
          continue;
        }
        return null;
      }

      // A whitespace-only read means there is nothing to paste — returning
      // null here keeps a blank-line copy from being replaced by the same
      // selection's text/html markup further down the tier loop.
      // 空白だけの読み取りは貼り付けるものが無いことを意味する。ここで null を返すことで、空行の
      // コピーが、階層ループの後のほうで同じ選択範囲の text/html マークアップに置き換えられるのを防ぐ。
      return converted.trim() ? converted : null;
    }
  }
  return null;
}

/**
 * `text/uri-list` carries one URI per line (RFC 2483, with `#` comment
 * lines); file managers use it for copied files. Convert the `file:` URIs
 * that name local files to their paths so a copied image file classifies as
 * an image path on the way into the editor; anything else passes through
 * unchanged.
 *
 * 日本語
 * `text/uri-list` は 1 行に 1 つの URI を運ぶ（RFC 2483。`#` で始まるコメント行あり）。ファイル
 * マネージャーはコピーしたファイルにこれを使う。ローカルファイルを指す `file:` URI をパスに変換し、
 * コピーした画像ファイルがエディタに入る際に画像パスとして分類されるようにする。それ以外の行は
 * そのまま通す。
 */
function uriListToPaths(text: string): string {
  return text
    .split('\n')
    .filter((line) => !line.startsWith('#'))
    .map((line) =>
      isFileUri(line) ? (fileUriToLocalPath(line) ?? line) : line,
    )
    .join('\n');
}

/**
 * Saves clipboard content to a file using wl-paste (Wayland).
 * Handles both PNG and BMP formats (WSL2 exposes BMP from Windows clipboard).
 * Returns the saved file path on success, false on failure.
 *
 * 日本語
 * wl-paste（Wayland）を使ってクリップボードの内容をファイルに保存する。
 * PNG と BMP の両形式に対応する（WSL2 は Windows のクリップボードから BMP を公開する）。
 * 成功時は保存したファイルパス、失敗時は false を返す。
 * 【補足】BMP の場合は一旦 .bmp で保存し、python3 + PIL（Pillow）で PNG に変換する。
 * 変換に失敗したら中間ファイルを消して false（後続処理は .png を前提にしているため）。
 */
async function saveFileWithWlPaste(
  tempFilePath: string,
): Promise<string | false> {
  const imageTypes = await getWlPasteImageTypes();

  if (imageTypes.includes('image/png')) {
    const success = await saveFromCommand(
      'wl-paste',
      ['--no-newline', '--type', 'image/png'],
      tempFilePath,
    );
    if (success) return tempFilePath;
    try {
      await fs.unlink(tempFilePath);
    } catch {
      /* ignore */
      // 無視する（後始末の失敗は結果に影響しないため）
    }
  }

  if (imageTypes.includes('image/bmp')) {
    const bmpPath = tempFilePath.replace(/\.png$/, '.bmp');
    const bmpSuccess = await saveFromCommand(
      'wl-paste',
      ['--no-newline', '--type', 'image/bmp'],
      bmpPath,
    );
    if (bmpSuccess) {
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn(
            'python3',
            [
              '-c',
              'import sys; from PIL import Image; Image.open(sys.argv[1]).save(sys.argv[2])',
              bmpPath,
              tempFilePath,
            ],
            { stdio: ['ignore', 'ignore', 'pipe'] },
          );
          let stderr = '';
          child.stderr.on('data', (d: Buffer) => {
            stderr += d.toString();
          });
          const timer = setTimeout(() => {
            try {
              child.kill();
            } catch {
              /* ignore */
              // 無視する（後始末の失敗は結果に影響しないため）
            }
            reject(new Error('python3 timed out'));
          }, PROCESS_TIMEOUT_MS);
          child.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0) resolve();
            else
              reject(
                new Error(
                  `python3 exited with code ${code}${stderr ? ': ' + stderr.trim() : ''}`,
                ),
              );
          });
          child.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });
        try {
          await fs.unlink(bmpPath);
        } catch {
          /* ignore */
          // 無視する（後始末の失敗は結果に影響しないため）
        }
        return tempFilePath;
      } catch (err) {
        debugLogger.warn(
          'BMP-to-PNG conversion failed (install python3-pil for BMP support):',
          err,
        );
        try {
          await fs.unlink(bmpPath);
        } catch {
          /* ignore */
          // 無視する（後始末の失敗は結果に影響しないため）
        }
        try {
          await fs.unlink(tempFilePath);
        } catch {
          /* ignore */
          // 無視する（後始末の失敗は結果に影響しないため）
        }
        // Return false to report clean failure — downstream expects .png
        // false を返して失敗をきれいに報告する。後続処理は .png を前提にしている
        return false;
      }
    }
    try {
      await fs.unlink(bmpPath);
    } catch {
      /* ignore */
      // 無視する（後始末の失敗は結果に影響しないため）
    }
  }
  return false;
}

/**
 * Saves clipboard content to a file using xclip (X11).
 * （xclip（X11）を使ってクリップボードの内容を PNG ファイルに保存する。失敗時は作りかけのファイルを消す）
 */
async function saveFileWithXclip(tempFilePath: string): Promise<boolean> {
  const success = await saveFromCommand(
    'xclip',
    ['-selection', 'clipboard', '-t', 'image/png', '-o'],
    tempFilePath,
  );
  if (success) return true;
  try {
    await fs.unlink(tempFilePath);
  } catch {
    /* ignore */
    // 無視する（後始末の失敗は結果に影響しないため）
  }
  return false;
}

/**
 * Saves the image from clipboard to a temporary file.
 * Uses platform-native tools (wl-paste/xclip) on Linux.
 * @param targetDir The target directory to create temp files within
 * @returns The path to the saved image file, or null if no image or error
 *
 * 日本語
 * クリップボードの画像を一時ファイルに保存する。
 * Linux ではプラットフォーム固有のツール（wl-paste/xclip）を使う。
 * 引数 targetDir: 一時ファイルを作成するディレクトリ（未指定ならカレントディレクトリ）
 * 戻り値: 保存した画像ファイルのパス。画像が無いかエラーの場合は null
 * 【補足】保存先は `<targetDir>/clipboard/clipboard-<時刻>-<UUID>.png`。UUID を付けて
 * ファイル名の衝突（と saveFromCommand の O_EXCL による失敗）を避けている。macOS/Windows は
 * ネイティブモジュールから画像バイト列を取得して書き出す。呼び出し元は ui/components/InputPrompt.tsx と
 * ui/opentui/input-prompt.tsx で、引数には Storage.getGlobalTempDir()（グローバルな一時ディレクトリ）が渡される。
 */
export async function saveClipboardImage(
  targetDir?: string,
): Promise<string | null> {
  try {
    const baseDir = targetDir || process.cwd();
    const tempDir = path.join(baseDir, 'clipboard');
    await fs.mkdir(tempDir, { recursive: true });
    const timestamp = new Date().getTime();

    if (process.platform === 'linux') {
      const pngPath = path.join(
        tempDir,
        `clipboard-${timestamp}-${randomUUID()}.png`,
      );
      const tool = getLinuxClipboardTool();

      if (tool === 'wl-paste') {
        const savedPath = await saveFileWithWlPaste(pngPath);
        if (savedPath) {
          try {
            const stats = await fs.stat(savedPath);
            if (stats.size > 0) return savedPath;
            // Empty file — clean up
            // 空ファイルなので後始末する
            await fs.unlink(savedPath);
          } catch {
            /* ignore */
            // 無視する（後始末の失敗は結果に影響しないため）
          }
        }
        return null;
      }
      if (tool === 'xclip') {
        if (await saveFileWithXclip(pngPath)) return pngPath;
        return null;
      }
      return null;
    }

    const mod = await getClipboardModule();
    if (!mod) return null;
    const clipboard = new mod.ClipboardManager();

    if (!clipboard.hasFormat('image')) {
      return null;
    }

    const tempFilePath = path.join(
      tempDir,
      `clipboard-${timestamp}-${randomUUID()}.png`,
    );
    const imageData = clipboard.getImageData();
    const buffer = imageData.data;

    if (!buffer) {
      return null;
    }

    await fs.writeFile(tempFilePath, buffer);
    return tempFilePath;
  } catch (error) {
    debugLogger.error('Error saving clipboard image:', error);
    return null;
  }
}

/**
 * Cleans up old temporary clipboard image files using LRU strategy.
 * Keeps maximum 100 images, when exceeding removes 50 oldest files.
 * @param targetDir The target directory where temp files are stored
 *
 * 日本語
 * LRU（最も長く使われていないものから捨てる）方式で、古い一時クリップボード画像ファイルを掃除する。
 * 最大 100 枚まで保持し、超えたら古い順に 50 枚削除する。
 * 引数 targetDir: 一時ファイルが保存されているディレクトリ
 * 【補足】「古さ」はアクセス時刻（atime）で判定する。1 回の掃除で消すのは常に 50 枚なので、
 * 150 枚を超えていた場合は掃除後も 100 枚を超えたままになる（次回の掃除で減る）。
 */
export async function cleanupOldClipboardImages(
  targetDir?: string,
): Promise<void> {
  try {
    const baseDir = targetDir || process.cwd();
    const tempDir = path.join(baseDir, 'clipboard');
    const files = await fs.readdir(tempDir);
    const MAX_IMAGES = 100;
    const CLEANUP_COUNT = 50;

    const imageFiles: Array<{ name: string; path: string; atime: number }> = [];

    for (const file of files) {
      if (
        file.startsWith('clipboard-') &&
        (file.endsWith('.png') ||
          file.endsWith('.jpg') ||
          file.endsWith('.webp') ||
          file.endsWith('.heic') ||
          file.endsWith('.heif') ||
          file.endsWith('.tiff') ||
          file.endsWith('.gif') ||
          file.endsWith('.bmp'))
      ) {
        const filePath = path.join(tempDir, file);
        const stats = await fs.stat(filePath);
        imageFiles.push({
          name: file,
          path: filePath,
          atime: stats.atimeMs,
        });
      }
    }

    if (imageFiles.length > MAX_IMAGES) {
      imageFiles.sort((a, b) => a.atime - b.atime);
      const removeCount = Math.min(
        CLEANUP_COUNT,
        imageFiles.length - MAX_IMAGES + CLEANUP_COUNT,
      );
      const filesToRemove = imageFiles.slice(0, removeCount);
      for (const file of filesToRemove) {
        await fs.unlink(file.path);
      }
    }
  } catch {
    // Ignore errors in cleanup
    // 掃除中のエラーは無視する（ディレクトリが無い場合なども含む）
  }
}
