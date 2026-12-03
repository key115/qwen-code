/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: conpty-host.ts（Windows の疑似コンソール ConPTY を使う PTY の終了後に、
// node-pty が解放し損ねる Worker スレッドやネイティブハンドルを後始末する処理）のテスト。
// conpty-host.ts は node-pty の非公開内部フィールド（_agent._pty など）に依存しているため、
//   1. package.json の node-pty バージョンが「検証済みの版」に固定されていることを確認し、
//      版が上がったら必ずテストが落ちて人手での再確認を強制する
//   2. 内部フィールドの形を模したオブジェクトで、解放処理が正しい分岐を通ることを確認する
// 実際の Windows や node-pty は使わず、os.platform() をモックして win32 / linux を切り替える。

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される変数を作る仕組み。
// vi.mock は import より前に巻き上げられるため、通常の const だとファクトリ実行時に未初期化になる。
// ここで作った osPlatform を node:os の platform() として差し込み、テストごとに戻り値を変える。
const { osPlatform } = vi.hoisted(() => ({ osPlatform: vi.fn() }));

// 【補足】node:os を「本物＋platform だけ差し替え」にする。default エクスポート
// （`import os from 'node:os'`）と名前付きエクスポートの両方に同じものを入れ、どちらの import 形式でも効くようにする。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const patched = { ...actual, platform: osPlatform };
  return { ...patched, default: patched };
});

import {
  disposeConoutWorker,
  noteConPtyHostReleased,
  releaseConPtyHost,
} from './conpty-host.js';

// The exact @lydell/node-pty pin whose JS field shape and native teardown
// semantics the release path in conpty-host.ts was verified against. A
// version bump turns this test red on purpose: re-check PTY_INPUT_QUEUE_FIELDS
// and queue mutation assumptions in pty-input-queue.ts, plus deferred _isReady
// startup writes, alongside the cleanup fields and src/win/conpty.cc (the baton erase
// became unconditional in 1.2.0-beta.14 — see conpty-host.ts), before updating
// the constant. The native POSIX queue test cannot exercise Windows
// _agent.inSocket or deferred _isReady writes: verify both on Windows manually.
//
// 日本語
// conpty-host.ts の解放処理が、JS 側のフィールド構成とネイティブ側の後始末の挙動について検証済みである
// @lydell/node-pty の正確な固定版。バージョンを上げるとこのテストはわざと失敗する。定数を更新する前に、
// pty-input-queue.ts の PTY_INPUT_QUEUE_FIELDS とキュー操作の前提、遅延された _isReady の起動時書き込み、
// 後始末対象のフィールド、src/win/conpty.cc（baton の削除は 1.2.0-beta.14 で無条件になった。
// conpty-host.ts 参照）を再確認すること。POSIX 上のネイティブキューのテストでは、Windows の
// _agent.inSocket や遅延された _isReady 書き込みは確認できないので、両方とも Windows 上で手動確認すること。
const VERIFIED_NODE_PTY = '1.2.0-beta.10';

