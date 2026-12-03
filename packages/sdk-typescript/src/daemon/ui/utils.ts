/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（`qwen serve`）から SSE で届く JSON を、UI 用の
// トランスクリプト（会話履歴の表示ブロック）へ変換するときに使う小さな共通関数群。
// 届くデータは「ネットワーク越しの信頼できない値」なので、型は unknown として受け取り、
// ここの関数で 1 つずつ型を確かめながら取り出す（Java のように JSON → POJO へ自動変換されるわけではない）。
// 主な機能:
// - 型安全な値の取り出し（isRecord / getString / getFiniteNumber / getFirstString）
// - 表示用の文字列化と機密情報のマスク（stringifyJson / redactSensitiveFields / isSensitiveKey）
// - 巨大な出力の切り詰め（capDetails / detachString）
// - マルチモーダルコンテンツの判別（extractContentPart）
// - ターミナル制御文字の除去（sanitizeTerminalText）
// 主な利用元: 同ディレクトリの normalizer.ts、toolPreview.ts、transcript.ts、render.ts、terminal.ts。

import type { DaemonTranscriptTimingMeta } from './types.js';

// 【補足】値が「配列でも null でもない普通のオブジェクト」かを判定する型ガード（type guard）。
// JS では typeof null === 'object'、typeof [] === 'object' になるため、両方を除外している。
// true のとき TypeScript は value を Record<string, unknown>（文字列キーの辞書、Java の Map<String, Object> 相当）として扱う。
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】value[key] が文字列ならそれを、そうでなければ（value がオブジェクトでない場合も）undefined を返す。
export function getString(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const entry = value[key];
  return typeof entry === 'string' ? entry : undefined;
}

// 【補足】value[key] が有限の数値（NaN・Infinity を除く）なら返す。JSON 由来の壊れた値を弾く目的。
export function getFiniteNumber(
  value: Record<string, unknown>,
  key: string,
): number | undefined {
  const entry = value[key];
  return typeof entry === 'number' && Number.isFinite(entry)
    ? entry
    : undefined;
}

/**
 * Read the recorded timing off a session update, or `undefined` when the
 * update is not a timing frame.
 *
 * Paged transcript replay emits these as empty-text `agent_message_chunk`
 * frames, which every other reader normalizes away; this is the accessor for
 * readers that want them. The shape is validated here because the frames
 * arrive off the wire.
 *
 * 日本語
 * セッション更新（session update）から記録済みのタイミング情報を読み出す。
 * タイミングフレームでなければ `undefined` を返す。
 *
 * ページ単位のトランスクリプト再生（paged transcript replay）では、これらは本文が空の
 * `agent_message_chunk` フレームとして送られてくる。ほかの読み取り処理はすべてこれを正規化の過程で
 * 捨ててしまうため、この関数はそれを使いたい読み手のためのアクセサー（accessor）である。
 * フレームはネットワーク越し（off the wire）に届くので、ここで形を検証している。
 *
 * 【補足】タイミング情報は `update._meta.timing` にあり、kind は 2 種類:
 * - 'request': LLM への 1 リクエスト分（所要時間 durationMs、最初のトークンまでの時間 ttftMs、
 *   最初に画面に見えた時点のオフセット firstVisibleOffsetMs、status 'ok' | 'error' 等）
 * - 'tool': ツール 1 回分（callId、toolName、toolStatus 'success' | 'error' | 'cancelled' 等）
 * 不正値（負の時間、durationMs を超えるオフセット、想定外の status 文字列）は結果に含めない。
 * 戻り値の組み立てでは `...(条件 ? { key } : {})` というスプレッド構文を使い、
 * 「条件を満たすときだけそのプロパティを足す」ことで undefined のキーを作らないようにしている。
 * 主な利用元: packages/web-shell/client/trajectory/projectTrajectoryWindow.ts（処理時間の可視化）。
 */
