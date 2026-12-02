/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `--input-format stream-json` 時に stdin から 1 行 1 JSON（JSON Lines）で
// 送られてくる SDK からのメッセージを読み取り、パースして非同期ジェネレーターで順次返す。
// 主な呼び出し元: packages/cli/src/nonInteractive/session.ts（Session のコンストラクタで生成し、
// メインループで read() を for await で消費する）。
// 受け取るのはユーザーメッセージ等の CLIMessage と、制御プロトコル（control_request / control_response /
// control_cancel_request）のメッセージ。
import { createInterface } from 'node:readline/promises';
import type { Readable } from 'node:stream';
import process from 'node:process';
import type {
  CLIControlRequest,
  CLIControlResponse,
  CLIMessage,
  ControlCancelRequest,
} from '../types.js';

// 【補足】入力 1 行が取りうるメッセージ型のユニオン型（Java なら共通インターフェース + instanceof 分岐に相当）。
// 実際の種類判定は呼び出し側が `type` フィールドで行う（判別可能なユニオン / discriminated union）。
export type StreamJsonInputMessage =
  | CLIMessage
  | CLIControlRequest
  | CLIControlResponse
  | ControlCancelRequest;

// 【補足】入力行のパース失敗を表す専用エラー。呼び出し側は instanceof で他のエラーと区別できる。
export class StreamJsonParseError extends Error {}

// 【補足】ストリーム（既定は process.stdin）を行単位で読み、StreamJsonInputMessage を順に生成するリーダー。
export class StreamJsonInputReader {
  private readonly input: Readable;

  constructor(input: Readable = process.stdin) {
    this.input = input;
  }

  // 【補足】`async *` は非同期ジェネレーター。呼び出し側は `for await (const msg of reader.read())` で
  // 1 メッセージずつ受け取る（Java の Iterator を非同期にしたイメージ）。
  // - crlfDelay: Infinity で \r\n を常に 1 つの改行として扱う（Windows 由来の入力対策）。
  // - 空行はスキップする。パースに失敗した行は StreamJsonParseError を投げ、ジェネレーターも終了する。
  // - stdin が閉じられる（EOF）とループが終わり、finally で readline を必ず close する。
  async *read(): AsyncGenerator<StreamJsonInputMessage> {
    const rl = createInterface({
      input: this.input,
      crlfDelay: Number.POSITIVE_INFINITY,
      terminal: false,
    });

    try {
      for await (const rawLine of rl) {
        const line = rawLine.trim();
        if (!line) {
          continue;
        }

        yield this.parse(line);
      }
    } finally {
      rl.close();
    }
  }

  // 【補足】1 行を JSON としてパースし、最低限の形（オブジェクトであり文字列の `type` を持つ）だけ検証する。
  // フィールドの詳細な検証は行わず、`as` で型アサーション（実行時チェックなしのキャスト）している点に注意。
  // JSON.parse の SyntaxError などは StreamJsonParseError に包み直して呼び出し側の扱いを統一する。
  private parse(line: string): StreamJsonInputMessage {
    try {
      const parsed = JSON.parse(line) as StreamJsonInputMessage;
      if (!parsed || typeof parsed !== 'object') {
        throw new StreamJsonParseError('Parsed value is not an object');
      }
      if (!('type' in parsed) || typeof parsed.type !== 'string') {
        throw new StreamJsonParseError('Missing required "type" field');
      }
      return parsed;
    } catch (error) {
      if (error instanceof StreamJsonParseError) {
        throw error;
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new StreamJsonParseError(
        `Failed to parse stream-json line: ${reason}`,
      );
    }
  }
}
