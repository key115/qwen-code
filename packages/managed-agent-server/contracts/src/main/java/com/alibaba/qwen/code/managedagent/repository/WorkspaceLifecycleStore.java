package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.fasterxml.jackson.databind.JsonNode;

// 【補足】このファイルの役割: Workspace に紐付いたセッションのライフサイクル操作（CLOSE / ARCHIVE / DELETE）を、
// 中断しても安全にやり直せるよう、進行状況を DB に記録・検証するストアの契約。
// - 実装は persistence の JdbcWorkspaceLifecycleStore。
// - 利用元は control-plane の SessionLifecycleCoordinator。おおまかな手順:
//   1. requireSettledExecutions(): 実行中のツール実行がすべて確定していることを確認
//   2. recoverEffects(): 以前の試行で保存した「効果の受領記録」（終了時フックの実行結果など）があれば読み、無ければ
//      ジャーナルから組み立てを試みる。組み立てられなければ null → Harness に確定（settle）を依頼して saveEffects() で保存
//   3. （プロトコル v2）リソースを停止した後、verifyOutputContents() / verifyResources() で出力と付随リソースを検証
//   4. verifyCompletion(): 受領記録・writer の不在・Harness の停止を確認して完了とする
// どの段階でも条件を満たさなければ blocked()（409）で止め、次回の試行で続きから再開する。
public interface WorkspaceLifecycleStore {
    // 【補足】保存済みの効果の受領記録を返す（無ければジャーナルから生成を試み、できなければ null）。
    public JsonNode recoverEffects(OperationRecord operation);

    // 【補足】Harness が返した効果の受領記録を、検証してから保存する。
    public void saveEffects(OperationRecord operation, JsonNode receipt);

    // 【補足】操作が完了してよいかを最終確認する（受領記録がある・有効な writer がいない・Harness が停止済み）。
    public void verifyCompletion(OperationRecord operation);

    // 【補足】このセッションのツール実行がすべて確定していることを要求する。
    public void requireSettledExecutions(OperationRecord operation);

    // 【補足】ライフサイクル v2 で、出力の内容と付随リソース（MCP サーバー等）の状態を検証する。
    public void verifyOutputContents(OperationRecord operation);

    public void verifyResources(OperationRecord operation);

    // 【補足】操作 ID と処理権の世代から、Runtime 側へ渡すライフサイクル権限を作る。
    // 世代を含めるので、処理権を取り直した後に古い試行の権限で操作されることはない。
    public static RuntimeLifecycleAuthority authority(OperationRecord operation) {
        return new RuntimeLifecycleAuthority(operation.operationId(), operation.claimGeneration());
    }

    // 【補足】ライフサイクルの復旧が進められないことを表す 409。code で原因を示す（例: workspace_lifecycle_writer_active）。
    public static ManagedAgentException blocked(String code) {
        return new ManagedAgentException(409, code, "Workspace lifecycle recovery is blocked.");
    }
}
