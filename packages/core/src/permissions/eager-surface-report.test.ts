/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * What a deployment's tool-surface settings actually do, configuration by
 * configuration.
 *
 * `tools.eager` is the largest single lever on resident context — in the
 * #12028 sample it takes built-in tool schemas from 21,461 to ~5,868 tokens
 * with no code change — and nothing in the product shows an operator what
 * their list resolves to before they ship it. This file resolves the surface
 * for a handful of realistic configurations and prints it, which is the part of
 * #12333's gate that needs no model: it answers *which tools a configuration
 * withholds*, deterministically, with no registry, network or model.
 *
 * The base semantics it relies on are pinned next door in
 * `permission-manager.test.ts`: which families are exempt from the allowlist,
 * that a deny rule beats eager membership, that `deferred` is not `disabled`,
 * and that `permissions.allow` reshapes nothing. This file does not repeat
 * those. It adds the report, the one mistake a real deployment made, and the
 * monotonicity property that makes a tuned list predictable.
 *
 * Two honest limits:
 *
 * - The status here is the *permission-derived* one. A tool whose own class
 *   sets `shouldDefer=true` (`task_stop`, `monitor`, `computer_use__*`, …) is
 *   on demand regardless, so `registered` means "the settings do not withhold
 *   it", not "its schema is in the first request".
 * - Nothing here says whether the model *thinks to* reach a withheld tool.
 *   That is recall, it needs a real model against a task set, and #12333
 *   records why the existing benchmark cannot ask it today.
 *
 * 日本語
 * 運用環境で使うツールの公開範囲の設定が、構成ごとに何を変えるか確かめます。
 * `tools.eager` はコンテキストに常時載る情報を大きく減らせる設定です。#12028 の例では、コード変更なしに組み込みツールのスキーマを21,461トークンから約5,868トークンに減らしています。運用者が導入前にリストの解決結果を確認できる製品機能はありません。このファイルは実際に近い数種類の設定についてツールの公開範囲を解決し、結果を出力します。これは #12333 の判定のうちモデルを必要としない部分で、設定で先行公開を見送るツールを、レジストリ、ネットワーク、モデルなしで確定的に求めます。
 * 前提となる規則は隣の `permission-manager.test.ts` で検証しています。許可リストの対象外となるツール群、先行登録リストより優先される deny、`deferred` と `disabled` の区別、`permissions.allow` が公開範囲を変えないことです。ここではそれらを繰り返さず、結果の報告、実際の運用環境で起きた設定の誤り、リストを調整したときの単調性を検証します。
 * - ここでの状態は権限設定から得られる状態です。`shouldDefer=true` を設定したクラス（`task_stop`、`monitor`、`computer_use__*` など）は設定にかかわらずオンデマンドです。`registered` は設定が先行公開を抑止しないことを表し、最初のリクエストにスキーマが載ることを保証しません。
 * - モデルが先行公開されなかったツールを自分で探すかどうかは、ここでは分かりません。この再現率には実際のモデルとタスク群が必要です。既存のベンチマークで現状これを測れない理由は #12333 に記録されています。
 */

import { describe, expect, it } from 'vitest';
import { PermissionManager } from './permission-manager.js';
import type {
  PermissionManagerConfig,
  ToolRegistrationStatus,
} from './permission-manager.js';
import { ToolNames } from '../tools/tool-names.js';

function makeConfig(
  opts: Partial<{
    eagerTools: string[];
    permissionsDeny: string[];
  }> = {},
): PermissionManagerConfig {
  return {
    getPermissionsAllow: () => undefined,
    getPermissionsAsk: () => undefined,
    getPermissionsDeny: () => opts.permissionsDeny,
    getCoreTools: () => undefined,
    getEagerTools: () => opts.eagerTools,
    getProjectRoot: () => '/project',
    getCwd: () => '/project',
    getApprovalMode: () => 'default',
  };
}

/** Every built-in tool name, plus one sample from each dynamic family. （すべての組み込みツールの名前に、動的に追加されるツール群の各例を1つずつ加えます。） */
const MCP_SAMPLE = 'mcp__acme__search';
const COMPUTER_USE_SAMPLE = 'computer_use__screenshot';
const ALL_NAMES: readonly string[] = [
  ...Object.values(ToolNames),
  MCP_SAMPLE,
  COMPUTER_USE_SAMPLE,
];

/** The allowlist a file-and-shell deployment would write. （ファイル操作とシェルを使う運用環境の想定の許可リストです。） */
const FILE_WORK_ALLOWLIST = [
  ToolNames.READ_FILE,
  ToolNames.WRITE_FILE,
  ToolNames.EDIT,
  ToolNames.GLOB,
  ToolNames.GREP,
  ToolNames.SHELL,
  ToolNames.SKILL,
];

const WITHOUT_SKILL = FILE_WORK_ALLOWLIST.filter(
  (name) => name !== ToolNames.SKILL,
);

async function resolveSurface(
  config: PermissionManagerConfig,
): Promise<Map<string, ToolRegistrationStatus>> {
  const manager = new PermissionManager(config);
  manager.initialize();
  const surface = new Map<string, ToolRegistrationStatus>();
  for (const name of ALL_NAMES) {
    surface.set(name, await manager.getToolRegistrationStatus(name));
  }
  return surface;
}

function namesWithStatus(
  surface: Map<string, ToolRegistrationStatus>,
  status: ToolRegistrationStatus,
): string[] {
  return [...surface]
    .filter(([, value]) => value === status)
    .map(([name]) => name)
    .sort();
}

