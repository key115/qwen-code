/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Agent View のワーカー（バックグラウンドで動く qwen CLI）を
// PTY（擬似端末, pseudo terminal）上で起動・管理する低レベル層。
// - node-pty（ネイティブモジュール）の動的ロードと利用可否チェック
// - 起動設定ファイル（launch file）の検証 validateAgentViewLaunchConfig()
// - PTY 上でのワーカー起動 launchAgentViewPtyHost() と操作ハンドルの提供
// - 出力を上限付きで保持するリングバッファ BoundedOutputRing
// 主な呼び出し元: pty-host-process.ts の runAgentViewPtyHostProcess()（PTY ホスト用の
// 子プロセス内で launchAgentViewPtyHost を呼ぶ）。supervisor-process.ts は
// pty-host-process.ts 経由でこの層を使い、型（AgentViewPtyHostHandle 等）も参照する。
import { StringDecoder } from 'node:string_decoder';
import { PTY_HOST_AUTH_TOKEN_ENV, PTY_HOST_ID_ENV } from './pty-host-env.js';
import { AGENT_VIEW_WORKER_ENV_KEYS } from './worker-sideband.js';
import type { AgentViewLaunchFile } from './protocol.js';

// 【補足】ワーカー出力を保持する既定の上限（1 MiB）。アタッチ時の画面再現などに使う。
export const DEFAULT_AGENT_VIEW_PTY_OUTPUT_BYTES = 1024 * 1024;
// 【補足】ワーカーに引き継がせない環境変数。
// - PTY ホストの認証トークン/ID: ワーカーに漏らすと権限を越えた接続が可能になる
// - TMUX/STY(screen)/WINDOW 等: 親の端末多重化ソフトの情報。ワーカーは独自の PTY 上で動くので誤認させない
// - COLUMNS/LINES: 端末サイズは PTY の cols/rows で決まるため、古い値を残さない
// - NO_COLOR/FORCE_COLOR/CI: 色出力や非対話モード判定を親の設定に引きずられないようにする【推測】
const INTERNAL_ONLY_WORKER_ENV_KEYS = new Set([
  PTY_HOST_AUTH_TOKEN_ENV,
  PTY_HOST_ID_ENV,
  'TMUX',
  'TMUX_PANE',
  'STY',
  'WINDOW',
  'WINDOWID',
  'TERMCAP',
  'COLUMNS',
  'LINES',
  'NO_COLOR',
  'FORCE_COLOR',
  'CI',
]);

export interface AgentViewPtySpawnOptions {
  cwd: string;
  name: string;
  cols: number;
  rows: number;
  env: Record<string, string>;
  handleFlowControl: boolean;
  useConptyDll: boolean;
}

export interface AgentViewPtyDisposable {
  dispose(): void;
}

// 【補足】node-pty の IPty に相当する最小限のインターフェース。
// node-pty の型に直接依存せず自前で定義しているのは、node-pty がオプションの
// ネイティブ依存で存在しない環境があり、テストでは偽物を注入するため。
// `pause?()` の `?` は「このメソッドは無いかもしれない」というオプショナルメソッド。
export interface AgentViewPtyProcess {
  readonly pid: number;
  write(data: string): void;
  onData(callback: (data: string) => void): AgentViewPtyDisposable | void;
  onExit(
    callback: (event: { exitCode: number; signal?: number }) => void,
  ): AgentViewPtyDisposable | void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  pause?(): void;
  resume?(): void;
}

export interface AgentViewPtyModule {
  spawn(
    file: string,
    args: readonly string[] | string,
    options: AgentViewPtySpawnOptions,
  ): AgentViewPtyProcess;
}

// 【補足】ロードした PTY モジュールとその実装名。'injected' はテストで注入したもの。
export interface AgentViewPtyImplementation {
  module: AgentViewPtyModule;
  name: 'lydell-node-pty' | 'node-pty' | 'injected';
}

export type AgentViewPtyAvailability =
  | { available: true; implementationName: AgentViewPtyImplementation['name'] }
  | { available: false; reason: 'missing' };

