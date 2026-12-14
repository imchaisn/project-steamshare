/**
 * Order-level delivery status, derived from the per-game lines in order_games.
 *
 * WHY THIS EXISTS. Migration 0014 moved the delivery latch from
 * `orders.delivered_at` to `order_games.delivered_at`, so one game's failed
 * send cannot block the others. Nothing writes `orders.delivered_at` since:
 * `FACT-V` 2026-12-05, it is null on every order after 2026-09-07. Two readers
 * kept trusting it, silently:
 *   - lib/follow-up.ts never found a delivered order, so no buyer was asked to
 *     press Order Received or rate — the shop's main source of ratings;
 *   - lib/chat-sweep.ts told the chat AI every delivered order was
 *     "not delivered yet".
 * Read delivery from the game lines through this helper instead.
 *
 * SHORT ORDERS. This can only see lines that exist. Since 2026-12-08
 * fulfillOrder() writes a PLACEHOLDER line (account_game_id null, never
 * delivered) for every item it could not serve, so "any line undelivered"
 * holds a short order back. Before, unserved items left no line and a
 * buyer missing one game of two read as fully delivered here.
 */

export interface DeliveryLine {
  delivered_at: string | null;
  delivery_error: string | null;
}

export interface OrderDelivery {
  /**
   * When the LAST game line was delivered, if EVERY line was. Null when any
   * line is still undelivered — a buyer missing one game of three must not be
   * asked for a rating or told the order is complete.
   */
  deliveredAt: string | null;
  /** A line errored and has not since been delivered. */
  deliveryFailed: boolean;
}

export function orderDeliveryFromLines(lines: DeliveryLine[]): OrderDelivery {
  if (lines.length === 0) return { deliveredAt: null, deliveryFailed: false };

  const deliveryFailed = lines.some((l) => !l.delivered_at && Boolean(l.delivery_error));
  if (lines.some((l) => !l.delivered_at)) return { deliveredAt: null, deliveryFailed };

  let latest = lines[0].delivered_at as string;
  for (const l of lines) {
    if (new Date(l.delivered_at as string).getTime() > new Date(latest).getTime()) {
      latest = l.delivered_at as string;
    }
  }
  return { deliveredAt: latest, deliveryFailed: false };
}

/** Group order_games rows by order id and derive each order's delivery. */
export function deliveryByOrderId(
  rows: Array<DeliveryLine & { order_id: string }>,
): Map<string, OrderDelivery> {
  const grouped = new Map<string, DeliveryLine[]>();
  for (const r of rows) {
    const list = grouped.get(r.order_id) ?? [];
    list.push(r);
    grouped.set(r.order_id, list);
  }
  const out = new Map<string, OrderDelivery>();
  for (const [id, lines] of grouped) out.set(id, orderDeliveryFromLines(lines));
  return out;
}
