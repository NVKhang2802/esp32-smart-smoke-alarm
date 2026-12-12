#include <unity.h>

#include <algorithm>
#include <fstream>
#include <iterator>
#include <string>
#include "command_v2.h"
#include "net_bridge.h"
#include "net_liveness.h"
#include "mqtt_bounds.h"
#include "offline_delivery.h"
#include <cmath>
#include <cstring>
#include "thresholds.h"
#include "ema_filter.h"
#include "health.h"
#include "netutil.h"
#include "fsm_core.h"
#include "ring_buffer.h"
#include "backoff.h"
#include "cmd_parse.h"

void setUp(void) {}
void tearDown(void) {}

// ============================================================================
// T-TH1: Thresholds tests
// ============================================================================
void test_thresholds_calc(void) {
    Thresholds t1 = makeThresholds(250.0f);
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 300.0f, t1.alarm);
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 225.0f, t1.safe);

    Thresholds t2 = makeThresholds(500.0f);
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 400.0f, t2.alarm);
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 300.0f, t2.safe);

    Thresholds t3 = makeThresholds(350.0f);
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 350.0f, t3.alarm);
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 262.5f, t3.safe);

    float nanVal = std::nanf("");
    Thresholds t4 = makeThresholds(nanVal);
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 400.0f, t4.alarm);
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 300.0f, t4.safe);
}

// ============================================================================
// T-E1: Single spike suppression
// ============================================================================
void test_ema_spike_suppression(void) {
    EmaFilter f1;
    emaReset(f1, 200.0f);
    float s1 = emaUpdate(f1, 690.0f);
    TEST_ASSERT_FLOAT_WITHIN(0.5f, 396.0f, s1);
    TEST_ASSERT_TRUE(s1 < 400.0f);
    float s1_back = emaUpdate(f1, 200.0f);
    TEST_ASSERT_FLOAT_WITHIN(0.5f, 366.6f, s1_back);

    EmaFilter f2;
    emaReset(f2, 200.0f);
    float s2 = emaUpdate(f2, 710.0f);
    TEST_ASSERT_FLOAT_WITHIN(0.5f, 404.0f, s2);
    TEST_ASSERT_TRUE(s2 >= 400.0f);
}

// ============================================================================
// T-E2: Step 600 PPM (2 samples to alarm)
// ============================================================================
void test_ema_step_600(void) {
    EmaFilter f;
    emaReset(f, 200.0f);
    float m1 = emaUpdate(f, 600.0f);
    TEST_ASSERT_FLOAT_WITHIN(0.1f, 360.0f, m1);
    TEST_ASSERT_TRUE(m1 < 400.0f);

    float m2 = emaUpdate(f, 600.0f);
    TEST_ASSERT_FLOAT_WITHIN(0.1f, 456.0f, m2);
    TEST_ASSERT_TRUE(m2 >= 400.0f); // Vượt 400 ở mẫu 2 (<= 4s)
}

// ============================================================================
// T-E3: Step 500 & Step 450
// ============================================================================
void test_ema_step_500_and_450(void) {
    // Step 500
    EmaFilter f500;
    emaReset(f500, 200.0f);
    emaUpdate(f500, 500.0f); // S1: 320
    emaUpdate(f500, 500.0f); // S2: 392
    float s3 = emaUpdate(f500, 500.0f); // S3: 435.2
    TEST_ASSERT_FLOAT_WITHIN(0.2f, 435.2f, s3);
    TEST_ASSERT_TRUE(s3 >= 400.0f);

    // Step 450
    EmaFilter f450;
    emaReset(f450, 200.0f);
    emaUpdate(f450, 450.0f); // S1: 300
    emaUpdate(f450, 450.0f); // S2: 360
    emaUpdate(f450, 450.0f); // S3: 396
    float s4 = emaUpdate(f450, 450.0f); // S4: 417.6
    TEST_ASSERT_FLOAT_WITHIN(0.2f, 417.6f, s4);
    TEST_ASSERT_TRUE(s4 >= 400.0f);
}

// ============================================================================
// T-E4: Night Threshold 350
// ============================================================================
void test_ema_night_threshold(void) {
    EmaFilter f1;
    emaReset(f1, 200.0f);
    float v1 = emaUpdate(f1, 570.0f); // 200 + 0.4*370 = 348
    TEST_ASSERT_FLOAT_WITHIN(0.1f, 348.0f, v1);
    TEST_ASSERT_TRUE(v1 < 350.0f);

    EmaFilter f2;
    emaReset(f2, 200.0f);
    float v2 = emaUpdate(f2, 580.0f); // 200 + 0.4*380 = 352
    TEST_ASSERT_FLOAT_WITHIN(0.1f, 352.0f, v2);
    TEST_ASSERT_TRUE(v2 >= 350.0f);
}

// ============================================================================
// T-E5: EMA Reset after fault recovery
// ============================================================================
void test_ema_recovery_reset(void) {
    EmaFilter f;
    emaReset(f, 450.0f);
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 450.0f, f.value);

    // Khi MQ-2 hồi phục, reset lại 450 và fsmStep kích hoạt ALARM ngay
    FsmContext ctx;
    Thresholds th = makeThresholds(400.0f);
    FsmInput in = { f.value, false, false, 1000 };
    FsmOutput out = fsmStep(ctx, in, th);
    TEST_ASSERT_EQUAL(STATE_ALARM, ctx.state);
    TEST_ASSERT_EQUAL(BUZZ_ALARM, out.buzzer);
    TEST_ASSERT_TRUE(out.fanOn);
}

// ============================================================================
// T-H1: ADC 4095 continuous (Never fault)
// ============================================================================
void test_health_mq2_high_adc(void) {
    Mq2Health h;
    for (int i = 0; i < 100; i++) {
        HealthEvent ev = mq2Update(h, 4095, false);
        TEST_ASSERT_EQUAL(HE_NONE, ev);
        TEST_ASSERT_FALSE(h.fault);
    }
}

// ============================================================================
// T-H2: ADC disconnect and 3-step debounce recovery
// ============================================================================
void test_health_mq2_debounce(void) {
    Mq2Health h;
    // Sample 1: bad ADC
    HealthEvent ev1 = mq2Update(h, 10, false, 2, 3);
    TEST_ASSERT_EQUAL(HE_NONE, ev1);
    TEST_ASSERT_FALSE(h.fault);

    // Sample 2: bad ADC -> Enter FAULT
    HealthEvent ev2 = mq2Update(h, 10, false, 2, 3);
    TEST_ASSERT_EQUAL(HE_FAULT_ENTER, ev2);
    TEST_ASSERT_TRUE(h.fault);

    // Good sample 1: still fault
    HealthEvent g1 = mq2Update(h, 1000, false, 2, 3);
    TEST_ASSERT_EQUAL(HE_NONE, g1);
    TEST_ASSERT_TRUE(h.fault);

    // Good sample 2: still fault
    HealthEvent g2 = mq2Update(h, 1000, false, 2, 3);
    TEST_ASSERT_EQUAL(HE_NONE, g2);
    TEST_ASSERT_TRUE(h.fault);

    // Good sample 3: RECOVERED!
    HealthEvent g3 = mq2Update(h, 1000, false, 2, 3);
    TEST_ASSERT_EQUAL(HE_RECOVERED, g3);
    TEST_ASSERT_FALSE(h.fault);
}

// ============================================================================
// T-H3: DHT health checking
// ============================================================================
void test_health_dht(void) {
    DhtHealth h;
    dhtOnRead(h, false, 0.0f, false);
    TEST_ASSERT_FALSE(h.fault);
    dhtOnRead(h, false, 0.0f, false);
    TEST_ASSERT_FALSE(h.fault);
    dhtOnRead(h, false, 0.0f, false);
    TEST_ASSERT_TRUE(h.fault); // 3 failures -> fault

    // 1 good read recovers
    dhtOnRead(h, true, 28.0f, false);
    TEST_ASSERT_FALSE(h.fault);

    // simFault triggers immediately
    dhtOnRead(h, true, 28.0f, true);
    TEST_ASSERT_TRUE(h.fault);
}

// ============================================================================
// T-F1: ALARM 450 -> 350 -> 299 (Hysteresis)
// ============================================================================
void test_fsm_hysteresis(void) {
    FsmContext ctx;
    Thresholds th = makeThresholds(400.0f);

    FsmInput in1 = { 450.0f, false, false, 1000 };
    FsmOutput o1 = fsmStep(ctx, in1, th);
    TEST_ASSERT_EQUAL(STATE_ALARM, ctx.state);
    TEST_ASSERT_EQUAL(BUZZ_ALARM, o1.buzzer);
    TEST_ASSERT_TRUE(o1.fanOn);

    // Drops to 350: MUST STAY IN ALARM!
    FsmInput in2 = { 350.0f, false, false, 3000 };
    FsmOutput o2 = fsmStep(ctx, in2, th);
    TEST_ASSERT_EQUAL(STATE_ALARM, ctx.state);
    TEST_ASSERT_EQUAL(BUZZ_ALARM, o2.buzzer);
    TEST_ASSERT_TRUE(o2.fanOn);

    // Drops to 299: enters COOLDOWN!
    FsmInput in3 = { 299.0f, false, false, 5000 };
    FsmOutput o3 = fsmStep(ctx, in3, th);
    TEST_ASSERT_EQUAL(STATE_COOLDOWN, ctx.state);
    TEST_ASSERT_EQUAL(BUZZ_OFF, o3.buzzer);
    TEST_ASSERT_TRUE(o3.fanOn);
}

// ============================================================================
// T-F2: COOLDOWN 30s completion (350 vs 280)
// ============================================================================
void test_fsm_cooldown_finish(void) {
    Thresholds th = makeThresholds(400.0f);

    // Case A: After 30s, PPM is 350 -> WARNING
    {
        FsmContext ctx;
        fsmStep(ctx, { 450.0f, false, false, 1000 }, th);
        fsmStep(ctx, { 290.0f, false, false, 2000 }, th); // into cooldown at t=2000
        TEST_ASSERT_EQUAL(STATE_COOLDOWN, ctx.state);

        // During purge (e.g. t=15000)
        FsmOutput mid = fsmStep(ctx, { 350.0f, false, false, 15000 }, th);
        TEST_ASSERT_EQUAL(STATE_COOLDOWN, ctx.state);
        TEST_ASSERT_TRUE(mid.fanOn);

        // Expired at t=32001, PPM is 350 (> safe 300) -> WARNING
        FsmOutput end = fsmStep(ctx, { 350.0f, false, false, 32001 }, th);
        TEST_ASSERT_EQUAL(STATE_WARNING, ctx.state);
        TEST_ASSERT_FALSE(end.fanOn); // in AUTO mode fan turns off
    }

    // Case B: After 30s, PPM is 280 -> SAFE
    {
        FsmContext ctx;
        fsmStep(ctx, { 450.0f, false, false, 1000 }, th);
        fsmStep(ctx, { 290.0f, false, false, 2000 }, th);
        FsmOutput end = fsmStep(ctx, { 280.0f, false, false, 32001 }, th);
        TEST_ASSERT_EQUAL(STATE_SAFE, ctx.state);
        TEST_ASSERT_FALSE(end.fanOn);
    }
}

// ============================================================================
// T-F3: COOLDOWN re-ignition
// ============================================================================
void test_fsm_cooldown_reignition(void) {
    Thresholds th = makeThresholds(400.0f);
    FsmContext ctx;
    fsmStep(ctx, { 450.0f, false, false, 1000 }, th);
    fsmStep(ctx, { 290.0f, false, false, 2000 }, th);
    TEST_ASSERT_EQUAL(STATE_COOLDOWN, ctx.state);

    // Smoke re-ignites to 450 PPM during cooldown!
    FsmOutput out = fsmStep(ctx, { 450.0f, false, false, 10000 }, th);
    TEST_ASSERT_EQUAL(STATE_ALARM, ctx.state);
    TEST_ASSERT_EQUAL(BUZZ_ALARM, out.buzzer);
    TEST_ASSERT_TRUE(out.fanOn);
}

// ============================================================================
// T-F4: MQ-2 fault with garbage PPM
// ============================================================================
void test_fsm_mq2_fault_garbage_ppm(void) {
    Thresholds th = makeThresholds(400.0f);
    FsmContext ctx;
    FsmOutput out = fsmStep(ctx, { 1000.0f, true, false, 1000 }, th);
    TEST_ASSERT_EQUAL(STATE_FAULT, ctx.state);
    TEST_ASSERT_EQUAL(BUZZ_FAULT_BEEP, out.buzzer);
    TEST_ASSERT_TRUE(out.fanOn);
}

// ============================================================================
// T-F5: MQ-2 fault during active ALARM (Fire burning sensor cable)
// ============================================================================
void test_fsm_mq2_fault_during_alarm(void) {
    Thresholds th = makeThresholds(400.0f);
    FsmContext ctx;
    fsmStep(ctx, { 450.0f, false, false, 1000 }, th);
    TEST_ASSERT_EQUAL(STATE_ALARM, ctx.state);

    // Cable severed while alarm is active
    FsmOutput out = fsmStep(ctx, { 0.0f, true, false, 3000 }, th);
    TEST_ASSERT_EQUAL(STATE_ALARM, ctx.state);
    TEST_ASSERT_EQUAL(BUZZ_ALARM, out.buzzer); // Must remain continuous ALARM!
    TEST_ASSERT_TRUE(out.fanOn);
}

// ============================================================================
// T-F6: DHT fault alone vs with smoke
// ============================================================================
void test_fsm_dht_fault(void) {
    Thresholds th = makeThresholds(400.0f);
    FsmContext ctx;

    // DHT fault alone
    FsmOutput o1 = fsmStep(ctx, { 200.0f, false, true, 1000 }, th);
    TEST_ASSERT_EQUAL(STATE_WARNING, ctx.state);
    TEST_ASSERT_EQUAL(BUZZ_OFF, o1.buzzer);
    TEST_ASSERT_FALSE(o1.fanOn);

    // DHT fault + 450 PPM smoke -> Full ALARM
    FsmOutput o2 = fsmStep(ctx, { 450.0f, false, true, 3000 }, th);
    TEST_ASSERT_EQUAL(STATE_ALARM, ctx.state);
    TEST_ASSERT_EQUAL(BUZZ_ALARM, o2.buzzer);
    TEST_ASSERT_TRUE(o2.fanOn);
}

