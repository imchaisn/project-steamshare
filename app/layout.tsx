import type { Metadata, Viewport } from "next";
import { Bricolage_Grotesque, Geist, Geist_Mono } from "next/font/google";
import { AmbientField } from "@/components/AmbientField";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

// Display face for buyer-page headings only (the .font-display class in
// app/globals.css). Bricolage's optical-size axis tightens it at large sizes
// and opens it up small, so one family covers the hero and the card titles.
// Body copy stays Geist, so admin pages are unaffected.
const bricolage = Bricolage_Grotesque({
  variable: "--font-bricolage",
  subsets: ["latin"],
  axes: ["opsz"],
});

export const viewport: Viewport = {
  // Paints the phone's browser chrome in the page's own violet instead of
  // white, so the page does not look like it starts below a bright bar.
  themeColor: "#1b0e2e",
};

export const metadata: Metadata = {
  // Was still create-next-app's placeholder, which meant the live lookup page
  // showed "Create Next App" in the tab and in link previews.
  title: "GameShare — Get your login code",
  description:
    // Order ID only: the lookup form has one field (see lib/fulfillment.ts).
    "Enter your Shopee Order ID to get your login details and a live Steam Guard code.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    // data-scroll-behavior="smooth": Next 16 no longer resets scroll-behavior
    // to auto on route changes by itself. With this attribute it does, so the
    // smooth anchor glide in app/globals.css never animates a page navigation
    // (node_modules/next/dist/docs/01-app/02-guides/upgrading/version-16.md).
    <html
      lang="en"
      data-scroll-behavior="smooth"
      className={`${geistSans.variable} ${geistMono.variable} ${bricolage.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">
        {/* Fixed background layer for every page — see app/globals.css. */}
        <AmbientField />
        {children}
      </body>
    </html>
  );
}
