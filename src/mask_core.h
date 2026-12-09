// CODE-007 mask analysis core.
//
// Two input contracts are served:
//   1. Static base mask: H W MODE followed by H rows of merged half-open
//      column intervals [l, r). One adjacency mode (4 or 8) is used and every
//      connected component is reported as (first row-major pixel id, area,
//      exposed unit side edges) in increasing first-pixel order.
//   2. Revision catalog: a JSON object with width, runs (catalog entries
//      [y, l, r]), on (run indices active at version 0) and versions
//      [parent, flip, query] for versions 1..N. Each version inherits only its
//      parent state and toggles one catalog run. For every version both
//      4- and 8-connectivity whole-image component counts are reported, plus
//      the query run's component (first, area, perimeter) or an explicit
//      background marker (-1, 0, 0).
//
// The revision load generator can emit catalog runs that overlap or meet in
// the same row even though the contract describes separated catalog entries;
// the engine therefore canonicalizes each version's active runs into merged
// row segments before connectivity/perimeter analysis. Perimeter is always
// counted over the four sides only: shared side edges remove two exposed unit
// edges; corner-only contact changes connectivity under mode 8 but never the
// perimeter. Holes and the image outer boundary are both counted because
// exposure is tested against every non-foreground neighbor including
// out-of-bounds positions.
#pragma once

#include <array>
#include <string>
#include <utility>
#include <vector>

namespace mask7 {

struct Run {
    int y = 0;
    int l = 0;
    int r = 0;  // half-open
};

struct Component {
    int first = -1;
    long long area = 0;
    long long perimeter = 0;
};

struct BaseOutput {
    std::vector<Component> components;  // sorted by first pixel id
    long long area = 0;
    long long perimeter = 0;
};

// mode is 4 or 8. rows has one entry per image row; each row's intervals are
// sorted by column and already merge touching intervals.
BaseOutput analyzeBase(int H, int W, int mode,
                       const std::vector<std::vector<std::pair<int, int>>>& rows);

struct RevInput {
    int width = 0;
    std::vector<Run> runs;                   // catalog order == run index
    std::vector<int> on;                     // active run indices at version 0
    std::vector<std::array<int, 3>> versions;  // [parent, flip_run, query_run], v=1..N
};

// Fast schema-specific parser for the revision JSON contract
// ({"width":int,"runs":[[y,l,r],...],"on":[i,...],"versions":[[p,f,q],...]}).
// Key order and whitespace are tolerated; no DOM allocation tree is built.
RevInput parseRevJson(const std::string& data);

struct RevAnswer {
    int count4 = 0;
    int first4 = -1;
    long long area4 = 0;
    long long perimeter4 = 0;
    int count8 = 0;
    int first8 = -1;
    long long area8 = 0;
    long long perimeter8 = 0;
    bool queryActive = false;
};

struct RevOutput {
    std::vector<RevAnswer> answers;  // one per entry in RevInput::versions
};

// Builds every branched version state and analyzes all versions for both
// adjacency modes. Pure computation; timing is left to the host.
RevOutput solveRev(const RevInput& in);

// Formatting helpers (stable line protocols used by the test entry).
std::string formatBase(const BaseOutput& out, double milliseconds, long long rssBytes);
std::string formatRev(const std::vector<RevAnswer>& answers);

// Peak resident set of the current process in bytes (macOS rusage units).
long long peakRssBytes();

}  // namespace mask7