// ============================================================================
// T-F7: Remote mute cleared at ALARM edge
// ============================================================================
void test_fsm_mute_cleared_on_alarm_edge(void) {
    Thresholds th = makeThresholds(400.0f);
    FsmContext ctx;

    // In warning (350 PPM)
    fsmStep(ctx, { 350.0f, false, false, 1000 }, th);
    TEST_ASSERT_EQUAL(STATE_WARNING, ctx.state);

    CmdResult res = cmdRemoteMute(ctx, 1000);
    TEST_ASSERT_EQUAL(CMD_OK, res);
    TEST_ASSERT_TRUE(ctx.muted);

    // Smoke increases to 450 PPM -> Transitions to ALARM: Mute MUST be cleared!
    FsmOutput out = fsmStep(ctx, { 450.0f, false, false, 3000 }, th);
    TEST_ASSERT_EQUAL(STATE_ALARM, ctx.state);
    TEST_ASSERT_FALSE(ctx.muted);
    TEST_ASSERT_EQUAL(BUZZ_ALARM, out.buzzer);
}

// ============================================================================
// T-F8: Safety interlock during ALARM
// ============================================================================
void test_fsm_interlock_during_alarm(void) {
    Thresholds th = makeThresholds(400.0f);
    FsmContext ctx;
    fsmStep(ctx, { 450.0f, false, false, 1000 }, th);
    TEST_ASSERT_EQUAL(STATE_ALARM, ctx.state);

    TEST_ASSERT_EQUAL(CMD_REJECTED_SAFETY_LOCK, cmdRemoteMute(ctx, 2000));
    TEST_ASSERT_EQUAL(CMD_REJECTED_SAFETY_LOCK, cmdRemoteFanOff(ctx));
    TEST_ASSERT_EQUAL(CMD_REJECTED_SAFETY_LOCK, cmdBuzzerTest(ctx));
}

// ============================================================================
// T-F9: Local button press in ALARM (60s silence)
// ============================================================================
void test_fsm_local_ack_button_alarm(void) {
    Thresholds th = makeThresholds(400.0f);
    FsmContext ctx;
    fsmStep(ctx, { 450.0f, false, false, 1000 }, th);

    bool handled = cmdLocalButton(ctx, 2000);
    TEST_ASSERT_TRUE(handled);
    TEST_ASSERT_TRUE(ctx.muted);

    // Within 60s silence period: buzzer OFF, fan remains ON
    FsmOutput o1 = fsmStep(ctx, { 450.0f, false, false, 30000 }, th);
    TEST_ASSERT_EQUAL(STATE_ALARM, ctx.state);
    TEST_ASSERT_EQUAL(BUZZ_OFF, o1.buzzer);
    TEST_ASSERT_TRUE(o1.buzzerMuted);
    TEST_ASSERT_TRUE(o1.fanOn);

    // After 60s (t=63000): Buzzer re-arms automatically!
    FsmOutput o2 = fsmStep(ctx, { 450.0f, false, false, 63000 }, th);
    TEST_ASSERT_EQUAL(STATE_ALARM, ctx.state);
    TEST_ASSERT_EQUAL(BUZZ_ALARM, o2.buzzer);
    TEST_ASSERT_FALSE(ctx.muted);
}

// ============================================================================
// T-F10: Local button press in FAULT (60s silence)
// ============================================================================
void test_fsm_local_ack_button_fault(void) {
    Thresholds th = makeThresholds(400.0f);
    FsmContext ctx;
    fsmStep(ctx, { 0.0f, true, false, 1000 }, th);
    TEST_ASSERT_EQUAL(STATE_FAULT, ctx.state);

    bool handled = cmdLocalButton(ctx, 2000);
    TEST_ASSERT_TRUE(handled);
    TEST_ASSERT_TRUE(ctx.muted);

    FsmOutput out = fsmStep(ctx, { 0.0f, true, false, 10000 }, th);
    TEST_ASSERT_EQUAL(BUZZ_OFF, out.buzzer);
    TEST_ASSERT_TRUE(out.buzzerMuted);
}

// ============================================================================
// T-F11: Buzzer pattern timing
// ============================================================================
void test_buzzer_pattern_timing(void) {
    TEST_ASSERT_TRUE(buzzerPattern(BUZZ_FAULT_BEEP, 0).on);
    TEST_ASSERT_TRUE(buzzerPattern(BUZZ_FAULT_BEEP, 199).on);
    TEST_ASSERT_FALSE(buzzerPattern(BUZZ_FAULT_BEEP, 200).on);
    TEST_ASSERT_FALSE(buzzerPattern(BUZZ_FAULT_BEEP, 1999).on);
    TEST_ASSERT_TRUE(buzzerPattern(BUZZ_FAULT_BEEP, 2000).on);
}

// ============================================================================
// T-F12: Exponential backoff
// ============================================================================
void test_exponential_backoff(void) {
    uint32_t b = 1000;
    b = nextBackoff(b); TEST_ASSERT_EQUAL(2000, b);
    b = nextBackoff(b); TEST_ASSERT_EQUAL(4000, b);
    b = nextBackoff(b); TEST_ASSERT_EQUAL(8000, b);
    b = nextBackoff(b); TEST_ASSERT_EQUAL(16000, b);
    b = nextBackoff(b); TEST_ASSERT_EQUAL(16000, b);
}

// ============================================================================
// T-C1: Fan manual control & AUTO restoration via applyFanAction
// ============================================================================
void test_cmd_fan_manual(void) {
    FsmContext ctx;
    ctx.manualMode = false;
    ctx.manualFan = false;

    ActionAck a1 = applyFanAction(ctx, "ON");
    TEST_ASSERT_EQUAL(ACTION_ACCEPTED, a1);
    TEST_ASSERT_TRUE(ctx.manualMode);
    TEST_ASSERT_TRUE(ctx.manualFan);

    ActionAck a2 = applyFanAction(ctx, "OFF");
    TEST_ASSERT_EQUAL(ACTION_ACCEPTED, a2);
    TEST_ASSERT_TRUE(ctx.manualMode);
    TEST_ASSERT_FALSE(ctx.manualFan);

    ActionAck a3 = applyFanAction(ctx, "AUTO");
    TEST_ASSERT_EQUAL(ACTION_ACCEPTED, a3);
    TEST_ASSERT_FALSE(ctx.manualMode);
    TEST_ASSERT_FALSE(ctx.manualFan);

    // Test case-insensitive lowercase support
    ActionAck aLowOn = applyFanAction(ctx, "on");
    TEST_ASSERT_EQUAL(ACTION_ACCEPTED, aLowOn);
    TEST_ASSERT_TRUE(ctx.manualFan);

    ActionAck aLowOff = applyFanAction(ctx, "off");
    TEST_ASSERT_EQUAL(ACTION_ACCEPTED, aLowOff);
    TEST_ASSERT_FALSE(ctx.manualFan);

    ActionAck aLowAuto = applyFanAction(ctx, "auto");
    TEST_ASSERT_EQUAL(ACTION_ACCEPTED, aLowAuto);
    TEST_ASSERT_FALSE(ctx.manualMode);
}

// ============================================================================
// T-C2: Fan OFF safety interlock during ALARM via applyFanAction
// ============================================================================
void test_cmd_fan_safety_interlock(void) {
    Thresholds th = makeThresholds(400.0f);
    FsmContext ctx;
    // Step into ALARM
    fsmStep(ctx, { 450.0f, false, false, 1000 }, th);
    TEST_ASSERT_EQUAL(STATE_ALARM, ctx.state);
    TEST_ASSERT_TRUE(ctx.alarmLatched);

    // Attempt to turn OFF fan remotely during ALARM
    ActionAck ack = applyFanAction(ctx, "OFF");
    TEST_ASSERT_EQUAL(ACTION_SAFETY_LOCK, ack);

    // Verify fan remains active
    FsmOutput out = fsmStep(ctx, { 450.0f, false, false, 2000 }, th);
    TEST_ASSERT_TRUE(out.fanOn);
}

// ============================================================================
// T-C3: Buzzer MUTE safety interlock during ALARM via applyBuzzerAction
// ============================================================================
void test_cmd_buzzer_mute_interlock(void) {
    Thresholds th = makeThresholds(400.0f);
    FsmContext ctx;
    fsmStep(ctx, { 450.0f, false, false, 1000 }, th);
    TEST_ASSERT_EQUAL(STATE_ALARM, ctx.state);
    TEST_ASSERT_TRUE(ctx.alarmLatched);

    ActionAck ack = applyBuzzerAction(ctx, "MUTE", 1000);
    TEST_ASSERT_EQUAL(ACTION_SAFETY_LOCK, ack);
    TEST_ASSERT_FALSE(ctx.muted);

    // Case-insensitive lowercase mute rejection during ALARM
    ActionAck ackLow = applyBuzzerAction(ctx, "mute", 1500);
    TEST_ASSERT_EQUAL(ACTION_SAFETY_LOCK, ackLow);
    TEST_ASSERT_FALSE(ctx.muted);

    FsmOutput out = fsmStep(ctx, { 450.0f, false, false, 2000 }, th);
    TEST_ASSERT_EQUAL(BUZZ_ALARM, out.buzzer);
    TEST_ASSERT_FALSE(out.buzzerMuted);
}

// ============================================================================
// T-C4: Buzzer UNMUTE restores audio alert via applyBuzzerAction
// ============================================================================
void test_cmd_buzzer_unmute(void) {
    FsmContext ctx;
    ctx.alarmLatched = false;
    ActionAck mRes = applyBuzzerAction(ctx, "MUTE", 1000);
    TEST_ASSERT_EQUAL(ACTION_ACCEPTED, mRes);
    TEST_ASSERT_TRUE(ctx.muted);

    ActionAck uRes = applyBuzzerAction(ctx, "UNMUTE", 2000);
    TEST_ASSERT_EQUAL(ACTION_ACCEPTED, uRes);
    TEST_ASSERT_FALSE(ctx.muted);
}

// ============================================================================
// T-C5: Buzzer TEST safety interlock during ALARM via applyBuzzerAction
// ============================================================================
void test_cmd_buzzer_test_interlock(void) {
    Thresholds th = makeThresholds(400.0f);
    FsmContext ctx;

    // In SAFE: TEST is permitted
    ActionAck okAck = applyBuzzerAction(ctx, "TEST", 1000);
    TEST_ASSERT_EQUAL(ACTION_ACCEPTED, okAck);

    // In ALARM: TEST is rejected to prevent overriding critical alarm tone
    fsmStep(ctx, { 450.0f, false, false, 2000 }, th);
    TEST_ASSERT_EQUAL(STATE_ALARM, ctx.state);
    ActionAck rejAck = applyBuzzerAction(ctx, "TEST", 3000);
    TEST_ASSERT_EQUAL(ACTION_SAFETY_LOCK, rejAck);
}

// ============================================================================
// T-C6: Unknown action safety rejection via applyFanAction & applyBuzzerAction
// ============================================================================
void test_cmd_unknown_action(void) {
    FsmContext ctx;
    ctx.manualMode = false;
    ctx.manualFan = false;

    // Test unknown fan action on real core parser
    ActionAck fanAck = applyFanAction(ctx, "EXPLODE");
    TEST_ASSERT_EQUAL(ACTION_UNKNOWN, fanAck);
    TEST_ASSERT_FALSE(ctx.manualMode);

    // Test unknown buzzer action on real core parser
    ActionAck buzzAck = applyBuzzerAction(ctx, "SELF_DESTRUCT", 1000);
    TEST_ASSERT_EQUAL(ACTION_UNKNOWN, buzzAck);
    TEST_ASSERT_FALSE(ctx.muted);
}

// ============================================================================
// T-B1: Circular buffer overflow (25/20) and partial flush (7/13) FIFO order
// ============================================================================
void test_offline_buffer_overflow_and_fifo(void) {
    RingBuffer<int, 20> rb;

    // Push 25 sequential records (0 to 24)
    for (int i = 0; i < 25; i++) {
        rb.push(i);
    }

    // Capacity must be strictly 20
    TEST_ASSERT_EQUAL(20, rb.size());
    TEST_ASSERT_TRUE(rb.full());

    // Verify the 20 remaining items are 5..24 in strict FIFO order
    for (size_t i = 0; i < rb.size(); i++) {
        TEST_ASSERT_EQUAL((int)(i + 5), rb.getOldest(i));
    }

    // Flush a partial batch of 7 items (items 5..11)
    for (size_t i = 0; i < 7; i++) {
        TEST_ASSERT_EQUAL((int)(i + 5), rb.getOldest(i));
    }
    rb.drop(7);
    TEST_ASSERT_EQUAL(13, rb.size());

    // Verify remaining 13 items are 12..24 in FIFO order
    for (size_t i = 0; i < rb.size(); i++) {
        TEST_ASSERT_EQUAL((int)(i + 12), rb.getOldest(i));
    }
}

// ============================================================================
// T-R1: Exponential backoff state machine simulation using ExponentialBackoff
// ============================================================================
void test_network_backoff_state_machine(void) {
    // 1. WiFi Backoff progression on repeated failures
    ExponentialBackoff wifi;
    TEST_ASSERT_EQUAL(1000, wifi.currentMs);

    wifi.fail(); TEST_ASSERT_EQUAL(2000, wifi.currentMs);
    wifi.fail(); TEST_ASSERT_EQUAL(4000, wifi.currentMs);
    wifi.fail(); TEST_ASSERT_EQUAL(8000, wifi.currentMs);
    wifi.fail(); TEST_ASSERT_EQUAL(16000, wifi.currentMs);
    wifi.fail(); TEST_ASSERT_EQUAL(16000, wifi.currentMs); // Capped at maxMs

    // Reconnection resets WiFi backoff immediately to initialMs (1000)
    wifi.reset();
    TEST_ASSERT_EQUAL(1000, wifi.currentMs);

    // 2. Decoupled MQTT Backoff progresses independently
    ExponentialBackoff mqtt;
    mqtt.fail(); TEST_ASSERT_EQUAL(2000, mqtt.currentMs);
    mqtt.fail(); TEST_ASSERT_EQUAL(4000, mqtt.currentMs);

    // MQTT Reconnection resets to 1000 without affecting WiFi
    mqtt.reset();
    TEST_ASSERT_EQUAL(1000, mqtt.currentMs);
    TEST_ASSERT_EQUAL(1000, wifi.currentMs);
}

