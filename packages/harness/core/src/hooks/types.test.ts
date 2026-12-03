/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, rmSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import {
  createHookOutput,
  DefaultHookOutput,
  HookEventName,
  HookType,
  PreToolUseHookOutput,
  type HookDecision,
} from './types.js';
import { validateHookOutput } from './hookOutputSchema.js';

// 【補足】このファイルの役割: フック機能の基本型（hooks/types.ts）と、フック出力の検証
// （hooks/hookOutputSchema.ts の validateHookOutput()）を検証する。
// フックはユーザーが設定した外部コマンド等で、標準出力に JSON を返してエージェントの動作
// （ツール実行の許可/拒否、処理停止、モデルへの追加コンテキストなど）を制御できる。
// そのため「外部から来た JSON をどう解釈・正規化・拒否するか」は安全性に直結し、ここで細かく固定している。
//   - Hook Types: イベント名・フック種別の列挙値
//   - Hook Output Classes: 出力ラッパー DefaultHookOutput / PreToolUseHookOutput の各メソッド
//   - Hook output schema helpers: 外部 JSON の検証・語彙の正規化・エラーメッセージの安全性
describe('Hook Types', () => {
  // 【補足】フック設定ファイルで使うイベント名の文字列が、列挙（HookEventName）に揃っていることを確認する。
  // ユーザーの設定ファイルとの互換性に関わるため、名前の変更・削除を検出する目的。
  describe('HookEventName', () => {
    it('should contain all required event names', () => {
      const expectedEvents = [
        'PreToolUse',
        'PostToolUse',
        'SubagentStart',
        'Notification',
        'SubagentStop',
        'SessionStart',
        'Setup',
        'SessionEnd',
        'PreCompact',
        'PostCompact',
        'QueryEnd',
      ];

      for (const event of expectedEvents) {
        expect(Object.values(HookEventName)).toContain(event);
      }
    });
  });

  describe('HookType', () => {
    it('should contain command type', () => {
      expect(HookType.Command).toBe('command');
    });
  });
});

