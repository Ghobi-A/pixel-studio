// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/client";
import type { Health } from "./client/api";
import { StatusBar, studioStatus } from "./status-bar";
import { parseTheme } from "./theme";

const healthy: Health = {
  ok: true,
  sqlite: { version: "3.53.2", schemaVersion: 15, latest: 15 },
  storage: { dataDir: "/studio", freeBytes: 2560 },
  python: { ok: true, python: "3.14.10", pillow: "13.0.0" },
  worker: { online: true, workers: [] },
};

describe("studioStatus", () => {
  it("reports the worst problem first", () => {
    const broken: Health = { ...healthy, worker: { online: false, workers: [] }, python: { ok: false } };
    expect(studioStatus(broken, "offline")).toBe("unreachable");
    expect(studioStatus(undefined, null)).toBe("checking");
    expect(studioStatus(broken, null)).toBe("worker");
    expect(studioStatus({ ...healthy, python: { ok: false } }, null)).toBe("python");
    expect(studioStatus(healthy, null)).toBe("ready");
  });
});

describe("parseTheme", () => {
  it("defaults to dark and keeps light only when chosen", () => {
    expect(parseTheme(undefined)).toBe("dark");
    expect(parseTheme("dark")).toBe("dark");
    expect(parseTheme("light")).toBe("light");
    expect(parseTheme("neon")).toBe("dark");
  });
});

describe("StatusBar", () => {
  const fetchHealth = vi.fn<typeof fetch>();
  beforeEach(() => {
    vi.useFakeTimers();
    fetchHealth.mockReset();
    vi.stubGlobal("fetch", fetchHealth);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows provider readiness and the workspace scope in both languages", async () => {
    fetchHealth.mockImplementation(async () => Response.json(healthy));
    const view = render(<I18nProvider locale="en"><StatusBar /></I18nProvider>);
    expect(screen.getByRole("status").textContent).toBe("Checking studio…");
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByRole("status").textContent).toBe("Provider ready");
    expect(screen.getByRole("contentinfo", { name: "Studio status" }).textContent).toContain("Local workspace · Godot export");
    view.unmount();

    fetchHealth.mockImplementation(async () => Response.json({ ...healthy, worker: { online: false, workers: [] } }));
    render(<I18nProvider locale="pt-BR"><StatusBar /></I18nProvider>);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByRole("status").textContent).toBe("Worker parado");
    expect(screen.getByRole("status").dataset.status).toBe("worker");
  });

  it("marks the server unreachable when health cannot be read", async () => {
    fetchHealth.mockRejectedValue(new Error("connection refused"));
    render(<I18nProvider locale="en"><StatusBar /></I18nProvider>);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByRole("status").textContent).toBe("Server unreachable");
  });
});
