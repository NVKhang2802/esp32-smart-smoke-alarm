#pragma once
#include <Arduino.h>
#include <WiFi.h>
#include <errno.h>
#include <string.h>
#include <lwip/dns.h>
#include <lwip/sockets.h>
#include <lwip/tcpip.h>
#include "../lib/core/net_liveness.h"

// netTask is the only owner of the socket, deadline, PubSubClient and counters.
// The TCP/IP thread only completes DNS into a persistent, synchronized mailbox.
class BoundedNetClient final : public Client {
  WiFiClient& raw_;
  netlive::OperationBudget budget_;
  void (*abortHook_)() = nullptr;
  int lookahead_ = -1;
  enum class DnsState : uint8_t { Idle, Waiting, Abandoned, Done };
  struct DnsSlot {
    portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;
    DnsState state = DnsState::Idle;
    char name[254] = {};
    ip_addr_t ip{};
    bool valid = false;
  };
  static DnsSlot& dnsSlot() { static DnsSlot s; return s; }
  static void finishDns(const char*, const ip_addr_t* ip, void* arg) {
    auto& s = *static_cast<DnsSlot*>(arg);
    portENTER_CRITICAL(&s.mux);
    if (s.state == DnsState::Waiting) {
      s.valid = ip && !ip_addr_isany(ip);
      if (s.valid) s.ip = *ip;
      s.state = DnsState::Done;
    } else if (s.state == DnsState::Abandoned) {
      s.state = DnsState::Idle; // late completion never escapes into next attempt
    }
    portEXIT_CRITICAL(&s.mux);
  }
  static void startDns(void* arg) {
    auto& s = *static_cast<DnsSlot*>(arg);
    // Runs on tcpip_thread. The slot and name outlive delayed callbacks.
    portENTER_CRITICAL(&s.mux);
    const bool needed = s.state == DnsState::Waiting;
    if (!needed && s.state == DnsState::Abandoned) s.state = DnsState::Idle;
    portEXIT_CRITICAL(&s.mux);
    if (!needed) return;
    ip_addr_t ip{};
#if LWIP_IPV4 && LWIP_IPV6
    const err_t err = dns_gethostbyname_addrtype(s.name, &ip, finishDns, arg, LWIP_DNS_ADDRTYPE_IPV4_IPV6);
#else
    const err_t err = dns_gethostbyname(s.name, &ip, finishDns, arg);
#endif
    if (err != ERR_INPROGRESS) finishDns(nullptr, err == ERR_OK ? &ip : nullptr, arg);
  }
  static void abandonDns() {
    auto& s = dnsSlot();
    portENTER_CRITICAL(&s.mux);
    if (s.state == DnsState::Waiting) s.state = DnsState::Abandoned;
    else if (s.state == DnsState::Done) s.state = DnsState::Idle;
    portEXIT_CRITICAL(&s.mux);
  }
  bool resolve(const char* host, IPAddress& result) {
    if (!host || !*host) return false;
    if (result.fromString(host)) return ok();
    auto& s = dnsSlot();
    const size_t len = strnlen(host, sizeof(s.name));
    if (len == sizeof(s.name)) return false;
    portENTER_CRITICAL(&s.mux);
    const bool free = s.state == DnsState::Idle;
    if (free) {
      memcpy(s.name, host, len + 1); s.valid = false; s.state = DnsState::Waiting;
    }
    portEXIT_CRITICAL(&s.mux);
    if (!free) return false; // one in-flight DNS lookup maximum
    if (tcpip_try_callback(startDns, &s) != ERR_OK) {
      portENTER_CRITICAL(&s.mux); s.state = DnsState::Idle; portEXIT_CRITICAL(&s.mux);
      return false;
    }
    while (ok()) {
      ip_addr_t ip{};
      portENTER_CRITICAL(&s.mux);
      const bool done = s.state == DnsState::Done;
      const bool valid = done && s.valid;
      if (valid) ip = s.ip;
      if (done) s.state = DnsState::Idle;
      portEXIT_CRITICAL(&s.mux);
      if (done) {
        char text[IPADDR_STRLEN_MAX] = {};
        return valid && ipaddr_ntoa_r(&ip, text, sizeof(text)) && result.fromString(text) && ok();
      }
      budget_.yieldOne(sleepTick);
    }
    return false;
  }
  static void sleepTick() { vTaskDelay(1); }
  void transportLost() { // release PubSubClient 2.8's wait, which ignores connected()
    if (abortHook_) abortHook_();
    stop();
  }
public:
  explicit BoundedNetClient(WiFiClient& raw) : raw_(raw) {}
  void setAbortHook(void (*hook)()) { abortHook_ = hook; }
  void beginIO() { budget_.begin(millis(), netlive::kIoMs); }
  void beginConnect() { budget_.begin(millis(), netlive::kConnectMs); }
  void endBudget() { if (budget_.active()) ok(); budget_.end(); }
  bool ok() {
    return budget_.check(millis(), [this]() { abandonDns(); transportLost(); });
  }
  uint32_t abortCount() const { return budget_.abortCount(); }
  uint32_t idleYieldCount() const { return budget_.idleYieldCount(); }
  int connect(IPAddress ip, uint16_t port) override {
    if (!ok()) return 0;
    const uint32_t left = budget_.remaining(millis());
    if (!left) { ok(); return 0; }
    // This overload uses non-blocking connect + select(timeout) on the installed core.
    const int connectedNow = raw_.connect(ip, port, left < 500 ? left : 500);
    return ok() && connectedNow ? 1 : 0;
  }
  int connect(const char* host, uint16_t port) override {
    IPAddress ip;
    return ok() && resolve(host, ip) ? connect(ip, port) : 0;
  }
  size_t write(uint8_t b) override { return write(&b, 1); }
  size_t write(const uint8_t* buf, size_t len) override {
    if (!buf || !len || !ok() || raw_.fd() < 0) return 0;
    size_t sent = 0;
    while (sent < len && ok()) {
      // NetworkClient::write uses repeated select(1s); do not enter it.
      const int n = ::send(raw_.fd(), buf + sent, len - sent, MSG_DONTWAIT);
      if (n > 0) sent += static_cast<size_t>(n);
      else if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) budget_.yieldOne(sleepTick);
      else { transportLost(); return 0; }
    }
    // A partial/late frame is never a successful local publish/ACK.
    return ok() && sent == len ? len : 0;
  }
  int available() override {
    if (ok() && lookahead_ < 0 && raw_.available() > 0) lookahead_ = raw_.read();
    // Cache a real byte rather than letting readByte cast a late -1 to 0xff
    // between its separate available()/read() calls.
    if (ok() && lookahead_ >= 0) return 1;
    budget_.afterAvailable(0, sleepTick); // even after expiry, never spin in the library
    ok(); // includes time asleep at the boundary
    return 0;
  }
  int read() override {
    if (lookahead_ >= 0) {
      // PubSubClient already observed this byte. Preserve its real value even
      // if the deadline now closes the socket. Callback entry and successful
      // operation completion both check the same budget before doing any work.
      const int b = lookahead_; lookahead_ = -1; ok(); return b;
    }
    if (!available()) return -1;
    const int b = lookahead_; lookahead_ = -1; return b;
  }
  int read(uint8_t* buf, size_t len) override {
    if (!buf || !len || !available()) return 0;
    buf[0] = static_cast<uint8_t>(read()); return 1; // a legal short read
  }
  int peek() override { return available() ? lookahead_ : -1; }
  // send() has no app-owned TX queue; do not use the pre-3.x RX-clearing flush().
  void flush() override { ok(); }
  void stop() override {
    lookahead_ = -1;
    if (raw_.fd() >= 0) raw_.stop(); // PubSubClient may redundantly call stop()
  }
  uint8_t connected() override {
    const bool live = ok() && raw_.connected(); return ok() && live;
  }
  operator bool() override { return connected(); }
};
