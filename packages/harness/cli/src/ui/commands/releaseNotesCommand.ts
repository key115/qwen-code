/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /release-notes スラッシュコマンドの定義。最近の CLI バージョンのリリースノート
// （変更履歴）をダイアログ（changelog/releaseNotesDialog.tsx の ConnectedReleaseNotesDialog）で表示する。
// insightsCommand.ts と同様に、製品ごとの差し替え（取得先 URL・説明文・対話判定）を options で注入できるファクトリー形式。
// 既定インスタンス releaseNotesCommand は BuiltinCommandLoader.ts で登録される。

import {
  CommandKind,
  type SlashCommand,
  type CommandContext,
} from './types.js';
import type { getChangelogUrl } from '../../changelog/changelogFetch.js';

// 【補足】getUrl の型 `typeof getChangelogUrl` は「getChangelogUrl 関数と同じシグネチャ」を表す。
// import type なので実行時には読み込まれず、型情報だけを借りている。
export interface ReleaseNotesCommandOptions {
  readonly getUrl?: typeof getChangelogUrl;
  readonly description?: string;
  readonly isInteractive?: (context: CommandContext) => boolean;
}

/** A local information dialog; command input must not enter model history. */
// ローカルの情報ダイアログなので、コマンドの入力はモデルの履歴に含めない。
export function createReleaseNotesCommand(
  options: ReleaseNotesCommandOptions = {},
): SlashCommand {
  return {
    name: 'release-notes',
    description:
      options.description ?? 'Show release notes for recent CLI versions',
    kind: CommandKind.BUILT_IN,
    autoExecute: true,
    isSafeConcurrent: true,
    hideInput: true,
    action: async (context) => {
      const isInteractive = options.isInteractive
        ? options.isInteractive(context)
        : context.services.agentContext?.config.isInteractive();
      // 【補足】非対話モードではダイアログを出せないため、component: null（何も表示しない）を返す。
      if (!isInteractive) {
        return { type: 'custom_dialog', component: null };
      }
      // 【補足】ダイアログと React は動的インポート（import()）で、実行時に初めて読み込む（起動時の負荷を避ける）。
      const [{ ConnectedReleaseNotesDialog }, { createElement }] =
        await Promise.all([
          import('../../changelog/releaseNotesDialog.js'),
          import('react'),
        ]);
      return {
        type: 'custom_dialog',
        component: createElement(ConnectedReleaseNotesDialog, {
          getUrl: options.getUrl,
          onClose: () => context.ui.removeComponent(),
        }),
      };
    },
  };
}

export const releaseNotesCommand = createReleaseNotesCommand();
