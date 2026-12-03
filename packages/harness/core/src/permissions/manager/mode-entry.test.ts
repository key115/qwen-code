/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionManager } from './permission-manager.js';
import { AutoClassifier } from '../permission-modes/auto/auto-classifier.js';
import { LlmAutoJudge } from '../permission-modes/auto/auto-judge.js';
import { createEmptyToolLookup } from '../permission-modes/auto/classifier.js';
import { createEagerMcpToolChecker } from '../config-checker-deps.js';
import { createUserMessage } from '../../protocol/transcript/conversions.js';
import type { SessionMcpManager } from '../../mcp/sessionMcpManager/sessionMcpManager.js';
import type { LazyMcpToolEntry } from '../../mcp/sessionMcpManager/types.js';
import type { SessionPermissionManager } from './session-permission-manager.js';
import type { AskHandleResult, PermissionMode } from './decision/index.js';

// 【補足】このファイルの役割: MCP ツール（外部 MCP サーバーが提供するツール）の権限判定が、
// どの登録経路・どの権限モードでも「モード判定（PermissionMode.resolve）をちょうど 1 回だけ通る」ことを検証する結合寄りのテスト。
// MCP ツールの経路は 3 種類:
//   - injected:   SessionMcpManager がセッションに注入したツール
//   - registered: PermissionManager.registerChecker() で事前登録したチェッカーを持つツール
//   - lazy:       遅延発見ツール。モデルは 'mcp_call' という汎用ツール経由で { toolName, arguments } を渡して呼ぶ
// 権限モード: default（毎回確認）/ auto（LLM 判定器が自動判断）/ yolo（全部許可）/
//   dontAsk（確認せず拒否）/ acceptEdits（編集系だけ自動許可、それ以外は確認）。
// 二重にモード判定されると、auto モードで LLM 判定が二重に走る（コスト増・結果の食い違い）などの不具合になるため、それを防ぐ回帰テスト。

// 【補足】auto モードの判定方式を設定ファイルに依存せず常に 'llm'（LLM 判定器）に固定するサブクラス。
// readJevSettings() は AutoClassifier の protected フック（Java のテンプレートメソッドパターンに近い）。
class LlmClassifier extends AutoClassifier {
  protected override readJevSettings() {
    return { classifier: 'llm' as const };
  }
}
// 【補足】PermissionManager の初期化後に autoClassifier を上の LlmClassifier に差し替えるテスト用サブクラス。
class Manager extends PermissionManager {
  override initialize() {
    super.initialize();
    this.autoClassifier = new LlmClassifier();
  }
}

const name = 'mcp__files__inspect';
const identity = { serverName: 'files', toolName: 'inspect' };
// 【補足】各テストで作ったセッション/マネージャーを記録し、afterEach で必ず dispose（後始末）する。
// dispose しないとリスナーやタイマーが残り、テスト間で状態が漏れる恐れがある。
const sessions: SessionPermissionManager[] = [];
const managers: Manager[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.dispose();
  for (const manager of managers.splice(0)) await manager.dispose();
});

// 【補足】指定した MCP 経路（entry）と権限モード（mode）でセッション権限マネージャーを組み立てるヘルパー。
// 戻り値:
//   session: テスト対象の SessionPermissionManager
//   invoke:  LLM 判定器が呼ぶモデル呼び出しのモック（既定は「ブロック不要 = 安全」を返す）
//   ask:     ユーザー確認ダイアログ（AskHandler）のモック（既定は「拒否された」を返す）
//   resolve: 選んだモードの resolve() へのスパイ（呼び出し回数を数えるため。vi.spyOn は本物の処理を残したまま監視する）
function setup(
  entry: 'injected' | 'registered' | 'lazy',
  mode: PermissionMode,
) {
  const manager = new Manager();
  manager.initialize();
  managers.push(manager);
  const invoke = vi.fn(async () => ({ shouldBlock: false, reason: 'safe' }));
  // Only tool discovery is simulated; checker, Permission, View and LLM Judge are real.
  // ツールの発見（discovery）だけを模擬し、チェッカー・Permission・View・LLM 判定器は本物を使う。
  const tool = {
    ...identity,
    qualifiedName: name,
    tool: {},
  } as LazyMcpToolEntry;
  // 【補足】SessionMcpManager の必要なメソッドだけを持つ偽オブジェクト。
  // `as unknown as X` は型を強制変換する TypeScript の書き方（Java の無理やりなキャストに相当、実行時チェックはない）。
  const mcp = {
    getInjectedMcpTools: () => ({ tools: entry === 'injected' ? [tool] : [] }),
    getLazyDiscoveredMcpToolByQualifiedName: () => tool,
    onToolListChange: () => () => {},
  } as unknown as SessionMcpManager;
  if (entry === 'registered') {
    manager.registerChecker(name, createEagerMcpToolChecker(identity));
  }
  const session = manager.createSessionPermissionManager({
    getSessionId: () => 'mode-entry',
    getWorkingDir: () => '/repo',
    flagSettings: {
      initialMode: mode,
      rules: { allow: {}, deny: {}, ask: {} },
      additionalDirectories: [],
    },
    sessionMcpManager: mcp,
    createMcpToolChecker: (entry) => createEagerMcpToolChecker(entry),
    createSessionJudges: () => ({ llm: new LlmAutoJudge(invoke) }),
    // 【補足】LLM 判定器に渡す会話履歴の取得元。親セッションの履歴には 'parent-only' という目印を入れておき、
    // 子エージェント（サブエージェント）の判定で誤って親の履歴が使われていないかを後で確認する。
    classifierInputs: {
      getMessages: () => [createUserMessage('parent-only')],
      getToolLookup: createEmptyToolLookup,
    },
  });
  sessions.push(session);
  const ask = vi.fn(
    async (): Promise<AskHandleResult> => ({ kind: 'rejected' }),
  );
  session.setAskHandler(ask);
  const resolve = vi.spyOn(manager.getModes()[mode], 'resolve');
  return { session, invoke, ask, resolve };
}