export function extractTranscriptTiming(
  update: unknown,
): DaemonTranscriptTimingMeta | undefined {
  if (!isRecord(update)) return undefined;
  const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
  const timing = meta && isRecord(meta['timing']) ? meta['timing'] : undefined;
  if (!timing) return undefined;
  const kind = timing['kind'];
  if (kind !== 'request' && kind !== 'tool') return undefined;
  const durationMs = getFiniteNumber(timing, 'durationMs');
  if (durationMs === undefined || durationMs < 0) return undefined;

  // A tool frame carries a start only when the session recorded one; the
  // producer never derives it, so a present value is a measurement.
  //
  // 日本語
  // tool フレームが開始時刻（startedAt）を持つのは、セッションが実際に記録したときだけ。
  // 送信側が推定値で補うことはないので、値があればそれは実測値である。
  const startedAt = getFiniteNumber(timing, 'startedAt');
  const ttftMs = getFiniteNumber(timing, 'ttftMs');
  const firstVisibleOffsetMs = getFiniteNumber(timing, 'firstVisibleOffsetMs');
  const status = timing['status'];
  const toolStatus = timing['toolStatus'];
  // 【補足】kind ごとに「そのまま引き継ぐ文字列フィールド」の一覧が異なる。存在するものだけコピーする。
  const carriedStrings: Record<string, string> = {};
  const stringKeys =
    kind === 'tool'
      ? ['responseId', 'promptId', 'subagentId', 'callId', 'toolName']
      : ['responseId', 'promptId', 'subagentId', 'model'];
  for (const key of stringKeys) {
    const value = getString(timing, key);
    if (value !== undefined) carriedStrings[key] = value;
  }

  return {
    kind,
    durationMs,
    ...carriedStrings,
    ...(kind === 'request' && getString(timing, 'executionId')?.trim()
      ? { executionId: getString(timing, 'executionId') }
      : {}),
    ...(startedAt !== undefined && startedAt >= 0 ? { startedAt } : {}),
    ...(kind === 'request' && ttftMs !== undefined && ttftMs >= 0
      ? { ttftMs }
      : {}),
    ...(kind === 'request' &&
    firstVisibleOffsetMs !== undefined &&
    firstVisibleOffsetMs >= 0 &&
    firstVisibleOffsetMs <= durationMs
      ? { firstVisibleOffsetMs }
      : {}),
    ...(kind === 'request' && (status === 'ok' || status === 'error')
      ? { status }
      : {}),
    ...(kind === 'tool' &&
    (toolStatus === 'success' ||
      toolStatus === 'error' ||
      toolStatus === 'cancelled')
      ? { toolStatus }
      : {}),
  };
}

// 【補足】keys を先頭から順に見て、最初に見つかった「空白だけではない文字列」を返す。
// デーモンのバージョンや送信元によってフィールド名が揺れる（例: 'title' / 'name'）場合の吸収に使う。
export function getFirstString(
  value: unknown,
  keys: readonly string[],
): string | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of keys) {
    const entry = value[key];
    if (typeof entry === 'string' && entry.trim().length > 0) {
      return entry;
    }
  }
  return undefined;
}

