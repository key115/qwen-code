/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 出站リクエストパイプラインの抽象インターフェース Pipeline。
// 実装は pipeline/customOutboundPipeline.ts の CustomOutboundPipeline。
// impl/inference/* の各 API 実装はこの型に依存し、execute() でリクエストを送る。
import type { CustomRequest } from '../request/customRequest.js';
import type { CustomResponse } from '../response/customResponse.js';
import type { Valve } from './valve/valve.js';

/** An ordered request pipeline with caller-owned output. （出力オブジェクトを呼び出し側が所有する、順序付きのリクエストパイプライン。） */
export interface Pipeline {
  // 【補足】execute は内部で新しい出力を作って返す。invoke は渡された output に書き込む。
  execute(input: CustomRequest): Promise<CustomResponse>;
  invoke(input: CustomRequest, output: CustomResponse): Promise<void>;

  /** Insert a valve after `prev`, or at the head when it is omitted. （`prev` の直後にバルブを挿入する。省略時は先頭に挿入する。） */
  insert(name: string, valve: Valve, prev?: string): void;

  /** Append a valve at the tail, where it executes last. （末尾にバルブを追加する。最後に実行される。） */
  append(name: string, valve: Valve): void;
}
