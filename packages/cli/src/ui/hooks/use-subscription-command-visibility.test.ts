/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import {
  logoutCommand,
  upgradeCommand,
} from '../commands/subscription-commands.js';
import { parseSlashCommand } from '../commands/commands.js';
import { CommandKind, type SlashCommand } from '../commands/types.js';
import { useSubscriptionCommandVisibility } from './use-subscription-command-visibility.js';

// 【補足】このファイルの役割: useSubscriptionCommandVisibility（use-subscription-command-visibility.ts）の単体テスト。
// このフックは slashCommandProcessor.ts などから呼ばれ、Qwen サブスクリプション（契約プラン）に
// サインイン済みのときだけ契約専用のスラッシュコマンド（/logout, /upgrade）を一覧に残す。
// ここでは次を検証する:
// 1. サインイン状態が別プロセス/別セッションから変わっても（モデル変更なしで）一覧が更新されること
// 2. 契約以外の認証方式では一覧からも手入力の実行（parseSlashCommand）からも除外されること
// 3. モデル ID が同じでも認証方式の変化に追従し、アンマウント時に購読解除すること
// 4. 同名のユーザー定義コマンドや無関係な hidden コマンドは巻き込まないこと

// 【補足】QwenSubscriptionSession のモック用の共有状態。
// vi.hoisted() は vi.mock() のファクトリより先に評価される値を作るための仕組み
// （vi.mock はファイル先頭へ巻き上げられるため、通常の const はファクトリ実行時点でまだ未定義になる）。
// signedIn: サインイン状態の疑似値、listeners: onChange で登録された通知先。

const account = vi.hoisted(() => ({
  signedIn: true,
  listeners: new Set<() => void>(),
}));
// 【補足】本物のセッションは認証情報ファイルを監視するが、テストではファイル I/O を避けるため差し替える。
// isSignedIn は共有状態を返し、onChange はリスナーを登録して解除関数を返す（実装と同じ契約）。
vi.mock('@qwen-code/qwen-code-core/qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    isSignedIn = () => account.signedIn;
    onChange = (listener: () => void) => {
      account.listeners.add(listener);
      return () => account.listeners.delete(listener);
    };
  },
}));
beforeEach(() => {
  account.signedIn = true;
  account.listeners.clear();
});

// 【補足】テスト対象のコマンド一覧。スプレッド（`{ ...x }`）でコピーするが action 関数は同じ参照のまま。
// filterSubscriptionCommands は action の参照一致で契約専用コマンドを判定するため、コピーでも除外対象になる。
// Object.freeze で読み取り専用にし、フックが元配列を書き換えないことも間接的に保証する。
const commands = Object.freeze([{ ...logoutCommand }, { ...upgradeCommand }]);

// 【補足】別セッション（他の端末のログアウトなど）で認証情報が消えたとき、モデルが変わらなくても
// キャッシュ済みの契約プラン情報を setSubscriptionPlan(undefined) で消し、コマンドを隠すことを確認。
// これが無いと、サインアウト後も古いプラン情報やコマンドが表示され続ける。
it('clears the cached plan when another session removes credentials without changing the model', () => {
  const setSubscriptionPlan = vi.fn();
  const config = {
    getAuthType: () => AuthType.QWEN_SUBSCRIPTION,
    onModelChange: () => () => {},
    setSubscriptionPlan,
  };
  const { result } = renderHook(() =>
    useSubscriptionCommandVisibility(commands, config),
  );
  expect(result.current).toBe(commands);
  act(() => {
    account.signedIn = false;
    account.listeners.forEach((listener) => listener());
  });
  expect(setSubscriptionPlan).toHaveBeenCalledWith(undefined);
  expect(config.getAuthType()).toBe(AuthType.QWEN_SUBSCRIPTION);
  expect(result.current).toEqual([]);
});

