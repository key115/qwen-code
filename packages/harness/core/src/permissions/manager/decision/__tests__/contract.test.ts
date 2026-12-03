/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 模块对外契约的回归测试网。
 *
 * 这些用例覆盖的是契约用文字承诺下的保证——三选一的判定、失败时的方向、什么东西
 * 会送达 ask handler、重跑通道、单次调用覆盖的隔离性。每一条断言都是宿主能够
 * 观察到的行为。
 *
 * 注意：本文件通过公开的 SessionPermissionManager 判定入口驱动，
 * 只断言宿主可观察的行为。
 *
 * 日本語
 * モジュールが外部に約束する契約（contract）の回帰テスト網。
 *
 * これらのケースは、契約として文書で約束された保証を網羅する: 三択（allow / deny / ask）の判定、失敗時に
 * どちらへ倒すか、何が ask handler に届くか、再実行（re-run）の経路、1 回の呼び出し単位の上書き（override）の隔離性。
 * どのアサーションも、ホスト（権限モジュールの利用側）が観測できる振る舞いである。
 *
 * 注意: このファイルは公開されている SessionPermissionManager の判定入口から駆動し、
 * ホストが観測できる振る舞いだけをアサートする。
 *
 * 【補足】このファイルの役割: 権限判定エンジン（permissions/manager/decision/ と session-permission-manager.ts）の
 * 「外から見た約束事」を固定するテスト。主な用語:
 *   - toolCheck: ツールごとのチェッカー（toolCheckerMap）による一次判定（allow / deny / ask）
 *   - ask handler: ask のときユーザー等に尋ねる関数（askHandler）。結果の settlement は approved / rejected / aborted
 *   - decidedBy: 最終判定を決めた段階（toolCheck / ask / mode など）
 *   - history: ask の待機中に設定変更などで再チェックした判定の履歴
 *   - fail-closed: 例外や想定外の状況では安全側（deny）に倒す方針
 * 判定理由の型は簡単のため { note: string } で代用している。
 */

import { describe, expect, it } from 'vitest';
import {
  checkWithOverride,
  createIsolatedPermissionSession,
} from '../../../../test-utils/config.js';
import type { SessionPermissionManager } from '../../session-permission-manager.js';
import {
  PERMISSION_MODES,
  PermissionModes,
  getLegacyToolNames,
  normalizeLegacyToolName,
  normalizePermissionMode,
  isDefaultMode,
  isAcceptEditsMode,
  isAutoMode,
  isDontAskMode,
  isYoloMode,
  permissionRuleValueFromString,
  rulesForToolName,
} from '../index.js';
import {
  UnregisteredToolError,
} from '../../session-permission-manager.js';
import type {
  AskHandleContext,
  AskHandleResult,
  CheckPermissionOptions,
  PermissionDecision,
  PermissionOptions,
  PermissionRequest,
  PermissionRules,
  PreToolUseHookVerdict,
  ToolCheckContext,
  ToolCheckResult,
  ToolPermissionChecker,
} from '../index.js';
import type { ToolPermissionReason } from '../../../../tools/tool-checkers/checker-reasons.js';

// 【補足】テスト用の判定理由の型（本番の ToolPermissionReason の代わり）。
type Reason = { note: string };

// 【補足】テスト用の権限モジュール型。SessionPermissionManager から check / setAskHandler を除き（Omit）、
// override 付きの check と、テスト用 Reason 型を受け取る setAskHandler を定義し直したもの。
type ContractModule = Omit<
  SessionPermissionManager,
  'check' | 'setAskHandler'
> & {
  check(
    request: PermissionRequest,
    override?: CheckPermissionOptions<Reason>,
  ): Promise<PermissionDecision<Reason>>;
  setAskHandler(
    handler:
      | ((ctx: AskHandleContext<Reason, unknown, unknown>) => Promise<AskHandleResult>)
      | undefined,
  ): void;
};

