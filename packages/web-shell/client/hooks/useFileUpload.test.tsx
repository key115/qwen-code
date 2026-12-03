// @vitest-environment jsdom
import { act } from 'react';
import {
  DaemonUnavailableError,
  type DaemonAvailability,
} from '../daemon/availability';
import { DaemonAvailabilityContext } from '../daemon/availability-context';
import {
  ServiceAvailabilityContext,
  ServiceUnavailableError,
  type ServiceAvailabilityController,
} from '../utils/service-availability.js';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: useFileUpload.ts（ドロップ/ファイル選択で受け取ったファイルを daemon 経由で
// ワークスペースへ 1 件ずつ順番にアップロードするキューのフック）の単体テスト。
// 検証の柱:
//   1. 逐次処理: 1 件ずつ選択順にアップロードし、途中で追加されたファイルはキューに並ぶ
//   2. ローカル検証: サイズ上限超過・件数上限超過・daemon なしは HTTP を送らずにエラー行にする
//   3. 取り消しと世代（generation）管理: 削除・アンマウント・ワークスペース切替の後に、
//      古い要求の遅れた完了/失敗が状態を書き換えたり、キューの残りが新しい送信先へ流れたりしないこと
//   4. 進捗表示: 0〜1 に収め、細かすぎる更新はまとめて再レンダーを減らす
//   5. daemon 停止検出: 通信失敗を可用性コントローラーへ報告し、残りのキューを止める
// アップロード API（FileUploadClient.uploadWorkspaceFile）はモックで、deferred の Promise を返して
// 完了タイミングをテスト側から制御する。
//
// 【補足】daemon の可用性（availability）コントローラーのモック。enabled=true のときだけ Context で提供する。
// reportFailure が呼ばれると available=false になり、以後 assertAvailable が DaemonUnavailableError を投げる
// （＝通信失敗で daemon 停止と判定された状態を再現）。
const availabilityMock = {
  enabled: false,
  available: true,
  controller: {
    getSnapshot: () =>
      availabilityMock.available ? 'available' : 'unavailable',
    subscribe: () => () => {},
    getGeneration: () => 0,
    assertAvailable: vi.fn(() => {
      if (!availabilityMock.available) throw new DaemonUnavailableError();
    }),
    reportFailure: vi.fn(() => {
      availabilityMock.available = false;
    }),
  },
};

import {
  useFileUpload,
  type FileUploadClient,
  type UseFileUploadReturn,
} from './useFileUpload';

let root: Root | null = null;
let container: HTMLDivElement | null = null;

interface ProbeProps {
  client: FileUploadClient | undefined;
  maxBytes: number;
  targetKey: string;
}

// 【補足】latest=フックの最新の戻り値（uploads 配列・uploadFiles・removeUpload・isBusy）。
// probeRenderCount=Probe の描画回数。描画と effect の間の競合を検証するテストで使う。
let latest: UseFileUploadReturn | undefined;
let probeRenderCount = 0;

function Probe({ client, maxBytes, targetKey }: ProbeProps) {
  latest = useFileUpload({ client, maxBytes, targetKey });
  probeRenderCount += 1;
  return null;
}

// 【補足】Probe を可用性 Context の Provider で包んだツリーを作る。
// render() は act() 内で描画するが、act を使わずに描画したいテスト用に分けてある。
function buildProbeTree(props: ProbeProps) {
  return (
    <DaemonAvailabilityContext.Provider
      value={
        availabilityMock.enabled
          ? (availabilityMock.controller as unknown as DaemonAvailability)
          : undefined
      }
    >
      <Probe {...props} />
    </DaemonAvailabilityContext.Provider>
  );
}

function render(props: ProbeProps) {
  act(() => root!.render(buildProbeTree(props)));
}

// 【補足】指定サイズ（バイト）のダミーファイルを作る。
function makeFile(name: string, size = 3): File {
  // jsdom's File honours the provided blob bytes; pad to the requested size.
  // jsdom の File は渡したバイト列の長さをそのままサイズにするので、指定サイズ分の 0 で埋める。
  return new File([new Uint8Array(size)], name);
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

// 【補足】外部から resolve/reject できる Promise を作るヘルパー。アップロードを「通信中」のまま
// 止めておき、その間に削除やワークスペース切替を行ってから完了させる、という順序制御に使う。
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 【補足】テストで使うアップロードのサイズ上限（バイト）。
const MAX = 1024;

// 【補足】各テスト前に新しい React ルートを作り、可用性モックを「無効・利用可能」に戻し、モックの呼び出し記録を消す。
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  latest = undefined;
  availabilityMock.enabled = false;
  availabilityMock.available = true;
  vi.clearAllMocks();
  probeRenderCount = 0;
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.restoreAllMocks();
});