export type AgentViewLaunchValidationResult =
  | { ok: true; launch: AgentViewLaunchFile }
  | { ok: false; errors: string[] };

// 【補足】launchAgentViewPtyHost のオプション。
// - fakeCommand: launch.argv の代わりに実行するコマンド（テスト用）
// - pty: 使う PTY 実装を直接指定（null なら「利用不可」を表す）。undefined なら loadPty で探す
export interface AgentViewPtyHostOptions {
  fakeCommand?: readonly string[];
  maxOutputBytes?: number;
  pty?: AgentViewPtyImplementation | null;
  loadPty?: () => Promise<AgentViewPtyImplementation | null>;
}

// 【補足】ホスト終了の種類: 自然終了（終了コード付き）/ kill 確認済み / シャットダウン確認済み /
// 到達不能（dispose された、または接続が失われた）。
export type AgentViewPtyHostExit =
  | { kind: 'exited'; exitCode: number; signal?: number }
  | { kind: 'confirmed-kill' }
  | { kind: 'confirmed-shutdown' }
  | { kind: 'unreachable' };

// 【補足】起動済み PTY ホストを操作するハンドル。supervisor はこれを通じて
// 入力書き込み・出力購読・リサイズ・停止を行う。exited は終了時に解決される Promise
// （Java の CompletableFuture に近い）。同じ形をプロセス内（本ファイル）と
// 別プロセス経由（pty-host-process.ts のソケット接続版）の両方で実装している。
export interface AgentViewPtyHostHandle {
  hostId?: string;
  pid: number;
  workerPid: number;
  command: readonly string[];
  endpoint?: string;
  authToken?: string;
  output: BoundedOutputRing;
  exited: Promise<AgentViewPtyHostExit>;
  getOutput?(): Promise<string>;
  write(data: Buffer): void;
  resetInput?(): void;
  onData(callback: (data: string) => void): AgentViewPtyDisposable | void;
  resize(size: { columns: number; rows: number }): void;
  kill(signal?: string): void;
  pause?(): void;
  resume?(): void;
  shutdown?(): void | Promise<void>;
  dispose(): void;
}

export class AgentViewPtyUnavailableError extends Error {
  constructor() {
    super('Agent View PTY is unavailable in this runtime.');
    this.name = 'AgentViewPtyUnavailableError';
  }
}

export class AgentViewLaunchConfigError extends Error {
  constructor(readonly errors: readonly string[]) {
    super(`Invalid Agent View launch config: ${errors.join('; ')}`);
    this.name = 'AgentViewLaunchConfigError';
  }
}

// 【補足】上限バイト数付きの出力バッファ（古いデータから捨てるリングバッファ的な構造）。
// - チャンクを配列で保持し、小さいチャンクは MAX_CHUNK_BYTES(8KiB) まで結合して配列の肥大化を防ぐ
// - 上限を超えたら先頭（古い側）から削る
// - 削った境界が UTF-8 の多バイト文字の途中にならないよう、先頭の継続バイトを取り除く
//   （文字化けした断片が画面に出るのを防ぐ）
// totalBytes は累計、retainedBytes は保持中、droppedBytes は捨てた量。
export class BoundedOutputRing {
  private static readonly MAX_CHUNK_BYTES = 8192;

  private chunks: Buffer[] = [];
  private retainedBytesValue = 0;
  private totalBytesValue = 0;

  constructor(readonly maxBytes: number = DEFAULT_AGENT_VIEW_PTY_OUTPUT_BYTES) {
    if (!Number.isInteger(maxBytes) || maxBytes < 1) {
      throw new RangeError('maxBytes must be a positive integer');
    }
  }

  get retainedBytes(): number {
    return this.retainedBytesValue;
  }

  get totalBytes(): number {
    return this.totalBytesValue;
  }

  get droppedBytes(): number {
    return this.totalBytesValue - this.retainedBytesValue;
  }

