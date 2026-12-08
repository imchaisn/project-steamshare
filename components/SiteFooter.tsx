import Link from "next/link";
import { Logo } from "@/components/Logo";
import { ChatIcon } from "@/components/Icons";

/**
 * Shared footer for the buyer pages. Support is Shopee chat and nothing else,
 * so that is the one line it repeats; the links are the same four pages the
 * header carries.
 */
export function SiteFooter() {
  return (
    <footer className="relative mx-auto mt-24 w-full max-w-6xl px-4 pb-10 sm:mt-32 sm:px-6">
      <div className="flex flex-col gap-8 border-t border-hairline pt-8 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <Logo size={22} />
            <span className="font-display font-semibold">GameShare</span>
          </div>
          <p className="flex max-w-xs items-start gap-2 text-sm text-ink-dim">
            <ChatIcon size={18} className="mt-0.5 shrink-0 text-accent-light" />
            <span>Need help? Message us on Shopee chat on the order you bought from.</span>
          </p>
        </div>
        <nav aria-label="Footer">
          <ul className="grid grid-cols-2 gap-x-10 gap-y-1 text-sm sm:text-right">
            <li>
              <Link href="/" className="link-quiet no-underline">
                Get your code
              </Link>
            </li>
            <li>
              <Link href="/games" className="link-quiet no-underline">
                Games
              </Link>
            </li>
            <li>
              <Link href="/tutorial" className="link-quiet no-underline">
                How to play
              </Link>
            </li>
            <li>
              <Link href="/terms" className="link-quiet no-underline">
                Terms &amp; refunds
              </Link>
            </li>
          </ul>
        </nav>
      </div>
    </footer>
  );
}
