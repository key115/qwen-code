/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力欄（プロンプト入力のテキストバッファ）に Vim 風のキー操作
// （NORMAL / INSERT モード、hjkl 移動、dw・cc・yy などのオペレーター、カウント、ドット「.」リピート、
// f/t 文字検索、ヤンク/ペースト、システムクリップボード連携）を提供するフック useVim() を定義する。
// 呼び出し元: ui/AppContainer.tsx の useVim(buffer, handleVimSubmit, ...)（Ink 版）と
// ui/opentui/start-opentui-ui.tsx（OpenTUI 版）。返す handleInput(key) がキー入力ごとに呼ばれ、
// true を返すと「Vim が処理した」ことになり通常の入力処理は行われない。
// 実際のテキスト編集は ui/components/shared/text-buffer.ts の vim* メソッド
// （実装は ui/components/shared/vim-buffer-actions.ts）に委譲し、このファイルは
// キーの解釈・状態管理（useReducer 風の vimReducer）とクリップボード入出力を担う。
// Vim 有効/無効と現在モードは ui/contexts/VimModeContext.tsx で共有される（/vim コマンドで切替）。
import { useCallback, useState, useEffect, useRef } from 'react';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { Key } from './useKeypress.js';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import {
  useVimModeState,
  useVimModeActions,
} from '../contexts/VimModeContext.js';
import { execFile, execFileSync } from 'child_process';
import { cpLen, cpSlice } from '../utils/textUtils.js';
import { writeOsc52 } from '../utils/clipboardUtils.js';

export type VimMode = 'NORMAL' | 'INSERT';

// Constants
// 定数
// 【補足】カウント（例: `3dw` の 3）の計算用。MAX_COUNT で上限を設け、巨大な繰り返しによるフリーズを防ぐ。
const DIGIT_MULTIPLIER = 10;
const DEFAULT_COUNT = 1;
const MAX_COUNT = 9999;
const DIGIT_1_TO_9 = /^[1-9]$/;

const debugLogger = createDebugLogger('VIM_MODE');

// Command types (for dot-repeat)
// コマンド種別（ドットリピート用）
// 【補足】直前に実行した編集コマンドを lastCommand に記録し、`.` キーで executeCommand() から再実行する。
// `as const` を付けると値がリテラル型（'dw' など）として固定され、readonly にもなる
// （Java の enum に近い使い方だが、実体は普通のオブジェクト）。
const CMD_TYPES = {
  DELETE_WORD_FORWARD: 'dw',
  DELETE_WORD_BACKWARD: 'db',
  DELETE_WORD_END: 'de',
  CHANGE_WORD_FORWARD: 'cw',
  CHANGE_WORD_BACKWARD: 'cb',
  CHANGE_WORD_END: 'ce',
  DELETE_CHAR: 'x',
  DELETE_LINE: 'dd',
  CHANGE_LINE: 'cc',
  DELETE_TO_EOL: 'D',
  CHANGE_TO_EOL: 'C',
  YANK_LINE: 'yy',
  YANK_WORD_FORWARD: 'yw',
  YANK_WORD_BACKWARD: 'yb',
  YANK_WORD_END: 'ye',
  REPLACE_CHAR: 'r',
  TOGGLE_CASE: '~',
  JOIN_LINES: 'J',
  INDENT_LINE: '>>',
  OUTDENT_LINE: '<<',
  CHANGE_MOVEMENT: {
    LEFT: 'ch',
    DOWN: 'cj',
    UP: 'ck',
    RIGHT: 'cl',
  },
  DELETE_MOVEMENT: {
    LEFT: 'dh',
    DOWN: 'dj',
    UP: 'dk',
    RIGHT: 'dl',
  },
  YANK_MOVEMENT: {
    LEFT: 'yh',
    DOWN: 'yj',
    UP: 'yk',
    RIGHT: 'yl',
  },
} as const;

// 【補足】PendingOperator: `d` や `g` を押した後、次のキー（モーション）を待っている状態。
// PendingCharRead: `r`（置換）や `f/F/t/T`（行内検索）の後、対象の 1 文字を待っている状態。
// FindInfo: 直前の f/F/t/T 検索（`;` と `,` で繰り返すため保存）。
type PendingOperator = 'g' | 'd' | 'c' | 'y' | '>' | '<' | null;
type PendingCharRead = 'r' | 'f' | 'F' | 't' | 'T' | null;
type FindInfo = { type: 'f' | 'F' | 't' | 'T'; char: string } | null;

// ── State ──
// ── 状態 ──
// 【補足】yankRegister はヤンク（コピー）した内容の内部レジスタ、yankLinewise は行単位ヤンク
// （yy など）かどうか。行単位なら p/P で行の上下に貼り付ける。

type VimState = {
  mode: VimMode;
  count: number;
  pendingOperator: PendingOperator;
  lastCommand: { type: string; count: number; char?: string } | null;
  pendingCharRead: PendingCharRead;
  lastFind: FindInfo;
  yankRegister: string;
  yankLinewise: boolean;
};

// 【補足】リデューサーに渡すアクションのユニオン型。`type` で判別する判別可能ユニオンなので、
// switch (action.type) の各 case 内では action のプロパティ型が自動で絞り込まれる。
type VimAction =
  | { type: 'SET_MODE'; mode: VimMode }
  | { type: 'SET_COUNT'; count: number }
  | { type: 'INCREMENT_COUNT'; digit: number }
  | { type: 'CLEAR_COUNT' }
  | { type: 'SET_PENDING_OPERATOR'; operator: PendingOperator }
  | {
      type: 'SET_LAST_COMMAND';
      command: { type: string; count: number; char?: string } | null;
    }
  | { type: 'CLEAR_PENDING_STATES' }
  | { type: 'ESCAPE_TO_NORMAL' }
  | { type: 'SET_PENDING_CHAR_READ'; value: PendingCharRead }
  | { type: 'SET_LAST_FIND'; find: FindInfo }
  | { type: 'SET_YANK_REGISTER'; text: string; linewise: boolean };

const createClearPendingState = () => ({
  count: 0,
  pendingOperator: null as PendingOperator,
  pendingCharRead: null as PendingCharRead,
});

const initialVimState: VimState = {
  mode: 'NORMAL',
  count: 0,
  pendingOperator: null,
  lastCommand: null,
  pendingCharRead: null,
  lastFind: null,
  yankRegister: '',
  yankLinewise: false,
};

// ── Reducer ──
// ── リデューサー（現在の状態とアクションから新しい状態を返す純粋関数） ──
// 【補足】Redux / React useReducer と同じ考え方。状態を直接書き換えず、スプレッド構文で
// コピーした新オブジェクトを返す（イミュータブル更新）。

const vimReducer = (state: VimState, action: VimAction): VimState => {
  switch (action.type) {
    case 'SET_MODE':
      return { ...state, mode: action.mode };
    case 'SET_COUNT':
      return { ...state, count: action.count };
    case 'INCREMENT_COUNT':
      return {
        ...state,
        count: Math.min(
          state.count * DIGIT_MULTIPLIER + action.digit,
          MAX_COUNT,
        ),
      };
    case 'CLEAR_COUNT':
      return { ...state, count: 0 };
    case 'SET_PENDING_OPERATOR':
      return { ...state, pendingOperator: action.operator };
    case 'SET_LAST_COMMAND':
      return { ...state, lastCommand: action.command };
    case 'CLEAR_PENDING_STATES':
      return { ...state, ...createClearPendingState() };
    case 'ESCAPE_TO_NORMAL':
      return { ...state, ...createClearPendingState() };
    case 'SET_PENDING_CHAR_READ':
      return { ...state, pendingCharRead: action.value };
    case 'SET_LAST_FIND':
      return { ...state, lastFind: action.find };
    case 'SET_YANK_REGISTER':
      return {
        ...state,
        yankRegister: action.text,
        yankLinewise: action.linewise,
      };
    default:
      return state;
  }
};

// ── Helpers ──
// ── ヘルパー関数 ──

// Cached Linux clipboard tool to avoid repeated probe on every call.
// Linux のクリップボードツールをキャッシュし、呼び出しのたびに探索し直さないようにする。
// 【補足】undefined = 未探索、null = 探索したが見つからない、配列 = 見つかったコマンドと引数。
let linuxReadCmd: string[] | null | undefined;
let linuxWriteCmd: string[] | null | undefined;
// Set after a failed win32 read so a wedged clipboard degrades to "no
// system clipboard" instead of freezing the TUI on every paste.
// win32 での読み取りに一度失敗したら立てるフラグ。クリップボードが固まっている場合に、
// 貼り付けのたびに TUI がフリーズするのではなく「システムクリップボード無し」として縮退動作させる。
let win32ClipboardUnavailable = false;

