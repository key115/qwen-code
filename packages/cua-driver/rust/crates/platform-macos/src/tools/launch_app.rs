use async_trait::async_trait;
use cua_driver_core::{
    protocol::ToolResult,
    tool::{Tool, ToolDef},
};
use serde_json::Value;
use std::path::PathBuf;

// 【補足】このファイルの役割: MCP ツール `launch_app` の macOS 実装。
// bundle_id（例: com.apple.calculator）または name でアプリを特定し、「前面に出さずに」起動する。
// ユーザーが作業中の画面を AI エージェントが奪わないことが最重要の設計目標で、そのために
// 起動前後でフォーカス奪取の抑制（focus_steal / focus_guard）を 3 段階で行う（invoke 内のコメント参照）。
// 起動後はウィンドウの出現を待ち、pid・ウィンドウ一覧（list_windows.rs の window_record_json 形式）を返す。
// 安全上の制限: DevTools（CDP）有効化フラグは browser_prepare に移されており拒否する。また
// cua-driver 自身（権限ダイアログ用の保護ホスト）の起動も拒否する（エージェントに権限 UI を操作させないため）。
// 登録: tools/mod.rs。実際の起動は apps/nsworkspace.rs（NSWorkspace API）で行う。
pub struct LaunchAppTool;

static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "launch_app".into(),
        description:
            "Launch a macOS app in the background — the target does NOT come to the foreground.\n\n\
             Provide either `bundle_id` (preferred — unambiguous, e.g. `com.apple.calculator`) \
             or `name` (e.g. \"Calculator\"). If both are given, bundle_id wins.\n\n\
             Optional `urls` are handed to the app as open targets — for Finder, pass a folder \
             path to open a backgrounded Finder window there.\n\n\
             Browser DevTools setup belongs to `browser_prepare`, which can prove that a \
             separate isolated profile is driver-owned before enabling CDP.\n\n\
             Optional `webkit_inspector_port`: opens a WebKit inspector server on the specified \
             port (sets WEBKIT_INSPECTOR_SERVER=127.0.0.1:N + TAURI_WEBVIEW_AUTOMATION=1). \
             Use this for Tauri/WebKit-based apps.\n\n\
             Optional `creates_new_application_instance`: when true, forces a new app instance \
             even if one is already running (passes -n to open). Reach for this when another \
             agent or session may drive the SAME app concurrently — it returns a fresh pid + \
             window so each session acts on its own isolated window instead of clobbering one \
             shared instance. Without it, single-instance apps (Calculator, many utilities) hand \
             every caller the same window, so two sessions fight over it.\n\n\
             Optional `additional_arguments`: extra argv strings appended after --args.\n\n\
             Returns the launched app's pid, bundle_id, name, and a `windows` array \
             (same shape as `list_windows`) so callers can skip an extra round-trip before \
             `get_window_state(pid, window_id)`. `launch_state` distinguishes whether the \
             request was sent, the process is running, and a window is ready. When the \
             focus-steal belt-and-braces \
             demotion check ran (target pid ≠ prior frontmost), the response also includes \
             `self_activation_suppressed: bool` — true if focus stayed with the prior \
             frontmost, false if the launched app held focus despite the re-demote attempt."
            .into(),
        input_schema: serde_json::json!({
            "type": "object",
            "properties": {
                "bundle_id": {
                    "type": "string",
                    "description": "App bundle identifier, e.g. com.apple.calculator. Preferred over name."
                },
                "name": {
                    "type": "string",
                    "description": "App display name. Used only when bundle_id is absent."
                },
                "urls": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Optional file paths or URLs to open with the app (e.g. a folder path for Finder)."
                },
                "webkit_inspector_port": {
                    "type": "integer",
                    "description": "Open a WebKit inspector server on this port (sets WEBKIT_INSPECTOR_SERVER env var)."
                },
                "creates_new_application_instance": {
                    "type": "boolean",
                    "description": "When true, force a new app instance even if already running (open -n). Use for concurrent multi-agent/multi-session work so each session gets an isolated instance + window instead of sharing one — on single-instance apps (e.g. Calculator) every caller otherwise gets the same window and the sessions clobber each other."
                },
                "additional_arguments": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Extra arguments appended after --args when launching."
                }
            },
            "additionalProperties": false
        }),
        read_only: false,
        destructive: false,
        idempotent: true,
        open_world: true,
    })
}

