package com.alibaba.qwen.code.runtimebroker;

import java.util.Map;

// 【補足】このファイルの役割: 拡張機能（extension）のコマンドを Runtime に送る前に、
// 通常ツールの権限（コミット済みのもの）で許可されているかを確認する契約。
// 実装は persistence の managedagent/persistence/ManagedExtensionCommandVerifier.java。
// 許可されていなければ verify() が例外を投げる（戻り値はない）。

/** Checks the committed ordinary-tool permission before an extension command dispatch. （拡張コマンドを dispatch する前に、コミット済みの通常ツール権限を確認する） */
@FunctionalInterface
public interface RuntimeExtensionCommandVerifier {
    public void verify(RuntimeBindingRecord runtime, RuntimeSession session, Map<String, Object> operation);
}
