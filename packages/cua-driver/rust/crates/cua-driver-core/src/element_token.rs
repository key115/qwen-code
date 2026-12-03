//! Opaque per-snapshot element tokens (Surface 6).
//!
//! ## Why this exists
//!
//! Today consumers (Hermes wrapper, Codex, Claude Code) treat the bare
//! 1-based `element_index` returned by `get_window_state` as valid until
//! the next snapshot — but there's no formal validity contract. If
//! cua-driver ever changes its internal indexing the silent failure mode
//! is a misclick: the integer still parses, the AX path still resolves
//! *something*, and the user lands on the wrong button.
//!
//! Surface 6 adds an opaque token alongside the integer index whose
//! validity is **explicit** and **invalidated cheaply** when the next
//! snapshot supersedes the previous one for the same (pid, window_id).
//!
//! ## Token format
//!
//! Chosen for "smallest to implement", per the Surface 6 plan:
//!
//! ```text
//!   s{snapshot_id_hex}:{element_index}
//! ```
//!
//! - `snapshot_id_hex` is the complete lowercase 8-hex-char value of a
//!   process-global u32 snapshot counter (`AtomicU32`). Keeping all 32 bits
//!   prevents a live token from aliasing a newer snapshot after only 65,536
//!   calls.
//! - `element_index` is the same `usize` already returned in
//!   `structuredContent.elements[].element_index`. Keeping it in plain
//!   sight in the token means a server-side log line like
//!   `element_token=s00007a3f:42` is debug-grep-able without a side-table.
//!
//! Tokens are at least 11 chars (`"s00000001:0"`); the decimal element index
//! determines the remaining length.
//!
//! ## Validity contract
//!
//! - Native snapshots publish their ID and owned payload together in
//!   `register_snapshot_payload`. Resolution keeps that exact payload alive.
//! - A snapshot is valid until either (a) the LRU evicts it, or (b) a
//!   newer snapshot for the same `pid` pushes it past the LRU cap of
//!   [`LRU_CAP_PER_PID`].
//! - Resolving a stale token returns the explicit error string
//!   [`STALE_TOKEN_ERROR`] — consumers MUST treat that as "re-snapshot
//!   and retry", never as "click failed".
//!
//! The LRU is **per runtime and pid**, not global. Two snapshots in different
//! lanes never collide even when their numeric counters match.
//!
//! スナップショットごとに発行する、内部形式に依存せず利用できる要素トークン（Surface 6）。
//!
//! ## 導入の背景
//!
//! 現在、Hermes ラッパー、Codex、Claude Code は、
//! `get_window_state` が返す 1 始まりの `element_index` を
//! 次のスナップショットまで有効とみなす。有効期間の
//! 正式な取り決めはなく、cua-driver が内部の添字を
//! 変えても、整数も AX パスも解決できるため、
//! 誤って別のボタンをクリックしてしまう。
//!
//! Surface 6 では整数の添字とともに、不透明なトークンを返す。
//! **有効期間が明確**で、同じ (pid, window_id) の次のスナップショットが
//! 前のものを置き換えた時点で、**低コストで失効**させられる。
//!
//! ## トークンの形式
//!
//! Surface 6 の計画に従い、実装が最も簡単な形式を採用した。
//!
//! - `snapshot_id_hex` はプロセス全体の u32 スナップショットカウンター
//! （`AtomicU32`）を小文字の16進数8桁で表す。32 ビットすべてを
//! 保持するため、わずか 65,536 回の呼び出しで有効なトークンが
//! 新しいスナップショットと衝突することはない。
//! - `element_index` は `structuredContent.elements[].element_index` が
//! 返しているものと同じ `usize` である。トークンから添字を
//! そのまま読み取れるので、`element_token=s00007a3f:42` の
//! ようなサーバーログを対応表なしで grep できる。
//!
//! トークンは最短で11文字（`"s00000001:0"`）。残りの
//! 長さは、要素の添字を10進数で表したときの桁数で決まる。
//!
//! ## 有効期間の取り決め
//!
//! - ネイティブのスナップショットは、`register_snapshot_payload` で ID と自身が所有する
//! ペイロードを同時に公開する。トークンを解決すると、そのペイロード自体が保持される。
//! - スナップショットは、LRU から追い出されるか、
//! 同じ `pid` の新しいスナップショットが加わって LRU の
//! 上限 [`LRU_CAP_PER_PID`] から外れるまで有効。
//! - 失効したトークンを解決すると、エラー文字列 [`STALE_TOKEN_ERROR`] が
//! 返る。利用側はこのエラーを受けたらスナップショットを取り直し
//! て再試行する必要がある。クリックの失敗として扱ってはならない。
//!
//! LRU は**ランタイムと PID の組ごと**に独立している。別の
//! 区画のスナップショットはカウンターの値が同じでも衝突しない。

// 【補足】このファイルの役割: UI 要素を指す「要素トークン（element_token）」の発行・検証を行うレジストリ。
// 背景: エージェントは get_window_state でウィンドウ内の操作可能な要素一覧（番号付き）を受け取り、
// その番号で click などを指示する。しかし画面は刻々と変わるので、古い番号のまま操作すると
// 別のボタンを押してしまう。そこで「どのスナップショット（観測時点）の何番か」を
// トークン `s{ID 8 桁の16進}:{添字}` に埋め込み、古いスナップショットなら明示的にエラーにする。
// - 登録側: 各 OS の get_window_state / 要素キャッシュ（platform-macos/src/ax/cache.rs、
//   platform-linux/src/atspi/cache.rs など）が global().register_snapshot_*() を呼ぶ。
// - 解決側: click などの要素操作ツールが resolve_element_args() で引数を検証する
//   （platform-macos/src/tools/click.rs、platform-linux/src/tools/impl_.rs など）。
// - データは「(ランタイムのスコープ, pid) → スナップショットのリスト（LRU）」で Mutex に守られて保持される。

use std::any::Any;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::OnceLock;
use std::sync::{Arc, Mutex};

/// LRU cap of valid snapshots retained per pid. Only the newest snapshot for
/// each `(pid, window_id)` remains valid; the cap bounds snapshots retained for
/// other windows owned by the same process.
///
/// Chosen at 8: enough for an agent that re-snapshots once per turn over
/// a multi-window session (open Slack, open Safari, swap to Cursor, …)
/// before recycling; small enough that memory pressure is irrelevant.
/// Matches the "e.g. 8 most recent" suggestion in the Surface 6 plan.
///
/// PID ごとに LRU に保持する有効なスナップショットの上限。
/// 各 `(pid, window_id)` で有効なのは最新のものだけであり、同じプロセスが
/// 所有するほかのウィンドウのスナップショットもこの上限に含める。
///
/// 上限の 8 は、エージェントが複数のウィンドウ（Slack、
/// Safari、Cursor など）を行き来して毎ターン撮り直しても
/// すぐには追い出されず、メモリを圧迫しない値として選んだ。
/// Surface 6 計画の「たとえば最新の8件」という提案に沿う。
pub const LRU_CAP_PER_PID: usize = 8;

/// Sentinel string returned by [`TokenRegistry::resolve`] when the token
/// parses but the snapshot it references has been invalidated. Consumers
/// (Hermes/Codex/Claude Code) MUST surface this as a re-snapshot-and-retry
/// signal, not a silent misclick.
///
/// トークンの形式は正しくても参照先が失効している場合に、
/// [`TokenRegistry::resolve`] が返す識別用の文字列。Hermes、
/// Codex、Claude Code はこれを利用側に伝え、スナップショットの
/// 再取得と再試行を促す必要がある。失効を見逃すと誤クリックになる。
pub const STALE_TOKEN_ERROR: &str =
    "element_token is stale; call get_window_state again to refresh";

