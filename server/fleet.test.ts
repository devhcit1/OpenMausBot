import { describe, expect, it } from "vitest";
import {
  allocatePort,
  applySignIn,
  assertSlug,
  caddySite,
  createPlan,
  deletePlan,
  desktopsDropIn,
  describeSteps,
  emptyRegistry,
  fenceRules,
  fenceUnit,
  fleetLayout,
  initPlan,
  initialConfig,
  MANAGED_OPENROUTER,
  instanceEnv,
  parseRegistry,
  resumePlan,
  suspendPlan,
  templateUnit,
  upgradePlan,
  type FleetStep,
  type FleetWorkspace,
} from "./fleet.ts";

const layout = fleetLayout("/");
const now = new Date("2026-09-10T08:00:00Z");
const argvOf = (steps: FleetStep[]) => steps.flatMap((step) => (step.kind === "run" ? [step.argv.join(" ")] : []));
const writesOf = (steps: FleetStep[]) => steps.flatMap((step) => (step.kind === "write" ? [step.path] : []));

describe("fleet naming", () => {
  it("accepts DNS-label workspace names and refuses the rest", () => {
    for (const ok of ["acme", "globex-2", "a1"]) expect(() => assertSlug(ok)).not.toThrow();
    for (const bad of ["Acme", "-acme", "a", "acme_inc", "a".repeat(32), "acme.co", "../etc"]) expect(() => assertSlug(bad)).toThrow("not a workspace name");
  });

  it("allocates loopback ports in strides and skips ones already taken", () => {
    const registry = emptyRegistry("agentada.cc");
    expect(allocatePort(registry)).toEqual({ port: 8810, next: 8820 });
    registry.workspaces.acme = { slug: "acme", host: "acme.agentada.cc", port: 8810, webhookPort: 8811, status: "running", createdAt: "" };
    registry.nextPort = 8810;
    expect(allocatePort(registry)).toEqual({ port: 8820, next: 8830 });
    expect(() => parseRegistry('{"version":2}')).toThrow("registry");
    expect(parseRegistry(JSON.stringify(registry)).workspaces.acme?.port).toBe(8810);
  });
});

