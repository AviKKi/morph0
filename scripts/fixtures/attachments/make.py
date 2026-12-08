#!/usr/bin/env python3
"""Regenerates the e2e-attachments fixtures (scripts/e2e-attachments.sh). Needs Pillow and pypdf.

- photo.jpg: 4032×3024 as stored, EXIF orientation 6 (shown rotated 90° clockwise, 3024×4032) and a GPS tag.
  Stored: a red block at the top left (x < 1000, y < 800) and a blue block at the bottom right; shown, the
  red block is at the top right and the blue one at the bottom left.
- report.pdf: three 595×842 pt pages, each a flat grey of its own.
- locked.pdf: report.pdf with a user password.
- broken.pdf: a PDF header and then nothing usable.
"""
import io
import pathlib

from PIL import Image, ImageDraw
from pypdf import PdfReader, PdfWriter

here = pathlib.Path(__file__).parent

img = Image.new("RGB", (4032, 3024), "white")
d = ImageDraw.Draw(img)
d.rectangle([0, 0, 999, 799], fill=(255, 0, 0))
d.rectangle([3032, 2224, 4031, 3023], fill=(0, 0, 255))
exif = Image.Exif()
exif[0x0112] = 6  # Orientation
exif[0x010F] = "Morph0 fixture"  # Make
gps = exif.get_ifd(0x8825)
gps[1] = "N"
gps[2] = (48.0, 51.0, 30.0)
gps[3] = "E"
gps[4] = (2.0, 17.0, 40.0)
img.save(here / "photo.jpg", quality=80, exif=exif)

pages = [Image.new("RGB", (595, 842), (g, g, g)) for g in (230, 180, 130)]
pages[0].save(here / "report.pdf", save_all=True, append_images=pages[1:], resolution=72)

writer = PdfWriter(clone_from=PdfReader(here / "report.pdf"))
writer.encrypt(user_password="secret", owner_password="owner", algorithm="RC4-128")
buf = io.BytesIO()
writer.write(buf)
(here / "locked.pdf").write_bytes(buf.getvalue())

(here / "broken.pdf").write_bytes(b"%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >>\nendobj\ntrailer\n<<\n")
