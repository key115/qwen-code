/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話履歴に埋め込まれた画像（inlineData の base64）を
// 「[Image #<id>: image/png, N bytes]」というテキスト参照に置き換え（eviction / 退避）、
// 本体はストアに保管し、必要なものだけをリクエスト末尾に「再添付（reattach）」する仕組み。
// 画像を毎ターン全部送るとトークン（コンテキストウィンドウ）とコストを圧迫するため、
// 直近の画像や最新ユーザー発言が参照する画像だけを再送する。
// 主な呼び出し元:
//   - packages/core/src/core/llm-chat.ts の getRequestHistory()（置換と再添付）
//   - packages/core/src/core/openaiContentGenerator/pipeline.ts、
//     packages/core/src/core/anthropicContentGenerator/converter.ts（trailingReattachPartCount で
//     プロンプトキャッシュのブレークポイント位置を決める）
import type { Content, ContentListUnion } from '@google/genai';
import type { Part } from '@google/genai';
import { createHash } from 'node:crypto';
import { approxBase64Bytes } from '../core/inlineMediaLimit.js';
import { getFunctionResponseParts } from './compactionInputSlimming.js';

const IMAGE_ID_LENGTH = 12;
// Anchor the match to the full output of `imageReferenceText` so only the
// markers eviction actually wrote resolve against the store. A bare
// `Image #<id>` echo (a model reply quoting the id, or a post-compaction
// summary that retained marker text) must not resurrect the stored payload.
//
// 日本語
// 一致判定を `imageReferenceText` の出力全体に固定し、退避処理が実際に書き込んだマーカーだけが
// ストアの画像に解決されるようにする。裸の `Image #<id>` の反復（モデルの返答が id を引用した場合や、
// 圧縮後の要約がマーカー文字列を残した場合）で保存済みペイロードを復活させてはならない。
// 【補足】id は SHA-256 ハッシュ先頭 12 桁の 16 進数。'gi' フラグで大文字小文字を区別せず全件マッチ。
const IMAGE_REFERENCE_PATTERN = new RegExp(
  `\\[Image #([a-f0-9]{${IMAGE_ID_LENGTH}}): [^\\]]+\\]`,
  'gi',
);

// 【補足】退避された画像 1 枚分のデータ。data は base64 文字列、bytes はデコード後のおおよそのバイト数。
export interface StoredImagePayload {
  id: string;
  mimeType: string;
  data: string;
  bytes: number;
  displayName?: string;
}

export interface ImagePayloadStore {
  put(part: Part): StoredImagePayload;
  get(id: string): StoredImagePayload | undefined;
}

interface CollectedImage {
  stored: StoredImagePayload;
}

// 【補足】ストアのメモリ実装。LlmChat インスタンスごとに 1 つ保持される（llm-chat.ts）。
// id は内容ハッシュなので、同じ画像を何度 put しても 1 エントリにまとまる（重複排除）。
// 削除処理は無く、セッションが続く間は保持し続ける。
export class InMemoryImagePayloadStore implements ImagePayloadStore {
  private readonly images = new Map<string, StoredImagePayload>();

  put(part: Part): StoredImagePayload {
    const stored = imagePartToStoredPayload(part);
    this.images.set(stored.id, stored);
    return stored;
  }

  get(id: string): StoredImagePayload | undefined {
    return this.images.get(id);
  }
}

// 【補足】履歴中のインライン画像の総数（関数応答の入れ子パーツ内も含む）。llm-chat.ts では
// この数が閾値（imagePayloadThreshold）以上になったら退避処理を走らせる判定に使う。
export function countAllInlineImages(contents: Content[]): number {
  let count = 0;
  for (const _part of inlineImageParts(contents)) count++;
  return count;
}

export function hasImagePayloadReferences(contents: Content[]): boolean {
  return collectReferencedImageIds(contents).size > 0;
}

