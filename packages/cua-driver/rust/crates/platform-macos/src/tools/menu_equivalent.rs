// Portions adapted from trycua/cua 0.35.4, Copyright (c) 2025 Cua AI. MIT license.
//! Find the menu item a key combination stands for.
//!
//! Background key events reach a window's views but never its app's menu key
//! equivalents (see `input::keyboard::hotkey_no_auth`). A background
//! `cmd+s` to TextEdit was reported as "Pressed" and saved nothing. When a
//! combo is a menu item's key equivalent, `hotkey` acts on that menu item
//! through accessibility instead, or refuses when macOS keeps the item
//! disabled in the background.
//!
//! 指定されたキーの組み合わせに対応するメニュー項目を探す。
//!
//! バックグラウンドのキーイベントはウィンドウのビューには届くが、アプリの
//! メニューショートカットとしては処理されない（`input::keyboard::hotkey_no_auth` 参照）。
//! TextEdit に背景から `cmd+s` を送ると「Pressed」と返るのに保存されない事例が報告された。
//! キーの組み合わせがメニュー項目のショートカットであれば、`hotkey` はアクセシビリティ経由で
//! その項目を操作する。macOS が背面で項目を無効にしている場合は操作を拒否する。

// 【補足】このファイルの役割: hotkey ツール（tools/hotkey.rs）の補助モジュール。
// 「cmd+s」などのキー入力がアプリのメニュー項目のショートカット（key equivalent）に該当するかを
// AX（Accessibility）のメニューバー情報から調べ、該当すればキーイベントを送る代わりに
// メニュー項目を直接 AXPress（押下）する。呼び出し順: hotkey.rs → Combo::parse → find → run。
// 背景: 非アクティブ（バックグラウンド）なアプリにキーイベントを送っても、メニューショートカットは
// 発火しないため（上の //! 参照）。これが無いと「押した」と報告しつつ実際には何も起きない。
use core_foundation::base::{CFRelease, CFTypeRef};

use crate::ax::bindings::{
    copy_bool_attr, copy_children, copy_element_attr, copy_number_attr, copy_string_attr,
    AXUIElementCreateApplication, AXUIElementRef, AXUIElementSetMessagingTimeout,
};

/// `kAXMenuItemModifier*` bits of `AXMenuItemCmdModifiers`.
///
/// `AXMenuItemCmdModifiers` で各修飾キーを表す `kAXMenuItemModifier*` のビット。
// 【補足】AXMenuItemCmdModifiers はビットフラグ。Command は「既定で含まれる」扱いで、
// 逆に Command を含まない項目に MOD_NO_COMMAND ビットが立つ（macOS の仕様）。
const MOD_SHIFT: i64 = 1 << 0;
const MOD_OPTION: i64 = 1 << 1;
const MOD_CONTROL: i64 = 1 << 2;
const MOD_NO_COMMAND: i64 = 1 << 3;

/// Upper bound on menu items read per lookup, so a huge dynamic menu cannot
/// stall the call.
///
/// 大きな動的メニューがあっても呼び出しが止まらないよう、
/// 1回の検索で読むメニュー項目数に上限を設ける。
const MAX_ITEMS: usize = 2000;

/// A hotkey as a menu key equivalent compares it.
///
/// メニューショートカットとの照合に使うホットキーの表現。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Combo {
    shift: bool,
    option: bool,
    control: bool,
    /// The uppercase character of the base key.
    ///
    /// 修飾キーを除く基本キーの大文字。
    character: String,
}

impl Combo {
    /// A combo with Command and one printable base key; `None` for anything
    /// else (no Command, a named key such as `return`), which keeps today's
    /// key-event route.
    ///
    /// Command と1つの印字可能な基本キーの組み合わせ。それ以外（Command を含まないもの
    /// や `return` のように名前で指定するキー）は `None` とし、従来のキーイベント経路を維持する。
    pub(super) fn parse(modifiers: &[String], key: &str) -> Option<Self> {
        let mut cmd = false;
        let mut combo = Combo {
            shift: false,
            option: false,
            control: false,
            character: String::new(),
        };
        for modifier in modifiers {
            match modifier.to_ascii_lowercase().as_str() {
                "cmd" | "command" | "super" | "meta" | "win" => cmd = true,
                "shift" => combo.shift = true,
                "option" | "alt" => combo.option = true,
                "ctrl" | "control" => combo.control = true,
                _ => return None,
            }
        }
        let mut chars = key.chars();
        // 【補足】`let ... else` は「パターンに一致しなければ else 節で早期 return」する Rust 構文。
        // ここでは「key がちょうど 1 文字」であることを確認している（"return" や "up" のような名前付きキーは対象外）。
        let (Some(ch), None) = (chars.next(), chars.next()) else {
            return None;
        };
        if !cmd || ch.is_whitespace() || ch.is_control() {
            return None;
        }
        combo.character = ch.to_uppercase().collect();
        Some(combo)
    }