// 【補足】describe.each / it.each は同じテストを引数を変えて繰り返すパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
// '%s' にはそれぞれの値が埋め込まれてテスト名になる。ここでは 3 経路 × 5 モードの組み合わせを網羅する。
describe.each(['injected', 'registered', 'lazy'] as const)(
  '%s MCP mode entry',
  (entry) => {
    // 【補足】各モードで期待する結果:
    //   auto / yolo → allow（auto は LLM 判定器が「安全」と答えるため）
    //   default / acceptEdits → ユーザー確認が 1 回出て、モックが拒否するので deny
    //   dontAsk → 確認を出さずに deny
    // さらに auto のときは、LLM に渡った履歴が子エージェントのもの（'child-only'）で、親（'parent-only'）を含まないことを確認する。
    it.each(['default', 'auto', 'yolo', 'dontAsk', 'acceptEdits'] as const)(
      '%s goes through Permission exactly once',
      async (mode) => {
        const { session, invoke, ask, resolve } = setup(entry, mode);
        const decision = await session.check(
          {
            toolName: entry === 'lazy' ? 'mcp_call' : name,
            input: entry === 'lazy' ? { toolName: name, arguments: {} } : {},
            toolUseId: 'mcp-1',
            agentId: 'child',
          },
          { messages: [createUserMessage('child-only')] },
        );
        expect(decision.kind).toBe(
          mode === 'auto' || mode === 'yolo' ? 'allow' : 'deny',
        );
        expect(resolve).toHaveBeenCalledOnce();
        expect(ask).toHaveBeenCalledTimes(
          mode === 'default' || mode === 'acceptEdits' ? 1 : 0,
        );
        if (mode === 'auto') {
          expect(invoke).toHaveBeenCalledOnce();
          expect(JSON.stringify(invoke.mock.calls)).toContain('child-only');
          expect(JSON.stringify(invoke.mock.calls)).not.toContain(
            'parent-only',
          );
        } else {
          expect(invoke).not.toHaveBeenCalled();
        }
      },
    );

    // 【補足】auto モードで LLM 判定器が失敗（'offline' で例外）した場合、手動確認（ask）にフォールバックする。
    // ユーザーが承認した後に auto 判定をもう一度走らせないことを検証する。
    // amended=true は「ユーザーが承認時に入力を書き換えた」ケース。入力が変わっても再判定しない。
    // callsAtApproval で承認時点の invoke 呼び出し回数を記録し、最終的な回数がそれから増えていないことで確かめる。
    it.each([false, true])(
      'does not repeat Auto after manual fallback (amended=%s)',
      async (amended) => {
        const { session, invoke, ask, resolve } = setup(entry, 'auto');
        invoke.mockRejectedValue(new Error('offline'));
        let callsAtApproval = 0;
        const input = entry === 'lazy' ? { toolName: name, arguments: {} } : {};
        ask.mockImplementation(async () => {
          callsAtApproval = invoke.mock.calls.length;
          return {
            kind: 'approved',
            ...(amended ? { input: { ...input } } : {}),
          };
        });
        const result = await session.check({
          toolName: entry === 'lazy' ? 'mcp_call' : name,
          input,
          toolUseId: 'fallback-approval',
          agentId: 'child',
        });
        expect(result.kind).toBe('allow');
        expect(ask).toHaveBeenCalledOnce();
        expect(resolve).toHaveBeenCalledOnce();
        expect(callsAtApproval).toBeGreaterThan(0);
        expect(invoke).toHaveBeenCalledTimes(callsAtApproval);
      },
    );

    // 【補足】セッションの deny ルールに該当するツールは、モード判定より前に拒否されることを検証。
    // resolve・LLM 判定・確認ダイアログのどれも呼ばれない（明示的な拒否が最優先）。
    it('keeps explicit denials ahead of mode resolution', async () => {
      const { session, invoke, ask, resolve } = setup(entry, 'auto');
      session.setRules({ allow: {}, deny: { session: [name] }, ask: {} });
      const decision = await session.check({
        toolName: name,
        input: {},
        toolUseId: 'denied',
      });
      expect(decision.kind).toBe('deny');
      expect(resolve).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
      expect(ask).not.toHaveBeenCalled();
    });
  },
);
