/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { prepareBundledGeneratedUi } from './generated-ui-settings.js';

// 【補足】このファイルの役割: generated-ui-settings.ts の prepareBundledGeneratedUi() の単体テスト。
// この関数は config.ts で Config 生成時に呼ばれ、同梱の「Generated UI」MCP サーバー
// （generated_ui_show ツール）を起動する設定を返す。テストでは次を検証する:
//   - 設定値（未指定 / true / false / 不正値）に応じた有効・無効の判定
//   - 非対応ランタイムやアセット欠落時の unavailableReason
//   - 配布バンドル / ソース実行それぞれでのアセットの探し方
//   - Electron バイナリで動くときに ELECTRON_RUN_AS_NODE を付けること
// 実際の一時ディレクトリにダミーファイルを作り、resolveBundleDir() だけをモックして
// 「バンドルの置き場所」を自由に差し替えている。

// 【補足】vi.mock() のファクトリはファイル先頭に巻き上げ（hoist）られて import より先に実行される。
// そのため、ファクトリ内で使うモック関数は vi.hoisted() で同じく先に作っておく必要がある。

const resolveBundleDir = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/qwen-code-core/utils/bundlePaths.js', () => ({
  resolveBundleDir,
}));

describe('bundled Generated UI candidate', () => {
  let fixture: string;
  const files = [
    'main.js',
    'app.html',
    join('skills', 'generated-ui', 'SKILL.md'),
    'THIRD_PARTY_NOTICES.txt',
  ];
  // 【補足】files は必須アセットの一覧。populate() は指定ディレクトリにダミーファイルを作る補助関数で、
  // 一部を除外して渡せば「不完全なインストール」を再現できる。
  const populate = (directory: string, paths = files) => {
    for (const file of paths) {
      const target = join(directory, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, 'fixture');
    }
  };

  // 【補足】一時ディレクトリ名にスペースと非 ASCII 文字（中文）を含め、パスにそうした文字が
  // あっても壊れない（シェル展開などに依存しない）ことを併せて確かめている。
  beforeEach(() => {
    fixture = mkdtempSync(join(tmpdir(), 'generated ui 中文-'));
    resolveBundleDir.mockReset().mockReturnValue(fixture);
  });
  afterEach(() => rmSync(fixture, { recursive: true, force: true }));

  // 【補足】boolean の true 以外（文字列 'true' や数値 1 なども含む）は無効扱い。
  // 無効ならアセットの探索（resolveBundleDir）すら行わないことも確認する。
  it.each([false, 'true', 1, {}, null])(
    'turns off for false or an invalid value: %j',
    (value) => {
      expect(prepareBundledGeneratedUi(value, true)).toEqual({
        enabled: false,
      });
      expect(resolveBundleDir).not.toHaveBeenCalled();
    },
  );

  // 【補足】未指定なら既定で有効だが、explicit は付かない（ユーザーが明示的に有効化したときだけ付き、
  // 使えない場合に警告を出すかどうかの判断に使われる）。
  it('is on by default and marks only an explicit opt-in', () => {
    populate(join(fixture, 'generated-ui'));
    expect(prepareBundledGeneratedUi(undefined, true)).toMatchObject({
      enabled: true,
    });
    expect(prepareBundledGeneratedUi(undefined, true)).not.toHaveProperty(
      'explicit',
    );
    expect(prepareBundledGeneratedUi(undefined, false)).toEqual({
      enabled: true,
      unavailableReason: 'unsupported-runtime',
    });
  });

  // 【補足】非対応ランタイムなら、アセットを探す前に 'unsupported-runtime' で打ち切る。
  it('does not search assets for an unsupported runtime', () => {
    expect(prepareBundledGeneratedUi(true, false)).toEqual({
      enabled: true,
      unavailableReason: 'unsupported-runtime',
      explicit: true,
    });
    expect(resolveBundleDir).not.toHaveBeenCalled();
  });

  // 【補足】MCP サーバーは現在の Node 実行ファイル（process.execPath）で main.js を直接起動する
  // （シェル経由で文字列を組み立てないので、パスに特殊文字があっても安全）。
  // includeTools で公開ツールを generated_ui_show の 1 つに限定し、trust: false（確認が必要）とする。
  it('uses the owning runtime and a single tool without shell interpolation', () => {
    const assets = join(fixture, 'generated-ui');
    populate(assets);
    expect(prepareBundledGeneratedUi(true, true)).toEqual({
      enabled: true,
      explicit: true,
      skillsDir: join(assets, 'skills'),
      server: {
        command: process.execPath,
        args: [join(assets, 'main.js')],
        includeTools: ['generated_ui_show'],
        trust: false,
        alwaysLoadTools: true,
      },
    });
  });

  // 【補足】Electron 版（デスクトップアプリ）では process.execPath が Electron 本体になる。
  // そのまま子プロセスを起動するとアプリが立ち上がってしまうため、ELECTRON_RUN_AS_NODE=1 で
  // Node として動かす。テストでは process.versions.electron を一時的に書き換えて再現し、finally で戻す。
  it('forces Node mode when the CLI runs as the Electron binary', () => {
    const assets = join(fixture, 'generated-ui');
    populate(assets);
    const originalElectron = process.versions['electron'];
    Object.defineProperty(process.versions, 'electron', {
      value: '43.8.3',
      configurable: true,
    });
    try {
      expect(prepareBundledGeneratedUi(true, true).server?.env).toEqual({
        ELECTRON_RUN_AS_NODE: '1',
      });
    } finally {
      Object.defineProperty(process.versions, 'electron', {
        value: originalElectron,
        configurable: true,
      });
    }
  });

  // 【補足】必須ファイルを 1 つずつ欠かした状態でそれぞれ実行し、どれが欠けても 'assets-missing' になることを確認。
  it.each(files)(
    'withholds an incomplete installation missing %s',
    (missing) => {
      populate(
        join(fixture, 'generated-ui'),
        files.filter((file) => file !== missing),
      );
      expect(prepareBundledGeneratedUi(true, true)).toEqual({
        enabled: true,
        unavailableReason: 'assets-missing',
        explicit: true,
      });
    },
  );

  // 【補足】ソースから起動し、製品バンドル（dist/generated-ui）が無い場合は、親ディレクトリを遡って
  // リポジトリのルートを見つけ、integrations/generated-ui/dist の bundled-main.js を使う。
  it('uses the built-in integration entry for a source launch without a product bundle', () => {
    populate(fixture, [
      'integrations/generated-ui/package.json',
      'scripts/copy_bundle_assets.js',
    ]);
    const assets = join(fixture, 'integrations', 'generated-ui', 'dist');
    populate(
      assets,
      files.map((file) => (file === 'main.js' ? 'bundled-main.js' : file)),
    );
    resolveBundleDir.mockReturnValue(
      join(fixture, 'packages', 'cli', 'dist', 'src', 'config'),
    );
    expect(prepareBundledGeneratedUi(true, true).server?.args).toEqual([
      join(assets, 'bundled-main.js'),
    ]);
  });

  // 【補足】リポジトリのルートに dist/generated-ui（ビルド済み製品アセット）があれば、そちらを優先する。
  it('locates the built repository assets from its source module ancestry', () => {
    populate(fixture, [
      'integrations/generated-ui/package.json',
      'scripts/copy_bundle_assets.js',
    ]);
    const assets = join(fixture, 'dist', 'generated-ui');
    populate(assets);
    resolveBundleDir.mockReturnValue(
      join(fixture, 'packages', 'cli', 'src', 'config'),
    );
    expect(prepareBundledGeneratedUi(true, true).server?.args).toEqual([
      join(assets, 'main.js'),
    ]);
  });
});
