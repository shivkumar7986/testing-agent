"use client";

import React, { useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { io } from "socket.io-client";
import { Bell, BellOff } from "lucide-react";
import { toast } from "sonner";
import { getWsUrl } from "@/lib/apiBase";
import { useAuthStore } from "@/stores/auth.store";
import { cn } from "@/lib/utils";
import { title } from "process";

const USE_MOCKS = process.env.NEXT_PUBLIC_USE_MOCKS === "true";
const ALERTS_PREF_KEY = "sentinel:desktop_alerts";
const ALERTS_SOUND_KEY = "sentinel:desktop_sound";
const ALERTS_PREF_EVENT = "sentinel:alerts_pref_changed";
const NOTIF_DEDUPE_WINDOW_MS = 8000;

interface GlobalAlertEnvelope {
  runId: string;
  event: string;
  payload: any;
}

function isNotificationApiSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    window.isSecureContext &&
    typeof Notification !== "undefined"
  );
}

function areDesktopAlertsEnabled(): boolean {
  return isNotificationApiSupported() && Notification.permission === "granted";
}

function claimCrossTabDedupe(dedupeKey: string): boolean {
  if (typeof window === "undefined") return true;
  const storageKey = `sentinel:notif:${dedupeKey}`;
  const now = Date.now();
  try {
    const prevRaw = localStorage.getItem(storageKey);
    if (prevRaw) {
      const prevTs = Number(prevRaw);
      if (Number.isFinite(prevTs) && now - prevTs < NOTIF_DEDUPE_WINDOW_MS) {
        return false;
      }
    }
    localStorage.setItem(storageKey, String(now));
    if (localStorage.length > 80) {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith("sentinel:notif:")) {
          const ts = Number(localStorage.getItem(k) || "0");
          if (!Number.isFinite(ts) || now - ts > 60_000) {
            localStorage.removeItem(k);
          }
        }
      }
    }
  } catch {
    // ignore storage quota / private mode failures
  }
  return true;
}

function playSubtleChime(): void {
  if (typeof window === "undefined") return;
  try {
    if (localStorage.getItem(ALERTS_SOUND_KEY) === "0") return;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const tones = [
      { freq: 587.33, start: 0, dur: 0.09 },
      { freq: 880.0, start: 0.1, dur: 0.14 },
    ];
    for (const tone of tones) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(tone.freq, now + tone.start);
      gain.gain.setValueAtTime(0.001, now + tone.start);
      gain.gain.exponentialRampToValueAtTime(0.06, now + tone.start + 0.02);
      gain.gain.exponentialRampToValueAtTime(
        0.0001,
        now + tone.start + tone.dur,
      );
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + tone.start);
      osc.stop(now + tone.start + tone.dur);
    }
    setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 450);
  } catch {
    // Audio playback can be blocked cleanly without autoplay gesture
  }
}

