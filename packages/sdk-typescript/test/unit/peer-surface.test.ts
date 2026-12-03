/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, expectTypeOf, it } from 'vitest';
import * as Peer from '../../src/peer/index.js';
import type {
  PeerEndpointOptions,
  PeerReceipt,
  PeerSendResult,
} from '../../src/peer/index.js';

// 【補足】このファイルの役割: SDK のオプトイン（使う人だけが明示的に import する）サブパス
// `@qwen-code/sdk/peer` の公開面（public surface）を固定するテスト。
// - src/peer/index.ts から PeerEndpoint と構成部品の関数群が export されていること。
// - 送信結果などの型が想定どおりのユニオン型であること（expectTypeOf によるコンパイル時検査）。
// - 既定の入口（src/index.ts）とデーモン用入口（src/daemon/index.ts）が peer を import していないこと。
// - package.json の exports に './peer' サブパスが宣言されていること。
// API を誤って削除・変更したり、ブラウザー向けバンドルに Node 専用のソケットコードが混入したりするのを防ぐ。

// 【補足】ESM には CommonJS の __dirname が無いため、import.meta.url（このファイルの URL）から
// ディレクトリを求め、パッケージのルート（test/unit から 2 階層上）を割り出している。
const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '..', '..');

describe('@qwen-code/sdk/peer — opt-in peer surface', () => {
  it('exports the endpoint and the pieces it is built from', () => {
    expect(typeof Peer.PeerEndpoint.start).toBe('function');
    for (const name of [
      'PeerEndpointError',
      'PeerSendError',
      'parsePeerFrame',
      'encodePeerFrame',
      'buildAuthLine',
      'parsePeerAuthLine',
      'buildUserFrame',
      'buildDeliveryStatusFrame',
      'sendPeerFrame',
      'probePeerSocketVerdict',
      'startPeerInbox',
      'readLiveSessionRecords',
      'resolveQwenHome',
      'resolvePeerTarget',
      'peerRef',
      'flattenPeerLabel',
    ] as const) {
      expect(typeof Peer[name]).toBe('function');
    }
  });

  // 【補足】送信結果 PeerSendResult の kind は 5 種類（送信済み・自分宛て・宛先なし・宛先が曖昧・失敗）の
  // ユニオン型であること。種類が増減すると利用者の switch 文が壊れるため、型として固定している。
  it('names every outcome of a send in its type', () => {
    expectTypeOf<PeerSendResult['kind']>().toEqualTypeOf<
      'sent' | 'self' | 'not-found' | 'ambiguous' | 'failed'
    >();
    expectTypeOf<PeerReceipt['previous']>().toEqualTypeOf<
      Peer.PeerDeliveryStatus | 'pending'
    >();
    expectTypeOf<PeerEndpointOptions['name']>().toEqualTypeOf<string>();
  });

  // An import of the peer module, in any of the forms a module specifier
  // can take: `../peer`, `./peer/frames.js`, `@qwen-code/sdk/peer`. Prose
  // that merely mentions the word does not count.
  // peer モジュールの import を判定する。モジュール指定子が取りうるどの形
  // （`../peer`、`./peer/frames.js`、`@qwen-code/sdk/peer`）でも検出する。
  // 単語として peer に言及しているだけの文章は数えない。
  // 【補足】正規表現は「from の後の引用符内で、/peer で終わるか /peer/ に続くパス」に一致する。
  const isPeerImport = (source: string) =>
    /from\s+['"][^'"]*\/peer(?:\/[^'"]*)?['"]/.test(source);

  it('recognises every form a peer import can take', () => {
    expect(isPeerImport("export * from '../peer';")).toBe(true);
    expect(isPeerImport("import { x } from './peer/frames.js';")).toBe(true);
    expect(isPeerImport("import { x } from '@qwen-code/sdk/peer';")).toBe(true);
    expect(isPeerImport("import { x } from './session.js';")).toBe(false);
    expect(isPeerImport('// talks to a peer/relay')).toBe(false);
  });

  it('stays out of the default and daemon entries', () => {
    // The daemon entries are bundled for browsers, where the endpoint's
    // sockets cannot exist; the default entry is what every query() user
    // loads. The endpoint is opt-in for both.
    // デーモン用の入口はブラウザー向けにバンドルされ、そこではエンドポイントのソケットは存在し得ない。
    // 既定の入口は query() を使うすべての利用者が読み込むものである。どちらにとってもエンドポイントはオプトイン。
    for (const entry of ['src/index.ts', 'src/daemon/index.ts']) {
      expect(isPeerImport(readFileSync(join(packageRoot, entry), 'utf8'))).toBe(
        false,
      );
    }
  });

  // 【補足】package.json の exports（Node.js のサブパス公開設定）で、型定義・ESM（import）・
  // CommonJS（require）それぞれの出力先が宣言されていること。無いと利用者が '@qwen-code/sdk/peer' を解決できない。
  it('declares the ./peer subpath in package.json exports', () => {
    const pkg = JSON.parse(
      readFileSync(join(packageRoot, 'package.json'), 'utf8'),
    ) as { exports: Record<string, Record<string, string>> };
    expect(pkg.exports['./peer']).toEqual({
      types: './dist/peer/index.d.ts',
      import: './dist/peer/index.js',
      require: './dist/peer/index.cjs',
    });
  });
});
