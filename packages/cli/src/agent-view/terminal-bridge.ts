/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「入力ストリーム → PTY（疑似端末）」と「PTY の出力 → 出力ストリーム」を
// 双方向に中継する汎用ブリッジ。Agent View でワーカーセッションの端末にアタッチするときに使う。
// 主な呼び出し元（3 か所で、PTY 役のオブジェクトがそれぞれ異なる）:
// - ./supervisor-client.ts: ユーザーの端末（stdin/stdout）と supervisor へのソケットをつなぐ。
// - ./supervisor-process.ts: supervisor 側でクライアントのソケットとワーカーの PTY をつなぐ。
// - ./pty-host-process.ts: PTY ホストプロセス内で本物の PTY とつなぐ。
// 終了理由は 'stdin-ended'（入力が尽きた）か 'detached'（中断シグナル・書き込み失敗・出力エラー）。
// 出力側はバックプレッシャー（back-pressure）に対応し、stdout が詰まったら PTY を一時停止する。
import type { Readable, Writable } from 'node:stream';

// 【補足】端末で扱うバイト列の表現。Node の Buffer、素の Uint8Array、文字列（UTF-8 とみなす）のどれでもよい。
export type AgentViewTerminalBytes = Buffer | Uint8Array | string;

export interface AgentViewTerminalDisposable {
  dispose(): void;
}

export interface AgentViewTerminalSize {
  columns: number;
  rows: number;
}

// 【補足】ブリッジから見た PTY の最小インターフェース（ダックタイピング）。本物の node-pty でも、
// ソケットをラップしたものでもよい。pause/resume はバックプレッシャー制御用で、無ければ制御しない。
// onData の戻り値が Disposable なら、ブリッジ終了時に dispose() して購読を解除する。
export interface AgentViewTerminalPty {
  write(data: Buffer): Promise<void> | void;
  onData(
    callback: (data: AgentViewTerminalBytes) => void,
  ): AgentViewTerminalDisposable | void;
  resize?(size: AgentViewTerminalSize): Promise<void> | void;
  pause?(): void;
  resume?(): void;
}

export type AgentViewTerminalInput =
  | AsyncIterable<AgentViewTerminalBytes>
  | Readable;

export type AgentViewTerminalResizeSource = (
  callback: (size: AgentViewTerminalSize) => void,
) => AgentViewTerminalDisposable | void;

// 【補足】detachSignal が abort されるとブリッジを終了（デタッチ）する。onResize は端末サイズ変更の
// 通知元を登録する関数で、受け取ったサイズを pty.resize に転送する。
export interface AgentViewTerminalBridgeOptions {
  stdin: AgentViewTerminalInput;
  stdout: Writable;
  pty: AgentViewTerminalPty;
  detachSignal?: AbortSignal;
  onResize?: AgentViewTerminalResizeSource;
}

export interface AgentViewTerminalBridgeResult {
  reason: 'stdin-ended' | 'detached';
}

// 【補足】ブリッジ本体。手順:
// 1. 内部用 AbortController（bridgeAbort）を作り、外部の detachSignal と stdout のエラーをここに集約する。
// 2. PTY の出力（onData）を受けるたびに、outputWrites の Promise チェーンにつないで順番に stdout へ書く
//    （チャンクの順序を保つための直列化。書き込み失敗でブリッジ全体を中断）。
// 3. リサイズ通知を PTY に転送する（失敗は無視）。
// 4. 入力を PTY へ流すループ（pumpInputToPty）が終わるまで待ち、未完了の出力書き込みも待ってから結果を返す。
// finally では必ず中断・リスナー解除・Disposable の破棄を行い、1 つの dispose 失敗で残りの後片付けを止めない。
export async function bridgeAgentViewTerminal(
  options: AgentViewTerminalBridgeOptions,
): Promise<AgentViewTerminalBridgeResult> {
  const disposables: AgentViewTerminalDisposable[] = [];
  const bridgeAbort = new AbortController();
  const onDetach = () => bridgeAbort.abort();
  const onStdoutError = () => bridgeAbort.abort();
  let outputWrites = Promise.resolve();

  try {
    if (options.detachSignal?.aborted) {
      bridgeAbort.abort();
    } else {
      options.detachSignal?.addEventListener('abort', onDetach, { once: true });
    }
    options.stdout.on('error', onStdoutError);
    const dataDisposable = options.pty.onData((data) => {
      if (bridgeAbort.signal.aborted) return;
      outputWrites = outputWrites
        .then(() =>
          writeWithBackpressure(
            options.stdout,
            options.pty,
            toBuffer(data),
            bridgeAbort.signal,
          ),
        )
        .catch(() => {
          bridgeAbort.abort();
        });
    });
    if (dataDisposable) {
      disposables.push(dataDisposable);
    }

    const resizeDisposable = options.onResize?.((size) => {
      if (bridgeAbort.signal.aborted) return;
      void Promise.resolve(options.pty.resize?.(size)).catch(() => {});
    });
    if (resizeDisposable) {
      disposables.push(resizeDisposable);
    }

    const reason = await pumpInputToPty(
      options.stdin,
      options.pty,
      bridgeAbort.signal,
    );
    await outputWrites;
    return { reason };
  } finally {
    bridgeAbort.abort();
    await outputWrites;
    options.detachSignal?.removeEventListener('abort', onDetach);
    options.stdout.removeListener('error', onStdoutError);
    for (const disposable of disposables.splice(0)) {
      try {
        disposable.dispose();
      } catch {
        // Keep tearing down the rest of the bridge.
        //
        // 日本語
        // ブリッジの残りの部分も引き続き後片付けする。
      }
    }
  }
}

