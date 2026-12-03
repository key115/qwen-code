/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import crypto from 'node:crypto';
import { quote } from 'shell-quote';
import type { Config } from '../../config/config.js';
import type { ShellExecutionConfig } from '../shellExecutionService.js';
import type { EnvironmentSanitizationConfig } from '../environmentSanitization.js';
import { prepareShellSpawn } from '../shellSpawnPreparation.js';
import { findSuitableShell } from '../../utils/Shell.js';
import { getErrorMessage } from '../../utils/errors.js';
import { delay } from '../../utils/delay.js';
import { sha1 } from '../../utils/paths.js';
import { TerminalOutputBuffer } from '../terminal/terminalOutputBuffer.js';
import { TerminalIdleTracker } from '../terminal/terminalIdleTracker.js';
import {
  TerminalRenderer,
  type TerminalScreenSnapshot,
} from '../terminal/terminalRenderer.js';
import { runLogger } from '../../utils/runLogger.js';
import { buildBashPathPolicy } from '../../utils/shell/bashPathPolicy.js';
import {
  getPkillSelfProtectionEnvironment,
  getPkillSelfProtectionSourceCommand,
} from '../../utils/shell/pkillSelfProtection.js';
import {
  appendTaskOutput,
  flushTaskOutput,
  initTaskOutput,
} from '../../utils/task/diskOutput.js';
import {
  spawnTerminalPtyProcess,
  type TerminalPtyDisposable,
  type TerminalPtyProcess,
} from '../terminal/terminalPtyProcess.js';

// 【補足】このファイルの役割: エージェント（LLM）が対話的なコマンド（vim、REPL、対話型インストーラ等）を
// 操作できるよう、疑似端末（PTY: pseudo-terminal）セッションを起動・管理するサービス。
// - LLM は「キー入力を送る（write）」「画面を見る（snapshot）」「サイズ変更（resize）」「閉じる（close）」を
//   ツール経由で行う。画面は TerminalRenderer（仮想端末エミュレータ）で描画し、テキストとして返す。
// - 主な呼び出し元: packages/harness/core/src/tools/bash-pty.ts（シングルトン getInstance() を使用）。
//   *ByPid 系メソッドは、プロセス ID で PTY を操作するバックグラウンドシェル連携用。
// - セッションは「所有者キー」（通常はエージェントのセッション ID）ごとに分離され、他セッションの PTY は見えない。
// - 上限: 所有者ごとに同時 10 セッション、30 分間使われなければ自動で終了させる。
// - 出力はディスク上のタスク出力ファイルにも追記され、後から参照できる（output_path）。

// 【補足】定数: 同時セッション上限、アイドル自動終了までの時間（30 分）、
// 入力後に画面を確認するまでの最小待ち時間（テキスト 50ms / 特殊キー 60ms）、
// 画面が「安定した」とみなす無変化時間（120ms）、入力 1 イベントあたりの最大待ち時間（800ms）。
export const MAX_PTY_SESSIONS = 10;
export const PTY_SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const INPUT_TEXT_MIN_DELAY_MS = 50;
const INPUT_KEY_MIN_DELAY_MS = 60;
const INPUT_SCREEN_STABLE_MS = 120;
const INPUT_EVENT_MAX_WAIT_MS = 800;

// 【補足】PTY 操作で発生するエラーの種類（文字列リテラルのユニオン型）。ツール層はこのコードで
// LLM に返すメッセージを出し分けられる。
export type PtyErrorCode =
  | 'pty_spawn_failed'
  | 'pty_session_not_found'
  | 'pty_session_exited'
  | 'pty_max_sessions'
  | 'pty_write_failed'
  | 'pty_snapshot_failed'
  | 'pty_resize_failed'
  | 'pty_close_failed'
  | 'pty_wait_aborted';

// 【補足】`readonly code` のようにコンストラクタ引数に修飾子を付けると、そのままフィールドになる
// （TypeScript のパラメータプロパティ）。originalError は原因となった例外（Java の cause に相当）。
export class PtyError extends Error {
  constructor(
    readonly code: PtyErrorCode,
    message: string,
    readonly originalError?: unknown,
  ) {
    super(message);
    this.name = 'PtyError';
  }
}

// 【補足】型ガード関数。戻り値型 `error is PtyError` により、true の分岐では error が PtyError として扱われる。
export function isPtyError(error: unknown): error is PtyError {
  return error instanceof PtyError;
}

// 【補足】LLM が送る入力文字列中のエスケープ表記を実際の制御文字に変換する。
// LLM はツール引数（JSON 文字列）に生の制御文字を書きにくいため、文字どおりのバックスラッシュ表記
// \x1b（ESC）、\u0003（Ctrl+C）、\r（Enter）などで指示できるようにしている。
// 対応: \xHH、\uHHHH、\u{H...}、\r \n \t \e(ESC) \v \a \b \f \\ \0。
export function decodePtyInputEscapes(input: string): string {
  return input.replace(
    /\\(x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|u\{([0-9a-fA-F]{1,6})\}|([rntevabf\\0]))/g,
    (_match, _full, hex2, hex4, hexBrace, simple: string | undefined) => {
      if (hex2) return String.fromCharCode(Number.parseInt(hex2, 16));
      if (hex4) return String.fromCharCode(Number.parseInt(hex4, 16));
      if (hexBrace) return String.fromCodePoint(Number.parseInt(hexBrace, 16));
      switch (simple) {
        case 'r':
          return '\r';
        case 'n':
          return '\n';
        case 't':
          return '\t';
        case 'e':
          return '\x1b';
        case 'v':
          return '\x0b';
        case 'a':
          return '\x07';
        case 'b':
          return '\b';
        case 'f':
          return '\f';
        case '\\':
          return '\\';
        case '0':
          return '\0';
        default:
          return simple ?? '';
      }
    },
  );
}

function isByteInRange(value: number, min: number, max: number): boolean {
  return value >= min && value <= max;
}

// 【補足】入力イベントの種類: text = 通常の文字列、key = 認識できた特殊キー（矢印、Enter、Ctrl+C 等）、
// raw = 認識できなかった制御シーケンス（そのまま送るが警告を付ける）。
export type PtyInputEventKind = 'text' | 'key' | 'raw';

// 【補足】入力を分解した 1 単位。bytes = PTY に実際に書き込む内容、label = 結果に表示する人間向けの名前。
export interface PtyInputEvent {
  kind: PtyInputEventKind;
  bytes: string;
  label: string;
  value?: string;
}

export interface PtyParsedInput {
  events: PtyInputEvent[];
  warnings: string[];
}

