"""Reading order of panels. Boxes are [left, top, right, bottom], in pixels."""


def overlap(a, b):
    return max(0, min(a[2], b[2]) - max(a[0], b[0])) * max(0, min(a[3], b[3]) - max(a[1], b[1]))


def area(box):
    return max(1, (box[2] - box[0]) * (box[3] - box[1]))


def _cut(boxes, low, high):
    """The two groups furthest apart along an axis: (gap, before, after)."""
    boxes = sorted(boxes, key=lambda b: b[low])
    best = None
    for i in range(1, len(boxes)):
        before, after = boxes[:i], boxes[i:]
        size = min(min(b[high] - b[low] for b in before), min(b[high] - b[low] for b in after))
        gap = min(b[low] for b in after) - max(b[high] for b in before)
        if best is None or gap / max(1, size) > best[0]:
            best = (gap / max(1, size), before, after)
    return best


def _slanted(boxes):
    """No clean cut: top to bottom, the right side a bit earlier."""
    return sorted(boxes, key=lambda b: (b[1] + b[3]) / 2 - 0.6 * (b[0] + b[2]) / 2)


def _panels(boxes):
    """Rows, then columns in a row, and so on inside. Panels may overlap a little: their
    borders lean, and bubbles sit across them."""
    if len(boxes) < 2:
        return list(boxes)
    rows = _cut(boxes, 1, 3)
    if rows[0] > -0.25:
        return _panels(rows[1]) + _panels(rows[2])
    columns = _cut(boxes, 0, 2)
    if columns[0] > -0.25:
        return _panels(columns[2]) + _panels(columns[1])
    return _slanted(boxes)


def panel_order(boxes, right_to_left=True):
    if right_to_left:
        return _panels(boxes)
    # Left to right is right to left in a mirror.
    back = {}
    for box in boxes:
        back.setdefault((-box[2], box[1], -box[0], box[3]), []).append(box)
    mirrored = [list(key) for key, twins in back.items() for _ in twins]
    return [back[tuple(box)].pop(0) for box in _panels(mirrored)]


def without_repeats(boxes, share=0.85):
    """Drops a box that lies in a larger one."""
    kept = []
    for box in sorted(boxes, key=area, reverse=True):
        if not any(overlap(box, k) > share * area(box) for k in kept):
            kept.append(box)
    return kept
