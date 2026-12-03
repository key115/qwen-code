//! Internal, non-wire representation of what an action actually did.
//!
//! This deliberately has no serde derives: it is the driver's source of truth,
//! not a protocol contract. Callers that need to publish an outcome should use
//! [`ActionExecutionRecord::stable_projection`] after validation.
//!
//! アクションが実際に行ったことを表す内部表現。通信には使わない。
//!
//! ドライバーはこの記録を正とする。プロトコルの契約ではないので、
//! 意図的に serde のトレイトを自動導出しない。結果を公開する呼び出し元は、
//! 検証後に [`ActionExecutionRecord::stable_projection`] を使う。
//!
//! 【補足】このファイルの役割: クリック・キー入力・値設定などの「アクション」が実際に
//! 何をしたか（効果 effect、使った伝送手段 transport、配信モード delivery、証拠 evidence、
//! 推奨エスカレーション escalation）を記録する内部データ構造と、その変換処理を集めている。
//! 主な流れ:
//! 1. 各プラットフォーム実装（platform-macos/src/tools/click.rs など）がビルダーで
//!    ActionExecutionRecord を組み立てる。未移行の実装は旧形式の JSON を返し、
//!    tool.rs が ActionExecutionRecord::from_legacy() で保守的に変換する。
//! 2. 外部（MCP / SDK クライアント）へは public_result() で、公開してよい項目だけの
//!    cua_driver_contract::ActionResult に変換して返す。
//! 3. 録画・診断用には debug_json()（recording.rs の action_truth）、Windows の UIA ワーカー
//!    プロセス間通信では from_private_json()（platform-windows/src/uia_worker.rs）を使う。
//! 設計の核は「根拠のない成功を主張しない」こと。証拠が無ければ Confirmed にしない。

/// The strongest truthful statement the driver can make about an action.
///
/// アクションの効果について、ドライバーが根拠をもって断言できる範囲を表す。
///
/// 【補足】各値の意味: Confirmed=読み戻し等の証拠で効果を確認済み、Partial=一部だけ配信
/// （例: 文字列の途中まで入力）、Unverifiable=実行したが効果を確認できない、
/// SuspectedNoop=何も変わらなかった疑いが強い、Refused=実行前に拒否した（配信なし）。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ActionEffect {
    Confirmed,
    Partial,
    Unverifiable,
    SuspectedNoop,
    Refused,
}

/// Classify an idempotent native mutation using an independent value readback.
/// A missing readback never confirms success, while a readable unchanged value
/// is stronger evidence of a no-op than of an unknown outcome.
///
/// ネイティブ側での冪等な変更を、値を別途読み戻して判定する。読み戻せなければ
/// 成功を確認したことにはならない。読み戻した値が変わらなければ、
/// 結果不明とするよりも、変更が起きなかったと判断する根拠になる。
///
/// 【補足】引数: confirmed=読み戻した値が要求どおりか、changed=値が変化したか、
/// readback_available=読み戻しができたか。判定表:
/// - confirmed かつ読み戻し可 → Confirmed
/// - 値は変わった（が要求どおりでない）または読み戻し不可 → Unverifiable
/// - 読み戻し可で値が変わらず要求どおりでもない → SuspectedNoop
pub fn effect_from_value_readback(
    confirmed: bool,
    changed: bool,
    readback_available: bool,
) -> ActionEffect {
    if confirmed && readback_available {
        ActionEffect::Confirmed
    } else if changed || !readback_available {
        ActionEffect::Unverifiable
    } else {
        ActionEffect::SuspectedNoop
    }
}

/// The delivery mode requested by the caller.
///
/// 呼び出し元が要求した配信モード。
///
/// 【補足】Background=対象ウィンドウを前面に出さずに操作、Foreground=前面化して操作、
/// NotApplicable=デスクトップ全体やブラウザー操作など前面/背面の区別が無い場合。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RequestedDelivery {
    Background,
    Foreground,
    NotApplicable,
}

/// The delivery mode actually used by the actuator.
///
/// `Unknown` means an attempt was made but the actuator could not determine
/// whether it delivered in the requested mode. `None` means no delivery was
/// attempted (for example, a refusal).
///
/// 操作の実行機構が実際に使用した配信モード。
///
/// `Unknown` は配信を試みたものの、要求されたモードで
/// 配信したか実行機構が判定できなかったことを表す。
/// `None` は拒否時など、配信を試みていないことを表す。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ActualDelivery {
    Background,
    Foreground,
    NotApplicable,
    Unknown,
}

/// A concrete action transport known to the driver.
///
/// Keep this exhaustive rather than accepting arbitrary strings so a new
/// actuator must choose both its internal identity and published route.
///
/// ドライバーが認識する、具体的なアクションの伝送手段。
///
/// 任意の文字列を受け付けず、取り得る手段を列挙する。実行機構を
/// 追加する際には、内部での識別子と公開する経路を両方選ぶ必要がある。
///
/// 【補足】名前は「OS + API」の形。例: MacosAx*=macOS アクセシビリティ API（AX）、
/// MacosCgEvent*=Core Graphics の合成イベント（Pid=プロセス宛て、Hid=全体入力）、
/// WindowsUia*=UI Automation、WindowsSendInput=OS 全体への入力注入、
/// LinuxAtSpi*=AT-SPI（Linux のアクセシビリティ）、LinuxXTest=X11 の入力合成、
/// BrowserCdp*=Chrome DevTools Protocol 経由のブラウザー操作。
/// `#[cfg(target_os = "macos")]` は条件付きコンパイルで、macOS ビルド時だけ存在するバリアント。
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum ActionTransport {
    AgentCursorOverlay,
    #[cfg(target_os = "macos")]
    MacosAppleEvents,
    MacosAxAction,
    MacosAxValue,
    MacosAxWindowFrame,
    MacosCgEventPid,
    MacosCgEventHid,
    WindowsUiaInvoke,
    WindowsUiaToggle,
    WindowsUiaSelection,
    WindowsUiaExpandCollapse,
    WindowsUiaValue,
    WindowsUiaRangeValue,
    WindowsUiaScroll,
    WindowsMsaaAction,
    WindowsPostMessage,
    WindowsTargetedInjection,
    WindowsSendInput,
    WindowsSetCursorPos,
    WindowsShellExecute,
    WindowsSetWindowPos,
    LinuxAtSpiAction,
    LinuxAtSpiValue,
    LinuxPty,
    LinuxUinput,
    LinuxXSendEvent,
    LinuxXTest,
    LinuxX11ConfigureWindow,
    BrowserCdpInputMouse,
    BrowserCdpInputKey,
    BrowserCdpRuntimeFunction,
}

impl ActionTransport {
    // 【補足】全バリアントの一覧。テストで「すべての伝送手段が公開経路に対応付くか」を
    // 網羅確認するために使う（Rust の enum には標準で全値列挙の機能が無いため手書き）。
    pub const ALL: &'static [Self] = &[
        Self::AgentCursorOverlay,
        #[cfg(target_os = "macos")]
        Self::MacosAppleEvents,
        Self::MacosAxAction,
        Self::MacosAxValue,
        Self::MacosAxWindowFrame,
        Self::MacosCgEventPid,
        Self::MacosCgEventHid,
        Self::WindowsUiaInvoke,
        Self::WindowsUiaToggle,
        Self::WindowsUiaSelection,
        Self::WindowsUiaExpandCollapse,
        Self::WindowsUiaValue,
        Self::WindowsUiaRangeValue,
        Self::WindowsUiaScroll,
        Self::WindowsMsaaAction,
        Self::WindowsPostMessage,
        Self::WindowsTargetedInjection,
        Self::WindowsSendInput,
        Self::WindowsSetCursorPos,
        Self::WindowsShellExecute,
        Self::WindowsSetWindowPos,
        Self::LinuxAtSpiAction,
        Self::LinuxAtSpiValue,
        Self::LinuxPty,
        Self::LinuxUinput,
        Self::LinuxXSendEvent,
        Self::LinuxXTest,
        Self::LinuxX11ConfigureWindow,
        Self::BrowserCdpInputMouse,
        Self::BrowserCdpInputKey,
        Self::BrowserCdpRuntimeFunction,
    ];

    // 【補足】内部の伝送手段を、外部へ公開してよい 6 種類の粗い経路（ActionRoute）に対応付ける。
    // 細かい API 名を外部に出さないための抽象化。`match` が網羅的なので、伝送手段を追加すると
    // ここを更新しない限りコンパイルエラーになる（追加漏れを防ぐ仕組み）。
    pub const fn route(self) -> ActionRoute {
        match self {
            Self::AgentCursorOverlay => ActionRoute::SyntheticEvents,
            #[cfg(target_os = "macos")]
            Self::MacosAppleEvents => ActionRoute::SystemApi,
            Self::MacosAxAction
            | Self::MacosAxValue
            | Self::MacosAxWindowFrame
            | Self::WindowsUiaInvoke
            | Self::WindowsUiaToggle
            | Self::WindowsUiaSelection
            | Self::WindowsUiaExpandCollapse
            | Self::WindowsUiaValue
            | Self::WindowsUiaRangeValue
            | Self::WindowsUiaScroll
            | Self::WindowsMsaaAction
            | Self::LinuxAtSpiAction
            | Self::LinuxAtSpiValue => ActionRoute::Accessibility,
            Self::MacosCgEventPid
            | Self::WindowsPostMessage
            | Self::LinuxPty
            | Self::LinuxUinput
            | Self::LinuxXSendEvent => ActionRoute::SyntheticEvents,
            Self::MacosCgEventHid
            | Self::WindowsTargetedInjection
            | Self::WindowsSendInput
            | Self::WindowsSetCursorPos
            | Self::WindowsShellExecute
            | Self::LinuxXTest => ActionRoute::GlobalInput,
            Self::WindowsSetWindowPos | Self::LinuxX11ConfigureWindow => ActionRoute::SystemApi,
            Self::BrowserCdpRuntimeFunction => ActionRoute::Dom,
            Self::BrowserCdpInputMouse | Self::BrowserCdpInputKey => ActionRoute::TrustedInput,
        }
    }
}

/// A stable route label suitable for projecting internal action truth.
///
/// 実行記録に基づいて外部に提示できる、安定した経路名。
///
/// 【補足】Accessibility=アクセシビリティ API、SyntheticEvents=特定プロセス宛ての合成イベント、
/// GlobalInput=OS 全体への入力（ユーザー操作と競合しうる）、SystemApi=ウィンドウ移動等のシステム API、
/// Dom=ページ内 JavaScript による DOM 操作、TrustedInput=ブラウザーの信頼済み入力イベント（CDP Input）。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ActionRoute {
    Accessibility,
    SyntheticEvents,
    GlobalInput,
    SystemApi,
    Dom,
    TrustedInput,
}

/// Evidence supporting an action effect, intentionally without request data.
///
/// アクションの効果を裏付ける証拠。要求のデータは含めない。
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ActionEvidence {
    pub kind: EvidenceKind,
    pub detail: String,
}

// 【補足】証拠の種類。公開できるのは読み戻し系（Accessibility/Browser/Value）と WindowChange のみで、
// NativeApiResult・ScreenshotComparison・EventReceipt・OperatorObservation は内部診断用
// （projected_evidence() で除外される）。「API が成功を返した」「イベントが届いた」だけでは
// 効果の証明にならない、という考え方。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EvidenceKind {
    AccessibilityReadback,
    BrowserReadback,
    ValueReadback,
    WindowChange,
    NativeApiResult,
    ScreenshotComparison,
    EventReceipt,
    OperatorObservation,
}

/// A failed or superseded transport attempt.
///
/// 失敗したか、後続の試行で置き換えられた伝送の試行。
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ActionAttempt {
    pub transport: ActionTransport,
    pub delivery: ActualDelivery,
    pub detail: Option<String>,
}