// 【補足】キー名の対応表。端末では特殊キーは ESC で始まるバイト列（エスケープシーケンス）として送られる:
// - CSI（ESC [ ...）: 例 "ESC [ A" = 上矢印、"ESC [ 3 ~" = Delete
// - SS3（ESC O ...）: 例 "ESC O P" = F1（アプリケーションモードの矢印キーなどもこの形式）
// - C0 制御文字（0x00〜0x1F, 0x7F）: 例 0x03 = Ctrl+C、0x0D = Enter
const CSI_KEY_LABELS = new Map<string, string>([
  ['A', 'ArrowUp'],
  ['B', 'ArrowDown'],
  ['C', 'ArrowRight'],
  ['D', 'ArrowLeft'],
  ['H', 'Home'],
  ['F', 'End'],
  ['1~', 'Home'],
  ['2~', 'Insert'],
  ['3~', 'Delete'],
  ['4~', 'End'],
  ['5~', 'PageUp'],
  ['6~', 'PageDown'],
  ['7~', 'Home'],
  ['8~', 'End'],
  ['15~', 'F5'],
  ['17~', 'F6'],
  ['18~', 'F7'],
  ['19~', 'F8'],
  ['20~', 'F9'],
  ['21~', 'F10'],
  ['23~', 'F11'],
  ['24~', 'F12'],
]);

const SS3_KEY_LABELS = new Map<string, string>([
  ['A', 'ArrowUp'],
  ['B', 'ArrowDown'],
  ['C', 'ArrowRight'],
  ['D', 'ArrowLeft'],
  ['H', 'Home'],
  ['F', 'End'],
  ['P', 'F1'],
  ['Q', 'F2'],
  ['R', 'F3'],
  ['S', 'F4'],
]);

const C0_KEY_LABELS = new Map<number, string>([
  [0x03, 'Ctrl+C'],
  [0x04, 'Ctrl+D'],
  [0x07, 'Bell'],
  [0x08, 'Backspace'],
  [0x09, 'Tab'],
  [0x0a, 'LineFeed'],
  [0x0b, 'VerticalTab'],
  [0x0c, 'FormFeed'],
  [0x0d, 'Enter'],
  [0x7f, 'Backspace'],
]);

function pushTextEvent(events: PtyInputEvent[], value: string): void {
  if (!value) return;
  events.push({
    kind: 'text',
    bytes: value,
    value,
    label: `Text(${value.length})`,
  });
}

// 【補足】CSI シーケンスのキー名を引く。まず「パラメータ＋終端文字」全体で探し、無ければ
// 修飾キー付き（例: "1;5A" = Ctrl+上矢印）とみなして終端文字だけで探す。
function parseCsiKeyLabel(paramsAndIntermediates: string, final: string): string | undefined {
  const sequenceBody = `${paramsAndIntermediates}${final}`;
  return CSI_KEY_LABELS.get(sequenceBody)
    ?? (paramsAndIntermediates ? CSI_KEY_LABELS.get(final) : undefined);
}

// 【補足】LLM からの入力文字列を、PTY に順に送るイベント列に分解する。
// 1 文字ずつ走査し、通常文字は連続部分をまとめて text イベントに、ESC で始まるシーケンスや制御文字は
// 個別の key/raw イベントにする。submit が true なら最後に Enter を追加する。
// 分解する理由: write() では各イベントの後に画面の変化を待つため、「文字列を打つ → 画面更新 → Enter」の
// ように実際のユーザー操作に近い順序・間隔で送れる（一括で送ると TUI アプリが入力を取りこぼすことがある）。
// warnings には認識できない/不完全なシーケンスの情報を入れ、結果として LLM に返す。
export function parsePtyInputEvents(chars: string, submit?: boolean): PtyParsedInput {
  const input = decodePtyInputEscapes(chars);
  const events: PtyInputEvent[] = [];
  const warnings: string[] = [];
  let textStart = 0;
  let i = 0;

  const flushTextBefore = (index: number) => {
    if (index > textStart) {
      pushTextEvent(events, input.slice(textStart, index));
    }
  };

  while (i < input.length) {
    const code = input.charCodeAt(i);

    // 【補足】ESC（0x1b）の処理。末尾の単独 ESC や、直後が ESC/制御文字なら単独の Escape キーとみなす。
    if (code === 0x1b) {
      flushTextBefore(i);

      if (i + 1 >= input.length) {
        events.push({ kind: 'key', bytes: '\x1b', label: 'Escape' });
        i++;
        textStart = i;
        continue;
      }

      const next = input.charCodeAt(i + 1);
      if (next === 0x1b || next < 0x20 || next === 0x7f) {
        events.push({ kind: 'key', bytes: '\x1b', label: 'Escape' });
        i++;
        textStart = i;
        continue;
      }

      // 【補足】0x5b = '['（CSI）。パラメータバイト（0x30-0x3F）→ 中間バイト（0x20-0x2F）→ 終端バイト（0x40-0x7E）
      // の順に読む（ECMA-48 の規定どおり）。終端が無ければ不完全なシーケンスとして残り全部を raw にする。
      if (next === 0x5b) {
        let j = i + 2;
        while (
          j < input.length &&
          isByteInRange(input.charCodeAt(j), 0x30, 0x3f)
        ) {
          j++;
        }
        while (
          j < input.length &&
          isByteInRange(input.charCodeAt(j), 0x20, 0x2f)
        ) {
          j++;
        }

        if (
          j < input.length &&
          isByteInRange(input.charCodeAt(j), 0x40, 0x7e)
        ) {
          const bytes = input.slice(i, j + 1);
          const body = input.slice(i + 2, j);
          const final = input[j];
          const label = parseCsiKeyLabel(body, final);
          if (label) {
            events.push({ kind: 'key', bytes, label });
          } else {
            events.push({ kind: 'raw', bytes, label: 'RawControl' });
            warnings.push(`Unrecognized CSI input sequence: ${JSON.stringify(bytes)}`);
          }
          i = j + 1;
          textStart = i;
          continue;
        }

        const bytes = input.slice(i);
        events.push({ kind: 'raw', bytes, label: 'RawControl' });
        warnings.push(`Incomplete CSI input sequence: ${JSON.stringify(bytes)}`);
        i = input.length;
        textStart = i;
        continue;
      }

      // 【補足】0x4f = 'O'（SS3）。直後の 1 文字が終端。
      if (next === 0x4f) {
        if (i + 2 < input.length) {
          const final = input[i + 2];
          const bytes = input.slice(i, i + 3);
          const label = SS3_KEY_LABELS.get(final);
          if (label) {
            events.push({ kind: 'key', bytes, label });
          } else {
            events.push({ kind: 'raw', bytes, label: 'RawControl' });
            warnings.push(`Unrecognized SS3 input sequence: ${JSON.stringify(bytes)}`);
          }
          i += 3;
          textStart = i;
          continue;
        }

        const bytes = input.slice(i);
        events.push({ kind: 'raw', bytes, label: 'RawControl' });
        warnings.push(`Incomplete SS3 input sequence: ${JSON.stringify(bytes)}`);
        i = input.length;
        textStart = i;
        continue;
      }

      const bytes = input.slice(i, i + 2);
      events.push({ kind: 'raw', bytes, label: 'RawControl' });
      warnings.push(`Unrecognized ESC input sequence: ${JSON.stringify(bytes)}`);
      i += 2;
      textStart = i;
      continue;
    }

    // 【補足】ESC 以外の制御文字は 1 文字ずつ key イベントにする（表に無いものは Ctrl+0xNN と表示）。
    if (code < 0x20 || code === 0x7f) {
      flushTextBefore(i);
      const bytes = input[i];
      events.push({
        kind: 'key',
        bytes,
        label: C0_KEY_LABELS.get(code) ?? `Ctrl+0x${code.toString(16)}`,
      });
      i++;
      textStart = i;
      continue;
    }

    i++;
  }

  flushTextBefore(input.length);
  if (submit) {
    events.push({ kind: 'key', bytes: '\r', label: 'Enter' });
  }
  return { events, warnings };
}

