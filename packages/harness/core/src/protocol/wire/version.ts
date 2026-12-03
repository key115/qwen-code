/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワイヤープロトコル（CLI ↔ SDK 間の JSONL 通信形式）のバージョンを表す型だけを置く。
// 型は単なる string で、実際の値（例: '1.5.0'）は protocol/index.ts の WIRE_PROTOCOL_VERSION 定数が持つ。

/** 线上协议版本类型；运行时字面量由 `protocol/index.ts` 的 WIRE_PROTOCOL_VERSION 维护。 */
// （上の中国語 JSDoc の訳）ワイヤープロトコルのバージョン型。実行時のリテラル値は
// `protocol/index.ts` の WIRE_PROTOCOL_VERSION で管理する。
export type WireProtocolVersion = string;
