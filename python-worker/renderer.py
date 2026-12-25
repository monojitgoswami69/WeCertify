import base64
import hashlib
import io
import math
import struct
import zlib
from pathlib import Path
from urllib.parse import quote, urlsplit

from PIL import Image, ImageColor, ImageDraw, ImageFont, ImageOps, PngImagePlugin
import qrcode

try:
    from .pdf_writer import JPEG_THRESHOLD, certificate_pdf
except ImportError:
    from pdf_writer import JPEG_THRESHOLD, certificate_pdf


GENERIC = {
    'sans-serif': 'DejaVuSans', 'system-ui': 'DejaVuSans',
    'ui-sans-serif': 'DejaVuSans', 'ui-rounded': 'DejaVuSans',
    'serif': 'DejaVuSerif', 'ui-serif': 'DejaVuSerif',
    'monospace': 'DejaVuSansMono', 'ui-monospace': 'DejaVuSansMono',
    'cursive': 'DejaVuSans', 'fantasy': 'DejaVuSans',
}
FONT_DIRS = ('/usr/share/fonts/truetype/dejavu', '/usr/share/fonts/dejavu')
MAC_FONTS = {
    'DejaVuSans': 'Arial', 'DejaVuSerif': 'Times New Roman', 'DejaVuSansMono': 'Courier New',
}


def _image(source, fetch, max_pixels):
    if source.startswith('data:image/svg+xml;utf8,'):
        digest = hashlib.sha256(source.encode()).hexdigest()
        preset = Path(__file__).parent / 'emblems' / (digest + '.png')
        if not preset.is_file():
            raise ValueError('Unrecognized SVG emblem')
        raw = preset.read_bytes()
    elif source.startswith('data:'):
        header, encoded = source.split(',', 1)
        if header not in ('data:image/png;base64', 'data:image/jpeg;base64', 'data:image/jpg;base64', 'data:image/webp;base64'):
            raise ValueError('Unsupported inline artwork')
        if len(encoded) > 14_000_000:
            raise ValueError('Artwork exceeds byte limit')
        raw = base64.b64decode(encoded, validate=True)
    elif source.startswith('https://'):
        raw = fetch(source)
    else:
        raise ValueError('Unsupported artwork reference')
    if len(raw) > 10 * 1024 * 1024:
        raise ValueError('Artwork exceeds byte limit')
    with io.BytesIO(raw) as stream, Image.open(stream) as image:
        if (image.format not in ('PNG', 'JPEG', 'WEBP') or max(image.size) > 12000
                or image.width * image.height > max_pixels):
            raise ValueError('Invalid or oversized artwork')
        image.load()
        if image.format == 'JPEG' and image.getexif().get(274, 1) in range(2, 9):
            with ImageOps.exif_transpose(image) as oriented:
                return oriented.convert('RGB')
        if image.mode == 'RGB':
            return image.copy()
        if image.mode == 'RGBA' and image.getextrema()[3] == (255, 255):
            return image.convert('RGB')
        return image.convert('RGBA')


def _font(box, design, fetch):
    family = box.get('fontFamily') or design['layoutConfig'].get('defaultFont') or 'sans-serif'
    weight = box.get('fontWeight')
    if weight is None:
        weight = box.get('weight', 400)
    if not isinstance(weight, int) or not 100 <= weight <= 900:
        weight = 400
    italic = box.get('italic') is True
    generic = GENERIC.get(family.strip().lower())
    if generic:
        bold = weight >= 600
        slanted = 'Italic' if generic == 'DejaVuSerif' else 'Oblique'
        suffix = ('-Bold' + slanted if bold and italic else '-Bold' if bold else '-' + slanted if italic else '')
        for directory in FONT_DIRS:
            path = Path(directory) / (generic + suffix + '.ttf')
            if path.exists():
                return str(path)
        mac = MAC_FONTS[generic]
        variant = ' Bold Italic' if bold and italic else ' Bold' if bold else ' Italic' if italic else ''
        path = Path('/System/Library/Fonts/Supplemental') / (mac + variant + '.ttf')
        if path.exists():
            return str(path)
        raise ValueError('DejaVu fonts must be installed')
    label = f'{family} {weight}' + (' italic' if italic else '')
    asset = box.get('fontAsset') or design.get('fontAssets', {}).get(label)
    if not asset:
        from artwork import legacy_font, fetch as trusted_fetch
        if fetch is not trusted_fetch or 'fontAssets' in design:
            raise ValueError('Missing pinned font')
        return legacy_font(family, weight, italic)
    url = asset['url']
    parsed = urlsplit(url)
    if parsed.scheme != 'https' or parsed.netloc != 'fonts.gstatic.com' or not parsed.path.startswith('/s/') or parsed.query or parsed.fragment:
        raise ValueError('Unrecognized font resource')
    data = fetch(url)
    if len(data) > 12 * 1024 * 1024 or hashlib.sha256(data).hexdigest() != asset['sha256']:
        raise ValueError('Saved font digest mismatch')
    return data