/**
 * Replace image payloads in-place with text references, storing the
 * originals in the provided store. This mutates the history so that
 * subsequent `countAllInlineImages` returns a lower count.
 *
 * Returns the stored payloads in order of appearance for downstream
 * reattach decisions.
 *
 * 日本語
 * 画像ペイロードをその場（in-place）でテキスト参照に置き換え、元データは渡されたストアに保存する。
 * 履歴そのものを書き換えるので、以降の `countAllInlineImages` はより小さい数を返すようになる。
 *
 * 保存したペイロードを出現順に返し、後続の再添付判定に使えるようにする。
 * 【補足】skipContent は現在送信中のユーザー発言で、これに含まれる画像は退避しない
 * （今まさにモデルに見せたい画像だから）。part.text を設定して inlineData を delete することで、
 * 同じ Part オブジェクトを画像からテキストに変化させている。
 */
export function replaceImagePayloadsInPlace(
  contents: Content[],
  store: ImagePayloadStore,
  skipContent?: Content,
): StoredImagePayload[] {
  const replaced: StoredImagePayload[] = [];
  for (const part of inlineImageParts(contents, skipContent)) {
    const stored = store.put(part);
    replaced.push(stored);
    part.text = imageReferenceText(stored);
    delete part.inlineData;
  }
  return replaced;
}

/**
 * Build reattach parts from images replaced in the current pass and stored
 * payloads referenced by markers in `referencedContents`, even when the
 * current pass replaced nothing.
 *
 * 日本語
 * 今回の処理で置き換えた画像と、`referencedContents` 内のマーカーが参照する保存済みペイロードから
 * 再添付用のパーツを組み立てる。今回何も置き換えていなくても参照があれば再添付する。
 * 【補足】選定手順:
 *   1. まだインラインで残っている画像（inlineIds）は二重送信になるので除外
 *   2. 置換された画像＋履歴中マーカーが参照する画像を候補にし、新しい順に最大 maxRecentImages 枚選ぶ
 *   3. 最後のユーザー発言が参照する画像（lastReferencedIds）は優先度が最も高いので、
 *      上限を超えるなら古いものを shift() で押し出してでも必ず含める（上限は最低 1）
 *   4. 先頭に「以前の画像（古い可能性あり）」を示すテキストマーカーを置き、
 *      REATTACH_BOUNDARY_METADATA を付けてキャッシュ境界として使えるようにする
 */
export function buildReattachParts(
  replaced: StoredImagePayload[],
  maxRecentImages: number,
  referencedContents: Content[] = [],
  store?: ImagePayloadStore,
): Part[] {
  const referencedIds = collectReferencedImageIds(referencedContents);
  if (replaced.length === 0 && (!store || referencedIds.size === 0)) return [];
  const inlineIds = collectInlineImageIds(referencedContents);
  const last = referencedContents.at(-1);
  const lastReferencedIds = collectReferencedImageIds(
    last?.role === 'user' ? [last] : [],
  );
  const candidates: CollectedImage[] = replaced
    .filter(
      (image) => !inlineIds.has(image.id) && !lastReferencedIds.has(image.id),
    )
    .map((stored) => ({ stored }));

  if (store) {
    for (const id of referencedIds) {
      if (inlineIds.has(id) || lastReferencedIds.has(id)) continue;
      const stored = store.get(id);
      if (stored) candidates.push({ stored });
    }
  }
  const recent = recentUniqueImages(candidates, maxRecentImages).map(
    ({ stored }) => stored,
  );
  const reattachLimit = Math.max(maxRecentImages, 1);
  if (store) {
    for (const id of lastReferencedIds) {
      if (inlineIds.has(id) || recent.some((image) => image.id === id)) {
        continue;
      }
      const stored = store.get(id);
      if (stored) {
        if (recent.length >= reattachLimit) recent.shift();
        recent.push(stored);
      }
    }
  }
  if (recent.length === 0) return [];
  return [
    {
      text: reattachContextText(recent.map((img) => img.id)),
      partMetadata: { [REATTACH_BOUNDARY_METADATA]: true },
    },
    ...recent.flatMap(labeledReattachParts),
  ];
}

