/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  PermissionModes,
  rulesForToolName,
  type PermissionMode,
  type PermissionRules,
  type ToolCheckContext,
} from '../../permissions/manager/decision/index.js';
import { DONT_ASK_REJECT_MESSAGE } from '../../tools/tool-checkers/mode-layer.js';
import { checkInPermissionMode } from '../../test-utils/permission-mode.js';
import type { ToolPermissionReason } from '../../tools/tool-checkers/checker-reasons.js';
import type {
  HostToolChecker,
  ToolPermissionResult,
} from '../../tools/tool-checkers/rule-precedence.js';

// 【補足】このファイルの役割: 各権限モード（Yolo / AcceptEdits / DontAsk / Auto / Default）が、
// ツールチェッカーの返した「ask（ユーザーに確認したい）」をどう解決するかを検証する単体テスト。
// 前提となる設計:
//   - モードが変えられるのは ask だけ。deny（拒否）や allow（許可）はそのまま通す。
//   - ask の「理由（attribution）」によって、モードが上書きしてよいかが変わる
//     （安全性チェック・ワークスペース境界・ask ルール・フック・対話型ツールは簡単には自動許可しない）。
// checkInPermissionMode()（src/test-utils/permission-mode.ts）は、固定結果を返すチェッカーを
// 本物のモード定義（permission-manager.ts の createPermissionModes）に通すテスト用ラッパー。
// result.extra.decisionPoint / reason.decisionPoint は「どの分岐で決まったか」を表す識別子で、ログや監査に使われる。

// 【補足】指定モードの最小限の ToolCheckContext を作る。ルールは空、ツール名は 'T'。
function contextIn(
  mode: PermissionMode,
): ToolCheckContext<ToolPermissionReason> {
  const rules: PermissionRules = { allow: {}, deny: {}, ask: {} };
  return {
    mode,
    rules,
    cwd: '/repo',
    additionalDirectories: [],
    rulesForTool: rulesForToolName(rules, 'T'),
    toolUseId: 'tu-1',
  };
}

// 【補足】入力に関係なく常に同じ結果を返すダミーチェッカーを作る。
function returning(result: ToolPermissionResult): HostToolChecker {
  return { check: () => result };
}

// 【補足】以下はテストで使う代表的な ask/deny の固定結果（フィクスチャ）。attribution.type が「なぜ確認が必要か」を表す。
// plainAsk: 該当ルールがないだけの普通の確認（モードで自動解決してよい）。
const plainAsk: ToolPermissionResult = {
  kind: 'ask',
  reason: {
    message: 'Allow?',
    attribution: { type: 'other', reason: 'no rule' },
    decisionPoint: 'tool.no_rule.ask',
  },
};

// 【補足】safetyAsk: 安全性チェック（危険なパスなど）による確認。classifierApprovable: false は
// auto モードの分類器でも承認できないことを示す。
const safetyAsk: ToolPermissionResult = {
  kind: 'ask',
  reason: {
    message: 'Dangerous.',
    attribution: {
      type: 'safetyCheck',
      reason: 'dangerous path',
      classifierApprovable: false,
    },
  },
};

// 【補足】interactionAsk: ユーザーへの質問そのものが目的のツール（例: エージェントからの質問）。
// 確認を省略するとツールの意味がなくなるので、yolo でも ask のまま残す必要がある。
const interactionAsk: ToolPermissionResult = {
  kind: 'ask',
  reason: {
    message: 'The agent has a question for you.',
    attribution: { type: 'interaction', reason: 'the prompt is the tool' },
  },
};

// 【補足】boundaryAsk: ワークスペース外（blockedPath）へのアクセスによる確認。
const boundaryAsk: ToolPermissionResult = {
  kind: 'ask',
  reason: {
    message: 'Outside the workspace.',
    attribution: { type: 'other', reason: 'boundary' },
    blockedPath: '/etc/hosts',
  },
};

