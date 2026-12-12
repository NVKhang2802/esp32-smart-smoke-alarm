#pragma once
#include <stdint.h>
#include <string.h>
#include "command_v2.h"
#include "offline_delivery.h"

// Single producer/consumer per lane. Firmware serializes ONE bounded copy per
// critical section; no pointers to driver buffers, heap allocation or I/O here.
namespace netbridge {
constexpr uint8_t kInputs=4, kReplies=6, kEvents=8;
using Generation=uint64_t;
enum class Op : uint8_t { Command, BadJson };
enum class Lane : uint8_t { None, Command, Auth, Online };
struct AuthUpdate { Generation generation=0; float threshold=0; bool hasThreshold=false; };
struct SystemAck { Generation generation=0; commandv2::Ack ack{}; };

// Peek + finish are serialized individually; never hold the bridge lock across I/O.
template<class Peek,class Publish,class Finish>
bool deliverSystemAck(Peek peek,Publish publish,Finish finish) {
    SystemAck s{};
    return peek(s) && publish(s.ack) && finish(s.generation);
}
struct Input {
    Op op=Op::Command;
    commandv2::Kind cmd=commandv2::Kind::System;
    bool valid=true;
    Generation order=0; // stamped only for an admitted command
    char id[commandv2::kIdMax+1]{}, action[24]{}, source[8]{}, reason[32]{}, cmdClass[24]{};
};
struct Snap {
    history::Identity id{};
    uint32_t sampledMs=0;
    float ppm=0,temp=0,hum=0;
    Thresholds th{};
    SystemState state=STATE_WARNING;
    bool fan=false,buzzer=false,muted=false,manual=false,mqValid=false,dhtValid=false,mqFault=false,dhtFault=false,offline=false;
};
struct Reply { commandv2::Ack ack{}; char id[commandv2::kIdMax+1]{}; };
template<class T,uint8_t N> class Fifo {
    T entries_[N]{}; uint8_t head_=0, size_=0;
public:
    uint8_t size() const { return size_; }
    const T* front() const { return size_ ? &entries_[head_] : nullptr; }
    T* appendSlot() {
        if(size_==N) return nullptr;
        T* slot=&entries_[(head_+size_)%N]; ++size_; return slot;
    }
    bool push(const T& v) {
        T* slot=appendSlot(); if(!slot) return false;
        *slot=v; return true;
    }
    bool peek(T& v) const { if(!size_) return false; v=entries_[head_]; return true; }
    void drop() { if(size_) { head_=(head_+1)%N; --size_; } }
    bool take(T& v) { if(!peek(v)) return false; drop(); return true; }
};
// Each lane has one request and one reply slot; no credits in the command FIFOs.
// A taken generation can complete only once and only until superseded.
class SystemLane {
    Generation generation_=0;
    commandv2::Ack ack_{};
    bool pending_=false, awaiting_=false, ackPending_=false;
public:
    void set(Generation g) { generation_=g; pending_=true; awaiting_=ackPending_=false; }
    Generation pending() const { return pending_ ? generation_ : 0; }
    bool take(Generation& out) {
        if(!pending_) return false;
        out=generation_; pending_=false; awaiting_=true; return true;
    }
    bool ack(Generation g,const commandv2::Ack& a) {
        if(!awaiting_ || generation_!=g) return false;
        ack_=a; ackPending_=true; awaiting_=false; return true;
    }
    bool peek(SystemAck& out) const {
        if(!ackPending_) return false;
        out.generation=generation_; out.ack=ack_; return true;
    }
    bool finish(Generation g) {
        if(!ackPending_ || generation_!=g) return false;
        ackPending_=false; return true;
    }
};
class Bridge {
    Fifo<Input,kInputs> inputs_;
    Fifo<Reply,kReplies> replies_;
    Fifo<Snap,kEvents> events_;
    Snap last_{};
    bool pending_=false, online_=false;
    uint8_t owed_=0;
    Generation order_=0; // chronological merge; zero reserved as "not pending"
    SystemLane auth_, onlineReady_;
    float authThreshold_=0;
    bool hasAuthThreshold_=false;
    Generation nextOrder() { if(!++order_) ++order_; return order_; }
    // Serial-number arithmetic; simultaneously live arrivals span far less than 2^63.
    static bool earlier(Generation a,Generation b) { return a && (!b || (a!=b && b-a < (Generation(1)<<63))); }
public:
    uint32_t inputFull=0,eventFull=0,coalesced=0,replyFull=0;
    void setOnline(bool b) { online_=b; }
    // Reserve space for the result before a remote request can affect local state.
    bool admit(const Input& v) {
        Input* slot=replies_.size()+owed_>=kReplies ? nullptr : inputs_.appendSlot();
        if(!slot){ ++inputFull; return false; }
        *slot=v; slot->order=nextOrder();
        ++owed_; return true;
    }
    bool takeInput(Input& v) { return inputs_.take(v); }
    Generation setAuth(bool has,float th) {
        hasAuthThreshold_=has; authThreshold_=has ? th : 0;
        const auto g=nextOrder(); auth_.set(g); return g;
    }
    bool takeAuth(AuthUpdate& v) {
        if(!auth_.take(v.generation)) return false;
        v.hasThreshold=hasAuthThreshold_; v.threshold=authThreshold_; return true;
    }
    bool setAuthAck(Generation g,const commandv2::Ack& a) { return auth_.ack(g,a); }
    bool peekAuthAck(SystemAck& a) const { return auth_.peek(a); }
    bool finishAuthAck(Generation g) { return auth_.finish(g); }
    Generation setOnlineReady() { const auto g=nextOrder(); onlineReady_.set(g); return g; }
    bool takeOnlineReady(Generation& g) { return onlineReady_.take(g); }
    bool setOnlineAck(Generation g,const commandv2::Ack& a) { return onlineReady_.ack(g,a); }
    bool peekOnlineAck(SystemAck& a) const { return onlineReady_.peek(a); }
    bool finishOnlineAck(Generation g) { return onlineReady_.finish(g); }
    // Must select and take under the SAME lock, so post-selection supersession
    // cannot process an AUTH threshold ahead of an earlier queued scheduler.
    Lane nextLocalLane() const {
        const Input* cmd=inputs_.front();
        Generation g=cmd ? cmd->order : 0;
        Lane lane=cmd ? Lane::Command : Lane::None;
        if(earlier(auth_.pending(),g)){g=auth_.pending(); lane=Lane::Auth;}
        return earlier(onlineReady_.pending(),g) ? Lane::Online : lane;
    }
    bool reply(const Reply& r) {
        if(!owed_ || !replies_.push(r)){ ++replyFull; return false; }
        --owed_; return true;
    }
    bool unsolicited(const Reply& r) {
        if(replies_.size()+owed_>=kReplies || !replies_.push(r)){ ++replyFull; return false; }
        return true;
    }
    bool takeReply(Reply& r) { return replies_.take(r); }
    bool peekReply(Reply& r) const { return replies_.peek(r); }
    void finishReply() { replies_.drop(); }
    bool event(Snap s) {
        s.offline=!online_;
        if(!events_.push(s)){ ++eventFull; return false; }
        return true;
    }
    bool peekEvent(Snap& s) const { return events_.peek(s); }
    void finishEvent() { events_.drop(); }
    void telemetry(Snap s) { if(pending_) ++coalesced; s.offline=!online_; last_=s; pending_=true; }
    bool takeTelemetry(Snap& s) { if(!pending_) return false; s=last_; pending_=false; return true; }
};
static_assert(sizeof(AuthUpdate)<=16 && sizeof(SystemAck)<=80 && sizeof(SystemLane)<=80,"bounded recovery lanes");
static_assert(sizeof(Input)<=160 && sizeof(Snap)<=64 && sizeof(Reply)<=128,"enforce small bounded copies");
}
