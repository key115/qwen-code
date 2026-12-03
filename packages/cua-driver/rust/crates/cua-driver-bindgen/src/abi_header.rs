use std::path::PathBuf;

// 【補足】このファイルの役割: バイナリ `cua-driver-abi-header` のエントリポイント。
// cua-driver-sdk クレートの `extern "C"` 関数・型から、C 言語向けヘッダー
// `rust/include/cua_driver_abi.h` を cbindgen で生成する（C/C++ や他言語の FFI から SDK を呼ぶための宣言）。
// - 実行方法: `cargo run -p cua-driver-bindgen --bin cua-driver-abi-header`（生成して上書き）
//             `... -- --check`（CI 向け。コミット済みヘッダーが最新かを比較するだけで書き込まない）
// - 設定は crates/cua-driver-sdk/cbindgen.toml。Cargo.toml で同じクレートの別 bin（main.rs）と並んで定義されている。
// - Java で言えば、JNI のヘッダーを javah で生成し、差分があれば CI を落とす仕組みに近い。

fn main() {
    // 【補足】`--check` が引数にあれば検査モード。std::env::args() の先頭はプログラム名なので skip(1) する。
    let check = std::env::args()
        .skip(1)
        .any(|argument| argument == "--check");
    // 【補足】env!("CARGO_MANIFEST_DIR") はコンパイル時に埋め込まれる「このクレートのディレクトリ」。
    // そこから ../.. で rust/ ワークスペースの根に移動し、canonicalize() で絶対パス化する。
    let workspace = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .expect("canonical Rust workspace");
    let crate_dir = workspace.join("crates/cua-driver-sdk");
    let config_path = crate_dir.join("cbindgen.toml");
    let output_path = workspace.join("include/cua_driver_abi.h");
    let config = cbindgen::Config::from_file(&config_path)
        .unwrap_or_else(|error| panic!("read {}: {error}", config_path.display()));
    let bindings = cbindgen::Builder::new()
        .with_crate(crate_dir)
        .with_config(config)
        .generate()
        .expect("generate Cua Driver ABI header");
    let mut generated = Vec::new();
    bindings.write(&mut generated);
    // 【補足】ここまでで cbindgen がヘッダー全文を文字列として生成済み。以下で 1 か所だけ手で置換する。
    let generated = String::from_utf8(generated).expect("cbindgen emitted UTF-8");
    // `Option<extern "C" fn>` is ABI-compatible with a nullable C function
    // pointer. cbindgen currently emits an opaque Option typedef for an alias;
    // present the actual callback type in the public C declaration instead.
    // `Option<extern "C" fn>` の ABI は null を許容する C の関数ポインターと
    // 互換性がある。現行の cbindgen は型エイリアスから不透明な Option の typedef を
    // 生成するため、公開する C 宣言には実際のコールバック型を示す。
    let generated = generated
        .replace(
            "typedef struct Option_CuaDriverCompletionV1 Option_CuaDriverCompletionV1;\n\n",
            "",
        )
        .replace(
            "Option_CuaDriverCompletionV1 callback",
            "CuaDriverCompletionV1 callback",
        );
    // 【補足】検査モード: 既存ファイルと 1 バイトでも違えば「古い（stale）」として終了コード 1 で失敗する。
    // 通常モード: ファイルを書き換える。どちらも失敗時は panic（= Java の未検査例外で即終了に近い）。

    if check {
        let existing = std::fs::read_to_string(&output_path)
            .unwrap_or_else(|error| panic!("read {}: {error}", output_path.display()));
        if existing != generated {
            eprintln!(
                "{} is stale; run `cargo run -p cua-driver-bindgen --bin cua-driver-abi-header`",
                output_path.display()
            );
            std::process::exit(1);
        }
    } else {
        std::fs::write(&output_path, generated)
            .unwrap_or_else(|error| panic!("write {}: {error}", output_path.display()));
        println!("generated {}", output_path.display());
    }
}
