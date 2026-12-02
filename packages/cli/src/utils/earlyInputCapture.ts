/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Early Input Capture - Capture user input during REPL initialization
 *
 * Principle: Start raw mode stdin listening at the earliest CLI entry point,
 * then inject buffered content when REPL is ready. Solves the problem of
 * user input being lost during startup.
 *
 * 日本語
 * REPL の初期化中にユーザー入力を取り込む。
 * CLI の入り口の早い段階で標準入力を raw モードで監視し、
 * REPL の準備ができたらバッファーに保存した入力を渡す。
 * これにより、起動中のユーザー入力が失われるのを防ぐ。
 */

import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

const debugLogger = createDebugLogger('EARLY_INPUT');

/** Maximum buffer size (64KB) （バッファーの最大サイズ（64 KB）。） */
const MAX_BUFFER_SIZE = 64 * 1024;

/**
 * Input buffer - collects chunks and concatenates on retrieval to avoid O(n^2) copies.
 *
 * 日本語
 * 入力バッファーはデータをチャンクで集め、取得時にまとめて連結して O(n^2) のコピーを防ぐ。
 */
interface InputBuffer {
  /** Collected raw byte chunks （取り込んだ生バイトのチャンク。） */
  chunks: Buffer[];
  /** Total bytes across all chunks （全チャンクの合計バイト数。） */
  totalBytes: number;
  /** Whether capture is complete （取り込みが完了したかどうか。） */
  captured: boolean;
}

let inputBuffer: InputBuffer = {
  chunks: [],
  totalBytes: 0,
  captured: false,
};

let captureHandler: ((data: Buffer) => void) | null = null;
let captureStdin: NodeJS.ReadStream | null = null;
let isCapturing = false;
let pendingTerminalResponse = Buffer.alloc(0);

type EscapeSequenceClassification = 'terminal' | 'user' | 'incomplete';

/**
 * Classify ESC sequences seen during startup capture.
 * - terminal: known terminal response/query payloads that should be filtered
 * - user: known user key sequences that should be preserved
 * - incomplete: prefix too short to classify yet, buffer for next chunk
 *
 * Note: User input function key sequences should be preserved:
 * - ESC [ A/B/C/D - Arrow keys
 * - ESC O P/Q/R/S - F1-F4 (SS3 sequences)
 * - ESC [ 1;5A - Ctrl+arrow and other modified keys
 *
 * 日本語
 * 起動時の入力取り込みで見つかった ESC シーケンスを分類する。
 * - terminal は、除外すべき既知の端末応答や問い合わせのデータ
 * - user は、保持すべき既知のキー入力のシーケンス
 * - incomplete は、接頭部が短く分類できないため次のチャンクまで保留するデータ
 * ユーザーが入力した機能キーのシーケンスは保持する。
 * - ESC [ A/B/C/D は矢印キー
 * - ESC O P/Q/R/S は F1～F4（SS3 シーケンス）
 * - ESC [ 1;5A は Ctrl+矢印キーと、ほかの修飾キーを伴う入力
 */
function classifyEscapeSequence(
  data: Buffer,
  startIdx: number,
): EscapeSequenceClassification {
  if (startIdx >= data.length || data[startIdx] !== 0x1b) {
    return 'user';
  }

  const nextIdx = startIdx + 1;
  if (nextIdx >= data.length) {
    return 'incomplete';
  }

  const nextByte = data[nextIdx];

  // Check for special characters directly after ESC
  // P = 0x50 (DCS), _ = 0x5F (APC), ^ = 0x5E (PM), ] = 0x5D (OSC)
  // Note: O = 0x4F is SS3 sequence for function keys, should be preserved
  //
  // 日本語
  // ESC の直後にある特殊文字を確認する。
  // O = 0x4F はファンクションキーの SS3 シーケンスなので保持する。
  if (
    nextByte === 0x50 || // P (DCS)
    nextByte === 0x5f || // _ (APC)
    nextByte === 0x5e || // ^ (PM)
    nextByte === 0x5d // ] (OSC)
  ) {
    return 'terminal';
  }

  // Check for terminal responses in CSI sequences
  // ESC [ ? ... (DEC private mode response)
  // ESC [ > ... (DA2 response)
  // ESC [ < ... (SGR mouse event)
  //
  // 日本語
  // CSI シーケンスに端末応答が含まれるか確認する。
  // ESC [ ? ...（DEC プライベートモード応答）
  // ESC [ > ...（DA2 応答）
  // ESC [ < ...（SGR マウスイベント）
  if (nextByte === 0x5b) {
    // CSI sequence, check third character
    //
    // 日本語
    // CSI シーケンスの 3 文字目を確認する。
    const thirdIdx = startIdx + 2;
    if (thirdIdx >= data.length) {
      return 'incomplete';
    }
    const thirdByte = data[thirdIdx];
    if (thirdByte === 0x3f || thirdByte === 0x3e || thirdByte === 0x3c) {
      // ESC [ ? or ESC [ > or ESC [ < - this is a terminal response
      //
      // 日本語
      // ESC [ ?、ESC [ >、ESC [ < は端末応答。
      return 'terminal';
    }
    return 'user';
  }

  return 'user';
}

