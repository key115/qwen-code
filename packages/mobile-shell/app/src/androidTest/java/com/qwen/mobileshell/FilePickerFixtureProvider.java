package com.qwen.mobileshell;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Binder;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

// The test APK's separate provider process cannot load the target APK's Kotlin runtime.
// テスト APK 側で別プロセスとして動くこのプロバイダーは、対象 APK の Kotlin ランタイムを読み込めない（そのため Java で書いている）。
//
// 【補足】このファイルの役割: FilePickerDeviceTest.kt 用の「他アプリの文書プロバイダー」役。テスト APK の
// androidTest/AndroidManifest.xml で 2 つの authority（...test.picker と ...test.picker.second）、別プロセス（:picker）として登録され、
// 本体アプリ（com.qwen.mobileshell）とは別 UID になる。content://<authority>/<0〜100> の読み取り専用テキスト文書を提供する。
// call() で本体アプリからの操作を受け付ける:
//   - "grant": 指定番号の文書について本体アプリに読み取り URI 権限を付与する（ファイル選択画面がする付与を模倣）。
//   - "reset": 全文書の権限を取り消し、キャッシュに作った一時ファイルを消す。
public class FilePickerFixtureProvider extends ContentProvider {
    private static final String TARGET = "com.qwen.mobileshell";
    public static final Uri BASE_URI = Uri.parse("content://com.qwen.mobileshell.test.picker"); // 【補足】1 つ目の authority
    public static final Uri SECOND_BASE_URI = Uri.parse("content://com.qwen.mobileshell.test.picker.second"); // 【補足】2 つ目の authority（複数 authority の検証用）

    @Override public boolean onCreate() { return true; }

    // 【補足】呼び出し元 UID が本体アプリであることを確認してから処理する（他アプリに権限操作をさせない）。
    // Binder.clearCallingIdentity() で一時的に自プロセスの身元に切り替えて grant/revoke を実行し、finally で必ず元に戻す。
    @Override public Bundle call(String method, String arg, Bundle extras) {
        Context owner = getContext();
        if (owner == null) throw new IllegalStateException("Fixture provider is not attached");
        try {
            if (Binder.getCallingUid() != owner.getPackageManager().getApplicationInfo(TARGET, 0).uid) {
                throw new SecurityException("Only the target app can change fixture grants");
            }
        } catch (PackageManager.NameNotFoundException error) {
            throw new SecurityException("Target app is not installed", error);
        }
        long identity = Binder.clearCallingIdentity();
        try {
            if ("grant".equals(method)) {
                Uri base = extras == null ? BASE_URI : Uri.parse("content://" + extras.getString("authority")); // 【補足】extras で対象 authority を指定
                owner.grantUriPermission(TARGET, uri(base, Integer.parseInt(arg)), Intent.FLAG_GRANT_READ_URI_PERMISSION);
            } else if ("reset".equals(method)) {
                for (int index = 0; index <= 100; index++) {
                    for (Uri base : new Uri[] {BASE_URI, SECOND_BASE_URI}) {
                        owner.revokeUriPermission(TARGET, uri(base, index), Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    }
                    File file = new File(owner.getCacheDir(), "picker-fixture-" + index + ".txt");
                    if (file.exists() && !file.delete()) throw new IllegalStateException("Cannot remove fixture file");
                }
            } else {
                throw new IllegalArgumentException("Unknown fixture operation");
            }
        } finally {
            Binder.restoreCallingIdentity(identity);
        }
        return Bundle.EMPTY;
    }

    // 【補足】読み取り（"r"）だけを許可し、既知の URI 形式であることを確認してから、合成内容をキャッシュに書き出して
    // 読み取り専用のファイルディスクリプターとして返す。
    @Override public ParcelFileDescriptor openFile(Uri selected, String mode) throws FileNotFoundException {
        if (!"r".equals(mode)) throw new IllegalArgumentException("Fixture is read-only");
        int index = Integer.parseInt(selected.getLastPathSegment());
        Uri base = selected.buildUpon().path(null).build();
        if (!selected.equals(uri(base, index))) throw new IllegalArgumentException("Unknown fixture URI");
        Context owner = getContext();
        if (owner == null) throw new IllegalStateException("Fixture provider is not attached");
        File file = new File(owner.getCacheDir(), "picker-fixture-" + index + ".txt");
        try (FileOutputStream output = new FileOutputStream(file)) {
            output.write(contents(index));
        } catch (IOException error) {
            FileNotFoundException failure = new FileNotFoundException("Cannot write fixture file");
            failure.initCause(error);
            throw failure;
        }
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    // 【補足】以下は ContentProvider の必須メソッド。このフィクスチャでは問い合わせ・変更は使わない。
    @Override public String getType(Uri uri) { return "text/plain"; }
    @Override public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) { return null; }
    @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
    @Override public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) { throw new UnsupportedOperationException(); }
    @Override public int delete(Uri uri, String selection, String[] selectionArgs) { throw new UnsupportedOperationException(); }

    // 【補足】2 つの既知の authority と 0〜100 の番号から文書 URI を組み立てる。範囲外は例外。
    public static Uri uri(Uri base, int index) {
        if (!BASE_URI.equals(base) && !SECOND_BASE_URI.equals(base)) throw new IllegalArgumentException("Unknown fixture authority");
        if (index < 0 || index > 100) throw new IllegalArgumentException("Unknown fixture index");
        return base.buildUpon().appendPath(Integer.toString(index)).build();
    }

    // 【補足】番号ごとの合成内容。テスト側で読み取ったバイト列と比較する。
    public static byte[] contents(int index) {
        return ("Synthetic picker document " + index + "\n").getBytes(StandardCharsets.UTF_8);
    }
}
