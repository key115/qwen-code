package com.alibaba.acp.sdk.protocol.client.response.terminal;

import com.alibaba.acp.sdk.protocol.jsonrpc.Response;

import static com.alibaba.acp.sdk.protocol.client.response.terminal.TerminalOutputResponse.TerminalOutputResponseResult;

// 【補足】このファイルの役割: エージェントからの「terminal/output」リクエストへの応答。
// エージェントがクライアント側で起動したターミナル（コマンド実行）の現在の出力を取得するときに使う。
// 値は session/event/consumer/TerminalEventConsumer.java の onTerminalOutput() が作る。
// - output: これまでの出力文字列
// - truncated: 出力が上限を超えて切り詰められたか（Boolean なので未設定は null になり得る）
// - exitStatus: コマンドが終了していれば終了コード／シグナル。実行中なら null
public class TerminalOutputResponse extends Response<TerminalOutputResponseResult> {
    public static class TerminalOutputResponseResult {
        private String output;
        private Boolean truncated;
        private TerminalExitStatus exitStatus;

        // Getters and setters
        // ゲッターとセッター
        public String getOutput() {
            return output;
        }

        public void setOutput(String output) {
            this.output = output;
        }

        public Boolean getTruncated() {
            return truncated;
        }

        public void setTruncated(Boolean truncated) {
            this.truncated = truncated;
        }

        public TerminalExitStatus getExitStatus() {
            return exitStatus;
        }

        public void setExitStatus(TerminalExitStatus exitStatus) {
            this.exitStatus = exitStatus;
        }

        // 【補足】終了状態。通常終了なら exitCode、シグナル（例: "SIGTERM"）で殺された場合は signal が入る。
        public static class TerminalExitStatus {
            private Long exitCode;
            private String signal;

            // Getters and setters
            // ゲッターとセッター
            public Long getExitCode() {
                return exitCode;
            }

            public void setExitCode(Long exitCode) {
                this.exitCode = exitCode;
            }

            public String getSignal() {
                return signal;
            }

            public void setSignal(String signal) {
                this.signal = signal;
            }
        }
    }
}
