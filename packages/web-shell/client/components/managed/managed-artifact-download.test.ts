// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserArtifactSave } from './managed-artifact-download';
import { artifact } from './managed-tool-result.test-fixtures';

// 【補足】このファイルの役割: ツール結果の成果物（ログ等のストリーム）を File System Access API
// （window.showSaveFilePicker）でローカル保存する browserArtifactSave()（managed-artifact-download.ts、
// java-managed-agent-provider.ts の既定保存実装）を jsdom 上で検証する。
// jsdom には showSaveFilePicker が無いため、各テストで Object.defineProperty により偽物を生やし、
// afterEach で Reflect.deleteProperty により取り除いている。
// `browserArtifactSave()!` の `!` は非 null アサーション（API がある前提で undefined を型から除外）。

afterEach(() => {
  Reflect.deleteProperty(window, 'showSaveFilePicker');
});

describe('browser artifact saving', () => {
  // 【補足】ブラウザはユーザー操作（クリック）の直後にしか保存ダイアログを開かせないため、
  // 認証付きでバイト列を取得する openStream より先に、同じ処理の流れでピッカーを開くことを検証する。
  // choose（ピッカーの Promise の resolve）を手動で呼ぶまで openStream が呼ばれていないことを確認し、
  // その後ストリームの内容が書き込まれ close されることを確認する。
  it('opens the picker in the click turn before requesting any authenticated bytes', async () => {
    const write = vi.fn();
    const close = vi.fn();
    const openStream = vi.fn(
      async () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2]));
            controller.close();
          },
        }),
    );
    let choose: (file: {
      createWritable: () => Promise<WritableStream<Uint8Array>>;
    }) => void = () => undefined;
    const picker = vi.fn(
      () =>
        new Promise<{
          createWritable: () => Promise<WritableStream<Uint8Array>>;
        }>((resolve) => {
          choose = resolve;
        }),
    );
    Object.defineProperty(window, 'showSaveFilePicker', {
      configurable: true,
      value: picker,
    });
    const saving = browserArtifactSave()!(artifact, { openStream });
    expect(picker).toHaveBeenCalledOnce();
    expect(openStream).not.toHaveBeenCalled();
    choose({
      createWritable: async () => new WritableStream({ write, close }),
    });
    await saving;
    expect(openStream).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledWith(
      new Uint8Array([1, 2]),
      expect.anything(),
    );
    expect(close).toHaveBeenCalledOnce();
  });

  // 【補足】保存先選択後に認証付きストリームの取得が失敗した場合、書き込み側を abort して
  // 中途半端なファイルを残さず、元のエラーをそのまま呼び出し元へ伝えることを検証する。
  it('aborts the selected file when opening the authenticated stream fails', async () => {
    const abort = vi.fn();
    Object.defineProperty(window, 'showSaveFilePicker', {
      configurable: true,
      value: async () => ({
        createWritable: async () => new WritableStream({ abort }),
      }),
    });
    const failure = new Error('authorization revoked');
    await expect(
      browserArtifactSave()!(artifact, {
        openStream: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(abort).toHaveBeenCalledWith(failure);
  });
  // 【補足】最初のチャンクを書き込んだ時点で中断シグナル（AbortSignal）が発火した場合、
  // AbortError で失敗し、書き込み先（abort）と読み取り元（cancel）の両方が後始末され、
  // close（＝正常完了扱い）は呼ばれないことを検証する。write モックの中で controller.abort() している。
  it('aborts the file and source when cancellation arrives after the first chunk', async () => {
    const controller = new AbortController();
    const abort = vi.fn();
    const cancel = vi.fn();
    const close = vi.fn();
    const write = vi.fn(() => controller.abort());
    Object.defineProperty(window, 'showSaveFilePicker', {
      configurable: true,
      value: async () => ({
        createWritable: async () => new WritableStream({ write, close, abort }),
      }),
    });
    await expect(
      browserArtifactSave()!(artifact, {
        signal: controller.signal,
        openStream: async () =>
          new ReadableStream({
            start(source) {
              source.enqueue(new Uint8Array([1]));
            },
            cancel,
          }),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(write).toHaveBeenCalledOnce();
    expect(abort).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });

  // 【補足】ピッカーが返る前に既に中断済みなら、createWritable（ファイル作成）も
  // openStream（通信）も行わずに AbortError で終わることを検証する。
  it('creates no file when already cancelled before the picker returns', async () => {
    const controller = new AbortController();
    controller.abort();
    const createWritable = vi.fn(async () => new WritableStream());
    const openStream = vi.fn(async () => new ReadableStream());
    Object.defineProperty(window, 'showSaveFilePicker', {
      configurable: true,
      value: async () => ({ createWritable }),
    });
    await expect(
      browserArtifactSave()!(artifact, {
        signal: controller.signal,
        openStream,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(createWritable).not.toHaveBeenCalled();
    expect(openStream).not.toHaveBeenCalled();
  });
});
