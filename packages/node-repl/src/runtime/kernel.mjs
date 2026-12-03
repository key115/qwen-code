/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: node_repl の「カーネル」本体。ホスト（packages/node-repl/src/kernel-manager.ts の
// NodeReplKernelManager）が別プロセスとして spawn する Node.js スクリプトで、LLM が書いた JavaScript の
// セル（Jupyter のセルのような単位）を vm コンテキスト内で評価する。
// - 通信: fd 3（protocolOutput、カーネル→ホスト）と fd 4（protocolInput、ホスト→カーネル）を使った
//   改行区切り JSON（NDJSON）のフレーム。stdout/stderr はユーザー出力と混ざらないよう別扱い。
// - 受信メッセージ: init / exec / cancel / addModuleRoot / shutdown（routeMessage() 参照）。
// - 送信メッセージ: ready / output / image / execResult / addModuleRootResult / fatal。
// - セルのソースは事前に packages/node-repl/src/cell-transform.ts で ES モジュールに変換済みで、
//   ./module-loader.mjs の createCell() が vm.SourceTextModule として評価する。
// - セル間で変数（束縛, binding）を持ち越すため、bindings マップに値と参照を保持する。
// 【補足】名前に untrusted とあるが、security-policy.ts の説明どおり強いサンドボックスではなく、
// 主に出力量の上限・タイマー数の上限・キャンセル制御・ファイル読み取り範囲の制限を担う。
import vm from 'node:vm';
import fs from 'node:fs';
import process from 'node:process';
import v8 from 'node:v8';
import { Buffer } from 'node:buffer';
import { StringDecoder } from 'node:string_decoder';
import { webcrypto } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { URL, URLSearchParams, fileURLToPath } from 'node:url';
import {
  inspect,
  TextDecoder,
  TextEncoder,
  types as utilTypes,
} from 'node:util';
import {
  setTimeout as hostSetTimeout,
  setInterval as hostSetInterval,
  clearTimeout as hostClearTimeout,
  clearInterval as hostClearInterval,
} from 'node:timers';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createModuleLoader } from './module-loader.mjs';

// 【補足】ホストとの通信路。fd 3 へ書き、fd 4 から読む（kernel-manager.ts で stdio の 4・5 番目として pipe 済み）。
// asyncContext（AsyncLocalStorage）は、非同期処理の連鎖をまたいで「どのセル実行（execId）由来か」を
// 追跡するための仕組み。Java の ThreadLocal に近いが、スレッドではなく非同期コンテキスト単位で値を持つ。
const protocolOutput = fs.createWriteStream(null, { fd: 3 });
const protocolInput = fs.createReadStream(null, { fd: 4 });
const asyncContext = new AsyncLocalStorage();

// 【補足】出力・画像の各種上限。1 イベントあたりの文字数、1 セルあたりの合計バイト数・イベント数、
// エラー文字列長、画像サイズ（base64 は 4/3 倍、パーセントエンコードは最大 3 倍になるため別途上限を計算）など。
// 暴走したセルがホストのメモリや LLM のコンテキストを溢れさせないための防御。
const MAX_TEXT_EVENT_CHARS = 8 * 1024 * 1024;
const MAX_RAW_TEXT_BYTES = 16 * 1024 * 1024;
const MAX_RAW_TEXT_EVENTS = 128 * 1024;
const MAX_ERROR_CHARS = 256 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_BASE64_IMAGE_CHARS = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
const MAX_PERCENT_ENCODED_IMAGE_CHARS = MAX_IMAGE_BYTES * 3;
const MAX_RAW_IMAGES = 64;
const MAX_RAW_IMAGE_CHARS = 128 * 1024 * 1024;
const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
// 【補足】TypedArray の buffer / byteOffset / byteLength の「元の」getter を起動時に退避しておく。
// ユーザーコードが Uint8Array のプロパティを上書きしても、resolveImagePayload() で Reflect.apply により
// 本来の getter を呼べるようにするため（改ざん耐性）。
const TYPED_ARRAY_PROTOTYPE = Object.getPrototypeOf(Uint8Array.prototype);
const TYPED_ARRAY_BUFFER_GETTER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  'buffer',
).get;
const TYPED_ARRAY_BYTE_OFFSET_GETTER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  'byteOffset',
).get;
const TYPED_ARRAY_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  'byteLength',
).get;

// 【補足】カーネル全体の可変状態。
// - config: init メッセージで受け取る設定（cwd、モジュールルート、読み取り可能ルートなど）
// - generation: カーネルの世代番号（リセットのたびにホスト側で増える）
// - untrustedContext / loader: セルを評価する vm コンテキストとモジュールローダー
// - bindings: セル間で持ち越す変数名 → { value, reference, kind } のマップ
// - activeExec: 実行中のセルの状態（同時に 1 つだけ）
// - operationChain: init/exec/addModuleRoot を直列化するための Promise チェーン
// - pendingCancelExecId: exec より先に届いた cancel を覚えておくための ID
let config = null;
let generation = 0;
let untrustedContext = null;
let loader = null;
let bindings = new Map();
let activeExec = null;
let operationChain = Promise.resolve();
let shuttingDown = false;
let pendingCancelExecId = null;

const timers = new Map();
/** Upper bound on concurrently live sandbox timers (see scheduleTimer). （同時に生存できるサンドボックス内タイマー数の上限。scheduleTimer を参照） */
const MAX_LIVE_TIMERS = 1024;
/** Unhandled rejections that surfaced between cells, reported on the next one. （セルとセルの間に発生した未処理の Promise 拒否。次のセル実行時に報告する） */
const lateRejections = [];
const MAX_LATE_REJECTIONS = 32;
let nextTimerId = 1;

// 【補足】ホストへ 1 フレーム（JSON 1 行）を送る。シャットダウン中は fatal 以外を捨てる。
// 書き込みに失敗した＝ホストとの通信路が壊れたので、プロセスを終了する。
function send(frame) {
  if (shuttingDown && frame.type !== 'fatal') return;
  try {
    protocolOutput.write(`${JSON.stringify(frame)}\n`);
  } catch {
    process.exit(0);
  }
}

// 【補足】文字列を limit 文字で切り詰め、切り捨てた文字数を末尾に注記する。
function capText(value, limit = MAX_TEXT_EVENT_CHARS) {
  const text = String(value);
  if (text.length <= limit) return text;
  return (
    text.slice(0, limit) +
    `\n… [node_repl event truncated ${text.length - limit} characters]`
  );
}

// 【補足】現在の非同期コンテキストに紐づく execId を返す（セル外のコールバックなら null）。
function currentExecId() {
  const store = asyncContext.getStore();
  return store && typeof store.execId === 'string' ? store.execId : null;
}

