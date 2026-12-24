import { describe, expect, it, vi } from "vitest";
import plugin from "../src/index.js";
import { FakeICloud } from "./helpers/fake-icloud.js";
import { assertPluginCapabilitySecretAvailable } from "openclaw/plugin-sdk/secret-input-runtime";

vi.mock("openclaw/plugin-sdk/secret-input-runtime", () => ({ assertPluginCapabilitySecretAvailable: vi.fn() }));

function fakeApi(config: Record<string, unknown>) {
  const tools: { name: string; execute: (id: string, p: Record<string, unknown>) => Promise<{ content: { text: string }[] }> }[] = [];
  const logs: string[] = [];
  let currentConfig = config;
  let pluginsEnabled = true;
  let entryEnabled: boolean | undefined = true;
  return {
    api: {
      pluginConfig: config,
      runtime: { config: { current: () => ({ plugins: { enabled: pluginsEnabled, entries: entryEnabled === undefined ? {} : { "openclaw-icloud-calendar": { enabled: entryEnabled, config: currentConfig } } } }) } },
      logger: { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) },
      registerTool: (t: (typeof tools)[number]) => tools.push(t),
    },
    tools,
    logs,
    update: (next: Record<string, unknown>) => { currentConfig = next; },
    setEnabled: (plugins: boolean, entry: boolean | undefined) => { pluginsEnabled = plugins; entryEnabled = entry; },
  };
}

