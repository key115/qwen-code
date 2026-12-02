/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 音声入力の文字起こし（ASR）の接続設定解決と、バッチ方式での API 呼び出し。
// 1. resolveVoiceTranscriptionConfig(): 設定済みモデルから baseUrl / API キーを求め、URL の安全性
//    （https 必須、プライベートネットワーク禁止など）を検証する。
// 2. assertVoiceBaseUrlNetworkAllowed(): DNS 解決後の IP まで含めて SSRF（サーバー側リクエスト偽造）
//    対策の検査を行う。クラウドのメタデータ IP やリンクローカル等は常に拒否する。
// 3. transcribeVoiceAudio(): 'qwen-asr-chat' 方式で OpenAI 互換の /chat/completions に音声を送る。
//    リアルタイム方式は resolveVoiceStreamConfig() で設定だけ作り、WebSocket 通信は別モジュールが行う。
// 主な呼び出し元: packages/cli/src/ui/hooks/use-prompt-voice-input.ts（TUI の音声入力）、
// services/voice-service.ts（Web Shell / デーモン向け）。
import process from 'node:process';
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import type { AvailableModel } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../config/settings.js';
import { buildVoiceKeyterms } from './voice-keyterms.js';
import {
  formatUnsupportedVoiceModelMessage,
  isTranscribableVoiceModel,
  resolveVoiceTransport,
} from './voice-model.js';
import { readVoiceLanguage } from './voice-settings.js';

// 【補足】定数: 既定の API キー環境変数名、推論タイムアウト（60 秒）、キーターム・エコー判定のしきい値
// （isKeytermEcho を参照）。BLOCKED_TRANSITION_IPV6_ADDRESSES は IPv4 を内包しうる IPv6 移行用アドレス帯
// （64:ff9b:1::/48 = ローカル NAT64、2001::/23 = Teredo 等の IETF 予約、2002::/16 = 6to4）で、
// 中身の IPv4 を確実に判定できないため一律にブロックする。`as const` は配列要素をタプル（読み取り専用の
// リテラル型）として推論させる指定。
const DEFAULT_OPENAI_API_KEY = 'OPENAI_API_KEY';
const INFERENCE_TIMEOUT_MS = 60_000;
const MIN_KEYTERM_ECHO_TOKENS = 8;
const MIN_ABSOLUTE_KEYTERM_ECHO_TOKENS = 10;
const MIN_KEYTERM_SET_ECHO_RATIO = 0.3;
const debugLogger = createDebugLogger('VOICE_TRANSCRIBER');
const BLOCKED_TRANSITION_IPV6_ADDRESSES = new BlockList();
for (const [address, prefix] of [
  ['64:ff9b:1::', 48],
  ['2001::', 23],
  ['2002::', 16],
] as const) {
  BLOCKED_TRANSITION_IPV6_ADDRESSES.addSubnet(address, prefix, 'ipv6');
}

export { resolveVoiceTransport };
export type { VoiceTransport } from './voice-model.js';

// 【補足】以下はこのモジュールが公開する型群。
// - RecordedVoiceAudio: 録音データ（Uint8Array = バイト配列。Java の byte[] に相当）と MIME タイプ。
// - VoiceTranscriptionConfig: バッチ方式の接続設定。allowInsecureBaseUrl は http/プライベート IP を
//   ユーザー設定で明示的に許可された場合のみ true。
// - VoiceStreamConfig / ResolvedVoiceStreamConfig: リアルタイム（WebSocket）方式の接続設定。
// - VoiceModelSource: 設定済みモデル一覧を返すもの（実体は core の ModelsConfig）。テストで差し替え可能。
export type VoiceStreamingTransport =
  | 'qwen-asr-realtime'
  | 'dashscope-task-realtime';

export interface RecordedVoiceAudio {
  data: Uint8Array;
  mimeType: string;
}

export interface VoiceTranscriptionConfig {
  model: string;
  baseUrl: string;
  apiKey?: string;
  allowInsecureBaseUrl?: boolean;
}

export interface VoiceStreamConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
  language?: string;
  keytermsContext?: string;
  allowInsecureBaseUrl?: boolean;
}

export interface ResolvedVoiceStreamConfig extends VoiceStreamConfig {
  transport: VoiceStreamingTransport;
}

export interface VoiceModelSource {
  getAllConfiguredModels(): AvailableModel[];
}

export type VoiceModelLookup = VoiceModelSource;

interface ResolveVoiceTranscriptionConfigArgs {
  config: VoiceModelSource;
  settings: LoadedSettings;
  voiceModel: string;
  env?: Readonly<Record<string, string | undefined>>;
}

// 【補足】fetchFn / lookupHost はテスト用の依存注入（DI）ポイント。onEgress は音声データを外部へ
// 送信する直前に呼ばれるコールバック【推測】（送信の発生を UI やテストで検知する用途）。
interface TranscribeVoiceAudioArgs extends ResolveVoiceTranscriptionConfigArgs {
  fetchFn?: typeof fetch;
  lookupHost?: VoiceHostLookup;
  abortSignal?: AbortSignal;
  onEgress?: () => void;
}

type VoiceHostLookup = (
  hostname: string,
) => Promise<{ address: string } | Array<{ address: string }>>;

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, '');
}

