package com.alibaba.qwen.code.managedagent.memory;

import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Query;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Result;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryProvider;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryRepository;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionSynchronizationManager;

// 【補足】このファイルの役割: セッションからの個人メモリ（長期記憶）問い合わせを処理するサービス。
// 呼び出し元: server/.../api/ManagedMemorySessionController
//   （POST /internal/managed-session-store/v1/sessions/{sessionId}/memory:query）。
// DB 側の冪等性管理は MemoryRepository、外部メモリサービス（例: Mem0）呼び出しは MemoryProvider が担う。
@Service
public class ManagedMemoryService {
    private final MemoryRepository repository;
    private final MemoryProvider provider;

    public ManagedMemoryService(MemoryRepository repository, MemoryProvider provider) {
        this.repository = repository;
        this.provider = provider;
    }

    // 【補足】1 回のメモリ操作を冪等（同じリクエストを再送しても結果が変わらない）に実行する。
    //   1. 呼び出し時点で DB トランザクションが開いていたらエラー。外部 API 呼び出し中に DB ロックを
    //      握り続けないよう、admit() と complete() をそれぞれ独立したトランザクションで動かす必要があるため。
    //   2. query.validate() で入力を検証
    //   3. repository.admit(): writerToken で書き込み権限を確認し、処理開始を記録する。
    //      同じリクエストが処理済みなら replay（保存済みの結果）が入っているので、それをそのまま返す
    //   4. provider.execute() で外部メモリサービスを呼び、その結果を repository.complete() で保存して返す
    public Result query(String tenant, String session, String writerToken, Query query) {
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("Memory provider calls require a fresh transaction.");
        }
        query.validate();
        var admission = repository.admit(tenant, session, writerToken, query);
        if (admission.replay() != null) {
            return admission.replay();
        }
        return repository.complete(admission, provider.execute(admission.namespace(), query));
    }
}
