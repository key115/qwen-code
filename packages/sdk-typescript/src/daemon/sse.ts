/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonEvent } from './types.js';

// 【補足】このファイルの役割:
// SSE（Server-Sent Events: HTTP レスポンスを開いたままサーバーが `data: ...` 形式のテキストを
// 少しずつ送り続ける仕組み）のストリームを読み、1 フレームずつ JSON イベントに変換する。
// - parseSseStream(): デーモンのイベントストリーム（DaemonEvent）用。RestSseTransport.ts、DaemonClient.ts から使われる
// - parseNamedSseStream(): `event:` 行で種類を表す形式用（アーティファクト生成ストリームなど）。DaemonClient.ts から使われる
// - consumeFrames(): バッファから完成したフレームを切り出す共通関数。AcpHttpTransport.ts でも再利用
// 戻り値の AsyncGenerator は `for await (const ev of parseSseStream(body)) { ... }` で 1 件ずつ取り出せる
// （Java の Iterator の非同期版に近い）。

/**
 * Bd10T: typed error raised by `parseSseStream` on framing-level
 * violations (today: buffer-overflow from a non-SSE upstream that
 * never emits the `\n\n` separator). Lets SDK consumers distinguish
 * "the upstream isn't an SSE stream" from generic network failures
 * via `err instanceof SseFramingError` instead of fragile string
 * matching on `err.message`.
 *
 * 日本語
 * （Bd10T はレビュー指摘の識別子）`parseSseStream` がフレーミング（フレームの区切り）レベルの
 * 違反を検出したときに投げる型付きエラー（現時点では、`\n\n` 区切りを一切送らない非 SSE の
 * 上流によるバッファあふれ）。SDK 利用者は `err.message` の脆い文字列照合ではなく
 * `err instanceof SseFramingError` で「上流が SSE ストリームではない」ことを一般的な
 * ネットワーク障害と区別できる。
 */
export class SseFramingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SseFramingError';
  }
}

/**
 * Parse an SSE-encoded event-stream `Response.body` into a stream of
 * `DaemonEvent`s.
 *
 * Field handling follows the EventSource spec subset the daemon emits
 * (`packages/cli/src/serve/server.ts` `formatSseFrame`):
 *   - Frames are separated by a blank line. Both `\n\n` and `\r\n\r\n`
 *     are accepted; CRLF can show up when an intermediary (corporate
 *     proxy, some Node http servers) normalizes line endings.
 *   - Comment lines (`: ...`) and the `retry:` directive are ignored.
 *   - The `data` field is parsed as JSON and yielded as the event payload;
 *     `id` and `event` fields are encoded redundantly inside the JSON
 *     data payload by the daemon, so we don't need to surface them
 *     separately.
 *   - Malformed frames (non-JSON `data`, missing `data`) are skipped
 *     silently so a single bad frame can't poison the iterator.
 *
 * The body stream is cancelled in `finally` so `for await … break` paths and
 * AbortSignal cancellation both clean up cleanly.
 *
 * 日本語
 * SSE 形式でエンコードされた event-stream の `Response.body` を解析し、`DaemonEvent` のストリームにする。
 *
 * フィールドの扱いは、デーモンが送る EventSource 仕様のサブセット
 * （`packages/cli/src/serve/server.ts` の `formatSseFrame`）に従う:
 *   - フレームは空行で区切られる。`\n\n` と `\r\n\r\n` の両方を受け付ける。
 *     中継者（企業のプロキシや一部の Node HTTP サーバー）が改行コードを正規化すると CRLF が現れることがある。
 *   - コメント行（`: ...`）と `retry:` 指示は無視する。
 *   - `data` フィールドは JSON として解析し、イベントの中身として返す。
 *     `id` と `event` フィールドはデーモンが JSON の data 内にも重複して入れているので、別途取り出す必要はない。
 *   - 不正なフレーム（JSON でない `data`、`data` が無い）は黙って読み飛ばし、
 *     1 つの壊れたフレームでイテレーター全体が使えなくならないようにする。
 *
 * 本体ストリームは `finally` でキャンセルされるため、`for await … break` で抜けた場合も
 * AbortSignal による中断の場合も、きれいに後始末される。
 *
 * 【注意: 実装との差異】このコメントは parseSseStream（下方）の説明だが、MAX_BUF_CHARS の
 * JSDoc の直前に置かれており、関数の直上にはない（位置がずれている）。内容自体は parseSseStream に当てはまる。
 */
