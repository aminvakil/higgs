import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { RemoteExecutionEnv, scanHostKey, sshConnection } from "@earendil-works/pi-env";

export async function execution(home: string) {
  const host = process.env.HIGGS_SANDBOX;
  const root = host === undefined ? home : "/home/devel";
  const cwd = join(root, "workspace");
  if (host === undefined) {
    const env = new NodeExecutionEnv({ cwd, shellEnv: { TELEGRAM_BOT_TOKEN: undefined } });
    return { root, env, [Symbol.asyncDispose]: () => env.cleanup(ctx) };
  }

  if (host !== "127.0.0.1") throw new Error("HIGGS_SANDBOX must be 127.0.0.1");
  const target = {
    host, user: "devel", hostKeyAlias: host, configFile: "/dev/null",
    knownHostsFile: "/tmp/higgs_known_hosts",
  };
  // The private loopback is the trust boundary. Pin the server key for this run.
  const { lines } = await scanHostKey(target);
  await writeFile(target.knownHostsFile, lines.join("\n") + "\n");
  const { connection } = sshConnection(target);
  const env = new RemoteExecutionEnv({ connection, id: "higgs:sandbox", cwd });
  return { root, env, [Symbol.asyncDispose]: () => connection.close() };
}
