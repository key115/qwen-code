/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * User-authorized screen source for Live Voice frames and on-demand captures.
 * The picker needs a user gesture; callers can then sample the retained stream
 * until the user stops sharing or the call ends.
 *
 * 日本語
 * Live Voice のフレーム送信と、必要時のスクリーンショット取得に使う、ユーザーが許可した画面ソース。
 * 画面選択ダイアログ（picker）の表示にはユーザー操作（クリック等）が必要。その後、呼び出し側は
 * ユーザーが共有を止めるか通話が終わるまで、保持しているストリームからフレームを取り出せる。
 *
 * 【補足】このファイルの役割: 呼び出し元は live/useLiveBrowserHost.ts。
 * startScreenShare() で共有を開始し、返ってきたハンドルの grab() を live/screen-feed-sampler.ts が
 * 1 秒ごとに呼んで、JPEG（base64）画像をデーモン経由でリアルタイムモデルへ送る。
 * 処理の流れ:
 * 1. getDisplayMedia でユーザーに共有する画面を選ばせ、映像ストリームを得る。
 * 2. 見えない <video> 要素で再生し続ける（canvas に描くため）。
 * 3. grab() のたびに canvas に描画し、サイズ上限（MAX_IMAGE_BYTES）に収まるよう解像度と JPEG 品質を調整して返す。
 */

/** The daemon rejects anything larger; see MAX_HOST_VISUAL_IMAGE_BYTES. （これより大きい画像はデーモンが拒否する。MAX_HOST_VISUAL_IMAGE_BYTES を参照） */
const MAX_IMAGE_BYTES = 190 * 1024;

/**
 * Native resolution is kept when it fits, which it does for the screens people
 * actually ask about: a 1080p editor or terminal lands near 120 KiB at q=0.9,
 * and reads back verbatim. Only a dense screen needs shrinking.
 *
 * 日本語
 * 収まるならネイティブ解像度のまま送る。実際に人が質問するような画面ならたいてい収まる。
 * 1080p のエディタやターミナルは品質 q=0.9 で約 120KiB になり、文字もそのまま読み取れる。
 * 縮小が必要なのは情報が詰まった画面だけ。
 * 【補足】ただし長辺が 2560px を超える場合（4K 等）は最初から 2560px に縮めて開始する。
 */
const MAX_START_EDGE = 2560;

/** Below this a screenshot stops being worth sending at all. （長辺がこれ未満になるまで縮めるなら、もう送る価値がない） */
const MIN_EDGE = 480;

/**
 * Highest first. Pixels buy far more legibility than JPEG quality does, so a
 * frame that does not fit at the top gives quality away to keep its size.
 *
 * Measured on a glyph-packed 1080p editor and terminal whose error box carries
 * a verification code and a `file:line:column` found nowhere else on screen,
 * transcribed by two vision models. Byte counts are what those frames actually
 * encoded to, which is the point: the decisive pair costs the same.
 *
 *   871x490  q=0.75  16.5 KiB  both models invented characters
 *   959x539  q=0.90  31.7 KiB  both misread the code and the line number
 *   1494x840 q=0.45  31.6 KiB  one model exact, the other off by one digit
 *   1674x941 q=0.35  33.2 KiB  both exact
 *
 * At 959x539 and 1494x840 — the same bytes to a tenth of a KiB — the frame with
 * more pixels and less quality is the readable one. So resolution is what
 * carries small glyphs and quality is what can be spent.
 *
 * The ladder stops at 0.45 because nothing below it has been needed to fit, not
 * because lower is worse: 0.35 read no worse here. It is a conservative floor.
 *
 * 日本語
 * 高い順に並べた JPEG 品質の段階。文字の読みやすさに効くのは JPEG 品質よりも画素数のほうがはるかに大きい。
 * そのため最上段で収まらないフレームは、サイズを保つために品質のほうを手放す。
 *
 * 文字がぎっしり詰まった 1080p のエディタとターミナルで測定した。エラーボックスには、画面の他の場所には
 * 無い確認コードと `file:line:column` が書かれており、それを 2 つの画像認識（vision）モデルに書き起こさせた。
 * バイト数はそれらのフレームが実際にエンコードされたサイズで、そこが要点である。決め手となる 2 つは同じコストなのだ。
 *
 *   871x490  q=0.75  16.5 KiB  両モデルとも存在しない文字をでっち上げた
 *   959x539  q=0.90  31.7 KiB  両モデルともコードと行番号を読み違えた
 *   1494x840 q=0.45  31.6 KiB  一方は完全一致、もう一方は 1 桁ずれた
 *   1674x941 q=0.35  33.2 KiB  両モデルとも完全一致
 *
 * 959x539 と 1494x840（バイト数は 0.1KiB 単位で同じ）では、画素が多く品質が低いほうが読める。
 * つまり小さな文字を支えるのは解像度であり、削ってよいのは品質のほうである。
 *
 * 段階が 0.45 で止まっているのは、それより下で収める必要が出たことが無いからであり、
 * 下げると悪くなるからではない（ここでは 0.35 でも読み取りは劣らなかった）。控えめな下限である。
 */