/// One valid snapshot retained in the per-pid LRU.
///
/// PID ごとの LRU に保持する、有効なスナップショット1件。
// 【補足】element_indices が Some のときは「実在する添字の集合」で範囲判定し、None のときは 0..element_count で判定する。
// binding は観測時点の OS ネイティブなデータ（payload）、owner_session はそのスナップショットを作ったセッション ID。
#[derive(Debug, Clone)]
struct SnapshotEntry {
    /// Monotonic, process-global id assigned by [`mint_snapshot_id`].
    ///
    /// [`mint_snapshot_id`] が発行する、プロセス全体で単調に増加する ID。
    snapshot_id: u32,
    /// The window the snapshot was taken against. Resolution returns
    /// this so tools can verify the caller's `window_id` arg matches —
    /// a token-only call doesn't have to pass window_id at all.
    ///
    /// スナップショットを取得したウィンドウ。解決時にこれを返すので、
    /// ツールは呼び出し元の `window_id` 引数との一致を検証できる。
    /// トークンだけを使うときは window_id を省略できる。
    window_id: u32,
    element_count: usize,
    /// Linux window captures retain application-wide indices, including gaps.
    ///
    /// Linux のウィンドウキャプチャーは、途中の欠番も含めてアプリケーション全体の添字を保持する。
    element_indices: Option<HashSet<usize>>,
    binding: Option<SnapshotBinding>,
    owner_session: Option<String>,
}

/// An immutable native snapshot retained at the token-resolution boundary.
/// Type erasure keeps the core independent of platform native handle types.
///
/// トークンの解決時に保持する、不変のネイティブスナップショット。型を
/// 消去し、コアがプラットフォーム固有のハンドル型に依存しないようにする。
#[derive(Clone)]
pub struct SnapshotBinding {
    pid: i32,
    window_id: u32,
    payload: Arc<dyn Any + Send + Sync>,
}

impl std::fmt::Debug for SnapshotBinding {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SnapshotBinding")
            .field("pid", &self.pid)
            .field("window_id", &self.window_id)
            .finish_non_exhaustive()
    }
}

impl SnapshotBinding {
    // 【補足】保持しているペイロードを型 S として読み出す。pid / window_id が一致しない、または型が違えば None。
    // `Arc<dyn Any>` は「型を消した共有ポインタ」で、downcast_ref で元の型に戻す（Java の Object を instanceof + キャストするのに近い）。
    // こうすることで core クレートが macOS / Windows / Linux 固有の型を知らずに済む。
    pub fn with_payload<S: Any, R>(
        &self,
        pid: i32,
        window_id: u32,
        read: impl FnOnce(&S) -> R,
    ) -> Option<R> {
        if self.pid != pid || self.window_id != window_id {
            return None;
        }
        self.payload.downcast_ref::<S>().map(read)
    }
}

/// Process-global token registry. Thread-safe; tools resolve from any
/// task via the shared [`global`] accessor.
///
/// The data model is a `HashMap<pid, Vec<SnapshotEntry>>` where each
/// pid's vec is the LRU (newest at the back). Vec instead of VecDeque
/// because the cap is tiny (8) and walks are linear either way.
///
/// プロセス全体のトークンレジストリ。スレッドセーフで、ツールはどの
/// タスクからでも共通のアクセサー [`global`] を介して解決できる。
///
/// データ構造は `HashMap<pid, Vec<SnapshotEntry>>`。PID ごと
/// の Vec が LRU で、最新項目を末尾に置く。上限が 8 と小さく、
/// 走査はどちらでも線形なので VecDeque の代わりに Vec を使う。
// 【補足】キーの String は「ランタイムのスコープ」（同じプロセス内の別ランタイム／世代を区別する名前。
// 未設定なら "legacy"）。Mutex で包んでいるので、複数スレッドから同時に呼ばれても安全。
pub struct TokenRegistry {
    by_runtime_and_pid: Mutex<HashMap<(String, i32), Vec<SnapshotEntry>>>,
}

impl TokenRegistry {
    fn new() -> Self {
        Self {
            by_runtime_and_pid: Mutex::new(HashMap::new()),
        }
    }

    /// Record a fresh snapshot for `pid` / `window_id`. Returns the
    /// minted snapshot id so the caller can embed it in the per-element
    /// token strings emitted alongside `element_index` in the structured
    /// `elements` array.
    ///
    /// `element_count` is the number of actionable elements in the
    /// snapshot (the count of nodes that received an `element_index`).
    /// Used for up-front range checks on `resolve`.
    ///
    /// Side effect: if this pid already has [`LRU_CAP_PER_PID`] snapshots
    /// in its lane, the oldest is evicted and any token that referenced
    /// it becomes stale — that's the contract.
    ///
    /// `pid` と `window_id` の新しいスナップショットを
    /// 登録する。発行した ID を返すので、呼び出し元は
    /// 構造化された `elements` 配列内で、`element_index` と
    /// 一緒に返す各要素のトークン文字列にこの ID を含められる。
    ///
    /// `element_count` はスナップショット内の操作可能な要素の
    /// 数（`element_index` を割り当てたノードの数）。
    /// `resolve` で添字の範囲を先に調べるために使う。
    ///
    /// この PID の区画にすでに [`LRU_CAP_PER_PID`] 件ある場合、
    /// 最も古いスナップショットを追い出し、それを参照する
    /// トークンをすべて失効させるのが登録時の取り決め。
    pub fn register_snapshot(&self, pid: i32, window_id: u32, element_count: usize) -> u32 {
        self.register(pid, window_id, element_count, None, None, None)
    }

    // 【補足】添字に欠番がある（Linux など）場合用。実在する添字の集合を登録する。
    pub fn register_snapshot_indices(
        &self,
        pid: i32,
        window_id: u32,
        indices: impl IntoIterator<Item = usize>,
    ) -> u32 {
        let indices: HashSet<usize> = indices.into_iter().collect();
        self.register(pid, window_id, indices.len(), Some(indices), None, None)
    }

    // 【補足】観測時点のネイティブデータ（payload）も一緒に登録する版。解決時に SnapshotBinding として受け取れる。
    pub fn register_snapshot_payload<S: Any + Send + Sync>(
        &self,
        pid: i32,
        window_id: u32,
        indices: impl IntoIterator<Item = usize>,
        payload: Arc<S>,
    ) -> u32 {
        self.register_snapshot_payload_for_session(pid, window_id, indices, payload, None)
    }

    // 【補足】さらに所有セッションを記録する版。セッション終了時に clear_session() でまとめて消せる。
    // 呼び出し元の例: platform-macos/src/ax/cache.rs。
    pub fn register_snapshot_payload_for_session<S: Any + Send + Sync>(
        &self,
        pid: i32,
        window_id: u32,
        indices: impl IntoIterator<Item = usize>,
        payload: Arc<S>,
        owner_session: Option<&str>,
    ) -> u32 {
        let indices: HashSet<usize> = indices.into_iter().collect();
        self.register(
            pid,
            window_id,
            indices.len(),
            Some(indices),
            Some(SnapshotBinding {
                pid,
                window_id,
                payload,
            }),
            owner_session.map(str::to_owned),
        )
    }

    // 【補足】登録処理の本体。手順:
    // 1. 新しいスナップショット ID を発行する。
    // 2. 同じウィンドウの古いスナップショットを削除する（＝古いトークンは即座に失効）。
    // 3. 末尾に新しいエントリを追加し、LRU 上限を超えた分を先頭（最も古いもの）から捨てる。
    // `lock().unwrap()` は Mutex のロックを取る処理。別スレッドが panic してロックが壊れていたら panic する。
    fn register(
        &self,
        pid: i32,
        window_id: u32,
        element_count: usize,
        element_indices: Option<HashSet<usize>>,
        binding: Option<SnapshotBinding>,
        owner_session: Option<String>,
    ) -> u32 {
        // Keep the full 32-bit counter. Truncating to 16 bits repeats an id
        // every 65,536 process-global snapshots. A long-lived daemon can then
        // mint an id that still exists in another runtime/pid lane, allowing a
        // stale token to resolve to the wrong snapshot instead of failing.
        // カウンターは 32 ビットすべてを保持する。16 ビットに切り詰めると
        // プロセス全体で 65,536 回ごとに ID が繰り返される。長時間稼働する
        // デーモンでは、別のランタイムや PID の区画に残る ID を再発行し、
        // 失効したトークンを誤ったスナップショットに解決するおそれがある。
        let id = mint_snapshot_id();
        let runtime_scope = current_runtime_scope();
        let mut entries = self.by_runtime_and_pid.lock().unwrap();
        let lane = entries.entry((runtime_scope, pid)).or_default();
        // Publication invalidates future resolutions of the preceding window
        // snapshot. Already-resolved actions retain their original payload.
        // 新しいスナップショットを公開すると、そのウィンドウの直前のスナップショットを
        // 新たに解決することはできなくなる。解決済みの操作は元のペイロードを保持する。
        lane.retain(|entry| entry.window_id != window_id);
        lane.push(SnapshotEntry {
            snapshot_id: id,
            window_id,
            element_count,
            element_indices,
            binding,
            owner_session,
        });
        // Evict oldest. The loop guards against pre-existing over-cap
        // state from a previous version of the binary; in steady state
        // this fires exactly once per call.
        // 古い順に追い出す。旧バージョンから上限超過の
        // 状態を引き継いだ場合にも対応するためループにし
        // ている。通常は呼び出しごとに1回だけ実行する。
        while lane.len() > LRU_CAP_PER_PID {
            lane.remove(0);
        }
        id
    }

