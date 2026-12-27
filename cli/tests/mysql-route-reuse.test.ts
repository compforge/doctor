import { expect, test } from "bun:test";
import { ClientManager } from "@compforge/harness-common";
import { MysqlDatabase } from "@compforge/harness-toolbox/db/mysql";
import { KubectlExecutor } from "@compforge/harness-toolbox/kubernetes/executor";
import { PortForwardTransport } from "@compforge/harness-toolbox/transport";
import { tcpTransports, PluginMysqlClient, type KubernetesAccessNeed, type PluginClientContext } from "@compforge/doctor-plugin";
import { createServer } from "mysql2";
import { once } from "node:events";
import type { AddressInfo, Server } from "node:net";
import { createPluginContext } from "../src/plugin/context";
import { logService } from "./log-fixture";

const rules: KubernetesAccessNeed[] = [
  { requirement: "required", purpose: "discover relay", rule: { verb: "list", resource: "pods" } },
  { requirement: "required", purpose: "start relay", rule: { verb: "create", resource: "pods/exec" } },
  { requirement: "required", purpose: "dial relay", rule: { verb: "create", resource: "pods/portforward" } },
];

test("reuse a successful MySQL path across Services inside one authorized root", async () => {
  const server = createServer(connection => {
    connection.on("error", () => {});
    connection.serverHandshake({ protocolVersion: 10, serverVersion: "8.0.0", connectionId: 1,
      statusFlags: 2, characterSet: 45, capabilityFlags: 0xf7ff });
    connection.on("quit", () => connection.destroy());
  });
  // mysql2 exposes the listener address through its underlying net.Server.
  const listener = (server as typeof server & { _server: Server })._server;
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const destination = { host: "127.0.0.1", port: (listener.address() as AddressInfo).port };
  const owners = [new ClientManager(), new ClientManager()];
  const attempts: string[] = [];
  const target = { host: "db.demo.svc.cluster.local", port: 3306, user: "test", password: "", database: "sample" };
  let forwardAvailable = false;
  let relayAvailable = true;
  const networkError = () => Object.assign(new Error("unavailable"), { code: "ETIMEDOUT" });
  function context(name: string, opts: { owner?: ClientManager; namespace?: string; cluster?: string; access?: boolean } = {}) {
    const location = opts.cluster ?? "test";
    return createPluginContext(undefined, { namespace: opts.namespace ?? "demo", context: location }, {
      environment: { kind: "kubernetes", name: location, context: location, server: "https://example.invalid" },
      clients: opts.owner ?? owners[0], service: logService(name),
      capability: { access: { kubernetes: opts.access === false ? [] : rules } },
    });
  }
  async function acquire(ctx: PluginClientContext, address = target) {
    // Simulate the two authorized Kubernetes sockets, with a real MySQL handshake after mapping.
    const access = ctx.infra.kubernetes;
    access.inNamespace = () => access;
    access.portForward = async () => { attempts.push("port-forward"); if (!forwardAvailable) throw networkError(); return destination; };
    access.podRelay = async () => { attempts.push("pod-relay"); if (!relayAvailable) throw networkError(); return destination; };
    const client = new PluginMysqlClient(ctx, address, { signal: ctx.signal, connectTimeoutMs: 1000, queryTimeoutMs: 1000 });
    try { await client.initialize(); }
    finally { await client.dispose(); }
    return attempts.splice(0);
  }
  try {
    expect(await acquire(context("one"))).toEqual(["port-forward", "pod-relay"]);
    expect(await acquire(context("two"), { ...target, database: "different" })).toEqual(["pod-relay"]);
    expect(await acquire(context("two"), { ...target, port: 3307 })).toEqual(["port-forward", "pod-relay"]);
    expect(await acquire(context("two", { namespace: "other" }))).toEqual(["port-forward", "pod-relay"]);
    expect(await acquire(context("two", { cluster: "other" }))).toEqual(["port-forward", "pod-relay"]);
    expect(await acquire(context("two", { owner: owners[1] }))).toEqual(["port-forward", "pod-relay"]);

    forwardAvailable = true;
    expect(await acquire(context("direct-only", { access: false }))).toEqual(["port-forward"]);
    relayAvailable = false;
    expect(await acquire(context("three"))).toEqual(["pod-relay", "port-forward"]);
    expect(await acquire(context("four"))).toEqual(["port-forward"]);
  } finally {
    await Promise.all(owners.map(owner => owner.dispose()));
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("shared TCP cooldown survives a failed acquisition but respects forwarding grants and command scope", async () => {
  const owners = [new ClientManager(), new ClientManager()];
  const address = { host: "192.0.2.1", port: 3306 };
  const attempts: string[] = [];
  const borrow = async (service: string, owner = owners[0], namespace = "demo", grants = rules) => {
    const kube = { namespace, context: "test" };
    const ctx = createPluginContext(new KubectlExecutor(kube), kube, {
      environment: { kind: "kubernetes", name: "test", context: "test", server: "https://example.invalid" },
      clients: owner, service: logService(service), capability: { access: { kubernetes: grants } },
    });
    try {
      const client = await ctx.clients.get({
        clientKey: "test-db",
        createClient: context => {
          const [path] = tcpTransports(context);
          if (!(path instanceof PortForwardTransport)) throw new Error("missing native route");
          const db = new MysqlDatabase([path], { connectTimeoutMs: 500, queryTimeoutMs: 500 }, async () => {
            attempts.push(service);
            throw Object.assign(new Error("unreachable"), { code: "ETIMEDOUT", syscall: "connect" });
          });
          return { path, async initialize() {}, dispose: () => db.close(),
            dial: () => db.initialize({ ...address, database: service, user: service, password: "" }) };
        },
      });
      await expect(client.dial()).rejects.toThrow();
      return client.path;
    } finally { await ctx.dispose(); }
  };
  try {
    const [first, second] = await Promise.all([borrow("one"), borrow("two")]);
    expect(first).toBe(second);
    expect(first.reachability(address)).toBe("unreachable");
    expect(attempts).toHaveLength(1);
    expect(await borrow("three")).toBe(first);
    expect(attempts).toHaveLength(1);
    const restricted = await borrow("restricted", owners[0], "demo", []);
    await expect(restricted.connect({ host: "db.demo.svc.cluster.local", port: 3306 })).rejects.toThrow("pods/portforward");
    await borrow("other-ns", owners[0], "other");
    await borrow("other-command", owners[1]);
    expect(attempts.slice(1)).toEqual(["restricted", "other-ns", "other-command"]);
    await owners[0].dispose();
    expect(first.state).toBe("disposed");
  } finally {
    await Promise.all(owners.map(owner => owner.dispose()));
  }
});
