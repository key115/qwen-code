/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 各推論プロトコル用アダプター（ModelTransport）の共通インターフェースを定義する。
// - 実装は transport/impl/ 配下（ChatCompletionsTransport / ResponsesTransport / MessagesTransport /
//   GeminiTransport）と provider/qoder/qoderResponsesTransport.ts。
// - provider/impl/customModelProvider.ts が transportManager.resolve(protocol) で実装を取り出し、
//   stream() を呼んで LLM の応答をストリーム受信する。
// - 「中立形式のリクエスト（ModelStreamRequest）→ 各社 API 形式」「各社 API の応答 → 中立イベント
//   （ModelStreamEvent）」の変換だけを担い、HTTP 通信自体は渡された client に任せる。

import type { ModelProtocol } from './modelProtocol.js';
import type { ModelStreamEvent } from '../event/modelStreamEvent.js';
import type { ModelStreamRequest } from '../modelStreamRequest.js';

/**
 * ModelTransport 可用的推理 client 形状壳：两家 client（开源 CustomClient、
 * 商业化 QoderClient）协议面无交集，契约层不做结构约束，
 * 具体类型由各实现收窄为自己服务的 client。
 *
 * 日本語
 * ModelTransport が受け取れる推論クライアント（client）の「形だけの型」。
 * 2 種類のクライアント（オープンソース版の CustomClient、商用版の QoderClient）は
 * プロトコル面で共通部分がないため、契約（インターフェース）層では構造を縛らない。
 * 具体的な型は各実装が自分の扱う client 型に絞り込む（narrow）。
 *
 * 【補足】`object` は「プリミティブ以外なら何でもよい」型。実装側の stream() 引数は
 * CustomClient のようにより具体的な型で宣言されている（メソッド引数の双変性により TypeScript では許される）。
 */
export type ModelStreamClient = object;

/** 模型协议适配契约：只做出入参协议映射，网络发送委托给逐次传入的 Client。 （モデルプロトコル適配の契約: 入出力のプロトコル変換だけを行い、ネットワーク送信は呼び出しごとに渡される Client に委ねる。） */
export interface ModelTransport {
  /** 本实现固定的推理协议，一个实现只服务一种协议。 （この実装が担当する固定の推論プロトコル。1 実装 = 1 プロトコル。） */
  readonly protocol: ModelProtocol;

  /**
   * 编码请求、经 Client API 发起流式调用并归一事件流；协议类型不向调用方暴露。
   *
   * client 只以形状壳出现：实现自行收窄为自己服务的 client 类型
   * （开源协议收 CustomClient、商业化收 QoderClient），
   * 本契约不持有执行器，实现可做成无状态单例。
   *
   * 日本語
   * リクエストをエンコードし、Client API 経由でストリーミング呼び出しを行い、
   * 返ってきたイベント列を中立形式に正規化する。プロトコル固有の型は呼び出し側に見せない。
   *
   * client は「形だけの型」として渡される。実装側で自分の扱う client 型に絞り込む
   * （オープンなプロトコルは CustomClient、商用版は QoderClient を受け取る）。
   * この契約自体は実行器（executor）を保持しないので、実装はステートレスなシングルトンにできる。
   *
   * 【補足】戻り値の AsyncGenerator は「非同期に値を 1 つずつ返すイテレーター」。
   * 呼び出し側は `for await (const ev of transport.stream(...))` でテキスト断片・ツール呼び出し・
   * 使用量などのイベントを受信順に処理する（Java の Iterator + 非同期版のようなもの）。
   */
  stream(
    client: ModelStreamClient,
    request: ModelStreamRequest,
  ): AsyncGenerator<ModelStreamEvent>;
}
