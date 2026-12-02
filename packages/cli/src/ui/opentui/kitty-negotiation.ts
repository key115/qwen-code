/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Headless-safe kitty keyboard negotiation for the OpenTUI renderer.
 *
 * The @opentui framework enables the kitty keyboard protocol itself when
 * `useKittyKeyboard` is set, emitting `\x1b[?u` capability queries at
 * startup. Terminals (and PTY harnesses/CI) that never answer those queries
 * left the renderer's input negotiation in a state where legacy keystrokes
 * were not accepted at all (audit G-02). The CLI layer cannot reach into the
 * framework's negotiation, but it CAN decide whether kitty mode is switched
 * on in the first place: this probe mirrors the ink side's
 * `kittyProtocolDetector` approach — query once with a hard 200ms timeout —
 * and `opentui-entry` passes `useKittyKeyboard: null` when the terminal
 * does not answer, so legacy key input always works in headless/no-reply
 * environments (at the cost of kitty-only distinctions like Shift+Enter
 * reporting there — the same trade-off ink makes).
 *
 * The probe is detection-only: it never pushes kitty flags itself, so the
 * framework (or ink) remains the sole owner of the protocol flag stack.
 *
 * 日本語
 * OpenTUI レンダラー向けの、ヘッドレス環境でも安全な kitty キーボードプロトコルのネゴシエーション。
 *
 * @opentui フレームワークは `useKittyKeyboard` が設定されると自ら kitty キーボードプロトコルを有効化し、
 * 起動時に `\x1b[?u` の機能問い合わせ（capability query）を送る。その問い合わせに応答しない端末
 * （および PTY ハーネスや CI）では、レンダラーの入力ネゴシエーションが、従来形式（legacy）のキー入力を
 * まったく受け付けない状態のまま残っていた（監査項目 G-02）。CLI 層はフレームワーク内部の
 * ネゴシエーションには手を出せないが、そもそも kitty モードを有効にするかどうかは決められる。
 * このプローブは ink 側の `kittyProtocolDetector` の方式（200ms の厳格なタイムアウト付きで 1 回だけ問い合わせる）
 * を踏襲し、端末が応答しなければ `opentui-entry` が `useKittyKeyboard: null` を渡す。これにより
 * ヘッドレス／無応答環境でも従来のキー入力が常に機能する（代償として、そこでは Shift+Enter のような
 * kitty 専用の区別は報告されない — ink と同じトレードオフ）。
 *
 * プローブは検出専用で、自分で kitty フラグを push することは決してない。したがってプロトコルの
 * フラグスタックの所有者はフレームワーク（または ink）だけのままである。
 */

// 【補足】このファイルの役割: 端末が kitty キーボードプロトコルに応答するかを 1 回だけ問い合わせて判定する。
// 1. stdin を一時的に raw モードにし、kitty 問い合わせ（CSI ? u）と DA（Device Attributes）問い合わせ（CSI c）を書き出す。
// 2. 応答に kitty の返答形があれば true、DA の返答だけなら false、タイムアウトでも false。
// 3. 終了時にリスナー解除と raw モードの復元を必ず行う。
// 【注意: 実装との差異】上の英語コメントは `opentui-entry` がこの結果を使うと書いているが、
// このチェックアウトには `opentui-entry` も probeKittyKeyboardSupport の本番呼び出し元も見当たらない
// （呼び出しは kitty-negotiation.test.ts のみ）。start-opentui-ui.tsx の createCliRenderer() 呼び出しも
// useKittyKeyboard を渡していない。
// 関連: packages/cli/src/ui/utils/kittyProtocolDetector.ts（ink 側の同等処理）。

/** Minimal structural stdin surface the probe needs (EventEmitter-compatible). （プローブが必要とする最小限の stdin の構造（EventEmitter 互換）） */
// 【補足】process.stdin（tty.ReadStream）を直接型に使わず必要なメソッドだけ定義することで、
// テストで偽の stdin を注入できるようにしている。
export interface ProbeStdin {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?(mode: boolean): void;
  on(event: 'data', listener: (data: Buffer | string) => void): unknown;
  removeListener(
    event: 'data',
    listener: (data: Buffer | string) => void,
  ): unknown;
}