// 【補足】任意の値を表示用文字列にする。文字列はそのまま、それ以外は整形 JSON。
// JSON.stringify は関数などで undefined を返し、循環参照では例外を投げるため、その両方で String() に逃がす。
export function stringifyJson(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

// 【補足】機密っぽいキー（token、password など）の値を '[redacted]' に置き換えてから文字列化する。
// ツール引数などを UI に表示するときに API キー等が画面やログに漏れないようにするため。
// 利用元: normalizer.ts、toolPreview.ts。
export function stringifyRedactedJson(value: unknown): string {
  return stringifyJson(redactSensitiveFields(value));
}

// 【補足】capDetails() で残す最大文字数。
const MAX_DETAILS_LENGTH = 4096;

/**
 * Returns a copy of `value` that does not reference the input's backing
 * storage. Engines such as V8 represent slices of large strings as views
 * (SlicedString) that keep the parent alive, so a capped string retained on a
 * transcript block would otherwise pin the entire uncapped payload and defeat
 * the cap. The UTF-8 round-trip forces an independent string.
 *
 * 日本語
 * 入力の裏側のメモリ（backing storage）を参照しない、`value` のコピーを返す。
 * V8 などの JavaScript エンジンは、大きな文字列の部分文字列（slice）を元文字列への「ビュー」
 * （SlicedString）として表現し、その間は元文字列もメモリに残り続ける。そのため、
 * 切り詰めた文字列をトランスクリプトのブロックに保持すると、切り詰め前の巨大なペイロード全体が
 * 解放されず、上限を設けた意味がなくなる。UTF-8 へエンコードしてデコードし直す往復処理によって、
 * 元と無関係な独立した文字列を強制的に作る。
 * 【補足】例: 10MB のツール出力を slice(0, 4096) しても、内部的には 10MB が生き残り得る。
 * 長時間開いたままの Web UI でメモリが膨らみ続けるのを防ぐための工夫。
 */
export function detachString(value: string): string {
  return new TextDecoder('utf-8').decode(new TextEncoder().encode(value));
}

/**
 * Caps a rendered details string so a single unbounded payload cannot grow a
 * transcript block without limit.
 *
 * 日本語
 * 表示用の詳細文字列に上限をかけ、1 つの巨大なペイロードでトランスクリプトのブロックが
 * 際限なく大きくならないようにする。
 * 【補足】4096 文字を超えたら先頭 4096 文字（detachString で独立コピー化）+ '... [truncated]' にする。
 */
export function capDetails(details: string): string {
  if (details.length <= MAX_DETAILS_LENGTH) return details;
  return `${detachString(details.slice(0, MAX_DETAILS_LENGTH))}... [truncated]`;
}

// 【補足】オブジェクト・配列を再帰的にたどり、isSensitiveKey() に該当するキーの値を '[redacted]' に
// 置き換えた「新しい」値を返す（元のオブジェクトは変更しない）。
// depth が 16 を超えたら '[truncated]' で打ち切る。極端に深い（または悪意ある）入力でスタックを
// 使い果たさないための上限。Object.entries / Object.fromEntries はオブジェクト ⇔ [キー, 値] 配列の相互変換。
export function redactSensitiveFields(value: unknown, depth = 0): unknown {
  if (depth > 16) return '[truncated]';
  if (Array.isArray(value)) {
    return value.map((entry) => redactSensitiveFields(entry, depth + 1));
  }
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      isSensitiveKey(key)
        ? '[redacted]'
        : redactSensitiveFields(entry, depth + 1),
    ]),
  );
}

// 【補足】キー名が機密情報を表しそうかを判定する。
// まず小文字化して英数字以外を削除する（例: 'X-Api-Key' → 'xapikey'、'access_token' → 'accesstoken'）。
// その上で「完全一致」「末尾一致」「部分一致」の 3 種類のルールで判定する。
export function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return (
    // Exact matches — only keep names NOT already covered by the suffix
    // / substring rules below. wenshao R3 (qwen3.7-max): the following
    // were redundant and removed — `password` / `apikey` / `idtoken` /
    // `sessiontoken` / `clientsecret` / `xapikey` / `xauthtoken` —
    // already caught by `endsWith('password' | 'token' | 'secret' |
    // 'apikey')` respectively.
    //
    // 日本語
    // 完全一致 — 下の末尾一致・部分一致ルールでまだ拾えない名前だけを残す。
    // wenshao R3（qwen3.7-max）のレビュー指摘により、次のものは冗長なので削除した:
    // `password` / `apikey` / `idtoken` / `sessiontoken` / `clientsecret` / `xapikey` /
    // `xauthtoken` — それぞれ `endsWith('password' | 'token' | 'secret' | 'apikey')` で既に捕捉される。
    normalized === 'authorization' ||
    normalized === 'auth' ||
    normalized === 'cookie' ||
    normalized === 'setcookie' ||
    normalized === 'credential' ||
    normalized === 'credentials' ||
    normalized === 'passphrase' ||
    normalized === 'xauthkey' ||
    // Suffix matches — each pattern listed once.
    // 末尾一致 — 各パターンは 1 回ずつだけ列挙する。
    normalized.endsWith('password') ||
    normalized.endsWith('token') ||
    normalized.endsWith('secret') ||
    normalized.endsWith('secretkey') ||
    normalized.endsWith('accesskey') ||
    normalized.endsWith('apikey') ||
    normalized.endsWith('privatekey') ||
    // Token-shaped substrings.
    // トークンらしい部分文字列（例: 'accesstokenexpiry' のように末尾以外に現れるもの）。
    normalized.includes('accesstoken') ||
    normalized.includes('refreshtoken') ||
    normalized.includes('bearertoken') ||
    normalized.includes('personalaccesstoken')
  );
}

