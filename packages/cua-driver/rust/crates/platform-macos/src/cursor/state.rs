//! Cursor configuration and runtime state.
//!
//! カーソルの設定と実行時の状態。

// 【補足】このファイルの役割:
// - エージェントが操作に使う「仮想カーソル」の設定（テーマ・表示有無など）と最後の位置を、
//   cursor_id（多くはセッション ID）ごとに保持するレジストリ（CursorRegistry）を定義する。
// - 実際の描画は同じディレクトリの overlay.rs（透明ウィンドウ）が担当し、ここは
//   「ツールが参照・更新するメタデータ置き場」に過ぎない。
// - 主な呼び出し元: tools/click.rs・tools/move_cursor.rs・tools/scroll.rs（位置更新）、
//   tools/cursor_tools.rs（有効化・スタイル設定・状態取得）、tools/mod.rs（session_end 時の削除）。
// - 同名の型が cursor-overlay クレート（crates/cursor-overlay/src/lib.rs）にもあるので混同に注意。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;

/// Per-instance cursor configuration.
///
/// インスタンスごとのカーソル設定。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CursorConfig {
    /// Session-owned cursor identifier.
    ///
    /// セッションが所有するカーソルの識別子。
    pub cursor_id: String,
    /// Installed cursor theme id.
    ///
    /// インストール済みカーソルテーマの ID。
    pub theme_id: String,
    /// Accessibility motion preference.
    ///
    /// アクセシビリティのためのアニメーション設定。
    pub reduced_motion: cursor_overlay::ReducedMotion,
    /// Whether the overlay is currently visible.
    ///
    /// 現在オーバーレイが表示されているか。
    pub enabled: bool,
}

impl Default for CursorConfig {
    fn default() -> Self {
        Self {
            cursor_id: "default".into(),
            theme_id: cursor_overlay::DEFAULT_THEME_ID.into(),
            reduced_motion: cursor_overlay::ReducedMotion::Auto,
            enabled: true,
        }
    }
}

/// Runtime position of the agent cursor.
///
/// 実行中のエージェントのカーソル位置。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CursorPosition {
    pub x: f64,
    pub y: f64,
}

/// Full state for a cursor instance.
///
/// カーソルインスタンスの全状態。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CursorState {
    pub config: CursorConfig,
    pub position: Option<CursorPosition>,
}

/// Global registry of cursor instances, keyed by `cursor_id`.
///
/// `cursor_id` をキーとする、カーソルインスタンスのグローバルレジストリ。
// 【補足】Mutex<HashMap<..>> で包むことで、複数スレッド（tokio のワーカースレッド）から
// &self 経由で安全に読み書きできる（Java の Collections.synchronizedMap に近い）。
// lock().unwrap() は「ロック保持中に別スレッドがパニックした（毒化）」場合にパニックする。
// 実際には Arc<CursorRegistry> としてツール間で共有される（tools/mod.rs の ToolState 等）。
pub struct CursorRegistry {
    inner: Mutex<HashMap<String, CursorState>>,
}

impl CursorRegistry {
    // 【補足】匿名・単発呼び出し用の "default" カーソルを最初から登録しておく。
    // このキーは remove() でも削除されない。
    pub fn new() -> Self {
        let mut map = HashMap::new();
        let default = CursorState {
            config: CursorConfig::default(),
            position: None,
        };
        map.insert("default".into(), default);
        Self {
            inner: Mutex::new(map),
        }
    }

    // 【補足】cursor_id の状態を取得し、なければ既定値で作成して登録する。
    // 戻り値はクローン（コピー）なので、呼び出し側で書き換えても登録内容は変わらない。
    // 変更を反映するには update_config() 等を呼ぶ必要がある（tools/cursor_tools.rs の使い方）。
    pub fn get_or_create(&self, cursor_id: &str) -> CursorState {
        let mut inner = self.inner.lock().unwrap();
        // Write-boundary resurrection guard: a per-session cursor keys on the
        // session_id, so an in-flight call that lands AFTER session_end (a slow
        // AX click that passed the dispatch gate, then the proxy died and the
        // reaper removed this cursor) must NOT re-create the entry the reaper
        // just cleared — it would be invisible and never reaped again.
        // `fire_session_end` marks ENDED_SESSIONS *before* fanning out to the
        // remove hook, so this check is authoritative. The seeded "default" key
        // and any explicit non-session cursor_id are never in ENDED_SESSIONS, so
        // they pass through unchanged. Return the live entry if one survives,
        // else a transient default so callers get a sane value without a write.
        // 書き込み時に終了済みカーソルの再作成を防ぐ。セッション別の
        // カーソルは session_id をキーとする。たとえば遅い AX クリックの
        // 処理中にプロキシが終了し、回収処理がカーソルを削除した場合、
        // session_end の後にそのクリックが届いても項目を作り直し
        // てはならない。作り直すと見えないまま二度と回収されない。
        // `fire_session_end` は削除フックを呼び出す**前に
        // ** ENDED_SESSIONS に記録するので、ここで確実に判定できる。
        // 初期値の「default」や明示指定されたセッション以外の cursor_id は
        // この集合に入らず、そのまま通る。項目が残っていればそれを
        // 返し、なければ一時的な既定値を返す。値は書き込まない。
        if cua_driver_core::session::is_session_ended(cursor_id) {
            return inner
                .get(cursor_id)
                .cloned()
                .unwrap_or_else(|| CursorState {
                    config: CursorConfig {
                        cursor_id: cursor_id.to_owned(),
                        ..Default::default()
                    },
                    position: None,
                });
        }
        inner
            .entry(cursor_id.to_owned())
            .or_insert_with(|| CursorState {
                config: CursorConfig {
                    cursor_id: cursor_id.to_owned(),
                    ..Default::default()
                },
                position: None,
            })
            .clone()
    }

