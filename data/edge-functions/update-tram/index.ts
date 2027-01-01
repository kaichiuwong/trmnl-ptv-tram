/**
 * Supabase Edge Function — update-tram
 *
 * Fetches next tram predictions from TramTracker and pushes them to TRMNL
 * custom-plugin webhooks. Intended to be invoked on a cron schedule every 5 min.
 */

const TRAMTRACKER_URL =
  "https://tramtracker.com.au/Controllers/GetNextPredictionsForStop.ashx";

const STOPS = [
  {
    stop_id: 1724,
    stop_name: "Victoria Gardens",
    webhook_env: "TRMNL_VICTORIA_GARDENS_WEBHOOK_URL",
  },
  {
    stop_id: 2922,
    stop_name: "Yarra Blvd & Bridge Rd",
    webhook_env: "TRMNL_YARRA_BRIDGE_WEBHOOK_URL",
  },
];

// Melbourne tram route numbers range from 1 to 112
const ROUTE_MIN = 1;
const ROUTE_MAX = 112;

// --- Helpers ---

function parseDotNetDate(dateStr: string): Date | null {
  const match = dateStr.match(/\/Date\((\d+)/);
  if (match) {
    return new Date(parseInt(match[1], 10));
  }
  return null;
}

function minutesUntil(arrival: Date): number {
  return Math.floor((arrival.getTime() - Date.now()) / 60_000);
}

function routeColors(routeStr: string): { bg: string; text: string } {
  const digits = routeStr.replace(/[^0-9]/g, "");
  const num = digits ? parseInt(digits, 10) : 0;
  const t = Math.max(0, Math.min(1, (num - ROUTE_MIN) / (ROUTE_MAX - ROUTE_MIN)));
  const grey = Math.floor(224 * (1 - t));
  const hex = grey.toString(16).padStart(2, "0");
  return {
    bg: `#${hex}${hex}${hex}`,
    text: grey < 128 ? "white" : "black",
  };
}

// --- Core logic ---

function webhookFor(envName: string): { url: string; destinationId: string } {
  const raw = Deno.env.get(envName)?.trim();
  if (!raw) throw new Error(`Missing secret: ${envName}`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid webhook URL in ${envName}`);
  }
  const match = url.pathname.match(/^\/api\/custom_plugins\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i);
  if (url.protocol !== "https:" || !["trmnl.com", "usetrmnl.com"].includes(url.hostname) ||
      url.username || url.password || url.port || url.search || url.hash || !match) {
    throw new Error(`Invalid TRMNL webhook URL in ${envName}`);
  }
  return { url: url.toString(), destinationId: match[1].toLowerCase() };
}

interface Departure {
  route: string;
  destination: string;
  minutes: number;
  arrival: Date;
  bg_color: string;
  text_color: string;
}

async function fetchAndPush(
  stopId: number,
  stopName: string,
  webhookUrl: string,
): Promise<void> {
  console.log(`Fetching predictions for stop ${stopId} (${stopName})…`);

  const url = new URL(TRAMTRACKER_URL);
  url.searchParams.set("stopNo", String(stopId));
  url.searchParams.set("routeNo", "0");
  url.searchParams.set("isLowFloor", "false");

  const ttResp = await fetch(url.toString(), {
    headers: { Referer: "https://tramtracker.com.au/" },
  });

  if (!ttResp.ok) {
    throw new Error(`TramTracker HTTP ${ttResp.status}`);
  }

  const data = await ttResp.json();

  if (data.hasError || !data.hasResponse) {
    throw new Error(`TramTracker error: ${data.errorMessage}`);
  }

  const predictions: Record<string, unknown>[] = data.responseObject ?? [];
  const departures: Departure[] = [];
  let serviceAlert: string | null = null;

  for (const p of predictions) {
    const arrival = parseDotNetDate((p.PredictedArrivalDateTime as string) ?? "");
    if (!arrival) continue;

    const mins = minutesUntil(arrival);
    if (mins < 0) continue; // already departed

    const { bg, text } = routeColors(p.RouteNo as string);

    departures.push({
      route: p.HeadBoardRouteNo as string,
      destination: p.Destination as string,
      minutes: mins,
      arrival,
      bg_color: bg,
      text_color: text,
    });

    // Capture the first disruption message as the service alert
    if (serviceAlert === null && p.HasDisruption) {
      const msgs =
        ((p.DisruptionMessage as Record<string, unknown>)
          ?.Messages as Record<string, unknown>[]) ?? [];
      if (msgs.length > 0) {
        serviceAlert = (msgs[0].Message as string) ?? null;
      }
    }
  }

  // Sort by route number, then by arrival time
  departures.sort((a, b) => {
    const aNum = parseInt(a.route.replace(/[^0-9]/g, "") || "0", 10);
    const bNum = parseInt(b.route.replace(/[^0-9]/g, "") || "0", 10);
    return aNum !== bNum ? aNum - bNum : a.minutes - b.minutes;
  });

  // Format last_sync timestamp in Melbourne local time
  const lastSync = new Date().toLocaleString("en-AU", {
    timeZone: "Australia/Melbourne",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  const mergeVariables = {
    stop_name: stopName,
    stop_id: stopId,
    service_alert: serviceAlert,
    last_sync: lastSync,
    departures: departures.map((d) => ({
      route: d.route,
      destination: d.destination,
      bg_color: d.bg_color,
      text_color: d.text_color,
      // ≤ 90 min → show countdown; > 90 min → show clock time
      minutes: d.minutes > 0 && d.minutes <= 90 ? d.minutes : null,
      time:
        d.minutes > 90
          ? d.arrival.toLocaleTimeString("en-AU", {
              timeZone: "Australia/Melbourne",
              hour: "2-digit",
              minute: "2-digit",
              hour12: false,
            })
          : null,
    })),
  };

  console.log("Payload:", JSON.stringify(mergeVariables, null, 2));

  // POST to TRMNL webhook
  let trmnlResp: Response;
  try {
    trmnlResp = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ merge_variables: mergeVariables }),
      redirect: "error",
    });
  } catch {
    throw new Error("TRMNL webhook request failed");
  }

  if (!trmnlResp.ok) {
    throw new Error(`TRMNL webhook HTTP ${trmnlResp.status}`);
  }

  console.log(`Done ${stopName} — HTTP ${trmnlResp.status}`);
}

// --- Entry point ---

Deno.serve(async (_req: Request) => {
  const configs: Array<{ stop: typeof STOPS[number]; url: string; destinationId: string }> = [];
  const results: Array<{ stop_id: number; stop_name: string; ok: boolean; error?: string }> = [];

  for (const stop of STOPS) {
    try {
      configs.push({ stop, ...webhookFor(stop.webhook_env) });
    } catch (err) {
      const reason = err instanceof Error ? err.message : "Invalid webhook configuration";
      console.error(`${stop.stop_name}: ${reason}`);
      results.push({ stop_id: stop.stop_id, stop_name: stop.stop_name, ok: false, error: reason });
    }
  }

  if (new Set(configs.map((config) => config.destinationId)).size !== configs.length) {
    console.error("Duplicate TRMNL webhook destination; no data was pushed.");
    return new Response(JSON.stringify({ ok: false, error: "Duplicate TRMNL webhook destination" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }

  for (const { stop, url } of configs) {
    try {
      await fetchAndPush(stop.stop_id, stop.stop_name, url);
      results.push({ stop_id: stop.stop_id, stop_name: stop.stop_name, ok: true });
    } catch (err) {
      const reason = err instanceof Error ? err.message : "Update failed";
      console.error(`${stop.stop_name}: ${reason}`);
      results.push({ stop_id: stop.stop_id, stop_name: stop.stop_name, ok: false, error: reason });
    }
  }

  const ok = results.length === STOPS.length && results.every((result) => result.ok);
  return new Response(JSON.stringify({ ok, results }), {
    status: ok ? 200 : 500,
    headers: { "Content-Type": "application/json" },
  });
});
