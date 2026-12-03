/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { getPty, loadPty } from './getPty.js';

// 【補足】このファイルの役割: getPty.ts（PTY＝疑似端末のネイティブ実装を動的に読み込む処理）の単体テスト。
// 検証観点:
// 1. Bun 実行時に本物の Bun 用 PTY バックエンド（qwen-bun-pty）が読み込めること（Windows 以外のホストのみ）
// 2. Bun + Windows では「未対応」という理由付きで null を返すこと
// 3. プリビルド（ネイティブアドオン）が読めないときも例外にせず null＋理由を返すこと
// 4. Node 経路で 2 つの候補が両方失敗したとき、両方の理由を連結して返すこと
// 5. 失敗理由が「呼び出しごとの戻り値」で運ばれ、並行／前後の別呼び出しの結果と混ざらないこと（#11872 の設計意図）
// process.versions.bun や process.platform を一時的に書き換えるヘルパーは、元に戻す関数を返す（try/finally で必ず復元）。

// `@lydell/node-pty` is vendored in this repo's node_modules, so a plain
// import resolves on the build host and the "neither backend loaded" arm would
// never run. Fail it the way a broken prebuild does, and let the genuinely
// absent `node-pty` specifier fail on its own, so both messages in the reason
// are produced by the code under test rather than supplied by the test.
//
// 日本語
// `@lydell/node-pty` はこのリポジトリの node_modules に同梱されているため、普通に import すると
// ビルドホスト上では解決できてしまい、「どちらのバックエンドも読み込めなかった」分岐が一度も実行されない。
// そこで壊れたプリビルドと同じ失敗の仕方をさせ、本当に存在しない `node-pty` の指定子は自然に失敗させる。
// こうすることで、理由文字列に入る 2 つのメッセージがどちらも、テストが用意したものではなく
// テスト対象のコードによって生成されたものになる。
// 【補足】vi.mock のファクトリ内で throw すると、そのモジュールの import が失敗（reject）する。
vi.mock('@lydell/node-pty', () => {
  throw new Error('native module failed to dlopen: pty.node');
});

// getPty.ts branches on `'bun' in process.versions`; this mirrors the marker
// Desktop's Bun build carries without touching the real descriptor.
//
// 日本語
// getPty.ts は `'bun' in process.versions` で分岐する。これは Desktop 版の Bun ビルドが持つ目印を再現するもので、
// 本物のプロパティ記述子（descriptor）を壊さない（戻り値の関数で元に戻す）。
// 【注意: 実装との差異】現在の getPty.ts は runtime-info.ts の isBunRuntime()
// （`typeof process.versions['bun'] === 'string'`）で判定している。process.versions.bun に文字列を
// 設定すればどちらの判定でも Bun 扱いになるので、テストの効果は同じ。
function markBunRuntime(): () => void {
  const original = Object.getOwnPropertyDescriptor(process.versions, 'bun');

  Object.defineProperty(process.versions, 'bun', {
    value: '1.3.8',
    configurable: true,
  });

  return () => {
    if (original) {
      Object.defineProperty(process.versions, 'bun', original);
    } else {
      const versions = process.versions as typeof process.versions & {
        bun?: string;
      };
      delete versions.bun;
    }
  };
}

// The Bun PTY backend is POSIX-only (bun-pty.ts); Windows stays gated under
// Bun until ConPTY is validated there. The real-load test is host-gated;
// interleaving tests pin POSIX and mock only the native load probe so they
// exercise call isolation without requiring another host's native package.
// Neither a spoofed platform nor a skipped real-load test validates Windows.
//
// 日本語
// Bun 用 PTY バックエンド（bun-pty.ts）は POSIX 専用で、Windows は ConPTY が Bun 上で検証されるまで
// Bun では閉じたまま（ゲートされたまま）にしている。本物を読み込むテストはホスト環境によって実行可否が決まる。
// 呼び出しの入れ違い（interleaving）を検証するテストは POSIX に固定し、ネイティブ読み込みの確認部分だけを
// モックするので、他ホスト用のネイティブパッケージが無くても「呼び出しごとの分離」を検証できる。
// プラットフォームを偽装したテストも、スキップされた実読み込みテストも、Windows での動作を保証するものではない。
function markPosix(): () => void {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');

  Object.defineProperty(process, 'platform', {
    value: 'linux',
    configurable: true,
  });

  return () => {
    if (original) {
      Object.defineProperty(process, 'platform', original);
    }
  };
}

// 【補足】markPosix() の Windows 版。Bun + Windows の「未対応」分岐を通すために使う。
function markWin32(): () => void {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');

  Object.defineProperty(process, 'platform', {
    value: 'win32',
    configurable: true,
  });

  return () => {
    if (original) {
      Object.defineProperty(process, 'platform', original);
    }
  };
}

