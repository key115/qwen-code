fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rustc-cdylib-link-arg=-Wl,-install_name,@rpath/libcua_driver_sdk.dylib");

        // ScreenCaptureKit's Swift bridge links libswift_Concurrency through
        // @rpath. Linker arguments emitted by a transitive dependency do not
        // reach this final cdylib, so make the released SDK independently
        // loadable by Python, Node, and other hosts. @loader_path also permits
        // a future package to colocate a back-deployed Swift runtime without
        // changing the public ABI or loader contract.
        // ScreenCaptureKit の Swift ブリッジは @rpath 経由で libswift_Concurrency に
        // リンクする。間接依存が出力するリンカー引数は最終成果物の cdylib まで
        // 届かないため、配布する SDK を Python、Node などのホストから単独で読み込めるように
        // する。@loader_path を使うと、将来は古い OS 向けの Swift ランタイムも、
        // 公開 ABI や読み込みの取り決めを変えずに同じ場所に配置できる。
        println!("cargo:rustc-cdylib-link-arg=-Wl,-rpath,/usr/lib/swift");
        println!("cargo:rustc-cdylib-link-arg=-Wl,-rpath,@loader_path");

        // Cargo links this crate's unit-test harness as an executable rather
        // than a cdylib, so mirror the runtime paths for that final artifact.
        // Cargo はこのクレートの単体テスト用ハーネスを cdylib ではなく実行ファイルとして
        // リンクする。その最終成果物にも同じランタイムパスを設定する。
        println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
        println!("cargo:rustc-link-arg=-Wl,-rpath,@loader_path");
    }
}
