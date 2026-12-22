# MPS: dẫn đường cho xe máy (bản demo)

Web app chỉ đường xe máy ở Việt Nam, cảnh báo bằng giọng nói: camera tốc độ, giới hạn tốc độ,
báo cáo của người đi đường.

## Đang có
- Gợi ý địa điểm khi gõ (Photon, dự phòng Nominatim), chỉ đường xe máy (Valhalla), bản đồ OpenStreetMap
- Giới hạn tốc độ cho xe máy có sẵn trong `data/limits` (khoảng 15.900 km đường)
- Camera: `data/cameras.json`, cộng thêm điểm từ OpenStreetMap nếu máy chủ Overpass trả lời
- Tự tính lại đường khi đi lệch tuyến
- Ghim camera khi đi ngang: lưu vị trí và hướng đi trên máy, lần sau tự báo
- Chạy thử giả lập, hoặc dẫn đường bằng GPS thật (cần https)
- Báo CSGT, kẹt xe, ngập, tai nạn; lưu trên máy, hết hạn sau 2 giờ

## Giới hạn
- Dữ liệu OpenStreetMap ở Việt Nam còn thiếu. Luôn theo biển báo ngoài đường.
- Dữ liệu "mẫu" chỉ để chạy thử, không phải vị trí thật.
- Báo cáo chưa chia sẻ giữa các máy.
- Các máy chủ bản đồ công cộng chỉ phù hợp để demo.

- Nhiều đường chưa có giới hạn tốc độ, khi đó app không hiện số.
- Giới hạn chung trong OSM thường ghi cho ô tô, nên bị chặn ở mức trần của xe mô tô: 70 trên đường
  một chiều / đường đôi, 60 trên đường hai chiều. Xe dưới 50 cc có mức thấp hơn (40).

## Thêm camera
Bấm **Ghim camera** trong app, rồi **Chép camera đã ghim** và gộp vào `data/cameras.json`:

```json
[{ "lat": 10.77250, "lng": 106.69800, "head": 90, "limit": 50, "source": "tự ghi nhận 2026-12-22" }]
```

`head` là hướng xe chạy bị camera chụp (0 = bắc, 90 = đông); bỏ trống nếu cả hai chiều.

## Cập nhật giới hạn tốc độ
`pip install pyarrow shapely && python3 tools/build_limits.py <bản phát hành Overture>`

`data/limits` là dữ liệu phái sinh từ Overture Maps / OpenStreetMap, giấy phép
[ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/), © những người đóng góp OpenStreetMap.

## Build
Sửa `src.html` và `app.js`, rồi chạy `npm install && python3 build.py` để tạo lại `index.html`.

Thư viện bản đồ: Leaflet (BSD-2-Clause). Dữ liệu bản đồ © những người đóng góp OpenStreetMap (ODbL).