describe("plugin entry", () => {
  it("registers six tools by default and three in readOnly mode", () => {
    const a = fakeApi({ appleId: "a@b.com", appPassword: "x" });
    (plugin as unknown as { register: (api: unknown) => void }).register(a.api);
    expect(a.tools.map((t) => t.name)).toEqual([
      "icloud_calendar_list",
      "icloud_calendar_events",
      "icloud_calendar_get",
      "icloud_calendar_create",
      "icloud_calendar_update",
      "icloud_calendar_delete",
    ]);
    const b = fakeApi({ appleId: "a@b.com", appPassword: "x", readOnly: true });
    (plugin as unknown as { register: (api: unknown) => void }).register(b.api);
    expect(b.tools.map((t) => t.name)).toEqual(["icloud_calendar_list", "icloud_calendar_events", "icloud_calendar_get"]);
  });

  it("never calls CalDAV or leaks a credential when an unresolved ref reaches the plugin", async () => {
    const request = vi.fn(() => { throw new Error("unexpected fetch"); });
    vi.stubGlobal("fetch", request);
    vi.stubEnv("ICLOUD_APP_PASSWORD", "legacy-password-fixture");
    vi.stubEnv("TEST_ICLOUD_PW", "restricted-value-fixture");
    try {
      const a = fakeApi({ appleId: "a@b.com", appPassword: { source: "env", provider: "restricted", id: "TEST_ICLOUD_PW" } });
      (plugin as unknown as { register: (api: unknown) => void }).register(a.api);
      const res = await a.tools[0].execute("1", {});
      expect(JSON.parse(res.content[0].text).error.code).toBe("not_configured");
      expect(request).not.toHaveBeenCalled();
      const text = JSON.stringify({ res, logs: a.logs });
      expect(text).not.toContain("legacy-password-fixture");
      expect(text).not.toContain("restricted-value-fixture");
      expect(text).not.toContain("TEST_ICLOUD_PW");
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("recovers after secret resolution, uses rotated credentials and rejects revocation without re-registering", async () => {
    const fake = new FakeICloud([{ path: "/1234/calendars/home/", name: "Fixture" }]);
    vi.stubGlobal("fetch", fake.fetch);
    vi.stubEnv("ICLOUD_APP_PASSWORD", "legacy-password-fixture");
    const unresolved = { source: "store", provider: "default", id: "TEST_ICLOUD_PW" };
    const a = fakeApi({ appleId: fake.username, appPassword: unresolved });
    const mock = vi.mocked(assertPluginCapabilitySecretAvailable);
    const tool = () => a.tools[0].execute("1", {});
    const denied = async () => expect(JSON.parse((await tool()).content[0].text).error.code).toBe("not_configured");
    try {
      (plugin as unknown as { register: (api: unknown) => void }).register(a.api);
      await denied();
      expect(fake.log).toHaveLength(0);
      for (const password of ["fresh-fixture-one", "rotated-fixture-two"]) {
        fake.password = password;
        a.update({ appleId: fake.username, appPassword: password });
        const previous = fake.log.length;
        const result = JSON.parse((await tool()).content[0].text);
        expect(result.calendars).toHaveLength(1);
        const calls = fake.log.slice(previous);
        expect(calls.length).toBeGreaterThan(0);
        expect(calls.every(call => call.headers.authorization === "Basic " + Buffer.from(`${fake.username}:${password}`).toString("base64"))).toBe(true);
        const afterDiscovery = fake.log.length;
        expect(JSON.parse((await tool()).content[0].text).calendars).toHaveLength(1);
        expect(fake.log).toHaveLength(afterDiscovery); // unchanged config reuses discovery
      }
      const previous = fake.log.length;
      // Even an apparently resolved value must not bypass the host's availability policy.
      mock.mockImplementationOnce(() => { throw new Error("fixture credential unavailable"); });
      await denied();
      a.update({ appleId: fake.username, appPassword: unresolved });
      await denied();
      expect(fake.log).toHaveLength(previous);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      mock.mockReset();
    }
  });

  it("does not use cached credentials when plugin or entry is disabled or removed", async () => {
    const fake = new FakeICloud([{ path: "/1234/calendars/home/", name: "Fixture" }]);
    const a = fakeApi({ appleId: fake.username, appPassword: fake.password });
    vi.stubGlobal("fetch", fake.fetch);
    try {
      (plugin as unknown as { register: (api: unknown) => void }).register(a.api);
      const tool = () => a.tools[0].execute("1", {});
      expect(JSON.parse((await tool()).content[0].text).calendars).toHaveLength(1);
      const previous = fake.log.length;
      for (const [plugins, entry] of [[false, true], [true, false], [true, undefined]] as const) {
        a.setEnabled(plugins, entry);
        expect(JSON.parse((await tool()).content[0].text).error.code).toBe("not_configured");
      }
      expect(fake.log).toHaveLength(previous);
    } finally { vi.unstubAllGlobals(); }
  });

  it("allows legacy env-only activation without an entry but fails closed after an explicit password is removed", async () => {
    const fake = new FakeICloud([{ path: "/1234/calendars/home/", name: "Fixture" }]);
    vi.stubGlobal("fetch", fake.fetch);
    vi.stubEnv("ICLOUD_APPLE_ID", fake.username);
    vi.stubEnv("ICLOUD_APP_PASSWORD", fake.password);
    const a = fakeApi({});
    a.setEnabled(true, undefined);
    try {
      (plugin as unknown as { register: (api: unknown) => void }).register(a.api);
      const tool = () => a.tools[0].execute("1", {});
      expect(JSON.parse((await tool()).content[0].text).calendars).toHaveLength(1);
      a.setEnabled(true, true);
      a.update({ appleId: fake.username, appPassword: fake.password });
      expect(JSON.parse((await tool()).content[0].text).calendars).toHaveLength(1);
      const previous = fake.log.length;
      a.setEnabled(true, undefined);
      expect(JSON.parse((await tool()).content[0].text).error.code).toBe("not_configured");
      expect(fake.log).toHaveLength(previous);
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  });

  it("returns a structured not_configured error instead of throwing", async () => {
    const a = fakeApi({});
    delete process.env.ICLOUD_APPLE_ID;
    delete process.env.ICLOUD_APP_PASSWORD;
    (plugin as unknown as { register: (api: unknown) => void }).register(a.api);
    const res = await a.tools[0].execute("1", {});
    const parsed = JSON.parse(res.content[0].text);
    expect(parsed.success).toBe(false);
    expect(parsed.error.code).toBe("not_configured");
    expect(parsed.error.message).toMatch(/not configured|configure/);
    expect(a.logs.some((l) => l.includes("not configured"))).toBe(true);
  });
});
