//! Switch on Chromium / Electron accessibility for the whole desktop session.
//!
//! Chromium — and therefore every Electron, CEF, and Chrome-based app — ships
//! its accessibility tree disabled and only builds it once it believes an
//! assistive technology is listening. It decides that by watching the
//! freedesktop accessibility status published on the session bus: the
//! `org.a11y.Bus` service exposes an `org.a11y.Status` interface whose
//! `ScreenReaderEnabled` property is the signal. Until that property is true a
//! Chromium window registers either nothing or an empty application on the
//! AT-SPI registry, so [`crate::atspi`] walks an empty tree and
//! `get_window_state` reports the app as having no elements — it is invisible
//! to the driver. Electron apps shipped as AppImages behave identically; they
//! embed the same Chromium.
//!
//! A real screen reader turns the Chromium signal on. Doing that ourselves is
//! unsafe on GNOME and COSMIC: their session services treat the signal as a user
//! request and launch Orca. Those desktops therefore get only the generic
//! `IsEnabled` signal by default. Cinnamon cannot safely receive even that
//! reduced signal: its settings daemon derives toolkit accessibility from the
//! screen-reader setting and can enter a high-frequency settings write loop when
//! they disagree. Cinnamon therefore receives no advertisement by default.
//! Other desktops retain the Chromium signal for compatibility, and a caller
//! can choose either policy explicitly with `CUA_DRIVER_RS_A11Y_ADVERTISE_MODE`.
//!
//! Everything here is best-effort. A session without an accessibility bus (some
//! headless or minimal setups) just yields an error we log and ignore; enabling
//! accessibility must never be able to fail daemon startup.
//!
//! デスクトップセッション全体で Chromium・Electron のアクセシビリティ機能を有効にする。
//!
//! Chromium は既定ではアクセシビリティツリーを作らず、支援技術が待ち受けていると判断して
//! 初めて構築する。Electron、CEF、Chrome ベースのアプリにも同じ仕組みがある。判断に使うのは
//! セッションバスで公開される freedesktop のアクセシビリティ状態で、`org.a11y.Bus` サービスが
//! 公開する `org.a11y.Status` インターフェースの `ScreenReaderEnabled` プロパティが目印に
//! なる。真になるまで Chromium のウィンドウは AT-SPI レジストリに何も登録しないか空の
//! アプリを登録するため、[`crate::atspi`] は空のツリーを走査し、`get_window_state` は
//! 要素なしと報告する。Electron の AppImage も同じ Chromium を内蔵するため挙動は同じ。
//!
//! 実際のスクリーンリーダーは Chromium のこの信号を有効にする。GNOME と COSMIC で
//! ドライバーまで同じことをすると、セッションサービスがユーザーの要望と解釈し
//! て Orca を起動する。そのため両環境では既定で一般の `IsEnabled` 信号だけを
//! 使う。Cinnamon では設定デーモンがスクリーンリーダーの設定からツールキットの
//! アクセシビリティを決める。信号が一致しないと設定を書き換え続ける場合があるため、
//! 既定ではどちらも通知しない。そのほかのデスクトップでは互換性のため Chromium の信号を
//! 保ち、呼び出し元は `CUA_DRIVER_RS_A11Y_ADVERTISE_MODE` で明示的に方針を選べる。
//!
//! すべて可能な範囲で行う。一部のヘッドレス環境や最小構成のようにセッションに
//! アクセシビリティバスがない場合、エラーはログに記録して無視する。
//! アクセシビリティの有効化に失敗してもデーモンの起動は妨げない。

use std::sync::Once;

use anyhow::{anyhow, Context};
use atspi::zbus;

/// Well-known session-bus name of the freedesktop accessibility-bus launcher,
/// which also carries the session's accessibility status.
///
/// freedesktop のアクセシビリティバスを起動するサービスの、セッションバス上の
/// 既知の名前。セッションのアクセシビリティ状態もここで扱う。
const ACCESSIBILITY_BUS_SERVICE: &str = "org.a11y.Bus";
/// Object on [`ACCESSIBILITY_BUS_SERVICE`] exposing `org.a11y.Status`.
///
/// [`ACCESSIBILITY_BUS_SERVICE`] 上で `org.a11y.Status` を公開するオブジェクト。
const ACCESSIBILITY_BUS_OBJECT: &str = "/org/a11y/bus";
/// Interface holding the session's accessibility-enabled / screen-reader flags.
///
/// セッションのアクセシビリティ機能とスクリーンリーダーの
/// 有効フラグを保持するインターフェース。
const ACCESSIBILITY_STATUS_INTERFACE: &str = "org.a11y.Status";
/// Property Chromium watches to decide whether to build its AT-SPI tree.
///
/// Chromium が AT-SPI ツリーを構築するか判断するために監視するプロパティ。
const SCREEN_READER_ENABLED_PROPERTY: &str = "ScreenReaderEnabled";
/// Companion property GTK/Qt watch to load their AT-SPI bridges.
///
/// GTK と Qt が AT-SPI ブリッジの読み込みを判断するために監視する、もう一方のプロパティ。
const ACCESSIBILITY_IS_ENABLED_PROPERTY: &str = "IsEnabled";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum AdvertiseMode {
    All,
    IsEnabledOnly,
    None,
}

