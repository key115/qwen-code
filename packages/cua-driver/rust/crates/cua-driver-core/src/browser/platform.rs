//! The platform-adapter contract for the browser-tool surface.
//!
//! Core owns schemas, semantics, CDP handling, the target/ref store,
//! lifecycle cleanup, and correlation. Platform crates own everything
//! that requires OS identity: process fingerprints, native window
//! metadata, browser classification, loopback-endpoint ownership, and
//! explicit endpoint setup. This trait is the entire boundary — a
//! platform crate implements it without depending on core internals,
//! and core never reaches into a platform crate.
//!
//! ブラウザーツールのためにプラットフォームアダプターが満たす契約。
//!
//! コアはスキーマ、操作の定義、CDP の処理、ターゲットと参照のストア、終了時の後片付け、
//! それらの対応付けを担当する。OS の識別情報が必要な部分はプラットフォーム別の
//! クレートが扱う。プロセスの識別情報、ネイティブウィンドウのメタデータ、ブラウザーの
//! 分類、ループバックエンドポイントの所有者、明示的なセットアップがこれに当たる。
//! このトレイトが両者の境界のすべてである。プラットフォーム別クレートはコアの内部に
//! 依存せずに実装でき、コアもプラットフォーム別クレートの内部には立ち入らない。

// 【補足】このファイルの役割: OS 依存部分（macOS / Linux / Windows）とブラウザー操作コアの境界になる
// トレイト `BrowserPlatform`（Java の interface に相当）と、その引数・戻り値の型を定義する。
// - 実装: platform-macos/src/browser/platform.rs（MacOsBrowserPlatform）、
//   platform-linux/src/browser_platform.rs、platform-windows/src/browser_platform.rs。
//   テストでは tools.rs の MockPlatform、v2_tests.rs の FixturePlatform が実装する。
// - 利用: engine.rs の `BrowserEngine::new(Arc<dyn BrowserPlatform>)` が保持し、バインディング解決・
//   変更前の再検証・`browser_prepare`（prepare.rs）などで呼び出す。
// - 「準備（prepare）」とは、ブラウザーに CDP（DevTools）接続口を用意すること。既存の本人プロファイルに
//   繋ぐ方式と、ドライバー専用の分離プロファイルでブラウザーを新規起動する方式がある。
// `#[derive(Serialize, Deserialize)]` は serde による JSON 変換の自動実装（Java の Jackson アノテーションに近い）。
// `#[serde(rename_all = "snake_case")]` で enum 値は `isolated_new` のようなスネークケース文字列になる。

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use super::refusal::BrowserRefusal;
use super::types::{
    BrowserClassification, BrowserProduct, NativeWindowInfo, OwnedEndpoint, ProcessFingerprint,
};

// 【補足】ドライバー専用の分離プロファイルの使い方。IsolatedNew = 毎回新しい使い捨てプロファイル、
// IsolatedNamed = 名前付きで再利用するプロファイル（`PrepareProfile.name` で指定）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrepareProfileMode {
    IsolatedNew,
    IsolatedNamed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrepareProfile {
    pub mode: PrepareProfileMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// Acting strategy for browser preparation that is not a driver-owned profile
/// lifecycle operation. Existing profiles remain owned by the user/browser.
///
/// ドライバー所有のプロファイルの寿命管理以外で、ブラウザーの準備時に実際の
/// 操作を行う方針。既存プロファイルの所有者は利用者またはブラウザーのままである。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PrepareStrategy {
    ExistingProfile,
}

