/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SDK のサブパス '@qwen-code/sdk/daemon/transports'
// （src/daemon/transports.ts）が公開する API の「表面（surface）」を固定するテスト。
// ACP over HTTP / WebSocket、自動再接続、REST+SSE などの具体的トランスポートと
// negotiateTransport（サーバーと相談して使うトランスポートを選ぶ関数）が、
// 実行時の値・型・package.json の exports の 3 観点で公開され続けていることを確認する。
// これらが消えると、外部 SDK 利用者（agent-web 等）のビルドが壊れる。
import { describe, it, expect, expectTypeOf } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as Transports from '../../src/daemon/transports.js';
import type {
  NegotiateTransportOptions,
  TransportFactory,
} from '../../src/daemon/transports.js';

const here = dirname(fileURLToPath(import.meta.url));
const pkgPath = join(here, '..', '..', 'package.json');

describe('@qwen-code/sdk/daemon/transports — opt-in transport surface', () => {
  it('exports the concrete ACP transports + negotiateTransport at runtime', () => {
    // Locks the consumer-facing contract that lets agent-web (and any
    // external SDK consumer) get resumable ACP-over-HTTP without forking
    // or reaching into source paths. These deliberately live OFF the
    // default `./daemon` barrel to keep its browser bundle under budget;
    // if a future barrel reshuffle drops them here, this fails loudly.
    //
    // 日本語
    // agent-web（および外部の SDK 利用者）が、フォークしたりソースパスに直接手を入れたりせずに
    // 再開可能な ACP-over-HTTP を使えるようにするための、利用者向けの契約を固定する。
    // これらは既定の `./daemon` バレル（barrel: まとめて再 export するだけの index ファイル）から
    // 意図的に外してあり、ブラウザ向けバンドルのサイズ予算を守っている。
    // 将来バレルを組み替えてここから消えてしまったら、このテストが明確に失敗する。
    expect(typeof Transports.AcpHttpTransport).toBe('function');
    expect(typeof Transports.AcpWsTransport).toBe('function');
    expect(typeof Transports.AutoReconnectTransport).toBe('function');
    expect(typeof Transports.RestSseTransport).toBe('function');
    expect(typeof Transports.negotiateTransport).toBe('function');
  });

  it('AcpHttpTransport advertises native replay (supportsReplay)', () => {
    // The whole reason to expose this transport: it natively sends
    // Last-Event-ID on reconnect, which is what closes the §1.8
    // mid-turn content-loss gap against the resumable daemon stream.
    //
    // 日本語
    // このトランスポートを公開する最大の理由: 再接続時にネイティブで Last-Event-ID ヘッダーを送る。
    // これにより、再開可能な daemon ストリームに対して「ターン途中で切断すると内容が欠落する」
    // 問題（設計書 §1.8）を解消できる。
    // 【補足】Last-Event-ID は SSE（Server-Sent Events）の標準ヘッダーで、最後に受け取ったイベント ID を
    // サーバーに伝え、その続きから再送してもらうための仕組み。
    const t = new Transports.AcpHttpTransport(
      'http://localhost:0',
      undefined,
      globalThis.fetch.bind(globalThis),
    );
    expect(t.type).toBe('acp-http');
    expect(t.supportsReplay).toBe(true);
  });

  it('exposes the transport option types at the subpath (compile-time)', () => {
    expectTypeOf<NegotiateTransportOptions>().not.toBeNever();
    expectTypeOf<TransportFactory>().not.toBeNever();
    // The fetchFn injection point must stay on the negotiate options.
    // fetchFn（fetch 実装を差し替えるための注入ポイント）は negotiate のオプションに残っていなければならない。
    // 【補足】expectTypeOf は型だけを検査する vitest の API。実行時には何もしないが、tsc の型チェックで失敗する。
    expectTypeOf<
      NonNullable<NegotiateTransportOptions['fetchFn']>
    >().toEqualTypeOf<typeof globalThis.fetch>();
  });

  it('declares the ./daemon/transports subpath in package.json exports', () => {
    // The runtime imports above resolve via the bundler's source mapping;
    // this pins the *published* contract so the subpath actually ships.
    // 上の実行時 import はバンドラー（テスト時の解決設定）がソースへ対応付けて解決しているだけなので、
    // ここでは *公開される* 契約（package.json の exports）を固定し、サブパスが実際に配布物に含まれることを保証する。
    // 【補足】exports の types / import / require はそれぞれ TypeScript 型定義・ESM・CommonJS 用のエントリ。
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      exports: Record<string, Record<string, string>>;
    };
    const entry = pkg.exports['./daemon/transports'];
    expect(entry).toBeDefined();
    // Bracket access: `entry` is typed via an index signature.
    // ブラケット記法を使う理由: `entry` はインデックスシグネチャ（Record<string, string>）で型付けされているため。
    expect(entry['types']).toBe('./dist/daemon/transports.d.ts');
    expect(entry['import']).toBe('./dist/daemon/transports.js');
    expect(entry['require']).toBe('./dist/daemon/transports.cjs');
  });
});
