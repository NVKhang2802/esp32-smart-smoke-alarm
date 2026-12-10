# Hệ thống báo khói ESP32 · Nhóm 09, HUIT

**Chạy thử:** sau khi chuẩn bị phụ thuộc và dựng bundle, chạy `node sim3d/server/index.js`, mở **http://127.0.0.1:4173/** trong Brave. [Ba bước cho bản clone sạch](#demo-3d) ở bên dưới. Bạn không cần board, broker, Node-RED đang chạy hay Wokwi để xem ba phòng phản ứng với cùng một sự cố.

**Mốc kiểm chứng phần mềm ngoại tuyến (cổng 3D-4B): 558/558 test PASS.** Đây là hệ thống thử nghiệm, không thay thế báo cháy được chứng nhận. **Phase 5 vẫn HOLD** đối với thiết bị, mạng và triển khai thực tế.

| Bộ kiểm thử | Kết quả và ý nghĩa |
|---|---|
| Unity native | 68/68 · lõi firmware C++ chạy trên máy phát triển |
| Node-RED + Web JS | 466/466 · 281 ca Node-RED và 185 ca Web |
| E2E ba tầng | 6/6 · từ C++ qua flow export đến Web, và từ lệnh Web tới ACK |
| Server 3D | 6/6 · cầu firmware, vật lý, HTTP/WS loopback |
| Client 3D | 12/12 · bundle, công cụ, âm thanh, hai màn hình, camera và bầu trời |
| Kiểm tra riêng, không cộng vào 558 | SSOT 12/12 body khớp từng byte, 56 node/50 cạnh/0 đích treo; `node --check` 31/31 tệp JS tracked |

## Bốn tầng: mô phỏng đầu vào, không mô phỏng lại quyết định báo cháy

Lần theo một đám cháy ở P302: nguồn lửa thay đổi mẫu ở cảm biến → firmware trạm quyết định ALARM → Node-RED có thể yêu cầu sơ tán trạm khác → Web SCADA hiện báo động, ACK và khóa điều khiển. Cảnh 3D chỉ hiển thị kết quả; di chuyển hay xóa ngọn lửa không đặt trạm về SAFE.

| Tầng | Phần chạy trong demo | Phân biệt dữ liệu và quyết định |
|---|---|---|
| 0 · Vật lý và cảnh 3D | [Host vật lý](sim3d/server/physics.js) mô hình hóa ba phòng P302/A01, P303/A02, P304/A03, chung hành lang Zone F03. [Client](sim3d/client/src/App.tsx) vẽ bằng React Three Fiber + Three.js, đóng gói tĩnh bằng Vite. | Lửa, người, dây cảm biến và đồng hồ là đầu vào mô phỏng. Mô hình không hiệu chuẩn để dự đoán lan khói thật. |
| 1 · Firmware ESP32 | [Cầu C++17](sim3d/server/sim_firmware_bridge.cpp) chạy mã sản phẩm từ [lib/core/](lib/core/) và [src/](src/), kể cả debounce nút GPIO và handler `LOCAL_SILENCE_60S`. | Firmware lọc EMA, kiểm chất lượng, chạy FSM, điều khiển quạt/còi và trả ACK sau khi tính lại trạng thái. MQ-2 lỗi không phải 0 ppm và không tự nhả ALARM. TEST là xung còi 500 ms, không chứng minh đã hết cháy. |
| 2 · Node-RED | Host nạp function body và wiring từ [flow export thật](nodered/flows_smoke_detector.json): 56 node, 12 function có [nguồn riêng](nodered/functions/) và 4 function chỉ có trong export. | Flow theo dõi hiện diện, điều phối lệnh/luật và lịch. Không cần mở trình biên tập Node-RED hay dán body để demo. |
| 3 · Web SCADA Direct | [Bridge](sim3d/server/scada-bridge.html) nhúng nguyên bản [web/index.html](web/index.html) cùng [web/app.js](web/app.js). | Web là MQTT reader độc lập, phân biệt yêu cầu, ACK và trạng thái sống; không lấy số từ HUD 3D. ACK không phải phép đo cơ điện. |

