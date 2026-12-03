/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * E2E tests for SDK session-id functionality:
 * - sessionId option: Allows users to specify a custom session ID
 * - Validation: Session ID must be a valid UUID
 * - Integration: Session ID is passed to CLI via --session-id flag
 * - Behavior: sessionId cannot be used with resume or continue
 *
 * 日本語
 * SDK のセッション ID 機能の E2E テスト:
 * - sessionId オプション: 利用者が独自のセッション ID を指定できる
 * - 検証: セッション ID は有効な UUID でなければならない
 * - 連携: セッション ID は --session-id フラグで CLI に渡される
 * - 振る舞い: sessionId は resume（再開）や continue（続行）と併用できない
 */

// 【補足】このファイルの役割: query() の options.sessionId を中心に、セッション ID の扱いを実モデルで検証する。
// セッション ID は会話記録（chat recording）の保存先や、後で resume するときの識別子になる。
// 流れ: SDK（packages/sdk-typescript）が sessionId を UUID 形式チェック → CLI 起動引数 --session-id に変換 →
// CLI が system/init メッセージの session_id として返す。
// beforeEach で chatRecording: true にしているのは、記録ファイルが残らないと「同じ ID の再利用」を
// CLI が検出できず、重複検出テストが成立しないため。
// 【補足】UUID の形式: xxxxxxxx-xxxx-Vxxx-Nxxx-xxxxxxxxxxxx。V（14 文字目）がバージョン（1〜5 を許可）、
// N（19 文字目）がバリアント（8/9/a/b を許可）。以下のテスト値はこの規則に合わせて作られている。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { query, isSDKSystemMessage, type SDKMessage } from '@qwen-code/sdk';
import {
  SDKTestHelper,
  createSharedTestOptions,
  assertSuccessfulCompletion,
} from './test-helper.js';

const SHARED_TEST_OPTIONS = createSharedTestOptions();

