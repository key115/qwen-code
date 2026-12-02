/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: src/agents/runtime/agent-context.ts の単体テスト。
// agent-context.ts は Node.js の AsyncLocalStorage（非同期処理をまたいで値を引き継ぐ仕組み。
// Java の ThreadLocal に近いが、スレッドではなく async/await の呼び出しチェーン単位で値が見える）を使い、
// 「今どのエージェントの中で実行中か」（agentId、入れ子の深さ、禁止ツール一覧、使用するモデルのビュー）を保持する。
// 主な利用元: src/tools/agent/agent.ts（サブエージェント起動時の深さ制限）、src/core/coreToolScheduler.ts、
// src/agents/runtime/agent-core.ts など。
// 各 describe は「フレーム（runWith... で開始する実行範囲）の外では未設定、内側では見える、入れ子では内側が優先、
// 並行実行では互いに混ざらない」という性質を、値の種類ごとに確認している。
import { describe, expect, it } from 'vitest';
import {
  canSpawnNestedAgent,
  childLaunchDepth,
  getCurrentAgentDepth,
  getCurrentAgentDisallowedTools,
  getCurrentAgentId,
  getRuntimeContentGenerator,
  isTopLevelSession,
  runWithAgentContext,
  runWithAgentDisallowedTools,
  runWithRuntimeContentGenerator,
  spawnBlockReason,
  type RuntimeContentGeneratorView,
} from './agent-context.js';
import { runWithTeammateIdentity } from '../team/identity.js';
import { runInForkContext } from '../../tools/agent/fork-subagent.js';
import {
  AuthType,
  type ContentGenerator,
  type ContentGeneratorConfig,
} from '../../core/contentGenerator.js';

// 【補足】テスト用のモデルビューを作るヘルパー。同一性（toBe）の比較に使うだけなので中身は最小限。
function makeView(model: string): RuntimeContentGeneratorView {
  return {
    contentGenerator: { tag: model } as unknown as ContentGenerator,
    contentGeneratorConfig: {
      model,
      authType: AuthType.USE_OPENAI,
    } as ContentGeneratorConfig,
  };
}

// 【補足】エージェントごとの禁止ツール一覧（disallowedTools）の伝播を検証する。
describe('agent-context (disallowedTools)', () => {
  it('is undefined outside any frame', () => {
    expect(getCurrentAgentDisallowedTools()).toBeUndefined();
  });

  it('exposes the blocklist inside the frame', async () => {
    await runWithAgentDisallowedTools(['mcp__slack'], async () => {
      expect(getCurrentAgentDisallowedTools()).toEqual(['mcp__slack']);
    });
    expect(getCurrentAgentDisallowedTools()).toBeUndefined();
  });

  it('a nested frame without a blocklist shadows the parent, it does not inherit', async () => {
    // One-level inheritance only: the fork reads its IMMEDIATE parent's
    // blocklist. A nested agent with no disallowedTools of its own must not
    // leak the outer frame's, or a blocklist would become transitive without
    // anyone configuring it.
    //
    // 日本語
    // 継承は1階層だけです。分岐は直近の親の拒否リストを読み取ります。
    // 独自の disallowedTools がない入れ子のエージェントに、
    // さらに外側のフレームの拒否リストを渡さないことを確認します。
    // 渡してしまうと、明示的な設定なしで拒否リストが何階層も伝わります。
    await runWithAgentDisallowedTools(['mcp__slack'], async () => {
      await runWithAgentDisallowedTools(undefined, async () => {
        expect(getCurrentAgentDisallowedTools()).toBeUndefined();
      });
      expect(getCurrentAgentDisallowedTools()).toEqual(['mcp__slack']);
    });
  });
});

// 【補足】現在のエージェント ID の伝播を検証する。await や setTimeout をまたいでも値が保たれること、
// Promise.all で並行に走る 2 つのフレームが互いの値を見ないこと（AsyncLocalStorage の分離）を確認する。
describe('agent-context (agentId)', () => {
  it('returns null outside any frame', () => {
    expect(getCurrentAgentId()).toBeNull();
  });

  it('exposes the agentId inside a frame', async () => {
    await runWithAgentContext('explore-abc', async () => {
      expect(getCurrentAgentId()).toBe('explore-abc');
    });
    expect(getCurrentAgentId()).toBeNull();
  });

  it('propagates across awaits', async () => {
    await runWithAgentContext('outer-1', async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(getCurrentAgentId()).toBe('outer-1');
    });
  });

  it('nested frames shadow the outer agentId', async () => {
    await runWithAgentContext('outer-1', async () => {
      expect(getCurrentAgentId()).toBe('outer-1');
      await runWithAgentContext('inner-2', async () => {
        expect(getCurrentAgentId()).toBe('inner-2');
      });
      expect(getCurrentAgentId()).toBe('outer-1');
    });
  });

  it('isolates concurrent frames', async () => {
    const results: string[] = [];
    await Promise.all([
      runWithAgentContext('a', async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        results.push(getCurrentAgentId() ?? 'null');
      }),
      runWithAgentContext('b', async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        results.push(getCurrentAgentId() ?? 'null');
      }),
    ]);
    expect(results.sort()).toEqual(['a', 'b']);
  });
});

