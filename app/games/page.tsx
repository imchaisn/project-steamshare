import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { ArrowUpRightIcon } from "@/components/Icons";
import { SiteFooter } from "@/components/SiteFooter";
import { SiteHeader } from "@/components/SiteHeader";
import { catalogueEntry, helpLink, shopeeUrl } from "@/lib/catalogue";
import { createAdminClient } from "@/utils/supabase/admin";

export const metadata: Metadata = {
  title: "Game Library — GameShare",
  description:
    "Every game GameShare stocks shared Steam account access for. Buy on Shopee, then get your login and a live Steam Guard code here.",
};

/**
 * The library is read from the `games` table rather than from the static
 * CATALOGUE list, so a game added to the database shows up here without a code
 * change. CATALOGUE only supplies what the table cannot: art, genre, and
 * whether the game is actually purchasable today.
 *
 * A game with no CATALOGUE entry still renders, deliberately -- with no art and
 * an "art coming soon" note. Dropping it would make a newly-added game silently
 * invisible, which is the same failure mode as the unmapped Shopee listing
 * documented in CHECKPOINT.md: wrong, and quiet about it.
 */
// Without this the page is prerendered once at build, and a new `games` row
// would need a deploy after all. A failed refresh keeps serving the last good page.
export const revalidate = 3600;

export default async function GamesPage() {
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("games")
    .select("id, title, steam_app_id")
    .order("title");

  if (error) {
    throw new Error(`Could not load the game library: ${error.message}`);
  }

  const games = (data ?? []).map((g) => ({ ...g, entry: catalogueEntry(g.steam_app_id) }));
  const buyable = games.filter((g) => g.entry?.shopeeItemId).length;

  return (
    // Header and footer sit OUTSIDE <main> so they keep their banner and
    // contentinfo landmarks. min-h-screen is the fallback for WebViews older
    // than Chrome 108, which drop dvh.
    <div className="bg-dopamine flex min-h-screen flex-col text-ink supports-[height:100dvh]:min-h-dvh">
      <SiteHeader />

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 pt-12 sm:px-6 sm:pt-20 lg:pt-24">
        <header className="rise grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,24rem)] lg:items-end lg:gap-16">
          <h1 className="font-display text-balance text-[2.75rem] font-semibold leading-[1] sm:text-6xl lg:text-[5.25rem]">
            Game Library
          </h1>
          {/* The count stays inside the sentence, as it was before the
              redesign: a standalone badge drew the eye to how many titles
              cannot be bought, and reused the tutorial's "once" pill style. */}
          <p className="text-pretty leading-relaxed text-ink-dim sm:text-lg lg:pb-2">
            Shared Steam account access, delivered within 24 hours of your Shopee
            order. {buyable} of {games.length} titles are on the shop right now.
          </p>
        </header>

        <ul className="mt-12 grid grid-cols-1 gap-5 sm:mt-16 sm:grid-cols-2 lg:grid-cols-3 lg:gap-6">
          {games.map((game, index) => {
            const { entry } = game;
            const itemId = entry?.shopeeItemId;
            /*
             * Attaches to the `games` row, NOT to the CATALOGUE entry. See
             * lib/catalogue.ts for what this link is and the warning on it.
             */
            const help = helpLink(game.steam_app_id);
            return (
              <li key={game.id} className="frame frame--tight lift flex">
                <div className="panel flex w-full flex-col overflow-hidden">
                  <div className="relative overflow-hidden rounded-t-[inherit]">
                    {entry ? (
                      <Image
                        src={`/games/${entry.slug}.png`}
                        alt={`${game.title} — key art`}
                        width={1200}
                        height={675}
                        className="lift-img aspect-video w-full object-cover"
                        sizes="(min-width: 1024px) 33vw, (min-width: 640px) 50vw, 100vw"
                        // The first row is above the fold on every width; Next
                        // flagged it as the LCP image while it was lazy-loaded.
                        loading={index < 3 ? "eager" : undefined}
                      />
                    ) : (
                      <div className="flex aspect-video items-center justify-center bg-surface-0/60 px-4 text-center text-xs text-ink-dim">
                        Art coming soon
                      </div>
                    )}
                  </div>

                  <div className="flex flex-1 flex-col gap-5 p-5">
                    <div className="space-y-1.5">
                      <h2 className="font-display text-lg font-semibold leading-tight">
                        {game.title}
                      </h2>
                      <p className="text-xs font-medium uppercase tracking-[0.08em] text-ink-dim">
                        {entry?.genre ?? "Steam PC game"}
                      </p>
                    </div>

                    <div className="mt-auto">
                      {itemId ? (
                        <a
                          href={shopeeUrl(itemId)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn btn-primary w-full justify-between text-sm"
                        >
                          <span>Buy on Shopee</span>
                          <span className="btn-icon">
                            <ArrowUpRightIcon size={18} />
                          </span>
                        </a>
                      ) : (
                        <span className="btn w-full cursor-default text-sm font-medium text-ink-dim shadow-[inset_0_0_0_1px_rgb(199_184_236/0.14)]">
                          Not on Shopee right now
                        </span>
                      )}

                      {/*
                       * rel="nofollow" so this outbound link passes no ranking
                       * signal; it is a support link, not an endorsement, and it
                       * is not something we want crawlers treating as a citation.
                       */}
                      {help ? (
                        <a
                          href={help.url}
                          target="_blank"
                          rel="nofollow noopener noreferrer"
                          className="link-quiet mt-1 w-full justify-center text-xs"
                        >
                          {help.label}
                        </a>
                      ) : null}
                    </div>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>

        <p className="mt-16 text-sm text-ink-dim">
          Already ordered?{" "}
          <Link href="/" className="link font-medium">
            Get your login code
          </Link>
          {" · "}
          <Link href="/terms" className="link">
            Terms &amp; refund policy
          </Link>
        </p>
      </main>

      <SiteFooter />
    </div>
  );
}
