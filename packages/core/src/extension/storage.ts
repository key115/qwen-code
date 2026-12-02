// 【補足】このファイルの役割: 個々の拡張機能（extension）がディスク上のどこに置かれるかを計算するヘルパー。
// - ユーザー拡張機能ディレクトリ（Storage.getUserExtensionsDir()）配下の `<拡張名>/` が各拡張の置き場所。
// - その中の設定ファイル（EXTENSIONS_CONFIG_FILENAME）と環境変数ファイル（EXTENSION_SETTINGS_FILENAME）のパスを返す。
// - インストール時のダウンロード/展開に使う一時ディレクトリも作成する（createTmpDir）。
// 主な呼び出し元: extensionSettings.ts（getEnvFilePath 等）、extensionManager.ts / claude-converter.ts /
// gemini-converter.ts（createTmpDir）。
import { Storage } from '../config/storage.js';
import path from 'node:path';
import * as os from 'node:os';
import {
  EXTENSION_SETTINGS_FILENAME,
  EXTENSIONS_CONFIG_FILENAME,
} from './variables.js';
import * as fs from 'node:fs';

export class ExtensionStorage {
  private readonly extensionName: string;

  constructor(extensionName: string) {
    this.extensionName = extensionName;
  }

  getExtensionDir(): string {
    return path.join(
      ExtensionStorage.getUserExtensionsDir(),
      this.extensionName,
    );
  }

  getConfigPath(): string {
    return path.join(this.getExtensionDir(), EXTENSIONS_CONFIG_FILENAME);
  }

  getEnvFilePath(): string {
    return path.join(this.getExtensionDir(), EXTENSION_SETTINGS_FILENAME);
  }

  static getUserExtensionsDir(): string {
    return Storage.getUserExtensionsDir();
  }

  // 【補足】OS の一時ディレクトリに `qwen-extension` + ランダム接尾辞のディレクトリを作る（mkdtemp）。
  // 削除は呼び出し側の責任（インストール処理の finally 等で消す）。
  static async createTmpDir(): Promise<string> {
    return await fs.promises.mkdtemp(path.join(os.tmpdir(), 'qwen-extension'));
  }
}