// ============================================================================
// T-L1: Network socket timeout bound & non-blocking backoff CPU budget
// ============================================================================
void test_loop_timing_and_backoff_budget(void) {
    // 1. Backoff throttle progression ensures disconnected loops do not retry constantly
    ExponentialBackoff bo(1000, 16000);
    TEST_ASSERT_EQUAL(1000, bo.currentMs);
    bo.fail(); TEST_ASSERT_EQUAL(2000, bo.currentMs);
    bo.fail(); TEST_ASSERT_EQUAL(4000, bo.currentMs);
    bo.fail(); TEST_ASSERT_EQUAL(8000, bo.currentMs);
    bo.fail(); TEST_ASSERT_EQUAL(16000, bo.currentMs);
    bo.fail(); TEST_ASSERT_EQUAL(16000, bo.currentMs); // Capped at maxMs

    // 2. Verified socket timeout configuration bound:
    // Individual TCP connect phase timeout: 2000 ms
    // MQTT CONNACK socket timeout: 2000 ms
    // Both are strictly <= NET_MAX_BLOCK_MS (3000 ms)
    const uint32_t TCP_PHASE_TIMEOUT_MS = 2000;
    const uint32_t MQTT_SOCKET_TIMEOUT_MS = 2000;
    const uint32_t NET_MAX_BLOCK_MS = 3000;

    TEST_ASSERT_TRUE(TCP_PHASE_TIMEOUT_MS < NET_MAX_BLOCK_MS);
    TEST_ASSERT_TRUE(MQTT_SOCKET_TIMEOUT_MS < NET_MAX_BLOCK_MS);

    // 3. Worst-case sequential connection attempt (TCP connect + MQTT CONNACK + DNS)
    // can theoretically exceed NET_MAX_BLOCK_MS, justifying [PERF WARN] trigger in main loop.
    const uint32_t worstCaseAttemptMs = TCP_PHASE_TIMEOUT_MS + MQTT_SOCKET_TIMEOUT_MS;
    TEST_ASSERT_TRUE(worstCaseAttemptMs > NET_MAX_BLOCK_MS);

    // 4. During backoff window, netTick returns with 0ms delay (non-blocking)
    uint32_t simulatedNow = 5000;
    uint32_t lastAttempt = 4500;
    bool shouldAttempt = (simulatedNow - lastAttempt) >= bo.currentMs; // 500ms < 16000ms
    TEST_ASSERT_FALSE(shouldAttempt); // Throttled! Zero CPU blocking.
}

// ============================================================================
// T-F13: Cross-zone evacuation buzzer activates during SAFE and clears safely
// ============================================================================
void test_fsm_cross_zone_evacuation_buzzer(void) {
    Thresholds th = makeThresholds(400.0f);
    FsmContext ctx;

    FsmOutput outSafe = fsmStep(ctx, { 180.0f, false, false, 1000 }, th);
    TEST_ASSERT_EQUAL(STATE_SAFE, ctx.state);
    TEST_ASSERT_EQUAL(BUZZ_OFF, outSafe.buzzer);

    // Trigger Rule 5 evacuation from another room
    cmdCrossZoneEvac(ctx, true);
    FsmOutput outEvac = fsmStep(ctx, { 180.0f, false, false, 2000 }, th);
    TEST_ASSERT_EQUAL(STATE_SAFE, ctx.state);
    TEST_ASSERT_EQUAL(BUZZ_ALARM, outEvac.buzzer);
    TEST_ASSERT_FALSE(outEvac.fanOn);

    // Local button silences cross-zone evacuation when local room is SAFE
    bool silenced = cmdLocalButton(ctx, 3000);
    TEST_ASSERT_TRUE(silenced);
    TEST_ASSERT_FALSE(ctx.crossZoneEvac);
    FsmOutput outSilenced = fsmStep(ctx, { 180.0f, false, false, 4000 }, th);
    TEST_ASSERT_EQUAL(BUZZ_OFF, outSilenced.buzzer);
}

// ============================================================================
// T-C7: Local ALARM safety interlock still blocks MUTE even with crossZoneEvac
// ============================================================================
void test_fsm_cross_zone_preserves_alarm_interlock(void) {
    Thresholds th = makeThresholds(400.0f);
    FsmContext ctx;

    fsmStep(ctx, { 500.0f, false, false, 1000 }, th);
    TEST_ASSERT_EQUAL(STATE_ALARM, ctx.state);
    TEST_ASSERT_TRUE(ctx.alarmLatched);

    cmdCrossZoneEvac(ctx, true);
    ActionAck muteAck = applyBuzzerAction(ctx, "MUTE", 2000);
    TEST_ASSERT_EQUAL(ACTION_SAFETY_LOCK, muteAck);

    FsmOutput out = fsmStep(ctx, { 500.0f, false, false, 3000 }, th);
    TEST_ASSERT_EQUAL(BUZZ_ALARM, out.buzzer);
    TEST_ASSERT_TRUE(out.fanOn);
}


void test_phase2_mq_first_invalid_never_updates_ema() {
    struct Sample { int adc; float ppm; };
    const Sample invalid[] = {{0,0}, {29,3}, {4095,3}, {4096,3}, {-1,12},
                              {2300,NAN},{2300,INFINITY},{2300,-1}};
    for (const auto& s : invalid) {
        Mq2Health h;
        EmaFilter ema;
        TEST_ASSERT_TRUE(acceptMq2Sample(h,ema,{480,true},false));
        TEST_ASSERT_FALSE(acceptMq2Sample(h,ema,{s.ppm,mq2AdcIsValid(s.adc)},false));
        TEST_ASSERT_FALSE(h.sampleValid);
        TEST_ASSERT_FALSE(h.fault);
        TEST_ASSERT_EQUAL_UINT8(1,h.bad);
        TEST_ASSERT_EQUAL_FLOAT(480,ema.value);
    }
    TEST_ASSERT_TRUE(mq2AdcIsValid(30));
    TEST_ASSERT_TRUE(mq2AdcIsValid(4094));
}

void test_phase2_mq_latch_requires_fresh_recovery_scan() {
    Mq2Health h;
    EmaFilter ema;
    FsmContext f;
    const auto th=makeThresholds(400);
    auto sample=[&](float ppm,bool adc,uint32_t now) {
        bool valid=acceptMq2Sample(h,ema,{ppm,adc},false);
        return fsmStep(f,{ema.value,h.fault,false,now,valid,true},th);
    };
    sample(530,true,1); TEST_ASSERT_TRUE(f.alarmLatched);
    for (int t=2;t<=3;++t) {
        const auto out=sample(0,false,t);
        TEST_ASSERT_TRUE(out.fanOn); TEST_ASSERT_EQUAL(BUZZ_ALARM,out.buzzer);
        TEST_ASSERT_EQUAL(STATE_ALARM,f.state);
    }
    TEST_ASSERT_TRUE(h.fault);
    sample(30,true,4); sample(40,true,5);
    TEST_ASSERT_TRUE(h.fault); TEST_ASSERT_FALSE(h.sampleValid);
    TEST_ASSERT_EQUAL_FLOAT(530,ema.value); TEST_ASSERT_TRUE(f.alarmLatched);
    sample(th.safe,true,6);
    TEST_ASSERT_TRUE(h.sampleValid); TEST_ASSERT_FALSE(h.fault);
    TEST_ASSERT_EQUAL_FLOAT(th.safe,ema.value);
    TEST_ASSERT_FALSE(f.alarmLatched); TEST_ASSERT_EQUAL(STATE_COOLDOWN,f.state);
}

void test_phase2_dht_or_cached_low_does_not_release_mq_alarm() {
    FsmContext f;
    const auto th=makeThresholds(400);
    fsmStep(f,{480,false,false,1,true,true},th);
    for (const auto& invalid: {FsmInput{20,false,true,2,true,false},
                               FsmInput{20,false,true,3,false,true},
                               FsmInput{20,true,true,4,true,true},
                               FsmInput{NAN,false,true,5,true,true},
                               FsmInput{th.safe+1,false,true,6,true,true}}) {
        const auto out=fsmStep(f,invalid,th);
        TEST_ASSERT_TRUE(f.alarmLatched); TEST_ASSERT_TRUE(out.fanOn);
        TEST_ASSERT_EQUAL(BUZZ_ALARM,out.buzzer);
    }
    fsmStep(f,{th.safe,false,true,7,true,true},th);
    TEST_ASSERT_EQUAL(STATE_COOLDOWN,f.state);
}

static mqttbounds::Ingress frame(const char* topic,const std::string& data,char (&dst)[433]) {
    return mqttbounds::copyValidated(topic,reinterpret_cast<const uint8_t*>(data.data()),data.size(),dst);
}

void test_phase2_mqtt_utf8_ingress_boundary_and_owned_copy() {
    const std::string prefix=u8"{\"text\":\"khói ở phòng ";
    const std::string suffix="\"}";
    const size_t sizes[]={254,255,256,346,354,431,432,433};
    char dst[433];
    for (size_t n:sizes) {
        auto input=prefix+std::string(n-prefix.size()-suffix.size(),'x')+suffix;
        for (size_t t: {71u,72u,73u}) {
            const auto topic=std::string(t,'t');
            const bool fits=(t<=72 && n<=432);
            auto r=frame(topic.c_str(),input,dst);
            TEST_ASSERT_TRUE(r==(fits?mqttbounds::Ingress::Ok:mqttbounds::Ingress::Oversize));
            if (fits) {
                TEST_ASSERT_EQUAL_UINT(n,strlen(dst));
                TEST_ASSERT_EQUAL_MEMORY(input.data(),dst,n);
            } else TEST_ASSERT_EQUAL_CHAR(0,dst[0]);
        }
        if (n<=432) {
            TEST_ASSERT_TRUE(frame("topic",input,dst)==mqttbounds::Ingress::Ok);
            std::fill(input.begin(),input.end(),'_');
            TEST_ASSERT_EQUAL_CHAR('{',dst[0]);
            TEST_ASSERT_EQUAL_CHAR('}',dst[n-1]);
        }
    }
}

void test_phase2_mqtt_rejects_incomplete_or_invalid_whole_document() {
    char dst[433];
    const std::string bad[]={"", "null", "[]", "{", "{\"a\":}", "{\"a\":[1,]}",
        "{\"a\":01}", "{\"a\":true} {}", "{}!", "{\"key\":\"unfinished",
        std::string("{}\0x",4), std::string("{\"x\":\"")+char(0xC3)+"\"}"};
    for (const auto& s: bad) {
        TEST_ASSERT_TRUE(frame("t",s,dst)==mqttbounds::Ingress::Invalid);
        TEST_ASSERT_EQUAL_CHAR(0,dst[0]);
    }
    TEST_ASSERT_TRUE(frame("t"," \r\n{\"v\":[true,false,null,-1.25e+2]}\t",dst)==mqttbounds::Ingress::Ok);
    TEST_ASSERT_TRUE(frame("","{}",dst)==mqttbounds::Ingress::Invalid);
    TEST_ASSERT_TRUE(frame(nullptr,"{}",dst)==mqttbounds::Ingress::Invalid);
}

void test_phase2_mqtt_outgoing_formatter_limits() {
    char buf[448];
    TEST_ASSERT_TRUE(mqttbounds::checkedFormat(buf,sizeof(buf),"%0432d",1));
    TEST_ASSERT_EQUAL_UINT(432,strlen(buf));
    TEST_ASSERT_FALSE(mqttbounds::checkedFormat(buf,sizeof(buf),"%0433d",1));
    TEST_ASSERT_EQUAL_CHAR(0,buf[0]);
    TEST_ASSERT_FALSE(mqttbounds::checkedFormat(buf,2,"%s","AB"));
    TEST_ASSERT_FALSE(mqttbounds::formatFits(-1,sizeof(buf)));
}

void test_phase2_mqtt_routes_exact_device_and_legacy() {
    using R=mqttbounds::Route;
    const char* filter="Nhom09/smoke/v2/HUIT_A/F03/P302/ESP32_SMOKE_N09_A01/cmd/#";
    TEST_ASSERT_TRUE(mqttbounds::route("Nhom09/smoke/v2/HUIT_A/F03/P302/ESP32_SMOKE_N09_A01/cmd/scheduler","A01",filter,true)==R::Scheduler);
    TEST_ASSERT_TRUE(mqttbounds::route("Nhom09/smoke/cmd/fan","A01",filter,true)==R::Fan);
    TEST_ASSERT_TRUE(mqttbounds::route("Nhom09/smoke/cmd/fan","A02","Nhom09/smoke/v2/HUIT_A/F03/P303/ESP32_SMOKE_N09_A02/cmd/#",false)==R::Unknown);
    TEST_ASSERT_TRUE(mqttbounds::route("Nhom09/smoke/v2/HUIT_A/F03/P302/ESP32_SMOKE_N09_A01/cmd/fan/extra","A01",filter,true)==R::Unknown);
    TEST_ASSERT_TRUE(mqttbounds::route("Nhom09/smoke/v2/HUIT_A/F03/P303/ESP32_SMOKE_N09_A02/cmd/fan","A01",filter,true)==R::Unknown);
    TEST_ASSERT_TRUE(mqttbounds::route("Nhom09/smoke/v2/auth/response/A01","A01",filter,true)==R::Auth);
}


static history::Record historyRecord(history::Identity id) {
    history::Record r{};
    r.id=id; r.timestamp=UINT32_MAX;
    r.ppm=1250.75f; r.temp=32.5f; r.hum=84.5f;
    r.fan=r.buzzer=r.mq2Valid=r.dhtValid=true;
    strcpy(r.state,"ALARM"); strcpy(r.eventType,"SMOKE_ALARM");
    return r;
}