/**
 * Skip terminal response sequence
 * Returns the index position after skipping
 *
 * 日本語
 * 端末応答のシーケンスを読み飛ばす。
 * 読み飛ばした後のインデックスを返す。
 */
function skipTerminalResponse(
  data: Buffer,
  startIdx: number,
): { nextIndex: number; complete: boolean } {
  if (startIdx >= data.length || data[startIdx] !== 0x1b) {
    return { nextIndex: startIdx + 1, complete: true };
  }

  const nextIdx = startIdx + 1;
  if (nextIdx >= data.length) {
    return { nextIndex: nextIdx, complete: false };
  }

  const nextByte = data[nextIdx];

  // OSC sequence: ESC ] ... BEL or ESC ] ... ST
  //
  // 日本語
  // OSC シーケンスは ESC ] ... BEL または ESC ] ... ST。
  if (nextByte === 0x5d) {
    let i = startIdx + 2;
    while (i < data.length) {
      // BEL (0x07) or ST (ESC \)
      //
      // 日本語
      // BEL（0x07）または ST（ESC \）
      if (data[i] === 0x07) {
        return { nextIndex: i + 1, complete: true };
      }
      if (data[i] === 0x1b && i + 1 < data.length && data[i + 1] === 0x5c) {
        return { nextIndex: i + 2, complete: true };
      }
      i++;
    }
    return { nextIndex: data.length, complete: false };
  }

  // DCS/APC/PM sequences: ESC P/_/^ ... ST
  //
  // 日本語
  // DCS、APC、PM のシーケンスは ESC P/_/^ ... ST。
  if (nextByte === 0x50 || nextByte === 0x5f || nextByte === 0x5e) {
    let i = startIdx + 2;
    while (i < data.length) {
      // ST (ESC \)
      if (data[i] === 0x1b && i + 1 < data.length && data[i + 1] === 0x5c) {
        return { nextIndex: i + 2, complete: true };
      }
      i++;
    }
    return { nextIndex: data.length, complete: false };
  }

  // CSI sequence: ESC [ ... (ends with 0x40-0x7E)
  //
  // 日本語
  // CSI シーケンスは ESC [ ...（末尾は 0x40～0x7E）。
  if (nextByte === 0x5b) {
    let i = startIdx + 2;
    while (i < data.length) {
      const byte = data[i];
      // CSI sequences end with 0x40-0x7E
      //
      // 日本語
      // CSI シーケンスは 0x40～0x7E で終わる。
      if (byte >= 0x40 && byte <= 0x7e) {
        return { nextIndex: i + 1, complete: true };
      }
      i++;
    }
    return { nextIndex: data.length, complete: false };
  }

  return { nextIndex: startIdx + 1, complete: true };
}

/**
 * Filter terminal response sequences (like Kitty protocol responses, device attributes, etc.)
 * Preserve user input (including function keys like arrow keys)
 *
 * 日本語
 * Kitty プロトコルの応答やデバイス属性など、端末応答のシーケンスを取り除く。
 * ユーザー入力は、矢印キーなどの機能キーも含めて保持する。
 */
