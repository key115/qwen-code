import { describe, expect, it } from 'vitest';
import type { DaemonWorkspaceAgentSummary } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  canModifyAgent,
  filterAgents,
  isOverridden,
  preserveAgentSelection,
} from './agents-manager-logic';

// 【補足】このファイルの役割: agents-manager-logic.ts の純粋関数の単体テスト。
// 対象関数はエージェント管理画面 AgentsManagerPage.tsx で、一覧の絞り込み（filterAgents）、
// 再取得後の選択維持（preserveAgentSelection）、上書き表示（isOverridden）、
// 編集・削除ボタンの可否（canModifyAgent）に使われる。React も DOM も使わない。

// 【補足】テスト用の固定データ（4 件）。インデックスで参照されるので並び順に意味がある:
//   [0] code-reviewer（project レベル）
//   [1] code-reviewer（user レベル）— [0] と同名。project が優先されるため「上書きされた」側になる
//   [2] Explore（builtin＝組み込み。編集不可）
//   [3] ext-helper（extension＝拡張機能提供。編集不可）
// `const agents: DaemonWorkspaceAgentSummary[]` の型注釈で、デーモン SDK の型に合わない
// フィクスチャはコンパイル時（typecheck）に検出される。
const agents: DaemonWorkspaceAgentSummary[] = [
  {
    kind: 'agent',
    name: 'code-reviewer',
    description: 'Reviews code',
    level: 'project',
    isBuiltin: false,
    hasTools: true,
  },
  {
    kind: 'agent',
    name: 'code-reviewer',
    description: 'User-level reviewer',
    level: 'user',
    isBuiltin: false,
    hasTools: false,
  },
  {
    kind: 'agent',
    name: 'Explore',
    description: 'Fast explorer',
    level: 'builtin',
    isBuiltin: true,
    hasTools: true,
  },
  {
    kind: 'agent',
    name: 'ext-helper',
    description: 'Extension agent',
    level: 'extension',
    isBuiltin: false,
    hasTools: false,
    extensionName: 'my-ext',
  },
];

describe('agents manager logic', () => {
  // 【補足】名前の部分一致検索が大文字小文字を区別しないこと（'CODE' で code-reviewer 2 件、
  // 'explore' で Explore）と、該当なしで空配列になることを確認する。
  it('filters agents by name query (case-insensitive)', () => {
    expect(filterAgents(agents, 'CODE')).toEqual([agents[0], agents[1]]);
    expect(filterAgents(agents, 'explore')).toEqual([agents[2]]);
    expect(filterAgents(agents, 'nonexistent')).toEqual([]);
  });

  // 【補足】第 3 引数のレベル絞り込みの検証。検索文字列が空なら全件対象で、レベルだけで絞られる。
  // 3 つ目は同名エージェントのうち user レベル側だけが選ばれることを確認している。
  it('filters agents by level', () => {
    expect(filterAgents(agents, '', 'project')).toEqual([agents[0]]);
    expect(filterAgents(agents, '', 'builtin')).toEqual([agents[2]]);
    expect(filterAgents(agents, 'code', 'user')).toEqual([agents[1]]);
  });

  // 【補足】検索文字列とレベルが AND 条件で組み合わさることの検証（名前が一致してもレベルが違えば除外）。
  it('combines query and level filter', () => {
    expect(filterAgents(agents, 'code', 'project')).toEqual([agents[0]]);
    expect(filterAgents(agents, 'code', 'builtin')).toEqual([]);
  });

  // 【補足】一覧の再取得後に選択を維持する処理の検証。
  //   - 存在する選択（Explore / builtin）は一覧中の同じオブジェクトを返す（toBe は参照の同一性を比較）
  //   - 削除済みエージェントの選択は null（選択解除）
  //   - そもそも未選択（null）なら null
  it('preserves only a selection that still exists', () => {
    expect(
      preserveAgentSelection({ name: 'Explore', level: 'builtin' }, agents),
    ).toBe(agents[2]);
    expect(
      preserveAgentSelection({ name: 'removed', level: 'project' }, agents),
    ).toBeNull();
    expect(preserveAgentSelection(null, agents)).toBeNull();
  });

  // 【補足】同名エージェントが複数レベルに存在する（名前が「隠される（shadowed）」）場合でも、
  // 名前だけで照合して project 側に選択がすり替わらず、選んでいた user 側が維持されることの検証。
  // これが選択キーを name + level の組にしている理由。
  it('preserves the selected level when names are shadowed', () => {
    expect(
      preserveAgentSelection({ name: 'code-reviewer', level: 'user' }, agents),
    ).toBe(agents[1]);
  });

  // 【補足】上書き判定の検証。同名の project レベルがある user レベル（[1]）だけが true。
  // project レベル自身（[0]）や builtin（[2]）は判定対象外なので false。
  it('detects overridden user-level agents', () => {
    expect(isOverridden(agents[1], agents)).toBe(true);
    expect(isOverridden(agents[0], agents)).toBe(false);
    expect(isOverridden(agents[2], agents)).toBe(false);
  });

  // 【補足】編集・削除可否の検証。ファイルで管理される project / user レベルは変更可能、
  // builtin（組み込み）と extension（拡張機能が提供）は読み取り専用。
  it('identifies modifiable agents', () => {
    expect(canModifyAgent(agents[0])).toBe(true);
    expect(canModifyAgent(agents[1])).toBe(true);
    expect(canModifyAgent(agents[2])).toBe(false);
    expect(canModifyAgent(agents[3])).toBe(false);
  });
});
