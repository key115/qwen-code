/* global console */
// Regenerates canonical-doubles.txt, the JSON.stringify oracle that
// JsonSupportTest checks JsonSupport.encode against:
//   node canonical-doubles.mjs > canonical-doubles.txt
// Each line is a double's raw 64-bit pattern (hex) and the exact text
// JSON.stringify renders for it. The PRNG is seeded, so the file is stable.
//
// 日本語
// canonical-doubles.txt を再生成するスクリプト。このファイルは、Java 側の
// JsonSupportTest が JsonSupport.encode の出力を照合する「正解データ（oracle）」で、
// JavaScript の JSON.stringify が出す文字列をそのまま記録したもの:
//   node canonical-doubles.mjs > canonical-doubles.txt
// 各行は「double の 64 ビット生パターン（16 進）」と「JSON.stringify がその値を表す正確な文字列」。
// 疑似乱数生成器（PRNG）はシード固定なので、何度実行しても同じファイルになる。
//
// 【補足】このファイルの役割: Java SDK が daemon に送る JSON の数値表記を、Node.js
// （daemon 側）と 1 文字単位で一致させるための検証データ生成器。Java の Double.toString と
// JS の Number→文字列変換は「最短で元の値に戻る表記」の選び方や指数表記へ切り替える境界
// （1e-6 未満・1e21 以上）が異なるため、境界付近の値を重点的に出力している。
// 使用元: packages/sdk-java/qwencode/src/test/java/com/alibaba/qwen/code/daemon/JsonSupportTest.java
// （テストリソースとして canonical-doubles.txt を読み込む）。スクリプト自体はテスト実行時には動かない。
// 【補足】DataView は 8 バイトのバッファを「double」と「64 ビット整数（BigInt）」の両方として
// 読み書きするための道具（Java の Double.doubleToRawLongBits / longBitsToDouble に相当）。
// 末尾が n の数値リテラル（0x...n）は BigInt で、Java の long と違い任意精度なので MASK で 64 ビットに切り詰める。
const view = new DataView(new ArrayBuffer(8));
const MASK = 0xffffffffffffffffn;
let state = 0x9e3779b97f4a7c15n;
function next64() {
  // xorshift64*
  // xorshift64*（高速で再現性のある 64 ビット疑似乱数アルゴリズム）。シード固定なので出力は毎回同じ。
  state ^= state >> 12n;
  state ^= (state << 25n) & MASK;
  state ^= state >> 27n;
  return (state * 0x2545f4914f6cdd1dn) & MASK;
}
function fromBits(bits) {
  view.setBigUint64(0, bits);
  return view.getFloat64(0);
}
function toBits(value) {
  view.setFloat64(0, value);
  return view.getBigUint64(0);
}
// 【補足】1 行分を出力する。NaN/Infinity は JSON.stringify が "null" にしてしまい
// 数値表記の検証にならないので除外する。
function line(value) {
  if (!Number.isFinite(value)) return;
  const hex = toBits(value).toString(16).padStart(16, '0');
  console.log(`${hex} ${JSON.stringify(value)}`);
}
function between(lowExp, highExp) {
  // A random mantissa in [2^lowExp, 2^highExp), random sign.
  // 絶対値が [2^lowExp, 2^highExp) に入るランダムな double を作る（仮数部・符号もランダム）。
  // 【補足】IEEE 754 の bit 配置（符号 1 / 指数 11（バイアス 1023）/ 仮数 52）を直接組み立てている。
  const exponent = lowExp + Number(next64() % BigInt(highExp - lowExp));
  const biased = BigInt(exponent + 1023);
  const mantissa = next64() & 0xfffffffffffffn;
  const sign = (next64() & 1n) << 63n;
  return fromBits(sign | (biased << 52n) | mantissa);
}
// Every binade's power of two and its lower neighbour: the rounding
// interval is asymmetric there, which is where "closest" matters.
// 各二進指数区間（binade）の 2 の累乗と、そのすぐ下の値を出力する。そこでは丸め区間が
// 上下非対称になるため、「最も近い短い表記」の選び方が実装ごとに食い違いやすい。
for (let e = -1074; e <= 1023; e++) {
  const power = 2 ** e;
  line(power);
  const below = fromBits(toBits(power) - 1n);
  if (below > 0) line(below);
}
// Subnormals: raw mantissas with a zero exponent field.
// 非正規化数（subnormal）: 指数部が 0 で仮数部だけがランダムな値。
for (let i = 0; i < 500; i++) {
  line(fromBits(next64() & 0xfffffffffffffn));
}
// Magnitude bands: the plain/exponent switches at 1e-6 and 1e21, the
// 2^53 integer bound, and the whole normal range.
// 大きさの帯ごとにサンプリング: 通常表記/指数表記が切り替わる 1e-6 と 1e21、
// 整数を正確に表せる上限 2^53、そして正規化数の全範囲をカバーする。
const bands = [
  [-1022, -20], // tiny normals (exponent form) （ごく小さい正規化数。指数表記になる）
  [-20, -1], // 1e-6 switch and plain fractions （1e-6 の切り替え境界と通常の小数）
  [-1, 53], // ordinary values below 2^53 （2^53 未満の普通の値）
  [53, 70], // integers past 2^53 up to and past 1e21 （2^53 を超える整数から 1e21 超えまで）
  [70, 1024], // huge （非常に大きい値）
];
for (const [low, high] of bands) {
  for (let i = 0; i < 1000; i++) line(between(low, high));
}
// Uniform over all bit patterns.
// 全ビットパターンから一様にサンプリング。
for (let i = 0; i < 1000; i++) line(fromBits(next64()));
// Signed zeros: JSON.stringify renders -0 as 0, the one notation boundary
// that no loop above reaches (they clear or randomize the sign elsewhere).
// 符号付きゼロ: JSON.stringify は -0 を "0" と出力する（Java の Double.toString は "-0.0"）。
// 上のどのループもこの境界には到達しない（符号を消すかランダムにしている）ので個別に出す。
line(0);
line(-0);