// 【補足】サブエージェントが親と別のモデルを使う場合の ContentGenerator ビューの伝播を検証する。
describe('agent-context (runtimeView)', () => {
  it('returns undefined outside any frame', () => {
    expect(getRuntimeContentGenerator()).toBeUndefined();
  });

  it('exposes the view to code running inside the frame', async () => {
    const view = makeView('qwen3.6-plus');
    const inner = await runWithRuntimeContentGenerator(view, async () =>
      getRuntimeContentGenerator(),
    );
    expect(inner).toBe(view);
    expect(getRuntimeContentGenerator()).toBeUndefined();
  });

  it('isolates sibling runs', async () => {
    const v1 = makeView('model-a');
    const v2 = makeView('model-b');
    const [seen1, seen2] = await Promise.all([
      runWithRuntimeContentGenerator(v1, async () =>
        getRuntimeContentGenerator(),
      ),
      runWithRuntimeContentGenerator(v2, async () =>
        getRuntimeContentGenerator(),
      ),
    ]);
    expect(seen1).toBe(v1);
    expect(seen2).toBe(v2);
  });

  it('propagates through await chains', async () => {
    const view = makeView('chained');
    const seen = await runWithRuntimeContentGenerator(view, async () => {
      await Promise.resolve();
      await Promise.resolve();
      return getRuntimeContentGenerator();
    });
    expect(seen).toBe(view);
  });

  it('lets a nested run shadow the outer view', async () => {
    const outer = makeView('outer');
    const inner = makeView('inner');
    const [seenOuter, seenInner] = await runWithRuntimeContentGenerator(
      outer,
      async () => {
        const before = getRuntimeContentGenerator();
        const after = await runWithRuntimeContentGenerator(inner, async () =>
          getRuntimeContentGenerator(),
        );
        return [before, after];
      },
    );
    expect(seenOuter).toBe(outer);
    expect(seenInner).toBe(inner);
    const outerAgain = await runWithRuntimeContentGenerator(outer, async () => {
      await runWithRuntimeContentGenerator(inner, async () => undefined);
      return getRuntimeContentGenerator();
    });
    expect(outerAgain).toBe(outer);
  });
});

// 【補足】agentId と runtimeView は同じフレームに同居する。片方だけを上書きする入れ子のフレームを作っても、
// もう片方の値は外側から引き継がれることを確認する。
describe('agent-context (merging)', () => {
  it('runtimeView wrap preserves agentId from outer frame', async () => {
    const view = makeView('inner-model');
    await runWithAgentContext('outer-agent', async () => {
      await runWithRuntimeContentGenerator(view, async () => {
        expect(getCurrentAgentId()).toBe('outer-agent');
        expect(getRuntimeContentGenerator()).toBe(view);
      });
      // After the inner run resolves, runtimeView is gone but agentId stays.
      //
      // 日本語
      // 内側の実行が完了した後、runtimeView は消えますが agentId は残ります。
      expect(getCurrentAgentId()).toBe('outer-agent');
      expect(getRuntimeContentGenerator()).toBeUndefined();
    });
  });

  it('agentId wrap preserves runtimeView from outer frame', async () => {
    const view = makeView('outer-model');
    await runWithRuntimeContentGenerator(view, async () => {
      await runWithAgentContext('inner-agent', async () => {
        expect(getRuntimeContentGenerator()).toBe(view);
        expect(getCurrentAgentId()).toBe('inner-agent');
      });
      expect(getRuntimeContentGenerator()).toBe(view);
      expect(getCurrentAgentId()).toBeNull();
    });
  });
});