/// Caller context for an explicit `browser_prepare` call. Prepare is never
/// implicit: `get_browser_state` must not trigger it.
///
/// 明示的な `browser_prepare` 呼び出しのコンテキスト。準備は暗黙に
/// 行わず、`get_browser_state` が準備を引き起こしてはならない。
#[derive(Debug, Clone)]
pub struct PrepareRequest {
    pub pid: i64,
    /// Exact native window used as the visible approval and ownership anchor
    /// for existing-profile attachment.
    ///
    /// 既存プロファイルに接続するとき、利用者が確認できる承認対象と所有者を
    /// 特定する根拠の両方に使う、厳密に指定したネイティブウィンドウ。
    pub window_id: Option<u64>,
    pub session: String,
    /// Private transport lifecycle owner. A daemon-backed MCP proxy supplies
    /// this independently from the public capability session so either proxy
    /// disconnect or explicit `end_session` can reap a spawned browser.
    ///
    /// 内部のトランスポートのライフサイクル所有者。デーモン経由の MCP プロキシは、
    /// 公開の権限セッションとは独立にこの値を渡す。プロキシの切断でも
    /// 明示的な `end_session` でも、起動したブラウザーを回収できる。
    pub transport_session: Option<String>,
    /// Omitted for the legacy isolated-profile compatibility form.
    ///
    /// 従来の分離プロファイルとの互換形式では省略する。
    pub strategy: Option<PrepareStrategy>,
    pub profile: Option<PrepareProfile>,
    /// Allows launching a separate driver-owned isolated browser process.
    /// It never authorizes terminating or modifying the requested process.
    ///
    /// ドライバー所有の分離したブラウザーを別プロセスで起動することを許可する。
    /// 要求で指定された元のプロセスの終了や変更を許可するものではない。
    pub allow_launch: bool,
}

/// What a platform adapter actually did (or found) during prepare.
///
/// 準備時にプラットフォームアダプターが実際に行った操作、または確認した状態。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrepareAction {
    /// An owned endpoint already existed; nothing was changed.
    ///
    /// 所有者を確認済みのエンドポイントがすでに存在したため、変更を加えていない。
    AlreadyPrepared,
    /// The adapter enabled an endpoint on the running process.
    ///
    /// 稼働中のプロセスのエンドポイントを、アダプターが有効にした。
    EnabledEndpoint,
    /// The adapter (re)launched the browser with an endpoint.
    ///
    /// アダプターが、エンドポイントを有効にしてブラウザーを起動または再起動した。
    RelaunchedBrowser,
    /// The driver launched a separate isolated browser process.
    ///
    /// ドライバーが別の分離ブラウザープロセスを起動した。
    LaunchedIsolatedBrowser,
    /// Attached to a user-owned, already-running profile under a live grant.
    ///
    /// 現在有効な許可に基づき、利用者が所有する稼働中のプロファイルに接続した。
    AttachedExistingProfile,
    /// Nothing was done — see `message` on the outcome.
    ///
    /// 何も実行しなかった。結果の `message` を参照。
    NoOp,
}

/// Result of an explicit prepare. `endpoint` is present iff an owned
/// endpoint is now available.
///
/// 明示的な準備の結果。所有者を確認済みのエンドポイントを
/// 現在利用できる場合に限り、`endpoint` が存在する。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrepareOutcome {
    pub action: PrepareAction,
    pub endpoint: Option<OwnedEndpoint>,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prepared_pid: Option<i64>,
    #[serde(default)]
    pub side_effects: PrepareSideEffects,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachment: Option<PrepareAttachment>,
}

// 【補足】既存プロファイルに接続した場合に結果へ付く情報。
// capabilities_invalidated が true なら、以前に発行したタブ ID や参照が無効になったことを示し、
// next_action でエージェントが次に行うべき操作（例: 状態の取り直し）を案内する【推測】。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrepareAttachment {
    pub kind: PrepareAttachmentKind,
    pub browser: String,
    pub capabilities_invalidated: bool,
    pub next_action: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrepareAttachmentKind {
    ExistingProfile,
}

// 【補足】ブラウザーが表示する「リモートデバッグ接続を許可しますか」等の同意プロンプトを処理する要求。
// attempt は何回目の試行かを表す。handle_existing_profile_consent() に渡される。
#[derive(Debug, Clone)]
pub struct BrowserConsentRequest {
    pub pid: i64,
    pub window_id: u64,
    pub attempt: u8,
}