    /// Resolve `token` against the LRU for `pid`. On success returns
    /// `(window_id, element_index)` — the same pair the caller would
    /// have passed as `(window_id, element_index)` integers. On failure
    /// returns one of:
    ///
    /// - `"element_token has invalid format"` — couldn't parse the
    ///   `s{hex}:{idx}` shape.
    /// - [`STALE_TOKEN_ERROR`] — parsed, but the snapshot id is no
    ///   longer in the pid's LRU (either evicted or never registered).
    /// - `"element_token element_index out of range"` — the index in
    ///   the token is past the max recorded for the snapshot.
    ///
    /// `pid` の LRU で `token` を解決する。
    /// 成功時は `(window_id, element_index)` を返す。これは
    /// 呼び出し元が整数で指定する `(window_id, element_index)` と
    /// 同じ組である。失敗時に返すエラーは次のいずれか。
    ///
    /// - `"element_token has invalid format"` は、
    /// `s{hex}:{idx}` の形式として解析できなかったことを示す。
    /// - [`STALE_TOKEN_ERROR`] は、形式は正しいが、スナップショット ID が PID の LRU に
    /// 存在しないことを示す。追い出された場合と、一度も登録されていない場合がある。
    /// - `"element_token element_index out of range"` は、トークン内の
    /// 添字が、スナップショットに記録された上限を超えていることを示す。
    pub fn resolve(&self, pid: i32, token: &str) -> Result<(u32, usize), String> {
        self.resolve_bound(pid, token)
            .map(|(window, index, _)| (window, index))
    }

    // 【補足】resolve の詳細版。ネイティブデータ（SnapshotBinding）も返す。
    // 現在のランタイムの区画に見つからず、別ランタイムには同じ ID がある場合は、
    // 単なる失効ではなく「別世代のトークン」として区別したエラーにする（原因調査をしやすくするため）。
    // `?` は Err なら即 return する演算子、`ok_or_else` は Option を Result に変換する。
    pub fn resolve_bound(
        &self,
        pid: i32,
        token: &str,
    ) -> Result<(u32, usize, Option<SnapshotBinding>), String> {
        let (sid, idx) =
            parse_token(token).ok_or_else(|| "element_token has invalid format".to_string())?;
        let runtime_scope = current_runtime_scope();
        let entries = self.by_runtime_and_pid.lock().unwrap();
        let belongs_to_another_runtime = || {
            entries.iter().any(|((scope, entry_pid), snapshots)| {
                scope != &runtime_scope
                    && *entry_pid == pid
                    && snapshots.iter().any(|entry| entry.snapshot_id == sid)
            })
        };
        let lane = entries.get(&(runtime_scope.clone(), pid)).ok_or_else(|| {
            if belongs_to_another_runtime() {
                "element_token belongs to another runtime generation".to_owned()
            } else {
                STALE_TOKEN_ERROR.to_owned()
            }
        })?;
        let entry = lane.iter().find(|e| e.snapshot_id == sid).ok_or_else(|| {
            if belongs_to_another_runtime() {
                "element_token belongs to another runtime generation".to_owned()
            } else {
                STALE_TOKEN_ERROR.to_owned()
            }
        })?;
        if !entry
            .element_indices
            .as_ref()
            .map_or(idx < entry.element_count, |indices| indices.contains(&idx))
        {
            return Err(format!(
                "element_token element_index {idx} out of range (snapshot had {} elements)",
                entry.element_count
            ));
        }
        Ok((entry.window_id, idx, entry.binding.clone()))
    }

    // 【補足】指定セッションが登録したスナップショットをすべて削除し、削除件数を返す。
    pub fn clear_session(&self, session_id: &str) -> usize {
        let mut entries = self.by_runtime_and_pid.lock().unwrap();
        let before = entries.values().map(Vec::len).sum::<usize>();
        entries.retain(|_, snapshots| {
            snapshots.retain(|entry| entry.owner_session.as_deref() != Some(session_id));
            !snapshots.is_empty()
        });
        before - entries.values().map(Vec::len).sum::<usize>()
    }

    // 【補足】指定したランタイムのスコープの区画をまるごと削除し、削除した区画数を返す。
    pub fn clear_runtime_scope(&self, runtime_scope: &str) -> usize {
        let mut entries = self.by_runtime_and_pid.lock().unwrap();
        let before = entries.len();
        entries.retain(|(scope, _), _| scope != runtime_scope);
        before - entries.len()
    }

    /// Invalidate every snapshot owned by a process across runtime lanes.
    /// Platform target-lifecycle watchers call this only after the process is
    /// confirmed exited, so PID-wide cleanup cannot revoke a live peer.
    ///
    /// すべてのランタイムの区画から、このプロセスが所有するスナップショットを
    /// 失効させる。プラットフォームの監視処理はプロセスの終了を確認して
    /// から呼ぶので、PID 全体の掃除で稼働中の対象を失効させることはない。
    pub fn clear_pid(&self, pid: i32) -> usize {
        let mut entries = self.by_runtime_and_pid.lock().unwrap();
        let before = entries.len();
        entries.retain(|(_, entry_pid), _| *entry_pid != pid);
        before - entries.len()
    }

    /// Invalidate one observation target in the calling runtime only. A failed
    /// observation is not proof that another runtime's target has disappeared.
    ///
    /// 呼び出したランタイム内だけで、観測対象を1つ失効させる。
    /// ある観測が失敗しても、別のランタイムの対象まで消えたとは限らない。
    pub fn clear_current_target(&self, pid: i32, window_id: u32) -> usize {
        let mut entries = self.by_runtime_and_pid.lock().unwrap();
        let Some(snapshots) = entries.get_mut(&(current_runtime_scope(), pid)) else {
            return 0;
        };
        let before = snapshots.len();
        snapshots.retain(|entry| entry.window_id != window_id);
        before - snapshots.len()
    }

    /// Invalidate snapshots for one exact process/window target across runtime
    /// lanes while preserving snapshots for the process's other live windows.
    ///
    /// ランタイムの区画をまたいで、指定したプロセスとウィンドウの組の
    /// スナップショットを失効させる。同じプロセスのほかの稼働中ウィンドウは保持する。
    pub fn clear_target(&self, pid: i32, window_id: u32) -> usize {
        let mut entries = self.by_runtime_and_pid.lock().unwrap();
        let before = entries.values().map(Vec::len).sum::<usize>();
        entries.retain(|(_, entry_pid), snapshots| {
            if *entry_pid == pid {
                snapshots.retain(|entry| entry.window_id != window_id);
            }
            !snapshots.is_empty()
        });
        before - entries.values().map(Vec::len).sum::<usize>()
    }

    /// Build the canonical token string for `snapshot_id` / `element_index`.
    /// Pure helper, mirrors [`format_token`] but lives on the registry so
    /// callers don't have to import the free function.
    ///
    /// `snapshot_id` と `element_index` から標準のトークン文字列を作る。
    /// 副作用のない [`format_token`] と同じ処理をレジストリからも
    /// 利用でき、呼び出し元で単独の関数をインポートする必要がない。
    #[allow(dead_code)]
    pub fn format(snapshot_id: u32, element_index: usize) -> String {
        format_token(snapshot_id, element_index)
    }

