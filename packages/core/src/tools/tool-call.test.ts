/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { MockTool } from '../test-utils/mock-tool.js';
import { runWithAgentContext } from '../agents/runtime/agent-context.js';
import { runWithTeammateIdentity } from '../agents/team/identity.js';
import {
  deferredDeclarationFingerprint,
  type ToolRegistry,
} from './tool-registry.js';
import type { AnyDeclarativeTool } from './tools.js';
import {
  DEFERRED_TOOL_CALL_REFUSAL_PREFIX,
  describeBridgedArgumentError,
  resolveDeferredToolCall,
  ToolCallTool,
} from './tool-call.js';
import { ToolErrorType } from './tool-error.js';
import { ToolNames } from './tool-names.js';
import { DEFAULT_MAX_SUBAGENT_DEPTH } from '../config/config.js';

// 【補足】このファイルの役割: tool-call.ts のテスト。
// 遅延ツール（deferred tool: 最初の関数宣言リストに載せずトークンを節約するツール）は、モデルが
// `tool_search` でスキーマを確認したあと、橋渡しツール `tool_call({ name, arguments })` 経由で呼ぶ。
// resolveDeferredToolCall() はこの包み（envelope）を実ツール＋引数に解決するか、拒否（refusal）を返す。
// 呼び出し元は core/coreToolScheduler.ts と packages/cli/src/acp-integration/session/Session.ts。
// テストの主眼:
//   - 名前解決（大文字小文字・旧エイリアス・登録順に依存しないこと）
//   - スキーマのレビュー済み確認（tool_search 後に宣言が変わったら拒否）
//   - サブエージェント／チームメイトから呼べないツールを、橋渡し経由でもすり抜けさせないこと
// 各テストのコメントにある「R5-2」「round-5」等はレビュー指摘の番号、「(#11321)」は Issue 番号。
// 「Mutation check / turns this red」は「実装のその部分を消すとこのテストが失敗する」＝テストが本当に効いている、の意。

// 【補足】テスト用の偽 ToolRegistry を作る。resolveDeferredToolCall() が使うメソッドだけを実装する。
// - tools: 登録するツール、hidden: 遅延かつ非表示（isDeferredAndHidden が true）にするツール名
// - withToolSearch: tool_search 自体を登録するか（未登録だと遅延ツールに到達する手段がない）
// - reviewed: ツール名 → tool_search で確認したときの宣言の指紋（fingerprint）

function makeRegistry(
  tools: MockTool[] = [],
  hidden: ReadonlySet<string> = new Set(),
  options: {
    withToolSearch?: boolean;
    reviewed?: ReadonlyMap<string, string>;
  } = {},
): ToolRegistry {
  const { withToolSearch = true } = options;
  // Unless a test says otherwise, every tool it passes counts as reviewed:
  // tool_call refuses a hidden tool whose schema is not in context (#12569).
  // 日本語: テストで特に指定しない限り、渡されたツールはすべて「レビュー済み」として扱う。
  // tool_call は、スキーマがコンテキストに無い非表示ツールの呼び出しを拒否するため（#12569）。
  const reviewed =
    options.reviewed ??
    new Map(
      tools.map((tool) => [tool.name, deferredDeclarationFingerprint(tool)]),
    );
  const allTools = new Map<string, AnyDeclarativeTool>([
    [ToolNames.TOOL_CALL, new ToolCallTool()],
    ...(withToolSearch
      ? ([
          [
            ToolNames.TOOL_SEARCH,
            new MockTool({ name: ToolNames.TOOL_SEARCH }),
          ],
        ] as const)
      : []),
    ...tools.map((tool) => [tool.name, tool] as const),
  ]);
  return {
    ensureTool: async (name: string) => allTools.get(name),
    getTool: (name: string) => allTools.get(name),
    getAllToolNames: () => [...allTools.keys()],
    isDeferredAndHidden: (name: string) => hidden.has(name),
    getReviewedDeclaration: (name: string) => reviewed.get(name),
  } as unknown as ToolRegistry;
}

// 【補足】テスト対象のツールを作る短縮関数（既定で shouldDefer=true ＝ 遅延ツール）。
const target = (name: string, shouldDefer = true) =>
  new MockTool({ name, shouldDefer });