/**
 * `partMetadata` key stamped on the first part of a trailing volatile region:
 * one that is re-generated per request and never enters stored history.
 * `buildReattachParts` marks the reattach region's leading text marker, and
 * `appendAutoMemoryContext` marks the request-only auto-memory catalog. The
 * provider cache passes use this marker to place the conversation breakpoint
 * *before* the volatile tail instead of after it — keeping the cached prefix
 * stable across turns (issue #11627).
 * It is client-side metadata only: the OpenAI-compatible converters never
 * serialize `partMetadata`, and the native SDK generator strips it in
 * `LlmContentGenerator.stripPartFields` before the request is built, so it
 * never reaches the wire.
 *
 * 日本語
 * 末尾の揮発領域（リクエストごとに再生成され、保存される履歴には決して入らない領域）の
 * 先頭パーツに付ける `partMetadata` のキー。`buildReattachParts` は再添付領域の先頭テキストマーカーに、
 * `appendAutoMemoryContext` はリクエスト専用の自動メモリカタログに、これを付ける。
 * プロバイダーのキャッシュ処理はこのマーカーを見て、会話のキャッシュブレークポイントを
 * 揮発部分の「後」ではなく「前」に置く。これによりキャッシュされるプレフィックスがターンをまたいで
 * 安定する（issue #11627）。
 * これはクライアント側だけのメタデータである。OpenAI 互換コンバーターは `partMetadata` を
 * シリアライズせず、ネイティブ SDK のジェネレーターはリクエスト構築前に
 * `LlmContentGenerator.stripPartFields` で取り除くため、通信路（wire）には決して乗らない。
 */
export const REATTACH_BOUNDARY_METADATA = 'qwen-code:reattach-boundary';

/**
 * Number of trailing parts of the last content that belong to a volatile
 * region, or 0 when the request ends without one. Each such part (one
 * text marker, then a text label and an inline image per replayed image; or
 * the catalog's single text part) converts to exactly one content block on
 * both the OpenAI-compatible and the Anthropic wire, so this equals the
 * trailing volatile block count.
 *
 * 日本語
 * 最後の content の末尾パーツのうち揮発領域に属するものの数。揮発領域で終わらないリクエストなら 0。
 * 各パーツ（テキストマーカー 1 つ、続いて再送画像ごとにテキストラベルとインライン画像。
 * またはカタログの単一テキストパーツ）は OpenAI 互換と Anthropic のどちらの通信形式でも
 * ちょうど 1 つのコンテンツブロックに変換されるため、この値は末尾の揮発ブロック数に等しい。
 * 【補足】処理: 最後の content のパーツから、マーカー付きパーツの最初の位置を findIndex で探し、
 * そこから末尾までの個数を返す。ContentListUnion は配列以外の形もとり得るユニオン型なので、
 * Array.isArray と 'parts' in last で形を確認している。
 */
export function trailingReattachPartCount(contents: ContentListUnion): number {
  const last = Array.isArray(contents) ? contents.at(-1) : undefined;
  const parts =
    last && typeof last === 'object' && 'parts' in last
      ? last.parts
      : undefined;
  if (!Array.isArray(parts) || parts.length === 0) return 0;
  const firstMarked = parts.findIndex(
    (part) =>
      typeof part === 'object' &&
      part !== null &&
      part.partMetadata?.[REATTACH_BOUNDARY_METADATA] === true,
  );
  if (firstMarked === -1) return 0;
  return parts.length - firstMarked;
}