const SHAPES = [
  { label: 'default — no allowlist', config: makeConfig() },
  {
    label: 'file work — 7-tool allowlist',
    config: makeConfig({ eagerTools: FILE_WORK_ALLOWLIST }),
  },
  {
    label: 'file work, skill omitted',
    config: makeConfig({ eagerTools: WITHOUT_SKILL }),
  },
  { label: 'empty allowlist', config: makeConfig({ eagerTools: [] }) },
  {
    label: 'whole-tool deny on zoom_image',
    config: makeConfig({ permissionsDeny: [ToolNames.ZOOM_IMAGE] }),
  },
] as const;

describe('eager tool surface per deployment configuration', () => {
  /**
   * Printed, not asserted: the absolute counts depend on which tools exist in
   * this release, and an operator comparing two configurations wants the list
   * of names, not a number that every new tool changes. The assertion is only
   * that each configuration produced a line, so a refactor that silently
   * stopped resolving anything still fails.
   *
   * 日本語
   * 件数は出力するだけで、期待値として固定しません。総数はリリースに含まれるツールに依存し、2つの設定を比べる運用者が必要とするのは、新しいツールが加わるたびに変わる件数より名前の一覧です。各設定から結果が1行出ることだけを検証し、リファクタリングによって何も解決しなくなれば失敗するようにします。
   */
  it('prints the resolved surface for each configuration', async () => {
    const lines: string[] = [];
    for (const { label, config } of SHAPES) {
      const surface = await resolveSurface(config);
      const withheld = namesWithStatus(surface, 'deferred');
      const removed = namesWithStatus(surface, 'disabled');
      lines.push(
        `${label}: ${namesWithStatus(surface, 'registered').length} registered, ` +
          `${withheld.length} withheld, ${removed.length} removed`,
      );
      if (withheld.length > 0) lines.push(`  withheld: ${withheld.join(', ')}`);
      if (removed.length > 0) lines.push(`  removed:  ${removed.join(', ')}`);
    }
    console.log(`\n${lines.join('\n')}\n`);
    expect(lines.length).toBeGreaterThanOrEqual(SHAPES.length);
  });

  /**
   * The trap that broke the skill route in the session behind #12028: an
   * allowlist that omits `skill` withholds it, while the skill *listing* stays
   * in the prompt regardless — the model is told which skills exist and then
   * has no declared tool to load one with. Recoverable through ToolSearch, but
   * only if the model thinks to look, which is the half this file cannot
   * measure. Asserted both ways so the trap cannot become invisible.
   *
   * 日本語
   * #12028 のセッションでスキルの経路を壊した設定です。許可リストに `skill` がないと先行公開されませんが、プロンプトにはスキルの一覧が常に残ります。モデルには使えるスキルを示しているのに、それを読み込むためのツールが宣言されません。モデルが検索を思いつけば ToolSearch で回復できますが、その点はこのファイルでは測れません。この設定の影響が見えなくならないよう、両方の状態を検証します。
   */
  it('withholds skill when an allowlist omits it', async () => {
    const withSkill = await resolveSurface(
      makeConfig({ eagerTools: FILE_WORK_ALLOWLIST }),
    );
    const withoutSkill = await resolveSurface(
      makeConfig({ eagerTools: WITHOUT_SKILL }),
    );

    expect(withSkill.get(ToolNames.SKILL)).toBe('registered');
    expect(withoutSkill.get(ToolNames.SKILL)).toBe('deferred');
  });

  /**
   * Monotonicity: a shorter allowlist withholds a superset. Without it, a
   * future exemption could make a narrower configuration withhold *less*, and
   * an operator tuning the list would be reading a number that does not move in
   * the direction they expect.
   *
   * 日本語
   * 単調性を検証します。短い許可リストが先行公開を見送るツールの集合は、長い許可リストで見送る集合を含みます。この性質がなければ、今後の例外追加によって、設定を狭くしたときに見送るツールが減り、運用者がリストを調整しても数値が想定した方向に動かなくなります。
   */
  it('withholds a superset as the allowlist narrows', async () => {
    const wide = await resolveSurface(
      makeConfig({ eagerTools: FILE_WORK_ALLOWLIST }),
    );
    const narrow = await resolveSurface(makeConfig({ eagerTools: [] }));
    const wideWithheld = new Set(namesWithStatus(wide, 'deferred'));
    const narrowWithheld = new Set(namesWithStatus(narrow, 'deferred'));

    for (const name of wideWithheld) {
      expect(narrowWithheld.has(name)).toBe(true);
    }
    expect(narrowWithheld.size).toBeGreaterThan(wideWithheld.size);
  });

  /**
   * The extreme a deployment might actually try — `"eager": []` — compared
   * against the baseline rather than against an empty expectation: whatever a
   * release removes by other means, the allowlist must not add to it. This is
   * the #9827 / #10075 guarantee at the one setting where "withhold everything"
   * could most easily turn into "remove everything".
   *
   * 日本語
   * 運用環境で実際に使い得る極端な設定 `"eager": []` を、空という固定の期待値ではなく基準となる構成と比較します。あるリリースで別の方法により除外されたツールが何であれ、許可リストによって除外対象を増やしてはいけません。「すべて先行公開を見送る」が「すべて除外する」になりやすい設定で、#9827 と #10075 の保証を確認します。
   */
  it('removes nothing that the baseline configuration keeps', async () => {
    const baseline = await resolveSurface(makeConfig());
    const narrow = await resolveSurface(makeConfig({ eagerTools: [] }));

    expect(namesWithStatus(narrow, 'disabled')).toEqual(
      namesWithStatus(baseline, 'disabled'),
    );
  });
});