// 【補足】throw された任意の値を、ホストに送れる { name, message, stack, code, details } に変換する。
// ユーザーコードは getter で例外を投げる悪意ある/壊れたオブジェクトも throw できるため、
// 各プロパティの読み取りを個別の try/catch で囲み、診断情報の取得失敗で元のエラーが失われないようにしている。
function describeThrown(error) {
  if (error && typeof error === 'object') {
    let name = 'Error';
    let message = '';
    let stack;
    let code;
    let details;
    try {
      if (typeof error.name === 'string') name = error.name;
    } catch {
      // Keep the default name.
      // 既定の名前（'Error'）のままにする。
    }
    try {
      message =
        typeof error.message === 'string' ? error.message : String(error);
    } catch {
      message = '[unreadable thrown value]';
    }
    try {
      if (typeof error.stack === 'string') stack = error.stack;
    } catch {
      // Stack is optional.
      // スタックは任意項目なので取得できなくてもよい。
    }
    try {
      const value = Object.getOwnPropertyDescriptor(error, 'code')?.value;
      if (typeof value === 'string') code = capText(value, 256);
      const detail = Object.getOwnPropertyDescriptor(error, 'details')?.value;
      if (detail !== undefined) {
        details = capText(
          inspect(detail, {
            depth: 4,
            maxArrayLength: 10,
            maxStringLength: 256,
            customInspect: false,
            getters: false,
            breakLength: Infinity,
            compact: true,
          }),
          4096,
        );
      }
    } catch {
      // Optional diagnostics must not replace the original failure.
      // 任意の診断情報の取得失敗で、元のエラーを置き換えてはならない。
    }
    return {
      name: capText(name, 1024),
      message: capText(message, MAX_ERROR_CHARS),
      stack: stack ? capText(stack, MAX_ERROR_CHARS) : undefined,
      code,
      details,
    };
  }
  return {
    name: 'Error',
    message: capText(
      `Thrown non-Error value: ${String(error)}`,
      MAX_ERROR_CHARS,
    ),
  };
}

// 【補足】セルがキャンセルされたことを表す内部エラー。name を 'AbortError' にして、
// 標準の AbortSignal によるキャンセルと同じ種類として扱えるようにしている。
// handleExec() の catch で status 'cancelled' の判定に使われる。
class CellCancelledError extends Error {
  constructor() {
    super('Execution was cancelled.');
    this.name = 'AbortError';
  }
}

// 【補足】console.log などに渡された値を表示用文字列にする。Error は "Name: message" 形式、
// それ以外は util.inspect で 1 行に整形する。customInspect/getters を無効にして、
// ユーザー定義の inspect や getter が副作用を起こさないようにしている。
function formatValue(value) {
  if (typeof value === 'string') return value;
  if (utilTypes.isNativeError(value)) {
    let name = 'Error';
    let message = '';
    try {
      if (typeof value.name === 'string' && value.name) name = value.name;
    } catch {
      // Keep the default name.
      // 既定の名前（'Error'）のままにする。
    }
    try {
      message = typeof value.message === 'string' ? value.message : '';
    } catch {
      message = '[unreadable]';
    }
    return `${name}: ${message}`;
  }
  try {
    return inspect(value, {
      colors: false,
      compact: true,
      breakLength: Infinity,
      customInspect: false,
      getters: false,
    });
  } catch (error) {
    return `[Uninspectable: ${describeThrown(error).message}]`;
  }
}

function formatArgs(args) {
  if (!Array.isArray(args)) return formatValue(args);
  let formatted = '';
  for (let index = 0; index < args.length; index++) {
    if (index > 0) formatted += ' ';
    formatted += formatValue(args[index]);
  }
  return formatted;
}

// 【補足】セルからのテキスト出力（console.* / nodeRepl.write）をホストへ 'output' フレームとして送る。
// - 現在の execId が実行中のセルと一致しない（終了済みセルのタイマー等）場合は捨てる。
// - 1 セルあたりのイベント数・合計バイト数の上限を超えたら rawTextTruncated を立てて以降を捨てる。
// - 残りバイト数に収まるよう UTF-8 で切り詰める。StringDecoder を使うのは、マルチバイト文字の
//   途中で切れた不完全なバイト列を文字化けさせずに落とすため。
function emitText(kind, level, text) {
  const execId = currentExecId();
  if (!activeExec || activeExec.execId !== execId) return;
  if (
    activeExec.textEventCount >= MAX_RAW_TEXT_EVENTS ||
    activeExec.rawTextBytes >= MAX_RAW_TEXT_BYTES
  ) {
    activeExec.rawTextTruncated = true;
    return;
  }
  const original = String(text);
  let kept = capText(original);
  if (original.length > MAX_TEXT_EVENT_CHARS) {
    activeExec.rawTextTruncated = true;
  }
  const remaining = MAX_RAW_TEXT_BYTES - activeExec.rawTextBytes;
  const bytes = Buffer.byteLength(kept, 'utf8');
  if (bytes > remaining) {
    kept = new StringDecoder('utf8').write(
      Buffer.from(kept, 'utf8').subarray(0, remaining),
    );
    activeExec.rawTextTruncated = true;
  }
  activeExec.textEventCount += 1;
  activeExec.rawTextBytes += Buffer.byteLength(kept, 'utf8');
  send({
    type: 'output',
    execId,
    kind,
    ...(level ? { level } : {}),
    text: kept,
  });
}

// 【補足】child が parent 配下（または同一）かを判定する。'..' で始まる相対パスや別ドライブは配下ではない。
function isUnder(child, parent) {
  const relative = path.relative(parent, child);
  return (
    relative === '' ||
    (!relative.startsWith('..') && !path.isAbsolute(relative))
  );
}

