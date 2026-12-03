// 【補足】このファイルの役割: Web Shell をスタンドアロン PWA（Progressive Web App）として
// インストール可能にするため、Service Worker をブラウザに登録する。main.tsx の起動処理から呼ばれる。
// 依存（document, navigator.serviceWorker, window の load イベント, console.warn）をすべて
// 引数で差し替え可能にしているのは、ブラウザ API に依存せずユニットテストできるようにするため。
import { WEB_SHELL_SERVICE_WORKER_ROUTE } from '@qwen-code/sdk/daemon';

// 【補足】Pick<T, 'x'> は「型 T から x プロパティだけを抜き出した型」。テストでは
// 必要なメソッドだけを持つ偽オブジェクトを渡せる（Java でいう狭いインターフェースを切る発想）。
interface ServiceWorkerRegistrationOptions {
  production: boolean;
  root?: Pick<HTMLElement, 'hasAttribute'>;
  serviceWorker?: Pick<ServiceWorkerContainer, 'register'>;
  addLoadListener?: (listener: () => void) => void;
  warn?: (...args: unknown[]) => void;
}

/** Schedule standalone PWA registration after the initial document load. （初回のドキュメント読み込み完了後に、スタンドアロン PWA 用の Service Worker 登録を予約する） */
// 【補足】次のいずれかなら何もしない:
// - production でない（開発サーバーでは SW のキャッシュが邪魔になるため）
// - <html> に data-web-shell-unsupported-browser 属性がある（非対応ブラウザ判定済み）
// - ブラウザが Service Worker 非対応
// 登録を load 後まで遅らせるのは、初期表示の通信・処理と競合させないため。
// 登録失敗は致命的ではないので warn だけ出す（`void` は Promise を意図的に待たない印）。
export function scheduleServiceWorkerRegistration({
  production,
  root = document.documentElement,
  serviceWorker = typeof navigator !== 'undefined' &&
  'serviceWorker' in navigator
    ? navigator.serviceWorker
    : undefined,
  addLoadListener = (listener) => window.addEventListener('load', listener),
  warn = (...args) => console.warn(...args),
}: ServiceWorkerRegistrationOptions): void {
  if (
    !production ||
    root.hasAttribute('data-web-shell-unsupported-browser') ||
    !serviceWorker
  )
    return;

  addLoadListener(() => {
    void serviceWorker
      .register(WEB_SHELL_SERVICE_WORKER_ROUTE, { scope: '/' })
      .catch((err: unknown) => {
        warn('qwen-code: service worker registration failed:', err);
      });
  });
}
