package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;

import java.util.Map;
import java.util.Optional;

// 【補足】このファイルの役割: カスタムエージェント定義（システムプロンプト・使うスキルやツール・フック等を JSON で
// 記述したもの）を、リビジョン付きで保存するストアの契約。更新のたびにリビジョンが増え、過去の版も残る。
// - 実装は persistence の JdbcManagedAgentDefinitionStore。
// - 利用元: control-plane の ManagedAgentDefinitionService（作成・更新 API）、ManagedSessionResourcesService、
//   adapters の QwenHostedHarnessConnector（セッション開始時に固定された定義を Harness へ渡す）、
//   persistence の AgentSessionPolicies / JdbcManagedSessionSkills など。
// - セッションは作成時の定義リビジョンに固定（pin）されるので、後で定義を更新しても実行中のセッションには影響しない。
public interface ManagedAgentDefinitionStore {
    // 【補足】同時に書き込みがあって競合したことを表す例外。code は "agent_revision_conflict" や "idempotency_conflict"。
    // ManagedAgentDefinitionService はこれを捕まえて replayCommitted() を試し、同じ要求が先にコミット済みならその結果を返す
    // （競合として 409 にするのは、別内容の要求とぶつかった場合だけ）。
    public static final class ConcurrentWriteException
            extends RuntimeException {
        private final String code;

        public ConcurrentWriteException(String code, String message) {
            super(message);
            this.code = code;
        }

        public String code() {
            return code;
        }
    }

    // 【補足】定義の 1 リビジョン。digest は定義内容のハッシュ、definitionJson は定義本体の JSON 文字列。
    public record DefinitionRevision(String agentId, long revision,
            String digest, String definitionJson, long createdAt) {
    }

    // 【補足】作成・更新の結果。replayed=true は同じ冪等キーの既存結果を返したこと。
    public record Admission(DefinitionRevision revision, boolean replayed) {
    }

    // 【補足】定義を新規作成する（リビジョン 1）。idempotencyKey と requestDigest で二重作成を防ぐ。
    public Admission create(String tenantId, String idempotencyKey,
            String requestDigest, String agentId, String digest,
            String definitionJson, long now);

    // 【補足】既存の定義に新しいリビジョンを追加する。
    public Admission update(String tenantId, String idempotencyKey,
            String requestDigest, String agentId, String digest,
            String definitionJson, long now);

    // 【補足】セッションが固定している定義リビジョンの内容をマップで返す（skills や hook_catalog などを読む）。
    public Map<String, Object> pinnedContent(SessionRecord session);

    // 【補足】最新リビジョン。latestForUpdate() は同じものを行ロック付き（SELECT ... FOR UPDATE）で読む版で、
    // 更新の直前に使い、並行する更新が同じリビジョン番号を使わないようにする。
    public Optional<DefinitionRevision> latest(String tenantId,
            String agentId);

    public Optional<DefinitionRevision> latestForUpdate(String tenantId,
            String agentId);

    public Optional<DefinitionRevision> find(String tenantId, String agentId,
            long revision);

    // 【補足】同じ冪等キー・同じ要求内容で既にコミットされた結果があれば返す（並行要求の後着側が使う）。
    public Optional<Admission> replayCommitted(String tenantId,
            String idempotencyKey, String requestDigest);

    // 【補足】定義が見つからないときの 404 エラー。
    public static ManagedAgentException notFound() {
        return new ManagedAgentException(404, "agent_not_found",
                "The agent definition was not found.");
    }
}
