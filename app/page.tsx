"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  AlertIcon,
  ArrowRightIcon,
  CheckIcon,
  CopyIcon,
  KeyIcon,
  RefreshIcon,
} from "@/components/Icons";
import { SiteHeader } from "@/components/SiteHeader";

/**
 * Staged flow added 2026-09-06 (Chaison's call): Check order -> reveal
 * username/password -> Get Code -> code revealed, hover-to-copy. Credentials
 * are shown as soon as the order resolves, before any code fetch, because a
 * buyer needs them just to reach Steam's login screen in the first place —
 * gating them behind a successful code fetch (the old all-in-one behaviour)
 * would strand a supplier-sourced buyer who can't get a code without first
 * logging in with credentials they don't have yet. No confirmation/checkbox
 * step: Get Code fires immediately, and a failure is shown as a failure with
 * what to do next, not a gate before trying.
 *
 * ── MULTI-GAME, 2026-09-06 ────────────────────────────────────────────────
 * Shopee splits a cart by SHOP, not by item, so a buyer who bought four games
 * in one checkout has ONE order id covering all four. The page therefore
 * renders one CARD PER GAME — title, username, password, its own Get Code
 * button, its own code — repeated for however many the order holds.
 *
 * Each card's code state is INDEPENDENT (see `codes`, keyed by gameId). One
 * game failing to produce a code must not blank out the other three, and a
 * buyer must be able to work through them in any order. This is why the
 * single `Stage` union that used to carry username/password/code was split:
 * order-level state (checking / found / error) is now separate from per-game
 * code state, because they no longer move together.
 */

/** One game on the order, as /api/lookup's `credentials` phase returns it. */
type GameCard = {
  gameId: string;
  title: string | null;
  username?: string;
  password?: string;
  /**
   * True when this game's Steam account is not `active` (banned or
   * recovering). The card is still SHOWN — a game the buyer paid for that
   * silently vanished would look like it was never bought — but it shows a
   * contact-support line instead of credentials.
   */
  unavailable?: boolean;
};

/** Per-game code state. Keyed by gameId in `codes`. */
type CodeState =
  | { name: "idle" }
  | { name: "loading" }
  /**
   * notice + retryAt: a forced refresh was DEFERRED (HTTP 429 with
   * refreshDeferred). The code the buyer already had stays on screen, the
   * server's "wait N seconds" message shows under it, and the refresh button
   * stays disabled until retryAt (epoch ms) so impatient taps do not burn the
   * per-order lookup budget.
   */
  | {
      name: "done";
      code: string;
      codeChanged: boolean | null;
      notice?: string;
      retryAt?: number;
    }
  /**
   * retryRefresh: the failed request was a forced refresh ("Get the newest
   * code"). "Try again" must ask for the newest code again whatever the error
   * was (5xx, timeout, network, a limiter 429); a plain retry would be served
   * the cached code Steam already rejected (review 2026-12-08). retryAt: as
   * above, when the server said how long to wait.
   */
  | { name: "error"; message: string; retryRefresh?: boolean; retryAt?: number };

/** Order-level state. Deliberately carries no credentials — those are per game. */
type Stage =
  | { name: "idle" }
  | { name: "checking" }
  | { name: "found"; games: GameCard[] }
  | { name: "error"; message: string };

/**
 * Wall-clock read for event handlers. Kept out of the component body so the
 * React compiler lint does not mistake the deferred-refresh countdown start
 * (set inside an async click handler) for an impure call during render.
 */
function currentTimeMs(): number {
  return Date.now();
}

async function parseJson(res: Response): Promise<{ error?: string; [k: string]: unknown }> {
  // Parse defensively. A crashed route returns HTTP 500 with an EMPTY body,
  // and res.json() then throws — which used to fall through to a catch that
  // told the buyer "Network error, try again". Their network was fine; ours
  // was broken, and they were sent to check their wifi instead of contacting
  // support. A real incident on 2026-09-06.
  try {
    return await res.json();
  } catch {
    return {};
  }
}

function genericErrorFor(res: Response, data: { error?: string }): string {
  return typeof data.error === "string"
    ? data.error
    : res.status >= 500
      ? "Something went wrong on our side, not yours. Please message us on Shopee chat and we'll sort it out."
      : "Something went wrong";
}