// 【補足】入力ストリームを 1 チャンクずつ読み、PTY に書き込むループ。
// - 入力終了（done）→ 'stdin-ended'。
// - 中断シグナル、または PTY への書き込み失敗 → 'detached'。
// finally でイテレーターの return() を呼んで後始末する。デタッチ時は return() の完了を待たない
// （読み取り待ちで止まっている入力が、デタッチ処理を巻き込んで固まらないように）。
async function pumpInputToPty(
  stdin: AgentViewTerminalInput,
  pty: AgentViewTerminalPty,
  detachSignal: AbortSignal | undefined,
): Promise<AgentViewTerminalBridgeResult['reason']> {
  const iterator = createInputIterator(stdin);
  let detached = false;

  try {
    while (!detachSignal?.aborted) {
      const next = await nextInputChunk(iterator, detachSignal);
      if (next === 'detached') {
        detached = true;
        return 'detached';
      }
      if (next.done) {
        return 'stdin-ended';
      }
      try {
        await pty.write(toBuffer(next.value));
      } catch {
        detached = true;
        return 'detached';
      }
    }
    detached = true;
    return 'detached';
  } finally {
    const returned = iterator.return?.();
    if (detached) {
      void returned?.catch(() => {});
    } else {
      await returned;
    }
  }
}

// 【補足】入力から非同期イテレーター（AsyncIterator、Java の Iterator の非同期版）を作る。
// Node の Readable なら iterator({ destroyOnReturn: false }) を使い、ループを抜けても
// stdin 自体を破棄しない（デタッチ後もユーザーの端末入力を使い続けられるようにするため）。
// それ以外は標準の Symbol.asyncIterator を使う。
function createInputIterator(
  stdin: AgentViewTerminalInput,
): AsyncIterator<AgentViewTerminalBytes> {
  const readableIterator = (
    stdin as Readable & {
      iterator?: (options?: {
        destroyOnReturn?: boolean;
      }) => AsyncIterableIterator<AgentViewTerminalBytes>;
    }
  ).iterator;
  if (typeof readableIterator === 'function') {
    return readableIterator.call(stdin, { destroyOnReturn: false });
  }
  return (stdin as AsyncIterable<AgentViewTerminalBytes>)[
    Symbol.asyncIterator
  ]();
}

// 【補足】次の入力チャンクを待つが、中断シグナルが先に来たら 'detached' を返して待ちを打ち切る。
// iterator.next() はキャンセルできないため、中断側と完了側を競わせ、決着後にリスナーを外す。
async function nextInputChunk(
  iterator: AsyncIterator<AgentViewTerminalBytes>,
  detachSignal: AbortSignal | undefined,
): Promise<IteratorResult<AgentViewTerminalBytes> | 'detached'> {
  const next = iterator.next();
  if (!detachSignal) return next;
  if (detachSignal.aborted) return 'detached';

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      resolve('detached');
    };
    detachSignal.addEventListener('abort', onAbort, {
      once: true,
    });
    void next.then(
      (value) => {
        detachSignal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        detachSignal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function toBuffer(data: AgentViewTerminalBytes): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

// 【補足】バックプレッシャー（back-pressure）対応の書き込み。
// 1. stdout.write() が false（内部バッファが上限超え）を返したら pty.pause() で PTY の出力を止める。
// 2. 書き込み完了コールバックで、まだ 'drain'（バッファが空いた通知）待ちが必要なら drain か中断まで待つ。
// 3. 完了時（finish）に、止めていた PTY を resume() で再開する。settled で二重決着を防ぐ。
// これにより、遅い端末に大量出力が来てもメモリにバッファが溜まり続けない。
function writeWithBackpressure(
  stdout: Writable,
  pty: AgentViewTerminalPty,
  data: Buffer,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let paused = false;
    let settled = false;

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (paused) pty.resume?.();
      if (error) reject(error);
      else resolve();
    };

    const canContinue = stdout.write(data, (error?: Error | null) => {
      if (error) {
        finish(error);
        return;
      }
      if (paused && stdout.writableNeedDrain && !signal.aborted) {
        const onDrain = () => {
          stdout.removeListener('drain', onDrain);
          signal.removeEventListener('abort', onAbort);
          finish();
        };
        const onAbort = () => {
          stdout.removeListener('drain', onDrain);
          finish();
        };
        stdout.once('drain', onDrain);
        signal.addEventListener('abort', onAbort, { once: true });
      } else {
        finish();
      }
    });

    if (!canContinue && !signal.aborted) {
      paused = true;
      pty.pause?.();
    }
  });
}
