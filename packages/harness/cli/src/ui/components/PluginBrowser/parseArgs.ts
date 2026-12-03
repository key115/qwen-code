/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Parse plugin subcommand arguments into structured commands.
 */
// プラグインのサブコマンド引数を解析し、構造化されたコマンドに変換する。
export type ParsedCommand =
  | { type: 'menu' }
  | { type: 'help' }
  | { type: 'install'; marketplace?: string; plugin?: string }
  | { type: 'manage' }
  | { type: 'uninstall'; plugin?: string }
  | { type: 'enable'; plugin?: string }
  | { type: 'disable'; plugin?: string }
  | { type: 'validate'; path?: string }
  | {
      type: 'marketplace';
      action?: 'add' | 'remove' | 'update' | 'list';
      target?: string;
    };

// 【補足】このファイルの役割: `/plugins <サブコマンド> ...` の引数文字列を解析し、プラグイン画面
// （PluginSettings.tsx の useMemo(() => parsePluginArgs(args))）がどの画面を最初に開くかを決める。
// ParsedCommand は `type` の値で種類を見分ける判別共用体（discriminated union）で、Java なら
// sealed interface + record 群に相当する。
// 例:
//   ""                          → { type: 'menu' }
//   "install foo@official"      → { type: 'install', plugin: 'foo', marketplace: 'official' }
//   "install https://x/y.git"   → { type: 'install', marketplace: 'https://x/y.git' }
//   "marketplace rm acme"       → { type: 'marketplace', action: 'remove', target: 'acme' }
// 未知のコマンドはエラーにせずメニューを表示する（寛容な解析）。
// 注意: ui/commands/pluginsCommand.ts が import している同名の parsePluginArgs は別モジュールのもの。
export function parsePluginArgs(args?: string): ParsedCommand {
  if (!args) {
    return { type: 'menu' };
  }

  const parts = args.trim().split(/\s+/);
  const command = parts[0]?.toLowerCase();

  switch (command) {
    case 'help':
    case '--help':
    case '-h':
      return { type: 'help' };

    case 'install':
    case 'i': {
      const target = parts[1];
      if (!target) {
        return { type: 'install' };
      }

      // Check if it's in format plugin@marketplace
      // plugin@marketplace の形式か調べる。
      if (target.includes('@')) {
        const [plugin, marketplace] = target.split('@');
        return { type: 'install', plugin, marketplace };
      }

      // Check if the target looks like a marketplace (URL or path)
      // 対象がマーケットプレイスを表す URL またはパスに見えるか調べる。
      const isMarketplace =
        target.startsWith('http://') ||
        target.startsWith('https://') ||
        target.startsWith('file://') ||
        target.includes('/') ||
        target.includes('\\');

      if (isMarketplace) {
        return { type: 'install', marketplace: target };
      }

      // Otherwise treat it as a plugin name
      // いずれにも該当しなければプラグイン名として扱う。
      return { type: 'install', plugin: target };
    }

    case 'manage':
      return { type: 'manage' };

    case 'uninstall':
      return { type: 'uninstall', plugin: parts[1] };

    case 'enable':
      return { type: 'enable', plugin: parts[1] };

    case 'disable':
      return { type: 'disable', plugin: parts[1] };

    // 【補足】パスに空白が含まれる場合に備え、2 語目以降をすべて連結してパスとする。
    case 'validate': {
      const target = parts.slice(1).join(' ').trim();
      return { type: 'validate', path: target || undefined };
    }

    case 'marketplace':
    case 'market': {
      const action = parts[1]?.toLowerCase();
      const target = parts.slice(2).join(' ');

      switch (action) {
        case 'add':
          return { type: 'marketplace', action: 'add', target };
        case 'remove':
        case 'rm':
          return { type: 'marketplace', action: 'remove', target };
        case 'update':
          return { type: 'marketplace', action: 'update', target };
        case 'list':
          return { type: 'marketplace', action: 'list' };
        default:
          // No action specified, show marketplace menu
          // 操作が指定されていなければマーケットプレイスのメニューを表示する。
          return { type: 'marketplace' };
      }
    }

    default:
      // Unknown command, show menu
      // 未知のコマンドならメニューを表示する。
      return { type: 'menu' };
  }
}
