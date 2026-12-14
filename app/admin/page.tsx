"use client";

import { useEffect, useState } from "react";
import { Logo } from "@/components/Logo";
import { AlertIcon, KeyIcon } from "@/components/Icons";
import { GiftcardsSection } from "@/components/GiftcardsSection";
import styles from "./admin.module.css";

interface Account {
  id: string;
  username: string;
  status: string;
  recovery_email: string | null;
  created_at: string;
  code_source: string | null;
  supplier_site: string | null;
  supplier_order_id: string | null;
}

/** Credentials pulled on demand for one account, never held in the list. */
interface RevealedAccount {
  username: string;
  password: string;
  supplierSite: string | null;
  supplierOrderId: string | null;
}

interface Game {
  id: string;
  title: string;
  steam_app_id: string;
}

interface AccountGame {
  id: string;
  account_id: string;
  game_id: string;
  /** Verified orders currently pointing at this account+game link. */
  buyers?: number;
}

interface Order {
  id: string;
  shopee_order_id: string;
  shopee_buyer_id: string;
  account_game_id: string;
  verified: boolean;
  created_at: string;
  /** The other website this order is connected to, and its order id there. */
  supplier_site: string | null;
  supplier_order_id: string | null;
}

interface CodeAccessLog {
  id: string;
  order_id: string | null;
  ip: string | null;
  created_at: string;
}

const ACCOUNT_STATUSES = ["active", "banned", "recovering"] as const;

/**
 * Kept in step with SUPPLIER_SITES in lib/code-source/types.ts. A site with no
 * adapter there could never have its codes fetched, so it must not be
 * selectable here.
 */
const SUPPLIER_SITES = ["cyberspace.cyou", "gamersfantasy.my"] as const;

/** One order on another of our sites, rolled up from the redemption ledger. */
interface SupplierOrderUsage {
  supplierSite: string;
  supplierOrderId: string;
  spent: number;
  lastOutcome: string;
  lastFetchedAt: string;
  lastChangedAt: string | null;
  exhausted: boolean;
}

/* ---- Visual vocabulary (2026-12-08 restyle) -------------------------------
   The buyer site's framed plates, pill buttons and inset fields
   (app/globals.css), tuned denser for a working panel. Inputs stay at 16px on
   phones: anything smaller makes iOS Safari zoom the page on focus. */

const FIELD = "field min-h-11 rounded-xl px-3.5 py-2 font-sans text-base tracking-normal";
const FIELD_MONO = "field min-h-11 rounded-xl px-3.5 py-2 text-base tracking-normal";
const CELL_FIELD =
  "field min-h-9 w-auto rounded-lg px-2.5 py-1.5 font-sans text-base tracking-normal sm:text-sm";
const CELL_FIELD_MONO =
  "field min-h-9 rounded-lg px-2.5 py-1.5 text-base tracking-normal sm:text-[0.8125rem]";
const BTN_PRIMARY = "btn btn-primary btn-primary--plain min-h-11 text-sm";
const BTN_SMALL = "btn btn-ghost min-h-9 gap-1.5 px-3.5 text-xs";
const LABEL = "mb-1.5 block text-xs font-medium text-ink-dim";
const WARN = "text-[#ffc970]";

const SECTIONS = [
  { id: "accounts", label: "Accounts" },
  { id: "games", label: "Games" },
  { id: "links", label: "Links" },
  { id: "redemptions", label: "Redemptions" },
  { id: "orders", label: "Orders" },
  { id: "giftcards", label: "Gift cards" },
  { id: "access-log", label: "Access log" },
] as const;

const STATUS_DOT: Record<string, string> = {
  active: "bg-good",
  banned: "bg-bad",
  recovering: "bg-[#ffc970]",
};

