package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.WorkspaceSummary;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;

// 【補足】このファイルの役割: 利用者（tenant + actor）が閲覧できる Workspace（作業対象のディレクトリ/ストレージの登録単位）
// の一覧取得と 1 件取得を提供するサービス。
// - 呼び出し元: server の api/WorkspaceDiscoveryController.java
//   （公開 API の GET /v1/agents/workspaces と、Web Shell 用の POST /api/agent/web-shell/v1/workspaces/query・get）。
// - 実データは ManagedWorkspaceRegistry（DB）から取得し、ここでは権限で絞った結果のページング（cursor 方式）を担う。
// - cursor は「次ページの開始位置」を Base64URL でエンコードした JSON で、他人や別の limit では使えないよう検証する。
@Service
public class WorkspaceDiscoveryService {
    private final ManagedWorkspaceRegistry registry;
    private final ObjectMapper mapper;

    public WorkspaceDiscoveryService(ManagedWorkspaceRegistry registry,
            @Qualifier("managedAgentObjectMapper") ObjectMapper mapper) {
        this.registry = registry;
        this.mapper = mapper;
    }

    // 【補足】閲覧可能な Workspace を最大 limit 件（既定 50、1〜100）返す。手順:
    // 1. limit の範囲を検証（範囲外は 400 invalid_workspace_cursor）。
    // 2. cursor があればデコードし、(a) 長さ 2048 以下、(b) 同じ利用者のもの（scope 一致）、(c) 同じ limit、
    //    (d) afterId が空でない、を検証する。どれかに違反・JSON 不正なら一律 400。
    //    （利用者 A の cursor を利用者 B が使い回したり、途中で limit を変えたりするとページがずれるため拒否する）
    // 3. limit + 1 件を取得し、limit を超えた分があれば「次ページあり」と判定（件数の COUNT を別に取らない定番の手法）。
    // 4. 次ページがあれば、今ページの最後の workspaceId を afterId にした新しい cursor を作る。
    // 戻り値には既定の Workspace（readableDefault）も含める（画面で初期選択するため【推測】）。
    public WorkspacePage list(String tenantId, String actorId,
            String cursor, Integer requestedLimit) {
        int limit = requestedLimit == null ? 50 : requestedLimit;
        if (limit < 1 || limit > 100) {
            throw invalidCursor();
        }
        String after = null;
        if (cursor != null) {
            try {
                if (cursor.length() > 2048) {
                    throw new IllegalArgumentException();
                }
                Cursor decoded = mapper.readValue(Base64.getUrlDecoder()
                        .decode(cursor), Cursor.class);
                if (!scope(tenantId, actorId).equals(decoded.scope())
                        || limit != decoded.limit()
                        || decoded.afterId() == null
                        || decoded.afterId().isEmpty()) {
                    throw new IllegalArgumentException();
                }
                after = decoded.afterId();
            } catch (Exception error) {
                throw invalidCursor();
            }
        }
        List<WorkspaceSummary> fetched = registry.listReadable(tenantId,
                actorId, after, limit + 1);
        boolean hasMore = fetched.size() > limit;
        List<WorkspaceSummary> data = hasMore ? fetched.subList(0, limit)
                : fetched;
        String next = null;
        if (hasMore) {
            try {
                Cursor nextValue = new Cursor(scope(tenantId, actorId), limit,
                        data.getLast().workspaceId());
                next = Base64.getUrlEncoder().withoutPadding()
                        .encodeToString(mapper.writeValueAsString(nextValue)
                                .getBytes(StandardCharsets.UTF_8));
            } catch (Exception error) {
                throw new IllegalStateException(error);
            }
        }
        return new WorkspacePage(data,
                registry.readableDefault(tenantId, actorId), hasMore, next);
    }

    // 【補足】閲覧可能な Workspace を 1 件返す。存在しない場合と閲覧権限が無い場合を区別せず 404 にする
    // （権限の無い利用者に Workspace の存在自体を知らせないため）。
    public WorkspaceSummary get(String tenantId, String actorId,
            String workspaceId) {
        WorkspaceSummary found = registry.findReadable(tenantId, actorId,
                workspaceId);
        if (found == null) {
            throw new ManagedAgentException(404,
                    "workspace_not_found", "Workspace not found.");
        }
        return found;
    }

    private static ManagedAgentException invalidCursor() {
        return new ManagedAgentException(400,
                "invalid_workspace_cursor", "Workspace cursor or limit is invalid.");
    }

    // 【補足】cursor をどの利用者のものか識別するためのハッシュ値（SHA-256 の 16 進文字列）を作る。
    // バイト列は「tenant の長さ(4 バイト) + tenant + actor」。長さを先頭に入れることで、
    // ("ab","c") と ("a","bc") のように連結すると同じになる組を区別できる。
    // 生の ID を cursor に入れないので、cursor から tenant/actor を読み取られることもない。
    private static String scope(String tenantId, String actorId) {
        byte[] tenant = tenantId.getBytes(StandardCharsets.UTF_8);
        byte[] actor = actorId.getBytes(StandardCharsets.UTF_8);
        byte[] value = ByteBuffer.allocate(Integer.BYTES + tenant.length
                + actor.length).putInt(tenant.length).put(tenant)
                .put(actor).array();
        try {
            return DigestUtils.sha256Hex(value);
        } catch (IllegalArgumentException error) {
            throw new IllegalStateException(error);
        }
    }

    // 【補足】一覧 API の応答。data は今ページの要素、defaultWorkspace は既定の Workspace（無ければ null）、
    // hasMore / nextCursor は次ページの有無と、次ページ取得時に渡す cursor。
    public record WorkspacePage(List<WorkspaceSummary> data,
            WorkspaceSummary defaultWorkspace, boolean hasMore,
            String nextCursor) {
    }

    // 【補足】cursor の中身（JSON にして Base64URL でエンコードする）。afterId はこの ID より後ろから取得する、という意味。
    private record Cursor(String scope, int limit,
            String afterId) {
    }
}
