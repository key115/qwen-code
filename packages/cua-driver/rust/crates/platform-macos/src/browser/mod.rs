pub mod ax_page_reader;
pub mod browser_js;
pub mod cdp_client;
mod consent_ui;
pub mod electron_js;
pub mod platform;
mod setup_ui;
pub mod wk_web_view;

// 【補足】このファイルの役割: browser モジュールの入口（Java のパッケージ宣言＋公開クラスの再エクスポートに相当）。
// - `pub mod` は外部（crate 内の他モジュール）にも公開するサブモジュール、`mod` は browser 内専用
//   （consent_ui は Chrome の「リモートデバッグを許可しますか？」シートの許可ボタン押下、setup_ui は
//   chrome://inspect のリモートデバッグ切り替えの設定を AX 操作で行う内部処理で、platform.rs からだけ使う）。
// - `pub use` で主要な型を `browser::CdpClient` のように短いパスで使えるようにしている。
// - 中身: AX でページを読む ax_page_reader、AppleScript 経由で JS を実行する browser_js、
//   Chrome DevTools Protocol クライアント cdp_client、Electron アプリ用 electron_js、
//   それらを束ねる platform（MacOsBrowserPlatform）、WKWebView アプリ判定の wk_web_view。
pub use ax_page_reader::AXPageReader;
pub use browser_js::BrowserJs;
pub use cdp_client::{CdpClient, CdpSessionCache};
pub use electron_js::ElectronJs;
pub use platform::MacOsBrowserPlatform;
pub use wk_web_view::is_wk_web_view_app;