/// Exact, already-approved browser/window scope for enabling an existing
/// Chromium profile's own DevTools endpoint. Core consumes the approval and
/// validates this native window before invoking the platform adapter.
///
/// Chromium の既存プロファイルでブラウザー自身の DevTools エンドポイントを
/// 有効にするため、すでに厳密に承認されたブラウザーとウィンドウの範囲。コアは
/// プラットフォームアダプターを呼ぶ前に承認を消費し、このネイティブウィンドウを検証する。
#[derive(Debug, Clone)]
pub struct ExistingProfileSetupRequest {
    pub pid: i64,
    pub window_id: u64,
    /// Product identity attested immediately before approval-bound setup.
    ///
    /// 承認に基づくセットアップの直前に確認した製品の識別情報。
    pub browser: BrowserProduct,
}

/// Declared user-visible effects of one bounded existing-profile setup.
///
/// 範囲を限定した、既存プロファイルの1回の
/// セットアップで利用者に見えると宣言されている影響。
// 【補足】各 bool は「セットアップ中に実際に起きたこと」の申告。設定ページを開いた/閉じた、リモートデバッグを
// 有効化した、ピクセル座標による操作に頼った、ウィンドウを前面に出した、グローバル入力を注入した等。
// ユーザーの画面に影響する副作用を隠さず結果として報告するために使う（PrepareSideEffects に反映される【推測】）。
#[derive(Debug, Clone, Default, Serialize)]
pub struct ExistingProfileSetupOutcome {
    pub opened_setup_page: bool,
    pub closed_setup_page: bool,
    pub enabled_remote_debugging: bool,
    pub used_bounded_pixel_fallback: bool,
    pub focused_setup_address_field: bool,
    pub foregrounded_window: bool,
    pub injected_global_input: bool,
    /// Endpoint proven as part of an exact setup transition. This is needed
    /// for Chrome's in-browser toggle, whose listener does not expose the
    /// classic `/json/version` discovery surface.
    ///
    /// 厳密に特定した設定変更の過程で確認したエンドポイント。Chrome 内の切り替え設定の
    /// リスナーでは、従来の `/json/version` による検出が利用できないため必要となる。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<OwnedEndpoint>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowserConsentOutcome {
    /// One exact browser-owned consent action was semantically pressed.
    ///
    /// ブラウザーが所有する一つの同意操作を厳密に特定し、その意味に対応する押下操作を行った。
    Accepted,
    /// The adapter proved no consent prompt was present in the approved scope.
    ///
    /// 承認された範囲内に同意を求める画面がないことを、アダプターが確認した。
    NotPresent,
}

/// Visual-only feedback for an already-authorized browser mutation.
///
/// This is deliberately separate from input delivery: platform adapters may
/// animate an agent cursor, but must never synthesize input, activate a
/// browser, or change whether the browser action succeeds.
///
/// 承認済みのブラウザー操作に対する、視覚表示だけのフィードバック。
///
/// 入力の配送からは意図的に分離している。プラットフォームアダプターは
/// エージェントのカーソルをアニメーション表示できるが、入力を合成したり、
/// ブラウザーをアクティブにしたり、ブラウザー操作の成否を変えたりしてはならない。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowserVisualActionKind {
    Click,
    Type,
    Hover,
    RightClick,
    DoubleClick,
    Scroll,
    Drag,
}

