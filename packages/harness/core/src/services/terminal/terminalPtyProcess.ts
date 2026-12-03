/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {
  spawn as spawnChild,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import type * as Pty from '@lydell/node-pty';
import { getBunNativesRuntimeDir } from '../../bootstrap/bunNativesBootstrap.js';
import { killProcessGroup } from '../../utils/process-utils.js';
import { BRAND_CLI_BIN, BRAND_FIXED_ENV_PREFIX } from '../../config/brand.js';

// 【補足】このファイルの役割: 疑似端末（PTY: pseudo-terminal）上でプロセスを起動する部分を抽象化する。
// PTY を使うと、起動されたプログラムは「本物のターミナルにつながっている」と認識するため、
// 対話的なプログラム（vim、python REPL、パスワード入力など）も動かせる。
// ネイティブモジュール @lydell/node-pty を使うが、実行方式が 2 通りある:
//  - InProcessPtyProcess: 今の Node プロセス内で node-pty を直接使う
//  - NodeHelperPtyProcess: 別の Node 子プロセス（ヘルパー）を起動し、その中で node-pty を動かして
//    stdin/stdout の JSON 行でやり取りする。Bun ランタイム（ネイティブモジュール非互換）や
//    Windows（ConPTY の終了処理の都合）で使う。
// 呼び出し元: packages/harness/core/src/services/pty/ptySessionService.ts の spawnTerminalPtyProcess() 呼び出し。

// 【補足】バックエンドを強制する環境変数（'in-process' か 'node-helper'）と、ヘルパーを起動する
// node 実行ファイルのパスを指定する環境変数の名前。接頭辞はブランド（製品名）ごとに異なる。
export const ENV_TERMINAL_PTY_BACKEND = `${BRAND_FIXED_ENV_PREFIX}TERMINAL_PTY_BACKEND`;
export const ENV_TERMINAL_NODE = `${BRAND_FIXED_ENV_PREFIX}TERMINAL_NODE`;

// 【補足】イベント購読を解除するためのオブジェクト（dispose() で解除）。
export interface TerminalPtyDisposable {
  dispose(): void;
}

// 【補足】2 つの実装（ヘルパー方式／プロセス内方式）が共通で満たすインターフェース。
// 呼び出し側はどちらの方式かを意識せずに書き込み・リサイズ・終了・出力購読ができる。
export interface TerminalPtyProcess {
  pid: number;
  write(data: string): Promise<void>;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void | Promise<void>;
  onData(handler: (data: string) => void): TerminalPtyDisposable;
  onExit(
    handler: (event: { exitCode: number; signal: number }) => void,
  ): TerminalPtyDisposable;
}

// 【補足】PTY 起動オプション。name は端末種別（TERM 名、例: 'xterm-256color'）、cols/rows は端末サイズ。
export interface TerminalPtySpawnOptions {
  name: string;
  cols: number;
  rows: number;
  cwd: string;
  env: { [key: string]: string };
}

// 【補足】ヘルパースクリプトのバージョン。ファイル名に含めるので、内容を変えたら上げることで
// 古いバージョンの CLI が書いたファイルと衝突しない。
const HELPER_VERSION = 4;
// Leave room to start taskkill within the CLI's 2 s execution shutdown budget.
// CLI の実行終了処理の持ち時間（2 秒）の中で、taskkill を開始する余裕を残す値にしている。
const CONPTY_CLOSE_GRACE_MS = 1250;
// 【補足】ヘルパースクリプトを書き出す一時ファイルのパス（OS の一時ディレクトリ配下）。
const HELPER_FILE = path.join(
  os.tmpdir(),
  `${BRAND_CLI_BIN}-terminal-pty-helper-v${HELPER_VERSION}.cjs`,
);
// 【補足】ESM では require が使えないため、createRequire で CommonJS 方式のモジュール解決関数を作る
// （ここでは node-pty の package.json の場所を調べるためだけに使う）。
const requireFromHere = createRequire(import.meta.url);

// 【補足】Bun ランタイム上で動いているか（process.versions.bun が存在するか）。
function isBunRuntime(): boolean {
  const bunVersion = process.versions['bun'];
  return typeof bunVersion === 'string';
}

// 【補足】ヘルパー方式を使うかを決める。環境変数での強制指定が最優先で、無ければ
// Bun か Windows のときにヘルパー方式にする。
function shouldUseNodeHelper(): boolean {
  const forced = process.env[ENV_TERMINAL_PTY_BACKEND];
  if (forced === 'in-process') return false;
  if (forced === 'node-helper') return true;
  return isBunRuntime() || process.platform === 'win32';
}

// 【補足】パス中の最後の node_modules ディレクトリまでを返す
// （例: /a/node_modules/@lydell/node-pty/package.json → /a/node_modules）。
function findNodeModulesRoot(packageJsonPath: string): string | undefined {
  const parts = packageJsonPath.split(path.sep);
  const index = parts.lastIndexOf('node_modules');
  if (index < 0) return undefined;
  const root = parts.slice(0, index + 1).join(path.sep);
  return root || path.sep;
}

function appendNodePath(entries: string[], entry: string | undefined): void {
  if (!entry || !fs.existsSync(entry) || entries.includes(entry)) return;
  entries.push(entry);
}

// 【補足】ヘルパー子プロセスの環境変数を作る。ヘルパーは一時ディレクトリに置かれた単独スクリプトなので、
// そのままでは `require('@lydell/node-pty')` が解決できない。そこで NODE_PATH（モジュール検索パス）に
// 次を重複なく追加する: (1) 既存の NODE_PATH、(2) Bun 用に展開されたネイティブモジュールの
// ランタイムディレクトリ、(3) 今のプロセスから見える node-pty の node_modules。
function buildHelperEnv(): NodeJS.ProcessEnv {
  const nodePathEntries: string[] = [];
  for (const entry of (process.env['NODE_PATH'] || '').split(path.delimiter)) {
    appendNodePath(nodePathEntries, entry);
  }

  const runtimeDir = getBunNativesRuntimeDir();
  if (runtimeDir) {
    appendNodePath(nodePathEntries, path.join(runtimeDir, 'node_modules'));
  }

  try {
    appendNodePath(
      nodePathEntries,
      findNodeModulesRoot(
        requireFromHere.resolve('@lydell/node-pty/package.json'),
      ),
    );
  } catch {
    // In a Bun-compiled binary the package may only be available from the
    // extracted runtime tree above.
    // Bun でコンパイルされたバイナリでは、このパッケージは上で追加した展開済みランタイムツリーからしか
    // 利用できない場合があるので、解決に失敗しても無視する。
  }

  return {
    ...process.env,
    ...(nodePathEntries.length > 0
      ? { NODE_PATH: nodePathEntries.join(path.delimiter) }
      : {}),
  };
}

// 【補足】このプロセス内でヘルパーファイルを書き出し済みか（2 回目以降はファイル確認を省く）。
let helperFileReady = false;

// 【補足】ヘルパースクリプト（CommonJS の .cjs）を一時ファイルに書き出し、そのパスを返す。
// 下の String.raw テンプレートリテラルの中身は「ヘルパー子プロセスで実行される JavaScript コード」
// そのもので、このファイルのコードとしては実行されない（文字列なので変更禁止）。
// ヘルパーのプロトコル（1 行 1 JSON）:
//  - 親 → ヘルパー（stdin）: {action:'spawn'|'write'|'resize'|'kill', ...}
//    write のデータは base64 で送る（改行やバイナリを JSON 行に安全に載せるため）
//  - ヘルパー → 親（stdout）: {type:'ready'|'data'|'exit'|'wrote'|'error', ...}
//    'wrote' は seq 番号付きの書き込み完了通知（ack）
// stdin が閉じられる（親の終了）か SIGINT/SIGTERM で端末を kill して終了する。
// Windows では ConPTY を閉じる前に node-pty がコンソールのプロセス一覧を照会するため、
// 即 exit せず kill だけ行う（文字列内のコメント参照）。
// 既に同じ内容のファイルがあれば書き直さない。mode 0o600 は所有者のみ読み書き可能にする指定。
function writeHelperFile(): string {
  if (helperFileReady) return HELPER_FILE;
  const code = String.raw`
const readline = require('node:readline');
const pty = require('@lydell/node-pty');

let terminal;
let closingConpty = false;

function send(message) {
  if (closingConpty) return;
  process.stdout.write(JSON.stringify(message) + '\n');
}

function decode(data) {
  return Buffer.from(data || '', 'base64').toString('utf8');
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

function cleanupAndExit() {
  if (process.platform === 'win32' && terminal) {
    if (closingConpty) return;
    closingConpty = true;
    process.stdin.destroy();
    // node-pty queries the console process list before closing ConPTY.
    terminal.kill();
    return;
  }
  try {
    terminal && terminal.kill();
  } catch {}
  process.exit(0);
}

rl.on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch (error) {
    send({ type: 'error', message: 'Invalid helper message: ' + error.message });
    return;
  }

  try {
    if (message.action === 'spawn') {
      terminal = pty.spawn(message.program, message.args || [], message.options);
      send({ type: 'ready', pid: terminal.pid });
      terminal.onData((data) => {
        send({
          type: 'data',
          data: Buffer.from(data, 'utf8').toString('base64'),
        });
      });
      terminal.onExit(({ exitCode, signal }) => {
        if (closingConpty) return;
        send({ type: 'exit', exitCode, signal });
        process.exit(0);
      });
      return;
    }

    if (!terminal) {
      send({ type: 'error', message: 'Terminal has not been spawned.' });
      return;
    }

    if (message.action === 'write') {
      terminal.write(decode(message.data));
      if (message.seq !== undefined) {
        send({ type: 'wrote', seq: message.seq });
      }
    } else if (message.action === 'resize') {
      terminal.resize(message.cols, message.rows);
    } else if (message.action === 'kill') {
      terminal.kill(message.signal);
    }
  } catch (error) {
    send({
      type: 'error',
      message: error && error.message ? error.message : String(error),
    });
  }
});

rl.on('close', cleanupAndExit);
process.on('SIGINT', cleanupAndExit);
process.on('SIGTERM', cleanupAndExit);

process.on('exit', () => {
  if (closingConpty) return;
  try {
    terminal && terminal.kill();
  } catch {}
});
`;
  try {
    if (
      fs.existsSync(HELPER_FILE) &&
      fs.readFileSync(HELPER_FILE, 'utf8') === code
    ) {
      helperFileReady = true;
      return HELPER_FILE;
    }
  } catch {
    // Rewrite below.
    // 読み込みに失敗しても、下で書き直すので無視する。
  }
  fs.writeFileSync(HELPER_FILE, code, { mode: 0o600 });
  helperFileReady = true;
  return HELPER_FILE;
}

// 【補足】Set からハンドラーを取り除く dispose() を持つオブジェクトを作るジェネリック関数
// （<T> は Java のジェネリクスと同様の型パラメータ）。
function disposableFrom<T>(items: Set<T>, item: T): TerminalPtyDisposable {
  return {
    dispose: () => {
      items.delete(item);
    },
  };
}

// 【補足】ヘルパー子プロセス経由の PTY 実装。主な状態:
// - dataHandlers / exitHandlers: onData / onExit で登録されたリスナー
// - stdoutBuffer: ヘルパーの stdout を行単位に区切るための未処理バッファ
// - stderrBuffer: エラー表示用に stderr の末尾 4000 文字だけ保持
// - ready: ヘルパーが 'ready' を返す（＝PTY 起動成功）まで待つ Promise
// - pendingWrites: seq 番号 → 書き込み完了待ちの Promise の resolve/reject とタイムアウトタイマー
class NodeHelperPtyProcess implements TerminalPtyProcess {
  pid: number;
  private readonly dataHandlers = new Set<(data: string) => void>();
  private readonly exitHandlers = new Set<
    (event: { exitCode: number; signal: number }) => void
  >();
  private stdoutBuffer = '';
  private stderrBuffer = '';
  private didExit = false;
  private readySettled = false;
  private readyResolve!: () => void;
  private readyReject!: (error: Error) => void;
  private nextWriteSeq = 1;
  private readonly pendingWrites = new Map<
    number,
    { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  readonly ready: Promise<void>;

  // 【補足】private コンストラクタ。生成は static spawn() 経由のみ（Java のファクトリメソッドと同じ）。
  // `readyResolve!` の `!` は「コンストラクタ内で必ず代入される」とコンパイラに伝える明確な代入アサーション。
  // 子プロセスのイベントを購読し、起動前に終了した場合は ready を reject する。
  private constructor(private readonly child: ChildProcessWithoutNullStreams) {
    this.pid = child.pid ?? -1;
    this.ready = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      this.consumeStdout(chunk);
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.stderrBuffer = (this.stderrBuffer + chunk).slice(-4000);
    });

    child.on('error', (error) => {
      this.rejectReady(error);
      this.emitExit({ exitCode: 1, signal: 0 });
    });

    child.on('exit', (code, signal) => {
      if (!this.readySettled) {
        const detail = this.stderrBuffer ? `: ${this.stderrBuffer}` : '';
        this.rejectReady(
          new Error(`Terminal PTY helper exited before ready${detail}`),
        );
      }
      this.emitExit({
        exitCode: code ?? 0,
        signal: typeof signal === 'string' ? 1 : 0,
      });
    });
  }

  // 【補足】ヘルパーを起動して PTY を開く。
  //  1. ヘルパースクリプトを一時ファイルに用意
  //  2. node 実行ファイルを決定（環境変数指定 → NODE → Bun なら PATH 上の 'node'、それ以外は自分自身）
  //  3. ヘルパーを起動し、spawn メッセージを送る
  //  4. 'ready' を待つ。失敗時は stderr の内容を付けたエラーを投げる
  static async spawn(
    program: string,
    args: string[],
    options: TerminalPtySpawnOptions,
  ): Promise<NodeHelperPtyProcess> {
    const helperPath = writeHelperFile();
    const nodePath =
      process.env[ENV_TERMINAL_NODE] ||
      process.env['NODE'] ||
      (isBunRuntime() ? 'node' : process.execPath);
    const child = spawnChild(nodePath, [helperPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildHelperEnv(),
    });
    const helper = new NodeHelperPtyProcess(child);
    helper.send({
      action: 'spawn',
      program,
      args,
      options,
    });
    await helper.ready.catch((error) => {
      const detail = helper.stderrBuffer ? `: ${helper.stderrBuffer}` : '';
      throw new Error(`Failed to start terminal PTY helper${detail}`, {
        cause: error,
      });
    });
    return helper;
  }

  // 【補足】端末へ入力を書き込む。連番 seq を振って送り、ヘルパーから同じ seq の 'wrote' が
  // 返ったら resolve する。3 秒以内に返らなければタイムアウトで reject。
  // ack を待つことで、呼び出し側は「入力が確実に PTY へ届いた」後に次の処理（画面取得など）ができる。
  write(data: string): Promise<void> {
    if (this.didExit) {
      return Promise.reject(new Error('Terminal PTY helper has exited.'));
    }

    const seq = this.nextWriteSeq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingWrites.delete(seq);
        reject(new Error(`Timed out waiting for PTY helper write ack ${seq}.`));
      }, 3000);
      timer.unref?.();
      this.pendingWrites.set(seq, { resolve, reject, timer });
      const sent = this.send({
        action: 'write',
        seq,
        data: Buffer.from(data, 'utf8').toString('base64'),
      });
      if (!sent) {
        clearTimeout(timer);
        this.pendingWrites.delete(seq);
        reject(new Error('Terminal PTY helper stdin is closed.'));
      }
    });
  }

  resize(cols: number, rows: number): void {
    this.send({ action: 'resize', cols, rows });
  }

  // 【補足】端末プロセスを終了させる。
  // - Windows: ヘルパーの stdin を閉じてヘルパー自身に ConPTY を閉じさせ、最大 1.25 秒待つ。
  //   それでも終わらなければ、ヘルパーのプロセスグループごと強制終了する。
  // - それ以外: ヘルパーに kill メッセージを送り、250ms 以内に終わらなければヘルパー自体に
  //   シグナルを送る。ヘルパーの exit イベントで解決する Promise を返す。
  async kill(signal?: string): Promise<void> {
    const helperExited = () =>
      this.child.exitCode !== null || this.child.signalCode !== null;
    if (helperExited()) return;
    if (process.platform === 'win32') {
      this.child.stdin.end();
      const deadline = AbortSignal.timeout(CONPTY_CLOSE_GRACE_MS);
      try {
        await once(this.child, 'exit', { signal: deadline });
      } catch (error) {
        if (!deadline.aborted) throw error;
        if (helperExited()) return;
        // this.pid identifies the shell inside the PTY; child.pid owns ConPTY.
        // this.pid は PTY 内のシェルを指し、ConPTY を所有しているのは child.pid（ヘルパー）なので、
        // こちらを終了対象にする。
        await killProcessGroup({
          pid: this.child.pid!,
          isLeaderExited: helperExited,
        });
      }
      return;
    }
    const exited = new Promise<void>((resolve) => {
      this.child.once('exit', () => resolve());
    });
    this.send({ action: 'kill', signal });
    if (!this.didExit) {
      const timer = setTimeout(() => {
        if (!this.didExit) {
          this.child.kill(signal as NodeJS.Signals | undefined);
        }
      }, 250);
      timer.unref?.();
    }
    return exited;
  }

  onData(handler: (data: string) => void): TerminalPtyDisposable {
    this.dataHandlers.add(handler);
    return disposableFrom(this.dataHandlers, handler);
  }

  onExit(
    handler: (event: { exitCode: number; signal: number }) => void,
  ): TerminalPtyDisposable {
    this.exitHandlers.add(handler);
    return disposableFrom(this.exitHandlers, handler);
  }

  // 【補足】ヘルパーへ JSON 1 行を送る。stdin が閉じていれば false。
  private send(message: unknown): boolean {
    if (this.child.stdin.destroyed || !this.child.stdin.writable) return false;
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      // The caller will observe the eventual exit event.
      // 呼び出し側はいずれ発生する exit イベントで異常を知ることになるので、ここでは false を返すだけ。
      return false;
    }
  }

  // 【補足】stdout のデータは任意の位置で分割されて届くため、バッファに溜めて改行ごとに 1 メッセージとして処理する。
  private consumeStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newlineIndex = this.stdoutBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineIndex);
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      this.handleMessageLine(line);
      newlineIndex = this.stdoutBuffer.indexOf('\n');
    }
  }

  // 【補足】ヘルパーからのメッセージ 1 行を種類ごとに処理する。
  // ready → PTY 内シェルの pid を記録して ready を解決 / data → base64 を復号してリスナーへ /
  // exit → 終了通知 / wrote → 書き込み ack / error → 起動待ちと書き込み待ちをすべて reject。
  private handleMessageLine(line: string): void {
    if (!line.trim()) return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.readyReject(
        new Error(`Invalid terminal PTY helper response: ${line}`, {
          cause: error,
        }),
      );
      return;
    }

    const { type, pid, data: encoded, exitCode, signal, seq } = message;
    if (type === 'ready') {
      if (typeof pid === 'number') this.pid = pid;
      this.resolveReady();
      return;
    }

    if (type === 'data' && typeof encoded === 'string') {
      const data = Buffer.from(encoded, 'base64').toString('utf8');
      for (const handler of this.dataHandlers) handler(data);
      return;
    }

    if (type === 'exit') {
      this.emitExit({
        exitCode: typeof exitCode === 'number' ? exitCode : 0,
        signal: typeof signal === 'number' ? signal : 0,
      });
      return;
    }

    if (type === 'wrote' && typeof seq === 'number') {
      this.resolveWrite(seq);
      return;
    }

    if (type === 'error') {
      const error = new Error(String(message['message'] ?? 'PTY helper error'));
      this.rejectReady(error);
      this.rejectPendingWrites(error);
    }
  }

  // 【補足】以下は ready / 書き込み待ちの Promise を一度だけ決着させるための小さなヘルパー群。
  // emitExit() は終了を 1 回だけ通知し、未完了の書き込みをすべて失敗させる。
  private resolveReady(): void {
    if (this.readySettled) return;
    this.readySettled = true;
    this.readyResolve();
  }

  private rejectReady(error: Error): void {
    if (this.readySettled) return;
    this.readySettled = true;
    this.readyReject(error);
  }

  private resolveWrite(seq: number): void {
    const pending = this.pendingWrites.get(seq);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingWrites.delete(seq);
    pending.resolve();
  }

  private rejectPendingWrites(error: Error): void {
    for (const [seq, pending] of this.pendingWrites) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pendingWrites.delete(seq);
    }
  }

  private emitExit(event: { exitCode: number; signal: number }): void {
    if (this.didExit) return;
    this.didExit = true;
    this.rejectPendingWrites(new Error('Terminal PTY helper exited.'));
    for (const handler of this.exitHandlers) handler(event);
  }
}