// 【補足】2 つのパスが同一か比較する。Windows はファイルシステムが大文字小文字を区別しないため小文字化して比較。
function sameCanonicalPath(left, right) {
  const normalizedLeft = path.resolve(left);
  const normalizedRight = path.resolve(right);
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

// 【補足】emitImage の file: URL で読めるファイルを、config.readableRoots（ワークスペースとセッション用一時ディレクトリ）
// 配下に限定する。シンボリックリンクを realpath で解決してから判定するので、リンク経由の脱出を防げる。
// ルート自体がリンクに差し替えられていないか（root と実パスが一致するか）も毎回確認する。許可外なら null。
function resolveReadableFile(filePath) {
  let real;
  try {
    real = fs.realpathSync(filePath);
  } catch {
    return null;
  }
  const allowed = config.readableRoots.some((root) => {
    try {
      const currentRoot = fs.realpathSync(root);
      return sameCanonicalPath(root, currentRoot) && isUnder(real, currentRoot);
    } catch {
      return false;
    }
  });
  return allowed ? real : null;
}

// 【補足】先頭バイト（マジックナンバー）から画像形式を判定する。PNG（89 50 4E 47 0D 0A 1A 0A）、
// JPEG（FF D8 FF）、WebP（"RIFF" ... "WEBP"）のみ対応。それ以外は null。
function sniffImageMime(buffer) {
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 12 &&
    buffer.toString('latin1', 0, 4) === 'RIFF' &&
    buffer.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

// 【補足】nodeRepl.emitImage() に渡された画像を検証し、{ data: base64, mimeType, metadata? } に正規化する。
// 入力の種類:
// 1. kind 'bytes': Uint8Array などのバイト列（退避済みの getter で安全に Buffer 化）
// 2. kind 'url' の data: URL（base64 またはパーセントエンコード）
// 3. kind 'url' の file: URL（resolveReadableFile() で許可されたファイルのみ）
// 最後にサイズ上限とマジックナンバーを確認し、宣言された MIME と実際の形式が一致しなければエラーにする。
function resolveImagePayload(payload) {
  let buffer;
  let declaredMime = null;
  if (payload && payload.kind === 'bytes') {
    const bytes = payload.bytes;
    if (!utilTypes.isUint8Array(bytes)) {
      throw new Error('emitImage bytes must be a Uint8Array');
    }
    const arrayBuffer = Reflect.apply(TYPED_ARRAY_BUFFER_GETTER, bytes, []);
    const byteOffset = Reflect.apply(TYPED_ARRAY_BYTE_OFFSET_GETTER, bytes, []);
    const byteLength = Reflect.apply(TYPED_ARRAY_BYTE_LENGTH_GETTER, bytes, []);
    buffer = Buffer.from(arrayBuffer, byteOffset, byteLength);
    // Normalize like the data: URL branch below — MIME types are
    // case-insensitive (RFC 6838), so `Image/PNG` must behave identically here.
    // 下の data: URL の分岐と同様に正規化する。MIME タイプは大文字小文字を区別しない（RFC 6838）ため、
    // `Image/PNG` もここで同じように扱われなければならない。
    declaredMime =
      typeof payload.mimeType === 'string'
        ? payload.mimeType.toLowerCase()
        : null;
  } else if (payload && payload.kind === 'url') {
    const value = String(payload.url);
    if (value.startsWith('data:')) {
      if (value.length > MAX_PERCENT_ENCODED_IMAGE_CHARS + 128) {
        throw new Error(`image exceeds ${MAX_IMAGE_BYTES} bytes`);
      }
      const match = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(value);
      if (!match) throw new Error('malformed data URL');
      if (match[2] && match[3].length > MAX_BASE64_IMAGE_CHARS) {
        throw new Error(`image exceeds ${MAX_IMAGE_BYTES} bytes`);
      }
      declaredMime = match[1].toLowerCase();
      if (match[2]) {
        const encoded = match[3];
        if (
          encoded.length === 0 ||
          encoded.length % 4 !== 0 ||
          !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)
        ) {
          throw new Error('malformed base64 data URL');
        }
        buffer = Buffer.from(encoded, 'base64');
      } else {
        buffer = Buffer.from(decodeURIComponent(match[3]), 'utf8');
      }
    } else if (value.startsWith('file:')) {
      let filePath;
      try {
        filePath = fileURLToPath(new URL(value));
      } catch {
        throw new Error('malformed file URL');
      }
      const readableFile = resolveReadableFile(filePath);
      if (!readableFile) {
        throw new Error(
          'emitImage file URLs are restricted to the workspace and session temp directory',
        );
      }
      const stat = fs.statSync(readableFile);
      if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES) {
        throw new Error(
          `image exceeds ${MAX_IMAGE_BYTES} bytes or is not a file`,
        );
      }
      buffer = fs.readFileSync(readableFile);
    } else {
      throw new Error('emitImage URL must use the data: or file: scheme');
    }
  } else {
    throw new Error('unsupported emitImage payload');
  }

  if (buffer.length === 0) throw new Error('emitImage received empty bytes');
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new Error(`image exceeds ${MAX_IMAGE_BYTES} bytes`);
  }
  const sniffed = sniffImageMime(buffer);
  if (!sniffed) throw new Error('emitImage supports PNG, JPEG, and WebP only');
  if (declaredMime) {
    if (!IMAGE_MIME_TYPES.has(declaredMime)) {
      throw new Error(`unsupported declared image MIME: ${declaredMime}`);
    }
    if (declaredMime !== sniffed) {
      throw new Error(
        `image bytes are ${sniffed} but the payload declares ${declaredMime}`,
      );
    }
  }
  return {
    data: buffer.toString('base64'),
    mimeType: sniffed,
    ...(typeof payload.metadata === 'string'
      ? { metadata: payload.metadata }
      : {}),
  };
}

// 【補足】セル内の setTimeout / setInterval の実体（BOOTSTRAP_SOURCE のラッパーから bridge 経由で呼ばれる）。
// ホストの本物のタイマーを使いつつ、独自の数値 ID と execId を timers マップに記録する。
// コールバックは登録時の execId の非同期コンテキストで実行するので、その出力は元のセルに紐づく
// （元のセルが終了済みなら emitText() 側で捨てられる）。遅延は 0〜2^31-1 ms に丸める。
function scheduleTimer(callback, delay, repeat) {
  const execId = currentExecId();
  // Timers outlive the cell that armed them (deliberately — polling across
  // cells is useful), so an unbounded count would let one botched loop
  // permanently saturate this session's event loop. Cap the number of LIVE
  // timers; cancelled/fired one-shots free their slot.
  //
  // 日本語
  // タイマーはそれを設定したセルより長生きする（セルをまたいだポーリングが便利なので意図的）。
  // そのため数に上限がないと、1 つの誤ったループがこのセッションのイベントループを恒久的に
  // 埋め尽くしてしまう。「生存中」のタイマー数に上限を設ける。キャンセル済み／発火済みの
  // 1 回限りのタイマーは枠を解放する。
  if (timers.size >= MAX_LIVE_TIMERS) {
    throw new Error(
      `node_repl allows at most ${MAX_LIVE_TIMERS} live timers; clear existing timers or call node_repl_reset`,
    );
  }
  const timerId = nextTimerId++;
  const numericDelay =
    typeof delay === 'number' && Number.isFinite(delay) ? delay : 0;
  const safeDelay = Math.max(0, Math.min(numericDelay, 2 ** 31 - 1));
  const invoke = () => {
    if (!repeat) timers.delete(timerId);
    asyncContext.run({ execId }, () => {
      try {
        callback();
      } catch (error) {
        emitText('console', 'error', describeThrown(error).message);
      }
    });
  };
  const handle = repeat
    ? hostSetInterval(invoke, safeDelay)
    : hostSetTimeout(invoke, safeDelay);
  timers.set(timerId, { handle, repeat, execId });
  return timerId;
}

// 【補足】clearTimeout / clearInterval の実体。不正な ID や未登録の ID は黙って無視する（標準と同じ挙動）。
function cancelTimer(timerId) {
  if (typeof timerId !== 'number' || !Number.isSafeInteger(timerId)) return;
  const record = timers.get(timerId);
  if (!record) return;
  timers.delete(timerId);
  if (record.repeat) hostClearInterval(record.handle);
  else hostClearTimeout(record.handle);
}

