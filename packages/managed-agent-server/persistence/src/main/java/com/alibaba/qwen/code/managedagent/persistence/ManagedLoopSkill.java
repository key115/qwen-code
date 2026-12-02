package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.catalog.AgentDefinitionExtensions;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.StandaloneSkill;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * The Managed /loop skill variant injected at creation admission. The
 * description and body are read from committed JSON sidecars generated from the
 * bundled local SKILL.md (packages/core/src/skills/bundled/loop/
 * managed-loop-skill.ts); a TypeScript parity test pins each sidecar to the
 * bundled source. This class is a pure selector: it maps the Session's tool
 * profile to the sidecar whose body names only the creators that profile
 * declares, and does no string composition.
 *
 * <p>Provenance: the server only ever replaces the Web Shell's bundled {@code
 * loop} import (body equal to the committed bundled-body reference). A
 * user-authored or definition-authored {@code loop} is preserved and suppresses
 * the server variant. For a child, provenance comes from the parent's pinned
 * definition, not from body text, so it stays correct across sidecar
 * regeneration.
 *
 * <p>See docs/design/2026-11-14-managed-loop-skill-asset.md. The deployment
 * gates are operation gates that leave the tool declaration in place, so the
 * variant is selected by profile alone, not by gate state.
 *
 * 作成を受け付ける際に組み込む Managed 向けの /loop スキル。説明と本文は、同梱のローカル
 * SKILL.md から生成してリポジトリに収録した JSON の付随ファイルから読む
 * （packages/core/src/skills/bundled/loop/ の managed-loop-skill.ts）。TypeScript の整合性テスト
 * が各ファイルと同梱元との一致を確認する。このクラスは選択だけを行う。Session
 * のツールプロファイルが宣言する作成ツールだけを本文に含むファイルを選び、文字列は組み立てない。
 * サーバーが置き換えてよいのは、登録済みの同梱本文と完全一致する Web Shell の loop インポート
 * だけである。ユーザーまたは定義の作成者が書いた loop は保持し、サーバー版を追加しない。
 * 子では本文の比較でなく、親に固定された定義を由来の判定に使うため、付随ファイルを再生成しても
 * 正しく識別できる。設計は docs/design/2026-11-14-managed-loop-skill-asset.md を参照。
 * デプロイ時のゲートは操作を制限してもツール宣言を残すため、選択はゲートの状態に依存せず
 * プロファイルだけで決まる。
 */
final class ManagedLoopSkill {
    static final String NAME = "loop";
    private static final ObjectMapper JSON = new ObjectMapper();
    private static volatile Map<String, Map<String, Object>> sidecarCache;

    private ManagedLoopSkill() {
    }

    /** The parsed sidecars are immutable classpath constants pinned by the
     *
     * 解析済みの付随ファイルは、整合性テストで内容を確認する不変のクラスパス定数である。
     * 受け入れのたびに読み直さず、一度だけ読む。
     * parity test; read them once, not per admission. */
    private static Map<String, Map<String, Object>> sidecars() {
        Map<String, Map<String, Object>> cache = sidecarCache;
        if (cache == null) {
            synchronized (ManagedLoopSkill.class) {
                cache = sidecarCache;
                if (cache == null) {
                    cache = Map.of(
                            "union", readSidecar("managed-loop-skill-union.json"),
                            "cron", readSidecar("managed-loop-skill-cron.json"),
                            "wakeup", readSidecar("managed-loop-skill-wakeup.json"),
                            "bundled", readSidecar("managed-loop-skill-bundled-body.json"));
                    sidecarCache = cache;
                }
            }
        }
        return cache;
    }

    /**
     * The loop skill for a profile, or null when the profile declares no loop
     * creator (cron_create or loop_wakeup) and so must not receive the skill.
     *
     * 指定のプロファイルに対応する loop スキル。ループを作成できる cron_create も loop_wakeup
     * も宣言しないプロファイルにはスキルを渡せないため、null を返す。
     */
    static Map<String, Object> forProfile(String profile) {
        String key;
        if (WorkspaceToolProfiles.SHELL_V4.equals(profile)) {
            key = "union";
        } else if (WorkspaceToolProfiles.FILES_V4.equals(profile)
                || WorkspaceToolProfiles.INTERNAL_TEAM_LEAD_V2.equals(profile)) {
            key = "cron";
        } else if (WorkspaceToolProfiles.SHELL_V3.equals(profile)) {
            key = "wakeup";
        } else {
            return null;
        }
        Map<String, Object> sidecar = sidecars().get(key);
        Map<String, Object> skill = new LinkedHashMap<>();
        skill.put("name", NAME);
        skill.put("description", sidecar.get("description"));
        skill.put("body", sidecar.get("body"));
        return skill;
    }