#[async_trait]
impl Tool for LaunchAppTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    // 【補足】起動処理の流れ:
    // 1. 引数を読み、URL を正規化（~ 展開・file:// のデコード）。危険な引数（CDP ポート、remote-debugging、
    //    権限ホスト用の隠し引数）や自分自身の bundle_id は拒否する。
    // 2. アプリがインストールされているか確認し、未インストールなら APP_NOT_INSTALLED。
    // 3. ローカルファイルの URL は存在確認（preflight_file_urls）。
    // 4. フォーカス奪取抑制を有効化 → spawn_blocking で起動 → ウィンドウ出現を待つ → 抑制を対象 pid 限定へ切り替え。
    // 5. pid・アプリ名・ウィンドウ一覧・launch_state（どこまで進んだか）を構造化して返す。
    async fn invoke(&self, args: Value) -> ToolResult {
        use cua_driver_core::tool_args::ArgsExt;
        let bundle_id = args.opt_str("bundle_id");
        let name = args.opt_str("name");
        let mut response_bundle_id = bundle_id.clone();
        let response_requested_name = name.clone();
        let urls: Vec<String> = args
            .str_array("urls")
            .into_iter()
            .map(normalize_launch_url)
            .collect();
        if args.get("cdp_debugging_port").is_some() {
            return ToolResult::error(
                "cdp_debugging_port moved to browser_prepare so DevTools is never enabled on an unproven user profile",
            );
        }
        let webkit_inspector_port = args.opt_u64("webkit_inspector_port").map(|v| v as u16);
        let creates_new_instance = args.bool_or("creates_new_application_instance", false);
        let additional_arguments: Vec<String> = args.str_array("additional_arguments");
        if additional_arguments
            .iter()
            .any(|argument| argument == super::check_permissions::PERMISSIONS_HOST_REQUEST_ARG)
        {
            return protected_host_launch_refusal();
        }
        if additional_arguments
            .iter()
            .any(|argument| contains_remote_debugging_flag(argument))
        {
            return ToolResult::error(
                "Chromium remote-debugging flags moved to browser_prepare so DevTools is never enabled on an unproven user profile",
            );
        }

        if bundle_id.is_none() && name.is_none() {
            return ToolResult::error(
                "Provide either bundle_id or name to identify the app to launch.",
            );
        }
        if bundle_id.as_deref().is_some_and(is_cua_driver_bundle_id) {
            return protected_host_launch_refusal();
        }
        if let Some(ref bid) = bundle_id {
            if crate::apps::resolve_bundle_id_to_locator(bid).is_none() {
                return structured_launch_error(
                    "APP_NOT_INSTALLED",
                    format!("No installed macOS app found for bundle_id '{bid}'."),
                    serde_json::json!({ "bundle_id": bid }),
                );
            }
        } else if let Some(ref n) = name {
            let Some(locator) = crate::apps::locate_by_name(n) else {
                return structured_launch_error(
                    "APP_NOT_INSTALLED",
                    format!("No installed macOS app found for name '{n}'."),
                    serde_json::json!({ "name": n }),
                );
            };
            let (_, resolved_bundle_id) = locator.app_ref_and_bundle_id();
            response_bundle_id = resolved_bundle_id.clone();
            if resolved_bundle_id
                .as_deref()
                .is_some_and(is_cua_driver_bundle_id)
            {
                return protected_host_launch_refusal();
            }
        }
        if let Some(err) = preflight_file_urls(&urls) {
            return err;
        }

        // Build env dict for webkit inspector.
        // WebKit インスペクター用の環境変数の辞書を組み立てる。
        let mut env: std::collections::HashMap<String, String> = std::collections::HashMap::new();
        if let Some(port) = webkit_inspector_port {
            env.insert(
                "WEBKIT_INSPECTOR_SERVER".to_string(),
                format!("127.0.0.1:{port}"),
            );
            env.insert("TAURI_WEBVIEW_AUTOMATION".to_string(), "1".to_string());
        }

        let port_summary = {
            let mut s = String::new();
            if let Some(port) = webkit_inspector_port {
                s.push_str(&format!("\nWebKit inspector available on port {port}."));
            }
            s
        };

        // ── Layer-3 focus-steal suppression (3-phase wrap) ───────────────
        //
        // Captures the prior frontmost pid, arms a wildcard suppression
        // BEFORE the launch (covers self-activations the target fires
        // synchronously during `open()`), then upgrades to a targeted
        // suppression keyed to the actual launched pid. Briefly holds
        // BOTH leases so a self-activation arriving in the wildcard→
        // targeted gap is still caught — that race is what hoang17's
        // Swift PR #1521 explicitly fixes; we do not regress it here.
        //
        // After 500ms (enough for `applicationDidFinishLaunching` +
        // any reflex `NSApp.activate(...)` to fire and get suppressed)
        // both leases are dropped. The belt-and-braces step at the end
        // re-activates the prior frontmost if the target is still
        // frontmost — handles the intra-`open()` synchronous activation
        // that fired before we could arm with the real pid.
        // 第3層のフォーカス移動の抑制（3段階の処理）。
        //
        // 直前に最前面にあったアプリの PID を記録する。起動前に対象を限定しない抑制を
        // 有効にし、対象が `open()` 内で同期的に自分をアクティブにする場合も捉える。
        // その後、実際に起動した PID だけを対象とする抑制に切り替える。両方の
        // リースを一時的に保持して切り替えの隙間でのアクティブ化も捉える。この
        // 競合は hoang17 の Swift 版 PR #1521 で明示的に修正されており、ここでも再発させない。
        //
        // 500ミリ秒後に両方のリースを解放する。この間に `applicationDidFinishLaunching` が
        // 完了し、それに伴う `NSApp.activate(...)` の呼び出しも抑制できる。念のため、最後の
        // 時点で対象がまだ最前面なら元のアプリをもう一度アクティブにする。実際の PID を指定し
        // て抑制を有効にする前に、`open()` の中で同期的にアクティブ化された場合にも対応する。
        let prior_frontmost = crate::apps::frontmost_pid();
        let finder_folder_handoff = response_bundle_id.as_deref().is_some_and(|bundle_id| {
            additional_arguments.is_empty()
                && env.is_empty()
                && !creates_new_instance
                && crate::apps::finder_folder_handoff(bundle_id, &urls)
        });

        // Finder's synchronous folder-open selector must be allowed to activate
        // long enough to perform the request. Use the ordinary targeted
        // post-launch guard to restore the prior foreground app immediately.
        // Finder の同期的なフォルダーを開くセレクターには、要求を実行できるだけの間、
        // アクティブ化を許す。その直後、通常の起動後の対象別ガードで元の最前面のアプリに戻す。
        let wildcard_lease = prior_frontmost
            .filter(|_| !finder_folder_handoff)
            .map(|prior| {
                crate::focus_steal::FocusStealPreventer::begin_suppression(
                    None,
                    prior,
                    "LaunchAppTool.pre",
                )
            });

        // Predicate captured BEFORE moving inputs into spawn_blocking.
        // Same condition that selects the `openURLs:withApplicationAtURL:`
        // chain over the simpler `openApplicationAtURL:` path. Used after
        // the spawn returns to size the suppression window — the slow
        // path triggers a SECOND activation when the file-open delivers,
        // which lands AFTER the bundle-only-launch activation window.
        // 入力を spawn_blocking に移す前に条件を保存する。単純な `openApplicationAtURL:` では
        // なく `openURLs:withApplicationAtURL:` の一連の処理を選ぶときと同じ条件である。起動処理が
        // 戻った後、抑制期間を決めるのに使う。時間のかかる経路では、ファイルを開く要求の配送時に
        // 2回目のアクティブ化が起き、バンドルだけを起動する場合の抑制期間より後に届くためである。
        let slow_launch_path = !urls.is_empty()
            || !additional_arguments.is_empty()
            || !env.is_empty()
            || creates_new_instance;

        // Move the launch closure inputs into spawn_blocking. The
        // blocking task returns (pid, app_info, windows). Suppression
        // upgrade happens AFTER the blocking call returns (back on the
        // async runtime), then we sleep holding the targeted lease.
        // 起動用クロージャーの入力を spawn_blocking に移す。ブロッキングタスクは
        // (pid, app_info, windows) を返す。呼び出しから戻り非同期ランタイムに
        // 復帰してから、抑制を対象別に切り替え、そのリースを保持したまま待機する。
        let launch_result = tokio::task::spawn_blocking(move || {
            let pid = if let Some(ref bid) = bundle_id {
                if urls.is_empty()
                    && additional_arguments.is_empty()
                    && env.is_empty()
                    && !creates_new_instance
                {
                    crate::apps::launch_app(bid)?
                } else {
                    crate::apps::launch_with_urls_by_bundle(
                        bid,
                        &urls,
                        &additional_arguments,
                        &env,
                        creates_new_instance,
                    )?
                }
            } else {
                let n = name.as_deref().unwrap();
                if urls.is_empty()
                    && additional_arguments.is_empty()
                    && env.is_empty()
                    && !creates_new_instance
                {
                    crate::apps::launch_app_by_name(n)?
                } else {
                    crate::apps::launch_with_urls_by_name(
                        n,
                        &urls,
                        &additional_arguments,
                        &env,
                        creates_new_instance,
                    )?
                }
            };

            // Retry loop: LaunchServices returns before WindowServer has
            // registered the new windows. Poll up to 5x100ms.
            // LaunchServices は WindowServer が新しいウィンドウを
            // 登録する前に戻るため、100ミリ秒間隔で最大5回確認する。
            let windows = resolve_windows_for_pid(pid);

            let app_info: Option<crate::apps::AppInfo> = {
                let apps = crate::apps::list_running_apps();
                apps.into_iter().find(|a| a.pid == pid)
            };

            Ok::<_, anyhow::Error>((pid, app_info, windows))
        })
        .await;

        // Upgrade to targeted suppression now that we know the real pid.
        // Keep the wildcard lease alive until immediately AFTER we've
        // armed the targeted one — that's the PR #1521 overlap window.
        //
        // `self_activation_suppressed` is the outcome of the belt-and-
        // braces demotion check: `None` when the check didn't run
        // (no prior frontmost / launch failed / pid == prior), `Some(true)`
        // when the target was NOT frontmost after the suppression window
        // (or we successfully re-demoted it), `Some(false)` when the
        // re-demote failed and the target is still stealing focus.
        // Surfaced in the structured response so callers can observe
        // whether focus-steal prevention actually held.
        // 実際の PID が分かったので、対象別の抑制に切り替える。対象別の抑制を有効にした直後まで、
        // 対象を限定しないリースも保持する。これが PR #1521 で導入した重複期間である。
        //
        // `self_activation_suppressed` は、念のため対象を再び背面に戻す確認の結果。直前の
        // 最前面が不明、起動失敗、PID が直前の最前面と同じなどの理由で確認しなければ `None`。
        // 抑制期間後に対象が最前面になかった場合や、再び背面に戻せた場合は `Some(true)`。
        // 元に戻せず対象が引き続きフォーカスを奪っている場合は `Some(false)`。フォーカスの
        // 移動を実際に防げたかを呼び出し元が確認できるよう、構造化した応答に含める。
        let mut self_activation_suppressed: Option<bool> = None;
        if let Ok(Ok((pid, _, _))) = &launch_result {
            if let Some(prior) = prior_frontmost {
                if *pid != prior {
                    let targeted_lease = crate::focus_steal::FocusStealPreventer::begin_suppression(
                        Some(*pid),
                        prior,
                        "LaunchAppTool.post",
                    );
                    // Now safe to drop the wildcard — targeted is armed.
                    // 対象別の抑制が有効になったので、対象を限定しない方のリースを解放できる。
                    drop(wildcard_lease);
                    // Hold the targeted lease long enough to cover the
                    // ENTIRE post-launch activation window.
                    //
                    // - Fast path (bundle-only launch, no urls/args/env):
                    //   500ms covers `applicationDidFinishLaunching` plus
                    //   any reflex `NSApp.activate(...)`. Matches Swift
                    //   LaunchAppTool.swift exactly.
                    //
                    // - Slow path (urls / additional_arguments / env /
                    //   creates_new_instance): 2500ms. The slow-path
                    //   `openURLs:withApplicationAtURL:` chain triggers a
                    //   second activation when the file-open delivers to
                    //   the just-launched app — Electron apps (VSCode,
                    //   Cursor, Slack) re-`app.focus()` from inside their
                    //   `open-file` JS handler, AFTER our 500ms window
                    //   would have already closed. Empirically VSCode's
                    //   late activation can land anywhere from ~700ms to
                    //   ~2000ms after the openURLs return. The observer-
                    //   based lease catches any activation that lands
                    //   WHILE held, so widening the window converts the
                    //   late activation from a contract violation into
                    //   another auto-demote.
                    // 起動後にアクティブ化が起き得る期間全体を
                    // カバーできるよう、対象別のリースを十分な時間保持する。
                    //
                    // 高速な経路はバンドルだけを起動し、URL、引数、環境変数の指定がない。
                    // 500ミリ秒で `applicationDidFinishLaunching` と、それに伴う `NSApp.activate(...)` を
                    // カバーする。Swift の LaunchAppTool.swift と完全に一致する。
                    //
                    // 時間のかかる経路（urls、additional_arguments、env、creates_new_instance）では
                    // 2500ミリ秒待つ。`openURLs:withApplicationAtURL:` 経由では起動したアプリにファイルを
                    // 開く要求が届いたときに2回目のアクティブ化が発生する。VSCode、Cursor、Slack などの
                    // Electron アプリは JavaScript の `open-file` ハンドラーで `app.focus()` を再度呼ぶため、
                    // 500ミリ秒の抑制では間に合わない。実測では VSCode の遅延アクティブ化は openURLs が
                    // 戻ってから約700～2000ミリ秒後に起きる。監視用のリースは保持中のアクティブ化を検出する
                    // ので、期間を延ばすことで、遅れて起きた場合も契約違反にならず自動的に背面へ戻せる。
                    let window_ms: u64 = if slow_launch_path { 2500 } else { 500 };
                    tokio::time::sleep(std::time::Duration::from_millis(window_ms)).await;
                    drop(targeted_lease);

                    // Belt-and-braces LOOP: if the target ever pops back
                    // to the foreground after the lease drops (rare —
                    // observer already covered the suppression window —
                    // but happens when the activation fires literally on
                    // the same tokio tick the lease dropped), demote it.
                    // Loop 5x200ms = 1s of post-window coverage. Each
                    // iteration is cheap (one frontmost_pid + maybe one
                    // activate_pid call) so this stays well under the
                    // RPC budget even when the demote keeps working.
                    // 念のためループで確認し、リースの解放後に対象が最前面に戻ったら背面へ戻す。
                    // 監視機構が抑制期間中のイベントを捉えるのでまれだが、tokio の同じ反復で解放と
                    // アクティブ化が重なる場合がある。200ミリ秒ごとに5回、抑制期間後の1秒間を
                    // カバーする。各反復は frontmost_pid 1回と、必要な場合の activate_pid 1回だけ
                    // なので、毎回対象を背面に戻しても RPC の制限時間に十分収まる。
                    let mut demotion_succeeded = true;
                    for _ in 0..5 {
                        let frontmost_now = crate::apps::frontmost_pid();
                        if frontmost_now != Some(*pid) {
                            // Not frontmost — nothing to do this tick.
                            // 対象は最前面にないため、この反復では何もしない。
                            continue;
                        }
                        let activated = crate::apps::activate_pid(prior);
                        let still_frontmost = crate::apps::frontmost_pid() == Some(*pid);
                        if still_frontmost {
                            tracing::warn!(
                                target: "platform_macos::tools::launch_app",
                                launched_pid = *pid,
                                prior_pid = prior,
                                activate_pid_returned = activated,
                                "belt-and-braces demotion iteration failed: \
                                 launched app remained frontmost after \
                                 re-activating prior — will retry"
                            );
                            demotion_succeeded = false;
                        } else {
                            demotion_succeeded = true;
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                    }
                    // Final in-call state determines the structured response.
                    // 呼び出し内で最後に確認した状態に基づいて構造化した応答を決める。
                    let final_frontmost = crate::apps::frontmost_pid();
                    self_activation_suppressed =
                        Some(final_frontmost != Some(*pid) && demotion_succeeded);

                    // Detached late-activation watchdog (slow path only).
                    //
                    // Why: Electron apps with no workspace open (cold-
                    // launched VSCode / Cursor / Slack with a file URL)
                    // re-activate AGAIN when their Welcome window
                    // finishes loading — empirically 4-8 seconds after
                    // the `openURLs:withApplicationAtURL:` call returns.
                    // That's well past the in-call suppression window
                    // and any reasonable extension of it that an agent
                    // workflow would tolerate as caller latency.
                    //
                    // Solution: hold a fresh observer-backed lease in
                    // the background for ~8s, demoting if the launched
                    // pid pops back. The caller doesn't wait — the tool
                    // already returned its honest `self_activation_
                    // suppressed` for the in-call window. The detached
                    // task just keeps the no-foreground-steal contract
                    // honored past the RPC boundary.
                    //
                    // Note on process lifecycle: this watchdog only runs
                    // when the tokio runtime stays alive — i.e. in the
                    // long-running `qwen-cua-driver mcp` / `qwen-cua-driver serve`
                    // daemon modes. The one-shot `qwen-cua-driver call` mode
                    // exits as soon as the tool returns, taking the
                    // detached task with it. Acceptable because the
                    // contract is "no foreground steal during a session
                    // the agent is driving" — `qwen-cua-driver call` doesn't
                    // have a session that outlives the call.
                    //
                    // Tradeoffs:
                    // - Caller latency unchanged (~2.5s for slow path).
                    // - Total observer coverage: ~10.5s post-launch.
                    // - CPU: the observer fires per activation event,
                    //   not per poll; the 250ms tick is just for the
                    //   manual belt-and-braces demote. Cheap.
                    // - If a legitimate user click activates Code while
                    //   the watchdog is alive, we'll demote them. Worst
                    //   case ~10s of "I clicked Code and it didn't come
                    //   forward" — acceptable trade for an automation
                    //   scenario where the agent just launched it.
                    // 遅れて起きるアクティブ化を、呼び出し元から切り離し
                    // て監視する。時間のかかる経路だけで使用する。
                    //
                    // ファイル URL で新規起動した VSCode、Cursor、Slack など、ワークスペースを
                    // 開いていない Electron アプリは、ようこそ画面の読み込み完了時にもう一度アクティブになる。
                    // 実測では `openURLs:withApplicationAtURL:` から戻って4～8秒後である。呼び出し内の
                    // 抑制期間を大きく超え、エージェントが許容できる応答時間の範囲で延長しても対応できない。
                    //
                    // バックグラウンドで新たな監視用リースを約8秒間保持し、起動した PID が再び最前面に
                    // なったら背面に戻す。呼び出し元は待たず、ツールはすでに呼び出し期間内の実際の
                    // 結果を `self_activation_ suppressed` として返している。切り離したタスクは、
                    // フォアグラウンドを奪わないという取り決めを RPC の終了後も維持する。
                    //
                    // プロセスの寿命に関する注意。この監視は tokio ランタイムが動き続ける
                    // `qwen-cua-driver mcp` や `qwen-cua-driver serve` のような常駐デーモンモードでのみ続く。
                    // 単発の `qwen-cua-driver call` はツールから戻った時点で終了し、切り離したタスクも終了する。
                    // 「エージェントが操作しているセッション中にフォアグラウンドを奪わない」という取り決めに対し、
                    // `qwen-cua-driver call` では呼び出しの終了後まで存続するセッションがないので問題ない。
                    //
                    // この方式の利点と制約。
                    // 呼び出し元の待ち時間は変わらない。時間のかかる経路では約2.5秒。
                    // 起動後に監視が続く合計時間は約10.5秒。
                    // 監視機構はポーリングごとではなく、アクティブ化イベントごとに呼ばれる。
                    // 250ミリ秒間隔の処理は、念のため手動で背面に戻す目的だけなので CPU 負荷は小さい。
                    // 監視中に利用者自身が Code をクリックしてアクティブにしても、背面に戻し
                    // てしまう。最悪の場合、約10秒間は Code をクリックしても前面に出てこない。
                    // エージェントが今起動したばかりのアプリを操作するシナリオでは許容する。
                    if slow_launch_path {
                        let launched_pid = *pid;
                        let prior_pid = prior;
                        tokio::spawn(async move {
                            let _lease = crate::focus_steal::FocusStealPreventer::begin_suppression(
                                Some(launched_pid),
                                prior_pid,
                                "LaunchAppTool.watchdog",
                            );
                            let mut late_activations = 0u32;
                            for _ in 0..32 {
                                // 32 × 250ms = 8s
                                // 250ミリ秒を32回で8秒。
                                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                                if crate::apps::frontmost_pid() == Some(launched_pid) {
                                    late_activations += 1;
                                    let _ = crate::apps::activate_pid(prior_pid);
                                }
                            }
                            if late_activations > 0 {
                                tracing::warn!(
                                    target: "platform_macos::tools::launch_app",
                                    launched_pid,
                                    prior_pid,
                                    late_activations,
                                    "watchdog demoted post-RPC late activations \
                                     — slow-path window may need tuning"
                                );
                            }
                        });
                    }
                } else {
                    // pid == prior frontmost (re-launch of an already-
                    // frontmost app). Just drop the wildcard.
                    // PID が直前の最前面と一致するのは、すでに最前面のアプリを
                    // 再度起動した場合。対象を限定しないリースを解放するだけでよい。
                    drop(wildcard_lease);
                }
            }
        } else {
            // Launch failed; just drop the lease.
            // 起動に失敗したため、リースを解放するだけでよい。
            drop(wildcard_lease);
        }

        match launch_result {
            Ok(Ok((pid, app_info, windows))) => {
                let (app_name, bid) = response_identity(
                    app_info.as_ref(),
                    response_bundle_id.as_deref(),
                    response_requested_name.as_deref(),
                );

                let mut summary =
                    format!("Launched {app_name} (pid {pid}) in background.{port_summary}");

                if !windows.is_empty() {
                    summary.push_str("\n\nWindows:");
                    for w in &windows {
                        let title = if w.title.is_empty() {
                            "(no title)".to_owned()
                        } else {
                            format!("\"{}\"", w.title)
                        };
                        summary.push_str(&format!("\n- {title} [window_id: {}]", w.window_id));
                    }
                    summary.push_str(&format!(
                        "\n→ Call get_window_state(pid: {pid}, window_id) to inspect."
                    ));
                }

                let windows_json: Vec<Value> = windows
                    .iter()
                    .map(super::list_windows::window_record_json)
                    .collect();

                let mut structured = serde_json::json!({
                    "pid": pid,
                    "bundle_id": bid,
                    "name": app_name,
                    "windows": windows_json,
                    "launch_state": launch_state(true, true, !windows.is_empty()),
                });
                // Only emit `self_activation_suppressed` when the
                // belt-and-braces demotion check actually ran. `None`
                // means the launch didn't enter the focus-steal path
                // (no prior frontmost, or pid == prior) — surfacing
                // a stale `false` would be misleading.
                // 念のため背面に戻す確認を実際に行ったときだけ `self_activation_suppressed` を
                // 返す。`None` は直前の最前面が不明か、対象の PID と同じで、フォーカス移動の
                // 抑制経路に入らなかったことを表す。ここで古い `false` を返すと誤解を招く。
                if let Some(suppressed) = self_activation_suppressed {
                    structured["self_activation_suppressed"] = serde_json::Value::Bool(suppressed);
                }
                ToolResult::text(summary).with_structured(structured)
            }
            Ok(Err(e)) => structured_launch_failure(&e),
            Err(e) => ToolResult::error(format!("Task error: {e}")),
        }
    }
}

