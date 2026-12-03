/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi, afterEach } from 'vitest';

import { assertFullIcuAvailable, icuSmallNeedsProbe } from './icu-check.js';
import { scrubNodeOptionsLoaderFlags } from '../config/shared-env-keys.js';

// 【補足】このファイルの役割: startup/icu-check.ts の単体テスト。icu-check.ts は、対話 UI を読み込む前に
// （src/llm.tsx から動的 import で呼ばれる）「この Node.js に完全な ICU（国際化用データ）があるか」を
// 使い捨ての子プロセスで Intl.Segmenter を実際に動かして確かめる。データが欠けた small-icu ビルドでは
// UI 読み込み時に SIGSEGV（セグメンテーション違反）で黙って落ちるため、その前に対処方法付きのエラーを出す。
// テスト対象:
//   - icuSmallNeedsProbe: ビルド情報 icu_small の値からプローブ（子プロセスでの試験実行）が必要か判定
//   - assertFullIcuAvailable: プローブの結果に応じて続行 / 警告 / process.exit(1) を行う
//   - scrubNodeOptionsLoaderFlags: 子プロセスに渡す NODE_OPTIONS からローダー系フラグだけを除く
// プローブ関数は引数で差し替えられる（依存性注入）ので、多くのテストは偽のプローブ結果を渡して分岐を検証する。
//
// 【補足】偽のプローブ結果。okProbe は正常終了（終了コード 0）、segfaultProbe は SIGSEGV で異常終了した
// 子プロセスを表す（spawnSync の戻り値と同じ形）。`as NodeJS.Signals` は文字列をシグナル名の型として扱う型アサーション。
const okProbe = () => ({ status: 0, signal: null });
const segfaultProbe = () => ({
  status: null,
  signal: 'SIGSEGV' as NodeJS.Signals,
});

// 【補足】icu_small が false（文字列 'false' も含む）なら完全 ICU なのでプローブ不要。true か、
// 値が記録されていない（undefined / null）場合は安全側に倒してプローブする。
// process.config.variables の値は文字列で入っていることがあるため、両方の形を確認している。
describe('icuSmallNeedsProbe', () => {
  it('skips the probe on builds that record full ICU', () => {
    expect(icuSmallNeedsProbe(false)).toBe(false);
    expect(icuSmallNeedsProbe('false')).toBe(false);
  });

  it('probes on small-icu builds', () => {
    expect(icuSmallNeedsProbe(true)).toBe(true);
    expect(icuSmallNeedsProbe('true')).toBe(true);
  });

  it('probes when the build does not record icu_small', () => {
    expect(icuSmallNeedsProbe(undefined)).toBe(true);
    expect(icuSmallNeedsProbe(null)).toBe(true);
  });
});

