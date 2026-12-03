//! Security-session capability probe.
//!
//! AppKit's `+[NSApplication sharedApplication]` registers the process with
//! the Window Server (`_RegisterApplication`). When the calling process has
//! no graphic-session access — `qwen-cua-driver mcp` spawned as a stdio child from
//! an SSH session, a `LaunchDaemon`, or a headless CI runner — that
//! registration **aborts the whole process with SIGABRT** before any error
//! reaches the caller (issue #1724).
//!
//! `SessionGetInfo` answers "can this session talk to the Window Server?"
//! *without* touching AppKit, so we can gate overlay init on it and degrade
//! to a headless MCP server instead of crashing. This is the macOS analogue
//! of the Session-0 short-circuit guard used on Windows.
//!
//! 現在のセキュリティセッションで利用できる機能を調べる。
//!
//! AppKit の `+[NSApplication sharedApplication]` は、`_RegisterApplication` を通じて
//! プロセスを Window Server に登録する。SSH セッションから stdio の子プロセスとして
//! 起動した `qwen-cua-driver mcp`、`LaunchDaemon`、ヘッドレス CI など、
//! グラフィックセッションを利用できない環境でこの登録を試みると、エラーを
//! 呼び出し元へ返す前にプロセス全体が SIGABRT で終了する（issue #1724）。
//!
//! `SessionGetInfo` なら AppKit に触れずにセッションから Window Server を利用できるか判定できる。
//! その結果に応じてオーバーレイを初期化すれば、GUI がない場合もヘッドレスの MCP
//! サーバーとして動作できる。Windows でセッション 0 の場合に初期化を省く処理に相当する。

// 【補足】このファイルの役割:
// - 「このプロセスは GUI（Window Server）を使えるか」を、AppKit に触れずに判定する関数を提供する。
// - 呼び出し元: cua-driver/src/main.rs（PiP / AppKit のメインループを起動するか判断）、
//   platform-macos/src/lib.rs と cursor/overlay.rs（カーソルオーバーレイを初期化するか判断）。
// - これが false のとき、上記はオーバーレイや PiP を省き、MCP サーバーとしての機能だけで動く。

// `SecuritySessionId` and `SessionAttributeBits` are both 32-bit ints in
// <Security/AuthSession.h>.
// Security/AuthSession.h では `SecuritySessionId`
// と `SessionAttributeBits` はいずれも32ビット整数。
type SecuritySessionId = i32;
type SessionAttributeBits = u32;

/// `callerSecuritySession` — the session of the calling process.
///
/// `callerSecuritySession` は呼び出し元プロセスのセッションを表す。
const CALLER_SECURITY_SESSION: SecuritySessionId = -1;
/// `sessionHasGraphicAccess` — the session can use the Window Server.
///
/// `sessionHasGraphicAccess` は、そのセッション
/// から Window Server を利用できることを表す。
const SESSION_HAS_GRAPHIC_ACCESS: SessionAttributeBits = 0x0010;

#[link(name = "Security", kind = "framework")]
extern "C" {
    fn SessionGetInfo(
        session: SecuritySessionId,
        session_id: *mut SecuritySessionId,
        attributes: *mut SessionAttributeBits,
    ) -> i32; // OSStatus; errSecSuccess == 0
              // 戻り値は OSStatus。成功を示す errSecSuccess は 0。
}

/// Whether the current security session can use the Window Server (and thus
/// safely initialize AppKit). On any failure we return `false` — skipping the
/// overlay is always recoverable, but a wrong `true` re-introduces the
/// `_RegisterApplication` SIGABRT (issue #1724).
///
/// 現在のセキュリティセッションが Window Server を利用でき、AppKit を
/// 安全に初期化できるかを返す。判定が失敗した場合は必ず `false` を返す。
/// オーバーレイを省いても後続処理は継続できるが、誤って `true` を
/// 返すと `_RegisterApplication` で再び SIGABRT になるため（issue #1724）。
pub fn has_graphic_access() -> bool {
    let mut session_id: SecuritySessionId = 0;
    let mut attributes: SessionAttributeBits = 0;
    // 【補足】C 関数に可変参照を渡し、出力引数（Java にはない「ポインタ経由で値を書き戻す」仕組み）として
    // attributes を受け取る。成功（0）かつグラフィックアクセスのビットが立っていれば true。
    let status =
        unsafe { SessionGetInfo(CALLER_SECURITY_SESSION, &mut session_id, &mut attributes) };
    status == 0 && (attributes & SESSION_HAS_GRAPHIC_ACCESS) != 0
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The probe must resolve the `Security` symbol and return a `bool`
    /// without aborting. We can't assert the value: it's `true` on a dev GUI
    /// session and `false` on a headless CI runner — which is exactly the
    /// distinction the guard relies on (issue #1724).
    ///
    /// `Security` のシンボルを解決し、プロセスを中断せず `bool` を返すことを確かめる。
    /// 開発者の GUI セッションでは `true`、ヘッドレス CI では `false` と値が
    /// 変わるので、値自体は固定しない。この違いこそが判定の目的である（issue #1724）。
    #[test]
    fn graphic_access_probe_does_not_abort() {
        let _ = has_graphic_access();
    }
}
