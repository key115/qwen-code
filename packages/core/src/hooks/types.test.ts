/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH,
  createHookOutput,
  isBlockingHookOutput,
  DefaultHookOutput,
  UserPromptExpansionHookOutput,
  HookEventName,
  isToolArtifactLike,
} from './types.js';

// 【補足】このファイルの役割: hooks/types.ts に定義されたフック出力クラス・ヘルパー関数の単体テスト。
// 対象: createHookOutput（イベント名に応じた HookOutput サブクラスを生成するファクトリ）、
// additionalContext（フックがモデルへ追加で渡す文脈）の無害化（< > & のエスケープ）と長さ上限、
// terminalSequence（ターミナルへ書き出す制御シーケンス。packages/cli/src/ui/hooks/useAttentionNotifications.ts で使用）、
// isToolArtifactLike（フック出力の artifacts 要素を検査する型ガード。hookAggregator.ts で使用）、
// isBlockingHookOutput（出力がブロック判定かどうか）。

describe('UserPromptSubmit getAdditionalContext', () => {
  // 【補足】UserPromptSubmit の additionalContext 内の < > がエスケープされ、タグの注入（プロンプト内に
  // 偽の XML タグを紛れ込ませる攻撃）を防ぐことを検証。
  it('sanitizes additionalContext', () => {
    const output = createHookOutput('UserPromptSubmit', {
      hookSpecificOutput: { additionalContext: '<xml>value</xml>' },
    });

    expect(output.getAdditionalContext()).toBe('&lt;xml&gt;value&lt;/xml&gt;');
  });
});

// 【補足】UserPromptExpansion イベント用出力の additionalContext 取得の検証群。
// 値が無い・文字列でない場合は undefined、空文字は空文字のまま返すこと、そして
// エスケープ後に上限長（MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH）で切り詰め、
// 切り詰めで `&lt;` や `&amp;` のようなエンティティが途中で切れて残らないことを確認する。
describe('UserPromptExpansionHookOutput.getAdditionalContext', () => {
  it('returns undefined when hookSpecificOutput is absent', () => {
    expect(
      new UserPromptExpansionHookOutput().getAdditionalContext(),
    ).toBeUndefined();
  });

  it('returns undefined when additionalContext is absent', () => {
    expect(
      new UserPromptExpansionHookOutput({
        hookSpecificOutput: {},
      }).getAdditionalContext(),
    ).toBeUndefined();
  });

  it('returns undefined when additionalContext is not a string', () => {
    expect(
      new UserPromptExpansionHookOutput({
        hookSpecificOutput: { additionalContext: 123 },
      }).getAdditionalContext(),
    ).toBeUndefined();
  });

  it('preserves empty-string semantics', () => {
    expect(
      new UserPromptExpansionHookOutput({
        hookSpecificOutput: { additionalContext: '' },
      }).getAdditionalContext(),
    ).toBe('');
  });

  // 【補足】切り詰めはエスケープの「後」に行われる（エスケープで文字数が増えても上限を超えない）ことを検証。
  it('escapes ampersands and angle brackets before capping the result', () => {
    const output = new UserPromptExpansionHookOutput({
      hookSpecificOutput: {
        additionalContext: `a&b<${'x'.repeat(
          MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH,
        )}`,
      },
    });

    const result = output.getAdditionalContext();

    expect(result).toHaveLength(
      MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH,
    );
    expect(result?.startsWith('a&amp;b&lt;')).toBe(true);
    expect(result).not.toContain('<');
  });

  // 【補足】次の 2 件: 末尾の `<` / `&` がエスケープで `&lt;` / `&amp;` になり上限をまたぐ場合、
  // 中途半端なエンティティ（例: `&l`）を残さず、エンティティごと切り落とすことを検証。
  it('does not leave a partial entity after truncation', () => {
    const output = new UserPromptExpansionHookOutput({
      hookSpecificOutput: {
        additionalContext:
          'x'.repeat(MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH - 1) +
          '<',
      },
    });

    const result = output.getAdditionalContext();

    expect(result).toBe(
      'x'.repeat(MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH - 1),
    );
  });

  it('does not leave a partial ampersand entity after truncation', () => {
    const output = new UserPromptExpansionHookOutput({
      hookSpecificOutput: {
        additionalContext:
          'x'.repeat(MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH - 2) +
          '&',
      },
    });

    const result = output.getAdditionalContext();

    expect(result).toBe(
      'x'.repeat(MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH - 2),
    );
  });
});