const QUALITY_STEPS = [0.9, 0.75, 0.6, 0.45] as const;

/** Cheap insurance against a pathological image pinning the main thread. （異常な画像でエンコードを繰り返しメインスレッドを占有しないための、安上がりな保険。1 回の grab での最大エンコード回数） */
const MAX_ENCODES = 8;

export interface LiveScreenFrame {
  image: string;
  width: number;
  height: number;
}

export interface LiveScreenShareHandle {
  readonly label: string;
  stop(): void;
  grab(): Promise<LiveScreenFrame>;
}

export type LiveScreenShareEnded = () => void;

/**
 * Browsers without `getDisplayMedia`, and any page outside a secure context,
 * never offer the share at all rather than failing at the first request.
 *
 * 日本語
 * `getDisplayMedia` を持たないブラウザや、セキュアコンテキスト（HTTPS/localhost）外のページでは、
 * 最初の要求で失敗させるのではなく、そもそも画面共有の選択肢を出さない。
 */
export function canShareScreen(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getDisplayMedia === 'function' &&
    (typeof window === 'undefined' || window.isSecureContext !== false)
  );
}

function encode(
  canvas: HTMLCanvasElement,
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) =>
    canvas.toBlob(resolve, 'image/jpeg', quality),
  );
}

// 【補足】バイト列を base64 文字列に変換する。btoa は「1 文字 = 1 バイト」の文字列しか受け付けないため、
// 一度バイナリ文字列に詰め直してから変換している。
function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]!);
  }
  return btoa(binary);
}

/**
 * Must be called from a user gesture: `getDisplayMedia` rejects without one.
 *
 * 日本語
 * ユーザー操作（クリック等）の処理中から呼ぶこと。そうでないと `getDisplayMedia` が拒否する。
 * 【補足】onEnded はブラウザ側の「共有を停止」ボタン等で共有が終わったときに呼ばれるコールバック。
 * 戻り値のハンドルは label（共有元の名前）、stop()（共有終了）、grab()（1 フレーム取得）を持つ。
 */