/// A deliberate transition between transports.
///
/// ある伝送手段から別の手段への意図的な切り替え。
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ActionFallback {
    pub from: ActionTransport,
    pub to: ActionTransport,
    pub reason: String,
}

/// Escalation undertaken while trying to complete an action.
///
/// アクションを完了するため、より強い手段に切り替えた記録。
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ActionEscalation {
    pub kind: EscalationKind,
    pub detail: Option<String>,
}

// 【補足】呼び出し側（エージェント）に推奨する次の一手の種類。public_result() で
// 公開用の (target, reason) の組に変換される。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EscalationKind {
    ActivateTarget,
    RetryWithPixelTarget,
    RetryWithPageAction,
    RefreshPageState,
    RequestPermission,
    ElevateAccess,
    ExpandCaptureScope,
    PrepareSession,
    RetryWithForegroundDelivery,
}

/// Complete internal accounting for one action execution.
///
/// 1 回のアクション実行についての完全な内部記録。
///
/// 【補足】主なフィールド: effect=効果、transport=最終的に使った伝送手段、
/// requested_delivery / actual_delivery=要求した／実際の配信モード（None は配信未実施）、
/// attempts / fallbacks=失敗した試行と手段の切り替え履歴、evidence=証拠、
/// escalation=推奨する次の一手、delivered_count=部分配信時に届いた件数（文字数など）、
/// detail=診断用の自由記述（公開しない）。
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ActionExecutionRecord {
    pub effect: ActionEffect,
    pub transport: ActionTransport,
    pub requested_delivery: RequestedDelivery,
    pub actual_delivery: Option<ActualDelivery>,
    pub attempts: Vec<ActionAttempt>,
    pub fallbacks: Vec<ActionFallback>,
    pub evidence: Vec<ActionEvidence>,
    pub escalation: Option<ActionEscalation>,
    pub delivered_count: Option<u32>,
    pub detail: Option<String>,
}

impl ActionExecutionRecord {
    pub fn new(
        effect: ActionEffect,
        transport: ActionTransport,
        requested_delivery: RequestedDelivery,
    ) -> Self {
        Self {
            effect,
            transport,
            requested_delivery,
            actual_delivery: None,
            attempts: Vec::new(),
            fallbacks: Vec::new(),
            evidence: Vec::new(),
            escalation: None,
            delivered_count: None,
            detail: None,
        }
    }

    pub fn builder(
        effect: ActionEffect,
        transport: ActionTransport,
        requested_delivery: RequestedDelivery,
    ) -> ActionExecutionRecordBuilder {
        ActionExecutionRecordBuilder::new(effect, transport, requested_delivery)
    }

    // 【補足】記録の整合性チェック（不変条件）。
    // - Confirmed なのに公開可能な証拠が無い → エラー
    // - Partial なのに実配信モードか配信件数が無い → エラー
    // - Refused なのに配信モードや証拠がある → エラー（拒否したなら何も届いていないはず）
    // `match` のガード節 `Pattern if 条件 =>` で、効果ごとに条件付きで分岐している。
    pub fn validate(&self) -> Result<(), ActionRecordValidationError> {
        match self.effect {
            ActionEffect::Confirmed if projected_evidence(&self.evidence).is_none() => {
                Err(ActionRecordValidationError::ConfirmedRequiresEvidence)
            }
            ActionEffect::Partial
                if self.actual_delivery.is_none() || self.delivered_count.is_none() =>
            {
                Err(ActionRecordValidationError::PartialRequiresDeliveredCount)
            }
            ActionEffect::Refused if self.actual_delivery.is_some() => {
                Err(ActionRecordValidationError::RefusedCannotHaveDelivery)
            }
            ActionEffect::Refused if !self.evidence.is_empty() => {
                Err(ActionRecordValidationError::RefusedCannotHaveEvidence)
            }
            _ => Ok(()),
        }
    }

    // 【補足】検証してから、外部公開に適した最小限の形（ActionOutcomeProjection）へ射影する。
    // `?` 演算子は Err ならその場で return する糖衣構文（Java の throws 伝播に近い）。
    pub fn stable_projection(
        &self,
    ) -> Result<ActionOutcomeProjection, ActionRecordValidationError> {
        self.validate()?;
        Ok(ActionOutcomeProjection {
            effect: self.effect,
            route: self.transport.route(),
            delivery: self.actual_delivery.map(|actual| ActionDeliveryProjection {
                actual,
                delivered_count: self.delivered_count,
            }),
            evidence: projected_evidence(&self.evidence),
            escalation: self.escalation.clone(),
        })
    }

    /// Build the closed public action contract from the validated internal
    /// record. This is intentionally constructive: request data, raw
    /// transports, diagnostic detail, and non-publishable evidence never
    /// enter the value that is serialized for MCP or SDK clients.
    ///
    /// 検証済みの内部記録から、公開を認めた項目だけでアクションの
    /// 結果を組み立てる。MCP や SDK クライアント向けに
    /// シリアライズする値には、要求データ、生の伝送手段、
    /// 診断の詳細、公開できない証拠を最初から含めない。
    ///
    /// 【補足】tool.rs から呼ばれ、内部 enum を cua_driver_contract 側の公開 enum へ 1 対 1 で
    /// 変換する。証拠は読み戻し系をすべて "value_readback" にまとめ、detail は含めない。
    /// エスカレーションは (対象, 理由) に変換し、効果が SuspectedNoop の場合は理由を
    /// SuspectedNoop に置き換える。ただし PermissionRequired（権限不足）は意思決定に重要なので残す。
    pub fn public_result(
        &self,
    ) -> Result<cua_driver_contract::ActionResult, ActionRecordValidationError> {
        let projection = self.stable_projection()?;
        Ok(cua_driver_contract::ActionResult {
            effect: match projection.effect {
                ActionEffect::Confirmed => cua_driver_contract::ActionEffect::Confirmed,
                ActionEffect::Partial => cua_driver_contract::ActionEffect::Partial,
                ActionEffect::Unverifiable => cua_driver_contract::ActionEffect::Unverifiable,
                ActionEffect::SuspectedNoop => cua_driver_contract::ActionEffect::SuspectedNoop,
                ActionEffect::Refused => cua_driver_contract::ActionEffect::Refused,
            },
            route: match projection.route {
                ActionRoute::Accessibility => cua_driver_contract::ActionRoute::Accessibility,
                ActionRoute::SyntheticEvents => cua_driver_contract::ActionRoute::SyntheticEvents,
                ActionRoute::GlobalInput => cua_driver_contract::ActionRoute::GlobalInput,
                ActionRoute::SystemApi => cua_driver_contract::ActionRoute::SystemApi,
                ActionRoute::Dom => cua_driver_contract::ActionRoute::Dom,
                ActionRoute::TrustedInput => cua_driver_contract::ActionRoute::TrustedInput,
            },
            delivery: projection
                .delivery
                .map(|delivery| cua_driver_contract::ActionDelivery {
                    mode: match delivery.actual {
                        ActualDelivery::Background => {
                            cua_driver_contract::ActionDeliveryMode::Background
                        }
                        ActualDelivery::Foreground => {
                            cua_driver_contract::ActionDeliveryMode::Foreground
                        }
                        ActualDelivery::NotApplicable => {
                            cua_driver_contract::ActionDeliveryMode::NotApplicable
                        }
                        ActualDelivery::Unknown => cua_driver_contract::ActionDeliveryMode::Unknown,
                    },
                    delivered_count: delivery.delivered_count,
                }),
            evidence: projection.evidence.map(|evidence| {
                evidence
                    .into_iter()
                    .map(|evidence| cua_driver_contract::ActionEvidence {
                        kind: match evidence.kind {
                            ProjectedEvidenceKind::AccessibilityReadback
                            | ProjectedEvidenceKind::BrowserReadback
                            | ProjectedEvidenceKind::ValueReadback => {
                                cua_driver_contract::ActionEvidenceKind::ValueReadback
                            }
                            ProjectedEvidenceKind::WindowChange => {
                                cua_driver_contract::ActionEvidenceKind::WindowChange
                            }
                        },
                    })
                    .collect()
            }),
            escalation: projection.escalation.map(|escalation| {
                use cua_driver_contract::{
                    ActionEscalation, ActionEscalationReason, ActionEscalationTarget,
                };

                let (target, reason) = match escalation.kind {
                    EscalationKind::ActivateTarget
                    | EscalationKind::RetryWithForegroundDelivery => (
                        ActionEscalationTarget::Foreground,
                        ActionEscalationReason::DeliveryFailed,
                    ),
                    EscalationKind::RetryWithPixelTarget => (
                        ActionEscalationTarget::Pixel,
                        ActionEscalationReason::EffectUnconfirmed,
                    ),
                    EscalationKind::RetryWithPageAction => (
                        ActionEscalationTarget::Page,
                        ActionEscalationReason::EffectUnconfirmed,
                    ),
                    EscalationKind::RefreshPageState => (
                        ActionEscalationTarget::Page,
                        ActionEscalationReason::RouteUnavailable,
                    ),
                    EscalationKind::RequestPermission | EscalationKind::ElevateAccess => (
                        ActionEscalationTarget::Session,
                        ActionEscalationReason::PermissionRequired,
                    ),
                    EscalationKind::ExpandCaptureScope => (
                        ActionEscalationTarget::Session,
                        ActionEscalationReason::RouteUnavailable,
                    ),
                    EscalationKind::PrepareSession => (
                        ActionEscalationTarget::Session,
                        ActionEscalationReason::RouteUnavailable,
                    ),
                };
                ActionEscalation {
                    target,
                    reason: if projection.effect == ActionEffect::SuspectedNoop
                        && reason != ActionEscalationReason::PermissionRequired
                    {
                        ActionEscalationReason::SuspectedNoop
                    } else {
                        reason
                    },
                }
            }),
        })
    }

