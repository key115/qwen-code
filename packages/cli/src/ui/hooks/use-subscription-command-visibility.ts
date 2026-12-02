/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { filterSubscriptionCommands } from '../commands/subscription-commands.js';
import type { SlashCommand } from '../commands/types.js';

// 【補足】このファイルの役割: Qwen サブスクリプション（契約プラン）へのサインイン状態に応じて、
// スラッシュコマンド一覧から契約専用コマンド（logout / upgrade）を出し分けるフック群。
// - useSubscriptionSignedIn: サインイン状態を真偽値で返す。
//   呼び出し元: packages/cli/src/ui/components/ModelDialog.tsx、ui/opentui/opentui-dialog-mount.tsx。
// - useSubscriptionCommandVisibility: 表示すべきコマンド一覧を返す。
//   呼び出し元: packages/cli/src/ui/hooks/slashCommandProcessor.ts、ui/opentui/input-prompt.tsx、
//   ui/opentui/opentui-app-shell.tsx。
// サインイン状態は packages/core/src/qwen/subscription-session.ts の QwenSubscriptionSession が
// 管理し（認証情報ファイルを監視）、onChange で変更を通知する。

// 【補足】QwenSubscriptionSession を外部ストアとして useSyncExternalStore で購読する。
// useMemo でインスタンスをマウント中 1 つに固定し、subscribe/getSnapshot も useCallback で安定化
// させている（参照が変わると React が毎回購読し直してしまうため）。
export function useSubscriptionSignedIn(): boolean {
  const session = useMemo(() => new QwenSubscriptionSession(), []);
  const subscribe = useCallback(
    (listener: () => void) => session.onChange(listener),
    [session],
  );
  const getSnapshot = useCallback(() => session.isSignedIn(), [session]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

// 【補足】「認証方式が QWEN_SUBSCRIPTION かつサインイン済み」のときだけ契約専用コマンドを残し、
// それ以外では filterSubscriptionCommands（ui/commands/subscription-commands.ts）が除外する。
// 再評価のきっかけは 2 つ: モデル（＝認証方式）の変更（config.onModelChange）と、
// サインイン状態の変化（session.onChange）。サインアウトを検知したら、保持していた
// 契約プラン情報を config.setSubscriptionPlan(undefined) でクリアしてから React に通知する。
// `Pick<Config, ...>` は Config から必要なメソッドだけを取り出した型で、テストで小さなモックを渡せる。
export function useSubscriptionCommandVisibility(
  commands: readonly SlashCommand[],
  config: Pick<
    Config,
    'getAuthType' | 'onModelChange' | 'setSubscriptionPlan'
  > | null,
): readonly SlashCommand[] {
  const session = useMemo(() => new QwenSubscriptionSession(), []);
  const subscribe = useCallback(
    (listener: () => void) => {
      const refresh = () => {
        if (!session.isSignedIn()) config?.setSubscriptionPlan(undefined);
        listener();
      };
      const offModel = config?.onModelChange?.(refresh);
      const offSession = session.onChange(refresh);
      return () => {
        offModel?.();
        offSession();
      };
    },
    [config, session],
  );
  const getSnapshot = useCallback(
    () =>
      config?.getAuthType?.() === AuthType.QWEN_SUBSCRIPTION &&
      session.isSignedIn(),
    [config, session],
  );
  const available = useSyncExternalStore(subscribe, getSnapshot);

  return useMemo(
    () =>
      filterSubscriptionCommands(
        commands,
        available ? AuthType.QWEN_SUBSCRIPTION : undefined,
        available,
      ),
    [commands, available],
  );
}
