/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CodeMode の Worker スレッド本体（ゲスト側）。
// - QuickJS（quickjs-wasi の WASM 版 JS エンジン）で VM を作り、prelude.ts の API を組み込んでから
//   モデルが書いたコードを `(async () => { <code> })()` として実行する。
// - VM 内からの bridge 呼び出しを検証して WorkerMessage としてホスト（runtime.ts）へ送り、
//   ホストからの HostMessage（start / settle / discovered）を VM に反映する。
// - メモリ上限、同期実行時間の上限（maxSyncMs）、割り込み（SharedArrayBuffer）、出力・画像・呼び出し
//   回数の上限をゲスト側でも強制する（ホスト側でも再確認される二重チェック）。
// - 起動: runtime.ts / workers.ts が new Worker(このファイルの URL) で生成する。
import { parentPort, workerData } from 'node:worker_threads';
import { JSException, MAX_STACK_SIZE, QuickJS } from 'quickjs-wasi';
import { PRELUDE_SOURCE } from './prelude.js';
import {
  SCRIPT_IMAGE_TYPES,
  SCRIPT_LIMIT_ERRORS,
  SCRIPT_LIMITS,
  isScriptDiscoveryRequest,
  type HostMessage,
  type ScriptStartMessage,
  type ScriptStatus,
  type ScriptErrorKind,
  type ScriptLimitKind,
  type StoreWrite,
  type ScriptWorkerData,
  type WorkerMessage,
} from './types.js';

