/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ホスト（MCP サーバー側の kernel-manager.ts）と、子プロセスで動く
// JavaScript カーネル（src/runtime/kernel.mjs）の間でやり取りするメッセージの型定義と、
// 「JSON を 1 行 1 メッセージ（改行区切り, NDJSON）」で送受信するためのエンコーダ/デコーダを提供する。
// - HostToKernelMessage: ホスト → カーネル（init / exec / cancel / addModuleRoot / shutdown）
// - KernelToHostMessage: カーネル → ホスト（ready / output / image / execResult / addModuleRootResult / fatal）
// - encodeFrame() / FrameDecoder は packages/node-repl/src/kernel-manager.ts から使われる。
// 【補足】各メッセージは `type` という文字列リテラル型のフィールドで種類を区別する「判別可能ユニオン型
// （discriminated union）」。Java ならクラス継承＋instanceof で分岐するところを、TypeScript では
// `switch (msg.type)` だけで型が自動的に絞り込まれる。
import { StringDecoder } from 'node:string_decoder';

// 【補足】1 フレーム（1 行）の最大バイト数 = 64MiB。画像（base64）を含むため大きめだが、
// 改行の来ない巨大ストリームでメモリを食い尽くさないための上限でもある。
export const MAX_FRAME_BYTES = 64 * 1024 * 1024;

// 【補足】REPL のセル間で引き継ぐトップレベル変数（バインディング）の宣言種別。
export type NodeReplBindingKind = 'const' | 'let' | 'var';

export interface NodeReplBindingDescriptor {
  name: string;
  kind: NodeReplBindingKind;
}

export interface NodeReplModuleRoot {
  path: string;
  canonicalPath: string;
}

// 【補足】カーネル起動直後にホストが送る初期化メッセージ。generation はカーネルの世代番号
// （リセットや再起動のたびに増え、古いカーネルからの応答を無視するために使う）。
// moduleRoots は bare import（`import('pkg')`）の解決に使う node_modules のルート、
// readableRoots はカーネルが読み取りを許可されるディレクトリ。preloadCua は Computer Use 用の
// グローバル `cua` を事前ロードするかどうか。
export interface InitMessage {
  type: 'init';
  preloadCua?: boolean;
  generation: number;
  cwd: string;
  homeDir: string;
  tmpDir: string;
  moduleRoots: NodeReplModuleRoot[];
  readableRoots: string[];
}

// 【補足】1 セル分のコード実行要求。source は cell-transform.ts で変換済みのソース、
// previousBindings は前のセルまでに確定したバインディング、bindingExports はこのセルで
// 宣言されたバインディングをどの export 名で取り出すかの対応表。snapshotExportName は
// キャンセル/タイムアウト時にバインディング値を復元するためのスナップショット取得用 export 名。
export interface ExecMessage {
  type: 'exec';
  execId: string;
  timeoutMs: number;
  source: string;
  previousBindings: NodeReplBindingDescriptor[];
  bindingExports: Array<{
    bindingName: string;
    bindingKind: NodeReplBindingKind;
    exportName: string;
  }>;
  snapshotExportName: string;
}

export interface CancelMessage {
  type: 'cancel';
  execId: string;
}

export interface AddModuleRootMessage {
  type: 'addModuleRoot';
  requestId: string;
  root: NodeReplModuleRoot;
}

export interface ShutdownMessage {
  type: 'shutdown';
}

export type HostToKernelMessage =
  | InitMessage
  | ExecMessage
  | CancelMessage
  | AddModuleRootMessage
  | ShutdownMessage;

export interface ReadyMessage {
  type: 'ready';
  generation: number;
  pid: number;
}

export interface TextOutputMessage {
  type: 'output';
  execId: string | null;
  kind: 'write' | 'console';
  level?: string;
  text: string;
}

export interface ImageMessage {
  type: 'image';
  execId: string | null;
  data: string;
  mimeType: string;
  metadata?: string;
}

// 【補足】セル実行の終了通知（成功/エラー/キャンセル/タイムアウト）。rawTextTruncated は
// テキスト出力がカーネル側の上限で切り詰められたこと、imagesDropped は破棄された画像の数を表す。
// error* はエラー時の詳細（errorCode / errorDetails は CUA SDK などが付ける独自情報）。
export interface ExecResultMessage {
  type: 'execResult';
  execId: string;
  status: 'ok' | 'error' | 'cancelled' | 'timeout';
  bindingNames: string[];
  rawTextTruncated?: boolean;
  imagesDropped?: number;
  errorName?: string;
  errorMessage?: string;
  errorStack?: string;
  errorCode?: string;
  errorDetails?: string;
}