  append(data: string | Buffer): void {
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    this.totalBytesValue += chunk.byteLength;

    // 【補足】1 チャンクだけで上限以上なら、既存データを全部捨てて末尾 maxBytes だけ残す。
    if (chunk.byteLength >= this.maxBytes) {
      // Copy instead of retaining a subarray view: a view would pin the
      // entire backing ArrayBuffer of the (potentially huge) source chunk.
      //
      // 日本語
      // subarray のビューは元チャンクの ArrayBuffer 全体をメモリに留めるため、
      // 元のバッファーが大きい場合に備えて必要な範囲だけをコピーする。
      const retained = trimUtf8Start(
        Buffer.from(chunk.subarray(chunk.byteLength - this.maxBytes)),
      );
      this.chunks = [retained];
      this.retainedBytesValue = retained.byteLength;
      return;
    }

    this.appendChunk(chunk);
    this.retainedBytesValue += chunk.byteLength;
    this.trim();
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks, this.retainedBytesValue);
  }

  toString(encoding: BufferEncoding = 'utf8'): string {
    return this.toBuffer().toString(encoding);
  }

  private trim(): void {
    let trimmed = false;
    while (this.retainedBytesValue > this.maxBytes) {
      trimmed = true;
      const excess = this.retainedBytesValue - this.maxBytes;
      const first = this.chunks[0];
      if (!first) {
        this.retainedBytesValue = 0;
        return;
      }
      if (first.byteLength <= excess) {
        this.chunks.shift();
        this.retainedBytesValue -= first.byteLength;
      } else {
        const retained = trimUtf8Start(first.subarray(excess));
        if (retained.byteLength === 0) {
          this.chunks.shift();
        } else {
          this.chunks[0] = retained;
        }
        this.retainedBytesValue -= first.byteLength - retained.byteLength;
      }
    }
    // Only a size trim can leave continuation bytes at the window start;
    // without one, dropping them would discard data with room still free.
    //
    // 日本語
    // ウィンドウの先頭に UTF-8 の継続バイトが残るのは、サイズ制限で先頭を切り詰めた場合だけ。
    // 切り詰めていない場合に削除すると、空きがあるのにデータを失う。
    if (trimmed) this.trimLeadingUtf8ContinuationBytes();
  }

  private appendChunk(chunk: Buffer): void {
    const previous = this.chunks[this.chunks.length - 1];
    if (
      previous &&
      previous.byteLength + chunk.byteLength <=
        BoundedOutputRing.MAX_CHUNK_BYTES
    ) {
      this.chunks[this.chunks.length - 1] = Buffer.concat([previous, chunk]);
      return;
    }
    this.chunks.push(chunk);
  }

  private trimLeadingUtf8ContinuationBytes(): void {
    while (this.chunks.length > 0) {
      const first = this.chunks[0]!;
      const retained = trimUtf8Start(first);
      if (retained.byteLength === first.byteLength) {
        return;
      }
      if (retained.byteLength === 0) {
        this.chunks.shift();
      } else {
        this.chunks[0] = retained;
      }
      this.retainedBytesValue -= first.byteLength - retained.byteLength;
      if (retained.byteLength > 0) return;
    }
  }
}

// 【補足】UTF-8 では多バイト文字の 2 バイト目以降が 0x80〜0xBF（継続バイト）になる。
// 先頭にある継続バイトを読み飛ばし、文字の途中から始まらないようにする。
function trimUtf8Start(buffer: Buffer): Buffer {
  let offset = 0;
  while (
    offset < buffer.byteLength &&
    isUtf8ContinuationByte(buffer[offset]!)
  ) {
    offset++;
  }
  return offset === 0 ? buffer : buffer.subarray(offset);
}

function isUtf8ContinuationByte(value: number): boolean {
  return value >= 0x80 && value <= 0xbf;
}

export async function checkAgentViewPtyAvailability(
  loadPty: () => Promise<AgentViewPtyImplementation | null> = loadAgentViewPty,
): Promise<AgentViewPtyAvailability> {
  const pty = await loadPty();
  if (!pty) {
    return { available: false, reason: 'missing' };
  }
  return { available: true, implementationName: pty.name };
}