/**
 * Hard cap on accumulated unread UTF-16 code units (`buf.length`)
 * before we abort the stream as malformed. SSE frames are typically a
 * few hundred bytes; even a heavily-batched provider rarely crosses
 * 64 KiB. A buffer that grows past 16 Mi code units is a strong
 * signal that the upstream is NOT SSE — e.g. a misconfigured proxy
 * returned a non-streaming body, or the server never emits the
 * `\n\n` separator. Without a cap, `buf` grows until the consumer
 * OOMs.
 *
 * The cap is **code units, not bytes** (BRker). JS strings are
 * stored as UTF-16 (sometimes Latin-1 under the hood, depending on
 * engine string representation), so `buf.length` is NOT a reliable
 * byte-count proxy — a mostly-ASCII payload uses ~1 byte per code
 * unit on V8's Latin-1 path, while supplementary code points (a
 * single user-perceived character like an emoji) cost 2 code units
 * per source byte after decode. We cap on what we can cheaply
 * measure (`buf.length`); the *intent* is "stop runaway non-SSE
 * bodies", not exact memory accounting. Operators that need a
 * tighter byte-precise bound should put a reverse proxy in front of
 * the daemon with a request-size limit. 16 Mi code units is generous
 * enough that legitimate SSE traffic won't hit it under any sane
 * encoding mix.
 *
 * 日本語
 * 未読のまま溜まった UTF-16 コードユニット数（`buf.length`）の上限。これを超えたら不正な
 * ストリームとして打ち切る。SSE フレームは通常数百バイトで、大量にまとめて送るプロバイダーでも
 * 64 KiB を超えることはまれ。16 Mi コードユニットを超えて増え続けるバッファは、上流が SSE で
 * *ない* 強い兆候である（例: 設定ミスのプロキシが非ストリーミングの本文を返した、サーバーが
 * `\n\n` 区切りを一切送らない）。上限がないと `buf` は利用側がメモリ不足（OOM）になるまで増え続ける。
 *
 * 上限は **バイトではなくコードユニット** 単位（BRker）。JS の文字列は UTF-16 で保持される
 * （エンジン内部では Latin-1 のこともある）ため、`buf.length` はバイト数の信頼できる代わりにならない。
 * ほぼ ASCII の内容なら V8 の Latin-1 経路で 1 コードユニットあたり約 1 バイトだが、
 * 補助平面の文字（絵文字のような見た目 1 文字）はデコード後に 2 コードユニットになる。
 * ここでは安く測れる `buf.length` で制限しており、*意図* は「暴走する非 SSE 本文を止める」ことで、
 * 正確なメモリ計算ではない。バイト単位で厳密に制限したい運用者は、デーモンの前に
 * リクエストサイズ制限付きのリバースプロキシを置くこと。16 Mi コードユニットは十分に大きく、
 * まともな文字種の組み合わせなら正当な SSE 通信が引っかかることはない。
 */
const MAX_BUF_CHARS = 16 * 1024 * 1024;

// 【補足】parseNamedSseStream が返す 1 フレーム。event は `event:` 行の値（無ければ未設定）、
// data は `data:` 行を JSON 解析したオブジェクト。
export interface NamedSseFrame {
  event?: string;
  data: Record<string, unknown>;
}

