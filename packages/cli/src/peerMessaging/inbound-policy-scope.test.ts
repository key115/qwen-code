/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { SettingScope, type LoadedSettings } from '../config/settings.js';
import { inboundPolicyScope } from './inbound-policy-scope.js';

// 【補足】このファイルの役割: ./inbound-policy-scope.ts の inboundPolicyScope() の単体テスト。
// 他セッションからの受信ポリシー（`agents.crossSessionInbound`: 'accept' / 'hold' / 'refuse' 等）の
// マージ後の値が「どの設定スコープ由来か」を正しく特定できるかを検証する。
// この結果は保留（hold）理由の表示文言にだけ使われる（呼び出し元: ui/startInteractiveUI.tsx、
// ui/AppContainer.tsx）。誤ったスコープを示すと、ユーザーが関係ない設定ファイルを直しに行ってしまう。
// 判定順序の要点: System は常に勝つ → user と一致 → systemDefaults と一致（'system' と報告）
// → 信頼済み workspace と一致。

// 【補足】ポリシー値は不正な形も含めて試すため、型をあえて unknown にしている。
type Policy = unknown;

/**
 * The merge itself is pinned in settings.test.ts; this helper only stands
 * in for its result so each case states the per-scope values and the
 * merged value the merge would have produced from them.
 *
 * 日本語
 * マージ処理そのものは settings.test.ts で固定（検証）済み。このヘルパーはその結果を
 * 代わりに用意するだけで、各テストケースは「スコープ別の値」と「それらからマージが
 * 生み出したはずのマージ後の値」を明示的に記述する。
 *
 * 【補足】本物の LoadedSettings を組み立てる代わりに、inboundPolicyScope() が使う
 * merged / forScope() / isTrusted / workspaceSettingsActive だけを持つ偽オブジェクトを返す。
 * `as unknown as LoadedSettings` は型チェックを一度 unknown 経由で回避する二段キャスト
 * （Java の強制キャストに近く、実行時の検査はない）。isTrusted と workspaceSettingsActive は
 * 省略時 true（`??` は左辺が null/undefined のときだけ右辺を使う演算子）。
 */
function loaded(values: {
  merged: Policy;
  user?: Policy;
  workspace?: Policy;
  system?: Policy;
  systemDefaults?: Policy;
  isTrusted?: boolean;
  workspaceSettingsActive?: boolean;
}): LoadedSettings {
  const file = (policy: Policy) => ({
    settings:
      policy === undefined ? {} : { agents: { crossSessionInbound: policy } },
  });
  const byScope = {
    [SettingScope.User]: file(values.user),
    [SettingScope.Workspace]: file(values.workspace),
    [SettingScope.System]: file(values.system),
    [SettingScope.SystemDefaults]: file(values.systemDefaults),
  };
  return {
    merged:
      values.merged === undefined
        ? {}
        : { agents: { crossSessionInbound: values.merged } },
    forScope: (scope: SettingScope) => byScope[scope],
    isTrusted: values.isTrusted ?? true,
    workspaceSettingsActive: values.workspaceSettingsActive ?? true,
  } as unknown as LoadedSettings;
}

describe('inboundPolicyScope', () => {
  it('is undefined when no scope sets the key', () => {
    expect(inboundPolicyScope(loaded({ merged: undefined }))).toBeUndefined();
  });

  it('names the user when only the user set it', () => {
    expect(inboundPolicyScope(loaded({ merged: 'hold', user: 'hold' }))).toBe(
      'user',
    );
  });

  // 【補足】crossSessionInbound は workspace が「より厳しい値」に限って上書きできる設定。
  // workspace の 'refuse' が user の 'accept' に勝ってマージ値になった場合は workspace が出所。
  it('names the workspace when its stricter value is the one in force', () => {
    expect(
      inboundPolicyScope(
        loaded({ merged: 'refuse', user: 'accept', workspace: 'refuse' }),
      ),
    ).toBe('workspace');
    expect(
      inboundPolicyScope(loaded({ merged: 'hold', workspace: 'hold' })),
    ).toBe('workspace');
  });

  // 【補足】同じ値なら user を優先して報告する（workspace は単に繰り返しているだけで、
  // workspace 設定を消しても結果は変わらないため）。
  it('names the user when the workspace merely repeats the user value', () => {
    expect(
      inboundPolicyScope(
        loaded({ merged: 'hold', user: 'hold', workspace: 'hold' }),
      ),
    ).toBe('user');
  });

  // 【補足】workspace の 'hold' は user の 'refuse' より緩いのでマージで捨てられる。
  // 単に「キーを書いている」だけのスコープを答えてはいけないことを確認する。
  it('names the user when the workspace value was dropped as looser', () => {
    expect(
      inboundPolicyScope(
        loaded({ merged: 'refuse', user: 'refuse', workspace: 'hold' }),
      ),
    ).toBe('user');
  });

  // 【補足】System（運用者が強制する設定）はすべてを上書きするため、他の値に関係なく 'system'。
  it('names System whenever System sets the key', () => {
    expect(
      inboundPolicyScope(
        loaded({
          merged: 'accept',
          user: 'hold',
          workspace: 'refuse',
          system: 'accept',
        }),
      ),
    ).toBe('system');
  });

  // 【補足】SystemDefaults も運用者が用意するものなので、区別せず 'system' と報告する。
  it('reports SystemDefaults as system', () => {
    expect(
      inboundPolicyScope(loaded({ merged: 'hold', systemDefaults: 'hold' })),
    ).toBe('system');
  });

  it('reports SystemDefaults when the workspace repeats its value', () => {
    expect(
      inboundPolicyScope(
        loaded({
          merged: 'hold',
          workspace: 'hold',
          systemDefaults: 'hold',
        }),
      ),
    ).toBe('system');
  });

  // 【補足】信頼されていない（isTrusted: false）ワークスペースの設定はマージに使われないので、
  // 値がたまたま一致しても workspace を出所とはしない（undefined を返す）。
  it('does not attribute a raw untrusted workspace value', () => {
    expect(
      inboundPolicyScope(
        loaded({ merged: 'hold', workspace: 'hold', isTrusted: false }),
      ),
    ).toBeUndefined();
  });

  // 【補足】オブジェクトのような不正な値でも、マージ時に複製（clone）されて参照は別物になる。
  // そのため === ではなく深い比較（isDeepStrictEqual）で一致判定していることを確認する。
  it('matches an effective malformed workspace value after merge cloning', () => {
    expect(
      inboundPolicyScope(
        loaded({
          merged: { policy: 'hold' },
          user: 'accept',
          workspace: { policy: 'hold' },
        }),
      ),
    ).toBe('workspace');
  });
});
