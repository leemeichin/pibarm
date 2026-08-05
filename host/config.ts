import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface HostConfig {
  allowedOrigins: string[];
  home: string;
  hostname: string;
  port: number;
  sessionsDir: string;
  tokenFile: string;
  unixSocket: string;
}

export function loadHostConfig(env: NodeJS.ProcessEnv = process.env): HostConfig {
  const home = resolve(env.PIBARM_HOME || join(homedir(), ".pi", "pibarm"));
  const port = parsePort(env.PIBARM_PORT);
  return {
    allowedOrigins: (env.PIBARM_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
    home,
    hostname: env.PIBARM_HOST || "127.0.0.1",
    port,
    sessionsDir: join(home, "sessions"),
    tokenFile: join(home, "host-token"),
    unixSocket: env.PIBARM_SOCKET || join(home, "pibarm.sock"),
  };
}

function parsePort(value: string | undefined): number {
  if (value === undefined || value === "") return 43121;
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error("PIBARM_PORT must be 0–65535");
  return port;
}
