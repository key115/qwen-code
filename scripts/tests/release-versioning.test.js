/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import semver from 'semver';
import { INDEPENDENT_PACKAGES } from '../release-packages.mjs';
import { getWorkspacePackageJsonPaths } from '../workspaces.js';

// 【補足】このファイルの役割: リリース時のバージョン更新スクリプト scripts/version.js の
// 統合的なテスト。リポジトリのマニフェスト類（package.json 群・pnpm-lock.yaml・関連スクリプト）を
// 一時ディレクトリへコピーし、node_modules はシンボリックリンクで共有して、実際に
// `node scripts/version.js <version>` を実行し、結果のファイルを検証する。確認する性質:
// 1. 連動（coupled）パッケージはすべてルートと同じバージョンに揃う（遅れている内部パッケージも）
// 2. 独立（INDEPENDENT_PACKAGES、scripts/release-packages.mjs）パッケージは一切変わらない
// 3. @qwen-code/channel-base の依存指定・peer 範囲、拡張機能マニフェスト、sandboxImageUri も更新される
// 4. pnpm-lock.yaml は変わらない
// 5. pnpm が書き換えたマニフェストのレイアウト（キー順・空ブロック）が元に戻される
// 実在のリポジトリ内容を使うため、パッケージ構成が変わるとこのテストの更新も必要になりうる。

// A coupled manifest no later step rewrites: steps 6-8 of version.js only
// touch the root, packages/cli (config.sandboxImageUri) and packages/channels/*
// (the @qwen-code/channel-base pin), so any text change here is pnpm's.
//
// 日本語
// 後続のどのステップも書き換えない連動マニフェスト（カナリア / canary）: version.js のステップ
// 6〜8 が触るのはルート、packages/cli（config.sandboxImageUri）、packages/channels/*
// （@qwen-code/channel-base の固定バージョン）だけなので、ここでのテキスト変化はすべて pnpm に
// よるもの。
const LAYOUT_CANARY = 'packages/vscode-ide-companion/package.json';

/**
 * Put a manifest into a layout `pnpm version` rewrites: dependency entries in
 * the reverse of the sorted order pnpm emits, plus an empty block pnpm drops.
 * The tree as committed is already in pnpm's order, so without this the
 * restore loop in version.js has nothing to undo and a raw-text assertion
 * would stay green with the loop deleted.
 *
 * 日本語
 * マニフェストを `pnpm version` が書き換えてしまう配置にする: 依存エントリを pnpm が出力する
 * ソート順の逆に並べ、pnpm が削除する空のブロックも加える。コミット済みのツリーは既に pnpm の
 * 順序になっているので、これをしないと version.js の復元ループには元に戻すものが何も無く、
 * 生テキストのアサーションはループを削除しても通ったままになってしまう。
 * 【補足】つまり「テストが本当に復元処理を検証できる」状態を人工的に作るための前処理。
 */
function perturbManifestLayout(text) {
  const manifest = JSON.parse(text);
  manifest.dependencies = Object.fromEntries(
    Object.entries(manifest.dependencies).reverse(),
  );
  manifest.optionalDependencies = {};
  return JSON.stringify(manifest, null, 2) + '\n';
}