function readSettingsEnv(
  settings: LoadedSettings,
  envKey: string,
): string | undefined {
  const env = settings.merged.env as Record<string, unknown> | undefined;
  const value = env?.[envKey];
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

// 【補足】baseUrl が Alibaba Cloud DashScope（Qwen の API）のホストかを判定する。
// DashScope の場合は envKey 未指定でも OPENAI_API_KEY や security.auth.apiKey を使う（readApiKey 参照）。
function isQwenBaseUrl(baseUrl: string): boolean {
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase();
    return (
      hostname === 'dashscope.aliyuncs.com' ||
      hostname === 'dashscope-intl.aliyuncs.com' ||
      hostname === 'dashscope-us.aliyuncs.com' ||
      hostname.endsWith('.dashscope.aliyuncs.com') ||
      hostname.endsWith('.dashscope-intl.aliyuncs.com') ||
      hostname.endsWith('.dashscope-us.aliyuncs.com')
    );
  } catch {
    return false;
  }
}

// 【補足】baseUrl を URL として解析し、`user:pass@host` のような埋め込み認証情報を拒否したうえで
// 末尾スラッシュを取り除いた正規形を返す。
function normalizeBaseUrl(baseUrl: string, modelName: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`Voice model '${modelName}' has an invalid baseUrl.`);
  }
  if (url.username || url.password) {
    throw new Error(
      `Voice model '${modelName}' baseUrl must not contain embedded credentials.`,
    );
  }
  return trimTrailingSlashes(url.toString());
}

function normalizeAllowedVoiceBaseUrl(baseUrl: string): string | undefined {
  try {
    const url = new URL(baseUrl.trim());
    if (url.username || url.password) {
      return undefined;
    }
    return trimTrailingSlashes(url.toString());
  } catch {
    return undefined;
  }
}

// 【補足】security.allowedInsecureVoiceBaseUrls に正規化後の URL が完全一致で列挙されているかを判定する。
// エラーメッセージにある通り、この設定はワークスペーススコープからは読まれない（設定読み込み側の制御）。
function isInsecureVoiceBaseUrlAllowed(
  settings: LoadedSettings,
  normalizedBaseUrl: string,
): boolean {
  const allowed = settings.merged.security?.allowedInsecureVoiceBaseUrls;
  return (
    Array.isArray(allowed) &&
    allowed.some(
      (candidate) =>
        typeof candidate === 'string' &&
        normalizeAllowedVoiceBaseUrl(candidate) === normalizedBaseUrl,
    )
  );
}

// 【補足】ホスト名を小文字化し、IPv6 リテラルの角括弧 `[...]` を外す。
function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '');
}

// 【補足】IPv6 アドレスを WHATWG URL パーサーに通して正規形（圧縮形・16 進表記）に揃える。
// 例: '::ffff:127.0.0.1' → '::ffff:7f00:1'。表記ゆれによる判定のすり抜けを防ぐ。
function normalizeIpAddress(address: string): string {
  const host = normalizeHostname(address);
  if (isIP(host) !== 6) {
    return host;
  }
  try {
    return normalizeHostname(new URL(`http://[${host}]/`).hostname);
  } catch {
    return host;
  }
}

// 【補足】許可されたループバックの「正式な綴り」だけを判定する（'127.0.0.2' などは含まない）。
function isLoopbackHost(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

// 【補足】AWS EC2 の IPv6 インスタンスメタデータ（IMDS）アドレス fd00:ec2::254 かを判定する。
// メタデータサービスはクラウド認証情報を返しうるため、SSRF で狙われやすい。
function isAwsIpv6MetadataAddress(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (isIP(host) !== 6) {
    return false;
  }
  try {
    return (
      normalizeHostname(new URL(`http://[${host}]/`).hostname) ===
      'fd00:ec2::254'
    );
  } catch {
    return false;
  }
}

// 【補足】IPv4 互換 IPv6（例: '::7f00:1' = 127.0.0.1）から中の IPv4 を取り出す。
// `!` は非 null アサーション（TypeScript に「undefined ではない」と伝えるだけで実行時チェックはない）。
// `>>>` は符号なし右シフト（Java と同じ）。
function readIpv4CompatibleIpv6(host: string): string | undefined {
  if (!host.startsWith('::') || host.startsWith('::ffff:')) {
    return undefined;
  }
  const parts = host.slice(2).split(':');
  if (parts.length === 0 || parts.length > 2 || parts.some((part) => !part)) {
    return undefined;
  }
  if (parts.some((part) => !/^[0-9a-f]{1,4}$/i.test(part))) {
    return undefined;
  }
  const hextets = parts.map((part) => Number.parseInt(part, 16));
  const value =
    hextets.length === 1 ? hextets[0]! : (hextets[0]! << 16) | hextets[1]!;
  return [
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ].join('.');
}

function readIpv4MappedIpv6(host: string): string | undefined {
  // The dotted-quad branch is unreachable once normalizeIpAddress has
  // canonicalized IPv6 literals to hex form; kept defensively.
  //
  // 日本語
  // normalizeIpAddress が IPv6 リテラルを 16 進表記に正規化した後では、ドット区切り
  // （dotted-quad）の分岐には到達しない。防御的に残している。
  // 【補足】IPv4 射影 IPv6（'::ffff:a.b.c.d' / '::ffff:XXXX:XXXX'）から IPv4 を取り出す関数。
  const dotted = host.match(/^::ffff:(\d+(?:\.\d+){3})$/i);
  if (dotted && isIP(dotted[1]!) === 4) {
    return dotted[1];
  }
  const hex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (!hex) {
    return undefined;
  }
  return readIpv4HexPair(hex[1]!, hex[2]!);
}

function readIpv4HexPair(highHex: string, lowHex: string): string {
  const high = Number.parseInt(highHex, 16);
  const low = Number.parseInt(lowHex, 16);
  return [high >>> 8, high & 0xff, low >>> 8, low & 0xff].join('.');
}

// 【補足】ウェルノウン NAT64 プレフィックス 64:ff9b::/96 に埋め込まれた IPv4 を取り出す。
function readWellKnownNat64Ipv6(host: string): string | undefined {
  const prefix = '64:ff9b::';
  if (!host.startsWith(prefix)) {
    return undefined;
  }
  const suffix = host.slice(prefix.length);
  if (!suffix) {
    return '0.0.0.0';
  }
  const groups = suffix.split(':');
  if (
    groups.length > 2 ||
    groups.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))
  ) {
    return undefined;
  }
  return groups.length === 1
    ? readIpv4HexPair('0', groups[0]!)
    : readIpv4HexPair(groups[0]!, groups[1]!);
}