// 【補足】未サインイン→サインイン→サインアウトの順に onChange を発火させ、表示が都度切り替わることと、
// アンマウント後にリスナーが全て解除される（listeners.size が 0）ことを確認する。
// 解除漏れがあると、破棄済みのコンポーネントに通知が届きメモリリークになる。
it('refreshes login, logout and external credential removal without a model change', () => {
  account.signedIn = false;
  const config = {
    getAuthType: () => AuthType.QWEN_SUBSCRIPTION,
    onModelChange: () => () => {},
    setSubscriptionPlan: vi.fn(),
  };
  const { result, unmount } = renderHook(() =>
    useSubscriptionCommandVisibility(commands, config),
  );
  expect(result.current).toEqual([]);
  act(() => {
    account.signedIn = true;
    account.listeners.forEach((listener) => listener());
  });
  expect(result.current).toBe(commands);
  act(() => {
    account.signedIn = false;
    account.listeners.forEach((listener) => listener());
  });
  expect(result.current).toEqual([]);
  unmount();
  expect(account.listeners.size).toBe(0);
});

// 【補足】it.each は配列の各値でテストを繰り返す（JUnit の @ParameterizedTest 相当）。`%s` に値が入る。
// 契約以外の認証方式（または未設定）では、一覧から除外されるだけでなく `/logout` 等を手入力しても
// 実行対象にならないこと、元のコマンドオブジェクトに hidden を書き込んでいないこと（非破壊）を確認する。
it.each([
  undefined,
  AuthType.USE_OPENAI,
  AuthType.USE_OPENAI_RESPONSES,
  AuthType.USE_ANTHROPIC,
  AuthType.USE_GEMINI,
  AuthType.USE_VERTEX_AI,
  AuthType.QWEN_OAUTH,
])(
  'removes subscription entries for %s from presentation and manual dispatch',
  (authType) => {
    const config = {
      getAuthType: () => authType,
      onModelChange: () => () => {},
      setSubscriptionPlan: vi.fn(),
    };
    const { result } = renderHook(() =>
      useSubscriptionCommandVisibility(commands, config),
    );

    expect(result.current).toEqual([]);
    for (const command of commands) {
      expect(
        parseSlashCommand(`/${command.name}`, result.current).commandToExecute,
      ).toBeUndefined();
      expect(command.hidden).toBeUndefined();
    }
  },
);

// 【補足】onModelChange は「モデルの変更」を通知するが、同じモデル ID のまま接続先（認証方式）だけが
// 変わる場合もある。通知が来るたびに getAuthType を読み直して判定し直すことを確認する。
// notify はモックの onModelChange に渡されたリスナーを保持し、テスト側から手動で発火させるための変数。
it('updates on connection changes even when the model ID stays the same and unsubscribes', () => {
  let authType = AuthType.QWEN_SUBSCRIPTION;
  let notify: (model: string) => void = () => {};
  const unsubscribe = vi.fn();
  const config = {
    getAuthType: () => authType,
    setSubscriptionPlan: vi.fn(),
    onModelChange: (listener: (model: string) => void) => {
      notify = listener;
      return unsubscribe;
    },
  };
  const { result, unmount } = renderHook(() =>
    useSubscriptionCommandVisibility(commands, config),
  );
  expect(result.current).toBe(commands);

  act(() => {
    authType = AuthType.USE_OPENAI;
    notify('same-model');
  });
  expect(result.current).toEqual([]);

  act(() => {
    authType = AuthType.QWEN_SUBSCRIPTION;
    notify('same-model');
  });
  expect(result.current).toBe(commands);

  unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

// 【補足】ユーザー定義（CommandKind.FILE）の同名コマンドは action が別物なので除外されないことを確認。
// config が null（設定未ロード）だと契約判定は false になるが、それでも無関係なコマンドは残り、
// 既存の hidden フラグもそのまま保たれる。名前一致ではなく action 参照で判定する設計の検証。
it('preserves custom commands with the same names and unrelated hidden commands', () => {
  const customCommands: SlashCommand[] = [
    { ...logoutCommand, kind: CommandKind.FILE, action: vi.fn() },
    { ...upgradeCommand, kind: CommandKind.FILE, action: vi.fn() },
    {
      name: 'other',
      description: 'other',
      kind: CommandKind.BUILT_IN,
      hidden: true,
    },
  ];
  const { result } = renderHook(() =>
    useSubscriptionCommandVisibility(customCommands, null),
  );

  expect(result.current).toEqual(customCommands);
  expect(result.current[0]?.hidden).toBeUndefined();
  expect(result.current[1]?.hidden).toBeUndefined();
  expect(result.current[2]?.hidden).toBe(true);
  for (const command of customCommands) {
    expect(
      parseSlashCommand(`/${command.name}`, result.current).commandToExecute,
    ).toBe(command);
  }
});
