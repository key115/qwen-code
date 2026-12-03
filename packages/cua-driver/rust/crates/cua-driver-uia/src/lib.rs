//! Testable authorization policy for the Windows UIAccess worker.
//!
//! The production binary carries a `uiAccess=true` manifest and therefore
//! cannot be launched by an unelevated test runner. Keeping the pure policy in
//! this library lets CI execute the security checks without weakening the
//! production manifest.
//!
//! Windows UIAccess ワーカーの認可ポリシー。単独でテストできる。
//!
//! 製品バイナリのマニフェストには `uiAccess=true` があり、
//! 権限を昇格していないテストランナーでは起動できない。
//! ポリシー判定だけをこのライブラリに置くことで、製品マニフェストの
//! 条件を緩めずに CI でセキュリティ検査を実行できる。

// 【補足】このファイルの役割: main.rs（UIAccess ワーカー本体）が使う「認可判定の純粋関数」だけを置く。
// 起動側は platform-windows/src/uia_worker.rs（デーモン）で、`--authorized-parent-pid <自分の PID>` を
// 付けてワーカーを起動し、pipe_path() と同じ名前の名前付きパイプ（named pipe）へ接続する。
// ワーカーは「その親 PID かつ同じ Windows ユーザー（SID）」からの接続だけを受け付ける。
// こうしないと、同じ PC 上の別プロセスが高権限ワーカーにツール実行を直接依頼できてしまう。

// 【補足】パイプ名を親 PID ごとに分けることで、複数のデーモン（例: 通常版と -local 版）が
// 同時に動いても互いのワーカーに誤接続しない。r"..." は Rust の生文字列（バックスラッシュをエスケープしない）。
pub fn pipe_path(authorized_parent_pid: u32, local: bool) -> String {
    let channel = if local { "-local" } else { "" };
    format!(r"\\.\pipe\qwen-cua-driver{channel}-uia-{authorized_parent_pid}")
}

// 【補足】コマンドライン引数から `--authorized-parent-pid` の値を取り出す。無い・0・数値でない場合は
// エラーにして起動を拒否する（デーモン以外から手で起動されるのを防ぐ）。
// ジェネリクス I は「String を順に返す何か」で、本番は std::env::args()、テストは Vec を渡せる。
#[cfg(target_os = "windows")]
pub fn authorized_parent_pid_from<I>(args: I) -> anyhow::Result<u32>
where
    I: IntoIterator<Item = String>,
{
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        if arg == "--authorized-parent-pid" {
            let value = args
                .next()
                .ok_or_else(|| anyhow::anyhow!("--authorized-parent-pid requires a value"))?;
            let pid = value.parse::<u32>().map_err(|_| {
                anyhow::anyhow!("--authorized-parent-pid must be a positive process id")
            })?;
            if pid == 0 {
                anyhow::bail!("--authorized-parent-pid must be a positive process id");
            }
            return Ok(pid);
        }
    }
    anyhow::bail!(
        "missing --authorized-parent-pid; the UIAccess worker may only be launched by qwen-cua-driver serve"
    )
}

// 【補足】接続してきたクライアントの (PID, SID) が、期待する親 PID と所有者 SID の両方に完全一致するか。
// 識別情報が取れなかった（None）場合も拒否する。
#[cfg(target_os = "windows")]
pub fn client_identity_is_authorized(
    client_identity: Option<(u32, &str)>,
    authorized_parent_pid: u32,
    owner_sid: &str,
) -> bool {
    client_identity == Some((authorized_parent_pid, owner_sid))
}

// 【補足】単体テスト: パイプ名が親 PID とチャネル（通常/-local）で正確に分かれること、
// 親 PID の指定が必須であること、PID と SID のどちらか一方でも違えば拒否されることを確認する。
// 製品バイナリは uiAccess マニフェストのせいで CI 上で起動できないため、判定ロジックだけをここで検証する。
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pipe_is_isolated_by_exact_parent_and_channel() {
        assert_eq!(pipe_path(4242, false), r"\\.\pipe\qwen-cua-driver-uia-4242");
        assert_eq!(pipe_path(4243, false), r"\\.\pipe\qwen-cua-driver-uia-4243");
        assert_eq!(
            pipe_path(4242, true),
            r"\\.\pipe\qwen-cua-driver-local-uia-4242"
        );
    }

    #[cfg(target_os = "windows")]
    mod authorization {
        use super::*;

        #[test]
        fn launch_requires_explicit_parent_pid() {
            assert!(authorized_parent_pid_from(Vec::<String>::new()).is_err());
            assert!(
                authorized_parent_pid_from(vec!["--authorized-parent-pid".into(), "0".into()])
                    .is_err()
            );
            assert_eq!(
                authorized_parent_pid_from(vec!["--authorized-parent-pid".into(), "4242".into()])
                    .unwrap(),
                4242
            );
        }

        #[test]
        fn client_must_match_both_exact_parent_and_owner_sid() {
            assert!(client_identity_is_authorized(
                Some((4242, "S-1-5-21-123")),
                4242,
                "S-1-5-21-123"
            ));
            assert!(!client_identity_is_authorized(
                Some((4243, "S-1-5-21-123")),
                4242,
                "S-1-5-21-123"
            ));
            assert!(!client_identity_is_authorized(
                Some((4242, "S-1-5-21-999")),
                4242,
                "S-1-5-21-123"
            ));
            assert!(!client_identity_is_authorized(None, 4242, "S-1-5-21-123"));
        }
    }
}
