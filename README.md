# openclaw-icloud-calendar

OpenClaw plugin that reads and writes **Apple iCloud Calendar** directly over CalDAV, using an
Apple ID and an app-specific password. Server-to-server: it runs wherever your OpenClaw gateway
runs (Linux, a Raspberry Pi, a VPS). No macOS, no EventKit, no phone in the loop.

Zero runtime dependencies for the CalDAV path: `fetch` plus a small XML/iCalendar layer written
for exactly the responses iCloud sends.

## Tools

| Tool | What it does |
|------|--------------|
| `icloud_calendar_list` | Calendars available to the account (id, name, color, readOnly) |
| `icloud_calendar_events` | Events in a range (default next 7 days), one calendar or all, sorted |
| `icloud_calendar_get` | One event by UID |
| `icloud_calendar_create` | New event (title, start, calendar; end/duration, location, notes, url, alarms, recurrence) |
| `icloud_calendar_update` | Change fields on an event by UID (etag-protected) |
| `icloud_calendar_delete` | Delete an event by UID (whole series for recurring events) |

Set `readOnly: true` and the three write tools are not registered at all.

## Install

```bash
openclaw plugins install clawhub:openclaw-icloud-calendar
```

(It ships on ClawHub only; keep the `clawhub:` prefix. The bare name would resolve to npm, where it is not published.)

## Setup

1. Turn on two-factor authentication for your Apple Account if it is not already on.
2. Create an app-specific password at <https://account.apple.com> → Sign-In and Security →
   App-Specific Passwords. Name it "OpenClaw". Copy the `xxxx-xxxx-xxxx-xxxx` value.
3. Store it in the OpenClaw secret store as a protected secret (the value is write-only afterwards
   and is never shown to the agent):

   ```bash
   openclaw secrets store set ICLOUD_APP_PASSWORD --kind secret
   ```

4. Configure the plugin in `openclaw.json` and reference the stored secret with a SecretRef:

   ```jsonc
   {
     "plugins": {
       "entries": {
         "openclaw-icloud-calendar": {
           "enabled": true,
           "config": {
             "appleId": "you@icloud.com",
             "appPassword": { "source": "store", "provider": "default", "id": "ICLOUD_APP_PASSWORD" },
             "timezone": "America/Los_Angeles"
           }
         }
       }
     }
   }
   ```

   OpenClaw 2026.12.4 or newer is required. `appPassword` is declared as a secret input (`configContracts.secretInputs`), so the gateway
   resolves any SecretRef source (`store`, `exec`, `file`, `env`) through its own secrets runtime,
   redacts the field in Settings and includes it in `openclaw secrets audit`. `file` and `exec`
   refs need a matching `secrets.providers` entry, as for every other OpenClaw credential.

   `"${ICLOUD_APP_PASSWORD}"` and plain strings also work but are discouraged: environment
   variables of the gateway are readable by commands the agent runs, and plaintext config is
   readable by the agent. Use uppercase environment-variable names as required
   by the gateway.

   **Migrating existing SecretRefs:** Before upgrading, change an old env ref with
   `provider: "env"` to `provider: "default"` (or configure an explicit env provider
   under `secrets.providers`). For an existing file ref with `provider: "secrets"`,
   add the following provider to the existing `secrets.providers` map without
   replacing other entries:

   ```json5
   {
     secrets: {
       providers: {
         secrets: { source: "file", path: "~/.openclaw/secrets.json", mode: "json" }
       }
     }
   }
   ```

   Keep the file private, and its existing absolute JSON pointer ID (for example
   `/icloud/appPassword`). Run `openclaw secrets audit`, then reload secrets. A
   missing or unavailable credential is isolated to the plugin; invalid provider
   policies or unmigrated provider aliases can still prevent gateway startup. The plugin will not resolve an
   unresolved ref independently or silently use another password. A later
   tool call reads the current gateway configuration after secrets reload;
   it discards the cached client when credentials change or become unavailable.
   When `appPassword` is omitted entirely, the legacy `ICLOUD_APP_PASSWORD`
   environment fallback still works; remove an empty `appPassword` key rather
   than leaving it blank. `appleId` can fall back to `ICLOUD_APPLE_ID`. If the
   plugin had an explicit password in this running instance, reload the plugin
   after removing it before intentionally returning to the legacy fallback.


## Configuration