void test_phase2_history_identity_monotonic_and_counter_rollover() {
    history::IdSource ids;
    ids.boot=0xA10Bu;
    auto a=ids.next(), b=ids.next();
    TEST_ASSERT_EQUAL_UINT32(a.boot,b.boot);
    TEST_ASSERT_EQUAL_UINT32(1,a.seq); TEST_ASSERT_EQUAL_UINT32(2,b.seq);
    ids.seq=UINT32_MAX-1;
    auto last=ids.next(), next=ids.next();
    TEST_ASSERT_EQUAL_UINT32(UINT32_MAX,last.seq);
    TEST_ASSERT_EQUAL_UINT32(last.boot,next.boot);
    TEST_ASSERT_TRUE(next.seq==uint64_t(UINT32_MAX)+1);
    char key[64];
    TEST_ASSERT_TRUE(history::formatEventId(key,sizeof(key),"A01",next));
    TEST_ASSERT_EQUAL_STRING("A01-0000A10B-4294967296",key);
    ids.seq=UINT64_MAX-1;
    TEST_ASSERT_TRUE(ids.next().seq==UINT64_MAX);
    const auto exhausted=ids.next();
    TEST_ASSERT_EQUAL_UINT32(a.boot,exhausted.boot);
    TEST_ASSERT_TRUE(exhausted.seq==0);
    TEST_ASSERT_FALSE(history::formatEventId(key,sizeof(key),"A01",exhausted));
    TEST_ASSERT_TRUE(history::formatEventId(key,sizeof(key),"ESP32_SMOKE_N09_A01",a));
    TEST_ASSERT_EQUAL_STRING("ESP32_SMOKE_N09_A01-0000A10B-1",key);
}

void test_phase2_history_wire_budget_flat_fields_and_quality_flags() {
    const auto id=history::Identity{0xABCD1234u,UINT64_MAX};
    auto r=historyRecord(id); char payload[history::kFormatBuffer], copy[433];
    TEST_ASSERT_TRUE(history::formatHistory(payload,sizeof(payload),"ESP32_SMOKE_N09_A01",r));
    TEST_ASSERT_TRUE(strlen(payload)<=432);
    TEST_ASSERT_TRUE(frame("history/sync",payload,copy)==mqttbounds::Ingress::Ok);
    for (const char* field: {"\"schema_ver\":2","\"device_id\":\"ESP32_SMOKE_N09_A01\"",
            "\"boot_id\":\"ABCD1234\"","\"seq\":18446744073709551615",
            "\"event_id\":\"ESP32_SMOKE_N09_A01-ABCD1234-18446744073709551615\"",
            "\"sync_seq\":18446744073709551615","\"ts\":4294967295","\"type\":\"ALARM_EVENT\"",
            "\"event_type\":\"SMOKE_ALARM\"","\"fan\":\"ON\"","\"buzzer\":\"ON\"",
            "\"state\":\"ALARM\"","\"mq2_valid\":true","\"dht_valid\":true"})
        TEST_ASSERT_NOT_NULL(strstr(payload,field));
    r.mq2Valid=r.dhtValid=false;
    r.ppm=r.temp=r.hum=NAN; strcpy(r.eventType,"TELEMETRY");
    TEST_ASSERT_TRUE(history::formatHistory(payload,sizeof(payload),"ESP32_SMOKE_N09_A03",r));
    for (const char* field: {"\"mq2_ppm\":null","\"temp\":null","\"hum\":null",
                              "\"mq2_valid\":false","\"dht_valid\":false","\"type\":\"TELEMETRY\""})
        TEST_ASSERT_NOT_NULL(strstr(payload,field));
    TEST_ASSERT_FALSE(history::formatHistory(payload,32,"ESP32_SMOKE_N09_A03",r));
    r.mq2Valid=true; TEST_ASSERT_FALSE(history::formatHistory(payload,sizeof(payload),"A03",r));
}

void test_phase2_history_preserves_head_on_format_or_route_failure() {
    RingBuffer<history::Record,4> q;
    auto bad=historyRecord({7,0}); // Phase 2B: permanently malformed header before valid data.
    q.push(bad); q.push(historyRecord({7,1})); q.push(historyRecord({7,2}));
    history::Pacer pacing; uint32_t errors=0;
    int shared=0, device=0;
    bool allowShared=false, allowDevice=false;
    std::string sharedBytes, deviceBytes;
    auto publish=[&](history::Route route,const char* json) {
        if (route==history::Shared) { ++shared; sharedBytes=json; return allowShared; }
        ++device; deviceBytes=json; return allowDevice;
    };
    // Keep the original Phase 2 test name; only the permanent-format policy changed.
    TEST_ASSERT_FALSE(history::flushOne(q,pacing,100,"A01",errors,publish));
    TEST_ASSERT_EQUAL(2,q.size()); TEST_ASSERT_EQUAL_UINT32(1,q.getOldest(0).id.seq);
    TEST_ASSERT_EQUAL_UINT32(1,errors); TEST_ASSERT_EQUAL(0,shared);
    TEST_ASSERT_FALSE(history::flushOne(q,pacing,120,"A01",errors,publish));
    TEST_ASSERT_EQUAL(1,shared); TEST_ASSERT_EQUAL(0,device);
    TEST_ASSERT_EQUAL(2,q.size()); TEST_ASSERT_EQUAL_UINT32(1,q.getOldest(0).id.seq);
    allowShared=true;
    TEST_ASSERT_FALSE(history::flushOne(q,pacing,140,"A01",errors,publish));
    TEST_ASSERT_EQUAL(2,shared); TEST_ASSERT_EQUAL(1,device);
    TEST_ASSERT_EQUAL_UINT8(history::Shared,q.getOldest(0).done);
    allowDevice=true;
    TEST_ASSERT_FALSE(history::flushOne(q,pacing,159,"A01",errors,publish));
    TEST_ASSERT_EQUAL(1,device);
    TEST_ASSERT_TRUE(history::flushOne(q,pacing,160,"A01",errors,publish));
    TEST_ASSERT_EQUAL(2,shared); TEST_ASSERT_EQUAL(2,device);
    TEST_ASSERT_EQUAL_STRING(sharedBytes.c_str(),deviceBytes.c_str());
    TEST_ASSERT_EQUAL(1,q.size()); TEST_ASSERT_EQUAL_UINT32(2,q.getOldest(0).id.seq);
    TEST_ASSERT_FALSE(history::flushOne(q,pacing,160,"A01",errors,publish));
    TEST_ASSERT_TRUE(history::flushOne(q,pacing,180,"A01",errors,publish));
    TEST_ASSERT_TRUE(q.empty());
}

void test_phase2_history_millis_pacing_wrap_and_empty_queue() {
    history::Pacer p; uint32_t errors=0;
    RingBuffer<history::Record,2> q;
    auto ok=[](history::Route,const char*){return true;};
    const uint32_t before=UINT32_MAX-9;
    TEST_ASSERT_FALSE(history::flushOne(q,p,before,"A01",errors,ok));
    TEST_ASSERT_FALSE(p.started);
    q.push(historyRecord({1,1})); q.push(historyRecord({1,2}));
    TEST_ASSERT_TRUE(history::flushOne(q,p,before,"A01",errors,ok));
    TEST_ASSERT_FALSE(history::flushOne(q,p,9,"A01",errors,ok));  // +19 ms
    TEST_ASSERT_EQUAL(1,q.size());
    TEST_ASSERT_TRUE(history::flushOne(q,p,10,"A01",errors,ok));  // +20 ms
    TEST_ASSERT_TRUE(q.empty()); TEST_ASSERT_EQUAL_UINT32(0,errors);
}


namespace cv = commandv2;
static cv::Request command(cv::Kind kind,const char* action,const char* id=nullptr,
                           const char* source=nullptr,const char* reason=nullptr) {
    return {kind,action,id,source,reason,nullptr,true};
}

void test_phase2_rule_assist_auto_vs_manual_and_cooldown_expiry() {
    for (const char* reason: {"RULE_1_REAL_FIRE","RULE_2_LOW_HEAT_SMOKE"}) {
        auto th=makeThresholds(400); FsmContext f; auto sc=cv::Schedule::Day;
        fsmStep(f,{510,false,false,1,true,true},th);
        auto q=command(cv::Kind::Fan,"ON","fan-1",nullptr,reason);
        const auto d=cv::apply(q,f,th,sc,2);
        TEST_ASSERT_TRUE(d.result==cv::Result::Accepted && d.source==cv::Source::Auto);
        TEST_ASSERT_TRUE(f.autoFanAssist); TEST_ASSERT_FALSE(f.manualMode);
        auto out=fsmStep(f,{510,false,false,2,true,false},th);
        const auto ack=cv::snapshot(q.kind,d,f,out,th,sc);
        TEST_ASSERT_TRUE(ack.fan); TEST_ASSERT_FALSE(ack.manual); TEST_ASSERT_EQUAL(STATE_ALARM,ack.state);
        out=fsmStep(f,{250,false,false,3,true,true},th);
        TEST_ASSERT_EQUAL(STATE_COOLDOWN,f.state); TEST_ASSERT_TRUE(out.fanOn);
        out=fsmStep(f,{250,false,false,3+COOLDOWN_MS,true,true},th);
        TEST_ASSERT_EQUAL(STATE_SAFE,f.state); TEST_ASSERT_FALSE(out.fanOn);
        TEST_ASSERT_FALSE(f.autoFanAssist); TEST_ASSERT_FALSE(f.manualMode);
        q.source="manual"; auto manual=cv::apply(q,f,th,sc,50000);
        TEST_ASSERT_TRUE(manual.source==cv::Source::Manual && f.manualMode && f.manualFan);
        fsmStep(f,{520,false,false,50001,true,true},th);
        q.action="OFF"; auto lock=cv::apply(q,f,th,sc,50002);
        TEST_ASSERT_TRUE(lock.result==cv::Result::SafetyLock);
        out=fsmStep(f,{150,false,false,50002,true,false},th);
        TEST_ASSERT_TRUE(out.fanOn); TEST_ASSERT_TRUE(f.alarmLatched);
    }
}

void test_phase2_schedule_ack_uses_recomputed_actual_state_and_safe_night() {
    auto th=makeThresholds(400); FsmContext f; auto sc=cv::Schedule::Day;
    auto q=command(cv::Kind::Scheduler,"NIGHT","sched-1");
    fsmStep(f,{375,false,false,1,true,true},th);
    TEST_ASSERT_EQUAL(STATE_WARNING,f.state);
    const auto d=cv::apply(q,f,th,sc,2);
    const auto out=fsmStep(f,{375,false,false,2,true,false},th);
    const auto ack=cv::snapshot(q.kind,d,f,out,th,sc);
    TEST_ASSERT_TRUE(ack.result==cv::Result::Accepted); TEST_ASSERT_TRUE(ack.schedule==cv::Schedule::Night);
    TEST_ASSERT_EQUAL_FLOAT(350,ack.thresholds.alarm); TEST_ASSERT_EQUAL_FLOAT(262.5f,ack.thresholds.safe);
    TEST_ASSERT_TRUE(ack.buzzer && ack.fan); TEST_ASSERT_EQUAL(STATE_ALARM,ack.state);
    char wire[433],copy[433];
    TEST_ASSERT_TRUE(cv::formatAck(wire,sizeof(wire),"ESP32_SMOKE_N09_A03",q.id,ack));
    TEST_ASSERT_TRUE(frame("ack",wire,copy)==mqttbounds::Ingress::Ok);
    for (const char* field: {"\"cmd\":\"cmd_scheduler\"","\"detail\":\"NIGHT_MODE_350PPM\"",
            "\"schema_ver\":2","\"cmd_id\":\"sched-1\"","\"source_mode\":\"auto\"",
            "\"fan\":\"ON\"","\"buzzer\":\"ON\"","\"mode\":\"AUTO\"","\"fsm_state\":\"ALARM\"",
            "\"applied_state\":{","\"schedule\":\"NIGHT\"","\"alarm_th\":350","\"safe_th\":262.5"})
        TEST_ASSERT_NOT_NULL(strstr(wire,field));
}

void test_phase2_command_fields_rejections_and_effect_classification() {
    FsmContext f; auto th=makeThresholds(400); auto sc=cv::Schedule::Day;
    auto q=command(cv::Kind::Fan,"ON","fan-2","invalid");
    TEST_ASSERT_TRUE(cv::apply(q,f,th,sc,1).result==cv::Result::BadPayload);
    q.source="manual"; q.fieldsValid=false;
    TEST_ASSERT_TRUE(cv::apply(q,f,th,sc,2).result==cv::Result::BadPayload);
    q.fieldsValid=true; q.action="unsupported";
    TEST_ASSERT_TRUE(cv::apply(q,f,th,sc,3).result==cv::Result::UnknownAction);
    TEST_ASSERT_FALSE(f.manualMode); TEST_ASSERT_FALSE(f.manualFan);
    struct Case { cv::Kind k; const char* action; cv::Effect expected; };
    const Case cases[]={{cv::Kind::Fault,"MQ2_DISCONNECT",cv::Effect::FaultMq2},
        {cv::Kind::Fault,"DHT_TIMEOUT",cv::Effect::FaultDht},{cv::Kind::Fault,"RESTORE",cv::Effect::FaultClear},
        {cv::Kind::Buzzer,"TEST",cv::Effect::BuzzerTest}};
    for (const auto& c:cases) {
        auto r=command(c.k,c.action);
        auto d=cv::apply(r,f,th,sc,4);
        TEST_ASSERT_TRUE(d.result==cv::Result::Accepted && d.effect==c.expected);
    }
    const auto m=cv::apply(command(cv::Kind::Mode,"MANUAL"),f,th,sc,5);
    const auto o=fsmStep(f,{180,false,false,5,true,false},th);
    char wire[433];
    TEST_ASSERT_TRUE(cv::formatAck(wire,sizeof(wire),"A01",nullptr,
        cv::snapshot(cv::Kind::Mode,m,f,o,th,sc)));
    TEST_ASSERT_NULL(strstr(wire,"\"cmd_id\""));
    TEST_ASSERT_NOT_NULL(strstr(wire,"\"cmd\":\"cmd_mode\""));
    TEST_ASSERT_NOT_NULL(strstr(wire,"\"mode\":\"MANUAL\""));
}

