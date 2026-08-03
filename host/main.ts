#!/usr/bin/env bun
import { HostToken } from "./auth.js";
import { loadHostConfig } from "./config.js";
import { HostGateway } from "./gateway.js";
import { HostRouter } from "./router.js";
import { SessionHost } from "./session-host.js";

const config = loadHostConfig();
const token = await HostToken.loadOrCreate(config.tokenFile);
const sessions = await SessionHost.open(config.sessionsDir);
const router = new HostRouter(token, sessions);
const gateway = await HostGateway.start(config, router);
let stopping = false;

console.log(`pibarmd listening on ws://${config.hostname}:${gateway.port}/ws and ${config.unixSocket}`);

async function stop(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`pibarmd stopping (${signal})`);
  await gateway.stop();
  await sessions.shutdown();
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void stop(signal).then(
      () => process.exit(0),
      (error) => {
        console.error(error);
        process.exit(1);
      },
    );
  });
}