function isBlockedTransitionIpv6Address(host: string): boolean {
  return (
    isIP(host) === 6 && BLOCKED_TRANSITION_IPV6_ADDRESSES.check(host, 'ipv6')
  );
}

// 【補足】IPv6 移行アドレスを 1 段だけ「剥がして」中の IPv4 を返す。
// 戻り値: { address } = 中身の IPv4、'blocked' = ::ffff: 形式なのに解釈できない（安全側で拒否）、
// undefined = 移行アドレスではない。呼び出し側は再帰的に中身を再判定する。
function unwrapIpv6TransitionStep(
  host: string,
): { address: string } | 'blocked' | undefined {
  const ipv4Mapped = readIpv4MappedIpv6(host);
  if (ipv4Mapped) {
    return { address: ipv4Mapped };
  }
  const ipv4Compatible = readIpv4CompatibleIpv6(host);
  if (ipv4Compatible) {
    return { address: ipv4Compatible };
  }
  const nat64 = readWellKnownNat64Ipv6(host);
  if (nat64) {
    return { address: nat64 };
  }
  if (host.startsWith('::ffff:')) {
    return 'blocked';
  }
  return undefined;
}

// Blocks IP-literal private networks only. Hostname DNS resolution and
// rebinding protection require an async lookup or socket-level remoteAddress check.
//
// 日本語
// IP リテラルで書かれたプライベートネットワークだけを判定する。ホスト名の DNS 解決や
// DNS リバインディング対策には、非同期の名前解決またはソケットレベルでの remoteAddress 確認が必要。
// 【補足】判定対象: IPv4 の 0/8, 10/8, 127/8, 169.254/16, 172.16/12, 192.168/16, 100.64/10（CGNAT）、
// IPv6 の ::, fe80::/10（リンクローカル）, fc00::/7（ユニークローカル）。正式綴りのループバックは false。
// これらは security.allowedInsecureVoiceBaseUrls で明示許可されれば使用可能。
function isPrivateNetworkIp(hostname: string): boolean {
  const host = normalizeIpAddress(hostname);
  if (isBlockedTransitionIpv6Address(host)) {
    return true;
  }
  if (isLoopbackHost(host)) {
    return false;
  }
  const step = unwrapIpv6TransitionStep(host);
  if (step === 'blocked') {
    return true;
  }
  if (step) {
    return isPrivateNetworkIp(step.address);
  }
  if (isIP(host) === 4) {
    const [first = 0, second = 0] = host.split('.').map(Number);
    return (
      first === 0 ||
      first === 10 ||
      first === 127 ||
      (first === 169 && second === 254) ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168) ||
      (first === 100 && second >= 64 && second <= 127)
    );
  }
  if (isIP(host) === 6) {
    const firstHextet = Number.parseInt(host.split(':', 1)[0] || '0', 16);
    return (
      host === '::' ||
      (firstHextet & 0xffc0) === 0xfe80 ||
      (firstHextet & 0xfe00) === 0xfc00
    );
  }
  return false;
}

// 【補足】設定で許可されていても常に拒否するアドレス。ループバック（DNS 解決結果としての）、0/8、127/8、
// 169.254/16（リンクローカル。AWS 等のメタデータ 169.254.169.254 を含む）、100.100.100.200
// （Alibaba Cloud のメタデータサービス）、::、AWS IPv6 メタデータ、fe80::/10、移行アドレス帯。
// 【補足】呼び出し側は「正式綴りのループバック baseUrl」を事前に isLoopbackHost で除外してから呼ぶ。
function isAlwaysBlockedVoiceAddress(address: string): boolean {
  const host = normalizeIpAddress(address);
  if (isBlockedTransitionIpv6Address(host)) {
    return true;
  }
  if (isLoopbackHost(host)) {
    return true;
  }
  const step = unwrapIpv6TransitionStep(host);
  if (step === 'blocked') {
    return true;
  }
  if (step) {
    return isAlwaysBlockedVoiceAddress(step.address);
  }
  if (isIP(host) === 4) {
    const [first = 0, second = 0] = host.split('.').map(Number);
    return (
      first === 0 ||
      first === 127 ||
      (first === 169 && second === 254) ||
      host === '100.100.100.200'
    );
  }
  if (isIP(host) === 6) {
    const firstHextet = Number.parseInt(host.split(':', 1)[0] || '0', 16);
    return (
      host === '::' ||
      isAwsIpv6MetadataAddress(host) ||
      (firstHextet & 0xffc0) === 0xfe80
    );
  }
  return false;
}