// 【補足】visualize_browser_action() に渡す「エージェントのカーソル表示」用の情報。
// どのセッションのどのウィンドウ・タブで、画面上のどこに、どの種類の操作をするかを伝える。
#[derive(Debug, Clone)]
pub struct BrowserVisualAction {
    pub session: String,
    pub window_id: u64,
    /// Real CDP page target that owns this cursor. Platform adapters may use
    /// it to keep several session cursors associated with separate tabs.
    ///
    /// このカーソルが属する実際の CDP ページターゲット。プラットフォームアダプターは
    /// これを使って、複数セッションのカーソルをそれぞれ別のタブに関連付けておける。
    pub cdp_target_id: String,
    /// Live, non-activating page-visibility proof collected immediately
    /// before the action. False also covers an unavailable proof so visual
    /// feedback fails closed instead of appearing over the wrong tab.
    ///
    /// 操作直前に、ページをアクティブにせず取得した現在の可視性の根拠。根拠を得られなかった場合
    /// も偽とし、誤ったタブの上にフィードバックを表示せず、安全側に表示を控える。
    pub tab_is_active: bool,
    /// Screen coordinates in the platform-normalized device-independent
    /// space used by [`NativeWindowInfo::bounds`]. Child-frame or
    /// untrustworthy geometry intentionally produces no visual point while
    /// still allowing the platform to update active-tab visibility.
    ///
    /// [`NativeWindowInfo::bounds`] が使うプラットフォーム間で正規化したデバイス非依存の
    /// 画面座標。子フレームや信頼できない位置情報からは、意図的に表示位置を生成しない。
    /// 一方、プラットフォームはアクティブタブの可視性を引き続き更新できる。
    pub screen_x: Option<f64>,
    pub screen_y: Option<f64>,
    pub kind: BrowserVisualActionKind,
}

// 【補足】browser_prepare がユーザー環境に与えた副作用の一覧（ブラウザーを起動/再起動した、プロファイルを作った、
// 設定を変えた、同意画面を出した等）。PrepareOutcome.side_effects としてツール結果に含まれ、
// エージェントや利用者が「何が変わったか」を把握できるようにする。`Default` で全 false から始める。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PrepareSideEffects {
    pub launched_browser: bool,
    pub restarted_browser: bool,
    pub created_profile: bool,
    pub reused_driver_profile: bool,
    pub copied_profile_data: bool,
    pub changed_preferences: bool,
    pub displayed_consent_prompt: bool,
    pub opened_setup_page: bool,
    pub closed_setup_page: bool,
    pub enabled_remote_debugging: bool,
    pub used_bounded_pixel_fallback: bool,
    pub focused_setup_address_field: bool,
    pub foregrounded_window: bool,
    pub injected_global_input: bool,
}

