/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: IDE にコンパニオン拡張（Qwen Code Companion）を自動インストールする。
// 呼び出し元: packages/cli/src/ui/commands/ideCommand.ts の `/ide install` サブコマンド（getIdeInstaller()）。
// 現在は VS Code 系（vscode / firebasestudio）のみ対応で、`code --install-extension` を実行する。
// それ以外の IDE では null を返し、呼び出し側が手動インストールを案内する。

import * as child_process from 'node:child_process';
import * as process from 'node:process';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { IDE_DEFINITIONS, type IdeInfo } from './detect-ide.js';
import { QWEN_CODE_COMPANION_EXTENSION_NAME } from './constants.js';

// 【補足】VS Code の CLI コマンド名。Windows ではバッチファイル code.cmd になる。
function getVsCodeCommand(platform: NodeJS.Platform = process.platform) {
  return platform === 'win32' ? 'code.cmd' : 'code';
}

// 【補足】IDE ごとのインストーラの共通インターフェース（Strategy パターン的な抽象化）。
export interface IdeInstaller {
  install(): Promise<InstallResult>;
}

// 【補足】インストール結果。message はそのままユーザーに表示される。
export interface InstallResult {
  success: boolean;
  message: string;
}

// 【補足】VS Code の CLI 実行ファイルを探す。(1) PATH 上を検索し、(2) 見つからなければ OS ごとの典型的な
// インストール先を順に確認する。見つからなければ null。
// `platform: NodeJS.Platform = process.platform` は既定値付き引数（テストで OS を差し替えられるようにするため）。
async function findVsCodeCommand(
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  // 1. Check PATH first.
  // 1. まず PATH を確認する。
  const vscodeCommand = getVsCodeCommand(platform);
  try {
    if (platform === 'win32') {
      const result = child_process
        .execSync(`where.exe ${vscodeCommand}`)
        .toString()
        .trim();
      // `where.exe` can return multiple paths. Return the first one.
      // `where.exe` は複数のパスを返すことがあるので、最初の 1 件を返す。
      const firstPath = result.split(/\r?\n/)[0];
      if (firstPath) {
        return firstPath;
      }
    } else {
      child_process.execSync(`command -v ${vscodeCommand}`, {
        stdio: 'ignore',
      });
      return vscodeCommand;
    }
  } catch {
    // Not in PATH, continue to check common locations.
    // PATH に無い（execSync が非 0 終了で例外を投げた）ので、よくあるインストール先の確認に進む。
  }

  // 2. Check common installation locations.
  // 2. よくあるインストール先を確認する。
  const locations: string[] = [];
  const homeDir = os.homedir();

  if (platform === 'darwin') {
    // macOS
    // macOS の場合
    locations.push(
      '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
      path.join(homeDir, 'Library/Application Support/Code/bin/code'),
    );
  } else if (platform === 'linux') {
    // Linux
    // Linux の場合
    locations.push(
      '/usr/share/code/bin/code',
      '/snap/bin/code',
      path.join(homeDir, '.local/share/code/bin/code'),
    );
  } else if (platform === 'win32') {
    // Windows
    // Windows の場合
    locations.push(
      path.join(
        process.env['ProgramFiles'] || 'C:\\Program Files',
        'Microsoft VS Code',
        'bin',
        'code.cmd',
      ),
      path.join(
        homeDir,
        'AppData',
        'Local',
        'Programs',
        'Microsoft VS Code',
        'bin',
        'code.cmd',
      ),
    );
  }

  for (const location of locations) {
    if (fs.existsSync(location)) {
      return location;
    }
  }

  return null;
}

// 【補足】VS Code 系 IDE 用のインストーラ。コンストラクタで CLI 探索を開始し、その Promise を保持して install() 時に await する。
// なお findVsCodeCommand は async 関数だが内部は同期 API（execSync / existsSync）だけなので、
// 探索処理自体はコンストラクタ呼び出しの時点で同期的に走り切る。
// コンストラクタ引数の `readonly ideInfo` はパラメータプロパティ（引数宣言と同時にフィールドを定義する TS の構文）。
class VsCodeInstaller implements IdeInstaller {
  private vsCodeCommand: Promise<string | null>;

  constructor(
    readonly ideInfo: IdeInfo,
    readonly platform = process.platform,
  ) {
    this.vsCodeCommand = findVsCodeCommand(platform);
  }

  async install(): Promise<InstallResult> {
    const commandPath = await this.vsCodeCommand;
    if (!commandPath) {
      return {
        success: false,
        message: `${this.ideInfo.displayName} CLI not found. Please ensure 'code' is in your system's PATH. For help, see https://code.visualstudio.com/docs/configure/command-line#_code-is-not-recognized-as-an-internal-or-external-command. You can also install the '${QWEN_CODE_COMPANION_EXTENSION_NAME}' extension manually from the VS Code marketplace.`,
      };
    }

    // 【補足】Windows ではパスに空白が含まれ得るため引用符で囲み、.cmd を実行するために shell: true にする。
    // なお、ここでは this.platform ではなく実行環境の process.platform を見ている。
    // --force は既にインストール済みでも上書き（更新）するための指定。
    const isWindows = process.platform === 'win32';
    try {
      const result = child_process.spawnSync(
        isWindows ? `"${commandPath}"` : commandPath,
        [
          '--install-extension',
          'qwenlm.qwen-code-vscode-ide-companion',
          '--force',
        ],
        { stdio: 'pipe', shell: isWindows },
      );

      if (result.status !== 0) {
        throw new Error(
          `Failed to install extension: ${result.stderr?.toString()}`,
        );
      }

      return {
        success: true,
        message: `${this.ideInfo.displayName} companion extension was installed successfully.`,
      };
    } catch (_error) {
      return {
        success: false,
        message: `Failed to install ${this.ideInfo.displayName} companion extension. Please try installing '${QWEN_CODE_COMPANION_EXTENSION_NAME}' manually from the ${this.ideInfo.displayName} extension marketplace.`,
      };
    }
  }
}

// 【補足】IDE に対応するインストーラを返すファクトリ。未対応の IDE では null。
export function getIdeInstaller(
  ide: IdeInfo,
  platform = process.platform,
): IdeInstaller | null {
  switch (ide.name) {
    case IDE_DEFINITIONS.vscode.name:
    case IDE_DEFINITIONS.firebasestudio.name:
      return new VsCodeInstaller(ide, platform);
    default:
      return null;
  }
}