// 【補足】127.0.0.0/8 全体や移行アドレス内のループバックを判定する。エラーメッセージの出し分け
// （「正式な綴りで書いて」と案内する）にのみ使う。
function isLoopbackVoiceAddress(address: string): boolean {
  const host = normalizeIpAddress(address);
  if (isLoopbackHost(host)) {
    return true;
  }
  const step = unwrapIpv6TransitionStep(host);
  if (step && step !== 'blocked') {
    return isLoopbackVoiceAddress(step.address);
  }
  if (isIP(host) === 4) {
    return host.startsWith('127.');
  }
  return false;
}

async function defaultLookupHost(
  hostname: string,
): Promise<Array<{ address: string }>> {
  return dnsLookup(hostname, { all: true });
}

// 【補足】音声 API の接続先がネットワーク的に安全かを検査する（安全でなければ例外を投げる）。
// 1. 正式綴りのループバック（localhost / 127.0.0.1 / ::1）はローカル ASR サーバー用として許可。
// 2. IP リテラルなら、その IP を直接判定する。
// 3. ホスト名なら DNS で全レコードを解決し、1 つでも禁止アドレスがあれば拒否する。
//    abortSignal がある場合は Promise.race で「DNS 解決」と「中断通知」を競争させ、中断されたら
//    即座に抜ける。リスナーは finally で必ず解除する（メモリリーク防止）。
// 4. DNS 解決に失敗した場合は安全性を確認できないので拒否（フェイルクローズ）。
// 【注意】検査後の実際の接続時に別の IP へ解決される（DNS リバインディング）余地は残る（上の英語コメント参照）。
// 呼び出し元: transcribeVoiceAudio()、ui/hooks/use-prompt-voice-input.ts と serve/voice/voice-ws.ts（ストリーミング接続前）。
export async function assertVoiceBaseUrlNetworkAllowed(
  voiceConfig: VoiceTranscriptionConfig,
  lookupHost?: VoiceHostLookup,
  abortSignal?: AbortSignal,
): Promise<void> {
  const hostname = normalizeHostname(new URL(voiceConfig.baseUrl).hostname);
  if (isLoopbackHost(hostname)) {
    return;
  }
  if (isIP(hostname) !== 0) {
    if (
      isAlwaysBlockedVoiceAddress(hostname) ||
      (!voiceConfig.allowInsecureBaseUrl && isPrivateNetworkIp(hostname))
    ) {
      throw new Error(
        isLoopbackVoiceAddress(hostname)
          ? `Voice model '${voiceConfig.model}' uses a loopback address outside the accepted spellings. To use a local ASR endpoint, set the baseUrl to http://localhost, http://127.0.0.1, or http://[::1].`
          : `Voice model '${voiceConfig.model}' resolved to a private-network address.`,
      );
    }
    return;
  }
  let result: { address: string } | Array<{ address: string }>;
  let onAbort: (() => void) | undefined;
  try {
    if (abortSignal?.aborted) {
      throw abortSignal.reason;
    }
    const lookup = (lookupHost ?? defaultLookupHost)(hostname);
    result = abortSignal
      ? await Promise.race([
          lookup,
          new Promise<never>((_resolve, reject) => {
            onAbort = () => reject(abortSignal.reason);
            if (abortSignal.aborted) onAbort();
            else abortSignal.addEventListener('abort', onAbort, { once: true });
          }),
        ])
      : await lookup;
  } catch {
    if (abortSignal?.aborted) {
      throw abortSignal.reason instanceof Error
        ? abortSignal.reason
        : new Error('Voice request was aborted.');
    }
    throw new Error(
      `Voice model '${voiceConfig.model}': DNS lookup failed for ${hostname}. Cannot verify network safety.`,
    );
  } finally {
    if (onAbort) abortSignal?.removeEventListener('abort', onAbort);
  }
  const records = Array.isArray(result) ? result : [result];
  if (
    records.some(
      (record) =>
        isAlwaysBlockedVoiceAddress(record.address) ||
        (!voiceConfig.allowInsecureBaseUrl &&
          isPrivateNetworkIp(record.address)),
    )
  ) {
    throw new Error(
      records.some((record) => isLoopbackVoiceAddress(record.address))
        ? `Voice model '${voiceConfig.model}' resolved to a loopback address. Loopback DNS results are always blocked; to use a local ASR endpoint, configure an explicit loopback baseUrl: http://localhost, http://127.0.0.1, or http://[::1].`
        : voiceConfig.allowInsecureBaseUrl &&
            records.some((record) =>
              isAlwaysBlockedVoiceAddress(record.address),
            )
          ? `Voice model '${voiceConfig.model}' resolved to an address that is always blocked (metadata, link-local, or transition range), even when the baseUrl is listed in security.allowedInsecureVoiceBaseUrls.`
          : `Voice model '${voiceConfig.model}' resolved to a private-network address.`,
    );
  }
}

