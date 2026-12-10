# Hệ thống báo khói ESP32 · Nhóm 09, HUIT

Ba trạm ở P302, P303 và P304 đo khói (MQ-2), nhiệt độ và độ ẩm (DHT22). Firmware quyết định báo động cục bộ; Node-RED điều phối các trạm; Web SCADA đọc MQTT trực tiếp. **Muốn chạy thử sau khi clone? Bắt đầu ở [Chế độ 1](#offline)**. Không cần khởi động broker, mở Wokwi hay nối thiết bị.

**Sau Phase 4: 540/540 ca kiểm thử phần mềm ngoại tuyến đạt. Phase 5 vẫn HOLD:** chưa xác nhận an toàn phần cứng, mạng triển khai hoặc hiệu năng trên board. Đây là dự án thử nghiệm, không thay cho hệ thống báo cháy đang vận hành.

| Đã kiểm chứng | Phạm vi |
|---|---|
| 68/68 Unity native | Chạy lõi C++ trên máy phát triển, không nạp ESP32. |
| 466/466 JavaScript | 281 ca Node-RED và 185 ca Web. |
| 6/6 E2E ba tầng | Đường chạy C++ thật → function và wiring trong flow export → Web thật, cùng chiều lệnh/ACK ngược lại. |
| Kiểm tra ngoài 540 ca trên | 12/12 function đồng bộ theo byte UTF-8; 56 node, 50 cạnh, 0 đích treo; 25/25 tệp JavaScript hợp lệ cú pháp. |

## Ba tầng làm gì?

1. **Firmware** ([`src/`](src/), [`lib/core/`](lib/core/)): lấy mẫu, lọc EMA, kiểm tra chất lượng và chạy máy trạng thái khói. Mẫu MQ-2 lỗi không phải khói bằng 0 và không được tự nhả báo động đã chốt. Các nhánh `SAFE`, `WARNING`, `ALARM`, `COOLDOWN`, `FAULT` khác nhau; TEST là xung kiểm tra còi 500 ms, không phải bằng chứng đã hết cháy. Firmware xử lý lệnh, trả ACK sau khi tính trạng thái và gửi bù lịch sử khi có mạng.
2. **Node-RED** ([`nodered/functions/`](nodered/functions/), [flow để import](nodered/flows_smoke_detector.json)): giải mã, theo dõi hiện diện và sự cố, áp luật quạt/cảnh báo, lập lịch và định tuyến lệnh. Với 12 function có tệp nguồn riêng, bản trong export phải khớp từng byte. Bốn function chỉ có trong export; dùng `--check` để kiểm, không cần tự dán body vào editor.
3. **Web SCADA Direct** ([`web/`](web/)): trình duyệt theo dõi từng phòng qua MQTT, không lấy số liệu từ dashboard nội bộ của Node-RED. Tách lệnh đã yêu cầu, ACK xác nhận và dữ liệu sống. ACK không phải phép đo độc lập của relay hay còi.

## Từ bản cũ trên main sang bản preview

- **Mở Web mà không thấy số là đúng.** Trang bắt đầu ngoại tuyến với `UNKNOWN` / `N/A`, không tự kết nối `broker.emqx.io`, không điền số đo mặc định. Số 0 đo hợp lệ vẫn là 0; không suy `SAFE` từ heartbeat hoặc thiếu số liệu. Thư viện MQTT và biểu đồ nằm trong repo; không cần CDN, giá trị token nhúng, modal giả lập hoặc nút Reset/Clear Fault từ xa. Xóa biểu đồ trong tab không reset trạm.
- **Kết nối do người dùng chọn.** Mở **Kết nối MQTT**, nhập URL WSS của broker riêng, ví dụ cú pháp `wss://host/mqtt`. Trình duyệt từ chối `ws://` và URL chứa user/password, query hoặc fragment. Nếu mất kết nối, kết nối lại thủ công. Chỉ vai trò operator/admin, kết nối broker và trạm có tin hiện diện sống (`ONLINE`) mới có thể gửi lệnh; không phải cứ bấm **Kết nối** là mở mọi nút. Vai trò trên Web là quy tắc giao diện, không thay cho ACL ở broker.
- **Fan OFF và Buzzer MUTE bị khóa ở hai nơi:** cả nút và hàm gửi lệnh từ chối khi khói đã chốt, trạm ở trạng thái không an toàn/không xác định hoặc còn bằng chứng sơ tán. Qua reconnect, yêu cầu Rule 5 và khóa riêng theo trạm từ ACK sơ tán dương (`evacSafetyHold`) không mất chỉ vì bản tin `SAFE` đầu tiên. Snapshot ACK có thể hết hiệu lực trong khi khóa vẫn còn. Không dùng reload để suy ra đã hết sơ tán.

### Hợp đồng MQTT

Đặt `L = Nhom09/smoke`; `D = L/v2/HUIT_A/F03/<phòng>/<device_id>`. Các ký hiệu này biểu diễn đường dẫn, không phải chuỗi gửi nguyên văn.

| Phòng | Thiết bị | Telemetry, keep-alive, alarm, status và tuyến điều khiển |
|---|---|---|
| P302 | `ESP32_SMOKE_N09_A01` | V2 theo phòng **và** V1 dùng chung cho trạm chính. |
| P303 | `ESP32_SMOKE_N09_A02` | V2 theo phòng; không coi lệnh V1 của A01 là lệnh trạm này. |
| P304 | `ESP32_SMOKE_N09_A03` | V2 theo phòng; không gán dữ liệu cho trạm khác. |

- **34 topic đích danh của Web:** tám hậu tố `telemetry`, `keep_alive`, `event/alarm`, `status`, `history/sync`, `cmd/fan`, `cmd/buzzer`, `cmd/scheduler` ở bốn gốc (L và ba D), cộng `Nhom09/smoke/lwt` và `Nhom09/smoke/middleware/status`. Không wildcard, không subscribe auth thô. LWT chung phải nhận diện trạm bằng `device_id`; trạng thái middleware không thay cho trạng thái trạm. Các tuyến LWT và history chung là ngoại lệ có chủ đích, không biến A02/A03 thành trạm điều khiển V1.
- **Ngưỡng lịch** (giờ UTC+07, theo thứ tự báo động / an toàn): DAY từ 06:00 đến trước 22:00 là **400 / 300 ppm**; NIGHT từ 22:00 đến trước 06:00 là **350 / 262.5 ppm**, không phải 250. Một lần chạy lịch phát ba tuyến D và một bản V1 cho A01 với cùng ID như bản V2 của A01; phân biệt lịch mong muốn, lịch quan sát và lịch ACK xác nhận.
- **Luật cục bộ và sơ tán khác nhau.** Rule 1/2 có thể bật quạt theo `source_mode: auto`, không chiếm MANUAL. `UNMUTE` của Rule 1 vẫn là cục bộ dù ưu tiên CRITICAL. Rule 5 khi khói **> 600 ppm** nhắm các trạm *khác* cùng tòa/tầng; lệnh nhận diện bằng `action: EVAC`, `cmd_class: "CMD-ZONE-EVACUATION"` và `origin_device_id`. Web quan sát lệnh này, không phát lại nó.
- **Lệnh và phản hồi:** trần cho topic/payload đi xuống lần lượt **72 B / 432 B UTF-8**, không đếm ký tự; buffer MQTT firmware **512 B** không có nghĩa payload được dùng trọn 512 B. Lệnh Web có `schema_ver`, `device_id`, `cmd_id`, `source_mode` và `action` hoặc `mode`; QoS 1, không retain. Chỉ đối chiếu ACK phù hợp trạm, tên lệnh, ID, thời hạn và trạng thái áp dụng; phân biệt bị từ chối với hết hạn. QoS đăng ký không nâng QoS của bên phát.
- **History:** formatter phát bản ghi phẳng; **306 B** là kích thước *mẫu chuẩn*, không phải độ dài cố định của mọi bản tin. Hai tuyến `L/history/sync` và `D/history/sync` có thể mang cùng bản ghi. Reader giữ chính xác các chữ số `uint64` (kể cả vượt giới hạn số nguyên an toàn của JavaScript), khử trùng và giữ tối đa **200 bản ghi/nhóm**, tách nhóm vô danh; replay không cập nhật trạng thái sống hoặc EVAC.

**Nếu từng dùng MQTTX:** [collection](tests/mqttx_scenario_collection.json) là tài liệu mẫu hỗn hợp, không phải cấu hình để mở trên mạng thật và không phải bộ 34 topic của Web. Nó vẫn trỏ broker công cộng và có wildcard, raw auth, ví dụ telemetry có trường phiên nhưng thiếu cờ chất lượng/FSM, lệnh chỉ có `source` hoặc thiếu định danh. Các mẫu 24–31 có nhiều trường telemetry hiện hành hơn; nhãn một ca không chứng minh thiết bị đã thực thi. Không replay toàn bộ collection. Lấy [fixture V2](tests/fixtures/mqtt_contract_v2_fixtures.json) và [E2E](tests/e2e_offline_integration.test.js) làm đối chiếu cho topic, trường, kiểu và ACK mới.

<a id="offline"></a>
## Chế độ 1: kiểm thử hoàn toàn ngoại tuyến

Chạy từ gốc bản clone Linux, với Git, Bash, `unshare` (user/network namespace được phép), Node.js có `--test-isolation=none` (đã chạy với **24.19.0**), `g++` hỗ trợ C++17 và PlatformIO Core (`pio` trong PATH). Không cần npm install cho các bộ JS của repo; không cần broker, Wokwi license/key, Telegram hoặc thiết bị. Dùng **clone đủ lịch sử, không dùng `--depth 1`**, để test di trú đọc đúng flow cũ.

**Bản clone không chứa toolchain và cache.** Trước khi ngắt mạng, cài sẵn công cụ hoặc nhận cache tin cậy ngoại tuyến: PlatformIO native + Unity/SCons, và headers ArduinoJson v7 tương thích bản trong `platformio.ini`. Nếu lần đầu tải platform/phụ thuộc thì **đó là bước chuẩn bị có mạng, không phải kiểm thử offline**. Nếu không có cache, một bản clone trống không thể tự tải phụ thuộc trong namespace cô lập. Không phải sao chép cấu hình broker hay khóa của người khác.

- E2E mặc định tìm `.pio/libdeps/esp32dev/ArduinoJson/src/ArduinoJson.h`. Nếu dùng cache riêng hoặc bản archive, đặt `ARDUINOJSON_INCLUDE` bằng đường dẫn **tuyệt đối đến thư mục chứa `ArduinoJson.h`** trước khi chạy, ví dụ `export ARDUINOJSON_INCLUDE=/duong/dan/ArduinoJson/src` (thay bằng đường dẫn thật).
- Trong clone đủ lịch sử, test tự dùng Git. Nếu chạy trên bản sao không có `.git`, từ clone đầy đủ xuất đúng flow gốc rồi truyền đường dẫn tuyệt đối; không dùng export mới thay thế:

```bash
# Chạy trong clone đầy đủ; giữ biến này khi chuyển sang bản sao.
export PHASE3AC_LEGACY_FLOW="$(mktemp /tmp/smoke-legacy-flow.XXXXXXXX)"
git show 4dc8fd64b6e003316dd0c4a998b830b72e757969:nodered/flows_smoke_detector.json > "$PHASE3AC_LEGACY_FLOW"
# Sau khi test xong: rm -- "$PHASE3AC_LEGACY_FLOW"; unset PHASE3AC_LEGACY_FLOW
```

Chạy bốn kiểm tra dưới đây. Ba lệnh đầu cũng có thể chạy trong một shell `unshare -Urn bash`; lệnh E2E **bắt buộc** ở namespace mạng riêng. Để soi cú pháp của cả Web và test, dùng lệnh cuối ở clone Git.

```bash
pio test -e native --verbose
node nodered/scripts/sync_functions.js --check
node --test --test-isolation=none nodered/tests/*.test.js web/tests/*.test.js
unshare -Urn node --test --test-isolation=none tests/e2e_offline_integration.test.js
git ls-files -z '*.js' | xargs -0 -n 1 node --check
```

E2E khởi động ba tiến trình C++, chạy function body và wires từ JSON export rồi nạp `web/util.js`, `web/app.js` và ID từ HTML. Đồng hồ, cảm biến, GPIO, broker và DOM được mô phỏng. Credential thử chỉ dùng trong RAM hoặc tệp build riêng dưới `/tmp`; ba binary trạm được dọn khi suite kết thúc bình thường. Script bridge có thể để lại thư mục nguồn trung gian dưới `/tmp`; PlatformIO cũng có thể ghi cache/build cục bộ. Không có bước nào cần đọc/ghi license Wokwi, lấy `TELEGRAM_TOKEN` của máy hay thay cấu hình broker đang chạy. Sáu E2E kiểm: (1) mở bộ đọc trước, đồng bộ ba trạm; (2) chất lượng mẫu và vòng đời báo động; (3) Rule 5 và bản phục hồi cũ đến muộn; (4) lịch và thứ tự AUTH/ACK qua reconnect; (5) liên động và xung TEST; (6) lịch sử, khử trùng và reboot.

## Chế độ 2: mô phỏng nối mạng trong môi trường thử riêng

**Không dùng cấu hình nguyên bản để chạy trên broker công cộng.** Việc Web không tự kết nối **không** có nghĩa firmware/flow đã bỏ endpoint cũ. Dùng broker cục bộ, flow/profile Node-RED riêng và danh tính thử riêng; không nối vào hệ thống đang vận hành. Không cần thực hiện mục này để đạt 540 test.

1. **Chuẩn bị broker riêng trước khi chạy producer.** Chỉ mở các listener thử cần thiết trong mạng cô lập. Web dùng WSS với chứng thư tin cậy; firmware hiện dùng `WiFiClient` + PubSubClient, không mặc nhiên hỗ trợ TLS chỉ bằng cách đổi port. Nếu môi trường bắt buộc TLS đầu cuối cho ESP32 và chưa chứng minh được đường kết nối thích hợp, dừng ở offline. Vai trò trên trang không cấp quyền ở broker.
2. **Trên bản cấu hình thử của riêng bạn**, đặt Wi-Fi, `MQTT_BROKER`, `MQTT_PORT` và các tuyến ở [`src/config.h`](src/config.h). Giá trị gửi xác thực firmware hiện ở [`src/main.cpp`](src/main.cpp); allowlist đối ứng ở [`auth_service.js`](nodered/functions/auth_service.js) và bản export. Không chép giá trị mẫu thành credential triển khai. Để nguyên dịch vụ/version cũ, ưu tiên **broker khác**. Nếu buộc dùng chung hạ tầng thử, cần namespace, credential và ACL riêng trên broker; đổi nhất quán prefix ở **cả** firmware, subscriptions/wiring Node-RED và bảng tuyến Web. Chỉ đổi hai tệp hoặc đổi token không cách ly topic. Không commit giá trị riêng.
3. **Node-RED:** mở instance/thư mục người dùng mới, không ghi đè flow đang dùng. Cài palette tương thích các node dashboard đời cũ `ui_*` (node-red-dashboard); import [flow](nodered/flows_smoke_detector.json). **Trước Deploy**, đổi cấu hình MQTT broker trong flow sang broker thử, kiểm cả LWT và tuyến middleware. Nếu chủ động chỉnh nguồn của 12 function trong bản thử, đồng bộ bằng `node nodered/scripts/sync_functions.js --apply` rồi `--check` **trước khi import**; `--apply` ghi file export, không phải lệnh chạy test. Không bật Telegram khi thử mặc định. Thiếu `TELEGRAM_TOKEN` **hoặc** `TELEGRAM_CHAT_ID` thì không gửi HTTP; thông báo đã lọc đi đường cục bộ tới debug của flow, không phải lỗi xác thực trạm.
4. **Web:** mở [`web/index.html`](web/index.html) trong trình duyệt hoặc phục vụ thư mục `web/` từ máy cục bộ. Ở **Kết nối MQTT**, nhập endpoint WSS đã duyệt. Mở Web/Node-RED và đăng ký các tuyến trước khi khởi động mô phỏng để quan sát liệu dữ liệu sống và ACK có đến đúng trạm.
5. **Wokwi:** dùng extension/license cục bộ đã có, không đưa license vào repo. Sau khi đã cách ly cấu hình, chạy `pio run -e esp32dev` để **build**, không upload. [`wokwi.toml`](wokwi.toml) trỏ tới `.pio/build/esp32dev/firmware.bin` và `firmware.elf` cùng thư mục (A01); sơ đồ là [`diagram.json`](diagram.json). Chọn **Wokwi: Start Simulator** trong VS Code. Broker thử phải truy cập được từ mạng của mô phỏng qua đường đã cấu hình; `localhost` của máy phát triển không tự động là broker của ESP32 mô phỏng. `esp32dev_a02` và `esp32dev_a03` là hai môi trường build riêng, không phải hai board tự khởi động cùng một cấu hình Wokwi.

## Cây tệp trong Git

Danh sách dưới đây nhóm các tệp cùng thư mục; `git ls-files` cho danh sách từng đường dẫn trong bản clone.

| Vị trí | Tệp được theo dõi |
|---|---|
| Gốc | `.gitignore`, `README.md`, `diagram.json`, `main.cpp` (bản tham chiếu ở gốc, không phải entry point PlatformIO), `platformio.ini`, `wokwi.toml` |
| `src/` | `bounded_net_client.h`, `config.h`, `fsm.cpp`, `fsm.h`, `main.cpp`, `offline_buffer.cpp`, `offline_buffer.h`, `sensors.cpp`, `sensors.h` |
| `lib/core/` | `backoff.h`, `cmd_parse.h`, `command_v2.h`, `ema_filter.h`, `fsm_core.cpp`, `fsm_core.h`, `health.h`, `mqtt_bounds.h`, `net_bridge.h`, `net_liveness.h`, `netutil.h`, `offline_delivery.h`, `ring_buffer.h`, `thresholds.h` |
| `nodered/` | `flows_smoke_detector.json` |
| `nodered/functions/` | `alert_dispatcher.js`, `auth_service.js`, `command_dispatcher.js`, `core_engine.js`, `parse_alarm.js`, `parse_history_sync.js`, `parse_keepalive.js`, `parse_lwt.js`, `parse_status.js`, `parse_telemetry.js`, `scheduler_tick.js`, `ui_dashboard_adapter.js` |
| `nodered/scripts/` | `sync_functions.js` |
| `nodered/tests/` | `drift.test.js`, `engine.test.js`, `flow_integration.test.js`, `harness.js`, `mqtt_contract_fixtures.test.js` |
| `web/` | `app.js`, `index.html`, `style.css`, `util.js` |
| `web/libs/` | `chart.umd.min.js`, `mqtt.min.js` |
| `web/tests/` | `direct_dashboard.test.js`, `util.test.js` |
| `test/` | `test_core.cpp` (Unity native) |
| `tests/` | `e2e_firmware_bridge.cpp`, `e2e_offline_integration.test.js`, `mqttx_scenario_collection.json` |
| `tests/fixtures/` | `mqtt_contract_v2_fixtures.json` |
| `logs/` | `.gitkeep` |

## Phase 5: điều kiện để thử phần cứng

**Chỉ lập kế hoạch bench có kiểm soát.** Kiểm thử offline không chứng nhận độ trễ thật, đầu ra vật lý, bảo mật mạng hay khả năng dùng cho báo cháy thực tế. Reload mất RAM của tab; telemetry chưa có `evac_active`/`boot_id`; Rule 5 chưa phát cursor xác định thứ tự tại nguồn. Không xem SAFE cục bộ, ACK hay reload là bằng chứng đã hết sơ tán.

- [ ] Dùng bench độc lập, nguồn giới hạn dòng và tải giả phù hợp; ghi ID trạm, bản firmware và người có quyền dừng. Không nối hệ thống báo cháy đang hoạt động, không dùng lửa/khói tự tạo.
- [ ] MQ-2 và DHT22: phân biệt zero thật, lỗi và thiếu mẫu; đối chiếu ngưỡng DAY/NIGHT và việc giữ ALARM khi mất mẫu/kết nối.
- [ ] Đo thực tế relay/quạt, còi/LEDC và nút độc lập với UI/ACK; ghi thời gian TEST 500 ms, liên động và phục hồi.
- [ ] Broker cục bộ: thử WSS/TLS, xác minh chứng thư, ACL và vòng đời credential; đo retain, LWT, QoS/duplicate qua reconnect bằng trình duyệt thật.
- [ ] Đo watchdog, heap/stack, độ trễ vòng lặp, DNS/TCP và backlog history. Dừng nếu không còn quan sát được hoặc đầu ra không khớp; chỉ xem xét triển khai sau duyệt riêng.