function filterTerminalResponses(data: Buffer): {
  filtered: Buffer;
  trailingPartialTerminalResponse: Buffer;
} {
  const result = Buffer.allocUnsafe(data.length);
  let writeIdx = 0;
  let i = 0;

  while (i < data.length) {
    // Detect ESC sequences
    //
    // 日本語
    // ESC シーケンスを検出する。
    if (data[i] === 0x1b) {
      const sequenceType = classifyEscapeSequence(data, i);
      if (sequenceType === 'incomplete') {
        return {
          filtered: result.subarray(0, writeIdx),
          trailingPartialTerminalResponse: data.subarray(i),
        };
      }
      // Check if this is a terminal response (should be filtered out)
      //
      // 日本語
      // 除外すべき端末応答か確認する。
      if (sequenceType === 'terminal') {
        // Skip the terminal response sequence
        //
        // 日本語
        // 端末応答のシーケンスを読み飛ばす。
        const skipResult = skipTerminalResponse(data, i);
        if (!skipResult.complete) {
          return {
            filtered: result.subarray(0, writeIdx),
            trailingPartialTerminalResponse: data.subarray(i),
          };
        }
        i = skipResult.nextIndex;
        continue;
      }
      // User input function keys (like arrow keys ESC [A), preserve
      //
      // 日本語
      // 矢印キーの ESC [A など、ユーザーが入力した機能キーは保持する。
    }
    // Preserve current byte
    //
    // 日本語
    // 現在のバイトを保持する。
    result[writeIdx++] = data[i];
    i++;
  }

  return {
    filtered: result.subarray(0, writeIdx),
    trailingPartialTerminalResponse: Buffer.alloc(0),
  };
}

/**
 * Decide whether pending trailing bytes should be replayed when capture stops.
 * Known terminal-response prefixes are dropped; user/ambiguous prefixes are kept.
 *
 * 日本語
 * 取り込みを止めるとき、末尾の保留バイトを再送するか判定する。
 * 既知の端末応答の接頭部は捨てる。ユーザー入力や区別できない接頭部は保持する。
 */
function shouldReplayPendingAtStop(pending: Buffer): boolean {
  if (pending.length === 0) {
    return false;
  }
  if (pending.length === 1 && pending[0] === 0x1b) {
    return true;
  }
  return classifyEscapeSequence(pending, 0) === 'user';
}

/**
 * Start early input capture
 * Call immediately after setting raw mode in llm.tsx
 *
 * 日本語
 * 早期入力の取り込みを開始する。
 * llm.tsx で raw モードを設定した直後に呼び出す。
 */
export function startEarlyInputCapture(): void {
  if (isCapturing || !process.stdin.isTTY) {
    if (!process.stdin.isTTY) {
      debugLogger.debug('Early input capture skipped: stdin is not a TTY');
    }
    return;
  }

  // Check if disabled
  //
  // 日本語
  // 無効になっているか確認する。
  if (process.env['QWEN_CODE_DISABLE_EARLY_CAPTURE'] === '1') {
    debugLogger.debug('Early input capture disabled by environment variable');
    return;
  }

  isCapturing = true;
  inputBuffer = {
    chunks: [],
    totalBytes: 0,
    captured: false,
  };
  pendingTerminalResponse = Buffer.alloc(0);

  debugLogger.debug('Starting early input capture');

  captureHandler = (data: Buffer) => {
    if (inputBuffer.captured) {
      return;
    }

    // Check buffer size limit
    //
    // 日本語
    // バッファーのサイズ上限を確認する。
    if (inputBuffer.totalBytes >= MAX_BUFFER_SIZE) {
      debugLogger.warn(
        `Early input capture buffer full (${MAX_BUFFER_SIZE} bytes). Stopping capture; additional keystrokes during startup will be lost.`,
      );
      stopEarlyInputCapture();
      return;
    }

    const dataToFilter =
      pendingTerminalResponse.length > 0
        ? Buffer.concat([pendingTerminalResponse, data])
        : data;
    pendingTerminalResponse = Buffer.alloc(0);

    // Filter out terminal response sequences (like Kitty protocol responses)
    //
    // 日本語
    // Kitty プロトコルの応答など、端末応答のシーケンスを取り除く。
    const { filtered, trailingPartialTerminalResponse } =
      filterTerminalResponses(dataToFilter);
    if (trailingPartialTerminalResponse.length > 0) {
      pendingTerminalResponse = Buffer.from(trailingPartialTerminalResponse);
    }

    if (filtered.length > 0) {
      // Limit buffer size
      //
      // 日本語
      // バッファーのサイズを制限する。
      const newLength = inputBuffer.totalBytes + filtered.length;
      if (newLength > MAX_BUFFER_SIZE) {
        const truncated = filtered.subarray(
          0,
          MAX_BUFFER_SIZE - inputBuffer.totalBytes,
        );
        inputBuffer.chunks.push(Buffer.from(truncated));
        inputBuffer.totalBytes += truncated.length;
        debugLogger.debug(`Buffer truncated at ${MAX_BUFFER_SIZE} bytes`);
      } else {
        inputBuffer.chunks.push(Buffer.from(filtered));
        inputBuffer.totalBytes += filtered.length;
        debugLogger.debug(
          `Captured ${filtered.length} bytes (total: ${inputBuffer.totalBytes})`,
        );
      }
    }
  };

  captureStdin = process.stdin;
  captureStdin.on('data', captureHandler);
}

