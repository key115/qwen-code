package com.alibaba.qwen.code.managedagent.contracts.memory;

import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Query;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Result;

// 【補足】このファイルの役割: 個人メモリの実際の保存先（外部サービス）を抽象化するインターフェース。
// 実装: adapters/.../adapter/memory/Mem0MemoryProvider（Mem0 HTTP API）、および機能無効時に
// server/.../config/ManagedMemoryConfiguration が返す「常に unavailable」のラムダ。
// 呼び出し元: control-plane/.../memory/ManagedMemoryService.query()。
// namespace はストアごとの分離キー、戻り値は例外を投げず status 付きの Result で失敗も表す。
public interface MemoryProvider {
    Result execute(String namespace, Query query);
}
