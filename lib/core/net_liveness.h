#pragma once
#include <stdint.h>

// Single-owner, monotonic whole-operation budget; no frame/byte may refresh it.
namespace netlive {
constexpr uint32_t kConnectBudgetMs = 1500, kIoPassBudgetMs = 500;
constexpr uint32_t kConnectMs = kConnectBudgetMs, kIoMs = kIoPassBudgetMs;

class Budget {
  uint32_t start_ = 0, limit_ = 0, aborts_ = 0, sleeps_ = 0;
  bool active_ = false, aborted_ = false;
public:
  void begin(uint32_t now, uint32_t limit) {
    start_ = now; limit_ = limit; active_ = true; aborted_ = false;
  }
  uint32_t remaining(uint32_t now) const {
    const uint32_t elapsed = now - start_; // valid across millis() rollover
    return active_ && !aborted_ && elapsed < limit_ ? limit_ - elapsed : 0;
  }
  template<class Stop> bool check(uint32_t now, Stop stop) {
    if (!active_ || aborted_) return false;
    if (remaining(now)) return true;
    aborted_ = true; ++aborts_; stop(); return false;
  }
  template<class Sleep> void yieldOne(Sleep oneTick) { ++sleeps_; oneTick(); }
  template<class Sleep> int afterAvailable(int n, Sleep oneTick) {
    if (n > 0) return n;
    yieldOne(oneTick); return 0;
  }
  void end() { active_ = false; }
  bool active() const { return active_; }
  bool aborted() const { return aborted_; }
  uint32_t abortCount() const { return aborts_; }
  uint32_t budgetAbortCount() const { return aborts_; }
  uint32_t idleYieldCount() const { return sleeps_; }
};
using OperationBudget = Budget;
}
