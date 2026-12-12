#include "fsm.h"

static bool s_on = false;
static uint32_t s_freq = 0;
static uint32_t s_testStart = 0;
static bool s_testing = false;
static bool s_curFan = false;

// Arduino-ESP32 3+ addresses attached pins; older cores address LEDC channels.
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
static void buzzerAttach() {
  ledcAttach(PIN_BUZZER, BUZZER_PWM_FREQ_HZ, BUZZER_PWM_RES_BITS);
}
static void buzzerWriteDuty(uint32_t duty) { ledcWrite(PIN_BUZZER, duty); }
static void buzzerWriteTone(uint32_t hz) { ledcWriteTone(PIN_BUZZER, hz); }
#else
static void buzzerAttach() {
  ledcSetup(BUZZER_LEDC_CH, BUZZER_PWM_FREQ_HZ, BUZZER_PWM_RES_BITS);
  ledcAttachPin(PIN_BUZZER, BUZZER_LEDC_CH);
}
static void buzzerWriteDuty(uint32_t duty) { ledcWrite(BUZZER_LEDC_CH, duty); }
static void buzzerWriteTone(uint32_t hz) { ledcWriteTone(BUZZER_LEDC_CH, hz); }
#endif

void initActuators() {
  pinMode(PIN_RELAY, OUTPUT);
  digitalWrite(PIN_RELAY, LOW);

  buzzerAttach();
  buzzerWriteDuty(BUZZER_DUTY_OFF);
  buzzerWriteTone(0);
}

void fanApply(bool on) {
  if (on != s_curFan) {
    s_curFan = on;
    digitalWrite(PIN_RELAY, on ? HIGH : LOW);
  }
}

void buzzerTest(uint32_t now) {
  s_testStart = now;
  s_testing = true;
}

bool buzzerTestActive(uint32_t now) {
  return s_testing && now - s_testStart < 500U;
}

void buzzerTick(BuzzerMode mode, uint32_t now) {
  BuzzerCmd c = buzzerPattern(mode, now);
  // A newly active alarm/evacuation preempts the diagnostic tone.
  if (mode == BUZZ_ALARM || !buzzerTestActive(now)) s_testing = false;
  if (s_testing) c = { true, BUZZER_TONE_TEST_HZ };

  if (c.on == s_on && (!c.on || c.freqHz == s_freq)) return; // chi ghi khi doi trang thai
  s_on = c.on;
  s_freq = c.freqHz;

  if (c.on) {
    // esp32-hal-ledc.c: ledcWriteTone selects 10-bit duty, 511 (2.0.17) or 512 (4.0.0).
    buzzerWriteTone(c.freqHz);
  } else {
    buzzerWriteDuty(BUZZER_DUTY_OFF);
    buzzerWriteTone(0);
  }
}

const char* getFsmStateString(SystemState state) {
  switch (state) {
    case STATE_ALARM:    return "ALARM";
    case STATE_COOLDOWN: return "COOLDOWN";
    case STATE_FAULT:    return "FAULT";
    case STATE_WARNING:  return "WARNING";
    case STATE_SAFE:
    default:             return "SAFE";
  }
}
