package com.alibaba.qwen.code.managedagent.contracts.security;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: WriterCredentialPolicy（contracts/security）のテスト。
// Managed Session Store への書き込みを許可する「書き手トークン（writer token）」を発行・検証するポリシー。
//   - unbound（binding-key 未設定）: トークンを発行せず検証もしない。最初に書いた者が勝つ（first writer wins）従来方式
//   - bound（binding-key 設定済み）: テナント・ワークスペース・セッションのスコープから HMAC で決定的にトークンを作り、
//     書き込み時に一致を要求する。qwt1_ はスコープ用、qwp1_ は配置（placement: どの Pod・どの起動・何世代目か）まで束縛したもの
// 他スコープ用のトークンや自作トークンでの書き込みを拒否することで、セッション履歴の不正な上書きを防ぐ。
class WriterCredentialPolicyTest {
    private static final String KEY = "0123456789abcdef0123456789abcdef";

    // 【補足】unbound ポリシーはトークンを発行できない（issue は例外）が、require は何を渡しても（null でも）通すことを検証する。
    @Test
    void unboundKeepsFirstWriterWins() {
        WriterCredentialPolicy policy = WriterCredentialPolicy.unbound();
        assertThat(policy.isBound()).isFalse();
        assertThatThrownBy(() -> policy.issue("tenant", "workspace", "s"))
                .isInstanceOf(IllegalStateException.class);
        assertThatCode(() -> policy.require("tenant", "workspace", "s",
                "anything-at-all")).doesNotThrowAnyException();
        assertThatCode(() -> policy.require("tenant", "workspace", "s", null))
                .doesNotThrowAnyException();
    }

    // 【補足】bound ポリシーのトークンが決定的であることを検証する:
    // 形式は "qwt1_" + URL セーフな文字（全 48 文字）で、固定の期待値と一致する（実装変更による互換性破壊を検出）。
    // 同じ鍵・同じスコープなら何度・どのインスタンスで発行しても同じ値、スコープや鍵が違えば別の値になる。
    // 決定的なので、サーバー再起動後や別レプリカでも再発行・検証ができる（トークンを DB に保存する必要がない）。
    @Test
    void boundIssuesDeterministicScopeCredentials() {
        WriterCredentialPolicy policy = policy(KEY);
        assertThat(policy.isBound()).isTrue();
        String token = policy.issue("tenant", "workspace", "session");
        assertThat(token).startsWith("qwt1_").hasSize(48)
                .matches("^[A-Za-z0-9_-]{32,512}$");
        assertThat(token).isEqualTo(
                "qwt1_cnFu0wrzOhZP43aYv2E0ACcENiAQbMLbW3fvovzacMA");
        assertThat(policy.issue("tenant", "workspace", "session"))
                .isEqualTo(token);
        assertThat(policy.issue("tenant", "workspace", "other"))
                .isNotEqualTo(token);
        assertThat(policy(KEY).issue("tenant", "workspace", "session"))
                .isEqualTo(token);
        assertThat(policy("ffffffffffffffffffffffffffffffff")
                .issue("tenant", "workspace", "session")).isNotEqualTo(token);
    }

    // 【補足】短すぎる（推測されやすい）binding-key では起動時に例外となり、メッセージで設定名を示すことを検証する。
    @Test
    void rejectsAWeakBindingKey() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionStore().setBindingKey("short");
        assertThatThrownBy(() -> new WriterCredentialPolicy(properties))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("binding-key");
    }

    // 【補足】配置トークン（qwp1_）を検証する。スコープ検証（require）にも配置検証（requirePlacement）にも使えるが、
    // テナント・所有者（pod-a）・起動 ID（boot-a）・エポック（世代番号 1）のどれか 1 つでも違えば拒否される。
    // 古い Pod や再起動前のプロセスが、引き継ぎ後のセッションに書き込んでしまうのを防ぐため。
    // unbound ポリシーでも、配置トークンが提示された場合は検証できないので拒否する。
    @Test
    void placementCredentialsBindScopeOwnerBootAndEpoch() {
        var policy = policy(KEY);
        String token = policy.issue("tenant", "workspace", "session", "pod-a", "boot-a", 1);
        assertThat(token).startsWith("qwp1_").matches("[A-Za-z0-9_-]{32,512}");
        assertThatCode(() -> policy.require("tenant", "workspace", "session", token)).doesNotThrowAnyException();
        assertThatCode(() -> policy.requirePlacement("tenant", "workspace", "session", "pod-a", "boot-a", 1, token))
                .doesNotThrowAnyException();
        assertThatThrownBy(() -> policy.require("other", "workspace", "session", token)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> policy.requirePlacement("tenant", "workspace", "session", "pod-b", "boot-a", 1, token))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> policy.requirePlacement("tenant", "workspace", "session", "pod-a", "boot-b", 1, token))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> policy.requirePlacement("tenant", "workspace", "session", "pod-a", "boot-a", 2, token))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> WriterCredentialPolicy.unbound().require("tenant", "workspace", "session", token))
                .isInstanceOf(ManagedAgentException.class);
    }

    // 【補足】bound ポリシーでは、自作トークンを 403 / writer_credential_invalid で拒否し、
    // 別のセッション・ワークスペース・テナント用に発行されたトークンや、トークン無し（null）も拒否することを検証する。
    @Test
    void boundRejectsForeignAndSelfMintedTokens() {
        WriterCredentialPolicy policy = policy(KEY);
        String token = policy.issue("tenant", "workspace", "session");
        assertThatCode(() -> policy.require("tenant", "workspace", "session",
                token)).doesNotThrowAnyException();
        assertThatThrownBy(() -> policy.require("tenant", "workspace",
                "session", "self-minted-token-self-minted-token-0"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(403);
                    assertThat(error.getCode())
                            .isEqualTo("writer_credential_invalid");
                });
        assertThatThrownBy(() -> policy.require("tenant", "workspace",
                "other", token)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> policy.require("tenant", "other-workspace",
                "session", token)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> policy.require("other", "workspace",
                "session", token)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> policy.require("tenant", "workspace",
                "session", null)).isInstanceOf(ManagedAgentException.class);
    }

    // 【補足】session-store.binding-key に指定の鍵を設定した bound ポリシーを作るヘルパー。
    private static WriterCredentialPolicy policy(String key) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionStore().setBindingKey(key);
        return new WriterCredentialPolicy(properties);
    }
}