/**
 * The clipboard button used beside a username or password.
 *
 * Rendered as the third cell of the parent's three-column grid on sm and up,
 * and as the second cell of a two-column grid on phones (where the label sits
 * on its own row above the value). Either way both copy buttons share ONE
 * column, rather than using `justify-between`, which is what the single-game
 * version used. Do not "fix" the phone layout back to three columns: a label
 * column leaves only about 14 characters for the value at 375px. That
 * mattered once there were two rows: `justify-between` pushes each button to
 * the end of ITS OWN row, so the username and password buttons landed at
 * different x-positions whenever the two values differed in length — which
 * they always do. The grid pins both to the same column.
 */
/**
 * Copy text, falling back to the legacy execCommand route when the async
 * Clipboard API is missing or rejects (some in-app Android WebViews, e.g. a
 * link opened from Shopee chat, reject writeText with NotAllowedError).
 * Resolves true only when one of the two actually copied.
 */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the legacy route
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "0";
    ta.style.left = "-9999px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function CopyButton({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);

  async function handleCopy() {
    if (await copyText(value)) {
      setFailed(false);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } else {
      // The value is plain, selectable text beside this button.
      setFailed(true);
    }
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label={
        failed
          ? `Copy not available here: press and hold the ${label.toLowerCase()} to copy it`
          : `Copy ${label.toLowerCase()}`
      }
      title={failed ? `Copy not available here: press and hold the ${label.toLowerCase()} to copy it` : undefined}
      className={`flex h-11 w-11 shrink-0 items-center justify-center justify-self-end rounded-xl transition-[background-color,color,transform] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] active:scale-95 ${
        copied
          ? "bg-good/15 text-good"
          : "bg-white/[0.06] text-ink-dim hover:bg-white/[0.1] hover:text-ink"
      }`}
    >
      {copied ? <CheckIcon size={18} /> : failed ? <AlertIcon size={18} /> : <CopyIcon size={18} />}
    </button>
  );
}

/**
 * Where the buyer is in the flow, for the progress strip only. Purely derived
 * from the existing state — it drives no behaviour.
 */
function currentStep(stage: Stage, codes: Record<string, CodeState>): 1 | 2 | 3 {
  if (stage.name !== "found") return 1;
  return Object.values(codes).some((c) => c.name === "done") ? 3 : 2;
}

const STEP_LABELS = ["Order ID", "Steam login", "Guard code"] as const;

function Progress({ step }: { step: 1 | 2 | 3 }) {
  return (
    <ol className="flex flex-wrap items-center gap-x-1.5 gap-y-2 sm:gap-2" aria-label="Progress">
      {STEP_LABELS.map((label, i) => {
        const n = i + 1;
        const state = n < step ? "done" : n === step ? "current" : "todo";
        return (
          <li key={label} className="flex items-center gap-1.5 sm:gap-2">
            <span
              aria-current={state === "current" ? "step" : undefined}
              className={`flex items-center gap-1.5 whitespace-nowrap rounded-full py-1 pl-1 pr-2.5 text-xs font-medium transition-colors duration-500 sm:gap-2 sm:pr-3 ${
                state === "current"
                  ? "bg-accent/20 text-ink shadow-[inset_0_0_0_1px_rgb(185_164_255/0.35)]"
                  : state === "done"
                    ? "text-ink-dim"
                    : "text-ink-dim/70"
              }`}
            >
              <span
                className={`flex h-5 w-5 items-center justify-center rounded-full text-[11px] ${
                  state === "todo"
                    ? "shadow-[inset_0_0_0_1px_rgb(199_184_236/0.25)]"
                    : state === "done"
                      ? "bg-good/15 text-good"
                      : "bg-accent text-white"
                }`}
              >
                {state === "done" ? <CheckIcon size={12} /> : n}
              </span>
              {/* The check icon replaces the number visually, so screen
                  readers get both back as text. */}
              {state === "done" && <span className="sr-only">Step {n}, done: </span>}
              {label}
            </span>
            {n < STEP_LABELS.length && (
              <span aria-hidden="true" className="hidden h-px w-5 bg-ink-dim/25 sm:block" />
            )}
          </li>
        );
      })}
    </ol>
  );
}

