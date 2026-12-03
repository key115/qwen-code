//! Exact, product-specific anchors for approved existing-profile setup.
//!
//! 承認済みの既存プロファイルを設定する際、対象を厳密に特定する製品別の目印。

// 【補足】このファイルの役割: ユーザーが普段使うブラウザー（既存プロファイル）で CDP 接続を有効にするため、
// OS のアクセシビリティ API で `chrome://inspect/#remote-debugging` ページを開き
// 「Allow remote debugging for this browser instance」チェックボックスを操作する。その際に
// 「本当に目的のページ・目的のコントロールか」を照合するための製品別の定数表を提供する。
// - 呼び出し元: platform-macos/src/browser/platform.rs の setup_existing_profile_endpoint()、
//   platform-macos/src/browser/setup_ui.rs、platform-linux/src/browser_setup_ui.rs が
//   existing_profile_setup_descriptor() と EXISTING_PROFILE_SETUP_READY_TIMEOUT を使う。
// - 対応しない製品（Brave, Firefox など）は None を返し、呼び出し側は BrowserRouteUnavailable で拒否する。
//   画面の文言を推測で照合して誤ったボタンを押す、という事故を避けるための「厳密な一致のみ」方針。

use std::time::Duration;

use super::types::BrowserProduct;

/// Cold browser profiles can spend several seconds initializing their internal
/// DevTools page. Keep one bounded timeout across platform adapters so a slow
/// first render does not become platform-specific behavior.
///
/// 初めて起動したブラウザープロファイルでは、内部の DevTools ページの
/// 初期化に数秒かかることがある。初回の描画が遅いときにプラットフォームごと
/// の差が生じないよう、各アダプターで共通の上限時間を使う。
pub const EXISTING_PROFILE_SETUP_READY_TIMEOUT: Duration = Duration::from_secs(12);

/// Accessibility-visible anchors for a Chromium product's internal remote
/// debugging page. Adapters still require an exact native window and exact
/// control matches; these values only describe the product surface.
///
/// Chromium 製品の内部リモートデバッグページで、アクセシビリティから確認できる目印。
/// これらの値で分かるのは製品の画面の特徴だけで、アダプターは引き続き、
/// ネイティブウィンドウと各コントロールが厳密に一致することを確認しなければならない。
// 【補足】各フィールドの意味:
// - product / product_name: 対象製品の列挙値と表示名（エラーメッセージ等に使う）。
// - setup_url: 開くべき内部ページの URL（Edge だけ `edge://`）。
// - page_titles: ウィンドウ／タブのタイトルとして許容する候補（バージョン差を吸収するため複数）。
// - page_heading: ページ内の見出しテキスト。
// - checkbox_label: 操作対象チェックボックスのアクセシブル名。
// - tab_close_labels: セットアップ用に開いたタブを閉じるボタンのラベル（Chrome は "Close"、Edge は "Close tab"）。
// `&'static str` / `&'static [&'static str]` はプログラム全体の寿命を持つ文字列定数への参照
// （Java の static final String に近い）。`Copy` を derive しているので値渡しでも安価に複製できる。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BrowserSetupDescriptor {
    pub product: BrowserProduct,
    pub product_name: &'static str,
    pub setup_url: &'static str,
    pub page_titles: &'static [&'static str],
    pub page_heading: &'static str,
    pub checkbox_label: &'static str,
    pub tab_close_labels: &'static [&'static str],
}

// 【補足】ここから下は製品ごとの照合用文字列。UI 文言が変わる可能性に備え、既知の表記をすべて列挙している。
// Chromium は Chrome ブランドの表記が出る場合もあるため両方を許容する。
const CHROME_TITLES: &[&str] = &["Inspect with Chrome Developer Tools"];
const CHROMIUM_TITLES: &[&str] = &[
    "Inspect with Chromium Developer Tools",
    "Inspect with Chrome Developer Tools",
];
const EDGE_TITLES: &[&str] = &[
    "Inspect with Edge Developer Tools",
    "Inspect with Microsoft Edge DevTools",
    "Inspect with Edge DevTools",
];
const CHROME_TAB_CLOSE_LABELS: &[&str] = &["Close"];
const EDGE_TAB_CLOSE_LABELS: &[&str] = &["Close tab"];

const CHROME: BrowserSetupDescriptor = BrowserSetupDescriptor {
    product: BrowserProduct::GoogleChrome,
    product_name: "Google Chrome",
    setup_url: "chrome://inspect/#remote-debugging",
    page_titles: CHROME_TITLES,
    page_heading: "Remote debugging",
    checkbox_label: "Allow remote debugging for this browser instance",
    tab_close_labels: CHROME_TAB_CLOSE_LABELS,
};

const CHROMIUM: BrowserSetupDescriptor = BrowserSetupDescriptor {
    product: BrowserProduct::Chromium,
    product_name: "Chromium",
    setup_url: "chrome://inspect/#remote-debugging",
    page_titles: CHROMIUM_TITLES,
    page_heading: "Remote debugging",
    checkbox_label: "Allow remote debugging for this browser instance",
    tab_close_labels: CHROME_TAB_CLOSE_LABELS,
};

const EDGE: BrowserSetupDescriptor = BrowserSetupDescriptor {
    product: BrowserProduct::MicrosoftEdge,
    product_name: "Microsoft Edge",
    setup_url: "edge://inspect/#remote-debugging",
    page_titles: EDGE_TITLES,
    page_heading: "Remote debugging",
    checkbox_label: "Allow remote debugging for this browser instance",
    tab_close_labels: EDGE_TAB_CLOSE_LABELS,
};

// 【補足】製品に対応する記述子を返す。対応表にない製品は None（＝自動セットアップ非対応）。
// 戻り値の `Option<&'static ...>` は Java の Optional に近いが、中身は static 定数への参照なのでコピーは発生しない。
pub fn existing_profile_setup_descriptor(
    product: BrowserProduct,
) -> Option<&'static BrowserSetupDescriptor> {
    match product {
        BrowserProduct::GoogleChrome => Some(&CHROME),
        BrowserProduct::Chromium => Some(&CHROMIUM),
        BrowserProduct::MicrosoftEdge => Some(&EDGE),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】Chrome / Edge / Chromium だけが記述子を持ち、URL や製品値が正しいこと、
    // それ以外（Brave, Firefox, Safari, Electron, Other）は None になることを検証する。
    // 非対応製品で誤って UI 自動操作が走らないことを保証するためのテスト。
    #[test]
    fn setup_is_limited_to_products_with_exact_descriptors() {
        assert_eq!(
            existing_profile_setup_descriptor(BrowserProduct::GoogleChrome)
                .unwrap()
                .setup_url,
            "chrome://inspect/#remote-debugging"
        );
        assert_eq!(
            existing_profile_setup_descriptor(BrowserProduct::MicrosoftEdge)
                .unwrap()
                .setup_url,
            "edge://inspect/#remote-debugging"
        );
        assert_eq!(
            existing_profile_setup_descriptor(BrowserProduct::Chromium)
                .unwrap()
                .product,
            BrowserProduct::Chromium
        );
        for product in [
            BrowserProduct::Brave,
            BrowserProduct::Firefox,
            BrowserProduct::Safari,
            BrowserProduct::Electron,
            BrowserProduct::Other,
        ] {
            assert!(existing_profile_setup_descriptor(product).is_none());
        }
    }
}