// 【補足】askRuleAsk: ユーザー設定の ask ルール（「ツール T は必ず確認」）による確認。
const askRuleAsk: ToolPermissionResult = {
  kind: 'ask',
  reason: {
    message: 'A rule says ask.',
    attribution: {
      type: 'rule',
      rule: {
        source: 'userSettings',
        ruleBehavior: 'ask',
        ruleValue: { toolName: 'T' },
      },
    },
  },
};

// 【補足】hookAsk: PreToolUse フック（ツール実行前に走るユーザー定義スクリプト）が確認を要求したケース。
const hookAsk: ToolPermissionResult = {
  kind: 'ask',
  reason: {
    message: 'A hook says ask.',
    attribution: { type: 'hook', hookName: 'PreToolUse' },
  },
};

// 【補足】denied: deny ルールによる拒否。どのモードでも覆らないことを確認するために使う。
const denied: ToolPermissionResult = {
  kind: 'deny',
  extra: { decisionPoint: 'tool.rule.deny' },
};

// 【補足】Yolo モード（確認なしで実行する）の検証: 普通の ask は allow に変わるが、deny と対話型ツールの ask は変えない。
describe('Yolo', () => {
  it('turns an ask into an allow', async () => {
    const result = await checkInPermissionMode(returning(plainAsk)).check(
      {},
      contextIn(PermissionModes.Yolo),
    );
    expect(result.kind).toBe('allow');
    expect(result.extra?.decisionPoint).toBe('mode.yolo.allow');
  });

  it('leaves a deny denied — a mode only resolves asks', async () => {
    const result = await checkInPermissionMode(returning(denied)).check(
      {},
      contextIn(PermissionModes.Yolo),
    );
    expect(result.kind).toBe('deny');
  });

  it('cannot skip a tool whose prompt is its purpose', async () => {
    const result = await checkInPermissionMode(returning(interactionAsk)).check(
      {},
      contextIn(PermissionModes.Yolo),
    );
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.decisionPoint).toBe('mode.needs_user.keep_ask');
    }
  });
});

// 【補足】AcceptEdits モード（ファイル編集を自動承認する）の検証。
// coveredByAcceptEdits: true は「このツールは編集系で、このモードの対象」という指定。
// 対象ツールの普通の ask だけ allow にし、対象外ツール・フック・安全性/境界/ask ルールによる ask は確認を残す。
describe('AcceptEdits', () => {
  it('allows a plain ask from a tool it covers', async () => {
    const result = await checkInPermissionMode(returning(plainAsk), {
      coveredByAcceptEdits: true,
    }).check({}, contextIn(PermissionModes.AcceptEdits));
    expect(result.kind).toBe('allow');
    expect(result.extra?.decisionPoint).toBe('mode.accept_edits.allow');
  });

  it('keeps the prompt for a tool the mode does not cover', async () => {
    // acceptEdits is a narrow capability: an ask from a tool it does not
    // cover (MCP passthrough, Bash, Agent) stays visible to the user.
    // acceptEdits は適用範囲の狭い機能。対象外のツール（MCP のパススルー、Bash、Agent）からの ask は
    // ユーザーに見える形（確認ダイアログ）で残す。
    const result = await checkInPermissionMode(returning(plainAsk)).check(
      {},
      contextIn(PermissionModes.AcceptEdits),
    );
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.decisionPoint).toBe(
        'mode.accept_edits.ineligible.keep_ask',
      );
    }
  });

  it('keeps the prompt for a hook ask, even on a tool it covers', async () => {
    const result = await checkInPermissionMode(returning(hookAsk), {
      coveredByAcceptEdits: true,
    }).check({}, contextIn(PermissionModes.AcceptEdits));
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.decisionPoint).toBe(
        'mode.accept_edits.ineligible.keep_ask',
      );
    }
  });

  it('does not overrule a safety objection, a boundary, or an ask rule', async () => {
    for (const ask of [safetyAsk, boundaryAsk, askRuleAsk]) {
      const result = await checkInPermissionMode(returning(ask), {
        coveredByAcceptEdits: true,
      }).check({}, contextIn(PermissionModes.AcceptEdits));
      expect(result.kind).toBe('ask');
      if (result.kind === 'ask') {
        expect(result.reason.decisionPoint).toBe(
          'mode.safety_objection.keep_ask',
        );
      }
    }
  });

  it('leaves a deny denied', async () => {
    const result = await checkInPermissionMode(returning(denied)).check(
      {},
      contextIn(PermissionModes.AcceptEdits),
    );
    expect(result.kind).toBe('deny');
  });
});