// 【補足】履歴のコピーに対して画像の退避と再添付をまとめて行う関数（元の配列は書き換えない点が
// replaceImagePayloadsInPlace と異なる。各 content はスプレッド構文でコピーされるが、
// preserveImagePartsForContentIndex で残した content は元オブジェクトのまま返るため、それが最後の
// user content だと再添付時に元オブジェクトの parts が再代入される点に注意）。
// - preserveImagePartsForContentIndex: その位置の content は画像を残す
// - preserveLastUserImagePartCount: 最後のユーザー発言の末尾 N パーツは画像を残す
// 再添付対象は「直近 maxRecentImages 枚」＋「最後の content のマーカーが参照する画像」。
// 【推測】現在の本番コードからは呼ばれておらず（Grep ではテストのみ）、llm-chat.ts は
// replaceImagePayloadsInPlace + buildReattachParts の組み合わせを使っている。
export function prepareImagePayloadsForRequest(
  contents: Content[],
  options: {
    maxRecentImages: number;
    preserveImagePartsForContentIndex?: number;
    preserveLastUserImagePartCount?: number;
    store: ImagePayloadStore;
  },
): Content[] {
  const referencedIds = collectReferencedImageIds(
    contents.at(-1) ? [contents.at(-1)!] : [],
  );
  const collected: CollectedImage[] = [];
  const transformed = contents.map((content, index) => {
    if (index === options.preserveImagePartsForContentIndex) {
      return content;
    }
    if (index === contents.length - 1 && content.role === 'user') {
      const preserveCount = options.preserveLastUserImagePartCount ?? 0;
      const preserveFrom = Math.max(
        0,
        (content.parts?.length ?? 0) - preserveCount,
      );
      return {
        ...content,
        parts: content.parts?.map((part, partIndex) =>
          partIndex >= preserveFrom
            ? part
            : transformPart(part, options.store, collected),
        ),
      };
    }
    return {
      ...content,
      parts: content.parts?.map((part) =>
        transformPart(part, options.store, collected),
      ),
    };
  });

  const reattachById = new Map<string, StoredImagePayload>();
  const recent = recentUniqueImages(collected, options.maxRecentImages);
  for (const image of recent) {
    reattachById.set(image.stored.id, image.stored);
  }
  for (const image of collected) {
    if (referencedIds.has(image.stored.id)) {
      reattachById.set(image.stored.id, image.stored);
    }
  }
  for (const id of referencedIds) {
    const stored = options.store.get(id);
    if (stored) {
      reattachById.set(stored.id, stored);
    }
  }

  if (reattachById.size === 0) {
    return transformed;
  }

  const reattachParts: Part[] = [
    {
      text: reattachContextText([...reattachById.keys()]),
    },
    ...[...reattachById.values()].flatMap(labeledReattachParts),
  ];

  const last = transformed.at(-1);
  if (last?.role === 'user') {
    last.parts = [...(last.parts ?? []), ...reattachParts];
    return transformed;
  }

  return [...transformed, { role: 'user', parts: reattachParts }];
}

// 【補足】1 パーツを変換する。画像ならストアに保存してテキスト参照に置換し collected に記録、
// 関数応答（functionResponse）なら入れ子のパーツを再帰的に変換する。それ以外はそのまま返す。
function transformPart(
  part: Part,
  store: ImagePayloadStore,
  collected: CollectedImage[],
): Part {
  if (part.inlineData?.mimeType?.startsWith('image/') && part.inlineData.data) {
    const stored = store.put(part);
    collected.push({ stored });
    return { text: imageReferenceText(stored) };
  }

  if (part.functionResponse) {
    const nestedParts = getFunctionResponseParts(part);
    if (!nestedParts) return part;
    return {
      ...part,
      functionResponse: {
        ...part.functionResponse,
        parts: nestedParts.map((nested) =>
          transformPart(nested, store, collected),
        ),
      },
    };
  }

  return part;
}

function collectInlineImageIds(contents: Content[]): Set<string> {
  const ids = new Set<string>();
  for (const part of inlineImageParts(contents)) {
    ids.add(imagePartToStoredPayload(part).id);
  }
  return ids;
}

// 【補足】`function*` はジェネレーター関数（Java の Iterator を手書きせずに書ける構文）。
// yield で画像パーツを 1 つずつ返し、呼び出し側は for...of で遅延的に列挙する。
// トップレベルのパーツに加え、ツール結果（functionResponse）内の画像も 1 階層分だけ見る。
function* inlineImageParts(
  contents: Content[],
  skipContent?: Content,
): Generator<Part> {
  for (const content of contents) {
    if (content === skipContent) continue;
    for (const part of content.parts ?? []) {
      if (
        part.inlineData?.mimeType?.startsWith('image/') &&
        part.inlineData.data
      ) {
        yield part;
      }
      for (const inner of getFunctionResponseParts(part) ?? []) {
        if (
          inner.inlineData?.mimeType?.startsWith('image/') &&
          inner.inlineData.data
        ) {
          yield inner;
        }
      }
    }
  }
}

