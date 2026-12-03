/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  crossSessionMessagingOffScope,
  crossSessionMessagingSuppression,
  isCrossSessionMessagingActive,
  isCrossSessionMessagingEnabled,
  isCrossSessionMessagingOptedIn,
} from './enabled.js';

// 【補足】このファイルの役割: ./enabled.ts の判定関数群（セッション間メッセージング
// cross-session messaging の有効/無効判定と、無効化の原因スコープ特定）の単体テスト。
// これらの関数は対話 UI（ui/startInteractiveUI.tsx）、ACP エージェント（acp-integration/acpAgent.ts）、
// `/peers` コマンド（ui/commands/peers-command.ts）から共通に使われるため、
// 「何をオンとみなすか」の定義がずれないようにここで仕様を固定している。
// 関数の引数は構造的型（必要なプロパティだけの形）なので、LoadedSettings や Config の
// 本物を作らず、小さなオブジェクトリテラルを直接渡してテストしている（モックは不要）。

// 【補足】設定値 `agents.crossSessionMessaging` だけを見た判定。未設定は既定値 true とみなし、
// 理解できない値は安全側（オフ）に倒すことを確認する。
describe('isCrossSessionMessagingEnabled', () => {
  it('is on when nothing set the key', () => {
    expect(isCrossSessionMessagingEnabled(undefined)).toBe(true);
    expect(isCrossSessionMessagingEnabled({})).toBe(true);
    expect(isCrossSessionMessagingEnabled({ agents: {} })).toBe(true);
    expect(
      isCrossSessionMessagingEnabled({
        agents: { crossSessionMessaging: undefined },
      }),
    ).toBe(true);
  });

  it('is on when set to true', () => {
    expect(
      isCrossSessionMessagingEnabled({
        agents: { crossSessionMessaging: true },
      }),
    ).toBe(true);
  });

  it('is off when set to false', () => {
    expect(
      isCrossSessionMessagingEnabled({
        agents: { crossSessionMessaging: false },
      }),
    ).toBe(false);
  });

  // 【補足】文字列 'true' や 1 のような「それっぽい」値もオフになることを確認する。
  // 曖昧な値でソケットを開いてしまう（他プロセスから書き込める窓口ができる）のを防ぐため。
  it('fails closed on a value it does not recognize', () => {
    for (const value of ['yes', 'true', 1, null, {}, []]) {
      expect(
        isCrossSessionMessagingEnabled({
          agents: { crossSessionMessaging: value },
        }),
      ).toBe(false);
    }
  });
});

// 【補足】起動フラグ（--safe-mode / --bare）による抑止（suppression）の種類を返す関数のテスト。
// 引数は Config の代わりに、isSafeMode / getBareMode だけを持つオブジェクトを渡している。
describe('crossSessionMessagingSuppression', () => {
  it('names the session-level suppression in force', () => {
    expect(crossSessionMessagingSuppression({ isSafeMode: () => true })).toBe(
      'safe-mode',
    );
    expect(crossSessionMessagingSuppression({ getBareMode: () => true })).toBe(
      'bare',
    );
    // Both on: safe mode is the stronger claim about what this session may
    // touch, so it is the more useful one to name.
    // 両方オンの場合: safe mode の方が「このセッションが何に触れてよいか」についてより強い主張なので、
    // 原因として示すにはこちらの方が役に立つ。
    expect(
      crossSessionMessagingSuppression({
        isSafeMode: () => true,
        getBareMode: () => true,
      }),
    ).toBe('safe-mode');
  });

  it('is undefined when neither flag is set, or no config can answer', () => {
    expect(
      crossSessionMessagingSuppression({
        isSafeMode: () => false,
        getBareMode: () => false,
      }),
    ).toBeUndefined();
    // `CommandContext['services']['config']` is `Config | null`, and a test
    // double may model neither flag. Neither absence is a suppression: they
    // are what a reader with no runtime to consult sees.
    // `CommandContext['services']['config']` は `Config | null` 型であり、テストダブルは
    // どちらのフラグもモデル化していないことがある。どちらの「無い」状態も抑止ではない:
    // 問い合わせるランタイムを持たない読み手から見える状態そのものだからだ。
    expect(crossSessionMessagingSuppression(null)).toBeUndefined();
    expect(crossSessionMessagingSuppression(undefined)).toBeUndefined();
    expect(crossSessionMessagingSuppression({})).toBeUndefined();
  });
});

