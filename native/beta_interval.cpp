// Stable batch evaluator for the near-1 Beta interval probability.
//
//   p = P(lo < X < hi),  X ~ Beta(a,b),  a,b positive integers,
//   0 < lo < hi < 1, with both endpoints close to 1.
//
// Direct evaluation of I_hi(a,b) - I_lo(a,b) cancels (both CDFs are ~1).
// Substitute x = 1 - t, then set r = 1 - lo and q = (1-hi)/(1-lo):
//
//   p = r^b / B(a,b) * integral_q^1 y^(b-1) (1 - r y)^(a-1) dy
//     = r^b * (a+b-1)! / ((a-1)!(b-1)!)
//       * sum_{k=0}^{a-1} (-1)^k C(a-1,k) r^k (1 - q^(b+k)) / (b+k).
//
// All quantities in the sum are O(1)-scaled and, for the fixture regime
// r <= 3e-4, the alternating terms decrease by orders of magnitude, so
// double precision leaves a relative error around 1e-14.
//
// The routine is single-threaded, allocation-free per case and uses only
// libm; it is called in-process via ctypes from solution.py.

#include <cmath>

extern "C" int beta_interval_batch(const int* a,
                                   const int* b,
                                   const double* lo,
                                   const double* hi,
                                   int n,
                                   double* out) {
    for (int i = 0; i < n; ++i) {
        const int ai = a[i];
        const int bi = b[i];
        const double r = 1.0 - lo[i];
        const double q = (1.0 - hi[i]) / r;

        // r^b / B(a,b), evaluated in log space to stay safe across scales.
        const double log_pref =
            static_cast<double>(bi) * std::log(r) +
            std::lgamma(static_cast<double>(ai + bi)) -
            std::lgamma(static_cast<double>(ai)) -
            std::lgamma(static_cast<double>(bi));
        const double pref = std::exp(log_pref);

        const int ndeg = ai - 1;  // degree of (1 - r y)^(a-1)
        double sum = 0.0;
        double comb = 1.0;  // C(ndeg, k)
        double rpow = 1.0;  // r^k
        for (int k = 0; k <= ndeg; ++k) {
            if (k > 0) {
                comb = comb * static_cast<double>(ndeg - k + 1) /
                       static_cast<double>(k);
                rpow *= r;
            }
            const double qpow = std::pow(q, static_cast<double>(bi + k));
            const double integ = (1.0 - qpow) /
                                 static_cast<double>(bi + k);
            const double term = comb * rpow * integ;
            if (k & 1) {
                sum -= term;
            } else {
                sum += term;
            }
        }
        out[i] = pref * sum;
    }
    return 0;
}
