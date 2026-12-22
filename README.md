# MPS: dẫn đường cho xe máy (bản demo)

Web app chỉ đường xe máy ở Việt Nam, cảnh báo bằng giọng nói: camera tốc độ, giới hạn tốc độ,
báo cáo của người đi đường.

## Đang có
- Gợi ý địa điểm khi gõ (Photon, dự phòng Nominatim), chỉ đường xe máy (Valhalla), bản đồ OpenStreetMap
- Camera và giới hạn tốc độ lấy từ OpenStreetMap (Overpass)
- Chạy thử giả lập, hoặc dẫn đường bằng GPS thật (cần https)
- Báo CSGT, kẹt xe, ngập, tai nạn; lưu trên máy, hết hạn sau 2 giờ

## Giới hạn
- Dữ liệu OpenStreetMap ở Việt Nam còn thiếu. Luôn theo biển báo ngoài đường.
- Dữ liệu "mẫu" chỉ để chạy thử, không phải vị trí thật.
- Báo cáo chưa chia sẻ giữa các máy.
- Các máy chủ bản đồ công cộng chỉ phù hợp để demo.

## Build
Sửa `src.html` và `app.js`, rồi chạy `npm install && python3 build.py` để tạo lại `index.html`.

Thư viện bản đồ: Leaflet (BSD-2-Clause). Dữ liệu bản đồ © những người đóng góp OpenStreetMap (ODbL).