/// OS-identity services a platform crate provides to the browser-tool
/// core. All methods are point-in-time queries; core re-invokes them
/// for revalidation before every mutation rather than caching.
///
/// Error convention: methods return `Err(BrowserRefusal)` for
/// conditions the calling agent should see as a structured refusal
/// (including infrastructure failures, which map naturally onto
/// `browser_route_unavailable`).
///
/// ブラウザーツールのコアに対し、プラットフォームクレートが提供する OS の
/// 識別情報のサービス。すべてのメソッドはその時点での問い合わせであり、
/// コアは結果をキャッシュせず、変更操作の前に毎回呼び直して確認する。
///
/// 失敗を示す規約。呼び出し元エージェントに構造化した拒否として
/// 知らせるべき状態では、`Err(BrowserRefusal)` を返す。基盤の
/// 障害も含み、その場合は `browser_route_unavailable` が対応する。
// 【補足】`#[async_trait]` はトレイトに async fn を書けるようにするマクロ（動的ディスパッチ `dyn BrowserPlatform`
// で使うため）。`Send + Sync` はスレッド間で共有可能であることの要求。
// 本体を持つメソッド（例: visualize_browser_action）は既定実装付きで、Java の interface の default メソッドに相当する。
// 本体のないメソッド（classify_browser、native_window など）は各 OS 実装が必ず実装する必要がある。
#[async_trait]
pub trait BrowserPlatform: Send + Sync {
    /// Explain why a trusted CDP Input route cannot preserve background
    /// posture for a standalone browser on this platform. Embedded Chromium
    /// routes are independently proven and do not consult this capability.
    ///
    /// このプラットフォームの単独のブラウザーで、信頼された CDP Input の
    /// 経路ではバックグラウンドの状態を維持できない理由を示す。
    /// 埋め込み Chromium の経路は独立に検証しており、この制約の判定は参照しない。
    fn standalone_trusted_input_background_limitation(&self) -> Option<&'static str> {
        None
    }

    /// Best-effort, visual-only feedback for an authorized browser action.
    /// The default is a no-op so platforms without an agent-cursor overlay do
    /// not change behavior. Implementations must not deliver input or alter
    /// focus/z-order; failures are intentionally not part of browser results.
    ///
    /// 承認済みのブラウザー操作に対する、可能な範囲での視覚的なフィードバック。
    /// エージェントのカーソルオーバーレイを持たないプラットフォームの挙動を
    /// 変えないよう、既定では何もしない。入力の配送やフォーカス、重なり順の
    /// 変更は行わず、表示の失敗も意図的にブラウザーの結果には含めない。
    async fn visualize_browser_action(&self, _action: BrowserVisualAction) {}

    /// Classify `pid`: is it a browser, which engine family, can it do
    /// CDP at all. Must not have side effects.
    ///
    /// `pid` がブラウザーか、どのエンジンの系統か、CDP に
    /// 対応するかを分類する。副作用があってはならない。
    async fn classify_browser(&self, pid: i64) -> Result<BrowserClassification, BrowserRefusal>;

    /// Resolve native metadata (title, normalized bounds, ownership
    /// proof) for one window of `pid`. Must fail — not guess — when the
    /// window does not exist or is not attributable to `pid`.
    ///
    /// `pid` の一つのウィンドウについて、タイトル、正規化した境界、所有者の根拠を解決する。
    /// ウィンドウが存在しない場合や、`pid` への帰属を確認できない場合は推測で補わず失敗にする。
    async fn native_window(
        &self,
        pid: i64,
        window_id: u64,
    ) -> Result<NativeWindowInfo, BrowserRefusal>;

    /// Prove whether `window_id` is the only native top-level window owned by
    /// `pid`. `Some(true)` is an exact platform-attested cardinality proof;
    /// `Some(false)` means another window exists; `None` means this window
    /// system cannot prove cardinality. Used for embedded Chromium endpoints
    /// that omit Browser.getWindowForTarget and standalone browsers whose
    /// bounds were overridden by a tiling compositor.
    ///
    /// `window_id` が `pid` の所有する唯一のネイティブトップレベルウィンドウかを確認する。
    /// `Some(true)` はプラットフォームによる厳密な件数の裏付け、`Some(false)` は
    /// 別のウィンドウも存在すること、`None` はこのウィンドウシステムでは件数を
    /// 証明できないことを示す。Browser.getWindowForTarget を持たない埋め込み Chromium と、
    /// タイル型コンポジターに境界を上書きされた単独のブラウザーで使用する。
    async fn is_only_exact_native_window(
        &self,
        pid: i64,
        window_id: u64,
    ) -> Result<Option<bool>, BrowserRefusal>;

    /// Discover a loopback DevTools endpoint owned by `pid`, with an
    /// explicit ownership proof. `Ok(None)` means "no endpoint right
    /// now" (core maps that to `browser_requires_setup`); it must NOT
    /// silently start one — setup belongs to [`Self::prepare_endpoint`].
    ///
    /// `pid` が所有するループバック DevTools エンドポイントを、所有者の
    /// 明示的な根拠とともに見つける。`Ok(None)` は現時点でエンドポイントが
    /// ないことを示し、コアでは `browser_requires_setup` に対応付ける。ここで
    /// 暗黙に起動してはならず、準備は [`Self::prepare_endpoint`] が担当する。
    async fn discover_owned_endpoint(
        &self,
        pid: i64,
    ) -> Result<Option<OwnedEndpoint>, BrowserRefusal>;

    /// Attest the exact private-profile endpoint emitted by a browser process
    /// that core just spawned. The default keeps ordinary exact-pid ownership.
    /// Platforms with launcher-stub handoffs may override this narrowly; they
    /// must match `expected_ws_url` and retain the exact listener pid so core
    /// can promote the live runtime identity.
    ///
    /// コアがたった今起動したブラウザープロセスの非公開プロファイルが報告する、その
    /// エンドポイントを確認する。既定では従来どおり PID の完全一致を所有の根拠とする。
    /// ランチャースタブから引き継ぐプラットフォームでは、限定した範囲でこれを上書きできる。
    /// その場合も `expected_ws_url` との一致を確認し、コアが稼働中のプロセスを
    /// 新たな実行主体として採用できるよう、実際のリスナーの PID を保持しなければならない。
    async fn discover_spawned_endpoint(
        &self,
        pid: i64,
        expected_ws_url: &str,
    ) -> Result<Option<OwnedEndpoint>, BrowserRefusal> {
        // 【補足】既定実装: 通常の検出結果のうち、起動時に期待した WebSocket URL と一致するものだけを採用する。
        // `filter` は Option の中身が条件を満たさなければ None にする。
        Ok(self
            .discover_owned_endpoint(pid)
            .await?
            .filter(|endpoint| endpoint.ws_url == expected_ws_url))
    }

    /// Discover an endpoint while handling an explicitly approved
    /// existing-profile request. The default is the ordinary side-effect-free
    /// discovery path. Platforms may additionally return a uniquely proven
    /// browser-level route that does not expose HTTP discovery, but must not
    /// open its WebSocket or interact with consent UI here.
    ///
    /// 既存プロファイルの利用が明示的に承認された要求を処理する際に、エンドポイントを検出する。
    /// 既定では副作用のない通常の検出を行う。プラットフォームによっては HTTP による検出を
    /// 公開していなくても、一意に確認できたブラウザーレベルの経路を追加で返せる。
    /// ただし、ここで WebSocket を開いたり、同意画面を操作したりしてはならない。
    async fn discover_existing_profile_endpoint(
        &self,
        pid: i64,
    ) -> Result<Option<OwnedEndpoint>, BrowserRefusal> {
        self.discover_owned_endpoint(pid).await
    }

    /// Re-prove an endpoint that was already claimed under an existing-profile
    /// grant. Unlike discovery, this receives the exact WebSocket URL captured
    /// during the approved setup and may therefore prove that specific route
    /// without treating an arbitrary PID-owned listener as DevTools.
    ///
    /// 既存プロファイルの許可のもとですでに確保したエンドポイントを再検証する。検出時と
    /// 異なり、承認済みのセットアップ時に取得した特定の WebSocket URL が渡される。このため、
    /// 同じ PID の任意のリスナーを DevTools とみなさずに、その経路だけを検証できる。
    async fn reprove_existing_profile_endpoint(
        &self,
        pid: i64,
        _expected_ws_url: &str,
    ) -> Result<Option<OwnedEndpoint>, BrowserRefusal> {
        self.discover_existing_profile_endpoint(pid).await
    }

    /// Enable an existing Chromium profile's browser-owned DevTools endpoint
    /// after core has consumed exact interactive approval. Implementations may
    /// act only within `pid` and `window_id`, must fail on ambiguous UI, and
    /// must not restart the browser or modify profile files.
    ///
    /// コアが対象を厳密に指定した対話的な承認を消費してから、既存の Chromium プロファイルで
    /// ブラウザー自身の DevTools エンドポイントを有効にする。実装が操作できるの
    /// は `pid` と `window_id` の範囲内に限られ、UI の特定があいまいなら失敗しなければ
    /// ならない。ブラウザーの再起動やプロファイルファイルの変更は行わない。
    async fn setup_existing_profile_endpoint(
        &self,
        _request: ExistingProfileSetupRequest,
    ) -> Result<ExistingProfileSetupOutcome, BrowserRefusal> {
        // 【補足】既定は「このプラットフォームでは自動セットアップ未対応」として拒否する（安全側の既定値）。
        Err(BrowserRefusal::new(
            super::refusal::BrowserRefusalCode::BrowserRequiresSetup,
            "automatic existing-profile endpoint setup is not proven on this platform",
        ))
    }

    /// Commit a setup transition after core has protocol-proven and claimed
    /// the correlated browser endpoint. Implementations use this boundary to
    /// close only the exact temporary setup tab they opened.
    ///
    /// コアが相関付けたブラウザーエンドポイントをプロトコルで確認して確保した後、設定変更を
    /// 確定する。実装はこのタイミングで、自分が開いた一時設定タブだけを厳密に特定して閉じる。
    async fn commit_existing_profile_setup(
        &self,
        _request: ExistingProfileSetupRequest,
    ) -> Result<bool, BrowserRefusal> {
        Ok(false)
    }

    /// Roll back a setup transition that core could not safely claim. The
    /// adapter must preserve `error`, adding exact cleanup evidence where
    /// useful, and must never act on an unproven current tab or control.
    ///
    /// コアが安全に確保できなかった設定変更を取り消す。アダプターは `error` を
    /// 保持し、必要に応じて実際に行った後片付けの根拠を追加する。
    /// 現在のタブやコントロールを裏付けなしで操作してはならない。
    async fn abort_existing_profile_setup(
        &self,
        _request: ExistingProfileSetupRequest,
        error: BrowserRefusal,
    ) -> BrowserRefusal {
        error
    }

    /// Handle one pending browser-owned connection prompt. Implementations
    /// must use exact native semantics and may perform at most one declared
    /// consent action for this request. Generic dialog automation is forbidden.
    ///
    /// ブラウザー自身が表示している保留中の接続プロンプトを一つ処理する。
    /// ネイティブ UI の意味を正確に特定して操作し、この要求で実施できるのは
    /// 宣言済みの同意操作を最大1回までとする。汎用のダイアログ自動操作は許可しない。
    async fn handle_existing_profile_consent(
        &self,
        _request: BrowserConsentRequest,
    ) -> Result<BrowserConsentOutcome, BrowserRefusal> {
        // 【補足】既定は未対応として拒否。同意プロンプトの自動操作は、確実に特定できる OS 実装だけが上書きする。
        Err(BrowserRefusal::new(
            super::refusal::BrowserRefusalCode::BrowserRouteUnavailable,
            "prompt-assisted existing-profile attachment is not proven on this platform",
        ))
    }

    /// Current identity fingerprint for `pid`. Used to detect pid reuse
    /// between binding and mutation.
    ///
    /// `pid` の現在のプロセス識別情報。バインドしてから
    /// 変更操作までの間に PID が再利用されたことを検出する。
    async fn process_fingerprint(&self, pid: i64) -> Result<ProcessFingerprint, BrowserRefusal>;

    /// Explicitly prepare an owned endpoint for `pid`. Only ever called
    /// from the `browser_prepare` tool. Adapters gate disruptive or
    /// consent-requiring paths on the request's explicit fields and
    /// refuse with `browser_consent_required` otherwise.
    ///
    /// `pid` が所有するエンドポイントを明示的に準備する。`browser_prepare` ツールからだけ
    /// 呼ばれる。影響の大きい経路や同意が必要な経路を使えるか、アダプターは要求に明示された
    /// フィールドで判断し、条件を満たさなければ `browser_consent_required` を返して拒否する。
    async fn prepare_endpoint(
        &self,
        request: PrepareRequest,
    ) -> Result<PrepareOutcome, BrowserRefusal>;
}