**Hai kết nối, một origin.** `/ws/sim` nhận lệnh mô phỏng và trả snapshot của host. Virtual MQTT Broker chạy trong RAM; `/ws/mqtt` là adapter **JSON qua WebSocket** cho Web SCADA, không phải MQTT binary hoặc broker thiết bị thật. Mở Split-Screen sẽ nạp `/scada-bridge.html` → `/web/index.html` cùng host:port. Không chuyển online khi ngắt kết nối, không dùng license Wokwi, không đọc `TELEGRAM_TOKEN` để chạy demo, không kết nối broker công cộng, Node-RED cổng 1880 hay broker WSS đang cấu hình trên máy. Không mở port LAN. Một host chia sẻ một thế giới mô phỏng giữa các tab; trạng thái tab không phải nguồn xác thực.

<a id="demo-3d"></a>
## Demo 3D trên Fedora: chuẩn bị → dựng → chạy

**A. Chuẩn bị một lần cho bản clone sạch.** Cần Node.js 24 (bản kiểm chứng 24.19.0), npm, Bash, `g++` hỗ trợ C++17, Brave/Chromium có WebGL2 và header ArduinoJson v7. Có thể dùng cache của PlatformIO tại `.pio/libdeps/esp32dev/ArduinoJson/src`, hoặc đặt `ARDUINOJSON_INCLUDE` bằng đường dẫn tuyệt đối đến thư mục chứa `ArduinoJson.h`. Riêng bộ test Unity cần PlatformIO Core + platform native/Unity/SCons. Git không mang theo `sim3d/client/node_modules/` hoặc `sim3d/client/dist/`. Từ gốc repo, chọn **một** cách chuẩn bị theo lockfile:

- Đã có đầy đủ cache npm tin cậy: `(cd sim3d/client && npm ci --offline)`. Nếu thiếu gói, chuẩn bị cache trước; không bỏ `--offline` để tự chuyển sang mạng.
- Chỉ khi bạn chủ động cho phép tải phụ thuộc: `(cd sim3d/client && npm ci)`. Đây là bước chuẩn bị **có thể cần mạng**, không phải một phần chạy demo ngoại tuyến. Bỏ qua bước cài lại trên checkout đã có đúng phụ thuộc.

**B. Dựng bundle production vào `sim3d/client/dist/`.** Sau bước A, chạy từ gốc repo, không dùng CDN hoặc tải gói:

```bash
(cd sim3d/client && ./node_modules/.bin/tsc --noEmit && ./node_modules/.bin/vite build)
```

Vite cảnh báo chunk Three.js khoảng **706,8 kB**. Đây là cảnh báo kích thước bundle, không phải lỗi build.

**C. Chạy demo bằng một lệnh**, cũng từ gốc repo:

```bash
node sim3d/server/index.js
```

Mở **http://127.0.0.1:4173/**. Nếu cổng bận, dùng `SIM3D_PORT=4174 node sim3d/server/index.js` rồi mở `http://127.0.0.1:4174/`. Host chỉ chấp nhận loopback (mặc định `127.0.0.1`); không dùng `file://`, cổng Vite dev khác hoặc dịch vụ ngoài. Đợi ba trạm xuất hiện. **Ctrl+C** trong terminal để dừng host.

**Đối chiếu trực tiếp với mã:** bố trí phòng và điều kiện người tự về ở `sim3d/server/physics.js:5–13,160–179`; cầu firmware và xử lý nút ở `sim3d/server/sim_firmware_bridge.cpp:44,209` và `src/main.cpp:378,574`; nạp flow gốc tại `sim3d/server/runtime.js:19`; đường Web SCADA tại `sim3d/server/scada-bridge.html:10–23,39`. Giờ lịch do `nodered/functions/scheduler_tick.js:3–4` quyết định, hệ số ngưỡng an toàn nằm ở `lib/core/thresholds.h:11–15`, giới hạn byte ở `lib/core/mqtt_bounds.h:11`.

### Thử ngay: một sự cố qua cả bốn tầng