    /// Test-only: snapshot count for a pid. Used by the LRU-eviction
    /// unit test to assert the cap was honoured.
    ///
    /// テスト専用。指定 PID のスナップショット数を返す。
    /// LRU が上限を守ることを追い出しの単体テストで確かめる。
    #[cfg(test)]
    fn snapshot_count(&self, pid: i32) -> usize {
        self.by_runtime_and_pid
            .lock()
            .unwrap()
            .iter()
            .filter(|((_, entry_pid), _)| *entry_pid == pid)
            .map(|(_, entries)| entries.len())
            .sum()
    }

    /// Test-only: clear all state. Lets parallel unit tests start clean
    /// without relying on the global counter being at a specific value.
    ///
    /// テスト専用。状態をすべて消去する。並列に実行する単体テストが、
    /// グローバルカウンターの値を仮定せずに初期状態から開始できる。
    #[cfg(test)]
    fn clear(&self) {
        self.by_runtime_and_pid.lock().unwrap().clear();
    }
}

// 【補足】現在処理中のツール呼び出しが属するランタイムのスコープ名を取得する（crate::tool で管理）。
fn current_runtime_scope() -> String {
    crate::tool::current_dispatch_runtime_scope().unwrap_or_else(|| "legacy".to_owned())
}

impl Default for TokenRegistry {
    fn default() -> Self {
        Self::new()
    }
}

/// Process-global counter for snapshot ids. Monotonically increasing —
/// even after eviction we never reuse an id during the process lifetime
/// (u32 wraps after 4 billion calls, well past any realistic agent run).
///
/// プロセス全体で共有する、スナップショット ID の単調増加カウンター。
/// 追い出した ID も再利用しない。u32 が一周するのは約40億回の
/// 呼び出し後で、実際のエージェントの稼働回数を大きく上回る。
static SNAPSHOT_COUNTER: AtomicU32 = AtomicU32::new(1);

/// Mint a fresh snapshot id. `1`-based so `"s00000000:..."` is never a
/// legitimate token — makes "uninitialised default" bugs in client code
/// pop on the first call instead of accidentally aliasing a real
/// snapshot.
///
/// 新しいスナップショット ID を発行する。`1` から
/// 始めるため `"s00000000:..."` は有効にならない。
/// クライアントが誤って未初期化時の既定値を使った場合、実在する
/// スナップショットを指さず、最初の呼び出しで誤りが分かる。
fn mint_snapshot_id() -> u32 {
    // `Relaxed` is fine: the only invariant we need is uniqueness of the
    // returned value, which `fetch_add` provides on its own. No happens-
    // before edge with the Mutex below — the lock provides that.
    // 必要なのは返す値の一意性だけで、`fetch_add` 単独で
    // 保証できるため `Relaxed` でよい。後続の Mutex と
    // の happens-before 関係はロック自体が保証する。
    SNAPSHOT_COUNTER.fetch_add(1, Ordering::Relaxed)
}

/// Format `(snapshot_id, element_index)` as the canonical token string.
/// 4-hex-char snapshot prefix means tokens stay under 12 chars even
/// with 4-digit indices.
///
/// Snapshot ids are carried at full 32-bit width. The prefix is 8 hex
/// chars, so a token reads `s0a1b2c3d:12` — still inside Surface 6's
/// stated 8-16 character budget and still greppable in logs without a
/// side table. The registry treats the `(pid, snapshot_id)` pair as the
/// lookup key, so a same-bits collision across pids never aliases.
///
/// `(snapshot_id, element_index)` を標準の
/// トークン文字列に変換する。接頭辞が16進数4桁なら、
/// 添字が4桁でもトークンは12文字未満に収まる。
///
/// スナップショット ID は全 32 ビットを保持する。
/// 16進数8桁の接頭辞を持つ `s0a1b2c3d:12` は、
/// Surface 6 の規定（8～16文字）に収まり、対応表なしで
/// ログを検索できる。レジストリは `(pid, snapshot_id)` を
/// キーにするため、別 PID の ID が同じ値でも取り違えない。
// 【注意: 実装との差異】上の英語コメント冒頭の「16進数4桁の接頭辞」は旧仕様の記述で、
// 現在の実装は `{snapshot_id:08x}` により 8 桁で出力する（2 段落目の説明が現行仕様）。
pub fn format_token(snapshot_id: u32, element_index: usize) -> String {
    format!("s{snapshot_id:08x}:{element_index}")
}

/// Parse a canonical token string into `(snapshot_id, element_index)`.
/// Returns `None` on any shape error (unknown prefix, missing colon,
/// non-hex, non-decimal). The token strings are produced by
/// [`format_token`] only — consumers MUST treat the format as opaque
/// and never construct one by hand.
///
/// 標準のトークン文字列を `(snapshot_id, element_index)` に
/// 分解する。接頭辞が不明、コロンがない、16進数や10進数が
/// 不正など、形式に誤りがあれば `None` を返す。
/// トークンを作るのは [`format_token`] のみで、利用側は
/// 形式に依存したり手動で組み立てたりしてはならない。
// 【補足】例: "s0000002a:7" → Some((0x2a, 7))。16 進部分が厳密に 8 桁でなければ None。
fn parse_token(token: &str) -> Option<(u32, usize)> {
    let body = token.strip_prefix('s')?;
    let (hex, idx) = body.split_once(':')?;
    if hex.len() != 8 {
        return None;
    }
    let sid = u32::from_str_radix(hex, 16).ok()?;
    let idx = idx.parse::<usize>().ok()?;
    Some((sid, idx))
}

// 【補足】snapshot_id 引数（例: "s0000002a"、添字なし）を数値 ID に変換する。
fn parse_snapshot_handle(snapshot_id: &str) -> Option<u32> {
    let hex = snapshot_id.strip_prefix('s')?;
    if hex.len() != 8 || hex.contains(':') {
        return None;
    }
    u32::from_str_radix(hex, 16).ok()
}

/// Process-global handle to the token registry. Used by every platform's
/// `get_window_state` (to register a fresh snapshot) and every element-
/// targeting tool (to resolve a passed-in token).
///
/// プロセス全体で共有するトークンレジストリのハンドル。
/// 各プラットフォームの `get_window_state` が新しいスナップショットを
/// 登録し、要素を対象とするツールが渡されたトークンを解決する。
pub fn global() -> &'static TokenRegistry {
    static REG: OnceLock<TokenRegistry> = OnceLock::new();
    REG.get_or_init(TokenRegistry::new)
}

/// Build an `(snapshot_id, element_index)` token by minting both halves
/// from the current globals. Convenience for the per-platform
/// `build_elements_array` paths that already iterate over actionable
/// nodes and want a token per row.
///
/// `snapshot_id` is the value returned by [`TokenRegistry::register_snapshot`]
/// for the current `get_window_state` call. Pass the same id for every
/// element in one snapshot — the token registry already tracks them as
/// a group keyed by that id.
///
/// 現在のグローバル状態から両方の値を取得し、
/// `(snapshot_id, element_index)` のトークンを組み立てる。
/// プラットフォームごとの `build_elements_array` で
/// 操作可能なノードを走査し、各行のトークンを作るための補助関数。
///
/// `snapshot_id` は、現在の `get_window_state` の呼び出し
/// に対して [`TokenRegistry::register_snapshot`] が返した値。
/// 同じスナップショットのすべての要素に同じ ID を渡す。
/// レジストリはその ID をキーに要素をまとめて管理する。
pub fn token_for(snapshot_id: u32, element_index: usize) -> String {
    format_token(snapshot_id, element_index)
}

