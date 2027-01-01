#!/usr/bin/env python3
"""
Fetches next tram predictions from TramTracker and pushes them to a TRMNL custom plugin webhook.
"""

import re
import os
import json
import requests
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
from urllib.parse import urlsplit

MELBOURNE_TZ = ZoneInfo("Australia/Melbourne")

# --- Configuration ---
TRAMTRACKER_URL = (
    "https://tramtracker.com.au/Controllers/GetNextPredictionsForStop.ashx"
)

STOPS = [
    {
        "stop_id": 1724,
        "stop_name": "Victoria Gardens",
        "webhook_env": "TRMNL_VICTORIA_GARDENS_WEBHOOK_URL",
    },
    {
        "stop_id": 2922,
        "stop_name": "Yarra Blvd & Bridge Rd",
        "webhook_env": "TRMNL_YARRA_BRIDGE_WEBHOOK_URL",
    },
]




# --- Helpers ---

def parse_dotnet_date(date_str: str) -> datetime | None:
    """Parse Microsoft's /Date(milliseconds+offset)/ format into a UTC datetime."""
    match = re.search(r"/Date\((\d+)", date_str)
    if match:
        ms = int(match.group(1))
        return datetime.fromtimestamp(ms / 1000, tz=timezone.utc)
    return None


def minutes_until(arrival: datetime) -> int:
    diff = (arrival - datetime.now(timezone.utc)).total_seconds()
    return int(diff / 60)


# Melbourne tram route numbers range from 1 to 112
_ROUTE_MIN = 1
_ROUTE_MAX = 112

def route_colors(route_str: str) -> tuple[str, str]:
    """Return (bg_hex, text_colour) scaled by numeric route number.

    Strips any trailing/leading letters (e.g. '12a' → 12, '109d' → 109)
    before comparing so alphabetic suffixes don't affect the shade.
    """
    digits = re.sub(r"[^0-9]", "", route_str)
    num = int(digits) if digits else 0
    t = max(0.0, min(1.0, (num - _ROUTE_MIN) / (_ROUTE_MAX - _ROUTE_MIN)))
    # Light grey (224) at low route numbers → black (0) at high route numbers
    grey = int(224 * (1.0 - t))
    bg = f"#{grey:02x}{grey:02x}{grey:02x}"
    text = "white" if grey < 128 else "black"
    return bg, text


# --- Main ---

def fetch_and_push(stop_id: int, stop_name: str, webhook_url: str) -> None:
    # 1. Fetch predictions from TramTracker
    print(f"Fetching TramTracker predictions for stop {stop_id} ({stop_name})…")
    tt_resp = requests.get(
        TRAMTRACKER_URL,
        params={"stopNo": stop_id, "routeNo": 0, "isLowFloor": "false"},
        headers={"Referer": "https://tramtracker.com.au/"},
        timeout=15,
    )
    tt_resp.raise_for_status()
    data = tt_resp.json()

    if data.get("hasError") or not data.get("hasResponse"):
        raise RuntimeError(f"TramTracker error: {data.get('errorMessage')}")

    predictions = data.get("responseObject", [])

    # 2. Parse + sort by arrival time, drop already-departed trams
    departures = []
    service_alert = None

    for p in predictions:
        arrival = parse_dotnet_date(p.get("PredictedArrivalDateTime", ""))
        if arrival is None:
            continue

        mins = minutes_until(arrival)
        if mins < 0:
            continue   # already departed

        bg_color, text_color = route_colors(p["RouteNo"])

        departures.append({
            "route": p["HeadBoardRouteNo"],
            "destination": p["Destination"],
            "minutes": mins,
            "arrival": arrival,
            "bg_color": bg_color,
            "text_color": text_color,
            # Keep disruption info for alert extraction
            "_has_disruption": p.get("HasDisruption", False),
            "_disruption_msgs": (
                p.get("DisruptionMessage", {}).get("Messages", []) or []
            ),
        })

        # Capture the first disruption message as the service alert
        if service_alert is None and p.get("HasDisruption"):
            msgs = p.get("DisruptionMessage", {}).get("Messages", []) or []
            if msgs:
                service_alert = msgs[0].get("Message") or None

    departures.sort(key=lambda x: (int(re.sub(r"[^0-9]", "", x["route"]) or 0), x["minutes"]))

    # 3. Build the payload expected by the Liquid template
    merge_variables = {
        "stop_name": stop_name,
        "stop_id": stop_id,
        "service_alert": service_alert,
        "last_sync": datetime.now(MELBOURNE_TZ).strftime("%d %b %Y %H:%M"),
        "departures": [
            {
                "route": d["route"],
                "destination": d["destination"],
                "bg_color": d["bg_color"],
                "text_color": d["text_color"],
                # ≤ 90 min → show countdown; > 90 min → show clock time
                "minutes": d["minutes"] if 0 < d["minutes"] <= 90 else None,
                "time": (
                    d["arrival"].astimezone(MELBOURNE_TZ).strftime("%H:%M")
                    if d["minutes"] > 90
                    else None
                ),
            }
            for d in departures
        ],
    }

    print("Payload:")
    print(json.dumps(merge_variables, indent=2))

    # 4. POST to TRMNL webhook
    print(f"\nPushing to TRMNL ({stop_name})…")
    try:
        trmnl_resp = requests.post(
            webhook_url,
            json={"merge_variables": merge_variables},
            headers={"Content-Type": "application/json"},
            timeout=15,
            allow_redirects=False,
        )
    except requests.RequestException:
        raise RuntimeError("TRMNL webhook request failed") from None
    if not 200 <= trmnl_resp.status_code < 300:
        raise RuntimeError(f"TRMNL webhook HTTP {trmnl_resp.status_code}")
    print(f"Done — HTTP {trmnl_resp.status_code}")


def webhook_for(env_name: str) -> tuple[str, str]:
    url = os.environ.get(env_name, "").strip()
    if not url:
        raise RuntimeError(f"Missing secret: {env_name}")
    try:
        parsed = urlsplit(url)
        match = re.fullmatch(r"/api/custom_plugins/([0-9a-fA-F-]{36})/?", parsed.path)
        valid = (
            parsed.scheme == "https"
            and parsed.hostname in ("trmnl.com", "usetrmnl.com")
            and not parsed.username and not parsed.password
            and not parsed.port and not parsed.query and not parsed.fragment
            and match is not None
        )
    except ValueError:
        valid = False
    if not valid:
        raise RuntimeError(f"Invalid TRMNL webhook URL in {env_name}")
    return url, match.group(1).lower()


def main() -> None:
    configs = [(stop, *webhook_for(stop["webhook_env"])) for stop in STOPS]
    if len({dest_id for _, _, dest_id in configs}) != len(configs):
        raise RuntimeError("Duplicate TRMNL webhook destination; no data was pushed.")
    failed = False
    for stop, url, _ in configs:
        try:
            fetch_and_push(stop_id=stop["stop_id"], stop_name=stop["stop_name"], webhook_url=url)
        except Exception as exc:
            failed = True
            print(f"{stop['stop_name']}: {exc}")
    if failed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