// 【補足】Chromium のリモートデバッグ（DevTools Protocol）を有効にする引数かを大小文字無視で判定する。
// ユーザーの通常プロファイルで DevTools を開くと Cookie 等にアクセスできてしまうため、launch_app では禁止し、
// 隔離プロファイルを証明できる browser_prepare ツールに一本化している。
fn contains_remote_debugging_flag(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    lower.contains("--remote-debugging-port") || lower.contains("--remote-debugging-pipe")
}

// 【補足】cua-driver 自身（リリース版とローカル開発版）の bundle_id か。自分自身を起動させると
// OS の権限付与 UI をエージェントが操作できてしまう恐れがあるため拒否対象にする。
fn is_cua_driver_bundle_id(bundle_id: &str) -> bool {
    matches!(
        bundle_id,
        "com.qwencode.cua-driver" | "com.qwencode.cua-driver.local"
    )
}

fn protected_host_launch_refusal() -> ToolResult {
    structured_launch_error(
        "PROTECTED_HOST_ENTRYPOINT",
        "launch_app cannot launch Qwen Cua Driver's protected host; operating-system permission UI must originate outside the agent tool stream".to_owned(),
        serde_json::json!({}),
    )
}

// ── Blocking helpers ──────────────────────────────────────────────────────────
// ブロッキング処理用の補助関数。