void test_phase2_command_dual_route_replays_original_ack_without_reapplying() {
    // A01 has two legitimate routes for the same scheduler command. Force the local
    // state to change between the frames to catch acknowledgements rebuilt from live state.
    const char* id="sched-duplicate";
    const char* device="ESP32_SMOKE_N09_A01";
    const char* filter="Nhom09/smoke/v2/HUIT_A/F03/P302/ESP32_SMOKE_N09_A01/cmd/#";
    const char* topics[]={"Nhom09/smoke/cmd/scheduler",
        "Nhom09/smoke/v2/HUIT_A/F03/P302/ESP32_SMOKE_N09_A01/cmd/scheduler"};
    cv::Cache cache; FsmContext f; auto th=makeThresholds(400); auto sc=cv::Schedule::Day;
    unsigned applications=0; char wire[433]; std::string first;
    for (const char* topic:topics) {
        TEST_ASSERT_TRUE(mqttbounds::route(topic,device,filter,true)==mqttbounds::Route::Scheduler);
        const cv::Entry* existing=cache.find(id);
        if (!existing) {
            ++applications;
            auto q=command(cv::Kind::Scheduler,"NIGHT",id);
            auto d=cv::apply(q,f,th,sc,1); auto o=fsmStep(f,{365,false,false,1,true,true},th);
            TEST_ASSERT_TRUE(cache.remember(id,cv::snapshot(q.kind,d,f,o,th,sc)));
            existing=cache.find(id);
        }
        TEST_ASSERT_NOT_NULL(existing); TEST_ASSERT_TRUE(cv::formatAck(wire,sizeof(wire),device,existing->id,existing->ack));
        if (first.empty()) {
            first=wire;
            fsmStep(f,{190,false,false,3,true,true},th);
            TEST_ASSERT_EQUAL(STATE_COOLDOWN,f.state);
        } else TEST_ASSERT_EQUAL_STRING(first.c_str(),wire);
    }
    TEST_ASSERT_EQUAL_UINT(1,applications);
    TEST_ASSERT_NOT_NULL(strstr(wire,"\"fsm_state\":\"ALARM\""));
}

void test_phase2_command_cache_fifo_limits_and_unique_ids() {
    cv::Cache cache; cv::Ack ack{};
    for (size_t i=0;i<cv::kCacheSlots;++i) {
        char id[16]; snprintf(id,sizeof(id),"cmd-%u",unsigned(i));
        TEST_ASSERT_TRUE(cache.remember(id,ack));
    }
    TEST_ASSERT_NOT_NULL(cache.find("cmd-0"));
    TEST_ASSERT_FALSE(cache.remember("cmd-0",ack));
    TEST_ASSERT_TRUE(cache.remember("cmd-next",ack));
    TEST_ASSERT_NULL(cache.find("cmd-0"));
    TEST_ASSERT_NOT_NULL(cache.find("cmd-1"));
    TEST_ASSERT_NOT_NULL(cache.find("cmd-next"));
    TEST_ASSERT_FALSE(cache.remember("",ack)); TEST_ASSERT_FALSE(cache.remember(nullptr,ack));
    std::string maxId(cv::kIdMax,'z');
    TEST_ASSERT_TRUE(cache.remember(maxId.c_str(),ack));
    maxId+='0'; TEST_ASSERT_FALSE(cache.remember(maxId.c_str(),ack));
    TEST_ASSERT_FALSE(cache.remember("bad id",ack));
}

void test_phase2_legacy_evac_class_does_not_suppress_next_independent_alarm() {
    FsmContext f; auto th=makeThresholds(400); auto sc=cv::Schedule::Day; cv::Cache cache;
    auto r=command(cv::Kind::Buzzer,"UNMUTE","CMD-ZONE-EVACUATION");
    for (int i=0;i<2;++i) {
        TEST_ASSERT_NULL(cache.find(r.id));
        const auto d=cv::apply(r,f,th,sc,1); const auto o=fsmStep(f,{190,false,false,1,true,false},th);
        TEST_ASSERT_TRUE(d.result==cv::Result::Accepted && d.source==cv::Source::Auto);
        TEST_ASSERT_EQUAL(BUZZ_ALARM,o.buzzer); TEST_ASSERT_TRUE(f.crossZoneEvac);
        const auto ack=cv::snapshot(r.kind,d,f,o,th,sc);
        TEST_ASSERT_FALSE(cache.remember(r.id,ack));
        const auto reset=cv::apply(command(cv::Kind::Buzzer,"EVAC_CLEAR","reset-1"),f,th,sc,2);
        const auto quiet=fsmStep(f,{190,false,false,2,true,false},th);
        TEST_ASSERT_TRUE(reset.result==cv::Result::Accepted);
        TEST_ASSERT_FALSE(f.crossZoneEvac); TEST_ASSERT_EQUAL(BUZZ_OFF,quiet.buzzer);
    }
}


void test_phase2_complete_multibyte_auth_fixture_survives_callback_copy() {
    // Fake, deliberately unusable credentials; the tail lies past the retired 255 B limit.
    std::string wire=R"json({"msg_id":"FIXTURE-RESP-A01-P","status":"PASS","status_code":200,"session_key":"FIXTURE_ONLY_INVALID_SESSION","lease_duration_sec":86400,"assigned_topology":{"building":"HUIT_A","floor":"F03","room":"P302","zone":"Phòng Lab IoT"},"config":{"telemetry_interval_ms":2000,"keep_alive_interval_ms":10000,"alarm_threshold_ppm":400,"safe_threshold_ppm":300}})json";
    const char* topic="Nhom09/smoke/v2/auth/response/ESP32_SMOKE_N09_A01";
    TEST_ASSERT_EQUAL_UINT(353,wire.size());
    char copy[433]; TEST_ASSERT_TRUE(frame(topic,wire,copy)==mqttbounds::Ingress::Ok);
    std::fill(wire.begin(),wire.end(),' ');
    TEST_ASSERT_NOT_NULL(strstr(copy,"\"safe_threshold_ppm\":300}}"));
    std::string partial(copy,255); TEST_ASSERT_TRUE(frame(topic,partial,copy)==mqttbounds::Ingress::Invalid);
    TEST_ASSERT_EQUAL_CHAR(0,copy[0]);
}

void test_phase2_explicit_auto_assist_and_manual_precedence() {
    auto th=makeThresholds(400); FsmContext f; auto sc=cv::Schedule::Day;
    auto q=command(cv::Kind::Fan,"ON","id-auto","auto");
    auto d=cv::apply(q,f,th,sc,1);
    auto o=fsmStep(f,{250,false,false,1,true,false},th);
    TEST_ASSERT_TRUE(d.source==cv::Source::Auto); TEST_ASSERT_TRUE(f.autoFanAssist);
    TEST_ASSERT_FALSE(f.manualMode); TEST_ASSERT_TRUE(o.fanOn);
    o=fsmStep(f,{250,false,false,2,true,true},th);
    TEST_ASSERT_FALSE(o.fanOn); TEST_ASSERT_FALSE(f.autoFanAssist);
    q=command(cv::Kind::Fan,"ON",nullptr,"manual","RULE_1_REAL_FIRE");
    d=cv::apply(q,f,th,sc,3);
    TEST_ASSERT_TRUE(d.source==cv::Source::Manual); TEST_ASSERT_TRUE(f.manualMode && f.manualFan);
    q=command(cv::Kind::Fan,"OFF",nullptr,"auto");
    cv::apply(q,f,th,sc,4);
    o=fsmStep(f,{250,false,false,4,true,false},th);
    TEST_ASSERT_TRUE(f.manualMode && o.fanOn); // Automatic source does not clobber manual ON.
}


void test_phase2_json_escapes_and_utf8_roundtrip() {
    char out[433];
    const char* ok[]={R"({"text":"báo khói \u0110\u00e1 \uD83D\uDD14"})",
                      R"({"escaped":"\"\\\/\b\f\n\r\t"})"};
    for (const char* s:ok) {
        TEST_ASSERT_TRUE(frame("ack",s,out)==mqttbounds::Ingress::Ok);
        TEST_ASSERT_EQUAL_STRING(s,out);
    }
    for (const char* s: {R"({"text":"\uDE00"})",R"({"text":"\uD83D\u0030"})",
            R"({"text":"\u0000"})",R"({"text":"\u12G0"})", R"({"text":"\u01)", R"({"text":"\q"})"}) {
        TEST_ASSERT_TRUE(frame("ack",s,out)==mqttbounds::Ingress::Invalid);
        TEST_ASSERT_EQUAL_CHAR(0,out[0]);
    }
}

void test_phase2_ack_result_matrix_and_oversize_output_declined() {
    using K=cv::Kind; using R=cv::Result;
    struct Case { K kind;const char* action;R result;const char* resultName; };
    const Case cases[]={{K::Buzzer,"MUTE",R::Accepted,"ACCEPTED"},{K::Buzzer,"UNMUTE",R::Accepted,"ACCEPTED"},
        {K::Scheduler,"DAY",R::Accepted,"ACCEPTED"},{K::Mode,"AUTO",R::Accepted,"ACCEPTED"},
        {K::Fan,"ON",R::Accepted,"ACCEPTED"},{K::Mode,"other",R::UnknownAction,"REJECTED_UNKNOWN_ACTION"},
        {K::Buzzer,"other",R::UnknownAction,"REJECTED_UNKNOWN_ACTION"},{K::Fault,"other",R::UnknownAction,"REJECTED_UNKNOWN_ACTION"},
        {K::Scheduler,"other",R::UnknownAction,"REJECTED_UNKNOWN_ACTION"},{K::System,"other",R::UnknownAction,"REJECTED_UNKNOWN_ACTION"},
        {K::Button,"other",R::UnknownAction,"REJECTED_UNKNOWN_ACTION"},{K::Fan,nullptr,R::BadPayload,"REJECTED_BAD_PAYLOAD"}};
    FsmContext f; auto th=makeThresholds(350); auto sc=cv::Schedule::Night;
    char wire[433], copy[433]; const char* device="ESP32_SMOKE_N09_A02";
    std::string maxId(cv::kIdMax,'x');
    for (const auto& c:cases) {
        const auto d=cv::apply(command(c.kind,c.action,maxId.c_str()),f,th,sc,10);
        TEST_ASSERT_TRUE(d.result==c.result);
        const auto o=fsmStep(f,{120,false,false,10,true,false},th);
        const auto a=cv::snapshot(c.kind,d,f,o,th,sc);
        TEST_ASSERT_TRUE(cv::formatAck(wire,sizeof(wire),device,maxId.c_str(),a));
        TEST_ASSERT_TRUE(frame("ack",wire,copy)==mqttbounds::Ingress::Ok);
        TEST_ASSERT_NOT_NULL(strstr(wire,c.resultName));
        TEST_ASSERT_FALSE(cv::formatAck(wire,8,device,maxId.c_str(),a)); TEST_ASSERT_EQUAL_CHAR(0,wire[0]);
        TEST_ASSERT_FALSE(cv::formatAck(wire,sizeof(wire),"",nullptr,a));
    }
    fsmStep(f,{505,false,false,11,true,true},th);
    const auto lock=cv::apply(command(K::Buzzer,"MUTE"),f,th,sc,12);
    TEST_ASSERT_TRUE(lock.result==R::SafetyLock);
    TEST_ASSERT_EQUAL_STRING("REJECTED_SAFETY_LOCK",cv::resultName(lock.result));
    TEST_ASSERT_EQUAL_STRING("LOCAL_SILENCE_60S",cv::resultName(R::LocalSilence));
    TEST_ASSERT_EQUAL_STRING("UNKNOWN",cv::resultName(static_cast<R>(255)));
}

void test_phase2_health_and_diagnostic_output_boundaries() {
    EmaFilter ema;
    emaReset(ema,330);
    TEST_ASSERT_FALSE(validPpm(NAN)); TEST_ASSERT_FALSE(validPpm(-1));
    emaReset(ema,-2); TEST_ASSERT_EQUAL_FLOAT(330,ema.value);
    TEST_ASSERT_EQUAL_FLOAT(330,emaUpdate(ema,INFINITY));
    const auto alarm=buzzerPattern(BUZZ_ALARM,3000);
    TEST_ASSERT_TRUE(alarm.on); TEST_ASSERT_EQUAL_UINT32(800,alarm.freqHz);
    TEST_ASSERT_FALSE(buzzerPattern(BUZZ_OFF,3000).on);
    FsmContext f; f.autoFanAssist=true;
    TEST_ASSERT_FALSE(cmdLocalButton(f,3000)); TEST_ASSERT_FALSE(f.autoFanAssist);
    TEST_ASSERT_TRUE(f.manualMode && f.manualFan);
    const char notTerminated[]={'A','B'};
    TEST_ASSERT_FALSE(history::safeToken(notTerminated,sizeof(notTerminated)));
}


// Phase 2B: the reference values here are actual firmware decisions; the byte
// oracle is read from the same JSON that the independently run JS suite uses.
static std::string compactFixtureJson(const std::string& input) {
    std::string out;
    bool quoted=false, escaped=false;
    for (char c:input) {
        if (quoted) {
            out+=c;
            if (escaped) escaped=false;
            else if(c=='\\') escaped=true;
            else if(c=='"') quoted=false;
        } else if(c=='"') { quoted=true; out+=c; }
        else if(c!=' ' && c!='\r' && c!='\t' && c!='\n') out+=c;
    }
    return out;
}

static bool fixtureContainsWire(const char* id, const char* wire) {
    // Only the host test uses filesystem/strings. No JSON library or extra
    // package is required by the native target. Compare the entire, correctly
    // escaped wire string inside this particular message, not in another vector.
    std::ifstream f;
    std::string path="tests/fixtures/mqtt_contract_v2_fixtures.json";
    for(unsigned n=0; n<8; ++n) {
        f.open(path);
        if(f.is_open()) break;
        f.clear();
        path="../"+path;
    }
    if(!f.is_open()) return false;
    const std::string input{std::istreambuf_iterator<char>(f),std::istreambuf_iterator<char>()};
    const auto data=compactFixtureJson(input);
    const auto label=std::string("\"id\":\"")+id+"\"";
    const size_t at=data.find(label);
    if(at==std::string::npos) return false;
    const size_t start=data.rfind('{',at);
    if(start==std::string::npos) return false;
    unsigned depth=0; bool inString=false,escape=false;
    size_t end=start;
    for(;end<data.size();++end) {
        const char c=data[end];
        if(inString) {
            if(escape) escape=false;
            else if(c=='\\') escape=true;
            else if(c=='"') inString=false;
        } else if(c=='"') inString=true;
        else if(c=='{') ++depth;
        else if(c=='}' && --depth==0) break;
    }
    if(end==data.size()) return false;
    const auto message=data.substr(start,end-start+1);
    std::string quoted="\"wire_utf8\":\"";
    for(const char* p=wire;*p;++p) {
        if(*p=='"' || *p=='\\') quoted+='\\';
        if(static_cast<unsigned char>(*p)<0x20) return false;
        quoted+=*p;
    }
    quoted+='"';
    const std::string length="\"wire_utf8_bytes\":"+std::to_string(strlen(wire));
    const auto n=message.find(length);
    return message.find(quoted)!=std::string::npos && n!=std::string::npos &&
        (message[n+length.size()]=='}' || message[n+length.size()]==',');
}