function clearAllTimers() {
  for (const [timerId] of timers) cancelTimer(timerId);
}

// 【補足】特定のセルが設定したタイマーだけを解除する（キャンセル・タイムアウト時に使用）。
function clearTimersForExec(execId) {
  for (const [timerId, timer] of timers) {
    if (timer.execId === execId) cancelTimer(timerId);
  }
}

// 【補足】nodeRepl.signal.waitUntil(promise) の実体。ネイティブ操作（Computer Use など）の終端 Promise を
// 「キャンセルバリア」として登録し、キャンセル時にはそれらがすべて決着するまでセルを終了扱いにしない。
// 実行中のセル以外（終了済みセル）から呼ばれた場合は何もせず値をそのまま返す。
function trackCancellationBarrier(exec, value) {
  if (activeExec !== exec) return value;
  const barrier = Promise.resolve(value);
  exec.cancellationBarriers.add(barrier);
  void barrier.then(
    () => exec.cancellationBarriers.delete(barrier),
    () => exec.cancellationBarriers.delete(barrier),
  );
  // The callee must receive the real terminal value so it can classify an
  // already-dispatched operation as committed, refused, or failed. The cell
  // transform independently guards the caller's `await`, preventing user code
  // from continuing after cancellation while the kernel drains this barrier.
  //
  // 日本語
  // 呼び出された側（callee）は本当の終端値を受け取る必要がある。そうすれば、既に送出された操作が
  // 確定したのか、拒否されたのか、失敗したのかを分類できる。呼び出し側の `await` はセル変換
  // （cell-transform）が別途ガードしているので、カーネルがこのバリアの完了を待つ間に、
  // キャンセル後のユーザーコードが先へ進むことはない。
  return barrier;
}

// 【補足】nodeRepl.signal.guardAwait(x) の実体。cell-transform.ts がセル内の `await x` を
// `await nodeRepl.signal.guardAwait(x)` に書き換えるため、すべての await がここを通る。
// 通常は x の結果をそのまま resolve/reject するが、キャンセル（abort）後は「永遠に決着しない Promise」
// を返すことで、ユーザーコードの続き（await 以降）を実行させない。
function guardCancellationContinuation(exec, value) {
  const awaited = Promise.resolve(value);
  return new Promise((resolve, reject) => {
    let settled = false;
    let cancelled = false;
    const settle = (callback, result) => {
      if (settled || cancelled) return;
      settled = true;
      exec.abortController.signal.removeEventListener('abort', onAbort);
      callback(result);
    };
    // Do not reject into user code: a cell could catch that rejection and run
    // catch/finally side effects after the host had reported cancellation.
    // Leaving only this guarded continuation pending makes cancellation
    // uncatchable while the outer execution controller settles the cell.
    //
    // 日本語
    // ユーザーコードに reject を伝えてはならない。セルがその拒否を catch して、ホストが
    // キャンセルを報告した後に catch/finally の副作用を実行してしまう可能性があるからだ。
    // このガードされた継続だけを pending のまま残すことで、外側の実行制御がセルを決着させる間、
    // キャンセルを catch 不可能にしている。
    const onAbort = () => {
      cancelled = true;
      exec.abortController.signal.removeEventListener('abort', onAbort);
    };
    if (exec.cancelRequested) {
      onAbort();
    } else {
      exec.abortController.signal.addEventListener('abort', onAbort, {
        once: true,
      });
    }
    void awaited.then(
      (result) => settle(resolve, result),
      (error) => settle(reject, error),
    );
  });
}

// 【補足】nodeRepl.signal.guardAsyncIterable(it) の実体。`for await (... of it)` 用に、
// イテレータの next/return/throw の結果をすべて guardCancellationContinuation() で包んだ
// 非同期イテラブルを返す。同期イテラブルも受け付ける。イテラブルでなければそのまま返す。
function guardAsyncIterable(exec, iterable) {
  const asyncFactory = iterable?.[Symbol.asyncIterator];
  const syncFactory = iterable?.[Symbol.iterator];
  const factory = asyncFactory ?? syncFactory;
  if (typeof factory !== 'function') return iterable;
  return {
    [Symbol.asyncIterator]() {
      const iterator = factory.call(iterable);
      const guarded = {
        next: (...args) =>
          guardCancellationContinuation(exec, iterator.next(...args)),
      };
      if (typeof iterator.return === 'function') {
        guarded.return = (...args) =>
          guardCancellationContinuation(exec, iterator.return(...args));
      }
      if (typeof iterator.throw === 'function') {
        guarded.throw = (...args) =>
          guardCancellationContinuation(exec, iterator.throw(...args));
      }
      return guarded;
    },
  };
}

// A successful cell may intentionally leave an async timer callback behind.
// Its transformed `await` still reads nodeRepl.signal after the originating
// cell has finished, when there is no active execution to cancel. Return a
// real, never-aborted signal whose guard helpers are transparent in that
// state, rather than breaking persistent background work with an undefined
// signal. Its properties are immutable just like the per-cell helpers below.
//
// 日本語
// 成功したセルは、非同期のタイマーコールバックを意図的に残していくことがある。その変換済みの
// `await` は、元のセルが終了した後（キャンセル対象となる実行が存在しない状態）でも
// nodeRepl.signal を読む。その状態で signal が undefined になって永続的なバックグラウンド処理が
// 壊れないよう、決して中断（abort）されない本物の signal を返し、そのガード用ヘルパーは
// 素通し（透過的）にする。そのプロパティは、下にあるセルごとのヘルパーと同様に変更不可である。
const idleSignal = new globalThis.AbortController().signal;
Object.defineProperty(idleSignal, 'waitUntil', {
  value: (value) => Promise.resolve(value),
});
Object.defineProperty(idleSignal, 'guardAwait', {
  value: (value) => Promise.resolve(value),
});
Object.defineProperty(idleSignal, 'guardAsyncIterable', {
  value: (value) => value,
});
Object.freeze(idleSignal);

// 【補足】nodeRepl.getHeapStatus() 用に、プロセスのメモリ使用量と V8 ヒープ統計を返す。
function heapStatus() {
  const memory = process.memoryUsage();
  const heap = v8.getHeapStatistics();
  return {
    pid: process.pid,
    generation,
    rssBytes: memory.rss,
    heapUsedBytes: memory.heapUsed,
    heapTotalBytes: memory.heapTotal,
    heapLimitBytes: heap.heap_size_limit,
    externalBytes: memory.external,
    arrayBuffersBytes: memory.arrayBuffers,
  };
}

