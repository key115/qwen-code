/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（`qwen serve`）や IDE 連携が使う ACP チャネルの本番実装。
// `node <cliEntry> --acp` の子プロセスを起動し、その stdin/stdout を NDJSON（改行区切り JSON）
// ストリームとして AcpChannel（./channel.ts で定義）に包んで返す ChannelFactory を作る。
// 主な責務:
// - 子プロセスの環境変数からデーモン専用の秘密（トークン類）を除去する（scrubChildEnv）
// - 子プロセスのヒープ上限・同時起動数の制御（child-heap-policy.ts / process-registry.ts と連携）
// - 子の stderr を行単位でデーモンの stderr とログへ転送（createStderrForwarder）
// - pipeLimits 指定時、送受信キューのメモリ予算（PreparedResponseBudget 等）と受信メッセージの
//   スキーマ検証で、暴走した子プロセスからデーモンを守る
// 主な呼び出し元: packages/cli/src/serve/run-qwen-serve.ts（runtime.createSpawnChannelFactory(...)）、
// packages/cli/src/serve/managed-engine-channel-factory.ts、packages/cli/src/serve/index.ts。

import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { getHeapStatistics } from 'node:v8';
import { CLIENT_METHODS, type AnyMessage } from '@agentclientprotocol/sdk';
// The SDK does not export its runtime validators from the package root.
// SDK はランタイム検証器（zod スキーマ）をパッケージのルートから export していないため、
// 内部パス（dist/schema/zod.gen.js）から直接 import している。
/* eslint-disable import/no-internal-modules */
import {
  zCreateTerminalRequest,
  zKillTerminalCommandRequest,
  zReadTextFileRequest,
  zReleaseTerminalRequest,
  zRequestPermissionRequest,
  zSessionNotification,
  zTerminalOutputRequest,
  zWaitForTerminalExitRequest,
  zWriteTextFileRequest,
} from '@agentclientprotocol/sdk/dist/schema/zod.gen.js';
/* eslint-enable import/no-internal-modules */
import type { ChannelFactory } from './channel.js';
import { markChannelFactoryForwardsChildEnv } from './child-env-forwarding.js';
import { redactLogCredentials } from './logRedaction.js';
import {
  DAEMON_ACP_NDJSON_LIMITS,
  NdJsonQueueLimitError,
  ndJsonStream,
  type NdJsonMessageObservation,
  type NdJsonStreamHooks,
  type NdJsonStreamLimits,
  validateNdJsonStreamLimits,
} from './ndJsonStream.js';
import { MissingCliEntryError } from './status.js';
import { AcpChildCapacityExceededError } from './bridgeErrors.js';
import { EXTERNAL_TOOL_GUARD_TOKEN_ENV } from './externalToolGuard.js';
import { ProcessRegistry } from './process-registry.js';
import type { ChildHeapPolicy } from './child-heap-policy.js';
import { applyChildHeapLimit } from './child-heap-args.js';
import { estimateJsonStringBytes } from './json-string-bytes.js';
import { detectAvailableMemoryMb } from './daemon-memory-budget.js';

// 【補足】getAcpMemoryArgs() の結果キャッシュ（プロセス内で 1 回だけ計算する）。
let cachedMemoryArgs: string[] | undefined;
export { DAEMON_ACP_NDJSON_LIMITS };

// 【補足】子プロセス（エージェント）→ デーモン方向のリクエスト/通知のうち、デーモンがクライアント側として
// 受け取るメソッドごとの params 検証器（zod スキーマ）。ファイル読み書き・権限要求・セッション更新・
// ターミナル操作が対象。safeParse は例外を投げずに { success } を返す zod の検証 API。
const daemonClientParamValidators = new Map<
  string,
  { safeParse(value: unknown): { success: boolean } }
>([
  [CLIENT_METHODS.fs_read_text_file, zReadTextFileRequest],
  [CLIENT_METHODS.fs_write_text_file, zWriteTextFileRequest],
  [CLIENT_METHODS.session_request_permission, zRequestPermissionRequest],
  [CLIENT_METHODS.session_update, zSessionNotification],
  [CLIENT_METHODS.terminal_create, zCreateTerminalRequest],
  [CLIENT_METHODS.terminal_kill, zKillTerminalCommandRequest],
  [CLIENT_METHODS.terminal_output, zTerminalOutputRequest],
  [CLIENT_METHODS.terminal_release, zReleaseTerminalRequest],
  [CLIENT_METHODS.terminal_wait_for_exit, zWaitForTerminalExitRequest],
]);

// 【補足】受信メッセージの検証関数（ndJsonStream に渡され、pipeLimits 指定時のみ有効）。
// レスポンス（method を持たない）と未知メソッドは通し、既知メソッドだけ params をスキーマ検証する。
function validateDaemonInboundMessage(message: AnyMessage): boolean {
  if (!('method' in message)) return true;
  const validator = daemonClientParamValidators.get(message.method);
  return !validator || validator.safeParse(message.params).success;
}

// 【補足】「デーモンが子プロセスへ返す準備済みレスポンス」が送信完了までに占めるメモリの予算管理。
// channel-connection.ts が応答送信前に transportGuard.reservePreparedResponse(value) で予約し、
// ndJsonStream が実際に送信した時点（onMessageObserved の direction === 'sent'）で releaseMessage が解放する。
// - 1 件あたりの見積もり = 封筒分（最大 2 KiB）+ JSON シリアライズ後のおおよそのバイト数
// - 件数（maxQueuedMessages）かバイト数（maxQueuedBytes）を超えると NdJsonQueueLimitError
// - 予約と解放を同じ値で突き合わせるため、オブジェクトは WeakMap（GC を妨げない）、
//   プリミティブは Map をキーにし、同じ値が複数回予約された場合に備えて配列（FIFO）で持つ。
class PreparedResponseBudget {
  private objectCharges = new WeakMap<object, number[]>();
  private readonly primitiveCharges = new Map<unknown, number[]>();
  private retainedCount = 0;
  private retainedBytes = 0;
  private closed = false;