// 【補足】SSE 本文を読み進めてフレームを 1 つずつ yield する共通の非同期ジェネレーター（async function*）。
// parse 引数でフレーム文字列→値の変換方法を差し替えることで、parseSseStream / parseNamedSseStream の
// 両方に使い回している。label はエラーメッセージ用の呼び出し元名。
// 処理の流れ:
//   1. reader.read() でバイト列のチャンクを受け取り、TextDecoder で文字列にして buf に追記
//   2. consumeFrames(buf) で完成したフレーム（空行区切り）を切り出して parse → yield
//   3. 区切りがまだ来ていない残り（tail）は buf に残して次のチャンクを待つ
//   4. ストリーム終了（done）時は、デコーダーに残ったバイトも含めて最後のフレームを処理する
// どの経路で終わっても finally で reader をキャンセルし、abort リスナーを外す。
async function* walkSseFrames<T>(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  parse: (raw: string) => T | undefined,
  label: string,
): AsyncGenerator<T> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';

  // Wire abort to `reader.cancel()` so an idle/stalled upstream
  // doesn't trap the generator inside `await reader.read()`. Polling
  // `signal.aborted` between reads (the previous behavior) is fine
  // when frames are flowing, but if the stream sits silent and
  // somebody calls `controller.abort()`, the generator stays parked
  // on the pending `read()` until the upstream eventually closes —
  // contradicting this function's "AbortSignal cancellation cleans
  // up cleanly" contract. `reader.cancel()` is a no-op if already
  // cancelled, so racing the listener with the finally cleanup is
  // safe.
  //
  // 日本語
  // abort（中断）を `reader.cancel()` に結び付け、アイドル状態・停止した上流のせいで
  // ジェネレーターが `await reader.read()` の中で動けなくなるのを防ぐ。読み取りの合間に
  // `signal.aborted` を見るだけ（以前の実装）でもフレームが流れている間は問題ないが、
  // ストリームが無音のまま誰かが `controller.abort()` を呼ぶと、上流が閉じるまで保留中の
  // `read()` で止まったままになり、「AbortSignal による中断はきれいに後始末される」という
  // この関数の約束に反する。`reader.cancel()` は既にキャンセル済みなら何もしないので、
  // リスナーと finally の後始末が競合しても安全。
  // 【補足】`{ once: true }` で一度発火したらリスナーは自動的に外れる。既に中断済みなら即座に cancel する。
  let onAbort: (() => void) | undefined;
  if (signal) {
    onAbort = () => {
      reader.cancel().catch(() => {
        /* already cancelled or detached （既にキャンセル済み、または切り離し済み） */
      });
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    while (true) {
      // Pre-read fast-path check: if abort already fired, return
      // without entering `read()`. The listener-driven cancel above
      // covers the parked-read case; this covers the
      // already-aborted-when-loop-iterates case.
      //
      // 日本語
      // 読み取り前の高速チェック: 既に中断されていれば `read()` に入らずに終了する。
      // 上のリスナーによる cancel は「read() で待機中」の場合を、これは「ループが回った時点で
      // 既に中断済み」の場合をカバーする。
      if (signal?.aborted) {
        return;
      }
      // BlqF_: wrap `reader.read()` so an abort-driven body-stream
      // error doesn't bubble. `reader.cancel()` (fired by the abort
      // listener above) settles the reader cleanly on most paths,
      // but undici-on-abort can also reject the in-flight `read()`
      // with an AbortError / "BodyStreamBuffer was aborted". The
      // public contract says "abort cancels cleanly" — so if we
      // catch a rejection AFTER the signal already aborted, treat
      // it as clean completion. Re-throw for any other failure so
      // consumers still see real upstream errors (network drop,
      // unexpected close, etc.) on streams they didn't abort.
      //
      // 日本語
      // （BlqF_ はレビュー指摘の識別子）`reader.read()` を try で包み、中断によって起きた
      // 本文ストリームのエラーが外に漏れないようにする。上の abort リスナーが呼ぶ `reader.cancel()` は
      // たいていの経路で reader をきれいに終わらせるが、undici（Node の fetch 実装）は中断時に
      // 実行中の `read()` を AbortError / "BodyStreamBuffer was aborted" で reject することもある。
      // 公開仕様は「中断はきれいに終わる」なので、シグナルが既に中断済みの後に reject を受けたら
      // 正常終了として扱う。それ以外の失敗は再スローし、中断していないストリームの本当の上流エラー
      // （ネットワーク切断、予期しない切断など）は利用者に届くようにする。
      let value: Uint8Array | undefined;
      let done: boolean;
      try {
        ({ value, done } = await reader.read());
      } catch (err) {
        if (signal?.aborted) return;
        throw err;
      }
      if (signal?.aborted) return;
      if (done) {
        // Flush any bytes the decoder is still holding for an incomplete
        // multi-byte UTF-8 sequence at the tail. Without this, the last
        // character of the last frame can be silently dropped.
        //
        // 日本語
        // 末尾で不完全なマルチバイト UTF-8 文字のためにデコーダーが保持しているバイトを吐き出す。
        // これをしないと最後のフレームの最後の 1 文字が黙って失われることがある。
        // 【補足】decode(value, { stream: true }) は文字の途中で切れたバイトを次回に持ち越すので、
        // 最後に引数なしの decode() で残りを確定させる必要がある。
        buf += decoder.decode();
        if (buf.length > 0) {
          // Use the same `consumeFrames` walker as the main loop
          // so a multi-byte split that completed multiple frame
          // separators in the trailing decode flush still yields
          // every frame instead of being merged into one parse.
          // The previous `splitFrames(buf)` returned `[buf]` (a
          // single-frame fallback) which silently dropped events.
          //
          // 日本語
          // メインループと同じ `consumeFrames` で走査する。末尾のデコード吐き出しで分割されていた
          // マルチバイト文字が完成し、複数のフレーム区切りがそろった場合でも、1 つにまとめて解析せず
          // すべてのフレームを返すため。以前の `splitFrames(buf)` は `[buf]`（1 フレーム扱いの代替）を
          // 返していたため、イベントが黙って失われていた。
          const consumed = consumeFrames(buf);
          for (const raw of consumed.frames) {
            const frame = parse(raw);
            if (frame) yield frame;
          }
          // Anything left over after the last separator is a
          // legitimate trailing fragment (no `\n\n` ever arrived);
          // try to parse it once as a final attempt.
          //
          // 日本語
          // 最後の区切りの後に残ったものは正当な末尾断片（`\n\n` が来ないまま終わった）なので、
          // 最後の試みとして一度だけ解析してみる。
          if (consumed.tail.length > 0) {
            const frame = parse(consumed.tail);
            if (frame) yield frame;
          }
        }
        return;
      }
      buf += decoder.decode(value, { stream: true });
      // Unbounded buffer is a memory-pressure vector — see MAX_BUF_CHARS.
      // 上限のないバッファはメモリ圧迫の原因になる — MAX_BUF_CHARS を参照。
      if (buf.length > MAX_BUF_CHARS) {
        throw new SseFramingError(
          `${label}: unread buffer exceeded ${MAX_BUF_CHARS} ` +
            `UTF-16 code units without a frame separator — upstream likely not SSE`,
        );
      }
      const consumed = consumeFrames(buf);
      if (consumed.frames.length > 0) {
        for (const raw of consumed.frames) {
          if (signal?.aborted) return;
          const frame = parse(raw);
          if (frame) yield frame;
        }
      }
      buf = consumed.tail;
    }
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
    // `reader.cancel()` cancels the body stream and unblocks pending reads. It
    // does not reliably close a fetch socket in every runtime (notably Bun),
    // so the transport that owns the request must also abort its fetch signal.
    //
    // 日本語
    // `reader.cancel()` は本文ストリームをキャンセルし、保留中の読み取りを解放する。ただし
    // すべてのランタイム（特に Bun）で fetch のソケットを確実に閉じるわけではないので、
    // リクエストを持つ transport 側でも fetch のシグナルを abort する必要がある。
    try {
      await reader.cancel();
    } catch {
      /* already cancelled or detached （既にキャンセル済み、または切り離し済み） */
    }
  }
}