    /// Whether a menu item with this `AXMenuItemCmdChar` and
    /// `AXMenuItemCmdModifiers` fires on this combo.
    ///
    /// この `AXMenuItemCmdChar` と `AXMenuItemCmdModifiers` を
    /// 持つメニュー項目が、指定されたキーの組み合わせで実行されるかどうか。
    fn matches(&self, cmd_char: &str, modifiers: i64) -> bool {
        modifiers & MOD_NO_COMMAND == 0
            && cmd_char.to_uppercase() == self.character
            && (modifiers & MOD_SHIFT != 0) == self.shift
            && (modifiers & MOD_OPTION != 0) == self.option
            && (modifiers & MOD_CONTROL != 0) == self.control
    }
}

/// A menu item found for a combo.
///
/// 指定したキーの組み合わせに対応するメニュー項目。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct MenuMatch {
    /// Titles from the menu bar item down to the item.
    ///
    /// メニューバーの項目から該当する項目までのタイトルの並び。
    pub path: Vec<String>,
    pub enabled: bool,
    combo: Combo,
}

/// Find the item in `pid`'s menu bar whose key equivalent is `combo`. An
/// enabled match wins over a disabled one with the same equivalent. The
/// Apple menu is skipped: its commands belong to the system.
///
/// `pid` のメニューバーから、ショートカットが `combo` の項目を探す。
/// 同じ組み合わせの有効な項目と無効な項目があれば、有効な方を優先する。
/// Apple メニューのコマンドはシステムに属するので探索対象から除く。
// 【補足】処理手順:
// 1. アプリの AX 要素から AXMenuBar を取得（タイムアウト 1 秒）。
// 2. メニューバー直下の各トップ項目（File, Edit...）を順に search() で再帰探索する。
//    先頭の "Apple" メニューはシステムのコマンドなので除外する。
// 3. 有効（enabled）な一致が見つかった時点で打ち切る。無効な一致しかなければそれを返す
//    （呼び出し側 run() が「背景では無効」として拒否するため）。
// AX 要素は CoreFoundation の参照カウント管理なので、取得したものは必ず CFRelease する。
pub(super) fn find(pid: i32, combo: &Combo) -> Option<MenuMatch> {
    unsafe {
        let app = AXUIElementCreateApplication(pid);
        if app.is_null() {
            return None;
        }
        let _ = AXUIElementSetMessagingTimeout(app, 1.0);
        let bar = copy_element_attr(app, "AXMenuBar");
        CFRelease(app as CFTypeRef);
        let bar = bar?;
        let mut found: Option<MenuMatch> = None;
        let mut budget = MAX_ITEMS;
        for (index, top) in semantic_items(bar).into_iter().enumerate() {
            let title = copy_string_attr(top, "AXTitle").unwrap_or_default();
            if index > 0 || title != "Apple" {
                search(top, vec![title], combo, &mut found, &mut budget, 0);
            }
            CFRelease(top as CFTypeRef);
            if found.as_ref().is_some_and(|m| m.enabled) {
                break;
            }
        }
        CFRelease(bar as CFTypeRef);
        found
    }
}

/// The items under a menu bar item or submenu item (through the untitled
/// `AXMenu` container AppKit puts between them).
///
/// メニューバー項目またはサブメニュー項目の下位にある項目を返す。
/// AppKit がその間に挟むタイトルのない `AXMenu` コンテナを経由する。
unsafe fn semantic_items(parent: AXUIElementRef) -> Vec<AXUIElementRef> {
    let mut out = Vec::new();
    for child in copy_children(parent) {
        if copy_string_attr(child, "AXRole").as_deref() == Some("AXMenu") {
            out.extend(copy_children(child));
            CFRelease(child as CFTypeRef);
        } else {
            out.push(child);
        }
    }
    out
}

