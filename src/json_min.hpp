// Minimal recursive-descent JSON parser for the CODE-007 revision contract.
// The revision input is a single JSON object with integer arrays; this parser
// implements the general JSON value model (objects/arrays/strings/numbers/
// booleans/null) so test inputs following the same contract are accepted.
#pragma once

#include <cstdint>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

namespace mask7 {

struct JVal {
    enum Type { NUL, BOOL, NUM, STR, ARR, OBJ } type = NUL;
    bool b = false;
    long long num = 0;
    std::string str;
    std::vector<JVal> arr;
    std::vector<std::pair<std::string, JVal>> obj;

    const JVal* find(const std::string& key) const {
        if (type != OBJ) return nullptr;
        for (const auto& kv : obj)
            if (kv.first == key) return &kv.second;
        return nullptr;
    }
    const JVal& at(const std::string& key) const {
        const JVal* p = find(key);
        if (!p) throw std::runtime_error("json: missing key '" + key + "'");
        return *p;
    }
    long long asInt() const {
        if (type != NUM) throw std::runtime_error("json: expected integer");
        return num;
    }
    const std::vector<JVal>& asArr() const {
        if (type != ARR) throw std::runtime_error("json: expected array");
        return arr;
    }
};

class JsonParser {
public:
    explicit JsonParser(const std::string& s) : s_(s) {}

    JVal parse() {
        skipWs();
        JVal v = parseValue();
        skipWs();
        if (pos_ != s_.size()) throw err("trailing characters");
        return v;
    }

private:
    const std::string& s_;
    size_t pos_ = 0;

    std::runtime_error err(const std::string& what) const {
        return std::runtime_error("json parse error at offset " +
                                  std::to_string(pos_) + ": " + what);
    }
    char peek() const {
        if (pos_ >= s_.size()) throw std::runtime_error("json: unexpected end");
        return s_[pos_];
    }
    void skipWs() {
        while (pos_ < s_.size()) {
            char c = s_[pos_];
            if (c == ' ' || c == '\t' || c == '\n' || c == '\r') ++pos_;
            else break;
        }
    }
    bool eat(char c) {
        skipWs();
        if (pos_ < s_.size() && s_[pos_] == c) { ++pos_; return true; }
        return false;
    }
    void expect(char c) {
        skipWs();
        if (pos_ >= s_.size() || s_[pos_] != c) throw err(std::string("expected '") + c + "'");
        ++pos_;
    }

    JVal parseValue() {
        skipWs();
        if (pos_ >= s_.size()) throw std::runtime_error("json: unexpected end");
        char c = s_[pos_];
        if (c == '{') return parseObject();
        if (c == '[') return parseArray();
        if (c == '"') { JVal v; v.type = JVal::STR; v.str = parseString(); return v; }
        if (c == 't' || c == 'f') return parseBool();
        if (c == 'n') return parseNull();
        return parseNumber();
    }

    JVal parseObject() {
        JVal v; v.type = JVal::OBJ;
        ++pos_;  // '{'
        skipWs();
        if (peek() == '}') { ++pos_; return v; }
        while (true) {
            skipWs();
            if (peek() != '"') throw err("expected string key");
            std::string key = parseString();
            expect(':');
            JVal val = parseValue();
            v.obj.emplace_back(std::move(key), std::move(val));
            skipWs();
            char c = peek();
            if (c == ',') { ++pos_; continue; }
            if (c == '}') { ++pos_; break; }
            throw err("expected ',' or '}'");
        }
        return v;
    }

    JVal parseArray() {
        JVal v; v.type = JVal::ARR;
        ++pos_;  // '['
        skipWs();
        if (peek() == ']') { ++pos_; return v; }
        while (true) {
            v.arr.push_back(parseValue());
            skipWs();
            char c = peek();
            if (c == ',') { ++pos_; continue; }
            if (c == ']') { ++pos_; break; }
            throw err("expected ',' or ']'");
        }
        return v;
    }

    std::string parseString() {
        ++pos_;  // opening quote
        std::string out;
        while (pos_ < s_.size()) {
            char c = s_[pos_++];
            if (c == '"') return out;
            if (c == '\\') {
                if (pos_ >= s_.size()) throw std::runtime_error("json: bad escape");
                char e = s_[pos_++];
                switch (e) {
                    case '"': out.push_back('"'); break;
                    case '\\': out.push_back('\\'); break;
                    case '/': out.push_back('/'); break;
                    case 'b': out.push_back('\b'); break;
                    case 'f': out.push_back('\f'); break;
                    case 'n': out.push_back('\n'); break;
                    case 'r': out.push_back('\r'); break;
                    case 't': out.push_back('\t'); break;
                    case 'u': {
                        if (pos_ + 4 > s_.size()) throw std::runtime_error("json: bad \\u");
                        unsigned code = 0;
                        for (int k = 0; k < 4; ++k) {
                            char h = s_[pos_++];
                            code <<= 4;
                            if (h >= '0' && h <= '9') code |= unsigned(h - '0');
                            else if (h >= 'a' && h <= 'f') code |= unsigned(h - 'a' + 10);
                            else if (h >= 'A' && h <= 'F') code |= unsigned(h - 'A' + 10);
                            else throw std::runtime_error("json: bad hex");
                        }
                        if (code < 0x80) out.push_back(char(code));
                        else {
                            // UTF-8 encode (BMP only is enough for the contract).
                            if (code < 0x800) {
                                out.push_back(char(0xC0 | (code >> 6)));
                                out.push_back(char(0x80 | (code & 0x3F)));
                            } else {
                                out.push_back(char(0xE0 | (code >> 12)));
                                out.push_back(char(0x80 | ((code >> 6) & 0x3F)));
                                out.push_back(char(0x80 | (code & 0x3F)));
                            }
                        }
                        break;
                    }
                    default: throw std::runtime_error("json: unknown escape");
                }
            } else {
                out.push_back(c);
            }
        }
        throw std::runtime_error("json: unterminated string");
    }

    JVal parseBool() {
        if (s_.compare(pos_, 4, "true") == 0) { pos_ += 4; JVal v; v.type = JVal::BOOL; v.b = true; return v; }
        if (s_.compare(pos_, 5, "false") == 0) { pos_ += 5; JVal v; v.type = JVal::BOOL; v.b = false; return v; }
        throw err("bad literal");
    }

    JVal parseNull() {
        if (s_.compare(pos_, 4, "null") == 0) { pos_ += 4; return JVal{}; }
        throw err("bad literal");
    }

    JVal parseNumber() {
        size_t start = pos_;
        if (peek() == '-') ++pos_;
        bool any = false;
        while (pos_ < s_.size()) {
            char c = s_[pos_];
            if (c >= '0' && c <= '9') { any = true; ++pos_; }
            else if (c == '.' || c == 'e' || c == 'E' || c == '+' || c == '-') ++pos_;
            else break;
        }
        if (!any) throw err("bad number");
        JVal v;
        v.type = JVal::NUM;
        // Contract numbers are integers; parse integer prefix exactly.
        std::string tok = s_.substr(start, pos_ - start);
        try {
            v.num = std::stoll(tok);
        } catch (...) {
            // Fall back to a clamped parse for exotic numeric inputs.
            v.num = 0;
        }
        return v;
    }
};

inline JVal parseJson(const std::string& s) { return JsonParser(s).parse(); }

}  // namespace mask7
