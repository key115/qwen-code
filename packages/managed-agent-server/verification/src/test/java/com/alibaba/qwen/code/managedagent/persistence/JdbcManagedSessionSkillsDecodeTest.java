package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

// 【補足】このファイルの役割: セッションに保存されたスキル（skills）のスナップショット JSON を読み戻す
// JdbcManagedSessionSkills.decode() のエラー処理を検証する単体テスト。
// 壊れた保存データはどんな壊れ方でもエラーコード session_skills_conflict に統一されること、そして
// 診断のために元の原因（cause）が適切につながっていることを、3 種類の壊れ方で確認する。
class JdbcManagedSessionSkillsDecodeTest {
    private final ObjectMapper json = new ObjectMapper();
    private final RequestDigests digests = new RequestDigests();

    @Test
    void keepsACorruptStoredSnapshotInTheConflictVocabulary() {
        // An unknown field makes sessionSkills raise the admission code
        // agent_definition_unsupported; decode must normalise a corrupt stored
        // snapshot back to session_skills_conflict (chaining the cause) rather
        // than blame the caller's definition for the server's own bad row.
        // 未知のフィールドに対して sessionSkills は受付時のコード agent_definition_unsupported
        // を投げる。保存済みスナップショットの破損を復号時に検出したら、原因を保持して
        // session_skills_conflict にそろえ、サーバーの不正な行を呼び出し元の定義のせいにしない。
        String value = "{\"version\":1,\"skills\":[{\"name\":\"x\",\"description\":\"d\","
                + "\"body\":\"b\",\"unknownField\":\"y\"}],\"digest\":\"sha256:0\"}";
        Throwable error = catchThrowable(
                () -> JdbcManagedSessionSkills.decode(value, json, digests));
        assertThat(error).isInstanceOf(ManagedAgentException.class);
        assertThat(((ManagedAgentException) error).getCode())
                .isEqualTo("session_skills_conflict");
        assertThat(error.getCause()).isInstanceOf(ManagedAgentException.class);
        assertThat(((ManagedAgentException) error.getCause()).getCode())
                .isEqualTo("agent_definition_unsupported");
    }

    @Test
    void preservesTheConflictThrownInsideDecode() {
        // A version-1 snapshot with a wrong key set throws conflict() inside the
        // try; that exact exception (code and no cause) must propagate unchanged.
        // キーの集合が誤ったバージョン1のスナップショットは try 内で conflict() を投げる。
        // その例外そのものをコードも原因なしという状態も変えずに伝播させる。
        String value = "{\"version\":1,\"skills\":[],\"digest\":\"sha256:0\",\"extra\":1}";
        Throwable error = catchThrowable(
                () -> JdbcManagedSessionSkills.decode(value, json, digests));
        assertThat(error).isInstanceOf(ManagedAgentException.class);
        assertThat(((ManagedAgentException) error).getCode())
                .isEqualTo("session_skills_conflict");
        assertThat(error.getCause()).isNull();
    }

    @Test
    void chainsTheJsonCauseThroughTheGenericArm() {
        // Truncated JSON fails readValue before any conflict() throw, so it
        // exits through the generic catch; the chained parse cause is the
        // diagnostic value that arm adds.
        // 途中で切れた JSON は conflict() を投げる前に readValue で失敗し、汎用 catch を通る。
        // その分岐が診断に加えるのは原因としてつないだ解析エラーである。
        Throwable error = catchThrowable(
                () -> JdbcManagedSessionSkills.decode("{\"version\":1,", json, digests));
        assertThat(error).isInstanceOf(ManagedAgentException.class);
        assertThat(((ManagedAgentException) error).getCode())
                .isEqualTo("session_skills_conflict");
        assertThat(error.getCause())
                .isInstanceOf(com.fasterxml.jackson.core.JsonProcessingException.class);
    }
}
