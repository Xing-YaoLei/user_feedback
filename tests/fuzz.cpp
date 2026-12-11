// Fuzz harness: compare count_phrases() against a brute-force overlapping search
// on adversarial small inputs (duplicates, shared prefixes, self-overlapping patterns).
#define N04_NO_MAIN
#include "../N04.cpp"

#include <cstdio>

static Out brute(const std::string& text, const std::vector<std::string>& phrases) {
    Out out(phrases.size());
    for (std::size_t i = 0; i < phrases.size(); ++i) {
        std::size_t pos = 0;
        while ((pos = text.find(phrases[i], pos)) != std::string::npos) {
            ++out[i];
            ++pos; // overlapping occurrences count separately
        }
    }
    return out;
}

int main() {
    std::mt19937 g(123456789);
    const char alphabet[] = {'a', 'b', 'c'};
    long long cases = 0;
    for (int trial = 0; trial < 200000; ++trial) {
        int n = 1 + static_cast<int>(g() % 60);
        std::string text;
        int A = 1 + static_cast<int>(g() % 3);
        for (int i = 0; i < n; ++i) text += alphabet[g() % A];

        int p = 1 + static_cast<int>(g() % 8);
        std::vector<std::string> phrases;
        for (int i = 0; i < p; ++i) {
            if (i > 0 && g() % 5 == 0) {
                // duplicate an earlier phrase: must return the same count per original index
                phrases.push_back(phrases[g() % i]);
                continue;
            }
            if (i > 0 && g() % 4 == 0) {
                // shared prefix with an earlier phrase
                const std::string& base = phrases[g() % i];
                int keep = 1 + static_cast<int>(g() % base.size());
                std::string s = base.substr(0, keep);
                int extra = 1 + static_cast<int>(g() % 4);
                for (int k = 0; k < extra; ++k) s += alphabet[g() % A];
                phrases.push_back(s);
                continue;
            }
            int len = 1 + static_cast<int>(g() % 6);
            std::string s;
            for (int k = 0; k < len; ++k) s += alphabet[g() % A];
            phrases.push_back(s);
        }

        Out got = count_phrases(text, phrases);
        Out want = brute(text, phrases);
        ++cases;
        if (got != want) {
            std::printf("MISMATCH trial=%d text=%s p=%zu\n", trial, text.c_str(), phrases.size());
            for (std::size_t i = 0; i < phrases.size(); ++i)
                std::printf("  [%zu] %-8s got=%llu want=%llu\n", i, phrases[i].c_str(),
                            (unsigned long long)got[i], (unsigned long long)want[i]);
            return 1;
        }
    }
    std::printf("OK %lld fuzz cases\n", cases);
    return 0;
}