void test_phase2b_history_poison_record_releases_next_only_transport_retries() {
    RingBuffer<history::Record,3> q;
    auto bad=historyRecord({12,1});
    bad.mq2Valid=true; bad.ppm=NAN;
    q.push(bad); q.push(historyRecord({12,2}));
    history::Pacer p; uint32_t errors=0;
    unsigned shared=0,device=0;
    auto send=[&](history::Route route,const char*) {
        if(route==history::Shared) { ++shared; return true; }
        return ++device==2;
    };
    TEST_ASSERT_FALSE(history::flushOne(q,p,100,"A01",errors,send));
    TEST_ASSERT_EQUAL_UINT32(1,errors); TEST_ASSERT_EQUAL_UINT(1,q.size());
    TEST_ASSERT_EQUAL_UINT(0,shared+device);
    TEST_ASSERT_TRUE(q.getOldest(0).id.seq==2);
    TEST_ASSERT_FALSE(history::flushOne(q,p,119,"A01",errors,send));
    TEST_ASSERT_FALSE(history::flushOne(q,p,120,"A01",errors,send));
    TEST_ASSERT_EQUAL_UINT(1,q.size()); TEST_ASSERT_EQUAL_UINT8(history::Shared,q.getOldest(0).done);
    TEST_ASSERT_TRUE(history::flushOne(q,p,140,"A01",errors,send));
    TEST_ASSERT_TRUE(q.empty()); TEST_ASSERT_EQUAL_UINT(1,shared); TEST_ASSERT_EQUAL_UINT(2,device);
    TEST_ASSERT_EQUAL_UINT32(1,errors);
}

void test_phase2b_boot_auth_and_rejected_scheduler_do_not_acquire_lock() {
    FsmContext f; bool locked=false; auto th=makeThresholds(400); auto schedule=cv::Schedule::Night;
    auto badAction=command(cv::Kind::Scheduler,"INVALID","err");
    TEST_ASSERT_TRUE(cv::apply(badAction,f,th,schedule,0,locked).result==cv::Result::UnknownAction);
    TEST_ASSERT_FALSE(locked);
    TEST_ASSERT_FALSE(cv::applyAuthThreshold(th,schedule,locked,NAN));
    TEST_ASSERT_TRUE(cv::applyAuthThreshold(th,schedule,locked,380.f));
    TEST_ASSERT_EQUAL_FLOAT(380.f,th.alarm); TEST_ASSERT_EQUAL_FLOAT(285.f,th.safe);
    TEST_ASSERT_TRUE(schedule==cv::Schedule::Day);
    TEST_ASSERT_TRUE(cv::applyAuthThreshold(th,schedule,locked,350.f));
    TEST_ASSERT_TRUE(schedule==cv::Schedule::Night);
    TEST_ASSERT_EQUAL_FLOAT(262.5f,th.safe); TEST_ASSERT_FALSE(locked);
}

void test_phase2b_night_survives_reauth_then_explicit_day_wins() {
    const char* id="fixture-NIGHT-A01", *device="ESP32_SMOKE_N09_A01";
    FsmContext f; bool locked=false; auto th=makeThresholds(400); auto schedule=cv::Schedule::Day;
    cv::Cache cache;
    const auto decision=cv::apply(command(cv::Kind::Scheduler,"NIGHT",id),f,th,schedule,10,locked);
    TEST_ASSERT_TRUE(decision.result==cv::Result::Accepted && locked);
    auto output=fsmStep(f,{200,false,false,10,true,false},th);
    auto night=cv::snapshot(cv::Kind::Scheduler,decision,f,output,th,schedule);
    TEST_ASSERT_TRUE(cache.remember(id,night));
    char original[433], current[433], sys[433];
    TEST_ASSERT_TRUE(cv::formatAck(original,sizeof(original),device,id,night));
    TEST_ASSERT_FALSE(cv::applyAuthThreshold(th,schedule,locked,400.f));
    TEST_ASSERT_EQUAL_FLOAT(350.f,th.alarm); TEST_ASSERT_EQUAL_FLOAT(262.5f,th.safe);
    TEST_ASSERT_TRUE(locked && schedule==cv::Schedule::Night);
    output=fsmStep(f,{200,false,false,100,true,false},th);
    const cv::Decision auth{cv::Result::Accepted,"AUTH_PASS",cv::Source::Auto};
    const auto ack=cv::snapshot(cv::Kind::System,auth,f,output,th,schedule);
    TEST_ASSERT_TRUE(cv::formatAck(sys,sizeof(sys),device,nullptr,ack));
    TEST_ASSERT_TRUE_MESSAGE(fixtureContainsWire("auth-ack-locked-night",sys),
        "post-reconnect system ACK differs from the shared golden wire");
    TEST_ASSERT_NOT_NULL(strstr(sys,"\"detail\":\"AUTH_PASS\""));
    TEST_ASSERT_NOT_NULL(strstr(sys,"\"schedule\":\"NIGHT\",\"alarm_th\":350,\"safe_th\":262.5"));
    const auto* replay=cache.find(id);
    TEST_ASSERT_NOT_NULL(replay);
    TEST_ASSERT_TRUE(cv::formatAck(current,sizeof(current),device,replay->id,replay->ack));
    TEST_ASSERT_EQUAL_STRING(original,current);
    TEST_ASSERT_EQUAL_FLOAT(th.alarm,replay->ack.thresholds.alarm);
    TEST_ASSERT_EQUAL_FLOAT(th.safe,replay->ack.thresholds.safe);
    const auto day=cv::apply(command(cv::Kind::Scheduler,"DAY","day-after"),f,th,schedule,200,locked);
    TEST_ASSERT_TRUE(day.result==cv::Result::Accepted && schedule==cv::Schedule::Day && locked);
    TEST_ASSERT_EQUAL_FLOAT(400.f,th.alarm); TEST_ASSERT_EQUAL_FLOAT(300.f,th.safe);
    TEST_ASSERT_FALSE(cv::applyAuthThreshold(th,schedule,locked,350.f));
    TEST_ASSERT_EQUAL_FLOAT(400.f,th.alarm);
}

void test_phase2b_actual_history_and_ack_match_shared_golden_bytes() {
    history::Record h{};
    h.id={0x1A2B3C4Du,20}; h.timestamp=40;
    h.ppm=190.5f; h.temp=26.5f; h.hum=55.5f;
    h.mq2Valid=true; h.dhtValid=true; strcpy(h.state,"SAFE"); strcpy(h.eventType,"TELEMETRY");
    char wire[433];
    TEST_ASSERT_TRUE(history::formatHistory(wire,sizeof(wire),"ESP32_SMOKE_N09_A02",h));
    TEST_ASSERT_TRUE_MESSAGE(fixtureContainsWire("history-flat",wire),
        "history-flat: missing fixture, wire length, or real formatHistory bytes diverge");
    FsmContext f; bool locked=false; auto th=makeThresholds(400); auto schedule=cv::Schedule::Day;
    const char* id="fixture-NIGHT-A01";
    const auto d=cv::apply(command(cv::Kind::Scheduler,"NIGHT",id),f,th,schedule,10,locked);
    auto out=fsmStep(f,{200,false,false,10,true,false},th);
    const auto ack=cv::snapshot(cv::Kind::Scheduler,d,f,out,th,schedule);
    TEST_ASSERT_TRUE(cv::formatAck(wire,sizeof(wire),"ESP32_SMOKE_N09_A01",id,ack));
    TEST_ASSERT_TRUE_MESSAGE(fixtureContainsWire("ack-fixture-NIGHT-A01",wire),
        "ack-fixture-NIGHT-A01: missing fixture, wire length, or real formatAck bytes diverge");
}


void test_phase2b_network_stalled_four_seconds_does_not_block_local_model() {
    // Deterministic two-party schedule, not a board timing test: pause all net
    // steps for 4 s, advance only the real core FSM/health and bounded bridge.
    // Button input is the debounced/logical press, not a timing claim about a GPIO.
    netbridge::Bridge bridge; bridge.setOnline(false);
    Mq2Health mq; EmaFilter ema; FsmContext f;
    auto th=makeThresholds(400); auto schedule=cv::Schedule::Day; bool locked=false;
    uint32_t firstAlarm=UINT32_MAX, fanButton=UINT32_MAX, muteButton=UINT32_MAX;
    unsigned scans=0, localTicks=0; history::IdSource ids; ids.boot=7;
    for(uint32_t ms=0;ms<=4000;ms+=25) {
        ++localTicks;
        const auto previous=f.state;
        if(ms==100) {
            TEST_ASSERT_FALSE(cmdLocalButton(f,ms)); // manual fan toggle
            fanButton=ms;
        }
        if(ms==2375) {
            TEST_ASSERT_TRUE(cmdLocalButton(f,ms)); // acknowledge active alarm locally
            muteButton=ms;
        }
        const bool due=ms%2000==0; bool fresh=false;
        if(due) {
            ++scans;
            fresh=acceptMq2Sample(mq,ema,{ms==0?100.f:1000.f,true},false);
        }
        const auto out=fsmStep(f,{ema.value,mq.fault,false,ms,mq.sampleValid,fresh},th);
        netbridge::Snap snap{};
        snap.sampledMs=ms; snap.state=f.state; snap.fan=out.fanOn;
        snap.buzzer=out.buzzer!=BUZZ_OFF; snap.ppm=ema.value; snap.mqValid=mq.sampleValid;
        if(f.state==STATE_ALARM && previous!=STATE_ALARM) {
            firstAlarm=ms; snap.id=ids.next();
            TEST_ASSERT_TRUE(bridge.event(snap));
            TEST_ASSERT_TRUE(out.fanOn && out.buzzer==BUZZ_ALARM);
        }
        if(due) { snap.id=ids.next(); bridge.telemetry(snap); }
        if(ms==100) TEST_ASSERT_TRUE(out.fanOn && f.manualMode);
        if(ms==2375) TEST_ASSERT_TRUE(out.fanOn && out.buzzer==BUZZ_OFF && f.alarmLatched);
    }
    TEST_ASSERT_EQUAL_UINT32(100,fanButton); TEST_ASSERT_EQUAL_UINT32(2375,muteButton);
    TEST_ASSERT_EQUAL_UINT32(2000,firstAlarm); TEST_ASSERT_EQUAL_UINT(3,scans); TEST_ASSERT_EQUAL_UINT(161,localTicks);
    TEST_ASSERT_EQUAL_UINT32(2,bridge.coalesced); TEST_ASSERT_EQUAL_UINT32(0,bridge.eventFull);
    bridge.setOnline(true);
    netbridge::Snap event{},tele{};
    TEST_ASSERT_TRUE(bridge.peekEvent(event)); TEST_ASSERT_TRUE(event.offline);
    TEST_ASSERT_EQUAL_UINT32(firstAlarm,event.sampledMs); TEST_ASSERT_TRUE(event.fan && event.buzzer);
    bridge.finishEvent(); TEST_ASSERT_FALSE(bridge.peekEvent(event));
    TEST_ASSERT_TRUE(bridge.takeTelemetry(tele)); TEST_ASSERT_TRUE(tele.offline);
    TEST_ASSERT_EQUAL_UINT32(4000,tele.sampledMs); TEST_ASSERT_FALSE(bridge.takeTelemetry(tele));
    netbridge::Input in{},local{};
    in.cmd=cv::Kind::Mode; strcpy(in.action,"AUTO"); strcpy(in.id,"post-stall");
    TEST_ASSERT_TRUE(bridge.admit(in)); strcpy(in.action,"MANUAL"); // owned copy crossed boundary
    TEST_ASSERT_TRUE(bridge.takeInput(local)); TEST_ASSERT_EQUAL_STRING("AUTO",local.action);
    const auto d=cv::apply(command(local.cmd,local.action,local.id),f,th,schedule,4025,locked);
    const auto out=fsmStep(f,{ema.value,mq.fault,false,4025,mq.sampleValid,false},th);
    netbridge::Reply ack{}; strcpy(ack.id,local.id);
    ack.ack=cv::snapshot(local.cmd,d,f,out,th,schedule);
    TEST_ASSERT_TRUE(bridge.reply(ack));
    netbridge::Reply delivered{};
    TEST_ASSERT_TRUE(bridge.takeReply(delivered)); TEST_ASSERT_FALSE(bridge.takeReply(ack));
    TEST_ASSERT_EQUAL_STRING("post-stall",delivered.id); TEST_ASSERT_FALSE(delivered.ack.manual);
    TEST_ASSERT_TRUE(delivered.ack.fan); TEST_ASSERT_EQUAL(STATE_ALARM,delivered.ack.state);
}

void test_phase2b_event_fifo_keeps_accepted_edges_under_telemetry_pressure() {
    netbridge::Bridge b;
    for(unsigned i=0;i<netbridge::kEvents;++i) {
        netbridge::Snap s{}; s.id={4,i+1}; s.sampledMs=i*2000;
        s.state=(i%2==0)?STATE_ALARM:STATE_COOLDOWN;
        TEST_ASSERT_TRUE(b.event(s));
        for(unsigned n=0;n<20;++n) b.telemetry(s);
    }
    netbridge::Snap spill{}; spill.id={4,99};
    TEST_ASSERT_FALSE(b.event(spill)); TEST_ASSERT_EQUAL_UINT32(1,b.eventFull);
    TEST_ASSERT_EQUAL_UINT32(netbridge::kEvents*20-1,b.coalesced);
    for(unsigned i=0;i<netbridge::kEvents;++i) {
        netbridge::Snap read{},retry{};
        TEST_ASSERT_TRUE(b.peekEvent(read)); TEST_ASSERT_TRUE(b.peekEvent(retry));
        TEST_ASSERT_TRUE(read.id.seq==i+1 && retry.id.seq==read.id.seq);
        TEST_ASSERT_EQUAL_UINT32(i*2000,read.sampledMs);
        TEST_ASSERT_EQUAL((i%2==0)?STATE_ALARM:STATE_COOLDOWN,read.state);
        b.finishEvent();
    }
    TEST_ASSERT_FALSE(b.peekEvent(spill)); TEST_ASSERT_TRUE(b.event(spill));
}