// 【補足】terminalSequence（例: '\x07' はベル、'\x1b]9;...\x07' は OSC 9 によるデスクトップ通知）の検証群。
// 出力オブジェクトにそのまま保持されること、全イベント種別のファクトリで保持されること、
// ブロック判定や実行停止判定には影響しないこと、未指定なら undefined であることを確認する。
describe('terminalSequence on HookOutput', () => {
  it('DefaultHookOutput preserves terminalSequence', () => {
    const output = new DefaultHookOutput({
      terminalSequence: '\x07',
    });
    expect(output.terminalSequence).toBe('\x07');
  });

  it('terminalSequence does not affect blocking decision', () => {
    const output = new DefaultHookOutput({
      terminalSequence: '\x1b]9;hello\x07',
      decision: 'allow',
    });
    expect(output.isBlockingDecision()).toBe(false);
    expect(output.shouldStopExecution()).toBe(false);
  });

  it('createHookOutput preserves terminalSequence for all event types', () => {
    const events = [
      HookEventName.PreToolUse,
      HookEventName.PostToolUse,
      HookEventName.Notification,
      HookEventName.Stop,
      HookEventName.PermissionRequest,
    ];
    for (const eventName of events) {
      const output = createHookOutput(eventName, {
        terminalSequence: '\x07',
      });
      expect(output.terminalSequence).toBe('\x07');
    }
  });

  it('terminalSequence defaults to undefined', () => {
    const output = new DefaultHookOutput({});
    expect(output.terminalSequence).toBeUndefined();
  });
});

// 【補足】isToolArtifactLike の検証群。外部フックの出力は信用できないため、metadata はプリミティブ値（文字列・
// 有限数・真偽値・null）のみ許可し、入れ子オブジェクトや NaN は拒否する。sizeBytes も負数・小数・
// 安全な整数範囲外のようにデーモン側のストアが捨ててしまう値は拒否することを確認する。
describe('isToolArtifactLike', () => {
  it('accepts primitive metadata values', () => {
    expect(
      isToolArtifactLike({
        title: 'Report',
        metadata: { label: 'daily', score: 1, pinned: true, optional: null },
      }),
    ).toBe(true);
  });

  it('rejects nested and non-finite metadata values', () => {
    expect(
      isToolArtifactLike({
        title: 'Report',
        metadata: { hints: { display: 'card' } },
      }),
    ).toBe(false);
    expect(
      isToolArtifactLike({
        title: 'Report',
        metadata: { score: Number.NaN },
      }),
    ).toBe(false);
  });

  it('rejects artifact sizes the daemon store would drop', () => {
    for (const sizeBytes of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        isToolArtifactLike({
          title: 'Report',
          sizeBytes,
        }),
      ).toBe(false);
    }
  });
});

// 【補足】isBlockingHookOutput の検証群。PreToolUse では hookSpecificOutput.permissionDecision が優先され
// （deny ならブロック、allow なら汎用 decision: deny より優先して非ブロック）、
// それ以外のイベントでは decision: 'block' のときだけブロックと判定することを確認する。
describe('isBlockingHookOutput', () => {
  it('blocks on a PreToolUse deny permission decision', () => {
    expect(
      isBlockingHookOutput('PreToolUse', {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
        },
      }),
    ).toBe(true);
  });

  it('lets a PreToolUse allow permission decision win over decision: deny', () => {
    expect(
      isBlockingHookOutput('PreToolUse', {
        decision: 'deny',
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
        },
      }),
    ).toBe(false);
  });

  it('blocks on decision: block for other events', () => {
    expect(isBlockingHookOutput('Stop', { decision: 'block' })).toBe(true);
  });

  it('does not block on an approving decision for other events', () => {
    expect(isBlockingHookOutput('Stop', { decision: 'approve' })).toBe(false);
  });
});
