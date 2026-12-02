// 【補足】このファイルの役割: 設定画面（SettingsMessage.tsx）に表示される「ローカルコントロール」カード。
// 同一 LAN 上の別端末（スマートフォン等）からデーモンに接続できるようにする機能の有効化/無効化、
// 待ち受けアドレス（LAN 候補）の選択、ペアリング URL と QR コードの表示を行う。
// - REST 呼び出しは ../local-control-api.ts の requestLocalControl()（GET /workspace/local-control、
//   POST .../enable・.../disable）。
// - 難所はアドレス選択の状態管理: デーモン起動時の `--local-control-address` による「許可（grant）」を
//   UI が勝手に別アドレスを名指しして取り消さないよう、reconcileRetained() / reconcileSelection() で
//   「どのアドレスを表示し、enable 時に address として送るか」を毎回再計算する（#14136, #14140）。
import { useEffect, useRef, useState } from 'react';
import { CopyIcon, WifiIcon } from 'lucide-react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { useDaemonAvailability } from '../../daemon/availability-context.js';
import { isDaemonUnavailableError } from '../../daemon/availability.js';
import { useI18n } from '../../i18n';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Spinner } from '../ui/spinner';
import {
  LocalControlRequestError,
  requestLocalControl,
  type LanCandidate,
  type LocalControlStatus,
} from '../local-control-api';

// 【補足】ペアリング後に別端末で開くページのパス＋クエリ。現在の URL から接続先デーモン（daemon）と
// 認証トークン（token）のクエリを除いたもの。トークンを URL に含めて他端末へ渡さないためと思われる【推測】。
function getLocalControlTarget(): string {
  const url = new URL(window.location.href);
  url.searchParams.delete('daemon');
  url.searchParams.delete('token');
  return `${url.pathname}${url.search}`;
}

// 【補足】「保持している選択」。デーモンが実際に使った/許可したアドレスを、候補リストとは別に覚えておく。
interface RetainedSelection {
  candidate: LanCandidate;
  /**
   * The daemon granted this address from `--local-control-address`. Such an
   * address is never an automatic candidate by construction, so its absence
   * from a fresh candidate list says nothing about staleness.
   *
   * 日本語
   * デーモンが `--local-control-address` でこのアドレスを許可済みであること。そのようなアドレスは
   * 構造上決して自動候補にはならないため、新しい候補リストに無いことは「古くなった」証拠にならない。
   */
  granted: boolean;
}

interface SelectionState {
  /** The address shown as selected in the picker. （ピッカーで選択中として表示するアドレス） */
  selected: string;
  /**
   * Whether `selected` must be posted as `address`: a retained address an
   * address-less enable would not resolve to, or any selection while several
   * candidates make an address-less enable ambiguous. Recomputed on every
   * status update so a selection that becomes unambiguous goes out
   * address-less — the daemon reads a named address as the operator's later
   * choice and revokes the daemon-start grant (#14140).
   *
   * 日本語
   * `selected` を `address` として送信する必要があるか。必要なのは、アドレス無しの enable では
   * 解決されない保持アドレスの場合か、候補が複数あってアドレス無しの enable が曖昧になる場合の選択。
   * ステータス更新のたびに再計算するので、曖昧でなくなった選択はアドレス無しで送られる。
   * デーモンは名指しされたアドレスを運用者の後からの選択とみなし、デーモン起動時の許可（grant）を
   * 取り消してしまうためである（#14140）。
   */
  named: boolean;
  /**
   * The address the daemon last committed to — reported by an active status,
   * or vouched for by the daemon's grant (`grantedAddress` /
   * `explicitCandidate`). Kept out of `interfaces` (the automatic-candidate
   * list) so a Disable→Enable round trip re-posts the operator's pick instead
   * of silently falling back to an automatic candidate (#14136).
   *
   * 日本語
   * デーモンが最後に確定したアドレス。有効（active）なステータスが報告したもの、またはデーモンの
   * 許可（`grantedAddress` / `explicitCandidate`）が保証するもの。`interfaces`（自動候補リスト）とは
   * 分けて持つことで、無効化→有効化の往復で自動候補へ黙ってフォールバックせず、運用者の選択を
   * 再送できるようにする（#14136）。
   */
  retained: RetainedSelection | undefined;
}