export function RunNotificationBridge() {
  const accessToken = useAuthStore((s) => s.accessToken);
  const pathname = usePathname();
  const router = useRouter();
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;

  const routerRef = useRef(router);
  routerRef.current = router;

  const baseTitleRef = useRef<string>("");

  useEffect(() => {
    if (!isNotificationApiSupported() || Notification.permission !== "default")
      return;
    const requestOnce = () => {
      void Notification.requestPermission().catch(() => {});
    };
    window.addEventListener("pointerdown", requestOnce, { once: true });
    return () => {
      window.removeEventListener("pointerdown", requestOnce);
    };
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    if (!document.title.startsWith("[Action Needed] ")) {
      baseTitleRef.current = document.title;
    }
  }, [pathname]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    if (!baseTitleRef.current) {
      baseTitleRef.current = document.title.replace(
        /^\[Action Needed\]\s*/,
        "",
      );
    }

    const restoreTitle = () => {
      if (
        document.title.startsWith("[Action Needed] ") &&
        baseTitleRef.current
      ) {
        document.title = baseTitleRef.current;
      }
    };

    const onVisChange = () => {
      if (!document.hidden) {
        restoreTitle();
      }
    };

    document.addEventListener("visibilitychange", onVisChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisChange);
      restoreTitle();
    };
  }, []);

  useEffect(() => {
    if (USE_MOCKS || !accessToken) return;

    const socket = io(getWsUrl(), {
      auth: { token: accessToken },
      reconnectionAttempts: 8,
      reconnectionDelay: 1500,
      reconnectionDelayMax: 10_000,
    });

    const sendOsNotification = (opts: {
      dedupeKey: string;
      tag: string;
      title: string;
      body: string;
      runId: string;
      requireInteraction?: boolean;
      chime?: boolean;
    }) => {
      if (!areDesktopAlertsEnabled()) return;
      if (!claimCrossTabDedupe(opts.dedupeKey)) return;
      if (opts.chime) playSubtleChime();
      try {
        const notif = new Notification(opts.title, {
          body: opts.body,
          tag: opts.tag,
          requireInteraction: Boolean(opts.requireInteraction),
        });
        notif.onclick = () => {
          try {
            window.focus();
            routerRef.current.push(`/runs/${opts.runId}`);
            notif.close();
          } catch {
            // ignore navigation errors
          }
        };
      } catch {
        // ignore browser notification runtime restrictions
      }
    };

    const onAlertEvent = ({ runId, event, payload }: GlobalAlertEnvelope) => {
      if (!runId || !event) return;
      const curPath = pathnameRef.current || "";
      const isViewingRun = curPath === `/runs/${runId}`;
      const isHidden =
        typeof document !== "undefined" ? document.hidden : false;
      const shouldSendOs = isHidden || !isViewingRun;

      if (
        event === "run.credential_resolved" ||
        event === "run.otp_resolved" ||
        event === "run.approval_resolved" ||
        event === "run.finished" ||
        event === "run.cancelled"
      ) {
        if (
          typeof document !== "undefined" &&
          document.title.startsWith("[Action Needed] ") &&
          baseTitleRef.current
        ) {
          document.title = baseTitleRef.current;
        }
      }

      if (event === "run.credential_required") {
        const p = payload || {};
        const websiteName = p.websiteName || "Target Website";
        const title =
          p.purpose === "registration"
            ? `Registration Input Needed — ${websiteName}`
            : `Select Login Account — ${websiteName}`;
        const runPrefix = p.runNumber ? `Run #${p.runNumber}` : "Run";
        const taskPart = p.taskTitle ? ` · ${p.taskTitle}` : "";
        const body = `${runPrefix}${taskPart} — ${p.reason || "Credentials required to continue."}`;

        if (isHidden && typeof document !== "undefined") {
          if (!document.title.startsWith("[Action Needed] ")) {
            baseTitleRef.current = document.title;
            document.title = `[Action Needed] ${baseTitleRef.current}`;
          }
        }
        if (shouldSendOs) {
          sendOsNotification({
            dedupeKey: `cred:${runId}:${p.requestId || "prompt"}`,
            tag: `sentinel-${runId}-${p.requestId || "cred"}`,
            title,
            body,
            runId,
            requireInteraction: true,
            chime: true,
          });
        }
        return;
      }

      if (event === "run.otp_required") {
        const p = payload || {};
        const websiteName = p.websiteName || "Target Website";
        const title = `OTP Required — ${websiteName}`;
        const runPrefix = p.runNumber ? `Run #${p.runNumber}` : "Run";
        const taskPart = p.taskTitle ? ` · ${p.taskTitle}` : "";
        const body = `${runPrefix}${taskPart} — ${p.reason || "Enter verification code to continue."}`;

        if (isHidden && typeof document !== "undefined") {
          if (!document.title.startsWith("[Action Needed] ")) {
            baseTitleRef.current = document.title;
            document.title = `[Action Needed] ${baseTitleRef.current}`;
          }
        }
        if (shouldSendOs) {
          sendOsNotification({
            dedupeKey: `otp:${runId}:${p.requestId || "otp"}`,
            tag: `sentinel-${runId}-${p.requestId || "otp"}`,
            title,
            body,
            runId,
            requireInteraction: true,
            chime: true,
          });
        }
        return;
      }

      if (event === "run.approval_required") {
        const p = payload || {};
        const websiteName = p.websiteName || "Target Website";
        const title = `Approval Needed — ${websiteName}`;
        const runPrefix = p.runNumber ? `Run #${p.runNumber}` : "Run";
        const taskPart = p.taskTitle ? ` · ${p.taskTitle}` : "";
        const body = `${runPrefix}${taskPart} — ${p.reason || p.elementLabel || "Destructive action approval needed."}`;

        if (isHidden && typeof document !== "undefined") {
          if (!document.title.startsWith("[Action Needed] ")) {
            baseTitleRef.current = document.title;
            document.title = `[Action Needed] ${baseTitleRef.current}`;
          }
        }
        if (shouldSendOs) {
          sendOsNotification({
            dedupeKey: `appr:${runId}:${p.approvalId || "appr"}`,
            tag: `sentinel-${runId}-${p.approvalId || "appr"}`,
            title,
            body,
            runId,
            requireInteraction: true,
            chime: true,
          });
        }
        return;
      }

      if (event === "run.finished") {
        const p = payload || {};
        const runNum = p.runNumber ? `#${p.runNumber}` : "";
        const taskTitle = p.taskTitle || "Test Run";
        const site = p.websiteName || "Website";
        const headline = p.overview?.headline;

        const items = Array.isArray(p.testScope?.items)
          ? p.testScope.items
          : [];
        const passedCount = items.filter(
          (i: any) => i.status === "passed",
        ).length;

        const failedCount = items.filter(
          (i: any) => i.status === "failed",
        ).length;

        const blockedCount = items.filter(
          (i: any) => i.status === "blocked",
        ).length;

        const skippedCount = items.filter(
          (i: any) => i.status === "skipped" || i.status === "pending",
        ).length;

        let verdict: string = p.status || "failed";
        if (p.status === "cancelled") verdict = "cancelled";
        else if (p.status === "error") verdict = "error";
        else if (failedCount > 0) verdict = "failed";
        else if (passedCount > 0 && (blockedCount > 0 || skippedCount > 0))
          verdict = "partial";
        else if (items.length > 0 && passedCount === 0 && blockedCount > 0)
          verdict = "blocked";
        else if (p.overview?.verdict) verdict = p.overview?.verdict;

        const labelMap: Record<string, string> = {
          passed: "Passed",
          cancelled: "Stopped",
          partial: "Partially tested",
          blocked: "Could not complete",
          error: "Run error",
          failed: "Failed",
        };

        const label = labelMap[verdict] || "Finished";
        const title = `Run ${runNum} ${label} - ${taskTitle}`.replace(
          /\s+/g,
          " ",
        );
        const body =
          headline ||
          (verdict === "passed"
            ? `Passed${typeof p.passRate === "number" ? ` (${p.passRate}%)` : ""} on ${site}`
            : `Finished with status "${label}" on ${site}`);

        if (shouldSendOs) {
          sendOsNotification({
            dedupeKey: `done:${runId}:${verdict}`,
            tag: `sentinel-${runId}-finished`,
            title,
            body,
            runId,
            requireInteraction: false,
            chime: verdict === "failed" || verdict === "error",
          });
        } else {
          if (verdict === "passed") toast.success(title);
          else if (verdict === "cancelled") toast.info(title);
          else if (verdict === "partial" || verdict === "blocked")
            toast.warning(title);
          else toast.error(title);
        }

        return;
      }

      if (event === "run.cancelled") {
        const p = payload || {};
        const runNum = p.runNumber ? `#${p.runNumber}` : "";
        const taskTitle = p.taskTitle || "Test Run";
        const title = `Run ${runNum} Stopped — ${taskTitle}`.replace(
          /\s+/g,
          " ",
        );
        if (shouldSendOs) {
          sendOsNotification({
            dedupeKey: `done:${runId}:cancelled`,
            tag: `sentinel-${runId}-cancelled`,
            title,
            body: `Run was cancelled on ${p.websiteName || "target website"}.`,
            runId,
            requireInteraction: false,
          });
        } else {
          toast.info(title);
        }
      }
    };

    socket.on("alert.event", onAlertEvent);
    return () => {
      socket.off("alert.event", onAlertEvent);
      socket.disconnect();
    };
  }, [accessToken]);

  return null;
}