// 【補足】createHookOutput() はイベント名に応じて適切な出力クラスを生成するファクトリ。
// 未知のイベントでも例外にせず汎用の DefaultHookOutput を返す。
describe('Hook Output Classes', () => {
  describe('createHookOutput', () => {
    it('should return DefaultHookOutput for unknown event names', () => {
      const output = createHookOutput('UnknownEvent', {});
      expect(output).toBeInstanceOf(DefaultHookOutput);
    });

    it('should return PreToolUseHookOutput for PreToolUse event', () => {
      const output = createHookOutput(HookEventName.PreToolUse, {});
      expect(output).toBeInstanceOf(PreToolUseHookOutput);
    });
  });

  // 【補足】DefaultHookOutput はフックの JSON 出力を包み、判定用のメソッドを提供するクラス。
  //   - isBlockingDecision(): decision が 'deny'（拒否）か
  //   - shouldStopExecution(): continue: false（エージェント処理全体を止める）か
  //   - getEffectiveReason(): reason → stopReason → 既定文言 の順で理由を返す
  //   - getAdditionalContext(): モデルに追加で渡す文脈
  //   - getStdoutForModel(): モデルに見せる標準出力（長すぎれば切り詰めてファイルに退避）
  describe('DefaultHookOutput', () => {
    it('should construct with provided data', () => {
      const data = {
        async: true as const,
        asyncTimeout: 5000,
        continue: false,
        stopReason: 'test stop',
        suppressOutput: true,
        systemMessage: 'test system message',
        decision: 'deny' as HookDecision,
        reason: 'test reason',
        hookSpecificOutput: { key: 'value' },
      };
      const output = new DefaultHookOutput(data);
      expect(output.async).toBe(data.async);
      expect(output.asyncTimeout).toBe(data.asyncTimeout);
      expect(output.continue).toBe(data.continue);
      expect(output.stopReason).toBe(data.stopReason);
      expect(output.suppressOutput).toBe(data.suppressOutput);
      expect(output.systemMessage).toBe(data.systemMessage);
      expect(output.decision).toBe(data.decision);
      expect(output.reason).toBe(data.reason);
      expect(output.hookSpecificOutput).toEqual(data.hookSpecificOutput);
    });

    it('should return false for isBlockingDecision if decision is not block or deny', () => {
      const output1 = new DefaultHookOutput({ decision: 'allow' });
      expect(output1.isBlockingDecision()).toBe(false);
      const output2 = new DefaultHookOutput({ decision: undefined });
      expect(output2.isBlockingDecision()).toBe(false);
    });

    // 【補足】外部語彙の 'block' は validateHookOutput() で内部語彙 'deny' に正規化されるため、
    // このクラスに届く時点では 'deny' だけを扱えばよい（テスト名の "block" はその前提を指す）。
    it('should return true for isBlockingDecision if decision is block or deny', () => {
      const output1 = new DefaultHookOutput({ decision: 'deny' });
      expect(output1.isBlockingDecision()).toBe(true);
      const output2 = new DefaultHookOutput({ decision: 'deny' });
      expect(output2.isBlockingDecision()).toBe(true);
    });

    it('should return true for shouldStopExecution if continue is false', () => {
      const output = new DefaultHookOutput({ continue: false });
      expect(output.shouldStopExecution()).toBe(true);
    });

    it('should return false for shouldStopExecution if continue is true or undefined', () => {
      const output1 = new DefaultHookOutput({ continue: true });
      expect(output1.shouldStopExecution()).toBe(false);
      const output2 = new DefaultHookOutput({});
      expect(output2.shouldStopExecution()).toBe(false);
    });

    it('should return reason if available', () => {
      const output = new DefaultHookOutput({ reason: 'specific reason' });
      expect(output.getEffectiveReason()).toBe('specific reason');
    });

    it('should return stopReason if reason is not available', () => {
      const output = new DefaultHookOutput({ stopReason: 'stop reason' });
      expect(output.getEffectiveReason()).toBe('stop reason');
    });

    it('should return "No reason provided" if neither reason nor stopReason are available', () => {
      const output = new DefaultHookOutput({});
      expect(output.getEffectiveReason()).toBe('No reason provided');
    });

    it('getAdditionalContext should return additional context if present', () => {
      const output = new DefaultHookOutput({
        hookSpecificOutput: { additionalContext: 'some context' },
      });
      expect(output.getAdditionalContext()).toBe('some context');
    });

    // 【補足】追加コンテキストはこの段階ではエスケープしない（タグ文字を含んでもそのまま返す）。
    // 【推測】モデルへ渡す際の包み込み・エスケープは呼び出し側で行う設計。
    it('getAdditionalContext should return raw context without escaping', () => {
      const output = new DefaultHookOutput({
        hookSpecificOutput: {
          additionalContext: 'context with <tag> and </hook_context>',
        },
      });
      expect(output.getAdditionalContext()).toBe(
        'context with <tag> and </hook_context>',
      );
    });

    it('getAdditionalContext should return undefined if additionalContext is not present', () => {
      const output = new DefaultHookOutput({
        hookSpecificOutput: { other: 'value' },
      });
      expect(output.getAdditionalContext()).toBeUndefined();
    });

    it('getAdditionalContext should return undefined if hookSpecificOutput is undefined', () => {
      const output = new DefaultHookOutput({});
      expect(output.getAdditionalContext()).toBeUndefined();
    });

    // 【補足】PostToolUse フックがツール出力を差し替える updatedToolOutput の取得。
    // 値が空文字でも「フィールドがある＝空に置き換える」と解釈し、undefined（差し替えなし）と区別する。
    it('returns structured and empty-string tool replacements by field presence', () => {
      const structured = { stdout: 'replacement', stderr: '' };
      expect(
        new DefaultHookOutput({
          hookSpecificOutput: { updatedToolOutput: structured },
        }).getUpdatedToolOutput(),
      ).toEqual(structured);
      expect(
        new DefaultHookOutput({
          hookSpecificOutput: { updatedToolOutput: '' },
        }).getUpdatedToolOutput(),
      ).toBe('');
    });

    // 【補足】SessionStart のようにフックの標準出力がモデルに渡るイベントで、15000 文字の長い出力が
    // 切り詰められ、全文は一時ディレクトリ（<ブランド名>-hook-output）のファイルに保存されることを確認する。
    // コンテキストウィンドウ（トークン）を無駄に消費しないための仕組み。
    // 保存先パスはメッセージ末尾の「Full output saved to: …]」から正規表現で取り出し、finally で後片付けする。
    it('getStdoutForModel should truncate long stdout for model-visible events', () => {
      const longMessage = 'x'.repeat(15000);
      const output = new DefaultHookOutput({
        stdoutContent: longMessage,
      });
      const result = output.getStdoutForModel(HookEventName.SessionStart)!;
      const filePath = result.match(/Full output saved to: (.+)\]$/)?.[1];
      expect(filePath).toBeDefined();
      try {
        const slug = process.env['BRAND_TEMP_PATH_SLUG'] || 'qwen-code';
        expect(result.length).toBeLessThan(15000);
        expect(result).toContain('… [output truncated');
        expect(basename(dirname(filePath!))).toBe(`${slug}-hook-output`);
        expect(readFileSync(filePath!, 'utf8')).toBe(longMessage);
      } finally {
        if (filePath) rmSync(filePath, { force: true });
      }
    });

    it('getBlockingError should return blocked: true and reason if blocking decision', () => {
      const output = new DefaultHookOutput({
        decision: 'deny',
        reason: 'blocked by hook',
      });
      expect(output.getBlockingError()).toEqual({
        blocked: true,
        reason: 'blocked by hook',
      });
    });

    it('getBlockingError should return blocked: false if not blocking decision', () => {
      const output = new DefaultHookOutput({ decision: 'allow' });
      expect(output.getBlockingError()).toEqual({ blocked: false, reason: '' });
    });
  });
});