/// Poll for the pid's layer-0 windows, retrying up to 5x100ms to absorb
/// LaunchServices → WindowServer latency (mirrors the Swift reference).
///
/// 対象 PID のレイヤー0のウィンドウを、100ミリ秒間隔で最大5回確認する。Swift の
/// 参照実装と同じく、LaunchServices と WindowServer の間の遅延を吸収する。
fn resolve_windows_for_pid(pid: i32) -> Vec<crate::windows::WindowInfo> {
    for attempt in 0..5 {
        let found: Vec<_> = crate::windows::all_windows()
            .into_iter()
            .filter(|w| w.pid == pid && w.layer == 0)
            .filter(|w| w.bounds.width > 1.0 && w.bounds.height > 1.0)
            .collect();
        if !found.is_empty() {
            return found;
        }
        if attempt < 4 {
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    }
    vec![]
}

// 【補足】エラーコード付きの構造化エラーを作る。details がオブジェクトならキーを最上位にマージし、
// それ以外の値なら "details" キーの下に入れる。呼び出し側は "error" フィールドで機械的に原因を判別できる。
fn structured_launch_error(code: &str, message: String, details: serde_json::Value) -> ToolResult {
    let mut payload = serde_json::json!({
        "error": code,
    });

    match details {
        serde_json::Value::Object(details) => {
            if let serde_json::Value::Object(payload) = &mut payload {
                payload.extend(details);
            }
        }
        details => {
            if let serde_json::Value::Object(payload) = &mut payload {
                payload.insert("details".to_string(), details);
            }
        }
    }

    ToolResult::error(message).with_structured(payload)
}

// 【補足】起動がどの段階まで進んだかを表す: 要求を送れたか / プロセスが動いているか / ウィンドウが出たか。
// エージェントが「再試行すべきか、待つべきか」を判断する材料になる。
fn launch_state(requested: bool, process_running: bool, window_ready: bool) -> serde_json::Value {
    serde_json::json!({
        "requested": requested,
        "process_running": process_running,
        "window_ready": window_ready,
    })
}

// 【補足】応答に載せる（アプリ名, bundle_id）を決める。実際に起動したアプリ情報（app_info）を優先し、
// 取れない場合は要求された name / bundle_id から推定する（不明なら "?"）。
fn response_identity(
    app_info: Option<&crate::apps::AppInfo>,
    requested_bundle_id: Option<&str>,
    requested_name: Option<&str>,
) -> (String, String) {
    let bundle_id = app_info
        .and_then(|app| app.bundle_id.as_deref())
        .filter(|value| !value.is_empty())
        .or(requested_bundle_id)
        .unwrap_or("?")
        .to_owned();

    let name = app_info
        .map(|app| app.name.as_str())
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| requested_app_name(requested_name, requested_bundle_id));

    (name, bundle_id)
}