// An address-less enable resolves to a retained pick only when the automatic
// candidate list is exactly that one address. Naming it then is unnecessary,
// and naming any other address is the operator's later choice, which ends the
// daemon-start grant (#14140).
//
// 日本語
// アドレス無しの enable が保持中の選択に解決されるのは、自動候補リストがちょうどそのアドレス 1 件
// だけのときに限る。その場合は名指しは不要であり、それ以外のアドレスを名指しすると運用者の後からの
// 選択とみなされ、デーモン起動時の許可が終了してしまう（#14140）。
function autoResolves(
  interfaces: LanCandidate[] | undefined,
  retained: RetainedSelection,
): boolean {
  return (
    interfaces?.length === 1 &&
    interfaces[0]!.address === retained.candidate.address
  );
}

// Re-run on every status update, not just mount: enable/disable responses
// carry a fresh candidate list, and the selector only renders with 2+
// candidates — so a selection that outlived a network change (same adapter,
// new DHCP address) would otherwise be silently re-sent with no way to fix it.
//
// 日本語
// マウント時だけでなくステータス更新のたびに再実行する。enable/disable の応答には新しい候補リストが
// 付いており、セレクターは候補が 2 件以上のときしか描画されない。そのためネットワーク変更（同じアダプタで
// DHCP アドレスが変わった等）後も残った選択は、直す手段もないまま黙って再送されてしまうからである。
// 【補足】判定の優先順位:
//   1. 候補リスト無し → 選択は据え置き、retained だけ更新。
//   2. 現在の選択 = 保持アドレス → それを維持。自動解決されない場合だけ named。
//   3. 現在の選択が候補内にある（ただし候補複数で、許可済み retained と異なる自動選択は除く）→ 維持。
//   4. retained があればそれを選択。
//   5. 候補 1 件ならそれを自動選択（named=false）。それ以外は未選択。
function reconcileSelection(
  interfaces: LanCandidate[] | undefined,
  current: SelectionState,
  retained: RetainedSelection | undefined,
): SelectionState {
  if (!interfaces) return { ...current, retained };
  if (retained && current.selected === retained.candidate.address) {
    return {
      ...current,
      named: !autoResolves(interfaces, retained),
      retained,
    };
  }
  if (
    current.selected &&
    interfaces.some((c) => c.address === current.selected) &&
    // With 2+ candidates an address-less enable is ambiguous, but naming the
    // auto-filled fallback would revoke the standing grant. Hand the choice
    // back to the retained grant below instead (#14140).
    // 候補が 2 件以上だとアドレス無しの enable は曖昧になるが、自動で埋めた代替候補を名指しすると
    // 現在有効な許可が取り消されてしまう。代わりに下の保持中の許可に選択を委ねる（#14140）。
    !(
      interfaces.length > 1 &&
      retained?.granted &&
      retained.candidate.address !== current.selected
    )
  ) {
    // Two or more candidates make an address-less enable ambiguous, so the
    // displayed auto-fill must be posted by name — clicking the row already
    // shown fires no change event, leaving that click as the only way out.
    // 候補が 2 件以上だとアドレス無しの enable は曖昧なので、表示中の自動選択は名指しで送る必要がある。
    // 既に表示されている行をクリックしても change イベントは発火しないため、
    // そのクリックが唯一の手段になってしまう（だからここで named にしておく）。
    return {
      ...current,
      named: interfaces.length > 1,
      retained,
    };
  }
  // The committed pick outranks the single-candidate auto-fill: it is the
  // address the operator (or the daemon's grant) actually chose.
  // 確定済みの選択は、候補 1 件の自動選択より優先する。運用者（またはデーモンの許可）が実際に選んだ
  // アドレスだからである。
  if (retained) {
    return {
      selected: retained.candidate.address,
      named: !autoResolves(interfaces, retained),
      retained,
    };
  }
  // A lone candidate is a fallback the daemon may pick for us, not a named
  // choice: posting it as one would supersede the daemon-start grant.
  // 候補が 1 件だけなら、それはデーモンが代わりに選んでくれる代替であって名指しの選択ではない。
  // 名指しとして送ると、デーモン起動時の許可を上書きしてしまう。
  if (interfaces.length === 1) {
    return { selected: interfaces[0]!.address, named: false, retained };
  }
  return { selected: '', named: false, retained };
}

