"""Rust-backed SDK and binary wrapper for Cua Driver client applications.

Agents should configure the bundled ``qwen-cua-driver mcp`` executable directly
through their runtime's MCP client instead of importing a language MCP facade.
"""

# （上の docstring の訳）Cua Driver のクライアントアプリ向けの、Rust 実装を土台にした SDK とバイナリのラッパー。
# エージェントは言語別の MCP ファサードを import するのではなく、同梱の ``qwen-cua-driver mcp`` 実行ファイルを
# 各ランタイムの MCP クライアントから直接設定して使うべきである。
# 【補足】このファイルの役割: Python パッケージ cua_driver の公開 API 窓口（Java のファサード的なモジュール）。
#   - _native: UniFFI（Rust ライブラリの多言語バインディング生成ツール）が自動生成した、
#     Rust 実装の SDK 本体（CuaDriver など）。
#   - _native_contract: ツール入出力の型（ClickInput, TypeTextInput, ToolResult 等）。
#   - wrapper: 同梱バイナリのパス取得とサブプロセス起動。
# 下部で CuaDriver のファクトリメソッド（create / connect など）を差し替え、どの言語の SDK から使われたかを
# 示す SdkClientKind.PYTHON を自動で付与している。利用例は examples/agent-sdks/native_tools.py。
# 【補足】次行の行末コメント `x-release-please-version` は、リリース自動化ツール release-please が
# バージョン番号を書き換える位置の目印。消したり動かしたりしないこと。
__version__ = "0.20.0"  # x-release-please-version

from ._native import (
    ActionCompletion,
    ConfiguredDriverOptions,
    CuaDriver as _NativeCuaDriver,
    CuaDriverSession,
    DriverActivityEvent,
    DriverActivityKind,
    DriverActivityObserver,
    DriverActivityObserverImpl,
    DriverAuthorizationAction,
    DriverAuthorizationDecision,
    DriverAuthorizationHost,
    DriverAuthorizationHostError,
    DriverAuthorizationHostImpl,
    DriverAuthorizationRequest,
    DriverError,
    DriverExecutionMode,
    DriverMetadata,
    DriverOptions,
    EmbeddedCuaDriverHost,
    EmbeddedDriverConnection,
    EmbeddedDriverError,
    EmbeddedDriverExit,
    EmbeddedDriverHostOptions,
    EmbeddedDriverHostState,
    EmbeddedEnvironmentVariable,
    EmbeddedMcpConfiguration,
    EmbeddedPermissionMode,
    ImageContent,
    MacOsPermissionStatus,
    PrivateWorkerOptions,
    RuntimeAuthorizationOptions,
    SdkClientKind,
    SessionPermissionMode,
    ToolResult,
    TrustedSessionOptions,
    create_trusted_session,
    current_mac_os_permission_status,
    open_mac_os_screen_recording_settings,
    request_mac_os_permissions,
)
from ._native_contract import (
    ActionDelivery,
    ActionDeliveryMode,
    ActionEffect,
    ActionEscalation,
    ActionEscalationReason,
    ActionEscalationTarget,
    ActionEvidence,
    ActionEvidenceKind,
    ActionResult,
    ActionRoute,
    BoundsExpectation,
    CaptureScope,
    ClickButton,
    ClickInput,
    CursorAction,
    CursorReducedMotion,
    CursorThemeSelection,
    DesktopScope,
    DragInput,
    ElementPredicate,
    ElementSelector,
    EndSessionInput,
    EndSessionOutput,
    EffectiveScope,
    EscalateSessionInput,
    EscalationReason,
    GetAgentCursorStateInput,
    GetCursorPositionInput,
    GetDesktopStateInput,
    GetScreenSizeInput,
    GetSessionStateInput,
    GetWindowStateInput,
    HotkeyInput,
    InvokeMenuInput,
    MoveCursorInput,
    ObservationRevisionInput,
    Platform,
    PredicateOutcome,
    PressKeyInput,
    ScrollBy,
    ScrollDirection,
    ScrollInput,
    SessionStateOutput,
    SetAgentCursorEnabledInput,
    SetAgentCursorMotionInput,
    SetAgentCursorThemeInput,
    SetWindowFrameInput,
    StartSessionInput,
    StartSessionOutput,
    StatePredicate,
    TypeTextInput,
    UnknownReason,
    VerificationStatus,
    VerifyStateInput,
    VerifyStateOutput,
    WindowPredicate,
)
from .wrapper import get_binary_path, run_cua_driver


