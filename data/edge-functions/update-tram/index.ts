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
    webhook_url:
      "https://trmnl.com/api/custom_plugins/09639751-0c9a-4850-bd40-44bc5ba60471",
  },
  {
    stop_id: 2922,
    stop_name: "Yarra Blvd & Bridge Rd",
    webhook_url:
      "https://trmnl.com/api/custom_plugins/09639751-0c9a-4850-bd40-44bc5ba60471",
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
  const trmnlResp = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ merge_variables: mergeVariables }),
  });

  if (!trmnlResp.ok) {
    throw new Error(`TRMNL webhook HTTP ${trmnlResp.status}`);
  }

  console.log(`Done — HTTP ${trmnlResp.status}`);
}

// --- Entry point ---

Deno.serve(async (_req: Request) => {
  try {
    for (const stop of STOPS) {
      await fetchAndPush(stop.stop_id, stop.stop_name, stop.webhook_url);
    }

    return new Response(JSON.stringify({ ok: true }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    console.error(err);
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
