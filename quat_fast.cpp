// Fast quaternion trajectory processing, bit-compatible with the B10.py
// scalar PyTorch reference:
//   - non-zero frames are L2-normalized (sum of squares then sqrt, sequential)
//   - each normalized frame keeps a non-negative dot product against the
//     previous valid frame; the first valid frame keeps its original sign
//   - all-zero frames output zero and do not reset the previous orientation
//   - outputs past each row's length are zero
//
// The dot product uses cblas_ddot from Apple Accelerate, which is exactly
// what torch.dot dispatches to on this build (BLAS_INFO=accelerate).

#include <cstddef>
#include <cstdint>
#include <cstring>
#include <cmath>

// Pulled in outside any extern "C" block: the umbrella header includes C++
// standard headers (e.g. <complex>) and must keep C++ language linkage.
#include <Accelerate/Accelerate.h>

extern "C" void normalize_quat_batches(
    const double* __restrict__ q,   // [n][w][4], row-major
    const int64_t* __restrict__ lengths,
    double* __restrict__ out,       // [n][w][4], fully zeroed inside
    int64_t n,
    int64_t w) {

  const std::size_t total = static_cast<std::size_t>(n) *
                            static_cast<std::size_t>(w) * 4;
  std::memset(out, 0, total * sizeof(double));

  for (int64_t i = 0; i < n; ++i) {
    const double* row = q + i * w * 4;
    double* orow = out + i * w * 4;
    int64_t len = lengths[i];
    if (len > w) len = w;

    const double* prev = nullptr;  // points into orow

    for (int64_t j = 0; j < len; ++j) {
      const double* v = row + j * 4;
      double* o = orow + j * 4;

      // torch.linalg.vector_norm on a length-4 double vector reduces as
      // sqrt(v0*v0 + v1*v1 + v2*v2 + v3*v3) with plain sequential adds;
      // verified bit-identical against torch on this build.
      const double norm = std::sqrt(
          v[0] * v[0] + v[1] * v[1] + v[2] * v[2] + v[3] * v[3]);
      if (norm == 0.0) {
        continue;  // zero frame: output stays zero, prev unchanged
      }

      // Explicit contiguous array: cblas_ddot reads four consecutive doubles.
      double x[4] = {v[0] / norm, v[1] / norm, v[2] / norm, v[3] / norm};

      if (prev != nullptr) {
        // torch.dot on 1-D double CPU tensors dispatches to Accelerate's
        // cblas_ddot on this build (verified bit-identical, 100k+ vectors).
        const double dot = cblas_ddot(4, x, 1, prev, 1);
        if (dot < 0.0) {
          x[0] = -x[0];
          x[1] = -x[1];
          x[2] = -x[2];
          x[3] = -x[3];
        }
      }

      o[0] = x[0];
      o[1] = x[1];
      o[2] = x[2];
      o[3] = x[3];
      prev = o;
    }
  }
}