def _open_font(source, size):
    return ImageFont.truetype(io.BytesIO(source) if isinstance(source, bytes) else source, max(0.25, size))


def _rect(draw, box, fill, radius=0):
    if radius:
        draw.rounded_rectangle(box, radius=radius, fill=fill)
    else:
        draw.rectangle(box, fill=fill)


def _shape(draw, box, shape, fill):
    x, y, r, b = box
    w, h = r - x, b - y
    if w <= 0 or h <= 0:
        draw.point((x, y), fill=fill)
        return
    cx, cy = (x+r)/2, (y+b)/2
    if shape in ('circle', 'dot', 'dots', 'ring'):
        draw.ellipse(box, fill=fill)
    elif shape == 'diamond':
        draw.polygon([(cx,y),(r,cy),(cx,b),(x,cy)], fill=fill)
    elif shape == 'hexagon':
        draw.polygon([(cx+w*.5*math.cos(math.pi*i/3-math.pi/6),
                       cy+h*.5*math.sin(math.pi*i/3-math.pi/6)) for i in range(6)], fill=fill)
    elif shape == 'star':
        draw.polygon([(cx, y), (cx+w*.12,cy-h*.12), (r,cy),
                      (cx+w*.12,cy+h*.12),(cx,b),(cx-w*.12,cy+h*.12),
                      (x,cy),(cx-w*.12,cy-h*.12)], fill=fill)
    elif shape == 'cross':
        draw.rectangle((cx-w*.17,y,cx+w*.17,b), fill=fill)
        draw.rectangle((x,cy-h*.17,r,cy+h*.17), fill=fill)
    elif shape in ('leaf', 'leaf-inverted', 'pointed-leaf', 'shield'):
        factors = {'leaf': (1,0,1,0), 'leaf-inverted': (0,1,0,1),
                   'pointed-leaf': (0,1,1,1), 'shield': (.2,.2,1,1)}[shape]
        _corners(draw, box, [min(w,h)*.38*f for f in factors], fill)
    else:
        radius = min(w,h) * (.36 if shape == 'extra-rounded' else .25) if shape != 'square' else 0
        _rect(draw, box, fill, radius)


def _corners(draw, box, radii, fill):
    x,y,r,b = box
    if r <= x or b <= y:
        draw.point((x,y), fill=fill)
        return
    radii = [max(0, min(v,(r-x)/2,(b-y)/2)) for v in radii]
    points = []
    for (cx,cy,start), rad in zip(
        ((x+radii[0],y+radii[0],180), (r-radii[1],y+radii[1],270),
         (r-radii[2],b-radii[2],0), (x+radii[3],b-radii[3],90)), radii):
        if not rad:
            points.append((cx,cy))
        else:
            for angle in range(start,start+91,15):
                a = math.radians(angle)
                points.append((cx+rad*math.cos(a),cy+rad*math.sin(a)))
    draw.polygon(points, fill=fill)


