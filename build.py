"""Ghép src.html + app.js + Leaflet thành một file index.html duy nhất.
Chạy: npm install && python3 build.py"""
import pathlib
here = pathlib.Path(__file__).parent
dist = here / "node_modules/leaflet/dist"
html = (here / "src.html").read_text()
for mark, path in [("/*LEAFLET_CSS*/", dist / "leaflet.css"),
                   ("/*LEAFLET_JS*/", dist / "leaflet.js"),
                   ("/*APP_JS*/", here / "app.js")]:
    html = html.replace(mark, path.read_text())
(here / "index.html").write_text(html)
