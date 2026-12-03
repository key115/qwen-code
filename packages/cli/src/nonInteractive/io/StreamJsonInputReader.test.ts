/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: StreamJsonInputReader（同ディレクトリ）の単体テスト。
// `--input-format stream-json` 時に SDK から stdin へ 1 行 1 JSON（JSON Lines）で送られるメッセージを、
// 正しく読み取り・パースし、壊れた行では StreamJsonParseError を投げることを確認する。
// 本番では packages/cli/src/nonInteractive/session.ts が reader.read() を for await で消費するため、
// ここが壊れると SDK からのユーザー入力や制御メッセージ（control_request 等）が一切届かなくなる。
// 【補足】stdin の代わりに PassThrough（書いたデータをそのまま読める Duplex ストリーム）を使い、
// テストから write()/end() で任意の入力を流し込んでいる。end() で EOF になり、read() のループが終わる。
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  StreamJsonInputReader,
  StreamJsonParseError,
  type StreamJsonInputMessage,
} from './StreamJsonInputReader.js';

// 【補足】vi.restoreAllMocks() で各テスト後に spy/mock を元に戻し、テスト間の干渉を防ぐ。
describe('StreamJsonInputReader', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('read', () => {
    /**
     * Test parsing all supported message types in a single test
     * （サポートしている全メッセージ種別のパースを 1 つのテストでまとめて検証する）
     * 【補足】user / control_request / control_response / control_cancel_request の 4 種が、
     * 内容を変えずにそのまま（toEqual で深い比較）返ることを確認する。
     */
    it('should parse valid messages of all types', async () => {
      const input = new PassThrough();
      const reader = new StreamJsonInputReader(input);

      const messages = [
        {
          type: 'user',
          session_id: 'test-session',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'hello world' }],
          },
          parent_tool_use_id: null,
        },
        {
          type: 'control_request',
          request_id: 'req-1',
          request: { subtype: 'initialize' },
        },
        {
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: 'req-1',
            response: { initialized: true },
          },
        },
        {
          type: 'control_cancel_request',
          request_id: 'req-1',
        },
      ];

      for (const msg of messages) {
        input.write(JSON.stringify(msg) + '\n');
      }
      input.end();

      const parsed: StreamJsonInputMessage[] = [];
      for await (const msg of reader.read()) {
        parsed.push(msg);
      }

      expect(parsed).toHaveLength(messages.length);
      expect(parsed).toEqual(messages);
    });

    // 【補足】複数行を順に書き込んだとき、書き込み順どおりに 1 行 1 メッセージで返ることを確認する。
    it('should parse multiple messages', async () => {
      const input = new PassThrough();
      const reader = new StreamJsonInputReader(input);

      const message1 = {
        type: 'control_request',
        request_id: 'req-1',
        request: { subtype: 'initialize' },
      };

      const message2 = {
        type: 'user',
        session_id: 'test-session',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'hello' }],
        },
        parent_tool_use_id: null,
      };

      input.write(JSON.stringify(message1) + '\n');
      input.write(JSON.stringify(message2) + '\n');
      input.end();

      const messages: StreamJsonInputMessage[] = [];
      for await (const msg of reader.read()) {
        messages.push(msg);
      }

      expect(messages).toHaveLength(2);
      expect(messages[0]).toEqual(message1);
      expect(messages[1]).toEqual(message2);
    });

    // 【補足】空行・空白/タブだけの行は読み飛ばし、前後の空白はトリムしてからパースすることを確認する。
    // SDK 側が余分な改行を送っても StreamJsonParseError にならないことが目的。
    it('should skip empty lines and trim whitespace', async () => {
      const input = new PassThrough();
      const reader = new StreamJsonInputReader(input);

      const message = {
        type: 'user',
        session_id: 'test-session',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'hello' }],
        },
        parent_tool_use_id: null,
      };

      input.write('\n');
      input.write('  ' + JSON.stringify(message) + '  \n');
      input.write('  \n');
      input.write('\t\n');
      input.end();

      const messages: StreamJsonInputMessage[] = [];
      for await (const msg of reader.read()) {
        messages.push(msg);
      }

      expect(messages).toHaveLength(1);
      expect(messages[0]).toEqual(message);
    });

    /**
     * Consolidated error handling test cases
     * （エラー処理のテストケースをまとめたもの）
     * 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
     * `$name` はテスト名に各ケースの name が埋め込まれる。不正 JSON・type 欠落・オブジェクト以外の値など、
     * どの壊れ方でも StreamJsonParseError（理由を含むメッセージ付き）が投げられ、
     * メッセージが 1 件も返らないことを確認する。
     * なお配列 `[1,2,3]` は typeof が 'object' のため「type 欠落」側のエラーになる点も固定している。
     */
    it.each([
      {
        name: 'invalid JSON',
        input: '{"invalid": json}\n',
        expectedError: 'Failed to parse stream-json line',
      },
      {
        name: 'missing type field',
        input:
          JSON.stringify({ session_id: 'test-session', message: 'hello' }) +
          '\n',
        expectedError: 'Missing required "type" field',
      },
      {
        name: 'non-object value (string)',
        input: '"just a string"\n',
        expectedError: 'Parsed value is not an object',
      },
      {
        name: 'non-object value (null)',
        input: 'null\n',
        expectedError: 'Parsed value is not an object',
      },
      {
        name: 'array value',
        input: '[1, 2, 3]\n',
        expectedError: 'Missing required "type" field',
      },
      {
        name: 'type field not a string',
        input: JSON.stringify({ type: 123, session_id: 'test-session' }) + '\n',
        expectedError: 'Missing required "type" field',
      },
    ])(
      'should throw StreamJsonParseError for $name',
      async ({ input: inputLine, expectedError }) => {
        const input = new PassThrough();
        const reader = new StreamJsonInputReader(input);

        input.write(inputLine);
        input.end();

        const messages: StreamJsonInputMessage[] = [];
        // 【補足】for await 中に投げられた例外を try/catch で捕まえ、後で型とメッセージを検証する。
        let error: unknown;

        try {
          for await (const msg of reader.read()) {
            messages.push(msg);
          }
        } catch (e) {
          error = e;
        }

        expect(messages).toHaveLength(0);
        expect(error).toBeInstanceOf(StreamJsonParseError);
        expect((error as StreamJsonParseError).message).toContain(
          expectedError,
        );
      },
    );

    // 【補足】コンストラクタ引数を省略すると process.stdin を読む（本番の既定動作）ことを確認する。
    it('should use process.stdin as default input', () => {
      const reader = new StreamJsonInputReader();
      // Access private field for testing constructor default parameter
      // （コンストラクタの既定引数を検証するため private フィールドにアクセスしている。
      //   TypeScript の private はコンパイル時だけの制約なので、unknown 経由のキャストで実行時には読める）
      expect((reader as unknown as { input: typeof process.stdin }).input).toBe(
        process.stdin,
      );
    });

    // 【補足】任意のストリームを渡すとそれが入力として使われる（テストや埋め込み用途の差し替え口）ことを確認する。
    it('should use provided input stream', () => {
      const customInput = new PassThrough();
      const reader = new StreamJsonInputReader(customInput);
      // Access private field for testing constructor parameter
      // （コンストラクタ引数を検証するため private フィールドにアクセスしている）
      expect((reader as unknown as { input: typeof customInput }).input).toBe(
        customInput,
      );
    });
  });
});
