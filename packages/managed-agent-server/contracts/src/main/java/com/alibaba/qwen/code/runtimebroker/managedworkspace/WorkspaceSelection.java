package com.alibaba.qwen.code.runtimebroker.managedworkspace;

import java.util.List;
import java.util.Objects;
import java.util.Optional;

/**
 * A caller's Workspace choice at Session creation: omitted, or an explicit
 * Workspace ID with a relative directory. The directory is normalized when
 * the selection is built, so an invalid one fails with {@code invalid_cwd}
 * before any lookup. The API layer rejects {@code null} and an empty object
 * before building a selection; only an omitted one may use a default.
 *
 * 日本語
 * Session 作成時に呼び出し元が行う Workspace の選択。「省略」か「明示的な Workspace ID＋相対ディレクトリ」のどちらか。
 * ディレクトリは選択オブジェクトを作る時点で正規化されるので、不正なら検索前に {@code invalid_cwd} で失敗する。
 * API 層は {@code null} や空オブジェクトを選択オブジェクト生成前に拒否する。既定 Workspace を使えるのは「省略」時だけ。
 *
 * 【補足】このファイルの役割: Session 作成リクエストの workspace 指定を表す値オブジェクト。
 * workspaceId が null なら「省略」を意味する（OMITTED シングルトンを共有）。
 * digestFields() はリクエストの冪等性（同じリクエストの再送を同一と判定する）用ダイジェストに使われる。
 */
public final class WorkspaceSelection {
    private static final WorkspaceSelection OMITTED =
            new WorkspaceSelection(null, WorkspaceRelativePath.ROOT);

    private final String workspaceId;
    private final String cwdRelative;

    private WorkspaceSelection(String workspaceId, String cwdRelative) {
        this.workspaceId = workspaceId;
        this.cwdRelative = cwdRelative;
    }

    public static WorkspaceSelection omitted() {
        return OMITTED;
    }

    /** An explicit Workspace with the root directory. （明示的な Workspace とルートディレクトリ。） */
    public static WorkspaceSelection explicit(String workspaceId) {
        return explicit(workspaceId, WorkspaceRelativePath.ROOT);
    }

    /**
     * An explicit Workspace and relative directory. The ID is caller input:
     * an ID that cannot exist later resolves as {@code workspace_not_found}.
     *
     * 日本語
     * 明示的な Workspace と相対ディレクトリ。ID は呼び出し元の入力そのもので、ここでは形式検証しない。
     * 存在し得ない ID は後の解決時に {@code workspace_not_found} になる。
     * 【補足】ID の形式エラーを別エラーにしないことで、「その ID が存在するか」を推測されにくくしている【推測】。
     *
     * @throws WorkspaceException {@code invalid_cwd} for an invalid directory （ディレクトリが不正な場合）
     */
    public static WorkspaceSelection explicit(String workspaceId,
            String cwdRelative) {
        if (workspaceId == null) {
            throw new IllegalArgumentException("workspaceId is required");
        }
        return new WorkspaceSelection(workspaceId,
                WorkspaceRelativePath.normalize(cwdRelative));
    }

    public boolean isOmitted() {
        return workspaceId == null;
    }

    public Optional<String> getWorkspaceId() {
        return Optional.ofNullable(workspaceId);
    }

    /** The normalized directory; {@code .} for an omitted selection. （正規化済みディレクトリ。省略時は {@code .}。） */
    public String getCwdRelative() {
        return cwdRelative;
    }

    /**
     * The values a request digest covers: a fixed omission marker, or the
     * Workspace ID with the normalized directory. Spellings of the same
     * directory therefore digest alike, and omission never digests like an
     * explicit choice of the default. The Workspace ID is unvalidated caller
     * input: request validation must reject one that is not well-formed
     * Unicode before any digest, because UTF-8 cannot encode it.
     *
     * 日本語
     * リクエストダイジェストの対象となる値。固定の省略マーカー、または Workspace ID と正規化済みディレクトリ。
     * そのため同じディレクトリの別表記（"a/./b" と "a/b" など）は同じダイジェストになり、
     * 「省略」と「既定 Workspace を明示指定」は決して同じダイジェストにならない。
     * Workspace ID は未検証の入力なので、正しい Unicode でない ID（孤立サロゲートなど、UTF-8 に変換できない）は
     * ダイジェスト計算より前のリクエスト検証で拒否しなければならない。
     */
    public List<String> digestFields() {
        return isOmitted()
                ? List.of("omitted")
                : List.of("explicit", workspaceId, cwdRelative);
    }

    @Override
    public boolean equals(Object candidate) {
        if (this == candidate) {
            return true;
        }
        if (!(candidate instanceof WorkspaceSelection)) {
            return false;
        }
        WorkspaceSelection other = (WorkspaceSelection) candidate;
        return Objects.equals(workspaceId, other.workspaceId)
                && cwdRelative.equals(other.cwdRelative);
    }

    @Override
    public int hashCode() {
        return Objects.hash(workspaceId, cwdRelative);
    }
}
