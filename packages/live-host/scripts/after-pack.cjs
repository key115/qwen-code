// 【補足】このファイルの役割: electron-builder の afterPack フック（electron-builder.yml の afterPack で指定）。
// アプリのパッケージ化後・署名前に呼ばれ、macOS 版の Info.plist から Live Host が使わない
// Bluetooth の権限説明キーを PlistBuddy で削除する。
// 【推測】Electron の既定の Info.plist に含まれるキーを消し、不要な権限を宣言しているように見せないため。
// 【補足】package.json は "type": "module" なので、CommonJS（require / module.exports）で書くために拡張子を .cjs にしている。
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const UNUSED_PERMISSION_KEYS = [
  'NSBluetoothAlwaysUsageDescription',
  'NSBluetoothPeripheralUsageDescription',
];

// 【補足】context は electron-builder が渡すパッケージ情報（対象プラットフォーム、出力ディレクトリなど）。
// macOS（darwin）以外では何もしない。
module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;

  const appName = `${context.packager.appInfo.productName}.app`;
  const infoPlist = path.join(
    context.appOutDir,
    appName,
    'Contents',
    'Info.plist',
  );

  for (const key of UNUSED_PERMISSION_KEYS) {
    const result = spawnSync('/usr/libexec/PlistBuddy', [
      '-c',
      `Delete :${key}`,
      infoPlist,
    ]);
    // 【補足】キーが元から無い場合（"Does Not Exist"）は成功扱いにし、それ以外の失敗はビルドを止める。
    if (
      result.status !== 0 &&
      !result.stderr.toString().includes('Does Not Exist')
    ) {
      throw new Error(`Failed to remove unused permission declaration ${key}`);
    }
  }
};