    /// Non-creating read of a single cursor's state. Returns None when the id
    /// has no entry (used by get_agent_cursor_state to scope its result to the
    /// caller's session without materialising a phantom cursor).
    ///
    /// 項目を新たに作らず、1つのカーソルの状態を読む。指定 ID の項目が
    /// なければ None を返す。get_agent_cursor_state はこの関数を使い、
    /// 実在しないカーソルを作らず、呼び出し元のセッションに結果を限定する。
    pub fn get(&self, cursor_id: &str) -> Option<CursorState> {
        self.inner.lock().unwrap().get(cursor_id).cloned()
    }

    pub fn update_config(&self, config: CursorConfig) {
        // Write-boundary resurrection guard (see get_or_create): no-op for an
        // ended session id so a post-session_end set_config can't resurrect the
        // cursor metadata. "default" / non-session ids are never ended.
        // 終了済みセッション ID への書き込みを無視する（get_or_create を参照）。
        // session_end 後の set_config でカーソルのメタデータが復活するの
        // を防ぐ。「default」やセッション以外の ID は終了扱いにならない。
        // 【補足】空の cursor_id も無効として無視する。
        if config.cursor_id.is_empty()
            || cua_driver_core::session::is_session_ended(&config.cursor_id)
        {
            return;
        }
        let mut inner = self.inner.lock().unwrap();
        let entry = inner
            .entry(config.cursor_id.clone())
            .or_insert_with(|| CursorState {
                config: config.clone(),
                position: None,
            });
        entry.config = config;
    }

    pub fn update_position(&self, cursor_id: &str, x: f64, y: f64) {
        // Write-boundary resurrection guard (see get_or_create): no-op for an
        // ended session id so an in-flight move after session_end can't
        // re-create the cleared cursor. "default" / non-session ids never ended.
        // 終了済みセッション ID への書き込みを無視する（get_or_create を参照）。
        // 進行中の移動が session_end の後に届いても、消去済みカーソルを
        // 再作成しない。「default」やセッション以外の ID は終了扱いにならない。
        if cursor_id.is_empty() || cua_driver_core::session::is_session_ended(cursor_id) {
            return;
        }
        let mut inner = self.inner.lock().unwrap();
        // Get-or-create so a per-session cursor that moves before any explicit
        // enable/style call still shows up in get_agent_cursor_state.
        // 明示的に有効化したりスタイルを設定したりする前に移動したセッション別
        // カーソルも get_agent_cursor_state に現れるよう、必要ならここで作成する。
        let state = inner
            .entry(cursor_id.to_owned())
            .or_insert_with(|| CursorState {
                config: CursorConfig {
                    cursor_id: cursor_id.to_owned(),
                    ..Default::default()
                },
                position: None,
            });
        state.position = Some(CursorPosition { x, y });
    }

    pub fn set_enabled(&self, cursor_id: &str, enabled: bool) {
        // Write-boundary resurrection guard (see get_or_create): no-op for an
        // ended session id so a post-session_end enable/disable can't resurrect
        // the cleared cursor. "default" / non-session ids are never ended.
        // 終了済みセッション ID への書き込みを無視する（get_or_create を参照）。
        // session_end 後に有効・無効を切り替えても、消去済みカーソルを
        // 再作成しない。「default」やセッション以外の ID は終了扱いにならない。
        if cursor_id.is_empty() || cua_driver_core::session::is_session_ended(cursor_id) {
            return;
        }
        let mut inner = self.inner.lock().unwrap();
        let state = inner
            .entry(cursor_id.to_owned())
            .or_insert_with(|| CursorState {
                config: CursorConfig {
                    cursor_id: cursor_id.to_owned(),
                    ..Default::default()
                },
                position: None,
            });
        state.config.enabled = enabled;
    }

    // 【補足】登録済みの全カーソル状態のスナップショット（クローンの Vec）を返す。
    pub fn all_states(&self) -> Vec<CursorState> {
        self.inner.lock().unwrap().values().cloned().collect()
    }