// 【補足】vm コンテキスト内（セルと同じグローバル空間）で最初に実行されるブートストラップコード。
// テンプレートリテラル（文字列）なので、この中身にコメントを追加すると実行コードが変わってしまう点に注意。
// 主な処理:
// 1. 組み込みオブジェクト（Error, JSON.parse など）を起動直後に退避する。ユーザーコードが後で
//    グローバルを書き換えてもブリッジ処理が影響を受けないようにするため。
// 2. globalThis.nodeRepl（write / emitImage / getHeapStatus / signal）を定義し、deepFreeze で凍結する。
// 3. console.* と setTimeout/setInterval/clearTimeout/clearInterval を、ホスト側の bridge 関数に
//    委譲するラッパーで置き換える（変更不可なプロパティとして定義）。
// bridge から投げられたエラーは bridgeError() でコンテキスト内の Error に作り直す。ホスト側の
// Error オブジェクト（別レルム）をそのままユーザーに渡さないため。
const BOOTSTRAP_SOURCE = String.raw`
'use strict';

const intrinsicArrayBuffer = ArrayBuffer;
const intrinsicError = Error;
const intrinsicUint8Array = Uint8Array;
const intrinsicWeakSet = WeakSet;
const intrinsicString = String;
const intrinsicNumber = Number;
const intrinsicObjectFreeze = Object.freeze;
const intrinsicObjectGetOwnPropertyNames = Object.getOwnPropertyNames;
const intrinsicObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const intrinsicObjectDefineProperties = Object.defineProperties;
const intrinsicArrayBufferIsView = ArrayBuffer.isView;
const intrinsicJSONParse = JSON.parse;
const intrinsicJSONStringify = JSON.stringify;
const intrinsicReflectApply = Reflect.apply;
const intrinsicWeakSetHas = WeakSet.prototype.has;
const intrinsicWeakSetAdd = WeakSet.prototype.add;

function bridgeError(error) {
  let message = 'host bridge failed';
  try {
    message = intrinsicString(error && error.message ? error.message : error);
  } catch {}
  return new intrinsicError(message);
}

function deepFreeze(value, seen) {
  if (value && (typeof value === 'object' || typeof value === 'function')) {
    if (!seen) seen = new intrinsicWeakSet();
    if (intrinsicReflectApply(intrinsicWeakSetHas, seen, [value])) return value;
    intrinsicReflectApply(intrinsicWeakSetAdd, seen, [value]);
    const keys = intrinsicObjectGetOwnPropertyNames(value);
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index];
      const descriptor = intrinsicObjectGetOwnPropertyDescriptor(value, key);
      if (descriptor && 'value' in descriptor) deepFreeze(descriptor.value, seen);
    }
    intrinsicObjectFreeze(value);
  }
  return value;
}

const runtime = {
  cwd: intrinsicString(metadata.cwd),
  homeDir: intrinsicString(metadata.homeDir),
  tmpDir: intrinsicString(metadata.tmpDir),
  write(value) {
    try {
      bridge.emitText('write', null, bridge.formatValue(value));
    } catch (error) {
      throw bridgeError(error);
    }
  },
  async emitImage(image) {
    let payload;
    if (typeof image === 'string') {
      payload = { kind: 'url', url: image };
    } else if (intrinsicArrayBufferIsView(image)) {
      payload = { kind: 'bytes', bytes: image, mimeType: null };
    } else if (image instanceof intrinsicArrayBuffer) {
      payload = {
        kind: 'bytes',
        bytes: new intrinsicUint8Array(image),
        mimeType: null,
      };
    } else if (image && typeof image === 'object' && 'bytes' in image) {
      const bytes = image.bytes;
      let metadata = null;
      if ('metadata' in image && image.metadata !== undefined) {
        metadata = intrinsicJSONStringify(image.metadata);
        if (typeof metadata !== 'string') {
          throw new TypeError('emitImage metadata must be JSON-serializable');
        }
      }
      payload = {
        kind: 'bytes',
        bytes: intrinsicArrayBufferIsView(bytes)
          ? bytes
          : new intrinsicUint8Array(bytes),
        mimeType: typeof image.mimeType === 'string' ? image.mimeType : null,
        metadata,
      };
    } else {
      throw new TypeError('unsupported emitImage input');
    }
    try {
      await bridge.emitImage(payload);
    } catch (error) {
      throw bridgeError(error);
    }
  },
  getHeapStatus() {
    let raw;
    try {
      raw = intrinsicJSONParse(bridge.heapStatus());
    } catch (error) {
      throw bridgeError(error);
    }
    return deepFreeze({
      pid: intrinsicNumber(raw.pid),
      generation: intrinsicNumber(raw.generation),
      rssBytes: intrinsicNumber(raw.rssBytes),
      heapUsedBytes: intrinsicNumber(raw.heapUsedBytes),
      heapTotalBytes: intrinsicNumber(raw.heapTotalBytes),
      heapLimitBytes: intrinsicNumber(raw.heapLimitBytes),
      externalBytes: intrinsicNumber(raw.externalBytes),
      arrayBuffersBytes: intrinsicNumber(raw.arrayBuffersBytes),
    });
  },
  get signal() {
    return bridge.currentSignal();
  },
};

deepFreeze(runtime);

const consoleObject = {};
for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
  consoleObject[level] = function (...args) {
    try {
      bridge.emitText('console', level, bridge.formatArgs(args));
    } catch (error) {
      throw bridgeError(error);
    }
  };
}
deepFreeze(consoleObject);

function setTimeoutWrapper(callback, delay, ...args) {
  if (typeof callback !== 'function') throw new TypeError('callback must be a function');
  try {
    return bridge.scheduleTimer(function invokeTimerCallback() {
      return intrinsicReflectApply(callback, undefined, args);
    }, intrinsicNumber(delay), false);
  } catch (error) {
    throw bridgeError(error);
  }
}
function setIntervalWrapper(callback, delay, ...args) {
  if (typeof callback !== 'function') throw new TypeError('callback must be a function');
  try {
    return bridge.scheduleTimer(function invokeTimerCallback() {
      return intrinsicReflectApply(callback, undefined, args);
    }, intrinsicNumber(delay), true);
  } catch (error) {
    throw bridgeError(error);
  }
}
function clearTimerWrapper(timerId) {
  try {
    bridge.cancelTimer(intrinsicNumber(timerId));
  } catch (error) {
    throw bridgeError(error);
  }
}

intrinsicObjectDefineProperties(globalThis, {
  nodeRepl: { value: runtime, enumerable: true },
  console: { value: consoleObject, enumerable: true },
  setTimeout: { value: setTimeoutWrapper, enumerable: true },
  setInterval: { value: setIntervalWrapper, enumerable: true },
  clearTimeout: { value: clearTimerWrapper, enumerable: true },
  clearInterval: { value: clearTimerWrapper, enumerable: true },
});

`;

