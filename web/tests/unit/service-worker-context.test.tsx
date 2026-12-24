"use client";

import { useEffect } from "react";
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { render, act, waitFor, screen } from "@testing-library/react";
import { usePathname } from "next/navigation";
import { ServiceWorkerProvider, useServiceWorker } from "@/contexts/service-worker-context";
import { useSession } from "@/contexts/session-context";
import { fetchJson } from "@/lib/api/fetch-json";
import {
  createServiceWorkerRuntime,
  notifyWebVersionObserver,
  registerWebVersionObserver
} from "@/lib/service-worker/runtime";
import { reportWebUpdateEvent } from "@/lib/service-worker/telemetry";

vi.mock("@/contexts/reload-safety-context", () => ({
  useReloadSafety: () => ({
    automaticBlockerKinds: []
  })
}));

vi.mock("@/lib/service-worker/telemetry", () => ({
  createUpdateAttemptId: () => "test-update-attempt",
  reportWebUpdateEvent: vi.fn()
}));

vi.mock("@/contexts/session-context", () => ({
  useSession: vi.fn()
}));

const UPDATE_STATE_STORAGE_KEY = "besedy-sw-update-state";

function StateProbe() {
  const { wasDismissed, updateAvailable } = useServiceWorker();
  return (
    <div
      data-testid="state"
      data-dismissed={String(wasDismissed)}
      data-update={String(updateAvailable)}
    />
  );
}

function CallbackProbe({
  onRender
}: {
  onRender: (callbacks: {
    postMessage: ReturnType<typeof useServiceWorker>["postMessage"];
    subscribe: ReturnType<typeof useServiceWorker>["subscribe"];
    updateAvailable: boolean;
  }) => void;
}) {
  const { postMessage, subscribe, updateAvailable } = useServiceWorker();

  useEffect(() => {
    onRender({ postMessage, subscribe, updateAvailable });
  }, [onRender, postMessage, subscribe, updateAvailable]);

  return null;
}