  constructor(private readonly limits: NdJsonStreamLimits) {}

  reserve(value: unknown): void {
    if (this.closed) return;
    const availableBytes = Math.max(
      0,
      this.limits.maxQueuedBytes - this.retainedBytes,
    );
    const envelopeBytes = Math.min(2_048, this.limits.maxQueuedBytes);
    const charge =
      envelopeBytes +
      estimatePreparedResponseBytes(
        value,
        Math.max(0, availableBytes - envelopeBytes),
      );
    if (
      this.retainedCount >= this.limits.maxQueuedMessages ||
      charge > availableBytes
    ) {
      throw new NdJsonQueueLimitError(
        'prepared_response',
        this.limits.maxQueuedMessages,
        this.limits.maxQueuedBytes,
        charge,
        availableBytes,
      );
    }
    const charges = this.getCharges(value, true);
    charges.push(charge);
    this.retainedCount++;
    this.retainedBytes += charge;
  }

  // 【補足】送信済みメッセージがレスポンス（id あり・method なし）なら、その result / error の値で
  // 予約を引き当てて解放する。リクエストや通知は対象外。
  releaseMessage(message: unknown): void {
    if (
      !isPlainRecord(message) ||
      Object.hasOwn(message, 'method') ||
      !Object.hasOwn(message, 'id')
    ) {
      return;
    }
    const value = Object.hasOwn(message, 'result')
      ? message['result']
      : message['error'];
    const charges = this.getCharges(value, false);
    if (!charges) return;
    const charge = charges.shift();
    if (charge === undefined) return;
    if (charges.length === 0 && !isObjectValue(value)) {
      this.primitiveCharges.delete(value);
    }
    this.retainedCount--;
    this.retainedBytes -= charge;
  }

  close(): void {
    this.closed = true;
    this.objectCharges = new WeakMap<object, number[]>();
    this.primitiveCharges.clear();
    this.retainedCount = 0;
    this.retainedBytes = 0;
  }

  // 【補足】TypeScript の関数オーバーロード宣言。create が true なら必ず配列、false なら
  // undefined もあり得る、と引数のリテラル型で戻り値型を変える（実装本体は最後の 1 つだけ）。
  private getCharges(value: unknown, create: true): number[];
  private getCharges(value: unknown, create: false): number[] | undefined;
  private getCharges(value: unknown, create: boolean): number[] | undefined {
    const charges = isObjectValue(value)
      ? this.objectCharges.get(value)
      : this.primitiveCharges.get(value);
    if (charges || !create) return charges;
    const created: number[] = [];
    if (isObjectValue(value)) {
      this.objectCharges.set(value, created);
    } else {
      this.primitiveCharges.set(value, created);
    }
    return created;
  }
}

// 【補足】デーモン → 子プロセス方向の送信操作（リクエスト等）が完了までに占めるメモリ予算。
// reserve() は予約時に「解放関数」を返し、呼び出し側（channel-connection.ts）が完了時に呼ぶ。
// close() で generation を進めるので、close 前に発行された解放関数は後から呼ばれても
// カウンタを壊さない（世代番号で古い予約を無効化するパターン）。解放関数は 2 回呼んでも 1 回分のみ。
class OutboundOperationBudget {
  private retainedCount = 0;
  private retainedBytes = 0;
  private generation = 0;
  private closed = false;

  constructor(private readonly limits: NdJsonStreamLimits) {}

  reserve(value: unknown): () => void {
    if (this.closed) return () => {};
    const availableBytes = Math.max(
      0,
      this.limits.maxQueuedBytes - this.retainedBytes,
    );
    const envelopeBytes = Math.min(2_048, this.limits.maxQueuedBytes);
    const charge =
      envelopeBytes +
      estimatePreparedResponseBytes(
        value,
        Math.max(0, availableBytes - envelopeBytes),
      );
    if (
      this.retainedCount >= this.limits.maxQueuedMessages ||
      charge > availableBytes
    ) {
      throw new NdJsonQueueLimitError(
        'outbound_operation',
        this.limits.maxQueuedMessages,
        this.limits.maxQueuedBytes,
        charge,
        availableBytes,
      );
    }
    this.retainedCount++;
    this.retainedBytes += charge;
    const generation = this.generation;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (this.closed || this.generation !== generation) return;
      this.retainedCount--;
      this.retainedBytes -= charge;
    };
  }

  close(): void {
    this.closed = true;
    this.generation++;
    this.retainedCount = 0;
    this.retainedBytes = 0;
  }
}

// 【補足】JSON サイズ見積もりを再帰ではなく明示的なスタックで行うためのフレーム型（判別共用体:
// kind プロパティで種類を区別する。Java の sealed interface + 実装クラス群に近い）。
// 深くネストした悪意ある値でもコールスタック溢れを起こさないための設計。
type PreparedResponseEstimationFrame =
  | { kind: 'value'; value: unknown }
  | { kind: 'array'; value: unknown[]; index: number }
  | {
      kind: 'record';
      value: Record<string, unknown>;
      keys: Generator<string, void, unknown>;
      first: boolean;
    };

// 【補足】ジェネレーター関数（function*）。オブジェクト自身の列挙可能キーを 1 つずつ yield する。
// キー配列を一度に作らず遅延列挙するので、巨大オブジェクトでも途中で打ち切れる。
function* enumerableOwnKeys(
  value: Record<string, unknown>,
): Generator<string, void, unknown> {
  for (const key in value) {
    if (Object.hasOwn(value, key)) yield key;
  }
}