// 【補足】文字列ならそのまま、{ text: string } 形式ならその text を返す。それ以外は空文字。
// 画像などのマルチモーダル内容は捨てられる（その問題を解決したのが下の extractContentPart）。
export function getTextContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!isRecord(value)) return '';
  const text = value['text'];
  return typeof text === 'string' ? text : '';
}

/**
 * PR-C: discriminated content part extracted from a daemon `content` field.
 *
 * Existing `getTextContent` returns only the `text` field, silently dropping
 * multimodal content (`image` / `audio` / `resource`). `extractContentPart`
 * returns the typed shape so renderers can decide how to project each kind:
 * a chat bubble for `text`, a thumbnail for `image`, a play button for
 * `audio`, an attachment link for `resource`.
 *
 * Returns `undefined` for unrecognized payloads — callers should treat that
 * as "skip this content" rather than synthesizing a placeholder.
 *
 * 日本語
 * PR-C: デーモンの `content` フィールドから取り出した、種類で判別できる（discriminated）コンテンツ部品。
 *
 * 既存の `getTextContent` は `text` フィールドしか返さず、マルチモーダルな内容
 * （`image` / `audio` / `resource`）を黙って捨ててしまう。`extractContentPart` は型付きの形を返すので、
 * 描画側（renderer）が種類ごとに見せ方を決められる。たとえば `text` はチャットの吹き出し、
 * `image` はサムネイル、`audio` は再生ボタン、`resource` は添付リンクにする。
 *
 * 認識できないペイロードには `undefined` を返す。呼び出し側はプレースホルダーを作らず
 * 「この内容は飛ばす」と扱うこと。
 *
 * 【補足】DaemonUiContentPart は `kind` で種類を区別するユニオン型。`switch (part.kind)` と書けば、
 * 各 case の中で TypeScript が残りのプロパティ（text / mediaType / uri など）を正しく推論してくれる。
 * source の url は外部 URL、data は Base64 文字列で、どちらか一方以上が入る。
 */
export type DaemonUiContentPart =
  | { kind: 'text'; text: string }
  | {
      kind: 'image';
      mediaType: string;
      source: { url?: string; data?: string };
    }
  | {
      kind: 'audio';
      mediaType: string;
      source: { url?: string; data?: string };
    }
  | {
      kind: 'resource';
      uri: string;
      mediaType?: string;
      description?: string;
    };

