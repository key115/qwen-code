fn main() {
    // 【補足】このファイルの役割: Cargo のビルドスクリプト（コンパイル前に実行される）。
    // Windows では cua-driver-uia.manifest（uiAccess=true などを宣言するアプリケーションマニフェスト）を
    // 実行ファイルに埋め込む。uiAccess=true の実行ファイルは、管理者権限ウィンドウなど通常は触れない
    // UI にもアクセスできる特別な権限で動く（署名と保護されたフォルダーへの配置が必要）。
    // rerun-if-changed は「マニフェストが変わったときだけ再実行せよ」と Cargo に伝える指示。
    #[cfg(target_os = "windows")]
    {
        embed_manifest::embed_manifest_file("cua-driver-uia.manifest")
            .expect("failed to embed cua-driver-uia.manifest");
        println!("cargo:rerun-if-changed=cua-driver-uia.manifest");
    }
}