// 【補足】以下はツール（bash-pty.ts）から受け取る各操作のリクエスト型。フィールド名が snake_case なのは
// LLM に見せるツール引数のスキーマをそのまま使っているため。
// - wait_ms: 出力を待つ最大時間、idle_ms: 出力がこの時間途切れたら「落ち着いた」とみなす時間
// - cols/rows: 端末の桁数・行数、submit: 入力の最後に Enter を送るか
// - include_raw_tail: 描画後の画面に加えて生の出力末尾も返すか
export interface PtyOpenRequest {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
  name?: string;
  wait_ms?: number;
  idle_ms?: number;
}

export interface PtyWriteRequest {
  session_id: string;
  chars: string;
  submit?: boolean;
  wait_ms?: number;
  idle_ms?: number;
}

export interface PtySnapshotRequest {
  session_id: string;
  wait_ms?: number;
  idle_ms?: number;
  lines?: number;
  include_raw_tail?: boolean;
  include_metadata?: boolean;
}

export interface PtyResizeRequest {
  session_id: string;
  cols: number;
  rows: number;
  wait_ms?: number;
  idle_ms?: number;
}

export interface PtyCloseRequest {
  session_id: string;
  force?: boolean;
}

// 【補足】一覧表示や close の結果として返すセッションの概要。
export interface PtySessionSummary {
  session_id: string;
  name?: string;
  command: string;
  cwd: string;
  pid?: number;
  output_path?: string;
  alive: boolean;
  cols: number;
  rows: number;
  created_at: number;
  last_used_at: number;
  exit_code?: number;
  signal?: number;
}

// 【補足】画面スナップショットの結果（LLM に返る）。screen = 描画済みの画面テキスト、
// buffer_type = 通常画面か代替画面（alternate: vim や less などの全画面アプリが使う）か、
// screen_hash = 画面の SHA-1（変化の有無を比べるため）、changed_since_input/settled = 入力後に
// 画面が変化したか・安定したか、input_events = 実際に送った入力イベントの名前一覧。
export interface PtySnapshotResult {
  session_id: string;
  name?: string;
  command: string;
  cwd: string;
  pid?: number;
  output_path?: string;
  alive: boolean;
  exit_code?: number;
  signal?: number;
  cols: number;
  rows: number;
  cursor: {
    x: number;
    y: number;
  };
  buffer_type: 'normal' | 'alternate';
  screen: string;
  screen_hash?: string;
  raw_tail?: string;
  last_output_at: number;
  input_events?: string[];
  input_warnings?: string[];
  changed_since_input?: boolean;
  settled?: boolean;
}

// 【補足】内部で保持する 1 セッションの状態。
// - ownerKey: 所有者（エージェントセッション）の識別子
// - renderer / outputBuffer / idleTracker: 画面描画、生出力の末尾保持、最終出力時刻の追跡
// - closed: プロセスが終了したか、disposed: リソース解放済みか、stopping: こちらから kill している最中か
// - writeQueue: 書き込みを順番に実行するための Promise チェーン
// - disposables: PTY のイベント購読の解除用ハンドル、idleTimer: アイドル自動終了のタイマー
// - exitListeners / dataListeners: *ByPid 連携用の外部リスナー
interface PtySession {
  id: string;
  ownerKey: string;
  name?: string;
  command: string;
  cwd: string;
  cols: number;
  rows: number;
  pid: number;
  outputTaskId?: string;
  outputPath?: string;
  ptyProcess: TerminalPtyProcess;
  renderer: TerminalRenderer;
  outputBuffer: TerminalOutputBuffer;
  idleTracker: TerminalIdleTracker;
  createdAt: number;
  lastUsedAt: number;
  closed: boolean;
  disposed: boolean;
  stopping?: boolean;
  exitCode?: number;
  signal?: number;
  cleanup?: () => void;
  writeQueue: Promise<void>;
  disposables: TerminalPtyDisposable[];
  idleTimer?: ReturnType<typeof setTimeout>;
  exitListeners: Set<(exitCode: number, signal?: number) => void>;
  dataListeners: Set<(data: string) => void>;
}

function positiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

