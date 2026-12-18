// An update installs the plugin in another folder (plugins/<plugin>/<content hash>). The teams running then go on: the
// state folder is the same for every installed version, the new version takes in what earlier ones kept in folders of
// their own, and serves the socket the agents an earlier version started still name.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dataDir, otherVersions, versionDataDir, versionsFolder } from "../src/shared/paths";
import { listenWhenFree } from "../src/worker/listen";
import { adoptEarlierState } from "../src/worker/migrate";

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "oe-upd-")));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const hash = (digit: string) => digit.repeat(64);

describe("the state folder", () => {
  it("is one for every version Orca installs, and a folder of its own for any other plugin folder", () => {
    const parent = "/Users/me/Library/Application Support/orca/plugins/duegin.ensemble";
    expect(versionsFolder(`${parent}/${hash("a")}`, "darwin")).toBe(parent);
    expect(dataDir(`${parent}/${hash("a")}`, "darwin")).toBe(dataDir(`${parent}/${hash("b")}`, "darwin"));
    expect(dataDir(`${parent}/${hash("a")}`, "darwin")).not.toBe(versionDataDir(`${parent}/${hash("a")}`, "darwin"));
    // A checkout keeps its state where it always did.
    expect(versionsFolder("/Users/me/project/orca-ensemble", "darwin")).toBeNull();
    expect(dataDir("/Users/me/project/orca-ensemble", "darwin")).toBe(versionDataDir("/Users/me/project/orca-ensemble", "darwin"));
    expect(versionsFolder(`${parent}/${hash("A")}`, "darwin")).toBeNull();
    // Windows paths, either case.
    const win = "C:\\Users\\Me\\AppData\\Roaming\\orca\\plugins\\duegin.ensemble";
    expect(versionsFolder(`${win}\\${hash("c")}`, "win32")).toBe(win);
    expect(dataDir(`${win}\\${hash("c")}`, "win32")).toBe(dataDir(`${win.toLowerCase()}\\${hash("d")}`, "win32"));
  });

  it("finds the other versions installed beside this one", () => {
    const parent = join(base, "duegin.ensemble");
    for (const name of [hash("a"), hash("b"), ".install-provenance", "current"]) mkdirSync(join(parent, name), { recursive: true });
    expect(otherVersions(join(parent, hash("b")))).toEqual([join(parent, hash("a"))]);
    expect(otherVersions(join(base, "checkout"))).toEqual([]);
  });
});

