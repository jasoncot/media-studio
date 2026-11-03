from studio_vision.result_validation import model_asset

def category_foreground(values, source_width, source_height, width, height):
    dimensions = (source_width, source_height, width, height)
    if any(not isinstance(value, int) or not 1 <= value <= 1280 for value in dimensions) or len(values) != source_width * source_height or any(value > 5 for value in values):
        raise ValueError("invalid_mask_grid")
    result = bytearray(width * height)
    for y in range(height):
        sy = min(source_height - 1, ((2 * y + 1) * source_height) // (2 * height))
        for x in range(width):
            sx = min(source_width - 1, ((2 * x + 1) * source_width) // (2 * width))
            result[y * width + x] = 255 if values[sy * source_width + sx] in (1, 2, 3, 4, 5) else 0
    return bytes(result)

def segment(rgb, settings):
    import mediapipe as mp
    import numpy as np
    from mediapipe.tasks.python import BaseOptions
    from mediapipe.tasks.python.vision import ImageSegmenter, ImageSegmenterOptions, RunningMode
    options = ImageSegmenterOptions(base_options=BaseOptions(model_asset_path=model_asset(settings), delegate=BaseOptions.Delegate.CPU), running_mode=RunningMode.IMAGE, output_category_mask=True, output_confidence_masks=False)
    with ImageSegmenter.create_from_options(options) as segmenter:
        result = segmenter.segment(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb))
        if result.category_mask is None or result.confidence_masks:
            raise ValueError("invalid_mask_grid")
        categories = result.category_mask.numpy_view()
        if categories.dtype != np.uint8 or categories.ndim not in (2, 3) or categories.ndim == 3 and categories.shape[2] != 1:
            raise ValueError("invalid_mask_grid")
        height, width = categories.shape[:2]
        return category_foreground(categories.tobytes(), width, height, rgb.shape[1], rgb.shape[0])