// 【補足】要求値から表示用のアプリ名を作る。例: "/Applications/Example Editor.app" → "Example Editor"、
// name が無ければ bundle_id の最後の要素（"com.apple.Safari" → "Safari"）を使う。
fn requested_app_name(requested_name: Option<&str>, requested_bundle_id: Option<&str>) -> String {
    if let Some(name) = requested_name.filter(|name| Some(*name) != requested_bundle_id) {
        let file_name = std::path::Path::new(name)
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or(name);
        return file_name
            .strip_suffix(".app")
            .unwrap_or(file_name)
            .to_owned();
    }

    requested_bundle_id
        .and_then(|bundle_id| bundle_id.rsplit('.').next())
        .filter(|name| !name.is_empty())
        .unwrap_or("?")
        .to_owned()
}

// 【補足】起動失敗の anyhow::Error を、原因別のエラーコードに変換する。
// `downcast_ref` は anyhow でラップされたエラーの元の型を取り出す（Java の instanceof + キャストに近い）。
// BadUrl の場合だけ requested=false（要求自体を送れていない）、それ以外は送信済みとして扱う。
fn structured_launch_failure(error: &anyhow::Error) -> ToolResult {
    use crate::apps::nsworkspace::LaunchError;

    let (code, requested) = if let Some(launch_error) = error.downcast_ref::<LaunchError>() {
        match launch_error {
            LaunchError::Cocoa(_) => ("NSWORKSPACE_LAUNCH_FAILED", true),
            LaunchError::NoApp => ("LAUNCH_RESULT_MISSING", true),
            LaunchError::Timeout => ("LAUNCH_CALLBACK_TIMEOUT", true),
            LaunchError::BadUrl(_) => ("APP_URL_INVALID", false),
        }
    } else {
        ("LAUNCH_FAILED", false)
    };

    structured_launch_error(
        code,
        format!("Launch failed: {error:#}"),
        serde_json::json!({
            "launch_state": launch_state(requested, false, false),
        }),
    )
}

