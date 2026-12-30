from layout import bubble_order, panel_of, panel_order, without_repeats

TOP_RIGHT, TOP_LEFT = [500, 0, 1000, 400], [0, 0, 480, 400]
BOTTOM = [0, 420, 1000, 900]


def test_a_manga_page_goes_right_to_left_then_down():
    assert panel_order([BOTTOM, TOP_LEFT, TOP_RIGHT]) == [TOP_RIGHT, TOP_LEFT, BOTTOM]


def test_a_comic_page_goes_left_to_right_then_down():
    order = panel_order([BOTTOM, TOP_RIGHT, TOP_LEFT], right_to_left=False)
    assert order == [TOP_LEFT, TOP_RIGHT, BOTTOM]


def test_a_tall_panel_goes_before_the_column_beside_it():
    tall, upper, lower = [600, 0, 1000, 900], [0, 0, 580, 440], [0, 460, 580, 900]
    assert panel_order([lower, upper, tall]) == [tall, upper, lower]


def test_leaning_borders_may_overlap():
    above, below = [0, 0, 1000, 420], [0, 390, 1000, 800]
    assert panel_order([below, above]) == [above, below]


def test_the_right_bubble_is_read_first_even_a_bit_lower():
    # One Piece 83, page 28: the answer on the left starts higher than the question.
    left_top, right, left_low = (
        [145, 1039, 370, 1192],
        [1093, 1229, 1381, 1446],
        [117, 1311, 382, 1556],
    )
    assert bubble_order([left_top, right, left_low]) == [right, left_top, left_low]


def test_an_empty_band_makes_two_rows():
    # One Piece 83, page 25: the lower bubble is further right.
    right, left, lower = [1106, 197, 1293, 351], [47, 241, 308, 428], [390, 480, 570, 599]
    assert bubble_order([lower, left, right]) == [right, left, lower]


def test_twin_boxes_survive_a_mirror():
    assert len(panel_order([TOP_LEFT, TOP_LEFT], right_to_left=False)) == 2


def test_a_panel_seen_twice_is_kept_once():
    assert without_repeats([TOP_RIGHT, [510, 10, 990, 390], BOTTOM]) == [BOTTOM, TOP_RIGHT]


def test_a_bubble_goes_with_the_panel_it_covers_else_the_nearest():
    panels = [TOP_RIGHT, TOP_LEFT, BOTTOM]
    assert panel_of([400, 100, 600, 200], panels) == 0
    assert panel_of([100, 100, 520, 200], panels) == 1
    assert panel_of([100, 950, 200, 980], panels) == 2