describe("rendered files", () => {
  it("renders one template unit for every workspace, hardened and parameterised by slug", () => {
    const unit = templateUnit({ node: "/usr/bin/node", script: "/usr/lib/node_modules/openmausbot/cli.js", layout });
    expect(unit).toContain("User=omb-%i");
    expect(unit).toContain("EnvironmentFile=/etc/openmausbot/instances/%i.env");
    expect(unit).toContain("ExecStart=/usr/bin/node /usr/lib/node_modules/openmausbot/cli.js serve --port ${OMB_PORT} --data-dir ${OMB_DATA_DIR} --public-url ${OMB_PUBLIC_URL} --label %i --no-pair");
    for (const line of ["PrivateTmp=yes", "NoNewPrivileges=yes", "ProtectSystem=strict", "ReadWritePaths=/var/lib/openmausbot/%i", "Environment=OMB_BOT_BOX=required"]) expect(unit).toContain(line);
    expect(templateUnit({ node: "/usr/bin/node", script: "/src/server/cli.ts", layout })).toContain("--experimental-strip-types /src/server/cli.ts");
  });

  it("requires the loopback fence to start successfully before every tenant instance", () => {
    const unit = templateUnit({ node: "/usr/bin/node", script: "/src/server/openmausbot.ts", layout });
    const header = unit.split("[Service]")[0];
    expect(header).toContain("After=network-online.target openmausbot-fence.service\n");
    expect(header).toContain("Requires=openmausbot-fence.service\n");
    const fence = fenceUnit(layout);
    expect(fence).toContain("Type=oneshot\nRemainAfterExit=yes\nExecStart=/usr/sbin/nft -f /etc/openmausbot/fence.nft\n");
    expect(fence).not.toContain("Before=openmausbot@.service");
  });

  it("fences each workspace's loopback ports to its own user, Caddy and root", () => {
    const rules = fenceRules([
      { slug: "globex", host: "globex.x", port: 8820, webhookPort: 8821, status: "running", createdAt: "" },
      { slug: "acme", host: "acme.x", port: 8810, webhookPort: 8811, status: "running", createdAt: "" },
    ]);
    expect(rules).toContain("add table inet openmausbot\nflush table inet openmausbot");
    expect(rules.indexOf("omb-acme")).toBeLessThan(rules.indexOf("omb-globex"));
    expect(rules).toContain("oif lo tcp dport { 8810, 8811, 8812 } meta skuid != { omb-acme, caddy, root } reject");
    expect(fenceRules([])).not.toContain("reject");
    const incomplete: FleetWorkspace = { slug: "pending", host: "pending.x", port: 8830, webhookPort: 8831, status: "provisioning", createdAt: "" };
    expect(fenceRules([incomplete])).not.toContain("omb-pending");
    expect(fenceRules([{ ...incomplete, accountCreated: true }])).toContain("omb-pending");
    expect(fenceRules([{ ...incomplete, status: "error", accountCreated: true }])).toContain("omb-pending");
    expect(fenceRules([{ ...incomplete, status: "retained" }])).toContain("omb-pending");
  });

  it("serves a running workspace and answers 503 for a suspended one", () => {
    const running = caddySite({ host: "acme.agentada.cc", port: 8810, webhookPort: 8811, status: "running" });
    expect(running).toContain("acme.agentada.cc {");
    expect(running).toContain("reverse_proxy 127.0.0.1:8811");
    expect(running).toContain("reverse_proxy 127.0.0.1:8810 {");
    expect(running).toContain("flush_interval -1");
    expect(caddySite({ host: "acme.agentada.cc", port: 8810, webhookPort: 8811, status: "suspended" })).toContain('respond "This workspace is suspended." 503');
    for (const status of ["provisioning", "error", "retained"] as const) {
      expect(caddySite({ host: "acme.agentada.cc", port: 8810, webhookPort: 8811, status })).toContain("503");
    }
  });

  it("writes the environment, the first config and the sign-in edits the server reads live", () => {
    const workspace: FleetWorkspace = { slug: "acme", host: "acme.agentada.cc", port: 8810, webhookPort: 8811, status: "running", createdAt: "" };
    expect(instanceEnv({ workspace, dataDir: "/var/lib/openmausbot/acme/.openmausbot", licenseKey: "omb1.k" })).toBe(
      "OMB_DATA_DIR=/var/lib/openmausbot/acme/.openmausbot\nOMB_PORT=8810\nOMB_WEBHOOK_PORT=8811\nOMB_VM_VIEWER_PORT=8812\nOMB_PUBLIC_URL=https://acme.agentada.cc\nOMB_LICENSE_KEY=omb1.k\n",
    );
    expect(JSON.parse(initialConfig({ admins: ["ada@example.test"], members: ["@acme.test"], anthropicKey: "sk-ant-x", monthlyCapUsd: 50 }))).toEqual({
      signIn: { admins: ["ada@example.test"], members: ["@acme.test"] }, anthropic: { key: "sk-ant-x" }, budgets: { monthlyUsd: 50 },
    });
    const added = applySignIn('{"anthropic":{"key":"k"},"signIn":{"admins":["ada@example.test"]}}', "add", "Bob@Acme.test", true);
    expect(JSON.parse(added.config)).toEqual({ anthropic: { key: "k" }, signIn: { admins: ["ada@example.test"], members: ["bob@acme.test"] } });
    expect(added.summary).toContain("chat and approvals");
    const removed = applySignIn(added.config, "remove", "bob@acme.test", false);
    expect(JSON.parse(removed.config).signIn).toEqual({ admins: ["ada@example.test"], members: [] });
    expect(removed.summary).toContain("existing email sessions are rechecked");
    expect(() => applySignIn(added.config, "remove", "nobody@acme.test", false)).toThrow("not on the list");
    expect(() => applySignIn("{}", "add", "not an email", false)).toThrow("email");
    const promoted = applySignIn(added.config, "add", "bob@acme.test", false);
    expect(JSON.parse(promoted.config).signIn).toEqual({ admins: ["ada@example.test", "bob@acme.test"], members: [] });
    const demoted = applySignIn(promoted.config, "add", "ada@example.test", true);
    expect(JSON.parse(demoted.config).signIn).toEqual({ admins: ["bob@acme.test"], members: ["ada@example.test"] });
    expect(() => applySignIn(demoted.config, "add", "bob@acme.test", true)).toThrow("at least one admin");
    expect(() => applySignIn(demoted.config, "remove", "bob@acme.test", false)).toThrow("at least one admin");
  });
});

