// 【補足】このファイルの役割: capabilities.ts の detectLocalFilesCapability() のテスト。
// ブラウザ上で「ローカルフォルダ連携（local-files bridge）」を提供できるかを判定する関数で、
// 判定材料は (1) Chromium の showDirectoryPicker があるか (2) 安全なコンテキスト（HTTPS/localhost）か
// (3) トップレベル文書か同一オリジン iframe か、の 3 点。結果の blocker は
// components/LocalFilesControl.tsx などの UI が「なぜ使えないか」の案内を出すのに使う。
// 本物の window を使わず、必要なプロパティだけ持つ LocalFilesWindowLike を渡して DOM なしで検証する。
import { describe, expect, it } from 'vitest';
import {
  detectLocalFilesCapability,
  type LocalFilesWindowLike,
} from './capabilities.js';

// 【補足】showDirectoryPicker の代役。判定では「関数かどうか」しか見ないので中身は最小限。
const picker = (): Promise<FileSystemDirectoryHandle> =>
  Promise.resolve({
    kind: 'directory',
    name: 'x',
  } as FileSystemDirectoryHandle);

// 【補足】トップレベル文書を模した window。self と top を同じオブジェクトにすると
// 「自分が最上位のウィンドウ」と判定される。overrides で一部だけ差し替えられる。
// `satisfies` は「型に適合するか検査するが、推論された型はそのまま残す」TypeScript の構文（Java にはない）。
function topLevel(overrides: Partial<LocalFilesWindowLike> = {}) {
  const self = {};
  return {
    isSecureContext: true,
    showDirectoryPicker: picker,
    self,
    top: self,
    ...overrides,
  } satisfies LocalFilesWindowLike;
}

// 【補足】iframe 内を模した window。self と top を別オブジェクトにして「枠の中にいる」状態を作る。
// 引数 top の作り方で同一オリジン/クロスオリジンを再現する。
function framedIn(top: unknown): LocalFilesWindowLike {
  return {
    isSecureContext: true,
    showDirectoryPicker: picker,
    self: {},
    top,
  };
}

describe('detectLocalFilesCapability', () => {
  it('offers the bridge in a secure-context top-level document', () => {
    expect(detectLocalFilesCapability(topLevel())).toEqual({
      pickerAvailable: true,
      secureContext: true,
      frame: 'top-level',
      blocker: null,
    });
  });

  it('offers the bridge in a same-origin iframe', () => {
    const capability = detectLocalFilesCapability(
      framedIn({ location: { href: 'https://daemon.example/' } }),
    );
    expect(capability.frame).toBe('same-origin-iframe');
    expect(capability.blocker).toBeNull();
  });

  // 【補足】Chrome 拡張のサイドパネルは chrome-extension:// の親から Web Shell を iframe で表示する。
  // ブラウザは別オリジンの親の location を読むと SecurityError を投げるので、getter で例外を投げて再現する。
  it('blocks a cross-origin iframe — the extension side panel shape', () => {
    const top = {};
    Object.defineProperty(top, 'location', {
      get() {
        throw new DOMException('Blocked a frame with origin', 'SecurityError');
      },
    });
    const capability = detectLocalFilesCapability(framedIn(top));
    expect(capability.frame).toBe('cross-origin-iframe');
    expect(capability.blocker).toBe('cross-origin-frame');
  });

  // 【補足】window.top が null になる環境でも例外を出さずトップレベル扱いにすることを確認。
  it('treats a null top as top-level rather than crashing', () => {
    expect(detectLocalFilesCapability(framedIn(null)).frame).toBe('top-level');
  });

  it('blocks an insecure origin — a daemon reached over plain http', () => {
    // The realistic shape: a non-secure origin never exposes the picker.
    // 現実に即した形: 安全でないオリジンではピッカー自体が公開されない。
    const capability = detectLocalFilesCapability(
      topLevel({ isSecureContext: false, showDirectoryPicker: undefined }),
    );
    expect(capability.blocker).toBe('insecure-context');
  });

  // 【補足】Firefox/Safari のようにピッカーが無い（または関数でない）ブラウザは unsupported-browser。
  it('blocks a browser with no picker', () => {
    expect(
      detectLocalFilesCapability(topLevel({ showDirectoryPicker: undefined }))
        .blocker,
    ).toBe('unsupported-browser');
    expect(
      detectLocalFilesCapability(topLevel({ showDirectoryPicker: 'nope' }))
        .blocker,
    ).toBe('unsupported-browser');
  });

  it('diagnoses the insecure origin before the missing picker it causes', () => {
    // A secure context is a precondition for the picker: reporting
    // "unsupported browser" here would hide the SSH-tunnel guidance for the
    // plain-http deployment the insecure-context blocker exists for.
    //
    // 日本語
    // 安全なコンテキストはピッカーの前提条件。ここで「非対応ブラウザ」と報告すると、
    // insecure-context という blocker が本来想定している「素の http で配備されたデーモン」向けの
    // SSH トンネル案内が隠れてしまう。
    // 【補足】つまり判定順序（オリジン → ブラウザ → フレーム）の回帰テスト。
    const capability = detectLocalFilesCapability(
      topLevel({ isSecureContext: false, showDirectoryPicker: undefined }),
    );
    expect(capability.blocker).toBe('insecure-context');
  });
});