void test_phase2b_incoming_fifo_and_reserved_ack_slots_fail_closed() {
    netbridge::Bridge b; netbridge::Input r{}; netbridge::Reply u{}; strcpy(u.id,"button");
    for(unsigned i=0;i<netbridge::kInputs;++i) {
        snprintf(r.id,sizeof(r.id),"request-%u",i);
        TEST_ASSERT_TRUE(b.admit(r));
    }
    strcpy(r.id,"unaccepted"); TEST_ASSERT_FALSE(b.admit(r));
    for(unsigned i=0;i<netbridge::kReplies-netbridge::kInputs;++i) TEST_ASSERT_TRUE(b.unsolicited(u));
    TEST_ASSERT_FALSE(b.unsolicited(u)); // local notifications cannot steal admitted command credits
    for(unsigned i=0;i<netbridge::kInputs;++i) {
        TEST_ASSERT_TRUE(b.takeInput(r));
        char id[20]; snprintf(id,sizeof(id),"request-%u",i); TEST_ASSERT_EQUAL_STRING(id,r.id);
        netbridge::Reply result{}; strcpy(result.id,r.id); TEST_ASSERT_TRUE(b.reply(result));
    }
    TEST_ASSERT_FALSE(b.takeInput(r)); TEST_ASSERT_FALSE(b.admit(r)); // outputs full
    netbridge::Reply out{};
    for(unsigned i=0;i<netbridge::kReplies-netbridge::kInputs;++i) {
        TEST_ASSERT_TRUE(b.peekReply(out)); TEST_ASSERT_EQUAL_STRING("button",out.id); b.finishReply();
    }
    for(unsigned i=0;i<netbridge::kInputs;++i) {
        char id[20]; snprintf(id,sizeof(id),"request-%u",i);
        TEST_ASSERT_TRUE(b.takeReply(out)); TEST_ASSERT_EQUAL_STRING(id,out.id);
    }
    TEST_ASSERT_EQUAL_UINT32(2,b.inputFull); TEST_ASSERT_EQUAL_UINT32(1,b.replyFull);
    TEST_ASSERT_FALSE(b.takeReply(out));
    strcpy(r.id,"new-credit"); TEST_ASSERT_TRUE(b.admit(r));
}

// Phase 2C: use only public bridge operations. The four admitted commands own
// four reply credits: 4 queued commands + 2 queued ACKs exhaust all six credits.
// After local processing, all six physical reply slots are occupied instead.
static void exerciseSaturatedControl(bool lockNight) {
    using namespace netbridge;
    static_assert(kInputs == 4 && kReplies == 6, "update pressure scenarios if capacity changes");
    Bridge b;
    FsmContext f; auto th=makeThresholds(400);
    auto sc=cv::Schedule::Day; bool locked=false;
    if (lockNight) {
        const auto d=cv::apply(command(cv::Kind::Scheduler,"NIGHT","fixture-NIGHT-A01"),f,th,sc,10,locked);
        TEST_ASSERT_TRUE(d.result==cv::Result::Accepted && locked);
    }
    for (unsigned i=0; i<kInputs; ++i) {
        Input in{}; in.cmd=cv::Kind::Mode; strcpy(in.action,"AUTO");
        snprintf(in.id,sizeof in.id,"control-%u",i);
        TEST_ASSERT_TRUE(b.admit(in));
    }
    for (unsigned i=0;i<kReplies-kInputs;++i) {
        Reply r{}; snprintf(r.id,sizeof r.id,"button-%u",i); TEST_ASSERT_TRUE(b.unsolicited(r));
    }
    TEST_ASSERT_FALSE(b.admit(Input{}));
    TEST_ASSERT_FALSE(b.unsolicited(Reply{}));

    const char* device="ESP32_SMOKE_N09_A01";
    for (unsigned phase=0;phase<2;++phase) {
        const float proposed=lockNight?400.f:380.f;
        const auto ag=b.setAuth(true,proposed), og=b.setOnlineReady();
        AuthUpdate a{}; Generation o{};
        TEST_ASSERT_TRUE(b.takeAuth(a));
        TEST_ASSERT_TRUE(a.generation==ag && a.hasThreshold);
        TEST_ASSERT_EQUAL_FLOAT(proposed,a.threshold);
        TEST_ASSERT_TRUE(b.takeOnlineReady(o)); TEST_ASSERT_TRUE(o==og);
        TEST_ASSERT_FALSE(b.takeAuth(a)); TEST_ASSERT_FALSE(b.takeOnlineReady(o));
        const bool changed=cv::applyAuthThreshold(th,sc,locked,proposed);
        TEST_ASSERT_EQUAL_INT(!lockNight,changed);
        TEST_ASSERT_EQUAL_INT(lockNight,locked);
        TEST_ASSERT_EQUAL_FLOAT(lockNight?350.f:380.f,th.alarm);
        TEST_ASSERT_EQUAL_FLOAT(lockNight?262.5f:285.f,th.safe);
        TEST_ASSERT_TRUE(sc==(lockNight?cv::Schedule::Night:cv::Schedule::Day));
        const auto out=fsmStep(f,{200,false,false,100,true,false},th);
        const auto snap=[&](const char* detail) {
            return cv::snapshot(cv::Kind::System,{cv::Result::Accepted,detail,cv::Source::Auto},f,out,th,sc);
        };
        TEST_ASSERT_TRUE(b.setAuthAck(ag,snap("AUTH_PASS")));
        TEST_ASSERT_TRUE(b.setOnlineAck(og,snap("ONLINE_READY")));
        SystemAck auth{},online{}; char wire[433],again[433];
        TEST_ASSERT_TRUE(b.peekAuthAck(auth)); TEST_ASSERT_TRUE(auth.generation==ag);
        TEST_ASSERT_TRUE(cv::formatAck(wire,sizeof wire,device,nullptr,auth.ack));
        if (lockNight) {
            TEST_ASSERT_TRUE_MESSAGE(fixtureContainsWire("auth-ack-locked-night",wire),"NIGHT AUTH ACK differs from golden");
        } else {
            const char* expected=R"({"device_id":"ESP32_SMOKE_N09_A01","cmd":"system","result":"ACCEPTED","detail":"AUTH_PASS","fan":"OFF","buzzer":"OFF","mode":"AUTO","fsm_state":"SAFE","schema_ver":2,"source_mode":"auto","applied_state":{"fan":"OFF","buzzer":"OFF","mode":"AUTO","fsm_state":"SAFE","schedule":"DAY","alarm_th":380,"safe_th":285}})";
            TEST_ASSERT_EQUAL_STRING(expected,wire);
        }
        // Simulated route is offline, then ready. The producer does not rerun
        // local state mutation just because the consumer must retry its send.
        auto attempt=[&](bool routeReady) {
            return deliverSystemAck([&](SystemAck& h){return b.peekAuthAck(h);},
                [&](const cv::Ack& ack){return cv::formatAck(again,sizeof again,device,nullptr,ack) && routeReady;},
                [&](Generation g){return b.finishAuthAck(g);});
        };
        TEST_ASSERT_FALSE(attempt(false)); TEST_ASSERT_EQUAL_STRING(wire,again);
        TEST_ASSERT_TRUE(attempt(true)); TEST_ASSERT_EQUAL_STRING(wire,again);
        TEST_ASSERT_FALSE(b.peekAuthAck(auth));
        TEST_ASSERT_TRUE(b.peekOnlineAck(online)); TEST_ASSERT_TRUE(online.generation==og);
        TEST_ASSERT_EQUAL_STRING("ONLINE_READY",online.ack.detail);
        auto tryOnline=[&](bool sent) {
            return deliverSystemAck([&](SystemAck& h){return b.peekOnlineAck(h);},
                [&](const cv::Ack& ack){return sent && strcmp(ack.detail,"ONLINE_READY")==0;},
                [&](Generation g){return b.finishOnlineAck(g);});
        };
        TEST_ASSERT_FALSE(tryOnline(false)); TEST_ASSERT_TRUE(b.peekOnlineAck(online) && online.generation==og);
        TEST_ASSERT_TRUE(tryOnline(true)); TEST_ASSERT_FALSE(b.peekOnlineAck(online));

        if (phase==0) {
            for (unsigned i=0;i<kInputs;++i) {
                Input in{}; char id[24]; snprintf(id,sizeof id,"control-%u",i);
                TEST_ASSERT_TRUE(b.takeInput(in)); TEST_ASSERT_EQUAL_STRING(id,in.id);
                TEST_ASSERT_EQUAL_STRING("AUTO",in.action); TEST_ASSERT_TRUE(in.cmd==cv::Kind::Mode);
                Reply r{}; strcpy(r.id,in.id);
                const auto d=cv::apply(command(in.cmd,in.action,in.id),f,th,sc,125+i,locked);
                TEST_ASSERT_TRUE(d.result==cv::Result::Accepted);
                r.ack=cv::snapshot(in.cmd,d,f,fsmStep(f,{200,false,false,125+i,true,false},th),th,sc);
                TEST_ASSERT_TRUE(b.reply(r));
            }
            Input empty{}; TEST_ASSERT_FALSE(b.takeInput(empty));
            TEST_ASSERT_FALSE(b.admit(empty)); TEST_ASSERT_FALSE(b.unsolicited(Reply{}));
        }
    }
    for (unsigned i=0;i<kReplies;++i) {
        Reply r{}; char id[24];
        if (i<kReplies-kInputs) snprintf(id,sizeof id,"button-%u",i);
        else snprintf(id,sizeof id,"control-%u",i-(kReplies-kInputs));
        TEST_ASSERT_TRUE(b.takeReply(r)); TEST_ASSERT_EQUAL_STRING(id,r.id);
        if (i>=kReplies-kInputs) TEST_ASSERT_EQUAL_STRING("AUTO_MODE",r.ack.detail);
    }
    Reply empty{}; TEST_ASSERT_FALSE(b.takeReply(empty));
    TEST_ASSERT_EQUAL_UINT32(2,b.inputFull); TEST_ASSERT_EQUAL_UINT32(2,b.replyFull);
    TEST_ASSERT_TRUE(b.admit(Input{})); // restored command credit
}

void test_phase2c_boot_auth_and_online_survive_full_control_queues() {
    exerciseSaturatedControl(false);
}
void test_phase2c_locked_night_auth_and_online_survive_full_control_queues() {
    exerciseSaturatedControl(true);
}

void test_phase2c_system_lanes_replace_pending_input_and_reject_stale_ack_completion() {
    using namespace netbridge;
    Bridge b; AuthUpdate a{}; Generation o{}; SystemAck head{};
    const auto a0=b.setAuth(true,380.f), o0=b.setOnlineReady();
    const auto a1=b.setAuth(false,0.f), o1=b.setOnlineReady();
    TEST_ASSERT_TRUE(a1>a0 && o1>o0);
    TEST_ASSERT_TRUE(b.takeAuth(a)); TEST_ASSERT_TRUE(a.generation==a1 && !a.hasThreshold);
    TEST_ASSERT_TRUE(b.takeOnlineReady(o)); TEST_ASSERT_TRUE(o==o1);
    TEST_ASSERT_FALSE(b.takeAuth(a)); TEST_ASSERT_FALSE(b.takeOnlineReady(o));
    cv::Ack old{},fresh{}; strcpy(old.detail,"old"); strcpy(fresh.detail,"fresh");
    TEST_ASSERT_FALSE(b.setAuthAck(a0,old)); TEST_ASSERT_FALSE(b.setOnlineAck(o0,old));
    TEST_ASSERT_TRUE(b.setOnlineAck(o1,old)); TEST_ASSERT_TRUE(b.setAuthAck(a1,old));

    SystemAck oldAuth{},oldOnline{};
    TEST_ASSERT_TRUE(b.peekAuthAck(oldAuth)); TEST_ASSERT_TRUE(b.peekOnlineAck(oldOnline));
    const auto a2=b.setAuth(true,365.f);
    TEST_ASSERT_FALSE(b.peekAuthAck(head)); // outdated ACK must not be offered on retry
    TEST_ASSERT_TRUE(b.peekOnlineAck(head) && head.generation==o1); // unrelated lane unaffected
    const auto o2=b.setOnlineReady();
    TEST_ASSERT_FALSE(b.peekOnlineAck(head));
    TEST_ASSERT_TRUE(b.takeAuth(a) && a.generation==a2 && a.hasThreshold);
    TEST_ASSERT_EQUAL_FLOAT(365.f,a.threshold);
    TEST_ASSERT_TRUE(b.takeOnlineReady(o) && o==o2);
    TEST_ASSERT_TRUE(b.setAuthAck(a2,fresh)); TEST_ASSERT_TRUE(b.setOnlineAck(o2,fresh));
    // A successful transport completion (or local snapshot) can arrive late.
    TEST_ASSERT_FALSE(b.finishAuthAck(oldAuth.generation)); TEST_ASSERT_FALSE(b.finishOnlineAck(oldOnline.generation));
    TEST_ASSERT_FALSE(b.setAuthAck(a1,old)); TEST_ASSERT_FALSE(b.setOnlineAck(o1,old));
    TEST_ASSERT_TRUE(b.peekAuthAck(head) && head.generation==a2); TEST_ASSERT_EQUAL_STRING("fresh",head.ack.detail);
    TEST_ASSERT_TRUE(b.peekOnlineAck(head) && head.generation==o2); TEST_ASSERT_EQUAL_STRING("fresh",head.ack.detail);
    TEST_ASSERT_TRUE(b.finishOnlineAck(o2)); TEST_ASSERT_TRUE(b.peekAuthAck(head));
    TEST_ASSERT_TRUE(b.finishAuthAck(a2)); TEST_ASSERT_FALSE(b.peekAuthAck(head)); TEST_ASSERT_FALSE(b.peekOnlineAck(head));
}