// 【補足】value を JSON.stringify した場合のおおよそのバイト数を、実際に文字列化せずに見積もる。
// limitBytes を超えた時点で打ち切り、limitBytes + 1 を返す（＝「予算超過」の合図）。
// 安全側に倒すため、次の場合も即座に超過扱いにする:
// - getter/setter を持つプロパティ（評価すると副作用や巨大値の可能性）
// - 循環参照（seen で検出）や toJSON を持つ値（シリアライズ結果が予測できない）
// - 素のオブジェクト・配列以外（Map, Date, クラスインスタンス等）
// 数値は最大桁を見込んで 24 バイト、null/undefined は 4、boolean は 5 とする固定見積もり。
function estimatePreparedResponseBytes(value: unknown, limitBytes: number) {
  let bytes = 0;
  const stack: PreparedResponseEstimationFrame[] = [{ kind: 'value', value }];
  const seen = new WeakSet<object>();
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === 'array') {
      if (frame.index >= frame.value.length) continue;
      if (frame.index > 0) bytes++;
      if (bytes > limitBytes) return limitBytes + 1;
      const descriptor = Object.getOwnPropertyDescriptor(
        frame.value,
        String(frame.index),
      );
      if (descriptor?.get || descriptor?.set) return limitBytes + 1;
      stack.push({ ...frame, index: frame.index + 1 });
      stack.push({ kind: 'value', value: descriptor?.value });
      continue;
    }
    if (frame.kind === 'record') {
      const next = frame.keys.next();
      if (next.done) continue;
      const descriptor = Object.getOwnPropertyDescriptor(
        frame.value,
        next.value,
      );
      if (!descriptor || descriptor.get || descriptor.set) {
        return limitBytes + 1;
      }
      bytes +=
        (frame.first ? 0 : 1) +
        estimateJsonStringBytes(next.value, Math.max(0, limitBytes - bytes)) +
        1;
      if (bytes > limitBytes) return limitBytes + 1;
      stack.push({ ...frame, first: false });
      stack.push({ kind: 'value', value: descriptor.value });
      continue;
    }
    const current = frame.value;
    if (current === null) {
      bytes += 4;
    } else if (current === undefined) {
      bytes += 4;
    } else if (typeof current === 'string') {
      bytes += estimateJsonStringBytes(
        current,
        Math.max(0, limitBytes - bytes),
      );
    } else if (typeof current === 'number') {
      bytes += 24;
    } else if (typeof current === 'boolean') {
      bytes += 5;
    } else if (Array.isArray(current)) {
      if (seen.has(current) || Object.hasOwn(current, 'toJSON')) {
        return limitBytes + 1;
      }
      seen.add(current);
      bytes += 2;
      stack.push({ kind: 'array', value: current, index: 0 });
    } else if (isPlainRecord(current)) {
      if (seen.has(current) || Object.hasOwn(current, 'toJSON')) {
        return limitBytes + 1;
      }
      seen.add(current);
      bytes += 2;
      stack.push({
        kind: 'record',
        value: current,
        keys: enumerableOwnKeys(current),
        first: true,
      });
    } else {
      return limitBytes + 1;
    }
    if (bytes > limitBytes) return limitBytes + 1;
  }
  return Math.max(1, bytes);
}