// 【補足】デーモンの最新ステータス next から「保持すべきアドレス（retained）」を更新する。
// 優先順位: 現在待ち受け中のアドレス > explicitCandidate > grantedAddress > 既存の retained
// （ただし自動候補由来で、候補リストから消えたものは古いとみなして破棄）。
function reconcileRetained(
  retained: RetainedSelection | undefined,
  next: LocalControlStatus,
): RetainedSelection | undefined {
  // What the daemon is serving right now is the strongest truth. `granted`
  // reads provenance (`grantedAddress`), not the liveness probe: the host can
  // stop holding a granted address while the listener stays bound to it.
  // デーモンが今まさに提供しているものが最も確かな事実である。`granted` は生存確認ではなく出自
  // （`grantedAddress`）で判定する。リスナーがバインドしたまま、ホストが許可済みアドレスを
  // 保持しなくなることがあるからである。
  if (next.active && next.address) {
    return {
      candidate: {
        interfaceName: next.interfaceName ?? '',
        address: next.address,
      },
      granted:
        next.grantedAddress === next.address ||
        next.explicitCandidate?.address === next.address,
    };
  }
  // The daemon vouches for its CLI-granted address only while the host still
  // holds it.
  // デーモンが CLI で許可したアドレスを保証するのは、ホストがまだそのアドレスを持っている間だけ。
  if (next.explicitCandidate) {
    return { candidate: next.explicitCandidate, granted: true };
  }
  // The grant outlives the host holding the address, so a card mounted after
  // a VPN drop still offers it instead of auto-filling a candidate the
  // operator explicitly avoided.
  // 許可はホストがアドレスを失った後も残る。そのため VPN 切断後にマウントされたカードでも、運用者が
  // 意図的に避けた候補を自動選択するのではなく、許可済みアドレスを提示し続ける。
  if (next.grantedAddress) {
    return {
      candidate: { interfaceName: '', address: next.grantedAddress },
      granted: true,
    };
  }
  // A non-empty candidate list that no longer contains a retained automatic
  // pick proves it stale (same adapter, new DHCP address) — drop it so the
  // picker recovers. A granted pick is never in that list, and an empty or
  // absent list proves nothing at all.
  // 空でない候補リストに、保持中の自動選択が含まれなくなっていれば、それは古い（同じアダプタで DHCP
  // アドレスが変わった等）証拠なので破棄し、ピッカーを回復させる。許可済みの選択は元々このリストに
  // 含まれず、空や欠落したリストは何の証拠にもならない。
  if (
    retained &&
    !retained.granted &&
    next.interfaces &&
    next.interfaces.length > 0 &&
    !next.interfaces.some((c) => c.address === retained.candidate.address)
  ) {
    return undefined;
  }
  return retained;
}

