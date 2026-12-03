package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelOption;
import com.alibaba.qwen.code.managedagent.model.SessionModelConfig;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.alibaba.qwen.code.runtimebroker.security.ProtectedSecret;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

import java.io.IOException;
import java.util.HashSet;
import java.util.List;

// 【補足】このファイルの役割: Session ごとの「モデル接続設定（SessionModelConfig: ベース URL・API キー等）」を
// 暗号化して ma_session 行に保存・読み出しするリポジトリ（Spring の @Repository Bean）。
// - 平文は保存せず、SecretProtector で暗号化した ciphertext と鍵 ID、設定のダイジェストだけを持つ。
// - 主な利用元: AgentSessionAdmissions（Session 作成時の受け入れ判定・保存）、
//   ChildSessionAdmissions（子 Session への継承 inherit）、ManagedSessionStoreController（ランタイムへの読み出し）、
//   ManagedStoreAssembly（catalog() で設定ファイルのモデル一覧を検証）。
// - 失敗時は原因を伏せて HTTP 409 model_config_unavailable に統一する（秘密情報の有無を漏らさないため）。
@Repository
public class ManagedSessionModelConfigs {
    private final JdbcTemplate jdbc;
    private final ObjectMapper json;
    private final ObjectProvider<SecretProtector> secrets;
    private final ManagedAgentSettings settings;

    public ManagedSessionModelConfigs(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json,
            ObjectProvider<SecretProtector> secrets, ManagedAgentSettings settings) {
        this.jdbc = jdbc;
        this.json = json;
        this.secrets = secrets;
        this.settings = settings;
    }

    // 【補足】設定（ManagedAgentSettings.modelCatalog）から Web Shell に見せるモデル選択肢を作る。
    // ID・ラベルの空・長さ超過・制御文字・ID 重複のどれかがあれば起動時に IllegalArgumentException で失敗させる。
    // ラベル未指定ならモデル ID をラベルとして使う。
    static List<WebShellModelOption> catalog(ManagedAgentSettings settings) {
        var modelIds = new HashSet<String>();
        return settings.getModelCatalog().stream().map(option -> {
            String id = option.getModelId();
            String label = option.getLabel() == null ? id : option.getLabel();
            // model_id is a VARCHAR(128) column counted in characters; the
            // catalog bound matches it (Java length counts UTF-16 units, the
            // stricter of the two engines' length semantics).
            // model_id は文字数で数える VARCHAR(128) 列で、カタログの上限もこれに合わせる。Java の length
            // は UTF-16 コード単位を数え、二つのデータベースの長さ判定のうち厳しい方に相当する。
            if (StringUtils.isBlank(id) || id.length() > 128
                    || id.chars().anyMatch(Character::isISOControl) || !modelIds.add(id)
                    || StringUtils.isBlank(label) || label.length() > 512
                    || label.chars().anyMatch(Character::isISOControl)) {
                throw new IllegalArgumentException("Invalid or duplicate Managed model catalog entry");
            }
            return new WebShellModelOption(id, label);
        }).toList();
    }

    // 【補足】Session 作成前の受け入れ判定。Session ストアが無効、または暗号化器（SecretProtector Bean）が
    // 無い環境では秘密を安全に保存できないので 409 で拒否する。さらにベース URL が許可リスト
    // （modelConfigBaseUrls）に無ければ 400 で拒否し、任意のエンドポイントへ API キーを送らせない（SSRF・漏洩対策）。
    public void requireAdmission(SessionModelConfig config) {
        if (!settings.getSessionStore().isEnabled() || secrets.getIfAvailable() == null) {
            throw unavailable();
        }
        if (!settings.getModelConfigBaseUrls().contains(config.baseUrl())) {
            throw new ManagedAgentException(400, "model_endpoint_not_allowed", "The model endpoint is not permitted.");
        }
    }

