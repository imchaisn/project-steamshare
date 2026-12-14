"use client";

import { useEffect, useState } from "react";

/**
 * The "Gift cards" section of /admin: UnpackCard gift codes sold through the
 * Shopee shop (migration 0017, lib/giftcard-orders.ts).
 *
 * What it shows, and where each piece comes from:
 *   - the order, its lines (coins x quantity), delivered / shipped / errors:
 *     OUR database (GET /api/admin/giftcards).
 *   - per-code status (last 4, unused / redeemed / void, who redeemed it and
 *     when): UnpackCard, live, one order at a time (GET .../status). No plain
 *     code is stored here, so no code can be shown here either.
 *
 * Two buttons, both with a confirm:
 *   - Resend: only while the chat message has NOT gone out (delivered_at is
 *     null). Re-issuing returns the same codes.
 *   - Void unused codes: do this BEFORE refunding. The answer lists any code
 *     already redeemed and by whom, which is the evidence for refusing a refund
 *     on it and for Shopee if the buyer disputes.
 */

interface GiftcardLine {
  line: string;
  coins: number;
  quantity: number;
  codes_issued_at: string | null;
  issue_error: string | null;
}

interface GiftcardOrder {
  order_sn: string;
  delivered_at: string | null;
  delivery_attempts: number;
  delivery_error: string | null;
  shipped_at: string | null;
  ship_attempts: number;
  ship_error: string | null;
  voided_at: string | null;
  created_at: string;
  lines: GiftcardLine[];
}

interface CodeStatus {
  line: string;
  unit: number;
  last4: string;
  coins: number;
  status: "unused" | "redeemed" | "void";
  redeemedAt: string | null;
  player: string | null;
}

interface StatusState {
  loading: boolean;
  codes?: CodeStatus[];
  error?: string;
}

interface RedeemedEvidence {
  line: string;
  unit: number;
  last4: string;
  coins: number;
  redeemedAt: string | null;
  player: string | null;
}

/** How many of the newest orders have their codes checked without a click. */
const AUTO_CHECK = 10;

const STATUS_STYLE: Record<CodeStatus["status"], string> = {
  unused: "bg-sky-500/15 text-sky-300",
  redeemed: "bg-emerald-500/15 text-emerald-300",
  void: "bg-zinc-500/20 text-zinc-300",
};

function when(value: string | null): string {
  return value ? new Date(value).toLocaleString() : "";
}

