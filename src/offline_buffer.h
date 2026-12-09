#pragma once
#include <Arduino.h>
#include <PubSubClient.h>
#include "offline_delivery.h"

constexpr size_t OFFLINE_BUF_SIZE = 20;
void initOfflineBuffer();
bool pushOfflineRecord(history::Identity id, uint32_t captureUptimeSeconds, float ppm, float temp, float hum, bool fan, bool buzzer,
                       const char* state, const char* kind, bool mq2Valid, bool dhtValid);
void flushOfflineBuffer(PubSubClient& client, uint32_t now, uint32_t& formatErrors);
int getOfflineBufferCount();
uint32_t getOfflineOverflowCount();
