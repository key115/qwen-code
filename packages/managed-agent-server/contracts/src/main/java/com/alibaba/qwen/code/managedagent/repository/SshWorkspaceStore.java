package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeStorage;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;

// 【補足】このファイルの役割: SSH 接続先のノード上のディレクトリを Workspace として登録する「SSH Workspace 作成」操作の
// 状態を DB に保存するストアの契約。実装は persistence の JdbcSshWorkspaceStore。
// 利用元: control-plane の SshWorkspaceService（登録処理と保留操作の判定）、server の SshWorkspaceController（API）、
// adapters の QwenHostedHarnessConnector（SSH ストレージ情報の取得）。
// 登録の流れ（SshWorkspaceService.register）:
//   1. begin(): 冪等キー付きで操作を作る（replay() で同じキーの既存操作を先に探す）
//   2. claim(): 非同期ワーカーが処理権を取り、Intent（登録の意図）を得る
//   3. ノードを調べて識別情報とマーカー（このディレクトリがこの登録のものだという印）を作り、reserve() で記録してから
//      ノードにストレージ登録を依頼する（記録を先にすることで、送信したかどうかを後から判定できる）
//   4. 成功なら complete()、失敗なら fail()（retryable なら再試行）
// 結果不明のまま止まった操作は「保留（parked）」になり、findParked() / parked() で読み、ノード上のマーカーの有無から
// completeParked()（反映済み）/ releaseParked()（未反映）/ reparkParked()（まだ判定不能、後で再確認）で決着させる。
public interface SshWorkspaceStore {
    // 【補足】JSON を LinkedHashMap<String, Object> に変換するための型情報（Java のジェネリクスは実行時に型が消えるので、
    // TypeReference の匿名サブクラスで型引数を保持する Jackson の定番の書き方）。
    public static final TypeReference<LinkedHashMap<String, Object>> MAP = new TypeReference<>() { };

    // 【補足】ストレージの種類（SSH 先のローカルディスク）と、操作の種類。
    public static final String KIND = "SSH_LOCAL";

    public static final String OPERATION = "WORKSPACE_CREATE";

    // 【補足】API に返す操作の状態。replayed=true は同じ冪等キーの既存操作を返したこと。
    public record Operation(String operationId, String type, String status,
            String workspaceId, String failureCode, boolean replayed) {
    }

    // 【補足】登録の意図。どの操作者が、どのノード（nodeId）のどのパスを、どの名前で登録するか。storageId / registrationId は
    // 事前に採番した ID、registration は reserve() で記録した登録内容（未予約なら空）。
    public record Intent(String operationId, String tenantId, String actorId,
            String nodeId, String path, String displayName, String workspaceId,
            String storageId, String registrationId, Map<String, Object> registration) {
    }

    // 【補足】保留中の操作。reserved()=false なら登録内容を記録する前（＝ノードへ送っていない）なので、未反映と確定できる。
    public record Parked(Intent intent, String failureCode) {
        public boolean reserved() {
            return !intent.registration().isEmpty();
        }
    }

    public Operation begin(String tenant, String actor, String key,
            String node, String path, String name);

    public Operation get(String tenant, String actor, String id);

    public Operation replay(String tenant, String actor, String key,
            String node, String path, String name);

    public Intent claim(String tenant, String actor, String id, String owner);

    public void reserve(Intent intent, String owner, Map<String, Object> registration);

    public void complete(Intent intent, String owner);

    public void fail(Intent intent, String owner, String code, boolean retryable);

    public List<StoreModels.ParkedOperation> findParked(int limit);

    public Optional<Parked> parked(String tenant, String operationId);

    public boolean completeParked(String tenant, String operationId);

    public boolean releaseParked(String tenant, String operationId, String code);

    public boolean reparkParked(String tenant, String operationId, long delayMillis);

    // 【補足】登録済みの SSH ストレージ情報（ノード・マウントルート・登録内容）を取得する。
    public SshRuntimeStorage runtimeStorage(RuntimeScope scope);

    public SshRuntimeStorage runtimeStorage(String tenant, String storage);

    // 【補足】バインディングが現在の登録と一致し、利用可能か。
    public boolean verify(ContextBinding binding);

    // 【補足】マップから入れ子のオブジェクトを取り出して Map に変換する（キーが無ければ NullPointerException）。
    public static Map<String, Object> object(Map<String, Object> value, String key) {
        return Codec.JSON.convertValue(Objects.requireNonNull(value.get(key), key), MAP);
    }

    // 【補足】マップから空でない文字列を取り出す。無い・文字列でない・空白なら workspace_unavailable。
    // `instanceof String text` はパターンマッチング（Java 16+）で、型チェックと変数への代入を同時に行う。
    public static String string(Map<String, Object> value, String key) {
        if (!(value.get(key) instanceof String text) || text.isBlank()) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return text;
    }
    // 【補足】インターフェースに private static フィールドを置けないため、ObjectMapper の入れ物として入れ子クラスを使う。
    final class Codec {
        private static final ObjectMapper JSON = new ObjectMapper();

        private Codec() { }
    }
}
