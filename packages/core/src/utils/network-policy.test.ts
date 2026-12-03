/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: utils/network-policy.ts（接続先 URL をネットワークポリシーに従って検証する
// 薄いラッパー）のテスト。ポリシーが 'public' のときだけ @qwen-code/network-policy パッケージを
// 動的 import し、DNS 解決先がループバックやプライベート IP でないか確認する（SSRF 対策）。
// 呼び出し元は utils/fetch.ts、extension/npm.ts・marketplace.ts、omni/download.ts など。
// 検証の要点は「重いパッケージを本当に必要になるまで読み込まない（遅延 import）」ことと、
// 読み込んだ後は正しく委譲・ブロックされること。
// 【補足】afterEach でモックを解除し vi.resetModules() でモジュールキャッシュを捨て、
// 他テストに読み込み済み状態が漏れないようにしている。

afterEach(() => {
  vi.doUnmock('@qwen-code/network-policy');
  vi.resetModules();
});

// 【補足】1 つのテストで段階的に確認する:
//   1. ラッパーを import しただけでは @qwen-code/network-policy は読み込まれない（load 未呼び出し）
//   2. ポリシー未指定なら検証せず、渡した URL オブジェクトをそのまま返す（認証情報付き ftp でも素通し）
//   3. 既に中断済みの AbortSignal なら、URL の解析やパッケージ読み込みより先に中断理由で reject する
//   4. 'public' で初めてパッケージを 1 回だけ読み込み、本物の resolveNetworkTarget に委譲する。
//      戻り値には検証済み IP に固定する lookup 関数と curl の --resolve 用文字列が付く
//   5. 127.0.0.1（ループバック）はブロックされ、2 回目以降はパッケージを再読み込みしない
// 【補足】モックの意図: load は「パッケージ読み込み」が起きたかを数えるための関数。中身は本物
// （vi.importActual）を返しつつ、resolveNetworkTarget だけを呼び出し記録用の delegate で包んでいる。
it('loads shared network policy only when a live public request needs it', async () => {
  vi.resetModules();
  const delegate =
    vi.fn<typeof import('@qwen-code/network-policy').resolveNetworkTarget>();
  const load = vi.fn(async () => {
    const actual = await vi.importActual<
      typeof import('@qwen-code/network-policy')
    >('@qwen-code/network-policy');
    return {
      ...actual,
      resolveNetworkTarget: delegate.mockImplementation(
        actual.resolveNetworkTarget,
      ),
    };
  });
  vi.doMock('@qwen-code/network-policy', load);

  const { resolveNetworkTarget } = await import('./network-policy.js');
  expect(load).not.toHaveBeenCalled();
  const unrestricted = new URL('ftp://user:secret@localhost/archive#part');
  const target = await resolveNetworkTarget(unrestricted);
  expect(target).toEqual({ url: unrestricted });
  expect(target.url).toBe(unrestricted);

  const reason = new Error('cancelled before resolution');
  await expect(
    resolveNetworkTarget('invalid URL', 'public', AbortSignal.abort(reason)),
  ).rejects.toBe(reason);
  expect(load).not.toHaveBeenCalled();
  expect(delegate).not.toHaveBeenCalled();

  const url = new URL('https://8.8.8.8:8443/archive');
  const signal = new AbortController().signal;
  const checked = await resolveNetworkTarget(url, 'public', signal);
  expect(load).toHaveBeenCalledTimes(1);
  expect(delegate).toHaveBeenCalledExactlyOnceWith(url, 'public', signal);
  expect(checked.url).toBe(url);
  expect(checked.lookup).toBeTypeOf('function');
  expect(checked.curlResolve).toBe('8.8.8.8:8443:8.8.8.8');

  await expect(
    resolveNetworkTarget('https://127.0.0.1/archive', 'public'),
  ).rejects.toThrow('resolved to a blocked address');
  expect(load).toHaveBeenCalledTimes(1);
});