// 【補足】PTY 実装を動的 import で探す。Bun ランタイムでは node-pty が動かないため null。
// @lydell/node-pty（ビルド済みバイナリ同梱のフォーク）を優先し、無ければ本家 node-pty を試す。
// @lydell/node-pty は optionalDependencies（ネイティブバイナリのため導入失敗があり得る）、
// node-pty は package.json に宣言されておらず環境にあれば使う。どちらも存在しない可能性が
// あるので、失敗時は例外ではなく null を返す。
export async function loadAgentViewPty(): Promise<AgentViewPtyImplementation | null> {
  if ('bun' in process.versions) {
    return null;
  }

  const lydell = await importPty('@lydell/node-pty', 'lydell-node-pty');
  if (lydell) {
    return lydell;
  }
  return importPty('node-pty', 'node-pty');
}

// 【補足】起動設定（JSON ファイルから読んだ unknown 値）を手書きで検証する。
// エラーを 1 つ目で止めず全項目分 errors に集めて返す。検証が通れば
// AgentViewLaunchFile 型として扱う（`as unknown as` は型を強制変換する二段キャスト）。
export function validateAgentViewLaunchConfig(
  value: unknown,
): AgentViewLaunchValidationResult {
  const errors: string[] = [];

  if (!isRecord(value)) {
    return { ok: false, errors: ['launch config must be an object'] };
  }

  requireLiteral(value, 'schemaVersion', 1, errors);
  requireNonEmptyString(value, 'sessionId', errors);
  requireStringArray(value, 'argv', errors, { nonEmpty: true });
  requireStringRecord(value, 'env', errors);
  requireNonEmptyString(value, 'entrypoint', errors);
  requireNonEmptyString(value, 'projectCwd', errors);
  requireNonEmptyString(value, 'activeCwd', errors);
  requireStringArray(value, 'includeDirectories', errors);
  validateOptionalString(value, 'model', errors);
  validateOptionalString(value, 'approvalMode', errors);
  validateOptionalString(value, 'sandbox', errors);
  validateOptionalString(value, 'initialPrompt', errors);
  validateOptionalString(value, 'settingsDigest', errors);
  validateOptionalString(value, 'mcpDigest', errors);
  validateTerminal(value['terminal'], errors);

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, launch: value as unknown as AgentViewLaunchFile };
}

