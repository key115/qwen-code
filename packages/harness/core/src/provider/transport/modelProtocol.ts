/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LLM 推論 API の「通信プロトコル種別」を表す型と定数を定義する。
// - ModelProtocol 型は ModelTransport（transport/modelTransport.ts）の protocol プロパティや、
//   ModelTransportManager（transport/modelTransportManager.ts）の検索キーとして使われる。
// - 同じ「モデル」でも OpenAI 互換・Anthropic・Gemini などで HTTP の要求/応答形式が違うため、
//   どの形式で話すかをこの識別子で切り替える。

/**
 * 推理协议标识。品牌化字符串：只有经本模块导出常量标注的字符串才是合法协议，
 * core 不枚举协议全集，品牌协议常量（如远程协议）由归属包自带。
 *
 * 日本語
 * 推論プロトコル（API の通信形式）の識別子。ブランド化（branded）された文字列型で、
 * このモジュールが export する定数として型付けされた文字列だけが正しいプロトコルとして扱われる。
 * core はプロトコルの全種類を列挙しない。独自ブランドのプロトコル定数（例: リモート用プロトコル）は
 * それを所有するパッケージ側で定義する。
 *
 * 【補足】ブランド型（branded type）の仕組み:
 * TypeScript の型は構造的（structural）なので、普通の `string` 型だと任意の文字列を渡せてしまう。
 * `string & { [modelProtocol]: 'ModelProtocol' }` のように実在しない unique symbol プロパティを
 * 交差（&）させると、`as ModelProtocol` で明示的にキャストした値しか代入できなくなる。
 * Java でいえば「String を包んだ専用の値クラス」を実行時コストなしで型レベルだけで実現するイメージ。
 * `declare const` は型定義用の宣言だけで、実行時には何も生成されない。
 */
declare const modelProtocol: unique symbol;
export type ModelProtocol = string & {
  readonly [modelProtocol]: 'ModelProtocol';
};

/** core 本就知晓的三种开源推理协议常量。 （core が標準で知っているオープンな推論プロトコルの定数。） */
// 【補足】コメントは「三種」だが実際には 4 つ（Chat Completions / Responses / Anthropic Messages / Gemini）
// 定義されている。各定数は transport/impl/*Transport.ts の `protocol` プロパティに設定され、
// ModelTransportManager がこの値をキーに実装を選ぶ。
// provider/impl/customModelProviderFactory.ts で設定ファイル上の文字列（例: 'gemini'）からこれらへ変換される。
export const OPENAI_CHAT_COMPLETIONS =
  'openai-chat-completions' as ModelProtocol;
export const OPENAI_RESPONSES = 'openai-responses' as ModelProtocol;
export const ANTHROPIC_MESSAGES = 'anthropic-messages' as ModelProtocol;
export const GOOGLE_GEMINI = 'gemini' as ModelProtocol;
