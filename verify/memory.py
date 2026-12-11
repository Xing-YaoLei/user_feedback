#!/usr/bin/env python3
"""Peak-memory + timing read-out for the optimized N22 path.

Reports VmHWM (peak resident set) of a child process that runs a 54,000-point
case at the largest window, and the median wall time of the routine itself.
Usage: runtime/bin/python -I verify/memory.py
"""

import os
import statistics
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
CLANG = "/usr/bin/clang++"
CXXFLAGS = ["-std=c++17", "-O2"]

SRC = r'''
#include "n22_fast.hpp"
#include <chrono>
#include <cstdio>
#include <random>
#include <vector>
int main(){
  std::mt19937_64 g(5);
  const int n=54000; std::vector<int> v(n);
  for(int i=0;i<n;++i) v[i]=i%23<8?0:(int)(g()%511);
  using C=std::chrono::steady_clock;
  std::vector<double> s;
  for(int r=0;r<21;++r){
    auto t0=C::now();
    auto o=n22::rising_chain_lengths(v,15500);
    auto t1=C::now();
    s.push_back(std::chrono::duration<double,std::milli>(t1-t0).count());
    if((int)o.size()!=n) return 2;
  }
  std::sort(s.begin(),s.end());
  std::printf("median_ms %.4f\n", s[s.size()/2]);
  return 0;
}
'''


def main():
    tmp = tempfile.mkdtemp(prefix="n22mem_")
    src = os.path.join(tmp, "m.cpp")
    with open(src, "w") as f:
        f.write(SRC)
    exe = os.path.join(tmp, "m")
    subprocess.run([CLANG] + CXXFLAGS + ["-I", ROOT, "-o", exe, src],
                   check=True, cwd=ROOT)
    # /usr/bin/time -l prints peak RSS in bytes on macOS.
    r = subprocess.run(["/usr/bin/time", "-l", exe],
                       capture_output=True, text=True, check=True)
    out = r.stdout.strip()
    peak = None
    for line in r.stderr.splitlines():
        if "maximum resident set size" in line:
            peak = int(line.split()[0])
    print("run:", out)
    print("peak_rss_bytes:", peak)
    if peak is not None:
        print("peak_rss_mib: %.2f" % (peak / (1024 * 1024)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