// 【補足】PTY 上でワーカーを起動し、操作ハンドルを返す。手順:
//   1. 起動設定を検証（不正なら AgentViewLaunchConfigError）
//   2. PTY 実装を取得（無ければ AgentViewPtyUnavailableError）
//   3. 環境変数を組み立て（親の環境 + launch.env、内部専用キーを除去）
//   4. pty.spawn で起動し、出力をリングバッファへ、終了を exited Promise へ流す
// 呼び出し元: pty-host-process.ts の runAgentViewPtyHostProcess()。
export async function launchAgentViewPtyHost(
  rawLaunch: unknown,
  options: AgentViewPtyHostOptions = {},
): Promise<AgentViewPtyHostHandle> {
  const validation = validateAgentViewLaunchConfig(rawLaunch);
  if (!validation.ok) {
    throw new AgentViewLaunchConfigError(validation.errors);
  }

  const pty =
    options.pty === undefined
      ? await (options.loadPty ?? loadAgentViewPty)()
      : options.pty;
  if (!pty) {
    throw new AgentViewPtyUnavailableError();
  }

  const launch = validation.launch;
  const command = options.fakeCommand ?? launch.argv;
  validateCommand(command);

  const output = new BoundedOutputRing(
    options.maxOutputBytes ?? DEFAULT_AGENT_VIEW_PTY_OUTPUT_BYTES,
  );
  // Strip the outer session's sideband identity from the inherited env so a
  // nested host cannot leak its token/endpoint into the inner worker; the
  // launch env intentionally carries the inner worker's own sideband keys.
  //
  // 日本語
  // 継承した環境変数から外側のセッションのサイドバンド識別情報を削除する。
  // これで入れ子のホストから内側のワーカーに外側のトークンやエンドポイントが漏れない。
  // 起動用の環境変数には、内側のワーカー自身のサイドバンド設定を意図的に渡す。
  const inheritedEnv = stringProcessEnv(process.env);
  for (const key of AGENT_VIEW_WORKER_ENV_KEYS) {
    delete inheritedEnv[key];
  }
  const term = launch.env['TERM'] || 'xterm-256color';
  const workerEnv: Record<string, string> = {
    ...inheritedEnv,
    ...launch.env,
    TERM: term,
  };
  for (const key of INTERNAL_ONLY_WORKER_ENV_KEYS) {
    delete workerEnv[key];
  }
  const ptyProcess = pty.module.spawn(command[0], command.slice(1), {
    cwd: launch.activeCwd,
    name: term,
    cols: launch.terminal.columns,
    rows: launch.terminal.rows,
    env: workerEnv,
    handleFlowControl: false,
    // Windows: the inbox ConPTY backend orphans a `conhost.exe --headless`
    // per natural worker exit (microsoft/node-pty#965); the bundled backend
    // releases its host reference right after spawn. Mirrors #11497 / #11352.
    //
    // 日本語
    // Windows 標準の ConPTY バックエンドでは、ワーカーが自然終了するたびに
    // `conhost.exe --headless` が残る（microsoft/node-pty#965）。
    // 同梱バックエンドは起動直後にホストへの参照を解放する。#11497 / #11352 と同じ対応。
    useConptyDll: process.platform === 'win32',
  });
  // 【補足】入力はバイト列（Buffer）で届くが、node-pty の write は文字列を受け取る。
  // StringDecoder は多バイト文字が Buffer の境界で分割されていても、
  // 次の write まで途中のバイトを保持して正しく文字列に復元する。
  let inputDecoder = new StringDecoder('utf8');

  const disposables: AgentViewPtyDisposable[] = [];
  let settled = false;
  // 【補足】exited Promise の resolve 関数を外に取り出し、自然終了（onExit）と
  // dispose() のどちらが先に起きても 1 回だけ解決されるよう settled フラグで守る。
  let resolveExit: (exit: AgentViewPtyHostExit) => void = () => {};
  const resolveExitOnce = (exit: AgentViewPtyHostExit) => {
    if (settled) return;
    settled = true;
    resolveExit(exit);
  };
  const dataDisposable = ptyProcess.onData((data) => {
    output.append(data);
  });
  if (dataDisposable) {
    disposables.push(dataDisposable);
  }

  const exited = new Promise<AgentViewPtyHostExit>((resolve) => {
    resolveExit = resolve;
    const exitDisposable = ptyProcess.onExit((event) => {
      resolveExitOnce({ kind: 'exited', ...event });
    });
    if (exitDisposable) {
      disposables.push(exitDisposable);
    }
  });

  // 【補足】pid はホスト（このプロセス）の PID、workerPid は PTY 内のワーカーの PID。
  return {
    pid: process.pid,
    workerPid: ptyProcess.pid,
    command: [...command],
    output,
    exited,
    write(data: Buffer): void {
      ptyProcess.write(inputDecoder.write(data));
    },
    onData(callback: (data: string) => void): AgentViewPtyDisposable | void {
      return ptyProcess.onData(callback);
    },
    resize(size: { columns: number; rows: number }): void {
      ptyProcess.resize(size.columns, size.rows);
    },
    kill(signal?: string): void {
      // WindowsTerminal.kill throws for any signal string; the argument-less
      // kill terminates the conpty process tree instead.
      //
      // 日本語
      // WindowsTerminal.kill はシグナルを文字列で指定すると常に例外を投げる。
      // 引数なしで kill を呼ぶと ConPTY のプロセスツリーが終了する。
      ptyProcess.kill(process.platform === 'win32' ? undefined : signal);
    },
    pause(): void {
      ptyProcess.pause?.();
    },
    resume(): void {
      ptyProcess.resume?.();
    },
    shutdown(): void {
      ptyProcess.kill(process.platform === 'win32' ? undefined : 'SIGTERM');
    },
    // 【補足】新しいクライアントがアタッチした時（pty-host-process.ts の 'attachStream' 処理）に
    // 呼ばれ、前のクライアントが送りかけた多バイト文字の途中バイトが残らないようデコーダーを作り直す。
    resetInput(): void {
      inputDecoder = new StringDecoder('utf8');
    },
    dispose(): void {
      // Match shutdown(): node-pty's signal-less kill falls back to SIGHUP on
      // POSIX, which nohup-style workers ignore.
      //
      // 日本語
      // shutdown() と同じ扱いにする。POSIX では node-pty の kill にシグナルを指定しないと
      // SIGHUP が送られ、nohup で動くワーカーには無視される。
      ptyProcess.kill(process.platform === 'win32' ? undefined : 'SIGTERM');
      resolveExitOnce({ kind: 'unreachable' });
      for (const disposable of disposables.splice(0)) {
        disposable.dispose();
      }
    },
  };
}

