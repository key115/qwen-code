// 【補足】このファイルの役割: pwa-registration.ts の scheduleServiceWorkerRegistration() のテスト。
// この関数は Web Shell 起動時（main.tsx 等）に呼ばれ、本番ビルドかつ対応ブラウザの場合だけ、
// ページの load イベント後に Service Worker（オフライン対応やインストールのためのバックグラウンドスクリプト）を登録する。
// 本物の navigator.serviceWorker や window は使わず、依存を引数で差し替えて（依存性注入）検証している。
import { describe, expect, it, vi } from 'vitest';
import { WEB_SHELL_SERVICE_WORKER_ROUTE } from '@qwen-code/sdk/daemon';
import { scheduleServiceWorkerRegistration } from './pwa-registration.js';

// テスト用のハーネス（組み立てヘルパー）。
// - production: 本番ビルド扱いにするか
// - unsupported: ルート要素に「非対応ブラウザ」属性があるように見せるか
// register と addLoadListener をモック（vi.fn）にして、load リスナーを手動で実行できる runLoad() を返す。
function registrationHarness({
  production = true,
  unsupported = false,
}: {
  production?: boolean;
  unsupported?: boolean;
} = {}) {
  let loadListener: (() => void) | undefined;
  const register = vi.fn().mockResolvedValue(undefined);
  const addLoadListener = vi.fn((listener: () => void) => {
    loadListener = listener;
  });

  scheduleServiceWorkerRegistration({
    production,
    root: { hasAttribute: () => unsupported },
    serviceWorker: { register },
    addLoadListener,
  });

  return { addLoadListener, register, runLoad: () => loadListener?.() };
}

describe('standalone PWA registration', () => {
  // 本番では即時登録せず、load イベント後に共有ルート（WEB_SHELL_SERVICE_WORKER_ROUTE）を scope '/' で登録する。
  // 初期表示の読み込みを Service Worker の登録で遅らせないための設計。
  it('registers the shared worker route after load in production', () => {
    const harness = registrationHarness();
    expect(harness.register).not.toHaveBeenCalled();
    harness.runLoad();
    expect(harness.register).toHaveBeenCalledWith(
      WEB_SHELL_SERVICE_WORKER_ROUTE,
      { scope: '/' },
    );
  });

  // 非対応ブラウザ判定（data-web-shell-unsupported-browser 属性）で弾かれた場合は、load リスナーすら登録しない。
  it('does not register in a browser rejected by the feature gate', () => {
    const harness = registrationHarness({ unsupported: true });
    expect(harness.addLoadListener).not.toHaveBeenCalled();
    harness.runLoad();
    expect(harness.register).not.toHaveBeenCalled();
  });

  // 開発時（production=false）は登録しない。古いキャッシュが開発中の変更を隠してしまうのを避けるため【推測】。
  it('does not register outside production', () => {
    const harness = registrationHarness({ production: false });
    expect(harness.addLoadListener).not.toHaveBeenCalled();
    expect(harness.register).not.toHaveBeenCalled();
  });
});