    /** Whether a caller entry is the Web Shell's verbatim bundled import (the
     *
     * 呼び出し元の項目が、ユーザー作成のスキルではなく Web Shell の同梱インポートそのものかを判定
     * する。サーバーが置き換えてよい loop はこの同梱版だけである。
     * only loop the server may replace), as opposed to a user-authored skill. */
    private static boolean isBundledLoop(Map<String, Object> skill) {
        return NAME.equals(skill.get("name"))
                && sidecars().get("bundled").get("body").equals(skill.get("body"));
    }

    /** Whether a loop body is one the server publishes (a profile variant or the
     * verbatim bundled import), as opposed to user- or definition-authored text.
     * Only a positively identified server loop may be dropped from a child; a
     *
     * loop の本文がサーバーの公開したもの（プロファイル別の版か、そのままの同梱インポート）か、
     * ユーザーまたは定義の作成者が書いたものかを判定する。子から除去できるのはサーバー版と確認でき
     * た loop だけで、どの付随ファイルにも一致しない本文をサーバー版とはみなさない。
     * body that matches no sidecar is never assumed to be the server's. */
    private static boolean isServerLoopBody(Object body) {
        return body instanceof String text
                && sidecars().values().stream()
                        .anyMatch(sidecar -> text.equals(sidecar.get("body")));
    }

    /**
     * Append the caller skills and the profile's loop variant to the admission
     * catalog, returning the validated catalog when the variant was injected, or
     * null when it was not (so the caller validates {@code merged} itself). The
     * returned catalog is the single validated/serialized pass — the admission
     * reuses it instead of re-validating. {@code merged} starts as the pinned
     * definition's skills and {@code callerSkills} are appended after them;
     * {@code definitionCount} says how many leading entries the definition owns.
     * A lane whose creation pin already carries the caller catalog passes that
     * catalog as the caller slice (count 0), so its bundled import is still the
     * server's to replace or drop. The variant
     * replaces only the Web Shell's bundled {@code loop} import, carrying over
     * that entry's model_invocable / user_invocable flags; a user-authored or
     * definition-authored {@code loop} is preserved and suppresses the variant
     * (names must stay unique). On a profile with no loop creator the bundled
     * caller import is dropped so a creator-less Session never publishes a body
     * naming tools it lacks. The injection is gated on the negotiated Session
     * Skills capability and on the catalog capacity: if the variant cannot fit
     * within the published 256-entry / 2 MiB limits it is skipped and the bundled
     * caller import stays dropped, so the creation succeeds within capacity
     * rather than being refused (a catalog already over capacity without the
     * variant is still refused by the admission validation). Kept here so the
     * admission class does not grow.
     *
     * 呼び出し元のスキルとプロファイル用の loop を受け入れ時のカタログに追加する。プロファイル用の版
     * を組み込んだ場合は検証済みカタログを返し、それ以外は null を返して呼び出し元が merged
     * を検証する。検証とシリアライズは一度だけ行い、受け入れ側は結果を再利用する。merged の先頭には
     * 固定済み定義のスキルが入り、その後に callerSkills を追加する。definitionCount は先頭から何件が
     * 定義由来かを表す。作成時に固定した情報がすでに呼び出し元のカタログを含む経路では、そのカタログ
     * を呼び出し元の範囲として渡す（定義由来は 0 件）。その同梱インポートもサーバーが置換・除去
     * できる。置き換えるのは Web Shell の同梱 loop インポートだけで、その項目の model_invocable と
     * user_invocable フラグを引き継ぐ。ユーザー・定義由来の loop は保持し、名前の一意性を守るため別
     * の版は追加しない。ループ作成ツールを持たないプロファイルでは、使えないツール名を含む本文を公開
     * しないよう呼び出し元の同梱インポートを除去する。組み込みの条件は、合意済みの Session Skills
     * 機能とカタログの空き容量である。公開上限の 256 件または 2 MiB に収まらなければ追加せず、
     * 同梱インポートも除去したままとし、容量内で作成を成功させる。別の版を加える前から容量を超えて
     * いるカタログは受け入れ時の検証で拒否する。受け入れクラスが肥大化しないよう、ここに置く。
     */
    static List<Map<String, Object>> mergeInto(List<Map<String, Object>> merged,
            List<Map<String, Object>> callerSkills, int definitionCount, String profile,
            boolean sessionSkillsSupported, List<StandaloneSkill> packageSkills) {
        merged.addAll(callerSkills);
        if (!sessionSkillsSupported) {
            return null;
        }
        boolean definitionHasLoop = merged.subList(0, definitionCount).stream()
                .anyMatch(skill -> NAME.equals(skill.get("name")));
        List<Map<String, Object>> callerSlice = merged.subList(definitionCount, merged.size());
        // A user-authored caller loop is not the server's to replace: keep it and
        // inject no rival variant. Classify the whole caller loop set so a bundled
        // sibling cannot drag a user-authored loop into the delete below; caller
        // validation reports the duplicate rather than silently dropping user content.
        // 呼び出し元のユーザーが作成した loop はサーバーの置換対象ではないので保持し、競合する別の版も
        // 追加しない。呼び出し元の loop 全体の由来を判定し、同梱版が並んでいても後続の削除でユーザーの
        // loop まで消さない。重複は呼び出し側の検証で報告し、ユーザーの内容を黙って除去しない。
        if (callerSlice.stream()
                .anyMatch(skill -> NAME.equals(skill.get("name")) && !isBundledLoop(skill))) {
            return null;
        }
        Map<String, Object> callerLoop = callerSlice.stream()
                .filter(ManagedLoopSkill::isBundledLoop).findFirst().orElse(null);
        // Only the bundled caller import is the server's to replace.
        // サーバーが置き換えてよいのは、呼び出し元が渡した同梱インポートだけである。
        callerSlice.removeIf(ManagedLoopSkill::isBundledLoop);
        if (definitionHasLoop) {
            return null;
        }
        Map<String, Object> loop = forProfile(profile);
        if (loop == null) {
            return null;
        }
        if (callerLoop != null) {
            for (String field : List.of("model_invocable", "user_invocable")) {
                if (callerLoop.containsKey(field)) {
                    loop.put(field, callerLoop.get(field));
                }
            }
        }
        List<Map<String, Object>> candidate = new ArrayList<>(merged);
        candidate.add(loop);
        List<Map<String, Object>> validated;
        try {
            validated = AgentDefinitionExtensions.sessionSkills(candidate, packageSkills);
        } catch (ManagedAgentException overCapacity) {
            // Skip the injection and leave the bundled import dropped: restoring
            // it would push the catalog back over capacity and the admission
            // validation would refuse the creation. The bundled import is the
            // server's to manage (a creator-less profile drops it too), so the
            // creation succeeds within capacity instead of losing every skill.
            // 組み込みを行わず、同梱インポートも除去したままにする。戻すと再びカタログの容量を超え、
            // 受け入れ時の検証が作成を拒否してしまう。同梱インポートはサーバーの管理対象であり、作成ツール
            // のないプロファイルでも除去される。この扱いにより、すべてのスキルを失わずに容量内で作成
            // できる。
            return null;
        }
        merged.add(loop);
        return validated;
    }