async function importPty(
  specifier: '@lydell/node-pty' | 'node-pty',
  name: AgentViewPtyImplementation['name'],
): Promise<AgentViewPtyImplementation | null> {
  try {
    const module = await import(specifier);
    const ptyModule = asPtyModule(module);
    return ptyModule ? { module: ptyModule, name } : null;
  } catch {
    return null;
  }
}

function asPtyModule(module: unknown): AgentViewPtyModule | undefined {
  if (!isRecord(module) || typeof module['spawn'] !== 'function') {
    return undefined;
  }

  return module as unknown as AgentViewPtyModule;
}

function validateCommand(command: readonly string[]): void {
  if (command.length === 0 || command.some((part) => part.length === 0)) {
    throw new AgentViewLaunchConfigError([
      'command must contain at least one non-empty string',
    ]);
  }
}

// 【補足】process.env の値は string | undefined なので、文字列の値だけを残す。
// `(entry): entry is [string, string]` は型ガード関数で、filter 後の配列型を絞り込む。
function stringProcessEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

// 【補足】配列・null を除いた「普通のオブジェクト」かを判定する型ガード。
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireLiteral(
  record: Record<string, unknown>,
  key: string,
  expected: unknown,
  errors: string[],
): void {
  if (record[key] !== expected) {
    errors.push(`${key} must be ${String(expected)}`);
  }
}

function requireNonEmptyString(
  record: Record<string, unknown>,
  key: string,
  errors: string[],
): void {
  if (typeof record[key] !== 'string' || record[key].length === 0) {
    errors.push(`${key} must be a non-empty string`);
  }
}

function validateOptionalString(
  record: Record<string, unknown>,
  key: string,
  errors: string[],
): void {
  if (record[key] !== undefined && typeof record[key] !== 'string') {
    errors.push(`${key} must be a string when present`);
  }
}

function requireStringArray(
  record: Record<string, unknown>,
  key: string,
  errors: string[],
  options: { nonEmpty?: boolean } = {},
): void {
  const value = record[key];
  if (!Array.isArray(value)) {
    errors.push(`${key} must be an array of strings`);
    return;
  }
  if (options.nonEmpty && value.length === 0) {
    errors.push(`${key} must not be empty`);
  }
  if (value.some((item) => typeof item !== 'string')) {
    errors.push(`${key} must contain only strings`);
  }
}

function requireStringRecord(
  record: Record<string, unknown>,
  key: string,
  errors: string[],
): void {
  const value = record[key];
  if (!isRecord(value)) {
    errors.push(`${key} must be an object with string values`);
    return;
  }
  if (Object.values(value).some((item) => typeof item !== 'string')) {
    errors.push(`${key} must contain only string values`);
  }
}

function validateTerminal(value: unknown, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push('terminal must be an object');
    return;
  }
  if (!isPositiveInteger(value['columns'])) {
    errors.push('terminal.columns must be a positive integer');
  }
  if (!isPositiveInteger(value['rows'])) {
    errors.push('terminal.rows must be a positive integer');
  }
}

function isPositiveInteger(value: unknown): boolean {
  return Number.isInteger(value) && Number(value) > 0;
}
