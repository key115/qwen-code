/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド /add-dir の実装。カレント以外のディレクトリを
// 「ワークスペース（エージェントが読み書きしてよい範囲）」に追加し、信頼済みとして扱う。
//   - /add-dir <path>: パスを検証 → AddDirTrustSelector で信頼方法を選択 → 追加
//   - /add-dir（引数なし）: AddWorkspaceDirectory ダイアログでパス入力と信頼方法の選択をまとめて行う
//   - /add-dir list: 現在のワークスペースディレクトリ一覧を表示
// 追加後はスキル（skills）を再読み込みし、そのディレクトリ内のスキルを次のコマンドから使えるようにする。
// services/BuiltinCommandLoader.ts で組み込みコマンドとして登録される。
import * as fs from 'node:fs';
import * as path from 'node:path';
import React from 'react';
import { getErrorMessage, isNetworkShapedPath } from '@qwen-code/core';
import { MessageType } from '../types.js';
import { CommandKind, type CommandContext, type SlashCommand } from './types.js';
import { resolvePath } from '../../utils/resolvePath.js';
import { getDirectoryCompletions } from '../../utils/directoryCompletions.js';
import { SettingScope } from '../../config/settings.js';
import {
  AddDirTrustSelector,
  type AddDirTrustChoice,
} from './AddDirTrustSelector.js';
import { AddWorkspaceDirectory } from '../components/permissions/AddWorkspaceDirectory.js';

// 【補足】スキル再読み込みの待ち時間に関する定数:
// - PENDING_DELAY: 100ms 以上かかったら「Refreshing skills...」の進行中表示を出す（一瞬で終わる場合はチラつかせない）
// - TIMEOUT: 3 秒待っても終わらなければコマンドの待機を打ち切る（再読み込み自体は裏で続く）
const RESOURCE_RELOAD_PENDING_DELAY_MS = 100;
const RESOURCE_RELOAD_TIMEOUT_MS = 3000;

// 【補足】サブコマンド /add-dir list。WorkspaceContext に登録済みのディレクトリを列挙して表示する。
const listSubCommand: SlashCommand = {
  name: 'list',
  description: 'List all directories currently in the workspace context',
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  takesArgs: false,
  action: (context) => {
    const config = context.services.agentContext?.config;
    if (!config) {
      context.ui.addItem(
        { type: MessageType.ERROR, text: 'No active config.' },
        Date.now(),
      );
      return;
    }

    const dirs = config.getWorkspaceContext().getDirectories();
    const text =
      dirs.length === 0
        ? 'No workspace directories.'
        : `Workspace directories:\n${dirs.map((d) => `  ${d}`).join('\n')}`;

    context.ui.addItem({ type: MessageType.INFO, text }, Date.now());
  },
};

/**
 * Performs the actual workspace add: registers the directory with the
 * workspace context, mutates the in-memory permission context, persists
 * to settings.local.json when requested, and emits a confirmation message.
 *
 * Shared between the `/add-dir <path>` flow (path supplied directly) and
 * the `/add-dir` / Trust-tab flow (path collected from the interactive
 * AddWorkspaceDirectory dialog).
 */