def _qr(text, zone, logos, scale):
    style = zone.get('style') or {}
    body = style.get('bodyShape', 'smooth')
    frame = style.get('eyeFrameShape', 'rounded')
    dot = style.get('eyeDotShape', 'rounded')
    center = style.get('centerShape', 'rounded')
    if body not in ('square', 'smooth', 'rounded', 'rounded-connected', 'dots', 'diamond', 'horizontal', 'vertical', 'classy', 'classy-rounded', 'extra-rounded', 'star', 'hexagon', 'mosaic', 'leaf') or frame not in ('square', 'rounded', 'extra-rounded', 'circle', 'diamond', 'leaf', 'leaf-inverted', 'pointed-leaf', 'shield') or dot not in ('square', 'rounded', 'dot', 'diamond', 'ring', 'star', 'cross', 'leaf') or center not in ('square', 'rounded', 'circle', 'diamond', 'shield'):
        raise ValueError('Unsupported QR style in renderer')
    logo = logos.get(style.get('logo'))
    code = qrcode.QRCode(error_correction=qrcode.constants.ERROR_CORRECT_H if logo else qrcode.constants.ERROR_CORRECT_M, border=0)
    code.add_data(text)
    code.make(fit=True)
    matrix = code.get_matrix()
    n = len(matrix)
    size = max(1, round(zone['size'] * scale))
    # Render only the QR region at 2x for smooth edges.
    if size > 4096:
        raise ValueError('QR exceeds raster budget')
    side = size * 2 if size <= 1024 else size
    bg = style.get('backgroundColor')
    qr = Image.new('RGBA', (side, side), ImageColor.getcolor(bg, 'RGBA') if bg and bg != 'transparent' else (0, 0, 0, 0))
    draw = ImageDraw.Draw(qr)
    quiet = 4 if style.get('quietZone') else 0
    m = side / (n + quiet * 2)
    off = quiet * m
    color = style.get('patternColor') or '#000000'
    reserved = max(5, math.floor(n * .26))
    if reserved % 2 == 0:
        reserved += 1
    start = (n - reserved) // 2

    def active(r, c):
        return 0 <= r < n and 0 <= c < n and matrix[r][c] and not (
            (r < 7 and (c < 7 or c >= n-7)) or (r >= n-7 and c < 7)
            or (logo and start <= r < start+reserved and start <= c < start+reserved))

    def rect_at(x, y, w, h):
        return (round(x), round(y), max(round(x), round(x+w)-1), max(round(y), round(y+h)-1))

    for r in range(n):
        for c in range(n):
            if not active(r, c):
                continue
            x, y = off+c*m, off+r*m
            box = rect_at(x, y, m, m)
            if body == 'square':
                draw.rectangle(box, fill=color)
            elif body in ('dots', 'diamond', 'star', 'hexagon', 'extra-rounded', 'mosaic', 'leaf'):
                inset = {'dots': .06, 'diamond': .02, 'star': .02, 'hexagon': .02,
                         'extra-rounded': .05, 'mosaic': .08, 'leaf': .04}[body]
                inset = m * inset
                box = rect_at(x+inset, y+inset, m-2*inset, m-2*inset)
                _shape(draw, box, 'circle' if body == 'dots' else 'rounded' if body == 'mosaic' else body, color)
            else:
                top, right, bottom, left = active(r-1,c), active(r,c+1), active(r+1,c), active(r,c-1)
                if body in ('horizontal', 'vertical'):
                    if body == 'horizontal':
                        y += m*.09
                        box = rect_at(x,y,m,m*.82)
                        rad = m*.41
                        radii = [0 if left else rad, 0 if right else rad, 0 if right else rad, 0 if left else rad]
                    else:
                        x += m*.09
                        box = rect_at(x,y,m*.82,m)
                        rad = m*.41
                        radii = [0 if top else rad, 0 if top else rad, 0 if bottom else rad, 0 if bottom else rad]
                else:
                    rad = m*(.5 if body in ('smooth','classy-rounded') else .45 if body == 'classy' else .3)
                    radii = [rad if not top and not left else 0, rad if not top and not right else 0,
                             rad if not bottom and not right else 0, rad if not bottom and not left else 0]
                    if body in ('classy', 'classy-rounded'):
                        radii[1] = radii[3] = 0
                    if body == 'classy-rounded':
                        radii[1] = m*.2 if not top and not right else 0
                        radii[3] = m*.2 if not bottom and not left else 0
                _corners(draw, box, radii, color)
    # Finder rings are painted on a transparent layer to preserve the artwork.
    eyes = Image.new('RGBA', qr.size)
    ed = ImageDraw.Draw(eyes)
    for r, c in ((0, 0), (0, n-7), (n-7, 0)):
        x, y = off+c*m, off+r*m
        _shape(ed, rect_at(x,y,7*m,7*m), frame, style.get('eyeFrameColor') or color)
        _shape(ed, rect_at(x+m,y+m,5*m,5*m), frame, (0,0,0,0))
        _shape(ed, rect_at(x+2*m,y+2*m,3*m,3*m), dot, style.get('eyeDotColor') or color)
        if dot == 'ring':
            _shape(ed, rect_at(x+2.75*m,y+2.75*m,1.5*m,1.5*m), 'circle', (0,0,0,0))
    qr.alpha_composite(eyes)
    if logo:
        extent = (reserved + .6) * m
        cx = cy = side / 2
        if bg and bg != 'transparent':
            _shape(ImageDraw.Draw(qr), (cx-extent/2,cy-extent/2,cx+extent/2,cy+extent/2), center, bg)
        inner = max(1, round(extent*.72))
        tile = logo.convert('RGBA').resize((inner, inner), Image.Resampling.LANCZOS)
        mask = Image.new('L', tile.size)
        _shape(ImageDraw.Draw(mask), (0,0,inner-1,inner-1), center, 255)
        from PIL import ImageChops
        tile.putalpha(ImageChops.multiply(tile.getchannel('A'), mask))
        qr.alpha_composite(tile, (round(cx-inner/2), round(cy-inner/2)))
    eyes.close()
    resized = qr.resize((size, size), Image.Resampling.LANCZOS)
    qr.close()
    return resized


