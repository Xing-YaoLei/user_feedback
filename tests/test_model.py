"""输入模型与契约校验测试。"""

import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from mailrelay import (  # noqa: E402
    Envelope,
    InvalidEnvelopeError,
    LateReceipt,
    MessageBody,
    Receipt,
    ReceiptOutcome,
)


class TestEnvelope(unittest.TestCase):
    def test_normalizes_addresses_and_deduplicates(self):
        env = Envelope(
            "Sender@Example.COM",
            ["Alice@Example.com", "alice@example.com", " bob@example.com "],
        )
        self.assertEqual(env.sender, "sender@example.com")
        self.assertEqual(env.recipients, ("alice@example.com", "bob@example.com"))
        self.assertEqual(env.domain, "example.com")
        self.assertEqual(env.recipient_set, frozenset({"alice@example.com", "bob@example.com"}))

    def test_empty_recipients_rejected(self):
        with self.assertRaises(InvalidEnvelopeError):
            Envelope("a@example.com", [])

    def test_bad_address_rejected(self):
        for bad in ("not-an-address", "a@", "@example.com", "a@example", "a b@example.com"):
            with self.subTest(bad=bad):
                with self.assertRaises(InvalidEnvelopeError):
                    Envelope("a@example.com", [bad])

    def test_cross_domain_recipients_rejected(self):
        with self.assertRaises(InvalidEnvelopeError):
            Envelope("a@example.com", ["b@example.com", "c@other.org"])

    def test_declared_domain_mismatch_rejected(self):
        with self.assertRaises(InvalidEnvelopeError):
            Envelope("a@example.com", ["b@example.com"], domain="other.org")

    def test_declared_domain_accepted(self):
        env = Envelope("a@example.com", ["b@example.com"], domain="EXAMPLE.COM")
        self.assertEqual(env.domain, "example.com")


class TestMessageBody(unittest.TestCase):
    def test_str_is_utf8_and_bytes_preserved(self):
        text_body = MessageBody("你好，邮件")
        self.assertEqual(text_body.content, "你好，邮件".encode("utf-8"))
        self.assertEqual(text_body.text(), "你好，邮件")
        raw = MessageBody(b"\x00\x01\x02\xff")
        self.assertEqual(raw.content, b"\x00\x01\x02\xff")
        self.assertEqual(len(raw), 4)

    def test_unsupported_type_rejected(self):
        with self.assertRaises(TypeError):
            MessageBody(12345)  # type: ignore[arg-type]


class TestReceipts(unittest.TestCase):
    def test_string_outcome_coercion_and_address_normalization(self):
        receipt = Receipt("Carol@Example.COM", "4xx", code=451, retry_after=10.0)
        self.assertEqual(receipt.address, "carol@example.com")
        self.assertEqual(receipt.outcome, ReceiptOutcome.TEMPORARY_FAILURE)
        self.assertTrue(receipt.outcome.terminal is False)

    def test_terminal_outcomes(self):
        self.assertTrue(ReceiptOutcome.SUCCESS.terminal)
        self.assertTrue(ReceiptOutcome.PERMANENT_FAILURE.terminal)
        self.assertFalse(ReceiptOutcome.TEMPORARY_FAILURE.terminal)

    def test_late_receipt_identity_fields_validated(self):
        with self.assertRaises(InvalidEnvelopeError):
            LateReceipt("", 1, "a@example.com", "success")
        with self.assertRaises(InvalidEnvelopeError):
            LateReceipt("m", 0, "a@example.com", "success")
        late = LateReceipt("m", 2, "A@Example.com", "5xx", code=550)
        self.assertEqual(late.address, "a@example.com")
        self.assertEqual(late.outcome, ReceiptOutcome.PERMANENT_FAILURE)


if __name__ == "__main__":
    unittest.main(verbosity=2)
