"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState, useEffect } from "react";
import { usePathname } from "next/navigation";
import { Toaster } from "sonner";
import { useUIStore } from "@/stores/ui.store";
import { getThemeDefinition } from "@/lib/themes";

function getRouteTitle(pathname: string | null): string {
  if (!pathname) return "Testing Agent — Autonomous QA";
  if (pathname === "/dashboard") return "Dashboard | Testing Agent";
  if (pathname === "/login") return "Sign In | Testing Agent";
  if (pathname === "/websites") return "Websites | Testing Agent";
  if (pathname.startsWith("/websites/") && pathname.endsWith("/config")) {
    return "Website Config | Testing Agent";
  }
  if (pathname === "/tasks") return "Tasks | Testing Agent";
  if (pathname.startsWith("/tasks/")) return "Task Details | Testing Agent";
  if (pathname.startsWith("/runs/")) return "Live Run | Testing Agent";
  if (pathname === "/reports/compare") return "Compare Reports | Testing Agent";
  if (pathname === "/reports") return "Reports | Testing Agent";
  if (pathname.startsWith("/reports/")) return "Test Report | Testing Agent";
  if (pathname === "/users") return "Users | Testing Agent";
  if (pathname.startsWith("/settings/providers")) return "AI Providers · Settings | Testing Agent";
  if (pathname.startsWith("/settings/themes")) return "Themes · Settings | Testing Agent";
  if (pathname.startsWith("/settings")) return "Settings | Testing Agent";
  return "Testing Agent — Autonomous QA";
}

function ThemeSync() {
  const { theme, themePreset } = useUIStore();
  const pathname = usePathname();

  useEffect(() => {
    const root = document.documentElement;
    if (theme === "dark") {
      root.classList.add("dark");
    } else {
      root.classList.remove("dark");
    }
    root.dataset.theme = themePreset || "azure";

    const def = getThemeDefinition(themePreset);
    const palette =
      theme === "dark"
        ? { topbarBg: "#000000", primary: "#4C9AFF", primaryText: "#010B13" }
        : def.palette;

    // Sync browser theme-color (supported in Safari, PWA titlebars, mobile Chrome)
    let meta = document.querySelector('meta[name="theme-color"]') as HTMLMetaElement | null;
    if (!meta) {
      meta = document.createElement("meta");
      meta.name = "theme-color";
      document.head.appendChild(meta);
    }
    meta.content = palette.topbarBg;

    // Sync browser tab favicon fill color with active theme
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none"><rect width="32" height="32" rx="8" fill="${palette.primary}"/><path d="M16 6.2L8.2 9.6V15.3C8.2 20.4 11.5 24.9 16 26.2C20.5 24.9 23.8 20.4 23.8 15.3V9.6L16 6.2Z" stroke="${palette.primaryText}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M12.6 16.2L14.9 18.5L19.7 13.5" stroke="${palette.primaryText}" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/><circle cx="24.5" cy="7.5" r="2" fill="${palette.primaryText}" opacity="0.85"/></svg>`;
    const encoded = `data:image/svg+xml,${encodeURIComponent(svg)}`;
    let iconLink = document.querySelector('link[rel="icon"]') as HTMLLinkElement | null;
    if (!iconLink) {
      iconLink = document.createElement("link");
      iconLink.rel = "icon";
      document.head.appendChild(iconLink);
    }
    iconLink.type = "image/svg+xml";
    iconLink.href = encoded;
  }, [theme, themePreset]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    if (!document.title.startsWith("[Action Needed] ")) {
      document.title = getRouteTitle(pathname);
    }
  }, [pathname]);

  return null;
}

export function Providers({ children }: { children: React.ReactNode }) {
  const [qc] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { staleTime: 30_000, retry: 1 },
        },
      }),
  );
  return (
    <QueryClientProvider client={qc}>
      <ThemeSync />
      {children}
      <Toaster position="bottom-right" richColors closeButton />
    </QueryClientProvider>
  );
}