/** Read system clipboard （システムクリップボードを読み取る） */
// 【補足】p/P での貼り付け時に呼ばれる。execFileSync（同期実行）なのでタイムアウトを短くして
// UI のブロック時間を抑えている。macOS は pbpaste、Windows は PowerShell の Get-Clipboard、
// Linux は xclip / xsel / wl-paste の順に探す。失敗時は空文字を返し、呼び出し側で内部レジスタを使う。
function readClipboard(): string {
  try {
    const platform = process.platform;
    if (platform === 'darwin') {
      return execFileSync('pbpaste', [], {
        encoding: 'utf-8',
        timeout: 200,
        stdio: ['pipe', 'pipe', 'ignore'],
      }).toString();
    }
    if (platform === 'win32') {
      if (win32ClipboardUnavailable) {
        return '';
      }
      // PowerShell startup can exceed 200 ms, and its console output appends
      // a trailing CRLF that breaks linewise detection and leaves stray \r in
      // the pasted text. Windows PowerShell also renders redirected stdout in
      // the console code page, so the script pins UTF-8 output encoding.
      // PowerShell の起動は 200ms を超えることがあり、またコンソール出力の末尾に CRLF が付くため、
      // 行単位の判定が壊れたり貼り付け文字列に余計な \r が残ったりする。さらに Windows PowerShell は
      // リダイレクトされた stdout をコンソールのコードページで出力するので、スクリプトで出力エンコーディングを
      // UTF-8 に固定している。
      return execFileSync(
        'powershell',
        [
          '-NoProfile',
          '-c',
          '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Clipboard',
        ],
        {
          encoding: 'utf-8',
          timeout: 5000,
          stdio: ['pipe', 'pipe', 'ignore'],
        },
      )
        .toString()
        .replace(/\r\n/g, '\n')
        .replace(/\n$/, '');
    }
    // Linux: probe once, then use cached tool
    // Linux: 一度だけ探索し、以降はキャッシュしたツールを使う。
    if (linuxReadCmd === undefined) {
      const candidates: Array<[string, string[]]> = [
        ['xclip', ['-selection', 'clipboard', '-o']],
        ['xsel', ['--clipboard', '--output']],
        ['wl-paste', []],
      ];
      linuxReadCmd = null;
      for (const [bin, args] of candidates) {
        try {
          execFileSync(bin, args, {
            encoding: 'utf-8',
            timeout: 200,
            stdio: ['pipe', 'pipe', 'ignore'],
          });
          linuxReadCmd = [bin, ...args];
          break;
        } catch {
          // 【補足】下の既存コメント「try next」= 次の候補を試す。
          /* try next */
        }
      }
    }
    if (linuxReadCmd) {
      const [bin, ...args] = linuxReadCmd;
      return execFileSync(bin, args, {
        encoding: 'utf-8',
        timeout: 200,
        stdio: ['pipe', 'pipe', 'ignore'],
      }).toString();
    }
    return '';
  } catch (e) {
    if (process.platform === 'win32') {
      win32ClipboardUnavailable = true;
    }
    debugLogger.warn('readClipboard failed:', e);
    return '';
  }
}

/** Write to system clipboard (fire-and-forget, non-blocking) （システムクリップボードへ書き込む。投げっぱなし・非ブロッキング） */
// 【補足】ヤンク・削除のたびに呼ばれる。execFile（非同期）で起動して stdin に書き、unref() で
// 子プロセスが Node のイベントループの終了を妨げないようにする。ツールが無い環境（SSH 等）では
// OSC 52 エスケープシーケンス（端末経由でローカルのクリップボードに書く仕組み）にフォールバックする。
function writeClipboard(text: string): void {
  try {
    const platform = process.platform;
    const cb = () => {
      // 【補足】下の既存コメント: エラーは無視する — クリップボードはベストエフォート。
      /* ignore errors — clipboard is best-effort */
    };
    if (platform === 'darwin') {
      const child = execFile('pbcopy', [], { timeout: 500 }, cb);
      child.stdin?.end(text);
      child.unref();
      return;
    }
    if (platform === 'win32') {
      const child = execFile('clip', [], { timeout: 500 }, cb);
      child.stdin?.end(text);
      child.unref();
      return;
    }
    // Linux: probe once, then use cached tool
    // Linux: 一度だけ探索し、以降はキャッシュしたツールを使う。
    // 【補足】探索時は実際にテキストを書き込んで成功を確かめるので、成功したらそのまま return する。
    if (linuxWriteCmd === undefined) {
      const candidates: Array<[string, string[]]> = [
        ['xclip', ['-selection', 'clipboard']],
        ['xsel', ['--clipboard', '--input']],
        ['wl-copy', []],
      ];
      linuxWriteCmd = null;
      for (const [bin, args] of candidates) {
        try {
          execFileSync(bin, args, {
            input: text,
            timeout: 200,
            stdio: ['pipe', 'pipe', 'ignore'],
          });
          linuxWriteCmd = [bin, ...args];
          return;
        } catch {
          // 【補足】下の既存コメント「try next」= 次の候補を試す。
          /* try next */
        }
      }
    }
    if (linuxWriteCmd) {
      const [bin, ...args] = linuxWriteCmd;
      const child = execFile(bin, args, { timeout: 500 }, (err) => {
        if (err && !writeOsc52(text)) {
          debugLogger.warn(
            'writeClipboard: cached tool and OSC 52 both failed',
          );
        }
      });
      child.stdin?.end(text);
      child.unref();
    } else {
      // No clipboard tool available (e.g., SSH without X11/Wayland) — try OSC 52
      // クリップボードツールが無い（例: X11/Wayland の無い SSH 接続）— OSC 52 を試す。
      if (!writeOsc52(text)) {
        debugLogger.warn('OSC 52 clipboard write failed - no TTY available');
      }
    }
  } catch (e) {
    debugLogger.warn('writeClipboard failed:', e);
  }
}

/** Prepare paste text: normalize linewise newlines and apply repeat count （貼り付け文字列を準備する: 行単位の改行を正規化し、繰り返し回数を適用する） */
function preparePasteText(text: string, count: number): string {
  const normalized = text.endsWith('\n') ? text : text + '\n';
  return normalized.repeat(count);
}

/** Find char in line, starting from col (exclusive). Returns col or -1. （行内で col の次から文字を前方検索する。見つかった列、無ければ -1。） */
// 【補足】`[...line]` でコードポイント単位の配列にする。JS の文字列インデックスは UTF-16 単位なので、
// 絵文字などサロゲートペアの文字を 1 文字として扱うために必要（cpLen / cpSlice も同じ目的）。
function findCharInLine(line: string, char: string, fromCol: number): number {
  const cps = [...line];
  for (let i = fromCol + 1; i < cps.length; i++) {
    if (cps[i] === char) return i;
  }
  return -1;
}

/** Find char backwards in line, starting from col (exclusive). Returns col or -1. （行内で col の手前から文字を後方検索する。見つかった列、無ければ -1。） */
function findCharInLineReverse(
  line: string,
  char: string,
  fromCol: number,
): number {
  const cps = [...line];
  for (let i = fromCol - 1; i >= 0; i--) {
    if (cps[i] === char) return i;
  }
  return -1;
}

// ── Hook ──
// ── フック ──
// 【補足】VimBuffer: TextBuffer のうち useVim が使うメンバーだけを取り出した型。
// Extract<keyof TextBuffer, `vim${string}`> はテンプレートリテラル型で、名前が "vim" で始まる
// メソッド名をすべて取り出す（vimDeleteWordForward など）。テストでモックを作りやすくする狙い【推測】。

export type VimBuffer = Pick<
  TextBuffer,
  | 'text'
  | 'lines'
  | 'cursor'
  | 'replaceRange'
  | 'undo'
  | 'handleInput'
  | Extract<keyof TextBuffer, `vim${string}`>
>;

