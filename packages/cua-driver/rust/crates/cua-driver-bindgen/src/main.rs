fn main() {
    // 【補足】このファイルの役割: バイナリ `cua-driver-bindgen` のエントリポイント。
    // UniFFI（Mozilla 製の Rust → 多言語バインディング生成ツール）の CLI をそのまま呼び出すだけ。
    // cua-driver-sdk の Rust API から Swift/Kotlin/Python/TypeScript(React Native 経由) 等の
    // バインディングを生成する際に使う【推測】。引数の解釈はすべて uniffi_bindgen_main() 側が行う。
    // UniFFI のバージョンをワークスペースで固定するため、外部の uniffi-bindgen ではなくこの bin を使う【推測】。
    uniffi::uniffi_bindgen_main();
}
