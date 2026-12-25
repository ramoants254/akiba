import unittest
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import main


class RulesScoringTests(unittest.TestCase):
    def setUp(self):
        self.original_model = main.model_bundle
        main.model_bundle = None

    def tearDown(self):
        main.model_bundle = self.original_model

    def test_regular_new_recipient_uses_rules_without_a_model(self):
        result = main.score(main.Transfer(amount=10_000, account_age_days=30, transfers_last_hour=0, new_recipient=True))
        self.assertEqual(result["model_version"], "rules-v1")
        self.assertEqual(result["risk"], "low")
        self.assertIn("transfer from this account", result["reasons"][0])

    def test_large_new_account_and_velocity_are_held_high(self):
        result = main.score(main.Transfer(amount=5_000_000, account_age_days=0, transfers_last_hour=8, new_recipient=True))
        self.assertEqual(result["risk"], "high")
        self.assertGreaterEqual(result["score"], 0.7)


if __name__ == "__main__":
    unittest.main()
