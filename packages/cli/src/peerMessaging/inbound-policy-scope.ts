/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PolicyScope } from '@qwen-code/qwen-code-core';
import { isDeepStrictEqual } from 'node:util';
import { SettingScope, type LoadedSettings } from '../config/settings.js';

/**
 * Which scope produced the merged `agents.crossSessionInbound` value.
 *
 * Only the wording of a hold cause depends on this: the gate reads the
 * merged value and decides from that alone. The scopes are checked in
 * the order the merge lets them win — System overrides everything, a
 * workspace value survives only when it is stricter than the operator
 * values, and the user value stands otherwise — so the answer is the scope
 * whose value is the one in force, not merely a scope that mentions the key.
 * SystemDefaults is reported as `system`: it is operator-provided too.
 *
 * 日本語
 * マージ後の `agents.crossSessionInbound` 値を生み出した設定スコープはどれか。
 *
 * これに依存するのは「保留（hold）理由」の文言だけで、ゲート自体はマージ後の値だけを見て
 * 判断する。スコープはマージで勝つ順に調べる — System はすべてを上書きし、workspace の値は
 * 運用者（operator）側の値より厳しい場合にのみ生き残り、それ以外は user の値が有効 —
 * したがって答えは「単にキーを書いているスコープ」ではなく「実際に効いている値を持つスコープ」。
 * SystemDefaults も運用者が用意するものなので `system` として報告する。
 *
 * 【補足】このファイルの役割: 他セッションからの受信ポリシーの出所スコープを判定する。
 * 呼び出し元: packages/cli/src/ui/startInteractiveUI.tsx（getPolicyScope）と
 * packages/cli/src/ui/AppContainer.tsx。戻り値 undefined は、マージ後の値が未設定か、
 * 出所スコープを特定できない（System/user/systemDefaults に値が無く、workspace も一致しない）場合。
 */
export function inboundPolicyScope(
  settings: LoadedSettings,
): PolicyScope | undefined {
  const merged = settings.merged.agents?.crossSessionInbound;
  if (merged === undefined) return undefined;
  const valueIn = (scope: SettingScope): unknown =>
    settings.forScope(scope).settings.agents?.crossSessionInbound;

  // 【補足】判定手順:
  // 1. System に値があれば常に勝つので 'system'。
  // 2. マージ値と完全一致（isDeepStrictEqual = オブジェクトの深い比較、Java の equals 的）
  //    するスコープを user → systemDefaults → workspace の順に探す。
  //    workspace は信頼済み（isTrusted）かつ workspace 設定が有効な場合のみ候補になる。
  // 3. 一致しなければ、値を持つスコープ（user → systemDefaults の順。workspace は対象外）へフォールバックする。
  if (valueIn(SettingScope.System) !== undefined) return 'system';
  const user = valueIn(SettingScope.User);
  const systemDefaults = valueIn(SettingScope.SystemDefaults);
  const workspace = valueIn(SettingScope.Workspace);

  if (isDeepStrictEqual(user, merged)) return 'user';
  if (isDeepStrictEqual(systemDefaults, merged)) return 'system';
  if (
    settings.isTrusted &&
    settings.workspaceSettingsActive &&
    isDeepStrictEqual(workspace, merged)
  ) {
    return 'workspace';
  }
  if (user !== undefined) return 'user';
  if (systemDefaults !== undefined) return 'system';
  return undefined;
}