// 【補足】DontAsk モード（確認を出さない）の検証: ask は一律 deny に変わり、拒否理由に
// DONT_ASK_REJECT_MESSAGE と「モードによる拒否」という attribution が付く。対話型ツールも例外ではない。
// 非対話実行（CI など）でダイアログ待ちのまま止まらないようにするためのモード。
describe('DontAsk', () => {
  it('refuses instead of prompting', async () => {
    const result = await checkInPermissionMode(returning(plainAsk)).check(
      {},
      contextIn(PermissionModes.DontAsk),
    );
    expect(result.kind).toBe('deny');
    expect(result.extra?.denialReason?.message).toBe(DONT_ASK_REJECT_MESSAGE);
    expect(result.extra?.denialReason?.attribution).toEqual({
      type: 'mode',
      mode: PermissionModes.DontAsk,
    });
  });

  it('refuses even a tool whose prompt is its purpose — dontAsk never prompts', async () => {
    const result = await checkInPermissionMode(returning(interactionAsk)).check(
      {},
      contextIn(PermissionModes.DontAsk),
    );
    expect(result.kind).toBe('deny');
  });
});

// 【補足】Auto モード（分類器 = autoClassifier に判断を任せる）の検証。
// ask は分類器の classify() に 1 回だけ渡され、その結果が最終判定になる。
// 分類器が無い場合は、確認を出す代わりに deny する（auto を選んだユーザーはダイアログを想定していないため）。
describe('Auto', () => {
  it('hands the ask to the classifier', async () => {
    const classify = vi.fn(async () => ({ kind: 'allow' }) as const);
    const result = await checkInPermissionMode(returning(plainAsk), {
      autoClassifier: { classify },
      coveredByAcceptEdits: true,
    }).check({}, contextIn(PermissionModes.Auto));
    // 【補足】classify の引数: (ツール情報, 入力, チェック文脈, 元の ask 結果, agentId, signal)。
    // agentId と signal はこのテストでは未指定なので undefined。
    expect(classify).toHaveBeenCalledExactlyOnceWith(
      { toolName: 'TestTool' },
      {},
      expect.any(Object),
      plainAsk,
      undefined,
      undefined,
    );
    expect(result.kind).toBe('allow');
  });

  it('refuses rather than prompting when no classifier is available', async () => {
    const result = await checkInPermissionMode(returning(plainAsk)).check(
      {},
      contextIn(PermissionModes.Auto),
    );
    expect(result.kind).toBe('deny');
    expect(result.extra?.decisionPoint).toBe('mode.auto_unavailable.deny');
  });
});

// 【補足】Default モードの検証: ask はそのまま（ユーザー確認）。
// ただし AcceptEdits の対象ツールなら、確認ダイアログに「このセッションを AcceptEdits モードに切り替える」
// 提案（suggestions の setMode）を付ける。allow はそのまま通す。
describe('Default', () => {
  it('leaves the prompt alone', async () => {
    const result = await checkInPermissionMode(returning(plainAsk)).check(
      {},
      contextIn(PermissionModes.Default),
    );
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.decisionPoint).toBe('tool.no_rule.ask');
      expect(result.suggestions).toBeUndefined();
    }
  });

  it('offers the AcceptEdits shortcut only for tools it covers', async () => {
    const covered = await checkInPermissionMode(returning(plainAsk), {
      coveredByAcceptEdits: true,
    }).check({}, contextIn(PermissionModes.Default));
    expect(covered.kind).toBe('ask');
    if (covered.kind === 'ask') {
      expect(covered.suggestions).toEqual([
        {
          type: 'setMode',
          destination: 'session',
          mode: PermissionModes.AcceptEdits,
        },
      ]);
    }
  });

  it('passes an allow through untouched', async () => {
    const result = await checkInPermissionMode(
      returning({ kind: 'allow' }),
    ).check({}, contextIn(PermissionModes.Default));
    expect(result.kind).toBe('allow');
  });
});

