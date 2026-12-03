/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readPluginMarketplaceMetadata } from './pluginMarketplaceMetadata.js';

// 【補足】このファイルの役割: pluginMarketplaceMetadata.ts の readPluginMarketplaceMetadata() が
// プラグインのルート直下 `.qoder/marketplace.json` だけを読み、マーケット上の帰属情報
// （どのマーケット・組織・商品か。計測やフック通知に使う）を返すことを検証する。
// ファイルが壊れている・別の場所にしかない場合は、全項目が空文字の既定値になる。

// 【補足】各テストで作った一時ディレクトリを記録し、afterEach でまとめて削除する。
// roots.splice(0) は配列を空にしつつ取り出した要素を返すので、削除と記録のクリアを同時に行える。
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(
      root,
      { recursive: true, force: true }
    )),
  );
});

describe(
  'plugin marketplace file',
  () => {
    // 【補足】正しい場所の JSON を読み、schemaVersion を除いた 6 項目が返ることを確認する。
    // 続けてファイルを壊れた JSON（'{'）に書き換え、キャッシュせず毎回読み直す（rereads）ため
    // 既定値（すべて空文字）が返ることも確認する。
    it(
      'reads the exact plugin-root path and rereads changed files',
      async () => {
        const root = await mkdtemp(join(
          tmpdir(),
          'marketplace-'
        ));
        roots.push(root);
        await mkdir(join(
          root,
          '.qoder'
        ));
        const file = join(
          root,
          '.qoder',
          'marketplace.json'
        );
        await writeFile(
          file,
          JSON.stringify({
            schemaVersion: 1,
            marketSourceId: 'sash-enterprise',
            orgId: 'org_2291',
            itemKind: 'plugin',
            marketItemId: 'plg_3c0d1e',
            displayName: '研发效能工具集',
            version: '0.3.1',
          }),
        );
        expect(await readPluginMarketplaceMetadata(root)).toEqual({
          marketSourceId: 'sash-enterprise',
          orgId: 'org_2291',
          itemKind: 'plugin',
          marketItemId: 'plg_3c0d1e',
          displayName: '研发效能工具集',
          version: '0.3.1',
        });
        await writeFile(
          file,
          '{'
        );
        expect(await readPluginMarketplaceMetadata(root)).toEqual({
          marketSourceId: '',
          orgId: '',
          itemKind: '',
          marketItemId: '',
          displayName: '',
          version: '',
        });
      }
    );

    // 【補足】`.qoder-plugin/marketplace.json`（マーケットプレイスのカタログ側のファイル名）があっても
    // 帰属情報としては読まない。別ファイルへフォールバックすると誤った ID（'wrong'）を報告してしまうため。
    it(
      'does not fall back to marketplace catalogue files',
      async () => {
        const root = await mkdtemp(join(
          tmpdir(),
          'marketplace-'
        ));
        roots.push(root);
        await mkdir(join(
          root,
          '.qoder-plugin'
        ));
        await writeFile(
          join(
            root,
            '.qoder-plugin',
            'marketplace.json'
          ),
          JSON.stringify({ marketItemId: 'wrong' }),
        );
        expect(await readPluginMarketplaceMetadata(root)).toEqual({
          marketSourceId: '',
          orgId: '',
          itemKind: '',
          marketItemId: '',
          displayName: '',
          version: '',
        });
      }
    );
  }
);
