import { EventEmitter, getEventListeners } from "node:events";
import http, { type ClientRequest, type IncomingMessage } from "node:http";
import { createConnection, type Socket } from "node:net";
import type * as Net from "node:net";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { createFireTv, type FireTvDevice } from "../src/index.js";

vi.mock("node:net", async (importOriginal) => ({
  ...(await importOriginal<typeof Net>()),
  createConnection: vi.fn(),
}));

// Drive HTTP responses and TCP events independently: no real network or receiver.
class FakeSocket extends EventEmitter {
  destroy = vi.fn(() => this);
}

interface PendingRequest {
  options: http.RequestOptions;
  socket: FakeSocket;
  respond: (status?: number, body?: string) => void;
}

let device: FireTvDevice;
let requests: PendingRequest[];
let sockets: FakeSocket[];
let added: MockInstance<AbortSignal["addEventListener"]>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockImplementation(() => Date.now());
  requests = [];
  sockets = [];
  added = vi.spyOn(AbortSignal.prototype, "addEventListener");
  vi.spyOn(http, "request").mockImplementation(((
    options: http.RequestOptions,
    callback: (response: IncomingMessage) => void,
  ) => {
    const socket = new FakeSocket();
    const request = Object.assign(socket, { end: vi.fn() });
    requests.push({
      options,
      socket,
      respond(status = 201, body = "") {
        const response = Object.assign(new FakeSocket(), { statusCode: status });
        callback(response as unknown as IncomingMessage);
        response.emit("data", Buffer.from(body));
        response.emit("end");
      },
    });
    return request as unknown as ClientRequest;
  }) as typeof http.request);
  vi.mocked(createConnection).mockReset();
  vi.mocked(createConnection).mockImplementation(() => {
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket as unknown as Socket;
  });
  device = createFireTv({
    host: "receiver.invalid",
    port: 18080,
    dialPort: 18009,
    timeoutMs: 1000,
  });
});