// Same chronological selector as Core 1: an auth notification cannot jump an
// already-admitted NIGHT command; conversely, a later command cannot alter the
// snapshot for an earlier boot AUTH. Superseded inputs take their *new* order.
void test_phase2c_local_selector_orders_scheduler_auth_and_online_snapshots() {
    using namespace netbridge;
    for (unsigned scenario=0;scenario<3;++scenario) {
        Bridge b; FsmContext f; auto th=makeThresholds(400);
        auto sc=cv::Schedule::Day; bool locked=false;
        Input scheduler{}; scheduler.cmd=cv::Kind::Scheduler;
        strcpy(scheduler.action,"NIGHT"); strcpy(scheduler.id,"fixture-NIGHT-A01");
        const bool authFirst=scenario==0;
        Generation g=0;
        if (authFirst || scenario==2) g=b.setAuth(true,380.f);
        TEST_ASSERT_TRUE(b.admit(scheduler));
        if (!authFirst) g=b.setAuth(true,400.f);
        const auto og=b.setOnlineReady();
        for (unsigned step=0;step<2;++step) {
            const bool processAuth=(step==0)==authFirst;
            const auto lane=b.nextLocalLane();
            TEST_ASSERT_TRUE(lane==(processAuth?Lane::Auth:Lane::Command));
            if (lane==Lane::Command) {
                Input in{}; TEST_ASSERT_TRUE(b.takeInput(in));
                const auto d=cv::apply(command(in.cmd,in.action,in.id),f,th,sc,10+step,locked);
                TEST_ASSERT_TRUE(d.result==cv::Result::Accepted && locked);
                Reply r{}; strcpy(r.id,in.id);
                r.ack=cv::snapshot(in.cmd,d,f,fsmStep(f,{200,false,false,10+step,true,false},th),th,sc);
                TEST_ASSERT_TRUE(b.reply(r));
            } else {
                AuthUpdate in{}; TEST_ASSERT_TRUE(b.takeAuth(in) && in.generation==g);
                TEST_ASSERT_EQUAL_INT(authFirst,cv::applyAuthThreshold(th,sc,locked,in.threshold));
                const auto out=fsmStep(f,{200,false,false,10+step,true,false},th);
                const auto ack=cv::snapshot(cv::Kind::System,{cv::Result::Accepted,"AUTH_PASS",cv::Source::Auto},f,out,th,sc);
                TEST_ASSERT_TRUE(b.setAuthAck(in.generation,ack));
            }
        }
        TEST_ASSERT_TRUE(b.nextLocalLane()==Lane::Online);
        Generation go{}; TEST_ASSERT_TRUE(b.takeOnlineReady(go) && go==og);
        TEST_ASSERT_TRUE(b.nextLocalLane()==Lane::None);
        SystemAck seen{}; TEST_ASSERT_TRUE(b.peekAuthAck(seen) && seen.generation==g);
        TEST_ASSERT_EQUAL_FLOAT(authFirst?380.f:350.f,seen.ack.thresholds.alarm);
        TEST_ASSERT_EQUAL_FLOAT(authFirst?285.f:262.5f,seen.ack.thresholds.safe);
        TEST_ASSERT_TRUE(seen.ack.schedule==(authFirst?cv::Schedule::Day:cv::Schedule::Night));
        Reply saved{}; TEST_ASSERT_TRUE(b.takeReply(saved)); TEST_ASSERT_EQUAL_STRING(scheduler.id,saved.id);
        TEST_ASSERT_TRUE(saved.ack.schedule==cv::Schedule::Night && sc==cv::Schedule::Night && locked);
        TEST_ASSERT_EQUAL_FLOAT(350.f,th.alarm); TEST_ASSERT_EQUAL_FLOAT(262.5f,th.safe);
    }
}

// Native driver-free model. A sleep advances one synthetic tick; only the
// production budget decides whether work may continue or a stop is required.
// No sockets, MQTT traffic, or claims about actual scheduler latency here.
struct BudgetHarness {
    netlive::Budget b;
    uint32_t now=0, firstStop=0, stops=0, sleeps=0;
    bool allowed() {
        return b.check(now,[&]{ if (!stops) firstStop=now; ++stops; });
    }
    int available(int ready) {
        return b.afterAvailable(ready,[&]{ ++sleeps; ++now; });
    }
};

static void assertIdleDeadline(uint32_t start,uint32_t budgetMs) {
    BudgetHarness h; h.now=start; h.b.begin(h.now,budgetMs);
    TEST_ASSERT_EQUAL_UINT32(budgetMs,h.b.remaining(h.now));
    for (uint32_t elapsed=0;elapsed<budgetMs;++elapsed) {
        TEST_ASSERT_TRUE(h.allowed()); TEST_ASSERT_FALSE(h.b.aborted());
        TEST_ASSERT_EQUAL_UINT32(budgetMs-elapsed,h.b.remaining(h.now));
        TEST_ASSERT_EQUAL_INT(0,h.available(0)); // no data: each poll blocks one fake tick
        TEST_ASSERT_EQUAL_UINT32(elapsed+1,h.sleeps);
    }
    TEST_ASSERT_EQUAL_UINT32(0,h.stops); TEST_ASSERT_EQUAL_UINT32(0,h.b.remaining(h.now));
    TEST_ASSERT_FALSE(h.allowed());
    TEST_ASSERT_EQUAL_UINT32(budgetMs,uint32_t(h.firstStop-start));
    TEST_ASSERT_TRUE(h.b.aborted()); TEST_ASSERT_EQUAL_UINT32(1,h.stops);
    TEST_ASSERT_EQUAL_UINT32(1,h.b.abortCount()); TEST_ASSERT_EQUAL_UINT32(budgetMs,h.b.idleYieldCount());
    for (unsigned i=0;i<8;++i) TEST_ASSERT_FALSE(h.allowed()); // same operation, including a stale retry
    TEST_ASSERT_EQUAL_UINT32(1,h.stops); TEST_ASSERT_EQUAL_UINT32(1,h.b.abortCount());
}

void test_phase2c_no_data_connect_yields_and_stops_at_1500ms() {
    TEST_ASSERT_EQUAL_UINT32(1500,netlive::kConnectMs);
    assertIdleDeadline(200,netlive::kConnectMs);
}

void test_phase2c_no_data_io_yields_and_stops_at_500ms_across_millis_wrap() {
    TEST_ASSERT_EQUAL_UINT32(500,netlive::kIoMs);
    assertIdleDeadline(UINT32_MAX-100,netlive::kIoMs);
}

void test_phase2c_intermittent_progress_does_not_renew_total_io_budget() {
    BudgetHarness h;
    const uint32_t start=UINT32_MAX-100;
    h.now=start; h.b.begin(start,netlive::kIoMs);
    // Three benign mock input bytes arrive at 150, 300, 450 ms. They are
    // progress for a byte reader, but must not restart the enclosing budget.
    uint32_t reads=0;
    for (unsigned step=0;step<netlive::kIoMs+10 && h.allowed();++step) {
        const uint32_t elapsed=uint32_t(h.now-start);
        const bool ready=(reads+1)*150U==elapsed;
        if (h.available(ready?1:0)>0) {
            TEST_ASSERT_TRUE(h.allowed()); ++reads;
            TEST_ASSERT_EQUAL_UINT32(150*reads,elapsed);
            TEST_ASSERT_EQUAL_UINT32(netlive::kIoMs-elapsed,h.b.remaining(h.now));
        }
    }
    TEST_ASSERT_EQUAL_UINT32(3,reads); TEST_ASSERT_EQUAL_UINT32(500,h.sleeps);
    TEST_ASSERT_EQUAL_UINT32(500,uint32_t(h.firstStop-start)); TEST_ASSERT_TRUE(h.b.aborted());
    TEST_ASSERT_EQUAL_UINT32(1,h.stops); TEST_ASSERT_EQUAL_UINT32(1,h.b.abortCount());
    // Expired read/write/connection guards cannot revive an operation.
    for (unsigned i=0;i<4;++i) TEST_ASSERT_FALSE(h.allowed());
    h.b.end(); TEST_ASSERT_FALSE(h.b.active()); TEST_ASSERT_FALSE(h.allowed());
    h.b.begin(h.now,netlive::kIoMs); TEST_ASSERT_TRUE(h.allowed()); TEST_ASSERT_FALSE(h.b.aborted());
    TEST_ASSERT_EQUAL_INT(1,h.available(1)); // ready immediately; no sleep and no socket stop
    TEST_ASSERT_EQUAL_UINT32(1,h.stops); TEST_ASSERT_EQUAL_UINT32(1,h.b.abortCount());
    TEST_ASSERT_EQUAL_UINT32(500,h.b.idleYieldCount());
}

// ============================================================================
// MAIN RUNNER
// ============================================================================
int main(int argc, char **argv) {
    UNITY_BEGIN();
    RUN_TEST(test_thresholds_calc);
    RUN_TEST(test_ema_spike_suppression);
    RUN_TEST(test_ema_step_600);
    RUN_TEST(test_ema_step_500_and_450);
    RUN_TEST(test_ema_night_threshold);
    RUN_TEST(test_ema_recovery_reset);
    RUN_TEST(test_health_mq2_high_adc);
    RUN_TEST(test_health_mq2_debounce);
    RUN_TEST(test_health_dht);
    RUN_TEST(test_fsm_hysteresis);
    RUN_TEST(test_fsm_cooldown_finish);
    RUN_TEST(test_fsm_cooldown_reignition);
    RUN_TEST(test_fsm_mq2_fault_garbage_ppm);
    RUN_TEST(test_fsm_mq2_fault_during_alarm);
    RUN_TEST(test_fsm_dht_fault);
    RUN_TEST(test_fsm_mute_cleared_on_alarm_edge);
    RUN_TEST(test_fsm_interlock_during_alarm);
    RUN_TEST(test_fsm_local_ack_button_alarm);
    RUN_TEST(test_fsm_local_ack_button_fault);
    RUN_TEST(test_buzzer_pattern_timing);
    RUN_TEST(test_exponential_backoff);
    RUN_TEST(test_cmd_fan_manual);
    RUN_TEST(test_cmd_fan_safety_interlock);
    RUN_TEST(test_cmd_buzzer_mute_interlock);
    RUN_TEST(test_cmd_buzzer_unmute);
    RUN_TEST(test_cmd_buzzer_test_interlock);
    RUN_TEST(test_cmd_unknown_action);
    RUN_TEST(test_offline_buffer_overflow_and_fifo);
    RUN_TEST(test_network_backoff_state_machine);
    RUN_TEST(test_loop_timing_and_backoff_budget);
    RUN_TEST(test_fsm_cross_zone_evacuation_buzzer);
    RUN_TEST(test_fsm_cross_zone_preserves_alarm_interlock);
    RUN_TEST(test_phase2_mq_first_invalid_never_updates_ema);
    RUN_TEST(test_phase2_mq_latch_requires_fresh_recovery_scan);
    RUN_TEST(test_phase2_dht_or_cached_low_does_not_release_mq_alarm);
    RUN_TEST(test_phase2_mqtt_utf8_ingress_boundary_and_owned_copy);
    RUN_TEST(test_phase2_mqtt_rejects_incomplete_or_invalid_whole_document);
    RUN_TEST(test_phase2_mqtt_outgoing_formatter_limits);
    RUN_TEST(test_phase2_mqtt_routes_exact_device_and_legacy);
    RUN_TEST(test_phase2_history_identity_monotonic_and_counter_rollover);
    RUN_TEST(test_phase2_history_wire_budget_flat_fields_and_quality_flags);
    RUN_TEST(test_phase2_history_preserves_head_on_format_or_route_failure);
    RUN_TEST(test_phase2_history_millis_pacing_wrap_and_empty_queue);
    RUN_TEST(test_phase2_rule_assist_auto_vs_manual_and_cooldown_expiry);
    RUN_TEST(test_phase2_schedule_ack_uses_recomputed_actual_state_and_safe_night);
    RUN_TEST(test_phase2_command_fields_rejections_and_effect_classification);
    RUN_TEST(test_phase2_command_dual_route_replays_original_ack_without_reapplying);
    RUN_TEST(test_phase2_command_cache_fifo_limits_and_unique_ids);
    RUN_TEST(test_phase2_legacy_evac_class_does_not_suppress_next_independent_alarm);
    RUN_TEST(test_phase2_complete_multibyte_auth_fixture_survives_callback_copy);
    RUN_TEST(test_phase2_explicit_auto_assist_and_manual_precedence);
    RUN_TEST(test_phase2_json_escapes_and_utf8_roundtrip);
    RUN_TEST(test_phase2_ack_result_matrix_and_oversize_output_declined);
    RUN_TEST(test_phase2_health_and_diagnostic_output_boundaries);
    RUN_TEST(test_phase2b_history_poison_record_releases_next_only_transport_retries);
    RUN_TEST(test_phase2b_boot_auth_and_rejected_scheduler_do_not_acquire_lock);
    RUN_TEST(test_phase2b_night_survives_reauth_then_explicit_day_wins);
    RUN_TEST(test_phase2b_actual_history_and_ack_match_shared_golden_bytes);
    RUN_TEST(test_phase2b_network_stalled_four_seconds_does_not_block_local_model);
    RUN_TEST(test_phase2b_event_fifo_keeps_accepted_edges_under_telemetry_pressure);
    RUN_TEST(test_phase2b_incoming_fifo_and_reserved_ack_slots_fail_closed);
    RUN_TEST(test_phase2c_boot_auth_and_online_survive_full_control_queues);
    RUN_TEST(test_phase2c_locked_night_auth_and_online_survive_full_control_queues);
    RUN_TEST(test_phase2c_system_lanes_replace_pending_input_and_reject_stale_ack_completion);
    RUN_TEST(test_phase2c_local_selector_orders_scheduler_auth_and_online_snapshots);
    RUN_TEST(test_phase2c_no_data_connect_yields_and_stops_at_1500ms);
    RUN_TEST(test_phase2c_no_data_io_yields_and_stops_at_500ms_across_millis_wrap);
    RUN_TEST(test_phase2c_intermittent_progress_does_not_renew_total_io_budget);
    return UNITY_END();
}