1. Bật **Split-Screen SCADA**; chọn 60/40 hoặc 50/50. Bấm **Cháy liên phòng** (`cross-zone`) khi đồng hồ đang chạy; có thể chọn tốc độ 5×. P302 lên ALARM, Node-RED phát Rule 5; Web SCADA ghi nhận EVAC ở P303/P304, các nút MUTE và Fan OFF bị khóa khi còn bằng chứng nguy hiểm.
2. Mở **Gói tin Wire công khai** và lọc theo trạm/tuyến. Host giữ tối đa 192 gói; bảng hiển thị 30 gói khớp gần nhất. Xem `wire` dạng chuỗi gốc để không làm tròn ID `uint64`. Gói xuất hiện ở đây không đồng nghĩa Web đã nhận hay firmware đã thực thi.
3. Chọn **Dọn hiện trường**. Host dập nguồn, gỡ chaos, khôi phục các kết nối/dây và nền cảm biến cần thiết; không xóa người, không reboot, không xóa chốt firmware và không tự trả SAFE. Theo dõi chính trạm và SCADA trong quá trình phục hồi.

### Điều khiển để tự thử nghiệm

| Thao tác | Kết quả |
|---|---|
| **1** Chọn/Kéo; **2** Thả Lửa; **3** Thả Người | Click sàn để đặt theo công cụ. Khi kéo vật, chỉ nhả chuột mới gửi lệnh di chuyển. **Escape** bỏ chọn/hủy kéo, **Delete/Backspace** xóa vật đang chọn. |
| **4** Kìm cắt dây; nút trên hộp | Cắt/nối MQ-2 hoặc DHT22 ở từng trạm. Cảm biến chỉ đổi trạng thái theo nhịp lấy mẫu firmware. Click nút hộp để thử debounce và `LOCAL_SILENCE_60S` thật trong firmware mô phỏng. |
| **5** Di chuyển góc nhìn/Bàn tay | Kéo trái để pan trong biên ba phòng; ở công cụ khác, giữ **Ctrl** hoặc dùng chuột phải. Pan không đặt lửa/người, không kéo vật hay bấm nút hộp. **R / Về giữa** khôi phục góc nhìn. |
| Inspector Lửa/Người | Slider Nhiệt/Khói gửi thông số nguồn; **0/0** để host xóa lửa, không xóa ALARM. **Tự quay lại khi SAFE** còn đòi hỏi chính trạm đã hết EVAC; **Thủ công** không ép đổi trạng thái trạm. **Đi lại nhẹ** chỉ là chuyển động hiển thị lúc người còn hiện diện. |
| Web Audio LEDC | Mặc định tắt; phải bấm bật âm. Còi mô phỏng bám `oracle.hz` khi còn kết nối, không pause, `oracle.buzzer === true`, không muted và Hz dương. Ngắt trạm đó khi im còi/Hz = 0; trạm khác có thể còn kêu. |
| Hạ tầng/Chaos/Đồng hồ | Bật/tắt Wi-Fi từng trạm hoặc broker **ảo**, reboot trạm, đổi nền cảm biến, giữ ACK/thả rơi EVAC trên đường tới Web. Nhảy **22:00 ↔ 06:00**: trăng/mặt trời, nền và đèn đổi theo `snapshot.nowMs` (UTC+07). **Trời & Ánh sáng** và **Quay lặn/mọc mượt** chỉ đổi hình ảnh, không sửa ngưỡng, FSM hay lịch Rule 3. |

Mười kịch bản 1-click theo thứ tự của host: (1) `small-fire` cháy nhỏ, (2) `smoke-only` chỉ khói, (3) `hot-fire` cháy nóng, (4) `cross-zone` cháy liên phòng, (5) `extinguish` dập nguồn, (6) `mq2-fault` lỗi MQ-2, (7) `dht-fault` lỗi DHT22, (8) `wifi-gap` đổi kết nối Wi-Fi A01, (9) `night` 22:00, (10) `day` 06:00. Mỗi lần bấm gửi một yêu cầu cho host, không phải đặt lại thế giới.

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
## Kiểm thử tự động thuần ngoại tuyến

Tại gốc **clone đầy đủ lịch sử** (không `--depth 1`), chuẩn bị bộ công cụ/cache ở bước A, `git`, `unshare` cho phép user/network namespace và lệnh `ip` (iproute2/iproute). Dùng một checkout thử hoặc bản sao nếu không muốn tạo sản phẩm build cục bộ. Phải có sẵn header ArduinoJson v7, platform native, Unity/SCons và các phụ thuộc client; khi thiếu cache, dừng chứ không đổi sang mạng thật.

