/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isDesktopShell,
  isExternalOpenUrl,
  openExternalUrl,
} from './externalOpen';

// 【補足】このファイルの役割: utils/externalOpen.ts（外部 URL をブラウザ等で開く処理）の単体テスト。
// Web Shell はブラウザ上だけでなく、Tauri（Rust 製のデスクトップアプリ枠組み）で包んだ
// デスクトップアプリとしても動く。デスクトップ版では window.__TAURI__ が注入され、
// opener プラグイン経由で OS の既定ブラウザを開く。ブラウザ版では通常の <a> リンクに任せる。
// 呼び出し元: components/messages/AuthMessage.tsx（認証 URL を開く）、hooks/useSubscriptionLogout.ts。
// テストでは window.__TAURI__ を手で差し込み/削除してデスクトップ環境を模擬（モック）している。

// 【補足】テスト内で window.__TAURI__ を型安全に読み書きするための最小限の型。
type TauriWindow = { __TAURI__?: { core?: { invoke?: unknown } } };

describe('externalOpen', () => {
  afterEach(() => {
    delete (window as TauriWindow).__TAURI__;
    vi.restoreAllMocks();
  });

  it('detects the desktop shell through the global Tauri bridge', () => {
    expect(isDesktopShell()).toBe(false);
    (window as TauriWindow).__TAURI__ = { core: { invoke: vi.fn() } };
    expect(isDesktopShell()).toBe(true);
  });

  it('routes opens through the Tauri opener plugin in desktop', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    (window as TauriWindow).__TAURI__ = { core: { invoke } };
    await openExternalUrl('https://github.com/QwenLM/qwen-code/issues/9060');
    expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', {
      url: 'https://github.com/QwenLM/qwen-code/issues/9060',
    });
  });

  // 【補足】Tauri 側の許可リスト（allowlist）は小文字のスキームで照合されるため、
  // `HTTPS://` のような大文字スキームを小文字に正規化して渡すことを確認する。
  it('normalizes schemes for the Tauri allowlist', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    (window as TauriWindow).__TAURI__ = { core: { invoke } };
    await openExternalUrl('HTTPS://github.com/QwenLM/qwen-code/issues/9060');
    expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', {
      url: 'https://github.com/QwenLM/qwen-code/issues/9060',
    });
  });

  it('recognizes only opener-supported external URLs', () => {
    expect(isExternalOpenUrl('https://example.com')).toBe(true);
    expect(isExternalOpenUrl('MAILTO:test@example.com')).toBe(true);
    expect(isExternalOpenUrl('#section')).toBe(false);
    expect(isExternalOpenUrl('/relative')).toBe(false);
  });

  // 【補足】Tauri コマンドの失敗は握りつぶさず reject（例外）として呼び出し元へ伝える。
  // 呼び出し元はそれを受けてトースト通知でユーザーにエラーを表示する。
  it('propagates desktop command failures so callers can toast', async () => {
    const invoke = vi.fn().mockRejectedValue(new Error('command not allowed'));
    (window as TauriWindow).__TAURI__ = { core: { invoke } };
    await expect(openExternalUrl('https://example.com')).rejects.toThrow(
      'command not allowed',
    );
  });

  // 【補足】ブラウザ版（__TAURI__ なし）では openExternalUrl は使えず reject する。
  // ブラウザでは <a target="_blank"> の標準動作で開くのが前提のため。
  it('leaves plain-browser opening to native anchors', async () => {
    await expect(openExternalUrl('https://example.com')).rejects.toThrow(
      'desktop URL opener is unavailable',
    );
  });
});