describe("plans", () => {
  it("initialises the server once: folders, registry, templates, fence, the Caddy import, and reloads", () => {
    const { steps, registry } = initPlan({ domain: "AgentAda.cc", node: "/usr/bin/node", script: "/usr/lib/node_modules/openmausbot/cli.js", layout });
    expect(registry).toEqual({ version: 1, domain: "agentada.cc", nextPort: 8810, workspaces: {} });
    expect(writesOf(steps)).toEqual(["/etc/openmausbot/fleet.json", "/etc/systemd/system/openmausbot@.service", "/etc/openmausbot/fence.nft", "/etc/systemd/system/openmausbot-fence.service"]);
    expect(steps.find((step) => step.kind === "append-once")).toEqual({ kind: "append-once", path: "/etc/caddy/Caddyfile", line: "import /etc/caddy/omb.d/*.caddy" });
    expect(argvOf(steps)).toEqual(["systemctl daemon-reload", "systemctl enable --now openmausbot-fence.service", "systemctl reload caddy"]);
    expect(() => initPlan({ domain: "not a domain", node: "n", script: "s", layout })).toThrow("domain name");
    const withAgent = initPlan({ domain: "agentada.cc", node: "/usr/bin/node", script: "/usr/lib/node_modules/openmausbot/cli.js", operator: "maus", layout });
    expect(withAgent.registry.operator).toBe("maus");
    const agent = withAgent.steps.find((step) => step.kind === "write" && step.path === "/etc/systemd/system/openmausbot-fleet.service");
    expect(agent).toMatchObject({ content: expect.stringContaining("fleet agent --socket /run/openmausbot/fleet.sock --group maus") });
    expect(agent).toMatchObject({ content: expect.stringContaining("RuntimeDirectory=openmausbot") });
    expect(argvOf(withAgent.steps)).toContain("systemctl enable --now openmausbot-fleet.service");
    expect(() => initPlan({ domain: "agentada.cc", node: "n", script: "s", operator: "Not A User", layout })).toThrow("Unix user");
  });

  it("creates a workspace as its own account with private data, a fenced port, a unit and a site", () => {
    const registry = emptyRegistry("agentada.cc");
    const plan = createPlan({ registry, slug: "acme", seed: { admins: ["ada@example.test"], members: [] }, licenseKey: "omb1.k", memoryMax: "1G", now, layout });
    expect(plan.workspace).toEqual({ slug: "acme", host: "acme.agentada.cc", port: 8810, webhookPort: 8811, status: "running", createdAt: now.toISOString() });
    expect(plan.registry.nextPort).toBe(8820);
    const checkpoints = plan.steps.flatMap((step) => step.kind === "write" && step.path === layout.registryFile ? [JSON.parse(step.content)] : []);
    expect(checkpoints.map((checkpoint) => checkpoint.workspaces.acme)).toEqual([
      { ...plan.workspace, status: "provisioning", accountCreated: false },
      { ...plan.workspace, status: "provisioning", accountCreated: true },
      plan.workspace,
    ]);
    expect(plan.steps[0]).toMatchObject({ kind: "write", path: layout.registryFile });
    expect(plan.steps[1]).toMatchObject({ kind: "run", argv: expect.arrayContaining(["useradd"]) });
    expect(plan.steps[2]).toMatchObject({ kind: "write", path: layout.registryFile });
    expect(checkpoints.every((checkpoint) => checkpoint.nextPort === 8820)).toBe(true);
    expect(argvOf(plan.steps)).toEqual([
      "useradd --system --create-home --home-dir /var/lib/openmausbot/acme --shell /usr/sbin/nologin --user-group omb-acme",
      "nft -f /etc/openmausbot/fence.nft",
      "systemctl daemon-reload",
      "systemctl enable --now openmausbot@acme.service",
      "systemctl reload caddy",
    ]);
    const config = plan.steps.find((step) => step.kind === "write" && step.path.endsWith("/acme/.openmausbot/config.json"));
    expect(config).toMatchObject({ mode: 0o600, owner: "omb-acme" });
    const env = plan.steps.find((step) => step.kind === "write" && step.path === "/etc/openmausbot/instances/acme.env");
    expect(env).toMatchObject({ mode: 0o600 });
    // root keeps the environment file: it carries the licence key
    expect(env).not.toHaveProperty("owner");
    expect(plan.steps.find((step) => step.kind === "write" && step.path.endsWith("limits.conf"))).toMatchObject({ content: "[Service]\nMemoryMax=1G\n" });
    expect(plan.steps.find((step) => step.kind === "health")).toMatchObject({ url: "http://127.0.0.1:8810/api/health" });
    const sequence = plan.steps.flatMap((step) => (step.kind === "run" ? [step.argv[0] === "systemctl" ? step.argv.slice(0, 2).join(" ") : step.argv[0]] : step.kind === "health" ? ["health"] : []));
    expect(sequence).toEqual(["useradd", "nft", "systemctl daemon-reload", "systemctl enable", "health", "systemctl reload"]);
    expect(plan.steps.at(-1)).toMatchObject({ kind: "note", text: expect.stringContaining("https://acme.agentada.cc is ready") });
    expect(() => createPlan({ registry: plan.registry, slug: "acme", seed: { admins: ["x@y.test"], members: [] }, layout })).toThrow("already exists");
    expect(() => createPlan({ registry, slug: "beta", seed: { admins: [], members: [] }, layout })).toThrow("at least one admin");
    expect(() => createPlan({ registry, slug: "beta", seed: { admins: ["x@y.test"], members: [] }, memoryMax: "lots", layout })).toThrow("--memory");
  });

  it("suspends, resumes, deletes and upgrades with the registry kept in step", () => {
    const created = createPlan({ registry: emptyRegistry("agentada.cc"), slug: "acme", seed: { admins: ["a@b.test"], members: [] }, now, layout });
    const suspended = suspendPlan({ registry: created.registry, slug: "acme", layout });
    expect(suspended.registry.workspaces.acme?.status).toBe("suspended");
    expect(argvOf(suspended.steps)).toEqual(["systemctl disable --now openmausbot@acme.service", "systemctl reload caddy"]);
    expect(suspended.steps.find((step) => step.kind === "write" && step.path.endsWith("acme.caddy"))).toMatchObject({ content: expect.stringContaining("503") });
    const resumed = resumePlan({ registry: suspended.registry, slug: "acme", layout });
    expect(resumed.registry.workspaces.acme?.status).toBe("running");
    expect(argvOf(resumed.steps)).toEqual(["systemctl enable --now openmausbot@acme.service", "systemctl reload caddy"]);
    const kept = deletePlan({ registry: resumed.registry, slug: "acme", keepData: true, layout });
    expect(kept.registry.workspaces.acme).toMatchObject({ status: "retained", port: 8810 });
    expect(argvOf(kept.steps).some((argv) => argv.startsWith("userdel"))).toBe(false);
    expect(argvOf(deletePlan({ registry: resumed.registry, slug: "acme", keepData: false, layout }).steps)).toContain("userdel --remove omb-acme");
    expect(() => deletePlan({ registry: kept.registry, slug: "acme", keepData: true, layout })).toThrow("operator recovery");
    expect(() => createPlan({ registry: kept.registry, slug: "acme", seed: { admins: ["a@b.test"], members: [] }, layout })).toThrow("already exists");
    expect(fenceRules(Object.values(kept.registry.workspaces))).toContain("omb-acme");
    for (const status of ["provisioning", "error", "retained"] as const) {
      const incomplete = { ...created.registry, workspaces: { acme: { ...created.workspace, status } } };
      expect(() => resumePlan({ registry: incomplete, slug: "acme", layout })).toThrow("operator recovery");
      expect(() => suspendPlan({ registry: incomplete, slug: "acme", layout })).toThrow("operator recovery");
      expect(() => deletePlan({ registry: incomplete, slug: "acme", keepData: false, layout })).toThrow("operator recovery");
    }
    const two = createPlan({ registry: created.registry, slug: "globex", seed: { admins: ["g@x.test"], members: [] }, now, layout }).registry;
    const oneRunning = suspendPlan({ registry: two, slug: "globex", layout }).registry;
    expect(argvOf(upgradePlan({ registry: oneRunning, script: "/usr/lib/node_modules/openmausbot/dist-server/openmausbot.js" }))).toEqual(["npm install -g openmausbot@latest", "systemctl restart openmausbot@acme.service"]);
    const checkout = upgradePlan({ registry: oneRunning, script: "/opt/openmausbot/dist-server/openmausbot.js" });
    expect(argvOf(checkout)).toEqual(["systemctl restart openmausbot@acme.service"]);
    expect(checkout[0]).toMatchObject({ kind: "note", text: expect.stringContaining("/opt/openmausbot/dist-server/openmausbot.js") });
  });

  it("serves the workspaces behind a proxy that ends TLS: plain HTTP on one port, to that proxy only", () => {
    const edge = { proxy: "172.17.0.24", port: 8800 };
    const { registry, steps } = initPlan({ domain: "ai.example.test", node: "/usr/bin/node", script: "/opt/openmausbot/dist-server/openmausbot.js", operator: "maus", edge, layout });
    expect(registry.edge).toEqual(edge);
    expect(parseRegistry(JSON.stringify(registry)).edge).toEqual(edge);
    expect(steps.at(-2)).toMatchObject({ kind: "note", text: expect.stringContaining("only 172.17.0.24 may connect") });
    const created = createPlan({ registry, slug: "acme", seed: { admins: ["a@b.test"], members: [] }, now, layout });
    const site = created.steps.find((step) => step.kind === "write" && step.path.endsWith("acme.caddy"));
    expect(site).toMatchObject({ content: caddySite(created.workspace, edge) });
    const running = caddySite(created.workspace, edge);
    expect(running.split("\n").slice(0, 4)).toEqual(["http://acme.ai.example.test:8800 {", "\t@outside not remote_ip 172.17.0.24", "\troute {", "\t\tabort @outside"]);
    expect(running).toContain("reverse_proxy /hooks/* 127.0.0.1:8811 {");
    expect(running).toContain("reverse_proxy 127.0.0.1:8810 {");
    expect(running.match(/header_up X-Forwarded-Proto https/g)).toHaveLength(2);
    expect(running.match(/header_up X-Forwarded-For \{http\.request\.header\.X-Forwarded-For\}/g)).toHaveLength(2);
    const suspended = suspendPlan({ registry: created.registry, slug: "acme", layout }).steps.find((step) => step.kind === "write" && step.path.endsWith("acme.caddy"));
    expect(suspended).toMatchObject({ content: expect.stringContaining("abort @outside\n\t\trespond \"This workspace is suspended.\" 503") });
    expect(() => initPlan({ domain: "ai.example.test", node: "n", script: "s", edge: { proxy: "pfsense.lan", port: 8800 }, layout })).toThrow("not an IP address");
    expect(() => initPlan({ domain: "ai.example.test", node: "n", script: "s", edge: { proxy: "10.0.0.1", port: 8810 }, layout })).toThrow("below 8810");
    expect(() => parseRegistry(JSON.stringify({ ...registry, edge: { proxy: "x", port: 1 } }))).toThrow("not an IP address");
  });

  it("keeps everything a workspace's user runs off the LAN, except DNS", () => {
    const rules = fenceRules([{ slug: "acme", host: "acme.x", port: 8810, webhookPort: 8811, status: "running", createdAt: "" }]);
    expect(rules).toContain("set lan4 { type ipv4_addr; flags interval; elements = { 10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16 } }");
    expect(rules).toContain("set lan6 { type ipv6_addr; flags interval; elements = { fc00::/7, fe80::/10 } }");
    const acme = rules.split("\n").filter((line) => line.includes("skuid omb-acme"));
    expect(acme).toEqual([
      "\t\tmeta skuid omb-acme ip daddr @lan4 meta l4proto { tcp, udp } th dport 53 accept",
      "\t\tmeta skuid omb-acme ip daddr @lan4 reject",
      "\t\tmeta skuid omb-acme ip6 daddr @lan6 meta l4proto { tcp, udp } th dport 53 accept",
      "\t\tmeta skuid omb-acme ip6 daddr @lan6 reject",
    ]);
  });

  it("gives a workspace with desktops a /tmp that outlives a restart, outside its home, and removes it with the workspace", () => {
    const dropIn = desktopsDropIn(layout, "acme");
    expect(dropIn).toContain("PrivateTmp=no");
    expect(dropIn).toContain("BindPaths=/var/lib/openmausbot/.tmp/acme/tmp:/tmp /var/lib/openmausbot/.tmp/acme/var-tmp:/var/tmp");
    expect(dropIn).toContain("ExecStartPre=+/usr/bin/install -d -m 0700 -o omb-acme -g omb-acme /var/lib/openmausbot/.tmp/acme /var/lib/openmausbot/.tmp/acme/tmp /var/lib/openmausbot/.tmp/acme/var-tmp");
    expect(dropIn).toContain("ExecStartPre=+/usr/bin/find /var/lib/openmausbot/.tmp/acme/tmp /var/lib/openmausbot/.tmp/acme/var-tmp -mindepth 1 -delete");
    expect(dropIn).not.toContain("/var/lib/openmausbot/acme/");
    const created = createPlan({ registry: emptyRegistry("ai.example.test"), slug: "acme", seed: { admins: ["a@b.test"], members: [] }, desktops: true, now, layout });
    expect(argvOf(deletePlan({ registry: created.registry, slug: "acme", keepData: false, layout }).steps)).toContain("rm -rf /var/lib/openmausbot/.tmp/acme");
    expect(argvOf(deletePlan({ registry: created.registry, slug: "acme", keepData: true, layout }).steps).join("\n")).not.toContain("/.tmp/");
  });

  it("gives a workspace with desktops its user ranges, lingering and the override, and stops them with it", () => {
    const unitDir = "/etc/systemd/system/openmausbot@acme.service.d";
    const plain = createPlan({ registry: emptyRegistry("ai.example.test"), slug: "acme", seed: { admins: ["a@b.test"], members: [] }, now, layout });
    expect(plain.workspace).not.toHaveProperty("desktops");
    expect(argvOf(plain.steps).join("\n")).not.toMatch(/subids|linger/);
    expect(writesOf(plain.steps)).not.toContain(`${unitDir}/desktops.conf`);
    const configOf = (steps: typeof plain.steps) => JSON.parse(steps.find((step): step is Extract<typeof step, { kind: "write" }> => step.kind === "write" && step.path.endsWith("/config.json"))!.content);
    expect(configOf(plain.steps)).not.toHaveProperty("localVm");

    const created = createPlan({ registry: emptyRegistry("ai.example.test"), slug: "acme", seed: { admins: ["a@b.test"], members: [] }, desktops: true, now, layout });
    expect(created.workspace.desktops).toBe(true);
    expect(configOf(created.steps).localVm).toEqual({ mode: "per-bot" });
    expect(argvOf(created.steps)[0]).toBe("useradd --system --add-subids-for-system --create-home --home-dir /var/lib/openmausbot/acme --shell /usr/sbin/nologin --user-group omb-acme");
    const dropIn = created.steps.find((step) => step.kind === "write" && step.path === `${unitDir}/desktops.conf`);
    expect(dropIn).toBeDefined();
    const content = dropIn && dropIn.kind === "write" ? dropIn.content : "";
    for (const line of ["NoNewPrivileges=no", "ProtectHome=no", "ProtectSystem=full", "InaccessiblePaths=-/home -/root"]) expect(content).toContain(line);
    expect(content).not.toContain("ReadWritePaths");
    expect(content).toBe(desktopsDropIn(layout, "acme"));
    const order = argvOf(created.steps);
    expect(order.indexOf("loginctl enable-linger omb-acme")).toBeLessThan(order.indexOf("systemctl enable --now openmausbot@acme.service"));

    const suspended = suspendPlan({ registry: created.registry, slug: "acme", layout });
    expect(argvOf(suspended.steps)).toEqual(["systemctl disable --now openmausbot@acme.service", "loginctl disable-linger omb-acme", "loginctl terminate-user omb-acme", "systemctl reload caddy"]);
    expect(argvOf(resumePlan({ registry: suspended.registry, slug: "acme", layout }).steps)).toEqual(["loginctl enable-linger omb-acme", "systemctl enable --now openmausbot@acme.service", "systemctl reload caddy"]);
    const deleted = deletePlan({ registry: created.registry, slug: "acme", keepData: false, layout });
    const deleteOrder = argvOf(deleted.steps);
    expect(deleteOrder.indexOf("loginctl terminate-user omb-acme")).toBeLessThan(deleteOrder.indexOf("userdel --remove omb-acme"));
    expect(deleted.steps).toContainEqual({ kind: "remove", path: `${unitDir}/desktops.conf` });
  });

  it("fences the operator's own workspace to the operator, in every fence a plan writes", () => {
    const fenceOf = (steps: FleetStep[]) => steps.flatMap((step) => (step.kind === "write" && step.path === layout.fenceFile ? [step.content] : []));
    const rule = "oif lo tcp dport { 8080, 8081 } meta skuid != { maus, root } reject";
    const init = initPlan({ domain: "ai.example.test", node: "n", script: "s", operator: "maus", operatorPort: 8080, layout });
    expect(parseRegistry(JSON.stringify(init.registry)).operatorPort).toBe(8080);
    const created = createPlan({ registry: init.registry, slug: "acme", seed: { admins: ["a@b.test"], members: [] }, now, layout });
    const deleted = deletePlan({ registry: created.registry, slug: "acme", keepData: false, layout });
    for (const fence of [...fenceOf(init.steps), ...fenceOf(created.steps), ...fenceOf(deleted.steps)]) expect(fence).toContain(rule);
    expect(fenceOf(initPlan({ domain: "ai.example.test", node: "n", script: "s", operator: "maus", layout }).steps)[0]).not.toContain("reject");
    expect(() => initPlan({ domain: "ai.example.test", node: "n", script: "s", operatorPort: 8080, layout })).toThrow("needs --operator");
    expect(() => initPlan({ domain: "ai.example.test", node: "n", script: "s", operator: "maus", operatorPort: 8809, layout })).toThrow("below 8809");
    expect(() => initPlan({ domain: "ai.example.test", node: "n", script: "s", operator: "maus", operatorPort: 8799, edge: { proxy: "10.0.0.1", port: 8800 }, layout })).toThrow("--edge-port must differ");
  });

  it("seeds only the trusted portal gateway and reserves the portal hostname", () => {
    const registry = emptyRegistry("example.test");
    const seed = { admins: ["owner@example.test"], members: [], portalUrl: "https://admin.example.test", anthropicUrl: "https://admin.example.test/api/gateway/acme/anthropic", anthropicKey: "workspace-scoped-token" };
    const plan = createPlan({ registry, slug: "acme", seed, now, layout });
    const env = plan.steps.find((step) => step.kind === "write" && step.path.endsWith("/acme.env"));
    expect(env).toMatchObject({ mode: 0o600, content: expect.stringContaining("OMB_ADMIN_URL=https://admin.example.test\nOMB_ADMIN_WORKSPACE=acme") });
    expect(env).not.toHaveProperty("owner");
    const config = plan.steps.find((step) => step.kind === "write" && step.path.endsWith("/config.json"));
    expect(config).toMatchObject({ owner: "omb-acme", content: expect.stringContaining('"url": "https://admin.example.test/api/gateway/acme/anthropic"') });
    for (const portalUrl of ["http://admin.example.test", "https://admin.example.test/", "https://user:secret@admin.example.test", "https://admin.example.test/path"]) {
      expect(() => createPlan({ registry, slug: "acme", seed: { ...seed, portalUrl }, layout })).toThrow("HTTPS origin");
    }
    expect(() => createPlan({ registry, slug: "acme", seed: { ...seed, anthropicUrl: "https://other.example.test" }, layout })).toThrow("workspace's portal gateway");
    expect(() => createPlan({ registry, slug: "acme", seed: { ...seed, portalUrl: undefined }, layout })).toThrow("requires portalUrl");
    expect(() => createPlan({ registry, slug: "admin", seed, layout })).toThrow("reserved for the admin portal");
  });

  it("renders privileged steps but never recommends root writes through tenant paths", () => {
    const lines = describeSteps([
      { kind: "mkdir", path: "/var/lib/openmausbot/acme/.openmausbot", mode: 0o700, owner: "omb-acme" },
      { kind: "write", path: "/var/lib/openmausbot/acme/.openmausbot/config.json", content: "secret", mode: 0o600, owner: "omb-acme" },
      { kind: "write", path: "/etc/openmausbot/instances/acme.env", content: "OMB_PORT=8810\n", mode: 0o600 },
      { kind: "run", argv: ["useradd", "--comment", "Acme Inc", "omb-acme"], why: "the account" },
      { kind: "append-once", path: "/etc/caddy/Caddyfile", line: "import /etc/caddy/omb.d/*.caddy" },
      { kind: "note", text: "done" },
    ]);
    expect(lines).toEqual([
      "# Create /var/lib/openmausbot/acme/.openmausbot mode 700 as omb-acme (use fleet --yes; never root chown on tenant paths)",
      "# Write /var/lib/openmausbot/acme/.openmausbot/config.json mode 600 as omb-acme (use fleet --yes; tenant content omitted)",
      "cat > /etc/openmausbot/instances/acme.env <<'OMB_EOF'",
      "OMB_PORT=8810",
      "OMB_EOF",
      "chmod 600 /etc/openmausbot/instances/acme.env",
      "useradd --comment 'Acme Inc' omb-acme   # the account",
      "grep -qxF 'import /etc/caddy/omb.d/*.caddy' /etc/caddy/Caddyfile || printf '\\n%s\\n' 'import /etc/caddy/omb.d/*.caddy' >> /etc/caddy/Caddyfile",
      "# done",
    ]);
  });

  it("seeds private agentful OpenRouter config, including an empty catalog for later assignments", () => {
    const seed = { admins: ["owner@example.test"], members: [], portalUrl: "https://admin.example.test", openrouterKey: "workspace-scoped-token", openrouterUrl: "https://admin.example.test/api/gateway/acme/openrouter/v1", openrouterModels: ["anthropic/claude-sonnet-4"], openrouterDefault: true };
    const registry = emptyRegistry("example.test");
    const plan = createPlan({ registry, slug: "acme", seed, layout });
    const config = plan.steps.find((step) => step.kind === "write" && step.path.endsWith("/opencode.json"));
    expect(config).toMatchObject({ owner: "omb-acme", mode: 0o600 });
    expect(config?.kind === "write" && JSON.parse(config.content)).toEqual({ provider: { [MANAGED_OPENROUTER]: {
      npm: "@ai-sdk/openai-compatible", name: "Managed OpenRouter",
      options: { baseURL: seed.openrouterUrl, apiKey: seed.openrouterKey }, models: { "anthropic/claude-sonnet-4": { name: "anthropic/claude-sonnet-4" } },
    } } });
    expect(plan.steps.filter((step) => step.kind === "mkdir" && step.path.includes("/.config"))).toEqual([
      { kind: "mkdir", path: "/var/lib/openmausbot/acme/.config", mode: 0o700, owner: "omb-acme" },
      { kind: "mkdir", path: "/var/lib/openmausbot/acme/.config/opencode", mode: 0o700, owner: "omb-acme" },
    ]);
    expect(JSON.parse(initialConfig(seed)).defaultModelSelection).toEqual({ instanceId: "opencodeGo", model: `${MANAGED_OPENROUTER}/anthropic/claude-sonnet-4` });
    expect(JSON.parse(initialConfig({ ...seed, openrouterDefault: false, anthropicKey: "other-scoped-token" }))).not.toHaveProperty("defaultModelSelection");
    const empty = createPlan({ registry, slug: "acme", seed: { ...seed, openrouterModels: [], openrouterDefault: false }, layout });
    const emptyConfig = empty.steps.find((step) => step.kind === "write" && step.path.endsWith("/opencode.json"));
    expect(emptyConfig?.kind === "write" && JSON.parse(emptyConfig.content).provider[MANAGED_OPENROUTER].models).toEqual({});
    for (const openrouterUrl of ["https://evil.example.test/v1", "https://admin.example.test/api/gateway/other/openrouter/v1", `${seed.openrouterUrl}?key=secret`]) {
      expect(() => createPlan({ registry, slug: "acme", seed: { ...seed, openrouterUrl }, layout })).toThrow("workspace's portal gateway");
    }
    expect(() => createPlan({ registry, slug: "acme", seed: { ...seed, portalUrl: undefined }, layout })).toThrow("workspace's portal gateway");
    expect(() => createPlan({ registry, slug: "acme", seed: { ...seed, openrouterModels: [] }, layout })).toThrow("requires a model assignment");
    for (const openrouterModels of [["bad\nmodel"], Array(101).fill("provider/model")]) expect(() => createPlan({ registry, slug: "acme", seed: { ...seed, openrouterModels }, layout })).toThrow("valid model IDs");
  });
});