# 【補足】以下の _xxx_python_sdk 関数群は、ネイティブ側の「*_with_client_kind」系メソッドに
# SdkClientKind.PYTHON を付け足して呼ぶだけの薄いラッパー。下でクラスメソッドとして CuaDriver に
# 上書き登録される（モンキーパッチ）。これにより利用者は種別を意識せず CuaDriver.create() などと書け、
# ランタイム側は呼び出し元が Python SDK だと識別できる。各 docstring の訳は次のとおり:
#   _connect_python_sdk: ``CuaDriver.connect`` の使い勝手を保ったまま、import されたランタイムに種別を付ける。
#   _create_python_sdk: Python 用の標準的な同一プロセス SDK ランタイムを作る。
#   _create_configured_python_sdk: Python SDK ホストとして種別付けされた、信頼済み設定のランタイムを作る。
#   _create_configured_with_authorization_host_python_sdk: 信頼済みの認可コールバック付きランタイムを作る。
#   _create_configured_with_activity_observer_python_sdk: 内容を含まない活動オブザーバー付きランタイムを作る。
#   _create_configured_with_host_integrations_python_sdk: 上記 2 つのホスト連携を両方持つランタイムを作る。
#   _create_private_worker_python_sdk: 監督下のワーカーランタイムを Python SDK ホストとして作る。
def _connect_python_sdk(cls, socket_path):
    """Preserve ``CuaDriver.connect`` while tagging the imported runtime."""

    return cls.connect_with_client_kind(socket_path, SdkClientKind.PYTHON)


def _create_python_sdk(cls, options=None):
    """Create the canonical same-process SDK runtime for Python."""

    return cls.create_with_client_kind(options, SdkClientKind.PYTHON)


def _create_configured_python_sdk(cls, options):
    """Create a trusted configured runtime tagged as a Python SDK host."""

    return cls.create_configured_with_client_kind(options, SdkClientKind.PYTHON)


def _create_configured_with_authorization_host_python_sdk(cls, options, host):
    """Create a runtime with a trusted authorization callback."""

    return cls.create_configured_with_authorization_host_and_client_kind(
        options, host, SdkClientKind.PYTHON
    )

def _create_configured_with_activity_observer_python_sdk(cls, options, observer):
    """Create a runtime with a content-free activity observer."""

    return cls.create_configured_with_activity_observer_and_client_kind(
        options, observer, SdkClientKind.PYTHON
    )


def _create_configured_with_host_integrations_python_sdk(cls, options, host, observer):
    """Create a runtime with both trusted host integrations."""

    return cls.create_configured_with_host_integrations_and_client_kind(
        options, host, observer, SdkClientKind.PYTHON
    )


def _create_private_worker_python_sdk(cls, options):
    """Create a supervised worker runtime tagged as a Python SDK host."""

    return cls.create_private_worker_with_client_kind(options, SdkClientKind.PYTHON)