/// Result of validating an `element_token` or snapshot-bound `element_index`
/// on a tool call's args. Returned by [`resolve_element_args`].
///
/// ツール引数の `element_token` またはスナップショットに結び付いた
/// `element_index` を検証した結果。[`resolve_element_args`] が返す。
#[derive(Debug, Clone)]
pub enum ResolvedElement {
    /// Neither `element_token` nor `element_index` was supplied — the
    /// tool should fall through to its non-element addressing mode
    /// (typically pixel `x, y`) or error.
    ///
    /// `element_token` と `element_index` のどちらも
    /// 指定されていない。ツールは要素以外の指定方法（通常は
    /// ピクセル座標 `x, y`）に進むか、エラーを返す。
    None,
    /// Resolved to `(window_id, element_index)`. Element targets always resolve
    /// through the snapshot registry, so `window_id` is always present. The
    /// optional shape remains temporarily to avoid duplicating tool plumbing.
    ///
    /// `(window_id, element_index)` に解決できた。要素を指定した場合は
    /// 必ずスナップショットレジストリを経由するため、`window_id` は常に存在する。
    /// ツール側の共通処理が重複しないよう、型は当面オプショナルのままにする。
    Element {
        window_id: Option<u32>,
        element_index: usize,
        /// True when the caller supplied a token and we resolved
        /// through the registry — informational, used by tools that
        /// want to log "via token" in the success summary.
        ///
        /// 呼び出し元がトークンを渡し、レジストリで
        /// 解決した場合に真。成功時のログに
        /// 「via token」と記録したいツール向けの情報。
        via_token: bool,
        binding: Option<SnapshotBinding>,
    },
}

impl ResolvedElement {
    pub fn binding(&self) -> Option<SnapshotBinding> {
        match self {
            Self::Element { binding, .. } => binding.clone(),
            Self::None => None,
        }
    }
}

/// Validate tool args that accept `element_index`, `snapshot_id`, and
/// `element_token`. Returns either a structured refusal or the resolved
/// `(window_id, element_index)` pair.
///
/// Rule:
/// - **Neither**: returns [`ResolvedElement::None`]. The tool decides
///   whether to error or fall through to a pixel path.
/// - **Only `element_index`**: refuses with `snapshot_id_required`.
/// - **`element_index` + `snapshot_id`**: resolves that exact registered
///   snapshot and fails closed if it is stale.
/// - **Only `element_token`**: resolves through the registry. On stale
///   or malformed token, returns an error. On success returns
///   `Element { window_id: Some(<from snapshot>), element_index, via_token: true }`.
/// - **Token plus other target fields**: every supplied field must identify the
///   same snapshot, window, and element. A conflict fails closed.
///
/// `args_window_id` is the `window_id` arg the caller already pulled
/// off the JSON via the existing `args.opt_u64("window_id")`. Passing
/// it in here lets the helper keep that lookup in one place per tool
/// rather than duplicating it.
///
/// `element_index`、`snapshot_id`、`element_token` を
/// 受け取るツールの引数を検証し、構造化された拒否理由か、
/// 解決した `(window_id, element_index)` を返す。
///
/// 適用する規則
/// - **両方省略**した場合は [`ResolvedElement::None`] を返す。
/// エラーにするか、ピクセル座標の処理に進むかはツールが決める。
/// - **`element_index` のみ**の場合は `snapshot_id_required` で拒否する。
/// - **`element_index` と `snapshot_id`** を指定した場合は、その
/// 登録済みスナップショットを解決する。すでに失効していれば操作を拒否する。
/// - **`element_token` のみ**の場合はレジストリで解決する。
/// 失効しているか形式が不正ならエラー、成功時は
/// `Element { window_id: Some(<from snapshot>), element_index, via_token: true }` を返す。
/// - **トークンとほかの対象指定を併用**する場合、指定されたすべてのフィールドが
/// 同じスナップショット、ウィンドウ、要素を指す必要がある。食い違いがあれば操作を拒否する。
///
/// `args_window_id` は呼び出し元が
/// 既存の `args.opt_u64("window_id")` で JSON から
/// 取り出した `window_id` 引数。その値を渡せば、
/// 各ツールで値を取り出す処理を1か所にまとめられる。
// 【補足】`match (a, b, c)` で 3 つの引数の有無の組み合わせごとに分岐している。
// resolve_token クロージャは、通常のトークンと「リビジョントークン」
// （crate::observation_revision が発行する別形式のトークン）の両方を受け付け、
// 失敗理由に応じて stale_element_token / generation_mismatch / invalid_element_token の拒否コードを付ける。
// 拒否は ToolResult::error に構造化データ {status:"refused", refusal:{code, message}} を付けて返す。
pub fn resolve_element_args(
    pid: i32,
    args_element_index: Option<usize>,
    args_element_token: Option<&str>,
    args_snapshot_id: Option<&str>,
    args_window_id: Option<u32>,
    tool_name: &str,
) -> Result<ResolvedElement, crate::protocol::ToolResult> {
    let refusal = |code: &str, message: String| {
        crate::protocol::ToolResult::error(message.clone()).with_structured(serde_json::json!({
            "status": "refused",
            "refusal": { "code": code, "message": message }
        }))
    };
    let resolve_token = |tok: &str| {
        if crate::observation_revision::is_revision_token(tok) {
            let (window_id, element_index, snapshot_id) =
                crate::observation_revision::revision_tokens()
                    .resolve_current(pid, tok)
                    .map_err(|error| refusal(error.code(), error.to_string()))?;
            let snapshot_token = token_for(snapshot_id, element_index);
            let (snapshot_window_id, snapshot_element_index, binding) = global()
                .resolve_bound(pid, &snapshot_token)
                .map_err(|message| refusal("stale_element_token", message))?;
            if snapshot_window_id != window_id || snapshot_element_index != element_index {
                return Err(refusal(
                    "stale_element_token",
                    "revision element_token no longer matches the current platform snapshot"
                        .to_owned(),
                ));
            }
            return Ok((window_id, element_index, binding));
        }
        let (wid, idx, binding) = global().resolve_bound(pid, tok).map_err(|message| {
            let code = if message.contains("another runtime generation") {
                "generation_mismatch"
            } else if message == STALE_TOKEN_ERROR {
                "stale_element_token"
            } else {
                "invalid_element_token"
            };
            refusal(code, message)
        })?;
        Ok::<_, crate::protocol::ToolResult>((wid, idx, binding))
    };

    match (args_element_index, args_element_token, args_snapshot_id) {
        (None, None, None) => Ok(ResolvedElement::None),
        (None, None, Some(_)) => Err(refusal(
            "element_index_required",
            format!("{tool_name}: snapshot_id requires element_index"),
        )),
        (Some(_), None, None) => Err(refusal(
            "snapshot_id_required",
            format!(
                "{tool_name}: bare element_index is not accepted in Qwen Cua Driver 0.17; pass element_token or snapshot_id with element_index"
            ),
        )),
        (Some(idx), None, Some(snapshot_handle)) => {
            let snapshot_id = parse_snapshot_handle(snapshot_handle).ok_or_else(|| {
                refusal(
                    "invalid_snapshot_id",
                    format!("{tool_name}: snapshot_id has invalid format"),
                )
            })?;
            let token = format_token(snapshot_id, idx);
            let (wid, resolved_idx, binding) = resolve_token(&token)?;
            if args_window_id.is_some_and(|arg_wid| arg_wid != wid) {
                return Err(refusal(
                    "conflicting_element_target",
                    format!(
                        "{tool_name}: snapshot belongs to window_id {wid}, not {}",
                        args_window_id.unwrap()
                    ),
                ));
            }
            Ok(ResolvedElement::Element {
                window_id: Some(wid),
                element_index: resolved_idx,
                via_token: false,
                binding,
            })
        }
        (idx_opt, Some(tok), snapshot_opt) => {
            let (wid, idx, binding) = resolve_token(tok)?;
            if idx_opt.is_some_and(|arg_idx| arg_idx != idx)
                || args_window_id.is_some_and(|arg_wid| arg_wid != wid)
                || snapshot_opt.is_some_and(|handle| {
                    parse_snapshot_handle(handle)
                        != parse_token(tok).map(|(snapshot_id, _)| snapshot_id)
                })
            {
                return Err(refusal(
                    "conflicting_element_target",
                    format!(
                        "{tool_name}: element_token conflicts with element_index, snapshot_id, or window_id"
                    ),
                ));
            }
            Ok(ResolvedElement::Element {
                window_id: Some(wid),
                element_index: idx,
                via_token: true,
                binding,
            })
        }
    }
}

// ── Tests ─────────────────────────────────────────────────────────────────
// ── テスト ─────────────────────────────────────────────────────────────────