// 【補足】セルを評価する vm コンテキストを作成する。
// - Object.create(null) をグローバルにし、必要な Web 標準 API（Buffer, URL, fetch, crypto など）だけを公開する。
// - codeGeneration: { strings: false, wasm: false } で eval / new Function と WebAssembly のコンパイルを禁止する。
// - bridge はホスト側関数への入口で、Object.freeze して BOOTSTRAP_SOURCE に引数として渡す。
// 呼び出し元: initialize()。
function createContext(name) {
  const context = vm.createContext(Object.create(null), {
    name,
    codeGeneration: { strings: false, wasm: false },
  });
  context.globalThis = context;
  context.global = context;
  context.Buffer = Buffer;
  context.URL = URL;
  context.URLSearchParams = URLSearchParams;
  context.TextEncoder = TextEncoder;
  context.TextDecoder = TextDecoder;
  context.AbortController = globalThis.AbortController;
  context.AbortSignal = globalThis.AbortSignal;
  context.structuredClone = globalThis.structuredClone;
  context.fetch = globalThis.fetch;
  context.Headers = globalThis.Headers;
  context.Request = globalThis.Request;
  context.Response = globalThis.Response;
  context.performance = performance;
  context.crypto = webcrypto;
  context.queueMicrotask = globalThis.queueMicrotask;
  context.setImmediate = globalThis.setImmediate;
  context.clearImmediate = globalThis.clearImmediate;
  context.atob = (data) => Buffer.from(data, 'base64').toString('binary');
  context.btoa = (data) => Buffer.from(data, 'binary').toString('base64');
  const bridge = Object.freeze({
    emitText,
    formatValue,
    formatArgs,
    emitImage(payload) {
      const execId = currentExecId();
      if (!activeExec || activeExec.execId !== execId) return;
      const image = resolveImagePayload(payload);
      if (
        activeExec.imageCount >= MAX_RAW_IMAGES ||
        image.data.length > MAX_RAW_IMAGE_CHARS - activeExec.imageChars
      ) {
        activeExec.imagesDropped += 1;
        return;
      }
      activeExec.imageCount += 1;
      activeExec.imageChars += image.data.length;
      send({ type: 'image', execId, ...image });
    },
    heapStatus() {
      return JSON.stringify(heapStatus());
    },
    currentSignal() {
      const execId = currentExecId();
      if (!activeExec || activeExec.execId !== execId) return idleSignal;
      return activeExec.abortController.signal;
    },
    scheduleTimer,
    cancelTimer,
  });
  const bootstrap = vm.compileFunction(
    BOOTSTRAP_SOURCE,
    ['bridge', 'metadata'],
    { parsingContext: context, filename: '<node-repl-bootstrap>' },
  );
  bootstrap(bridge, {
    cwd: config.cwd,
    homeDir: config.homeDir,
    tmpDir: config.tmpDir,
  });
  return context;
}

// 【補足】ホストからの 'init' メッセージを処理する。設定を保存し、コンテキストとモジュールローダーを作成して
// 'ready' を返す。2 回目の init や不正な世代番号は fatal 扱い。
function initialize(message) {
  if (config) throw new Error('kernel was initialized twice');
  if (!Number.isInteger(message.generation) || message.generation < 1) {
    throw new Error('invalid kernel generation');
  }
  generation = message.generation;
  config = {
    cwd: String(message.cwd),
    homeDir: String(message.homeDir),
    tmpDir: String(message.tmpDir),
    preloadCua: message.preloadCua === true,
    moduleRoots: [...message.moduleRoots],
    readableRoots: [...message.readableRoots],
  };
  untrustedContext = createContext('qwen-node-repl-untrusted');
  loader = createModuleLoader({
    untrustedContext,
    cwd: config.cwd,
    moduleRoots: config.moduleRoots,
    readableRoots: config.readableRoots,
  });
  send({ type: 'ready', generation, pid: process.pid });
}

// 【補足】現在の束縛名をソートして返す（execResult でホストに通知する）。
function sortedBindingNames() {
  return [...bindings.keys()].sort();
}

// 【補足】{ name, kind } の配列を名前順で返す。ホスト側スナップショットとの一致確認に使う。
function sortedBindingDescriptors() {
  return [...bindings]
    .map(([name, binding]) => ({ name, kind: binding.kind }))
    .sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
}

// 【補足】ホストが送ってきた previousBindings とカーネル側の束縛一覧が完全一致するか確認する。
function sameBindings(left, right) {
  if (!Array.isArray(left) || left.length !== right.length) return false;
  return left.every(
    (binding, index) =>
      binding &&
      binding.name === right[index].name &&
      binding.kind === right[index].kind,
  );
}

// 【補足】セル変換結果の bindingExports から「束縛名 → 種別（const/let など）」のマップを作る。
function bindingKinds(bindingExports) {
  return new Map(
    bindingExports.map(({ bindingName, bindingKind }) => [
      bindingName,
      bindingKind,
    ]),
  );
}

// 【補足】エラーで終わったセルについて、セルが途中まで実行した時点の束縛スナップショット
// （cell-transform.ts が生成する snapshot export）を読み取る。読めなければ null を返し、
// 呼び出し側はセル実行前の束縛に戻す。
function readPartialSnapshot(module, exportName, kinds) {
  try {
    const snapshot = module.namespace[exportName];
    if (!snapshot || typeof snapshot !== 'object') return null;
    const next = new Map();
    for (const name of Object.keys(snapshot)) {
      const kind = kinds.get(name);
      if (kind)
        next.set(name, {
          value: snapshot[name].value,
          reference: snapshot[name].binding,
          kind,
        });
    }
    return next;
  } catch {
    return null;
  }
}

// 【補足】成功したセルのモジュール名前空間から、各束縛の値と参照オブジェクト（{ value } を持つ）を読み取る。
function readSuccessfulBindings(module, bindingExports) {
  const next = new Map();
  for (const { bindingName, bindingKind, exportName } of bindingExports) {
    next.set(bindingName, {
      value: module.namespace[exportName].value,
      reference: module.namespace[exportName],
      kind: bindingKind,
    });
  }
  return next;
}

// 【補足】束縛をチェックポイントの状態に巻き戻す。const 以外は参照オブジェクトの value も書き戻し、
// 前のセルの変数を共有している他のモジュールからも元の値が見えるようにする。
function restoreBindings(checkpoint) {
  for (const binding of checkpoint.values()) {
    if (binding.kind !== 'const') binding.reference.value = binding.value;
  }
  bindings = checkpoint;
}