/// Advertise an assistive technology to the session exactly once per daemon
/// process, so Chromium/Electron (including Electron AppImages), GTK, and Qt
/// expose their accessibility trees to [`crate::atspi`]. Idempotent and
/// best-effort: repeated calls do nothing, and any failure is logged and
/// swallowed so it can never block startup.
///
/// デーモンプロセスごとに1回だけ支援技術の存在をセッションに通知し、
/// Chromium、Electron（AppImage を含む）、GTK、Qt が [`crate::atspi`] に
/// アクセシビリティツリーを公開できるようにする。繰り返し呼んでも
/// 何もせず、失敗時はログに記録して処理を続けるので、起動を妨げない。
pub fn ensure_chromium_accessibility_enabled() {
    static ADVERTISED: Once = Once::new();
    ADVERTISED.call_once(|| {
        let mode = advertise_mode_from(
            std::env::var_os("CUA_DRIVER_RS_DISABLE_A11Y_ADVERTISE").is_some(),
            std::env::var("CUA_DRIVER_RS_A11Y_ADVERTISE_MODE")
                .ok()
                .as_deref(),
            std::env::var("XDG_CURRENT_DESKTOP")
                .or_else(|_| std::env::var("XDG_SESSION_DESKTOP"))
                .or_else(|_| std::env::var("DESKTOP_SESSION"))
                .ok()
                .as_deref(),
        );
        if mode == AdvertiseMode::None {
            tracing::debug!(
                "accessibility advertisement disabled; leaving session status untouched"
            );
            return;
        }
        if let Err(error) = advertise_accessibility_to_session(mode) {
            tracing::debug!(
                "skipped advertising accessibility to the session \
                 (Chromium/Electron trees may stay empty): {error:#}"
            );
        }
    });
}

fn advertise_accessibility_to_session(mode: AdvertiseMode) -> anyhow::Result<()> {
    // The daemon's tokio runtime is already driving this thread when the tool
    // registry is built, and `block_on` panics if called from within a runtime.
    // Run the one-shot bus work on a dedicated OS thread that owns a small
    // runtime of its own, then join it — no nesting, torn down once it returns.
    // ツールレジストリの構築時、このスレッドではデーモンの tokio ランタイムが
    // すでに動作している。ランタイム内で `block_on` を呼ぶとパニックに
    // なるので、専用 OS スレッドに小さなランタイムを持たせ、1回分の
    // バス処理をそこで実行して join する。入れ子にせず、終了時に破棄する。
    std::thread::Builder::new()
        .name("cua-a11y-advertise".into())
        .spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()?;
            runtime.block_on(advertise_accessibility(mode))
        })
        .context("spawning the accessibility-advertise thread")?
        .join()
        .map_err(|_| anyhow!("accessibility-advertise thread panicked"))?
}

async fn advertise_accessibility(mode: AdvertiseMode) -> anyhow::Result<()> {
    let session_bus = zbus::Connection::session().await?;
    let status = zbus::Proxy::new(
        &session_bus,
        ACCESSIBILITY_BUS_SERVICE,
        ACCESSIBILITY_BUS_OBJECT,
        ACCESSIBILITY_STATUS_INTERFACE,
    )
    .await?;

    // Don't clobber a screen reader the user is already running: only write when
    // a flag is currently false, so an active Orca session stays authoritative
    // and we avoid emitting a redundant PropertiesChanged.
    // ユーザーが使用中のスクリーンリーダーの設定を上書きしない。フラグが false の場合だけ
    // 書き込み、実行中の Orca セッションの判断を尊重して余分な PropertiesChanged 通知を避ける。
    if mode == AdvertiseMode::All && !is_flag_set(&status, SCREEN_READER_ENABLED_PROPERTY).await {
        status
            .set_property(SCREEN_READER_ENABLED_PROPERTY, true)
            .await?;
    }
    if !is_flag_set(&status, ACCESSIBILITY_IS_ENABLED_PROPERTY).await {
        status
            .set_property(ACCESSIBILITY_IS_ENABLED_PROPERTY, true)
            .await?;
    }
    Ok(())
}

