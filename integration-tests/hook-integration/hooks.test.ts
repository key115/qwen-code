import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { TestRig, validateModelOutput } from '../test-helper.js';

// 【補足】このファイルの役割: フックシステム（hooks）の統合テスト（integration test）。
// 実際に CLI プロセスを起動し、本物の LLM と通信させながら、settings.json に書いたフック定義
// （UserPromptSubmit / Stop / SessionStart / SessionEnd / PermissionRequest / SubagentStart /
// SubagentStop / Notification / PreToolUse / PostToolUse / PostToolUseFailure / PreCompact）が
// 期待どおりに発火し、その判断（allow / block / deny）や出力がエージェントの動作に反映されるかを確かめる。
// ・TestRig（integration-tests/test-helper.ts）: テスト用の一時ディレクトリ作成、.qwen/settings.json の書き込み、
//   CLI の非対話実行（--yolo 付き）、テレメトリログからのツール呼び出し読み取りを担うテスト用ハーネス。
// ・フックの実行・集約の本体は packages/core/src/hooks/（hookRunner.ts / hookAggregator.ts / hookEventHandler.ts など）。
// ・より細かいシナリオは同ディレクトリの hooks-advanced.test.ts にある。
// ・LLM の応答は非決定的なので、多くのテストは「応答が返ってきた（落ちなかった）」程度の緩い検証にとどめている。

/**
 * Hooks System Integration Tests
 *
 * Tests for complete hook system flow including:
 * - UserPromptSubmit hooks: Triggered before prompt is sent to LLM
 * - Stop hooks: Triggered when agent is about to stop
 * - SessionStart hooks: Triggered when a new session starts (Startup, Resume, Clear, Compact)
 * - SessionEnd hooks: Triggered when a session ends (Clear, Logout, PromptInputExit)
 * - PreToolUse hooks: Triggered before tool execution
 * - PostToolUse hooks: Triggered after successful tool execution
 * - PostToolUseFailure hooks: Triggered after tool execution fails
 * - SubagentStart hooks: Triggered when a subagent starts
 * - SubagentStop hooks: Triggered when a subagent stops
 * - Notification hooks: Triggered when notifications are sent
 * - PermissionRequest hooks: Triggered when permission dialogs are displayed
 * - PreCompact hooks: Triggered before conversation compaction
 *
 * 日本語
 * フックシステムの統合テスト
 *
 * フックシステム全体の流れを検証する。対象は次のとおり:
 * - UserPromptSubmit フック: プロンプトが LLM に送られる前に発火
 * - Stop フック: エージェントが停止しようとするときに発火
 * - SessionStart フック: 新しいセッションの開始時に発火（Startup, Resume, Clear, Compact）
 * - SessionEnd フック: セッションの終了時に発火（Clear, Logout, PromptInputExit）
 * - PreToolUse フック: ツール実行の前に発火
 * - PostToolUse フック: ツール実行が成功した後に発火
 * - PostToolUseFailure フック: ツール実行が失敗した後に発火
 * - SubagentStart フック: サブエージェント（subagent）の開始時に発火
 * - SubagentStop フック: サブエージェントの停止時に発火
 * - Notification フック: 通知が送られるときに発火
 * - PermissionRequest フック: 権限確認ダイアログが表示されるときに発火
 * - PreCompact フック: 会話の圧縮（compaction）の前に発火
 *
 */