describe('Session ID Support (E2E)', () => {
  let helper: SDKTestHelper;
  let testDir: string;

  beforeEach(async () => {
    helper = new SDKTestHelper();
    // Enable chat recording for session-id tests to allow duplicate session detection
    // 重複セッションを検出できるよう、session-id のテストでは会話記録を有効にする
    testDir = await helper.setup('session-id', { chatRecording: true });
  });

  afterEach(async () => {
    await helper.cleanup();
  });

  // 【補足】sessionId オプションの基本動作を確認するグループ。
  describe('sessionId Option', () => {
    // 【補足】有効な UUID を指定するとクエリが正常終了し、getSessionId() がその値を返すことを確認する。
    it('should accept a valid UUID as sessionId', async () => {
      // Valid UUID v4: 4 in position 14, 8/9/a/b in position 19
      // 有効な UUID v4: 14 文字目が 4、19 文字目が 8/9/a/b のいずれか
      const customSessionId = '12345678-1234-4234-8234-123456789abc';

      const q = query({
        prompt: 'What is 1 + 1? Just the number.',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          sessionId: customSessionId,
          debug: false,
        },
      });

      const messages: SDKMessage[] = [];

      try {
        for await (const message of q) {
          messages.push(message);
        }

        assertSuccessfulCompletion(messages);

        // Verify the query used the custom session ID
        // クエリが指定したセッション ID を使ったことを確認する
        expect(q.getSessionId()).toBe(customSessionId);
      } finally {
        await q.close();
      }
    });

    // 【補足】CLI 側でも指定した ID が使われていること（init メッセージの session_id が一致）を確認する。
    // init を受け取ったら break で読み取りを打ち切る（モデルの応答完了までは待たない）。
    it('should use sessionId in system init message', async () => {
      // Valid UUID v4: 4 in position 14, 8/9/a/b in position 19
      // 有効な UUID v4: 14 文字目が 4、19 文字目が 8/9/a/b のいずれか
      const customSessionId = 'abcdef12-3456-4234-abcd-ef1234567890';

      const q = query({
        prompt: 'Say hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          sessionId: customSessionId,
          debug: false,
        },
      });

      const messages: SDKMessage[] = [];

      try {
        for await (const message of q) {
          messages.push(message);

          // Stop after we get the system init message
          // system/init メッセージを受け取ったら止める
          if (isSDKSystemMessage(message) && message.subtype === 'init') {
            expect(message.session_id).toBe(customSessionId);
            break;
          }
        }
      } finally {
        await q.close();
      }
    });

    // 【補足】debug + logLevel 'debug' にすると SDK が CLI の起動コマンドを stderr コールバックに出力する。
    // そのログに '--session-id' と指定した ID が含まれることで、CLI へ引数として渡されたことを確認する。
    it('should pass sessionId to CLI via arguments', async () => {
      // Valid UUID v4: 4 in position 14, 8/9/a/b in position 19
      // 有効な UUID v4: 14 文字目が 4、19 文字目が 8/9/a/b のいずれか
      const customSessionId = 'a1b2c3d4-e5f6-4234-abcd-ef1234567890';
      const stderrMessages: string[] = [];

      const q = query({
        prompt: 'What is 2 + 2? Just the number.',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          sessionId: customSessionId,
          debug: true,
          logLevel: 'debug',
          stderr: (msg: string) => {
            stderrMessages.push(msg);
          },
        },
      });

      try {
        for await (const _message of q) {
          // Consume all messages
          // すべてのメッセージを読み捨てる
        }

        // Verify that CLI was spawned with --session-id argument
        // CLI が --session-id 引数付きで起動されたことを確認する
        const hasSessionIdArg = stderrMessages.some((msg) =>
          msg.includes('--session-id'),
        );
        expect(hasSessionIdArg).toBe(true);

        // Verify the session ID value is in the arguments
        // セッション ID の値が引数に含まれていることを確認する
        const hasCorrectSessionId = stderrMessages.some((msg) =>
          msg.includes(customSessionId),
        );
        expect(hasCorrectSessionId).toBe(true);
      } finally {
        await q.close();
      }
    });

    // 【補足】sessionId を指定しないと SDK が UUID を自動生成することを、UUID の正規表現で確認する。
    it('should auto-generate sessionId when not provided', async () => {
      const q = query({
        prompt: 'What is 3 + 3? Just the number.',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          debug: false,
        },
      });

      const messages: SDKMessage[] = [];

      try {
        for await (const message of q) {
          messages.push(message);
        }

        assertSuccessfulCompletion(messages);

        // Verify the query has a valid auto-generated session ID
        // クエリが有効な自動生成のセッション ID を持つことを確認する
        const sessionId = q.getSessionId();
        expect(sessionId).toBeDefined();
        expect(sessionId).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
        );
      } finally {
        await q.close();
      }
    });

    // 【補足】sessionId（新しい ID で開始）と resume（既存セッションを再開）は意味が矛盾するので、
    // CLI が拒否してエラーになることを期待するテスト。
    // 【注意: 実装との差異】try 内の `throw new Error('Expected query to fail ...')` は直後の catch に捕まり、
    // catch は `expect(error).toBeDefined()` しか見ないため、CLI が拒否しなかった場合でもこのテストは通ってしまう。
    it('should reject using sessionId with resume', async () => {
      // Valid UUIDs: 4 in position 14, 8/9/a/b in position 19
      // 有効な UUID: 14 文字目が 4、19 文字目が 8/9/a/b のいずれか
      const customSessionId = '11111111-2222-4333-a444-555555555555';
      const resumeSessionId = '66666666-7777-4888-b999-000000000000';

      // CLI rejects using --session-id with --resume
      // CLI は --session-id と --resume の併用を拒否する
      const q = query({
        prompt: 'Say hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          sessionId: customSessionId,
          resume: resumeSessionId,
          debug: false,
        },
      });

      try {
        for await (const _message of q) {
          // Consume messages
          // メッセージを読み捨てる
        }
        // Should not reach here - CLI should reject this combination
        // ここには到達しないはず — CLI はこの組み合わせを拒否するべき
        throw new Error(
          'Expected query to fail when using sessionId with resume',
        );
      } catch (error) {
        // Expected to fail - CLI rejects --session-id with --resume
        // 失敗するのが期待どおり — CLI は --session-id と --resume の併用を拒否する
        expect(error).toBeDefined();
      } finally {
        await q.close();
      }
    });
  });

  // 【補足】SDK 側の UUID 形式チェックを確認するグループ。不正な ID は CLI を起動する前に query() 呼び出しの
  // 時点で同期的に例外になる（そのため `expect(() => query(...)).toThrow()` の形で検証できる）。
  describe('Session ID Validation', () => {
    // 【補足】UUID の形をしていない文字列は 'Invalid sessionId' で拒否される。
    it('should reject invalid sessionId format', async () => {
      const invalidSessionId = 'not-a-valid-uuid';

      expect(() => {
        query({
          prompt: 'Say hello',
          options: {
            ...SHARED_TEST_OPTIONS,
            cwd: testDir,
            sessionId: invalidSessionId,
          },
        });
      }).toThrow(/Invalid sessionId/);
    });

    // 【補足】バージョン桁が 1〜5 以外の UUID は拒否される。
    it('should reject sessionId with wrong UUID version', async () => {
      // UUID version 6 (not valid - must be 1-5)
      // UUID バージョン 6（無効 — 1〜5 でなければならない）
      const invalidVersionSessionId = '12345678-1234-6789-8234-123456789abc';

      expect(() => {
        query({
          prompt: 'Say hello',
          options: {
            ...SHARED_TEST_OPTIONS,
            cwd: testDir,
            sessionId: invalidVersionSessionId,
          },
        });
      }).toThrow(/Invalid sessionId/);
    });

    // 【補足】バリアント桁が 8/9/a/b 以外の UUID は拒否される。
    it('should reject sessionId with invalid variant', async () => {
      // Invalid variant (must be 8, 9, a, or b in position 19)
      // 無効なバリアント（19 文字目は 8, 9, a, b のいずれかでなければならない）
      const invalidVariantSessionId = '12345678-1234-1234-c234-823456789abc';

      expect(() => {
        query({
          prompt: 'Say hello',
          options: {
            ...SHARED_TEST_OPTIONS,
            cwd: testDir,
            sessionId: invalidVariantSessionId,
          },
        });
      }).toThrow(/Invalid sessionId/);
    });

    // 【補足】空文字の sessionId を渡しても例外にならず、クエリが最後まで動くことを確認する（現状の挙動の記録）。
    it('should handle empty sessionId gracefully', async () => {
      // Note: Empty string behavior - validation skips it but Query constructor may use it
      // This test documents the current behavior
      // 注: 空文字の扱い — 検証処理は空文字をスキップするが、Query のコンストラクターがそれを使う可能性がある。
      // このテストは現在の挙動を記録するためのもの。
      // 【補足】JS では '' は falsy なので、`if (sessionId)` のような判定では「未指定」と同じに扱われる。
      const q = query({
        prompt: 'Say hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          sessionId: '',
        },
      });

      try {
        // When empty string is provided, the query should still be created
        // The actual session ID behavior depends on implementation details
        // 空文字が渡されても、クエリ自体は作成されるはず。
        // 実際のセッション ID がどうなるかは実装の詳細次第。
        const sessionId = q.getSessionId();
        expect(sessionId).toBeDefined();

        // If empty string is used, it's passed through; otherwise a UUID is generated
        // Either way, the query should function
        // 空文字がそのまま使われるか、UUID が生成されるかのどちらか。
        // いずれにせよクエリは動作するはず。
        for await (const _message of q) {
          // Consume messages
          // メッセージを読み捨てる
        }
      } finally {
        await q.close();
      }
    });

    // 【補足】許可されるバージョン（1〜5）とバリアント（8/9/a/b）の組み合わせがすべて受け付けられることを確認する。
    // メッセージは読まずにすぐ close() するので、モデル呼び出しは発生しない（query() の生成が通るかだけを見る）。
    // 各行末コメントは「バージョン番号, バリアント文字」を表す。
    it('should accept various valid UUID formats', async () => {
      const validUUIDs = [
        '12345678-1234-1234-8234-123456789abc', // version 1, variant 8 （バージョン 1、バリアント 8）
        '12345678-1234-1234-9234-123456789abc', // version 1, variant 9 （バージョン 1、バリアント 9）
        '12345678-1234-1234-a234-123456789abc', // version 1, variant a （バージョン 1、バリアント a）
        '12345678-1234-1234-b234-123456789abc', // version 1, variant b （バージョン 1、バリアント b）
        '12345678-1234-2234-8234-123456789abc', // version 2, variant 8 （バージョン 2、バリアント 8）
        '12345678-1234-3234-8234-123456789abc', // version 3, variant 8 （バージョン 3、バリアント 8）
        '12345678-1234-4234-8234-123456789abc', // version 4, variant 8 （バージョン 4、バリアント 8）
        '12345678-1234-5234-8234-123456789abc', // version 5, variant 8 （バージョン 5、バリアント 8）
      ];

      for (const uuid of validUUIDs) {
        const q = query({
          prompt: 'Say hi',
          options: {
            ...SHARED_TEST_OPTIONS,
            cwd: testDir,
            sessionId: uuid,
            debug: false,
          },
        });

        try {
          // Just verify the query is created without throwing
          // 例外なくクエリが作成されることだけを確認する
          expect(q.getSessionId()).toBe(uuid);
        } finally {
          await q.close();
        }
      }
    });
  });

  // 【補足】マルチターン会話でも指定したセッション ID が維持されるかを確認するグループ。
  describe('Multi-turn with Custom Session ID', () => {
    // 【補足】非同期ジェネレーターで 2 通の発話を送り、受け取ったすべての system メッセージの session_id が
    // 指定した ID と一致することを確認する（ターンをまたいで ID が変わらないこと）。
    it('should maintain custom sessionId across multiple turns', async () => {
      // Valid UUID v4: 4 in position 14, 8/9/a/b in position 19
      // 有効な UUID v4: 14 文字目が 4、19 文字目が 8/9/a/b のいずれか
      const customSessionId = '99999999-8888-4777-a666-555555555555';

      async function* createConversation(): AsyncIterable<{
        type: 'user';
        session_id: string;
        message: { role: 'user'; content: string };
        parent_tool_use_id: null;
      }> {
        yield {
          type: 'user',
          session_id: customSessionId,
          message: {
            role: 'user',
            content: 'What is 1 + 1?',
          },
          parent_tool_use_id: null,
        };

        await new Promise((resolve) => setTimeout(resolve, 100));

        yield {
          type: 'user',
          session_id: customSessionId,
          message: {
            role: 'user',
            content: 'What is 2 + 2?',
          },
          parent_tool_use_id: null,
        };
      }

      const q = query({
        prompt: createConversation(),
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          sessionId: customSessionId,
          debug: false,
        },
      });

      const messages: SDKMessage[] = [];

      try {
        for await (const message of q) {
          messages.push(message);
        }

        assertSuccessfulCompletion(messages);

        // Verify all system messages use the custom session ID
        // すべての system メッセージが指定したセッション ID を使っていることを確認する
        const systemMessages = messages.filter(isSDKSystemMessage);
        for (const sysMsg of systemMessages) {
          expect(sysMsg.session_id).toBe(customSessionId);
        }
      } finally {
        await q.close();
      }
    });
  });

  // 【補足】同じセッション ID を 2 回使うと CLI が重複を検出して終了コード 1 で終わり、SDK がそれを
  // 例外として利用者に伝えることを確認するグループ。既存の会話記録を誤って上書きしないための保護機能。
  // 1 回目のクエリで会話記録（chatRecording: true）が作られるので、2 回目の起動時に重複が分かる。
  // env の SANDBOX_SET_UID_GID: 'true' は、【推測】サンドボックス（コンテナ）実行時に CLI をホストと同じ
  // UID/GID で動かし、1 回目に書いた記録ファイルを 2 回目でも読めるようにするための指定
  // （この環境変数の解釈は packages/cli/src/serve/sandbox.ts を参照）。
  describe('Session ID Duplicate Detection', () => {
    // 【補足】2 回目のクエリの for await が /CLI process exited with code 1/ で reject されることを確認する。
    it('should reject duplicate sessionId with error', async () => {
      // Generate a unique UUID for this test
      // このテスト専用の一意な UUID を生成する
      const customSessionId = crypto.randomUUID();

      // First query: create a session with the custom session ID
      // 1 回目のクエリ: 指定したセッション ID でセッションを作る
      const q1 = query({
        prompt: 'Say hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          sessionId: customSessionId,
          env: {
            SANDBOX_SET_UID_GID: 'true',
          },
        },
      });

      // Consume the first query to completion and close it
      // 1 回目のクエリを最後まで読み切って閉じる
      try {
        for await (const _msg of q1) {
          // consume
          // 読み捨てる
        }
      } finally {
        await q1.close();
      }

      // Second query: try to use the same session ID
      // This should fail because the session ID is already in use
      // CLI will exit with code 1 when detecting duplicate session ID
      // 2 回目のクエリ: 同じセッション ID を使おうとする。
      // そのセッション ID はすでに使用済みなので失敗するはず。
      // CLI は重複したセッション ID を検出すると終了コード 1 で終了する。
      const q2 = query({
        prompt: 'Say hello again',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          sessionId: customSessionId,
          env: {
            SANDBOX_SET_UID_GID: 'true',
          },
        },
      });

      // The error should be propagated and the iteration should throw
      // When iterating over messages, if CLI exits with code 1 (duplicate session ID),
      // the error should be thrown during iteration
      // エラーは利用者側へ伝播し、イテレーションが例外を投げるはず。
      // メッセージを読んでいる最中に CLI が終了コード 1（セッション ID の重複）で終わると、
      // その読み取り中に例外が投げられる。
      // 【補足】`expect(async () => {...}).rejects.toThrow()` は「非同期関数が reject されること」を検証する vitest の書き方。
      await expect(async () => {
        for await (const _msg of q2) {
          // consume
          // 読み捨てる
        }
      }).rejects.toThrow(/CLI process exited with code 1/);

      await q2.close();
    });

    // 【補足】上のテストと同じ状況を try/catch で書き、例外が Error インスタンスであること、メッセージに
    // 終了コードが含まれること、そして例外が確かに捕まったこと（errorCaught）を明示的に確認する。
    it('should throw error when CLI exits with non-zero code', async () => {
      // Generate a unique UUID for this test
      // このテスト専用の一意な UUID を生成する
      const customSessionId = crypto.randomUUID();

      // First query: create a session and properly close it after completion
      // 1 回目のクエリ: セッションを作り、完了後にきちんと閉じる
      const q1 = query({
        prompt: 'Say hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          sessionId: customSessionId,
          env: {
            SANDBOX_SET_UID_GID: 'true',
          },
        },
      });

      try {
        for await (const _msg of q1) {
          // consume
          // 読み捨てる
        }
      } finally {
        await q1.close();
      }

      // Second query with same session ID
      // When using the same session ID, CLI will detect the duplicate and exit with code 1
      // 同じセッション ID での 2 回目のクエリ。
      // 同じセッション ID を使うと、CLI は重複を検出して終了コード 1 で終了する。
      const q2 = query({
        prompt: 'Say hello again',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          sessionId: customSessionId,
          env: {
            SANDBOX_SET_UID_GID: 'true',
          },
        },
      });

      let errorCaught = false;
      let errorMessage = '';

      try {
        // Iterate over messages - the error should be thrown during iteration
        // because CLI exits with code 1 when detecting duplicate session ID
        // メッセージを読む — CLI は重複セッション ID を検出すると終了コード 1 で終わるため、
        // 読み取り中に例外が投げられるはず。
        for await (const _msg of q2) {
          // consume
          // 読み捨てる
        }
      } catch (error) {
        errorCaught = true;
        // CLI errors are written directly to console (stderr inherit mode)
        // SDK only reports the exit status, not the error message
        // CLI のエラー内容はコンソールに直接書かれる（stderr を親プロセスから引き継ぐモード）。
        // SDK が伝えるのは終了ステータスだけで、エラーメッセージ本文は含まれない。
        expect(error instanceof Error).toBe(true);
        errorMessage = error instanceof Error ? error.message : String(error);
        // Verify the error message contains the expected exit code
        // エラーメッセージに期待した終了コードが含まれることを確認する
        expect(errorMessage).toContain('CLI process exited with code 1');
      } finally {
        await q2.close();
      }

      // Verify that an error was actually caught during message iteration
      // メッセージの読み取り中に実際に例外が捕まったことを確認する
      expect(errorCaught).toBe(true);
    });
  });

  // 【補足】SDK 側（getSessionId()）と CLI 側（メッセージの session_id）でセッション ID が一致するかを確認するグループ。
  describe('Session ID Consistency', () => {
    // 【補足】指定した ID が getSessionId() と全 system メッセージの両方に現れることを確認する。
    it('should expose same sessionId via getSessionId() and messages', async () => {
      // Valid UUID v4: 4 in position 14, 8/9/a/b in position 19
      // 有効な UUID v4: 14 文字目が 4、19 文字目が 8/9/a/b のいずれか
      const customSessionId = 'aaaaaaaa-bbbb-4ccc-adde-eeeeeeeeeeee';

      const q = query({
        prompt: 'Say hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          sessionId: customSessionId,
          debug: false,
        },
      });

      const messages: SDKMessage[] = [];

      try {
        for await (const message of q) {
          messages.push(message);
        }

        // Verify getSessionId() matches the option
        // getSessionId() がオプションの値と一致することを確認する
        expect(q.getSessionId()).toBe(customSessionId);

        // Verify system messages have the same session ID
        // system メッセージが同じセッション ID を持つことを確認する
        const systemMessages = messages.filter(isSDKSystemMessage);
        expect(systemMessages.length).toBeGreaterThan(0);
        for (const sysMsg of systemMessages) {
          expect(sysMsg.session_id).toBe(customSessionId);
        }
      } finally {
        await q.close();
      }
    });

    // 【補足】sessionId を指定しない 2 つのクエリが、互いに異なる UUID を自動生成し、CLI もそれぞれの ID で
    // 動いていることを確認する。
    it('should generate different session IDs for different queries', async () => {
      // Read each query only up to its init system message, which echoes the
      // session ID the CLI is running under. The init message arrives before
      // any model call, so this test does not depend on a model completion.
      // 各クエリは init の system メッセージまでだけ読む。init には CLI が実際に使っているセッション ID が
      // そのまま入っている。init はモデル呼び出しより前に届くので、このテストはモデルの応答完了に依存しない。
      // 【補足】`ReturnType<typeof query>` は「query 関数の戻り値の型」を取り出す TS のユーティリティ型
      // （Query クラスを import せずに型を書ける）。
      const readInitSessionId = async (
        q: ReturnType<typeof query>,
      ): Promise<string | undefined> => {
        for await (const message of q) {
          if (isSDKSystemMessage(message) && message.subtype === 'init') {
            return message.session_id;
          }
        }
        return undefined;
      };

      // The Query constructor starts the CLI initialize handshake eagerly, so
      // the two queries are started one after another: constructing both up
      // front spawns two CLI containers concurrently, whose handshakes have
      // exceeded the control-request timeout under CI shard contention
      // (#14579). This matches the other multi-query tests in this file.
      // Query のコンストラクターは CLI の初期化ハンドシェイクを即座に開始するので、2 つのクエリは
      // 順番に（1 つ目を閉じてから 2 つ目を）開始する。両方を先に生成すると CLI コンテナが 2 つ同時に
      // 起動し、CI のシャード（並列実行単位）が混み合っているとハンドシェイクが制御リクエストの
      // タイムアウトを超えることがあった（#14579）。このファイルの他の複数クエリのテストと同じやり方。
      const q1 = query({
        prompt: 'Say one',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          debug: false,
        },
      });

      let cliSessionId1: string | undefined;
      try {
        cliSessionId1 = await readInitSessionId(q1);
      } finally {
        await q1.close();
      }

      const q2 = query({
        prompt: 'Say two',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          debug: false,
        },
      });

      let cliSessionId2: string | undefined;
      try {
        cliSessionId2 = await readInitSessionId(q2);
      } finally {
        await q2.close();
      }

      const sessionId1 = q1.getSessionId();
      const sessionId2 = q2.getSessionId();

      // Session IDs should be different
      // セッション ID は互いに異なるはず
      expect(sessionId1).toBeDefined();
      expect(sessionId2).toBeDefined();
      expect(sessionId1).not.toBe(sessionId2);

      // The CLI runs each query under its SDK-generated session ID
      // CLI は各クエリを、SDK が生成したセッション ID のもとで実行する
      expect(cliSessionId1).toBe(sessionId1);
      expect(cliSessionId2).toBe(sessionId2);

      // Both should be valid UUIDs
      // どちらも有効な UUID であるはず
      expect(sessionId1).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
      expect(sessionId2).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
    });
  });
});