| Key | Type | Default | Notes |
|-----|------|---------|-------|
| `appleId` | string | | Apple Account email. Required. |
| `appPassword` | SecretRef / `${ENV}` / string | | App-specific password. Required. Prefer a SecretRef (`store`, `exec`, `file`, `env`). Never your Apple Account password. |
| `timezone` | IANA string | host time zone | Used to interpret naive times the agent sends and to format results. |
| `serverUrl` | string | `https://caldav.icloud.com` | Must be `https`. Any CalDAV server that speaks the same dialect should work, but iCloud is what is tested. |
| `calendars` | string[] | all | Allowlist of calendar ids or names the agent may see and modify. |
| `readOnly` | boolean | `false` | Do not register create/update/delete. |

## Behavior worth knowing

- **Times.** Results are ISO 8601 with an offset in `timezone`; all-day events use `YYYY-MM-DD`
  with an inclusive `end`. Inputs may be naive local (`2026-08-20T09:00`), `Z`, or offset times.
  New timed events are written to iCloud in UTC; edits preserve an existing named or floating
  timezone, and all-day events use `VALUE=DATE`. Unknown server TZIDs are interpreted in the
  configured timezone and reported in `timezoneWarnings` with the original identifier and
  fallback zone, including EXDATE fallbacks used for occurrence expansion. Time edits are
  rejected when DTSTART or DTEND uses an unknown zone or a matching embedded VTIMEZONE
  definition: the plugin cannot verify those rules safely. Title, location, notes and other
  non-time edits still work and preserve the original time properties and definitions.
  Recognized zones without embedded definitions retain their local recurrence times.
  Explicit timed ends must be strictly after the start. Instantaneous events preserve the
  absence of DTEND and DURATION when staying timed without an explicit end or duration. Custom VTIMEZONE rules are not evaluated.
- **Recurring events.** Queries return the series master with `recurrence` and a best-effort
  `nextOccurrences` list within the queried range (daily/weekly/monthly/yearly with the common
  BYDAY/BYMONTHDAY forms). Exotic rules are passed through in `recurrence.raw`. Updates and deletes
  apply to the whole series. Per-instance overrides made elsewhere are preserved on update and
  reported as `overrideCount`.
- **Concurrency.** Updates and deletes send `If-Match` with the etag from the last read. On a 412 the
  plugin re-reads once and retries; a second conflict returns `conflict`.
- **Verification.** `create` and time-changing `update` return a `verification` block comparing what
  was requested with what iCloud stored, so date parsing drift is visible to the agent.
- **Discovery.** Principal and calendar-home discovery follow iCloud's redirects to the per-account
  `pNN-caldav.icloud.com` host and are cached; a 404 on a cached URL triggers rediscovery.
- **Credential hygiene.** Credentials are sent only to hosts within the configured server's domain
  (`*.icloud.com` by default); redirects to any other host are refused.
- **UID lookup.** iCloud answers `calendar-query` UID prop-filters with a bare 412, so lookups try
  `GET <calendar>/<uid>.ics` first (how Apple clients and this plugin name objects) and fall back to
  scanning the calendar. Pass `calendar` to update/get/delete when you know it; it avoids the scan.
- **Untrusted content.** Titles, notes, locations and URLs are wrapped in per-session
  `[UNTRUSTED_CALENDAR_DATA_…]` markers and instruction-like text is flagged, so the agent does not
  treat invitation text as commands.
- **Errors.** Tool results carry `error.code`: `auth_failed`, `not_found`, `conflict`,
  `read_only_calendar`, `invalid_input`, `not_configured`, `server_error`.

## Troubleshooting

- `auth_failed` with credentials you are sure about: you are using the Apple Account password. Only
  app-specific passwords work over CalDAV. Also note Apple revokes every app-specific password when
  you change your Apple Account password.
- Nothing listed / calendar missing: shared calendars you only have read access to and the Birthdays
  calendar show as `readOnly`; reminder lists (VTODO) are hidden on purpose.
- Times off by hours: set `timezone` explicitly. The default is the gateway host's zone.

## Development

```bash
npm install
npm test                # unit + fake-server tests, no network
npm run typecheck
npm run build
npm run plugin:check    # @openclaw/plugin-inspector
```

Live test against a real account (creates and deletes one `[openclaw-test]` event):

```bash
ICLOUD_INTEGRATION=1 ICLOUD_TEST_APPLE_ID=you@icloud.com ICLOUD_TEST_APP_PASSWORD=<app-specific password> \
ICLOUD_TEST_CALENDAR=Home npm run test:integration
```

Design notes live in `docs/superpowers/specs/`.

## Not in v1

Reminders (VTODO), Contacts (CardDAV), attendees/invitations, free-busy, per-instance edits of
recurring events, multiple accounts.

## License

MIT
