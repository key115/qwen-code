use std::process::Command;
// 【補足】このファイルの役割: Rust SDK の CuaDriver::create_configured()（コードで明示的に権限設定を渡して
// ドライバーを作る API）が、環境変数による権限設定と矛盾する場合に起動を拒否することを確認するテスト。
// 例: コードでは「Standard モードのみ許可」と指定しているのに、環境変数で unrestricted（承認なしの無制限操作）を
// 要求している場合や、管理者が CUA_DRIVER_DISABLE_UNRESTRICTED=1 で無制限モードを禁止しているのに
// コードが Unrestricted を許可しようとしている場合。どちらかを黙って優先すると、意図せず権限が広がる危険がある。
// 環境変数はプロセス全体の状態なので、テストバイナリ自身を子プロセスとして起動し直して（下の run_probe）、
// 子プロセス側だけで環境変数を設定して検証する。

use cua_driver_sdk::{
    ConfiguredDriverOptions, CuaDriver, RuntimeAuthorizationOptions, SessionPermissionMode,
};

// 【補足】この環境変数が設定されている時だけ child_configuration_probe が実際の検証を行う（値はケース名）。
const PROBE_ENV: &str = "CUA_DRIVER_SDK_CONFIGURATION_PROBE";

// 【補足】テスト用の設定を組み立てる。allowed_modes（許可する権限モードの一覧）だけを変え、
// セッションの最大寿命 60 秒・アイドル 30 秒などは固定値にしている。
fn options(allowed_modes: Vec<SessionPermissionMode>) -> ConfiguredDriverOptions {
    ConfiguredDriverOptions {
        claude_code_compatibility: false,
        authorization: RuntimeAuthorizationOptions {
            allowed_modes,
            compatibility_mode: SessionPermissionMode::Standard,
            compatibility_capability_manifest_path: None,
            compatibility_bounded_manifest_path: None,
            unrestricted_acknowledged: true,
            max_session_ttl_seconds: 60,
            max_idle_ttl_seconds: 30,
        },
    }
}

// 【補足】子プロセス側で実行される本体。PROBE_ENV が無い通常の `cargo test` 実行では何もせず成功する
// （`let ... else { return; }` は「パターンに一致しなければ早期 return」という Rust の構文）。
//   - matching: 環境変数とコードの設定が一致 → 作成成功を期待
//   - conflicting_mode / managed_disable: 矛盾 → Err を期待
#[test]
fn child_configuration_probe() {
    let Ok(case) = std::env::var(PROBE_ENV) else {
        return;
    };
    let result = match case.as_str() {
        "matching" | "conflicting_mode" => {
            CuaDriver::create_configured(options(vec![SessionPermissionMode::Standard]))
        }
        "managed_disable" => CuaDriver::create_configured(options(vec![
            SessionPermissionMode::Standard,
            SessionPermissionMode::Unrestricted,
        ])),
        other => panic!("unknown probe case {other}"),
    };

    match case.as_str() {
        "matching" => {
            if let Err(error) = result {
                panic!("matching environment was rejected: {error}");
            }
        }
        "conflicting_mode" | "managed_disable" => {
            assert!(result.is_err(), "contradictory environment was accepted")
        }
        _ => unreachable!(),
    }
}

// 【補足】現在のテスト実行ファイルを `--exact child_configuration_probe` 付きで再実行し、そのテスト 1 つだけを走らせる。
// 親プロセスから引き継いだ権限関連の環境変数を env_remove ですべて消し、指定された環境変数だけを設定するので、
// 開発者の環境設定に結果が左右されない。子プロセスが成功（終了コード 0）しなければ stdout/stderr を表示して失敗する。
fn run_probe(case: &str, environment: &[(&str, &str)]) {
    let mut command = Command::new(std::env::current_exe().expect("current test executable"));
    command
        .args(["--exact", "child_configuration_probe", "--nocapture"])
        .env(PROBE_ENV, case)
        .env_remove("CUA_DRIVER_PERMISSION_MODE")
        .env_remove("CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS")
        .env_remove("CUA_DRIVER_DISABLE_UNRESTRICTED")
        .env_remove("CUA_DRIVER_CAPABILITY_MANIFEST_FILE")
        .env_remove("CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED")
        .env_remove("CUA_DRIVER_SESSION_POLICY_FILE")
        .env_remove("CUA_DRIVER_SESSION_POLICY_APPROVED");
    for (name, value) in environment {
        command.env(name, value);
    }
    let output = command.output().expect("run configuration probe");
    assert!(
        output.status.success(),
        "configuration probe {case} failed:\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );
}

// 【補足】3 つのケースを子プロセスで実行する。unrestricted 指定には承認回避フラグ
// （CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS=1）も併せて設定し、環境変数側としては有効な設定にしたうえで、
// コード側の allowed_modes と矛盾するために拒否されることを確かめている。
#[test]
fn explicit_runtime_configuration_rejects_contradictory_environment() {
    run_probe("matching", &[("CUA_DRIVER_PERMISSION_MODE", "standard")]);
    run_probe(
        "conflicting_mode",
        &[
            ("CUA_DRIVER_PERMISSION_MODE", "unrestricted"),
            ("CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS", "1"),
        ],
    );
    run_probe(
        "managed_disable",
        &[("CUA_DRIVER_DISABLE_UNRESTRICTED", "1")],
    );
}
