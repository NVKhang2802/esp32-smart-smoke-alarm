#ifndef SENSORS_H
#define SENSORS_H

#include <Arduino.h>
#include "config.h"
#include "health.h"

void initSensors();
void calibrateMQ2(SensorConfig& config, float& r0Out);
Mq2Sample readMQ2Sample(const SensorConfig& config, float r0);
inline float readMQ2PPM(const SensorConfig& config, float r0) { return readMQ2Sample(config, r0).ppm; }
inline float readSmokePPM(const SensorConfig& config, float r0) { return readMQ2PPM(config, r0); }
bool readDHT(float& tempOut, float& humOut);

#endif // SENSORS_H
