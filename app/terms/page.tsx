import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeftIcon, ChatIcon } from "@/components/Icons";
import { SiteFooter } from "@/components/SiteFooter";
import { SiteHeader } from "@/components/SiteHeader";

export const metadata: Metadata = {
  title: "Terms & Refund Policy — GameShare",
};

const SECTIONS = [
  { id: "terms", label: "1. Terms of Service" },
  { id: "refunds", label: "2. Refund Policy" },
  { id: "support", label: "3. Support Contact" },
] as const;

export default function TermsPage() {
  return (
    // Header and footer sit OUTSIDE <main> so they keep their banner and
    // contentinfo landmarks. min-h-screen is the fallback for WebViews older
    // than Chrome 108, which drop dvh.
    <div className="bg-dopamine flex min-h-screen flex-col text-ink supports-[height:100dvh]:min-h-dvh">
      <SiteHeader />

      <main className="mx-auto grid w-full max-w-6xl flex-1 grid-cols-1 gap-10 px-4 pt-12 sm:px-6 sm:pt-20 lg:grid-cols-[14rem_minmax(0,1fr)] lg:gap-20 lg:pt-24">
        {/* Section index. Desktop only: on a phone the three sections are
            short enough that scrolling is the index. */}
        <nav aria-label="Policy sections" className="hidden lg:block">
          <ul className="sticky top-10 space-y-1 text-sm">
            {SECTIONS.map((s) => (
              <li key={s.id}>
                <a
                  href={`#${s.id}`}
                  className="block rounded-xl px-3 py-2 text-ink-dim transition-colors duration-300 hover:bg-white/[0.05] hover:text-ink"
                >
                  {s.label}
                </a>
              </li>
            ))}
          </ul>
        </nav>

        <article className="max-w-2xl space-y-14">
        <div className="rise space-y-5">
          <h1 className="font-display text-balance text-[2.6rem] font-semibold leading-[1.02] sm:text-6xl">
            GameShare Policies
          </h1>
          <p className="text-pretty text-[0.975rem] leading-relaxed text-ink-dim sm:text-lg">
            Plain-language policy for buyers of shared Steam account access.
            Applies to all purchases made via Shopee.
          </p>
        </div>

        <section id="terms" className="scroll-mt-8 space-y-5">
          <h2 className="font-display text-2xl font-semibold sm:text-3xl">1. Terms of Service</h2>
          <ul className="list-disc space-y-3 pl-5 leading-relaxed text-ink-dim marker:text-accent-light/70">
            <li>
              You are buying <strong className="text-ink">shared access to a Steam account</strong>,
              not the account itself. You do not own it and never take it over.
            </li>
            <li>
              The account&apos;s login credentials and Steam Guard authenticator
              secret stay with the seller at all times. You are not given the
              authenticator — you get a fresh login code on demand via the
              lookup page.
            </li>
            <li>
              Each time you want to log in, use the lookup page (with your
              Shopee Order ID) to get a{" "}
              <strong className="text-ink">current</strong>{" "}Steam
              Guard code. Codes are time-limited — get a new one each
              session, don&apos;t try to reuse an old one.
            </li>
            <li>
              You agree <strong className="text-ink">not to</strong>:
              <ul className="list-disc space-y-1.5 pl-5 pt-2 marker:text-accent-light/70">
                <li>Change the account password, email, or Steam Guard/2FA settings</li>
                <li>Attempt to remove or replace the authenticator</li>
                <li>Share your Order ID or the resulting login code with anyone else</li>
              </ul>
            </li>
            <li>
              The account may be shared with other buyers of the same game.
              There&apos;s no guaranteed exclusive play window — if you and
              another buyer want to play at the same time, one of you will
              be logged out. This is a known limitation of the shared-access
              model, not a malfunction.
            </li>
            <li>
              Because access depends on Steam&apos;s platform and the account
              remaining in good standing, availability is not 100%
              guaranteed. See the Refund Policy below for what happens if
              the account becomes unavailable.
            </li>
          </ul>
        </section>

        <section id="refunds" className="scroll-mt-8 space-y-5">
          <h2 className="font-display text-2xl font-semibold sm:text-3xl">2. Refund Policy</h2>

          <p className="font-medium text-ink">
            If the account is banned, suspended, or otherwise unavailable:
          </p>
          <ul className="list-disc space-y-3 pl-5 leading-relaxed text-ink-dim marker:text-accent-light/70">
            <li>
              The lookup page will show &ldquo;temporarily unavailable,
              contact support&rdquo; instead of a code. This is expected
              behavior when an account&apos;s status is marked{" "}
              <code className="kbd">banned</code>{" "}
              or{" "}
              <code className="kbd">recovering</code>{" "}
              — you are not doing anything wrong.
            </li>
            <li>
              Contact support (see Section 3) with your Order ID as soon as
              you see this message.
            </li>
          </ul>

          <ul className="list-disc space-y-3 pl-5 leading-relaxed text-ink-dim marker:text-accent-light/70">
            <li>
              <strong className="text-ink">Replacement first:</strong>{" "}
              if a working alternate account with the same game is
              available, you&apos;ll be switched to it within{" "}
              <strong className="text-ink">48 hours</strong>{" "}of
              contacting support.
            </li>
            <li>
              <strong className="text-ink">Refund if no replacement:</strong>{" "}
              if no replacement account is available within{" "}
              <strong className="text-ink">7 days</strong>{" "}of the
              account going unavailable, you&apos;re entitled to a full
              refund of that order.
            </li>
            <li>
              Refunds are processed through Shopee&apos;s standard
              refund/return flow for the order.
            </li>
          </ul>

          <p className="pt-2 font-medium text-ink">
            Not covered by refund:
          </p>
          <ul className="list-disc space-y-3 pl-5 leading-relaxed text-ink-dim marker:text-accent-light/70">
            <li>
              Change of mind after successfully receiving a working login
              code and playing.
            </li>
            <li>
              Issues caused by the buyer changing account settings in
              violation of the Terms of Service above.
            </li>
          </ul>
        </section>

        <section id="support" className="scroll-mt-8 space-y-5">
          <h2 className="font-display text-2xl font-semibold sm:text-3xl">3. Support Contact</h2>
          <p className="leading-relaxed text-ink-dim">
            Need help with a lookup, a banned account, or a refund?
          </p>
          <div className="frame">
            <p className="panel flex items-start gap-4 p-5 leading-relaxed text-ink sm:p-6">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-accent/20 text-accent-light">
                <ChatIcon size={20} />
              </span>
              <span>
                Message us through <strong>Shopee chat</strong>{" "}on the order you
                bought from. That&apos;s the fastest way to reach us — your order is
                already attached, so we can look it up straight away.
              </span>
            </p>
          </div>
          <p className="leading-relaxed text-ink-dim">
            Include your Shopee Order ID when you reach out — it speeds up
            resolution.
          </p>
        </section>

        <div className="border-t border-hairline pt-6">
          <Link href="/" className="link-quiet no-underline">
            <ArrowLeftIcon size={16} />
            Back to lookup
          </Link>
        </div>
        </article>
      </main>

      <SiteFooter />
    </div>
  );
}