// 【補足】デーモンのイベントストリーム用の公開関数。各フレームを parseFrame で DaemonEvent に変換する。
// 呼び出し元: daemon/RestSseTransport.ts（セッションイベントの購読）、daemon/DaemonClient.ts。
export function parseSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<DaemonEvent> {
  return walkSseFrames(body, signal, parseFrame, 'parseSseStream');
}

/**
 * Parse an SSE stream whose event discriminator is carried on the `event:`
 * field rather than inside the JSON `data` payload (e.g.
 * `ArtifactLibraryStream` via `formatGenerationSse`). Shares the same frame
 * walker, 16 Mi buffer cap, and abort-driven reader cleanup as
 * `parseSseStream`.
 *
 * 日本語
 * イベントの種別を JSON の `data` の中ではなく `event:` フィールドで示す SSE ストリームを解析する
 * （例: `formatGenerationSse` を経由する `ArtifactLibraryStream`）。フレーム走査、16 Mi のバッファ上限、
 * 中断時の reader 後始末は `parseSseStream` と共通。
 */
export function parseNamedSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<NamedSseFrame> {
  return walkSseFrames(body, signal, parseNamedFrame, 'parseNamedSseStream');
}

/**
 * Walk `buf` and pull off every complete frame (either `\n\n` or
 * `\r\n\r\n` separator). Returns the frames + the unconsumed tail.
 *
 * Exported so other SSE readers (e.g. the ACP transport's raw JSON-RPC frame
 * parser) reuse this CRLF-aware boundary scan instead of reimplementing it.
 *
 * 日本語
 * `buf` を走査し、完成しているフレーム（区切りは `\n\n` または `\r\n\r\n`）をすべて取り出す。
 * フレームの配列と、まだ消費していない末尾（tail）を返す。
 *
 * 他の SSE リーダー（例: ACP transport の生 JSON-RPC フレーム解析）が、CRLF 対応の境界走査を
 * 再実装せずに再利用できるよう export している。
 * 【補足】例: buf = 'data: {"a":1}\n\ndata: {"b"' → frames = ['data: {"a":1}'], tail = 'data: {"b"'
 */