// 【補足】エラーメッセージに「スクリプト中の行・列とその行のソース」を付け足す。
function locate(
  message: string,
  stack: string | undefined,
  code: string,
): string {
  // Only guest source locations belong in diagnostics, never the host stack.
  // Helper frames such as assert() live in the prelude; use the first guest frame.
  // 診断に載せるのはゲストのソース位置だけで、ホストのスタックは決して載せない。
  // assert() などのヘルパーのフレームはプレリュード内にあるので、最初のゲストフレーム（codemode.js）を使う。
  const location = stack?.match(/[\s(]codemode\.js:(\d+):(\d+)/);
  if (!location) return message;
  // The async wrapper occupies one line before the submitted function body.
  // async ラッパーが送られた関数本体の前に 1 行を占めるので、行番号を 1 つずらす。
  const line = Number(location[1]) - 1;
  const source = code.split(/\r\n|[\n\r\u2028\u2029]/)[line - 1];
  if (source === undefined) return message;
  return `${message}\nat code:${line}:${location[2]}\n${source.slice(0, 500)}`;
}

// 【補足】VM の例外（JSException）なら「名前: メッセージ + 位置」、それ以外はメッセージのみ。
function describeScriptError(error: unknown, code: string): string {
  if (!(error instanceof JSException))
    return error instanceof Error ? error.message : 'Script failed';
  return locate(`${error.name}: ${error.message}`, error.stack, code);
}

// 【補足】Worker のメイン処理。VM の生成 → メッセージ待ち → start で実行 → done 送信、の流れ。
async function main(data: ScriptWorkerData): Promise<void> {
  let interrupt: Int32Array | undefined;
  let finished = false;
  let trackRejection: ReturnType<QuickJS['newFunction']> | undefined;
  let outputBytes = 0;
  let outputItems = 0;
  let imageCount = 0;
  let imageBytes = 0;
  let sequence = 0;
  let code = '';
  let started = false;
  let returnValue: string | undefined;
  const maxSyncMs = data.maxSyncMs ?? SCRIPT_LIMITS.maxSyncMs;
  /** When the host last handed control to the guest; the interrupt handler measures from here. （ホストが最後にゲストへ制御を渡した時刻。割り込みハンドラはここからの経過時間を測る） */
  let entered = performance.now();
  // 【補足】seen: 使用済みの呼び出し id。pending: ホストの結果待ちの id。names: 呼び出し可能なツール名。
  // lookups: 回答待ちの探索 id。
  const seen = new Set<number>();
  const pending = new Set<number>();
  const names = new Set<string>();
  const lookups = new Set<number>();
  let lookupSequence = 0;
  /** Accepts a call id the guest announced with 'attempt' and has not used yet. （ゲストが 'attempt' で予告し、まだ使っていない呼び出し id だけを受け入れる） */
  const claim = (id: number): boolean => {
    if (!Number.isSafeInteger(id) || id < 1 || id > sequence || seen.has(id))
      return false;
    seen.add(id);
    pending.add(id);
    return true;
  };
  const post = (message: WorkerMessage) => parentPort?.postMessage(message);
  interface FinishOptions {
    errorKind?: ScriptErrorKind;
    limitKind?: ScriptLimitKind;
    storeWrites?: StoreWrite[];
  }
  // 【補足】終了を 1 回だけホストへ通知する（'done' メッセージ）。cancelled / timeout は
  // ここでは使わない（Exclude で型から除外。timeout は割り込みハンドラが直接送る）。
  const finish = (
    status: Exclude<ScriptStatus, 'cancelled' | 'timeout'>,
    error?: string,
    options: FinishOptions = {},
  ) => {
    if (finished) return;
    finished = true;
    post({
      type: 'done',
      status,
      ...(options.errorKind ? { errorKind: options.errorKind } : {}),
      ...(options.limitKind ? { limitKind: options.limitKind } : {}),
      ...(options.storeWrites?.length
        ? { storeWrites: options.storeWrites }
        : {}),
      ...(error === undefined ? {} : { error: error.slice(0, 4000) }),
      ...(pending.size ? { pendingCallIds: [...pending] } : {}),
      ...(returnValue !== undefined && status === 'completed'
        ? { returnValue }
        : {}),
    });
  };
  // Attach before the first await: a prewarmed worker may receive its start
  // message while the VM is still being created.
  // 最初の await より前にリスナーを付ける: 事前ウォームアップ中の Worker は、VM を作成している
  // 最中に start メッセージを受け取ることがある。
  // 【補足】準備完了（ready）までは early に溜め、VM 作成後にまとめて処理する。
  const early: HostMessage[] = [];
  let ready = false;
  parentPort?.on('message', (message: HostMessage) => {
    if (ready) handleHostMessage(message);
    else early.push(message);
  });
  const vm = await QuickJS.create({
    wasm: data.wasm,
    memoryLimit: SCRIPT_LIMITS.memoryBytes,
    maxStackSize: MAX_STACK_SIZE,
    // 【補足】QuickJS が実行中に定期的に呼ぶ割り込みハンドラ。true を返すと実行を中断する。
    // 終了済み・ホストからの割り込みフラグ・同期実行時間超過のいずれかで中断する。
    interruptHandler: () => {
      if (finished) return true;
      if (interrupt !== undefined && Atomics.load(interrupt, 0) !== 0) return true;
      // Only runs while guest code executes, so idle awaits never trip it.
      // ゲストのコードが実行中のときだけ呼ばれるので、待機中の await で発動することはない。
      if (performance.now() - entered <= maxSyncMs) return false;
      finished = true;
      post({
        type: 'done',
        status: 'timeout',
        error: `Uninterrupted JavaScript exceeded ${maxSyncMs / 1000} seconds. Time spent waiting for tools is excluded. Split long computations across scripts.`,
        ...(pending.size ? { pendingCallIds: [...pending] } : {}),
      });
      return true;
    },
    onUnhandledRejection: (promise, reason, handled) => {
      if (trackRejection)
        vm.withScope(() =>
          vm.callFunction(
            trackRejection!,
            vm.undefined,
            promise,
            reason,
            handled ? vm.true : vm.false,
          ),
        );
    },
    // Never forward engine diagnostics to the CLI terminal.
    // エンジンの診断出力を CLI の端末へ決して転送しない。
    // 【補足】WASI の fd_write（stdout/stderr への書き込み）を「書いたことにして捨てる」実装に差し替える。
    wasi: (memory) => ({
      fd_write: (_fd, iovs, count, written) => {
        const view = new DataView(memory.buffer);
        let size = 0;
        for (let i = 0; i < count; i++)
          size += view.getUint32(iovs + i * 8 + 4, true);
        view.setUint32(written, size, true);
        return 0;
      },
    }),
  });
  const exceeded = (limitKind: ScriptLimitKind) =>
    finish('limit', SCRIPT_LIMIT_ERRORS[limitKind], { limitKind });
  /** Charges text against the shared output budget; false once the budget is spent. （テキストを共有の出力予算に計上する。予算を使い切ったら false） */
  const account = (text: string): boolean => {
    outputBytes += Buffer.byteLength(text);
    if (
      outputBytes > SCRIPT_LIMITS.outputBytes ||
      ++outputItems > SCRIPT_LIMITS.outputItems
    ) {
      exceeded('output');
      return false;
    }
    return true;
  };
  const emit = (text: string) => {
    if (account(text)) post({ type: 'output', text });
  };
  // 【補足】VM 内から呼べるホスト関数 codeModeBridge。prelude.ts の bridge(kind, ...) がこれ。
  // kind ごとに引数を検証してホストへ転送する。不正な呼び出しはスクリプトのエラーで終了させる。
  const bridge = vm.newFunction('codeModeBridge', (kind, a, b, c) => {
    if (finished) return vm.undefined;
    switch (kind.toString()) {
      case 'attempt':
        sequence = a.toNumber();
        if (sequence > SCRIPT_LIMITS.calls) exceeded('calls');
        break;
      case 'output':
        emit(a.toString());
        break;
      case 'discover': {
        const id = a.toNumber();
        let request: unknown;
        try {
          request = JSON.parse(b.toString());
        } catch {
          request = undefined;
        }
        if (
          id !== ++lookupSequence ||
          !isScriptDiscoveryRequest(request) ||
          (request.kind === 'tool' && !names.has(request.name))
        ) {
          finish('error', 'Invalid discovery bridge call');
          break;
        }
        lookups.add(id);
        post({ type: 'discover', id, request });
        break;
      }
      case 'image': {
        const mimeType = a.toString();
        const data = b.toString();
        imageBytes += data.length;
        if (
          !SCRIPT_IMAGE_TYPES.includes(mimeType) ||
          ++imageCount > SCRIPT_LIMITS.images ||
          imageBytes > SCRIPT_LIMITS.imageBytes
        ) {
          exceeded('images');
          break;
        }
        post({ type: 'image', mimeType, data });
        break;
      }
      case 'imageFile': {
        const id = a.toNumber();
        const path = b.toString();
        if (!claim(id)) {
          finish('error', 'Invalid image bridge call');
          break;
        }
        post({ type: 'imageFile', id, path });
        break;
      }
      case 'call': {
        const id = a.toNumber();
        const name = b.toString();
        const args = c.toString();
        // toJSON may issue another call before the outer serialization returns.
        // toJSON が、外側の直列化が戻る前に別の呼び出しを発行することがある。
        // 【補足】そのため id は「attempt で予告済みかつ未使用か」で検証し、到着順は問わない。
        if (!names.has(name) || !claim(id)) {
          finish('error', 'Invalid tool bridge call');
          break;
        }
        post(
          Buffer.byteLength(args) > SCRIPT_LIMITS.argumentBytes
            ? {
                type: 'call',
                id,
                name,
                args: '',
                argumentError: 'Tool arguments exceed the byte limit',
              }
            : { type: 'call', id, name, args },
        );
        break;
      }
      default:
        finish('error', 'Invalid bridge message');
    }
    return vm.undefined;
  });
  // 【補足】例外をエラー終了に変換する。構文エラーでコードにバッククォートがあれば、
  // テンプレートリテラルのエスケープについての助言を付ける。
  const fail = (error: unknown) => {
    const syntax = error instanceof JSException && error.name === 'SyntaxError';
    finish(
      'error',
      describeScriptError(error, code) +
        // Escaping embedded source is the usual cause; say so only when it can apply.
        // 埋め込んだソースのエスケープ漏れがよくある原因。それが当てはまりうるときだけ言及する。
        (syntax && code.includes('`')
          ? '\nIn template literals, escape embedded backticks as \\` and ${ as \\${.'
          : ''),
      { errorKind: syntax ? 'syntax' : 'script_exception' },
    );
  };
  let settle: ReturnType<typeof vm.newFunction> | undefined;
  let settleDiscovery: typeof settle;
  let format: typeof settle;
  let api: typeof settle;
  // 【補足】VM 内の保留ジョブ（Promise の継続）を実行する。その後、ツール呼び出しも探索も
  // 待っていないのにスクリプトが終わらない場合は、永久に解決しない Promise を待っているとみなし
  // incomplete で終了する。
  const drain = () => {
    try {
      vm.executePendingJobs();
      // Guest/host promise adoption finishes on the host microtask queue over an
      // unspecified number of turns; a macrotask runs only once that queue drains.
      // ゲスト/ホスト間の Promise の引き継ぎは、ホストのマイクロタスクキュー上で何回かかるか
      // 分からない回数をかけて完了する。マクロタスク（setImmediate）はそのキューが空になってから
      // 実行されるので、ここで判定すれば取りこぼさない。
      setImmediate(() => {
        if (!finished && pending.size === 0 && lookups.size === 0)
          finish(
            'incomplete',
            'Script is waiting on a promise with no pending tool calls',
          );
      });
    } catch (error) {
      fail(error);
    }
  };
  // 【補足】start メッセージ処理: プレリュードを評価して API を取得し、スクリプト本体を
  // async 関数でラップして実行する。完了時に次を判定して finish する:
  // - 例外 → エラー種別（store_restore / syntax / tool_call / script_exception）を決めて error。
  // - 未処理の Promise 拒否があれば unhandled_rejection。
  // - 結果待ちの呼び出しが残っていれば incomplete。
  // - それ以外は return 値を文字列化し、store の差分とともに completed。
  // vm.withScope / scope.escape は QuickJS のハンドル（VM 内の値への参照）の解放範囲を管理する仕組み。
  const start = (message: ScriptStartMessage) => {
    started = true;
    code = message.code;
    interrupt = new Int32Array(message.interrupt);
    for (const name of message.tools) names.add(name);
    api = vm.withScope((scope) =>
      scope.escape(
        vm.callFunction(
          vm.evalCode(PRELUDE_SOURCE, 'codemode-prelude.js'),
          vm.undefined,
          bridge,
          vm.newString(JSON.stringify(message.tools)),
          vm.newString(JSON.stringify(message.directTools ?? [])),
          vm.newString(JSON.stringify(message.toolCatalog ?? [])),
          vm.newString(JSON.stringify(message.storeSnapshot ?? {})),
          vm.newString(message.storeError ?? ''),
        ),
      ),
    );
    settle = api.getProp('settle');
    settleDiscovery = api.getProp('settleDiscovery');
    format = api.getProp('format');
    trackRejection = api.getProp('trackRejection');
    const task = vm.evalCode(`(async () => {\n${code}\n})()`, 'codemode.js');
    vm.markPromiseHandled(task);
    void vm.resolvePromise(task).then((result) => {
      if (finished) return;
      try {
        const describe = (
          value: ReturnType<typeof vm.newString>,
          unhandled = false,
        ) => {
          let stack: string | undefined;
          let name: string | undefined;
          try {
            vm.withScope(() => {
              const location = value.getProp('stack');
              stack = location.isUndefined ? undefined : location.toString();
              name = value.getProp('name').toString();
            });
          } catch {
            /* Primitive rejections do not have properties. */
            // プリミティブ値による拒否（例: throw 'x'）はプロパティを持たない。
          }
          const kind =
            name === 'StoreRestoreError'
              ? 'store_restore'
              : unhandled
                ? 'unhandled_rejection'
                : name === 'SyntaxError'
                  ? 'syntax'
                  : name === 'ToolCallError'
                    ? 'tool_call'
                    : 'script_exception';
          finish(
            'error',
            locate(
              (unhandled ? 'Unhandled promise rejection: ' : '') +
                value.toString(),
              stack,
              code,
            ),
            { errorKind: kind },
          );
        };
        if ('error' in result) {
          describe(result.error);
          return;
        }
        const rejected = vm.withScope((scope) =>
          scope.escape(vm.callFunction(api!.getProp('rejection'), api!)),
        );
        if (!rejected.isUndefined) {
          vm.withScope(() => describe(rejected.getProp('reason'), true));
          rejected.dispose();
          return;
        }
        rejected.dispose();
        if (pending.size > 0) {
          finish('incomplete', 'Script returned with pending tool calls');
          return;
        }
        if (!result.value.isUndefined) {
          vm.withScope(() => {
            const rendered = vm.callFunction(format!, api!, result.value);
            if (rendered.isUndefined) return;
            // Charged against the output budget, but delivered with 'done' so a
            // poll boundary cannot separate it from the completion.
            // 出力予算には計上するが、'done' と一緒に届けることで、ポーリングの区切りによって
            // 完了情報と引き離されないようにする。
            const text = rendered.toString();
            if (account(text)) returnValue = text;
          });
        }
        const writes = vm.withScope(() =>
          vm.callFunction(api!.getProp('storeWrites'), api!).toString(),
        );
        finish('completed', undefined, {
          storeWrites: JSON.parse(writes) as StoreWrite[],
        });
      } catch (error) {
        fail(error);
      }
    }, fail);
    task.dispose();
    drain();
  };
  // 【補足】ホストからのメッセージ処理。start は 1 回だけで形式を検証、discovered は探索結果を
  // VM へ渡し、settle はツール結果を VM へ渡して成功なら 'received' を返す。
  // ホストが制御を渡したので entered（同期実行時間の起点）を更新する。
  const handleHostMessage = (message: HostMessage) => {
    if (finished) return;
    entered = performance.now();
    if (message?.type === 'start') {
      if (
        started ||
        typeof message.code !== 'string' ||
        !Array.isArray(message.tools) ||
        (message.directTools !== undefined &&
          !Array.isArray(message.directTools)) ||
        (message.toolCatalog !== undefined &&
          (!Array.isArray(message.toolCatalog) ||
            !message.toolCatalog.every(
              (item) =>
                item &&
                typeof item.name === 'string' &&
                typeof item.description === 'string',
            ))) ||
        !(message.interrupt instanceof SharedArrayBuffer)
      ) {
        finish('error', 'Invalid start message');
        return;
      }
      try {
        start(message);
      } catch (error) {
        fail(error);
      }
      return;
    }
    if (started && message?.type === 'discovered') {
      if (!lookups.delete(message.id)) {
        finish('error', 'Unexpected host discovery result');
        return;
      }
      try {
        vm.withScope(() =>
          vm.callFunction(
            settleDiscovery!,
            api!,
            vm.newNumber(message.id),
            vm.newString(JSON.stringify(message.result)),
          ),
        );
        drain();
      } catch (error) {
        fail(error);
      }
      return;
    }
    if (
      !started ||
      !message ||
      message.type !== 'settle' ||
      typeof message.ok !== 'boolean' ||
      typeof message.payload !== 'string' ||
      !pending.delete(message.id) ||
      Buffer.byteLength(message.payload) > SCRIPT_LIMITS.resultBytes
    ) {
      finish('error', 'Invalid host result');
      return;
    }
    try {
      vm.withScope(() =>
        vm.callFunction(
          settle!,
          api!,
          vm.newNumber(message.id),
          message.ok ? vm.true : vm.false,
          vm.newString(message.payload),
        ),
      );
      if (message.ok) post({ type: 'received', id: message.id });
      drain();
    } catch (error) {
      fail(error);
    }
  };
  ready = true;
  for (const message of early.splice(0)) handleHostMessage(message);
}

if (parentPort) {
  void main(workerData as ScriptWorkerData).catch(() => {
    parentPort?.postMessage({
      type: 'done',
      status: 'error',
      error: 'Unable to initialize the script VM',
      errorKind: 'runtime_start',
    } satisfies WorkerMessage);
    // Initialization failed before the message loop could become ready.
    // Close the port so an unused prewarmed worker cannot remain alive forever.
    // メッセージループの準備ができる前に初期化が失敗した。ポートを閉じて、使われない
    // 事前ウォームアップ Worker が永遠に生き残らないようにする。
    parentPort?.close();
  });
}