export default function AdminDashboard() {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [games, setGames] = useState<Game[]>([]);
  const [accountGames, setAccountGames] = useState<AccountGame[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  /**
   * How many games each order carries (migration 0014), keyed by order id.
   *
   * `orders.account_game_id` is only a mirror of the FIRST game, so without
   * this a four-game bulk order would render here exactly like a one-game
   * order — invisible. Read-only: creating or re-allocating a multi-game
   * order by hand is not in this panel yet.
   */
  const [gameCounts, setGameCounts] = useState<Record<string, number>>({});
  const [logs, setLogs] = useState<CodeAccessLog[]>([]);
  /**
   * False until the first load settles, so an empty table reads "Loading"
   * rather than "nothing here" for the second before the data lands.
   */
  const [loaded, setLoaded] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);

  const [newAccount, setNewAccount] = useState({
    username: "",
    password: "",
    sharedSecret: "",
    recoveryEmail: "",
    recoveryEmailPassword: "",
    codeSource: "totp",
    supplierSite: SUPPLIER_SITES[0] as string,
    supplierOrderId: "",
  });
  // Keyed by account id so revealing one row never reveals another.
  const [revealed, setRevealed] = useState<Record<string, RevealedAccount>>({});
  // Whether the server will actually fetch supplier codes right now.
  const [supplierEnabled, setSupplierEnabled] = useState(true);
  const [usage, setUsage] = useState<SupplierOrderUsage[]>([]);
  const [observedCap, setObservedCap] = useState(6);
  /** ACCOUNT_MAX_BUYERS — buyers per account before allocation swaps over. */
  const [maxBuyers, setMaxBuyers] = useState(5);
  const [newGame, setNewGame] = useState({ title: "", steamAppId: "" });
  const [linkForm, setLinkForm] = useState({ accountId: "", gameId: "" });
  const [newOrder, setNewOrder] = useState({
    supplierSite: "",
    supplierOrderId: "",
    shopeeOrderId: "",
    shopeeBuyerId: "",
    accountGameId: "",
    verified: true,
  });

  async function refresh() {
    const [accountsRes, gamesRes, accountGamesRes, ordersRes, logsRes] =
      await Promise.all([
        fetch("/api/admin/accounts").then((r) => r.json()),
        fetch("/api/admin/games").then((r) => r.json()),
        fetch("/api/admin/account-games").then((r) => r.json()),
        fetch("/api/admin/orders").then((r) => r.json()),
        fetch("/api/admin/code-access-log").then((r) => r.json()),
      ]);
    setAccounts(accountsRes.accounts ?? []);
    setSupplierEnabled(accountsRes.supplierEnabled ?? false);

    // Read-only; a failure here must not blank the rest of the panel.
    try {
      const usageRes = await fetch("/api/admin/code-fetches").then((r) => r.json());
      setUsage(usageRes.orders ?? []);
      setObservedCap(usageRes.observedCap ?? 6);
    } catch {
      setUsage([]);
    }
    setGames(gamesRes.games ?? []);
    setAccountGames(accountGamesRes.accountGames ?? []);
    setMaxBuyers(accountGamesRes.maxBuyers ?? 5);
    setOrders(ordersRes.orders ?? []);
    setGameCounts(ordersRes.gameCounts ?? {});
    setLogs(logsRes.logs ?? []);
  }

  useEffect(() => {
    // Load once on mount. Started from a resolved promise rather than called
    // in the effect body: refresh() sets state, and react-hooks'
    // set-state-in-effect rule refuses a synchronous call. It still runs once,
    // straight after mount, with the same requests; a failed load still
    // surfaces as an unhandled rejection, exactly as before.
    void Promise.resolve()
      .then(refresh)
      .finally(() => setLoaded(true));
  }, []);

  /**
   * Where this link sits against the cap. Allocation fills one account to
   * maxBuyers before moving to the next, so this is what shows which account
   * is currently taking buyers and which are still clean.
   */
  function loadLabel(ag: AccountGame) {
    const n = ag.buyers ?? 0;
    if (n === 0) return "empty";
    if (n >= maxBuyers) return `FULL ${n}/${maxBuyers}`;
    return `${n}/${maxBuyers}`;
  }

  function accountGameLabel(ag: AccountGame) {
    const account = accounts.find((a) => a.id === ag.account_id);
    const game = games.find((g) => g.id === ag.game_id);
    return `${account?.username ?? "?"} — ${game?.title ?? "?"}`;
  }

  async function addAccount(e: React.FormEvent) {
    e.preventDefault();
    const {
      username,
      password,
      sharedSecret,
      recoveryEmail,
      recoveryEmailPassword,
      codeSource,
      supplierSite,
      supplierOrderId,
    } = newAccount;
    const isSupplier = codeSource === "supplier";
    await fetch("/api/admin/accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username,
        password,
        codeSource,
        // A supplier account has no seed of ours to send, and a TOTP account
        // has no supplier fields. Sending both would violate the shape the
        // API and migration 0011's CHECK constraint both enforce.
        ...(isSupplier ? { supplierSite, supplierOrderId } : { sharedSecret }),
        ...(recoveryEmail.trim() ? { recoveryEmail } : {}),
        ...(recoveryEmailPassword.trim() ? { recoveryEmailPassword } : {}),
      }),
    });
    setNewAccount({
      username: "",
      password: "",
      sharedSecret: "",
      recoveryEmail: "",
      recoveryEmailPassword: "",
      codeSource: "totp",
      supplierSite: SUPPLIER_SITES[0] as string,
      supplierOrderId: "",
    });
    refresh();
  }

  /**
   * Pull one account's plaintext credentials. Deliberately on demand and one
   * at a time — the list endpoint never carries passwords, so the fleet's
   * credentials are not shipped to the browser on every page load.
   */
  async function revealAccount(id: string) {
    const res = await fetch("/api/admin/accounts/reveal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    if (!res.ok) return;
    const data = (await res.json()) as RevealedAccount;
    setRevealed((prev) => ({ ...prev, [id]: data }));
  }

  function hideAccount(id: string) {
    setRevealed((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }

  /**
   * A supplier can rotate the order id behind an account. Correcting it in
   * place keeps the account's game links and order history intact.
   */
  async function updateSupplierOrderId(id: string, supplierOrderId: string) {
    await fetch("/api/admin/accounts", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, supplierOrderId }),
    });
    refresh();
  }

  /**
   * Connect this GameShare order to the matching order on another of our
   * websites, or clear that link. Both fields go together — a site with no
   * order id resolves to nothing and would fail at lookup time, so the API
   * rejects a half-filled pair.
   */
  async function updateOrderMapping(
    id: string,
    supplierSite: string,
    supplierOrderId: string,
  ) {
    const res = await fetch("/api/admin/orders", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, supplierSite, supplierOrderId }),
    });
    if (!res.ok) {
      const body = (await res.json()) as { error?: string };
      alert(body.error ?? "Could not update the mapping");
    }
    refresh();
  }

  async function updateAccountStatus(id: string, status: string) {
    await fetch("/api/admin/accounts", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, status }),
    });
    refresh();
  }

  async function addGame(e: React.FormEvent) {
    e.preventDefault();
    await fetch("/api/admin/games", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(newGame),
    });
    setNewGame({ title: "", steamAppId: "" });
    refresh();
  }

  async function linkAccountGame(e: React.FormEvent) {
    e.preventDefault();
    await fetch("/api/admin/account-games", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(linkForm),
    });
    setLinkForm({ accountId: "", gameId: "" });
    refresh();
  }

  async function addOrder(e: React.FormEvent) {
    e.preventDefault();
    await fetch("/api/admin/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(newOrder),
    });
    setNewOrder({
      supplierSite: "",
      supplierOrderId: "",
      shopeeOrderId: "",
      shopeeBuyerId: "",
      accountGameId: "",
      verified: true,
    });
    refresh();
  }

  /**
   * End this browser's admin session (POST /api/auth/logout, added
   * 2026-12-08). The route refuses cross-site requests; a plain same-origin
   * fetch passes its Sec-Fetch-Site / Origin check. It clears the session
   * cookie and the known-device marker.
   *
   * Revealed credentials are dropped from memory first, so nothing sensitive
   * is left on screen if the request is slow. A full-page replace (not a
   * client-side push) leaves no /admin entry to go Back to on a shared PC.
   * If the server refuses, the session is still live, so stay here and say
   * so rather than showing a login page that is not really logged out.
   */
  async function logOut() {
    setLoggingOut(true);
    setLogoutError(null);
    setRevealed({});
    try {
      const res = await fetch("/api/auth/logout", {
        method: "POST",
        credentials: "same-origin",
      });
      if (!res.ok) {
        setLogoutError("Log out failed — you are still signed in. Try again.");
        setLoggingOut(false);
        return;
      }
      window.location.replace("/admin/login");
    } catch {
      setLogoutError("Could not reach the server — you are still signed in.");
      setLoggingOut(false);
    }
  }

  const supplierAccounts = accounts.filter((a) => a.code_source === "supplier").length;

  return (
    <div className="bg-dopamine min-h-screen text-ink [color-scheme:dark] supports-[height:100dvh]:min-h-dvh">
      {/* ---- Header ------------------------------------------------------ */}
      <header className="px-4 pt-4 sm:px-6 sm:pt-6">
        <div className="mx-auto flex w-full max-w-7xl items-center justify-between gap-3 rounded-full bg-[#1a0d2c]/70 py-1.5 pl-4 pr-1.5 shadow-[inset_0_0_0_1px_rgb(199_184_236/0.12),0_18px_40px_-24px_rgb(6_2_14/0.9)] backdrop-blur-xl sm:pl-5">
          <div className="flex min-h-11 min-w-0 items-center gap-2.5">
            <Logo size={26} />
            <span className="font-display truncate text-[1.05rem] font-semibold">GameShare</span>
            <span className="pill pill--once hidden sm:inline-flex">Owner console</span>
          </div>
          <button
            type="button"
            onClick={logOut}
            disabled={loggingOut}
            className="btn btn-ghost min-h-11 shrink-0 gap-2 px-4 text-sm disabled:cursor-progress disabled:opacity-60"
          >
            <LogOutIcon />
            {loggingOut ? "Logging out…" : "Log out"}
          </button>
        </div>
        {logoutError && (
          <p
            role="alert"
            className="alert-bad mx-auto mt-3 flex w-full max-w-7xl items-center gap-2.5 px-4 py-3 text-sm"
          >
            <AlertIcon className="shrink-0" />
            {logoutError}
          </p>
        )}
      </header>

      <main className="mx-auto w-full max-w-7xl px-4 pb-24 pt-10 sm:px-6 sm:pt-14">
        {/* ---- Title ------------------------------------------------------ */}
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h1 className="font-display text-4xl font-semibold leading-none sm:text-5xl">
              Admin
            </h1>
            <p className="mt-3 text-sm text-ink-dim">
              {loaded ? (
                <>
                  <Stat n={accounts.length} one="account" many="accounts" />
                  <Dot />
                  <Stat n={games.length} one="game" many="games" />
                  <Dot />
                  <Stat n={orders.length} one="order" many="orders" />
                </>
              ) : (
                "Loading the shop…"
              )}
            </p>
          </div>
          {loaded && supplierAccounts > 0 && (
            <span
              className={`pill self-start sm:self-auto ${
                supplierEnabled
                  ? "text-good shadow-[inset_0_0_0_1px_rgb(110_255_192/0.3)] bg-[rgb(110_255_192/0.08)]"
                  : "text-[#ffd6db] shadow-[inset_0_0_0_1px_rgb(255_107_122/0.4)] bg-[rgb(255_107_122/0.12)]"
              }`}
            >
              <span
                aria-hidden="true"
                className={`size-1.5 rounded-full ${supplierEnabled ? "bg-good" : "bg-bad"}`}
              />
              Supplier code fetching {supplierEnabled ? "on" : "off"}
            </span>
          )}
        </div>

        {/* ---- Section nav ------------------------------------------------ */}
        <nav
          aria-label="Admin sections"
          className="sticky top-2 z-20 mt-8 w-max max-w-full rounded-full bg-[#170b27]/80 p-1.5 shadow-[inset_0_0_0_1px_rgb(199_184_236/0.12),0_18px_40px_-24px_rgb(6_2_14/0.9)] backdrop-blur-xl"
        >
          <ul className="no-scrollbar flex gap-1 overflow-x-auto rounded-full">
            {SECTIONS.map((s) => (
              <li key={s.id} className="shrink-0">
                <a
                  href={`#${s.id}`}
                  className="block whitespace-nowrap rounded-full px-3.5 py-2 text-sm font-medium text-ink-dim transition-colors duration-200 hover:bg-white/[0.07] hover:text-ink"
                >
                  {s.label}
                </a>
              </li>
            ))}
          </ul>
        </nav>

        <div className="mt-6 space-y-8 sm:space-y-10">
          {/* ---- Steam accounts ------------------------------------------ */}
          <Section id="accounts" title="Steam accounts" count={loaded ? accounts.length : undefined}>
            {!supplierEnabled &&
              accounts.some((a) => a.code_source === "supplier") && (
                <div role="alert" className="alert-bad mt-4 flex gap-3 p-4 text-sm leading-relaxed">
                  <AlertIcon className="mt-0.5 shrink-0 text-bad" />
                  <p className="text-pretty">
                    <strong className="text-white">Supplier code fetching is OFF.</strong>{" "}
                    Accounts below with code source <code className="kbd">supplier</code>{" "}
                    will return &ldquo;temporarily unavailable&rdquo; to every buyer. Set{" "}
                    <code className="kbd">SUPPLIER_CODE_SOURCE=true</code> in Vercel production{" "}
                    <em>and redeploy</em> — Vercel bakes env vars into a deployment, so
                    setting the value alone is not enough.
                  </p>
                </div>
              )}
            <TableWrap>
              <thead>
                <tr>
                  <th>Username</th>
                  <th>Status</th>
                  <th>Code source</th>
                  <th>Supplier site</th>
                  <th>Supplier order ID</th>
                  <th>Credentials</th>
                  <th>Recovery email</th>
                  <th>Created</th>
                </tr>
              </thead>
              <tbody>
                {accounts.length === 0 && (
                  <EmptyRow cols={8} loaded={loaded}>
                    No Steam accounts yet. Add the first one below.
                  </EmptyRow>
                )}
                {accounts.map((a) => (
                  <tr key={a.id}>
                    <td className="font-mono text-[0.8125rem] font-medium text-white">
                      {a.username}
                    </td>
                    <td>
                      <div className="flex items-center gap-2">
                        <span
                          aria-hidden="true"
                          className={`size-2 shrink-0 rounded-full ${STATUS_DOT[a.status] ?? "bg-ink-dim"}`}
                        />
                        <select
                          aria-label={`Status for ${a.username}`}
                          className={CELL_FIELD}
                          value={a.status}
                          onChange={(e) => updateAccountStatus(a.id, e.target.value)}
                        >
                          {ACCOUNT_STATUSES.map((s) => (
                            <option key={s} value={s}>
                              {s}
                            </option>
                          ))}
                        </select>
                      </div>
                    </td>
                    <td>
                      <SourceTag source={a.code_source ?? "totp"} />
                    </td>
                    <td className="whitespace-nowrap text-ink-dim">{a.supplier_site ?? "—"}</td>
                    <td>
                      {a.code_source === "supplier" ? (
                        <input
                          aria-label={`Supplier order ID for ${a.username}`}
                          className={`${CELL_FIELD_MONO} w-44`}
                          defaultValue={a.supplier_order_id ?? ""}
                          onBlur={(e) => {
                            const next = e.target.value.trim();
                            if (next && next !== (a.supplier_order_id ?? "")) {
                              updateSupplierOrderId(a.id, next);
                            }
                          }}
                        />
                      ) : (
                        <span className="text-ink-dim">—</span>
                      )}
                    </td>
                    <td>
                      {revealed[a.id] ? (
                        <div className="flex items-center gap-2">
                          <span className="whitespace-nowrap rounded-lg bg-white/[0.06] px-2.5 py-1.5 font-mono text-[0.8125rem] text-white shadow-[inset_0_0_0_1px_rgb(199_184_236/0.14)]">
                            {revealed[a.id].username} / {revealed[a.id].password}
                          </span>
                          <button
                            type="button"
                            className={BTN_SMALL}
                            onClick={() => hideAccount(a.id)}
                          >
                            Hide
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className={BTN_SMALL}
                          onClick={() => revealAccount(a.id)}
                        >
                          <KeyIcon size={14} />
                          Reveal
                        </button>
                      )}
                    </td>
                    <td className="whitespace-nowrap text-ink-dim">{a.recovery_email ?? "—"}</td>
                    <td className="whitespace-nowrap text-ink-dim">
                      {new Date(a.created_at).toLocaleDateString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableWrap>

            <AddForm title="Add an account" onSubmit={addAccount}>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <Labelled label="Username">
                  <input
                    className={FIELD}
                    placeholder="Username"
                    value={newAccount.username}
                    onChange={(e) =>
                      setNewAccount({ ...newAccount, username: e.target.value })
                    }
                    required
                  />
                </Labelled>
                <Labelled label="Password">
                  <input
                    className={FIELD}
                    placeholder="Password"
                    value={newAccount.password}
                    onChange={(e) =>
                      setNewAccount({ ...newAccount, password: e.target.value })
                    }
                    required
                  />
                </Labelled>
                <Labelled label="Code source">
                  <select
                    className={FIELD}
                    value={newAccount.codeSource}
                    onChange={(e) =>
                      setNewAccount({ ...newAccount, codeSource: e.target.value })
                    }
                  >
                    <option value="totp">Own Steam Guard (TOTP)</option>
                    <option value="supplier">Supplier website</option>
                  </select>
                </Labelled>
                {newAccount.codeSource === "supplier" ? (
                  <>
                    <Labelled label="Supplier site">
                      <select
                        className={FIELD}
                        value={newAccount.supplierSite}
                        onChange={(e) =>
                          setNewAccount({ ...newAccount, supplierSite: e.target.value })
                        }
                      >
                        {SUPPLIER_SITES.map((s) => (
                          <option key={s} value={s}>
                            {s}
                          </option>
                        ))}
                      </select>
                    </Labelled>
                    <Labelled label="Supplier order ID">
                      <input
                        className={FIELD_MONO}
                        placeholder="Supplier order ID"
                        value={newAccount.supplierOrderId}
                        onChange={(e) =>
                          setNewAccount({
                            ...newAccount,
                            supplierOrderId: e.target.value,
                          })
                        }
                        required
                      />
                    </Labelled>
                  </>
                ) : (
                  <Labelled label="Shared secret">
                    <input
                      className={FIELD}
                      placeholder="Shared secret (base64)"
                      value={newAccount.sharedSecret}
                      onChange={(e) =>
                        setNewAccount({ ...newAccount, sharedSecret: e.target.value })
                      }
                      required
                    />
                  </Labelled>
                )}
                <Labelled label="Recovery email" optional>
                  <input
                    className={FIELD}
                    placeholder="Recovery email (optional)"
                    value={newAccount.recoveryEmail}
                    onChange={(e) =>
                      setNewAccount({ ...newAccount, recoveryEmail: e.target.value })
                    }
                  />
                </Labelled>
                <Labelled label="Recovery email password" optional>
                  <input
                    className={FIELD}
                    placeholder="Recovery email password (optional)"
                    value={newAccount.recoveryEmailPassword}
                    onChange={(e) =>
                      setNewAccount({
                        ...newAccount,
                        recoveryEmailPassword: e.target.value,
                      })
                    }
                  />
                </Labelled>
              </div>
              <FormActions>
                <button type="submit" className={BTN_PRIMARY}>
                  Add account
                </button>
              </FormActions>
            </AddForm>
          </Section>

          {/* ---- Games ---------------------------------------------------- */}
          <Section id="games" title="Games" count={loaded ? games.length : undefined}>
            <TableWrap>
              <thead>
                <tr>
                  <th>Title</th>
                  <th>Steam App ID</th>
                </tr>
              </thead>
              <tbody>
                {games.length === 0 && (
                  <EmptyRow cols={2} loaded={loaded}>
                    No games yet. Add one below, then link it to an account.
                  </EmptyRow>
                )}
                {games.map((g) => (
                  <tr key={g.id}>
                    <td className="font-medium text-white">{g.title}</td>
                    <td className="font-mono text-[0.8125rem] text-ink-dim">{g.steam_app_id}</td>
                  </tr>
                ))}
              </tbody>
            </TableWrap>
            <AddForm title="Add a game" onSubmit={addGame}>
              <div className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_auto] sm:items-end">
                <Labelled label="Title">
                  <input
                    className={FIELD}
                    placeholder="Title"
                    value={newGame.title}
                    onChange={(e) =>
                      setNewGame({ ...newGame, title: e.target.value })
                    }
                    required
                  />
                </Labelled>
                <Labelled label="Steam App ID">
                  <input
                    className={FIELD_MONO}
                    placeholder="Steam App ID"
                    value={newGame.steamAppId}
                    onChange={(e) =>
                      setNewGame({ ...newGame, steamAppId: e.target.value })
                    }
                    required
                  />
                </Labelled>
                <button type="submit" className={BTN_PRIMARY}>
                  Add game
                </button>
              </div>
            </AddForm>
          </Section>

          {/* ---- Account ↔ game links ------------------------------------- */}
          <Section
            id="links"
            title="Link account to game"
            count={loaded ? accountGames.length : undefined}
            description={
              <>
                New orders fill ONE account up to <strong className="text-ink">{maxBuyers}</strong>{" "}
                buyers before swapping to the next account for that game, so the accounts
                below marked <em>empty</em> are clean spares you can move a complaining
                buyer onto. Tune with <code className="kbd">ACCOUNT_MAX_BUYERS</code>. A
                count above the cap means every account for that game was full and the
                buyer was served anyway — that is the signal to add an account.
              </>
            }
          >
            {accountGames.length > 0 && (
              <TableWrap>
                <thead>
                  <tr>
                    <th>Account + game</th>
                    <th>Buyers</th>
                  </tr>
                </thead>
                <tbody>
                  {[...accountGames]
                    .sort((a, b) => (b.buyers ?? 0) - (a.buyers ?? 0))
                    .map((ag) => {
                      const n = ag.buyers ?? 0;
                      return (
                        <tr key={ag.id}>
                          <td className="text-white">{accountGameLabel(ag)}</td>
                          <td>
                            <LoadMeter
                              n={n}
                              max={maxBuyers}
                              label={loadLabel(ag)}
                              tone={n > maxBuyers ? "bad" : n >= maxBuyers ? "warn" : "ok"}
                            />
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              </TableWrap>
            )}
            <AddForm title="Link an account to a game" onSubmit={linkAccountGame}>
              <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
                <Labelled label="Account">
                  <select
                    className={FIELD}
                    value={linkForm.accountId}
                    onChange={(e) =>
                      setLinkForm({ ...linkForm, accountId: e.target.value })
                    }
                    required
                  >
                    <option value="">Select account</option>
                    {accounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.username}
                      </option>
                    ))}
                  </select>
                </Labelled>
                <Labelled label="Game">
                  <select
                    className={FIELD}
                    value={linkForm.gameId}
                    onChange={(e) =>
                      setLinkForm({ ...linkForm, gameId: e.target.value })
                    }
                    required
                  >
                    <option value="">Select game</option>
                    {games.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.title}
                      </option>
                    ))}
                  </select>
                </Labelled>
                <button type="submit" className={BTN_PRIMARY}>
                  Link
                </button>
              </div>
            </AddForm>
          </Section>

          {/* ---- Supplier redemptions ------------------------------------- */}
          <Section
            id="redemptions"
            title="Code redemptions on our other sites"
            count={loaded ? usage.length : undefined}
            description={
              <>
                Each fetch spends one redemption against that site&rsquo;s order. Roughly{" "}
                <strong className="text-ink">{observedCap}</strong> are available before it
                returns REACHED LIMIT and needs a manual reset — that figure is observed, not
                documented. Repeat presses inside 60s are served from cache and cost nothing,
                so they do not appear here.
              </>
            }
          >
            {usage.length === 0 ? (
              <p className="well mt-5 px-4 py-6 text-sm text-ink-dim">
                No codes fetched yet. This fills in the first time a buyer redeems.
              </p>
            ) : (
              <TableWrap>
                <thead>
                  <tr>
                    <th>Site</th>
                    <th>Their order ID</th>
                    <th>Spent</th>
                    <th>Last result</th>
                    <th>Code last changed</th>
                    <th>Last fetch</th>
                  </tr>
                </thead>
                <tbody>
                  {usage.map((u) => (
                    <tr key={`${u.supplierSite}:${u.supplierOrderId}`}>
                      <td className="whitespace-nowrap text-white">{u.supplierSite}</td>
                      <td className="font-mono text-[0.8125rem]">{u.supplierOrderId}</td>
                      <td>
                        <LoadMeter
                          n={u.spent}
                          max={observedCap}
                          label={`${u.spent} / ~${observedCap}`}
                          tone={
                            u.exhausted || u.spent >= observedCap
                              ? "bad"
                              : u.spent >= observedCap - 2
                                ? "warn"
                                : "ok"
                          }
                        />
                      </td>
                      <td className="whitespace-nowrap">
                        {u.exhausted ? (
                          <span className="inline-flex items-center gap-1.5 font-medium text-bad">
                            <AlertIcon size={15} />
                            REACHED LIMIT — needs reset
                          </span>
                        ) : (
                          u.lastOutcome
                        )}
                      </td>
                      <td className="whitespace-nowrap text-ink-dim">
                        {u.lastChangedAt
                          ? new Date(u.lastChangedAt).toLocaleString()
                          : "—"}
                      </td>
                      <td className="whitespace-nowrap text-ink-dim">
                        {new Date(u.lastFetchedAt).toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </TableWrap>
            )}
          </Section>

          {/* ---- Orders --------------------------------------------------- */}
          <Section id="orders" title="Orders" count={loaded ? orders.length : undefined}>
            <TableWrap>
              <thead>
                <tr>
                  <th>Our Order ID</th>
                  <th>Games</th>
                  <th>Other website</th>
                  <th>Their Order ID</th>
                  <th>Buyer ID</th>
                  <th>Verified</th>
                  <th>Created</th>
                </tr>
              </thead>
              <tbody>
                {orders.length === 0 && (
                  <EmptyRow cols={7} loaded={loaded}>
                    No orders yet. Paid Shopee orders appear here once the webhook
                    delivers them; you can also add one by hand below.
                  </EmptyRow>
                )}
                {orders.map((o) => (
                  <tr key={o.id}>
                    <td className="whitespace-nowrap font-mono text-[0.8125rem] font-medium text-white">
                      {o.shopee_order_id}
                    </td>
                    <td>
                      {/*
                        0 games is a BROKEN order, not an empty one: the buyer
                        lookup reads order_games, so an order with no line answers
                        "order not found". Flagged rather than shown as a bare 0.
                      */}
                      {(gameCounts[o.id] ?? 0) === 0 ? (
                        <span
                          className="inline-flex items-center gap-1.5 whitespace-nowrap font-medium text-bad"
                          title="No game lines — this order cannot be looked up"
                        >
                          <AlertIcon size={15} />
                          none
                        </span>
                      ) : (
                        <span
                          className={
                            gameCounts[o.id] > 1 ? "font-semibold text-white" : ""
                          }
                        >
                          {gameCounts[o.id]}
                        </span>
                      )}
                    </td>
                    <td>
                      <select
                        aria-label={`Other website for order ${o.shopee_order_id}`}
                        className={CELL_FIELD}
                        defaultValue={o.supplier_site ?? ""}
                        onChange={(e) =>
                          updateOrderMapping(
                            o.id,
                            e.target.value,
                            e.target.value ? (o.supplier_order_id ?? "") : "",
                          )
                        }
                      >
                        <option value="">— none (use account default) —</option>
                        {SUPPLIER_SITES.map((s) => (
                          <option key={s} value={s}>
                            {s}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <input
                        aria-label={`Their order ID for order ${o.shopee_order_id}`}
                        className={`${CELL_FIELD_MONO} w-44`}
                        placeholder="their order id"
                        defaultValue={o.supplier_order_id ?? ""}
                        onBlur={(e) => {
                          const next = e.target.value.trim();
                          if (next !== (o.supplier_order_id ?? "")) {
                            updateOrderMapping(o.id, o.supplier_site ?? "", next);
                          }
                        }}
                      />
                    </td>
                    <td className="whitespace-nowrap font-mono text-[0.8125rem] text-ink-dim">
                      {o.shopee_buyer_id}
                    </td>
                    <td>
                      {o.verified ? (
                        <span className="pill text-good bg-[rgb(110_255_192/0.08)] shadow-[inset_0_0_0_1px_rgb(110_255_192/0.28)]">
                          Yes
                        </span>
                      ) : (
                        <span className="pill pill--once">No</span>
                      )}
                    </td>
                    <td className="whitespace-nowrap text-ink-dim">
                      {new Date(o.created_at).toLocaleDateString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableWrap>
            <AddForm title="Add an order by hand" onSubmit={addOrder}>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <Labelled label="Other website">
                  <select
                    className={FIELD}
                    value={newOrder.supplierSite}
                    onChange={(e) =>
                      setNewOrder({ ...newOrder, supplierSite: e.target.value })
                    }
                  >
                    <option value="">Other website — none</option>
                    {SUPPLIER_SITES.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </Labelled>
                <Labelled label="Their order ID" optional>
                  <input
                    className={FIELD_MONO}
                    placeholder="Their order ID"
                    value={newOrder.supplierOrderId}
                    onChange={(e) =>
                      setNewOrder({ ...newOrder, supplierOrderId: e.target.value })
                    }
                  />
                </Labelled>
                <Labelled label="Shopee order ID">
                  <input
                    className={FIELD_MONO}
                    placeholder="Shopee Order ID"
                    value={newOrder.shopeeOrderId}
                    onChange={(e) =>
                      setNewOrder({ ...newOrder, shopeeOrderId: e.target.value })
                    }
                    required
                  />
                </Labelled>
                <Labelled label="Shopee buyer ID">
                  <input
                    className={FIELD_MONO}
                    placeholder="Shopee Buyer ID"
                    value={newOrder.shopeeBuyerId}
                    onChange={(e) =>
                      setNewOrder({ ...newOrder, shopeeBuyerId: e.target.value })
                    }
                    required
                  />
                </Labelled>
                <Labelled label="Account + game" className="sm:col-span-2">
                  <select
                    className={FIELD}
                    value={newOrder.accountGameId}
                    onChange={(e) =>
                      setNewOrder({ ...newOrder, accountGameId: e.target.value })
                    }
                    required
                  >
                    <option value="">Select account + game</option>
                    {accountGames.map((ag) => (
                      <option key={ag.id} value={ag.id}>
                        {accountGameLabel(ag)} — {loadLabel(ag)}
                      </option>
                    ))}
                  </select>
                </Labelled>
              </div>
              <FormActions>
                <label className="mr-auto flex min-h-11 cursor-pointer items-center gap-2.5 text-sm">
                  <input
                    type="checkbox"
                    className="size-4 accent-[#7c5cff]"
                    checked={newOrder.verified}
                    onChange={(e) =>
                      setNewOrder({ ...newOrder, verified: e.target.checked })
                    }
                  />
                  Verified
                </label>
                <button type="submit" className={BTN_PRIMARY}>
                  Add order
                </button>
              </FormActions>
            </AddForm>
          </Section>

          {/* ---- Gift cards (UnpackCard) --------------------------------- */}
          {/* Merged from master 2026-12-14: the section keeps its own markup
              and data loading; the frame gives it the new panel look and a
              nav anchor. */}
          <div id="giftcards" className="frame frame--tight scroll-mt-20">
            <div className="panel p-4 sm:p-6">
              <GiftcardsSection />
            </div>
          </div>

          {/* ---- Code access log ----------------------------------------- */}
          <Section id="access-log" title="Code access log" count={loaded ? logs.length : undefined}>
            <TableWrap>
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Order ID</th>
                  <th>IP</th>
                  <th>Created</th>
                </tr>
              </thead>
              <tbody>
                {logs.length === 0 && (
                  <EmptyRow cols={4} loaded={loaded}>
                    No code requests logged yet.
                  </EmptyRow>
                )}
                {logs.map((l) => (
                  <tr key={l.id}>
                    <td className="font-mono text-xs text-ink-dim">{l.id}</td>
                    <td className="font-mono text-xs">{l.order_id ?? "—"}</td>
                    <td className="whitespace-nowrap font-mono text-xs">{l.ip ?? "—"}</td>
                    <td className="whitespace-nowrap text-ink-dim">
                      {new Date(l.created_at).toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableWrap>
          </Section>
        </div>
      </main>
    </div>
  );
}

/* ---- Layout pieces ------------------------------------------------------- */

/** One framed plate per section, anchored for the section nav. */
function Section({
  id,
  title,
  count,
  description,
  children,
}: {
  id: string;
  title: string;
  count?: number;
  description?: React.ReactNode;
  children: React.ReactNode;
}) {
  const headingId = `${id}-title`;
  return (
    <section id={id} aria-labelledby={headingId} className="frame frame--tight scroll-mt-20">
      <div className="panel p-4 sm:p-6">
        <h2
          id={headingId}
          className="font-display flex items-center gap-2.5 text-xl font-semibold leading-tight sm:text-[1.375rem]"
        >
          {title}
          {count !== undefined && (
            <span className="pill pill--once font-sans tabular-nums tracking-normal">{count}</span>
          )}
        </h2>
        {description && (
          <p className="mt-2 max-w-[75ch] text-pretty text-sm leading-relaxed text-ink-dim">
            {description}
          </p>
        )}
        {children}
      </div>
    </section>
  );
}

function TableWrap({ children }: { children: React.ReactNode }) {
  return (
    <div className={`${styles.tableWrap} mt-5`}>
      <table className={styles.table}>{children}</table>
    </div>
  );
}

function EmptyRow({
  cols,
  loaded,
  children,
}: {
  cols: number;
  loaded: boolean;
  children: React.ReactNode;
}) {
  return (
    <tr>
      <td colSpan={cols} className={`${styles.empty} text-sm`}>
        {loaded ? children : "Loading…"}
      </td>
    </tr>
  );
}

/** The "add" form under a table: a hairline divider, then a labelled grid. */
function AddForm({
  title,
  onSubmit,
  children,
}: {
  title: string;
  onSubmit: (e: React.FormEvent) => void;
  children: React.ReactNode;
}) {
  return (
    <form onSubmit={onSubmit} className="mt-6 border-t border-hairline pt-5">
      <h3 className="mb-4 text-sm font-semibold text-ink">{title}</h3>
      {children}
    </form>
  );
}

function FormActions({ children }: { children: React.ReactNode }) {
  return <div className="mt-4 flex flex-wrap items-center justify-end gap-3">{children}</div>;
}

function Labelled({
  label,
  optional,
  className,
  children,
}: {
  label: string;
  optional?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <label className={`block min-w-0 ${className ?? ""}`}>
      <span className={LABEL}>
        {label}
        {optional && <span className="font-normal text-ink-dim/70"> · optional</span>}
      </span>
      {children}
    </label>
  );
}

/**
 * A count against a cap, as a number plus a short bar. The label text is
 * exactly what the plain table showed ("empty", "3/5", "FULL 5/5",
 * "4 / ~6"); the bar only makes the fill readable at a glance.
 */
function LoadMeter({
  n,
  max,
  label,
  tone,
}: {
  n: number;
  max: number;
  label: string;
  tone: "ok" | "warn" | "bad";
}) {
  const pct = max > 0 ? Math.min(100, Math.round((n / max) * 100)) : 0;
  const text = tone === "bad" ? "text-bad font-medium" : tone === "warn" ? `${WARN} font-medium` : "";
  const bar = tone === "bad" ? "bg-bad" : tone === "warn" ? "bg-[#ffc970]" : "bg-accent-light";
  return (
    <div className="flex items-center gap-3 whitespace-nowrap">
      <span className={`min-w-[4.5rem] tabular-nums ${text}`}>{label}</span>
      <span aria-hidden="true" className="h-1.5 w-16 overflow-hidden rounded-full bg-white/[0.08]">
        <span className={`block h-full rounded-full ${bar}`} style={{ width: `${pct}%` }} />
      </span>
    </div>
  );
}

function SourceTag({ source }: { source: string }) {
  return source === "supplier" ? (
    <span className="pill pill--repeat">supplier</span>
  ) : (
    <span className="pill pill--once">{source}</span>
  );
}

function Stat({ n, one, many }: { n: number; one: string; many: string }) {
  return (
    <span>
      <span className="font-semibold tabular-nums text-ink">{n}</span> {n === 1 ? one : many}
    </span>
  );
}

function Dot() {
  return (
    <span aria-hidden="true" className="mx-2 text-ink-dim/50">
      ·
    </span>
  );
}

/** Same drawing rules as components/Icons.tsx: 24 grid, 1.6 stroke, round. */
function LogOutIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M14 4.5H7A1.5 1.5 0 0 0 5.5 6v12A1.5 1.5 0 0 0 7 19.5h7" />
      <path d="M10.5 12h9" />
      <path d="m16.5 8.5 3.5 3.5-3.5 3.5" />
    </svg>
  );
}
