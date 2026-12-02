/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージドランタイム（managed runtime）のワーカー側で、
// Shell ツールの実行出力（stdout/stderr）を外部の「Shell パブリッシャー（publisher）」へ
// HTTP RPC で中継・確定（finalize/accept）する仕組みを提供する。
// - RemoteShellCapture: 1 回のシェル実行分の出力を publisher へ順序どおり書き込むシンク。
// - ManagedShellPublisherRegistry: セッションごとの publisher 登録/解除ルートと、
//   Phase 3b のワーカー所有バックグラウンド実行（観測 pull ルート）を管理する。
// 主な利用元: packages/cli/src/serve/managed-runtime-attestation-worker.ts と
// managed-runtime-ssh-worker.ts（レジストリ生成）、
// managed-runtime-worker-routes.ts、hosted-shell-publisher.ts（publisher 側の実装）、
// hosted-workspace-tool-turn.ts（boundedShellPreview）。
import type { Application, Request, Response } from 'express';
import { createHash } from 'node:crypto';
import type { ShellExecutionResult } from '@qwen-code/qwen-code-core/services/shellExecutionService.js';
import type { LocalShellCaptureRequest } from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-result-session.js';
import {
  MANAGED_TOOL_RESULT_PROTOCOL,
  parseToolResultEnvelope,
  type ToolResultEnvelope,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type { ToolResultExpectedIdentity } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result-store.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  authorizeManagedRuntime,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
  handleManagedRuntimeJsonError,
  type ManagedRuntimeRequestIdentity,
} from './managed-runtime-attestation-contract.js';
import type {
  ManagedShellCapturePublisher,
  ManagedShellCaptureSink,
  ToolResultAcknowledgement,
} from './managed-runtime-tool-executor.js';
import { processGroupLiveness } from './managed-runtime-ledger.js';
import {
  BackgroundDeliveryRun,
  WorkerBackgroundCaptureSink,
} from './managed-background-delivery.js';

// 【補足】publisher（ホスト側 Shell パブリッシャー）が待ち受ける URL パス。
// parseShellPublisher() はこのパスを持つ 127.0.0.1 の URL だけを受け付ける。
export const HOSTED_SHELL_PUBLISHER_PATH =
  '/internal/hosted-shell-publisher/v1';
// 【補足】以下 3 つはワーカーが公開する内部ルートの定義。`Object.freeze` + `as const` で
// 実行時にも型上も不変（readonly リテラル型）にしている。Java の static final な定数オブジェクトに近い。
// - publisher: セッションに publisher を登録する
// - publisherDetach: セッションから publisher を外す
// - observationPull: ワーカー所有のバックグラウンド実行の観測エントリを取得する
export const MANAGED_SHELL_PUBLISHER_ROUTE = Object.freeze({
  key: 'publisher',
  method: 'POST',
  path: '/internal/managed-runtime/v3/publisher',
  protocolVersion: 3,
  requestBodyLimitBytes: 16 * 1024,
  responseBodyLimitBytes: 64 * 1024,
  cacheControl: 'no-store',
} as const);
export const MANAGED_SHELL_PUBLISHER_DETACH_ROUTE = Object.freeze({
  key: 'publisherDetach',
  method: 'POST',
  path: '/internal/managed-runtime/v3/publisher/detach',
  protocolVersion: 3,
  requestBodyLimitBytes: 16 * 1024,
  responseBodyLimitBytes: 16 * 1024,
  cacheControl: 'no-store',
} as const);
export const MANAGED_OBSERVATION_PULL_ROUTE = Object.freeze({
  key: 'observationPull',
  method: 'POST',
  path: '/internal/managed-runtime/v3/observations/pull',
  protocolVersion: 3,
  requestBodyLimitBytes: 16 * 1024,
  responseBodyLimitBytes: 16 * 1024 * 1024,
  cacheControl: 'no-store',
} as const);
// 【補足】PREFIX は全レスポンスに付けるプロトコル識別子。SHELL_PUBLISHER_BODY_LIMIT は
// publisher との RPC の要求/応答の上限（256KiB）、CHUNK_BYTES は 1 回の write で送る最大バイト数。
const PREFIX = { protocolVersion: 3, toolResult: MANAGED_TOOL_RESULT_PROTOCOL };
export const SHELL_PUBLISHER_BODY_LIMIT = 256 * 1024;
const CHUNK_BYTES = 64 * 1024;
const debugLogger = createDebugLogger('ManagedShellPublisher');

// 【補足】publisher への接続情報。url はループバック上の publisher エンドポイント、
// token は Bearer 認証に使う 43 文字の base64url 文字列（32 バイト乱数相当）。
export interface ShellPublisherDescriptor {
  readonly url: string;
  readonly token: string;
}

// 【補足】値がプレーンなオブジェクト（null・配列でない）であることを検証して返す。
// 外部 JSON を信用せず、型ガードの代わりに例外で弾くための小さなヘルパー。
export function publisherObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid Shell publisher object.');
  }
  return value as Record<string, unknown>;
}

// 【補足】オブジェクトのキー集合が fields と「過不足なく完全一致」することを検証する。
// 未知フィールドの混入も欠落も拒否する厳格なスキーマ検査。managed-external-publication.ts や
// managed-external-storage.ts からも再利用されている。
export function publisherFields(
  value: unknown,
  fields: string[],
): Record<string, unknown> {
  const object = publisherObject(value);
  if (Object.keys(object).sort().join(',') !== [...fields].sort().join(',')) {
    throw new Error('Invalid Shell publisher fields.');
  }
  return object;
}

