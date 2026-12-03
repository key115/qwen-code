package com.alibaba.qwen.code.managedagent.contracts.persistence;

import com.alibaba.qwen.code.runtimebroker.transport.ManagedCsiProtocol;
import org.apache.commons.codec.digest.DigestUtils;
import org.apache.commons.lang3.StringUtils;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HexFormat;

// 【補足】このファイルの役割: テナントのストレージ（storageId）と Kubernetes 上の永続ボリューム
// （PVC / PV、CSI ドライバー、volumeHandle 等）の対応を登録する不変データ（record）。
// server/.../maintenance/WorkspaceCsiRegistrationMain.java などの保守コマンドで作られ、
// ResidentWorkspaceSnapshot の registration としても使われる。
// record は Java 16 以降の「不変データクラス」。下のコンパクトコンストラクタ（引数リスト無しの
// public WorkspaceCsiRegistration { ... }）で全フィールドを検証し、不正なら生成自体を失敗させる。
// 【補足】このディレクトリ（managed-kubernetes-archive）はビルド対象外の保管用ソース（同ディレクトリの README.md 参照）。
public record WorkspaceCsiRegistration(String tenantId, String storageId,
        String clusterDomain, String namespace, String pvcName, String pvcUid,
        String pvName, String pvUid, String driver, String volumeHandle,
        String backendDomain, String diskSerial, String mountRoot, long revision) {
    public WorkspaceCsiRegistration {
        if (tenantId == null || !tenantId.matches("[A-Za-z0-9._:-]{1,128}")
                || storageId == null || !storageId.matches("[\\x21-\\x7e]{1,256}")
                || revision <= 0) {
            throw invalid();
        }
        // 【補足】Kubernetes の名前は DNS 形式（小文字英数字とハイフン）で検証する。namespace はドットも不可。
        // mountRoot は絶対パスで、末尾スラッシュ・バックスラッシュ・空要素・"."・".." を禁止（パストラバーサル防止）。
        text(clusterDomain, 256);
        dns(namespace, 63);
        if (namespace.contains(".")) {
            throw invalid();
        }
        dns(pvcName, 253);
        dns(pvName, 253);
        dns(driver, 253);
        text(pvcUid, 128);
        text(pvUid, 128);
        text(volumeHandle, 512);
        text(backendDomain, 256);
        text(diskSerial, 256);
        text(mountRoot, 2048);
        if (!mountRoot.startsWith("/") || mountRoot.equals("/") || mountRoot.endsWith("/")
                || mountRoot.contains("\\")) {
            throw invalid();
        }
        for (String component : mountRoot.substring(1).split("/", -1)) {
            if (component.isEmpty() || component.equals(".") || component.equals("..")) {
                throw invalid();
            }
        }
    }

    public String aliasKey() {
        return aliasKey(tenantId, storageId);
    }

    // 【補足】テナント ID とストレージ ID から決まる論理キー（別名キー）。同じ組なら常に同じ値になる。
    public static String aliasKey(String tenantId, String storageId) {
        return key("qwen-csi-alias/1", tenantId, storageId);
    }

    // 【補足】バックエンド・ドライバー・volumeHandle から決まる物理ボリュームのキー。
    // 同じ物理ボリュームが複数の登録に二重に使われていないかの判定に使う【推測】。
    public String physicalKey() {
        return ManagedCsiProtocol.physicalKey(backendDomain, driver, volumeHandle);
    }

    // 【補足】ボリューム識別子などの内部情報をログに出さないよう、toString は伏せ字にしている。
    @Override
    public String toString() {
        return "WorkspaceCsiRegistration[redacted]";
    }

    // 【補足】各フィールドを「4 バイトの長さ + UTF-8 バイト列」の順で SHA-256 に流し込み、16 進文字列にする。
    // 長さを前置することで ("ab","c") と ("a","bc") のような区切り位置の違いが同じハッシュになるのを防ぐ。
    private static String key(String... fields) {
        try {
            MessageDigest digest = DigestUtils.getSha256Digest();
            for (String field : fields) {
                byte[] bytes = field.getBytes(StandardCharsets.UTF_8);
                digest.update(ByteBuffer.allocate(Integer.BYTES).putInt(bytes.length).array());
                digest.update(bytes);
            }
            return HexFormat.of().formatHex(digest.digest());
        } catch (IllegalArgumentException impossible) {
            throw new IllegalStateException("SHA-256 unavailable", impossible);
        }
    }

    private static void dns(String value, int maximum) {
        text(value, maximum);
        for (String label : value.split("\\.", -1)) {
            if (!label.matches("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")) {
                throw invalid();
            }
        }
    }

    // 【補足】空白のみ・長すぎる値、制御文字（C0/C1）、単独のサロゲート文字を含む値を拒否する。
    private static void text(String value, int maximum) {
        if (StringUtils.isBlank(value) || value.length() > maximum) {
            throw invalid();
        }
        value.codePoints().forEach(point -> {
            if (point <= 0x1f || (point >= 0x7f && point <= 0x9f)
                    || (point >= 0xd800 && point <= 0xdfff)) {
                throw invalid();
            }
        });
    }

    private static IllegalArgumentException invalid() {
        return new IllegalArgumentException("Invalid CSI workspace registration");
    }
}