    /// Normalize the legacy hand-written payload at the canonical dispatch
    /// seam before replacing it with the closed public action contract.
    ///
    /// This compatibility adapter is intentionally conservative: it reports
    /// `Unknown` rather than copying a requested delivery mode when the old
    /// payload did not prove what actually happened. Platform producers can
    /// attach a richer record directly as they are migrated.
    ///
    /// 共通のディスパッチ地点で従来の手書きペイロードを
    /// 正規化し、定義済みの項目だけを持つ公開結果に置き換える。
    ///
    /// この互換アダプターは慎重に判定する。旧ペイロードから
    /// 実際の動作を裏付けられない場合、要求の配信モードを
    /// 転記せず `Unknown` を返す。各プラットフォームの
    /// 実装は移行時に、より詳しい記録を直接添付できる。
    ///
    /// 【補足】引数: tool_name=ツール名、args=呼び出し引数、structured=旧実装が返した構造化結果。
    /// 処理手順:
    /// 1. アクション系ツールでなければ None。
    /// 2. 要求配信モード、伝送手段（structured の path/route から推定）、効果、実配信モードを決める。
    ///    伝送手段が推定できなければ None。
    /// 3. delivered_chars があれば delivered_count に入れる。
    /// 4. 値を読み戻して確認できたツールなら証拠を追加する。
    /// 5. escalation.recommended またはブラウザーの拒否コードからエスカレーションを決める。
    /// 6. Partial なのに件数が無ければ None、証拠なしの Confirmed は Unverifiable に格下げ。
    /// 7. validate() に通らなければ None（`.ok()?` で Err を None に変えて早期 return）。
    /// 呼び出し元: tool.rs（ツール実行結果に action_record が付いていない場合）。
    pub fn from_legacy(
        tool_name: &str,
        args: &serde_json::Value,
        structured: &serde_json::Value,
    ) -> Option<Self> {
        if !is_action_tool(tool_name) {
            return None;
        }
        let requested_delivery = requested_delivery(tool_name, args);
        let raw_path = structured
            .get("path")
            .or_else(|| structured.get("route"))
            .and_then(serde_json::Value::as_str);
        let transport = transport_from_legacy(tool_name, args, raw_path)?;
        let effect = legacy_effect(structured);
        let actual_delivery =
            actual_delivery_from_legacy(tool_name, args, structured, raw_path, transport, effect);

        let mut record = Self::new(effect, transport, requested_delivery);
        record.actual_delivery = actual_delivery;
        record.delivered_count = structured
            .get("delivered_chars")
            .or_else(|| structured.pointer("/refusal/detail/delivered_chars"))
            .and_then(serde_json::Value::as_u64)
            .and_then(|count| u32::try_from(count).ok());

        if legacy_has_publishable_readback(tool_name, structured) {
            record.evidence.push(ActionEvidence {
                kind: match transport {
                    #[cfg(target_os = "macos")]
                    ActionTransport::MacosAppleEvents => EvidenceKind::ValueReadback,
                    ActionTransport::BrowserCdpInputMouse
                    | ActionTransport::BrowserCdpInputKey
                    | ActionTransport::BrowserCdpRuntimeFunction => EvidenceKind::BrowserReadback,
                    _ => EvidenceKind::AccessibilityReadback,
                },
                detail: structured
                    .get("verify")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("confirmed")
                    .to_owned(),
            });
        }
        if let Some(escalation) = structured.get("escalation") {
            let recommendation = escalation
                .get("recommended")
                .and_then(serde_json::Value::as_str);
            let kind = match recommendation {
                Some("foreground") => Some(EscalationKind::RetryWithForegroundDelivery),
                Some("px" | "pixel") => Some(EscalationKind::RetryWithPixelTarget),
                Some("page") => Some(EscalationKind::RetryWithPageAction),
                Some("session") => Some(EscalationKind::ExpandCaptureScope),
                _ => None,
            };
            if let Some(kind) = kind {
                record.escalation = Some(ActionEscalation {
                    kind,
                    detail: escalation
                        .get("reason")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_owned),
                });
            }
        } else if let Some(code) = structured
            .pointer("/refusal/code")
            .and_then(serde_json::Value::as_str)
        {
            record.escalation = browser_refusal_escalation(code);
        }
        if effect == ActionEffect::Partial && record.delivered_count.is_none() {
            return None;
        }
        if effect == ActionEffect::Confirmed && projected_evidence(&record.evidence).is_none() {
            // A legacy string claiming "confirmed" without a trusted readback
            // is not enough to preserve that stronger statement.
            // 信頼できる読み戻しがなければ、旧形式の文字列に
            // 「confirmed」とあっても、確認済みと判断するには足りない。
            record.effect = ActionEffect::Unverifiable;
        }
        record.validate().ok()?;
        Some(record)
    }

    /// Explicit internal-only representation for recording and diagnostics.
    /// Keeping this constructor here prevents serde derives from accidentally
    /// turning the rich record into a protocol surface.
    ///
    /// 記録と診断専用の内部表現を明示する。このコンストラクターを
    /// ここに置くことで、serde の自動導出により詳細な記録が
    /// 誤って公開プロトコルに加わるのを防ぐ。
    pub fn debug_json(&self) -> serde_json::Value {
        serde_json::json!({
            "effect": effect_name(self.effect),
            "transport": transport_name(self.transport),
            "route": route_name(self.transport.route()),
            "requested_delivery": requested_delivery_name(self.requested_delivery),
            "actual_delivery": self.actual_delivery.map(actual_delivery_name),
            "delivered_count": self.delivered_count,
            "attempts": self.attempts.iter().map(|attempt| serde_json::json!({
                "transport": transport_name(attempt.transport),
                "delivery": actual_delivery_name(attempt.delivery),
                "detail": attempt.detail,
            })).collect::<Vec<_>>(),
            "fallbacks": self.fallbacks.iter().map(|fallback| serde_json::json!({
                "from": transport_name(fallback.from),
                "to": transport_name(fallback.to),
                "reason": fallback.reason,
            })).collect::<Vec<_>>(),
            "evidence": self.evidence.iter().map(|evidence| serde_json::json!({
                "kind": evidence_kind_name(evidence.kind),
                "detail": evidence.detail,
            })).collect::<Vec<_>>(),
            "escalation": self.escalation.as_ref().map(|escalation| serde_json::json!({
                "kind": escalation_kind_name(escalation.kind),
                "detail": escalation.detail,
            })),
            "detail": self.detail,
        })
    }

    /// Restore the exact internal record sent over an authenticated private
    /// worker hop. This is not a public wire contract: the ordinary MCP/SDK
    /// boundary still publishes only [`Self::public_result`]. Keeping the
    /// codec explicit prevents a blanket serde derive from accidentally
    /// exposing the internal truth layer through `ToolResult`.
    ///
    /// 認証済みの非公開ワーカー接続で送信した内部記録を
    /// 厳密に復元する。通常の MCP／SDK の境界で公開する
    /// のは引き続き [`Self::public_result`] だけである。
    /// 変換処理を明示し、serde の一律の自動導出を通じて内部の
    /// 実行記録が `ToolResult` に露出するのを防ぐ。
    ///
    /// 【補足】debug_json() の出力を逆変換する（往復可能 round-trip）。呼び出し元は
    /// platform-windows/src/uia_worker.rs（別プロセスの UIA ワーカーから記録を受け取る）。
    /// 必須キーが欠けている・未知の名前がある・validate() に失敗する場合は Err(String)。
    /// `.map(..).transpose()?` は Option<Result<T,E>> を Result<Option<T>,E> に入れ替えて
    /// エラーだけを伝播させる Rust の定番イディオム（null 許容かつ型検査ありのフィールド向け）。
    /// `.collect::<Result<Vec<_>, String>>()?` は「1 件でも Err があれば全体を Err」にする集約。
    #[doc(hidden)]
    pub fn from_private_json(value: &serde_json::Value) -> Result<Self, String> {
        let required = |key: &str| {
            value
                .get(key)
                .and_then(serde_json::Value::as_str)
                .ok_or_else(|| format!("private action record missing {key}"))
        };
        let effect = parse_effect_name(required("effect")?)?;
        let transport = parse_transport_name(required("transport")?)?;
        let requested_delivery = parse_requested_delivery_name(required("requested_delivery")?)?;
        let actual_delivery = value
            .get("actual_delivery")
            .filter(|entry| !entry.is_null())
            .map(|entry| {
                entry
                    .as_str()
                    .ok_or_else(|| "private action record has invalid actual_delivery".to_owned())
                    .and_then(parse_actual_delivery_name)
            })
            .transpose()?;
        let delivered_count = value
            .get("delivered_count")
            .filter(|entry| !entry.is_null())
            .map(|entry| {
                entry
                    .as_u64()
                    .and_then(|count| u32::try_from(count).ok())
                    .ok_or_else(|| "private action record has invalid delivered_count".to_owned())
            })
            .transpose()?;
        let detail = value
            .get("detail")
            .filter(|entry| !entry.is_null())
            .map(|entry| {
                entry
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| "private action record has invalid detail".to_owned())
            })
            .transpose()?;

        let attempts = value
            .get("attempts")
            .and_then(serde_json::Value::as_array)
            .ok_or_else(|| "private action record missing attempts".to_owned())?
            .iter()
            .map(|attempt| {
                Ok(ActionAttempt {
                    transport: parse_transport_name(
                        attempt
                            .get("transport")
                            .and_then(serde_json::Value::as_str)
                            .ok_or_else(|| "private action attempt missing transport".to_owned())?,
                    )?,
                    delivery: parse_actual_delivery_name(
                        attempt
                            .get("delivery")
                            .and_then(serde_json::Value::as_str)
                            .ok_or_else(|| "private action attempt missing delivery".to_owned())?,
                    )?,
                    detail: optional_private_string(attempt, "detail")?,
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        let fallbacks = value
            .get("fallbacks")
            .and_then(serde_json::Value::as_array)
            .ok_or_else(|| "private action record missing fallbacks".to_owned())?
            .iter()
            .map(|fallback| {
                Ok(ActionFallback {
                    from: parse_transport_name(
                        fallback
                            .get("from")
                            .and_then(serde_json::Value::as_str)
                            .ok_or_else(|| "private action fallback missing from".to_owned())?,
                    )?,
                    to: parse_transport_name(
                        fallback
                            .get("to")
                            .and_then(serde_json::Value::as_str)
                            .ok_or_else(|| "private action fallback missing to".to_owned())?,
                    )?,
                    reason: fallback
                        .get("reason")
                        .and_then(serde_json::Value::as_str)
                        .ok_or_else(|| "private action fallback missing reason".to_owned())?
                        .to_owned(),
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        let evidence = value
            .get("evidence")
            .and_then(serde_json::Value::as_array)
            .ok_or_else(|| "private action record missing evidence".to_owned())?
            .iter()
            .map(|evidence| {
                Ok(ActionEvidence {
                    kind: parse_evidence_kind_name(
                        evidence
                            .get("kind")
                            .and_then(serde_json::Value::as_str)
                            .ok_or_else(|| "private action evidence missing kind".to_owned())?,
                    )?,
                    detail: evidence
                        .get("detail")
                        .and_then(serde_json::Value::as_str)
                        .ok_or_else(|| "private action evidence missing detail".to_owned())?
                        .to_owned(),
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        let escalation = value
            .get("escalation")
            .filter(|entry| !entry.is_null())
            .map(|escalation| {
                Ok::<ActionEscalation, String>(ActionEscalation {
                    kind: parse_escalation_kind_name(
                        escalation
                            .get("kind")
                            .and_then(serde_json::Value::as_str)
                            .ok_or_else(|| "private action escalation missing kind".to_owned())?,
                    )?,
                    detail: optional_private_string(escalation, "detail")?,
                })
            })
            .transpose()?;

        let record = Self {
            effect,
            transport,
            requested_delivery,
            actual_delivery,
            attempts,
            fallbacks,
            evidence,
            escalation,
            delivered_count,
            detail,
        };
        record
            .validate()
            .map_err(|error| format!("invalid private action record: {error:?}"))?;
        Ok(record)
    }
}

// 【補足】null または欠落なら None、文字列なら Some、それ以外の型ならエラーを返す補助関数。
fn optional_private_string(value: &serde_json::Value, key: &str) -> Result<Option<String>, String> {
    value
        .get(key)
        .filter(|entry| !entry.is_null())
        .map(|entry| {
            entry
                .as_str()
                .map(str::to_owned)
                .ok_or_else(|| format!("private action record has invalid {key}"))
        })
        .transpose()
}

// 【補足】以下の parse_*_name 関数は、debug_json() が出力する snake_case 名を enum に戻す。
// 逆方向は後半の *_name 関数（effect_name など）。両者の対応がずれると往復テストが失敗する。
fn parse_effect_name(value: &str) -> Result<ActionEffect, String> {
    match value {
        "confirmed" => Ok(ActionEffect::Confirmed),
        "partial" => Ok(ActionEffect::Partial),
        "unverifiable" => Ok(ActionEffect::Unverifiable),
        "suspected_noop" => Ok(ActionEffect::SuspectedNoop),
        "refused" => Ok(ActionEffect::Refused),
        _ => Err(format!("unknown private action effect {value}")),
    }
}

fn parse_requested_delivery_name(value: &str) -> Result<RequestedDelivery, String> {
    match value {
        "background" => Ok(RequestedDelivery::Background),
        "foreground" => Ok(RequestedDelivery::Foreground),
        "not_applicable" => Ok(RequestedDelivery::NotApplicable),
        _ => Err(format!("unknown private requested delivery {value}")),
    }
}

fn parse_actual_delivery_name(value: &str) -> Result<ActualDelivery, String> {
    match value {
        "background" => Ok(ActualDelivery::Background),
        "foreground" => Ok(ActualDelivery::Foreground),
        "not_applicable" => Ok(ActualDelivery::NotApplicable),
        "unknown" => Ok(ActualDelivery::Unknown),
        _ => Err(format!("unknown private actual delivery {value}")),
    }
}

fn parse_transport_name(value: &str) -> Result<ActionTransport, String> {
    let transport = match value {
        "agent_cursor_overlay" => ActionTransport::AgentCursorOverlay,
        #[cfg(target_os = "macos")]
        "macos_apple_events" => ActionTransport::MacosAppleEvents,
        "macos_ax_action" => ActionTransport::MacosAxAction,
        "macos_ax_value" => ActionTransport::MacosAxValue,
        "macos_ax_window_frame" => ActionTransport::MacosAxWindowFrame,
        "macos_cg_event_pid" => ActionTransport::MacosCgEventPid,
        "macos_cg_event_hid" => ActionTransport::MacosCgEventHid,
        "windows_uia_invoke" => ActionTransport::WindowsUiaInvoke,
        "windows_uia_toggle" => ActionTransport::WindowsUiaToggle,
        "windows_uia_selection" => ActionTransport::WindowsUiaSelection,
        "windows_uia_expand_collapse" => ActionTransport::WindowsUiaExpandCollapse,
        "windows_uia_value" => ActionTransport::WindowsUiaValue,
        "windows_uia_range_value" => ActionTransport::WindowsUiaRangeValue,
        "windows_uia_scroll" => ActionTransport::WindowsUiaScroll,
        "windows_msaa_action" => ActionTransport::WindowsMsaaAction,
        "windows_post_message" => ActionTransport::WindowsPostMessage,
        "windows_targeted_injection" => ActionTransport::WindowsTargetedInjection,
        "windows_send_input" => ActionTransport::WindowsSendInput,
        "windows_set_cursor_pos" => ActionTransport::WindowsSetCursorPos,
        "windows_shell_execute" => ActionTransport::WindowsShellExecute,
        "windows_set_window_pos" => ActionTransport::WindowsSetWindowPos,
        "linux_at_spi_action" => ActionTransport::LinuxAtSpiAction,
        "linux_at_spi_value" => ActionTransport::LinuxAtSpiValue,
        "linux_pty" => ActionTransport::LinuxPty,
        "linux_uinput" => ActionTransport::LinuxUinput,
        "linux_x_send_event" => ActionTransport::LinuxXSendEvent,
        "linux_x_test" => ActionTransport::LinuxXTest,
        "linux_x11_configure_window" => ActionTransport::LinuxX11ConfigureWindow,
        "browser_cdp_input_mouse" => ActionTransport::BrowserCdpInputMouse,
        "browser_cdp_input_key" => ActionTransport::BrowserCdpInputKey,
        "browser_cdp_runtime_function" => ActionTransport::BrowserCdpRuntimeFunction,
        _ => return Err(format!("unknown private action transport {value}")),
    };
    Ok(transport)
}

fn parse_evidence_kind_name(value: &str) -> Result<EvidenceKind, String> {
    match value {
        "accessibility_readback" => Ok(EvidenceKind::AccessibilityReadback),
        "browser_readback" => Ok(EvidenceKind::BrowserReadback),
        "value_readback" => Ok(EvidenceKind::ValueReadback),
        "window_change" => Ok(EvidenceKind::WindowChange),
        "native_api_result" => Ok(EvidenceKind::NativeApiResult),
        "screenshot_comparison" => Ok(EvidenceKind::ScreenshotComparison),
        "event_receipt" => Ok(EvidenceKind::EventReceipt),
        "operator_observation" => Ok(EvidenceKind::OperatorObservation),
        _ => Err(format!("unknown private action evidence kind {value}")),
    }
}

fn parse_escalation_kind_name(value: &str) -> Result<EscalationKind, String> {
    match value {
        "activate_target" => Ok(EscalationKind::ActivateTarget),
        "retry_with_pixel_target" => Ok(EscalationKind::RetryWithPixelTarget),
        "retry_with_page_action" => Ok(EscalationKind::RetryWithPageAction),
        "refresh_page_state" => Ok(EscalationKind::RefreshPageState),
        "request_permission" => Ok(EscalationKind::RequestPermission),
        "elevate_access" => Ok(EscalationKind::ElevateAccess),
        "expand_capture_scope" => Ok(EscalationKind::ExpandCaptureScope),
        "prepare_session" => Ok(EscalationKind::PrepareSession),
        "retry_with_foreground_delivery" => Ok(EscalationKind::RetryWithForegroundDelivery),
        _ => Err(format!("unknown private action escalation kind {value}")),
    }
}

// 【補足】ActionResult を返す「アクション系ツール」かどうか。判定表は契約クレート側にある。
pub fn is_action_tool(tool_name: &str) -> bool {
    cua_driver_contract::is_action_result_tool(tool_name)
}

// 【補足】引数から要求配信モードを推定する。delivery_mode 明示が最優先、次に
// scope=desktop（デスクトップ全体操作）とブラウザー系ツールは NotApplicable、それ以外は Background。
fn requested_delivery(tool_name: &str, args: &serde_json::Value) -> RequestedDelivery {
    match args
        .get("delivery_mode")
        .and_then(serde_json::Value::as_str)
    {
        Some("foreground") => RequestedDelivery::Foreground,
        Some("background") => RequestedDelivery::Background,
        _ if args.get("scope").and_then(serde_json::Value::as_str) == Some("desktop") => {
            RequestedDelivery::NotApplicable
        }
        _ if matches!(
            tool_name,
            "browser_click" | "browser_pointer" | "browser_type"
        ) =>
        {
            RequestedDelivery::NotApplicable
        }
        _ => RequestedDelivery::Background,
    }
}

// 【補足】旧形式の結果から効果を決める。status="refused" の場合、ブラウザー入力が途中まで
// 届いた（browser_input_incomplete かつ delivered_chars>0）なら Partial、それ以外は Refused。
// それ以外は effect 文字列を見て、不明なら最も保守的な Unverifiable にする。
fn legacy_effect(structured: &serde_json::Value) -> ActionEffect {
    if structured.get("status").and_then(serde_json::Value::as_str) == Some("refused") {
        let is_partial = structured
            .pointer("/refusal/code")
            .and_then(serde_json::Value::as_str)
            == Some("browser_input_incomplete")
            && structured
                .pointer("/refusal/detail/delivered_chars")
                .and_then(serde_json::Value::as_u64)
                .is_some_and(|count| count > 0);
        return if is_partial {
            ActionEffect::Partial
        } else {
            ActionEffect::Refused
        };
    }
    match structured.get("effect").and_then(serde_json::Value::as_str) {
        Some("confirmed") => ActionEffect::Confirmed,
        Some("partial") => ActionEffect::Partial,
        Some("suspected_noop") => ActionEffect::SuspectedNoop,
        Some("refused") => ActionEffect::Refused,
        _ => ActionEffect::Unverifiable,
    }
}

// 【補足】ブラウザー操作の拒否コードを、推奨エスカレーションに変換する。
// 同意・オリジン範囲外 → 権限要求、接続/セットアップ問題 → セッション準備、
// タブや要素参照が古い・曖昧 → ページ状態の再取得。該当なしは None。
fn browser_refusal_escalation(code: &str) -> Option<ActionEscalation> {
    let kind = match code {
        "browser_consent_required" | "browser_consent_revoked" | "browser_origin_outside_scope" => {
            EscalationKind::RequestPermission
        }
        "browser_requires_setup"
        | "browser_route_unavailable"
        | "browser_endpoint_owner_mismatch"
        | "browser_reconnect_exhausted" => EscalationKind::PrepareSession,
        "browser_binding_ambiguous"
        | "browser_binding_stale"
        | "browser_wrong_target_refused"
        | "browser_tab_required"
        | "browser_tab_not_found"
        | "browser_ref_stale"
        | "browser_input_trust_unavailable"
        | "browser_action_unavailable" => EscalationKind::RefreshPageState,
        // A delivered prefix is already represented by `effect: partial` and
        // `delivery.delivered_count`; verification decides whether to stop.
        // 先頭の一部だけを配信したことはすでに `effect: partial` と
        // `delivery.delivered_count` で表している。処理を止めるかどうかは検証時に判断する。
        "browser_input_incomplete" => return None,
        _ => return None,
    };
    Some(ActionEscalation { kind, detail: None })
}

/// Legacy `verified` was not a sufficient proof by itself: some action
/// producers used it as a delivery acknowledgement. Value-changing tools may
/// promote that bit when their platform implementation compares a fresh value
/// against the request. A click may do so only when the producer also declares
/// explicit accessibility read-back evidence, as the macOS collection-item
/// selection fallback does after observing `AXSelected`.
/// Native Apple Events save also compares the document's modified state.
///
/// 従来の `verified` フラグだけでは効果を証明できなかった。配信の
/// 受領確認に使う実装もあったためである。値を変えるツールでは、
/// プラットフォーム側で新たに読み出した値を要求と照合していれば、
/// 効果の確認に使える。クリックの場合は、アクセシビリティ API で
/// 読み戻した証拠を実装が明示した場合に限る。macOS でコレクション項目を
/// 代替手段で選択し、`AXSelected` を観測するのがその例である。
/// ネイティブの Apple Events による保存も、文書の変更状態を照合する。
///
/// 【補足】true を返す条件（すべて満たす必要あり）:
/// 1. 値を変えるツール（type_text / set_value、macOS では apple_events 経由の hotkey も）か、
///    accessibility_readback 証拠を明示した click であること。
/// 2. verified が true であること。
/// 3. effect が "confirmed" であること。
fn legacy_has_publishable_readback(tool_name: &str, structured: &serde_json::Value) -> bool {
    let value_readback_tool = matches!(tool_name, "type_text" | "type_text_chars" | "set_value");
    #[cfg(target_os = "macos")]
    let value_readback_tool = value_readback_tool
        || (tool_name == "hotkey"
            && structured.get("path").and_then(serde_json::Value::as_str) == Some("apple_events"));
    let click_selection_readback = tool_name == "click"
        && structured
            .get("evidence")
            .and_then(serde_json::Value::as_array)
            .is_some_and(|evidence| {
                evidence.iter().any(|item| {
                    item.get("kind").and_then(serde_json::Value::as_str)
                        == Some("accessibility_readback")
                })
            });

    (value_readback_tool || click_selection_readback)
        && structured
            .get("verified")
            .and_then(serde_json::Value::as_bool)
            == Some(true)
        && structured.get("effect").and_then(serde_json::Value::as_str) == Some("confirmed")
}

// 【補足】旧形式の path（例: "ax", "uia", "cgevent", "xtest"）とツール名・引数から伝送手段を推定する。
// 同じ path でも OS（`cfg!(target_os = ...)` は実行ビルドの OS を判定する定数式）や
// delivery_mode=foreground かどうかで変わる。path が空の場合はツール名と scope から推定し、
// 既知のパターンに当てはまらなければ None（記録を作らない）。
fn transport_from_legacy(
    tool_name: &str,
    args: &serde_json::Value,
    raw_path: Option<&str>,
) -> Option<ActionTransport> {
    let path = raw_path.unwrap_or("");
    let transport = match path {
        #[cfg(target_os = "macos")]
        "apple_events" => ActionTransport::MacosAppleEvents,
        "ax" | "ax_fg" => {
            if cfg!(target_os = "macos") {
                if matches!(tool_name, "type_text" | "type_text_chars" | "set_value") {
                    ActionTransport::MacosAxValue
                } else {
                    ActionTransport::MacosAxAction
                }
            } else if cfg!(target_os = "windows") {
                if matches!(tool_name, "type_text" | "type_text_chars" | "set_value") {
                    ActionTransport::WindowsUiaValue
                } else {
                    ActionTransport::WindowsUiaInvoke
                }
            } else {
                if matches!(tool_name, "type_text" | "type_text_chars" | "set_value") {
                    ActionTransport::LinuxAtSpiValue
                } else {
                    ActionTransport::LinuxAtSpiAction
                }
            }
        }
        "uia" if tool_name == "scroll" => ActionTransport::WindowsUiaScroll,
        "uia" => ActionTransport::WindowsUiaInvoke,
        "uia_expand_collapse" => ActionTransport::WindowsUiaExpandCollapse,
        "msaa" => ActionTransport::WindowsMsaaAction,
        "post_message" | "PostMessage" => ActionTransport::WindowsPostMessage,
        "SendInput" => ActionTransport::WindowsSendInput,
        "SetCursorPos" => ActionTransport::WindowsSetCursorPos,
        "atspi" | "x11_atspi" => ActionTransport::LinuxAtSpiAction,
        "pty" => ActionTransport::LinuxPty,
        "x11_pixel" | "x11_pixel_fg" | "x11_xtest_fg" | "xtest" | "xtest_desktop" => {
            ActionTransport::LinuxXTest
        }
        "hid" | "cgevent_hid" | "cgevent_fg" => ActionTransport::MacosCgEventHid,
        "cgevent" => {
            if args
                .get("delivery_mode")
                .and_then(serde_json::Value::as_str)
                == Some("foreground")
            {
                ActionTransport::MacosCgEventHid
            } else {
                ActionTransport::MacosCgEventPid
            }
        }
        "dom_event" => ActionTransport::BrowserCdpRuntimeFunction,
        "trusted" => ActionTransport::BrowserCdpInputMouse,
        "key_events" | "key_events_fg" => {
            let foreground = path.ends_with("_fg")
                || args
                    .get("delivery_mode")
                    .and_then(serde_json::Value::as_str)
                    == Some("foreground");
            if cfg!(target_os = "macos") {
                if foreground {
                    ActionTransport::MacosCgEventHid
                } else {
                    ActionTransport::MacosCgEventPid
                }
            } else if cfg!(target_os = "windows") {
                if foreground {
                    ActionTransport::WindowsSendInput
                } else {
                    ActionTransport::WindowsPostMessage
                }
            } else {
                if foreground {
                    ActionTransport::LinuxXTest
                } else {
                    ActionTransport::LinuxXSendEvent
                }
            }
        }
        "pixel" => {
            if cfg!(target_os = "macos") {
                if args
                    .get("delivery_mode")
                    .and_then(serde_json::Value::as_str)
                    == Some("foreground")
                {
                    ActionTransport::MacosCgEventHid
                } else {
                    ActionTransport::MacosCgEventPid
                }
            } else if cfg!(target_os = "windows") {
                if args
                    .get("delivery_mode")
                    .and_then(serde_json::Value::as_str)
                    == Some("foreground")
                {
                    ActionTransport::WindowsSendInput
                } else {
                    ActionTransport::WindowsTargetedInjection
                }
            } else {
                ActionTransport::LinuxXTest
            }
        }
        "" if matches!(tool_name, "browser_click" | "browser_pointer") => {
            if args.get("input_route").and_then(serde_json::Value::as_str) == Some("dom_event") {
                ActionTransport::BrowserCdpRuntimeFunction
            } else {
                ActionTransport::BrowserCdpInputMouse
            }
        }
        "" if tool_name == "browser_type" => ActionTransport::BrowserCdpInputKey,
        "" if tool_name == "move_cursor"
            && args.get("scope").and_then(serde_json::Value::as_str) != Some("desktop") =>
        {
            ActionTransport::AgentCursorOverlay
        }
        "" if args.get("scope").and_then(serde_json::Value::as_str) == Some("desktop") => {
            if cfg!(target_os = "macos") {
                ActionTransport::MacosCgEventHid
            } else if cfg!(target_os = "windows") {
                ActionTransport::WindowsSendInput
            } else {
                ActionTransport::LinuxXTest
            }
        }
        "" if matches!(
            tool_name,
            "type_text" | "type_text_chars" | "press_key" | "hotkey"
        ) =>
        {
            if cfg!(target_os = "macos") {
                ActionTransport::MacosCgEventPid
            } else if cfg!(target_os = "windows") {
                if args
                    .get("delivery_mode")
                    .and_then(serde_json::Value::as_str)
                    == Some("foreground")
                {
                    ActionTransport::WindowsSendInput
                } else {
                    ActionTransport::WindowsPostMessage
                }
            } else {
                ActionTransport::LinuxXSendEvent
            }
        }
        "" if tool_name == "set_value" => {
            if cfg!(target_os = "macos") {
                ActionTransport::MacosAxValue
            } else if cfg!(target_os = "windows") {
                ActionTransport::WindowsUiaValue
            } else {
                ActionTransport::LinuxAtSpiValue
            }
        }
        "" if matches!(
            tool_name,
            "click"
                | "double_click"
                | "right_click"
                | "scroll"
                | "drag"
                | "mouse_drag"
                | "parallel_mouse_drag"
                | "mouse_button_down"
                | "mouse_button_up"
        ) =>
        {
            if cfg!(target_os = "macos") {
                if args
                    .get("delivery_mode")
                    .and_then(serde_json::Value::as_str)
                    == Some("foreground")
                {
                    ActionTransport::MacosCgEventHid
                } else {
                    ActionTransport::MacosCgEventPid
                }
            } else if cfg!(target_os = "windows") {
                if args
                    .get("delivery_mode")
                    .and_then(serde_json::Value::as_str)
                    == Some("foreground")
                {
                    ActionTransport::WindowsSendInput
                } else {
                    ActionTransport::WindowsTargetedInjection
                }
            } else {
                ActionTransport::LinuxXTest
            }
        }
        _ => return None,
    };
    Some(transport)
}

// 【補足】旧形式から実配信モードを決める。優先順位:
// 1. Refused なら None（配信していない）。
// 2. ブラウザー系ツールは Background、カーソルオーバーレイやデスクトップ操作は NotApplicable。
// 3. structured_delivery_mode() で明示モードが分かればそれ。
// 4. path が _fg で終わる／hid・SendInput 系なら Foreground、他の path なら Background、
//    path 自体が無ければ Unknown（要求モードを根拠なく転記しない）。
fn actual_delivery_from_legacy(
    tool_name: &str,
    args: &serde_json::Value,
    structured: &serde_json::Value,
    raw_path: Option<&str>,
    transport: ActionTransport,
    effect: ActionEffect,
) -> Option<ActualDelivery> {
    if effect == ActionEffect::Refused {
        return None;
    }
    if matches!(
        tool_name,
        "browser_click" | "browser_pointer" | "browser_type"
    ) {
        return Some(ActualDelivery::Background);
    }
    if transport == ActionTransport::AgentCursorOverlay
        || args.get("scope").and_then(serde_json::Value::as_str) == Some("desktop")
    {
        return Some(ActualDelivery::NotApplicable);
    }
    match structured_delivery_mode(args, structured) {
        Some(delivery) => return Some(delivery),
        None => {}
    }
    match raw_path {
        Some(path) if path.ends_with("_fg") => Some(ActualDelivery::Foreground),
        Some("hid" | "cgevent_hid" | "SendInput") => Some(ActualDelivery::Foreground),
        Some(_) => Some(ActualDelivery::Background),
        None => Some(ActualDelivery::Unknown),
    }
}

/// Successful legacy foreground branches either complete their activation and
/// dispatch or return an error. The request therefore identifies the executed
/// branch even when the old payload omitted a path or reused a background path
/// label such as Windows `pixel`. Prefer an explicit producer-emitted mode when
/// one exists.
///
/// 旧形式のフォアグラウンド処理では、アクティブ化と
/// ディスパッチを完了するかエラーを返す。成功時は、経路が
/// ペイロードにない場合や Windows の `pixel` など背景処理の
/// ラベルを再利用した場合でも、要求から実行経路を特定できる。
/// 実装が明示的にモードを返したときはそちらを優先する。
fn structured_delivery_mode(
    args: &serde_json::Value,
    structured: &serde_json::Value,
) -> Option<ActualDelivery> {
    let mode = structured
        .get("delivery_mode")
        .or_else(|| args.get("delivery_mode"))
        .and_then(serde_json::Value::as_str);
    match mode {
        Some("foreground") => Some(ActualDelivery::Foreground),
        Some("background") if structured.get("delivery_mode").is_some() => {
            Some(ActualDelivery::Background)
        }
        // A requested background mode alone is not proof when the legacy
        // producer returned no route. Keep it unknown until the path branch
        // below establishes background delivery.
        // 旧実装が経路を返していない場合、バックグラウンドモードを
        // 要求した事実だけでは配信を裏付けられない。
        // 以下の経路別判定で確認できるまでは不明とする。
        _ => None,
    }
}

// 【補足】証拠のうち公開してよい種類だけを残す。1 件も残らなければ None を返し、
// validate() で「Confirmed には公開可能な証拠が必須」の判定に使われる。
// `(!evidence.is_empty()).then_some(evidence)` は「条件が真なら Some(値)、偽なら None」。
fn projected_evidence(evidence: &[ActionEvidence]) -> Option<Vec<ActionEvidenceProjection>> {
    let evidence: Vec<_> = evidence
        .iter()
        .filter_map(|evidence| {
            let kind = match evidence.kind {
                EvidenceKind::AccessibilityReadback => ProjectedEvidenceKind::AccessibilityReadback,
                EvidenceKind::BrowserReadback => ProjectedEvidenceKind::BrowserReadback,
                EvidenceKind::ValueReadback => ProjectedEvidenceKind::ValueReadback,
                EvidenceKind::WindowChange => ProjectedEvidenceKind::WindowChange,
                EvidenceKind::NativeApiResult
                | EvidenceKind::ScreenshotComparison
                | EvidenceKind::EventReceipt
                | EvidenceKind::OperatorObservation => return None,
            };
            Some(ActionEvidenceProjection {
                kind,
                detail: evidence.detail.clone(),
            })
        })
        .collect();
    (!evidence.is_empty()).then_some(evidence)
}

// 【補足】以下の *_name 関数は enum を snake_case 文字列にする（debug_json() 用）。
fn effect_name(effect: ActionEffect) -> &'static str {
    match effect {
        ActionEffect::Confirmed => "confirmed",
        ActionEffect::Partial => "partial",
        ActionEffect::Unverifiable => "unverifiable",
        ActionEffect::SuspectedNoop => "suspected_noop",
        ActionEffect::Refused => "refused",
    }
}

fn route_name(route: ActionRoute) -> &'static str {
    match route {
        ActionRoute::Accessibility => "accessibility",
        ActionRoute::SyntheticEvents => "synthetic_events",
        ActionRoute::GlobalInput => "global_input",
        ActionRoute::SystemApi => "system_api",
        ActionRoute::Dom => "dom",
        ActionRoute::TrustedInput => "trusted_input",
    }
}

fn requested_delivery_name(delivery: RequestedDelivery) -> &'static str {
    match delivery {
        RequestedDelivery::Background => "background",
        RequestedDelivery::Foreground => "foreground",
        RequestedDelivery::NotApplicable => "not_applicable",
    }
}

fn actual_delivery_name(delivery: ActualDelivery) -> &'static str {
    match delivery {
        ActualDelivery::Background => "background",
        ActualDelivery::Foreground => "foreground",
        ActualDelivery::NotApplicable => "not_applicable",
        ActualDelivery::Unknown => "unknown",
    }
}

fn evidence_kind_name(kind: EvidenceKind) -> &'static str {
    match kind {
        EvidenceKind::AccessibilityReadback => "accessibility_readback",
        EvidenceKind::BrowserReadback => "browser_readback",
        EvidenceKind::ValueReadback => "value_readback",
        EvidenceKind::WindowChange => "window_change",
        EvidenceKind::NativeApiResult => "native_api_result",
        EvidenceKind::ScreenshotComparison => "screenshot_comparison",
        EvidenceKind::EventReceipt => "event_receipt",
        EvidenceKind::OperatorObservation => "operator_observation",
    }
}

fn escalation_kind_name(kind: EscalationKind) -> &'static str {
    match kind {
        EscalationKind::ActivateTarget => "activate_target",
        EscalationKind::RetryWithPixelTarget => "retry_with_pixel_target",
        EscalationKind::RetryWithPageAction => "retry_with_page_action",
        EscalationKind::RefreshPageState => "refresh_page_state",
        EscalationKind::RequestPermission => "request_permission",
        EscalationKind::ElevateAccess => "elevate_access",
        EscalationKind::ExpandCaptureScope => "expand_capture_scope",
        EscalationKind::PrepareSession => "prepare_session",
        EscalationKind::RetryWithForegroundDelivery => "retry_with_foreground_delivery",
    }
}

fn transport_name(transport: ActionTransport) -> &'static str {
    match transport {
        ActionTransport::AgentCursorOverlay => "agent_cursor_overlay",
        #[cfg(target_os = "macos")]
        ActionTransport::MacosAppleEvents => "macos_apple_events",
        ActionTransport::MacosAxAction => "macos_ax_action",
        ActionTransport::MacosAxValue => "macos_ax_value",
        ActionTransport::MacosAxWindowFrame => "macos_ax_window_frame",
        ActionTransport::MacosCgEventPid => "macos_cg_event_pid",
        ActionTransport::MacosCgEventHid => "macos_cg_event_hid",
        ActionTransport::WindowsUiaInvoke => "windows_uia_invoke",
        ActionTransport::WindowsUiaToggle => "windows_uia_toggle",
        ActionTransport::WindowsUiaSelection => "windows_uia_selection",
        ActionTransport::WindowsUiaExpandCollapse => "windows_uia_expand_collapse",
        ActionTransport::WindowsUiaValue => "windows_uia_value",
        ActionTransport::WindowsUiaRangeValue => "windows_uia_range_value",
        ActionTransport::WindowsUiaScroll => "windows_uia_scroll",
        ActionTransport::WindowsMsaaAction => "windows_msaa_action",
        ActionTransport::WindowsPostMessage => "windows_post_message",
        ActionTransport::WindowsTargetedInjection => "windows_targeted_injection",
        ActionTransport::WindowsSendInput => "windows_send_input",
        ActionTransport::WindowsSetCursorPos => "windows_set_cursor_pos",
        ActionTransport::WindowsShellExecute => "windows_shell_execute",
        ActionTransport::WindowsSetWindowPos => "windows_set_window_pos",
        ActionTransport::LinuxAtSpiAction => "linux_at_spi_action",
        ActionTransport::LinuxAtSpiValue => "linux_at_spi_value",
        ActionTransport::LinuxPty => "linux_pty",
        ActionTransport::LinuxUinput => "linux_uinput",
        ActionTransport::LinuxXSendEvent => "linux_x_send_event",
        ActionTransport::LinuxXTest => "linux_x_test",
        ActionTransport::LinuxX11ConfigureWindow => "linux_x11_configure_window",
        ActionTransport::BrowserCdpInputMouse => "browser_cdp_input_mouse",
        ActionTransport::BrowserCdpInputKey => "browser_cdp_input_key",
        ActionTransport::BrowserCdpRuntimeFunction => "browser_cdp_runtime_function",
    }
}

/// Builder that requires callers to state both effect and selected transport.
///
/// 呼び出し元に、効果と選択した伝送手段の両方の指定を求めるビルダー。
///
/// 【補足】`struct X(T)` はタプル構造体で、中身に `self.0` でアクセスする。各メソッドは
/// `mut self` で所有権を受け取り Self を返すため、`builder(..).actual_delivery(..).build()` と
/// メソッドチェーンで書ける（Java の Builder パターンと同じ使い方）。build() で validate() を実行する。
#[derive(Clone, Debug)]
pub struct ActionExecutionRecordBuilder(ActionExecutionRecord);

impl ActionExecutionRecordBuilder {
    pub fn new(
        effect: ActionEffect,
        transport: ActionTransport,
        requested_delivery: RequestedDelivery,
    ) -> Self {
        Self(ActionExecutionRecord::new(
            effect,
            transport,
            requested_delivery,
        ))
    }

    pub fn actual_delivery(mut self, delivery: ActualDelivery) -> Self {
        self.0.actual_delivery = Some(delivery);
        self
    }

    pub fn attempt(mut self, attempt: ActionAttempt) -> Self {
        self.0.attempts.push(attempt);
        self
    }

    pub fn fallback(mut self, fallback: ActionFallback) -> Self {
        self.0.fallbacks.push(fallback);
        self
    }

    pub fn evidence(mut self, evidence: ActionEvidence) -> Self {
        self.0.evidence.push(evidence);
        self
    }

    pub fn escalation(mut self, escalation: ActionEscalation) -> Self {
        self.0.escalation = Some(escalation);
        self
    }

    pub fn delivered_count(mut self, delivered_count: u32) -> Self {
        self.0.delivered_count = Some(delivered_count);
        self
    }

    pub fn detail(mut self, detail: impl Into<String>) -> Self {
        self.0.detail = Some(detail.into());
        self
    }

    pub fn build(self) -> Result<ActionExecutionRecord, ActionRecordValidationError> {
        self.0.validate()?;
        Ok(self.0)
    }
}

/// Projection deliberately excludes request target, coordinates, and scope.
///
/// 公開する項目からは要求先、座標、スコープを意図的に除く。
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ActionOutcomeProjection {
    pub effect: ActionEffect,
    pub route: ActionRoute,
    pub delivery: Option<ActionDeliveryProjection>,
    pub evidence: Option<Vec<ActionEvidenceProjection>>,
    pub escalation: Option<ActionEscalation>,
}

/// Published delivery accounting; the original request is intentionally absent.
///
/// 公開用の配信記録。元の要求は含めない。
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ActionDeliveryProjection {
    pub actual: ActualDelivery,
    pub delivered_count: Option<u32>,
}

/// Evidence families that may appear in the stable projection.
///
/// 安定した公開形式に含められる証拠の種類。
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ActionEvidenceProjection {
    pub kind: ProjectedEvidenceKind,
    pub detail: String,
}

// 【補足】公開してよい証拠の種類（EvidenceKind の部分集合）。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProjectedEvidenceKind {
    AccessibilityReadback,
    BrowserReadback,
    ValueReadback,
    WindowChange,
}

// 【補足】validate() が返すエラー。各バリアントは validate() の不変条件 1 つに対応する。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ActionRecordValidationError {
    ConfirmedRequiresEvidence,
    PartialRequiresDeliveredCount,
    RefusedCannotHaveDelivery,
    RefusedCannotHaveEvidence,
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】テスト用の公開可能な証拠（アクセシビリティ読み戻し）を作るヘルパー。
    fn evidence() -> ActionEvidence {
        ActionEvidence {
            kind: EvidenceKind::AccessibilityReadback,
            detail: "value changed".to_owned(),
        }
    }

    // 【補足】effect_from_value_readback の判定表を全パターン検証する。特に「読み戻し不可なら
    // confirmed=true でも Confirmed にしない」ことで、観測していない成功を主張しないことを保証する。
    #[test]
    fn value_readback_never_claims_unobserved_success() {
        assert_eq!(
            effect_from_value_readback(true, false, true),
            ActionEffect::Confirmed
        );
        assert_eq!(
            effect_from_value_readback(false, true, true),
            ActionEffect::Unverifiable
        );
        assert_eq!(
            effect_from_value_readback(false, false, false),
            ActionEffect::Unverifiable
        );
        assert_eq!(
            effect_from_value_readback(true, false, false),
            ActionEffect::Unverifiable
        );
        assert_eq!(
            effect_from_value_readback(false, false, true),
            ActionEffect::SuspectedNoop
        );
    }

    // 【補足】全伝送手段が公開経路に対応し、debug_json() → from_private_json() で元の記録に
    // 完全に戻ること（往復性）、そして 6 種類すべての経路が実際に使われていることを検証する。
    #[test]
    fn every_transport_maps_to_one_of_the_six_stable_routes() {
        let mut routes = Vec::new();
        for transport in ActionTransport::ALL {
            let record = ActionExecutionRecord::builder(
                ActionEffect::Unverifiable,
                *transport,
                RequestedDelivery::Foreground,
            )
            .actual_delivery(ActualDelivery::Unknown)
            .build()
            .unwrap();
            let route = record.stable_projection().unwrap().route;
            assert_eq!(route, transport.route());
            assert_eq!(
                ActionExecutionRecord::from_private_json(&record.debug_json()).unwrap(),
                record
            );
            routes.push(route);
        }
        assert!(routes.contains(&ActionRoute::Accessibility));
        assert!(routes.contains(&ActionRoute::SyntheticEvents));
        assert!(routes.contains(&ActionRoute::GlobalInput));
        assert!(routes.contains(&ActionRoute::SystemApi));
        assert!(routes.contains(&ActionRoute::Dom));
        assert!(routes.contains(&ActionRoute::TrustedInput));
    }

    // 【補足】attempts・fallbacks 等を含む複雑な記録でも、ワーカー間通信用の
    // 変換（debug_json / from_private_json）で情報が欠けずに往復できることを検証する。
    #[test]
    fn private_worker_codec_round_trips_the_internal_record() {
        let record = ActionExecutionRecord::builder(
            ActionEffect::Unverifiable,
            ActionTransport::WindowsUiaExpandCollapse,
            RequestedDelivery::Background,
        )
        .actual_delivery(ActualDelivery::Background)
        .attempt(ActionAttempt {
            transport: ActionTransport::WindowsUiaInvoke,
            delivery: ActualDelivery::Background,
            detail: Some("invoke was unavailable".to_owned()),
        })
        .fallback(ActionFallback {
            from: ActionTransport::WindowsUiaInvoke,
            to: ActionTransport::WindowsUiaExpandCollapse,
            reason: "advertised expand action".to_owned(),
        })
        .evidence(ActionEvidence {
            kind: EvidenceKind::NativeApiResult,
            detail: "Expand returned success".to_owned(),
        })
        .escalation(ActionEscalation {
            kind: EscalationKind::RefreshPageState,
            detail: Some("observe the expanded menu".to_owned()),
        })
        .detail("private UIAccess worker result")
        .build()
        .unwrap();

        let restored = ActionExecutionRecord::from_private_json(&record.debug_json()).unwrap();
        assert_eq!(restored, record);
    }

    // 【補足】証拠なしの Confirmed は build() で拒否され、証拠があれば通ることを検証する。
    #[test]
    fn confirmed_requires_evidence() {
        assert_eq!(
            ActionExecutionRecord::new(
                ActionEffect::Confirmed,
                ActionTransport::MacosAxAction,
                RequestedDelivery::Background,
            )
            .validate(),
            Err(ActionRecordValidationError::ConfirmedRequiresEvidence)
        );

        assert!(ActionExecutionRecord::builder(
            ActionEffect::Confirmed,
            ActionTransport::MacosAxAction,
            RequestedDelivery::Background,
        )
        .evidence(evidence())
        .build()
        .is_ok());
    }

    // 【補足】Partial には実配信モードと配信件数の両方が必須であることを検証する。
    #[test]
    fn partial_requires_delivered_count() {
        assert_eq!(
            ActionExecutionRecord::new(
                ActionEffect::Partial,
                ActionTransport::WindowsSendInput,
                RequestedDelivery::Foreground,
            )
            .validate(),
            Err(ActionRecordValidationError::PartialRequiresDeliveredCount)
        );

        let mut record = ActionExecutionRecord::new(
            ActionEffect::Partial,
            ActionTransport::WindowsSendInput,
            RequestedDelivery::Foreground,
        );
        record.delivered_count = Some(1);
        assert_eq!(
            record.validate(),
            Err(ActionRecordValidationError::PartialRequiresDeliveredCount),
            "a count without an actual delivery cannot form a valid public partial result"
        );
    }

    // 【補足】Refused（拒否）の記録が配信モードや証拠を持てないことを検証する。
    #[test]
    fn refused_cannot_claim_delivery_or_evidence() {
        let delivery = ActionExecutionRecord::builder(
            ActionEffect::Refused,
            ActionTransport::BrowserCdpInputMouse,
            RequestedDelivery::NotApplicable,
        )
        .actual_delivery(ActualDelivery::Unknown)
        .build();
        assert_eq!(
            delivery,
            Err(ActionRecordValidationError::RefusedCannotHaveDelivery)
        );

        let evidence = ActionExecutionRecord::builder(
            ActionEffect::Refused,
            ActionTransport::BrowserCdpInputMouse,
            RequestedDelivery::NotApplicable,
        )
        .evidence(evidence())
        .build();
        assert_eq!(
            evidence,
            Err(ActionRecordValidationError::RefusedCannotHaveEvidence)
        );
    }

    // 【補足】射影（stable_projection）が効果・経路・配信・証拠といった結果情報だけを持つことを検証する。
    #[test]
    fn projection_contains_only_outcome_information() {
        let projection = ActionExecutionRecord::builder(
            ActionEffect::Confirmed,
            ActionTransport::LinuxXTest,
            RequestedDelivery::Foreground,
        )
        .actual_delivery(ActualDelivery::Foreground)
        .evidence(evidence())
        .delivered_count(1)
        .detail("portal session accepted input")
        .build()
        .unwrap()
        .stable_projection()
        .unwrap();

        assert_eq!(projection.effect, ActionEffect::Confirmed);
        assert_eq!(projection.route, ActionRoute::GlobalInput);
        assert_eq!(
            projection.delivery,
            Some(ActionDeliveryProjection {
                actual: ActualDelivery::Foreground,
                delivered_count: Some(1),
            })
        );
        assert!(projection.evidence.is_some());
    }

    // 【補足】診断専用の証拠（NativeApiResult 等）が公開射影から除外されることを検証する。
    #[test]
    fn projection_filters_non_publishable_evidence() {
        let record = ActionExecutionRecord::builder(
            ActionEffect::Unverifiable,
            ActionTransport::MacosCgEventHid,
            RequestedDelivery::Foreground,
        )
        .evidence(ActionEvidence {
            kind: EvidenceKind::ScreenshotComparison,
            detail: "pixels changed".to_owned(),
        })
        .build()
        .unwrap();

        assert_eq!(record.stable_projection().unwrap().evidence, None);
    }

    // 【補足】各 EscalationKind が期待どおりの公開 (target, reason) に変換されること、
    // および SuspectedNoop でも権限不足（PermissionRequired）の理由が隠されないことを検証する。
    #[test]
    fn escalation_projection_preserves_decision_critical_reasons() {
        use cua_driver_contract::{ActionEscalationReason, ActionEscalationTarget};

        let cases = [
            (
                EscalationKind::RetryWithPixelTarget,
                ActionEscalationTarget::Pixel,
                ActionEscalationReason::EffectUnconfirmed,
            ),
            (
                EscalationKind::RetryWithPageAction,
                ActionEscalationTarget::Page,
                ActionEscalationReason::EffectUnconfirmed,
            ),
            (
                EscalationKind::RefreshPageState,
                ActionEscalationTarget::Page,
                ActionEscalationReason::RouteUnavailable,
            ),
            (
                EscalationKind::RetryWithForegroundDelivery,
                ActionEscalationTarget::Foreground,
                ActionEscalationReason::DeliveryFailed,
            ),
            (
                EscalationKind::RequestPermission,
                ActionEscalationTarget::Session,
                ActionEscalationReason::PermissionRequired,
            ),
            (
                EscalationKind::ExpandCaptureScope,
                ActionEscalationTarget::Session,
                ActionEscalationReason::RouteUnavailable,
            ),
            (
                EscalationKind::PrepareSession,
                ActionEscalationTarget::Session,
                ActionEscalationReason::RouteUnavailable,
            ),
        ];

        for (kind, target, reason) in cases {
            let result = ActionExecutionRecord::builder(
                ActionEffect::Unverifiable,
                ActionTransport::MacosCgEventPid,
                RequestedDelivery::Background,
            )
            .escalation(ActionEscalation { kind, detail: None })
            .build()
            .unwrap()
            .public_result()
            .unwrap();
            assert_eq!(
                result.escalation,
                Some(cua_driver_contract::ActionEscalation { target, reason })
            );
        }

        let permission = ActionExecutionRecord::builder(
            ActionEffect::SuspectedNoop,
            ActionTransport::MacosCgEventPid,
            RequestedDelivery::Background,
        )
        .escalation(ActionEscalation {
            kind: EscalationKind::RequestPermission,
            detail: None,
        })
        .build()
        .unwrap()
        .public_result()
        .unwrap();
        assert_eq!(
            permission.escalation.unwrap().reason,
            ActionEscalationReason::PermissionRequired,
            "suspected-noop classification must not hide a permission blocker"
        );
    }

    // 【補足】公開結果の JSON が決められたキーだけを持ち、pid・window_id・座標・
    // 内部の伝送手段名・detail などの機密/内部情報が漏れないことを検証する（情報漏えい防止）。
    #[test]
    fn public_result_is_the_closed_contract_not_a_serialized_debug_record() {
        let result = ActionExecutionRecord::builder(
            ActionEffect::Confirmed,
            ActionTransport::MacosAxValue,
            RequestedDelivery::Background,
        )
        .actual_delivery(ActualDelivery::Background)
        .evidence(ActionEvidence {
            kind: EvidenceKind::AccessibilityReadback,
            detail: "secret request-adjacent diagnostic".to_owned(),
        })
        .detail("pid=42 window_id=7 x=10 y=20")
        .build()
        .unwrap()
        .public_result()
        .unwrap();

        let value = serde_json::to_value(result).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "effect": "confirmed",
                "route": "accessibility",
                "delivery": {"mode": "background"},
                "evidence": [{"kind": "value_readback"}]
            })
        );
        let rendered = value.to_string();
        for forbidden in [
            "secret",
            "pid",
            "window_id",
            "\"x\"",
            "\"y\"",
            "macos_ax_value",
            "requested_delivery",
        ] {
            assert!(
                !rendered.contains(forbidden),
                "public ActionResult leaked {forbidden}: {rendered}"
            );
        }
    }

    // 【補足】（macOS のみ）Apple Events 経由の操作は foreground を要求されても実際は
    // background の system_api 経路として報告されること、verified=false 等では Unverifiable に落ちることを検証する。
    #[test]
    #[cfg(target_os = "macos")]
    fn apple_event_native_readback_preserves_the_actual_background_system_route() {
        for tool in ["hotkey", "set_value"] {
            let args = serde_json::json!({"pid":101,"window_id":501,"delivery_mode":"foreground"});
            let result = serde_json::json!({
                "path":"apple_events", "verified":true, "effect":"confirmed",
                "delivery_mode":"background"
            });
            let record = ActionExecutionRecord::from_legacy(tool, &args, &result)
                .expect("the native save/rename producer has independent readback");
            assert_eq!(record.requested_delivery, RequestedDelivery::Foreground);
            assert_eq!(record.actual_delivery, Some(ActualDelivery::Background));
            let public = record.public_result().unwrap();
            public.validate_invariants().unwrap();
            let public = serde_json::to_value(public).unwrap();
            assert_eq!(public["effect"], "confirmed");
            assert_eq!(public["route"], "system_api");
            assert_eq!(public["delivery"]["mode"], "background");
            assert_eq!(public["evidence"][0]["kind"], "value_readback");

            let mut unverified = result.clone();
            unverified["verified"] = serde_json::json!(false);
            let record = ActionExecutionRecord::from_legacy(tool, &args, &unverified).unwrap();
            assert_eq!(record.effect, ActionEffect::Unverifiable);
            assert!(record.evidence.is_empty());

            let mut acknowledgement = result.clone();
            acknowledgement.as_object_mut().unwrap().remove("effect");
            let record = ActionExecutionRecord::from_legacy(tool, &args, &acknowledgement).unwrap();
            assert_eq!(record.effect, ActionEffect::Unverifiable);
            assert!(record.evidence.is_empty());
        }
    }

    // 【補足】system_api 経路の値読み戻しが、伝送手段の詳細を含まない公開 JSON になることを検証する。
    #[test]
    fn system_api_value_readback_projects_without_transport_details() {
        let result = ActionExecutionRecord::builder(
            ActionEffect::Confirmed,
            ActionTransport::WindowsSetWindowPos,
            RequestedDelivery::NotApplicable,
        )
        .actual_delivery(ActualDelivery::NotApplicable)
        .evidence(ActionEvidence {
            kind: EvidenceKind::ValueReadback,
            detail: "GetWindowRect matched exact HWND geometry".into(),
        })
        .build()
        .unwrap()
        .public_result()
        .unwrap();

        assert_eq!(
            serde_json::to_value(result).unwrap(),
            serde_json::json!({
                "effect": "confirmed",
                "route": "system_api",
                "delivery": {"mode": "not_applicable"},
                "evidence": [{"kind": "value_readback"}]
            })
        );
    }

    // 【補足】診断専用の証拠しか無い Confirmed は検証エラーになることを検証する。
    #[test]
    fn confirmed_rejects_debug_only_evidence() {
        let record = ActionExecutionRecord::builder(
            ActionEffect::Confirmed,
            ActionTransport::MacosCgEventHid,
            RequestedDelivery::Foreground,
        )
        .evidence(ActionEvidence {
            kind: EvidenceKind::ScreenshotComparison,
            detail: "pixels changed".to_owned(),
        })
        .build();
        assert_eq!(
            record,
            Err(ActionRecordValidationError::ConfirmedRequiresEvidence)
        );
    }

    // 【補足】旧形式の値読み戻し結果が Confirmed として保たれ、かつ公開結果に
    // pid・window_id・座標などの対象情報がエコーされないことを検証する。
    #[test]
    fn legacy_value_readback_preserves_truth_without_echoing_target() {
        let args = serde_json::json!({
            "pid": 42,
            "window_id": 77,
            "x": 12,
            "y": 18,
            "delivery_mode": "background",
        });
        let structured = serde_json::json!({
            "path": "ax",
            "verified": true,
            "verify": "confirmed",
            "effect": "confirmed",
        });
        let record = ActionExecutionRecord::from_legacy("type_text", &args, &structured)
            .expect("legacy action should normalize");
        assert_eq!(record.effect, ActionEffect::Confirmed);
        assert_eq!(record.requested_delivery, RequestedDelivery::Background);
        assert_eq!(record.actual_delivery, Some(ActualDelivery::Background));
        let debug = record.debug_json();
        let rendered = debug.to_string();
        assert!(!rendered.contains("\"pid\""));
        assert!(!rendered.contains("\"window_id\""));
        assert!(!rendered.contains("\"x\""));
        assert!(!rendered.contains("\"y\""));
    }

    // 【補足】ポインター/キー入力の旧形式「verified: true」は配信の受領確認に過ぎないため、
    // Confirmed に昇格せず証拠も付かないことを検証する。
    #[test]
    fn legacy_pointer_and_key_acknowledgements_cannot_become_confirmed() {
        for tool in [
            "click",
            "double_click",
            "right_click",
            "scroll",
            "drag",
            "mouse_drag",
            "parallel_mouse_drag",
            "mouse_button_down",
            "mouse_button_up",
            "press_key",
            "hotkey",
        ] {
            let record = ActionExecutionRecord::from_legacy(
                tool,
                &serde_json::json!({"delivery_mode": "background"}),
                &serde_json::json!({
                    "path": "ax",
                    "verified": true,
                    "verify": "confirmed",
                    "effect": "confirmed",
                }),
            )
            .unwrap_or_else(|| panic!("{tool} legacy action should normalize"));
            assert_eq!(
                record.effect,
                ActionEffect::Unverifiable,
                "{tool} cannot confirm from a delivery acknowledgement"
            );
            assert!(record.evidence.is_empty());
        }
    }

    // 【補足】click でも accessibility_readback 証拠が明示されていれば Confirmed を保てることを検証する。
    #[test]
    fn click_selection_readback_preserves_confirmed_effect() {
        let record = ActionExecutionRecord::from_legacy(
            "click",
            &serde_json::json!({"delivery_mode": "background"}),
            &serde_json::json!({
                "path": "cgevent",
                "verified": true,
                "effect": "confirmed",
                "evidence": [{"kind": "accessibility_readback"}],
            }),
        )
        .expect("verified selection click should normalize");

        assert_eq!(record.effect, ActionEffect::Confirmed);
        assert_eq!(record.evidence.len(), 1);
        assert_eq!(record.evidence[0].kind, EvidenceKind::AccessibilityReadback);
        assert_eq!(
            serde_json::to_value(record.public_result().expect("public result")).unwrap(),
            serde_json::json!({
                "effect": "confirmed",
                "route": "synthetic_events",
                "delivery": {"mode": "background"},
                "evidence": [{"kind": "value_readback"}],
            })
        );
    }

    // 【補足】ブラウザーのクリック/ポインター操作が input_route（trusted / dom_event）に応じて
    // TrustedInput / Dom 経路に分類され、共通の公開契約で表現されることを検証する。
    #[test]
    fn browser_pointer_routes_share_the_closed_action_contract() {
        for (input_route, expected_route) in [
            ("trusted", cua_driver_contract::ActionRoute::TrustedInput),
            ("dom_event", cua_driver_contract::ActionRoute::Dom),
        ] {
            let args = serde_json::json!({
                "session": "browser-test",
                "target_id": "secret-target",
                "tab_id": "secret-tab",
                "action": "drag",
                "ref": "secret-ref",
                "destination_ref": "secret-destination",
                "input_route": input_route,
            });
            let structured = serde_json::json!({
                "status": "ok",
                "route": input_route,
                "target_id": "secret-target",
                "tab_id": "secret-tab",
                "ref": "secret-ref",
                "destination_ref": "secret-destination",
                "x": 10,
                "y": 20,
            });
            let record = ActionExecutionRecord::from_legacy("browser_pointer", &args, &structured)
                .expect("browser pointer action should normalize");
            let public = record
                .public_result()
                .expect("browser pointer action should publish");
            assert_eq!(
                public.effect,
                cua_driver_contract::ActionEffect::Unverifiable
            );
            assert_eq!(public.route, expected_route);
            assert_eq!(
                public.delivery.as_ref().map(|delivery| delivery.mode),
                Some(cua_driver_contract::ActionDeliveryMode::Background)
            );
            let rendered = serde_json::to_string(&public).expect("serialize ActionResult");
            for forbidden in [
                "secret-target",
                "secret-tab",
                "secret-ref",
                "secret-destination",
                "\"x\"",
                "\"y\"",
            ] {
                assert!(
                    !rendered.contains(forbidden),
                    "browser ActionResult leaked {forbidden}: {rendered}"
                );
            }
        }
    }

    // 【補足】ブラウザーの拒否（Refused + エスカレーション）と途中までの入力（Partial + 件数）が
    // 公開結果まで正しく伝わることを検証する。
    #[test]
    fn browser_refusals_and_partial_delivery_survive_projection() {
        let refused = ActionExecutionRecord::from_legacy(
            "browser_click",
            &serde_json::json!({"input_route": "trusted"}),
            &serde_json::json!({
                "status": "refused",
                "refusal": {
                    "code": "browser_ref_stale",
                    "message": "refresh browser state"
                }
            }),
        )
        .expect("browser refusal should normalize");
        let refused = refused.public_result().expect("refusal should project");
        assert_eq!(refused.effect, cua_driver_contract::ActionEffect::Refused);
        assert!(refused.delivery.is_none());
        assert_eq!(
            refused.escalation,
            Some(cua_driver_contract::ActionEscalation {
                target: cua_driver_contract::ActionEscalationTarget::Page,
                reason: cua_driver_contract::ActionEscalationReason::RouteUnavailable,
            })
        );

        let partial = ActionExecutionRecord::from_legacy(
            "browser_type",
            &serde_json::json!({}),
            &serde_json::json!({
                "status": "refused",
                "refusal": {
                    "code": "browser_input_incomplete",
                    "message": "typing stopped",
                    "detail": {
                        "requested_chars": 4,
                        "delivered_chars": 2
                    }
                }
            }),
        )
        .expect("partial browser input should normalize");
        let partial = partial.public_result().expect("partial should project");
        assert_eq!(partial.effect, cua_driver_contract::ActionEffect::Partial);
        assert_eq!(
            partial
                .delivery
                .as_ref()
                .and_then(|delivery| delivery.delivered_count),
            Some(2)
        );
        assert!(partial.escalation.is_none());
    }

    // 【補足】foreground 指定の pixel 経路が成功した場合、実配信が Foreground・経路が
    // GlobalInput と報告されることを検証する（旧ペイロードの背景用ラベルに惑わされない）。
    #[test]
    fn successful_foreground_pixel_branch_reports_actual_global_delivery() {
        let record = ActionExecutionRecord::from_legacy(
            "click",
            &serde_json::json!({"delivery_mode": "foreground"}),
            &serde_json::json!({
                "path": "pixel",
                "verified": false,
                "effect": "unverifiable",
            }),
        )
        .expect("foreground pixel action should normalize");
        assert_eq!(record.actual_delivery, Some(ActualDelivery::Foreground));
        assert_eq!(record.transport.route(), ActionRoute::GlobalInput);
        let public = record.public_result().expect("public ActionResult");
        assert_eq!(
            public.delivery.map(|delivery| delivery.mode),
            Some(cua_driver_contract::ActionDeliveryMode::Foreground)
        );
        assert_eq!(public.route, cua_driver_contract::ActionRoute::GlobalInput);
    }

    // 【補足】実装側が明示的に返した delivery_mode が、要求された配信モードより優先されることを検証する。
    #[test]
    fn producer_emitted_delivery_wins_over_requested_delivery() {
        let record = ActionExecutionRecord::from_legacy(
            "scroll",
            &serde_json::json!({"delivery_mode": "foreground"}),
            &serde_json::json!({
                "path": "uia",
                "delivery_mode": "background",
                "verified": false,
                "effect": "unverifiable",
            }),
        )
        .expect("producer delivery fact should normalize");
        assert_eq!(record.actual_delivery, Some(ActualDelivery::Background));
        assert_eq!(record.transport.route(), ActionRoute::Accessibility);
    }

    // 【補足】読み戻し証拠なしの旧形式 "confirmed" が Unverifiable に格下げされることを検証する。
    #[test]
    fn legacy_confirmation_without_readback_is_downgraded() {
        let record = ActionExecutionRecord::from_legacy(
            "type_text",
            &serde_json::json!({"delivery_mode": "background"}),
            &serde_json::json!({
                "path": "key_events",
                "effect": "confirmed",
                "characters": 3,
            }),
        )
        .expect("legacy action should normalize");
        assert_eq!(record.effect, ActionEffect::Unverifiable);
        assert!(record.evidence.is_empty());
        assert_eq!(
            record.delivered_count, None,
            "legacy request-count echoes are not delivery evidence"
        );
    }

    // 【補足】旧形式の partial は delivered_chars が無ければ変換されず、あれば件数が入ることを検証する。
    #[test]
    fn legacy_partial_requires_an_explicit_delivered_count() {
        assert!(
            ActionExecutionRecord::from_legacy(
                "browser_type",
                &serde_json::json!({}),
                &serde_json::json!({
                    "route": "trusted",
                    "effect": "partial",
                    "chars": 3,
                    "requested_chars": 3,
                }),
            )
            .is_none(),
            "requested character counts must not be published as delivered counts"
        );

        let record = ActionExecutionRecord::from_legacy(
            "browser_type",
            &serde_json::json!({}),
            &serde_json::json!({
                "route": "trusted",
                "effect": "partial",
                "requested_chars": 3,
                "delivered_chars": 2,
            }),
        )
        .expect("an explicit delivered count should normalize");
        assert_eq!(record.delivered_count, Some(2));
    }

    // 【補足】既知の旧 path 文字列すべてが伝送手段に変換できる（取りこぼしが無い）ことを検証する。
    #[test]
    fn every_known_legacy_action_path_normalizes() {
        let paths = [
            "ax",
            "ax_fg",
            "uia",
            "uia_expand_collapse",
            "msaa",
            "post_message",
            "PostMessage",
            "SendInput",
            "SetCursorPos",
            "atspi",
            "x11_atspi",
            "pty",
            "x11_pixel",
            "x11_pixel_fg",
            "x11_xtest_fg",
            "xtest",
            "xtest_desktop",
            "hid",
            "cgevent_hid",
            "cgevent",
            "cgevent_fg",
            "dom_event",
            "trusted",
            "key_events",
            "key_events_fg",
            "pixel",
        ];
        for path in paths {
            assert!(
                ActionExecutionRecord::from_legacy(
                    "click",
                    &serde_json::json!({"delivery_mode": "background"}),
                    &serde_json::json!({
                        "path": path,
                        "effect": "unverifiable",
                    }),
                )
                .is_some(),
                "legacy path {path} must normalize before the breaking cutover"
            );
        }
    }

    // 【補足】構造化結果が無い（テキストのみの）旧アクションはすべて Unverifiable になり、
    // かつ公開結果を生成できることを検証する。成功を暗黙に主張しないための保守的な既定。
    #[test]
    fn every_legacy_text_only_action_is_conservatively_unverifiable() {
        let tools = [
            "click",
            "double_click",
            "right_click",
            "scroll",
            "drag",
            "mouse_drag",
            "parallel_mouse_drag",
            "move_cursor",
            "mouse_button_down",
            "mouse_button_up",
            "type_text",
            "type_text_chars",
            "press_key",
            "hotkey",
            "set_value",
            "browser_click",
            "browser_pointer",
            "browser_type",
        ];

        for tool in tools {
            let record = ActionExecutionRecord::from_legacy(
                tool,
                &serde_json::json!({}),
                &serde_json::Value::Null,
            )
            .unwrap_or_else(|| panic!("legacy text-only action {tool} must normalize"));
            assert_eq!(
                record.effect,
                ActionEffect::Unverifiable,
                "legacy text-only action {tool} must never imply confirmation"
            );
            record
                .public_result()
                .unwrap_or_else(|error| panic!("{tool} must publish: {error:?}"));
        }
    }
}
