"use client";

import Link from "next/link";
import { Suspense, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Logo } from "@/components/Logo";
import { AlertIcon, ArrowRightIcon } from "@/components/Icons";

export default function AdminLoginPage() {
  return (
    <Suspense fallback={null}>
      <AdminLoginForm />
    </Suspense>
  );
}

function AdminLoginForm() {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Blocks a double submit while the request is in flight: every failed
  // attempt counts against the login throttle (lib/login-throttle.ts).
  const [pending, setPending] = useState(false);
  const router = useRouter();
  const searchParams = useSearchParams();

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setPending(true);

    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });

      if (!res.ok) {
        const data = await res.json();
        setError(data.error ?? "Login failed");
        return;
      }

      router.push(searchParams.get("next") ?? "/admin");
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="bg-dopamine flex min-h-screen items-center justify-center px-4 py-10 text-ink [color-scheme:dark] supports-[height:100dvh]:min-h-dvh">
      <div className="frame w-full max-w-[26rem]">
        <form onSubmit={handleSubmit} className="panel p-6 sm:p-8">
          <div className="flex items-center gap-2.5">
            <Logo size={30} />
            <span className="font-display text-lg font-semibold">GameShare</span>
            <span className="pill pill--once ml-auto">Owner console</span>
          </div>

          <h1 className="font-display mt-8 text-3xl font-semibold leading-tight">
            Admin login
          </h1>
          <p className="mt-2 text-sm text-ink-dim">
            For the shop owner only. Buyers get their code on the{" "}
            <Link href="/" className="link">
              main page
            </Link>
            .
          </p>

          <label className="mt-7 block">
            <span className="mb-2 block text-xs font-medium text-ink-dim">Password</span>
            <input
              type="password"
              autoComplete="current-password"
              className="field font-sans tracking-normal"
              placeholder="Password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              autoFocus
            />
          </label>

          <button
            type="submit"
            disabled={pending}
            className="btn btn-primary mt-5 w-full justify-between"
          >
            <span>{pending ? "Checking…" : "Log in"}</span>
            <span className="btn-icon">
              <ArrowRightIcon size={18} />
            </span>
          </button>

          {error && (
            <p
              className="alert-bad mt-4 flex items-start gap-2.5 px-4 py-3 text-sm"
              role="alert"
            >
              <AlertIcon className="mt-px shrink-0" />
              {error}
            </p>
          )}
        </form>
      </div>
    </main>
  );
}
