package com.alibaba.acp.sdk.protocol.jsonrpc;

// 【補足】このファイルの役割: ACP 標準に無い拡張（extension）通知を表す汎用クラス。
// params を Object 型で受けるので、任意の形の拡張通知を保持できる。
public class ExtNotification extends MethodMessage<Object> {
}