Xuất flow di trú nguyên bản **trước** khi vào bản sao không có Git; không dùng export hiện tại thay thế. Nếu header ở vị trí khác, chỉnh `ARDUINOJSON_INCLUDE` thành đường dẫn tuyệt đối đúng trước khi chạy. Tệp danh sách dưới đây lấy đúng 31 JS tracked, không quét `node_modules` hay bundle.

```bash
# Từ gốc clone đầy đủ. Hai tệp tạm dưới quyền của riêng bạn.
export PHASE3AC_LEGACY_FLOW="$(mktemp /tmp/smoke-legacy.XXXXXXXX)"
export JS_MANIFEST="$(mktemp /tmp/smoke-js.XXXXXXXX)"
git show 4dc8fd6:nodered/flows_smoke_detector.json > "$PHASE3AC_LEGACY_FLOW"
git ls-files -z -- '*.js' > "$JS_MANIFEST"
export ARDUINOJSON_INCLUDE="${ARDUINOJSON_INCLUDE:-$PWD/.pio/libdeps/esp32dev/ArduinoJson/src}"
test -s "$PHASE3AC_LEGACY_FLOW" && test -s "$JS_MANIFEST" &&
  test -f "$ARDUINOJSON_INCLUDE/ArduinoJson.h" &&
  TMPDIR=/tmp unshare -Urn bash -euo pipefail <<'OFFLINE'
ip link set dev lo up
(cd sim3d/client && ./node_modules/.bin/tsc --noEmit && ./node_modules/.bin/vite build)
node --test --test-isolation=none sim3d/client/tests/client_build_and_ws.test.js
node --test --test-isolation=none sim3d/server/tests/sim3d_server.test.js
node --test --test-isolation=none nodered/tests/*.test.js web/tests/*.test.js
node --test --test-isolation=none tests/e2e_offline_integration.test.js
pio test -e native --verbose
node nodered/scripts/sync_functions.js --check
xargs -0 -n 1 node --check < "$JS_MANIFEST"
OFFLINE
```

Mỗi suite phải thoát 0; tổng **12 + 6 + 466 + 6 + 68 = 558**, không tính lại đồng bộ SSOT và cú pháp. Giữ `TMPDIR=/tmp` vì guard của suite server yêu cầu thư mục dựng riêng dưới temp root này. `unshare -Urn` tách mạng thật; chỉ bật loopback **bên trong** namespace. C++ dùng ba tiến trình trạm, Node-RED dùng body/wires trong export, Web dùng JS và ID DOM thật; đồng hồ, cảm biến/GPIO, broker và DOM test được mô phỏng. Sáu E2E bao phủ mở reader trước, vòng đời báo động, Rule 5/khôi phục cũ đến muộn, AUTH/ACK qua reconnect, liên động/TEST, và history/reboot. CLI/test có thể tạo dữ liệu build trong thư mục tạm và cache PlatformIO; không yêu cầu credential triển khai. Khi xong: `rm -- "$JS_MANIFEST" "$PHASE3AC_LEGACY_FLOW"`, rồi `unset JS_MANIFEST PHASE3AC_LEGACY_FLOW`.

## Chế độ 2: mô phỏng nối mạng trong môi trường thử riêng

**Không dùng cấu hình nguyên bản để chạy trên broker công cộng.** Việc Web không tự kết nối **không** có nghĩa firmware/flow đã bỏ endpoint cũ. Dùng broker cục bộ, flow/profile Node-RED riêng và danh tính thử riêng; không nối vào hệ thống đang vận hành. Không cần thực hiện mục này để chạy demo 3D hoặc đạt 558 test ngoại tuyến.

