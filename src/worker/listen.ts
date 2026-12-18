// Serving the `agent-team` socket. On Windows it is a named pipe, which can't be removed like a stale Unix socket: while
// a worker Orca is replacing still holds it, a new worker's listen fails with EADDRINUSE, so it keeps trying.
import { chmodSync, existsSync, lstatSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { connect, type Server } from "node:net";
import { homedir } from "node:os";
import { dirname, sep } from "node:path";
import { socketOwner } from "../shared/paths";

/**
 * Makes the folder of a Unix socket this user's alone (0700) before the socket is served there: ~/.orca-ensemble, or the
 * folder in /tmp used when that path is too long, which must then be a real folder of this user's, not a link and not one
 * someone else made first. Returns what is wrong, or null. Windows pipes have no folder.
 */
export function privateSocketFolder(path: string, uid: number | undefined = process.getuid?.(), home: string = homedir()): string | null {
  if (path.startsWith("\\\\")) return null;
  const dir = dirname(path);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // In the home folder a link is the user's own doing; elsewhere it may be anyone's.
    const stat = dir.startsWith(home + sep) ? statSync(dir) : lstatSync(dir);
    if (!stat.isDirectory()) return `${dir} is not a folder`;
    if (uid !== undefined && stat.uid !== uid) return `${dir} belongs to another user`;
    if ((stat.mode & 0o077) !== 0) chmodSync(dir, 0o700);
    return null;
  } catch (error) {
    return String(error);
  }
}

/**
 * Listens on a socket or pipe, trying again while another process holds it: every `delayMs` for `attempts` tries, then
 * says so once and keeps trying ten times slower, so a late release is still taken. Closing the server ends the tries.
 * Any other error is logged.
 */
export function listenRetrying(server: Server, path: string, log: (message: string) => void, attempts = 20, delayMs = 500): void {
  let tries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  server.once("close", () => {
    closed = true;
    clearTimeout(timer);
  });
  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EADDRINUSE" || server.listening) {
      log(`agent-team socket: ${String(error)}`);
      return;
    }
    tries += 1;
    if (tries === attempts) log(`agent-team socket: ${path} is still in use by another process; still trying`);
    if (!closed) timer = setTimeout(() => closed || server.listen(path), tries >= attempts ? delayMs * 10 : delayMs);
  });
  server.listen(path);
}

/**
 * Listens on a socket an earlier version's worker served, once that worker has let it go: agents it started still name
 * that socket, and an update (which moves the plugin to another folder) would otherwise leave them unable to reach the
 * team. A live socket is never taken: on Unix a socket file nobody answers on is stale and removed first; a Windows pipe
 * is free when its holder is gone. Tries every `delayMs` for `attempts` tries, then ten times slower, until the server
 * closes. Returns at once.
 */
export function listenWhenFree(server: Server, path: string, log: (message: string) => void, attempts = 60, delayMs = 1000): void {
  let tries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  server.once("close", () => {
    closed = true;
    clearTimeout(timer);
  });
  const later = () => {
    tries += 1;
    if (closed) return;
    timer = setTimeout(attempt, tries >= attempts ? delayMs * 10 : delayMs);
    timer.unref?.();
  };
  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE" && !server.listening) later();
    else log(`agent-team socket ${path}: ${String(error)}`);
  });
  const attempt = () => {
    if (closed) return;
    if (path.startsWith("\\\\")) return void server.listen(path);
    const owner = socketOwner(path);
    if (owner === "foreign") return log(`agent-team socket: ${path} belongs to another user; not serving it`);
    if (owner === "none") {
      // Nothing there, or a file that is no socket: leave a file alone.
      if (existsSync(path)) return log(`agent-team socket: ${path} is not a socket; not serving it`);
      return void server.listen(path);
    }
    const probe = connect(path);
    probe.once("connect", () => {
      // Still served (the earlier worker is still stopping). Half-close instead of destroying at once, so the peer
      // reads a clean EOF rather than a connection reset, and drop the socket when the peer lets go (or soon after,
      // so a peer that never closes can't keep the probe alive).
      probe.end();
      const drop = setTimeout(() => probe.destroy(), 1000);
      drop.unref?.();
      probe.once("close", () => {
        clearTimeout(drop);
        probe.destroy();
      });
      later();
    });
    probe.once("error", (error: NodeJS.ErrnoException) => {
      probe.destroy();
      if (closed) return;
      if (error.code !== "ECONNREFUSED" && error.code !== "ENOENT") return later();
      try {
        if (socketOwner(path) === "own") unlinkSync(path);
      } catch {
        // Gone already.
      }
      server.listen(path);
    });
  };
  attempt();
}
