/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CodeMode スクリプト 1 本を隔離 Worker 上で実行する「ホスト側ランタイム」。
// - QuickJS の WASM（quickjs-wasi）を一度だけコンパイルし、workers.ts のプールから Worker を取得して
//   'start' メッセージでコードを送る。Worker 側の実装は worker.ts。
// - Worker から来る call / discover / imageFile / output / image / received / done メッセージを
//   検証・処理し、各種予算（呼び出し回数、出力量、結果サイズ、画像、探索回数、実行時間）を
//   ホスト側で強制する（ゲストの自己申告は信用しない）。
// - 子ツールの実行は ScriptHost（host.ts の CodeModeHost）へ委譲する。
// - 主な呼び出し元: tools/code-mode.ts の execute()（ScriptRuntime.shared().execute(...)）。
import type { Worker } from 'node:worker_threads';
import { AsyncLocalStorage } from 'node:async_hooks';
import { loadWasmBinary } from '../utils/fileUtils.js';
import { runLogger } from '../utils/runLogger.js';
import { READ_FILE_TOOL_NAME } from '../tools/tool-names.js';
import { StoreRestoreError } from './store.js';
import {
  ScriptWorkers,
  WorkerWaitTimeoutError,
  type ScriptWorkerOptions,
} from './workers.js';
import {
  SCRIPT_IMAGE_TYPES,
  SCRIPT_LIMIT_ERRORS,
  SCRIPT_LIMITS,
  SCRIPT_RESULT_TOO_LARGE_ERROR,
  WORKER_DONE_STATUSES,
  ScriptToolError,
  emptyDiscoveryResult,
  isScriptDiscoveryRequest,
  type HostMessage,
  type JsonObject,
  type JsonValue,
  type ScriptHost,
  type ScriptImage,
  type ScriptLimitKind,
  type ScriptPendingCall,
  type ScriptRequest,
  type ScriptResult,
  type ScriptStartMessage,
  type WorkerMessage,
  type ToolDiscoveryResult,
} from './types.js';

// Replaced by bundle/binary builds; Node packages use the adjacent compiled file.
// バンドル/バイナリビルドでは置換される。Node パッケージでは隣にあるコンパイル済みファイルを使う。
// 【補足】`declare const` は「実行時にどこかで定義される」と TS に伝えるだけの宣言。ビルド時の
// define で文字列に置換され、未置換なら typeof が 'undefined' になる。
declare const __CODE_MODE_WORKER__: 'embedded' | 'bundled' | undefined;
let compiledWasm: Promise<WebAssembly.Module> | undefined;

// 【補足】Worker スクリプトの場所を決める。'embedded'（単一バイナリ）、'bundled'（バンドル版の
// codemode-worker.mjs）、未置換（開発時: .ts から実行中なら worker.ts、ビルド後なら worker.js）。
function defaultWorkerUrl(): string | URL {
  return typeof __CODE_MODE_WORKER__ !== 'undefined'
    ? __CODE_MODE_WORKER__ === 'embedded'
      ? './core/src/codemode/worker.js'
      : new URL('./codemode-worker.mjs', import.meta.url)
    : new URL(
        import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js',
        import.meta.url,
      );
}

// 【補足】QuickJS の WASM バイナリを読み込んでコンパイルし、結果の Promise をキャッシュする。
// 失敗時はキャッシュを消して次回に再試行できるようにする。
async function compileWasm(): Promise<WebAssembly.Module> {
  compiledWasm ??= loadWasmBinary(
    () =>
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-ignore resolved by the existing wasm-binary build plugin
      import('quickjs-wasi/quickjs.wasm?binary'),
    'quickjs-wasi/quickjs.wasm',
  )
    .then((bytes) => WebAssembly.compile(bytes as Uint8Array<ArrayBuffer>))
    .catch((error: unknown) => {
      compiledWasm = undefined;
      throw error;
    });
  return compiledWasm;
}