export function consumeFrames(buf: string): {
  frames: string[];
  tail: string;
} {
  const frames: string[] = [];
  let cursor = 0;
  // BX9_a + BeFHR + BeFId: scan for `\n\n` first; on hit, look for
  // an earlier `\r\n\r\n` within the window `[cursor, lf)` ONLY by
  // slicing before scanning (Node's `String.indexOf` has no upper-
  // bound argument). On the LF-not-found path, fall back to a full
  // CRLF scan over the remainder. Net cost in the common LF-only
  // case is one full scan + one bounded scan over the matched
  // frame's bytes (small).
  //
  // 日本語
  // （BX9_a などはレビュー指摘の識別子）まず `\n\n` を探す。見つかったら、それより前の範囲
  // `[cursor, lf)` に `\r\n\r\n` があるかを、範囲を切り出してから探す（Node の `String.indexOf` には
  // 検索終端を指定する引数がないため）。LF 区切りが見つからない場合は、残り全体に対して CRLF を探す。
  // LF のみという一般的なケースでのコストは、全体走査 1 回＋一致したフレーム分（小さい）の走査 1 回。
  while (cursor < buf.length) {
    const lf = buf.indexOf('\n\n', cursor);
    if (lf === -1) {
      // No LF separator left — try the CRLF fallback.
      // LF の区切りが残っていない — CRLF での代替を試す。
      const crlf = buf.indexOf('\r\n\r\n', cursor);
      if (crlf === -1) break;
      frames.push(buf.slice(cursor, crlf));
      cursor = crlf + 4;
      continue;
    }
    // An LF exists. Look for a CRLF that appears earlier
    // (mixed-encoding edge case) by searching ONLY the
    // pre-LF window so we don't pay for a full-remainder scan
    // every iteration.
    //
    // 日本語
    // LF 区切りはある。それより前に CRLF 区切りがないか（改行コード混在という珍しいケース）を、
    // LF より前の範囲だけで探す。毎回残り全体を走査するコストを避けるため。
    const window = buf.slice(cursor, lf);
    const crlfInWindow = window.indexOf('\r\n\r\n');
    if (crlfInWindow !== -1) {
      const crlf = cursor + crlfInWindow;
      frames.push(buf.slice(cursor, crlf));
      cursor = crlf + 4;
    } else {
      frames.push(buf.slice(cursor, lf));
      cursor = lf + 2;
    }
  }
  return { frames, tail: buf.slice(cursor) };
}