// ディレクトリをワークスペースに登録し、メモリ上の権限情報を更新する。
// 保存が指定されていれば settings.local.json にも書き込み、完了を通知する。
// パスを指定して /add-dir を実行した場合と、/add-dir または Trust タブから AddWorkspaceDirectory ダイアログでパスを入力した場合で共用する。
async function performAddDirectory(
  context: CommandContext,
  resolvedPath: string,
  choice: AddDirTrustChoice,
): Promise<void> {
  const config = context.services.agentContext?.config;
  if (!config) return;

  // 【補足】スキルを再読み込みし、完了したら true、タイムアウト・失敗なら false を返す内部関数。
  // 手順:
  //   1. 100ms 後に、他の進行中表示がなければ「Refreshing skills...」を表示するタイマーを仕掛ける
  //   2. Promise.race で「reloadSkills() の完了」と「3 秒タイムアウト」の早い方を待つ
  //   3. 完了していればコマンド一覧も更新（新スキルがスラッシュコマンドとして使えるようになる）
  //   4. finally で両タイマーを解除し、自分が出した進行中表示だけを消す
  // 戻り値は後段で「完了メッセージを出すか」の判定に使われる。
  const reloadDirectoryResources = async (): Promise<boolean> => {
    let pendingItemSet = false;
    let reloadTimeout: ReturnType<typeof setTimeout> | undefined;
    const pendingTimer = setTimeout(() => {
      if (context.ui.pendingItem === null) {
        pendingItemSet = true;
        context.ui.setPendingItem({
          type: MessageType.INFO,
          text: 'Refreshing skills...',
        });
      }
    }, RESOURCE_RELOAD_PENDING_DELAY_MS);

    try {
      const completed = await Promise.race([
        config.reloadSkills().then(() => true),
        new Promise<false>((resolve) => {
          reloadTimeout = setTimeout(
            () => resolve(false),
            RESOURCE_RELOAD_TIMEOUT_MS,
          );
        }),
      ]);

      if (!completed) {
        // Stop blocking the command without reporting success or failure. The
        // in-flight reload will publish its normal change event when done.
        // 成否を通知せず、コマンドの待機だけを終える。
        // 進行中の再読み込みが完了すれば、通常の変更イベントが届く。
        return false;
      }

      // File-driven refreshes remain debounced, but /add-dir is an explicit
      // user action. Refresh its command view before completing so a newly
      // discovered skill can be invoked by the very next command.
      // ファイル変更による更新はまとめて処理するが、/add-dir はユーザーが明示的に実行する操作。
      // 新しいスキルを次のコマンドから使えるよう、完了前にコマンド一覧を更新する。
      context.ui.reloadCommands();
      return true;
    } catch (err) {
      context.ui.addItem(
        {
          type: MessageType.WARNING,
          text: `Directory is trusted, but resources could not be refreshed: ${(err as Error).message}`,
        },
        Date.now(),
      );
      return false;
    } finally {
      clearTimeout(pendingTimer);
      if (reloadTimeout) {
        clearTimeout(reloadTimeout);
      }
      if (pendingItemSet) {
        context.ui.setPendingItem(null);
      }
    }
  };

  // An already-trusted directory may contain resources created since it was
  // first added, so refresh it without mutating permissions or settings again.
  // 既に信頼済みのディレクトリでも、追加後に作られたリソースがある場合がある。
  // 権限や設定を書き直さず、リソースだけを更新する。
  if (config.permission?.getAdditionalDirectories().includes(resolvedPath)) {
    context.ui.addItem(
      {
        type: MessageType.WARNING,
        text: `Directory already trusted: ${resolvedPath}`,
      },
      Date.now(),
    );
    await reloadDirectoryResources();
    return;
  }

  // If local settings is read-only (home directory workspace), downgrade
  // ホームディレクトリをワークスペースにしてローカル設定が読み取り専用になっている場合は、このセッションだけの追加に切り替える。
  let effectiveChoice = choice;
  if (choice === 'persist' && context.services.settings.local?.readOnly) {
    effectiveChoice = 'memory';
    context.ui.addItem(
      {
        type: MessageType.WARNING,
        text: 'Cannot persist in this workspace (home directory) \u2014 added for this session only.',
      },
      Date.now(),
    );
  }

  // 【補足】永続化する場合は、先に settings.local.json（Local スコープ）の
  // permissions.additionalDirectories に追記する。updateValue は現在値を受け取って新しい値を返す
  // 更新関数を取る。既存値が配列でない・文字列以外を含む場合に備えて型ガードで文字列だけ残し、
  // 重複追加は避ける。保存に失敗（saved が false）したらワークスペースにも追加せず中断する。
  if (effectiveChoice === 'persist') {
    const saved = context.services.settings.updateValue(
      SettingScope.Local,
      'permissions.additionalDirectories',
      (current) => {
        const existing = Array.isArray(current)
          ? current.filter(
              (entry): entry is string => typeof entry === 'string',
            )
          : [];
        return existing.includes(resolvedPath)
          ? existing
          : [...existing, resolvedPath];
      },
    );
    if (!saved) return;
  }

  // 【補足】ワークスペース（ツールがファイルにアクセスしてよい範囲）に登録する。
  try {
    config.getWorkspaceContext().addDirectory(resolvedPath);
  } catch (err) {
    context.ui.addItem(
      {
        type: MessageType.ERROR,
        text: `Failed to add directory: ${(err as Error).message}`,
      },
      Date.now(),
    );
    return;
  }

  const permission = config.permission;
  if (permission) {
    if (effectiveChoice === 'memory') {
      // Session-only: tracked so `/clear` drops it. Not persisted, so it does not
      // come back on reload — exactly what "this session only" means.
      // セッション限定の指定は /clear で除去できるよう記録する。
      // 保存はしないため、設定を再読み込みしても復活しない。
      permission.addDirectory(resolvedPath);
    } else {
      // Persisted: added to the live list and written to settings below. It
      // survives `/clear` because it is reloaded from settings.
      // 永続化する指定は現在の一覧に追加し、下で設定にも保存する。
      // /clear の後は設定から読み直されるので残る。
      permission.setAdditionalDirectories([
        ...permission.getAdditionalDirectories(),
        resolvedPath,
      ]);
    }
  }

  const resourcesReloaded = await reloadDirectoryResources();

  // 【補足】成功メッセージは、再読み込みが完了し、かつ要求どおりの信頼方法になった場合だけ出す。
  // 'persist' が 'memory' に格下げされた場合は既に警告を出しているため、重ねて表示しない。
  if (resourcesReloaded && effectiveChoice === choice) {
    context.ui.addItem(
      {
        type: MessageType.INFO,
        text:
          effectiveChoice === 'persist'
            ? `Added and trusted directory (persisted): ${resolvedPath}`
            : `Added and trusted directory (this session only): ${resolvedPath}`,
      },
      Date.now(),
    );
  }
}

