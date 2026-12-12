#ifndef HEALTH_H
#define HEALTH_H

#include <stdint.h>
#include "ema_filter.h"

struct Mq2Health {
    bool fault = false;
    uint8_t bad = 0;
    uint8_t good = 0;
    bool sampleValid = false; // No trustworthy measurement at boot or during fault recovery.
};

enum HealthEvent : uint8_t {
    HE_NONE,
    HE_FAULT_ENTER,
    HE_RECOVERED
};

struct Mq2Sample {
    float ppm;
    bool adcValid; // Every ADC reading used to calculate ppm passed the range check.
};

inline bool mq2AdcIsValid(int adc) { return adc >= 30 && adc < 4095; }

inline HealthEvent mq2Debounce(Mq2Health& h, bool broken, bool simFault, uint8_t enterN, uint8_t exitN) {
    if (broken) {
        h.good = 0;
        if (!h.fault && ++h.bad >= (simFault ? 1 : enterN)) {
            h.fault = true;
            return HE_FAULT_ENTER;
        }
        return HE_NONE;
    }
    h.bad = 0;
    if (h.fault && ++h.good >= exitN) {
        h.fault = false;
        h.good = 0;
        return HE_RECOVERED;
    }
    return HE_NONE;
}

// A raw continuity probe (also used by fault injection). High rail is not an
// open cable, but neither this nor any single ADC read certifies a valid PPM.
inline HealthEvent mq2Update(Mq2Health& h, int rawAdc, bool simFault, uint8_t enterN = 2, uint8_t exitN = 3) {
    h.sampleValid = false;
    return mq2Debounce(h, simFault || rawAdc < 30, simFault, enterN, exitN);
}

inline bool acceptMq2Sample(Mq2Health& h, EmaFilter& ema, const Mq2Sample& s,
                            bool simFault, uint8_t enterN = 2, uint8_t exitN = 3) {
    const bool measured = !simFault && s.adcValid && validPpm(s.ppm);
    const HealthEvent ev = mq2Debounce(h, !measured, simFault, enterN, exitN);
    h.sampleValid = measured && !h.fault;
    if (h.sampleValid) {
        if (ev == HE_RECOVERED) emaReset(ema, s.ppm); // Reseed from the actual recovery scan.
        else emaUpdate(ema, s.ppm);
    }
    return h.sampleValid;
}

struct DhtHealth {
    bool fault = false;
    uint8_t fails = 0;
};

inline void dhtOnRead(DhtHealth& h, bool ok, float t, bool simFault) {
    if (simFault) {
        h.fault = true;
        h.fails = 3;
        return;
    }
    const bool good = ok && t >= -10.0f && t <= 85.0f;
    if (good) {
        h.fails = 0;
        h.fault = false;
    } else {
        if (h.fails < 255) h.fails++;
        if (h.fails >= 3) h.fault = true;
    }
}

#endif // HEALTH_H