class Renderer:
    def __init__(self, design, fetch=None, mode='full'):
        if fetch is None:
            try:
                from .artwork import fetch
            except ImportError:
                from artwork import fetch
        if mode not in ('full', 'patch'):
            raise ValueError('Unknown render mode')
        self.mode = mode
        self.design = design
        self.layout = design['layoutConfig']
        self.closed = False
        self._png_prefix = None
        self._png_limit = None
        self.base = self.canvas = None
        self.logos = {}
        self.fonts = []
        art = _image(design['imageData'], fetch, 16_000_000)
        self.natural = art.size
        w, h = art.size
        self.scale = min(1, math.sqrt(24_000_000 / (w*h)))
        if self.scale == 1 and self.layout.get('qrZones') and max(w,h) < 2400:
            self.scale = min(3, 2400/max(w,h), math.sqrt(24_000_000/(w*h)))
        self.size = (max(1, math.floor(w*self.scale)), max(1, math.floor(h*self.scale)))
        self.sx, self.sy = self.size[0]/w, self.size[1]/h
        if art.size != self.size:
            art = art.resize(self.size, Image.Resampling.LANCZOS)
        self.base = art
        overlay_pixels = 0
        for el in self.layout.get('images') or []:
            overlay = _image(el['src'], fetch, 8_000_000)
            overlay_pixels += overlay.width * overlay.height
            if overlay_pixels > 8_000_000:
                raise ValueError('Overlays exceed pixel budget')
            self._overlay(self.base, overlay, el)
            overlay.close()
        for zone in self.layout.get('qrZones') or []:
            src = (zone.get('style') or {}).get('logo')
            if src and src not in self.logos:
                logo = _image(src, fetch, 8_000_000)
                overlay_pixels += logo.width * logo.height
                if overlay_pixels > 8_000_000:
                    raise ValueError('Overlays exceed pixel budget')
                self.logos[src] = logo
        cache = {}
        font_bytes = 0
        for box in self.layout.get('boxes') or []:
            if not (box.get('staticText') if box.get('kind') == 'static' else box.get('field')):
                self.fonts.append(None)
                continue
            key = (box.get('fontFamily'), box.get('fontWeight'), box.get('weight'),
                   box.get('italic'), str(box.get('fontAsset')))
            if key not in cache:
                cache[key] = _font(box, design, fetch)
                if isinstance(cache[key], bytes):
                    font_bytes += len(cache[key])
                    if font_bytes > 24 * 1024**2:
                        raise ValueError('Combined font budget exceeded')
            self.fonts.append(cache[key])
        self.regions = []
        for box in self.layout.get('boxes') or []:
            self.regions.append(self._bounds(box['x'], box['y'], box['w'], box['h']))
        for zone in self.layout.get('qrZones') or []:
            self.regions.append(self._bounds(zone['x'], zone['y'], zone['size'], zone['size']))
        self.patches = []
        region_pixels = sum(max(0, r-l) * max(0, b-t) for l,t,r,b in self.regions)
        if mode == 'patch' and region_pixels >= self.size[0] * self.size[1]:
            self.mode = 'full'
        if self.mode == 'patch':
            self.canvas = self.base
            self.base = None
            self.patches = [(region, self.canvas.crop(region)) for region in self.regions
                            if region[2] > region[0] and region[3] > region[1]]
        else:
            self.canvas = self.base.copy()

    def _bounds(self, x, y, w, h):
        return (max(0, min(self.size[0], math.floor(x*self.sx))),
                max(0, min(self.size[1], math.floor(y*self.sy))),
                max(0, min(self.size[0], math.ceil((x+w)*self.sx))),
                max(0, min(self.size[1], math.ceil((y+h)*self.sy))))

    def _overlay(self, target, overlay, el):
        w, h = round(el['w']*self.sx), round(el['h']*self.sy)
        if w <= 0 or h <= 0:
            return
        if w*h > 24_000_000:
            raise ValueError('Overlay target exceeds pixel budget')
        source = overlay if overlay.mode == 'RGBA' else overlay.convert('RGBA')
        tile = source.resize((w,h), Image.Resampling.LANCZOS)
        opacity = max(0, min(1, el.get('opacity', 1)))
        if opacity != 1:
            tile.putalpha(tile.getchannel('A').point(lambda a: round(a*opacity)))
        self._paste(target, tile, (round(el['x']*self.sx), round(el['y']*self.sy)))

    @staticmethod
    def _paste(target, tile, pos):
        if target.mode == 'RGBA':
            target.alpha_composite(tile, dest=pos)
        else:
            target.paste(tile, pos, tile.getchannel('A') if tile.mode == 'RGBA' else None)

    def _text(self, box, source, value):
        if len(value) > 10000:
            raise ValueError('Certificate text exceeds render limit')
        font_size = box.get('fontSize')
        if font_size is None:
            font_size = self.layout.get('defaultFontSize') or 28
        if not value.strip() or min(box['w'], box['h'], font_size) <= 0:
            return
        bounds = self._bounds(box['x'], box['y'], box['w'], box['h'])
        l,t,r,b = bounds
        if r <= l or b <= t:
            return
        # Text is clipped to its box, making patch restoration complete.
        layer = Image.new('RGBA', (r-l,b-t))
        draw = ImageDraw.Draw(layer)
        w, h = box['w'], box['h']
        px, pb = min(5,w/8), min(8,h/8)
        width, height = w-2*px, h-pb
        maximum = min(font_size, height/1.2)
        def get(size):
            return _open_font(source, size*self.sy)
        def fits(size):
            return get(size).getlength(value) / self.sx <= width
        size = maximum
        if not fits(size):
            low, high = 0, maximum
            while high-low > .25:
                mid = (low+high)/2
                if fits(mid):
                    low = mid
                else:
                    high = mid
            size = max(min(maximum,.25), low)
        font = get(size)
        align = box.get('hAlign') or 'center'
        x = box['x'] + (px if align == 'left' else w-px if align == 'right' else w/2)
        va = box.get('vAlign')
        y = box['y'] + (size if va == 'top' else (h+size)/2-min(2,pb) if va == 'middle' else h-pb)
        x, y = x*self.sx-l, y*self.sy-t
        length = font.getlength(value)
        available = width*self.sx
        color = box.get('fontColor') or self.layout.get('defaultFontColor') or '#000000'
        anchor = {'left':'ls','right':'rs','center':'ms'}.get(align, 'ms')
        if length <= available or length == 0:
            draw.text((x,y), value, font=font, fill=color, anchor=anchor)
        else:
            bbox = font.getbbox(value, anchor='ls')
            glyph = Image.new('RGBA', (max(1,bbox[2]-bbox[0]), max(1,bbox[3]-bbox[1])))
            ImageDraw.Draw(glyph).text((-bbox[0],-bbox[1]), value, font=font, fill=color, anchor='ls')
            glyph = glyph.resize((max(1,round(glyph.width*available/length)),glyph.height), Image.Resampling.LANCZOS)
            xx = x if align == 'left' else x-glyph.width if align == 'right' else x-glyph.width/2
            layer.alpha_composite(glyph, (round(xx), round(y+bbox[1])))
            length = available
        if box.get('underline') is True:
            start = x if align == 'left' else x-length if align == 'right' else x-length/2
            yy = y+max(1,size*.15)*self.sy
            draw.line((start,yy,start+length,yy), fill=color, width=max(1,round(size*self.sy/14)))
        self._paste(self.canvas, layer, (l,t))

    def render(self, certificate_id, fields, attach_png, attach_pdf):
        if self.closed:
            raise ValueError('Renderer is closed')
        if self.mode == 'full':
            self.canvas.paste(self.base)
        else:
            for region, patch in self.patches:
                self.canvas.paste(patch, region)
        origin = self.design.get('verificationOrigin') or 'https://wecertify.tech'
        try:
            parsed = urlsplit(origin)
            if (not parsed.hostname or parsed.username or parsed.password or
                    not (parsed.scheme == 'https' or
                         parsed.scheme == 'http' and parsed.hostname in ('localhost', '127.0.0.1', '::1'))):
                raise ValueError()
            origin = parsed.scheme + '://' + parsed.netloc
        except ValueError:
            origin = 'https://wecertify.tech'
        url = origin.rstrip('/') + '/verify/' + quote(certificate_id, safe="~()*!.'-")
        for zone in self.layout.get('qrZones') or []:
            if zone['size'] <= 0:
                continue
            l,t,r,b = self._bounds(zone['x'], zone['y'], zone['size'], zone['size'])
            if r <= l or b <= t:
                continue
            tile = _qr(url, zone, self.logos, max(self.sx,self.sy))
            x,y = math.floor(zone['x']*self.sx), math.floor(zone['y']*self.sy)
            expected = (max(1, math.ceil((zone['x']+zone['size'])*self.sx)-x),
                        max(1, math.ceil((zone['y']+zone['size'])*self.sy)-y))
            tile = tile.resize(expected, Image.Resampling.LANCZOS)
            tile = tile.crop((l-x,t-y,r-x,b-y))
            self._paste(self.canvas, tile, (l,t))
        for box, font in zip(self.layout.get('boxes') or [], self.fonts):
            value = box.get('staticText') or '' if box.get('kind') == 'static' else fields.get(box.get('field'), '')
            if font is not None:
                self._text(box, font, str(value or ''))
        if not (attach_png or attach_pdf):
            return {}
        if self._png_limit:
            png = self._cached_png()
            if png is not None:
                files = {'png': png} if attach_png else {}
                if attach_pdf:
                    files['pdf'] = certificate_pdf(self.canvas, png, *self.natural)
                if sum(map(len, files.values())) <= 24 * 1024**2:
                    return files
                del files, png
            self._png_limit = 0
            self._png_prefix = None

        with io.BytesIO() as buf:
            self.canvas.save(buf, 'PNG')
            png = buf.getvalue()
        result = {'png': png} if attach_png else {}
        if attach_pdf:
            result['pdf'] = certificate_pdf(self.canvas, png, *self.natural)
        if self._png_limit is None:
            self._png_limit = 0
            self._first_row = min((y for _, y, _, _ in self.regions), default=self.canvas.height)
            if (attach_png and self.canvas.mode == 'RGB' and self._first_row >= self.canvas.height / 4
                    and JPEG_THRESHOLD < len(png) <= 12 * 1024**2):
                self._png_limit = len(png) + 256 * 1024
        return result

    def _cached_png(self):
        # Copy the deflater above every drawing region so its dictionary and checksum
        # never include recipient pixels. Encode the remaining rows afresh.
        width, height = self.size
        top = self._first_row
        with io.BytesIO() as buf:
            if self._png_prefix is None:
                buf.write(b'\x89PNG\r\n\x1a\n')
                PngImagePlugin.putchunk(buf, b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0))
                encoder = zlib.compressobj(1)
                if not self._write_rows(buf, encoder, 0, top):
                    return None
                self._png_prefix = buf.getvalue(), encoder
            else:
                prefix, encoder = self._png_prefix
                buf.write(prefix)
            encoder = encoder.copy()
            if not self._write_rows(buf, encoder, top, height):
                return None
            PngImagePlugin.putchunk(buf, b'IDAT', encoder.flush())
            PngImagePlugin.putchunk(buf, b'IEND')
            if JPEG_THRESHOLD < buf.tell() <= self._png_limit:
                return buf.getvalue()
            return None

    def _write_rows(self, buf, encoder, first, end):
        width = self.canvas.width
        stride = width * 3
        for y in range(first, end, 64):
            with self.canvas.crop((0, y, width, min(y + 64, end))) as strip:
                pixels = memoryview(strip.tobytes())
            # Filter byte zero selects raw RGB for each scanline.
            rows = b'\0' + b'\0'.join(pixels[i:i + stride] for i in range(0, len(pixels), stride))
            data = encoder.compress(rows)
            if data:
                PngImagePlugin.putchunk(buf, b'IDAT', data)
            if buf.tell() > self._png_limit:
                return False
        return True

    def close(self):
        if self.closed:
            return
        self.closed = True
        self._png_prefix = None
        self.canvas.close()
        if self.base is not None:
            self.base.close()
        for _, patch in self.patches:
            patch.close()
        self.patches.clear()
        for logo in self.logos.values():
            logo.close()
        self.logos.clear()
        self.fonts.clear()
