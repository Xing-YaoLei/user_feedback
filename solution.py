"""
AI-20261211-P26 两路特征数据流的水位合并兑现。

线路协议（按行传输，以 ``\\n`` 分隔）：
    E <road> <ts> <value>   带事件时刻的特征记录
    W <road> <wm>           该路单调水位，水位以下不会再出现更早数据

兑现规则：
    1. 事件 (ts, road) 在两路水位都 *严格大于* ts 时兑现；
    2. 兑现顺序按 (ts, road) 升序（同时刻按路号）；
    3. 任一水位抵达导致一批事件可兑现时，立即吐出整批，不等待后续数据行；
    4. 每个兑现事件记录为 [已收字节数, ["final", ts, road, value]]，
       字节数取触发兑现的那一行（含换行符）读完之后的流位置，
       因此与外部 feed 的分块方式无关。

仅使用 Python 3.11 标准库。
"""

from heapq import heappop, heappush


class WatermarkStream:
    """增量消费两路特征字节流，按水位兑现事件。"""

    def __init__(self, roads=2):
        self.roads = roads
        self._wm = {}                       # road -> 当前水位（单调不减）
        self._pending = []                  # 堆：(ts, road, value, seq)
        self._seq = 0
        self._buffer = bytearray()          # 尚未凑齐一行的尾部字节
        self.nbytes = 0                     # 累计接收字节数
        self._consumed = 0                  # 已解析完整行的字节数（兑现偏移口径）
        self.events = []                    # 累计兑现：[nbytes, event]

    @property
    def watermarks(self):
        """各路当前水位，尚未出现过水位的路为 None。"""
        return tuple(self._wm.get(r) for r in range(self.roads))

    def feed(self, data):
        """喂入一块字节（bytes/bytearray/str 均可）。

        返回本块处理过程中 *新* 兑现的 ``[字节偏移, 事件]`` 列表，
        同一块覆盖多个完成时点时，全部按兑现顺序在一次返回中可读。
        空输入（空闲）不改变任何状态，返回 ``[]``。
        """
        if data is None:
            return []
        if isinstance(data, str):
            data = data.encode("utf-8")
        if not data:
            return []
        self.nbytes += len(data)
        self._buffer.extend(data)
        emitted = []
        while True:
            nl = self._buffer.find(b"\n")
            if nl < 0:
                break
            line = bytes(self._buffer[:nl])
            del self._buffer[:nl + 1]
            self._consumed += nl + 1
            self._handle_line(line)
            emitted.extend(self._drain(self._consumed))
        return emitted

    def finish(self):
        """可选：流结束时，把没有换行符收尾的最后一行按完整记录处理。"""
        emitted = []
        if self._buffer:
            line = bytes(self._buffer)
            self._consumed += len(line)
            self._buffer.clear()
            self._handle_line(line)
            emitted.extend(self._drain(self._consumed))
        return emitted

    def _handle_line(self, line):
        if line.endswith(b"\r"):
            line = line[:-1]
        parts = line.split()
        if not parts:                              # 空行不产生任何效果
            return
        kind = parts[0]
        if kind == b"E" and len(parts) == 4:
            _, road, ts, value = parts
            road, ts, value = int(road), int(ts), int(value)
            heappush(self._pending, (ts, road, value, self._seq))
            self._seq += 1
        elif kind == b"W" and len(parts) == 3:
            _, road, wm = parts
            road, wm = int(road), int(wm)
            old = self._wm.get(road)
            if old is None or wm > old:            # 水位单调不减
                self._wm[road] = wm
        else:
            raise ValueError(f"malformed record: {line!r}")

    def _drain(self, offset):
        """兑现所有当前已满足双路水位条件的事件。"""
        out = []
        if not all(r in self._wm for r in range(self.roads)):
            return out                             # 任一路水位未到，一律不兑现
        bound = min(self._wm[r] for r in range(self.roads))
        while self._pending and self._pending[0][0] < bound:
            ts, road, value, _ = heappop(self._pending)
            item = [offset, ["final", ts, road, value]]
            self.events.append(item)
            out.append(item)
        return out


def process(data, roads=2):
    """一次性处理完整字节流，返回全部兑现事件（便捷函数）。"""
    stream = WatermarkStream(roads=roads)
    stream.feed(data)
    stream.finish()
    return stream.events


def main():
    """命令行：读取样例生成器的 JSON（含 wire_base64）或原始字节流，输出兑现事件。"""
    import base64
    import json
    import sys

    payload = sys.stdin.buffer.read()
    try:
        obj = json.loads(payload)
        data = base64.b64decode(obj["wire_base64"])
    except (ValueError, KeyError, TypeError):
        data = payload
    print(json.dumps(process(data), ensure_ascii=False))


if __name__ == "__main__":
    main()
