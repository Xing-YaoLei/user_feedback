"""支持 ``python3 -m mailrelay`` 直接运行内置演示。"""

from .demo import main

if __name__ == "__main__":
    raise SystemExit(main())
