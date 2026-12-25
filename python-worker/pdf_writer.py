import io
import zlib

JPEG_THRESHOLD = 6 * 1024 * 1024


def _document(width, height, page_width, page_height, image, jpeg=False, alpha=None):
    page = f'q {page_width:.4f} 0 0 {page_height:.4f} 0 0 cm /Im0 Do Q\n'.encode()
    result = io.BytesIO()
    result.write(b'%PDF-1.4\n%\xe2\xe3\xcf\xd3\n')
    offsets = []

    def obj(body, stream=None):
        offsets.append(result.tell())
        result.write(f'{len(offsets)} 0 obj\n<< {body}'.encode())
        if stream is not None:
            result.write(f' /Length {len(stream)} >>\nstream\n'.encode())
            result.write(stream)
            result.write(b'\nendstream')
        else:
            result.write(b' >>')
        result.write(b'\nendobj\n')

    obj('/Type /Catalog /Pages 2 0 R')
    obj('/Type /Pages /Kids [3 0 R] /Count 1')
    obj(f'/Type /Page /Parent 2 0 R /MediaBox [0 0 {page_width:.4f} {page_height:.4f}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R')
    common = f'/Type /XObject /Subtype /Image /Width {width} /Height {height} /BitsPerComponent 8'
    filt = '/DCTDecode' if jpeg else f'/FlateDecode /DecodeParms << /Predictor 15 /Colors 3 /BitsPerComponent 8 /Columns {width} >>'
    mask = ' /SMask 6 0 R' if alpha is not None else ''
    obj(f'{common} /ColorSpace /DeviceRGB /Filter {filt}{mask}', image)
    obj('', page)
    if alpha is not None:
        obj(f'{common} /ColorSpace /DeviceGray /Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors 1 /BitsPerComponent 8 /Columns {width} >>', alpha)
    xref = result.tell()
    result.write(f'xref\n0 {len(offsets) + 1}\n0000000000 65535 f \n'.encode())
    for offset in offsets:
        result.write(f'{offset:010d} 00000 n \n'.encode())
    result.write(f'trailer\n<< /Size {len(offsets) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n'.encode())
    return result.getvalue()


def _idat(png):
    view = memoryview(png)
    chunks = []
    pos = 8
    while pos + 12 <= len(view):
        size = int.from_bytes(view[pos:pos + 4], 'big')
        kind = bytes(view[pos + 4:pos + 8])
        if pos + 12 + size > len(view):
            raise ValueError('Invalid PNG')
        if kind == b'IDAT':
            chunks.append(view[pos + 8:pos + 8 + size])
        pos += size + 12
        if kind == b'IEND':
            break
    if not chunks:
        raise ValueError('PNG has no image data')
    return b''.join(chunks)


def certificate_pdf(image, png, natural_width, natural_height):
    width, height = image.size
    scale = min(1, 10800 / max(natural_width, natural_height))
    pw, ph = natural_width * scale * 4 / 3, natural_height * scale * 4 / 3
    if len(png) > JPEG_THRESHOLD:
        from PIL import Image
        if image.mode == 'RGBA':
            flat = Image.new('RGB', image.size, 'white')
            flat.paste(image, mask=image.getchannel('A'))
        else:
            flat = image
        buf = io.BytesIO()
        try:
            flat.save(buf, 'JPEG', quality=96)
            return _document(width, height, pw, ph, buf.getvalue(), jpeg=True)
        finally:
            if flat is not image:
                flat.close()
            buf.close()
    if image.mode == 'RGB':
        return _document(width, height, pw, ph, _idat(png))
    # PNG's RGBA IDAT cannot be embedded as DeviceRGB. Split into bounded strips.
    rgb_z, alpha_z = zlib.compressobj(), zlib.compressobj()
    rgb_out, alpha_out = io.BytesIO(), io.BytesIO()
    for top in range(0, height, 32):
        strip = image.crop((0, top, width, min(height, top + 32)))
        with strip.convert('RGB') as rgb_strip, strip.getchannel('A') as alpha_strip:
            rgb = rgb_strip.tobytes()
            alpha = alpha_strip.tobytes()
        for y in range(strip.height):
            rgb_out.write(rgb_z.compress(b'\0' + rgb[y * width * 3:(y + 1) * width * 3]))
            alpha_out.write(alpha_z.compress(b'\0' + alpha[y * width:(y + 1) * width]))
        strip.close()
    rgb_out.write(rgb_z.flush())
    alpha_out.write(alpha_z.flush())
    return _document(width, height, pw, ph, rgb_out.getvalue(), alpha=alpha_out.getvalue())