// 【補足】値が undefined の環境変数を除いた辞書を作る（PTY 起動 API が string 値しか受け付けないため）。
function definedEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): { [key: string]: string } {
  const result: { [key: string]: string } = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

// 【補足】作業ディレクトリを決める。未指定ならプロジェクトのターゲットディレクトリ、相対パスならそこからの相対。
function resolveCwd(config: Config, requestedCwd?: string): string {
  const base = config.getTargetDir();
  if (!requestedCwd) return base;
  return path.isAbsolute(requestedCwd)
    ? requestedCwd
    : path.resolve(base, requestedCwd);
}

// 【補足】所有者キー。セッション ID があればそれを、無ければ作業ディレクトリから作る。
// これにより、別のエージェントセッションが作った PTY を操作・閲覧できないようにする。
function ownerKeyForConfig(config: Config): string {
  return config.getSessionId?.() || `cwd:${config.getTargetDir()}`;
}

function screenHash(screen: string): string {
  return sha1(screen);
}

// 【補足】環境変数の除去（sanitization）設定の既定値。PTY では何も除去・マスクしない。
const DEFAULT_PTY_SANITIZATION_CONFIG: EnvironmentSanitizationConfig = {
  allowedEnvironmentVariables: [],
  blockedEnvironmentVariables: [],
  enableEnvironmentVariableRedaction: false,
};

// 【補足】ログインシェル（bash -lc）で実行するコマンド文字列を組み立てる。
// - protectionSourceCommand があれば、先にそれを読み込んでから `eval` でユーザーのコマンドを実行する
//   （pkill などで CLI 自身を誤って殺さないための保護。quote() でコマンドを安全にシェル引用する）
// - pathExportCommand があれば、先頭で PATH を設定し直す
function buildLoginShellCommand(
  command: string,
  pathExportCommand?: string | null,
  protectionSourceCommand?: string | null,
): string {
  const protectedCommand = protectionSourceCommand
    ? `${protectionSourceCommand} && \\eval ${quote([command])}`
    : command;
  if (!pathExportCommand) {
    return protectedCommand;
  }

  // Login shell startup files can reset PATH, so restore the shared Bash PATH
  // policy after shell initialization and before running the user's command.
  //
  // 日本語
  // ログインシェルの起動ファイル（.bash_profile 等）が PATH を上書きすることがあるので、シェルの初期化後、
  // ユーザーのコマンドを実行する前に、共通の Bash PATH ポリシーを再適用する。
  return `${pathExportCommand}; ${protectedCommand}`;
}

// 【補足】コマンド文字列を「起動するプログラム＋引数」に変換する。
// Windows では cmd.exe /d /s /c、それ以外では利用可能なシェル（bash 等）を -lc（ログイン＋コマンド実行）で使う。
// environmentOverrides は CLI 自身を守るための環境変数（pkill 対策）。
async function commandToProgramAndArgs(
  command: string,
  pathExportCommand?: string | null,
): Promise<{
  program: string;
  args: string[];
  environmentOverrides: Record<string, string>;
}> {
  if (os.platform() === 'win32') {
    return {
      program: process.env['COMSPEC'] || 'cmd.exe',
      args: ['/d', '/s', '/c', command],
      environmentOverrides: {},
    };
  }

  const shell = await findSuitableShell();
  const protectionSourceCommand =
    await getPkillSelfProtectionSourceCommand(shell);
  return {
    program: shell,
    args: [
      '-lc',
      buildLoginShellCommand(
        command,
        pathExportCommand,
        protectionSourceCommand,
      ),
    ],
    environmentOverrides: getPkillSelfProtectionEnvironment(shell),
  };
}

// 【補足】PTY セッションを管理するサービス本体。プロセス内で 1 つだけ（シングルトン）存在する。
export class PtySessionService {
  private static instance: PtySessionService | undefined;
  private readonly sessions = new Map<string, PtySession>();
  private didInstallExitHandler = false;

  static getInstance(): PtySessionService {
    this.instance ??= new PtySessionService();
    return this.instance;
  }

  // 【補足】新しい PTY セッションを起動し、初期画面のスナップショットを返す。手順:
  // 1. 中断済みなら即エラー。プロセス終了時の後始末ハンドラを（初回のみ）登録
  // 2. 所有者ごとの上限を確認（終了済みセッションはここで掃除）
  // 3. 端末サイズ（既定 160x50）・作業ディレクトリ・環境変数を決める。エディタやページャは無効化
  //    （GIT_EDITOR=true、PAGER=cat）して、LLM が操作できない画面で止まらないようにする
  // 4. PATH ポリシーを適用し、シェルコマンドを組み立て、サンドボックス等の起動準備（prepareShellSpawn）を行う
  // 5. PTY プロセスを起動し、出力ファイルを用意し、セッションオブジェクトを作成
  // 6. 出力（onData）と終了（onExit）のイベントを購読
  // 7. 登録してアイドルタイマーを開始し、出力が落ち着くまで待ってからスナップショットを返す
  async open(
    request: PtyOpenRequest,
    config: Config,
    shellExecutionConfig: ShellExecutionConfig | undefined,
    signal?: AbortSignal,
  ): Promise<PtySnapshotResult> {
    if (signal?.aborted) {
      throw new PtyError(
        'pty_wait_aborted',
        'PTY open aborted.',
      );
    }

    this.installExitHandler();

    const ownerKey = ownerKeyForConfig(config);
    this.enforceSessionLimit(ownerKey);

    const cols = positiveInt(request.cols, 160);
    const rows = positiveInt(request.rows, 50);
    const cwd = resolveCwd(config, request.cwd);
    const env: Record<string, string> = {
      GIT_EDITOR: 'true',
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      PAGER: 'cat',
      GIT_PAGER: 'cat',
      ...request.env,
    };
    const pathPolicy =
      os.platform() === 'win32'
        ? { path: undefined, exportCommand: null }
        : buildBashPathPolicy({
            configEnv: process.env,
            pluginBinPaths: config.getPluginBinPaths(),
            requestPath: env['PATH'],
            basePath: process.env['PATH'],
            isWindows: false,
          });
    if (pathPolicy.path) {
      env['PATH'] = pathPolicy.path;
    }
    const { program, args, environmentOverrides } =
      await commandToProgramAndArgs(
        request.command,
        pathPolicy.exportCommand,
      );
    // Internal protection values win over request-provided environment.
    // 内部の保護用の値は、リクエストで指定された環境変数より優先する。
    Object.assign(env, environmentOverrides);
    runLogger.debug(
      `[PTY] open prepare: command=${JSON.stringify(
        request.command,
      )} program=${JSON.stringify(program)} args=${JSON.stringify(
        args,
      )} cwd=${JSON.stringify(cwd)} cols=${cols} rows=${rows}`,
    );

    // 【補足】シェル実行設定は、呼び出し側の指定 → Config の既定値の順に合成する。
    const defaultShellExecutionConfig = config.getShellExecutionConfig();
    const spawnPreparationConfig = {
      ...defaultShellExecutionConfig,
      ...(shellExecutionConfig ?? {}),
      environmentPreparation:
        shellExecutionConfig?.environmentPreparation ??
        defaultShellExecutionConfig.environmentPreparation,
      pager: shellExecutionConfig?.pager ?? 'cat',
      sanitizationConfig:
        shellExecutionConfig?.sanitizationConfig ??
        config.sanitizationConfig ??
        DEFAULT_PTY_SANITIZATION_CONFIG,
    };
    let preparedSpawn: Awaited<ReturnType<typeof prepareShellSpawn>>;
    try {
      preparedSpawn = await prepareShellSpawn(
        {
          program,
          args,
          cwd,
          env,
        },
        spawnPreparationConfig,
      );
    } catch (error) {
      throw new PtyError(
        'pty_spawn_failed',
        `Failed to prepare terminal command: ${getErrorMessage(error)}`,
        error,
      );
    }

    let ptyProcess: TerminalPtyProcess;
    try {
      runLogger.debug(
        `[PTY] spawn: program=${JSON.stringify(
          preparedSpawn.program,
        )} args=${JSON.stringify(preparedSpawn.args)} cwd=${JSON.stringify(
          preparedSpawn.cwd ?? cwd,
        )}`,
      );
      ptyProcess = await spawnTerminalPtyProcess(
        preparedSpawn.program,
        preparedSpawn.args,
        {
          name: 'xterm-256color',
          cols,
          rows,
          cwd: preparedSpawn.cwd ?? cwd,
          env: definedEnv(preparedSpawn.env),
        },
      );
    } catch (error) {
      preparedSpawn.cleanup?.();
      throw new PtyError(
        'pty_spawn_failed',
        `Failed to spawn terminal command: ${getErrorMessage(error)}`,
        error,
      );
    }

    // 【補足】セッション ID（例: term_1a2b3c4d）。出力ファイルの初期化に失敗しても PTY 自体は使えるので警告に留める。
    const id = `term_${crypto.randomBytes(4).toString('hex')}`;
    runLogger.debug(
      `[PTY] spawned: session_id=${id} pid=${ptyProcess.pid}`,
    );
    let outputTaskId: string | undefined;
    let outputPath: string | undefined;
    try {
      outputTaskId = `pty-${ptyProcess.pid}-${crypto
        .randomBytes(4)
        .toString('hex')}`;
      outputPath = await initTaskOutput(outputTaskId);
    } catch (error) {
      runLogger.warn(
        `[PTY] output file init failed: ${getErrorMessage(error)}`,
      );
      outputTaskId = undefined;
      outputPath = undefined;
    }
    const renderer = new TerminalRenderer(cols, rows);
    const outputBuffer = new TerminalOutputBuffer();
    const idleTracker = new TerminalIdleTracker();
    const now = Date.now();
    const session: PtySession = {
      id,
      ownerKey,
      name: request.name,
      command: request.command,
      cwd: preparedSpawn.cwd ?? cwd,
      cols,
      rows,
      pid: ptyProcess.pid,
      outputTaskId,
      outputPath,
      ptyProcess,
      renderer,
      outputBuffer,
      idleTracker,
      createdAt: now,
      lastUsedAt: now,
      closed: false,
      disposed: false,
      cleanup: preparedSpawn.cleanup,
      writeQueue: Promise.resolve(),
      disposables: [],
      exitListeners: new Set(),
      dataListeners: new Set(),
    };

    // 【補足】出力が来るたびに: 生出力バッファ・出力ファイル・外部リスナーへ渡し、仮想端末に描画し、
    // 最終出力時刻を更新する（idleTracker が「出力が落ち着いたか」の判定に使う）。
    let didLogFirstOutput = false;
    session.disposables.push(
      ptyProcess.onData((data) => {
        if (!didLogFirstOutput) {
          didLogFirstOutput = true;
          runLogger.debug(
            `[PTY] first output: session_id=${id} bytes=${Buffer.byteLength(
              data,
            )}`,
          );
        }
        outputBuffer.append(data);
        if (session.outputTaskId) {
          appendTaskOutput(session.outputTaskId, data);
        }
        for (const listener of session.dataListeners) {
          try {
            listener(data);
          } catch (error) {
            runLogger.warn(
              `[PTY] data listener failed: ${getErrorMessage(error)}`,
            );
          }
        }
        renderer.write(data);
        idleTracker.markOutput();
      }),
    );
    session.disposables.push(
      ptyProcess.onExit(({ exitCode, signal }) => {
        // Explicit stops are reported by the caller that requested the kill.
        // 明示的な停止は、kill を要求した呼び出し側が報告する（ここでは扱わない）。
        if (session.stopping) return;
        const normalizedSignal = signal > 0 ? signal : undefined;
        runLogger.debug(
          `[PTY] exit: session_id=${id} exit_code=${exitCode} signal=${normalizedSignal ?? 'none'}`,
        );
        session.exitCode = exitCode;
        session.signal = normalizedSignal;
        session.closed = true;
        this.runCleanup(session);
        for (const listener of session.exitListeners) {
          try {
            listener(exitCode, normalizedSignal);
          } catch (error) {
            runLogger.warn(
              `[PTY] exit listener failed: ${getErrorMessage(error)}`,
            );
          }
        }
      }),
    );

    this.sessions.set(id, session);
    this.resetIdleTimer(session);
    await this.waitForSession(session, request.wait_ms, request.idle_ms, signal);
    return this.snapshotSession(session, {
      lines: rows,
      include_raw_tail: true,
      include_metadata: true,
    });
  }

  // 【補足】セッションに入力を送り、結果の画面を返す。
  // 1. 入力をイベント列に分解（parsePtyInputEvents）
  // 2. writeQueue に連結して直列実行（同時に複数の write が来ても入力が混ざらない）。各イベントを書き込んだ後、
  //    画面が変化して安定するまで待つ（waitForScreenStable）
  // 3. 全体の出力が落ち着くのを待ってスナップショットを取り、入力イベント名・警告・変化の有無・安定したかを付けて返す
  // `||=` / `&&=` は論理代入演算子（a ||= b は a = a || b）。
  async write(
    request: PtyWriteRequest,
    config: Config,
    signal?: AbortSignal,
  ): Promise<PtySnapshotResult> {
    const session = this.requireLiveSession(
      ownerKeyForConfig(config),
      request.session_id,
    );
    this.touchSession(session);
    const parsedInput = parsePtyInputEvents(request.chars, request.submit);
    let inputStartScreen: string | undefined;
    let inputChanged = false;
    let inputSettled = true;
    if (parsedInput.events.length > 0) {
      session.writeQueue = session.writeQueue.then(async () => {
        const startSnapshot = await this.renderedScreen(session);
        inputStartScreen = startSnapshot.screen;
        let previousScreen = inputStartScreen;
        for (const event of parsedInput.events) {
          await session.ptyProcess.write(event.bytes);
          const waitResult = await this.waitForScreenStable(
            session,
            {
              previousScreen,
              event,
              waitMs:
                request.wait_ms === undefined
                  ? INPUT_EVENT_MAX_WAIT_MS
                  : Math.min(request.wait_ms, INPUT_EVENT_MAX_WAIT_MS),
              stableMs: request.idle_ms ?? INPUT_SCREEN_STABLE_MS,
            },
            signal,
          );
          inputChanged ||= waitResult.changed;
          inputSettled &&= waitResult.settled;
          previousScreen = waitResult.screen;
        }
      });
      try {
        await session.writeQueue;
      } catch (error) {
        // 【補足】失敗したチェーンを残すと以後の write がすべて失敗するので、空の Promise に戻す。
        session.writeQueue = Promise.resolve();
        throw new PtyError(
          'pty_write_failed',
          `Failed to write to terminal session ${session.id}: ${getErrorMessage(
            error,
          )}`,
          error,
        );
      }
    }
    await this.waitForSession(session, request.wait_ms, request.idle_ms, signal);
    const snapshot = await this.snapshotSession(session, {
      lines: session.rows,
      include_raw_tail: true,
      include_metadata: true,
    });
    if (parsedInput.events.length > 0) {
      const inputWarnings = [...parsedInput.warnings];
      if (!inputSettled) {
        inputWarnings.push('Timed out before the rendered screen became stable after input.');
      }
      snapshot.input_events = parsedInput.events.map((event) => event.label);
      snapshot.input_warnings = inputWarnings;
      snapshot.changed_since_input =
        snapshot.screen !== inputStartScreen || inputChanged;
      snapshot.settled = inputSettled;
    }
    return snapshot;
  }

  // 【補足】入力せずに現在の画面を取得する（終了済みセッションでも可。最後の画面を見られる）。
  async snapshot(
    request: PtySnapshotRequest,
    config: Config,
    signal?: AbortSignal,
  ): Promise<PtySnapshotResult> {
    const session = this.requireSession(
      ownerKeyForConfig(config),
      request.session_id,
    );
    this.touchSession(session);
    await this.waitForSession(session, request.wait_ms, request.idle_ms, signal);
    return this.snapshotSession(session, request);
  }

  // 【補足】端末サイズを変更する（PTY プロセスと仮想端末の両方）。待ち時間の指定がある時だけ出力を待つ。
  async resize(
    request: PtyResizeRequest,
    config: Config,
    signal?: AbortSignal,
  ): Promise<PtySnapshotResult> {
    const session = this.requireLiveSession(
      ownerKeyForConfig(config),
      request.session_id,
    );
    const cols = positiveInt(request.cols, session.cols);
    const rows = positiveInt(request.rows, session.rows);
    try {
      session.ptyProcess.resize(cols, rows);
      await session.renderer.resize(cols, rows);
    } catch (error) {
      throw new PtyError(
        'pty_resize_failed',
        `Failed to resize terminal session ${session.id}: ${getErrorMessage(
          error,
        )}`,
        error,
      );
    }
    session.cols = cols;
    session.rows = rows;
    this.touchSession(session);
    if (request.wait_ms !== undefined || request.idle_ms !== undefined) {
      await this.waitForSession(
        session,
        request.wait_ms,
        request.idle_ms,
        signal,
      );
    }
    return this.snapshotSession(session, {
      lines: rows,
      include_raw_tail: true,
      include_metadata: true,
    });
  }

  // 【補足】セッションを終了・解放する。force なら SIGKILL（Windows 以外）で強制終了する。
  async close(
    request: PtyCloseRequest,
    config: Config,
  ): Promise<PtySessionSummary> {
    const session = this.requireSession(
      ownerKeyForConfig(config),
      request.session_id,
    );
    try {
      await this.disposeSession(session, { kill: true, force: request.force });
    } catch (error) {
      throw new PtyError(
        'pty_close_failed',
        `Failed to close terminal session ${session.id}: ${getErrorMessage(error)}`,
        error,
      );
    }
    const summary = this.toSummary(session);
    return summary;
  }

  // 【補足】呼び出し元（所有者）のセッション一覧を返す。
  list(config: Config): PtySessionSummary[] {
    const ownerKey = ownerKeyForConfig(config);
    return [...this.sessions.values()]
      .filter((session) => session.ownerKey === ownerKey)
      .map((session) => this.toSummary(session));
  }

  // 【補足】以下の *ByPid 系は、プロセス ID からセッションを引いて通常のメソッドに委譲するだけの薄いラッパー。
  // tools/bash-pty.ts がバックグラウンドタスクとして PTY を扱う際に使う。
  // `Omit<T, 'session_id'> & { pid: number }` は「T から session_id を除き、pid を足した型」。
  findByPid(config: Config, pid: number): PtySessionSummary | undefined {
    const session = this.findSessionByPid(ownerKeyForConfig(config), pid);
    return session ? this.toSummary(session) : undefined;
  }

  async writeByPid(
    request: Omit<PtyWriteRequest, 'session_id'> & { pid: number },
    config: Config,
    signal?: AbortSignal,
  ): Promise<PtySnapshotResult> {
    const session = this.requireLiveSessionByPid(
      ownerKeyForConfig(config),
      request.pid,
    );
    return this.write(
      {
        session_id: session.id,
        chars: request.chars,
        submit: request.submit,
        wait_ms: request.wait_ms,
        idle_ms: request.idle_ms,
      },
      config,
      signal,
    );
  }

  async snapshotByPid(
    request: Omit<PtySnapshotRequest, 'session_id'> & { pid: number },
    config: Config,
    signal?: AbortSignal,
  ): Promise<PtySnapshotResult> {
    const session = this.requireSessionByPid(
      ownerKeyForConfig(config),
      request.pid,
    );
    return this.snapshot(
      {
        session_id: session.id,
        wait_ms: request.wait_ms,
        idle_ms: request.idle_ms,
        lines: request.lines,
        include_raw_tail: request.include_raw_tail,
        include_metadata: request.include_metadata,
      },
      config,
      signal,
    );
  }

  async resizeByPid(
    request: Omit<PtyResizeRequest, 'session_id'> & { pid: number },
    config: Config,
    signal?: AbortSignal,
  ): Promise<PtySnapshotResult> {
    const session = this.requireLiveSessionByPid(
      ownerKeyForConfig(config),
      request.pid,
    );
    return this.resize(
      {
        session_id: session.id,
        cols: request.cols,
        rows: request.rows,
        wait_ms: request.wait_ms,
        idle_ms: request.idle_ms,
      },
      config,
      signal,
    );
  }

  async closeByPid(
    request: Omit<PtyCloseRequest, 'session_id'> & { pid: number },
    config: Config,
  ): Promise<PtySessionSummary> {
    const session = this.requireSessionByPid(
      ownerKeyForConfig(config),
      request.pid,
    );
    return this.close(
      {
        session_id: session.id,
        force: request.force,
      },
      config,
    );
  }

  // 【補足】プロセス終了の通知を購読する。既に終了していれば queueMicrotask で（同期的にではなく）直後に呼ぶ。
  // 戻り値は購読解除関数。
  onExitByPid(
    config: Config,
    pid: number,
    listener: (exitCode: number, signal?: number) => void,
  ): () => void {
    const session = this.requireSessionByPid(ownerKeyForConfig(config), pid);
    if (session.closed) {
      queueMicrotask(() => listener(session.exitCode ?? 0, session.signal));
      return () => {};
    }
    session.exitListeners.add(listener);
    return () => {
      session.exitListeners.delete(listener);
    };
  }

  // 【補足】出力データの通知を購読する（終了済みなら何もしない）。戻り値は購読解除関数。
  onDataByPid(
    config: Config,
    pid: number,
    listener: (data: string) => void,
  ): () => void {
    const session = this.requireSessionByPid(ownerKeyForConfig(config), pid);
    if (session.closed) return () => {};
    session.dataListeners.add(listener);
    return () => {
      session.dataListeners.delete(listener);
    };
  }

  // 【補足】出力が落ち着くまで待つ（最大 waitMs、出力が idleMs 途切れたら終了。既定 1000ms / 150ms）。
  // 最後に仮想端末の描画を完了させる（flush）ので、直後のスナップショットに最新の出力が反映される。
  private async waitForSession(
    session: PtySession,
    waitMs = 1000,
    idleMs = 150,
    signal?: AbortSignal,
  ): Promise<void> {
    if (session.closed) {
      await session.renderer.flush();
      return;
    }
    try {
      await session.idleTracker.wait(waitMs, idleMs, signal);
    } catch (error) {
      if (signal?.aborted) {
        throw new PtyError(
          'pty_wait_aborted',
          `PTY wait aborted for session ${session.id}.`,
          error,
        );
      }
      throw error;
    }
    await session.renderer.flush();
  }

  // 【補足】「新しい出力が来る」「プロセスが終了する」「waitMs 経過」「中断」のいずれかまで待つ。
  // どれが先に起きても settle() で一度だけ決着させ、リスナーとタイマーを確実に片付ける。
  // timer.unref() は「このタイマーだけのために Node.js プロセスを生かし続けない」指定。
  private async waitForOutputOrTimeout(
    session: PtySession,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (waitMs <= 0 || session.closed) return;
    if (signal?.aborted) throw new Error('PTY wait aborted.');

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        session.dataListeners.delete(onData);
        session.exitListeners.delete(onExit);
        signal?.removeEventListener('abort', onAbort);
      };
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };
      const onData = () => settle(resolve);
      const onExit = () => settle(resolve);
      const onAbort = () =>
        settle(() => reject(new Error('PTY wait aborted.')));
      const timer = setTimeout(() => settle(resolve), waitMs);
      timer.unref?.();

      session.dataListeners.add(onData);
      session.exitListeners.add(onExit);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async renderedScreen(session: PtySession): Promise<TerminalScreenSnapshot> {
    return session.renderer.snapshot(session.rows);
  }

  // 【補足】1 つの入力イベントを送った後、画面が「変化してから安定する」まで待つ。
  // 1. まず最小待ち時間（テキスト 50ms / キー 60ms）待つ
  // 2. 以後、最大 50ms 刻みで出力を待ちながら画面を描画し直し、前回と変わったら安定開始時刻をリセット
  // 3. 「入力前の画面から変化している」かつ「stableMs 以上変化が無い」なら安定（settled: true）
  // 4. 締め切り（waitMs）までに安定しなければ settled: false（write() の結果に警告が付く）
  // 入力しても画面が変わらないケース（例: 何も反応しないキー）は締め切りまで待つことになる。
  private async waitForScreenStable(
    session: PtySession,
    options: {
      previousScreen?: string;
      event: PtyInputEvent;
      waitMs: number;
      stableMs: number;
    },
    signal?: AbortSignal,
  ): Promise<{ screen: string; changed: boolean; settled: boolean }> {
    const differsFromPrevious = (s: string) =>
      options.previousScreen !== undefined && s !== options.previousScreen;

    if (options.waitMs <= 0 || session.closed) {
      const rendered = await this.renderedScreen(session);
      return {
        screen: rendered.screen,
        changed: differsFromPrevious(rendered.screen),
        settled: true,
      };
    }
    if (signal?.aborted) throw new Error('PTY wait aborted.');

    const minDelayMs =
      options.event.kind === 'text'
        ? INPUT_TEXT_MIN_DELAY_MS
        : INPUT_KEY_MIN_DELAY_MS;
    await delay(Math.min(minDelayMs, options.waitMs), signal);

    const deadline = Date.now() + options.waitMs;
    let rendered = await this.renderedScreen(session);
    let screen = rendered.screen;
    let changed = differsFromPrevious(screen);
    let stableSince = Date.now();
    let lastScreen = screen;

    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('PTY wait aborted.');
      const now = Date.now();
      const stableFor = now - stableSince;
      const hasSettled = changed && stableFor >= options.stableMs;
      if (hasSettled || session.closed) {
        return { screen, changed, settled: true };
      }

      const waitFor = Math.min(
        50,
        Math.max(0, deadline - now),
        Math.max(1, options.stableMs - stableFor),
      );
      if (waitFor > 0) {
        await this.waitForOutputOrTimeout(session, waitFor, signal);
      }

      rendered = await this.renderedScreen(session);
      screen = rendered.screen;
      if (screen !== lastScreen) {
        lastScreen = screen;
        stableSince = Date.now();
      }
      if (differsFromPrevious(screen)) {
        changed = true;
      }
    }

    return {
      screen,
      changed: changed || differsFromPrevious(screen),
      settled: false,
    };
  }

  // 【補足】仮想端末から指定行数の画面を取り出し、セッション情報と合わせて結果オブジェクトを作る。
  private async snapshotSession(
    session: PtySession,
    request: Pick<
      PtySnapshotRequest,
      'lines' | 'include_raw_tail' | 'include_metadata'
    >,
  ): Promise<PtySnapshotResult> {
    let rendered: TerminalScreenSnapshot;
    try {
      rendered = await session.renderer.snapshot(request.lines ?? session.rows);
    } catch (error) {
      throw new PtyError(
        'pty_snapshot_failed',
        `Failed to snapshot terminal session ${session.id}: ${getErrorMessage(
          error,
        )}`,
        error,
      );
    }
    const includeRawTail = request.include_raw_tail ?? true;
    return {
      session_id: session.id,
      name: session.name,
      command: session.command,
      cwd: session.cwd,
      pid: session.pid,
      output_path: session.outputPath,
      alive: !session.closed,
      exit_code: session.exitCode,
      signal: session.signal,
      cols: session.cols,
      rows: session.rows,
      cursor: rendered.cursor,
      buffer_type: rendered.bufferType,
      screen: rendered.screen,
      screen_hash: screenHash(rendered.screen),
      raw_tail: includeRawTail ? session.outputBuffer.tailText() : undefined,
      last_output_at: session.idleTracker.getLastOutputAt(),
    };
  }

  // 【補足】セッションを取得する。存在しない・他の所有者のもの・解放済みなら pty_session_not_found。
  // 他の所有者のセッションも「見つからない」と返すことで、存在自体を漏らさない。
  // requireLiveSession は加えて「プロセスが生きていること」を要求する（入力やリサイズ用）。
  private requireSession(ownerKey: string, sessionId: string): PtySession {
    const session = this.sessions.get(sessionId);
    if (!session || session.ownerKey !== ownerKey || session.disposed) {
      throw new PtyError(
        'pty_session_not_found',
        `PTY session not found: ${sessionId}`,
      );
    }
    return session;
  }

  private requireLiveSession(
    ownerKey: string,
    sessionId: string,
  ): PtySession {
    const session = this.requireSession(ownerKey, sessionId);
    if (session.closed) {
      throw new PtyError(
        'pty_session_exited',
        `PTY session has exited: ${sessionId}`,
      );
    }
    return session;
  }

  private findSessionByPid(
    ownerKey: string,
    pid: number,
  ): PtySession | undefined {
    return [...this.sessions.values()].find(
      (session) =>
        session.ownerKey === ownerKey &&
        session.pid === pid &&
        !session.disposed,
    );
  }

  private requireSessionByPid(ownerKey: string, pid: number): PtySession {
    const session = this.findSessionByPid(ownerKey, pid);
    if (!session) {
      throw new PtyError(
        'pty_session_not_found',
        `PTY session not found for PID: ${pid}`,
      );
    }
    return session;
  }

  private requireLiveSessionByPid(
    ownerKey: string,
    pid: number,
  ): PtySession {
    const session = this.requireSessionByPid(ownerKey, pid);
    if (session.closed) {
      throw new PtyError(
        'pty_session_exited',
        `PTY session has exited for PID: ${pid}`,
      );
    }
    return session;
  }

  private toSummary(session: PtySession): PtySessionSummary {
    return {
      session_id: session.id,
      name: session.name,
      command: session.command,
      cwd: session.cwd,
      pid: session.pid,
      output_path: session.outputPath,
      alive: !session.closed,
      cols: session.cols,
      rows: session.rows,
      created_at: session.createdAt,
      last_used_at: session.lastUsedAt,
      exit_code: session.exitCode,
      signal: session.signal,
    };
  }

  // 【補足】出力ファイルを書き出し（flush）、起動準備で作った一時リソースの後始末（cleanup）を一度だけ実行する。
  private runCleanup(session: PtySession): void {
    if (session.outputTaskId) {
      void flushTaskOutput(session.outputTaskId);
    }
    const cleanup = session.cleanup;
    session.cleanup = undefined;
    cleanup?.();
  }

  // 【補足】所有者ごとの同時セッション上限を確認する。終了済み（closed）のセッションはここで解放し、
  // 生きているセッションが上限以上なら pty_max_sessions エラーにする。
  private enforceSessionLimit(ownerKey: string): void {
    let active = 0;
    const toPrune: PtySession[] = [];
    for (const session of this.sessions.values()) {
      if (session.ownerKey !== ownerKey) continue;
      if (session.closed) {
        toPrune.push(session);
      } else if (!session.disposed) {
        active++;
      }
    }
    for (const session of toPrune) {
      void this.disposeSession(session, { kill: false });
    }
    if (active >= MAX_PTY_SESSIONS) {
      throw new PtyError(
        'pty_max_sessions',
        `Maximum terminal sessions reached (${MAX_PTY_SESSIONS}). Close an existing session before opening another.`,
      );
    }
  }

  private touchSession(session: PtySession): void {
    session.lastUsedAt = Date.now();
    this.resetIdleTimer(session);
  }

  // 【補足】アイドルタイマーを張り直す。30 分間操作が無ければセッションを kill して解放する
  // （LLM が閉じ忘れた PTY プロセスが残り続けるのを防ぐ）。
  private resetIdleTimer(session: PtySession): void {
    if (session.disposed) return;
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      if (!session.disposed) {
        void this.disposeSession(session, { kill: true }).catch((error) => {
          runLogger.warn(`[PTY] idle cleanup failed: ${getErrorMessage(error)}`);
        });
      }
    }, PTY_SESSION_IDLE_TIMEOUT_MS);
    session.idleTimer.unref?.();
  }

  // 【補足】セッションを解放する。手順: タイマー解除 → 必要ならプロセスを kill（stopping 中は onExit の
  // 通常処理を抑止）→ 後始末 → イベント購読解除 → 仮想端末の破棄 → 一覧から削除。
  private async disposeSession(
    session: PtySession,
    options: { kill: boolean; force?: boolean },
  ): Promise<void> {
    if (session.disposed) {
      this.sessions.delete(session.id);
      return;
    }
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    if (options.kill && !session.closed) {
      session.stopping = true;
      try {
        await session.ptyProcess.kill(
          options.force && os.platform() !== 'win32' ? 'SIGKILL' : undefined,
        );
      } finally {
        session.stopping = false;
      }
    }
    session.closed = true;
    this.runCleanup(session);
    for (const disposable of session.disposables) {
      disposable.dispose();
    }
    session.renderer.dispose();
    session.disposed = true;
    this.sessions.delete(session.id);
  }

  // 【補足】Node.js プロセス終了時に、残っている全 PTY プロセスを kill するハンドラを一度だけ登録する
  // （CLI 終了後に子プロセスが孤児として残らないように）。'exit' イベント内では非同期処理を待てないため、
  // kill を投げるだけのベストエフォート。
  private installExitHandler(): void {
    if (this.didInstallExitHandler) return;
    this.didInstallExitHandler = true;
    process.once('exit', () => {
      for (const session of this.sessions.values()) {
        try {
          void session.ptyProcess.kill()?.catch(() => {});
        } catch {
          // best effort cleanup
          // ベストエフォートの後始末（失敗しても無視する）
        }
      }
    });
  }
}
