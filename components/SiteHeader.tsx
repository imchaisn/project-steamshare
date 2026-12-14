"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Logo } from "@/components/Logo";

/**
 * Shared header for the four buyer pages. A floating pill rather than a bar
 * glued to the top edge, and deliberately NOT sticky: the tutorial already has
 * a sticky step nav, and two stacked sticky layers eat a phone screen.
 *
 * On phones the links collapse behind a menu button that opens a full-screen
 * sheet. Four links would fit in a row at 375px only by shrinking them below a
 * comfortable tap size, and most buyers arrive on a phone from Shopee chat.
 */

const LINKS = [
  { href: "/", label: "Get your code" },
  { href: "/games", label: "Games" },
  { href: "/tutorial", label: "How to play" },
  { href: "/terms", label: "Terms & refunds" },
] as const;

// Tailwind's `sm` breakpoint. The sheet and its toggle are sm:hidden, so at
// this width the sheet must be closed or it would vanish while still locking
// the page (a phone rotating to landscape crosses it).
const SM_QUERY = "(min-width: 640px)";

export function SiteHeader() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const headerRef = useRef<HTMLElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  // Only hand focus back to the toggle after the sheet was actually open, not
  // on first render.
  const wasOpen = useRef(false);

  // While the sheet is open: Escape closes it, Tab cycles between the toggle
  // and the sheet's links, the page behind cannot scroll, and everything
  // outside the header is inert so neither Tab nor a screen reader reaches
  // content hidden behind the sheet.
  useEffect(() => {
    if (!open) {
      if (wasOpen.current) toggleRef.current?.focus();
      wasOpen.current = false;
      return;
    }
    wasOpen.current = true;

    // The toggle is sm:hidden, so the sheet can only open below sm; watching
    // for the change is enough.
    const sm = window.matchMedia(SM_QUERY);
    function onBreakpoint(e: MediaQueryListEvent) {
      if (e.matches) setOpen(false);
    }

    function focusables(): HTMLElement[] {
      const links = Array.from(
        sheetRef.current?.querySelectorAll<HTMLElement>("a[href]") ?? [],
      );
      return toggleRef.current ? [toggleRef.current, ...links] : links;
    }

    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setOpen(false);
        return;
      }
      if (e.key !== "Tab") return;
      const items = focusables();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !items.includes(active as HTMLElement))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !items.includes(active as HTMLElement))) {
        e.preventDefault();
        first.focus();
      }
    }

    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const header = headerRef.current;
    const siblings = header?.parentElement
      ? Array.from(header.parentElement.children).filter(
          (el): el is HTMLElement => el !== header && el instanceof HTMLElement && !el.inert,
        )
      : [];
    siblings.forEach((el) => (el.inert = true));

    // Move focus into the sheet. Its links only become focusable once the
    // tabIndex update from this render has landed, which it has by now.
    sheetRef.current?.querySelector<HTMLElement>("a[href]")?.focus();

    window.addEventListener("keydown", onKey);
    sm.addEventListener("change", onBreakpoint);
    return () => {
      document.body.style.overflow = prev;
      siblings.forEach((el) => (el.inert = false));
      window.removeEventListener("keydown", onKey);
      sm.removeEventListener("change", onBreakpoint);
    };
  }, [open]);

  return (
    <header ref={headerRef} className="relative z-30 px-4 pt-4 sm:pt-6">
      <div className="relative z-50 mx-auto flex w-full max-w-6xl items-center justify-between gap-4 rounded-full bg-[#1a0d2c]/70 py-1.5 pl-4 pr-1.5 shadow-[inset_0_0_0_1px_rgb(199_184_236/0.12),0_18px_40px_-24px_rgb(6_2_14/0.9)] backdrop-blur-xl sm:w-max sm:pl-5">
        <Link
          href="/"
          className="flex min-h-11 items-center gap-2 rounded-full py-1.5 pr-2"
          onClick={() => setOpen(false)}
        >
          <Logo size={26} />
          <span className="font-display text-[1.05rem] font-semibold">GameShare</span>
        </Link>

        <nav aria-label="Main" className="hidden sm:block">
          <ul className="flex items-center gap-1">
            {LINKS.map((l) => {
              const active = pathname === l.href;
              return (
                <li key={l.href}>
                  <Link
                    href={l.href}
                    aria-current={active ? "page" : undefined}
                    className={`block rounded-full px-4 py-2.5 text-sm font-medium transition-colors duration-300 ${
                      active
                        ? "bg-white/[0.09] text-ink shadow-[inset_0_0_0_1px_rgb(199_184_236/0.16)]"
                        : "text-ink-dim hover:text-ink"
                    }`}
                  >
                    {l.label}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>

        <button
          ref={toggleRef}
          type="button"
          className="relative flex h-11 w-11 items-center justify-center rounded-full bg-white/[0.07] shadow-[inset_0_0_0_1px_rgb(199_184_236/0.14)] sm:hidden"
          aria-expanded={open}
          aria-controls="site-menu"
          aria-label={open ? "Close menu" : "Open menu"}
          onClick={() => setOpen((v) => !v)}
        >
          <span
            className={`burger-line absolute h-[1.5px] w-[18px] rounded-full bg-ink ${
              open ? "translate-y-0 rotate-45" : "-translate-y-[4px]"
            }`}
          />
          <span
            className={`burger-line absolute h-[1.5px] w-[18px] rounded-full bg-ink ${
              open ? "translate-y-0 -rotate-45" : "translate-y-[4px]"
            }`}
          />
        </button>
      </div>

      {/* Not aria-modal: the close button lives in the header pill, outside
          this element. Modality comes from `inert` on the rest of the page
          (see the effect above), which keeps that button reachable. */}
      <div
        ref={sheetRef}
        id="site-menu"
        role="dialog"
        aria-label="Menu"
        data-open={open}
        className="menu-sheet fixed inset-0 z-40 bg-[#130921]/90 backdrop-blur-2xl sm:hidden"
      >
        <nav aria-label="Main" className="flex h-full flex-col justify-center px-8 pb-16">
          <ul className="space-y-2">
            {LINKS.map((l, i) => {
              const active = pathname === l.href;
              return (
                <li
                  key={l.href}
                  className="menu-item"
                  style={{ "--i": i } as React.CSSProperties}
                >
                  <Link
                    href={l.href}
                    tabIndex={open ? 0 : -1}
                    aria-current={active ? "page" : undefined}
                    onClick={() => setOpen(false)}
                    className={`font-display block py-2 text-[2.5rem] font-semibold leading-tight ${
                      active ? "text-ink" : "text-ink-dim"
                    }`}
                  >
                    {l.label}
                  </Link>
                </li>
              );
            })}
          </ul>
          <p
            className="menu-item mt-10 text-sm text-ink-dim"
            style={{ "--i": LINKS.length } as React.CSSProperties}
          >
            Need help? Message us on Shopee chat.
          </p>
        </nav>
      </div>
    </header>
  );
}