// 【補足】ホストからの 'exec' メッセージを処理し、1 つのセルを実行する中心処理。
// 1. 同時実行の禁止と、ホスト・カーネル間の束縛スナップショットの一致を確認する。
// 2. exec（実行状態）を作り、AbortController の signal に waitUntil / guardAwait / guardAsyncIterable を生やす。
// 3. asyncContext.run() で execId を紐づけた状態で、前回までの遅延した未処理拒否を出力し、セルを生成・評価する。
//    評価（evaluation）とキャンセル（cancellation）の Promise.race で、先に終わった方を採用する。
// 4. 成功なら束縛を更新して status 'ok' を送る。
// 5. 失敗なら status を cancelled / timeout / error に分類し、キャンセル系はタイマー解除とバリア待ちを行う。
//    error のときは途中までのスナップショット、それ以外はセル実行前の束縛に戻して結果を送る。
// 呼び出し元: routeMessage()（operationChain で直列化される）。
async function handleExec(message) {
  if (!config || !loader) throw new Error('kernel is not initialized');
  if (activeExec) throw new Error('kernel received overlapping executions');
  if (pendingCancelExecId !== null && pendingCancelExecId !== message.execId) {
    pendingCancelExecId = null;
  }
  const expected = sortedBindingDescriptors();
  if (!sameBindings(message.previousBindings, expected)) {
    throw new Error('host and kernel binding snapshots are out of sync');
  }
  const nextBindingKinds = bindingKinds(message.bindingExports);
  const entryBindings = new Map(
    [...bindings].map(([name, binding]) => [
      name,
      { ...binding, value: binding.reference.value },
    ]),
  );

  const exec = {
    execId: message.execId,
    abortController: new globalThis.AbortController(),
    cancel: null,
    cancelRequested: false,
    cancellationBarriers: new Set(),
    rawTextBytes: 0,
    textEventCount: 0,
    rawTextTruncated: false,
    imageCount: 0,
    imageChars: 0,
    imagesDropped: 0,
  };
  Object.defineProperty(exec.abortController.signal, 'waitUntil', {
    value: (value) => trackCancellationBarrier(exec, value),
  });
  Object.defineProperty(exec.abortController.signal, 'guardAwait', {
    value: (value) => guardCancellationContinuation(exec, value),
  });
  Object.defineProperty(exec.abortController.signal, 'guardAsyncIterable', {
    value: (value) => guardAsyncIterable(exec, value),
  });
  activeExec = exec;
  let cellModule = null;
  try {
    await asyncContext.run({ execId: message.execId }, async () => {
      // Surface any rejection that settled between cells before running this one.
      // このセルを実行する前に、セルとセルの間で発生した Promise 拒否を表に出す。
      while (lateRejections.length > 0) {
        emitText('console', 'error', lateRejections.shift());
      }
      const cell = loader.createCell(
        message.source,
        path.join(
          config.cwd,
          `.qwen_node_repl_cell_${generation}_${message.execId}.mjs`,
        ),
        bindings,
      );
      cellModule = cell.module;
      let rejectCancellation;
      const cancellation = new Promise((_, reject) => {
        rejectCancellation = reject;
      });
      // 【補足】キャンセル処理。signal を abort し、このセルのタイマーを解除したうえで、
      // 登録済みのキャンセルバリア（waitUntil）がすべて決着してから cancellation を reject する。
      activeExec.cancel = () => {
        if (
          activeExec?.execId !== message.execId ||
          activeExec.cancelRequested
        ) {
          return;
        }
        activeExec.cancelRequested = true;
        activeExec.abortController.abort();
        clearTimersForExec(message.execId);
        const barriers = [...activeExec.cancellationBarriers];
        if (barriers.length === 0) {
          rejectCancellation(new CellCancelledError());
          return;
        }
        void Promise.allSettled(barriers).then(() => {
          rejectCancellation(new CellCancelledError());
        });
      };
      // 【補足】exec 処理より先に cancel が届いていた場合は、ここで即座にキャンセルする。
      if (pendingCancelExecId === message.execId) {
        pendingCancelExecId = null;
        activeExec.cancel();
      }
      const evaluation = (async () => {
        // 【補足】preloadCua が有効なら、初回のセル実行時に Computer Use SDK（@qwen-code/cua-sdk）を
        // 動的 import し、globalThis.cua として注入する（遅延読み込みで起動を軽くする）。
        if (config.preloadCua && !untrustedContext.cua) {
          const { createCua } = await import('@qwen-code/cua-sdk/runtime');
          if (exec.cancelRequested || activeExec !== exec)
            throw new CellCancelledError();
          const runtime = untrustedContext.nodeRepl;
          Object.defineProperty(untrustedContext, 'cua', {
            value: createCua(runtime),
            enumerable: true,
          });
          untrustedContext.cua.rewriteDocumentation();
        }
        if (exec.cancelRequested || activeExec !== exec)
          throw new CellCancelledError();
        // 【補足】timeout は同期実行部分の上限（超えると ERR_SCRIPT_EXECUTION_TIMEOUT）。
        await cell.evaluate({ timeout: message.timeoutMs });
      })();
      // 【補足】race で負けた側の拒否が unhandledRejection にならないよう、空の catch を付けておく。
      void evaluation.catch(() => undefined);
      await Promise.race([evaluation, cancellation]);
      if (activeExec.cancelRequested) throw new CellCancelledError();
      bindings = readSuccessfulBindings(cell.module, message.bindingExports);
    });
    send({
      type: 'execResult',
      execId: message.execId,
      status: 'ok',
      bindingNames: sortedBindingNames(),
      rawTextTruncated: activeExec.rawTextTruncated,
      imagesDropped: activeExec.imagesDropped,
    });
  } catch (error) {
    const described = describeThrown(error);
    const status =
      error instanceof CellCancelledError
        ? 'cancelled'
        : described.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
          ? 'timeout'
          : 'error';
    if (status === 'cancelled' || status === 'timeout') {
      exec.cancelRequested = true;
      if (!exec.abortController.signal.aborted) exec.abortController.abort();
      clearTimersForExec(message.execId);
      // Cancellable native APIs register their terminal promise through
      // signal.waitUntil. The JavaScript continuation stops immediately, but
      // the cell is not reported terminal until already-dispatched native work
      // has reached a known final state.
      //
      // 日本語
      // キャンセル可能なネイティブ API は、終端の Promise を signal.waitUntil で登録する。
      // JavaScript の継続は即座に止まるが、既に送出されたネイティブ処理が確定した最終状態に
      // 到達するまでは、セルを終了（terminal）として報告しない。
      await Promise.allSettled([...exec.cancellationBarriers]);
    }
    if (status === 'error' && cellModule) {
      const partial = readPartialSnapshot(
        cellModule,
        message.snapshotExportName,
        nextBindingKinds,
      );
      restoreBindings(partial ?? entryBindings);
    } else {
      restoreBindings(entryBindings);
    }
    send({
      type: 'execResult',
      execId: message.execId,
      status,
      bindingNames: sortedBindingNames(),
      rawTextTruncated: activeExec.rawTextTruncated,
      imagesDropped: activeExec.imagesDropped,
      errorName: described.name,
      errorMessage: described.message,
      ...(described.stack ? { errorStack: described.stack } : {}),
      ...(described.code ? { errorCode: described.code } : {}),
      ...(described.details ? { errorDetails: described.details } : {}),
    });
  } finally {
    activeExec = null;
  }
}

// 【補足】'cancel' メッセージの処理。operationChain を通さず即座に処理される（routeMessage 参照）。
// 対象のセルが実行中ならキャンセルし、まだ始まっていなければ pendingCancelExecId に記録しておく。
function handleCancel(message) {
  if (activeExec?.execId === message.execId) {
    activeExec.cancel?.();
    return;
  }
  pendingCancelExecId = message.execId;
}