// 【補足】'patch'（ルートの現バージョンからパッチを 1 つ上げる）と明示バージョン
// '99.0.0-preview.1' のそれぞれについて、msteams チャネルが遅れている／いないの 2 通り、
// 計 4 ケースを実行する（flatMap で組み合わせを生成）。実際に pnpm を呼ぶため遅く、
// タイムアウトは 60 秒（最後の引数）。
it.each(
  ['patch', '99.0.0-preview.1'].flatMap((version) => [
    { version, laggingChannel: false },
    { version, laggingChannel: true },
  ]),
)(
  'aligns coupled versions ($version, lagging channel: $laggingChannel) without changing independent packages or the pnpm lockfile',
  ({ version, laggingChannel }) => {
    const root = process.cwd();
    const directory = mkdtempSync(join(tmpdir(), 'release-versioning-'));
    const read = (path) =>
      JSON.parse(readFileSync(join(directory, path), 'utf8'));
    const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
    const paths = getWorkspacePackageJsonPaths(root, manifest.workspaces);
    const extensionPaths = [
      'integrations/external-context-mem0/qwen-extension.json',
      'packages/channels/msteams/qwen-extension.json',
    ];
    try {
      for (const path of [
        'package.json',
        'pnpm-workspace.yaml',
        'pnpm-lock.yaml',
        '.pnpmfile.mjs',
        'scripts/version.js',
        'scripts/keep-manifest-layout.js',
        'scripts/release-packages.mjs',
        'scripts/workspaces.js',
        ...extensionPaths,
        ...paths,
      ]) {
        mkdirSync(dirname(join(directory, path)), { recursive: true });
        copyFileSync(join(root, path), join(directory, path));
      }
      symlinkSync(
        join(root, 'node_modules'),
        join(directory, 'node_modules'),
        'junction',
      );
      const teamsPath = 'packages/channels/msteams/package.json';
      const teamsBefore = read(teamsPath);
      if (laggingChannel) {
        teamsBefore.version = '0.0.1';
        teamsBefore.devDependencies['@qwen-code/channel-base'] = '0.0.1';
        teamsBefore.peerDependencies['@qwen-code/channel-base'] =
          '0.23.0 || 0.0.1';
        writeFileSync(join(directory, teamsPath), JSON.stringify(teamsBefore));
        const extensionPath = 'packages/channels/msteams/qwen-extension.json';
        writeFileSync(
          join(directory, extensionPath),
          JSON.stringify({ ...read(extensionPath), version: '0.0.1' }),
        );
      }
      // An internal workspace can lag behind; patch must resolve from the root,
      // not bump each package's existing version independently.
      //
      // 日本語
      // 内部のワークスペースパッケージは遅れていることがある。patch はルートを基準に解決すべきで、
      // 各パッケージの現バージョンを個別に上げてはならない。
      const internalPath = 'packages/core/package.json';
      writeFileSync(
        join(directory, internalPath),
        JSON.stringify({ ...read(internalPath), version: '0.0.1' }),
      );
      const layoutBefore = perturbManifestLayout(
        readFileSync(join(directory, LAYOUT_CANARY), 'utf8'),
      );
      writeFileSync(join(directory, LAYOUT_CANARY), layoutBefore);
      const result = spawnSync(
        process.execPath,
        ['scripts/version.js', version],
        {
          cwd: directory,
          encoding: 'utf8',
          timeout: 60_000,
        },
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      const expected =
        version === 'patch' ? semver.inc(manifest.version, 'patch') : version;
      expect(read('package.json').version).toBe(expected);
      for (const path of paths) {
        const before = JSON.parse(readFileSync(join(root, path), 'utf8'));
        const after = read(path);
        if (INDEPENDENT_PACKAGES.includes(before.name)) {
          expect(after, path).toEqual(before);
        } else {
          expect(after.version, path).toBe(expected);
        }
        for (const field of ['dependencies', 'devDependencies']) {
          if (
            before[field]?.['@qwen-code/channel-base'] &&
            !before[field]['@qwen-code/channel-base'].startsWith('file:')
          ) {
            expect(after[field]['@qwen-code/channel-base'], path).toBe(
              expected,
            );
          }
        }
        expect(after.private, path).toBe(before.private);
      }
      const teamsPeer = read('packages/channels/msteams/package.json')
        .peerDependencies['@qwen-code/channel-base'];
      expect(teamsPeer).toBe(`0.23.0 || ${expected}`);
      expect(semver.satisfies(expected, teamsPeer)).toBe(true);
      expect(semver.satisfies('0.23.0', teamsPeer)).toBe(true);
      expect(semver.satisfies(manifest.version, teamsPeer)).toBe(false);
      expect(semver.satisfies(teamsBefore.version, teamsPeer)).toBe(false);
      for (const path of [
        'packages/browser-use/package.json',
        'packages/cua-driver/typescript/package.json',
        'packages/node-repl/package.json',
      ]) {
        expect(read(path), path).toEqual(
          JSON.parse(readFileSync(join(root, path), 'utf8')),
        );
      }
      for (const extensionPath of extensionPaths) {
        expect(read(extensionPath).version, extensionPath).toBe(expected);
      }
      for (const path of ['package.json', 'packages/cli/package.json']) {
        expect(read(path).config.sandboxImageUri).toBe(
          `ghcr.io/qwenlm/qwen-code:${expected}`,
        );
      }
      expect(readFileSync(join(directory, 'pnpm-lock.yaml'), 'utf8')).toBe(
        readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8'),
      );
      // Raw text, not parsed JSON: every manifest comparison above goes through
      // JSON.parse, so it is key-order-insensitive and blind to a dropped empty
      // dependency block. This is the assertion that pins version.js's
      // snapshot/restore wiring — deleting that loop, moving the snapshot below
      // the two `pnpm version` calls, or inverting its `updated !== original`
      // guard all let pnpm's re-serialized layout through, which is what
      // reordered the companion's generated NOTICES.txt in #12486.
      //
      // 日本語
      // パース済み JSON ではなく生テキストで比較する: 上のマニフェスト比較はすべて JSON.parse を
      // 経由しているので、キーの順序を区別せず、空の依存ブロックが消えても気付けない。これこそが
      // version.js のスナップショット／復元の配線を固定するアサーション — そのループを削除したり、
      // スナップショットを 2 回の `pnpm version` 呼び出しより後に移したり、`updated !== original`
      // ガードを反転させたりすると、pnpm が再シリアライズしたレイアウトが素通りしてしまう。これが
      // #12486 で companion の生成物 NOTICES.txt の並びが変わった原因だった。
      // 【補足】期待値は「乱した後のレイアウトのまま、version 行だけが新バージョン」。
      expect(
        readFileSync(join(directory, LAYOUT_CANARY), 'utf8'),
        LAYOUT_CANARY,
      ).toBe(
        layoutBefore.replace(
          /^ {2}"version": "[^"]*"/m,
          () => `  "version": ${JSON.stringify(expected)}`,
        ),
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
  60_000,
);