    /**
     * The catalog to save for a child, or null when there is nothing to save. A
     * null inherited catalog saves nothing; a null child profile inherits the
     * parent catalog unchanged. The only non-null child profile is READ (a
     * snapshot child): the server-injected loop variant is dropped because it
     * names creators READ does not declare, while a definition-authored loop
     * (the parent's pinned definition owns a {@code loop}) inherits unchanged.
     * Provenance comes from the {@code serverLoopInjected} marker recorded in
     * the parent's snapshot when the variant was injected, not from body text,
     * so a variant written by an earlier build is still dropped after the
     * sidecars are regenerated. A current sidecar body is also recognized as a
     * fallback. A user-authored caller loop (no server injection, body matching
     * no sidecar) is the user's content and is never silently deleted. An empty
     * resolved catalog saves nothing rather than an empty row, which every later
     * snapshot read would reject.
     *
     * 子のために保存するカタログ。保存対象がなければ null を返す。継承元のカタログが null なら保存せ
     * ず、子のプロファイルが null なら親のカタログをそのまま継承する。null 以外の子プロファイルは、
     * スナップショットから作成した子の READ だけである。サーバーが組み込んだ loop は READ
     * が宣言しない作成ツールを含むため除去し、親の固定済み定義に属する loop はそのまま引き継ぐ。
     * 由来は本文だけに頼らず、組み込み時に親のスナップショットに記録した serverLoopInjected
     * で判定する。以前のビルドが書いた版も付随ファイルの再生成後に除去できる。現在の付随ファイルと
     * 本文が一致するものも予備の判定に使う。サーバーによる組み込み記録がなく、どの付随ファイルとも
     * 一致しないユーザー作成の loop は、黙って削除しない。解決結果が空なら何も保存しない。
     * 空の行を保存すると、以降どのスナップショット読み取りでも拒否されるためである。
     */
    static List<Map<String, Object>> childCatalog(
            List<Map<String, Object>> inherited, String childProfile,
            boolean definitionHasLoop, boolean serverLoopInjected) {
        if (inherited == null) {
            return null;
        }
        if (childProfile == null) {
            return inherited;
        }
        List<Map<String, Object>> result = new ArrayList<>(inherited);
        if (!definitionHasLoop) {
            result.removeIf(skill -> NAME.equals(skill.get("name"))
                    && (serverLoopInjected || isServerLoopBody(skill.get("body"))));
        }
        return result.isEmpty() ? null : result;
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> readSidecar(String asset) {
        try (InputStream stream =
                ManagedLoopSkill.class.getResourceAsStream("/contracts/" + asset)) {
            if (stream == null) {
                throw new IllegalStateException("Missing managed loop skill asset: " + asset);
            }
            return JSON.readValue(new String(stream.readAllBytes(), StandardCharsets.UTF_8), Map.class);
        } catch (IOException error) {
            throw new IllegalStateException("Cannot read managed loop skill asset: " + asset, error);
        }
    }
}
