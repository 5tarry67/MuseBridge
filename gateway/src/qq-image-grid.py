"""Decode bounded image frames from the gateway. No network, URLs or external filenames."""
import io, math, os, resource, sys, warnings
from pathlib import Path

resource.setrlimit(resource.RLIMIT_AS, (300 << 20, 300 << 20))
resource.setrlimit(resource.RLIMIT_CPU, (8, 9))
from PIL import Image, ImageOps

os.umask(0o077)
Image.MAX_IMAGE_PIXELS = 16_000_000
warnings.simplefilter('error', Image.DecompressionBombWarning)
frames = []
stream = sys.stdin.buffer
for _ in range(8):
    line = stream.readline(20)
    if not line:
        break
    length = int(line[1:])
    assert line[:1] in (b'R', b'Q') and 0 < length <= 10 << 20
    data = stream.read(length)
    try:
        with Image.open(io.BytesIO(data), formats=('JPEG', 'PNG', 'GIF', 'WEBP')) as im:
            im.thumbnail((1920,1920))
            im = ImageOps.exif_transpose(im).convert('RGBA')
            bg = Image.new('RGB', im.size, 'white')
            bg.paste(im,mask=im.getchannel('A'))
            frames.append((line[:1].decode(), bg))
    except (ValueError, OSError, Image.DecompressionBombWarning, Image.DecompressionBombError):
        continue
if not frames:
    sys.exit(1)
if len(frames) == 1:
    result = frames[0][1]
else:
    columns = math.ceil(math.sqrt(len(frames)))
    cell = 1920 // columns
    result = Image.new('RGB', (columns*cell, math.ceil(len(frames)/columns)*cell), '#ececec')
    for i, (_, pic) in enumerate(frames):
        pic=ImageOps.contain(pic,(cell-8,cell-8))
        result.paste(pic, ((i%columns)*cell+(cell-pic.width)//2,
                           (i//columns)*cell+(cell-pic.height)//2))
for quality in (90, 78, 62, 45):
    out = io.BytesIO()
    result.save(out,'JPEG',quality=quality)
    if out.tell() <= 2 << 20:
        with (Path(sys.argv[1])/'image.jpg').open('xb') as target:
            target.write(out.getvalue())
        print(''.join(k for k, _ in frames))
        break
else:
    sys.exit(1)
