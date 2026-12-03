package com.alibaba.qwen.code.managedagent.artifact;

import com.alibaba.qwen.code.managedagent.adapters.artifact.AliyunToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationStorageException;
import com.aliyun.oss.OSS;
import com.aliyun.oss.OSSException;
import com.aliyun.oss.model.AccessControlList;
import com.aliyun.oss.model.BucketVersioningConfiguration;
import com.aliyun.oss.model.CannedAccessControlList;
import com.aliyun.oss.model.GetObjectRequest;
import com.aliyun.oss.model.OSSObject;
import com.aliyun.oss.model.ObjectMetadata;
import com.aliyun.oss.model.PutObjectRequest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: adapters/artifact/AliyunToolPublicationObjectStore（Alibaba Cloud OSS を使うツール公開データの保存先）のテスト。
// このアダプターは、ツール公開（tool publication）の成果物を OSS バケットに書き込み（putIfAbsent）・範囲読み取り（openRange）・
// 削除（deleteIfPresent）する。前提として、バケットは非公開（Private ACL）でバージョニング無効でなければならない
// （バージョニングが有効だと削除しても旧版が残り、上書き防止や確実な削除の前提が崩れるため）。
// OSS クライアントは Mockito の mock にし、実際のクラウドには接続しない。
class AliyunToolPublicationObjectStoreTest {
    private final OSS client = mock(OSS.class);

    // 【補足】非公開 ACL のバケットを返すようスタブしてからストアを生成する（コンストラクターが ACL とバージョニングを確認するため）。
    private AliyunToolPublicationObjectStore store() {
        var acl = new AccessControlList();
        acl.setCannedACL(CannedAccessControlList.Private);
        when(client.getBucketAcl("private-bucket")).thenReturn(acl);
        return new AliyunToolPublicationObjectStore(client, "private-bucket");
    }

    // 【補足】生成後にバケットのバージョニングが Enabled / Suspended に変わっていたら、削除を拒否（IllegalStateException）し、
    // deleteObject を呼ばないことを検証する。Suspended でも過去の版が残りうるため拒否対象。
    @ParameterizedTest
    @ValueSource(strings = {"Enabled", "Suspended"})
    void deletionRejectsVersioningEnabledAfterConstruction(String state) {
        var objects = store();
        when(client.getBucketVersioning("private-bucket"))
                .thenReturn(new BucketVersioningConfiguration(state));
        assertThatThrownBy(() -> objects.deleteIfPresent("exact/key"))
                .isInstanceOf(IllegalStateException.class);
        verify(client, never()).deleteObject("private-bucket", "exact/key");
    }

    // 【補足】同様に、バージョニングが有効化されていたら書き込みも拒否し、putObject のどのオーバーロードも呼ばないことを検証する。
    @ParameterizedTest
    @ValueSource(strings = {"Enabled", "Suspended"})
    void putRejectsVersioningEnabledAfterConstruction(String state) {
        var objects = store();
        when(client.getBucketVersioning("private-bucket"))
                .thenReturn(new BucketVersioningConfiguration(state));
        assertThatThrownBy(() -> objects.putIfAbsent("exact/key", new byte[] {1}))
                .isInstanceOf(IllegalStateException.class);
        // Cover the sibling stream and File overloads too: a refactor could write
        // through putObject(bucket, key, stream|file[, metadata]) instead of
        // PutObjectRequest, and never() on one overload alone would let that write
        // slip through. The URL overloads take a presigned URL this class never holds.
        // ストリーム版と File 版のオーバーロードも検証する。リファクタリングで PutObjectRequest
        // の代わりに、バケット、キー、ストリームまたはファイル、必要に応じてメタデータを渡す putObject
        // を使う可能性がある。1 つのオーバーロードに対する never() だけではその書き込みを見逃す。
        // URL 版で必要な署名付き URL はこのクラスにはない。
        verify(client, never()).putObject(any(PutObjectRequest.class));
        verify(client, never()).putObject(anyString(), anyString(), any(InputStream.class));
        verify(client, never()).putObject(anyString(), anyString(), any(InputStream.class), any(ObjectMetadata.class));
        verify(client, never()).putObject(anyString(), anyString(), any(File.class));
        verify(client, never()).putObject(anyString(), anyString(), any(File.class), any(ObjectMetadata.class));
    }