export interface AddModuleRootResultMessage {
  type: 'addModuleRootResult';
  requestId: string;
  ok: boolean;
  error?: string;
}

export interface FatalMessage {
  type: 'fatal';
  message: string;
}

export type KernelToHostMessage =
  | ReadyMessage
  | TextOutputMessage
  | ImageMessage
  | ExecResultMessage
  | AddModuleRootResultMessage
  | FatalMessage;

// 【補足】メッセージを JSON 1 行（末尾改行付き）にする。上限超過時は送信前に例外を投げ、
// 受信側で巨大フレームを処理させない。kernel-manager.ts の exec/cancel/shutdown 送信で使われる。
export function encodeFrame(message: object): string {
  const line = JSON.stringify(message);
  if (Buffer.byteLength(line, 'utf8') + 1 > MAX_FRAME_BYTES) {
    throw new Error(`protocol frame exceeds ${MAX_FRAME_BYTES} bytes`);
  }
  return `${line}\n`;
}

export type FrameHandler = (frame: unknown) => void;
export type FrameErrorHandler = (error: Error) => void;

// 【補足】子プロセスのパイプから断片的に届くバイト列を改行で区切り、1 行ずつ JSON として
// パースして onFrame に渡すストリームデコーダ。
// - UTF-8 のマルチバイト文字がチャンク境界で分割されても壊れないよう StringDecoder を使う。
// - 不正な JSON や `type` 欠落、サイズ超過は例外にせず onError に通知する（ストリームは継続）。
// - kernel-manager.ts でカーネルの出力ストリームを読む際に生成される。
export class FrameDecoder {
  private buffer = '';
  private bufferedBytes = 0;
  private scanFrom = 0;
  private utf8 = new StringDecoder('utf8');

  constructor(
    private readonly onFrame: FrameHandler,
    private readonly onError: FrameErrorHandler,
  ) {}

  push(chunk: string | Buffer): void {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    this.bufferedBytes += bytes.length;
    // Where to begin scanning for the next newline. Normally the retained
    // buffer is a newline-free partial frame, so we can skip it. If a previous
    // drain was interrupted (a throwing frame handler), complete frames may
    // still be buffered and we must rescan from the start.
    //
    // 日本語
    // 次の改行をどこから探し始めるか。通常、保持しているバッファは改行を含まない
    // 途中までのフレームなので、その部分は読み飛ばせる。ただし前回の取り出し処理が
    // （フレームハンドラが例外を投げて）途中で中断された場合は、完全なフレームがまだ
    // バッファに残っている可能性があるため、先頭から探し直す必要がある。
    // 【補足】下の try/finally で、全フレームを処理し切れたら scanFrom を末尾に、例外で中断したら 0 に設定する。
    const searchFrom = this.scanFrom;
    this.buffer += this.utf8.write(bytes);

    let drained = false;
    try {
      let newlineIndex = this.buffer.indexOf('\n', searchFrom);
      while (newlineIndex !== -1) {
        const line = this.buffer.slice(0, newlineIndex);
        this.buffer = this.buffer.slice(newlineIndex + 1);
        const frameBytes = Buffer.byteLength(line, 'utf8') + 1;
        this.bufferedBytes = Math.max(0, this.bufferedBytes - frameBytes);
        if (frameBytes > MAX_FRAME_BYTES) {
          this.onError(
            new Error(`protocol frame exceeds ${MAX_FRAME_BYTES} bytes`),
          );
        } else if (line.trim().length > 0) {
          this.decodeLine(line);
        }
        newlineIndex = this.buffer.indexOf('\n');
      }
      drained = true;
    } finally {
      this.scanFrom = drained ? this.buffer.length : 0;
    }

    // 【補足】改行が来ないまま上限を超えた場合は、バッファとデコーダ状態をすべて捨てて
    // エラー通知する（メモリ枯渇の防止）。
    if (this.bufferedBytes > MAX_FRAME_BYTES) {
      this.buffer = '';
      this.bufferedBytes = 0;
      this.scanFrom = 0;
      this.utf8 = new StringDecoder('utf8');
      this.onError(
        new Error(
          `protocol stream exceeded ${MAX_FRAME_BYTES} bytes without a terminator`,
        ),
      );
    }
  }

  private decodeLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.onError(
        new Error(
          `undecodable protocol frame (${Buffer.byteLength(line, 'utf8')} bytes)`,
        ),
      );
      return;
    }
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof (parsed as { type?: unknown }).type !== 'string'
    ) {
      this.onError(new Error('protocol frame missing string "type"'));
      return;
    }
    this.onFrame(parsed);
  }
}