// 【補足】プロセス全体で共有するランタイム（シングルトン）。ScriptRuntime.shared() で遅延生成。
let sharedRuntime: ScriptRuntime | undefined;

export class ScriptRuntime {
  private readonly workers: ScriptWorkers;

  /**
   * With `prewarm`, one idle worker with a fresh VM waits for the next script.
   * It is used once and replaced, so isolation stays per execution.
   *
   * 日本語
   * `prewarm` を指定すると、新しい VM を持つ待機 Worker が 1 つ次のスクリプトを待つ。
   * それは 1 回だけ使われて入れ替わるので、実行ごとの隔離は保たれる。
   */
  constructor(
    workerUrl: string | URL = defaultWorkerUrl(),
    options: ScriptWorkerOptions = {},
  ) {
    this.workers = new ScriptWorkers(workerUrl, options);
  }

  static shared(): ScriptRuntime {
    return (sharedRuntime ??= new ScriptRuntime(defaultWorkerUrl(), {
      prewarm: true,
    }));
  }

  // 【補足】スクリプトを 1 本実行し、結果（ScriptResult）を返す。例外は投げず、失敗も
  // status 付きの結果として resolve する設計。全体の流れ:
  // 1. 中断済みなら即 cancelled。
  // 2. タイマー（実行予算）を開始。承認待ちの間は subscribeApprovalWait で一時停止する。
  // 3. WASM コンパイル → Worker 取得と、store スナップショット復元を並行で行う。
  // 4. 両方揃ったら Worker に 'start' を送る。
  // 5. Worker からのメッセージを onMessage で処理し、'done' や予算超過・中断・異常で finish()。
  // finish() は一度だけ実行され（stopped フラグ）、後片付けと Promise の resolve を行う。
  async execute(
    request: ScriptRequest,
    host: ScriptHost,
  ): Promise<ScriptResult> {
    const output: string[] = [];
    if (request.signal.aborted) return { status: 'cancelled', output };
    // A prewarmed or queued worker can be created under another turn's ALS.
    // Capture this execution before acquisition and restore it for host callbacks.
    // 事前ウォームアップ済みや待ち行列経由の Worker は、別ターンの ALS（AsyncLocalStorage）の
    // 下で作られている可能性がある。取得前にこの実行のコンテキストを捕捉し、ホスト側コールバックで復元する。
    // 【補足】AsyncLocalStorage は非同期処理をまたいで値を引き継ぐ仕組み（Java の ThreadLocal に近い）。
    // Worker のイベントハンドラは生成時のコンテキストで動くため、明示的に戻す必要がある。
    const runInExecutionContext = AsyncLocalStorage.snapshot();
    const { timeoutMs } = request;
    // 【補足】interrupt: Worker と共有するメモリ（SharedArrayBuffer）。ホストが Atomics.store で 1 を
    // 書くと、Worker 内の VM が割り込みフラグとして検知して実行を止める（同期ループ中でも止められる）。
    // acquisition: Worker 取得待ちを取り消すためのコントローラ。
    // pending: ホストで実行中の呼び出し ID。inTransit: 結果を VM に送ったが受領確認待ちの値。
    const interrupt = new Int32Array(new SharedArrayBuffer(4));
    const acquisition = new AbortController();
    let worker: Worker | undefined;
    let stopped = false;
    let outputBytes = 0;
    let resultBytes = 0;
    let imageBytes = 0;
    const images: ScriptImage[] = [];
    const callNames = new Map<number, string>();
    const pending = new Set<number>();
    const inTransit = new Map<number, JsonValue>();
    // 【補足】VM に届かなかった結果をホスト側で無効化する（host.discardResult。例えば記録済みの
    // 結果を「スクリプトは受け取っていない」扱いにする）。失敗してもログのみ。
    const discard = (value: JsonValue) => {
      try {
        host.discardResult?.(value);
      } catch (error) {
        runLogger.warn('[CodeMode] Result invalidation failed', error);
      }
    };
    const discardCall = (id: number) => {
      if (!inTransit.has(id)) return;
      const value = inTransit.get(id)!;
      inTransit.delete(id);
      discard(value);
    };
    // 【補足】names: このスクリプトが呼んでよいツール名の集合（開始時点で固定）。
    const names = new Set(request.tools);
    let lookups = 0;
    return new Promise<ScriptResult>((resolve) => {
      // 【補足】終了処理（1 回だけ）。未決着の呼び出し一覧（pendingCalls）を作り、タイマー・購読・
      // リスナーを解除、取得待ちを中止し、割り込みフラグを立てて Worker を停止し、
      // 受領確認待ちの値を破棄してから結果を resolve する。
      const finish = (
        result: Omit<ScriptResult, 'output'>,
        workerPendingIds: readonly number[] = [],
      ) => {
        if (stopped) return;
        stopped = true;
        const pendingCalls: ScriptPendingCall[] = [];
        for (const id of new Set([
          ...pending,
          ...inTransit.keys(),
          ...workerPendingIds,
        ])) {
          const name = callNames.get(id);
          if (name !== undefined)
            pendingCalls.push({
              id,
              name,
              phase: pending.has(id) ? 'executing' : 'awaiting_delivery',
            });
        }
        clearTimeout(timer);
        unsubscribe?.();
        request.signal.removeEventListener('abort', abort);
        acquisition.abort();
        Atomics.store(interrupt, 0, 1);
        // Interrupt is necessary on runtimes where terminate waits for WASM.
        // terminate が WASM の実行終了を待ってしまうランタイムでは、割り込みが必要。
        if (worker) this.workers.stop(worker);
        for (const id of inTransit.keys()) discardCall(id);
        resolve({
          ...result,
          output,
          ...(images.length ? { images } : {}),
          ...(pendingCalls.length ? { pendingCalls } : {}),
        });
      };
      const transportError = (error: string) =>
        finish({ status: 'error', errorKind: 'runtime_transport', error });
      const exceeded = (limitKind: ScriptLimitKind) =>
        finish({
          status: 'limit',
          error: SCRIPT_LIMIT_ERRORS[limitKind],
          limitKind,
        });
      /** Charges text against the output budget; false once the budget is spent. （テキストを出力予算に計上する。予算を使い切ったら false） */
      const charge = (text: string): boolean => {
        outputBytes += Buffer.byteLength(text);
        if (outputBytes > SCRIPT_LIMITS.outputBytes) {
          exceeded('output');
          return false;
        }
        return true;
      };
      const abort = () => finish({ status: 'cancelled' });
      // 【補足】出力 1 件を追加する（バイト数と件数の両方の上限を確認）。onOutput でセルへも流す。
      const print = (text: string): boolean => {
        if (!charge(text)) return false;
        if (output.length >= SCRIPT_LIMITS.outputItems) {
          exceeded('output');
          return false;
        }
        output.push(text);
        request.onOutput?.(text);
        return true;
      };
      /** Admits an image within the cell's budgets; its marker keeps its position among text outputs. （セルの予算内で画像を受け入れる。目印の行がテキスト出力の中での位置を保つ） */
      const show = (image: ScriptImage): boolean => {
        imageBytes += image.data.length;
        if (
          images.length >= SCRIPT_LIMITS.images ||
          imageBytes > SCRIPT_LIMITS.imageBytes
        ) {
          exceeded('images');
          return false;
        }
        images.push(image);
        request.onImage?.(image);
        return print(`[image ${images.length}: ${image.mimeType}]`);
      };
      /** Registers a worker call id; false once the call budget is spent. （Worker の呼び出し ID を登録する。呼び出し予算を使い切ったら false） */
      const admit = (id: number, name: string): boolean => {
        callNames.set(id, name);
        pending.add(id);
        if (callNames.size > SCRIPT_LIMITS.calls) {
          exceeded('calls');
          return false;
        }
        return true;
      };
      // While child calls are only being authorized and none is executing, the
      // script budget pauses; the worker's own guard catches a VM spinning meanwhile.
      // 子呼び出しが権限確認中だけで実行中のものが無い間は、スクリプトの予算を一時停止する。
      // その間に VM が空回りしても、Worker 自身のガード（maxSyncMs）が検出する。
      // 【補足】人間の承認待ちで 30 分の予算を消費しないための仕組み。remaining に残り時間を
      // 保存し、承認待ちが終わったら arm() で再開する。
      let remaining = timeoutMs;
      let resumedAt = Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expire = () =>
        finish({
          status: 'timeout',
          error:
            worker === undefined
              ? `Script timed out: CodeMode execution budget of ${timeoutMs} ms exhausted while waiting for a free worker. Retry after the other scripts finish.`
              : `Script timed out: CodeMode execution budget of ${timeoutMs} ms exhausted. ` +
                'Child tool timeouts do not extend this budget. ' +
                (request.directTools?.includes('Bash')
                  ? 'For longer commands, call Bash directly outside CodeMode or split the work.'
                  : 'Split the work into shorter calls.'),
        });
      const arm = () => {
        resumedAt = Date.now();
        timer = setTimeout(expire, remaining);
      };
      arm();
      const unsubscribe = host.subscribeApprovalWait?.((waiting) => {
        if (stopped) return;
        if (waiting && timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
          remaining = Math.max(1, remaining - (Date.now() - resumedAt));
        } else if (!waiting && timer === undefined) arm();
      });
      request.signal.addEventListener('abort', abort, { once: true });
      // 【補足】呼び出し id の決着（成功/失敗）を Worker へ送る。累積結果サイズの上限もここで確認する。
      const settle = (id: number, ok: boolean, payload: string) => {
        if (stopped || !pending.delete(id)) return;
        resultBytes += Buffer.byteLength(payload);
        if (resultBytes > SCRIPT_LIMITS.totalResultBytes) {
          exceeded('result');
          return;
        }
        const message: HostMessage = { type: 'settle', id, ok, payload };
        try {
          worker?.postMessage(message);
        } catch {
          transportError('Script worker disconnected');
        }
      };
      // 【補足】呼び出しを失敗として決着させる。ScriptToolError ならその failure を、それ以外は
      // kind: 'execution' の失敗にして、メッセージは 4000 文字までに切る。
      const reject = (id: number, name: string, error: unknown) => {
        discardCall(id);
        const failure =
          error instanceof ScriptToolError
            ? error.failure
            : {
                kind: 'execution',
                toolName: name,
                message:
                  error instanceof Error ? error.message : 'Tool call failed',
              };
        settle(
          id,
          false,
          JSON.stringify({
            ...failure,
            message: failure.message.slice(0, 4000),
          }),
        );
      };
      /** Hands a host value to the script as the resolution of call `id`. （ホスト側の値を、呼び出し `id` の解決値としてスクリプトへ渡す） */
      const deliver = (id: number, value: JsonValue) => {
        inTransit.set(id, value);
        const payload = JSON.stringify(value);
        if (payload === undefined) throw new Error('Tool result must be JSON');
        const payloadBytes = Buffer.byteLength(payload);
        if (payloadBytes > SCRIPT_LIMITS.resultBytes) {
          // Charged despite the rejection, so a script looping on caught
          // errors still reaches the cumulative limit.
          // 拒否しても計上はする。そうすれば、エラーを catch してループし続けるスクリプトも
          // いずれ累積上限に達する。
          resultBytes += payloadBytes;
          throw new Error(SCRIPT_RESULT_TOO_LARGE_ERROR);
        }
        settle(id, true, payload);
      };
      // 【補足】Worker からのメッセージ処理。Worker（ゲスト）は信頼しない前提で、型や ID の
      // 妥当性（正の安全な整数、重複なし等）を逐一検証し、不正なら transportError で終了する。
      const onMessage = (message: WorkerMessage) => {
        if (stopped) return;
        if (!message || typeof message !== 'object') {
          transportError('Invalid worker message');
          return;
        }
        if (message.type === 'output' && typeof message.text === 'string') {
          print(message.text);
        } else if (message.type === 'image') {
          if (
            typeof message.data !== 'string' ||
            !SCRIPT_IMAGE_TYPES.includes(message.mimeType)
          ) {
            transportError('Invalid image message');
            return;
          }
          show({ mimeType: message.mimeType, data: message.data });
        } else if (
          message.type === 'imageFile' &&
          Number.isSafeInteger(message.id) &&
          message.id > 0 &&
          typeof message.path === 'string' &&
          !callNames.has(message.id)
        ) {
          if (!admit(message.id, READ_FILE_TOOL_NAME)) return;
          void (async () => {
            try {
              if (!host.readImage)
                throw new Error('Image files are not available to this script');
              const image = await host.readImage(message.path);
              if (stopped) return;
              // Bytes stay on the host; the script only gets null, so the result byte limit never applies.
              // 画像のバイト列はホストに留まり、スクリプトは null だけを受け取る。だから結果バイト上限は適用されない。
              if (!show(image)) return;
              deliver(message.id, null);
            } catch (error) {
              reject(message.id, READ_FILE_TOOL_NAME, error);
            }
          })();
        } else if (
          message.type === 'discover' &&
          Number.isSafeInteger(message.id) &&
          isScriptDiscoveryRequest(message.request)
        ) {
          if (++lookups > SCRIPT_LIMITS.lookups) {
            exceeded('lookups');
            return;
          }
          const { request: lookup } = message;
          let result: ToolDiscoveryResult | undefined;
          try {
            result = host.discover?.(lookup);
          } catch (error) {
            runLogger.warn('[CodeMode] Tool discovery failed', error);
          }
          result ??= emptyDiscoveryResult(lookup);
          try {
            worker?.postMessage({
              type: 'discovered',
              id: message.id,
              result,
            } satisfies HostMessage);
          } catch {
            transportError('Script worker disconnected');
          }
        } else if (
          message.type === 'received' &&
          inTransit.delete(message.id)
        ) {
          // The VM parsed the value and resolved its Promise. A successful post
          // alone does not prove this when cancellation races worker execution.
          // VM が値をパースして Promise を解決した。取り消しと Worker 実行が競合する場合、
          // postMessage が成功しただけではこれを証明できない（だから受領確認を待つ）。
        } else if (message.type === 'done') {
          if (!WORKER_DONE_STATUSES.includes(message.status)) {
            transportError('Invalid worker status');
            return;
          }
          const workerPendingIds = message.pendingCallIds ?? [];
          if (
            !Array.isArray(workerPendingIds) ||
            workerPendingIds.length > SCRIPT_LIMITS.calls ||
            !workerPendingIds.every((id) => callNames.has(id))
          ) {
            transportError('Invalid worker pending calls');
            return;
          }
          // The guest already charged the return value, but host-side budgets
          // never trust a guest-reported size.
          // ゲストは既に return 値を計上済みだが、ホスト側の予算はゲストが申告するサイズを決して信用しない。
          // 【補足】以下で、completed なのに未決着の呼び出しが残っていれば incomplete に変える。
          let returnValue: string | undefined;
          if (
            message.status === 'completed' &&
            typeof message.returnValue === 'string'
          ) {
            if (!charge(message.returnValue)) return;
            returnValue = message.returnValue;
          }
          finish(
            message.status === 'completed' &&
              (pending.size > 0 ||
                inTransit.size > 0 ||
                workerPendingIds.length > 0)
              ? {
                  status: 'incomplete',
                  error: 'Script returned with pending tool calls',
                }
              : {
                  status: message.status,
                  ...(message.errorKind
                    ? { errorKind: message.errorKind }
                    : {}),
                  ...(message.status === 'limit' && message.limitKind
                    ? { limitKind: message.limitKind }
                    : {}),
                  ...(message.status === 'completed' &&
                  message.storeWrites?.length
                    ? { storeWrites: message.storeWrites }
                    : {}),
                  ...(returnValue === undefined ? {} : { returnValue }),
                  ...(typeof message.error === 'string'
                    ? { error: message.error.slice(0, 4000) }
                    : {}),
                },
            workerPendingIds,
          );
        } else if (
          message.type === 'call' &&
          Number.isSafeInteger(message.id) &&
          message.id > 0 &&
          typeof message.name === 'string' &&
          typeof message.args === 'string' &&
          !callNames.has(message.id)
        ) {
          // 【補足】子ツール呼び出し: 許可されたツール名か・引数サイズ・JSON オブジェクトかを
          // 確認してから host.call() で実行し、結果を deliver() で VM へ返す。
          // 停止後に結果が届いた場合は VM へ渡さず discard する。
          if (!admit(message.id, message.name)) return;
          void (async () => {
            try {
              if (!names.has(message.name))
                throw new Error('Tool is not available to this script');
              if (message.argumentError !== undefined)
                throw new Error('Tool arguments exceed the byte limit');
              if (Buffer.byteLength(message.args) > SCRIPT_LIMITS.argumentBytes)
                throw new Error('Tool arguments exceed the byte limit');
              const args: unknown = JSON.parse(message.args);
              if (!args || typeof args !== 'object' || Array.isArray(args))
                throw new Error('Tool arguments must be a JSON object');
              const value = await host.call(message.name, args as JsonObject);
              if (stopped) {
                discard(value);
                return;
              }
              deliver(message.id, value);
            } catch (error) {
              reject(message.id, message.name, error);
            }
          })();
        } else transportError('Invalid or duplicate worker message');
      };
      // Restoring the store reads the transcript; it overlaps with worker warm-up.
      // store の復元はトランスクリプトを読む処理なので、Worker のウォームアップと並行させる。
      const acquiring = compileWasm()
        .then((wasm) => this.workers.acquire(wasm, acquisition.signal))
        .then((acquired) => {
          worker = acquired;
          if (stopped) {
            this.workers.stop(acquired);
            return acquired;
          }
          // Own the worker immediately, even while store restoration is pending.
          // store の復元がまだ終わっていなくても、取得した Worker はすぐに自分の管理下に置く。
          acquired.on('message', (message: WorkerMessage) =>
            runInExecutionContext(onMessage, message),
          );
          acquired.on('error', (error) =>
            runInExecutionContext(
              transportError,
              `Script worker failed: ${error.message.slice(0, 2000)}`,
            ),
          );
          acquired.on('exit', () =>
            runInExecutionContext(
              transportError,
              'Script worker exited before completion',
            ),
          );
          return acquired;
        });
      void (async () => {
        try {
          // 【補足】StoreRestoreError だけは「store 無しで続行」（storeError を VM に伝え、load/store を
          // 無効化）とし、それ以外の例外は下の catch で runtime_start エラーにする。
          const restoring = Promise.resolve()
            .then(() => host.storeSnapshot?.())
            .then(
              (snapshot) => ({ snapshot, error: undefined }),
              (error: unknown) => {
                if (!(error instanceof StoreRestoreError)) throw error;
                return { snapshot: undefined, error: error.message };
              },
            );
          const [store, acquired] = await Promise.all([restoring, acquiring]);
          if (stopped) return;
          const start: ScriptStartMessage = {
            type: 'start',
            code: request.code,
            tools: request.tools,
            directTools: request.directTools,
            toolCatalog: request.toolCatalog,
            storeSnapshot: store.snapshot,
            storeError: store.error,
            interrupt: interrupt.buffer as SharedArrayBuffer,
          };
          acquired.postMessage(start);
        } catch (error) {
          if (error instanceof WorkerWaitTimeoutError) {
            finish({ status: 'timeout', error: error.message });
            return;
          }
          finish({
            status: 'error',
            errorKind: 'runtime_start',
            error: `Unable to start the isolated script runtime: ${error instanceof Error ? error.message.slice(0, 2000) : 'unknown error'}`,
          });
        }
      })();
    });
  }
}
