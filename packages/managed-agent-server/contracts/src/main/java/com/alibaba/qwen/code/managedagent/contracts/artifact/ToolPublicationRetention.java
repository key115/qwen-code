package com.alibaba.qwen.code.managedagent.contracts.artifact;
import java.time.Duration;
import java.util.List;
// 【補足】このファイルの役割: ツール出力の公開物（tool publication）の保持・削除状況を観測するインターフェース。
// 実装: persistence/.../ToolPublicationRetentionStore。
// 呼び出し元: control-plane/.../artifact/ToolPublicationRetentionObserver.tick()（60 秒ごと）が、
// 猶予期間（grace）を過ぎて削除候補となる公開物を取得し、件数・削除可能バイト数・削除できない理由別の
// 件数をログに出す（観測のみで、削除そのものはしない）。
public interface ToolPublicationRetention {
    // 【補足】削除候補 1 件。blocker が null なら削除可能、非 null ならその理由で削除できない。
    public record Candidate(String scope, String publication, String tenant, String session,
            long bytes, String blocker) { }
    public List<Candidate> observe(Duration grace);
}