export default function LookupPage() {
  const [orderId, setOrderId] = useState("");
  const [stage, setStage] = useState<Stage>({ name: "idle" });
  const [codes, setCodes] = useState<Record<string, CodeState>>({});
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  /** gameId whose code could not be copied by either clipboard route. */
  const [copyFailedFor, setCopyFailedFor] = useState<string | null>(null);
  /** Clock for the deferred-refresh countdown; only read while one is pending. */
  const [now, setNow] = useState(0);

  async function handleCheckOrder(e: React.FormEvent) {
    e.preventDefault();
    setStage({ name: "checking" });
    setCodes({});
    try {
      const res = await fetch("/api/lookup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId, phase: "credentials" }),
      });
      const data = await parseJson(res);
      if (!res.ok) {
        setStage({ name: "error", message: genericErrorFor(res, data) });
        return;
      }

      // `games` is the multi-game shape. The `username`/`password` fallback
      // covers a response from a deployment that predates it — belt and
      // braces during the rollout, not a permanent second code path.
      const games = Array.isArray(data.games)
        ? (data.games as GameCard[])
        : typeof data.username === "string"
          ? [
              {
                gameId: "legacy",
                title: null,
                username: data.username as string,
                password: data.password as string,
              },
            ]
          : [];

      if (games.length === 0) {
        setStage({
          name: "error",
          message:
            "We found your order but could not load its games. Please message us on Shopee chat.",
        });
        return;
      }
      setStage({ name: "found", games });
    } catch {
      setStage({
        name: "error",
        message: "Could not reach GameShare. Check your connection and try again.",
      });
    }
  }

  async function handleGetCode(game: GameCard, refresh = false) {
    if (!game.username) return;
    // The code on screen before this request, kept if a refresh is deferred.
    const before = codes[game.gameId];
    setCopyFailedFor((v) => (v === game.gameId ? null : v));
    setCodes((prev) => ({ ...prev, [game.gameId]: { name: "loading" } }));
    try {
      const res = await fetch("/api/lookup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Which game this is for, and the account shown at the previous step:
        // this order may hold several games, and each may be backed by a pool
        // of accounts the buyer is logged into as ONE member of. See the
        // pinned-account note in app/api/lookup/route.ts.
        body: JSON.stringify({
          orderId,
          phase: "code",
          refresh,
          username: game.username,
          gameId: game.gameId,
        }),
      });
      const data = await parseJson(res);
      if (!res.ok) {
        const waitSeconds =
          typeof data.retryAfterSeconds === "number" && data.retryAfterSeconds > 0
            ? Math.min(data.retryAfterSeconds, 120)
            : null;
        const nowMs = currentTimeMs();
        const retryAt = waitSeconds !== null ? nowMs + waitSeconds * 1000 : undefined;
        if (retryAt !== undefined) setNow(nowMs);
        if (data.refreshDeferred === true && before?.name === "done") {
          // Keep the code the buyer already has; show the wait under it.
          setCodes((prev) => ({
            ...prev,
            [game.gameId]: {
              name: "done",
              code: before.code,
              codeChanged: before.codeChanged,
              notice: genericErrorFor(res, data),
              retryAt,
            },
          }));
          return;
        }
        setCodes((prev) => ({
          ...prev,
          [game.gameId]: {
            name: "error",
            message: genericErrorFor(res, data),
            // Carry the request's intent, not the error type: a failed
            // newest-code request retries as a newest-code request.
            retryRefresh: refresh,
            retryAt,
          },
        }));
        return;
      }
      setCodes((prev) => ({
        ...prev,
        [game.gameId]: {
          name: "done",
          code: data.code as string,
          codeChanged: (data.codeChanged as boolean | null | undefined) ?? null,
        },
      }));
    } catch {
      setCodes((prev) => ({
        ...prev,
        [game.gameId]: {
          name: "error",
          message: "Could not reach GameShare. Check your connection and try again.",
          retryRefresh: refresh,
        },
      }));
    }
  }

  async function handleCopyCode(gameId: string, code: string) {
    if (await copyText(code)) {
      setCopyFailedFor((v) => (v === gameId ? null : v));
      setCopiedCode(gameId);
      setTimeout(() => setCopiedCode((v) => (v === gameId ? null : v)), 1200);
    } else {
      // Show a plain, selectable copy of the code with a short note.
      setCopyFailedFor(gameId);
    }
  }

  function reset() {
    setOrderId("");
    setStage({ name: "idle" });
    setCodes({});
    setCopiedCode(null);
    setCopyFailedFor(null);
  }

  // Ticks once a second while any game is waiting out a deferred refresh, so
  // the disabled button can count down and then re-enable itself.
  useEffect(() => {
    const until = Math.max(
      0,
      ...Object.values(codes).map((c) =>
        (c.name === "done" || c.name === "error") && c.retryAt ? c.retryAt : 0,
      ),
    );
    if (until <= Date.now()) return;
    const t = setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= until) clearInterval(t);
    }, 500);
    return () => clearInterval(t);
  }, [codes]);

  /** Whole seconds left before this game's refresh may be retried, or 0. */
  function waitLeft(c: CodeState): number {
    if ((c.name !== "done" && c.name !== "error") || !c.retryAt) return 0;
    return Math.max(0, Math.ceil((c.retryAt - now) / 1000));
  }

  const step = currentStep(stage, codes);

  return (
    // The header sits OUTSIDE <main> so it keeps its banner landmark and
    // "skip to main" lands on the form, not on the site menu. min-h-screen is
    // the fallback for WebViews older than Chrome 108, which drop dvh.
    <div className="bg-dopamine flex min-h-screen flex-col text-ink supports-[height:100dvh]:min-h-dvh">
      <SiteHeader />

      <main className="mx-auto grid w-full max-w-6xl flex-1 grid-cols-1 content-start gap-7 px-4 pb-12 pt-8 max-sm:[@media(max-height:700px)]:pt-5 sm:px-6 sm:pt-14 lg:grid-cols-[minmax(0,1fr)_minmax(0,27rem)] lg:content-center lg:items-start lg:gap-20 lg:pb-24 lg:pt-16">
        {/* Left: what this page is for. On phones it compresses to a heading
            and the progress strip so the Order ID field stays above the fold. */}
        <div className="rise space-y-6 lg:sticky lg:top-24 lg:space-y-8">
          <h1 className="font-display text-balance text-[2.6rem] font-semibold leading-[1.02] max-sm:[@media(max-height:700px)]:text-[2.25rem] sm:text-6xl lg:text-[4.75rem]">
            Get your login code
          </h1>
          {/* Once the order is found, phones drop this line so the login
              details start higher up the screen. */}
          <p
            className={`max-w-md text-pretty text-[0.975rem] leading-relaxed text-ink-dim sm:block sm:text-lg ${
              stage.name === "found" ? "hidden" : ""
            }`}
          >
            Enter the Order ID from your Shopee order. You will see your Steam
            login first, then a live Steam Guard code for each game.
          </p>
          <Progress step={step} />
        </div>

        {/* Right: the task itself. */}
        <div
          className="rise w-full space-y-5"
          style={{ "--rise-delay": "120ms" } as React.CSSProperties}
        >
          {(stage.name === "idle" || stage.name === "checking") && (
            <div className="frame">
              <form onSubmit={handleCheckOrder} className="panel space-y-5 p-5 sm:p-7">
                <div className="space-y-2.5">
                  <label className="block text-sm font-medium text-ink" htmlFor="orderId">
                    Shopee Order ID
                  </label>
                  <input
                    id="orderId"
                    className="field"
                    value={orderId}
                    onChange={(e) => setOrderId(e.target.value)}
                    autoCorrect="off"
                    spellCheck={false}
                    required
                  />
                </div>
                <button
                  type="submit"
                  disabled={stage.name === "checking"}
                  className="btn btn-primary w-full justify-between"
                >
                  <span>{stage.name === "checking" ? "Checking..." : "Check my order"}</span>
                  <span className="btn-icon">
                    {stage.name === "checking" ? (
                      <Spinner />
                    ) : (
                      <ArrowRightIcon size={18} />
                    )}
                  </span>
                </button>
              </form>
            </div>
          )}

          {stage.name === "error" && (
            <div className="space-y-3">
              <p className="alert-bad flex items-start gap-3 p-4 text-sm leading-relaxed" role="alert">
                <AlertIcon size={20} className="mt-px shrink-0" />
                <span>{stage.message}</span>
              </p>
              <button type="button" onClick={reset} className="btn btn-ghost w-full">
                Try again
              </button>
            </div>
          )}

          {stage.name === "found" && (
            <>
              {/*
                Only say how many when there is more than one. A single-game
                buyer seeing "1 game in this order" reads as a system talking to
                itself; a four-game buyer needs to know all four are here and
                that scrolling is expected.
              */}
              {stage.games.length > 1 && (
                <p className="text-sm text-ink-dim">
                  {stage.games.length} games in this order — each has its own code.
                </p>
              )}

              <div className="space-y-5">
                {stage.games.map((game) => {
                  const code = codes[game.gameId] ?? { name: "idle" };
                  return (
                    <div key={game.gameId} className="frame">
                      <div className="panel space-y-5 p-5 sm:p-6">
                        {game.title && (
                          <h2 className="font-display text-xl font-semibold leading-snug">
                            {game.title}
                          </h2>
                        )}

                        {game.unavailable || !game.username || !game.password ? (
                          <p
                            className="alert-bad flex items-start gap-3 p-4 text-sm leading-relaxed"
                            role="alert"
                          >
                            <AlertIcon size={20} className="mt-px shrink-0" />
                            <span>
                              This game is temporarily unavailable. Please message us on
                              Shopee chat and we&apos;ll sort it out.
                            </span>
                          </p>
                        ) : (
                          <>
                            {/*
                              Three columns — label, value, copy button — so the
                              username and password copy buttons sit in the same
                              column no matter how long either value is.

                              On phones the label takes its own row above the
                              value (two columns: value, button) because a
                              label column leaves about 14 characters for the
                              value at 375px. The copy buttons still share one
                              column, so the alignment above holds.
                            */}
                            <div className="well grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-4 py-2 text-sm sm:grid-cols-[auto_minmax(0,1fr)_auto]">
                              <span className="col-span-2 pt-2 text-[11px] font-medium uppercase tracking-[0.08em] text-ink-dim sm:col-span-1 sm:pt-0 sm:text-xs">
                                Username
                              </span>
                              <span className="break-all font-mono text-[0.95rem] text-ink">
                                {game.username}
                              </span>
                              <CopyButton label="Username" value={game.username} />

                              <span aria-hidden="true" className="col-span-2 mt-2 h-px bg-hairline sm:col-span-3 sm:mt-0" />

                              <span className="col-span-2 pt-2 text-[11px] font-medium uppercase tracking-[0.08em] text-ink-dim sm:col-span-1 sm:pt-0 sm:text-xs">
                                Password
                              </span>
                              <span className="break-all font-mono text-[0.95rem] text-ink">
                                {game.password}
                              </span>
                              <CopyButton label="Password" value={game.password} />
                            </div>

                            {code.name === "idle" && (
                              <button
                                type="button"
                                onClick={() => handleGetCode(game)}
                                className="btn btn-primary w-full justify-between"
                              >
                                <span>Get Code</span>
                                <span className="btn-icon">
                                  <KeyIcon size={18} />
                                </span>
                              </button>
                            )}

                            {code.name === "loading" && (
                              <button
                                type="button"
                                disabled
                                className="btn btn-primary w-full justify-between"
                              >
                                <span>Getting code…</span>
                                <span className="btn-icon">
                                  <Spinner />
                                </span>
                              </button>
                            )}

                            {code.name === "error" && (
                              <>
                                <p
                                  className="alert-bad flex items-start gap-3 p-4 text-sm leading-relaxed"
                                  role="alert"
                                >
                                  <AlertIcon size={20} className="mt-px shrink-0" />
                                  <span>{code.message}</span>
                                </p>
                                <button
                                  type="button"
                                  onClick={() => handleGetCode(game, code.retryRefresh === true)}
                                  disabled={waitLeft(code) > 0}
                                  className="btn btn-primary w-full justify-between disabled:opacity-60"
                                >
                                  <span>
                                    {waitLeft(code) > 0 ? `Try again in ${waitLeft(code)}s` : "Try again"}
                                  </span>
                                  <span className="btn-icon">
                                    <RefreshIcon size={18} />
                                  </span>
                                </button>
                              </>
                            )}

                            {code.name === "done" && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => handleCopyCode(game.gameId, code.code)}
                                  title="Click to copy"
                                  className="tile-dopamine group relative block w-full overflow-hidden rounded-[1.25rem] px-4 pb-5 pt-4 text-center shadow-[inset_0_0_0_1px_rgb(185_164_255/0.28),inset_0_1px_0_rgb(255_255_255/0.08)] transition-shadow duration-500 hover:shadow-[inset_0_0_0_1px_rgb(185_164_255/0.6),inset_0_1px_0_rgb(255_255_255/0.08)]"
                                >
                                  <span className="mb-3 block text-xs font-medium uppercase tracking-[0.1em] text-ink-dim">
                                    Steam Guard code
                                  </span>
                                  {/*
                                    The code as ONE plain string, for screen
                                    readers. The cells below are separate flex
                                    items, so selecting them would paste one
                                    character per line; they are hidden from
                                    assistive tech and from selection. When
                                    both clipboard routes fail, a visible,
                                    selectable copy appears under the tile.
                                  */}
                                  <span className="sr-only">{code.code}</span>
                                  <span
                                    key={code.code}
                                    aria-hidden="true"
                                    className="reveal-code flex select-none flex-nowrap justify-center gap-1.5 sm:gap-2"
                                  >
                                    {Array.from(code.code).map((ch, i) => (
                                      <span
                                        key={i}
                                        className="code-cell"
                                        style={{ "--i": i } as React.CSSProperties}
                                      >
                                        {ch}
                                      </span>
                                    ))}
                                  </span>
                                  <span
                                    className={`pointer-events-none absolute inset-0 flex items-center justify-center gap-2 rounded-[1.25rem] bg-[#1b0e2e]/90 text-sm font-medium transition-opacity duration-300 ${
                                      copiedCode === game.gameId
                                        ? "opacity-100"
                                        : "opacity-0 group-hover:opacity-100"
                                    }`}
                                  >
                                    {copiedCode === game.gameId ? (
                                      <CheckIcon size={18} className="text-good" />
                                    ) : (
                                      <CopyIcon size={18} />
                                    )}
                                    {copiedCode === game.gameId ? "Copied!" : "Click to copy"}
                                  </span>
                                  {/* The hover overlay never shows on a touch
                                      screen, so phones get a standing cue. */}
                                  <span
                                    aria-hidden="true"
                                    className="mt-3 hidden text-xs text-ink-dim [@media(hover:none)]:block"
                                  >
                                    Tap the code to copy
                                  </span>
                                </button>

                                {copyFailedFor === game.gameId && (
                                  <p className="text-xs text-ink-dim" role="status">
                                    Copy is not available here. Press and hold the code to copy
                                    it, or type it:{" "}
                                    <span className="select-all font-mono text-sm text-ink">
                                      {code.code}
                                    </span>
                                  </p>
                                )}

                                {code.notice && (
                                  <p className="text-xs text-ink-dim" role="status">
                                    {code.notice}
                                  </p>
                                )}

                                {/*
                                  Steam issues a NEW code only when someone attempts a
                                  login again. Until then this same value is what the
                                  site will keep returning, so we say so rather than
                                  letting the buyer wonder whether the button worked.
                                */}
                                {code.codeChanged === false && (
                                  <p className="text-xs text-ink-dim">
                                    Same code as before — Steam has not sent a new one yet.
                                  </p>
                                )}

                                <button
                                  type="button"
                                  onClick={() => handleGetCode(game, true)}
                                  disabled={waitLeft(code) > 0}
                                  className="link-quiet disabled:opacity-60"
                                >
                                  <RefreshIcon size={16} />
                                  {waitLeft(code) > 0
                                    ? `Get the newest code in ${waitLeft(code)}s`
                                    : "Logged in again? Get the newest code"}
                                </button>
                              </>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {(stage.name === "found" || stage.name === "error") && (
            <div className="flex justify-center">
              <button type="button" onClick={reset} className="link-quiet">
                Start over
              </button>
            </div>
          )}

          {stage.name === "idle" && (
            <p className="text-center text-sm text-ink-dim">
              First time?{" "}
              <Link href="/tutorial" className="link font-medium">
                See the full setup tutorial
              </Link>
            </p>
          )}

          <p className="pt-2 text-center text-xs leading-relaxed text-ink-dim">
            Need help? Message us on Shopee chat ·{" "}
            <Link href="/tutorial" className="link">
              How to Play
            </Link>{" "}
            ·{" "}
            <Link href="/terms" className="link">
              Terms & Refund Policy
            </Link>
          </p>
        </div>
      </main>
    </div>
  );
}

/** Loading indicator inside a button's icon circle. Still under reduced motion. */
function Spinner() {
  return (
    <svg
      viewBox="0 0 24 24"
      width={18}
      height={18}
      fill="none"
      aria-hidden="true"
      className="motion-safe:animate-spin"
    >
      <circle cx="12" cy="12" r="8" stroke="currentColor" strokeOpacity="0.3" strokeWidth="2" />
      <path d="M20 12a8 8 0 0 0-8-8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}