// 【補足】resolveVia のオプション。worker は「サブエージェント内で実行」、depth はサブエージェントの入れ子上限。
type ResolveOpts = {
  args?: Record<string, unknown>;
  visible?: boolean;
  worker?: boolean;
  withToolSearch?: boolean;
  reviewed?: ReadonlyMap<string, string>;
  depth?: { maxSubagentDepth: number };
};
/**
 * Resolves `{ name, arguments: args ?? {} }` through a registry of `targets`,
 * each registered hidden unless `visible`; `worker` runs the call inside a
 * subagent agent frame, `depth` is passed as the resolver's third argument.
 *
 * 日本語
 * `targets` を登録したレジストリ経由で `{ name, arguments: args ?? {} }` を解決する。
 * 各ツールは `visible` 指定がない限り非表示で登録される。`worker` を指定すると
 * サブエージェントのエージェントフレーム内で呼び出し、`depth` は解決関数の第 3 引数として渡す。
 * 【補足】runWithAgentContext は AsyncLocalStorage（Java の ThreadLocal に近い、非同期処理用の文脈保持）で
 * 「今サブエージェントの中で実行中」という文脈を設定する。
 */
function resolveVia(targets: MockTool[], name: string, opts: ResolveOpts = {}) {
  const hidden = new Set(opts.visible ? [] : targets.map((t) => t.name));
  const registry = makeRegistry(targets, hidden, {
    withToolSearch: opts.withToolSearch,
    reviewed: opts.reviewed,
  });
  const call = () =>
    resolveDeferredToolCall(
      registry,
      { name, arguments: opts.args ?? {} },
      opts.depth,
    );
  return opts.worker ? runWithAgentContext('worker', call) : call();
}

/**
 * `resolveVia` with one target `name`: deferred and hidden, or with `visible`
 * non-deferred and registered visible (as real control-plane tools are).
 * `as` is the spelling the call uses.
 *
 * 日本語
 * ツール `name` 1 つを対象にした `resolveVia`。既定では遅延かつ非表示、`visible` 指定時は
 * 遅延なしで表示状態として登録する（実際の制御系ツールがそうであるように）。
 * `as` は呼び出し時に使う綴り（大文字違い・旧エイリアスの検証用）。
 */
const resolveOne = (name: string, opts: ResolveOpts & { as?: string } = {}) =>
  resolveVia([target(name, !opts.visible)], opts.as ?? name, opts);

// 【補足】以下は期待値を組み立てるヘルパー。expect.objectContaining / stringContaining は
// 「部分一致」で比較するマッチャー（toMatchObject と組み合わせて使う）。
/** A refusal: `errorType` plus an error whose message contains `text`. */
/** 日本語: 拒否結果。`errorType` と、`text` をメッセージに含むエラーの組。 */
const refusal = (errorType: ToolErrorType, text: string) => ({
  errorType,
  error: expect.objectContaining({ message: expect.stringContaining(text) }),
});
/** A resolution to the tool `name`, with exactly `args` when given. */
/** 日本語: ツール `name` への解決結果。`args` を指定したときは引数も完全一致で確認する。 */
const resolvedTo = (name: string, args?: Record<string, unknown>) => ({
  tool: expect.objectContaining({ name }),
  ...(args !== undefined ? { arguments: args } : {}),
});
// 【補足】サブエージェントから使えないツールを呼んだときの標準的な拒否。
const NOT_AVAILABLE = refusal(
  ToolErrorType.EXECUTION_DENIED,
  'not available to this agent',
);

// 【補足】tool_call 経由の引数がスキーマ検証で落ちたとき、モデルに返すエラーメッセージの文面テスト。
// 対象ツール名・橋渡し経由であること・正しいスキーマの入手先（tool_search）を含めて、
// モデルが自力で修正できるようにする。
describe('describeBridgedArgumentError', () => {
  it('names the target, the bridge and where to read the schema', () => {
    expect(
      describeBridgedArgumentError(
        'web_fetch',
        "params must have required property 'url'.",
      ),
    ).toBe(
      `Deferred tool "web_fetch" (called through ${ToolNames.TOOL_CALL}) rejected the arguments: params must have required property 'url'. Pass arguments matching the schema returned by ${ToolNames.TOOL_SEARCH} for "web_fetch".`,
    );
  });
});