export async function startScreenShare(
  onEnded: LiveScreenShareEnded,
): Promise<LiveScreenShareHandle> {
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: true,
    audio: false,
  });
  const [track] = stream.getVideoTracks();
  if (!track) {
    for (const other of stream.getTracks()) other.stop();
    throw new Error('The shared screen carried no video.');
  }

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  // Kept in the document, because a detached element is not reliably decoded
  // and `display: none` stops decoding outright — either way `drawImage` would
  // quietly yield a blank frame. One transparent pixel is invisible instead.
  // video 要素はドキュメント内に置いたままにする。ドキュメントから切り離した要素は確実にはデコードされず、
  // `display: none` にするとデコード自体が止まる。どちらの場合も `drawImage` が黙って真っ白なフレームを返してしまう。
  // 代わりに透明な 1 ピクセルにすれば画面上は見えない。
  video.style.cssText =
    'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none';
  video.setAttribute('aria-hidden', 'true');
  document.body.appendChild(video);
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    track.onended = null;
    for (const other of stream.getTracks()) other.stop();
    video.srcObject = null;
    video.remove();
  };
  // The browser's own "Stop sharing" control ends the track behind our back.
  // ブラウザ自身の「共有を停止」ボタンは、こちらの知らないうちにトラックを終了させる。
  // 【補足】そのため onended を監視し、後片付け（stop）と呼び出し元への通知（onEnded）を行う。
  track.onended = () => {
    stop();
    onEnded();
  };

  try {
    await video.play();
    // Chromium reports 0x0 until the first frame is decoded.
    // Chromium は最初のフレームがデコードされるまで 0x0 を返す。
    // 【補足】そのため最大 5 秒、loadeddata イベント（最初のフレーム到着）を待つ。
    if (!video.videoWidth || !video.videoHeight) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('The shared screen produced no frame.')),
          5_000,
        );
        video.addEventListener(
          'loadeddata',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  } catch (error) {
    stop();
    throw error;
  }

  const canvas = document.createElement('canvas');

  const grab = async (): Promise<LiveScreenFrame> => {
    if (stopped) throw new Error('The screen is no longer shared.');
    const sourceWidth = video.videoWidth;
    const sourceHeight = video.videoHeight;
    if (!sourceWidth || !sourceHeight) {
      throw new Error('The shared screen produced no frame.');
    }
    const longest = Math.max(sourceWidth, sourceHeight);
    const cap = Math.min(1, MAX_START_EDGE / longest);
    let encodes = 0;

    /**
     * One encode. The bytes are returned raw: base64 is only worth paying for
     * on the frame that is actually sent, and a first pass over a dense 4K
     * screen can be several megabytes of it.
     *
     * 日本語
     * 1 回分のエンコード。バイト列は生のまま返す。base64 変換のコストは実際に送るフレームにだけ払えばよく、
     * 情報量の多い 4K 画面の初回エンコードでは base64 にすると数 MB にもなりうるため。
     * 【補足】scale は元解像度に対する倍率、quality は JPEG 品質（0〜1）。
     */
    const at = async (
      scale: number,
      quality: number,
    ): Promise<{ bytes: Uint8Array; width: number; height: number }> => {
      const width = Math.max(1, Math.round(sourceWidth * scale));
      const height = Math.max(1, Math.round(sourceHeight * scale));
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('This browser cannot read the screen.');
      context.imageSmoothingQuality = 'high';
      context.drawImage(video, 0, 0, width, height);
      encodes += 1;
      const blob = await encode(canvas, quality);
      if (stopped) throw new Error('The screen is no longer shared.');
      if (!blob) throw new Error('The screen could not be encoded.');
      return { bytes: new Uint8Array(await blob.arrayBuffer()), width, height };
    };

    const deliver = (attempt: {
      bytes: Uint8Array;
      width: number;
      height: number;
    }): LiveScreenFrame => ({
      image: toBase64(attempt.bytes),
      width: attempt.width,
      height: attempt.height,
    });

    /** The largest scale at this quality that fits, or nothing that does. （この品質でサイズ上限に収まる最大の倍率で得たフレーム。収まるものが無ければ undefined） */
    const largestThatFits = async (quality: number) => {
      let scale = cap;
      while (encodes < MAX_ENCODES) {
        const attempt = await at(scale, quality);
        if (attempt.bytes.byteLength <= MAX_IMAGE_BYTES) return attempt;
        // JPEG size tracks pixel count closely enough to aim the next try
        // rather than stepping blindly down a ladder of sizes.
        // JPEG のサイズは画素数にほぼ比例するので、決まったサイズの段階を盲目的に下るのではなく、
        // 次の試行の倍率を狙って決められる。
        // 【補足】画素数は scale の 2 乗に比例するため、平方根を取って縮小率を求め、余裕を持たせて 0.95 を掛ける。
        scale *= Math.sqrt(MAX_IMAGE_BYTES / attempt.bytes.byteLength) * 0.95;
        if (longest * scale < MIN_EDGE) return undefined;
      }
      return undefined;
    };

    // The common screen fits as it is, and gets the one encode it used to.
    // よくある画面はそのままで収まるので、従来どおり 1 回のエンコードで済む。
    // 【補足】grab() の全体手順:
    // 1. 最高品質・元解像度（上限 cap）で試す。収まればそれを返す。
    // 2. 収まらなければ最低品質で、収まる最大の解像度を探す（largestThatFits）。
    // 3. 2 で解像度を全く落とさずに済んだなら、原因は画素数ではなかったので、中間の品質を順に試して品質を取り戻す。
    // 4. それでもだめなら 2 の結果を返す。
    const native = await at(cap, QUALITY_STEPS[0]);
    if (native.bytes.byteLength <= MAX_IMAGE_BYTES) return deliver(native);

    // It does not fit, so spend quality on keeping pixels. Lower quality is
    // never larger at the same scale, so the most pixels are always available
    // at the bottom of the ladder — no need to walk the steps between.
    // 収まらないので、画素数を保つために品質を犠牲にする。同じ倍率なら品質を下げてサイズが増えることはないので、
    // 最も多くの画素を確保できるのは常に段階の一番下（最低品質）である。間の段階をたどる必要はない。
    const floor = QUALITY_STEPS[QUALITY_STEPS.length - 1]!;
    const roomiest = await largestThatFits(floor);
    if (!roomiest) throw new Error('The screen was too detailed to send.');

    // If the bottom step did not have to shrink at all, the limit was never
    // about pixels, and the quality it gave away buys nothing. Take it back.
    // 最下段で全く縮小せずに済んだのなら、上限超えの原因は画素数ではなかった。その場合、
    // 手放した品質は何の役にも立っていないので取り戻す。
    if (roomiest.width >= Math.round(sourceWidth * cap)) {
      // The top step is skipped: the probe above already ruled it out.
      // No encode budget check here: this loop is bounded by the quality
      // ladder itself, and `largestThatFits` has already spent at most one
      // step. A guard that cannot fire is a claim a reader has to go and
      // disprove.
      // 最上段は飛ばす（上の最初の試行で既に不合格になっている）。
      // ここではエンコード回数の上限チェックをしない。このループは品質段階の数そのもので上限が決まっており、
      // `largestThatFits` が消費したのも高々 1 段階分だからだ。決して発動しないガードを書くと、
      // 読み手は「本当に発動しないか」を自分で確かめに行かなければならなくなる。
      for (const quality of QUALITY_STEPS.slice(1, -1)) {
        const attempt = await at(cap, quality);
        if (attempt.bytes.byteLength <= MAX_IMAGE_BYTES)
          return deliver(attempt);
      }
    }
    return deliver(roomiest);
  };

  // 【補足】取得中に grab() が再度呼ばれたら、新たにエンコードせず進行中の Promise を共有する（重複排除）。
  // ??= は「左辺が null/undefined のときだけ代入する」演算子。
  let pendingFrame: Promise<LiveScreenFrame> | undefined;
  return {
    label: track.label || 'screen',
    stop,
    grab: () => {
      pendingFrame ??= grab().finally(() => {
        pendingFrame = undefined;
      });
      return pendingFrame;
    },
  };
}
