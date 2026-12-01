"""Tests for strict shard response / directory parsing."""

import json
import unittest

from service_discovery.directory import parse_directory
from service_discovery.errors import ParseError
from service_discovery.model import ResponseKind
from service_discovery.parsing import parse_instance, parse_response
from service_discovery.ranges import KeyRange


class TestParseResponse(unittest.TestCase):
    def test_full_response_with_instances(self):
        payload = {
            "shard_id": "shard-a",
            "dir_version": 7,
            "status": "ok",
            "instances": [
                {"id": "i-1", "address": "10.0.0.1:8080", "labels": {"zone": "a"}},
                {"id": "i-2", "address": "10.0.0.2:8080"},
            ],
        }
        resp = parse_response(payload)
        self.assertEqual(resp.shard_id, "shard-a")
        self.assertEqual(resp.dir_version, 7)
        self.assertEqual(resp.kind, ResponseKind.INSTANCES)
        self.assertFalse(resp.is_empty)
        self.assertEqual([i.id for i in resp.instances], ["i-1", "i-2"])
        self.assertEqual(resp.instances[0].labels, {"zone": "a"})
        self.assertEqual(resp.instances[1].address, "10.0.0.2:8080")
        self.assertEqual(resp.instances[1].labels, {})

    def test_explicit_empty_marker(self):
        resp = parse_response({"shard_id": "a", "dir_version": 1, "status": "empty"})
        self.assertEqual(resp.kind, ResponseKind.EMPTY)
        self.assertTrue(resp.is_empty)
        self.assertEqual(resp.instances, ())

    def test_ok_with_empty_list_is_explicit_empty(self):
        resp = parse_response(
            json.dumps({"shard_id": "a", "dir_version": 2, "status": "ok", "instances": []})
        )
        self.assertEqual(resp.kind, ResponseKind.EMPTY)
        self.assertTrue(resp.is_empty)

    def test_json_bytes_and_string(self):
        raw = b'{"shard_id": "a", "dir_version": 1, "instances": []}'
        resp = parse_response(raw)
        self.assertTrue(resp.is_empty)
        resp2 = parse_response(raw.decode())
        self.assertEqual(resp2.dir_version, 1)

    def test_default_status_with_instances(self):
        resp = parse_response(
            {"shard_id": "a", "dir_version": 1, "instances": [{"id": "x"}]}
        )
        self.assertEqual(resp.kind, ResponseKind.INSTANCES)
        self.assertEqual(resp.status, None)

    def test_malformed_json_raises_parse_error(self):
        with self.assertRaises(ParseError):
            parse_response("{not json")

    def test_payload_not_object(self):
        with self.assertRaises(ParseError):
            parse_response([1, 2, 3])

    def test_missing_or_blank_shard_id(self):
        with self.assertRaises(ParseError):
            parse_response({"dir_version": 1, "status": "empty"})
        with self.assertRaises(ParseError):
            parse_response({"shard_id": "   ", "dir_version": 1})

    def test_bad_version(self):
        base = {"shard_id": "a", "status": "empty"}
        with self.assertRaises(ParseError):
            parse_response({**base, "dir_version": "1"})
        with self.assertRaises(ParseError):
            parse_response({**base, "dir_version": -1})
        with self.assertRaises(ParseError):
            parse_response({**base, "dir_version": True})

    def test_unsupported_status(self):
        with self.assertRaises(ParseError):
            parse_response({"shard_id": "a", "dir_version": 1, "status": "nope"})

    def test_contradictory_empty_and_instances(self):
        with self.assertRaises(ParseError):
            parse_response(
                {
                    "shard_id": "a",
                    "dir_version": 1,
                    "status": "empty",
                    "instances": [{"id": "x"}],
                }
            )

    def test_bad_instance(self):
        with self.assertRaises(ParseError):
            parse_instance({"address": "h:1"})
        with self.assertRaises(ParseError):
            parse_instance("not-an-object")
        with self.assertRaises(ParseError):
            parse_instance({"id": "x", "labels": {"z": 1}})
        with self.assertRaises(ParseError):
            parse_instance({"id": "x", "labels": ["nope"]})

    def test_instances_must_be_list(self):
        with self.assertRaises(ParseError):
            parse_response({"shard_id": "a", "dir_version": 1, "instances": {"id": 1}})


class TestParseDirectory(unittest.TestCase):
    def test_parse_basic_directory(self):
        directory = parse_directory(
            {
                "version": 2,
                "shards": {
                    "old": [[0, 100]],
                    "new": [[100, 200], [300, 400]],
                },
            }
        )
        self.assertEqual(directory.version, 2)
        self.assertEqual(directory.shard_ids(), ("new", "old"))
        self.assertEqual(
            directory.assignments["new"],
            (KeyRange(100, 200), KeyRange(300, 400)),
        )

    def test_parse_directory_json_and_object_forms(self):
        directory = parse_directory(
            json.dumps({"version": 1, "shards": {"a": [{"start": 0, "end": 10}]}})
        )
        self.assertEqual(directory.assignments["a"], (KeyRange(0, 10),))

        single_pair = parse_directory({"version": 1, "shards": {"a": [0, 10]}})
        self.assertEqual(single_pair.assignments["a"], (KeyRange(0, 10),))

        mapping_form = parse_directory(
            {"version": 1, "shards": {"a": {"ranges": [[0, 10]]}}}
        )
        self.assertEqual(mapping_form.assignments["a"], (KeyRange(0, 10),))

    def test_bad_directory(self):
        with self.assertRaises(ParseError):
            parse_directory({"version": "1", "shards": {"a": [[0, 10]]}})
        with self.assertRaises(ParseError):
            parse_directory({"version": 1, "shards": {}})
        with self.assertRaises(ParseError):
            parse_directory({"version": 1, "shards": {"a": [["x", 10]]}})
        with self.assertRaises(ParseError):
            parse_directory({"version": 1, "shards": {"a": []}})


if __name__ == "__main__":
    unittest.main()
