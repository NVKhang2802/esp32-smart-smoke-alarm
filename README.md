# Hệ thống Báo khói Cảnh báo sớm ESP32 · 3D Digital Twin (Nhóm 09 · HUIT)

> **Hệ thống giám sát & cảnh báo cháy sớm đa vùng (3 phòng `P302`, `P303`, `P304` · Tầng 3 / `HUIT_A/F03`)** vận hành **mã firmware C++17 ESP32 thật**, **Node-RED Middleware 56 node**, **Web SCADA Direct** (có nút **Giả lập** theo từng phòng) và **3D Digital Twin 4 tầng** tích hợp sẵn.
>
> **Mốc kiểm chứng phần mềm ngoại tuyến (cổng 3D-4B): `558/558` test PASS.** Đây là **hệ thống thử nghiệm học thuật**, không thay thế thiết bị báo cháy được chứng nhận. **Phase 5 vẫn HOLD** đối với phần cứng, mạng và triển khai thực tế.

> [!TIP]
> **Gợi ý cho Giảng viên chấm & test thử nhanh:**
> - **Cách nhanh nhất (khuyên dùng):** Chạy **1 lệnh** theo [Chế độ 1 — 3D Digital Twin 4 tầng](#demo-3d) rồi mở **http://127.0.0.1:4173/** để thử đủ 3 phòng (`P302/A01`, `P303/A02`, `P304/A03`), **Rule 5 sơ tán liên vùng**, **Web SCADA Split-Screen** và nút **Giả lập** mà không cần board ESP32, Wokwi hay broker ngoài.
> - **Nếu cần kiểm tra từng nền tảng rời:** Xem [Chế độ 2 — 4 nền tảng rời (Wokwi · Node-RED · MQTTX · Web SCADA)](#che-do-2).
> - **Kịch bản chấm điểm gợi ý:** Thực hiện tuần tự 4 màn tại [Kịch bản Test thực hành cho Giảng viên](#kich-ban-test) hoặc xem tài liệu minh họa chi tiết tại [Hướng dẫn Demo PDF](docs/Huong_Dan_Demo_Dot2_3Phong_Rule5_3D.pdf).

---

## Mục lục

1. [Tổng quan & Trạng thái kiểm chứng](#tong-quan)
2. [Kiến trúc 4 tầng & Nguyên tắc thiết kế](#kien-truc)
3. [Hướng dẫn Chạy thử cho Giảng viên](#chay-thu)
   - [Chế độ 1 (Khuyên dùng) — 3D Digital Twin 4 tầng tích hợp](#demo-3d)
   - [Chế độ 2 — 4 nền tảng rời: Wokwi · Node-RED · MQTTX · Web SCADA](#che-do-2)
4. [Kịch bản Test thực hành cho Giảng viên](#kich-ban-test)
5. [Hợp đồng MQTT V2/V1 & Đặc tả kỹ thuật](#hop-dong-mqtt)
6. [Kiểm thử tự động thuần ngoại tuyến](#offline)
7. [Cấu trúc dự án](#cau-truc)
8. [Giới hạn kỹ thuật & Phase 5 HOLD](#phase-5)

---

<a id="tong-quan"></a>
## 1. Tổng quan & Trạng thái kiểm chứng

Dự án giải quyết bài toán **giám sát khói – nhiệt – độ ẩm sớm theo từng phòng** và **phối hợp sơ tán liên vùng** trên cùng một tầng (`HUIT_A/F03`), giữ nguyên logic firmware C++ từ phần cứng nhúng đến mô phỏng Digital Twin:

- **3 phòng hoạt động độc lập, đầy đủ tính năng như nhau:**
  - `P302` (`ESP32_SMOKE_N09_A01` — Lab IoT, trạm chính chạy song song V2 + V1).
  - `P303` (`ESP32_SMOKE_N09_A02` — Kho Hóa chất, V2 theo phòng).
  - `P304` (`ESP32_SMOKE_N09_A03` — Khu vực Bếp, V2 theo phòng).
- **Đầy đủ 4 nhóm nghiệp vụ & an toàn:** lọc EMA, phát hiện lỗi cảm biến MQ-2 / DHT22, máy trạng thái FSM, nút vật lý `LOCAL_SILENCE_60S` (chống rung `50 ms`), **Rule 1/2** tự động quạt/còi, **Rule 3** đổi ngưỡng Ngày/Đêm theo UTC+07 (`400/300 ppm` ↔ `350/262.5 ppm`), **Rule 5** sơ tán liên vùng khi khói `> 600 ppm`, và **khóa an toàn 2 lớp** trên Web SCADA (`Fan OFF` / `MUTE` / `evacSafetyHold`).
- **Tích hợp nút `Giả lập` trên Web SCADA Direct:** cho phép kéo thanh trượt Khói (`0–1000 ppm`), Nhiệt độ (`15–80 °C`), Độ ẩm (`10–95 %RH`) hoặc chọn 5 preset nhanh cho từng phòng `P302/P303/P304` để test giao diện và đồng bộ MQTT mà không cần thay đổi firmware.

### Bảng kết quả kiểm thử ngoại tuyến (Cổng 3D-4B)

| Bộ kiểm thử | Kết quả và ý nghĩa |
|---|---|
| **Unity native** | **68/68** · Lõi firmware C++17 ([lib/core/](lib/core/)) chạy trực tiếp trên máy phát triển |
| **Node-RED + Web JS** | **466/466** · `281` ca Node-RED Middleware và `185` ca Web SCADA Direct |
| **E2E ba tầng** | **6/6** · Từ firmware C++ qua flow export thật đến Web SCADA, và từ lệnh Web tới ACK |
| **Server 3D** | **6/6** · Cầu C++ firmware, mô hình vật lý 3 phòng, HTTP/WS loopback |
| **Client 3D** | **12/12** · Bundle Vite, công cụ tương tác, âm thanh Web Audio, hai màn hình, camera và bầu trời |
| **Kiểm tra riêng (không cộng vào 558)** | **SSOT 12/12** body khớp từng byte (`56` node / `50` cạnh / `0` đích treo); `node --check` **31/31** tệp JS tracked |

---

<a id="kien-truc"></a>
## 2. Kiến trúc 4 tầng & Nguyên tắc thiết kế

**Nguyên tắc cốt lõi: *Mô phỏng đầu vào, không mô phỏng lại quyết định báo cháy.***

Lần theo một đám cháy ở `P302`: nguồn lửa làm thay đổi mẫu đọc ở cảm biến ảo → **firmware C++ thật** của trạm tự lọc EMA và quyết định `ALARM` → **Node-RED flow thật** phát hiện ngưỡng Rule 5 (`> 600 ppm`) và phát lệnh sơ tán sang `P303/P304` → **Web SCADA** hiển thị báo động, ACK và khóa nút điều khiển nguy hiểm. Cảnh 3D chỉ phản ánh đầu ra thật; **di chuyển hay xóa ngọn lửa không ép trạm về `SAFE`**.

```mermaid
flowchart LR
  T0["Tầng 0: Vật lý & Cảnh 3D<br/>(sim3d/server/physics.js + App.tsx)"] -->|"Mẫu ADC MQ-2, DHT22, nút nhấn, cắt dây"| T1["Tầng 1: 3x Firmware ESP32 C++17<br/>(P302/A01 · P303/A02 · P304/A03)"]
  T1 <-->|"Telemetry, Keep-Alive, Event, ACK & Downlink"| BRK["Virtual MQTT Broker trong RAM<br/>(/ws/mqtt JSON-over-WebSocket)"]
  BRK <-->|"56 node · Rule 1, 2, 3, 5 & Watchdog"| T2["Tầng 2: Node-RED Middleware<br/>(nodered/flows_smoke_detector.json)"]
  BRK <-->|"34 topic đích danh · Lệnh Admin/Operator & Giả lập"| T3["Tầng 3: Web SCADA Direct<br/>(web/index.html + web/app.js)"]
  T0 <-.->|"Snapshot trạng thái thật & lệnh mô phỏng (/ws/sim)"| T3
```

| Tầng | Thành phần chạy trong demo | Phân biệt dữ liệu mô phỏng và quyết định thật |
|---|---|---|
| **0 · Vật lý và cảnh 3D** | [Host vật lý](sim3d/server/physics.js) mô hình hóa 3 phòng `P302/A01`, `P303/A02`, `P304/A03`, chung hành lang `Zone F03`. [Client 3D](sim3d/client/src/App.tsx) dựng bằng React Three Fiber + Three.js, đóng gói tĩnh bởi Vite. | Lửa, người, dây cảm biến và đồng hồ là đầu vào mô phỏng. Mô hình vật lý chỉ phục vụ trực quan, không hiệu chuẩn để dự đoán lan khói ngoài đời thật. |
| **1 · Firmware ESP32** | [Cầu C++17](sim3d/server/sim_firmware_bridge.cpp) biên dịch và chạy trực tiếp mã sản phẩm từ [lib/core/](lib/core/) và [src/](src/), gồm cả debounce nút GPIO `50 ms` và handler `LOCAL_SILENCE_60S`. | Firmware thật thực hiện lọc EMA, kiểm tra chất lượng mẫu, chuyển trạng thái FSM, điều khiển quạt/còi và trả ACK sau khi tính lại trạng thái. MQ-2 lỗi không trả `0 ppm` và không tự nhả `ALARM`. `TEST` chỉ là xung còi `500 ms`, không chứng minh đã hết cháy. |
| **2 · Node-RED Middleware** | Host nạp body function và wiring nguyên bản từ [flow export thật](nodered/flows_smoke_detector.json): `56` node, `12` function có [mã nguồn rời](nodered/functions/) và `4` function nằm trực tiếp trong export. | Flow theo dõi hiện diện (Watchdog), điều phối lệnh, Rule 1/2/3/5 và lịch Ngày/Đêm. Không cần mở trình biên tập Node-RED hay copy-paste code khi chạy Chế độ 1. |
| **3 · Web SCADA Direct** | [Bridge Split-Screen](sim3d/server/scada-bridge.html) nhúng nguyên bản [web/index.html](web/index.html) cùng [web/app.js](web/app.js). | Web SCADA là MQTT reader độc lập, phân biệt rõ *yêu cầu*, *ACK xác nhận* và *trạng thái sống*; không đọc số đo từ HUD 3D. ACK lệnh không phải phép đo cơ điện thực tế. |

**Hai kết nối, một origin (`127.0.0.1:4173`):**
- `/ws/sim`: nhận lệnh thao tác mô phỏng từ giao diện 3D và trả snapshot trạng thái của host.
- `/ws/mqtt`: adapter **JSON qua WebSocket** kết nối với Virtual MQTT Broker trong RAM dành cho Web SCADA (không phải MQTT nhị phân và không nối ra broker bên ngoài).
- Khi chạy Chế độ 1: **không cần license Wokwi**, **không đọc `TELEGRAM_TOKEN`**, **không kết nối `broker.emqx.io`**, **không mở Node-RED cổng `1880`** và **không mở port ra LAN**.

**Đối chiếu nhanh với mã nguồn:**
- Bố trí 3 phòng và điều kiện người tự quay về: `sim3d/server/physics.js:5–13,160–179`
- Cầu firmware C++17 và xử lý nút nhấn: `sim3d/server/sim_firmware_bridge.cpp:44,209` và `src/main.cpp:378,574`
- Nạp flow Node-RED gốc: `sim3d/server/runtime.js:19`
- Nhúng Web SCADA trong Split-Screen: `sim3d/server/scada-bridge.html:10–23,39`
- Đồng hồ lịch Ngày/Đêm UTC+07: `nodered/functions/scheduler_tick.js:3–4`
- Hệ số ngưỡng an toàn & giới hạn byte MQTT: `lib/core/thresholds.h:11–15` và `lib/core/mqtt_bounds.h:11`

---

<a id="chay-thu"></a>
## 3. Hướng dẫn Chạy thử cho Giảng viên

<a id="demo-3d"></a>
### Chế độ 1 (Khuyên dùng) — 3D Digital Twin 4 tầng tích hợp

#### Cách A: Trên Linux / Fedora / WSL2 (Native)

**Yêu cầu:** Node.js 24 (bản kiểm chứng `24.19.0`), `npm`, `bash`, `g++` hỗ trợ C++17, trình duyệt có WebGL2 (Chrome/Brave/Edge), và header `ArduinoJson v7` (mặc định đọc từ `.pio/libdeps/esp32dev/ArduinoJson/src` hoặc biến môi trường `ARDUINOJSON_INCLUDE`).

1. **Chuẩn bị phụ thuộc client (chạy 1 lần ở gốc repo):**
   - Nếu đã có sẵn cache npm ngoại tuyến:
     ```bash
     (cd sim3d/client && npm ci --offline)
     ```
   - Nếu cần tải phụ thuộc từ npm (cần Internet ở bước cài đặt đầu):
     ```bash
     (cd sim3d/client && npm ci)
     ```

2. **Dựng bundle production vào `sim3d/client/dist/`:**
   ```bash
   (cd sim3d/client && ./node_modules/.bin/tsc --noEmit && ./node_modules/.bin/vite build)
   ```
   > Vite có thể báo ghi chú chunk Three.js khoảng **706,8 kB** — đây chỉ là thông báo kích thước bundle, không phải lỗi build.

3. **Khởi chạy máy chủ mô phỏng 4 tầng:**
   ```bash
   node sim3d/server/index.js
   ```
   Mở trình duyệt tại **http://127.0.0.1:4173/** (nếu cổng `4173` bận, đổi cổng bằng `SIM3D_PORT=4174 node sim3d/server/index.js`). Nhấn `Ctrl+C` trong terminal để dừng.

#### Cách B: Trên Windows (Qua Docker Linux)

> **Lý do kỹ thuật:** [sim3d/server/runtime.js](sim3d/server/runtime.js) kiểm tra quyền thư mục tạm POSIX và [sim3d/server/sim_firmware_bridge.cpp](sim3d/server/sim_firmware_bridge.cpp) biên dịch qua `bash` + `/tmp/` + `g++`. Trên Windows, cách ổn định nhất là chạy bằng **Docker Desktop** (hoặc chạy Cách A bên trong **WSL2 Ubuntu/Fedora**).

- **Build & chạy bằng Docker** (mở PowerShell ở gốc repo; lần đầu build mất khoảng 1–2 phút, các lần sau dùng cache):
  ```powershell
  docker build -t sim3d-demo:local -f sim3d/Dockerfile .
  docker run -d --rm --name sim3d-demo -p 127.0.0.1:4173:4173 sim3d-demo:local
  ```
- Mở trình duyệt tại **http://127.0.0.1:4173/** (hoặc mở riêng giao diện SCADA tại **http://127.0.0.1:4173/scada-bridge.html**).
- Dừng container khi chấm xong:
  ```powershell
  docker stop sim3d-demo
  ```
- *(Tùy chọn đồng bộ 4 nền tảng ngoài Docker)* Chạy [tools/start_sync_bridge.ps1](tools/start_sync_bridge.ps1) (tự bật thêm Mosquitto cục bộ `127.0.0.1:1883` + cầu nối 2 chiều [tools/sim3d_mqtt_bridge.js](tools/sim3d_mqtt_bridge.js)) và import flow chỉ-đọc [tools/flows_3d_viewer.json](tools/flows_3d_viewer.json) vào Node-RED để quan sát đồng thời trên MQTTX và Node-RED Dashboard (`127.0.0.1:1880/ui`).

---

<a id="che-do-2"></a>
### Chế độ 2 — 4 nền tảng rời: Wokwi · Node-RED · MQTTX · Web SCADA

> [!WARNING]
> **Nguyên tắc cô lập môi trường thử:** Không chạy nguyên cấu hình mẫu lên broker công cộng dùng chung của hệ thống đang vận hành.
> - Web SCADA Direct bắt buộc kết nối qua **`wss://`** với chứng thư hợp lệ; trình duyệt từ chối `ws://` thường và URL có `user:password`, query hoặc fragment.
> - Firmware ESP32 mặc định dùng `WiFiClient` + `PubSubClient` (TCP không TLS). Khi cấu hình broker thử riêng, cần đồng bộ nhất quán prefix/endpoint tại [src/config.h](src/config.h), phần auth tại [src/main.cpp](src/main.cpp) và [nodered/functions/auth_service.js](nodered/functions/auth_service.js).

#### 1. Web SCADA Direct ([web/index.html](web/index.html))

Phục vụ thư mục [web/](web/) bằng HTTP server tĩnh trên máy cục bộ (hoặc mở trực tiếp trong Split-Screen của Chế độ 1):

```bash
python -m http.server 8088 --bind 127.0.0.1 --directory web
```

Mở **http://127.0.0.1:8088/**:
- **Trạng thái mặc định an toàn:** Trang khởi động ở trạng thái ngoại tuyến (`UNKNOWN` / `N/A`), **không tự kết nối** `broker.emqx.io` và không điền số đo giả. Chọn **Kết nối MQTT** ở góc trên phải, nhập URL `wss://...` hợp lệ để kết nối thủ công.
- **Hướng dẫn sử dụng nút `Giả lập` (tích hợp trên thanh header):**
  1. Bấm nút **Giả lập** (`#btnOpenSimModal`) ở góc trên bên phải để mở hộp thoại `#simModal`.
  2. Chọn phòng cần mô phỏng (`P302 · ESP32_SMOKE_N09_A01`, `P303 · ESP32_SMOKE_N09_A02`, hoặc `P304 · ESP32_SMOKE_N09_A03`).
  3. Kéo 3 thanh trượt **Khói (`0–1000 ppm`)**, **Nhiệt độ (`15–80 °C`)**, **Độ ẩm (`10–95 %RH`)** hoặc bấm 1 trong 5 **Preset nhanh** (An toàn, Cảnh báo sớm, Cháy nhỏ, Bùng phát > 600 ppm kích Rule 5, Khô nóng).
  4. Chọn chế độ phát:
     - **Gửi qua MQTT Broker:** Publish bản tin telemetry + keep-alive chuẩn V2 (và V1 nếu là `P302`) để Node-RED và các trạm khác cùng nhận qua broker.
     - **Local Preview (không cần broker):** Cập nhật trực tiếp bộ đọc của Web SCADA để giảng viên kiểm thử nhanh giao diện, biểu đồ và ngưỡng màu ngay cả khi chưa nối broker.
  5. Nút **Đưa cả 3 phòng về An toàn** đặt toàn bộ `P302/P303/P304` về `0 ppm / 25 °C / 50 %RH` để bắt đầu ca thử mới.
- **RBAC & Khóa an toàn 2 lớp:** Chỉ vai trò `operator`/`admin`, đang kết nối broker và trạm đang `ONLINE` mới được gửi lệnh. Nút **Tắt quạt (`Fan OFF`)** và **Tắt tiếng (`MUTE`)** bị khóa ở **cả giao diện và hàm gửi lệnh** khi khói còn chốt, trạm chưa về `SAFE`, hoặc vẫn còn `evacSafetyHold` từ Rule 5.

#### 2. Node-RED Middleware ([nodered/flows_smoke_detector.json](nodered/flows_smoke_detector.json))

1. Khởi chạy Node-RED (`node-red`) với thư mục cấu hình riêng để không ghi đè flow khác; cài palette `node-red-dashboard` (cung cấp các node `ui_*`).
2. Import [nodered/flows_smoke_detector.json](nodered/flows_smoke_detector.json) (`56` node).
3. **Trước khi bấm Deploy:** Mở node cấu hình MQTT Broker (cả nhánh Telemetry, LWT và Middleware status) để trỏ đúng tới broker thử của bạn.
4. Nếu chỉnh sửa bất kỳ tệp nào trong [nodered/functions/](nodered/functions/), bắt buộc chạy đồng bộ SSOT trước khi import lại:
   ```bash
   node nodered/scripts/sync_functions.js --apply
   node nodered/scripts/sync_functions.js --check
   ```
5. Mặc định **không gửi Telegram HTTP** nếu thiếu `TELEGRAM_TOKEN` hoặc `TELEGRAM_CHAT_ID`; bản tin cảnh báo sẽ đi ra nhánh debug cục bộ.

#### 3. MQTTX Client

> [!NOTE]
> Tệp [tests/mqttx_scenario_collection.json](tests/mqttx_scenario_collection.json) là tài liệu mẫu hỗn hợp từ giai đoạn phát triển trước (có trỏ broker công cộng, chứa wildcard `#` và các mẫu legacy thiếu cờ FSM/chất lượng). **Không import chạy nguyên trạng trên mạng thật.** Hãy lấy [tests/fixtures/mqtt_contract_v2_fixtures.json](tests/fixtures/mqtt_contract_v2_fixtures.json) và bảng payload dưới đây làm chuẩn đối chiếu V2.

- **Topic nên Subscribe khi kiểm tra cả 3 phòng:**
  - Telemetry 3 phòng: `Nhom09/smoke/v2/HUIT_A/F03/+/+/telemetry`
  - Cảnh báo khẩn & Trạng thái: `Nhom09/smoke/v2/HUIT_A/F03/+/+/event/alarm`, `Nhom09/smoke/v2/HUIT_A/F03/+/+/status`
  - Lệnh & ACK sơ tán: `Nhom09/smoke/v2/HUIT_A/F03/+/+/cmd/#`
  - LWT & Middleware: `Nhom09/smoke/lwt`, `Nhom09/smoke/middleware/status`
- **Mẫu JSON lệnh chuẩn V2 (copy-paste để Publish test cho phòng `P303/A02`):**
  - Bật quạt thủ công (topic `Nhom09/smoke/v2/HUIT_A/F03/P303/ESP32_SMOKE_N09_A02/cmd/fan`):
    ```json
    {"schema_ver":2,"device_id":"ESP32_SMOKE_N09_A02","cmd_id":"test-fan-1","source_mode":"manual","action":"ON"}
    ```
  - Trả quạt về tự động (topic trên):
    ```json
    {"schema_ver":2,"device_id":"ESP32_SMOKE_N09_A02","cmd_id":"test-fan-auto","source_mode":"manual","action":"AUTO"}
    ```
  - Test còi 500 ms (topic `Nhom09/smoke/v2/HUIT_A/F03/P303/ESP32_SMOKE_N09_A02/cmd/buzzer`):
    ```json
    {"schema_ver":2,"device_id":"ESP32_SMOKE_N09_A02","cmd_id":"test-buz-1","source_mode":"manual","action":"TEST"}
    ```

#### 4. Wokwi Simulator (Dự phòng phần cứng ảo đủ 3 phòng)

Cấu hình PlatformIO tại [platformio.ini](platformio.ini) định nghĩa sẵn **3 môi trường build độc lập** cho 3 phòng (dùng chuẩn `-std=gnu++17`):

| Phòng | Môi trường build | `DEVICE_ID` | Firmware nhị phân sinh ra |
|---|---|---|---|
| `P302` (Lab IoT · Chính) | `esp32dev` | `ESP32_SMOKE_N09_A01` | `.pio/build/esp32dev/firmware.bin` & `.elf` |
| `P303` (Kho Hóa chất) | `esp32dev_a02` (`-D NODE_A02`) | `ESP32_SMOKE_N09_A02` | `.pio/build/esp32dev_a02/firmware.bin` & `.elf` |
| `P304` (Khu vực Bếp) | `esp32dev_a03` (`-D NODE_A03`) | `ESP32_SMOKE_N09_A03` | `.pio/build/esp32dev_a03/firmware.bin` & `.elf` |

**Sơ đồ chân GPIO ESP32-WROOM-32D** ([src/config.h](src/config.h) & [diagram.json](diagram.json)):

| Chân GPIO | Linh kiện | Thông số kỹ thuật trong firmware |
|---|---|---|
| `GPIO 34` | Cảm biến khói **MQ-2** (`ADC1_CH6`) | Đọc analog 12-bit, trung bình `5` mẫu, chu kỳ `2000 ms`, `CALIB1=1.7100` (200 ppm) / `CALIB2=0.8852` (1000 ppm) |
| `GPIO 4` | Cảm biến nhiệt ẩm **DHT22** | 1-Wire Digital, chu kỳ đọc `5000 ms` |
| `GPIO 16` | Còi báo **Buzzer** (`LEDC ch 0`) | PWM `8-bit`, báo cháy `800 Hz` / test còi `1000 Hz` (`500 ms`), duty `50%` |
| `GPIO 17` | **Relay / Quạt hút khói** | Digital Output kích đóng/ngắt quạt hút khói & LED trạng thái |
| `GPIO 18` | **Nút nhấn vật lý** (`INPUT_PULLUP`) | Active LOW, chống rung `50 ms`, kích hoạt `LOCAL_SILENCE_60S` |

**Lệnh biên dịch cùng lúc cả 3 firmware phòng:**
```bash
pio run -e esp32dev -e esp32dev_a02 -e esp32dev_a03
```
Để Wokwi (VS Code Extension **Wokwi: Start Simulator**) mô phỏng riêng phòng `P303` hoặc `P304`, mở [wokwi.toml](wokwi.toml) và trỏ `firmware` / `elf` sang `.pio/build/esp32dev_a02/...` hoặc `.pio/build/esp32dev_a03/...` trước khi khởi động mô phỏng.

---

<a id="kich-ban-test"></a>
## 4. Kịch bản Test thực hành cho Giảng viên

Khởi chạy [Chế độ 1 (3D Digital Twin)](#demo-3d), mở **http://127.0.0.1:4173/** và bật **Split-Screen SCADA** (chọn bố cục `60/40` hoặc `50/50`), sau đó thực hiện 4 màn kiểm thử sau:

### Màn 1 · Chứng minh P303 và P304 hoạt động độc lập, đầy đủ chức năng như P302
1. Chọn công cụ **Thả Lửa (`2`)**, click đặt ngọn lửa vào sàn phòng `P303` (hoặc `P304`). Quan sát khói/nhiệt tăng và firmware phòng đó tự chuyển `ALARM`, bật quạt + hú còi (`Web Audio LEDC` khi bật âm).
2. Click trực tiếp vào **nút trên hộp thiết bị ESP32** của phòng đang báo cháy để thử debounce vật lý `50 ms` và trạng thái `LOCAL_SILENCE_60S` (còi im cục bộ `60 s`, quạt vẫn chạy).
3. Chọn **Kìm cắt dây (`4`)** click đứt dây `MQ-2` hoặc `DHT22` của `P304`: trạm chuyển sang lỗi cảm biến (`MQ-2` lỗi không về `0 ppm` và không tự nhả `ALARM` nếu đang chốt). Nối lại dây sau khi quan sát.
4. Trên panel **Web SCADA** bên cạnh, chọn thẻ phòng `P303` / `P304` (hoặc mở modal **Giả lập**), gửi lệnh **Test Beep** hoặc **Bật/Tắt quạt** ở chế độ `SAFE` → quan sát `cmd_id` và **ACK** trả về đúng trạm đã chọn.

### Màn 2 · Rule 5 Sơ tán liên vùng (`cross-zone > 600 ppm`)
1. Đưa tốc độ mô phỏng lên `5×` (khi đồng hồ đang chạy), bấm kịch bản 1-click **Cháy liên phòng (`cross-zone`)** hoặc tăng khói một phòng vượt `600 ppm`.
2. **Kết quả cần thấy qua cả 4 tầng:**
   - Phòng cháy lên `ALARM`; Node-RED kích hoạt **Rule 5**, phát bản tin `cmd_class: "CMD-ZONE-EVACUATION"` với `action: "EVAC"` tới 2 phòng còn lại trong `HUIT_A/F03`.
   - Web SCADA ghi nhận trạng thái **EVAC** tại cả 2 phòng lân cận; 2 nút **Tắt Quạt (`Fan OFF`)** và **Tắt Tiếng (`MUTE`)** bị **khóa cứng** ở các trạm đang còn bằng chứng nguy hiểm.
   - Nhân vật trong 3D rời phòng theo hành lang thoát hiểm.
3. Mở bảng **Gói tin Wire công khai** và lọc theo trạm/tuyến để kiểm tra payload thực: host giữ tối đa `192` gói, hiển thị `30` gói gần nhất, giữ `wire` dạng chuỗi gốc để không làm tròn các ID `uint64`.

### Màn 3 · Chốt an toàn khi `Dọn hiện trường` & Quá trình tự về `SAFE`
1. Bấm **Dọn hiện trường** trên thanh công cụ: host dập nguồn cháy, gỡ chaos, khôi phục dây cảm biến và nền bình thường — **nhưng KHÔNG tự reset chốt firmware và KHÔNG ép trạm về `SAFE` ngay lập tức**.
2. Giữ tốc độ `5×` và chờ nồng độ khói lọc EMA tản xuống dưới ngưỡng an toàn theo lịch (`< 300 ppm` ban ngày hoặc `< 262.5 ppm` ban đêm): trạm tự nhả chốt về `SAFE` một cách tự nhiên, người trong 3D chỉ quay lại phòng khi bật chế độ *Tự quay lại khi SAFE* **và** trạm đã hết `EVAC`.

### Màn 4 · Lịch Ngày/Đêm (`Rule 3`) & Bơm lỗi Chaos (`wifi-gap`, `mq2-fault`, `dht-fault`)
1. Bấm nhảy giờ **22:00 ↔ 06:00**: bầu trời/ánh sáng và ngưỡng kích hoạt của hệ thống đổi giữa `400 / 300 ppm` (DAY) và `350 / 262.5 ppm` (NIGHT) theo `snapshot.nowMs` (UTC+07). *(Lưu ý: hai nút hiển thị **Trời & Ánh sáng** và **Quay lặn/mọc mượt** chỉ đổi đồ họa, không làm sai lệch ngưỡng FSM hay Rule 3.)*
2. Thử các kịch bản chaos `wifi-gap` (ngắt/nối Wi-Fi A01 để xem bộ đệm offline + đồng bộ history khi kết nối lại), `mq2-fault`, `dht-fault`, và thử giữ ACK / thả rơi bản tin `EVAC` trên đường tới Web SCADA.

### Bảng phím tắt & 10 kịch bản 1-click trong giao diện 3D

| Phím / Thao tác | Chức năng |
|---|---|
| **`1`** Chọn/Kéo · **`2`** Thả Lửa · **`3`** Thả Người | Click sàn để đặt; khi kéo vật, chỉ lúc nhả chuột mới gửi lệnh di chuyển |
| **`4`** Kìm cắt dây · **Click nút trên hộp ESP32** | Ngắt/nối MQ-2 hoặc DHT22 theo từng trạm; thử debounce & `LOCAL_SILENCE_60S` |
| **`5`** Di chuyển góc nhìn (`Ctrl`+kéo hoặc chuột phải) · **`R` / Về giữa** | Pan tự do trong biên 3 phòng (không đặt nhầm vật); `R` khôi phục góc nhìn |
| **`Escape`** · **`Delete` / `Backspace`** | Bỏ chọn / hủy kéo; xóa đối tượng lửa hoặc người đang chọn |
| **Inspector Lửa / Người** | Chỉnh Khói/Nhiệt nguồn lửa (`0/0` để xóa lửa); chọn hành vi người (*Tự quay lại khi SAFE* / *Thủ công*) |
| **Web Audio LEDC** (mặc định tắt) | Bật âm mô phỏng còi bám đúng `oracle.hz` của trạm đang nghe khi kết nối sống & không mute |

**10 kịch bản 1-click theo thứ tự của host:** `(1) small-fire` cháy nhỏ · `(2) smoke-only` chỉ khói · `(3) hot-fire` cháy nóng · `(4) cross-zone` cháy liên phòng (Rule 5) · `(5) extinguish` dập nguồn · `(6) mq2-fault` lỗi MQ-2 · `(7) dht-fault` lỗi DHT22 · `(8) wifi-gap` ngắt/nối Wi-Fi A01 · `(9) night` 22:00 · `(10) day` 06:00. Mỗi lần bấm chỉ gửi **1 yêu cầu sự kiện** cho host, không reset toàn bộ thế giới.

---

<a id="hop-dong-mqtt"></a>
## 5. Hợp đồng MQTT V2/V1 & Đặc tả kỹ thuật

Đặt ký hiệu quy ước: `L = Nhom09/smoke` và `D = L/v2/HUIT_A/F03/<phòng>/<device_id>`.

| Phòng | Thiết bị (`device_id`) | Tuyến Telemetry, Keep-Alive, Alarm, Status và Lệnh điều khiển |
|---|---|---|
| **P302** | `ESP32_SMOKE_N09_A01` | Tuyến V2 theo phòng **và** V1 dùng chung (`L/...`) cho trạm chính |
| **P303** | `ESP32_SMOKE_N09_A02` | Tuyến V2 theo phòng; không coi lệnh V1 của A01 là lệnh của trạm này |
| **P304** | `ESP32_SMOKE_N09_A03` | Tuyến V2 theo phòng; tách bạch hoàn toàn dữ liệu từng trạm |

- **34 topic đích danh của Web SCADA:** 8 hậu tố (`telemetry`, `keep_alive`, `event/alarm`, `status`, `history/sync`, `cmd/fan`, `cmd/buzzer`, `cmd/scheduler`) nhân với 4 gốc (`L` và 3 gốc `D`), cộng thêm `Nhom09/smoke/lwt` và `Nhom09/smoke/middleware/status`. Không dùng wildcard `#` và không subscribe luồng `auth` thô trên Web. LWT chung phải định danh trạm qua `device_id`; trạng thái middleware không thay cho trạng thái sống của từng trạm.
- **Ngưỡng lịch (UTC+07, theo cặp Báo động / An toàn):**
  - **DAY (`06:00` → trước `22:00`):** `400 / 300 ppm`.
  - **NIGHT (`22:00` → trước `06:00`):** `350 / 262.5 ppm` (không dùng `250`).
  - Một lượt cập nhật lịch phát đủ 3 tuyến `D` và 1 bản V1 cho `A01` cùng ID; giao diện luôn phân biệt *lịch mong muốn*, *lịch quan sát từ trạm* và *lịch ACK xác nhận*.
- **Luật cục bộ và sơ tán liên vùng:**
  - **Rule 1/2:** Có thể bật quạt theo `source_mode: "auto"`, không cướp quyền `MANUAL`. Lệnh `UNMUTE` của Rule 1 vẫn giữ phạm vi cục bộ dù độ ưu tiên CRITICAL.
  - **Rule 5:** Kích hoạt khi khói **`> 600 ppm`**, nhắm tới các trạm *khác* cùng tòa/tầng (`HUIT_A/F03`); nhận diện bằng `action: "EVAC"`, `cmd_class: "CMD-ZONE-EVACUATION"` và `origin_device_id`. Web chỉ quan sát, không phát lại lệnh này.
- **Giới hạn lệnh & phản hồi ACK:**
  - Trần độ dài tính theo **byte UTF-8** cho đường đi xuống: topic tối đa **`72 B`**, payload tối đa **`432 B`** (dù buffer MQTT firmware là `512 B`).
  - Lệnh Web gồm `schema_ver`, `device_id`, `cmd_id`, `source_mode` và `action`/`mode`; gửi **QoS 1, không retain**. Chỉ đối chiếu ACK khớp trạm, tên lệnh, `cmd_id`, thời hạn và trạng thái áp dụng (`ACCEPTED` / bị từ chối / hết hạn).
- **Đồng bộ History (`history/sync`):**
  - Bản ghi phẳng kích thước mẫu chuẩn **`306 B`** (không cố định cứng ở mọi bản tin).
  - Reader giữ chính xác chữ số **`uint64`** dạng chuỗi (tránh sai số số nguyên JS), khử trùng lặp qua 2 tuyến `L` và `D`, lưu tối đa **`200` bản ghi/nhóm**; phát lại history không được phép ghi đè trạng thái sống hay `EVAC`.

---

<a id="offline"></a>
## 6. Kiểm thử tự động thuần ngoại tuyến

### Chạy trọn bộ `558/558` test (Linux / Fedora / WSL2 — Cô lập mạng hoàn toàn)

Yêu cầu clone đầy đủ lịch sử Git (không dùng `--depth 1`), đã cài Node 24, PlatformIO Core + Unity/SCons, `g++` C++17, `ArduinoJson.h` v7, `unshare` và `ip` (`iproute2`):

```bash
# Từ gốc clone đầy đủ. Tạo 2 tệp tạm dưới quyền của riêng bạn.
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

Tổng kết quả hợp lệ: **`12 + 6 + 466 + 6 + 68 = 558/558 PASS`** (cộng thêm SSOT `12/12` và cú pháp `31/31` tệp JS). Sau khi chạy xong, dọn tệp tạm:

```bash
rm -- "$JS_MANIFEST" "$PHASE3AC_LEGACY_FLOW"
unset JS_MANIFEST PHASE3AC_LEGACY_FLOW
```

### Chạy nhanh bộ kiểm thử Web SCADA & Node-RED trên Windows (PowerShell)

```powershell
node --test --test-isolation=none web/tests/direct_dashboard.test.js web/tests/util.test.js
node --test --test-isolation=none nodered/tests/engine.test.js nodered/tests/mqtt_contract_fixtures.test.js
```

> **Lưu ý khi chạy `drift.test.js`, `flow_integration.test.js` và `sync_functions.js --check` trên Windows:**
> - `nodered/scripts/sync_functions.js --check` và `nodered/tests/drift.test.js` kiểm tra khớp từng byte UTF-8 với chuỗi `LF` trong `nodered/flows_smoke_detector.json` (tránh đổi sang `CRLF` khi checkout trên Windows bằng `git config core.autocrlf input`).
> - `nodered/tests/flow_integration.test.js` gọi `git show 4dc8fd6...` (hoặc đọc `PHASE3AC_LEGACY_FLOW`); trên ổ đĩa không lưu owner Windows cần thêm `git config --global --add safe.directory <đường_dẫn_repo>` hoặc chạy toàn bộ suite trong Docker/Linux.

---

<a id="cau-truc"></a>
## 7. Cấu trúc dự án

| Thành phần | Vai trò chính |
|---|---|
| [src/](src/) & [lib/core/](lib/core/) | Firmware ESP32 C++17 (`main.cpp`, `config.h`, `fsm`, `sensors`, `offline_buffer`, lõi thuật toán EMA/thresholds/FSM/bounds dùng chung cho cả ESP32 và test native) |
| [platformio.ini](platformio.ini) · [diagram.json](diagram.json) · [wokwi.toml](wokwi.toml) | Cấu hình 3 môi trường firmware (`esp32dev`, `esp32dev_a02`, `esp32dev_a03`), `native`, sơ đồ phần cứng ảo và điểm nạp Wokwi |
| [nodered/](nodered/) | Flow export `flows_smoke_detector.json` (`56` node), `12` function nguồn trong `functions/`, script đồng bộ `sync_functions.js` và bộ test Node-RED |
| [web/](web/) | Giao diện Web SCADA Direct (`index.html`, `app.js`, `util.js`, `style.css`), thư viện offline (`mqtt.min.js`, `chart.umd.min.js`) và `185` unit/DOM test |
| [sim3d/](sim3d/) | Máy chủ 3D Digital Twin (`server/physics.js`, `runtime.js`, `sim_firmware_bridge.cpp`, `scada-bridge.html`), giao diện React Three Fiber (`client/src/`) và [sim3d/Dockerfile](sim3d/Dockerfile) |
| [tools/](tools/) & [docs/](docs/) | Cầu nối đồng bộ 4 nền tảng ([sim3d_mqtt_bridge.js](tools/sim3d_mqtt_bridge.js), [start_sync_bridge.ps1](tools/start_sync_bridge.ps1), [flows_3d_viewer.json](tools/flows_3d_viewer.json)) và [tài liệu hướng dẫn demo PDF](docs/Huong_Dan_Demo_Dot2_3Phong_Rule5_3D.pdf) |
| [test/](test/) & [tests/](tests/) | Unity native C++ tests (`68` ca), tích hợp E2E 3 tầng (`6` ca) và bộ fixture hợp đồng MQTT V2 (`tests/fixtures/mqtt_contract_v2_fixtures.json`) |

<details>
<summary>Danh sách đầy đủ 92 tệp Git theo dõi tại mốc kiểm chứng Phase 3D-4B (`git ls-files`)</summary>

> `src/main.cpp` là entry point của PlatformIO; `main.cpp` ở gốc là bản tham chiếu. Các thư mục build/cache (`.pio/`, `node_modules/`, `dist/`) và công cụ hỗ trợ ngoài git không nằm trong danh sách này.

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

</details>

---

<a id="phase-5"></a>
## 8. Giới hạn kỹ thuật & Phase 5 HOLD (Điều kiện thử phần cứng thực tế)

**Chỉ lập kế hoạch bench có kiểm soát.** Kiểm thử phần mềm ngoại tuyến không chứng nhận độ trễ thực, công suất tải cơ điện, bảo mật mạng hoặc tiêu chuẩn PCCC ngoài thực tế. Mức âm loa còi, hiệu năng GPU vật lý, phần cứng `ESP32`/`MQ-2`/`DHT22` và `TLS/WSS/ACL/QoS` trên hạ tầng thật hiện vẫn **HOLD cho Phase 5**.

- Reload trình duyệt làm mất trạng thái trong RAM của tab; telemetry hiện chưa mang trường `evac_active` / `boot_id`; Rule 5 chưa phát cursor xác định thứ tự tại nguồn. Không coi trạng thái `SAFE` cục bộ, ACK lệnh hay reload trang là bằng chứng đã hết sơ tán.
- Bundle React DOM khóa phiên bản có chứa 13 chuỗi `dangerouslySetInnerHTML` nội bộ thư viện; không có điểm gọi nào từ mã ứng dụng 3D. Cảnh báo kích thước chunk Three.js chỉ là ghi chú dung lượng bundle, không phải lỗi CSP hay số đo FPS trên GPU thật.

### Checklist bắt buộc trước khi thử nghiệm Phase 5 trên phần cứng thật

- [ ] Dùng bench thử nghiệm độc lập, nguồn giới hạn dòng và tải giả phù hợp; ghi rõ ID trạm, bản firmware và người chịu trách nhiệm ngắt khẩn cấp. Không nối vào hệ thống báo cháy đang vận hành, không đốt lửa/tạo khói tự phát.
- [ ] Cảm biến MQ-2 & DHT22: phân biệt rõ giá trị `0` hợp lệ, trạng thái lỗi và thiếu mẫu; đối chiếu ngưỡng DAY/NIGHT và cơ chế giữ `ALARM` khi mất mẫu/mất kết nối.
- [ ] Đo kiểm thực tế relay/quạt hút, còi/LEDC và nút nhấn vật lý độc lập hoàn toàn với UI/ACK; ghi thời lượng xung `TEST 500 ms`, liên động an toàn và phục hồi.
- [ ] Broker cục bộ: kiểm thử WSS/TLS, xác minh chứng thư số, ACL phân quyền và vòng đời credential; đo hành vi `retain`, `LWT`, `QoS`/bản tin trùng khi reconnect trên trình duyệt thật.
- [ ] Đo watchdog, heap/stack, độ trễ vòng `loop()`, DNS/TCP và backlog history đồng bộ; dừng thử nghiệm ngay nếu mất khả năng quan sát hoặc đầu ra sai lệch.