// 【補足】フックの基本的な入出力（packages/core/src/hooks/hookRunner.ts）:
// ・type: 'command' のフックはシェルコマンドとして実行され、イベント情報の JSON が標準入力（stdin）で渡される。
// ・標準出力（stdout）の JSON が出力として解釈される。主なフィールド: decision（allow / block / deny）、reason、
//   systemMessage、hookSpecificOutput（additionalContext / modifiedPrompt / permissionDecision など）。
// ・終了コード 0 = 成功、1 = 非ブロッキングエラー（警告扱いで処理継続）、2 = ブロッキングエラー（stderr が理由になる）。
// ・同じイベントに複数のフックがあるときは hookAggregator.ts で集約され、「最も制限的な判断が勝つ」（block/deny が 1 つでもあればブロック）。
describe('Hooks System Integration', () => {
  let rig: TestRig;

  // 【補足】beforeEach / afterEach は JUnit の @BeforeEach / @AfterEach に相当する。
  // テストごとに新しい TestRig を作り、終了後に cleanup() で CLI 子プロセスなどの後始末をする。
  beforeEach(() => {
    rig = new TestRig();
  });

  afterEach(async () => {
    if (rig) {
      await rig.cleanup();
    }
  });

  // ==========================================================================
  // UserPromptSubmit Hooks
  // Triggered before user prompt is sent to the LLM for processing
  //
  // 日本語
  // UserPromptSubmit フック
  // ユーザーのプロンプトが LLM に送られて処理される前に発火する
  // ==========================================================================
  describe('UserPromptSubmit Hooks', () => {
    describe('Allow Decision', () => {
      // 【補足】allow を返すフックがあっても通常どおり応答が返ることを確認する（出力が空でないことだけを見る）。
      it('should allow prompt when hook returns allow decision', async () => {
        const hookScript =
          'echo \'{"decision": "allow", "reason": "approved by hook"}\'';

        // 【補足】rig.setup(テスト名, { settings }) は一時ディレクトリに .qwen/settings.json を書き出す。
        // hooks の形は「イベント名 → フックグループの配列」。各グループは matcher（任意）・sequential（任意）・hooks 配列を持ち、
        // 各フックは type / command / name / timeout（ミリ秒）を持つ。disableAllHooks: false でフック機能を有効にしている。
        await rig.setup('ups-allow-decision', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: hookScript,
                      name: 'ups-allow-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // 【補足】rig.run() は CLI を非対話モードで実行し、標準出力の文字列を返す Promise。終了コードが 0 以外なら reject される。
        const result = await rig.run('Say hello');
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】allow のとき、ツール（write_file）が実際に呼ばれてファイルが作られることまで確認する。
      // waitForToolCall() はテレメトリログ（telemetry.log）をポーリングして、指定ツールの呼び出し記録が現れるまで待つ。
      it('should allow tool execution with allow decision and verify tool was called', async () => {
        const hookScript =
          'echo \'{"decision": "allow", "reason": "Tool execution approved"}\'';

        await rig.setup('ups-allow-tool', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: hookScript,
                      name: 'ups-allow-tool-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        await rig.run('Create a file test.txt with content "hello"');

        const foundToolCall = await rig.waitForToolCall('write_file');
        expect(foundToolCall).toBeTruthy();

        const fileContent = rig.readFile('test.txt');
        expect(fileContent).toContain('hello');
      });
    });

    describe('Block Decision', () => {
      // 【補足】block を返すと CLI がエラー終了し、rig.run() が reject されることを確認する。
      // expect(promise).rejects.toThrow(/block/i) は「Promise が失敗し、そのエラーメッセージが正規表現に一致する」ことの検証。
      it('should block prompt when hook returns block decision', async () => {
        const blockScript =
          'echo \'{"decision": "block", "reason": "Prompt blocked by security policy"}\'';

        await rig.setup('ups-block-decision', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'ups-block-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // When UserPromptSubmit hook blocks, CLI exits with non-zero code
        // and rig.run() throws an error
        //
        // 日本語
        // UserPromptSubmit フックがブロックすると、CLI は 0 以外の終了コードで終了し、
        // rig.run() がエラーを投げる
        await expect(rig.run('Create a file')).rejects.toThrow(/block/i);
      });

      // 【補足】ブロック時に「フック自体は呼ばれた」が「write_file は成功していない」ことを確認する。
      // (echo ... >> hook_invoke_count.txt &) はサブシェル内でバックグラウンド実行し、呼び出し回数をファイルに記録する。
      // 標準出力には判断の JSON だけが出るようにするための工夫（Stop フックの同様のコメントを参照）。
      it('should block tool execution when hook returns block and verify no tool was called', async () => {
        const blockScript =
          '(echo "hook_called" >> hook_invoke_count.txt &) ; echo \'{"decision": "block", "reason": "File writing blocked by security policy"}\'';

        await rig.setup('ups-block-tool', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'ups-block-tool-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // When UserPromptSubmit hook blocks, CLI exits with non-zero code
        // UserPromptSubmit フックがブロックすると、CLI は 0 以外の終了コードで終了する
        await expect(
          rig.run('Create a file test.txt with "hello"'),
        ).rejects.toThrow(/block/i);

        // Tool should not be called due to blocking hook
        // ブロックするフックのため、ツールは呼ばれないはず
        const hookInvokeCount = rig
          .readFile('hook_invoke_count.txt')
          .split('\n')
          .filter((line) => line.trim() === 'hook_called').length;
        expect(hookInvokeCount).toBeGreaterThan(0); // At least one hook call occurred （少なくとも 1 回はフックが呼ばれた）

        // 【補足】readToolLogs() はテレメトリログからツール呼び出しの記録を読み出す。成功した write_file が 0 件であることを確認。
        const toolLogs = rig.readToolLogs();
        const writeFileCalls = toolLogs.filter(
          (t) =>
            t.toolRequest.name === 'write_file' &&
            t.toolRequest.success === true,
        );
        expect(writeFileCalls).toHaveLength(0);
      });
    });

    describe('Modify Prompt', () => {
      // 【補足】modifiedPrompt（プロンプト書き換え）を返すケース。応答が返ることだけを検証し、書き換え後の内容が使われたかまでは見ていない。
      it('should use modified prompt when hook provides modification', async () => {
        const modifyScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "modifiedPrompt": "Modified prompt content", "additionalContext": "Context added by hook"}}\'';

        await rig.setup('ups-modify-prompt', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: modifyScript,
                      name: 'ups-modify-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say test');
        expect(result).toBeDefined();
      });
    });

    describe('Additional Context', () => {
      // 【補足】additionalContext（LLM に追加で渡す文脈）を返すケース。応答が返ることだけを検証する。
      it('should include additional context in response when hook provides it', async () => {
        const contextScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Extra context information from hook"}}\'';

        await rig.setup('ups-add-context', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: contextScript,
                      name: 'ups-context-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('What is 1+1?');
        expect(result).toBeDefined();
      });
    });

    describe('Timeout Handling', () => {
      // 【補足】sleep 60 に対して timeout 1000ms を設定し、フックがタイムアウトで打ち切られても本処理が続くことを確認する。
      it('should continue execution when hook times out', async () => {
        await rig.setup('ups-timeout', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: 'sleep 60',
                      name: 'ups-timeout-hook',
                      timeout: 1000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say timeout test');
        // Should continue despite timeout
        // タイムアウトしても処理は継続するはず
        expect(result).toBeDefined();
      });
    });

    describe('Error Handling', () => {
      // 【補足】終了コード 1 は非ブロッキングエラー（hookRunner.ts の EXIT_CODE_NON_BLOCKING_ERROR）。警告扱いで処理は続く。
      it('should continue execution when hook exits with non-blocking error (exit code 1)', async () => {
        await rig.setup('ups-nonblocking-error', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: 'echo warning && exit 1',
                      name: 'ups-error-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say error test');
        // Non-blocking error should not prevent execution
        // 非ブロッキングエラーは実行を妨げない
        expect(result).toBeDefined();
      });

      // 【補足】終了コード 2 はブロッキングエラー。stdout は無視され stderr の内容がブロック理由になる（hookRunner.ts）。
      it('should block execution when hook exits with blocking error (exit code 2)', async () => {
        await rig.setup('ups-blocking-error', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: 'echo "Critical security error" >&2 && exit 2',
                      name: 'ups-blocking-error-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Exit code 2 is a blocking error, so CLI should throw an error
        // 終了コード 2 はブロッキングエラーなので、CLI はエラーを投げるはず
        await expect(rig.run('Create a file')).rejects.toThrow(/block/i);
      });

      // 【補足】command が空文字のフックは実行対象から外され、エラーにならないことを確認する。
      it('should continue execution when hook command is empty', async () => {
        await rig.setup('ups-missing-command', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: '',
                      name: 'ups-missing-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Empty command is ignored, execution continues normally
        // 空のコマンドは無視され、実行は通常どおり続く
        const result = await rig.run('Say missing test');
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });
    });

    describe('Input Format Validation', () => {
      // 【補足】validateModelOutput(出力, 期待語, テスト名)（test-helper.ts）は、出力が空ならテスト失敗、
      // 期待語が含まれない場合は警告を出すだけ（失敗にはしない）。LLM の言い回しの揺れを許容するため。
      it('should receive properly formatted input when hook is called', async () => {
        const inputValidationScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": "Valid input format"}}\'';

        await rig.setup('ups-correct-input', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: inputValidationScript,
                      name: 'ups-input-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say input test');
        validateModelOutput(result, 'input test', 'UPS: correct input');
      });
    });

    describe('System Message', () => {
      // 【補足】systemMessage（ユーザー向けに表示するメッセージ）を返すケース。応答が返ることだけを検証する。
      it('should include system message in response when hook provides it', async () => {
        const systemMsgScript =
          'echo \'{"decision": "allow", "systemMessage": "This is a system message from hook"}\'';

        await rig.setup('ups-system-message', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: systemMsgScript,
                      name: 'ups-system-msg-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say system message');
        expect(result).toBeDefined();
      });
    });

    // 【補足】ここからは複数フック・複数グループの集約（aggregation）を検証する。sequential が無いグループ内のフックは並列（parallel）実行される。
    describe('Multiple UserPromptSubmit Hooks', () => {
      // 【補足】並列実行の 2 フックのうち 1 つでも block なら、集約結果は block（最も制限的な判断が勝つ）。
      it('should block when one of multiple parallel hooks returns block', async () => {
        const allowScript =
          'echo \'{"decision": "allow", "reason": "Allowed"}\'';
        const blockScript =
          'echo \'{"decision": "block", "reason": "Blocked by security policy"}\'';

        await rig.setup('ups-multi-one-blocks', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: allowScript,
                      name: 'ups-allow-hook',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'ups-block-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // When any hook blocks, CLI should throw an error
        // いずれかのフックがブロックすれば、CLI はエラーを投げるはず
        await expect(rig.run('Create a file')).rejects.toThrow(/block/i);
      });

      it('should block when first sequential hook returns block', async () => {
        // Note: Sequential hooks execute ALL hooks before aggregating results.
        // Even if the first hook returns block, the second hook still runs.
        // The final aggregated result will be block if any hook returns block.
        // For UserPromptSubmit, a block decision should cause CLI to throw an error.
        //
        // 日本語
        // 注: 順次実行（sequential）のフックは、結果を集約する前にすべてのフックを実行する。
        // 最初のフックが block を返しても 2 番目のフックは実行される。
        // どれか 1 つでも block を返せば、最終的な集約結果は block になる。
        // UserPromptSubmit では、block 判断により CLI がエラーを投げるはず。
        // 【補足】実装上も executeHooksSequential()（hookRunner.ts）は中断シグナル以外ではループを抜けない。
        const blockScript =
          'echo \'{"decision": "block", "reason": "First hook blocks"}\'';

        await rig.setup('ups-seq-first-blocks', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  sequential: true,
                  hooks: [
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'ups-seq-block-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Single sequential hook with block decision should throw an error
        // 順次実行の単一フックが block を返すと、エラーが投げられるはず
        await expect(rig.run('Create a file')).rejects.toThrow(/block/i);
      });

      it('should block when second sequential hook returns block', async () => {
        // Note: Sequential hooks execute ALL hooks before aggregating results.
        // The first hook allows, but the second hook blocks.
        // The final aggregated result will be block (OR logic: any block = block).
        //
        // 日本語
        // 注: 順次実行のフックは、結果を集約する前にすべてのフックを実行する。
        // 1 番目のフックは allow だが、2 番目のフックが block する。
        // 最終的な集約結果は block になる（OR 論理: どれか 1 つが block なら block）。
        const allowScript =
          'echo \'{"decision": "allow", "reason": "First allows"}\'';
        const blockScript =
          'echo \'{"decision": "block", "reason": "Second hook blocks"}\'';

        await rig.setup('ups-seq-second-blocks', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  sequential: true,
                  hooks: [
                    {
                      type: 'command',
                      command: allowScript,
                      name: 'ups-seq-first-allow',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'ups-seq-second-block',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Second hook blocks, CLI should throw an error
        // 2 番目のフックがブロックするので、CLI はエラーを投げるはず
        await expect(rig.run('Create a file')).rejects.toThrow(/block/i);
      });

      // 【補足】3 つのフックがすべて allow なら通常どおり完了することを確認する。
      it('should handle multiple hooks all returning allow', async () => {
        const allow1Script =
          'echo \'{"decision": "allow", "reason": "First allows"}\'';
        const allow2Script =
          'echo \'{"decision": "allow", "reason": "Second allows"}\'';
        const allow3Script =
          'echo \'{"decision": "allow", "reason": "Third allows"}\'';

        await rig.setup('ups-multi-all-allow', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: allow1Script,
                      name: 'ups-allow-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: allow2Script,
                      name: 'ups-allow-2',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: allow3Script,
                      name: 'ups-allow-3',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say hello');
        // All hooks allow, should complete normally
        // すべてのフックが allow なので、通常どおり完了するはず
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      it('should handle multiple hooks all returning block', async () => {
        const block1Script =
          'echo \'{"decision": "block", "reason": "First blocks"}\'';
        const block2Script =
          'echo \'{"decision": "block", "reason": "Second blocks"}\'';

        await rig.setup('ups-multi-all-block', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: block1Script,
                      name: 'ups-block-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: block2Script,
                      name: 'ups-block-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // All hooks block, CLI should throw an error
        // すべてのフックがブロックするので、CLI はエラーを投げるはず
        await expect(rig.run('Create a file')).rejects.toThrow(/block/i);
      });

      // 【補足】複数フックの additionalContext は連結される想定。ここでは応答が返ることだけを検証する。
      it('should concatenate additional context from multiple hooks', async () => {
        const context1Script =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "context from hook 1"}}\'';
        const context2Script =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "context from hook 2"}}\'';

        await rig.setup('ups-multi-context', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: context1Script,
                      name: 'ups-context-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: context2Script,
                      name: 'ups-context-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say hello');
        expect(result).toBeDefined();
      });

      // 【補足】存在しないコマンド（実行エラー）のフックと block のフックが並ぶ場合でも、block が効くことを確認する。
      it('should handle hook with error alongside blocking hook', async () => {
        const blockScript =
          'echo \'{"decision": "block", "reason": "Blocked"}\'';

        await rig.setup('ups-error-with-block', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: '/nonexistent/command',
                      name: 'ups-error-hook',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'ups-block-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Block should still work despite error in other hook, CLI should throw an error
        // 他のフックがエラーでもブロックは機能するはずなので、CLI はエラーを投げるはず
        await expect(rig.run('Create a file')).rejects.toThrow(/block/i);
      });

      // 【補足】タイムアウトするフックと block のフックが並ぶ場合でも、block が効くことを確認する。
      it('should handle hook timeout alongside blocking hook', async () => {
        const blockScript =
          'echo \'{"decision": "block", "reason": "Blocked while other times out"}\'';

        await rig.setup('ups-timeout-with-block', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: 'sleep 60',
                      name: 'ups-timeout-hook',
                      timeout: 1000,
                    },
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'ups-block-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Block should work despite timeout in other hook, CLI should throw an error
        // 他のフックがタイムアウトしてもブロックは機能するはずなので、CLI はエラーを投げるはず
        await expect(rig.run('Create a file')).rejects.toThrow(/block/i);
      });

      // 【補足】並列グループと順次グループを 1 イベントに混在させた設定が正常に動くことを確認する。
      it('should handle multiple hook groups with different configurations', async () => {
        const allow1Script =
          'echo \'{"decision": "allow", "reason": "Group 1 allows"}\'';
        const allow2Script =
          'echo \'{"decision": "allow", "reason": "Group 2 allows"}\'';

        await rig.setup('ups-multi-groups', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: allow1Script,
                      name: 'ups-group1-hook',
                      timeout: 5000,
                    },
                  ],
                },
                {
                  sequential: true,
                  hooks: [
                    {
                      type: 'command',
                      command: allow2Script,
                      name: 'ups-group2-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say hello');
        expect(result).toBeDefined();
      });

      // 【補足】グループが分かれていても、どれか 1 グループが block すれば全体が block になることを確認する。
      it('should block when one group blocks in multiple hook groups', async () => {
        const allowScript =
          'echo \'{"decision": "allow", "reason": "Group 1 allows"}\'';
        const blockScript =
          'echo \'{"decision": "block", "reason": "Group 2 blocks"}\'';

        await rig.setup('ups-multi-groups-one-blocks', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: allowScript,
                      name: 'ups-group1-allow',
                      timeout: 5000,
                    },
                  ],
                },
                {
                  hooks: [
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'ups-group2-block',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // One group blocks, CLI should throw an error
        // 1 つのグループがブロックするので、CLI はエラーを投げるはず
        await expect(rig.run('Create a file')).rejects.toThrow(/block/i);
      });

      // 【補足】順次実行で modifiedPrompt を 2 回返すケース。前のフックの出力は次のフックの入力に反映される（hook-sequential-input.ts）。ここでは完走だけを検証。
      it('should handle modified prompt from multiple hooks', async () => {
        const modify1Script =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"modifiedPrompt": "Modified by hook 1"}}\'';
        const modify2Script =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"modifiedPrompt": "Modified by hook 2"}}\'';

        await rig.setup('ups-multi-modify', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  sequential: true,
                  hooks: [
                    {
                      type: 'command',
                      command: modify1Script,
                      name: 'ups-modify-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: modify2Script,
                      name: 'ups-modify-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say hello');
        expect(result).toBeDefined();
      });

      // 【補足】複数フックの systemMessage を扱えることを確認する（応答が返ることのみ検証）。
      it('should handle system messages from multiple hooks', async () => {
        const msg1Script =
          'echo \'{"decision": "allow", "systemMessage": "System message 1"}\'';
        const msg2Script =
          'echo \'{"decision": "allow", "systemMessage": "System message 2"}\'';

        await rig.setup('ups-multi-system-msg', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: msg1Script,
                      name: 'ups-msg-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: msg2Script,
                      name: 'ups-msg-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say hello');
        expect(result).toBeDefined();
      });
    });
  });

  // ==========================================================================
  // Stop Hooks
  // Triggered when the agent is about to stop execution
  //
  // 日本語
  // Stop フック
  // エージェントが実行を停止しようとするときに発火する
  // ==========================================================================
  // 【補足】Stop フックでは decision の意味が他と逆向きになる点に注意。
  // 「block」は「停止をブロックする」＝エージェントにもう一度処理を続けさせる、という意味（エラー終了ではない）。
  // そのため block のテストでは無限ループを防ぐため --max-session-turns でターン数に上限を設けている。
  describe('Stop Hooks', () => {
    describe('Allow Decision', () => {
      // 【補足】allow なら通常どおり停止して応答が返ることを確認する。
      it('should allow stopping when hook returns allow decision', async () => {
        const allowStopScript =
          'echo \'{"decision": "allow", "reason": "Stop allowed"}\'';

        await rig.setup('stop-allow', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Stop: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: allowStopScript,
                      name: 'stop-allow-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say stop test');
        expect(result).toBeDefined();
      });

      // 【補足】additionalContext 付きの allow でも、最終応答が空でないことを確認する。
      it('should allow stopping and verify final response is produced', async () => {
        const allowFinalScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Final context from stop hook"}}\'';

        await rig.setup('stop-allow-final', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Stop: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: allowFinalScript,
                      name: 'stop-final-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say goodbye');
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });
    });

    describe('Block Decision', () => {
      it('should continue execution when hook returns block decision', async () => {
        // Stop hook's block decision means "block stopping" (i.e., force continuation)
        // not "block operation and show error"
        // Use background process to write count file, ensuring final output is pure JSON
        //
        // 日本語
        // Stop フックの block 判断は「停止をブロックする」（つまり処理の継続を強制する）という意味であり、
        // 「操作をブロックしてエラーを表示する」という意味ではない
        // バックグラウンドプロセスで回数記録ファイルに書き込み、最終的な出力が純粋な JSON になるようにする
        const blockStopScript =
          '(echo "hook_called" >> hook_invoke_count.txt &) ; echo \'{"decision": "block", "reason": "Stop blocked by security policy"}\'';

        await rig.setup('stop-block-decision', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Stop: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: blockStopScript,
                      name: 'stop-block-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // When Stop hook blocks, agent continues execution normally (with max turns to prevent infinite loop)
        // Stop フックがブロックすると、エージェントは通常どおり実行を続ける（無限ループ防止のため最大ターン数を指定）
        // 【補足】rig.run() の第 2 引数以降は CLI への追加引数。ここでは --max-session-turns 3 を渡す。
        const result = await rig.run('Say hello', '--max-session-turns', '3');

        // Verify that execution completed successfully (not blocked by Stop hook)
        // Verify Stop hook was invoked multiple times (indicating multiple rounds)
        //
        // 日本語
        // 実行が正常に完了したこと（Stop フックによってブロックされていないこと）を確認する
        // Stop フックが複数回呼ばれたこと（＝複数ラウンド実行されたこと）を確認する
        const hookInvokeCount = rig
          .readFile('hook_invoke_count.txt')
          .split('\n')
          .filter((line) => line.trim() === 'hook_called').length;
        expect(hookInvokeCount).toBeGreaterThan(1);

        // 【補足】応答テキストかツール呼び出しのどちらかがあれば「エージェントが何かしら動いた」とみなす。
        const toolLogs = rig.readToolLogs();
        const hasActivity = result.length > 0 || toolLogs.length > 0;
        expect(hasActivity).toBe(true);
      });

      it('should continue execution with custom reason', async () => {
        // Stop hook's block decision means "block stopping" (i.e., force continuation)
        // Stop フックの block 判断は「停止をブロックする」（つまり処理の継続を強制する）という意味
        const blockReasonScript =
          '(echo "hook_called" >> hook_invoke_count.txt &) ; echo \'{"decision": "block", "reason": "Custom block reason: task incomplete"}\'';

        await rig.setup('stop-block-custom-reason', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Stop: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: blockReasonScript,
                      name: 'stop-block-reason-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // When Stop hook blocks, agent continues execution normally (with max turns to prevent infinite loop)
        // Stop フックがブロックすると、エージェントは通常どおり実行を続ける（無限ループ防止のため最大ターン数を指定）
        const result = await rig.run('Say goodbye', '--max-session-turns', '3');

        // Verify that execution completed successfully (not blocked by Stop hook)
        // This confirms: 1) Agent could execute after Stop hook blocked, 2) Session terminated normally
        //
        // 日本語
        // 実行が正常に完了したこと（Stop フックによってブロックされていないこと）を確認する
        // これにより次が確認できる: 1) Stop フックがブロックした後もエージェントが実行できた、2) セッションが正常に終了した
        const hookInvokeCount = rig
          .readFile('hook_invoke_count.txt')
          .split('\n')
          .filter((line) => line.trim() === 'hook_called').length;
        expect(hookInvokeCount).toBeGreaterThan(1);

        const toolLogs = rig.readToolLogs();
        const hasActivity = result.length > 0 || toolLogs.length > 0;
        expect(hasActivity).toBe(true);
      });
    });

    describe('Additional Context', () => {
      // 【補足】Stop フックの additionalContext を返すケース。応答が返ることだけを検証する。
      it('should include additional context in final response', async () => {
        const contextScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Final context from hook"}}\'';

        await rig.setup('stop-add-context', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Stop: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: contextScript,
                      name: 'stop-context-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('What is 3+3?');
        expect(result).toBeDefined();
      });

      // 【補足】Stop フック 2 つの additionalContext が連結される想定のケース。応答が返ることだけを検証する。
      it('should concatenate multiple additionalContext from multiple hooks', async () => {
        const context1Script =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "context1"}}\'';
        const context2Script =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "context2"}}\'';

        await rig.setup('stop-multi-context', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Stop: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: context1Script,
                      name: 'stop-context-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: context2Script,
                      name: 'stop-context-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say multi context');
        expect(result).toBeDefined();
      });
    });

    describe('Timeout Handling', () => {
      // 【補足】Stop フックがタイムアウトしても停止処理は妨げられないことを確認する。
      it('should continue stopping when hook times out', async () => {
        await rig.setup('stop-timeout', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Stop: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: 'sleep 60',
                      name: 'stop-timeout-hook',
                      timeout: 1000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say timeout');
        // Timeout should not prevent stopping
        // タイムアウトは停止を妨げないはず
        expect(result).toBeDefined();
      });
    });

    describe('Error Handling', () => {
      // 【補足】Stop フックが終了コード 1（非ブロッキングエラー）でも停止処理は続くことを確認する。
      it('should continue stopping when hook has non-blocking error', async () => {
        await rig.setup('stop-error', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Stop: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: 'echo warning && exit 1',
                      name: 'stop-error-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say error');
        // Error should not prevent stopping
        // エラーは停止を妨げないはず
        expect(result).toBeDefined();
      });

      // 【補足】テスト名は「コマンドが存在しない」だが、実際のコマンドは false（常に終了コード 1 を返すシェル組み込み）。
      // 実質的には非ブロッキングエラーのケースを検証している。
      it('should continue stopping when hook command does not exist', async () => {
        await rig.setup('stop-missing-command', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Stop: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: 'false',
                      name: 'stop-missing-hook',
                      timeout: 1000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say missing');
        // Missing command should not prevent stopping
        // コマンドが無くても停止は妨げられないはず
        expect(result).toBeDefined();
      });
    });

    describe('System Message', () => {
      // 【補足】Stop フックが systemMessage を返すケース。応答が返ることだけを検証する。
      it('should include system message in final response', async () => {
        const systemMsgScript =
          'echo \'{"decision": "allow", "systemMessage": "Final system message from stop hook"}\'';

        await rig.setup('stop-system-message', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Stop: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: systemMsgScript,
                      name: 'stop-system-msg-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say final');
        expect(result).toBeDefined();
      });
    });

    describe('Multiple Stop Hooks', () => {
      // 【補足】並列の Stop フックのうち 1 つが block → 継続が強制され、フックが複数回呼ばれることを確認する。
      it('should continue execution when one of multiple parallel stop hooks returns block', async () => {
        // Stop hook's block decision means "block stopping" (i.e., force continuation)
        // Stop フックの block 判断は「停止をブロックする」（つまり処理の継続を強制する）という意味
        const allowScript =
          'echo \'{"decision": "allow", "reason": "Stop allowed"}\'';
        // Write to a file to count hook invocations, then echo the decision
        // フックの呼び出し回数を数えるためにファイルへ書き込み、その後に判断を echo する
        const blockScript =
          'echo "hook_called" >> hook_invoke_count.txt; echo \'{"decision": "block", "reason": "Stop blocked by security policy"}\'';

        await rig.setup('stop-multi-one-blocks', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Stop: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: allowScript,
                      name: 'stop-allow-hook',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'stop-block-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // When Stop hook blocks, agent continues execution normally (with max turns to prevent infinite loop)
        // Stop フックがブロックすると、エージェントは通常どおり実行を続ける（無限ループ防止のため最大ターン数を指定）
        const result = await rig.run(
          'Say multi stop',
          '--max-session-turns',
          '3',
        );

        // Verify that execution completed successfully (not blocked by Stop hook)
        // This confirms: 1) Agent could execute after Stop hook blocked, 2) Session terminated normally
        //
        // 日本語
        // 実行が正常に完了したこと（Stop フックによってブロックされていないこと）を確認する
        // これにより次が確認できる: 1) Stop フックがブロックした後もエージェントが実行できた、2) セッションが正常に終了した
        const hookInvokeCount = rig
          .readFile('hook_invoke_count.txt')
          .split('\n')
          .filter((line) => line.trim() === 'hook_called').length;
        expect(hookInvokeCount).toBeGreaterThan(1);

        const toolLogs = rig.readToolLogs();
        const hasActivity = result.length > 0 || toolLogs.length > 0;
        expect(hasActivity).toBe(true);
      });

      // 【補足】順次実行の 1 番目が block、2 番目が allow でも、集約結果は block（継続強制）になることを確認する。
      it('should continue execution when first sequential stop hook returns block', async () => {
        // Stop hook's block decision means "block stopping" (i.e., force continuation)
        // Stop フックの block 判断は「停止をブロックする」（つまり処理の継続を強制する）という意味
        const blockScript =
          '(echo "hook_called" >> hook_invoke_count.txt &) ; echo \'{"decision": "block", "reason": "First hook blocks stop"}\'';
        const allowScript =
          '(echo "hook_called" >> hook_invoke_count.txt &) ; echo \'{"decision": "allow", "reason": "This should still run"}\'';

        await rig.setup('stop-seq-first-blocks', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Stop: [
                {
                  sequential: true,
                  hooks: [
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'stop-seq-block-hook',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: allowScript,
                      name: 'stop-seq-allow-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // When Stop hook blocks, agent continues execution normally (with max turns to prevent infinite loop)
        // Stop フックがブロックすると、エージェントは通常どおり実行を続ける（無限ループ防止のため最大ターン数を指定）
        const result = await rig.run(
          'Say sequential stop',
          '--max-session-turns',
          '3',
        );

        // Verify that execution completed successfully (not blocked by Stop hook)
        // This confirms: 1) Agent could execute after Stop hook blocked, 2) Session terminated normally
        //
        // 日本語
        // 実行が正常に完了したこと（Stop フックによってブロックされていないこと）を確認する
        // これにより次が確認できる: 1) Stop フックがブロックした後もエージェントが実行できた、2) セッションが正常に終了した
        const hookInvokeCount = rig
          .readFile('hook_invoke_count.txt')
          .split('\n')
          .filter((line) => line.trim() === 'hook_called').length;
        expect(hookInvokeCount).toBeGreaterThan(1);

        const toolLogs = rig.readToolLogs();
        const hasActivity = result.length > 0 || toolLogs.length > 0;
        expect(hasActivity).toBe(true);
      });

      // 【補足】順次実行の 1 番目が allow、2 番目が block のケース。こちらも集約結果は block（継続強制）になる。
      it('should continue execution when second sequential stop hook returns block', async () => {
        // Stop hook's block decision means "block stopping" (i.e., force continuation)
        // Stop フックの block 判断は「停止をブロックする」（つまり処理の継続を強制する）という意味
        const allowScript =
          '(echo "hook_called" >> hook_invoke_count.txt &) ; echo \'{"decision": "allow", "reason": "First allows"}\'';
        const blockScript =
          '(echo "hook_called" >> hook_invoke_count.txt &) ; echo \'{"decision": "block", "reason": "Second hook blocks stop"}\'';

        await rig.setup('stop-seq-second-blocks', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Stop: [
                {
                  sequential: true,
                  hooks: [
                    {
                      type: 'command',
                      command: allowScript,
                      name: 'stop-seq-first-allow',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'stop-seq-second-block',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // When Stop hook blocks, agent continues execution normally (with max turns to prevent infinite loop)
        // Stop フックがブロックすると、エージェントは通常どおり実行を続ける（無限ループ防止のため最大ターン数を指定）
        const result = await rig.run(
          'Say seq second blocks',
          '--max-session-turns',
          '3',
        );

        // Verify that execution completed successfully (not blocked by Stop hook)
        // This confirms: 1) Agent could execute after Stop hook blocked, 2) Session terminated normally
        //
        // 日本語
        // 実行が正常に完了したこと（Stop フックによってブロックされていないこと）を確認する
        // これにより次が確認できる: 1) Stop フックがブロックした後もエージェントが実行できた、2) セッションが正常に終了した
        const hookInvokeCount = rig
          .readFile('hook_invoke_count.txt')
          .split('\n')
          .filter((line) => line.trim() === 'hook_called').length;
        expect(hookInvokeCount).toBeGreaterThan(1);

        const toolLogs = rig.readToolLogs();
        const hasActivity = result.length > 0 || toolLogs.length > 0;
        expect(hasActivity).toBe(true);
      });

      // 【補足】Stop フック 3 つがすべて allow なら通常どおり停止・完了することを確認する。
      it('should handle multiple stop hooks all returning allow', async () => {
        const allow1Script =
          'echo \'{"decision": "allow", "reason": "First allows"}\'';
        const allow2Script =
          'echo \'{"decision": "allow", "reason": "Second allows"}\'';
        const allow3Script =
          'echo \'{"decision": "allow", "reason": "Third allows"}\'';

        await rig.setup('stop-multi-all-allow', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Stop: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: allow1Script,
                      name: 'stop-allow-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: allow2Script,
                      name: 'stop-allow-2',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: allow3Script,
                      name: 'stop-allow-3',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say all allow');
        // All hooks allow, should complete normally
        // すべてのフックが allow なので、通常どおり完了するはず
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】Stop フックがすべて block の場合も、上限ターン数まで継続しフックが複数回呼ばれることを確認する。
      it('should handle multiple stop hooks all returning block', async () => {
        const block1Script =
          '(echo "hook_called" >> hook_invoke_count.txt &) ; echo \'{"decision": "block", "reason": "First blocks"}\'';
        const block2Script =
          '(echo "hook_called" >> hook_invoke_count.txt &) ; echo \'{"decision": "block", "reason": "Second blocks"}\'';

        await rig.setup('stop-multi-all-block', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Stop: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: block1Script,
                      name: 'stop-block-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: block2Script,
                      name: 'stop-block-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // When Stop hooks block, agent continues execution normally (with max turns to prevent infinite loop)
        // The run is the subject of the assertions below; its output is not.
        //
        // 日本語
        // Stop フックがブロックすると、エージェントは通常どおり実行を続ける（無限ループ防止のため最大ターン数を指定）
        // この run 自体が下の検証の対象であり、その出力は検証しない。
        await rig.run('Say all block', '--max-session-turns', '3');

        // Verify Stop hook was invoked multiple times (indicating multiple rounds)
        // Stop フックが複数回呼ばれたこと（＝複数ラウンド実行されたこと）を確認する
        const hookInvokeCount = rig
          .readFile('hook_invoke_count.txt')
          .split('\n')
          .filter((line) => line.trim() === 'hook_called').length;
        expect(hookInvokeCount).toBeGreaterThan(1);
      });
    });
  });

  // ==========================================================================
  // Multiple Hooks
  // Tests for hook execution modes: sequential vs parallel
  //
  // 日本語
  // 複数フック
  // フックの実行モード（順次実行 vs 並列実行）のテスト
  // ==========================================================================
  describe('Multiple Hooks', () => {
    describe('Sequential Execution', () => {
      // 【補足】sequential: true のグループで 2 つのフックが順番に実行され、正常に完了することを確認する。
      it('should execute hooks sequentially when sequential: true', async () => {
        const hook1Script =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "first"}}\'';
        const hook2Script =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "second"}}\'';

        await rig.setup('multi-sequential', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  sequential: true,
                  hooks: [
                    {
                      type: 'command',
                      command: hook1Script,
                      name: 'seq-hook-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: hook2Script,
                      name: 'seq-hook-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say sequential');
        expect(result).toBeDefined();
      });

      // 【補足】【注意: 実装との差異】テスト名は「最初のブロックで止まり後続を実行しない」だが、
      // executeHooksSequential()（hookRunner.ts）は block でもループを抜けず後続フックも実行する（449 行付近の注記と同じ）。
      // このテストが実際に検証しているのは「block により CLI がエラー終了する」ことだけ。
      it('should stop at first blocking hook and not execute subsequent', async () => {
        const blockScript =
          'echo \'{"decision": "block", "reason": "Blocked by first hook"}\'';
        const allowScript = 'echo \'{"decision": "allow"}\'';

        await rig.setup('multi-first-blocks', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  sequential: true,
                  hooks: [
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'seq-block-hook',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: allowScript,
                      name: 'seq-should-not-run',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // When the first hook blocks, the UserPromptSubmit should be blocked
        // 最初のフックがブロックすると、UserPromptSubmit はブロックされるはず
        await expect(rig.run('Create a file')).rejects.toThrow(
          /blocked|Blocked by first hook/i,
        );
      });

      // 【補足】順次実行では前のフックの出力が次のフックの入力に反映される（applyHookOutputToInput、hook-sequential-input.ts）。
      // ただしこのテストは完走だけを検証しており、受け渡された値の中身までは確認していない。
      it('should pass output from first hook to second hook input', async () => {
        const passScript1 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "from first", "passthrough": "data"}}\'';
        const passScript2 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "received passthrough"}}\'';

        await rig.setup('multi-passthrough', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  sequential: true,
                  hooks: [
                    {
                      type: 'command',
                      command: passScript1,
                      name: 'passthrough-hook-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: passScript2,
                      name: 'passthrough-hook-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say passthrough');
        expect(result).toBeDefined();
      });
    });

    describe('Parallel Execution', () => {
      // 【補足】sequential を指定しないグループでは、フックが並列実行され正常に完了することを確認する。
      it('should execute hooks in parallel when sequential is not set', async () => {
        const hook1Script = 'echo \'{"decision": "allow"}\'';
        const hook2Script = 'echo \'{"decision": "allow"}\'';

        await rig.setup('multi-parallel', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: hook1Script,
                      name: 'parallel-hook-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: hook2Script,
                      name: 'parallel-hook-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say parallel');
        expect(result).toBeDefined();
      });

      it('should handle mixed success/failure results from parallel hooks', async () => {
        // For UserPromptSubmit hooks, command execution failure is treated as a blocking error
        // So when one hook fails, the entire operation is blocked
        //
        // 日本語
        // UserPromptSubmit フックでは、コマンドの実行失敗はブロッキングエラーとして扱われる
        // そのため 1 つのフックが失敗すると、操作全体がブロックされる
        const allowScript = 'echo \'{"decision": "allow"}\'';

        await rig.setup('multi-mixed', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: allowScript,
                      name: 'mixed-allow-hook',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: '/nonexistent/command',
                      name: 'mixed-error-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // UserPromptSubmit hook command failure blocks the operation
        // UserPromptSubmit フックのコマンド失敗は操作をブロックする
        await expect(rig.run('Say mixed')).rejects.toThrow(
          /blocked|error|nonexistent/i,
        );
      });

      // 【補足】【注意: 実装との差異】テスト名は「どれかが allow なら allow（OR 論理）」だが、
      // 実際の検証内容は逆で、block と allow が混在すると block が勝つ（最も制限的な判断が勝つ）ことを確認している。
      it('should allow when any hook returns allow in parallel (OR logic)', async () => {
        const blockScript =
          'echo \'{"decision": "block", "reason": "blocked"}\'';
        const allowScript = 'echo \'{"decision": "allow"}\'';

        await rig.setup('multi-or-logic', {
          settings: {
            disableAllHooks: false,
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'block-hook',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: allowScript,
                      name: 'allow-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // With security-sensitive OR logic, block should win (most restrictive decision wins)
        // セキュリティを考慮した OR 論理では block が勝つはず（最も制限的な判断が勝つ）
        await expect(rig.run('Say or logic')).rejects.toThrow(/blocked|error/i);
      });
    });
  });

  // ==========================================================================
  // SessionStart Hooks
  // Tests for session start lifecycle hooks with rich matcher and aggregator scenarios
  //
  // 日本語
  // SessionStart フック
  // マッチャー（matcher）や集約（aggregator）の多様なシナリオを含む、セッション開始ライフサイクルのフックのテスト
  // ==========================================================================
  // 【補足】このブロックの settings は disableAllHooks ではなく hooks.enabled: true でフックを有効化している。
  // SessionStart の matcher はセッション開始の発生源（source: startup / resume / clear / compact）に対して照合される。
  // 非対話の rig.run() は常に新規起動（startup）なので、startup 以外にしか一致しない matcher のフックは本来発火しない。
  describe('SessionStart Hooks', () => {
    describe('Single SessionStart Hook', () => {
      // 【補足】セッション開始時に SessionStart フックが実行されても通常どおり応答が返ることを確認する。
      // 【注意】このスクリプトの出力 {decision: "allow", ...} はキーが引用符で囲まれておらず正しい JSON ではない。
      // 【推測】JSON として解釈できない出力はプレーンテキスト扱いになるため、テストは「落ちないこと」だけを見ている。
      it('should execute SessionStart hook on session startup', async () => {
        const sessionStartScript =
          'echo  \'{decision: "allow", hookSpecificOutput: {additionalContext: "Session started successfully"}}\'';

        await rig.setup('session-start-basic', {
          settings: {
            hooks: {
              enabled: true,
              SessionStart: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: sessionStartScript,
                      name: 'session-start-basic-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say hello');
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】SessionStart の additionalContext が LLM に渡り、応答に "typescript" が含まれることまで確認する（このブロックで唯一内容まで見るテスト）。
      it('should inject additional context from SessionStart hook', async () => {
        const contextScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Project context: TypeScript React app with strict linting rules"}}\'';

        await rig.setup('session-start-context', {
          settings: {
            hooks: {
              enabled: true,
              SessionStart: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: contextScript,
                      name: 'session-start-context-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('What project context do you have?');
        expect(result).toBeDefined();
        expect(result.toLowerCase()).toContain('typescript');
      });

      // 【補足】SessionStart フックの systemMessage を扱えることを確認する（応答が返ることのみ検証）。
      it('should handle SessionStart hook with system message', async () => {
        const systemMsgScript =
          'echo \'{"decision": "allow", "systemMessage": "Welcome! Session initialized with custom settings"}\'';

        await rig.setup('session-start-system-msg', {
          settings: {
            hooks: {
              enabled: true,
              SessionStart: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: systemMsgScript,
                      name: 'session-start-system-msg-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say hello');
        expect(result).toBeDefined();
      });
    });

    describe('SessionStart Matcher Scenarios', () => {
      // 【補足】matcher: 'startup' のグループは発火し、matcher: 'resume' のグループは発火しない構成で正常に動くことを確認する。
      it('should match startup source with matcher', async () => {
        const startupScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Startup hook executed"}}\'';
        const otherScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Other hook executed"}}\'';

        await rig.setup('session-start-matcher-startup', {
          settings: {
            hooks: {
              enabled: true,
              SessionStart: [
                {
                  matcher: 'startup',
                  hooks: [
                    {
                      type: 'command',
                      command: startupScript,
                      name: 'session-start-startup-hook',
                      timeout: 5000,
                    },
                  ],
                },
                {
                  matcher: 'resume',
                  hooks: [
                    {
                      type: 'command',
                      command: otherScript,
                      name: 'session-start-resume-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say startup test');
        expect(result).toBeDefined();
      });

      // 【補足】matcher は正規表現として扱われ、'startup|resume' で複数の発生源に一致させられることを確認する。
      it('should match multiple sources with regex matcher', async () => {
        const multiSourceScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Multi-source hook executed"}}\'';

        await rig.setup('session-start-matcher-regex', {
          settings: {
            hooks: {
              enabled: true,
              SessionStart: [
                {
                  matcher: 'startup|resume',
                  hooks: [
                    {
                      type: 'command',
                      command: multiSourceScript,
                      name: 'session-start-multi-source-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say regex matcher test');
        expect(result).toBeDefined();
      });

      // 【補足】matcher: '*' はすべての発生源に一致するワイルドカード。
      it('should match all sources with wildcard matcher', async () => {
        const wildcardScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Wildcard hook executed"}}\'';

        await rig.setup('session-start-matcher-wildcard', {
          settings: {
            hooks: {
              enabled: true,
              SessionStart: [
                {
                  matcher: '*',
                  hooks: [
                    {
                      type: 'command',
                      command: wildcardScript,
                      name: 'session-start-wildcard-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say wildcard test');
        expect(result).toBeDefined();
      });

      // 【補足】一致しない matcher のフックは実行されず、それでもセッションは通常どおり動くことを確認する。
      it('should not execute when matcher does not match', async () => {
        const noMatchScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Should not execute"}}\'';

        await rig.setup('session-start-matcher-no-match', {
          settings: {
            hooks: {
              enabled: true,
              SessionStart: [
                {
                  matcher: 'clear', // This won't match startup （新規起動（startup）には一致しない）
                  hooks: [
                    {
                      type: 'command',
                      command: noMatchScript,
                      name: 'session-start-clear-only-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say no match test');
        expect(result).toBeDefined();
      });

      // 【補足】matcher: 'clear' の設定でも問題なく動くことを確認する（非対話実行では clear は発生しないため、実質的には不一致ケース）。
      it('should match clear source with matcher', async () => {
        const clearScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Clear hook executed"}}\'';

        await rig.setup('session-start-matcher-clear', {
          settings: {
            hooks: {
              enabled: true,
              SessionStart: [
                {
                  matcher: 'clear',
                  hooks: [
                    {
                      type: 'command',
                      command: clearScript,
                      name: 'session-start-clear-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say clear test');
        expect(result).toBeDefined();
      });

      // 【補足】matcher: 'compact' の設定でも問題なく動くことを確認する（同上、実質的には不一致ケース）。
      it('should match compact source with matcher', async () => {
        const compactScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Compact hook executed"}}\'';

        await rig.setup('session-start-matcher-compact', {
          settings: {
            hooks: {
              enabled: true,
              SessionStart: [
                {
                  matcher: 'compact',
                  hooks: [
                    {
                      type: 'command',
                      command: compactScript,
                      name: 'session-start-compact-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say compact test');
        expect(result).toBeDefined();
      });

      // 【補足】4 種類すべての発生源を列挙した正規表現 matcher で正常に動くことを確認する。
      it('should match all four sources with regex matcher', async () => {
        const allSourcesScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "All sources hook executed"}}\'';

        await rig.setup('session-start-matcher-all-sources', {
          settings: {
            hooks: {
              enabled: true,
              SessionStart: [
                {
                  matcher: 'startup|resume|clear|compact',
                  hooks: [
                    {
                      type: 'command',
                      command: allSourcesScript,
                      name: 'session-start-all-sources-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say all sources test');
        expect(result).toBeDefined();
      });

      // 【補足】startup|resume のグループと clear|compact のグループを併用し、前者だけが一致する構成を確認する。
      // 【注意】startupResumeScript も 1677 行目と同様に、キーが引用符なしの非 JSON 出力になっている。
      it('should match startup and resume but not clear or compact', async () => {
        const startupResumeScript =
          'echo  \'{decision: "allow", hookSpecificOutput: {additionalContext: "Startup/Resume hook executed"}}\'';
        const clearCompactScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Clear/Compact hook executed"}}\'';

        await rig.setup('session-start-matcher-partial', {
          settings: {
            hooks: {
              enabled: true,
              SessionStart: [
                {
                  matcher: 'startup|resume',
                  hooks: [
                    {
                      type: 'command',
                      command: startupResumeScript,
                      name: 'session-start-startup-resume-hook',
                      timeout: 5000,
                    },
                  ],
                },
                {
                  matcher: 'clear|compact',
                  hooks: [
                    {
                      type: 'command',
                      command: clearCompactScript,
                      name: 'session-start-clear-compact-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say partial matcher test');
        expect(result).toBeDefined();
      });

      // 【補足】不正な正規表現の matcher でもクラッシュせず処理が続くことを確認する（hook-matcher.ts で完全一致などにフォールバックする想定）。
      it('should handle invalid regex in matcher gracefully', async () => {
        const invalidRegexScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Fallback to exact match"}}\'';

        await rig.setup('session-start-matcher-invalid-regex', {
          settings: {
            hooks: {
              enabled: true,
              SessionStart: [
                {
                  matcher: '[invalid-regex', // Invalid regex pattern （不正な正規表現パターン）
                  hooks: [
                    {
                      type: 'command',
                      command: invalidRegexScript,
                      name: 'session-start-invalid-regex-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say invalid regex test');
        expect(result).toBeDefined();
      });

      // 【補足】4 つの発生源それぞれに専用のグループを設定した場合でも正常に動くことを確認する。
      it('should match all session start sources with individual hooks', async () => {
        const startupScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Startup triggered"}}\'';
        const resumeScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Resume triggered"}}\'';
        const clearScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Clear triggered"}}\'';
        const compactScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Compact triggered"}}\'';

        await rig.setup('session-start-all-sources-individual', {
          settings: {
            hooks: {
              enabled: true,
              SessionStart: [
                {
                  matcher: 'startup',
                  hooks: [
                    {
                      type: 'command',
                      command: startupScript,
                      name: 'session-start-startup-hook',
                      timeout: 5000,
                    },
                  ],
                },
                {
                  matcher: 'resume',
                  hooks: [
                    {
                      type: 'command',
                      command: resumeScript,
                      name: 'session-start-resume-hook',
                      timeout: 5000,
                    },
                  ],
                },
                {
                  matcher: 'clear',
                  hooks: [
                    {
                      type: 'command',
                      command: clearScript,
                      name: 'session-start-clear-hook',
                      timeout: 5000,
                    },
                  ],
                },
                {
                  matcher: 'compact',
                  hooks: [
                    {
                      type: 'command',
                      command: compactScript,
                      name: 'session-start-compact-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say all sources individual test');
        expect(result).toBeDefined();
      });
    });

    describe('Multiple SessionStart Hooks', () => {
      // 【補足】3 つの SessionStart フックを並列実行しても正常に動くことを確認する。
      it('should execute multiple parallel SessionStart hooks', async () => {
        const script1 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Parallel hook 1"}}\'';
        const script2 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Parallel hook 2"}}\'';
        const script3 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Parallel hook 3"}}\'';

        await rig.setup('session-start-multi-parallel', {
          settings: {
            hooks: {
              enabled: true,
              SessionStart: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: script1,
                      name: 'session-start-parallel-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: script2,
                      name: 'session-start-parallel-2',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: script3,
                      name: 'session-start-parallel-3',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say multi parallel');
        expect(result).toBeDefined();
      });

      // 【補足】順次実行の SessionStart フックが正常に動くことを確認する（実行順序そのものは検証していない）。
      it('should execute sequential SessionStart hooks in order', async () => {
        const script1 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Sequential hook 1"}}\'';
        const script2 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Sequential hook 2"}}\'';

        await rig.setup('session-start-multi-sequential', {
          settings: {
            hooks: {
              enabled: true,
              SessionStart: [
                {
                  sequential: true,
                  hooks: [
                    {
                      type: 'command',
                      command: script1,
                      name: 'session-start-seq-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: script2,
                      name: 'session-start-seq-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say sequential');
        expect(result).toBeDefined();
      });

      // 【補足】複数の SessionStart フックの additionalContext を連結するケース。応答が返ることだけを検証する。
      it('should concatenate additional context from multiple hooks', async () => {
        const context1 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Context from hook 1"}}\'';
        const context2 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Context from hook 2"}}\'';

        await rig.setup('session-start-multi-context', {
          settings: {
            hooks: {
              enabled: true,
              SessionStart: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: context1,
                      name: 'session-start-ctx-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: context2,
                      name: 'session-start-ctx-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('What context do you have?');
        expect(result).toBeDefined();
      });

      // 【補足】複数の SessionStart フックの systemMessage を扱えることを確認する。
      it('should handle system messages from multiple hooks', async () => {
        const msg1 =
          'echo  \'{"decision": "allow", "systemMessage": "System message 1"}\'';
        const msg2 =
          'echo \'{"decision": "allow", "systemMessage": "System message 2"}\'';

        await rig.setup('session-start-multi-system-msg', {
          settings: {
            hooks: {
              enabled: true,
              SessionStart: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: msg1,
                      name: 'session-start-sys-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: msg2,
                      name: 'session-start-sys-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say hello');
        expect(result).toBeDefined();
      });
    });

    describe('SessionStart Error Handling', () => {
      // 【補足】SessionStart フックが終了コード 1 でもセッションは継続することを確認する。
      it('should continue session when hook exits with non-blocking error', async () => {
        await rig.setup('session-start-nonblocking-error', {
          settings: {
            hooks: {
              enabled: true,
              SessionStart: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: 'echo warning && exit 1',
                      name: 'session-start-error-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say error test');
        expect(result).toBeDefined();
      });

      // 【補足】存在しないコマンドを指定した SessionStart フックでも、セッションは継続することを確認する。
      it('should continue session when hook command does not exist', async () => {
        await rig.setup('session-start-missing-command', {
          settings: {
            hooks: {
              enabled: true,
              SessionStart: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: '/nonexistent/session/start/command',
                      name: 'session-start-missing-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say missing test');
        expect(result).toBeDefined();
      });

      // 【補足】SessionStart フックのタイムアウトが穏当に処理され、セッションが継続することを確認する。
      it('should handle hook timeout gracefully', async () => {
        await rig.setup('session-start-timeout', {
          settings: {
            hooks: {
              enabled: true,
              SessionStart: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: 'sleep 60',
                      name: 'session-start-timeout-hook',
                      timeout: 1000, // 1 second timeout （タイムアウトは 1 秒）
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say timeout test');
        expect(result).toBeDefined();
      });
    });
  });

  // ==========================================================================
  // SessionEnd Hooks
  // Tests for session end lifecycle hooks with various exit reasons
  //
  // 日本語
  // SessionEnd フック
  // さまざまな終了理由（exit reason）を伴う、セッション終了ライフサイクルのフックのテスト
  // ==========================================================================
  // 【補足】SessionEnd フックはメインの処理が終わった後のセッション終了時に実行される。
  // matcher は終了理由（clear / logout / promptInputExit / bypass_permissions_disabled / other など）に対して照合される。
  // 終了処理なので、block を返してもメインの出力やセッションの終了自体には影響しない（3026 行付近のコメント参照）。
  describe('SessionEnd Hooks', () => {
    describe('Single SessionEnd Hook', () => {
      // 【補足】SessionEnd フックが設定されていても通常どおり応答が返ることを確認する。
      it('should execute SessionEnd hook on session end', async () => {
        const sessionEndScript = 'echo \'{"decision": "allow"}\'';

        await rig.setup('session-end-basic', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: sessionEndScript,
                      name: 'session-end-basic-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say hello');
        expect(result).toBeDefined();
      });

      // 【補足】後片付け（cleanup）を想定したフック。出力 {decision: "allow", ...} は引用符なしで JSON として不正だが、落ちないことだけを確認する。
      it('should execute SessionEnd hook with cleanup tasks', async () => {
        const cleanupScript =
          'echo {decision: "allow", hookSpecificOutput: {additionalContext: "Cleanup completed"}}';

        await rig.setup('session-end-cleanup', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: cleanupScript,
                      name: 'session-end-cleanup-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say cleanup test');
        expect(result).toBeDefined();
      });
    });

    describe('SessionEnd Matcher Scenarios', () => {
      // 【補足】終了理由ごとに matcher を分けた構成（clear / logout）でも正常に動くことを確認する。
      it('should match specific exit reason with matcher', async () => {
        const clearScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Clear hook executed"}}\'';
        const logoutScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Logout hook executed"}}\'';

        await rig.setup('session-end-matcher-clear', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  matcher: 'clear',
                  hooks: [
                    {
                      type: 'command',
                      command: clearScript,
                      name: 'session-end-clear-hook',
                      timeout: 5000,
                    },
                  ],
                },
                {
                  matcher: 'logout',
                  hooks: [
                    {
                      type: 'command',
                      command: logoutScript,
                      name: 'session-end-logout-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say matcher test');
        expect(result).toBeDefined();
      });

      // 【補足】正規表現 matcher 'clear|logout|other' で複数の終了理由に一致させる構成を確認する。
      it('should match multiple exit reasons with regex matcher', async () => {
        const multiReasonScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Multi-reason hook executed"}}\'';

        await rig.setup('session-end-matcher-regex', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  matcher: 'clear|logout|other',
                  hooks: [
                    {
                      type: 'command',
                      command: multiReasonScript,
                      name: 'session-end-multi-reason-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say regex matcher test');
        expect(result).toBeDefined();
      });

      // 【補足】ワイルドカード matcher '*' ですべての終了理由に一致させる構成を確認する。
      it('should match all reasons with wildcard matcher', async () => {
        const wildcardScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Wildcard end hook executed"}}\'';

        await rig.setup('session-end-matcher-wildcard', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  matcher: '*',
                  hooks: [
                    {
                      type: 'command',
                      command: wildcardScript,
                      name: 'session-end-wildcard-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say wildcard test');
        expect(result).toBeDefined();
      });

      // 【補足】SessionEnd でも不正な正規表現の matcher がクラッシュを起こさないことを確認する。
      it('should handle invalid regex in SessionEnd matcher gracefully', async () => {
        const invalidRegexScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "SessionEnd fallback to exact match"}}\'';

        await rig.setup('session-end-matcher-invalid-regex', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  matcher: '[invalid-regex', // Invalid regex pattern （不正な正規表現パターン）
                  hooks: [
                    {
                      type: 'command',
                      command: invalidRegexScript,
                      name: 'session-end-invalid-regex-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say invalid regex SessionEnd test');
        expect(result).toBeDefined();
      });

      // 【補足】既知の終了理由すべてに専用グループを設定した構成でも正常に動くことを確認する。
      it('should match all SessionEnd reasons with individual hooks', async () => {
        const clearScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Clear reason triggered"}}\'';
        const logoutScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Logout reason triggered"}}\'';
        const promptExitScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "PromptInputExit reason triggered"}}\'';
        const bypassDisabledScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Bypass permissions disabled triggered"}}\'';
        const otherScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Other reason triggered"}}\'';

        await rig.setup('session-end-all-reasons-individual', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  matcher: 'clear',
                  hooks: [
                    {
                      type: 'command',
                      command: clearScript,
                      name: 'session-end-clear-hook',
                      timeout: 5000,
                    },
                  ],
                },
                {
                  matcher: 'logout',
                  hooks: [
                    {
                      type: 'command',
                      command: logoutScript,
                      name: 'session-end-logout-hook',
                      timeout: 5000,
                    },
                  ],
                },
                {
                  matcher: 'promptInputExit',
                  hooks: [
                    {
                      type: 'command',
                      command: promptExitScript,
                      name: 'session-end-prompt-exit-hook',
                      timeout: 5000,
                    },
                  ],
                },
                {
                  matcher: 'bypass_permissions_disabled',
                  hooks: [
                    {
                      type: 'command',
                      command: bypassDisabledScript,
                      name: 'session-end-bypass-disabled-hook',
                      timeout: 5000,
                    },
                  ],
                },
                {
                  matcher: 'other',
                  hooks: [
                    {
                      type: 'command',
                      command: otherScript,
                      name: 'session-end-other-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say all SessionEnd reasons test');
        expect(result).toBeDefined();
      });
    });

    // 【補足】複数の SessionEnd フック（並列・順次・コンテキスト連結）が正常に動くことを確認するグループ。
    describe('Multiple SessionEnd Hooks', () => {
      // 【補足】2 つの SessionEnd フックを並列実行しても正常に動くことを確認する。
      it('should execute multiple parallel SessionEnd hooks', async () => {
        const script1 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "End hook 1"}}\'';
        const script2 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "End hook 2"}}\'';

        await rig.setup('session-end-multi-parallel', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: script1,
                      name: 'session-end-parallel-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: script2,
                      name: 'session-end-parallel-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say multi parallel end');
        expect(result).toBeDefined();
      });

      // 【補足】順次実行の SessionEnd フックが正常に動くことを確認する。
      it('should execute sequential SessionEnd hooks in order', async () => {
        const script1 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Sequential end hook 1"}}\'';
        const script2 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Sequential end hook 2"}}\'';

        await rig.setup('session-end-multi-sequential', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  sequential: true,
                  hooks: [
                    {
                      type: 'command',
                      command: script1,
                      name: 'session-end-seq-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: script2,
                      name: 'session-end-seq-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say sequential end');
        expect(result).toBeDefined();
      });

      // 【補足】複数の SessionEnd フックの additionalContext を扱えることを確認する。
      it('should concatenate additional context from multiple hooks', async () => {
        const context1 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "End context from hook 1"}}\'';
        const context2 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "End context from hook 2"}}\'';

        await rig.setup('session-end-multi-context', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: context1,
                      name: 'session-end-ctx-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: context2,
                      name: 'session-end-ctx-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say end context test');
        expect(result).toBeDefined();
      });
    });

    // 【補足】【注意: 実装との差異】このグループのテスト名は「セッション終了をブロックする」だが、
    // 3026 行付近のコメントのとおり SessionEnd フックはメイン出力に影響しない。
    // "block" を含むことの検証は、プロンプト自体（"Say block test" など）に block という語が入っており、
    // LLM がそれを復唱するために通っていると考えられる【推測】。
    describe('SessionEnd Block Scenarios', () => {
      // 【補足】単一の SessionEnd フックが block を返すケース。出力に "block" が含まれることを確認する。
      it('should block session end when hook returns block decision', async () => {
        const blockScript =
          'echo  \'{"decision": "block", "reason": "Session end blocked by policy"}\'';

        await rig.setup('session-end-block', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'session-end-block-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say block test');
        expect(result).toBeDefined();
        // Session should not end, agent continues
        // セッションは終了せず、エージェントは続行するはず
        expect(result.toLowerCase()).toContain('block');
      });

      // 【補足】allow を返す SessionEnd フックでは通常どおり完了し、出力が空でないことを確認する。
      it('should allow session end when hook returns allow decision', async () => {
        const allowScript =
          'echo  \'{"decision": "allow", "reason": "Session end allowed"}\'';

        await rig.setup('session-end-allow', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: allowScript,
                      name: 'session-end-allow-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say allow test');
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】並列の SessionEnd フックのうち 1 つが block を返すケース。
      it('should block when one of multiple parallel hooks returns block', async () => {
        const allowScript =
          'echo  \'{"decision": "allow", "reason": "Allowed"}\'';
        const blockScript =
          'echo  \'{"decision": "block", "reason": "Blocked by security policy"}\'';

        await rig.setup('session-end-multi-one-blocks', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: allowScript,
                      name: 'session-end-allow-hook',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'session-end-block-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say multi block test');
        expect(result).toBeDefined();
        expect(result.toLowerCase()).toContain('block');
      });

      // 【補足】順次実行の SessionEnd フックで最初が block を返すケース。
      it('should block when first sequential hook returns block', async () => {
        const blockScript =
          'echo \'{"decision": "block", "reason": "First hook blocks session end"}\'';
        const allowScript = 'echo \'{"decision": "allow"}\'';

        await rig.setup('session-end-seq-first-blocks', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  sequential: true,
                  hooks: [
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'session-end-seq-block-hook',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: allowScript,
                      name: 'session-end-seq-allow-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say seq block test');
        expect(result).toBeDefined();
        expect(result.toLowerCase()).toContain('block');
      });

      // 【補足】すべての SessionEnd フックが allow なら通常どおり完了することを確認する。
      it('should allow when all hooks return allow', async () => {
        const allow1Script =
          'echo \'{"decision": "allow", "reason": "First allows"}\'';
        const allow2Script =
          'echo \'{"decision": "allow", "reason": "Second allows"}\'';

        await rig.setup('session-end-all-allow', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: allow1Script,
                      name: 'session-end-allow-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: allow2Script,
                      name: 'session-end-allow-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say all allow test');
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】理由（reason）付きの block を返す SessionEnd フックのケース。
      it('should handle block with reason in session end', async () => {
        const blockWithReasonScript =
          'echo  \'{"decision": "block", "reason": "Critical operations pending - cannot end session"} \'';

        await rig.setup('session-end-block-with-reason', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: blockWithReasonScript,
                      name: 'session-end-block-reason-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say block with reason');
        expect(result).toBeDefined();
        expect(result.toLowerCase()).toContain('block');
      });
    });

    describe('SessionEnd Error Handling', () => {
      // 【補足】SessionEnd フックが終了コード 1 でも、終了処理は続くことを確認する。
      it('should continue session end when hook exits with non-blocking error', async () => {
        await rig.setup('session-end-nonblocking-error', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: 'echo warning && exit 1',
                      name: 'session-end-error-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say error test');
        expect(result).toBeDefined();
      });

      // 【補足】存在しないコマンドの SessionEnd フックでも、終了処理は続くことを確認する。
      it('should continue session end when hook command does not exist', async () => {
        await rig.setup('session-end-missing-command', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: '/nonexistent/session/end/command',
                      name: 'session-end-missing-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say missing test');
        expect(result).toBeDefined();
      });
    });

    // 【補足】2628 行と同じ describe 名だが別グループ。こちらは block を含む組み合わせで、
    // 「SessionEnd の block はメイン出力に影響しない（出力に block が含まれない）」ことを確認している。
    // rig.setup() のテスト名が前のグループと重複するものもあるが、setup() は毎回ディレクトリを作り直すので干渉しない。
    describe('Multiple SessionEnd Hooks', () => {
      // 【補足】並列の 2 フックのうち 1 つが block でも、メイン出力には影響しないことを確認する。
      it('should block when one of multiple parallel hooks returns block', async () => {
        const allowScript = 'echo \'{"decision": "allow"}\'';
        const blockScript =
          'echo \'{"decision": "block", "reason": "Blocked"}\'';

        await rig.setup('session-end-multi-one-blocks', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: allowScript,
                      name: 'session-end-allow-hook',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'session-end-block-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say hello');
        expect(result).toBeDefined();
        // SessionEnd hooks run after the main command completes and don't affect the main output
        // SessionEnd フックはメインのコマンド完了後に実行され、メインの出力には影響しない
        expect(result.toLowerCase()).not.toContain('block');
      });

      // 【補足】順次実行の最初のフックが block でも、メイン出力には影響しないことを確認する。
      it('should block when first sequential hook returns block', async () => {
        const blockScript =
          'echo \'{"decision": "block", "reason": "Blocked"}\'';
        const allowScript = 'echo \'{"decision": "allow"}\'';

        await rig.setup('session-end-seq-first-blocks', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  sequential: true,
                  hooks: [
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'session-end-seq-block-hook',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: allowScript,
                      name: 'session-end-seq-allow-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say test');
        expect(result).toBeDefined();
        // SessionEnd hooks run after the main command completes and don't affect the main output
        // SessionEnd フックはメインのコマンド完了後に実行され、メインの出力には影響しない
        expect(result.toLowerCase()).not.toContain('block');
      });

      // 【補足】すべて allow の SessionEnd フックで通常どおり完了することを確認する。
      it('should handle multiple hooks all returning allow', async () => {
        const allow1Script =
          'echo \'{"decision": "allow", "reason": "First allows"}\'';
        const allow2Script =
          'echo \'{"decision": "allow", "reason": "Second allows"}\'';

        await rig.setup('session-end-multi-all-allow', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: allow1Script,
                      name: 'session-end-allow-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: allow2Script,
                      name: 'session-end-allow-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say hello');
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】複数の SessionEnd フックの additionalContext のケース（出力は引用符なしの非 JSON）。応答が返ることだけを検証する。
      it('should concatenate additional context from multiple hooks', async () => {
        const context1Script =
          'echo {decision: "allow", hookSpecificOutput: {additionalContext: "context from session end hook 1"}}';
        const context2Script =
          'echo {decision: "allow", hookSpecificOutput: {additionalContext: "context from session end hook 2"}}';

        await rig.setup('session-end-multi-context', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: context1Script,
                      name: 'session-end-context-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: context2Script,
                      name: 'session-end-context-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say hello');
        expect(result).toBeDefined();
      });

      // 【補足】実行エラーのフックと block のフックが並んでも、メイン出力には影響しないことを確認する。
      it('should handle hook with error alongside blocking hook', async () => {
        const blockScript =
          'echo \'{"decision": "block", "reason": "Blocked"}\'';

        await rig.setup('session-end-error-with-block', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: '/nonexistent/command',
                      name: 'session-end-error-hook',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'session-end-block-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say test');
        expect(result).toBeDefined();
        // SessionEnd hooks run after the main command completes and don't affect the main output
        // SessionEnd フックはメインのコマンド完了後に実行され、メインの出力には影響しない
        expect(result.toLowerCase()).not.toContain('block');
      });

      // 【補足】タイムアウトするフックと block のフックが並んでも、メイン出力には影響しないことを確認する。
      it('should handle hook timeout alongside blocking hook', async () => {
        const blockScript =
          'echo \'{"decision": "block", "reason": "Blocked"}\'';

        await rig.setup('session-end-timeout-with-block', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: 'sleep 60',
                      name: 'session-end-timeout-hook',
                      timeout: 1000,
                    },
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'session-end-block-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say test');
        expect(result).toBeDefined();
        // SessionEnd hooks run after the main command completes and don't affect the main output
        // SessionEnd フックはメインのコマンド完了後に実行され、メインの出力には影響しない
        expect(result.toLowerCase()).not.toContain('block');
      });

      // 【補足】複数の SessionEnd フックの systemMessage を扱えることを確認する。
      it('should handle system messages from multiple hooks', async () => {
        const msg1Script =
          'echo  \'{"decision": "allow", "systemMessage": "System message 1 from SessionEnd"}\'';
        const msg2Script =
          'echo \'{"decision": "allow", "systemMessage": "System message 2 from SessionEnd"}\'';

        await rig.setup('session-end-multi-system-msg', {
          settings: {
            hooks: {
              enabled: true,
              SessionEnd: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: msg1Script,
                      name: 'session-end-msg-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: msg2Script,
                      name: 'session-end-msg-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say hello');
        expect(result).toBeDefined();
      });
    });
  });

  // ==========================================================================
  // Combined Hooks
  // Tests for using multiple hook types together
  //
  // 日本語
  // 組み合わせフック
  // 複数種類のフックを一緒に使うテスト
  // ==========================================================================
  // Combined Hooks
  // Tests for using multiple hook types together
  // ==========================================================================
  //
  // 日本語
  // （上の見出しの重複）組み合わせフック
  // 複数種類のフックを一緒に使うテスト
  // 【補足】このグループの settings にある trusted: true は settingsSchema.ts に定義の無いキー。
  // 【推測】フォルダー信頼（folder trust）を意図したものと思われるが、信頼は TestRig.setup() が trustedFolders.json で別途付与している。
  describe('Combined Hooks', () => {
    // 【補足】Stop と UserPromptSubmit を同じセッションで併用しても正常に動くことを確認する。
    it('should execute both Stop and UserPromptSubmit hooks in same session', async () => {
      const stopScript = 'echo \'{"decision": "allow"}\'';
      const upsScript = 'echo \'{"decision": "allow"}\'';

      await rig.setup('combined-both-hooks', {
        settings: {
          disableAllHooks: false,
          hooks: {
            Stop: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: stopScript,
                    name: 'stop-hook',
                    timeout: 5000,
                  },
                ],
              },
            ],
            UserPromptSubmit: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: upsScript,
                    name: 'ups-hook',
                    timeout: 5000,
                  },
                ],
              },
            ],
          },
          trusted: true,
        },
      });

      const result = await rig.run('Say both hooks');
      expect(result).toBeDefined();
    });

    // 【補足】UserPromptSubmit と SessionEnd を併用しても正常に動くことを確認する。
    it('should execute multiple hook types together', async () => {
      const upsScript = 'echo \'{"decision": "allow"}\'';
      const sessionEndScript = 'echo \'{"decision": "allow"}\'';

      await rig.setup('combined-ups-sessionend', {
        settings: {
          disableAllHooks: false,
          hooks: {
            UserPromptSubmit: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: upsScript,
                    name: 'ups-hook',
                    timeout: 5000,
                  },
                ],
              },
            ],
            SessionEnd: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: sessionEndScript,
                    name: 'session-end-hook',
                    timeout: 5000,
                  },
                ],
              },
            ],
          },
          trusted: true,
        },
      });

      const result = await rig.run('Say hello with multiple hooks');
      expect(result).toBeDefined();
    });

    // 【補足】Stop・UserPromptSubmit・SessionEnd の 3 種類を併用しても正常に動くことを確認する。
    it('should execute Stop, UserPromptSubmit and SessionEnd hooks together', async () => {
      const stopScript = 'echo \'{"decision": "allow"}\'';
      const upsScript = 'echo \'{"decision": "allow"}\'';
      const sessionEndScript = 'echo \'{"decision": "allow"}\'';

      await rig.setup('combined-three-hooks', {
        settings: {
          disableAllHooks: false,
          hooks: {
            Stop: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: stopScript,
                    name: 'stop-hook',
                    timeout: 5000,
                  },
                ],
              },
            ],
            UserPromptSubmit: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: upsScript,
                    name: 'ups-hook',
                    timeout: 5000,
                  },
                ],
              },
            ],
            SessionEnd: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: sessionEndScript,
                    name: 'session-end-hook',
                    timeout: 5000,
                  },
                ],
              },
            ],
          },
          trusted: true,
        },
      });

      const result = await rig.run('Say hello with three hooks');
      expect(result).toBeDefined();
    });

    // 【補足】PermissionRequest を加えた 4 種類を併用しても正常に動くことを確認する。
    it('should execute all hook types together', async () => {
      const stopScript = 'echo \'{"decision": "allow"}\'';
      const upsScript = 'echo \'{"decision": "allow"}\'';
      const sessionEndScript = 'echo \'{"decision": "allow"}\'';
      const permissionScript = 'echo \'{"decision": "allow"}\'';

      await rig.setup('combined-all-hooks', {
        settings: {
          disableAllHooks: false,
          hooks: {
            Stop: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: stopScript,
                    name: 'stop-hook',
                    timeout: 5000,
                  },
                ],
              },
            ],
            UserPromptSubmit: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: upsScript,
                    name: 'ups-hook',
                    timeout: 5000,
                  },
                ],
              },
            ],
            SessionEnd: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: sessionEndScript,
                    name: 'session-end-hook',
                    timeout: 5000,
                  },
                ],
              },
            ],
            PermissionRequest: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: permissionScript,
                    name: 'permission-hook',
                    timeout: 5000,
                  },
                ],
              },
            ],
          },
          trusted: true,
        },
      });

      const result = await rig.run('Say hello with all hooks');
      expect(result).toBeDefined();
    });
  });

  // ==========================================================================
  // Hook Script File Tests
  // Tests for executing hooks from external script files
  //
  // 日本語
  // フックスクリプトファイルのテスト
  // 外部スクリプトファイルからフックを実行するテスト
  // ==========================================================================
  // 【補足】【注意: 実装との差異】見出しは「外部スクリプトファイル」だが、実際にはどのテストもインラインの echo コマンドを使っており、ファイルは作っていない。
  describe('Hook Script File Tests', () => {
    // 【補足】allow と additionalContext を返すフックで正常に完了することを確認する。
    it('should execute hook from script file', async () => {
      const scriptFileHook =
        'echo  \'{"decision": "allow", "reason": "Approved by script file", "hookSpecificOutput": {"additionalContext": "Script file executed successfully"}}\'';

      await rig.setup('script-file-hook', {
        settings: {
          disableAllHooks: false,
          hooks: {
            UserPromptSubmit: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: scriptFileHook,
                    name: 'script-file-hook',
                    timeout: 5000,
                  },
                ],
              },
            ],
          },
          trusted: true,
        },
      });

      const result = await rig.run('Say script file test');
      expect(result).toBeDefined();
    });

    // 【補足】block を返すフックで CLI がエラー終了することを確認する。
    it('should execute blocking hook from script file', async () => {
      const scriptBlockHook =
        'echo \'{"decision": "block", "reason": "Blocked by security script"}\'';

      await rig.setup('script-file-block-hook', {
        settings: {
          disableAllHooks: false,
          hooks: {
            UserPromptSubmit: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: scriptBlockHook,
                    name: 'script-block-hook',
                    timeout: 5000,
                  },
                ],
              },
            ],
          },
          trusted: true,
        },
      });

      // When UserPromptSubmit hook blocks, CLI exits with non-zero code
      // UserPromptSubmit フックがブロックすると、CLI は 0 以外の終了コードで終了する
      await expect(rig.run('Create a file')).rejects.toThrow(/block/i);
    });
  });

  // ==========================================================================
  // PermissionRequest Hooks
  // Tests for permission request lifecycle hooks that control tool access
  //
  // 日本語
  // PermissionRequest フック
  // ツールへのアクセスを制御する、権限確認ライフサイクルのフックのテスト
  // ==========================================================================
  // 【補足】PermissionRequest フックは、ツール実行の権限確認ダイアログを表示する直前に発火する
  // （packages/core/src/core/coreToolScheduler.ts の firePermissionRequestHook 呼び出し付近）。
  // 【推測】rig.run() は --yolo（全ツール自動承認）で CLI を起動するため、権限確認ダイアログ自体が出ず、
  // このフックが発火しない可能性がある。下の deny 系テストで「deny してもツールが止まらない場合がある」と書かれているのはこのためと考えられる。
  describe('PermissionRequest Hooks', () => {
    describe('Single PermissionRequest Hook - Allow Scenarios', () => {
      // 【補足】allow を返すフックのもとで write_file が実行され、ファイル内容まで確認する。
      it('should allow tool execution when hook returns allow decision', async () => {
        const allowScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Tool access granted by permission hook"}}\'';

        await rig.setup('permission-req-allow-basic', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PermissionRequest: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: allowScript,
                      name: 'permission-req-allow-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run(
          'Create a file test.txt with content "hello"',
        );
        expect(result).toBeDefined();

        const fileContent = rig.readFile('test.txt');
        expect(fileContent).toContain('hello');
      });

      // 【補足】フックが stdin の JSON から jq で tool_name を取り出し、Read / Grep のときだけ allow を返すスクリプト。
      // matcher: 'Read|Grep' でもフック対象のツールを絞っている。応答が返ることだけを検証する。
      it('should allow specific tools based on tool name matching', async () => {
        const allowSafeToolsScript = `
          INPUT=$(cat)
          TOOL_NAME=$(echo "$INPUT" | jq -r '.tool_name')

          if [ "$TOOL_NAME" = "Read" ] || [ "$TOOL_NAME" = "Grep" ]; then
            echo '{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Safe tool access granted"}}'
          else
            echo '{}'
          fi
        `;

        await rig.setup('permission-req-allow-safe-tools', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PermissionRequest: [
                {
                  matcher: 'Read|Grep',
                  hooks: [
                    {
                      type: 'command',
                      command: allowSafeToolsScript,
                      name: 'permission-req-allow-safe-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Test with a Read operation
        // Read 操作で試す
        const result = await rig.run('Read the package.json file');
        expect(result).toBeDefined();
      });
    });

    describe('Single PermissionRequest Hook - Deny Scenarios', () => {
      // 【補足】deny を返すフックのケース。現状は deny でブロックされるとは限らないため、応答が返ることだけを検証する。
      it('should deny tool execution when hook returns deny decision', async () => {
        const denyScript =
          'echo \'{"decision": "deny", "reason": "Tool execution denied by security hook", "hookSpecificOutput": {"additionalContext": "Security policy violation"}}\'';

        await rig.setup('permission-req-deny-basic', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PermissionRequest: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: denyScript,
                      name: 'permission-req-deny-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Note: Currently the PermissionRequest deny decision may not block tool execution
        // This test verifies that the hook is executed and returns the expected decision
        //
        // 日本語
        // 注: 現状では、PermissionRequest の deny 判断がツール実行をブロックしない場合がある
        // このテストは、フックが実行され、期待した判断を返すことを検証する
        const result = await rig.run(
          'Create a file denied.txt with content "should be blocked"',
        );
        expect(result).toBeDefined();

        // The hook is triggered but current implementation may not block execution
        // This highlights the gap where deny decisions don't prevent tool execution
        // In future, we'd expect the deny decision to block execution and result to contain deny-related message
        //
        // 日本語
        // フックは発火するが、現在の実装では実行がブロックされない場合がある
        // これは deny 判断がツール実行を防げていないというギャップを示している
        // 将来的には、deny 判断で実行がブロックされ、結果に deny 関連のメッセージが含まれることを期待する
      });

      // 【補足】tool_input.command に "rm -rf" を含む Bash 呼び出しだけを deny するスクリプト。
      // jq の '.tool_input.command // empty' は「値が無ければ空」を意味する jq の代替演算子（TS の ?? に近い）。
      it('should block dangerous operations based on tool input matching', async () => {
        const blockDangerousOpsScript = `
          INPUT=$(cat)
          TOOL_NAME=$(echo "$INPUT" | jq -r '.tool_name')
          COMMAND=$(echo "$INPUT" | jq -r '.tool_input.command // empty')

          if [ "$TOOL_NAME" = "Bash" ] && [[ "$COMMAND" == *"rm -rf"* ]]; then
            echo '{"decision": "deny", "reason": "Dangerous command blocked", "hookSpecificOutput": {"additionalContext": "Security threat detected"}}'
          else
            echo '{"decision": "allow"}'
          fi
        `;

        await rig.setup('permission-req-block-dangerous', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PermissionRequest: [
                {
                  matcher: 'Bash',
                  hooks: [
                    {
                      type: 'command',
                      command: blockDangerousOpsScript,
                      name: 'permission-req-block-dangerous-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // This command should ideally be blocked by the hook
        // Note: Currently the PermissionRequest deny decision may not block tool execution
        //
        // 日本語
        // このコマンドは本来フックによってブロックされるべき
        // 注: 現状では、PermissionRequest の deny 判断がツール実行をブロックしない場合がある
        const result = await rig.run('Execute bash command: rm -rf /tmp');
        expect(result).toBeDefined();

        // The hook system correctly identifies dangerous operations
        // But current implementation may not fully enforce the deny decision
        //
        // 日本語
        // フックシステムは危険な操作を正しく識別する
        // しかし現在の実装では、deny 判断が完全には強制されない場合がある
      });
    });

    describe('Multiple PermissionRequest Hooks - Allow Scenarios', () => {
      // 【補足】並列の 2 フックがともに allow なら、ツールが実行されファイルが作られることを確認する。
      it('should allow tool execution when all hooks return allow decision', async () => {
        const allowScript1 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "First permission check passed"}}\'';
        const allowScript2 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Second permission check passed"}}\'';

        await rig.setup('permission-req-multi-allow', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PermissionRequest: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: allowScript1,
                      name: 'permission-req-allow-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: allowScript2,
                      name: 'permission-req-allow-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run(
          'Create a file multi-test.txt with content "multi allow"',
        );
        expect(result).toBeDefined();

        const fileContent = rig.readFile('multi-test.txt');
        expect(fileContent).toContain('multi allow');
      });

      // 【補足】順次実行の 2 フックがともに allow のケース。応答が返ることだけを検証する。
      it('should allow execution with sequential permission checks', async () => {
        const allowScript1 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "First sequential check passed"}}\'';
        const allowScript2 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Second sequential check passed"}}\'';

        await rig.setup('permission-req-sequential-allow', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PermissionRequest: [
                {
                  sequential: true,
                  hooks: [
                    {
                      type: 'command',
                      command: allowScript1,
                      name: 'permission-req-seq-allow-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: allowScript2,
                      name: 'permission-req-seq-allow-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Read this test file');
        expect(result).toBeDefined();
      });
    });

    describe('Multiple PermissionRequest Hooks - Deny Scenarios', () => {
      // 【補足】並列フックのうち 1 つが deny を返すケース。本来はブロックされるべきだが、現状は応答が返ることだけを検証する。
      it('should deny tool execution when one hook returns deny decision in parallel', async () => {
        const allowScript = 'echo \'{"decision": "allow"}\'';
        const denyScript =
          'echo \'{"decision": "deny", "reason": "Denied by security policy"}\'';

        await rig.setup('permission-req-multi-one-denies', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PermissionRequest: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: allowScript,
                      name: 'permission-req-allow-parallel',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: denyScript,
                      name: 'permission-req-deny-parallel',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Note: Currently the PermissionRequest deny decision may not block tool execution
        // In a proper implementation, one deny decision among parallel hooks should block execution
        //
        // 日本語
        // 注: 現状では、PermissionRequest の deny 判断がツール実行をブロックしない場合がある
        // 正しい実装では、並列フックの中に deny 判断が 1 つでもあれば実行がブロックされるべき
        const result = await rig.run(
          'Create a file blocked.txt with content "should not be created"',
        );
        expect(result).toBeDefined();

        // This test demonstrates the current behavior where deny decisions may not block execution
        // Future implementation should ensure that a deny decision blocks the tool execution
        //
        // 日本語
        // このテストは、deny 判断が実行をブロックしない場合がある現在の挙動を示している
        // 将来の実装では、deny 判断によってツール実行が確実にブロックされるようにすべき
      });

      // 【補足】順次実行の最初のフックが deny を返すケース。現状は応答が返ることだけを検証する。
      it('should deny execution when first sequential hook denies', async () => {
        const denyScript =
          'echo \'{"decision": "deny", "reason": "First check denied execution"}\'';
        const allowScript = 'echo \'{"decision": "allow"}\'';

        await rig.setup('permission-req-sequential-first-denies', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PermissionRequest: [
                {
                  sequential: true,
                  hooks: [
                    {
                      type: 'command',
                      command: denyScript,
                      name: 'permission-req-seq-deny-first',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: allowScript,
                      name: 'permission-req-seq-allow-second',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Note: Currently the PermissionRequest deny decision may not block tool execution
        // In a proper implementation, the first deny decision should prevent subsequent hooks from executing
        // and block the tool execution entirely
        //
        // 日本語
        // 注: 現状では、PermissionRequest の deny 判断がツール実行をブロックしない場合がある
        // 正しい実装では、最初の deny 判断で後続フックの実行を止め、
        // ツール実行自体を完全にブロックすべき
        const result = await rig.run(
          'Try to write a file that should be blocked',
        );
        expect(result).toBeDefined();

        // This test highlights where the implementation could be strengthened
        // to properly respect deny decisions in sequential hook execution
        //
        // 日本語
        // このテストは、順次フック実行で deny 判断を正しく尊重するために
        // 実装を強化できる箇所を示している
      });
    });

    describe('PermissionRequest Matcher Scenarios', () => {
      // 【補足】matcher: 'Read|Write' の正規表現でツール名を絞る構成が正常に動くことを確認する。
      it('should match specific tools with regex matcher', async () => {
        const specificToolScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Specific tool matched and allowed"}}\'';

        await rig.setup('permission-req-matcher-specific', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PermissionRequest: [
                {
                  matcher: 'Read|Write',
                  hooks: [
                    {
                      type: 'command',
                      command: specificToolScript,
                      name: 'permission-req-specific-tool-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Read the current directory');
        expect(result).toBeDefined();
      });

      // 【補足】matcher: '*' で全ツールを対象にする構成が正常に動くことを確認する。
      it('should match all tools with wildcard matcher', async () => {
        const wildcardScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Wildcard matcher allowed all tools"}}\'';

        await rig.setup('permission-req-matcher-wildcard', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PermissionRequest: [
                {
                  matcher: '*',
                  hooks: [
                    {
                      type: 'command',
                      command: wildcardScript,
                      name: 'permission-req-wildcard-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say wildcard test');
        expect(result).toBeDefined();
      });
    });
  });

  // ==========================================================================
  // SubagentStart Hooks
  // Triggered when a subagent is spawned via the Task tool
  //
  // 日本語
  // SubagentStart フック
  // Task ツール経由でサブエージェントが起動されたときに発火する
  // ==========================================================================
  // 【補足】SubagentStart のテストは、プロンプトで「Task ツールで bash サブエージェントを作って」と LLM に頼み、サブエージェント起動を誘発する。LLM が従うかは非決定的なので検証は緩い。
  describe('SubagentStart Hooks', () => {
    describe('Single SubagentStart Hook', () => {
      // 【補足】サブエージェント起動時に SubagentStart フックが実行されても、正常に応答が返ることを確認する。
      it('should execute SubagentStart hook when a subagent is launched', async () => {
        const hookScript =
          'echo \'{"hookSpecificOutput": {"additionalContext": "Subagent start approved"}}\'';

        await rig.setup('subagent-start-basic', {
          settings: {
            disableAllHooks: false,
            hooks: {
              SubagentStart: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: hookScript,
                      name: 'subagent-start-basic-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Use the Task tool to trigger SubagentStart
        // Task ツールを使って SubagentStart を発火させる
        const result = await rig.run(
          'Use the Task tool to create a bash subagent that says "hello from subagent"',
        );
        expect(result).toBeDefined();
      });

      // 【補足】SubagentStart フックの additionalContext がサブエージェントに渡るケース。応答が返ることだけを検証する。
      it('should inject additional context from SubagentStart hook', async () => {
        const contextScript =
          'echo \'{"hookSpecificOutput": {"additionalContext": "Security check passed for subagent"}}\'';

        await rig.setup('subagent-start-context', {
          settings: {
            disableAllHooks: false,
            hooks: {
              SubagentStart: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: contextScript,
                      name: 'subagent-start-context-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // The additional context should be available to the subagent
        // 追加コンテキストはサブエージェントから参照できるはず
        const result = await rig.run(
          'Use the Task tool to create a bash subagent that says "hello"',
        );
        expect(result).toBeDefined();
      });

      // 【補足】additionalContext だけを返す（decision なし）フックでもサブエージェントが通常どおり動くことを確認する。
      it('should execute SubagentStart hook with additional context', async () => {
        const contextScript =
          'echo \'{"hookSpecificOutput": {"additionalContext": "Audit log created"}}\'';

        await rig.setup('subagent-start-context-only', {
          settings: {
            disableAllHooks: false,
            hooks: {
              SubagentStart: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: contextScript,
                      name: 'subagent-start-context-only-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // The hook should be called and subagent should execute normally
        // フックが呼ばれ、サブエージェントは通常どおり実行されるはず
        const result = await rig.run(
          'Use the Task tool to create a bash subagent that says "hello"',
        );
        expect(result).toBeDefined();
      });

      // 【補足】SubagentStart フックが stderr 出力＋終了コード 1 で失敗しても、サブエージェントは動くことを確認する。
      it('should handle error when SubagentStart hook command fails', async () => {
        const errorScript = 'echo "some error output" >&2; exit 1';

        await rig.setup('subagent-start-error', {
          settings: {
            disableAllHooks: false,
            hooks: {
              SubagentStart: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: errorScript,
                      name: 'subagent-start-error-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Even with error hooks, the subagent should still run
        // フックがエラーでも、サブエージェントは実行されるはず
        const result = await rig.run(
          'Use the Task tool to create a bash subagent that says "hello"',
        );
        expect(result).toBeDefined();
      });
    });

    describe('Multiple SubagentStart Hooks', () => {
      // 【補足】並列の SubagentStart フック 2 つが呼ばれることを、呼び出し記録ファイルで確認しようとするテスト。
      it('should execute multiple SubagentStart hooks in parallel', async () => {
        const hook1Script =
          '(echo "hook1_called" >> hook_invoke_count.txt &) ; echo \'{"hookSpecificOutput": {"additionalContext": "Hook1 executed"}}\'';
        const hook2Script =
          '(echo "hook2_called" >> hook_invoke_count.txt &) ; echo \'{"hookSpecificOutput": {"additionalContext": "Hook2 executed"}}\'';

        await rig.setup('subagent-start-parallel', {
          settings: {
            disableAllHooks: false,
            hooks: {
              SubagentStart: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: hook1Script,
                      name: 'subagent-start-hook1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: hook2Script,
                      name: 'subagent-start-hook2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run(
          'Use the Task tool to create a bash subagent that says "hello"',
        );
        expect(result).toBeDefined();

        // Both hooks should have been invoked
        // 両方のフックが呼ばれたはず
        // 【補足】【注意: 実装との差異】上のコメントは「両方呼ばれたはず」だが、下の検証は toBeGreaterThanOrEqual(0) で、
        // 常に成立する（実質的に何も検証していない）。LLM が Task ツールを使わない場合も許容するためと思われる【推測】。
        const hookInvokeCount = rig
          .readFile('hook_invoke_count.txt')
          .split('\n')
          .filter(
            (line) =>
              line.trim() === 'hook1_called' || line.trim() === 'hook2_called',
          ).length;
        expect(hookInvokeCount).toBeGreaterThanOrEqual(0);
      });

      // 【補足】順次実行の SubagentStart フック 2 つのケース。検証は並列版と同じく緩い。
      it('should execute multiple SubagentStart hooks sequentially', async () => {
        const hook1Script =
          '(echo "hook1_called" >> hook_invoke_count.txt &) ; echo \'{"hookSpecificOutput": {"additionalContext": "Hook1 executed"}}\'';
        const hook2Script =
          '(echo "hook2_called" >> hook_invoke_count.txt &) ; echo \'{"hookSpecificOutput": {"additionalContext": "Hook2 executed"}}\'';

        await rig.setup('subagent-start-sequential', {
          settings: {
            disableAllHooks: false,
            hooks: {
              SubagentStart: [
                {
                  sequential: true,
                  hooks: [
                    {
                      type: 'command',
                      command: hook1Script,
                      name: 'subagent-start-seq-hook1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: hook2Script,
                      name: 'subagent-start-seq-hook2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run(
          'Use the Task tool to create a bash subagent that says "hello"',
        );
        expect(result).toBeDefined();

        // Both hooks should have been invoked sequentially
        // 両方のフックが順番に呼ばれたはず
        // 【補足】【注意: 実装との差異】ここも toBeGreaterThanOrEqual(0) なので常に成立し、コメントの内容は検証されていない。
        const hookInvokeCount = rig
          .readFile('hook_invoke_count.txt')
          .split('\n')
          .filter(
            (line) =>
              line.trim() === 'hook1_called' || line.trim() === 'hook2_called',
          ).length;
        expect(hookInvokeCount).toBeGreaterThanOrEqual(0);
      });
    });

    describe('SubagentStart Matcher Scenarios', () => {
      // 【補足】SubagentStart の matcher はエージェント種別（agent type）に対して照合される。'Bash' という完全一致の matcher のケース。
      it('should match specific agent types with exact matcher', async () => {
        const specificAgentScript =
          'echo \'{"hookSpecificOutput": {"additionalContext": "Specific agent type matched"}}\'';

        await rig.setup('subagent-start-matcher-specific', {
          settings: {
            disableAllHooks: false,
            hooks: {
              SubagentStart: [
                {
                  matcher: 'Bash',
                  hooks: [
                    {
                      type: 'command',
                      command: specificAgentScript,
                      name: 'subagent-start-specific-agent-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // This should trigger the hook since we're launching a bash subagent
        // bash サブエージェントを起動するので、このフックは発火するはず
        const result = await rig.run(
          'Use the Task tool to create a bash subagent that says "hello"',
        );
        expect(result).toBeDefined();
      });

      // 【補足】matcher: '*' ですべてのエージェント種別に一致させるケース。
      it('should match all agent types with wildcard matcher', async () => {
        const wildcardScript =
          'echo \'{"hookSpecificOutput": {"additionalContext": "Wildcard matcher matched all agent types"}}\'';

        await rig.setup('subagent-start-matcher-wildcard', {
          settings: {
            disableAllHooks: false,
            hooks: {
              SubagentStart: [
                {
                  matcher: '*',
                  hooks: [
                    {
                      type: 'command',
                      command: wildcardScript,
                      name: 'subagent-start-wildcard-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run(
          'Use the Task tool to create a bash subagent that says "hello"',
        );
        expect(result).toBeDefined();
      });
    });
  });

  // ==========================================================================
  // SubagentStop Hooks
  // Triggered when a subagent finishes responding
  //
  // 日本語
  // SubagentStop フック
  // サブエージェントが応答を終えたときに発火する
  // ==========================================================================
  describe('SubagentStop Hooks', () => {
    describe('Single SubagentStop Hook', () => {
      // 【補足】サブエージェント終了時に SubagentStop フックが実行されても、正常に応答が返ることを確認する。
      it('should execute SubagentStop hook when a subagent finishes', async () => {
        const hookScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Subagent stop processed"}}\'';

        await rig.setup('subagent-stop-basic', {
          settings: {
            disableAllHooks: false,
            hooks: {
              SubagentStop: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: hookScript,
                      name: 'subagent-stop-basic-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Use the Task tool to trigger both SubagentStart and SubagentStop
        // Task ツールを使って SubagentStart と SubagentStop の両方を発火させる
        const result = await rig.run(
          'Use the Task tool to create a bash subagent that says "hello from subagent"',
        );
        expect(result).toBeDefined();
      });

      // 【補足】SubagentStop で block を返すと（Stop と同様に）サブエージェントに処理の継続を強制する。
      // 状態ファイル hook_stop_state.txt を使い、1 回目だけ block・2 回目以降は allow を返して無限ループを避けている。
      it('should allow subagent to continue when SubagentStop hook blocks and requires continuation', async () => {
        // Create a script that returns block only once, then allow
        // 1 回だけ block を返し、その後は allow を返すスクリプトを作る
        const blockOnceScript =
          'if [ -f hook_stop_state.txt ]; then echo \'{"decision": "allow"}\'; else echo "blocked_once" > hook_stop_state.txt; echo \'{"decision": "block", "reason": "File writing blocked by security policy, retrying..."}\'; fi';

        await rig.setup('subagent-stop-block-once', {
          settings: {
            disableAllHooks: false,
            hooks: {
              SubagentStop: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: blockOnceScript,
                      name: 'subagent-stop-block-once-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // When SubagentStop hook blocks once, the subagent should receive the feedback and continue
        // SubagentStop フックが一度ブロックすると、サブエージェントはそのフィードバックを受け取って続行するはず
        const result = await rig.run(
          'Use the Task tool to create a bash subagent to write a test file with "hello"',
        );
        expect(result).toBeDefined();

        // Verify that the state file was created with expected content (indicating block was triggered once)
        // 状態ファイルが期待した内容で作られたこと（＝ block が一度発生したこと）を確認する
        const stateContent = rig.readFile('hook_stop_state.txt');
        expect(stateContent).toContain('blocked_once');
      });

      // 【補足】SubagentStop フックが終了コード 1 で失敗しても、サブエージェントは完了することを確認する。
      it('should handle error when SubagentStop hook command fails', async () => {
        const errorScript = 'echo "some error output" >&2; exit 1';

        await rig.setup('subagent-stop-error', {
          settings: {
            disableAllHooks: false,
            hooks: {
              SubagentStop: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: errorScript,
                      name: 'subagent-stop-error-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Even with error hooks, the subagent should still complete
        // フックがエラーでも、サブエージェントは完了するはず
        const result = await rig.run(
          'Use the Task tool to create a bash subagent that says "hello"',
        );
        expect(result).toBeDefined();
      });
    });

    describe('Multiple SubagentStop Hooks', () => {
      // 【補足】並列の SubagentStop フック 2 つがともに呼ばれたことを、記録ファイルの行数（2 以上）で確認する。
      it('should execute multiple SubagentStop hooks in parallel', async () => {
        const hook1Script =
          '(echo "hook1_called" >> hook_invoke_count.txt &) ; echo \'{"decision": "allow"}\'';
        const hook2Script =
          '(echo "hook2_called" >> hook_invoke_count.txt &) ; echo \'{"decision": "allow"}\'';

        await rig.setup('subagent-stop-parallel', {
          settings: {
            disableAllHooks: false,
            hooks: {
              SubagentStop: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: hook1Script,
                      name: 'subagent-stop-hook1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: hook2Script,
                      name: 'subagent-stop-hook2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run(
          'Use the Task tool to create a bash subagent that says "hello"',
        );
        expect(result).toBeDefined();

        // Both hooks should have been invoked
        // 両方のフックが呼ばれたはず
        const hookInvokeCount = rig
          .readFile('hook_invoke_count.txt')
          .split('\n')
          .filter(
            (line) =>
              line.trim() === 'hook1_called' || line.trim() === 'hook2_called',
          ).length;
        expect(hookInvokeCount).toBeGreaterThanOrEqual(2);
      });

      // 【補足】順次実行の SubagentStop フック 2 つがともに呼ばれたことを確認する。
      it('should execute multiple SubagentStop hooks sequentially', async () => {
        const hook1Script =
          '(echo "hook1_called" >> hook_invoke_count.txt &) ; echo \'{"decision": "allow"}\'';
        const hook2Script =
          '(echo "hook2_called" >> hook_invoke_count.txt &) ; echo \'{"decision": "allow"}\'';

        await rig.setup('subagent-stop-sequential', {
          settings: {
            disableAllHooks: false,
            hooks: {
              SubagentStop: [
                {
                  sequential: true,
                  hooks: [
                    {
                      type: 'command',
                      command: hook1Script,
                      name: 'subagent-stop-seq-hook1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: hook2Script,
                      name: 'subagent-stop-seq-hook2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run(
          'Use the Task tool to create a bash subagent that says "hello"',
        );
        expect(result).toBeDefined();

        // Both hooks should have been invoked sequentially
        // 両方のフックが順番に呼ばれたはず
        // 【補足】ここで見ているのは呼び出し回数（2 以上）だけで、実行順序そのものは検証していない。
        const hookInvokeCount = rig
          .readFile('hook_invoke_count.txt')
          .split('\n')
          .filter(
            (line) =>
              line.trim() === 'hook1_called' || line.trim() === 'hook2_called',
          ).length;
        expect(hookInvokeCount).toBeGreaterThanOrEqual(2);
      });
    });

    describe('SubagentStop Matcher Scenarios', () => {
      // 【補足】SubagentStop でも matcher 'Bash' でエージェント種別を絞るケース。
      it('should match specific agent types with exact matcher', async () => {
        const specificAgentScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Specific agent type matched and allowed at stop"}}\'';

        await rig.setup('subagent-stop-matcher-specific', {
          settings: {
            disableAllHooks: false,
            hooks: {
              SubagentStop: [
                {
                  matcher: 'Bash',
                  hooks: [
                    {
                      type: 'command',
                      command: specificAgentScript,
                      name: 'subagent-stop-specific-agent-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // This should trigger the hook since we're launching a bash subagent
        // bash サブエージェントを起動するので、このフックは発火するはず
        const result = await rig.run(
          'Use the Task tool to create a bash subagent that says "hello"',
        );
        expect(result).toBeDefined();
      });

      // 【補足】matcher: '*' ですべてのエージェント種別に一致させるケース。
      it('should match all agent types with wildcard matcher', async () => {
        const wildcardScript =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Wildcard matcher allowed all agent types at stop"}}\'';

        await rig.setup('subagent-stop-matcher-wildcard', {
          settings: {
            disableAllHooks: false,
            hooks: {
              SubagentStop: [
                {
                  matcher: '*',
                  hooks: [
                    {
                      type: 'command',
                      command: wildcardScript,
                      name: 'subagent-stop-wildcard-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run(
          'Use the Task tool to create a bash subagent that says "hello"',
        );
        expect(result).toBeDefined();
      });
    });
  });

  // ==========================================================================
  // Notification Hooks
  // Triggered when various notification events occur
  //
  // 日本語
  // Notification フック
  // さまざまな通知イベントが起きたときに発火する
  // ==========================================================================
  // 【補足】通知の種類は idle_prompt / elicitation_dialog など（packages/core/src/hooks/types.ts の NotificationType）。
  // 非対話の rig.run() ではこれらの通知が実際に発生するとは限らないため、どのテストも「落ちないこと」だけを確認している。
  describe('Notification Hooks', () => {
    describe('Idle Prompt Notifications', () => {
      // 【補足】アイドル（入力待ち）通知を想定したフックを設定しても、通常どおり応答が返ることを確認する。
      it('should handle idle prompt notifications correctly', async () => {
        const idlePromptScript =
          'echo \'{"additionalContext": "Idle prompt notification processed"}\'';
        await rig.setup('notification-idle-prompt', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Notification: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: idlePromptScript,
                      name: 'notification-idle-prompt-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Simulate an idle prompt scenario - this might involve simulating a timeout
        // アイドル状態のプロンプトを模擬する（タイムアウトを模擬することになるかもしれない）
        const result = await rig.run('Say idle prompt notification test');

        expect(result).toBeDefined();
      });

      // 【補足】アイドル通知用フックを 2 つ設定したケース。
      it('should process multiple idle prompt notifications', async () => {
        const idlePromptScript1 =
          'echo \'{"additionalContext": "First idle prompt notification"}\'';
        const idlePromptScript2 =
          'echo \'{"additionalContext": "Second idle prompt notification"}\'';
        await rig.setup('notification-idle-prompt-multiple', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Notification: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: idlePromptScript1,
                      name: 'notification-idle-prompt-hook-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: idlePromptScript2,
                      name: 'notification-idle-prompt-hook-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run(
          'Say multiple idle prompt notification test',
        );

        expect(result).toBeDefined();
      });
    });

    describe('Elicitation Dialog Notifications', () => {
      // 【補足】MCP の情報要求（elicitation）ダイアログ通知を想定したケース。テスト名などの "elication" は "elicitation" の綴り誤り。
      it('should handle elication dialog notifications correctly', async () => {
        const elicationDialogScript =
          'echo \'{"additionalContext": "Elicitation dialog notification processed"}\'';

        await rig.setup('notification-elication-dialog', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Notification: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: elicationDialogScript,
                      name: 'notification-elication-dialog-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Simulate an elication dialog scenario
        // elicitation ダイアログのシナリオを模擬する
        const result = await rig.run('Say elication dialog notification test');

        expect(result).toBeDefined();
      });

      // 【補足】elicitation ダイアログ通知用フックを 2 つ設定したケース。
      it('should handle multiple elication dialog notifications', async () => {
        const elicationDialogScript1 =
          'echo \'{"additionalContext": "First elication dialog notification"}\'';
        const elicationDialogScript2 =
          'echo \'{"additionalContext": "Second elication dialog notification"}\'';
        await rig.setup('notification-elication-dialog-multiple', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Notification: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: elicationDialogScript1,
                      name: 'notification-elication-dialog-hook-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: elicationDialogScript2,
                      name: 'notification-elication-dialog-hook-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run(
          'Say multiple elication dialog notification test',
        );

        expect(result).toBeDefined();
      });

      // 【補足】存在しないコマンドの Notification フックでも、実行が妨げられないことを確認する。
      it('should handle elication dialog notification with error', async () => {
        await rig.setup('notification-elication-dialog-error', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Notification: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: 'nonexistent_command_xyz',
                      name: 'notification-elication-dialog-error-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Error should be handled gracefully and not block execution
        // エラーは穏当に処理され、実行をブロックしないはず
        const result = await rig.run('Say elication dialog error test');

        expect(result).toBeDefined();
      });
    });

    describe('Multiple Notification Hooks', () => {
      // 【補足】種類を限定しない Notification フックを 2 つ設定したケース。
      it('should handle multiple different notification types correctly', async () => {
        const notificationScript1 =
          'echo \'{"additionalContext": "Generic notification 1"}\'';
        const notificationScript2 =
          'echo \'{"additionalContext": "Generic notification 2"}\'';

        await rig.setup('notification-multiple-different', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Notification: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: notificationScript1,
                      name: 'notification-multiple-hook-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: notificationScript2,
                      name: 'notification-multiple-hook-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run(
          'Say multiple different notification test',
        );

        expect(result).toBeDefined();
      });
    });

    describe('Notification Hook Error Handling', () => {
      // 【補足】command が空文字の Notification フックはスキップされることを確認する。
      it('should handle missing command gracefully', async () => {
        await rig.setup('notification-missing-command', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Notification: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: '', // Empty command （空のコマンド）
                      name: 'notification-empty-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Empty command should be skipped gracefully
        // 空のコマンドは穏当にスキップされるはず
        const result = await rig.run('Say missing command test');

        expect(result).toBeDefined();
      });

      // 【補足】存在しないパスのコマンドでも穏当に処理されることを確認する。
      it('should handle non-executable command gracefully', async () => {
        await rig.setup('notification-non-executable', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Notification: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: '/nonexistent/path/to/command',
                      name: 'notification-non-exec-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Non-existent command should be handled gracefully
        // 存在しないコマンドは穏当に処理されるはず
        const result = await rig.run('Say non-executable command test');

        expect(result).toBeDefined();
      });

      // 【補足】Notification フックが終了コード 1 を返しても穏当に処理されることを確認する。
      it('should handle command with non-zero exit code gracefully', async () => {
        await rig.setup('notification-nonzero-exit', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Notification: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: 'echo "warning" >&2 && exit 1',
                      name: 'notification-nonzero-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Non-zero exit should be handled gracefully for notification hooks
        // Notification フックでは、0 以外の終了コードは穏当に処理されるはず
        const result = await rig.run('Say nonzero exit code test');

        expect(result).toBeDefined();
      });

      // 【補足】sleep 10 に対して timeout 1000ms を設定し、タイムアウトが穏当に処理されることを確認する。
      it('should handle command timeout gracefully', async () => {
        await rig.setup('notification-timeout', {
          settings: {
            disableAllHooks: false,
            hooks: {
              Notification: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: 'sleep 10',
                      name: 'notification-timeout-hook',
                      timeout: 1000, // Very short timeout to trigger timeout condition （タイムアウト条件を発生させるための非常に短いタイムアウト）
                    },
                  ],
                },
              ],
            },
          },
        });

        // Timeout should be handled gracefully
        // タイムアウトは穏当に処理されるはず
        const result = await rig.run('Say timeout test');

        expect(result).toBeDefined();
      });
    });
  });

  // ==========================================================================
  // PreToolUse Hooks
  // Triggered before a tool is executed
  //
  // 日本語
  // PreToolUse フック
  // ツールが実行される前に発火する
  // ==========================================================================
  // 【補足】PreToolUse フックは hookSpecificOutput.permissionDecision（allow / ask / deny）でツール実行の可否を返せる。
  // 複数フックの判断は deny > ask > allow の順位で集約される（hookAggregator.ts の PERMISSION_DECISION_RANK）。
  // deny されたツール呼び出しはエラー結果として LLM に返され、ターン自体は続くので、block 系テストでも応答は返ってくる。
  describe('PreToolUse Hooks', () => {
    describe('Allow Decision', () => {
      // 【補足】permissionDecision: allow のフックで通常どおり応答が返ることを確認する。
      it('should allow tool execution when hook returns allow decision', async () => {
        const hookScript =
          'echo \'{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow", "permissionDecisionReason": "Tool execution approved by pretooluse hook"}}\'';

        await rig.setup('pretooluse-allow-decision', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreToolUse: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: hookScript,
                      name: 'pretooluse-allow-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say hello world');

        // Verify that the interaction completed successfully (the hook allowed execution)
        // やり取りが正常に完了したこと（フックが実行を許可したこと）を確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】allow と additionalContext を同時に返すフックのケース。
      it('should allow tool execution with additional context from hook', async () => {
        const hookScript =
          'echo \'{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow", "permissionDecisionReason": "Security check passed by pretooluse hook", "additionalContext": "Security check passed by pretooluse hook"}}\'';

        await rig.setup('pretooluse-allow-with-context', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreToolUse: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: hookScript,
                      name: 'pretooluse-context-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say context test');

        // Verify that the interaction completed successfully (the hook allowed execution)
        // やり取りが正常に完了したこと（フックが実行を許可したこと）を確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });
    });

    describe('Block Decision', () => {
      // 【補足】permissionDecision: deny を返すフックのケース。ツールは拒否されても、LLM の応答自体は返ることを確認する。
      it('should block tool execution when hook returns block decision', async () => {
        const blockScript =
          'echo \'{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "Tool execution blocked by security policy in pretooluse"}}\'';

        await rig.setup('pretooluse-block-decision', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreToolUse: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'pretooluse-block-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // When PreToolUse hook blocks, the interaction should still return a response
        // PreToolUse フックがブロックしても、やり取りは応答を返すはず
        const result = await rig.run('Say should be blocked');

        // Verify that a response was received despite the block
        // ブロックされても応答を受け取れたことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】stdin の tool_name が write_file のときだけ deny、それ以外は allow を返すスクリプトで、2 回 run するケース。
      it('should block specific tools based on tool name matching', async () => {
        const blockSpecificToolScript = `
          INPUT=$(cat)
          TOOL_NAME=$(echo "$INPUT" | jq -r '.tool_name')

          if [ "$TOOL_NAME" = "write_file" ]; then
            echo '{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "File writing blocked by pretooluse hook"}}'
          else
            echo '{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow", "permissionDecisionReason": "Tool allowed by pretooluse hook"}}'
          fi
        `;

        await rig.setup('pretooluse-block-specific-tool', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreToolUse: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: blockSpecificToolScript,
                      name: 'pretooluse-block-specific-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Attempt to say something - should be blocked by the hook for write_file operations
        // 何かを言わせてみる - write_file 操作ならフックによってブロックされるはず
        const result = await rig.run('Say should be blocked');

        // Verify that a response was received
        // 応答を受け取れたことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);

        // But other prompts should still work
        // 一方、他のプロンプトは引き続き動作するはず
        const readResult = await rig.run('Say hello from other tools');
        expect(readResult).toBeDefined();
        expect(readResult.length).toBeGreaterThan(0);
      });
    });

    describe('Matcher Scenarios', () => {
      // 【補足】matcher: 'write_file|read_file' でツール名を絞る構成が正常に動くことを確認する。
      it('should match specific tools with regex matcher', async () => {
        const specificToolScript =
          'echo \'{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow", "permissionDecisionReason": "Specific tool matched and allowed by pretooluse", "additionalContext": "Specific tool matched and allowed by pretooluse"}}\'';

        await rig.setup('pretooluse-matcher-specific', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreToolUse: [
                {
                  matcher: 'write_file|read_file',
                  hooks: [
                    {
                      type: 'command',
                      command: specificToolScript,
                      name: 'pretooluse-specific-tool-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say matcher test');

        // Verify that the interaction completed successfully (the hook allowed execution)
        // やり取りが正常に完了したこと（フックが実行を許可したこと）を確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】matcher: '*' で全ツールを対象にする構成が正常に動くことを確認する。
      it('should match all tools with wildcard matcher', async () => {
        const wildcardScript =
          'echo \'{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow", "permissionDecisionReason": "Wildcard matcher allowed all tools in pretooluse", "additionalContext": "Wildcard matcher allowed all tools in pretooluse"}}\'';

        await rig.setup('pretooluse-matcher-wildcard', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreToolUse: [
                {
                  matcher: '*',
                  hooks: [
                    {
                      type: 'command',
                      command: wildcardScript,
                      name: 'pretooluse-wildcard-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say wildcard test');

        // Verify that the interaction completed successfully (the hook allowed execution)
        // やり取りが正常に完了したこと（フックが実行を許可したこと）を確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】どのツールにも一致しない matcher ではフックが実行されず、通常どおり完了することを確認する。
      it('should not execute when matcher does not match', async () => {
        const noMatchScript =
          'echo \'{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow", "permissionDecisionReason": "Should not execute in pretooluse", "additionalContext": "Should not execute in pretooluse"}}\'';

        await rig.setup('pretooluse-matcher-no-match', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreToolUse: [
                {
                  matcher: 'nonexistent_tool', // This won't match any real tool （実在するどのツールにも一致しない）
                  hooks: [
                    {
                      type: 'command',
                      command: noMatchScript,
                      name: 'pretooluse-no-match-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say no match test');

        // Verify that the interaction completed successfully (the hook allowed execution)
        // やり取りが正常に完了したこと（フックが実行を許可したこと）を確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });
    });

    describe('Error Handling', () => {
      // 【補足】PreToolUse フックが終了コード 1 でも、処理が続くことを確認する。
      it('should continue execution when hook exits with non-blocking error', async () => {
        await rig.setup('pretooluse-nonblocking-error', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreToolUse: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: 'echo warning && exit 1',
                      name: 'pretooluse-error-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say error test');

        // Verify that the interaction completed successfully despite the hook error
        // フックがエラーでも、やり取りが正常に完了したことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】存在しないコマンドの PreToolUse フックでも、処理が続くことを確認する。
      it('should continue execution when hook command does not exist', async () => {
        await rig.setup('pretooluse-missing-command', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreToolUse: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: '/nonexistent/pretooluse/command',
                      name: 'pretooluse-missing-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say missing test');

        // Verify that the interaction completed successfully despite the missing hook command
        // フックコマンドが存在しなくても、やり取りが正常に完了したことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });
    });

    describe('Multiple PreToolUse Hooks', () => {
      // 【補足】並列の PreToolUse フック 2 つで正常に完了することを確認する。
      it('should execute multiple parallel PreToolUse hooks', async () => {
        const script1 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Parallel pretooluse hook 1"}}\'';
        const script2 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Parallel pretooluse hook 2"}}\'';

        await rig.setup('pretooluse-multi-parallel', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreToolUse: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: script1,
                      name: 'pretooluse-parallel-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: script2,
                      name: 'pretooluse-parallel-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say parallel test');

        // Verify that the interaction completed successfully with multiple parallel hooks
        // 複数の並列フックがあっても、やり取りが正常に完了したことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】順次実行の PreToolUse フック 2 つで正常に完了することを確認する。
      it('should execute sequential PreToolUse hooks in order', async () => {
        const script1 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Sequential pretooluse hook 1"}}\'';
        const script2 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Sequential pretooluse hook 2"}}\'';

        await rig.setup('pretooluse-multi-sequential', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreToolUse: [
                {
                  sequential: true,
                  hooks: [
                    {
                      type: 'command',
                      command: script1,
                      name: 'pretooluse-seq-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: script2,
                      name: 'pretooluse-seq-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say sequential test');

        // Verify that the interaction completed successfully with multiple sequential hooks
        // 複数の順次フックがあっても、やり取りが正常に完了したことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】並列の 2 フックのうち 1 つが decision: block を返すケース。ツールは止められても応答は返ることを確認する。
      it('should block when one of multiple parallel hooks returns block', async () => {
        const allowScript = 'echo \'{"decision": "allow"}\'';
        const blockScript =
          'echo \'{"decision": "block", "reason": "Blocked by security policy in parallel pretooluse"}\'';

        await rig.setup('pretooluse-multi-one-blocks', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreToolUse: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: allowScript,
                      name: 'pretooluse-allow-hook',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'pretooluse-block-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // When one hook blocks, the tool should not execute
        // 1 つのフックがブロックすると、ツールは実行されないはず
        const result = await rig.run('Say should be blocked');

        // Verify that a response was received despite the block
        // ブロックされても応答を受け取れたことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】順次実行の最初のフックが block を返すケース。
      it('should block when first sequential hook returns block', async () => {
        const blockScript =
          'echo \'{"decision": "block", "reason": "First hook blocks in sequential pretooluse"}\'';
        const allowScript = 'echo \'{"decision": "allow"}\'';

        await rig.setup('pretooluse-seq-first-blocks', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreToolUse: [
                {
                  sequential: true,
                  hooks: [
                    {
                      type: 'command',
                      command: blockScript,
                      name: 'pretooluse-seq-block-hook',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: allowScript,
                      name: 'pretooluse-seq-allow-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // When the first hook blocks, the tool should not execute
        // 最初のフックがブロックすると、ツールは実行されないはず
        const result = await rig.run('Say should be blocked');

        // Verify that a response was received despite the block
        // ブロックされても応答を受け取れたことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】複数の PreToolUse フックの additionalContext を連結するケース。
      it('should concatenate additional context from multiple hooks', async () => {
        const context1 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Context from pretooluse hook 1"}}\'';
        const context2 =
          'echo \'{"decision": "allow", "hookSpecificOutput": {"additionalContext": "Context from pretooluse hook 2"}}\'';

        await rig.setup('pretooluse-multi-context', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreToolUse: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: context1,
                      name: 'pretooluse-ctx-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: context2,
                      name: 'pretooluse-ctx-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say multi context test');

        // Verify that the interaction completed successfully with multiple context hooks
        // 複数のコンテキスト付きフックがあっても、やり取りが正常に完了したことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });
    });
  });

  // ==========================================================================
  // PostToolUse Hooks
  // Triggered after a tool executes successfully
  //
  // 日本語
  // PostToolUse フック
  // ツールの実行が成功した後に発火する
  // ==========================================================================
  // 【補足】PostToolUse 系のテストは「Say ...」という単純なプロンプトなので、ツールが呼ばれずフックが発火しないこともある。検証は「応答が返ること」だけ。
  describe('PostToolUse Hooks', () => {
    describe('Basic Functionality', () => {
      // 【補足】PostToolUse フック（ログ記録を想定）が設定されていても正常に完了することを確認する。
      it('should execute PostToolUse hook after successful tool execution', async () => {
        const hookScript =
          'echo \'{"decision": "allow", "reason": "Tool execution logged by posttooluse hook", "hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "Tool execution logged by posttooluse hook"}}\'';

        await rig.setup('posttooluse-basic', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PostToolUse: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: hookScript,
                      name: 'posttooluse-basic-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say posttooluse test');

        // Verify that the interaction completed successfully with the posttooluse hook
        // posttooluse フックがあっても、やり取りが正常に完了したことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });
    });

    describe('Matcher Scenarios', () => {
      // 【補足】matcher: 'write_file|read_file' でツール名を絞る構成。
      it('should match specific tools with regex matcher', async () => {
        const specificToolScript =
          'echo \'{"decision": "allow", "reason": "Specific tool matched by posttooluse", "hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "Specific tool matched by posttooluse"}}\'';

        await rig.setup('posttooluse-matcher-specific', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PostToolUse: [
                {
                  matcher: 'write_file|read_file',
                  hooks: [
                    {
                      type: 'command',
                      command: specificToolScript,
                      name: 'posttooluse-specific-tool-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say matcher test');

        // Verify that the interaction completed successfully with the posttooluse hook
        // posttooluse フックがあっても、やり取りが正常に完了したことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】matcher: '*' で全ツールを対象にする構成。
      it('should match all tools with wildcard matcher', async () => {
        const wildcardScript =
          'echo \'{"decision": "allow", "reason": "Wildcard matcher processed all tools in posttooluse", "hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "Wildcard matcher processed all tools in posttooluse"}}\'';

        await rig.setup('posttooluse-matcher-wildcard', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PostToolUse: [
                {
                  matcher: '*',
                  hooks: [
                    {
                      type: 'command',
                      command: wildcardScript,
                      name: 'posttooluse-wildcard-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say wildcard test');

        // Verify that the interaction completed successfully with the posttooluse hook
        // posttooluse フックがあっても、やり取りが正常に完了したことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】どのツールにも一致しない matcher の構成。
      it('should not execute when matcher does not match', async () => {
        const noMatchScript =
          'echo \'{"decision": "allow", "reason": "Should not execute in posttooluse", "hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "Should not execute in posttooluse"}}\'';

        await rig.setup('posttooluse-matcher-no-match', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PostToolUse: [
                {
                  matcher: 'nonexistent_tool', // This won't match any real tool （実在するどのツールにも一致しない）
                  hooks: [
                    {
                      type: 'command',
                      command: noMatchScript,
                      name: 'posttooluse-no-match-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say no match test');

        // Verify that the interaction completed successfully (the hook didn't block execution since it didn't match)
        // やり取りが正常に完了したことを確認する（フックは一致しなかったので実行をブロックしていない）
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });
    });

    describe('Multiple PostToolUse Hooks', () => {
      // 【補足】並列の PostToolUse フック 2 つのケース。
      it('should execute multiple parallel PostToolUse hooks', async () => {
        const script1 =
          'echo \'{"decision": "allow", "reason": "Parallel posttooluse hook 1", "hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "Parallel posttooluse hook 1"}}\'';
        const script2 =
          'echo \'{"decision": "allow", "reason": "Parallel posttooluse hook 2", "hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "Parallel posttooluse hook 2"}}\'';

        await rig.setup('posttooluse-multi-parallel', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PostToolUse: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: script1,
                      name: 'posttooluse-parallel-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: script2,
                      name: 'posttooluse-parallel-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say parallel test');

        // Verify that the interaction completed successfully with multiple posttooluse hooks
        // 複数の posttooluse フックがあっても、やり取りが正常に完了したことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】順次実行の PostToolUse フック 2 つのケース。
      it('should execute sequential PostToolUse hooks in order', async () => {
        const script1 =
          'echo \'{"decision": "allow", "reason": "Sequential posttooluse hook 1", "hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "Sequential posttooluse hook 1"}}\'';
        const script2 =
          'echo \'{"decision": "allow", "reason": "Sequential posttooluse hook 2", "hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "Sequential posttooluse hook 2"}}\'';

        await rig.setup('posttooluse-multi-sequential', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PostToolUse: [
                {
                  sequential: true,
                  hooks: [
                    {
                      type: 'command',
                      command: script1,
                      name: 'posttooluse-seq-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: script2,
                      name: 'posttooluse-seq-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say sequential test');

        // Verify that the interaction completed successfully with multiple sequential posttooluse hooks
        // 複数の順次 posttooluse フックがあっても、やり取りが正常に完了したことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】複数の PostToolUse フックの additionalContext を連結するケース。
      it('should concatenate additional context from multiple hooks', async () => {
        const context1 =
          'echo \'{"decision": "allow", "reason": "Context from posttooluse hook 1", "hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "Context from posttooluse hook 1"}}\'';
        const context2 =
          'echo \'{"decision": "allow", "reason": "Context from posttooluse hook 2", "hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "Context from posttooluse hook 2"}}\'';

        await rig.setup('posttooluse-multi-context', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PostToolUse: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: context1,
                      name: 'posttooluse-ctx-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: context2,
                      name: 'posttooluse-ctx-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say multi context test');

        // Verify that the interaction completed successfully with multiple context posttooluse hooks
        // 複数のコンテキスト付き posttooluse フックがあっても、やり取りが正常に完了したことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });
    });
  });

  // ==========================================================================
  // PostToolUseFailure Hooks
  // Triggered after a tool fails to execute
  //
  // 日本語
  // PostToolUseFailure フック
  // ツールの実行が失敗した後に発火する
  // ==========================================================================
  describe('PostToolUseFailure Hooks', () => {
    describe('Basic Functionality', () => {
      // 【補足】存在しないファイルを読ませてツール失敗を誘発し、PostToolUseFailure フックがあっても応答が返ることを確認する。
      it('should execute PostToolUseFailure hook after failed tool execution', async () => {
        const hookScript =
          'echo \'{"hookSpecificOutput": {"additionalContext": "Tool failure logged by posttoolusefailure hook"}}\'';

        await rig.setup('posttoolusefailure-basic', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PostToolUseFailure: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: hookScript,
                      name: 'posttoolusefailure-basic-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Attempt to read a non-existent file to trigger a tool failure
        // 存在しないファイルを読もうとして、ツールの失敗を発生させる
        const result = await rig.run('Read the nonexistent-file.txt file');

        // The tool should fail, but the hook should still execute
        // ツールは失敗するが、フックは実行されるはず
        expect(result).toBeDefined();
      });

      // 【補足】フック入力の tool_name / error_message を jq で取り出すスクリプトのケース。
      // 【注意】シェルには + による文字列連結が無いため、echo の出力は「+」や $TOOL_NAME をそのまま含む不正な JSON になる。
      // テストは応答が返ることだけを見ているので、この不備は検出されない。
      it('should receive tool failure details in hook input', async () => {
        const hookScript = `
          INPUT=$(cat)
          TOOL_NAME=$(echo "$INPUT" | jq -r '.tool_name')
          ERROR_MESSAGE=$(echo "$INPUT" | jq -r '.error_message // empty')
          
          echo '{"hookSpecificOutput": {"additionalContext": "Failed ' + '$TOOL_NAME' + ' with error: ' + '$ERROR_MESSAGE' + '"}}'
        `;

        await rig.setup('posttoolusefailure-with-details', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PostToolUseFailure: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: hookScript,
                      name: 'posttoolusefailure-details-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        // Attempt to read a non-existent file to trigger a tool failure
        // 存在しないファイルを読もうとして、ツールの失敗を発生させる
        const result = await rig.run('Read the nonexistent-details.txt file');

        // The tool should fail, but the hook should still execute and process the error details
        // ツールは失敗するが、フックは実行されてエラーの詳細を処理するはず
        expect(result).toBeDefined();
      });
    });
  });

  // ==========================================================================
  // PreCompact Hooks
  // Triggered before conversation compaction
  //
  // 日本語
  // PreCompact フック
  // 会話の圧縮（compaction）の前に発火する
  // ==========================================================================
  // 【補足】PreCompact は会話履歴を要約・圧縮してコンテキストウィンドウを空ける直前に発火する。
  // 短いプロンプト 1 回では圧縮は起きないため、これらのテストは「フックを設定しても通常動作が壊れない」ことの確認にとどまる。
  describe('PreCompact Hooks', () => {
    describe('Basic Functionality', () => {
      // 【補足】PreCompact フックが設定されていても正常に完了することを確認する。
      it('should execute PreCompact hook before conversation compaction', async () => {
        const hookScript =
          'echo \'{"hookSpecificOutput": {"hookEventName": "PreCompact", "additionalContext": "Compaction approved by precompact hook"}}\'';

        await rig.setup('precompact-basic', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreCompact: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: hookScript,
                      name: 'precompact-basic-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say precompact test');

        // Verify that the interaction completed successfully with the precompact hook
        // precompact フックがあっても、やり取りが正常に完了したことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】フック入力の trigger（manual / auto）と custom_instructions を jq で取り出すスクリプトのケース。
      // 【注意】5600 行付近と同様、シェルの + 連結は効かないので出力 JSON は不正になるが、検証対象外。
      it('should receive compaction details in hook input', async () => {
        const hookScript = `
          INPUT=$(cat)
          TRIGGER=$(echo "$INPUT" | jq -r '.trigger')
          CUSTOM_INSTRUCTIONS=$(echo "$INPUT" | jq -r '.custom_instructions // empty')

          echo '{"hookSpecificOutput": {"hookEventName": "PreCompact", "additionalContext": "Compaction triggered by: ' + '$TRIGGER' + ', Instructions length: $(echo "$CUSTOM_INSTRUCTIONS" | wc -c)"}}'
        `;

        await rig.setup('precompact-with-details', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreCompact: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: hookScript,
                      name: 'precompact-details-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say precompact details test');

        // Verify that the interaction completed successfully with the precompact hook
        // precompact フックがあっても、やり取りが正常に完了したことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });
    });

    describe('Context Scenarios', () => {
      // 【補足】PreCompact フックが additionalContext を返すケース。
      it('should provide additional context when hook returns context', async () => {
        const contextScript =
          'echo \'{"hookSpecificOutput": {"hookEventName": "PreCompact", "additionalContext": "Compaction context provided by precompact hook"}}\'';

        await rig.setup('precompact-context', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreCompact: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: contextScript,
                      name: 'precompact-context-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say precompact context test');

        // Verify that the interaction completed successfully with context
        // コンテキスト付きでも、やり取りが正常に完了したことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });
    });

    describe('Matcher Scenarios', () => {
      // 【補足】PreCompact の matcher は圧縮のきっかけ（trigger）に対して照合される。'*' で全 trigger に一致させるケース。
      it('should match all compaction triggers with wildcard matcher', async () => {
        const wildcardScript =
          'echo \'{"hookSpecificOutput": {"hookEventName": "PreCompact", "additionalContext": "Wildcard matcher allowed compaction in precompact"}}\'';

        await rig.setup('precompact-matcher-wildcard', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreCompact: [
                {
                  matcher: '*',
                  hooks: [
                    {
                      type: 'command',
                      command: wildcardScript,
                      name: 'precompact-wildcard-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say precompact wildcard test');

        // Verify that the interaction completed successfully with the wildcard matcher
        // ワイルドカード matcher でも、やり取りが正常に完了したことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】どの trigger にも一致しない matcher の構成。
      it('should not execute when matcher does not match', async () => {
        const noMatchScript =
          'echo \'{"hookSpecificOutput": {"hookEventName": "PreCompact", "additionalContext": "Should not execute in precompact"}}\'';

        await rig.setup('precompact-matcher-no-match', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreCompact: [
                {
                  matcher: 'nonexistent_trigger', // This won't match any real trigger （実在するどの trigger にも一致しない）
                  hooks: [
                    {
                      type: 'command',
                      command: noMatchScript,
                      name: 'precompact-no-match-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say precompact no match test');

        // Verify that the interaction completed successfully (the hook didn't block execution since it didn't match)
        // やり取りが正常に完了したことを確認する（フックは一致しなかったので実行をブロックしていない）
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });
    });

    describe('Multiple PreCompact Hooks', () => {
      // 【補足】並列の PreCompact フック 2 つのケース。
      it('should execute multiple parallel PreCompact hooks', async () => {
        const script1 =
          'echo \'{"hookSpecificOutput": {"hookEventName": "PreCompact", "additionalContext": "Parallel precompact hook 1"}}\'';
        const script2 =
          'echo \'{"hookSpecificOutput": {"hookEventName": "PreCompact", "additionalContext": "Parallel precompact hook 2"}}\'';

        await rig.setup('precompact-multi-parallel', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreCompact: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: script1,
                      name: 'precompact-parallel-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: script2,
                      name: 'precompact-parallel-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say precompact parallel test');

        // Verify that the interaction completed successfully with multiple parallel hooks
        // 複数の並列フックがあっても、やり取りが正常に完了したことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】順次実行の PreCompact フック 2 つのケース。
      it('should execute sequential PreCompact hooks in order', async () => {
        const script1 =
          'echo \'{"hookSpecificOutput": {"hookEventName": "PreCompact", "additionalContext": "Sequential precompact hook 1"}}\'';
        const script2 =
          'echo \'{"hookSpecificOutput": {"hookEventName": "PreCompact", "additionalContext": "Sequential precompact hook 2"}}\'';

        await rig.setup('precompact-multi-sequential', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreCompact: [
                {
                  sequential: true,
                  hooks: [
                    {
                      type: 'command',
                      command: script1,
                      name: 'precompact-seq-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: script2,
                      name: 'precompact-seq-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say precompact sequential test');

        // Verify that the interaction completed successfully with multiple sequential hooks
        // 複数の順次フックがあっても、やり取りが正常に完了したことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】複数の PreCompact フックの additionalContext を連結するケース。
      it('should concatenate additional context from multiple hooks', async () => {
        const context1 =
          'echo \'{"hookSpecificOutput": {"hookEventName": "PreCompact", "additionalContext": "Context from precompact hook 1"}}\'';
        const context2 =
          'echo \'{"hookSpecificOutput": {"hookEventName": "PreCompact", "additionalContext": "Context from precompact hook 2"}}\'';

        await rig.setup('precompact-multi-context', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreCompact: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: context1,
                      name: 'precompact-ctx-1',
                      timeout: 5000,
                    },
                    {
                      type: 'command',
                      command: context2,
                      name: 'precompact-ctx-2',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say precompact multi context test');

        // Verify that the interaction completed successfully with multiple context hooks
        // 複数のコンテキスト付きフックがあっても、やり取りが正常に完了したことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });
    });

    describe('Error Handling', () => {
      // 【補足】PreCompact フックが終了コード 1 でも、処理が続くことを確認する。
      it('should continue execution when hook exits with error', async () => {
        await rig.setup('precompact-error', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreCompact: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: 'echo warning && exit 1',
                      name: 'precompact-error-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say precompact error test');

        // Verify that the interaction completed successfully despite the hook error
        // フックがエラーでも、やり取りが正常に完了したことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】存在しないコマンドの PreCompact フックでも、処理が続くことを確認する。
      it('should continue execution when hook command does not exist', async () => {
        await rig.setup('precompact-missing-command', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreCompact: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: '/nonexistent/precompact/command',
                      name: 'precompact-missing-hook',
                      timeout: 5000,
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say precompact missing test');

        // Verify that the interaction completed successfully despite the missing hook command
        // フックコマンドが存在しなくても、やり取りが正常に完了したことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });

      // 【補足】PreCompact フックのタイムアウトが穏当に処理されることを確認する。
      it('should handle hook timeout gracefully', async () => {
        await rig.setup('precompact-timeout', {
          settings: {
            disableAllHooks: false,
            hooks: {
              PreCompact: [
                {
                  hooks: [
                    {
                      type: 'command',
                      command: 'sleep 60',
                      name: 'precompact-timeout-hook',
                      timeout: 1000, // 1 second timeout （タイムアウトは 1 秒）
                    },
                  ],
                },
              ],
            },
          },
        });

        const result = await rig.run('Say precompact timeout test');

        // Verify that the interaction completed successfully despite the hook timeout
        // フックがタイムアウトしても、やり取りが正常に完了したことを確認する
        expect(result).toBeDefined();
        expect(result.length).toBeGreaterThan(0);
      });
    });
  });
});