// 【補足】入れ子の深さ（depth）の検証。最上位のサブエージェントが 0、その子が 1、孫が 2 と自動で増える。
// runWithAgentContext の第 3 引数 depthOverride で深さを固定できる（再開時に使用）。
describe('agent-context (depth) — #3731 Phase 3', () => {
  it('returns 0 outside any frame', () => {
    expect(getCurrentAgentDepth()).toBe(0);
  });

  it('top-level subagent has depth 0', async () => {
    await runWithAgentContext('top', async () => {
      expect(getCurrentAgentDepth()).toBe(0);
    });
  });

  it('auto-increments per nesting: top=0, child=1, grandchild=2', async () => {
    await runWithAgentContext('top', async () => {
      expect(getCurrentAgentDepth()).toBe(0);
      await runWithAgentContext('child', async () => {
        expect(getCurrentAgentDepth()).toBe(1);
        await runWithAgentContext('grandchild', async () => {
          expect(getCurrentAgentDepth()).toBe(2);
        });
        expect(getCurrentAgentDepth()).toBe(1);
      });
      expect(getCurrentAgentDepth()).toBe(0);
    });
    expect(getCurrentAgentDepth()).toBe(0);
  });

  it('sibling subagents at the same nesting level both see the same depth', async () => {
    await runWithAgentContext('parent', async () => {
      await runWithAgentContext('siblingA', async () => {
        expect(getCurrentAgentDepth()).toBe(1);
      });
      await runWithAgentContext('siblingB', async () => {
        expect(getCurrentAgentDepth()).toBe(1);
      });
    });
  });

  it('depthOverride pins the depth for background/foreground resume', async () => {
    // Resume runs from a top-level frame; without the override a resumed
    // nested agent would recompute to depth 0 and regain spawn capacity.
    // Passing the persisted launch depth restores the original level, and a
    // child frame still auto-increments from the restored value.
    //
    // 日本語
    // 再開は最上位フレームから実行されます。
    // 元の値を指定しなければ、入れ子のエージェントの深さを0から再計算してしまいます。
    // 保存した起動時の深さを渡すことで、元の階層と起動制限を保ちます。
    // 子のフレームでは、復元した値から自動で1増えます。
    await runWithAgentContext(
      'resumed',
      async () => {
        expect(getCurrentAgentDepth()).toBe(3);
        await runWithAgentContext('child', async () => {
          expect(getCurrentAgentDepth()).toBe(4);
        });
      },
      3,
    );
  });
});

// 【補足】深さから「子エージェントを起動してよいか」を判定する関数群の検証。
// spawnBlockReason は起動不可の理由を返す: 'depth'（深さ上限）→ 'teammate'（チームメイトは起動不可）→
// 'fork'（フォーク内は起動不可）の順に判定し、問題なければ null。
describe('agent-context (nesting predicates)', () => {
  it('isTopLevelSession: true outside any frame, false inside one', async () => {
    expect(isTopLevelSession()).toBe(true);
    await runWithAgentContext('sub', async () => {
      expect(isTopLevelSession()).toBe(false);
    });
    expect(isTopLevelSession()).toBe(true);
  });

  it('childLaunchDepth: 0 from the top level, parent depth + 1 inside frames', async () => {
    expect(childLaunchDepth()).toBe(0);
    await runWithAgentContext('lvl1', async () => {
      expect(childLaunchDepth()).toBe(1);
      await runWithAgentContext('lvl2', async () => {
        expect(childLaunchDepth()).toBe(2);
      });
    });
  });

  it('canSpawnNestedAgent: child level (1-based) must not exceed maxDepth', async () => {
    // Top level: the child would be a level-1 agent — allowed at max 1.
    //
    // 日本語
    // 最上位からの子はレベル1です。最大レベル1で起動が許可されます。
    expect(canSpawnNestedAgent(1)).toBe(true);
    await runWithAgentContext('lvl1', async () => {
      // Inside a level-1 agent: the child would be level 2.
      //
      // 日本語
      // レベル1のエージェントの中では、子はレベル2になります。
      expect(canSpawnNestedAgent(1)).toBe(false);
      expect(canSpawnNestedAgent(2)).toBe(true);
      await runWithAgentContext('lvl2', async () => {
        // Inside a level-2 agent: the child would be level 3.
        //
        // 日本語
        // レベル2のエージェントの中では、子はレベル3になります。
        expect(canSpawnNestedAgent(2)).toBe(false);
        expect(canSpawnNestedAgent(3)).toBe(true);
      });
    });
  });

  it('canSpawnNestedAgent respects a depthOverride-pinned frame', async () => {
    // A resumed agent pinned at depth 4 must not spawn at max 5 (child would
    // be level 6) even though the resume itself runs from the top level.
    //
    // 日本語
    // 深さ4で再開したエージェントは、最大レベル5なら子を起動できません。子はレベル6になります。
    // 再開そのものが最上位から実行されても結果は同じです。
    await runWithAgentContext(
      'resumed',
      async () => {
        expect(canSpawnNestedAgent(5)).toBe(false);
        expect(canSpawnNestedAgent(6)).toBe(true);
      },
      4,
    );
  });

  it('spawnBlockReason: depth wins first, then teammate, then fork, else null', async () => {
    expect(spawnBlockReason(5)).toBeNull();
    await runWithAgentContext('lvl1', async () => {
      expect(spawnBlockReason(5)).toBeNull();
      expect(spawnBlockReason(1)).toBe('depth');
      await runWithTeammateIdentity(
        {
          agentId: 'scribe@demo',
          agentName: 'scribe',
          teamName: 'demo',
          isTeamLead: false,
        },
        async () => {
          expect(spawnBlockReason(5)).toBe('teammate');
          // A teammate at leaf depth reports depth — the reason order is
          // execute()'s guard order, keeping the user-facing message stable.
          //
          // 日本語
          // 最深階層のチームメイトは、拒否理由として深さを報告します。
          // execute() のガードと同じ順に判定し、ユーザーに表示するメッセージを揃えます。
          expect(spawnBlockReason(1)).toBe('depth');
        },
      );
      await runInForkContext(async () => {
        expect(spawnBlockReason(5)).toBe('fork');
      });
    });
  });
});