describe('getPty', () => {
  // 【補足】it.runIf(条件) は条件が true のときだけ実行するテスト（JUnit の @EnabledIf に近い）。
  // 実ホストが Windows だと Bun 用アドオンが無いので、それ以外でのみ本物の読み込みを確認する。
  it.runIf(process.platform !== 'win32')(
    'loads the real PTY backend under Bun',
    async () => {
      const restoreBun = markBunRuntime();

      try {
        // Loading probes the addon but must not spawn anything — the
        // child is only created inside spawn().
        // 読み込み時にはアドオンを試し読みするだけで、何も起動してはならない――
        // 子プロセスは spawn() の中でのみ作られる。
        const { impl, loadError } = await loadPty();

        expect(loadError).toBeNull();
        expect(impl).not.toBeNull();
        expect(impl?.name).toBe('qwen-bun-pty');
        await expect(getPty()).resolves.toMatchObject({
          name: 'qwen-bun-pty',
        });
      } finally {
        restoreBun();
      }
    },
  );

  it('keeps the honest gate on Windows under Bun', async () => {
    const restoreBun = markBunRuntime();
    const restorePlatform = markWin32();

    try {
      const { impl, loadError } = await loadPty();

      expect(impl).toBeNull();
      expect(loadError).toMatch(/Bun runtime/);
      expect(loadError).toMatch(/Windows/);
      await expect(getPty()).resolves.toBeNull();
    } finally {
      restorePlatform();
      restoreBun();
    }
  });

  // 【補足】vi.resetModules() でモジュールキャッシュを捨て、vi.doMock()（巻き上げされない動的モック）で
  // bun-pty.js を差し替えてから getPty.js を import し直す。finally で doUnmock と resetModules を行い、
  // 後続テストにモックが漏れないようにしている。
  it('reports a Bun prebuild that fails to load as no backend', async () => {
    const restoreBun = markBunRuntime();
    const restorePlatform = markPosix();
    vi.resetModules();
    vi.doMock('./bun-pty.js', () => ({
      loadAddon: () => {
        throw new Error("Cannot find module '@lydell/node-pty-linux-x64'");
      },
    }));

    try {
      const fresh = await import('./getPty.js');
      const { impl, loadError } = await fresh.loadPty();

      expect(impl).toBeNull();
      expect(loadError).toMatch(/Cannot find module/);
      await expect(fresh.getPty()).resolves.toBeNull();
    } finally {
      vi.doUnmock('./bun-pty.js');
      vi.resetModules();
      restorePlatform();
      restoreBun();
    }
  });

  it('joins both backend failures into the reason of the call that saw them', async () => {
    const { impl, loadError } = await loadPty();

    expect(impl).toBeNull();
    // Both imports failed, both messages reported, in the order they were
    // tried, joined into one sentence — not collapsed to the first failure.
    // (vitest wraps the mocked import's rejection, so match the inner message
    // this module produced.)
    // 両方の import が失敗し、両方のメッセージが、試した順に 1 つの文に連結されて報告される――
    // 最初の失敗だけに縮められてはいない。
    // （vitest はモックされた import の reject をラップするので、このモジュールが生成した内側のメッセージで照合する。）
    const failures = [loadError].flatMap((reason) =>
      (reason ?? '').split('; '),
    );
    expect(failures).toHaveLength(2);
    expect(failures[0]).toMatch(/native module failed to dlopen: pty\.node/);
    expect(failures[1]).toMatch(/node-pty/);
    // ...and not another arm's reason.
    // ……そして別の分岐（Bun 経路）の理由が混ざっていないこと。
    expect(loadError).not.toMatch(/Bun runtime/);
  });

  it("keeps each call's own result when another call lands in between", async () => {
    vi.resetModules();
    const addonProbe = vi.fn();
    vi.doMock('./bun-pty.js', () => ({ loadAddon: addonProbe }));
    try {
      const { loadPty: isolatedLoadPty } = await import('./getPty.js');
      // The failing Node call starts before the Bun call but is read after it.
      // Only native loading is simulated; per-call result ownership is real.
      // 失敗する Node 経路の呼び出しを Bun 経路の呼び出しより先に開始し、結果はその後で読む。
      // 模擬しているのはネイティブ読み込みだけで、「結果が呼び出しごとに所有される」こと自体は本物の挙動。
      // 【補足】手順: (1) Node 経路で loadPty() を開始（await しない）→ (2) setImmediate で 1 ティック進める →
      // (3) Bun 環境に切り替えて別の loadPty() を完了 → (4) 最初の呼び出しの結果を読み、Bun 側の成功で
      // 上書きされていないことを確認する。理由をモジュール変数に持つ実装だとここで壊れる。
      const failing = isolatedLoadPty();
      await new Promise((resolve) => setImmediate(resolve));
      const restoreBun = markBunRuntime();
      const restorePlatform = markPosix();
      try {
        const bun = await isolatedLoadPty();
        expect(bun.impl?.name).toBe('qwen-bun-pty');
        expect(bun.loadError).toBeNull();
        expect(addonProbe).toHaveBeenCalledOnce();
      } finally {
        restorePlatform();
        restoreBun();
      }
      const failed = await failing;
      expect(failed.impl).toBeNull();
      expect(failed.loadError).toMatch(
        /native module failed to dlopen: pty\.node/,
      );
      expect(failed.loadError).not.toMatch(/Bun runtime/);
    } finally {
      vi.doUnmock('./bun-pty.js');
      vi.resetModules();
    }
  });

  // 【補足】成功した呼び出しの後で、環境を戻して再度呼ぶと失敗理由が新たに返ること（前回の成功結果を
  // キャッシュして使い回していないこと）を確認する。
  it("does not reuse a previous call's result for a later failure", async () => {
    vi.resetModules();
    const addonProbe = vi.fn();
    vi.doMock('./bun-pty.js', () => ({ loadAddon: addonProbe }));
    try {
      const { loadPty: isolatedLoadPty } = await import('./getPty.js');
      const restoreBun = markBunRuntime();
      const restorePlatform = markPosix();
      try {
        const bun = await isolatedLoadPty();
        expect(bun.impl?.name).toBe('qwen-bun-pty');
        expect(bun.loadError).toBeNull();
        expect(addonProbe).toHaveBeenCalledOnce();
      } finally {
        restorePlatform();
        restoreBun();
      }
      const later = await isolatedLoadPty();
      expect(later.impl).toBeNull();
      expect(later.loadError).toMatch(
        /native module failed to dlopen: pty\.node/,
      );
      expect(later.loadError).not.toMatch(/Bun runtime/);
    } finally {
      vi.doUnmock('./bun-pty.js');
      vi.resetModules();
    }
  });
});