export function NotificationBellToggle() {
  const [supported, setSupported] = useState(true);
  const [permission, setPermission] = useState<
    "default" | "granted" | "denied"
  >("default");
  const [enabled, setEnabled] = useState(true);

  const refreshState = () => {
    const ok = isNotificationApiSupported();
    setSupported(ok);
    if (!ok) {
      setPermission("denied");
      setEnabled(false);
      return;
    }
    setPermission(Notification.permission);
    try {
      setEnabled(localStorage.getItem(ALERTS_PREF_KEY) !== "0");
    } catch {
      setEnabled(true);
    }
  };

  useEffect(() => {
    refreshState();
    const handler = () => refreshState();
    window.addEventListener(ALERTS_PREF_EVENT, handler);
    window.addEventListener("storage", handler);
    return () => {
      window.removeEventListener(ALERTS_PREF_EVENT, handler);
      window.removeEventListener("storage", handler);
    };
  }, []);

  async function handleToggle() {
    if (!supported) {
      toast.info("Desktop notifications require localhost or HTTPS.");
      return;
    }
    if (permission === "denied") {
      toast.info(
        "Desktop notifications are blocked by your browser site settings.",
      );
      return;
    }
    if (permission === "default") {
      try {
        const result = await Notification.requestPermission();
        setPermission(result);
        if (result === "granted") {
          try {
            localStorage.setItem(ALERTS_PREF_KEY, "1");
          } catch {}
          setEnabled(true);
          window.dispatchEvent(new Event(ALERTS_PREF_EVENT));
          try {
            new Notification("Desktop alerts enabled", {
              body: "You will be notified when runs finish or require input.",
              tag: "sentinel-alerts-enabled",
            });
          } catch {}
        }
      } catch {
        // ignore permission prompt errors
      }
      return;
    }

    const next = !enabled;
    try {
      localStorage.setItem(ALERTS_PREF_KEY, next ? "1" : "0");
    } catch {}
    setEnabled(next);
    window.dispatchEvent(new Event(ALERTS_PREF_EVENT));
    toast.info(next ? "Desktop alerts enabled" : "Desktop alerts muted");
  }

  const isActive = supported && permission === "granted" && enabled;
  const isBlocked = !supported || permission === "denied";

  const tooltip = !supported
    ? "Desktop alerts require localhost or HTTPS"
    : permission === "denied"
      ? "Desktop alerts blocked in browser settings"
      : permission === "default"
        ? "Enable desktop notifications for runs"
        : enabled
          ? "Desktop notifications enabled (click to mute)"
          : "Desktop notifications muted (click to enable)";

  return (
    <button
      type="button"
      onClick={() => void handleToggle()}
      title={tooltip}
      aria-label={tooltip}
      className="relative h-8 w-8 rounded-[6px] border border-[var(--topbar-border)] flex items-center justify-center text-[var(--topbar-text)] hover:bg-[var(--topbar-hover)] transition-colors shrink-0 cursor-pointer"
    >
      {isActive ? (
        <Bell className="h-4 w-4" />
      ) : (
        <BellOff className="h-4 w-4 opacity-80" />
      )}
      <span
        className={cn(
          "absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full",
          isActive
            ? "bg-emerald-400"
            : isBlocked
              ? "bg-rose-400"
              : "bg-[var(--topbar-text-muted)] opacity-55",
        )}
      />
    </button>
  );
}
