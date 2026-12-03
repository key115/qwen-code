/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テストや再現用に「本物の LLM を呼ばず、あらかじめ用意した応答を返す」
// ための応答ストア。JSONL ファイル（1 行 1 JSON）から FakeResponse の列を読み込み、
// generateContent などが呼ばれるたびに次の応答を返す。統合テスト・E2E での決定的な再生に使う。
// FakeResponse は method 名で区別される判別可能ユニオン（discriminated union）で、
// method の値によって response の型が変わる（Java の sealed interface + record に近い）。
import type {
  GenerateContentResponse,
  CountTokensResponse,
  EmbedContentResponse,
} from '@google/genai';
import { promises } from 'node:fs';
import { ENV_FAKE_STREAM_DELAY_MS } from '../config/brand.js';
import { safeJsonStringify } from '../utils/safeJsonStringify.js';
import { SessionIdInvariantError } from '../utils/sessionIdInvariantError.js';

export type FakeResponse =
  | {
      method: 'generateContent';
      response: GenerateContentResponse;
    }
  | {
      method: 'generateContentStream';
      response: GenerateContentResponse[];
    }
  | {
      method: 'countTokens';
      response: CountTokensResponse;
    }
  | {
      method: 'embedContent';
      response: EmbedContentResponse;
    }
  | {
      method: 'utilityGenerateContent';
      response: string;
      /** Fails the fake request when the assembled wire session differs. （実際に送信用に組み立てられたセッション ID が異なる場合、この偽リクエストを失敗させる） */
      expectedSessionId?: string;
    };

export class FakeResponseStore {
  private callCounter = 0;
  private perMethodCursors = new Map<FakeResponse['method'], number>();

  constructor(private readonly responses: FakeResponse[]) {}

  // 【補足】空行を除いた各行を JSON.parse して応答列を作る。行の順番がそのまま再生順になる。
  static async fromFile(filePath: string): Promise<FakeResponseStore> {
    const fileContent = await promises.readFile(filePath, 'utf-8');
    const responses = fileContent
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as FakeResponse);
    return new FakeResponseStore(responses);
  }

  getNextResponse<
    M extends FakeResponse['method'],
    R = Extract<FakeResponse, { method: M }>['response'],
  >(method: M, request: unknown): R {
    // Streaming-replay mode (ENV_FAKE_STREAM_DELAY_MS set): consume per
    // method instead of one strict FIFO. Background utility calls (session
    // title, suggestions) fire concurrently with turns at nondeterministic
    // times; per-method queues keep turn replay deterministic regardless.
    // Legacy mode (env unset) stays bit-identical.
    //
    // 日本語
    // ストリーミング再生モード（ENV_FAKE_STREAM_DELAY_MS が設定されている場合）: 1 本の厳密な FIFO ではなく、
    // メソッドごとに応答を消費する。バックグラウンドのユーティリティ呼び出し（セッションタイトル生成、
    // 提案生成など）はターンと並行して予測できないタイミングで発生するが、メソッド別のキューにすれば
    // ターンの再生は常に決定的になる。
    // 従来モード（環境変数が未設定）は以前とまったく同じ挙動のまま。
    // 【補足】メソッド別モードでは、カーソルを method が一致する次の応答まで進めて返す。
    // 従来モードでは callCounter で先頭から順に返し、method が一致しなければ即エラーにする。
    if (process.env[ENV_FAKE_STREAM_DELAY_MS] !== undefined) {
      let cursor = this.perMethodCursors.get(method) ?? 0;
      while (cursor < this.responses.length && this.responses[cursor].method !== method) {
        cursor++;
      }
      const match = this.responses[cursor];
      this.perMethodCursors.set(method, cursor + 1);
      if (!match) {
        throw new Error(
          `No more mock responses for ${method}, got request:\n` +
            safeJsonStringify(request),
        );
      }
      return match.response as R;
    }

    const response = this.responses[this.callCounter++];
    if (!response) {
      throw new Error(
        `No more mock responses for ${method}, got request:\n` +
          safeJsonStringify(request),
      );
    }
    if (response.method !== method) {
      throw new Error(
        `Unexpected response type, next response was for ${response.method} but expected ${method}`,
      );
    }
    // 【補足】ユーティリティ呼び出しで expectedSessionId が指定されていれば、実際のリクエストの
    // sessionId と一致するかを検証する（セッション ID の取り違えバグをテストで検出するため）。
    if (
      response.method === 'utilityGenerateContent' &&
      response.expectedSessionId !== undefined
    ) {
      const actualSessionId = (request as { sessionId?: unknown }).sessionId;
      if (actualSessionId !== response.expectedSessionId) {
        throw new SessionIdInvariantError(
          `Unexpected utility sessionId: expected ${JSON.stringify(response.expectedSessionId)}, got ${JSON.stringify(actualSessionId)}`,
        );
      }
    }
    return response.response as R;
  }
}
