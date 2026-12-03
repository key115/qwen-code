/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Transport-agnostic pieces of browser microphone capture, shared by voice
 * dictation (`/voice/stream`) and the Live Voice browser Host (`/live/web`).
 *
 * 日本語
 * ブラウザでのマイク録音のうち、通信方式に依存しない部品群。音声入力（ディクテーション、
 * `/voice/stream`）と Live Voice のブラウザホスト（`/live/web`）で共有する。
 * 【補足】このファイルの役割: WebSocket URL の組み立て、WebSocket 認証用サブプロトコルの生成、
 * マイクエラーの説明文化、音声サンプルの PCM16 変換、マイクの制約設定を提供する。
 * 主な利用元: voice/useVoiceCapture.ts（音声入力フック）と live/useLiveBrowserHost.ts。
 * 音声データは「ブラウザで録音 → 16bit PCM に変換 → WebSocket でデーモンへ送信 → デーモン側で
 * ASR（音声認識）モデルが文字起こし」という流れで処理される。
 */

// 【補足】デーモンの HTTP ベース URL とストリームパスから WebSocket URL を作る。
// 例: baseUrl='https://host/app' + 'voice/stream' → 'wss://host/app/voice/stream'。
// ベースパス末尾に `/` を補い、streamPath 先頭の `/` を除いてから相対解決する
// （こうしないと new URL() がベースパスを置き換えてしまう）。http→ws、https→wss に変換。
export function toVoiceWebSocketUrl(
  baseUrl: string,
  streamPath: string,
): string {
  const base = new URL(baseUrl);
  const basePath = base.pathname.replace(/\/?$/, '/');
  const url = new URL(
    streamPath.replace(/^\/+/, ''),
    `${base.origin}${basePath}`,
  );
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

// Browsers cannot set Authorization on a WebSocket. The daemon decodes this
// bearer subprotocol during the upgrade; keep the prefix in sync with it.
// ブラウザは WebSocket に Authorization ヘッダーを設定できない。デーモンは接続アップグレード時に
// この bearer 用サブプロトコルを解読するので、接頭辞はデーモン側と一致させておくこと。
const WS_BEARER_SUBPROTOCOL_PREFIX = 'qwen-bearer.';
// Non-secret marker offered alongside the bearer subprotocol. The daemon
// completes the handshake by selecting THIS (never echoing the secret), which
// also satisfies WS clients that require the server to pick an offered
// subprotocol when any were requested. Must not start with the bearer prefix.
// bearer サブプロトコルと一緒に提示する、秘密ではない目印。デーモンはハンドシェイク完了時に
// こちらを選択して返す（秘密のトークンを決してエコーしない）。これは「何か提示されたら
// サーバーはその中から 1 つ選ばなければならない」と要求する WS クライアントも満たす。
// bearer の接頭辞で始めてはならない。
export const WS_AUTH_SUBPROTOCOL = 'qwen-ws';

// 【補足】トークンを UTF-8 バイト列 → base64url（`+`→`-`, `/`→`_`, 末尾 `=` 削除）に変換し、
// 接頭辞を付けたサブプロトコル文字列にする。サブプロトコル名に使えない文字を避けるため。
// btoa() は 1 文字 1 バイトの「バイナリ文字列」しか受け付けないので、先に TextEncoder で
// バイト化してから 1 バイトずつ文字にしている（日本語などの非 ASCII トークン対策）。
export function bearerSubprotocol(token: string): string {
  const bytes = new TextEncoder().encode(token);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  const b64 = btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `${WS_BEARER_SUBPROTOCOL_PREFIX}${b64}`;
}

// 【補足】getUserMedia() が投げる DOMException の name から利用者向けの英語メッセージを作る。
// ここの文字列は voice/voice-error.ts の ERROR_KEYS のキーと一致している必要がある
// （そこで i18n キーに変換され、各言語に翻訳表示される）。
export function describeMicError(err: unknown): string {
  const name = (err as { name?: string } | undefined)?.name;
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Microphone blocked. Click the camera/lock icon in the address bar to allow the mic for this site, and enable your browser under System Settings → Privacy → Microphone, then retry.';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
      return 'No microphone found. Connect one and retry.';
    case 'NotReadableError':
    case 'TrackStartError':
      return 'Microphone is in use by another app. Close it and retry.';
    default:
      return err instanceof Error ? err.message : String(err);
  }
}

/** Float32 [-1,1] frame → Int16 PCM + RMS level. （Float32 の [-1,1] 音声フレームを 16bit 整数 PCM に変換し、RMS 音量も返す） */
// 【補足】Web Audio API は -1〜1 の浮動小数で波形を渡してくるが、ASR サーバーは 16bit PCM を期待する。
// 範囲外を clamp し、負は 0x8000(32768)、正は 0x7fff(32767) を掛けて整数化する。
// level（二乗平均平方根 RMS）は UI の音量メーター表示用。
export function floatToPcm16(input: Float32Array): {
  pcm: ArrayBuffer;
  level: number;
} {
  const pcm = new Int16Array(input.length);
  let sumSquares = 0;
  for (let i = 0; i < input.length; i++) {
    let s = input[i];
    if (s > 1) s = 1;
    else if (s < -1) s = -1;
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    sumSquares += s * s;
  }
  return {
    pcm: pcm.buffer,
    level: input.length ? Math.sqrt(sumSquares / input.length) : 0,
  };
}

/** `Sec-WebSocket-Protocol` values that carry the daemon bearer token. （デーモンの bearer トークンを運ぶ `Sec-WebSocket-Protocol` の値。new WebSocket(url, protocols) の第 2 引数に渡す。トークン無しなら undefined） */
export function voiceWebSocketProtocols(token?: string): string[] | undefined {
  return token ? [WS_AUTH_SUBPROTOCOL, bearerSubprotocol(token)] : undefined;
}

/** Microphone constraints: mono, with the browser's echo and noise handling. （マイクの制約: モノラル、ブラウザのエコーキャンセルとノイズ抑制を有効化。getUserMedia() に渡す） */
export const MICROPHONE_CONSTRAINTS: MediaStreamConstraints = {
  audio: {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
  },
};