    /// Remove a cursor instance's metadata (fired from the `session_end` hook
    /// when a session disconnects). The `"default"` cursor backs the
    /// anonymous / one-shot path and is never removed — guarding here AND in
    /// the overlay Remove arm keeps the backward-compatibility contract intact.
    ///
    /// カーソルインスタンスのメタデータを削除する。セッション
    /// 切断時に `session_end` フックから呼ぶ。匿名・単発呼び出し
    /// 用の `"default"` カーソルは削除してはならない。互換性を維持する
    /// ため、こことオーバーレイ側の Remove 分岐の両方で保護する。
    pub fn remove(&self, cursor_id: &str) {
        if cursor_id == "default" {
            return;
        }
        self.inner.lock().unwrap().remove(cursor_id);
    }
}

impl Default for CursorRegistry {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cua_driver_core::session::fire_session_end;

    // Each test uses a unique session id so the process-global ENDED_SESSIONS
    // set never collides across tests running in the same process.
    // 各テストで固有のセッション ID を使い、同じプロセスで実行する
    // テストが共通の ENDED_SESSIONS 集合で衝突しないようにする。

    // 【補足】このテストモジュールは「終了済みセッションのカーソルが復活しない」ガードを検証する。
    // 本物の cua_driver_core::session::fire_session_end を使い、モックは使っていない。

    #[test]
    fn ended_session_id_is_not_resurrected_by_mutators() {
        // THE FIX: mark a session ended (as fire_session_end does before the
        // reaper's remove hook runs), then drive every guarded mutator with that
        // session id. None may create an entry — proving the in-flight write
        // that lands after session_end cannot resurrect the cleared cursor.
        // 修正の確認。回収処理の削除フックを呼ぶ前の fire_session_end と
        // 同様にセッションを終了扱いにし、その ID ですべての
        // 書き込み処理を呼ぶ。どの処理も項目を作成できなければ、進行中の
        // 書き込みが session_end 後に届いても消去済みカーソルは復活しない。
        let reg = CursorRegistry::new();
        let sid = "wb-cursor-ended-A1B2C3";
        fire_session_end(sid);
        assert!(cua_driver_core::session::is_session_ended(sid));

        reg.set_enabled(sid, true);
        reg.update_position(sid, 10.0, 20.0);
        reg.update_config(CursorConfig {
            cursor_id: sid.to_owned(),
            ..Default::default()
        });
        let got = reg.get_or_create(sid);

        // get_or_create returns a transient default value, but must NOT persist.
        // get_or_create は一時的な既定値を返すが、保存してはならない。
        assert_eq!(got.config.cursor_id, sid);
        assert!(
            reg.get(sid).is_none(),
            "no entry may be created for an ended session"
        );
        assert!(
            !reg.all_states().iter().any(|s| s.config.cursor_id == sid),
            "ended session cursor must never appear in the registry"
        );
    }

    #[test]
    fn default_cursor_unaffected_by_guard() {
        // "default" is seeded and is never tombstoned — its mutators still work.
        // 「default」は初期登録され、終了扱いにならないので、その状態を更新する操作は引き続き機能する。
        let reg = CursorRegistry::new();
        assert!(!cua_driver_core::session::is_session_ended("default"));
        reg.set_enabled("default", false);
        reg.update_position("default", 1.0, 2.0);
        let s = reg.get("default").expect("default cursor always present");
        assert!(!s.config.enabled);
        assert_eq!(s.position.as_ref().map(|p| (p.x, p.y)), Some((1.0, 2.0)));
    }

    #[test]
    fn explicit_non_session_cursor_id_unaffected_by_guard() {
        // A user-supplied cursor_id that is not a session id is never in
        // ENDED_SESSIONS, so the plain is_session_ended check leaves it working.
        // ユーザー指定の cursor_id がセッション ID でなければ ENDED_SESSIONS に
        // 入ることはない。is_session_ended で調べても通常どおり利用できる。
        let reg = CursorRegistry::new();
        let cid = "wb-explicit-user-cursor-XYZ";
        assert!(!cua_driver_core::session::is_session_ended(cid));
        reg.set_enabled(cid, true);
        reg.update_position(cid, 5.0, 6.0);
        let s = reg.get(cid).expect("explicit cursor_id must materialise");
        assert!(s.config.enabled);
        assert_eq!(s.position.as_ref().map(|p| (p.x, p.y)), Some((5.0, 6.0)));
    }

    #[test]
    fn live_session_cursor_writes_still_take_effect() {
        // A live (not-ended) session id writes normally.
        // 終了していないセッション ID には通常どおり書き込める。
        let reg = CursorRegistry::new();
        let sid = "wb-cursor-live-LMNOP";
        assert!(!cua_driver_core::session::is_session_ended(sid));
        reg.set_enabled(sid, true);
        reg.update_position(sid, 7.0, 8.0);
        let s = reg.get(sid).expect("live session cursor must exist");
        assert!(s.config.enabled);
        assert_eq!(s.position.as_ref().map(|p| (p.x, p.y)), Some((7.0, 8.0)));
    }
}
