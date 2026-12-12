#include "offline_buffer.h"
#include "config.h"
#include "ring_buffer.h"

static RingBuffer<history::Record, OFFLINE_BUF_SIZE> s_ringBuffer;
static history::Pacer s_pacing;
static uint32_t s_overflowCount = 0;

void initOfflineBuffer() {
    s_ringBuffer.clear(); s_pacing = {}; s_overflowCount = 0;
}

bool pushOfflineRecord(history::Identity id, uint32_t captureUptimeSeconds, float ppm,float temp,float hum,bool fan,bool buzzer,
                       const char* state,const char* kind,bool mq2Valid,bool dhtValid) {
    // Bulk telemetry cannot take the last four slots reserved for safety edges.
    // Rejected telemetry is counted as lost. A rejected edge is NOT lost here:
    // the single network consumer retains it at the head of the bridge FIFO.
    if (strcmp(kind,"TELEMETRY")==0 && s_ringBuffer.size()>=OFFLINE_BUF_SIZE-4) {
        ++s_overflowCount; return false;
    }
    if (s_ringBuffer.full()) return false;
    history::Record r{};
    r.id=id; r.timestamp=captureUptimeSeconds; r.ppm=ppm; r.temp=temp; r.hum=hum;
    r.fan=fan; r.buzzer=buzzer; r.mq2Valid=mq2Valid; r.dhtValid=dhtValid;
    // State and kind are internal bounded enum labels; no raw command strings enter the ring.
    if (history::safeToken(state,sizeof(r.state))) strcpy(r.state,state);
    if (history::safeToken(kind,sizeof(r.eventType))) strcpy(r.eventType,kind);
    s_ringBuffer.push(r); return true;
}
void flushOfflineBuffer(PubSubClient& client,uint32_t now,uint32_t& formatErrors) {
    if (!client.connected() || s_ringBuffer.empty()) return;
    char deviceTopic[mqttbounds::kTopicMax+1];
    if (!mqttbounds::checkedFormat(deviceTopic,sizeof(deviceTopic),
            "Nhom09/smoke/v2/HUIT_A/F03/%s/%s/history/sync",ROOM_ID,DEVICE_ID)) { ++formatErrors; return; }
    history::flushOne(s_ringBuffer,s_pacing,now,DEVICE_ID,formatErrors,
        [&](history::Route route,const char* json) {
            // All THREE legacy readers depend on L/history/sync until Phase 3. No retain.
            return client.publish(route==history::Shared?TOPIC_OFFLINE_SYNC:deviceTopic,json,false);
        });
}
int getOfflineBufferCount() { return static_cast<int>(s_ringBuffer.size()); }
uint32_t getOfflineOverflowCount() { return s_overflowCount; }
