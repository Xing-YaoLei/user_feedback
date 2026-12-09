# Reproducible build/test entry points for CODE-007 (mask revision).
CXX ?= clang++
CXXFLAGS ?= -std=c++17 -O3 -DNDEBUG -Wall -Wextra
PY ?= /opt/homebrew/bin/python3

.PHONY: all test clean demo

all: build/mask7 build/naive_oracle build/native_ref

build:
	mkdir -p build

build/mask7: src/main.cpp src/mask_core.cpp src/mask_core.h | build
	$(CXX) $(CXXFLAGS) src/main.cpp src/mask_core.cpp -o $@

build/naive_oracle: tests/naive_oracle.cpp src/json_min.hpp | build
	$(CXX) $(CXXFLAGS) tests/naive_oracle.cpp -o $@

build/native_ref: sample/native.cpp | build
	$(CXX) $(CXXFLAGS) sample/native.cpp -o $@

# Full local test entry: builds everything (including a PGO release host for
# the 110 ms budget gate), runs golden + exhaustive oracle comparisons and
# prints same-machine resource readings.
test:
	$(PY) run_tests.py

demo: build/mask7
	bash examples/demo.sh

clean:
	rm -rf build work/pgo __pycache__