// 【補足】隔離された権限セッションを Proxy で包み、check だけを checkWithOverride（override 付きチェック）に差し替える。
// 他のメソッドは元オブジェクトに this を束縛して返す（override-merge.test.ts と同じ仕組み）。
function createContractModule(
  options: PermissionOptions<Reason>,
): ContractModule {
  const session = createIsolatedPermissionSession(
    options as unknown as PermissionOptions<ToolPermissionReason>,
  );
  return new Proxy(session, {
    get(target, property, receiver) {
      if (property === 'check') {
        return (request: PermissionRequest, override?: CheckPermissionOptions<Reason>) =>
          checkWithOverride(
            target,
            request,
            override as CheckPermissionOptions<ToolPermissionReason> | undefined,
          ) as unknown as Promise<PermissionDecision<Reason>>;
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as ContractModule;
}

const emptyRules = (): PermissionRules => ({ allow: {}, deny: {}, ask: {} });

// 【補足】既定のオプション: Default モード・空ルール・/repo・チェッカー未登録・askHandler なし。
const baseOptions = (): PermissionOptions<Reason> => ({
  permissionMode: 'default',
  rules: emptyRules(),
  cwd: '/repo',
  additionalDirectories: [],
  toolCheckerMap: new Map(),
  askHandler: undefined,
});

// 【補足】テスト中に観測した値（コンテキスト・ask のコンテキスト・再実行結果など）を入れておく箱。
type Capture = {
  ctx?: ToolCheckContext<Reason>;
  askCtx?: AskHandleContext<Reason, unknown, unknown>;
  handleResult: AskHandleResult;
  reRuns: Array<ToolCheckResult<Reason>>;
};

// 【補足】baseOptions に overrides を重ねて権限モジュールを作るヘルパー。capture も一緒に返す。
function build(
  overrides: Partial<PermissionOptions<Reason>> = {},
): {
  module: ContractModule;
  capture: Capture;
} {
  const capture: Capture = { handleResult: { kind: 'approved' }, reRuns: [] };
  const module = createContractModule({
    ...baseOptions(),
    ...overrides,
  });
  return { module, capture };
}

// 【補足】関数 1 つからツール権限チェッカーを作るヘルパー。
function checker(
  impl: (
    input: Record<string, unknown>,
    ctx: ToolCheckContext<Reason>,
  ) => ToolCheckResult<Reason> | Promise<ToolCheckResult<Reason>>,
): ToolPermissionChecker<Reason> {
  return { check: impl };
}

// 【補足】ツール 'T' の権限リクエストを作るヘルパー。
function req(toolUseId: string) {
  return { toolName: 'T', input: { a: 1 }, toolUseId };
}

// ---------------------------------------------------------------------------

// 【補足】ツールチェッカーの一次判定（allow / deny / 未登録 / 例外）がそのまま最終判定になるケース。
describe('tool check verdicts', () => {
  // 【補足】allow なら即決着。decidedBy は toolCheck、履歴は空。
  it('allow settles immediately, decidedBy toolCheck', async () => {
    const { module } = build({
      toolCheckerMap: new Map([['T', checker(() => ({ kind: 'allow' }))]]),
    });
    const d = await module.check(req('tu-1'));
    expect(d.kind).toBe('allow');
    expect(d.decidedBy).toBe('toolCheck');
    expect(d.history).toEqual([]);
    expect(d.toolCheck).toEqual({ kind: 'allow' });
  });

  // 【補足】deny も即決着。ask を経ていないので settlement（ask の決着方法）は無い。
  it('deny settles immediately', async () => {
    const { module } = build({
      toolCheckerMap: new Map([['T', checker(() => ({ kind: 'deny' }))]]),
    });
    const d = await module.check(req('tu-1'));
    expect(d.kind).toBe('deny');
    expect(d.decidedBy).toBe('toolCheck');
    // 没跑 ask，就没有落定方式可言。
    // （ask を実行していないので、決着方法というもの自体が無い）
    expect(d.settlement).toBeUndefined();
  });

  it('unregistered tool throws UnregisteredToolError for the host to decide', async () => {
    // 组件不为装配遗漏背拒绝的锅：抛出去，宿主自行兜底（如默认放行，
    // 对齐重构前老管线的 fallthrough）。
    // （コンポーネントは組み立て漏れの責任を「拒否」という形で負わない。例外を投げ、ホストが自分で
    // 後始末する（例えば既定で許可する。リファクタリング前の旧パイプラインの素通り（fallthrough）に合わせる））
    // 【補足】チェッカーが登録されていないツールは UnregisteredToolError を投げる。
    const { module } = build();
    await expect(module.check(req('tu-1'))).rejects.toThrow(
      UnregisteredToolError,
    );
  });

  // 【補足】チェッカーが例外を投げたら deny（fail-closed: 安全側に倒す）。
  it('a throwing checker is denied (fail-closed)', async () => {
    const { module } = build({
      toolCheckerMap: new Map([
        ['T', checker(() => { throw new Error('boom'); })],
      ]),
    });
    const d = await module.check(req('tu-1'));
    expect(d.kind).toBe('deny');
  });
});

// ---------------------------------------------------------------------------

// 【補足】一次判定が ask のとき、ask handler の結果（settlement）がどう最終判定になるか。
describe('ask settlement', () => {
  // 【補足】approved → allow。理由（reason）と提案（suggestions）は最初のチェックのものが引き継がれる。
  it('approved → allow with first-check reason and suggestions', async () => {
    const { module, capture } = build({
      toolCheckerMap: new Map([
        [
          'T',
          checker(() => ({
            kind: 'ask',
            reason: { note: 'confirm please' },
            suggestions: ['always'],
          })),
        ],
      ]),
      askHandler: async (ctx) => {
        capture.askCtx = ctx;
        return { kind: 'approved' };
      },
    });
    const d = await module.check(req('tu-1'));
    expect(d.kind).toBe('allow');
    expect(d.decidedBy).toBe('ask');
    expect(d.settlement).toBe('approved');
    expect(d.reason).toEqual({ note: 'confirm please' });
    expect(d.suggestions).toEqual(['always']);
    expect(d.history).toEqual([]);
  });

  // 【補足】rejected（ユーザーが拒否）→ deny。
  it('rejected → deny', async () => {
    const { module } = build({
      toolCheckerMap: new Map([
        ['T', checker(() => ({ kind: 'ask', reason: { note: 'x' } }))],
      ]),
      askHandler: async () => ({ kind: 'rejected' }),
    });
    const d = await module.check(req('tu-1'));
    expect(d.kind).toBe('deny');
    expect(d.decidedBy).toBe('ask');
    expect(d.settlement).toBe('rejected');
  });

  // 【補足】aborted（中断）→ deny。settlement で中断だったことが区別できる。
  it('aborted → deny', async () => {
    const { module } = build({
      toolCheckerMap: new Map([
        ['T', checker(() => ({ kind: 'ask', reason: { note: 'x' } }))],
      ]),
      askHandler: async () => ({ kind: 'aborted' }),
    });
    const d = await module.check(req('tu-1'));
    expect(d.kind).toBe('deny');
    expect(d.settlement).toBe('aborted');
  });

  // 【補足】理由付きの拒否は、その文言が denialMessage（モデルに伝える拒否理由）になる。
  it('a reasoned rejection carries its wording as denialMessage', async () => {
    const { module } = build({
      toolCheckerMap: new Map([
        ['T', checker(() => ({ kind: 'ask', reason: { note: 'x' } }))],
      ]),
      askHandler: async () => ({ kind: 'rejected', reason: 'nope' }),
    });
    const d = await module.check(req('tu-1'));
    expect(d.kind).toBe('deny');
    expect(d.denialMessage).toBe('nope');
    // The check's ask copy is still there; the refusal wording is additive.
    // （チェックの ask の文言はそのまま残る。拒否の文言は追加されるだけ）
    expect(d.reason).toEqual({ note: 'x' });
  });

  // 【補足】理由なしの拒否・中断・空文字の理由では denialMessage は設定されない。
  it('a bare rejection and an abort leave denialMessage unset', async () => {
    const { module: bare } = build({
      toolCheckerMap: new Map([
        ['T', checker(() => ({ kind: 'ask', reason: { note: 'x' } }))],
      ]),
      askHandler: async () => ({ kind: 'rejected' }),
    });
    expect(
      (await bare.check(req('tu-1'))).denialMessage,
    ).toBeUndefined();

    const { module: aborted } = build({
      toolCheckerMap: new Map([
        ['T', checker(() => ({ kind: 'ask', reason: { note: 'x' } }))],
      ]),
      askHandler: async () => ({ kind: 'aborted' }),
    });
    expect(
      (await aborted.check(req('tu-2'))).denialMessage,
    ).toBeUndefined();

    // An empty-string reason counts as no wording: denialMessage stays unset.
    // （空文字の理由は文言なしと同じ扱い: denialMessage は未設定のまま）
    const { module: emptyReason } = build({
      toolCheckerMap: new Map([
        ['T', checker(() => ({ kind: 'ask', reason: { note: 'x' } }))],
      ]),
      askHandler: async () => ({ kind: 'rejected', reason: '' }),
    });
    expect(
      (await emptyReason.check(req('tu-3'))).denialMessage,
    ).toBeUndefined();
  });

  it('settlement tells a bare rejection from an abort', async () => {
    // 上一条证明了这两者在 denialMessage 上同形；宿主要区分只能靠 settlement。
    // （前のテストで、この 2 つは denialMessage では同じ形になると示した。ホストが区別するには settlement に頼るしかない）
    const askOnly = (result: AskHandleResult) =>
      build({
        toolCheckerMap: new Map([
          ['T', checker(() => ({ kind: 'ask', reason: { note: 'x' } }))],
        ]),
        askHandler: async () => result,
      }).module;

    const bare = await askOnly({ kind: 'rejected' }).check(req('tu-1'));
    expect(bare.settlement).toBe('rejected');
    expect(bare.denialMessage).toBeUndefined();

    const aborted = await askOnly({ kind: 'aborted' }).check(req('tu-2'));
    expect(aborted.settlement).toBe('aborted');
    expect(aborted.denialMessage).toBeUndefined();

    const reasoned = await askOnly({ kind: 'rejected', reason: 'nope' }).check(
      req('tu-3'),
    );
    expect(reasoned.settlement).toBe('rejected');
    expect(reasoned.denialMessage).toBe('nope');
  });

  // 【補足】askHandler が無ければ ask は deny になる（尋ねる相手がいない＝安全側）。
  it('no askHandler → ask is denied (fail-closed)', async () => {
    const { module } = build({
      toolCheckerMap: new Map([
        ['T', checker(() => ({ kind: 'ask', reason: { note: 'x' } }))],
      ]),
    });
    const d = await module.check(req('tu-1'));
    expect(d.kind).toBe('deny');
    expect(d.decidedBy).toBe('ask');
    // 没人可问：decidedBy 是 ask 却没有 settlement，只有这一种解释。
    // （尋ねる相手がいない: decidedBy が ask なのに settlement が無いのは、この場合だけ）
    expect(d.settlement).toBeUndefined();
  });

  // 【補足】askHandler が例外を投げたら、拒否ではなく中断（aborted）扱い。
  it('a throwing handler counts as aborted, not rejected', async () => {
    const { module } = build({
      toolCheckerMap: new Map([
        ['T', checker(() => ({ kind: 'ask', reason: { note: 'x' } }))],
      ]),
      askHandler: async () => { throw new Error('handler crash'); },
    });
    const d = await module.check(req('tu-1'));
    expect(d.kind).toBe('deny');
    expect(d.decidedBy).toBe('ask');
    expect(d.settlement).toBe('aborted');
  });

  // 【補足】ask handler には、最初のチェック結果（理由・提案）、ツール名、入力、再チェック結果の購読口（onToolCheckResult）が渡される。
  it('handler receives the first result and the channel', async () => {
    const { module, capture } = build({
      toolCheckerMap: new Map([
        [
          'T',
          checker((input, _ctx) => ({
            kind: 'ask',
            reason: { note: `for ${input['a']}` },
            suggestions: ['s1'],
          })),
        ],
      ]),
      askHandler: async (ctx) => {
        capture.askCtx = ctx;
        return { kind: 'approved' };
      },
    });
    await module.check(req('tu-1'));
    expect(capture.askCtx?.toolCheckResult).toEqual({
      kind: 'ask',
      reason: { note: 'for 1' },
      suggestions: ['s1'],
    });
    expect(capture.askCtx?.toolName).toBe('T');
    expect(capture.askCtx?.input).toEqual({ a: 1 });
    expect(typeof capture.askCtx?.onToolCheckResult).toBe('function');
  });
});

// ---------------------------------------------------------------------------

// 【補足】ask の待機中に設定（ルール等）が変わったら、ツールチェックを再実行して結果を ask handler に届ける仕組み（再実行の経路）。
// 例: 別の確認で「常に許可」が選ばれルールが増えたら、待機中の確認も自動で決着できるようにするため。
describe('config-change re-runs', () => {
  // 【補足】待機中に setRules（merge: true）すると再チェックが 1 回走り、結果が購読者に届き、最終判定の history にも残る。
  it('setRules while ask is pending re-runs the check and delivers to the channel', async () => {
    const verdict: ToolCheckResult<Reason> = {
      kind: 'ask',
      reason: { note: 'first' },
    };
    const { module, capture } = build({
      toolCheckerMap: new Map([['T', checker(() => verdict)]]),
      askHandler: async (ctx) => {
        capture.askCtx = ctx;
        const off = ctx.onToolCheckResult((r) => {
          capture.reRuns.push(r);
        });
        // Simulate the host double-writing inside the handler: change the
        // rules, which must re-run the check and deliver a new result.
        // （ホストがハンドラー内で二重書き込みする状況を模擬する: ルールを変更すると、
        // チェックが再実行されて新しい結果が届かなければならない）
        module.setRules(
          { allow: { session: ['T'] }, deny: {}, ask: {} },
          { merge: true },
        );
        // Give the async re-run a tick to complete.
        // （非同期の再実行が終わるまで少し待つ）
        await new Promise((r) => setTimeout(r, 10));
        off();
        return { kind: 'approved' };
      },
    });

    const d = await module.check(req('tu-1'));
    expect(capture.reRuns.length).toBe(1);
    expect(capture.reRuns[0]).toEqual(verdict);
    // History carries the re-run result into the decision.
    // （再実行の結果は history として最終判定に含まれる）
    expect(d.history).toEqual([verdict]);
  });

  // 【補足】再チェックの結果が allow になれば、ハンドラーはそれを受けて approved で決着でき、最終判定は allow になる。
  it('a re-run delivering allow lets the handler settle approved', async () => {
    let verdict: ToolCheckResult<Reason> = {
      kind: 'ask',
      reason: { note: 'first' },
    };
    let settled: AskHandleResult | undefined;
    let resolveOuter: (() => void) | undefined;
    const { module } = build({
      toolCheckerMap: new Map([['T', checker(() => verdict)]]),
      askHandler: async (ctx) => {
        const off = ctx.onToolCheckResult((latest) => {
          if (latest.kind === 'allow') {
            settled = { kind: 'approved' };
            resolveOuter?.();
          }
        });
        await new Promise<void>((resolve) => { resolveOuter = resolve; });
        off();
        return settled ?? { kind: 'rejected' };
      },
    });

    const pending = module.check(req('tu-1'));
    await new Promise((r) => setTimeout(r, 0));   // 让 task 注册、handler 进入等待 （タスクを登録させ、ハンドラーを待機状態に入らせる）
    // The checker flips to allow, and the rules change triggers a re-run.
    // （チェッカーの結果を allow に切り替え、ルール変更で再実行を起こす）
    // 【補足】ここで設定する deny ルールの内容自体は使われず、「ルールが変わった」ことだけが再実行のきっかけになる【推測】。
    verdict = { kind: 'allow' };
    module.setRules({ allow: {}, deny: { session: ['T'] }, ask: {} });
    const d = await pending;
    expect(d.kind).toBe('allow');
    expect(d.history).toEqual([{ kind: 'allow' }]);
  });

  // 【補足】同じ参照のルールを setRules しても再実行しない（差分は参照の一致で判定するため）。
  it('a change with no diff does not re-run (reference comparison)', async () => {
    let runs = 0;
    const rules = emptyRules();
    const { module, capture } = build({
      toolCheckerMap: new Map([
        [
          'T',
          checker(() => {
            runs++;
            return { kind: 'allow' };
          }),
        ],
      ]),
      askHandler: async (ctx) => {
        capture.askCtx = ctx;
        ctx.onToolCheckResult(() => {});
        // Same reference → no re-run.
        // （同じ参照 → 再実行なし）
        module.setRules(rules);
        await new Promise((r) => setTimeout(r, 10));
        return { kind: 'approved' };
      },
    });
    await module.check(req('tu-1'));
    expect(runs).toBe(1);
    expect(capture.reRuns).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

// 【補足】1 回の呼び出し単位の上書き（override）は、オブジェクト状態の変更から隔離される。
describe('per-call override', () => {
  // 【補足】override（別のチェッカーと askHandler）付きの呼び出しは、それだけで判定され、途中の setRules に追従しない。
  it('a call with option runs on it and does not follow object changes', async () => {
    const { module } = build({
      toolCheckerMap: new Map([['T', checker(() => ({ kind: 'allow' }))]]),
    });

    const pinned: PermissionOptions<Reason> = {
      ...baseOptions(),
      toolCheckerMap: new Map([
        ['T', checker(() => ({ kind: 'ask', reason: { note: 'pinned' } }))],
      ]),
      askHandler: async () => ({ kind: 'rejected' }),
    };

    const pending = module.check(req('tu-p'), pinned);
    // Object-state change must not disturb the pinned call.
    // （オブジェクト状態の変更が、固定された呼び出しを乱してはならない）
    module.setRules({ allow: { session: ['T'] }, deny: {}, ask: {} });
    const d = await pending;
    expect(d.kind).toBe('deny'); // rejected by the pinned handler （固定された handler が拒否した）
    expect(d.decidedBy).toBe('ask');
    expect(d.history).toEqual([]);
  });

  // 【補足】比較用: override なしの呼び出しはオブジェクトの変更に追従し、再チェックが 1 回走る。
  it('a call without option follows object changes', async () => {
    const { module, capture } = build({
      toolCheckerMap: new Map([
        ['T', checker(() => ({ kind: 'ask', reason: { note: 'x' } }))],
      ]),
      askHandler: async (ctx) => {
        capture.askCtx = ctx;
        ctx.onToolCheckResult((r) => capture.reRuns.push(r));
        await new Promise((r) => setTimeout(r, 30));
        return { kind: 'approved' };
      },
    });
    const pending = module.check(req('tu-1'));
    await new Promise((r) => setTimeout(r, 0));   // 让 task 注册进活跃集 （タスクを実行中の集合に登録させる）
    module.setRules({ allow: { session: ['T'] }, deny: {}, ask: {} });
    const d = await pending;
    expect(d.history.length).toBe(1);
  });
});

// ---------------------------------------------------------------------------

// 【補足】ルールの取得・設定 API（getRules / setRules）の契約。
describe('rules surface', () => {
  // 【補足】getRules() は全ルールをそのまま返し、getRules('T') はツール T に関係するルールだけを
  // 「種別（allow/deny/ask）× 保存元（userSettings 等）× 粒度（toolLevel=ツール全体 / toolDetailLevel=内容指定付き）」の
  // 3 次元で整理したビューを返す。'T(secret)' は内容 'secret' 付きなので toolDetailLevel に入る。
  it('getRules() returns the full set; getRules(toolName) the three-dim view', () => {
    const rules: PermissionRules = {
      allow: { userSettings: ['T', 'Read(//docs/**)'] },
      deny: { projectSettings: ['Bash', 'T(secret)'] },
      ask: {},
    };
    const { module } = build({ rules });

    expect(module.getRules()).toBe(rules);

    const forT = module.getRules('T');
    expect(forT.toolLevel.allow.userSettings?.map((r) => r.ruleValue)).toEqual([
      { toolName: 'T' },
    ]);
    expect(
      forT.toolDetailLevel.deny.projectSettings?.map(
        (r) => r.ruleValue.ruleContent,
      ),
    ).toEqual(['secret']);
    // Bash rules do not leak into T's view.
    // （Bash のルールは T のビューに混ざらない）
    expect(forT.toolLevel.deny.projectSettings).toBeUndefined();
  });

  // 【補足】merge: true なら、保存元（バケット）ごとに既存ルールの後ろに追加される。
  it('setRules merge appends per bucket', () => {
    const { module } = build();
    module.setRules({ allow: { userSettings: ['T'] }, deny: {}, ask: {} });
    module.setRules(
      { allow: { userSettings: ['Read'] }, deny: { session: ['Bash'] }, ask: {} },
      { merge: true },
    );
    const rules = module.getRules();
    expect(rules.allow.userSettings).toEqual(['T', 'Read']);
    expect(rules.deny.session).toEqual(['Bash']);
  });

  // 【補足】merge なしなら全体が置き換わる。
  it('setRules without merge replaces', () => {
    const { module } = build();
    module.setRules({ allow: { userSettings: ['T'] }, deny: {}, ask: {} });
    module.setRules({ allow: {}, deny: { userSettings: ['Bash'] }, ask: {} });
    expect(module.getRules().allow.userSettings).toBeUndefined();
    expect(module.getRules().deny.userSettings).toEqual(['Bash']);
  });
});

// ---------------------------------------------------------------------------

// 【補足】権限モードの語彙（default / acceptEdits / auto / dontAsk / yolo）の契約。
describe('mode vocabulary', () => {
  // 【補足】モードはちょうど 5 つで、UI で切り替える（cycle）順に並ぶ。PermissionModes 定数とも一致する。
  it('has exactly five modes, in cycle order', () => {
    expect(PERMISSION_MODES).toEqual([
      'default',
      'acceptEdits',
      'auto',
      'dontAsk',
      'yolo',
    ]);
    expect(Object.values(PermissionModes)).toEqual([...PERMISSION_MODES]);
  });

  // 【補足】正式名はそのまま、旧表記（bypassPermissions → yolo、accepting_edits → acceptEdits）は変換し、それ以外（plan や空文字）は undefined。
  it('normalizes canonical values, historical spellings and nothing else', () => {
    for (const mode of PERMISSION_MODES) {
      expect(normalizePermissionMode(mode)).toBe(mode);
    }
    expect(normalizePermissionMode('bypassPermissions')).toBe(
      PermissionModes.Yolo,
    );
    expect(normalizePermissionMode('accepting_edits')).toBe(
      PermissionModes.AcceptEdits,
    );
    expect(normalizePermissionMode('plan')).toBeUndefined();
    expect(normalizePermissionMode('')).toBeUndefined();
  });

  // 【補足】isXxxMode 判定関数は、それぞれ自分のモードにだけ true を返す。
  it('mode predicates each recognize exactly their own mode', () => {
    const predicates = [
      [isDefaultMode, PermissionModes.Default],
      [isAcceptEditsMode, PermissionModes.AcceptEdits],
      [isAutoMode, PermissionModes.Auto],
      [isDontAskMode, PermissionModes.DontAsk],
      [isYoloMode, PermissionModes.Yolo],
    ] as const;
    for (const [pred, own] of predicates) {
      for (const mode of PERMISSION_MODES) {
        expect(pred(mode)).toBe(mode === own);
      }
    }
  });
});

// ---------------------------------------------------------------------------

// 【補足】状態の取得・設定 API（モード・追加ディレクトリ・askHandler）の契約。
describe('state surface', () => {
  // 【補足】setter で設定した値が getter でそのまま読める（往復できる）。
  it('mode and directory setters round-trip', () => {
    const { module } = build();
    expect(module.getPermissionMode()).toBe('default');
    module.setPermissionMode('auto');
    expect(module.getPermissionMode()).toBe('auto');

    module.setAdditionalDirectories(['/extra']);
    expect(module.getAdditionalDirectories()).toEqual(['/extra']);
  });

  // 【補足】askHandler を外す（undefined）と、ask は再び deny（fail-closed）になる。
  it('setAskHandler(undefined) makes asks fail closed again', async () => {
    const { module } = build({
      toolCheckerMap: new Map([
        ['T', checker(() => ({ kind: 'ask', reason: { note: 'x' } }))],
      ]),
      askHandler: async () => ({ kind: 'approved' }),
    });
    await expect(module.check(req('tu-1'))).resolves.toMatchObject({
      kind: 'allow',
    });
    module.setAskHandler(undefined);
    await expect(module.check(req('tu-2'))).resolves.toMatchObject({
      kind: 'deny',
      decidedBy: 'ask',
    });
  });
});

// ---------------------------------------------------------------------------
// Legacy tool-name normalization
// （旧ツール名の正規化）
// ---------------------------------------------------------------------------

// 【補足】ツールの改名後も、旧名で書かれたルールが新名のツールに効き続けるようにする正規化処理。
describe('legacy tool names', () => {
  // 别名表是宿主知识：这里以示例表注入，组件本身不内置任何表。
  // （別名表はホスト側の知識: ここでは例の表を注入する。コンポーネント自体は表を持たない）
  const aliases = { RunWorkflow: 'Workflow', ListPeers: 'ListAgents' };

  it('normalizes every injected alias', () => {
    // A rule stored under an old name has to keep matching, or a deny the user
    // wrote once quietly stops denying after a rename.
    // （旧名で保存されたルールは引き続きマッチしなければならない。そうでないと、ユーザーが一度書いた deny が
    // 改名後に黙って効かなくなる）
    expect(normalizeLegacyToolName('RunWorkflow', aliases)).toBe('Workflow');
    expect(normalizeLegacyToolName('ListPeers', aliases)).toBe('ListAgents');
    // 未注入别名表时不做任何归一（组件不内置宿主知识）
    // （別名表を注入しなければ何も正規化しない（コンポーネントはホスト側の知識を内蔵しない））
    expect(normalizeLegacyToolName('RunWorkflow')).toBe('RunWorkflow');
  });

  // 【補足】未知の名前はそのまま。
  it('leaves an unknown name alone', () => {
    expect(normalizeLegacyToolName('Bash')).toBe('Bash');
    expect(normalizeLegacyToolName('NotATool')).toBe('NotATool');
  });

  // 【補足】ルール文字列の解析時にも正規化される（'ListPeers(team)' → ツール名 ListAgents・内容 team）。
  it('normalizes inside a parsed rule string, with and without content', () => {
    expect(permissionRuleValueFromString('RunWorkflow', aliases)).toEqual({
      toolName: 'Workflow',
    });
    expect(permissionRuleValueFromString('ListPeers(team)', aliases)).toEqual({
      toolName: 'ListAgents',
      ruleContent: 'team',
    });
  });

  // 【補足】逆引き: 新名から、それに対応する旧名の一覧を得られる。
  it('reports the legacy names that map to a canonical one', () => {
    expect(getLegacyToolNames('Workflow', aliases)).toEqual(['RunWorkflow']);
    expect(getLegacyToolNames('ListAgents', aliases)).toEqual(['ListPeers']);
    expect(getLegacyToolNames('Bash')).toEqual([]);
  });

  // 【補足】旧名 RunWorkflow で書かれた deny ルールが、新名 Workflow のツール用ビューに含まれる。
  it('matches a rule written under the legacy name against the canonical tool', () => {
    const rules = {
      allow: {},
      deny: { userSettings: ['RunWorkflow'] },
      ask: {},
    };

    const forTool = rulesForToolName(rules, 'Workflow', aliases);

    expect(forTool.toolLevel.deny.userSettings).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Amending the call on approval
// （承認時に呼び出し内容を修正する）
// ---------------------------------------------------------------------------

// 【補足】承認者（ユーザーやフック）が approved と同時に入力を書き換えた場合の扱い。
// 書き換え後の入力で再チェック（recheck）し、チェッカーが deny なら拒否する。
describe('approval with an amended input', () => {
  // 【補足】Read ツール用の簡易チェッカー（deny 対象のパス接頭辞なら deny、パス空なら deny、それ以外は ask）と、
  // 指定 handler を askHandler に使う権限セッションを作る。
  function moduleWith(
    handler: (input: Record<string, unknown>) => Promise<{
      kind: 'approved';
      input?: Record<string, unknown>;
    }>,
    deny: string[] = [],
  ) {
    const checker = {
      check(input: Record<string, unknown>) {
        const path = String(input['file_path'] ?? '');
        if (deny.some((bad) => path.startsWith(bad))) {
          return { kind: 'deny' as const };
        }
        if (path === '') {
          return { kind: 'deny' as const };
        }
        return { kind: 'ask' as const, reason: 'Allow?' };
      },
    };
    return createIsolatedPermissionSession({
      permissionMode: PermissionModes.Default,
      rules: { allow: {}, deny: {}, ask: {} },
      cwd: '/repo',
      additionalDirectories: [],
      toolCheckerMap: new Map([['Read', checker as never]]),
      askHandler: async (ctx: { input: Record<string, unknown> }) =>
        handler(ctx.input),
    } as never) as unknown as ContractModule;
  }

  // 【補足】書き換えなしで承認すれば、元の入力のまま allow。
  it('runs the call as asked when the approver amends nothing', async () => {
    const permission = moduleWith(async () => ({ kind: 'approved' }));

    const decision = await permission.check({
      toolName: 'Read',
      input: { file_path: '/repo/a.txt' },
      toolUseId: 'c1',
    });

    expect(decision.kind).toBe('allow');
    expect(decision.input).toEqual({ file_path: '/repo/a.txt' });
  });

  // 【補足】書き換えて承認すれば、decision.input が実際に実行される書き換え後の入力になる。
  it('reports the amended input as the one that will run', async () => {
    const permission = moduleWith(async () => ({
      kind: 'approved',
      input: { file_path: '/repo/b.txt' },
    }));

    const decision = await permission.check({
      toolName: 'Read',
      input: { file_path: '/repo/a.txt' },
      toolUseId: 'c2',
    });

    expect(decision.kind).toBe('allow');
    expect(decision.input).toEqual({ file_path: '/repo/b.txt' });
  });

  it('refuses an amendment that lands somewhere denied', async () => {
    // 这正是复检的意义所在：批准不能成为把调用挪到检查本会拒绝之处的后门。
    // （これこそ再チェックの意義: 承認が、本来チェックで拒否される場所へ呼び出しを移す裏口になってはならない）
    const permission = moduleWith(
      async () => ({ kind: 'approved', input: { file_path: '/etc/shadow' } }),
      ['/etc'],
    );

    const decision = await permission.check({
      toolName: 'Read',
      input: { file_path: '/repo/a.txt' },
      toolUseId: 'c3',
    });

    expect(decision.kind).toBe('deny');
    // 人批准了，拒的是改后的参数：落定方式仍是 approved。
    // （人は承認した。拒否されたのは書き換え後の引数なので、決着方法は approved のまま）
    expect(decision.settlement).toBe('approved');
  });

  // 【補足】書き換え後の再チェックは history に 1 件記録される。
  it('records the re-check in the history', async () => {
    const permission = moduleWith(async () => ({
      kind: 'approved',
      input: { file_path: '/repo/b.txt' },
    }));

    const decision = await permission.check({
      toolName: 'Read',
      input: { file_path: '/repo/a.txt' },
      toolUseId: 'c4',
    });

    expect(decision.history).toHaveLength(1);
  });

  // 【補足】書き換え後の再チェックがまた ask でも、二度目の確認はせず（既に人が承認済み）allow にする。
  it('does not ask a second time when the amended input still asks', async () => {
    let asked = 0;
    const permission = moduleWith(async () => {
      asked += 1;
      return { kind: 'approved', input: { file_path: '/repo/b.txt' } };
    });

    const decision = await permission.check({
      toolName: 'Read',
      input: { file_path: '/repo/a.txt' },
      toolUseId: 'c5',
    });

    expect(asked).toBe(1);
    expect(decision.kind).toBe('allow');
  });
});

// ---------------------------------------------------------------------------
// The registration-window recheck (#63, defect 1)
// （登録までの隙間で起きた変更の再チェック。#63 の不具合 1）
// ---------------------------------------------------------------------------

describe('recheck lost between first check and registration', () => {
  it('a config change landing while the first check runs still re-runs', async () => {
    // The checker reads the rules *before* yielding, so the first check captures
    // the pre-change rule set even though it resolves after the change lands.
    // （チェッカーは処理を譲る（await）*前に*ルールを読むので、最初のチェックは、変更が反映された後に
    // 解決するにもかかわらず、変更前のルールを捕まえている）
    // 【補足】手順: 1. 最初のチェックが gate で停止  2. その間に setRules（＝「隙間」の変更）
    //   3. gate を開くと古い ask が返る  4. ask 待機の登録時に再チェックが走り、新ルールで allow になるべき。
    // この再チェックが無いと、登録前の変更が取りこぼされ、確認が出たまま決着しない不具合になる。
    let openGate!: () => void;
    const gate = new Promise<void>((r) => {
      openGate = r;
    });
    const ruleAware = checker(async (_input, ctx) => {
      const allowed = ctx.rules.allow.session?.includes('T') ?? false;
      await gate;
      return allowed
        ? { kind: 'allow' }
        : { kind: 'ask', reason: { note: 'needs approval' } };
    });

    const { module } = build({
      toolCheckerMap: new Map([['T', ruleAware]]),
      askHandler: async (ctx) =>
        new Promise<AskHandleResult>((resolve) => {
          ctx.onToolCheckResult((result) => {
            // The post-registration recheck delivers the fresh result.
            // （登録後の再チェックが最新の結果を届ける）
            if (result.kind === 'allow') resolve({ kind: 'approved' });
          });
        }),
    });

    const pending = module.check(req('tu-win'));
    // Let the first check start and suspend at the gate.
    // （最初のチェックを開始させ、gate で停止させる）
    await Promise.resolve();

    // The config changes while the first check is still in flight — the window.
    // （最初のチェックがまだ処理中のうちに設定が変わる。これが「隙間（window）」）
    module.setRules({ allow: { session: ['T'] }, deny: {}, ask: {} });

    // Release the first check; it returns the stale `ask`, but the registration
    // recheck must see the new rule and re-run to `allow`.
    // （最初のチェックを解放する。それは古い `ask` を返すが、登録時の再チェックは新しいルールを見て
    // `allow` へと再実行しなければならない）
    openGate();

    const d = await pending;
    expect(d.kind).toBe('allow');
    // The re-run that caught the window change is in the history.
    // （隙間の変更を捕まえた再実行が history に入っている）
    expect(d.history.some((r) => r.kind === 'allow')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Reentrant recheck settlement (#63, defect 2)
// （再入的な再チェック中の決着。#63 の不具合 2）
// ---------------------------------------------------------------------------

describe('reentrant recheck settlement', () => {
  it('one prompt settling during a config change does not starve the others', async () => {
    // Both prompts ask; the first handler settles as soon as a recheck allows it,
    // the second records rechecks and stays open. A config change re-runs both;
    // the first settling mid-iteration must not stop the second being rechecked.
    // （どちらの確認も ask になる。1 つ目のハンドラーは再チェックで allow になった瞬間に決着し、2 つ目は再チェックを記録して
    // 開いたままにする。1 回の設定変更で両方が再実行されるが、1 つ目が反復の途中で決着しても、2 つ目の再チェックを止めてはならない）
    // 【補足】【推測】待機中タスクの集合を反復しながら要素が削除される（再入）と、残りがスキップされる不具合への回帰テスト。
    const ruleAware = checker(async (_input, ctx) => {
      const allowed = ctx.rules.allow.session?.includes('T') ?? false;
      return allowed
        ? { kind: 'allow' }
        : { kind: 'ask', reason: { note: 'needs approval' } };
    });

    const secondReRuns: Array<ToolCheckResult<Reason>> = [];
    let handlerForSecond!: (r: ToolCheckResult<Reason>) => void;

    const { module } = build({
      toolCheckerMap: new Map([['T', ruleAware]]),
      askHandler: async (ctx) => {
        if (ctx.toolUseId === 'tu-first') {
          return new Promise<AskHandleResult>((resolve) => {
            ctx.onToolCheckResult((result) => {
              if (result.kind === 'allow') resolve({ kind: 'approved' });
            });
          });
        }
        return new Promise<AskHandleResult>((resolve) => {
          handlerForSecond = (result) => {
            secondReRuns.push(result);
            if (result.kind === 'allow') resolve({ kind: 'approved' });
          };
          ctx.onToolCheckResult(handlerForSecond);
        });
      },
    });

    const firstPending = module.check(req('tu-first'));
    const secondPending = module.check(req('tu-second'));
    await Promise.resolve();

    // One config change re-runs both in a single notify pass.
    // （1 回の設定変更で、1 回の通知パスの中で両方を再実行する）
    module.setRules({ allow: { session: ['T'] }, deny: {}, ask: {} });

    const [first, second] = await Promise.all([firstPending, secondPending]);
    expect(first.kind).toBe('allow');
    // The second prompt was rechecked even though the first settled mid-pass.
    // （1 つ目がパスの途中で決着しても、2 つ目の確認は再チェックされた）
    expect(second.kind).toBe('allow');
    expect(secondReRuns.some((r) => r.kind === 'allow')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Session-scoped directories (#67)
// （セッション単位のディレクトリ。#67）
// ---------------------------------------------------------------------------

// 【補足】作業ディレクトリ以外にアクセスを認める追加ディレクトリの一覧（設定由来と実行中に追加したものが 1 つのリストになる）。
describe('additional directories', () => {
  // 【補足】addDirectory は設定由来の一覧の後ろに追加する。
  it('addDirectory appends to the single directory list', () => {
    const { module } = build({ additionalDirectories: ['/from-settings'] });

    module.addDirectory('/tmp/added');
    expect(module.getAdditionalDirectories()).toEqual([
      '/from-settings',
      '/tmp/added',
    ]);
  });

  // 【補足】同じディレクトリを 2 回追加しても重複しない。
  it('adding the same directory twice is a no-op', () => {
    const { module } = build();
    module.addDirectory('/tmp/x');
    module.addDirectory('/tmp/x');
    expect(module.getAdditionalDirectories()).toEqual(['/tmp/x']);
  });
});

// 【補足】decision.stages: 最終判定に至るまでに通った段階（toolCheck → ask）と各段階の判定の記録（ログ・デバッグ用）。
describe('decision.stages', () => {
  // 【補足】即 allow なら toolCheck 段階 1 つだけ。
  it('records a single toolCheck stage for an immediate allow', async () => {
    const { module } = build({
      toolCheckerMap: new Map([['T', checker(() => ({ kind: 'allow' }))]]),
    });
    const d = await module.check(req('tu-1'));
    expect(d.stages).toEqual([{ stage: 'toolCheck', verdict: 'allow' }]);
  });

  // 【補足】即 deny も toolCheck 段階 1 つだけ。
  it('records a single toolCheck stage for an immediate deny', async () => {
    const { module } = build({
      toolCheckerMap: new Map([['T', checker(() => ({ kind: 'deny' }))]]),
    });
    const d = await module.check(req('tu-1'));
    expect(d.stages).toEqual([{ stage: 'toolCheck', verdict: 'deny' }]);
  });

  // 【補足】ask を経て承認されたら、toolCheck(ask) の後に ask(allow) 段階が続く。
  it('appends an ask stage carrying the settled verdict when approved', async () => {
    const { module } = build({
      toolCheckerMap: new Map([
        ['T', checker(() => ({ kind: 'ask', reason: { note: 'x' } }))],
      ]),
      askHandler: async () => ({ kind: 'approved' }),
    });
    const d = await module.check(req('tu-1'));
    expect(d.kind).toBe('allow');
    expect(d.stages).toEqual([
      { stage: 'toolCheck', verdict: 'ask' },
      { stage: 'ask', verdict: 'allow' },
    ]);
  });

  // 【補足】拒否されたら ask(deny) 段階が続く。
  it('appends an ask stage carrying the settled verdict when rejected', async () => {
    const { module } = build({
      toolCheckerMap: new Map([
        ['T', checker(() => ({ kind: 'ask', reason: { note: 'x' } }))],
      ]),
      askHandler: async () => ({ kind: 'rejected' }),
    });
    const d = await module.check(req('tu-1'));
    expect(d.kind).toBe('deny');
    expect(d.stages).toEqual([
      { stage: 'toolCheck', verdict: 'ask' },
      { stage: 'ask', verdict: 'deny' },
    ]);
  });
});

// ---------------------------------------------------------------------------

// 【補足】override の additionalRules（追加ルールの重ね合わせ）。rules（ルール全体の置き換え＝固定）と違い、
// 現在のルールに上乗せするだけなので、実行中のルール変更にも追従する。例: スキルが一時的に許可するツールを足す用途。
describe('additionalRules overlay', () => {
  // 【補足】チェッカーには現在のルール（Base）と追加ルール（Skill）の両方が見える。
  it('widens the live rule set rather than replacing it', async () => {
    const seen: PermissionRules[] = [];
    const { module } = build({
      rules: { allow: { userSettings: ['Base'] }, deny: {}, ask: {} },
      toolCheckerMap: new Map([
        [
          'T',
          checker((_i, ctx) => {
            seen.push(ctx.rules);
            return { kind: 'allow' };
          }),
        ],
      ]),
    });

    await module.check(req('tu-1'), {
      additionalRules: { allow: { session: ['Skill'] }, deny: {}, ask: {} },
    });

    // Both the live rule and the overlay's are visible to the check.
    // （現在のルールと重ね合わせたルールの両方がチェックから見える）
    expect(seen[0].allow.userSettings).toEqual(['Base']);
    expect(seen[0].allow.session).toEqual(['Skill']);
  });

  // 【補足】固定しないので、確認待ちの最中に現在のルールが変われば再チェックが走り、重ね合わせも維持される。
  it('does not pin: a live rule edit still re-runs a pending check', async () => {
    const seen: PermissionRules[] = [];
    let settleAsk!: (r: AskHandleResult) => void;
    const reRuns: Array<ToolCheckResult<Reason>> = [];
    const { module } = build({
      rules: { allow: { userSettings: ['Base'] }, deny: {}, ask: {} },
      toolCheckerMap: new Map([
        [
          'T',
          checker((_i, ctx) => {
            seen.push(ctx.rules);
            return { kind: 'ask', reason: { note: 'x' } };
          }),
        ],
      ]),
      askHandler: async (ctx) => {
        ctx.onToolCheckResult((r) => reRuns.push(r));
        return new Promise<AskHandleResult>((res) => {
          settleAsk = res;
        });
      },
    });

    const pending = module.check(req('tu-1'), {
      additionalRules: { allow: { session: ['Skill'] }, deny: {}, ask: {} },
    });
    // Let the ask reach the handler.
    // （ask がハンドラーに届くまで待つ。マイクロタスクを最大 20 回進める）
    for (let i = 0; i < 20 && seen.length < 1; i++) await Promise.resolve();

    // A rule the user adds while the prompt is open must still reach the check.
    // （確認が開いている間にユーザーが追加したルールも、チェックに届かなければならない）
    module.setRules({ allow: { userSettings: ['Base', 'Added'] }, deny: {}, ask: {} });
    for (let i = 0; i < 50 && seen.length < 2; i++) await Promise.resolve();

    expect(seen.length).toBeGreaterThan(1);
    const latest = seen[seen.length - 1];
    expect(latest.allow.userSettings).toEqual(['Base', 'Added']);
    // The overlay survives the re-run.
    // （重ね合わせは再実行後も残る）
    expect(latest.allow.session).toEqual(['Skill']);

    settleAsk({ kind: 'approved' });
    await pending;
    expect(reRuns.length).toBeGreaterThan(0);
  });

  // 【補足】比較用: override の rules（置き換え）は固定されるので、現在のルールを変えても再チェックは起きない。だから重ね合わせ方式が別途必要になる。
  it('a rules replacement still pins, which is why the overlay exists', async () => {
    const seen: PermissionRules[] = [];
    let settleAsk!: (r: AskHandleResult) => void;
    const { module } = build({
      rules: { allow: { userSettings: ['Base'] }, deny: {}, ask: {} },
      toolCheckerMap: new Map([
        [
          'T',
          checker((_i, ctx) => {
            seen.push(ctx.rules);
            return { kind: 'ask', reason: { note: 'x' } };
          }),
        ],
      ]),
      askHandler: async () =>
        new Promise<AskHandleResult>((res) => {
          settleAsk = res;
        }),
    });

    const pending = module.check(req('tu-1'), {
      rules: { allow: { session: ['Pinned'] }, deny: {}, ask: {} },
    });
    for (let i = 0; i < 20 && seen.length < 1; i++) await Promise.resolve();

    module.setRules({ allow: { userSettings: ['Base', 'Added'] }, deny: {}, ask: {} });
    for (let i = 0; i < 30; i++) await Promise.resolve();

    // Pinned: the live edit produced no re-run at all.
    // （固定されている: 現在のルールの編集は再実行を一切起こさなかった）
    expect(seen.length).toBe(1);
    expect(seen[0].allow.session).toEqual(['Pinned']);

    settleAsk({ kind: 'approved' });
    await pending;
  });

  it('is reference-stable, so an unchanged config produces no re-run', async () => {
    // The merge runs again the moment the task registers. If it built a fresh
    // object each time, that would look like a config change and push a
    // spurious re-run into the history.
    // （マージはタスクが登録された瞬間にもう一度走る。もし毎回新しいオブジェクトを作っていたら、
    // それが設定変更に見えて、偽の再実行を history に積んでしまう）
    // 【補足】参照の一致で差分を判定するため、同じ入力からは同じ参照のマージ結果を返す必要がある（参照の安定性）。
    let settleAsk!: (r: AskHandleResult) => void;
    const { module } = build({
      toolCheckerMap: new Map([
        ['T', checker(() => ({ kind: 'ask', reason: { note: 'x' } }))],
      ]),
      askHandler: async () =>
        new Promise<AskHandleResult>((res) => {
          settleAsk = res;
        }),
    });

    const pending = module.check(req('tu-1'), {
      additionalRules: { allow: { session: ['Skill'] }, deny: {}, ask: {} },
    });
    for (let i = 0; i < 30; i++) await Promise.resolve();
    settleAsk({ kind: 'approved' });

    const d = await pending;
    expect(d.history).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

// 【補足】複数の setter を続けて呼んだときに、何回再実行されるか。
describe('batched configuration changes', () => {
  /**
   * Drives one pending ask and reports how many re-runs the handler saw. The
   * count is the observable that matters: each re-run also lands in the
   * decision's `history` and `stages`.
   *
   * 日本語
   * 待機中の ask を 1 つ動かし、ハンドラーが見た再実行の回数を報告する。この回数こそ観測すべき値である:
   * 各再実行は、判定の `history` と `stages` にも記録される。
   */
  async function countReRuns(
    write: (module: ContractModule) => void,
  ): Promise<{ reRuns: number; history: number }> {
    const reRuns: Array<ToolCheckResult<Reason>> = [];
    const { module } = build({
      toolCheckerMap: new Map([
        ['T', checker(() => ({ kind: 'ask', reason: { note: 'x' } }))],
      ]),
      askHandler: async (ctx) => {
        const off = ctx.onToolCheckResult((r) => reRuns.push(r));
        write(module);
        await new Promise((r) => setTimeout(r, 10));
        off();
        return { kind: 'approved' };
      },
    });

    const d = await module.check(req('tu-1'));
    return { reRuns: reRuns.length, history: d.history.length };
  }

  // 【補足】モード・ルール・追加ディレクトリの 3 つの setter を続けて呼ぶと、まとめられず 3 回再実行される（現在の仕様を固定するテスト）。
  it('re-runs once per setter when the same change is chained', async () => {
    const { reRuns } = await countReRuns((module) => {
      module.setPermissionMode(PermissionModes.AcceptEdits);
      module.setRules({ allow: { session: ['T'] }, deny: {}, ask: {} });
      module.setAdditionalDirectories(['/srv/data']);
    });

    // 三个 setter 各通知一次：一次逻辑变更拆成多次写入就会触发多次重跑。
    // （3 つの setter がそれぞれ 1 回通知する: 1 つの論理的な変更を複数回の書き込みに分けると、複数回の再実行が起きる）
    expect(reRuns).toBe(3);
  });

  // 【補足】現在のルールそのもの（同じ参照）を setRules に渡しても再実行しない。
  it('does not re-run when setRules is handed back the live rule set', async () => {
    const { reRuns } = await countReRuns((module) => {
      module.setRules(module.getRules());
    });

    expect(reRuns).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// PreToolUse hook verdict pass-through
// （PreToolUse フックの判定の受け渡し）
// ---------------------------------------------------------------------------

// 【補足】PreToolUse フック（ツール実行前にユーザー定義スクリプトが allow/deny/ask を返すフック）の判定は、
// override で渡すとチェッカーのコンテキストにそのまま届く。権限モジュール自体は解釈せず、チェッカー側が使う。
describe('preToolUseHookVerdict pass-through', () => {
  // 【補足】override で渡した判定が、同じ参照のままチェッカーに届く。
  it('reaches the checker ctx untouched when the override supplies it', async () => {
    const verdict: PreToolUseHookVerdict = {
      behavior: 'ask',
      message: 'hook wants confirmation',
      reason: 'sensitive-path',
    };
    let seen: ToolCheckContext<Reason> | undefined;
    const { module } = build({
      toolCheckerMap: new Map([
        [
          'T',
          checker((_i, ctx) => {
            seen = ctx;
            return { kind: 'allow' };
          }),
        ],
      ]),
    });

    await module.check( req('tu-hook'), {
      preToolUseHookVerdict: verdict,
    });

    // 原样透传：同一引用、全部载荷都在。
    // （そのまま受け渡す: 同じ参照で、中身もすべて揃っている）
    expect(seen?.preToolUseHookVerdict).toBe(verdict);
  });

  // 【補足】渡さなければ undefined。
  it('stays undefined on the checker ctx when the override omits it', async () => {
    let seen: ToolCheckContext<Reason> | undefined;
    const { module } = build({
      toolCheckerMap: new Map([
        [
          'T',
          checker((_i, ctx) => {
            seen = ctx;
            return { kind: 'allow' };
          }),
        ],
      ]),
    });

    await module.check(req('tu-hook'));

    expect(seen?.preToolUseHookVerdict).toBeUndefined();
  });

  // 【補足】確認待ち中に設定変更で再チェックが走っても、フックの判定は固定されたまま同じものが届く。
  it('stays pinned across config-change re-runs while the ask is pending', async () => {
    const verdict: PreToolUseHookVerdict = { behavior: 'deny', message: 'nope' };
    const seen: Array<PreToolUseHookVerdict | undefined> = [];
    const { module } = build({
      toolCheckerMap: new Map([
        [
          'T',
          checker((_i, ctx) => {
            seen.push(ctx.preToolUseHookVerdict);
            return { kind: 'ask', reason: { note: 'x' } };
          }),
        ],
      ]),
      askHandler: async (ctx) => {
        ctx.onToolCheckResult(() => {});
        // rules 没钉住：这次 setter 触发重跑；钉住的裁决必须随重跑一起送达。
        // （rules は固定されていない: この setter で再実行が起きる。固定された判定は再実行と一緒に届かなければならない）
        module.setRules({ allow: { session: ['T'] }, deny: {}, ask: {} });
        await new Promise((r) => setTimeout(r, 10));
        return { kind: 'approved' };
      },
    });

    const d = await module.check( req('tu-hook'), {
      preToolUseHookVerdict: verdict,
    });

    // 首次自检与配置变更重跑看到的是同一份裁决。
    // （最初のチェックと設定変更による再実行が見るのは、同じ判定）
    expect(seen.length).toBe(2);
    expect(seen[0]).toBe(verdict);
    expect(seen[1]).toBe(verdict);
    expect(d.history.length).toBe(1);
  });
});