// 【補足】同一プロセス内で node-pty を直接使う実装。node-pty の IPty をインターフェースに合わせて
// 薄く包むだけ（アダプターパターン）。write は同期なので即解決する Promise を返す。
class InProcessPtyProcess implements TerminalPtyProcess {
  constructor(private readonly terminal: Pty.IPty) {}

  get pid(): number {
    return this.terminal.pid;
  }

  write(data: string): Promise<void> {
    this.terminal.write(data);
    return Promise.resolve();
  }

  resize(cols: number, rows: number): void {
    this.terminal.resize(cols, rows);
  }

  kill(signal?: string): void {
    try {
      this.terminal.kill(signal);
    } catch {
      // The in-process terminal may already have exited.
      // プロセス内の端末は既に終了している可能性があるので、例外は無視する。
    }
  }

  onData(handler: (data: string) => void): TerminalPtyDisposable {
    return this.terminal.onData(handler);
  }

  onExit(
    handler: (event: { exitCode: number; signal: number }) => void,
  ): TerminalPtyDisposable {
    return this.terminal.onExit(({ exitCode, signal }) => {
      handler({ exitCode, signal: signal ?? 0 });
    });
  }
}

// 【補足】公開エントリポイント。実行環境に応じてヘルパー方式かプロセス内方式で PTY プロセスを起動する。
// プロセス内方式では `await import(...)`（動的 import）で node-pty を必要になったときだけ読み込む。
// これにより、ネイティブモジュールが読めない環境でもこのファイル自体の読み込みは失敗しない。
export async function spawnTerminalPtyProcess(
  program: string,
  args: string[],
  options: TerminalPtySpawnOptions,
): Promise<TerminalPtyProcess> {
  if (shouldUseNodeHelper()) {
    return NodeHelperPtyProcess.spawn(program, args, options);
  }
  const pty = await import('@lydell/node-pty');
  return new InProcessPtyProcess(pty.spawn(program, args, options));
}
