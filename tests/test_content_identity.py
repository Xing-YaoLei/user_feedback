"""内容身份字典块测试：相同内容（与键顺序无关）得到同一身份。"""

import sys
import unittest
from pathlib import Path

_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE))
sys.path.insert(0, str(_HERE.parent))

from config_pack_loader import (  # noqa: E402
    ConfigVersion,
    DictBlock,
    OpKind,
    UpgradeRequest,
    canonical_bytes,
    content_identity,
    plan_upgrade,
)


class ContentIdentityTests(unittest.TestCase):
    def test_same_content_different_key_order_has_same_identity(self):
        payload_a = {"b": 2, "a": 1, "nested": {"y": 1, "x": 2}}
        payload_b = {"a": 1, "nested": {"x": 2, "y": 1}, "b": 2}
        block_a = DictBlock.from_content(payload_a, prefix="dict")
        block_b = DictBlock.from_content(payload_b, prefix="dict")
        self.assertEqual(block_a.block_id, block_b.block_id)
        self.assertEqual(block_a.content_hash, block_b.content_hash)
        self.assertTrue(block_a.block_id.startswith("dict:"))

    def test_different_content_has_different_identity(self):
        self.assertNotEqual(
            content_identity({"a": 1}), content_identity({"a": 2})
        )
        self.assertNotEqual(
            content_identity({"a": 1}), content_identity({"b": 1})
        )
        # 内容哈希是完整 sha256，身份 id 是其稳定前缀。
        block = DictBlock.from_content({"a": 1})
        self.assertEqual(block.content_hash, __import__("hashlib").sha256(
            canonical_bytes({"a": 1})
        ).hexdigest())

    def test_default_size_is_canonical_utf8_byte_length(self):
        payload = {"名称": "配置块"}  # ensure_ascii=False，中文按 UTF-8 计长
        block = DictBlock.from_content(payload)
        self.assertEqual(block.size, len(canonical_bytes(payload)))
        # 中文按 UTF-8 多字节编码，字节数大于字符数。
        self.assertGreater(block.size, len('{"名称":"配置块"}'))
        # 键顺序不改变规范字节长度
        self.assertEqual(
            DictBlock.from_content({"a": 1, "b": 2}).size,
            DictBlock.from_content({"b": 2, "a": 1}).size,
        )

    def test_explicit_identity_and_size_are_honored(self):
        block = DictBlock.from_content(
            {"x": 1}, block_id="server-issued-id", size=999
        )
        self.assertEqual(block.block_id, "server-issued-id")
        self.assertEqual(block.size, 999)
        self.assertIsNotNone(block.content_hash)
        self.assertEqual(block.payload, {"x": 1})

    def test_invalid_block_arguments_rejected(self):
        with self.assertRaises(ValueError):
            DictBlock(block_id="", size=1)
        with self.assertRaises(ValueError):
            DictBlock(block_id="b", size=-3)
        with self.assertRaises(TypeError):
            DictBlock(block_id="b", size=1.5)  # type: ignore[arg-type]
        with self.assertRaises(TypeError):
            DictBlock(block_id="b", size=True)  # bool 不算整数大小

    def test_shared_content_block_counted_once_in_plan(self):
        """两个版本引用同一块（这里是同一 id；内容身份保证同内容即同 id）。"""
        shared = DictBlock(block_id="shared", size=100, payload={"core": True})
        new_block = DictBlock(block_id="new", size=40, payload={"extra": True})
        blocks = {"shared": shared, "new": new_block}
        versions = {
            "v1": ConfigVersion("v1", ("shared",)),
            "v2": ConfigVersion("v2", ("shared", "new")),
        }
        request = UpgradeRequest(
            blocks=blocks,
            versions=versions,
            active_version="v1",
            target_version="v2",
            loaded_blocks=("shared",),
            capacity=140,  # 恰好 shared(100) + new(40)
        )
        plan = plan_upgrade(request)
        self.assertTrue(plan.ok)
        self.assertEqual(plan.shared_block_ids, ("shared",))
        self.assertEqual(plan.shared_size, 100)
        self.assertEqual(plan.target_required_size, 140)  # 共享块只计一次
        self.assertEqual(plan.load_block_ids, ("new",))
        self.assertEqual(plan.evict_block_ids, ())
        self.assertEqual(plan.peak_usage, 140)
        self.assertEqual(
            [op.kind for op in plan.operations],
            [OpKind.LOAD, OpKind.SWITCH],
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
