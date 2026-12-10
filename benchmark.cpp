#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <deque>
#include <iostream>
#include <limits>
#include <map>
#include <numeric>
#include <random>
#include <set>
#include <string>
#include <unordered_map>
#include <vector>
using namespace std;
using V = vector<int64_t>;
struct Input {
  V x, y, q;
  int n;
};
Input make_input(bool a, bool b, unsigned seed) {
  mt19937 g(seed);
  Input d;
  int n = a ? 2039 + int(seed % 31) : 83, m = b ? 503 + seed % 17 : 7;
  d.n = n;
  for (int i = 0; i < n; i++) {
    d.x.push_back(int(g() % 251) - 125);
    d.y.push_back(int(g() % 23) - 11);
  }
  for (int j = 0; j < m; j++) {
    d.q.push_back(g() % n);
    d.q.push_back(g() % n);
  }
  return d;
}
int lo(const Input &d, int j) { return min(d.q[j], d.q[j + 1]); }
int hi(const Input &d, int j) { return max(d.q[j], d.q[j + 1]) + 1; }
int refl(int p, int n) {
  int span = 2 * n - 2;
  p = (p % span + span) % span;
  return p < n ? p : span - p;
}
uint64_t digest(const V &out) {
  uint64_t h = 1469598103934665603ULL;
  for (auto v : out) {
    h ^= uint64_t(v);
    h *= 1099511628211ULL;
  }
  return h;
}

// 40
V reference(const Input &d) {
  V o;
  for (size_t j = 0; j < d.q.size(); j += 2) {
    int a = d.x[d.q[j]] % 13, b = d.x[d.q[j + 1]] % 13, z = 0;
    set<int> p, q;
    for (int i = 0; i < d.n; i++) {
      if (d.x[i] % 13 == a)
        p.insert(d.y[i] + 11);
      if (d.x[i] % 13 == b)
        q.insert(d.y[i] + 11);
    }
    for (int v : p)
      z += q.count(v);
    o.push_back(z);
  }
  return o;
}

int main(int argc, char **argv) {
  bool a = argc > 1 ? atoi(argv[1]) : 0, b = argc > 2 ? atoi(argv[2]) : 0;
  unsigned seed = argc > 3 ? strtoul(argv[3], nullptr, 10) : 13;
  bool mixed = argc > 4 && atoi(argv[4]);
  auto d = make_input(a, b, seed);
  auto run = [&]() { return reference(d); };
  auto out = run();
  volatile int64_t guard = 0;
  vector<double> times;
  for (int trial = 0; trial < 5; trial++) {
    int calls = 0;
    double dt;
    auto start = chrono::steady_clock::now();
    do {
      auto result = run();
      guard ^= result[(calls * 17) % result.size()];
      calls++;
      dt = chrono::duration<double, nano>(chrono::steady_clock::now() - start).count();
    } while (dt < 1300000);
    times.push_back(dt / calls);
  }
  sort(times.begin(), times.end());
  cout << "items " << out.size() << " checksum " << digest(out) << " median_ns " << times[2]
       << " first";
  for (size_t i = 0; i < min<size_t>(out.size(), 6); i++)
    cout << " " << out[i];
  cout << "\n";
}