// 【補足】1 フレームの文字列から `event:` の値と `data:` 行の中身を取り出す。
// 複数の `data:` 行は仕様どおり改行で連結する。`data:` 行が 1 つもなければ undefined
// （コメント行だけのキープアライブ用フレームなど）。
function extractFrameFields(raw: string):
  | {
      event?: string;
      dataText: string;
    }
  | undefined {
  if (!raw) return undefined;
  let event: string | undefined;
  const dataLines: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('event:')) {
      const rest = line.slice(6);
      event = (rest.startsWith(' ') ? rest.slice(1) : rest).trim() || undefined;
    } else if (line.startsWith('data:')) {
      const rest = line.slice(5);
      // Strip ONE leading space if present (per spec); preserve subsequent
      // whitespace verbatim.
      // （仕様どおり）先頭の空白を 1 つだけ取り除き、それ以降の空白はそのまま残す。
      dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest);
    }
  }
  if (dataLines.length === 0) return undefined;
  return {
    ...(event !== undefined ? { event } : {}),
    dataText: dataLines.join('\n'),
  };
}

function parseFrame(raw: string): DaemonEvent | undefined {
  // Per the EventSource spec, comment lines (`:` prefix) and `retry:`
  // are line-level fields, not frame-level. A frame may legitimately
  // contain a leading comment / retry line AND `data:` lines (e.g. an
  // intermediary that prepends `: keep-alive` to every frame). The
  // line-level loop in `extractFrameFields` only collects `data:` lines, so a
  // pure-comment frame still returns undefined via the
  // `dataLines.length === 0` guard — without us dropping real events
  // whose first line happens to be a comment (BRgq-).
  // Split on either CRLF or LF (same forgiving stance as frame boundaries).
  //
  // 日本語
  // EventSource 仕様では、コメント行（`:` で始まる）と `retry:` は行単位のフィールドであり、
  // フレーム単位ではない。1 つのフレームに、先頭のコメント/retry 行と `data:` 行が正当に同居しうる
  // （例: 中継者が毎フレームの先頭に `: keep-alive` を付ける）。`extractFrameFields` の行ループは
  // `data:` 行だけを集めるので、コメントだけのフレームは `dataLines.length === 0` のガードで
  // undefined になる。一方で、たまたま先頭行がコメントの本物のイベントを捨ててしまうことはない（BRgq-）。
  // 行の分割は CRLF・LF のどちらでも行う（フレーム境界と同じく寛容な方針）。
  const extracted = extractFrameFields(raw);
  if (!extracted) return undefined;
  try {
    const parsed = JSON.parse(extracted.dataText);
    // `JSON.parse('null')` / `JSON.parse('42')` / `JSON.parse('[1,2]')`
    // etc. parse cleanly but aren't `DaemonEvent`-shaped. Casting
    // them through would hand consumers a value that violates the
    // generator's `AsyncGenerator<DaemonEvent>` contract (e.g.
    // `null` where `ev.type` is supposed to be readable, or an
    // array where `ev.v` would be undefined). The daemon itself
    // never emits these — `formatSseFrame` always serializes a
    // populated object with `v === 1` and `type: string` — so the
    // guard is defense-in-depth against misbehaving proxies /
    // alternate daemon implementations. Per BREsR: also reject
    // arrays and require minimal shape (`v === 1`, `type` is a
    // string) before yielding so the generator's static type is a
    // genuine runtime guarantee.
    //
    // 日本語
    // `JSON.parse('null')` / `JSON.parse('42')` / `JSON.parse('[1,2]')` などは問題なく解析できるが、
    // `DaemonEvent` の形ではない。そのままキャストして渡すと、ジェネレーターの
    // `AsyncGenerator<DaemonEvent>` という約束に反する値を利用者に渡してしまう（例: `ev.type` が
    // 読めるはずなのに `null`、`ev.v` が undefined になる配列）。デーモン自身はこうした値を送らない
    // （`formatSseFrame` は常に `v === 1` と `type: string` を持つオブジェクトを直列化する）ので、
    // このガードは、おかしな動作をするプロキシや別実装のデーモンに対する多層防御である。
    // BREsR の指摘により、配列も拒否し、最小限の形（`v === 1`、`type` が文字列）を要求してから
    // yield することで、ジェネレーターの静的な型を実行時にも本当に保証する。
    // 【補足】TypeScript の `as` キャストは実行時に何も検査しない（Java のキャストと違い
    // ClassCastException も起きない）ので、このような手動チェックが必要。
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    if (Array.isArray(parsed)) return undefined;
    if (
      (parsed as { v?: unknown }).v !== 1 ||
      typeof (parsed as { type?: unknown }).type !== 'string'
    ) {
      return undefined;
    }
    // BSP1-: when `id` is present it must be a finite safe integer.
    // `DaemonEvent.id` is `number | undefined`; a string `id` from a
    // misbehaving proxy would survive the v+type guard above and
    // break Last-Event-ID resume logic on the consumer side (which
    // does numeric comparisons). Reject the frame entirely so the
    // consumer's id-monotonicity invariant holds.
    //
    // BX8Y1: also require `id >= 1`. The daemon's `Last-Event-ID`
    // parser only accepts decimal digits (positive integers ≥ 0)
    // and the EventBus emits monotonic ids starting at 1. A client
    // that persisted `id = -1` from a malformed frame would later
    // send `Last-Event-ID: -1`, which the daemon silently ignores
    // → replay diverges. Fail loud at parse time instead.
    //
    // 日本語
    // （BSP1-）`id` があるなら、有限の安全な整数でなければならない。`DaemonEvent.id` は
    // `number | undefined` であり、おかしなプロキシから来た文字列の `id` は上の v+type ガードを
    // すり抜けて、利用側の Last-Event-ID による再開処理（数値比較を行う）を壊す。フレームごと拒否し、
    // 利用側の「id は単調増加」という前提を守る。
    //
    // （BX8Y1）さらに `id >= 1` も要求する。デーモンの `Last-Event-ID` パーサーは 10 進数字
    // （0 以上の整数）しか受け付けず、EventBus は 1 から始まる単調増加の id を発行する。
    // 不正なフレームから `id = -1` を保存したクライアントは後で `Last-Event-ID: -1` を送るが、
    // デーモンはそれを黙って無視するため、再生（replay）が食い違う。代わりに解析時点ではっきり失敗させる。
    // 【補足】ここでは「失敗」＝そのフレームを捨てる（undefined を返す）こと。
    const rawId = (parsed as { id?: unknown }).id;
    if (rawId !== undefined) {
      if (!Number.isSafeInteger(rawId)) return undefined;
      if ((rawId as number) < 1) return undefined;
    }
    return parsed as DaemonEvent;
  } catch {
    return undefined;
  }
}

// 【補足】parseNamedSseStream 用のフレーム解析。data は `v === 1` のオブジェクトであることだけを確認し、
// 種別は `event:` 行の値として別に返す。
function parseNamedFrame(raw: string): NamedSseFrame | undefined {
  const extracted = extractFrameFields(raw);
  if (!extracted) return undefined;
  try {
    const parsed = JSON.parse(extracted.dataText);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      return undefined;
    if ((parsed as { v?: unknown }).v !== 1) return undefined;
    return {
      ...(extracted.event !== undefined ? { event: extracted.event } : {}),
      data: parsed as Record<string, unknown>,
    };
  } catch {
    return undefined;
  }
}
