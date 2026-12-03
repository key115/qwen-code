package com.alibaba.acp.sdk.protocol.jsonrpc;

// 【補足】このファイルの役割: ACP 標準に無い拡張（extension）リクエストを表す汎用クラス。
// params を Object 型で受けるので、任意の形の拡張リクエストを保持できる。応答は ExtResponse。
public class ExtRequest extends Request<Object> {
}
