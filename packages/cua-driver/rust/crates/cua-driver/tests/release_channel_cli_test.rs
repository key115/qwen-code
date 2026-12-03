use std::process::Command;

// 【補足】このファイルの役割: `qwen-cua-driver channel ...` サブコマンド（更新を受け取るリリースチャネル
// stable / nightly の選択）の CLI 結合テスト。
// - 選択結果は `$CUA_DRIVER_RS_HOME/release-channel` というテキストファイルに保存される。
// - テストごとに tempfile::tempdir() で一時ディレクトリを作り、それを CUA_DRIVER_RS_HOME に渡すので、
//   開発者の実際の設定を汚さず、テスト同士も干渉しない（一時ディレクトリは変数の破棄時に自動削除）。

// 【補足】ビルド済みの CLI バイナリを引数付きで実行し、終了コード・stdout・stderr をまとめて返すヘルパー。
// `env!("CARGO_BIN_EXE_qwen-cua-driver")` は cargo が結合テストのコンパイル時に埋め込む
// バイナリのパス（コンパイル時定数）。テレメトリー送信はテスト中に外部通信しないよう無効化している。
fn run(home: &std::path::Path, args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_qwen-cua-driver"))
        .args(args)
        .env("CUA_DRIVER_RS_HOME", home)
        .env("CUA_DRIVER_RS_TELEMETRY_ENABLED", "0")
        .output()
        .expect("run cua-driver")
}

#[test]
fn channel_cli_persists_and_reports_the_selected_channel() {
    // 【補足】チャネル設定の一連の流れを確認する:
    //   1. 何も保存されていない初期状態では stable と報告される
    //   2. `channel set nightly` で release-channel ファイルに "nightly\n" が書かれる
    //   3. 再度 status を取ると nightly が返る（保存した値が次回起動時に読み込まれる）
    // `let initial: Value = ...` のように同名変数で再宣言するのは Rust のシャドーイング（前の値を隠す）。
    let home = tempfile::tempdir().expect("temp home");

    let initial = run(home.path(), &["channel", "status", "--json"]);
    assert!(
        initial.status.success(),
        "{}",
        String::from_utf8_lossy(&initial.stderr)
    );
    let initial: serde_json::Value = serde_json::from_slice(&initial.stdout).expect("initial json");
    assert_eq!(initial["selected_channel"], "stable");

    let changed = run(home.path(), &["channel", "set", "nightly", "--json"]);
    assert!(
        changed.status.success(),
        "{}",
        String::from_utf8_lossy(&changed.stderr)
    );
    assert_eq!(
        std::fs::read_to_string(home.path().join("release-channel")).expect("saved preference"),
        "nightly\n"
    );

    let status = run(home.path(), &["channel", "status", "--json"]);
    assert!(
        status.status.success(),
        "{}",
        String::from_utf8_lossy(&status.stderr)
    );
    let status: serde_json::Value = serde_json::from_slice(&status.stdout).expect("status json");
    assert_eq!(status["selected_channel"], "nightly");
}

#[test]
fn channel_cli_fails_closed_on_invalid_saved_state() {
    // 【補足】保存ファイルが壊れている（"broken" など未知の値）ときに、黙って stable に戻すのではなく
    // エラー終了する「フェイルクローズ（fail closed）」動作を確認する。
    // エラーメッセージには正しい値の候補と、復旧方法（`channel set stable`）が含まれていなければならない。
    // 黙って既定値に戻すと、利用者が nightly を選んだつもりのまま気付けないため。
    let home = tempfile::tempdir().expect("temp home");
    std::fs::write(home.path().join("release-channel"), "broken\n").expect("invalid state");

    let output = run(home.path(), &["channel", "status", "--json"]);
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("expected `stable` or `nightly`"),
        "{stderr}"
    );
    assert!(stderr.contains("channel set stable"), "{stderr}");
}