function isObjectValue(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

// 【補足】プロトタイプが Object.prototype か null の「素のオブジェクト」（JSON 由来のような値）かを判定する型ガード。
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isObjectValue(value) || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// 【補足】ヒープ上限ポリシーが「enforce」でないときに子プロセスへ渡す Node の追加引数。
// 利用可能メモリの半分（最大 16 GiB）が現在の V8 ヒープ上限より大きければ --max-old-space-size で
// 引き上げ、さらに --expose-gc（明示的 GC を可能にする）を付ける。結果はキャッシュされる。
export function getAcpMemoryArgs(): string[] {
  if (cachedMemoryArgs) return cachedMemoryArgs;
  const { memoryMb } = detectAvailableMemoryMb();
  const targetMB = Math.min(Math.floor(memoryMb * 0.5), 16_384);
  const currentLimitMB = Math.floor(
    getHeapStatistics().heap_size_limit / (1024 * 1024),
  );
  cachedMemoryArgs = [
    ...(targetMB > currentLimitMB ? [`--max-old-space-size=${targetMB}`] : []),
    '--expose-gc',
  ];
  return cachedMemoryArgs;
}

// ──────────────────────────────────────────────────────────────────────
// Stderr forwarder — extracted from the inline handler so it's testable
// in isolation without spawning a real child process.
// ──────────────────────────────────────────────────────────────────────
// stderr 転送器 — インラインのハンドラーから切り出したもので、実際の子プロセスを
// 起動せずに単体でテストできる。

// 【補足】prefix: 各行の先頭に付ける文字列。onDiagnosticLine: 各行をログ等へも流すコールバック。
export interface StderrForwarderOptions {
  prefix: string;
  onDiagnosticLine?: (line: string, level?: 'info' | 'warn' | 'error') => void;
}

/**
 * Creates a stateful forwarder that buffers incoming chunks, splits on
 * newlines, writes each complete line to `process.stderr` with a prefix,
 * and optionally invokes `onDiagnosticLine` for external consumers (e.g.
 * the daemon log file writer).
 *
 * Cap behavior: if the unterminated buffer exceeds 64 KiB the excess is
 * force-flushed with a `[truncated]` marker — same memory-bounding
 * behavior as before the extraction.
 *
 * 日本語
 * 状態を持つ転送器を作る。受け取ったチャンクをバッファし、改行で分割して、完全な各行を
 * プレフィックス付きで `process.stderr` に書き出し、必要なら外部の利用者（例: デーモンの
 * ログファイル書き込み）向けに `onDiagnosticLine` も呼ぶ。
 *
 * 上限の挙動: 改行で終わっていないバッファが 64 KiB を超えたら、超過分を `[truncated]` マーカー付きで
 * 強制的に書き出す — 切り出し前と同じ、メモリ使用量を抑える挙動。
 * 【補足】各行は redactLogCredentials()（./logRedaction.ts）で資格情報らしき文字列を伏せてから出力する。
 * 戻り値の onData / onEnd は子プロセスの stderr の 'data' / 'end' イベントに登録される。
 */
export function createStderrForwarder(opts: StderrForwarderOptions): {
  onData: (chunk: string) => void;
  onEnd: () => void;
} {
  const { prefix, onDiagnosticLine } = opts;
  const STDERR_LINE_CAP_CHARS = 64 * 1024;
  let buf = '';

  const flush = (line: string) => {
    if (line.length > 0) {
      const safe = redactLogCredentials(line);
      process.stderr.write(prefix + safe + '\n');
      if (onDiagnosticLine) onDiagnosticLine(prefix + safe, 'warn');
    }
  };

  return {
    onData(chunk: string) {
      buf += chunk;
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        flush(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
      }
      // Force-flush the unterminated tail if it's grown past the cap
      // — keeps memory bounded against a `\n`-less stderr storm.
      // 改行で終わっていない末尾が上限を超えて伸びたら強制的に書き出す
      // — 改行を含まない stderr の大量出力に対してもメモリを有限に保つ。
      while (buf.length > STDERR_LINE_CAP_CHARS) {
        const truncated =
          redactLogCredentials(buf.slice(0, STDERR_LINE_CAP_CHARS)) +
          ' [truncated]';
        process.stderr.write(prefix + truncated + '\n');
        if (onDiagnosticLine) onDiagnosticLine(prefix + truncated, 'warn');
        buf = buf.slice(STDERR_LINE_CAP_CHARS);
      }
    },
    onEnd() {
      if (buf.length > 0) flush(buf);
    },
  };
}

// ──────────────────────────────────────────────────────────────────────
// SpawnChannelFactory — configurable factory-of-factories
// ──────────────────────────────────────────────────────────────────────
// SpawnChannelFactory — 設定可能な「ファクトリーを作るファクトリー」

// 【補足】createSpawnChannelFactory のオプション:
// - onDiagnosticLine: 子の stderr 行や警告をログへ流すコールバック
// - extraArgs: `--acp` の後ろに付ける追加 CLI 引数
// - pipeHooks / pipeLimits: NDJSON ストリームの観測フックとキュー上限（指定時は流量ガードが有効になる）
// - sourceEnv: 子へ渡す環境変数の元（省略時は process.env）
// - processRegistry: 起動中の子プロセス台帳（同時起動数の集計に使う。デーモンでは共有インスタンス）
// - reclaimIdleChild: 上限到達時に、アイドルな子プロセスを回収して枠を空けるためのコールバック
export interface SpawnChannelFactoryOptions {
  onDiagnosticLine?: (line: string, level?: 'info' | 'warn' | 'error') => void;
  extraArgs?: string[];
  pipeHooks?: NdJsonStreamHooks;
  pipeLimits?: NdJsonStreamLimits;
  sourceEnv?: Readonly<NodeJS.ProcessEnv>;
  processRegistry?: ProcessRegistry;
  /**
   * Daemon child-heap policy. Only meaningful together with a **shared**
   * `processRegistry`: the factory otherwise builds its own, every spawn sees
   * a concurrent count of 1, and each child is handed the whole pool — the
   * current overcommit, now with a policy object attesting to it. All three
   * daemon factories pass the same registry.
   *
   * Omitted by every single-child caller (interactive CLI, IDE companion,
   * direct-embed), which keeps the host-derived ceiling.
   *
   * 日本語
   * デーモンの子プロセス用ヒープポリシー。**共有の** `processRegistry` と組み合わせたときだけ意味を持つ:
   * そうでないとファクトリーは自前のレジストリを作り、どの起動から見ても同時起動数が 1 になり、
   * 各子プロセスにプール全体が割り当てられてしまう — 現状の過剰割り当て（overcommit）に、それを
   * 保証するかのようなポリシーオブジェクトが付くだけになる。デーモンの 3 つのファクトリーはすべて
   * 同じレジストリを渡している。
   *
   * 子プロセスを 1 つしか持たない呼び出し元（対話 CLI、IDE コンパニオン、直接埋め込み）はすべて
   * これを省略し、ホストから導出した上限を使い続ける。
   */
  childHeapPolicy?: ChildHeapPolicy;
  reclaimIdleChild?: (signal?: AbortSignal) => Promise<void>;
}

/**
 * Creates a `ChannelFactory` that spawns `qwen --acp` child processes.
 * Accepts an optional `onDiagnosticLine` callback that receives every
 * child-stderr line (already prefixed) so callers can tee to a log file
 * or structured logger without intercepting process.stderr globally.
 *
 * `defaultSpawnChannelFactory` below is `createSpawnChannelFactory()` —
 * no options, same behavior as before this refactor.
 *
 * 日本語
 * `qwen --acp` 子プロセスを起動する `ChannelFactory` を作る。任意の `onDiagnosticLine` コールバックを
 * 受け付け、子の stderr の各行（プレフィックス付き）を受け取れるので、呼び出し側は process.stderr を
 * グローバルに横取りせずにログファイルや構造化ロガーへ分岐できる。
 *
 * 下の `defaultSpawnChannelFactory` は `createSpawnChannelFactory()`（オプションなし）で、
 * このリファクタリング前と同じ挙動になる。
 * 【補足】返されるファクトリー（async 関数）の処理の流れ:
 * 1. 中断シグナル（AbortSignal）を確認し、CLI エントリ（QWEN_CLI_ENTRY か process.argv[1]）を決める
 * 2. 子用の環境変数を作る（秘密を除去し、QWEN_CODE_NO_RELAUNCH / QWEN_CODE_SERVE を設定）
 * 3. processRegistry に枠を予約し、ヒープポリシーで起動可否を判定（満杯ならアイドル子の回収を試みる）
 * 4. spawn して台帳に attach。中断されたら子を kill する
 * 5. stderr 転送、stdin/stdout を Web Streams に変換して ndJsonStream を構築
 * 6. pipeLimits 指定時は流量ガード（transportGuard）と transportFailed を付けて AcpChannel を返す
 */
export function createSpawnChannelFactory(
  options: SpawnChannelFactoryOptions = {},
): ChannelFactory {
  if (options.pipeLimits) validateNdJsonStreamLimits(options.pipeLimits);
  // 【補足】ポリシーの mode が 'admit'（起動数の制限のみ）か 'enforce'（起動数制限＋ヒープ上限の強制）
  // なら受け入れ制御（admission）が有効。その場合は共有レジストリが必須（無いと集計が成り立たない）。
  // 'enforce' のときは、ファクトリー作成時に一度 applyChildHeapLimit を試し、上限値が不正なら早期に失敗させる。
  const policy = options.childHeapPolicy?.snapshot();
  const admissionEnforced =
    policy?.mode === 'admit' || policy?.mode === 'enforce';
  if (!options.processRegistry && admissionEnforced) {
    throw new TypeError(
      'ACP admission requires an explicit shared process registry.',
    );
  }
  const sourceEnv = options.sourceEnv ?? process.env;
  const enforcedCeiling =
    policy?.mode === 'enforce' ? policy.perChildCeilingMb : undefined;
  if (enforcedCeiling !== undefined) {
    if (
      enforcedCeiling === null ||
      !Number.isInteger(enforcedCeiling) ||
      enforcedCeiling <= 0
    ) {
      throw new TypeError(
        'ACP heap enforcement requires a positive heap ceiling.',
      );
    }
    applyChildHeapLimit(process.execArgv, { ...sourceEnv }, enforcedCeiling);
  }
  const processRegistry = options.processRegistry ?? new ProcessRegistry();
  const factory: ChannelFactory = async (
    workspaceCwd,
    childEnvOverrides,
    signal,
    startup,
  ) => {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error('ACP channel spawn was aborted');
    }
    const cliEntry = sourceEnv['QWEN_CLI_ENTRY'] || process.argv[1];
    if (!cliEntry) {
      throw new MissingCliEntryError();
    }
    const childEnv = scrubChildEnv(
      sourceEnv,
      SCRUBBED_CHILD_ENV_KEYS,
      childEnvOverrides,
    );
    // 【補足】QWEN_CODE_NO_RELAUNCH: 子の CLI が自分自身を（メモリ引数付きで）再起動しないようにする。
    // ヒープ引数はここで既に付けているため。
    childEnv['QWEN_CODE_NO_RELAUNCH'] = 'true';
    // Marks the child as daemon-spawned so its ACP channel fallback reports
    // channel=daemon in usage statistics (see cli/src/config/acp-channel-fallback.ts).
    // 子がデーモンから起動されたことを示す。これにより子の ACP チャネルのフォールバックが
    // 利用統計で channel=daemon と報告する（cli/src/config/acp-channel-fallback.ts を参照）。
    childEnv['QWEN_CODE_SERVE'] = '1';

    // 【補足】デーモン自身が --inspect（デバッガ）付きで起動されていても、子に引き継ぐと
    // ポート競合するため除外する。
    const execArgs = process.execArgv.filter(
      (a) => !/^--inspect(-brk)?($|=)/.test(a),
    );
    const enforcedArgs =
      enforcedCeiling !== undefined
        ? applyChildHeapLimit(execArgs, childEnv, enforcedCeiling)
        : undefined;
    // Reserve BEFORE deciding: the reservation is what makes this spawn
    // visible to any other spawn racing it, so the count below includes this
    // child and two concurrent spawns cannot both be told they are alone.
    // 判定の「前に」予約する: 予約によってこの起動が競合する他の起動から見えるようになるので、
    // 下の件数にはこの子も含まれ、同時に走る 2 つの起動が両方とも「自分だけ」と判断されることはない。
    let reservation = processRegistry.reserve();
    let child;
    // Everything between `reserve()` and `attach()` belongs inside this try.
    // `childHeapPolicy` is a public `createSpawnChannelFactory` option, so an
    // externally supplied `decide()` can throw; outside the try that would
    // reject the spawn while leaving the reservation held forever, inflating
    // `committedProcessCount` for every later spawn.
    // `reserve()` から `attach()` までの処理はすべてこの try の中に置く。`childHeapPolicy` は
    // `createSpawnChannelFactory` の公開オプションなので、外部から渡された `decide()` が例外を
    // 投げ得る。try の外だと起動は reject されるのに予約は永遠に保持され、以後のすべての起動で
    // `committedProcessCount` が水増しされてしまう。
    // 【補足】上限到達（decision.refuse）かつ admission 有効かつ reclaimIdleChild がある場合の流れ:
    // 1. 一旦予約を取り消す（回収対象の数え方を正しくするため）
    // 2. 起動タイムアウト時に容量超過エラーを報告するよう startup.getTimeoutError を一時設定
    // 3. アイドル子の回収を待つ（失敗は警告ログのみ）
    // 4. それでも上限以上なら AcpChildCapacityExceededError、空いていれば再予約して再判定
    try {
      let decision = options.childHeapPolicy?.decide(
        processRegistry.committedProcessCount,
      );
      if (decision?.refuse && admissionEnforced && options.reclaimIdleChild) {
        reservation.cancel();
        if (startup) {
          startup.getTimeoutError = () =>
            new AcpChildCapacityExceededError(
              options.childHeapPolicy!.snapshot().maxConcurrentChildren!,
              processRegistry.committedProcessCount,
            );
        }
        try {
          await options.reclaimIdleChild(signal);
        } catch (error) {
          options.onDiagnosticLine?.(
            `Idle ACP reclamation failed: ${String(error)}`,
            'warn',
          );
        } finally {
          if (startup) delete startup.getTimeoutError;
        }
        if (signal?.aborted) {
          throw signal.reason instanceof Error
            ? signal.reason
            : new Error('ACP channel spawn was aborted');
        }
        const limit =
          options.childHeapPolicy!.snapshot().maxConcurrentChildren!;
        if (processRegistry.committedProcessCount >= limit) {
          throw new AcpChildCapacityExceededError(
            limit,
            processRegistry.committedProcessCount,
          );
        }
        reservation = processRegistry.reserve();
        decision = options.childHeapPolicy!.decide(
          processRegistry.committedProcessCount,
        );
      }
      if (decision?.refuse) {
        const policy = options.childHeapPolicy!.snapshot();
        if (admissionEnforced) {
          throw new AcpChildCapacityExceededError(
            policy.maxConcurrentChildren!,
            processRegistry.committedProcessCount - 1,
          );
        }
      }
      // 【補足】起動コマンドは「現在の Node 実行ファイル + Node 引数 + CLI エントリ + --acp」。
      // detached: true（Windows 以外）で子を独立したプロセスグループにし、プロセスツリーごと kill できるようにする。
      // stdio はすべてパイプ（stdin/stdout が ACP 通信、stderr が診断出力）。
      const nodeArgs = enforcedArgs ?? [...execArgs, ...getAcpMemoryArgs()];
      child = spawn(
        process.execPath,
        [...nodeArgs, cliEntry, '--acp', ...(options.extraArgs ?? [])],
        {
          cwd: workspaceCwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
          env: childEnv,
        },
      );
    } catch (error) {
      reservation.cancel();
      throw error;
    }
    const trackedChild = reservation.attach(child, { ownsProcessTree: true });
    const abortSpawn = () => {
      try {
        trackedChild.killSync();
      } catch {
        // The child may have exited between the abort and the signal.
        // 中断とシグナル送信の間に子が既に終了している可能性がある。
      }
    };
    // 【補足】起動処理中（ハンドシェイク完了前）に AbortSignal が発火したら子を即 kill する。
    // 子が終了したらリスナーを外し、長寿命のシグナルにリスナーが溜まらないようにする。
    signal?.addEventListener('abort', abortSpawn, { once: true });
    void trackedChild.exited.then(
      () => signal?.removeEventListener('abort', abortSpawn),
      () => signal?.removeEventListener('abort', abortSpawn),
    );
    if (signal?.aborted) {
      abortSpawn();
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error('ACP channel spawn was aborted');
    }

    // Forward child stderr to the daemon's stderr line-by-line, with a
    // `[serve pid=… cwd=…]` prefix on each line so operators can
    // correlate stack traces back to the spawning request.
    // 子の stderr をデーモンの stderr へ行単位で転送する。各行に `[serve pid=… cwd=…]` の
    // プレフィックスを付け、運用者がスタックトレースを起動元のリクエストと対応付けられるようにする。
    if (child.stderr) {
      const prefix = `[serve pid=${child.pid} cwd=${workspaceCwd}] `;
      const forwarder = createStderrForwarder({
        prefix,
        onDiagnosticLine: options.onDiagnosticLine,
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', forwarder.onData);
      child.stderr.on('end', forwarder.onEnd);
      child.stderr.on('error', () => {
        // Don't crash the daemon if the pipe breaks; the child is
        // already gone or about to be.
        // パイプが壊れてもデーモンをクラッシュさせない。子は既に終了しているか、まもなく終了する。
      });
    }

    if (!child.stdin || !child.stdout) {
      trackedChild.killSync();
      throw new Error(
        'Spawned ACP child has no stdin/stdout — cannot establish NDJSON channel.',
      );
    }

    // 【補足】Node のストリーム（stream.Writable/Readable）を Web Streams API の
    // WritableStream/ReadableStream に変換する。ACP SDK の ndJsonStream は Web Streams を前提にしているため。
    // 以下、pipeLimits 指定時のみ:
    // - preparedResponses / outboundOperations: 送信側のメモリ予算
    // - transportFailed: 通信路が恒久的に壊れたら 1 回だけ resolve する Promise
    // - failTransport: 予算超過・不正メッセージ等で呼ばれ、予算を閉じ、パイプを破棄し、子を終了させ、
    //   元の onTransportError フックへも通知する（2 回目以降は無視）
    const writable = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
    const readable = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
    const preparedResponses = options.pipeLimits
      ? new PreparedResponseBudget(options.pipeLimits)
      : undefined;
    const outboundOperations = options.pipeLimits
      ? new OutboundOperationBudget(options.pipeLimits)
      : undefined;
    let reportTransportFailure: ((error: unknown) => void) | undefined;
    let transportFailureReported = false;
    const transportFailed = options.pipeLimits
      ? new Promise<unknown>((resolve) => {
          reportTransportFailure = resolve;
        })
      : undefined;
    const failTransport = options.pipeLimits
      ? (error: unknown) => {
          if (transportFailureReported) return;
          transportFailureReported = true;
          reportTransportFailure?.(error);
          reportTransportFailure = undefined;
          preparedResponses?.close();
          outboundOperations?.close();
          child.stdout?.destroy();
          child.stdin?.destroy();
          void trackedChild.terminate().catch(() => {});
          options.pipeHooks?.onTransportError?.(error);
        }
      : undefined;
    const pipeHooks = options.pipeLimits
      ? {
          ...options.pipeHooks,
          onMessageObserved: (observation: NdJsonMessageObservation) => {
            if (observation.direction === 'sent') {
              preparedResponses?.releaseMessage(observation.message);
            }
            options.pipeHooks?.onMessageObserved?.(observation);
          },
          onTransportError: failTransport,
        }
      : options.pipeHooks;
    // 【補足】ndJsonStream の引数: 書き込み先、読み込み元、観測フック、キュー上限、
    // 受信メッセージ検証関数、上限付きモードかどうか（いずれも pipeLimits 指定時のみ有効化）。
    const stream = ndJsonStream(
      writable,
      readable,
      pipeHooks,
      options.pipeLimits,
      options.pipeLimits ? validateDaemonInboundMessage : undefined,
      options.pipeLimits !== undefined,
    );

    // 【補足】`...(cond ? { x } : {})` は条件付きでプロパティを追加するスプレッド構文のイディオム。
    // pipeLimits が無い（IDE 等の単一子用途）場合は transportFailed / transportGuard を持たない AcpChannel になる。
    // transportGuard の reserve 系で予算超過が起きたら、通信路自体を失敗させてから例外を再送出する。
    return {
      stream,
      pid: child.pid,
      ...(transportFailed ? { transportFailed } : {}),
      ...(failTransport && options.pipeLimits
        ? {
            transportGuard: {
              maxActiveHandlers: options.pipeLimits.maxQueuedMessages,
              maxActiveHandlerBytes: options.pipeLimits.maxQueuedBytes,
              reserveOutboundOperation: (value) => {
                try {
                  return outboundOperations?.reserve(value) ?? (() => {});
                } catch (error) {
                  failTransport(error);
                  throw error;
                }
              },
              reservePreparedResponse: (value) => {
                try {
                  preparedResponses?.reserve(value);
                } catch (error) {
                  failTransport(error);
                  throw error;
                }
              },
              fail: failTransport,
            },
          }
        : {}),
      kill: () => trackedChild.terminate(),
      killSync: () => trackedChild.killSync(),
      exited: trackedChild.exited,
      registryReleased: trackedChild.registryReleased,
    };
  };
  // 【補足】このファクトリーが childEnvOverrides を子の環境へ反映できることを印付けする
  // （child-env-forwarding.ts。呼び出し側が環境変数の受け渡し可否を判定するのに使う）。
  markChannelFactoryForwardsChildEnv(factory);
  return factory;
}

/**
 * Default channel factory: spawn the current Node executable running this
 * CLI's entry script in `--acp` mode. `process.argv[1]` resolves to the qwen
 * entry script when launched via the `qwen` bin shim.
 *
 * Note on `cwd`: CodeQL flags the `workspaceCwd` flow into `spawn({cwd})`
 * as an "uncontrolled data used in path expression" finding. That's the
 * Stage 1 trust model speaking — the caller (an operator-authorized HTTP
 * client) is treated as an extension of the operator. The agent already
 * runs as the same UID with shell-tool access, so restricting the spawn
 * cwd to a sandbox here would be theatre. Stage 4+ remote-sandbox swaps
 * this factory for a sandbox-aware variant; see the remote-sandbox plan.
 *
 * Lifted from `cli/src/serve/httpAcpBridge.ts` to `@qwen-code/acp-bridge`
 * so `channels/base/AcpBridge.ts` and the VSCode IDE
 * companion can share one spawn implementation instead of each
 * reimplementing the child lifecycle (the current divergence noted in
 * `channel.ts`'s top-of-file comment).
 *
 * Preserved as `createSpawnChannelFactory()` (no options) for backward
 * compat. Use `createSpawnChannelFactory({ onDiagnosticLine })` to also
 * tee child stderr lines through an external callback.
 *
 * 日本語
 * 既定のチャネルファクトリー: 現在の Node 実行ファイルで、この CLI のエントリスクリプトを `--acp`
 * モードで起動する。`qwen` の bin シム経由で起動された場合、`process.argv[1]` は qwen の
 * エントリスクリプトを指す。
 *
 * `cwd` についての注意: CodeQL は `workspaceCwd` が `spawn({cwd})` に流れ込む箇所を
 * 「パス式に制御されていないデータが使われている」として指摘する。これは Stage 1 の信頼モデルによるもの —
 * 呼び出し元（運用者に認可された HTTP クライアント）は運用者の延長として扱われる。エージェントは既に
 * 同じ UID でシェルツールにアクセスできるので、ここで起動 cwd をサンドボックスに制限しても見せかけに
 * すぎない。Stage 4 以降のリモートサンドボックスでは、このファクトリーをサンドボックス対応版に差し替える
 * （remote-sandbox の計画を参照）。
 *
 * `cli/src/serve/httpAcpBridge.ts` から `@qwen-code/acp-bridge` に移されたもので、
 * `channels/base/AcpBridge.ts` や VSCode IDE コンパニオンが、それぞれ子プロセスのライフサイクルを
 * 再実装する（`channel.ts` 冒頭コメントにある現在の食い違い）代わりに、1 つの起動実装を共有できる。
 *
 * 後方互換のため `createSpawnChannelFactory()`（オプションなし）として残している。子の stderr 行を
 * 外部コールバックにも流したい場合は `createSpawnChannelFactory({ onDiagnosticLine })` を使う。
 * 【補足】pipeLimits を渡していないので、流量ガードは無効（IDE / 単一子プロセス向けの挙動）。
 */
export const defaultSpawnChannelFactory: ChannelFactory =
  createSpawnChannelFactory();

/**
 * Environment variables stripped from the spawned `qwen --acp` child's
 * environment. Everything else is passed through — see the
 * threat-model rationale at the call site in `defaultSpawnChannelFactory`.
 *
 * `QWEN_SERVER_TOKEN`: the daemon's own bearer token, which the agent
 * doesn't need (it speaks to the daemon over stdio, not HTTP). Leaving
 * it in the child's env would let prompt injection turn the agent into
 * an authenticated client of its own daemon — an escalation the agent
 * doesn't otherwise have.
 *
 * `QWEN_CODE_SIMPLE`: an invocation-level bare-mode override. Letting a
 * daemon or IDE environment leak it into per-session `qwen --acp`
 * children silently disables skills in those children.
 *
 * `QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN`: daemon-local credential for the
 * loopback Guard provider. The ACP child reaches the daemon over its private
 * channel and never needs this token.
 *
 * `QWEN_MANAGED_RUNTIME_BROKER_TOKEN`: the Hosted Harness's Runtime Broker
 * credential. Only the daemon calls the Broker; a prompt-injected agent
 * holding it could drive Runtime executions directly.
 *
 * **WARNING**: this denylist is correct *only because the agent
 * already has unrestricted shell-tool access* — anything in the env
 * is reachable via `~/.bashrc`/`~/.aws/credentials`/etc. anyway.
 * Any future mode that **removes** shell-tool access (e.g. a
 * sandbox-locked agent variant) MUST switch this back to an
 * allowlist OR significantly expand the denylist to cover common
 * provider/CI/cloud secret prefixes (`OPENAI_*`, `ANTHROPIC_*`,
 * `AWS_*`, `GITHUB_TOKEN`, `CI_*`, `*_API_KEY`, `*_SECRET`, …).
 * See the remote-sandbox plan for Stage 4+.
 *
 * Defined at module scope so the Set is allocated once at load.
 *
 * 日本語
 * 起動する `qwen --acp` 子プロセスの環境から取り除く環境変数。それ以外はすべてそのまま渡す —
 * 脅威モデル上の根拠は `defaultSpawnChannelFactory` の呼び出し箇所を参照。
 *
 * `QWEN_SERVER_TOKEN`: デーモン自身のベアラートークン。エージェントは（HTTP ではなく stdio で
 * デーモンと話すので）これを必要としない。子の環境に残すと、プロンプトインジェクションによって
 * エージェントが自分のデーモンの認証済みクライアントにされてしまう — エージェントが本来持たない権限昇格。
 *
 * `QWEN_CODE_SIMPLE`: 起動単位のベアモード（bare-mode）上書き。デーモンや IDE の環境からセッションごとの
 * `qwen --acp` 子へ漏れると、その子でスキル（skills）が黙って無効になる。
 *
 * `QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN`: ループバックの Guard プロバイダー用の、デーモンローカルな資格情報。
 * ACP 子はデーモンへ専用チャネル経由で到達するので、このトークンは決して必要としない。
 *
 * `QWEN_MANAGED_RUNTIME_BROKER_TOKEN`: Hosted Harness の Runtime Broker 用資格情報。Broker を呼ぶのは
 * デーモンだけであり、プロンプトインジェクションされたエージェントがこれを持つと Runtime の実行を
 * 直接操作できてしまう。
 *
 * **警告**: この拒否リスト（denylist）が正しいのは、*エージェントが既に無制限のシェルツールアクセスを
 * 持っているから* に過ぎない — 環境変数に何があっても、どのみち `~/.bashrc` や `~/.aws/credentials` 等から
 * 到達できる。将来シェルツールアクセスを**取り除く**モード（例: サンドボックスでロックされたエージェント）を
 * 作る場合は、必ず許可リスト（allowlist）に戻すか、拒否リストを大幅に拡張して一般的なプロバイダー/CI/クラウドの
 * 秘密のプレフィックス（`OPENAI_*`, `ANTHROPIC_*`, `AWS_*`, `GITHUB_TOKEN`, `CI_*`, `*_API_KEY`, `*_SECRET`, …）を
 * カバーしなければならない。Stage 4 以降については remote-sandbox の計画を参照。
 *
 * Set をロード時に 1 回だけ確保するため、モジュールスコープで定義している。
 */
const SCRUBBED_CHILD_ENV_KEYS: ReadonlySet<string> = new Set([
  'QWEN_SERVER_TOKEN',
  'QWEN_CODE_SIMPLE',
  EXTERNAL_TOOL_GUARD_TOKEN_ENV,
  'QWEN_MANAGED_RUNTIME_BROKER_TOKEN',
]);

/**
 * Build the env passed to the `qwen --acp` child. Pure function, exported
 * for unit-test access (the surrounding `defaultSpawnChannelFactory` is
 * unit-test-hostile because it actually spawns Node). Behavior:
 *
 *   1. Start from a shallow clone of `source` (no aliasing into the
 *      daemon's `process.env`).
 *   2. Delete every key listed in `scrubbed` (the daemon-internal
 *      child-env denylist; see the rationale on the constant).
 *   3. Apply `overrides` per-handle. `undefined` value deletes the key
 *      (lets an embedded caller scrub a stale inherited var without
 *      mutating the daemon's global `process.env`). Anything else
 *      assigns. **`overrides` CANNOT re-introduce a scrubbed key** —
 *      defense-in-depth so an operator passing
 *      `{ QWEN_SERVER_TOKEN: 'x' }` in overrides can't smuggle the
 *      daemon's bearer token back into the child.
 *
 * Used by `defaultSpawnChannelFactory` above. The split mirrors the
 * "scrub" comment block's structure 1:1; behavior is byte-identical to
 * the pre-extraction inline implementation.
 *
 * 日本語
 * `qwen --acp` 子プロセスに渡す環境変数を組み立てる。純粋関数で、単体テストから使えるよう export している
 * （周囲の `defaultSpawnChannelFactory` は実際に Node を起動するので単体テストしにくい）。挙動:
 *
 *   1. `source` の浅いコピーから始める（デーモンの `process.env` を共有参照しない）。
 *   2. `scrubbed` に列挙されたキーをすべて削除する（デーモン内部用の子環境拒否リスト。理由は定数側を参照）。
 *   3. ハンドルごとの `overrides` を適用する。値が `undefined` ならキーを削除する（埋め込み利用側が
 *      デーモンのグローバルな `process.env` を書き換えずに、継承された古い変数を消せる）。それ以外は代入する。
 *      **`overrides` で除去済みのキーを再導入することはできない** — 多層防御として、運用者が overrides に
 *      `{ QWEN_SERVER_TOKEN: 'x' }` を渡してもデーモンのベアラートークンを子へ密輸できないようにしている。
 *
 * 上の `defaultSpawnChannelFactory` から使われる。この分割は「scrub」コメントブロックの構造に 1 対 1 で
 * 対応しており、挙動は切り出し前のインライン実装とバイト単位で同一。
 */
export function scrubChildEnv(
  source: NodeJS.ProcessEnv,
  scrubbed: ReadonlySet<string>,
  overrides?: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...source };
  for (const key of scrubbed) {
    delete childEnv[key];
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (scrubbed.has(key)) continue;
      if (value === undefined) {
        delete childEnv[key];
      } else {
        childEnv[key] = value;
      }
    }
  }
  return childEnv;
}