// 【補足】useVim の引数: buffer = 入力欄のテキストバッファ、onSubmit = NORMAL モードで Enter を押したときの
// 送信処理、onPaste = p/P で貼り付けた直後に呼ばれるコールバック（AppContainer.tsx は
// invalidateSubmittedPromptProvenance を渡し、入力内容の由来情報を無効化する）。
// stateRef と state の二重管理: state は再レンダー用、stateRef は同一レンダー中に連続して届くキーでも
// 最新状態を同期的に読むための入れ物（下の dispatch のコメント参照）。
export function useVim(
  buffer: VimBuffer,
  onSubmit?: (value: string) => void,
  onPaste?: () => void,
) {
  const { vimEnabled, vimMode } = useVimModeState();
  const { setVimMode } = useVimModeActions();
  const [state, setState] = useState(initialVimState);
  const bufferRef = useRef(buffer);
  const stateRef = useRef(initialVimState);
  const lastHandledEscapeKeyRef = useRef<Key | null>(null);
  bufferRef.current = buffer;

  const dispatch = useCallback((action: VimAction) => {
    // A terminal read can dispatch several keys before React renders again.
    // 端末からの 1 回の読み取りで、React が再レンダーする前に複数のキーが dispatch されることがある。
    // 【補足】そのため React の state 更新を待たず、ref 上で即座にリデューサーを適用している。
    stateRef.current = vimReducer(stateRef.current, action);
    setState(stateRef.current);
  }, []);

  // 【補足】コンテキスト側（/vim コマンド等）でモードが変わったら、ローカル状態にも反映する。
  useEffect(() => {
    dispatch({ type: 'SET_MODE', mode: vimMode });
  }, [vimMode, dispatch]);

  const updateMode = useCallback(
    (mode: VimMode) => {
      setVimMode(mode);
      dispatch({ type: 'SET_MODE', mode });
    },
    [setVimMode, dispatch],
  );

  const getCurrentCount = useCallback(
    () => stateRef.current.count || DEFAULT_COUNT,
    [],
  );

  // ── Yank helper ──
  // ── ヤンク（コピー）用ヘルパー ──
  // 【補足】(startRow, startCol) から (endRow, endCol) の手前までの文字列を内部レジスタと
  // システムクリップボードの両方に書き込む。列はコードポイント単位。

  const yankRange = useCallback(
    (
      startRow: number,
      startCol: number,
      endRow: number,
      endCol: number,
      linewise: boolean,
    ) => {
      const lines = bufferRef.current.lines;
      let text = '';
      if (startRow === endRow) {
        text = cpSlice(lines[startRow] ?? '', startCol, endCol);
      } else {
        const middleLines = lines.slice(startRow + 1, endRow);
        text =
          cpSlice(lines[startRow] ?? '', startCol) +
          '\n' +
          (middleLines.length > 0 ? middleLines.join('\n') + '\n' : '') +
          cpSlice(lines[endRow] ?? '', 0, endCol);
      }
      dispatch({ type: 'SET_YANK_REGISTER', text, linewise });
      writeClipboard(text);
    },
    [dispatch],
  );

  // ── Execute command (for dot-repeat) ──
  // ── コマンドの実行（ドットリピート用） ──
  // 【補足】cmdType（CMD_TYPES の値）と回数を受け取り、対応する編集を実行する。
  // 通常のキー処理からも、`.` による再実行からも呼ばれる。削除系は Vim と同様に、
  // 削除したテキストをヤンクレジスタとクリップボードにも入れる。c 系（change）は削除後 INSERT モードへ移る。

  const executeCommand = useCallback(
    (cmdType: string, count: number) => {
      switch (cmdType) {
        case CMD_TYPES.DELETE_WORD_FORWARD:
          buffer.vimDeleteWordForward(count);
          break;
        case CMD_TYPES.DELETE_WORD_BACKWARD:
          buffer.vimDeleteWordBackward(count);
          break;
        case CMD_TYPES.DELETE_WORD_END:
          buffer.vimDeleteWordEnd(count);
          break;
        case CMD_TYPES.CHANGE_WORD_FORWARD:
          buffer.vimChangeWordForward(count);
          updateMode('INSERT');
          break;
        case CMD_TYPES.CHANGE_WORD_BACKWARD:
          buffer.vimChangeWordBackward(count);
          updateMode('INSERT');
          break;
        case CMD_TYPES.CHANGE_WORD_END:
          buffer.vimChangeWordEnd(count);
          updateMode('INSERT');
          break;
        case CMD_TYPES.DELETE_CHAR: {
          const [row, col] = bufferRef.current.cursor;
          const lines = bufferRef.current.lines;
          const line = lines[row] ?? '';
          const text = cpSlice(line, col, col + count);
          dispatch({ type: 'SET_YANK_REGISTER', text, linewise: false });
          writeClipboard(text);
          buffer.vimDeleteChar(count);
          break;
        }
        case CMD_TYPES.DELETE_LINE: {
          const lines = bufferRef.current.lines;
          const [row] = bufferRef.current.cursor;
          const endRow = Math.min(row + count - 1, lines.length - 1);
          const text = lines.slice(row, endRow + 1).join('\n');
          dispatch({ type: 'SET_YANK_REGISTER', text, linewise: true });
          writeClipboard(text);
          buffer.vimDeleteLine(count);
          break;
        }
        case CMD_TYPES.CHANGE_LINE: {
          const lines = bufferRef.current.lines;
          const [row] = bufferRef.current.cursor;
          const endRow = Math.min(row + count - 1, lines.length - 1);
          const text = lines.slice(row, endRow + 1).join('\n');
          dispatch({ type: 'SET_YANK_REGISTER', text, linewise: true });
          writeClipboard(text);
          buffer.vimChangeLine(count);
          updateMode('INSERT');
          break;
        }
        case CMD_TYPES.CHANGE_MOVEMENT.LEFT:
        case CMD_TYPES.CHANGE_MOVEMENT.DOWN:
        case CMD_TYPES.CHANGE_MOVEMENT.UP:
        case CMD_TYPES.CHANGE_MOVEMENT.RIGHT: {
          const movementMap: Record<string, 'h' | 'j' | 'k' | 'l'> = {
            [CMD_TYPES.CHANGE_MOVEMENT.LEFT]: 'h',
            [CMD_TYPES.CHANGE_MOVEMENT.DOWN]: 'j',
            [CMD_TYPES.CHANGE_MOVEMENT.UP]: 'k',
            [CMD_TYPES.CHANGE_MOVEMENT.RIGHT]: 'l',
          };
          const m = movementMap[cmdType];
          if (m) {
            buffer.vimChangeMovement(m, count);
            updateMode('INSERT');
          }
          break;
        }
        case CMD_TYPES.DELETE_TO_EOL: {
          const [row, col] = bufferRef.current.cursor;
          const lines = bufferRef.current.lines;
          const line = lines[row] ?? '';
          const text = cpSlice(line, col);
          dispatch({ type: 'SET_YANK_REGISTER', text, linewise: false });
          writeClipboard(text);
          buffer.vimDeleteToEndOfLine();
          break;
        }
        case CMD_TYPES.CHANGE_TO_EOL: {
          const [row, col] = bufferRef.current.cursor;
          const lines = bufferRef.current.lines;
          const line = lines[row] ?? '';
          const text = cpSlice(line, col);
          dispatch({ type: 'SET_YANK_REGISTER', text, linewise: false });
          writeClipboard(text);
          buffer.vimChangeToEndOfLine();
          updateMode('INSERT');
          break;
        }
        case CMD_TYPES.YANK_LINE: {
          const lines = bufferRef.current.lines;
          const [row] = bufferRef.current.cursor;
          const endRow = Math.min(row + count - 1, lines.length - 1);
          yankRange(row, 0, endRow, lines[endRow]?.length ?? 0, true);
          break;
        }
        case CMD_TYPES.YANK_WORD_FORWARD: {
          const [row, col] = bufferRef.current.cursor;
          const lines = bufferRef.current.lines;
          const nextWord = findNextWordCol(lines, row, col, count);
          if (nextWord) yankRange(row, col, nextWord[0], nextWord[1], false);
          break;
        }
        case CMD_TYPES.YANK_WORD_BACKWARD: {
          const [row, col] = bufferRef.current.cursor;
          const lines = bufferRef.current.lines;
          const prevWord = findPrevWordCol(lines, row, col, count);
          if (prevWord) yankRange(prevWord[0], prevWord[1], row, col, false);
          break;
        }
        case CMD_TYPES.YANK_WORD_END: {
          const [row, col] = bufferRef.current.cursor;
          const lines = bufferRef.current.lines;
          const wordEnd = findWordEndCol(lines, row, col, count);
          if (wordEnd) yankRange(row, col, wordEnd[0], wordEnd[1] + 1, false);
          break;
        }
        case CMD_TYPES.DELETE_MOVEMENT.LEFT:
        case CMD_TYPES.DELETE_MOVEMENT.DOWN:
        case CMD_TYPES.DELETE_MOVEMENT.UP:
        case CMD_TYPES.DELETE_MOVEMENT.RIGHT: {
          const movementMap: Record<string, 'h' | 'j' | 'k' | 'l'> = {
            [CMD_TYPES.DELETE_MOVEMENT.LEFT]: 'h',
            [CMD_TYPES.DELETE_MOVEMENT.DOWN]: 'j',
            [CMD_TYPES.DELETE_MOVEMENT.UP]: 'k',
            [CMD_TYPES.DELETE_MOVEMENT.RIGHT]: 'l',
          };
          const m = movementMap[cmdType];
          if (m) {
            const [row, col] = bufferRef.current.cursor;
            const lines = bufferRef.current.lines;
            const { text, linewise } = extractMovementText(
              lines,
              row,
              col,
              m,
              count,
            );
            dispatch({
              type: 'SET_YANK_REGISTER',
              text,
              linewise,
            });
            writeClipboard(text);
            buffer.vimDeleteMovement(m, count);
          }
          break;
        }
        case CMD_TYPES.YANK_MOVEMENT.LEFT:
        case CMD_TYPES.YANK_MOVEMENT.DOWN:
        case CMD_TYPES.YANK_MOVEMENT.UP:
        case CMD_TYPES.YANK_MOVEMENT.RIGHT: {
          const movementMap: Record<string, 'h' | 'j' | 'k' | 'l'> = {
            [CMD_TYPES.YANK_MOVEMENT.LEFT]: 'h',
            [CMD_TYPES.YANK_MOVEMENT.DOWN]: 'j',
            [CMD_TYPES.YANK_MOVEMENT.UP]: 'k',
            [CMD_TYPES.YANK_MOVEMENT.RIGHT]: 'l',
          };
          const m = movementMap[cmdType];
          if (m) {
            const [row, col] = bufferRef.current.cursor;
            const lines = bufferRef.current.lines;
            const { text, linewise } = extractMovementText(
              lines,
              row,
              col,
              m,
              count,
            );
            dispatch({
              type: 'SET_YANK_REGISTER',
              text,
              linewise,
            });
            writeClipboard(text);
          }
          break;
        }
        case CMD_TYPES.REPLACE_CHAR: {
          const replaceChar = stateRef.current.lastCommand?.char;
          if (replaceChar != null) {
            const [row, col] = bufferRef.current.cursor;
            const line = bufferRef.current.lines[row] ?? '';
            if (col + count <= cpLen(line) && col < cpLen(line)) {
              buffer.replaceRange(
                row,
                col,
                row,
                col + count,
                replaceChar.repeat(count),
              );
            }
          }
          break;
        }
        case CMD_TYPES.TOGGLE_CASE: {
          const [startRow, startCol] = buffer.cursor;
          const line = buffer.lines[startRow] ?? '';
          const toggleCount = Math.min(count, cpLen(line) - startCol);
          if (toggleCount > 0) {
            const toggled = [...cpSlice(line, startCol, startCol + toggleCount)]
              .map((ch) =>
                ch === ch.toUpperCase() ? ch.toLowerCase() : ch.toUpperCase(),
              )
              .join('');
            buffer.replaceRange(
              startRow,
              startCol,
              startRow,
              startCol + toggleCount,
              toggled,
            );
          }
          break;
        }
        case CMD_TYPES.JOIN_LINES: {
          const [row] = buffer.cursor;
          const lines = buffer.lines;
          const endRow = Math.min(
            row + Math.max(count - 1, 1),
            lines.length - 1,
          );
          if (row < endRow) {
            let joined = lines[row] ?? '';
            let joinCol = 0;
            for (let r = row + 1; r <= endRow; r++) {
              const trimmed = (lines[r] ?? '').trimStart();
              joined += ' ' + trimmed;
              joinCol = cpLen(joined) - cpLen(trimmed) - 1;
            }
            buffer.replaceRange(
              row,
              0,
              endRow,
              cpLen(lines[endRow] ?? ''),
              joined,
            );
            buffer.vimMoveToLineStart();
            buffer.vimMoveRight(joinCol);
          }
          break;
        }
        case CMD_TYPES.INDENT_LINE: {
          const [startRow] = buffer.cursor;
          const endRow = Math.min(
            startRow + count - 1,
            buffer.lines.length - 1,
          );
          // Compute full indented block and issue single replaceRange
          // インデント後のブロック全体を計算し、replaceRange を 1 回だけ発行する。
          // 【補足】1 回の置換にまとめることで、undo 1 回で元に戻せる【推測】。インデント幅はスペース 2 個。
          const lines = buffer.lines;
          let indentedBlock = '';
          for (let r = startRow; r <= endRow; r++) {
            if (r > startRow) indentedBlock += '\n';
            indentedBlock += '  ' + (lines[r] ?? '');
          }
          buffer.replaceRange(
            startRow,
            0,
            endRow,
            cpLen(lines[endRow] ?? ''),
            indentedBlock,
          );
          break;
        }
        case CMD_TYPES.OUTDENT_LINE: {
          const [startRow] = buffer.cursor;
          const endRow = Math.min(
            startRow + count - 1,
            buffer.lines.length - 1,
          );
          // Compute full outdented block and issue single replaceRange
          // アウトデント後のブロック全体を計算し、replaceRange を 1 回だけ発行する。
          const lines = buffer.lines;
          let outdentedBlock = '';
          for (let r = startRow; r <= endRow; r++) {
            if (r > startRow) outdentedBlock += '\n';
            const line = lines[r] ?? '';
            if (line.startsWith('  ')) {
              outdentedBlock += line.slice(2);
            } else if (line.startsWith(' ')) {
              outdentedBlock += line.slice(1);
            } else {
              outdentedBlock += line;
            }
          }
          buffer.replaceRange(
            startRow,
            0,
            endRow,
            cpLen(lines[endRow] ?? ''),
            outdentedBlock,
          );
          break;
        }
        default:
          // 【補足】未知のコマンド種別なら false（何もしなかった）を返す。
          return false;
      }
      return true;
    },
    [buffer, updateMode, yankRange, dispatch],
  );

  // ── Word boundary helpers (for yank) ──
  // ── 単語境界のヘルパー（ヤンク用） ──
  // 【補足】yw / yb / ye で範囲を求めるため、カーソル位置から count 個先（前）の単語位置を [行, 列] で返す。
  // 削除系（dw 等）は TextBuffer 側に実装があるが、ヤンクはバッファを変更しないためここで独自に計算している。
  // 単語の定義は正規表現 \w（英数字とアンダースコア）。到達できなければ null。
  // これらはフック本体内の関数宣言なので巻き上げ（hoisting）され、上の executeCommand からも参照できる。

  function findNextWordCol(
    lines: string[],
    row: number,
    col: number,
    count: number,
  ): [number, number] | null {
    let r = row;
    let c = col;
    for (let i = 0; i < count; i++) {
      const line = lines[r] ?? '';
      const cps = [...line];
      // Skip current word chars
      // 現在の単語の文字を読み飛ばす。
      while (c < cps.length && /\w/.test(cps[c])) c++;
      // Skip whitespace
      // 空白を読み飛ばす。
      while (c < cps.length && /\s/.test(cps[c])) c++;
      if (c >= cps.length) {
        // Move to next line
        // 次の行へ移る。
        r++;
        c = 0;
        if (r >= lines.length) return null;
        // Skip blank lines
        // 空行を読み飛ばす。
        while (r < lines.length && [...(lines[r] ?? '')].length === 0) {
          r++;
          c = 0;
        }
        if (r >= lines.length) return null;
      }
    }
    return [r, c];
  }

  function findPrevWordCol(
    lines: string[],
    row: number,
    col: number,
    count: number,
  ): [number, number] | null {
    let r = row;
    let c = col;
    for (let i = 0; i < count; i++) {
      if (c > 0) {
        c--;
        const line = lines[r] ?? '';
        const cps = [...line];
        // Skip whitespace
        // 空白を読み飛ばす（後方へ）。
        while (c > 0 && /\s/.test(cps[c])) c--;
        // Skip word chars
        // 単語の文字を読み飛ばし、単語の先頭まで戻る。
        while (c > 0 && /\w/.test(cps[c - 1])) c--;
      } else if (r > 0) {
        // 【補足】行頭にいる場合は前の行の末尾から同様に後方探索する。
        r--;
        const line = lines[r] ?? '';
        const cps = [...line];
        c = cps.length;
        while (c > 0 && /\s/.test(cps[c - 1])) c--;
        while (c > 0 && /\w/.test(cps[c - 1])) c--;
      } else {
        return null;
      }
    }
    return [r, c];
  }

  function findWordEndCol(
    lines: string[],
    row: number,
    col: number,
    count: number,
  ): [number, number] | null {
    let r = row;
    let c = col;
    for (let i = 0; i < count; i++) {
      c++;
      let line = lines[r] ?? '';
      const cps = [...line];
      if (c >= cps.length) {
        r++;
        c = 0;
        if (r >= lines.length) return null;
        line = lines[r] ?? '';
        while (r < lines.length && [...(lines[r] ?? '')].length === 0) {
          r++;
          c = 0;
        }
        if (r >= lines.length) return null;
        line = lines[r] ?? '';
      }
      const cps2 = [...line];
      // Skip whitespace
      // 空白を読み飛ばす。
      while (c < cps2.length && /\s/.test(cps2[c])) c++;
      // Move to end of word
      // 単語の末尾（最後の文字）まで進む。
      while (c < cps2.length - 1 && /\w/.test(cps2[c + 1])) c++;
    }
    return [r, c];
  }

  // ── Shared movement text extraction ──
  // ── 移動（h/j/k/l）で対象となるテキストの抽出（共通処理） ──
  // 【補足】dh/dl/dj/dk や yh 等で、削除・ヤンクされる文字列を求めてレジスタに入れるために使う。
  // j/k は行単位（linewise）、h/l は文字単位。

  function extractMovementText(
    lines: string[],
    row: number,
    col: number,
    movement: 'h' | 'j' | 'k' | 'l',
    count: number,
  ): { text: string; linewise: boolean } {
    let text = '';
    switch (movement) {
      case 'h': {
        const startCol = Math.max(0, col - count);
        text = cpSlice(lines[row] ?? '', startCol, col);
        break;
      }
      case 'l': {
        const endCol = Math.min(cpLen(lines[row] ?? ''), col + count);
        text = cpSlice(lines[row] ?? '', col, endCol);
        break;
      }
      case 'j': {
        const endRow = Math.min(lines.length - 1, row + count);
        text = lines.slice(row, endRow + 1).join('\n');
        break;
      }
      case 'k': {
        const startRow = Math.max(0, row - count);
        text = lines.slice(startRow, row + 1).join('\n');
        break;
      }
      default:
        break;
    }
    return { text, linewise: movement === 'j' || movement === 'k' };
  }

  // ── Character find helper ──
  // ── 行内文字検索のヘルパー ──
  // 【補足】f{c}: 右方向の c へ移動、F{c}: 左方向の c へ、t{c}: 右方向の c の直前へ、T{c}: 左方向の c の直後へ。
  // count 回繰り返し、見つからなければその時点で止まる。移動は「行頭へ戻ってから右へ n 列」で実現している。

  const executeFind = useCallback(
    (findType: 'f' | 'F' | 't' | 'T', char: string, count = 1) => {
      const [startRow, startCol] = buffer.cursor;
      const line = buffer.lines[startRow] ?? '';
      let currentCol = startCol;

      for (let i = 0; i < count; i++) {
        let targetCol = -1;
        switch (findType) {
          case 'f':
            targetCol = findCharInLine(line, char, currentCol);
            break;
          case 'F':
            targetCol = findCharInLineReverse(line, char, currentCol);
            break;
          case 't':
            targetCol = findCharInLine(line, char, currentCol);
            if (targetCol > 0) targetCol--;
            break;
          case 'T':
            targetCol = findCharInLineReverse(line, char, currentCol);
            if (targetCol >= 0 && targetCol < cpLen(line) - 1) targetCol++;
            break;
          default:
            break;
        }
        if (targetCol < 0) break;
        currentCol = targetCol;
      }

      if (currentCol !== startCol) {
        buffer.vimMoveToLineStart();
        buffer.vimMoveRight(currentCol);
      }
      dispatch({ type: 'CLEAR_COUNT' });
    },
    [buffer, dispatch],
  );

  // ── Handle char-read (for r, f, F, t, T) ──
  // ── 1 文字読み取りの処理（r, f, F, t, T 用） ──
  // 【補足】直前に r / f 等が押され pendingCharRead が立っているとき、次に入力された 1 文字をここで処理する。
  // 待ち状態でなければ false を返し、呼び出し側は通常のキー処理を続ける。

  const handleCharRead = useCallback(
    (char: string) => {
      const readType = stateRef.current.pendingCharRead;
      if (!readType) return false;

      dispatch({ type: 'SET_PENDING_CHAR_READ', value: null });

      switch (readType) {
        case 'r': {
          const [row, col] = buffer.cursor;
          const line = buffer.lines[row] ?? '';
          const count = stateRef.current.count || 1;
          // 【補足】行末を越える置換は Vim 同様に何もしない（カウントと保留状態だけ解除）。
          if (col + count > cpLen(line)) {
            dispatch({ type: 'CLEAR_COUNT' });
            dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            return true;
          }
          if (col < cpLen(line)) {
            buffer.replaceRange(row, col, row, col + count, char.repeat(count));
          }
          dispatch({
            type: 'SET_LAST_COMMAND',
            command: { type: CMD_TYPES.REPLACE_CHAR, count, char },
          });
          dispatch({ type: 'CLEAR_COUNT' });
          dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
          return true;
        }
        case 'f':
        case 'F':
        case 't':
        case 'T': {
          dispatch({
            type: 'SET_LAST_FIND',
            find: { type: readType, char },
          });
          executeFind(readType, char, stateRef.current.count || 1);
          return true;
        }
        default:
          return false;
      }
    },
    [buffer, dispatch, executeFind],
  );

  // ── Handle INSERT mode ──
  // ── INSERT モードの処理 ──
  // 【補足】戻り値 false は「Vim では処理しない」の意味で、呼び出し側（入力欄コンポーネント）の通常処理に任せる。
  //   - Escape: NORMAL モードへ戻る。
  //   - Tab / Enter（Ctrl なし）/ 上下キー / Ctrl+R: 補完・履歴・逆方向検索などのため通常処理に渡す。
  //   - Ctrl/Meta+V: 貼り付け処理（画像貼り付け等）のため通常処理に渡す。
  //   - 空の入力欄での '!': シェルモード切り替えのため通常処理に渡す。
  //   - それ以外の文字はバッファへ直接入力する。
  // 【補足】Ctrl なしの Enter は 2 番目の条件で先に false を返すため、その後の Enter 送信ブロック
  // （onSubmit 呼び出し）には到達しない。実際の送信は呼び出し側の通常処理で行われる【推測】。

  const handleInsertModeInput = useCallback(
    (normalizedKey: Key): boolean => {
      if (normalizedKey.name === 'escape') {
        buffer.vimEscapeInsertMode();
        dispatch({ type: 'ESCAPE_TO_NORMAL' });
        updateMode('NORMAL');
        return true;
      }

      if (
        normalizedKey.name === 'tab' ||
        (normalizedKey.name === 'return' && !normalizedKey.ctrl) ||
        normalizedKey.name === 'up' ||
        normalizedKey.name === 'down' ||
        (normalizedKey.ctrl && normalizedKey.name === 'r')
      ) {
        return false;
      }

      if (
        (normalizedKey.ctrl || normalizedKey.meta) &&
        normalizedKey.name === 'v'
      ) {
        return false;
      }

      if (normalizedKey.sequence === '!' && buffer.text.length === 0) {
        return false;
      }

      if (
        normalizedKey.name === 'return' &&
        !normalizedKey.ctrl &&
        !normalizedKey.meta
      ) {
        if (buffer.text.trim() && onSubmit) {
          const submittedValue = buffer.text;
          onSubmit(submittedValue);
          return true;
        }
        return true;
      }

      buffer.handleInput(normalizedKey);
      return true;
    },
    [buffer, dispatch, updateMode, onSubmit],
  );

  // 【補足】Key の各プロパティが undefined の場合に既定値（'' / false）を埋めた Key を作る。
  // 以降の比較を単純にするため。
  const normalizeKey = useCallback(
    (key: Key): Key => ({
      name: key.name || '',
      sequence: key.sequence || '',
      ctrl: key.ctrl || false,
      meta: key.meta || false,
      shift: key.shift || false,
      paste: key.paste || false,
    }),
    [],
  );

  // 【補足】ch / cj / ck / cl（移動範囲を削除して INSERT へ）を実行し、ドットリピート用に記録する。
  const handleChangeMovement = useCallback(
    (movement: 'h' | 'j' | 'k' | 'l'): boolean => {
      const count = getCurrentCount();
      dispatch({ type: 'CLEAR_COUNT' });
      buffer.vimChangeMovement(movement, count);
      updateMode('INSERT');

      const cmdTypeMap = {
        h: CMD_TYPES.CHANGE_MOVEMENT.LEFT,
        j: CMD_TYPES.CHANGE_MOVEMENT.DOWN,
        k: CMD_TYPES.CHANGE_MOVEMENT.UP,
        l: CMD_TYPES.CHANGE_MOVEMENT.RIGHT,
      };

      dispatch({
        type: 'SET_LAST_COMMAND',
        command: { type: cmdTypeMap[movement], count },
      });
      dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
      return true;
    },
    [getCurrentCount, dispatch, buffer, updateMode],
  );

  // 【補足】dh / dj / dk / dl: 対象テキストをヤンクレジスタとクリップボードに入れてから削除し、ドットリピート用に記録する。
  const handleDeleteMovement = useCallback(
    (movement: 'h' | 'j' | 'k' | 'l'): boolean => {
      const count = getCurrentCount();
      const [row, col] = bufferRef.current.cursor;
      const lines = bufferRef.current.lines;

      const { text, linewise } = extractMovementText(
        lines,
        row,
        col,
        movement,
        count,
      );

      dispatch({
        type: 'SET_YANK_REGISTER',
        text,
        linewise,
      });
      writeClipboard(text);
      dispatch({ type: 'CLEAR_COUNT' });
      buffer.vimDeleteMovement(movement, count);

      const cmdTypeMap = {
        h: CMD_TYPES.DELETE_MOVEMENT.LEFT,
        j: CMD_TYPES.DELETE_MOVEMENT.DOWN,
        k: CMD_TYPES.DELETE_MOVEMENT.UP,
        l: CMD_TYPES.DELETE_MOVEMENT.RIGHT,
      };

      dispatch({
        type: 'SET_LAST_COMMAND',
        command: { type: cmdTypeMap[movement], count },
      });
      dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
      return true;
    },
    [getCurrentCount, dispatch, buffer],
  );

  // 【補足】yh / yj / yk / yl: バッファは変更せず、対象テキストをヤンクするだけ。
  const handleYankMovement = useCallback(
    (movement: 'h' | 'j' | 'k' | 'l'): boolean => {
      const count = getCurrentCount();
      const [row, col] = bufferRef.current.cursor;
      const lines = bufferRef.current.lines;

      const { text, linewise } = extractMovementText(
        lines,
        row,
        col,
        movement,
        count,
      );

      dispatch({
        type: 'SET_YANK_REGISTER',
        text,
        linewise,
      });
      writeClipboard(text);
      dispatch({ type: 'CLEAR_COUNT' });

      const cmdTypeMap = {
        h: CMD_TYPES.YANK_MOVEMENT.LEFT,
        j: CMD_TYPES.YANK_MOVEMENT.DOWN,
        k: CMD_TYPES.YANK_MOVEMENT.UP,
        l: CMD_TYPES.YANK_MOVEMENT.RIGHT,
      };

      dispatch({
        type: 'SET_LAST_COMMAND',
        command: { type: cmdTypeMap[movement], count },
      });
      dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
      return true;
    },
    [getCurrentCount, dispatch],
  );

  // 【補足】オペレーター（d / c / y）と単語モーション（w / b / e）の組み合わせ（dw, cb, ye など）を
  // CMD_TYPES のコマンドに対応づけて executeCommand で実行し、ドットリピート用に記録する。
  const handleOperatorMotion = useCallback(
    (operator: 'd' | 'c' | 'y', motion: 'w' | 'b' | 'e'): boolean => {
      const count = getCurrentCount();

      const commandMap = {
        d: {
          w: CMD_TYPES.DELETE_WORD_FORWARD,
          b: CMD_TYPES.DELETE_WORD_BACKWARD,
          e: CMD_TYPES.DELETE_WORD_END,
        },
        c: {
          w: CMD_TYPES.CHANGE_WORD_FORWARD,
          b: CMD_TYPES.CHANGE_WORD_BACKWARD,
          e: CMD_TYPES.CHANGE_WORD_END,
        },
        y: {
          w: CMD_TYPES.YANK_WORD_FORWARD,
          b: CMD_TYPES.YANK_WORD_BACKWARD,
          e: CMD_TYPES.YANK_WORD_END,
        },
      };

      const cmdType = commandMap[operator][motion];
      executeCommand(cmdType, count);

      dispatch({
        type: 'SET_LAST_COMMAND',
        command: { type: cmdType, count },
      });
      dispatch({ type: 'CLEAR_COUNT' });
      dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });

      return true;
    },
    [getCurrentCount, executeCommand, dispatch],
  );

  // 【補足】この Escape キーを Vim が「所有」しているか（＝消費済み・消費すべきか）を返す。
  // ui/AppContainer.tsx のグローバル Escape 処理（ストリーミングのキャンセル、二度押し Esc での入力クリア等）が
  // vimOwnsEscape(key) で問い合わせ、true なら自分の処理を行わない。INSERT→NORMAL 復帰や保留中オペレーターの
  // 解除に使った Esc で、応答のキャンセルまで起きてしまうのを防ぐため。
  // lastHandledEscapeKeyRef は、同じキーイベントを handleInput がすでに処理したかを参照の一致で判定する。
  const ownsEscape = useCallback(
    (key: Key): boolean => {
      if (!vimEnabled || key.name !== 'escape') {
        return false;
      }
      const s = stateRef.current;
      return (
        lastHandledEscapeKeyRef.current === key ||
        s.mode === 'INSERT' ||
        s.pendingCharRead !== null ||
        s.pendingOperator !== null
      );
    },
    [vimEnabled],
  );

  // ── Main key handler ──
  // ── メインのキー処理 ──
  // 【補足】キー入力ごとに呼ばれる入口。戻り値 true = Vim が処理した（呼び出し側は何もしない）、
  // false = Vim では処理しない（呼び出し側の通常の入力処理に任せる）。
  // 判定順序: ① Vim 無効なら false → ② INSERT モード → ③ 1 文字待ち（r/f/t 等）→ ④ NORMAL モード。
  // NORMAL モードでは数字でカウントを蓄積し、続くキーを switch でコマンドに振り分ける。

  const handleInput = useCallback(
    (key: Key): boolean => {
      lastHandledEscapeKeyRef.current = null;
      if (!vimEnabled) {
        return false;
      }

      let normalizedKey: Key;
      try {
        normalizedKey = normalizeKey(key);
      } catch (error) {
        debugLogger.warn('Malformed key input in vim mode:', key, error);
        return false;
      }

      const s = stateRef.current;

      // ── INSERT mode ──
      // ── INSERT モード ──
      if (s.mode === 'INSERT') {
        const handled = handleInsertModeInput(normalizedKey);
        if (handled && normalizedKey.name === 'escape') {
          lastHandledEscapeKeyRef.current = key;
        }
        return handled;
      }

      // ── Pending char read (r, f, F, t, T) ──
      // ── 1 文字待ち（r, f, F, t, T） ──
      // 【補足】Escape なら待ちを解除。印字可能な 1 文字（制御文字でない、コード 32 以上）なら処理し、
      // それ以外のキー（矢印等）は無視して待ちを続ける（true を返して飲み込む）。
      if (s.pendingCharRead && s.mode === 'NORMAL') {
        if (normalizedKey.name === 'escape') {
          lastHandledEscapeKeyRef.current = key;
          dispatch({ type: 'CLEAR_PENDING_STATES' });
          return true;
        }
        if (
          normalizedKey.sequence &&
          normalizedKey.sequence.length === 1 &&
          normalizedKey.sequence.charCodeAt(0) >= 32
        ) {
          return handleCharRead(normalizedKey.sequence);
        }
        return true;
      }

      // ── NORMAL mode ──
      // ── NORMAL モード ──
      // 【補足】空の入力欄での '?' は、キーボードショートカット一覧の表示切替のため通常処理に渡す
      // （ui/components/InputPrompt.tsx の onToggleShortcuts）。
      // Escape は保留中オペレーターがあれば解除して消費し、無ければ通常処理（応答キャンセル等）に渡す。
      // '0' はカウント入力中なら桁として扱い、そうでなければ行頭移動コマンドとして扱う（Vim と同じ）。
      if (s.mode === 'NORMAL') {
        if (
          normalizedKey.sequence === '?' &&
          buffer.text.length === 0 &&
          s.pendingOperator === null &&
          s.count === 0
        ) {
          return false;
        }

        if (normalizedKey.name === 'escape') {
          if (s.pendingOperator) {
            lastHandledEscapeKeyRef.current = key;
            dispatch({ type: 'CLEAR_PENDING_STATES' });
            return true;
          }
          return false;
        }

        if (
          DIGIT_1_TO_9.test(normalizedKey.sequence) ||
          (normalizedKey.sequence === '0' && s.count > 0)
        ) {
          dispatch({
            type: 'INCREMENT_COUNT',
            digit: parseInt(normalizedKey.sequence, 10),
          });
          return true;
        }

        const repeatCount = getCurrentCount();

        switch (normalizedKey.sequence) {
          // ── Movement ──
          // ── 移動（h/j/k/l）。オペレーター保留中なら c/d/y + 移動として処理する ──
          case 'h': {
            if (s.pendingOperator === 'c') return handleChangeMovement('h');
            if (s.pendingOperator === 'd') return handleDeleteMovement('h');
            if (s.pendingOperator === 'y') return handleYankMovement('h');
            if (s.pendingOperator) {
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            }
            buffer.vimMoveLeft(repeatCount);
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }
          case 'j': {
            if (s.pendingOperator === 'c') return handleChangeMovement('j');
            if (s.pendingOperator === 'd') return handleDeleteMovement('j');
            if (s.pendingOperator === 'y') return handleYankMovement('j');
            if (s.pendingOperator) {
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            }
            buffer.vimMoveDown(repeatCount);
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }
          case 'k': {
            if (s.pendingOperator === 'c') return handleChangeMovement('k');
            if (s.pendingOperator === 'd') return handleDeleteMovement('k');
            if (s.pendingOperator === 'y') return handleYankMovement('k');
            if (s.pendingOperator) {
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            }
            buffer.vimMoveUp(repeatCount);
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }
          case 'l': {
            if (s.pendingOperator === 'c') return handleChangeMovement('l');
            if (s.pendingOperator === 'd') return handleDeleteMovement('l');
            if (s.pendingOperator === 'y') return handleYankMovement('l');
            if (s.pendingOperator) {
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            }
            buffer.vimMoveRight(repeatCount);
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          // ── Word movement (small word) ──
          // ── 単語移動（小単語 word: 英数字・記号の区切りで区切る） ──
          case 'w': {
            if (s.pendingOperator === 'd')
              return handleOperatorMotion('d', 'w');
            if (s.pendingOperator === 'c')
              return handleOperatorMotion('c', 'w');
            if (s.pendingOperator === 'y')
              return handleOperatorMotion('y', 'w');
            if (s.pendingOperator) {
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            }
            buffer.vimMoveWordForward(repeatCount);
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }
          case 'b': {
            if (s.pendingOperator === 'd')
              return handleOperatorMotion('d', 'b');
            if (s.pendingOperator === 'c')
              return handleOperatorMotion('c', 'b');
            if (s.pendingOperator === 'y')
              return handleOperatorMotion('y', 'b');
            if (s.pendingOperator) {
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            }
            buffer.vimMoveWordBackward(repeatCount);
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }
          case 'e': {
            if (s.pendingOperator === 'd')
              return handleOperatorMotion('d', 'e');
            if (s.pendingOperator === 'c')
              return handleOperatorMotion('c', 'e');
            if (s.pendingOperator === 'y')
              return handleOperatorMotion('y', 'e');
            if (s.pendingOperator) {
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            }
            buffer.vimMoveWordEnd(repeatCount);
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          // ── Word movement (big WORD) ──
          // ── 単語移動（大単語 WORD: 空白だけで区切る） ──
          // 【補足】W/B/E はバッファ側に専用メソッドが無いため、ここで目的の [行, 列] を計算し、
          // 「行頭へ移動 → 右へ c 列」「上下移動」の組み合わせでカーソルを動かしている。
          // 【補足】ここでは line[c] のように UTF-16 単位で列を数えており、cpLen を使う他の箇所と異なる。
          // 絵文字等を含む行では列がずれる可能性がある【推測】。
          case 'W': {
            if (
              s.pendingOperator === 'd' ||
              s.pendingOperator === 'c' ||
              s.pendingOperator === 'y'
            ) {
              // For now, treat W same as w for operators
              // 現時点では、オペレーターと組み合わせた W は w と同じに扱う。
              return handleOperatorMotion(s.pendingOperator, 'w');
            }
            // Big WORD forward: move to next non-blank after whitespace
            // 大単語の前方移動: 空白の後にある次の非空白文字へ移動する。
            {
              const [row, col] = buffer.cursor;
              const lines = buffer.lines;
              let r = row;
              let c = col;
              for (let i = 0; i < repeatCount; i++) {
                const line = lines[r] ?? '';
                // Skip non-whitespace
                // 非空白文字を読み飛ばす。
                while (c < line.length && !/\s/.test(line[c])) c++;
                // Skip whitespace
                // 空白を読み飛ばす。
                while (c < line.length && /\s/.test(line[c])) c++;
                if (c >= line.length) {
                  r++;
                  c = 0;
                  if (r >= lines.length) {
                    r = lines.length - 1;
                    c = (lines[r] ?? '').length;
                    break;
                  }
                  // Skip blank lines
                  // 空行を読み飛ばす。
                  while (r < lines.length && (lines[r] ?? '').length === 0) {
                    r++;
                    c = 0;
                  }
                  if (r >= lines.length) {
                    r = lines.length - 1;
                    c = (lines[r] ?? '').length;
                    break;
                  }
                }
              }
              buffer.vimMoveToLineStart();
              buffer.vimMoveRight(c);
              // Handle cross-line movement
              // 行をまたぐ移動に対応する。
              const currentRow = buffer.cursor[0];
              if (r !== currentRow) {
                // Need to move vertically too — use vimMoveDown/Up
                // 縦方向にも移動する必要がある — vimMoveDown/Up を使う。
                if (r > currentRow) buffer.vimMoveDown(r - currentRow);
                else buffer.vimMoveUp(currentRow - r);
                buffer.vimMoveToLineStart();
                buffer.vimMoveRight(c);
              }
            }
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }
          case 'B': {
            if (
              s.pendingOperator === 'd' ||
              s.pendingOperator === 'c' ||
              s.pendingOperator === 'y'
            ) {
              return handleOperatorMotion(s.pendingOperator, 'b');
            }
            {
              const [row, col] = buffer.cursor;
              const lines = buffer.lines;
              let r = row;
              let c = col;
              for (let i = 0; i < repeatCount; i++) {
                if (c > 0) {
                  c--;
                  const line = lines[r] ?? '';
                  while (c > 0 && /\s/.test(line[c])) c--;
                  while (c > 0 && !/\s/.test(line[c - 1])) c--;
                } else if (r > 0) {
                  r--;
                  c = (lines[r] ?? '').length;
                  const line = lines[r] ?? '';
                  while (c > 0 && /\s/.test(line[c - 1])) c--;
                  while (c > 0 && !/\s/.test(line[c - 1])) c--;
                }
              }
              const currentRow = buffer.cursor[0];
              if (r !== currentRow) {
                if (r > currentRow) buffer.vimMoveDown(r - currentRow);
                else buffer.vimMoveUp(currentRow - r);
              }
              buffer.vimMoveToLineStart();
              buffer.vimMoveRight(c);
            }
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }
          case 'E': {
            if (
              s.pendingOperator === 'd' ||
              s.pendingOperator === 'c' ||
              s.pendingOperator === 'y'
            ) {
              return handleOperatorMotion(s.pendingOperator, 'e');
            }
            {
              const [row, col] = buffer.cursor;
              const lines = buffer.lines;
              let r = row;
              let c = col;
              for (let i = 0; i < repeatCount; i++) {
                c++;
                let line = lines[r] ?? '';
                if (c >= line.length) {
                  r++;
                  c = 0;
                  if (r >= lines.length) {
                    r = lines.length - 1;
                    c = (lines[r] ?? '').length - 1;
                    break;
                  }
                  while (r < lines.length && (lines[r] ?? '').length === 0) {
                    r++;
                    c = 0;
                  }
                  if (r >= lines.length) {
                    r = lines.length - 1;
                    c = Math.max(0, (lines[r] ?? '').length - 1);
                    break;
                  }
                  line = lines[r] ?? '';
                }
                while (c < line.length && /\s/.test(line[c])) c++;
                while (c < line.length - 1 && !/\s/.test(line[c + 1])) c++;
              }
              const currentRow = buffer.cursor[0];
              if (r !== currentRow) {
                if (r > currentRow) buffer.vimMoveDown(r - currentRow);
                else buffer.vimMoveUp(currentRow - r);
              }
              buffer.vimMoveToLineStart();
              buffer.vimMoveRight(c);
            }
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          // ── Character find ──
          // ── 行内文字検索（f/F/t/T）: ここでは 1 文字待ち状態にするだけで、実際の検索は handleCharRead で行う ──
          case 'f':
          case 'F':
          case 't':
          case 'T':
            // TODO: support operator+find (e.g. dfa = delete to 'a').
            // Currently clears operator to prevent stale state; operator+find
            // should capture the operator, execute the find, then apply the
            // operator over the range from original cursor to found char.
            // TODO: オペレーター + 検索（例: dfa = 'a' まで削除）に対応する。
            // 現状は古い状態が残らないようオペレーターを解除している。本来のオペレーター + 検索は、
            // オペレーターを保持したまま検索を実行し、元のカーソル位置から見つかった文字までの範囲に
            // オペレーターを適用すべきである。
            if (s.pendingOperator) {
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            }
            dispatch({
              type: 'SET_PENDING_CHAR_READ',
              value: normalizedKey.sequence,
            });
            return true;

          // 【補足】';' は直前の f/F/t/T 検索を同じ方向に、',' は逆方向に繰り返す。
          case ';': {
            if (s.lastFind) {
              executeFind(s.lastFind.type, s.lastFind.char, repeatCount);
            }
            dispatch({ type: 'CLEAR_COUNT' });
            dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            return true;
          }
          case ',': {
            if (s.lastFind) {
              // Reverse the find direction
              // 検索方向を反転する。
              const reverseMap: Record<string, 'f' | 'F' | 't' | 'T'> = {
                f: 'F',
                F: 'f',
                t: 'T',
                T: 't',
              };
              executeFind(
                reverseMap[s.lastFind.type],
                s.lastFind.char,
                repeatCount,
              );
            }
            dispatch({ type: 'CLEAR_COUNT' });
            dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            return true;
          }

          // ── Edit commands ──
          // ── 編集コマンド ──
          // 【補足】各コマンドは executeCommand で実行し、SET_LAST_COMMAND で記録して '.' で繰り返せるようにする。
          case 'x': {
            executeCommand(CMD_TYPES.DELETE_CHAR, repeatCount);
            dispatch({
              type: 'SET_LAST_COMMAND',
              command: { type: CMD_TYPES.DELETE_CHAR, count: repeatCount },
            });
            dispatch({ type: 'CLEAR_COUNT' });
            dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            return true;
          }

          // 【補足】r: 次の 1 文字で置換するため 1 文字待ち状態にする。~: カーソル位置から count 文字の大文字/小文字を反転。
          // u: count 回 undo する。
          case 'r':
            dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            dispatch({ type: 'SET_PENDING_CHAR_READ', value: 'r' });
            return true;

          case '~': {
            const [startRow, startCol] = buffer.cursor;
            const line = buffer.lines[startRow] ?? '';
            const count = Math.min(repeatCount, cpLen(line) - startCol);
            if (count > 0) {
              const toggled = [...cpSlice(line, startCol, startCol + count)]
                .map((ch) =>
                  ch === ch.toUpperCase() ? ch.toLowerCase() : ch.toUpperCase(),
                )
                .join('');
              buffer.replaceRange(
                startRow,
                startCol,
                startRow,
                startCol + count,
                toggled,
              );
            }
            dispatch({
              type: 'SET_LAST_COMMAND',
              command: { type: CMD_TYPES.TOGGLE_CASE, count },
            });
            dispatch({ type: 'CLEAR_COUNT' });
            dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            return true;
          }

          case 'u': {
            for (let i = 0; i < repeatCount; i++) buffer.undo();
            dispatch({ type: 'CLEAR_COUNT' });
            dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            return true;
          }

          // ── Mode switching ──
          // ── モード切り替え（i: カーソル位置、a: カーソルの後、o/O: 下/上に新しい行、I/A: 行頭/行末で INSERT へ） ──
          case 'i': {
            buffer.vimInsertAtCursor();
            updateMode('INSERT');
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }
          case 'a': {
            buffer.vimAppendAtCursor();
            updateMode('INSERT');
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }
          case 'o': {
            buffer.vimOpenLineBelow();
            updateMode('INSERT');
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }
          case 'O': {
            buffer.vimOpenLineAbove();
            updateMode('INSERT');
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }
          case 'I': {
            buffer.vimInsertAtLineStart();
            updateMode('INSERT');
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }
          case 'A': {
            buffer.vimAppendAtLineEnd();
            updateMode('INSERT');
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          // ── Line navigation ──
          // ── 行内・行間の移動（0: 行頭、$: 行末、^: 最初の非空白、gg: 先頭行、G: 最終行 / nG: n 行目） ──
          // 【補足】'g' は 1 回目でオペレーター 'g' を保留にし、2 回目（gg）で先頭行へ移動する。
          case '0': {
            if (s.pendingOperator) {
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            }
            buffer.vimMoveToLineStart();
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }
          case '$': {
            if (s.pendingOperator) {
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            }
            buffer.vimMoveToLineEnd();
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }
          case '^': {
            if (s.pendingOperator) {
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            }
            buffer.vimMoveToFirstNonWhitespace();
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }
          case 'g': {
            if (s.pendingOperator === 'g') {
              buffer.vimMoveToFirstLine();
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            } else {
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: 'g' });
            }
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }
          case 'G': {
            if (s.pendingOperator) {
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            }
            if (s.count > 0) {
              buffer.vimMoveToLine(s.count);
            } else {
              buffer.vimMoveToLastLine();
            }
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          // ── Delete / Change / Yank operators ──
          // ── 削除 / 変更 / ヤンクのオペレーター ──
          // 【補足】d / c / y は 1 回目でオペレーターを保留にし、同じキーの 2 回目（dd / cc / yy）で行単位の操作を行う。
          // 別のモーション（w, h など）が続いた場合は上の各 case で「オペレーター + モーション」として処理される。
          // D / C は行末まで削除 / 変更、Y は yy と同じ。
          case 'd': {
            if (s.pendingOperator === 'd') {
              const c = getCurrentCount();
              executeCommand(CMD_TYPES.DELETE_LINE, c);
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: { type: CMD_TYPES.DELETE_LINE, count: c },
              });
              dispatch({ type: 'CLEAR_COUNT' });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            } else {
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: 'd' });
            }
            return true;
          }
          case 'c': {
            if (s.pendingOperator === 'c') {
              const c = getCurrentCount();
              executeCommand(CMD_TYPES.CHANGE_LINE, c);
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: { type: CMD_TYPES.CHANGE_LINE, count: c },
              });
              dispatch({ type: 'CLEAR_COUNT' });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            } else {
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: 'c' });
            }
            return true;
          }
          case 'y': {
            if (s.pendingOperator === 'y') {
              // yy — yank line
              // yy — 行をヤンクする。
              const c = getCurrentCount();
              executeCommand(CMD_TYPES.YANK_LINE, c);
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: { type: CMD_TYPES.YANK_LINE, count: c },
              });
              dispatch({ type: 'CLEAR_COUNT' });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            } else {
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: 'y' });
            }
            return true;
          }
          case 'D': {
            executeCommand(CMD_TYPES.DELETE_TO_EOL, 1);
            dispatch({
              type: 'SET_LAST_COMMAND',
              command: { type: CMD_TYPES.DELETE_TO_EOL, count: 1 },
            });
            dispatch({ type: 'CLEAR_COUNT' });
            dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            return true;
          }
          case 'C': {
            executeCommand(CMD_TYPES.CHANGE_TO_EOL, 1);
            dispatch({
              type: 'SET_LAST_COMMAND',
              command: { type: CMD_TYPES.CHANGE_TO_EOL, count: 1 },
            });
            dispatch({ type: 'CLEAR_COUNT' });
            dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            return true;
          }
          case 'Y': {
            // Y = yy (yank entire line)
            // Y は yy と同じ（行全体をヤンク）。
            const c = getCurrentCount();
            executeCommand(CMD_TYPES.YANK_LINE, c);
            dispatch({
              type: 'SET_LAST_COMMAND',
              command: { type: CMD_TYPES.YANK_LINE, count: c },
            });
            dispatch({ type: 'CLEAR_COUNT' });
            dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            return true;
          }

          // ── Join / Indent ──
          // ── 行の連結（J）/ インデント（>>）/ アウトデント（<<） ──
          case 'J': {
            executeCommand(CMD_TYPES.JOIN_LINES, repeatCount);
            dispatch({
              type: 'SET_LAST_COMMAND',
              command: { type: CMD_TYPES.JOIN_LINES, count: repeatCount },
            });
            dispatch({ type: 'CLEAR_COUNT' });
            dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            return true;
          }
          case '>': {
            if (s.pendingOperator === '>') {
              executeCommand(CMD_TYPES.INDENT_LINE, repeatCount);
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: { type: CMD_TYPES.INDENT_LINE, count: repeatCount },
              });
              dispatch({ type: 'CLEAR_COUNT' });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              return true;
            } else {
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: '>' });
              // Don't clear count — preserve for the second >
              // カウントはクリアしない — 2 回目の > のために保持する。
            }
            return true;
          }
          case '<': {
            if (s.pendingOperator === '<') {
              executeCommand(CMD_TYPES.OUTDENT_LINE, repeatCount);
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: { type: CMD_TYPES.OUTDENT_LINE, count: repeatCount },
              });
              dispatch({ type: 'CLEAR_COUNT' });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              return true;
            } else {
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: '<' });
              // Don't clear count — preserve for the second <
              // カウントはクリアしない — 2 回目の < のために保持する。
            }
            return true;
          }

          // ── Paste ──
          // ── 貼り付け（p: カーソルの後 / 次の行、P: カーソルの前 / 前の行） ──
          // 【補足】内部のヤンクレジスタを優先し、空ならシステムクリップボードを読む。クリップボードから
          // 読んだ場合は改行を含むかどうかで行単位（linewise）かを推定する。
          // 行単位なら行の下（p）/ 上（P）に挿入し、文字単位ならカーソルの後（p）/ 前（P）に挿入する。
          case 'p': {
            let text = s.yankRegister;
            let isLinewise = s.yankLinewise;
            if (!text) {
              text = readClipboard();
              isLinewise = text.includes('\n');
            }
            if (text) {
              onPaste?.();
              const [row, col] = buffer.cursor;
              const line = buffer.lines[row] ?? '';
              if (isLinewise) {
                const repeated = preparePasteText(text, repeatCount);
                if (row + 1 >= buffer.lines.length) {
                  const lastRow = buffer.lines.length - 1;
                  const lastLineLen = cpLen(buffer.lines[lastRow] ?? '');
                  buffer.replaceRange(
                    lastRow,
                    lastLineLen,
                    lastRow,
                    lastLineLen,
                    '\n' + repeated.replace(/\n$/, ''),
                  );
                  // Cursor on first line of pasted text (0-based row+1)
                  // カーソルを貼り付けたテキストの 1 行目へ（0 始まりで row+1）。
                  // 【補足】最終行の後ろへ貼る場合は「行末に改行 + テキスト」を追加する形にしている。
                  buffer.vimMoveToLine(row + 2);
                  buffer.vimMoveToLineStart();
                } else {
                  buffer.replaceRange(row + 1, 0, row + 1, 0, repeated);
                  // Cursor on first line of pasted text (line row+2, i.e. 0-based row+1)
                  // カーソルを貼り付けたテキストの 1 行目へ（1 始まりで row+2 行目、つまり 0 始まりで row+1）。
                  // 【補足】vimMoveToLine の引数は 1 始まりの行番号。
                  buffer.vimMoveToLine(row + 2);
                  buffer.vimMoveToLineStart();
                }
              } else {
                // Paste after cursor
                // カーソルの後ろに貼り付ける。
                const insertCol = Math.min(col + 1, line.length);
                buffer.replaceRange(
                  row,
                  insertCol,
                  row,
                  insertCol,
                  text.repeat(repeatCount),
                );
                buffer.vimMoveLeft(1);
              }
            }
            dispatch({ type: 'CLEAR_COUNT' });
            dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            return true;
          }
          case 'P': {
            let text = s.yankRegister;
            let isLinewise = s.yankLinewise;
            if (!text) {
              text = readClipboard();
              isLinewise = text.includes('\n');
            }
            if (text) {
              onPaste?.();
              const [row, col] = buffer.cursor;
              if (isLinewise) {
                const repeated = preparePasteText(text, repeatCount);
                buffer.replaceRange(row, 0, row, 0, repeated);
                buffer.vimMoveToLine(row + 1);
                buffer.vimMoveToLineStart();
              } else {
                // Paste before cursor
                // カーソルの前に貼り付ける。
                buffer.replaceRange(
                  row,
                  col,
                  row,
                  col,
                  text.repeat(repeatCount),
                );
                // Cursor on first pasted character
                // カーソルを貼り付けた最初の文字へ移動する。
                buffer.vimMoveLeft(cpLen(text) * repeatCount);
              }
            }
            dispatch({ type: 'CLEAR_COUNT' });
            dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            return true;
          }

          // ── Dot repeat ──
          // ── ドットリピート（直前の編集コマンドを同じ回数で再実行する） ──
          case '.': {
            if (s.lastCommand) {
              executeCommand(s.lastCommand.type, s.lastCommand.count);
            }
            dispatch({ type: 'CLEAR_COUNT' });
            dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            return true;
          }

          default: {
            // ── Enter to submit ──
            // ── Enter で送信する（NORMAL モードでも入力内容を送信できる） ──
            if (
              normalizedKey.name === 'return' &&
              !normalizedKey.ctrl &&
              !normalizedKey.meta
            ) {
              if (buffer.text.trim() && onSubmit) {
                const submittedValue = buffer.text;
                onSubmit(submittedValue);
              }
              dispatch({ type: 'CLEAR_COUNT' });
              return true;
            }

            // ── Arrow keys ──
            // ── 矢印キー（h/j/k/l と同じ移動。c オペレーター保留中のみ変更として扱い、d/y 等は解除して単に移動する） ──
            if (normalizedKey.name === 'left') {
              if (s.pendingOperator === 'c') return handleChangeMovement('h');
              if (s.pendingOperator) {
                dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              }
              buffer.vimMoveLeft(repeatCount);
              dispatch({ type: 'CLEAR_COUNT' });
              return true;
            }
            if (normalizedKey.name === 'down') {
              if (s.pendingOperator === 'c') return handleChangeMovement('j');
              if (s.pendingOperator) {
                dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              }
              buffer.vimMoveDown(repeatCount);
              dispatch({ type: 'CLEAR_COUNT' });
              return true;
            }
            if (normalizedKey.name === 'up') {
              if (s.pendingOperator === 'c') return handleChangeMovement('k');
              if (s.pendingOperator) {
                dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              }
              buffer.vimMoveUp(repeatCount);
              dispatch({ type: 'CLEAR_COUNT' });
              return true;
            }
            if (normalizedKey.name === 'right') {
              if (s.pendingOperator === 'c') return handleChangeMovement('l');
              if (s.pendingOperator) {
                dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              }
              buffer.vimMoveRight(repeatCount);
              dispatch({ type: 'CLEAR_COUNT' });
              return true;
            }

            // 【補足】未知のキーは保留状態をすべて解除したうえで消費する（NORMAL モードで文字が入力されないように）。
            dispatch({ type: 'CLEAR_PENDING_STATES' });
            return true;
          }
        }
      }

      return false;
    },
    [
      vimEnabled,
      normalizeKey,
      handleInsertModeInput,
      handleCharRead,
      dispatch,
      getCurrentCount,
      handleChangeMovement,
      handleDeleteMovement,
      handleYankMovement,
      handleOperatorMotion,
      buffer,
      executeCommand,
      updateMode,
      executeFind,
      onSubmit,
      onPaste,
    ],
  );

  // 【補足】戻り値: 現在のモード（表示用）、Vim 有効フラグ、キー処理関数、Escape 所有判定関数。
  return {
    mode: state.mode,
    vimModeEnabled: vimEnabled,
    handleInput,
    ownsEscape,
  };
}