afterEach(async () => {
  await device.disconnect();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function expectClean() {
  expect(vi.getTimerCount()).toBe(0);
  for (const signal of new Set(added.mock.contexts)) {
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  }
  for (const socket of sockets) expect(socket.destroy).toHaveBeenCalled();
}

async function acceptDial() {
  const launched = device.launchRemote();
  await vi.advanceTimersByTimeAsync(0);
  requests[0]!.respond();
  await vi.advanceTimersByTimeAsync(0);
  return { launched };
}

describe("DIAL activation and native startup", () => {
  it("waits after DIAL acceptance for a delayed native listener without authenticating", async () => {
    const { launched } = await acceptDial();
    let complete = false;
    void launched.then(() => {
      complete = true;
    });
    expect(requests[0]!.options).toMatchObject({
      hostname: "receiver.invalid",
      port: 18009,
      method: "POST",
      path: "/apps/FireTVRemote",
    });
    expect(createConnection).toHaveBeenLastCalledWith({ host: "receiver.invalid", port: 18080 });
    sockets[0]!.emit("error", Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
    await vi.advanceTimersByTimeAsync(49);
    expect(sockets).toHaveLength(1);
    expect(complete).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    sockets[1]!.emit("error", Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
    await vi.advanceTimersByTimeAsync(50);
    expect(complete).toBe(false);
    sockets[2]!.emit("connect");
    await launched;
    expect(requests).toHaveLength(1);
    await expect(device.sendKey("home")).rejects.toMatchObject({ code: "state" });
    await expect(device.connect()).rejects.toMatchObject({ code: "state" });
    expectClean();
  });

  it("uses the remaining DIAL deadline rather than starting a fresh native timeout", async () => {
    const launched = device.launchRemote();
    const failure = expect(launched).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(800);
    requests[0]!.respond();
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(199);
    expect(sockets[0]!.destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await failure;
    expectClean();
  });

  it.each(["pending socket", "retry timer"])(
    "cleans up native timeout with a %s",
    async (phase) => {
      const { launched } = await acceptDial();
      const failure = expect(launched).rejects.toMatchObject({ code: "timeout" });
      if (phase === "retry timer") {
        await vi.advanceTimersByTimeAsync(975);
        sockets[0]!.emit("error", Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
      }
      await vi.advanceTimersByTimeAsync(1000);
      await failure;
      expect(sockets).toHaveLength(1);
      expectClean();
    },
  );

  it.each(["pending socket", "retry timer"])("cancels startup with a %s", async (phase) => {
    const { launched } = await acceptDial();
    const failure = expect(launched).rejects.toMatchObject({ code: "cancelled" });
    if (phase === "retry timer") {
      sockets[0]!.emit("error", Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
    }
    await device.disconnect();
    await failure;
    expectClean();
    await vi.advanceTimersByTimeAsync(2000);
    expect(sockets).toHaveLength(1);
  });

  it.each(["timeout", "cancelled"])("cleans up DIAL %s before probing", async (code) => {
    const launched = device.launchRemote();
    const failure = expect(launched).rejects.toMatchObject({ code });
    await vi.advanceTimersByTimeAsync(0);
    if (code === "timeout") await vi.advanceTimersByTimeAsync(1000);
    else await device.disconnect();
    await failure;
    expect(requests[0]!.socket.destroy).toHaveBeenCalled();
    expect(sockets).toHaveLength(0);
    expectClean();
  });

  it.each(["EHOSTUNREACH", "ENETUNREACH", "ECONNRESET", "EACCES", "ENOTFOUND"])(
    "fails immediately without retrying %s",
    async (code) => {
      const { launched } = await acceptDial();
      const failure = expect(launched).rejects.toMatchObject({ code: "network" });
      sockets[0]!.emit("error", Object.assign(new Error("private network details"), { code }));
      await failure;
      expectClean();
      await vi.advanceTimersByTimeAsync(2000);
      expect(sockets).toHaveLength(1);
      expect(requests).toHaveLength(1);
    },
  );

  it("cleans up synchronous connection errors without retrying", async () => {
    vi.mocked(createConnection).mockImplementation(() => {
      throw new Error("invalid address");
    });
    const launched = device.launchRemote();
    const failure = expect(launched).rejects.toMatchObject({ code: "network" });
    await vi.advanceTimersByTimeAsync(0);
    requests[0]!.respond();
    await failure;
    expect(createConnection).toHaveBeenCalledTimes(1);
    expectClean();
  });

  it("does not retry failed DIAL requests", async () => {
    const launched = device.launchRemote();
    const failure = expect(launched).rejects.toMatchObject({ code: "http", statusCode: 503 });
    await vi.advanceTimersByTimeAsync(0);
    requests[0]!.respond(503);
    await failure;
    await vi.advanceTimersByTimeAsync(2000);
    expect(requests).toHaveLength(1);
    expect(sockets).toHaveLength(0);
    expectClean();
  });

  it.each(["PIN display", "PIN verify", "control"])(
    "does not retry refused %s requests",
    async (operation) => {
      device = createFireTv({
        host: "receiver.invalid",
        protocol: "http",
        clientToken: "saved-token",
        timeoutMs: 1000,
      });
      let pending: Promise<unknown>;
      if (operation === "control") {
        const connected = device.connect();
        await vi.advanceTimersByTimeAsync(0);
        requests[0]!.respond(
          200,
          JSON.stringify({ osVersion: "1", platformType: "FireTV", turnstileVersion: "1" }),
        );
        await connected;
        pending = device.sendKey("menu");
      } else {
        const pairing = device.startPairing();
        if (operation === "PIN verify") {
          await vi.advanceTimersByTimeAsync(0);
          requests[0]!.respond(200, JSON.stringify({ description: "OK" }));
          const session = await pairing;
          pending = session.submitCode("1234");
        } else pending = pairing;
      }
      const failure = expect(pending).rejects.toMatchObject({ code: "network" });
      await vi.advanceTimersByTimeAsync(0);
      const count = requests.length;
      requests[count - 1]!.socket.emit(
        "error",
        Object.assign(new Error("refused"), { code: "ECONNREFUSED" }),
      );
      await failure;
      await vi.advanceTimersByTimeAsync(2000);
      expect(requests).toHaveLength(count);
      expect(sockets).toHaveLength(0);
      expectClean();
    },
  );
});