// 【補足】assertFullIcuAvailable は失敗時に process.exit(1) を呼び stderr に書く。テストプロセスが
// 本当に終了しないよう、exit と stderr.write を差し替え、afterEach で必ず元に戻す。
describe('assertFullIcuAvailable', () => {
  const originalExit = process.exit;
  const originalStderr = process.stderr.write;

  afterEach(() => {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
    vi.restoreAllMocks();
  });

  // 【補足】process.exit を「例外を投げるモック」に置き換える（exit の後の処理が続行しないようにするため）。
  // stderr への出力は配列 written に溜めて、メッセージ内容を後で検証できるようにする。
  function captureFailure() {
    const exitMock = vi.fn((code?: number) => {
      throw new Error(`exit:${code}`);
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (process as any).exit = exitMock;
    const written: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (process.stderr as any).write = (chunk: unknown) => {
      written.push(String(chunk));
      return true;
    };
    return { exitMock, written };
  }

  // 【補足】process.config.variables.icu_small を一時的に指定値にして fn を実行し、finally で元の
  // プロパティ記述子（descriptor）に戻すヘルパー。Object.defineProperty でプロパティ自体を差し替えている。
  function withIcuSmall(value: unknown, fn: () => void) {
    // needsProbe() reads process.config.variables; the variables object is
    // frozen, but process.config itself is reconfigurable. Pin the branch
    // instead of asserting a property of the runner's Node build.
    //
    // 日本語
    // needsProbe() は process.config.variables を読む。variables は凍結されているが、
    // process.config 自体は再定義できる。テスト環境の Node ビルドの性質を前提にせず、
    // このテストで通す分岐を指定する。
    const original = Object.getOwnPropertyDescriptor(process, 'config')!;
    const variables = {
      ...(original.value as { variables: Record<string, unknown> }).variables,
    };
    if (value === undefined) {
      delete variables['icu_small'];
    } else {
      variables['icu_small'] = value;
    }
    Object.defineProperty(process, 'config', {
      ...original,
      value: { ...(original.value as object), variables },
    });
    try {
      fn();
    } finally {
      Object.defineProperty(process, 'config', original);
    }
  }

  // 【補足】Intl.Segmenter を一時的に undefined にして fn を実行するヘルパー。needsProbe() は Segmenter が無い
  // 環境ではプローブが必須になるので、ビルド情報に関係なくプローブ経路を通すために使っている。
  function withoutSegmenter(fn: () => void) {
    // force the needs-probe path by hiding Intl.Segmenter from this test's view
    //
    // 日本語
    // Intl.Segmenter をこのテストから隠し、プローブが必要になる経路を通す。
    const original = Intl.Segmenter;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (Intl as any).Segmenter = undefined;
    try {
      fn();
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (Intl as any).Segmenter = original;
    }
  }

  // 【補足】完全 ICU ビルドでは子プロセスを起動しない（起動時間を無駄にしない）ことを確認する。
  it('skips the probe on builds that record full ICU', () => {
    withIcuSmall(false, () => {
      const probe = vi.fn(okProbe);
      assertFullIcuAvailable(probe);
      expect(probe).not.toHaveBeenCalled();
    });
  });

  // 【補足】small-icu では Segmenter のコンストラクタ自体は成功してしまうため、存在チェックだけでは不十分で、
  // 必ずプローブする。
  it('probes on small-icu builds even when Intl.Segmenter exists', () => {
    withIcuSmall(true, () => {
      const probe = vi.fn(okProbe);
      assertFullIcuAvailable(probe);
      expect(probe).toHaveBeenCalledTimes(1);
    });
  });

  it('probes when the build does not record icu_small', () => {
    withIcuSmall(undefined, () => {
      const probe = vi.fn(okProbe);
      assertFullIcuAvailable(probe);
      expect(probe).toHaveBeenCalledTimes(1);
    });
  });

  // 【補足】子プロセスが SIGSEGV で落ちたら終了コード 1 で終了し、メッセージに対処方法
  // （'full ICU data'、RHEL のパッケージ名 'nodejs-full-i18n'）が含まれることを確認する。
  it('exits with an actionable message when the probe child segfaults', () => {
    const { exitMock, written } = captureFailure();
    withoutSegmenter(() => {
      expect(() => assertFullIcuAvailable(segfaultProbe)).toThrow('exit:1');
    });
    expect(exitMock).toHaveBeenCalledWith(1);
    expect(written.join('')).toContain('full ICU data');
    expect(written.join('')).toContain('nodejs-full-i18n');
  });

  // 【補足】プローブが正常終了すれば例外も exit もなく戻る。
  it('passes when the probe child runs cleanly', () => {
    withoutSegmenter(() => {
      assertFullIcuAvailable(okProbe);
    });
  });

  it('warns and continues when the probe process cannot even start', () => {
    // A spawn-level failure is not an ICU verdict: the host may be fine, and
    // refusing it would be a wrong diagnosis.
    //
    // 日本語
    // 子プロセスの起動に失敗しても、ホストの ICU に問題があるとは判断できない。
    // 正常なホストを拒否しないことを確かめる。
    const { exitMock, written } = captureFailure();
    const spawnErrorProbe = () => ({
      status: null,
      signal: null,
      error: new Error('spawn failed'),
    });
    withoutSegmenter(() => {
      assertFullIcuAvailable(spawnErrorProbe);
    });
    expect(exitMock).not.toHaveBeenCalled();
    expect(written.join('')).toContain('failed to start');
  });

  it('probes when the Intl binding itself is absent', () => {
    // no-icu builds can strip the Intl namespace entirely; the check must
    // report instead of throwing ReferenceError on `typeof Intl.Segmenter`
    //
    // 日本語
    // no-icu ビルドでは Intl 自体がない場合がある。
    // `typeof Intl.Segmenter` が ReferenceError を送出する前に、未対応として報告する。
    const original = (globalThis as Record<string, unknown>)['Intl'];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any)['Intl'] = undefined;
    try {
      const probe = vi.fn(okProbe);
      assertFullIcuAvailable(probe);
      expect(probe).toHaveBeenCalledTimes(1);
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (globalThis as any)['Intl'] = original;
    }
  });

  it('forwards a parent --icu-data-dir to the probe child', () => {
    // a user who repairs ICU with Node's own flag has a working parent; the
    // child must get the same flag or it faults and misdiagnoses the host
    //
    // 日本語
    // 利用者が Node のフラグで ICU を補った場合は、親プロセスでは動作する。
    // 子プロセスにも同じフラグを渡さないと、動作しないホストだと誤判定する。
    const original = process.execArgv;
    try {
      process.execArgv = ['--icu-data-dir=/tmp/fake-icu'];
      let captured: string[] = [];
      withoutSegmenter(() => {
        assertFullIcuAvailable((command, args) => {
          captured = args;
          return { status: 0, signal: null };
        });
      });
      expect(captured).toEqual([
        '--icu-data-dir=/tmp/fake-icu',
        '-e',
        expect.stringContaining('.segment('),
      ]);

      process.execArgv = ['--icu-data-dir', '/tmp/fake-icu'];
      captured = [];
      withoutSegmenter(() => {
        assertFullIcuAvailable((command, args) => {
          captured = args;
          return { status: 0, signal: null };
        });
      });
      expect(captured).toEqual([
        '--icu-data-dir',
        '/tmp/fake-icu',
        '-e',
        expect.stringContaining('.segment('),
      ]);
    } finally {
      process.execArgv = original;
    }
  });

  // 【補足】このテストと次の 2 つは偽のプローブを使わず、本物の子 Node プロセスを起動する（実行環境の Node が
  // 完全 ICU を持っている前提）。
  it('runs the real child probe successfully on a healthy runtime', () => {
    // exercises defaultProbe and the real PROBE_SOURCE: a child Node process
    // iterates an Intl.Segmenter segmentation and must exit 0 here
    //
    // 日本語
    // defaultProbe と実物の PROBE_SOURCE を通す。
    // 子の Node プロセスで Intl.Segmenter の分割結果をたどり、終了コード 0 を確認する。
    withoutSegmenter(() => {
      assertFullIcuAvailable();
    });
  });

  it('keeps a broken NODE_OPTIONS out of the probe child', () => {
    // without the scrub this child would die resolving the bogus --require
    // and the host would be misdiagnosed as ICU-less
    //
    // 日本語
    // 環境を整えなければ、子プロセスは不正な --require を解決しようとして停止し、
    // ホストに ICU がないと誤判定する。
    const hadOptions = 'NODE_OPTIONS' in process.env;
    const originalOptions = process.env['NODE_OPTIONS'];
    process.env['NODE_OPTIONS'] = '--require /nonexistent-icu-test-module';
    try {
      withoutSegmenter(() => {
        assertFullIcuAvailable();
      });
    } finally {
      if (hadOptions) {
        process.env['NODE_OPTIONS'] = originalOptions;
      } else {
        delete process.env['NODE_OPTIONS'];
      }
    }
  });

  it('keeps --icu-data-dir in NODE_OPTIONS while dropping its loader hooks', () => {
    // NODE_OPTIONS is a documented carrier of the ICU data path: the probe
    // child must keep that flag even while the bogus --require is scrubbed.
    //
    // 日本語
    // NODE_OPTIONS は ICU データのパスを指定できる正式な経路である。
    // 不正な --require を取り除く際も、このフラグは子プロセスに渡す。
    const hadOptions = 'NODE_OPTIONS' in process.env;
    const originalOptions = process.env['NODE_OPTIONS'];
    process.env['NODE_OPTIONS'] =
      '--require /nonexistent-icu-test-module --icu-data-dir=/tmp/ignored-on-full-icu';
    try {
      withoutSegmenter(() => {
        assertFullIcuAvailable();
      });
    } finally {
      if (hadOptions) {
        process.env['NODE_OPTIONS'] = originalOptions;
      } else {
        delete process.env['NODE_OPTIONS'];
      }
    }
  });

  // 【補足】Node はオプション名の `-` と `_` を同一視するので、--experimental_loader 形式も除去対象になる。
  it('drops underscore experimental loader hooks', () => {
    expect(scrubNodeOptionsLoaderFlags('--experimental_loader=hook.mjs')).toBe(
      '',
    );
  });

  // 【補足】--require / --import のようなローダー系（子プロセスに任意コードを読み込ませる）フラグだけを除き、
  // --icu-data-dir やメモリ上限などの無害なフラグは残すことを確認する。
  it('drops only loader hooks from a NODE_OPTIONS value', () => {
    expect(
      scrubNodeOptionsLoaderFlags(
        '--require /bogus --icu-data-dir=/icu --max-old-space-size=4096 --import=./spy.mjs',
      ),
    ).toBe('--icu-data-dir=/icu --max-old-space-size=4096');
  });
});
