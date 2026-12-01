"""Public surface: module entry point, payloads, and wholesale clearing."""

from __future__ import annotations

import json
import os
import tempfile
import unittest

from service_directory import AliasRef, Instance, ServiceDirectory
from service_directory.__main__ import main

from helpers import Recorder, i


class ModuleEntryPointTests(unittest.TestCase):
    def test_cli_prints_resolved_members(self):
        config = {
            "orders": [{"alias": "payments"}, {"instance": "orders-api-1"}],
            "payments": [{"instance": "payments-api-1"}],
        }
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "config.json")
            with open(path, "w", encoding="utf-8") as handle:
                json.dump(config, handle)
            self.assertEqual(main([path]), 0)

    def test_cli_rejects_missing_argument(self):
        self.assertEqual(main([]), 2)


class PayloadTests(unittest.TestCase):
    def test_payload_accepts_mapping_or_keywords(self):
        self.assertEqual(Instance("a", {"region": "eu"}).payload["region"], "eu")
        self.assertEqual(Instance("a", region="eu").payload["region"], "eu")

    def test_payload_is_read_only(self):
        instance = Instance("a", region="eu")
        with self.assertRaises(TypeError):
            instance.payload["region"] = "us"

    def test_identical_identities_compare_equal_and_hash_equal(self):
        self.assertEqual(Instance("a", region="eu"), Instance("a", region="us"))
        self.assertEqual(hash(Instance("a")), hash(Instance("a")))


class ClearingTests(unittest.TestCase):
    def test_empty_update_removes_every_alias_and_notifies_once(self):
        directory = ServiceDirectory(
            {"leaf": [i("leaf-1")], "top": [AliasRef("leaf")]}
        )
        events = []
        directory.watch("top", events.append)
        result = directory.set_aliases({})
        self.assertEqual(directory.alias_names, ())
        self.assertEqual(list(result["top"].removed.identities), ["leaf-1"])
        self.assertEqual(len(events), 1)

    def test_empty_alias_resolves_to_the_shared_empty_list(self):
        directory = ServiceDirectory({"empty": []})
        first = directory.resolve("empty")
        self.assertEqual(first, ())
        directory.set_references("empty", [])
        self.assertIs(directory.resolve("empty"), first)


if __name__ == "__main__":
    unittest.main()
