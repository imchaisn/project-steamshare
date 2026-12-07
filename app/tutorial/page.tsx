import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeftIcon, ChevronDownIcon } from "@/components/Icons";
import { SiteFooter } from "@/components/SiteFooter";
import { SiteHeader } from "@/components/SiteHeader";
import { TutorialImage } from "@/components/TutorialImage";

export const metadata: Metadata = {
  title: "How to Play — Tutorial — GameShare",
};

const STEPS = [
  { id: "step-1", label: "1. Install Steam" },
  { id: "step-2", label: "2. Log in" },
  { id: "step-3", label: "3. Install the game" },
  { id: "step-4", label: "4. Disable Steam Cloud" },
  { id: "step-5", label: "5. Activate the game" },
  { id: "step-6", label: "6. Play offline" },
  { id: "step-7", label: "7. Troubleshooting" },
  { id: "step-8", label: "8. FAQ" },
] as const;

export default function TutorialPage() {
  return (
    // Header and footer sit OUTSIDE <main> so they keep their banner and
    // contentinfo landmarks. min-h-screen is the fallback for WebViews older
    // than Chrome 108, which drop dvh.
    <div className="bg-dopamine flex min-h-screen flex-col text-ink supports-[height:100dvh]:min-h-dvh">
      <SiteHeader />

      {/*
        One grid, three children. Phones: intro, then the step nav as a sticky
        horizontal strip, then the steps. Desktop: the same nav becomes a sticky
        left-hand index beside the intro and steps.
      */}
      <main className="mx-auto grid w-full max-w-6xl flex-1 grid-cols-1 gap-8 px-4 pt-12 sm:px-6 sm:pt-20 lg:grid-cols-[15rem_minmax(0,1fr)] lg:gap-x-20 lg:gap-y-14 lg:pt-24">
        {/* Header */}
        <div className="rise max-w-2xl space-y-5 lg:col-start-2 lg:row-start-1">
          <h1 className="font-display text-balance text-[2.6rem] font-semibold leading-[1.02] sm:text-6xl">
            How to Play — Setup Tutorial
          </h1>
          <p className="text-pretty text-[0.975rem] leading-relaxed text-ink-dim sm:text-lg">
            Follow these steps in order the first time you set up. Steps 4 and
            6 are marked <strong className="text-ink">every session</strong> —
            do those two every time you play, not just once.
          </p>
        </div>

        {/* Sticky step nav */}
        <nav
          aria-label="Tutorial steps"
          className="no-scrollbar sticky top-0 z-10 -mx-4 overflow-x-auto bg-[#1b0e2e]/85 px-4 py-2.5 shadow-[0_1px_0_rgb(199_184_236/0.1)] backdrop-blur-xl sm:-mx-6 sm:px-6 lg:top-10 lg:col-start-1 lg:row-span-2 lg:row-start-1 lg:mx-0 lg:self-start lg:overflow-visible lg:bg-transparent lg:p-0 lg:shadow-none lg:backdrop-blur-none"
        >
          <ul className="flex w-max gap-2 text-xs lg:w-auto lg:flex-col lg:gap-0.5 lg:text-sm">
            {STEPS.map((s) => (
              <li key={s.id}>
                <a
                  href={`#${s.id}`}
                  className="flex min-h-11 items-center whitespace-nowrap rounded-full bg-white/[0.05] px-3.5 py-2 font-medium text-ink-dim shadow-[inset_0_0_0_1px_rgb(199_184_236/0.12)] transition-colors duration-300 hover:bg-white/[0.09] hover:text-ink lg:block lg:min-h-0 lg:rounded-xl lg:bg-transparent lg:px-3 lg:shadow-none"
                >
                  {s.label}
                </a>
              </li>
            ))}
          </ul>
        </nav>

        <div className="max-w-2xl space-y-16 lg:col-start-2">

        {/* Step 1 */}
        <section id="step-1" className="scroll-mt-20 space-y-5 border-t border-hairline pt-10 first:border-t-0 first:pt-0">
          <h2 className="font-display text-balance text-2xl font-semibold leading-tight sm:text-[2rem]">1. Download &amp; install Steam</h2>
          <p className="text-[0.95rem] leading-relaxed text-ink-dim sm:text-base">
            Go to{" "}
            <a
              href="https://store.steampowered.com/about/"
              target="_blank"
              rel="noopener noreferrer"
              className="link"
            >
              store.steampowered.com
            </a>{" "}
            and download Steam for your device. Run the installer and follow
            the prompts. Skip this step if Steam is already installed.
          </p>
          <TutorialImage
            src="/tutorial/steam-download-install.png"
            filename="steam-download-install.png"
            caption="Steam's official download page / installer"
          />
        </section>

        {/* Step 2 */}
        <section id="step-2" className="scroll-mt-20 space-y-5 border-t border-hairline pt-10 first:border-t-0 first:pt-0">
          <h2 className="font-display text-balance text-2xl font-semibold leading-tight sm:text-[2rem]">2. Log in with the provided account</h2>
          <ol className="list-decimal space-y-5 pl-6 text-[0.95rem] leading-relaxed text-ink-dim marker:font-mono marker:text-accent-light sm:text-base">
            <li>
              Open Steam and click the <strong className="text-ink">+</strong>{" "}
              button to add an account.
              <TutorialImage
                src="/tutorial/steam-open-add-account.png"
                filename="steam-open-add-account.png"
                caption="Steam login screen — click + to add an account"
              />
            </li>
            <li>
              Log in with the <strong className="text-ink">username and
              password we provided</strong> — not your own personal Steam
              account.
              <TutorialImage
                src="/tutorial/steam-login-screen.png"
                filename="steam-login-screen.png"
                caption="Enter the provided username and password"
              />
            </li>
            <li>
              Steam will ask for a Steam Guard code. Go to our{" "}
              <Link href="/" className="link">
                lookup page
              </Link>
              , enter your Shopee Order ID, click{" "}
              <strong className="text-ink">Check my order</strong>, then click{" "}
              <strong className="text-ink">Get Code</strong>.
              <TutorialImage
                src="/tutorial/gameshare-code.png"
                filename="gameshare-code.png"
                caption="gameshare.space — enter your Order ID, click Check my order, then Get Code"
              />
            </li>
            <li>
              Copy that code and enter it into Steam to finish logging in.
              <TutorialImage
                src="/tutorial/steam-guard-code-entry.png"
                filename="steam-guard-code-entry.png"
                caption="Enter the Steam Guard code from the lookup page"
              />
            </li>
          </ol>
          <p className="well p-4 text-sm leading-relaxed text-ink-dim">
            Codes expire quickly — get a fresh one each time you log in, don&apos;t
            try to reuse an old one.
          </p>
        </section>

        {/* Step 3 */}
        <section id="step-3" className="scroll-mt-20 space-y-5 border-t border-hairline pt-10 first:border-t-0 first:pt-0">
          <h2 className="font-display text-balance text-2xl font-semibold leading-tight sm:text-[2rem]">3. Install the game</h2>
          <ol className="list-decimal space-y-5 pl-6 text-[0.95rem] leading-relaxed text-ink-dim marker:font-mono marker:text-accent-light sm:text-base">
            <li>
              Open your Library and click the game.
              <TutorialImage
                src="/tutorial/library-find-game.png"
                filename="library-find-game.png"
                caption="Find the game in your Steam Library"
              />
            </li>
            <li>
              Click the small dropdown arrow next to the button and choose{" "}
              <strong className="text-ink">&ldquo;This device&rdquo;</strong>.
              If the button just says &ldquo;Stream&rdquo; or
              &ldquo;Connect&rdquo; and you click it directly, it will try to
              stream instead of installing — always check the dropdown first.
            </li>
            <li>
              Choose an install location and confirm. The game will start
              downloading — you can move on to step 4 while it downloads.
              <TutorialImage
                src="/tutorial/library-install-progress.png"
                filename="library-install-progress.png"
                caption="Confirm install location and start the download"
              />
            </li>
          </ol>
        </section>

        {/* Step 4 — Disable Steam Cloud (why stated inline, per session) */}
        <section id="step-4" className="scroll-mt-20 space-y-5 border-t border-hairline pt-10 first:border-t-0 first:pt-0">
          <h2 className="font-display text-balance text-2xl font-semibold leading-tight sm:text-[2rem]">
            4. Disable Steam Cloud{" "}
            <span className="pill pill--repeat ml-1 align-middle font-sans"><span className="sr-only">— </span>every session</span>
          </h2>
          <p className="text-[0.95rem] leading-relaxed text-ink-dim sm:text-base">
            <strong className="text-ink">Why this matters:</strong>{" "}this
            account is shared with other buyers. If Steam Cloud stays on,
            whoever plays most recently has their save pushed to the cloud —
            which can silently{" "}
            <strong className="text-ink">
              overwrite another buyer&apos;s save
            </strong>
            . Turning it off before you play protects your progress and
            everyone else&apos;s.
          </p>
          <ol className="list-decimal space-y-5 pl-6 text-[0.95rem] leading-relaxed text-ink-dim marker:font-mono marker:text-accent-light sm:text-base">
            <li>
              Open Steam Settings and go to the Cloud section.
              <TutorialImage
                src="/tutorial/steam-settings-cloud-tab.png"
                filename="steam-settings-cloud-tab.png"
                caption="Steam Settings → Cloud"
              />
            </li>
            <li>
              Turn off &ldquo;Enable Steam Cloud&rdquo; for this game.
              <TutorialImage
                src="/tutorial/cloud-toggle-off.png"
                filename="cloud-toggle-off.png"
                caption="Turn off the Enable Steam Cloud toggle"
              />
            </li>
            <li>
              Confirm it worked: the &ldquo;Cloud Status&rdquo; label on the
              game should disappear from your Library.
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <TutorialImage
                  src="/tutorial/cloud-status-disappeared.png"
                  filename="cloud-status-disappeared.png"
                  caption="✅ Cloud Status is gone — you're safe to play"
                />
                <TutorialImage
                  src="/tutorial/cloud-status-still-exists.png"
                  filename="cloud-status-still-exists.png"
                  caption="❌ Cloud Status still showing — repeat steps 1–2"
                />
              </div>
            </li>
          </ol>

          {/*
            Turn off automatic updates. Adopted 2026-09-09 from the supplier's own
            Denuvo tutorial, which recommends it for exactly the reason below.

            WHY IT EARNS A PLACE: Steam refuses to launch an out-of-date game, and
            a Denuvo title that updates has to re-activate online. On a title with a
            published machine-activation cap that silently burns one of a small
            daily allowance, and on every title it drags an offline buyer back
            online. Turning updates off is a plain Steam setting - no patch, no
            third-party file.
          */}
          <div className="callout space-y-3 p-5 sm:p-6">
            <h3 className="font-display text-lg font-semibold leading-snug text-ink">
              Also turn off automatic updates{" "}
              <span className="pill pill--once ml-1 align-middle font-sans"><span className="sr-only">— </span>once, recommended</span>
            </h3>
            <p className="text-[0.95rem] leading-relaxed text-ink-dim sm:text-base">
              Steam will not launch a game that has an update waiting, and some
              games have to check in online again after they update. Turning
              automatic updates off keeps you playing offline without
              interruption.
            </p>
            <ol className="list-decimal space-y-1.5 pl-6 text-[0.95rem] leading-relaxed text-ink-dim marker:font-mono marker:text-accent-light">
              <li>
                Right-click the game in your Library and choose{" "}
                <strong className="text-ink">Properties</strong>.
              </li>
              <li>
                Open the <strong className="text-ink">Updates</strong>{" "}tab.
              </li>
              <li>
                Set <strong className="text-ink">Automatic Updates</strong>{" "}to{" "}
                <strong className="text-ink">
                  &ldquo;Only update this game when I launch it&rdquo;
                </strong>
                .
              </li>
            </ol>
          </div>
        </section>

        {/* Step 5 */}
        <section id="step-5" className="scroll-mt-20 space-y-5 border-t border-hairline pt-10 first:border-t-0 first:pt-0">
          <h2 className="font-display text-balance text-2xl font-semibold leading-tight sm:text-[2rem]">5. Activate the game (first time only)</h2>
          <ol className="list-decimal space-y-5 pl-6 text-[0.95rem] leading-relaxed text-ink-dim marker:font-mono marker:text-accent-light sm:text-base">
            <li>Once installed, click Play.</li>
            <li>
              Confirm you&apos;re launching on{" "}
              <strong className="text-ink">This device</strong>.
              <TutorialImage
                src="/tutorial/this-device-confirm.png"
                filename="this-device-confirm.png"
                caption="Confirm launching on This device"
              />
            </li>
            <li>
              Wait for the game to reach its main menu — this activates it on
              the account. Then close it with{" "}
              <kbd className="kbd">Alt+F4</kbd> and confirm the
              exit prompt.
            </li>
          </ol>
        </section>

        {/* Step 6 — Play offline (full click path in the main step, per session) */}
        <section id="step-6" className="scroll-mt-20 space-y-5 border-t border-hairline pt-10 first:border-t-0 first:pt-0">
          <h2 className="font-display text-balance text-2xl font-semibold leading-tight sm:text-[2rem]">
            6. Play in Offline Mode{" "}
            <span className="pill pill--repeat ml-1 align-middle font-sans"><span className="sr-only">— </span>every session</span>
          </h2>
          <p className="text-[0.95rem] leading-relaxed text-ink-dim sm:text-base">
            Once the game has finished downloading, go offline{" "}
            <strong className="text-ink">before every session</strong> — not
            just the first time.
          </p>
          <ol className="list-decimal space-y-5 pl-6 text-[0.95rem] leading-relaxed text-ink-dim marker:font-mono marker:text-accent-light sm:text-base">
            <li>
              Click <strong className="text-ink">&ldquo;Steam&rdquo;</strong>{" "}
              at the top-left corner of the Steam window.
              <TutorialImage
                src="/tutorial/steam-menu-open.png"
                filename="steam-menu-open.png"
                caption="1. Click the Steam menu (top-left)"
              />
            </li>
            <li>
              Then click <strong className="text-ink">&ldquo;Go Offline…&rdquo;</strong>.
              <TutorialImage
                src="/tutorial/steam-menu-go-offline.png"
                filename="steam-menu-go-offline.png"
                caption="2. Then click Go Offline…"
              />
            </li>
            <li>
              Confirm the offline indicator before launching anything.
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <TutorialImage
                  src="/tutorial/offline-indicator-confirmed.png"
                  filename="offline-indicator-confirmed.png"
                  caption="✅ Offline Mode confirmed — safe to launch"
                />
                <TutorialImage
                  src="/tutorial/offline-indicator-still-online.png"
                  filename="offline-indicator-still-online.png"
                  caption="❌ Still online — repeat step 1, don't launch yet"
                />
              </div>
            </li>
          </ol>
          <p className="well p-4 text-sm leading-relaxed text-ink-dim">
            Make sure the game isn&apos;t already open while you switch to
            offline mode — close it first, switch, then launch.
          </p>

          {/*
            Stay logged in. Adopted 2026-09-09 from the supplier's own Denuvo
            tutorial (its "Activated Offline User" scenario).

            WHY IT EARNS A PLACE: every fresh Steam login needs a new Steam Guard
            code, and on the supplier-sourced games a code is a FINITE per-order
            resource — a buyer who logs in again each session is what exhausts an
            order and blocks the NEXT buyer on it. A buyer parked in offline mode
            with "Remember me" never asks for a second code. This is plain Steam
            behaviour: no patch, no third-party file.
          */}
          <div className="callout space-y-3 p-5 sm:p-6">
            <h3 className="font-display text-lg font-semibold leading-snug text-ink">
              Stay logged in{" "}
              <span className="pill pill--once ml-1 align-middle font-sans">
                <span className="sr-only">— </span>once, so you never need another code
              </span>
            </h3>
            <p className="text-[0.95rem] leading-relaxed text-ink-dim sm:text-base">
              Set this up once and Steam will open straight into Offline Mode
              every time, already signed in. You should not need a Steam Guard
              code again on this PC.
            </p>
            <ol className="list-decimal space-y-1.5 pl-6 text-[0.95rem] leading-relaxed text-ink-dim marker:font-mono marker:text-accent-light">
              <li>
                When you log in, leave{" "}
                <strong className="text-ink">&ldquo;Remember me&rdquo;</strong>{" "}
                ticked.
              </li>
              <li>Go offline using the three steps above.</li>
              <li>
                Close Steam <strong className="text-ink">completely</strong> —
                right-click the Steam icon near the clock and choose Exit, not
                just the window&apos;s X.
              </li>
              <li>
                Open Steam again. It signs in by itself, still offline, and the
                game is ready to launch.
              </li>
            </ol>
          </div>
          <div className="callout-accent space-y-4 p-5 text-center sm:p-6">
            <p className="font-display text-xl font-semibold text-ink">
              That&apos;s it — you&apos;re all set. Enjoy the game!
            </p>
            <TutorialImage
              src="/tutorial/play-game.png"
              filename="play-game.png"
              caption="You're ready to play"
            />
          </div>
        </section>

        {/* Step 7 — Troubleshooting (single block, not duplicated) */}
        <section id="step-7" className="scroll-mt-20 space-y-5 border-t border-hairline pt-10 first:border-t-0 first:pt-0">
          <h2 className="font-display text-balance text-2xl font-semibold leading-tight sm:text-[2rem]">7. Troubleshooting</h2>
          <p className="text-[0.95rem] leading-relaxed text-ink-dim sm:text-base">
            Seeing &ldquo;Library locked&rdquo; or &ldquo;In use by a family
            member&rdquo;? Open the scenario that matches what you see.{" "}
            <span className="text-ink-dim/75">
              (A screenshot of this error, and one for each scenario below,
              will be added here later.)
            </span>
          </p>

          {/*
            Denuvo landing pad, id="denuvo". The [Auto Delivery] message links
            straight here (DENUVO_URL in lib/fulfillment.ts), so it has to be
            readable WITHOUT expanding anything — an anchor that lands on a
            collapsed <details> shows a one-line summary and nothing else in the
            older in-app webviews Shopee chat opens links in. Scenario 5 below
            keeps the full click-by-click steps; this is the short answer.
          */}
          <div
            id="denuvo"
            className="callout-accent scroll-mt-20 space-y-3 p-5 sm:p-6"
          >
            <h3 className="font-display text-lg font-semibold leading-snug text-ink">
              On some games the FIRST launch has to be online
            </h3>
            <p className="text-[0.95rem] leading-relaxed text-ink-dim sm:text-base">
              A few games check in once, online, the first time they run on your
              PC. You may see{" "}
              <em>
                &ldquo;Steam is currently in Offline Mode. For the first launch
                go in Online Mode&rdquo;
              </em>
              . Go online, launch the game,{" "}
              <strong className="text-ink">wait for the main menu</strong>,
              close it, then go back offline (step 6).
            </p>
            <p className="text-[0.95rem] leading-relaxed text-ink-dim sm:text-base">
              This is a <strong className="text-ink">one-time</strong>{" "}step per
              PC. After it, the game runs offline forever on that PC — full steps
              in Scenario 5 below.
            </p>
          </div>

          <details className="disclosure group callout">
            <summary className="flex cursor-pointer items-start justify-between gap-4 p-4 text-[0.95rem] font-medium leading-snug text-ink sm:p-5">
              <span>
              Scenario 1 — This is my first time activating this game
              </span>
              <ChevronDownIcon size={18} className="chevron mt-0.5 shrink-0 text-ink-dim" />
            </summary>
            <div className="space-y-3 px-4 pb-5 text-[0.95rem] leading-relaxed text-ink-dim sm:px-5">
              <p>
                Someone else on the account is currently playing a different
                game. Wait until the account is free, then follow step 5
                (Activate the game) again.
              </p>
              <p>
                Please don&apos;t fetch a new Steam Guard code for this — a code
                cannot unlock a library that someone else is using, so it will
                not help.
              </p>
              <p>
                If it&apos;s urgent, message us on Shopee chat with your Order
                ID and we&apos;ll check availability.
              </p>
            </div>
          </details>

          <details className="disclosure group callout">
            <summary className="flex cursor-pointer items-start justify-between gap-4 p-4 text-[0.95rem] font-medium leading-snug text-ink sm:p-5">
              <span>
              Scenario 2 — I already activated this game before, and it&apos;s
              locked again
              </span>
              <ChevronDownIcon size={18} className="chevron mt-0.5 shrink-0 text-ink-dim" />
            </summary>
            <div className="space-y-3 px-4 pb-5 text-[0.95rem] leading-relaxed text-ink-dim sm:px-5">
              {/*
                This used to say "get a fresh code and log in again". Corrected
                2026-09-09: a locked library is NOT an auth failure, so a new
                code cannot clear it — and on the supplier-sourced games each
                code is one of a small, finite per-order allowance shared with
                every other buyer on that account. The old wording sent blocked
                buyers into a fetch-retry loop that spent that allowance on a
                problem codes do not touch, which is exactly how two orders were
                exhausted. Do not restore it.
              */}
              <p>
                Another buyer is using the account right now.{" "}
                <strong className="text-ink">
                  A new password or Steam Guard code will not fix this
                </strong>{" "}
                — it is not a login problem, so please don&apos;t log in again.
              </p>
              <p>
                Close the game, check you are in Offline Mode (step 6), and
                launch it again from there. If it is still locked, message us on
                Shopee chat with your Order ID and we will sort it out for you.
              </p>
            </div>
          </details>

          <details className="disclosure group callout">
            <summary className="flex cursor-pointer items-start justify-between gap-4 p-4 text-[0.95rem] font-medium leading-snug text-ink sm:p-5">
              <span>
              Scenario 3 — I&apos;ve already set everything up and gone
              offline before, but it&apos;s still locked
              </span>
              <ChevronDownIcon size={18} className="chevron mt-0.5 shrink-0 text-ink-dim" />
            </summary>
            <div className="space-y-3 px-4 pb-5 text-[0.95rem] leading-relaxed text-ink-dim sm:px-5">
              <p>
                Make sure you actually went offline (step 6) before opening
                the game — if Steam is online, the account looks
                &ldquo;in use&rdquo; to Steam even if no one else is actively
                playing. Go offline first, then launch.
              </p>
              <p>
                Still stuck after that? Message us on Shopee chat with your
                Order ID — don&apos;t rush to leave a bad rating, we can
                usually fix this within minutes.
              </p>
            </div>
          </details>

          <details className="disclosure group callout">
            <summary className="flex cursor-pointer items-start justify-between gap-4 p-4 text-[0.95rem] font-medium leading-snug text-ink sm:p-5">
              <span>
              Scenario 4 — I can&apos;t log in at all
              </span>
              <ChevronDownIcon size={18} className="chevron mt-0.5 shrink-0 text-ink-dim" />
            </summary>
            <div className="space-y-3 px-4 pb-5 text-[0.95rem] leading-relaxed text-ink-dim sm:px-5">
              <p>
                Double-check the username and password are exactly what we
                gave you — not your own personal Steam account. If those are
                correct and it still won&apos;t log in, the account may be{" "}
                <strong className="text-ink">overloaded</strong> (too many
                buyers on it right now).
              </p>
              <p>
                Message us on Shopee chat with your Order ID. We&apos;ll
                assign you a different account for the same game — you&apos;ll
                get new login details, but your Order ID stays the same.
              </p>
            </div>
          </details>

          {/*
            Scenario 5 — the Denuvo first-launch wall.

            WHY THIS IS HERE: the happy path in step 5 already launches the game
            once while online, which is exactly what Denuvo needs. But a buyer who
            goes offline first, reinstalls, or moves to a second PC lands on this
            dialog with nothing in the tutorial matching its wording, and the four
            scenarios above are all about the account being "locked" or "in use" —
            none of them fit. FACT-V 2026-09-09: 10 of our 48 catalogue games carry
            a Denuvo drm_notice on Steam.
          */}
          <details className="disclosure group callout">
            <summary className="flex cursor-pointer items-start justify-between gap-4 p-4 text-[0.95rem] font-medium leading-snug text-ink sm:p-5">
              <span>
              Scenario 5 — &ldquo;Steam is currently in Offline Mode. For the
              first launch go in Online Mode&rdquo;
              </span>
              <ChevronDownIcon size={18} className="chevron mt-0.5 shrink-0 text-ink-dim" />
            </summary>
            <div className="space-y-3 px-4 pb-5 text-[0.95rem] leading-relaxed text-ink-dim sm:px-5">
              <p>
                This is normal and it is a{" "}
                <strong className="text-ink">one-time</strong>{" "}step. A few games
                need to check in once, online, the first time they run on your
                PC. After that they work offline forever on that PC.
              </p>
              <ol className="list-decimal space-y-1.5 pl-6 marker:font-mono marker:text-accent-light">
                <li>
                  Click <strong className="text-ink">&ldquo;Steam&rdquo;</strong>{" "}
                  at the top-left, then{" "}
                  <strong className="text-ink">&ldquo;Go Online…&rdquo;</strong>.
                </li>
                <li>
                  If it asks for a Steam Guard code, get a fresh one the same way
                  you did when you first logged in.
                </li>
                <li>
                  Launch the game and{" "}
                  <strong className="text-ink">
                    wait until it reaches the main menu
                  </strong>
                  . Closing it at the loading screen is too early — the check
                  happens at the menu.
                </li>
                <li>
                  Close the game, then go back offline using step 6, and play
                  normally from now on.
                </li>
              </ol>
              <p className="rounded-xl bg-white/[0.04] p-3.5 text-sm shadow-[inset_0_0_0_1px_rgb(199_184_236/0.12)]">
                <strong className="text-ink">Be quick while you are online.</strong>{" "}
                Only one person can use the account at a time, so if someone else
                is playing, one of you gets logged out. Go online, launch, reach
                the menu, close, go offline.
              </p>
              <p>
                Repeat this once on each new PC. If you keep seeing it on the
                same PC after reaching the main menu, message us on Shopee chat
                with your Order ID.
              </p>
            </div>
          </details>

          {/*
            Scenario 6 — the offline update wall. Adopted 2026-09-09 from the
            supplier's Denuvo tutorial ("Future Action: what to do when Steam asks
            for an update"). Launching the installed executable directly is plain
            Windows behaviour, not a patch or a bypass.
          */}
          <details className="disclosure group callout">
            <summary className="flex cursor-pointer items-start justify-between gap-4 p-4 text-[0.95rem] font-medium leading-snug text-ink sm:p-5">
              <span>
              Scenario 6 — Steam wants to update the game, but I&apos;m offline
              </span>
              <ChevronDownIcon size={18} className="chevron mt-0.5 shrink-0 text-ink-dim" />
            </summary>
            <div className="space-y-3 px-4 pb-5 text-[0.95rem] leading-relaxed text-ink-dim sm:px-5">
              <p>
                Steam will not launch a game with an update waiting. You have two
                options.
              </p>
              <p>
                <strong className="text-ink">Play now, without updating:</strong>{" "}
                make sure you are offline, then right-click the game in your
                Library → <strong className="text-ink">Manage</strong> →{" "}
                <strong className="text-ink">Browse local files</strong>, and open
                the game&apos;s own <code>.exe</code> from that folder. It starts
                the copy you already have.
              </p>
              <p>
                <strong className="text-ink">Or update properly:</strong>{" "}go
                online, let the update finish, launch once to the main menu, then
                go back offline — the same routine as Scenario 5.
              </p>
              <p className="rounded-xl bg-white/[0.04] p-3.5 text-sm shadow-[inset_0_0_0_1px_rgb(199_184_236/0.12)]">
                To stop this happening again, set the game&apos;s{" "}
                <strong className="text-ink">Automatic Updates</strong>{" "}to
                &ldquo;Only update this game when I launch it&rdquo; — see step 4.
              </p>
            </div>
          </details>
        </section>

        {/* Step 8 — FAQ */}
        <section id="step-8" className="scroll-mt-20 space-y-5 border-t border-hairline pt-10 first:border-t-0 first:pt-0">
          <h2 className="font-display text-balance text-2xl font-semibold leading-tight sm:text-[2rem]">8. FAQ</h2>
          <dl className="divide-y divide-hairline">
            <div className="space-y-1.5 py-4 first:pt-0">
              <dt className="font-medium text-ink">
                Can I play at the same time as another buyer?
              </dt>
              <dd className="text-[0.95rem] leading-relaxed text-ink-dim">
                No — this is a shared account. If two people try to play at
                once, one gets logged out. Not a bug.
              </dd>
            </div>
            <div className="space-y-1.5 py-4 first:pt-0">
              <dt className="font-medium text-ink">
                My save is missing — what happened?
              </dt>
              <dd className="text-[0.95rem] leading-relaxed text-ink-dim">
                Almost always Steam Cloud was still on. See step 4 — disable
                it every session to protect your progress.
              </dd>
            </div>
            <div className="space-y-1.5 py-4 first:pt-0">
              <dt className="font-medium text-ink">
                Do I need a new code every time I log in?
              </dt>
              <dd className="text-[0.95rem] leading-relaxed text-ink-dim">
                Yes. Get a fresh Steam Guard code from the{" "}
                <Link href="/" className="link">
                  lookup page
                </Link>{" "}
                each time — old codes expire.
              </dd>
            </div>
            <div className="space-y-1.5 py-4 first:pt-0">
              <dt className="font-medium text-ink">
                Can I change the account password or turn off Steam Guard?
              </dt>
              <dd className="text-[0.95rem] leading-relaxed text-ink-dim">
                No — that locks everyone else out, including you next time.
                See the{" "}
                <Link href="/terms" className="link">
                  Terms &amp; Refund Policy
                </Link>
                .
              </dd>
            </div>
            <div className="space-y-1.5 py-4 first:pt-0">
              <dt className="font-medium text-ink">
                The account shows banned or unavailable — now what?
              </dt>
              <dd className="text-[0.95rem] leading-relaxed text-ink-dim">
                Message us on Shopee chat with your Order ID. See the{" "}
                <Link href="/terms" className="link">
                  Refund Policy
                </Link>{" "}
                for the replacement/refund timeline.
              </dd>
            </div>
          </dl>
        </section>

        {/* TODO(i18n): a real Bahasa Malaysia version of this tutorial is a
            genuine differentiator (competitor's "steammy" link is a dead
            alias to the same English page) — but it needs a deliberate,
            native-quality translation pass, not auto-translated copy on a
            page real paying customers rely on. Not built in this pass. */}

        <div className="border-t border-hairline pt-6">
          <Link href="/" className="link-quiet no-underline">
            <ArrowLeftIcon size={16} />
            Back to lookup
          </Link>
        </div>
        </div>
      </main>

      <SiteFooter />
    </div>
  );
}