// 【補足】API キーを解決する。envKey が未指定かつ DashScope 以外の baseUrl なら認証なし（ローカル ASR 等）。
// 優先順位: 1. 引数 env（なければ process.env）の環境変数 → 2. settings.json の env セクション →
// 3. （DashScope で envKey 未指定の場合のみ）security.auth.apiKey。
function readApiKey(
  settings: LoadedSettings,
  model: AvailableModel,
  baseUrl: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
): string | undefined {
  if (!model.envKey && !isQwenBaseUrl(baseUrl)) {
    return undefined;
  }
  const envKey = model.envKey ?? DEFAULT_OPENAI_API_KEY;
  const envSource = env ?? process.env;
  // Object.hasOwn keeps an envKey naming an inherited Object.prototype member
  // (e.g. "constructor") from reaching .trim() as a function.
  // Object.hasOwn により、envKey が継承された Object.prototype のメンバー名（例: "constructor"）
  // だった場合に、関数が .trim() に渡ってしまうのを防ぐ。
  const envValue = Object.hasOwn(envSource, envKey)
    ? envSource[envKey]
    : undefined;
  if (envValue && envValue.trim().length > 0) {
    return envValue.trim();
  }
  const settingsEnvValue = readSettingsEnv(settings, envKey);
  if (settingsEnvValue) {
    return settingsEnvValue;
  }
  if (!model.envKey && isQwenBaseUrl(baseUrl)) {
    const authApiKey = settings.merged.security?.auth?.apiKey;
    return typeof authApiKey === 'string' && authApiKey.trim().length > 0
      ? authApiKey.trim()
      : undefined;
  }
  return undefined;
}

// 【補足】音声モデル名から接続設定（VoiceTranscriptionConfig）を解決・検証する。検証の順序:
// 1. 設定済みモデルで id が一意に一致すること、文字起こし可能なモデルであること。
// 2. baseUrl があり、埋め込み認証情報がなく、http/https であること。
// 3. 常時禁止アドレスでないこと（正式綴りのループバックは除く）。
// 4. https でない場合は、ループバックか明示許可リストに載っていること（音声を平文で送らないため）。
// 5. プライベート IP は、ループバックか明示許可リストに載っていること。
// 6. envKey が指定されているのに API キーが見つからなければエラー。
// 戻り値は条件付きスプレッドで、apiKey / allowInsecureBaseUrl は値があるときだけ含める。
export function resolveVoiceTranscriptionConfig({
  config,
  settings,
  voiceModel,
  env,
}: ResolveVoiceTranscriptionConfigArgs): VoiceTranscriptionConfig {
  const matches = config
    .getAllConfiguredModels()
    .filter((model) => model.id === voiceModel);

  if (matches.length === 0) {
    throw new Error(
      `Voice model '${voiceModel}' is not configured. Run /model --voice to choose a configured model.`,
    );
  }

  if (matches.length > 1) {
    throw new Error(`Voice model '${voiceModel}' is ambiguous.`);
  }

  const model = matches[0];
  if (!isTranscribableVoiceModel(model)) {
    throw new Error(formatUnsupportedVoiceModelMessage(voiceModel));
  }

  const baseUrl = model.baseUrl?.trim();
  if (!baseUrl) {
    throw new Error(`Voice model '${voiceModel}' does not define a baseUrl.`);
  }
  const normalizedBaseUrl = normalizeBaseUrl(baseUrl, voiceModel);
  const parsedBaseUrl = new URL(normalizedBaseUrl);
  const isLocalhost = isLoopbackHost(parsedBaseUrl.hostname);
  const allowInsecureBaseUrl = isInsecureVoiceBaseUrlAllowed(
    settings,
    normalizedBaseUrl,
  );
  if (
    parsedBaseUrl.protocol !== 'http:' &&
    parsedBaseUrl.protocol !== 'https:'
  ) {
    throw new Error(
      `Voice model '${voiceModel}' must use an http or https baseUrl.`,
    );
  }
  if (!isLocalhost && isAlwaysBlockedVoiceAddress(parsedBaseUrl.hostname)) {
    throw new Error(
      isLoopbackVoiceAddress(parsedBaseUrl.hostname)
        ? `Voice model '${voiceModel}' uses a loopback address outside the accepted spellings. To use a local ASR endpoint, set the baseUrl to http://localhost, http://127.0.0.1, or http://[::1].`
        : `Voice model '${voiceModel}' must not use a private-network baseUrl.`,
    );
  }
  if (
    parsedBaseUrl.protocol !== 'https:' &&
    !isLocalhost &&
    !allowInsecureBaseUrl
  ) {
    throw new Error(
      `Voice model '${voiceModel}' must use an https baseUrl. Voice audio must not be transmitted in cleartext. To trust this managed endpoint, add its exact complete normalized URL (${normalizedBaseUrl}) to security.allowedInsecureVoiceBaseUrls. This setting is only honored from User, System, or SystemDefaults scope settings; Workspace entries are ignored.`,
    );
  }
  if (
    !isLocalhost &&
    !allowInsecureBaseUrl &&
    isPrivateNetworkIp(parsedBaseUrl.hostname)
  ) {
    throw new Error(
      `Voice model '${voiceModel}' must not use a private-network baseUrl. To trust this managed endpoint, add its exact complete normalized URL (${normalizedBaseUrl}) to security.allowedInsecureVoiceBaseUrls. This setting is only honored from User, System, or SystemDefaults scope settings; Workspace entries are ignored.`,
    );
  }

  const apiKey = readApiKey(settings, model, normalizedBaseUrl, env);
  if (model.envKey && !apiKey) {
    throw new Error(`Voice model '${voiceModel}' requires ${model.envKey}.`);
  }

  return {
    model: voiceModel,
    baseUrl: normalizedBaseUrl,
    ...(apiKey ? { apiKey } : {}),
    ...(allowInsecureBaseUrl ? { allowInsecureBaseUrl: true } : {}),
  };
}

