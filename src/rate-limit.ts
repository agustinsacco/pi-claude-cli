/**
 * Account rate-limit state, shaped for the host's status channel.
 *
 * The CLI emits a `rate_limit_event` per turn describing ONE window: the first
 * one whose warning threshold has been crossed, walking
 * `5h -> 7d -> 7d_oi -> overage`. So the reported window is the binding
 * constraint, not an arbitrary pick — and there is no way to see all four at
 * once from this stream. A front-end that wants "which limit will stop me, how
 * close am I, and when does it reset" has everything it needs; one that wants
 * a full dashboard does not, and should not pretend otherwise.
 *
 * Kept pure and separate from `index.ts` so the payload contract is testable
 * without a pi runtime.
 */

/** What the host receives under the `claude-rate-limit` status key. */
export interface RateLimitPayload {
  status: unknown;
  resetsAt: unknown;
  rateLimitType: unknown;
  overageStatus: unknown;
  isUsingOverage: boolean;
  /** Fraction of the window consumed: 1.01 means 101%, i.e. over. */
  utilization: number | null;
  /** Which warning step tripped, when one has. */
  surpassedThreshold: number | null;
  observedAt: number;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function buildRateLimitPayload(
  info: Record<string, unknown>,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): RateLimitPayload {
  return {
    status: info.status,
    resetsAt: info.resetsAt,
    rateLimitType: info.rateLimitType,
    overageStatus: info.overageStatus,
    isUsingOverage: info.isUsingOverage === true,
    // The CLI has always sent these two; dropping them left front-ends able to
    // say WHICH limit was in play and when it resets, but never how close it
    // was — so a user could not watch themselves approach a wall, only hit it.
    utilization: num(info.utilization),
    surpassedThreshold: num(info.surpassedThreshold),
    observedAt: nowSeconds,
  };
}

/**
 * Identity of a payload ignoring `observedAt`, for change detection.
 *
 * The event repeats every turn with a fresh timestamp; pushing that verbatim
 * would rewrite the host's status constantly and make anything rendering it
 * flicker. Comparing everything EXCEPT the timestamp is what makes the push
 * "on change" rather than "on turn".
 */
export function rateLimitIdentity(payload: RateLimitPayload): string {
  const { observedAt: _observedAt, ...rest } = payload;
  return JSON.stringify(rest);
}

/** Short window names for a one-line footer; unknown types pass through. */
function shortWindow(type: unknown): string {
  switch (type) {
    case "five_hour":
      return "5h";
    case "seven_day":
    case "seven_day_overage_included":
      return "7d";
    case "seven_day_oauth_apps":
      return "7d apps";
    case "seven_day_opus":
      return "7d Opus";
    case "seven_day_sonnet":
      return "7d Sonnet";
    // Pay-as-you-go usage credits, not a plan window.
    case "overage":
      return "credits";
    default:
      return typeof type === "string" && type ? type.replace(/_/g, " ") : "";
  }
}

/** "19:20" within a day, "Tue 19:20" further out. */
function resetTime(
  resetsAtSeconds: number,
  nowSeconds: number,
  timeZone?: string,
): string {
  const at = new Date(resetsAtSeconds * 1000);
  const time = at.toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone,
  });
  if (resetsAtSeconds - nowSeconds < 24 * 60 * 60) return time;
  const day = at.toLocaleDateString("en-GB", { weekday: "short", timeZone });
  return `${day} ${time}`;
}

/**
 * The same payload as one readable line, for pi's own terminal footer.
 *
 * Stock pi prints every status value verbatim, so the JSON a front-end parses
 * showed up raw in the TUI footer (#55). Hosts that drive pi over RPC still
 * get the JSON; see `publishRateLimit` in index.ts.
 *
 * e.g. `Claude 5h · 92% · resets 19:20`, `Claude 7d · limit reached · resets Tue 09:00`.
 */
export function formatRateLimitStatus(
  payload: RateLimitPayload,
  timeZone?: string,
): string {
  const window = shortWindow(payload.rateLimitType);
  const parts = [window ? `Claude ${window}` : "Claude"];
  if (payload.utilization !== null) {
    parts.push(`${Math.max(0, Math.round(payload.utilization * 100))}%`);
  }
  if (payload.status === "rejected") parts.push("limit reached");
  else if (payload.isUsingOverage) parts.push("using credits");
  const resetsAt = payload.resetsAt;
  if (
    typeof resetsAt === "number" &&
    Number.isFinite(resetsAt) &&
    resetsAt > payload.observedAt
  ) {
    parts.push(`resets ${resetTime(resetsAt, payload.observedAt, timeZone)}`);
  }
  return parts.join(" · ");
}
