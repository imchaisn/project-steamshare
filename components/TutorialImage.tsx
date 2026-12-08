"use client";

import { useEffect, useRef, useState } from "react";

interface TutorialImageProps {
  /** Path under /public, e.g. "/tutorial/steam-login-screen.png" */
  src: string;
  /** Filename shown in the placeholder, e.g. "steam-login-screen.png" */
  filename: string;
  /** Caption shown under the image and inside the placeholder box */
  caption: string;
}

/**
 * Renders a real screenshot the instant a matching file exists at `src`
 * under public/tutorial/ — no code change needed to "activate" it.
 * Until then, shows a clearly-labeled placeholder (never a broken-image
 * icon, never a fabricated fake screenshot).
 */
export function TutorialImage({ src, filename, caption }: TutorialImageProps) {
  const [status, setStatus] = useState<"loading" | "ok" | "missing">("loading");
  const imgRef = useRef<HTMLImageElement>(null);

  // This page is server-rendered, so the <img> tag (with its real src)
  // exists in the HTML before React hydrates. A small local image often
  // finishes loading natively before React attaches the onLoad listener —
  // that load event fires and is silently missed, leaving the placeholder
  // stuck forever even though the image genuinely loaded. Checking
  // `.complete` on mount catches exactly that race.
  useEffect(() => {
    const img = imgRef.current;
    if (img?.complete) {
      setStatus(img.naturalWidth > 0 ? "ok" : "missing");
    }
  }, []);

  return (
    <figure className="mt-3 space-y-2.5">
      <div className="relative aspect-video w-full overflow-hidden rounded-2xl bg-surface-0/70 shadow-[inset_0_0_0_1px_rgb(199_184_236/0.12),0_18px_36px_-24px_rgb(6_2_14/0.9)]">
        {status !== "ok" && (
          <div className="absolute inset-2 flex flex-col items-center justify-center gap-2.5 rounded-xl border border-dashed border-line-dim p-4 text-center">
            <span className="text-pretty text-xs text-ink-dim">{caption}</span>
            <code className="rounded-md bg-surface-2 px-2 py-0.5 font-mono text-[11px] text-ink-dim">
              {filename}
            </code>
            <span className="text-[10px] font-medium uppercase tracking-[0.14em] text-ink-dim/70">
              screenshot pending
            </span>
          </div>
        )}
        {/* eslint-disable-next-line @next/next/no-img-element -- intentional
            plain <img>: onLoad/onError feature-detects a public/ file that
            may be added post-deploy, which next/image's build-time
            optimizer can't do. */}
        <img
          ref={imgRef}
          src={src}
          alt={caption}
          className={`h-full w-full object-contain transition-opacity duration-500 ${
            status === "ok" ? "opacity-100" : "opacity-0"
          }`}
          onLoad={() => setStatus("ok")}
          onError={() => setStatus("missing")}
        />
      </div>
      <figcaption className="text-xs leading-relaxed text-ink-dim">{caption}</figcaption>
    </figure>
  );
}