// 【補足】入力の形ごとの変換規則:
// - 文字列 → text
// - type が 'text' または未指定で text 文字列あり → text
// - type 'image' → 3 種類の形式を受け付ける（下のコメント参照）。mediaType が無ければ 'image/*'
// - type 'audio' → source（url か data）が必須。mediaType が無ければ 'audio/*'
// - type 'resource' / 'resource_link' → uri が必須
// - それ以外 → undefined（スキップ）
// 利用元: normalizer.ts（ユーザー／アシスタントのメッセージ内容をブロック化する処理）。
export function extractContentPart(
  value: unknown,
): DaemonUiContentPart | undefined {
  if (typeof value === 'string') return { kind: 'text', text: value };
  if (!isRecord(value)) return undefined;
  const type = value['type'];
  if (type === 'text' || type === undefined) {
    const text = value['text'];
    if (typeof text === 'string') return { kind: 'text', text };
    return undefined;
  }
  if (type === 'image') {
    // Support both formats:
    // 1. { type: 'image', source: { data/url, mediaType } } (SDK format)
    // 2. { type: 'image', data, mimeType } (daemon echo / web-shell format)
    // 3. { type: 'image', data, media_type } (legacy format)
    //
    // 日本語
    // 次の形式をすべてサポートする:
    // 1. { type: 'image', source: { data/url, mediaType } }（SDK 形式）
    // 2. { type: 'image', data, mimeType }（デーモンのエコー / web-shell 形式）
    // 3. { type: 'image', data, media_type }（旧形式）
    // 【補足】コメントは「両方」と書いているが実際は 3 形式。送信元ごとに形が違うので、
    // まず source 内を探し、無ければルート直下を探す。
    const source = isRecord(value['source']) ? value['source'] : undefined;
    let url: string | undefined;
    let data: string | undefined;
    if (source) {
      url =
        typeof source['url'] === 'string'
          ? (source['url'] as string)
          : undefined;
      data =
        typeof source['data'] === 'string'
          ? (source['data'] as string)
          : undefined;
    }
    // Fallback: check root-level data (daemon echo format)
    // フォールバック: ルート直下の data を確認する（デーモンのエコー形式）
    if (!url && !data) {
      data =
        typeof value['data'] === 'string'
          ? (value['data'] as string)
          : undefined;
      url =
        typeof value['url'] === 'string' ? (value['url'] as string) : undefined;
    }
    if (!url && !data) return undefined;
    // 【補足】`??`（Null 合体演算子 / nullish coalescing）を連ね、mediaType → mimeType → media_type →
    // source.mediaType の順で最初に見つかったものを使う。どれも無ければ 'image/*'（種類不明の画像）。
    const mediaType =
      (typeof value['mediaType'] === 'string'
        ? (value['mediaType'] as string)
        : undefined) ??
      (typeof value['mimeType'] === 'string'
        ? (value['mimeType'] as string)
        : undefined) ??
      (typeof value['media_type'] === 'string'
        ? (value['media_type'] as string)
        : undefined) ??
      (source && typeof source['mediaType'] === 'string'
        ? (source['mediaType'] as string)
        : undefined) ??
      'image/*';
    return {
      kind: 'image',
      mediaType,
      source: { ...(url ? { url } : {}), ...(data ? { data } : {}) },
    };
  }
  if (type === 'audio') {
    const source = isRecord(value['source']) ? value['source'] : undefined;
    if (!source) return undefined;
    const mediaType =
      (typeof value['mediaType'] === 'string'
        ? (value['mediaType'] as string)
        : undefined) ?? 'audio/*';
    const url =
      typeof source['url'] === 'string' ? (source['url'] as string) : undefined;
    const data =
      typeof source['data'] === 'string'
        ? (source['data'] as string)
        : undefined;
    if (!url && !data) return undefined;
    return {
      kind: 'audio',
      mediaType,
      source: { ...(url ? { url } : {}), ...(data ? { data } : {}) },
    };
  }
  if (type === 'resource' || type === 'resource_link') {
    const uri =
      typeof value['uri'] === 'string' ? (value['uri'] as string) : undefined;
    if (!uri) return undefined;
    const mediaType =
      typeof value['mediaType'] === 'string'
        ? (value['mediaType'] as string)
        : undefined;
    const description =
      typeof value['description'] === 'string'
        ? (value['description'] as string)
        : undefined;
    return {
      kind: 'resource',
      uri,
      ...(mediaType ? { mediaType } : {}),
      ...(description ? { description } : {}),
    };
  }
  return undefined;
}

const MAX_OUTPUT_TEXT_DEPTH = 64;

// 【補足】ツールの出力（rawOutput など、形が決まっていない値）から表示用テキストを取り出す。
// 1. 文字列 → そのまま
// 2. 配列 → 各要素を再帰処理し、空でないものを改行で連結
// 3. オブジェクト → 'text' / 'output' / 'stdout' / 'stderr' / 'rawOutput' の順で最初の文字列を採用
// 4. 見つからなければ content を再帰的に探し、それでもダメなら JSON 文字列化
// 深さ 64 を超える入れ子は '[output truncated]' で打ち切る（無限再帰・スタック溢れの防止）。
// 利用元: normalizer.ts（ツール呼び出し結果の表示）。
export function getOutputText(value: unknown, depth = 0): string {
  if (depth > MAX_OUTPUT_TEXT_DEPTH) return '[output truncated]';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((entry) => getOutputText(entry, depth + 1))
      .filter(Boolean)
      .join('\n');
  }
  if (!isRecord(value)) return value === undefined ? '' : stringifyJson(value);

  for (const key of ['text', 'output', 'stdout', 'stderr', 'rawOutput']) {
    const entry = value[key];
    if (typeof entry === 'string') return entry;
  }

  const content = value['content'];
  if (content !== undefined) {
    const nested = getOutputText(content, depth + 1);
    if (nested) return nested;
  }

  return stringifyJson(value);
}