/** Minimal structural stdout surface the probe needs. （プローブが必要とする最小限の stdout の構造） */
export interface ProbeStdout {
  isTTY?: boolean;
  write(chunk: string): unknown;
}

export interface KittyProbeOptions {
  /** How long to wait for a terminal reply before giving up (default 200ms,
   *  matching ink's kittyProtocolDetector threshold).
   *  （端末の応答を待つ時間。既定 200ms で ink の kittyProtocolDetector のしきい値と同じ） */
  timeoutMs?: number;
  /** Injectable for tests. （テスト用に注入可能） */
  stdin?: ProbeStdin;
  stdout?: ProbeStdout;
}

const KITTY_QUERY = '\x1b[?u'; // progressive-enhancement query （段階的拡張（progressive enhancement）フラグの問い合わせ）
const DEVICE_ATTRIBUTES_QUERY = '\x1b[c'; // primary DA liveness query （端末の生存確認用のプライマリ DA 問い合わせ）
// 【補足】DA 問い合わせはほぼすべての端末が応答するため、「端末は生きているが kitty 非対応」を
// タイムアウトを待たずに即座に判定するための番兵として使う。

// Kitty answers CSI ? u with CSI ? <flags> u. Real replies always carry a
// flags parameter (\x1b[?0u even with no flags), so \d+ excludes the probe's
// own query — in echo environments (PTY harnesses, CI) a canonical echo of
// KITTY_QUERY would otherwise match and lock the renderer into kitty mode
// on a terminal that never answers queries.
//
// 日本語
// kitty は CSI ? u に対して CSI ? <flags> u で応答する。本物の応答は必ずフラグ引数を持つ
// （フラグが無くても \x1b[?0u）ので、\d+ によってプローブ自身の問い合わせを除外できる。
// エコー環境（PTY ハーネスや CI）では、KITTY_QUERY がそのままエコーされると一致してしまい、
// 問い合わせに一切応答しない端末でレンダラーが kitty モードに固定されてしまうためである。
// eslint-disable-next-line no-control-regex
const KITTY_REPLY_RE = /\x1b\[\?\d+u/;
// Any primary-device-attributes reply (CSI ? … c) means a terminal answered
// but does not speak kitty. DA_REPLY_RE needs no echo guard: its query
// (\x1b[c) has no `?`, so the echoed query cannot match.
//
// 日本語
// プライマリ DA の応答（CSI ? … c）が来たら、端末は応答したが kitty は話さないことを意味する。
// DA_REPLY_RE にはエコー対策は不要: その問い合わせ（\x1b[c）には `?` が無いため、エコーされた問い合わせは一致しない。
// eslint-disable-next-line no-control-regex
const DA_REPLY_RE = /\x1b\[\?[0-9;]*c/;

// Genuine kitty/DA replies are tens of bytes. The probe keeps a small tail
// window instead of the full stream so a PTY pushing non-matching bytes
// during the probe window costs bounded memory and O(window) rescans, not
// unbounded growth plus O(n) regex over the whole accumulation.
//
// 日本語
// 本物の kitty/DA 応答は数十バイト程度。プローブはストリーム全体ではなく小さな末尾ウィンドウだけを保持する。
// これにより、プローブ中に PTY が一致しないバイトを流し続けても、メモリは有界で再スキャンは O(ウィンドウ) で済み、
// 無制限の増大と蓄積全体への O(n) の正規表現実行を避けられる。
const BUFFER_TAIL_BYTES = 256;

/**
 * Resolves true when the terminal answers the kitty keyboard query within
 * the timeout. Resolves false on timeout, on a DA-only reply, or when
 * stdin/stdout is not a TTY (piped/headless runs never get kitty mode).
 *
 * 日本語
 * 端末がタイムアウト内に kitty キーボード問い合わせに応答したら true で解決する。タイムアウト時、
 * DA のみの応答時、または stdin/stdout が TTY でない場合は false で解決する
 * （パイプ／ヘッドレス実行では kitty モードにならない）。
 */
// 【補足】戻り値は Promise<boolean>。内部では new Promise でコールバック（data イベントとタイマー）を
// Promise に包んでおり、どの経路でも finish() を通じて一度だけ resolve される（settled フラグで多重解決を防止）。
export async function probeKittyKeyboardSupport(
  options?: KittyProbeOptions,
): Promise<boolean> {
  const timeoutMs = options?.timeoutMs ?? 200;
  const stdin = options?.stdin ?? process.stdin;
  const stdout = options?.stdout ?? process.stdout;

  if (!stdin.isTTY || !stdout.isTTY) {
    return false;
  }

  // 【補足】raw モードでないと端末の応答が行バッファリングされ、Enter まで data イベントが来ないため一時的に切り替える。
  // 元の状態を覚えておき、finish() で元に戻す。
  const originalRawMode = stdin.isRaw ?? false;
  if (!originalRawMode && typeof stdin.setRawMode === 'function') {
    stdin.setRawMode(true);
  }

  return new Promise<boolean>((resolve) => {
    let buffer = '';
    let settled = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const finish = (supported: boolean): void => {
      if (settled) return;
      settled = true;
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
        timeoutId = undefined;
      }
      stdin.removeListener('data', onData);
      // Late replies are NOT consumed by this probe: an EventEmitter data
      // listener cannot "eat" chunks from other listeners, so an empty drain
      // would only discard bytes while the renderer has no listener yet.
      // Instead, replies arriving after settlement flow to the renderer's
      // input parser like any other terminal noise; genuine kitty/DA reply
      // shapes are filtered by the key parser, not quarantined here.
      //
      // 日本語
      // 遅れて届いた応答はこのプローブでは消費しない。EventEmitter の data リスナーは他のリスナーから
      // チャンクを「横取り」できないので、空読み（drain）をしてもレンダラーがまだリスナーを持たない間に
      // バイトを捨てるだけになる。代わりに、確定後に届いた応答は他の端末ノイズと同様にレンダラーの
      // 入力パーサーへ流れる。本物の kitty/DA 応答の形はキーパーサー側で除外され、ここで隔離はしない。
      if (!originalRawMode && typeof stdin.setRawMode === 'function') {
        stdin.setRawMode(false);
      }
      resolve(supported);
    };

    const onData = (data: Buffer | string): void => {
      buffer = (buffer + data.toString()).slice(-BUFFER_TAIL_BYTES);
      if (KITTY_REPLY_RE.test(buffer)) {
        finish(true);
        return;
      }
      if (DA_REPLY_RE.test(buffer)) {
        // A terminal answered, but it does not speak kitty.
        // 端末は応答したが、kitty は話さない。
        finish(false);
      }
    };

    stdin.on('data', onData);
    // A synchronous write throw (e.g. ERR_STREAM_DESTROYED while isTTY
    // still reports true) must still settle the probe: finish(false)
    // restores raw mode and removes the data listener instead of leaking.
    // 同期的な write の例外（例: isTTY は true のままなのに ERR_STREAM_DESTROYED）でもプローブは確定させる必要がある。
    // finish(false) が raw モードを復元し data リスナーを外すので、リークしない。
    try {
      stdout.write(KITTY_QUERY);
      stdout.write(DEVICE_ATTRIBUTES_QUERY);
    } catch {
      finish(false);
      return;
    }
    timeoutId = setTimeout(() => finish(false), timeoutMs);
    // 【補足】unref() でタイマーがイベントループを生かし続けないようにする（プロセス終了を妨げない）。
    // `?.()` はメソッドが存在するときだけ呼ぶオプショナル呼び出し（偽タイマー環境への配慮）。
    timeoutId.unref?.();
  });
}