// 【補足】モデルがリアルタイム（ストリーミング）方式かを判定する。
export function isStreamingVoiceModel(model: string): boolean {
  const transport = resolveVoiceTransport(model);
  return (
    transport === 'qwen-asr-realtime' || transport === 'dashscope-task-realtime'
  );
}

/** Build a streaming (WebSocket) config from the configured voice provider. （設定済みの音声プロバイダーからストリーミング（WebSocket）用の設定を組み立てる。） */
// 【補足】基本の検証は resolveVoiceTranscriptionConfig() を再利用し、言語コードと
// （qwen-asr-realtime の場合のみ）キーターム文字列を追加する。DashScope タスク方式にはキータームを渡さない
// （理由は【推測】で、タスク方式のプロトコルにはキータームを同じ形で渡す欄がないため）。
export function resolveVoiceStreamConfig(
  args: ResolveVoiceTranscriptionConfigArgs,
): ResolvedVoiceStreamConfig {
  const base = resolveVoiceTranscriptionConfig(args);
  const transport = resolveVoiceTransport(base.model);
  if (
    transport !== 'qwen-asr-realtime' &&
    transport !== 'dashscope-task-realtime'
  ) {
    throw new Error(
      `Voice model '${base.model}' does not support streaming transcription.`,
    );
  }
  const language = resolveLanguageCode(readVoiceLanguage(args.settings));
  const keytermsContext =
    transport === 'qwen-asr-realtime'
      ? buildKeytermsContext(args.settings)
      : undefined;
  return {
    transport,
    baseUrl: base.baseUrl,
    model: base.model,
    ...(base.apiKey ? { apiKey: base.apiKey } : {}),
    ...(base.allowInsecureBaseUrl ? { allowInsecureBaseUrl: true } : {}),
    ...(language ? { language } : {}),
    ...(keytermsContext ? { keytermsContext } : {}),
  };
}

// Common spoken-language names → the codes Qwen-ASR's asr_options.language wants.
// よく使われる言語名 → Qwen-ASR の asr_options.language が求める言語コードへの対応表。
const LANGUAGE_CODES: Record<string, string> = {
  english: 'en',
  chinese: 'zh',
  mandarin: 'zh',
  cantonese: 'yue',
  japanese: 'ja',
  korean: 'ko',
  french: 'fr',
  german: 'de',
  spanish: 'es',
  italian: 'it',
  portuguese: 'pt',
  russian: 'ru',
  arabic: 'ar',
};

function resolveLanguageCode(language: string | undefined): string | undefined {
  if (!language) {
    return undefined;
  }
  const lower = language.toLowerCase();
  if (LANGUAGE_CODES[lower]) {
    return LANGUAGE_CODES[lower];
  }
  // Already a short code (en / zh / yue). Unknown free text → let it auto-detect.
  // すでに短いコード（en / zh / yue）ならそのまま使う。未知の自由記述 → 自動判定に任せる（undefined）。
  return /^[a-z]{2,3}$/.test(lower) ? lower : undefined;
}

// 【補足】キーターム一覧を空白区切りの 1 文字列にする。ファイル読み込み等で例外が出てもヒント無しで続行する。
function buildKeytermsContext(settings: LoadedSettings): string | undefined {
  try {
    const keyterms = buildVoiceKeyterms(settings);
    return keyterms.length > 0 ? keyterms.join(' ') : undefined;
  } catch {
    return undefined;
  }
}

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: unknown } }>;
}