// 【補足】ツール出力などをターミナル（TUI）や画面に表示する前に、危険・不要な制御シーケンスを取り除く。
// 除去するもの:
// - 双方向テキスト制御文字（bidi control）: 表示順を入れ替えて内容を偽装する攻撃（Trojan Source）に使われる
// - OSC シーケンス（ESC ]...）: ウィンドウタイトル変更やハイパーリンク埋め込みなど
// - DCS シーケンス（ESC P...）: 端末への装置制御コマンド
// - CSI シーケンス（ESC [...）: 色・カーソル移動など
// - その他の C0/C1 制御文字（ただし改行 \n とタブ \t は残る）
// 悪意あるツール出力が利用者の端末を操作したり、表示を乱したりするのを防ぐ。
// 下の正規表現定数はこの関数より後ろで定義されているが、関数が呼ばれる時点では初期化済みなので問題ない。
// 利用元: render.ts、normalizer.ts、terminal.ts。
export function sanitizeTerminalText(text: string): string {
  return text
    .replace(bidiControlPattern, '')
    .replace(oscSequencePattern, '')
    .replace(dcsSequencePattern, '')
    .replace(csiSequencePattern, '')
    .replace(controlCharactersPattern, '');
}

// 【補足】OSC シーケンスだけを取り除く（色などの CSI シーケンスは残したい場合向け）。
export function stripOscSequences(text: string): string {
  return text.replace(oscSequencePattern, '');
}

// 【補足】制御文字をソースコード上に直接書くと見えず事故の元になるため、文字コードから文字を作り、
// それを組み立てて正規表現を作っている。
const nul = String.fromCharCode(0x00);
const backspace = String.fromCharCode(0x08);
const verticalTab = String.fromCharCode(0x0b);
const formFeed = String.fromCharCode(0x0c);
const carriageReturn = String.fromCharCode(0x0d);
const shiftOut = String.fromCharCode(0x0e);
const unitSeparator = String.fromCharCode(0x1f);
const deleteChar = String.fromCharCode(0x7f);
const c1End = String.fromCharCode(0x9f);
const escapeChar = String.fromCharCode(0x1b);
const bell = String.fromCharCode(0x07);

// 【補足】除去対象: 0x00-0x08、0x0B（垂直タブ）、0x0C（改ページ）、0x0D（復帰 CR）、0x0E-0x1F、0x7F-0x9F。
// 0x09（タブ）と 0x0A（改行 LF）は範囲から外して残している。
const controlCharactersPattern = new RegExp(
  `[${nul}-${backspace}${verticalTab}${formFeed}${carriageReturn}${shiftOut}-${unitSeparator}${deleteChar}-${c1End}]`,
  'g',
);

// 【補足】OSC: ESC ] で始まり、BEL（0x07）または ESC \（String Terminator）で終わる。
// DCS: ESC P で始まり ESC \ で終わる。CSI: ESC [ + パラメーター + 終端文字（@〜~）。
const oscSequencePattern = new RegExp(
  `${escapeChar}\\][^${bell}${escapeChar}]*(?:${bell}|${escapeChar}\\\\)`,
  'g',
);
const dcsSequencePattern = new RegExp(
  `${escapeChar}P[^${escapeChar}]*${escapeChar}\\\\`,
  'g',
);
const csiSequencePattern = new RegExp(`${escapeChar}\\[[0-?]*[ -/]*[@-~]`, 'g');
const bidiControlPattern = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
