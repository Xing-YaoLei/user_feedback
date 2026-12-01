"""允许 ``python3 -m config_pack_loader`` 直接运行演示。"""

from .demo import main

if __name__ == "__main__":
    raise SystemExit(main())