// 【補足】/add-dir 本体。completion は引数入力中のディレクトリ名補完、
// showCompletionLoading: false は補完中のローディング表示を出さない指定。
export const addDirCommand: SlashCommand = {
  name: 'add-dir',
  description: 'Add a directory to the workspace context',
  kind: CommandKind.BUILT_IN,
  takesArgs: true,
  argumentHint: '[directory]',
  subCommands: [listSubCommand],
  showCompletionLoading: false,
  completion: (_context, partialArg) => getDirectoryCompletions(partialArg),
  action: async (context, args) => {
    const trimmed = args.trim();
    const config = context.services.agentContext?.config;
    if (!config) {
      context.ui.addItem(
        { type: MessageType.ERROR, text: 'No active config.' },
        Date.now(),
      );
      return;
    }

    // No path supplied → open the interactive AddWorkspaceDirectory dialog.
    // It owns path entry (with directory completion suggestions) and the
    // trust-choice step, so the user can pick everything in one place.
    // パスが省略されたら AddWorkspaceDirectory ダイアログを開く。
    // ディレクトリ名を補完しながらパスを入力し、信頼するかどうかも同じ画面で選べる。
    // 【補足】ダイアログの操作はコールバックで届くため、new Promise で包み、
    // 送信（onSubmit）かキャンセル（onCancel）のどちらかで resolve するまでコマンドを待機させる。
    // `void` は「Promise の結果を意図的に待たない」ことを示す書き方（lint の未処理 Promise 警告対策）。
    if (!trimmed) {
      await new Promise<void>((resolve) => {
        context.ui.setCustomDialog(
          React.createElement(AddWorkspaceDirectory, {
            onSubmit: (
              resolvedPath: string,
              choice: AddDirTrustChoice,
            ) => {
              context.ui.setCustomDialog(null);
              void performAddDirectory(context, resolvedPath, choice)
                .catch((err) => {
                  context.ui.addItem(
                    {
                      type: MessageType.ERROR,
                      text: `Failed to add directory: ${getErrorMessage(err)}`,
                    },
                    Date.now(),
                  );
                })
                .finally(() => resolve());
            },
            onCancel: () => {
              context.ui.setCustomDialog(null);
              context.ui.addItem(
                { type: MessageType.INFO, text: 'Add directory cancelled.' },
                Date.now(),
              );
              resolve();
            },
          }),
        );
      });
      return;
    }

    // Path supplied → resolve / validate / show only the trust selector.
    // パスの指定があれば解決と検証を済ませ、信頼の選択画面だけを表示する。
    let resolvedPath: string;
    try {
      // SECURITY: classify the supplied spelling before path.resolve — resolve
      // collapses `//srv/share` to `/srv/share` on POSIX, which would hide the
      // shape from every later check.
      // path.resolve の前に、入力されたパスの表記から種類を判定する。
      // POSIX では //srv/share が /srv/share に正規化され、それ以降は元の表記を区別できないため。
      const isNetwork = isNetworkShapedPath(trimmed);
      const absolutePath = isNetwork
        ? trimmed
        : path.resolve(config.getTargetDir(), resolvePath(trimmed));
      // 【補足】存在しない・ディレクトリでない場合は例外を投げ、下の catch でエラー表示に変換する。
      if (!fs.existsSync(absolutePath)) {
        throw new Error(`Directory does not exist: ${absolutePath}`);
      }
      const stats = fs.statSync(absolutePath);
      if (!stats.isDirectory()) {
        throw new Error(`Path is not a directory: ${absolutePath}`);
      }
      // A network location keeps the spelling the user typed: realpathSync
      // would resolve a DFS alias or a mapped drive to a different UNC host,
      // and the workspace entry would then not match the paths tools compare.
      // ネットワーク上の場所にはユーザーが入力した表記を使う。
      // realpathSync で DFS の別名や割り当てドライブを別の UNC ホストに解決すると、登録したワークスペースとツールが比較するパスが一致しなくなる。
      resolvedPath = isNetwork ? absolutePath : fs.realpathSync(absolutePath);
    } catch (err) {
      context.ui.addItem(
        {
          type: MessageType.ERROR,
          text: `Failed to add directory: ${(err as Error).message}`,
        },
        Date.now(),
      );
      return;
    }

    // 【補足】信頼方法の選択ダイアログを出し、選択結果（閉じた場合は null）を Promise で受け取る。
    const choice = await new Promise<AddDirTrustChoice | null>((resolve) => {
      context.ui.setCustomDialog(
        React.createElement(AddDirTrustSelector, {
          directory: resolvedPath,
          onSelect: (selected: AddDirTrustChoice) => {
            context.ui.setCustomDialog(null);
            resolve(selected);
          },
          onClose: () => {
            context.ui.setCustomDialog(null);
            resolve(null);
          },
        }),
      );
    });

    if (choice === null) {
      context.ui.addItem(
        { type: MessageType.INFO, text: 'Add directory cancelled.' },
        Date.now(),
      );
      return;
    }

    await performAddDirectory(context, resolvedPath, choice);
  },
};