// 【補足】テキスト中の画像参照マーカーから id を集める（小文字に正規化）。関数応答の入れ子パーツは
// 再帰的に探索する。
function collectReferencedImageIds(contents: Content[]): Set<string> {
  const ids = new Set<string>();
  const collect = (parts: Part[] | undefined): void => {
    for (const part of parts ?? []) {
      for (const match of part.text?.matchAll(IMAGE_REFERENCE_PATTERN) ?? []) {
        const id = match[1];
        if (id) ids.add(id.toLowerCase());
      }
      collect(getFunctionResponseParts(part));
    }
  };
  for (const content of contents) {
    collect(content.parts);
  }
  return ids;
}

// 【補足】末尾（新しい側）から走査して重複 id を除きつつ最大 maxRecentImages 件を集め、
// 最後に reverse() して元の出現順（古い→新しい）に戻す。
function recentUniqueImages(
  collected: CollectedImage[],
  maxRecentImages: number,
): CollectedImage[] {
  if (maxRecentImages <= 0) {
    return [];
  }
  const recent: CollectedImage[] = [];
  const seen = new Set<string>();
  for (let index = collected.length - 1; index >= 0; index--) {
    const image = collected[index];
    if (!image || seen.has(image.stored.id)) continue;
    seen.add(image.stored.id);
    recent.push(image);
    if (recent.length === maxRecentImages) break;
  }
  return recent.reverse();
}

// 【補足】画像パーツから保存用データを作る。id は「MIME タイプ + NUL 区切り + データ」の SHA-256 の
// 先頭 12 桁。内容から決まる id なので、同じ画像は常に同じ id になる（コンテンツアドレス方式）。
function imagePartToStoredPayload(part: Part): StoredImagePayload {
  const data = part.inlineData?.data ?? '';
  const mimeType = part.inlineData?.mimeType ?? 'application/octet-stream';
  const hash = createHash('sha256')
    .update(mimeType)
    .update('\0')
    .update(data)
    .digest('hex');
  return {
    id: hash.slice(0, IMAGE_ID_LENGTH),
    mimeType,
    data,
    bytes: approxBase64Bytes(data),
    displayName: part.inlineData?.displayName,
  };
}

function imageReferenceText(stored: StoredImagePayload): string {
  return `[Image #${stored.id}: ${safeImageMimeType(stored.mimeType)}, ${stored.bytes} bytes]`;
}

function reattachContextText(ids: readonly string[]): string {
  return (
    'Images read earlier in this session (may be OUTDATED, do not treat as current UI state): ' +
    ids.map((id) => `Image #${id}`).join(', ') +
    '. Each one is labeled with its id below.'
  );
}

// A lone id list above N unlabeled images cannot be mapped back to them, so
// a one-image turn followed by several replays reads as "the old images are
// the new ones" (#12544). Label every replayed image with its id. The label
// deliberately makes no claim about which turn an image belongs to: this
// module cannot tell where the current turn starts, and a wrong claim in
// either direction misleads the model more than the header's caveat does.
//
// 日本語
// ラベルなしの N 枚の画像の上に id のリストだけを置いても、id と画像を対応付けられない。
// そのため 1 枚の画像を含むターンの後に複数の再送画像が続くと、「古い画像が新しい画像だ」と
// 読まれてしまう（#12544）。再送する画像すべてに id のラベルを付ける。ラベルは、画像がどのターンに
// 属するかについて意図的に何も主張しない。このモジュールは現在のターンの開始位置を判別できず、
// どちらの方向に誤った主張をしても、ヘッダーの注意書き以上にモデルを誤解させるからである。
function labeledReattachParts(stored: StoredImagePayload): Part[] {
  return [
    {
      text: `Image #${stored.id}: replayed snapshot from earlier in this session, may be OUTDATED`,
    },
    storedImageToPart(stored),
  ];
}

// 【補足】マーカー文字列に埋め込む MIME タイプを安全な形に制限する。想定外の文字（`]` など）が
// 入るとマーカーの正規表現が壊れたりプロンプトに不正な文字列が混入したりするため。
function safeImageMimeType(mimeType: string): string {
  return /^image\/[a-z0-9.+-]{1,64}$/i.test(mimeType)
    ? mimeType.toLowerCase()
    : 'image/unknown';
}

function storedImageToPart(stored: StoredImagePayload): Part {
  return {
    inlineData: {
      mimeType: stored.mimeType,
      data: stored.data,
      displayName: stored.displayName,
    },
  };
}
