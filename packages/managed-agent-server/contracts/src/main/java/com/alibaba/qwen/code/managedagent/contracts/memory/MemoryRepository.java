package com.alibaba.qwen.code.managedagent.contracts.memory;

import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Admission;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Query;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Result;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Store;

import java.util.List;

// 【補足】このファイルの役割: 個人メモリの DB 側の操作（ストア管理と冪等性レシート管理）を表すインターフェース。
// 実装: persistence/.../ManagedMemoryStore。呼び出し元: control-plane/.../ManagedMemoryService、
// server/.../api/ManagedMemoryController（ストアの作成・一覧）。
// 1 回のメモリ操作は次の手順で行う（外部 API 呼び出しを DB トランザクションの外に出すため）:
//   1. admit(): 書き込み権限を確認し、冪等性レシートを "DISPATCHED" で記録（処理済みなら replay を返す）
//   2. （MemoryProvider.execute() で Mem0 を呼ぶ）
//   3. complete(): 結果をレシートに保存し、保存済みの結果を返す
public interface MemoryRepository {
    // 【補足】メモリ機能（または前提の Session Store）が無効なら 503 例外を投げる。
    void requireEnabled();
    // 【補足】actorId（利用者）が所有するメモリストアを作成・一覧する。
    Store create(String tenantId, String actorId);
    List<Store> list(String tenantId, String actorId);
    Admission admit(String tenantId, String sessionId, String writerToken, Query query);
    Result complete(Admission admission, Result result);
}
