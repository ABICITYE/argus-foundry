"""United Compute H100 benchmark adapter.

Offchain validation only. Does not submit oracle transactions.
"""

import json
import math
from datetime import datetime, timezone
from urllib.request import urlopen

API_URL = (
    "https://unitedcompute.ai/api/v1/index?index=h100"
)

MAX_AGE_SECONDS = 30 * 60
MIN_CLOUDS = 5
PRICE_SCALE = 1_000_000


def parse_timestamp(value):
    if not isinstance(value, str):
        raise ValueError("Invalid timestamp")

    timestamp = datetime.fromisoformat(
        value.replace("Z", "+00:00")
    )

    if timestamp.tzinfo is None:
        raise ValueError("Timestamp must include timezone")

    return timestamp


def validate(payload, now=None):
    now = now or datetime.now(timezone.utc)

    if payload.get("stale") is not False:
        raise ValueError("Source reports stale data")

    if payload.get("unit") != "USD per GPU-hour":
        raise ValueError("Unexpected price unit")

    indexes = payload.get("indexes")
    if not isinstance(indexes, list):
        raise ValueError("Missing indexes")

    matches = [
        item for item in indexes
        if item.get("ticker") == "UC-H100"
        and item.get("gpu_id") == "h100-sxm-80gb"
    ]

    if len(matches) != 1:
        raise ValueError("Expected one H100 SXM index")

    index = matches[0]
    price = index.get("value")
    clouds = index.get("clouds")

    if (
        isinstance(price, bool)
        or not isinstance(price, (int, float))
        or not math.isfinite(price)
        or price <= 0
    ):
        raise ValueError("Invalid index price")

    if (
        isinstance(clouds, bool)
        or not isinstance(clouds, int)
        or clouds < MIN_CLOUDS
    ):
        raise ValueError("Insufficient contributors")

    updated = parse_timestamp(payload.get("updated_at"))
    age = (now - updated).total_seconds()

    if age < -60 or age > MAX_AGE_SECONDS:
        raise ValueError("Timestamp outside freshness window")

    constituents = index.get("constituents")

    if not isinstance(constituents, list):
        raise ValueError("Missing constituents")

    if len(constituents) != clouds:
        raise ValueError("Constituent count mismatch")

    provider_ids = set()
    prices = []

    for item in constituents:
        provider_id = item.get("provider_id")
        provider_price = item.get("price_per_hour")

        if not isinstance(provider_id, str) or not provider_id:
            raise ValueError("Invalid provider ID")

        if provider_id in provider_ids:
            raise ValueError("Duplicate provider")

        provider_ids.add(provider_id)

        if (
            isinstance(provider_price, bool)
            or not isinstance(provider_price, (int, float))
            or not math.isfinite(provider_price)
            or provider_price <= 0
        ):
            raise ValueError("Invalid constituent price")

        prices.append(provider_price)

    prices.sort()
    spread_scaled = round(
        (prices[-1] - prices[0]) * PRICE_SCALE
    )
    midpoint = len(prices) // 2

    median = (
        prices[midpoint]
        if len(prices) % 2
        else (prices[midpoint - 1] + prices[midpoint]) / 2
    )

    if abs(median - price) > 0.0001:
        raise ValueError("Index disagrees with constituent median")

    return {
        "ticker": "UC-H100",
        "gpu_id": "h100-sxm-80gb",
        "price_usd": price,
        "price_scaled": round(price * PRICE_SCALE),
        "spread_scaled": spread_scaled,
        "scale": PRICE_SCALE,
        "clouds": clouds,
        "source_updated_at": updated.isoformat(),
        "source": "United Compute",
        "source_url": "https://unitedcompute.ai/gpu-price-index/h100",
        "method_version": payload.get("method_version"),
    }


def fetch():
    with urlopen(API_URL, timeout=20) as response:
        payload = json.load(response)

    return validate(payload)


if __name__ == "__main__":
    print(json.dumps(fetch(), indent=2))