export function GiftcardsSection() {
  const [orders, setOrders] = useState<GiftcardOrder[]>([]);
  const [enabled, setEnabled] = useState(false);
  const [keyConfigured, setKeyConfigured] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [statuses, setStatuses] = useState<Record<string, StatusState>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [evidence, setEvidence] = useState<Record<string, RedeemedEvidence[]>>({});
  const [busy, setBusy] = useState<string | null>(null);

  async function load() {
    setLoadError(null);
    try {
      const res = await fetch("/api/admin/giftcards");
      const body = (await res.json()) as {
        orders?: GiftcardOrder[];
        enabled?: boolean;
        keyConfigured?: boolean;
        error?: string;
        hint?: string;
      };
      if (!res.ok) {
        setLoadError([body.error, body.hint].filter(Boolean).join(" — ") || `HTTP ${res.status}`);
        setOrders([]);
      } else {
        setOrders(body.orders ?? []);
        setEnabled(Boolean(body.enabled));
        setKeyConfigured(Boolean(body.keyConfigured));
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
    setLoaded(true);
  }

  async function checkCodes(orderSn: string) {
    setStatuses((s) => ({ ...s, [orderSn]: { loading: true } }));
    try {
      const res = await fetch(`/api/admin/giftcards/status?order=${encodeURIComponent(orderSn)}`);
      const body = (await res.json()) as { ok?: boolean; codes?: CodeStatus[]; error?: string };
      setStatuses((s) => ({
        ...s,
        [orderSn]:
          res.ok && body.ok
            ? { loading: false, codes: body.codes ?? [] }
            : { loading: false, error: body.error ?? `HTTP ${res.status}` },
      }));
    } catch (err) {
      setStatuses((s) => ({
        ...s,
        [orderSn]: { loading: false, error: err instanceof Error ? err.message : String(err) },
      }));
    }
  }

  async function resend(orderSn: string) {
    if (
      !window.confirm(
        `Resend the gift codes for ${orderSn} to the buyer in Shopee chat?\n\n` +
          `The buyer gets the same codes as before, never a new set.`,
      )
    ) {
      return;
    }
    setBusy(orderSn);
    try {
      const res = await fetch("/api/admin/giftcards/resend", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderSn }),
      });
      const body = (await res.json()) as { message?: string; error?: string };
      setNotes((n) => ({ ...n, [orderSn]: res.ok ? (body.message ?? "Sent.") : (body.error ?? `HTTP ${res.status}`) }));
    } catch (err) {
      setNotes((n) => ({ ...n, [orderSn]: err instanceof Error ? err.message : String(err) }));
    }
    setBusy(null);
    await load();
    await checkCodes(orderSn);
  }

  async function voidUnused(orderSn: string) {
    if (
      !window.confirm(
        `Void every UNUSED gift code of ${orderSn}?\n\n` +
          `Do this before refunding. Codes already redeemed cannot be voided; they will be listed so you ` +
          `can refuse a refund on them.`,
      )
    ) {
      return;
    }
    setBusy(orderSn);
    try {
      const res = await fetch("/api/admin/giftcards/void", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderSn }),
      });
      const body = (await res.json()) as { voided?: number; redeemed?: RedeemedEvidence[]; error?: string };
      if (res.ok) {
        const used = body.redeemed ?? [];
        setEvidence((e) => ({ ...e, [orderSn]: used }));
        setNotes((n) => ({
          ...n,
          [orderSn]:
            `Voided ${body.voided ?? 0} unused code(s). ` +
            (used.length > 0
              ? `${used.length} were already redeemed: do NOT refund those (listed below).`
              : "None had been redeemed: safe to refund."),
        }));
      } else {
        setNotes((n) => ({ ...n, [orderSn]: body.error ?? `HTTP ${res.status}` }));
      }
    } catch (err) {
      setNotes((n) => ({ ...n, [orderSn]: err instanceof Error ? err.message : String(err) }));
    }
    setBusy(null);
    await load();
    await checkCodes(orderSn);
  }

  useEffect(() => {
    load();
  }, []);

  // The newest orders get their codes checked once the list is in, one at a
  // time so a slow UnpackCard cannot be hit with a burst. Older ones have a
  // button. Re-runs only for orders not yet checked.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      for (const o of orders.slice(0, AUTO_CHECK)) {
        if (cancelled) return;
        if (statuses[o.order_sn]) continue;
        await checkCodes(o.order_sn);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orders]);

  return (
    <section className="space-y-3">
      <div className="flex items-center gap-3">
        <h2 className="text-lg font-medium">Gift cards (UnpackCard)</h2>
        <button
          type="button"
          className="rounded border border-line px-2 py-0.5 text-xs"
          onClick={() => load()}
        >
          Refresh
        </button>
      </div>

      {loaded && !enabled && !loadError && (
        <p className="rounded border border-amber-500 bg-amber-500/10 p-3 text-sm">
          <strong>Gift cards are OFF.</strong> The webhook is not selling them and Resend is disabled.
          Set <code>SHOPEE_GIFTCARDS=true</code> in Vercel production <em>and redeploy</em> (Vercel bakes
          env vars into a deployment). Checking codes and voiding still work.
        </p>
      )}
      {loaded && enabled && !keyConfigured && (
        <p className="rounded border border-red-500 bg-red-500/10 p-3 text-sm">
          <strong>UNPACKCARD_GIFT_SELLER_KEY is not set.</strong> No code can be issued, so every gift-card
          order will fail until it is.
        </p>
      )}
      {loadError && (
        <p className="rounded border border-red-500 bg-red-500/10 p-3 text-sm">{loadError}</p>
      )}

      <table className="w-full text-sm border border-line">
        <thead>
          <tr className="text-left border-b border-line">
            <th className="p-2">Order</th>
            <th className="p-2">Cards</th>
            <th className="p-2">Message</th>
            <th className="p-2">Shipped</th>
            <th className="p-2">Codes (from UnpackCard)</th>
            <th className="p-2">Actions</th>
          </tr>
        </thead>
        <tbody>
          {orders.map((o) => {
            const st = statuses[o.order_sn];
            const lineErrors = o.lines.filter((l) => l.issue_error);
            const canResend = o.delivered_at === null && o.voided_at === null;
            return (
              <tr key={o.order_sn} className="border-b border-line-dim align-top">
                <td className="p-2">
                  <div className="font-mono text-xs">{o.order_sn}</div>
                  <div className="text-xs opacity-70">{when(o.created_at)}</div>
                  {o.voided_at && <div className="text-xs text-zinc-300">Voided {when(o.voided_at)}</div>}
                </td>
                <td className="p-2">
                  {o.lines.map((l) => (
                    <div key={l.line} className="text-xs">
                      {l.quantity} × {l.coins.toLocaleString()} coins{" "}
                      <span className="font-mono opacity-60">{l.line}</span>
                    </div>
                  ))}
                  {lineErrors.map((l) => (
                    <div key={l.line} className="text-xs text-red-300">
                      Issue failed ({l.line}): {l.issue_error}
                    </div>
                  ))}
                </td>
                <td className="p-2 text-xs">
                  {o.delivered_at ? (
                    <div>Sent {when(o.delivered_at)}</div>
                  ) : (
                    <div className="text-red-300">NOT sent</div>
                  )}
                  {o.delivery_attempts > 0 && <div className="opacity-70">attempts: {o.delivery_attempts}</div>}
                  {o.delivery_error && <div className="text-red-300">{o.delivery_error}</div>}
                </td>
                <td className="p-2 text-xs">
                  {o.shipped_at ? <div>{when(o.shipped_at)}</div> : <div className="opacity-70">—</div>}
                  {o.ship_error && <div className="text-red-300">{o.ship_error}</div>}
                </td>
                <td className="p-2 text-xs">
                  {!st && (
                    <button
                      type="button"
                      className="rounded border border-line px-2 py-0.5"
                      onClick={() => checkCodes(o.order_sn)}
                    >
                      Check codes
                    </button>
                  )}
                  {st?.loading && <span className="opacity-70">Checking…</span>}
                  {st?.error && (
                    <div className="space-y-1">
                      <div className="text-red-300">{st.error}</div>
                      <button
                        type="button"
                        className="rounded border border-line px-2 py-0.5"
                        onClick={() => checkCodes(o.order_sn)}
                      >
                        Retry
                      </button>
                    </div>
                  )}
                  {st?.codes && st.codes.length === 0 && <span className="opacity-70">No codes issued yet.</span>}
                  {st?.codes?.map((c) => (
                    <div key={`${c.line}-${c.unit}`} className="flex flex-wrap items-center gap-2 py-0.5">
                      <span className="font-mono">UNPK-••••-••••-{c.last4}</span>
                      <span>{c.coins.toLocaleString()}</span>
                      <span className={`rounded px-1.5 py-0.5 ${STATUS_STYLE[c.status]}`}>{c.status}</span>
                      {c.status === "redeemed" && (
                        <span>
                          by <strong>{c.player ?? "unknown"}</strong> {when(c.redeemedAt)}
                        </span>
                      )}
                    </div>
                  ))}
                </td>
                <td className="p-2 text-xs space-y-1">
                  <div className="flex flex-wrap gap-1">
                    <button
                      type="button"
                      disabled={!canResend || busy === o.order_sn || !enabled}
                      title={
                        !enabled
                          ? "Gift cards are switched off"
                          : o.voided_at
                            ? "Codes were voided"
                            : o.delivered_at
                              ? "Already sent: Resend is only for orders whose message did not go out"
                              : "Send the codes to the buyer again"
                      }
                      className="rounded border border-line px-2 py-0.5 disabled:opacity-40"
                      onClick={() => resend(o.order_sn)}
                    >
                      Resend
                    </button>
                    <button
                      type="button"
                      disabled={busy === o.order_sn}
                      className="rounded border border-line px-2 py-0.5 disabled:opacity-40"
                      onClick={() => voidUnused(o.order_sn)}
                    >
                      Void unused codes
                    </button>
                  </div>
                  {notes[o.order_sn] && <div>{notes[o.order_sn]}</div>}
                  {(evidence[o.order_sn] ?? []).map((r) => (
                    <div key={`${r.line}-${r.unit}`} className="text-amber-300">
                      Already redeemed: …{r.last4} ({r.coins.toLocaleString()} coins) by{" "}
                      <strong>{r.player ?? "unknown"}</strong> {when(r.redeemedAt)}
                    </div>
                  ))}
                </td>
              </tr>
            );
          })}
          {loaded && orders.length === 0 && !loadError && (
            <tr>
              <td className="p-2 text-xs opacity-70" colSpan={6}>
                No gift-card orders yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}