// 【補足】urls のうちローカルファイルを指すものが存在するか、起動前に確認する。
// 存在しないパスをアプリに渡すと分かりにくい失敗になるため、FILE_NOT_FOUND として先に返す。問題なければ None。
fn preflight_file_urls(urls: &[String]) -> Option<ToolResult> {
    for raw in urls {
        let Some(path) = local_file_target(raw) else {
            continue;
        };
        if !path.exists() {
            return Some(structured_launch_error(
                "FILE_NOT_FOUND",
                format!(
                    "Local launch_app url target does not exist: {}",
                    path.display()
                ),
                serde_json::json!({
                    "url": raw,
                    "path": path.display().to_string(),
                }),
            ));
        }
    }
    None
}

fn normalize_launch_url(raw: String) -> String {
    local_file_target(&raw)
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or(raw)
}

// 【補足】URL 文字列がローカルファイルを指すならそのパスを返し、https: などの URL なら None。
// - file:// で始まる場合: localhost を除き、%XX をデコードし、~ を展開する。
// - ':' を含み / や ~ で始まらない場合: URL スキームとみなして None。
// - それ以外: 相対/絶対パスとして ~ 展開して返す。
fn local_file_target(raw: &str) -> Option<PathBuf> {
    if raw.is_empty() {
        return Some(PathBuf::from(raw));
    }
    if let Some(rest) = raw.strip_prefix("file://") {
        let path = rest.strip_prefix("localhost").unwrap_or(rest);
        let decoded = percent_decode_path(path);
        return Some(expand_tilde(&decoded));
    }
    let looks_like_url = raw.contains(':') && !raw.starts_with('/') && !raw.starts_with('~');
    if looks_like_url {
        return None;
    }
    Some(expand_tilde(raw))
}