1. **Chuẩn bị broker riêng trước khi chạy producer.** Chỉ mở các listener thử cần thiết trong mạng cô lập. Web dùng WSS với chứng thư tin cậy; firmware hiện dùng `WiFiClient` + PubSubClient, không mặc nhiên hỗ trợ TLS chỉ bằng cách đổi port. Nếu môi trường bắt buộc TLS đầu cuối cho ESP32 và chưa chứng minh được đường kết nối thích hợp, dừng ở offline. Vai trò trên trang không cấp quyền ở broker.
2. **Trên bản cấu hình thử của riêng bạn**, đặt Wi-Fi, `MQTT_BROKER`, `MQTT_PORT` và các tuyến ở [`src/config.h`](src/config.h). Giá trị gửi xác thực firmware hiện ở [`src/main.cpp`](src/main.cpp); allowlist đối ứng ở [`auth_service.js`](nodered/functions/auth_service.js) và bản export. Không chép giá trị mẫu thành credential triển khai. Để nguyên dịch vụ/version cũ, ưu tiên **broker khác**. Nếu buộc dùng chung hạ tầng thử, cần namespace, credential và ACL riêng trên broker; đổi nhất quán prefix ở **cả** firmware, subscriptions/wiring Node-RED và bảng tuyến Web. Chỉ đổi hai tệp hoặc đổi token không cách ly topic. Không commit giá trị riêng.
3. **Node-RED:** mở instance/thư mục người dùng mới, không ghi đè flow đang dùng. Cài palette tương thích các node dashboard đời cũ `ui_*` (node-red-dashboard); import [flow](nodered/flows_smoke_detector.json). **Trước Deploy**, đổi cấu hình MQTT broker trong flow sang broker thử, kiểm cả LWT và tuyến middleware. Nếu chủ động chỉnh nguồn của 12 function trong bản thử, đồng bộ bằng `node nodered/scripts/sync_functions.js --apply` rồi `--check` **trước khi import**; `--apply` ghi file export, không phải lệnh chạy test. Không bật Telegram khi thử mặc định. Thiếu `TELEGRAM_TOKEN` **hoặc** `TELEGRAM_CHAT_ID` thì không gửi HTTP; thông báo đã lọc đi đường cục bộ tới debug của flow, không phải lỗi xác thực trạm.
4. **Web:** mở [`web/index.html`](web/index.html) trong trình duyệt hoặc phục vụ thư mục `web/` từ máy cục bộ. Ở **Kết nối MQTT**, nhập endpoint WSS đã duyệt. Mở Web/Node-RED và đăng ký các tuyến trước khi khởi động mô phỏng để quan sát liệu dữ liệu sống và ACK có đến đúng trạm.
5. **Wokwi:** dùng extension/license cục bộ đã có, không đưa license vào repo. Sau khi đã cách ly cấu hình, chạy `pio run -e esp32dev` để **build**, không upload. [`wokwi.toml`](wokwi.toml) trỏ tới `.pio/build/esp32dev/firmware.bin` và `firmware.elf` cùng thư mục (A01); sơ đồ là [`diagram.json`](diagram.json). Chọn **Wokwi: Start Simulator** trong VS Code. Broker thử phải truy cập được từ mạng của mô phỏng qua đường đã cấu hình; `localhost` của máy phát triển không tự động là broker của ESP32 mô phỏng. `esp32dev_a02` và `esp32dev_a03` là hai môi trường build riêng, không phải hai board tự khởi động cùng một cấu hình Wokwi.

## Cấu trúc dự án: đủ 92 tệp Git theo dõi

Danh sách từng đường dẫn, đúng theo `git ls-files` tại mốc Phase 3D-4B. `src/main.cpp` là entry point PlatformIO; `main.cpp` ở gốc là bản tham chiếu. Các thư mục build/cache và hồ sơ kiểm toán không thuộc danh sách này.

