/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { copyGeneratedUiAssets } from '../copy_bundle_assets.js';

// 【補足】このファイルの役割: scripts/copy_bundle_assets.js の copyGeneratedUiAssets() を検証するテスト。
// この関数は npm run bundle の後段（copyBundleAssets()）から呼ばれ、
// integrations/generated-ui/dist/ でビルド済みの Generated UI 資産（生成 UI 機能の実行時ファイル）を
// 配布物の dist/generated-ui/ へコピーする。
// 検証の観点は 2 つ:
//   1. 決められた 4 ファイルだけを（必要ならリネームして）コピーし、古い出力は消すが dist/ の他は消さない。
//   2. ソース側に 1 つでも欠けがあれば、既存の出力を消す「前」に例外を投げる（壊れた配布物を作らない）。
// 実ファイルシステム上の一時ディレクトリ（mkdtemp）を root にして動かすので、モックは使っていない。

// 【補足】[ソース側の相対パス, dist/generated-ui/ 内のコピー先] の組。
// 実装側（copy_bundle_assets.js）の files 配列と同じ内容で、
// bundled-main.js だけが main.js に名前を変えてコピーされる点が重要。

const assets = [
  ['bundled-main.js', 'main.js'],
  ['app.html', 'app.html'],
  ['skills/generated-ui/SKILL.md', 'skills/generated-ui/SKILL.md'],
  ['THIRD_PARTY_NOTICES.txt', 'THIRD_PARTY_NOTICES.txt'],
];

describe('bundled Generated UI assets', () => {
  let root;

  // 【補足】root からの相対パスにファイルを書く小さなヘルパー。親ディレクトリも作る。
  function write(relative, contents) {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  }

  // 【補足】各テストの前に、ビルド済み Generated UI の状態を一時ディレクトリに再現する。
  // - package.json: 実装は integrations/generated-ui/package.json が無いと何もせず return するため必須。
  // - assets の 4 ファイル: 中身は自分のファイル名にしておき、コピー先で中身を見れば
  //   「どのソースがどこにコピーされたか」が判別できるようにしている。
  // - dist/main.js（'legacy entry'）と development-only.js: コピー対象外のファイル。
  //   これらが出力に紛れ込まないこと、ソース側から消されないことを確かめるための囮。
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), 'qwen-generated-ui-assets-'));
    write('integrations/generated-ui/package.json', '{"private":true}');
    for (const [source] of assets) {
      write(`integrations/generated-ui/dist/${source}`, source);
    }
    write('integrations/generated-ui/dist/main.js', 'legacy entry');
    write('integrations/generated-ui/dist/development-only.js', 'skip me');
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  // 【補足】正常系: 対象 4 ファイルだけが出力されること、古い出力（stale.js）は消えること、
  // dist/ 直下の無関係なファイルとソース側の dist/main.js は残ることを確認する。
  // main.js の中身が 'bundled-main.js' になる＝ソースの main.js ではなく bundled-main.js が使われた証拠。
  it('ships only the built-in entry, fixed bootstrap, canonical writer and licenses', () => {
    write('dist/generated-ui/stale.js', 'old asset');
    write('dist/unrelated.js', 'keep me');

    copyGeneratedUiAssets({ root });

    for (const [source, target] of assets) {
      expect(
        fs.readFileSync(path.join(root, 'dist/generated-ui', target), 'utf8'),
      ).toBe(source);
    }
    expect(fs.readdirSync(path.join(root, 'dist/generated-ui')).sort()).toEqual(
      ['THIRD_PARTY_NOTICES.txt', 'app.html', 'main.js', 'skills'],
    );
    expect(fs.readFileSync(path.join(root, 'dist/unrelated.js'), 'utf8')).toBe(
      'keep me',
    );
    expect(
      fs.readFileSync(
        path.join(root, 'integrations/generated-ui/dist/main.js'),
        'utf8',
      ),
    ).toBe('legacy entry');
  });

  // 【補足】異常系: it.each で 4 ファイルそれぞれを 1 つずつ削除して実行する（%s にファイル名が入る）。
  // 期待するのは、(1) 対処方法（npm run build --workspace=...）を含むエラーを投げること、
  // (2) 既存の出力 dist/generated-ui/main.js が 'previous build' のまま残ること。
  // 先に検査してから rmSync する実装順序でないと、欠損時に前回の正しい出力まで失われてしまう。
  it.each(assets.map(([source]) => source))(
    'fails before replacing output when %s is missing',
    (source) => {
      fs.rmSync(path.join(root, 'integrations/generated-ui/dist', source));
      write('dist/generated-ui/main.js', 'previous build');

      expect(() => copyGeneratedUiAssets({ root })).toThrow(
        'npm run build --workspace=@qwen-code/generated-ui',
      );
      expect(
        fs.readFileSync(path.join(root, 'dist/generated-ui/main.js'), 'utf8'),
      ).toBe('previous build');
    },
  );
});