// 【補足】小文字化し、文字（\p{L}）・数字（\p{N}）・空白以外を空白に置換して単語に分割する。
// `u` フラグは Unicode プロパティエスケープを使うために必要。
function tokenize(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * On non-speech audio (silence/noise) Qwen-ASR can hallucinate the keyterm
 * context back as the transcript. Detect that — a multi-word result whose tokens
 * are almost entirely keyterms — so the bias list never lands in the prompt.
 * Short results are left alone so genuine terse utterances ("grep regex") pass.
 *
 * 日本語
 * 音声でない入力（無音・雑音）に対して、Qwen-ASR はキーターム・コンテキストをそのまま文字起こし結果
 * として「幻覚（hallucination）」で返すことがある。それを検出する — 複数語の結果で、そのトークンが
 * ほぼすべてキータームであるもの — ことで、バイアス用の語リストがプロンプトに入り込まないようにする。
 * 短い結果は対象外とし、本当に短い発話（"grep regex" など）は通す。
 *
 * 【補足】エコーと判定する条件（すべて満たす）:
 * - トークン数 4 以上、かつキータームと一致したトークン数（overlap）が MIN_KEYTERM_ECHO_TOKENS(8) 以上
 * - 結果のトークンの 90% 以上がキーターム
 * - キーターム集合の 30% 以上が出現している、または overlap が 10 以上
 */
export function isKeytermEcho(
  transcript: string,
  keytermsContext?: string,
): boolean {
  if (!keytermsContext) {
    return false;
  }
  const tokens = tokenize(transcript);
  if (tokens.length < 4) {
    return false;
  }
  const keyset = new Set(tokenize(keytermsContext));
  const overlap = tokens.filter((t) => keyset.has(t)).length;
  const transcriptRatio = overlap / tokens.length;
  const keytermRatio = overlap / keyset.size;
  const isEcho =
    overlap >= MIN_KEYTERM_ECHO_TOKENS &&
    transcriptRatio >= 0.9 &&
    (keytermRatio >= MIN_KEYTERM_SET_ECHO_RATIO ||
      overlap >= MIN_ABSOLUTE_KEYTERM_ECHO_TOKENS);
  if (isEcho) {
    const branch =
      keytermRatio >= MIN_KEYTERM_SET_ECHO_RATIO ? 'ratio' : 'absolute';
    debugLogger.debug(
      `[voice] dropped likely keyterm echo (${branch}): overlap=${overlap} keysetSize=${keyset.size} transcriptRatio=${transcriptRatio.toFixed(2)} keytermRatio=${keytermRatio.toFixed(2)} text="${transcript}"`,
    );
  }
  return isEcho;
}

// Qwen-ASR caps each audio file at 10 MB / 5 minutes. Our 16 kHz mono 16-bit WAV
// is ~32 KB/s, so guard before encoding to give a clear error on overlong holds.
//
// 日本語
// Qwen-ASR は音声ファイル 1 件あたり 10 MB / 5 分が上限。こちらの 16 kHz・モノラル・16 ビットの WAV は
// 約 32 KB/秒なので、エンコード前にチェックして、長すぎる録音（キーの押しっぱなし）に分かりやすい
// エラーを返す。
export const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const MAX_TRANSCRIPTION_ERROR_LENGTH = 200;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 【補足】API のエラー本文をユーザーに見せる前に秘密情報を伏せ字にする。Authorization ヘッダー、
// Bearer トークン、api_key= / token= / secret= 形式、sk- で始まるキー、および実際に使った apiKey 文字列を
// [REDACTED] に置換し、200 文字で切り詰める。apiKey は escapeRegExp で正規表現の特殊文字を無害化してから使う。
export function sanitizeVoiceErrorMessage(
  raw: string,
  apiKey?: string,
): string {
  let redacted = raw
    .replace(
      /Authorization:\s*(?:Bearer|ApiKey|Basic|Token)?\s*\S+/gi,
      'Authorization: [REDACTED]',
    )
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:api[-_ ]?key|token|secret)=\S+/gi, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9._-]{4,}\b/g, '[REDACTED]');
  if (apiKey) {
    redacted = redacted.replace(
      new RegExp(escapeRegExp(apiKey), 'g'),
      '[REDACTED]',
    );
  }
  return redacted.length > MAX_TRANSCRIPTION_ERROR_LENGTH
    ? `${redacted.slice(0, MAX_TRANSCRIPTION_ERROR_LENGTH)}...`
    : redacted;
}

// 【補足】MIME タイプ（例: 'audio/wav; codecs=1'）から API に渡す形式名（'wav'）を取り出す。不明なら 'wav'。
function inputAudioFormat(mimeType: string): string {
  const subtype = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return subtype.startsWith('audio/')
    ? subtype.slice('audio/'.length) || 'wav'
    : 'wav';
}

// 【補足】60 秒のタイムアウト用シグナルと呼び出し元の中断シグナルを AbortSignal.any() で合成し、
// どちらかが発火したら fetch を中断する。タイムアウト時は DOMException 'TimeoutError' になる。
function transcriptionAbortSignal(abortSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(INFERENCE_TIMEOUT_MS);
  return abortSignal
    ? AbortSignal.any([abortSignal, timeoutSignal])
    : timeoutSignal;
}

/**
 * Transcribe via the DashScope/Qwen-ASR OpenAI-compatible protocol: the audio
 * is sent as an `input_audio` chat message and the transcript comes back as the
 * assistant message content. (DashScope does NOT serve the Whisper-style
 * `/audio/transcriptions` endpoint — it 404s.) Keyterm biasing goes in a leading
 * system message with structured content; language/itn go in `asr_options`.
 *
 * 日本語
 * DashScope / Qwen-ASR の OpenAI 互換プロトコルで文字起こしする: 音声は `input_audio` の
 * チャットメッセージとして送り、文字起こし結果は assistant メッセージの content として返る。
 * （DashScope は Whisper 形式の `/audio/transcriptions` エンドポイントを提供していない — 404 になる。）
 * キータームのバイアスは構造化コンテンツを持つ先頭の system メッセージに入れ、
 * 言語 / ITN は `asr_options` に入れる。
 *
 * 【補足】処理の流れ:
 * 1. サイズ上限チェック → 音声を base64 の data URL に変換。
 * 2. messages（system: キーターム、user: 音声）と asr_options（enable_itn = 逆テキスト正規化
 *    Inverse Text Normalization: 「いち」→「1」のような数字表記への変換）を組み立てる。
 * 3. redirect: 'manual' で POST する（リダイレクトで検査済みでない別ホストへ音声が送られるのを防ぐ）。
 *    3xx が返れば拒否する。
 * 4. エラー時は本文を伏せ字化して例外に含める。モデル非対応エラーは専用の案内メッセージにする。
 * 5. choices[0].message.content を取り出し、キーターム・エコーなら空文字を返す。
 */
