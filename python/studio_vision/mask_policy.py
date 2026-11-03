import math

def automatic_mask(raw, width, height, boxes):
    if not 1 <= width <= 1280 or not 1 <= height <= 1280 or len(raw) != width * height or any(value not in (0, 255) for value in raw) or len(boxes) > 512:
        raise ValueError("invalid_mask_pixels")
    pixels = bytearray(raw)
    for box in boxes:
        left, top = math.floor(box["x"]), math.floor(box["y"])
        right, bottom = math.ceil(box["x"] + box["width"]), math.ceil(box["y"] + box["height"])
        if left < 0 or top < 0 or right > width or bottom > height or left >= right or top >= bottom:
            raise ValueError("invalid_mask_grid")
        for y in range(top, bottom):
            pixels[y * width + left:y * width + right] = bytes([255]) * (right - left)
    margin = max(2, math.ceil(0.01 * max(width, height)))
    horizontal, result = bytearray(len(pixels)), bytearray(len(pixels))
    for y in range(height):
        count = 0
        for x in range(-margin, width):
            if x + margin < width and pixels[y * width + x + margin]: count += 1
            if x - margin - 1 >= 0 and pixels[y * width + x - margin - 1]: count -= 1
            if x >= 0: horizontal[y * width + x] = 255 if count else 0
    for x in range(width):
        count = 0
        for y in range(-margin, height):
            if y + margin < height and horizontal[(y + margin) * width + x]: count += 1
            if y - margin - 1 >= 0 and horizontal[(y - margin - 1) * width + x]: count -= 1
            if y >= 0: result[y * width + x] = 255 if count else 0
    return bytes(result)