describe('conpty-host', () => {
  // 【補足】既定は Windows（win32）として振る舞わせる。Windows 以外の挙動は最後のテストで個別に切り替える。
  beforeEach(() => {
    vi.clearAllMocks();
    osPlatform.mockReturnValue('win32');
  });

  // 【補足】packages/core/package.json とリポジトリルートの package.json の optionalDependencies から
  // @lydell/node-pty 系（プラットフォーム別バイナリ含む 7 個）を取り出し、すべて検証済みの版であることを確認する。
  // `new URL('../../package.json', import.meta.url)` は ESM でこのテストファイルの位置から相対パスを解決する定番の書き方
  // （CommonJS の __dirname の代わり）。
  it('pins the verified @lydell/node-pty version', () => {
    const coreManifest = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { optionalDependencies: Record<string, string> };
    const rootManifest = JSON.parse(
      readFileSync(
        new URL('../../../../package.json', import.meta.url),
        'utf8',
      ),
    ) as { optionalDependencies: Record<string, string> };

    const corePins = Object.fromEntries(
      Object.entries(coreManifest.optionalDependencies).filter(([name]) =>
        name.startsWith('@lydell/node-pty'),
      ),
    );
    const rootPins = Object.fromEntries(
      Object.entries(rootManifest.optionalDependencies).filter(([name]) =>
        name.startsWith('@lydell/node-pty'),
      ),
    );

    // Every platform pin core declares must be the verified version, so a bump
    // of any one — not just the loader key — turns this red and forces the
    // human re-check the comment above describes. The WindowsPtyAgent field
    // shape and conpty.cc baton-erase semantics live in the win32 prebuilds, so
    // those keys must trip the same guard as the loader.
    //
    // 日本語
    // core が宣言するすべてのプラットフォーム向け固定版は検証済みの版でなければならない。
    // ローダー用のキーだけでなく、どれか 1 つが上がってもテストが落ち、上のコメントにある人手の再確認を強制する。
    // WindowsPtyAgent のフィールド構成と conpty.cc の baton 削除の挙動は win32 用のビルド済みバイナリ
    // （prebuild）にあるため、それらのキーもローダーと同じ検査に引っかかる必要がある。
    expect(Object.keys(corePins)).toHaveLength(7);
    expect(
      Object.values(corePins).every((version) => version === VERIFIED_NODE_PTY),
    ).toBe(true);
    // packages/cli declares no node-pty and resolves the root-hoisted copy, so
    // the root manifest's seven must stay in lockstep with core's seven — the
    // declaration agent-view actually loads in a dev tree.
    //
    // 日本語
    // packages/cli は node-pty を宣言せず、ルートに巻き上げられた（hoist された）コピーを使う。
    // そのためルートの 7 個は core の 7 個と常に一致していなければならない。
    // 開発ツリーで agent-view が実際に読み込むのはルート側の宣言だからである。
    expect(corePins).toEqual(rootPins);
  });

  it('drives the release through the WindowsPtyAgent internals shape', () => {
    // The field shape releaseConPtyHost consumes: a node-pty bump that
    // renames these fields silently degrades the release to a warn + no-op.
    //
    // 日本語
    // releaseConPtyHost が参照するフィールド構成。node-pty の更新でこれらの名前が変わると、
    // 解放処理は警告を出して何もしない状態に、気付かれないまま劣化してしまう。
    // 【補足】_useConptyDll=false（OS 組み込みの inbox ConPTY）で未解放なら、ネイティブの kill(42, false) と
    // Worker の dispose の両方が呼ばれることを確認する。
    const nativeKill = vi.fn();
    const conoutDispose = vi.fn();
    const pty = {
      _agent: {
        _pty: 42,
        _useConptyDll: false,
        _ptyNative: { kill: nativeKill },
        _conoutSocketWorker: { dispose: conoutDispose },
      },
    };

    releaseConPtyHost(pty);

    expect(nativeKill).toHaveBeenCalledWith(42, false);
    expect(conoutDispose).toHaveBeenCalledOnce();
  });

  it('disposes only the worker when a bundled PTY was already killed', () => {
    // A kill() that really ran records the note; on the bundled backend the
    // release must then skip the native close but still dispose the worker
    // node-pty defers until more output.
    //
    // 日本語
    // 実際に kill() が走った場合はその旨が記録（note）される。同梱版（bundled: _useConptyDll=true）の
    // バックエンドでは、その後の解放処理はネイティブのクローズを省略しつつ、node-pty が
    // 追加の出力まで先延ばしにしている Worker の dispose だけは行わなければならない。
    const nativeKill = vi.fn();
    const conoutDispose = vi.fn();
    const pty = {
      _agent: {
        _pty: 42,
        _useConptyDll: true,
        _ptyNative: { kill: nativeKill },
        _conoutSocketWorker: { dispose: conoutDispose },
      },
    };
    noteConPtyHostReleased(pty);

    releaseConPtyHost(pty);

    expect(nativeKill).not.toHaveBeenCalled();
    expect(conoutDispose).toHaveBeenCalledOnce();
  });

  it('leaves a noted inbox PTY completely alone', () => {
    // The `_useConptyDll` discriminator: with the inbox backend a noted PTY
    // needs neither a second native close nor the worker dispose.
    //
    // 日本語
    // `_useConptyDll` による判別: inbox（OS 組み込み）バックエンドでは、記録済みの PTY に対して
    // 2 回目のネイティブクローズも Worker の dispose も不要（何もしない）。
    const nativeKill = vi.fn();
    const conoutDispose = vi.fn();
    const pty = {
      _agent: {
        _pty: 42,
        _useConptyDll: false,
        _ptyNative: { kill: nativeKill },
        _conoutSocketWorker: { dispose: conoutDispose },
      },
    };
    noteConPtyHostReleased(pty);

    releaseConPtyHost(pty);

    expect(nativeKill).not.toHaveBeenCalled();
    expect(conoutDispose).not.toHaveBeenCalled();
  });

  // 【補足】Windows 以外（ここでは linux）では、どの関数も PTY の内部に一切触れないこと。
  it('never touches the PTY off Windows', () => {
    osPlatform.mockReturnValue('linux');
    const nativeKill = vi.fn();
    const conoutDispose = vi.fn();
    const pty = {
      _agent: {
        _pty: 42,
        _useConptyDll: true,
        _ptyNative: { kill: nativeKill },
        _conoutSocketWorker: { dispose: conoutDispose },
      },
    };

    releaseConPtyHost(pty);
    disposeConoutWorker(pty);

    expect(nativeKill).not.toHaveBeenCalled();
    expect(conoutDispose).not.toHaveBeenCalled();
  });
});
