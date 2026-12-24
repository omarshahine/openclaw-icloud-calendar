import { describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, mkdirSync, copyFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { CalDavClient } from "../src/caldav/client.js";
import { extractUid } from "../src/caldav/query.js";
import { Session } from "../src/caldav/discovery.js";
import { componentToEvent, parseEventDocument, patchEvent } from "../src/ical/event.js";
import { expandRrule, recurrenceToRrule, rruleToRecurrence } from "../src/ical/rrule.js";
import { handleCreate, handleDelete, handleUpdate, type Context } from "../src/tools/handlers.js";
import { markEvent } from "../src/sanitize.js";
import { FakeICloud } from "./helpers/fake-icloud.js";

const tz = "America/Los_Angeles";
const opts = { tz, calendarId: "test", calendarName: "Test", readOnly: false };
const document = (start = "DTSTART;TZID=America/Los_Angeles:20261031T090000", extra = "", uid = "synthetic") =>
  ["BEGIN:VCALENDAR", "BEGIN:VEVENT", `UID:${uid}`, start, "DURATION:PT1H", "RRULE:FREQ=DAILY;COUNT=3", extra, "END:VEVENT", "END:VCALENDAR"].filter(Boolean).join("\r\n");
function setup(fetchWrap?: (fake: FakeICloud) => typeof fake.fetch) {
  const fake = new FakeICloud([{ path: "/test/cal/", name: "Test" }, { path: "/test/other/", name: "Other" }]);
  const client = new CalDavClient({ serverUrl: fake.root, username: "synthetic", password: "synthetic", fetch: fetchWrap?.(fake) ?? fake.fetch });
  fake.username = fake.password = "synthetic";
  const ctx: Context = { session: new Session(client), config: { appleId: "synthetic", appPassword: "synthetic", timezone: tz, serverUrl: fake.root, calendars: [], readOnly: false } };
  return { fake, ctx };
}
const range = { start: new Date("2026-10-31T00:00:00Z"), end: new Date("2026-11-04T00:00:00Z") };

describe("follow-up recurrence regressions", () => {
  it("uses DATE UNTIL for all-day input and timed conversion", () => {
    expect(recurrenceToRrule({ frequency: "DAILY", until: "2026-11-03T02:00:00Z" }, tz, true)).toContain("UNTIL=20261102");
    const parsed = parseEventDocument(document(undefined, "").replace("COUNT=3", "UNTIL=20261103T020000Z"));
    const current = componentToEvent(parsed, opts);
    expect(patchEvent(parsed, current, { allDay: true }, tz)).toContain("UNTIL=20261102");
  });
  it.each(["DTSTART:20261031T160000Z", "DTSTART;TZID=Unknown/Zone:20261031T090000", "DTSTART:20261031T090000"])("expands %s through DST", (start) => {
    const ev = componentToEvent(parseEventDocument(document(start)), { ...opts, range });
    expect(ev.nextOccurrences).toEqual(start.endsWith("Z")
      ? ["2026-10-31T09:00:00-07:00", "2026-11-01T08:00:00-08:00", "2026-11-02T08:00:00-08:00"]
      : ["2026-10-31T09:00:00-07:00", "2026-11-01T09:00:00-08:00", "2026-11-02T09:00:00-08:00"]);
  });
  it.each(["", ";WKST=MO", ";WKST=SU"])("honors weekly anchors %s", (suffix) => {
    const exp = expandRrule(`FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,MO;COUNT=4${suffix}`, {
      start: { year: 2026, month: 8, day: 16, hour: 0, minute: 0, second: 0 }, allDay: true, tz,
      rangeStart: new Date("2026-08-01Z"), rangeEnd: new Date("2026-10-01Z"), exdates: new Set(), cap: 10,
    });
    expect(exp.occurrences.map(o => (o as { day: number }).day)).toEqual(suffix === ";WKST=SU" ? [16, 17, 30, 31] : [16, 24, 30, 7]);
    if (suffix) expect(rruleToRecurrence(`FREQ=WEEKLY${suffix}`, tz).weekStart).toBe(suffix.slice(-2));
  });
  it("intersects monthly weekday and negative month-day selectors", () => {
    const exp = expandRrule("FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYMONTHDAY=-1;COUNT=3", {
      start: { year: 2026, month: 8, day: 31, hour: 0, minute: 0, second: 0 }, allDay: true, tz,
      rangeStart: new Date("2026-08-01Z"), rangeEnd: new Date("2027-01-01Z"), exdates: new Set(), cap: 10,
    });
    expect(exp.occurrences).toEqual([{ year: 2026, month: 8, day: 31 }, { year: 2026, month: 9, day: 30 }, { year: 2026, month: 11, day: 30 }]);
  });
  it("stops searching empty monthly intersections at the range boundary", () => {
    const utc = Date.UTC;
    let calls = 0;
    const spy = vi.spyOn(Date, "UTC").mockImplementation((...args: Parameters<typeof Date.UTC>) => {
      if (++calls > 500) throw new Error("Monthly search exceeded its work budget");
      return utc(...args);
    });
    try {
      const exp = expandRrule("FREQ=MONTHLY;BYDAY=1MO;BYMONTHDAY=31;COUNT=3", {
        start: { year: 2026, month: 8, day: 1, hour: 0, minute: 0, second: 0 }, allDay: true, tz,
        rangeStart: new Date("2026-08-01Z"), rangeEnd: new Date("2027-01-01Z"), exdates: new Set(), cap: 10,
      });
      expect(exp).toEqual({ occurrences: [], supported: true, truncated: false });
    } finally {
      spy.mockRestore();
    }
  });
  it("keeps WKST while applying structured recurrence edits", () => {
    const rec = rruleToRecurrence("FREQ=WEEKLY;WKST=SU;COUNT=4;BYDAY=MO", tz);
    const edited = recurrenceToRrule({ ...rec, count: 2, byDay: ["TU"] }, tz, false);
    expect(edited).toContain("WKST=SU");
    expect(edited).toContain("COUNT=2");
    expect(edited).toContain("BYDAY=TU");
    expect(edited).not.toContain("COUNT=4");
  });
  it("decodes only VEVENT UID text, parameters and folding", () => {
    expect(extractUid(document(undefined, "", "encoded\\,uid\\;value"))).toBe("encoded,uid;value");
    expect(extractUid(document().replace("UID:synthetic", 'uid;X-LABEL="a:b":syn\r\n thetic'))).toBe("synthetic");
    expect(extractUid("BEGIN:VCALENDAR\r\nUID:outside\r\nEND:VCALENDAR")).toBeUndefined();
  });
  it.each([{ duration: 90 }, { end: "2026-10-31T11:00" }, { start: "2026-10-31T12:00" }])("keeps named recurrence zone for %j", (input) => {
    const parsed = parseEventDocument(document());
    const out = patchEvent(parsed, componentToEvent(parsed, opts), input, tz);
    expect(out).toContain(input.start ? "DTSTART;TZID=America/Los_Angeles:20261031T120000" : "DTSTART;TZID=America/Los_Angeles:20261031T090000");
    expect(out).toContain("DTEND;TZID=America/Los_Angeles:");
  });
  it.each(["Unknown/Zone", "Eastern Standard Time", "America/Los_Angeles"])("rejects custom-zone time edits without mutation: %s", (raw) => {
    const definition = ["BEGIN:VTIMEZONE", `TZID:${raw}`, "BEGIN:STANDARD", "DTSTART:19700101T000000", "TZOFFSETFROM:-0500", "TZOFFSETTO:-0500", "END:STANDARD", "END:VTIMEZONE"].join("\r\n");
    const source = document(`DTSTART;TZID=${raw}:20261031T090000`).replace("DURATION:PT1H", `DTEND;TZID=${raw}:20261031T100000`).replace("BEGIN:VEVENT", `${definition}\r\nBEGIN:VEVENT`);
    for (const input of [{ duration: 90 }, { end: "2026-10-31T13:00:00Z" }, { start: "2026-10-31T19:00:00Z" }, { allDay: true }]) {
      const parsed = parseEventDocument(source);
      const before = structuredClone(parsed);
      expect(() => patchEvent(parsed, componentToEvent(parsed, opts), { title: "Changed", ...input }, tz)).toThrow(/custom time zone.*cannot edit safely/);
      expect(parsed).toEqual(before);
    }
    const parsed = parseEventDocument(source);
    const out = patchEvent(parsed, componentToEvent(parsed, opts), { title: "Changed", notes: "Updated" }, tz);
    expect(out).toContain(`DTSTART;TZID=${raw}:20261031T090000`);
    expect(out).toContain(`DTEND;TZID=${raw}:20261031T100000`);
    expect(out).toContain(definition);
    expect(out).toContain("SUMMARY:Changed");
  });
  it("rejects unknown zones without embedded definitions and custom end zones", () => {
    for (const source of [document("DTSTART;TZID=Unknown/Zone:20261031T090000"), document().replace("DURATION:PT1H", "DTEND;TZID=Unknown/Zone:20261031T100000")]) {
      const parsed = parseEventDocument(source);
      expect(() => patchEvent(parsed, componentToEvent(parsed, opts), { duration: 90 }, tz)).toThrow(/custom time zone.*cannot edit safely/);
    }
  });
  it("keeps a verified recurring zone at local noon across DST after a move", () => {
    const parsed = parseEventDocument(document());
    const out = patchEvent(parsed, componentToEvent(parsed, opts), { start: "2026-10-31T12:00", duration: 60 }, tz);
    const event = componentToEvent(parseEventDocument(out), { ...opts, range });
    expect(event.nextOccurrences).toEqual(["2026-10-31T12:00:00-07:00", "2026-11-01T12:00:00-08:00", "2026-11-02T12:00:00-08:00"]);
    expect(new Date(event.start).toISOString()).toBe("2026-10-31T19:00:00.000Z");
  });
  it.each(["2026-10-31T08:00", "2026-10-31T09:00"])("rejects a verified-zone end at or before start: %s", (end) => {
    const parsed = parseEventDocument(document());
    expect(() => patchEvent(parsed, componentToEvent(parsed, opts), { end }, tz)).toThrow(/end must be after start/);
  });
  it("treats inherited object keys as unknown timezone identifiers", () => {
    const parsed = parseEventDocument(document("DTSTART;TZID=constructor:20261031T090000"));
    const current = componentToEvent(parsed, opts);
    expect(current.timezoneWarnings?.[0].originalTzid).toBe("constructor");
    expect(() => patchEvent(parsed, current, { start: "2026-10-31T19:00:00Z" }, tz)).toThrow(/custom time zone.*cannot edit safely/);
  });
  it("moves an instantaneous event without introducing an endpoint", () => {
    const parsed = parseEventDocument(document().replace("DURATION:PT1H\r\n", ""));
    const current = componentToEvent(parsed, opts);
    const out = patchEvent(parsed, current, { start: "2026-10-31T19:00:00Z" }, tz);
    const moved = parseEventDocument(out);
    expect(moved.master.props.some(p => p.name === "DTEND" || p.name === "DURATION")).toBe(false);
    const event = componentToEvent(moved, opts);
    expect(new Date(event.start).toISOString()).toBe("2026-10-31T19:00:00.000Z");
    expect(event.end).toBe(event.start);
    for (const end of ["2026-10-31T18:00:00Z", "2026-10-31T19:00:00Z"]) {
      expect(() => patchEvent(parseEventDocument(out), event, { end }, tz)).toThrow(/end must be after start/);
    }
  });
  it("moves a Windows-alias event without an embedded definition", () => {
    const parsed = parseEventDocument(document("DTSTART;TZID=Eastern Standard Time:20261031T090000"));
    const out = patchEvent(parsed, componentToEvent(parsed, opts), { start: "2026-10-31T19:00:00Z" }, tz);
    expect(out).toContain("DTSTART;TZID=Eastern Standard Time:20261031T150000");
    expect(out).toContain("DTEND;TZID=Eastern Standard Time:20261031T160000");
    const event = componentToEvent(parseEventDocument(out), opts);
    expect(new Date(event.start).toISOString()).toBe("2026-10-31T19:00:00.000Z");
    expect(new Date(event.end).toISOString()).toBe("2026-10-31T20:00:00.000Z");
  });
  it("warns when a range expansion falls back for EXDATE zones", () => {
    const parsed = parseEventDocument(document(undefined, "EXDATE;TZID=Unknown/Zone:20261101T090000,20261102T090000"));
    const event = componentToEvent(parsed, { ...opts, range });
    expect(event.timezoneWarnings).toEqual([
      { property: "EXDATE", originalTzid: "Unknown/Zone", fallbackTimezone: tz },
    ]);
    expect(event.nextOccurrences).toEqual(["2026-10-31T09:00:00-07:00"]);
  });
  it("reports unknown start and end zones without losing their identifiers", () => {
    const parsed = parseEventDocument(document("DTSTART;TZID=Unknown/Start:20261031T090000")
      .replace("DURATION:PT1H", "DTEND;TZID=Unknown/End:20261031T100000"));
    const event = componentToEvent(parsed, opts);
    expect(markEvent(event).timezoneWarnings?.[0].originalTzid).toContain("UNTRUSTED_CALENDAR_DATA_");
    expect(event.timezoneWarnings).toEqual([
      { property: "DTSTART", originalTzid: "Unknown/Start", fallbackTimezone: tz },
      { property: "DTEND", originalTzid: "Unknown/End", fallbackTimezone: tz },
    ]);
    expect(componentToEvent(parseEventDocument(document()), opts).timezoneWarnings).toBeUndefined();
  });
  it("removes detached instances only when clearing recurrence", () => {
    const ics = document().replace("END:VCALENDAR", "BEGIN:VEVENT\r\nUID:synthetic\r\nRECURRENCE-ID:20261101T160000Z\r\nDTSTART:20261101T180000Z\r\nEND:VEVENT\r\nEND:VCALENDAR");
    for (const clear of [false, true]) {
      const parsed = parseEventDocument(ics);
      const out = patchEvent(parsed, componentToEvent(parsed, opts), clear ? { recurrence: null } : { title: "Changed" }, tz);
      expect(parseEventDocument(out).overrides).toHaveLength(clear ? 0 : 1);
    }
  });
});

describe("follow-up write regressions", () => {
  it.each([
    { start: "2026-10-31T19:00:00Z" },
    { title: "Renamed", allDay: false },
  ])("updates instantaneous events and verifies their stored zero duration: %j", async (input) => {
    const { fake, ctx } = setup();
    const href = fake.seed("/test/cal/", "synthetic.ics", document().replace("DURATION:PT1H\r\n", ""));
    const result = await handleUpdate(ctx, { uid: "synthetic", calendar: "Test", ...input });
    expect(result.verification?.allFieldsMatch).toBe(true);
    expect(result.event.end).toBe(result.event.start);
    expect(new Date(result.event.start).toISOString()).toBe(input.start ? "2026-10-31T19:00:00.000Z" : "2026-10-31T16:00:00.000Z");
    if (input.title) expect(result.event.title).toBe("Renamed");
    const stored = parseEventDocument(fake.objects.get(href)!.ics);
    expect(stored.master.props.some(p => p.name === "DTEND" || p.name === "DURATION")).toBe(false);
    expect(fake.log.filter(l => l.method === "PUT")).toHaveLength(1);
    for (const end of [result.event.start, "2026-10-31T00:00:00Z"]) {
      await expect(handleUpdate(ctx, { uid: "synthetic", calendar: "Test", end })).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(fake.log.filter(l => l.method === "PUT")).toHaveLength(1);
  });

  it.each([false, true])("resolves create after discovery move and checks writability %s", async (readOnly) => {
    const { fake, ctx } = setup();
    await ctx.session.getCalendars();
    fake.calendars[0].path = "/test/moved/";
    fake.calendars[0].readOnly = readOnly;
    const result = handleCreate(ctx, { calendar: "Test", title: "Synthetic", start: "2026-10-31" });
    if (readOnly) await expect(result).rejects.toMatchObject({ code: "read_only_calendar" });
    else {
      const res = await result;
      expect(res.event.calendarId).toBe("moved");
      const puts = fake.log.filter(l => l.method === "PUT");
      expect(puts).toHaveLength(2);
      expect(puts[0].url.split("/").pop()).toBe(puts[1].url.split("/").pop());
      expect(puts[1].url).toContain("/moved/");
    }
  });
  it.each(["update", "delete"])("rejects ambiguous unqualified %s", async (operation) => {
    const { fake, ctx } = setup();
    fake.seed("/test/cal/", "object.ics", document());
    fake.seed("/test/other/", "object.ics", document());
    await expect(operation === "update" ? handleUpdate(ctx, { uid: "synthetic", title: "Changed" }) : handleDelete(ctx, { uid: "synthetic" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(fake.log.filter(l => ["PUT", "DELETE"].includes(l.method))).toHaveLength(0);
    await (operation === "update" ? handleUpdate(ctx, { uid: "synthetic", calendar: "Test", title: "Changed" }) : handleDelete(ctx, { uid: "synthetic", calendar: "Test" }));
  });
  it.each(["update", "delete"])("rejects replaced identity after %s conflict", async (operation) => {
    let changed = false;
    const { fake, ctx } = setup(f => async (url, init) => {
      if (init.method === (operation === "update" ? "PUT" : "DELETE") && !changed) {
        changed = true;
        f.objects.set(url, { ics: document(undefined, "", "replacement"), etag: '"new"' });
      }
      return f.fetch(url, init);
    });
    const href = fake.seed("/test/cal/", "object.ics", document());
    await expect(operation === "update" ? handleUpdate(ctx, { uid: "synthetic", title: "Changed" }) : handleDelete(ctx, { uid: "synthetic" })).rejects.toMatchObject({ code: "conflict" });
    expect(extractUid(fake.objects.get(href)!.ics)).toBe("replacement");
  });
  it("verifies against the successful conflict baseline", async () => {
    let changed = false;
    const { fake, ctx } = setup(f => async (url, init) => {
      if (init.method === "PUT" && !changed) {
        changed = true;
        f.objects.set(url, { ics: document("DTSTART:20261031T170000Z"), etag: '"new"' });
      }
      return f.fetch(url, init);
    });
    fake.seed("/test/cal/", "object.ics", document());
    const result = await handleUpdate(ctx, { uid: "synthetic", duration: 90 });
    expect(result.verification?.allFieldsMatch).toBe(true);
    expect(result.verification?.requestedStart).toBe("2026-10-31T10:00:00-07:00");
  });
});

describe("follow-up build and client regressions", () => {
  it("advertises the same minimum host as its peer range", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    expect(pkg.peerDependencies.openclaw).toBe(pkg.openclaw.compat.pluginApi);
  });
  it("uses lockfile-managed inspector in scripts and workflow", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    expect(pkg.devDependencies["@openclaw/plugin-inspector"]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.scripts["plugin:ci"]).not.toContain("npx");
    expect(pkg.scripts["plugin:check"]).not.toContain("npx");
    const workflow = readFileSync(".github/workflows/plugin-inspector.yml", "utf8");
    expect(workflow).toContain("npm ci");
    expect(workflow).toContain("npm run plugin:ci");
  });
  it.each([undefined, null, "", 123])("rejects invalid version fields %s", (version) => {
    const dir = mkdtempSync(join(tmpdir(), "calendar-version-test-"));
    mkdirSync(join(dir, "scripts"));
    copyFileSync("scripts/check-versions.sh", join(dir, "scripts/check-versions.sh"));
    for (const file of ["package.json", "marketplace.json", "openclaw.plugin.json"]) writeFileSync(join(dir, file), JSON.stringify(file === "marketplace.json" ? { plugins: [{ version }] } : { version }));
    const result = spawnSync("bash", [join(dir, "scripts/check-versions.sh")], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("package.json");
  });
  it.each(["redirect", "untrusted", "missing", "retry", "limit"])("cancels discarded %s response bodies", async (kind) => {
    const cancel = vi.fn(async () => { throw new Error("cancel failure"); });
    let calls = 0;
    const client = new CalDavClient({ serverUrl: "https://caldav.icloud.com", username: "synthetic", password: "synthetic", fetch: async () => {
      calls++;
      if (calls > 1 && kind !== "limit") return new Response("ok");
      return { status: kind === "retry" ? 503 : 302, headers: new Headers(kind === "missing" ? {} : { location: kind === "untrusted" ? "https://example.org" : "/next" }), body: { cancel } } as unknown as Response;
    } });
    if (["untrusted", "missing", "limit"].includes(kind)) await expect(client.get("https://caldav.icloud.com/")).rejects.toMatchObject({ code: "server_error" });
    else await expect(client.get("https://caldav.icloud.com/")).resolves.toMatchObject({ text: "ok" });
    expect(cancel).toHaveBeenCalledTimes(kind === "limit" ? 6 : 1);
  });
});