/**
 * Stop early input capture
 * Call before KeypressProvider mounts
 *
 * 日本語
 * 早期入力の取り込みを停止する。
 * KeypressProvider がマウントされる前に呼び出す。
 */
export function stopEarlyInputCapture(): void {
  if (!isCapturing || !captureHandler || !captureStdin) {
    return;
  }

  captureStdin.removeListener('data', captureHandler);
  captureStdin = null;
  captureHandler = null;
  isCapturing = false;
  inputBuffer.captured = true;

  debugLogger.debug(
    `Stopped early input capture: ${inputBuffer.totalBytes} bytes`,
  );
}

/**
 * Get and clear captured input
 * For use by KeypressContext
 *
 * 日本語
 * 取り込んだ入力を取得してクリアする。
 * KeypressContext が使う。
 */
export function getAndClearCapturedInput(): Buffer {
  const parts = [...inputBuffer.chunks];
  if (shouldReplayPendingAtStop(pendingTerminalResponse)) {
    parts.push(Buffer.from(pendingTerminalResponse));
  }
  const buffer = parts.length > 0 ? Buffer.concat(parts) : Buffer.alloc(0);
  inputBuffer.chunks = [];
  inputBuffer.totalBytes = 0;
  pendingTerminalResponse = Buffer.alloc(0);
  // Keep captured=true — capture has completed, don't re-arm
  //
  // 日本語
  // 取り込みは完了しているので、captured=true のままにして再開しない。
  return buffer;
}

/**
 * Stop capture and return captured input in one atomic operation.
 * Preferred over calling stopEarlyInputCapture + getAndClearCapturedInput separately.
 *
 * 日本語
 * 取り込みを停止し、取り込んだ入力を 1 回の不可分な操作で返す。
 * stopEarlyInputCapture と getAndClearCapturedInput を別々に呼ぶ代わりに使う。
 */
export function stopAndGetCapturedInput(): Buffer {
  stopEarlyInputCapture();
  return getAndClearCapturedInput();
}

/**
 * Check if there is captured input
 *
 * 日本語
 * 取り込んだ入力があるか確認する。
 */
export function hasCapturedInput(): boolean {
  return inputBuffer.totalBytes > 0;
}

/**
 * Reset capture state (for testing only)
 *
 * 日本語
 * 取り込み状態をリセットする。テスト専用。
 */
export function resetCaptureState(): void {
  if (captureHandler && captureStdin) {
    captureStdin.removeListener('data', captureHandler);
  } else if (captureHandler) {
    process.stdin.removeListener('data', captureHandler);
  }
  captureStdin = null;
  captureHandler = null;
  isCapturing = false;
  inputBuffer = {
    chunks: [],
    totalBytes: 0,
    captured: false,
  };
  pendingTerminalResponse = Buffer.alloc(0);
}
