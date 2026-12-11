"""Cross-check solution output against question.json preview and baseline CLI."""
import json
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from isotonic import isotonic_calibration  # noqa: E402

WORKSPACE = HERE.parent
spec_path = WORKSPACE / "question.json"
question = json.loads(spec_path.read_text(encoding="utf-8"))
preview = question["随题样例"]["结果预览"]
n_items = question["随题样例"]["结果项数"]

# Replay tier-0 seed-17 fixture (the small sample shown in question.json).
sys.path.insert(0, str(WORKSPACE))
import importlib.util

spec = importlib.util.spec_from_file_location("s20_baseline", WORKSPACE / "S20.py")
s20 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(s20)

data, reference = s20.fixture(np.random.default_rng(17), 0)
got = isotonic_calibration(data["t"], data["y"], data["w"])

print("result item count:", got.shape[0], "expected:", n_items,
      "->", "OK" if got.shape[0] == n_items else "MISMATCH")
print("first 12 values:", got[:12].tolist())
print("question preview:", preview)
print("preview match:", got[:12].tolist() == preview)
print("full output equal reference:", np.array_equal(got, np.asarray(reference())))