// 【補足】メニュー項目を深さ優先で探索する再帰関数。
// - ショートカット文字（AXMenuItemCmdChar）を持つ項目は combo と照合し、一致すれば found に記録する。
// - 文字を持たずタイトルのある項目はサブメニューとみなし、深さ 2 まで潜る（無限に深い動的メニュー対策）。
// - budget（残り読み取り件数）が 0 になるか、有効な一致が見つかったら残りは解放だけして読み飛ばす。
// `&mut` は可変参照で、呼び出し元の found / budget を直接書き換える（Java の参照渡しに近い）。
unsafe fn search(
    parent: AXUIElementRef,
    path: Vec<String>,
    combo: &Combo,
    found: &mut Option<MenuMatch>,
    budget: &mut usize,
    depth: usize,
) {
    for item in semantic_items(parent) {
        if *budget == 0 || found.as_ref().is_some_and(|m| m.enabled) {
            CFRelease(item as CFTypeRef);
            continue;
        }
        *budget -= 1;
        let title = copy_string_attr(item, "AXTitle").unwrap_or_default();
        let cmd_char = copy_string_attr(item, "AXMenuItemCmdChar").unwrap_or_default();
        if !cmd_char.is_empty() {
            let modifiers = copy_number_attr(item, "AXMenuItemCmdModifiers").unwrap_or(0.0) as i64;
            if combo.matches(&cmd_char, modifiers) {
                let enabled = copy_bool_attr(item, "AXEnabled") != Some(false);
                if found.is_none() || enabled {
                    let mut item_path = path.clone();
                    item_path.push(title.clone());
                    *found = Some(MenuMatch {
                        path: item_path,
                        enabled,
                        combo: combo.clone(),
                    });
                }
            }
        } else if depth < 2 && !title.is_empty() {
            let mut sub_path = path.clone();
            sub_path.push(title);
            search(item, sub_path, combo, found, budget, depth + 1);
        }
        CFRelease(item as CFTypeRef);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】テスト用ヘルパー: &str の配列を String の Vec に変換して Combo::parse を呼ぶ。
    fn combo(modifiers: &[&str], key: &str) -> Option<Combo> {
        let modifiers: Vec<String> = modifiers.iter().map(|m| m.to_string()).collect();
        Combo::parse(&modifiers, key)
    }

    // 【補足】テスト: Command を含み、基本キーが印字可能な 1 文字のときだけメニュー照合の候補になること。
    // ctrl だけ・名前付きキー（return/up）・未知の修飾キー（hyper）は None になり、従来のキーイベント経路に任せる。
    #[test]
    fn only_command_combos_with_one_printable_key_are_menu_candidates() {
        assert!(combo(&["cmd"], "s").is_some());
        assert!(combo(&["command", "shift"], "S").is_some());
        assert!(combo(&["cmd"], ",").is_some());
        assert_eq!(combo(&["ctrl"], "a"), None);
        assert_eq!(combo(&["cmd"], "return"), None);
        assert_eq!(combo(&["cmd"], "up"), None);
        assert_eq!(combo(&["cmd", "hyper"], "s"), None);
    }

    // 【補足】テスト: 修飾キーは完全一致が必要なこと。例えば cmd+s（保存）が cmd+shift+s（別名で保存）に
    // 誤一致すると意図しないコマンドを実行してしまうため、余分・不足の修飾キーを両方向で確認している。
    #[test]
    fn modifiers_must_match_exactly() {
        let save = combo(&["cmd"], "s").unwrap();
        assert!(save.matches("S", 0));
        assert!(save.matches("s", 0));
        assert!(!save.matches("S", MOD_SHIFT), "Save As is cmd+shift+s");
        assert!(!save.matches("S", MOD_NO_COMMAND));
        assert!(!save.matches("A", 0));
        let save_as = combo(&["cmd", "shift"], "s").unwrap();
        assert!(save_as.matches("S", MOD_SHIFT));
        assert!(!save_as.matches("S", 0));
        let minimize_all = combo(&["cmd", "option"], "m").unwrap();
        assert!(minimize_all.matches("M", MOD_OPTION));
        assert!(!minimize_all.matches("M", MOD_OPTION | MOD_CONTROL));
    }
}

// 【補足】find() で見つけたメニュー項目を実行する。分岐:
// 1. save=true かつ項目名が「保存」系（英語/日本語/中国語）なら、ウィンドウの AXDocument（ファイル URL）を取り、
//    Apple Events で保存させる（apple_events.rs の save_document）。こちらは結果を確認できるので verified=true。
// 2. 項目が無効なら menu_unavailable で拒否（背景アプリでは macOS が項目を無効化することがある）。
// 3. それ以外は invoke_menu.rs の resolve_exact_prefix_matching で同じ項目を厳密に引き直してから AXPress する。
//    key_focus_guard::protect でキーフォーカスが奪われないよう保護しつつ押下し、効果は確認できないので verified=false。
pub(super) fn run(
    pid: i32,
    window_id: u32,
    item: MenuMatch,
    save: bool,
) -> cua_driver_core::protocol::ToolResult {
    use crate::ax::bindings::*;
    use cua_driver_core::protocol::ToolResult;
    let is_save = item.path.last().is_some_and(|title| {
        matches!(
            title.trim().to_lowercase().as_str(),
            "save" | "保存" | "存储"
        )
    });
    if save && is_save {
        let path = unsafe {
            let app = AXUIElementCreateApplication(pid);
            if app.is_null() {
                return ToolResult::computer_use_error(
                    "window_not_found",
                    "The app is unavailable",
                    false,
                );
            }
            let mut url = None;
            for window in copy_ax_windows(app) {
                if ax_get_window_id(window) == Some(window_id) {
                    url = copy_string_attr(window, "AXDocument");
                }
                CFRelease(window as CFTypeRef);
            }
            CFRelease(app as CFTypeRef);
            url.as_deref()
                .and_then(crate::apple_events::file_url_to_path)
        };
        let Some(path) = path else {
            return ToolResult::computer_use_error(
                "save_unavailable",
                "This window has no existing file to save. Use its Save dialog.",
                false,
            );
        };
        let Some(bundle) = crate::apps::bundle_id_for_pid(pid) else {
            return ToolResult::computer_use_error(
                "save_unavailable",
                "The app has no scripting identifier",
                false,
            );
        };
        return match crate::apple_events::save_document(&bundle, &bundle, &path) {
            Ok(_) => {
                ToolResult::text("Saved through Apple Events; the app reports no unsaved changes.")
                    .with_structured(serde_json::json!({
                        "verified":true,"path":"apple_events","effect":"confirmed",
                        "delivery_mode":"background"
                    }))
            }
            Err(error) => ToolResult::computer_use_error(
                error.code,
                error.reason,
                !matches!(
                    error.code,
                    "automation_denied" | "automation_consent_required"
                ),
            ),
        };
    }
    if !item.enabled {
        return ToolResult::computer_use_error(
            "menu_unavailable",
            "The menu command is disabled in this background app",
            false,
        );
    }
    unsafe {
        let app = AXUIElementCreateApplication(pid);
        if app.is_null() {
            return ToolResult::computer_use_error("app_not_running", "The app stopped", false);
        }
        let bar = copy_element_attr(app, "AXMenuBar");
        CFRelease(app as CFTypeRef);
        let Some(bar) = bar else {
            return ToolResult::computer_use_error(
                "menu_unavailable",
                "The app exposes no menu bar",
                false,
            );
        };
        let target = super::invoke_menu::resolve_exact_prefix_matching(bar, &item.path, |leaf| {
            let character = copy_string_attr(leaf, "AXMenuItemCmdChar").unwrap_or_default();
            let modifiers = copy_number_attr(leaf, "AXMenuItemCmdModifiers").unwrap_or(0.0) as i64;
            item.combo.matches(&character, modifiers)
                && copy_bool_attr(leaf, "AXEnabled") != Some(false)
        });
        CFRelease(bar as CFTypeRef);
        let target = match target {
            Ok(target) => target,
            Err(error) => return ToolResult::computer_use_error("menu_unavailable", error, false),
        };
        let _guard = crate::key_focus_guard::protect(pid);
        let result = perform_action(target, "AXPress");
        CFRelease(target as CFTypeRef);
        if result == kAXErrorSuccess {
            ToolResult::text("Sent background menu command; observe before retrying.")
                .with_structured(serde_json::json!({
                    "path":"ax","verified":false,"effect":"unverifiable",
                    "delivery_mode":"background"
                }))
        } else {
            super::ax_action_unconfirmed("AXPress", None, result)
        }
    }
}
