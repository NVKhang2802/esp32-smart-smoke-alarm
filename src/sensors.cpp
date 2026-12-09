#include "sensors.h"
#include <DHT.h>
#include <math.h>

static DHT s_dht(PIN_DHT, DHT22);

void initSensors() {
  pinMode(PIN_MQ2, INPUT);
  s_dht.begin();
}

static float getRsFromVoltage(float v_out, float vcc, float rl) {
  if (v_out < 0.05f) v_out = 0.05f;
  if (v_out >= (vcc - 0.02f)) v_out = vcc - 0.03f;
  return rl * (vcc - v_out) / v_out;
}

static float readAverageRs(int numSamples, int delayUs, const SensorConfig& config, bool& adcValid) {
  adcValid = true;
  long sum = 0;
  for (int i = 0; i < numSamples; i++) {
    const int adc = analogRead(PIN_MQ2);
    if (!mq2AdcIsValid(adc)) adcValid = false;
    sum += adc;
    if (delayUs > 1000) delay(delayUs / 1000);
    else delayMicroseconds(delayUs);
  }
  if (!adcValid) return NAN; // A single rail must not disappear inside the average.
  const float avgADC = (float)sum / (float)numSamples;
  const float v_out = (avgADC / 4095.0f) * config.vccSensor;
  return getRsFromVoltage(v_out, config.vccSensor, config.rlKOhm);
}

void calibrateMQ2(SensorConfig& config, float& r0Out) {
  Serial.println(F("\r\n=================================================="));
  Serial.println(F("     HIEU CHUAN 2 DIEM THUC NGHIEM (Wokwi)        "));
  Serial.println(F("=================================================="));

  const float rs1 = MEASURED_RS_AT_CALIB1;
  const float rs2 = MEASURED_RS_AT_CALIB2;

  const float logPPM1 = log10(config.calibPoint1);
  const float logPPM2 = log10(config.calibPoint2);
  const float logRs1  = log10(rs1);
  const float logRs2  = log10(rs2);

  config.curveB = (logPPM2 - logPPM1) / (logRs2 - logRs1);
  config.curveA = config.calibPoint1 / pow(rs1, config.curveB);

  const float targetRatio = pow(config.calibPoint1 / config.curveA, 1.0f / config.curveB);
  r0Out = (targetRatio > 0.001f) ? rs1 / targetRatio : rs1;

  Serial.print(F("[CAL] Curve A = "));
  Serial.print(config.curveA, 6);
  Serial.print(F(" | Curve B = "));
  Serial.print(config.curveB, 6);
  Serial.print(F(" | R0 = "));
  Serial.print(r0Out, 4);
  Serial.println(F(" kOhm"));
  Serial.println(F("==================================================\r\n"));
}

Mq2Sample readMQ2Sample(const SensorConfig& config, float r0) {
  bool adcValid;
  const float rs = readAverageRs(ADC_SAMPLES, 200, config, adcValid);
  if (!adcValid || !isfinite(rs) || rs <= 0.0f || !isfinite(r0) || r0 <= 0.0f) {
    return { NAN, adcValid };
  }
  float ratio = rs / r0;
  if (!isfinite(ratio)) return { NAN, adcValid };
  if (ratio <= 0.001f) ratio = 0.001f;
  const float ppm = config.curveA * pow(ratio, config.curveB);
  return { validPpm(ppm) ? ppm : NAN, adcValid };
}

bool readDHT(float& tempOut, float& humOut) {
  const float t = s_dht.readTemperature();
  const float h = s_dht.readHumidity();

  if (isnan(t) || isnan(h)) {
    return false;
  }

  tempOut = t;
  humOut = h;
  return true;
}