describe("taking in earlier versions' state", () => {
  const write = (file: string, value: unknown) => {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
  };
  const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));

  it("takes in runs and sessions once, keeping the newer run and what the shared folder has", async () => {
    const dir = join(base, "shared");
    const older = join(base, "v1");
    const newer = join(base, "v2");
    write(join(older, "index.json"), { leads: { t1: { from: "v1" }, t0: { from: "v1" } }, members: { m1: { from: "v1" } } });
    write(join(older, "runs", "R1.json"), { id: "R1", updatedAt: "2026-12-06T09:00:00Z", from: "v1" });
    write(join(older, "runs", "R0.json"), { id: "R0", updatedAt: "2026-12-01T00:00:00Z" });
    write(join(newer, "index.json"), { leads: { t1: { from: "v2" } }, launches: { L1: { from: "v2" } } });
    write(join(newer, "runs", "R1.json"), { id: "R1", updatedAt: "2026-12-06T10:00:00Z", from: "v2" });
    writeFileSync(join(newer, "runs", "broken.json"), "{");
    // The newer folder was written last.
    utimesSync(join(older, "index.json"), new Date(2026, 11, 1), new Date(2026, 11, 1));
    utimesSync(join(older, "runs"), new Date(2026, 11, 1), new Date(2026, 11, 1));
    // The shared folder's own session stays.
    write(join(dir, "index.json"), { leads: { t0: { from: "shared" } }, members: {}, launches: {}, planners: {} });

    const taken = await adoptEarlierState(dir, [older, newer, join(base, "missing")]);
    expect(taken).toEqual([newer, older]);
    const index = read(join(dir, "index.json"));
    expect(index.leads).toEqual({ t0: { from: "shared" }, t1: { from: "v2" } });
    expect(index.members).toEqual({ m1: { from: "v1" } });
    expect(index.launches).toEqual({ L1: { from: "v2" } });
    expect(read(join(dir, "runs", "R1.json")).from).toBe("v2");
    expect(read(join(dir, "runs", "R0.json")).id).toBe("R0");
    expect(existsSync(join(dir, "runs", "broken.json"))).toBe(false);

    // Once: a run the plugin later closed and pruned, or a launch it took, doesn't come back.
    rmSync(join(dir, "runs", "R0.json"));
    expect(await adoptEarlierState(dir, [older, newer])).toEqual([]);
    expect(existsSync(join(dir, "runs", "R0.json"))).toBe(false);
  });

  it("leaves the shared folder alone when there is nothing to take in", async () => {
    const dir = join(base, "shared");
    expect(await adoptEarlierState(dir, [dir, join(base, "missing")])).toEqual([]);
    expect(existsSync(join(dir, "index.json"))).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("serving an earlier version's socket", () => {
  const ask = (path: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = connect(path);
      socket.setEncoding("utf8");
      let text = "";
      socket.on("data", (chunk: string) => (text += chunk));
      socket.on("end", () => resolve(text));
      socket.on("error", reject);
      socket.write("ping\n");
    });
  // listenWhenFree probes a live socket by connecting, half-closing its write side, and waiting up to a second for the
  // peer's EOF before dropping the probe — the peer sees a clean half-close instead of a reset, so its reply arrives as EOF.
  const answering = (text: string) =>
    createServer((socket) => {
      // Only the probe's reset is expected noise here; any other socket failure should fail the test loudly.
      socket.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "ECONNRESET") throw error;
      });
      socket.end(text);
    });
  const listening = (server: Server) => new Promise<void>((resolve) => (server.listening ? resolve() : server.once("listening", () => resolve())));

  it("waits while the earlier worker still serves it, then takes it", async () => {
    const path = join(base, "old.sock");
    const old = answering("old");
    await new Promise<void>((resolve) => old.listen(path, () => resolve()));
    const ours = answering("new");
    const logs: string[] = [];
    const started = Date.now();
    listenWhenFree(ours, path, (message) => logs.push(message), 60, 50);
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(ours.listening).toBe(false);
      expect(await ask(path)).toBe("old");
      old.close();
      await listening(ours);
      expect(await ask(path)).toBe("new");
      // The answered probe is dropped at once, so the takeover must not wait out the silent-peer grace period (M5).
      expect(Date.now() - started).toBeLessThan(1000);
      expect(logs).toEqual([]);
    } finally {
      old.close();
      ours.close();
    }
  });

  it("takes a socket its worker left behind, and never a file that is no socket", async () => {
    const path = join(base, "stale.sock");
    // A worker that ended without closing its socket leaves the file.
    const child = spawn(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(path)}, () => console.log("up"))`], { stdio: ["ignore", "pipe", "ignore"] });
    await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    expect(existsSync(path)).toBe(true);
    const ours = answering("new");
    listenWhenFree(ours, path, () => undefined, 60, 50);
    try {
      await listening(ours);
      expect(await ask(path)).toBe("new");
    } finally {
      ours.close();
    }

    const file = join(base, "file.sock");
    writeFileSync(file, "");
    const logs: string[] = [];
    const other = answering("x");
    listenWhenFree(other, file, (message) => logs.push(message), 60, 50);
    await new Promise((resolve) => setTimeout(resolve, 100));
    other.close();
    expect(other.listening).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("");
    expect(logs[0]).toContain("is not a socket");
  });

  it("gives a silent peer's probe a grace period, drops it, and still waits for the socket (M5)", async () => {
    const path = join(base, "silent.sock");
    const silent = createServer((socket) => {
      socket.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "ECONNRESET") throw error;
      });
      socket.resume(); // never answers, never closes
    });
    await new Promise<void>((resolve) => silent.listen(path, () => resolve()));
    const ours = answering("new");
    const logs: string[] = [];
    listenWhenFree(ours, path, (message) => logs.push(message), 60, 50);
    try {
      // The probe half-closes, waits out the grace period for an EOF that never comes, then gives up
      // without killing the peer — and without mistaking the silent peer for a stale socket file.
      await new Promise((resolve) => setTimeout(resolve, 1200));
      expect(ours.listening).toBe(false);
      silent.close();
      await listening(ours);
      expect(await ask(path)).toBe("new");
      expect(logs).toEqual([]);
    } finally {
      silent.close();
      ours.close();
    }
  });
});
