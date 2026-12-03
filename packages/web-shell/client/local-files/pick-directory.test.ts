// 【補足】このファイルの役割: pick-directory.ts のテスト。
// - pickDirectoryHandle(): ブラウザのフォルダ選択ダイアログ（showDirectoryPicker）を開き、
//   結果を picked / cancelled / failed / unavailable のいずれかの判別可能ユニオン（kind で区別）で返す。
// - ensureReadwritePermission(): 保存済みハンドルの読み書き権限を確認し、必要なら要求する。
// ブラウザは「ユーザー操作（クリック等のジェスチャー）中」しか権限ダイアログを出せないため、
// 要求してよいかを呼び出し側が allowRequest で明示する設計になっている。
// 呼び出し元は useLocalFilesBridge.ts など（フォルダ連携の React フック）。
import { describe, expect, it, vi } from 'vitest';
import type { LocalFilesWindowLike } from './capabilities.js';
import {
  ensureReadwritePermission,
  pickDirectoryHandle,
} from './pick-directory.js';

// 【補足】FileSystemDirectoryHandle の偽物。queryPermission/requestPermission の戻り値を
// 引数で指定でき、Error を渡すとその例外を投げる。vi.fn() で包んで呼ばれたかを検証できるようにしている。
function handleWith(permissions: {
  query?: PermissionState | Error;
  request?: PermissionState | Error;
}): FileSystemDirectoryHandle {
  return {
    kind: 'directory',
    name: 'ai_coding',
    queryPermission: vi.fn(async () => {
      if (permissions.query instanceof Error) throw permissions.query;
      return permissions.query ?? 'prompt';
    }),
    requestPermission: vi.fn(async () => {
      if (permissions.request instanceof Error) throw permissions.request;
      return permissions.request ?? 'granted';
    }),
  } as unknown as FileSystemDirectoryHandle;
}

// 【補足】ピッカー関数だけを差し替えたトップレベル・安全コンテキストの window もどき。
function windowWith(pick: unknown): LocalFilesWindowLike {
  const self = {};
  return {
    isSecureContext: true,
    showDirectoryPicker: pick,
    self,
    top: self,
  };
}

describe('pickDirectoryHandle', () => {
  it('returns the granted handle and asks for readwrite', async () => {
    const handle = handleWith({ query: 'granted' });
    const pick = vi.fn(async () => handle);

    const result = await pickDirectoryHandle(windowWith(pick));

    expect(result).toEqual({ kind: 'picked', handle });
    expect(pick).toHaveBeenCalledWith({
      id: 'qwen-local-files',
      mode: 'readwrite',
    });
  });

  // 【補足】ユーザーがダイアログを閉じると AbortError になる。これはエラー表示すべきでないので cancelled。
  it('reports a dismissed picker as cancelled, not as a failure', async () => {
    const pick = vi.fn(async () => {
      throw new DOMException('The user aborted a request.', 'AbortError');
    });
    expect(await pickDirectoryHandle(windowWith(pick))).toEqual({
      kind: 'cancelled',
    });
  });

  it('keeps the real reason when the picker itself fails', async () => {
    const pick = vi.fn(async () => {
      throw new DOMException('Blocked by policy', 'SecurityError');
    });
    // Not "unsupported browser": that would send the user to the wrong fix.
    // 「非対応ブラウザ」とは報告しない。そうするとユーザーを誤った対処へ誘導してしまう。
    expect(await pickDirectoryHandle(windowWith(pick))).toEqual({
      kind: 'failed',
      message: 'Blocked by policy',
    });
  });

  // 【補足】事前に capabilities.ts の判定で blocker があればピッカーを呼ばずに unavailable を返すこと。
  it('never opens the picker when the context cannot support it', async () => {
    const pick = vi.fn(async () => handleWith({ query: 'granted' }));
    const insecure = windowWith(pick);
    insecure.isSecureContext = false;

    expect(await pickDirectoryHandle(insecure)).toEqual({
      kind: 'unavailable',
      blocker: 'insecure-context',
    });
    expect(pick).not.toHaveBeenCalled();
  });
});

describe('ensureReadwritePermission', () => {
  // 【補足】すでに granted なら requestPermission を呼ばない（ユーザー操作の「権利」を無駄に消費しない）。
  // requested は「ジェスチャーを消費したか」を呼び出し側に伝えるフラグ。
  it('reports an already-granted handle without consuming a gesture', async () => {
    const handle = handleWith({ query: 'granted' });
    expect(await ensureReadwritePermission(handle)).toEqual({
      state: 'granted',
      requested: false,
    });
    expect(handle.requestPermission).not.toHaveBeenCalled();
  });

  // 【補足】allowRequest を渡さない（=ユーザー操作中でない）場合は、prompt 状態でも要求しない。
  it('does not prompt unless the caller is inside a real gesture', async () => {
    const handle = handleWith({ query: 'prompt' });
    expect(await ensureReadwritePermission(handle)).toEqual({
      state: 'prompt',
      requested: false,
    });
    expect(handle.requestPermission).not.toHaveBeenCalled();
  });

  it('asks when allowed and reports that a gesture was consumed', async () => {
    const handle = handleWith({ query: 'prompt', request: 'granted' });
    expect(
      await ensureReadwritePermission(handle, { allowRequest: true }),
    ).toEqual({ state: 'granted', requested: true });
    expect(handle.requestPermission).toHaveBeenCalledWith({
      mode: 'readwrite',
    });
  });

  it('passes a denial through', async () => {
    const handle = handleWith({ query: 'denied' });
    expect(
      await ensureReadwritePermission(handle, { allowRequest: true }),
    ).toEqual({ state: 'denied', requested: false });
  });

  // 【補足】フォルダが削除された等で queryPermission が例外を投げたら denied 扱い → UI はフォルダの再選択を促す。
  it('treats an unqueryable handle as denied so the user is asked to pick again', async () => {
    const handle = handleWith({
      query: new DOMException('Gone', 'NotFoundError'),
    });
    expect(await ensureReadwritePermission(handle)).toEqual({
      state: 'denied',
      requested: false,
    });
  });

  // 【補足】requestPermission 自体が失敗しても denied。ただし要求は試みたので requested: true。
  it('treats a throwing requestPermission as denied', async () => {
    const handle = handleWith({
      query: 'prompt',
      request: new DOMException('No gesture', 'SecurityError'),
    });
    expect(
      await ensureReadwritePermission(handle, { allowRequest: true }),
    ).toEqual({ state: 'denied', requested: true });
  });
});