// 【補足】bypassImmuneAsk: ホームディレクトリ（~）の rm のような致命的な削除操作による安全性チェック。
// bypassImmune: true は「yolo でもバイパスできない」印。一方 classifierApprovable: true なので auto の分類器には判断させてよい。
const bypassImmuneAsk: ToolPermissionResult = {
  kind: 'ask',
  reason: {
    message: "Dangerous rm operation detected: '~'",
    attribution: {
      type: 'safetyCheck',
      reason: 'Dangerous rm operation on critical path: ~',
      safetyCheckKind: 'dangerousRemoval',
      classifierApprovable: true,
      bypassImmune: true,
    },
    decisionPoint: 'shell.dangerous_removal.ask',
  },
  suggestions: [],
};

// 【補足】bypassImmune の扱いの検証: yolo では ask のまま残り（mode.bypass_immune.keep_ask）、
// 普通の安全性チェックは yolo で allow、auto では他の安全性チェックと同様に分類器へ回される。
describe('Yolo and a bypass-immune ask', () => {
  it('keeps a catastrophic-removal ask as a prompt', async () => {
    const result = await checkInPermissionMode(
      returning(bypassImmuneAsk),
    ).check({}, contextIn(PermissionModes.Yolo));
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.decisionPoint).toBe('mode.bypass_immune.keep_ask');
      expect(result.suggestions).toEqual([]);
    }
  });

  it('still waves an ordinary safety check through', async () => {
    const result = await checkInPermissionMode(returning(safetyAsk)).check(
      {},
      contextIn(PermissionModes.Yolo),
    );
    expect(result.kind).toBe('allow');
    expect(result.extra?.decisionPoint).toBe('mode.yolo.allow');
  });

  it('routes the same ask to the classifier under Auto, as any safety check', async () => {
    const classify = vi.fn(async () => ({
      kind: 'allow' as const,
      extra: { decisionPoint: 'mode.auto_classifier.allow' },
    }));
    const result = await checkInPermissionMode(returning(bypassImmuneAsk), {
      autoClassifier: { classify },
    }).check({}, contextIn(PermissionModes.Auto));
    expect(classify).toHaveBeenCalledTimes(1);
    expect(result.kind).toBe('allow');
  });
});

// 【補足】「この呼び出しは編集扱い（acceptEditsEligible）」の判定は、チェッカーが返す extra からのみ取り、
// ツール入力（input）にある同名フラグは無視することを検証する。
// 入力はモデルが自由に作れるので、入力のフラグを信じるとモデルが自分で確認を回避できてしまう（セキュリティ上の理由）。
// また、eligible でも安全性・ルール・境界・フックによる ask は抑止できないことを it.each で確認する。
describe('per-invocation edit eligibility', () => {
  it('consumes only checker eligibility, not an input flag', async () => {
    const eligible = checkInPermissionMode(
      returning({ ...plainAsk, extra: { acceptEditsEligible: true } }),
    );
    expect(
      (await eligible.check({}, contextIn(PermissionModes.AcceptEdits))).kind,
    ).toBe('allow');
    expect(
      (await eligible.check({}, contextIn(PermissionModes.Default))).kind,
    ).toBe('ask');
    const normal = checkInPermissionMode(returning(plainAsk));
    expect(
      (
        await normal.check(
          { acceptEditsEligible: true },
          contextIn(PermissionModes.AcceptEdits),
        )
      ).kind,
    ).toBe('ask');
  });
  it.each([safetyAsk, boundaryAsk, askRuleAsk, hookAsk])(
    'cannot suppress a safety, rule, boundary or Hook objection',
    async (objection) => {
      const checker = checkInPermissionMode(
        returning({ ...objection, extra: { acceptEditsEligible: true } }),
      );
      expect(
        (await checker.check({}, contextIn(PermissionModes.AcceptEdits))).kind,
      ).toBe('ask');
    },
  );
});