export function LocalControlSettingsCard() {
  const { t } = useI18n();
  // 【補足】翻訳関数 t を ref に入れておくのは、useEffect の依存配列に t を入れずに最新の t を
  // 使うため（言語切り替えだけで再取得が走らないようにする）。
  const translateRef = useRef(t);
  translateRef.current = t;
  const { baseUrl, token, client } = useWorkspace();
  const available = useDaemonAvailability() === 'available';
  const [status, setStatus] = useState<LocalControlStatus>();
  const [selection, setSelection] = useState<SelectionState>({
    selected: '',
    named: false,
    retained: undefined,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // 【補足】デーモンが利用可能になったとき・接続先が変わったときに現在の状態を GET で取得する。
  // `ignore` フラグはクリーンアップ後（アンマウント・依存変化後）に届いた古い応答を捨てるための定石。
  useEffect(() => {
    if (!available) return;
    let ignore = false;
    // A re-run after a failed fetch must not keep rendering the stale
    // error next to fresh status; `toggle()` is the other clearing path.
    // 取得失敗後の再実行で、古いエラーを新しいステータスの横に表示し続けてはならない。
    // エラーを消すもう一つの経路は `toggle()`。
    setError('');
    requestLocalControl(
      baseUrl,
      token,
      'GET',
      '/workspace/local-control',
      undefined,
      client,
    )
      .then((next) => {
        if (ignore) return;
        setStatus(next);
        setSelection((prev) => {
          const retained = reconcileRetained(prev.retained, next);
          return reconcileSelection(next.interfaces, prev, retained);
        });
      })
      .catch((failure: unknown) => {
        if (!ignore) {
          setError(
            isDaemonUnavailableError(failure)
              ? translateRef.current('daemon.connection.unavailable')
              : failure instanceof Error
                ? failure.message
                : String(failure),
          );
        }
      });
    return () => {
      ignore = true;
    };
  }, [available, baseUrl, token, client]);

  // 【補足】有効/無効ボタンの処理。active なら disable、そうでなければ enable を POST する。
  // 成功時は応答でステータスと選択を再計算し、失敗時はエラー表示＋（409 なら）候補リストで回復を試みる。
  const toggle = async () => {
    if (!status || !available) return;
    setBusy(true);
    setError('');
    // Only a named choice is posted as `address`; a single-candidate
    // auto-fill goes out address-less so it cannot revoke the daemon-start
    // grant (#14140). Captured before the request: the 409 recovery below
    // needs to know whether the refused address was the retained pick.
    // `address` として送るのは名指しの選択だけ。候補 1 件の自動選択はアドレス無しで送り、デーモン起動時の
    // 許可を取り消さないようにする（#14140）。リクエスト前に確定させておくのは、下の 409 回復処理で
    // 拒否されたアドレスが保持中の選択だったかを知る必要があるため。
    const postedAddress =
      !status.active && selection.named
        ? selection.selected || undefined
        : undefined;
    try {
      const path = status.active
        ? '/workspace/local-control/disable'
        : '/workspace/local-control/enable';
      const body = status.active
        ? undefined
        : {
            address: postedAddress,
            target: getLocalControlTarget(),
          };
      const next = await requestLocalControl(
        baseUrl,
        token,
        'POST',
        path,
        body,
        client,
      );
      setStatus(next);
      setSelection((prev) => {
        const retained = reconcileRetained(prev.retained, next);
        return reconcileSelection(next.interfaces, prev, retained);
      });
    } catch (failure) {
      setError(
        isDaemonUnavailableError(failure)
          ? translateRef.current('daemon.connection.unavailable')
          : failure instanceof Error
            ? failure.message
            : String(failure),
      );
      // The enable route attaches the fresh candidate list to 409s; reconcile
      // from it so a selection that outlived a network change can recover
      // without a page remount.
      // enable ルートは 409 応答に最新の候補リストを付けて返す。それで選択を再計算し、ネットワーク変更後も
      // 残った選択をページの再マウント無しで回復できるようにする。
      const recovered =
        failure instanceof LocalControlRequestError
          ? failure.payload?.interfaces
          : undefined;
      if (recovered) {
        setStatus((prev) => (prev ? { ...prev, interfaces: recovered } : prev));
        setSelection((prev) => {
          const refusedPick =
            prev.retained && postedAddress === prev.retained.candidate.address
              ? prev.retained
              : undefined;
          if (!refusedPick) {
            return reconcileSelection(recovered, prev, prev.retained);
          }
          // The daemon just refused the retained pick itself — it is gone
          // (stale DHCP, departed VPN) — so stop selecting it. A refused CLI
          // grant is still the address the daemon keeps, though: keeping it
          // as provenance stops a later ambiguous enable from naming the
          // card's own auto-fill and revoking the grant (#14140).
          // デーモンが保持中の選択そのものを拒否した — つまりそのアドレスはもう無い（古い DHCP、切れた VPN）—
          // ので選択をやめる。ただし拒否されたのが CLI の許可なら、それはデーモンが保持し続けるアドレスである。
          // 出自として残しておくことで、後の曖昧な enable がカード自身の自動選択を名指しして許可を
          // 取り消すのを防ぐ（#14140）。
          const next = reconcileSelection(recovered, prev, undefined);
          return refusedPick.granted
            ? { ...next, retained: refusedPick }
            : next;
        });
      }
    } finally {
      setBusy(false);
    }
  };

  // 【補足】retainedExtra: 保持中アドレスが自動候補リストに無い場合に、セレクターへ追加表示する行。
  const candidates = status?.interfaces ?? [];
  const retainedExtra =
    selection.retained &&
    !candidates.some((c) => c.address === selection.retained!.candidate.address)
      ? selection.retained.candidate
      : undefined;
  // The retained explicit pick renders as its own row, so a card holding one
  // still offers (and pre-selects) it even with zero automatic candidates.
  // 保持中の明示的な選択は独立した行として描画されるので、自動候補が 0 件でもそれを提示（かつ事前選択）できる。
  const needsSelection = retainedExtra !== undefined || candidates.length > 1;

  // 【補足】描画内容: タイトルと On/Off バッジ → （無効時かつ選択が必要なら）アドレスのセレクター →
  // （有効時）QR コード・URL・コピーボタン・暗号化/スリープ抑止の状態 → URL が伏せられた旨 → エラー → 切替ボタン。
  // 選択が必要なのに未選択なら切替ボタンは無効化される。
  return (
    <div
      className="flex flex-col gap-4 px-5 py-4 max-md:px-4"
      aria-live="polite"
    >
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2 font-medium">
            <WifiIcon className="size-4" aria-hidden="true" />
            {t('settings.localControl.title')}
            <Badge variant={status?.active ? 'default' : 'secondary'}>
              {status?.active
                ? t('settings.localControl.on')
                : t('settings.localControl.off')}
            </Badge>
          </div>
          <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
            {t('settings.localControl.description')}
          </p>
        </div>
        {!status && !error && <Spinner />}
      </div>

      {!status?.active && needsSelection && (
        <Select
          value={selection.selected}
          onValueChange={(value) =>
            setSelection((prev) => ({ ...prev, selected: value, named: true }))
          }
        >
          <SelectTrigger
            className="w-full max-w-sm"
            aria-label={t('settings.localControl.network')}
          >
            <SelectValue
              placeholder={t('settings.localControl.selectNetwork')}
            />
          </SelectTrigger>
          <SelectContent>
            {candidates.map((network) => (
              <SelectItem key={network.address} value={network.address}>
                {network.interfaceName} · {network.address}
              </SelectItem>
            ))}
            {retainedExtra && (
              <SelectItem
                key={retainedExtra.address}
                value={retainedExtra.address}
              >
                {retainedExtra.interfaceName
                  ? `${retainedExtra.interfaceName} · `
                  : ''}
                {retainedExtra.address} (
                {t('settings.localControl.explicitPick')})
              </SelectItem>
            )}
          </SelectContent>
        </Select>
      )}

      {status?.active && status.url && (
        <div className="flex flex-wrap items-center gap-4">
          {status.qrText && (
            <pre
              aria-label={t('settings.localControl.qr')}
              className="w-fit overflow-hidden rounded-lg bg-white p-3 font-mono text-[7px] leading-[7px] tracking-normal text-black select-none"
            >
              {status.qrText}
            </pre>
          )}
          <div className="min-w-0 flex-1 space-y-2">
            <div className="break-all rounded-md bg-muted px-3 py-2 font-mono text-xs">
              {status.url}
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                void writeClipboardText(status.url!).catch(
                  warnClipboardWriteFailure,
                )
              }
            >
              <CopyIcon aria-hidden="true" />
              {t('common.copy')}
            </Button>
            <p className="text-xs text-muted-foreground">
              {status.encrypted
                ? t('settings.localControl.encrypted')
                : t('settings.localControl.unencrypted')}{' '}
              ·{' '}
              {status.sleepInhibited
                ? t('settings.localControl.awake')
                : t('settings.localControl.maySleep')}
            </p>
          </div>
        </div>
      )}

      {status?.active && !status.url && status.urlRedacted && (
        <p className="max-w-3xl text-sm text-muted-foreground">
          {t('settings.localControl.urlRedacted')}
        </p>
      )}

      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}

      <Button
        type="button"
        variant={status?.active ? 'destructive' : 'default'}
        className="w-fit"
        disabled={
          !available ||
          busy ||
          !status ||
          (!status.active && needsSelection && !selection.selected)
        }
        onClick={toggle}
      >
        {busy && <Spinner />}
        {status?.active
          ? t('settings.localControl.disable')
          : t('settings.localControl.enable')}
      </Button>
    </div>
  );
}