    // 【補足】設定を JSON 化して暗号化し、ma_session に書き込む。
    // WHERE model_config_digest IS NULL により「一度だけ書ける」（後から差し替え不可）。更新件数が 1 でなければ
    // （Session が無い・既に設定済み）409 にする。暗号化コンテキストに tenant/session を含めるので、
    // 暗号文を別 Session の行にコピーしても復号できない。
    public void save(String tenant, String session, SessionModelConfig config) {
        try {
            SecretProtector protector = secrets.getIfAvailable();
            if (protector == null) {
                throw unavailable();
            }
            ProtectedSecret encrypted = protector.protect(context(tenant, session), json.writeValueAsBytes(config.wireValue()));
            if (jdbc.update("UPDATE ma_session SET model_config_digest=?, model_config_key_id=?, model_config_ciphertext=?"
                    + " WHERE tenant_id=? AND session_id=? AND model_config_digest IS NULL",
                    config.digest(), encrypted.getKeyId(), encrypted.getCiphertext(), tenant, session) != 1) {
                throw unavailable();
            }
        } catch (JsonProcessingException error) {
            throw unavailable();
        }
    }

    public String digest(String tenant, String session) {
        var values = jdbc.query("SELECT model_config_digest FROM ma_session WHERE tenant_id=? AND session_id=?",
                (row, index) -> row.getString(1), tenant, session);
        return values.isEmpty() ? null : values.getFirst();
    }

    // 【補足】保存済み設定を復号して返す。呼び出し側が期待するダイジェスト expectedDigest と
    //   1. 行に保存されたダイジェスト
    //   2. 復号・パースした設定から再計算したダイジェスト
    // の両方が一致した場合だけ返す。どれかが崩れていれば（改ざん・鍵不一致・パース失敗）409 にする。
    // ラムダ内の RowMapper（行 → オブジェクト変換）で検査しているため、例外はクエリ呼び出しから伝播する。
    public SessionModelConfig read(String tenant, String session, String expectedDigest) {
        var values = jdbc.query("SELECT model_config_digest, model_config_key_id, model_config_ciphertext"
                + " FROM ma_session WHERE tenant_id=? AND session_id=?", (row, index) -> {
                    if (expectedDigest == null || !expectedDigest.equals(row.getString(1))) {
                        throw unavailable();
                    }
                    SecretProtector protector = secrets.getIfAvailable();
                    if (protector == null) {
                        throw unavailable();
                    }
                    try {
                        byte[] bytes = protector.unprotect(context(tenant, session),
                                new ProtectedSecret(row.getString(2), row.getString(3)));
                        SessionModelConfig config = SessionModelConfig.parse(json.readTree(bytes));
                        if (config == null || !expectedDigest.equals(config.digest())) {
                            throw unavailable();
                        }
                        return config;
                    } catch (IOException | RuntimeException error) {
                        throw unavailable();
                    }
                }, tenant, session);
        if (values.size() != 1) {
            throw unavailable();
        }
        return values.getFirst();
    }

    // 【補足】子 Session 作成時（ChildSessionAdmissions）に、親の設定があれば復号して子にそのまま保存し直す。
    // 子は自分の tenant/session コンテキストで再暗号化されるため、親の暗号文をコピーするのではない。
    public void inherit(String tenant, String parent, String child) {
        String digest = digest(tenant, parent);
        if (digest != null) {
            save(tenant, child, read(tenant, parent, digest));
        }
    }

    // 【補足】暗号化の関連付けデータ（コンテキスト）。用途名とバージョン、tenant/session のキーを含め、
    // 用途や Session が違えば復号に失敗するようにする。
    private static String context(String tenant, String session) {
        return "managed-session-model-config/1:" + ManagedSchemaKeys.key(tenant, session);
    }

    private static ManagedAgentException unavailable() {
        return new ManagedAgentException(409, "model_config_unavailable", "The Session model configuration is unavailable.");
    }
}