// 【補足】ユニットテスト。主にトークンの形式、LRU による失効、ランタイム／pid／ウィンドウ単位の掃除、
// resolve_element_args の引数組み合わせ規則を検証する。
#[cfg(test)]
mod tests {
    // 【補足】同じウィンドウで新しいスナップショットが登録されても、解決済みの binding は元のペイロードを指し続け、
    // 古いトークンの新規解決は失効エラーになることを確認する。
    #[test]
    fn resolved_payload_does_not_switch_to_a_replacement_snapshot() {
        let registry = super::TokenRegistry::new();
        let first = registry.register_snapshot_payload(42, 7, [130], std::sync::Arc::new("first"));
        let (_, _, binding) = registry
            .resolve_bound(42, &super::token_for(first, 130))
            .unwrap();
        let binding = binding.unwrap();
        registry.register_snapshot_payload(42, 7, [130], std::sync::Arc::new("replacement"));
        assert_eq!(
            binding.with_payload(42, 7, |value: &&str| *value),
            Some("first")
        );
        assert_eq!(binding.with_payload(42, 8, |value: &&str| *value), None);
        assert_eq!(binding.with_payload(43, 7, |value: &&str| *value), None);
        assert_eq!(
            registry.resolve(42, &super::token_for(first, 130)),
            Err(super::STALE_TOKEN_ERROR.into())
        );
    }

    // 【補足】2 スレッドで登録の順序を入れ替えたとき（遅れて公開されたスナップショット）でも、
    // 各スナップショットが自分のペイロードを持ち、最後に公開された方だけが有効になることを確認する。
    // mpsc チャネルでスレッド間の実行順序を制御している。
    #[test]
    fn delayed_publication_owns_its_payload_instead_of_the_latest_window_cache() {
        let registry = std::sync::Arc::new(super::TokenRegistry::new());
        let (prepared_tx, prepared_rx) = std::sync::mpsc::channel();
        let (publish_tx, publish_rx) = std::sync::mpsc::channel();
        let delayed = registry.clone();
        let first = std::thread::spawn(move || {
            let pending = std::sync::Arc::new("first");
            prepared_tx.send(()).unwrap();
            publish_rx.recv().unwrap();
            delayed.register_snapshot_payload(42, 7, [0], pending)
        });
        prepared_rx.recv().unwrap();
        let second = registry.register_snapshot_payload(42, 7, [0], std::sync::Arc::new("second"));
        publish_tx.send(()).unwrap();
        let first = first.join().unwrap();
        let (_, _, binding) = registry
            .resolve_bound(42, &super::token_for(first, 0))
            .unwrap();
        assert_eq!(
            binding.unwrap().with_payload(42, 7, |value: &&str| *value),
            Some("first")
        );
        assert_eq!(
            registry.resolve(42, &super::token_for(second, 0)),
            Err(super::STALE_TOKEN_ERROR.into())
        );
    }

