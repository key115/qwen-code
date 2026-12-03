/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 各プロトコルのリクエスト体（wire = 実際に送る JSON）で使う、
// モデル関連フィールドの値の決め方をまとめた共通ユーティリティ。
// - 呼び出し元: transport/impl/geminiTransport.ts、transport/impl/*-factory/request/*StreamReqFactory.ts など。

import type { Model } from '../model/model.js';
import type { ModelStreamSystemContent } from '../modelStreamRequest.js';

/** 协议请求体里与模型相关字段的取值规则，供各协议工厂共用。 （プロトコルのリクエスト体でモデル関連フィールドの値を決めるルール。各プロトコルのファクトリーで共用。） */
export class ModelWireUtils {
  /**
   * 请求体 model 字段：key 带 `<source>/` 归属前缀（如自定义供应商的
   * `<providerId>/<modelId>`）时剥掉前缀，其余原样；modelId 自身可含 `/`。
   *
   * 日本語
   * リクエスト体の model フィールドの値。内部キー（key）に `<source>/` という所属プレフィックスが
   * 付いている場合（例: カスタムプロバイダーの `<providerId>/<modelId>`）はそれを取り除き、それ以外はそのまま使う。
   * modelId 自体に `/` が含まれることもある。
   *
   * 【補足】例: source='myproxy'、key='myproxy/qwen/qwen3-coder' → API には 'qwen/qwen3-coder' を送る。
   * 最初の `/` で単純に分割すると modelId 内の `/` まで壊すため、source 文字列と一致する場合だけ剥がしている。
   */
  static modelId(model: Model): string {
    const prefix = `${model.source}/`;
    return model.key.startsWith(prefix)
      ? model.key.slice(prefix.length)
      : model.key;
  }

  /** 协议只收字符串时的系统提示文本：块之间空行分隔，避免相邻段落粘连。 （プロトコルが文字列しか受け付けない場合のシステムプロンプト文字列。ブロック間を空行で区切り、隣接段落がくっつくのを防ぐ。） */
  static systemText(content: ModelStreamSystemContent): string {
    return typeof content === 'string'
      ? content
      : content.map((block) => block.text).join('\n\n');
  }
}
