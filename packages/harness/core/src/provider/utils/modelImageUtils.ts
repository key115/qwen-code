/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話中の画像ブロックを「各社 API に送れる形」へ判定・変換する共通ユーティリティ。
// - 呼び出し元: transport/impl/*-factory/request/*StreamReqFactory.ts（Chat Completions / Responses /
//   Messages / Gemini の各リクエスト組み立て）。
// - 判定内容: ①サポート外の画像形式（SVG など）はテキストのプレースホルダーに置き換え、
//   ②視覚（vision）非対応モデルなら画像を省略した旨のテキストに置き換え、
//   ③`data:` URL は base64 データに分解し直す。
// - これをプロトコルごとに書くと判定がずれるため、ここで一度だけ行い、各ファクトリーは結果を
//   自分のワイヤー形式（wire format = 実際に送る JSON の形）へ書き出すだけにしている。

import type { ModelImageBlock } from '../modelStreamRequest.js';
import {
  isSupportedImageMediaType,
  normalizeImageMediaType,
  unsupportedImagePlaceholder,
  type SupportedImageMediaType,
} from '../../utils/supportedImageTypes.js';

/** 图片块的发送形态：可发送的 base64 / URL 源，或降级后的占位文本。 （画像ブロックの送信形態: 送信可能な base64 / URL ソース、または降格したプレースホルダー文字列。） */
// 【補足】`type` プロパティで種類を判別するユニオン型（判別可能ユニオン / discriminated union）。
// Java の sealed interface + record のようなもので、`if (x.type === 'base64')` の後は
// TypeScript が自動的に mediaType / data を持つ型だと絞り込んでくれる。
export type ModelImageProjection =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'base64';
      readonly mediaType: SupportedImageMediaType;
      readonly data: string;
    }
  | { readonly type: 'url'; readonly url: string };

/** 非视觉模型发送时的占位文本；历史里的图片块保持不变。 （視覚非対応モデルへ送るときの代替テキスト。会話履歴内の画像ブロック自体は書き換えない。） */
// 【補足】モデルへの指示として英語のまま送る文字列。「画像が必要ならユーザーに視覚対応モデルへの
// 切り替えを頼むように」とモデルに伝えている。履歴は保持されるので、後で視覚対応モデルへ切り替えれば画像が再び送られる。
const NON_VISION_IMAGE_PLACEHOLDER =
  '[Image omitted: the current model does not support image input. ' +
  'Ask the user to switch to a vision-capable model if the image content is needed.]';

/**
 * 图片块的协议无关判定，供各协议工厂共用：媒体类型校验、视觉能力降级与
 * data URL 拆解只在这里做一次，各协议只负责把结果写成自己的 wire 形状。
 *
 * 日本語
 * プロトコルに依存しない画像ブロック判定。各プロトコルのファクトリーで共用する。
 * メディアタイプ（MIME タイプ）の検証、視覚能力による降格、data URL の分解はここで一度だけ行い、
 * 各プロトコルはその結果を自分のワイヤー形式に書き出すことだけを担当する。
 */
export class ModelImageUtils {
  /**
   * 不支持的媒体类型（含 SVG）与非视觉模型降级为占位文本；data URL 拆回
   * base64 源；无有效数据的源返回 undefined，由调用方跳过。
   *
   * 日本語
   * サポート外のメディアタイプ（SVG を含む）と視覚非対応モデルはプレースホルダー文字列に降格する。
   * data URL は base64 ソースに分解し直す。有効なデータを持たないソースは undefined を返し、呼び出し側でスキップさせる。
   *
   * 【補足】判定順序:
   *   1. resolveSource() で形式チェック（サポート外ならこの時点で text になる）。
   *   2. 結果が undefined / text、またはモデルが視覚対応なら、そのまま返す。
   *   3. それ以外（送れる画像だがモデルが非対応）は NON_VISION_IMAGE_PLACEHOLDER に置き換える。
   */
  static resolve(
    source: ModelImageBlock['source'],
    supportsVision: boolean,
  ): ModelImageProjection | undefined {
    const resolved = ModelImageUtils.resolveSource(source);
    if (!resolved || resolved.type === 'text' || supportsVision) {
      return resolved;
    }
    return { type: 'text', text: NON_VISION_IMAGE_PLACEHOLDER };
  }

  /** OpenAI 两协议只收 URL 形态，base64 源拼成 data URL。 （OpenAI の 2 プロトコル（Chat Completions / Responses）は URL 形式しか受け付けないので、base64 ソースは data URL に組み立てる。） */
  // 【補足】`Exclude<Union, { type: 'text' }>` はユニオン型から text 型を除いた型（base64 | url）を作る
  // ユーティリティ型。テキストに降格した値は渡せないことを型で保証している。
  static toUrl(
    image: Exclude<ModelImageProjection, { type: 'text' }>,
  ): string {
    return image.type === 'base64'
      ? `data:${image.mediaType};base64,${image.data}`
      : image.url;
  }

  // 【補足】ソースの種類ごとに分岐する:
  // - base64 ソース → resolveBase64 で MIME タイプ検証。
  // - `data:<mime>;base64,<data>` 形式の URL → 正規表現で MIME とデータを取り出して base64 扱い。
  //   （フラグ i = 大小文字無視、s = `.` が改行にもマッチ、u = Unicode モード）
  // - 拡張子 .svg の URL → SVG はサポート外なのでプレースホルダー。
  // - その他の URL → そのまま URL として送る（取得はモデル提供側が行う）。
  private static resolveSource(
    source: ModelImageBlock['source'],
  ): ModelImageProjection | undefined {
    if (source.type === 'base64') {
      return ModelImageUtils.resolveBase64(source.mediaType, source.data);
    }
    if (!source.url) return undefined;
    const dataUrl = /^data:([^;,]+);base64,(.*)$/isu.exec(source.url);
    if (dataUrl) {
      return ModelImageUtils.resolveBase64(dataUrl[1], dataUrl[2]);
    }
    return ModelImageUtils.isSvgUrl(source.url)
      ? { type: 'text', text: unsupportedImagePlaceholder('image/svg+xml') }
      : { type: 'url', url: source.url };
  }

  private static resolveBase64(
    mediaType: string,
    data: string,
  ): ModelImageProjection | undefined {
    if (!mediaType || !data) return undefined;
    if (!isSupportedImageMediaType(mediaType)) {
      return { type: 'text', text: unsupportedImagePlaceholder(mediaType) };
    }
    return {
      type: 'base64',
      mediaType: normalizeImageMediaType(mediaType) as SupportedImageMediaType,
      data,
    };
  }

  // 【補足】まず URL として解析してパス部分の拡張子を見る。相対パスなど URL として解析できない
  // 文字列は例外になるので、catch 側で `?` や `#` より前の部分を手動で切り出して判定する。
  private static isSvgUrl(url: string): boolean {
    try {
      return new URL(url).pathname.toLowerCase().endsWith('.svg');
    } catch {
      return url.toLowerCase().split(/[?#]/u, 1)[0].endsWith('.svg');
    }
  }
}