    // 【補足】openRange(key, offset=2, length=3) が OSS の範囲指定 [2, 4]（終端を含む）に正しく変換されること、
    // 読み取り時にはバージョニングの再確認を行わないことを検証する。clearInvocations で生成時の呼び出し記録を消してから検査する。
    @Test
    void openRangeRequestsTheExactRangeWithoutAVersioningProbe() throws IOException {
        var objects = store();
        // The constructor itself probes versioning once; only the range read is under test.
        // コンストラクターがバージョニングを 1 回確認する。テストの対象はその後の範囲読み取りだけで
        // ある。
        clearInvocations(client);
        var object = new OSSObject();
        object.setObjectContent(new ByteArrayInputStream(new byte[] {1, 2, 3}));
        when(client.getObject(any(GetObjectRequest.class))).thenReturn(object);
        // offset 2, length 3 keeps the inclusive end (offset + length - 1 == 4) distinct
        // from length (3), so setRange(offset, length) cannot pose as the correct mapping;
        // the non-zero offset also excludes setRange(0, length - 1).
        // オフセットを 2、長さを 3 とし、末尾の位置を含む終点（オフセット + 長さ - 1 で 4）が長さ 3
        // と区別できるようにする。この値なら setRange(offset, length) は正しい変換に見えず、オフセット
        // が 0 でないため setRange(0, length - 1) も誤りと分かる。
        try (var input = objects.openRange("exact/key", 2, 3, () -> {})) {
            assertThat(input.readAllBytes()).containsExactly(1, 2, 3);
        }
        var request = ArgumentCaptor.forClass(GetObjectRequest.class);
        verify(client).getObject(request.capture());
        assertThat(request.getValue().getBucketName()).isEqualTo("private-bucket");
        assertThat(request.getValue().getKey()).isEqualTo("exact/key");
        assertThat(request.getValue().getRange()).containsExactly(2L, 4L);
        verify(client, never()).getBucketVersioning("private-bucket");
    }

    // 【補足】1 回目の getObject が一時的なエラー（InternalError）なら再試行し、2 回目で成功すること、
    // 渡したガード（呼び出し側の事前チェック処理。ここではカウンター）が試行ごとに実行されることを検証する。
    @Test
    void openRangeRetriesTransientReadsAndRerunsTheGuard() throws IOException {
        var objects = store();
        clearInvocations(client);
        var checks = new AtomicInteger();
        var object = new OSSObject();
        object.setObjectContent(new ByteArrayInputStream(new byte[] {1, 2, 3}));
        when(client.getObject(any(GetObjectRequest.class)))
                .thenThrow(new OSSException("fixture", "InternalError", "request", "host", "bucket", "key", "resource"))
                .thenReturn(object);
        try (var input = objects.openRange("exact/key", 2, 3, checks::incrementAndGet)) {
            assertThat(input.readAllBytes()).containsExactly(1, 2, 3);
        }
        // Two guard runs: one before each getObject attempt. The range read retries
        // through read(...) and, like open, never re-probes versioning.
        // ガードは各 getObject 試行の前に 1 回ずつ、計 2 回実行される。範囲読み取りの再試行は read(...)
        // を通り、open と同じくバージョニングの再確認はしない。
        assertThat(checks.get()).isEqualTo(2);
        verify(client, times(2)).getObject(any(GetObjectRequest.class));
        verify(client, never()).getBucketVersioning("private-bucket");
    }

    // 【補足】バージョニング無効なら、指定したバケットとキーそのままで deleteObject を呼ぶことを検証する。
    @Test
    void unversionedDeletionUsesTheExactBucketAndKey() {
        store().deleteIfPresent("exact/key");
        verify(client).deleteObject("private-bucket", "exact/key");
    }

    // 【補足】OSS の削除失敗は ToolPublicationStorageException に包み、元の例外を cause として保持することを検証する。
    // ApiExceptionHandler はこの例外の理由（ACCESS_DENIED 等）を見て HTTP 応答を決める。
    @Test
    void deletionPreservesStorageFailures() {
        var objects = store();
        var denied = new OSSException("denied");
        doThrow(denied).when(client).deleteObject("private-bucket", "exact/key");
        assertThatThrownBy(() -> objects.deleteIfPresent("exact/key"))
                .isInstanceOf(ToolPublicationStorageException.class).hasCause(denied);
    }
}