fn advertise_mode_from(
    disabled: bool,
    configured: Option<&str>,
    desktop: Option<&str>,
) -> AdvertiseMode {
    if disabled {
        return AdvertiseMode::None;
    }
    match configured
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("all") => AdvertiseMode::All,
        Some("is_enabled_only") => AdvertiseMode::IsEnabledOnly,
        Some("none") => AdvertiseMode::None,
        Some(other) => {
            tracing::warn!(
                mode = other,
                "unknown CUA_DRIVER_RS_A11Y_ADVERTISE_MODE; using desktop default"
            );
            desktop_default_mode(desktop)
        }
        None => desktop_default_mode(desktop),
    }
}

fn desktop_default_mode(desktop: Option<&str>) -> AdvertiseMode {
    let has_desktop = |candidate: &str| {
        desktop.is_some_and(|desktop| {
            desktop
                .split([':', ';'])
                .map(str::trim)
                .any(|part| part.eq_ignore_ascii_case(candidate))
        })
    };

    // Cinnamon mirrors its GNOME and Cinnamon accessibility schemas and
    // recomputes toolkit accessibility from the assistive-technology toggles.
    // Advertising only IsEnabled can therefore livelock the settings daemons,
    // while advertising ScreenReaderEnabled launches Orca. Fail closed.
    // Cinnamon は GNOME と Cinnamon のアクセシビリティスキーマを同期し、
    // 支援技術の切り替えに従ってツールキットの状態を再計算する。IsEnabled だけ
    // を通知すると設定デーモンが更新のループから抜けられなくなり、
    // ScreenReaderEnabled を通知すれば Orca が起動する。ここではどちらも通知しない。
    if has_desktop("cinnamon") || has_desktop("x-cinnamon") {
        AdvertiseMode::None
    } else if has_desktop("gnome") || has_desktop("cosmic") {
        AdvertiseMode::IsEnabledOnly
    } else {
        AdvertiseMode::All
    }
}

/// Read a boolean status property, treating an unreadable property as unset so
/// the caller falls through to writing it.
///
/// 真偽値の状態プロパティを読む。読めなければ未設定と
/// みなし、呼び出し元が書き込みに進めるようにする。
async fn is_flag_set(status: &zbus::Proxy<'_>, property: &str) -> bool {
    status.get_property::<bool>(property).await.unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::{advertise_mode_from, AdvertiseMode};

    #[test]
    fn gnome_default_does_not_claim_a_screen_reader() {
        assert_eq!(
            advertise_mode_from(false, None, Some("ubuntu:GNOME")),
            AdvertiseMode::IsEnabledOnly
        );
    }

    #[test]
    fn cosmic_default_does_not_claim_a_screen_reader() {
        assert_eq!(
            advertise_mode_from(false, None, Some("COSMIC")),
            AdvertiseMode::IsEnabledOnly
        );
        assert_eq!(
            advertise_mode_from(false, None, Some("pop:COSMIC")),
            AdvertiseMode::IsEnabledOnly
        );
    }

    #[test]
    fn cinnamon_default_leaves_accessibility_status_untouched() {
        for desktop in ["Cinnamon", "X-Cinnamon", "LinuxMint:X-Cinnamon"] {
            assert_eq!(
                advertise_mode_from(false, None, Some(desktop)),
                AdvertiseMode::None,
                "desktop={desktop}"
            );
        }
    }

    #[test]
    fn cinnamon_safety_wins_in_composite_desktop_names() {
        assert_eq!(
            advertise_mode_from(false, None, Some("GNOME:X-Cinnamon")),
            AdvertiseMode::None
        );
    }

    #[test]
    fn non_gnome_default_preserves_chromium_compatibility() {
        assert_eq!(
            advertise_mode_from(false, None, Some("KDE")),
            AdvertiseMode::All
        );
    }

    #[test]
    fn explicit_mode_overrides_desktop_default() {
        assert_eq!(
            advertise_mode_from(false, Some("all"), Some("GNOME")),
            AdvertiseMode::All
        );
        assert_eq!(
            advertise_mode_from(false, Some("is_enabled_only"), Some("KDE")),
            AdvertiseMode::IsEnabledOnly
        );
        assert_eq!(
            advertise_mode_from(false, Some("none"), Some("KDE")),
            AdvertiseMode::None
        );
    }

    #[test]
    fn legacy_disable_wins_over_explicit_mode() {
        assert_eq!(
            advertise_mode_from(true, Some("all"), Some("KDE")),
            AdvertiseMode::None
        );
    }
}