// 【補足】validateHookOutput() はフックが返した外部 JSON を検証し、内部形式に正規化する関数。
// 戻り値は { success: true, output } か { success: false, error } の判別可能ユニオン（discriminated union）。
// テスト中の `if (result.success) return;` は、それ以降で result.error に型安全にアクセスするための絞り込み。
//
// 【補足】外部（Claude Code 互換）の語彙 'approve' / 'block' を内部語彙 'allow' / 'deny' に変換する。
describe('Hook output schema helpers', () => {
  it('normalizes external decision vocabulary to internal', () => {
    expect(validateHookOutput({ decision: 'approve' })).toEqual({
      success: true,
      output: { decision: 'allow' },
    });
    expect(validateHookOutput({ decision: 'block' })).toEqual({
      success: true,
      output: { decision: 'deny' },
    });
  });

  // 【補足】'ask' は内部専用の値なので、外部フックの decision としては受け付けない。
  it('rejects internal-only decision values from external input', () => {
    const result = validateHookOutput({ decision: 'ask' });
    expect(result.success).toBe(false);
  });

  // 【補足】async: true は「このフックはバックグラウンドで続行する」という宣言。asyncTimeout は省略可能。
  it('accepts async hook output without asyncTimeout', () => {
    expect(
      validateHookOutput({
        async: true,
      }),
    ).toEqual({
      success: true,
      output: {
        async: true,
      },
    });
  });

  it('accepts async hook output as a non-control result', () => {
    expect(
      validateHookOutput({
        async: true,
        asyncTimeout: 5000,
      }),
    ).toEqual({
      success: true,
      output: {
        async: true,
        asyncTimeout: 5000,
      },
    });
  });

  // 【補足】async: true のときは、continue / decision / permissionDecision などの同期的な制御フィールドを
  // 捨てて async 関連だけを残す。バックグラウンドに回ったフックが、既に進んでいる処理を後から
  // ブロックしたり停止したりできてしまう矛盾を防ぐため。
  it('ignores synchronous control fields when async is true', () => {
    expect(
      validateHookOutput({
        async: true,
        asyncTimeout: 5000,
        continue: false,
        decision: 'block',
        reason: 'should not be consumed',
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'should not be consumed',
        },
      }),
    ).toEqual({
      success: true,
      output: {
        async: true,
        asyncTimeout: 5000,
      },
    });
  });

  // 【補足】PreToolUse の permissionDecision: 'defer'（判断を通常の権限確認に委ねる）は受け付けるが、
  // トップレベルの decision には変換しない（allow でも deny でもない）ことを確認する。
  it('accepts PreToolUse defer permissionDecision without normalizing to a decision', () => {
    expect(
      validateHookOutput({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'defer',
          updatedInput: { path: '/tmp/updated' },
        },
      }),
    ).toEqual({
      success: true,
      output: {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'defer',
          updatedInput: { path: '/tmp/updated' },
        },
      },
    });

    const output = new PreToolUseHookOutput({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'defer',
      },
    });
    expect(output.decision).toBeUndefined();
  });

  it('accepts Setup hookSpecificOutput', () => {
    expect(
      validateHookOutput({
        hookSpecificOutput: {
          hookEventName: 'Setup',
          additionalContext: 'setup context',
        },
      }),
    ).toEqual({
      success: true,
      output: {
        hookSpecificOutput: {
          hookEventName: 'Setup',
          additionalContext: 'setup context',
        },
      },
    });
  });

  // 【補足】QueryEnd は通知専用イベントなので、hookEventName だけの出力も有効。
  it('accepts notification-only QueryEnd hookSpecificOutput', () => {
    expect(
      validateHookOutput({
        hookSpecificOutput: { hookEventName: 'QueryEnd' },
      }),
    ).toEqual({
      success: true,
      output: {
        hookSpecificOutput: { hookEventName: 'QueryEnd' },
      },
    });
  });

  // 【補足】hookSpecificOutput には hookEventName を必須とする厳格な検証の確認。
  // 失敗時のエラーメッセージが、利用者（フック作成者）にとって修正しやすく、かつ安全であることも見ている:
  //   - additionalContext だけを書き忘れ形で返した場合は「こう書くべきでは？」という回復のヒントを出す
  //   - API キー等の資格情報らしきキーは [REDACTED] に伏せ字にする（ログ・画面への漏えい防止）
  //   - 巨大な出力はエラーメッセージ内で切り詰める
  describe('strict hookEventName validation', () => {
    it('accepts a structured PostToolUse replacement value', () => {
      expect(
        validateHookOutput({
          hookSpecificOutput: {
            hookEventName: 'PostToolUse',
            updatedToolOutput: {
              stdout: 'replacement',
              stderr: '',
              interrupted: false,
              isImage: false,
            },
          },
        }),
      ).toEqual({
        success: true,
        output: {
          hookSpecificOutput: {
            hookEventName: 'PostToolUse',
            updatedToolOutput: {
              stdout: 'replacement',
              stderr: '',
              interrupted: false,
              isImage: false,
            },
          },
        },
      });
    });

    it('rejects hookSpecificOutput without hookEventName and offers a recovery hint when only additionalContext is present', () => {
      const result = validateHookOutput({
        hookSpecificOutput: { additionalContext: 'x' },
      });
      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error).toContain(
        'hookSpecificOutput is missing required field "hookEventName"',
      );
      expect(result.error).toContain(
        'Did you mean hookSpecificOutput.additionalContext (with a hookEventName)?',
      );
      expect(result.error).toContain("The hook's output was:");
    });

    it('rejects hookSpecificOutput without hookEventName but omits the recovery hint when extra fields are present', () => {
      const result = validateHookOutput({
        hookSpecificOutput: {
          additionalContext: 'x',
          permissionDecision: 'allow',
        },
      });
      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error).toContain(
        'hookSpecificOutput is missing required field "hookEventName"',
      );
      expect(result.error).not.toContain('Did you mean');
    });

    it('rejects hookSpecificOutput with an unknown hookEventName value', () => {
      const result = validateHookOutput({
        hookSpecificOutput: { hookEventName: 'NotAnEvent' },
      });
      expect(result.success).toBe(false);
    });

    // 【補足】async: true なら hookSpecificOutput 自体を捨てるので、hookEventName が無くてもエラーにしない（短絡評価）。
    it('short-circuits async:true even when hookSpecificOutput lacks hookEventName', () => {
      expect(
        validateHookOutput({
          async: true,
          asyncTimeout: 5000,
          hookSpecificOutput: { additionalContext: 'x' },
        }),
      ).toEqual({
        success: true,
        output: { async: true, asyncTimeout: 5000 },
      });
    });

    // 【補足】ただし asyncTimeout の型が不正（文字列）なら async でもエラーにする。
    // `'oops' as unknown as number` は不正な値をわざと型チェックを通して渡すためのキャスト。
    it('rejects async:true with an invalid asyncTimeout type', () => {
      const result = validateHookOutput({
        async: true,
        asyncTimeout: 'oops' as unknown as number,
      });
      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error).toContain('async: ');
    });

    it('redacts credential-like keys in the raw dump', () => {
      const result = validateHookOutput({
        apiKey: 'super-secret',
        authorization: 'Bearer xyz',
        hookSpecificOutput: { additionalContext: 'x' },
      });
      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error).toContain('[REDACTED]');
      expect(result.error).not.toContain('super-secret');
      expect(result.error).not.toContain('Bearer xyz');
    });

    it('truncates large hook output dumps in the error message', () => {
      const big = 'A'.repeat(5000);
      const result = validateHookOutput({
        hookSpecificOutput: { additionalContext: big },
      });
      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error).toMatch(/…\[truncated, total \d+ chars\]/);
    });
  });
});