describe("ServiceWorkerProvider", () => {
  const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    vi.mocked(window.localStorage.getItem).mockImplementation(() => null);
    vi.mocked(window.localStorage.setItem).mockImplementation(() => undefined);
    vi.mocked(window.localStorage.removeItem).mockImplementation(() => undefined);
    window.history.replaceState({}, "", "/catalog");
    vi.mocked(usePathname).mockReturnValue("/catalog");
    vi.mocked(useSession).mockReturnValue({
      session: {
        user: {
          id: "user-1",
          email: "user@example.com",
          name: "User",
          image: null,
          emailVerified: true
        },
        session: {
          id: "session-1",
          token: "token",
          expiresAt: new Date("2025-01-01T00:00:00.000Z")
        }
      },
      isPending: false,
      refetch: vi.fn()
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  afterAll(() => {
    if (originalServiceWorker) {
      Object.defineProperty(navigator, "serviceWorker", originalServiceWorker);
    } else {
      // @ts-expect-error - allow deleting for test cleanup
      delete navigator.serviceWorker;
    }
  });

  it("does not start the service-worker runtime in passive mode", async () => {
    const serviceWorkerMock = {
      controller: null,
      register: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });

    render(
      <ServiceWorkerProvider passive>
        <StateProbe />
      </ServiceWorkerProvider>
    );

    await act(async () => {});

    expect(serviceWorkerMock.register).not.toHaveBeenCalled();
    expect(reportWebUpdateEvent).not.toHaveBeenCalled();
  });

  it("clears persisted update state on controllerchange", async () => {
    const listeners = new Map<string, Set<() => void>>();
    const registrationMock = {
      waiting: null,
      active: null,
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };

    const serviceWorkerMock = {
      controller: null,
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn((event: string, handler: () => void) => {
        if (!listeners.has(event)) {
          listeners.set(event, new Set());
        }
        listeners.get(event)?.add(handler);
      }),
      removeEventListener: vi.fn((event: string, handler: () => void) => {
        listeners.get(event)?.delete(handler);
      })
    };

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });

    render(
      <ServiceWorkerProvider>
        <div>child</div>
      </ServiceWorkerProvider>
    );

    await waitFor(() => {
      expect(serviceWorkerMock.register).toHaveBeenCalled();
    });

    act(() => {
      listeners.get("controllerchange")?.forEach((handler) => handler());
    });

    expect(window.localStorage.removeItem).toHaveBeenCalledWith(UPDATE_STATE_STORAGE_KEY);
  });

  it("restores dismissal for the same web version when its worker is waiting", async () => {
    vi.stubEnv("NEXT_PUBLIC_WEB_VERSION", "web-v2-8cd2becee79a5bda17181cca450835451f6e048f");
    const waitingWorker = { postMessage: vi.fn() };
    const registrationMock = {
      waiting: waitingWorker,
      active: null,
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: null,
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326" })
      })
    );
    vi.mocked(window.localStorage.getItem).mockImplementation((key: string) => {
      if (key === UPDATE_STATE_STORAGE_KEY) {
        return JSON.stringify({
          version: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326",
          dismissed: true,
          deadline: Date.now() + 60_000
        });
      }
      return null;
    });

    render(
      <ServiceWorkerProvider>
        <StateProbe />
      </ServiceWorkerProvider>
    );

    await waitFor(() => {
      expect(serviceWorkerMock.register).toHaveBeenCalled();
    });

    await waitFor(() => {
      expect(screen.getByTestId("state").dataset.dismissed).toBe("true");
    });

    expect(window.localStorage.removeItem).not.toHaveBeenCalledWith(UPDATE_STATE_STORAGE_KEY);
  });

  it("does not restore a dismissal before the waiting worker version is known", async () => {
    const waitingWorker = { postMessage: vi.fn() };
    const registrationMock = {
      waiting: waitingWorker,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        controller: {},
        register: vi.fn().mockResolvedValue(registrationMock),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      },
      configurable: true
    });
    vi.mocked(window.localStorage.getItem).mockImplementation((key: string) => {
      if (key === UPDATE_STATE_STORAGE_KEY) {
        return JSON.stringify({
          version: "web-v2-c37b9dc12b19ba60c4f45b8a5f83137d6b8d142b",
          dismissed: true,
          deadline: Date.now() + 60_000
        });
      }
      return null;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted")));
          })
      )
    );

    const runtime = createServiceWorkerRuntime({
      clientVersion: "web-v2-a09221b131546ef6253190809ee3fa7096b3cd7a"
    });
    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });
    const stop = runtime.start();

    await waitFor(() => expect(runtime.getSnapshot().updateReady).toBe(true));
    expect(runtime.getSnapshot().wasDismissed).toBe(false);
    stop();
  });

  it("clears dismissal when a different web version is detected", async () => {
    vi.stubEnv("NEXT_PUBLIC_WEB_VERSION", "web-v2-8cd2becee79a5bda17181cca450835451f6e048f");
    const registrationMock = {
      waiting: null,
      active: null,
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: {},
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-c537730f96be664880ebf8a0945be1f0974b6981" })
      })
    );
    vi.mocked(window.localStorage.getItem).mockImplementation((key: string) => {
      if (key === UPDATE_STATE_STORAGE_KEY) {
        return JSON.stringify({
          version: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326",
          dismissed: true,
          deadline: Date.now() + 60_000
        });
      }
      return null;
    });

    render(
      <ServiceWorkerProvider>
        <StateProbe />
      </ServiceWorkerProvider>
    );

    await waitFor(() => {
      expect(serviceWorkerMock.register).toHaveBeenCalled();
    });

    await waitFor(() => {
      expect(screen.getByTestId("state").dataset.dismissed).toBe("false");
    });

    expect(window.localStorage.setItem).toHaveBeenCalledWith(
      UPDATE_STATE_STORAGE_KEY,
      expect.stringContaining('"version":"web-v2-c537730f96be664880ebf8a0945be1f0974b6981"')
    );
  });

  it("refreshes the registration when the server rolls back to the client version", async () => {
    const registrationMock = {
      waiting: null,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        controller: {},
        register: vi.fn().mockResolvedValue(registrationMock),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      },
      configurable: true
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-19c55588a7bd7e56ba7c2e6ada6f27831e8a1b73" })
      })
    );

    const runtime = createServiceWorkerRuntime({
      clientVersion: "web-v2-a09221b131546ef6253190809ee3fa7096b3cd7a"
    });
    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });
    const stop = runtime.start();
    await waitFor(() => expect(runtime.getSnapshot().updateAvailable).toBe(true));
    registrationMock.update.mockClear();

    runtime.observeWebVersion("web-v2-a09221b131546ef6253190809ee3fa7096b3cd7a");

    expect(registrationMock.update).toHaveBeenCalledTimes(1);
    expect(runtime.getSnapshot().updateAvailable).toBe(false);
    stop();
  });

  it("auto-applies an ignored update after its deadline when hidden", async () => {
    vi.stubEnv("NEXT_PUBLIC_WEB_VERSION", "web-v2-8cd2becee79a5bda17181cca450835451f6e048f");
    const waitingWorker = { postMessage: vi.fn() };
    const registrationMock = {
      waiting: waitingWorker,
      active: null,
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: null,
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });

    const deadline = Date.now() - 1000;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326" })
      })
    );
    vi.mocked(window.localStorage.getItem).mockImplementation((key: string) => {
      if (key === UPDATE_STATE_STORAGE_KEY) {
        return JSON.stringify({ version: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326", dismissed: false, deadline });
      }
      return null;
    });

    Object.defineProperty(document, "visibilityState", {
      value: "hidden",
      configurable: true
    });

    render(
      <ServiceWorkerProvider>
        <div>child</div>
      </ServiceWorkerProvider>
    );

    await waitFor(() => {
      expect(serviceWorkerMock.register).toHaveBeenCalled();
    });

    await waitFor(() => {
      expect(waitingWorker.postMessage).toHaveBeenCalledWith({
        type: "SKIP_WAITING"
      });
    });
  });

  it.each([
    { deadline: "ahead", age: -60 * 60 * 1000, appliesLater: false },
    { deadline: "passed", age: 1000, appliesLater: true }
  ])(
    "does not reload when playback pauses with the update deadline $deadline",
    async ({ age, appliesLater }) => {
      vi.useFakeTimers();
      vi.stubEnv("NEXT_PUBLIC_WEB_VERSION", "web-v2-8cd2becee79a5bda17181cca450835451f6e048f");
      const webVersion = "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326";
      const waitingWorker = { postMessage: vi.fn() };
      Object.defineProperty(navigator, "serviceWorker", {
        value: {
          controller: {},
          register: vi.fn().mockResolvedValue({
            waiting: waitingWorker,
            active: {},
            update: vi.fn().mockResolvedValue(undefined),
            addEventListener: vi.fn()
          }),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn()
        },
        configurable: true
      });
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: vi.fn().mockResolvedValue({ webVersion })
        })
      );
      const deadline = Date.now() - age;
      vi.mocked(window.localStorage.getItem).mockImplementation((key: string) =>
        key === UPDATE_STATE_STORAGE_KEY
          ? JSON.stringify({ version: webVersion, dismissed: false, deadline })
          : null
      );
      // Paused from the lock screen, with the page in the background.
      Object.defineProperty(document, "visibilityState", {
        value: "hidden",
        configurable: true
      });

      const runtime = createServiceWorkerRuntime();
      runtime.setReloadSafety({ automaticBlockerKinds: ["audio"] });
      runtime.setAppShellMode({
        isAuthenticatedAppShell: true,
        shouldSilentlyActivateWaitingWorker: false
      });
      const stop = runtime.start();
      await vi.advanceTimersByTimeAsync(0);
      notifyWebVersionObserver(webVersion);
      expect(runtime.getSnapshot().updateAvailable).toBe(true);

      runtime.setReloadSafety({ automaticBlockerKinds: [] });
      await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
      expect(waitingWorker.postMessage).not.toHaveBeenCalledWith({ type: "SKIP_WAITING" });
      expect(runtime.getSnapshot().applyState).toBe("idle");

      await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
      if (appliesLater) {
        expect(waitingWorker.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
      } else {
        expect(waitingWorker.postMessage).not.toHaveBeenCalledWith({ type: "SKIP_WAITING" });
      }
      stop();
    }
  );

  it("uses real version reachability rather than navigator.onLine", async () => {
    vi.stubEnv("NEXT_PUBLIC_WEB_VERSION", "web-v2-8cd2becee79a5bda17181cca450835451f6e048f");
    const waitingWorker = { postMessage: vi.fn() };
    const registrationMock = {
      waiting: waitingWorker,
      active: null,
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: null,
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });
    Object.defineProperty(navigator, "onLine", {
      value: false,
      configurable: true
    });
    Object.defineProperty(document, "visibilityState", {
      value: "hidden",
      configurable: true
    });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326" })
      })
    );
    vi.mocked(window.localStorage.getItem).mockImplementation((key: string) => {
      if (key === UPDATE_STATE_STORAGE_KEY) {
        return JSON.stringify({
          version: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326",
          dismissed: false,
          deadline: Date.now() - 1000
        });
      }
      return null;
    });

    render(
      <ServiceWorkerProvider>
        <div>child</div>
      </ServiceWorkerProvider>
    );

    await waitFor(() => {
      expect(waitingWorker.postMessage).toHaveBeenCalledWith({
        type: "SKIP_WAITING"
      });
    });
  });

  it("still detects an update when local storage is unavailable", () => {
    vi.mocked(window.localStorage.getItem).mockImplementation(() => {
      throw new DOMException("Storage blocked", "SecurityError");
    });
    vi.mocked(window.localStorage.setItem).mockImplementation(() => {
      throw new DOMException("Storage blocked", "SecurityError");
    });

    const runtime = createServiceWorkerRuntime({ clientVersion: "web-v2-8cd2becee79a5bda17181cca450835451f6e048f" });

    expect(() => runtime.observeWebVersion("web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326")).not.toThrow();
    expect(runtime.getSnapshot().updateAvailable).toBe(true);
    expect(runtime.getSnapshot().wasDismissed).toBe(false);
  });

  it("clears a pending update when the server rolls back to the running client", () => {
    const runtime = createServiceWorkerRuntime({
      clientVersion: "web-v2-a09221b131546ef6253190809ee3fa7096b3cd7a"
    });

    runtime.observeWebVersion("web-v2-505d6e7efb67373464b6b68b5a021ec4e601e171");
    expect(runtime.getSnapshot().updateAvailable).toBe(true);

    runtime.observeWebVersion("web-v2-a09221b131546ef6253190809ee3fa7096b3cd7a");

    expect(runtime.getSnapshot()).toMatchObject({
      updateAvailable: false,
      updateReady: false,
      applyState: "idle"
    });
    expect(window.localStorage.removeItem).toHaveBeenCalledWith(UPDATE_STATE_STORAGE_KEY);
  });

  it("triggers registration.update() when a new web version is observed", async () => {
    const registrationMock = {
      waiting: null,
      active: null,
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: null,
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });

    render(
      <ServiceWorkerProvider>
        <div>child</div>
      </ServiceWorkerProvider>
    );

    await waitFor(() => {
      expect(serviceWorkerMock.register).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(registrationMock.addEventListener).toHaveBeenCalledWith(
        "updatefound",
        expect.any(Function)
      );
    });

    act(() => {
      notifyWebVersionObserver("web-v2-8cd2becee79a5bda17181cca450835451f6e048f");
    });
    await waitFor(() => {
      expect(registrationMock.update).toHaveBeenCalledTimes(1);
    });

    act(() => {
      notifyWebVersionObserver("web-v2-8cd2becee79a5bda17181cca450835451f6e048f");
    });
    expect(registrationMock.update).toHaveBeenCalledTimes(1);

    act(() => {
      notifyWebVersionObserver("web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326");
    });
    await waitFor(() => {
      expect(registrationMock.update).toHaveBeenCalledTimes(2);
    });
  });

  it("triggers registration.update() via fetchJson X-Web-Version header", async () => {
    const registrationMock = {
      waiting: null,
      active: null,
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: null,
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({
        "content-type": "application/json",
        "x-web-version": "web-v2-3a42607441a6436d73f5bbbd8c30508b424bd993"
      }),
      json: vi.fn().mockResolvedValue({ ok: true })
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <ServiceWorkerProvider>
        <div>child</div>
      </ServiceWorkerProvider>
    );

    await waitFor(() => {
      expect(serviceWorkerMock.register).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(registrationMock.addEventListener).toHaveBeenCalledWith(
        "updatefound",
        expect.any(Function)
      );
    });

    await fetchJson("/api/some-endpoint");

    await waitFor(() => {
      expect(registrationMock.update).toHaveBeenCalledTimes(1);
    });

    // The same web version on a subsequent response must not re-trigger update().
    await fetchJson("/api/some-endpoint");
    expect(registrationMock.update).toHaveBeenCalledTimes(1);
  });

  it("does not compare a fingerprinted client with the legacy commit header", async () => {
    vi.stubEnv("NEXT_PUBLIC_WEB_VERSION", "web-v2-a09221b131546ef6253190809ee3fa7096b3cd7a");
    const observer = vi.fn();
    const unregister = registerWebVersionObserver(observer);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({
          "content-type": "application/json",
          "x-app-commit": "0123456789abcdef"
        }),
        json: vi.fn().mockResolvedValue({ ok: true })
      })
    );

    await fetchJson("/api/legacy-endpoint");

    expect(observer).not.toHaveBeenCalled();
    unregister();
  });

  it("ignores unknown and empty web-version signals", async () => {
    const registrationMock = {
      waiting: null,
      active: null,
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: null,
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });

    render(
      <ServiceWorkerProvider>
        <div>child</div>
      </ServiceWorkerProvider>
    );

    await waitFor(() => {
      expect(serviceWorkerMock.register).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(registrationMock.addEventListener).toHaveBeenCalledWith(
        "updatefound",
        expect.any(Function)
      );
    });

    act(() => {
      notifyWebVersionObserver("unknown");
      notifyWebVersionObserver("");
      notifyWebVersionObserver(null);
    });

    expect(registrationMock.update).not.toHaveBeenCalled();

    act(() => {
      notifyWebVersionObserver("web-v2-57abbfb57b39e609d1dcfc734959b02f45fd1fd6");
    });

    await waitFor(() => {
      expect(registrationMock.update).toHaveBeenCalledTimes(1);
    });
  });

  it("advances web-version detection on non-ok responses (500, 401)", async () => {
    const registrationMock = {
      waiting: null,
      active: null,
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: null,
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: "Internal Server Error",
        headers: new Headers({
          "content-type": "application/json",
          "x-web-version": "web-v2-d51a19cf740c5847d6b5e44b5406ab7836d15432"
        }),
        json: vi.fn().mockResolvedValue({ error: "boom" })
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        statusText: "Unauthorized",
        headers: new Headers({
          "content-type": "application/json",
          "x-web-version": "web-v2-35603517a6ebb9c71835af7a34e1bb8915da3e98"
        }),
        json: vi.fn().mockResolvedValue({ error: "unauthorized" })
      });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <ServiceWorkerProvider>
        <div>child</div>
      </ServiceWorkerProvider>
    );

    await waitFor(() => {
      expect(serviceWorkerMock.register).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(registrationMock.addEventListener).toHaveBeenCalledWith(
        "updatefound",
        expect.any(Function)
      );
    });

    await expect(fetchJson("/api/a")).rejects.toThrow();
    await waitFor(() => {
      expect(registrationMock.update).toHaveBeenCalledTimes(1);
    });

    await expect(fetchJson("/api/b", { skipAuthCheck: true })).rejects.toThrow();
    await waitFor(() => {
      expect(registrationMock.update).toHaveBeenCalledTimes(2);
    });
  });

  it("checks /api/version immediately and then hourly in the authenticated app shell", async () => {
    vi.useFakeTimers();
    vi.stubEnv("NEXT_PUBLIC_WEB_VERSION", "web-v2-8cd2becee79a5bda17181cca450835451f6e048f");

    const registrationMock = {
      waiting: null,
      active: null,
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: null,
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-8cd2becee79a5bda17181cca450835451f6e048f" })
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 304
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326" })
      });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <ServiceWorkerProvider>
        <div>child</div>
      </ServiceWorkerProvider>
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(serviceWorkerMock.register).toHaveBeenCalled();

    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/version",
      expect.objectContaining({ cache: "no-store" })
    );
    expect(
      new Headers((fetchMock.mock.calls[0]?.[1] as RequestInit | undefined)?.headers).get(
        "If-None-Match"
      )
    ).toBe('"web-v2-8cd2becee79a5bda17181cca450835451f6e048f"');
    expect(registrationMock.update).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000 * 60 * 60);
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      new Headers((fetchMock.mock.calls[1]?.[1] as RequestInit | undefined)?.headers).get(
        "If-None-Match"
      )
    ).toBe('"web-v2-8cd2becee79a5bda17181cca450835451f6e048f"');
    expect(registrationMock.update).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000 * 60 * 60);
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(
      new Headers((fetchMock.mock.calls[2]?.[1] as RequestInit | undefined)?.headers).get(
        "If-None-Match"
      )
    ).toBe('"web-v2-8cd2becee79a5bda17181cca450835451f6e048f"');
    expect(registrationMock.update).toHaveBeenCalledTimes(1);
  });

  it("offers a direct reload when the server web version changes but no worker installs", async () => {
    const registrationMock = {
      waiting: null,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: {},
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ webVersion: "web-v2-d254f73b2e3deba4b887879f91ec0a3dffafba80" })
    });
    vi.stubGlobal("fetch", fetchMock);
    const reloadPage = vi.fn();
    const runtime = createServiceWorkerRuntime({
      clientVersion: "web-v2-83edbea20711fe9e24487b33f78ab761a3ee7a7b",
      reloadPage
    });

    const stop = runtime.start();
    await waitFor(() => {
      expect(serviceWorkerMock.register).toHaveBeenCalled();
    });

    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });

    await waitFor(() => {
      expect(runtime.getSnapshot().updateAvailable).toBe(true);
    });
    expect(runtime.getSnapshot().updateReady).toBe(false);
    expect(registrationMock.waiting).toBeNull();
    expect(registrationMock.update).toHaveBeenCalledTimes(1);

    await expect(runtime.applyUpdate()).resolves.toBe(true);
    expect(reloadPage).toHaveBeenCalledTimes(1);
    stop();
  });

  it("retries apply when the deployment target changes during its probe", async () => {
    vi.useFakeTimers();
    const registrationMock = {
      waiting: null,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        controller: {},
        register: vi.fn().mockResolvedValue(registrationMock),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      },
      configurable: true
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326" })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-c537730f96be664880ebf8a0945be1f0974b6981" })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-c537730f96be664880ebf8a0945be1f0974b6981" })
      });
    vi.stubGlobal("fetch", fetchMock);
    const reloadPage = vi.fn();
    const runtime = createServiceWorkerRuntime({
      clientVersion: "web-v2-8cd2becee79a5bda17181cca450835451f6e048f",
      reloadPage
    });
    const stop = runtime.start();
    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.getSnapshot().updateAvailable).toBe(true);

    await expect(runtime.applyUpdate()).resolves.toBe(false);
    expect(runtime.getSnapshot().applyState).toBe("idle");
    expect(reloadPage).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(reloadPage).toHaveBeenCalledTimes(1);
    stop();
  });

  it("applies an update the person asks for even while playback runs", async () => {
    const waitingWorker = { postMessage: vi.fn() };
    const registrationMock = {
      waiting: waitingWorker,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: {},
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326" })
      })
    );

    const runtime = createServiceWorkerRuntime();
    runtime.setReloadSafety({
      automaticBlockerKinds: ["audio"]
    });
    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });
    const stop = runtime.start();

    await waitFor(() => {
      expect(runtime.getSnapshot().updateReady).toBe(true);
    });
    await expect(runtime.applyUpdate()).resolves.toBe(true);

    expect(waitingWorker.postMessage).toHaveBeenCalledWith({
      type: "SKIP_WAITING"
    });
    stop();
  });

  it("keeps a waiting worker inactive until /api/version is reachable", async () => {
    const waitingWorker = { postMessage: vi.fn() };
    const registrationMock = {
      waiting: waitingWorker,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: {},
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326" })
      });
    vi.stubGlobal("fetch", fetchMock);

    const runtime = createServiceWorkerRuntime();
    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });
    const stop = runtime.start();

    await waitFor(() => {
      expect(runtime.getSnapshot().updateReady).toBe(true);
    });
    await expect(runtime.applyUpdate()).resolves.toBe(false);
    expect(runtime.getSnapshot().applyState).toBe("waiting-for-connection");
    expect(waitingWorker.postMessage).not.toHaveBeenCalledWith({
      type: "SKIP_WAITING"
    });

    runtime.cancelPendingApply();
    expect(runtime.getSnapshot().applyState).toBe("idle");

    await expect(runtime.applyUpdate()).resolves.toBe(true);
    expect(waitingWorker.postMessage).toHaveBeenCalledWith({
      type: "SKIP_WAITING"
    });
    stop();
  });

  it("retries a failed manual request as automatic and respects playback", async () => {
    vi.useFakeTimers();
    const waitingWorker = { postMessage: vi.fn() };
    const registrationMock = {
      waiting: waitingWorker,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        controller: {},
        register: vi.fn().mockResolvedValue(registrationMock),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      },
      configurable: true
    });
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("server unavailable"))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326" })
      });
    vi.stubGlobal("fetch", fetchMock);

    const runtime = createServiceWorkerRuntime();
    runtime.setReloadSafety({
      automaticBlockerKinds: ["audio"]
    });
    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });
    const stop = runtime.start();
    await vi.advanceTimersByTimeAsync(0);

    await expect(runtime.applyUpdate()).resolves.toBe(false);
    expect(runtime.getSnapshot().applyState).toBe("waiting-for-connection");

    await vi.advanceTimersByTimeAsync(30_000);
    expect(runtime.getSnapshot()).toMatchObject({
      applyState: "blocked",
      blockedReasons: ["audio"]
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    runtime.setReloadSafety({
      automaticBlockerKinds: []
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(waitingWorker.postMessage).toHaveBeenCalledWith({
      type: "SKIP_WAITING"
    });
    stop();
  });

  it("cancels and dismisses an offline reload after controllerchange", async () => {
    const listeners = new Map<string, Set<() => void>>();
    const waitingWorker = { postMessage: vi.fn() };
    const registrationMock = {
      waiting: waitingWorker,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        controller: {},
        register: vi.fn().mockResolvedValue(registrationMock),
        addEventListener: vi.fn((event: string, handler: () => void) => {
          if (!listeners.has(event)) listeners.set(event, new Set());
          listeners.get(event)?.add(handler);
        }),
        removeEventListener: vi.fn()
      },
      configurable: true
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326" })
      })
      .mockRejectedValueOnce(new TypeError("server unavailable"))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326" })
      });
    vi.stubGlobal("fetch", fetchMock);
    const reloadPage = vi.fn();

    const runtime = createServiceWorkerRuntime({ reloadPage });
    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });
    const stop = runtime.start();

    await waitFor(() => expect(runtime.getSnapshot().updateReady).toBe(true));
    await expect(runtime.applyUpdate()).resolves.toBe(true);
    act(() => {
      listeners.get("controllerchange")?.forEach((handler) => handler());
    });
    await waitFor(() => {
      expect(runtime.getSnapshot().applyState).toBe("waiting-for-connection");
    });

    runtime.cancelPendingApply();
    expect(runtime.getSnapshot()).toMatchObject({
      applyState: "idle",
      updateAvailable: true,
      wasDismissed: true
    });

    window.dispatchEvent(new Event("online"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(reloadPage).not.toHaveBeenCalled();

    await expect(runtime.applyUpdate()).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(reloadPage).toHaveBeenCalledTimes(1);
    stop();
  });

  it("retries a committed controller reload despite an earlier dismissal", async () => {
    const listeners = new Map<string, Set<() => void>>();
    const registrationMock = {
      waiting: null,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        controller: {},
        register: vi.fn().mockResolvedValue(registrationMock),
        addEventListener: vi.fn((event: string, handler: () => void) => {
          if (!listeners.has(event)) listeners.set(event, new Set());
          listeners.get(event)?.add(handler);
        }),
        removeEventListener: vi.fn()
      },
      configurable: true
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326" })
      })
      .mockRejectedValueOnce(new TypeError("server unavailable"))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326" })
      });
    vi.stubGlobal("fetch", fetchMock);
    const reloadPage = vi.fn();
    const runtime = createServiceWorkerRuntime({
      clientVersion: "web-v2-8cd2becee79a5bda17181cca450835451f6e048f",
      reloadPage
    });
    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });
    const stop = runtime.start();

    await waitFor(() => {
      expect(listeners.get("controllerchange")?.size).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    runtime.observeWebVersion("web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326");
    runtime.dismissUpdate();
    act(() => {
      listeners.get("controllerchange")?.forEach((handler) => handler());
    });
    await waitFor(() => {
      expect(runtime.getSnapshot().applyState).toBe("waiting-for-connection");
    });

    window.dispatchEvent(new Event("online"));
    await waitFor(() => expect(reloadPage).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    stop();
  });

  it("does not apply a dismissed update from a stale connection retry", async () => {
    vi.useFakeTimers();
    const registrationMock = {
      waiting: null,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        controller: {},
        register: vi.fn().mockResolvedValue(registrationMock),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      },
      configurable: true
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a09221b131546ef6253190809ee3fa7096b3cd7a" })
      })
      .mockRejectedValue(new TypeError("server unavailable"));
    vi.stubGlobal("fetch", fetchMock);
    const reloadPage = vi.fn();
    const runtime = createServiceWorkerRuntime({
      clientVersion: "web-v2-a09221b131546ef6253190809ee3fa7096b3cd7a",
      reloadPage
    });
    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });
    const stop = runtime.start();
    await vi.advanceTimersByTimeAsync(0);
    runtime.observeWebVersion("web-v2-19c55588a7bd7e56ba7c2e6ada6f27831e8a1b73");

    await expect(runtime.applyUpdate()).resolves.toBe(false);
    expect(runtime.getSnapshot().applyState).toBe("waiting-for-connection");
    runtime.dismissUpdate();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(reloadPage).not.toHaveBeenCalled();
    stop();
  });

  it("reports a delayed activation while continuing to wait for controllerchange", async () => {
    vi.useFakeTimers();
    const listeners = new Map<string, Set<() => void>>();
    const waitingWorker = { postMessage: vi.fn() };
    const registrationMock = {
      waiting: waitingWorker,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: {},
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn((event: string, handler: () => void) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)?.add(handler);
      }),
      removeEventListener: vi.fn()
    };

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326" })
      })
    );
    const reloadPage = vi.fn();
    const runtime = createServiceWorkerRuntime({ reloadPage });
    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });
    const stop = runtime.start();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(runtime.getSnapshot().updateReady).toBe(true);
    await expect(runtime.applyUpdate()).resolves.toBe(true);
    expect(runtime.getSnapshot().applyState).toBe("applying");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(7999);
    });
    expect(runtime.getSnapshot().applyState).toBe("applying");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(runtime.getSnapshot().applyState).toBe("activation-delayed");
    expect(reportWebUpdateEvent).toHaveBeenCalledWith(
      expect.objectContaining({ event: "activation_delayed" })
    );

    await act(async () => {
      listeners.get("controllerchange")?.forEach((handler) => handler());
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(reloadPage).toHaveBeenCalledTimes(1);
    expect(reportWebUpdateEvent).toHaveBeenCalledWith(
      expect.objectContaining({ event: "activation_complete" })
    );
    stop();
  });

  it("reloads for an update after the first install took control of the open page", async () => {
    const listeners = new Map<string, Set<() => void>>();
    const registrationListeners = new Map<string, () => void>();
    const registrationMock = {
      waiting: null,
      installing: null as unknown,
      active: null,
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn((event: string, handler: () => void) => {
        registrationListeners.set(event, handler);
      })
    };
    const serviceWorkerMock = {
      controller: null as unknown,
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn((event: string, handler: () => void) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)?.add(handler);
      }),
      removeEventListener: vi.fn()
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326" })
      })
    );
    const reloadPage = vi.fn();
    const runtime = createServiceWorkerRuntime({ reloadPage });
    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });
    const stop = runtime.start();
    await waitFor(() => expect(registrationListeners.has("updatefound")).toBe(true));

    // The first install claims the page.
    serviceWorkerMock.controller = {};
    await act(async () => {
      listeners.get("controllerchange")?.forEach((handler) => handler());
    });
    expect(reloadPage).not.toHaveBeenCalled();
    expect(runtime.getSnapshot()).toMatchObject({ updateAvailable: false, applyState: "idle" });

    // A later deployment installs a second worker, which waits.
    let handleStateChange!: () => void;
    const updatedWorker = {
      state: "installed",
      postMessage: vi.fn(),
      addEventListener: vi.fn((_event: string, handler: () => void) => {
        handleStateChange = handler;
      })
    };
    registrationMock.installing = updatedWorker;
    act(() => {
      registrationListeners.get("updatefound")?.();
      handleStateChange();
    });
    expect(runtime.getSnapshot().updateReady).toBe(true);

    await expect(runtime.applyUpdate()).resolves.toBe(true);
    expect(updatedWorker.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
    expect(reloadPage).not.toHaveBeenCalled();
    act(() => {
      listeners.get("controllerchange")?.forEach((handler) => handler());
    });
    await waitFor(() => expect(reloadPage).toHaveBeenCalledTimes(1));
    stop();
  });

  // After a hard reload, no open page uses the old worker, so an update
  // activates on its own and claims the page without the banner.
  it.each([
    { label: "a hard-reloaded page reloads for an update", activeState: "activated", reloads: 1 },
    { label: "a first install that is still activating does not reload", activeState: "activating", reloads: 0 }
  ])("$label", async ({ activeState, reloads }) => {
    const listeners = new Map<string, Set<() => void>>();
    const registrationMock = {
      waiting: null,
      installing: null,
      active: { state: activeState },
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: null as unknown,
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn((event: string, handler: () => void) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)?.add(handler);
      }),
      removeEventListener: vi.fn()
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326" })
      })
    );
    const reloadPage = vi.fn();
    const runtime = createServiceWorkerRuntime({ reloadPage });
    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });
    const stop = runtime.start();
    await waitFor(() => expect(runtime.getSnapshot().isRegistered).toBe(true));

    serviceWorkerMock.controller = {};
    await act(async () => {
      listeners.get("controllerchange")?.forEach((handler) => handler());
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(reloadPage).toHaveBeenCalledTimes(reloads);
    stop();
  });

  it("does not reload when the app leaves the authenticated shell during the probe", async () => {
    const listeners = new Map<string, Set<() => void>>();
    const waitingWorker = { postMessage: vi.fn() };
    const registrationMock = {
      waiting: waitingWorker,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        controller: {},
        register: vi.fn().mockResolvedValue(registrationMock),
        addEventListener: vi.fn((event: string, handler: () => void) => {
          if (!listeners.has(event)) listeners.set(event, new Set());
          listeners.get(event)?.add(handler);
        }),
        removeEventListener: vi.fn()
      },
      configurable: true
    });

    let resolveReloadProbe!: (response: Response) => void;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326" })
      })
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveReloadProbe = resolve;
        })
      );
    vi.stubGlobal("fetch", fetchMock);
    const reloadPage = vi.fn();
    const runtime = createServiceWorkerRuntime({ reloadPage });
    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });
    const stop = runtime.start();

    await waitFor(() => expect(runtime.getSnapshot().updateReady).toBe(true));
    await expect(runtime.applyUpdate()).resolves.toBe(true);
    act(() => {
      listeners.get("controllerchange")?.forEach((handler) => handler());
    });
    await waitFor(() => expect(runtime.getSnapshot().applyState).toBe("checking"));

    runtime.setAppShellMode({
      isAuthenticatedAppShell: false,
      shouldSilentlyActivateWaitingWorker: true
    });
    resolveReloadProbe(
      new Response(JSON.stringify({ webVersion: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(reloadPage).not.toHaveBeenCalled();
    expect(runtime.getSnapshot()).toMatchObject({
      updateAvailable: false,
      updateReady: false,
      applyState: "idle"
    });
    stop();
  });

  it("rechecks app-shell mode before the direct reload fallback", async () => {
    const registrationMock = {
      waiting: null,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        controller: {},
        register: vi.fn().mockResolvedValue(registrationMock),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      },
      configurable: true
    });

    let resolveApplyProbe!: (response: Response) => void;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-19c55588a7bd7e56ba7c2e6ada6f27831e8a1b73" })
      })
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveApplyProbe = resolve;
        })
      );
    vi.stubGlobal("fetch", fetchMock);
    const reloadPage = vi.fn();
    const runtime = createServiceWorkerRuntime({
      clientVersion: "web-v2-a09221b131546ef6253190809ee3fa7096b3cd7a",
      reloadPage
    });
    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });
    const stop = runtime.start();
    await waitFor(() => expect(runtime.getSnapshot().updateAvailable).toBe(true));

    const applyPromise = runtime.applyUpdate();
    await waitFor(() => expect(runtime.getSnapshot().applyState).toBe("checking"));
    runtime.setAppShellMode({
      isAuthenticatedAppShell: false,
      shouldSilentlyActivateWaitingWorker: false
    });
    resolveApplyProbe(
      new Response(JSON.stringify({ webVersion: "web-v2-19c55588a7bd7e56ba7c2e6ada6f27831e8a1b73" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    await expect(applyPromise).resolves.toBe(false);
    expect(reloadPage).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().applyState).toBe("idle");
    stop();
  });

  it("waits for a server that reports the current deployment identity", async () => {
    const waitingWorker = { scriptURL: "/sw.js", postMessage: vi.fn() };
    const registrationMock = {
      waiting: waitingWorker,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        controller: {},
        register: vi.fn().mockResolvedValue(registrationMock),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      },
      configurable: true
    });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        webVersion: "unknown",
        commit: "legacy-commit"
      })
    });
    vi.stubGlobal("fetch", fetchMock);
    const reloadPage = vi.fn();
    const runtime = createServiceWorkerRuntime({
      clientVersion: "web-v2-a09221b131546ef6253190809ee3fa7096b3cd7a",
      reloadPage
    });
    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });
    const stop = runtime.start();
    await waitFor(() => expect(runtime.getSnapshot().updateReady).toBe(true));

    await expect(runtime.applyUpdate()).resolves.toBe(false);

    expect(reloadPage).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().applyState).toBe("waiting-for-connection");
    expect(waitingWorker.postMessage).not.toHaveBeenCalledWith({
      type: "SKIP_WAITING"
    });
    stop();
  });

  it("persists a dismissal made before the target web version is known", async () => {
    const waitingWorker = { postMessage: vi.fn() };
    const registrationMock = {
      waiting: waitingWorker,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: {},
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });
    vi.mocked(window.localStorage.getItem).mockImplementation((key: string) => {
      if (key === UPDATE_STATE_STORAGE_KEY) {
        return JSON.stringify({
          version: "web-v2-d254f73b2e3deba4b887879f91ec0a3dffafba80",
          dismissed: false,
          deadline: Date.now() + 60_000
        });
      }
      return null;
    });

    let resolveVersionCheck!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockReturnValue(
        new Promise<Response>((resolve) => {
          resolveVersionCheck = resolve;
        })
      )
    );

    const runtime = createServiceWorkerRuntime({ clientVersion: "web-v2-83edbea20711fe9e24487b33f78ab761a3ee7a7b" });
    const stop = runtime.start();
    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });

    await waitFor(() => {
      expect(runtime.getSnapshot().updateReady).toBe(true);
    });

    runtime.dismissUpdate();
    resolveVersionCheck(
      new Response(JSON.stringify({ webVersion: "web-v2-d254f73b2e3deba4b887879f91ec0a3dffafba80" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    await waitFor(() => {
      expect(window.localStorage.setItem).toHaveBeenCalledWith(
        UPDATE_STATE_STORAGE_KEY,
        expect.stringContaining('"dismissed":true')
      );
    });

    stop();
  });

  it("detects a newer web version while an earlier update is still pending", async () => {
    const registrationMock = {
      waiting: null,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: {},
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326" })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-c537730f96be664880ebf8a0945be1f0974b6981" })
      });
    vi.stubGlobal("fetch", fetchMock);

    const runtime = createServiceWorkerRuntime({ clientVersion: "web-v2-8cd2becee79a5bda17181cca450835451f6e048f" });
    const stop = runtime.start();
    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(runtime.getSnapshot().updateAvailable).toBe(true);
    });
    runtime.dismissUpdate();

    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true
    });
    document.dispatchEvent(new Event("visibilitychange"));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(window.localStorage.setItem).toHaveBeenLastCalledWith(
        UPDATE_STATE_STORAGE_KEY,
        expect.stringContaining('"version":"web-v2-c537730f96be664880ebf8a0945be1f0974b6981"')
      );
      expect(runtime.getSnapshot().wasDismissed).toBe(false);
    });

    stop();
  });

  it("does not activate a waiting worker that reports a different target version", async () => {
    const postMessage = vi.fn((message: { type?: string }, transfer?: Transferable[]) => {
      if (message.type === "GET_WEB_VERSION") {
        (transfer?.[0] as MessagePort | undefined)?.postMessage({
          type: "WEB_VERSION",
          version: "web-v2-756fe8dfae631e2a25736da241ed4783a98a7c02"
        });
      }
    });
    const waitingWorker = { scriptURL: "/sw.js", postMessage };
    const registrationMock = {
      waiting: waitingWorker,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        controller: {},
        register: vi.fn().mockResolvedValue(registrationMock),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      },
      configurable: true
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-9171869b88ebca113b66e5505511f399b2a7863f" })
      })
    );

    const runtime = createServiceWorkerRuntime({
      clientVersion: "web-v2-a09221b131546ef6253190809ee3fa7096b3cd7a"
    });
    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });
    const stop = runtime.start();

    await waitFor(() =>
      expect(postMessage).toHaveBeenCalledWith({ type: "GET_WEB_VERSION" }, expect.any(Array))
    );
    await waitFor(() =>
      expect(runtime.getSnapshot()).toMatchObject({
        updateAvailable: true,
        updateReady: false
      })
    );
    await expect(runtime.applyUpdate()).resolves.toBe(false);
    expect(postMessage).not.toHaveBeenCalledWith({ type: "SKIP_WAITING" });
    expect(registrationMock.update).toHaveBeenCalled();
    stop();
  });

  it("does not activate an unidentified legacy worker after a rollback", async () => {
    vi.useFakeTimers();
    const postMessage = vi.fn();
    const waitingWorker = { scriptURL: "/sw.js", postMessage };
    const registrationMock = {
      waiting: waitingWorker,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        controller: {},
        register: vi.fn().mockResolvedValue(registrationMock),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      },
      configurable: true
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a09221b131546ef6253190809ee3fa7096b3cd7a" })
      })
    );

    const runtime = createServiceWorkerRuntime({
      clientVersion: "web-v2-a09221b131546ef6253190809ee3fa7096b3cd7a"
    });
    runtime.setAppShellMode({
      isAuthenticatedAppShell: false,
      shouldSilentlyActivateWaitingWorker: true
    });
    const stop = runtime.start();

    await vi.advanceTimersByTimeAsync(6000);

    expect(
      postMessage.mock.calls.filter(([message]) => message?.type === "GET_WEB_VERSION")
    ).toHaveLength(3);
    expect(postMessage).not.toHaveBeenCalledWith({ type: "SKIP_WAITING" });
    expect(registrationMock.update).toHaveBeenCalled();
    expect(runtime.getSnapshot()).toMatchObject({
      updateAvailable: true,
      updateReady: false,
      applyState: "idle"
    });
    stop();
  });

  it("does not activate a delayed worker response that disagrees with the probe", async () => {
    vi.useFakeTimers();
    const postMessage = vi.fn((message: { type?: string }, transfer?: Transferable[]) => {
      if (message.type !== "GET_WEB_VERSION") return;
      window.setTimeout(() => {
        (transfer?.[0] as MessagePort | undefined)?.postMessage({
          type: "WEB_VERSION",
          version: "web-v2-756fe8dfae631e2a25736da241ed4783a98a7c02"
        });
      }, 100);
    });
    const waitingWorker = { scriptURL: "/sw.js", postMessage };
    const registrationMock = {
      waiting: waitingWorker,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        controller: {},
        register: vi.fn().mockResolvedValue(registrationMock),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      },
      configurable: true
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a09221b131546ef6253190809ee3fa7096b3cd7a" })
      })
    );

    const runtime = createServiceWorkerRuntime({
      clientVersion: "web-v2-a09221b131546ef6253190809ee3fa7096b3cd7a"
    });
    runtime.setAppShellMode({
      isAuthenticatedAppShell: false,
      shouldSilentlyActivateWaitingWorker: true
    });
    const stop = runtime.start();

    await vi.advanceTimersByTimeAsync(100);
    await Promise.resolve();

    expect(postMessage).not.toHaveBeenCalledWith({ type: "SKIP_WAITING" });
    expect(runtime.getSnapshot()).toMatchObject({
      updateAvailable: false,
      updateReady: false,
      applyState: "idle"
    });
    stop();
  });

  it("recovers when a waiting worker answers a retried version handshake", async () => {
    vi.useFakeTimers();
    let handshakeCount = 0;
    const postMessage = vi.fn((message: { type?: string }, transfer?: Transferable[]) => {
      if (message.type !== "GET_WEB_VERSION") return;
      handshakeCount += 1;
      if (handshakeCount === 2) {
        (transfer?.[0] as MessagePort | undefined)?.postMessage({
          type: "WEB_VERSION",
          version: "web-v2-19c55588a7bd7e56ba7c2e6ada6f27831e8a1b73"
        });
      }
    });
    const waitingWorker = { scriptURL: "/sw.js", postMessage };
    const registrationMock = {
      waiting: waitingWorker,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        controller: {},
        register: vi.fn().mockResolvedValue(registrationMock),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      },
      configurable: true
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-19c55588a7bd7e56ba7c2e6ada6f27831e8a1b73" })
      })
    );

    const runtime = createServiceWorkerRuntime({
      clientVersion: "web-v2-a09221b131546ef6253190809ee3fa7096b3cd7a"
    });
    runtime.setAppShellMode({
      isAuthenticatedAppShell: false,
      shouldSilentlyActivateWaitingWorker: true
    });
    const stop = runtime.start();

    await vi.advanceTimersByTimeAsync(2000);
    await Promise.resolve();

    expect(handshakeCount).toBe(2);
    expect(postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
    stop();
  });

  it("reuses a verified waiting-worker identity when applying", async () => {
    const postMessage = vi.fn((message: { type?: string }, transfer?: Transferable[]) => {
      if (message.type !== "GET_WEB_VERSION") return;
      (transfer?.[0] as MessagePort | undefined)?.postMessage({
        type: "WEB_VERSION",
        version: "web-v2-19c55588a7bd7e56ba7c2e6ada6f27831e8a1b73"
      });
    });
    const waitingWorker = { scriptURL: "/sw.js", postMessage };
    const registrationMock = {
      waiting: waitingWorker,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        controller: {},
        register: vi.fn().mockResolvedValue(registrationMock),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      },
      configurable: true
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-19c55588a7bd7e56ba7c2e6ada6f27831e8a1b73" })
      })
    );

    const runtime = createServiceWorkerRuntime({
      clientVersion: "web-v2-a09221b131546ef6253190809ee3fa7096b3cd7a"
    });
    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });
    const stop = runtime.start();
    await waitFor(() => expect(runtime.getSnapshot().updateReady).toBe(true));
    await waitFor(() =>
      expect(
        postMessage.mock.calls.filter(([message]) => message?.type === "GET_WEB_VERSION")
      ).toHaveLength(1)
    );

    await expect(runtime.applyUpdate()).resolves.toBe(true);

    expect(
      postMessage.mock.calls.filter(([message]) => message?.type === "GET_WEB_VERSION")
    ).toHaveLength(1);
    expect(postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
    stop();
  });

  it("stops retrying a mute worker and uses the direct reload fallback", async () => {
    vi.useFakeTimers();
    const postMessage = vi.fn();
    const waitingWorker = { scriptURL: "/sw.js", postMessage };
    const registrationMock = {
      waiting: waitingWorker,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        controller: {},
        register: vi.fn().mockResolvedValue(registrationMock),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      },
      configurable: true
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-19c55588a7bd7e56ba7c2e6ada6f27831e8a1b73" })
      })
    );
    const reloadPage = vi.fn();
    const runtime = createServiceWorkerRuntime({
      clientVersion: "web-v2-a09221b131546ef6253190809ee3fa7096b3cd7a",
      reloadPage
    });
    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });
    const stop = runtime.start();
    await vi.advanceTimersByTimeAsync(0);

    const firstApply = runtime.applyUpdate();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(firstApply).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(
      postMessage.mock.calls.filter(([message]) => message?.type === "GET_WEB_VERSION")
    ).toHaveLength(5);
    expect(postMessage).not.toHaveBeenCalledWith({ type: "SKIP_WAITING" });
    expect(reloadPage).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(
      postMessage.mock.calls.filter(([message]) => message?.type === "GET_WEB_VERSION")
    ).toHaveLength(5);
    expect(reloadPage).toHaveBeenCalledTimes(1);
    stop();
  });

  it("checks for a new web version when the installed app returns to the foreground", async () => {
    vi.stubEnv("NEXT_PUBLIC_WEB_VERSION", "web-v2-83edbea20711fe9e24487b33f78ab761a3ee7a7b");

    const registrationMock = {
      waiting: null,
      active: {},
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: {},
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 304 })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ webVersion: "web-v2-d254f73b2e3deba4b887879f91ec0a3dffafba80" })
      });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <ServiceWorkerProvider>
        <StateProbe />
      </ServiceWorkerProvider>
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("state").dataset.update).toBe("true");
    });

    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not re-arm a version check after the runtime is stopped", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted")));
        })
    );
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        controller: {},
        register: vi.fn().mockResolvedValue({
          waiting: null,
          active: {},
          update: vi.fn().mockResolvedValue(undefined),
          addEventListener: vi.fn()
        }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      },
      configurable: true
    });

    const runtime = createServiceWorkerRuntime({
      clientVersion: "web-v2-a09221b131546ef6253190809ee3fa7096b3cd7a"
    });
    runtime.setAppShellMode({
      isAuthenticatedAppShell: true,
      shouldSilentlyActivateWaitingWorker: false
    });
    const stop = runtime.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    stop();
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("swallows observer errors to protect fetch callers", () => {
    const unregister = registerWebVersionObserver(() => {
      throw new Error("observer boom");
    });

    expect(() => notifyWebVersionObserver("throwing-version")).not.toThrow();

    unregister();
  });

  it("skips version checks on auth pages", async () => {
    vi.useFakeTimers();

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const registrationMock = {
      waiting: null,
      active: null,
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: null,
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });

    window.history.replaceState({}, "", "/auth/signin");
    vi.mocked(usePathname).mockReturnValue("/auth/signin");

    render(
      <ServiceWorkerProvider>
        <div>child</div>
      </ServiceWorkerProvider>
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(serviceWorkerMock.register).toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000 * 60 * 60);
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(registrationMock.update).not.toHaveBeenCalled();
  });

  it("silently activates a reachable waiting worker on auth pages", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326" })
    });
    vi.stubGlobal("fetch", fetchMock);

    const waitingWorker = { postMessage: vi.fn() };
    const registrationMock = {
      waiting: waitingWorker,
      active: null,
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: {},
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });

    vi.mocked(useSession).mockReturnValue({
      session: null,
      isPending: false,
      refetch: vi.fn()
    });
    window.history.replaceState({}, "", "/auth/signin");
    vi.mocked(usePathname).mockReturnValue("/auth/signin");

    render(
      <ServiceWorkerProvider>
        <div>child</div>
      </ServiceWorkerProvider>
    );

    await waitFor(() => {
      expect(waitingWorker.postMessage).toHaveBeenCalledWith({
        type: "SKIP_WAITING"
      });
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/version",
      expect.objectContaining({ cache: "no-store" })
    );
    expect(registrationMock.update).toHaveBeenCalledTimes(1);
  });

  it("silently activates a newly found waiting worker on auth pages", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ webVersion: "web-v2-a0579c5ea5cfb3e8d67eea3865751aff64ff6326" })
    });
    vi.stubGlobal("fetch", fetchMock);

    let stateChangeHandler: (() => void) | null = null;
    const listeners = new Map<string, Set<() => void>>();
    const installingWorker = {
      state: "installing",
      postMessage: vi.fn(),
      addEventListener: vi.fn((event: string, handler: () => void) => {
        if (event === "statechange") {
          stateChangeHandler = handler;
        }
      })
    };
    const registrationMock = {
      waiting: null,
      installing: installingWorker,
      active: null,
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn((event: string, handler: () => void) => {
        if (!listeners.has(event)) {
          listeners.set(event, new Set());
        }
        listeners.get(event)?.add(handler);
      })
    };
    const serviceWorkerMock = {
      controller: {},
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });

    vi.mocked(useSession).mockReturnValue({
      session: null,
      isPending: false,
      refetch: vi.fn()
    });
    window.history.replaceState({}, "", "/auth/signin");
    vi.mocked(usePathname).mockReturnValue("/auth/signin");

    render(
      <ServiceWorkerProvider>
        <div>child</div>
      </ServiceWorkerProvider>
    );

    await waitFor(() => {
      expect(serviceWorkerMock.register).toHaveBeenCalled();
    });

    act(() => {
      listeners.get("updatefound")?.forEach((handler) => handler());
      installingWorker.state = "installed";
      stateChangeHandler?.();
    });

    await waitFor(() => {
      expect(installingWorker.postMessage).toHaveBeenCalledWith({
        type: "SKIP_WAITING"
      });
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/version",
      expect.objectContaining({ cache: "no-store" })
    );
  });

  it("skips version checks when logged out", async () => {
    vi.useFakeTimers();

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const registrationMock = {
      waiting: null,
      active: null,
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: null,
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };

    vi.mocked(useSession).mockReturnValue({
      session: null,
      isPending: false,
      refetch: vi.fn()
    });

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });

    render(
      <ServiceWorkerProvider>
        <div>child</div>
      </ServiceWorkerProvider>
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(serviceWorkerMock.register).toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000 * 60 * 60);
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(registrationMock.update).not.toHaveBeenCalled();
  });

  it("does not reload on controllerchange while on auth pages", async () => {
    const listeners = new Map<string, Set<() => void>>();
    const registrationMock = {
      waiting: null,
      active: null,
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: {},
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn((event: string, handler: () => void) => {
        if (!listeners.has(event)) {
          listeners.set(event, new Set());
        }
        listeners.get(event)?.add(handler);
      }),
      removeEventListener: vi.fn((event: string, handler: () => void) => {
        listeners.get(event)?.delete(handler);
      })
    };
    const consoleLogMock = vi.spyOn(console, "log").mockImplementation(() => {});

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });

    vi.mocked(useSession).mockReturnValue({
      session: null,
      isPending: false,
      refetch: vi.fn()
    });
    window.history.replaceState({}, "", "/auth/signin");
    vi.mocked(usePathname).mockReturnValue("/auth/signin");

    try {
      render(
        <ServiceWorkerProvider>
          <div>child</div>
        </ServiceWorkerProvider>
      );

      await waitFor(() => {
        expect(serviceWorkerMock.register).toHaveBeenCalled();
      });

      act(() => {
        listeners.get("controllerchange")?.forEach((handler) => handler());
      });

      expect(consoleLogMock).toHaveBeenCalledWith(
        "[SW] New service worker activated outside app shell; skipping reload"
      );
    } finally {
      consoleLogMock.mockRestore();
    }
  });

  it("keeps postMessage and subscribe stable across provider state updates", async () => {
    const waitingWorker = { postMessage: vi.fn() };
    const registrationMock = {
      waiting: waitingWorker,
      active: null,
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn()
    };
    const serviceWorkerMock = {
      controller: null,
      register: vi.fn().mockResolvedValue(registrationMock),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    };
    const renders: Array<{
      postMessage: ReturnType<typeof useServiceWorker>["postMessage"];
      subscribe: ReturnType<typeof useServiceWorker>["subscribe"];
      updateAvailable: boolean;
    }> = [];

    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerMock,
      configurable: true
    });

    render(
      <ServiceWorkerProvider>
        <CallbackProbe onRender={(callbacks) => renders.push(callbacks)} />
      </ServiceWorkerProvider>
    );

    await waitFor(() => {
      expect(serviceWorkerMock.register).toHaveBeenCalled();
    });

    await waitFor(() => {
      expect(renders.some((rendered) => rendered.updateAvailable)).toBe(true);
    });

    const initial = renders[0];
    const afterUpdate = renders.find((rendered) => rendered.updateAvailable);

    expect(initial).toBeDefined();
    expect(afterUpdate).toBeDefined();
    expect(afterUpdate?.postMessage).toBe(initial?.postMessage);
    expect(afterUpdate?.subscribe).toBe(initial?.subscribe);
  });
});
