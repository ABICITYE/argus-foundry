import copy
import unittest
from datetime import datetime, timedelta, timezone

from benchmark_adapter.uc_h100 import validate


class BenchmarkTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime.now(timezone.utc)

        self.payload = {
            "stale": False,
            "unit": "USD per GPU-hour",
            "updated_at": self.now.isoformat(),
            "method_version": "1.0",
            "indexes": [{
                "ticker": "UC-H100",
                "gpu_id": "h100-sxm-80gb",
                "value": 3.0,
                "clouds": 5,
                "constituents": [
                    {
                        "provider_id": f"provider-{i}",
                        "price_per_hour": float(i),
                    }
                    for i in range(1, 6)
                ],
            }],
        }

    def test_valid(self):
        result = validate(self.payload, self.now)
        self.assertEqual(result["price_scaled"], 3_000_000)

    def test_stale(self):
        payload = copy.deepcopy(self.payload)
        payload["updated_at"] = (
            self.now - timedelta(hours=2)
        ).isoformat()

        with self.assertRaises(ValueError):
            validate(payload, self.now)

    def test_insufficient_clouds(self):
        payload = copy.deepcopy(self.payload)
        payload["indexes"][0]["clouds"] = 4

        with self.assertRaises(ValueError):
            validate(payload, self.now)

    def test_invalid_price(self):
        payload = copy.deepcopy(self.payload)
        payload["indexes"][0]["value"] = -1

        with self.assertRaises(ValueError):
            validate(payload, self.now)

    def test_wrong_gpu(self):
        payload = copy.deepcopy(self.payload)
        payload["indexes"][0]["gpu_id"] = "a100"

        with self.assertRaises(ValueError):
            validate(payload, self.now)

    def test_median_mismatch(self):
        payload = copy.deepcopy(self.payload)
        payload["indexes"][0]["value"] = 4.0

        with self.assertRaises(ValueError):
            validate(payload, self.now)


if __name__ == "__main__":
    unittest.main()