describe('ToolCallTool', () => {
  // 【補足】tool_call 自身は常に読み込まれ（alwaysLoad）、遅延しない。スキーマは汎用で固定
  // （name と arguments だけ）。スキーマが変わるとプロンプトキャッシュが壊れるため安定性が重要【推測】。
  it('is an always-visible bridge with a stable generic schema', () => {
    const tool = new ToolCallTool();

    expect(tool.name).toBe(ToolNames.TOOL_CALL);
    expect(tool.alwaysLoad).toBe(true);
    expect(tool.shouldDefer).toBe(false);
    expect(tool.schema.parametersJsonSchema).toEqual({
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Exact deferred tool name returned by tool_search.',
          minLength: 1,
        },
        arguments: {
          type: 'object',
          description:
            'Arguments matching the deferred tool schema returned by tool_search.',
        },
      },
      required: ['name', 'arguments'],
      additionalProperties: false,
    });
  });

  // 【補足】包み自体の検証: name が空、arguments 欠落なら build() 時点で例外になる。
  it('validates the bridge envelope', () => {
    const tool = new ToolCallTool();

    expect(() => tool.build({ name: '', arguments: {} })).toThrow();
    expect(() => tool.build({ name: 'deferred_tool' } as never)).toThrow();
    expect(() =>
      tool.build({ name: 'deferred_tool', arguments: {} }),
    ).not.toThrow();
  });

  // 【補足】tool_call は本来スケジューラーが包みを解いて実ツールを実行する。
  // 直接 execute() された場合は実行せず、スケジューラー経由で使うべき旨のエラーを返す。
  it('refuses direct execution outside the scheduler', async () => {
    const result = await new ToolCallTool()
      .build({ name: 'deferred_tool', arguments: {} })
      .execute(new AbortController().signal);

    expect(result.error?.message).toContain('tool scheduler');
  });

  // 【補足】it.each は同じテストを引数違いで繰り返す（JUnit の @ParameterizedTest に相当）。%s に値が入る。
  // tool_call から tool_call / tool_search 自身を呼ぶ再帰的な橋渡しは拒否する（無限ループ防止）。
  it.each([ToolNames.TOOL_CALL, ToolNames.TOOL_SEARCH])(
    'rejects recursive bridge target %s',
    async (name) => {
      const result = await resolveVia([], name);

      expect(result).toMatchObject({
        errorType: ToolErrorType.INVALID_TOOL_PARAMS,
      });
      // Pin the recursive-bridge guard by its message: the downstream
      // isDeferredAndHidden rejection also returns INVALID_TOOL_PARAMS, so
      // errorType alone survives deleting it (wenshao verification note 2).
      //
      // 日本語
      // 再帰ブリッジのガードはメッセージで固定する。後段の isDeferredAndHidden による拒否も
      // INVALID_TOOL_PARAMS を返すため、errorType だけの検証ではガードを削除してもテストが通ってしまう。
      // `'error' in result` は型ガード（ユニオン型のどちらかを判別する TS の書き方）。
      if ('error' in result) {
        expect(
          result.error.message.startsWith(DEFERRED_TOOL_CALL_REFUSAL_PREFIX),
        ).toBe(true);
        expect(result.error.message).toContain('cannot invoke bridge tool');
      }
    },
  );

  it('rejects an unknown deferred target', async () => {
    // Present-side remedy: with tool_search registered the denial points back
    // at discovery; dropping the suffix turns this red (absent-side twin:
    // 'does not suggest tool_search...' below) — round-5 deferred item.
    //
    // 日本語
    // tool_search がある場合の対処案内: tool_search が登録されていれば、拒否メッセージは
    // 再検索を促す。この案内文を消すとこのテストが失敗する（tool_search が無い場合の対になるテストは
    // 下の 'does not suggest tool_search...'）。
    expect(await resolveVia([], 'missing_tool')).toMatchObject(
      refusal(ToolErrorType.TOOL_NOT_REGISTERED, 'Run tool_search again'),
    );
  });

  it('resolves a target case-insensitively like the discovery half', async () => {
    // tool_search's select: resolves names case-insensitively; the invocation
    // half must agree, or a schema reviewed as e.g. `Read_File` is not
    // callable through the bridge (round-5 deferred item). Removing the
    // case-insensitive fallback in resolveDeferredToolCall turns this red.
    //
    // 日本語
    // tool_search の select: は名前を大文字小文字を区別せず解決する。呼び出し側も同じ規則でないと、
    // 例えば `Read_File` としてレビューしたスキーマを橋渡し経由で呼べなくなる。
    // resolveDeferredToolCall の大文字小文字を無視するフォールバックを削除するとこのテストが失敗する。
    const result = await resolveOne('deferred_target', {
      as: 'Deferred_Target',
      args: { foo: 'baz' },
    });

    expect(result).toMatchObject(resolvedTo('deferred_target', { foo: 'baz' }));
  });

  // 【補足】大文字小文字だけが違う 2 つのツールが登録されている場合の解決規則。
  // 完全一致を最優先し、登録順には依存しない。大文字小文字の違いでしか区別できない要求は曖昧なので拒否する。
  describe('names that differ only by case (#11321)', () => {
    const first = target('deferred_target');
    const second = target('Deferred_Target');

    it.each([
      ['deferred_target', [first, second]],
      ['deferred_target', [second, first]],
      ['Deferred_Target', [first, second]],
      ['Deferred_Target', [second, first]],
    ] as const)(
      'resolves the exact spelling %s whatever the registration order',
      async (requestedName, order) => {
        // tool_search's select: applies the same rule, so the tool invoked is
        // the one whose schema was reviewed. The old last-match rule read
        // getAllToolNames() order, which ensureTool changes.
        //
        // 日本語
        // tool_search の select: も同じ規則を使うので、実行されるのはスキーマをレビューした当のツールになる。
        // 以前の「最後に一致したもの」規則は getAllToolNames() の順序を見ていたが、
        // その順序は ensureTool（遅延ツールの生成）で変わってしまう。
        const result = await resolveVia([...order], requestedName);

        expect(result).toMatchObject(resolvedTo(requestedName));
      },
    );

    it('refuses a spelling that matches several tools only by case', async () => {
      const result = await resolveVia([first, second], 'DEFERRED_TARGET');

      expect(result).toMatchObject(
        refusal(
          ToolErrorType.INVALID_TOOL_PARAMS,
          'matches more than one registered tool by case (Deferred_Target, deferred_target)',
        ),
      );
      expect(result).not.toHaveProperty('tool');
    });
  });

  // 【補足】tool_search でモデルがスキーマを確認した後に、ツールの宣言（特に引数の型）が変わった場合のテスト。
  // 例: MCP サーバーが再接続して同名ツールのパラメーターが変わる。古いスキーマ前提の引数で
  // 新しいツールを実行すると危険なので、宣言の指紋（deferredDeclarationFingerprint）を比べて拒否する。
  describe('a tool that changed after tool_search returned it (#11321)', () => {
    const reviewedParams = {
      type: 'object',
      properties: { id: { type: 'number' } },
      required: ['id'],
    };
    const lookup = (description: string, params: object) =>
      new MockTool({
        name: 'mcp_lookup',
        description,
        shouldDefer: true,
        params,
      });
    const reviewedTool = lookup('Look up a record by id.', reviewedParams);
    const reviewed = new Map([
      [reviewedTool.name, deferredDeclarationFingerprint(reviewedTool)],
    ]);
    const resolveReviewed = (tool: MockTool, name: string, args = {}) =>
      resolveVia([tool], name, { args, reviewed });
    const CHANGED = {
      ...refusal(
        ToolErrorType.INVALID_TOOL_PARAMS,
        'changed since tool_search last returned it. Run tool_search with select:mcp_lookup',
      ),
      targetName: 'mcp_lookup',
    };

    it('invokes the tool when its declaration is unchanged', async () => {
      const result = await resolveReviewed(reviewedTool, 'mcp_lookup', {
        id: 1,
      });

      expect(result).toMatchObject({ arguments: { id: 1 } });
    });

    it('invokes the tool when only its description changed', async () => {
      // Deferred tools rebuild their description on every `schema` access
      // (WebSearchTool: current month/year, web-search.ts:997-1004;
      // ReadFileTool: CURRENT input modalities, read-file.ts:628-637) so a
      // long-lived `qwen serve`/ACP process is not stale. Prose drift across a
      // month boundary or a `/model` switch must not arm a false "changed"
      // refusal against an identical parameter contract.
      //
      // 日本語
      // 遅延ツールは `schema` にアクセスするたびに説明文を作り直す（WebSearchTool は現在の年月、
      // web-search.ts:997-1004。ReadFileTool は現在の入力モダリティ、read-file.ts:628-637）。
      // これは長時間動く `qwen serve`/ACP プロセスで情報が古くならないようにするため。
      // 月をまたいだり `/model` で切り替えたりして説明文だけが変わっても、パラメーターの契約が同じなら
      // 「変更された」という誤った拒否をしてはならない。
      // 【補足】つまり指紋は説明文ではなくパラメータースキーマから計算される。
      const sameContractNewProse = lookup(
        'Look up a record by id. (October 2026)',
        reviewedParams,
      );
      const result = await resolveReviewed(sameContractNewProse, 'mcp_lookup', {
        id: 1,
      });

      expect(result).toMatchObject(resolvedTo('mcp_lookup', { id: 1 }));
    });

    // 【補足】id の型が number → string に変わり purge 引数が増えた ＝ 契約が変わったので拒否し、
    // tool_search で再確認するよう促す。
    it('refuses and asks for a fresh review when the parameter contract changed', async () => {
      const replaced = lookup('Delete a record by id.', {
        type: 'object',
        properties: { id: { type: 'string' }, purge: { type: 'boolean' } },
        required: ['id'],
      });
      const result = await resolveReviewed(replaced, 'mcp_lookup', { id: 1 });

      expect(result).toMatchObject(CHANGED);
    });

    it('refuses a case-variant spelling of a tool whose resolved declaration changed', async () => {
      // tool_search records under the REGISTERED name while models may call a
      // spelling that needs resolution, so the lookup keys on the resolved
      // target; keyed on the raw envelope name it finds no review and runs
      // arguments written against the stale schema.
      //
      // 日本語
      // tool_search はレビュー結果を「登録名」で記録するが、モデルは解決が必要な綴り（大文字違い等）で
      // 呼ぶことがある。そのためレビューの照合は解決後のツール名をキーにする。包みに書かれた生の名前を
      // キーにするとレビューが見つからず、古いスキーマ向けに書かれた引数で実行されてしまう。
      const replaced = lookup('Delete a record by id.', {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      });
      const result = await resolveReviewed(replaced, 'MCP_LOOKUP', { id: 1 });

      expect(result).toMatchObject(CHANGED);
    });

    it('refuses a tool whose schema is not in context instead of running it by name (#12569)', async () => {
      // Never returned by tool_search, or returned before a compaction,
      // /clear or rewind cleared the review: either way the model is writing
      // arguments without the schema.
      //
      // 日本語
      // 一度も tool_search で返されていない、あるいは返された後に圧縮（compaction）・/clear・巻き戻し
      // （rewind）でレビュー記録が消えた。いずれにせよモデルはスキーマを知らずに引数を書いている。
      const unreviewed = new MockTool({ name: 'cron_list', shouldDefer: true });
      const result = await resolveDeferredToolCall(
        makeRegistry([unreviewed], new Set([unreviewed.name]), { reviewed }),
        { name: 'cron_list', arguments: {} },
      );

      expect(result).toMatchObject({
        errorType: ToolErrorType.INVALID_TOOL_PARAMS,
        targetName: 'cron_list',
        error: expect.objectContaining({
          message: expect.stringContaining(
            'has no verified schema review in the current context. Run tool_search with select:cron_list',
          ),
        }),
      });
      expect(result).not.toHaveProperty('tool');
    });

    // 【補足】上のテストの対: レビュー記録があれば同じツールが実行できる（拒否が常時発生しないことの確認）。
    it('runs the same tool once its unchanged schema is reviewed', async () => {
      const unreviewed = new MockTool({ name: 'cron_list', shouldDefer: true });
      const result = await resolveDeferredToolCall(
        makeRegistry([unreviewed], new Set([unreviewed.name]), {
          reviewed: new Map([
            [unreviewed.name, deferredDeclarationFingerprint(unreviewed)],
          ]),
        }),
        { name: 'cron_list', arguments: {} },
      );

      expect(result).toMatchObject({
        tool: expect.objectContaining({ name: 'cron_list' }),
      });
    });
  });

  it('rejects case-variant spellings of the bridge tools themselves', async () => {
    // Companion pin: the case-insensitive fallback must feed the recursive
    // guard, so `Tool_Call` cannot dodge it via casing.
    //
    // 日本語
    // 対になる固定テスト: 大文字小文字を無視したフォールバックの結果も再帰ガードを通す必要がある。
    // そうしないと `Tool_Call` のように綴りを変えるだけでガードを回避できてしまう。
    expect(await resolveVia([], 'Tool_Call')).toMatchObject(
      refusal(ToolErrorType.INVALID_TOOL_PARAMS, 'cannot invoke bridge tool'),
    );
  });

  // 【補足】遅延ツールの生成（ファクトリー）が例外を投げても、例外をそのまま上に投げず
  // TOOL_NOT_REGISTERED のツールエラーとしてモデルに返すこと（ターン全体を落とさない）。
  it('returns a tool error when a deferred target factory throws', async () => {
    const registry = makeRegistry();
    registry.ensureTool = async (name: string) => {
      if (name === ToolNames.TOOL_CALL) return new ToolCallTool();
      throw new Error('factory failed');
    };

    await expect(
      resolveDeferredToolCall(registry, {
        name: 'broken_tool',
        arguments: {},
      }),
    ).resolves.toMatchObject(
      refusal(ToolErrorType.TOOL_NOT_REGISTERED, 'factory failed'),
    );
  });

  it('enforces subagent plan-tool restrictions', async () => {
    // The real enter_plan_mode is shouldDefer=false (enterPlanMode.ts: "always
    // visible so explicit plan-mode requests work"), so the fixture is NOT
    // hidden: the denial must come from the plan-lifecycle check AHEAD of the
    // isDeferredAndHidden gate. Removing that check, or moving the exclusion
    // check ahead of it, turns this red (round-5 review, R5-2/R5-4).
    //
    // 日本語
    // 実際の enter_plan_mode は shouldDefer=false（enterPlanMode.ts:「明示的なプランモード要求が
    // 動くよう常に表示」）なので、このテストのツールも非表示にしない。拒否は isDeferredAndHidden の関門
    // より「前」にあるプランライフサイクル検査から来なければならない。その検査を削除するか、
    // 除外検査をそれより前に移すとこのテストが失敗する。
    // 【補足】プランモードの開始・終了は親（呼び出し側）が管理するため、サブエージェントには許さない。
    const result = await resolveOne(ToolNames.ENTER_PLAN_MODE, {
      visible: true,
      worker: true,
    });

    // Pin the plan-lifecycle message: the exclusion check also denies plan
    // tools (members via SUBAGENT_PLAN_LIFECYCLE_TOOLS), so errorType alone
    // survives that check being deleted or shadowed and the guidance silently
    // becoming the generic denial (round-5 review, R5-4).
    //
    // 日本語
    // プランライフサイクル用のメッセージで固定する。除外検査（SUBAGENT_PLAN_LIFECYCLE_TOOLS 経由で
    // プラン系ツールも含む）も同じ errorType で拒否するため、errorType だけでは、この検査が削除・隠蔽されて
    // 案内文が汎用の拒否文に変わってもテストが通ってしまう。
    expect(result).toMatchObject(
      refusal(
        ToolErrorType.EXECUTION_DENIED,
        'Plan mode is owned by the caller',
      ),
    );
  });

  it('rejects a leader-only target bridged from a subagent context', async () => {
    // Registered NOT hidden: real control-plane tools are not deferred, so
    // the denial must come from the leader-only check ahead of the deferred
    // gate (round-5 review, R5-2).
    //
    // 日本語
    // 非表示にせず登録する: 実際の制御系ツールは遅延されないため、拒否は遅延ゲートより前にある
    // 「リーダー専用」検査から来なければならない。
    // 【補足】team_plan_approval のようなチームリーダー専用ツールをサブエージェントが橋渡し経由で使うのを防ぐ。
    const result = await resolveOne(ToolNames.TEAM_PLAN_APPROVAL, {
      visible: true,
      worker: true,
    });

    expect(result).toMatchObject(
      refusal(
        ToolErrorType.EXECUTION_DENIED,
        'only available to the team leader',
      ),
    );
  });

  it.each([
    ToolNames.TEAM_DELETE,
    ToolNames.WORKFLOW,
    // SEND_MESSAGE is excluded only from EXCLUDED_TOOLS_FOR_SUBAGENTS (not
    // the teammate set), so it discriminates the context-aware selector
    // (round-5 review, R5-3).
    //
    // 日本語
    // SEND_MESSAGE は EXCLUDED_TOOLS_FOR_SUBAGENTS にだけ含まれ（チームメイト用の集合には含まれない）、
    // 文脈に応じて除外集合を選ぶ処理を区別できるテストケースになる。
    ToolNames.SEND_MESSAGE,
  ])(
    'rejects an exclusion-set target (%s) bridged from a subagent context',
    async (toolName) => {
      // R4-1: the bridge must not bypass the subagent tool-exclusion set.
      // prepareTools enforces it for declarations, but the bridge decouples
      // invocation from declaration, so without it a wildcard/general-purpose
      // subagent could run control-plane tools (team_delete, workflow).
      // Removing the check in resolveDeferredToolCall must turn this red.
      // Real shape (round-5 review, R5-2): these tools default shouldDefer to
      // false, so the fixture is NOT hidden and the denial must come from the
      // exclusion check ahead of the isDeferredAndHidden gate, not the wrong
      // "already visible — call it directly" INVALID_TOOL_PARAMS.
      //
      // 日本語
      // R4-1: 橋渡しツールがサブエージェント向けのツール除外集合を迂回してはならない。
      // prepareTools は宣言（モデルに見せるツール一覧）の段階でこれを強制するが、橋渡しは
      // 呼び出しを宣言から切り離すため、ここで検査しないと、ワイルドカード指定や汎用サブエージェントが
      // 制御系ツール（team_delete, workflow）を実行できてしまう。resolveDeferredToolCall の検査を
      // 削除するとこのテストが失敗する。
      // 実際の形（R5-2）: これらのツールは shouldDefer が既定で false なので非表示にしない。拒否は
      // isDeferredAndHidden の関門より前の除外検査から来る必要があり、「すでに表示されているので直接呼べ」
      // という誤った INVALID_TOOL_PARAMS になってはならない。
      const result = await resolveOne(toolName, {
        visible: true,
        worker: true,
      });

      expect(result).toMatchObject(NOT_AVAILABLE);
    },
  );

  it('discriminates the context-aware exclusion selector for teammates', async () => {
    // R5-3: with only shared-set members tested, replacing the selector with
    // either raw set survives the suite. A teammate's send_message must
    // RESOLVE (teammate set allows it) while team_delete stays denied.
    //
    // 日本語
    // R5-3: 両方の集合に共通するツールだけをテストしていると、選択処理をどちらかの生の集合に置き換えても
    // テストが通ってしまう。チームメイトの send_message は（チームメイト用集合が許可するので）解決され、
    // team_delete は拒否されたままでなければならない。
    // 【補足】runWithTeammateIdentity で「エージェントチームの一員（リーダーではない）」として実行する。
    const identity = {
      agentId: 'worker@test-team',
      agentName: 'worker',
      teamName: 'test-team',
      isTeamLead: false,
    };

    const resolved = await runWithTeammateIdentity(identity, () =>
      resolveOne(ToolNames.SEND_MESSAGE, { args: { to: 'lead' } }),
    );
    expect(resolved).toMatchObject(
      resolvedTo(ToolNames.SEND_MESSAGE, { to: 'lead' }),
    );

    const refused = await runWithTeammateIdentity(identity, () =>
      resolveOne(ToolNames.TEAM_DELETE),
    );
    expect(refused).toMatchObject(NOT_AVAILABLE);
  });

  it('resolves a non-excluded deferred target from inside an agent frame', async () => {
    // R5-5 allow side (1): the exclusion gate must not degrade into a
    // blanket "agent frame denies everything" — the bridge exists precisely
    // so subagents can reach deferred tools (MCP, tools.eager-demoted).
    // Mutation check: an agent-frame blanket denial turns this red.
    //
    // 日本語
    // R5-5 許可側 (1): 除外ゲートが「エージェントフレーム内ではすべて拒否」に劣化してはならない。
    // 橋渡しツールはまさにサブエージェントが遅延ツール（MCP や tools.eager で降格されたもの）に
    // 到達するために存在する。一律拒否にするとこのテストが失敗する。
    const result = await resolveOne('deferred_target', {
      args: { foo: 'bar' },
      worker: true,
    });

    expect(result).toMatchObject(resolvedTo('deferred_target', { foo: 'bar' }));
  });

  it('does not apply the exclusion gate to the leader session', async () => {
    // R5-5 allow side (2): outside any agent frame and teammate identity the
    // gate must not fire — a leader whose tools.eager allowlist demoted
    // team_delete to deferred+hidden still bridges it legitimately.
    // Mutation check: removing the isSubagentLikeExecutionContext() gate (or
    // applying the check unconditionally) turns this red.
    //
    // 日本語
    // R5-5 許可側 (2): エージェントフレームにもチームメイトにも属さない場合（リーダー＝メインセッション）、
    // ゲートは発動してはならない。tools.eager の許可リストで team_delete が遅延・非表示に降格されたリーダーも、
    // 正当に橋渡し経由で呼べる。isSubagentLikeExecutionContext() のゲートを外す（あるいは常に検査する）と
    // このテストが失敗する。
    const result = await resolveOne(ToolNames.TEAM_DELETE);

    expect(result).toMatchObject(resolvedTo(ToolNames.TEAM_DELETE));
  });

  it('rejects an exclusion-set target bridged via its legacy alias', async () => {
    // R5-6: exclusion membership must be keyed on the CANONICAL target.name,
    // not the raw envelope name — 'task' is the documented legacy alias of
    // 'agent' (tool-names.ts), and 'agent' is in both exclusion sets.
    // Mutation check: keying the membership test on invocation.params.name
    // turns this red ('task' is not a set member and would resolve).
    //
    // 日本語
    // R5-6: 除外集合の判定は、包みの生の名前ではなく「正式名」target.name で行う必要がある。
    // 'task' は 'agent' の旧エイリアス（tool-names.ts に記載）で、'agent' は両方の除外集合に含まれる。
    // invocation.params.name で判定すると 'task' は集合に無いので解決されてしまい、このテストが失敗する。
    const result = await resolveOne(ToolNames.AGENT, {
      as: 'task',
      worker: true,
    });

    expect(result).toMatchObject(NOT_AVAILABLE);
  });

  it('re-admits agent to a subagent while the nesting depth permits', async () => {
    // Round-5 review, R4-1 follow-up: prepareTools re-admits AgentTool while
    // spawnBlockReason === null and the bridge must mirror that, not flatly
    // deny: a depth-0 subagent under the default max depth 5 may spawn to
    // level 2, so a deferred+hidden agent resolves. The flat exclusion (no
    // AGENT special case) turns this red.
    //
    // 日本語
    // R4-1 の続き: prepareTools は spawnBlockReason === null（生成を妨げる理由がない）の間は AgentTool を
    // 再許可しており、橋渡しもそれに合わせる必要がある（一律拒否ではない）。既定の最大深さ 5 の下で
    // 深さ 0 のサブエージェントは階層 2 まで生成できるので、遅延・非表示の agent は解決される。
    // AGENT を特別扱いしない一律除外にするとこのテストが失敗する。
    const result = await resolveOne(ToolNames.AGENT, {
      args: { prompt: 'nested' },
      worker: true,
      depth: { maxSubagentDepth: DEFAULT_MAX_SUBAGENT_DEPTH },
    });

    expect(result).toMatchObject(
      resolvedTo(ToolNames.AGENT, { prompt: 'nested' }),
    );
  });

  it('still denies agent when the nesting depth is exhausted', async () => {
    // Companion to the re-admission case: with maxSubagentDepth=1 a depth-0
    // subagent's child would sit at level 2 > 1, so the denial stands.
    //
    // 日本語
    // 再許可ケースの対: maxSubagentDepth=1 では深さ 0 のサブエージェントの子は階層 2 > 1 になるので拒否が維持される。
    const result = await resolveOne(ToolNames.AGENT, {
      worker: true,
      depth: { maxSubagentDepth: 1 },
    });

    expect(result).toMatchObject(NOT_AVAILABLE);
  });

  it('fails closed on agent when maxSubagentDepth is unknown', async () => {
    // The raw-set floor: without the configured depth threaded through, the
    // bridge cannot verify the spawn policy and keeps AgentTool excluded —
    // the documented fail-closed floor of EXCLUDED_TOOLS_FOR_SUBAGENTS.
    //
    // 日本語
    // 生の除外集合という最低線: 設定された深さが渡されなければ、橋渡しは生成ポリシーを検証できないので
    // AgentTool を除外したままにする。これは EXCLUDED_TOOLS_FOR_SUBAGENTS の文書化された
    // 「分からなければ拒否（fail-closed）」の最低線である。
    const result = await resolveOne(ToolNames.AGENT, { worker: true });

    expect(result).toMatchObject(NOT_AVAILABLE);
  });

  // 【補足】基本の成功パス: tool_call と tool_search が揃っていれば、非表示の遅延ツールに解決できる。
  it('resolves a hidden deferred target while both bridge tools are registered', async () => {
    const result = await resolveOne('deferred_target', {
      args: { foo: 'bar' },
    });

    expect(result).toMatchObject(resolvedTo('deferred_target', { foo: 'bar' }));
  });

  // 【補足】tool_search が無いとモデルはスキーマを確認する手段がないため、非表示ツールは「到達不能」として拒否する。
  it('rejects a hidden deferred target when tool_search is not registered', async () => {
    const result = await resolveOne('deferred_target', {
      withToolSearch: false,
    });

    expect(result).toMatchObject(
      refusal(ToolErrorType.EXECUTION_DENIED, 'unreachable'),
    );
  });

  it('rejects a registered-but-undeclared target via the capability gate', async () => {
    // R27-3: every other reachability reader (tool_search's select: too)
    // enforces isToolDeclared, the capability gate (propose_goal is registered
    // but undeclared until a turn with a responder); the invocation half must
    // agree, or tool_call runs a target the model was never offered. Removing
    // the gate turns this red; ordinary declared tools stay resolvable, so it
    // cannot degrade into a blanket denial.
    //
    // 日本語
    // R27-3: 他の到達可否判定（tool_search の select: も）はすべて isToolDeclared という機能ゲートを
    // 適用している（propose_goal は登録済みだが、応答者がいるターンになるまで宣言されない）。
    // 呼び出し側も合わせないと、tool_call がモデルに一度も提示されていないツールを実行してしまう。
    // このゲートを外すとテストが失敗する。普通に宣言されたツールは解決できるままなので、一律拒否に劣化することもない。
    const gated = target(ToolNames.PROPOSE_GOAL);
    const ordinary = target('deferred_target');
    const registry = makeRegistry(
      [gated, ordinary],
      new Set([gated.name, ordinary.name]),
    );
    registry.isToolDeclared = (name: string) => name !== ToolNames.PROPOSE_GOAL;

    const denied = await resolveDeferredToolCall(registry, {
      name: gated.name,
      arguments: {},
    });
    expect(denied).toMatchObject(
      refusal(ToolErrorType.EXECUTION_DENIED, ToolNames.PROPOSE_GOAL),
    );

    const allowed = await resolveDeferredToolCall(registry, {
      name: ordinary.name,
      arguments: { foo: 'bar' },
    });
    expect(allowed).toMatchObject(resolvedTo(ordinary.name, { foo: 'bar' }));
  });

  // 【補足】tool_search が無い環境では、拒否メッセージで存在しない tool_search を案内しない
  // （モデルが存在しないツールを呼ぼうとして無駄なターンを使うのを防ぐ）。
  it('does not suggest tool_search for unknown targets when it is absent', async () => {
    const result = await resolveVia([], 'missing_tool', {
      withToolSearch: false,
    });

    expect(result).toMatchObject({
      errorType: ToolErrorType.TOOL_NOT_REGISTERED,
    });
    if ('error' in result) {
      expect(result.error.message).not.toContain('tool_search');
      expect(result.error.message).toContain(
        'No deferred-tool discovery is available',
      );
    }
  });
});