fn expand_tilde(path: &str) -> PathBuf {
    if path == "~" {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home);
        }
    } else if let Some(rest) = path.strip_prefix("~/") {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(path)
}

// 【補足】%XX 形式のパーセントエンコードをバイト単位でデコードし、UTF-8 として解釈する
// （不正なバイト列は置換文字になる）。外部クレートを使わない最小実装。
fn percent_decode_path(path: &str) -> String {
    let bytes = path.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(high), Some(low)) = (hex_value(bytes[i + 1]), hex_value(bytes[i + 2])) {
                decoded.push((high << 4) | low);
                i += 3;
                continue;
            }
        }

        decoded.push(bytes[i]);
        i += 1;
    }

    String::from_utf8_lossy(&decoded).into_owned()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::{
        contains_remote_debugging_flag, is_cua_driver_bundle_id, local_file_target,
        normalize_launch_url, preflight_file_urls, response_identity, structured_launch_failure,
        LaunchAppTool,
    };
    use cua_driver_core::tool::Tool;
    use serde_json::json;
    use std::path::PathBuf;

    // 【補足】テスト: スキームの無い絶対/相対パスはファイルとして扱われること（存在確認はここではしない）。
    #[test]
    fn local_file_target_treats_plain_paths_as_files() {
        assert_eq!(
            local_file_target("/tmp/does-not-exist.md"),
            Some(PathBuf::from("/tmp/does-not-exist.md"))
        );
        assert_eq!(
            local_file_target("relative/path.md"),
            Some(PathBuf::from("relative/path.md"))
        );
    }

    // 【補足】テスト: ~/ が HOME に展開され、https URL は変換されないこと。
    #[test]
    fn launch_url_normalization_expands_home_relative_paths() {
        let home = PathBuf::from(std::env::var_os("HOME").expect("HOME must be set for macOS"));

        assert_eq!(
            PathBuf::from(normalize_launch_url("~/Desktop/BenchInbox".to_owned())),
            home.join("Desktop/BenchInbox")
        );
        assert_eq!(
            normalize_launch_url("https://example.com".to_owned()), // URL は変換されない
            "https://example.com"
        );
    }

    // 【補足】テスト: https / about / 独自スキームの URL はファイル扱いしない（存在確認の対象外）こと。
    #[test]
    fn local_file_target_skips_remote_and_custom_schemes() {
        assert_eq!(local_file_target("https://example.com"), None); // リモートの URL
        assert_eq!(local_file_target("about:blank"), None);
        assert_eq!(local_file_target("myapp://open/item"), None); // 独自スキーム
    }

    // 【補足】テスト: 存在しないファイルは FILE_NOT_FOUND の構造化エラーになり、path が最上位に入ること。
    #[test]
    fn preflight_file_urls_returns_structured_file_not_found() {
        let missing = "/tmp/cua-driver-definitely-missing-file-for-test.md".to_string();
        let result = preflight_file_urls(&[missing]).expect("missing file should error");
        assert_eq!(result.is_error, Some(true));
        let structured = result.structured_content.expect("structured error");
        assert_eq!(structured["error"], "FILE_NOT_FOUND");
        assert_eq!(
            structured["path"],
            "/tmp/cua-driver-definitely-missing-file-for-test.md"
        );
        assert!(structured.get("details").is_none());
    }

    // 【補足】テスト: file:// URL はパーセントデコードしてから存在確認すること（しないと空白や日本語を含むパスが誤って「無い」と判定される）。
    #[test]
    fn local_file_target_percent_decodes_file_urls_before_path_checks() {
        assert_eq!(
            local_file_target("file:///tmp/My%20Doc.txt"), // %20 は空白になる
            Some(PathBuf::from("/tmp/My Doc.txt"))
        );
        assert_eq!(
            local_file_target("file://localhost/tmp/%E2%9C%93.txt"), // localhost 付き・UTF-8
            Some(PathBuf::from("/tmp/✓.txt"))
        );
    }

    // 【補足】テスト: リモートデバッグ引数は port/pipe・大文字表記のどちらでも検出され、無関係な引数は通ること。
    #[test]
    fn rejects_all_chromium_remote_debugging_spellings() {
        assert!(contains_remote_debugging_flag("--remote-debugging-port=0"));
        assert!(contains_remote_debugging_flag("--REMOTE-DEBUGGING-PIPE"));
        assert!(!contains_remote_debugging_flag(
            "--user-data-dir=/tmp/profile"
        ));
    }

    // 【補足】テスト: cua-driver 自身の bundle_id（リリース版・ローカル版）だけが保護対象と判定されること。
    #[test]
    fn recognizes_release_and_local_protected_host_bundle_ids() {
        assert!(is_cua_driver_bundle_id("com.qwencode.cua-driver"));
        assert!(is_cua_driver_bundle_id("com.qwencode.cua-driver.local"));
        assert!(!is_cua_driver_bundle_id("com.trycua.harness.tauri"));
    }

    // 【補足】テスト: 起動コールバックのタイムアウトは「要求は送った・プロセスもウィンドウも未確認」と報告されること。
    #[test]
    fn launch_timeout_reports_requested_without_process_or_window() {
        let error = anyhow::Error::new(crate::apps::nsworkspace::LaunchError::Timeout)
            .context("Failed to launch com.example.App");
        let result = structured_launch_failure(&error);
        let structured = result.structured_content.expect("structured error");

        assert_eq!(result.is_error, Some(true));
        assert_eq!(structured["error"], "LAUNCH_CALLBACK_TIMEOUT");
        assert_eq!(structured["launch_state"]["requested"], true);
        assert_eq!(structured["launch_state"]["process_running"], false);
        assert_eq!(structured["launch_state"]["window_ready"], false);
    }

    // 【補足】テスト: 不正 URL の場合は requested=false（要求自体を送っていない）と報告されること。
    #[test]
    fn invalid_url_reports_request_was_not_sent() {
        let error = anyhow::Error::new(crate::apps::nsworkspace::LaunchError::BadUrl(
            "bad url".to_owned(),
        ))
        .context("Failed to launch com.example.App");
        let result = structured_launch_failure(&error);
        let structured = result.structured_content.expect("structured error");

        assert_eq!(structured["error"], "APP_URL_INVALID");
        assert_eq!(structured["launch_state"]["requested"], false);
        assert_eq!(structured["launch_state"]["process_running"], false);
        assert_eq!(structured["launch_state"]["window_ready"], false);
    }

    // 【補足】テスト: 起動したアプリの情報が取れない場合、要求の bundle_id / パスから名前を推定すること。
    #[test]
    fn process_only_response_falls_back_to_requested_identity() {
        assert_eq!(
            response_identity(None, Some("com.apple.Safari"), None),
            ("Safari".to_owned(), "com.apple.Safari".to_owned())
        );
        assert_eq!(
            response_identity(
                None,
                Some("com.example.Editor"),
                Some("/Applications/Example Editor.app"),
            ),
            ("Example Editor".to_owned(), "com.example.Editor".to_owned())
        );
    }

    // 【補足】テスト（セキュリティ）: 権限ホスト用の隠し引数を additional_arguments に混ぜても、
    // cua-driver 自身の bundle_id を指定しても、PROTECTED_HOST_ENTRYPOINT で拒否されること。
    // エージェントが OS の権限付与処理を偽装・誘発できないことを保証する。
    #[tokio::test]
    async fn launch_app_cannot_reach_private_permission_host_entrypoint() {
        let result = LaunchAppTool
            .invoke(json!({
                "bundle_id": "com.example.not-installed",
                "additional_arguments": [
                    "__permissions-host-request",
                    "--result-file",
                    "/tmp/cua-driver-permissions-forged.json"
                ]
            }))
            .await;
        assert_eq!(result.is_error, Some(true));
        assert_eq!(
            result.structured_content.unwrap()["error"],
            "PROTECTED_HOST_ENTRYPOINT"
        );

        let result = LaunchAppTool
            .invoke(json!({ "bundle_id": "com.qwencode.cua-driver" }))
            .await;
        assert_eq!(result.is_error, Some(true));
        assert_eq!(
            result.structured_content.unwrap()["error"],
            "PROTECTED_HOST_ENTRYPOINT"
        );
    }
}