// 【補足】登録要求に含まれる publisher 記述子を検証する。セキュリティ上の理由から
// URL は `http://127.0.0.1:<port>/internal/hosted-shell-publisher/v1` に限定し（外部ホストへの
// 送信や SSRF を防ぐ）、ポート番号が 65535 を超えないことも確認する。
export function parseShellPublisher(value: unknown): ShellPublisherDescriptor {
  const fields = publisherFields(value, ['url', 'token']);
  if (
    typeof fields['url'] !== 'string' ||
    typeof fields['token'] !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(fields['token'])
  ) {
    throw new Error('Invalid Shell publisher descriptor.');
  }
  const match =
    /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/internal\/hosted-shell-publisher\/v1$/.exec(
      fields['url'],
    );
  if (!match || Number(match[1]) > 65535)
    throw new Error('Invalid Shell publisher URL.');
  return { url: fields['url'], token: fields['token'] };
}

// 【補足】publisher への 1 回の JSON RPC（POST）。
// 1. 要求本文が上限を超えれば送信前に拒否する。
// 2. Bearer トークン付きで送信し、リダイレクトは禁止、30 秒でタイムアウト（AbortSignal.timeout）。
// 3. 非 2xx や `Cache-Control: no-store` が無い応答は publisher の拒否とみなす。
// 4. 応答本文はストリームで読み、累計が上限を超えたら読み取りを中断する（メモリ枯渇対策）。
// 5. 全チャンクを連結して JSON として返す（検証は呼び出し側）。
async function rpc(
  descriptor: ShellPublisherDescriptor,
  request: Record<string, unknown>,
): Promise<unknown> {
  const body = JSON.stringify(request);
  if (Buffer.byteLength(body) > SHELL_PUBLISHER_BODY_LIMIT)
    throw new Error('Shell publisher request is too large.');
  const response = await fetch(descriptor.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${descriptor.token}`,
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (
    !response.ok ||
    response.headers.get('cache-control') !== 'no-store' ||
    !response.body
  ) {
    await response.body?.cancel();
    throw new Error('Shell publisher refused the request.');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > SHELL_PUBLISHER_BODY_LIMIT) {
        await reader.cancel();
        throw new Error('Shell publisher reply is too large.');
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

// 【補足】fetch の失敗原因が「接続拒否（ECONNREFUSED）」かどうかを判定する。
// Node の fetch は TypeError の cause に低レベルのエラー（code 付き）を入れるため、cause.cause を見ている。
// publisher プロセスが消えた（producer lost）ケースだけを特別扱いするために使う。
function publisherUnreachable(cause: unknown): boolean {
  return (
    cause instanceof Error &&
    cause.cause instanceof Error &&
    'code' in cause.cause &&
    cause.cause.code === 'ECONNREFUSED'
  );
}

// 【補足】モデルへ返すプレビューの上限（8KiB）と、そのうち先頭に残す量（2KiB）、
// 省略箇所に挟む区切り文字列。
const PREVIEW_BYTES = 8 * 1024;
const PREVIEW_HEAD_BYTES = 2 * 1024;
const PREVIEW_GAP =
  '\n[... preview truncated; end of buffered output follows ...]\n';

// 【補足】responseParts（`{ text }` の配列）からテキストを連結し、8KiB 以内に収めたプレビューを作る。
// 超える場合は「先頭 2KiB + 区切り + 末尾」の形にして truncated=true を返す。
function shellPreview(parts: readonly unknown[]): {
  parts: unknown[];
  truncated: boolean;
} {
  const text = parts
    .map((part) =>
      part &&
      typeof part === 'object' &&
      'text' in part &&
      typeof part.text === 'string'
        ? part.text
        : '',
    )
    .join('');
  const bytes = Buffer.from(text);
  if (bytes.byteLength <= PREVIEW_BYTES)
    return { parts: text ? [{ text }] : [], truncated: false };
  // Shell failures and the exit status are reported last: keep both ends.
  // シェルの失敗内容や終了ステータスは出力の最後に出るため、先頭と末尾の両方を残す。
  // 【補足】`stream: true` で decode すると、境界で切れた UTF-8 の途中バイトは出力されず
  // 文字化け（U+FFFD）を避けられる。末尾側は下の while でマルチバイト文字の継続バイト
  // （0b10xxxxxx）をスキップして、文字の先頭から切り出している。
  const head = new TextDecoder().decode(bytes.subarray(0, PREVIEW_HEAD_BYTES), {
    stream: true,
  });
  let start =
    bytes.byteLength -
    (PREVIEW_BYTES - PREVIEW_HEAD_BYTES - Buffer.byteLength(PREVIEW_GAP));
  while (start < bytes.byteLength && (bytes[start]! & 0xc0) === 0x80) start++;
  return {
    parts: [
      { text: head + PREVIEW_GAP + bytes.subarray(start).toString('utf8') },
    ],
    truncated: true,
  };
}

// 【補足】shellPreview() の parts だけを返す公開版。hosted-workspace-tool-turn.ts や
// hosted-shell-publisher.ts から、モデルへ返す出力を同じ規則で切り詰めるために使われる。
export function boundedShellPreview(parts: readonly unknown[]): unknown[] {
  return shellPreview(parts).parts;
}

// 【補足】1 回のシェル実行（executionCallId 単位）の出力を publisher へ転送するシンク。
// ManagedShellCaptureSink（managed-runtime-tool-executor.ts）の実装で、ツール実行側から
// setStarted → write/finish（stdout・stderr 別）→ setProcessResult → finalize の順に呼ばれる。
// 主な状態:
// - offsets: ストリームごとに publisher へ送信済みのバイト位置（冪等な追記のため offset を送る）
// - failed: 一度でも RPC が失敗したら以後の書き込みを止め、finalize で failed として報告
// - finalizedResult: finalize() で確定したエンベロープ
// - lostCaptureResult: publisher 消失時に自前で組み立てた（または喪失を記録した）代替結果
class RemoteShellCapture implements ManagedShellCaptureSink {
  private started = false;
  private startedPid?: number;
  private lostCaptureResult?: ToolResultEnvelope;
  private finalizedResult?: ToolResultEnvelope;
  private processResult: ShellExecutionResult | null = null;
  private failed = false;
  private stopRequested = false;
  private readonly offsets = { stdout: 0, stderr: 0 };
  private readonly ended = { stdout: false, stderr: false };
  // Node may resume paused pipes on exit before prior write ACKs arrive.
  // Node はプロセス終了時に、先行する書き込みの ACK が届く前に一時停止中のパイプを再開することがある。
  // 【補足】そのためストリームごとに Promise チェーン（直列キュー）を持ち、write/finish を
  // 必ず到着順に 1 つずつ publisher へ送る。並行送信すると offset の順序が崩れるため。
  private readonly queues = {
    stdout: Promise.resolve(),
    stderr: Promise.resolve(),
  };

  constructor(
    readonly identity: ToolResultExpectedIdentity,
    private readonly descriptor: ShellPublisherDescriptor,
  ) {}
  // 【補足】プロセス起動を記録する。pid は安全な整数かつ 1 より大きい場合のみ保持
  // 【推測】0/1 はプロセスグループ判定（processGroupLiveness）に使えないため。
  setStarted(pid: number): void {
    this.started = true;
    this.startedPid = Number.isSafeInteger(pid) && pid > 1 ? pid : undefined;
  }
  isLostCaptureResult(envelope: ToolResultEnvelope): boolean {
    return (
      this.lostCaptureResult !== undefined &&
      this.lostCaptureResult === envelope
    );
  }
  // 【補足】accept 時に publisher が消えていた場合に呼ばれる。finalize 済みの結果と同一で、
  // かつ「確実に停止したキャンセル」であるときだけ、出力喪失として受け入れ（true）を記録する。
  recordPublisherLoss(envelope: ToolResultEnvelope): boolean {
    if (
      this.finalizedResult === undefined ||
      this.finalizedResult !== envelope ||
      !this.isStoppedCancellation(envelope.executionStatus)
    )
      return false;
    this.lostCaptureResult = envelope;
    return true;
  }
  // 【補足】「キャンセルされ、プロセスグループが確実に消滅した」ことを証明できるかを判定する。
  // 条件: status が cancelled、実プロセス結果が aborted かつバックグラウンド昇格（promoted）していない、
  // 起動時の pid と一致（child_process 実行で pid 不明の場合は許容）、Windows 以外、
  // そして processGroupLiveness()（managed-runtime-ledger.ts）でグループが 'gone'。
  // これが真のときに限り、publisher 喪失を「出力不明のキャンセル」として扱ってよい。
  private isStoppedCancellation(
    executionStatus: ToolResultEnvelope['executionStatus'],
  ): boolean {
    const physical = this.processResult;
    return (
      executionStatus === 'cancelled' &&
      physical?.aborted === true &&
      physical.promoted !== true &&
      this.startedPid !== undefined &&
      (physical.pid === undefined
        ? physical.executionMethod === 'child_process'
        : physical.pid === this.startedPid) &&
      process.platform !== 'win32' &&
      processGroupLiveness(this.startedPid) === 'gone'
    );
  }
  setProcessResult(result: ShellExecutionResult): void {
    this.processResult = result;
  }
  setStopRequested(): void {
    this.stopRequested = true;
  }
  failCapture(): void {
    this.failed = true;
  }

  // 【補足】出力チャンクをストリームの直列キューに積む。`(this.queues[stream] = ...)` は
  // 代入式の値をそのまま返す書き方で、呼び出し元はこの書き込み完了を await できる。
  write(stream: 'stdout' | 'stderr', chunk: Buffer): Promise<void> {
    return (this.queues[stream] = this.queues[stream].then(() =>
      this.append(stream, chunk),
    ));
  }

  private async append(
    stream: 'stdout' | 'stderr',
    chunk: Buffer,
  ): Promise<void> {
    // 【補足】64KiB ごとに分割し base64 で送る。publisher が accepted を返さなければ
    // 例外 → catch で failCapture() し、以後の書き込みは全てスキップされる（例外は外へ出さない）。
    if (this.failed || this.ended[stream]) return;
    try {
      for (let offset = 0; offset < chunk.byteLength; offset += CHUNK_BYTES) {
        if (this.failed) return;
        const bytes = chunk.subarray(offset, offset + CHUNK_BYTES);
        const reply = await rpc(this.descriptor, {
          operation: 'write',
          executionCallId: this.identity.executionCallId,
          stream,
          offset: this.offsets[stream],
          bytesBase64: bytes.toString('base64'),
        });
        if (publisherObject(reply)['accepted'] !== true)
          throw new Error('Shell write was not accepted.');
        this.offsets[stream] += bytes.byteLength;
      }
    } catch {
      this.failCapture();
    }
  }

  // 【補足】ストリームの終端を通知する（キュー末尾に積むので先行 write の後に送られる）。
  // complete=false または失敗済みなら「不完全な終了」として publisher に伝わる。
  finish(stream: 'stdout' | 'stderr', complete: boolean): Promise<void> {
    return (this.queues[stream] = this.queues[stream].then(() =>
      this.end(stream, complete),
    ));
  }

  private async end(
    stream: 'stdout' | 'stderr',
    complete: boolean,
  ): Promise<void> {
    if (this.ended[stream]) return;
    this.ended[stream] = true;
    try {
      const reply = await rpc(this.descriptor, {
        operation: 'finish',
        executionCallId: this.identity.executionCallId,
        stream,
        complete: complete && !this.failed,
      });
      if (publisherObject(reply)['accepted'] !== true)
        throw new Error('Shell stream did not finish.');
    } catch {
      this.failCapture();
    }
  }

  // 【補足】実行の最終結果を publisher に確定させ、検証済みのツール結果エンベロープを返す。
  // 1. 全ストリームのキューが空になるまで待つ（未送信の出力を先に流し切る）。
  // 2. プレビューとエラーメッセージ（1KiB / type は 128 文字）を上限内に切り詰める。
  // 3. publisher に finalize RPC を送り、応答を parseToolResultEnvelope で検証する。
  // 4. publisher が接続拒否で消えていて、かつ確実に停止したキャンセルなら、
  //    capture 'unavailable' / deliveryStatus 'blocked' の代替エンベロープを自前で組み立てる。
  async finalize(
    executionStatus: ToolResultEnvelope['executionStatus'],
    responseParts: readonly unknown[],
    error?: { readonly message: string; readonly type?: string },
  ): Promise<ToolResultEnvelope> {
    await Promise.all(Object.values(this.queues));
    const physical = this.processResult;
    const preview = shellPreview(responseParts);
    const boundedError = error
      ? {
          message: new TextDecoder().decode(
            Buffer.from(error.message).subarray(0, 1024),
            { stream: true },
          ),
          ...(error.type ? { type: error.type.slice(0, 128) } : {}),
        }
      : undefined;
    try {
      return (this.finalizedResult = parseToolResultEnvelope(
        await rpc(this.descriptor, {
          operation: 'finalize',
          executionCallId: this.identity.executionCallId,
          started: this.started,
          failed: this.failed,
          process:
            this.started && physical
              ? {
                  exitCode: physical.exitCode,
                  signal: physical.signal,
                  previewBytes: physical.rawOutput.byteLength,
                  // Present only when the platform asked for the stop: the
                  // foreground lane's exact key set never sees it (#13856 A8).
                  //
                  // 日本語
                  // プラットフォームが停止を要求したときだけ付与する。フォアグラウンド経路の
                  // 厳密なキー集合にはこのキーは現れない（#13856 A8）。
                  // 【補足】条件付きスプレッド `...(cond ? {k: v} : {})` でキー自体の有無を切り替える書き方。
                  ...(this.stopRequested ? { stopRequested: true } : {}),
                }
              : null,
          executionStatus: this.started ? executionStatus : 'not_started',
          responseParts: preview.parts,
          previewTruncated: preview.truncated,
          error: boundedError ?? null,
        }),
      ));
    } catch (cause) {
      // Capture loss cannot erase a witnessed cancellation, but a leader's
      // exit alone cannot certify that its original process group stopped.
      //
      // 日本語
      // 出力の喪失によって、確認済みのキャンセルを無かったことにはできない。ただし
      // グループリーダー（先頭プロセス）の終了だけでは、元のプロセスグループ全体が停止したとは証明できない。
      // 【補足】よって接続拒否以外の失敗、または停止が証明できない場合は例外をそのまま再送出する。
      if (
        !publisherUnreachable(cause) ||
        !this.isStoppedCancellation(executionStatus)
      )
        throw cause;
      debugLogger.debug(
        `Managed Shell publisher connection refused while finalizing ${this.identity.executionCallId}.`,
        cause,
      );
      return (this.lostCaptureResult = parseToolResultEnvelope({
        executionStatus: 'cancelled',
        responseParts: preview.parts,
        error: {
          ...boundedError,
          message:
            boundedError?.message ||
            'The command was cancelled, but its captured output is unavailable.',
        },
        capture: {
          captureStatus: 'unavailable',
          captureReason: 'producer_lost',
          manifest: null,
          previewTruncated: true,
          deliveryStatus: 'blocked',
        },
      }));
    }
  }
}

// 【補足】セッションごとの Shell publisher を管理するレジストリ。ManagedShellCapturePublisher
// （managed-runtime-tool-executor.ts）の実装として、ツール実行側から prepare()/accept() が呼ばれる。
// managed-runtime-attestation-worker.ts / managed-runtime-ssh-worker.ts で生成され、
// register() で Express アプリに内部ルートを追加する。
// - sessions: sessionId → 登録中の publisher 記述子
// - sessionGenerations: sessionId → 書き手世代（writerGeneration）の最高水位。古い世代の
//   登録/解除をフェンス（拒否）するために、detach 後も保持し続ける
// - executions: executionCallId → 実行中のフォアグラウンド capture
// - workerRuns: Phase 3b のワーカー所有バックグラウンド実行
export class ManagedShellPublisherRegistry
  implements ManagedShellCapturePublisher
{
  private readonly sessions = new Map<string, ShellPublisherDescriptor>();
  private readonly sessionGenerations = new Map<string, number>();
  private readonly executions = new Map<
    string,
    { descriptor: ShellPublisherDescriptor; sink: RemoteShellCapture }
  >();
  /** Phase 3b: worker-owned background runs, keyed by executionCallId. （Phase 3b: ワーカーが所有するバックグラウンド実行。executionCallId をキーとする） */
  private readonly workerRuns = new Map<
    string,
    {
      sessionId: string;
      run: BackgroundDeliveryRun;
      sink: WorkerBackgroundCaptureSink;
      accepted: boolean;
    }
  >();

  // 【補足】observation.enabled が true のとき、バックグラウンド実行の出力をワーカー自身が保持し
  // （Phase 3b）、Harness は observationPull ルートでそれを取りに来る。workspaceId は captureId の計算に使う。
  // コンストラクタ引数の `private readonly` はフィールド宣言と代入を兼ねる TypeScript の省略記法。
  constructor(
    private readonly observation: {
      readonly enabled: boolean;
      readonly workspaceId?: string;
    } = { enabled: false },
  ) {}

  // 【補足】publisher が 1 つでも登録済み、または実行中の capture があるかどうか。
  get hasInstalledPublication(): boolean {
    return this.sessions.size > 0 || this.executions.size > 0;
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  // 【補足】3 つの内部ルートを Express アプリへ登録する。いずれも
  // no-store ヘッダー → マネージドランタイム認証（authorizeManagedRuntime）→ サイズ制限付き JSON 解析
  // → ハンドラー → JSON エラー処理、のミドルウェア連鎖で処理される。
  // available(sessionId) はそのセッションがこのワーカーで扱えるかを判定する呼び出し元提供のコールバック。
  register(
    app: Application,
    identity: ManagedRuntimeRequestIdentity,
    available: (sessionId: string) => boolean,
  ): void {
    // 【補足】publisher 登録ルート。writerGeneration（書き手世代）付きの「フェンス付き」登録と、
    // 世代なしのレガシー登録の 2 形式を受け付ける。
    app.post(
      MANAGED_SHELL_PUBLISHER_ROUTE.path,
      managedRuntimeNoStore,
      authorizeManagedRuntime(identity),
      managedRuntimeJsonBody(
        MANAGED_SHELL_PUBLISHER_ROUTE.requestBodyLimitBytes,
      ),
      (req: Request, res: Response) => {
        let sessionId: string;
        let publisher: ShellPublisherDescriptor;
        let writerGeneration: number | undefined;
        try {
          const keys = Object.keys(req.body ?? {}).sort();
          const withGeneration = keys.includes('writerGeneration');
          const body = publisherFields(
            req.body,
            withGeneration
              ? [
                  'protocolVersion',
                  'toolResult',
                  'sessionId',
                  'publisher',
                  'writerGeneration',
                ]
              : ['protocolVersion', 'toolResult', 'sessionId', 'publisher'],
          );
          if (
            body['protocolVersion'] !== 3 ||
            body['toolResult'] !== MANAGED_TOOL_RESULT_PROTOCOL ||
            typeof body['sessionId'] !== 'string' ||
            !body['sessionId'] ||
            body['sessionId'].length > 512
          )
            throw new Error('Invalid registration.');
          sessionId = body['sessionId'];
          publisher = parseShellPublisher(body['publisher']);
          if (withGeneration) {
            const generation = Number(body['writerGeneration']);
            if (!Number.isSafeInteger(generation) || generation < 1) {
              throw new Error('Invalid writer generation.');
            }
            writerGeneration = generation;
          }
        } catch {
          res.status(400).json({ code: 'managed_runtime_attestation_invalid' });
          return;
        }
        const previous = this.sessions.get(sessionId);
        const previousGeneration = this.sessionGenerations.get(sessionId) ?? 0;
        if (!available(sessionId)) {
          res.status(409).json({ code: 'managed_runtime_identity_conflict' });
          return;
        }
        if (writerGeneration === undefined) {
          // A legacy client can replay its descriptor, but only a fenced
          // writer can install after a fenced detach cleared the publisher.
          //
          // 日本語
          // レガシークライアントは同じ記述子の再送（リプレイ）はできるが、フェンス付き detach で
          // publisher が外された後に新しく登録できるのはフェンス付き（世代付き）の書き手だけ。
          if (
            previous
              ? JSON.stringify(previous) !== JSON.stringify(publisher)
              : previousGeneration > 0
          ) {
            res.status(409).json({ code: 'managed_runtime_identity_conflict' });
            return;
          }
        } else if (
          writerGeneration !== undefined &&
          writerGeneration < previousGeneration
        ) {
          // A same-or-newer writer generation replaces the publisher;
          // an older one is refused. The retained watermark fences even a
          // registration after a detach cleared the installed publisher.
          //
          // 日本語
          // 同じかより新しい書き手世代なら publisher を置き換え、古い世代は拒否する。
          // 保持している最高水位（watermark）により、detach で publisher が外された後の登録もフェンスされる。
          res.status(409).json({ code: 'managed_runtime_identity_conflict' });
          return;
        }
        this.sessions.set(sessionId, publisher);
        const observedRuns: Record<string, number> = {};
        if (writerGeneration !== undefined) {
          this.sessionGenerations.set(sessionId, writerGeneration);
        }
        // 【補足】観測モードでは、このセッションのワーカー所有実行ごとに「最後に適用済みの seq」を
        // observedRuns として返し、世代付き登録なら各実行を新しい publisher に再接続（attach）する。
        if (this.observation.enabled) {
          for (const {
            sessionId: runSession,
            run,
          } of this.workerRuns.values()) {
            if (runSession === sessionId) {
              observedRuns[run.executionCallId] = run.lastApplied;
              if (writerGeneration !== undefined) {
                run.attach(publisher, writerGeneration);
              }
            }
          }
        }
        res.json({
          ...PREFIX,
          sessionId,
          installed: true,
          // Phase 3b: tells the Harness this worker owns the background
          // capture and Monitor policy, so it bypasses its own loop.
          //
          // 日本語
          // Phase 3b: このワーカーがバックグラウンド出力の取得と Monitor ポリシーを担当していることを
          // Harness に伝え、Harness 側の独自ループを迂回させる。
          ...(this.observation.enabled
            ? { observation: true, observedRuns }
            : {}),
        });
      },
      handleManagedRuntimeJsonError,
    );

    // 【補足】publisher 解除ルート。古い世代からの解除は detachSession() が false を返し 409 になる。
    app.post(
      MANAGED_SHELL_PUBLISHER_DETACH_ROUTE.path,
      managedRuntimeNoStore,
      authorizeManagedRuntime(identity),
      managedRuntimeJsonBody(
        MANAGED_SHELL_PUBLISHER_DETACH_ROUTE.requestBodyLimitBytes,
      ),
      (req: Request, res: Response) => {
        let sessionId: string;
        let writerGeneration: number | undefined;
        try {
          const keys = Object.keys(req.body ?? {});
          const body = publisherFields(
            req.body,
            keys.includes('writerGeneration')
              ? [
                  'protocolVersion',
                  'toolResult',
                  'sessionId',
                  'writerGeneration',
                ]
              : ['protocolVersion', 'toolResult', 'sessionId'],
          );
          if (
            body['protocolVersion'] !== 3 ||
            body['toolResult'] !== MANAGED_TOOL_RESULT_PROTOCOL ||
            typeof body['sessionId'] !== 'string' ||
            !body['sessionId'] ||
            body['sessionId'].length > 512
          ) {
            throw new Error('Invalid detach.');
          }
          sessionId = body['sessionId'];
          if ('writerGeneration' in body) {
            const gen = Number(body['writerGeneration']);
            if (!Number.isSafeInteger(gen) || gen < 1) {
              throw new Error('Invalid writer generation.');
            }
            writerGeneration = gen;
          }
        } catch {
          res.status(400).json({ code: 'managed_runtime_attestation_invalid' });
          return;
        }
        if (
          !available(sessionId) ||
          !this.detachSession(sessionId, writerGeneration)
        ) {
          res.status(409).json({ code: 'managed_runtime_identity_conflict' });
          return;
        }
        res.json({
          ...PREFIX,
          sessionId,
          detached: true,
        });
      },
      handleManagedRuntimeJsonError,
    );

    // 【補足】観測 pull ルート（ロングポーリング）。Harness が executionCallId の実行について
    // afterSeq より後のエントリを取得し、ackThrough までを確認済み（ACK）として通知する。
    // waitMs（最大 30 秒）だけ新着を待ち、maxEntries（1〜256）件まで返す。
    // 未知の実行は status 'missing' / closed=true で応答する（エラーにはしない）。
    app.post(
      MANAGED_OBSERVATION_PULL_ROUTE.path,
      managedRuntimeNoStore,
      authorizeManagedRuntime(identity),
      managedRuntimeJsonBody(
        MANAGED_OBSERVATION_PULL_ROUTE.requestBodyLimitBytes,
      ),
      (req: Request, res: Response) => {
        let executionCallId: string;
        let afterSeq: number;
        let ackThrough = 0;
        let waitMs = 0;
        let maxEntries = 64;
        try {
          const raw = publisherObject(req.body);
          for (const key of Object.keys(raw)) {
            if (
              ![
                'protocolVersion',
                'toolResult',
                'executionCallId',
                'afterSeq',
                'ackThrough',
                'waitMs',
                'maxEntries',
              ].includes(key)
            ) {
              throw new Error('Unexpected observation pull field.');
            }
          }
          if (
            raw['protocolVersion'] !== 3 ||
            raw['toolResult'] !== MANAGED_TOOL_RESULT_PROTOCOL ||
            typeof raw['executionCallId'] !== 'string' ||
            !raw['executionCallId'] ||
            raw['executionCallId'].length > 512
          ) {
            throw new Error('Invalid executionCallId.');
          }
          executionCallId = raw['executionCallId'];
          afterSeq = Number(raw['afterSeq']);
          if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
            throw new Error('Invalid afterSeq.');
          }
          if (raw['ackThrough'] !== undefined) {
            ackThrough = Number(raw['ackThrough']);
            if (!Number.isSafeInteger(ackThrough) || ackThrough < 0) {
              throw new Error('Invalid ackThrough.');
            }
          }
          if (raw['waitMs'] !== undefined) {
            waitMs = Number(raw['waitMs']);
            if (
              !Number.isSafeInteger(waitMs) ||
              waitMs < 0 ||
              waitMs > 30_000
            ) {
              throw new Error('Invalid waitMs.');
            }
          }
          if (raw['maxEntries'] !== undefined) {
            maxEntries = Number(raw['maxEntries']);
            if (
              !Number.isSafeInteger(maxEntries) ||
              maxEntries < 1 ||
              maxEntries > 256
            ) {
              throw new Error('Invalid maxEntries.');
            }
          }
        } catch {
          res.status(400).json({ code: 'managed_runtime_attestation_invalid' });
          return;
        }
        const workerRun = this.workerRuns.get(executionCallId);
        if (!workerRun) {
          res.json({
            ...PREFIX,
            executionCallId,
            status: 'missing',
            ackedThrough: 0,
            closed: true,
            entries: [],
          });
          return;
        }
        // 【補足】`void` は Promise を意図的に待たない（fire-and-forget）ことを示す。
        // 応答は then の中で非同期に返す。
        void workerRun.run
          .pullForStage({ afterSeq, ackThrough, waitMs, maxEntries })
          .then((batch) => {
            res.json({
              ...PREFIX,
              executionCallId,
              status: batch.status,
              ackedThrough: batch.ackedThrough,
              closed: batch.closed,
              entries: batch.entries,
            });
          });
      },
      handleManagedRuntimeJsonError,
    );
  }

  // 【補足】セッションから publisher を外す。世代が最高水位より古ければ拒否（false）。
  // 世代なし（undefined）は 0 扱いなので、一度でもフェンス付き登録があれば世代なし解除は拒否される。
  // ワーカー所有のバックグラウンド実行も detach して、publisher への転送を止める。
  detachSession(sessionId: string, writerGeneration?: number): boolean {
    const previousGeneration = this.sessionGenerations.get(sessionId) ?? 0;
    if ((writerGeneration ?? 0) < previousGeneration) {
      return false;
    }
    if (writerGeneration !== undefined) {
      this.sessionGenerations.set(sessionId, writerGeneration);
    }
    this.sessions.delete(sessionId);
    for (const { sessionId: runSession, run } of this.workerRuns.values()) {
      if (runSession === sessionId) {
        run.detach(writerGeneration);
      }
    }
    return true;
  }

  // 【補足】シェル実行の開始前に capture を準備し、期待される結果 ID（identity）とシンクを返す。
  // - バックグラウンド実行かつ観測モード（workspaceId 指定あり）なら prepareWorkerOwned()（ワーカー所有）へ。
  // - それ以外は publisher に prepare RPC を送り、返された identity が要求と完全一致するか検証する
  //   （publisher による ID のすり替え防止）。同じ executionCallId の再 prepare では既存シンクを再利用する。
  async prepare(request: LocalShellCaptureRequest): Promise<{
    identity: ToolResultExpectedIdentity;
    sink: ManagedShellCaptureSink;
  }> {
    const background =
      (request.capture as { background?: boolean }).background === true;
    if (
      background &&
      this.observation.enabled &&
      this.observation.workspaceId !== undefined
    ) {
      return this.prepareWorkerOwned(request);
    }
    const descriptor = this.sessions.get(request.reference.sessionId);
    if (!descriptor) throw new Error('Shell publisher is not registered.');
    const identity = publisherObject(
      await rpc(descriptor, { operation: 'prepare', request }),
    ) as unknown as ToolResultExpectedIdentity;
    if (
      identity.executionCallId !== request.capture.executionCallId ||
      identity.sessionId !== request.capture.sessionId ||
      identity.tenantId !== request.capture.tenantId ||
      identity.turnId !== request.capture.turnId ||
      identity.callId !== request.reference.callId ||
      identity.invocationDigest !== request.reference.argsDigest ||
      identity.bindingGeneration !== request.capture.bindingGeneration ||
      identity.revision !== 1 ||
      typeof identity.captureId !== 'string' ||
      !/^[a-z0-9_-]{1,128}$/.test(identity.captureId)
    )
      throw new Error('Shell publisher identity changed.');
    const previous = this.executions.get(identity.executionCallId);
    if (previous && previous.descriptor !== descriptor)
      throw new Error('Shell publisher execution conflicts.');
    const sink = previous?.sink ?? new RemoteShellCapture(identity, descriptor);
    this.executions.set(identity.executionCallId, { descriptor, sink });
    return { identity, sink };
  }

  /** Phase 3b: the worker owns the background capture. Identity is computed
   * locally exactly as the Harness admission computes it, so the applier's
   * deterministic captureId check matches without a prepare round trip.
   *
   * 日本語
   * Phase 3b: バックグラウンド出力はワーカーが所有する。identity は Harness の受付処理と
   * まったく同じ方法でローカル計算するので、prepare の往復なしでも適用側の決定的な captureId 検査と一致する。
   * 【補足】captureId = sha256(JSON[sessionKey, executionCallId, bindingGeneration]) の先頭 32 桁（16 進）。
   * monitoring フラグで 'monitor_run'（Monitor ツール）か 'child_run' かを分け、
   * BackgroundDeliveryRun（managed-background-delivery.ts）を生成する。フェンス付き登録（世代 > 0）の
   * publisher が既にあれば即 attach する。 */
  private prepareWorkerOwned(request: LocalShellCaptureRequest): {
    identity: ToolResultExpectedIdentity;
    sink: ManagedShellCaptureSink;
  } {
    const { reference, capture } = request;
    const sessionKey = {
      tenantId: capture.tenantId,
      workspaceId: this.observation.workspaceId!,
      sessionId: capture.sessionId,
    };
    const captureId = createHash('sha256')
      .update(
        JSON.stringify([
          sessionKey,
          capture.executionCallId,
          capture.bindingGeneration,
        ]),
      )
      .digest('hex')
      .slice(0, 32);
    const identity: ToolResultExpectedIdentity = {
      tenantId: capture.tenantId,
      sessionId: capture.sessionId,
      turnId: capture.turnId,
      executionCallId: capture.executionCallId,
      callId: reference.callId,
      invocationDigest: reference.argsDigest,
      bindingGeneration: capture.bindingGeneration,
      captureId,
      revision: 1,
    };
    const existing = this.workerRuns.get(capture.executionCallId);
    if (existing) return { identity, sink: existing.sink };
    const monitoring =
      (capture as { monitoring?: boolean }).monitoring === true;
    const run = new BackgroundDeliveryRun(
      capture.executionCallId,
      capture.bindingGeneration,
      monitoring ? 'monitor_run' : 'child_run',
    );
    const sink = new WorkerBackgroundCaptureSink(identity, run);
    this.workerRuns.set(capture.executionCallId, {
      sessionId: reference.sessionId,
      run,
      sink,
      accepted: false,
    });
    run.onDrained = () => this.retire(capture.executionCallId);
    const descriptor = this.sessions.get(reference.sessionId);
    const generation = this.sessionGenerations.get(reference.sessionId) ?? 0;
    if (descriptor && generation > 0) run.attach(descriptor, generation);
    return { identity, sink };
  }

  /**
   * A finished run leaves once a consumer acknowledged its terminal entry
   * and its exit took the receipt, so neither the worker heap nor the
   * `observedRuns` a registration reports grows with past runs.
   *
   * 日本語
   * 完了した実行は、利用側がその終端エントリを確認（ACK）し、かつ終了処理が受領証（receipt）を
   * 受け取った時点で取り除かれる。これによりワーカーのヒープも、登録時に返す `observedRuns` も
   * 過去の実行分だけ増え続けることがない。
   */
  private retire(executionCallId: string): void {
    const workerRun = this.workerRuns.get(executionCallId);
    if (
      !workerRun?.accepted ||
      !workerRun.run.isClosedOrTerminal ||
      workerRun.run.pendingCount > 0
    ) {
      return;
    }
    this.workerRuns.delete(executionCallId);
    void workerRun.sink.close();
  }

  /**
   * A watch that never started produces no terminal to acknowledge, so the
   * accepted-run retire path can never fire for it: drop the prepared run
   * and close its sink (which disarms the Monitor policy) at the refusal.
   *
   * 日本語
   * 開始されなかった監視（watch）は ACK すべき終端を生まないため、受理済み実行用の retire 経路は
   * 決して発火しない。そこで拒否の時点で準備済みの実行を破棄し、シンクを閉じる（これで Monitor ポリシーも解除される）。
   */
  discardWorkerRun(executionCallId: string): void {
    const workerRun = this.workerRuns.get(executionCallId);
    if (!workerRun || workerRun.accepted) return;
    this.workerRuns.delete(executionCallId);
    void workerRun.sink.close();
  }

  // 【補足】確定したツール結果を publisher にコミットさせ、受領証（acknowledgement）を返す。
  // - ワーカー所有の実行: 終端 ACK を待って受領証を得て、retire を試みる。
  // - publisher 喪失済み（lostCaptureResult）または accept 中に接続拒否された確実なキャンセル:
  //   deliveryStatus 'blocked' の受領証を返す。
  // - 通常: publisher の受領証が executionCallId・manifest・deliveryStatus・historyRevision の
  //   整合性を満たすか検証する（committed なら historyRevision>=1、blocked なら null）。
  async accept(
    identity: ToolResultExpectedIdentity,
    envelope: ToolResultEnvelope,
  ): Promise<ToolResultAcknowledgement> {
    const workerRun = this.workerRuns.get(identity.executionCallId);
    if (workerRun) {
      const receipt = await workerRun.run.terminalAcknowledgement();
      workerRun.accepted = true;
      this.retire(identity.executionCallId);
      return {
        ...receipt,
        manifest: receipt.manifest ?? envelope.capture?.manifest ?? null,
      };
    }
    const execution = this.executions.get(identity.executionCallId);
    if (!execution) throw new Error('Shell capture was not prepared.');
    const blocked = (): ToolResultAcknowledgement => ({
      executionCallId: identity.executionCallId,
      manifest: envelope.capture?.manifest ?? null,
      deliveryStatus: 'blocked',
      historyRevision: null,
    });
    if (execution.sink.isLostCaptureResult(envelope)) return blocked();
    let response: unknown;
    try {
      response = await rpc(execution.descriptor, {
        operation: 'accept',
        executionCallId: identity.executionCallId,
        envelope,
      });
    } catch (cause) {
      if (
        !publisherUnreachable(cause) ||
        !execution.sink.recordPublisherLoss(envelope)
      )
        throw cause;
      debugLogger.debug(
        `Managed Shell publisher connection refused while accepting ${identity.executionCallId}.`,
        cause,
      );
      return blocked();
    }
    const receipt = publisherObject(
      response,
    ) as unknown as ToolResultAcknowledgement;
    if (
      receipt.executionCallId !== identity.executionCallId ||
      JSON.stringify(receipt.manifest) !==
        JSON.stringify(envelope.capture?.manifest) ||
      (receipt.deliveryStatus !== 'committed' &&
        receipt.deliveryStatus !== 'blocked') ||
      (receipt.deliveryStatus === 'committed'
        ? !Number.isSafeInteger(receipt.historyRevision) ||
          (receipt.historyRevision ?? 0) < 1
        : receipt.historyRevision !== null)
    )
      throw new Error('Shell publisher receipt changed.');
    return receipt;
  }
}