async function transcribeViaQwenAsr(
  audio: RecordedVoiceAudio,
  voiceConfig: VoiceTranscriptionConfig,
  options: {
    language?: string;
    keytermsContext?: string;
    abortSignal?: AbortSignal;
    onEgress?: () => void;
  },
  fetchFn: typeof fetch,
): Promise<string> {
  if (audio.data.byteLength > MAX_AUDIO_BYTES) {
    throw new Error(
      'Recording is too long for transcription (max ~5 minutes / 10 MB). Try a shorter dictation.',
    );
  }
  const dataUrl = `data:${audio.mimeType};base64,${Buffer.from(audio.data).toString('base64')}`;

  const messages: unknown[] = [];
  if (options.keytermsContext) {
    messages.push({
      role: 'system',
      content: [{ type: 'text', text: options.keytermsContext }],
    });
  }
  messages.push({
    role: 'user',
    content: [
      {
        type: 'input_audio',
        input_audio: {
          data: dataUrl,
          format: inputAudioFormat(audio.mimeType),
        },
      },
    ],
  });

  const asrOptions: Record<string, unknown> = { enable_itn: true };
  if (options.language) {
    asrOptions['language'] = options.language;
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (voiceConfig.apiKey) {
    headers['Authorization'] = `Bearer ${voiceConfig.apiKey}`;
  }

  let response: Response;
  try {
    options.onEgress?.();
    response = await fetchFn(
      `${trimTrailingSlashes(voiceConfig.baseUrl)}/chat/completions`,
      {
        method: 'POST',
        headers,
        redirect: 'manual',
        body: JSON.stringify({
          model: voiceConfig.model,
          messages,
          asr_options: asrOptions,
        }),
        signal: transcriptionAbortSignal(options.abortSignal),
      },
    );
  } catch (error) {
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      throw new Error(
        `Voice transcription timed out after ${INFERENCE_TIMEOUT_MS / 1000}s. Check ASR service health and retry.`,
      );
    }
    throw error;
  }

  if (response.status >= 300 && response.status < 400) {
    throw new Error('Voice transcription request redirected.');
  }

  if (!response.ok) {
    let details = '';
    try {
      details = sanitizeVoiceErrorMessage(
        await response.text(),
        voiceConfig.apiKey,
      );
    } catch {
      details = '';
    }
    if (/model_not_supported|unsupported model/i.test(details)) {
      throw new Error(
        'This voice model cannot be used for batch transcription. Use qwen3-asr-flash for batch or choose a realtime voice model such as qwen3-asr-flash-realtime / fun-asr-realtime / paraformer-realtime-v2.',
      );
    }
    const suffix = details ? `: ${details}` : '';
    throw new Error(
      `Voice transcription request failed (${response.status} ${response.statusText})${suffix}`,
    );
  }

  const json = (await response.json()) as ChatCompletionResponse;
  const content = json.choices?.[0]?.message?.content;
  if (typeof content !== 'string') {
    throw new Error('Voice transcription response did not include text.');
  }
  const text = content.trim();
  // Drop the result if the model just echoed our keyterm bias back (happens on
  // non-speech audio) so the term list never gets inserted into the prompt.
  // モデルがキータームのバイアスをそのまま返しただけ（音声でない入力で起きる）の場合は結果を捨て、
  // 語リストがプロンプトに挿入されないようにする。
  if (isKeytermEcho(text, options.keytermsContext)) {
    return '';
  }
  return text;
}

// 【補足】バッチ方式の文字起こしの公開エントリポイント。
// 設定解決・検証 → ネットワーク安全性の検査（DNS 含む）→ 言語・キーターム準備 → 方式ごとに分岐。
// リアルタイム方式のモデルはここでは扱えないためエラーにする（呼び出し側がストリーミング経路を使う）。
// 呼び出し元: ui/hooks/use-prompt-voice-input.ts、services/voice-service.ts の transcribeWorkspaceVoiceAudio()、
// serve/voice/voice-ws.ts、acp-integration/session/Session.ts。
export async function transcribeVoiceAudio(
  audio: RecordedVoiceAudio,
  args: TranscribeVoiceAudioArgs,
): Promise<string> {
  const voiceConfig = resolveVoiceTranscriptionConfig(args);
  await assertVoiceBaseUrlNetworkAllowed(
    voiceConfig,
    args.lookupHost,
    args.abortSignal,
  );
  const fetchFn = args.fetchFn ?? fetch;
  const language = resolveLanguageCode(readVoiceLanguage(args.settings));
  const keytermsContext = buildKeytermsContext(args.settings);

  const transport = resolveVoiceTransport(voiceConfig.model);
  switch (transport) {
    case 'qwen-asr-chat':
      return transcribeViaQwenAsr(
        audio,
        voiceConfig,
        {
          language,
          keytermsContext,
          abortSignal: args.abortSignal,
          ...(args.onEgress ? { onEgress: args.onEgress } : {}),
        },
        fetchFn,
      );
    case 'qwen-asr-realtime':
    case 'dashscope-task-realtime':
      throw new Error(
        `Voice model '${voiceConfig.model}' requires streaming transcription.`,
      );
    case 'unsupported':
    default:
      throw new Error(
        `Voice model '${voiceConfig.model}' is not a supported transcription model.`,
      );
  }
}