    // 【補足】Drop 回数を数えるペイロードで、掃除（clear_runtime_scope / clear_target / LRU 追い出し）後に
    // 最後の参照が消えた時点でメモリが解放されること（リークしないこと）を確認する。
    #[test]
    fn snapshot_cleanup_releases_payload_after_the_last_resolved_action() {
        struct Payload(std::sync::Arc<std::sync::atomic::AtomicUsize>);
        impl Drop for Payload {
            fn drop(&mut self) {
                self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
        }
        let drops = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let registry = super::TokenRegistry::new();
        let first = registry.register_snapshot_payload(
            42,
            7,
            [0],
            std::sync::Arc::new(Payload(drops.clone())),
        );
        let (_, _, binding) = registry
            .resolve_bound(42, &super::token_for(first, 0))
            .unwrap();
        registry.clear_runtime_scope("legacy");
        assert!(registry.resolve(42, &super::token_for(first, 0)).is_err());
        assert_eq!(drops.load(std::sync::atomic::Ordering::SeqCst), 0);
        drop(binding);
        assert_eq!(drops.load(std::sync::atomic::Ordering::SeqCst), 1);
        registry.register_snapshot_payload(42, 8, [0], std::sync::Arc::new(Payload(drops.clone())));
        registry.clear_target(42, 8);
        assert_eq!(drops.load(std::sync::atomic::Ordering::SeqCst), 2);
        registry.register_snapshot_payload(42, 9, [0], std::sync::Arc::new(Payload(drops.clone())));
        for window in 10..10 + super::LRU_CAP_PER_PID as u32 {
            registry.register_snapshot(42, window, 1);
        }
        assert_eq!(drops.load(std::sync::atomic::Ordering::SeqCst), 3);
    }

    // 【補足】観測失敗による失効（clear_current_target）は自分のランタイムだけに効き、
    // 他ランタイムのスナップショットや解決済みペイロードは残ることを確認する。
    #[test]
    fn observation_invalidation_preserves_peer_runtime_and_resolved_payload() {
        use crate::tool::with_runtime_scope;
        let registry = super::TokenRegistry::new();
        let peer = with_runtime_scope("invalidation-peer".into(), || {
            registry.register_snapshot(42, 7, 1)
        });
        with_runtime_scope("invalidation-owner".into(), || {
            let sid = registry.register_snapshot_payload(42, 7, [0], Arc::new("original"));
            let sibling = registry.register_snapshot(42, 8, 1);
            let token = super::token_for(sid, 0);
            let binding = registry.resolve_bound(42, &token).unwrap().2.unwrap();
            assert_eq!(registry.clear_current_target(42, 7), 1);
            assert!(registry.resolve(42, &token).is_err());
            assert!(registry.resolve(42, &super::token_for(sibling, 0)).is_ok());
            assert_eq!(binding.with_payload(42, 7, |s: &&str| *s), Some("original"));
            assert_eq!(registry.clear_current_target(42, 7), 0);
        });
        with_runtime_scope("invalidation-peer".into(), || {
            assert!(registry.resolve(42, &super::token_for(peer, 0)).is_ok());
        });
        // A confirmed target close still revokes every runtime lane.
        // 対象が閉じたことを確認できた場合は、すべてのランタイムの区画で失効させる。
        assert_eq!(registry.clear_target(42, 7), 1);
        with_runtime_scope("invalidation-peer".into(), || {
            assert!(registry.resolve(42, &super::token_for(peer, 0)).is_err());
        });
    }

    // 【補足】欠番のある添字集合では、実在する添字だけが解決でき、ウィンドウごとに独立して失効することを確認する。
    #[test]
    fn sparse_indices_are_membership_checked_and_window_scoped() {
        let registry = super::TokenRegistry::new();
        let first = registry.register_snapshot_indices(42, 7, [130, 132, 637]);
        for idx in [130, 132, 637] {
            assert_eq!(
                registry.resolve(42, &super::format_token(first, idx)),
                Ok((7, idx))
            );
        }
        for gap in [0, 1, 131, 638] {
            assert!(registry
                .resolve(42, &super::format_token(first, gap))
                .is_err());
        }
        let sibling = registry.register_snapshot_indices(42, 8, [1, 2, 3]);
        assert_eq!(
            registry.resolve(42, &super::format_token(first, 637)),
            Ok((7, 637))
        );
        registry.register_snapshot_indices(42, 7, [130]);
        assert_eq!(
            registry.resolve(42, &super::format_token(first, 637)),
            Err(super::STALE_TOKEN_ERROR.to_owned())
        );
        assert_eq!(
            registry.resolve(42, &super::format_token(sibling, 3)),
            Ok((8, 3))
        );
        let empty = registry.register_snapshot(42, 9, 0);
        assert!(registry
            .resolve(42, &super::format_token(empty, 0))
            .is_err());
    }

    use super::*;

    fn fresh_registry() -> TokenRegistry {
        TokenRegistry::new()
    }

    // 【補足】format_token → parse_token の往復で値が保たれることを確認する。
    #[test]
    fn token_round_trips_through_format_then_parse() {
        // The full 32-bit id survives the round trip now that neither the
        // registry nor format_token truncates.
        // レジストリも format_token も値を切り詰めないため、
        // 変換して元に戻しても 32 ビットの ID を完全に保持できる。
        let token = format_token(0x1234, 42);
        assert_eq!(token, "s00001234:42");
        let (sid, idx) = parse_token(&token).expect("parse_token should accept its own output");
        assert_eq!(sid, 0x1234);
        assert_eq!(idx, 42);
    }

    // 【補足】ID が小さくても 8 桁にゼロ埋めされ、16 ビットを超える ID も正しく扱えることを確認する。
    #[test]
    fn token_format_pads_to_eight_hex_chars() {
        // Small ids must still pad to the full 8-char prefix so the parser's
        // length check passes. Surface 6's stated format is "8-16 chars";
        // `s0a1b2c3d:12` is 12, comfortably inside that.
        // 小さな ID でも、パーサーの長さ検査を通るように8桁まで
        // ゼロで埋める必要がある。Surface 6 が定める形式は
        // 「8～16文字」で、`s0a1b2c3d:12` は12文字なので範囲内に収まる。
        let token = format_token(1, 0);
        assert_eq!(token, "s00000001:0");
        let token2 = format_token(0, 999);
        assert_eq!(token2, "s00000000:999");
        // Ids above the old 16-bit ceiling now survive the round trip
        // instead of aliasing onto a low id.
        // 以前の 16 ビットの上限を超える ID も、
        // 小さな ID と取り違えずに変換して元に戻せる。
        let wide = format_token(0x0001_0001, 3);
        assert_eq!(wide, "s00010001:3");
        assert_eq!(parse_token(&wide), Some((0x0001_0001, 3)));
    }

    // 【補足】形式の崩れたトークン（接頭辞違い・コロンなし・桁数違い・非16進・非10進）を拒否することを確認する。
    #[test]
    fn parse_rejects_unknown_prefix_or_shape() {
        assert!(parse_token("").is_none());
        assert!(parse_token("x00001234:42").is_none(), "wrong prefix");
        assert!(parse_token("s00001234").is_none(), "missing colon");
        assert!(parse_token("s000012345:42").is_none(), "hex too long");
        assert!(parse_token("s1234:42").is_none(), "hex too short");
        assert!(parse_token("szzzzzzzz:42").is_none(), "non-hex");
        assert!(parse_token("s00001234:abc").is_none(), "non-decimal index");
    }

    // 【補足】登録直後のトークンが (window_id, 添字) に解決できる基本ケース。
    #[test]
    fn register_then_resolve_returns_window_and_index() {
        let reg = fresh_registry();
        let pid = 100;
        let snapshot_id = reg.register_snapshot(pid, 42, /* element_count */ 5);
        let token = format_token(snapshot_id, 3);
        let (wid, idx) = reg.resolve(pid, &token).expect("fresh token must resolve");
        assert_eq!(wid, 42);
        assert_eq!(idx, 3);
    }

    #[test]
    fn resolve_with_unknown_pid_returns_stale_error() {
        // `STALE_TOKEN_ERROR` is the contract string consumers grep for.
        // `STALE_TOKEN_ERROR` は利用側が検索に使う、取り決め済みのエラー文字列。
        let reg = fresh_registry();
        let token = format_token(0x1234, 0);
        let err = reg.resolve(/* pid = */ 999, &token).unwrap_err();
        assert_eq!(err, STALE_TOKEN_ERROR);
    }

    #[test]
    fn resolve_with_bad_format_returns_invalid_error() {
        let reg = fresh_registry();
        // Pre-register a snapshot so we know the failure isn't from an
        // empty registry — the format check must run before the lane
        // lookup so callers get the more useful error.
        // あらかじめスナップショットを登録し、レジストリが空なのが
        // 失敗の原因ではないことを保証する。利用側に原因の分かるエラーを
        // 返すには、区画を検索する前に形式を検証する必要がある。
        reg.register_snapshot(10, 1, 1);
        let err = reg.resolve(10, "garbage").unwrap_err();
        assert!(err.contains("invalid format"), "got: {err}");
    }

    #[test]
    fn out_of_range_index_returns_actionable_error() {
        let reg = fresh_registry();
        let pid = 11;
        let snapshot_id = reg.register_snapshot(pid, 1, /* element_count */ 3);
        // Snapshot has indices 0..2 — 7 is past the end.
        // スナップショットの添字は 0..2 にあるため、7 は範囲外。
        let token = format_token(snapshot_id, 7);
        let err = reg.resolve(pid, &token).unwrap_err();
        assert!(err.contains("out of range"), "got: {err}");
    }

    // 【補足】同じウィンドウで再観測すると、古いトークンは LRU 上限を待たずに即座に失効することを確認する。
    #[test]
    fn next_snapshot_for_same_window_invalidates_old_immediately() {
        let reg = fresh_registry();
        let pid = 12;
        let s1 = reg.register_snapshot(pid, 1, 5);
        let s2 = reg.register_snapshot(pid, 1, 5);
        assert_eq!(
            reg.resolve(pid, &format_token(s1, 0)).unwrap_err(),
            STALE_TOKEN_ERROR
        );
        let _ = reg.resolve(pid, &format_token(s2, 0)).expect("s2 fresh");
    }

    // 【補足】同じ pid の別ウィンドウのスナップショットは同時に有効でいられることを確認する。
    #[test]
    fn snapshots_for_different_windows_share_the_bounded_lru() {
        let reg = fresh_registry();
        let pid = 12;
        let s1 = reg.register_snapshot(pid, 1, 5);
        let s2 = reg.register_snapshot(pid, 2, 5);
        assert_eq!(reg.resolve(pid, &format_token(s1, 0)).unwrap().0, 1);
        assert_eq!(reg.resolve(pid, &format_token(s2, 0)).unwrap().0, 2);
    }

    #[test]
    fn lru_eviction_invalidates_oldest_snapshot() {
        let reg = fresh_registry();
        let pid = 13;
        // Fill the LRU.
        // LRU を上限まで埋める。
        let oldest = reg.register_snapshot(pid, 1, 5);
        for window_id in 2..=(LRU_CAP_PER_PID as u32 + 1) {
            // Push LRU_CAP_PER_PID more, which evicts `oldest`.
            // さらに LRU_CAP_PER_PID 件加えて `oldest` を追い出す。
            let _ = reg.register_snapshot(pid, window_id, 5);
        }
        // Lane size must respect the cap.
        // 区画の項目数が上限を守ることを確かめる。
        assert_eq!(reg.snapshot_count(pid), LRU_CAP_PER_PID);
        // Oldest must be stale now.
        // この時点で最も古い項目は失効しているはず。
        let err = reg.resolve(pid, &format_token(oldest, 0)).unwrap_err();
        assert_eq!(err, STALE_TOKEN_ERROR);
    }

    #[test]
    fn tokens_in_different_pids_dont_collide() {
        // Same snapshot counter values across pids must resolve back to
        // each pid's own window_id, never the other's. This is the
        // per-pid lane property the registry promises.
        // PID 間でスナップショットカウンターの値が一致しても、
        // それぞれ自身の window_id に解決されなければならない。
        // これがレジストリの PID 別の区画が保証する性質である。
        let reg = fresh_registry();
        let s_a = reg.register_snapshot(/* pid = */ 100, /* window_id = */ 11, 3);
        let s_b = reg.register_snapshot(/* pid = */ 200, /* window_id = */ 22, 3);
        let token_a = format_token(s_a, 0);
        let token_b = format_token(s_b, 0);
        // Cross-pid attempts must NOT resolve to the other pid's window.
        // 異なる PID を指定しても、もう一方の PID のウィンドウを解決できてはならない。
        assert_eq!(reg.resolve(100, &token_a).unwrap().0, 11);
        assert_eq!(reg.resolve(200, &token_b).unwrap().0, 22);
        // Attempting to use pid A's token under pid B must fail stale.
        // PID A のトークンを PID B の下で使うと、失効エラーになる必要がある。
        let err = reg.resolve(200, &token_a).unwrap_err();
        assert_eq!(err, STALE_TOKEN_ERROR);
    }

    #[test]
    fn global_registry_is_shared_across_calls() {
        // Smoke test that `global()` returns the same instance every
        // call. We don't depend on cross-test isolation here — the
        // assertion is structural, not value-based.
        // `global()` が呼ぶたびに同じインスタンスを返すことを
        // 確かめる簡単なテスト。値には依存せず構造を調べるので、
        // ほかのテストから状態を分離する必要はない。
        let reg_a = global();
        let reg_b = global();
        assert!(std::ptr::eq(reg_a, reg_b));
    }

    #[test]
    fn stale_token_returns_explicit_error_not_silent_misclick() {
        // Surface 6 hard constraint: we must NEVER silently re-map a
        // stale token to "some index" — the consumer has to see the
        // error string and re-snapshot.
        // Surface 6 の必須条件。失効したトークンを何らかの添字に
        // 黙って割り当て直してはならない。利用側がエラー文字列を
        // 受け取り、スナップショットを取り直す必要がある。
        let reg = fresh_registry();
        let pid = 14;
        let s1 = reg.register_snapshot(pid, 1, 5);
        // Evict by pushing LRU_CAP_PER_PID newer snapshots.
        // LRU_CAP_PER_PID 件の新しいスナップショットを登録して追い出す。
        for _ in 0..LRU_CAP_PER_PID {
            let _ = reg.register_snapshot(pid, 1, 5);
        }
        let err = reg.resolve(pid, &format_token(s1, 2)).unwrap_err();
        assert_eq!(err, STALE_TOKEN_ERROR);
    }

    // 【補足】テスト用の clear() で全状態が消えることを確認する。
    #[test]
    fn clear_then_register_starts_clean() {
        let reg = fresh_registry();
        let _ = reg.register_snapshot(1, 1, 1);
        reg.clear();
        assert_eq!(reg.snapshot_count(1), 0);
    }

    // 【補足】プロセス終了時の掃除（clear_pid）が、そのプロセスのトークンだけを失効させることを確認する。
    #[test]
    fn process_exit_cleanup_invalidates_only_that_pid() {
        let reg = fresh_registry();
        let dead = reg.register_snapshot(41, 1, 1);
        let live = reg.register_snapshot(42, 2, 1);
        assert_eq!(reg.clear_pid(41), 1);
        assert_eq!(
            reg.resolve(41, &format_token(dead, 0)).unwrap_err(),
            STALE_TOKEN_ERROR
        );
        assert_eq!(reg.resolve(42, &format_token(live, 0)).unwrap().0, 2);
    }

    // 【補足】ウィンドウを閉じたときの掃除（clear_target）が、同じプロセスの他ウィンドウには影響しないことを確認する。
    #[test]
    fn target_cleanup_preserves_other_windows_for_the_same_pid() {
        let reg = fresh_registry();
        let closed = reg.register_snapshot(43, 10, 1);
        let live = reg.register_snapshot(43, 11, 1);
        assert_eq!(reg.clear_target(43, 10), 1);
        assert_eq!(
            reg.resolve(43, &format_token(closed, 0)).unwrap_err(),
            STALE_TOKEN_ERROR
        );
        assert_eq!(reg.resolve(43, &format_token(live, 0)).unwrap().0, 11);
    }

    // ── resolve_element_args precedence rule ─────────────────────────
    //
    // These cover the Surface 6 dispatch contract:
    //
    // - element_index_alone_still_works
    // - element_token_alone_resolves_to_same_action
    // - both_provided_token_wins_disagree_warns
    //
    // The "stale" and "different pids" surfaces are already covered by
    // the registry-level tests above; resolve_element_args is just the
    // thin precedence layer on top.
    // ── resolve_element_args の優先規則 ─────────────────────────
    //
    // Surface 6 で決めた操作の振り分け規則を以下のテストで確かめる。
    //
    // 失効した場合と PID が異なる場合は上のレジストリ
    // 単体テストで確認している。resolve_element_args は
    // その上で引数の優先順位を扱うだけである。

    // 【補足】snapshot_id なしの element_index 単独指定は（誤クリック防止のため）拒否されることを確認する。
    #[test]
    fn bare_element_index_is_refused() {
        let result = resolve_element_args(
            /* pid = （プロセス ID） */ 1,
            /* element_index = （要素の添字） */ Some(7),
            /* element_token = （トークン） */ None,
            /* snapshot_id = （スナップショット ID） */ None,
            /* window_id = （ウィンドウ ID） */ Some(99),
            "click",
        );
        assert!(result.is_err());
    }

    // 【補足】トークンだけを渡せば window_id もトークンから復元され、via_token=true で解決されることを確認する。
    #[test]
    fn element_token_alone_resolves_to_same_action() {
        // Register a snapshot in the GLOBAL registry (resolve_element_args
        // uses `global()`), then resolve the token through the same path
        // the tool would use.
        // グローバルレジストリにスナップショットを
        // 登録し、ツールと同じ経路でトークンを解決する。
        // resolve_element_args は `global()` を使う。
        let reg = global();
        // Use a pid unlikely to collide with other tests.
        // ほかのテストと衝突しにくい PID を使う。
        let pid = 0x7fff_0001_i32;
        let snapshot_id = reg.register_snapshot(pid, /* window_id = */ 555, 4);
        let token = format_token(snapshot_id, 2);
        let resolved = resolve_element_args(
            pid,
            None,
            Some(&token),
            None,
            // window_id arg intentionally omitted — the token carries it.
            // トークンに含まれるので、window_id 引数は意図的に省略する。
            None,
            "click",
        )
        .expect("token-only must succeed");
        match resolved {
            ResolvedElement::Element {
                window_id,
                element_index,
                via_token,
                ..
            } => {
                assert_eq!(window_id, Some(555), "window_id comes from the snapshot");
                assert_eq!(element_index, 2);
                assert!(via_token, "token path must report via_token=true");
            }
            _ => panic!("expected Element, got {resolved:?}"),
        }
    }

    // 【補足】トークンと異なる element_index を同時に渡すと、どちらを信じるか決めずに拒否することを確認する。
    #[test]
    fn conflicting_token_and_index_are_refused() {
        let reg = global();
        let pid = 0x7fff_0002_i32;
        let snapshot_id = reg.register_snapshot(pid, 777, 5);
        let token = format_token(snapshot_id, 3);
        let result = resolve_element_args(pid, Some(99), Some(&token), None, None, "click");
        assert!(result.is_err());
    }

    // 【補足】snapshot_id と element_index の組でも安全に解決でき、via_token=false になることを確認する。
    #[test]
    fn snapshot_id_and_index_resolve_safely() {
        let reg = global();
        let pid = 0x7fff_0004_i32;
        let snapshot_id = reg.register_snapshot(pid, 888, 5);
        let handle = format!("s{snapshot_id:08x}");
        let resolved = resolve_element_args(pid, Some(2), None, Some(&handle), Some(888), "click")
            .expect("snapshot-bound index must resolve");
        assert!(matches!(
            resolved,
            ResolvedElement::Element {
                window_id: Some(888),
                element_index: 2,
                via_token: false,
                ..
            }
        ));
    }

    #[test]
    fn token_only_stale_returns_error_not_silent_fallback_to_integer() {
        // Surface 6 hard constraint: a stale token MUST NOT fall back
        // to the integer — that would silently misclick.
        // Surface 6 の必須条件。失効時に整数の添字にフォールバックすると
        // 誤クリックが起きるので、決してそうしてはならない。
        let pid = 0x7fff_0003_i32;
        // Token references a snapshot that was never registered → stale.
        // トークンが参照するスナップショットは一度も登録されていないため、失効扱いとなる。
        let token = format_token(0xdead, 0);
        let err =
            resolve_element_args(pid, Some(0), Some(&token), None, Some(1), "click").unwrap_err();
        // ToolResult::error wraps the message in a Content::Text — the
        // assertion uses the protocol-level error_text accessor.
        // ToolResult::error はメッセージを Content::Text で包むため、
        // アサーションではプロトコル層の error_text アクセサーを使う。
        assert!(
            err.is_error.unwrap_or(false),
            "stale token must return an error ToolResult"
        );
    }

    // 【補足】要素指定が何も無ければ ResolvedElement::None（エラーではない）を返すことを確認する。
    #[test]
    fn neither_returns_none() {
        let resolved = resolve_element_args(1, None, None, None, None, "click")
            .expect("neither arg returns None, not error");
        assert!(matches!(resolved, ResolvedElement::None));
    }
}