// 【補足】最終判定（設定値 AND 抑止なし）のテスト。実際にこのセッションが受信箱（inbox）ソケットを
// 開き、レジストリに自分の場所を公開するかどうかはこの関数の結果で決まる。
describe('isCrossSessionMessagingActive', () => {
  const on = { agents: { crossSessionMessaging: true } };
  const off = { agents: { crossSessionMessaging: false } };
  const unrestricted = { isSafeMode: () => false, getBareMode: () => false };

  it('is on when the setting is on and no suppression is in force', () => {
    expect(isCrossSessionMessagingActive(on, unrestricted)).toBe(true);
    // An unset key is on, so it stays on with nothing suppressing it.
    // 未設定のキーはオン扱いなので、抑止がなければオンのまま。
    expect(isCrossSessionMessagingActive({}, unrestricted)).toBe(true);
  });

  // Each suppression on its own: a gate answering for only one of them
  // would leave the other binding an inbox and publishing its socket path.
  // 抑止を 1 つずつ単独で確認する: 片方にしか反応しないゲートだと、もう片方のモードでは
  // 受信箱をバインドしソケットパスを公開してしまうため。
  it('is off under either suppression whatever the setting says', () => {
    expect(isCrossSessionMessagingActive(on, { isSafeMode: () => true })).toBe(
      false,
    );
    expect(isCrossSessionMessagingActive(on, { getBareMode: () => true })).toBe(
      false,
    );
  });

  it('is off when the setting is off even with no suppression', () => {
    expect(isCrossSessionMessagingActive(off, unrestricted)).toBe(false);
  });
});

// 【補足】1 つの設定スコープ（user / workspace / system 等）の設定ファイル内容を模したヘルパー。
// `{ crossSessionMessaging }` はプロパティ名と変数名が同じときの省略記法（shorthand property）。
const file = (crossSessionMessaging: unknown) => ({
  settings: { agents: { crossSessionMessaging } },
});

// 【補足】「本人（ユーザー）が明示的に true と書いたか」を判定する関数のテスト。
// マージ後の値が true でも、運用者（operator）が配布した system 設定由来なら本人の同意とはみなさない。
// workspace の true は、ワークスペースが信頼済み（isTrusted）かつ workspace 設定が有効なときだけ数える。
describe('isCrossSessionMessagingOptedIn', () => {
  it('counts a true the user wrote', () => {
    expect(
      isCrossSessionMessagingOptedIn({
        merged: { agents: { crossSessionMessaging: true } },
        user: file(true),
      }),
    ).toBe(true);
  });

  it('counts a true in this workspace only while its settings are in force', () => {
    const scopes = {
      merged: {},
      workspace: file(true),
    };
    expect(isCrossSessionMessagingOptedIn(scopes)).toBe(false);
    expect(
      isCrossSessionMessagingOptedIn({
        ...scopes,
        isTrusted: true,
        workspaceSettingsActive: true,
      }),
    ).toBe(true);
  });

  it('does not count an operator-provided true', () => {
    // A fleet's system-defaults file was not written by the person at
    // this session; the merged value is true all the same.
    // フリート（多数の端末）向けの system-defaults ファイルは、このセッションを使っている本人が
    // 書いたものではない。それでもマージ後の値は同じく true になる（だから区別が必要）。
    // 【補足】`as const` で配列要素をリテラル型 'system' | 'systemDefaults' に固定し、
    // `[operator]:` の計算プロパティ名が型エラーにならないようにしている。
    for (const operator of ['system', 'systemDefaults'] as const) {
      expect(
        isCrossSessionMessagingOptedIn({
          merged: { agents: { crossSessionMessaging: true } },
          [operator]: file(true),
        }),
      ).toBe(false);
    }
  });
});

// 【補足】メッセージングがオフのとき「どのスコープの設定がオフにしたか」を返す関数のテスト。
// 結果は `/peers` 等でユーザーに「どこを直せばオンにできるか」を伝える文言に使われる。
// 優先順位: system が書いていれば常に system → 効いている値と一致するスコープ。
describe('crossSessionMessagingOffScope', () => {
  const off = { agents: { crossSessionMessaging: false } };

  it('is undefined while messaging is on', () => {
    expect(crossSessionMessagingOffScope({ merged: {} })).toBeUndefined();
  });

  it('names System whenever System sets the key', () => {
    expect(
      crossSessionMessagingOffScope({
        merged: off,
        system: file(false),
        user: file(false),
      }),
    ).toBe('system');
  });

  it('names the user scope when its value is the one in force', () => {
    expect(
      crossSessionMessagingOffScope({ merged: off, user: file(false) }),
    ).toBe('user');
    // An unrecognized value is off too, and is still the user's.
    // 理解できない値もオフ扱いであり、その原因は依然として user スコープ。
    expect(
      crossSessionMessagingOffScope({
        merged: { agents: { crossSessionMessaging: 'yes' } },
        user: file('yes'),
      }),
    ).toBe('user');
  });

  it('keeps system defaults apart from System', () => {
    expect(
      crossSessionMessagingOffScope({
        merged: off,
        systemDefaults: file(false),
      }),
    ).toBe('system-defaults');
  });

  // 【補足】crossSessionMessaging は workspace が「厳しくする方向にだけ」上書きできる設定
  // （WORKSPACE_TIGHTEN_ONLY_SETTINGS）なので、workspace の false は user の true に勝つ。
  it('names the workspace when a kept workspace false outranks a user true', () => {
    expect(
      crossSessionMessagingOffScope({
        merged: off,
        user: file(true),
        workspace: file(false),
        isTrusted: true,
        workspaceSettingsActive: true,
      }),
    ).toBe('workspace');
  });

  // 【補足】スコープ別の値が渡されない（merged だけ）場合は出所を推測せず undefined を返す。
  it('cannot trace a value when only merged settings are known', () => {
    expect(crossSessionMessagingOffScope({ merged: off })).toBeUndefined();
  });
});