# 【補足】classmethod(...) で包むと、第 1 引数 cls にクラス自身が渡される（Java の static ファクトリに近い）。
# 最後に CuaDriver という公開名に束縛し、利用者には差し替え済みのクラスを見せる。
_NativeCuaDriver.connect = classmethod(_connect_python_sdk)
_NativeCuaDriver.create = classmethod(_create_python_sdk)
_NativeCuaDriver.create_configured = classmethod(_create_configured_python_sdk)
_NativeCuaDriver.create_configured_with_authorization_host = classmethod(
    _create_configured_with_authorization_host_python_sdk
)
_NativeCuaDriver.create_configured_with_activity_observer = classmethod(
    _create_configured_with_activity_observer_python_sdk
)
_NativeCuaDriver.create_configured_with_host_integrations = classmethod(
    _create_configured_with_host_integrations_python_sdk
)
_NativeCuaDriver.create_private_worker = classmethod(_create_private_worker_python_sdk)
CuaDriver = _NativeCuaDriver

# 【補足】__all__ は `from cua_driver import *` で公開される名前の一覧（パッケージの公開 API 宣言）。
__all__ = [
    "ActionCompletion",
    "ActionDelivery",
    "ActionDeliveryMode",
    "ActionEffect",
    "ActionEscalation",
    "ActionEscalationReason",
    "ActionEscalationTarget",
    "ActionEvidence",
    "ActionEvidenceKind",
    "ActionResult",
    "ActionRoute",
    "BoundsExpectation",
    "CaptureScope",
    "ClickButton",
    "ClickInput",
    "ConfiguredDriverOptions",
    "CuaDriver",
    "CuaDriverSession",
    "CursorAction",
    "CursorReducedMotion",
    "CursorThemeSelection",
    "DesktopScope",
    "DragInput",
    "ElementPredicate",
    "ElementSelector",
    "DriverError",
    "DriverActivityEvent",
    "DriverActivityKind",
    "DriverActivityObserver",
    "DriverActivityObserverImpl",
    "DriverAuthorizationAction",
    "DriverAuthorizationDecision",
    "DriverAuthorizationHost",
    "DriverAuthorizationHostError",
    "DriverAuthorizationHostImpl",
    "DriverAuthorizationRequest",
    "DriverExecutionMode",
    "DriverMetadata",
    "DriverOptions",
    "EmbeddedCuaDriverHost",
    "EmbeddedDriverConnection",
    "EmbeddedDriverError",
    "EmbeddedDriverExit",
    "EmbeddedDriverHostOptions",
    "EmbeddedDriverHostState",
    "EmbeddedEnvironmentVariable",
    "EmbeddedMcpConfiguration",
    "EmbeddedPermissionMode",
    "EffectiveScope",
    "EndSessionInput",
    "EndSessionOutput",
    "EscalateSessionInput",
    "EscalationReason",
    "GetCursorPositionInput",
    "GetAgentCursorStateInput",
    "GetDesktopStateInput",
    "GetScreenSizeInput",
    "GetSessionStateInput",
    "GetWindowStateInput",
    "HotkeyInput",
    "InvokeMenuInput",
    "ImageContent",
    "MacOsPermissionStatus",
    "MoveCursorInput",
    "ObservationRevisionInput",
    "Platform",
    "PredicateOutcome",
    "PrivateWorkerOptions",
    "PressKeyInput",
    "RuntimeAuthorizationOptions",
    "ScrollBy",
    "ScrollDirection",
    "ScrollInput",
    "SessionStateOutput",
    "SessionPermissionMode",
    "SetAgentCursorEnabledInput",
    "SetAgentCursorMotionInput",
    "SetAgentCursorThemeInput",
    "SetWindowFrameInput",
    "StartSessionInput",
    "StartSessionOutput",
    "StatePredicate",
    "ToolResult",
    "TrustedSessionOptions",
    "TypeTextInput",
    "UnknownReason",
    "VerificationStatus",
    "VerifyStateInput",
    "VerifyStateOutput",
    "WindowPredicate",
    "__version__",
    "create_trusted_session",
    "current_mac_os_permission_status",
    "get_binary_path",
    "open_mac_os_screen_recording_settings",
    "request_mac_os_permissions",
    "run_cua_driver",
]