// 【補足】'addModuleRoot' メッセージの処理。bare パッケージ名の解決に使う node_modules を追加する
// （ホスト側 kernel-manager.ts の addModuleRoot() → sendAddRoot() から届く）。重複は無視する。
function handleAddModuleRoot(message) {
  if (!config) throw new Error('kernel is not initialized');
  const root = {
    path: String(message.root.path),
    canonicalPath: String(message.root.canonicalPath),
  };
  if (
    !config.moduleRoots.some(
      (candidate) => candidate.canonicalPath === root.canonicalPath,
    )
  ) {
    config.moduleRoots.push(root);
  }
  send({
    type: 'addModuleRootResult',
    requestId: message.requestId,
    ok: true,
  });
}

// 【補足】カーネルを終了する。実行中のセルを中断し、タイマーを全解除し、Computer Use のリソースを
// 非同期破棄（Symbol.asyncDispose）する。removeSessionTmpDir が true（ホストとの接続が切れて
// 孤児になった場合）ならセッション用一時ディレクトリも削除する。
// 後始末がハングしても 2 秒後に強制終了する安全網を張っている（unref() でイベントループを延命させない）。
async function shutdown(removeSessionTmpDir = false) {
  if (shuttingDown) return;
  shuttingDown = true;
  activeExec?.abortController.abort();
  clearAllTimers();
  const forceExit = hostSetTimeout(() => process.exit(0), 2000);
  forceExit.unref();
  try {
    await untrustedContext?.cua?.[Symbol.asyncDispose]?.();
  } catch (error) {
    process.stderr.write(
      `Computer Use cleanup failed: ${error?.message ?? String(error)}\n`,
    );
  }
  if (removeSessionTmpDir) {
    try {
      if (config?.tmpDir) {
        fs.rmSync(config.tmpDir, { recursive: true, force: true });
      }
    } catch {
      // The orphan is already exiting; cleanup remains best-effort.
      // 孤児プロセスは既に終了しつつあるので、後始末はベストエフォート（失敗しても無視）とする。
    }
  }
  protocolInput.destroy();
  protocolOutput.end(() => process.exit(0));
  hostSetTimeout(() => process.exit(0), 100).unref();
}

// 【補足】回復不能なエラー（プロトコル違反など）をホストに 'fatal' として通知し、終了コード 1 で終了する。
function fatal(error) {
  const described = describeThrown(error);
  send({ type: 'fatal', message: described.message });
  hostSetTimeout(() => process.exit(1), 10).unref();
}

// 【補足】受信メッセージの振り分け。shutdown と cancel は即時処理し、それ以外（init / exec / addModuleRoot）は
// operationChain に連結して 1 つずつ順番に処理する（exec 実行中に別の exec が始まらないようにするため）。
// 処理中の例外はすべて fatal() に送られる。
function routeMessage(message) {
  if (!message || typeof message !== 'object') {
    throw new Error('protocol message must be an object');
  }
  if (message.type === 'shutdown') {
    shutdown();
    return;
  }
  if (message.type === 'cancel') {
    handleCancel(message);
    return;
  }
  operationChain = operationChain
    .then(async () => {
      if (message.type === 'init') initialize(message);
      else if (message.type === 'exec') await handleExec(message);
      else if (message.type === 'addModuleRoot') handleAddModuleRoot(message);
      else
        throw new Error(`unknown host message type: ${String(message.type)}`);
    })
    .catch(fatal);
}

let inputBuffer = '';
let inputBufferBytes = 0;
// Index to start scanning for the next newline. Reset to 0 if a drain is ever
// interrupted, so complete frames left in the buffer are not skipped.
// 次の改行を探し始める位置。取り出し処理（drain）が途中で中断された場合は 0 に戻し、
// バッファに残った完全なフレームを読み飛ばさないようにする。
let inputScanFrom = 0;
// 【補足】ホストからのデータ受信処理。チャンクをバッファに追記し、改行ごとに 1 フレームとして JSON.parse して
// routeMessage() に渡す。前回までに改行がないと確認済みの位置（inputScanFrom）から探索して再走査を避ける。
// 改行の来ない巨大フレーム（64 MiB 超）は fatal にしてバッファを破棄する。
// 入出力ストリームの終了・エラーはホストが消えたことを意味するので、一時ディレクトリごと後始末して終了する。
protocolInput.setEncoding('utf8');
protocolInput.on('data', (chunk) => {
  const searchFrom = inputScanFrom;
  inputBuffer += chunk;
  inputBufferBytes += Buffer.byteLength(chunk, 'utf8');
  let drained = false;
  try {
    let newline = inputBuffer.indexOf('\n', searchFrom);
    while (newline !== -1) {
      const line = inputBuffer.slice(0, newline);
      inputBuffer = inputBuffer.slice(newline + 1);
      inputBufferBytes = Math.max(
        0,
        inputBufferBytes - Buffer.byteLength(line, 'utf8') - 1,
      );
      if (line.trim()) {
        try {
          routeMessage(JSON.parse(line));
        } catch (error) {
          fatal(error);
        }
      }
      newline = inputBuffer.indexOf('\n');
    }
    drained = true;
  } finally {
    inputScanFrom = drained ? inputBuffer.length : 0;
  }
  if (inputBufferBytes > 64 * 1024 * 1024) {
    fatal(new Error('host protocol frame exceeded 67108864 bytes'));
    inputBuffer = '';
    inputBufferBytes = 0;
    inputScanFrom = 0;
  }
});
protocolInput.on('end', () => shutdown(true));
protocolInput.on('error', () => shutdown(true));
protocolOutput.on('error', () => shutdown(true));

// 【補足】未処理の Promise 拒否でカーネルが落ちないよう捕捉する（Node.js の既定ではプロセスが終了する）。
process.on('unhandledRejection', (error) => {
  const message = `Uncaught (in promise) ${describeThrown(error).message}`;
  // emitText is gated on the active exec, but rejections routinely settle just
  // AFTER the cell returns (a dangling promise, a timer callback). Reporting
  // them into the current exec when one is active, and otherwise buffering them
  // for the next cell, keeps them visible instead of vanishing silently.
  //
  // 日本語
  // emitText は実行中のセルでしか出力しないが、Promise の拒否はセルが返った「直後」に決着することがよくある
  // （放置された Promise やタイマーのコールバックなど）。実行中のセルがあればそこへ報告し、
  // なければ次のセル用にバッファしておくことで、黙って消えずに見えるようにする。
  if (activeExec) {
    asyncContext.run({ execId: activeExec.execId }, () => {
      emitText('console', 'error', message);
    });
    return;
  }
  if (lateRejections.length < MAX_LATE_REJECTIONS) {
    lateRejections.push(message);
  }
});
process.on('SIGTERM', () => shutdown());
process.on('SIGINT', () => shutdown());
