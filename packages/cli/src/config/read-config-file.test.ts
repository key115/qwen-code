/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import nodeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readConfigFile } from './read-config-file.js';

// 【補足】このファイルの役割: readConfigFile()（read-config-file.ts）の単体テスト。
// readConfigFile は settings.ts や mcpJson.ts が設定ファイルを読むときに使う関数で、
// 「本当に存在しない」場合だけ undefined を返し、それ以外の異常（リンク切れ、ディレクトリ、読み取り中の変更など）は
// 例外にする。読めない設定を「設定なし」と誤認して既定値で動いたり上書き保存したりするのを防ぐため。
// 実ファイルシステム上の一時ディレクトリ（mkdtempSync）で、シンボリックリンク等を実際に作って検証する。
// realpathSync を通すのは、macOS の /tmp → /private/tmp のようなリンクをあらかじめ解決しておくため【推測】。

describe('readConfigFile', () => {
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-read-config-')),
    );
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('reads a regular file', () => {
    const file = path.join(root, 'settings.json');
    fs.writeFileSync(file, '{"a":1}');

    expect(readConfigFile(file)).toBe('{"a":1}');
  });

  it('reports an absent file in an existing directory as absent', () => {
    expect(readConfigFile(path.join(root, 'settings.json'))).toBe(undefined);
  });

  it('reports an absent file under missing directories as absent', () => {
    expect(readConfigFile(path.join(root, 'missing', 'settings.json'))).toBe(
      undefined,
    );
  });

  it('reports an absent file under a linked directory as absent', () => {
    fs.mkdirSync(path.join(root, 'target'));
    fs.symlinkSync(path.join(root, 'target'), path.join(root, 'linked'), 'dir');

    expect(readConfigFile(path.join(root, 'linked', 'settings.json'))).toBe(
      undefined,
    );
  });

  // 【補足】例外になるべき 4 パターンを表駆動で検証する。各行の arrange 関数が状況を作り、検査対象のパスを返す。
  // いずれも「存在しない」とは言い切れない（壊れている）状態なので undefined ではなく例外にする。
  it.each([
    [
      'a dangling link to the file',
      () => {
        fs.symlinkSync(
          path.join(root, 'gone.json'),
          path.join(root, 'settings.json'),
        );
        return path.join(root, 'settings.json');
      },
    ],
    [
      'a dangling link among its ancestors',
      () => {
        fs.symlinkSync(path.join(root, 'gone'), path.join(root, 'dir'), 'dir');
        return path.join(root, 'dir', 'nested', 'settings.json');
      },
    ],
    [
      'a directory in place of the file',
      () => {
        fs.mkdirSync(path.join(root, 'settings.json'));
        return path.join(root, 'settings.json');
      },
    ],
    [
      'a file in place of an ancestor directory',
      () => {
        fs.writeFileSync(path.join(root, 'dir'), '');
        return path.join(root, 'dir', 'settings.json');
      },
    ],
  ])('throws for %s', (_name, arrange) => {
    expect(() => readConfigFile(arrange())).toThrow();
  });

  it('refuses a path that is not a regular file before reading it', () => {
    fs.mkdirSync(path.join(root, 'settings.json'));

    expect(() => readConfigFile(path.join(root, 'settings.json'))).toThrow(
      'Configuration path is not a regular file.',
    );
  });

  // 【補足】読み取り前後の stat（inode、サイズ、更新時刻など）を比較して、読み取り中の書き換えを検出できるかの確認。
  // nodeFs.readFileSync を差し替え、読み取った直後にファイルを書き換えることで競合状態を再現している。
  // ESM の名前付きエクスポート（import { readFileSync }）はモジュールオブジェクトの書き換えを自動では反映しないため、
  // syncBuiltinESMExports() で同期させる。finally で必ず元に戻し、他のテストへ影響させない。
  it('throws when the file changes while it is read', () => {
    const file = path.join(root, 'settings.json');
    fs.writeFileSync(file, '{"a":1}');
    // Builtin named exports follow the module object only after a sync.
    //
    // 日本語
    // 組み込みモジュールの名前付きエクスポートには、同期後にだけモジュールオブジェクトの変更が反映される。
    const readFileSync = nodeFs.readFileSync;
    nodeFs.readFileSync = ((...args: Parameters<typeof readFileSync>) => {
      const content = readFileSync(...args);
      nodeFs.writeFileSync(file, '{"a":2,"b":3}');
      return content;
    }) as typeof readFileSync;
    syncBuiltinESMExports();
    try {
      expect(() => readConfigFile(file)).toThrow(
        'Configuration file changed while it was read.',
      );
    } finally {
      nodeFs.readFileSync = readFileSync;
      syncBuiltinESMExports();
    }
  });
});
