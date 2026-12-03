/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { resolveHookSettingsForConfig } from './hook-settings.js';

// 【補足】このファイルの役割: hook-settings.ts の resolveHookSettingsForConfig() の単体テスト。
// この関数は起動時（config.ts の loadCliConfig()）と `/hooks` 再読み込み
// （ui/commands/hooksCommand.ts）の両方から呼ばれ、Config に渡すフック設定
// （systemHooks / userHooks / projectHooks / hooks）を決める。
// ここでは次の規則を検証する:
//   1. ベア/安全モードではフックを一切読み込まない
//   2. スコープ別フックが渡されたら、それをそのまま使い、マージ済み hooks は捨てる
//   3. スコープ別フックの欠けたフィールドをマージ済み hooks で埋めない（二重登録防止）
//   4. スコープ別フックがまったく無いときだけマージ済み hooks を使う

describe('resolveHookSettingsForConfig', () => {
  const merged = { Stop: [] };
  const system = { SessionStart: [] };
  const user = { PreToolUse: [] };
  const project = { PostToolUse: [] };
  // 【補足】各スコープに別々のイベント名を持たせたダミー値。toBe（参照一致）で
  // 「どの入力がどの出力フィールドに渡ったか」を判別できるようにしている。

  // 【補足】第 3 引数 hooksDisabled=true（ベア/安全モード）なら、入力があっても
  // すべて undefined になることを確認。安全モードで任意コマンドのフックが走らないための保証。
  it('loads no hooks when hooks are disabled by bare or safe mode', () => {
    expect(
      resolveHookSettingsForConfig(
        merged,
        { systemHooks: system, userHooks: user, projectHooks: project },
        true,
      ),
    ).toEqual({
      systemHooks: undefined,
      userHooks: undefined,
      projectHooks: undefined,
      hooks: undefined,
    });
  });

  // 【補足】スコープ別フックが渡された場合、各スコープは同じオブジェクト参照のまま渡され、
  // マージ済み hooks は undefined になる（同じフックを二重に登録しないため）。
  it('passes every scope through and drops the merged hooks once scopes are supplied', () => {
    const resolved = resolveHookSettingsForConfig(
      merged,
      { systemHooks: system, userHooks: user, projectHooks: project },
      false,
    );

    expect(resolved).toEqual({
      systemHooks: system,
      userHooks: user,
      projectHooks: project,
      hooks: undefined,
    });
    expect(resolved.systemHooks).toBe(system);
    expect(resolved.userHooks).toBe(user);
    expect(resolved.projectHooks).toBe(project);
  });

  it('does not fill a scope without hooks from the merged hooks', () => {
    // The merged hooks contain the system and user scopes too; reading them
    // as user hooks mislabelled system hooks and registered them twice.
    //
    // 日本語
    // マージ済みのフックはシステムとユーザーのスコープも含む。
    // すべてをユーザー由来と扱うと、システムフックの出所が誤表示され、二重に登録された。
    const resolved = resolveHookSettingsForConfig(
      merged,
      { systemHooks: undefined, userHooks: undefined, projectHooks: project },
      false,
    );

    expect(resolved.userHooks).toBeUndefined();
    expect(resolved.systemHooks).toBeUndefined();
    expect(resolved.projectHooks).toBe(project);
    expect(resolved.hooks).toBeUndefined();
  });

  // 【補足】separated 引数が undefined（スコープを分離できない呼び出し元）の場合だけ、
  // マージ済み hooks をそのまま hooks に入れる代替経路を通ることを確認。
  it('falls back to the merged hooks only when no separated hooks were supplied', () => {
    const resolved = resolveHookSettingsForConfig(merged, undefined, false);

    expect(resolved).toEqual({ hooks: merged });
    expect(resolved.hooks).toBe(merged);
    expect(resolved.systemHooks).toBeUndefined();
    expect(resolved.userHooks).toBeUndefined();
    expect(resolved.projectHooks).toBeUndefined();
  });
});