```text
.gitignore
README.md
diagram.json
lib/core/backoff.h
lib/core/cmd_parse.h
lib/core/command_v2.h
lib/core/ema_filter.h
lib/core/fsm_core.cpp
lib/core/fsm_core.h
lib/core/health.h
lib/core/mqtt_bounds.h
lib/core/net_bridge.h
lib/core/net_liveness.h
lib/core/netutil.h
lib/core/offline_delivery.h
lib/core/ring_buffer.h
lib/core/thresholds.h
logs/.gitkeep
main.cpp
nodered/flows_smoke_detector.json
nodered/functions/alert_dispatcher.js
nodered/functions/auth_service.js
nodered/functions/command_dispatcher.js
nodered/functions/core_engine.js
nodered/functions/parse_alarm.js
nodered/functions/parse_history_sync.js
nodered/functions/parse_keepalive.js
nodered/functions/parse_lwt.js
nodered/functions/parse_status.js
nodered/functions/parse_telemetry.js
nodered/functions/scheduler_tick.js
nodered/functions/ui_dashboard_adapter.js
nodered/scripts/sync_functions.js
nodered/tests/drift.test.js
nodered/tests/engine.test.js
nodered/tests/flow_integration.test.js
nodered/tests/harness.js
nodered/tests/mqtt_contract_fixtures.test.js
platformio.ini
sim3d/client/.gitignore
sim3d/client/index.html
sim3d/client/package-lock.json
sim3d/client/package.json
sim3d/client/src/App.tsx
sim3d/client/src/audio/buzzerAudio.ts
sim3d/client/src/components/DemoPanels.tsx
sim3d/client/src/demo/demoControls.ts
sim3d/client/src/main.tsx
sim3d/client/src/net/simClient.ts
sim3d/client/src/scene/CelestialSky.tsx
sim3d/client/src/scene/Esp32Unit.tsx
sim3d/client/src/scene/FireEntity.tsx
sim3d/client/src/scene/PersonEntity.tsx
sim3d/client/src/scene/RoomsArchitecture.tsx
sim3d/client/src/scene/Scene3D.tsx
sim3d/client/src/scene/celestial.ts
sim3d/client/src/scene/interaction.ts
sim3d/client/src/styles.css
sim3d/client/src/types/sim.ts
sim3d/client/tests/client_build_and_ws.test.js
sim3d/client/tsconfig.json
sim3d/client/vite.config.ts
sim3d/server/index.js
sim3d/server/physics.js
sim3d/server/runtime.js
sim3d/server/scada-bridge.html
sim3d/server/sim_firmware_bridge.cpp
sim3d/server/tests/sim3d_server.test.js
sim3d/server/ws_minimal.js
src/bounded_net_client.h
src/config.h
src/fsm.cpp
src/fsm.h
src/main.cpp
src/offline_buffer.cpp
src/offline_buffer.h
src/sensors.cpp
src/sensors.h
test/test_core.cpp
tests/e2e_firmware_bridge.cpp
tests/e2e_offline_integration.test.js
tests/fixtures/mqtt_contract_v2_fixtures.json
tests/mqttx_scenario_collection.json
web/app.js
web/index.html
web/libs/chart.umd.min.js
web/libs/mqtt.min.js
web/style.css
web/tests/direct_dashboard.test.js
web/tests/util.test.js
web/util.js
wokwi.toml
```

## Phase 5: điều kiện để thử phần cứng

**Chỉ lập kế hoạch bench có kiểm soát.** Kiểm thử offline không chứng nhận độ trễ thật, đầu ra vật lý, bảo mật mạng hay khả năng dùng cho báo cháy thực tế. Mức âm loa, hiệu năng GPU vật lý, phần cứng ESP32/MQ-2/DHT22 và TLS/WSS/ACL/QoS trên hạ tầng thật vẫn **HOLD cho Phase 5**. Reload mất RAM của tab; telemetry chưa có `evac_active`/`boot_id`; Rule 5 chưa phát cursor xác định thứ tự tại nguồn. Không xem SAFE cục bộ, ACK hay reload là bằng chứng đã hết sơ tán.

Bundle React DOM khóa phiên bản chứa 13 chuỗi `dangerouslySetInnerHTML` nội bộ; không có điểm gọi từ mã ứng dụng 3D. Cảnh báo chunk Three.js là ghi chú kích thước, không phải lỗi CSP hay bằng chứng về FPS trên GPU thật.

- [ ] Dùng bench độc lập, nguồn giới hạn dòng và tải giả phù hợp; ghi ID trạm, bản firmware và người có quyền dừng. Không nối hệ thống báo cháy đang hoạt động, không dùng lửa/khói tự tạo.
- [ ] MQ-2 và DHT22: phân biệt zero thật, lỗi và thiếu mẫu; đối chiếu ngưỡng DAY/NIGHT và việc giữ ALARM khi mất mẫu/kết nối.
- [ ] Đo thực tế relay/quạt, còi/LEDC và nút độc lập với UI/ACK; ghi thời gian TEST 500 ms, liên động và phục hồi.
- [ ] Broker cục bộ: thử WSS/TLS, xác minh chứng thư, ACL và vòng đời credential; đo retain, LWT, QoS/duplicate qua reconnect bằng trình duyệt thật.
- [ ] Đo watchdog, heap/stack, độ trễ vòng lặp, DNS/TCP và backlog history. Dừng nếu không còn quan sát được hoặc đầu ra không khớp; chỉ xem xét triển khai sau duyệt riêng.