describe('useFileUpload', () => {
  // 【補足】複数ファイルを渡すと、同時ではなく選択順に 1 件ずつアップロードされること
  // （1 件目が uploading の間、2 件目は pending）と、全件完了で isBusy=false になることを確認。
  it('uploads a batch sequentially in selection order', async () => {
    const calls: string[] = [];
    const gates: Array<
      Deferred<{
        kind: 'file_upload';
        path: string;
        sizeBytes: number;
        hash: `sha256:${string}`;
      }>
    > = [];
    const client: FileUploadClient = {
      uploadWorkspaceFile: vi.fn((req) => {
        calls.push(req.path);
        const gate =
          deferred<
            Awaited<ReturnType<FileUploadClient['uploadWorkspaceFile']>>
          >();
        gates.push(gate as never);
        return gate.promise;
      }),
    };
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });

    act(() => {
      latest!.uploadFiles([makeFile('one.txt'), makeFile('two.txt')], '.');
    });
    // Only the first item starts; the second stays pending.
    // 開始するのは 1 件目だけで、2 件目は pending のまま。
    expect(calls).toEqual(['one.txt']);
    expect(latest!.uploads.map((u) => u.status)).toEqual([
      'uploading',
      'pending',
    ]);
    expect(latest!.isBusy).toBe(true);

    await act(async () => {
      gates[0].resolve({
        kind: 'file_upload',
        path: 'one.txt',
        sizeBytes: 3,
        hash: `sha256:${'a'.repeat(64)}`,
      });
    });
    expect(calls).toEqual(['one.txt', 'two.txt']);
    expect(latest!.uploads[0]).toMatchObject({
      status: 'done',
      resultPath: 'one.txt',
    });

    await act(async () => {
      gates[1].resolve({
        kind: 'file_upload',
        path: 'two.txt',
        sizeBytes: 3,
        hash: `sha256:${'b'.repeat(64)}`,
      });
    });
    expect(latest!.uploads.map((u) => u.status)).toEqual(['done', 'done']);
    expect(latest!.isBusy).toBe(false);
  });

  // 【補足】アップロード中に別のドロップが来ても、2 本目の要求を並行して始めず、キューに追加して順番に処理すること。
  it('merges a second batch while the first is still in flight', async () => {
    const gates: Array<
      Deferred<{
        kind: 'file_upload';
        path: string;
        sizeBytes: number;
        hash: `sha256:${string}`;
      }>
    > = [];
    const client: FileUploadClient = {
      uploadWorkspaceFile: vi.fn(() => {
        const gate =
          deferred<
            Awaited<ReturnType<FileUploadClient['uploadWorkspaceFile']>>
          >();
        gates.push(gate as never);
        return gate.promise;
      }),
    };
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });
    const onUploaded = vi.fn();

    act(() => {
      latest!.uploadFiles([makeFile('one.txt')], '.', onUploaded);
    });
    expect(latest!.uploads.map((u) => u.status)).toEqual(['uploading']);

    // A second drop while the first upload is still in flight must queue,
    // not start a second request or stall.
    // 1 件目のアップロード中に 2 回目のドロップが来たら、キューに並べなければならない。
    // 2 本目の要求を開始したり、処理が止まったりしてはならない。
    act(() => {
      latest!.uploadFiles([makeFile('two.txt')], '.', onUploaded);
    });
    expect(latest!.uploads.map((u) => u.status)).toEqual([
      'uploading',
      'pending',
    ]);
    expect(client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);

    await act(async () => {
      gates[0].resolve({
        kind: 'file_upload',
        path: 'one.txt',
        sizeBytes: 3,
        hash: `sha256:${'a'.repeat(64)}`,
      });
    });
    expect(latest!.uploads.map((u) => u.status)).toEqual(['done', 'uploading']);

    await act(async () => {
      gates[1].resolve({
        kind: 'file_upload',
        path: 'two.txt',
        sizeBytes: 3,
        hash: `sha256:${'b'.repeat(64)}`,
      });
    });
    expect(latest!.uploads.map((u) => u.status)).toEqual(['done', 'done']);
    expect(onUploaded).toHaveBeenCalledTimes(2);
  });

  // 【補足】サイズ上限を超えるファイルは HTTP 要求を送らず、その場で errorCode 'tooLarge' のエラー行にすること。
  // error（サーバーからのメッセージ）は無く、UI 側が errorCode から翻訳文を表示する。
  it('rejects an oversized file locally without an HTTP request', async () => {
    const uploadWorkspaceFile = vi.fn();
    const client: FileUploadClient = { uploadWorkspaceFile };
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });
    const onUploaded = vi.fn();

    act(() => {
      latest!.uploadFiles([makeFile('big.bin', MAX + 1)], '.', onUploaded);
    });
    await act(async () => {});
    expect(uploadWorkspaceFile).not.toHaveBeenCalled();
    expect(onUploaded).not.toHaveBeenCalled();
    expect(latest!.uploads).toHaveLength(1);
    expect(latest!.uploads[0].status).toBe('error');
    expect(latest!.uploads[0].errorCode).toBe('tooLarge');
    expect(latest!.uploads[0].error).toBeUndefined();
  });

  // 【補足】ちょうど上限サイズのファイルは受け付けること（境界値: 「超える」場合だけ拒否）。
  it('accepts a file at exactly the size limit', async () => {
    const uploadWorkspaceFile = vi.fn(async () => ({
      kind: 'file_upload' as const,
      path: 'exact.bin',
      sizeBytes: MAX,
      hash: `sha256:${'a'.repeat(64)}`,
    }));
    const client: FileUploadClient = { uploadWorkspaceFile };
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });

    act(() => {
      latest!.uploadFiles([makeFile('exact.bin', MAX)], '.');
    });
    await act(async () => {});
    expect(uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(latest!.uploads[0]).toMatchObject({ status: 'done' });
  });

  // 【補足】サイズ超過のファイルがあっても、同じバッチの残りのファイルは処理を続けること。
  it('continues the batch after a local oversize rejection', async () => {
    const uploadWorkspaceFile = vi.fn(
      async (
        req,
      ): Awaited<ReturnType<FileUploadClient['uploadWorkspaceFile']>> => ({
        kind: 'file_upload',
        path: req.path,
        sizeBytes: 3,
        hash: `sha256:${'b'.repeat(64)}`,
      }),
    );
    const client: FileUploadClient = { uploadWorkspaceFile };
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });

    act(() => {
      latest!.uploadFiles(
        [makeFile('big.bin', MAX + 1), makeFile('small.txt')],
        '.',
      );
    });
    await act(async () => {});
    expect(uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(uploadWorkspaceFile.mock.calls[0][0].path).toBe('small.txt');
    expect(latest!.uploads.map((u) => u.status)).toEqual(['error', 'done']);
  });

  // 【補足】daemon に接続していない（client が undefined）場合、全件を errorCode 'noDaemon' のエラーにすること。
  it('errors every item with noDaemon when no client is available', async () => {
    render({ client: undefined, maxBytes: MAX, targetKey: 'ws:/a' });

    act(() => {
      latest!.uploadFiles([makeFile('a.txt'), makeFile('b.txt')], '.');
    });
    await act(async () => {});
    // Both items settle as errors: dropping the noDaemon guard would throw
    // on the first item and leave every following item pending forever.
    // 両方ともエラーとして確定する: noDaemon のガードを外すと 1 件目で例外が投げられ、
    // 後続の項目が永遠に pending のまま残ってしまう。
    expect(latest!.uploads.map((u) => u.status)).toEqual(['error', 'error']);
    expect(latest!.uploads.map((u) => u.errorCode)).toEqual([
      'noDaemon',
      'noDaemon',
    ]);
  });

  // 【補足】File オブジェクトをそのまま送信データに渡し（コピーしない）、SDK のタイムアウトを無効（0）にすること。
  // 大きなファイルは時間がかかるため、既定のタイムアウトで途中で切られないようにしている。
  it('passes the file bytes through with no SDK timeout', async () => {
    let captured:
      | Parameters<FileUploadClient['uploadWorkspaceFile']>[0]
      | undefined;
    const client: FileUploadClient = {
      uploadWorkspaceFile: vi.fn(async (req) => {
        captured = req;
        return {
          kind: 'file_upload' as const,
          path: req.path,
          sizeBytes: 3,
          hash: `sha256:${'c'.repeat(64)}`,
        };
      }),
    };
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });
    const file = makeFile('payload.bin');

    act(() => {
      latest!.uploadFiles([file], '.');
    });
    await act(async () => {});
    expect(captured?.data).toBe(file);
    expect(captured?.timeoutMs).toBe(0);
  });

  // 【補足】進捗（loaded/total）が 1 を超えたり total=0 だったりしても、0〜1 の範囲に収めること。
  it('clamps progress between 0 and 1', async () => {
    let onProgress:
      | ((event: { loaded: number; total: number }) => void)
      | undefined;
    const gate =
      deferred<Awaited<ReturnType<FileUploadClient['uploadWorkspaceFile']>>>();
    const client: FileUploadClient = {
      uploadWorkspaceFile: vi.fn((req) => {
        onProgress = req.onProgress;
        return gate.promise;
      }),
    };
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });

    act(() => {
      latest!.uploadFiles([makeFile('big.bin', MAX)], '.');
    });
    expect(latest!.uploads[0].status).toBe('uploading');
    expect(onProgress).toBeDefined();

    act(() => onProgress!({ loaded: 3, total: 2 }));
    expect(latest!.uploads[0].progress).toBe(1);
    act(() => onProgress!({ loaded: 5, total: 0 }));
    expect(latest!.uploads[0].progress).toBe(0);
    act(() => onProgress!({ loaded: 1, total: 4 }));
    expect(latest!.uploads[0].progress).toBe(0.25);

    await act(async () => {
      gate.resolve({
        kind: 'file_upload',
        path: 'big.bin',
        sizeBytes: MAX,
        hash: `sha256:${'d'.repeat(64)}`,
      });
    });
  });

  // 【補足】進捗の更新は 2% 以上変化したときだけ状態に反映し（細かい更新で再レンダーが連発するのを防ぐ）、
  // ただし最終値（100%）は閾値に関係なく必ず反映すること。uploads 配列の参照が変わらない＝再レンダーなし。
  it('coalesces sub-threshold progress events and always commits the end', async () => {
    let onProgress:
      | ((event: { loaded: number; total: number }) => void)
      | undefined;
    const gate =
      deferred<Awaited<ReturnType<FileUploadClient['uploadWorkspaceFile']>>>();
    const client: FileUploadClient = {
      uploadWorkspaceFile: vi.fn((req) => {
        onProgress = req.onProgress;
        return gate.promise;
      }),
    };
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });

    act(() => {
      latest!.uploadFiles([makeFile('big.bin', MAX)], '.');
    });
    await act(async () => {});
    const before = latest!.uploads;

    // Ten 0.1% advances are below the 2% commit threshold: no re-render.
    // 0.1% ずつ 10 回の進捗は 2% の反映閾値を下回るので、再レンダーしない。
    act(() => {
      for (let loaded = 1; loaded <= 10; loaded++) {
        onProgress!({ loaded, total: 1000 });
      }
    });
    expect(latest!.uploads).toBe(before);
    expect(latest!.uploads[0].progress).toBe(0);

    act(() => onProgress!({ loaded: 30, total: 1000 }));
    expect(latest!.uploads).not.toBe(before);
    expect(latest!.uploads[0].progress).toBeCloseTo(0.03);

    // A near-final commit: once the last committed value is >= 0.98, the
    // final event sits under the 2% threshold, so only the `progress < 1`
    // guard keeps it committing.
    // 終盤の反映: 最後に反映した値が 0.98 以上になると、最終イベントとの差は 2% 未満になる。
    // そのため最終値が反映されるのは `progress < 1` の条件（ガード）があるおかげである。
    act(() => onProgress!({ loaded: 990, total: 1000 }));
    expect(latest!.uploads[0].progress).toBeCloseTo(0.99);

    // The final value always commits, regardless of the threshold.
    // 最終値は閾値に関係なく必ず反映される。
    act(() => onProgress!({ loaded: 1000, total: 1000 }));
    expect(latest!.uploads[0].progress).toBe(1);

    await act(async () => {
      gate.resolve({
        kind: 'file_upload',
        path: 'big.bin',
        sizeBytes: MAX,
        hash: `sha256:${'d'.repeat(64)}`,
      });
    });
  });

  // 【補足】完了コールバック onUploaded は 1 回だけ、サーバーが実際に保存したパスで呼ばれること。
  // 同名ファイルがあるとサーバー側で 'report (1).pdf' のように名前が変わるため、要求したパスではなく応答のパスを使う。
  it('invokes onUploaded exactly once with the server-confirmed path', async () => {
    const client: FileUploadClient = {
      uploadWorkspaceFile: vi.fn(async () => ({
        kind: 'file_upload' as const,
        path: 'report (1).pdf',
        sizeBytes: 3,
        hash: `sha256:${'c'.repeat(64)}`,
      })),
    };
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });
    const onUploaded = vi.fn();

    act(() => {
      latest!.uploadFiles([makeFile('report.pdf')], '.', onUploaded);
    });
    await act(async () => {});
    expect(onUploaded).toHaveBeenCalledTimes(1);
    expect(onUploaded).toHaveBeenCalledWith('report (1).pdf');
    expect(latest!.uploads[0].resultPath).toBe('report (1).pdf');
  });

  // 【補足】onUploaded（呼び出し側の後処理、例: 入力欄への挿入）が例外を投げても、アップロード自体は done のまま
  // にし、例外は console.error に記録するだけにすること。console.error はスパイで黙らせて呼び出しを検証する。
  it('keeps a successful upload done when onUploaded throws', async () => {
    const client: FileUploadClient = {
      uploadWorkspaceFile: vi.fn(async () => ({
        kind: 'file_upload' as const,
        path: 'report.pdf',
        sizeBytes: 3,
        hash: `sha256:${'c'.repeat(64)}`,
      })),
    };
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });

    act(() => {
      latest!.uploadFiles([makeFile('report.pdf')], '.', () => {
        throw new Error('insert failed');
      });
    });
    await act(async () => {});

    expect(latest!.uploads[0]).toMatchObject({
      status: 'done',
      resultPath: 'report.pdf',
    });
    expect(consoleError).toHaveBeenCalledWith(
      'Failed to handle uploaded file',
      expect.objectContaining({ message: 'insert failed' }),
    );
    consoleError.mockRestore();
  });

  // 【補足】成功した行は 3 秒後に自動で一覧から消えること（2999ms では残り、3000ms で消える）。
  // vi.useFakeTimers() で時間を進める。try/finally で必ず本物のタイマーに戻す。
  it('dismisses a successful upload after three seconds', async () => {
    vi.useFakeTimers();
    try {
      const client: FileUploadClient = {
        uploadWorkspaceFile: vi.fn(async () => ({
          kind: 'file_upload' as const,
          path: 'report.pdf',
          sizeBytes: 3,
          hash: `sha256:${'c'.repeat(64)}`,
        })),
      };
      render({ client, maxBytes: MAX, targetKey: 'ws:/a' });

      act(() => latest!.uploadFiles([makeFile('report.pdf')], '.'));
      await act(async () => {});
      expect(latest!.uploads[0]?.status).toBe('done');

      await act(async () => vi.advanceTimersByTimeAsync(2999));
      expect(latest!.uploads).toHaveLength(1);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(latest!.uploads).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】失敗した行は自動では消えず、ユーザーが閉じる（removeUpload）まで残ること（エラー理由を読めるように）。
  it('keeps a failed upload visible until dismissed', async () => {
    vi.useFakeTimers();
    try {
      const client: FileUploadClient = {
        uploadWorkspaceFile: vi.fn(async () => {
          throw new Error('boom');
        }),
      };
      render({ client, maxBytes: MAX, targetKey: 'ws:/a' });

      act(() => latest!.uploadFiles([makeFile('bad.txt')], '.'));
      await act(async () => {});
      expect(latest!.uploads[0]?.status).toBe('error');

      // Well past the done-row dismiss window: the explanation stays.
      // 成功行が消える時間を十分過ぎても、エラーの説明は残っている。
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(latest!.uploads).toHaveLength(1);
      expect(latest!.uploads[0]?.status).toBe('error');

      // The strip's dismiss button is the only escape hatch for a settled
      // error row: removal must work even though the id is absent from the
      // active/queue structures.
      // 確定済みのエラー行を消す手段は、一覧（strip）の閉じるボタンだけ。その ID は処理中/キューの
      // データ構造には無いが、それでも削除できなければならない。
      act(() => latest!.removeUpload(latest!.uploads[0]!.id));
      expect(latest!.uploads).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】アップロード先パスは「対象ディレクトリ/ファイル名」で組み立てられること。
  it('builds the target path from the target directory', async () => {
    const seenPaths: string[] = [];
    const client: FileUploadClient = {
      uploadWorkspaceFile: vi.fn(async (req) => {
        seenPaths.push(req.path);
        return {
          kind: 'file_upload' as const,
          path: req.path,
          sizeBytes: 3,
          hash: `sha256:${'d'.repeat(64)}`,
        };
      }),
    };
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });

    act(() => {
      latest!.uploadFiles([makeFile('a.txt')], 'sub/dir');
    });
    await act(async () => {});
    expect(seenPaths).toEqual(['sub/dir/a.txt']);
  });

  // 【補足】待機中（pending）の項目を削除すると、その項目はアップロードされず、一覧にも戻らないこと。
  it('removing a pending item prevents it from starting', async () => {
    const gate =
      deferred<Awaited<ReturnType<FileUploadClient['uploadWorkspaceFile']>>>();
    const uploadWorkspaceFile = vi.fn(() => gate.promise);
    const client: FileUploadClient = { uploadWorkspaceFile };
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });

    act(() => {
      latest!.uploadFiles([makeFile('first.txt'), makeFile('second.txt')], '.');
    });
    const pendingId = latest!.uploads[1].id;
    act(() => {
      latest!.removeUpload(pendingId);
    });
    await act(async () => {
      gate.resolve({
        kind: 'file_upload',
        path: 'first.txt',
        sizeBytes: 3,
        hash: `sha256:${'e'.repeat(64)}`,
      });
    });
    // first.txt uploaded; the removed second.txt never started or reappeared.
    // first.txt はアップロードされ、削除した second.txt は開始も再表示もされなかった。
    expect(uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(latest!.uploads.map((u) => u.targetPath)).toEqual(['first.txt']);
  });

  // 【補足】アップロード中の項目を削除すると AbortSignal で中断し、後から完了が届いても無視すること。
  it('removing an active item aborts it and ignores a late completion', async () => {
    const gate =
      deferred<Awaited<ReturnType<FileUploadClient['uploadWorkspaceFile']>>>();
    let signal: AbortSignal | undefined;
    const client: FileUploadClient = {
      uploadWorkspaceFile: vi.fn((req) => {
        signal = req.signal;
        return gate.promise;
      }),
    };
    const onUploaded = vi.fn();
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });

    act(() => {
      latest!.uploadFiles([makeFile('active.txt')], '.', onUploaded);
    });
    const activeId = latest!.uploads[0].id;
    act(() => latest!.removeUpload(activeId));
    expect(signal?.aborted).toBe(true);
    expect(latest!.uploads).toHaveLength(0);

    await act(async () => {
      gate.resolve({
        kind: 'file_upload',
        path: 'active.txt',
        sizeBytes: 3,
        hash: `sha256:${'1'.repeat(64)}`,
      });
    });
    expect(onUploaded).not.toHaveBeenCalled();
    expect(latest!.uploads).toHaveLength(0);
  });

  // 【補足】1 件が失敗しても、次の項目のアップロードは続行されること。
  it('a failed upload does not block the next item', async () => {
    let call = 0;
    const client: FileUploadClient = {
      uploadWorkspaceFile: vi.fn(async (req) => {
        call += 1;
        if (call === 1) throw new Error('boom');
        return {
          kind: 'file_upload' as const,
          path: req.path,
          sizeBytes: 3,
          hash: `sha256:${'f'.repeat(64)}`,
        };
      }),
    };
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });
    const onUploaded = vi.fn();

    act(() => {
      latest!.uploadFiles(
        [makeFile('bad.txt'), makeFile('good.txt')],
        '.',
        onUploaded,
      );
    });
    await act(async () => {});
    expect(latest!.uploads[0]).toMatchObject({
      status: 'error',
      error: 'boom',
    });
    expect(latest!.uploads[1]).toMatchObject({ status: 'done' });
    expect(onUploaded).toHaveBeenCalledTimes(1);
    expect(onUploaded).toHaveBeenCalledWith('good.txt');
  });

  // 【補足】削除で中断した要求が AbortError で reject されても、エラー行として復活させないこと。
  it('keeps a removed upload removed when its abort rejects', async () => {
    const gate =
      deferred<Awaited<ReturnType<FileUploadClient['uploadWorkspaceFile']>>>();
    const client: FileUploadClient = {
      uploadWorkspaceFile: vi.fn(() => gate.promise),
    };
    const onUploaded = vi.fn();
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });

    act(() => {
      latest!.uploadFiles([makeFile('a.txt')], '.', onUploaded);
    });
    act(() => {
      latest!.removeUpload(latest!.uploads[0].id);
    });
    await act(async () => {
      gate.reject(new DOMException('This operation was aborted', 'AbortError'));
    });
    expect(latest!.uploads).toHaveLength(0);
    expect(onUploaded).not.toHaveBeenCalled();
  });

  // 【補足】ワークスペース切替で中断された古い世代の要求の reject は、新しいワークスペースの一覧に影響しないこと。
  it('ignores a rejection from the aborted generation on workspace switch', async () => {
    const gate =
      deferred<Awaited<ReturnType<FileUploadClient['uploadWorkspaceFile']>>>();
    const client: FileUploadClient = {
      uploadWorkspaceFile: vi.fn(() => gate.promise),
    };
    const onUploaded = vi.fn();
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });

    act(() => {
      latest!.uploadFiles([makeFile('a.txt')], '.', onUploaded);
    });
    render({ client, maxBytes: MAX, targetKey: 'ws:/b' });
    await act(async () => {
      gate.reject(new DOMException('This operation was aborted', 'AbortError'));
    });
    expect(latest!.uploads).toHaveLength(0);
    expect(onUploaded).not.toHaveBeenCalled();
  });

  // 【補足】コンポーネントのアンマウント時に、通信中のアップロードを中断しキューを空にすること。
  it('aborts in-flight uploads and clears the queue on unmount', async () => {
    const gate =
      deferred<Awaited<ReturnType<FileUploadClient['uploadWorkspaceFile']>>>();
    let signal: AbortSignal | undefined;
    const client: FileUploadClient = {
      uploadWorkspaceFile: vi.fn((req) => {
        signal = req.signal;
        return gate.promise;
      }),
    };
    const onUploaded = vi.fn();
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });

    act(() => {
      latest!.uploadFiles([makeFile('a.txt')], '.', onUploaded);
    });
    expect(latest!.uploads).toHaveLength(1);

    act(() => {
      root!.unmount();
      root = null;
    });
    expect(signal?.aborted).toBe(true);

    await act(async () => {
      gate.resolve({
        kind: 'file_upload',
        path: 'a.txt',
        sizeBytes: 3,
        hash: `sha256:${'9'.repeat(64)}`,
      });
    });
    expect(onUploaded).not.toHaveBeenCalled();
  });

  // 【補足】送信先ワークスペース（targetKey）が変わったらキューを破棄し、古い要求の遅れた完了を表示しないこと。
  // 別ワークスペース向けのファイルが新しいワークスペースの画面に「完了」と出る混乱を防ぐ。
  it('changing the target workspace clears the queue and ignores late completions', async () => {
    const gate =
      deferred<Awaited<ReturnType<FileUploadClient['uploadWorkspaceFile']>>>();
    const onUploaded = vi.fn();
    let signal: AbortSignal | undefined;
    const client: FileUploadClient = {
      uploadWorkspaceFile: vi.fn((req) => {
        signal = req.signal;
        return gate.promise;
      }),
    };
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });

    act(() => {
      latest!.uploadFiles([makeFile('a.txt')], '.', onUploaded);
    });
    expect(latest!.uploads).toHaveLength(1);

    // Switch workspace: aborts the in-flight upload and clears the queue.
    // ワークスペースを切り替える: 通信中のアップロードを中断し、キューを空にする。
    render({ client, maxBytes: MAX, targetKey: 'ws:/b' });
    expect(latest!.uploads).toHaveLength(0);
    expect(signal?.aborted).toBe(true);

    // A late resolution from the previous generation must not surface.
    // 前の世代からの遅れた完了は表に出てはならない。
    await act(async () => {
      gate.resolve({
        kind: 'file_upload',
        path: 'a.txt',
        sizeBytes: 3,
        hash: `sha256:${'0'.repeat(64)}`,
      });
    });
    expect(latest!.uploads).toHaveLength(0);
    expect(onUploaded).not.toHaveBeenCalled();
  });

  it('invalidates the generation before the new client can serve the old queue', async () => {
    // `clientRef` is reassigned during render, so the generation bump must
    // land during render too: an in-flight completion settling between
    // commit and the passive reset effect would otherwise pass the OLD
    // generation while `clientRef` already points at the new target. The
    // switch renders WITHOUT act so that window stays open — act flushes
    // passive effects synchronously and would hide the race.
    //
    // 日本語
    // `clientRef` はレンダー中に再代入されるので、世代番号（generation）の更新もレンダー中に行わなければならない。
    // そうしないと、コミット（commit）から受動的なリセット effect（passive effect）までの間に完了した
    // 通信中の要求が「古い」世代番号のまま通過し、そのとき `clientRef` はすでに新しい送信先を指している、
    // という事態が起こる。切替のレンダーは act を使わずに行い、この隙間を開いたままにする。
    // act は passive effect を同期的に実行してしまうので、競合（race）が隠れてしまうからである。
    // 【補足】手順: (1) A でアップロード開始 (2) act 無しで B へ切替描画 (3) コミット直後・effect 前の
    // 隙間で 1 件目を完了させる (4) onUploaded が呼ばれず、2 件目が B の client で送られないことを確認。
    const gates: Array<
      Deferred<Awaited<ReturnType<FileUploadClient['uploadWorkspaceFile']>>>
    > = [];
    const makeClient = (): FileUploadClient => ({
      uploadWorkspaceFile: vi.fn(() => {
        const gate =
          deferred<
            Awaited<ReturnType<FileUploadClient['uploadWorkspaceFile']>>
          >();
        gates.push(gate);
        return gate.promise;
      }),
    });
    const clientA = makeClient();
    const clientB = makeClient();
    const onUploaded = vi.fn();

    render({ client: clientA, maxBytes: MAX, targetKey: 'ws:/a' });
    act(() => {
      latest!.uploadFiles(
        [makeFile('one.txt'), makeFile('two.txt')],
        '.',
        onUploaded,
      );
    });
    expect(clientA.uploadWorkspaceFile).toHaveBeenCalledTimes(1);

    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    try {
      const rendersBefore = probeRenderCount;
      root!.render(
        buildProbeTree({ client: clientB, maxBytes: MAX, targetKey: 'ws:/b' }),
      );
      // Poll on chained macrotasks until the switch render commits (the
      // fixed hook bumps the generation during that render). Each poll
      // message posts after the previous task, so the chain lands between
      // the commit and the passive reset effect's flush task.
      // 切替のレンダーがコミットされるまで、連鎖したマクロタスク（macrotask）でポーリングする
      // （修正済みのフックはそのレンダー中に世代番号を上げる）。各ポーリングのメッセージは前のタスクの後に
      // 投函されるので、この連鎖はコミットと「リセット effect を実行するタスク」の間に入り込む。
      // 【補足】MessageChannel の postMessage はマクロタスクとして実行されるため、1 タスクずつ進めるのに使っている。
      const nextMacrotask = () =>
        new Promise<void>((resolve) => {
          const channel = new MessageChannel();
          channel.port1.onmessage = () => resolve();
          channel.port2.postMessage(undefined);
        });
      for (
        let tasks = 0;
        probeRenderCount <= rendersBefore && tasks < 1000;
        tasks += 1
      ) {
        await nextMacrotask();
      }
      // The reset effect commits one more render when it flushes. If it
      // already ran, the window is closed and this test would pass
      // vacuously — fail loudly instead.
      // リセット effect が実行されると、さらに 1 回レンダーがコミットされる。もしそれがすでに実行済みなら
      // 隙間は閉じており、このテストは何も検証せずに通ってしまう（空虚な成功）。その場合は明示的に失敗させる。
      expect(probeRenderCount).toBe(rendersBefore + 1);
      // Land the in-flight completion inside the commit/effect window.
      // 通信中の要求の完了を、コミットと effect の間の隙間で起こす。
      gates[0].resolve({
        kind: 'file_upload',
        path: 'one.txt',
        sizeBytes: 3,
        hash: `sha256:${'a'.repeat(64)}`,
      });
      for (let i = 0; i < 8; i++) await Promise.resolve();
    } finally {
      consoleError.mockRestore();
    }
    await act(async () => {});

    expect(onUploaded).not.toHaveBeenCalled();
    // The still-queued second file must not upload through B's client.
    // まだキューにある 2 件目のファイルを、B の client でアップロードしてはならない。
    expect(clientB.uploadWorkspaceFile).not.toHaveBeenCalled();
  });

  // 【補足】アンマウント後に、通信中の要求が完了してもキューの残りを送信しないこと。
  it('never uploads a queued item after unmount', async () => {
    const gates: Array<
      Deferred<{
        kind: 'file_upload';
        path: string;
        sizeBytes: number;
        hash: `sha256:${string}`;
      }>
    > = [];
    const client: FileUploadClient = {
      uploadWorkspaceFile: vi.fn(() => {
        const gate =
          deferred<
            Awaited<ReturnType<FileUploadClient['uploadWorkspaceFile']>>
          >();
        gates.push(gate as never);
        return gate.promise;
      }),
    };
    const onUploaded = vi.fn();
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });

    act(() => {
      latest!.uploadFiles(
        [makeFile('a.txt'), makeFile('b.txt')],
        '.',
        onUploaded,
      );
    });
    // The first file is in flight; the second is still queued.
    // 1 件目は通信中で、2 件目はまだキューにある。
    expect(client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);

    act(() => {
      root!.unmount();
      root = null;
    });

    // Releasing the in-flight upload must not re-drain the queue into a
    // post-unmount HTTP request: the queued controller was aborted.
    // 通信中のアップロードが完了しても、キューを再び処理してアンマウント後の HTTP 要求を出してはならない。
    // キュー内の項目の AbortController はすでに中断されている。
    await act(async () => {
      gates[0].resolve({
        kind: 'file_upload',
        path: 'a.txt',
        sizeBytes: 3,
        hash: `sha256:${'a'.repeat(64)}`,
      });
    });
    expect(client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(onUploaded).not.toHaveBeenCalled();
  });

  // 【補足】古い世代の処理ループが終わる前に追加された新しいファイルも、古いループ終了後に取りこぼさず処理されること。
  it('drains a file queued while a stale-generation loop winds down', async () => {
    const gates: Array<Deferred<void>> = [];
    const client: FileUploadClient = {
      uploadWorkspaceFile: vi.fn((req) => {
        const gate = deferred<void>();
        gates.push(gate);
        return gate.promise.then(() => ({
          kind: 'file_upload' as const,
          path: req.path,
          sizeBytes: 3,
          hash: `sha256:${'f'.repeat(64)}`,
        }));
      }),
    };
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });

    act(() => {
      latest!.uploadFiles([makeFile('a.txt')], '.');
    });
    expect(client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);

    // Switch targets while a.txt is in flight, then drop a fresh file
    // BEFORE the aborted request settles: the stale loop still holds
    // processingRef, so uploadFiles' own processQueue call is swallowed.
    // a.txt の通信中に送信先を切り替え、中断された要求が確定する「前に」新しいファイルをドロップする。
    // 古いループがまだ processingRef（処理中フラグ）を握っているので、uploadFiles 自身が呼ぶ
    // processQueue は何もせずに終わってしまう。
    render({ client, maxBytes: MAX, targetKey: 'ws:/b' });
    act(() => {
      latest!.uploadFiles([makeFile('fresh.txt')], '.');
    });
    expect(client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(latest!.uploads.map((u) => u.status)).toEqual(['pending']);

    // Settling the stale generation must re-drain the fresh item.
    // 古い世代が確定したら、新しい項目を改めて処理（再ドレイン）しなければならない。
    await act(async () => {
      gates[0].reject(
        new DOMException('This operation was aborted', 'AbortError'),
      );
    });
    expect(client.uploadWorkspaceFile).toHaveBeenCalledTimes(2);

    await act(async () => {
      gates[1].resolve();
    });
    expect(latest!.uploads[0]).toMatchObject({
      status: 'done',
      resultPath: 'fresh.txt',
    });
  });

  // 【補足】pending または uploading の項目がある間だけ isBusy=true になること（送信ボタンの無効化などに使う）。
  it('reports isBusy while an item is pending or in flight', async () => {
    const gate =
      deferred<Awaited<ReturnType<FileUploadClient['uploadWorkspaceFile']>>>();
    const client: FileUploadClient = {
      uploadWorkspaceFile: vi.fn(() => gate.promise),
    };
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });
    expect(latest!.isBusy).toBe(false);

    act(() => {
      latest!.uploadFiles([makeFile('a.txt')], '.');
    });
    expect(latest!.isBusy).toBe(true);

    await act(async () => {
      gate.resolve({
        kind: 'file_upload',
        path: 'a.txt',
        sizeBytes: 3,
        hash: `sha256:${'a'.repeat(64)}`,
      });
    });
    expect(latest!.uploads[0]).toMatchObject({ status: 'done' });
    expect(latest!.isBusy).toBe(false);
  });

  // 【補足】全件がローカル検証で失敗した場合は isBusy=false であること。
  it('is not busy when every item failed locally', () => {
    const client: FileUploadClient = { uploadWorkspaceFile: vi.fn() };
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });
    act(() => {
      latest!.uploadFiles([makeFile('big.bin', MAX + 1)], '.');
    });
    expect(latest!.uploads[0]).toMatchObject({
      status: 'error',
      errorCode: 'tooLarge',
    });
    expect(latest!.isBusy).toBe(false);
  });

  // 【補足】1 回のドロップ/選択は 100 件までに制限し、超過分は 1 行の通知（errorCode 'tooManyFiles'、
  // skippedCount=超過件数）にまとめること。103 行並べて UI を埋め尽くさないようにするため。
  it('caps a drop/picker batch and surfaces overflow as one notice row', () => {
    const client: FileUploadClient = {
      // Never settles so no completion mutates state outside act.
      // 決して完了しない Promise にして、act の外で完了処理が状態を変えないようにする。
      uploadWorkspaceFile: vi.fn(() => new Promise(() => {})),
    };
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });
    const files = Array.from({ length: 103 }, (_, i) => makeFile(`f${i}.txt`));

    act(() => {
      latest!.uploadFiles(files, '.');
    });

    // 100 accepted rows plus exactly one overflow notice, not 103 rows.
    // 受け付けた 100 行と、超過を知らせる 1 行だけ。103 行にはならない。
    expect(latest!.uploads).toHaveLength(101);
    expect(latest!.uploads[100]).toMatchObject({
      status: 'error',
      errorCode: 'tooManyFiles',
      skippedCount: 3,
    });
    expect(latest!.uploads[100]!.file.name).toBe('f100.txt');
    expect(latest!.uploads[99]!.file.name).toBe('f99.txt');
  });

  // 【補足】ワークスペース切替後、通信中の要求が完了しても、キューに残っていた項目を新しい送信先で送らないこと。
  it('never uploads a queued item after the target workspace switches', async () => {
    const gates: Array<
      Deferred<{
        kind: 'file_upload';
        path: string;
        sizeBytes: number;
        hash: `sha256:${string}`;
      }>
    > = [];
    const client: FileUploadClient = {
      uploadWorkspaceFile: vi.fn(() => {
        const gate =
          deferred<
            Awaited<ReturnType<FileUploadClient['uploadWorkspaceFile']>>
          >();
        gates.push(gate as never);
        return gate.promise;
      }),
    };
    const onUploaded = vi.fn();
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });

    act(() => {
      latest!.uploadFiles(
        [makeFile('a.txt'), makeFile('b.txt')],
        '.',
        onUploaded,
      );
    });
    expect(client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);

    render({ client, maxBytes: MAX, targetKey: 'ws:/b' });

    // The queued item's controller was aborted by the switch, so releasing
    // the in-flight gate must not start it under the new target.
    // キュー内の項目の AbortController は切替で中断済みなので、通信中の要求を完了させても、
    // その項目が新しい送信先で開始されてはならない。
    await act(async () => {
      gates[0].resolve({
        kind: 'file_upload',
        path: 'a.txt',
        sizeBytes: 3,
        hash: `sha256:${'b'.repeat(64)}`,
      });
    });
    expect(client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(latest!.uploads).toHaveLength(0);
    expect(onUploaded).not.toHaveBeenCalled();
  });
  // 【補足】通信失敗（ネットワークエラー）が起きたら可用性コントローラーへ reportFailure で報告し、
  // キューの残りは送らずに noDaemon エラーにすること。daemon が回復しても、残りを勝手に再送しないこと
  // （ユーザーが意図しないタイミングでファイルが送られるのを防ぐ）。
  it('blocks the remaining upload queue after transport failure and does not replay it on recovery', async () => {
    availabilityMock.enabled = true;
    const error = new Error('uploadWorkspaceFile: network request failed');
    const client = { uploadWorkspaceFile: vi.fn().mockRejectedValue(error) };
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });
    await act(async () => {
      latest!.uploadFiles([makeFile('a.txt'), makeFile('b.txt')], '.');
    });
    expect(client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(availabilityMock.controller.reportFailure).toHaveBeenCalledWith(
      error,
      expect.any(AbortSignal),
      0,
    );
    expect(latest!.uploads.map((item) => item.status)).toEqual([
      'error',
      'error',
    ]);
    expect(latest!.uploads[1]).toMatchObject({
      errorCode: 'noDaemon',
      error: undefined,
    });
    availabilityMock.available = true;
    render({ client, maxBytes: MAX, targetKey: 'ws:/a' });
    expect(client.uploadWorkspaceFile).toHaveBeenCalledTimes(1);
  });

  // 【補足】汎用の ServiceAvailabilityContext（daemon 専用でない可用性コントローラー）が投げる
  // ServiceUnavailableError も noDaemon エラーとして扱い、HTTP 要求を送らないこと。
  it('maps a bare ServiceUnavailableError from ServiceAvailabilityContext to noDaemon', async () => {
    const neutralController: ServiceAvailabilityController = {
      getSnapshot: () => 'unavailable',
      subscribe: () => () => {},
      getGeneration: () => 0,
      assertAvailable: vi.fn(() => {
        throw new ServiceUnavailableError();
      }),
      reportFailure: vi.fn(),
    };
    const client = { uploadWorkspaceFile: vi.fn() };
    act(() =>
      root!.render(
        <ServiceAvailabilityContext.Provider value={neutralController}>
          <Probe client={client} maxBytes={MAX} targetKey="ws:/neutral" />
        </ServiceAvailabilityContext.Provider>,
      ),
    );
    await act(async () => {
      latest!.uploadFiles([makeFile('neutral.txt')], '.');
    });
    expect(client.uploadWorkspaceFile).not.toHaveBeenCalled();
    expect(latest!.uploads).toHaveLength(1);
    expect(latest!.uploads[0]).toMatchObject({
      status: 'error',
      errorCode: 'noDaemon',
      error: undefined,
    });
  });
});
