/**
 * Plugin configuration and secret resolution.
 *
 * `appPassword` is declared as a secret input in openclaw.plugin.json
 * (`configContracts.secretInputs`), so the OpenClaw secrets runtime resolves
 * SecretRefs (env, file, exec, store) before the plugin sees its config and
 * hands us the resolved string. An unresolved ref is intentionally denied:
 * resolving it ourselves could bypass gateway provider restrictions.
 */

import { CalDavError } from "./errors.js";
import { isValidTimeZone } from "./ical/tz.js";

export interface SecretRef {
  source: "env" | "file" | "exec" | "store";
  provider: string;
  id: string;
}

export interface RawPluginConfig {
  appleId?: string;
  appPassword?: string | SecretRef;
  timezone?: string;
  serverUrl?: string;
  calendars?: string[];
  readOnly?: boolean;
}

export interface ResolvedConfig {
  appleId: string;
  appPassword: string;
  timezone: string;
  serverUrl: string;
  calendars: string[];
  readOnly: boolean;
}

export const DEFAULT_SERVER_URL = "https://caldav.icloud.com";

/** Expand a single "${VAR}" reference; plain strings pass through. */
function expandEnv(value: string, env: NodeJS.ProcessEnv): string {
  const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value.trim());
  return m ? env[m[1]] ?? "" : value;
}

function resolvePassword(value: string | SecretRef | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (value === undefined) return env.ICLOUD_APP_PASSWORD || undefined;
  if (typeof value !== "string") {
    // On resolution failure the gateway can preserve the unresolved ref. Never
    // bypass its policy by reading process.env or the legacy secrets file here.
    throw new CalDavError(
      "not_configured",
      "appPassword SecretRef was not resolved by the gateway; check `openclaw secrets audit` and reload secrets.",
    );
  }
  // The gateway handles interpolation as a SecretInput too. An unresolved
  // template must not become a literal password or fall back to another key.
  const interpolation = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Z][A-Z0-9_]*))$/.exec(value.trim());
  if (interpolation) {
    if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(interpolation[1] ?? interpolation[2])) {
      throw new CalDavError("not_configured", "appPassword environment reference needs an uppercase env name supported by OpenClaw.");
    }
    throw new CalDavError("not_configured", "appPassword environment reference was not resolved by the gateway; check `openclaw secrets audit` and reload secrets.");
  }
  if (!value.trim()) {
    throw new CalDavError("not_configured", "appPassword is blank; remove the key to use ICLOUD_APP_PASSWORD, or set a SecretRef.");
  }
  return value;
}

export function resolveConfig(raw: RawPluginConfig | undefined, env: NodeJS.ProcessEnv = process.env): ResolvedConfig {
  const appleId = (typeof raw?.appleId === "string" && expandEnv(raw.appleId, env)) || env.ICLOUD_APPLE_ID || "";
  const appPassword = resolvePassword(raw?.appPassword, env) ?? "";
  if (!appleId) throw new CalDavError("not_configured", "appleId is not configured (set plugin config appleId or ICLOUD_APPLE_ID)");
  if (!appPassword) throw new CalDavError("not_configured", "appPassword is not configured (set plugin config appPassword, a SecretRef, or ICLOUD_APP_PASSWORD)");

  let timezone: string;
  if (raw?.timezone?.trim()) {
    timezone = raw.timezone.trim();
    if (!isValidTimeZone(timezone)) throw new CalDavError("not_configured", `timezone "${timezone}" is not a valid IANA time zone`);
  } else {
    timezone = [env.TZ, Intl.DateTimeFormat().resolvedOptions().timeZone, "UTC"].find((t): t is string => !!t && isValidTimeZone(t)) ?? "UTC";
  }

  const serverUrl = raw?.serverUrl?.trim() || DEFAULT_SERVER_URL;
  try {
    new URL(serverUrl);
  } catch {
    throw new CalDavError("not_configured", `serverUrl "${serverUrl}" is not a valid URL`);
  }

  const calendars = Array.isArray(raw?.calendars) ? raw!.calendars.filter((c) => typeof c === "string" && c.trim()).map((c) => c.trim()) : [];
  return { appleId, appPassword, timezone, serverUrl, calendars, readOnly: raw?.readOnly === true };
}
